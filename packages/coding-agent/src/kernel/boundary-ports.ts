/** Pure L0 boundary primitives shared between L1 and L2–L5 without upward layer edges. */

import { mergeTextRanges } from "@caupulican/pi-tui";
import { minimatch } from "minimatch";
import { getParentPid } from "./process-identity.ts";
import { LOOKUP_TOOL_NAME } from "./tool-contracts/lookup-tool-name.ts";
import { isEffectfulReadOnlyProgram, readOnlyShellPrograms } from "./tool-contracts/read-only-shell-policy.ts";

/* ── Single-flight async coordination (shared with utils/* and core/models) ── */

interface KeyedOperationRecord<TResult> {
	readonly promise: Promise<TResult>;
}

/** Shares one exact-key async transaction; `retire()` drops admission without fencing owner side effects. */
export class KeyedSingleFlight<TResult> {
	private readonly inFlight = new Map<string, KeyedOperationRecord<TResult>>();

	run(key: string, operation: (isCurrent: () => boolean) => Promise<TResult>): Promise<TResult> {
		const active = this.inFlight.get(key);
		if (active) return active.promise;

		const deferred = Promise.withResolvers<TResult>();
		const record = { promise: deferred.promise };
		this.inFlight.set(key, record);
		const isCurrent = () => this.inFlight.get(key) === record;
		const clear = (): void => {
			if (isCurrent()) this.inFlight.delete(key);
		};
		void deferred.promise.then(clear, clear);
		try {
			void operation(isCurrent).then(deferred.resolve, deferred.reject);
		} catch (error) {
			deferred.reject(error);
		}
		return deferred.promise;
	}

	retire(key: string): void {
		this.inFlight.delete(key);
	}
}

/* ── Session-role env contract (shared with core/log and core/session-role) ── */

export type SessionRole = "main" | "worker";

export const PI_SESSION_ROLE_ENV = "PI_SESSION_ROLE";
const PI_WORKTREE_LANE_ENV = "PI_WORKTREE_LANE";
const WORKTREE_LANE_KEY_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// shortcut: mirrors core/worktree-sync/lane-binding.ts until it imports from kernel.
/** Derive this process's session role from the environment (env-injectable for tests). */
export function getSessionRole(env: NodeJS.ProcessEnv = process.env): SessionRole {
	if (env[PI_SESSION_ROLE_ENV] === "worker") return "worker";
	if (getParentPid(env) !== undefined) return "worker";
	const lane = env[PI_WORKTREE_LANE_ENV]?.trim();
	if (lane && WORKTREE_LANE_KEY_PATTERN.test(lane)) return "worker";
	return "main";
}

export type TerminalSessionMode = "user" | "worker";

export function isTerminalSessionMode(value: string): value is TerminalSessionMode {
	return value === "user" || value === "worker";
}

/** Apply the terminal audience declaration without bypassing worker inference or UAC ceilings. */
export function setTerminalSessionMode(mode: TerminalSessionMode, env: NodeJS.ProcessEnv = process.env): void {
	if (mode === "worker") env[PI_SESSION_ROLE_ENV] = "worker";
	else if (env[PI_SESSION_ROLE_ENV] !== "worker") env[PI_SESSION_ROLE_ENV] = "main";
}

/** True iff this process is a worker session (lane-bound or explicitly declared). */
export function isWorkerSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return getSessionRole(env) === "worker";
}

/* ── Owner paste-provenance ranges (shared with core/security and core/learning) ── */

/** A range of the owner's original text in UTF-16 code-unit offsets, `end` exclusive. */
export interface OwnerTextRange {
	readonly start: number;
	readonly end: number;
}

/** Owner's original words plus pasted UTF-16 ranges read by shown-vs-stated decisions. */
export interface OwnerWords {
	readonly text: string;
	readonly pasted?: readonly OwnerTextRange[];
}

/** Canonicalize ranges to sorted, merged, integral slices inside `[0, length)`. */
export function normalizeOwnerRanges(ranges: readonly OwnerTextRange[] | undefined, length: number): OwnerTextRange[] {
	return mergeTextRanges(
		(ranges ?? [])
			.filter((range) => Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end))
			.map((range) => ({ start: Math.max(0, range.start), end: Math.min(length, range.end) })),
	);
}

/* ── Tool observationality classification (shared with core/secrets and core/model-router) ── */

const READ_ONLY_TOOL_NAMES = new Set([
	"read",
	LOOKUP_TOOL_NAME,
	"grep",
	"find",
	"ls",
	"list",
	"search",
	"glob",
	"view_file",
	"list_dir",
	"grep_search",
	"search_web",
	"read_url_content",
	"read_browser_page",
]);

