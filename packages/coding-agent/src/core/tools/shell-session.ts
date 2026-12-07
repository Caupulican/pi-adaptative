/**
 * Persistent shell sessions for the bash tool.
 *
 * One long-lived shell process per agent (keyed registry) replaces process-per-command spawning.
 * On Windows every command previously paid a full PowerShell boot; a persistent session pays it
 * once. Shell state (current directory, environment variables) persists across an agent's
 * commands; each key gets an isolated session so concurrently running agents never share state.
 *
 * Protocol: commands stream to the session over stdin and are terminated by a per-command
 * sentinel carrying a random nonce, the exit code, and (bash) the shell's `$PWD` so failures can
 * report where the command actually ran. Bash wraps commands in an eval of a quoted
 * heredoc (arbitrary content stays data; syntax errors stay contained in eval); PowerShell runs a
 * ReadLine loop decoding base64 lines (no external binaries involved). On bash, command stderr is
 * merged into stdout at the shell so sentinel ordering is guaranteed on one pipe.
 *
 * PowerShell runs each command as a bare `Invoke-Expression`, NOT piped into `Out-Default`: piping
 * a native command's output into another pipeline stage forces PowerShell's NativeCommandProcessor
 * to capture that child's stdout/stderr into an internal pipe and read it to EOF before the
 * pipeline completes. A detached grandchild that inherited those handles (e.g. `start /b` holding
 * stdio open) then keeps that internal pipe's write end open, so the sentinel — written after the
 * pipeline "completes" — waits for the grandchild to die instead of the direct child. The bare
 * invocation lets a native command's stdout/stderr handles be inherited directly by the child
 * process; the direct child's own exit is what unblocks the sentinel line, exactly like the
 * per-command backend and like bash's ordered output relay above. The bounded consequence: a native
 * command's stderr no longer merges into the session's stdout pipe (there is no capturing pipeline
 * stage to merge it) — it arrives on the session's own stderr pipe instead. A nonce-bearing barrier
 * on that pipe joins it deterministically with the stdout completion frame before the command
 * resolves. PowerShell 5.1's habit of wrapping redirected stderr text in a `NativeCommandError`
 * record also disappears, which is an accuracy improvement (the raw stderr bytes are reported,
 * not a wrapped/duplicated rendering of them).
 *
 * Kill semantics: timeout/abort/silence kill the WHOLE session process tree (a hung foreground
 * command cannot be killed individually without job control) and the next exec respawns a fresh
 * session, losing accumulated shell state by design. A command that exits the shell itself
 * (`exit 3`) reports the shell's exit code and also respawns lazily afterwards.
 */

import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { type ChildProcess, type SpawnOptions, spawn } from "child_process";
import { createSilenceWatchdog } from "../../kernel/reliability/index.ts";
import {
	buildPowerShellEnvironmentPrelude,
	buildPowerShellWire,
	createPowerShellHostEnvironment,
	POWERSHELL_ARGS,
	POWERSHELL_BOOTSTRAP,
	POWERSHELL_ENV_ACK_LABEL,
	POWERSHELL_SESSION_READY_MARKER,
	POWERSHELL_SESSION_STDERR_READY_MARKER,
	POWERSHELL_STDERR_BARRIER_LABEL,
} from "../../utils/powershell-session-protocol.ts";
import {
	awaitOwnedProcessDescendants,
	claimOwnedProcessGroup,
	reapOwnedProcessGroup,
} from "../../utils/process-group-wait.ts";
import {
	buildBashBootstrapHelpers,
	buildBashExportReplayGate,
	escapeSingleQuotesPosix,
	getPowerShellCandidateConfigs,
	getShellConfig,
	getShellEnv,
	type PlatformShellToolName,
	POWERSHELL_STARTUP_PROBE_TIMEOUT_MS,
	parseExportListing,
	type ShellConfig,
	type ShellExportLedger,
} from "../../utils/shell.ts";
import { parseShellSentinel, SENTINEL_BYTE } from "../../utils/shell-sentinel-parser.ts";
import { claimCliPowerShellWarmStart } from "./early-powershell-session.ts";
import { PersistentProcessCoordinator } from "./persistent-process-coordinator.ts";

export {
	buildPowerShellWire,
	POWERSHELL_SESSION_READY_MARKER,
	POWERSHELL_SESSION_STDERR_READY_MARKER,
} from "../../utils/powershell-session-protocol.ts";
export { ShellExportLedger } from "../../utils/shell.ts";

const MAX_STARTUP_DIAGNOSTIC_BYTES = 16 * 1024;
const BASH_SESSION_RELAY_READY_PREFIX = Buffer.from("\x1ePI_BASH_RELAY:", "latin1");
const POWERSHELL_SESSION_READY_BYTES = Buffer.from(POWERSHELL_SESSION_READY_MARKER, "latin1");
const POWERSHELL_SESSION_STDERR_READY_BYTES = Buffer.from(POWERSHELL_SESSION_STDERR_READY_MARKER, "latin1");

