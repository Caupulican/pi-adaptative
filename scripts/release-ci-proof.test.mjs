import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createRequire } from "node:module";
import { journeyShard, regressionPlan } from "./lib/regression-plan.mjs";
import { hasCompleteCiMatrix, hasFullBaseMatrix, requireCiProof, requireReleaseCiProof } from "./release-ci-proof.mjs";

import { requireFullBaseCi } from "./release-base-ci.mjs";
import { ReleaseRaceError } from "./release-recovery.mjs";
import { completeCiJobs } from "./test-fixtures/release-ci-jobs.mjs";

test("pushes cover the full union on Linux and native Windows journeys, releases cover both in full", () => {
	const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
	const { parse } = createRequire(new URL("../packages/coding-agent/package.json", import.meta.url))("yaml");
	const workflow = parse(read(".github/workflows/ci.yml"));
	assert.equal(workflow.on.workflow_dispatch.inputs.full_suite.type, "boolean");
	assert.match(workflow.concurrency.group, /inputs\.full_suite/);
	const job = workflow.jobs["build-check"];
	const { platform, suite } = job.strategy.matrix;
	assert.match(suite, /inputs\.release_verification == true/);
	const [full, push] = [...suite.matchAll(/'(\[.*?\])'/g)].map(match => JSON.parse(match[1]));
	const jobs = suites => platform.flatMap(label => suites
		.map(name => (name.includes("/") ? "Harness journeys " : "") + name + " (" + label + ")"));
	assert.deepEqual(jobs(full).sort(), completeCiJobs().map(({ name }) => name).sort());
	assert.deepEqual(jobs(push).sort(), [
		"Build, check (ubuntu-latest)", "Build, check (windows-latest)",
		"Harness journeys 1/2 (ubuntu-latest)", "Harness journeys 1/2 (windows-latest)",
		"Harness journeys 2/2 (ubuntu-latest)", "Harness journeys 2/2 (windows-latest)",
	]);

	const { scripts } = JSON.parse(read("package.json"));
	const { composition } = JSON.parse(read("contracts.json"));
	const plan = (mode) => regressionPlan(scripts, composition, mode);
	const steps = new Map(job.steps.map(step => [step.name, step]));
	const command = name => steps.get(name).run.split(" ").at(-1);
	assert.deepEqual(plan(command("SDK and CLI regressions")).node, plan("--providers").node);
	const run = steps.get("Harness journeys").run;
	assert.match(run, /runner.os == 'Windows' && endsWith\(matrix.suite, '\/2'\) && '--ci-windows' \|\| '--ci'/);
	const shardMode = "--ci";
	const ordinary = [...new Set([...composition, ...plan("--providers").files])].sort();
	for (const suites of [full, push]) {
		const shards = suites.filter(name => name.includes("/")).map(shard => journeyShard(plan(shardMode).files, shard, shardMode));
		assert.deepEqual(shards.flat().sort(), ordinary);
		for (const files of shards) assert.equal(files.filter(file => file.includes("/harness-interactions")).length, 4 / shards.length);
		for (const prefix of ["packages/ai/", "packages/tui/"]) {
			assert.equal(shards.filter(files => files.some(file => file.startsWith(prefix))).length, 1, prefix);
		}
	}
	const native = plan("--ci-windows").files;
	const halves = push.filter(name => name.includes("/")).map(shard => journeyShard(native, shard, "--ci-windows"));
	assert.deepEqual(halves.flat().sort(), [...native].sort());
	for (const files of halves) assert.equal(files.filter(file => file.includes("/harness-interactions")).length, 2);
	for (const bad of [undefined, "1/4"]) assert.throws(() => journeyShard(native, bad, "--ci-windows"), /PI_JOURNEY_SHARD/);
	assert.ok(native.length < ordinary.length && native.every(file => ordinary.includes(file)));
	for (const test of ["harness-interactions", "continuous-chat-scheduler-win32-ebusy", "crash-durability-and-ci-dedupe"])
		assert.ok(native.includes("packages/coding-agent/test/" + test + ".test.ts"), test);

	const performance = scripts["check:performance-regressions"].split(" && ").flatMap(command => {
		const [, , , workspace, , , , ...files] = command.split(" ");
		return files.map(file => workspace + "/" + file);
	});
	const all = [...ordinary, ...plan(command("Performance regressions")).files];
	assert.deepEqual(all.sort(), [...new Set([...ordinary, ...performance])].sort());
	for (const bad of [undefined, "0/4", "5/4", "1/3", "bad"])
		assert.throws(() => journeyShard(ordinary, bad, shardMode), /PI_JOURNEY_SHARD/);
});

test("full matrix proof rejects each missing, duplicate, pending or skipped job and skipped test step", () => {
	const complete = completeCiJobs();
	assert.equal(hasCompleteCiMatrix(complete), true);
	for (let index = 0; index < complete.length; index++) {
		assert.equal(hasCompleteCiMatrix(complete.filter((_, i) => i !== index)), false);
		assert.equal(hasCompleteCiMatrix([...complete, complete[index]]), false);
		for (const patch of [{ status: "in_progress" }, { conclusion: "skipped" }, { steps: [] }]) {
			assert.equal(hasCompleteCiMatrix(complete.map((job, i) => i === index ? { ...job, ...patch } : job)), false);
		}
	}
	assert.equal(hasCompleteCiMatrix(Array.from({ length: complete.length }, () => complete[0])), false);
});