const SHELL_TOOL_NAMES = new Set(["bash", "powershell", "exec", "execute", "run", "run_command", "shell"]);
const MUTATING_TOOL_NAME_RE =
	/(bash|powershell|exec|execute|run|shell|write|edit|patch|replace|delete|remove|move|rename|create|mkdir|touch|install|commit|push|publish|deploy|apply)/i;

function getShellCommand(args: unknown): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const record = args as Record<string, unknown>;
	const command = record.command ?? record.cmd ?? record.shellCommand;
	return typeof command === "string" ? command.trim() : undefined;
}

/** Classify a tool call's effect without consulting model registries or session state. */
export function classifyToolEffect(
	toolName: string,
	args?: unknown,
	declaredReadOnly?: boolean,
): "observational" | "unproven" | "mutating" {
	if (declaredReadOnly === true) return "observational";
	const name = toolName.trim().toLowerCase();
	if (READ_ONLY_TOOL_NAMES.has(name)) return "observational";
	if (!SHELL_TOOL_NAMES.has(name))
		return MUTATING_TOOL_NAME_RE.test(name) || !name.startsWith("read_") ? "mutating" : "unproven";
	const command = getShellCommand(args);
	if (!command) return "mutating";
	const programs = readOnlyShellPrograms(command, name === "powershell" ? "powershell" : "posix");
	if (!programs) return "mutating";
	return programs.some(isEffectfulReadOnlyProgram) ? "unproven" : "observational";
}

export function isProvablyObservationalToolCall(toolName: string, args?: unknown, declaredReadOnly?: boolean): boolean {
	return classifyToolEffect(toolName, args, declaredReadOnly) === "observational";
}

/* ── Tool path-argument extraction (shared with core/secrets and core/autonomy) ── */

const PATH_ARGUMENT_KEYS = ["path", "file_path", "filePath", "cwd", "directory", "dir", "target"] as const;
const PATH_LIST_ARGUMENT_KEYS = ["paths", "files", "referenced_image_paths"] as const;

export function extractPathArguments(params: unknown): string[] {
	if (!params || typeof params !== "object") return [];
	const record = params as Record<string, unknown>;
	const found: string[] = [];
	for (const key of PATH_ARGUMENT_KEYS) {
		const value = record[key];
		if (typeof value === "string" && value.length > 0) found.push(value);
	}
	for (const key of PATH_LIST_ARGUMENT_KEYS) {
		const value = record[key];
		if (Array.isArray(value)) {
			for (const entry of value) {
				if (typeof entry === "string" && entry.length > 0) found.push(entry);
			}
		}
	}
	return found;
}

/** Built-in tool path projection shared by L1 secret guards (shortcut: granted extensions stay in L2B envelope-enforcement). */
export function extractBuiltinToolPathArguments(toolName: string, params: unknown): string[] {
	const normalizedToolName = toolName.toLowerCase();
	const paths = extractPathArguments(params);
	if (normalizedToolName === "secret_store" && params && typeof params === "object") {
		const record = params as Record<string, unknown>;
		if (record.action === "migrate" && Array.isArray(record.sources)) {
			for (const source of record.sources) {
				if (!source || typeof source !== "object" || !("path" in source)) continue;
				const sourcePath = source.path;
				if (typeof sourcePath === "string" && sourcePath.length > 0) paths.push(sourcePath);
			}
		}
		if (record.action === "discover" && paths.length === 0) paths.push(".");
	}
	if (
		paths.length === 0 &&
		(normalizedToolName === "find" ||
			normalizedToolName === "grep" ||
			normalizedToolName === "ls" ||
			normalizedToolName === "repo_read" ||
			normalizedToolName === "pipeline")
	) {
		paths.push(".");
	}
	return paths;
}

/* ── Shell search invocation scope parser (shared with core/secrets and core/tools) ── */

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

export type ShellContentSearchTool = "rg" | "grep";

export interface ShellSearchInvocationScope {
	targets: string[];
	positiveGlobs: string[];
	hasScopeFilter: boolean;
	readsStdin: boolean;
	metaOnly: boolean;
	/** The search descends into directories: rg always, grep with -r/-R/`--directories=recurse`. */
	recursive: boolean;
	/** True if descent may read `.env`/`.env.*` unless excluded by a covering glob. */
	mayReadDotenv: boolean;
}

/** Dotenv names an exclusion glob must cover to keep a descent out of dotenv files. */
const DOTENV_NAMES = [".env", ".env.local", ".env.production"];

function excludesDotenv(globs: readonly string[]): boolean {
	return globs.some((glob) => DOTENV_NAMES.every((name) => minimatch(name, glob, { dot: true, matchBase: true })));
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
