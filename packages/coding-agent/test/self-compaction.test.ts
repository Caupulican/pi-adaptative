import "./setup-tool-catalog.ts";
import { type AssistantMessage, createEmptyUsage } from "@caupulican/pi-ai";
import { describe, expect, it } from "vitest";
import { CODEMODE_EXECUTE_TOOL_NAME } from "../src/core/codemode/receipt.ts";
import {
	batchSelfCompactionNote,
	DEFAULT_SELF_COMPACTION_SETTINGS,
	isCodeModeSelfCompactionCall,
	isCodeModeSelfCompactionHandoffCall,
	parseCodeModeSelfCompaction,
	resolveSelfCompactionSettings,
	resolveSelfCompactionThresholds,
	selfCompactionGuidance,
	selfCompactionLevel,
} from "../src/core/compaction/self-compaction.ts";

function assistantWithCalls(
	calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
): AssistantMessage {
	return {
		role: "assistant",
		content: calls.map((call) => ({ type: "toolCall", ...call })),
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5",
		usage: createEmptyUsage(),
		stopReason: "toolUse",
		timestamp: 1,
	};
}

describe("self-compaction thresholds and guidance", () => {
	it("anchors notice and warning to hardTokens without double-discounting earlyTokens", () => {
		const contextWindow = 272_000;
		const hardTokens = contextWindow - 16_384; // 255,616
		const earlyTokens = Math.floor(contextWindow * 0.6); // 163,200

		const thresholds = resolveSelfCompactionThresholds(
			contextWindow,
			hardTokens,
			earlyTokens,
			DEFAULT_SELF_COMPACTION_SETTINGS,
		);

		expect(thresholds).toEqual({
			contextWindow: 272_000,
			hardTokens: 255_616,
			earlyTokens: 163_200,
			noticeTokens: Math.floor(255_616 * 0.7),
			warningTokens: Math.floor(255_616 * 0.85),
			forcedTokens: Math.floor(255_616 * 0.95),
		});
		expect(thresholds!.noticeTokens).toBe(178_931);
		expect(thresholds!.warningTokens).toBe(217_273);
		expect(thresholds!.forcedTokens).toBe(242_835);
	});

	it("preserves explicit overrides and enforces noticeTokens <= warningTokens <= forcedTokens", () => {
		const settings = resolveSelfCompactionSettings({
			notice: 0.9,
			warning: 0.95,
			forced: 0.8,
		});
		expect(settings.error).toBeUndefined();
		const thresholds = resolveSelfCompactionThresholds(200_000, 180_000, 120_000, settings);
		expect(thresholds).toEqual({
			contextWindow: 200_000,
			hardTokens: 180_000,
			earlyTokens: 120_000,
			noticeTokens: 162_000,
			warningTokens: 171_000,
			forcedTokens: 171_000,
		});
	});

	it("omits earlyTokens when absent or not below hardTokens and renders coherent guidance", () => {
		const withoutEarly = resolveSelfCompactionThresholds(100_000, 90_000, 95_000, DEFAULT_SELF_COMPACTION_SETTINGS);
		expect(withoutEarly).toEqual({
			contextWindow: 100_000,
			hardTokens: 90_000,
			earlyTokens: null,
			noticeTokens: 63_000,
			warningTokens: 76_500,
			forcedTokens: 85_500,
		});
		expect(selfCompactionLevel(62_999, withoutEarly)).toBe("idle");
		expect(selfCompactionLevel(63_000, withoutEarly)).toBe("notice");
		const lower = resolveSelfCompactionThresholds(100_000, 90_000, undefined, {
			...DEFAULT_SELF_COMPACTION_SETTINGS,
			notice: 0.6999999999999998,
		});
		expect(selfCompactionLevel(62_999, lower)).toBe("notice");
		const notice = selfCompactionGuidance("notice", withoutEarly!);
		expect(notice).toContain("notice 63,000, warning 76,500, forced 85,500 tokens of a 100,000-token window");
		expect(notice).toContain("the host compacts on its own at 90,000");

		const withEarly = resolveSelfCompactionThresholds(272_000, 255_616, 163_200, DEFAULT_SELF_COMPACTION_SETTINGS)!;
		const warning = selfCompactionGuidance("warning", withEarly);
		expect(warning).toContain("notice 178,931, warning 217,273, forced 242,835 tokens of a 272,000-token window");
		expect(warning).toContain(
			"the host may compact on its own from 163,200 when that is cheaper and always at 255,616",
		);
	});
});

