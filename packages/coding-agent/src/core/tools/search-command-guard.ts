import { homedir } from "node:os";
import { basename, relative, resolve } from "node:path";
import {
	redirectTakesTarget,
	stripShellInvocationPrefixes,
	tokenizeShellCommand,
} from "../../kernel/tool-contracts/shell-command-parser.ts";
import { isRelativeContained } from "../../kernel/utils/paths.ts";
import type { TruncationResult } from "../../kernel/utils/truncate.ts";
import type { BashToolDetails } from "./schemas/bash.ts";

export { BROAD_SEARCH_OUTPUT_ROUTE } from "../../kernel/tool-contracts/bash-schema.ts";

export type SearchScopeAssessment =
	| { kind: "scoped" }
	| { kind: "broad"; searchTool: "rg" | "grep" | "find" | "fd"; reason: string };

type TargetScope = "current" | "global" | "narrow";

function targetScope(target: string, cwd: string): TargetScope {
	const normalized = target.trim().replace(/[\\/]+$/u, "") || target.trim();
	const resolvedCwd = resolve(cwd);
	const resolvedTarget = resolve(cwd, normalized);
	const cwdFromTarget = relative(resolvedTarget, resolvedCwd);
	if (
		normalized === "/" ||
		normalized === "\\" ||
		/^[A-Za-z]:$/u.test(normalized) ||
		normalized === "~" ||
		normalized === "$HOME" ||
		normalized === "%USERPROFILE%" ||
		resolve(normalized) === resolve(homedir()) ||
		(cwdFromTarget !== "" && isRelativeContained(cwdFromTarget))
	)
		return "global";
	if (
		normalized === "." ||
		normalized === "*" ||
		normalized === "**" ||
		normalized === "./*" ||
		normalized === "./**" ||
		normalized === "$PWD" ||
		normalized === "$(pwd)" ||
		normalized === "%CD%" ||
		resolvedTarget === resolvedCwd
	)
		return "current";
	return "narrow";
}

function hasSafeTarget(targets: string[], cwd: string, hasScopeFilter: boolean): boolean {
	if (targets.includes("-")) return true;
	const scopes = (targets.length > 0 ? targets : ["."]).map((target) => targetScope(target, cwd));
	return !scopes.includes("global") && (scopes.includes("narrow") || hasScopeFilter);
}

import {
	parseShellSearchInvocationScope,
	type ShellContentSearchTool,
	type ShellSearchInvocationScope,
} from "../../kernel/boundary-ports.ts";

export { parseShellSearchInvocationScope, type ShellContentSearchTool, type ShellSearchInvocationScope };

function assessRg(args: string[], cwd: string, readsPipe: boolean): SearchScopeAssessment {
	const scope = parseShellSearchInvocationScope("rg", args, readsPipe);
	if (scope.metaOnly || scope.readsStdin) return { kind: "scoped" };
	if (hasSafeTarget(scope.targets, cwd, scope.hasScopeFilter)) return { kind: "scoped" };
	return {
		kind: "broad",
		searchTool: "rg",
		reason: "rg would search the whole working tree without a narrow path, glob, or type filter",
	};
}

function assessRecursiveGrep(args: string[], cwd: string, readsPipe: boolean): SearchScopeAssessment {
	const scope = parseShellSearchInvocationScope("grep", args, readsPipe);
	if (!scope.recursive) return { kind: "scoped" };
	if (scope.readsStdin || hasSafeTarget(scope.targets, cwd, scope.hasScopeFilter)) return { kind: "scoped" };
	return {
		kind: "broad",
		searchTool: "grep",
		reason: "recursive grep would scan the whole working tree without a narrow path or include filter",
	};
}

function assessFind(args: string[], cwd: string): SearchScopeAssessment {
	let index = 0;
	while (index < args.length) {
		const arg = args[index];
		if (arg === "-H" || arg === "-L" || arg === "-P" || /^-O\d*$/u.test(arg)) index++;
		else if (arg === "-D") index += 2;
		else break;
	}
	const targets: string[] = [];
	while (index < args.length && !args[index].startsWith("-") && args[index] !== "!" && args[index] !== "(") {
		targets.push(args[index++]);
	}
	const hasScopeFilter = args.some((arg) => ["-iname", "-ipath", "-iregex", "-name", "-path", "-regex"].includes(arg));
	if (hasSafeTarget(targets, cwd, hasScopeFilter)) return { kind: "scoped" };
	return {
		kind: "broad",
		searchTool: "find",
		reason: "find would enumerate the whole working tree without a narrow path or name/path predicate",
	};
}

