import { countLines, repoRelative } from "./lib/ratchet-files.mjs";
import { sha256Hex } from "../packages/coding-agent/src/kernel/utils/sha256.ts";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { extname, join, resolve } from "node:path";

export const CLONE_SOURCE_ROOTS = [
	"packages/ai/src",
	"packages/ai/scripts",
	"packages/coding-agent/src",
	"packages/coding-agent/scripts",
	"packages/tui/src",
	"packages/tui/native",
	"scripts",
];

export const CLONE_FORMATS = [
	"typescript",
	"tsx",
	"javascript",
	"jsx",
	"python",
	"bash",
	"powershell",
	"css",
	"markup",
	"c",
	"c-header",
	"cpp",
];

export const CLONE_CROSS_FORMATS = "javascript,jsx,typescript,tsx;c,c-header,cpp";

export const CLONE_LIMITS = Object.freeze({
	maxBytes: 2 * 1024 * 1024,
	maxLines: 20_000,
	minLines: 5,
	minTokens: 50,
});

export const CLONE_EXCLUSIONS = new Map([
	[
		"packages/ai/src/models.generated.ts",
		{ kind: "generated", owner: "packages/ai/scripts/generate-models.ts" },
	],
	[
		"packages/ai/src/image-models.generated.ts",
		{ kind: "generated", owner: "packages/ai/scripts/generate-image-models.ts" },
	],
	[
		"packages/coding-agent/src/core/export-html/vendor/highlight.min.js",
		{ kind: "vendored", marker: "Highlight.js" },
	],
	[
		"packages/coding-agent/src/core/export-html/vendor/marked.min.js",
		{ kind: "vendored", marker: "marked v" },
	],
]);

const NON_PRODUCTION_GLOBS = ["**/*.test.*", "**/*.spec.*"];
const SOURCE_EXTENSIONS = new Set([
	".ts",
	".tsx",
	".mts",
	".cts",
	".js",
	".jsx",
	".mjs",
	".cjs",
	".py",
	".sh",
	".ps1",
	".css",
	".html",
	".c",
	".h",
	".cpp",
]);

export const CLONE_SCANNER_IGNORES = [...NON_PRODUCTION_GLOBS, ...CLONE_EXCLUSIONS.keys()];

function isNonProductionSource(filePath) {
	const filename = filePath.slice(filePath.lastIndexOf("/") + 1);
	return filename.includes(".test.") || filename.includes(".spec.");
}

export function discoverCloneCandidates(
	repositoryRoot,
	{ exclusions = CLONE_EXCLUSIONS, sourceRoots = CLONE_SOURCE_ROOTS } = {},
) {
	validateCloneExclusions(repositoryRoot, exclusions);
	const candidates = [];

	function visit(directory) {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const absolutePath = join(directory, entry.name);
			const repositoryPath = repoRelative(repositoryRoot, absolutePath);
			if (entry.isSymbolicLink()) {
				throw new Error(`production clone scope contains unsupported symlink: ${repositoryPath}`);
			}
			if (entry.isDirectory()) {
				visit(absolutePath);
				continue;
			}
			if (!entry.isFile() || !SOURCE_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
			if (isNonProductionSource(repositoryPath) || exclusions.has(repositoryPath)) continue;

			const source = readFileSync(absolutePath);
			candidates.push({
				sha256: sha256Hex(source),
				bytes: source.length,
				lines: source.length ? countLines(source.toString("utf8")) : 0,
				path: repositoryPath,
			});
		}
	}

	for (const sourceRoot of sourceRoots) {
		const absoluteRoot = resolve(repositoryRoot, sourceRoot);
		const rootStat = lstatSync(absoluteRoot);
		if (rootStat.isSymbolicLink()) throw new Error(`production clone root is a symlink: ${sourceRoot}`);
		if (!rootStat.isDirectory()) throw new Error(`production clone root is not a directory: ${sourceRoot}`);
		visit(absoluteRoot);
	}

	validateCandidateLimits(candidates);
	return candidates.sort((left, right) => left.path.localeCompare(right.path));
}

function validateCloneExclusions(repositoryRoot, exclusions) {
	for (const [repositoryPath, exclusion] of exclusions) {
		const absolutePath = resolve(repositoryRoot, repositoryPath);
		const stat = lstatSync(absolutePath);
		if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`clone exclusion is not an owned regular file: ${repositoryPath}`);
		const header = readFileSync(absolutePath, "utf8").slice(0, 256);

		if (exclusion.kind === "generated") {
			if (!header.includes("auto-generated") || !lstatSync(resolve(repositoryRoot, exclusion.owner)).isFile()) {
				throw new Error(`clone exclusion lost generated-source proof: ${repositoryPath}`);
			}
			continue;
		}

		if (!repositoryPath.includes("/vendor/") || !header.includes(exclusion.marker)) {
			throw new Error(`clone exclusion lost vendored-source proof: ${repositoryPath}`);
		}
	}
}

