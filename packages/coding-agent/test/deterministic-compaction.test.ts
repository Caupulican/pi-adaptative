import type { Model } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { CompactionRouteMemory } from "../src/core/compaction/compaction-route-memory.ts";
import { prepareBranchEntries } from "../src/kernel/compaction/branch-summarization.ts";
import {
	type CompactionPreparation,
	compact,
	createDeterministicCompaction,
	DEFAULT_COMPACTION_SETTINGS,
} from "../src/kernel/compaction/compaction.ts";
import { type CompactionFacts, getMessageFromEntryForCompaction } from "../src/kernel/compaction/extraction.ts";
import { type CompactionLoopDeps, runCompactionLoop } from "../src/kernel/compaction/loop.ts";
import { COMPACTION_WORKED_EXAMPLE_SENTINEL, createFileOps } from "../src/kernel/compaction/utils.ts";
import { deterministicallyFillSummaryGaps, verifySummary } from "../src/kernel/compaction/verification.ts";
import type { SessionEntry } from "../src/kernel/session/session-entries.ts";
import { createEmptyUsage } from "../src/kernel/usage.ts";

it("keeps previous compactions in branch summaries and tool results in compaction input", () => {
	const shared = { timestamp: "2026-09-15T00:00:00Z", parentId: null };
	const entries: SessionEntry[] = [
		{ ...shared, id: "prior", type: "compaction", summary: "Prior work", firstKeptEntryId: "b", tokensBefore: 5 },
		{ ...shared, id: "b", type: "branch_summary", summary: "Side work", fromId: "branch" },
		{ ...shared, id: "note", type: "custom_message", customType: "note", content: "Next", display: false },
		{
			...shared,
			id: "result",
			type: "message",
			message: {
				role: "toolResult",
				toolName: "read",
				toolCallId: "call",
				content: [],
				isError: false,
				timestamp: 1,
			},
		},
	];
	expect(prepareBranchEntries(entries).messages.map((message) => message.role)).toEqual([
		"compactionSummary",
		"branchSummary",
		"custom",
	]);
	expect(entries.map(getMessageFromEntryForCompaction).map((message) => message?.role)).toEqual([
		undefined,
		"branchSummary",
		"custom",
		"toolResult",
	]);
});

