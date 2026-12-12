/**
 * Joins: how a plan combines the outcomes of the nodes in `join.members` into one result (design PG 6.2, reconciled
 * section 2.4). Every decision here is code over member outcomes, never worker prose:
 *
 * - collect: `aggregateOutcomes(members, quorum ? {quorum} : "all")`; settles when the quorum succeeded or every
 *   member settled.
 * - race: settles on the first succeeded member (`any`); the other members still running are cancelled.
 * - vote: every member settled; no eligible (succeeded) candidate settles the vote as partial. Otherwise the executor judges
 *   the candidates on the vote's rubric and acts on the exit it reads (`plan-vote-decision.ts`). A vote whose planned
 *   checks settled is decided by their verdicts here, in code.
 * - reduce and verify: run a worker task over the members (the reducer answers `criterion`, the verifier reviews the
 *   results the members ran). A reduce join's outcome is the reducer's alone; a verify join settles through its verifier
 *   alone: the members only ever lift an accepted review, never a failed one.
 * - merge: every member settled, then the executor lands the members' lanes in order (`plan-merge.ts`); the landed join
 *   settles with `mergeResult`, collect semantics over the settled members.
 *
 * The full result is written by the executor as a bounded artifact (`plan/<planId>/<nodeId>-j<n>.json`); this module only
 * computes it. Every join names the files two or more members changed; a reduce join also names the findings its review
 * read as conflicting (`plan-result-gates.ts`).
 */

import { aggregateOutcomes } from "../delegation/worker-outcome.ts";
import { BLOCKER_ATTRIBUTION, type Outcome, type OutcomeStatus } from "../delegation/worker-outcome-contract.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime-state.ts";
import { highestStakesLevel, type ProofStakesLevel } from "../proof/stakes-levels.ts";
import type { ConflictReading } from "../system-one/plan-result-review.ts";
import { boundedLine } from "../util/bounded-line.ts";
import { isPlainRecord, isStringArray } from "../util/value-guards.ts";
import type { FindingPair } from "./plan-evidence.ts";
import type { PlanNodeKind, PlanNodeSpec, PlanRecord, PlanRuntimeState } from "./plan-graph.ts";
import { voteChecksOf } from "./plan-revision.ts";
import { planInputOutcome } from "./plan-view.ts";
import { type VoteStep, verifiedVote } from "./plan-vote-decision.ts";

export const JOIN_RESULT_MAX_BYTES = 256 * 1024;
/** The most file conflicts one join names, in record order. */
const MAX_FILE_CONFLICTS = 16;
/** How much of each finding a conflict's detail quotes. */
const CONFLICT_SUMMARY_CHARS = 80;

export interface JoinMember {
	readonly nodeId: string;
	readonly status: OutcomeStatus;
	readonly outcomeId: string;
	/** The candidate report for a vote returned to the root. Older artifacts omit it. */
	readonly report?: string;
}

export interface JoinResult {
	readonly v: 1;
	readonly kind: PlanNodeKind;
	readonly outcome: Outcome;
	readonly members: readonly JoinMember[];
	readonly coverage: Readonly<Record<string, boolean>>;
	readonly winner?: string;
	readonly conflicts: readonly {
		readonly kind: "finding" | "file";
		readonly between: readonly string[];
		readonly detail: string;
	}[];
	readonly changedFiles: readonly string[];
	readonly gaps: readonly string[];
	readonly artifact: string;
	/** The highest stakes the members recorded at their settlement, and a reduce or verify step's own worker result. */
	readonly stakes?: ProofStakesLevel;
}

