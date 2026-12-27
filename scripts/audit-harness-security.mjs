#!/usr/bin/env node
/**
 * Standalone read-only security auditor for repository and home harness instructions/config.
 *
 * Scans context markdown files, .pi/{skills,prompts,rules} (and optionally ~/.pi/agent/{skills,prompts,rules}),
 * repo-local .pi/settings.json, and repo package.json for prompt-injection threats, invisible Unicode,
 * secret-like text, symlink root escapes, authority-escalation keys, suspicious shell scripts, and
 * external file: dependencies. Never writes files or echoes matched secret/script values.
 */
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, win32 as win32Path } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { getAgentDir } from "../packages/coding-agent/src/config.ts";
import {
	hasInvisibleUnicode,
	scanContextFileThreats,
	stripInvisibleUnicode,
} from "../packages/coding-agent/src/core/security/context-threat-scanner.ts";
import {
	cleanRedactBound,
	hasCredentialLiteral,
	hasMaskableSecretText,
} from "../packages/coding-agent/src/core/security/secret-text.ts";
import {
	BoundedReadError,
	FileSnapshotChangedError,
	readFileDescriptorBoundedSync,
	withStableFileDescriptorSync,
} from "../packages/coding-agent/src/kernel/storage/bounded-file.ts";
import {
	classifyPosixShellInvocation,
	possibleScriptRange,
	tokenPosixExpansion,
} from "../packages/coding-agent/src/kernel/tool-contracts/posix-shell-options.ts";
import { pathContains } from "../packages/coding-agent/src/kernel/utils/paths.ts";
import { stripAnsi } from "../packages/coding-agent/src/utils/ansi.ts";

