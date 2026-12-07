import { accessSync, constants, existsSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { spawnSync } from "child_process";
import { getBinDir } from "../config.ts";
import { withoutHarnessLaunchEnv } from "../core/harness-environment.ts";
import { killTreeNow, type OwnedProcessHandle } from "../kernel/reliability/process-tree.ts";
import { ensureManagedJscpd } from "./bundled-jscpd.ts";
import { normalizePath } from "./paths.ts";
import {
	createPowerShellHostEnvironment,
	POWERSHELL_7_GUARD,
	POWERSHELL_ARGS,
	POWERSHELL_STARTUP_PROBE_TIMEOUT_MS,
} from "./powershell-session-protocol.ts";

export { POWERSHELL_STARTUP_PROBE_TIMEOUT_MS } from "./powershell-session-protocol.ts";

export type PlatformShellToolName = "bash" | "powershell";

export interface ShellConfig {
	shell: string;
	args: string[];
}

export function getPlatformShellToolName(platform: NodeJS.Platform = process.platform): PlatformShellToolName {
	return platform === "win32" ? "powershell" : "bash";
}

/**
 * First `executable` on PATH, searched in-process. A `where`/`which` child costs about 175 ms per
 * lookup on Windows and sits on the startup path of the first shell command. Unlike `where`, the
 * current directory is not searched, so a repository cannot shadow a tool by carrying its own copy.
 * `executable` carries its extension on Windows (`git.exe`).
 */
function findExecutableOnPath(executable: string): string | null {
	for (const entry of (process.env.PATH ?? process.env.Path ?? "").split(delimiter)) {
		const directory = entry.trim().replace(/^"(.*)"$/, "$1");
		if (!directory) continue;
		const candidate = join(directory, executable);
		try {
			if (!statSync(candidate).isFile()) continue;
			if (process.platform !== "win32") accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// Not present or not executable in this directory; keep searching.
		}
	}
	return null;
}

/**
 * The one message for a working directory that does not exist, whichever tier noticed it: the
 * local shell backend before spawning, or the shell engine's `cwd-missing` frame on Windows.
 */
export function missingWorkingDirectoryMessage(cwd: string, shellName: string): string {
	return `Working directory does not exist: ${cwd}\nCannot execute ${shellName} commands.`;
}

const GNU_TOOLS_DIR_MARKERS = ["ls", "find"] as const;

/** `windowsShell.gnuToolsDir`: `"auto"` discovers Git for Windows, `"off"` disables, else a directory. */
export type GnuToolsDirSetting = "auto" | "off" | (string & {});

/** True when `directory` holds the GNU coreutils/findutils binaries the engine dispatches to. */
export function isGnuToolsDir(directory: string): boolean {
	const suffix = process.platform === "win32" ? ".exe" : "";
	return GNU_TOOLS_DIR_MARKERS.every((name) => existsSync(join(directory, `${name}${suffix}`)));
}

/**
 * The real GNU tools on a Windows host: Git for Windows' `usr/bin`, found from the `git` on PATH
 * (`cmd/git.exe`, `bin/git.exe`, and `mingw64/bin/git.exe` all sit under the install root) or under
 * Program Files. `null` off Windows or when no such directory exists.
 */
export function discoverGnuToolsDir(): string | null {
	if (process.platform !== "win32") return null;
	const roots: string[] = [];
	const git = findExecutableOnPath("git.exe");
	if (git) {
		let directory = dirname(git);
		for (let depth = 0; depth < 3; depth += 1) {
			roots.push(directory);
			directory = dirname(directory);
		}
	}
	for (const programFiles of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) {
		if (programFiles) roots.push(join(programFiles, "Git"));
	}
	for (const root of roots) {
		const candidate = join(root, "usr", "bin");
		if (isGnuToolsDir(candidate)) return candidate;
	}
	return null;
}

/**
 * Resolve the `windowsShell.gnuToolsDir` setting to a directory the shell engine dispatches GNU
 * tool names to, or `null` (engine builtins answer). An explicit directory that holds no GNU tools
 * is a configuration error and is reported, never silently downgraded to the builtins.
 */
export function resolveGnuToolsDir(setting: GnuToolsDirSetting = "auto"): string | null {
	if (setting === "off") return null;
	if (setting === "auto") return discoverGnuToolsDir();
	if (!isGnuToolsDir(setting)) {
		throw new Error(
			`windowsShell.gnuToolsDir "${setting}" does not hold GNU tools (${GNU_TOOLS_DIR_MARKERS.join(", ")}). Point it at Git for Windows' usr\\bin, set "auto" to discover it, or "off" to use the engine builtins.`,
		);
	}
	return setting;
}

function isPowerShellExecutableAvailable(executable: string): boolean {
	try {
		return (
			spawnSync(executable, [...POWERSHELL_ARGS, `${POWERSHELL_7_GUARD}Write-Output ok`], {
				encoding: "utf-8",
				env: createPowerShellHostEnvironment(process.env),
				timeout: POWERSHELL_STARTUP_PROBE_TIMEOUT_MS,
				windowsHide: true,
			}).status === 0
		);
	} catch {
		return false;
	}
}

function isPowerShell7Executable(executable: string): boolean {
	return /^pwsh(?:\.exe)?$/iu.test(basename(executable));
}

/**
 * Ordered PowerShell candidates without launching a disposable interpreter. Persistent sessions
 * validate these candidates with their real long-lived bootstrap, so the normal path pays for one
 * PowerShell process instead of probing one process and then spawning another.
 */
export function getPowerShellCandidateConfigs(): ShellConfig[] {
	const candidates: ShellConfig[] = [];
	const seen = new Set<string>();
	const addCandidate = (shell: string | null): void => {
		if (!shell || !isPowerShell7Executable(shell)) return;
		const identity = process.platform === "win32" ? shell.toLowerCase() : shell;
		if (seen.has(identity)) return;
		seen.add(identity);
		candidates.push({ shell, args: [...POWERSHELL_ARGS] });
	};

	const pwshOnPath = findExecutableOnPath(process.platform === "win32" ? "pwsh.exe" : "pwsh");
	addCandidate(pwshOnPath);

	const knownPaths: string[] = [];
	const programFiles = process.env.ProgramFiles;
	if (programFiles) knownPaths.push(`${programFiles}\\PowerShell\\7\\pwsh.exe`);
	for (const path of knownPaths) {
		if (existsSync(path)) addCandidate(path);
	}
	return candidates;
}

function getPowerShellConfig(): ShellConfig {
	for (const candidate of getPowerShellCandidateConfigs()) {
		if (isPowerShellExecutableAvailable(candidate.shell)) return candidate;
	}
	throw new Error("PowerShell 7 (pwsh) was not found. Install pwsh or set shellPath to a pwsh executable.");
}

function getBashConfig(): ShellConfig {
	if (process.platform === "win32") {
		const knownPaths: string[] = [];
		const programFiles = process.env.ProgramFiles;
		if (programFiles) knownPaths.push(`${programFiles}\\Git\\bin\\bash.exe`);
		const programFilesX86 = process.env["ProgramFiles(x86)"];
		if (programFilesX86) knownPaths.push(`${programFilesX86}\\Git\\bin\\bash.exe`);
		for (const path of knownPaths) {
			if (existsSync(path)) return { shell: path, args: ["-c"] };
		}
		const bashOnPath = findExecutableOnPath("bash.exe");
		if (bashOnPath) return { shell: bashOnPath, args: ["-c"] };
		throw new Error("No Bash executable found. Install Git Bash or set shellPath in settings.json.");
	}
	if (existsSync("/bin/bash")) return { shell: "/bin/bash", args: ["-c"] };
	const bashOnPath = findExecutableOnPath("bash");
	return bashOnPath ? { shell: bashOnPath, args: ["-c"] } : { shell: "sh", args: ["-c"] };
}

// Platform shell resolution spawns probe processes (`where`/`which`, plus a full PowerShell
// boot on Windows) and is a process-lifetime invariant, so successful resolutions are cached.
// Failures are not cached: the user can install a shell and retry without restarting.
const resolvedPlatformShellConfigs = new Map<PlatformShellToolName, ShellConfig>();
let managedJscpdProvisionAttempted = false;

/** Resolve the requested shell. Runtime callers omit shellName to select PowerShell on Windows and Bash elsewhere. */
export function getShellConfig(
	customShellPath?: string,
	shellName: PlatformShellToolName = getPlatformShellToolName(),
): ShellConfig {
	if (customShellPath) {
		const resolvedShellPath = normalizePath(customShellPath);
		if (shellName === "powershell" && !isPowerShell7Executable(resolvedShellPath)) {
			throw new Error(`Custom PowerShell host must be PowerShell 7 (pwsh): ${resolvedShellPath}`);
		}
		if (!existsSync(resolvedShellPath)) throw new Error(`Custom shell path not found: ${resolvedShellPath}`);
		return {
			shell: resolvedShellPath,
			args: shellName === "powershell" ? [...POWERSHELL_ARGS] : ["-c"],
		};
	}
	let resolved = resolvedPlatformShellConfigs.get(shellName);
	if (!resolved) {
		resolved = shellName === "powershell" ? getPowerShellConfig() : getBashConfig();
		resolvedPlatformShellConfigs.set(shellName, resolved);
	}
	return { shell: resolved.shell, args: [...resolved.args] };
}

export interface ShellSessionContext {
	sessionId?: string;
	sessionFile?: string;
	provider?: string;
	model?: string;
	thinkingLevel?: string;
	exposeSessionEnvironment?: boolean;
}

export function getShellEnv(
	inheritedEnvironment: NodeJS.ProcessEnv = process.env,
	targetPlatform: NodeJS.Platform = process.platform,
	sessionContext?: ShellSessionContext,
): NodeJS.ProcessEnv {
	// A shell command inherits the operator's environment, never pi's own launch variables.
	const environment = withoutHarnessLaunchEnv(inheritedEnvironment);
	if (!managedJscpdProvisionAttempted) {
		managedJscpdProvisionAttempted = true;
		try {
			ensureManagedJscpd();
		} catch {
			// The jscpd wrapper and doctor surface the exact packaging failure. Shell startup stays usable.
		}
	}
	const binDir = getBinDir();
	const pathKeys =
		targetPlatform === "win32" ? Object.keys(environment).filter((key) => key.toLowerCase() === "path") : ["PATH"];
	const pathKey = targetPlatform === "win32" ? (pathKeys.at(-1) ?? "PATH") : "PATH";
	const currentPath = environment[pathKey] ?? "";
	const pathEntries = currentPath.split(delimiter).filter(Boolean);
	const hasBinDir = pathEntries.includes(binDir);
	const updatedPath = hasBinDir ? currentPath : [binDir, currentPath].filter(Boolean).join(delimiter);

	const normalizedEnvironment = { ...environment };
	if (targetPlatform === "win32") {
		for (const duplicateKey of pathKeys) {
			if (duplicateKey !== pathKey) delete normalizedEnvironment[duplicateKey];
		}
	}

	// Always delete inherited session identity variables first to avoid leaking parent identities
	delete normalizedEnvironment.PI_SESSION_ID;
	delete normalizedEnvironment.PI_SESSION_FILE;
	delete normalizedEnvironment.PI_PROVIDER;
	delete normalizedEnvironment.PI_MODEL;
	delete normalizedEnvironment.PI_REASONING_LEVEL;
	delete normalizedEnvironment.PI_THINKING_LEVEL;

	// Populate from active session context if requested
	if (sessionContext && sessionContext.exposeSessionEnvironment !== false) {
		if (sessionContext.sessionId) normalizedEnvironment.PI_SESSION_ID = sessionContext.sessionId;
		if (sessionContext.sessionFile) normalizedEnvironment.PI_SESSION_FILE = sessionContext.sessionFile;
		if (sessionContext.provider) normalizedEnvironment.PI_PROVIDER = sessionContext.provider;
		if (sessionContext.model) normalizedEnvironment.PI_MODEL = sessionContext.model;
		if (sessionContext.thinkingLevel) {
			normalizedEnvironment.PI_REASONING_LEVEL = sessionContext.thinkingLevel;
			normalizedEnvironment.PI_THINKING_LEVEL = sessionContext.thinkingLevel;
		}
	}

	return {
		...normalizedEnvironment,
		[pathKey]: updatedPath,
	};
}

/**
 * Detached child processes must be tracked so they can be killed on parent shutdown signals
 * (SIGHUP/SIGTERM). The handle is kept, not the pid: an owned live handle authorizes its own tree
 * kill, while a bare pid would have to pass the host-ancestry gate, whose observer can fail.
 */
const trackedDetachedChildren = new Map<number, OwnedProcessHandle>();

export function trackDetachedChild(child: OwnedProcessHandle): void {
	if (child.pid !== undefined) trackedDetachedChildren.set(child.pid, child);
}

export function untrackDetachedChild(child: OwnedProcessHandle): void {
	if (child.pid !== undefined) trackedDetachedChildren.delete(child.pid);
}

export function killTrackedDetachedChildren(): void {
	for (const child of trackedDetachedChildren.values()) {
		killProcessTree(child);
	}
	trackedDetachedChildren.clear();
}

/**
 * Kill an owned process and all its children (cross-platform).
 *
 * Windows dispatches tree kill via synchronous `taskkill /F /T /PID <pid>`. Callers awaiting
 * full directory/handle release must still synchronize on the child process's terminal `close`
 * event to ensure Node and OS handles have completed teardown before directory removal.
 */
export function killProcessTree(child: OwnedProcessHandle): void {
	killTreeNow(child);
}

const MAX_COMPLETION_STATUS_DIGITS = 16;

/**
 * Strip the per-command completion marker (`\n\x1e<token>:<status>\x1e`) from a stderr stream
 * while forwarding real bytes without buffering beyond the bounded marker length.
 */
export function createShellCompletionMarkerFilter(
	token: string,
	onData: (data: Buffer) => void,
): { push(data: Buffer): void; flush(): void; isCompleted(exitCode: number | null): boolean } {
	const prefix = Buffer.from(`\n\x1e${token}:`, "latin1");
	let pending: Buffer = Buffer.alloc(0);
	let completedStatus: number | undefined;
	const emit = (chunk: Buffer) => {
		if (chunk.length > 0) onData(chunk);
	};
	return {
		push(data) {
			if (completedStatus !== undefined) {
				onData(data);
				return;
			}
			pending = pending.length === 0 ? data : Buffer.concat([pending, data]);
			while (pending.length > 0) {
				const idx = pending.indexOf(prefix);
				if (idx === -1) {
					let hold = Math.min(pending.length, prefix.length - 1);
					while (hold > 0 && pending.compare(prefix, 0, hold, pending.length - hold, pending.length) !== 0) hold--;
					const safe = pending.length - hold;
					if (safe > 0) {
						emit(pending.subarray(0, safe));
						pending = pending.subarray(safe);
					}
					return;
				}
				emit(pending.subarray(0, idx));
				pending = pending.subarray(idx);
				const end = pending.indexOf(0x1e, prefix.length);
				if (end === -1) {
					if (pending.length - prefix.length <= MAX_COMPLETION_STATUS_DIGITS) return;
					emit(pending.subarray(0, prefix.length));
					pending = pending.subarray(prefix.length);
					continue;
				}
				const statusLength = end - prefix.length;
				const text = pending.subarray(prefix.length, end).toString("latin1");
				const parsed =
					statusLength > 0 && statusLength <= MAX_COMPLETION_STATUS_DIGITS && /^\d+$/u.test(text)
						? Number.parseInt(text, 10)
						: Number.NaN;
				if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 255) {
					const tail = pending.subarray(end + 1);
					pending = Buffer.alloc(0);
					completedStatus = parsed;
					emit(tail);
					return;
				}
				emit(pending.subarray(0, prefix.length));
				pending = pending.subarray(prefix.length);
			}
		},
		flush() {
			if (pending.length === 0) return;
			const rest = pending;
			pending = Buffer.alloc(0);
			onData(rest);
		},
		isCompleted: (exitCode) => completedStatus !== undefined && exitCode !== null && completedStatus === exitCode,
	};
}

