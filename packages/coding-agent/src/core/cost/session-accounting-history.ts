import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { FileSnapshotChangedError } from "../../kernel/storage/bounded-file.ts";
import { legacyBotSystemOneEvidenceDir } from "../bots/bot-home.ts";
import { sessionStorageRootsOfDir } from "../orchestration/orchestration-homes.ts";
import { orchestrationEventStoreDir, typeSafeEvidenceDir } from "../storage/agent-paths.ts";
import type { SessionUsageLedger } from "../storage/index.ts";
import { captureSessionBinding, isSessionBindingCurrent, type SessionBinding } from "../storage/session-snapshot.ts";
import { accountingProjectionPath } from "./accounting-evidence.ts";
import { readAccountingProjection, reconcileSessionAccounting } from "./accounting-history.ts";
import { type HistoricalAccountingProjection, projectHistoricalAccounting } from "./accounting-projection.ts";
import { buildSessionUsageDeltas, hasPendingUsageJournal } from "./daily-usage.ts";
import { SEMANTIC_USAGE_CUSTOM_TYPE, SPAWNED_USAGE_CUSTOM_TYPE } from "./usage-records.ts";

const LIVE_RECONCILE_DEBOUNCE_MS = 2_500;
const INITIAL_RETRY_BACKOFF_MS = 2_000;
const MAX_RETRY_BACKOFF_MS = 30_000;
const EMPTY_IDS: ReadonlySet<string> = new Set();
function isReconcilableEntry(entry: SessionEntry): boolean {
	if (entry.type === "custom") {
		if (entry.customType === SPAWNED_USAGE_CUSTOM_TYPE) return true;
		if (entry.customType !== SEMANTIC_USAGE_CUSTOM_TYPE) return false;
		const data = entry.data as { route?: unknown; origin?: { toolCallId?: unknown } } | undefined;
		return data?.route === "system_one_tool" && !data.origin?.toolCallId;
	}
	return entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage !== undefined;
}

interface HistoryState extends SessionBinding {
	projection?: HistoricalAccountingProjection;
	projectionRevision: number;
	projectionDirectIds: ReadonlySet<string>;
	projectionReportIds: ReadonlySet<string>;
	hasPendingReports: boolean;
	entries: readonly SessionEntry[];
	count: number;
	revision: number;
	reconciledRevision: number;
	backoffMs: number;
	retryTimer?: ReturnType<typeof setTimeout>;
	loading: boolean;
	loaded: boolean;
	scheduled: boolean;
	needsRefresh: boolean;
	deferred: boolean;
	failed: boolean;
	unsubscribe?: () => void;
}

export class SessionAccountingHistory {
	private state: HistoryState | undefined;
	private readonly loads = new Set<Promise<void>>();
	private readonly deps: {
		getSession(): SessionManager;
		isDisposed(): boolean;
		onUpdated(): void;
		onError(error: unknown): void;
		readonly usageLedger?: SessionUsageLedger;
		readonly getUsageLedger?: () => SessionUsageLedger | undefined;
	};

	constructor(deps: SessionAccountingHistory["deps"]) {
		this.deps = deps;
	}
	reset(): void {
		if (this.state?.retryTimer) {
			clearTimeout(this.state.retryTimer);
			this.state.retryTimer = undefined;
		}
		this.state?.unsubscribe?.();
		this.state = undefined;
	}
	async close(): Promise<void> {
		const state = this.state;
		const hadScheduled = Boolean(state?.scheduled);
		const hadTimer = Boolean(state?.retryTimer);
		const wasUnloadedWithoutLoad = Boolean(state && !state.loaded && !state.loading);
		this.reset();
		await Promise.allSettled([...this.loads]);
		if (!state) return;
		const file = state.sessionFile;
		if (!file || !state.session.hasDurableSessionFile()) return;
		let fileGrew = false;
		if (state.projection !== undefined) {
			try {
				fileGrew = statSync(file).size !== state.projection.source.size;
			} catch {
				fileGrew = false;
			}
		}
		const behind = Boolean(
			hadScheduled ||
				hadTimer ||
				wasUnloadedWithoutLoad ||
				state.needsRefresh ||
				state.deferred ||
				(state.projection !== undefined && (fileGrew || state.revision > state.reconciledRevision)),
		);
		if (behind) {
			try {
				const projection = await reconcileSessionAccounting(state.session.getStorageRoots(), file);
				if (projection.sessionId === state.sessionId) {
					this.recordReconciledUsage(
						state,
						file,
						projectHistoricalAccounting(state.session.getEntries(), projection),
						projection.groups.some((group) => Boolean(group.pendingReports?.length)),
					);
				}
			} catch {
				// Best-effort flush on close.
			}
		} else if (state.loaded) {
			this.recordReconciledUsage(state, file, state.entries);
		}
	}