const model: Model<"openai-completions"> = {
	id: "compaction-fallback",
	name: "Offline fixture",
	api: "openai-completions",
	provider: "fixture",
	baseUrl: "https://unused.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 32000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
function preparation(facts?: CompactionFacts): CompactionPreparation {
	return {
		firstKeptEntryId: "kept",
		tokensBefore: 10000,
		messagesToSummarize: [],
		turnPrefixMessages: [],
		isSplitTurn: false,
		fileOps: createFileOps(),
		settings: DEFAULT_COMPACTION_SETTINGS,
		coveredThroughEntryId: "covered",
		summarizedGapEntryIds: ["gap"],
		...(facts ? { facts } : {}),
	};
}
function facts(): CompactionFacts {
	return {
		files: [
			{ path: "src/limits.ts", kind: "read", note: "Configuration source" },
			{ path: "src/parser.ts", kind: "modified", note: "Parser correction" },
		],
		workingSet: [{ path: "src/limits.ts", kind: "read", note: "Current investigation" }],
		actions: ["Read the configured retry limit"],
		errorFacts: [{ operation: "Read config", error: "ENOENT archived-config" }],
		prohibitions: ["Never publish changes."],
		cancelledText: "RETIREDSCOPEQUUX9281",
		activeTaskSource: "Report the retry ceiling and retain boundary details.",
		delegatedWorkerFacts: [
			{ trust: "UNTRUSTED", task: "Inspect the parser", summary: "Worker claims the parser is corrected." },
		],
	};
}

it("scores only exact paths in the last section and repairs all headings without duplicate paths", () => {
	const paths = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"];
	const demand: CompactionFacts = {
		files: [
			...paths.map((path) => ({ path, kind: "read" as const, note: "" })),
			{ path: "f.ts", kind: "created", note: "" },
		],
		workingSet: [{ path: "a.ts", kind: "read", note: "" }],
		actions: [],
		errorFacts: [],
		prohibitions: [],
		cancelledText: "",
		activeTaskSource: "",
	};
	const summary = `## Files\n- f.ts\n### Mandatory Rules\n${COMPACTION_WORKED_EXAMPLE_SENTINEL}\n## Files\n- a.ts b.ts c.ts d.ts e.ts.bak\n## Working Set\n- src/a.ts`;
	expect(verifySummary(summary, demand).failures).toMatchObject([
		{
			check: "files-modified-recall",
			detail: "Modified/created file recall 0.00 (0/1 exact paths); missing: f.ts",
			threshold: 1,
		},
		{ check: "working-set-recall", detail: "Working-set recall 0.00 (0/1 exact paths); missing: a.ts", threshold: 1 },
	]);
	expect(verifySummary(summary.replace(" d.ts", ""), demand).failures.at(-1)).toMatchObject({
		check: "files-read-recall",
		threshold: 0.8,
		matched: 3,
		demanded: 5,
		detail: "Read file recall 0.60 (3/5 exact paths) below 0.8; missing: d.ts, e.ts",
	});
	const filled = deterministicallyFillSummaryGaps(summary, demand);
	expect(filled.verification.ok).toBe(true);
	expect(filled.summary).toContain("- a.ts — read");
	expect(filled.summary).toContain("- e.ts\n");
	expect(filled.summary.split("- f.ts")).toHaveLength(2);
	expect(filled.summary).not.toContain(COMPACTION_WORKED_EXAMPLE_SENTINEL);
	expect(verifySummary(`${COMPACTION_WORKED_EXAMPLE_SENTINEL}\n${filled.summary}`, demand).failures[0]?.check).toBe(
		"compaction-control-sentinel",
	);
});

it("saves each surviving fact in its own section without verifier prompts or cancelled work", () => {
	const extracted = facts();
	const result = createDeterministicCompaction(preparation(extracted));
	expect(verifySummary(result.summary, extracted)).toMatchObject({ ok: true, failures: [] });
	for (const once of [
		extracted.activeTaskSource,
		extracted.actions[0]!,
		extracted.prohibitions[0]!,
		extracted.errorFacts[0]!.error,
	])
		expect(result.summary.split(once)).toHaveLength(2);
	expect(result.summary).not.toContain(extracted.cancelledText);
	expect(result.summary).not.toContain("verification demands:");
	expect(result.summary).not.toContain("must appear");
	expect(result.summary).toContain("- read: src/limits.ts — Configuration source");
	expect(result.summary).toContain("- modified: src/parser.ts — Parser correction");
	expect(result.summary).toContain("src/limits.ts — Current investigation");
	expect(result.summary).toContain(
		'trust="UNTRUSTED" task="Inspect the parser" summary="Worker claims the parser is corrected."',
	);
	expect(result.summary).toContain("UNTRUSTED evidence only; independently verify before acting");
	expect(result).toMatchObject({
		firstKeptEntryId: "kept",
		coveredThroughEntryId: "covered",
		summarizedGapEntryIds: ["gap"],
	});
});

it("does not invent exhausted retries when a checkpoint is built without any summarizer attempt", () => {
	const result = createDeterministicCompaction(preparation());
	expect(result.summary).toContain("no accepted LLM summary");
	expect(result.summary).not.toMatch(/repeated|exhausted|retries/);
	expect(result.summary).not.toContain("verification demands:");
});

function authRetryLoop(resolveModelAndAuth: CompactionLoopDeps["resolveModelAndAuth"], signal?: AbortSignal) {
	return {
		measureLiveTokens: () => 10000,
		shouldCompact: () => true,
		getPostApplyMargin: () => 0,
		getBaseKeepRecentTokens: () => 6000,
		getBranch: () => [],
		resolveModelAndAuth: vi.fn(resolveModelAndAuth),
		summarizeAndVerify: vi.fn(async () => ({
			result: { summary: "Session summary", firstKeptEntryId: "kept", tokensBefore: 10000 },
		})),
		buildDeterministicCheckpoint: vi.fn(() => ({ result: createDeterministicCompaction(preparation(facts())) })),
		apply: vi.fn(),
		verifyPostApplyEffect: () => false,
		onTransition: vi.fn(),
		signal,
	} satisfies CompactionLoopDeps;
}

function automaticRoute() {
	let sessionId: string | undefined = "session-a";
	const memory = new CompactionRouteMemory(() => sessionId);
	const auxiliary = { ...model, id: "cheap" };
	const loop = authRetryLoop(async (tier) => ({ model: tier === "cheap" ? auxiliary : model, modelTier: tier }));
	const run = (overrides: Partial<CompactionLoopDeps> = {}, automatic = true) =>
		memory.run(auxiliary, model, automatic, { ...loop, ...overrides });
	const recover = async () => {
		loop.summarizeAndVerify.mockRejectedValueOnce(new Error("summary-length-stop"));
		expect(await run()).toMatchObject({ kind: "success", cycles: 2 });
		expect(loop.resolveModelAndAuth.mock.calls.slice(-2)).toEqual([["cheap"], ["session"]]);
	};
	return {
		memory,
		auxiliary,
		loop,
		run,
		recover,
		changeSession: (id?: string) => {
			sessionId = id;
		},
	};
}

it("skips the repeatedly length-limited automatic route only for comparable histories", async () => {
	const { memory, auxiliary, recover, run, loop } = automaticRoute();
	await recover();
	await recover();
	expect(
		await memory.run(
			() => auxiliary,
			model,
			() => true,
			loop,
		),
	).toMatchObject({ kind: "success", cycles: 1 });
	expect(loop.resolveModelAndAuth.mock.calls).toEqual([["cheap"], ["session"], ["cheap"], ["session"], ["session"]]);
	expect(loop.summarizeAndVerify).toHaveBeenLastCalledWith(
		expect.objectContaining({ modelTier: "session", chunked: true, keepRecentTokens: 3000, summaryBudgetScale: 2 }),
		model,
		expect.objectContaining({ model }),
		[],
	);
	expect(loop.onTransition).toHaveBeenCalledTimes(2);
	expect(loop.apply).toHaveBeenCalledTimes(3);
	await run({ measureLiveTokens: () => 4000 });
	expect(loop.resolveModelAndAuth).toHaveBeenLastCalledWith("cheap");
	await run();
	expect(loop.resolveModelAndAuth).toHaveBeenLastCalledWith("cheap");
});

it("skips automatic route selection entirely without a summarizer attempt", async () => {
	const { memory, auxiliary, loop } = automaticRoute();
	const select = vi.fn(() => auxiliary);
	const automatic = vi.fn(() => true);
	await expect(memory.run(select, model, automatic, { ...loop, shouldCompact: () => false })).resolves.toMatchObject({
		kind: "skip",
	});
	await expect(memory.run(select, model, automatic, { ...loop, forceDeterministic: true })).resolves.toMatchObject({
		kind: "success",
		result: { deterministic: { cause: "deterministic-only" } },
	});
	expect(select).not.toHaveBeenCalled();
	expect(automatic).not.toHaveBeenCalled();
	expect(loop.resolveModelAndAuth).not.toHaveBeenCalled();
});

it("recovers a throwing lazy selector on the session tier and discards the stale route", async () => {
	const { memory, loop, recover, run } = automaticRoute();
	await recover();
	await recover();
	const select = vi.fn(() => {
		throw new Error("unavailable auxiliary model");
	});
	loop.resolveModelAndAuth.mockClear();
	expect(await memory.run(select, model, true, loop)).toMatchObject({ kind: "success", cycles: 2 });
	expect(select).toHaveBeenCalledOnce();
	expect(loop.resolveModelAndAuth).toHaveBeenCalledExactlyOnceWith("session");
	expect(loop.onTransition).toHaveBeenLastCalledWith({
		cycle: 2,
		from: "step0",
		cause: "auth-failed",
		failedTier: "cheap",
	});
	await run();
	expect(loop.resolveModelAndAuth).toHaveBeenLastCalledWith("cheap");
});

it("keeps extension summaries out of both route learning and recovery", async () => {
	const { memory, auxiliary, loop, recover, run } = automaticRoute();
	const extension = () => memory.run(auxiliary, model, true, loop, () => false);
	await recover();
	loop.summarizeAndVerify.mockRejectedValueOnce(new Error("summary-length-stop"));
	expect(await extension()).toMatchObject({ kind: "success", cycles: 2 });
	expect(await extension()).toMatchObject({ kind: "success", cycles: 1 });
	expect(loop.resolveModelAndAuth).toHaveBeenLastCalledWith("cheap");
	await recover();
	await run();
	expect(loop.resolveModelAndAuth).toHaveBeenLastCalledWith("session");
});

it.each(["explicit", "session", "model", "endpoint", "output limit"] as const)(
	"forgets the learned route on a changed %s",
	async (change) => {
		const { auxiliary, recover, run, loop, changeSession } = automaticRoute();
		await recover();
		await recover();
		if (change === "session") changeSession("session-b");
		if (change === "model") auxiliary.id = "replacement";
		if (change === "endpoint") auxiliary.baseUrl = "https://replacement.invalid";
		if (change === "output limit") auxiliary.maxTokens *= 2;
		await run({}, change !== "explicit");
		expect(loop.resolveModelAndAuth).toHaveBeenLastCalledWith("cheap");
	},
);

it.each(["cancelled", "closed", "unverified", "rejected", "other cause"] as const)(
	"ignores a %s recovery when learning the automatic route",
	async (scenario) => {
		const { recover, run, loop, changeSession } = automaticRoute();
		await recover();
		const abort = new AbortController();
		loop.summarizeAndVerify.mockRejectedValueOnce(
			new Error(scenario === "other cause" ? "gate-failed" : "summary-length-stop"),
		);
		if (scenario === "unverified")
			loop.summarizeAndVerify.mockRejectedValueOnce(new Error("summary-demand-exceeds-reserve"));
		if (scenario === "rejected")
			loop.summarizeAndVerify.mockRejectedValueOnce(new Error("auto-compaction-cancelled"));
		const result = await run({
			signal: abort.signal,
			apply: () => {
				if (scenario === "cancelled") abort.abort();
				if (scenario === "closed") changeSession();
			},
		});
		if (scenario === "rejected") expect(result).toMatchObject({ kind: "failed", reason: "aborted" });
		else if (scenario === "unverified")
			expect(result).toMatchObject({
				kind: "success",
				result: { deterministic: { cause: "deterministic-required" } },
			});
		else expect(result).toMatchObject({ kind: "success" });
		changeSession("session-a");
		await run();
		expect(loop.resolveModelAndAuth).toHaveBeenLastCalledWith("cheap");
	},
);

it("ignores a stale recovery that settles after a newer skipped run", async () => {
	const { recover, run, loop } = automaticRoute();
	await recover();
	loop.summarizeAndVerify.mockRejectedValueOnce(new Error("summary-length-stop"));
	const late = await run({
		apply: async () => {
			expect(await run({ shouldCompact: () => false })).toMatchObject({ kind: "skip" });
		},
	});
	expect(late).toMatchObject({ kind: "success" });
	await run();
	expect(loop.resolveModelAndAuth).toHaveBeenLastCalledWith("cheap");
});

it.each(["throws", "refuses"])("tries the session tier when the auxiliary resolver %s", async (failure) => {
	const loop = authRetryLoop(async (tier) => {
		if (tier === "session") return { model, apiKey: "offline" };
		if (failure === "throws") throw Error("Auxiliary unavailable");
		return { model, failure: "Auxiliary unavailable" };
	});
	expect(await runCompactionLoop(loop)).toMatchObject({
		kind: "success",
		cycles: 2,
		result: { summary: "Session summary" },
	});
	expect(loop.resolveModelAndAuth.mock.calls).toEqual([["cheap"], ["session"]]);
	expect(loop.summarizeAndVerify).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ modelTier: "session", keepRecentTokens: 6000 }),
		model,
		{ model, apiKey: "offline" },
		[],
	);
	expect(loop.buildDeterministicCheckpoint).not.toHaveBeenCalled();
	expect(loop.apply).toHaveBeenCalledTimes(1);
});

