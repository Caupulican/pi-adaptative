// Offline observations only. No provider credentials, network requests or model calls.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { ENV_AGENT_DIR } from "../packages/coding-agent/src/config.ts";
import { planTrials, runGradedTask, summarize } from "./coding-eval/comparison.mjs";
import { caseCatalog, cases, grade } from "./coding-eval/corpus.mjs";
import { seedWorkspace, supervise } from "./coding-eval/driver.mjs";
import { SWARM_ARMS, SWARM_CEILINGS } from "./coding-eval/swarm-sizing.mjs";

function temporary(t) {
	const dir = mkdtempSync(join(tmpdir(), "pi-coding-eval-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function fixture(t, id) {
	const task = caseCatalog.find((c) => c.id === id);
	const cwd = join(temporary(t), "work");
	seedWorkspace(cwd, task);
	return { task, cwd };
}

const diagnosis = '{"file":"src/options.ts","operator":"||","effectiveRetries":4,"replacement":"??"}';

test("single-file grade requires behavior and the requested documentation", (t) => {
	const { cwd, task } = fixture(t, "slugify");
	assert.ok(grade(task, cwd, "Done").length);
	const body = String.raw`export function slugify(text: string) { return text.toLowerCase().replace(/[^\w\s]/g, "").replace(/\s+/g, "-"); }`;
	writeFileSync(join(cwd, "util.ts"), body);
	assert.ok(grade(task, cwd, "").length);
	writeFileSync(join(cwd, "util.ts"), "/** Slugify text. */\n" + body);
	assert.deepEqual(grade(task, cwd, ""), []);
	writeFileSync(join(cwd, "util.ts"), "/** Slugify text. */\n" + body.replace("/\\s+/g", "/\\s/g"));
	assert.ok(grade(task, cwd, "").length);
});

test("migration accepts semantic JSON, preserves zero and verifies the schema", (t) => {
	const { cwd, task } = fixture(t, "retry-migration");
	for (const name of Object.keys(task.files))
		writeFileSync(join(cwd, name), task.files[name].replaceAll('"retries"', '"maxRetries"'));
	const offline = join(cwd, "presets/offline.json");
	const original = readFileSync(offline, "utf8");
	writeFileSync(offline, original.replace('"maxRetries": 0', '"maxRetries": 3'));
	assert.match(grade(task, cwd, "accepted")[0], /offline/);
	writeFileSync(offline, original);
	assert.deepEqual(grade(task, cwd, ""), []);
	writeFileSync(join(cwd, "schema.json"), "{");
	assert.match(grade(task, cwd, "")[0], /schema/);
});

test("diagnosis requires the exact result and an unchanged checkout", (t) => {
	const { cwd, task } = fixture(t, "trace-override");
	assert.deepEqual(grade(task, cwd, diagnosis), []);
	assert.ok(grade(task, cwd, diagnosis.replace("4", "0")).length);
	writeFileSync(join(cwd, "src/job.ts"), "");
	assert.match(grade(task, cwd, diagnosis)[0], /unchanged/);
});

test("unexpected files, oversized fixtures and symlinked submissions fail grading", (t) => {
	const { cwd, task } = fixture(t, "slugify");
	const src = join(cwd, "util.ts");
	writeFileSync(join(cwd, "surprise"), "");
	assert.match(grade(task, cwd, "")[0], /unexpected/);
	rmSync(join(cwd, "surprise"));
	writeFileSync(src, "x".repeat(64 * 1024 + 1));
	assert.match(grade(task, cwd, "")[0], /readable fixture file util\.ts/);
	rmSync(src);
	symlinkSync(tmpdir(), src, "junction");
	assert.match(grade(task, cwd, "")[0], /unexpected/);
});

test("a false success claim gets one standardized correction, then an independent regrade", async (t) => {
	const { cwd, task } = fixture(t, "trace-override");
	const prompts = [];
	const observations = [];
	const result = await runGradedTask({
		task,
		turn(prompt) {
			prompts.push(prompt);
			return prompts.length === 1 ? "verified" : diagnosis;
		},
		assess: (answer) => grade(task, cwd, answer),
		maxCorrections: 1,
		observe: (data) => observations.push(data),
	});
	assert.equal(result, "accepted");
	assert.equal(prompts[0], task.prompt);
	assert.match(prompts[1], /Return the requested JSON/);
	assert.equal(observations.at(-1).corrections, 1);
	assert.deepEqual(observations.at(-1).submissions[1], { corrections: 1, findings: [] });
	assert.equal(observations.at(-1).submissions[0].findings.length, 1);
});

test("no correction budget preserves first-pass rejection; grader faults propagate", async () => {
	const input = { task: cases[0], turn: () => "success", assess: () => ["failed"], observe() {}, maxCorrections: 0 };
	assert.equal(await runGradedTask(input), "rejected");
	await assert.rejects(
		runGradedTask({
			...input,
			assess() {
				throw new Error("grader failure");
			},
		}),
		/grader failure/,
	);
});

test("order reverses for adjacent cases and within each repeated case", () => {
	const plan = planTrials(cases.slice(0, 3), 2);
	assert.equal(plan.length, 12);
	assert.equal(new Set(plan.map((p) => p.id)).size, 12);
	assert.deepEqual(
		plan.slice(0, 4).map((p) => p.arm),
		["direct", "auto", "auto", "direct"],
	);
	for (let i = 0; i < 6; i++) assert.notEqual(plan[i].arm, plan[i + 6].arm);
});

test("cost per acceptance charges failed work and withholds unknown or incomplete totals", () => {
	const plan = planTrials(cases.slice(0, 1), 2);
	const rows = plan.map((p) => ({
		...p,
		status: p.repetition === 1 ? "accepted" : "rejected",
		costUsd: p.repetition,
		elapsedMs: 20,
		corrections: p.repetition - 1,
		attempts: p.arm === "auto" ? [{ id: "worker" }] : [],
	}));
	const measured = summarize(plan, rows);
	assert.equal(measured.arms.direct.costUsdPerAccepted, 3);
	assert.equal(measured.arms.direct.elapsedMsPerAccepted, 40);
	assert.equal(measured.arms.auto.delegated, 2);
	assert.equal(measured.arms.direct.firstPass, 1);
	rows[2] = { ...rows[2], status: "timeout", costUsd: null };
	const partial = summarize(plan, rows.slice(0, 3));
	assert.equal(partial.complete, false);
	assert.equal(partial.arms.direct.pending, 1);
	assert.equal(partial.arms.direct.costUsdPerAccepted, null);
	assert.equal(partial.arms.auto.statusCounts.timeout, 1);
	assert.equal(partial.arms.auto.costUsdPerAccepted, null);
	assert.equal(partial.pairs.length, 1);
	assert.equal(summarize(plan, rows).pairs[1].costUsdDelta, null);
});

test("route accounting matches direct baselines, counts failed attempts and preserves uncertainty", () => {
	const plan = planTrials(cases.slice(0, 1), 4);
	const rows = plan.map((p) => ({
		...p,
		status: p.arm === "auto" && p.repetition > 2 ? "timeout" : "accepted",
		costUsd: p.repetition,
		elapsedMs: 100 * p.repetition,
		corrections: 0,
		attempts: p.arm === "auto" && p.repetition % 2 ? [{ id: "worker" }] : [],
		workerAttemptsComplete: true,
	}));
	const partial = summarize(plan, rows.slice(0, 3));
	assert.equal(partial.routingCohorts.withWorkers.auto.costUsdPerAccepted, null);
	assert.equal(partial.routingCohorts.withWorkers.auto.passAtK, null);
	assert.equal(partial.routingCohorts.withWorkers.auto.passAllK, null);
	assert.equal(partial.routingCohorts.withWorkers.auto.caseReliability.byCase[cases[0].id].passAtK, true);
	assert.equal(partial.routingCohorts.withWorkers.auto.caseReliability.byCase[cases[0].id].passAllK, null);
	assert.equal(partial.routingCohorts.withWorkers.direct.caseReliability.byCase[cases[0].id].passAllK, null);
	const provisionalWithTimeout = summarize(plan, rows.slice(0, 7));
	assert.equal(provisionalWithTimeout.complete, false);
	assert.equal(provisionalWithTimeout.routingCohorts.withWorkers.auto.caseReliability.byCase[cases[0].id].passAllK, false);
	assert.equal(provisionalWithTimeout.routingCohorts.withoutWorkers.auto.caseReliability.byCase[cases[0].id].passAtK, true);
	assert.equal(provisionalWithTimeout.routingCohorts.withoutWorkers.auto.caseReliability.byCase[cases[0].id].passAllK, null);
	assert.equal(partial.routingCohorts.withoutWorkers.direct.pending, 1);
	assert.equal(partial.routingCohorts.unknown.auto.planned, 0);
	assert.deepEqual(partial.pairedSummary.arms, { baseline: "direct", candidate: "auto" });
	const { pairs, routingCohorts: groups } = summarize(plan, rows);
	assert.deepEqual(pairs.map((p) => p.autoRoute), ["withWorkers", "withoutWorkers", "withWorkers", "unknown"]);
	assert.equal(groups.withWorkers.direct.costUsdPerAccepted, 2);
	assert.equal(groups.withWorkers.auto.costUsdPerAccepted, 4);
	assert.equal(groups.withWorkers.auto.elapsedMsPerAccepted, 400);
	assert.equal(groups.withoutWorkers.auto.firstPass, 1);
	assert.equal(groups.unknown.direct.knownCostUsd, 4);
	assert.equal(groups.unknown.auto.statusCounts.timeout, 1);
	assert.equal(pairs[0].autoWorkerAttempts, 1);
	assert.equal(pairs[0].autoWorkerAttemptsComplete, true);
	assert.equal(pairs[1].autoWorkerAttempts, 0);
	assert.equal(pairs[2].autoWorkerAttempts, 1);
	assert.equal(pairs[2].autoWorkerAttemptsComplete, false);
	assert.equal(pairs[3].autoWorkerAttempts, null);
	assert.equal(pairs[3].autoWorkerAttemptsComplete, false);
	const unknown = summarize(plan, rows.map((r) => r.arm === "auto" ? { ...r, attempts: undefined } : r));
	assert.equal(unknown.routingCohorts.unknown.auto.finished, 4);
	assert.equal(unknown.pairs[0].autoWorkerAttempts, null);
	assert.equal(unknown.pairs[0].autoWorkerAttemptsComplete, false);
	const unavailable = summarize(plan, rows.map((r) => ({ ...r, attempts: [], workerAttemptsComplete: false })));
	assert.equal(unavailable.pairs[0].autoRoute, "unknown");
	assert.equal(unavailable.pairs[0].autoWorkerAttempts, null);
	const legacy = summarize(plan, rows.map(({ workerAttemptsComplete, ...row }) => row));
	assert.equal(legacy.pairs[1].autoRoute, "unknown");
	assert.equal(legacy.pairs[1].autoWorkerAttempts, null);
	assert.equal(legacy.pairs[0].autoRoute, "withWorkers");
	const skillPlan = planTrials(cases.slice(0, 1), 1, ["baseline", "candidate"]);
	assert.equal(Object.hasOwn(summarize(skillPlan, []), "routingCohorts"), false);
});

test("the external deadline retains checkpoints from a stalled synthetic session and invalidates its partial price", async (t) => {
	const dir = temporary(t);
	const entry = join(dir, "fake.mjs");
	writeFileSync(
		entry,
		"process.send({ costUsd: 0.12, recordedApiEquivalentUsd: 0.12, corrections: 1, workerAttemptsComplete: true, workerConcurrencyComplete: true, workerGenerationComplete: true, workerGenerationCalls: 3, workerGenerationOverlapMs: 10, peakGeneratingWorkers: 2, peakRunningWorkers: 2, swarmTrace: { phase: \"settling\", waitingFor: [\"ledger\"] }, timingWindowMs: 100, firstWorkerRunningMs: 10, lastWorkerSettledMs: 80, afterWorkersMs: 20, workerOverlapMs: 50 }); setInterval(() => {}, 1000);",
	);
	const config = { ...planTrials(cases, 1)[0], timeoutMs: 1500, swarmSizing: true, workerCeiling: 0 };
	const checkpoints = [];
	const row = await supervise({
		config,
		task: cases[0],
		trialDir: join(dir, "trial"),
		signal: new AbortController().signal,
		checkpoint: (r) => checkpoints.push(r),
		entry,
	});
	assert.equal(row.status, "timeout");
	assert.equal(row.costUsd, null);
	assert.equal(row.recordedApiEquivalentUsd, 0.12);
	assert.equal(row.workerAttemptsComplete, false);
	assert.equal(row.workerConcurrencyComplete, false);
	assert.equal(row.workerGenerationComplete, false);
	assert.equal(row.workerGenerationCalls, null);
	assert.equal(row.peakGeneratingWorkers, null);
	assert.equal(row.peakRunningWorkers, null);
	assert.equal(row.workerGenerationOverlapMs, null);
	assert.deepEqual(row.swarmTrace.waitingFor, ["ledger"]);
	assert.equal(row.timingWindowMs, null);
	assert.equal(row.firstWorkerRunningMs, null);
	assert.equal(row.lastWorkerSettledMs, null);
	assert.equal(row.afterWorkersMs, null);
	assert.equal(row.workerOverlapMs, null);
	assert.equal(row.corrections, 1);
	assert.equal(checkpoints.length, 1);
});

async function runSdkStudy(t, { swarmSizing = false } = {}) {
	const home = temporary(t);
	const mock = join(home, "transport.mjs");
	const out = join(home, "result");
	const owner = join(home, "credentials");
	mkdirSync(owner);
	const model = "offline-fixture";
	const fakeURL = "http://127.0.0.1:1/v1";
	writeFileSync(
		join(owner, "models.json"),
		JSON.stringify({
			providers: {
				fixture: {
					api: "openai-completions",
					baseUrl: fakeURL,
					apiKey: "fixture-only",
					models: [
						{
							id: model,
							reasoning: true,
							thinkingLevelMap: { off: null, minimal: null, low: "low" },
							cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
						},
					],
				},
			},
		}),
	);
	const chunk = {
		id: "fixture",
		object: "chat.completion.chunk",
		model,
		created: 1,
		choices: [{ index: 0, delta: { role: "assistant", content: diagnosis }, finish_reason: "stop" }],
		usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
	};
	const slices = [
		{ id: "operator", instructions: "Inspect src/options.ts and report the fallback operator.", readOnly: true },
		{ id: "value", instructions: "Trace the zero retry input and report its effective value.", readOnly: true },
	];
	const workerCall = {
		...chunk,
		choices: [
			{
				index: 0,
				delta: {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: "call_fixture",
							type: "function",
							function: {
								name: "delegate",
								arguments: JSON.stringify({
									action: "start",
									instructions: "Inspect the retry count and report the effective value of zero.",
									...(swarmSizing ? { slices } : {}),
								}),
							},
						},
					],
				},
				finish_reason: "tool_calls",
			},
		],
	};
	writeFileSync(
		mock,
		`import { readFileSync } from "node:fs";
	import { setTimeout as delay } from "node:timers/promises";
	let dispatched = false;
	const slices = ${JSON.stringify(slices)};
	const arrived = new Set();
	const both = Promise.withResolvers();
	globalThis.fetch = async (request, options) => {
		const url = typeof request === "string" ? request : request.url ?? String(request);
		if (url !== ${JSON.stringify(fakeURL + "/chat/completions")}) throw new Error("Offline fixture rejected fetch");
		const requestSignal = options?.signal ?? (typeof request === "object" ? request?.signal : undefined);
		if (requestSignal?.aborted) throw requestSignal.reason ?? new DOMException("The operation was aborted.", "AbortError");
		const body = JSON.parse(options?.body ?? await request.text());
		const hasDelegate = body.tools?.some((tool) => tool.function?.name === "delegate") ?? false;
		const delegate = !dispatched && JSON.stringify(body.messages?.at(-1)).includes("A scheduled job configured") && hasDelegate;
		if (delegate) dispatched = true;
		const chunk = delegate ? ${JSON.stringify(workerCall)} : ${JSON.stringify(chunk)};
		const headers = { "Content-Type": "text/event-stream" };
		const event = (value) => "data: " + JSON.stringify(value) + "\\n\\n";
		const end = (value) => event(value) + "data: [DONE]\\n\\n";
		if (delegate || !${swarmSizing} || !dispatched || hasDelegate) return new Response(end(chunk), { headers });
		const userText = JSON.stringify(body.messages?.filter((m) => m.role === "user") ?? []);
		const slice = slices.find((s) => userText.includes(s.instructions));
		if (!slice) return new Response(end(chunk), { headers });
		const { workerCeiling } = JSON.parse(readFileSync(process.argv[2], "utf8"));
		const content = chunk.choices[0].delta.content;
		const first = { ...chunk, usage: undefined, choices: [{ index: 0, delta: { role: "assistant", content: content[0] }, finish_reason: null }] };
		chunk.choices[0].delta = { content: content.slice(1) };
		const stop = new AbortController();
		const signal = requestSignal ? AbortSignal.any([stop.signal, requestSignal]) : stop.signal;
		let opened = false;
		return new Response(new ReadableStream({
			async pull(controller) {
				signal.throwIfAborted();
				if (!opened) {
					opened = true;
					controller.enqueue(Buffer.from(event(first)));
					return;
				}
				// Both workers must consume their first delta before either stream can end.
				if (workerCeiling > 1) {
					arrived.add(slice.id);
					if (arrived.size === slices.length) both.resolve();
					const timer = setTimeout(() => both.reject(new Error("Missing sibling stream")), 15000);
					try { await both.promise; } finally { clearTimeout(timer); }
				}
				// Serial and overlapping generation intervals need distinct whole-millisecond endpoints.
				await delay(20, undefined, { signal });
				controller.enqueue(Buffer.from(end(chunk)));
				controller.close();
			},
			cancel() {
				stop.abort();
				both.resolve();
			},
		}, { highWaterMark: 0 }), { headers });
	};`,
	);
	const env = {
		PATH: process.env.PATH,
		HOME: home,
		USERPROFILE: home,
		SystemRoot: process.env.SystemRoot,
		[ENV_AGENT_DIR]: owner,
		// Share compiled modules across fresh SDK processes on Linux without sharing their session homes.
		NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE,
		NODE_OPTIONS: "--import=" + pathToFileURL(mock).href,
	};
	const run = await promisify(execFile)(
		process.execPath,
		[
			"--conditions=pi-source",
			"scripts/coding-eval/cli.mjs",
			...(swarmSizing ? ["--swarm-sizing"] : []),
			"--run",
			"--model",
			"fixture/" + model,
			"--case",
			"trace-override",
			"--timeout-ms",
			"90000",
			"--out",
			out,
		],
		{ env, timeout: swarmSizing ? 500000 : 200000 },
	).catch((error) => error);
	const reportPath = join(out, "report.json");
	assert.ok(existsSync(reportPath), run.stderr || run.message || "cli did not write report.json");
	const report = JSON.parse(readFileSync(reportPath, "utf8"));
	assert.deepEqual(
		report.trials.map((r) => r.status),
		Array(swarmSizing ? SWARM_ARMS.length : 2).fill("accepted"),
		JSON.stringify(report.trials),
	);
	assert.equal(run.code, undefined, run.stderr);
	const summaryStart = run.stdout.lastIndexOf("\n{\n") + 1;
	const summaryEnd = run.stdout.lastIndexOf("\n}") + 2;
	assert.deepEqual(JSON.parse(run.stdout.slice(summaryStart, summaryEnd)), report.arms,
		"stdout must print the same arm summaries as report.json");
	return report;
}

