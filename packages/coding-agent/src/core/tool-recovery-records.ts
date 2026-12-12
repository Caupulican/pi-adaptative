import type { ToolArgumentValidationTelemetryEvent } from "@caupulican/pi-ai";
import type { ToolFailurePhase } from "@caupulican/pi-ai/tool-repair-registry";
import { isRecordObject, isStringArray } from "../kernel/utils/value-guards.ts";

export const TOOL_ARGUMENT_VALIDATION_LOG_KIND = "tool_argument_validation";
export const TOOL_EXECUTION_FAILURE_LOG_KIND = "tool_execution_failure";

type EfficacyFields = "taught" | "executionOutcome";
export type ToolArgumentValidationRecord = Omit<ToolArgumentValidationTelemetryEvent, EfficacyFields> &
	Partial<Pick<ToolArgumentValidationTelemetryEvent, EfficacyFields>> & { version: 1 };

export interface ToolArgumentValidationLogRecord extends ToolArgumentValidationRecord {
	kind: typeof TOOL_ARGUMENT_VALIDATION_LOG_KIND;
	recordId: string;
	ts: string;
	sessionId: string;
}

export interface ToolExecutionFailureLogRecord {
	kind: typeof TOOL_EXECUTION_FAILURE_LOG_KIND;
	version: 1;
	recordId: string;
	ts: string;
	sessionId: string;
	provider?: string;
	model?: string;
	tool: string;
	state: "failed" | "rejected";
	phase: ToolFailurePhase;
	failureCode: string;
	diagnostic?: string;
	nextAction: string;
}

export type ToolRecoveryLogRecord = ToolArgumentValidationLogRecord | ToolExecutionFailureLogRecord;

/** Both transcript and sidecar records can omit the efficacy counters. */
export function isToolArgumentValidationRecord(record: unknown): record is ToolArgumentValidationRecord {
	if (!isRecordObject(record) || record.version !== 1) return false;
	const { outcome, taught, executionOutcome } = record;
	return (
		(outcome === "clean" || outcome === "repaired" || outcome === "bounced") &&
		typeof record.tool === "string" &&
		(record.provider === undefined || typeof record.provider === "string") &&
		(record.model === undefined || typeof record.model === "string") &&
		(taught === undefined || taught === "none" || taught === "note" || taught === "rule") &&
		(executionOutcome === undefined ||
			executionOutcome === "not_run" ||
			executionOutcome === "succeeded" ||
			executionOutcome === "failed") &&
		isStringArray(record.failureModes) &&
		isStringArray(record.repairsApplied)
	);
}

export function isToolArgumentValidationLogRecord(record: unknown): record is ToolArgumentValidationLogRecord {
	return (
		isRecordObject(record) &&
		record.kind === TOOL_ARGUMENT_VALIDATION_LOG_KIND &&
		typeof record.recordId === "string" &&
		typeof record.ts === "string" &&
		typeof record.sessionId === "string" &&
		isToolArgumentValidationRecord(record) &&
		record.outcome !== "clean"
	);
}
