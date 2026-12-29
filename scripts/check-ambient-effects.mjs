#!/usr/bin/env node
/**
 * Shrink-only ambient-effects ratchet over L0 (`packages/coding-agent/src/kernel`) and L2B PolicyEngine domain
 * directories (matching `BUCKET_LAYERS` in `scripts/check-component-layers.mjs`).
 *
 * Parses TypeScript via `@babel/parser` (`scripts/lib/source-parser.mjs`) so comments and strings never produce
 * false positives. Counts four ambient-effect categories per file:
 *   - `fs`: runtime import/re-export/dynamic-import/require of `node:fs`, `fs`, `node:fs/promises`, `fs/promises`
 *   - `child_process`: runtime import/re-export/dynamic-import/require of `node:child_process`, `child_process`
 *   - `fetch`: calls to unshadowed global `fetch(...)` or `globalThis.fetch` / `global.fetch`
 *   - `env`: unshadowed `process.env` reads
 *
 *   node scripts/check-ambient-effects.mjs            # verify against scripts/ambient-effects-baseline.json
 *   node scripts/check-ambient-effects.mjs --update   # write initial baseline or lower it (never raises)
 */
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot as root } from "./lib/cli-flags.mjs";
import { readText, repoRelative, walkTypeScriptFiles } from "./lib/ratchet-files.mjs";
import { parseSource } from "./lib/source-parser.mjs";

const baselinePath = join(root, "scripts/ambient-effects-baseline.json");

/** L0 + L2B directories matching `BUCKET_LAYERS` in `scripts/check-component-layers.mjs`. */
const SCOPE_DIRS = [
	"packages/coding-agent/src/kernel",
	"packages/coding-agent/src/core/autonomy",
	"packages/coding-agent/src/core/decision",
	"packages/coding-agent/src/core/dedup",
	"packages/coding-agent/src/core/policy-engine",
	"packages/coding-agent/src/core/project-rules",
	"packages/coding-agent/src/core/proof",
	"packages/coding-agent/src/core/review",
	"packages/coding-agent/src/core/rule-hooks",
	"packages/coding-agent/src/core/soul",
	"packages/coding-agent/src/core/steering",
	"packages/coding-agent/src/core/supervision",
	"packages/coding-agent/src/core/system-one",
];

const FS_MODULES = new Set(["node:fs", "fs", "node:fs/promises", "fs/promises"]);
const CHILD_PROCESS_MODULES = new Set(["node:child_process", "child_process"]);
const CATEGORIES = ["fs", "child_process", "fetch", "env"];
const IGNORED_KEYS = new Set([
	"loc",
	"start",
	"end",
	"extra",
	"leadingComments",
	"trailingComments",
	"innerComments",
	"comments",
	"tokens",
	"range",
	"typeAnnotation",
	"typeParameters",
	"returnType",
	"superTypeParameters",
]);
const PREFILTER_MARKERS = ["node:fs", '"fs"', "'fs'", "fs/promises", "child_process", "fetch", "process.env", "process?.env"];

function moduleCategory(specifier) {
	if (FS_MODULES.has(specifier)) return "fs";
	if (CHILD_PROCESS_MODULES.has(specifier)) return "child_process";
	return undefined;
}

function isTypeOnlyImport(node) {
	if (node.importKind === "type" || node.importKind === "typeof") return true;
	if (!Array.isArray(node.specifiers) || node.specifiers.length === 0) return false;
	return node.specifiers.every((spec) => spec.importKind === "type" || spec.importKind === "typeof");
}

function unwrap(node) {
	let current = node;
	while (
		current &&
		(current.type === "ParenthesizedExpression" ||
			current.type === "TSAsExpression" ||
			current.type === "TSNonNullExpression" ||
			current.type === "TSTypeAssertion" ||
			current.type === "TSSatisfiesExpression")
	) {
		current = current.expression;
	}
	return current;
}

function memberProp(node) {
	if (!node.computed && node.property?.type === "Identifier") return node.property.name;
	if (node.property?.type === "StringLiteral") return node.property.value;
	return undefined;
}