	hasProjection(): boolean {
		return Boolean(this.state?.projection?.groups.length);
	}
	projectionRevision(): number {
		return this.state?.projectionRevision ?? 0;
	}
	hasPendingReports(): boolean {
		return this.state?.hasPendingReports ?? false;
	}

	touchesProjection(entries: readonly SessionEntry[]): boolean {
		const state = this.state;
		if (!state?.projection?.groups.length) return false;
		for (const entry of entries) {
			if (state.projectionDirectIds.has(entry.id)) return true;
			if (
				entry.type === "custom" &&
				(entry.customType === SPAWNED_USAGE_CUSTOM_TYPE || entry.customType === SEMANTIC_USAGE_CUSTOM_TYPE)
			) {
				const reportId = (entry.data as { reportId?: unknown } | undefined)?.reportId;
				if (typeof reportId === "string" && state.projectionReportIds.has(reportId)) return true;
			}
		}
		return false;
	}

	/** True when entries reflect the session's full accounting (loaded & settled, or in-memory only). False before first read. */
	settled(): boolean {
		const state = this.state;
		if (!state) return false;
		if (!state.sessionFile || !state.session.hasDurableSessionFile()) return true;
		return (
			state.loaded &&
			!state.loading &&
			!state.scheduled &&
			!state.retryTimer &&
			!state.needsRefresh &&
			!state.deferred &&
			!state.failed
		);
	}

