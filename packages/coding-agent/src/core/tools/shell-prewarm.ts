/** Deferred best-effort warm-up scheduling shared by local shell tiers. */

import type { ShellLanePool } from "./shell-lane-pool.ts";
import { acquirePersistentShellSession } from "./shell-session.ts";
import { getOrCreateWindowsShellState, mergeEffectiveEnv, previewEffectiveCwd } from "./windows-shell-state.ts";

/** Keep the original owner's pool even when a worker defers startup. */
export function prewarmPowerShell(
	pool: ShellLanePool,
	context: () => { cwd: string; env: NodeJS.ProcessEnv },
): Promise<void> {
	return pool.prewarm((lane, key) => {
		const { cwd, env } = context();
		pool.assertLeased(lane); // An extension spawn hook may have closed its session.
		const state = getOrCreateWindowsShellState(key);
		return acquirePersistentShellSession(lane, "powershell").prewarm(
			previewEffectiveCwd(state, cwd),
			mergeEffectiveEnv(state, env),
		);
	});
}

export type ShellPrewarmCallback = () => Promise<void>;
export type ShellPrewarmScheduler = (callback: ShellPrewarmCallback) => void;

function scheduleOnEventLoop(callback: ShellPrewarmCallback): void {
	setImmediate(() => {
		void callback().catch(() => undefined);
	});
}

/** Defer setup and absorb only warm-up failures; command execution keeps its own strict error path. */
export function scheduleShellPrewarm(scheduler: ShellPrewarmScheduler | undefined, prepare: () => Promise<void>): void {
	const callback: ShellPrewarmCallback = async () => {
		try {
			await prepare();
		} catch {
			// Startup warming is best-effort; the first real command reports actionable failures.
		}
	};
	try {
		(scheduler ?? scheduleOnEventLoop)(callback);
	} catch {
		// Failure to queue a warm-up has the same best-effort status as failure to perform it.
	}
}