export interface ShellSessionExecOptions {
	onData: (data: Buffer) => void;
	signal?: AbortSignal;
	/** Wall-clock bound in seconds; when set, a breach kills the session and throws `timeout:<s>`. */
	timeoutSeconds?: number;
	/** Output-silence bound in ms; when set, silence kills the session and throws `silence:<s>`. */
	silenceMs?: number;
	env?: NodeJS.ProcessEnv;
	/** Host-owned task pin: re-enter cwd for this invocation without discarding shell environment. */
	forceCwd?: boolean;
	/**
	 * Session-wide exported variables shared by every lane of one shell session. Before the command,
	 * the lane applies what other lanes exported since its last command; after it, the lane
	 * contributes what the command changed. Bash lanes only; a PowerShell session ignores it.
	 */
	exportLedger?: ShellExportLedger;
}

export interface ShellSessionExecutionResult {
	exitCode: number | null;
	/** Directory at admission, before the submitted command's own cd, captured under serialization. */
	initialCwd?: string;
	/** Shell-reported directory after the submitted command. */
	cwd?: string;
	/**
	 * The shell's `export -p` listing after the command, present only for a caller that passed an
	 * `exportLedger` and only when the listing changed on this lane.
	 */
	exports?: string;
	/** True when the underlying shell process terminated instead of emitting a command sentinel. */
	shellExited?: boolean;
	/** True when an end-of-command completion frame arrived after the command finished. */
	completionVerified?: boolean;
}

export interface PersistentShellSessionOptions {
	resolvePowerShellCandidates?: () => ShellConfig[];
	spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
	startupTimeoutMs?: number;
}

/**
 * Node hosts child stdio with Unix sockets. A nested Node process can finish before asynchronous
 * writes to that inherited socket reach the host. Bash process substitution supplies a real pipe;
 * one native cat then forwards the ordered byte stream to the host socket synchronously. The relay
 * is a session-owned child and is deliberately excluded from per-command job waits.
 *
 * All helpers and locks are chained with `&&` and verified via `'builtin' declare -F` before
 * printing the readiness sentinel, while `BASH_ENV`/`ENV` are withheld at spawn and restored here.
 */
function buildBashStartupBootstrap(env: NodeJS.ProcessEnv): string {
	const restoreStartupEnv = (["BASH_ENV", "ENV"] as const).flatMap((name) => {
		const value = env[name];
		return value === undefined ? [] : [`'export' -- ${name}='${escapeSingleQuotesPosix(value)}'`];
	});
	const coreSteps = [
		"'exec' {__PI_OUTPUT_RELAY_FD}> >(cat)",
		"'readonly' __PI_OUTPUT_RELAY_PID=$!",
		"'readonly' __PI_OUTPUT_RELAY_FD",
		"'unset' -f -- __pi_wait_jobs __pi_pre_snap __pi_finish",
		...buildBashBootstrapHelpers(),
		"( 'unset' -f -- builtin && 'builtin' declare -F __pi_wait_jobs >/dev/null && 'builtin' declare -F __pi_pre_snap >/dev/null && 'builtin' declare -F __pi_finish >/dev/null && ! ( 'unset' -f -- __pi_wait_jobs ) 2>/dev/null && ! ( 'unset' -f -- __pi_pre_snap ) 2>/dev/null && ! ( 'unset' -f -- __pi_finish ) 2>/dev/null )",
		...restoreStartupEnv,
		"( 'unset' -f -- builtin && 'builtin' printf '\\036PI_BASH_RELAY:%s\\036\\n' \"$__PI_OUTPUT_RELAY_PID\" >&2 )",
		`'exec' 1>&"$__PI_OUTPUT_RELAY_FD" 2>&1`,
	].join(" &&\n");
	const restoreShopts = [
		"for __pi_o in expand_aliases inherit_errexit shift_verbose interactive_comments sourcepath; do",
		'  if [[ "$__pi_boot_opts" == *":$__pi_o:"* ]]; then',
		`    'builtin' shopt -q "$__pi_o" || 'builtin' shopt -s "$__pi_o" || 'builtin' exit 1`,
		"  else",
		`    ! 'builtin' shopt -q "$__pi_o" || 'builtin' shopt -u "$__pi_o" || 'builtin' exit 1`,
		"  fi",
		"done",
	].join("\n");
	return [
		"if [[ -o posix ]]; then",
		coreSteps,
		"else",
		'__pi_boot_opts=":$BASHOPTS:" &&',
		"POSIXLY_CORRECT=1 && [[ -o posix ]] &&",
		`${coreSteps} &&`,
		"'unset' -f -- builtin &&",
		"'unset' -v -- POSIXLY_CORRECT &&",
		`${restoreShopts} &&`,
		"'builtin' unset -v -- __pi_boot_opts __pi_o",
		"fi || { 'builtin' exit 1 2>/dev/null; 'exit' 1; }",
		"",
	].join("\n");
}

function buildBashEvaluation(command: string, nonce: string, outputRedirect?: string): string[] {
	const redirect = outputRedirect === undefined ? "" : ` ${outputRedirect}`;
	return [`{ eval "$(cat <<'PI_EOF_${nonce}'`, command, `PI_EOF_${nonce}`, `)"; } < /dev/null${redirect} 2>&1`];
}

function buildBashOneShotJobWait(excludedPidVariable: string): string[] {
	return [
		`for __pi_job_pid in $(jobs -pr); do if [ "$__pi_job_pid" != "$${excludedPidVariable}" ]; then wait "$__pi_job_pid" || [[ 0 -eq 0 ]]; fi; done`,
	];
}