test("the normal command grades both SDK arms using an in-memory transport and retains model usage", async (t) => {
	const report = await runSdkStudy(t);
	assert.equal(report.trials[0].activeTools.includes("delegate"), false);
	assert.equal(report.trials[1].activeTools.includes("delegate"), true);
	assert.deepEqual(report.trials[0].attempts, []);
	assert.equal(report.trials[0].workerAttemptsComplete, true);
	assert.equal(report.pairs[0].directWorkerAttempts, 0);
	assert.equal(report.pairs[0].directWorkerAttemptsComplete, true);
	const auto = report.trials[1];
	assert.equal(auto.settings.workerDelegation.modelPins.default.thinkingLevel, "low");
	assert.equal(auto.foreground.thinking, "low");
	assert.match(auto.settings.worktreeSync.gateCommand, /^git diff --check [a-f0-9]{40,64}$/u);
	assert.equal(report.arms.auto.delegated, 1, JSON.stringify(auto));
	assert.ok(
		auto.models.some((m) => m.role === "subagent" && m.tokens > 0),
		JSON.stringify(auto),
	);
	assert.ok(auto.costUsd > report.trials[0].costUsd, JSON.stringify(auto));
	// The scripted worker provides the answer without inspecting the file it was assigned.
	// Pi retains that failed worker verdict and its spend even though the root answer passes.
	assert.equal(auto.attempts[0].status, "failed");
	assert.equal(auto.outcomes[0].status, "failed");
	assert.equal(auto.workerSpend.acceptedTasks, 0);
	assert.ok(auto.workerSpend.recordedUsd > 0);
	assert.ok(Math.abs(auto.costUsd - auto.models.reduce((sum, m) => sum + m.costUsd, 0)) < 1e-10);
	assert.ok(report.trials.every((r) => r.models.some((m) => m.role === "root" && m.tokens > 0)));
	assert.ok(report.arms.direct.costUsdPerAccepted > 0);
});