/** Every field the combined update and its proof sheet read: a record missing one of them is not a join result. */
export function isJoinResult(value: unknown): value is JoinResult {
	if (!isPlainRecord(value) || value.v !== 1) return false;
	if (typeof value.kind !== "string" || typeof value.artifact !== "string") return false;
	if (value.winner !== undefined && typeof value.winner !== "string") return false;
	const outcome = value.outcome;
	if (!isPlainRecord(outcome) || typeof outcome.status !== "string") return false;
	if (!isPlainRecord(outcome.cost) || typeof outcome.cost.usd !== "number") return false;
	const members = value.members;
	if (
		!Array.isArray(members) ||
		!members.every(
			(member: unknown) =>
				isPlainRecord(member) &&
				typeof member.nodeId === "string" &&
				typeof member.status === "string" &&
				typeof member.outcomeId === "string" &&
				(member.report === undefined || typeof member.report === "string"),
		)
	)
		return false;
	const coverage = value.coverage;
	if (!isPlainRecord(coverage) || !Object.values(coverage).every((met) => typeof met === "boolean")) return false;
	const conflicts = value.conflicts;
	if (
		!Array.isArray(conflicts) ||
		!conflicts.every(
			(conflict: unknown) =>
				isPlainRecord(conflict) &&
				(conflict.kind === "finding" || conflict.kind === "file") &&
				isStringArray(conflict.between) &&
				typeof conflict.detail === "string",
		)
	)
		return false;
	return isStringArray(value.changedFiles) && isStringArray(value.gaps);
}

export interface JoinIdentity {
	readonly outcomeId: string;
	readonly generation: number;
	readonly recordedAt: string;
	readonly artifact: string;
}

export type JoinDecision =
	| { readonly kind: "wait" }
	| { readonly kind: "settle"; readonly result: JoinResult; readonly cancel: readonly string[] }
	/** merge with every member settled: the executor lands the members' lanes, then settles with `mergeResult`. */
	| { readonly kind: "merge" }
	/** Vote with eligible candidates and no recorded checks. The executor applies the rubric. */
	| {
			readonly kind: "rubric";
			readonly candidates: readonly VoteCandidate[];
	  };

type JoinProjection = Pick<TaskRuntimeProjection, "plans" | "tasks" | "attempts">;

/** `plan/<planId>/<nodeId>-j<n>.json`: where settlement `n` of a join is stored, relative to the session bundle. */
export function joinArtifactPath(planId: string, nodeId: string, n: number): string {
	return `plan/${planId}/${nodeId}-j${n}.json`;
}

/** The join outcome id: unique per plan, node and settlement sequence. */
export function joinOutcomeId(planId: string, nodeId: string, n: number): string {
	return `outcome-${planId}-${nodeId}-j${n}`;
}

/** A settled member: its outcome and the stakes it recorded when it settled (a join records its own). */
interface SettledMember {
	readonly nodeId: string;
	readonly outcome: Outcome;
	readonly stakes?: ProofStakesLevel;
}

type VoteCandidate = SettledMember & { readonly outcome: Outcome & { readonly status: "succeeded" } };

function settledMember(projection: JoinProjection, plan: PlanRuntimeState, nodeId: string): SettledMember | undefined {
	const outcome = planInputOutcome(projection, plan, nodeId);
	if (!outcome) return undefined;
	const runtime = plan.nodes[nodeId];
	return { nodeId, outcome, stakes: runtime?.settled?.stakes ?? runtime?.join?.stakes };
}

function acceptedReview(verdict: Outcome | undefined): boolean {
	return verdict?.status === "succeeded" && verdict.assurance === "independently_verified";
}

function memberOutcomes(
	projection: JoinProjection,
	plan: PlanRuntimeState,
	node: PlanNodeSpec,
): { settled: SettledMember[]; pending: string[] } {
	const settled: SettledMember[] = [];
	const pending: string[] = [];
	for (const member of node.join?.members ?? []) {
		const result = settledMember(projection, plan, member);
		if (result) settled.push(result);
		else pending.push(member);
	}
	return { settled, pending };
}

function coverageRecord(outcome: Outcome): Record<string, boolean> {
	return Object.fromEntries([
		...outcome.coverage.covered.map((entry) => [entry.id, true] as const),
		...outcome.coverage.uncovered.map((entry) => [entry.id, false] as const),
	]);
}

export type JoinConflict = JoinResult["conflicts"][number];

