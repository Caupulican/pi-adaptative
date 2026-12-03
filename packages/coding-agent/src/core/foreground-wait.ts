/** Reports overdue foreground waits and releases their diagnostic timer exactly once. */

import { SYSTEM_TIMER_SOURCE, type TimerSource } from "./util/timer-port.ts";
import { createWaitStatus, type WaitEndReason, type WaitStatusEvent } from "./util/wait.ts";

export const FOREGROUND_WAIT_OVERDUE_MS = 60_000;

export function watchForegroundWait(
	timers: TimerSource | undefined,
	report: (event: WaitStatusEvent) => void,
	holder: () => string,
	id: string,
	wake: readonly string[],
	steerExemption: string,
): { blocked(): void; end(end: WaitEndReason): void } {
	const clock = (timers ?? SYSTEM_TIMER_SOURCE).port("foreground");
	const status = createWaitStatus({
		id,
		wake,
		steer: { mode: "exempt", reason: steerExemption },
		bound: { kind: "watchdog", overdueMs: FOREGROUND_WAIT_OVERDUE_MS, holder },
		report,
		now: () => clock.now(),
	});
	let started = false;
	let ended = false;
	let timer: unknown;
	const arm = (): void => {
		if (ended) return;
		timer = clock.setTimeout(() => {
			timer = undefined;
			if (ended) return;
			status.overdue(holder());
			arm();
		}, FOREGROUND_WAIT_OVERDUE_MS);
	};
	return {
		blocked: () => {
			if (started || ended) return;
			started = true;
			status.start();
			arm();
		},
		end: (end) => {
			if (ended) return;
			ended = true;
			if (timer !== undefined) clock.clearTimeout(timer);
			timer = undefined;
			status.end(end);
		},
	};
}
