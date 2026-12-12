import assert from "node:assert/strict";
import { test } from "node:test";

import {
	DEFAULT_GATE,
	calibrateSurvival,
	censusEntries,
	evaluateGate,
	groupSummaries,
	summarize,
	survivalEntries,
} from "./session-reuse-census.mjs";

function assistant(index, { input, cacheRead, ttftMs = 1_000, provider = "xai", model = "grok" }) {
	const timestamp = 1_000_000 + index * 60_000;
	return {
		type: "message",
		id: `a${index}`,
		message: {
			role: "assistant",
			provider,
			model,
			content: [{ type: "text", text: "ok" }],
			usage: { input, cacheRead, cacheWrite: 0, output: 10, cost: { total: 0.5 } },
			timestamp,
			firstTokenAt: timestamp + ttftMs,
			streamEndAt: timestamp + ttftMs + 500,
		},
	};
}
const toolResult = (text) => ({ type: "message", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text }] } });
const user = (text) => ({ type: "message", message: { role: "user", content: text } });
const customMessage = (customType, content) => ({ type: "custom_message", customType, content });

const session = [
	{ type: "session", version: 4 },
	{ type: "custom", customType: "reflection_cue_state", data: { versionChange: { metadata: { runtimeVersion: "0.97.25" } } } },
	user("hi"),
	assistant(0, { input: 12_000, cacheRead: 0 }),
	toolResult("x".repeat(1_000)),
	customMessage("path_alias_legend", "PATH ALIASES\np/a=one\n"),
	assistant(1, { input: 200, cacheRead: 13_000 }),
	toolResult("y".repeat(1_000)),
	customMessage("path_alias_legend", "PATH ALIASES\np/a=one\np/b=two\n"),
	assistant(2, { input: 300, cacheRead: 13_500 }),
	customMessage("reflection_turn_trigger", "reflect"),
	assistant(3, { input: 7_000, cacheRead: 128, ttftMs: 9_000 }),
	{ type: "compaction", summary: "s" },
	{ type: "compaction_end", outcome: "fallback" },
	user("more"),
	assistant(4, { input: 3_000, cacheRead: 0 }),
];

test("classifies requests by trigger, counts wipes and misses, and reads TTFT", () => {
	const census = censusEntries(session);
	assert.equal(census.runtimeVersion, "0.97.25");
	assert.deepEqual(
		census.requests.map((r) => [r.group, r.wipe, r.miss]),
		[
			["user_turn", false, true],
			["tool_loop", false, false],
			["tool_loop", false, false],
			["reflection_turn", true, true],
			["after_compaction", false, true],
		],
	);
	const summary = summarize(census.requests);
	assert.equal(summary.n, 5);
	assert.equal(summary.wipes, 1);
	assert.equal(summary.misses, 3);
	assert.equal(summary.maxPrompt, 13_800);
	assert.equal(summary.ttftP90, 9);
	const groups = new Map(groupSummaries(census.requests).map((g) => [g.group, g]));
	assert.equal(groups.get("tool_loop").n, 2);
	assert.ok(groups.get("tool_loop").p50Reuse > 0.97);
	assert.ok(groups.get("reflection_turn").p50PromptRatio < 0.6);
});

test("separates worker handoffs from owner prompts and ongoing tool loops", () => {
	const reply = (index) => assistant(index, { input: 100, cacheRead: 900 });
	const handoff = { type: "custom_message", customType: "background-worker-completion", display: true };
	const entries = [handoff, reply(0), handoff, toolResult("file contents"), reply(1), handoff, { type: "message", message: { role: "user", content: "Continue" } }, reply(2)];
	assert.deepEqual(censusEntries(entries).requests.map((r) => r.group), ["worker_handoff", "tool_loop", "user_turn"]);
});

test("censuses persisted host records against tool output and fails the gate", () => {
	const census = censusEntries(session);
	assert.equal(census.toolResultChars, 2_000);
	assert.equal(census.legendCopies, 2);
	assert.equal(census.compactions, 1);
	assert.equal(census.compactionFallbacks, 1);
	assert.ok(census.legendBytesRatio > 1.5 && census.legendBytesRatio < 2);
	const legend = census.records.find((r) => r.kind === "path_alias_legend");
	assert.deepEqual(legend, { kind: "path_alias_legend", count: 2, chars: 50, maxChars: 29, distinct: 2 });
	const failures = evaluateGate(census, DEFAULT_GATE);
	assert.ok(failures.some((f) => f.startsWith("user_turn p50 reuse")));
	assert.ok(failures.some((f) => f.startsWith("legend bytes ratio")));
	assert.ok(failures.some((f) => f.startsWith("compaction fallbacks 1")));
	assert.equal(evaluateGate(census, {}).length, 0);
});

