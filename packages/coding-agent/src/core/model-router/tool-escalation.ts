import type { Api, Model } from "@caupulican/pi-ai";
import type { ModelTier } from "../../kernel/autonomy-contracts.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { ModelToolProbeVerdict } from "../models/adaptation-store.ts";
import { HF_TRANSFORMERS_PROVIDER } from "../models/local-registration.ts";
import { isLocalExecutionModel } from "../models/model-endpoint.ts";
import { isPiManagedPrismLlamaCppModel } from "../models/prism-llamacpp-lifecycle.ts";

/** The capability gate includes the host-managed Transformers and Prism runtimes. */
export function isLocalOrManagedRouterModel(model: Model<Api>): boolean {
	return (
		isLocalExecutionModel(model) ||
		model.provider === HF_TRANSFORMERS_PROVIDER ||
		isPiManagedPrismLlamaCppModel(model)
	);
}

/** The local/managed tool-path gate is independent of opt-in fitness and never reads cloud probe verdicts. */
export function hasKnownNoToolPath(
	model: Model<Api>,
	verdict: (model: Model<Api>) => ModelToolProbeVerdict | undefined,
): boolean {
	return isLocalOrManagedRouterModel(model) && verdict(model) === "none";
}

import { classifyToolEffect, isProvablyObservationalToolCall } from "../../kernel/boundary-ports.ts";

export { classifyToolEffect, isProvablyObservationalToolCall };

export function shouldEscalateModelRouterTool(options: {
	tier: ModelTier;
	toolName: string;
	args?: unknown;
	/** The tool's own `readOnly` declaration, when it made one. */
	readOnly?: boolean;
}): boolean {
	if (options.tier !== "cheap") return false;
	const escalate = isMutatingToolCall(options.toolName, options.args, options.readOnly);
	if (escalate) {
		harnessLog.debug("router", "a cheap-tier tool call escalates to a stronger model", () => ({
			tool: options.toolName,
		}));
	}
	return escalate;
}

/** Common escalation and work boundary. */
export function isMutatingToolCall(toolName: string, args?: unknown, declaredReadOnly?: boolean): boolean {
	return classifyToolEffect(toolName, args, declaredReadOnly) === "mutating";
}