test("swarm SDK runs two slices serially at one and observes their overlap at higher ceilings", async (t) => {
	const report = await runSdkStudy(t, { swarmSizing: true });
	assert.equal(report.complete, true);
	assert.equal(report.scope.plannedTrials, SWARM_ARMS.length);
	assert.equal(report.scope.includesForegroundOnlyControl, true);
	assert.equal(report.scope.baselineArm, "direct");
	assert.equal(report.scope.secondaryBaselineArm, "workers-1");
	assert.deepEqual(report.trials.map((r) => r.workerCeiling), [0, ...SWARM_CEILINGS]);
	assert.deepEqual(report.trials.map((r) => r.arm), SWARM_ARMS);
	for (const row of report.trials) {
		const workers = row.arm === "direct" ? 0 : 2;
		const peak = Math.min(row.workerCeiling, workers);
		assert.equal(row.activeTools.includes("delegate"), workers > 0);
		assert.equal(row.activeTools.includes("assign"), workers > 0);
		assert.equal(row.activeTools.includes("worktree_sync"), workers > 0);
		if (workers === 0) assert.equal(row.activeTools.includes("plan"), false);
		assert.equal(row.settings.workerDelegation.enabled, workers > 0);
		if (workers) {
			assert.equal(row.settings.fleet.ceiling.running, row.workerCeiling);
			assert.equal(row.settings.fleet.ceiling.writers, row.workerCeiling);
		}
		assert.equal(row.workerAttemptsComplete, true);
		assert.equal(row.workerConcurrencyComplete, true, JSON.stringify(row));
		assert.equal(row.attempts.length, workers);
		assert.equal(row.swarmTrace.phase, "finished");
		assert.equal(row.swarmTrace.truncated, false);
		assert.ok(row.swarmTrace.transitions.some((e) => e.phase === "grading"));
		assert.equal(row.swarmTrace.transitions.filter((e) => e.status === "completed").length, workers);
		assert.equal(row.workerGenerationComplete, true, JSON.stringify(row));
		assert.equal(row.workerGenerationCalls, workers);
		assert.equal(row.peakGeneratingWorkers, peak, JSON.stringify(row));
		if (peak === 2) assert.ok(row.workerGenerationOverlapMs > 0, JSON.stringify(row));
		else assert.equal(row.workerGenerationOverlapMs, 0);
		assert.equal(row.peakRunningWorkers, peak, JSON.stringify(row));
		if (peak === 2) assert.ok(row.workerOverlapMs > 0, JSON.stringify(row));
		else assert.equal(row.workerOverlapMs, 0);
		assert.ok(row.timingWindowMs > 0 && row.timingWindowMs <= row.elapsedMs);
		assert.equal(report.arms[row.arm].peakRunningWorkers, peak);
		assert.equal(report.arms[row.arm].observedMoreConcurrencyThanLowerCeilings, row.workerCeiling === 2);
	}
	assert.equal(report.recommendation.workerCeiling, null);
	assert.equal(report.recommendation.applied, false);
});

