/**
 * Delegation-keyed spend: the metered cost a delegation's subtree has run, the chain of delegations an attempt's work
 * draws on (the attempt's own delegation, then its parents), and the refusal a delegation budget gave a turn. Pure over a
 * projection and the delegation records read from it. The leader controller and the request cost bounds decide with these
 * facts; nothing here judges.
 */

import {
	projectAttemptUsage,
	recordedAttemptCostUsd,
	recordedAttemptMeteredCostUsd,
} from "../orchestration/attempt-usage.ts";
import { isLeaderDelegationObjectiveId } from "../orchestration/delegation-ledger.ts";
import { linkedTurnRole } from "../orchestration/linked-placement.ts";
import {
	type AttemptRuntimeState,
	NONTERMINAL_WORKER_ATTEMPT_STATUSES,
	type TaskRuntimeProjection,
} from "../orchestration/task-runtime-state.ts";
import { costRefusalTokenFor, DELEGATION_BUDGET_REFUSAL_REASONS } from "./budget-reason-codes.ts";
import { LEADER_MAX_DEPTH_CEILING } from "./leader-delegation.ts";
import { type LeaderCharter, readDelegations } from "./leader-delegation-ledger.ts";

/** The delegation facts this module reads: a delegation record satisfies it, and so does one that names a parent. */
export interface DelegationSpendRecord {
	readonly objectiveId: string;
	readonly charter: Pick<LeaderCharter, "envelope" | "parentObjectiveId">;
}

/**
 * The metered spend bots answering in sessions of their own made for one delegation's mail, which the session keeps
 * beside its store (`WorkerMailLedger.goalSpentUsd`).
 */
export type GoalMailSpend = (objectiveId: string) => number;

/** A walk visits its start record and at most `LEADER_MAX_DEPTH_CEILING` parents: no chain can be deeper than that. */
const MAX_ANCESTRY_RECORDS = LEADER_MAX_DEPTH_CEILING + 1;
const DELEGATION_BUDGET_REFUSAL_CODES: ReadonlySet<string> = new Set(Object.values(DELEGATION_BUDGET_REFUSAL_REASONS));

/** The key a delegation's budget port lives under in its aggregate. */
export function delegationBudgetTreeKey(objectiveId: string): string {
	return `delegation:${objectiveId}`;
}

/**
 * The delegation records an objective's own record and each of its parents, self first. The walk stops at a missing
 * parent, at a repeated record, or after `MAX_ANCESTRY_RECORDS` records.
 */
export function delegationAncestry<R extends DelegationSpendRecord>(records: readonly R[], objectiveId: string): R[] {
	const chain: R[] = [];
	const visited = new Set<string>();
	let next: string | undefined = objectiveId;
	while (next !== undefined && chain.length < MAX_ANCESTRY_RECORDS && !visited.has(next)) {
		const record = records.find((candidate) => candidate.objectiveId === next);
		if (!record) break;
		visited.add(next);
		chain.push(record);
		next = record.charter.parentObjectiveId;
	}
	return chain;
}

interface SubtreeIndex {
	readonly objectives: Set<string>;
	readonly children: Map<string, string[]>;
	readonly subtrees: Map<string, ReadonlySet<string>>;
}
const subtreeIndexes = new WeakMap<readonly DelegationSpendRecord[], SubtreeIndex>();

/** The objective and descendants within the same bounded ancestry depth, indexed in one pass. */
export function delegationSubtree(records: readonly DelegationSpendRecord[], objectiveId: string): ReadonlySet<string> {
	let index = subtreeIndexes.get(records);
	if (!index) {
		const objectives = new Set<string>();
		const children = new Map<string, string[]>();
		for (const record of records) {
			objectives.add(record.objectiveId);
			const parent = record.charter.parentObjectiveId;
			if (parent === undefined) continue;
			const siblings = children.get(parent);
			if (siblings) siblings.push(record.objectiveId);
			else children.set(parent, [record.objectiveId]);
		}
		index = { objectives, children, subtrees: new Map() };
		// Frozen arrays are an explicit immutable revision. Mutable callers always build from current facts.
		if (Object.isFrozen(records)) subtreeIndexes.set(records, index);
	}
	const known = index.subtrees.get(objectiveId);
	if (known) return known;
	const subtree = new Set<string>([objectiveId]);
	if (!index.objectives.has(objectiveId)) return subtree;
	let frontier = [objectiveId];
	for (let level = 1; level < MAX_ANCESTRY_RECORDS && frontier.length; level++) {
		const next: string[] = [];
		for (const parent of frontier)
			for (const child of index.children.get(parent) ?? []) {
				if (subtree.has(child)) continue;
				subtree.add(child);
				next.push(child);
			}
		frontier = next;
	}
	index.subtrees.set(objectiveId, subtree);
	return subtree;
}

