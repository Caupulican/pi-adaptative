import { BACKGROUND_TOOL_COMPLETION_TYPE } from "../../kernel/background-tool-handoff-text.ts";
import { sessionHistoryMessage } from "../../kernel/session/session-context-builder.ts";
import { GOAL_STATE_CUSTOM_TYPE, type SessionEntry } from "../../kernel/session/session-entries.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { visitSessionAncestry } from "../../kernel/session/session-tree.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { decodeGoalJournalPayload } from "../goals/goal-journal.ts";
import { isPlainRecord } from "../util/value-guards.ts";

/**
 * Session custom entry marking where a unit of work began (conversation-continuity stage 2, the
 * boundary): `declared` when a goal starts, `enforced` when the first mutating tool call arrives with no
 * work declared. What a delivery claims is checked against what happened since (see `workUnitStartEntryId`).
 */
export const WORK_UNIT_CUSTOM_TYPE = "work_unit";

export interface WorkUnitRecord {
	readonly kind: "declared" | "enforced";
	readonly goalId?: string;
	/** The branch entry the unit started after: everything recorded after it belongs to the unit. */
	readonly startEntryId: string | null;
	readonly openedAt: number;
	/** What opened it: the goal's objective or the first mutating tool. */
	readonly reason: string;
}

type WorkUnitBranch = Pick<SessionManager, "getLeafEntry" | "getEntry" | "getEntryCount">;

/** Read backwards on one branch. Old declarations count once a subsequent goal entry confirms the allocation. */
function branchWorkUnitReader() {
	let followingGoalId: string | undefined;
	return (entry: SessionEntry): WorkUnitRecord | undefined => {
		if (entry.type !== "custom") return undefined;
		if (entry.customType === GOAL_STATE_CUSTOM_TYPE) {
			const data = entry.data;
			if (!isPlainRecord(data)) return undefined;
			if (data.kind === "events") return undefined;
			const journal = decodeGoalJournalPayload(data);
			followingGoalId = journal?.kind === "checkpoint" ? journal.state.goalId : undefined;
			if (journal?.kind === "checkpoint" && journal.opensWorkUnit)
				return {
					kind: "declared",
					goalId: journal.state.goalId,
					reason: journal.state.userGoal,
					openedAt: Date.parse(entry.timestamp),
					startEntryId: entry.parentId,
				};
			return undefined;
		}
		if (entry.customType !== WORK_UNIT_CUSTOM_TYPE || !isPlainRecord(entry.data)) return undefined;
		const { kind, goalId, reason, openedAt, startEntryId } = entry.data;
		if (
			(kind !== "enforced" && !(kind === "declared" && typeof goalId === "string" && followingGoalId === goalId)) ||
			typeof reason !== "string" ||
			typeof openedAt !== "number" ||
			!Number.isFinite(openedAt) ||
			openedAt < 0 ||
			(startEntryId !== null && typeof startEntryId !== "string")
		)
			return undefined;
		return { kind, reason, openedAt, startEntryId, ...(typeof goalId === "string" ? { goalId } : {}) };
	};
}

/**
 * The work unit the current branch is in: the latest `work_unit` entry, walking back from the leaf, when
 * no owner message came after it. An owner message returns the conversation to the talker, so a unit
 * opened before it is over; a declared unit stays open for as long as its goal is being worked.
 */
export function currentWorkUnit(
	manager: WorkUnitBranch,
	activeGoalId?: string,
): { entryId: string; record: WorkUnitRecord } | undefined {
	let passedOwnerMessage = false;
	let record: WorkUnitRecord | undefined;
	const readUnit = branchWorkUnitReader();
	const opening = visitSessionAncestry(manager.getLeafEntry(), manager, (entry) => {
		record = readUnit(entry);
		if (record) return false;
		if (entry.type === "message" && entry.message.role === "user") {
			if (activeGoalId === undefined) return false;
			passedOwnerMessage = true;
		}
	});
	if (!opening || !record) return undefined;
	if (passedOwnerMessage && !(record.kind === "declared" && record.goalId === activeGoalId)) return undefined;
	return { entryId: opening.id, record };
}

export function noteMutatingWorkUnit(
	manager: WorkUnitBranch & Pick<SessionManager, "appendCustomEntry">,
	activeGoalId: string | undefined,
	toolName: string,
	assistantEntryId: () => string | undefined,
): void {
	if (currentWorkUnit(manager, activeGoalId)) return;
	const entryId = assistantEntryId();
	if (!entryId) throw new Error("Cannot open a work unit before its mutating assistant message is persisted.");
	manager.appendCustomEntry(WORK_UNIT_CUSTOM_TYPE, {
		kind: "enforced",
		reason: `first mutating call: ${toolName}`,
		startEntryId: entryId,
		openedAt: Date.now(),
	} satisfies WorkUnitRecord);
}

/** Session custom entry recording a worker's receipts once its report was accepted (see claim-delivery.ts). */
export const WORKER_RECEIPTS_CUSTOM_TYPE = "worker_receipts";

export type WorkWindowEntry =
	| { kind: "message"; message: AgentMessage }
	| { kind: "custom"; entryId: string; data: unknown };

/**
 * Read branch evidence in order. A saved boundary (null for the whole branch) is exact and returns
 * undefined if it left the branch. Otherwise prefer the latest work unit. Remember a turn opening
 * during the same walk so a turn without a unit keeps its own receipts across steering and compaction.
 */
export function workUnitWindow(
	manager: WorkUnitBranch,
	customType: string,
	boundary?: { from: string | null } | { turn: string },
): { entries: WorkWindowEntry[]; startEntryId: string | null; workUnit?: WorkUnitRecord } | undefined {
	const entries: WorkWindowEntry[] = [];
	let workUnit: WorkUnitRecord | undefined;
	let startEntryId = boundary && "from" in boundary ? boundary.from : undefined;
	const turn = boundary && "turn" in boundary ? boundary.turn : undefined;
	let turnLength: number | undefined;
	const readUnit = branchWorkUnitReader();
	const reached = visitSessionAncestry(manager.getLeafEntry(), manager, (entry) => {
		if (entry.type === "message") entries.push({ kind: "message", message: entry.message });
		else if (entry.type === "custom_message" && entry.customType === BACKGROUND_TOOL_COMPLETION_TYPE) {
			const message = sessionHistoryMessage(entry);
			if (message) entries.push({ kind: "message", message });
		} else if (entry.type === "custom" && entry.customType === customType)
			entries.push({ kind: "custom", entryId: entry.id, data: entry.data });
		else if (startEntryId === undefined) {
			workUnit = readUnit(entry);
			if (workUnit) startEntryId = workUnit.startEntryId;
		}
		if (entry.id === turn) turnLength = entries.length;
		if (entry.id === startEntryId || (workUnit && startEntryId === null)) return false;
	});
	if (boundary && "from" in boundary && boundary.from !== null && !reached) return undefined;
	if (startEntryId === undefined) {
		if (turn === undefined) return undefined;
		if (turnLength === undefined) throw new Error(`Turn opening entry ${turn} is not on the active branch.`);
		entries.length = turnLength;
		startEntryId = turn;
	}
	return { entries: entries.reverse(), startEntryId, ...(workUnit ? { workUnit } : {}) };
}
