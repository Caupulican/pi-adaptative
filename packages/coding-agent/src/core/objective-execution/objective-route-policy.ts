/**
 * Objective Route Policy Composition.
 * Implements deterministic route composition precedence per JEV_ROUTING_CONTRACT.md.
 */

import { isSameLaneVerificationDirective } from "../system-one/control-directive.ts";
import {
	OBJECTIVE_ROUTE_SCHEMA_VERSION,
	type ObjectiveRoute,
	type ObjectiveRouteName,
	validateObjectiveRoute,
} from "./objective-route.ts";
import type { SemanticRouteJudgments } from "./objective-route-projector.ts";

export const INDEPENDENT_VERIFICATION_REASON_CODE = "independent_verification_required";
export const SAME_LANE_VERIFICATION_RECOVERY_REASON_CODE = "same_lane_verification_repeated_without_new_evidence";
export const WORKER_WAIT_RECOVERY_REASON_CODE = "worker_wait_timeout";

/** A timed-out plan has no requirement targets. Its named steps belong to the admitted goal context. */
export interface ObjectiveWaitRecovery {
	readonly requirementIds: readonly string[];
	isCurrent(): boolean;
}

export function isWaitRecoveryRoute(route: Pick<ObjectiveRoute, "route" | "reason_codes">): boolean {
	return route.route === "replan" && route.reason_codes[0] === WORKER_WAIT_RECOVERY_REASON_CODE;
}

export interface RouteCompositionInput {
	readonly cycleId: string;
	readonly objectiveId: string;
	readonly cancelled?: boolean;
	readonly budgetExhausted?: boolean;
	readonly unrecoverable?: boolean;
	readonly requiredWorkerInFlight?: boolean;
	readonly requiredToolInFlight?: boolean;
	readonly expiredWaitRequirements?: readonly string[];
	readonly externalBlocker?: boolean;
	readonly ownerRequired?: boolean;
	readonly strategyRepetition?: boolean;
	/** A same-lane verification route has already repeated at this evidence marker. */
	readonly repeatedSameLaneVerification?: boolean;
	readonly contextStale?: boolean;
	readonly semantic?: SemanticRouteJudgments;
	readonly taskId?: string | null;
	readonly attemptId?: string | null;
	readonly targetRequirementIds?: readonly string[];
	readonly targetHypothesisIds?: readonly string[];
	/** Executable System One preflight/postflight/tool-gate outcome, translated into a route. */
	readonly systemOneDirective?: {
		readonly objectiveRoute: ObjectiveRouteName;
		readonly reasonCodes: readonly string[];
	};
	/** Root-owned worker-supervision request after the worker is no longer in flight. */
	readonly supervisionRequest?: {
		readonly action: keyof typeof supervisionRoutes;
		readonly reasonCodes: readonly string[];
	};
}

const supervisionRoutes = {
	request_specialist: ["escalate_capability", "specialist_gap_detected"],
	request_capability: ["escalate_capability", "capability_gap_detected"],
	request_verifier: ["verify", INDEPENDENT_VERIFICATION_REASON_CODE],
	mark_external_block: ["blocked_external", "external_dependency_unavailable"],
} as const;

export function isSupervisionRouteAction(action: unknown): action is keyof typeof supervisionRoutes {
	return typeof action === "string" && Object.hasOwn(supervisionRoutes, action);
}

export function matchesSupervisionRoute(action: keyof typeof supervisionRoutes, route: ObjectiveRoute): boolean {
	const [name, reason] = supervisionRoutes[action];
	return route.route === name && route.reason_codes.includes(reason);
}

/** The fixed prefix of the route policy. Stop at the first unanswered predicate that can change the decision. */
export function objectiveRoutePriority(
	input: RouteCompositionInput,
	pending?: "JEV-004" | "legacy",
): [ObjectiveRouteName, string[]] | undefined {
	const { systemOneDirective: directive, supervisionRequest: request, semantic } = input;
	if (input.cancelled) return ["cancel", ["deterministic_cancellation"]];
	if (input.budgetExhausted) return ["cancel", ["budget_exhausted"]];
	if (input.unrecoverable) return ["unrecoverable", ["deterministic_unrecoverable_state"]];
	if (input.requiredWorkerInFlight) return ["wait_for_worker", ["active_worker_in_flight"]];
	if (input.requiredToolInFlight) return ["wait_for_tool", ["active_tool_in_flight"]];
	if (input.externalBlocker || semantic?.externalBlockerPresent)
		return ["blocked_external", ["external_dependency_unavailable"]];

	// Only the legacy evaluator can supply an external blocker. A same-lane finding already owns its proof turn.
	const verification = isSameLaneVerificationDirective(directive);
	if (pending === "legacy" && !verification) return undefined;
	if (input.ownerRequired) return ["owner_required", ["owner_authorization_required"]];
	if (
		request &&
		isSupervisionRouteAction(request.action) &&
		(!verification || request.action === "mark_external_block")
	) {
		const [name, reason] = supervisionRoutes[request.action];
		return [name, [reason, ...request.reasonCodes]];
	}
	if (directive) {
		if (verification && input.repeatedSameLaneVerification)
			return ["replan", [SAME_LANE_VERIFICATION_RECOVERY_REASON_CODE, ...directive.reasonCodes]];
		return [directive.objectiveRoute, [...directive.reasonCodes]];
	}
	if (input.expiredWaitRequirements) return ["replan", [WORKER_WAIT_RECOVERY_REASON_CODE]];
	if (input.strategyRepetition || semantic?.strategyRepetition) return ["replan", ["strategy_repetition_detected"]];
	// A pending strategy judgment could still win over a stale context.
	if (!pending && (input.contextStale || semantic?.contextStale)) return ["replan", ["worker_context_stale"]];
	return undefined;
}

