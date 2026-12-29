#!/usr/bin/env node
/**
 * Machine-model checks, the kernel model checker (D3). The models are plain data: the remote-job delivery model in
 * core/remote and the kernel vocabulary in kernel/machine-model*.ts. Modes:
 *
 *   node --conditions=pi-source scripts/check-machine-models.mjs --static [model name]
 *       shape, coverage and symbols, then a bounded search of the real model (invariants, deadlocks, liveness) under
 *       reduced budgets (check:static)
 *   node --conditions=pi-source scripts/check-machine-models.mjs --changed
 *       static checks on models whose covered paths or model sources changed in git
 *   node --conditions=pi-source scripts/check-machine-models.mjs --check [--explore] [model name]
 *       static checks plus full charts (when checking all models). CI adds --explore so the charts and exhaustive checks
 *       share one graph.
 *   node --conditions=pi-source scripts/check-machine-models.mjs --explore [model name]
 *       exhaustive search of the real model at full bounds, the projection, and every variant (CI only)
 *
 * The models are imported from source, and the kernel imports workspace packages: `--conditions=pi-source` resolves those
 * to their sources too, so the check needs no build and never reads a `dist` that lags behind the sources.
 *
 * --explore fails when the search is not exhausted, when the real model breaks an invariant, deadlocks, or fails a liveness
 * property, when a declared action or crash never fires (so no model is vacuous), when the machine projection is ambiguous, and
 * when a variant does not break the property that names it, or breaks a property no cascade allows. A variant's deadlock is
 * printed, not failed: it is the stall of the property the variant names (spec 4.3).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { checkWorkers } from "./lib/check-workers.mjs";
import { checkCharts } from "./machine-charts.mjs";
import { collectChangedPaths, repoRoot as root } from "./lib/cli-flags.mjs";
import {
	BACKGROUND_TOOL_TASK_CASCADES,
	backgroundToolTaskModel,
} from "../packages/coding-agent/src/core/background-tool-task-model.ts";
import {
	CACHE_CUSTODY_CASCADES,
	cacheCustodyModel,
} from "../packages/coding-agent/src/core/context/cache-custody-model.ts";
import {
	CONTINUOUS_CHAT_SPEND_CASCADES,
	continuousChatSpendModel,
} from "../packages/coding-agent/src/core/memory/continuous-chat-spend-model.ts";
import { ordinaryWorkStopModel } from "../packages/coding-agent/src/core/ordinary-work-model.ts";
import {
	PROVIDER_ADMISSION_CASCADES,
	providerAdmissionModel,
} from "../packages/coding-agent/src/core/provider-admission/provider-admission-model.ts";
import {
	DELIVERY_CASCADES,
	remoteJobDeliveryModel,
} from "../packages/coding-agent/src/core/remote/remote-job-delivery-model.ts";
import {
	HARNESS_COMPOSITION_CASCADES,
	harnessCompositionModel,
} from "../packages/coding-agent/src/kernel/harness-composition-model.ts";
import { OUTBOX_CASCADES, outboxIdempotencyModel } from "../packages/coding-agent/src/kernel/outbox-model.ts";
import {
	SESSION_BUNDLE_CASCADES,
	sessionBundleLifecycleModel,
} from "../packages/coding-agent/src/kernel/session/session-bundle-lifecycle-model.ts";
import {
	BOUND_DELIVERY_LIFECYCLE_CASCADES,
	boundDeliveryLifecycleModel,
} from "../packages/coding-agent/test/models/bound-delivery-lifecycle-model.ts";
import {
	POLICY_RELOAD_AUTHORITY_CASCADES,
	policyReloadAuthorityModel,
} from "../packages/coding-agent/test/models/policy-reload-authority-model.ts";
import {
	RESPONSIBILITY_OBLIGATION_CASCADES,
	responsibilityObligationModel,
} from "../packages/coding-agent/test/models/responsibility-obligation-model.ts";
import {
	SESSION_REPLACEMENT_SHUTDOWN_CASCADES,
	sessionReplacementShutdownModel,
} from "../packages/coding-agent/test/models/session-replacement-shutdown-model.ts";
import { exploreGraph, summarizeModel } from "../packages/coding-agent/src/kernel/machine-model-explore.ts";
import { checkLiveness, livenessShapeFailures } from "../packages/coding-agent/src/kernel/machine-model-liveness.ts";
import { crashLabel, modelShapeFailures, projectMachine } from "../packages/coding-agent/src/kernel/machine-model.ts";

const USAGE =
	"usage: check-machine-models.mjs --static|--explore [model name] or --check [--explore] [model name] or --changed";

function parseCliArgs(argv) {
	if (parentPort) {
		return {
			mode: "--explore",
			modelName: workerData.kind === "pool" ? undefined : workerData.model,
			charts: workerData.charts,
			exhaustive: true,
		};
	}
	const [mode, ...rest] = argv;
	if (mode === "--changed") {
		if (rest.length > 0) return null;
		return { mode, modelName: undefined, charts: false, exhaustive: false };
	}
	if (mode === "--check") {
		let exhaustive = false;
		let modelName;
		for (const arg of rest) {
			if (arg === "--explore" && !exhaustive) exhaustive = true;
			else if (!arg.startsWith("--") && modelName === undefined) modelName = arg;
			else return null;
		}
		return { mode, modelName, charts: modelName === undefined, exhaustive };
	}
	if (mode === "--static" || mode === "--explore") {
		if (rest.length > 1 || (rest[0]?.startsWith("--"))) return null;
		return { mode, modelName: rest[0], charts: false, exhaustive: mode === "--explore" };
	}
	return null;
}

const parsedArgs = parseCliArgs(process.argv.slice(2));
if (!parsedArgs) {
	console.error(USAGE);
	process.exit(2);
}
const { mode, modelName, charts, exhaustive } = parsedArgs;

const sourceRoot = join(root, "packages/coding-agent/src");

/** Every model this script checks, with the properties a variant may break beyond its own. */
const MODELS = [
	{ spec: remoteJobDeliveryModel, cascades: DELIVERY_CASCADES, file: "packages/coding-agent/src/core/remote/remote-job-delivery-model.ts" },
	{ spec: ordinaryWorkStopModel, cascades: {}, file: "packages/coding-agent/src/core/ordinary-work-model.ts" },
	{ spec: outboxIdempotencyModel, cascades: OUTBOX_CASCADES, file: "packages/coding-agent/src/kernel/outbox-model.ts" },
	{ spec: continuousChatSpendModel, cascades: CONTINUOUS_CHAT_SPEND_CASCADES, file: "packages/coding-agent/src/core/memory/continuous-chat-spend-model.ts" },
	{ spec: sessionBundleLifecycleModel, cascades: SESSION_BUNDLE_CASCADES, file: "packages/coding-agent/src/kernel/session/session-bundle-lifecycle-model.ts" },
	{ spec: cacheCustodyModel, cascades: CACHE_CUSTODY_CASCADES, file: "packages/coding-agent/src/core/context/cache-custody-model.ts" },
	{ spec: providerAdmissionModel, cascades: PROVIDER_ADMISSION_CASCADES, file: "packages/coding-agent/src/core/provider-admission/provider-admission-model.ts" },
	{ spec: backgroundToolTaskModel, cascades: BACKGROUND_TOOL_TASK_CASCADES, file: "packages/coding-agent/src/core/background-tool-task-model.ts" },
	{ spec: harnessCompositionModel, cascades: HARNESS_COMPOSITION_CASCADES, file: "packages/coding-agent/src/kernel/harness-composition-model.ts" },
	{ spec: policyReloadAuthorityModel, cascades: POLICY_RELOAD_AUTHORITY_CASCADES, file: "packages/coding-agent/test/models/policy-reload-authority-model.ts" },
	{ spec: boundDeliveryLifecycleModel, cascades: BOUND_DELIVERY_LIFECYCLE_CASCADES, file: "packages/coding-agent/test/models/bound-delivery-lifecycle-model.ts" },
	{ spec: sessionReplacementShutdownModel, cascades: SESSION_REPLACEMENT_SHUTDOWN_CASCADES, file: "packages/coding-agent/test/models/session-replacement-shutdown-model.ts" },
	{ spec: responsibilityObligationModel, cascades: RESPONSIBILITY_OBLIGATION_CASCADES, file: "packages/coding-agent/test/models/responsibility-obligation-model.ts" },
];
const MODEL_BY_NAME = new Map(MODELS.map((entry) => [entry.spec.name, entry]));

