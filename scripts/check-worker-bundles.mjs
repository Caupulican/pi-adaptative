/**
 * Static import-graph guard for compiled Bun worker entrypoints.
 * Ensures no worker transitively imports the full `@caupulican/pi-ai` barrel,
 * `packages/ai/src/index.ts`, or `models.generated.{ts,js}` at runtime.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { repoRoot, toDisplayPath } from "./lib/cli-flags.mjs";
import { parseSource } from "./lib/source-parser.mjs";

const WORKER_ENTRYPOINTS = [
	"packages/coding-agent/src/utils/image-resize-worker.ts",
	"packages/coding-agent/src/core/tool-recovery-log-worker.ts",
	"packages/coding-agent/src/kernel/session/session-append-worker.ts",
];

const WORKSPACE_PACKAGE_DIRS = ["packages/ai", "packages/tui", "packages/coding-agent"];

const RESOLVE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"];
const EXTENSION_SWAPS = new Map([
	[".js", [".ts", ".tsx", ".js"]],
	[".mjs", [".mts", ".mjs"]],
	[".cjs", [".cts", ".cjs"]],
]);
const FORBIDDEN_MODELS_GENERATED = /(?:^|\/)models\.generated\.[jt]s$/;

function loadWorkspaceAliases() {
	const aliases = new Map();
	for (const relDir of WORKSPACE_PACKAGE_DIRS) {
		const pkgDir = join(repoRoot, relDir);
		const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
		const name = manifest.name;
		if (typeof name !== "string" || !manifest.exports) continue;
		for (const [subpath, target] of Object.entries(manifest.exports)) {
			if (subpath.includes("*")) continue;
			const specifier = subpath === "." ? name : `${name}/${subpath.slice(2)}`;
			const entry =
				typeof target === "string" ? target : (target?.["pi-source"] ?? target?.import ?? target?.default);
			if (typeof entry === "string") {
				aliases.set(specifier, resolve(pkgDir, entry));
			}
		}
	}
	return aliases;
}

function isFile(filePath) {
	try {
		return statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function resolveWithExtensions(basePath) {
	if (isFile(basePath)) return basePath;
	const ext = extname(basePath);
	const swaps = EXTENSION_SWAPS.get(ext);
	if (swaps) {
		const stem = basePath.slice(0, -ext.length);
		for (const replacement of swaps) {
			const candidate = stem + replacement;
			if (isFile(candidate)) return candidate;
		}
	}
	for (const extension of RESOLVE_EXTENSIONS) {
		const candidate = basePath + extension;
		if (isFile(candidate)) return candidate;
	}
	for (const extension of RESOLVE_EXTENSIONS) {
		const candidate = join(basePath, `index${extension}`);
		if (isFile(candidate)) return candidate;
	}
	return null;
}

function resolveSpecifier(specifier, fromFile, aliases) {
	const aliasTarget = aliases.get(specifier);
	if (aliasTarget) {
		return resolveWithExtensions(aliasTarget) ?? aliasTarget;
	}
	if (specifier.startsWith(".") || specifier.startsWith("/")) {
		const base = specifier.startsWith("/") ? specifier : resolve(dirname(fromFile), specifier);
		return resolveWithExtensions(base);
	}
	return null;
}

function forbiddenReason(specifier, resolvedPath) {
	if (specifier === "@caupulican/pi-ai") {
		return "bare @caupulican/pi-ai import";
	}
	if (FORBIDDEN_MODELS_GENERATED.test(specifier)) {
		return "models.generated import";
	}
	if (resolvedPath) {
		const rel = toDisplayPath(resolvedPath);
		if (rel === "packages/ai/src/index.ts" || rel === "packages/ai/dist/index.js") {
			return `resolves to ${rel}`;
		}
		if (FORBIDDEN_MODELS_GENERATED.test(rel)) {
			return `resolves to ${rel}`;
		}
	}
	return null;
}

function extractRuntimeSpecifiers(filePath) {
	const source = readFileSync(filePath, "utf8");
	const ast = parseSource(filePath, source);
	const specifiers = [];
	const seenNodes = new WeakSet();

	function visit(node) {
		if (!node || typeof node !== "object") return;
		if (seenNodes.has(node)) return;
		seenNodes.add(node);

		if (node.type === "ImportDeclaration") {
			if (node.importKind === "type") return;
			const hasValueSpecifier =
				node.specifiers.length === 0 ||
				node.specifiers.some((spec) => spec.type !== "ImportSpecifier" || spec.importKind !== "type");
			if (hasValueSpecifier && typeof node.source?.value === "string") {
				specifiers.push(node.source.value);
			}
			return;
		}
		if (node.type === "ExportNamedDeclaration") {
			if (!node.source || node.exportKind === "type") return;
			const hasValueSpecifier =
				node.specifiers.length === 0 ||
				node.specifiers.some((spec) => spec.type !== "ExportSpecifier" || spec.exportKind !== "type");
			if (hasValueSpecifier && typeof node.source.value === "string") {
				specifiers.push(node.source.value);
			}
			return;
		}
		if (node.type === "ExportAllDeclaration") {
			if (node.exportKind === "type") return;
			if (typeof node.source?.value === "string") {
				specifiers.push(node.source.value);
			}
			return;
		}
		if (node.type === "ImportExpression") {
			if (node.source?.type === "StringLiteral") {
				specifiers.push(node.source.value);
			}
			return;
		}

		for (const key of Object.keys(node)) {
			if (key === "loc" || key === "start" || key === "end" || key === "extra") continue;
			const value = node[key];
			if (Array.isArray(value)) {
				for (const item of value) visit(item);
			} else if (value && typeof value === "object" && typeof value.type === "string") {
				visit(value);
			}
		}
	}

	visit(ast.program);
	return specifiers;
}

function checkWorker(entryRel, aliases) {
	const entryPath = join(repoRoot, entryRel);
	if (!existsSync(entryPath)) {
		throw new Error(`Missing worker entrypoint: ${entryRel}`);
	}

	const visited = new Set([entryPath]);
	const queue = [{ file: entryPath, chain: [entryRel] }];
	const violations = [];

	while (queue.length > 0) {
		const { file, chain } = queue.shift();
		const specifiers = extractRuntimeSpecifiers(file);
		for (const specifier of specifiers) {
			const resolved = resolveSpecifier(specifier, file, aliases);
			const targetLabel = resolved ? toDisplayPath(resolved) : specifier;
			const nextChain = [...chain, `${specifier}${resolved ? ` -> ${targetLabel}` : ""}`];

			const reason = forbiddenReason(specifier, resolved);
			if (reason) {
				violations.push({ reason, chain: nextChain });
				continue;
			}
			if (!resolved || !isFile(resolved) || visited.has(resolved)) continue;
			visited.add(resolved);
			queue.push({ file: resolved, chain: [...chain, targetLabel] });
		}
	}

	return { entryRel, visitedCount: visited.size, violations };
}

const aliases = loadWorkspaceAliases();
const results = WORKER_ENTRYPOINTS.map((entry) => checkWorker(entry, aliases));
const allViolations = results.flatMap((result) =>
	result.violations.map((violation) => ({ entryRel: result.entryRel, ...violation })),
);

if (allViolations.length > 0) {
	console.error("Worker bundle static import guard failed:\n");
	for (const violation of allViolations) {
		console.error(`- [${violation.entryRel}] ${violation.reason}`);
		console.error(`  ${violation.chain.join("\n  -> ")}`);
	}
	process.exit(1);
}

for (const result of results) {
	console.log(`ok ${result.entryRel} (${result.visitedCount} modules visited)`);
}