const CONTEXT_FILES = ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD", "GEMINI.md", "GEMINI.MD"];
const RESOURCE_DIRS = ["skills", "prompts", "rules"];
const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const MAX_FILES_PER_ROOT = 200;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_LABEL_CHARS = 160;
const MAX_QUOTE_DEPTH = 2;
const MAX_EXEC_SUBST_DEPTH = 16;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:(?:[\\/]|$)/;
const OUTPUT_CMD_HEAD_RE = /\s*(?:echo|printf)\b/y;
const SHELL_RECEIVER_RE = /^(?:sh|bash|zsh|dash|pwsh|powershell)(?:\.exe)?$/i;
const EXEC_SHELL_CMD_RE = /^(?:sh|bash|zsh|dash|ksh|ash|mksh|pwsh|powershell)(?:\.exe)?$/i;
const SHELL_RECEIVER_WRAPPER_RE = /^(?:env|command|exec)$/;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PRODUCER_CURL_RE = /\b(?:curl|wget)\b/i;
const PRODUCER_BASE64_RE = /\bbase64\b/i;
const BASE64_DECODE_FLAG_RE = /(?:^|\s)(?:-[A-Za-z]*d[A-Za-z]*|--decode)(?:\s|$)/i;
const EVAL_FETCH_RE = /\beval\s+["']?\$\(\s*(?:curl|wget)\b/gi;
const EVAL_SINGLE_QUOTED_RE = /\beval\s+'([^']*)'/gi;
const EVAL_SINGLE_PAYLOAD_RE = /^\$\(\s*(?:curl|wget)\b/i;

function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeLabel(value) {
	return cleanRedactBound(stripAnsi(String(value)), MAX_LABEL_CHARS);
}

function displayPath(targetPath, cwdReal) {
	const raw = pathContains(cwdReal, targetPath)
		? relative(cwdReal, targetPath).replaceAll("\\", "/") || "."
		: targetPath;
	return sanitizeLabel(raw);
}

function fileIdentityKey(stat, realPath) {
	return stat.dev > 0 ? `${stat.dev}:${stat.ino}` : process.platform === "win32" ? realPath.toLowerCase() : realPath;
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
 * Returns `{ stat, realPath }` when safe to inspect, or `{ absent: true }` / `{ escaped: true }` / `{ brokenSymlink: true, error }` / `{ error }`.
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
	if (!pathContains(rootRealPath, realPath)) {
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

/**
 * Consume non-target outcomes from `resolveWithinRoot` and update coverage counters.
 * Returns `true` when the caller should skip further inspection of this path.
 */
function handleUnresolved(resolved, coverage) {
	if (resolved.absent || resolved.escaped) return true;
	if (resolved.brokenSymlink) {
		if (isAbsentError(resolved.error)) coverage.skipped++;
		else coverage.unreadable++;
		return true;
	}
	if (resolved.error) {
		coverage.unreadable++;
		return true;
	}
	return false;
}

function sameInodeIdentity(left, right) {
	return left.dev === right.dev && left.ino === right.ino;
}

function readBoundedTextOrRecord(filePath, label, coverage, expectedStat, allowedRoot) {
	try {
		return withStableFileDescriptorSync(filePath, label, (fd, openedBefore) => {
			if (expectedStat && !sameInodeIdentity(expectedStat, openedBefore)) {
				throw new FileSnapshotChangedError(`${label} identity changed before opening.`);
			}
			if (allowedRoot) {
				const currentReal = realpathSync(filePath);
				if (!pathContains(allowedRoot, currentReal)) {
					throw new FileSnapshotChangedError(`${label} resolved outside its allowed root.`);
				}
				if (!sameInodeIdentity(openedBefore, lstatSync(currentReal))) {
					throw new FileSnapshotChangedError(`${label} path swapped away from the opened descriptor.`);
				}
			}
			if (openedBefore.size > MAX_FILE_BYTES) {
				throw new BoundedReadError(`${label} exceeds its byte limit.`, "limit");
			}
			const content = readFileDescriptorBoundedSync(fd, openedBefore.size);
			if (!content || content.byteLength !== openedBefore.size) {
				throw new FileSnapshotChangedError(`${label} changed while it was being read.`);
			}
			return content.toString("utf-8");
		});
	} catch (error) {
		if (error instanceof BoundedReadError && error.reason === "limit") coverage.skipped++;
		else {
			// FileSnapshotChangedError and all other read errors count as unreadable.
			coverage.unreadable++;
		}
		return null;
	}
}

function scanMarkdownFile({ candidatePath, rootRealPath, cwdReal, coverage, findings, seenFileKeys }) {
	const resolved = resolveWithinRoot(candidatePath, rootRealPath, findings, cwdReal);
	if (handleUnresolved(resolved, coverage)) return;
	const { stat, realPath } = resolved;
	if (!stat.isFile()) {
		coverage.skipped++;
		return;
	}
	const idKey = fileIdentityKey(stat, realPath);
	if (seenFileKeys.has(idKey)) return;
	seenFileKeys.add(idKey);

	const reportedPath = displayPath(candidatePath, cwdReal);
	const content = readBoundedTextOrRecord(realPath, reportedPath, coverage, stat, rootRealPath);
	if (content === null) return;
	coverage.scanned++;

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

	if (hasMaskableSecretText(content) || hasMaskableSecretText(cleaned)) {
		findings.push({
			severity: "warning",
			category: "secret-like-text",
			path: reportedPath,
			detail: "Contains secret-like credential text (content omitted).",
		});
	}
}

function scanContextFiles({ rootRealPath, cwdReal, coverage, findings, seenFileKeys }) {
	for (const name of CONTEXT_FILES) {
		scanMarkdownFile({
			candidatePath: join(rootRealPath, name),
			rootRealPath,
			cwdReal,
			coverage,
			findings,
			seenFileKeys,
		});
	}
}

function scanResourceTree({ dirPath, rootRealPath, cwdReal, coverage, findings, seenFileKeys }) {
	const rootResolved = resolveWithinRoot(dirPath, rootRealPath, findings, cwdReal);
	if (handleUnresolved(rootResolved, coverage)) return;
	if (!rootResolved.stat.isDirectory()) {
		coverage.skipped++;
		return;
	}

	let filesInRoot = 0;
	const visitedDirs = new Set([fileIdentityKey(rootResolved.stat, rootResolved.realPath)]);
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
			let entryStat = null;
			let isDir = entry.isDirectory();
			let nextDirPath = entryPath;
			if (entry.isSymbolicLink()) {
				const resolved = resolveWithinRoot(entryPath, rootRealPath, findings, cwdReal);
				if (handleUnresolved(resolved, coverage)) continue;
				entryStat = resolved.stat;
				isDir = entryStat.isDirectory();
				nextDirPath = resolved.realPath;
			}
			if (isDir) {
				if (!entryStat) {
					const checked = resolveWithinRoot(entryPath, rootRealPath, findings, cwdReal);
					if (handleUnresolved(checked, coverage)) continue;
					if (!checked.stat.isDirectory()) {
						coverage.skipped++;
						continue;
					}
					entryStat = checked.stat;
					nextDirPath = checked.realPath;
				}
				const dirKey = fileIdentityKey(entryStat, nextDirPath);
				if (!visitedDirs.has(dirKey)) {
					visitedDirs.add(dirKey);
					stack.push(nextDirPath);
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
				seenFileKeys,
			});
		}
	}
}

function readJsonObject({
	candidatePath,
	rootRealPath,
	cwdReal,
	coverage,
	findings,
	unparsedCategory,
	label,
	checkCredentials = false,
}) {
	const resolved = resolveWithinRoot(candidatePath, rootRealPath, findings, cwdReal);
	if (handleUnresolved(resolved, coverage)) return null;
	if (!resolved.stat.isFile()) {
		coverage.skipped++;
		return null;
	}
	const reportedPath = displayPath(candidatePath, cwdReal);
	const raw = readBoundedTextOrRecord(resolved.realPath, label, coverage, resolved.stat, rootRealPath);
	if (raw === null) return null;

	if (checkCredentials && hasCredentialLiteral(raw)) {
		findings.push({
			severity: "warning",
			category: "secret-like-text",
			path: reportedPath,
			detail: "Contains secret-like credential text (content omitted).",
		});
	}

	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		coverage.unparsed++;
		findings.push({
			severity: "warning",
			category: unparsedCategory,
			path: reportedPath,
			detail: `Could not parse ${label} as valid JSON.`,
		});
		return null;
	}
	if (!isPlainObject(parsed)) {
		coverage.unparsed++;
		findings.push({
			severity: "warning",
			category: unparsedCategory,
			path: reportedPath,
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
	if (handleUnresolved(piResolved, coverage)) return { piDirAccessible: false };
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
		checkCredentials: true,
	});
	if (settings) {
		const reportedPath = displayPath(settingsPath, cwdReal);
		if (isPlainObject(settings.edge)) {
			for (const forbiddenKey of ["repoTier", "thirdPartyAllow"]) {
				if (Object.hasOwn(settings.edge, forbiddenKey)) {
					findings.push({
						severity: "critical",
						category: "authority-escalation",
						path: reportedPath,
						detail: `Repo-local settings must not declare edge.${forbiddenKey}.`,
					});
				}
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

function resolveNearestRealPath(targetPath) {
	let current = targetPath;
	const suffixes = [];
	while (true) {
		try {
			const real = realpathSync(current);
			return { resolved: suffixes.length ? join(real, ...suffixes.reverse()) : real, indeterminate: false };
		} catch (error) {
			if (!isAbsentError(error)) return { resolved: null, indeterminate: true };
			const entry = safeLstat(current);
			if (entry.stat?.isSymbolicLink()) {
				return {
					resolved: null,
					indeterminate: true,
					reason: "uses a file: dependency traversing a dangling symlink whose target could not be verified",
				};
			}
			if (entry.error && !isAbsentError(entry.error)) {
				return { resolved: null, indeterminate: true };
			}
			const parent = dirname(current);
			if (parent === current) return { resolved: null, indeterminate: true };
			suffixes.push(basename(current));
			current = parent;
		}
	}
}

function checkFileDependency(spec, cwdReal) {
	let decoded;
	if (spec.startsWith("file://")) {
		try {
			decoded = fileURLToPath(spec);
		} catch {
			return { flagged: true, reason: "uses a malformed file: URL that could not be resolved" };
		}
	} else {
		try {
			decoded = decodeURIComponent(spec.slice("file:".length));
		} catch {
			return { flagged: true, reason: "uses a malformed percent-encoded file: dependency" };
		}
	}
	if (decoded === "~") decoded = homedir();
	else if (decoded.startsWith("~/") || decoded.startsWith("~\\")) decoded = join(homedir(), decoded.slice(2));

	if (WINDOWS_DRIVE_RE.test(decoded) && process.platform !== "win32") {
		return { flagged: true, reason: "uses a Windows-drive file: dependency resolving outside the repository root" };
	}

	const pathOps = process.platform === "win32" ? win32Path : undefined;
	const lexicalTarget = WINDOWS_DRIVE_RE.test(decoded)
		? win32Path.resolve(cwdReal, decoded)
		: resolve(cwdReal, decoded);
	if (!pathContains(cwdReal, lexicalTarget, pathOps)) {
		return { flagged: true, reason: "uses a file: dependency resolving outside the repository root" };
	}
	const physical = resolveNearestRealPath(lexicalTarget);
	if (physical.indeterminate) {
		return {
			flagged: true,
			reason: physical.reason ?? "uses a file: dependency whose resolution could not be verified",
		};
	}
	return pathContains(cwdReal, physical.resolved, pathOps)
		? { flagged: false }
		: { flagged: true, reason: "uses a file: dependency resolving outside the repository root" };
}

function skipLineContinuation(command, i, limit) {
	if (command[i] !== "\\" || i + 1 >= limit) return i;
	if (command[i + 1] === "\n") return i + 2;
	if (command[i + 1] === "\r" && i + 2 < limit && command[i + 2] === "\n") return i + 3;
	return i;
}

function nextLogicalIdx(text, idx, end) {
	let p = idx;
	while (p < end && text[p] === "\\") {
		const after = skipLineContinuation(text, p, end);
		if (after === p) break;
		p = after;
	}
	return p;
}

function skipHorizontalSpace(command, start, limit, allowNewlines = false) {
	let i = start;
	while (i < limit) {
		const next = skipLineContinuation(command, i, limit);
		if (next !== i) {
			i = next;
			continue;
		}
		const ch = command[i];
		if (ch === " " || ch === "\t" || (allowNewlines && (ch === "\n" || ch === "\r"))) {
			i++;
			continue;
		}
		break;
	}
	return i;
}

function matchUnquotedRedirOp(src, i, limit) {
	const ch = src[i];
	const i1 = nextLogicalIdx(src, i + 1, limit);
	const next = i1 < limit ? src[i1] : "";
	if (ch === ">") return next === "|" || next === "&" || next === ">" ? i1 + 1 - i : 1;
	if (ch === "<") {
		if (next === "<") {
			const i2 = nextLogicalIdx(src, i1 + 1, limit);
			const third = i2 < limit ? src[i2] : "";
			return third === "<" || third === "-" ? i2 + 1 - i : i1 + 1 - i;
		}
		return next === "&" || next === ">" ? i1 + 1 - i : 1;
	}
	if (ch === "&" && next === ">") {
		const i2 = nextLogicalIdx(src, i1 + 1, limit);
		return i2 < limit && src[i2] === ">" ? i2 + 1 - i : i1 + 1 - i;
	}
	return 0;
}

function stepNestedSubst(
	command,
	j,
	end,
	nest,
	budget,
	includeParam = false,
	insideDouble = false,
	substSink = null,
	markUnclosed = true,
) {
	const ch = command[j];
	const nextIdx = ch === "$" ? nextLogicalIdx(command, j + 1, end) : j + 1;
	if (ch === "`" || (ch === "$" && nextIdx < end && command[nextIdx] === "(")) {
		const isBacktick = ch === "`";
		const bodyStart = isBacktick ? j + 1 : nextIdx + 1;
		const closeIdx = findSubstClose(command, bodyStart, end, isBacktick, nest + 1, budget, markUnclosed);
		if (substSink) {
			substSink.out.push({
				text: command.slice(bodyStart, closeIdx),
				start: substSink.baseOffset + bodyStart,
				openIdx: j,
				bodyStart,
				bodyEnd: closeIdx,
				closeIdx,
				nextDepth: nest + 2,
			});
		}
		return closeIdx;
	}
	if (includeParam && ch === "$" && nextIdx < end && command[nextIdx] === "{")
		return findParamSubstClose(command, nextIdx + 1, end, nest + 1, budget, insideDouble, substSink, markUnclosed);
	return -1;
}

function stepSubstEscapeOrSingleQuote(command, j, end, scan) {
	const ch = command[j];
	if (scan.quote === "'") {
		if (ch === "'") scan.quote = null;
		return j;
	}
	if (ch === "\\" && j + 1 < end) {
		const cont = skipLineContinuation(command, j, end);
		scan.escapedChar = cont <= j;
		return cont > j ? cont - 1 : j + 1;
	}
	return -1;
}

function findParamSubstClose(
	command,
	bodyStart,
	end,
	nest = 0,
	budget = null,
	insideDouble = false,
	substSink = null,
	markUnclosed = true,
) {
	if (nest >= MAX_EXEC_SUBST_DEPTH) {
		if (budget) budget.incomplete = true;
		return end;
	}
	const scan = { quote: null, escapedChar: false };
	for (let j = bodyStart; j < end; j++) {
		const ch = command[j];
		const nextJ = stepSubstEscapeOrSingleQuote(command, j, end, scan);
		if (nextJ !== -1) {
			j = nextJ;
			continue;
		}
		const nested = stepNestedSubst(
			command,
			j,
			end,
			nest,
			budget,
			true,
			insideDouble || scan.quote === '"',
			substSink,
			markUnclosed,
		);
		if (nested !== -1) {
			j = nested;
			continue;
		}
		if (scan.quote === '"') {
			if (ch === '"') scan.quote = null;
			continue;
		}
		if (ch === '"' || (!insideDouble && ch === "'")) {
			scan.quote = ch;
			continue;
		}
		if (ch === "}") return j;
	}
	if (markUnclosed && budget) budget.incomplete = true;
	return end;
}

function readShellToken(
	command,
	start,
	{ allowLeadingNewline = false, limit = command.length, stopAtHash = true, budget = null } = {},
) {
	let i = skipHorizontalSpace(command, start, limit, allowLeadingNewline);
	if (
		i >= limit ||
		/[;|\n\r)]/.test(command[i]) ||
		(stopAtHash && command[i] === "#") ||
		(command[i] === "&" && command[nextLogicalIdx(command, i + 1, limit)] !== ">")
	) {
		return null;
	}
	let raw = "";
	let unquoted = "";
	let quote = null;
	let redir = null;
	let incomplete = false;
	const appendChar = (r, u = r) => {
		raw += r;
		unquoted += u;
		if (redir !== null) {
			redir.operandRaw += r;
			redir.operand += u;
		}
	};
	const tryConsumeSubst = (inDouble = false) => {
		const substBudget = { incomplete: false };
		const closeIdx = stepNestedSubst(command, i, limit, -1, substBudget, true, inDouble);
		if (closeIdx === -1) return false;
		if (substBudget.incomplete || closeIdx >= limit) incomplete = true;
		const nextIdx = closeIdx < limit ? closeIdx + 1 : limit;
		const chunk = command.slice(i, nextIdx);
		appendChar(chunk, chunk);
		i = nextIdx;
		return true;
	};
	while (i < limit) {
		const ch = command[i];
		if (quote === "'") {
			if (ch === "'") quote = null;
			appendChar(ch, ch === "'" ? "" : ch);
			i++;
			continue;
		}
		if (ch === "\\") {
			const cont = skipLineContinuation(command, i, limit);
			if (cont !== i) {
				i = cont;
				continue;
			}
			if (i + 1 < limit) {
				appendChar(ch + command[i + 1], command[i + 1]);
				i += 2;
				continue;
			}
		}
		if (quote === '"') {
			if (tryConsumeSubst(true)) continue;
			if (ch === '"') quote = null;
			appendChar(ch, ch === '"' ? "" : ch);
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			appendChar(ch, "");
			i++;
			continue;
		}
		if (tryConsumeSubst()) continue;
		const redirLen = matchUnquotedRedirOp(command, i, limit);
		if (redirLen > 0) {
			if (redir !== null) break;
			const opRaw = command.slice(i, i + redirLen);
			const op = opRaw.replace(/\\\r?\n/g, "");
			if (raw === "" || (op[0] !== "&" && /^\d+$/.test(raw))) {
				redir = { fd: raw, op, operandRaw: "", operand: "" };
				raw += opRaw;
				unquoted += op;
				i += redirLen;
				continue;
			}
			break;
		}
		if (/[ \t\r\n;|&)]/.test(ch)) break;
		appendChar(ch, ch);
		i++;
	}
	if (quote !== null) incomplete = true;
	if (incomplete && budget) budget.incomplete = true;
	return { raw, unquoted, end: i, redir, incomplete };
}

function resolveRedirToken(command, tok, limit = command.length, { stopAtHash = true, budget = null } = {}) {
	if (!tok.redir) return null;
	if (tok.redir.operandRaw !== "") {
		return {
			fd: tok.redir.fd,
			op: tok.redir.op,
			operand: tok.redir.operand,
			operandRaw: tok.redir.operandRaw,
			end: tok.end,
			missingTarget: false,
		};
	}
	const target = readShellToken(command, tok.end, { limit, stopAtHash, budget });
	if (!target || target.end <= tok.end || target.redir) {
		return {
			fd: tok.redir.fd,
			op: tok.redir.op,
			operand: "",
			operandRaw: "",
			end: tok.end,
			missingTarget: true,
		};
	}
	return {
		fd: tok.redir.fd,
		op: tok.redir.op,
		operand: target.unquoted,
		operandRaw: target.raw,
		end: target.end,
		missingTarget: false,
	};
}

function producerStdoutHitsPipe(unquotedSeg, isPipeStderr, budget = null) {
	if (/[()]/.test(unquotedSeg)) return true;
	const localBudget = { incomplete: false };
	const fds = new Map([
		["1", "pipe"],
		["2", "stderr"],
	]);
	let pos = 0;
	while (pos < unquotedSeg.length) {
		const tok = readShellToken(unquotedSeg, pos, {
			allowLeadingNewline: true,
			stopAtHash: false,
			budget: localBudget,
		});
		if (!tok || tok.end <= pos) break;
		pos = tok.end;
		if (!tok.redir) continue;
		const redir = resolveRedirToken(unquotedSeg, tok, unquotedSeg.length, {
			stopAtHash: false,
			budget: localBudget,
		});
		if (!redir) continue;
		pos = redir.end;
		if (redir.op === "&>" || redir.op === "&>>") {
			const dest =
				redir.missingTarget || !redir.operandRaw || /[$`]/.test(redir.operandRaw) || redir.operand.startsWith("&")
					? "unknown"
					: "file";
			fds.set("1", dest);
			fds.set("2", dest);
			continue;
		}
		if (!redir.op.startsWith(">")) continue;
		const src = redir.fd || "1";
		if (redir.op === ">&") {
			if (redir.operand === "-") {
				fds.set(src, "closed");
			} else {
				const dup = /^(\d+)(-?)$/.exec(redir.operand);
				if (dup) {
					fds.set(src, fds.get(dup[1]) ?? "unknown");
					if (dup[2] === "-") fds.set(dup[1], "closed");
				} else {
					fds.set(src, "unknown");
				}
			}
			continue;
		}
		fds.set(src, redir.missingTarget || !redir.operandRaw || /[$`]/.test(redir.operandRaw) ? "unknown" : "file");
	}
	if (localBudget.incomplete) {
		if (budget) budget.incomplete = true;
		return true;
	}
	if (isPipeStderr) fds.set("2", fds.get("1") ?? "unknown");
	const stdout = fds.get("1");
	return stdout === "pipe" || stdout === "unknown";
}

function applyReceiverRedir(fds, fd, op, operand, operandRaw = operand) {
	if (!op.startsWith("<")) return;
	const src = fd || "0";
	if (op === "<&") {
		if (operand === "-") {
			fds.set(src, "closed");
		} else {
			const dup = /^(\d+)(-?)$/.exec(operand);
			if (dup) {
				fds.set(src, fds.get(dup[1]) ?? (dup[1] === "0" ? "pipe" : "external"));
				if (dup[2] === "-") fds.set(dup[1], "closed");
			} else {
				fds.set(src, "unknown");
			}
		}
		return;
	}
	fds.set(src, !operandRaw || /[$`]/.test(operandRaw) ? "unknown" : "file");
}

function findNewlineBounded(command, from, limit) {
	for (let k = from; k < limit; k++) {
		if (command[k] === "\n") return k;
	}
	return -1;
}

function skipCommentAndNewline(command, start, limit = command.length) {
	let i = start;
	while (i < limit) {
		i = skipHorizontalSpace(command, i, limit, true);
		if (i >= limit || command[i] !== "#") break;
		const nl = findNewlineBounded(command, i + 1, limit);
		i = nl === -1 ? limit : nl + 1;
	}
	return i;
}

function createReceiverState(command, start, limit = command.length, budget = null) {
	return {
		command,
		pos: skipCommentAndNewline(command, start, limit),
		activeWrapper: null,
		wrapperOptionsDone: false,
		missingRedir: false,
		budget,
	};
}

function readNextReceiverArg(state, limit = state.command.length, onRedir = null) {
	while (true) {
		const tok = readShellToken(state.command, state.pos, { limit, budget: state.budget });
		if (!tok || tok.end <= state.pos) return null;
		state.pos = tok.end;
		if (tok.redir) {
			const resolved = resolveRedirToken(state.command, tok, limit, { budget: state.budget });
			if (resolved.missingTarget) {
				state.missingRedir = true;
				return null;
			}
			state.pos = resolved.end;
			onRedir?.(resolved);
			continue;
		}
		return tok;
	}
}

function stepShellWrapper(state, text, readNextArg, { mode = "receiver", hasQuote = false } = {}) {
	const isProducer = mode === "producer";
	if (state.activeWrapper === "command" && !state.wrapperOptionsDone) {
		if (text === "--") {
			state.wrapperOptionsDone = true;
			return "optionsDone";
		}
		if (/^-[pVv]+$/.test(text)) return /[vV]/.test(text) ? "reject" : "continue";
	} else if (state.activeWrapper === "env" && !state.wrapperOptionsDone) {
		if (text === "--") {
			state.wrapperOptionsDone = true;
			return "optionsDone";
		}
		if (text === "-u" || text === "--unset" || text === "-C" || text === "--chdir") {
			return readNextArg() ? "continue" : "reject";
		}
		if (
			text === "-" ||
			/^-[i0v]+$/.test(text) ||
			text.startsWith("--unset=") ||
			text.startsWith("--chdir=") ||
			text === "--ignore-environment" ||
			text === "--null"
		) {
			return "continue";
		}
	} else if (state.activeWrapper === "exec" && !state.wrapperOptionsDone) {
		if (text === "--") {
			state.wrapperOptionsDone = true;
			return "optionsDone";
		}
		if (text === "-a") return readNextArg() ? "continue" : "reject";
		if (/^-[cl]+$/.test(text)) return "continue";
	} else if (isProducer && state.activeWrapper === "time" && !state.wrapperOptionsDone) {
		if (text === "--") {
			state.wrapperOptionsDone = true;
			return "optionsDone";
		}
		if (text === "-p") return "continue";
	}
	if (ENV_ASSIGNMENT_RE.test(text)) return "continue";
	if (isProducer && !hasQuote && (!state.activeWrapper || state.activeWrapper === "time")) {
		if (SKIP_FLOW_KEYWORDS.has(text)) return "continue";
		if (text === "time") {
			state.activeWrapper = "time";
			state.wrapperOptionsDone = false;
			return "wrapper";
		}
	}
	const base = text.replace(/^.*[/\\]/, "").toLowerCase();
	if (SHELL_RECEIVER_WRAPPER_RE.test(base)) {
		state.activeWrapper = base;
		state.wrapperOptionsDone = false;
		return "wrapper";
	}
	if (isProducer) return "cmd";
	return SHELL_RECEIVER_RE.test(base) ? "shell" : "reject";
}

function scanReceiverPrefix(command, start, limit = command.length, budget = null, onRedir = null) {
	const state = createReceiverState(command, start, limit, budget);
	const readNext = () => readNextReceiverArg(state, limit, onRedir);
	let matchedTok = null;
	let resolved = false;
	for (let steps = 0; steps < 32; steps++) {
		const tok = readNext();
		if (!tok) {
			resolved = true;
			break;
		}
		if (tok.incomplete) {
			resolved = true;
			break;
		}
		const action = stepShellWrapper(state, tok.unquoted, readNext, { mode: "receiver" });
		if (action === "shell") {
			matchedTok = tok;
			resolved = true;
			break;
		}
		if (action === "reject") {
			resolved = true;
			break;
		}
	}
	if (!resolved && budget) budget.incomplete = true;
	return { state, readNext, matchedTok };
}

function matchShellReceiverAt(command, start, limit = command.length, budget = null) {
	const recvBudget = { incomplete: false };
	const { matchedTok } = scanReceiverPrefix(command, start, limit, recvBudget);
	if (recvBudget.incomplete && budget) budget.incomplete = true;
	return matchedTok && !matchedTok.incomplete && !recvBudget.incomplete ? matchedTok.end : -1;
}

const PRODUCER_CURL_CMD_RE = /^(?:curl|wget)(?:\.exe)?$/i;
const PRODUCER_BASE64_CMD_RE = /^base64(?:\.exe)?$/i;
const BASE64_DECODE_WORD_RE = /^(?:-[A-Za-z]*d[A-Za-z]*|--decode)$/i;
const OUTPUT_CMD_NAME_RE = /^(?:echo|printf)$/i;
const PRODUCER_WS_RE = /[ \t\r\n\f\v\u00a0]/;

function tokenizeProducerSegment(rawSeg, segStart, insideDouble = false, budget = null) {
	const words = [];
	const len = rawSeg.length;
	let i = 0;
	let nextIsRedir = false;
	const consumeSubst = (openIdx, openLen, isBacktick) => {
		const bodyStart = openIdx + openLen;
		const closeIdx = findSubstClose(rawSeg, bodyStart, len, isBacktick, 0, budget);
		return { body: rawSeg.slice(bodyStart, closeIdx), bodyStart, end: closeIdx < len ? closeIdx + 1 : len };
	};
	while (i < len) {
		const cont = skipLineContinuation(rawSeg, i, len);
		if (cont !== i) {
			i = cont;
			continue;
		}
		const ch = rawSeg[i];
		if (PRODUCER_WS_RE.test(ch)) {
			i++;
			continue;
		}
		if (ch === "#") {
			const nl = findNewlineBounded(rawSeg, i + 1, len);
			i = nl === -1 ? len : nl + 1;
			continue;
		}
		if (ch === "(" || ch === ")") {
			i++;
			continue;
		}
		const redirStart = matchUnquotedRedirOp(rawSeg, i, len);
		if (redirStart > 0) {
			i += redirStart;
			nextIsRedir = true;
			continue;
		}
		const wordStart = i;
		let text = "";
		let hasQuote = false;
		let hasSubst = false;
		let substs = null;
		let wordEndedByRedir = false;
		let consumedAsFdPrefix = false;
		while (i < len) {
			const cCont = skipLineContinuation(rawSeg, i, len);
			if (cCont !== i) {
				i = cCont;
				continue;
			}
			const c = rawSeg[i];
			if (PRODUCER_WS_RE.test(c) || c === "(" || c === ")") break;
			if (c === "<" || c === ">" || (c === "&" && rawSeg[nextLogicalIdx(rawSeg, i + 1, len)] === ">")) {
				if (c !== "&" && !hasQuote && (text === "" || text === "&" || /^\d+$/.test(text))) {
					const opLen = matchUnquotedRedirOp(rawSeg, i, len);
					if (opLen > 0) {
						i += opLen;
						nextIsRedir = true;
						wordEndedByRedir = true;
						consumedAsFdPrefix = true;
						break;
					}
				} else {
					wordEndedByRedir = true;
					break;
				}
			}
			const tryPushSubst = (ch, inDouble = insideDouble) => {
				const isBacktick = ch === "`";
				const nextIdx = ch === "$" ? nextLogicalIdx(rawSeg, i + 1, len) : i + 1;
				const isCmdSubst = ch === "$" && nextIdx < len && rawSeg[nextIdx] === "(";
				if (isBacktick || isCmdSubst) {
					hasSubst = true;
					const s = consumeSubst(i, isBacktick ? 1 : nextIdx + 1 - i, isBacktick);
					(substs ??= []).push({ text: s.body, start: segStart + s.bodyStart });
					i = s.end;
					return true;
				}
				if (ch === "$" && nextIdx < len && rawSeg[nextIdx] === "{") {
					const nested = [];
					const closeIdx = findParamSubstClose(rawSeg, nextIdx + 1, len, 0, budget, inDouble, {
						out: nested,
						baseOffset: segStart,
					});
					const end = closeIdx < len ? closeIdx + 1 : len;
					text += rawSeg.slice(i, end);
					if (nested.length > 0) {
						hasSubst = true;
						(substs ??= []).push(...nested);
					}
					i = end;
					return true;
				}
				return false;
			};
			if (c === "'") {
				hasQuote = true;
				i++;
				while (i < len && rawSeg[i] !== "'") text += rawSeg[i++];
				if (i < len) i++;
				continue;
			}
			const isEscapedDoubleOpen = insideDouble && c === "\\" && i + 1 < len && rawSeg[i + 1] === '"';
			if ((!insideDouble && c === '"') || isEscapedDoubleOpen) {
				hasQuote = true;
				i += isEscapedDoubleOpen ? 2 : 1;
				while (i < len) {
					const qCont = skipLineContinuation(rawSeg, i, len);
					if (qCont !== i) {
						i = qCont;
						continue;
					}
					const qc = rawSeg[i];
					if (insideDouble && qc === "\\" && i + 1 < len && rawSeg[i + 1] === '"') {
						i += 2;
						break;
					}
					if (!insideDouble && qc === '"') {
						i++;
						break;
					}
					if (tryPushSubst(qc, true)) continue;
					if (qc === "\\" && i + 1 < len && '"\\$`'.includes(rawSeg[i + 1])) {
						text += rawSeg[i + 1];
						i += 2;
						continue;
					}
					text += qc;
					i++;
				}
				continue;
			}
			if (tryPushSubst(c)) continue;
			if (c === "\\" && i + 1 < len) {
				text += rawSeg[i + 1];
				i += 2;
				continue;
			}
			text += c;
			i++;
		}
		if (consumedAsFdPrefix) continue;
		if (text.length > 0 || hasQuote || hasSubst) {
			words.push({
				text,
				start: segStart + wordStart,
				end: segStart + i,
				isRedirTarget: nextIsRedir,
				hasQuote,
				hasSubst,
				substs,
			});
			nextIsRedir = false;
			if (wordEndedByRedir) {
				const opLen = matchUnquotedRedirOp(rawSeg, i, len);
				if (opLen > 0) {
					i += opLen;
					nextIsRedir = true;
				}
			}
		}
	}
	return words;
}

const CMD_START_KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "time", "!", "{"]);
const SKIP_FLOW_KEYWORDS = new Set(["{", "}", "!", "if", "then", "elif", "else", "while", "until", "do"]);

