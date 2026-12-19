/**
 * Steering question packs, work-class types, and answer readers shared by steering decision programs.
 */

import { settledAnswer } from "../../kernel/decision/noul.ts";
import type { ChoiceOption } from "../../kernel/decision/primitives.ts";
import {
	type ChoiceActReading,
	type ChoiceRisk,
	choiceAct,
	choiceProbability,
} from "../../kernel/decision/thresholds.ts";

export type QuestionKind = "boolean" | "choice" | "score";

export interface SteeringQuestionDef {
	readonly id: string;
	readonly kind: QuestionKind;
	readonly description: string;
	readonly options?: readonly string[];
}

export const WORKER_SUPERVISION_STATES = [
	"progressing",
	"stuck",
	"off_track",
	"repeating",
	"ready_for_verify",
	"blocked",
] as const;
export type WorkerSupervisionState = (typeof WORKER_SUPERVISION_STATES)[number];

export interface SteeringQuestionPack {
	readonly id: string;
	readonly version: string;
	readonly checkpointIds: readonly string[];
	readonly questions: readonly SteeringQuestionDef[];
}

/**
 * The classes of remaining work the route checkpoint (JEV-004/006/024) offers in
 * `missing_work_class`. The program's options and the route policy's switch both derive from this
 * type, so an option the policy does not route is a compile error rather than a silent implement.
 */
export type ObjectiveWorkClass =
	| "investigate"
	| "implement"
	| "deterministic_verify"
	| "independent_review"
	| "replan"
	| "resolve_capability"
	| "completion_candidate";

export const OBJECTIVE_WORK_CLASS_OPTIONS = {
	investigate: {
		description: "Inspect what the objective concerns (code, machine, service or sources) and trace the cause",
	},
	implement: {
		description: "Make the next change the objective needs: code, configuration, machine state or a service",
	},
	deterministic_verify: { description: "Run tests, checks or observations" },
	independent_review: { description: "Adversarial review" },
	replan: { description: "Strategy change needed" },
	resolve_capability: { description: "Synthesize missing capability or specialist" },
	completion_candidate: { description: "Candidate ready for finalization" },
} as const satisfies Record<ObjectiveWorkClass, ChoiceOption>;

export function isObjectiveWorkClass(value: unknown): value is ObjectiveWorkClass {
	return typeof value === "string" && Object.hasOwn(OBJECTIVE_WORK_CLASS_OPTIONS, value);
}

/**
 * What acting on a work class risks: synthesizing a capability or moving toward closing the goal
 * commits more than reversible work, so it needs the consequential floor.
 */
const OBJECTIVE_WORK_CLASS_RISK = {
	investigate: "reversible",
	implement: "reversible",
	deterministic_verify: "reversible",
	independent_review: "reversible",
	replan: "reversible",
	resolve_capability: "consequential",
	completion_candidate: "consequential",
} as const satisfies Record<ObjectiveWorkClass, ChoiceRisk>;

/**
 * Read the proposed next step from JEV-004. An uncertain choice of an ordinary work method leaves
 * the next step to the executing agent when the same answers establish remaining work and enough
 * evidence. A missing judgment, disputed need for independent verification or capability, and a
 * consequential choice cannot take that shortcut.
 */
export function readObjectiveWorkClass(
	answers: Record<string, unknown>,
	unsettledPredicates: readonly string[] = [],
): ObjectiveWorkClass | "continue_current_work" | "insufficient_evidence" | undefined {
	const answer = answers.missing_work_class;
	if (!answer || typeof answer !== "object") return undefined;
	const chosen = (answer as { choice?: unknown }).choice;
	if (typeof chosen !== "string" || !chosen) return undefined;
	if (!isObjectiveWorkClass(chosen) || choiceProbability(answer, chosen) === undefined) return "insufficient_evidence";
	const risk = OBJECTIVE_WORK_CLASS_RISK[chosen];
	const reading = choiceAct(answer, chosen, risk);
	if (reading === "act" && !unsettledPredicates.includes("missing_work_class")) return chosen;
	if (
		risk === "reversible" &&
		settledAnswer(answers.work_remaining) === true &&
		settledAnswer(answers.evidence_sufficient) === true &&
		settledAnswer(answers.independent_worker_required) === false &&
		settledAnswer(answers.capability_escalation_required) === false
	)
		return "continue_current_work";
	return "insufficient_evidence";
}

/** JEV-040's adaptation tiers, cheapest first. */
export type AdaptationTier = "strategy" | "expert_reroute" | "specialist" | "capability" | "runtime";