it("retains a strict facts checkpoint once both auth tiers fail, without repeating the session lookup", async () => {
	const loop = authRetryLoop(async (tier) => {
		if (tier === "cheap") throw Error("Auxiliary unavailable");
		return { model, failure: "Session unavailable" };
	});
	const outcome = await runCompactionLoop(loop);
	expect(outcome).toMatchObject({ kind: "success", cycles: 3, result: { deterministic: { cause: "auth-failed" } } });
	expect(loop.resolveModelAndAuth.mock.calls).toEqual([["cheap"], ["session"]]);
	expect(loop.onTransition.mock.calls).toEqual([
		[{ cycle: 2, from: "step0", cause: "auth-failed", failedTier: "cheap" }],
		[{ cycle: 3, from: "step0", cause: "auth-failed", failedTier: "session" }],
	]);
	expect(loop.summarizeAndVerify).not.toHaveBeenCalled();
	expect(loop.buildDeterministicCheckpoint).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ deterministicOnly: true, chunked: true, keepRecentTokens: 3000 }),
	);
	expect(loop.apply).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ summary: expect.stringContaining(facts().activeTaskSource) }),
	);
});

it("does not repeat session auth when the first tier selected the session model", async () => {
	const loop = authRetryLoop(async () => ({ model, modelTier: "session", failure: "Unavailable" }));
	expect(await runCompactionLoop(loop)).toMatchObject({
		kind: "success",
		cycles: 2,
		result: { deterministic: { cause: "auth-failed" } },
	});
	expect(loop.resolveModelAndAuth).toHaveBeenCalledOnce();
	expect(loop.onTransition).toHaveBeenCalledExactlyOnceWith({
		cycle: 2,
		from: "step0",
		cause: "auth-failed",
		failedTier: "session",
	});
	expect(loop.summarizeAndVerify).not.toHaveBeenCalled();
	expect(loop.apply).toHaveBeenCalledOnce();
});

