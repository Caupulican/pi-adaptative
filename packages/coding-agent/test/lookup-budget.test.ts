import { expect, it } from "vitest";
import { createLookupToolDefinition } from "../src/core/tools/lookup.ts";
import { type ReadToolDetails, readSchema } from "../src/core/tools/schemas/read.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";
import type { AgentTool } from "../src/kernel/index.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "../src/kernel/utils/truncate.ts";

async function lookupReads(files: Record<string, { text: string; details?: ReadToolDetails }>) {
	const read: AgentTool<typeof readSchema, ReadToolDetails> = {
		name: "read",
		label: "read",
		description: "read",
		parameters: readSchema,
		execute: async (_id, { path }) => {
			const { text, details = {} } = files[path]!;
			return { content: [{ type: "text", text }], details };
		},
	};
	const lookup = wrapToolDefinition(
		createLookupToolDefinition({
			resolveTool: () => read,
			admit: async () => ({
				kind: "admitted",
				start() {},
				abandon() {},
				consume() {},
				finish: async (result, isError) => ({ ...result, isError }),
			}),
		}),
	);
	const result = await lookup.execute("batch", { requests: Object.keys(files).map((path) => ({ read: { path } })) });
	const body = result.content[0];
	if (body?.type !== "text" || !result.details) throw new Error("Expected lookup text and sections");
	return { text: body.text, sections: result.details.sections };
}

it("fits a large first section by reclaiming unused bytes after removing a completed range footer", async () => {
	const large = "é".repeat((DEFAULT_MAX_BYTES - 2) / 2);
	const small = "ok\n\n[8 more lines in file. Use offset=3 to continue.]";
	const { text, sections } = await lookupReads({
		large: { text: large, details: { nextOffset: 2 } },
		small: { text: small, details: { completeRangeFooter: { start: 2, end: small.length } } },
	});
	expect(text).toBe(`[1] read large\n${large}\n\n[2] read small\nok`);
	expect(sections).toMatchObject([
		{ truncated: false, producer: { clipped: true }, continuation: "read it again with offset=2" },
		{ truncated: false },
	]);
});

it("shares leftover bytes evenly between long UTF-8 sections and resumes at the first omitted line", async () => {
	// Each line occupies 1 KiB including its separator. The short section takes the two missing final separators.
	const line = "界".repeat(341);
	const source = Array(40).fill(line).join("\n");
	const { text, sections } = await lookupReads({
		first: { text: source, details: { sourceLines: { first: 10, count: 40 } } },
		small: { text: "ok" },
		last: { text: source, details: { sourceLines: { first: 100, count: 40 } } },
	});
	const shown = DEFAULT_MAX_BYTES / (2 * 1024);
	const retained = Array(shown).fill(line).join("\n");
	expect(text).toContain(`[1] read first\n${retained}\n[cut:`);
	expect(text).toContain(`[2] read small\nok\n\n[3] read last\n${retained}\n[cut:`);
	expect(sections).toMatchObject([
		{ truncated: true, continuation: `read it again with offset=${10 + shown}` },
		{ truncated: false },
		{ truncated: true, continuation: `read it again with offset=${100 + shown}` },
	]);
});

it("lets other reads use bytes beyond a section's line limit without losing the cut", async () => {
	const tail = "z".repeat(30_000);
	const { text, sections } = await lookupReads({
		lines: { text: "x\n".repeat(DEFAULT_MAX_LINES) + tail },
		other: { text: "y".repeat(30_000) },
	});
	expect(text).not.toContain(tail);
	expect(text.endsWith("y".repeat(30_000))).toBe(true);
	expect(sections.map((section) => section.truncated)).toEqual([true, false]);
});
