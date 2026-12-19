#!/usr/bin/env node
/**
 * File-size ratchet: no TypeScript source file under packages/*\/src may exceed 1,200 lines unless it
 * is listed in scripts/file-size-ratchet.json with its current line count. A listed file may only
 * shrink. Growing it fails; a new file over the limit fails. When `totalLimit` is set, the aggregate
 * line count across all non-generated `packages/*\/src` `.ts` files may only shrink too. A file (or
 * aggregate total) that shrank does not fail the check, so lanes editing different files never collide
 * on the json: `--update` lowers every entry and `totalLimit` to the current size and drops entries at
 * or below the limit (it never raises one), so the list and aggregate ceiling only ever go down.
 *
 * The coordinator line ceiling for packages/coding-agent/src/core/agent-session.ts is enforced by
 * check-coordinator-boundaries.mjs; the entry here records the same file's size and points there.
 * Generated files (`*.generated.ts`) are excluded: a generator owns their size and regenerating them
 * is not a change a person can split, so they can never be lowered and do not belong in the ratchet.
 *
 *   node scripts/check-file-size.mjs            # fails on growth, new oversized files, missing files
 *   node scripts/check-file-size.mjs --update   # lowers the json to the current sizes
 */
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot as root } from "./lib/cli-flags.mjs";
import { countLines, readText, repoRelative, walkTypeScriptFiles } from "./lib/ratchet-files.mjs";

export function evaluateFileSizeRatchet(repoDir, ratchet) {
	const limit = ratchet.limit;
	const listed = ratchet.files;
	const packagesDir = join(repoDir, "packages");
	const sourceRoots = existsSync(packagesDir)
		? readdirSync(packagesDir)
				.map((name) => join(packagesDir, name, "src"))
				.filter((path) => existsSync(path) && statSync(path).isDirectory())
		: [];

	const sizes = new Map();
	let totalLines = 0;
	for (const sourceRoot of sourceRoots) {
		for (const path of walkTypeScriptFiles(sourceRoot)) {
			if (path.endsWith(".generated.ts")) continue;
			const lines = countLines(readText(path));
			totalLines += lines;
			if (lines > limit) sizes.set(repoRelative(repoDir, path), lines);
		}
	}

	const failures = [];
	const shrunk = [];
	const dropped = [];
	for (const [path, lines] of sizes) {
		if (!(path in listed)) {
			failures.push(
				`${path}: ${lines} lines is over the ${limit}-line limit and is not in scripts/file-size-ratchet.json. Split the file by responsibility; do not add a new entry.`,
			);
		} else if (lines > listed[path]) {
			failures.push(
				`${path}: grew from ${listed[path]} to ${lines} lines. A listed file may only shrink; move the new code into a module that owns it.`,
			);
		} else if (lines < listed[path]) {
			shrunk.push(`${path}: ${listed[path]} -> ${lines}`);
		}
	}
	for (const path of Object.keys(listed)) {
		if (!sizes.has(path)) {
			if (existsSync(join(repoDir, path))) dropped.push(path);
			else
				failures.push(
					`${path}: is listed but does not exist. Remove its entry from scripts/file-size-ratchet.json.`,
				);
		}
	}

	const totalLimit = typeof ratchet.totalLimit === "number" ? ratchet.totalLimit : undefined;
	if (totalLimit !== undefined && totalLines > totalLimit) {
		failures.push(
			`aggregate packages/*/src LOC grew from ${totalLimit} to ${totalLines} (+${totalLines - totalLimit}). Delete/consolidate code to stay at or under ${totalLimit}; never raise totalLimit.`,
		);
	}
	const totalShrank = totalLimit !== undefined && totalLines < totalLimit;
	const nextFiles = {};
	for (const [path, count] of Object.entries(listed)) {
		if (dropped.includes(path) || !existsSync(join(repoDir, path))) continue;
		nextFiles[path] = Math.min(count, sizes.get(path) ?? count);
	}
	const nextRatchet = {
		...ratchet,
		...(totalLimit !== undefined ? { totalLimit: Math.min(totalLimit, totalLines) } : {}),
		files: nextFiles,
	};

	return { sizes, totalLines, totalLimit, totalShrank, failures, shrunk, dropped, nextRatchet };
}

function main() {
	const ratchetPath = join(root, "scripts/file-size-ratchet.json");
	const ratchet = JSON.parse(readText(ratchetPath));
	const result = evaluateFileSizeRatchet(root, ratchet);

	if (process.argv.includes("--update")) {
		writeFileSync(ratchetPath, `${JSON.stringify(result.nextRatchet, null, "\t")}\n`);
		const totalNote = result.totalShrank ? `, totalLimit ${result.totalLimit} -> ${result.totalLines}` : "";
		console.log(`check-file-size: lowered ${result.shrunk.length} entr(ies), dropped ${result.dropped.length}${totalNote}.`);
		process.exit(result.failures.length > 0 ? 1 : 0);
	}

	if (result.failures.length > 0) {
		console.error("check-file-size: the file-size ratchet failed:");
		for (const failure of result.failures) console.error(`  ${failure}`);
		process.exit(1);
	}
	if (result.shrunk.length > 0 || result.dropped.length > 0 || result.totalShrank) {
		const totalNote = result.totalShrank ? `, aggregate LOC shrank ${result.totalLimit} -> ${result.totalLines}` : "";
		console.log(
			`check-file-size: ${result.shrunk.length} file(s) shrank and ${result.dropped.length} fell to the limit${totalNote}; run \`node scripts/check-file-size.mjs --update\` to lower the json.`,
		);
	}
	const totalSummary = result.totalLimit !== undefined ? `, total ${result.totalLines}/${result.totalLimit}` : "";
	console.log(`check-file-size: ${result.sizes.size} file(s) over ${ratchet.limit} lines, none grown${totalSummary}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
