/**
 * `/memory` — the operator's authority over the managed memory files.
 *
 * The file store refuses to mutate a file that no longer matches its managed revision (drift). The
 * model cannot resolve that and must not; the operator can: adopt the on-disk content, or restore
 * the managed content. `drift` shows where each file stands.
 */
import {
	formatKnowledgeCollectionLine,
	formatTranscriptMemoryLines,
	sanitizeTranscriptHistoryForDiagnostics,
	type TranscriptHistoryStatus,
} from "../../core/context/memory-diagnostics.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import {
	CONTINUOUS_CHAT_ACCOUNTING_REPAIR_TOKEN,
	type ContinuousChatAccountingHoldDiagnostic,
	formatContinuousChatAccountingDetail,
} from "../../core/memory/continuous-chat-accounting-health.ts";
import type { KnowledgeCollectionStatus } from "../../core/memory/knowledge-collector.ts";
import type { ManagedMemoryDriftEntry, ManagedMemoryTarget } from "../../core/memory/providers/file-store.ts";

import type { MemorySystem } from "../../core/settings/settings-schema.ts";
import { plainLabel } from "../../presentation/plain-text.ts";

export interface MemoryCommandHost {
	getTranscriptHistoryStatus(): TranscriptHistoryStatus;
	getKnowledgeCollectionStatus(): KnowledgeCollectionStatus;
	memoryDriftReport(): Promise<ManagedMemoryDriftEntry[]>;
	memoryAcceptDrift(target: ManagedMemoryTarget): Promise<{ ok: boolean; message: string }>;
	memoryRestoreManaged(target: ManagedMemoryTarget): Promise<{ ok: boolean; message: string }>;
	forgetHistorySession(sessionId: string): Promise<{ ok: boolean; message: string }>;
	repairHistoryForgetState(): Promise<{ ok: boolean; message: string }>;
	getContinuousChatAccountingDiagnostic?(): ContinuousChatAccountingHoldDiagnostic | undefined;
	repairHistoryAccountingState?(): Promise<{ ok: boolean; message: string }>;
	getMemorySystem(): MemorySystem;
	setMemorySystem(system: MemorySystem): Promise<{ ok: boolean; message: string }>;
	showStatus(message: string): void;
	showError(message: string): void;
	showText(text: string): void;
}

export const MEMORY_COMMAND_USAGE =
	"/memory drift · /memory knowledge · /memory history · /memory history forget <session> <session> · /memory history repair-forget I-accept-lost-forgets · /memory history repair-accounting I-accept-unmeasured-summary-cost · /memory accept <memory|project|user> · /memory restore <memory|project|user> · /memory system [okf|icm]";

const TARGETS = new Set<ManagedMemoryTarget>(["memory", "project", "user"]);

function describe(entry: ManagedMemoryDriftEntry): string {
	const words = interfaceText().knowledgeCommands.memory;
	const state =
		entry.stateStatus !== "valid"
			? words.managedState(entry.stateStatus)
			: entry.drift
				? entry.emptyOnDisk
					? words.empty
					: words.driftedOne
				: words.inSyncOne;
	const managed = entry.managedChars !== undefined ? words.managedChars(entry.managedChars) : words.managedMissing;
	return words.entryLine(entry.target, entry.label, state, entry.currentChars, managed, entry.path);
}

/**
 * Past-session history recall as the operator sees it: the safe diagnostic lines plus the real failure
 * text the model-facing projection withholds (it may name a path). No history content is printed.
 */
function describeHistory(
	status: TranscriptHistoryStatus,
	accountingHold?: ContinuousChatAccountingHoldDiagnostic,
): string {
	const words = interfaceText().knowledgeCommands.memory;
	const lines = formatTranscriptMemoryLines(sanitizeTranscriptHistoryForDiagnostics(status));
	const indexingError = status.coverage?.lastError;
	if (indexingError) {
		const failing = (status.coverage?.activeFailures ?? 0) > 0;
		lines.push(
			failing
				? words.historyIndexingError(indexingError.at, indexingError.message)
				: words.historyOldIndexingError(indexingError.at, indexingError.message),
		);
	}
	// Only a worker that stopped serving (it carries `stoppedAt`) is a transport failure; a child session, a
	// memory switch or a failed start is not, and is labelled as plain unavailability.
	if (status.unavailableReason) {
		const label =
			status.transport?.stoppedAt !== undefined ? words.historyTransportStopped : words.historyUnavailable;
		lines.push(words.historyDetail(label, status.unavailableReason));
	}
	const retrievalError = status.latestRetrieval?.error;
	if (retrievalError) lines.push(words.historyRetrievalError(retrievalError));
	const hierarchy = status.hierarchy;
	if (hierarchy?.disabledReason) lines.push(words.historyHierarchyOff(hierarchy.disabledReason));
	if (hierarchy?.readAccessReason) lines.push(words.historyReadAccess(hierarchy.readAccessReason));
	for (const failure of hierarchy?.failures.slice(-5) ?? []) {
		lines.push(words.historyFailure(failure.level, plainLabel(failure.reason), failure.message));
	}
	for (const issue of hierarchy?.recoveryIssues ?? []) lines.push(words.historyRecovery(issue));
	// One slot the next cause overwrites, not cleared when its condition ends: its time says how old it is.
	const activeCause = hierarchy?.activeCause;
	if (activeCause) lines.push(words.historyFault(activeCause.at, activeCause.cause));
	const internalCause = hierarchy?.lastInternalError;
	// The newest event is the active fault when nothing benign happened after it: shown once, as the fault.
	if (
		internalCause &&
		!(activeCause && activeCause.cause === internalCause.cause && activeCause.at === internalCause.at)
	) {
		lines.push(words.historyInternalCause(internalCause.at, internalCause.cause));
	}
	const admission = hierarchy?.admission;
	if (admission?.blocked) lines.push(words.historySummariesHeld(admission.blocked.reason));
	if (admission?.heldReason) {
		const hold = admission.heldKind !== undefined ? words.historyHeldKind(plainLabel(admission.heldKind)) : "";
		lines.push(words.historyHeldJob(hold, admission.heldReason));
	}
	if (accountingHold) {
		lines.push(
			words.historyAccountingHeld(accountingHold.count, formatContinuousChatAccountingDetail(accountingHold)),
		);
	}
	return lines.join("\n");
}

