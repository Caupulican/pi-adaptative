#!/usr/bin/env node
/**
 * Component-layer DAG ratchet for `packages/coding-agent/src/`.
 *
 * Maps 100% of directories and root files to 6 acyclic architectural layers:
 *   L0 (0): Pure kernel (`kernel`) — hardcoded 0 outgoing violations
 *   L1 (1): Storage, security, logging, atomic & host utilities (`core/storage`, `core/security`, `core/util`, `core/log`, `core/secrets`, `utils`)
 *   L2A (2): ContextEngine (`core/context`, `core/context-engine`, `core/memory`, `core/compaction`, `core/learning`)
 *   L2B (2): PolicyEngine (`core/decision`, `core/policy-engine`, `core/steering`, `core/system-one`, `core/review`,
 *            `core/autonomy`, `core/autonomy-status`, `core/proof`, `core/supervision`, `core/dedup`, `core/project-rules`, `core/soul`, `core/rule-hooks`)
 *   L3 (3): ExecutionRuntime & domain services
 *   L4 (4): Thin Session facade (`core/<top-level>`)
 *   L5 (5): Outer surfaces (`core/tools`, `core/cowork`, `modes`, `cli`, `presentation`, `host`)
 *   L6 (6): Composition root & entrypoints (`main.ts`, `cli.ts`, `index.ts`, `entry`, `core/sdk.ts`, `core/runtime-builder.ts`, etc.)
 *
 * Rules:
 *   - Any unmapped directory or root file fails immediately.
 *   - Any edge leaving L0 into L1..L6 fails immediately (hardcoded 0, never ratcheted).
 *   - Any upward edge (`srcLayer < dstLayer`) or lateral `L2A <-> L2B` edge is counted per `"srcBucket -> dstBucket"`
 *     pair against `scripts/component-layer-baseline.json` (shrink-only: growth or new pair fails).
 *
 *   node scripts/check-component-layers.mjs            # verify against baseline
 *   node scripts/check-component-layers.mjs --update   # lower baseline (never raises a pair)
 */
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot as root } from "./lib/cli-flags.mjs";
import { readText, walkTypeScriptFiles } from "./lib/ratchet-files.mjs";

