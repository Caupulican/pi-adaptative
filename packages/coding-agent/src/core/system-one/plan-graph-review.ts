/**
 * System One judges a plan graph after its code facts pass and before it is recorded (design PG 3.3). Program
 * `JEV-PLAN-GRAPH` asks four atomic yes/no questions; code decides with ordered exits:
 *
 * - J1 `misses_request_part`: does the request ask for something no step does? Once per version, the measured
 *   `JEV-PLAN-REVIEW` question itself, over the goal text and the steps' intents.
 * - J2 `needs_output_of`: does `later` need a result only `earlier` produces? Per candidate pair (code fact F9).
 * - J3 `pair_evidence_sufficient`: do the two steps say enough to tell? Paired with each J2: a J2 answer counts
 *   only when its J3 reaches the acceptance cut.
 * - J4 `brief_self_contained`: can a thin step be done from its brief and named inputs alone?
 *
 * Each question sees only its own state: J1 one request, each pair one request (its J2 and J3 share that pair's
 * state), each J4 candidate one request, all in flight together. The engine takes one state per request, so this
 * isolation costs one request per group; System One answers each request's questions in parallel.
 *
 * Coverage notes and cycle-checked scheduling suggestions use the advisory family. Brief judgments use the
 * orchestration family because an annotation can attach additional context to the worker. A
 * reading between the cuts, or an unanswered question, is `open` and becomes a doubt, never an action. A request that
 * does not answer within its bound (`PLAN_REQUEST_TIMEOUT_MS` each, `PLAN_GRAPH_REVIEW_TIMEOUT_MS` for the review) is
 * unanswered: its exits fall to the code facts and the plan records a doubt. Exits, first
 * match wins (exit 1, refusal on code facts, happens before this module is called):
 * 2. System One absent, or any request fails -> `accept_unjudged` on code facts alone.
 * 3. J3 and J2 accepted -> add the edge earlier -> later, when it keeps the graph acyclic (re-checked in code over
 *    the nodes plus the edges already added); a cycle -> `open` for that pair.
 * 4. J3 accepted and J2 absent -> independent, no action.
 * 5. Any other pair reading -> `open` for that pair.
 * 6. J1 accepted -> `accept_with_gap`; J1 absent -> nothing; otherwise a doubt.
 * 7. J4 absent (not self-contained) -> `annotate` that node; J4 between the cuts -> a doubt.
 * 8. Otherwise -> `accept`.
 *
 * The multilingual graph corpus measures the production decisions. The evaluator retains the probabilities and
 * abstentions so a change to a decision rule can be replayed on the same observations.
 */

import { type NoulReading, readNoul } from "../../kernel/decision/noul.ts";
import {
	type PlanJudgmentRef,
	type PlanNodeSpecRef as PlanNodeSpec,
	planPathExists,
} from "../../kernel/plan-contracts.ts";
import { SYSTEM_TIMER_PORT } from "../../kernel/timer-port.ts";
import { programOverOwnerWords } from "../security/owner-paste-boundary.ts";
import type { OperationEffectEngine, OperationEvaluation } from "./operation-classifier.ts";
import { withinPlanRequestBound } from "./plan-request-bound.ts";
import { PLAN_REVIEW_PROGRAM } from "./plan-review.ts";
import { noteDecisionTrace, type SemanticTraceReading } from "./semantic-evaluation-ledger.ts";

/** J1 is `JEV-PLAN-REVIEW`'s measured question, asked over the same `request` and `steps` state keys. */
const MISSES_REQUEST_PART = PLAN_REVIEW_PROGRAM.decisions[0] satisfies { readonly id: "misses_request_part" };

