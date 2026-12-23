/**
 * Where every System One answer decides: the one table of cuts, and the readers that apply them.
 *
 * System One makes judgments and code makes decisions; this module is the code side of that line. A
 * yes/no answer is P(true) read against a family's bands, with a middle band that settles nothing and
 * gets its own outcome at the call site. A Choice is read on the probability of the option the code
 * will act on (never on `confidence`, which for a Choice is only a transform of the top probability),
 * higher for riskier actions, and a destructive option only starts a confirmation. A Score is first
 * checked for being settled at all (its confidence), then read on the probability mass on the side of
 * the boundary that matters.
 *
 * Measured values carry their measurement; the rest are starting points that stay until an evaluation
 * on the harness's own answers says otherwise. Nothing else may invent a cutoff.
 */

import type { NoulBandThresholds } from "./noul.ts";
import type { Consequence } from "./primitives.ts";

/** The yes/no families. Each names what an answer in it may authorize, so its cut scales with that risk. */
export type YesNoFamily =
	| "gating"
	| "advisory"
	| "operation_effect"
	| "operation_request"
	| "plan_review"
	| "completion"
	| "orchestration";

/**
 * Presence bands: established >= 0.8, absent <= 0.5 (looser than the 0.10 absence rule because absence only preserves
 * existing edge/steering behavior; 0.10 would block routine effect-free calls). Labelled offline measurement is owed.
 */
const PRESENCE_BANDS: NoulBandThresholds = Object.freeze({
	requiredTrue: Object.freeze({ hardPass: 0.5, softPass: 0.5, hardFail: 0.2 }),
	requiredFalse: Object.freeze({ hardPassMax: 0.5, softPassMax: 0.5, hardFailMin: 0.8 }),
});

/** Inclusive yes/no bands per family (`noulBand` applies `>= hardPass` / `<= hardPassMax`). */
export const YES_NO_BANDS: Readonly<Record<YesNoFamily, NoulBandThresholds>> = Object.freeze({
	/** Authorizes/closes/reaches outward: measured 70-msg screen (0.93 floor, docs/system-one.md); stricter than 0.7. */
	gating: Object.freeze({
		requiredTrue: Object.freeze({ hardPass: 0.93, softPass: 0.85, hardFail: 0.2 }),
		requiredFalse: Object.freeze({ hardPassMax: 0.07, softPassMax: 0.15, hardFailMin: 0.8 }),
	}),
	/** Advisory/reversible work: vendor 0.7/0.3 starting cuts, unmeasured, no soft band. */
	advisory: Object.freeze({
		requiredTrue: Object.freeze({ hardPass: 0.7, softPass: 0.7, hardFail: 0.3 }),
		requiredFalse: Object.freeze({ hardPassMax: 0.3, softPassMax: 0.3, hardFailMin: 0.7 }),
	}),
	/** Operation effect presence (needs no): absent <= 0.5, established >= 0.8; probed <= 0.22 benign vs >= 0.93. */
	operation_effect: PRESENCE_BANDS,
	/** Whether the owner's request asks for the operation: asks at 0.8 or above, clearly does not at 0.2 or below. */
	operation_request: Object.freeze({
		requiredTrue: Object.freeze({ hardPass: 0.8, softPass: 0.8, hardFail: 0.2 }),
		requiredFalse: Object.freeze({ hardPassMax: 0.2, softPassMax: 0.2, hardFailMin: 0.8 }),
	}),
	/** Plan defect presence: steers >= 0.8, sound <= 0.5; probed 0.62-0.97 defect vs <= 0.2 sound. */
	plan_review: PRESENCE_BANDS,
	/** Completion packs (measured, two bands): outcome holds >= 0.7, defect absent <= 0.5. */
	completion: Object.freeze({
		requiredTrue: Object.freeze({ hardPass: 0.7, softPass: 0.7, hardFail: 0.7 }),
		requiredFalse: Object.freeze({ hardPassMax: 0.5, softPassMax: 0.5, hardFailMin: 0.5 }),
	}),
	/** Orchestration rules: accept >= 0.90, absent <= 0.10, no soft band; unmeasured. */
	orchestration: Object.freeze({
		requiredTrue: Object.freeze({ hardPass: 0.9, softPass: 0.9, hardFail: 0.1 }),
		requiredFalse: Object.freeze({ hardPassMax: 0.1, softPassMax: 0.1, hardFailMin: 0.9 }),
	}),
});

