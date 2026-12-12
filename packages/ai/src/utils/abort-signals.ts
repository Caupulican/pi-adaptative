// Native timers wrap larger delays to about 1 ms.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface CombinedAbortSignal {
	signal?: AbortSignal;
	cleanup: () => void;
}

export function createAbortError(message = "Request aborted"): Error {
	const error = new Error(message);
	error.name = "AbortError";
	return error;
}

/**
 * Sleep that rejects on abort. Always detaches its abort listener when settling,
 * so repeated sleeps (e.g. retry backoff) on a long-lived signal do not accumulate
 * listeners for the signal's lifetime.
 */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return sleepWithAbortError(ms, signal, createAbortError);
}

export function sleepWithAbortError(
	ms: number,
	signal: AbortSignal | undefined,
	createError: () => Error,
): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(createError());
			return;
		}
		const onAbort = () => {
			clearTimeout(timeout);
			reject(createError());
		};
		const deadline = ms > MAX_TIMER_DELAY_MS ? performance.now() + ms : 0;
		const onTimeout = () => {
			const remaining = deadline && Math.ceil(deadline - performance.now());
			if (remaining > 0) {
				timeout = setTimeout(onTimeout, Math.min(remaining, MAX_TIMER_DELAY_MS));
				return;
			}
			signal?.removeEventListener("abort", onAbort);
			resolve();
		};
		let timeout = setTimeout(onTimeout, Math.min(ms, MAX_TIMER_DELAY_MS));
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export function combineAbortSignals(signals: readonly (AbortSignal | undefined)[]): CombinedAbortSignal {
	const activeSignals = signals.filter((signal): signal is AbortSignal => signal !== undefined);
	if (activeSignals.length === 0) {
		return { cleanup: () => {} };
	}
	if (activeSignals.length === 1) {
		return { signal: activeSignals[0], cleanup: () => {} };
	}

	const controller = new AbortController();
	const listeners: Array<{ signal: AbortSignal; listener: () => void }> = [];
	const abort = (signal: AbortSignal) => {
		if (!controller.signal.aborted) {
			controller.abort(signal.reason);
		}
	};

	for (const signal of activeSignals) {
		if (signal.aborted) {
			abort(signal);
			break;
		}
		const listener = () => abort(signal);
		signal.addEventListener("abort", listener, { once: true });
		listeners.push({ signal, listener });
	}

	return {
		signal: controller.signal,
		cleanup: () => {
			for (const { signal, listener } of listeners) {
				signal.removeEventListener("abort", listener);
			}
		},
	};
}