export const PLAN_GRAPH_PROGRAM = {
	schema_version: "2.0",
	program_id: "JEV-PLAN-GRAPH",
	description:
		"Whether a plan graph covers the request, which of its parallel steps depend on each other, and which briefs stand alone.",
	decisions: [
		MISSES_REQUEST_PART,
		{
			id: "needs_output_of",
			instruction: "Does completing `later.does` require the change described by `earlier.does`?",
			criteria: {
				true: "`later` reads, changes or builds on something that does not exist until `earlier` has done its work.",
				false: "`later` can be done fully without anything `earlier` produces.",
			},
		},
		{
			id: "pair_evidence_sufficient",
			instruction: "Can you tell from the two task descriptions which work products they concern?",
			criteria: {
				true: "Each task identifies the feature or artifact it acts on. The two targets can be compared even when they are unrelated.",
				false: "At least one task refers to unnamed work or missing context, so its target cannot be identified.",
			},
		},
		{
			id: "brief_self_contained",
			instruction:
				"Does `step.does` identify a concrete task that a worker can carry out using the workspace and the listed inputs?",
			criteria: {
				true: "Everything the step needs is in its text, the files it names or its inputs' results.",
				false: "The step relies on context it does not state, such as an earlier conversation or an unnamed decision.",
			},
		},
	],
} as const;

type PlanGraphQuestionId = (typeof PLAN_GRAPH_PROGRAM.decisions)[number]["id"];

/** The end each question needs and the family it is read on; J1 asks for a defect, the rest for a property. */
const READINGS = {
	misses_request_part: { direction: "required_false", family: "advisory" },
	needs_output_of: { direction: "required_true", family: "advisory" },
	pair_evidence_sufficient: { direction: "required_true", family: "advisory" },
	brief_self_contained: { direction: "required_true", family: "orchestration" },
} as const satisfies Record<PlanGraphQuestionId, SemanticTraceReading>;

/** The question that reads the owner's `request`. */
const REQUEST_QUESTIONS: ReadonlySet<string> = new Set(["misses_request_part"]);

/** Bounds on the candidates the caller ranks (design PG 3.3): pairs for J2/J3, thin steps for J4. */
export const PLAN_GRAPH_REVIEW_LIMITS = Object.freeze({ pairs: 12, selfContained: 8 });

/** The most one whole review waits: its requests are asked together, so this bounds every wait of the review. */
export const PLAN_GRAPH_REVIEW_TIMEOUT_MS = 120_000;

export interface PlanGraphReviewInput {
	/** The goal text and its requirement texts. */
	readonly request: string;
	/** Topologically sorted; code facts already passed. */
	readonly nodes: readonly PlanNodeSpec[];
	/** F9 candidates, strongest first; only the first {@link PLAN_GRAPH_REVIEW_LIMITS.pairs} are asked. */
	readonly pairs: readonly { readonly earlier: PlanNodeSpec; readonly later: PlanNodeSpec }[];
	/** J4 candidates; only the first {@link PLAN_GRAPH_REVIEW_LIMITS.selfContained} are asked. */
	readonly selfContained: readonly PlanNodeSpec[];
	readonly signal?: AbortSignal;
}

export interface PlanGraphPairRef {
	readonly earlier: string;
	readonly later: string;
}

export interface PlanGraphReview {
	/** Exit 2: System One was absent or a request failed; the plan is recorded on code facts alone. */
	readonly unjudged: boolean;
	/** Exit 3: edges the harness adds, in the order they were accepted. */
	readonly addEdges: readonly PlanGraphPairRef[];
	/** Exit 3 cycle case and exit 5: pairs that run as proposed, each with why it stayed open. */
	readonly open: readonly (PlanGraphPairRef & { readonly why: string })[];
	/** Exit 6: the plan does not cover the whole request. */
	readonly gap: boolean;
	readonly coverageReading: NoulReading;
	readonly briefReadings: Readonly<Record<string, NoulReading>>;
	/** Exit 7: node ids whose brief gets the root's recent context at release. */
	readonly annotate: readonly string[];
	/** What System One could not settle, in plain words. */
	readonly doubts: readonly string[];
	/** The same doubts keyed by the step they belong to: a pair doubt under `later`, a brief doubt under its step. */
	readonly nodeDoubts: Readonly<Record<string, readonly string[]>>;
	/** One reference per asked question whose evaluation has a ledger row. */
	readonly judgments: readonly PlanJudgmentRef[];
	readonly exit: "accept" | "accept_unjudged" | "accept_with_gap";
}