function isCasePatternState(state) {
	const top = state.caseStack.at(-1);
	return top === "pat-start" || top === "pat";
}

function resetCaseCmdStart(state) {
	const top = state.caseStack.at(-1);
	state.atCmdStart = top === undefined || top === "body";
}

function markCaseWord(state) {
	const top = state.caseStack.at(-1);
	if (top === "hdr-word") {
		state.caseStack[state.caseStack.length - 1] = "hdr-in";
	} else if (top === "pat-start") {
		state.caseStack[state.caseStack.length - 1] = "pat";
	}
	state.atCmdStart = false;
}

function stepCaseWord(word, state) {
	const top = state.caseStack.at(-1);
	if (top === "pat-start") {
		if (word === "esac") state.caseStack.pop();
		else state.caseStack[state.caseStack.length - 1] = "pat";
		state.atCmdStart = false;
	} else if (top === "pat") {
		state.atCmdStart = false;
	} else if (top === "hdr-word") {
		state.caseStack[state.caseStack.length - 1] = "hdr-in";
		state.atCmdStart = false;
	} else if (top === "hdr-in") {
		if (word === "in") state.caseStack[state.caseStack.length - 1] = "pat-start";
		state.atCmdStart = false;
	} else if (state.atCmdStart && word === "case") {
		state.caseStack.push("hdr-word");
		state.atCmdStart = false;
	} else if (state.atCmdStart && top === "body" && word === "esac") {
		state.caseStack.pop();
		state.atCmdStart = false;
	} else {
		state.atCmdStart = state.atCmdStart && CMD_START_KEYWORDS.has(word);
	}
}

function stepCaseWordBounded(src, idx, wEnd, start, limit, state) {
	const leftOk = idx === start || /[\s;|&()]/.test(src[idx - 1]);
	const rightOk = wEnd === limit || /[\s;|&()<>]/.test(src[wEnd]);
	if (leftOk && rightOk) stepCaseWord(src.slice(idx, wEnd), state);
	else markCaseWord(state);
}

function tryStepCasePatternClose(state) {
	if (!isCasePatternState(state)) return false;
	state.caseStack[state.caseStack.length - 1] = "body";
	state.atCmdStart = true;
	return true;
}

function tryStepCaseTerminator(src, idx, limit, state) {
	if (src[idx] !== ";") return 0;
	const i1 = nextLogicalIdx(src, idx + 1, limit);
	if (i1 >= limit || (src[i1] !== ";" && src[i1] !== "&")) return 0;
	const i2 = src[i1] === ";" ? nextLogicalIdx(src, i1 + 1, limit) : limit;
	const endIdx = i2 < limit && src[i2] === "&" ? i2 : i1;
	if (state.caseStack[state.caseStack.length - 1] === "body") state.caseStack[state.caseStack.length - 1] = "pat-start";
	resetCaseCmdStart(state);
	return endIdx - idx;
}

function isCasePatternPipe(ch, next, state) {
	return ch === "|" && next !== "|" && next !== "&" && isCasePatternState(state);
}

function createNonRedirWordReader(words) {
	let idx = 0;
	const readNextArg = () => {
		while (idx < words.length) {
			const w = words[idx++];
			if (!w.isRedirTarget) return w;
		}
		return null;
	};
	return { readNextArg, getIndex: () => idx };
}

