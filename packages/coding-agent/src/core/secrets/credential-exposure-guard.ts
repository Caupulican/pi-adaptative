import { minimatch } from "minimatch";
import type { TSchema } from "typebox";
import {
	extractBuiltinToolPathArguments,
	parseShellSearchInvocationScope,
	type ShellContentSearchTool,
	type ShellSearchInvocationScope,
} from "../../kernel/boundary-ports.ts";
import {
	type AgentTool,
	AgentToolPolicyDeniedError,
	type AgentToolResult,
	describeThrownToolError,
	type ExecutionContext,
	type ExecutionPathAuthority,
} from "../../kernel/index.ts";
import { runWithPersistedOutputMask } from "../../kernel/tool-contracts/persisted-output-mask.ts";
import {
	classifyPosixShellInvocation,
	possibleScriptRange,
	tokenPosixExpansion,
} from "../../kernel/tool-contracts/posix-shell-options.ts";
import {
	MAX_TRACKED_DIRECTORIES,
	redirectTakesTarget,
	type ShellCommandDialect,
	type ShellToken,
	tokenizeShellCommand,
} from "../../kernel/tool-contracts/shell-command-parser.ts";
import { wrapToolExecution } from "../../kernel/tool-contracts/tool-execution-wrapper.ts";
import { redactKnownSecrets } from "../security/secret-text.ts";
import { type SourceDialect, sourceDialectOf } from "../security/source-scanner.ts";
import { isPathProbeMiss } from "../util/filesystem-errors.ts";
import { isRecordObject as isRecord } from "../util/value-guards.ts";
import {
	createCredentialBlockMask,
	isCredentialSecretKey,
	mockCredentialFields,
	mockedValue,
} from "./credential-content-mock.ts";
import type {
	CredentialPathPolicy,
	CredentialPathProbe,
	CredentialPathProtection,
	CredentialPathQueryKind,
} from "./credential-path-policy.ts";
import { createExposureMock, type ExposureMock, type ExposureTextKind, errorMaskFor } from "./exposure-mock.ts";
import { createCredentialPathPolicy } from "./native-credential-path-probe.ts";
import { pythonCredentialPathCandidates } from "./python-credential-literals.ts";
import { redactedFailureReceipt, redactedThrownToolError } from "./redacted-tool-error.ts";
import { callPrintsProgramSource, resultHoldsWholeOutput } from "./source-assessment.ts";

/** Tools whose path arguments name the files they read or write. */
const PATH_ARGUMENT_TOOLS = new Set(["read", "edit", "write", "patch", "ls", "image_generate"]);
/** Files a repo_read call addresses: its pathspecs and the object path of every `rev:path` revision. */
function repoReadFileSpecs(args: Record<string, unknown>): string[] {
	const specs: string[] = [];
	if (Array.isArray(args.paths)) {
		for (const spec of args.paths) if (typeof spec === "string" && spec.length > 0) specs.push(spec);
	}
	if (Array.isArray(args.revisions)) {
		for (const revision of args.revisions) {
			if (typeof revision !== "string") continue;
			const colon = revision.indexOf(":");
			if (colon > 0 && colon < revision.length - 1) specs.push(revision.slice(colon + 1));
		}
	}
	return specs;
}
/** Commands that print, copy or transform the content of the files they name. */
const SHELL_INSPECTION_COMMANDS = new Set([
	"cat",
	"head",
	"tail",
	"less",
	"more",
	"bat",
	"nl",
	"tac",
	"od",
	"xxd",
	"hexdump",
	"strings",
	"base64",
	"cut",
	"sort",
	"uniq",
	"diff",
	"comm",
	"paste",
	"column",
	"fold",
	"rev",
	"iconv",
	"cp",
	"tar",
	"jq",
	"sed",
	"awk",
	"grep",
	"rg",
	"ripgrep",
	"type",
	"get-content",
	"select-string",
	"source",
]);
/**
 * Programs that never run their arguments or their input as a command. When every simple command of a POSIX line
 * starts one of these, the words after each program are data (`echo grep -r x`), not a program the guard judges.
 */
const DATA_ONLY_PROGRAMS = new Set([
	"echo",
	"printf",
	"true",
	"false",
	":",
	"cd",
	"pwd",
	"ls",
	"cat",
	"head",
	"tail",
	"wc",
	"uniq",
	"cut",
	"tr",
	"grep",
	"egrep",
	"fgrep",
	"nl",
	"tac",
	"basename",
	"dirname",
	"realpath",
	"readlink",
	"stat",
	"test",
	"[",
	"date",
	"whoami",
	"id",
	"uname",
	"hostname",
]);
/** Unquoted words that open, continue or close a compound command where a program would otherwise start. */
const COMPOUND_COMMAND_WORDS = new Set([
	"!",
	"{",
	"}",
	"if",
	"then",
	"elif",
	"else",
	"fi",
	"while",
	"until",
	"do",
	"done",
	"esac",
]);
/**
 * A dotenv path following a reading command in the same simple command, in the raw text: the backstop for what the
 * structural walk cannot see (a nested `sh -c` script, a command substitution). The `.env` must start a path
 * component or a word, so a pattern such as `process.env` is not one, and it must not be an exclusion's value
 * (`--exclude='.env*'`, `-Exclude .env*`): the exclusion the dotenv search rule asks for reads no dotenv file.
 */
