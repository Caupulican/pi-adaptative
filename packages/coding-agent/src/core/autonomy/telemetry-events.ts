import type { JsonValue } from "../../kernel/autonomy-contracts.ts";
import type { InfraDegradationSnapshot } from "../../kernel/reliability/index.ts";

export const AUTONOMY_TELEMETRY_EVENT_TYPES = {
	routeDecision: "autonomy.route_decision",
	gateOutcome: "autonomy.gate_outcome",
	approvalRequest: "autonomy.approval_request",
	evidenceBundle: "autonomy.evidence_bundle",
	workerRequest: "autonomy.worker_request",
	workerTerminal: "autonomy.worker_terminal",
	learningDecision: "autonomy.learning_decision",
	infraDegraded: "autonomy.infra_degraded",
} as const;

export type AutonomyTelemetryEventType =
	(typeof AUTONOMY_TELEMETRY_EVENT_TYPES)[keyof typeof AUTONOMY_TELEMETRY_EVENT_TYPES];

export interface AutonomyTelemetryEvent {
	type: AutonomyTelemetryEventType;
	timestamp: string;
	payload: JsonValue;
}

/** Build a structured infrastructure degradation attribution event without user/model text. */
export function buildInfraDegradationTelemetryEvent(
	degradation: InfraDegradationSnapshot & {
		readonly source: string;
		readonly reasonCode?: string;
		readonly laneId?: string;
	},
	timestamp = new Date().toISOString(),
): AutonomyTelemetryEvent {
	return {
		type: AUTONOMY_TELEMETRY_EVENT_TYPES.infraDegraded,
		timestamp,
		payload: {
			source: degradation.source,
			...(degradation.laneId ? { laneId: degradation.laneId } : {}),
			reasonCode: degradation.reasonCode ?? null,
			degraded: degradation.degraded,
			lostMs: degradation.lostMs,
			totalElapsedMs: degradation.totalElapsedMs,
			lostRatio: Number(degradation.lostRatio.toFixed(4)),
			retryWaitMs: degradation.retryWaitMs,
			stallWaitMs: degradation.stallWaitMs,
			retryCount: degradation.retryCount,
			stallCount: degradation.stallCount,
		},
	};
}

/** Best-effort emitter for worker terminal autonomy telemetry without inflating delegation controllers. */
export function emitWorkerTerminalTelemetry(
	emitAutonomyTelemetry: (event: AutonomyTelemetryEvent) => void,
	warn: (message: string) => void,
	record: {
		readonly laneId: string;
		readonly type: string;
		readonly status: string;
		readonly reasonCode?: string | null;
		readonly costUsd?: number | null;
	},
): void {
	try {
		emitAutonomyTelemetry({
			type: AUTONOMY_TELEMETRY_EVENT_TYPES.workerTerminal,
			timestamp: new Date().toISOString(),
			payload: {
				laneId: record.laneId,
				laneType: record.type,
				status: record.status,
				reasonCode: record.reasonCode ?? null,
				costUsd: record.costUsd ?? null,
			},
		});
	} catch (error) {
		warn(
			`Worker terminal telemetry observer failed for ${record.laneId}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/** Best-effort emitter for worker infra-degradation attribution without inflating delegation controllers. */
export function emitWorkerInfraDegradedTelemetry(
	emitAutonomyTelemetry: (event: AutonomyTelemetryEvent) => void,
	warn: (message: string) => void,
	laneId: string,
	snapshot: InfraDegradationSnapshot & { readonly reasonCode: string },
): void {
	try {
		emitAutonomyTelemetry(buildInfraDegradationTelemetryEvent({ ...snapshot, source: "worker_runner", laneId }));
	} catch (error) {
		warn(
			`Worker infra degradation telemetry failed for ${laneId}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

const SECRET_KEYS = new Set([
	"apikey",
	"api_key",
	"token",
	"accesstoken",
	"refreshtoken",
	"secret",
	"password",
	"authorization",
	"credential",
	"credentials",
]);

const BEARER_RE = /bearer\s+\S+/i;

export function redactTelemetryValue(value: unknown, depth = 0): unknown {
	if (depth > 20) {
		return "[Depth Limit Exceeded]";
	}

	if (typeof value === "string") {
		if (BEARER_RE.test(value)) {
			return "[REDACTED BEARER TOKEN]";
		}
		if (value.startsWith("sk-")) {
			return "[REDACTED API KEY]";
		}
		return value;
	}

	if (value === null || typeof value !== "object") {
		return value;
	}

	if (Array.isArray(value)) {
		const result: unknown[] = [];
		for (const item of value) {
			result.push(redactTelemetryValue(item, depth + 1));
		}
		return result;
	}

	// It is an object
	const obj = value as Record<string, unknown>;
	const result: Record<string, unknown> = {};

	for (const key of Object.keys(obj)) {
		const lowercaseKey = key.toLowerCase();
		if (SECRET_KEYS.has(lowercaseKey)) {
			result[key] = "[REDACTED]";
		} else {
			result[key] = redactTelemetryValue(obj[key], depth + 1);
		}
	}

	return result;
}
