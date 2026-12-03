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
	createPowerShellHostEnvironment,
	POWERSHELL_ARGS,
	POWERSHELL_BOOTSTRAP,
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
	getPowerShellCandidateConfigs,
	getShellConfig,
	getShellEnv,
	type PlatformShellToolName,
	POWERSHELL_STARTUP_PROBE_TIMEOUT_MS,
	type ShellConfig,
} from "../../utils/shell.ts";
import { claimCliPowerShellWarmStart } from "./early-powershell-session.ts";
import { PersistentProcessCoordinator } from "./persistent-process-coordinator.ts";

export {
	POWERSHELL_SESSION_READY_MARKER,
	POWERSHELL_SESSION_STDERR_READY_MARKER,
} from "../../utils/powershell-session-protocol.ts";

const SENTINEL_BYTE = 0x1e;
const BASH_SENTINEL_PAYLOAD_PREFIX = Buffer.from("v1:", "latin1");
const BASH_SENTINEL_PAYLOAD_PREFIX_V2 = Buffer.from("v2:", "latin1");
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
}

const EXPORT_LISTING_LINE = /^declare -x ([A-Za-z_][A-Za-z0-9_]*)(?:=|$)/;
/** Names the shell manages itself; they change on their own and are never a session export. */
const VOLATILE_EXPORT_NAMES: ReadonlySet<string> = new Set(["_", "PWD", "OLDPWD", "SHLVL"]);

/** `export -p` output as name -> the exact `declare -x` line that recreates the variable. */
function parseExportListing(listing: string): Map<string, string> {
	const entries = new Map<string, string>();
	for (const line of listing.split("\n")) {
		const match = EXPORT_LISTING_LINE.exec(line);
		if (match && !VOLATILE_EXPORT_NAMES.has(match[1] as string)) entries.set(match[1] as string, line);
	}
	return entries;
}

/**
 * Exported variables of one shell session, shared by all of its lanes.
 *
 * A lane is one persistent bash process; the pool spreads one session's commands over several. The
 * session's environment is what the model reasons about: `export FOO=1` in one command and `$FOO`
 * two commands later must agree even when the pool ran them on different lanes. Each lane reports
 * its `export -p` listing in the command sentinel whenever it changed; the ledger merges the DELTA
 * the lane produced (what that command set, changed or unset) into the session set, so two lanes
 * finishing in any order each contribute their own changes and a stale snapshot can never erase
 * a sibling's export. Before its next command, a lane behind the ledger's version replays the
 * `declare -x` lines it lacks and an `unset -v` for every name the session no longer exports.
 */
export class ShellExportLedger {
	private baseline: Map<string, string> | undefined;
	private entries = new Map<string, string>();
	private currentVersion = 0;

	/** Bumps each time the session set changes; a lane compares it with the version it last applied. */
	get version(): number {
		return this.currentVersion;
	}

	/** Names the session currently exports, for diagnostics and tests. */
	names(): string[] {
		return [...this.entries.keys()];
	}

	/**
	 * Merge what one lane's command changed. `previous` is that lane's last reported listing
	 * (undefined for its first report, which is then measured against the session baseline: the
	 * first listing any lane ever reported, i.e. the environment every lane was spawned with).
	 */
	record(previous: string | undefined, listing: string): void {
		const next = parseExportListing(listing);
		if (this.baseline === undefined) {
			// The first report seeds the session: its `previous` is the spawn environment every lane
			// starts from (the shell reports it before its first command), and the listing after that
			// command is measured against it like any later delta.
			this.baseline = previous === undefined ? next : parseExportListing(previous);
			this.entries = new Map(this.baseline);
		}
		const before = previous === undefined ? this.baseline : parseExportListing(previous);
		let changed = false;
		for (const [name, line] of next) {
			if (before.get(name) === line) continue;
			if (this.entries.get(name) === line) continue;
			this.entries.set(name, line);
			changed = true;
		}
		for (const name of before.keys()) {
			if (next.has(name) || !this.entries.has(name)) continue;
			this.entries.delete(name);
			changed = true;
		}
		if (changed) this.currentVersion += 1;
	}