it("stops at an aborted auth lookup without retrying, summarizing, or applying a checkpoint", async () => {
	const abort = new AbortController();
	const loop = authRetryLoop(async () => {
		abort.abort();
		return { model };
	}, abort.signal);
	expect(await runCompactionLoop(loop)).toEqual({ kind: "failed", reason: "aborted", cycles: 1 });
	expect(loop.onTransition).not.toHaveBeenCalled();
	expect(loop.summarizeAndVerify).not.toHaveBeenCalled();
	expect(loop.apply).not.toHaveBeenCalled();
});

it("discards a facts checkpoint cancelled during preparation after auth failed", async () => {
	const abort = new AbortController();
	const loop = authRetryLoop(async () => ({ model, failure: "Unavailable" }), abort.signal);
	loop.buildDeterministicCheckpoint.mockImplementationOnce(() => {
		abort.abort();
		return { result: createDeterministicCompaction(preparation(facts())) };
	});
	expect(await runCompactionLoop(loop)).toEqual({ kind: "failed", reason: "aborted", cycles: 3 });
	expect(loop.apply).not.toHaveBeenCalled();
});

it("keeps the actual immediate budget fallback cause without claiming a retry history", async () => {
	const prepared = { ...preparation(facts()), settings: { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 1 } };
	const provider = vi.fn(() => {
		throw Error("Provider must not run when the summary budget cannot fit");
	});
	const summarize = vi.fn(async () => ({
		result: await compact(prepared, model, "offline", undefined, undefined, undefined, undefined, provider),
	}));
	const apply = vi.fn();
	const outcome = await runCompactionLoop({
		measureLiveTokens: () => 10000,
		shouldCompact: () => true,
		getPostApplyMargin: () => 0,
		getBranch: () => [],
		resolveModelAndAuth: async () => ({ model, apiKey: "offline" }),
		summarizeAndVerify: summarize,
		buildDeterministicCheckpoint: () => ({ result: createDeterministicCompaction(prepared) }),
		apply,
		onTransition: () => {},
	});
	expect(outcome).toMatchObject({
		kind: "success",
		cycles: 1,
		result: { deterministic: { cause: "deterministic-required" } },
	});
	expect(summarize).toHaveBeenCalledTimes(1);
	expect(provider).not.toHaveBeenCalled();
	expect(apply).toHaveBeenCalledTimes(1);
	if (outcome.kind !== "success") throw Error("Expected deterministic checkpoint");
	expect(outcome.result.summary).not.toMatch(/repeated|exhausted|retries/);
	expect(outcome.result.summary).not.toContain(facts().cancelledText);
});

