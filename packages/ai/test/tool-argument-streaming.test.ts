import { Type } from "typebox";
import { expect, it } from "vitest";
import type { ToolCall } from "../src/types.ts";
import { parseStreamingJson, settleToolArguments, stageToolArguments } from "../src/utils/json-parse.ts";
import { parseTextToolCalls } from "../src/utils/tool-repair/text-protocol.ts";
import { validateToolArguments } from "../src/utils/validation.ts";

it("keeps tool previews current across escapes and restores plain argument data at completion", () => {
	const call: ToolCall = { type: "toolCall", id: "write", name: "write", arguments: {} };
	let raw = "";
	const append = (delta: string) => {
		raw += delta;
		stageToolArguments(call, raw, delta);
		expect(call.arguments).toEqual(parseStreamingJson(raw));
	};

	append(`{"path":"demo","content":"${"x".repeat(4096)}`);
	const first = call.arguments;
	first.content = "extension edit";
	append(" suffix  ");
	append(String.raw`\nthat\"works`);
	append("\\uD8");
	append("3D\\uDE00");
	append('","mode":"append"}');
	expect(first.content).toBe("extension edit");

	call.arguments = parseStreamingJson(raw);
	settleToolArguments(call);
	expect(Object.getOwnPropertyDescriptor(call, "arguments")).toMatchObject({
		writable: true,
		enumerable: true,
		value: JSON.parse(raw),
	});
});

it("keeps one ordered call sequence across text-tool dialects and repairs nested array values", () => {
	const tool = {
		name: "plot",
		description: "Plot rows",
		parameters: Type.Object({ rows: Type.Array(Type.Object({ ids: Type.Array(Type.Integer()) })) }),
	};
	const text = [
		'<pi:call name="plot">{"rows":[{"ids":["1","2"]}]}</pi:call>',
		'<tool_call>{"name":"plot","arguments":{"rows":[]}}</tool_call>',
		'<function name="other"><param name="value">a &amp; b</param></function>',
	].join("\n");
	const { calls } = parseTextToolCalls(text, [tool], { callIdPrefix: "row", callIndexOffset: 2 });
	expect(calls.map((call) => call.id)).toEqual(["row-3", "row-4", "row-5"]);
	expect(calls.every((call) => call.source === "text-protocol")).toBe(true);
	expect(validateToolArguments(tool, calls[0]!)).toEqual({ rows: [{ ids: [1, 2] }] });
	expect(calls[1]!.arguments).toEqual({ rows: [] });
	expect(calls[2]!.arguments).toEqual({ value: "a & b" });
	expect(calls[2]!.errorMessage).toContain("Unknown tool");
});
