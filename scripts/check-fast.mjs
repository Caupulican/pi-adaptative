#!/usr/bin/env node
/**
 * Fast local verification runner executing changed-file Biome, typecheck, fast architectural ratchets,
 * and changed-file machine-model checks in parallel with buffered per-check reporting.
 *
 *   node scripts/check-fast.mjs
 */
import { existsSync } from "node:fs";
import { extname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { buildNodeBinEnv, collectChangedPaths, repoRoot as root, runBufferedProcess } from "./lib/cli-flags.mjs";

if (process.argv.length > 2) {
	console.error("usage: node scripts/check-fast.mjs");
	process.exit(2);
}

const BIOME_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json", ".jsonc"]);
const FAST_RATCHETS = [
	"scripts/check-file-size.mjs",
	"scripts/check-outbox-sites.mjs",
	"scripts/check-kernel-layer.mjs",
	"scripts/check-component-layers.mjs",
	"scripts/check-contract-doctrine.mjs",
	"scripts/check-doctrine-enforcement.mjs",
];
const OPTIONAL_RATCHETS = ["scripts/check-ambient-effects.mjs", "scripts/check-worker-bundles.mjs"];

function isBiomeTarget(file) {
	return BIOME_EXTENSIONS.has(extname(file).toLowerCase()) && existsSync(join(root, file));
}

async function runCheck(name, command, args, env, { shell = false } = {}) {
	const result = await runBufferedProcess(command, args, { cwd: root, env, shell });
	const combined = result.error ?? `${result.stdout}${result.stderr}`.trimEnd();
	const output = result.ok
		? combined
		: combined || (result.signal ? `exited via signal ${result.signal}` : `exited with code ${result.exitCode}`);
	return { name, ok: result.ok, skipped: false, elapsedMs: Math.round(result.elapsedMs), output };
}

const started = performance.now();
const env = buildNodeBinEnv(root);
const biomeFiles = collectChangedPaths(root).filter(isBiomeTarget);

const tasks = [];
if (biomeFiles.length === 0) {
	tasks.push(
		Promise.resolve({
			name: "biome (changed)",
			ok: true,
			skipped: true,
			elapsedMs: 0,
			output: "no changed biome-checkable files",
		}),
	);
} else {
	tasks.push(
		runCheck(
			`biome (changed: ${biomeFiles.length})`,
			"biome",
			["check", "--error-on-warnings", "--files-ignore-unknown=true", "--no-errors-on-unmatched", ...biomeFiles],
			env,
			{ shell: process.platform === "win32" },
		),
	);
}

tasks.push(runCheck("types (tsc --noEmit)", process.execPath, ["scripts/run-tsc.mjs", "--noEmit"], env));
for (const script of FAST_RATCHETS) {
	tasks.push(runCheck(script.replace(/^scripts\//u, ""), process.execPath, [script], env));
}
for (const script of OPTIONAL_RATCHETS) {
	if (existsSync(join(root, script))) {
		tasks.push(runCheck(script.replace(/^scripts\//u, ""), process.execPath, [script], env));
	}
}
tasks.push(
	runCheck(
		"check-machine-models (--changed)",
		process.execPath,
		["--conditions=pi-source", "scripts/check-machine-models.mjs", "--changed"],
		env,
	),
);

const results = await Promise.all(tasks);
let failed = false;
for (const result of results) {
	const label = result.skipped ? "SKIP" : result.ok ? "PASS" : "FAIL";
	console.log(`[${label}] ${result.name} (${result.elapsedMs}ms)`);
	if (!result.ok && result.output) {
		console.error(result.output);
	}
	if (!result.ok) failed = true;
}

const totalSeconds = ((performance.now() - started) / 1000).toFixed(2);
console.log(`check-fast: ${failed ? "FAILED" : "PASSED"} in ${totalSeconds}s`);
if (failed) process.exitCode = 1;