function selectModelsForChanges(changedPaths) {
	if (changedPaths.length === 0) return [];
	const checkerTouched = changedPaths.some(
		(file) =>
			file === "scripts/check-machine-models.mjs" ||
			file === "scripts/machine-charts.mjs" ||
			/^packages\/coding-agent\/src\/kernel\/machine-model[^/]*\.ts$/u.test(file),
	);
	if (checkerTouched) return MODELS;
	const changedSet = new Set(changedPaths);
	return MODELS.filter(
		(entry) =>
			changedSet.has(entry.file) ||
			entry.spec.covers.some((cover) => changedSet.has(`packages/coding-agent/src/${cover.path}`)),
	);
}

const selected =
	mode === "--changed"
		? parentPort
			? []
			: selectModelsForChanges(collectChangedPaths())
		: modelName === undefined
			? MODELS
			: MODELS.filter(({ spec }) => spec.name === modelName);
if (mode !== "--changed" && !selected.length) {
	throw new Error(`Unknown model ${modelName}. Available: ${MODELS.map(({ spec }) => spec.name).join(", ")}`);
}

/** The budgets `--static` searches under. A breach found under them is a breach of the model; a clean run proves nothing more. */
const STATIC_BOUNDS = { maxStates: 20000, maxCrashes: 1, maxDrops: 1 };

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Shape rules, the liveness fair lists, the coverage of real code, and the variant wiring. */
function shapeFailures(spec) {
	const failures = [...modelShapeFailures(spec), ...livenessShapeFailures(spec)];
	for (const cover of spec.covers) {
		const file = join(sourceRoot, cover.path);
		if (!existsSync(file)) {
			failures.push(`covered path "${cover.path}" does not exist`);
			continue;
		}
		const text = readFileSync(file, "utf8");
		for (const symbol of cover.symbols) {
			if (!new RegExp(`\\b${escapeRegExp(symbol)}\\b`).test(text))
				failures.push(`"${cover.path}" has no symbol "${symbol}"`);
		}
	}
	const named = new Set([...spec.invariants, ...(spec.liveness ?? [])].map((property) => property.brokenVariant));
	for (const key of Object.keys(spec.variants)) {
		if (!named.has(key)) failures.push(`variant "${key}" is named by no property`);
		for (const failure of modelShapeFailures(spec.variants[key](spec))) failures.push(`variant "${key}": ${failure}`);
	}
	return failures;
}