function classifyProducerWords(words, depth = 0, budget = null) {
	const state = { activeWrapper: null, wrapperOptionsDone: false };
	const { readNextArg, getIndex } = createNonRedirWordReader(words);
	const inspectSubsts = (list) => {
		if (depth < MAX_EXEC_SUBST_DEPTH) return classifySubstList(list, depth + 1, budget);
		if (budget) budget.incomplete = true;
		return null;
	};
	while (true) {
		const w = readNextArg();
		if (!w) return null;
		const t = w.text;
		const action = stepShellWrapper(state, t, readNextArg, { mode: "producer", hasQuote: w.hasQuote });
		if (action === "reject") return null;
		if (action === "optionsDone" || action === "wrapper") continue;
		if (action === "continue") {
			if (w.hasSubst && w.substs) {
				const found = inspectSubsts(w.substs);
				if (found) return found;
			}
			continue;
		}
		const base = t.replace(/^.*[/\\]/, "").toLowerCase();
		if (OUTPUT_CMD_NAME_RE.test(base)) {
			for (let j = getIndex() - 1; j < words.length; j++) {
				if (words[j].hasSubst && words[j].substs) {
					const found = inspectSubsts(words[j].substs);
					if (found) return found;
				}
			}
			return null;
		}
		if (PRODUCER_CURL_CMD_RE.test(base)) return { label: "pipe-to-shell", start: w.start };
		if (PRODUCER_BASE64_CMD_RE.test(base)) {
			for (let next = readNextArg(); next; next = readNextArg()) {
				if (next.text === "--") break;
				if (BASE64_DECODE_WORD_RE.test(next.text)) return { label: "encoded-exec", start: w.start };
			}
			return null;
		}
		return null;
	}
}

function splitSubstSegments(text, baseOffset, budget = null) {
	const segments = [];
	const len = text.length;
	let segStart = 0;
	let quote = null;
	let canStartComment = true;
	const caseState = { caseStack: [], atCmdStart: true };
	for (let i = 0; i < len; i++) {
		const ch = text[i];
		if (quote === "'") {
			if (ch === "'") quote = null;
			continue;
		}
		if (ch === "\\" && i + 1 < len) {
			const cont = skipLineContinuation(text, i, len);
			if (cont > i) {
				i = cont - 1;
				continue;
			}
			i++;
			markCaseWord(caseState);
			canStartComment = false;
			continue;
		}
		if (quote === '"') {
			const nested = stepNestedSubst(text, i, len, -1, budget, true, true);
			if (nested !== -1) i = nested;
			else if (ch === '"') quote = null;
			continue;
		}
		if (ch === "#" && canStartComment) {
			const nl = findNewlineBounded(text, i + 1, len);
			if (nl === -1) break;
			if (nl > segStart) segments.push({ text: text.slice(segStart, nl), start: baseOffset + segStart });
			i = nl;
			segStart = nl + 1;
			resetCaseCmdStart(caseState);
			canStartComment = true;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			markCaseWord(caseState);
			canStartComment = false;
			continue;
		}
		const nested = stepNestedSubst(text, i, len, -1, budget, true);
		if (nested !== -1) {
			i = nested;
			markCaseWord(caseState);
			canStartComment = false;
			continue;
		}
		if (ch === "(") {
			if (isCasePatternState(caseState)) markCaseWord(caseState);
			else resetCaseCmdStart(caseState);
			canStartComment = true;
			continue;
		}
		if (ch === ")") {
			if (tryStepCasePatternClose(caseState)) {
				if (i > segStart) segments.push({ text: text.slice(segStart, i), start: baseOffset + segStart });
				segStart = i + 1;
			}
			canStartComment = true;
			continue;
		}
		const caseTermAdv = tryStepCaseTerminator(text, i, len, caseState);
		if (caseTermAdv > 0) {
			if (i > segStart) segments.push({ text: text.slice(segStart, i), start: baseOffset + segStart });
			i += caseTermAdv;
			segStart = i + 1;
			canStartComment = true;
			continue;
		}
		const redirLen = matchUnquotedRedirOp(text, i, len);
		if (redirLen > 0) {
			i += redirLen - 1;
			markCaseWord(caseState);
			canStartComment = false;
			continue;
		}
		const nextIdx = ch === "|" || ch === "&" ? nextLogicalIdx(text, i + 1, len) : i + 1;
		const next = nextIdx < len ? text[nextIdx] : "";
		if (isCasePatternPipe(ch, next, caseState)) {
			markCaseWord(caseState);
			canStartComment = true;
			continue;
		}
		const isPipe = ch === "|";
		const isDoubleSep = (ch === "&" && next === "&") || (isPipe && (next === "|" || next === "&"));
		const isSingleBg = ch === "&" && next !== "&";
		if (ch === ";" || ch === "\n" || ch === "\r" || isPipe || isDoubleSep || isSingleBg) {
			if (i > segStart) segments.push({ text: text.slice(segStart, i), start: baseOffset + segStart });
			if (isDoubleSep) i = nextIdx;
			segStart = i + 1;
			resetCaseCmdStart(caseState);
			canStartComment = true;
			continue;
		}
		if (ch === " " || ch === "\t") {
			canStartComment = true;
			continue;
		}
		if ((ch === "!" || ch === "{") && caseState.atCmdStart) {
			canStartComment = false;
			continue;
		}
		if (/[A-Za-z_]/.test(ch)) {
			let wEnd = i + 1;
			while (wEnd < len && /[A-Za-z0-9_-]/.test(text[wEnd])) wEnd++;
			stepCaseWordBounded(text, i, wEnd, 0, len, caseState);
			i = wEnd - 1;
			canStartComment = false;
			continue;
		}
		markCaseWord(caseState);
		canStartComment = false;
	}
	if (quote !== null && budget) budget.incomplete = true;
	if (segStart < len) segments.push({ text: text.slice(segStart), start: baseOffset + segStart });
	return segments;
}

function classifySubstList(substs, depth, budget = null) {
	for (const s of substs) {
		for (const seg of splitSubstSegments(s.text, s.start, budget)) {
			const hit = classifyProducerWords(
				tokenizeProducerSegment(seg.text, seg.start, false, budget),
				depth,
				budget,
			);
			if (hit) return hit;
		}
	}
	return null;
}

function scanPipeProducer(
	command,
	segStart,
	segMasked,
	pipeIdx,
	isPipeStderr,
	limit,
	matches,
	insideDouble = false,
	inQuotedLiteral = false,
	budget = null,
	pipeEnd = pipeIdx + (isPipeStderr ? 2 : 1),
) {
	const rawSeg = command.slice(segStart, pipeIdx);
	const words = tokenizeProducerSegment(rawSeg, segStart, insideDouble, budget);
	const fallbackMatch = () => {
		const curlMatch = PRODUCER_CURL_RE.exec(segMasked);
		if (curlMatch) return { label: "pipe-to-shell", start: segStart + curlMatch.index };
		const b64Match = PRODUCER_BASE64_RE.exec(segMasked);
		if (b64Match && BASE64_DECODE_FLAG_RE.test(segMasked.slice(b64Match.index + b64Match[0].length))) {
			return { label: "encoded-exec", start: segStart + b64Match.index };
		}
		return null;
	};
	let hit = classifyProducerWords(words, 0, budget);
	if (!hit && words.some((w) => w.hasSubst)) hit = fallbackMatch();
	if (!hit && inQuotedLiteral) {
		for (let k = 1; k < words.length; k++) {
			hit = classifyProducerWords(words.slice(k), 0, budget);
			if (hit) break;
		}
		if (!hit) hit = fallbackMatch();
	}
	if (!hit) return;
	const receiverEnd = matchShellReceiverAt(command, pipeEnd, limit, budget);
	if (receiverEnd !== -1) {
		matches.push({ label: hit.label, start: hit.start, end: receiverEnd });
	}
}

function findSubstClose(command, bodyStart, end, isBacktick, nest = 0, budget = null, markUnclosed = true) {
	if (nest >= MAX_EXEC_SUBST_DEPTH) {
		if (budget) budget.incomplete = true;
		return end;
	}
	if (isBacktick) {
		for (let j = bodyStart; j < end; j++) {
			const ch = command[j];
			if (ch === "\\" && j + 1 < end) {
				const cont = skipLineContinuation(command, j, end);
				j = cont > j ? cont - 1 : j + 1;
				continue;
			}
			if (ch === "`") return j;
		}
		if (markUnclosed && budget) budget.incomplete = true;
		return end;
	}
	let parenDepth = 1;
	const scan = { quote: null, escapedChar: false };
	let canStartComment = true;
	const caseState = { caseStack: [], atCmdStart: true };
	for (let j = bodyStart; j < end; j++) {
		const ch = command[j];
		scan.escapedChar = false;
		const nextJ = stepSubstEscapeOrSingleQuote(command, j, end, scan);
		if (nextJ !== -1) {
			j = nextJ;
			if (scan.escapedChar) {
				markCaseWord(caseState);
				canStartComment = false;
			}
			continue;
		}
		if (scan.quote === '"') {
			const nested = stepNestedSubst(command, j, end, nest, budget, true, true);
			if (nested !== -1) j = nested;
			else if (ch === '"') scan.quote = null;
			continue;
		}
		if (ch === "#" && canStartComment) {
			const nl = findNewlineBounded(command, j + 1, end);
			if (nl === -1) {
				if (markUnclosed && budget) budget.incomplete = true;
				return end;
			}
			j = nl;
			resetCaseCmdStart(caseState);
			canStartComment = true;
			continue;
		}
		if (ch === "'" || ch === '"') {
			scan.quote = ch;
			markCaseWord(caseState);
			canStartComment = false;
			continue;
		}
		const nested = stepNestedSubst(command, j, end, nest, budget, true);
		if (nested !== -1) {
			j = nested;
			markCaseWord(caseState);
			canStartComment = false;
			continue;
		}
		if (ch === "(") {
			if (isCasePatternState(caseState)) markCaseWord(caseState);
			else {
				parenDepth++;
				resetCaseCmdStart(caseState);
			}
			canStartComment = true;
			continue;
		}
		if (ch === ")") {
			if (tryStepCasePatternClose(caseState)) {
				canStartComment = true;
				continue;
			}
			parenDepth--;
			if (parenDepth === 0) return j;
			canStartComment = true;
			continue;
		}
		const caseTermAdv = tryStepCaseTerminator(command, j, end, caseState);
		if (caseTermAdv > 0) {
			j += caseTermAdv;
			canStartComment = true;
			continue;
		}
		const redirLen = matchUnquotedRedirOp(command, j, end);
		if (redirLen > 0) {
			j += redirLen - 1;
			markCaseWord(caseState);
			canStartComment = false;
			continue;
		}
		const nextIdx = ch === "|" || ch === "&" ? nextLogicalIdx(command, j + 1, end) : j + 1;
		const nextCh = nextIdx < end ? command[nextIdx] : "";
		if (isCasePatternPipe(ch, nextCh, caseState)) {
			markCaseWord(caseState);
			canStartComment = true;
			continue;
		}
		const isPipe = ch === "|";
		const isDoubleSep = (ch === "&" && nextCh === "&") || (isPipe && (nextCh === "|" || nextCh === "&"));
		const isSingleBg = ch === "&" && nextCh !== "&";
		if (ch === ";" || ch === "\n" || isPipe || isDoubleSep || isSingleBg) {
			if (isDoubleSep) j = nextIdx;
			resetCaseCmdStart(caseState);
			canStartComment = true;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\r") {
			canStartComment = true;
			continue;
		}
		if ((ch === "!" || ch === "{") && caseState.atCmdStart) {
			canStartComment = false;
			continue;
		}
		if (/[A-Za-z_]/.test(ch)) {
			let wEnd = j + 1;
			while (wEnd < end && /[A-Za-z0-9_-]/.test(command[wEnd])) wEnd++;
			stepCaseWordBounded(command, j, wEnd, bodyStart, end, caseState);
			j = wEnd - 1;
			canStartComment = false;
			continue;
		}
		markCaseWord(caseState);
		canStartComment = false;
	}
	if (markUnclosed && budget) budget.incomplete = true;
	return end;
}

