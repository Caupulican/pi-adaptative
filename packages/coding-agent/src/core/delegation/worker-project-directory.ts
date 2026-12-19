import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SessionStorageRoots } from "../../kernel/session/session-bundle-paths.ts";
import { isAgentIdentity } from "../orchestration/agent-resume.ts";
import { followedOrchestrationHome, type SessionHomes, sessionHomes } from "../orchestration/orchestration-homes.ts";
import type { SpecialistContextOwner } from "../orchestration/specialist-context-ownership.ts";
import {
	type OrchestrationHome,
	orchestrationSessionDeletionFile,
	workerProjectSpecializationFile,
	workerProjectSpecializationsDir,
} from "../storage/agent-paths.ts";
import {
	currentSynchronousFileLockScope,
	type SynchronousFileLockScope,
	withFileLockSync,
	writeFileAtomicSync,
} from "../util/atomic-file.ts";
import { readBoundedDirectoryNamesSync, readBoundedTextFileSync } from "../util/bounded-file.ts";
import { requireBoundedTrimmedText } from "../util/bounded-value.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import {
	projectConversation,
	type WorkerConversation,
	type WorkerConversationStore,
	type WorkerProjectContextBinding,
	type WorkerProjectContextReference,
} from "./worker-conversation-store.ts";
import { WorkerProjectSetupRecovery } from "./worker-project-setup-recovery.ts";
import type { WorkerProjectAllocation, WorkerProjectPreparation } from "./worker-project-types.ts";

const MAX_DIRECTORY_BYTES = 4 * 1024 * 1024;
const MAX_DIRECTORY_ENTRIES = 128;
const MAX_SPECIALIZATION_FILES = 4096;

interface DirectoryEntry {
	allocationId: string;
	/** Only an allocation receipt, never a mirror of the transcript's current execution owner. */
	allocatedBy: SpecialistContextOwner;
	phase: "allocating" | "published";
	reference?: WorkerProjectContextReference;
	/** Null proves no task preparation; absence is an older receipt with unknown preparation. */
	preparation?: WorkerProjectPreparation | null;
}

export type WorkerProjectAdmission =
	| { kind: "allocated"; allocation: WorkerProjectAllocation }
	| { kind: "claimed"; reference: WorkerProjectContextReference; conversation: WorkerConversation }
	| { kind: "unavailable"; reason: string };

/**
 * Discovery and allocation only. Lock order: specialization, birth bundle, transcript. The
 * transcript store owns claim transfer; this index never caches busy/idle state or expires owners.
 * One directory per orchestration home: a specialist built under one parent's ceiling and spend window is claimable
 * only from a session of that home, and an entry naming a session another home holds is neither settled nor claimed.
 */
export class WorkerProjectDirectory {
	private readonly roots: SessionStorageRoots;
	private readonly conversations: WorkerConversationStore;
	private readonly recovery: WorkerProjectSetupRecovery;
	private preparationScope?: { allocation: WorkerProjectAllocation; lock: SynchronousFileLockScope };

	/** `roots` name the session's home: the directory is shared by every session of that home and by no other. */
	constructor(roots: SessionStorageRoots, conversations: WorkerConversationStore) {
		this.roots = roots;
		this.conversations = conversations;
		this.recovery = new WorkerProjectSetupRecovery(roots, conversations);
	}

	/** Whether the session is held by this directory's home among `homes`; one another home holds is never followed. */
	private follows(homes: SessionHomes, sessionId: string): boolean {
		return followedOrchestrationHome(homes, this.roots.orchestrationHome, sessionId) !== undefined;
	}

	/** Whether every session the entry names (its allocating owner, its birth parent) is held by this home. */
	private followsEntry(homes: SessionHomes, entry: DirectoryEntry): boolean {
		return (
			this.follows(homes, entry.allocatedBy.parentSessionId) &&
			(!entry.reference || this.follows(homes, entry.reference.parentSessionId))
		);
	}

	private inspectProjectContext(
		reference: WorkerProjectContextReference,
		specializationKey: string,
	): WorkerProjectContextBinding {
		const binding = this.conversations.getProjectContextBinding(projectConversation(this.roots, reference));
		if (
			!binding ||
			binding.specializationKey !== specializationKey ||
			binding.reference.parentSessionId !== reference.parentSessionId
		)
			throw new Error("Worker project specialization changed.");
		return binding;
	}

