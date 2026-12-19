/**
 * System One judges a plan vote's candidates on the vote's criteria (S6, D11). Program `S1-PLAN-VOTE-RUBRIC`: one request
 * per candidate, all in flight together, carrying one Score per criterion (levels 0-3) and one Noul for whether the
 * candidate's evidence is enough to judge it on every criterion. A criterion is met when the Score mass at level 2 or above
 * reaches RUBRIC_MEET_MASS, failed when that mass is at most RUBRIC_FAIL_MASS, and open between or unanswered. Evidence
 * sufficiency is read on the `orchestration` family (accept at 0.90, require absence at 0.10).
 *
 * A request that does not answer within its bound is unanswered: its criteria read open and its sufficiency unasked. A
 * System One failure never throws; an abort of the caller's signal propagates. The exits that act on the readings are code
 * (`plan/plan-vote-decision.ts`), and each answered request's trace records the exit it fed (`noteVoteTrace`).
 */

import { readNoul } from "../../kernel/decision/noul.ts";
import { RUBRIC_FAIL_MASS, RUBRIC_MEET_MASS, scoreBoundaryMass } from "../../kernel/decision/thresholds.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import {
	type CandidateReadingRef as CandidateReading,
	getL2bRuntimePort,
	type PacketReportRef as PacketReport,
	type PlanNodeSpecRef as PlanNodeSpec,
	type PlanRecordRef as PlanRecord,
	type PlanRuntimeStateRef as PlanRuntimeState,
	type PlanStepEvidenceRef,
	type RubricReadingRef as RubricReading,
	VOTE_CANDIDATE_LIMIT,
	type VoteExitRef as VoteExit,
	type VoteStepRef as VoteStep,
} from "../../kernel/l2b-runtime-ports.ts";
import type { TaskRuntimeProjectionRef as TaskRuntimeProjection } from "../../kernel/orchestration-contracts.ts";
import { OUTCOME_LIMITS, type Outcome } from "../../kernel/worker-outcome-contract.ts";
import { wrapUntrustedText } from "../security/untrusted-boundary.ts";
import { boundedLine } from "../util/bounded-line.ts";
import type { OperationEffectEngine, OperationEvaluation } from "./operation-classifier.ts";
import { withinPlanRequestBound } from "./plan-request-bound.ts";
import { chooseVoteWinner } from "./plan-vote.ts";
import { noteDecisionTrace, type SemanticTraceReading } from "./semantic-evaluation-ledger.ts";

const SUFFICIENT_ID = "candidate_evidence_sufficient";
const MAX_CHANGES = 8;
const LINE_CHARS = OUTCOME_LIMITS.maxStringChars;

const RUBRIC_LEVELS = [
	{ value: 0, description: "does not meet it" },
	{ value: 1, description: "partly, with a gap that matters" },
	{ value: 2, description: "meets it" },
	{ value: 3, description: "meets it with evidence (a passing check or a cited place)" },
] as const;

function criterionId(index: number): string {
	return `criterion_${index}`;
}

/** The rubric's program for one vote's criteria: a Score per criterion and the sufficiency Noul. */
export function rubricProgram(criteria: readonly string[]) {
	return {
		schema_version: "2.0" as const,
		program_id: "S1-PLAN-VOTE-RUBRIC",
		description:
			"How well a settled plan step's result meets each criterion of its vote, and whether its evidence is enough to judge it on all of them.",
		decisions: [
			...criteria.map((_, index) => ({
				kind: "score" as const,
				id: criterionId(index),
				instruction: `How well does the work reported in \`candidate\` satisfy \`criteria[${index}]\`?`,
				levels: RUBRIC_LEVELS,
			})),
			{
				kind: "boolean" as const,
				id: SUFFICIENT_ID,
				instruction:
					"Can the reported changes, open items and checks in `candidate` establish a verdict for each requirement in `criteria`?",
				criteria: {
					true: "The report gives concrete facts to judge each requirement, including facts that show a requirement failed.",
					false: "At least one requirement cannot be judged because the corresponding behavior is unspecified.",
				},
			},
		],
	};
}