/** Searches one model under `bounds` and runs its liveness check. Nothing is judged here. */
function explore(spec, bounds = spec.bounds) {
	const bounded = { ...spec, bounds };
	const graph = exploreGraph(bounded);
	const report = summarizeModel(bounded, graph);
	const liveness = checkLiveness(bounded, graph);
	const summary = `${spec.name}: ${report.states} states, exhausted=${graph.exhausted}`;
	return { graph, report, liveness, summary };
}

/** The breaches a search found, as one line each: an invariant, a liveness failure (with its loop), or a deadlock. */
function breachLines(outcome) {
	const lines = outcome.report.broken.map((breach) => `invariant "${breach.invariant}" breaks: ${breach.path.join(" > ")}`);
	for (const breach of outcome.liveness) {
		const cycle = breach.cycle.length > 0 ? ` then loops ${breach.cycle.join(" > ")}` : " then stalls";
		lines.push(`liveness "${breach.name}" fails: ${breach.path.join(" > ")}${cycle}`);
	}
	for (const deadlock of outcome.report.deadlocks) lines.push(`deadlock: ${deadlock.join(" > ")}`);
	return lines;
}

/** The gates of the full search: an exhausted search and every declared action and crash firing, so no model is vacuous. */
function coverageFailures(spec, outcome) {
	const failures = [];
	if (!outcome.graph.exhausted) failures.push(`the search stopped at ${spec.bounds.maxStates} states; it proves nothing`);
	const declared = [
		...spec.actions.map((action) => action.name),
		...(spec.crashes ?? []).map((crash) => crashLabel(crash.actor)),
	];
	for (const name of declared) {
		if (!outcome.report.fired.includes(name)) failures.push(`"${name}" never fires, so the model is vacuous there`);
	}
	return failures;
}