test("cli help documents both opt-in cases offline", async () => {
	const { stdout } = await promisify(execFile)(process.execPath, [
		"--conditions=pi-source",
		"scripts/coding-eval/cli.mjs",
		"--help",
	]);
	assert.match(stdout, /inventory-reconciliation/);
	assert.match(stdout, /incident-timeline/);
});

test("cross-module repair requires adapters and reducer to agree across both replay orders", (t) => {
	const { cwd, task } = fixture(t, "event-adapters");
	for (const [name, fn, id, seq, status] of [
		["sources/build.ts", "buildEvent", "job", "attempt", 'e.ok ? "passed" : "failed"'],
		["sources/deploy.ts", "deployEvent", "target", "revision", "e.result"],
	])
		writeFileSync(
			join(cwd, name),
			`export const ${fn} = (e: any) => ({id:e.${id}, sequence:e.${seq}, status:${status}});`,
		);
	assert.match(grade(task, cwd, "")[0], /reducer/);
	writeFileSync(
		join(cwd, "state/latest.ts"),
		`export function latest(events: any[]) {
		const best = new Map(); for (const e of events) if (!best.has(e.id) || e.sequence > best.get(e.id).sequence) best.set(e.id, e);
		return Object.fromEntries([...best].map(([id,e]) => [id,e.status]));
	}`,
	);
	assert.deepEqual(grade(task, cwd, ""), []);
});