function scanAmbientEffects(file, source) {
	const ast = parseSource(file, source);
	const counts = { fs: 0, child_process: 0, fetch: 0, env: 0 };

	const bump = (category) => {
		if (category) counts[category]++;
	};

	const walk = (node, shadowed) => {
		if (!node || typeof node !== "object") return;

		if (node.type === "ImportDeclaration") {
			if (!isTypeOnlyImport(node) && node.source?.type === "StringLiteral") {
				bump(moduleCategory(node.source.value));
			}
			return;
		}
		if (node.type === "ExportAllDeclaration" || node.type === "ExportNamedDeclaration") {
			if (node.exportKind !== "type" && node.source?.type === "StringLiteral") {
				bump(moduleCategory(node.source.value));
			}
			if (node.declaration) walk(node.declaration, shadowed);
			return;
		}
		if (node.type === "ImportExpression" && node.source?.type === "StringLiteral") {
			bump(moduleCategory(node.source.value));
			return;
		}

		let nextShadowed = shadowed;
		if (
			node.type === "FunctionDeclaration" ||
			node.type === "FunctionExpression" ||
			node.type === "ArrowFunctionExpression" ||
			node.type === "ClassMethod" ||
			node.type === "ObjectMethod"
		) {
			const locals = new Set(shadowed);
			const addPattern = (pat) => {
				if (!pat) return;
				if (pat.type === "Identifier") locals.add(pat.name);
				else if (pat.type === "AssignmentPattern") addPattern(pat.left);
				else if (pat.type === "RestElement") addPattern(pat.argument);
				else if (pat.type === "TSParameterProperty") addPattern(pat.parameter);
				else if (pat.type === "ArrayPattern") pat.elements?.forEach(addPattern);
				else if (pat.type === "ObjectPattern") {
					pat.properties?.forEach((p) => addPattern(p.type === "RestElement" ? p.argument : p.value));
				}
			};
			node.params?.forEach(addPattern);
			nextShadowed = locals;
		} else if (node.type === "BlockStatement" || node.type === "Program") {
			const locals = new Set(shadowed);
			for (const stmt of node.body ?? []) {
				const decl = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
				if (decl?.type === "VariableDeclaration") {
					for (const d of decl.declarations ?? []) {
						if (d.id?.type === "Identifier") locals.add(d.id.name);
					}
				} else if (decl?.type === "FunctionDeclaration" && decl.id?.name) {
					locals.add(decl.id.name);
				}
			}
			nextShadowed = locals;
		}

		if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
			const callee = unwrap(node.callee);
			if (callee?.type === "Identifier" && callee.name === "require" && node.arguments?.[0]?.type === "StringLiteral") {
				bump(moduleCategory(node.arguments[0].value));
			} else if (callee?.type === "Identifier" && callee.name === "fetch" && !nextShadowed.has("fetch")) {
				bump("fetch");
			} else if (callee?.type === "MemberExpression" || callee?.type === "OptionalMemberExpression") {
				const obj = unwrap(callee.object);
				const prop = memberProp(callee);
				if (
					prop === "fetch" &&
					obj?.type === "Identifier" &&
					(obj.name === "globalThis" || obj.name === "global") &&
					!nextShadowed.has(obj.name)
				) {
					bump("fetch");
				}
			}
		} else if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
			const obj = unwrap(node.object);
			const prop = memberProp(node);
			if (prop === "env" && obj?.type === "Identifier" && obj.name === "process" && !nextShadowed.has("process")) {
				bump("env");
			}
		}

		for (const [key, value] of Object.entries(node)) {
			if (IGNORED_KEYS.has(key) || !value) continue;
			if (Array.isArray(value)) {
				for (const item of value) {
					if (item && typeof item.type === "string") walk(item, nextShadowed);
				}
			} else if (typeof value.type === "string") {
				walk(value, nextShadowed);
			}
		}
	};

	walk(ast.program, new Set());
	const compact = {};
	let fileTotal = 0;
	for (const category of CATEGORIES) {
		if (counts[category] > 0) {
			compact[category] = counts[category];
			fileTotal += counts[category];
		}
	}
	return fileTotal > 0 ? { compact, total: fileTotal } : undefined;
}