	admit(input: {
		specializationKey: string;
		owner: SpecialistContextOwner;
		independent: boolean;
		isCompatible(binding: WorkerProjectContextBinding): boolean;
	}): WorkerProjectAdmission {
		const file = workerProjectSpecializationFile(this.roots.orchestrationHome, input.specializationKey);
		return withFileLockSync(file, () => {
			const entries = readDirectoryEntries(file);
			if (!input.independent) {
				// The homes are listed once for every entry this admission judges.
				const homes = sessionHomes(this.roots.agentDir);
				for (const entry of [...entries]) {
					if (!this.followsEntry(homes, entry)) continue;
					try {
						const allocation = {
							specializationKey: input.specializationKey,
							allocationId: entry.allocationId,
							owner: entry.allocatedBy,
						};
						const publish = (enrolled: boolean) => {
							const index = entries.indexOf(entry);
							const next = this.settledSetupEntry(entry, enrolled);
							if (next) entries[index] = next;
							else entries.splice(index, 1);
							this.write(file, entries);
						};
						if (entry.reference) this.recovery.settle(allocation, entry.reference, publish);
						else if (entry.preparation !== undefined)
							this.recovery.settleUnbound(allocation, entry.preparation, "owner_exit", () => publish(false));
					} catch {
						return { kind: "unavailable", reason: "worker_project_setup_recovery_unavailable" };
					}
				}
				const idle: WorkerProjectContextReference[] = [];
				let busy = false;
				for (const entry of entries) {
					if (!this.followsEntry(homes, entry)) continue;
					if (entry.phase === "allocating") {
						busy = true;
						continue;
					}
					const reference = entry.reference!;
					if (
						existsSync(orchestrationSessionDeletionFile(this.roots.orchestrationHome, reference.parentSessionId))
					)
						continue;
					try {
						const binding = this.inspectProjectContext(reference, input.specializationKey);
						if (
							binding.ownership.state === "retired" ||
							!this.follows(homes, binding.ownership.claim.parentSessionId) ||
							!input.isCompatible(binding)
						)
							continue;
						if (binding.ownership.state === "idle") idle.push(reference);
						else busy = true;
					} catch {
						return { kind: "unavailable", reason: "worker_specialist_context_unavailable" };
					}
				}
				if (idle.length > 1) return { kind: "unavailable", reason: "worker_specialist_choice_required" };
				if (idle.length === 1) {
					const reference = idle[0]!;
					try {
						const conversation = this.conversations.claimProjectContext({
							...projectConversation(this.roots, reference),
							owner: input.owner,
							specializationKey: input.specializationKey,
						});
						return { kind: "claimed", reference: structuredClone(reference), conversation };
					} catch {
						return { kind: "unavailable", reason: "worker_specialist_context_unavailable" };
					}
				}
				if (busy) return { kind: "unavailable", reason: "worker_specialist_busy" };
			}
			if (entries.length >= MAX_DIRECTORY_ENTRIES)
				return { kind: "unavailable", reason: "worker_project_directory_full" };
			const owner = normalizeOwner(input.owner);
			const allocationId = randomUUID();
			this.write(file, [...entries, { allocationId, allocatedBy: owner, phase: "allocating", preparation: null }]);
			return { kind: "allocated", allocation: { specializationKey: input.specializationKey, allocationId, owner } };
		});
	}

	/** Take the specialization lock before birth capture; only its exact journal may borrow it. */
	withPreparationScope<T>(allocation: WorkerProjectAllocation, operation: () => T): T {
		if (this.preparationScope) throw new Error("Worker preparation scope is already active.");
		return this.withAllocation(allocation, (entry) => {
			if (entry.reference || entry.phase !== "allocating")
				throw new Error("Worker allocation is no longer preparing.");
			const file = workerProjectSpecializationFile(this.roots.orchestrationHome, allocation.specializationKey);
			const lock = currentSynchronousFileLockScope(file);
			if (!lock) throw new Error("Worker preparation lock is missing.");
			this.preparationScope = { allocation: structuredClone(allocation), lock };
			try {
				return operation();
			} finally {
				this.preparationScope = undefined;
			}
		});
	}

	/** Journal exact command identity BEFORE durable task preparation can leave executable work. */
	notePreparation(allocation: WorkerProjectAllocation, preparation: WorkerProjectPreparation): void {
		const normalized = normalizePreparation(preparation);
		const scope = this.preparationScope;
		if (scope && !isDeepStrictEqual(scope.allocation, allocation))
			throw new Error("Worker preparation scope belongs to another allocation.");
		this.withAllocation(
			allocation,
			(entry, save) => {
				if (
					entry.reference ||
					entry.phase !== "allocating" ||
					(entry.preparation && !isDeepStrictEqual(entry.preparation, normalized))
				)
					throw new Error("Worker allocation preparation identity changed.");
				save({ ...entry, preparation: normalized });
			},
			scope?.lock,
		);
	}