test("excludes a recorded clock jump from the idle gap and from time to first token", () => {
	const clockJump = (fromMs, toMs) => ({
		type: "custom",
		customType: "clock_jump",
		data: {
			previousTickAt: new Date(fromMs).toISOString(),
			tickAt: new Date(toMs).toISOString(),
			gapMs: toMs - fromMs,
			intervalMs: 5_000,
		},
	});
	const first = assistant(0, { input: 12_000, cacheRead: 0 });
	const second = assistant(1, { input: 200, cacheRead: 13_000, ttftMs: 20_000 });
	const idleFrom = first.message.streamEndAt;
	const idleSeconds = (second.message.timestamp - idleFrom) / 1000;
	// A jump is written while the session waits, so it precedes the assistant entry it falls inside:
	// the first slept through 30s of the idle gap, the second through 15s of the request itself.
	const suspended = [
		{ type: "session", version: 4 },
		user("hi"),
		first,
		clockJump(idleFrom + 10_000, idleFrom + 40_000),
		clockJump(second.message.timestamp + 1_000, second.message.timestamp + 16_000),
		second,
	];
	const requests = censusEntries(suspended).requests;
	assert.equal(requests[1].idleSeconds, idleSeconds - 30);
	assert.equal(requests[1].ttft, 5);
	const withoutJumps = censusEntries(suspended.filter((entry) => entry.customType !== "clock_jump")).requests;
	assert.equal(withoutJumps[1].idleSeconds, idleSeconds);
	assert.equal(withoutJumps[1].ttft, 20);
});

test("replays cache observations per lane with wall-clock gaps, snapshot prefix state and lineages", () => {
	const snapshot = (prefixIntact) => ({ type: "request_snapshot", api: "openai-responses", provider: "xai", modelId: "grok", prefixIntact });
	const withApi = (entry) => ({ ...entry, message: { ...entry.message, api: "openai-responses" } });
	const replay = survivalEntries([
		user("hi"),
		withApi(assistant(0, { input: 10_000, cacheRead: 0 })),
		toolResult("x"),
		// The host slept through this gap; the provider's cache aged anyway, so it stays in the gap.
		{ type: "custom", customType: "clock_jump", data: { previousTickAt: new Date(1_000_000).toISOString(), tickAt: new Date(1_050_000).toISOString() } },
		snapshot(true),
		withApi(assistant(1, { input: 1_000, cacheRead: 9_000 })),
		{ type: "compaction", id: "c1", summary: "s" },
		user("more"),
		snapshot(false),
		withApi(assistant(2, { input: 6_000, cacheRead: 0 })),
	]);
	assert.deepEqual(
		replay.observations.map((o) => [o.gapMs, o.retained, o.prefixIntact]),
		[
			[undefined, undefined, "unknown"],
			[60_000 - 1_500, 0.9, "true"],
			[60_000 - 1_500, 0, "false"],
		],
	);
	assert.deepEqual(replay.requests.map((r) => [r.lineage, r.holder]), [["root", "owner"], ["root", "tool"], ["c1", "owner"]]);
	assert.deepEqual(replay.compactionRatios.map((r) => r.ratio), [0.6]);
});

test("uses the prior response on the same lane for gap and counterfactual prompt size", () => {
	const first = assistant(0, { input: 400, cacheRead: 0 });
	first.message.usage.cacheWrite = 600;
	const other = assistant(1, { input: 30, cacheRead: 0, model: "other" });
	const next = assistant(2, { input: 100, cacheRead: 1200 });
	const replay = survivalEntries([first, other, toolResult("done"), user("go"), next]);
	assert.deepEqual(replay.requests.map((r) => r.previousPrompt), [undefined, undefined, 1000]);
	assert.equal(replay.requests[2].holder, "owner");
	const observation = replay.observations[2];
	assert.equal(observation.observedAt, next.message.timestamp);
	assert.equal(observation.gapMs, next.message.timestamp - first.message.streamEndAt);
	assert.equal(observation.retained, 1);
	assert.equal(censusEntries([first]).requests[0].prompt, 1000);
});

test("calibrates survival settings on held-out requests and beats the training mean", () => {
	const lane = "api\u0000xai\u0000grok";
	const observations = [];
	for (let index = 0; index < 200; index++) {
		const gapMs = index % 2 === 0 ? 5_000 : 30 * 60_000;
		observations.push({ lane, observedAt: index, gapMs, retained: gapMs < 300_000 ? 1 : 0, promptTokens: 1, cacheReadTokens: 1, prefixIntact: "true" });
	}
	const calibration = calibrateSurvival(observations);
	assert.ok(calibration);
	assert.equal(calibration.test, 40);
	assert.ok(calibration.best.mse < 1e-9);
	assert.ok(calibration.baselineMse > 0.2);
	assert.equal(calibration.best.coverage, 1);
});
