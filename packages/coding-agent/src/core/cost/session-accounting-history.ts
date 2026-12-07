import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { FileSnapshotChangedError } from "../../kernel/storage/bounded-file.ts";
import { readAccountingProjection, reconcileSessionAccounting } from "./accounting-history.ts";
import { type HistoricalAccountingProjection, projectHistoricalAccounting } from "./accounting-projection.ts";
import { SEMANTIC_USAGE_CUSTOM_TYPE, SPAWNED_USAGE_CUSTOM_TYPE } from "./usage-records.ts";

interface HistoryState {
	session: SessionManager;
	file: string | undefined;
	sessionId: string;
	projection?: HistoricalAccountingProjection;
	entries: readonly SessionEntry[];
	count: number;
	revision: number;
	retriesLeft: number;
	loading: boolean;
	loaded: boolean;
	scheduled: boolean;
	needsRefresh: boolean;
	deferred: boolean;
	failed: boolean;
	unsubscribe?: () => void;
}

/** Durable append events own refresh admission; redraws only read the cached projection. */
export class SessionAccountingHistory {
	private state: HistoryState | undefined;
	/** Background loads in flight, joined by `close`. */
	private readonly loads = new Set<Promise<void>>();
	private readonly deps: {
		getSession(): SessionManager;
		isDisposed(): boolean;
		onUpdated(): void;
		onError(error: unknown): void;
	};

	constructor(deps: SessionAccountingHistory["deps"]) {
		this.deps = deps;
	}

	reset(): void {
		this.state?.unsubscribe?.();
		this.state = undefined;
	}

	/**
	 * The owner is closing: stop observing, resolve once every load in flight has finished, and flush one bounded
	 * best-effort reconciliation if accounting was still behind or deferred. A load reads the session file through an
	 * open handle, so a session that closed without joining it would still hold its own file open.
	 */
	async close(): Promise<void> {
		const state = this.state;
		const session = state?.session ?? this.deps.getSession();
		const file = state?.file ?? session.getSessionFile();
		const canReconcile = Boolean(file && session.hasDurableSessionFile());
		const hadScheduled = Boolean(state?.scheduled);
		const wasUnloadedWithoutLoad = Boolean(state && !state.loaded && !state.loading);
		this.reset();
		await Promise.allSettled([...this.loads]);
		if (!canReconcile || !file) return;
		const behind = Boolean(hadScheduled || wasUnloadedWithoutLoad || state?.needsRefresh || state?.deferred);
		const roots = session.getStorageRoots();
		const exactProjection = behind
			? undefined
			: await readAccountingProjection(file, {
					exactSource: true,
					orchestrationHome: roots.orchestrationHome,
				}).catch(() => undefined);
		if (behind || !exactProjection) {
			try {
				await reconcileSessionAccounting(roots, file);
			} catch {
				// Best-effort flush on close.
			}
		}
	}

	hasProjection(): boolean {
		return Boolean(this.state?.projection?.groups.length);
	}

	/**
	 * Whether the entries read (`entries`) are the session's whole accounting: its history loaded and current, or a session
	 * with no durable file, whose entries are all in memory. False before the first read.
	 */
	settled(): boolean {
		const state = this.state;
		if (!state) return false;
		if (!state.file || !state.session.hasDurableSessionFile()) return true;
		return (
			state.loaded && !state.loading && !state.scheduled && !state.needsRefresh && !state.deferred && !state.failed
		);
	}

	status(): "pending" | "unavailable" | undefined {
		return this.state?.loading || this.state?.deferred ? "pending" : this.state?.failed ? "unavailable" : undefined;
	}