	/** Persist the planned birth identity before the caller creates its transcript or task binding. */
	bindAllocation(allocation: WorkerProjectAllocation, reference: WorkerProjectContextReference): void {
		this.updateAllocation(allocation, (entry) => {
			if (entry.preparation && entry.preparation.logicalAgentId !== reference.logicalAgentId)
				throw new Error("Worker allocation preparation and transcript disagree.");
			if (entry.reference && !isDeepStrictEqual(entry.reference, reference))
				throw new Error("Worker allocation identity changed.");
			return { ...entry, reference: normalizeReference(reference) };
		});
	}

	/** Publication proves enrollment; later readers obtain availability only from that transcript. */
	publish(allocation: WorkerProjectAllocation): void {
		this.updateAllocation(allocation, (entry) => {
			if (!entry.reference) throw new Error("Worker allocation has no birth identity.");
			const { ownership } = this.inspectProjectContext(entry.reference, allocation.specializationKey);
			if (
				ownership.state !== "busy" ||
				ownership.claim.parentSessionId !== allocation.owner.parentSessionId ||
				ownership.claim.incarnation !== allocation.owner.incarnation
			)
				throw new Error("Worker allocation is not owned.");
			return { ...entry, phase: "published" };
		});
	}

	/** Failed preparation may have committed before throwing; settle its exact command before withdrawal. */
	cancelUnboundAllocation(allocation: WorkerProjectAllocation): void {
		this.withAllocation(allocation, (entry, save) =>
			this.settleUnboundEntry(allocation, entry, () => save(undefined)),
		);
	}

	/** Caller proves the prepared task is cancelled and has no agent binding or executor. */
	settleCancelledAllocation(
		allocation: WorkerProjectAllocation,
		withQuiescence: (operation: () => void) => boolean,
	): string | undefined {
		let sessionId: string | undefined;
		this.withAllocation(allocation, (entry, save) => {
			if (!entry.reference) {
				this.settleUnboundEntry(allocation, entry, () => save(undefined));
				return;
			}
			sessionId = entry.reference.resumeContext.sessionId;
			this.conversations.settleCancelledProjectSetup(
				{
					...this.roots,
					reference: entry.reference,
					...allocation,
					withQuiescence,
				},
				(enrolled) => save(this.settledSetupEntry(entry, enrolled)),
			);
		});
		return sessionId;
	}

	private settleUnboundEntry(allocation: WorkerProjectAllocation, entry: DirectoryEntry, release: () => void): void {
		if (entry.reference || entry.phase !== "allocating")
			throw new Error("Bound worker allocation requires reconciliation.");
		if (entry.preparation === undefined) throw new Error("Worker preparation evidence is missing.");
		this.recovery.settleUnbound(allocation, entry.preparation, "preparation_failed", release);
	}

	private settledSetupEntry(entry: DirectoryEntry, enrolled: boolean): DirectoryEntry | undefined {
		if (!enrolled && entry.phase === "published") throw new Error("Published worker enrollment is missing.");
		return enrolled ? { ...entry, phase: "published" } : undefined;
	}

	private updateAllocation(
		allocation: WorkerProjectAllocation,
		update: (entry: DirectoryEntry) => DirectoryEntry | undefined,
	): void {
		this.withAllocation(allocation, (entry, save) => save(update(entry)));
	}

	private withAllocation<T>(
		allocation: WorkerProjectAllocation,
		operation: (entry: DirectoryEntry, save: (next: DirectoryEntry | undefined) => void) => T,
		borrowedScope?: SynchronousFileLockScope,
	): T {
		const file = workerProjectSpecializationFile(this.roots.orchestrationHome, allocation.specializationKey);
		return withFileLockSync(
			file,
			() => {
				const entries = readDirectoryEntries(file);
				const index = entries.findIndex((entry) => entry.allocationId === allocation.allocationId);
				const entry = entries[index];
				if (!entry || !isDeepStrictEqual(entry.allocatedBy, allocation.owner))
					throw new Error("Worker allocation receipt is stale.");
				return operation(entry, (next) => {
					if (next) entries[index] = next;
					else entries.splice(index, 1);
					this.write(file, entries);
				});
			},
			{ borrowedScope },
		);
	}