/**
 * Host one Bash command in a fresh process while preserving its status after the output relay drains.
 * Windows child stdio is not the Unix socket this relay repairs, and a detached descendant can inherit
 * the relay pipe handle there without remaining in Bash's job table. Waiting for EOF would then keep
 * the shell alive until that unrelated descendant exits, defeating the Windows exit/stdio grace owner.
 */
export function buildBashOneShotWire(command: string, completionToken?: string): string {
	if (process.platform === "win32") return command;
	const nonce = randomBytes(8).toString("hex");
	return [
		"exec {__pi_output_fd}> >(cat)",
		"__pi_output_relay=$!",
		...buildBashEvaluation(command, nonce, '>&"$__pi_output_fd"'),
		"__pi_status=$?",
		RESET_SHELL_OPTIONS,
		...buildBashOneShotJobWait("__pi_output_relay"),
		"exec {__pi_output_fd}>&-",
		'wait "$__pi_output_relay" || [[ 0 -eq 0 ]]',
		...(completionToken ? [`printf '\\n\\036%s:%s\\036' '${completionToken}' "$__pi_status" >&2`] : []),
		'exit "$__pi_status"',
		"",
	].join("\n");
}

const RESET_SHELL_OPTIONS = "set +e +u; set +o pipefail 2>/dev/null || [[ 0 -eq 0 ]]";

/**
 * The whole command is heredoc-quoted data: eval keeps syntax errors contained (a raw syntax
 * error on the session's stdin would abort the shell), and the random delimiter makes content
 * collisions with agent output practically impossible. `< /dev/null` gives commands the same
 * EOF-stdin the per-command backend's `stdio: ["ignore", ...]` provided.
 */
export function buildBashWire(
	command: string,
	nonce: string,
	cdTo: string | null,
	exportPrelude?: string | null,
	options?: { captureExports?: boolean; emitPreSnapshot?: boolean },
): string {
	const captureExports = options?.captureExports ?? false;
	const emitPreSnapshot = options?.emitPreSnapshot ?? false;
	const body = cdTo ? `command cd -- '${escapeSingleQuotesPosix(cdTo)}' && {\n${command}\n}` : command;
	// Pathname redirection on Linux creates independent file status flags so a prior child's
	// O_NONBLOCK cannot leak across evaluations, without holding any FD scratch variable.
	const outputRedirect = process.platform === "linux" ? '>"/proc/self/fd/$__PI_OUTPUT_RELAY_FD"' : undefined;
	const evalLines = buildBashEvaluation(body, nonce, outputRedirect);
	const preSnapshotLines = emitPreSnapshot ? [`'__pi_pre_snap' '${nonce}'`] : [];
	const evalWithPreSnapshot = [...preSnapshotLines, ...evalLines];
	const runLines = exportPrelude ? buildBashExportReplayGate(exportPrelude, evalWithPreSnapshot) : evalWithPreSnapshot;
	return [...runLines, `'__pi_finish' "$?" '${nonce}' '${captureExports ? "1" : "0"}'`, ""].join("\n");
}

function shallowEnvEquals(a: NodeJS.ProcessEnv, b: NodeJS.ProcessEnv): boolean {
	const aKeys = Object.keys(a);
	const bKeys = Object.keys(b);
	if (aKeys.length !== bKeys.length) return false;
	for (const key of aKeys) {
		if (a[key] !== b[key]) return false;
	}
	return true;
}

function assertNoNulInEnv(env: NodeJS.ProcessEnv): void {
	for (const [name, value] of Object.entries(env)) {
		if (name.includes("\0") || value?.includes("\0")) {
			throw new Error("Shell environment cannot contain NUL bytes.");
		}
	}
}

interface ActiveExec {
	onStdout(data: Buffer): void;
	onStderr(data: Buffer): void;
	onChildClose(code: number | null): void;
	fail(error: Error): void;
}

export class PersistentShellSession {
	private readonly key: string;
	private readonly kind: PlatformShellToolName;
	private readonly resolvePowerShellCandidates: () => ShellConfig[];
	private readonly spawnProcess: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
	private readonly startupTimeoutMs: number;
	private readonly coordinator = new PersistentProcessCoordinator();
	private childEnv: NodeJS.ProcessEnv | null = null;
	private lastRequestedCwd: string | null = null;
	private lastReportedCwd: string | undefined;
	/** This lane's last reported `export -p` listing; what its next delta is measured against. */
	private lastReportedExports: Buffer | undefined;
	/** Ledger version this lane last applied or contributed; behind the ledger means a prelude is due. */
	private appliedExportVersion = 0;
	private activeExec: ActiveExec | null = null;
	private rejectStartup: ((error: Error) => void) | null = null;
	private bashInfrastructurePids = new Set<number>();
	private disposed = false;

	constructor(key: string, kind: PlatformShellToolName, options: PersistentShellSessionOptions = {}) {
		this.key = key;
		this.kind = kind;
		this.resolvePowerShellCandidates = options.resolvePowerShellCandidates ?? getPowerShellCandidateConfigs;
		this.spawnProcess = options.spawn ?? spawn;
		this.startupTimeoutMs = options.startupTimeoutMs ?? POWERSHELL_STARTUP_PROBE_TIMEOUT_MS;
	}

	get sessionKind(): PlatformShellToolName {
		return this.kind;
	}

	/** Serialized: one command at a time per session, later calls queue behind earlier ones. */
	exec(command: string, cwd: string, options: ShellSessionExecOptions): Promise<ShellSessionExecutionResult> {
		return this.coordinator.runSerialized(() => this.execNow(command, cwd, options));
	}