const srcRoot = join(root, "packages/coding-agent/src");
const baselinePath = join(root, "scripts/component-layer-baseline.json");
const importPattern = /(?:from\s+|import\s*\(\s*|^\s*import\s+)["'](\.[^"']+)["']/gm;

const LAYER_ORDER = {
	L0: 0,
	L1: 1,
	L2A: 2,
	L2B: 2,
	L3: 3,
	L4: 4,
	L5: 5,
	L6: 6,
};

/** Exact mapping of every bucket under `packages/coding-agent/src/` to its architectural layer. */
const BUCKET_LAYERS = {
	// L0 — Pure kernel
	kernel: "L0",

	// L1 — Storage, security, logging, atomic & host utilities
	utils: "L1",
	"core/storage": "L1",
	"core/security": "L1",
	"core/util": "L1",
	"core/log": "L1",
	"core/secrets": "L1",

	// L2A — ContextEngine (prompt prefix, ICM, compaction, skills, learning)
	"core/context": "L2A",
	"core/context-engine": "L2A",
	"core/memory": "L2A",
	"core/compaction": "L2A",
	"core/learning": "L2A",

	// L2B — PolicyEngine (decisions, steering, Jev/System One, review, autonomy, proof, supervision, dedup, rules)
	"core/decision": "L2B",
	"core/policy-engine": "L2B",
	"core/steering": "L2B",
	"core/system-one": "L2B",
	"core/review": "L2B",
	"core/autonomy": "L2B",
	"core/autonomy-status": "L2B",
	"core/proof": "L2B",
	"core/supervision": "L2B",
	"core/dedup": "L2B",
	"core/project-rules": "L2B",
	"core/soul": "L2B",
	"core/rule-hooks": "L2B",

	// L3 — ExecutionRuntime & domain adapters
	"core/acquisition": "L3",
	"core/adaptive": "L3",
	"core/automation": "L3",
	"core/bots": "L3",
	"core/channels": "L3",
	"core/chat": "L3",
	"core/codemode": "L3",
	"core/collaboration": "L3",
	"core/comms": "L3",
	"core/cost": "L3",
	"core/delegation": "L3",
	"core/events": "L3",
	"core/execution": "L3",
	"core/expert-routing": "L3",
	"core/export-html": "L3",
	"core/extensions": "L3",
	"core/fleet": "L3",
	"core/gateways": "L3",
	"core/goals": "L3",
	"core/hooks": "L3",
	"core/language": "L3",
	"core/messaging": "L3",
	"core/model-router": "L3",
	"core/models": "L3",
	"core/objective-execution": "L3",
	"core/operator-projection": "L3",
	"core/orchestration": "L3",
	"core/owner-decisions": "L3",
	"core/pipelines": "L3",
	"core/placement": "L3",
	"core/plan": "L3",
	"core/proactivity": "L3",
	"core/process-matrix": "L3",
	"core/provider-admission": "L3",
	"core/release": "L3",
	"core/remote": "L3",
	"core/research": "L3",
	"core/routines": "L3",
	"core/settings": "L3",
	"core/tasks": "L3",
	"core/tool-selection": "L3",
	"core/toolkit": "L3",
	"core/watches": "L3",
	"core/web": "L3",
	"core/worktree-sync": "L3",

	// L4 — Thin session facade
	"core/<top-level>": "L4",

	// L5 — Outer surfaces
	"core/tools": "L5",
	"core/cowork": "L5",
	modes: "L5",
	cli: "L5",
	presentation: "L5",
	host: "L5",

	// L6 — Composition root & entrypoints
	"main.ts": "L6",
	"cli.ts": "L6",
	"index.ts": "L6",
	"package-manager-cli.ts": "L6",
	"jscpd-cli.ts": "L6",
	"lfm3-cli.ts": "L6",
	"migrations.ts": "L6",
	"config.ts": "L6",
	entry: "L6",
	"core/sdk.ts": "L6",
	"core/runtime-builder.ts": "L6",
	"bundled-resources": "L6",
	bun: "L6",
};

function bucketOf(absPath) {
	const rel = relative(srcRoot, absPath).replace(/\\/g, "/");
	if (rel.startsWith("..") || rel.length === 0) return undefined;
	const parts = rel.split("/");
	if (parts.length === 1) return parts[0];
	if (parts[0] === "core") {
		if (parts.length === 2) {
			const fileBucket = `core/${parts[1]}`;
			return fileBucket in BUCKET_LAYERS ? fileBucket : "core/<top-level>";
		}
		return `core/${parts[1]}`;
	}
	return parts[0];
}

function isViolation(srcLayer, dstLayer) {
	if (srcLayer === dstLayer) return false;
	if ((srcLayer === "L2A" && dstLayer === "L2B") || (srcLayer === "L2B" && dstLayer === "L2A")) return true;
	return LAYER_ORDER[srcLayer] < LAYER_ORDER[dstLayer];
}

function scanEdges() {
	const files = [...walkTypeScriptFiles(srcRoot)].filter((f) => !f.endsWith(".generated.ts"));
	const unmapped = new Set();
	const l0Violations = [];
	const pairCounts = new Map();

	for (const file of files) {
		const srcBucket = bucketOf(file);
		if (!srcBucket || !(srcBucket in BUCKET_LAYERS)) {
			unmapped.add(srcBucket ?? relative(srcRoot, file));
			continue;
		}
		const srcLayer = BUCKET_LAYERS[srcBucket];
		const text = readText(file);
		for (const match of text.matchAll(importPattern)) {
			const spec = match[1];
			const target = resolve(dirname(file), spec);
			if (!target.startsWith(srcRoot)) continue;
			const dstBucket = bucketOf(target);
			if (!dstBucket || !(dstBucket in BUCKET_LAYERS)) {
				unmapped.add(dstBucket ?? relative(srcRoot, target));
				continue;
			}
			const dstLayer = BUCKET_LAYERS[dstBucket];
			if (!isViolation(srcLayer, dstLayer)) continue;
			if (srcLayer === "L0") {
				l0Violations.push(`${relative(root, file)} (${srcBucket}) -> ${relative(root, target)} (${dstBucket}/${dstLayer})`);
				continue;
			}
			const key = `${srcBucket} -> ${dstBucket}`;
			pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
		}
	}

	const pairs = Object.fromEntries([...pairCounts.entries()].sort((a, b) => a[0].localeCompare(b[0])));
	const total = [...pairCounts.values()].reduce((sum, n) => sum + n, 0);
	return { files: files.length, unmapped: [...unmapped].sort(), l0Violations, pairs, total };
}

function main() {
	const update = process.argv.includes("--update");
	const report = scanEdges();

	if (report.unmapped.length > 0) {
		console.error("check-component-layers: unmapped bucket(s) under packages/coding-agent/src/:");
		for (const bucket of report.unmapped) console.error(`  ${bucket}`);
		process.exit(1);
	}
	if (report.l0Violations.length > 0) {
		console.error("check-component-layers: L0 outgoing edge violation(s) (hardcoded 0):");
		for (const v of report.l0Violations) console.error(`  ${v}`);
		process.exit(1);
	}

	if (update) {
		const existing = existsSync(baselinePath) ? JSON.parse(readText(baselinePath)) : undefined;
		const nextPairs = {};
		const failures = [];
		if (existing?.pairs) {
			for (const [key, count] of Object.entries(report.pairs)) {
				const prev = existing.pairs[key] ?? 0;
				if (count > prev) failures.push(`${key}: grew from ${prev} to ${count}`);
				nextPairs[key] = prev > 0 ? Math.min(prev, count) : count;
			}
		} else {
			Object.assign(nextPairs, report.pairs);
		}
		if (failures.length > 0) {
			console.error("check-component-layers: refusing to raise baseline:");
			for (const f of failures) console.error(`  ${f}`);
			process.exit(1);
		}
		const total = Object.values(nextPairs).reduce((sum, n) => sum + n, 0);
		writeFileSync(
			baselinePath,
			`${JSON.stringify({ total, pairs: nextPairs }, null, "\t")}\n`,
		);
		console.log(`check-component-layers: wrote baseline (${Object.keys(nextPairs).length} pair(s), ${total} total violation(s)).`);
		return;
	}

	if (!existsSync(baselinePath)) {
		console.error("check-component-layers: missing scripts/component-layer-baseline.json; run with --update once.");
		process.exit(1);
	}
	const baseline = JSON.parse(readText(baselinePath));
	const basePairs = baseline.pairs ?? {};
	const failures = [];
	const shrunk = [];

	for (const [key, count] of Object.entries(report.pairs)) {
		const allowed = basePairs[key] ?? 0;
		if (count > allowed) failures.push(`${key}: ${count} > baseline ${allowed}`);
		else if (count < allowed) shrunk.push(`${key}: ${allowed} -> ${count}`);
	}
	for (const [key, allowed] of Object.entries(basePairs)) {
		if (!(key in report.pairs) && allowed > 0) shrunk.push(`${key}: ${allowed} -> 0`);
	}

	if (failures.length > 0) {
		console.error("check-component-layers: component layer DAG ratchet failed:");
		for (const f of failures) console.error(`  ${f}`);
		process.exit(1);
	}
	if (shrunk.length > 0) {
		console.log(
			`check-component-layers: ${shrunk.length} pair(s) shrank (${baseline.total} -> ${report.total}); run \`node scripts/check-component-layers.mjs --update\` to lower the baseline.`,
		);
	}
	console.log(`check-component-layers: ${report.total}/${baseline.total} violation(s) across ${Object.keys(report.pairs).length} pair(s), L0=0.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