test("release proof rejects each missing, duplicated or unsuccessful check on either platform", () => {
	const complete = completeCiJobs();
	for (const job of complete) {
		for (const step of job.steps) {
			const rest = job.steps.filter((other) => other !== step);
			for (const results of [[], [step, step], ...["skipped", "failure", null].map((conclusion) => [{ ...step, conclusion }])]) {
				const jobs = complete.map((other) => other === job ? { ...job, steps: [...rest, ...results] } : other);
				assert.equal(hasCompleteCiMatrix(jobs), false, `${job.name} / ${step.name} / ${JSON.stringify(results)}`);
			}
		}
	}
});

test("proof binds successful runs to the requested SHA and examines the complete jobs from one run", () => {
	const sha = "a".repeat(40);
	const complete = completeCiJobs();
	const run = { headSha: sha, databaseId: 1, status: "completed", conclusion: "success" };
	const calls = [];
	const read = (command, args) => {
		calls.push([command, args]);
		return JSON.stringify(args[1] === "list" ? [{ ...run, databaseId: 2 }, run] : { jobs: args[2] === "1" ? complete : complete.slice(0, 1) });
	};
	assert.equal(requireCiProof(sha, "owner/repo", read), 1);
	assert.equal(calls.length, 3);
	for (const bad of [{ headSha: "b".repeat(40) }, { status: "in_progress" }, { conclusion: "failure" }]) {
		assert.throws(() => requireCiProof(sha, "owner/repo", (_command, args) => JSON.stringify(args[1] === "list" ? [{ ...run, ...bad }] : { jobs: complete })), /complete/);
	}
});

test("an older full matrix cannot override a newer failure or pending retry", () => {
	const sha = "e".repeat(40);
	const old = { headSha: sha, databaseId: 1, status: "completed", conclusion: "success" };
	for (const patch of [{ conclusion: "failure" }, { status: "in_progress", conclusion: null }]) {
		const runs = [{ ...old, databaseId: 2, ...patch }, old];
		const read = (_command, args) => JSON.stringify(args[1] === "list" ? runs : { headSha: sha, jobs: completeCiJobs() });
		assert.throws(() => requireCiProof(sha, "owner/repo", read), /no current successful complete/);
	}
});

test("an incomplete success cannot reach past a failed or pending run for matrix proof", () => {
	const sha = "e".repeat(40);
	const old = { headSha: sha, databaseId: 1, status: "completed", conclusion: "success", event: "push" };
	const newest = { ...old, databaseId: 3 };
	for (const [patch, blocks] of [
		[{ conclusion: "failure" }, true],
		[{ status: "in_progress", conclusion: null }, true],
		[{ status: "queued", conclusion: null }, true],
		[{ conclusion: "cancelled" }, false],
		[{ conclusion: "failure", event: "pull_request" }, false],
		[{ conclusion: "failure", headSha: "f".repeat(40) }, false],
	]) {
		const runs = [newest, { ...old, databaseId: 2, ...patch }, old];
		const viewed = [];
		const read = (_command, args) => {
			if (args[1] === "list") return JSON.stringify(runs);
			viewed.push(args[2]);
			return JSON.stringify({ headSha: sha, jobs: args[2] === "3" ? completeCiJobs().slice(0, 1) : completeCiJobs() });
		};
		const prove = () => requireCiProof(sha, "owner/repo", read);
		if (blocks) assert.throws(prove, /no current successful complete/);
		else assert.equal(prove(), 1);
		assert.deepEqual(viewed, blocks ? ["3"] : ["3", "1"], JSON.stringify(patch));
	}
});

test("release proof accepts the tag workflow quality-gate jobs when ci.yml has no run", () => {
	const sha = "c".repeat(40);
	const jobs = completeCiJobs().map((job) => ({ ...job, name: `quality-gate / ${job.name}` }));
	const calls = [];
	const read = (_command, args) => {
		calls.push(args[1]);
		if (args[1] === "view") return JSON.stringify({ headSha: sha, jobs });
		return JSON.stringify([]);
	};
	assert.equal(requireCiProof(sha, "owner/repo", read, "99"), 99);
	assert.deepEqual(calls, ["view"]);
});

test("a caller run for another SHA is not proof and an empty ci.yml list still fails", () => {
	const sha = "c".repeat(40);
	const read = (_command, args) => JSON.stringify(args[1] === "view"
		? { headSha: "d".repeat(40), jobs: completeCiJobs() }
		: []);
	assert.throws(() => requireCiProof(sha, "owner/repo", read, "99"), /complete/);
});

