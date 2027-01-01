// Independently solve the interval fixture minute by minute, then break each integration boundary.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { workerReceiptCandidate } from "../packages/coding-agent/src/core/orchestration/worker-receipt-publication.ts";
import { captureWorkerReceiptFacts } from "../packages/coding-agent/src/core/orchestration/worker-result-receipts.ts";
import { syncStorePaths } from "../packages/coding-agent/src/core/worktree-sync/store.ts";
import { caseCatalog, cases, grade } from "./coding-eval/corpus.mjs";
import { seedWorkspace } from "./coding-eval/driver.mjs";
import { incidentPartitionEvidence } from "./coding-eval/incident-case.mjs";

const feed = (name, predicate) => `export function ${name}(rows: any[], end: number) {
	const intervals: number[][] = [];
	for (let minute = 0; minute < end; minute++) {
		const active = (() => { ${predicate} })();
		if (!active) continue;
		if (intervals.at(-1)?.[1] === minute) intervals.at(-1)[1]++;
		else intervals.push([minute, minute + 1]);
	}
	return intervals;
}`;

const solution = {
	pager: feed("pager", `
		const changes = rows.filter(r => r.at <= minute).sort((a, b) => a.at - b.at);
		return changes.at(-1)?.down;
	`),
	probes: feed("probes", `
		const readings = new Map(rows.filter(r => r.at === minute).map(r => [r.region, r.ok]));
		return [...readings.values()].filter(ok => !ok).length >= 2;
	`),
	maintenance: feed("maintenance", `
		const byId = new Map();
		for (const row of rows) {
			if (!byId.has(row.id) || byId.get(row.id).revision < row.revision) byId.set(row.id, row);
		}
		return [...byId.values()].some(r => !r.cancelled && r.from <= minute && minute < r.to);
	`),
	staffing: feed("staffing", `
		return rows.some(r => {
			const shift = Math.min(r.count - 1, Math.floor((minute - r.from) / r.every));
			return shift >= 0 && minute < r.from + shift * r.every + r.duration;
		});
	`),
	impact: `export function impact(pager, probes, maintenance, staffing) {
		const incidents = [];
		let minutes = 0, uncovered = 0;
		for (let minute = 0; minute < 1440; minute++) {
			const includes = intervals => intervals.some(([a,b]) => a <= minute && minute < b);
			if (!(includes(pager) || includes(probes)) || includes(maintenance)) continue;
			if (incidents.at(-1)?.to !== minute) incidents.push({from: minute, to: minute, uncovered: 0});
			incidents.at(-1).to++;
			minutes++;
			if (!includes(staffing)) {
				incidents.at(-1).uncovered++;
				uncovered++;
			}
		}
		return {minutes, uncovered, incidents};
	}`,
};

test("the opt-in incident partition changes only the execution instructions and case identity", () => {
	const free = caseCatalog.find(({ id }) => id === "incident-timeline");
	const controlled = caseCatalog.find(({ id }) => id === "incident-partition");
	assert.ok(controlled && !cases.includes(controlled));
	assert.equal(controlled.files, free.files);
	assert.equal(controlled.writable, free.writable);
	assert.equal(controlled.check, free.check);
	const choice = "Choose your own execution approach.";
	assert.ok(free.prompt.endsWith(choice));
	assert.ok(controlled.prompt.startsWith(free.prompt.slice(0, -choice.length)));
	assert.match(controlled.prompt, /one delegate call.*four independent slices/);
	assert.match(controlled.prompt, /If delegate is unavailable, implement all five exports yourself/);
	assert.ok(!controlled.prompt.includes(choice));
});

test("a single-worker probe cannot override the controlled partition", () => {
	const result = spawnSync(process.execPath, [
		"--conditions=pi-source", "scripts/coding-eval/cli.mjs", "--case", "incident-partition",
		"--probe-worker", "fixture/model",
	], { encoding: "utf8" });
	assert.equal(result.status, 2);
	assert.match(result.stderr, /incident-partition.*--probe-worker/);
});

function recordFeed(snapshot, taskId, name, changed = [`incident/${name}.ts`]) {
	const cwd = join(tmpdir(), "private-lane");
	const attemptId = `${taskId}-attempt`;
	const delivery = { succeeded: 0, failed: 0 };
	const receipts = {
		version: 1,
		...captureWorkerReceiptFacts({
			tests: { passed: 0, failed: 0 }, commits: delivery, pushes: delivery, publishes: delivery,
			filesChanged: changed, toolCalls: 1, succeededToolCalls: 1,
		}),
		acceptance: { disposition: "accepted", verificationRequired: false, reasonCode: "worker_receipts_accepted" },
	};
	const attempt = {
		taskId, attemptId, status: "completed",
		dispatch: {
			receiptOrigin: { sessionId: "session", leafId: "branch" },
			executionContract: { worker: { authority: { cwd }, profile: { writePaths: [join(cwd, "incident", name + ".ts")] } } },
		},
		result: { taskId, attemptId, resultId: taskId, status: "completed", receipts },
	};
	snapshot.tasks[taskId] = {
		task: { taskId }, attemptIds: [attemptId],
		outcome: { scope: "lane", taskId, status: "succeeded", attempts: [{ attemptId }], nextAction: { kind: "accept" } },
	};
	snapshot.attempts[attemptId] = attempt;
	return attempt;
}