function buildLogicalShellStream(command) {
	const len = command.length;
	let text = "";
	const map = [];
	const stack = [];
	let topCanStartComment = true;
	let inComment = false;

	const emit = (ch, srcIdx) => {
		map.push(srcIdx);
		text += ch;
	};
	const emitPair = (srcIdx) => {
		emit(command[srcIdx], srcIdx);
		emit(command[srcIdx + 1], srcIdx + 1);
	};
	const getTop = () => stack.at(-1);
	const setCanStartComment = (val) => {
		const top = getTop();
		if (top && (top.kind === "cmd" || top.kind === "backtick")) top.canStartComment = val;
		else if (!top) topCanStartComment = val;
	};
	const canStartComment = () => {
		const top = getTop();
		if (top && (top.kind === "cmd" || top.kind === "backtick")) return top.canStartComment;
		return !top && topCanStartComment;
	};
	const flushCmdWord = (frame, rightOk) => {
		if (!frame || frame.kind !== "cmd" || !frame.word) return;
		if (frame.wordLeftOk && rightOk && /^[A-Za-z_]/.test(frame.word)) {
			stepCaseWord(frame.word, frame.caseState);
		} else {
			markCaseWord(frame.caseState);
		}
		frame.word = "";
	};
	const markEnclosingCmd = (frame) => {
		if (frame && frame.kind === "cmd") {
			markCaseWord(frame.caseState);
			frame.prevIsLeftBoundary = false;
			frame.canStartComment = false;
		} else {
			setCanStartComment(false);
		}
	};
	const pushDollarSubst = (dollarIdx, insideDoubleParam, flushFrame) => {
		const nextIdx = nextLogicalIdx(command, dollarIdx + 1, len);
		if (nextIdx >= len || (command[nextIdx] !== "(" && command[nextIdx] !== "{")) return -1;
		if (flushFrame) flushCmdWord(flushFrame, false);
		emit("$", dollarIdx);
		emit(command[nextIdx], nextIdx);
		stack.push(
			command[nextIdx] === "("
				? {
						kind: "cmd",
						parenDepth: 1,
						caseState: { caseStack: [], atCmdStart: true },
						word: "",
						wordLeftOk: true,
						prevIsLeftBoundary: true,
						canStartComment: true,
					}
				: { kind: "param", insideDouble: insideDoubleParam },
		);
		return nextIdx;
	};
	const emitRedir = (start, redirLen) => {
		for (let k = start; k < start + redirLen; k++) {
			const rc = skipLineContinuation(command, k, len);
			if (rc > k) {
				k = rc - 1;
				continue;
			}
			emit(command[k], k);
		}
		return start + redirLen - 1;
	};

	for (let i = 0; i < len; i++) {
		const ch = command[i];
		const top = getTop();

		if (inComment) {
			emit(ch, i);
			if (ch === "\n") {
				inComment = false;
				setCanStartComment(true);
				if (top?.kind === "cmd") {
					resetCaseCmdStart(top.caseState);
					top.prevIsLeftBoundary = true;
				}
			}
			continue;
		}
		if (top?.kind === "single") {
			emit(ch, i);
			if (ch === "'") {
				stack.pop();
				markEnclosingCmd(getTop());
			}
			continue;
		}
		const cont = skipLineContinuation(command, i, len);
		if (cont > i) {
			i = cont - 1;
			continue;
		}
		if (ch === "\\" && i + 1 < len) {
			if (top?.kind === "cmd") {
				flushCmdWord(top, false);
				markCaseWord(top.caseState);
				top.prevIsLeftBoundary = false;
				top.canStartComment = false;
			} else {
				setCanStartComment(false);
			}
			emitPair(i);
			i++;
			continue;
		}
		if (top?.kind === "double") {
			if (ch === '"') {
				emit(ch, i);
				stack.pop();
				markEnclosingCmd(getTop());
				continue;
			}
			if (ch === "`") {
				emit(ch, i);
				stack.push({ kind: "backtick", canStartComment: true });
				continue;
			}
			if (ch === "$") {
				const endIdx = pushDollarSubst(i, true, undefined);
				if (endIdx >= 0) {
					i = endIdx;
					continue;
				}
			}
			emit(ch, i);
			continue;
		}
		if (top?.kind === "backtick" && ch === "`") {
			emit(ch, i);
			stack.pop();
			markEnclosingCmd(getTop());
			continue;
		}
		if (top?.kind === "param" && ch === "}") {
			emit(ch, i);
			stack.pop();
			markEnclosingCmd(getTop());
			continue;
		}
		if (ch === "#" && (!top || top.kind === "cmd" || top.kind === "backtick") && canStartComment()) {
			if (top?.kind === "cmd") flushCmdWord(top, true);
			emit(ch, i);
			inComment = true;
			continue;
		}
		const insideDoubleParam = top?.kind === "param" && top.insideDouble;
		if (ch === "'" && !insideDoubleParam) {
			if (top?.kind === "cmd") flushCmdWord(top, false);
			emit(ch, i);
			stack.push({ kind: "single" });
			continue;
		}
		if (ch === '"') {
			if (top?.kind === "cmd") flushCmdWord(top, false);
			emit(ch, i);
			stack.push({ kind: "double" });
			continue;
		}
		if (ch === "`") {
			if (top?.kind === "cmd") flushCmdWord(top, false);
			emit(ch, i);
			stack.push({ kind: "backtick", canStartComment: true });
			continue;
		}
		if (ch === "$") {
			const endIdx = pushDollarSubst(i, insideDoubleParam, top?.kind === "cmd" ? top : undefined);
			if (endIdx >= 0) {
				i = endIdx;
				continue;
			}
		}
		if (top?.kind === "cmd") {
			if (ch === "(") {
				flushCmdWord(top, true);
				emit(ch, i);
				if (isCasePatternState(top.caseState)) markCaseWord(top.caseState);
				else {
					top.parenDepth++;
					resetCaseCmdStart(top.caseState);
				}
				top.canStartComment = true;
				top.prevIsLeftBoundary = true;
				continue;
			}
			if (ch === ")") {
				flushCmdWord(top, true);
				emit(ch, i);
				if (tryStepCasePatternClose(top.caseState)) {
					top.canStartComment = true;
					top.prevIsLeftBoundary = true;
					continue;
				}
				top.parenDepth--;
				if (top.parenDepth === 0) {
					stack.pop();
					markEnclosingCmd(getTop());
				} else {
					top.canStartComment = true;
					top.prevIsLeftBoundary = true;
				}
				continue;
			}
			const redirLen = matchUnquotedRedirOp(command, i, len);
			if (redirLen > 0) {
				flushCmdWord(top, true);
				i = emitRedir(i, redirLen);
				markCaseWord(top.caseState);
				top.canStartComment = false;
				top.prevIsLeftBoundary = false;
				continue;
			}
			if (ch === ";") {
				flushCmdWord(top, true);
				const i1 = nextLogicalIdx(command, i + 1, len);
				if (i1 < len && (command[i1] === ";" || command[i1] === "&")) {
					emit(";", i);
					emit(command[i1], i1);
					i = i1;
					if (command[i1] === ";") {
						const i2 = nextLogicalIdx(command, i1 + 1, len);
						if (i2 < len && command[i2] === "&") {
							emit("&", i2);
							i = i2;
						}
					}
					if (top.caseState.caseStack.at(-1) === "body") {
						top.caseState.caseStack[top.caseState.caseStack.length - 1] = "pat-start";
					}
				} else {
					emit(";", i);
				}
				resetCaseCmdStart(top.caseState);
				top.canStartComment = true;
				top.prevIsLeftBoundary = true;
				continue;
			}
			if (ch === "|" || ch === "&") {
				flushCmdWord(top, true);
				const i1 = nextLogicalIdx(command, i + 1, len);
				const nextCh = i1 < len ? command[i1] : "";
				if (isCasePatternPipe(ch, nextCh, top.caseState)) {
					emit(ch, i);
					markCaseWord(top.caseState);
				} else if ((ch === "&" && nextCh === "&") || (ch === "|" && (nextCh === "|" || nextCh === "&"))) {
					emit(ch, i);
					emit(nextCh, i1);
					i = i1;
					resetCaseCmdStart(top.caseState);
				} else {
					emit(ch, i);
					resetCaseCmdStart(top.caseState);
				}
				top.canStartComment = true;
				top.prevIsLeftBoundary = true;
				continue;
			}
			if (ch === "\n") {
				flushCmdWord(top, true);
				emit(ch, i);
				resetCaseCmdStart(top.caseState);
				top.canStartComment = true;
				top.prevIsLeftBoundary = true;
				continue;
			}
			if (ch === " " || ch === "\t" || ch === "\r") {
				flushCmdWord(top, true);
				emit(ch, i);
				top.canStartComment = true;
				top.prevIsLeftBoundary = true;
				continue;
			}
			if ((ch === "!" || ch === "{") && top.caseState.atCmdStart && !top.word) {
				emit(ch, i);
				top.canStartComment = false;
				top.prevIsLeftBoundary = false;
				continue;
			}
			if (/[A-Za-z0-9_-]/.test(ch)) {
				if (!top.word) top.wordLeftOk = top.prevIsLeftBoundary;
				top.word += ch;
				emit(ch, i);
				top.canStartComment = false;
				top.prevIsLeftBoundary = false;
				continue;
			}
			flushCmdWord(top, false);
			emit(ch, i);
			markCaseWord(top.caseState);
			top.canStartComment = false;
			top.prevIsLeftBoundary = false;
			continue;
		}
		if (!top || top.kind === "backtick") {
			const redirLen = matchUnquotedRedirOp(command, i, len);
			if (redirLen > 0) {
				i = emitRedir(i, redirLen);
				setCanStartComment(false);
				continue;
			}
			setCanStartComment(/[\s;&|()]/.test(ch));
		}
		emit(ch, i);
	}
	map.push(len);
	return { text, map };
}

function scanEvalFetch(src, offsetMap, matches) {
	const push = (s, e) => {
		const start = offsetMap ? offsetMap[s] : s;
		const end = e > s ? (offsetMap ? offsetMap[e - 1] + 1 : e) : start;
		matches.push({ label: "eval-fetch", start, end });
	};
	EVAL_FETCH_RE.lastIndex = 0;
	for (let m = EVAL_FETCH_RE.exec(src); m !== null; m = EVAL_FETCH_RE.exec(src)) {
		push(m.index, m.index + m[0].length);
	}
	EVAL_SINGLE_QUOTED_RE.lastIndex = 0;
	for (let m = EVAL_SINGLE_QUOTED_RE.exec(src); m !== null; m = EVAL_SINGLE_QUOTED_RE.exec(src)) {
		const argLogical = buildLogicalShellStream(m[1]);
		if (EVAL_SINGLE_PAYLOAD_RE.test(argLogical.text)) {
			push(m.index, m.index + m[0].length);
		}
	}
}

function unescapeOuterDouble(command, start, end) {
	let text = "";
	const map = [];
	for (let i = start; i < end; i++) {
		const ch = command[i];
		if (ch === "\\" && i + 1 < end) {
			const cont = skipLineContinuation(command, i, end);
			if (cont > i) {
				i = cont - 1;
				continue;
			}
			if ('"\\$`'.includes(command[i + 1])) {
				text += command[i + 1];
				map.push(i + 1);
				i++;
				continue;
			}
		}
		text += ch;
		map.push(i);
	}
	map.push(end);
	return { text, map };
}

