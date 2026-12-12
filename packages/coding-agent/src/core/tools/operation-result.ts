/** Projects operation results and propagates nested policy refusals to the invoking tool. */
import { readAgentToolPolicyDeniedError } from "../../kernel/types.ts";
import { boundedRedactedDiagnosticText } from "../security/secret-text.ts";

export function operationJsonResult(details: object) {
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}

/** A nested call's policy refusal belongs to the invoking tool. Only operational failures become diagnostics. */
export function operationFailureReason(error: unknown): string {
	if (readAgentToolPolicyDeniedError(error)) throw error;
	return boundedRedactedDiagnosticText(error instanceof Error ? error.message : String(error)) ?? "unavailable";
}

/**
 * A plain text tool result. A refusal is the operation's outcome, not a tool failure: its reason reaches the model
 * verbatim (errorKind `operation_outcome`).
 */
export function operationTextResult(text: string, refused = false) {
	return {
		content: [{ type: "text" as const, text }],
		details: undefined,
		...(refused ? { isError: true, errorKind: "operation_outcome" as const } : {}),
	};
}