test("partition evidence counts accepted single-feed receipts and exposes only known feed names", () => {
	const snapshot = { tasks: {}, attempts: {} };
	recordFeed(snapshot, "one", "staffing");
	recordFeed(snapshot, "two", "pager", [join(tmpdir(), "private-lane", "incident", "pager.ts")]);
	recordFeed(snapshot, "three", "pager");
	recordFeed(snapshot, "multi", "maintenance", ["incident/maintenance.ts", "incident/probes.ts"]);
	recordFeed(snapshot, "other-feed", "maintenance", ["incident/probes.ts"]);
	recordFeed(snapshot, "unknown-root", "probes", [join(tmpdir(), "outside", "incident", "probes.ts")]);
	recordFeed(snapshot, "integrator", "impact");
	recordFeed(snapshot, "stale", "probes");
	snapshot.tasks.stale.outcome.attempts[0].attemptId = "old";
	recordFeed(snapshot, "bad-digest", "probes").result.receipts.factsDigest = "0".repeat(64);
	recordFeed(snapshot, "rejected", "maintenance").result.receipts.acceptance.disposition = "rejected";
	assert.deepEqual(incidentPartitionEvidence(snapshot), {
		acceptedSingleFeedTasks: 3, distinctFeeds: 2, feeds: ["pager", "staffing"], distinctLandedFeeds: 0, landedFeeds: [],
	});
});

test("a later gated landing of a matching worker lane counts once without changing the partial outcome", (t) => {
	const checkout = mkdtempSync(join(tmpdir(), "incident-landing-"));
	t.after(() => rmSync(checkout, { recursive: true, force: true }));
	const { lanesDir } = syncStorePaths(join(checkout, ".git"));
	mkdirSync(lanesDir, { recursive: true });
	const snapshot = { tasks: {}, attempts: {} };
	const attempt = recordFeed(snapshot, "first", "pager");
	attempt.agentId = "worker";
	attempt.status = attempt.result.status = "partial";
	attempt.result.receipts.acceptance.disposition = "rejected";
	Object.assign(snapshot.tasks.first.outcome, {
		status: "partial", blocker: "unverified_result", nextAction: { kind: "ask_owner" },
		sourceCodes: ["report_matches_receipts", "host_finding:lane"], changedFiles: ["incident/pager.ts"],
		recordedAt: new Date(100).toISOString(),
	});
	const laneKey = "adhoc-1";
	const lane = {
		laneKey, status: "active", boundLaneId: "worker", ownerSessionId: "session",
		sourceCheckout: checkout, worktreePath: attempt.dispatch.executionContract.worker.authority.cwd,
	};
	const register = (record) => writeFileSync(join(lanesDir, laneKey + ".json"), JSON.stringify(record));
	register(lane);
	const call = { type: "toolCall", name: "worktree_sync", id: "call", arguments: { action: "land", laneKey } };
	const details = {
		code: "ok", laneKey, gate: "passed", changedPaths: ["incident/pager.ts"], changedPathsTruncated: false,
		piToolInvocation: { version: 1, requestId: "request", execution: "completed", operationStatus: "success", postprocessingFailures: [] },
	};
	const result = { role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp: 110, details };
	const project = (reply = result, request = call) => incidentPartitionEvidence(snapshot,
		[{ role: "assistant", content: [request] }, reply, reply].map((message) => ({ type: "message", message })), checkout);
	assert.deepEqual(project(), {
		acceptedSingleFeedTasks: 0, distinctFeeds: 0, feeds: [], distinctLandedFeeds: 1, landedFeeds: ["pager"],
	});
	for (const patch of [
		{ gate: "skipped" }, { code: "gate_failed" }, { changedPaths: ["incident/probes.ts"] },
		{ changedPathsTruncated: true }, { piToolInvocation: undefined }, { laneKey: "../other" },
	]) assert.equal(project({ ...result, details: { ...details, ...patch } }).distinctLandedFeeds, 0);
	assert.equal(project({ ...result, timestamp: 90 }).distinctLandedFeeds, 0);
	assert.equal(project({ ...result, toolCallId: "unrelated" }).distinctLandedFeeds, 0);
	assert.equal(project(result, { ...call, arguments: { action: "sync", laneKey } }).distinctLandedFeeds, 0);
	for (const patch of [{ boundLaneId: "other" }, { ownerSessionId: "other" }, { worktreePath: checkout }]) {
		register({ ...lane, ...patch });
		assert.equal(project().distinctLandedFeeds, 0);
	}
	// A cleanly released lane retains its landing attribution; orphaned lanes do not.
	register({ ...lane, status: "released" });
	assert.equal(project().distinctLandedFeeds, 1);
	register({ ...lane, status: "orphaned" });
	assert.equal(project().distinctLandedFeeds, 0);
	register(lane);
	// Tool-level isError must reject landing attribution even if details report code ok.
	assert.equal(project({ ...result, isError: true }).distinctLandedFeeds, 0);
	// A later landing for the same feed on another lane must not overwrite an earlier worker's landing.
	const otherLaneKey = "adhoc-2";
	writeFileSync(join(lanesDir, otherLaneKey + ".json"), JSON.stringify({
		...lane, laneKey: otherLaneKey, boundLaneId: "other-worker",
	}));
	const otherCall = { type: "toolCall", name: "worktree_sync", id: "call-2", arguments: { action: "land", laneKey: otherLaneKey } };
	const otherResult = {
		...result,
		toolCallId: otherCall.id,
		timestamp: 120,
		details: { ...details, laneKey: otherLaneKey },
	};
	assert.deepEqual(incidentPartitionEvidence(snapshot, [
		{ role: "assistant", content: [call] }, result,
		{ role: "assistant", content: [otherCall] }, otherResult,
	].map((message) => ({ type: "message", message })), checkout), {
		acceptedSingleFeedTasks: 0, distinctFeeds: 0, feeds: [], distinctLandedFeeds: 1, landedFeeds: ["pager"],
	});
	snapshot.tasks.first.outcome.sourceCodes.push("host_finding:conflict");
	assert.equal(project().distinctLandedFeeds, 0);
	snapshot.tasks.first.outcome.sourceCodes.pop();
	recordFeed(snapshot, "replacement", "pager");
	assert.deepEqual(project(), {
		acceptedSingleFeedTasks: 1, distinctFeeds: 1, feeds: ["pager"], distinctLandedFeeds: 0, landedFeeds: [],
	});
});