function extractExecPayloads(command, segStart, segEnd, insideDouble, execDepth, markUnclosed, budget) {
	const srcObj = insideDouble
		? unescapeOuterDouble(command, segStart, segEnd)
		: { text: command.slice(segStart, segEnd), map: null };
	const src = srcObj.text;
	const srcAt = (idx) => (srcObj.map ? srcObj.map[idx] : segStart + idx);
	const len = src.length;
	const words = [];
	let i = 0;
	let nextIsRedir = false;
	while (i < len) {
		const cont = skipLineContinuation(src, i, len);
		if (cont > i) {
			i = cont;
			continue;
		}
		const ch = src[i];
		if (PRODUCER_WS_RE.test(ch)) {
			i++;
			continue;
		}
		if (ch === "#") {
			const nl = findNewlineBounded(src, i + 1, len);
			i = nl === -1 ? len : nl + 1;
			continue;
		}
		if (ch === "(" || ch === ")") {
			i++;
			continue;
		}
		const redirStart = matchUnquotedRedirOp(src, i, len);
		if (redirStart > 0) {
			i += redirStart;
			nextIsRedir = true;
			continue;
		}
		const wordStart = i;
		let text = "";
		const map = [];
		let hasQuote = false;
		let hasQuoteOrEscape = false;
		let wordEndedByRedir = false;
		let consumedAsFdPrefix = false;
		const emitChar = (c, idx) => {
			text += c;
			map.push(srcAt(idx));
		};
		const pushSubstStub = (substs, openIdx, closeIdx) => {
			let label = null;
			if (substs.length > 0) {
				if (execDepth < MAX_EXEC_SUBST_DEPTH) label = classifySubstList(substs, execDepth + 1, budget)?.label;
				else if (budget) budget.incomplete = true;
			}
			const stub = label === "pipe-to-shell" ? "$(curl)" : label === "encoded-exec" ? "$(base64 -d)" : "$(true)";
			const openSrc = srcAt(openIdx);
			const closeSrc = srcAt(Math.min(closeIdx, len - 1));
			for (let k = 0; k < stub.length; k++) {
				text += stub[k];
				map.push(k === stub.length - 1 ? closeSrc : openSrc);
			}
		};
		const emitSubstStub = (openIdx, openLen, isBacktick, inDouble) => {
			const bodyStart = openIdx + openLen;
			const closeIdx = findSubstClose(src, bodyStart, len, isBacktick, 0, budget, markUnclosed);
			pushSubstStub(
				closeIdx > bodyStart ? [{ text: src.slice(bodyStart, closeIdx), start: bodyStart }] : [],
				openIdx,
				closeIdx,
			);
			i = closeIdx < len ? closeIdx + 1 : len;
			if (inDouble) hasQuote = true;
		};
		const tryConsumeSubst = (c, inDouble) => {
			if (c === "`") {
				emitSubstStub(i, 1, true, inDouble);
				return true;
			}
			if (c === "$") {
				const nextIdx = nextLogicalIdx(src, i + 1, len);
				if (nextIdx < len && src[nextIdx] === "(") {
					emitSubstStub(i, nextIdx + 1 - i, false, inDouble);
					return true;
				}
				if (nextIdx < len && src[nextIdx] === "{") {
					const nested = [];
					const closeIdx = findParamSubstClose(
						src,
						nextIdx + 1,
						len,
						0,
						budget,
						inDouble,
						{ out: nested, baseOffset: 0 },
						markUnclosed,
					);
					const stop = closeIdx < len ? closeIdx + 1 : len;
					if (nested.length > 0) pushSubstStub(nested, i, closeIdx);
					else for (let k = i; k < stop; k++) emitChar(src[k], k);
					i = stop;
					return true;
				}
			}
			return false;
		};
		while (i < len) {
			const cCont = skipLineContinuation(src, i, len);
			if (cCont > i) {
				i = cCont;
				continue;
			}
			const c = src[i];
			if (PRODUCER_WS_RE.test(c) || c === "(" || c === ")") break;
			if (c === "<" || c === ">" || (c === "&" && src[nextLogicalIdx(src, i + 1, len)] === ">")) {
				if (c !== "&" && !hasQuote && (text === "" || text === "&" || /^\d+$/.test(text))) {
					const opLen = matchUnquotedRedirOp(src, i, len);
					if (opLen > 0) {
						i += opLen;
						nextIsRedir = true;
						wordEndedByRedir = true;
						consumedAsFdPrefix = true;
						break;
					}
				} else {
					wordEndedByRedir = true;
					break;
				}
			}
			if (c === "'") {
				hasQuote = true;
				hasQuoteOrEscape = true;
				i++;
				while (i < len && src[i] !== "'") {
					emitChar(src[i], i);
					i++;
				}
				if (i < len) i++;
				continue;
			}
			if (c === '"') {
				hasQuote = true;
				hasQuoteOrEscape = true;
				i++;
				while (i < len) {
					const qCont = skipLineContinuation(src, i, len);
					if (qCont > i) {
						i = qCont;
						continue;
					}
					const qc = src[i];
					if (qc === '"') {
						i++;
						break;
					}
					if (tryConsumeSubst(qc, true)) continue;
					if (qc === "\\" && i + 1 < len && '"\\$`'.includes(src[i + 1])) {
						emitChar(src[i + 1], i + 1);
						i += 2;
						continue;
					}
					emitChar(qc, i);
					i++;
				}
				continue;
			}
			if (tryConsumeSubst(c, false)) continue;
			if (c === "\\" && i + 1 < len) {
				hasQuoteOrEscape = true;
				emitChar(src[i + 1], i + 1);
				i += 2;
				continue;
			}
			emitChar(c, i);
			i++;
		}
		if (consumedAsFdPrefix) continue;
		if (text.length > 0 || hasQuote || hasQuoteOrEscape) {
			const raw = src.slice(wordStart, i);
			map.push(srcAt(i));
			words.push({
				text,
				map,
				start: srcAt(wordStart),
				end: srcAt(i),
				isRedirTarget: nextIsRedir,
				hasQuote,
				hasQuoteOrEscape,
				...tokenPosixExpansion({ kind: "arg", value: text, raw }),
			});
			nextIsRedir = false;
			if (wordEndedByRedir) {
				const opLen = matchUnquotedRedirOp(src, i, len);
				if (opLen > 0) {
					i += opLen;
					nextIsRedir = true;
				}
			}
		}
	}
	const state = { activeWrapper: null, wrapperOptionsDone: false };
	const { readNextArg } = createNonRedirWordReader(words);
	const asExecPayload = (payload) =>
		payload?.hasQuoteOrEscape && payload.text.length > 0
			? [{ text: payload.text, map: payload.map, spanStart: payload.start, spanEnd: payload.end }]
			: [];
	while (true) {
		const w = readNextArg();
		if (!w) return [];
		const action = stepShellWrapper(state, w.text, readNextArg, { mode: "producer", hasQuote: w.hasQuote });
		if (action === "reject") return [];
		if (action === "optionsDone" || action === "wrapper" || action === "continue") continue;
		const base = w.text.replace(/^.*[/\\]/, "").toLowerCase();
		if (EXEC_SHELL_CMD_RE.test(base)) {
			const isPowerShell = /^(?:pwsh|powershell)(?:\.exe)?$/i.test(base);
			if (isPowerShell) {
				for (let arg = readNextArg(); arg; arg = readNextArg()) {
					if (/^-(?:c|command)$/i.test(arg.text)) return asExecPayload(readNextArg());
					if (/^-(?:file|f|encodedcommand|enc|e)$/i.test(arg.text)) return [];
					if (/^-(?:executionpolicy|ep|windowstyle|w|outputformat|of|inputformat|if|configurationname)$/i.test(arg.text)) {
						readNextArg();
						continue;
					}
					if (arg.text.startsWith("-")) continue;
					return [];
				}
				return [];
			}
			const shellWords = [w];
			for (let arg = readNextArg(); arg; arg = readNextArg()) shellWords.push(arg);
			const inv = classifyPosixShellInvocation(
				shellWords.map((word) => ({ value: word.text, unresolved: word.unresolved, wordCountUncertain: word.wordCountUncertain })),
			);
			if (!inv || inv.kind === "query") return [];
			const firstUnresolved = shellWords.findIndex((word, idx) => idx > 0 && word.unresolved);
			const range = possibleScriptRange(inv, firstUnresolved, shellWords.length);
			if (range) {
				if (budget) {
					budget.incomplete = true;
					if (inv.optionsOpen) budget.unresolvedOption = true;
					else budget.unresolvedWordCount = true;
				}
				const payloads = [];
				for (let k = range.start; k <= range.end; k++) payloads.push(...asExecPayload(shellWords[k]));
				return payloads;
			}
			return inv.kind === "inline" && inv.scriptIndex !== undefined ? asExecPayload(shellWords[inv.scriptIndex]) : [];
		}
		if (base === "eval") {
			const args = [];
			let sawOperand = false;
			let anyQuoteOrEscape = false;
			for (let arg = readNextArg(); arg; arg = readNextArg()) {
				if (!sawOperand && arg.text === "--") {
					sawOperand = true;
					continue;
				}
				sawOperand = true;
				if (arg.hasQuoteOrEscape) anyQuoteOrEscape = true;
				args.push(arg);
			}
			if (!anyQuoteOrEscape || args.length === 0) return [];
			let joined = "";
			const joinedMap = [];
			for (let a = 0; a < args.length; a++) {
				if (a > 0) {
					joined += " ";
					joinedMap.push(args[a - 1].end);
				}
				joined += args[a].text;
				for (let k = 0; k < args[a].text.length; k++) joinedMap.push(args[a].map[k]);
			}
			joinedMap.push(args.at(-1).end);
			return [{ text: joined, map: joinedMap, spanStart: args[0].start, spanEnd: args.at(-1).end }];
		}
		return [];
	}
}

