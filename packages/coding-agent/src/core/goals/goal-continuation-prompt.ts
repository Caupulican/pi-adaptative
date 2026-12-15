/** Render the admitted route and the hidden continuation trigger for a goal turn. */
import { GOAL_CONTINUATION_EVENT } from "../../kernel/session/parent-input-custom-types.ts";
import { tag } from "../../kernel/tagged-view.ts";
import type { ObjectiveRoute } from "../objective-execution/objective-route.ts";
import {
	isWaitRecoveryRoute,
	SAME_LANE_VERIFICATION_RECOVERY_REASON_CODE,
} from "../objective-execution/objective-route-policy.ts";
import { isSameLaneVerificationDirective } from "../system-one/control-directive.ts";

const OBJECTIVE_ROUTE_PROMPT_PREFIX = "System One route: ";

export interface GoalContinuationPrompt {
	text: string;
	truncated: false;
}

/**
 * Keep the persisted trigger constant and tiny. Dynamic objective and usage fields belong to the
 * ephemeral compact projection, never to the append-only transcript.
 */
export function buildGoalContinuationPrompt(): GoalContinuationPrompt {
	return {
		text: GOAL_CONTINUATION_EVENT,
		truncated: false,
	};
}

const ROUTE_BRIEFS: Readonly<Record<ObjectiveRoute["route"], string>> = {
	retrieve:
		"Gather the missing evidence: read the code, outputs, or machine and service state that decide the open requirements. Change nothing this turn.",
	investigate: "Investigate the open requirements: find the cause and the exact change needed, then state it.",
	implement:
		"Do the next concrete step toward the open requirements (code, configuration, the machine or a service), then record what it proved.",
	deterministic_test: "Use authorized deterministic checks for the open requirements and record their receipts.",
	verify:
		"Verify the open requirements against current receipts. Recheck within granted permissions and record the outcome.",
	review: "Review the changes against the requirements and name every gap.",
	replan: "Revise the approach for the open requirements and take the first authorized step.",
	continue_current_worker: "Continue the current worker's scope.",
	wait_for_worker: "Wait for the running worker.",
	wait_for_tool: "Wait for the running tool.",
	escalate_capability: "The task needs a capability this runtime lacks; escalate it.",
	completion_candidate: "The objective looks complete; the completion check runs next.",
	blocked_external: "An external dependency blocks the objective.",
	owner_required: "The owner's authority is required.",
	cancel: "The objective is cancelled.",
	unrecoverable: "The objective is unrecoverable.",
};

function routeBrief(route: ObjectiveRoute): string {
	if (isWaitRecoveryRoute(route))
		return "Inspect the expired wait and current results. Recover only work that is still stuck. Do not duplicate an active assignment.";
	if (route.route === "replan") {
		if (route.reason_codes.includes(SAME_LANE_VERIFICATION_RECOVERY_REASON_CODE))
			return "The same verification finding has repeated without new evidence. Stay in this receiving root lane, keep every finding active, and choose a different hypothesis, diagnostic, or evidence source. Take that recovery step now and record the concrete outputs and next required checks. Then return to same-lane deterministic verification when the new evidence is ready.";
		if (route.reason_codes.includes("strategy_repetition_detected"))
			return "The current strategy repeated without new evidence. State a different strategy for the open requirements and take its first step.";
		if (route.reason_codes.includes("requirement_prerequisites_unmet"))
			return "Inspect the unmet prerequisites. Resolve the first missing dependency before advancing the affected work.";
	}
	if (isSameLaneVerificationDirective({ objectiveRoute: route.route, reasonCodes: route.reason_codes }))
		return "Verify the finding against current evidence in this lane. Revise confirmed failures and recheck before continuing affected work. Record the checks and their receipts.";
	return ROUTE_BRIEFS[route.route];
}

/** The current assignment, rendered only in the admitted root record or the selected worker's brief. */
export function buildObjectiveRoutePrompt(route: ObjectiveRoute): GoalContinuationPrompt {
	const targets = route.target_requirement_ids?.length
		? ` Target requirements: ${route.target_requirement_ids.map((id) => tag(id)).join(", ")}. Advance only this assigned scope and its declared prerequisites, and record coverage for each named requirement.`
		: "";
	const why = route.reason_codes.length ? ` (${route.reason_codes.map((reason) => tag(reason)).join(", ")})` : "";
	return {
		text: `${OBJECTIVE_ROUTE_PROMPT_PREFIX}${route.route}${why}.${targets} ${routeBrief(route)}`,
		truncated: false,
	};
}
