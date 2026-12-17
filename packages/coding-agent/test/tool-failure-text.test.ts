import { beforeEach, expect, it } from "vitest";
import { interfaceLanguage, setInterfaceLanguage } from "../src/core/language/interface-text.ts";
import type { ToolFailureDirectiveDetails, ToolFailureMemoryDetails } from "../src/kernel/tool-failure-memory.ts";
import { stampToolInvocation } from "../src/kernel/tool-invocation-receipt.ts";
import { harnessRecordText, toolFailureText } from "../src/modes/interactive/components/tool-failure-text.ts";

beforeEach(async () => {
	const previous = interfaceLanguage();
	await setInterfaceLanguage("en");
	return () => setInterfaceLanguage(previous);
});

const invocation = { version: 1, requestId: "request-1", postprocessingFailures: [] } as const;
const failure = {
	piToolFailureMemory: {
		version: 1,
		tool: "execute",
		operation: "batch",
		occurrence: 1,
		failureKey: "execute:batch",
		state: "failed",
		phase: "execution",
		failureCode: "codemode_limit",
		diagnostic: "10/11 calls succeeded.\nOther effects are unknown.",
		correction: "Inspect the results\n before retrying.",
	},
} satisfies ToolFailureMemoryDetails;

it("keeps an uncertain timeout distinct from a refusal and preserves partial effects and recovery advice", async () => {
	const details = stampToolInvocation(failure, { ...invocation, execution: "unknown", timeoutMs: 250000 });
	const reason =
		"codemode limit · 10/11 calls succeeded. Other effects are unknown. · Inspect the results before retrying.";
	expect(toolFailureText(details)).toBe(`Outcome unknown: ${reason}`);
	await setInterfaceLanguage("pt-BR");
	expect(toolFailureText(details)).toBe(`Resultado desconhecido: ${reason}`);
});

it("describes the current invocation even when a rejected replay retains a previous failure", () => {
	const replay = { ...failure, piToolFailureReplay: { version: 1, envelopeOnlyChange: false } };
	expect(toolFailureText(stampToolInvocation(replay, { ...invocation, execution: "not_started" }))).toMatch(
		/^Not run: codemode limit /,
	);
});

it("keeps preflight, execution errors, background work and postprocessing errors distinct", async () => {
	const details = {
		piToolFailureDirective: {
			version: 1,
			state: "rejected",
			phase: "validation",
			failureCode: "invalid_arguments",
			nextAction: "Supply the path.",
		},
	} satisfies ToolFailureDirectiveDetails;
	const rejected = stampToolInvocation(details, { ...invocation, execution: "not_started" });
	expect(toolFailureText(rejected)).toBe("Not run: invalid arguments · Supply the path.");
	for (const [state, outcome] of [
		[{ execution: "unknown" }, "Outcome unknown"],
		[{ execution: "running" }, "In progress"],
		[{ execution: "completed", operationStatus: "error" }, "Failed"],
		[
			{ execution: "completed", operationStatus: "success", postprocessingFailures: ["after_hook"] },
			"Operation succeeded, error reported",
		],
	] as const) {
		expect(toolFailureText(stampToolInvocation(details, { ...invocation, ...state }))).toBe(
			`${outcome}: invalid arguments · Supply the path.`,
		);
	}
	await setInterfaceLanguage("pt-BR");
	expect(toolFailureText(rejected)).toBe("Não executado: invalid arguments · Supply the path.");
});

it("never infers execution from missing or malformed receipts or from model-facing text", () => {
	expect(toolFailureText(failure)).toMatch(/^Execution unconfirmed: /);
	expect(toolFailureText({ ...failure, piToolInvocation: { execution: "not_started" } })).toMatch(
		/^Execution unconfirmed: /,
	);
	expect(
		harnessRecordText('[harness] {"failure_code":"invalid_arguments","state":"rejected","repair":"Add a path."}'),
	).toBe("Execution unconfirmed: invalid arguments · Add a path.");
	expect(toolFailureText({ piToolFailureMemory: {} })).toBeUndefined();
	expect(harnessRecordText("[harness] {invalid}")).toBeUndefined();
	expect(harnessRecordText('output [harness] {"failure_code":"bad"}')).toBeUndefined();
});
