/**
 * Write gate for one cacheable request prefix. The first request for a prefix holds it until its response starts; an
 * identical prefix that arrives meanwhile waits, so a burst of parallel calls pays for one cache write instead of one
 * per call. The holder releases when the provider confirms the write or the request fails. Its abort releases it as well, so a waiter never
 * outlives the request holding the prefix; an abort wrote nothing, so the first waiter takes the prefix over. Release is
 * idempotent.
 */

import { SYSTEM_TIMER_PORT, type TimerPort } from "./timer-port.ts";

export interface PromptCacheWriteReservation {
	release(written?: boolean): void;
}

/** How a waiter is woken: the holder released after its write started, or it aborted and handed the prefix on. */
type PrefixWake = "released" | "handoff";

interface PrefixFlight {
	waiters: Array<(wake: PrefixWake) => void>;
}

const heldPrefixes = new Map<string, PrefixFlight>();
const warmPrefixes = new Map<string, number>();
const sharedWorkerPrefixes = new WeakSet<object>();
export const SHARED_PREFIX_WAIT_MS = 5_000;
export const SHARED_PREFIX_TTL_MS = 4 * 60_000;

/** A waiter never holds the prefix: it proceeds once the holder releases, and the cache then serves it. */
const notHeld: PromptCacheWriteReservation = { release: () => undefined };

/** Worker requests may share the system prefix even without a marked birth message. */
export const markSharedWorkerPrefix = (context: object): void => {
	sharedWorkerPrefixes.add(context);
};
export const hasSharedWorkerPrefix = (context: object): boolean => sharedWorkerPrefixes.has(context);

export async function acquirePromptCacheWrite(
	key: string,
	signal?: AbortSignal,
	timers: TimerPort = SYSTEM_TIMER_PORT,
): Promise<PromptCacheWriteReservation> {
	signal?.throwIfAborted();
	if ((warmPrefixes.get(key) ?? 0) > Date.now()) return notHeld;
	warmPrefixes.delete(key);
	const flight = heldPrefixes.get(key);
	if (!flight) {
		const first = { waiters: [] };
		heldPrefixes.set(key, first);
		return holdPrefix(key, first, signal);
	}
	const { waiters } = flight;
	const wake = await new Promise<PrefixWake>((resolve, reject) => {
		const detach = () => {
			timers.clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			const index = waiters.indexOf(onWake);
			if (index !== -1) waiters.splice(index, 1);
		};
		const onWake = (outcome: PrefixWake): void => {
			detach();
			resolve(outcome);
		};
		const abort = (): void => {
			detach();
			reject(signal?.reason);
		};
		const timer = timers.setTimeout(() => onWake("released"), SHARED_PREFIX_WAIT_MS);
		waiters.push(onWake);
		signal?.addEventListener("abort", abort, { once: true });
		// Close the race between the initial throwIfAborted() and listener registration.
		if (signal?.aborted) abort();
	});
	return wake === "released" ? notHeld : holdPrefix(key, flight, signal);
}

/** The hold lasts until release or until `signal` aborts; whichever comes first settles it once. */
function holdPrefix(
	key: string,
	{ waiters }: PrefixFlight,
	signal: AbortSignal | undefined,
): PromptCacheWriteReservation {
	let settled = false;
	const settle = (written: boolean): void => {
		if (settled) return;
		settled = true;
		signal?.removeEventListener("abort", onAbort);
		// Nothing was written on abort: the first waiter takes the prefix and the rest keep waiting behind it.
		if (!written && waiters.length > 0) {
			waiters.shift()?.("handoff");
			return;
		}
		heldPrefixes.delete(key);
		if (written) {
			// shortcut: bound process-local warmth; the provider is still authoritative after eviction.
			if (warmPrefixes.size >= 1024) warmPrefixes.delete(warmPrefixes.keys().next().value!);
			warmPrefixes.set(key, Date.now() + SHARED_PREFIX_TTL_MS);
		}
		for (const wake of [...waiters]) wake("released");
	};
	const onAbort = (): void => settle(false);
	signal?.addEventListener("abort", onAbort, { once: true });
	// A handed-off waiter whose signal already fired passes the prefix on at once.
	if (signal?.aborted) onAbort();
	return { release: (written = true) => settle(written) };
}