function assessFd(args: string[], cwd: string): SearchScopeAssessment {
	const positionals: string[] = [];
	let hasScopeFilter = false;
	let pastDoubleDash = false;
	const valueFlags = new Set([
		"-d",
		"--max-depth",
		"--min-depth",
		"-e",
		"--extension",
		"-E",
		"--exclude",
		"-t",
		"--type",
		"--base-directory",
		"--changed-before",
		"--changed-within",
		"--color",
		"--owner",
		"--path-separator",
		"--search-path",
	]);
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (pastDoubleDash) positionals.push(arg);
		else if (arg === "--") pastDoubleDash = true;
		else if (arg === "-e" || arg === "--extension") {
			hasScopeFilter = true;
			index++;
		} else if (arg.startsWith("--extension=")) hasScopeFilter = true;
		else if (valueFlags.has(arg)) index++;
		else if (!arg.startsWith("-")) positionals.push(arg);
	}
	const pattern = positionals[0];
	const targets = positionals.slice(1);
	const meaningfulPattern = Boolean(pattern && pattern !== "." && pattern !== ".*" && pattern !== "*");
	if (meaningfulPattern || hasSafeTarget(targets, cwd, hasScopeFilter)) return { kind: "scoped" };
	return {
		kind: "broad",
		searchTool: "fd",
		reason: "fd would enumerate the whole working tree without a narrow pattern, path, glob, extension, or type",
	};
}

function commandName(value: string): string {
	return basename(value)
		.toLowerCase()
		.replace(/\.exe$/u, "");
}

function assessInvocation(args: string[], cwd: string, readsPipe: boolean): SearchScopeAssessment {
	const invocation = stripShellInvocationPrefixes(args);
	const name = commandName(invocation[0] ?? "");
	const commandArgs = invocation.slice(1);
	switch (name) {
		case "rg":
		case "ripgrep":
			return assessRg(commandArgs, cwd, readsPipe);
		case "grep":
			return assessRecursiveGrep(commandArgs, cwd, readsPipe);
		case "find":
			return assessFind(commandArgs, cwd);
		case "fd":
		case "fdfind":
			return assessFd(commandArgs, cwd);
		default:
			return { kind: "scoped" };
	}
}

interface WalkedShellInvocation {
	readonly words: string[];
	readonly readsPipe: boolean;
	readonly hasRedirect: boolean;
	readonly hasNonHereStringRedirect: boolean;
	readonly separatorAfter: string | undefined;
}

function walkShellInvocations<T>(
	command: string,
	onInvocation: (segment: WalkedShellInvocation) => T | undefined,
): T | undefined {
	const tokens = tokenizeShellCommand(command);
	if (!tokens) return undefined;
	let words: string[] = [];
	let ignoreRedirectTarget = false;
	let readsPipe = false;
	let hasRedirect = false;
	let hasNonHereStringRedirect = false;
	let continuing = false;
	for (const token of tokens) {
		if (token.kind === "arg") {
			if (ignoreRedirectTarget) {
				ignoreRedirectTarget = false;
				continue;
			}
			words.push(token.value);
			continue;
		}
		if (token.kind === "redirect") {
			hasRedirect = true;
			if (!token.value.endsWith("<<<")) hasNonHereStringRedirect = true;
			ignoreRedirectTarget = redirectTakesTarget(token.value);
			continue;
		}
		ignoreRedirectTarget = false;
		if (words.length === 0 && !hasRedirect && continuing && (token.value === "\n" || token.value === "\r")) {
			continue;
		}
		const hit = onInvocation({
			words,
			readsPipe,
			hasRedirect,
			hasNonHereStringRedirect,
			separatorAfter: token.value,
		});
		if (hit !== undefined) return hit;
		words = [];
		readsPipe = token.kind === "pipe";
		hasRedirect = false;
		hasNonHereStringRedirect = false;
		continuing = token.kind === "pipe" || token.value === "&&" || token.value === "||";
	}
	return onInvocation({ words, readsPipe, hasRedirect, hasNonHereStringRedirect, separatorAfter: undefined });
}

/**
 * Reject shell searches whose filesystem scope cannot be proven narrow. Dedicated grep/find
 * tools already own result caps and artifacts; this closes the raw-shell bypass before execution.
 */