	/**
	 * The commands that bring a lane whose last reported listing is `laneListing` (undefined: a lane
	 * that has not reported yet, so it still holds the baseline) up to the session set. Undefined
	 * when the lane already matches.
	 */
	preludeFor(laneListing: string | undefined): string | undefined {
		const lane =
			laneListing === undefined ? (this.baseline ?? new Map<string, string>()) : parseExportListing(laneListing);
		const lines: string[] = [];
		for (const [name, line] of this.entries) {
			if (lane.get(name) !== line) lines.push(line);
		}
		for (const name of lane.keys()) {
			if (!this.entries.has(name)) lines.push(`unset -v ${name}`);
		}
		return lines.length === 0 ? undefined : lines.join("\n");
	}
}

export interface PersistentShellSessionOptions {
	resolvePowerShellCandidates?: () => ShellConfig[];
	spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
	startupTimeoutMs?: number;
}

function escapeSingleQuotesPosix(value: string): string {
	return value.replace(/'/g, "'\\''");
}

function escapeSingleQuotesPowerShell(value: string): string {
	return value.replace(/'/g, "''");
}

/**
 * Node hosts child stdio with Unix sockets. A nested Node process can finish before asynchronous
 * writes to that inherited socket reach the host. Bash process substitution supplies a real pipe;
 * one native cat then forwards the ordered byte stream to the host socket synchronously. The relay
 * is a session-owned child and is deliberately excluded from per-command job waits.
 */
const BASH_SESSION_OUTPUT_RELAY_BOOTSTRAP = [
	"exec {__PI_OUTPUT_RELAY_FD}> >(cat)",
	"readonly __PI_OUTPUT_RELAY_PID=$!",
	"readonly __PI_OUTPUT_RELAY_FD",
	"printf '\\036PI_BASH_RELAY:%s\\036\\n' \"$__PI_OUTPUT_RELAY_PID\" >&2",
	'exec 1>&"$__PI_OUTPUT_RELAY_FD" 2>&1',
	"",
].join("\n");

function buildBashEvaluation(command: string, nonce: string, outputFdVariable?: string): string[] {
	const outputRedirect = outputFdVariable === undefined ? "" : ` >&"$${outputFdVariable}"`;
	return [`{ eval "$(cat <<'PI_EOF_${nonce}'`, command, `PI_EOF_${nonce}`, `)"; } < /dev/null${outputRedirect} 2>&1`];
}

function buildBashJobWait(excludedPidVariable: string): string[] {
	return [
		`for __pi_job_pid in $(jobs -pr); do if [ "$__pi_job_pid" != "$${excludedPidVariable}" ]; then wait "$__pi_job_pid" || :; fi; done`,
		"unset -v __pi_job_pid",
	];
}

/**
 * Host one Bash command in a fresh process while preserving its status after the output relay drains.
 * Windows child stdio is not the Unix socket this relay repairs, and a detached descendant can inherit
 * the relay pipe handle there without remaining in Bash's job table. Waiting for EOF would then keep
 * the shell alive until that unrelated descendant exits, defeating the Windows exit/stdio grace owner.
 */
export function buildBashOneShotWire(command: string): string {
	if (process.platform === "win32") return command;
	const nonce = randomBytes(8).toString("hex");
	return [
		"exec {__pi_output_fd}> >(cat)",
		"__pi_output_relay=$!",
		...buildBashEvaluation(command, nonce, "__pi_output_fd"),
		"__pi_status=$?",
		...buildBashJobWait("__pi_output_relay"),
		"exec {__pi_output_fd}>&-",
		'wait "$__pi_output_relay" || :',
		'exit "$__pi_status"',
		"",
	].join("\n");
}

/**
 * The whole command is heredoc-quoted data: eval keeps syntax errors contained (a raw syntax
 * error on the session's stdin would abort the shell), and the random delimiter makes content
 * collisions with agent output practically impossible. `< /dev/null` gives commands the same
 * EOF-stdin the per-command backend's `stdio: ["ignore", ...]` provided.
 */
export function buildBashWire(command: string, nonce: string, cdTo: string | null): string {
	const body = cdTo ? `command cd -- '${escapeSingleQuotesPosix(cdTo)}' && {\n${command}\n}` : command;
	const evaluation =
		process.platform === "linux"
			? [
					// A pathname open creates independent file status flags; dup would retain any
					// O_NONBLOCK a previous child set. Keep the same pipe and session relay lifetime.
					'if exec {__pi_command_output_fd}>"/proc/self/fd/$__PI_OUTPUT_RELAY_FD"; then',
					...buildBashEvaluation(body, nonce, "__pi_command_output_fd"),
					"__pi_status=$?",
					"exec {__pi_command_output_fd}>&-",
					"else",
					"__pi_status=$?",
					"fi",
				]
			: [...buildBashEvaluation(body, nonce), "__pi_status=$?"];
	return [
		// The exported set rides the frame only when it changed since this lane's previous command:
		// the listing is compared in the shell against the lane's own snapshot (a plain, unexported
		// variable, so it never appears in the listing itself). The snapshot is taken BEFORE the first
		// command, so a lane's baseline is the environment it was spawned with, and that baseline is
		// reported once so the session ledger can measure the first command's delta against it. One
		// `$(export -p)` subshell per listing, no external process; the shell-managed names that change
		// on their own (`_`, PWD, OLDPWD, SHLVL) are dropped inside the subshell so they never count.
		"__pi_exports_before=",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: bash parameter expansion, not a template literal
		'if [ -z "${__PI_EXPORT_SNAPSHOT+x}" ]; then __PI_EXPORT_SNAPSHOT=$(unset -v _ PWD OLDPWD SHLVL; export -p); __pi_exports_before=$__PI_EXPORT_SNAPSHOT; fi',
		...evaluation,
		// Job-table children stay inside this command. The session relay is lifecycle infrastructure,
		// not command work; waiting on it would deadlock every command. The saved status is the
		// command's, not any background job's.
		...buildBashJobWait("__PI_OUTPUT_RELAY_PID"),
		"__pi_exports=$(unset -v _ PWD OLDPWD SHLVL; export -p)",
		'if [ "$__pi_exports" != "$__PI_EXPORT_SNAPSHOT" ]; then __PI_EXPORT_SNAPSHOT=$__pi_exports; __pi_exports_out=$__pi_exports; else __pi_exports_out=; fi',
		// Version and byte lengths make the frame unambiguous even when a legal POSIX path or an
		// exported value contains the record-separator byte used to terminate the sentinel. The
		// subshell keeps the LC_ALL change (byte-counting lengths) out of the persistent session.
		`(LC_ALL=C; printf '\\n\\036%s:v2:%s:%s:%s:%s:%s:%s:%s\\036' '${nonce}' "$__pi_status" "\${#PWD}" "$PWD" "\${#__pi_exports_before}" "$__pi_exports_before" "\${#__pi_exports_out}" "$__pi_exports_out")`,
		"unset -v __pi_status __pi_exports __pi_exports_before __pi_exports_out __pi_command_output_fd",
		"",
	].join("\n");
}

interface ParsedShellSentinel {
	closeIndex: number;
	exitCode: number | null;
	cwd?: string;
	/** The lane's listing before its first command (its baseline), reported once. */
	exportsBefore?: string;
	exports?: string;
}

/**
 * Parse the v2 bash frame: `<exit>:<pwd bytes>:<pwd>:<baseline bytes>:<baseline>:<listing
 * bytes>:<listing>` closed by the sentinel byte. Undefined while the frame is incomplete; on a corrupt frame, the exit code is kept
 * and the other fields degrade, exactly like the v1 parser.
 */
function parseVersionedFrameV2(buffer: Buffer, payloadStart: number): ParsedShellSentinel | undefined {
	const exitStart = payloadStart + BASH_SENTINEL_PAYLOAD_PREFIX_V2.length;
	const exitEnd = buffer.indexOf(0x3a, exitStart);
	if (exitEnd === -1) return undefined;
	const exitCodeText = buffer.subarray(exitStart, exitEnd).toString("latin1");
	const parsedExitCode = Number.parseInt(exitCodeText, 10);
	const exitCode = Number.isNaN(parsedExitCode) ? null : parsedExitCode;
	const readFramed = (lengthStart: number): { value: Buffer; end: number } | undefined | null => {
		const lengthEnd = buffer.indexOf(0x3a, lengthStart);
		if (lengthEnd === -1) return undefined;
		const lengthText = buffer.subarray(lengthStart, lengthEnd).toString("latin1");
		if (!/^\d+$/.test(lengthText)) return null;
		const byteLength = Number.parseInt(lengthText, 10);
		if (!Number.isSafeInteger(byteLength)) return null;
		const valueStart = lengthEnd + 1;
		const end = valueStart + byteLength;
		if (buffer.length <= end) return undefined;
		return { value: buffer.subarray(valueStart, end), end };
	};
	const cwd = readFramed(exitEnd + 1);
	if (cwd === undefined) return undefined;
	if (cwd !== null && buffer[cwd.end] === 0x3a) {
		const before = readFramed(cwd.end + 1);
		if (before === undefined) return undefined;
		if (before !== null && buffer[before.end] === 0x3a) {
			const listing = readFramed(before.end + 1);
			if (listing === undefined) return undefined;
			if (listing !== null && buffer[listing.end] === SENTINEL_BYTE) {
				return {
					closeIndex: listing.end,
					exitCode,
					...(cwd.value.length > 0 ? { cwd: cwd.value.toString("utf8") } : {}),
					...(before.value.length > 0 ? { exportsBefore: before.value.toString("utf8") } : {}),
					...(listing.value.length > 0 ? { exports: listing.value.toString("utf8") } : {}),
				};
			}
		}
	}
	const closeIndex = buffer.indexOf(SENTINEL_BYTE, exitEnd + 1);
	if (closeIndex === -1) return undefined;
	return { closeIndex, exitCode };
}

/** Parse the versioned bash frames plus the legacy exit-only/exit+cwd PowerShell test frames. */
function parseShellSentinel(buffer: Buffer, payloadStart: number): ParsedShellSentinel | undefined {
	const available = buffer.length - payloadStart;
	const v2ComparisonLength = Math.min(available, BASH_SENTINEL_PAYLOAD_PREFIX_V2.length);
	if (
		v2ComparisonLength > 0 &&
		buffer.compare(
			BASH_SENTINEL_PAYLOAD_PREFIX_V2,
			0,
			v2ComparisonLength,
			payloadStart,
			payloadStart + v2ComparisonLength,
		) === 0
	) {
		if (available < BASH_SENTINEL_PAYLOAD_PREFIX_V2.length) return undefined;
		return parseVersionedFrameV2(buffer, payloadStart);
	}
	const prefixComparisonLength = Math.min(available, BASH_SENTINEL_PAYLOAD_PREFIX.length);
	const couldBeVersioned =
		prefixComparisonLength > 0 &&
		buffer.compare(
			BASH_SENTINEL_PAYLOAD_PREFIX,
			0,
			prefixComparisonLength,
			payloadStart,
			payloadStart + prefixComparisonLength,
		) === 0;
	if (couldBeVersioned && available < BASH_SENTINEL_PAYLOAD_PREFIX.length) return undefined;

	if (
		available >= BASH_SENTINEL_PAYLOAD_PREFIX.length &&
		buffer.compare(
			BASH_SENTINEL_PAYLOAD_PREFIX,
			0,
			BASH_SENTINEL_PAYLOAD_PREFIX.length,
			payloadStart,
			payloadStart + BASH_SENTINEL_PAYLOAD_PREFIX.length,
		) === 0
	) {
		const exitStart = payloadStart + BASH_SENTINEL_PAYLOAD_PREFIX.length;
		const exitEnd = buffer.indexOf(0x3a, exitStart);
		if (exitEnd === -1) return undefined;
		const lengthEnd = buffer.indexOf(0x3a, exitEnd + 1);
		if (lengthEnd === -1) return undefined;
		const exitCodeText = buffer.subarray(exitStart, exitEnd).toString("latin1");
		const cwdLengthText = buffer.subarray(exitEnd + 1, lengthEnd).toString("latin1");
		const cwdByteLength = /^\d+$/.test(cwdLengthText) ? Number.parseInt(cwdLengthText, 10) : Number.NaN;
		if (Number.isSafeInteger(cwdByteLength)) {
			const cwdStart = lengthEnd + 1;
			const closeIndex = cwdStart + cwdByteLength;
			if (buffer.length <= closeIndex) return undefined;
			if (buffer[closeIndex] === SENTINEL_BYTE) {
				const parsedExitCode = Number.parseInt(exitCodeText, 10);
				return {
					closeIndex,
					exitCode: Number.isNaN(parsedExitCode) ? null : parsedExitCode,
					...(cwdByteLength > 0 ? { cwd: buffer.subarray(cwdStart, closeIndex).toString("utf8") } : {}),
				};
			}
		}
		// A corrupt versioned payload must still settle like the legacy parser: retain the exit
		// classification when possible and degrade only the cwd field.
		const closeIndex = buffer.indexOf(SENTINEL_BYTE, lengthEnd + 1);
		if (closeIndex === -1) return undefined;
		const parsedExitCode = Number.parseInt(exitCodeText, 10);
		return { closeIndex, exitCode: Number.isNaN(parsedExitCode) ? null : parsedExitCode };
	}

	const closeIndex = buffer.indexOf(SENTINEL_BYTE, payloadStart);
	if (closeIndex === -1) return undefined;
	const payload = buffer.subarray(payloadStart, closeIndex);
	const separatorIndex = payload.indexOf(0x3a);
	const exitCodeText = (separatorIndex === -1 ? payload : payload.subarray(0, separatorIndex)).toString("latin1");
	const parsedExitCode = Number.parseInt(exitCodeText, 10);
	return {
		closeIndex,
		exitCode: Number.isNaN(parsedExitCode) ? null : parsedExitCode,
		...(separatorIndex !== -1 && separatorIndex < payload.length - 1
			? { cwd: payload.subarray(separatorIndex + 1).toString("utf8") }
			: {}),
	};
}

/** One protocol line: `<nonce> <base64(utf8 command)>`. Base64 keeps arbitrary multi-line commands line-safe. */
export function buildPowerShellWire(command: string, nonce: string, cdTo: string | null): string {
	const body = cdTo
		? `Set-Location -LiteralPath '${escapeSingleQuotesPowerShell(cdTo)}' -ErrorAction Stop\n${command}`
		: command;
	return `${nonce} ${Buffer.from(body, "utf8").toString("base64")}\n`;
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

function buildPowerShellEnvironmentPrelude(current: NodeJS.ProcessEnv, desired: NodeJS.ProcessEnv): string | null {
	const currentByName = new Map(
		Object.entries(current)
			.filter((entry): entry is [string, string] => entry[1] !== undefined)
			.map(([name, value]) => [name.toLowerCase(), { name, value }]),
	);
	const desiredByName = new Map(
		Object.entries(desired)
			.filter((entry): entry is [string, string] => entry[1] !== undefined)
			.map(([name, value]) => [name.toLowerCase(), { name, value }]),
	);
	const setValues = [...desiredByName.entries()].flatMap(([identity, entry]) =>
		currentByName.get(identity)?.value === entry.value ? [] : [entry],
	);
	const removeNames = [...currentByName.entries()].flatMap(([identity, entry]) =>
		desiredByName.has(identity) ? [] : [entry.name],
	);
	if (setValues.length === 0 && removeNames.length === 0) return null;
	const encoded = Buffer.from(JSON.stringify({ setValues, removeNames }), "utf8").toString("base64");
	return [
		`$__pi_env_delta = ConvertFrom-Json ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encoded}')))`,
		"foreach ($__pi_env_item in @($__pi_env_delta.setValues)) { [System.Environment]::SetEnvironmentVariable([string]$__pi_env_item.name, [string]$__pi_env_item.value, 'Process') }",
		"foreach ($__pi_env_name in @($__pi_env_delta.removeNames)) { [System.Environment]::SetEnvironmentVariable([string]$__pi_env_name, $null, 'Process') }",
		"Remove-Variable -Name __pi_env_delta,__pi_env_item,__pi_env_name -ErrorAction SilentlyContinue",
	].join("\n");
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
	private lastReportedExports: string | undefined;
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
			const resolvedEnv = this.kind === "powershell" ? createPowerShellHostEnvironment(env) : env;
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

		const requestedEnv = env ?? getShellEnv();
		const resolvedEnv = this.kind === "powershell" ? createPowerShellHostEnvironment(requestedEnv) : requestedEnv;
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
		this.lastRequestedCwd = cwd;
		const initialCwd = cdTo ?? this.lastReportedCwd;
		let resolvedCommand = command;
		if (this.kind === "powershell" && this.childEnv && !shallowEnvEquals(this.childEnv, resolvedEnv)) {
			const environmentPrelude = buildPowerShellEnvironmentPrelude(this.childEnv, resolvedEnv);
			if (environmentPrelude) resolvedCommand = `${environmentPrelude}\n${command}`;
			this.childEnv = { ...resolvedEnv };
		}
		// Bring this lane up to what the session's other lanes exported since its last command.
		if (this.kind !== "powershell" && exportLedger && exportLedger.version !== this.appliedExportVersion) {
			const exportPrelude = exportLedger.preludeFor(this.lastReportedExports);
			if (exportPrelude) resolvedCommand = `${exportPrelude}\n${resolvedCommand}`;
			this.appliedExportVersion = exportLedger.version;
		}

		const child = this.coordinator.child;
		if (!child?.stdin || !child.stdout || !child.stderr) {
			this.killChild();
			throw new Error(`Failed to start ${this.kind} session`);
		}

		const nonce = randomBytes(8).toString("hex");
		const wire =
			this.kind === "powershell"
				? buildPowerShellWire(resolvedCommand, nonce, cdTo)
				: buildBashWire(resolvedCommand, nonce, cdTo);
		const sentinelPrefix = Buffer.from(`\n\x1e${nonce}:`, "latin1");
		const stderrBarrier = Buffer.from(`\x1e${nonce}:${POWERSHELL_STDERR_BARRIER_LABEL}\x1e\n`, "latin1");

		this.coordinator.setLoopRef(true);
		try {
			return await new Promise<ShellSessionExecutionResult>((resolve, reject) => {
				let settled = false;
				let stdoutPending: Buffer = Buffer.alloc(0);
				let stderrPending: Buffer = Buffer.alloc(0);
				let commandExitCode: number | null | undefined;
				let commandCwd: string | undefined;
				let commandExports: string | undefined;
				let commandExportsBefore: string | undefined;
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
					this.lastReportedCwd = commandCwd;
					// A lane's first frame carries the listing it started with: its own baseline, and the
					// session's when no lane has reported yet.
					if (commandExportsBefore !== undefined) this.lastReportedExports = commandExportsBefore;
					if (commandExports !== undefined || commandExportsBefore !== undefined) {
						// The lane contributes the delta its command produced; from then on it matches the
						// session set, whether or not that delta changed it.
						exportLedger?.record(this.lastReportedExports, commandExports ?? (commandExportsBefore as string));
						if (commandExports !== undefined) this.lastReportedExports = commandExports;
						if (exportLedger) this.appliedExportVersion = exportLedger.version;
					}
					settle(() =>
						resolve({
							exitCode,
							initialCwd,
							cwd: commandCwd,
							...(exportLedger && commandExports !== undefined ? { exports: commandExports } : {}),
						}),
					);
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
						const prefixIndex = stdoutPending.indexOf(sentinelPrefix);
						if (prefixIndex !== -1) {
							const parsed = parseShellSentinel(stdoutPending, prefixIndex + sentinelPrefix.length);
							if (parsed) {
								emitStdoutPending(prefixIndex);
								stdoutPending = stdoutPending.subarray(parsed.closeIndex - prefixIndex + 1);
								emitStdoutPending(stdoutPending.length);
								commandExitCode = parsed.exitCode;
								commandCwd = parsed.cwd;
								commandExports = parsed.exports;
								commandExportsBefore = parsed.exportsBefore;
								resolveWhenComplete();
								return;
							}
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
						const barrierIndex = stderrPending.indexOf(stderrBarrier);
						if (barrierIndex !== -1) {
							emitStderrPending(barrierIndex);
							stderrPending = stderrPending.subarray(stderrBarrier.length);
							emitStderrPending(stderrPending.length);
							stderrBarrierSeen = true;
							resolveWhenComplete();
							return;
						}
						// Preserve enough bytes to recognize a barrier split across chunks.
						emitStderrPending(stderrPending.length - stderrBarrier.length + 1);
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
							settle(() => resolve({ exitCode: code, initialCwd }));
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

			try {
				child = this.spawnOwnedShell(shell, args, cwd, env);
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
			child.stdin.write(BASH_SESSION_OUTPUT_RELAY_BOOTSTRAP, (error) => {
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
