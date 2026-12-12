import fc from "fast-check";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { Tool, ToolCall } from "../src/types.ts";
import { parseJsonWithRepair, parseStreamingJsonState, repairJson } from "../src/utils/json-parse.ts";
import { replayToolRepairCorpus } from "../src/utils/tool-repair/replay.ts";
import { selectUnionBranch, ToolArgumentValidationError, validateToolArguments } from "../src/utils/validation.ts";

const NUM_RUNS = 120;

const CONTROL_CHARS = Array.from({ length: 0x20 }, (_, code) => String.fromCharCode(code));
const INVALID_ESCAPES = ["\\q", "\\z", "\\x", "\\a", "\\1", "\\u12", "\\uGGGG"];

const corruptedSegmentArb = fc.oneof(
	fc.string({ minLength: 0, maxLength: 16 }).map((s) => s.replace(/["\\\x00-\x1f]/g, "a")),
	fc.constantFrom(...CONTROL_CHARS),
	fc.constantFrom(...INVALID_ESCAPES),
);

const corruptedStringBodyArb = fc.array(corruptedSegmentArb, { minLength: 1, maxLength: 12 }).map((parts) => {
	// Never end with an unescaped backslash, which would escape the closing quote of the literal.
	const joined = parts.join("");
	return joined.endsWith("\\") ? `${joined}x` : joined;
});

const unionSchema = Type.Union([
	Type.Object(
		{
			kind: Type.Literal("alpha"),
			count: Type.Integer({ minimum: 1 }),
			flag: Type.Boolean(),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("beta"),
			label: Type.String({ minLength: 1 }),
			tags: Type.Array(Type.String()),
		},
		{ additionalProperties: false },
	),
]);

const unionTool: Tool<typeof unionSchema> = {
	name: "union_probe",
	description: "Discriminated union probe tool",
	parameters: unionSchema,
};

describe("JSON repair and tool-argument validation properties", () => {
	it("treats valid JSON.stringify output as an exact fixed point of repairJson and parseJsonWithRepair", () => {
		fc.assert(
			fc.property(fc.jsonValue(), (value) => {
				const serialized = JSON.stringify(value);
				expect(repairJson(serialized)).toBe(serialized);
				expect(parseJsonWithRepair(serialized)).toEqual(JSON.parse(serialized));
			}),
			{ numRuns: NUM_RUNS },
		);
	});

	it("makes repairJson strictly idempotent on arbitrary strings", () => {
		fc.assert(
			fc.property(fc.string({ maxLength: 160 }), (raw) => {
				const once = repairJson(raw);
				const twice = repairJson(once);
				expect(twice).toBe(once);
			}),
			{ numRuns: NUM_RUNS },
		);
	});

	it("recovers JSON string literals corrupted with raw control chars and invalid backslash escapes", () => {
		fc.assert(
			fc.property(corruptedStringBodyArb, corruptedStringBodyArb, (bodyA, bodyB) => {
				const malformed = `{"a":"${bodyA}","nested":["${bodyB}"]}`;
				const parsed = parseJsonWithRepair<{ a: string; nested: string[] }>(malformed);
				expect(typeof parsed.a).toBe("string");
				expect(Array.isArray(parsed.nested)).toBe(true);
				expect(typeof parsed.nested[0]).toBe("string");
				expect(parseJsonWithRepair(repairJson(malformed))).toEqual(parsed);
			}),
			{ numRuns: NUM_RUNS },
		);
	});

	it("keeps parseStreamingJsonState total without throwing on arbitrary partial inputs", () => {
		fc.assert(
			fc.property(fc.oneof(fc.constant(undefined), fc.string({ maxLength: 160 })), (partial) => {
				const state = parseStreamingJsonState(partial);
				expect(typeof state.complete).toBe("boolean");
				expect(state.value).not.toBeUndefined();
			}),
			{ numRuns: NUM_RUNS },
		);
	});

	it("selects discriminated union branches cleanly and never mutates caller arguments", () => {
		const payloadArb = fc.record({
			kind: fc.oneof(fc.constant("alpha"), fc.constant("beta"), fc.constant("gamma")),
			count: fc.oneof(fc.integer({ min: -5, max: 20 }), fc.constant("invalid-int"), fc.constant(undefined)),
			flag: fc.oneof(fc.boolean(), fc.constant("not-bool"), fc.constant(undefined)),
			label: fc.oneof(fc.string({ maxLength: 12 }), fc.integer(), fc.constant(undefined)),
			tags: fc.oneof(fc.array(fc.string({ maxLength: 6 }), { maxLength: 4 }), fc.constant(undefined)),
			extra: fc.option(fc.string({ maxLength: 8 }), { nil: undefined }),
		});

		fc.assert(
			fc.property(payloadArb, fc.boolean(), (rawPayload, repairEnabled) => {
				const args: Record<string, unknown> = {};
				for (const [key, val] of Object.entries(rawPayload)) {
					if (val !== undefined) args[key] = val;
				}
				const snapshot = structuredClone(args);

				const branch = selectUnionBranch(unionSchema, args);
				if (args.kind === "alpha" || args.kind === "beta") {
					expect(branch).toBeDefined();
					const props = branch?.properties as Record<string, { const?: unknown }> | undefined;
					expect(props?.kind?.const).toBe(args.kind);
				} else {
					expect(branch).toBeUndefined();
				}

				const toolCall: ToolCall = {
					type: "toolCall",
					id: "call_1",
					name: unionTool.name,
					arguments: args,
				};

				try {
					const validated = validateToolArguments(unionTool, toolCall, { repairEnabled });
					expect(typeof validated).toBe("object");
					expect(validated).not.toBeNull();
				} catch (error) {
					expect(error).toBeInstanceOf(ToolArgumentValidationError);
					const message = (error as ToolArgumentValidationError).message;
					if (args.kind === "alpha") {
						if (!("label" in args)) expect(message).not.toContain("  - label:");
						if (!("tags" in args)) expect(message).not.toContain("  - tags:");
					} else if (args.kind === "beta") {
						if (!("count" in args)) expect(message).not.toContain("  - count:");
						if (!("flag" in args)) expect(message).not.toContain("  - flag:");
					}
				}

				expect(args).toEqual(snapshot);
			}),
			{ numRuns: NUM_RUNS },
		);
	});
});

it("repairs a unique normalized enum including the empty string and refuses ambiguity", () => {
	const call: ToolCall = { type: "toolCall", id: "case", name: "choose", arguments: { choice: "  " } };
	const tool = {
		name: "choose",
		description: "choose",
		parameters: Type.Object({ choice: Type.Union([Type.Literal(""), Type.Literal("ok")]) }),
	};
	expect(validateToolArguments(tool, call)).toEqual({ choice: "" });
	const ambiguous = {
		...tool,
		parameters: Type.Object({ choice: Type.Union([Type.Literal("ok"), Type.Literal("OK")]) }),
	};
	expect(() => validateToolArguments(ambiguous, { ...call, arguments: { choice: " Ok " } })).toThrow(
		ToolArgumentValidationError,
	);
});

it("uses the same array depth for replay parameters and samples, including missing siblings", () => {
	const [replay] = replayToolRepairCorpus([
		{
			kind: "tool_validation",
			tool: "list",
			shape: [
				{ path: "items.0.count", expectedType: "number", receivedType: "string" },
				{ path: "items.0.label", expectedType: "string", receivedType: "missing" },
			],
		},
	]);
	expect(replay.fixture.parameters).toMatchObject({
		properties: {
			items: {
				type: "array",
				items: {
					type: "object",
					required: ["count", "label"],
					properties: { count: { type: "number" }, label: { type: "string" } },
				},
			},
		},
	});
	expect(replay.fixture.arguments).toEqual({ items: [{ count: "not-a-number" }] });
	expect(replay.classifiedModes).toContain("numberFromString");
	expect(replay.outcome).toBe("would-bounce");
});