test("release proof examines the exact tagged SHA", () => {
	const sha = "a".repeat(40);
	const complete = completeCiJobs();
	const read = (command, args) => {
		assert.equal(command, "gh");
		if (args[1] === "list") {
			assert.equal(args[args.indexOf("--commit") + 1], sha);
			return JSON.stringify([{ headSha: sha, databaseId: 1, status: "completed", conclusion: "success" }]);
		}
		return JSON.stringify({ jobs: complete });
	};
	assert.equal(requireReleaseCiProof(sha, "owner/repo", read), 1);
});

test("release preparation acquires full parent evidence once, promotion can only reuse it", () => {
	const sha = "a".repeat(40);
	const other = "b".repeat(40);
	const push = { headSha: sha, databaseId: 1, event: "push", status: "completed", conclusion: "success" };
	const full = { ...push, databaseId: 2, event: "workflow_dispatch" };
	const pending = { ...full, status: "in_progress", conclusion: null };
	const base = completeCiJobs().map(job => ({
		...job,
		steps: job.steps.filter(step => !/^(Performance regressions|Dependency )/.test(step.name)),
	}));
	assert.ok(hasFullBaseMatrix(base));
	assert.equal(hasCompleteCiMatrix(base), false);
	function scenario({ lag = 0, before = [push], after = [full, push], jobs = base, headSha = sha, lost = false } = {}) {
		const calls = [];
		const gh = args => {
			const command = args[0] === "api" ? "dispatch" : args[1];
			calls.push(command);
			if (command === "list") {
				assert.equal(args[args.indexOf("--commit") + 1], sha);
				if (lag-- > 0) return "[]";
				return JSON.stringify(calls.includes("watch") ? after : before);
			}
			if (command === "dispatch") {
				assert.ok(args.includes("ref=main") && args.includes("inputs[full_suite]=true"));
				if (lost) throw Error("lost reply");
				return JSON.stringify({ workflow_run_id: 2 });
			}
			if (command === "watch" && args[2] === "1") {
				assert.ok(args.includes("--exit-status"));
				return;
			}
			if (args[2] === "3" && command === "view") return JSON.stringify({ ...full, jobs: base.slice(0, 1) });
			assert.equal(args[2], "2");
			if (command === "view") return JSON.stringify({ ...full, headSha, jobs });
			assert.equal(command, "watch");
			assert.ok(args.includes("--exit-status"));
		};
		return { calls, prove: (prepare = false) => requireFullBaseCi(sha, "example/pi", { gh, prepare, wait: () => calls.push("wait") }) };
	}
	const fresh = scenario();
	assert.equal(fresh.prove(true), 2);
	assert.deepEqual(fresh.calls, ["list", "dispatch", "view", "watch", "list", "view"]);
	const existing = scenario({ before: [full, push] });
	assert.equal(existing.prove(), 2);
	assert.deepEqual(existing.calls, ["list", "view"]);
	const laterLean = { ...full, databaseId: 3 };
	assert.equal(scenario({ before: [laterLean, full, push] }).prove(), 2);
	assert.throws(() => scenario({ before: [laterLean, { ...full, conclusion: "failure" }, full, push] }).prove(), /no current/);
	const waiting = scenario({ before: [pending, push] });
	assert.equal(waiting.prove(true), 2);
	assert.equal(waiting.calls.includes("dispatch"), false);
	const pendingPush = { ...push, status: "in_progress", conclusion: null };
	const restarted = scenario({ before: [pendingPush], after: [full, push] });
	assert.equal(restarted.prove(true), 2);
	assert.deepEqual(restarted.calls, ["list", "watch", "list", "view"]);
	const delayed = scenario({ lag: 1, before: [pendingPush] });
	assert.equal(delayed.prove(true), 2);
	assert.deepEqual(delayed.calls, ["list", "wait", "list", "watch", "list", "view"]);
	const missing = scenario({ before: [] });
	assert.throws(() => missing.prove(true), /has no run/);
	assert.equal(missing.calls.filter(call => call === "wait").length, 5);
	assert.equal(missing.calls.includes("dispatch"), false);
	const promote = scenario({ before: [pendingPush, full] });
	assert.throws(() => promote.prove(), /is in_progress/);
	assert.deepEqual(promote.calls, ["list"]);
	const lean = scenario();
	assert.throws(() => lean.prove(), /Refusing to tag/);
	assert.deepEqual(lean.calls, ["list"]);
	const moved = scenario({ headSha: other });
	assert.throws(() => moved.prove(true), ReleaseRaceError);
	assert.equal(moved.calls.includes("watch"), false);
	const lost = scenario({ lost: true });
	assert.throws(() => lost.prove(true), /lost reply/);
	assert.deepEqual(lost.calls, ["list", "dispatch"]);
	for (const options of [
		{ after: [{ ...full, conclusion: "failure" }, push] },
		{ after: [full, { ...push, conclusion: "failure" }] },
		{ after: [{ ...full, databaseId: 3 }, full, push] },
		{ after: [{ ...full, headSha: other }, push] },
		{ jobs: base.slice(0, -1) },
	]) assert.throws(() => scenario(options).prove(true), /not releasable|did not prove/);
});