const ADAPTATION_TIER_RISK = {
	strategy: "reversible",
	expert_reroute: "reversible",
	specialist: "reversible",
	capability: "reversible",
	// Modifies the core runtime: rollback protects it, but it is not reversible work.
	runtime: "consequential",
} as const satisfies Record<AdaptationTier, ChoiceRisk>;

/**
 * The tier JEV-040's `lowest_adequate_adaptation` Choice lets code act on: the chosen tier at its
 * risk's floor on P(chosen option). An unsure choice adapts the strategy, the lowest tier, which
 * synthesizes nothing; a missing answer is undefined.
 */
export function readAdaptationTier(
	answer: unknown,
):
	| { readonly tier: AdaptationTier; readonly chosen: string | undefined; readonly reading: ChoiceActReading }
	| undefined {
	if (!answer || typeof answer !== "object") return undefined;
	const chosen = (answer as { choice?: unknown }).choice;
	if (typeof chosen !== "string" || !Object.hasOwn(ADAPTATION_TIER_RISK, chosen))
		return { tier: "strategy", chosen: typeof chosen === "string" ? chosen : undefined, reading: "not_this" };
	const reading = choiceAct(answer, chosen, ADAPTATION_TIER_RISK[chosen as AdaptationTier]);
	return { tier: reading === "act" ? (chosen as AdaptationTier) : "strategy", chosen, reading };
}

export const STEERING_QUESTION_PACKS: Record<string, SteeringQuestionPack> = {
	objective_intake: {
		id: "pi:steering:pack:objective_intake:1.0",
		version: "1.0",
		checkpointIds: ["JEV-001", "JEV-002", "JEV-003"],
		questions: [
			{ id: "objective_coherent", kind: "boolean", description: "Does the request state one coherent objective?" },
			{ id: "ambiguity_severity", kind: "score", description: "How severe is the remaining ambiguity (0-3)?" },
			{ id: "missing_information", kind: "boolean", description: "Is user-only information missing?" },
			{
				id: "acceptance_complete",
				kind: "boolean",
				description: "Do the acceptance criteria cover every requested behavior?",
			},
			{ id: "grounding_sufficient", kind: "boolean", description: "Does the request name concrete targets?" },
		],
	},
	worker_supervision: {
		id: "pi:steering:pack:worker_supervision:2.0",
		version: "2.0",
		checkpointIds: ["JEV-WORKER-SUPERVISION"],
		questions: [
			{
				id: "worker_state",
				kind: "choice",
				description: "Classify the live worker's state for its role and mission.",
				options: WORKER_SUPERVISION_STATES,
			},
			{
				id: "needs_intervention",
				kind: "boolean",
				description: "Does this worker need supervisor intervention right now rather than continuing silently?",
			},
		],
	},
	objective_route: {
		id: "pi:steering:pack:objective_route:1.0",
		version: "1.0",
		checkpointIds: ["JEV-004", "JEV-006", "JEV-024"],
		questions: [
			{
				id: "work_remaining",
				kind: "boolean",
				description: "Is there material work remaining to reach completion?",
			},
			{
				id: "missing_work_class",
				kind: "choice",
				description: "Class of remaining work",
				options: Object.keys(OBJECTIVE_WORK_CLASS_OPTIONS),
			},
			{
				id: "evidence_sufficient",
				kind: "boolean",
				description: "Is fresh evidence sufficient for the next transition?",
			},
			{
				id: "semantic_progress",
				kind: "score",
				description: "Semantic progress score (0=none, 1=minor, 2=good, 3=significant)",
			},
			{
				id: "strategy_repetition",
				kind: "boolean",
				description: "Is the current failed strategy repeating without fresh evidence?",
			},
			{ id: "context_stale", kind: "boolean", description: "Has the working context drifted or become stale?" },
			{
				id: "independent_worker_required",
				kind: "boolean",
				description: "Is an independent worker or verifier required?",
			},
			{
				id: "capability_escalation_required",
				kind: "boolean",
				description: "Does the task need capability escalation?",
			},
			{ id: "capability_gap_suspected", kind: "boolean", description: "Is a missing capability gap suspected?" },
			{
				id: "completion_plausible",
				kind: "boolean",
				description: "Is the objective plausibly complete on current proof?",
			},
		],
	},
};

export function findPackForCheckpoint(checkpointId: string): SteeringQuestionPack | undefined {
	for (const pack of Object.values(STEERING_QUESTION_PACKS)) {
		if (pack.checkpointIds.includes(checkpointId)) {
			return pack;
		}
	}
	// Fallback synthesized pack
	return {
		id: `pi:steering:pack:${checkpointId}:1.0`,
		version: "1.0",
		checkpointIds: [checkpointId],
		questions: [{ id: "approved", kind: "boolean", description: `Approval for checkpoint ${checkpointId}` }],
	};
}