describe("parseCodeModeSelfCompaction", () => {
	it("accepts single-statement status and literal handoff calls", () => {
		expect(parseCodeModeSelfCompaction(CODEMODE_EXECUTE_TOOL_NAME, { code: "await tools.self_compact()" })).toEqual({
			kind: "status",
		});
		expect(parseCodeModeSelfCompaction(CODEMODE_EXECUTE_TOOL_NAME, { code: "await tools.self_compact({})" })).toEqual(
			{
				kind: "status",
			},
		);
		expect(
			parseCodeModeSelfCompaction(CODEMODE_EXECUTE_TOOL_NAME, {
				code: 'return await tools.self_compact({ note_to_self: "Goal: ship" });',
			}),
		).toEqual({ kind: "handoff", note: "Goal: ship" });
		expect(
			parseCodeModeSelfCompaction(CODEMODE_EXECUTE_TOOL_NAME, {
				code: 'await tools.call("self_compact", { note_to_self: `Line 1\nNEXT ACTION: run` });',
			}),
		).toEqual({ kind: "handoff", note: "Line 1\nNEXT ACTION: run" });
	});

	it("accepts a preceding static const note binding followed by self_compact", () => {
		const code =
			'const note = "Goal: fix bug\\nNEXT ACTION: edit file";\nawait tools.self_compact({ note_to_self: note });';
		expect(parseCodeModeSelfCompaction(CODEMODE_EXECUTE_TOOL_NAME, { code })).toEqual({
			kind: "handoff",
			note: "Goal: fix bug\nNEXT ACTION: edit file",
		});
		expect(isCodeModeSelfCompactionCall(CODEMODE_EXECUTE_TOOL_NAME, { code })).toBe(true);
		expect(isCodeModeSelfCompactionHandoffCall(CODEMODE_EXECUTE_TOOL_NAME, { code })).toBe(true);

		const shorthand =
			'const note_to_self = String.raw`Path C:\\repo`;\nreturn await tools.call("self_compact", { note_to_self });';
		expect(parseCodeModeSelfCompaction(CODEMODE_EXECUTE_TOOL_NAME, { code: shorthand })).toEqual({
			kind: "handoff",
			note: "Path C:\\repo",
		});

		const msg = assistantWithCalls([{ id: "exec-1", name: CODEMODE_EXECUTE_TOOL_NAME, arguments: { code } }]);
		expect(batchSelfCompactionNote(msg)).toBe("Goal: fix bug\nNEXT ACTION: edit file");
	});

	it("rejects dynamic bindings, mutable bindings, extra statements, and sibling tool calls", () => {
		const rejected = [
			'let note = "Goal"; await tools.self_compact({ note_to_self: note });',
			'var note = "Goal"; await tools.self_compact({ note_to_self: note });',
			'const note = "a" + "b"; await tools.self_compact({ note_to_self: note });',
			"const note = `a \x24{x}`; await tools.self_compact({ note_to_self: note });",
			"const note = buildNote(); await tools.self_compact({ note_to_self: note });",
			'const note = "Goal"; await tools.self_compact();',
			'const note = "Goal"; await tools.self_compact({ note_to_self: other });',
			'const note = "Goal"; await tools.read({ path: "a.ts" }); await tools.self_compact({ note_to_self: note });',
			'const note = "Goal"; console.log(note); await tools.self_compact({ note_to_self: note });',
			'const a = await tools.read({ path: "a.ts" }); await tools.self_compact({ note_to_self: "Goal" });',
			'const note = "Goal", extra = "x"; await tools.self_compact({ note_to_self: note });',
		];
		for (const code of rejected) {
			expect(parseCodeModeSelfCompaction(CODEMODE_EXECUTE_TOOL_NAME, { code })).toEqual({ kind: "none" });
			expect(isCodeModeSelfCompactionCall(CODEMODE_EXECUTE_TOOL_NAME, { code })).toBe(false);
			expect(isCodeModeSelfCompactionHandoffCall(CODEMODE_EXECUTE_TOOL_NAME, { code })).toBe(false);
		}
		expect(parseCodeModeSelfCompaction("other_tool", { code: "await tools.self_compact()" })).toEqual({
			kind: "none",
		});
	});
});