function collectReport() {
	const files = {};
	const totals = { fs: 0, child_process: 0, fetch: 0, env: 0 };
	let total = 0;
	let scanned = 0;
	const entries = [];
	for (const dir of SCOPE_DIRS) {
		const absDir = join(root, dir);
		if (!existsSync(absDir)) continue;
		for (const path of walkTypeScriptFiles(absDir)) {
			scanned++;
			const rel = repoRelative(root, path);
			const raw = readText(path);
			if (!PREFILTER_MARKERS.some((marker) => raw.includes(marker))) continue;
			const result = scanAmbientEffects(rel, raw);
			if (!result) continue;
			entries.push([rel, result.compact]);
			total += result.total;
			for (const category of CATEGORIES) {
				totals[category] += result.compact[category] ?? 0;
			}
		}
	}
	entries.sort((a, b) => a[0].localeCompare(b[0]));
	for (const [rel, counts] of entries) files[rel] = counts;
	return { scanned, total, totals, files };
}

function main() {
	const update = process.argv.includes("--update");
	const report = collectReport();

	if (update) {
		const existing = existsSync(baselinePath) ? JSON.parse(readText(baselinePath)) : undefined;
		const failures = [];
		const nextFiles = {};
		if (existing?.files) {
			const keys = [...new Set([...Object.keys(report.files), ...Object.keys(existing.files)])].sort();
			for (const file of keys) {
				const prev = existing.files[file] ?? {};
				const curr = report.files[file] ?? {};
				const merged = {};
				for (const category of CATEGORIES) {
					const allowed = prev[category] ?? 0;
					const found = curr[category] ?? 0;
					if (found > allowed) failures.push(`${file} (${category}): grew from ${allowed} to ${found}`);
					const kept = allowed > 0 ? Math.min(allowed, found) : found;
					if (kept > 0) merged[category] = kept;
				}
				if (Object.keys(merged).length > 0) nextFiles[file] = merged;
			}
		} else {
			Object.assign(nextFiles, report.files);
		}
		if (failures.length > 0) {
			console.error("check-ambient-effects: refusing to raise baseline:");
			for (const failure of failures) console.error(`  ${failure}`);
			process.exit(1);
		}
		const totals = { fs: 0, child_process: 0, fetch: 0, env: 0 };
		let total = 0;
		for (const counts of Object.values(nextFiles)) {
			for (const category of CATEGORIES) {
				const n = counts[category] ?? 0;
				totals[category] += n;
				total += n;
			}
		}
		writeFileSync(
			baselinePath,
			`${JSON.stringify({ total, totals, files: nextFiles }, null, "\t")}\n`,
		);
		console.log(
			`check-ambient-effects: wrote baseline (${Object.keys(nextFiles).length} file(s), ${total} total site(s): fs=${totals.fs}, child_process=${totals.child_process}, fetch=${totals.fetch}, env=${totals.env}; ${report.scanned} scanned).`,
		);
		return;
	}

	if (!existsSync(baselinePath)) {
		console.error("check-ambient-effects: missing scripts/ambient-effects-baseline.json; run with --update once.");
		process.exit(1);
	}
	const baseline = JSON.parse(readText(baselinePath));
	const baseFiles = baseline.files ?? {};
	const failures = [];
	const shrunk = [];
	const allFiles = [...new Set([...Object.keys(report.files), ...Object.keys(baseFiles)])].sort();
	for (const file of allFiles) {
		const prev = baseFiles[file] ?? {};
		const curr = report.files[file] ?? {};
		for (const category of CATEGORIES) {
			const allowed = prev[category] ?? 0;
			const found = curr[category] ?? 0;
			if (found > allowed) {
				failures.push(`${file} (${category}): ${found} > baseline ${allowed}`);
			} else if (found < allowed) {
				shrunk.push(`${file} (${category}): ${allowed} -> ${found}`);
			}
		}
	}

	if (failures.length > 0) {
		console.error("check-ambient-effects: ambient-effects ratchet failed:");
		for (const failure of failures) console.error(`  ${failure}`);
		process.exit(1);
	}
	if (shrunk.length > 0) {
		console.log(
			`check-ambient-effects: ${shrunk.length} entry/entries shrank (${baseline.total} -> ${report.total}); run \`node scripts/check-ambient-effects.mjs --update\` to lower the baseline.`,
		);
	}
	console.log(
		`check-ambient-effects: ${report.total}/${baseline.total} ambient effect site(s) across ${Object.keys(report.files).length} file(s) (fs=${report.totals.fs}, child_process=${report.totals.child_process}, fetch=${report.totals.fetch}, env=${report.totals.env}; ${report.scanned} scanned).`,
	);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