/** The files two or more members changed, each with the members that changed it, in record order. */
function fileConflicts(members: readonly SettledMember[]): JoinConflict[] {
	const changers = new Map<string, string[]>();
	for (const member of members)
		for (const file of new Set(member.outcome.changedFiles))
			changers.set(file, [...(changers.get(file) ?? []), member.nodeId]);
	return [...changers]
		.filter(([, nodes]) => nodes.length >= 2)
		.slice(0, MAX_FILE_CONFLICTS)
		.map(([path, nodes]) => ({ kind: "file", between: nodes, detail: path }));
}

/** The finding pairs the review read as conflicting; an open or agreeing pair names no conflict. */
export function findingConflicts(
	pairs: readonly FindingPair[],
	readings: ReadonlyMap<string, ConflictReading>,
): JoinConflict[] {
	return pairs
		.filter((pair) => readings.get(pair.key) === "conflict")
		.map((pair) => ({
			kind: "finding",
			between: [pair.a, pair.b],
			detail: `${pair.cite}: ${boundedLine(pair.summaryA, CONFLICT_SUMMARY_CHARS)} / ${boundedLine(pair.summaryB, CONFLICT_SUMMARY_CHARS)}`,
		}));
}

export function joinStepGaps(members: readonly JoinMember[]): string[] {
	return members.flatMap(({ nodeId, status }) => (status === "succeeded" ? [] : [`step ${nodeId} ended ${status}`]));
}

function buildResult(
	node: PlanNodeSpec,
	members: readonly SettledMember[],
	outcome: Outcome,
	identity: JoinIdentity,
	winner?: string,
	ownStakes?: ProofStakesLevel,
	findingNames: readonly JoinConflict[] = [],
): JoinResult {
	const stakes = highestStakesLevel([...members.map((member) => member.stakes), ownStakes]);
	const joined = members.map(({ nodeId, outcome }) => ({
		nodeId,
		status: outcome.status,
		outcomeId: outcome.outcomeId,
	}));
	const gaps = [
		...joinStepGaps(joined),
		...outcome.coverage.uncovered.map((entry) => `requirement ${entry.id} not met (${entry.reason})`),
	];
	if (
		outcome.status === "succeeded" &&
		(node.kind === "merge" || node.kind === "collect") &&
		members.filter((member) => member.outcome.changedFiles.length > 0).length > 1
	) {
		gaps.push("Multiple steps changed files. Check their combined behavior before claiming it verified.");
	}
	const changedFiles = [...new Set(members.flatMap((member) => member.outcome.changedFiles))];
	return {
		v: 1,
		kind: node.kind,
		outcome: { ...outcome, artifacts: [...outcome.artifacts, { kind: "join_result", ref: identity.artifact }] },
		members: joined,
		coverage: coverageRecord(outcome),
		...(winner ? { winner } : {}),
		conflicts: [...fileConflicts(members), ...findingNames],
		changedFiles,
		gaps,
		artifact: identity.artifact,
		...(stakes !== undefined ? { stakes } : {}),
	};
}

function aggregate(
	record: PlanRecord,
	node: PlanNodeSpec,
	members: readonly SettledMember[],
	policy: "all" | "any" | { quorum: number },
	identity: JoinIdentity,
	worker?: Outcome,
): Outcome {
	const children = members.map((member) => member.outcome);
	if (worker) children.push(worker);
	return aggregateOutcomes(children, policy, "join", {
		outcomeId: identity.outcomeId,
		nodeId: node.id,
		objectiveId: record.objectiveId,
		generation: identity.generation,
		recordedAt: identity.recordedAt,
	});
}