export function assessShellSearchScope(command: string, cwd: string): SearchScopeAssessment {
	return (
		walkShellInvocations(command, ({ words, readsPipe }) => {
			const assessment = assessInvocation(words, cwd, readsPipe);
			return assessment.kind === "broad" ? assessment : undefined;
		}) ?? { kind: "scoped" }
	);
}

/**
 * Hint when `find` fails with bash exit 2 due to an unescaped `(` (e.g. JS string literal stripping `\(`),
 * or when a diagnostic runner processed no files.
 */
export function bashSyntaxHint(command: string, exitCode: number | null, outputText: string): string | undefined {
	if (exitCode !== 2) return undefined;
	const tokens = tokenizeShellCommand(command, "posix", { compound: true });
	if (!tokens) {
		if (/syntax error/i.test(outputText) && /(?:^|[;|&(\s])find\s+[^\n;|&]*\(/u.test(command)) {
			return "Hint: unescaped '(' after 'find' is a shell syntax error (JS strings strip '\\(' unless doubled as '\\\\(' or written with String.raw`...`). Escape parentheses as \\( \\) or quote them as '(' ')'.";
		}
		return undefined;
	}
	let segmentWords: string[] = [];
	let ignoreRedirectTarget = false;
	for (const token of tokens) {
		if (token.kind === "arg") {
			if (ignoreRedirectTarget) {
				ignoreRedirectTarget = false;
				continue;
			}
			segmentWords.push(token.value);
			continue;
		}
		if (token.kind === "redirect") {
			ignoreRedirectTarget = redirectTakesTarget(token.value);
			continue;
		}
		ignoreRedirectTarget = false;
		if (token.kind === "operator" && token.value === "(") {
			const normalized = stripShellInvocationPrefixes(segmentWords);
			if (commandName(normalized[0] ?? "") === "find") {
				return "Hint: unescaped '(' after 'find' is a shell syntax error (JS strings strip '\\(' unless doubled as '\\\\(' or written with String.raw`...`). Escape parentheses as \\( \\) or quote them as '(' ')'.";
			}
		}
		segmentWords = [];
	}
	return undefined;
}

export function formatBashExitAnnotations(
	command: string,
	exitCode: number,
	text: string,
	isDiagnostics: boolean,
): string {
	const coverage =
		/No files were processed in the specified paths/i.test(text) && isDiagnostics
			? "\nNo files were processed. Inspect path existence and the checker's include/ignore rules."
			: "";
	const syntaxHint = bashSyntaxHint(command, exitCode, text);
	return `${coverage}${syntaxHint ? `\n${syntaxHint}` : ""}`;
}

export function formatBroadSearchOutput(input: {
	content: string;
	emptyText: string;
	truncation: TruncationResult;
	fullOutputPath?: string;
	fullOutputError?: string;
	persistedOutputTruncated?: boolean;
	persistedOutputBytes?: number;
	maxPersistedLabel: string;
	autoRoutedReason?: string;
	inspectNotice: string;
	isNonZeroFailure: boolean;
}): { text: string; details: BashToolDetails } {
	const {
		content,
		emptyText,
		truncation,
		fullOutputPath,
		fullOutputError,
		persistedOutputTruncated,
		persistedOutputBytes,
		maxPersistedLabel,
		autoRoutedReason,
		inspectNotice,
		isNonZeroFailure,
	} = input;
	if (fullOutputPath) {
		const persistenceNotice = persistedOutputTruncated
			? `The managed ${maxPersistedLabel} file limit was reached; later output was discarded.`
			: "";
		const autoRoutedNotice = autoRoutedReason
			? `Routed automatically because ${autoRoutedReason}; a narrower search would have returned inline. `
			: "";
		const routedNotice = `Broad search output routed to ${fullOutputPath}. ${autoRoutedNotice}${persistenceNotice} ${inspectNotice}`;
		const inlineOutput = isNonZeroFailure ? content.replace(/\r/g, "").trimEnd() : "";
		return {
			text: inlineOutput ? `${inlineOutput}\n\n${routedNotice}` : routedNotice,
			details: {
				...(truncation.truncated ? { truncation } : {}),
				fullOutputPath,
				persistedOutputTruncated,
				persistedOutputBytes,
			},
		};
	}
	const boundedTail = content.replace(/\r/g, "") || emptyText;
	return {
		text: `Broad search output could not be routed to a managed file${fullOutputError ? `: ${fullOutputError}` : ""}. Bounded tail:\n${boundedTail}`,
		details: {
			...(truncation.truncated ? { truncation } : {}),
			fullOutputError: fullOutputError ?? "managed output file unavailable",
		},
	};
}
