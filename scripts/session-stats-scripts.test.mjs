import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

let sessionsDirectory;

before(async () => {
	sessionsDirectory = await mkdtemp(path.join(tmpdir(), "pi-session-reporters-"));
	const entries = [
		{ type: "session", cwd: "/fixture", timestamp: "2026-08-01T12:00:00.000Z" },
		{
			id: "assistant-1",
			type: "message",
			timestamp: "2026-08-01T12:00:01.000Z",
			message: {
				role: "assistant",
				provider: "openai",
				model: "gpt-4.1",
				usage: { totalTokens: 100 },
				content: [
					{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "/fixture/a.ts", offset: 1, limit: 10 } },
					{ type: "toolCall", id: "edit-1", name: "edit", arguments: { path: "/fixture/a.ts", oldText: "old", newText: "new" } },
				],
			},
		},
		{
			type: "message",
			timestamp: "2026-08-01T12:00:02.000Z",
			message: { role: "toolResult", toolName: "edit", toolCallId: "edit-1", isError: false, content: [{ type: "text", text: "Updated /fixture/a.ts" }] },
		},
		{ type: "message", timestamp: "2026-08-01T12:00:03.000Z", message: { role: "user", content: "continue" } },
	];
	await writeFile(path.join(sessionsDirectory, "2026-08-01T12-00-00-000Z_fixture.jsonl"), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
});

after(async () => {
	await rm(sessionsDirectory, { force: true, recursive: true });
});

function runReport(script, ...args) {
	const result = spawnSync(process.execPath, [path.resolve("scripts", script), "--sessions-dir", sessionsDirectory, "--all-sessions", ...args], {
		cwd: path.resolve("."),
		encoding: "utf8",
	});
	assert.equal(result.status, 0, result.stderr);
	return result.stdout;
}

function runJson(script, extraArgs = []) {
	return JSON.parse(runReport(script, "--json", ...extraArgs));
}

test("edit stats retain tool-result matching through the shared scanner", () => {
	const output = runJson("edit-tool-stats.mjs", ["--include-records"]);
	assert.equal(output.summary.counts.totalEditCalls, 1);
	assert.equal(output.summary.counts.assistantMessagesWithEditCalls, 1);
	assert.equal(output.summary.modeStats.find((row) => row.mode === "single").successRate, 1);
	assert.equal(output.summary.modeStats.find((row) => row.mode === "multi").failureRate, null);
	assert.equal(output.records[0].success, true);
	assert.equal(output.records[0].resultSummary, "Updated /fixture/a.ts");
});

test("read stats retain partial-read classification through the shared scanner", () => {
	const output = runJson("read-tool-stats.mjs", ["--include-records"]);
	assert.equal(output.summary.counts.totalReadCalls, 1);
	assert.equal(output.summary.counts.assistantMessagesWithReadCalls, 1);
	assert.equal(output.records[0].mode, "partial");
	const [provider] = output.summary.timeStatsByProvider;
	assert.equal(provider.providerModel, "openai/gpt-4.1");
	assert.deepEqual(provider.timeStats, output.summary.timeStats);
	assert.deepEqual(provider.normalizedTimeOfDayStats, output.summary.normalizedTimeOfDayStats);
	assert.equal(provider.timeStats[0].partialRate, 1);
	assert.equal(provider.normalizedTimeOfDayStats[0].medianSessionPartialRate, 1);
});

test("read text and HTML share totals, raw percentages and normalized medians", () => {
	const text = runReport("read-tool-stats.mjs", "--text");
	const html = runReport("read-tool-stats.mjs");
	assert.match(text, /  partial: {8}1  100\.0%  █{40}\n/);
	assert.match(text, /  total partial {8}1 100\.0% █{40}\n/);
	assert.match(text, /full=  0\.0% partial=100\.0% █{40}\n/);
	assert.match(text, /medianSessionPartial=100\.0% █{40}\n/);
	assert.ok(html.endsWith(`${text.slice(text.indexOf("Full vs partial reads"))}</pre>\n`));
});

test("context stats retain session aggregation through the shared scanner", () => {
	const output = runJson("session-context-stats.mjs", ["--all-cwds"]);
	assert.equal(output.totals.sessions, 1);
	assert.equal(output.totals.assistantMessages, 1);
	assert.equal(output.totals.avgTurns, 1);
	assert.equal(output.byModel.length, 1);
	assert.equal(output.byModel[0].key, "openai/gpt-4.1");
	assert.deepEqual(output.byModelDay, [{ ...output.byModel[0], byDay: output.byDay }]);
	const older = runJson("session-context-stats.mjs", ["--all-cwds", "--model", "GPT-4.1", "--since", "2026-08-02"]);
	assert.equal(older.scan.sessionFilesSkippedOlderThanSince, 1);
	assert.deepEqual(older.byModel, []);
});