/** One candidate's evidence: its result packet and the changes its claim report states. */
export type VoteCandidateEvidence = PlanStepEvidenceRef;

/** One candidate's reading, with the answered request it came from (undefined when the request was unanswered). */
export interface RubricJudgment {
	readonly reading: CandidateReading;
	readonly evaluation?: OperationEvaluation;
}

/** The reading of one criterion from its Score answer: met or failed at the rubric's cuts, open between or unanswered. */
const meetsRequirement = (level: number) => level >= 2;

function criterionReading(answer: unknown): RubricReading {
	const mass = scoreBoundaryMass(answer, meetsRequirement);
	if (mass === undefined) return "open";
	if (mass >= RUBRIC_MEET_MASS) return "meets";
	return mass <= RUBRIC_FAIL_MASS ? "fails" : "open";
}

/** The candidate's evidence as the rubric reads it: plain worker words are fenced here, once, for each question. */
function candidateState(evidence: VoteCandidateEvidence, criteria: readonly string[]): Record<string, unknown> {
	const fence = (text: string) => wrapUntrustedText(text, `plan-vote:${evidence.memberId}`);
	const { packet } = evidence;
	return {
		criteria,
		candidate: {
			status: packet.status,
			changed_files: packet.changedFiles,
			changes: evidence.changes
				.slice(0, MAX_CHANGES)
				.map((change) => ({ file: change.file, what: fence(boundedLine(change.what, LINE_CHARS)) })),
			uncovered: packet.uncovered,
			open_items: packet.remaining.map(fence),
			findings: packet.findings.map((finding) => ({ summary: fence(finding.summary), cites: finding.cites })),
			checks: packet.receipts.map((receipt) => ({
				command: receipt.command,
				outcome: receipt.outcome,
				exit_code: receipt.exitCode,
			})),
			excerpt: packet.excerpt === "" ? "" : fence(packet.excerpt),
		},
	};
}

/**
 * Judges each candidate on each criterion (one request per candidate, all in flight together). Returns undefined when no
 * request was answered, or when there are no candidates or more than VOTE_CANDIDATE_LIMIT of them (the vote then reads all).
 */
export async function judgeCandidates(
	engine: OperationEffectEngine | undefined,
	criteria: readonly string[],
	candidates: readonly VoteCandidateEvidence[],
	options: { readonly signal?: AbortSignal } = {},
): Promise<readonly RubricJudgment[] | undefined> {
	options.signal?.throwIfAborted();
	if (!engine || candidates.length === 0 || candidates.length > VOTE_CANDIDATE_LIMIT) return undefined;
	const program = rubricProgram(criteria);
	const settled = await Promise.allSettled(
		candidates.map((candidate) =>
			withinPlanRequestBound(
				(signal) =>
					engine.evaluate(program, candidateState(candidate, criteria), { consequence: "medium", signal }),
				{ caller: options.signal },
			),
		),
	);
	options.signal?.throwIfAborted();
	const judgments = candidates.map((candidate, index): RubricJudgment => {
		const outcome = settled[index];
		const evaluation = outcome?.status === "fulfilled" ? outcome.value : undefined;
		const answers = criteria.map((_, position) => evaluation?.answers?.[criterionId(position)]);
		return {
			reading: {
				memberId: candidate.memberId,
				sufficient: readNoul(evaluation?.answers?.[SUFFICIENT_ID], "required_true", "orchestration"),
				criteria: answers.map(criterionReading),
			},
			...(evaluation ? { evaluation } : {}),
		};
	});
	return judgments.some((judgment) => judgment.evaluation !== undefined) ? judgments : undefined;
}