function validateCandidateLimits(candidates) {
	for (const candidate of candidates) {
		if (candidate.lines > CLONE_LIMITS.maxLines) {
			throw new Error(`${candidate.path}: ${candidate.lines} lines exceeds clone scanner maxLines ${CLONE_LIMITS.maxLines}`);
		}
		if (candidate.bytes > CLONE_LIMITS.maxBytes) {
			throw new Error(`${candidate.path}: ${candidate.bytes} bytes exceeds clone scanner maxSize ${CLONE_LIMITS.maxBytes}`);
		}
	}
}

export function validateCloneReport(report, expectedSources) {
	if (!report || typeof report !== "object" || !Array.isArray(report.duplicates)) {
		throw new Error("jscpd JSON report is missing its duplicates array");
	}
	const total = report.statistics?.total;
	if (!total || !Number.isInteger(total.sources) || !Number.isInteger(total.clones)) {
		throw new Error("jscpd JSON report is missing integer total source and clone counts");
	}
	if (expectedSources !== undefined && total.sources !== expectedSources) {
		throw new Error(`jscpd analyzed ${total.sources} of ${expectedSources} candidate files`);
	}
	if (report.duplicates.length !== total.clones) {
		throw new Error(`jscpd reported ${total.clones} clones but emitted ${report.duplicates.length} clone records`);
	}
	if (total.clones > 0) {
		throw new Error(`${total.clones} production textual clone candidate${total.clones === 1 ? "" : "s"} remain`);
	}
	return total;
}

export function validateCoverageSummary(output, expectedSources) {
	const normalizedOutput = output.replace(/\u001b\[[0-9;]*m/gu, "");
	const match = /\bin (\d+) \(\d+ formats?\) files\./u.exec(normalizedOutput);
	if (!match) throw new Error("jscpd coverage scan did not emit its analyzed-file summary");
	const analyzedSources = Number(match[1]);
	if (analyzedSources !== expectedSources) {
		throw new Error(`jscpd coverage scan analyzed ${analyzedSources} of ${expectedSources} eligible candidate files`);
	}
	return analyzedSources;
}

const IMPLEMENTATION_CLONE_METRICS = [
	["maxImplementationFamilies", "implementation clone families"],
	["maxCrossFileImplementationFamilies", "cross-file implementation clone families"],
	["maxImplementationSites", "implementation clone sites"],
];

export function evaluateImplementationCloneRatchet(findings, ratchet) {
	if (!Array.isArray(findings)) {
		throw new Error("implementation clone analysis is missing its findings array");
	}
	if (!ratchet || typeof ratchet !== "object") {
		throw new Error("implementation clone ratchet must be an object");
	}
	for (const [key] of IMPLEMENTATION_CLONE_METRICS) {
		if (!Number.isInteger(ratchet[key]) || ratchet[key] < 0) {
			throw new Error(`implementation clone ratchet ${key} must be a non-negative integer`);
		}
	}
	const implementation = findings.filter((item) => item?.kind === "implementation");
	const actuals = {
		maxImplementationFamilies: implementation.length,
		maxCrossFileImplementationFamilies: implementation.filter((item) => item.crossFile === true).length,
		maxImplementationSites: implementation.reduce(
			(sum, item) => sum + (Array.isArray(item.sites) ? item.sites.length : 0),
			0,
		),
	};
	const failures = [];
	const shrunk = [];
	const nextRatchet = { ...ratchet };
	for (const [key, label] of IMPLEMENTATION_CLONE_METRICS) {
		const limit = ratchet[key];
		const actual = actuals[key];
		if (actual > limit) {
			failures.push(
				`${label} grew from ${limit} to ${actual} (+${actual - limit}); consolidate duplicate logic instead of raising ${key}.`,
			);
			nextRatchet[key] = limit;
		} else if (actual < limit) {
			shrunk.push(`${label}: ${limit} -> ${actual}`);
			nextRatchet[key] = actual;
		}
	}
	return {
		families: actuals.maxImplementationFamilies,
		crossFileFamilies: actuals.maxCrossFileImplementationFamilies,
		sites: actuals.maxImplementationSites,
		failures,
		shrunk,
		nextRatchet,
	};
}