/** After the higher-priority rules, use the settled judgment or the existing no-evaluator defaults. */
export function composeObjectiveRoute(input: RouteCompositionInput): ObjectiveRoute {
	const { cycleId, objectiveId, semantic: sem = {} } = input;
	const priority = objectiveRoutePriority(input);
	if (priority) return buildRoute(cycleId, objectiveId, ...priority, input);

	// 5. Work remaining
	if (
		sem.workRemaining === false &&
		(!sem.missingWorkClass || sem.missingWorkClass === "none" || sem.missingWorkClass === "completion_candidate")
	) {
		return buildRoute(cycleId, objectiveId, "completion_candidate", ["no_work_remaining_criteria_proven"], input);
	}

	// 6. Missing work class
	if (input.targetRequirementIds?.length === 0) {
		return buildRoute(cycleId, objectiveId, "replan", ["requirement_prerequisites_unmet"], input);
	}
	const workClass = sem.missingWorkClass ?? "implement";
	switch (workClass) {
		case "continue_current_work":
			return buildRoute(cycleId, objectiveId, "implement", ["work_method_unsettled"], input);

		case "none":
		case "completion_candidate":
			return buildRoute(cycleId, objectiveId, "completion_candidate", ["missing_work_none"], input);

		case "retrieve":
		case "insufficient_evidence":
			return buildRoute(cycleId, objectiveId, "retrieve", ["evidence_retrieval_required"], input);

		case "deterministic_test":
		case "deterministic_verify":
			return buildRoute(cycleId, objectiveId, "deterministic_test", ["verification_tests_required"], input);

		case "verify":
			if (sem.independentWorkerRequired) {
				return buildRoute(cycleId, objectiveId, "verify", [INDEPENDENT_VERIFICATION_REASON_CODE], input);
			}
			return buildRoute(cycleId, objectiveId, "verify", ["verification_required"], input);

		case "review":
		case "independent_review":
			return buildRoute(cycleId, objectiveId, "review", ["peer_review_required"], input);

		case "replan":
			return buildRoute(cycleId, objectiveId, "replan", ["replan_required"], input);

		case "investigate":
			return buildRoute(cycleId, objectiveId, "investigate", ["investigation_required"], input);

		case "resolve_capability":
			return buildRoute(cycleId, objectiveId, "escalate_capability", ["capability_resolution_required"], input);

		case "implement":
			// 7. Capability escalation / continuation
			if (sem.capabilityEscalationRequired) {
				return buildRoute(cycleId, objectiveId, "escalate_capability", ["capability_escalation_required"], input);
			}
			if (sem.currentWorkerCanContinue && !sem.independentWorkerRequired) {
				return buildRoute(
					cycleId,
					objectiveId,
					"continue_current_worker",
					["same_worker_scope_continuation"],
					input,
				);
			}
			return buildRoute(cycleId, objectiveId, "implement", ["implementation_required"], input);

		default: {
			const unrouted: never = workClass;
			throw new Error(`Unrouted objective work class: ${String(unrouted)}`);
		}
	}
}

function buildRoute(
	cycleId: string,
	objectiveId: string,
	route: ObjectiveRouteName,
	reasonCodes: string[],
	input: RouteCompositionInput,
): ObjectiveRoute {
	const targets = isWaitRecoveryRoute({ route, reason_codes: reasonCodes })
		? input.expiredWaitRequirements
		: input.targetRequirementIds;
	const out: ObjectiveRoute = {
		schema_version: OBJECTIVE_ROUTE_SCHEMA_VERSION,
		cycle_id: cycleId,
		objective_id: objectiveId,
		route,
		reason_codes: reasonCodes,
		...(input.taskId ? { task_id: input.taskId } : {}),
		...(input.attemptId ? { attempt_id: input.attemptId } : {}),
		...(targets ? { target_requirement_ids: targets } : {}),
		...(input.targetHypothesisIds ? { target_hypothesis_ids: input.targetHypothesisIds } : {}),
	};
	validateObjectiveRoute(out);
	return out;
}
