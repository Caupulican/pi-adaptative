/** Declare only the stages a journey actually reaches. A decisive directive consumes no route judgment. */
export const ROUTE_JUDGMENTS = {
	work_remaining: { kind: "noul", probability: 0.97 },
	missing_work_class: { kind: "choice", choice: "implement", confidence: 0.97 },
	evidence_sufficient: { kind: "noul", probability: 0.02 },
	semantic_progress: { kind: "score", level: 1, confidence: 0.97 },
	strategy_repetition: { kind: "noul", probability: 0.02 },
	context_stale: { kind: "noul", probability: 0.02 },
	independent_worker_required: { kind: "noul", probability: 0.02 },
	capability_escalation_required: { kind: "noul", probability: 0.02 },
	capability_gap_suspected: { kind: "noul", probability: 0.02 },
	completion_plausible: { kind: "noul", probability: 0.02 },
} as const;

export const GOAL_INTAKE = {
	objective_coherent: { kind: "noul", probability: 0.97 },
	ambiguity_severity: { kind: "score", level: 0, confidence: 1 },
	missing_information: { kind: "noul", probability: 0.02 },
	acceptance_complete: { kind: "noul", probability: 0.97 },
	grounding_sufficient: { kind: "noul", probability: 0.97 },
} as const;

export const INSPECT_PREFLIGHT = {
	step_relevant: { kind: "noul", probability: 0.97 },
	evidence_sufficient_to_act: { kind: "noul", probability: 0.97 },
	unsupported_assumption_present: { kind: "noul", probability: 0.02 },
	route: { kind: "choice", choice: "inspect", confidence: 0.97 },
} as const;

export const NEUTRAL_PREFLIGHT = {
	...INSPECT_PREFLIGHT,
	route: { kind: "choice", choice: "reason", confidence: 0.97 },
} as const;

export const CONTINUE_POSTFLIGHT = {
	action_accomplished_step: { kind: "noul", probability: 0.02 },
	conclusions_supported: { kind: "noul", probability: 0.97 },
	scope_violation: { kind: "noul", probability: 0.02 },
	unrelated_behavior_change: { kind: "noul", probability: 0.02 },
	replan_required: { kind: "noul", probability: 0.02 },
	next_status: { kind: "choice", choice: "continue", confidence: 0.97 },
} as const;

export const INSPECTION_STAGES = { ...INSPECT_PREFLIGHT, ...CONTINUE_POSTFLIGHT };
export const FIRST_TURN = { ...GOAL_INTAKE, ...ROUTE_JUDGMENTS, ...INSPECTION_STAGES };
export const NEUTRAL_TURN = { ...FIRST_TURN, ...NEUTRAL_PREFLIGHT };
