import { countHistoryWork, historyWorkFallback } from "@caupulican/pi-ai/history-work";
import type { AssistantMessage } from "@caupulican/pi-ai/types";
import {
	checkpointHistoryOf,
	type MessageHistoryVersion,
	messageHistoryVersion,
	messageSourceOf,
	unchangedMessagePrefix,
} from "./message-revision.ts";
import type { AgentMessage } from "./types.ts";
import { isNonNegativeSafeInteger, isRecordObject } from "./utils/value-guards.ts";

const MAX_ACTIVE_VERIFICATION_OBLIGATIONS = 16;
/** Custom terminal handoffs must remain bounded before parsing or retaining their individual records. */
const MAX_VERIFICATION_EVENTS_PER_MESSAGE = MAX_ACTIVE_VERIFICATION_OBLIGATIONS;
export const MAX_VERIFICATION_ID_LENGTH = 128;
export const VERIFICATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** A durable bounded witness that more unresolved failures existed than individual slots can retain. */
export const VERIFICATION_OVERFLOW_ID = "_verification_overflow";
export const VERIFICATION_HANDOFF_REQUIRED_ERROR = "verification_handoff_required";
/** Stable kind identity for the durable, append-on-change obligation record (see
 * transient-records.ts). Never changes across the life of a conversation - it is the join key
 * `reconcileTransientRecords` uses to find the last recorded instance in durable history. */
export const VERIFICATION_OBLIGATION_TRANSIENT_KIND = "pi_verification_obligation";
/**
 * Custom message type an operator command appends to resolve obligations by their own authority.
 * The record is user-plane: only the operator's command writes it, the model has no tool for it, and
 * the resolution is never a passing test — goal evidence still needs a real receipt.
 */
export const VERIFICATION_DISMISSAL_CUSTOM_TYPE = "pi_verification_dismissal";
/** Bounded, human-readable identity that rides a record so nobody has to reason about an opaque id. */
export const MAX_VERIFICATION_COMMAND_LENGTH = 200;
export const MAX_VERIFICATION_CWD_LENGTH = 512;

type VerificationStatus = "failed" | "passed";

/** What the operator and the model can read about an obligation without decoding its id. */
export type VerificationObligationView = {
	id: string;
	command?: string;
	cwd?: string;
	/** Present when the obligation is an empty-test setup failure a corrected bash may repair. */
	setupRepairGroup?: string;
};

export type VerificationRecord = {
	version: 1;
	id: string;
	status: VerificationStatus;
	originTaskId?: string;
	outcome?: "executed" | "setup_failed" | "unconfirmed";
	/** Explicit strength of host evidence. Absence is not an executed-test witness. */
	evidence?: "tests" | "command";
	/** Host-derived identity of equivalent requested checks within one workspace. */
	repairGroup?: string;
	/** Requested setup replacement; the tracker validates its scope, phase and ordering. */
	repairOf?: string;
	/** The verification as it was run, bounded; display only, never identity. */
	command?: string;
	/** Where it ran, bounded; display only, never identity. */
	cwd?: string;
};

type VerificationOrder = {
	starts: [string, number][];
	failures: [string, number][];
	resolutions: [string, number][];
};

export type VerificationObligationSnapshotDetails = {
	piVerificationObligations: {
		version: 1;
		activeIds: string[];
		order?: VerificationOrder;
		overflowGeneration?: number;
		setupFailures?: Array<{ id: string; repairGroup: string }>;
		descriptions?: Array<{ id: string; command?: string; cwd?: string }>;
	};
};

export type VerificationDismissalDetails = {
	piVerificationDismissal: { version: 1; ids: string[]; overflowGeneration?: number; note?: string };
};

/** Lost identities require a single explicit target and the generation observed by the tracker. */
export function createVerificationDismissalDetails(
	ids: readonly string[],
	note?: string,
	generation?: number,
): VerificationDismissalDetails | undefined {
	const overflow = generation !== undefined && ids.length === 1 && ids[0] === VERIFICATION_OVERFLOW_ID;
	const canonical = boundedCanonicalIds(ids.filter((id) => overflow || id !== VERIFICATION_OVERFLOW_ID));
	if (!canonical?.length) return undefined;
	const trimmed = note?.trim().slice(0, MAX_VERIFICATION_COMMAND_LENGTH);
	return {
		piVerificationDismissal: {
			version: 1,
			ids: canonical,
			...(overflow ? { overflowGeneration: generation } : {}),
			...(trimmed ? { note: trimmed } : {}),
		},
	};
}