	/** Start and validate the long-lived shell before the first user command. Idempotent per session. */
	prewarm(cwd: string, env: NodeJS.ProcessEnv = getShellEnv()): Promise<void> {
		return this.coordinator.runSerialized(async () => {
			if (this.disposed) throw new Error(`Shell session "${this.key}" is disposed`);
			if (cwd.includes("\0")) throw new Error("Shell command cannot contain NUL bytes.");
			const resolvedEnv = this.kind === "powershell" ? createPowerShellHostEnvironment(env) : env;
			assertNoNulInEnv(resolvedEnv);
			if (
				this.kind !== "powershell" &&
				this.coordinator.child &&
				this.childEnv &&
				!shallowEnvEquals(this.childEnv, resolvedEnv)
			) {
				this.killChild();
			}
			if (!this.coordinator.child) await this.spawnChild(cwd, resolvedEnv);
			if (
				this.kind === "powershell" &&
				this.childEnv &&
				(!shallowEnvEquals(this.childEnv, resolvedEnv) || this.lastRequestedCwd !== cwd)
			) {
				const result = await this.execNow("", cwd, { onData: () => {}, env: resolvedEnv });
				if (result.exitCode !== 0) {
					this.killChild();
					throw new Error(`PowerShell session reconciliation failed with exit code ${result.exitCode ?? "null"}`);
				}
			}
			this.coordinator.setLoopRef(false);
		});
	}

	get terminalPromise(): Promise<void> {
		return this.coordinator.terminalPromise;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.rejectStartup?.(new Error(`Shell session "${this.key}" is disposed`));
		this.activeExec?.fail(new Error(`Shell session "${this.key}" is disposed`));
		this.coordinator.dispose();
		this.resetChildState();
	}

