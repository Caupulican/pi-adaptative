import { homedir } from "node:os";
import { basename, relative, resolve } from "node:path";
import { minimatch } from "minimatch";
import {
	redirectTakesTarget,
	stripShellInvocationPrefixes,
	tokenizeShellCommand,
} from "../../kernel/tool-contracts/shell-command-parser.ts";
import { isRelativeContained } from "../../kernel/utils/paths.ts";
import type { TruncationResult } from "../../kernel/utils/truncate.ts";
import type { BashToolDetails } from "./schemas/bash.ts";

export const BROAD_SEARCH_OUTPUT_ROUTE = "route-to-file" as const;

export type SearchScopeAssessment =
	| { kind: "scoped" }
	| { kind: "broad"; searchTool: "rg" | "grep" | "find" | "fd"; reason: string };

const RG_LONG_VALUE_FLAGS = new Set([
	"--after-context",
	"--before-context",
	"--color",
	"--colors",
	"--context",
	"--context-separator",
	"--encoding",
	"--engine",
	"--field-context-separator",
	"--field-match-separator",
	"--glob",
	"--iglob",
	"--ignore-file",
	"--max-columns",
	"--max-count",
	"--max-depth",
	"--max-filesize",
	"--path-separator",
	"--pre",
	"--pre-glob",
	"--replace",
	"--sort",
	"--sortr",
	"--threads",
	"--type",
	"--type-add",
	"--type-clear",
	"--type-not",
]);
const RG_SHORT_VALUE_FLAGS = new Set("ABCEMTdfgjmrt".split(""));
const RG_SCOPE_LONG_FLAGS = new Set(["--glob", "--iglob", "--max-depth", "--type", "--type-not"]);
const RG_SCOPE_SHORT_FLAGS = new Set(["g", "t", "T"]);
const RG_META_FLAGS = new Set(["--generate", "--help", "--pcre2-version", "--type-list", "--version", "-h"]);

type TargetScope = "current" | "global" | "narrow";

export type ShellContentSearchTool = "rg" | "grep";

export interface ShellSearchInvocationScope {
	targets: string[];
	positiveGlobs: string[];
	hasScopeFilter: boolean;
	readsStdin: boolean;
	metaOnly: boolean;
	/** The search descends into directories: rg always, grep with -r/-R/`--directories=recurse`. */
	recursive: boolean;
	/**
	 * A descent may read dotenv files (`.env`, `.env.*`): rg only when told to search hidden or ignored files, grep
	 * whenever it recurses; neither when an exclusion glob covers every dotenv name.
	 */
	mayReadDotenv: boolean;
}

/**
 * Dotenv names an exclusion glob must cover to keep a descent out of dotenv files: one glob must cover every
 * `.env*` variant, so excluding only `.env` and `.env.local` still leaves `.env.production` read.
 */
const DOTENV_NAMES = [".env", ".env.local", ".env.production"];

function excludesDotenv(globs: readonly string[]): boolean {
	return globs.some((glob) => DOTENV_NAMES.every((name) => minimatch(name, glob, { dot: true, matchBase: true })));
}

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
	) {
		return "global";
	}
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
	if (scopes.includes("global")) return false;
	return scopes.includes("narrow") || hasScopeFilter;
}

interface RgArguments {
	filesMode: boolean;
	hasPatternOption: boolean;
	hasScopeFilter: boolean;
	metaOnly: boolean;
	positionals: string[];
	positiveGlobs: string[];
	negativeGlobs: string[];
	/** `--hidden`, `-.`, `-u`, `--unrestricted` or a `--no-ignore*` option: hidden or ignored files are searched too. */
	searchesHidden: boolean;
}

function addRgGlob(parsed: RgArguments, glob: string | undefined): void {
	if (!glob) return;
	if (glob.startsWith("!")) parsed.negativeGlobs.push(glob.slice(1));
	else parsed.positiveGlobs.push(glob);
}

function parseRgArguments(args: string[]): RgArguments {
	const parsed: RgArguments = {
		filesMode: false,
		hasPatternOption: false,
		hasScopeFilter: false,
		metaOnly: false,
		positionals: [],
		positiveGlobs: [],
		negativeGlobs: [],
		searchesHidden: false,
	};
	let pastDoubleDash = false;

	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (pastDoubleDash) {
			parsed.positionals.push(arg);
			continue;
		}
		if (arg === "--") {
			pastDoubleDash = true;
			continue;
		}
		if (RG_META_FLAGS.has(arg)) {
			parsed.metaOnly = true;
			continue;
		}
		if (arg === "--files") {
			parsed.filesMode = true;
			continue;
		}
		if (arg === "--regexp" || arg === "--file") {
			parsed.hasPatternOption = true;
			index++;
			continue;
		}
		if (arg.startsWith("--regexp=") || arg.startsWith("--file=")) {
			parsed.hasPatternOption = true;
			continue;
		}
		if (arg === "--glob" || arg === "--iglob") {
			parsed.hasScopeFilter = true;
			addRgGlob(parsed, args[++index]);
			continue;
		}
		if (arg.startsWith("--glob=") || arg.startsWith("--iglob=")) {
			parsed.hasScopeFilter = true;
			addRgGlob(parsed, arg.slice(arg.indexOf("=") + 1));
			continue;
		}
		if (arg.startsWith("--")) {
			const flag = arg.split("=", 1)[0];
			if (flag === "--hidden" || flag === "--unrestricted" || flag.startsWith("--no-ignore"))
				parsed.searchesHidden = true;
			if (RG_SCOPE_LONG_FLAGS.has(flag)) parsed.hasScopeFilter = true;
			if (RG_LONG_VALUE_FLAGS.has(flag) && !arg.includes("=")) index++;
			continue;
		}
		if (arg.startsWith("-") && arg.length > 1) {
			const cluster = arg.slice(1);
			for (let flagIndex = 0; flagIndex < cluster.length; flagIndex++) {
				const flag = cluster[flagIndex];
				if (flag === "e" || flag === "f") parsed.hasPatternOption = true;
				if (flag === "." || flag === "u") parsed.searchesHidden = true;
				if (RG_SCOPE_SHORT_FLAGS.has(flag)) parsed.hasScopeFilter = true;
				if (flag === "g") {
					addRgGlob(parsed, cluster.slice(flagIndex + 1) || args[++index]);
					break;
				}
				if (flag === "e" || RG_SHORT_VALUE_FLAGS.has(flag)) {
					if (flagIndex === cluster.length - 1) index++;
					break;
				}
			}
			continue;
		}
		parsed.positionals.push(arg);
	}

	return parsed;
}