/** The comparative Choice needs identifiable results. Keep room for both the summary and supporting details per candidate. */
function comparisonCandidate({ memberId, packet, changes }: VoteCandidateEvidence) {
	const details = [
		...changes.slice(0, MAX_CHANGES).map((change) => `${change.file}: ${change.what}`),
		...packet.findings.map((finding) => finding.summary),
		...packet.receipts.map((receipt) => `${receipt.command} (${receipt.outcome})`),
	];
	const text = [packet.excerpt, getL2bRuntimePort().clipBytes(details.join("\n"), 600)].filter(Boolean).join("\n");
	return { nodeId: memberId, evidence: text ? wrapUntrustedText(text, `plan-vote:${memberId}`) : undefined };
}

/** A vote's whole judgment: the readings, the exit the code read from them, and the step that exit takes. */
export interface VoteJudgement {
	readonly judgments: readonly RubricJudgment[] | undefined;
	readonly exit: VoteExit;
	readonly step: VoteStep;
}

/**
 * The vote's judgment in order (S6): one rubric judgment per candidate, the exit the code reads, V5's Choice when that exit asks
 * for one, the trace of each answered request, and the step the exit takes. Every request is bounded; a failure reads as unasked.
 */
export async function judgeVoteStep(
	engine: OperationEffectEngine | undefined,
	input: {
		readonly snapshot: TaskRuntimeProjection;
		readonly plan: PlanRuntimeState;
		readonly record: PlanRecord;
		readonly vote: PlanNodeSpec;
		readonly candidates: readonly { readonly nodeId: string; readonly outcome: Outcome }[];
		readonly reportOf: PacketReport;
		readonly signal: AbortSignal;
	},
): Promise<VoteJudgement> {
	input.signal.throwIfAborted();
	const port = getL2bRuntimePort();
	const facts = port.voteFacts(input.record, input.vote, input.candidates);
	const pre = port.decideVote(facts, undefined);
	const candidates =
		engine && pre.kind === "V0_unjudged"
			? input.candidates.map(({ nodeId, outcome }) =>
					port.planStepEvidence(input.snapshot, input.plan, nodeId, outcome, input.reportOf),
				)
			: [];
	const judgments = await judgeCandidates(engine, facts.criteria, candidates, { signal: input.signal });
	const readings = judgments?.map((judgment) => judgment.reading);
	const exit = readings ? port.decideVote(facts, readings) : pre;
	const choice =
		exit.kind === "V5_choose"
			? await chooseVoteWinner(engine, {
					question: input.vote.join?.criterion ?? input.vote.intent,
					criteria: facts.criteria,
					candidates: candidates
						.filter((candidate) => exit.eligible.includes(candidate.memberId))
						.map(comparisonCandidate),
					signal: input.signal,
				})
			: undefined;
	input.signal.throwIfAborted();
	if (!judgments?.length) {
		harnessLog.info("plan", "a plan vote took a judgment-free exit", {
			planId: input.record.planId,
			nodeId: input.vote.id,
			exit: exit.kind,
		});
	} else {
		noteVoteTrace(engine, judgments, exit.kind);
	}
	const step = port.voteStep(exit, choice);
	return { judgments, exit, step };
}

const RUBRIC_READS = (judgmentId: string): SemanticTraceReading | undefined =>
	judgmentId === SUFFICIENT_ID ? { family: "orchestration", direction: "required_true" } : undefined;

/** Records, for each answered request, the exit the vote took from its readings. */
export function noteVoteTrace(
	engine: OperationEffectEngine | undefined,
	judgments: readonly RubricJudgment[] | undefined,
	exit: string,
): void {
	for (const judgment of judgments ?? []) {
		if (!engine || !judgment.evaluation) continue;
		noteDecisionTrace(engine, judgment.evaluation, {
			decision: `plan vote: candidate ${judgment.reading.memberId}: ${exit}`,
			drove: [SUFFICIENT_ID, ...judgment.reading.criteria.map((_, index) => criterionId(index))],
			exit,
			read: RUBRIC_READS,
		});
	}
}
