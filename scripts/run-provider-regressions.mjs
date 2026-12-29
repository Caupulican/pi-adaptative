#!/usr/bin/env node
/**
 * Consolidated runner for CI `Provider regressions`. Reads `check:history-work` and
 * `check:harness-regressions` from root `package.json` as the single source of truth, merges
 * the provider Vitest suites into one `packages/ai` invocation and one `packages/coding-agent`
 * invocation, and runs groups sequentially with inherited stdio (fast groups first, exiting
 * immediately on the first failure without orphaning grandchild test workers).
 *
 *   node scripts/run-provider-regressions.mjs
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { repoRoot as root } from "./lib/cli-flags.mjs";

if (process.argv.length > 2) {
	console.error("usage: node scripts/run-provider-regressions.mjs");
	process.exit(2);
}

const AI_PROVIDER_TESTS = [
	"test/provider-accounting.test.ts",
	"test/provider-response-route.test.ts",
	"test/xai-oauth.test.ts",
	"test/anthropic-stream.test.ts",
	"test/anthropic-oauth.test.ts",
	"test/antigravity-provider.test.ts",
	"test/command-code.test.ts",
	"test/command-code-compatible-session.test.ts",
	"test/command-code-oauth.test.ts",
];

const CODING_AGENT_PROVIDER_TESTS = [
	"test/provider-request-secrets.test.ts",
	"test/auth-check-catalog.test.ts",
	"test/antigravity-effort-cycle.test.ts",
	"test/command-code-usage.test.ts",
];

function readScriptSegments(scripts, key) {
	const value = scripts?.[key];
	if (typeof value !== "string" || !value.trim()) {
		throw new Error(`Missing scripts["${key}"] in root package.json`);
	}
	const segments = value.split(" && ").map((segment) => segment.trim());
	if (segments.some((segment) => !segment)) {
		throw new Error(`Empty command segment in scripts["${key}"]`);
	}
	return segments;
}

function parseRegressionPlan(scripts) {
	const aiTests = new Set(AI_PROVIDER_TESTS);
	const codingAgentTests = new Set(CODING_AGENT_PROVIDER_TESTS);
	const nodeTestGroups = [];

	const parseSegment = (key, segment, { allowNodeTests }) => {
		const vitestMatch = /^npm exec --workspace (packages\/(?:ai|coding-agent)) -- vitest run (.+)$/u.exec(segment);
		if (vitestMatch) {
			const [, workspace, rawFiles] = vitestMatch;
			const files = rawFiles.split(/\s+/u).filter(Boolean);
			if (files.length === 0) {
				throw new Error(`No test files found in scripts["${key}"]: ${segment}`);
			}
			for (const file of files) {
				if (!/^test\/[a-z0-9._-]+\.test\.ts$/u.test(file)) {
					throw new Error(`Unexpected Vitest token "${file}" in scripts["${key}"]: ${segment}`);
				}
			}
			const target = workspace === "packages/ai" ? aiTests : codingAgentTests;
			for (const file of files) target.add(file);
			return;
		}
		if (allowNodeTests) {
			const nodeMatch = /^node ((?:--conditions=pi-source )?--test .+)$/u.exec(segment);
			if (nodeMatch) {
				const tokens = nodeMatch[1].split(/\s+/u).filter(Boolean);
				const testFlagIndex = tokens.indexOf("--test");
				const files = tokens.slice(testFlagIndex + 1);
				if (testFlagIndex === -1 || files.length === 0) {
					throw new Error(`No test files found in node --test segment of scripts["${key}"]: ${segment}`);
				}
				for (const file of files) {
					if (!/^scripts\/[a-z0-9._-]+\.test\.mjs$/u.test(file)) {
						throw new Error(`Unexpected node --test token "${file}" in scripts["${key}"]: ${segment}`);
					}
				}
				nodeTestGroups.push({
					name: `node ${tokens.slice(0, testFlagIndex + 1).join(" ")} (${files.length} files)`,
					command: process.execPath,
					args: tokens,
					shell: false,
				});
				return;
			}
		}
		throw new Error(`Unrecognized segment in scripts["${key}"]: ${segment}`);
	};

	for (const segment of readScriptSegments(scripts, "check:history-work")) {
		parseSegment("check:history-work", segment, { allowNodeTests: false });
	}
	for (const segment of readScriptSegments(scripts, "check:harness-regressions")) {
		parseSegment("check:harness-regressions", segment, { allowNodeTests: true });
	}

	const aiFileList = [...aiTests];
	const codingAgentFileList = [...codingAgentTests];
	return [
		...nodeTestGroups,
		{
			name: `packages/ai vitest (${aiFileList.length} files)`,
			command: "npm",
			args: ["exec", "--workspace", "packages/ai", "--", "vitest", "run", ...aiFileList],
			shell: process.platform === "win32",
		},
		{
			name: `packages/coding-agent vitest (${codingAgentFileList.length} files)`,
			command: "npm",
			args: ["exec", "--workspace", "packages/coding-agent", "--", "vitest", "run", ...codingAgentFileList],
			shell: process.platform === "win32",
		},
	];
}

const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const groups = parseRegressionPlan(packageJson.scripts);
const compileCacheDir =
	process.platform === "linux" && !process.env.NODE_V8_COVERAGE
		? mkdtempSync(join(tmpdir(), "pi-provider-regressions-"))
		: undefined;
const env = compileCacheDir ? { ...process.env, NODE_COMPILE_CACHE: compileCacheDir } : process.env;
const started = performance.now();

try {
	let failed = false;
	for (const group of groups) {
		const groupStarted = performance.now();
		console.log(`\n=== ${group.name} ===`);
		const result = spawnSync(group.command, group.args, {
			cwd: root,
			env,
			shell: group.shell,
			stdio: "inherit",
		});
		const seconds = ((performance.now() - groupStarted) / 1000).toFixed(2);
		if (result.error) {
			console.error(`=== ${group.name}: FAIL (${seconds}s) — ${result.error.message} ===`);
			process.exitCode = 1;
			failed = true;
			break;
		}
		if (result.signal !== null || result.status !== 0) {
			const detail = result.signal !== null ? `signal ${result.signal}` : `exit ${result.status}`;
			console.error(`=== ${group.name}: FAIL (${seconds}s) — ${detail} ===`);
			process.exitCode = result.status && result.status > 0 ? result.status : 1;
			failed = true;
			break;
		}
		console.log(`=== ${group.name}: PASS (${seconds}s) ===`);
	}
	const totalSeconds = ((performance.now() - started) / 1000).toFixed(2);
	console.log(`\nprovider-regressions (${groups.length} groups): ${failed ? "FAILED" : "PASSED"} in ${totalSeconds}s`);
} finally {
	if (compileCacheDir) rmSync(compileCacheDir, { recursive: true, force: true });
}