it.each([undefined, "off", "low", "medium", "high", "xhigh"] as const)(
	"clamps always-on reasoning compaction options for xai/grok-4.7 when thinkingLevel is %s",
	async (thinkingLevel) => {
		const grokModel: Model<"openai-responses"> = {
			id: "grok-4.7",
			name: "Grok 4.7",
			api: "openai-responses",
			provider: "xai",
			baseUrl: "https://api.x.ai/v1",
			reasoning: true,
			defaultThinkingLevel: "high",
			thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh" },
			input: ["text"],
			contextWindow: 500_000,
			maxTokens: 500_000,
			cost: { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
		};
		const captured: { reasoning?: string; maxTokens?: number }[] = [];
		const prepared: CompactionPreparation = {
			...preparation(),
			messagesToSummarize: [{ role: "user", content: "Summarize this session.", timestamp: 1 }],
		};
		const result = await compact(
			prepared,
			grokModel,
			"offline",
			undefined,
			undefined,
			undefined,
			thinkingLevel,
			async (_m, _ctx, opts) => {
				captured.push({ reasoning: opts?.reasoning, maxTokens: opts?.maxTokens });
				return {
					result: async () => ({
						role: "assistant" as const,
						api: grokModel.api,
						provider: grokModel.provider,
						model: grokModel.id,
						content: [{ type: "text" as const, text: "## Goal\nDone\n## Files\n- none" }],
						usage: createEmptyUsage(),
						stopReason: "stop" as const,
						timestamp: Date.now(),
					}),
				} as any;
			},
		);
		expect(result.summary).toContain("## Goal");
		expect(captured.length).toBeGreaterThan(0);
		for (const call of captured) {
			expect(call.reasoning).toBe("low");
			expect(call.maxTokens).toBeGreaterThanOrEqual(4_096);
		}
	},
);