const SHELL_SECRET_READ_RE =
	/\b(?:cat|head|tail|less|more|sed|awk|grep|rg|type|get-content|select-string|source)\b[^\n;&|]*(?:[\s\\/'"=(])(?<!--?exclude(?:-dir)?(?:=|\s+)['"]?)\.env(?:\.[A-Za-z0-9._-]+)?\b/i;
const PYTHON_SECRET_READ_RE = /\b(?:open|read_text|read_bytes)\s*\([^\n)]*(?:^|[\\/])?\.env(?:\.[A-Za-z0-9._-]+)?\b/i;
const PYTHON_INSPECTION_RE = /\b(?:open|read_text|read_bytes)\b/;
const DOTENV_GLOB_RE = /(?:^|[\\/])?\.env(?:\.|\*|$)/i;
/** Hidden dotenv names a shell glob must not be able to expand to. */
const HIDDEN_DOTENV_NAMES = [".env", ".env.local", ".env.production"];
const GLOB_COMPONENT_RE = /[*?[]|\{[^{}]*,[^{}]*\}/u;
const MAX_REDACTED_DETAIL_DEPTH = 8;
const MAX_REDACTED_DETAIL_NODES = 10_000;
const NON_DATA_DETAIL_OMITTED = "[NON-DATA DETAIL OMITTED AT CREDENTIAL BOUNDARY]";
const ACCESSOR_DETAIL_OMITTED = "[ACCESSOR DETAIL OMITTED AT CREDENTIAL BOUNDARY]";
/** Built-ins whose state lives in internal slots, so their own keys do not carry their contents. */
const NON_DATA_OBJECT_TAGS = new Set([
	"[object Map]",
	"[object Set]",
	"[object WeakMap]",
	"[object WeakSet]",
	"[object Promise]",
	"[object RegExp]",
	"[object ArrayBuffer]",
	"[object SharedArrayBuffer]",
	"[object Error]",
]);
const JQ_OPTIONS_WITH_ONE_OPERAND = new Set(["-L", "--indent"]);
const JQ_OPTIONS_WITH_TWO_OPERANDS = new Set(["--arg", "--argjson", "--rawfile", "--slurpfile"]);
export interface CredentialExposureBoundary extends CredentialPathProtection {
	redactSensitiveText(text: string, additionalValues?: readonly string[]): string;
	createSensitiveTextRedactor?(additionalValues?: readonly string[]): (text: string) => string;
	getSensitiveValues?(): readonly string[] | Promise<readonly string[]>;
	/** Explicit backend facts; errors never substitute native filesystem results. */
	getPathProbe?(context?: ExecutionContext): CredentialPathProbe;
	/**
	 * The grep tool guarded with this boundary skips protected files in a directory search
	 * (`GrepToolOptions.excludeFile`), so such a search reads no dotenv file and needs no file filter.
	 */
	grepToolSkipsProtectedFiles?: boolean;
	toolStreamsDirectory?: string;
}
/**
 * `mock`: the operation runs and its output passes the credential mock stream (values replaced,
 * keys and structure kept). `deny`: the operation is refused before it runs — an authority
 * boundary (a worker lane kept out of owner-private files), not a visibility policy.
 */
export type CredentialExposureMode = "mock" | "deny";
export interface CredentialExposureAssessment {
	/**
	 * `search`: only lines attributed to protected files are mocked; `content`: the whole output is; `source`: the whole
	 * output is one program source file, printed from its first line; `sections`: sections that were already masked.
	 */
	kind: ExposureTextKind;
	/** For `source`: the dialect of the file the call prints whole from its first line. */
	dialect?: SourceDialect;
	/** For `source`: the text numbers every line (`read` with `lineNumbers`, `nl`), which the mask keeps apart. */
	numbered?: boolean;
	/** Why deny mode refuses the call; absent when the call runs in both modes. */
	reason?: string;
}
export function isProtectedCredentialPath(
	rawPath: string,
	cwd: string,
	boundary?: CredentialExposureBoundary,
	executionContext?: ExecutionContext,
	pathAuthority?: ExecutionPathAuthority,
): boolean {
	return createCredentialPathPolicy(
		cwd,
		boundary,
		executionContext,
		boundary?.getPathProbe?.(executionContext),
		pathAuthority,
	).isProtected(rawPath);
}
/** A filesystem fact the credential walk asks for, answered by the policy's synchronous or asynchronous method. */
interface PathQuery {
	readonly kind: CredentialPathQueryKind;
	readonly path: string;
	readonly policy: CredentialPathPolicy;
}
type PathAnswer = boolean | undefined;
type CredentialWalk<T> = Generator<PathQuery, T, PathAnswer>;
/** An absent or overlong candidate is an unknown file type; every other failure stays the caller's. */
function missingFileAnswer(query: PathQuery, error: unknown): PathAnswer {
	if ((query.kind !== "file" && query.kind !== "extension") || !isPathProbeMiss(error)) throw error;
	return undefined;
}
function runCredentialWalk<T>(walk: CredentialWalk<T>): T {
	let step = walk.next();
	while (!step.done) {
		let answer: PathAnswer;
		try {
			answer = step.value.policy.query(step.value.kind, step.value.path);
		} catch (error) {
			answer = missingFileAnswer(step.value, error);
		}
		step = walk.next(answer);
	}
	return step.value;
}
async function runCredentialWalkAsync<T>(walk: CredentialWalk<T>, signal?: AbortSignal): Promise<T> {
	let step = walk.next();
	while (!step.done) {
		signal?.throwIfAborted();
		let answer: PathAnswer;
		try {
			answer = await step.value.policy.queryAsync(step.value.kind, step.value.path, signal);
		} catch (error) {
			if (signal?.aborted) throw error;
			answer = missingFileAnswer(step.value, error);
		}
		step = walk.next(answer);
	}
	return step.value;
}
/** True when the query holds from any of the directories a command may resolve `path` from. */
function* anyDirectory(
	kind: PathQuery["kind"],
	path: string,
	policies: readonly CredentialPathPolicy[],
): CredentialWalk<boolean> {
	for (const policy of policies) if ((yield { kind, path, policy }) === true) return true;
	return false;
}
/**
 * What a call risks exposing: `credential_path` names a protected file, `process_environment` projects the process
 * environment, `storage_search` searches a root that holds harness storage or a credential store, `dotenv_search`
 * descends where dotenv files are read, `broad_search` searches without a file filter (its output lines are masked
 * by file; deny mode admits it), `directory_overflow` changes directory past what the walk tracks.
 */
type CredentialRisk =
	| "credential_path"
	| "process_environment"
	| "storage_search"
	| "dotenv_search"
	| "broad_search"
	| "directory_overflow";
interface ShellInvocationSegment {
	invocation: string[];
	/** Parallel to `invocation`: true when the POSIX token can expand at runtime. */
	unresolved: boolean[];
	wordCountUncertain: boolean[];
	/** The index of the program word: after assignments and unquoted compound-command words; the length when none. */
	program: number;
	/** Files read through input redirections (`<`, `N<`, `<>`). */
	inputs: string[];
	/** Command lines nested in its words: command and process substitutions, PowerShell blocks and groups. */
	nested: string[];
	readsPipe: boolean;
}
function nestedCommandLines(token: ShellToken): string[] {
	return [
		...(token.expansions ?? [])
			.filter((expansion) => expansion.kind === "command" || expansion.kind === "process")
			.map((expansion) => expansion.body),
		...(token.groups ?? []).map((group) => group.body),
	];
}
function parseShellInvocations(tokens: readonly ShellToken[], dialect: ShellCommandDialect): ShellInvocationSegment[] {
	const segments: ShellInvocationSegment[] = [];
	let invocation: string[] = [];
	let unresolved: boolean[] = [];
	let wordCountUncertain: boolean[] = [];
	let program: number | undefined;
	let inputs: string[] = [];
	let nested: string[] = [];
	let redirectTarget: "input" | "other" | undefined;
	let readsPipe = false;
	const push = () => {
		if (invocation.length > 0 || inputs.length > 0)
			segments.push({
				invocation,
				unresolved,
				wordCountUncertain,
				program: program ?? invocation.length,
				inputs,
				nested,
				readsPipe,
			});
	};
	for (const token of tokens) {
		if (token.kind === "arg") {
			nested.push(...nestedCommandLines(token));
			if (redirectTarget === "input") inputs.push(token.value);
			else if (redirectTarget === undefined) {
				const prefix =
					/^[A-Za-z_][A-Za-z0-9_]*\+?=/u.test(token.value) ||
					(!token.quoted && COMPOUND_COMMAND_WORDS.has(token.value));
				if (program === undefined && !prefix) program = invocation.length;
				invocation.push(token.value);
				const expansion = dialect === "posix" ? tokenPosixExpansion(token) : undefined;
				unresolved.push(Boolean(expansion?.unresolved));
				wordCountUncertain.push(Boolean(expansion?.wordCountUncertain));
			}
			redirectTarget = undefined;
			continue;
		}
		if (token.kind === "redirect") {
			redirectTarget = !redirectTakesTarget(token.value)
				? undefined
				: /^\d*<>?$/u.test(token.value)
					? "input"
					: "other";
			continue;
		}
		push();
		invocation = [];
		unresolved = [];
		wordCountUncertain = [];
		program = undefined;
		inputs = [];
		nested = [];
		redirectTarget = undefined;
		readsPipe = token.kind === "pipe";
	}
	push();
	return segments;
}
function extractFallbackSearchLines(command: string): string[] {
	const lines: string[] = [];
	for (const line of command.split(/\r?\n/u)) {
		const trimmed = line.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*/u, "");
		if (/^(?:rg|ripgrep|grep)\b/iu.test(trimmed)) lines.push(trimmed);
	}
	return lines;
}
/** A word whose last component is a shell glob that can expand to a hidden dotenv name (`.env*`, `.e?v`, `.*`). */
function globMayNameDotenv(word: string): boolean {
	const name = word.split(/[\\/]/u).at(-1) ?? "";
	return GLOB_COMPONENT_RE.test(name) && HIDDEN_DOTENV_NAMES.some((dotenv) => minimatch(dotenv, name));
}
/** The directory a glob word expands under: its components before the first glob component; undefined for no glob. */
function globRoot(word: string): string | undefined {
	const components = word.split(/(?<=[\\/])/u);
	const first = components.findIndex((component) => GLOB_COMPONENT_RE.test(component));
	if (first < 0) return undefined;
	return components.slice(0, first).join("") || ".";
}
function isCredentialSafeGlob(glob: string): boolean {
	if (DOTENV_GLOB_RE.test(glob)) return false;
	const filePattern = glob.replace(/\\/g, "/").split("/").at(-1) ?? "";
	if (/^[A-Za-z0-9_][A-Za-z0-9_.-]{2,}\*$/u.test(filePattern) && !/\.env/i.test(filePattern)) return true;
	const braceSuffixes = filePattern.match(/\.\{([A-Za-z0-9_-]+(?:,[A-Za-z0-9_-]+)+)\}$/)?.[1];
	const suffixes = braceSuffixes
		? braceSuffixes.split(",").map((suffix) => suffix.toLowerCase())
		: [filePattern.match(/\.([A-Za-z0-9_-]+)$/)?.[1]?.toLowerCase()].filter(
				(suffix): suffix is string => suffix !== undefined,
			);
	return suffixes.length > 0 && suffixes.every((suffix) => suffix !== "env");
}
function isCommandLineExplicitOperand(
	target: string,
	commandLineOperands: boolean,
	allowShellVariables: boolean,
): boolean {
	return (
		(commandLineOperands && target === "-") ||
		(allowShellVariables && /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/u.test(target))
	);
}
/**
 * The credential judgment of one content search (shell rg/grep, a process, the grep tool), from every directory the
 * command may run from. A named protected path, or a glob that can expand to a dotenv name, is a credential read. A
 * search root (a directory operand, a glob's directory, the cwd when none is named) that contains harness storage
 * or a credential store is refused, glob or not. A descent that may read dotenv files is refused without a narrow
 * non-dotenv glob. Otherwise a search without a file filter is broad: it runs, its output lines masked by file. A
 * file that exists in any of the directories is an explicit file, not a root (`cd sub && grep x Makefile`).
 */
function* searchCredentialRisk(
	scope: ShellSearchInvocationScope,
	policies: readonly CredentialPathPolicy[],
	commandLineOperands: boolean,
	allowShellVariables: boolean,
): CredentialWalk<CredentialRisk | undefined> {
	for (const target of scope.targets) {
		if (target === "-") continue;
		if (commandLineOperands && globMayNameDotenv(target)) return "credential_path";
		if (yield* anyDirectory("protected", target, policies)) return "credential_path";
	}
	if (scope.metaOnly || scope.readsStdin) return undefined;
	const storageRoots: string[] = [];
	const contentRoots: string[] = [];
	for (const target of scope.targets) {
		if (isCommandLineExplicitOperand(target, commandLineOperands, allowShellVariables)) continue;
		if (policies.some((policy) => policy.isHarnessOwnedSearchTarget(target))) continue;
		const root = commandLineOperands ? globRoot(target) : undefined;
		if (root !== undefined) {
			storageRoots.push(root);
			if (!isCredentialSafeGlob(target)) contentRoots.push(root);
			continue;
		}
		if (policies.every((policy) => policy.lexicalOnly)) continue;
		if (yield* anyDirectory("file", target, policies)) continue;
		storageRoots.push(target);
		contentRoots.push(target);
	}
	if (scope.targets.length === 0 && scope.recursive) {
		storageRoots.push(".");
		contentRoots.push(".");
	}
	for (const root of storageRoots) if (yield* anyDirectory("storage", root, policies)) return "storage_search";
	const hasSafeGlob = scope.positiveGlobs.length > 0 && scope.positiveGlobs.every(isCredentialSafeGlob);
	if (contentRoots.length === 0 || hasSafeGlob) return undefined;
	return scope.recursive && scope.mayReadDotenv ? "dotenv_search" : "broad_search";
}
function inspectToolCredentialRisk(
	toolName: string,
	args: readonly string[],
): { searchTool?: ShellContentSearchTool; risk?: "process_environment" } {
	if (toolName === "jq") {
		const filter = jqFilterFromArgs([...args]);
		if (filter && jqFilterReadsProcessEnvironment(filter)) return { risk: "process_environment" };
	}
	const searchTool: ShellContentSearchTool | undefined =
		toolName === "rg" || toolName === "ripgrep" ? "rg" : toolName === "grep" ? "grep" : undefined;
	return { searchTool };
}
interface ParsedInvocationCommand {
	toolName: string;
	args: string[];
	unresolved: boolean[];
	wordCountUncertain: boolean[];
	searchTool?: ShellContentSearchTool;
	envRisk?: "process_environment";
	isInspectionCommand: boolean;
}
function parseInvocationCommand(
	invocation: readonly string[],
	unresolvedFlags: readonly boolean[],
	wordCounts: readonly boolean[],
	index: number,
): ParsedInvocationCommand {
	const toolName = (invocation[index].split(/[\\/]/u).at(-1) ?? "").toLowerCase().replace(/\.exe$/u, "");
	const args = invocation.slice(index + 1);
	const inspected = inspectToolCredentialRisk(toolName, args);
	return {
		toolName,
		args,
		unresolved: unresolvedFlags.slice(index + 1),
		wordCountUncertain: wordCounts.slice(index + 1),
		searchTool: inspected.searchTool,
		envRisk: inspected.risk,
		isInspectionCommand: SHELL_INSPECTION_COMMANDS.has(toolName),
	};
}
/** jq's module directories (`-L dir`, `-Ldir`, `--library-path dir`, `--library-path=dir`): `import` reads below them. */
function jqLibraryRoots(args: readonly string[]): string[] {
	const roots: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--") break;
		if (arg === "-L" || arg === "--library-path") {
			const value = args[++index];
			if (value !== undefined) roots.push(value);
		} else if (arg.startsWith("--library-path=")) roots.push(arg.slice("--library-path=".length));
		else if (/^-L./u.test(arg)) roots.push(arg.slice(2));
	}
	return roots;
}
const DIRECTORY_CHANGE_COMMANDS = new Set(["cd", "chdir", "pushd", "set-location", "sl", "push-location"]);
/**
 * The directories later commands of one command line may resolve relative paths from, after `invocation` ran: a
 * `cd`/`pushd` (or PowerShell's `Set-Location`) adds its target, written with any home spelling. A change inside a
 * conditional or a subshell may or may not hold for what follows, so every earlier directory stays a candidate and a
 * path is judged from all of them. `invocation` starts at the program word (the tokenizer splits a subshell's `(` and
 * `)` off, and a group's `{` comes before the program). `cd -` returns to a directory already a candidate. Undefined
 * when the line changes to more distinct directories than the bound the read-only shell line shares.
 */
function workingDirectoriesAfter(
	words: readonly string[],
	policies: readonly CredentialPathPolicy[],
): readonly CredentialPathPolicy[] | undefined {
	if (words.length === 0) return policies;
	const command = (words[0].split(/[\\/]/u).at(-1) ?? "").toLowerCase().replace(/\.exe$/u, "");
	if (!DIRECTORY_CHANGE_COMMANDS.has(command)) return policies;
	const operands = words.slice(1);
	if (operands.includes("-")) return policies;
	const target = operands.find((operand) => !operand.startsWith("-")) ?? "~";
	const next = [...policies];
	for (const policy of policies) {
		const moved = policy.withCwd(target);
		if (!next.some((known) => known.workingDirectory === moved.workingDirectory)) next.push(moved);
	}
	return next.length > MAX_TRACKED_DIRECTORIES ? undefined : next;
}
const FISH_OTHER_VALUE_SHORT = new Set(["d", "o", "f", "p", "P"]);
function fishAttachedCommand(arg: string): string | undefined {
	if (!arg.startsWith("-") || arg.startsWith("--")) return undefined;
	for (let k = 1; k < arg.length; k++) {
		const ch = arg[k]!;
		if (FISH_OTHER_VALUE_SHORT.has(ch)) return undefined;
		if (ch === "c" || ch === "C") return k + 1 < arg.length ? arg.slice(k + 1) : undefined;
	}
	return undefined;
}
/** Command lines a shell program runs from its arguments (`bash -c '...'`, `pwsh -Command ...`, or args past an unresolved option). */
function nestedShellScripts(
	toolName: string,
	args: readonly string[],
	unresolved: readonly boolean[],
	wordCountUncertain: readonly boolean[],
): { lines: string[]; dialect: ShellCommandDialect } | undefined {
	const mode = classifyPosixShellInvocation([
		{ value: toolName, unresolved: false },
		...args.map((value, index) => ({
			value,
			unresolved: Boolean(unresolved[index]),
			wordCountUncertain: Boolean(wordCountUncertain[index]),
		})),
	]);
	if (mode) {
		const lines = new Set<string>();
		if (mode.kind === "inline" && mode.script) lines.add(mode.script);
		const range = possibleScriptRange(mode, unresolved.indexOf(true) + 1, args.length + 1);
		if (range) {
			for (let i = range.start; i <= range.end; i++) {
				const arg = args[i - 1]!;
				if (arg) lines.add(arg);
				if (mode.shell === "fish") {
					const attached = /^--(?:init-)?command=(.+)$/su.exec(arg)?.[1] ?? fishAttachedCommand(arg);
					if (attached) lines.add(attached);
				}
			}
		}
		return lines.size ? { lines: [...lines], dialect: "posix" } : undefined;
	}
	if (toolName !== "powershell" && toolName !== "pwsh") return undefined;
	const option = args.findIndex((arg) => /^-(?:c|command)$/iu.test(arg));
	return option < 0 || option + 1 >= args.length
		? undefined
		: { lines: [args.slice(option + 1).join(" ")], dialect: "powershell" };
}
/**
 * The credential walk over one shell command line, shared by the synchronous and asynchronous checks: nested command
 * lines (substitutions, PowerShell blocks, `bash -c` and `pwsh -Command` scripts), input redirections, every command
 * that inspects files, every search, and `cd`/`pushd` tracking. Every word of a simple command is judged as a possible
 * program (so a wrapper's program is judged too), unless the line is POSIX and every simple command in it starts a
 * `DATA_ONLY_PROGRAMS` program: then nothing in the line runs data as a command, and only each program word is judged
 * (`echo grep -r x` prints, it does not search). A nested line is always judged at every word, since its output may
 * become a command. A refusal ends the walk; a broad search is remembered and the walk goes on.
 */
function* shellCredentialRisk(
	command: string,
	dialect: ShellCommandDialect,
	paths: CredentialPathPolicy,
	nested = false,
): CredentialWalk<CredentialRisk | undefined> {
	if (SHELL_SECRET_READ_RE.test(command)) return "credential_path";
	const shellTokens = tokenizeShellCommand(command, dialect, { compound: true });
	if (!shellTokens) {
		for (const line of extractFallbackSearchLines(command)) {
			if (!tokenizeShellCommand(line, dialect)) continue;
			const risk = yield* shellCredentialRisk(line, dialect, paths, true);
			if (risk) return risk;
		}
		return undefined;
	}
	let policies: readonly CredentialPathPolicy[] = [paths];
	let broad = false;
	const nestedRisk = function* (
		line: string,
		lineDialect: ShellCommandDialect,
	): CredentialWalk<CredentialRisk | undefined> {
		for (const policy of policies) {
			const risk = yield* shellCredentialRisk(line, lineDialect, policy, true);
			if (risk === "broad_search") broad = true;
			else if (risk) return risk;
		}
		return undefined;
	};
	const segments = parseShellInvocations(shellTokens, dialect);
	const programsOnly =
		!nested &&
		dialect === "posix" &&
		segments.every(
			(segment) =>
				segment.program >= segment.invocation.length ||
				DATA_ONLY_PROGRAMS.has(
					parseInvocationCommand(
						segment.invocation,
						segment.unresolved,
						segment.wordCountUncertain,
						segment.program,
					).toolName,
				),
		);
	for (const segment of segments) {
		for (const line of segment.nested) {
			const risk = yield* nestedRisk(line, dialect);
			if (risk) return risk;
		}
		for (const input of segment.inputs) {
			if (globMayNameDotenv(input) || (yield* anyDirectory("protected", input, policies))) return "credential_path";
		}
		const end = programsOnly ? Math.min(segment.program + 1, segment.invocation.length) : segment.invocation.length;
		for (let index = programsOnly ? segment.program : 0; index < end; index++) {
			const cmd = parseInvocationCommand(segment.invocation, segment.unresolved, segment.wordCountUncertain, index);
			if (cmd.envRisk) return cmd.envRisk;
			const script = nestedShellScripts(cmd.toolName, cmd.args, cmd.unresolved, cmd.wordCountUncertain);
			if (script) {
				for (const line of script.lines) {
					const risk = yield* nestedRisk(line, script.dialect);
					if (risk) return risk;
				}
				continue;
			}
			if (cmd.searchTool) {
				const scope = parseShellSearchInvocationScope(cmd.searchTool, cmd.args, segment.readsPipe);
				const risk = yield* searchCredentialRisk(scope, policies, true, true);
				if (risk === "broad_search") broad = true;
				else if (risk) return risk;
				continue;
			}
			if (!cmd.isInspectionCommand) continue;
			for (const arg of cmd.args) {
				if (!arg || arg.startsWith("-") || arg === ".") continue;
				if (globMayNameDotenv(arg) || (yield* anyDirectory("token", arg, policies))) return "credential_path";
			}
			if (cmd.toolName !== "jq") continue;
			for (const root of jqLibraryRoots(cmd.args)) {
				if (yield* anyDirectory("storage", root, policies)) return "storage_search";
			}
		}
		const moved = workingDirectoriesAfter(segment.invocation.slice(segment.program), policies);
		if (!moved) return "directory_overflow";
		policies = moved;
	}
	return broad ? "broad_search" : undefined;
}
function jqFilterFromArgs(args: string[]): string | undefined {
	for (let index = 0; index < args.length; index++) {
		const token = args[index];
		if (token === "--") return args[index + 1];
		if (JQ_OPTIONS_WITH_TWO_OPERANDS.has(token)) {
			index += 2;
			continue;
		}
		if (JQ_OPTIONS_WITH_ONE_OPERAND.has(token)) {
			index++;
			continue;
		}
		if (token.startsWith("-")) continue;
		return token;
	}
	return undefined;
}
function jqFilterReadsProcessEnvironment(filter: string): boolean {
	return /(?:^|[\s|,(:;[])(?:env|\$ENV)(?=$|[\s|),.;[\]}])/u.test(filter);
}
function* processCredentialRisk(
	executable: string,
	args: readonly string[],
	paths: CredentialPathPolicy,
): CredentialWalk<CredentialRisk | undefined> {
	if (yield { kind: "protected", path: executable, policy: paths }) return "credential_path";
	for (const argument of args) if (yield { kind: "token", path: argument, policy: paths }) return "credential_path";
	const inspected = inspectToolCredentialRisk(paths.executableName(executable), args);
	if (inspected.risk) return inspected.risk;
	if (!inspected.searchTool) return undefined;
	return yield* searchCredentialRisk(
		parseShellSearchInvocationScope(inspected.searchTool, [...args], false),
		[paths],
		true,
		false,
	);
}
function* pythonInspectsCredentialPath(
	code: string,
	scriptPath: string | undefined,
	paths: CredentialPathPolicy,
): CredentialWalk<boolean> {
	if (PYTHON_SECRET_READ_RE.test(code)) return true;
	if (PYTHON_INSPECTION_RE.test(code)) {
		for (const candidate of pythonCredentialPathCandidates(code)) {
			if (yield { kind: "token", path: candidate, policy: paths }) return true;
		}
	}
	return scriptPath !== undefined && (yield { kind: "protected", path: scriptPath, policy: paths }) === true;
}
/** Deny mode is the leaf-worker contract: the worker cannot decide this, so its parent does. */
export const DENY_MODE_ESCALATION =
	"If the task cannot proceed without it, finish with status blocked and name what you need in blockers; your parent decides.";
const CREDENTIAL_BLOCK_REASONS = {
	fileBlind:
		"Credential file access is model-blind. Use secret_store migrate with this path, or activate an existing profile, without inspecting credential data.",
	dotenvBlind:
		"Credential dotenv files are model-blind. Use secret_store discover instead of searching their contents.",
	grepDotenvSearch:
		"The grep tool also searches hidden files, so a directory search without a file filter reads dotenv credential files, which are model-blind. Give a narrow non-dotenv glob (for example *.ts) or one file, or search with rg in the shell, which skips hidden files.",
	shellDotenvSearch:
		"This search would read dotenv credential files, which are model-blind: grep -r needs --exclude='.env*' (or a non-dotenv --include), and rg searches hidden or ignored files only with -g '!.env*'. Use secret_store discover for credential names.",
	storageSearch:
		"A search root contains harness storage or a credential store (for example the agent directory or ~/.ssh), which this session may not read. Search a project directory instead.",
	directoryOverflow: `The command line changes directory more often than the credential check tracks (${MAX_TRACKED_DIRECTORIES} possible directories). Run its parts as separate commands.`,
	processEnvBlocked:
		"Direct process-environment projection is blocked because it can expose credentials. Use secret_store discover to list eligible source names without exposing values.",
	shellInspectionBlocked:
		"Direct shell inspection of credential files is blocked. Use secret_store migrate with the file path, then run the credential-consuming command normally.",
	pythonInspectionBlocked:
		"Direct Python inspection of credential files is blocked. Use secret_store migrate with the file path, then run the credential-consuming program normally.",
} as const;
const NO_EXPOSURE: CredentialExposureAssessment = { kind: "none" };
/** A shell or process risk as an assessment: what deny mode refuses, and how mock mode masks the output. */
function commandAssessment(risk: CredentialRisk | undefined): CredentialExposureAssessment {
	switch (risk) {
		case undefined:
			return NO_EXPOSURE;
		case "broad_search":
			return { kind: "search" };
		case "storage_search":
			return { kind: "search", reason: CREDENTIAL_BLOCK_REASONS.storageSearch };
		case "dotenv_search":
			return { kind: "search", reason: CREDENTIAL_BLOCK_REASONS.shellDotenvSearch };
		case "process_environment":
			return { kind: "content", reason: CREDENTIAL_BLOCK_REASONS.processEnvBlocked };
		case "directory_overflow":
			return { kind: "content", reason: CREDENTIAL_BLOCK_REASONS.directoryOverflow };
		case "credential_path":
			return { kind: "content", reason: CREDENTIAL_BLOCK_REASONS.shellInspectionBlocked };
	}
}
function grepToolAssessment(risk: CredentialRisk | undefined, glob: string | undefined): CredentialExposureAssessment {
	if (risk === "credential_path" || (glob !== undefined && DOTENV_GLOB_RE.test(glob))) {
		return { kind: "content", reason: CREDENTIAL_BLOCK_REASONS.dotenvBlind };
	}
	if (risk === "dotenv_search") return { kind: "search", reason: CREDENTIAL_BLOCK_REASONS.grepDotenvSearch };
	return commandAssessment(risk);
}
function stringArgument(args: Record<string, unknown>, name: string): string | undefined {
	const value = args[name];
	return typeof value === "string" ? value : undefined;
}
/**
 * The credential assessment of one tool call, written once for the synchronous and asynchronous checks. A call with no
 * credential risk is refined to how its output is read: a batch of masked sections, a search that names its files, or
 * program source — only when the path really names a file of that dialect, since a link to another type prints data.
 * `lookup` and `grep` are refined only when `harnessTool` says the tool is the harness's own: a same-named tool may
 * print anything, so it keeps the data rule.
 */
function* toolCredentialAssessment(
	toolName: string,
	args: Record<string, unknown>,
	paths: CredentialPathPolicy,
	grepSkipsProtectedFiles: boolean,
	harnessTool: boolean,
): CredentialWalk<CredentialExposureAssessment> {
	const base = yield* baseCredentialAssessment(toolName, args, paths, grepSkipsProtectedFiles);
	if (base.kind !== "none") return base;
	if (
		harnessTool &&
		(toolName === "lookup" ||
			toolName === "search" ||
			toolName === "tool_search" ||
			toolName === "execute" ||
			toolName === "knowledge")
	)
		return { kind: "sections" };
	const programSource = harnessTool ? callPrintsProgramSource(toolName, args) : undefined;
	if (programSource === undefined) return base;
	const dialect = sourceDialectOf(programSource.path);
	if (dialect === undefined) return base;
	const from = programSource.directory === undefined ? paths : paths.withCwd(programSource.directory);
	if ((yield { kind: "extension", path: programSource.path, policy: from }) !== true) return base;
	return { kind: "source", dialect, numbered: programSource.numbered };
}
function* baseCredentialAssessment(
	toolName: string,
	args: Record<string, unknown>,
	paths: CredentialPathPolicy,
	grepSkipsProtectedFiles: boolean,
): CredentialWalk<CredentialExposureAssessment> {
	const fileBlind: CredentialExposureAssessment = { kind: "content", reason: CREDENTIAL_BLOCK_REASONS.fileBlind };
	switch (toolName) {
		case "grep": {
			const target = stringArgument(args, "path");
			const glob = stringArgument(args, "glob");
			// The grep tool descends into every directory and passes `--hidden`; a lane's grep tool skips protected files.
			const scope: ShellSearchInvocationScope = {
				targets: target ? [target] : [],
				positiveGlobs: glob ? [glob] : [],
				hasScopeFilter: glob !== undefined,
				metaOnly: false,
				readsStdin: false,
				recursive: true,
				mayReadDotenv: !grepSkipsProtectedFiles,
			};
			return grepToolAssessment(yield* searchCredentialRisk(scope, [paths], false, false), glob);
		}
		case "find": {
			const target = stringArgument(args, "path");
			const pattern = stringArgument(args, "pattern");
			const named = target !== undefined && (yield { kind: "protected", path: target, policy: paths }) === true;
			return named || (pattern !== undefined && DOTENV_GLOB_RE.test(pattern))
				? { kind: "content", reason: CREDENTIAL_BLOCK_REASONS.dotenvBlind }
				: NO_EXPOSURE;
		}
		case "repo_read":
			for (const spec of repoReadFileSpecs(args))
				if (yield { kind: "protected", path: spec, policy: paths }) return fileBlind;
			return NO_EXPOSURE;
		case "run_process": {
			const executable = stringArgument(args, "executable");
			if (executable === undefined) return NO_EXPOSURE;
			const argv = Array.isArray(args.args)
				? args.args.filter((argument): argument is string => typeof argument === "string")
				: [];
			return commandAssessment(yield* processCredentialRisk(executable, argv, paths));
		}
		case "bash":
		case "powershell":
			return commandAssessment(
				yield* shellCredentialRisk(
					stringArgument(args, "command") ?? "",
					toolName === "powershell" ? "powershell" : "posix",
					paths,
				),
			);
		case "python":
			return (yield* pythonInspectsCredentialPath(
				stringArgument(args, "code") ?? "",
				stringArgument(args, "scriptPath"),
				paths,
			))
				? { kind: "content", reason: CREDENTIAL_BLOCK_REASONS.pythonInspectionBlocked }
				: NO_EXPOSURE;
		default:
			if (!PATH_ARGUMENT_TOOLS.has(toolName)) return NO_EXPOSURE;
			for (const path of extractBuiltinToolPathArguments(toolName, args)) {
				if (yield { kind: "protected", path, policy: paths }) return fileBlind;
			}
			return NO_EXPOSURE;
	}
}
function credentialPolicyFor(
	toolName: string,
	args: unknown,
	cwd: string,
	boundary?: CredentialExposureBoundary,
	executionContext?: ExecutionContext,
	pathAuthority?: ExecutionPathAuthority,
	lexicalOnly = false,
): CredentialPathPolicy {
	return createCredentialPathPolicy(
		cwd,
		boundary,
		executionContext,
		boundary?.getPathProbe?.(executionContext),
		pathAuthority,
		lexicalOnly,
	).forToolCall(toolName, args);
}
export function credentialToolBlockReason(
	toolName: string,
	args: unknown,
	cwd: string,
	boundary?: CredentialExposureBoundary,
	executionContext?: ExecutionContext,
	pathAuthority?: ExecutionPathAuthority,
	lexicalOnly = false,
): string | undefined {
	if (toolName === "secret_store" || !isRecord(args)) return undefined;
	const paths = credentialPolicyFor(toolName, args, cwd, boundary, executionContext, pathAuthority, lexicalOnly);
	return runCredentialWalk(
		toolCredentialAssessment(toolName, args, paths, boundary?.grepToolSkipsProtectedFiles === true, false),
	).reason;
}
/** Synchronous 0-syscall lexical preflight for lane admission before edge/gateway gates. */
export function credentialToolLexicalBlockReason(
	toolName: string,
	args: unknown,
	cwd: string,
	boundary?: CredentialExposureBoundary,
	executionContext?: ExecutionContext,
	pathAuthority?: ExecutionPathAuthority,
): string | undefined {
	return credentialToolBlockReason(toolName, args, cwd, boundary, executionContext, pathAuthority, true);
}
export async function assessCredentialExposureAsync(
	toolName: string,
	args: unknown,
	cwd: string,
	boundary?: CredentialExposureBoundary,
	executionContext?: ExecutionContext,
	pathAuthority?: ExecutionPathAuthority,
	signal?: AbortSignal,
	harnessTool = false,
): Promise<CredentialExposureAssessment> {
	if (toolName === "secret_store" || !isRecord(args)) return NO_EXPOSURE;
	signal?.throwIfAborted();
	const paths = credentialPolicyFor(toolName, args, cwd, boundary, executionContext, pathAuthority);
	return runCredentialWalkAsync(
		toolCredentialAssessment(toolName, args, paths, boundary?.grepToolSkipsProtectedFiles === true, harnessTool),
		signal,
	);
}
/**
 * How the guard meets one call before it runs, for a wrapped tool and for a command the harness runs on a session's behalf
 * (a requirement check): in deny mode, the refusal of a call that reaches an owner credential; in any mode, the mock its
 * output is masked by.
 */
export interface CredentialCallExposure {
	readonly refusal: string | undefined;
	/** What the call's output reads as (a credential's content, a search, program source, none of them). */
	readonly kind: ExposureTextKind;
	readonly mock: ExposureMock;
}
export async function assessCredentialCall(
	toolName: string,
	args: unknown,
	cwd: string,
	boundary: CredentialExposureBoundary | undefined,
	mode: CredentialExposureMode,
	call: {
		executionContext?: ExecutionContext | undefined;
		pathAuthority?: ExecutionPathAuthority | undefined;
		signal?: AbortSignal | undefined;
		harnessTool: boolean;
	},
): Promise<CredentialCallExposure> {
	const { executionContext, pathAuthority } = call;
	let cachedPaths: CredentialPathPolicy | undefined;
	const getPaths = (): CredentialPathPolicy =>
		(cachedPaths ??= credentialPolicyFor(toolName, args, cwd, boundary, executionContext, pathAuthority));
	let assessment: CredentialExposureAssessment;
	if (toolName === "secret_store" || !isRecord(args)) {
		assessment = NO_EXPOSURE;
	} else {
		call.signal?.throwIfAborted();
		assessment = await runCredentialWalkAsync(
			toolCredentialAssessment(
				toolName,
				args,
				getPaths(),
				boundary?.grepToolSkipsProtectedFiles === true,
				call.harnessTool,
			),
			call.signal,
		);
	}
	return {
		refusal: mode === "deny" ? assessment.reason : undefined,
		kind: assessment.kind,
		mock: createExposureMock(assessment.kind, getPaths, assessment.dialect, assessment.numbered === true),
	};
}
/** Known values first (exact), then the shape-preserving mock, which also covers secret-shaped text. */
export function createOutputRedactor(
	boundary: CredentialExposureBoundary | undefined,
	mock: (text: string) => string,
	additionalValues: readonly string[],
): (text: string) => string {
	const redactSensitive = boundary?.createSensitiveTextRedactor?.(additionalValues);
	return (text) =>
		mock(
			redactSensitive
				? redactSensitive(text)
				: boundary
					? boundary.redactSensitiveText(text, additionalValues)
					: text,
		);
}
function redactResult<T>(
	result: AgentToolResult<T>,
	boundary?: CredentialExposureBoundary,
	mock: (text: string) => string = mockCredentialFields,
	additionalValues: readonly string[] = [],
	detailMock: (text: string) => string = mock,
): AgentToolResult<T> {
	const redact = createOutputRedactor(boundary, mock, additionalValues);
	// A detail string is a fragment of the call's text, never the file itself: it may start inside a literal.
	const redactDetail = detailMock === mock ? redact : createOutputRedactor(boundary, detailMock, additionalValues);
	// Keys are identifiers, not credential content: the whole-content mocks would replace every key, so keys
	// get only known-value and secret-shape masking.
	const redactKey = createOutputRedactor(boundary, redactKnownSecrets, additionalValues);
	const budget = { nodes: 0 };
	const { failureReceipt, ...toolResult } = result;
	const safeReceipt = redactedFailureReceipt(failureReceipt, redactDetail);
	return {
		...toolResult,
		...(safeReceipt ? { failureReceipt: safeReceipt } : {}),
		content: result.content.map((block) => (block.type === "text" ? { ...block, text: redact(block.text) } : block)),
		details: redactStructuredDetails(result.details, redactDetail, redactKey, budget) as T,
	};
}
function redactStructuredDetails(
	value: unknown,
	redact: (text: string) => string,
	redactKey: (key: string) => string,
	budget: { nodes: number },
	depth = 0,
): unknown {
	if (typeof value === "string") return redact(value);
	if (typeof value === "bigint") return String(value);
	if (typeof value === "function" || typeof value === "symbol") return NON_DATA_DETAIL_OMITTED;
	if (value === null || typeof value !== "object") return value;
	try {
		// Leaves hold no keys to walk: a wrapper yields its primitive and a date its time.
		if (value instanceof String || value instanceof Number || value instanceof Boolean) {
			return redactStructuredDetails(value.valueOf(), redact, redactKey, budget, depth);
		}
		if (value instanceof Date) return new Date(value.getTime());
		budget.nodes++;
		if (depth >= MAX_REDACTED_DETAIL_DEPTH || budget.nodes > MAX_REDACTED_DETAIL_NODES) {
			return "[DETAIL OMITTED AT CREDENTIAL BOUNDARY]";
		}
		// Internal-slot objects keep their contents outside own properties: a key walk would drop them, or for
		// buffers and strings redact one byte or character at a time. They are omitted, never passed through.
		if (ArrayBuffer.isView(value) || NON_DATA_OBJECT_TAGS.has(Object.prototype.toString.call(value))) {
			return NON_DATA_DETAIL_OMITTED;
		}
		// Copy own data, never the prototype: class instances and custom toJSON methods must not bypass
		// redaction when a consumer serializes the result. Accessors are reported, never run.
		const keys = Object.keys(value);
		if (keys.length > MAX_REDACTED_DETAIL_NODES - budget.nodes) {
			return "[DETAIL OMITTED AT CREDENTIAL BOUNDARY]";
		}
		const isArray = Array.isArray(value);
		const result: Record<string, unknown> | unknown[] = isArray ? new Array(value.length) : {};
		for (const key of keys) {
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (!descriptor?.enumerable) continue;
			// Array indices are structure, not content: they keep their position and are never redacted.
			const redactedKey = isArray ? key : redactKey(key);
			let safeKey = redactedKey;
			let collision = 0;
			while (Object.hasOwn(result, safeKey)) safeKey = `${redactedKey} [${++collision}]`;
			const entry: unknown = "value" in descriptor ? descriptor.value : ACCESSOR_DETAIL_OMITTED;
			Object.defineProperty(result, safeKey, {
				value:
					isCredentialSecretKey(key) && ["string", "number", "bigint", "boolean"].includes(typeof entry)
						? mockedValue(redactedKey)
						: redactStructuredDetails(entry, redact, redactKey, budget, depth + 1),
				enumerable: true,
				configurable: true,
				writable: true,
			});
		}
		return result;
	} catch {
		return "[UNREADABLE DETAIL OMITTED AT CREDENTIAL BOUNDARY]";
	}
}
/**
 * Apply the same credential assessment and output mock stream to foreground, extension, scout, and
 * lane tools. The default is the fail-closed authority contract; the owner runtime opts into the
 * mock stream explicitly, so a caller that forgets the mode never widens visibility by accident.
 */
export function wrapToolWithCredentialExposureGuard<TParameters extends TSchema, TDetails>(
	tool: AgentTool<TParameters, TDetails>,
	cwd: string,
	boundary?: CredentialExposureBoundary,
	mode: CredentialExposureMode = "deny",
	harnessTool = false,
	beforeAuthorizedExecute?: (toolCallId: string, args: unknown, signal?: AbortSignal) => void,
): AgentTool<TParameters, TDetails> {
	return wrapToolExecution(tool, (executor, executionContext, pathAuthority) => ({
		...executor,
		async execute(toolCallId, params, signal, onUpdate) {
			let fragment: (text: string) => string = mockCredentialFields;
			let errorMock: (text: string) => string = mockCredentialFields;
			let sensitiveValues: readonly string[] = [];
			// A streamed update is the last lines so far, so it starts wherever the output is: a fragment of it.
			const safeUpdate = onUpdate
				? (partial: AgentToolResult<TDetails>) => {
						onUpdate(redactResult(partial, boundary, fragment, sensitiveValues));
					}
				: undefined;
			try {
				signal?.throwIfAborted();
				const exposure = await assessCredentialCall(tool.name, params, cwd, boundary, mode, {
					executionContext,
					pathAuthority,
					signal,
					harnessTool,
				});
				if (exposure.refusal) {
					throw new AgentToolPolicyDeniedError(exposure.refusal, undefined, DENY_MODE_ESCALATION);
				}
				beforeAuthorizedExecute?.(toolCallId, params, signal);
				sensitiveValues = (await boundary?.getSensitiveValues?.()) ?? [];
				const exposureMock = exposure.mock;
				fragment = exposureMock.fragment;
				errorMock = errorMaskFor();
				signal?.throwIfAborted();
				const result = await runWithPersistedOutputMask(
					() => createOutputRedactor(boundary, createCredentialBlockMask(exposureMock.kind), sensitiveValues),
					() => executor.execute(toolCallId, params, signal, safeUpdate),
					boundary?.toolStreamsDirectory,
				);
				// Only a final result that holds the call's whole output from its first line may be read as source.
				const whole = exposure.kind !== "source" || resultHoldsWholeOutput(tool.name, result);
				return redactResult(
					result,
					boundary,
					whole ? exposureMock.text : exposureMock.fragment,
					sensitiveValues,
					exposureMock.fragment,
				);
			} catch (error) {
				// Pass through the abort reason itself. An executor's separate error may carry a
				// receipt for effects completed before cancellation, so that error still needs redaction.
				if (
					(signal?.aborted || (signal?.reason !== undefined && error === signal.reason)) &&
					(error === signal?.reason || !describeThrownToolError(error).receipt)
				)
					throw error;
				throw redactedThrownToolError(error, createOutputRedactor(boundary, errorMock, sensitiveValues));
			}
		},
	}));
}