/** The real model at full bounds: no breach, no deadlock, and the machine projection is unambiguous. */
function baseFailures(spec, outcome) {
	const failures = [...coverageFailures(spec, outcome), ...breachLines(outcome)];
	try {
		const projection = projectMachine(spec, outcome.graph);
		if (charts && spec === remoteJobDeliveryModel) checkCharts(projection);
	} catch (error) {
		failures.push(`the machine projection is ambiguous: ${error.message}`);
	}
	return failures;
}

/** A variant must break every property that names it, and no property outside the cascade list its reason allows. */
function variantFailures(key, spec, cascades, outcome) {
	const failures = coverageFailures(spec, outcome);
	const failing = new Set([
		...outcome.report.broken.map((breach) => breach.invariant),
		...outcome.liveness.map((breach) => breach.name),
	]);
	const properties = [...spec.invariants, ...(spec.liveness ?? [])];
	const named = properties.filter((property) => property.brokenVariant === key).map((property) => property.name);
	const allowed = new Set([...named, ...(cascades[key] ?? [])]);
	for (const name of named) {
		if (!failing.has(name)) failures.push(`does not break "${name}", the property that names it`);
	}
	for (const name of failing) {
		if (!allowed.has(name)) failures.push(`breaks "${name}", which it does not name`);
	}
	return failures;
}

/** Only a verdict crosses the thread boundary. Each search owns its closures, graph and caches. */
function judge({ spec, cascades }, key) {
	const model = key === undefined ? spec : spec.variants[key](spec);
	const outcome = explore(model);
	const lines = [outcome.summary];
	const failures = key === undefined ? baseFailures(model, outcome) : variantFailures(key, model, cascades, outcome);
	if (key !== undefined) {
		for (const deadlock of outcome.report.deadlocks) {
			lines.push(`  variant "${key}" stalls (printed, not failed; spec 4.3): ${deadlock.join(" > ")}`);
		}
	}
	const label = key === undefined ? spec.name : `${spec.name} variant "${key}"`;
	return { lines, failures: failures.map((failure) => `${label}: ${failure}`) };
}

function runSmallEntry(entry, runStatic, runExhaustive) {
	const { spec } = entry;
	const lines = [];
	const failures = [];
	if (runStatic) {
		for (const failure of shapeFailures(spec)) failures.push(`${spec.name}: ${failure}`);
		const bounded = explore(spec, { ...spec.bounds, ...STATIC_BOUNDS });
		lines.push(bounded.summary);
		for (const line of breachLines(bounded)) failures.push(`${spec.name} (bounded): ${line}`);
	}
	if (runExhaustive) {
		for (const key of [undefined, ...Object.keys(spec.variants)]) {
			const verdict = judge(entry, key);
			lines.push(...verdict.lines);
			failures.push(...verdict.failures);
		}
	}
	return { lines, failures };
}

function inWorker(model, key) {
	return new Promise((resolve, reject) => {
		const worker = new Worker(import.meta.filename, { workerData: { model, key, charts } });
		let verdict;
		worker.once("message", (result) => {
			verdict = result;
		});
		worker.once("error", reject);
		worker.once("exit", (code) => {
			if (code === 0 && verdict) resolve(verdict);
			else reject(new Error(`${model} ${key ?? "base"} exited without a complete verdict (exit ${code})`));
		});
	});
}