export async function handleMemoryCommand(host: MemoryCommandHost, text: string): Promise<void> {
	const args = text.replace(/^\/memory\b/, "").trim();
	const [action = "drift", target, ...rest] = args.split(/\s+/).filter(Boolean);
	if (action === "drift" || action === "") {
		const entries = await host.memoryDriftReport();
		if (entries.length === 0) {
			host.showStatus(interfaceText().knowledgeCommands.memory.unavailable);
			return;
		}
		const drifted = entries.filter((entry) => entry.drift).length;
		host.showText(
			[
				drifted
					? interfaceText().knowledgeCommands.memory.drifted(drifted)
					: interfaceText().knowledgeCommands.memory.inSync,
				...entries.map(describe),
			].join("\n"),
		);
		return;
	}
	if (action === "knowledge") {
		if (target !== undefined) {
			host.showError(MEMORY_COMMAND_USAGE);
			return;
		}
		host.showText(formatKnowledgeCollectionLine(host.getKnowledgeCollectionStatus()));
		return;
	}
	if (action === "history") {
		if (target === undefined) {
			host.showText(
				describeHistory(host.getTranscriptHistoryStatus(), host.getContinuousChatAccountingDiagnostic?.()),
			);
			return;
		}
		if (target === "repair-forget") {
			// Repairing an unknown forget state can make sessions forgotten only in lost records summarizable again.
			if (rest.length !== 1 || rest[0] !== "I-accept-lost-forgets") {
				host.showError(interfaceText().knowledgeCommands.memory.repairAcknowledge);
				return;
			}
			const repaired = await host.repairHistoryForgetState();
			if (repaired.ok) host.showStatus(repaired.message);
			else host.showError(repaired.message);
			return;
		}
		if (target === "repair-accounting") {
			if (rest.length !== 1 || rest[0] !== CONTINUOUS_CHAT_ACCOUNTING_REPAIR_TOKEN) {
				host.showError(interfaceText().knowledgeCommands.memory.repairAccountingAcknowledge);
				return;
			}
			const repaired = host.repairHistoryAccountingState
				? await host.repairHistoryAccountingState()
				: { ok: false, message: "Memory summary accounting repair is not available in this host." };
			if (repaired.ok) host.showStatus(repaired.message);
			else host.showError(repaired.message);
			return;
		}
		// Forgetting revokes a session's derived summaries for good; the repeated session id is the confirmation.
		const [sessionId, repeated] = rest;
		if (target !== "forget" || sessionId === undefined || repeated !== sessionId || rest.length !== 2) {
			host.showError(
				target === "forget" ? interfaceText().knowledgeCommands.memory.repeatSessionId : MEMORY_COMMAND_USAGE,
			);
			return;
		}
		const result = await host.forgetHistorySession(sessionId);
		if (result.ok) host.showStatus(result.message);
		else host.showError(result.message);
		return;
	}
	if (action === "accept" || action === "restore") {
		if (!target || !TARGETS.has(target as ManagedMemoryTarget)) {
			host.showError(MEMORY_COMMAND_USAGE);
			return;
		}
		const result =
			action === "accept"
				? await host.memoryAcceptDrift(target as ManagedMemoryTarget)
				: await host.memoryRestoreManaged(target as ManagedMemoryTarget);
		if (result.ok) host.showStatus(result.message);
		else host.showError(result.message);
		return;
	}
	if (action === "system") {
		if (target === undefined) {
			host.showStatus(interfaceText().knowledgeCommands.memory.system(host.getMemorySystem()));
			return;
		}
		if (target !== "okf" && target !== "icm") {
			host.showError(MEMORY_COMMAND_USAGE);
			return;
		}
		const result = await host.setMemorySystem(target as MemorySystem);
		if (result.ok) host.showStatus(result.message);
		else host.showError(result.message);
		return;
	}
	host.showError(MEMORY_COMMAND_USAGE);
}