/** The delegation an attempt's work is filed under, when it is a leader delegation's; undefined for any other work. */
export function attemptDelegationObjectiveId(
	attempt: Pick<AttemptRuntimeState, "taskId">,
	snapshot: Pick<TaskRuntimeProjection, "tasks">,
): string | undefined {
	const objectiveId = snapshot.tasks[attempt.taskId]?.task.objectiveId;
	return objectiveId !== undefined && isLeaderDelegationObjectiveId(objectiveId) ? objectiveId : undefined;
}

/** The money a delegation's budget has left: its `budgetUsd` less the metered spend of its subtree; undefined without a budget. */
export function delegationBudgetLeftUsd(
	snapshot: TaskRuntimeProjection,
	records: readonly DelegationSpendRecord[],
	record: DelegationSpendRecord,
	isMetered: (attempt: AttemptRuntimeState) => boolean,
	mailSpent: GoalMailSpend,
): number | undefined {
	const budget = record.charter.envelope.budgetUsd;
	return budget === undefined
		? undefined
		: Math.max(0, budget - delegationSpentUsd(snapshot, records, record.objectiveId, isMetered, mailSpent));
}

/** The cost an attempt recorded: its usage accounting, else its result's usage. A figure that is not a positive number counts nothing. */
export function attemptCostUsd(
	attempt: AttemptRuntimeState,
	checkpoints?: TaskRuntimeProjection["checkpoints"],
): number {
	const invoice = linkedTurnRole(attempt.dispatch)
		? (attempt.usageAccounting?.total ?? (checkpoints ? projectAttemptUsage(attempt, checkpoints) : undefined))
				?.meteredCostUsd
		: undefined;
	const usd = invoice ?? recordedAttemptCostUsd(attempt, checkpoints) ?? 0;
	return Number.isFinite(usd) && usd > 0 ? usd : 0;
}

/** Linked billing is the executor's invoice. Native billing remains the host's credential policy. */
export function meteredAttemptCostUsd(
	attempt: AttemptRuntimeState,
	isMetered: (attempt: AttemptRuntimeState) => boolean,
	checkpoints?: TaskRuntimeProjection["checkpoints"],
): number {
	return recordedAttemptMeteredCostUsd(
		attempt,
		linkedTurnRole(attempt.dispatch) !== undefined || isMetered(attempt),
		checkpoints,
	);
}

/** The recorded cost of the attempts that are metered. Subscription turns are not money and count nothing. */
export function sumMeteredSpendUsd(
	attempts: readonly AttemptRuntimeState[],
	isMetered: (attempt: AttemptRuntimeState) => boolean,
	checkpoints?: TaskRuntimeProjection["checkpoints"],
): number {
	return attempts.reduce((sum, attempt) => sum + meteredAttemptCostUsd(attempt, isMetered, checkpoints), 0);
}

/** Every native or linked turn filed under a delegation of the subtree rooted at `objectiveId`. */
const attemptsByDelegation = new WeakMap<TaskRuntimeProjection, ReadonlyMap<string, readonly AttemptRuntimeState[]>>();

export function delegationAttempts(
	snapshot: TaskRuntimeProjection,
	records: readonly DelegationSpendRecord[],
	objectiveId: string,
	subtree = delegationSubtree(records, objectiveId),
): AttemptRuntimeState[] {
	let index = attemptsByDelegation.get(snapshot);
	if (!index) {
		const grouped = new Map<string, AttemptRuntimeState[]>();
		for (const id in snapshot.attempts) {
			if (!Object.hasOwn(snapshot.attempts, id)) continue;
			const attempt = snapshot.attempts[id]!;
			const filed = attemptDelegationObjectiveId(attempt, snapshot);
			if (filed === undefined || (attempt.agentId === undefined && linkedTurnRole(attempt.dispatch) === undefined))
				continue;
			const turns = grouped.get(filed);
			if (turns) turns.push(attempt);
			else grouped.set(filed, [attempt]);
		}
		index = grouped;
		if (Object.isFrozen(snapshot)) attemptsByDelegation.set(snapshot, index);
	}
	const attempts: AttemptRuntimeState[] = [];
	for (const id of subtree) for (const attempt of index.get(id) ?? []) attempts.push(attempt);
	return attempts;
}

/**
 * The metered spend the bots that answer in sessions of their own made answering the mail of a delegation's subtree: no
 * attempt of this session holds it, so the session's worker-mail ledger (`WorkerMailLedger`) records it per goal once the
 * reply reached its worker, read here through `mailSpent`.
 */
export function delegationMailSpentUsd(
	records: readonly DelegationSpendRecord[],
	objectiveId: string,
	mailSpent: GoalMailSpend,
	subtree = delegationSubtree(records, objectiveId),
): number {
	let sum = 0;
	for (const id of subtree) sum += mailSpent(id);
	return sum;
}