/** The decision of a join the harness settles in code (collect, race, vote). */
export function decideCodeJoin(
	projection: JoinProjection,
	plan: PlanRuntimeState,
	record: PlanRecord,
	node: PlanNodeSpec,
	identity: JoinIdentity,
): JoinDecision {
	const { settled, pending } = memberOutcomes(projection, plan, node);
	const succeeded = settled.filter((member): member is VoteCandidate => member.outcome.status === "succeeded");
	const settle = (
		policy: "all" | "any" | { quorum: number },
		members = settled,
		winner?: string,
		cancel: string[] = [],
	) => {
		const outcome = aggregate(record, node, members, policy, identity);
		return { kind: "settle" as const, result: buildResult(node, members, outcome, identity, winner), cancel };
	};
	switch (node.kind) {
		case "collect": {
			const quorum = node.join?.quorum;
			if (quorum !== undefined && succeeded.length >= quorum) return settle({ quorum }, settled, undefined, pending);
			return pending.length === 0 ? settle(quorum !== undefined ? { quorum } : "all") : { kind: "wait" };
		}
		case "race": {
			const first = succeeded[0];
			if (first) return settle("any", [first], first.nodeId, pending);
			return pending.length === 0 ? settle("any") : { kind: "wait" };
		}
		case "merge":
			return pending.length === 0 ? { kind: "merge" } : { kind: "wait" };
		case "vote": {
			if (pending.length > 0) return { kind: "wait" };
			if (succeeded.length === 0) return settle("all");
			const checks = voteChecksOf(record, node);
			if (checks.length > 0) {
				// The checks gate this join in the reconcile, so a settled vote has settled checks; a missing one waits.
				const readings = [];
				for (const check of checks) {
					const review = planInputOutcome(projection, plan, check.id);
					if (!review) return { kind: "wait" };
					readings.push({ memberId: check.memberId, accepted: acceptedReview(review) });
				}
				const verdict = verifiedVote(readings);
				return {
					kind: "settle",
					result: settleVote(succeeded, plan, record, node, identity, verdict),
					cancel: [],
				};
			}
			return { kind: "rubric", candidates: succeeded };
		}
		default:
			return { kind: "wait" };
	}
}

/**
 * Settles a supported winner on its candidate. An unresolved comparison preserves the candidate reports and reasons
 * in the partial result that returns to the root.
 */
export function settleVote(
	eligible: readonly VoteCandidate[],
	plan: PlanRuntimeState,
	record: PlanRecord,
	node: PlanNodeSpec,
	identity: JoinIdentity,
	step: VoteStep,
): JoinResult {
	const chosen = step.kind === "winner" ? eligible.find((member) => member.nodeId === step.memberId) : undefined;
	if (chosen)
		return buildResult(node, [chosen], aggregate(record, node, [chosen], "any", identity), identity, chosen.nodeId);
	const outcome = aggregate(record, node, eligible, "all", identity);
	const result = buildResult(
		node,
		eligible,
		{
			...outcome,
			status: "partial",
			blocker: "needs_root_answer",
			attribution: BLOCKER_ATTRIBUTION.needs_root_answer,
			assurance: "unverified",
			nextAction: { kind: "ask_root", question: "Read the candidate reports and resolve the inconclusive vote." },
		},
		identity,
	);
	return {
		...result,
		members: result.members.map((member, index) => {
			const report = eligible[index]?.outcome.digestRef ?? plan.nodes[member.nodeId]?.join?.artifact;
			return report ? { ...member, report } : member;
		}),
		gaps: [
			...(step.kind === "read_all" ? step.gaps : ["The selected candidate is no longer available."]),
			...result.gaps,
		],
	};
}

/**
 * The independent checks a merge waits for before it lands one member: the verify steps over that member alone, ordered
 * before the merge.
 */
function mergeChecksOf(record: PlanRecord, merge: PlanNodeSpec, memberId: string): readonly PlanNodeSpec[] {
	return record.nodes.filter(
		(check) =>
			check.kind === "verify" &&
			merge.after.includes(check.id) &&
			check.join?.members.length === 1 &&
			check.join.members[0] === memberId,
	);
}

/**
 * Landing and settlement both require every ordered review of an otherwise landable member to accept it.
 * Only a positive review can supply missing verification. Other failures stay visible as gaps.
 */
export function mergeMemberOutcome(
	projection: JoinProjection,
	plan: PlanRuntimeState,
	record: PlanRecord,
	merge: PlanNodeSpec,
	memberId: string,
): SettledMember | { readonly blocked: string } {
	const member = settledMember(projection, plan, memberId);
	if (!member) return { blocked: `step ${memberId} has no settled result for this merge` };
	const needsReview = member.outcome.blocker === "unverified_result";
	if (member.outcome.status !== "succeeded" && !needsReview) return member;
	const checks = mergeChecksOf(record, merge, memberId);
	for (const check of checks) {
		if (!acceptedReview(planInputOutcome(projection, plan, check.id)))
			return { blocked: `the independent check of step ${memberId} did not accept it` };
	}
	return needsReview && checks.length > 0 ? { ...member, outcome: verifiedOutcome(member.outcome) } : member;
}