test("opt-in inventory grading checks each stream and their combined balance", (t) => {
	const { cwd, task } = fixture(t, "inventory-reconciliation");
	assert.ok(!cases.includes(task));
	assert.ok(grade(task, cwd, "done").length);
	for (const [name, key, include] of [
		["stock", "JSON.stringify([r.warehouse, r.sku])", "true"],
		["reservations", "r.id", 'r.state === "active"'],
		["shipments", "r.id", 'r.state === "shipped"'],
	]) {
		writeFileSync(join(cwd, "inventory", name + ".ts"), `export function ${name}(rows: any[]) {
			const selected = new Map();
			for (const r of [...rows].sort((a,b) => b.revision - a.revision)) {
				const key = ${key};
				if (!selected.has(key)) selected.set(key, r);
			}
			const out = Object.create(null);
			for (const r of selected.values()) if (${include}) out[r.sku] = (out[r.sku] ?? 0) + r.quantity;
			return out;
		}`);
	}
	assert.ok(grade(task, cwd, "").length);
	const reducer = join(cwd, "inventory/reconcile.ts");
	const solution = `export function reconcile(...streams: Record<string,number>[]) {
		const out = Object.create(null);
		for (const sku of new Set(streams.flatMap(s => Object.keys(s)))) {
			const [onHand, reserved, shipped] = streams.map(s => Object.hasOwn(s, sku) ? s[sku] : 0);
			const balance = onHand - reserved - shipped;
			out[sku] = {onHand, reserved, shipped, available: Math.max(0,balance), shortage: Math.max(0,-balance)};
		}
		return out;
	}`;
	writeFileSync(reducer, solution);
	assert.deepEqual(grade(task, cwd, ""), []);
	writeFileSync(reducer, solution.replace("return out", "delete streams[0].a; return out"));
	assert.ok(grade(task, cwd, "").length);
	writeFileSync(reducer, solution.replace("Math.max(0,-balance)", "0"));
	assert.ok(grade(task, cwd, "").length);
});