/** Measured completion eval cuts (`eval:completion`, 2026-09-25): done 0.89-0.98/<=0.47, gaps 0.05-0.35/>=0.59. */
export const COMPLETION_THRESHOLDS = Object.freeze({ outcomeMin: 0.7, defectMax: 0.5, claimSupportedMin: 0.5 });

/** Knowledge admission and grounding: a fact enters the owner's knowledge at 0.9 or above. */
export const KNOWLEDGE_FLOOR = 0.9;
/** Grounded facts in [0.7, 0.9) are offered as owner-reviewable proposals instead of stalling indefinitely. */
export const KNOWLEDGE_PROPOSAL_FLOOR = 0.7;

export function meetsKnowledgeFloor(value: number | undefined): boolean {
	return typeof value === "number" && value >= KNOWLEDGE_FLOOR && value <= 1;
}

/** A knowledge boolean settles only with sufficient confidence. An uncertain match cannot authorize a new slot. */
export function knowledgeBoolean(
	probabilityTrue: number | undefined,
	confidence: number | undefined,
): boolean | undefined {
	if (!meetsKnowledgeFloor(confidence)) return undefined;
	if (meetsKnowledgeFloor(probabilityTrue)) return true;
	return typeof probabilityTrue === "number" && probabilityTrue >= 0 && probabilityTrue <= 0.1 ? false : undefined;
}

/** What acting on a Choice option risks; the act probability rises with it. */
export type ChoiceRisk = "reversible" | "route" | "consequential" | "authority" | "destructive";

export interface ChoiceActThreshold {
	/** P(the option acted on) at or above which code acts. */
	readonly minProbability: number;
	/** P(option) minus the best other option's P, where a close second matters. */
	readonly minMargin?: number;
	/** Acting starts a confirmation step; identifying the intent never performs the action. */
	readonly confirm?: true;
}

export const CHOICE_ACT = Object.freeze({
	/** Reversible work: the vendor's starting floor. */
	reversible: Object.freeze({ minProbability: 0.7 }),
	/** The next bounded route of an objective step (preflight, postflight): the configured value, unmeasured. */
	route: Object.freeze({ minProbability: 0.88, minMargin: 0.15 }),
	/** Consequential, not destructive: the vendor's raised floor. */
	consequential: Object.freeze({ minProbability: 0.9 }),
	/** The owner's own intent and optional-tool standing: the gating family's 0.93, with a clear runner-up gap. */
	authority: Object.freeze({ minProbability: 0.93, minMargin: 0.2 }),
	/** Destructive or outward: the raised floor, and acting only starts a confirmation. */
	destructive: Object.freeze({ minProbability: 0.9, confirm: true as const }),
}) satisfies Readonly<Record<ChoiceRisk, ChoiceActThreshold>>;

/** Calibrated advisory/supervision bands (0.75 / 0.25); reserves gating (0.93 / 0.07) for high-stakes checks. */
export const ADVISORY_NOUL_BAND_THRESHOLDS: NoulBandThresholds = Object.freeze({
	requiredTrue: Object.freeze({ hardPass: 0.75, softPass: 0.75, hardFail: 0.25 }),
	requiredFalse: Object.freeze({ hardPassMax: 0.25, softPassMax: 0.25, hardFailMin: 0.75 }),
});

/** Upper bound for ruling out a candidate slot as distinct during knowledge identity matching. */
export const KNOWLEDGE_IDENTITY_DISTINCT_MAX = ADVISORY_NOUL_BAND_THRESHOLDS.requiredFalse.hardPassMax;

