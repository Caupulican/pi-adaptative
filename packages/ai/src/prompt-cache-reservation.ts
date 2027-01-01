/**
 * One cold writer per exact account and prefix. A confirmed write releases the queue. A failure hands
 * ownership to its first live waiter. A stalled writer expires without warming or blocking the next burst.
 */

import { SYSTEM_TIMER_PORT, type TimerPort } from "./timer-port.ts";

export interface PromptCacheWriteReservation {
	release(written?: boolean): void;
}

/** A passing waiter returns true only when it took ownership synchronously. */
type Wake = (promote: boolean) => boolean;
interface PrefixFlight {
	readonly key: string;
	readonly waiters: Set<Wake>;
}

const MAX_WARM_PREFIXES = 1024;
const heldPrefixes = new Map<string, PrefixFlight>();
const warmPrefixes = new Map<string, number>();
const sharedWorkerPrefixes = new WeakSet<object>();
export const SHARED_PREFIX_WAIT_MS = 5_000;
export const SHARED_PREFIX_TTL_MS = 4 * 60_000;

const notHeld: PromptCacheWriteReservation = { release: () => undefined };

/** The marker opts a context into system-prefix matching. Only trusted copies inherit it, never a shared array. */
export const markSharedWorkerPrefix = (context: object): void => {
	sharedWorkerPrefixes.add(context);
};
export const hasSharedWorkerPrefix = (context: object): boolean => sharedWorkerPrefixes.has(context);
export const inheritSharedWorkerPrefix = (source: object, target: object): void => {
	if (source !== target && hasSharedWorkerPrefix(source)) markSharedWorkerPrefix(target);
};

function holdPrefix(
	flight: PrefixFlight,
	signal: AbortSignal | undefined,
	timers: TimerPort,
): PromptCacheWriteReservation {
	let active = true;
	let alarm: unknown;
	const settle = (outcome: "written" | "failed" | "expired"): void => {
		if (!active) return;
		active = false;
		timers.clearTimeout(alarm);
		signal?.removeEventListener("abort", abort);
		if (outcome === "failed") {
			// Set iteration preserves arrival order. Each waiter removes itself before it can become the owner.
			for (const wake of flight.waiters) if (wake(true)) return;
		}
		heldPrefixes.delete(flight.key);
		if (outcome === "written") {
			// shortcut: bound process-local warmth; the provider is still authoritative after eviction.
			if (warmPrefixes.size >= MAX_WARM_PREFIXES) warmPrefixes.delete(warmPrefixes.keys().next().value!);
			warmPrefixes.set(flight.key, timers.now());
		}
		for (const wake of flight.waiters) wake(false);
	};
	const abort = () => settle("failed");
	// A stuck client may never release or attract a second request. Its alarm must not keep the process alive.
	alarm = timers.setTimeout(() => settle("expired"), SHARED_PREFIX_WAIT_MS);
	if (active) signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted) abort();
	return { release: (written = true) => settle(written && !signal?.aborted ? "written" : "failed") };
}

export async function acquirePromptCacheWrite(
	key: string,
	signal?: AbortSignal,
	timers: TimerPort = SYSTEM_TIMER_PORT,
): Promise<PromptCacheWriteReservation> {
	signal?.throwIfAborted();
	const writtenAt = warmPrefixes.get(key);
	if (writtenAt !== undefined) {
		const age = timers.now() - writtenAt;
		if (age >= 0 && age < SHARED_PREFIX_TTL_MS) return notHeld;
		warmPrefixes.delete(key);
	}
	const flight = heldPrefixes.get(key);
	if (!flight) {
		const first: PrefixFlight = { key, waiters: new Set() };
		heldPrefixes.set(key, first);
		const reservation = holdPrefix(first, signal, timers);
		signal?.throwIfAborted();
		return reservation;
	}
	const reservation = await new Promise<PromptCacheWriteReservation>((resolve, reject) => {
		let deadline: unknown;
		const wake: Wake = (promote) => {
			if (!flight.waiters.delete(wake)) return false;
			timers.clearTimeout(deadline);
			signal?.removeEventListener("abort", leave);
			if (signal?.aborted) {
				reject(signal.reason);
				return false;
			}
			resolve(promote ? holdPrefix(flight, signal, timers) : notHeld);
			return promote;
		};
		const leave = () => wake(false);
		flight.waiters.add(wake);
		// A handoff resets the new holder's watchdog, never an existing waiter's personal deadline.
		deadline = timers.setTimeout(leave, SHARED_PREFIX_WAIT_MS, { keepAlive: true });
		if (flight.waiters.has(wake)) signal?.addEventListener("abort", leave, { once: true });
		if (signal?.aborted) leave();
	});
	// A promoted owner already has its abort listener, even in the gap before this continuation.
	signal?.throwIfAborted();
	return reservation;
}