	status(): "pending" | "unavailable" | undefined {
		return this.state?.loading || this.state?.deferred || this.state?.retryTimer
			? "pending"
			: this.state?.failed
				? "unavailable"
				: undefined;
	}
	entries(): readonly SessionEntry[] {
		const session = this.deps.getSession();
		let state = this.state;
		if (!state || !isSessionBindingCurrent(session, state)) {
			this.reset();
			state = {
				...captureSessionBinding(session),
				projectionRevision: 0,
				projectionDirectIds: EMPTY_IDS,
				projectionReportIds: EMPTY_IDS,
				hasPendingReports: false,
				entries: session.getEntries(),
				count: -1,
				revision: 0,
				reconciledRevision: 0,
				backoffMs: INITIAL_RETRY_BACKOFF_MS,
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
					event.sessionFile !== observed.sessionFile
				)
					return;
				observed.revision++;
				const finalizedEntries: SessionEntry[] = [];
				const accountingChanged = event.entryIds.some((id) => {
					const entry = session.getEntry(id);
					if (!entry) return false;
					const reconcilable = isReconcilableEntry(entry);
					// Only finalized non-reconcilable entries append live so provisional costs never freeze in INSERT OR IGNORE.
					if (!reconcilable) finalizedEntries.push(entry);
					return reconcilable;
				});
				if (finalizedEntries.length > 0) this.recordUsageDeltas(observed, finalizedEntries);
				if (!observed.loaded) {
					if (accountingChanged || event.rewritten) observed.needsRefresh = true;
					this.schedule(observed);
					return;
				}
				if (accountingChanged || event.rewritten || observed.failed) {
					observed.needsRefresh = true;
					observed.backoffMs = INITIAL_RETRY_BACKOFF_MS;
					this.scheduleDebounced(observed, LIVE_RECONCILE_DEBOUNCE_MS, true);
				} else if (observed.deferred) {
					this.scheduleDebounced(observed, LIVE_RECONCILE_DEBOUNCE_MS, true);
				}
			});
		}
		const count = session.getEntryCount();
		if (state.count !== count) {
			if (!state.projection?.groups.length) {
				state.entries = session.getEntries();
			} else if (
				state.count >= 0 &&
				count > state.count &&
				!state.hasPendingReports &&
				typeof session.getEntriesSince === "function"
			) {
				const appended = session.getEntriesSince(state.count);
				state.entries = this.touchesProjection(appended)
					? projectHistoricalAccounting(session.getEntries(), state.projection)
					: state.entries.concat(appended);
			} else {
				state.entries = projectHistoricalAccounting(session.getEntries(), state.projection);
			}
			state.count = count;
		}
		if (!state.loaded) this.schedule(state);
		return state.entries;
	}

	private setProjection(state: HistoryState, projection: HistoricalAccountingProjection | undefined): void {
		if (state.projection === projection) return;
		state.projection = projection;
		state.projectionRevision++;
		const directIds = new Set<string>();
		const reportIds = new Set<string>();
		let pending = false;
		for (const group of projection?.groups ?? []) {
			for (const id of group.reportIds) reportIds.add(id);
			for (const entry of group.directEntries ?? []) directIds.add(entry.entryId);
			if (group.pendingReports?.length) pending = true;
		}
		state.projectionDirectIds = directIds;
		state.projectionReportIds = reportIds;
		state.hasPendingReports = pending;
	}

	private hasAnyEvidence(
		state: HistoryState,
		roots: ReturnType<SessionManager["getStorageRoots"]>,
		file: string,
	): boolean {
		if (state.session.getEntries().some(isReconcilableEntry)) return true;
		if (existsSync(accountingProjectionPath(file))) return true;
		if (existsSync(orchestrationEventStoreDir(roots.orchestrationHome, state.sessionId))) return true;
		if (existsSync(typeSafeEvidenceDir(roots.orchestrationHome, state.sessionId))) return true;
		const legacyDir = legacyBotSystemOneEvidenceDir(
			roots.agentDir,
			sessionStorageRootsOfDir(roots.agentDir, dirname(file)).orchestrationHome,
		);
		return Boolean(legacyDir && existsSync(legacyDir));
	}

	private getLedger(): SessionUsageLedger | undefined {
		return this.deps.usageLedger ?? this.deps.getUsageLedger?.();
	}
	private recordUsageDeltas(state: HistoryState, entries: readonly SessionEntry[]): void {
		const ledger = this.getLedger();
		if (!ledger) return;
		try {
			const { deltas } = buildSessionUsageDeltas(state.sessionId, entries);
			if (deltas.length > 0) ledger.appendDeltas(deltas);
		} catch {}
	}

	private recordReconciledUsage(
		state: HistoryState,
		file: string,
		entries: readonly SessionEntry[],
		hasPendingReports = state.hasPendingReports,
	): void {
		const ledger = this.getLedger();
		if (!ledger) return;
		try {
			const { deltas, hasRanged } = buildSessionUsageDeltas(state.sessionId, entries);
			const fileStat = statSync(file);
			const hasUsagePending = hasPendingUsageJournal(file);
			ledger.appendDeltas(deltas, {
				sourceFile: resolve(file),
				sessionId: state.sessionId,
				sourceSize: fileStat.size,
				sourceMtimeMs: fileStat.mtimeMs,
				complete: !hasRanged && !hasPendingReports && !hasUsagePending,
				hasFragment: false,
				updatedAt: Date.now(),
			});
		} catch {
			// Best-effort ledger reconciliation: JSONL scan remains the durable fallback.
		}
	}

	private isCurrent(state: HistoryState): boolean {
		return this.state === state && !this.deps.isDisposed() && isSessionBindingCurrent(this.deps.getSession(), state);
	}
	private schedule(state: HistoryState): void {
		if (
			!this.isCurrent(state) ||
			state.loading ||
			state.scheduled ||
			state.retryTimer ||
			!state.sessionFile ||
			!state.session.hasDurableSessionFile()
		)
			return;
		state.scheduled = true;
		queueMicrotask(() => {
			state.scheduled = false;
			if (this.isCurrent(state) && state.session.hasDurableSessionFile()) this.hydrate(state);
		});
	}

	private scheduleDebounced(state: HistoryState, delayMs: number, reset: boolean): void {
		if (!this.isCurrent(state) || state.loading || !state.sessionFile || !state.session.hasDurableSessionFile())
			return;
		if (state.retryTimer) {
			if (!reset) return;
			clearTimeout(state.retryTimer);
			state.retryTimer = undefined;
		}
		state.retryTimer = setTimeout(() => {
			state.retryTimer = undefined;
			if (this.isCurrent(state) && state.session.hasDurableSessionFile()) this.hydrate(state);
		}, delayMs);
		state.retryTimer.unref?.();
	}

	private hydrate(state: HistoryState): void {
		if (!state.sessionFile || state.loading) return;
		state.loading = true;
		state.needsRefresh = false;
		const file = state.sessionFile;
		let updated = false;
		let retryDelayMs: number | undefined;
		let failure: { readonly error: unknown } | undefined;
		const load = (async () => {
			const reconcileRevision = state.revision;
			const roots = state.session.getStorageRoots();
			let projection: HistoricalAccountingProjection | undefined;
			if (!state.loaded) {
				projection = await readAccountingProjection(file, {
					exactSource: true,
					orchestrationHome: roots.orchestrationHome,
				});
				if (!projection && !this.hasAnyEvidence(state, roots, file)) {
					state.loaded = true;
					state.deferred = false;
					state.reconciledRevision = Math.max(state.reconciledRevision, reconcileRevision);
					if (!this.isCurrent(state)) return;
					state.failed = false;
					state.backoffMs = INITIAL_RETRY_BACKOFF_MS;
					this.recordReconciledUsage(state, file, state.entries, false);
					updated = true;
					return;
				}
			}
			projection ??= await reconcileSessionAccounting(roots, file);
			if (projection.sessionId !== state.sessionId)
				throw new Error("Accounting projection session identity changed.");
			state.loaded = true;
			state.deferred = false;
			state.reconciledRevision = Math.max(state.reconciledRevision, reconcileRevision);
			if (!this.isCurrent(state)) return;
			this.setProjection(state, projection);
			state.entries = projectHistoricalAccounting(state.session.getEntries(), projection);
			state.count = state.session.getEntryCount();
			state.failed = false;
			state.backoffMs = INITIAL_RETRY_BACKOFF_MS;
			this.recordReconciledUsage(state, file, state.entries);
			updated = true;
		})()
			.catch((error: unknown) => {
				if (error instanceof FileSnapshotChangedError) {
					if (!this.isCurrent(state)) {
						state.deferred = true;
						return;
					}
					const wasDeferred = state.deferred;
					state.loaded = true;
					state.deferred = true;
					state.failed = false;
					if (!wasDeferred) updated = true;
					retryDelayMs = state.backoffMs;
					state.backoffMs = Math.min(MAX_RETRY_BACKOFF_MS, state.backoffMs * 2);
				} else {
					if (!this.isCurrent(state)) return;
					state.loaded = true;
					state.deferred = false;
					state.failed = true;
					failure = { error };
				}
			})
			.finally(() => {
				// Told only once the load is over: a reader the failure wakes finds the history settled, not loading.
				state.loading = false;
				if (this.isCurrent(state)) {
					if (retryDelayMs !== undefined) this.scheduleDebounced(state, retryDelayMs, true);
					else if (state.needsRefresh) this.scheduleDebounced(state, LIVE_RECONCILE_DEBOUNCE_MS, true);
				}
				if (this.isCurrent(state) && updated) this.deps.onUpdated();
				if (failure && this.isCurrent(state)) this.deps.onError(failure.error);
			});
		this.loads.add(load);
		void load.finally(() => this.loads.delete(load));
	}
}