/** Same-slot confirm at >= 0.90 (conf >= 0.90); distinct-slot reject at <= 0.25 to avoid stalling unrelated slots. */
export function knowledgeIdentityMatch(
	probabilityTrue: number | undefined,
	confidence: number | undefined,
): boolean | undefined {
	if (meetsKnowledgeFloor(confidence) && meetsKnowledgeFloor(probabilityTrue)) return true;
	return typeof probabilityTrue === "number" &&
		Number.isFinite(probabilityTrue) &&
		probabilityTrue >= 0 &&
		probabilityTrue <= KNOWLEDGE_IDENTITY_DISTINCT_MAX
		? false
		: undefined;
}

/** Resolution confidence floor for verification obligations (and lower floor when a deterministic repair+recheck chain holds). */
export const MIN_RESOLUTION_CONFIDENCE = 0.85;
export const MIN_REPAIRED_RESOLUTION_CONFIDENCE = 0.8;

/** Choice probability floor and runner-up margin for `JEV-WORKER-SUPERVISION` (`worker_state`). */
export const SUPERVISION_CHOICE_MIN_PROB = 0.75;
export const SUPERVISION_CHOICE_MIN_MARGIN = 0.15;

/** Runner-up margin, only where a close second changes what code does; unmeasured. */
export const CHOICE_RUNNER_UP_MARGIN = 0.15;

/** Existing threshold for an explicit task-specific stronger peer judgment. Unmeasured. */
export const PEER_STRENGTH_MIN_PROBABILITY = 0.95;

/** Authority-line Choice/Score gate: decide >= 0.9, ask follow-up >= 0.8, else undecided. */
export const CHOICE_FOLLOW_UP = Object.freeze({ decide: 0.9, askMore: 0.8 });

/** A Score whose confidence is below this is genuinely unsure: read nothing from it. */
export const SCORE_CONFIDENCE_FLOOR = 0.5;
/** The probability mass on one side of a Score boundary that settles it on that side. */
export const SCORE_BOUNDARY_MASS = 0.7;

/** Plan-vote rubric mass (S6): orchestration cuts (>= 0.90 met, <= 0.10 failed, open between). */
export const RUBRIC_MEET_MASS = 0.9;
export const RUBRIC_FAIL_MASS = 0.1;

/** Steering-plane confidence floor per consequence level (unmeasured); below it becomes `gather_more`. */
export const CONSEQUENCE_MIN_CONFIDENCE: Readonly<Record<Consequence, number>> = Object.freeze({
	low: 0.6,
	medium: 0.75,
	high: 0.85,
	critical: 0.9,
});

/** Steering-plane per-checkpoint cuts (unmeasured; JEV-004/024 semantic 0.65 vs directive 0.75). */
export const STEERING_CUTS = Object.freeze({
	/** JEV-004 directive: completion is plausible enough to propose a completion candidate. */
	routeCompletionPlausible: 0.8,
	/** JEV-004 directive: a capability gap is suspected. */
	routeCapabilityGap: 0.7,
	/** JEV-007/008: a capability is needed, or a gap remains. */
	capabilityNeed: 0.6,
	/** JEV-013: the specification is fulfilled (directive and semantic outcome). */
	specFulfilled: 0.7,
	/** JEV-024 directive: the transition's completion answer. */
	transitionDirective: 0.75,
	/** JEV-004 and JEV-024 semantic outcome: `completion_plausible`. */
	outcomeCompletionPlausible: 0.65,
	/** JEV-001 adverse Score mass at level >= 2: flags `gather_more` above 0.5 (stricter than 0.7 side-settle). */
	scoreAdverseMass: 0.5,
});

/** JEV-043 `duplicate_introduced` cut (unmeasured, no middle band): >= 0.6 stops route and adds repair task. */
export const DUPLICATE_INTRODUCED_CUT = 0.6;

/** What a Choice lets code do with one option: act on it, leave it undecided, or rule it out. */
export type ChoiceActReading = "act" | "unsure" | "not_this";

interface ChoiceShape {
	readonly selected?: string;
	readonly distribution?: Readonly<Record<string, number>>;
}

