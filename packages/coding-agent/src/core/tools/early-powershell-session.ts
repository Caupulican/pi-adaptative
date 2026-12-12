import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { waitForChildProcessWithTermination } from "../../utils/child-process.ts";
import { setChildProcessLoopRef } from "../../utils/child-process-ref.ts";
import {
	createPowerShellHostEnvironment,
	POWERSHELL_ARGS,
	POWERSHELL_BOOTSTRAP,
	POWERSHELL_STARTUP_PROBE_TIMEOUT_MS,
	PowerShellReadiness,
} from "../../utils/powershell-session-protocol.ts";
import { trackDetachedChild, untrackDetachedChild } from "../../utils/shell.ts";

const DEFAULT_CANDIDATES = ["pwsh.exe"];

export interface CliPowerShellWarmStartOptions {
	platform?: NodeJS.Platform;
	cwd: string;
	env: NodeJS.ProcessEnv;
	candidates?: readonly string[];
	spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
	startupTimeoutMs?: number;
}

export interface ReadyCliPowerShellSession {
	child: ChildProcess;
	cwd: string;
	env: NodeJS.ProcessEnv;
	releaseStartupListeners(): void;
}

let warmStart: Promise<ReadyCliPowerShellSession | null> | null = null;
let warmStartClaimed = false;

function waitForReady(
	child: ChildProcess,
	cwd: string,
	env: NodeJS.ProcessEnv,
	startupTimeoutMs: number,
): Promise<ReadyCliPowerShellSession> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const readiness = new PowerShellReadiness();
		let timeoutTimer: NodeJS.Timeout | undefined;

		const releaseStartupListeners = (): void => {
			child.stdout?.off("data", onStdout);
			child.stderr?.off("data", onStderr);
			child.off("error", onError);
			child.off("exit", onExit);
		};
		const fail = (error: Error): void => {
			if (settled) return;
			settled = true;
			if (timeoutTimer) clearTimeout(timeoutTimer);
			releaseStartupListeners();
			// The candidate owner below performs the one cleanup path after this rejection. It can
			// distinguish a live spawned child from ENOENT before any pid/spawn ownership existed;
			// signaling here cannot, and a pre-spawn child.kill() may target the caller's group.
			reject(error);
		};
		const onData = (stream: "stdout" | "stderr", data: Buffer): void => {
			if (settled || !readiness.accept(stream, data)) return;
			settled = true;
			if (timeoutTimer) clearTimeout(timeoutTimer);
			resolve({ child, cwd, env, releaseStartupListeners });
		};
		const onStdout = (data: Buffer): void => onData("stdout", data);
		const onStderr = (data: Buffer): void => onData("stderr", data);
		const onError = (error: Error): void => fail(new Error(`${error.message}${readiness.diagnostic()}`));
		const onExit = (code: number | null): void =>
			fail(new Error(`exited with code ${code ?? "null"} before readiness${readiness.diagnostic()}`));

		child.stdout?.on("data", onStdout);
		child.stderr?.on("data", onStderr);
		child.on("error", onError);
		child.on("exit", onExit);
		timeoutTimer = setTimeout(
			() => fail(new Error(`startup timed out after ${startupTimeoutMs}ms${readiness.diagnostic()}`)),
			startupTimeoutMs,
		);
		timeoutTimer.unref();
	});
}

async function startFirstUsableSession(
	options: Required<Pick<CliPowerShellWarmStartOptions, "cwd" | "env" | "candidates" | "startupTimeoutMs">> & {
		spawnProcess: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
	},
): Promise<ReadyCliPowerShellSession | null> {
	for (const candidate of options.candidates) {
		let child: ChildProcess;
		try {
			child = options.spawnProcess(candidate, [...POWERSHELL_ARGS, POWERSHELL_BOOTSTRAP], {
				cwd: options.cwd,
				env: options.env,
				detached: process.platform !== "win32",
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch {
			continue;
		}
		setChildProcessLoopRef(child, false);
		// A warm start is spawned before anything owns it, and it is unreferenced so it cannot hold
		// the loop open — which also means nothing would ever reap it. Track it so shutdown kills it
		// like any other detached child; the claimer untracks it when it takes ownership.
		trackDetachedChild(child);
		try {
			return await waitForReady(child, options.cwd, options.env, options.startupTimeoutMs);
		} catch {
			// This host is a dead end. Kill its process before trying the next one, or every failed
			// candidate leaves a live shell behind for the lifetime of the CLI.
			await releaseWarmStartChild(child);
		}
	}
	return null;
}

/** Begin one unclaimed native PowerShell session while the CLI imports its main runtime graph. */
export function startCliPowerShellWarmStart(options: CliPowerShellWarmStartOptions): void {
	if ((options.platform ?? process.platform) !== "win32" || warmStart) return;
	warmStartClaimed = false;
	warmStart = startFirstUsableSession({
		cwd: options.cwd,
		env: createPowerShellHostEnvironment(options.env),
		candidates: options.candidates ?? DEFAULT_CANDIDATES,
		startupTimeoutMs: options.startupTimeoutMs ?? POWERSHELL_STARTUP_PROBE_TIMEOUT_MS,
		spawnProcess: options.spawn ?? spawn,
	});
}

/** Claim the CLI warm start exactly once; callers attach ownership before releasing its listeners. */
export async function claimCliPowerShellWarmStart(): Promise<ReadyCliPowerShellSession | null> {
	if (!warmStart || warmStartClaimed) return null;
	warmStartClaimed = true;
	const pending = warmStart;
	const ready = await pending;
	if (warmStart === pending) warmStart = null;
	if (!ready) return null;
	if (ready.child.exitCode !== null || ready.child.signalCode !== null || ready.child.killed) {
		ready.releaseStartupListeners();
		untrackDetachedChild(ready.child);
		return null;
	}
	// Ownership transfers to the caller, which tracks the child itself.
	untrackDetachedChild(ready.child);
	return ready;
}

/** Kill an unowned warm-start child, observe bounded settlement, and stop tracking it. */
async function releaseWarmStartChild(child: ChildProcess): Promise<void> {
	untrackDetachedChild(child);
	if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;

	// The warm start was deliberately unreferenced while speculative. Its cleanup is now an awaited
	// shutdown handoff, so re-arm every handle until the shared termination owner observes or bounds
	// terminal settlement instead of reporting completion immediately after signal delivery.
	setChildProcessLoopRef(child, true);
	try {
		await waitForChildProcessWithTermination(child, { signal: AbortSignal.abort(), killGraceMs: 0 });
	} finally {
		setChildProcessLoopRef(child, false);
	}
}

/**
 * Kill a warm start nobody claimed. The CLI starts one before the runtime graph loads, and a
 * session that never runs a shell command (a `/new` or `/quit` first) would otherwise leave the
 * host process alive after pi exits.
 */
export async function disposeUnclaimedCliPowerShellWarmStart(): Promise<void> {
	const pending = warmStart;
	if (!pending || warmStartClaimed) return;
	warmStart = null;
	const ready = await pending;
	if (!ready) return;
	ready.releaseStartupListeners();
	await releaseWarmStartChild(ready.child);
}