	private async execNow(
		command: string,
		cwd: string,
		{ onData, signal, timeoutSeconds, silenceMs, env, forceCwd, exportLedger }: ShellSessionExecOptions,
	): Promise<ShellSessionExecutionResult> {
		if (this.disposed) throw new Error(`Shell session "${this.key}" is disposed`);
		if (signal?.aborted) throw new Error("aborted");
		if (command.includes("\0") || cwd.includes("\0")) throw new Error("Shell command cannot contain NUL bytes.");

		const requestedEnv = env ?? getShellEnv();
		const resolvedEnv = this.kind === "powershell" ? createPowerShellHostEnvironment(requestedEnv) : requestedEnv;
		assertNoNulInEnv(resolvedEnv);
		// The environment is spawn-time shell config: an env that differs from the running
		// session's (e.g. a spawn hook rewriting it per command) requires a fresh shell.
		if (
			this.kind !== "powershell" &&
			this.coordinator.child &&
			this.childEnv &&
			!shallowEnvEquals(this.childEnv, resolvedEnv)
		) {
			this.killChild();
		}

		// Unpinned calls retain shell-local cd. A task pin restores its directory under the same
		// serialization as command execution, without resetting the process or its environment.
		let cdTo: string | null = null;
		if (!this.coordinator.child) await this.spawnChild(cwd, resolvedEnv);
		if (forceCwd || this.lastRequestedCwd !== cwd) cdTo = cwd;
		const previousReportedCwd = this.lastReportedCwd;
		const initialCwd = cdTo ?? this.lastReportedCwd;

		const nonce = randomBytes(8).toString("hex");
		let environmentPrelude: string | null = null;
		let nextChildEnv: NodeJS.ProcessEnv | undefined;
		if (this.kind === "powershell" && this.childEnv && !shallowEnvEquals(this.childEnv, resolvedEnv)) {
			environmentPrelude = buildPowerShellEnvironmentPrelude(this.childEnv, resolvedEnv, nonce);
			nextChildEnv = { ...resolvedEnv };
		}
		// Bring this lane up to what the session's other lanes exported since its last command.
		let exportPrelude: string | null = null;
		let capturedExportVersion = this.appliedExportVersion;
		if (this.kind !== "powershell" && exportLedger) {
			capturedExportVersion = exportLedger.version;
			if (capturedExportVersion !== this.appliedExportVersion) {
				const rawPrelude = exportLedger.preludeFor(this.lastReportedExports);
				exportPrelude = (rawPrelude === null ? exportLedger.preludeFor(undefined) : rawPrelude) ?? null;
			}
		}
		if (environmentPrelude?.includes("\0") || exportPrelude?.includes("\0") || command.includes("\0")) {
			throw new Error("Shell command cannot contain NUL bytes.");
		}

		const child = this.coordinator.child;
		if (!child?.stdin || !child.stdout || !child.stderr) {
			this.killChild();
			throw new Error(`Failed to start ${this.kind} session`);
		}

		const captureExports = this.kind !== "powershell" && exportLedger !== undefined;
		const emitPreSnapshot = captureExports && (this.lastReportedExports === undefined || exportPrelude !== null);
		const wire =
			this.kind === "powershell"
				? buildPowerShellWire(command, nonce, cdTo, environmentPrelude)
				: buildBashWire(command, nonce, cdTo, exportPrelude, { captureExports, emitPreSnapshot });
		const sentinelPrefix = Buffer.from(`\n\x1e${nonce}:`, "latin1");
		const envAckMarker = environmentPrelude
			? Buffer.from(`\x1e${nonce}:${POWERSHELL_ENV_ACK_LABEL}\x1e\n`, "latin1")
			: undefined;
		const stderrBarrier = Buffer.from(`\x1e${nonce}:${POWERSHELL_STDERR_BARRIER_LABEL}\x1e\n`, "latin1");

		this.coordinator.setLoopRef(true);
		try {
			return await new Promise<ShellSessionExecutionResult>((resolve, reject) => {
				let settled = false;
				let stdoutPending: Buffer = Buffer.alloc(0);
				let stderrPending: Buffer = Buffer.alloc(0);
				let commandExitCode: number | null | undefined;
				let commandCwd: string | undefined;
				let commandExports: Buffer | undefined;
				let commandExportsBefore: Buffer | undefined;
				let preSnapshotSeen = false;
				let envAckSeen = environmentPrelude === null;
				let stderrBarrierSeen = this.kind !== "powershell";
				let timeoutTimer: NodeJS.Timeout | undefined;
				const trackAbort = new AbortController();

				const silenceWatchdog =
					silenceMs !== undefined && silenceMs > 0
						? createSilenceWatchdog({
								silenceMs,
								onSilence: () => {
									this.killChild();
									settle(() => reject(new Error(`silence:${silenceMs / 1000}`)));
								},
							})
						: undefined;

				const settle = (finish: () => void) => {
					if (settled) return;
					settled = true;
					trackAbort.abort();
					if (timeoutTimer) clearTimeout(timeoutTimer);
					silenceWatchdog?.disarm();
					if (signal) signal.removeEventListener("abort", onAbort);
					this.activeExec = null;
					finish();
				};

				const onAbort = () => {
					this.killChild();
					settle(() => reject(new Error("aborted")));
				};

				const emitStdoutPending = (upTo: number) => {
					if (upTo <= 0) return;
					onData(stdoutPending.subarray(0, upTo));
					stdoutPending = stdoutPending.subarray(upTo);
				};
				const emitStderrPending = (upTo: number) => {
					if (upTo <= 0) return;
					onData(stderrPending.subarray(0, upTo));
					stderrPending = stderrPending.subarray(upTo);
				};
				let tracking = false;
				const resolveWhenComplete = () => {
					const exitCode = commandExitCode;
					if (exitCode === undefined || !stderrBarrierSeen || tracking || settled) return;
					tracking = true;
					void finishTracked(exitCode);
				};
				const finishTracked = async (exitCode: number | null) => {
					try {
						if (this.kind !== "powershell") {
							await awaitOwnedProcessDescendants(child.pid, cwd, trackAbort.signal, this.bashInfrastructurePids);
						}
					} catch (error) {
						if (!settled) settle(() => reject(error instanceof Error ? error : new Error(String(error))));
						return;
					}
					if (settled) return;
					const sameCwd = (a: string, b: string) =>
						this.kind === "powershell" ? a.toLowerCase() === b.toLowerCase() : a === b;
					this.lastReportedCwd = commandCwd;
					if (!cdTo || exitCode === 0) this.lastRequestedCwd = cwd;
					else if (commandCwd === undefined) this.lastRequestedCwd = null;
					else if (
						sameCwd(commandCwd, cwd) ||
						(previousReportedCwd !== undefined && !sameCwd(commandCwd, previousReportedCwd))
					)
						this.lastRequestedCwd = cwd;
					else if (previousReportedCwd === undefined) this.lastRequestedCwd = commandCwd;
					if (nextChildEnv && envAckSeen) this.childEnv = nextChildEnv;
					const envSetupFailed = environmentPrelude !== null && !envAckSeen && exitCode !== 0;
					let exportsChanged = false;
					if (this.kind !== "powershell" && exportLedger) {
						const siblingUpdated = exportLedger.version !== capturedExportVersion;
						const preFrameSatisfied = !emitPreSnapshot || (preSnapshotSeen && commandExportsBefore !== undefined);
						const previousBefore = this.lastReportedExports;
						const beforeValid =
							commandExportsBefore === undefined || parseExportListing(commandExportsBefore) !== null;
						const afterValid = commandExports === undefined || parseExportListing(commandExports) !== null;
						if (preFrameSatisfied && beforeValid && afterValid) {
							const baseline = commandExportsBefore ?? previousBefore;
							exportsChanged =
								commandExports !== undefined && (baseline === undefined || !commandExports.equals(baseline));
							const preludeVerified =
								exportPrelude === null ||
								(commandExportsBefore !== undefined &&
									exportLedger.preludeFor(commandExportsBefore) === undefined);
							if (commandExportsBefore !== undefined) this.lastReportedExports = commandExportsBefore;
							let recorded = true;
							if (commandExports !== undefined || commandExportsBefore !== undefined) {
								recorded = exportLedger.record(
									this.lastReportedExports,
									commandExports ?? (commandExportsBefore as Buffer),
								);
								if (recorded && commandExports !== undefined) this.lastReportedExports = commandExports;
							}
							if (recorded && preludeVerified) {
								this.appliedExportVersion = siblingUpdated ? capturedExportVersion : exportLedger.version;
							}
						}
					}
					settle(() =>
						resolve({
							exitCode,
							initialCwd,
							cwd: commandCwd,
							...(exitCode !== null ? { completionVerified: true } : {}),
							...(exportLedger && exportsChanged && commandExports !== undefined
								? { exports: commandExports.toString("utf8") }
								: {}),
						}),
					);
					if (envSetupFailed) this.killChild();
				};
				// Retain only a tail that could still be a sentinel in progress: a sentinel starts
				// with "\n" + 0x1e + nonce, so anything whose suffix is inconsistent with that
				// prefix streams through immediately. Once the random prefix matches, retain the
				// complete length-framed cwd rather than imposing a false filesystem path bound.
				const sentinelHoldback = (): number => {
					for (let index = 0; index < stdoutPending.length; index++) {
						if (stdoutPending[index] !== 0x0a) continue;
						if (index + 1 < stdoutPending.length && stdoutPending[index + 1] !== SENTINEL_BYTE) continue;
						const length = Math.min(stdoutPending.length - index, sentinelPrefix.length);
						if (stdoutPending.compare(sentinelPrefix, 0, length, index, index + length) === 0) {
							return stdoutPending.length - index;
						}
					}
					return 0;
				};

				this.activeExec = {
					onStdout: (data) => {
						silenceWatchdog?.touch();
						if (commandExitCode !== undefined) {
							onData(data);
							return;
						}
						stdoutPending = stdoutPending.length === 0 ? data : Buffer.concat([stdoutPending, data]);
						while (commandExitCode === undefined) {
							const prefixIndex = stdoutPending.indexOf(sentinelPrefix);
							if (prefixIndex === -1) break;
							const parsed = parseShellSentinel(
								stdoutPending,
								prefixIndex + sentinelPrefix.length,
								this.kind === "powershell",
								sentinelPrefix,
							);
							if (!parsed) break;
							emitStdoutPending(prefixIndex);
							stdoutPending = stdoutPending.subarray(parsed.closeIndex - prefixIndex + 1);
							if (parsed.isPre || parsed.resyncOnly) {
								if (parsed.isPre && emitPreSnapshot && !preSnapshotSeen) {
									preSnapshotSeen = true;
									if (parsed.exportsBefore !== undefined) commandExportsBefore = parsed.exportsBefore;
								}
								continue;
							}
							emitStdoutPending(stdoutPending.length);
							commandExitCode = parsed.exitCode;
							commandCwd = parsed.cwd;
							commandExports = parsed.exports;
							if (!emitPreSnapshot && !preSnapshotSeen && parsed.exportsBefore !== undefined) {
								commandExportsBefore = parsed.exportsBefore;
							}
							resolveWhenComplete();
							return;
						}
						// Stream promptly but retain any tail that could be a split sentinel.
						emitStdoutPending(stdoutPending.length - sentinelHoldback());
					},
					onStderr: (data) => {
						silenceWatchdog?.touch();
						if (this.kind !== "powershell" || stderrBarrierSeen) {
							onData(data);
							return;
						}
						stderrPending = stderrPending.length === 0 ? data : Buffer.concat([stderrPending, data]);
						if (envAckMarker && !envAckSeen) {
							const ackIndex = stderrPending.indexOf(envAckMarker);
							if (ackIndex !== -1) {
								emitStderrPending(ackIndex);
								stderrPending = stderrPending.subarray(envAckMarker.length);
								envAckSeen = true;
							}
						}
						const barrierIndex = stderrPending.indexOf(stderrBarrier);
						if (barrierIndex !== -1) {
							emitStderrPending(barrierIndex);
							stderrPending = stderrPending.subarray(stderrBarrier.length);
							emitStderrPending(stderrPending.length);
							stderrBarrierSeen = true;
							resolveWhenComplete();
							return;
						}
						// Preserve enough bytes to recognize an env-ack or barrier split across chunks.
						const holdback = Math.max(stderrBarrier.length, envAckMarker?.length ?? 0) - 1;
						emitStderrPending(stderrPending.length - holdback);
					},
					onChildClose: (code) => {
						// The command terminated the shell itself (e.g. `exit 3`) or the shell
						// crashed. Settlement follows the shell's exit, not stdio close: a grandchild
						// holding inherited pipes must not block it. The group still ends with the shell.
						emitStdoutPending(stdoutPending.length);
						emitStderrPending(stderrPending.length);
						if (settled) return;
						void (async () => {
							try {
								if (this.kind !== "powershell") await reapOwnedProcessGroup(child, cwd);
							} catch (error) {
								if (!settled) settle(() => reject(error instanceof Error ? error : new Error(String(error))));
								return;
							}
							if (settled) return;
							settle(() => resolve({ exitCode: code, initialCwd, shellExited: true }));
						})();
					},
					fail: (error) => {
						this.killChild();
						settle(() => reject(error));
					},
				};

				if (signal) {
					signal.addEventListener("abort", onAbort, { once: true });
					if (signal.aborted) {
						onAbort();
						return;
					}
				}
				if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
					timeoutTimer = setTimeout(() => {
						this.killChild();
						settle(() => reject(new Error(`timeout:${timeoutSeconds}`)));
					}, timeoutSeconds * 1000);
					timeoutTimer.unref();
				}

				child.stdin?.write(wire, (error) => {
					if (!error) return;
					this.killChild();
					settle(() => reject(new Error(`Failed to write to ${this.kind} session: ${error.message}`)));
				});
			});
		} finally {
			this.coordinator.setLoopRef(false);
		}
	}

	private async spawnChild(cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
		let spawnedCwd = cwd;
		let spawnedEnv = env;
		if (this.kind === "powershell") {
			({ cwd: spawnedCwd, env: spawnedEnv } = await this.spawnPowerShellChild(cwd, env));
		} else {
			const { shell } = getShellConfig(undefined, this.kind);
			const args = basename(shell).toLowerCase().includes("bash") ? ["--noprofile", "--norc"] : [];
			await this.spawnBashChild(shell, args, cwd, env);
		}
		this.childEnv = { ...spawnedEnv };
		this.lastRequestedCwd = spawnedCwd;
		this.lastReportedCwd = spawnedCwd;
		// A fresh process holds the spawn environment: the ledger's baseline, nothing applied yet.
		this.lastReportedExports = undefined;
		this.appliedExportVersion = 0;
	}

	private spawnBashChild(shell: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			let startupSettled = false;
			let startupStderr: Buffer = Buffer.alloc(0);
			let timeoutTimer: NodeJS.Timeout | undefined;
			let child: ChildProcess;

			const settleStartup = (finish: () => void): void => {
				if (startupSettled) return;
				startupSettled = true;
				if (timeoutTimer) clearTimeout(timeoutTimer);
				if (this.rejectStartup === rejectStartup) this.rejectStartup = null;
				child.stderr?.off("data", onStderr);
				child.off("error", onError);
				child.off("close", onClose);
				finish();
			};
			const diagnostic = (): string => {
				const text = startupStderr.toString("utf8").trim();
				return text ? `: ${text}` : "";
			};
			const rejectStartup = (error: Error): void => {
				this.coordinator.kill();
				this.resetChildState();
				settleStartup(() => reject(error));
			};
			const onStderr = (data: Buffer): void => {
				startupStderr =
					startupStderr.length === 0
						? data
						: Buffer.concat([startupStderr, data]).subarray(-MAX_STARTUP_DIAGNOSTIC_BYTES);
				const markerStart = startupStderr.indexOf(BASH_SESSION_RELAY_READY_PREFIX);
				if (markerStart === -1) return;
				const pidStart = markerStart + BASH_SESSION_RELAY_READY_PREFIX.length;
				const markerEnd = startupStderr.indexOf(0x1e, pidStart);
				if (markerEnd === -1) return;
				const relayPid = Number.parseInt(startupStderr.subarray(pidStart, markerEnd).toString("latin1"), 10);
				if (!Number.isInteger(relayPid) || relayPid <= 0) {
					rejectStartup(new Error(`Bash output relay reported an invalid pid${diagnostic()}`));
					return;
				}
				this.bashInfrastructurePids.clear();
				this.bashInfrastructurePids.add(relayPid);
				settleStartup(resolve);
			};
			const onError = (error: Error): void =>
				rejectStartup(new Error(`spawn failed: ${error.message}${diagnostic()}`));
			const onClose = (code: number | null): void =>
				rejectStartup(new Error(`exited with code ${code ?? "null"} before readiness${diagnostic()}`));

			const spawnEnv = { ...env };
			delete spawnEnv.BASH_ENV;
			delete spawnEnv.ENV;
			try {
				child = this.spawnOwnedShell(shell, args, cwd, spawnEnv);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				reject(new Error(`spawn failed: ${message}`));
				return;
			}

			this.attachReadyChild(child);
			this.rejectStartup = rejectStartup;
			child.stderr?.on("data", onStderr);
			child.once("error", onError);
			child.once("close", onClose);
			if (!child.stdin) {
				rejectStartup(new Error("Bash output relay has no stdin"));
				return;
			}
			timeoutTimer = setTimeout(() => {
				this.coordinator.kill();
				this.resetChildState();
				rejectStartup(
					new Error(`Bash output relay startup timed out after ${this.startupTimeoutMs}ms${diagnostic()}`),
				);
			}, this.startupTimeoutMs);
			timeoutTimer.unref();
			child.stdin.write(buildBashStartupBootstrap(env), (error) => {
				if (error) rejectStartup(new Error(`Bash output relay startup write failed: ${error.message}`));
			});
		});
	}

	private async spawnPowerShellChild(
		cwd: string,
		env: NodeJS.ProcessEnv,
	): Promise<{ cwd: string; env: NodeJS.ProcessEnv }> {
		const warmStart = await claimCliPowerShellWarmStart();
		if (warmStart) {
			try {
				this.attachReadyChild(warmStart.child);
			} finally {
				warmStart.releaseStartupListeners();
			}
			return { cwd: warmStart.cwd, env: warmStart.env };
		}
		const failures: string[] = [];
		for (const candidate of this.resolvePowerShellCandidates()) {
			try {
				await this.spawnPowerShellCandidate(candidate.shell, cwd, env);
				return { cwd, env };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				failures.push(`${candidate.shell}: ${message}`);
			}
		}
		const detail = failures.length > 0 ? ` Candidate failures: ${failures.join("; ")}` : "";
		throw new Error(`PowerShell 7 (pwsh) was not found. Install pwsh before using the Windows shell.${detail}`);
	}

	private spawnPowerShellCandidate(shell: string, cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			let startupSettled = false;
			let startupStdout: Buffer = Buffer.alloc(0);
			let startupStderr: Buffer = Buffer.alloc(0);
			let stdoutReady = false;
			let stderrReady = false;
			let timeoutTimer: NodeJS.Timeout | undefined;

			const settleStartup = (finish: () => void): void => {
				if (startupSettled) return;
				startupSettled = true;
				if (timeoutTimer) clearTimeout(timeoutTimer);
				if (this.rejectStartup === rejectStartup) this.rejectStartup = null;
				finish();
			};
			const startupDiagnostic = (): string => {
				const combined = Buffer.concat([startupStdout, startupStderr]).toString("utf8").trim();
				return combined ? `: ${combined}` : "";
			};
			const rejectStartup = (error: Error): void => {
				settleStartup(() => reject(error));
			};
			const resolveWhenReady = (): void => {
				if (!stdoutReady || !stderrReady) return;
				settleStartup(resolve);
			};

			let child: ChildProcess;
			try {
				child = this.spawnOwnedShell(shell, [...POWERSHELL_ARGS, POWERSHELL_BOOTSTRAP], cwd, env);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				rejectStartup(new Error(`spawn failed: ${message}`));
				return;
			}

			this.rejectStartup = rejectStartup;
			this.coordinator.attach(child, {
				onStdout: (data) => {
					if (startupSettled) {
						this.activeExec?.onStdout(data);
						return;
					}
					startupStdout =
						startupStdout.length === 0
							? data
							: Buffer.concat([startupStdout, data]).subarray(-MAX_STARTUP_DIAGNOSTIC_BYTES);
					stdoutReady ||= startupStdout.indexOf(POWERSHELL_SESSION_READY_BYTES) !== -1;
					resolveWhenReady();
				},
				onStderr: (data) => {
					if (startupSettled) {
						this.activeExec?.onStderr(data);
						return;
					}
					startupStderr =
						startupStderr.length === 0
							? data
							: Buffer.concat([startupStderr, data]).subarray(-MAX_STARTUP_DIAGNOSTIC_BYTES);
					stderrReady ||= startupStderr.indexOf(POWERSHELL_SESSION_STDERR_READY_BYTES) !== -1;
					resolveWhenReady();
				},
				onError: (error) => {
					this.resetChildState();
					if (!startupSettled) rejectStartup(new Error(`${error.message}${startupDiagnostic()}`));
					else this.activeExec?.fail(error);
				},
				onClose: (code) => {
					this.resetChildState();
					if (!startupSettled) {
						rejectStartup(new Error(`exited with code ${code ?? "null"} before readiness${startupDiagnostic()}`));
					} else {
						this.activeExec?.onChildClose(code);
					}
				},
			});
			timeoutTimer = setTimeout(() => {
				this.coordinator.kill();
				this.resetChildState();
				rejectStartup(new Error(`startup timed out after ${this.startupTimeoutMs}ms${startupDiagnostic()}`));
			}, this.startupTimeoutMs);
			timeoutTimer.unref();
		});
	}

	/** The shell leads the process group it creates; the group is claimed in the spawn's own turn. */
	private spawnOwnedShell(shell: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
		const child = this.spawnProcess(shell, args, {
			cwd,
			env,
			detached: process.platform !== "win32",
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		claimOwnedProcessGroup(child);
		return child;
	}

	private attachReadyChild(child: ChildProcess): void {
		this.coordinator.attach(child, {
			onStdout: (data) => this.activeExec?.onStdout(data),
			onStderr: (data) => this.activeExec?.onStderr(data),
			onError: (error) => {
				this.resetChildState();
				this.activeExec?.fail(error);
			},
			onClose: (code) => {
				this.resetChildState();
				this.activeExec?.onChildClose(code);
			},
		});
	}

	private resetChildState(): void {
		this.childEnv = null;
		this.lastRequestedCwd = null;
		this.lastReportedCwd = undefined;
		this.lastReportedExports = undefined;
		this.appliedExportVersion = 0;
		this.bashInfrastructurePids = new Set();
	}

	private killChild(): void {
		this.coordinator.kill();
		this.resetChildState();
	}
}

const shellSessions = new Map<string, PersistentShellSession>();
const retiredShellSessionTerminals = new Map<string, Promise<void>>();

function retainShellSessionTerminal(key: string, terminalPromise: Promise<void>): Promise<void> {
	const previous = retiredShellSessionTerminals.get(key);
	const combined = Promise.all([previous ?? Promise.resolve(), terminalPromise])
		.then(() => undefined)
		.finally(() => {
			if (retiredShellSessionTerminals.get(key) === combined) {
				retiredShellSessionTerminals.delete(key);
			}
		});
	retiredShellSessionTerminals.set(key, combined);
	return combined;
}

/** Get or lazily create the persistent session for a key. A kind change replaces the session. */
export function acquirePersistentShellSession(key: string, kind: PlatformShellToolName): PersistentShellSession {
	const existing = shellSessions.get(key);
	if (existing && existing.sessionKind === kind) return existing;
	if (existing) {
		existing.dispose();
		retainShellSessionTerminal(key, existing.terminalPromise);
	}
	const session = new PersistentShellSession(key, kind);
	shellSessions.set(key, session);
	return session;
}

/** Kill and forget a session (agent teardown). Safe to call for keys that never spawned. */
export function disposePersistentShellSession(key: string): Promise<void> {
	const session = shellSessions.get(key);
	if (!session) return retiredShellSessionTerminals.get(key) ?? Promise.resolve();
	shellSessions.delete(key);
	session.dispose();
	return retainShellSessionTerminal(key, session.terminalPromise);
}
