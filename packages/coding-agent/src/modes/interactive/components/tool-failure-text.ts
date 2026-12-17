import { interfaceText } from "../../../core/language/interface-text.ts";
import { isRecordObject } from "../../../core/util/value-guards.ts";
import { readToolFailureTelemetry } from "../../../kernel/tool-failure-memory.ts";
import { retainedToolInvocation } from "../../../kernel/tool-invocation-receipt.ts";

const flat = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim().length > 0 ? value.replace(/\s+/g, " ").trim() : undefined;

/** Operation facts are independent of wrapper status, including a failure after a successful call. */
export function toolReceiptOutcome(details: unknown) {
	const receipt = retainedToolInvocation(details);
	return receipt?.execution === "completed" ? receipt.operationStatus : (receipt?.execution ?? "unclassified");
}

function sentence(failureCode: string, diagnostic: unknown, next: unknown, details?: unknown): string {
	const words = interfaceText().conversation;
	const outcome = toolReceiptOutcome(details);
	const heading = `${words.toolFailureOutcome[outcome]}: ${failureCode.replace(/_/g, " ")}`;
	return [heading, flat(diagnostic), flat(next)].filter(Boolean).join(" · ");
}

/**
 * A failure record describes what to repair. Only the engine's receipt tells the history whether this call ran.
 * A refused replay, for example, retains the earlier call's failure.
 */
export function toolFailureText(details: unknown): string | undefined {
	const failure = readToolFailureTelemetry(details);
	if (!failure) return undefined;
	return sentence(failure.failureCode, failure.diagnostic, failure.nextAction, details);
}

/** The same sentence from a bare `[harness] {json}` result text, for a result that carries no structured fields. */
export function harnessRecordText(text: string): string | undefined {
	const match = /^\s*\[harness\]\s*(\{[\s\S]*\})\s*$/.exec(text);
	if (!match) return undefined;
	let record: unknown;
	try {
		record = JSON.parse(match[1]);
	} catch {
		return undefined;
	}
	if (!isRecordObject(record) || typeof record.failure_code !== "string") return undefined;
	return sentence(record.failure_code, record.diagnostic, record.next_action ?? record.repair);
}