test("native file search loads without inspecting sockets and restores Node's setting on failure", async (t) => {
	if (process.platform !== "linux" || typeof process.report?.excludeNetwork !== "boolean") {
		t.skip("Node Linux network-report switch required");
		return;
	}
	const { loadAvailableFffNodePackage } = await import("../packages/coding-agent/src/utils/fff-node-install.ts");
	const original = process.report.excludeNetwork;
	const seen = [];
	try {
		for (const initial of [false, true]) {
			process.report.excludeNetwork = initial;
			const module = loadAvailableFffNodePackage([
				() => {
					seen.push(process.report.excludeNetwork);
					throw new Error("fixture load failure");
				},
				() => {
					seen.push(process.report.excludeNetwork);
					return "fixture module";
				},
			]);
			assert.equal(module, "fixture module");
			assert.equal(process.report.excludeNetwork, initial);
		}
		assert.deepEqual(seen, [true, true, true, true]);
	} finally {
		process.report.excludeNetwork = original;
	}
});

test("edit receipts expose a changed blank ending while preserving literal source", async () => {
	const { editEndingNotice } = await import("../packages/coding-agent/src/core/tools/edit-diff.ts");
	assert.match(editEndingNotice("before\n", "after\n\n"), /2 consecutive line breaks \(previously 1\)/);
	assert.match(editEndingNotice("before\n\n\n", "after\n\n"), /previously 3/);
	assert.equal(editEndingNotice("before\n", "after\n"), "");
	assert.equal(editEndingNotice("before\n\n", "after\n\n"), "");
});