function readVerificationDismissal(details: unknown, overflowGeneration: number): string[] | undefined {
	if (!isRecordObject(details)) return undefined;
	const candidate = ownDataValue(details, "piVerificationDismissal");
	if (!isRecordObject(candidate)) return undefined;
	if (ownDataValue(candidate, "version") !== 1) return undefined;
	const ids = ownDataValue(candidate, "ids");
	if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === "string")) return undefined;
	if (
		ids.includes(VERIFICATION_OVERFLOW_ID) &&
		(ids.length !== 1 || ownDataValue(candidate, "overflowGeneration") !== overflowGeneration)
	)
		return undefined;
	return boundedCanonicalIds(ids);
}

function boundedDisplayText(value: unknown, limit: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
	if (!text) return undefined;
	return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

export function ownDataValue(record: object, key: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(record, key);
	return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

function isVerificationId(value: unknown): value is string {
	return (
		typeof value === "string" && value.length <= MAX_VERIFICATION_ID_LENGTH && VERIFICATION_ID_PATTERN.test(value)
	);
}

function isSnapshotVerificationId(value: unknown): value is string {
	return value === VERIFICATION_OVERFLOW_ID || isVerificationId(value);
}

function readVerificationRecord(candidate: unknown): VerificationRecord | undefined {
	if (!isRecordObject(candidate)) return undefined;
	const version = ownDataValue(candidate, "version");
	const id = ownDataValue(candidate, "id");
	const status = ownDataValue(candidate, "status");
	const originTaskId = ownDataValue(candidate, "originTaskId");
	const outcome = ownDataValue(candidate, "outcome");
	const evidence = ownDataValue(candidate, "evidence");
	const repairGroup = ownDataValue(candidate, "repairGroup");
	const repairOf = ownDataValue(candidate, "repairOf");
	const command = boundedDisplayText(ownDataValue(candidate, "command"), MAX_VERIFICATION_COMMAND_LENGTH);
	const cwd = boundedDisplayText(ownDataValue(candidate, "cwd"), MAX_VERIFICATION_CWD_LENGTH);
	if (version !== 1 || !isVerificationId(id) || (status !== "failed" && status !== "passed")) return undefined;
	if (originTaskId !== undefined && !isVerificationId(originTaskId)) return undefined;
	if (outcome !== undefined && outcome !== "executed" && outcome !== "setup_failed" && outcome !== "unconfirmed")
		return undefined;
	if (status === "passed" && outcome !== undefined && outcome !== "executed") return undefined;
	if (evidence !== undefined && evidence !== "tests" && evidence !== "command") return undefined;
	if (repairGroup !== undefined && !isVerificationId(repairGroup)) return undefined;
	if (repairOf !== undefined && !isVerificationId(repairOf)) return undefined;
	return {
		version,
		id,
		status,
		...(originTaskId !== undefined ? { originTaskId } : {}),
		...(outcome !== undefined ? { outcome } : {}),
		...(evidence !== undefined ? { evidence } : {}),
		...(repairGroup !== undefined ? { repairGroup } : {}),
		...(repairOf !== undefined ? { repairOf } : {}),
		...(command !== undefined ? { command } : {}),
		...(cwd !== undefined ? { cwd } : {}),
	};
}

function readToolVerificationRecord(details: unknown): VerificationRecord | undefined {
	if (!isRecordObject(details)) return undefined;
	return readVerificationRecord(ownDataValue(details, "piVerification"));
}

function readBackgroundTask(details: unknown): { present: boolean; taskId?: string; placeholder?: boolean } {
	if (!isRecordObject(details)) return { present: false };
	const taskId = ownDataValue(details, "taskId");
	if (taskId === undefined) return { present: false };
	if (!isVerificationId(taskId)) return { present: true };
	const sessionId = ownDataValue(details, "sessionId");
	return {
		present: true,
		taskId,
		placeholder: ownDataValue(details, "status") === "running" && isVerificationId(sessionId),
	};
}

function boundedCanonicalIds(activeIds: readonly string[]): string[] | undefined {
	if (activeIds.length > MAX_ACTIVE_VERIFICATION_OBLIGATIONS) return undefined;
	const sortedIds = [...activeIds].sort();
	for (let index = 0; index < sortedIds.length; index++) {
		const id = sortedIds[index];
		if (!isSnapshotVerificationId(id) || (index > 0 && id === sortedIds[index - 1])) return undefined;
	}
	return sortedIds;
}

/**
 * A per-id list riding the snapshot: absent means empty, and anything unbounded, duplicated,
 * malformed, or naming an id the snapshot does not retain rejects the whole snapshot. The
 * reader decides what one entry means; undefined from it rejects, null skips the entry.
 */
function canonicalSnapshotList<T extends { id: string }>(
	value: unknown,
	activeIds: readonly string[],
	isId: (id: unknown) => id is string,
	readEntry: (candidate: object, id: string) => T | null | undefined,
): T[] | undefined {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > activeIds.length) return undefined;
	const seen = new Set<string>();
	const records: T[] = [];
	for (const candidate of value) {
		if (!isRecordObject(candidate)) return undefined;
		const id = ownDataValue(candidate, "id");
		if (!isId(id) || !activeIds.includes(id) || seen.has(id)) return undefined;
		seen.add(id);
		const record = readEntry(candidate, id);
		if (record === undefined) return undefined;
		if (record !== null) records.push(record);
	}
	return records.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

function canonicalSetupFailures(
	value: unknown,
	activeIds: readonly string[],
): Array<{ id: string; repairGroup: string }> | undefined {
	return canonicalSnapshotList(value, activeIds, isVerificationId, (candidate, id) => {
		const repairGroup = ownDataValue(candidate, "repairGroup");
		return isVerificationId(repairGroup) ? { id, repairGroup } : undefined;
	});
}

// Relative ranks preserve ties and ordering even when the entire pre-checkpoint transcript is dropped.
const MAX_ORDER_RANK = MAX_ACTIVE_VERIFICATION_OBLIGATIONS * 3;
function readVerificationOrder(raw: unknown, active: readonly string[]): VerificationOrder | undefined {
	if (!isRecordObject(raw)) return undefined;
	const read = (key: keyof VerificationOrder, valid: (id: string) => boolean) => {
		const entries = ownDataValue(raw, key);
		if (!Array.isArray(entries) || entries.length > MAX_ACTIVE_VERIFICATION_OBLIGATIONS) return undefined;
		const values = new Map<string, number>();
		for (const pair of entries) {
			if (!Array.isArray(pair) || pair.length !== 2) return undefined;
			const id = ownDataValue(pair, "0");
			const rank = ownDataValue(pair, "1");
			if (
				typeof id !== "string" ||
				!valid(id) ||
				values.has(id) ||
				typeof rank !== "number" ||
				!Number.isSafeInteger(rank) ||
				rank < 0 ||
				rank >= MAX_ORDER_RANK
			)
				return undefined;
			values.set(id, rank);
		}
		return [...values];
	};
	const starts = read("starts", isVerificationId);
	const failures = read("failures", (id) => active.includes(id));
	const resolutions = read("resolutions", (id) => isSnapshotVerificationId(id) && !active.includes(id));
	if (!starts || !failures || failures.length !== active.length || !resolutions) return undefined;
	return { starts, failures, resolutions };
}

function readVerificationObligationSnapshot(
	details: unknown,
): VerificationObligationSnapshotDetails["piVerificationObligations"] | undefined {
	if (!isRecordObject(details)) return undefined;
	const candidate = ownDataValue(details, "piVerificationObligations");
	if (!isRecordObject(candidate)) return undefined;
	if (ownDataValue(candidate, "version") !== 1) return undefined;
	const activeIds = ownDataValue(candidate, "activeIds");
	if (!Array.isArray(activeIds) || !activeIds.every((id): id is string => typeof id === "string")) return undefined;
	const canonicalIds = boundedCanonicalIds(activeIds);
	if (!canonicalIds?.every((id, index) => id === activeIds[index])) return undefined;
	const generation = ownDataValue(candidate, "overflowGeneration");
	if (generation !== undefined && !isNonNegativeSafeInteger(generation)) return undefined;
	const order = readVerificationOrder(ownDataValue(candidate, "order"), canonicalIds);
	const rawSetup = ownDataValue(candidate, "setupFailures");
	const setupFailures = canonicalSetupFailures(rawSetup, canonicalIds);
	if (!setupFailures) return undefined;
	if (
		Array.isArray(rawSetup) &&
		!setupFailures.every((entry, index) => ownDataValue(rawSetup[index], "id") === entry.id)
	)
		return undefined;
	const descriptions = canonicalDescriptions(ownDataValue(candidate, "descriptions"), canonicalIds);
	if (!descriptions) return undefined;
	return {
		version: 1,
		activeIds: canonicalIds,
		...(generation ? { overflowGeneration: generation } : {}),
		...(order ? { order } : {}),
		...(setupFailures.length ? { setupFailures } : {}),
		...(descriptions.length ? { descriptions } : {}),
	};
}

/** Display descriptions ride the snapshot only for ids it retains; an entry without text is dropped, never trusted. */
function canonicalDescriptions(
	value: unknown,
	activeIds: readonly string[],
): Array<{ id: string; command?: string; cwd?: string }> | undefined {
	return canonicalSnapshotList(value, activeIds, isSnapshotVerificationId, (candidate, id) => {
		const command = boundedDisplayText(ownDataValue(candidate, "command"), MAX_VERIFICATION_COMMAND_LENGTH);
		const cwd = boundedDisplayText(ownDataValue(candidate, "cwd"), MAX_VERIFICATION_CWD_LENGTH);
		if (command === undefined && cwd === undefined) return null;
		return { id, ...(command !== undefined ? { command } : {}), ...(cwd !== undefined ? { cwd } : {}) };
	});
}

function readVerificationEvents(details: unknown): VerificationRecord[] | typeof VERIFICATION_OVERFLOW_ID | undefined {
	if (!isRecordObject(details)) return undefined;
	const events = ownDataValue(details, "piVerificationEvents");
	if (!Array.isArray(events)) return undefined;
	if (events.length > MAX_VERIFICATION_EVENTS_PER_MESSAGE) return VERIFICATION_OVERFLOW_ID;
	const records: VerificationRecord[] = [];
	for (const event of events) {
		const record = readVerificationRecord(event);
		if (!record) return undefined;
		records.push(record);
	}
	return records;
}

/** Creates the one canonical, bounded compaction detail shape for active obligations. */
export function createVerificationObligationSnapshotDetails(
	activeIds: readonly string[],
	setupFailures?: readonly { id: string; repairGroup: string }[],
	descriptions?: readonly { id: string; command?: string; cwd?: string }[],
	overflowGeneration = 0,
): VerificationObligationSnapshotDetails | undefined {
	const canonicalIds = boundedCanonicalIds(activeIds);
	if (!canonicalIds) return undefined;
	const canonicalSetup = canonicalSetupFailures(setupFailures, canonicalIds);
	if (!canonicalSetup) return undefined;
	const canonicalDescribed = canonicalDescriptions(descriptions, canonicalIds);
	if (!canonicalDescribed) return undefined;
	return {
		piVerificationObligations: {
			version: 1,
			activeIds: canonicalIds,
			...(overflowGeneration ? { overflowGeneration } : {}),
			...(canonicalSetup.length ? { setupFailures: canonicalSetup } : {}),
			...(canonicalDescribed.length ? { descriptions: canonicalDescribed } : {}),
		},
	};
}

/** First line of the obligation instruction and its cleared record; it also names the record in a tail pointer. */
export const VERIFICATION_OBLIGATIONS_HEADER = "ACTIVE VERIFICATION FAILURES";

function formatActiveVerificationFailures(
	ids: readonly string[],
	setupGroups: ReadonlyMap<string, string>,
	descriptions: ReadonlyMap<string, { command?: string; cwd?: string }>,
): string | undefined {
	if (ids.length === 0) return undefined;
	const describe = (id: string): string => {
		const description = descriptions.get(id);
		const where = description?.cwd ? ` (in ${description.cwd})` : "";
		const what = description?.command ? ` — ${description.command}${where}` : "";
		const setup = setupGroups.has(id) ? ` (empty-test setup; corrected bash may set repairOf="${id}")` : "";
		return `- ${id}${what}${setup}`;
	};
	return [
		VERIFICATION_OBLIGATIONS_HEADER,
		"Trusted verification obligations remain unresolved. A trusted pass of the same command in the same directory resolves an obligation. An explicitly linked empty-test setup repair also requires matching test arguments within the same workspace and a later executed pass.",
		"Analyze the red output and relevant changes, inspect and repair the authoritative owner, then rerun the same verification.",
		"Unrelated successful tools do not clear an obligation. The goal cannot be completed while any verification obligation remains active.",
		`An active ${VERIFICATION_OVERFLOW_ID} means bounded history lost individual failure identities; tool passes never clear that overflow obligation.`,
		"If verification cannot be completed, explain the completed work, remaining failures, and next action in ordinary prose. The host retains unresolved status separately; no special answer format is required. When the failure came from the environment rather than the code, say so: the operator resolves such obligations with /verify.",
		"Active obligations:",
		...ids.map(describe),
	].join("\n");
}

/**
 * Text for the durable record appended the moment the LAST active obligation resolves (see
 * transient-records.ts's `TransientRecordSlot.clearedText`). Without this explicit record,
 * append-on-change would leave the most recent ACTIVE instruction sitting in history with nothing
 * after it saying otherwise - indistinguishable, to a reader of the raw transcript, from "still
 * active, unchanged since it was last sent".
 */
export const VERIFICATION_OBLIGATIONS_CLEARED_TEXT =
	`${VERIFICATION_OBLIGATIONS_HEADER}\n` +
	"All verification obligations that were active earlier in this " +
	"conversation have since resolved through trusted passing verification, validated setup repair, or the " +
	"operator's dismissal. None are currently active; no id-specific completion format is required.";

/**
 * Tracks trusted verification obligations from tool results and host-owned transcript checkpoints.
 * The instruction is projected only at the provider boundary; provider text cannot create or clear one.
 */
export class VerificationObligationTracker {
	private readonly activeIds = new Map<string, true>();
	private readonly activeSetupGroups = new Map<string, string>();
	/** Display identity of each active obligation, bounded; never consulted for resolution. */
	private readonly descriptions = new Map<string, { command?: string; cwd?: string }>();
	/**
	 * Obligations opened or re-failed by THIS run (records seen after the constructor's history
	 * replay). Only these mark the run's terminal answer as unresolved: an obligation a previous run
	 * left behind still blocks goal completion and stays listed, but a later answer is an answer.
	 */
	private readonly openedThisRun = new Set<string>();
	private replaying = false;
	/** First transcript position of each host-owned background placeholder. */
	private readonly backgroundTaskRevisions = new Map<string, number>();
	/** Revision of each retained active identity; omitted identities cannot be cleared by a stale pass. */
	private readonly activeRevisions = new Map<string, number>();
	/** Retain recent resolutions while older background receipts can still arrive. */
	private readonly resolvedRevisions = new Map<string, number>();
	/** A queued operator dismissal may acknowledge only the loss observed when it was issued. */
	private overflowGeneration = 0;
	private covered?: WeakSet<AgentMessage>;
	private transcriptRevision = 0;

	constructor(messages: readonly AgentMessage[] = []) {
		this.replayAdditional(messages);
	}

	private resetHistory(generation: number): void {
		this.activeIds.clear();
		this.activeSetupGroups.clear();
		this.descriptions.clear();
		this.activeRevisions.clear();
		this.backgroundTaskRevisions.clear();
		this.resolvedRevisions.clear();
		this.overflowGeneration = generation;
		this.covered = undefined;
	}

	/**
	 * Rebuild from a replaced context inside the SAME run (the loop swaps its context between
	 * provider turns). The failures this run already produced stay this run's: only the active set is
	 * recomputed, and an id the replay no longer holds active drops out of the run's own set.
	 */
	restore(messages: readonly AgentMessage[]): void {
		this.resetHistory(0);
		this.transcriptRevision = 0;
		this.replayAdditional(messages);
		for (const id of [...this.openedThisRun]) if (!this.activeIds.has(id)) this.openedThisRun.delete(id);
	}

	/** A run owns new failures separately from the retained transcript's bounded baseline. */
	forkRun(): VerificationObligationTracker {
		const run = new VerificationObligationTracker();
		for (const [key, value] of this.activeIds) run.activeIds.set(key, value);
		for (const [key, value] of this.activeSetupGroups) run.activeSetupGroups.set(key, value);
		for (const [key, value] of this.descriptions) run.descriptions.set(key, value);
		for (const [key, value] of this.activeRevisions) run.activeRevisions.set(key, value);
		for (const [key, value] of this.backgroundTaskRevisions) run.backgroundTaskRevisions.set(key, value);
		for (const [key, value] of this.resolvedRevisions) run.resolvedRevisions.set(key, value);
		run.covered = this.covered;
		run.overflowGeneration = this.overflowGeneration;
		run.transcriptRevision = this.transcriptRevision;
		return run;
	}

	/** History belongs to earlier runs: it shapes the active set but never this run's own failures. */
	replayAdditional(messages: readonly AgentMessage[]): void {
		this.replaying = true;
		try {
			this.record(messages);
		} finally {
			this.replaying = false;
		}
	}

	record(messages: readonly AgentMessage[]): void {
		for (const message of messages) {
			const revision = ++this.transcriptRevision;
			if (message.role === "compactionSummary") {
				const snapshot = readVerificationObligationSnapshot(message.details);
				if (!snapshot) continue;
				this.resetHistory(snapshot.overflowGeneration ?? 0);
				this.covered = checkpointHistoryOf(message);
				const order = snapshot.order;
				if (order) {
					for (const [id, rank] of order.starts)
						this.backgroundTaskRevisions.set(id, revision - MAX_ORDER_RANK + rank);
					for (const [id, rank] of order.resolutions)
						this.resolvedRevisions.set(id, revision - MAX_ORDER_RANK + rank);
					for (const [id, rank] of order.failures) {
						this.activeIds.set(id, true);
						this.activeRevisions.set(id, revision - MAX_ORDER_RANK + rank);
					}
				} else {
					for (const id of snapshot.activeIds) {
						this.activeIds.set(id, true);
						this.activeRevisions.set(id, revision);
					}
				}
				for (const record of snapshot.setupFailures ?? [])
					this.activeSetupGroups.set(record.id, record.repairGroup);
				for (const record of snapshot.descriptions ?? [])
					this.descriptions.set(record.id, { command: record.command, cwd: record.cwd });
				continue;
			}
			if (this.covered?.has(messageSourceOf(message))) continue;
			if (message.role === "custom" && message.customType === VERIFICATION_DISMISSAL_CUSTOM_TYPE) {
				// The operator's own record: their authority resolves, and nothing else about the
				// record is trusted (a malformed one is ignored, never widened).
				for (const id of readVerificationDismissal(message.details, this.overflowGeneration) ?? [])
					this.applyRecord({ version: 1, id, status: "passed" }, revision, true);
				continue;
			}
			const background = readBackgroundTask(message.role === "toolResult" ? message.details : undefined);
			const placeholderTaskId = background.placeholder ? background.taskId : undefined;
			if (placeholderTaskId && !this.backgroundTaskRevisions.has(placeholderTaskId)) {
				while (this.backgroundTaskRevisions.size >= MAX_ACTIVE_VERIFICATION_OBLIGATIONS) {
					const oldestTaskId = this.backgroundTaskRevisions.keys().next().value;
					if (oldestTaskId === undefined) break;
					this.backgroundTaskRevisions.delete(oldestTaskId);
				}
				this.backgroundTaskRevisions.set(placeholderTaskId, revision);
			}
			const records =
				message.role === "toolResult"
					? [readToolVerificationRecord(message.details)].filter(
							(record): record is VerificationRecord => record !== undefined,
						)
					: message.role === "custom"
						? readVerificationEvents(message.details)
						: undefined;
			if (!records) continue;
			if (records === VERIFICATION_OVERFLOW_ID) {
				this.applyRecord({ version: 1, id: VERIFICATION_OVERFLOW_ID, status: "failed" }, revision, false);
				continue;
			}
			for (const record of records) {
				const backgroundRevision = record.originTaskId
					? this.backgroundTaskRevisions.get(record.originTaskId)
					: undefined;
				const isBackgroundRecord =
					message.role === "custom" || background.present || record.originTaskId !== undefined;
				const originMatchesSource =
					message.role === "custom"
						? record.originTaskId !== undefined
						: record.originTaskId === undefined
							? !background.present
							: background.present && background.taskId === record.originTaskId;
				const ordered = originMatchesSource && (!isBackgroundRecord || backgroundRevision !== undefined);
				const canClear = ordered && (message.role !== "toolResult" || message.isError !== true);
				this.applyRecord(
					ordered ? record : { ...record, outcome: "unconfirmed" },
					ordered ? (backgroundRevision ?? revision) : revision,
					canClear,
				);
			}
		}
	}

	private forgetActive(id: string): void {
		this.activeIds.delete(id);
		this.activeRevisions.delete(id);
		this.activeSetupGroups.delete(id);
		this.descriptions.delete(id);
		this.openedThisRun.delete(id);
	}

	private resolveVerification(id: string, revision: number): void {
		this.forgetActive(id);
		if (!this.backgroundTaskRevisions.size) return;
		this.resolvedRevisions.delete(id);
		if (this.resolvedRevisions.size >= MAX_ACTIVE_VERIFICATION_OBLIGATIONS) {
			// shortcut: after eviction a late failure reopens the check conservatively. Retain
			// per-task proof instead when background starts carry the exact check identity.
			const oldest = this.resolvedRevisions.keys().next().value;
			if (oldest !== undefined) this.resolvedRevisions.delete(oldest);
		}
		this.resolvedRevisions.set(id, revision);
	}

	private superseded(id: string, revision: number): boolean {
		const previousRevision = this.activeRevisions.get(id) ?? this.resolvedRevisions.get(id);
		return previousRevision !== undefined && revision < previousRevision;
	}

	/** A terminal awaiting handoff uses the same start order as the eventual transcript receipt. */
	isBackgroundResultSuperseded(id: string, taskId: string): boolean {
		const start = this.backgroundTaskRevisions.get(taskId);
		return start !== undefined && this.superseded(id, start);
	}

	private applyRecord(record: VerificationRecord, revision: number, canClear: boolean): void {
		if (this.superseded(record.id, revision)) return;
		if (record.status === "passed") {
			if (!canClear) return;
			const repairedRevision = record.repairOf === undefined ? undefined : this.activeRevisions.get(record.repairOf);
			if (
				record.repairOf !== undefined &&
				record.outcome === "executed" &&
				record.repairGroup !== undefined &&
				this.activeSetupGroups.get(record.repairOf) === record.repairGroup &&
				repairedRevision !== undefined &&
				revision > repairedRevision
			) {
				this.resolveVerification(record.repairOf, revision);
			}
			this.resolveVerification(record.id, revision);
			return;
		}
		const setupGroup =
			record.outcome === "setup_failed" &&
			record.repairGroup !== undefined &&
			(!this.activeIds.has(record.id) || this.activeSetupGroups.get(record.id) === record.repairGroup)
				? record.repairGroup
				: undefined;
		this.resolvedRevisions.delete(record.id);
		// Refresh an existing identity in insertion order. Reserve one slot for lost identities.
		this.activeIds.delete(record.id);
		if (this.activeIds.size >= MAX_ACTIVE_VERIFICATION_OBLIGATIONS) {
			for (const id of this.activeIds.keys()) {
				if (id === VERIFICATION_OVERFLOW_ID) continue;
				this.forgetActive(id);
				break;
			}
			const alreadyOverflowed = this.activeIds.has(VERIFICATION_OVERFLOW_ID);
			this.recordOverflow(revision);
			if (!alreadyOverflowed) return;
		} else if (record.id === VERIFICATION_OVERFLOW_ID) {
			this.recordOverflow(revision);
			return;
		}
		this.activeIds.set(record.id, true);
		this.activeRevisions.set(record.id, revision);
		if (!this.replaying) this.openedThisRun.add(record.id);
		if (record.command !== undefined || record.cwd !== undefined) {
			this.descriptions.set(record.id, {
				...(record.command !== undefined ? { command: record.command } : {}),
				...(record.cwd !== undefined ? { cwd: record.cwd } : {}),
			});
		}
		if (setupGroup !== undefined) this.activeSetupGroups.set(record.id, setupGroup);
		else this.activeSetupGroups.delete(record.id);
	}

	private recordOverflow(revision: number): void {
		this.overflowGeneration++;
		this.resolvedRevisions.delete(VERIFICATION_OVERFLOW_ID);
		this.activeIds.set(VERIFICATION_OVERFLOW_ID, true);
		this.activeRevisions.set(VERIFICATION_OVERFLOW_ID, revision);
		if (!this.replaying) this.openedThisRun.add(VERIFICATION_OVERFLOW_ID);
	}

	/**
	 * Bounded instruction naming every currently active obligation, or `undefined` when none are
	 * active. Meant for the request's trailing transient position (see
	 * `AgentContext.trailingInstruction` and `provider-request-planner.ts`), never for
	 * `systemPrompt`: unlike the system prompt, the trailing region is not byte zero of the request,
	 * so this can change turn to turn - as obligations appear and resolve - without invalidating the
	 * provider's cached prefix.
	 */
	requestInstruction(): string | undefined {
		return formatActiveVerificationFailures(this.getActiveIds(), this.activeSetupGroups, this.descriptions);
	}

	/** Every active obligation with what the operator can read about it, in deterministic order. */
	getActiveObligations(): VerificationObligationView[] {
		return this.getActiveIds().map((id) => {
			const description = this.descriptions.get(id);
			const setupRepairGroup = this.activeSetupGroups.get(id);
			return {
				id,
				...(description?.command !== undefined ? { command: description.command } : {}),
				...(description?.cwd !== undefined ? { cwd: description.cwd } : {}),
				...(setupRepairGroup !== undefined ? { setupRepairGroup } : {}),
			};
		});
	}

	/**
	 * A user message delivered mid-run opens a new subject. What the run failed before it belongs to
	 * the earlier subject: it stays active (listed, blocking goal completion, pausing continuation)
	 * but no longer marks the answer to the new subject as unresolved. A failure the new subject
	 * produces is its own. Without this, a question asked while a goal's checks were red had its
	 * answer withheld for checks it never touched (2026-09-10 census).
	 */
	beginSubject(): void {
		this.openedThisRun.clear();
	}

	/** Ids this run opened or re-failed; what makes the run's own terminal answer unresolved. */
	getIdsOpenedThisRun(): readonly string[] {
		return [...this.openedThisRun].filter((id) => this.activeIds.has(id)).sort();
	}

	/**
	 * Compose the same instruction directly into an arbitrary system prompt string. Kept for callers
	 * that genuinely want system-prompt composition (e.g. a one-shot request with no separate
	 * trailing channel); the agent loop itself uses {@link requestInstruction} instead so this text
	 * never sits at byte zero of a multi-turn run's request.
	 */
	appendSystemPrompt(systemPrompt: string): string {
		const instruction = this.requestInstruction();
		if (!instruction) return systemPrompt;
		return systemPrompt ? `${systemPrompt}\n\n${instruction}` : instruction;
	}

	/** Returns the bounded active obligation identities in deterministic order. */
	getActiveIds(): readonly string[] {
		return [...this.activeIds.keys()].sort();
	}

	/** Bulk dismissal never acknowledges lost identities. Only an explicit operator target can do so. */
	createDismissalDetails(ids: readonly string[], note?: string): VerificationDismissalDetails | undefined {
		return createVerificationDismissalDetails(
			ids.filter((id) => this.activeIds.has(id)),
			note,
			ids.length === 1 ? this.overflowGeneration : undefined,
		);
	}

	/** Capture both unresolved identities and the bounded proof permitting setup repair. */
	createSnapshotDetails(): VerificationObligationSnapshotDetails | undefined {
		const details = createVerificationObligationSnapshotDetails(
			this.getActiveIds(),
			[...this.activeSetupGroups].map(([id, repairGroup]) => ({ id, repairGroup })),
			[...this.descriptions].map(([id, description]) => ({ id, ...description })),
			this.overflowGeneration,
		);
		if (details && (this.backgroundTaskRevisions.size || this.activeIds.size > 1)) {
			const revisions = new Set([
				...this.backgroundTaskRevisions.values(),
				...this.activeRevisions.values(),
				...this.resolvedRevisions.values(),
			]);
			const ranks = new Map([...revisions].sort((a, b) => a - b).map((value, index) => [value, index]));
			const ranked = (entries: Map<string, number>): [string, number][] =>
				[...entries].map(([id, rev]) => [id, ranks.get(rev)!]);
			details.piVerificationObligations.order = {
				starts: ranked(this.backgroundTaskRevisions),
				failures: [...this.activeIds.keys()].map((id) => [id, ranks.get(this.activeRevisions.get(id)!)!]),
				resolutions: ranked(this.resolvedRevisions),
			};
		}
		return details;
	}

	/**
	 * Retains the model's handoff while preventing the run that produced an unresolved failure from
	 * reporting success. Obligations inherited from earlier runs do not make a later answer an
	 * error: they stay listed and keep blocking goal completion, which is where completion is claimed.
	 */
	enforceTerminalMessage(message: AssistantMessage): AssistantMessage {
		if (
			message.stopReason === "error" ||
			message.stopReason === "aborted" ||
			message.content.some((block) => block.type === "toolCall") ||
			this.getIdsOpenedThisRun().length === 0
		) {
			return message;
		}
		return {
			...message,
			stopReason: "error",
			errorMessage: VERIFICATION_HANDOFF_REQUIRED_ERROR,
		};
	}
}

/** Passing a command alone cannot establish that tests actually executed. */
export function isPassingTestVerification(record: VerificationRecord | undefined): record is VerificationRecord {
	return record?.status === "passed" && record.outcome === "executed" && record.evidence === "tests";
}

/** Preserve validated verification metadata when the normal failure projection replaces details. */
export function retainedVerificationDetails(details: unknown): { piVerification: VerificationRecord } | undefined {
	const record = readToolVerificationRecord(details);
	return record ? { piVerification: record } : undefined;
}

/** Cache the bounded verification baseline for one conversation and read only its newly appended rows. */
export class VerificationHistory {
	private readonly baseline = new VerificationObligationTracker();
	private version: MessageHistoryVersion | undefined;
	private length = 0;

	startRun(messages: readonly AgentMessage[]): VerificationObligationTracker {
		const version = messageHistoryVersion(messages);
		if (this.version && version && unchangedMessagePrefix(this.version, version) === this.length) {
			this.baseline.replayAdditional(messages.slice(this.length));
		} else {
			if (this.length > 0) {
				countHistoryWork(messages, "oldRowsRead", Math.min(this.length, messages.length));
				historyWorkFallback(messages, version ? "verification-history-edited" : "verification-history-unowned");
			}
			this.baseline.restore(messages);
		}
		this.version = version;
		this.length = messages.length;
		return this.baseline.forkRun();
	}
}