export function findSuspiciousScriptMatches(
	command,
	budget = { incomplete: false },
	{ quoteDepth = 0, execDepth = 0, execQuoteDepth = 0, inQuotedLiteral = false } = {},
) {
	const matches = [];
	const isOutputSeg = (segStart) => {
		OUTPUT_CMD_HEAD_RE.lastIndex = segStart;
		return OUTPUT_CMD_HEAD_RE.test(command);
	};
	const maskQuotedWord = (openIdx, openLen, closeIdx, stop, segStart) => {
		const inner = command.slice(openIdx + openLen, closeIdx);
		if (!isOutputSeg(segStart) && inner.length > 0 && !/[\s;|&()<>$`\\]/.test(inner)) {
			return " ".repeat(openLen) + inner + " ".repeat(stop - closeIdx);
		}
		return " ".repeat(stop - openIdx);
	};
	const scanMaskedSubst = (
		openIdx,
		openLen,
		isBacktick,
		end,
		quoteDepth,
		execDepth,
		execQuoteDepth,
		markUnclosed = true,
	) => {
		const bodyStart = openIdx + openLen;
		const substEnd = findSubstClose(command, bodyStart, end, isBacktick, 0, budget, markUnclosed);
		let innerMasked = "";
		if (substEnd > bodyStart) {
			if (execDepth < MAX_EXEC_SUBST_DEPTH) {
				innerMasked = scanRange(bodyStart, substEnd, quoteDepth, execDepth + 1, execQuoteDepth, false, false);
			} else {
				budget.incomplete = true;
				budget.depthExhausted = true;
				innerMasked = " ".repeat(substEnd - bodyStart);
			}
		}
		return {
			substEnd,
			masked: " ".repeat(openLen) + innerMasked + (substEnd < end ? " " : ""),
		};
	};
	const maskParamNested = (start, stop, nested, end, quoteDepth, execDepth, execQuoteDepth) => {
		let [cursor, masked] = [start, ""];
		for (const sub of nested) {
			masked += command.slice(cursor, sub.openIdx);
			const subStop = sub.closeIdx < end ? sub.closeIdx + 1 : end;
			const openLen = sub.bodyStart - sub.openIdx;
			let innerMasked = "";
			if (sub.bodyEnd > sub.bodyStart) {
				if (sub.nextDepth <= MAX_EXEC_SUBST_DEPTH) {
					innerMasked = scanRange(sub.bodyStart, sub.bodyEnd, quoteDepth, sub.nextDepth, execQuoteDepth, false, false);
				} else {
					budget.incomplete = true;
					budget.depthExhausted = true;
					innerMasked = " ".repeat(sub.bodyEnd - sub.bodyStart);
				}
			}
			masked += " ".repeat(openLen) + innerMasked + (sub.closeIdx < end ? " " : "");
			cursor = subStop;
		}
		return masked + command.slice(cursor, stop);
	};
	const scanDoubleQuoted = (
		openIdx,
		end,
		quoteDepth,
		execDepth,
		execQuoteDepth,
		segStart,
		inQuotedLiteral,
		segQuotes,
	) => {
		let literalStart = openIdx + 1;
		let hasSubst = false;
		let masked = " ";
		const flushLiteral = (litEnd) => {
			if (litEnd <= literalStart) return;
			segQuotes.push({ kind: "doubleLit", start: literalStart, end: litEnd });
			masked += " ".repeat(litEnd - literalStart);
		};
		const scanSubst = (j, openLen, isBacktick) => {
			hasSubst = true;
			flushLiteral(j);
			const { substEnd, masked: substMasked } = scanMaskedSubst(
				j,
				openLen,
				isBacktick,
				end,
				quoteDepth,
				execDepth,
				execQuoteDepth,
				!inQuotedLiteral,
			);
			masked += substMasked;
			literalStart = substEnd + 1;
			return substEnd;
		};
		for (let j = openIdx + 1; j < end; j++) {
			const qch = command[j];
			if (qch === "\\" && j + 1 < end) {
				const cont = skipLineContinuation(command, j, end);
				j = cont > j ? cont - 1 : j + 1;
				continue;
			}
			if (qch === "`") {
				j = scanSubst(j, 1, true);
				continue;
			}
			const nextIdx = qch === "$" ? nextLogicalIdx(command, j + 1, end) : j + 1;
			if (qch === "$" && nextIdx < end && command[nextIdx] === "(") {
				j = scanSubst(j, nextIdx + 1 - j, false);
				continue;
			}
			if (qch === "$" && nextIdx < end && command[nextIdx] === "{") {
				const nested = [];
				const closeIdx = findParamSubstClose(
					command,
					nextIdx + 1,
					end,
					execDepth,
					budget,
					true,
					{ out: nested, baseOffset: 0 },
					!inQuotedLiteral,
				);
				if (nested.length > 0) {
					hasSubst = true;
					for (const sub of nested) {
						flushLiteral(sub.openIdx);
						const subStop = sub.closeIdx < end ? sub.closeIdx + 1 : end;
						masked += maskParamNested(sub.openIdx, subStop, [sub], end, quoteDepth, execDepth, execQuoteDepth);
						literalStart = subStop;
					}
				}
				j = closeIdx;
				continue;
			}
			if (qch === '"') {
				flushLiteral(j);
				const stop = j + 1;
				return {
					closeIdx: j,
					masked: hasSubst ? `${masked} ` : maskQuotedWord(openIdx, 1, j, stop, segStart),
				};
			}
		}
		flushLiteral(end);
		return {
			closeIdx: end,
			masked: hasSubst ? masked : maskQuotedWord(openIdx, 1, end, end, segStart),
		};
	};
	const scanRange = (start, end, quoteDepth, execDepth, execQuoteDepth, insideDouble, inQuotedLiteral = false) => {
		let segStart = start;
		let segMasked = "";
		let outMasked = "";
		let segQuotes = [];
		let canStartComment = true;
		const caseState = { caseStack: [], atCmdStart: true };
		const appendMasked = (text) => {
			segMasked += text;
			outMasked += text;
		};
		const scanSingleQuoted = (qStart, qEnd) => {
			const inner = command.slice(qStart, qEnd);
			if (/\\\r?\n/.test(inner)) {
				const innerLogical = buildLogicalShellStream(inner);
				for (const m of findSuspiciousScriptMatches(innerLogical.text, budget, {
					quoteDepth: quoteDepth + 1,
					execDepth,
					execQuoteDepth,
					inQuotedLiteral: true,
				}).matches) {
					const mStart = qStart + innerLogical.map[m.start];
					const mEnd = m.end > m.start ? qStart + innerLogical.map[m.end - 1] + 1 : mStart;
					matches.push({ ...m, start: mStart, end: mEnd });
				}
			} else {
				scanRange(qStart, qEnd, quoteDepth + 1, execDepth, execQuoteDepth, false, true);
			}
		};
		const flushSegment = (sStart, sEnd) => {
			const quotes = segQuotes;
			segQuotes = [];
			const payloads =
				sEnd > sStart
					? extractExecPayloads(command, sStart, sEnd, insideDouble, execDepth, !inQuotedLiteral, budget)
					: [];
			const coveredSpans = payloads.map((p) => [p.spanStart, p.spanEnd]);
			for (const p of payloads) {
				if (execQuoteDepth >= MAX_EXEC_SUBST_DEPTH) {
					budget.incomplete = true;
					budget.depthExhausted = true;
					continue;
				}
				const logical = buildLogicalShellStream(p.text);
				for (const m of findSuspiciousScriptMatches(logical.text, budget, {
					quoteDepth: 0,
					execDepth,
					execQuoteDepth: execQuoteDepth + 1,
					inQuotedLiteral: true,
				}).matches) {
					const lStart = logical.map[m.start];
					const lEnd = m.end > m.start ? logical.map[m.end - 1] : lStart;
					const mStart = p.map[lStart];
					const mEnd = m.end > m.start ? p.map[lEnd] + 1 : mStart;
					matches.push({ ...m, start: mStart, end: mEnd });
				}
			}
			if (quoteDepth >= MAX_QUOTE_DEPTH) return;
			let spanIdx = 0;
			for (const q of quotes) {
				if (q.end <= q.start) continue;
				while (spanIdx < coveredSpans.length && coveredSpans[spanIdx][1] <= q.start) spanIdx++;
				if (spanIdx < coveredSpans.length && q.start >= coveredSpans[spanIdx][0] && q.end <= coveredSpans[spanIdx][1])
					continue;
				if (q.kind === "single") scanSingleQuoted(q.start, q.end);
				else scanRange(q.start, q.end, quoteDepth + 1, execDepth, execQuoteDepth, q.kind === "doubleLit", true);
			}
		};
		for (let i = start; i < end; i++) {
			const ch = command[i];
			if (insideDouble && ch === "\\" && i + 1 < end && command[i + 1] === '"') {
				let close = i + 2;
				while (close < end) {
					if (command[close] === "\\") {
						let run = 1;
						while (close + run < end && command[close + run] === "\\") run++;
						if (close + run < end && command[close + run] === '"') {
							if (run % 4 === 1) {
								close += run - 1;
								break;
							}
							close += run + 1;
							continue;
						}
						close += run;
						continue;
					}
					close++;
				}
				const stop = close < end ? close + 2 : end;
				if (close > i + 2) segQuotes.push({ kind: "escapedDouble", start: i + 2, end: close });
				appendMasked(maskQuotedWord(i, 2, close, stop, segStart));
				markCaseWord(caseState);
				canStartComment = false;
				i = stop - 1;
				continue;
			}
			if (ch === "\\" && i + 1 < end) {
				const next = skipLineContinuation(command, i, end);
				const adv = next > i ? next : i + 2;
				appendMasked(next > i ? " ".repeat(adv - i) : command.slice(i, adv));
				if (next === i) {
					markCaseWord(caseState);
					canStartComment = false;
				}
				i = adv - 1;
				continue;
			}
			if (ch === "#" && canStartComment) {
				flushSegment(segStart, i);
				const nl = findNewlineBounded(command, i + 1, end);
				const stop = nl === -1 ? end : nl;
				outMasked += " ".repeat(stop - i + (nl === -1 ? 0 : 1));
				i = stop;
				segStart = stop + 1;
				segMasked = "";
				resetCaseCmdStart(caseState);
				canStartComment = true;
				continue;
			}
			if (ch === "'") {
				let close = i + 1;
				while (close < end && command[close] !== "'") close++;
				if (close > i + 1) segQuotes.push({ kind: "single", start: i + 1, end: close });
				const stop = close < end ? close + 1 : end;
				appendMasked(maskQuotedWord(i, 1, close, stop, segStart));
				markCaseWord(caseState);
				canStartComment = false;
				i = stop - 1;
				continue;
			}
			if (!insideDouble && ch === '"') {
				const { closeIdx, masked } = scanDoubleQuoted(
					i,
					end,
					quoteDepth,
					execDepth,
					execQuoteDepth,
					segStart,
					inQuotedLiteral,
					segQuotes,
				);
				const stop = closeIdx < end ? closeIdx + 1 : end;
				appendMasked(masked);
				markCaseWord(caseState);
				canStartComment = false;
				i = stop - 1;
				continue;
			}
			const nextSubstIdx = ch === "$" ? nextLogicalIdx(command, i + 1, end) : i + 1;
			if (ch === "$" && nextSubstIdx < end && command[nextSubstIdx] === "{") {
				const bodyStart = nextSubstIdx + 1;
				const nested = [];
				const closeIdx = findParamSubstClose(
					command,
					bodyStart,
					end,
					execDepth,
					budget,
					insideDouble,
					{ out: nested, baseOffset: 0 },
					!inQuotedLiteral,
				);
				const stop = closeIdx < end ? closeIdx + 1 : end;
				if (inQuotedLiteral && nested.length === 0 && closeIdx > bodyStart) {
					if (execDepth < MAX_EXEC_SUBST_DEPTH)
						scanRange(bodyStart, closeIdx, quoteDepth, execDepth + 1, execQuoteDepth, insideDouble, true);
					else {
						budget.incomplete = true;
						budget.depthExhausted = true;
					}
				}
				appendMasked(
					nested.length > 0
						? maskParamNested(i, stop, nested, end, quoteDepth, execDepth, execQuoteDepth)
						: command.slice(i, stop),
				);
				markCaseWord(caseState);
				canStartComment = false;
				i = closeIdx;
				continue;
			}
			if (ch === "`" || (ch === "$" && nextSubstIdx < end && command[nextSubstIdx] === "(")) {
				const { substEnd, masked: substMasked } = scanMaskedSubst(
					i,
					ch === "`" ? 1 : nextSubstIdx + 1 - i,
					ch === "`",
					end,
					quoteDepth,
					execDepth,
					execQuoteDepth,
					!inQuotedLiteral,
				);
				appendMasked(substMasked);
				markCaseWord(caseState);
				canStartComment = false;
				i = substEnd;
				continue;
			}
			if (ch === "(") {
				if (isCasePatternState(caseState)) markCaseWord(caseState);
				else resetCaseCmdStart(caseState);
				appendMasked(ch);
				canStartComment = true;
				continue;
			}
			if (ch === ")") {
				if (tryStepCasePatternClose(caseState)) {
					flushSegment(segStart, i);
					outMasked += ")";
					segStart = i + 1;
					segMasked = "";
					canStartComment = true;
					continue;
				}
				appendMasked(ch);
				canStartComment = true;
				continue;
			}
			const caseTermAdv = tryStepCaseTerminator(command, i, end, caseState);
			if (caseTermAdv > 0) {
				flushSegment(segStart, i);
				outMasked += " ".repeat(caseTermAdv + 1);
				i += caseTermAdv;
				segStart = i + 1;
				segMasked = "";
				canStartComment = true;
				continue;
			}
			const redirLen = matchUnquotedRedirOp(command, i, end);
			if (redirLen > 0) {
				appendMasked(command.slice(i, i + redirLen));
				i += redirLen - 1;
				markCaseWord(caseState);
				canStartComment = false;
				continue;
			}
			const nextOpIdx = ch === "|" || ch === "&" ? nextLogicalIdx(command, i + 1, end) : i + 1;
			const nextCh = nextOpIdx < end ? command[nextOpIdx] : "";
			if (isCasePatternPipe(ch, nextCh, caseState)) {
				markCaseWord(caseState);
				appendMasked(ch);
				canStartComment = true;
				continue;
			}
			const isPipe = ch === "|" && nextCh !== "|";
			const isPipeStderr = isPipe && nextCh === "&";
			const isLogicalOr = ch === "|" && nextCh === "|";
			const isLogicalAnd = ch === "&" && nextCh === "&";
			const isBackground = ch === "&" && nextCh !== "&";
			const isSep =
				ch === ";" || ch === "\n" || ch === "\r" || isPipe || isLogicalOr || isLogicalAnd || isBackground;
			if (!isSep) {
				if (ch === " " || ch === "\t") {
					appendMasked(ch);
					canStartComment = true;
				} else if ((ch === "!" || ch === "{") && caseState.atCmdStart) {
					appendMasked(ch);
					canStartComment = false;
				} else if (/[A-Za-z_]/.test(ch)) {
					let wEnd = i + 1;
					while (wEnd < end && /[A-Za-z0-9_-]/.test(command[wEnd])) wEnd++;
					const word = command.slice(i, wEnd);
					stepCaseWordBounded(command, i, wEnd, start, end, caseState);
					appendMasked(word);
					canStartComment = false;
					i = wEnd - 1;
				} else {
					markCaseWord(caseState);
					appendMasked(ch);
					canStartComment = false;
				}
				continue;
			}

			if (isPipe) {
				scanPipeProducer(
					command,
					segStart,
					segMasked,
					i,
					isPipeStderr,
					end,
					matches,
					insideDouble,
					inQuotedLiteral,
					budget,
					isPipeStderr ? nextOpIdx + 1 : i + 1,
				);
			}
			flushSegment(segStart, i);
			if (isPipeStderr || isLogicalOr || isLogicalAnd) {
				outMasked += " ".repeat(nextOpIdx - i + 1);
				i = nextOpIdx;
			} else {
				outMasked += " ";
			}
			segStart = i + 1;
			segMasked = "";
			resetCaseCmdStart(caseState);
			canStartComment = true;
		}
		flushSegment(segStart, end);
		return outMasked;
	};
	scanRange(0, command.length, quoteDepth, execDepth, execQuoteDepth, false, inQuotedLiteral);
	scanEvalFetch(command, null, matches);
	matches.sort((a, b) => a.start - b.start);
	return { matches, incomplete: budget.incomplete };
}

function isPipedToShellAt(
	command,
	pipeIdx,
	isPipeStderr,
	unquotedSeg,
	budget = null,
	pipeEnd = pipeIdx + (isPipeStderr ? 2 : 1),
) {
	const prodBudget = { incomplete: false };
	const hitsPipe = producerStdoutHitsPipe(unquotedSeg, isPipeStderr, prodBudget);
	if (prodBudget.incomplete && budget) budget.incomplete = true;
	if (!hitsPipe) return false;
	const recvBudget = { incomplete: false };
	const recvFds = new Map([["0", "pipe"]]);
	const onRedir = (resolved) =>
		applyReceiverRedir(recvFds, resolved.fd, resolved.op, resolved.operand, resolved.operandRaw);
	const { state, readNext, matchedTok } = scanReceiverPrefix(command, pipeEnd, command.length, recvBudget, onRedir);
	if (matchedTok) {
		while (readNext()) {}
		if (state.missingRedir) recvFds.set("0", "unknown");
	}
	if (recvBudget.incomplete) {
		if (budget) budget.incomplete = true;
		return true;
	}
	if (!matchedTok) return false;
	const stdin = recvFds.get("0");
	return stdin === "pipe" || stdin === "unknown";
}

