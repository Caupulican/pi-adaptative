/**
 * Persistent Windows Python shell-engine sessions.
 *
 * One coordinator process is keyed to each agent session. Requests are serialized as JSON lines;
 * Node remains the sole owner of cwd/environment state and derives each request only after the
 * preceding terminal frame has been applied. Command bytes stream on stdout, followed by a
 * request-specific output barrier. A correlated control frame arrives on stderr. Requiring both
 * channels before settlement prevents cross-pipe tail loss and stale-frame reuse.
 *
 * Timeout, abort, protocol failure, or coordinator death resets the whole process tree. The next
 * request starts a clean coordinator from the last state Node actually acknowledged.
 */

import type { ChildProcess, SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { getBundledResourcesDir } from "../../config.ts";
import { spawnProcess } from "../../utils/child-process.ts";
import {
	type GnuToolsDirSetting,
	getShellConfig,
	getShellEnv,
	missingWorkingDirectoryMessage,
	resolveGnuToolsDir,
} from "../../utils/shell.ts";
import { awaitPreflight } from "../preflight.ts";
import { ensurePythonRuntime, type PythonRuntimeOutcome } from "../python-runtime.ts";
import { isRecordObject } from "../util/value-guards.ts";
import { PersistentProcessCoordinator } from "./persistent-process-coordinator.ts";
import type { BashOperations } from "./schemas/bash.ts";
import { tokenizeShellCommand } from "./shell-command-parser.ts";
import { ShellLanePool } from "./shell-lane-pool.ts";
import {
	applyEngineFrame,
	disposeWindowsShellState,
	getOrCreateWindowsShellState,
	mergeEffectiveEnv,
	resolveEffectiveCwd,
	type WindowsShellState,
} from "./windows-shell-state.ts";

const ENGINE_FRAME_SENTINEL = 0x1e;
const MAX_CONTROL_FRAME_BYTES = 64 * 1024;
const SOFT_DEADLINE_HEADSTART_MS = 100;

/** State/result fields returned for every completed engine command. */
export interface WindowsShellEngineFrame {
	exitCode: number;
	cwd: string;
	envDelta: Record<string, string | null>;
	unsupported: { code: "unsupported"; construct: string; message: string } | null;
	shellExited?: boolean;
}

interface WindowsShellEngineControlFrame extends WindowsShellEngineFrame {
	requestId: string;
}

interface WindowsShellEngineResult {
	exitCode: number | null;
	initialCwd: string;
	cwd: string;
	completionVerified?: true;
}

interface WindowsShellEngineRequest {
	requestId: string;
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
	powershellPath?: string;
	/** Directory of real GNU tools (Git for Windows `usr/bin`); absent when the host has none. */
	gnuToolsDir?: string;
	timeoutMs?: number;
}

interface ParsedControlFrame {
	kind: "frame";
	frame: WindowsShellEngineControlFrame;
	frameStart: number;
	frameEnd: number;
}

interface InvalidControlFrame {
	kind: "invalid";
}

interface ActiveEngineExec {
	onStdout(data: Buffer): void;
	onStderr(data: Buffer): void;
	onChildClose(code: number | null): void;
	fail(error: Error): void;
}

export class WindowsShellEngineFailure extends Error {
	readonly capturedOutput: string;

	constructor(message: string, capturedOutput: string) {
		super(message);
		this.name = "WindowsShellEngineFailure";
		this.capturedOutput = capturedOutput;
	}
}

function resolveEngineScriptPath(): string {
	return join(getBundledResourcesDir(), "runtimes", "pi-shell-engine", "main.py");
}

function invokesPowerShellScript(command: string): boolean {
	const tokens = tokenizeShellCommand(command);
	// An unparseable command is already heading to the authoritative Python parser;
	// resolve conservatively so script adaptation cannot lose an explicit host choice.
	if (!tokens) return /\.ps1\b/iu.test(command);

	let atCommandStart = true;
	let skipRedirectTarget = false;
	for (const token of tokens) {
		if (token.kind === "operator" || token.kind === "pipe") {
			atCommandStart = true;
			skipRedirectTarget = false;
			continue;
		}
		if (token.kind === "redirect") {
			skipRedirectTarget = !/^\d*[<>]&[\d-]+$/u.test(token.value);
			continue;
		}
		if (skipRedirectTarget) {
			skipRedirectTarget = false;
			continue;
		}
		if (!atCommandStart || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(token.value)) continue;
		if (token.value.toLowerCase().endsWith(".ps1")) return true;
		atCommandStart = false;
	}
	return false;
}

function parseControlFrame(buffer: Buffer): ParsedControlFrame | InvalidControlFrame | undefined {
	const frameStart = buffer.indexOf(ENGINE_FRAME_SENTINEL);
	if (frameStart === -1) return undefined;
	const closeIndex = buffer.indexOf(ENGINE_FRAME_SENTINEL, frameStart + 1);
	if (closeIndex === -1) return undefined;
	try {
		const raw: unknown = JSON.parse(buffer.subarray(frameStart + 1, closeIndex).toString("utf8"));
		if (
			isRecordObject(raw) &&
			typeof raw.requestId === "string" &&
			/^[0-9a-f]{16}$/u.test(raw.requestId) &&
			typeof raw.exitCode === "number" &&
			Number.isInteger(raw.exitCode) &&
			typeof raw.cwd === "string" &&
			isRecordObject(raw.envDelta) &&
			(raw.unsupported === null || isRecordObject(raw.unsupported)) &&
			(raw.unsupported === null ||
				(raw.unsupported.code === "unsupported" &&
					typeof raw.unsupported.construct === "string" &&
					typeof raw.unsupported.message === "string")) &&
			(raw.shellExited === undefined || typeof raw.shellExited === "boolean") &&
			Object.values(raw.envDelta).every((value) => value === null || typeof value === "string")
		) {
			return {
				kind: "frame",
				frame: raw as unknown as WindowsShellEngineControlFrame,
				frameStart,
				frameEnd: closeIndex + 1,
			};
		}
	} catch {
		// A complete delimited record that is not JSON is a terminal protocol fault.
	}
	return { kind: "invalid" };
}

export interface WindowsShellEngineOptions {
	/** Override for tests: resolves the Python runtime outcome. Default: `ensurePythonRuntime`. */
	resolveRuntime?: (options: { acquire: boolean }) => Promise<PythonRuntimeOutcome>;
	/** Override for tests: absolute path to the engine's `main.py`. Default: the bundled runtime. */
	engineScriptPath?: string;
	/** Override for tests: the per-session state store lookup. Default: the shared module store. */
	getState?: (sessionKey: string) => WindowsShellState;
	/** Override for tests: spawns the persistent coordinator. Default: `spawnProcess`. */
	spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
	/** Override for tests: selected PowerShell host used to adapt `.ps1` external commands. */
	resolvePowerShellPath?: () => string;
	/** `windowsShell.gnuToolsDir`: where the engine finds real GNU tools. Default: `"auto"`. */
	gnuToolsDir?: GnuToolsDirSetting;
	/** Override for tests: resolves the GNU tools directory once per session. Default: `resolveGnuToolsDir`. */
	resolveGnuToolsDir?: () => string | null;
}

/**
 * The engine's Python runtime could not be resolved (uv/network/python). The bash tool catches
 * this one error class to run the call on the degraded PowerShell floor when the floor can, and
 * reports it verbatim when the command needs the engine; nothing else is ever retried elsewhere.
 */
export class WindowsShellEngineUnavailableError extends Error {
	readonly reason: string;

	constructor(reason: string) {
		super(
			`The Windows shell engine (Python) is unavailable: ${reason} The simple-command PowerShell floor still works; fix the Python runtime (uv/network) to restore for loops, portable builtins such as printf, pipelines, redirection, expansion, and chaining.`,
		);
		this.name = "WindowsShellEngineUnavailableError";
		this.reason = reason;
	}
}

function degradationError(
	outcome: Extract<PythonRuntimeOutcome, { status: "offline" | "uv-unavailable" | "python-unavailable" }>,
): Error {
	return new WindowsShellEngineUnavailableError(outcome.reason);
}

class PersistentWindowsShellEngineSession {
	private readonly key: string;
	private readonly resolveRuntime: (options: { acquire: boolean }) => Promise<PythonRuntimeOutcome>;
	private readonly engineScriptPath: string;
	private readonly getState: (sessionKey: string) => WindowsShellState;
	private readonly spawn: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
	private readonly resolvePowerShellPath: () => string;
	private readonly resolveGnuToolsDir: () => string | null;
	// Discovered once per session on the first request (a `where git` probe); `undefined` = not yet.
	private gnuToolsDir: string | null | undefined;
	private readonly coordinator = new PersistentProcessCoordinator();
	private readonly lifetimeController = new AbortController();
	private activeExec: ActiveEngineExec | null = null;
	private disposed = false;

	constructor(key: string, options: WindowsShellEngineOptions) {
		this.key = key;
		this.resolveRuntime = options.resolveRuntime ?? (({ acquire }) => ensurePythonRuntime({ silent: true, acquire }));
		this.engineScriptPath = options.engineScriptPath ?? resolveEngineScriptPath();
		this.getState = options.getState ?? getOrCreateWindowsShellState;
		this.spawn = options.spawn ?? spawnProcess;
		this.resolvePowerShellPath =
			options.resolvePowerShellPath ??
			(() => (process.platform === "win32" ? getShellConfig(undefined, "powershell").shell : "powershell"));
		this.resolveGnuToolsDir = options.resolveGnuToolsDir ?? (() => resolveGnuToolsDir(options.gnuToolsDir));
	}

	exec(
		command: string,
		cwd: string,
		options: Parameters<BashOperations["exec"]>[2],
	): Promise<WindowsShellEngineResult> {
		// The router normalizes CRLF for the bash tool; direct callers of the engine get the same grammar.
		const script = command.replace(/\r\n?/g, "\n");
		return this.coordinator.runSerialized(() => this.execNow(script, cwd, options));
	}

	/**
	 * Start the coordinator (and resolve the GNU tools directory) before any command needs it.
	 * The engine is the executor for every Windows bash call, so without this the FIRST command of
	 * a session pays the Python start; warming it here moves that cost into session startup.
	 * Serialized with commands so a command issued meanwhile waits for this same child instead of
	 * spawning a second one, and silent: a real failure is raised by the first command, which
	 * retries the whole resolution and reports the actionable runtime error.
	 */
	prewarm(env?: NodeJS.ProcessEnv): Promise<void> {
		return this.coordinator.runSerialized(async () => {
			if (this.disposed || this.coordinator.child) return;
			try {
				if (this.gnuToolsDir === undefined) this.gnuToolsDir = this.resolveGnuToolsDir();
				// A warm-up never downloads or installs the runtime: that is real use's side effect.
				await this.ensureChild(mergeEffectiveEnv(this.getState(this.key), env ?? getShellEnv()), false);
			} catch {
				// The first real command retries and surfaces the complete failure.
			}
		});
	}

	get terminalPromise(): Promise<void> {
		return this.coordinator.terminalPromise;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.lifetimeController.abort(new Error(`Windows shell engine session "${this.key}" is disposed`));
		const active = this.activeExec;
		active?.fail(new Error(`Windows shell engine session "${this.key}" is disposed`));
		this.coordinator.dispose();
	}

	private async execNow(
		command: string,
		cwd: string,
		{ onData, signal, timeout, env, forceCwd }: Parameters<BashOperations["exec"]>[2],
	): Promise<WindowsShellEngineResult> {
		if (this.disposed) throw new Error(`Windows shell engine session "${this.key}" is disposed`);
		if (signal?.aborted) throw new Error("aborted");

		const state = this.getState(this.key);
		const effectiveCwd = resolveEffectiveCwd(state, cwd, forceCwd);
		const effectiveEnv = mergeEffectiveEnv(state, env ?? getShellEnv());
		if (this.gnuToolsDir === undefined) this.gnuToolsDir = this.resolveGnuToolsDir();
		const { child, terminal } = await this.ensureChild(effectiveEnv, true, signal);
		let admissionError: Error | undefined;
		if (this.disposed) {
			admissionError = new Error(`Windows shell engine session "${this.key}" is disposed`);
		} else if (signal?.aborted) {
			admissionError = new Error("aborted");
		} else if (!child.stdin || !child.stdout || !child.stderr || child !== this.coordinator.child) {
			admissionError = new Error("Failed to start Windows shell engine coordinator");
		}
		if (admissionError) {
			const failures: unknown[] = [admissionError];
			try {
				if (child === this.coordinator.child) this.killChild();
			} catch (killError) {
				failures.push(killError);
			}
			await terminal;
			if (failures.length === 1) throw failures[0];
			throw new AggregateError(failures, "Windows shell engine admission failed");
		}

		const timeoutMs = timeout !== undefined && timeout > 0 ? timeout * 1000 : undefined;
		const requestTimeoutMs =
			timeoutMs !== undefined ? Math.max(timeoutMs - SOFT_DEADLINE_HEADSTART_MS, 1) : undefined;
		const requestId = randomBytes(8).toString("hex");
		const request: WindowsShellEngineRequest = {
			requestId,
			command,
			cwd: effectiveCwd,
			env: effectiveEnv,
			...(invokesPowerShellScript(command) ? { powershellPath: this.resolvePowerShellPath() } : {}),
			...(this.gnuToolsDir ? { gnuToolsDir: this.gnuToolsDir } : {}),
			...(requestTimeoutMs !== undefined ? { timeoutMs: requestTimeoutMs } : {}),
		};
		const outputBarrier = Buffer.from(`\x1e${requestId}\x1e`, "latin1");

		this.coordinator.setLoopRef(true);
		try {
			return await new Promise<WindowsShellEngineResult>((resolve, reject) => {
				let settled = false;
				let failing = false;
				let pendingOutput: Buffer<ArrayBufferLike> = Buffer.alloc(0);
				let controlBuffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
				let controlOverflow = false;
				let sawOutputBarrier = false;
				let controlFrame: WindowsShellEngineControlFrame | undefined;
				let completionScheduled = false;
				let timeoutTimer: NodeJS.Timeout | undefined;

				const settle = (finish: () => void): void => {
					if (settled) return;
					settled = true;
					if (timeoutTimer) clearTimeout(timeoutTimer);
					if (signal) signal.removeEventListener("abort", onAbort);
					if (this.activeExec === active) this.activeExec = null;
					finish();
				};

				const emitPending = (upTo: number): void => {
					if (upTo <= 0) return;
					onData(pendingOutput.subarray(0, upTo));
					pendingOutput = pendingOutput.subarray(upTo);
				};

				const capturedControl = (): string =>
					controlOverflow
						? `control frame exceeded ${MAX_CONTROL_FRAME_BYTES} bytes`
						: controlBuffer.toString("utf8");

				const failAndReset = (error: Error): void => {
					if (settled || failing) return;
					failing = true;
					const failures: unknown[] = [error];
					try {
						emitPending(pendingOutput.length);
					} catch (outputError) {
						failures.push(outputError);
					}
					try {
						if (child === this.coordinator.child) this.killChild();
					} catch (killError) {
						failures.push(killError);
					}
					// Keep the admitted operation alive until its own child closes. The global terminal
					// promise also joins this task's queue and would deadlock if awaited here.
					void terminal.then(() =>
						settle(() =>
							reject(
								failures.length === 1
									? failures[0]
									: new AggregateError(failures, "Windows shell engine reset failed"),
							),
						),
					);
				};

				const protocolFailure = (message: string): WindowsShellEngineFailure => {
					const capturedOutput = capturedControl();
					return new WindowsShellEngineFailure(`${message}\n${capturedOutput}`, capturedOutput);
				};

				const maybeComplete = (): void => {
					if (!sawOutputBarrier || !controlFrame || settled || failing || completionScheduled) return;
					completionScheduled = true;
					// stdout and stderr are independent pipes. Keep this request active through the
					// next check phase so already-delivered post-barrier bytes are rejected here,
					// never forwarded into a queued request that starts in a promise microtask.
					setImmediate(() => {
						const frame = controlFrame;
						if (settled || failing || this.activeExec !== active || !frame) return;
						applyEngineFrame(state, frame);
						if (frame.unsupported) {
							// A missing working directory is reported with the same text the local shell
							// backend uses, so the condition reads identically on every tier and platform.
							const unsupportedMessage =
								frame.unsupported.construct === "cwd-missing"
									? missingWorkingDirectoryMessage(effectiveCwd, "bash")
									: frame.unsupported.message;
							settle(() => reject(new Error(unsupportedMessage)));
							return;
						}
						settle(() =>
							resolve({
								exitCode: frame.exitCode,
								initialCwd: effectiveCwd,
								cwd: frame.cwd,
								...(frame.shellExited === true ? {} : { completionVerified: true as const }),
							}),
						);
					});
				};

				const onAbort = (): void => failAndReset(new Error("aborted"));

				const active: ActiveEngineExec = {
					onStdout: (data) => {
						if (settled || failing) return;
						if (sawOutputBarrier) {
							failAndReset(protocolFailure("Windows shell engine emitted output after its terminal barrier."));
							return;
						}
						pendingOutput = pendingOutput.length === 0 ? data : Buffer.concat([pendingOutput, data]);
						const barrierIndex = pendingOutput.indexOf(outputBarrier);
						if (barrierIndex !== -1) {
							emitPending(barrierIndex);
							pendingOutput = pendingOutput.subarray(outputBarrier.length);
							if (pendingOutput.length > 0) {
								failAndReset(protocolFailure("Windows shell engine emitted bytes after its terminal barrier."));
								return;
							}
							sawOutputBarrier = true;
							maybeComplete();
							return;
						}
						emitPending(pendingOutput.length - (outputBarrier.length - 1));
					},
					onStderr: (data) => {
						if (settled || failing || controlOverflow) return;
						if (controlBuffer.length + data.length > MAX_CONTROL_FRAME_BYTES) {
							controlOverflow = true;
							failAndReset(protocolFailure("Windows shell engine control frame overflowed."));
							return;
						}
						controlBuffer = controlBuffer.length === 0 ? data : Buffer.concat([controlBuffer, data]);
						const parsed = parseControlFrame(controlBuffer);
						if (!parsed) return;
						if (parsed.kind === "invalid") {
							failAndReset(protocolFailure("Windows shell engine returned a malformed control frame."));
							return;
						}
						if (parsed.frame.requestId !== requestId) {
							failAndReset(
								protocolFailure(
									`Windows shell engine returned stale control frame ${parsed.frame.requestId}; expected ${requestId}.`,
								),
							);
							return;
						}
						if (controlBuffer.subarray(parsed.frameEnd).toString("utf8").trim().length > 0) {
							failAndReset(protocolFailure("Windows shell engine emitted trailing control bytes."));
							return;
						}
						controlFrame = parsed.frame;
						maybeComplete();
					},
					onChildClose: (code) => {
						const capturedOutput = capturedControl();
						failAndReset(
							new WindowsShellEngineFailure(
								`Windows shell engine coordinator exited (${code ?? "null"}) before a complete terminal handoff.\n${capturedOutput}`,
								capturedOutput,
							),
						);
					},
					fail: (error) => failAndReset(error),
				};

				this.activeExec = active;
				if (signal) {
					signal.addEventListener("abort", onAbort, { once: true });
					if (signal.aborted) {
						onAbort();
						return;
					}
				}
				if (timeoutMs !== undefined) {
					timeoutTimer = setTimeout(() => failAndReset(new Error(`timeout:${timeout}`)), timeoutMs);
				}

				try {
					child.stdin?.write(`${JSON.stringify(request)}\n`, "utf8", (error) => {
						if (!error) return;
						failAndReset(new Error(`Failed to write to Windows shell engine coordinator: ${error.message}`));
					});
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					failAndReset(new Error(`Failed to write to Windows shell engine coordinator: ${message}`));
				}
			});
		} finally {
			this.coordinator.setLoopRef(false);
		}
	}

	private async ensureChild(
		env: NodeJS.ProcessEnv,
		acquire = true,
		signal?: AbortSignal,
	): Promise<{ child: ChildProcess; terminal: Promise<void> }> {
		const existing = this.coordinator.child;
		if (existing) return { child: existing, terminal: this.coordinator.getChildTerminal(existing) };
		const runtimeSignal = signal
			? AbortSignal.any([this.lifetimeController.signal, signal])
			: this.lifetimeController.signal;
		let runtime: PythonRuntimeOutcome;
		try {
			// Runtime provisioning is shared; cancel only this lane's wait, never its underlying owner.
			runtime = await awaitPreflight(() => this.resolveRuntime({ acquire }), runtimeSignal);
		} catch (error) {
			if (this.disposed) throw new Error(`Windows shell engine session "${this.key}" is disposed`);
			if (signal?.aborted) throw new Error("aborted");
			throw error;
		}
		if (runtime.status !== "ready") throw degradationError(runtime);
		if (this.disposed) throw new Error(`Windows shell engine session "${this.key}" is disposed`);
		if (signal?.aborted) throw new Error("aborted");

		const child = this.spawn(runtime.pythonPath, ["-B", this.engineScriptPath, "--server"], {
			cwd: dirname(this.engineScriptPath),
			env: {
				...env,
				PYTHONDONTWRITEBYTECODE: "1",
				PYTHONIOENCODING: "utf-8",
				PYTHONUNBUFFERED: "1",
				PYTHONUTF8: "1",
			},
			detached: process.platform !== "win32",
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		this.coordinator.attach(child, {
			onStdout: (data) => {
				const active = this.activeExec;
				if (active) active.onStdout(data);
				else if (data.length > 0) this.killChild();
			},
			onStderr: (data) => {
				const active = this.activeExec;
				if (active) active.onStderr(data);
				else if (data.length > 0) this.killChild();
			},
			onError: (error) => this.activeExec?.fail(error),
			onClose: (code) => this.activeExec?.onChildClose(code),
		});
		return { child, terminal: this.coordinator.getChildTerminal(child) };
	}

	private killChild(): void {
		this.coordinator.kill();
	}
}

const engineSessions = new Map<string, PersistentWindowsShellEngineSession>();

function acquireWindowsShellEngineSession(
	key: string,
	options: WindowsShellEngineOptions,
): PersistentWindowsShellEngineSession {
	const existing = engineSessions.get(key);
	if (existing) return existing;
	const session = new PersistentWindowsShellEngineSession(key, options);
	engineSessions.set(key, session);
	return session;
}

/** Materialize a lane resource only while the pool still owns its acquired lane. */
function acquireLeasedWindowsShellEngineSession(
	pool: ShellLanePool<string>,
	laneKey: string,
	options: WindowsShellEngineOptions,
): PersistentWindowsShellEngineSession {
	pool.assertLeased(laneKey);
	return acquireWindowsShellEngineSession(laneKey, options);
}

/**
 * Kill and forget a Python coordinator, together with the lane pool keyed to it. The next call for
 * this key starts clean processes.
 */
export function disposeWindowsShellEngineSession(key: string): Promise<void> {
	const lanes = engineLanePools.get(key);
	engineLanePools.delete(key);
	// A lane key never owns a pool of its own, so disposing the lanes cannot recurse.
	const lanesDisposed = lanes ? lanes.pool.dispose() : undefined;
	const session = engineSessions.get(key);
	if (session) {
		engineSessions.delete(key);
		session.dispose();
	}
	if (!lanesDisposed) return session ? session.terminalPromise : Promise.resolve();
	if (!session) return lanesDisposed;
	return Promise.all([lanesDisposed, session.terminalPromise]).then(() => undefined);
}

/**
 * The engine lanes of one agent session.
 *
 * Every lane is its own coordinator process, so commands emitted together stop queueing behind each
 * other, but all lanes read and write the PRIMARY session's {@link WindowsShellState}: the working
 * directory and the exports the engine applied are the session's, not one lane's. A detached command
 * keeps its own throwaway coordinator and state, which is what makes it detached.
 */
interface WindowsShellEngineLanes {
	pool: ShellLanePool<string>;
	laneOptions: WindowsShellEngineOptions;
}

const engineLanePools = new Map<string, WindowsShellEngineLanes>();

function acquireEngineLanes(sessionKey: string, options: WindowsShellEngineOptions): WindowsShellEngineLanes {
	const existing = engineLanePools.get(sessionKey);
	if (existing) return existing;
	const resolveState = options.getState ?? getOrCreateWindowsShellState;
	const laneOptions: WindowsShellEngineOptions = { ...options, getState: () => resolveState(sessionKey) };
	const lanes: WindowsShellEngineLanes = {
		laneOptions,
		pool: new ShellLanePool<string>({
			createLane: (index) => `${sessionKey}#lane-${index}`,
			disposeLane: (laneKey) => disposeWindowsShellEngineSession(laneKey),
		}),
	};
	engineLanePools.set(sessionKey, lanes);
	return lanes;
}

async function execOnEngineLane(
	sessionKey: string,
	options: WindowsShellEngineOptions,
	command: string,
	cwd: string,
	execOptions: Parameters<BashOperations["exec"]>[2],
): Promise<WindowsShellEngineResult> {
	const { pool, laneOptions } = acquireEngineLanes(sessionKey, options);
	const laneKey = await pool.acquire(execOptions.signal);
	try {
		return await acquireLeasedWindowsShellEngineSession(pool, laneKey, laneOptions).exec(command, cwd, execOptions);
	} finally {
		pool.release(laneKey);
	}
}

/** The engine tier: a bash backend plus the prewarm that starts its coordinator ahead of use. */
export interface WindowsShellEngineOperations extends BashOperations {
	prewarm(env?: NodeJS.ProcessEnv): Promise<void>;
}

let detachedEngineSessionCount = 0;

/**
 * Run one command on a coordinator of its own, then drop it along with its shell state.
 *
 * A session coordinator runs one command at a time, so a detached command on it would hold the
 * agent's shell for its whole life. Its own key also gives it its own `WindowsShellState`: the
 * command starts in the directory the caller passes (the session's current one) and its `cd` and
 * exports die with it. The key is unique per call, so two detached commands never queue behind
 * each other either.
 */
async function execOnDetachedEngineSession(
	sessionKey: string,
	options: WindowsShellEngineOptions,
	command: string,
	cwd: string,
	execOptions: Parameters<BashOperations["exec"]>[2],
): Promise<WindowsShellEngineResult> {
	const key = `${sessionKey}#detached-${++detachedEngineSessionCount}`;
	try {
		return await acquireWindowsShellEngineSession(key, options).exec(command, cwd, execOptions);
	} finally {
		await disposeWindowsShellEngineSession(key);
		disposeWindowsShellState(key);
	}
}

/** Create the Python-engine tier for one bash-tool session. */
export function createWindowsShellEngineOperations(
	sessionKey: string,
	options: WindowsShellEngineOptions = {},
): WindowsShellEngineOperations {
	// Prewarm belongs to this operations instance. Capturing the pool prevents a scheduled warm-up
	// from recreating a lane pool after session teardown. Command execution deliberately resolves the
	// current pool on every call so a live tool can recover after an explicit engine reset.
	const prewarmLanes = acquireEngineLanes(sessionKey, options);
	return {
		// Resolve through the registry for every command. Session teardown (for example after
		// credential/environment changes) deletes only this tenant's entry; an already-built tool
		// then lazily acquires a fresh coordinator instead of retaining the disposed instance.
		exec: (command, cwd, execOptions) =>
			execOptions.detached === true
				? execOnDetachedEngineSession(sessionKey, options, command, cwd, execOptions)
				: execOnEngineLane(sessionKey, options, command, cwd, execOptions),
		// Warms the first lane, which is also the lane every sequential command lands on. Going
		// through the pool is what registers that lane for disposal instead of leaving a coordinator
		// nobody owns behind.
		prewarm: async (env) => {
			const { pool, laneOptions } = prewarmLanes;
			let laneKey: string | undefined;
			try {
				laneKey = await pool.acquire();
				await acquireLeasedWindowsShellEngineSession(pool, laneKey, laneOptions).prewarm(env);
			} catch {
				// Prewarming is silent by contract. In particular, disposal can reject a scheduled warm-up;
				// the next real command resolves the current pool and surfaces its own actionable error.
			} finally {
				if (laneKey !== undefined) pool.release(laneKey);
			}
		},
	};
}