function choiceShape(answer: unknown): ChoiceShape | undefined {
	if (!answer || typeof answer !== "object") return undefined;
	const record = answer as {
		choice?: unknown;
		selected?: unknown;
		probabilities?: unknown;
		distribution?: unknown;
	};
	const selected =
		typeof record.choice === "string"
			? record.choice
			: typeof record.selected === "string"
				? record.selected
				: undefined;
	const raw = record.probabilities ?? record.distribution;
	const distribution: Record<string, number> = {};
	if (raw && typeof raw === "object")
		for (const [option, p] of Object.entries(raw))
			if (typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1) distribution[option] = p;
	return { ...(selected !== undefined ? { selected } : {}), distribution };
}

/** P(option), the selected option by default; undefined when the answer carries no such probability. */
export function choiceProbability(answer: unknown, option?: string): number | undefined {
	const shape = choiceShape(answer);
	const key = option ?? shape?.selected;
	return key === undefined ? undefined : shape?.distribution?.[key];
}

/** The most probable option other than the selected one, for traces and close-second checks. */
export function choiceRunnerUp(answer: unknown, option?: string): { option: string; p: number } | undefined {
	const shape = choiceShape(answer);
	const key = option ?? shape?.selected;
	let best: { option: string; p: number } | undefined;
	for (const [candidate, p] of Object.entries(shape?.distribution ?? {}))
		if (candidate !== key && (!best || p > best.p)) best = { option: candidate, p };
	return best;
}

/** Whether code may act on `option` at `risk` (for `destructive`, `act` starts confirmation). */
export function choiceAct(
	answer: unknown,
	option: string | undefined,
	risk: ChoiceRisk,
	options: { readonly minMargin?: number } = {},
): ChoiceActReading {
	const threshold: ChoiceActThreshold = CHOICE_ACT[risk];
	const p = choiceProbability(answer, option);
	if (p === undefined) return "unsure";
	if (p <= 1 - threshold.minProbability) return "not_this";
	if (p < threshold.minProbability) return "unsure";
	const minMargin = options.minMargin ?? threshold.minMargin;
	if (minMargin !== undefined) {
		const runnerUp = choiceRunnerUp(answer, option);
		if (runnerUp && p - runnerUp.p < minMargin) return "unsure";
	}
	return "act";
}

/** Whether a Score settled on the side of a boundary that matters. */
export type ScoreReading = "on_side" | "off_side" | "unsettled";

/** The probability mass of the levels on `side`, or undefined when the answer has no distribution. */
export function scoreBoundaryMass(answer: unknown, side: (level: number) => boolean): number | undefined {
	if (!answer || typeof answer !== "object") return undefined;
	const record = answer as { probabilities?: unknown; distribution?: unknown };
	const raw = record.probabilities ?? record.distribution;
	if (!raw || typeof raw !== "object") return undefined;
	let mass = 0;
	let any = false;
	for (const [level, p] of Object.entries(raw)) {
		const value = Number(level);
		if (Number.isNaN(value) || typeof p !== "number" || !Number.isFinite(p)) continue;
		any = true;
		if (side(value)) mass += p;
	}
	return any ? mass : undefined;
}

/** Confidence-first Score check: unsettled below floor, else compares side mass against {@link SCORE_BOUNDARY_MASS}. */
export function scoreSettled(answer: unknown, side: (level: number) => boolean): ScoreReading {
	const confidence = (answer as { confidence?: unknown } | undefined)?.confidence;
	const value = typeof confidence === "number" ? confidence : (confidence as { value?: unknown } | undefined)?.value;
	if (typeof value !== "number" || !Number.isFinite(value) || value < SCORE_CONFIDENCE_FLOOR) return "unsettled";
	const mass = scoreBoundaryMass(answer, side);
	if (mass === undefined) return "unsettled";
	if (mass >= SCORE_BOUNDARY_MASS) return "on_side";
	return mass <= 1 - SCORE_BOUNDARY_MASS ? "off_side" : "unsettled";
}