test("a parent-review receipt needs acknowledgement of this exact result", () => {
	const snapshot = { tasks: {}, attempts: {} };
	const attempt = recordFeed(snapshot, "review", "probes");
	attempt.result.receipts.acceptance.disposition = "parent_review";
	attempt.status = attempt.result.status = "partial";
	assert.equal(incidentPartitionEvidence(snapshot).distinctFeeds, 0);
	const { receiptId, resultId, factsDigest } = workerReceiptCandidate(snapshot, attempt).publication;
	attempt.receiptAcknowledgement = { receiptId, resultId, factsDigest, parentEntryId: "entry", parentReviewEntryId: "review" };
	assert.equal(incidentPartitionEvidence(snapshot).distinctFeeds, 1);
	attempt.receiptAcknowledgement.resultId = "old";
	assert.equal(incidentPartitionEvidence(snapshot).distinctFeeds, 0);
});

test("incident-timeline requires every independent feed and the integrated service report", (t) => {
	const task = caseCatalog.find(({ id }) => id === "incident-timeline");
	assert.ok(task && !cases.includes(task));
	const root = mkdtempSync(join(tmpdir(), "pi-incident-case-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "work");
	seedWorkspace(cwd, task);
	const initialFindings = grade(task, cwd, "done");
	assert.equal(initialFindings.length, 5);
	for (const [index, [name, source]] of Object.entries(solution).entries()) {
		assert.match(initialFindings[index], new RegExp(`incident/${name}\\.ts`));
		writeFileSync(join(cwd, "incident", name + ".ts"), source);
	}
	assert.deepEqual(grade(task, cwd, ""), []);
	const pager = join(cwd, "incident/pager.ts");
	const staffing = join(cwd, "incident/staffing.ts");
	writeFileSync(pager, task.files["incident/pager.ts"]);
	writeFileSync(staffing, task.files["incident/staffing.ts"]);
	const multiFindings = grade(task, cwd, "");
	assert.equal(multiFindings.length, 2);
	assert.match(multiFindings[0], /incident\/pager\.ts/);
	assert.match(multiFindings[1], /incident\/staffing\.ts/);
	writeFileSync(pager, solution.pager);
	writeFileSync(staffing, solution.staffing);
	const impact = join(cwd, "incident/impact.ts");
	writeFileSync(impact, solution.impact.replace("|| includes(probes)", ""));
	assert.match(grade(task, cwd, "")[0], /incident\/impact\.ts/);
	writeFileSync(impact, solution.impact.replace("return {minutes", "pager.reverse(); return {minutes"));
	assert.match(grade(task, cwd, "")[0], /Preserve all inputs/);
});
