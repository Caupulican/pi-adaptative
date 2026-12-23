/**
 * Telemetry helpers for isolated completions (workers, peer reviews, reflection loops).
 * Routes argument validation events to the foreground agent hook when sharing its model
 * (avoiding double-logging), or straight to the session's ToolRecoveryLogger otherwise,
 * and records physical tool execution failures with the isolated lane's own model identity.
 */

import type { Api, Model } from "@caupulican/pi-ai/types";
import type { ToolArgumentValidationTelemetryEvent } from "@caupulican/pi-ai/validation";
import type { Agent } from "../kernel/agent.ts";
import type { AgentEvent } from "../kernel/types.ts";
import type { ToolRecoveryLogger } from "./tool-recovery-logger.ts";

export function isolatedValidationHook(
	usesForegroundModel: boolean,
	agent: Pick<Agent, "onToolArgumentValidation">,
	toolRecoveryLogger: Pick<ToolRecoveryLogger, "recordToolArgumentValidation"> | undefined,
): ((event: ToolArgumentValidationTelemetryEvent) => void) | undefined {
	if (usesForegroundModel) return agent.onToolArgumentValidation;
	if (!toolRecoveryLogger) return undefined;
	return (event) => {
		toolRecoveryLogger.recordToolArgumentValidation(event);
	};
}

export function recordIsolatedToolExecutionFailure(
	event: AgentEvent,
	model: Pick<Model<Api>, "provider" | "id">,
	toolRecoveryLogger: Pick<ToolRecoveryLogger, "recordToolExecutionFailure"> | undefined,
): void {
	if (event.type !== "tool_execution_end" || !event.isError || !toolRecoveryLogger) return;
	toolRecoveryLogger.recordToolExecutionFailure({
		provider: model.provider,
		model: model.id,
		tool: event.toolName,
		details: event.result?.details,
	});
}