function rgTargets(parsed: RgArguments): string[] {
	return parsed.filesMode
		? parsed.positionals
		: parsed.hasPatternOption
			? parsed.positionals
			: parsed.positionals.slice(1);
}

interface GrepArguments {
	recursive: boolean;
	hasScopeFilter: boolean;
	targets: string[];
	positiveGlobs: string[];
	negativeGlobs: string[];
}

function parseGrepArguments(args: string[]): GrepArguments {
	const recursive = args.some(
		(arg, index) =>
			/^--(?:dereference-)?recursive$|^--directories=recurse$|^-d=?recurse$/u.test(arg) ||
			(/^(?:-d|--directories)$/u.test(arg) && args[index + 1] === "recurse") ||
			/^-[^-]*[rR]/u.test(arg),
	);
	let hasPatternOption = false;
	let hasScopeFilter = false;
	const positiveGlobs: string[] = [];
	const negativeGlobs: string[] = [];
	const positionals: string[] = [];
	const valueFlags = new Set(["-A", "-B", "-C", "-D", "-d", "-e", "-f", "-m", "--regexp", "--file"]);
	let pastDoubleDash = false;

	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (pastDoubleDash) {
			positionals.push(arg);
			continue;
		}
		if (arg === "--") {
			pastDoubleDash = true;
			continue;
		}
		if (arg === "--include") {
			hasScopeFilter = true;
			const glob = args[++index];
			if (glob) positiveGlobs.push(glob);
			continue;
		}
		if (arg.startsWith("--include=")) {
			hasScopeFilter = true;
			const glob = arg.slice("--include=".length);
			if (glob) positiveGlobs.push(glob);
			continue;
		}
		if (["--exclude", "--exclude-dir"].includes(arg)) {
			hasScopeFilter = true;
			const glob = args[++index];
			if (arg === "--exclude" && glob) negativeGlobs.push(glob);
			continue;
		}
		if (arg.startsWith("--exclude=") || arg.startsWith("--exclude-dir=")) {
			hasScopeFilter = true;
			if (arg.startsWith("--exclude=")) negativeGlobs.push(arg.slice("--exclude=".length));
			continue;
		}
		if (arg === "-e" || arg === "-f" || arg === "--regexp" || arg === "--file") {
			hasPatternOption = true;
			index++;
			continue;
		}
		if (arg.startsWith("--regexp=") || arg.startsWith("--file=")) {
			hasPatternOption = true;
			continue;
		}
		if (valueFlags.has(arg)) {
			index++;
			continue;
		}
		if (!arg.startsWith("-")) positionals.push(arg);
	}

	return {
		recursive,
		hasScopeFilter,
		targets: hasPatternOption ? positionals : positionals.slice(1),
		positiveGlobs,
		negativeGlobs,
	};
}

/** One owner for filesystem targets, include globs, and stdin across both shell search guards. */
export function parseShellSearchInvocationScope(
	searchTool: ShellContentSearchTool,
	args: string[],
	readsPipe: boolean,
): ShellSearchInvocationScope {
	if (searchTool === "rg") {
		const parsed = parseRgArguments(args);
		const targets = rgTargets(parsed);
		return {
			targets,
			positiveGlobs: parsed.positiveGlobs,
			hasScopeFilter: parsed.hasScopeFilter,
			readsStdin: readsPipe && targets.length === 0 && !parsed.filesMode,
			metaOnly: parsed.metaOnly,
			recursive: true,
			// `--files` lists names and reads no content.
			mayReadDotenv: !parsed.filesMode && parsed.searchesHidden && !excludesDotenv(parsed.negativeGlobs),
		};
	}

	const parsed = parseGrepArguments(args);
	return {
		targets: parsed.targets,
		positiveGlobs: parsed.positiveGlobs,
		hasScopeFilter: parsed.hasScopeFilter,
		readsStdin: readsPipe && parsed.targets.length === 0,
		metaOnly: false,
		recursive: parsed.recursive,
		mayReadDotenv: parsed.recursive && !excludesDotenv(parsed.negativeGlobs),
	};
}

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
	const parsed = parseGrepArguments(args);
	if (!parsed.recursive) return { kind: "scoped" };
	const scope = parseShellSearchInvocationScope("grep", args, readsPipe);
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
