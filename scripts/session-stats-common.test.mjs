import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { projectSessionDirs } from "../packages/coding-agent/src/kernel/session/session-default-dirs.ts";
import { classifySessionResults } from "./lib/refusal-keys.mjs";
import { censusMedian, discreteQuantiles, median, parseSessionFileTimestamp, parseSessionStatsArgs, quantiles, scanProjectUsage, scanSessionJsonl } from "./session-stats-common.mjs";

test("reports interpolate the same ordered finite sample for every requested rank", () => {
	const values = [9, null, 1, Number.NaN, 5, 3];
	assert.deepEqual(quantiles(values, 0, 0.5, 0.75, 1), [1, median(values), 6, 9]);
	assert.equal(median(values), 4);
	assert.deepEqual(quantiles([null], 0.5, 1), [null, null]);
});

test("census percentiles keep actual samples and an empty population stays unknown", () => {
	const values = [9, 1, 5, 3];
	assert.deepEqual(discreteQuantiles(values, 0, 0.5, 0.9, 1), [1, 5, 9, 9]);
	assert.equal(censusMedian(values), 4);
	assert.ok(Number.isNaN(censusMedian([])));
	assert.deepEqual(values, [9, 1, 5, 3]);
	assert.deepEqual(discreteQuantiles([], 0.5, 0.9), [Number.NaN, Number.NaN]);
});

test("only reports with a model filter accept --model", () => {
	const parse = (options) => parseSessionStatsArgs(["--model", "example"], options, () => null);
	assert.equal(parse({ modelFilter: undefined }).modelFilter, "example");
	assert.throws(() => parse({}), /Unknown argument: --model/);
});

const temporaryDirectories = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })));
});

test("project reports read both namespaces under a custom root and count a migrated session once", async () => {
	const base = await mkdtemp(path.join(tmpdir(), "pi-usage-"));
	temporaryDirectories.push(base);
	const cwd = "workspace/../project";
	const [current, previous] = projectSessionDirs(cwd, base);
	const original = path.join(base, "--workspace-..-project--");
	const nested = path.join(current, "nested");
	for (const dir of [current, previous, original, nested]) await mkdir(dir);
	const log = (dir, name, id, project = path.resolve(cwd)) => writeFile(path.join(dir, name), [
		id && JSON.stringify({ type: "session", id, cwd: project }),
		"torn",
		JSON.stringify({ type: "message", message: { role: "assistant", usage: {} }, id: name }),
	].join("\n"));
	await log(current, "now.jsonl", "same");
	await log(previous, "migrated.jsonl", "same");
	await log(previous, "prior.jsonl", "other");
	await log(previous, "wrong.jsonl", "different", path.resolve("elsewhere"));
	await log(original, "old.jsonl");
	await log(nested, "nested.jsonl", "side");
	const records = [];
	const dirs = await scanProjectUsage(cwd, base, (entry) => records.push(entry.id));
	assert.deepEqual(dirs, [current, previous, original]);
	assert.deepEqual(records, ["now.jsonl", "prior.jsonl", "old.jsonl"]);
});

test("parses Pi session timestamps without accepting unrelated filenames", () => {
	assert.equal(parseSessionFileTimestamp("/sessions/2026-08-01T14-55-00-123Z_abc.jsonl"), Date.parse("2026-08-01T14:55:00.123Z"));
	assert.equal(parseSessionFileTimestamp("/sessions/not-a-session.jsonl"), null);
});

test("streams sorted JSONL sessions once, skips old files, and isolates malformed lines", async () => {
	const directory = await mkdtemp(path.join(tmpdir(), "pi-session-stats-"));
	temporaryDirectories.push(directory);
	await mkdir(path.join(directory, "nested"));
	await writeFile(path.join(directory, "2026-07-31T10-00-00-000Z_old.jsonl"), `${JSON.stringify({ id: "old" })}\n`);
	await writeFile(path.join(directory, "2026-08-01T12-00-00-000Z_b.jsonl"), `${JSON.stringify({ id: "b1" })}\nnot-json\n${JSON.stringify({ id: "b2" })}\n`);
	await writeFile(path.join(directory, "nested", "2026-08-01T11-00-00-000Z_a.jsonl"), `${JSON.stringify({ id: "a" })}\n`);
	await writeFile(path.join(directory, "nested", "ignored.txt"), "not a session");

	const visits = [];
	const result = await scanSessionJsonl({
		sessionsDir: directory,
		sinceMs: Date.parse("2026-08-01T00:00:00.000Z"),
		createSession: (sessionFile) => path.basename(sessionFile),
		onEntry: (entry, session) => visits.push(`${session}:${entry.id}`),
	});

	assert.deepEqual(visits, ["2026-08-01T12-00-00-000Z_b.jsonl:b1", "2026-08-01T12-00-00-000Z_b.jsonl:b2", "2026-08-01T11-00-00-000Z_a.jsonl:a"]);
	assert.deepEqual(result.meta, {
		sessionsDir: directory,
		sessionFilesScanned: 3,
		sessionFilesIncluded: 2,
		sessionFilesSkippedOlderThanSince: 1,
		malformedLines: 1,
	});
});

test("reads a legacy failure code only when no structured failure or engine receipt exists", async () => {
	const directory = await mkdtemp(path.join(tmpdir(), "pi-census-"));
	temporaryDirectories.push(directory);
	const file = path.join(directory, "failures.jsonl");
	const result = (id, details) => JSON.stringify({
		type: "message", id,
		message: { role: "toolResult", toolName: "read", isError: true, details, content: '[harness] {"failure_code":"legacy","diagnostic":"old"}' },
	});
	await writeFile(file, [
		result("ledger", { piToolFailureMemory: { diagnostic: "structured" } }),
		result("directive", { piToolFailureDirective: { failureCode: "new", nextAction: "correct" } }),
		"torn",
		result("receipt", { piToolInvocation: {} }),
		result("malformed", { piToolFailureMemory: false }),
		result("original"),
	].join("\n"));
	assert.deepEqual(classifySessionResults(file).results.map(({ entryId, failureCode, diagnostic }) => [entryId, failureCode, diagnostic]), [
		["ledger", undefined, "structured"], ["directive", "new", "correct"], ["original", "legacy", "old"],
	]);
});

test("keeps transcript processing on a streaming path without accumulated prefixes", async () => {
	const source = await readFile(new URL("./session-stats-common.mjs", import.meta.url), "utf8");
	assert.match(source, /createReadStream\(sessionFile/);
	assert.doesNotMatch(source, /readFile\(sessionFile|(?:text|content|buffer|pending)\s*\+=\s*line|lines\.join\(/);
});