/** One request: the questions it asks and the state only they see. */
interface ReviewGroup {
	readonly decisions: readonly (typeof PLAN_GRAPH_PROGRAM.decisions)[number][];
	readonly state: Record<string, unknown>;
	/** Owner-paste awareness applies to the request text; the steps' own text is not owner words. */
	readonly judged: readonly string[];
	/** The ledger question id of each asked question (it names the pair or node). */
	readonly questionIds: Readonly<Partial<Record<PlanGraphQuestionId, string>>>;
}

interface AnsweredGroup {
	readonly group: ReviewGroup;
	readonly evaluation: OperationEvaluation;
}

/** A request that expired within its bound: no answers, so every question it asked reads as unasked. */
const UNANSWERED: OperationEvaluation = {};

const UNJUDGED_REVIEW = {
	unjudged: true,
	addEdges: [],
	open: [],
	gap: false,
	coverageReading: "unasked",
	briefReadings: {},
	annotate: [],
	nodeDoubts: {},
	judgments: [],
	exit: "accept_unjudged",
} as const;

function pairKey(pair: PlanGraphPairRef): string {
	return `${pair.earlier}>${pair.later}`;
}

/** What one step tells a judge: its text, what it reads, changes and uses; never the root's context. */
function stepState(node: PlanNodeSpec): Record<string, unknown> {
	return {
		id: node.id,
		does: node.intent,
		...(node.brief?.note ? { note: node.brief.note } : {}),
		reads: node.brief?.refs ?? [],
		changes: node.writeScope,
		uses: node.inputs,
	};
}

function decisionsOf(ids: readonly PlanGraphQuestionId[]) {
	return PLAN_GRAPH_PROGRAM.decisions.filter((decision) => ids.includes(decision.id));
}

function reviewGroups(
	input: PlanGraphReviewInput,
	pairs: PlanGraphReviewInput["pairs"],
	thin: readonly PlanNodeSpec[],
) {
	const steps = input.nodes.map((node) => node.intent);
	const groups: ReviewGroup[] = [
		{
			decisions: decisionsOf(["misses_request_part"]),
			state: { request: input.request || "(no request recorded)", steps },
			judged: [input.request, ...steps],
			questionIds: { misses_request_part: "misses_request_part" },
		},
	];
	for (const pair of pairs) {
		const key = pairKey({ earlier: pair.earlier.id, later: pair.later.id });
		groups.push({
			decisions: decisionsOf(["needs_output_of", "pair_evidence_sufficient"]),
			state: { earlier: stepState(pair.earlier), later: stepState(pair.later) },
			judged: [],
			questionIds: {
				needs_output_of: `needs_output_of:${key}`,
				pair_evidence_sufficient: `pair_evidence_sufficient:${key}`,
			},
		});
	}
	for (const node of thin) {
		groups.push({
			decisions: decisionsOf(["brief_self_contained"]),
			state: {
				step: stepState(node),
				inputs: input.nodes
					.filter((candidate) => node.inputs.includes(candidate.id))
					.map((candidate) => ({ id: candidate.id, does: candidate.intent })),
			},
			judged: [],
			questionIds: { brief_self_contained: `brief_self_contained:${node.id}` },
		});
	}
	return groups;
}

function ask(engine: OperationEffectEngine, group: ReviewGroup, signal: AbortSignal | undefined) {
	const program = { ...PLAN_GRAPH_PROGRAM, decisions: group.decisions };
	return engine.evaluate(programOverOwnerWords(program, REQUEST_QUESTIONS, ...group.judged), group.state, {
		consequence: "medium",
		...(signal ? { signal } : {}),
	});
}

