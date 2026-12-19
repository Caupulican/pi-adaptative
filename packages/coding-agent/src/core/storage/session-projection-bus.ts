/**
 * Bounded, synchronous-safe in-process typed pub-sub bus for O(delta) ledger and UI projection
 * subscribers.
 */

export interface SessionUsageDeltaEvent {
	readonly sessionId: string;
	readonly dayUtc: string;
	readonly eventCount: number;
	readonly occurredAt: number;
	readonly sourceFile?: string;
}

export interface SessionUsageReconciledEvent {
	readonly sessionId: string;
	readonly revision: number;
	readonly sourceFile?: string;
}

export interface SessionLedgerUpdatedEvent {
	readonly sessionId: string;
	readonly table: string;
	readonly count: number;
}

export type SessionProjectionEventMap = {
	"usage:delta": SessionUsageDeltaEvent;
	"usage:reconciled": SessionUsageReconciledEvent;
	"ledger:updated": SessionLedgerUpdatedEvent;
};

export type SessionProjectionListener<T> = (event: T) => void;

export interface SessionProjectionRecentEntry<Events extends Record<string, unknown> = SessionProjectionEventMap> {
	readonly eventName: keyof Events & string;
	readonly event: Events[keyof Events & string];
	readonly publishedAt: number;
}

export interface SessionProjectionBusOptions {
	readonly maxListenersPerEvent?: number;
	readonly maxRecentEvents?: number;
	readonly onError?: (error: unknown, eventName: string) => void;
}

const DEFAULT_MAX_LISTENERS_PER_EVENT = 64;
const DEFAULT_MAX_RECENT_EVENTS = 128;

export class SessionProjectionBus<Events extends Record<string, unknown> = SessionProjectionEventMap> {
	private readonly listeners = new Map<string, Set<SessionProjectionListener<unknown>>>();
	private readonly recentBuffer: SessionProjectionRecentEntry<Events>[] = [];
	private readonly maxListenersPerEvent: number;
	private readonly maxRecentEvents: number;
	private readonly onError: ((error: unknown, eventName: string) => void) | undefined;

	constructor(options?: SessionProjectionBusOptions) {
		const maxListeners = options?.maxListenersPerEvent ?? DEFAULT_MAX_LISTENERS_PER_EVENT;
		const maxRecent = options?.maxRecentEvents ?? DEFAULT_MAX_RECENT_EVENTS;
		if (!Number.isSafeInteger(maxListeners) || maxListeners < 1) {
			throw new RangeError("SessionProjectionBus maxListenersPerEvent must be a positive safe integer");
		}
		if (!Number.isSafeInteger(maxRecent) || maxRecent < 0) {
			throw new RangeError("SessionProjectionBus maxRecentEvents must be a non-negative safe integer");
		}
		this.maxListenersPerEvent = maxListeners;
		this.maxRecentEvents = maxRecent;
		this.onError = options?.onError;
	}

	/** Subscribes to `eventName` and returns an idempotent unsubscribe handle. */
	subscribe<K extends keyof Events & string>(
		eventName: K,
		listener: SessionProjectionListener<Events[K]>,
	): () => void {
		let bucket = this.listeners.get(eventName);
		if (!bucket) {
			bucket = new Set();
			this.listeners.set(eventName, bucket);
		}
		const typedListener = listener as SessionProjectionListener<unknown>;
		if (!bucket.has(typedListener) && bucket.size >= this.maxListenersPerEvent) {
			throw new RangeError(
				`SessionProjectionBus listener limit (${this.maxListenersPerEvent}) exceeded for event "${eventName}"`,
			);
		}
		bucket.add(typedListener);
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			const current = this.listeners.get(eventName);
			if (!current) return;
			current.delete(typedListener);
			if (current.size === 0) this.listeners.delete(eventName);
		};
	}

	/**
	 * Publishes synchronously over a snapshot of current subscribers so mutations inside a listener
	 * cannot skip siblings or loop. Errors are isolated per subscriber.
	 */
	publish<K extends keyof Events & string>(eventName: K, event: Events[K]): number {
		if (this.maxRecentEvents > 0) {
			this.recentBuffer.push({ eventName, event, publishedAt: Date.now() });
			if (this.recentBuffer.length > this.maxRecentEvents) {
				this.recentBuffer.splice(0, this.recentBuffer.length - this.maxRecentEvents);
			}
		}
		const bucket = this.listeners.get(eventName);
		if (!bucket || bucket.size === 0) return 0;
		const snapshot = [...bucket];
		let delivered = 0;
		for (const listener of snapshot) {
			delivered++;
			try {
				listener(event);
			} catch (error) {
				this.onError?.(error, eventName);
			}
		}
		return delivered;
	}

	listenerCount(eventName?: keyof Events & string): number {
		if (eventName !== undefined) return this.listeners.get(eventName)?.size ?? 0;
		let total = 0;
		for (const bucket of this.listeners.values()) total += bucket.size;
		return total;
	}

	recent(eventName?: keyof Events & string): readonly SessionProjectionRecentEntry<Events>[] {
		if (eventName === undefined) return [...this.recentBuffer];
		return this.recentBuffer.filter((entry) => entry.eventName === eventName);
	}

	clear(): void {
		this.listeners.clear();
		this.recentBuffer.length = 0;
	}
}

/** Shared in-process projection bus for session ledger writers and UI/cost subscribers. */
export const sessionProjectionBus = new SessionProjectionBus();
