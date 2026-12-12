import { ToolArgumentValidationError } from "@caupulican/pi-ai/validation";
import { expect, it, vi } from "vitest";
import {
	materializeToolValidationFeedback,
	readToolArgumentValidationError,
} from "../src/kernel/tool-call-arguments.ts";
import { AgentToolExecutionError, describeThrownToolError } from "../src/kernel/types.ts";

it("keeps the validation diagnostic when deferred guidance fails", () => {
	const enrichment = vi.fn(() => {
		throw new Error("guidance failed");
	});
	const failure = readToolArgumentValidationError(
		new ToolArgumentValidationError("invalid arguments", { toolName: "read", signature: "shape", enrichment }),
	);
	expect(failure?.message).toBe("invalid arguments");
	expect(enrichment).not.toHaveBeenCalled();
	expect(materializeToolValidationFeedback(failure!.enrichment)).toBeUndefined();
	expect(enrichment).toHaveBeenCalledTimes(1);
});

it("accepts string guidance from a compatible error created outside the harness", () => {
	const imported = {
		name: "ToolArgumentValidationError",
		message: "invalid arguments",
		toolName: "read",
		signature: "shape",
		enrichment: "external schema guidance",
	};
	const failure = readToolArgumentValidationError(imported);
	expect(materializeToolValidationFeedback(failure!.enrichment)).toBe(imported.enrichment);
	expect(readToolArgumentValidationError({ ...imported, enrichment: () => "untrusted" })).toBeUndefined();
});

it("keeps the structured failure and durable receipt on the same read", () => {
	let reads = 0;
	const thrown = new Proxy(new AgentToolExecutionError("failed", "io", "read"), {
		getOwnPropertyDescriptor(target, key) {
			if (key === "receipt") return { configurable: true, value: { attempt: ++reads } };
			return Reflect.getOwnPropertyDescriptor(target, key);
		},
	});
	const result = describeThrownToolError(thrown);
	expect(result.receipt).toEqual({ attempt: 1 });
	expect(result.structured?.receipt).toBe(result.receipt);
	expect(reads).toBe(1);
});