	entries(): readonly SessionEntry[] {
		const session = this.deps.getSession();
		const file = session.getSessionFile();
		const sessionId = session.getSessionId();
		let state = this.state;
		if (!state || state.session !== session || state.file !== file || state.sessionId !== sessionId) {
			this.reset();
			state = {
				session,
				file,
				sessionId,
				entries: session.getEntries(),
				count: -1,
				revision: 0,
				retriesLeft: 1,
				loading: false,
				loaded: false,
				scheduled: false,
				needsRefresh: false,
				deferred: false,
				failed: false,
			};
			this.state = state;
			const observed = state;
			state.unsubscribe = session.onEntriesPersisted((event) => {
				if (
					!this.isCurrent(observed) ||
					event.sessionId !== observed.sessionId ||
					event.sessionFile !== observed.file
				)
					return;
				observed.revision++;
				const accountingChanged = event.entryIds.some((id) => {
					const entry = session.getEntry(id);
					if (!entry) return false;
					if (entry.type === "custom") {
						return (
							entry.customType === SPAWNED_USAGE_CUSTOM_TYPE || entry.customType === SEMANTIC_USAGE_CUSTOM_TYPE
						);
					}
					return (
						entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage !== undefined
					);
				});
				if (!observed.loaded || observed.deferred || observed.failed || accountingChanged || event.rewritten) {
					observed.needsRefresh = true;
					observed.retriesLeft = 1;
					this.schedule(observed);
				}
			});
		}
		const count = session.getEntryCount();
		if (state.count !== count) {
			state.entries = projectHistoricalAccounting(session.getEntries(), state.projection);
			state.count = count;
		}
		if (!state.loaded) this.schedule(state);
		return state.entries;
	}

	private isCurrent(state: HistoryState): boolean {
		return (
			this.state === state &&
			!this.deps.isDisposed() &&
			this.deps.getSession() === state.session &&
			state.session.getSessionId() === state.sessionId &&
			state.session.getSessionFile() === state.file
		);
	}

	private schedule(state: HistoryState): void {
		if (
			!this.isCurrent(state) ||
			state.loading ||
			state.scheduled ||
			!state.file ||
			!state.session.hasDurableSessionFile()
		)
			return;
		state.scheduled = true;
		queueMicrotask(() => {
			state.scheduled = false;
			if (this.isCurrent(state) && state.session.hasDurableSessionFile()) this.hydrate(state);
		});
	}

	private hydrate(state: HistoryState): void {
		if (!state.file || state.loading) return;
		state.loading = true;
		state.needsRefresh = false;
		const file = state.file;
		const revision = state.revision;
		let updated = false;
		let failure: { readonly error: unknown } | undefined;
		const load = (async () => {
			const roots = state.session.getStorageRoots();
			const projection =
				(!state.loaded
					? await readAccountingProjection(file, {
							exactSource: true,
							orchestrationHome: roots.orchestrationHome,
						})
					: undefined) ?? (await reconcileSessionAccounting(roots, file));
			if (projection.sessionId !== state.sessionId)
				throw new Error("Accounting projection session identity changed.");
			state.loaded = true;
			state.deferred = false;
			if (!this.isCurrent(state)) return;
			state.projection = projection;
			state.entries = projectHistoricalAccounting(state.session.getEntries(), projection);
			state.count = state.session.getEntryCount();
			state.failed = false;
			updated = true;
		})()
			.catch((error: unknown) => {
				if (error instanceof FileSnapshotChangedError) state.deferred = true;
				if (!this.isCurrent(state)) return;
				state.loaded = true;
				state.deferred = error instanceof FileSnapshotChangedError;
				state.failed = !state.deferred;
				if (state.deferred) {
					if (state.revision !== revision) state.needsRefresh = true;
					else if (state.retriesLeft > 0) {
						state.retriesLeft--;
						state.needsRefresh = true;
					}
					updated = true;
				} else failure = { error };
			})
			.finally(() => {
				// Told only once the load is over: a reader the failure wakes finds the history settled, not loading.
				state.loading = false;
				if (this.isCurrent(state) && state.needsRefresh) this.schedule(state);
				if (this.isCurrent(state) && updated) this.deps.onUpdated();
				if (failure && this.isCurrent(state)) this.deps.onError(failure.error);
			});
		this.loads.add(load);
		void load.finally(() => this.loads.delete(load));
	}
}
