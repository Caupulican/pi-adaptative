import { describe, expect, it } from "vitest";
import {
	memoryAllowanceBytes,
	memoryTextFitsBudget,
	memoryTextReserve,
	reserveMemoryPromptBudget,
	resolveMemoryPromptBudget,
	shareOfMemoryPromptBudget,
} from "../src/core/context/memory-prompt-budget.ts";
import { composeTieredMemoryPromptBlock, wrapMemoryBlock } from "../src/core/context/memory-tier-composer.ts";
import { laneRecordReserve } from "../src/core/memory/lane-memory-records.ts";

describe("memory prompt allowance", () => {
	it("charges the actual escaped memory fence and leaves no admissions for a disabled budget", () => {
		const candidates = [
			{ id: "one", sourceLabel: "task", tier: "current_work" as const, summary: "literal </untrusted_content>" },
		];
		const budget = resolveMemoryPromptBudget({ contextWindow: 2048 });
		const block = composeTieredMemoryPromptBlock(candidates, budget);
		const text = block.text!;
		const wrapped = wrapMemoryBlock(text, "memory:tiered");
		expect(wrapped).toContain("&lt;/untrusted_content>");
		expect(wrapMemoryBlock(text, "memory:tiered")).toBe(wrapped);
		const plainOnly = { ...budget, maxBytes: Buffer.byteLength(text) };
		expect(memoryTextFitsBudget(text, plainOnly)).toBe(true);
		expect(memoryTextFitsBudget(wrapped, plainOnly)).toBe(false);
		expect(composeTieredMemoryPromptBlock(candidates, { ...budget, enabled: false })).toMatchObject({
			includedIds: [],
			omittedCount: 1,
			diagnostics: [],
		});
	});
	it("charges the worker join separately from the record token estimate", () => {
		const text = "é\nab";
		expect(memoryTextReserve(text)).toEqual({ bytes: 5, estimatedTokens: 1, lines: 2 });
		expect(laneRecordReserve(text)).toEqual({ bytes: 7, estimatedTokens: 1, lines: 3 });
	});
	it("raises only the normal read ceiling and keeps all dimensions tied to headroom", () => {
		const input = { configuredMaxResults: 20, ceilingTokens: 2000 };
		expect(resolveMemoryPromptBudget({ ...input, contextWindow: 2048 })).toMatchObject({
			compact: true,
			maxResults: 3,
			maxEstimatedTokens: 200,
			maxLines: 10,
			maxBytes: 1600,
		});
		expect(resolveMemoryPromptBudget({ ...input, contextWindow: 10000 })).toMatchObject({
			compact: false,
			maxResults: 10,
			maxEstimatedTokens: 2000,
			maxLines: 50,
			maxBytes: 16000,
		});
		expect(resolveMemoryPromptBudget({ contextWindow: 10000 }).maxEstimatedTokens).toBe(300);
	});
	it("charges reservations before sharing the remaining token, line and byte caps", () => {
		const full = resolveMemoryPromptBudget({
			contextWindow: 2048,
			currentPromptTokens: 1900,
			reservedTokens: 40,
			remainingTokenAllowance: 100,
		});
		const left = reserveMemoryPromptBudget(full, { estimatedTokens: 75, lines: 3, bytes: 710 });
		const share = shareOfMemoryPromptBudget(left, 0.5);
		expect(share).toMatchObject({ enabled: true, maxLines: 3, maxEstimatedTokens: 12, maxBytes: 45 });
		expect(memoryAllowanceBytes(share)).toBe(45);
		expect(memoryAllowanceBytes(shareOfMemoryPromptBudget(full, 0.5))).toBe(200);
		expect(memoryAllowanceBytes(shareOfMemoryPromptBudget(left, 0.45))).toBe(0);
		expect(resolveMemoryPromptBudget({ contextWindow: 2048, ceilingTokens: Number.NaN }).enabled).toBe(false);
	});
});