	private write(file: string, entries: readonly DirectoryEntry[]): void {
		const content = JSON.stringify({ schemaVersion: 1, entries });
		if (Buffer.byteLength(content) > MAX_DIRECTORY_BYTES)
			throw new Error("Worker project directory exceeds its byte limit.");
		writeFileAtomicSync(file, content, { mode: 0o600 });
	}
}

function normalizeOwner(value: unknown): SpecialistContextOwner {
	if (!isPlainRecord(value) || typeof value.parentSessionId !== "string" || typeof value.incarnation !== "string")
		throw new Error("Worker allocation owner is invalid.");
	return {
		parentSessionId: requireBoundedTrimmedText(value.parentSessionId, 512, "Worker parent"),
		incarnation: requireBoundedTrimmedText(value.incarnation, 512, "Worker incarnation"),
	};
}

function normalizePreparation(value: unknown): WorkerProjectPreparation {
	if (!isPlainRecord(value) || typeof value.logicalAgentId !== "string" || typeof value.controlMessageId !== "string")
		throw new Error("Worker preparation is invalid.");
	return {
		logicalAgentId: requireBoundedTrimmedText(value.logicalAgentId, 512, "Worker preparation agent"),
		controlMessageId: requireBoundedTrimmedText(value.controlMessageId, 512, "Worker preparation command"),
	};
}

function normalizeReference(value: unknown): WorkerProjectContextReference {
	if (
		!isPlainRecord(value) ||
		typeof value.parentSessionId !== "string" ||
		typeof value.logicalAgentId !== "string" ||
		!isAgentIdentity({ agentId: value.logicalAgentId, resumeContext: value.resumeContext })
	)
		throw new Error("Worker project reference is invalid.");
	return {
		parentSessionId: requireBoundedTrimmedText(value.parentSessionId, 512, "Worker birth parent"),
		logicalAgentId: requireBoundedTrimmedText(value.logicalAgentId, 512, "Worker birth agent"),
		resumeContext: structuredClone(value.resumeContext) as WorkerProjectContextReference["resumeContext"],
	};
}

function readDirectoryEntries(file: string): DirectoryEntry[] {
	if (!existsSync(file)) return [];
	const value: unknown = JSON.parse(readBoundedTextFileSync(file, MAX_DIRECTORY_BYTES, "Worker project directory"));
	if (
		!isPlainRecord(value) ||
		value.schemaVersion !== 1 ||
		!Array.isArray(value.entries) ||
		value.entries.length > MAX_DIRECTORY_ENTRIES
	)
		throw new Error("Worker project directory is invalid.");
	const ids = new Set<string>();
	return value.entries.map((item: unknown) => {
		if (
			!isPlainRecord(item) ||
			typeof item.allocationId !== "string" ||
			(item.phase !== "allocating" && item.phase !== "published")
		)
			throw new Error("Worker allocation is invalid.");
		const allocationId = requireBoundedTrimmedText(item.allocationId, 128, "Worker allocation");
		if (ids.has(allocationId)) throw new Error("Worker allocation is duplicated.");
		ids.add(allocationId);
		const reference = item.reference === undefined ? undefined : normalizeReference(item.reference);
		if (item.phase === "published" && !reference) throw new Error("Published worker has no reference.");
		return {
			allocationId,
			allocatedBy: normalizeOwner(item.allocatedBy),
			phase: item.phase,
			...(item.preparation === undefined
				? {}
				: {
						preparation: item.preparation === null ? null : normalizePreparation(item.preparation),
					}),
			...(reference ? { reference } : {}),
		};
	});
}

/**
 * Whether a specialist directory of `home` names session `sessionId`, as the session that allocated a specialist or the
 * one its transcript was born in: that specialist is claimable by every session of the home, whose claims name its
 * transcript where the session's bundle holds it.
 */
export function projectSpecialistsNameSession(home: OrchestrationHome, sessionId: string): boolean {
	const dir = workerProjectSpecializationsDir(home);
	if (!existsSync(dir)) return false;
	return readBoundedDirectoryNamesSync(dir, MAX_SPECIALIZATION_FILES, "Worker project specializations").some(
		(name) =>
			/^[a-f0-9]{64}\.json$/.test(name) &&
			readDirectoryEntries(join(dir, name)).some(
				(entry) =>
					entry.allocatedBy.parentSessionId === sessionId || entry.reference?.parentSessionId === sessionId,
			),
	);
}