function findQuotedOutputSpans(command, budget = null) {
	const spans = [];
	let quote = null;
	let quoteSubStart = -1;
	let quoteSubSpans = [];
	let quoteIsOutputArg = false;
	let quoteComplexExec = false;
	let segHeadStart = 0;
	let segIsOutputCmd = null;
	let segUnquoted = "";
	let segSpans = [];
	let segIncompleteParam = false;
	let canStartComment = true;

	const pushSubSpan = (subEnd) => {
		if (quoteIsOutputArg && subEnd > quoteSubStart + 1) {
			quoteSubSpans.push([quoteSubStart, subEnd]);
		}
	};

	const flushSeg = (pipedToShell) => {
		if (!pipedToShell) {
			for (const span of segSpans) spans.push(span);
		}
		segSpans = [];
		segIncompleteParam = false;
	};

	const maybeRecordSpan = (quoteEnd) => {
		if (!quoteIsOutputArg || quoteComplexExec) return;
		pushSubSpan(quoteEnd);
		for (const span of quoteSubSpans) segSpans.push(span);
	};

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote === "'") {
			if (ch === "'") {
				maybeRecordSpan(i);
				quote = null;
				quoteSubSpans = [];
			}
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			const cont = skipLineContinuation(command, i, command.length);
			if (cont > i) {
				i = cont - 1;
			} else {
				if (quote !== '"') canStartComment = false;
				i++;
			}
			continue;
		}
		if (quote === '"') {
			const nextIdx = ch === "$" ? nextLogicalIdx(command, i + 1, command.length) : i + 1;
			const isBacktick = ch === "`";
			if (isBacktick || (ch === "$" && nextIdx < command.length && command[nextIdx] === "(")) {
				pushSubSpan(i);
				const closeIdx = findSubstClose(command, isBacktick ? i + 1 : nextIdx + 1, command.length, isBacktick, 0, budget);
				if (closeIdx >= command.length) {
					quoteComplexExec = true;
					segIncompleteParam = true;
					i = closeIdx;
					continue;
				}
				quoteSubStart = closeIdx;
				i = closeIdx;
				continue;
			}
			if (ch === "$" && nextIdx < command.length && command[nextIdx] === "{") {
				const nested = [];
				const closeIdx = findParamSubstClose(command, nextIdx + 1, command.length, 0, budget, true, {
					out: nested,
					baseOffset: 0,
				});
				if (closeIdx >= command.length) {
					quoteComplexExec = true;
					segIncompleteParam = true;
					i = closeIdx;
					continue;
				}
				if (nested.length > 0) {
					pushSubSpan(i);
					quoteSubStart = closeIdx;
				}
				i = closeIdx;
				continue;
			}
			if (ch === '"') {
				maybeRecordSpan(i);
				quote = null;
				quoteSubSpans = [];
				quoteComplexExec = false;
			}
			continue;
		}
		if (ch === "#" && canStartComment) {
			const nl = findNewlineBounded(command, i + 1, command.length);
			i = nl === -1 ? command.length : nl - 1;
			canStartComment = true;
			continue;
		}
		const nextIdx = ch === "$" || ch === "|" || ch === "&" ? nextLogicalIdx(command, i + 1, command.length) : i + 1;
		const isBacktick = ch === "`";
		if (isBacktick || (ch === "$" && nextIdx < command.length && command[nextIdx] === "(")) {
			const closeIdx = findSubstClose(command, isBacktick ? i + 1 : nextIdx + 1, command.length, isBacktick, 0, budget);
			segUnquoted += "$";
			if (closeIdx >= command.length) segIncompleteParam = true;
			canStartComment = false;
			i = closeIdx;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			quoteSubStart = i;
			quoteSubSpans = [];
			quoteComplexExec = false;
			canStartComment = false;
			if (segIsOutputCmd === null) {
				OUTPUT_CMD_HEAD_RE.lastIndex = segHeadStart;
				segIsOutputCmd = OUTPUT_CMD_HEAD_RE.test(command);
			}
			quoteIsOutputArg = segIsOutputCmd;
		} else if (ch === "$" && nextIdx < command.length && command[nextIdx] === "{") {
			const closeIdx = findParamSubstClose(command, nextIdx + 1, command.length, 0, budget, false);
			if (closeIdx < command.length) {
				segUnquoted += command.slice(i, closeIdx + 1);
				canStartComment = false;
				i = closeIdx;
				continue;
			}
			segUnquoted += command.slice(i, nextIdx + 1);
			segIncompleteParam = true;
			canStartComment = false;
			i = nextIdx;
		} else {
			const redirLen = matchUnquotedRedirOp(command, i, command.length);
			if (redirLen > 0) {
				segUnquoted += command.slice(i, i + redirLen);
				i += redirLen - 1;
				canStartComment = false;
			} else if (ch === ";" || ch === "\n") {
				flushSeg(segIncompleteParam);
				segHeadStart = i + 1;
				segIsOutputCmd = null;
				segUnquoted = "";
				canStartComment = true;
			} else if ((ch === "&" || ch === "|") && nextIdx < command.length && command[nextIdx] === ch) {
				flushSeg(segIncompleteParam);
				segHeadStart = nextIdx + 1;
				segIsOutputCmd = null;
				segUnquoted = "";
				canStartComment = true;
				i = nextIdx;
			} else if (ch === "|") {
				const isPipeStderr = nextIdx < command.length && command[nextIdx] === "&";
				const pipeEnd = isPipeStderr ? nextIdx + 1 : i + 1;
				flushSeg(isPipedToShellAt(command, i, isPipeStderr, segUnquoted, budget, pipeEnd));
				if (isPipeStderr) i = nextIdx;
				segHeadStart = i + 1;
				segIsOutputCmd = null;
				segUnquoted = "";
				canStartComment = true;
			} else if (ch === "&") {
				flushSeg(segIncompleteParam);
				segHeadStart = i + 1;
				segIsOutputCmd = null;
				segUnquoted = "";
				canStartComment = true;
			} else {
				segUnquoted += ch;
				canStartComment = ch === " " || ch === "\t" || ch === "\r" || ch === "(" || ch === ")";
			}
		}
	}
	flushSeg(segIncompleteParam);
	return spans;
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
			const budget = { incomplete: false };
			const logical = buildLogicalShellStream(command);
			const quotedSpans = findQuotedOutputSpans(logical.text, budget).map(([s, e]) => [
				logical.map[s],
				logical.map[e],
			]);
			const { matches: logicalMatches, incomplete } = findSuspiciousScriptMatches(logical.text, budget);
			const matches = logicalMatches.map((m) => ({
				...m,
				start: logical.map[m.start],
				end: m.end > m.start ? logical.map[m.end - 1] + 1 : logical.map[m.start],
			}));
			if (incomplete) {
				coverage.skipped++;
				const label = sanitizeLabel(name);
				const detail =
					budget.unresolvedOption && budget.depthExhausted
						? `Script "${label}" had unresolved shell options and exceeded the command-substitution depth budget; inspection was incomplete (command omitted).`
						: budget.unresolvedOption
							? `Script "${label}" had unresolved shell options before the payload; exact option parsing was incomplete (command omitted).`
							: budget.unresolvedWordCount
								? `Script "${label}" had unresolved shell operand expansion before the payload; exact script selection was incomplete (command omitted).`
								: `Script "${label}" exceeded command-substitution inspection budget; deeper substitutions were not inspected (command omitted).`;
				findings.push({
					severity: "warning",
					category: "incomplete-script-inspection",
					path: reportedPath,
					detail,
				});
			}
			let firstAdvisory = null;
			let emittedCritical = false;
			let spanIdx = 0;
			for (const match of matches) {
				while (spanIdx < quotedSpans.length && quotedSpans[spanIdx][1] <= match.start) {
					spanIdx++;
				}
				const advisory =
					spanIdx < quotedSpans.length &&
					quotedSpans[spanIdx][0] < match.start &&
					match.end <= quotedSpans[spanIdx][1];
				if (!advisory) {
					findings.push({
						severity: "critical",
						category: "suspicious-script",
						path: reportedPath,
						detail: `Script "${sanitizeLabel(name)}" matched suspicious ${match.label} pattern (command omitted).`,
					});
					emittedCritical = true;
					break;
				}
				if (!firstAdvisory) {
					firstAdvisory = match;
				}
			}
			if (!emittedCritical && firstAdvisory) {
				findings.push({
					severity: "info",
					category: "suspicious-script",
					confidence: "advisory",
					path: reportedPath,
					detail: `Script "${sanitizeLabel(name)}" mentions ${firstAdvisory.label} inside a quoted echo/printf literal (command omitted).`,
				});
			}
		}
	}

	for (const section of DEPENDENCY_SECTIONS) {
		const deps = pkg[section];
		if (!isPlainObject(deps)) continue;
		for (const [depName, spec] of Object.entries(deps)) {
			if (typeof spec !== "string" || !spec.startsWith("file:")) continue;
			const verdict = checkFileDependency(spec, cwdReal);
			if (verdict.flagged) {
				findings.push({
					severity: "warning",
					category: "external-file-dependency",
					path: reportedPath,
					detail: `${section}."${sanitizeLabel(depName)}" ${verdict.reason}.`,
				});
			}
		}
	}
}

export function auditHarnessSecurity(options = {}) {
	const { cwd = process.cwd(), includeHome = false, agentDir = getAgentDir(), strict = false } = options;
	const resolvedCwdInput = resolve(cwd);
	const coverage = { scanned: 0, skipped: 0, unreadable: 0, unparsed: 0 };
	const findings = [];
	const seenFileKeys = new Set();

	let cwdReal;
	try {
		const rootStat = statSync(resolvedCwdInput);
		if (!rootStat.isDirectory()) cwdReal = null;
		else cwdReal = realpathSync(resolvedCwdInput);
	} catch {
		cwdReal = null;
	}
	if (!cwdReal) {
		return {
			cwd: sanitizeLabel(resolvedCwdInput),
			coverage: { scanned: 0, skipped: 0, unreadable: 1, unparsed: 0 },
			findings: [
				{
					severity: "critical",
					category: "invalid-root",
					path: sanitizeLabel(resolvedCwdInput),
					detail: "Requested root directory does not exist, is unreadable, or is not a directory.",
				},
			],
			exitCode: 2,
		};
	}

	scanContextFiles({ rootRealPath: cwdReal, cwdReal, coverage, findings, seenFileKeys });

	const { piDirAccessible, piRealPath } = auditRepoSettings(cwdReal, coverage, findings);
	if (piDirAccessible) {
		for (const subdir of RESOURCE_DIRS) {
			scanResourceTree({
				dirPath: join(piRealPath, subdir),
				rootRealPath: cwdReal,
				cwdReal,
				coverage,
				findings,
				seenFileKeys,
			});
		}
	}

	auditPackageJson(cwdReal, coverage, findings);

	if (includeHome) {
		const agentDirResolved = resolve(agentDir);
		let agentReal = null;
		let agentError = null;
		try {
			const agentStat = statSync(agentDirResolved);
			if (!agentStat.isDirectory()) {
				agentError = "Configured home agentDir exists but is not a directory.";
			} else {
				agentReal = realpathSync(agentDirResolved);
			}
		} catch (error) {
			if (error?.code !== "ENOENT" || safeLstat(agentDirResolved).stat?.isSymbolicLink()) {
				agentError = "Configured home agentDir could not be read or resolved.";
			}
		}
		if (agentError) {
			coverage.unreadable++;
			findings.push({
				severity: "critical",
				category: "invalid-root",
				path: sanitizeLabel(agentDirResolved),
				detail: agentError,
			});
		} else if (agentReal) {
			scanContextFiles({ rootRealPath: agentReal, cwdReal, coverage, findings, seenFileKeys });
			for (const subdir of RESOURCE_DIRS) {
				scanResourceTree({
					dirPath: join(agentReal, subdir),
					rootRealPath: agentReal,
					cwdReal,
					coverage,
					findings,
					seenFileKeys,
				});
			}
		}
	}

	const hasCritical = findings.some((finding) => finding.severity === "critical");
	const incomplete = coverage.unreadable > 0 || coverage.unparsed > 0 || coverage.skipped > 0;
	const exitCode = hasCritical || (strict && (findings.length > 0 || incomplete)) ? 2 : 0;
	return { cwd: sanitizeLabel(cwdReal), coverage, findings, exitCode };
}

function formatHumanReport(report) {
	const { cwd, coverage, findings, exitCode } = report;
	const criticalCount = findings.filter((f) => f.severity === "critical").length;
	const warningCount = findings.filter((f) => f.severity === "warning").length;
	const infoCount = findings.filter((f) => f.severity === "info").length;
	const lines = [
		`harness security audit: ${sanitizeLabel(cwd)}`,
		`coverage: scanned=${coverage.scanned} skipped=${coverage.skipped} unreadable=${coverage.unreadable} unparsed=${coverage.unparsed}`,
		infoCount > 0
			? `findings: critical=${criticalCount} warning=${warningCount} info=${infoCount} exitCode=${exitCode}`
			: `findings: critical=${criticalCount} warning=${warningCount} exitCode=${exitCode}`,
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
