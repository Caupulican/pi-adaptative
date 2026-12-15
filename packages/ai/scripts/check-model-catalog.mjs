#!/usr/bin/env node
/**
 * Drift guard for the generated model catalogs (models.generated.ts, image-models.generated.ts).
 *
 * Plain builds are hermetic (see model-catalog-generation-policy.ts): they never fetch live
 * pricing data, so the committed catalogs can silently fall behind upstream. This script
 * regenerates both catalogs WITH live fetching into scratch paths, diffs them against the
 * committed files, and fails loudly on any drift - especially the removal of a model id that is
 * still referenced elsewhere in the repo (the class of bug fixed by 803a7efec, where an upstream
 * catalog stopped listing a model that was still part of the public API contract).
 *
 * This is intentionally NOT wired into `npm run check` or ordinary CI - it needs network access
 * to upstream pricing sources and is meant to run on a daily schedule, surfacing drift as its
 * own CI failure/issue rather than blocking every push.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { catalogPairs, catalogChanges, replaceModelCatalogProvider } from "./model-catalog-compatibility.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(__dirname, "..");
const repoRoot = resolve(packageRoot, "..", "..");

// `--write` turns the check into the daily refresh: when the only drift is additions and metadata (no removed model id is
// still referenced elsewhere in the repo), the committed catalogs are replaced with the live ones; a critical removal is
// never written, the run fails and a person decides.
const args = process.argv.slice(2);
let WRITE = false;
let provider;
let snapshotFile;
for (let index = 0; index < args.length; index++) {
	const arg = args[index];
	if (arg === "--write" && !WRITE) WRITE = true;
	else if (arg === "--provider" && provider === undefined) provider = args[++index];
	else if (arg === "--from-file" && snapshotFile === undefined) snapshotFile = args[++index];
	else throw new Error("Usage: check-model-catalog [--write] [--provider command-code [--from-file <catalog.json>]]");
	if ((arg === "--provider" || arg === "--from-file") && (!args[index] || args[index].startsWith("--"))) {
		throw new Error(`Missing value for ${arg}`);
	}
}
if ((provider !== undefined && provider !== "command-code") || (snapshotFile !== undefined && !provider)) {
	throw new Error("Only Command Code supports a provider-specific refresh or snapshot");
}

// A removal a person has reviewed: the id is gone upstream and its remaining mentions in the repo do not read the
// catalog (a family prefix, a fixture identifier). Each provider maps the id to the reason, and it only affects a run in
// which that id is being removed.
const ACCEPTED_REMOVALS = JSON.parse(
	readFileSync(join(packageRoot, "scripts", "data", "model-catalog-accepted-removals.json"), "utf8"),
);

const CATALOGS = [
	{
		label: "models.generated.ts",
		generatorPath: join(packageRoot, "scripts", "generate-models.ts"),
		committedPath: join(packageRoot, "src", "models.generated.ts"),
	},
	{
		label: "image-models.generated.ts",
		generatorPath: join(packageRoot, "scripts", "generate-image-models.ts"),
		committedPath: join(packageRoot, "src", "image-models.generated.ts"),
	},
];

/** True when `line` names `id` as a whole model id: `claude-sonnet-4` is not a reference to `claude-sonnet-4-5`. */
function namesModelId(line, id) {
	const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![A-Za-z0-9._-])${escaped}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`).test(line);
}

// Released changelog sections are immutable history, and the catalog generators are the catalog's own source:
// neither is a consumer that a removal would break.
function findReferencedModelIds(ids) {
	if (ids.length === 0) return [];
	// Search raw IDs and their JSON-escaped representation in source string literals.
	const variants = (id) => [...new Set([id, JSON.stringify(id).slice(1, -1)])];
	const patterns = [...new Set(ids.flatMap(variants))];
	// Include tracked paths and nonignored worktree additions, including hidden source directories.
	const tracked = spawnSync("git", [
		"-C", repoRoot, "grep", "--untracked", "--exclude-standard", "-I", "--no-textconv", "--no-color", "-F", "-h",
		...patterns.flatMap((id) => ["-e", id]), "--", ".",
		":(exclude,glob)**/node_modules/**", ":(exclude,glob)**/dist/**",
		":(exclude,glob)**/*.generated.ts", ":(exclude,glob)**/CHANGELOG.md",
		":(exclude,glob)packages/ai/scripts/generate-*models.ts",
		":(exclude)packages/ai/scripts/data/model-catalog-accepted-removals.json",
		":(exclude,glob)**/package-lock.json", ":(exclude,glob)**/npm-shrinkwrap.json",
	], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	if (tracked.error || (tracked.status !== 0 && tracked.status !== 1)) {
		throw new Error(`Failed to search the worktree for removed model ids: ${tracked.error?.message ?? tracked.stderr}`);
	}
	const lines = tracked.stdout.split("\n");
	return ids.filter((id) => variants(id).some((variant) => lines.some((line) => namesModelId(line, variant))));
}

async function regenerate(catalog, tempDir) {
	// Ignore inherited refresh controls: only this invocation may select a provider or snapshot.
	const { PI_MODEL_CATALOG_PROVIDER: _provider, PI_COMMAND_CODE_CATALOG_FILE: _snapshot, ...env } = process.env;
	const tempOutputPath = join(tempDir, catalog.label);
	const { status, stdout, stderr } = await new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(process.execPath, [catalog.generatorPath], {
			cwd: packageRoot,
			env: {
				...env,
				...(provider ? { PI_MODEL_CATALOG_PROVIDER: provider } : {}),
				...(snapshotFile ? { PI_COMMAND_CODE_CATALOG_FILE: resolve(snapshotFile) } : {}),
				PI_FETCH_MODELS: "1",
				PI_MODEL_CATALOG_OUTPUT_PATH: tempOutputPath,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			out += chunk;
		});
		child.stderr.on("data", (chunk) => {
			err += chunk;
		});
		child.on("error", rejectPromise);
		child.on("close", (code) => {
			resolvePromise({ status: code, stdout: out, stderr: err });
		});
	});
	if (status !== 0) {
		console.error(stdout);
		console.error(stderr);
		throw new Error(
			`Live regeneration of ${catalog.label} failed (exit ${status}). This usually means the ` +
				"upstream pricing source is unreachable from this environment; rerun where network access is available.",
		);
	}
	if (!existsSync(tempOutputPath)) {
		throw new Error(`Live regeneration of ${catalog.label} did not produce an output file at ${tempOutputPath}`);
	}
	return readFileSync(tempOutputPath, "utf8");
}

async function checkCatalog(catalog) {
	const tempDir = mkdtempSync(join(tmpdir(), "pi-model-catalog-check-"));
	try {
		const freshContent = await regenerate(catalog, tempDir);
		const committedContent = readFileSync(catalog.committedPath, "utf8");

		const oldPairs = catalogPairs(committedContent);
		const newPairs = catalogPairs(freshContent);
		if (!provider) {
			for (const name of oldPairs.keys()) {
				if (!newPairs.has(name)) throw new Error(`Refusing incomplete catalog: missing provider ${name}`);
			}
		}
		if (provider && replaceModelCatalogProvider(committedContent, freshContent, provider) !== freshContent) {
			throw new Error(`Targeted refresh changed content outside ${provider}`);
		}
		if (freshContent === committedContent) {
			console.log(`${catalog.label}: up to date, no drift.`);
			return { drifted: false, criticalRemovals: [], addedIds: [], removedIds: [] };
		}

		const { removed: removedPairs, added: addedPairs } = catalogChanges(oldPairs, newPairs);
		const describe = (pair) => JSON.stringify(pair);
		const removedIds = removedPairs.map(describe);
		const addedIds = addedPairs.map(describe);

		console.error(`${catalog.label}: DRIFT DETECTED against the committed catalog.`);
		for (const [label, ids] of [["Added", addedIds], ["Removed", removedIds]]) {
			if (ids.length > 0)
				console.error(`  ${label} upstream (${ids.length}): ${ids.slice(0, 20).join(", ")}${ids.length > 20 ? ", ..." : ""}`);
		}
		const otherFieldsChanged = removedIds.length === 0 && addedIds.length === 0;
		if (otherFieldsChanged) {
			console.error("  Model id set is unchanged; pricing/metadata fields differ (e.g. cost, context window).");
		}

		const unaccepted = removedPairs.filter(([providerName, id]) => {
			const entries = Object.hasOwn(ACCEPTED_REMOVALS, providerName) ? ACCEPTED_REMOVALS[providerName] : undefined;
			const reason = entries && Object.hasOwn(entries, id) ? entries[id] : undefined;
			if (reason) console.error(`  Reviewed removal: ${providerName}/${id} (${reason})`);
			return !reason;
		});
		const referenced = new Set(findReferencedModelIds([...new Set(unaccepted.map(([, id]) => id))]));
		const criticalRemovals = unaccepted.filter(([, id]) => referenced.has(id)).map(describe);
		if (criticalRemovals.length > 0) {
			console.error("");
			console.error(`  CRITICAL: the following removed model id(s) are still referenced elsewhere in the repo:`);
			for (const id of criticalRemovals) {
				console.error(`    - ${id}`);
			}
			console.error(
				"  This is the class of bug fixed in 803a7efec (upstream stopped listing a model that was still " +
					"part of the public API contract). Investigate before regenerating - the fix may be to pin the " +
					"model explicitly in the generator rather than to let it drop out of the catalog.",
			);
		}

		return { drifted: true, criticalRemovals, freshContent, catalog, addedIds, removedIds };
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}

// Each check owns a generator and scratch directory. Join every cleanup before a failure leaves the module.
const settled = await Promise.allSettled((provider ? CATALOGS.slice(0, 1) : CATALOGS).map((catalog) => checkCatalog(catalog)));
const failures = settled.filter((result) => result.status === "rejected");
if (failures.length > 0) {
	throw new AggregateError(failures.map((result) => result.reason), "Live model catalog checks failed");
}
const results = settled.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
const anyDrift = results.some((result) => result.drifted);
const anyCritical = results.some((result) => result.criticalRemovals.length > 0);

if (WRITE && anyDrift && !anyCritical) {
	for (const result of results) {
		if (!result.drifted) continue;
		writeFileSync(result.catalog.committedPath, result.freshContent);
		console.log(
			`${result.catalog.label}: refreshed (+${result.addedIds.length} models, -${result.removedIds.length} models).`,
		);
	}
	process.exit(0);
}

if (anyDrift) {
	console.error("");
	console.error(
		anyCritical
			? "Model catalog check FAILED: drift includes removal of a referenced model id. See CRITICAL notes above."
			: "Model catalog check FAILED: committed catalog(s) are stale. Run the guarded refresh with --write and review the diff.",
	);
	process.exit(1);
}

console.log("Model catalog check passed: committed catalogs match live upstream data.");