/**
 * A merge join's result once its members' lanes landed (or none needed to): collect semantics over the settled members, each
 * read as its merge reads it (`mergeMemberOutcome`), so a member that did not succeed reads as a gap and its lane stays where
 * it is.
 */
export function mergeResult(
	projection: JoinProjection,
	plan: PlanRuntimeState,
	record: PlanRecord,
	node: PlanNodeSpec,
	identity: JoinIdentity,
): JoinResult {
	const settled = (node.join?.members ?? []).map((memberId) => {
		const member = mergeMemberOutcome(projection, plan, record, node, memberId);
		// Landing is asynchronous. The executor holds the join if an input became unavailable in the meantime.
		if ("blocked" in member) throw new Error(member.blocked);
		return member;
	});
	return buildResult(node, settled, aggregate(record, node, settled, "all", identity), identity);
}

/**
 * The result of a reduce or verify join once its worker task's outcome settled. `findings` is a reduce step's review of its
 * members' findings; a verify join has none.
 */
export function workerJoinResult(
	projection: JoinProjection,
	plan: PlanRuntimeState,
	record: PlanRecord,
	node: PlanNodeSpec,
	worker: Outcome,
	identity: JoinIdentity,
	workerStakes?: ProofStakesLevel,
	findings?: { readonly pairs: readonly FindingPair[]; readonly readings: ReadonlyMap<string, ConflictReading> },
): JoinResult {
	const { settled } = memberOutcomes(projection, plan, node);
	// Only a complete, independently accepted review can lift members that lacked verification.
	const complete = settled.length > 0 && settled.length === node.join?.members.length;
	const verified = node.kind === "verify" && complete && acceptedReview(worker);
	const counted = verified
		? settled.map((member) =>
				member.outcome.status === "succeeded" || member.outcome.blocker === "unverified_result"
					? { ...member, outcome: verifiedOutcome(member.outcome) }
					: member,
			)
		: settled;
	// Reducers own their answer. The member records still contribute conflicts, gaps and stakes.
	let outcome = aggregate(record, node, node.kind === "reduce" ? [] : counted, "all", identity, worker);
	if (node.kind === "verify" && !verified) {
		const unverified = worker.status === "succeeded";
		const blocker = unverified ? "unverified_result" : worker.blocker;
		outcome = {
			...outcome,
			status: "failed",
			assurance: "unverified",
			blocker,
			attribution: BLOCKER_ATTRIBUTION[blocker],
			nextAction: unverified
				? {
						kind: "ask_root",
						question: complete
							? "The verifier finished without a verdict; the step is not verified."
							: "The verifier lacks settled results for all subjects. Review the complete set.",
					}
				: worker.nextAction,
		};
	} else if (verified && outcome.status === "succeeded") outcome = { ...outcome, assurance: worker.assurance };
	return buildResult(
		node,
		counted,
		outcome,
		identity,
		undefined,
		workerStakes,
		findings ? findingConflicts(findings.pairs, findings.readings) : [],
	);
}

/** A member's outcome once an accepted independent verification covers its requirements (the verification is its evidence). */
function verifiedOutcome(outcome: Outcome): Outcome {
	const required = outcome.coverage.required;
	return {
		...outcome,
		status: "succeeded",
		blocker: "none",
		attribution: "none",
		assurance: "independently_verified",
		coverage: { required, covered: required.map((id) => ({ id, by: "verification" as const })), uncovered: [] },
		nextAction: { kind: "accept" },
	};
}

/**
 * Whether a join's result lets the root read the report alone: accepted, every cited requirement met, nothing open and no
 * conflict between its members.
 */
export function joinReadsAsReport(result: JoinResult): boolean {
	return (
		result.outcome.status === "succeeded" &&
		Object.values(result.coverage).every(Boolean) &&
		result.gaps.length === 0 &&
		result.conflicts.length === 0
	);
}
