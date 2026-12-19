/** One production lifecycle boundary for every process/state resource owned by a shell session. */

import { settleIndependentLifecycle } from "../../kernel/lifecycle-settlement.ts";
import { registerShellSessionDisposerPort } from "../execution/bash-execution-port.ts";
import { disposeShellSessionLanes } from "./shell-lane-pool.ts";
import { disposePersistentShellSession } from "./shell-session.ts";
import { disposeWindowsShellEngineSession } from "./windows-shell-engine.ts";
import { disposeWindowsShellState } from "./windows-shell-state.ts";

const inFlightTerminalPromises = new Map<string, Promise<void>>();
const inFlightDisposalWaits = new Map<string, Promise<void>>();

export const SHELL_EXECUTION_DISPOSAL_WATCHDOG_MS = 5_000;

/** Synchronously dispose both execution tiers and their shared authoritative Windows state. */
export function disposeShellExecutionSession(sessionKey: string): void {
	disposeWindowsShellState(sessionKey);
	const p1 = disposeWindowsShellEngineSession(sessionKey);
	const p2 = disposePersistentShellSession(sessionKey);
	// The session's foreground commands run on a pool of lanes, each its own shell keyed under this
	// session. Disposing only the session key would leave every lane's child process behind.
	const p3 = disposeShellSessionLanes(sessionKey);

	const previous = inFlightTerminalPromises.get(sessionKey);
	const combined = settleIndependentLifecycle(
		[() => previous ?? Promise.resolve(), () => p1, () => p2, () => p3],
		"Shell execution session disposal failed",
	).finally(() => {
		if (inFlightTerminalPromises.get(sessionKey) === combined) {
			inFlightTerminalPromises.delete(sessionKey);
		}
	});

	inFlightTerminalPromises.set(sessionKey, combined);
}

async function drainTerminalPromises(sessionKey: string): Promise<void> {
	while (true) {
		const terminalPromise = inFlightTerminalPromises.get(sessionKey);
		if (!terminalPromise) return;
		await terminalPromise;
	}
}

/**
 * Awaitable disposal that guarantees child processes in both execution tiers have reached
 * physical terminal close before resolving. Concurrent callers for the same sessionKey share
 * the identical pending wait promise.
 */
export function disposeShellExecutionSessionAndWait(
	sessionKey: string,
	timeoutMs: number = SHELL_EXECUTION_DISPOSAL_WATCHDOG_MS,
): Promise<void> {
	disposeShellExecutionSession(sessionKey);
	const existing = inFlightDisposalWaits.get(sessionKey);
	if (existing) return existing;

	let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
	const watchdogPromise = new Promise<void>((_, reject) => {
		watchdogTimer = setTimeout(() => {
			reject(
				new Error(
					`Shell execution session terminal release timed out after ${timeoutMs}ms before child close event`,
				),
			);
		}, timeoutMs);
		if (typeof watchdogTimer === "object" && watchdogTimer && "unref" in watchdogTimer) {
			watchdogTimer.unref();
		}
	});

	const waitPromise = Promise.race([drainTerminalPromises(sessionKey), watchdogPromise])
		.then(() => undefined)
		.finally(() => {
			if (watchdogTimer) clearTimeout(watchdogTimer);
			if (inFlightDisposalWaits.get(sessionKey) === waitPromise) {
				inFlightDisposalWaits.delete(sessionKey);
			}
		});

	inFlightDisposalWaits.set(sessionKey, waitPromise);
	return waitPromise;
}

registerShellSessionDisposerPort({
	disposeShellExecutionSession,
	disposeShellExecutionSessionAndWait,
});