async function runSmallEntriesInPool(entries, runStatic, runExhaustive) {
	const workerCount = Math.min(checkWorkers, entries.length);
	const results = new Array(entries.length);
	let nextIndex = 0;
	let poolError;
	const workers = Array.from({ length: workerCount }, () => {
		const worker = new Worker(import.meta.filename, { workerData: { kind: "pool", charts } });
		return new Promise((resolve, reject) => {
			let settled = false;
			let activeIndex;
			const finishError = (error) => {
				if (settled) return;
				settled = true;
				poolError ??= error;
				reject(error);
			};
			const dispatchNext = () => {
				if (poolError || nextIndex >= entries.length) {
					activeIndex = undefined;
					worker.postMessage({ done: true });
					return;
				}
				activeIndex = nextIndex++;
				worker.postMessage({ index: activeIndex, model: entries[activeIndex].spec.name, runStatic, runExhaustive });
			};
			worker.on("message", (message) => {
				results[message.index] = { lines: message.lines, failures: message.failures };
				activeIndex = undefined;
				dispatchNext();
			});
			worker.once("error", finishError);
			worker.once("exit", (code) => {
				if (settled) return;
				if (code === 0 && activeIndex === undefined) {
					settled = true;
					resolve();
				} else {
					finishError(new Error(`model worker exited without a complete verdict (exit ${code})`));
				}
			});
			dispatchNext();
		});
	});
	await Promise.all(workers);
	return results;
}

async function checkModels() {
	if (mode === "--changed" && selected.length === 0) {
		console.log("machine models: no covered paths or model files changed; skipping.");
		return;
	}
	const runStatic = mode !== "--explore";
	const smallEntries = selected.filter(({ spec }) => spec.bounds.maxStates <= STATIC_BOUNDS.maxStates);
	const largeEntries = selected.filter(({ spec }) => spec.bounds.maxStates > STATIC_BOUNDS.maxStates);
	const smallResultsPromise =
		smallEntries.length > 1 && checkWorkers > 1
			? runSmallEntriesInPool(smallEntries, runStatic, exhaustive)
			: Promise.resolve(smallEntries.map((entry) => runSmallEntry(entry, runStatic, exhaustive)));
	smallResultsPromise.catch(() => {});

	const smallResultMap = new Map();
	const smallResults = await smallResultsPromise;
	for (let i = 0; i < smallEntries.length; i++) {
		smallResultMap.set(smallEntries[i].spec.name, smallResults[i]);
	}

	const largeEntryNames = new Set(largeEntries.map(({ spec }) => spec.name));
	const problems = [];
	for (const entry of selected) {
		const { spec } = entry;
		if (!largeEntryNames.has(spec.name)) {
			const result = smallResultMap.get(spec.name);
			for (const line of result.lines) console.log(line);
			problems.push(...result.failures);
			continue;
		}
		if (runStatic) {
			for (const failure of shapeFailures(spec)) problems.push(`${spec.name}: ${failure}`);
			const bounded = explore(spec, { ...spec.bounds, ...STATIC_BOUNDS });
			console.log(bounded.summary);
			for (const line of breachLines(bounded)) problems.push(`${spec.name} (bounded): ${line}`);
			if (!exhaustive) continue;
		}
		// Preserve declaration order even when independent variants finish out of order.
		const parallel = checkWorkers > 1;
		const jobs = [undefined, ...Object.keys(spec.variants)];
		const results = parallel
			? Readable.from(jobs.map((key) => ({ key }))).map(({ key }) => inWorker(spec.name, key), { concurrency: checkWorkers })
			: jobs.map((key) => judge(entry, key));
		for await (const { lines, failures } of results) {
			for (const line of lines) console.log(line);
			problems.push(...failures);
		}
	}

	if (problems.length > 0) {
		for (const problem of problems) console.error(`check-machine-models: ${problem}`);
		process.exit(1);
	}
	if (charts && !exhaustive) checkCharts();
	const names = selected.map(({ spec }) => spec.name).join(", ");
	if (runStatic) console.log(`machine models: static checks and bounded search passed for ${names}`);
	if (exhaustive) console.log(`machine models: exhaustive checks passed for ${names}`);
}

if (parentPort && workerData.kind === "pool") {
	parentPort.on("message", (task) => {
		if (task.done) {
			parentPort.close();
			return;
		}
		const entry = MODEL_BY_NAME.get(task.model);
		if (!entry) throw new Error(`Unknown worker model ${task.model}`);
		const result = runSmallEntry(entry, task.runStatic, task.runExhaustive);
		parentPort.postMessage({ index: task.index, ...result });
	});
} else if (parentPort) {
	parentPort.postMessage(judge(selected[0], workerData.key));
} else {
	await checkModels();
}
