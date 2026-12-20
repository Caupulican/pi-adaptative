/**
 * Diagnostic inspection, harness-notice projection, and owner-acknowledged repair for unresolved
 * continuous-chat summary accounting holds.
 */

import { getContextL2aRuntimePort } from "../../kernel/context-contracts.ts";
import type { HarnessNoticeObservation } from "../../kernel/harness-notice-contracts.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import type { ContinuousChatAccountingRepairResult, ContinuousChatUnresolvedCircuit } from "./continuous-chat-spend.ts";

export const CONTINUOUS_CHAT_ACCOUNTING_REPAIR_TOKEN = "I-accept-unmeasured-summary-cost";

export interface ContinuousChatAccountingHoldDiagnostic {
	readonly reasonKey: string;
	readonly count: number;
	readonly oldestDay?: string;
	readonly sessionIds: readonly string[];
	readonly circuits: readonly ContinuousChatUnresolvedCircuit[];
}

/** Summarizes owner-actionable unresolved circuits into a stable notice identity without leaking file paths. */
export function buildContinuousChatAccountingDiagnostic(
	circuits: readonly ContinuousChatUnresolvedCircuit[],
): ContinuousChatAccountingHoldDiagnostic | undefined {
	const actionable = circuits.filter((circuit) => circuit.ownerActionable);
	if (actionable.length === 0) return undefined;
	const tokens = [...new Set(actionable.map((circuit) => circuit.token))].sort();
	const reasonKey = sha256Json(tokens).slice(0, 16);
	let oldestDay: string | undefined;
	const sessionIds = new Set<string>();
	for (const circuit of actionable) {
		if (circuit.sessionDay && (oldestDay === undefined || circuit.sessionDay < oldestDay)) {
			oldestDay = circuit.sessionDay;
		}
		if (circuit.sessionId) sessionIds.add(circuit.sessionId);
	}
	return {
		reasonKey,
		count: actionable.length,
		...(oldestDay !== undefined ? { oldestDay } : {}),
		sessionIds: [...sessionIds],
		circuits: actionable,
	};
}

/** Formats concise non-path detail for owner notices and `/memory history` diagnostics. */
export function formatContinuousChatAccountingDetail(diagnostic: ContinuousChatAccountingHoldDiagnostic): string {
	const parts: string[] = [];
	if (diagnostic.oldestDay) parts.push(`oldest ${diagnostic.oldestDay}`);
	if (diagnostic.sessionIds.length > 0) {
		const shown = diagnostic.sessionIds.slice(0, 3).map((id) => id.slice(0, 8));
		const suffix = diagnostic.sessionIds.length > 3 ? ", …" : "";
		parts.push(`${diagnostic.sessionIds.length === 1 ? "session" : "sessions"} ${shown.join(", ")}${suffix}`);
	}
	return parts.join(", ");
}

/** Converts an owner-actionable accounting hold into a `HarnessNotice` observation (`"clear"` when resolved). */
export function continuousChatAccountingNotice(
	diagnostic: ContinuousChatAccountingHoldDiagnostic | undefined,
): HarnessNoticeObservation {
	if (diagnostic === undefined) return "clear";
	const detail = formatContinuousChatAccountingDetail(diagnostic);
	return getContextL2aRuntimePort().wordedNotice(
		`unresolved:${diagnostic.reasonKey}`,
		(words) => words.notices.continuousChatAccountingHeld(diagnostic.count, detail),
		undefined,
		"owner",
	);
}

/** Clears acknowledged unresolved accounting holds, refreshes health state, and wakes live summary dispatch. */
export async function repairContinuousChatAccountingHold(options: {
	acknowledge: (() => ContinuousChatAccountingRepairResult) | undefined;
	resumeRuntime?: () => Promise<void>;
	clearNotice?: () => void;
}): Promise<{ ok: boolean; message: string }> {
	if (!options.acknowledge) {
		return { ok: false, message: "Memory summary accounting is not available in this session." };
	}
	const words = getContextL2aRuntimePort().getInterfaceText().knowledgeCommands.memory;
	let result: ContinuousChatAccountingRepairResult;
	try {
		result = options.acknowledge();
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
	if (result.cleared > 0) {
		options.clearNotice?.();
		await options.resumeRuntime?.();
		return { ok: true, message: words.repairAccountingCleared(result.cleared, result.remaining) };
	}
	if (result.remaining > 0) {
		return { ok: false, message: words.repairAccountingActiveOwner(result.remaining) };
	}
	return { ok: true, message: words.repairAccountingNone };
}
