/** Owns membership and synchronous delivery for independent observers. */
export class IndependentObserverSet<Listener> {
	private readonly listeners = new Set<Listener>();

	get size(): number {
		return this.listeners.size;
	}

	subscribe(listener: Listener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	clear(): void {
		this.listeners.clear();
	}

	/** Registrations made by a callback remain eligible for the next dispatch only. */
	notify(invoke: (listener: Listener) => void, onError: (error: unknown) => void): void {
		for (const listener of [...this.listeners]) {
			try {
				invoke(listener);
			} catch (error) {
				onError(error);
			}
		}
	}

	/** Advisory listeners may throw or reject. Neither can block the operation being observed. */
	notifyDetached(invoke: (listener: Listener) => unknown): void {
		const ignore = () => {};
		this.notify((listener) => {
			void Promise.resolve(invoke(listener)).catch(ignore);
		}, ignore);
	}
}

/** A failed activity signal must never change the outcome or retry policy of the operation it reports. */
export function notifyActivity(
	listener: (() => void) | undefined,
	report: (message: string, error: unknown) => void,
): void {
	try {
		listener?.();
	} catch (error) {
		report("Background activity observer failed.", error);
	}
}
