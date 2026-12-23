import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import {
	formatToolValidationEnrichment,
	ToolArgumentValidationError,
	validateToolArguments,
} from "../src/utils/validation.ts";

it("keeps validation enrichment lazy and memoizes it when read", () => {
	const enrichment = vi.fn(() => "schema guidance");
	const error = new ToolArgumentValidationError("invalid arguments", {
		toolName: "read",
		signature: "shape",
		enrichment,
	});
	expect(error.message).toBe("invalid arguments");
	expect(enrichment).not.toHaveBeenCalled();
	expect(error.enrichment).toBe("schema guidance");
	expect(error.enrichment).toBe("schema guidance");
	expect(enrichment).toHaveBeenCalledTimes(1);
});

it("prints only examples that the full tool schema accepts", () => {
	const parameters = Type.Object({ name: Type.String({ pattern: "^task-[0-9]+$" }) });
	const guidance = formatToolValidationEnrichment({ parameters });
	expect(guidance).toContain("Full tool schema");
	expect(guidance).not.toContain("Valid example:");
	expect(formatToolValidationEnrichment({ parameters: Type.Object({ id: Type.Integer({ minimum: 2 }) }) })).toContain(
		'Valid example:\n{"id":2}',
	);
});

it("consolidates scalar literal unions into a single error listing every allowed value", () => {
	const resultUnion = Type.Union([Type.Literal("passed"), Type.Literal("failed"), Type.Literal("not_run")]);
	const tool = {
		name: "submit_report",
		description: "Submit report",
		parameters: Type.Object({
			checks: Type.Array(
				Type.Object(
					{
						command: Type.String(),
						result: resultUnion,
					},
					{ additionalProperties: false },
				),
			),
		}),
	};

	const captureError = (args: Record<string, unknown>): string => {
		try {
			validateToolArguments(tool, { type: "toolCall", id: "c1", name: "submit_report", arguments: args });
			throw new Error("Expected validation failure");
		} catch (error) {
			expect(error).toBeInstanceOf(ToolArgumentValidationError);
			return (error as ToolArgumentValidationError).message;
		}
	};

	for (const badResult of ["skipped", 123, { nested: true }]) {
		const message = captureError({ checks: [{ command: "npm test", result: badResult }] });
		expect(message).toContain(
			'  - checks.0.result: must be one of "passed", "failed", "not_run"; Allowed values: "passed", "failed", "not_run"',
		);
		expect(message).not.toContain('must equal "passed"');
		expect(message).not.toContain('Allowed values: "passed";');
	}

	const multiMessage = captureError({
		checks: [
			{ command: "cmd1", result: "unknown" },
			{ command: "cmd2", result: "bogus" },
		],
	});
	expect(multiMessage).toContain('  - checks.0.result: must be one of "passed", "failed", "not_run"');
	expect(multiMessage).toContain('  - checks.1.result: must be one of "passed", "failed", "not_run"');
});

it("includes truncated schema description Note on constraint failures but not type-level failures", () => {
	const tool = {
		name: "bash",
		description: "Run bash",
		parameters: Type.Object({
			timeout: Type.Number({
				maximum: 3600,
				description: "Wall-clock timeout in seconds (not milliseconds), max 3600.",
			}),
		}),
	};

	const captureError = (args: Record<string, unknown>): string => {
		try {
			validateToolArguments(tool, { type: "toolCall", id: "c2", name: "bash", arguments: args });
			throw new Error("Expected validation failure");
		} catch (error) {
			return (error as ToolArgumentValidationError).message;
		}
	};

	const maxMsg = captureError({ timeout: 30_000 });
	expect(maxMsg).toContain("; Note: Wall-clock timeout in seconds (not milliseconds), max 3600.; Expected schema:");

	const typeMsg = captureError({ timeout: "30" });
	expect(typeMsg).not.toContain("; Note:");
});