/** The metered spend of a delegation's subtree: its turns' and the mail its bots answered in sessions of their own. */
export function delegationSpentUsd(
	snapshot: TaskRuntimeProjection,
	records: readonly DelegationSpendRecord[],
	objectiveId: string,
	isMetered: (attempt: AttemptRuntimeState) => boolean,
	mailSpent: GoalMailSpend,
): number {
	const subtree = delegationSubtree(records, objectiveId);
	return (
		sumMeteredSpendUsd(delegationAttempts(snapshot, records, objectiveId, subtree), isMetered, snapshot.checkpoints) +
		delegationMailSpentUsd(records, objectiveId, mailSpent, subtree)
	);
}

/**
 * The budgeted delegations an attempt's requests are priced against: each ancestry entry that carries a `budgetUsd`,
 * self first. Each carries the full budget; the port it seeds carries the spend already made.
 */
export function delegationCostBounds(
	attempt: AttemptRuntimeState,
	snapshot: TaskRuntimeProjection,
): readonly { readonly treeKey: string; readonly maxCostUsd: number; readonly objectiveId: string }[] {
	const objectiveId = attemptDelegationObjectiveId(attempt, snapshot);
	if (objectiveId === undefined) return [];
	return delegationAncestry(readDelegations(snapshot), objectiveId).flatMap((record) => {
		const maxCostUsd = record.charter.envelope.budgetUsd;
		return maxCostUsd === undefined
			? []
			: [{ treeKey: delegationBudgetTreeKey(record.objectiveId), maxCostUsd, objectiveId: record.objectiveId }];
	});
}

/**
 * Why a delegation's own budget stops it, as code: `exhausted` once its metered turns reach `budgetUsd`, `unpriced` when a
 * terminal turn was refused by this delegation's own port for a model with no declared price, else undefined. A refusal
 * closes only the delegation whose port refused: the refusal's typed identity names the port's aggregate, so a refusal
 * raised under a descendant or by an ancestor's port leaves this record open. Its turns are the subtree's when they are
 * filed under its objective, else the `attributed` turns the caller read for it (an earlier build's, by time window).
 */
export function delegationBudgetStop(
	record: DelegationSpendRecord & { readonly filedByObjective: boolean },
	snapshot: TaskRuntimeProjection,
	records: readonly DelegationSpendRecord[],
	attributed: readonly AttemptRuntimeState[],
	isMetered: (attempt: AttemptRuntimeState) => boolean,
	mailSpent: GoalMailSpend,
): "exhausted" | "unpriced" | undefined {
	const budget = record.charter.envelope.budgetUsd;
	const turns = record.filedByObjective ? delegationAttempts(snapshot, records, record.objectiveId) : attributed;
	if (budget !== undefined) {
		const mail = record.filedByObjective
			? delegationMailSpentUsd(records, record.objectiveId, mailSpent)
			: mailSpent(record.objectiveId);
		if (sumMeteredSpendUsd(turns, isMetered, snapshot.checkpoints) + mail >= budget) return "exhausted";
	}
	const ownTreeKey = delegationBudgetTreeKey(record.objectiveId);
	for (const turn of turns) {
		const refusal = delegationRefusalCode(turn, ownTreeKey);
		if (refusal !== undefined)
			return refusal === DELEGATION_BUDGET_REFUSAL_REASONS.unpriced ? "unpriced" : "exhausted";
	}
	return undefined;
}

/**
 * The refusal code a finished turn recorded against the aggregate `treeKey`, else undefined. A result that carries
 * `budgetRefusal` is read by that field alone. A result written before results carried the field names its refusal only
 * in its summary text, so it is recognized by the aggregate's token there. Every refusal this build records carries the
 * field, so the text reader meets only records written before it.
 */
function delegationRefusalCode(turn: AttemptRuntimeState, treeKey: string): string | undefined {
	if (NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(turn.status)) return undefined;
	const structured = turn.result?.budgetRefusal;
	if (structured !== undefined) {
		const ownRefusal = structured.treeKey === treeKey && DELEGATION_BUDGET_REFUSAL_CODES.has(structured.reasonCode);
		return ownRefusal ? structured.reasonCode : undefined;
	}
	// comms-legacy-decoder: a refusal recorded before results carried `budgetRefusal` names its aggregate only in its summary.
	const code = turnReasonCode(turn);
	if (code === undefined || !DELEGATION_BUDGET_REFUSAL_CODES.has(code)) return undefined;
	return turn.result?.summary.includes(costRefusalTokenFor(treeKey)) ? code : undefined;
}

/**
 * The code a turn ended with: its result's, else the one its attempt carries. A finished turn writes its code on the
 * result only; the lane projection reads the same order.
 */
function turnReasonCode(turn: AttemptRuntimeState): string | undefined {
	return turn.result?.reasonCode ?? turn.reasonCode;
}
