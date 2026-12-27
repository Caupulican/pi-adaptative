/** Route contract, admission, and terminal status projection for objective execution. */
import type { Static } from "typebox";
import { isActiveLaneStatus } from "../autonomy/lane-tracker.ts";
import type { DeliveryBundle } from "./delivery-bundle.ts";
import { objectiveRouteSchema, objectiveWorkError, waitRoutes } from "./schemas/objective-work.ts";

export interface ObjectiveRoute extends Readonly<Static<typeof objectiveRouteSchema>> {}
export type ObjectiveRouteName = ObjectiveRoute["route"];
export const OBJECTIVE_ROUTE_SCHEMA_VERSION = objectiveRouteSchema.properties.schema_version.const;
export const VALID_OBJECTIVE_ROUTES: ReadonlySet<ObjectiveRouteName> = new Set(
	objectiveRouteSchema.properties.route.enum,
);

/** An executor with preflight owns its submission callback. A single-stage executor accepts on invocation. */
export interface ObjectiveRouteExecutor {
	readonly reportsAdmission?: boolean;
	execute(route: ObjectiveRoute, signal?: AbortSignal, submitted?: () => void): Promise<void>;
}

export const OBJECTIVE_WAIT_ROUTES: readonly string[] = waitRoutes;
export const SCOPE_REPLAN_EXECUTOR = "root:scope-replan";
export const PENDING_WORKER_EXECUTOR = "worker:pending";
export type RetrievalDisposition = "root" | "worker" | typeof PENDING_WORKER_EXECUTOR;
export type WorkerRouteAdmission = {
	readonly settled?: Promise<unknown>;
	readonly taskId?: string;
	readonly attemptId?: string;
} & ({ readonly started: true } | { readonly started: false; readonly pending?: true; readonly reason: string });

/** Scheduling and running a worker are separate durable transitions. A queued task retains ownership. */
export function workerRouteAdmission(run: {
	started?: boolean;
	record?: unknown;
	skipReason?: string;
}): WorkerRouteAdmission {
	const record = run.record && typeof run.record === "object" ? run.record : undefined;
	const status = record && "status" in record ? record.status : undefined;
	const ids = {
		...(record && "laneId" in record && typeof record.laneId === "string" && record.laneId
			? { taskId: record.laneId }
			: record && "taskId" in record && typeof record.taskId === "string" && record.taskId
				? { taskId: record.taskId }
				: {}),
		...(record && "attemptId" in record && typeof record.attemptId === "string" && record.attemptId
			? { attemptId: record.attemptId }
			: {}),
	};
	if (record && "firstStartedAt" in record && typeof record.firstStartedAt === "string" && record.firstStartedAt)
		return { started: true, ...ids };
	if (isActiveLaneStatus(status) || (!record && run.started))
		return { started: false, pending: true, reason: "worker_admission_pending", ...ids };
	return { started: false, reason: run.skipReason ?? "worker_not_started", ...ids };
}

export interface ObjectiveTerminalResult {
	readonly goalCompletionKey?: string;
	readonly status:
		| "complete"
		| "incomplete"
		| "cancelled"
		| "budget_exhausted"
		| "blocked"
		| "unrecoverable"
		| "semantic_gate_unavailable"
		| "executor_unavailable";
	readonly reasonCodes: readonly string[];
	readonly completionDecisionId?: string;
	readonly cycleCount?: number;
	readonly deliveryBundle?: DeliveryBundle;
}

export class ObjectiveRouteValidationError extends Error {
	constructor(message: string) {
		super(`ObjectiveRouteValidationError: ${message}`);
		this.name = "ObjectiveRouteValidationError";
	}
}

export function validateObjectiveRoute(value: unknown): asserts value is ObjectiveRoute {
	const error = objectiveWorkError(objectiveRouteSchema, value);
	if (error) throw new ObjectiveRouteValidationError(error);
}

/**
 * Maps terminal routes onto explicit ObjectiveTerminalResult shapes.
 */
export function routeToTerminal(route: ObjectiveRoute): ObjectiveTerminalResult {
	switch (route.route) {
		case "cancel":
			return { status: "cancelled", reasonCodes: route.reason_codes };
		case "blocked_external":
		case "owner_required":
			return { status: "blocked", reasonCodes: route.reason_codes };
		case "unrecoverable":
			return { status: "unrecoverable", reasonCodes: route.reason_codes };
		default:
			throw new Error(`Route '${route.route}' is not a terminal route.`);
	}
}
