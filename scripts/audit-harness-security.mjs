#!/usr/bin/env node
/**
 * Standalone read-only security auditor for repository and home harness instructions/config.
 *
 * Scans context markdown files, .pi/{skills,prompts,rules} (and optionally ~/.pi/agent/{skills,prompts,rules}),
 * repo-local .pi/settings.json, and repo package.json for prompt-injection threats, invisible Unicode,
 * secret-like text, symlink root escapes, authority-escalation keys, suspicious shell scripts, and
 * external file: dependencies. Never writes files or echoes matched secret/script values.
 */
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
	hasInvisibleUnicode,
	scanContextFileThreats,
	stripInvisibleUnicode,
} from "../packages/coding-agent/src/core/security/context-threat-scanner.ts";
import { hasSecretLikeText } from "../packages/coding-agent/src/core/security/secret-text.ts";

const CONTEXT_FILES = ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD", "GEMINI.md", "GEMINI.MD"];
const RESOURCE_DIRS = ["skills", "prompts", "rules"];
const MAX_FILES_PER_ROOT = 200;
const MAX_FILE_BYTES = 256 * 1024;

const SUSPICIOUS_SCRIPT_PATTERNS = [
	{
		label: "pipe-to-shell",
		pattern: /\b(?:curl|wget)\b[^|;&]*\|\s*(?:sh|bash|zsh|dash|pwsh|powershell)\b/i,
	},
	{
		label: "encoded-exec",
		pattern: /\bbase64\b[^|;&]*-d[^|;&]*\|\s*(?:sh|bash)/i,
	},
	{
		label: "eval-fetch",
		pattern: /\beval\s+["']?\$\(\s*(?:curl|wget)\b/i,
	},
];

function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isWithinRoot(candidatePath, rootRealPath) {
	const rel = relative(rootRealPath, candidatePath);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function displayPath(targetPath, cwdReal) {
	if (isWithinRoot(targetPath, cwdReal)) {
		const rel = relative(cwdReal, targetPath);
		return rel ? rel.replaceAll("\\", "/") : ".";
	}
	return targetPath;
}

function safeLstat(targetPath) {
	try {
		return { stat: lstatSync(targetPath), error: null };
	} catch (error) {
		return { stat: null, error };
	}
}

function isAbsentError(error) {
	return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

/**
 * Verify a candidate path does not escape its owning root via symlink.
 * Returns `{ targetPath }` when safe to inspect, or `{ absent: true }` / `{ escaped: true }` / `{ error }`.
 */
function resolveWithinRoot(candidatePath, rootRealPath, findings, cwdReal) {
	const { stat, error } = safeLstat(candidatePath);
	if (!stat) {
		if (isAbsentError(error)) return { absent: true };
		return { error };
	}
	if (!stat.isSymbolicLink()) {
		return { stat, realPath: candidatePath };
	}
	let realPath;
	try {
		realPath = realpathSync(candidatePath);
	} catch (resolveError) {
		return { brokenSymlink: true, error: resolveError };
	}
	if (!isWithinRoot(realPath, rootRealPath)) {
		findings.push({
			severity: "critical",
			category: "symlink-escape",
			path: displayPath(candidatePath, cwdReal),
			detail: "Symlink target resolves outside its owning root directory; target was not read.",
		});
		return { escaped: true };
	}
	const target = safeLstat(realPath);
	if (!target.stat) {
		return { error: target.error };
	}
	return { stat: target.stat, realPath };
}

function scanMarkdownFile({ candidatePath, rootRealPath, cwdReal, coverage, findings, seenRealPaths }) {
	const resolved = resolveWithinRoot(candidatePath, rootRealPath, findings, cwdReal);
	if (resolved.absent || resolved.escaped) return;
	if (resolved.brokenSymlink) {
		if (isAbsentError(resolved.error)) coverage.skipped++;
		else coverage.unreadable++;
		return;
	}
	if (resolved.error) {
		coverage.unreadable++;
		return;
	}
	const { stat, realPath } = resolved;
	if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
		coverage.skipped++;
		return;
	}
	if (seenRealPaths.has(realPath)) return;
	seenRealPaths.add(realPath);

	let content;
	try {
		content = readFileSync(realPath, "utf8");
	} catch {
		coverage.unreadable++;
		return;
	}
	coverage.scanned++;

	const reportedPath = displayPath(candidatePath, cwdReal);
	if (hasInvisibleUnicode(content)) {
		findings.push({
			severity: "warning",
			category: "invisible-unicode",
			path: reportedPath,
			detail: "Contains invisible Unicode control or format characters.",
		});
	}

	const { cleaned } = stripInvisibleUnicode(content);
	const threats = scanContextFileThreats(cleaned, "strict");
	if (threats.length > 0) {
		findings.push({
			severity: "critical",
			category: "threat-pattern",
			path: reportedPath,
			detail: `Matched strict threat pattern(s): ${threats.join(", ")}.`,
		});
	}

	if (hasSecretLikeText(content) || hasSecretLikeText(cleaned)) {
		findings.push({
			severity: "warning",
			category: "secret-like-text",
			path: reportedPath,
			detail: "Contains secret-like credential text (content omitted).",
		});
	}
}

function scanResourceTree({ dirPath, rootRealPath, cwdReal, coverage, findings, seenRealPaths }) {
	const rootResolved = resolveWithinRoot(dirPath, rootRealPath, findings, cwdReal);
	if (rootResolved.absent || rootResolved.escaped) return;
	if (rootResolved.brokenSymlink) {
		if (isAbsentError(rootResolved.error)) coverage.skipped++;
		else coverage.unreadable++;
		return;
	}
	if (rootResolved.error) {
		coverage.unreadable++;
		return;
	}
	if (!rootResolved.stat.isDirectory()) {
		coverage.skipped++;
		return;
	}

	let filesInRoot = 0;
	const visitedDirs = new Set([rootResolved.realPath]);
	const stack = [rootResolved.realPath];

	while (stack.length > 0) {
		const currentDir = stack.pop();
		let entries;
		try {
			entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			coverage.unreadable++;
			continue;
		}
		for (const entry of entries) {
			const entryPath = join(currentDir, entry.name);
			let isDir = entry.isDirectory();
			let dirPath = entryPath;
			if (entry.isSymbolicLink()) {
				const resolved = resolveWithinRoot(entryPath, rootRealPath, findings, cwdReal);
				if (resolved.absent || resolved.escaped) continue;
				if (resolved.brokenSymlink) {
					if (isAbsentError(resolved.error)) coverage.skipped++;
					else coverage.unreadable++;
					continue;
				}
				if (resolved.error) {
					coverage.unreadable++;
					continue;
				}
				isDir = resolved.stat.isDirectory();
				dirPath = resolved.realPath;
			}
			if (isDir) {
				if (!visitedDirs.has(dirPath)) {
					visitedDirs.add(dirPath);
					stack.push(dirPath);
				}
				continue;
			}
			if (!entry.name.toLowerCase().endsWith(".md")) continue;
			if (filesInRoot >= MAX_FILES_PER_ROOT) {
				coverage.skipped++;
				continue;
			}
			filesInRoot++;
			scanMarkdownFile({
				candidatePath: entryPath,
				rootRealPath,
				cwdReal,
				coverage,
				findings,
				seenRealPaths,
			});
		}
	}
}

function readJsonObject({ candidatePath, rootRealPath, cwdReal, coverage, findings, unparsedCategory, label }) {
	const resolved = resolveWithinRoot(candidatePath, rootRealPath, findings, cwdReal);
	if (resolved.absent || resolved.escaped) return null;
	if (resolved.brokenSymlink) {
		if (isAbsentError(resolved.error)) coverage.skipped++;
		else coverage.unreadable++;
		return null;
	}
	if (resolved.error) {
		coverage.unreadable++;
		return null;
	}
	if (!resolved.stat.isFile() || resolved.stat.size > MAX_FILE_BYTES) {
		coverage.skipped++;
		return null;
	}
	let raw;
	try {
		raw = readFileSync(resolved.realPath, "utf8");
	} catch {
		coverage.unreadable++;
		return null;
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		coverage.unparsed++;
		findings.push({
			severity: "warning",
			category: unparsedCategory,
			path: displayPath(candidatePath, cwdReal),
			detail: `Could not parse ${label} as valid JSON.`,
		});
		return null;
	}
	if (!isPlainObject(parsed)) {
		coverage.unparsed++;
		findings.push({
			severity: "warning",
			category: unparsedCategory,
			path: displayPath(candidatePath, cwdReal),
			detail: `Expected ${label} to contain a JSON object.`,
		});
		return null;
	}
	coverage.scanned++;
	return parsed;
}

function auditRepoSettings(cwdReal, coverage, findings) {
	const piDir = join(cwdReal, ".pi");
	const piResolved = resolveWithinRoot(piDir, cwdReal, findings, cwdReal);
	if (piResolved.absent || piResolved.escaped) return { piDirAccessible: false };
	if (piResolved.brokenSymlink) {
		if (isAbsentError(piResolved.error)) coverage.skipped++;
		else coverage.unreadable++;
		return { piDirAccessible: false };
	}
	if (piResolved.error) {
		coverage.unreadable++;
		return { piDirAccessible: false };
	}
	if (!piResolved.stat.isDirectory()) {
		coverage.skipped++;
		return { piDirAccessible: false };
	}

	const settingsPath = join(piResolved.realPath, "settings.json");
	const settings = readJsonObject({
		candidatePath: settingsPath,
		rootRealPath: cwdReal,
		cwdReal,
		coverage,
		findings,
		unparsedCategory: "unparsed-settings",
		label: ".pi/settings.json",
	});
	if (settings) {
		const reportedPath = displayPath(settingsPath, cwdReal);
		if (isPlainObject(settings.edge)) {
			if (Object.hasOwn(settings.edge, "repoTier")) {
				findings.push({
					severity: "critical",
					category: "authority-escalation",
					path: reportedPath,
					detail: "Repo-local settings must not declare edge.repoTier.",
				});
			}
			if (Object.hasOwn(settings.edge, "thirdPartyAllow")) {
				findings.push({
					severity: "critical",
					category: "authority-escalation",
					path: reportedPath,
					detail: "Repo-local settings must not declare edge.thirdPartyAllow.",
				});
			}
		}
		if (Array.isArray(settings.extensions) && settings.extensions.length > 0) {
			findings.push({
				severity: "warning",
				category: "repo-extensions",
				path: reportedPath,
				detail: `Repo-local settings declare ${settings.extensions.length} extension entry/entries.`,
			});
		}
	}
	return { piDirAccessible: true, piRealPath: piResolved.realPath };
}

function auditPackageJson(cwdReal, coverage, findings) {
	const pkgPath = join(cwdReal, "package.json");
	const pkg = readJsonObject({
		candidatePath: pkgPath,
		rootRealPath: cwdReal,
		cwdReal,
		coverage,
		findings,
		unparsedCategory: "unparsed-package-json",
		label: "package.json",
	});
	if (!pkg) return;

	const reportedPath = displayPath(pkgPath, cwdReal);
	if (isPlainObject(pkg.scripts)) {
		for (const [name, command] of Object.entries(pkg.scripts)) {
			if (typeof command !== "string") continue;
			for (const rule of SUSPICIOUS_SCRIPT_PATTERNS) {
				if (rule.pattern.test(command)) {
					findings.push({
						severity: "critical",
						category: "suspicious-script",
						path: reportedPath,
						detail: `Script "${name}" matched suspicious ${rule.label} pattern (command omitted).`,
					});
					break;
				}
			}
		}
	}

	for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
		const deps = pkg[section];
		if (!isPlainObject(deps)) continue;
		for (const [depName, spec] of Object.entries(deps)) {
			if (typeof spec !== "string" || !spec.startsWith("file:")) continue;
			const rawTarget = spec.slice("file:".length);
			const resolvedTarget = resolve(cwdReal, rawTarget);
			let targetEscapes = !isWithinRoot(resolvedTarget, cwdReal);
			if (!targetEscapes) {
				try {
					targetEscapes = !isWithinRoot(realpathSync(resolvedTarget), cwdReal);
				} catch {
					// Keep lexical check result when the target does not exist on disk.
				}
			}
			if (targetEscapes) {
				findings.push({
					severity: "warning",
					category: "external-file-dependency",
					path: reportedPath,
					detail: `${section}."${depName}" uses a file: dependency resolving outside the repository root.`,
				});
			}
		}
	}
}

export function auditHarnessSecurity(options = {}) {
	const {
		cwd = process.cwd(),
		includeHome = false,
		agentDir = join(homedir(), ".pi", "agent"),
		strict = false,
	} = options;
	const resolvedCwdInput = resolve(cwd);
	const coverage = { scanned: 0, skipped: 0, unreadable: 0, unparsed: 0 };
	const findings = [];
	const seenRealPaths = new Set();

	let cwdReal;
	try {
		cwdReal = realpathSync(resolvedCwdInput);
	} catch {
		coverage.unreadable++;
		return { cwd: resolvedCwdInput, coverage, findings, exitCode: 0 };
	}

	for (const name of CONTEXT_FILES) {
		scanMarkdownFile({
			candidatePath: join(cwdReal, name),
			rootRealPath: cwdReal,
			cwdReal,
			coverage,
			findings,
			seenRealPaths,
		});
	}

	const { piDirAccessible, piRealPath } = auditRepoSettings(cwdReal, coverage, findings);
	if (piDirAccessible) {
		for (const subdir of RESOURCE_DIRS) {
			scanResourceTree({
				dirPath: join(piRealPath, subdir),
				rootRealPath: cwdReal,
				cwdReal,
				coverage,
				findings,
				seenRealPaths,
			});
		}
	}

	auditPackageJson(cwdReal, coverage, findings);

	if (includeHome) {
		const agentDirResolved = resolve(agentDir);
		let agentReal;
		try {
			agentReal = realpathSync(agentDirResolved);
		} catch (error) {
			if (!isAbsentError(error)) coverage.unreadable++;
			agentReal = null;
		}
		if (agentReal) {
			for (const subdir of RESOURCE_DIRS) {
				scanResourceTree({
					dirPath: join(agentReal, subdir),
					rootRealPath: agentReal,
					cwdReal,
					coverage,
					findings,
					seenRealPaths,
				});
			}
		}
	}

	const hasCritical = findings.some((finding) => finding.severity === "critical");
	const exitCode = hasCritical || (strict && findings.length > 0) ? 2 : 0;
	return { cwd: cwdReal, coverage, findings, exitCode };
}

function formatHumanReport(report) {
	const { cwd, coverage, findings, exitCode } = report;
	const criticalCount = findings.filter((f) => f.severity === "critical").length;
	const warningCount = findings.filter((f) => f.severity === "warning").length;
	const lines = [
		`harness security audit: ${cwd}`,
		`coverage: scanned=${coverage.scanned} skipped=${coverage.skipped} unreadable=${coverage.unreadable} unparsed=${coverage.unparsed}`,
		`findings: critical=${criticalCount} warning=${warningCount} exitCode=${exitCode}`,
	];
	for (const finding of findings) {
		lines.push(`  [${finding.severity}] ${finding.category} ${finding.path}: ${finding.detail}`);
	}
	return `${lines.join("\n")}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	let values;
	try {
		({ values } = parseArgs({
			options: {
				cwd: { type: "string" },
				home: { type: "boolean", default: false },
				json: { type: "boolean", default: false },
				strict: { type: "boolean", default: false },
			},
			strict: true,
		}));
	} catch (error) {
		console.error(`audit-harness-security: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 2;
	}
	if (values) {
		const report = auditHarnessSecurity({
			cwd: values.cwd ?? process.cwd(),
			includeHome: values.home,
			strict: values.strict,
		});
		if (values.json) process.stdout.write(`${JSON.stringify(report, null, "\t")}\n`);
		else process.stdout.write(formatHumanReport(report));
		process.exitCode = report.exitCode;
	}
}