function read(answered: AnsweredGroup, id: PlanGraphQuestionId): NoulReading {
	const { direction, family } = READINGS[id];
	return readNoul(answered.evaluation.answers?.[id], direction, family);
}

/** Why a pair stayed open, from its two readings; undefined when exit 3 or 4 settles it. */
function openReason(needs: NoulReading, sufficient: NoulReading): string | undefined {
	if (needs === "unasked" || sufficient === "unasked") return "System One gave no answer for this pair";
	if (sufficient !== "hard_pass") return "the two steps do not say enough to tell whether one needs the other";
	if (needs === "hard_pass" || needs === "hard_fail") return undefined;
	return "System One could not settle whether the later step needs that result";
}

/**
 * Reviews one plan version. Never throws on a System One failure (that is exit 2); an abort of `signal` propagates.
 */
export async function reviewPlanGraph(
	engine: OperationEffectEngine | undefined,
	input: PlanGraphReviewInput,
): Promise<PlanGraphReview> {
	input.signal?.throwIfAborted();
	const pairs = input.pairs.slice(0, PLAN_GRAPH_REVIEW_LIMITS.pairs);
	const thin = input.selfContained.slice(0, PLAN_GRAPH_REVIEW_LIMITS.selfContained);
	const unasked = [
		...(input.pairs.length > pairs.length
			? [
					`whether ${input.pairs.length - pairs.length} more pairs of parallel steps depend on each other (not asked)`,
				]
			: []),
		...(input.selfContained.length > thin.length
			? [`whether ${input.selfContained.length - thin.length} more short steps stand alone (not asked)`]
			: []),
	];
	// Exit 2: without System One the plan's facts are all there is.
	if (!engine) return { ...UNJUDGED_REVIEW, doubts: ["the plan was checked without System One", ...unasked] };
	const groups = reviewGroups(input, pairs, thin);
	// The whole review is bounded too: its requests are asked together, so this is the most the review waits.
	const review = new AbortController();
	const reviewTimer = SYSTEM_TIMER_PORT.setTimeout(() => review.abort(), PLAN_GRAPH_REVIEW_TIMEOUT_MS);
	let settled: PromiseSettledResult<OperationEvaluation | undefined>[];
	try {
		settled = await Promise.allSettled(
			groups.map((group) =>
				withinPlanRequestBound((signal) => ask(engine, group, signal), {
					caller: input.signal,
					deadline: review.signal,
				}),
			),
		);
	} finally {
		SYSTEM_TIMER_PORT.clearTimeout(reviewTimer);
	}
	const failure = settled.find((result) => result.status === "rejected");
	if (failure) {
		input.signal?.throwIfAborted();
		// Exit 2 decides for the requests that did answer too: their ledger rows say the plan went unjudged.
		for (const result of settled) {
			if (result.status === "fulfilled" && result.value)
				noteDecisionTrace(engine, result.value, {
					decision: "plan graph review: unjudged",
					exit: "accept_unjudged",
				});
		}
		const reason = failure.reason instanceof Error ? failure.reason.message : String(failure.reason);
		return { ...UNJUDGED_REVIEW, doubts: [`the plan was checked without System One (${reason})`, ...unasked] };
	}
	// An expired request has no answer: every question it asked reads as unasked, so its exits fall to the code facts.
	const answered = settled.map((result, index) => ({
		group: groups[index] as ReviewGroup,
		evaluation: (result as PromiseFulfilledResult<OperationEvaluation | undefined>).value ?? UNANSWERED,
	}));
	const expired = settled.filter((result) => result.status === "fulfilled" && result.value === undefined).length;
	const [requestGroup, ...rest] = answered as [AnsweredGroup, ...AnsweredGroup[]];
	const pairGroups = rest.slice(0, pairs.length);
	const thinGroups = rest.slice(pairs.length);

	const judgments: PlanJudgmentRef[] = [];
	/** Records the exit a group's answers led to: its decision trace and a ledger reference per question asked. */
	const settle = (answer: AnsweredGroup, subject: string, exit: string) => {
		noteDecisionTrace(engine, answer.evaluation, {
			decision: `plan graph review of ${subject}: ${exit}`,
			drove: answer.group.decisions.map((decision) => decision.id),
			exit,
			read: (id) => (Object.hasOwn(READINGS, id) ? READINGS[id as PlanGraphQuestionId] : undefined),
		});
		const ledgerRef = answer.evaluation.evaluationId;
		if (ledgerRef === undefined) return;
		for (const decision of answer.group.decisions) {
			const questionId = answer.group.questionIds[decision.id];
			if (questionId) judgments.push({ program: PLAN_GRAPH_PROGRAM.program_id, questionId, ledgerRef });
		}
	};
	const doubts: string[] = [];
	const nodeDoubts: Record<string, string[]> = {};
	/** A doubt about one step: it reads in the review's flat list and under the step. */
	const stepDoubt = (id: string, line: string) => {
		doubts.push(line);
		nodeDoubts[id] = [...(nodeDoubts[id] ?? []), line];
	};
	if (expired > 0)
		doubts.push(`System One did not answer ${expired} of its checks in time; those steps stand on the code facts`);

	// Exit 6, read first so its doubt leads.
	const coverage = read(requestGroup, "misses_request_part");
	const gap = coverage === "hard_fail";
	if (!gap && coverage !== "hard_pass") doubts.push("whether the plan covers everything the goal asks");
	settle(requestGroup, "the request", gap ? "gap" : coverage === "hard_pass" ? "covered" : "doubt");

	// Exits 3-5, in rank order: an accepted edge joins the graph the next pair's cycle check reads.
	const addEdges: PlanGraphPairRef[] = [];
	const open: (PlanGraphPairRef & { readonly why: string })[] = [];
	let graph: readonly PlanNodeSpec[] = input.nodes;
	pairs.forEach((pair, index) => {
		const answer = pairGroups[index] as AnsweredGroup;
		const ref = { earlier: pair.earlier.id, later: pair.later.id };
		const needs = read(answer, "needs_output_of");
		const why = openReason(needs, read(answer, "pair_evidence_sufficient"));
		const cycle = !why && needs === "hard_pass" && planPathExists(graph, ref.later, ref.earlier);
		if (why || cycle) {
			open.push({
				...ref,
				why: why ?? "ordering it after that step would make the steps wait on each other in a loop",
			});
			stepDoubt(ref.later, `whether "${ref.later}" needs the result of "${ref.earlier}"`);
			settle(answer, pairKey(ref), cycle ? "open_cycle" : "open");
		} else if (needs === "hard_fail") {
			settle(answer, pairKey(ref), "independent");
		} else {
			addEdges.push(ref);
			graph = graph.map((node) =>
				node.id === ref.later ? { ...node, inputs: [...node.inputs, ref.earlier] } : node,
			);
			settle(answer, pairKey(ref), "add_edge");
		}
	});

	// Exit 7.
	const annotate: string[] = [];
	const briefReadings: Record<string, NoulReading> = Object.create(null);
	thin.forEach((node, index) => {
		const answer = thinGroups[index] as AnsweredGroup;
		const reading = read(answer, "brief_self_contained");
		briefReadings[node.id] = reading;
		if (reading === "hard_fail") annotate.push(node.id);
		else if (reading !== "hard_pass")
			stepDoubt(node.id, `whether step "${node.id}" can be done from its brief alone`);
		settle(
			answer,
			node.id,
			reading === "hard_fail" ? "annotate" : reading === "hard_pass" ? "self_contained" : "doubt",
		);
	});

	return {
		unjudged: false,
		addEdges,
		open,
		gap,
		coverageReading: coverage,
		briefReadings,
		annotate,
		doubts: [...doubts, ...unasked],
		nodeDoubts,
		judgments,
		exit: gap ? "accept_with_gap" : "accept",
	};
}