test("summarize reports pass@k, pass^k, incomplete-case passAllK null, and pairedSummary", () => {
	const plan = planTrials(cases.slice(0, 3), 2, ["baseline", "candidate"]);
	const [caseA, caseB, caseC] = cases.slice(0, 3).map((c) => c.id);
	const rows = [];
	for (const trial of plan) {
		// Case A: baseline accepts 2/2, candidate rejects 2/2 (regression x2).
		// Case B: baseline rejects 2/2, candidate accepts 1/2 (pass@k=true, passAllK=false, win x1, tie x1).
		// Case C: only rep 1 finished for both arms (incomplete => passAllK=null); both accepted (tie x1).
		if (trial.caseId === caseC && trial.repetition === 2) continue;
		let status = "rejected";
		if (trial.caseId === caseA && trial.arm === "baseline") status = "accepted";
		if (trial.caseId === caseB && trial.arm === "candidate" && trial.repetition === 1) status = "accepted";
		if (trial.caseId === caseC) status = "accepted";
		rows.push({
			...trial,
			status,
			costUsd: 0.01,
			elapsedMs: 100,
			corrections: 0,
			attempts: [],
		});
	}

	const summary = summarize(plan, rows);
	assert.equal(summary.complete, false);
	assert.equal(summary.arms.baseline.passAtK, null);
	assert.equal(summary.arms.baseline.passAllK, null);
	assert.equal(summary.arms.baseline.caseReliability.plannedCases, 3);
	assert.equal(summary.arms.baseline.caseReliability.caseCount, 3);
	assert.equal(summary.arms.baseline.caseReliability.completeCaseCount, 2);
	assert.equal(summary.arms.baseline.caseReliability.settledAtK, 3);
	assert.equal(summary.arms.baseline.caseReliability.settledAllK, 2);
	assert.equal(summary.arms.baseline.caseReliability.byCase[caseA].passAllK, true);
	assert.equal(summary.arms.baseline.caseReliability.byCase[caseB].passAtK, false);
	assert.equal(summary.arms.baseline.caseReliability.byCase[caseC].passAtK, true);
	assert.equal(summary.arms.baseline.caseReliability.byCase[caseC].passAllK, null);

	assert.equal(summary.arms.candidate.passAtK, null);
	assert.equal(summary.arms.candidate.passAllK, null);
	assert.equal(summary.arms.candidate.caseReliability.plannedCases, 3);
	assert.equal(summary.arms.candidate.caseReliability.settledAtK, 3);
	assert.equal(summary.arms.candidate.caseReliability.settledAllK, 2);
	assert.equal(summary.arms.candidate.caseReliability.byCase[caseB].passAtK, true);
	assert.equal(summary.arms.candidate.caseReliability.byCase[caseB].passAllK, false);
	assert.equal(summary.arms.candidate.caseReliability.byCase[caseC].passAtK, true);
	assert.equal(summary.arms.candidate.caseReliability.byCase[caseC].passAllK, null);

	assert.deepEqual(summary.pairedSummary, {
		arms: { baseline: "baseline", candidate: "candidate" },
		compared: 5,
		candidateWins: 1,
		baselineWins: 2,
		ties: 2,
		winRate: 1 / 5,
		regressions: 2,
	});

	// Incomplete case with 1 rejection already settles passAllK=false while passAtK stays null.
	const oneFailPlan = planTrials(cases.slice(0, 1), 2, ["baseline", "candidate"]);
	const [singleId] = cases.slice(0, 1).map((c) => c.id);
	const oneFailRows = oneFailPlan
		.filter((trial) => trial.repetition === 1)
		.map((trial) => ({
			...trial,
			status: "rejected",
			costUsd: 0.01,
			elapsedMs: 100,
			corrections: 0,
			attempts: [],
		}));
	const oneFailSummary = summarize(oneFailPlan, oneFailRows);
	assert.equal(oneFailSummary.arms.baseline.caseReliability.byCase[singleId].passAtK, null);
	assert.equal(oneFailSummary.arms.baseline.caseReliability.byCase[singleId].passAllK, false);
	assert.equal(oneFailSummary.arms.candidate.caseReliability.byCase[singleId].passAtK, null);
	assert.equal(oneFailSummary.arms.candidate.caseReliability.byCase[singleId].passAllK, false);
	assert.deepEqual(oneFailSummary.pairedSummary.arms, { baseline: "baseline", candidate: "candidate" });
});