const EXPORT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Names the shell manages itself (or isolates protocol execution with) and never cross-lane syncs. */
const VOLATILE_EXPORT_NAMES: ReadonlySet<string> = new Set(["_", "PWD", "OLDPWD", "SHLVL", "POSIXLY_CORRECT"]);
const EXPORT_VALUE_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function escapeSingleQuotesPosix(value: string): string {
	return value.replace(/'/g, "'\\''");
}

/**
 * Pure-Bash subshell capturing exported scalars as length-framed `<name>=<bytes>:<value>;`
 * records (`-1` for unset-valued exports). Captures `LC_ALL`/`IFS` into positional parameters,
 * clears scratch variable attributes, and exits non-zero if any required isolation/clear fails.
 */
const BASH_ENTER_POSIX_COND = `[[ -o posix ]] || { [[ -z "\${POSIXLY_CORRECT+x}" && -z "\${POSIXLY_CORRECT@a}" ]] && POSIXLY_CORRECT=1 && [[ -o posix ]]; }`;

const BASH_NEUTRALIZE_PATH =
	"if [[ -R PATH ]]; then 'unset' -n -- PATH 2>/dev/null || [[ 0 -eq 0 ]]; fi; if ( PATH=/dev/null ) 2>/dev/null; then PATH=/dev/null; fi";

const BASH_CLEAR_BUILTIN_FUNC =
	"'unset' -f -- builtin || 'exit' 1; 'unset' -f -- command_not_found_handle 2>/dev/null || [[ 0 -eq 0 ]]";

const BASH_SNAPSHOT_SKIP_PATTERN =
	"''|[0-9]*|*[!A-Za-z0-9_]*|_|PWD|OLDPWD|SHLVL|POSIXLY_CORRECT|LC_ALL|IFS|PATH|__pi_*|__PI_*";

function buildBashEnsureCLocale(argOffset: number): string {
	const restore = `'set' -- "\${@:1:${argOffset}}"`;
	const withSlot = (expr: string) => `'set' -- "\${@:1:${argOffset}}" ${expr}`;
	const slot = String(argOffset + 1);
	return `if 'builtin' declare -p -- LC_ALL >/dev/null 2>&1; then ${withSlot(`"$('builtin' declare -p -- LC_ALL 2>/dev/null)"`)} && ${withSlot(`"\${${slot}#declare }"`)} && case "\${${slot}%% *}" in *r*) [[ ! -R LC_ALL && "\${LC_ALL@a}" != *[aA]* ]] && 'builtin' test 1 = 1 >/dev/null 2>&1 && { 'builtin' test "$LC_ALL" = C || 'builtin' test "$LC_ALL" = POSIX; };; *n*) 'unset' -n -- LC_ALL && 'unset' -v -- LC_ALL && LC_ALL=C;; *) 'unset' -v -- LC_ALL && LC_ALL=C;; esac && ${restore}; else LC_ALL=C; fi`;
}

function buildBashSubshellVarReset(argOffset: number, names: readonly string[]): string {
	const setSaved = argOffset > 0 ? `'set' -- "\${@:1:${argOffset}}"` : "'set' --";
	const withNext = (expr: string) => (argOffset > 0 ? `'set' -- "\${@:1:${argOffset}}" ${expr}` : `'set' -- ${expr}`);
	const nextSlot = String(argOffset + 1);
	const cleanOne = (expr: string) =>
		`if 'builtin' declare -p -- ${expr} >/dev/null 2>&1; then ${withNext(`"$('builtin' declare -p -- ${expr} 2>/dev/null)"`)} || 'exit' 1; ${withNext(`"\${${nextSlot}#declare }"`)} || 'exit' 1; case "\${${nextSlot}%% *}" in *n*) 'unset' -n -- ${expr} || 'exit' 1;; esac; 'unset' -v -- ${expr} || 'exit' 1; ${setSaved}; fi`;
	return `${cleanOne("__pi_u")}; for __pi_u in ${names.join(" ")}; do ${cleanOne('"$__pi_u"')}; done`;
}

function buildBashSnapshotCollector(emit: (fmtExpr: string, ...args: string[]) => string): string {
	const emitSaved = (name: string, presentSlot: number, valueSlot: number, attrSlot: number) =>
		`[[ "$${attrSlot}" == *x* ]] && { if [[ -n "$${presentSlot}" ]]; then ${emit(`'${name}=%s:%s;'`, `"\${#${valueSlot}}"`, `"$${valueSlot}"`)}; else ${emit(`'${name}=-1:;'`)}; fi; }`;
	return [
		`'set' +a -f`,
		`IFS=$'\\n'`,
		`for __pi_k in $('builtin' compgen -e); do case "$__pi_k" in ${BASH_SNAPSHOT_SKIP_PATTERN}) continue;; esac; __pi_v=\${!__pi_k}; ${emit("'%s=%s:%s;'", '"$__pi_k"', `"\${#__pi_v}"`, '"$__pi_v"')}; done`,
		`__pi_seen=' '`,
		`for __pi_l in $('builtin' export -p); do case "$__pi_l" in 'export '[A-Za-z_]*);; *) continue;; esac; __pi_k=\${__pi_l#'export '}; case "$__pi_k" in ${BASH_SNAPSHOT_SKIP_PATTERN}) continue;; esac; [[ -n "\${!__pi_k+x}" ]] && continue; __pi_d=$('builtin' declare -p -- "$__pi_k" 2>/dev/null); case "$__pi_d" in *=*);; 'declare -'*x*' '"$__pi_k") [[ "$__pi_seen" != *" $__pi_k "* ]] && { __pi_seen+="$__pi_k "; ${emit("'%s=-1:;'", '"$__pi_k"')}; };; esac; done`,
		emitSaved("LC_ALL", 1, 2, 3),
		emitSaved("IFS", 4, 5, 6),
		emitSaved("PATH", 7, 8, 9),
	].join("; ");
}

function emitBashSnapshotToVar(fmtExpr: string, ...args: string[]): string {
	return `'builtin' printf -v __pi_entry ${fmtExpr} ${args.join(" ")} && __pi_snap+="$__pi_entry"`;
}

function emitBashSnapshotToStdout(fmtExpr: string, ...args: string[]): string {
	return args.length > 0 ? `'builtin' printf ${fmtExpr} ${args.join(" ")}` : `'builtin' printf ${fmtExpr}`;
}

function buildBashVarProbeSubshell(name: string): string {
	if (name === "PATH") {
		return `( ${BASH_CLEAR_BUILTIN_FUNC.replace(/\|\| 'exit' 1/gu, "|| 'exit' 2")}; if [[ -R PATH ]]; then ('unset' -n -- PATH) 2>/dev/null && 'exit' 11 || 'exit' 2; fi; if ( PATH=/dev/null ) 2>/dev/null; then 'exit' 10; fi; 'exit' 2 ) 2>/dev/null`;
	}
	return `( ${BASH_CLEAR_BUILTIN_FUNC.replace(/\|\| 'exit' 1/gu, "|| 'exit' 2")}; ${BASH_NEUTRALIZE_PATH}; 'builtin' declare -p >/dev/null 2>&1 || 'exit' 2; ${buildBashSubshellVarReset(0, ["__pi_d"]).replace(/\|\| 'exit' 1/gu, "|| 'exit' 2")}; if 'builtin' declare -p -- ${name} >/dev/null 2>&1; then __pi_d=$('builtin' declare -p -- ${name} 2>/dev/null) || 'exit' 2; __pi_d=\${__pi_d#declare }; case "\${__pi_d%% *}" in *r*) 'exit' 2;; *n*) 'exit' 11;; *) 'exit' 10;; esac; fi; 'exit' 12 ) 2>/dev/null`;
}

/**
 * Pure-Bash subshell capturing exported scalars as length-framed `<name>=<bytes>:<value>;`
 * records (`-1` for unset-valued exports) via trusted builtin dispatch and verified C locale.
 */
export const BASH_EXPORT_SNAPSHOT_EXPR = `$(if ${BASH_ENTER_POSIX_COND}; then 'set' -- "\${LC_ALL+1}" "\${LC_ALL-}" "\${LC_ALL@a}" "\${IFS+1}" "\${IFS-}" "\${IFS@a}" "\${PATH+1}" "\${PATH-}" "\${PATH@a}"; ${BASH_CLEAR_BUILTIN_FUNC}; ${BASH_NEUTRALIZE_PATH}; 'builtin' printf '' >/dev/null 2>&1 && 'builtin' declare -p >/dev/null 2>&1 && 'builtin' compgen -b >/dev/null 2>&1 && 'builtin' export -p >/dev/null 2>&1 && 'builtin' shopt -u nocasematch >/dev/null 2>&1 || 'exit' 1; ${buildBashEnsureCLocale(9)} || 'exit' 1; 'set' -- "\${@:1:9}"; ${buildBashSubshellVarReset(9, ["IFS", "__pi_k", "__pi_l", "__pi_v", "__pi_d", "__pi_seen"])}; ${buildBashSnapshotCollector(emitBashSnapshotToStdout)}; [[ 0 -eq 0 ]]; else [[ 0 -eq 1 ]]; fi)`;

/**
 * Emit readonly harness functions installed once at Bash session startup (`__pi_wait_jobs`,
 * `__pi_pre_snap`, `__pi_finish`) paired with `'readonly' -f` locks so startup can chain every
 * definition and lock with `&&`.
 */
export function buildBashBootstrapHelpers(): string[] {
	const preSnapBody = `(if ${BASH_ENTER_POSIX_COND}; then 'set' -- "\${LC_ALL+1}" "\${LC_ALL-}" "\${LC_ALL@a}" "\${IFS+1}" "\${IFS-}" "\${IFS@a}" "\${PATH+1}" "\${PATH-}" "\${PATH@a}" "$1"; ${BASH_CLEAR_BUILTIN_FUNC}; ${BASH_NEUTRALIZE_PATH}; 'builtin' printf '' >/dev/null 2>&1 && 'builtin' declare -p >/dev/null 2>&1 && 'builtin' compgen -b >/dev/null 2>&1 && 'builtin' export -p >/dev/null 2>&1 && 'builtin' shopt -u nocasematch >/dev/null 2>&1 || 'exit' 1; ${buildBashEnsureCLocale(10)} || 'exit' 1; 'set' -- "\${@:1:10}"; ${buildBashSubshellVarReset(10, ["IFS", "__pi_k", "__pi_l", "__pi_v", "__pi_d", "__pi_seen", "__pi_snap", "__pi_entry"])}; __pi_snap=; ${buildBashSnapshotCollector(emitBashSnapshotToVar)}; 'builtin' printf '\\n\\036%s:pre:%s:%s\\036' "\${10}" "\${#__pi_snap}" "$__pi_snap"; fi) 2>/dev/null || [[ 0 -eq 0 ]]`;
	const capturePart = ` 'set' -- "\${@:1:15}" "$({ 'set' -- "\${@:1:9}"; 'builtin' compgen -b >/dev/null 2>&1 && 'builtin' export -p >/dev/null 2>&1 && 'builtin' shopt -u nocasematch >/dev/null 2>&1 || 'exit' 1; ${buildBashSubshellVarReset(9, ["IFS", "__pi_k", "__pi_l", "__pi_v", "__pi_d", "__pi_seen", "__pi_snap", "__pi_entry"])}; __pi_snap=; ${buildBashSnapshotCollector(emitBashSnapshotToVar)}; 'builtin' printf '1%s' "$__pi_snap"; } 2>/dev/null)"; case "\${16-}" in 1*) 'set' -- "\${@:1:15}" "\${16#1}"; 'set' -- "\${@:1:15}" "\${#16}" "\${16}";; *) 'set' -- "\${@:1:15}" -1 '';; esac;`;
	const finishWriter = `(if ${BASH_ENTER_POSIX_COND}; then 'set' -- "\${LC_ALL+1}" "\${LC_ALL-}" "\${LC_ALL@a}" "\${IFS+1}" "\${IFS-}" "\${IFS@a}" "\${PATH+1}" "\${PATH-}" "\${PATH@a}" "$1" "$PWD" "$2" "$3"; ${BASH_CLEAR_BUILTIN_FUNC}; ${BASH_NEUTRALIZE_PATH}; 'builtin' printf '' >/dev/null 2>&1 && 'builtin' declare -p >/dev/null 2>&1 || 'exit' 1; if ${buildBashEnsureCLocale(13)}; then 'set' -- "\${@:1:13}" -1 ''; if [[ "\${13}" == 1 ]]; then${capturePart} else 'set' -- "\${@:1:15}" -1 ''; fi; 'builtin' printf '\\n\\036%s:v2:%s:%s:%s:%s:%s:%s:%s\\036' "\${12}" "\${10}" "\${#11}" "\${11}" "\${14}" "\${15}" "\${16}" "\${17}"; else 'builtin' printf '\\n\\036%s:%s\\036' "\${12}" "\${10}"; fi; else [[ 0 -eq 1 ]]; fi) || { if ${BASH_ENTER_POSIX_COND}; then 'exit' "$1"; fi; 'builtin' exit "$1" 2>/dev/null; 'command' exit "$1" 2>/dev/null; 'exit' "$1"; }`;
	return [
		[
			"__pi_wait_jobs() {",
			`  if [[ ! -R IFS && "\${IFS@a}" != *r* ]]; then 'builtin' local IFS=$'\\n'; fi`,
			"  if [[ -o posix ]]; then 'set' -- $('builtin' jobs -pr); else 'builtin' set -- $('builtin' jobs -pr); fi",
			'  while [[ "$#" -gt 0 ]]; do',
			`    if [[ "$1" != "$__PI_OUTPUT_RELAY_PID" ]]; then 'builtin' wait "$1" 2>/dev/null || [[ 0 -eq 0 ]]; fi`,
			"    if [[ -o posix ]]; then 'shift'; else 'builtin' shift; fi",
			"  done",
			"}",
		].join("\n"),
		"'readonly' -f __pi_wait_jobs",
		["__pi_pre_snap() {", `  ${preSnapBody}`, "}"].join("\n"),
		"'readonly' -f __pi_pre_snap",
		[
			"__pi_finish() {",
			`  if [[ -o posix ]]; then 'set' +e +u; 'set' +o pipefail 2>/dev/null || [[ 0 -eq 0 ]]; else 'builtin' set +e +u 2>/dev/null || 'set' +e +u; 'builtin' set +o pipefail 2>/dev/null || [[ 0 -eq 0 ]]; fi`,
			"  '__pi_wait_jobs'",
			`  ${finishWriter}`,
			"}",
		].join("\n"),
		"'readonly' -f __pi_finish",
	];
}

/**
 * Gate `bodyLines` behind a fail-fast POSIX export-replay dry run and live replay without
 * leaving any temporary status variables in the calling shell.
 */
export function buildBashExportReplayGate(prelude: string, bodyLines: readonly string[]): string[] {
	return [
		"(",
		"if [[ -o posix ]]; then",
		"{",
		prelude,
		"}",
		`elif [[ -z "\${POSIXLY_CORRECT+x}" && -z "\${POSIXLY_CORRECT@a}" ]]; then`,
		"POSIXLY_CORRECT=1 && [[ -o posix ]] && {",
		prelude,
		"}",
		"else",
		"[[ 0 -eq 1 ]]",
		"fi",
		") && {",
		"if [[ -o posix ]]; then",
		"{",
		prelude,
		"}",
		"else",
		"if POSIXLY_CORRECT=1 && [[ -o posix ]] && {",
		prelude,
		"}; then",
		"'unset' -v -- POSIXLY_CORRECT",
		"else",
		"[[ -o posix ]] && 'unset' -v -- POSIXLY_CORRECT",
		"[[ 0 -eq 1 ]]",
		"fi",
		"fi",
		"} && {",
		...bodyLines,
		"}",
	];
}

/** Strictly parse `<name>=<bytes>:<value>;` bytes (`-1` when unset-valued). Returns null on any corruption. */
export function parseExportListing(listing: Buffer | string): Map<string, string | null> | null {
	const entries = new Map<string, string | null>();
	const buffer = Buffer.isBuffer(listing) ? listing : Buffer.from(listing, "utf8");
	let offset = 0;
	while (offset < buffer.length) {
		const eq = buffer.indexOf(0x3d, offset);
		const colon = eq === -1 ? -1 : buffer.indexOf(0x3a, eq + 1);
		if (eq === -1 || colon === -1) return null;
		const name = buffer.subarray(offset, eq).toString("latin1");
		const lenText = buffer.subarray(eq + 1, colon).toString("latin1");
		if (!EXPORT_NAME_RE.test(name)) return null;
		const valueStart = colon + 1;
		const isUnset = lenText === "-1";
		if (!isUnset && !/^\d+$/u.test(lenText)) return null;
		const byteLength = isUnset ? 0 : Number.parseInt(lenText, 10);
		const valueEnd = valueStart + byteLength;
		if (!Number.isSafeInteger(byteLength) || valueEnd >= buffer.length || buffer[valueEnd] !== 0x3b) return null;
		let value: string | null = null;
		if (!isUnset) {
			try {
				value = EXPORT_VALUE_DECODER.decode(buffer.subarray(valueStart, valueEnd));
			} catch {
				return null;
			}
		}
		if (!VOLATILE_EXPORT_NAMES.has(name)) entries.set(name, value);
		offset = valueEnd + 1;
	}
	return entries;
}

/**
 * Exported variables of one shell session, shared by all of its lanes.
 *
 * A lane reports structured export snapshots whenever it changed; the ledger merges the DELTA into
 * the session set without executing snapshot text and replays atomic, attribute-clearing
 * POSIX-builtin export/unset deltas at the receiving lane boundary.
 */
export class ShellExportLedger {
	private baseline: Map<string, string | null> | undefined;
	private entries = new Map<string, string | null>();
	private currentVersion = 0;

	get version(): number {
		return this.currentVersion;
	}

	names(): string[] {
		return [...this.entries.keys()];
	}

	/** Merge one lane's delta. Returns false without mutating ledger state if either snapshot is invalid. */
	record(previous: Buffer | string | undefined, listing: Buffer | string): boolean {
		const next = parseExportListing(listing);
		if (next === null) return false;
		const parsedPrevious = previous === undefined ? undefined : parseExportListing(previous);
		if (previous !== undefined && parsedPrevious === null) return false;
		if (this.baseline === undefined) {
			this.baseline = parsedPrevious ?? next;
			this.entries = new Map(this.baseline);
		}
		const before = parsedPrevious ?? this.baseline;
		let changed = false;
		for (const [name, value] of next) {
			if (before.get(name) === value || this.entries.get(name) === value) continue;
			this.entries.set(name, value);
			changed = true;
		}
		for (const name of before.keys()) {
			if (next.has(name) || !this.entries.has(name)) continue;
			this.entries.delete(name);
			changed = true;
		}
		if (changed) this.currentVersion += 1;
		return true;
	}

	/** Fail-fast POSIX-builtin delta bringing `laneListing` up to the session set, or null if corrupt. */
	preludeFor(laneListing: Buffer | string | undefined): string | null | undefined {
		const lane =
			laneListing === undefined
				? (this.baseline ?? new Map<string, string | null>())
				: parseExportListing(laneListing);
		if (lane === null) return null;
		const lines: string[] = [];
		const buildClear = (name: string) =>
			`{ ${buildBashVarProbeSubshell(name)}; case "$?" in 10) 'unset' -v -- ${name};; 11) 'unset' -n -- ${name} && 'unset' -v -- ${name};; 12) [[ 0 -eq 0 ]];; *) [[ 0 -eq 1 ]];; esac; }`;
		for (const [name, value] of this.entries) {
			if (lane.get(name) === value) continue;
			const clearAttr = buildClear(name);
			lines.push(
				value === null
					? `${clearAttr} && 'export' -- ${name}`
					: `${clearAttr} && 'export' -- ${name}='${escapeSingleQuotesPosix(value)}'`,
			);
		}
		for (const name of lane.keys()) {
			if (!this.entries.has(name)) {
				lines.push(buildClear(name));
			}
		}
		return lines.length === 0 ? undefined : lines.join(" &&\n");
	}
}
