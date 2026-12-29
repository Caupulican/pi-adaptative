#!/usr/bin/env node
/**
 * Fast local verification runner executing changed-file Biome, typecheck, fast architectural ratchets,
 * and changed-file machine-model checks in parallel with buffered per-check reporting.
 *
 *   node scripts/check-fast.mjs
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, extname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { collectChangedPaths, repoRoot as root } from "./lib/cli-flags.mjs";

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
	"scripts/check-worker-bundles.mjs",
];

function buildNodeBinEnv() {
	const binDir = join(root, "node_modules", ".bin");
	const env = { ...process.env };
	const pathKey =
		process.platform === "win32"
			? (Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH")
			: "PATH";
	env[pathKey] = env[pathKey] ? `${binDir}${delimiter}${env[pathKey]}` : binDir;
	return env;
}

function isBiomeTarget(file) {
	return BIOME_EXTENSIONS.has(extname(file).toLowerCase()) && existsSync(join(root, file));
}

function runCheck(name, command, args, env, { shell = false } = {}) {
	const started = performance.now();
	return new Promise((resolve) => {
		const child = spawn(command, args, { cwd: root, env, shell, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		let settled = false;
		const finish = (ok, output) => {
			if (settled) return;
			settled = true;
			resolve({ name, ok, skipped: false, elapsedMs: Math.round(performance.now() - started), output });
		};
		child.once("error", (error) => {
			finish(false, error instanceof Error ? error.message : String(error));
		});
		child.once("close", (status, signal) => {
			const combined = `${stdout}${stderr}`.trimEnd();
			if (signal === null && status === 0) finish(true, combined);
			else finish(false, combined || (signal ? `exited via signal ${signal}` : `exited with code ${status}`));
		});
	});
}

const started = performance.now();
const env = buildNodeBinEnv();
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