test("live evaluation rejects known unavailable account models before launching any trial", async () => {
	const { evaluationModel, preflightEvaluationModels } = await import("./coding-eval/model-access.mjs");
	const model = { provider: "openai-codex", id: "offered" };
	let authed = true;
	const registry = { find: (provider, id) => provider === model.provider && id === model.id ? model : undefined, hasConfiguredAuth: () => authed };
	let availability = "unavailable";
	const calls = [];
	const accounts = {
		ready: async (...args) => { calls.push(args); },
		availability: () => availability,
		unavailableReason: () => "private provider diagnostic",
	};
	const config = { model: "openai-codex/offered", candidates: ["openai-codex/offered"], hostedOnly: true };
	await assert.rejects(preflightEvaluationModels(config, "unused", registry, accounts), (error) => {
		assert.match(error.message, /unavailable on the configured account/);
		assert.equal(error.message.includes("private provider diagnostic"), false);
		return true;
	});
	assert.deepEqual(calls, [[undefined, "openai-codex", true]]);
	for (availability of ["unknown", "available"]) await preflightEvaluationModels(config, "unused", registry, accounts);
	assert.throws(() => evaluationModel(registry, "openai-codex/missing", false), /missing credentials/);
	assert.throws(() => evaluationModel(registry, "malformed-without-slash", false), /provider\/model/);
	assert.throws(() => evaluationModel(registry, "", false), /provider\/model/);
	authed = false;
	const before = calls.length;
	await assert.rejects(preflightEvaluationModels(config, "unused", registry, accounts), /missing credentials/);
	assert.equal(calls.length, before);
});

test("an unavailable route leaves the evaluation output absent while its preview stays offline", async (t) => {
	const home = temporary(t);
	const owner = join(home, "owner");
	mkdirSync(owner);
	const out = join(home, "results");
	const mock = join(home, "reject-network.mjs");
	writeFileSync(mock, 'globalThis.fetch = () => { throw new Error("Unexpected network access"); };');
	const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot,
		[ENV_AGENT_DIR]: owner, NODE_OPTIONS: "--import=" + pathToFileURL(mock).href };
	const args = ["--conditions=pi-source", "scripts/coding-eval/cli.mjs", "--model", "fixture/missing", "--case", "trace-override", "--out", out];
	const { stdout } = await promisify(execFile)(process.execPath, args, { env });
	assert.equal(JSON.parse(stdout).config.model, "fixture/missing");
	await assert.rejects(promisify(execFile)(process.execPath, [...args, "--run"], { env }), (error) => {
		assert.match(error.stderr, /Model unavailable or missing credentials/);
		assert.equal(error.stderr.includes("Unexpected network access"), false);
		return true;
	});
	assert.throws(() => readFileSync(join(out, "plan.json")), { code: "ENOENT" });
});

test("cli rejects empty --project without skill mode and whitespace --out with --run", async () => {
	await assert.rejects(promisify(execFile)(process.execPath, [
		"--conditions=pi-source", "scripts/coding-eval/cli.mjs", "--project", "",
	]), (error) => {
		assert.match(error.stderr, /--project requires a skill comparison/);
		return true;
	});
	await assert.rejects(promisify(execFile)(process.execPath, [
		"--conditions=pi-source", "scripts/coding-eval/cli.mjs", "--run", "--model", "fixture/model", "--out", "   ",
	]), (error) => {
		assert.match(error.stderr, /--run requires --model and --out/);
		return true;
	});
});
