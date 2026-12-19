/**
 * Session usage / cost / stats accounting, context-window usage, and session export.
 *
 * Owns spawned-usage ingestion and accounting memo lifetimes. Single source of truth for
 * "how much did this session and its spawned
 * subtree spend" (footer roll-up, print-mode child reporting), the daily cross-session totals, the
 * /context window estimate, and HTML/JSONL export of the current branch.
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Model, Usage } from "@caupulican/pi-ai";
import { calculateContextTokens, estimateContextTokens } from "../kernel/compaction/compaction.ts";
import { messageRevision } from "../kernel/message-revision.ts";
import type { SessionEntry } from "../kernel/session/session-entries.ts";
import { CURRENT_SESSION_VERSION, type SessionHeader, type SessionManager } from "../kernel/session/session-manager.ts";
import { LatestCompactionEntryScan } from "../kernel/session-entry-index.ts";
import type { SpawnedUsageOptions } from "../kernel/spawned-usage.ts";
import { FileSnapshotChangedError } from "../kernel/storage/bounded-file.ts";
import type { AgentMessage, AgentState } from "../kernel/types.ts";
import { addUsage, createEmptyUsage } from "../kernel/usage.ts";
import { theme } from "../presentation/theme-model.ts";
import { resolvePath } from "../utils/paths.ts";
import type { CompactionGateCheckStats, SessionStats } from "./agent-session-contracts.ts";
import { latestAssistantText } from "./context/message-text.ts";
import {
	accumulateCurrentSessionCostsFromEntries,
	type CurrentSessionCostAccumulator,
	computeSessionTaskAndModelMetrics,
	createCurrentSessionCostAccumulator,
	createSessionCostSummary,
	isTaskExecutionActive,
	projectPendingSemanticCost,
	type SessionCostSummary,
	type SessionTaskAndModelSummary,
	type TaskMetricsGoalInput,
	type TaskMetricsPlanInput,
} from "./cost/cost-summary.ts";
import {
	aggregateDailyUsageAsync,
	aggregateDailyUsageFromEntries,
	type DailyUsageTotals,
	type DailyUsageWindow,
	formatDailyUsageBreakdown,
	getLocalDayWindow,
} from "./cost/daily-usage.ts";
import { meteredUsageShare } from "./cost/metered-usage-share.ts";
import type { SpendBilling } from "./cost/request-spend-budget.ts";
import type { SemanticUsageProjection } from "./cost/semantic-usage-delivery.ts";
import { SessionAccountingHistory } from "./cost/session-accounting-history.ts";
import {
	aggregateCumulativeUsageFromSessionEntries,
	directSessionUsage,
	isBackgroundShare,
	type MeteredUsageShare,
	meteredCumulativeUsd,
	type SharesPastEntry,
	sharesPastEntry,
	usageRecordedBy,
	usageShareKey,
} from "./cost/session-usage.ts";
import {
	deliverSpawnedUsageReceipt,
	type SpawnedUsageReceiptDisposition,
	type SpawnedUsageReceiptOptions,
} from "./cost/spawned-usage-receipt.ts";
import { SPAWNED_USAGE_CUSTOM_TYPE, type SpawnedUsageReport, type SpawnedUsageTotals } from "./cost/usage-records.ts";
import { exportSessionToHtml, type ToolHtmlRenderer } from "./export-html/index.ts";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.ts";
import type { ContextUsage, ToolDefinition } from "./extensions/index.ts";
import type { TaskRuntimeProjection } from "./orchestration/task-runtime-state.ts";
import { writeJsonLinesSync } from "./session-jsonl-writer.ts";
import { stateFile } from "./storage/agent-paths.ts";
import { captureSessionBinding, isSessionBindingCurrent, type SessionBinding } from "./storage/session-snapshot.ts";
import {
	openSqliteStore,
	SESSION_USAGE_LEDGER_SCHEMA_VERSION,
	SessionUsageLedger,
	type SqliteStoreHandle,
} from "./storage/sqlite-store.ts";
import type { ToolArgumentValidationStats } from "./tool-recovery-stats.ts";
import { isNonNullObject, isRecordObject } from "./util/value-guards.ts";

export type { SpawnedUsageOptions };

/** A session's recorded cumulative usage, and whether its historical accounting is settled so the reading is all of it. */
export interface DurableUsageReading {
	readonly usage: Usage;
	readonly settled: boolean;
	/** Why it is not settled: its history still loading ("pending") or its load failed ("unavailable"; told by the session). */
	readonly history?: "pending" | "unavailable";
	/** The shares past the reader's last entry (`sharesPastEntry`), each read once by its `metered`; absent unasked. */
	readonly past?: SharesPastEntry;
	/** The usage the entries recorded by the time asked hold (`usageRecordedBy`); absent unasked. */
	readonly recordedBy?: Usage;
}

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface SessionAnalyticsSettingsSource {
	getTheme(): string | undefined;
}

/**
 * The sessions cross-session totals cover: every project's default directory under this session's own agent dir (the
 * parent of its default session dir, which may differ from the process-global agent dir), or only a custom session dir.
 */
export function usageScope(sessionManager: SessionManager): string {
	const sessionDir = sessionManager.getSessionDir();
	return sessionManager.usesDefaultSessionDir() ? dirname(sessionDir) : sessionDir;
}

export interface SessionAnalyticsDeps {
	getGoalState?(): TaskMetricsGoalInput | undefined;
	getTaskState?(): TaskMetricsPlanInput | undefined;
	isStreaming?(): boolean;
	/** Live agent state — assistant-message usage and message counts are read from here. */
	getState(): AgentState;
	/** All messages (agent state view) — used for context-window estimation and last-assistant text. */
	getMessages(): AgentMessage[];
	/** The session's usage changed: spawned usage was recorded, or a daily usage refresh settled. */
	onDailyUsageUpdated?(): void;
	isDisposed?(): boolean;
	onDailyUsageError?(error: unknown): void;
	/** Current session model — its context window bounds the /context estimate. */
	getModel(): Model<any> | undefined;
	/** Session log — entries feed spawned-usage roll-up, daily totals, branch export. */
	getSessionManager(): SessionManager;
	/**
	 * Paid System One usage the session's ledger does not carry yet. CURRENT (getCostSummary) and the cumulative rollup
	 * (getCumulativeUsage) count it, once by report id. getSessionStats does not: its tokens and cost sum the usage recorded
	 * on session entries (assistant and tool-result messages, which includes a worker lane's `systemone` tool-call result usage,
	 * and compaction and branch summaries) and the recorded rows of the root `systemone` tool's reviews, each once by report id.
	 * Other System One reviewer rows, history summary spend and spawned spend, pending or not, stay out of them.
	 */
	getPendingSemanticUsage(): SemanticUsageProjection;
	/** Settings — the export theme is read here. */
	getSettingsManager(): SessionAnalyticsSettingsSource;
	/** Resolve a tool definition for the HTML export's custom-tool renderer. */
	getToolDefinition(name: string): ToolDefinition | undefined;
	/** Sidecar recovery telemetry log; read on demand so turn handling never writes session custom entries. */
	getToolArgumentValidationStats(): ToolArgumentValidationStats;
	getCacheBreaks?(sessionId: string): SessionStats["cacheBreaks"];
	/** This session's real agent dir (may differ from the process-global default — see
	 * `AgentSessionConfig.agentDir`); HTML export's path-alias table lives under it. */
	getAgentDir(): string;
	/**
	 * Under ICM, where the running chat turn's own messages begin in `messages`; undefined outside ICM, between turns,
	 * and when the turn start does not resolve.
	 */
	getContinuousChatTurnStartIndex?(messages: readonly AgentMessage[]): number | undefined;
}

export class SessionAnalytics {
	private dailyRefresh: Promise<void> | undefined;
	private dailyRetryAfter = 0;
	/** All accounting memos belong to one append-only session lineage, not to its entry count. */
	private _accountingSession?: SessionBinding & {
		lastEntry: SessionEntry | undefined;
		entryCount: number;
	};
	/** Incremental aggregate over append-ordered session entries. */
	private _currentSessionCostCache?: {
		entryCount: number;
		projectionRevision: number;
		accumulator: CurrentSessionCostAccumulator;
	};
	/** Memoized daily usage totals with a short TTL, keyed by the resolved scope dir and local-day window. */
	private _dailyUsageCache?: {
		sessionDir: string;
		windowStartMs: number;
		windowEndMs: number;
		expiresAt: number;
		totals: DailyUsageTotals;
	};
	/** Memoized full cost summary. The footer renders on every streamed delta and keystroke, so
	 * rescanning a long session log there turns redraw into O(entries) work per frame. */
	private _costSummaryCache?: {
		entryCount: number;
		pendingRevision: number;
		dailyTotals: DailyUsageTotals;
		windowStartMs: number;
		windowEndMs: number;
		summary: SessionCostSummary;
	};
	private _taskMetricsCache?: {
		entryCount: number;
		goalKey: string;
		taskKey: string;
		streaming: boolean;
		computedAt: number;
		summary: SessionTaskAndModelSummary;
	};
	private _rawSpawnedReports?: { entryCount: number; entries: Map<string, string> };
	private readonly compaction = new LatestCompactionEntryScan();

	private readonly deps: SessionAnalyticsDeps;
	private readonly accountingHistory: SessionAccountingHistory;
	private usageLedgerHandle: SqliteStoreHandle | undefined;
	private usageLedger: SessionUsageLedger | undefined;
	private usageLedgerInitFailed = false;
	/** The metered part of each background share `getSpawnedMeteredUsd` read, fixed at its first reading, per session. */
	private _fixedBackgroundMetered: { readonly sessionId: string; readonly byShare: Map<string, number> } | undefined;

	constructor(deps: SessionAnalyticsDeps) {
		this.deps = deps;
		const usageLedger = this.ensureUsageLedger();
		this.accountingHistory = new SessionAccountingHistory({
			getSession: () => deps.getSessionManager(),
			isDisposed: () => deps.isDisposed?.() ?? false,
			...(usageLedger ? { usageLedger } : {}),
			onUpdated: () => {
				this._currentSessionCostCache = undefined;
				this._costSummaryCache = undefined;
				this._taskMetricsCache = undefined;
				this._dailyUsageCache = undefined;
				deps.onDailyUsageUpdated?.();
			},
			onError: (error) => {
				this._costSummaryCache = undefined;
				deps.onDailyUsageError?.(error);
				deps.onDailyUsageUpdated?.();
			},
		});
	}

	private ensureUsageLedger(): SessionUsageLedger | undefined {
		if (this.usageLedger) return this.usageLedger;
		if (this.usageLedgerInitFailed || this.deps.isDisposed?.()) return undefined;
		try {
			const agentDir = this.deps.getAgentDir();
			if (!agentDir) return undefined;
			const handle = openSqliteStore({
				databasePath: stateFile(agentDir, "session-usage-ledger.sqlite"),
				schemaVersion: SESSION_USAGE_LEDGER_SCHEMA_VERSION,
			});
			this.usageLedgerHandle = handle;
			this.usageLedger = new SessionUsageLedger(handle.database);
			return this.usageLedger;
		} catch {
			// Read-only or unavailable state directory: fall back to JSONL scans seamlessly.
			this.usageLedgerInitFailed = true;
			return undefined;
		}
	}

	private getAccountingEntries(): readonly SessionEntry[] {
		this.getAccountingSession();
		return this.accountingHistory.entries();
	}

	/** Resolves once the accounting history's load in flight, if any, has finished and released the session file. */
	dispose(): Promise<void> {
		return this.accountingHistory.close().finally(() => {
			this.usageLedgerHandle?.close();
			this.usageLedgerHandle = undefined;
			this.usageLedger = undefined;
		});
	}

	getSessionStats(): SessionStats {
		let userMessages = 0;
		let assistantMessages = 0;
		let toolResults = 0;
		let totalMessages = 0;
		let toolCalls = 0;
		const usage = createEmptyUsage();
		// Explicit root tool and maintenance charges replace their inline usage; each receipt counts once.
		const toolReportIds = new Set<string>();

		for (const entry of this.getAccountingEntries()) {
			const entryUsage = directSessionUsage(entry, toolReportIds);
			if (entryUsage) addUsage(usage, entryUsage);
			if (entry.type !== "message") continue;
			totalMessages++;
			const message = entry.message;
			if (message.role === "user") {
				userMessages++;
			} else if (message.role === "toolResult") {
				toolResults++;
			} else if (message.role === "assistant") {
				assistantMessages++;
				const assistantMsg = message;
				toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
			}
		}

		const toolArgumentValidation = this.deps.getToolArgumentValidationStats();
		const compactionGates = this.getCompactionGateStats();
		const sessionId = this.deps.getSessionManager().getSessionId();
		let cacheBreaks: SessionStats["cacheBreaks"];
		try {
			cacheBreaks = this.deps.getCacheBreaks?.(sessionId);
		} catch {
			// A missing or busy diagnostics ledger cannot invalidate recorded usage.
		}

		return {
			sessionFile: this.deps.getSessionManager().getSessionFile(),
			sessionId,
			...(cacheBreaks && { cacheBreaks }),
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages,
			tokens: {
				input: usage.input,
				output: usage.output,
				cacheRead: usage.cacheRead,
				cacheWrite: usage.cacheWrite,
				total: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
			},
			cost: usage.cost.total,
			contextUsage: this.getContextUsage(),
			toolArgumentValidation,
			compactionGates,
		};
	}

	getCompactionGateStats(): SessionStats["compactionGates"] {
		let gateFailures = 0;
		let deterministicGapFills = 0;
		let compactionsWithGateFailures = 0;
		const checks = new Map<string, CompactionGateCheckStats>();
		for (const entry of this.deps.getSessionManager().getEntries()) {
			if (entry.type !== "compaction") continue;
			const details = entry.details;
			if (!isNonNullObject(details)) continue;
			const rawGateFailures = details.verificationGateFailures;
			const rawGapFills = details.deterministicGapFills;
			const rawChecks = details.verificationGateChecks;
			const entryGateFailures =
				typeof rawGateFailures === "number" && Number.isFinite(rawGateFailures) ? rawGateFailures : 0;
			const entryGapFills = typeof rawGapFills === "number" && Number.isFinite(rawGapFills) ? rawGapFills : 0;
			gateFailures += entryGateFailures;
			deterministicGapFills += entryGapFills;
			if (entryGateFailures > 0) compactionsWithGateFailures++;
			if (isRecordObject(rawChecks)) {
				for (const [check, stats] of Object.entries(rawChecks)) {
					if (!isRecordObject(stats)) continue;
					const failures = stats.failures;
					if (typeof failures !== "number" || !Number.isFinite(failures) || failures <= 0) continue;
					const current = checks.get(check) ?? { failures: 0 };
					current.failures += failures;
					if (typeof stats.minScore === "number" && Number.isFinite(stats.minScore)) {
						current.minScore = Math.min(current.minScore ?? stats.minScore, stats.minScore);
					}
					if (typeof stats.maxScore === "number" && Number.isFinite(stats.maxScore)) {
						current.maxScore = Math.max(current.maxScore ?? stats.maxScore, stats.maxScore);
					}
					if (typeof stats.threshold === "number" && Number.isFinite(stats.threshold)) {
						current.threshold = stats.threshold;
					}
					if (stats.comparator === "minimum" || stats.comparator === "maximum") {
						current.comparator = stats.comparator;
					}
					checks.set(check, current);
				}
			}
		}
		return { gateFailures, deterministicGapFills, compactionsWithGateFailures, checks: Object.fromEntries(checks) };
	}

	/**
	 * Cumulative usage (full breakdown) for this session's entire spawn subtree: its own
	 * direct assistant, tool and summary charges PLUS every `spawned_usage` report it has rolled up. Single source of
	 * truth for "how much did this session and everything it spawned spend" — used by print-mode
	 * to emit a child's total so a spawner can roll it up via {@link addSpawnedUsage}.
	 *
	 * Including the `spawned_usage` reports is what keeps the single-hop invariant intact: a child
	 * that itself spawned grandchildren must report own + sub-usage in one number, or the parent
	 * silently under-counts the grandchildren.
	 */
	getCumulativeUsage(): Usage {
		const pending = this.deps.getPendingSemanticUsage();
		return aggregateCumulativeUsageFromSessionEntries(
			this.getAccountingEntries(),
			pending.reports,
			pending.overflow?.usage,
		);
	}

	/**
	 * The cumulative usage the session's ledger holds (`getCumulativeUsage` without the paid System One usage not recorded
	 * yet): what a charge of the session's spend reads, so it covers recorded usage only. Until the historical accounting
	 * has loaded, or when its load failed, it may read less than the session spent: `settled` says it is all of it. With
	 * `metered`, the reading carries the cost and metered part of the shares the entries after `metered.afterEntryId` hold
	 * (`sharesPastEntry`), read from the same records: a charge fixes each share's metered part once, when it first counts.
	 * With `recordedBy`, it carries the usage the entries recorded by then hold (`usageRecordedBy`).
	 */
	getDurableCumulativeUsage(
		metered?: {
			readonly share: MeteredUsageShare;
			readonly afterEntryId: string | undefined;
		},
		recordedBy?: number,
	): DurableUsageReading {
		const entries = this.getAccountingEntries();
		const usage = aggregateCumulativeUsageFromSessionEntries(entries);
		const settled = this.accountingHistory.settled();
		const history = settled ? undefined : this.accountingHistory.status();
		return {
			usage,
			settled,
			...(history ? { history } : {}),
			...(metered ? { past: sharesPastEntry(entries, metered.share, metered.afterEntryId) } : {}),
			...(recordedBy !== undefined ? { recordedBy: usageRecordedBy(entries, recordedBy) } : {}),
		};
	}

	/**
	 * Record usage spent by a spawned/subagent session so the footer can roll it into the
	 * displayed cost. Persisted as a `CustomEntry` (`customType: "spawned_usage"`, Model A) so
	 * it survives reload and is reconstructed exactly like main usage; a new/forked session
	 * starts fresh because it owns a new log file.
	 *
	 * Idempotent on `opts.reportId`: a re-report (retry, duplicate `agent_end`) with a
	 * previously-seen id is ignored, so cost cannot be double-counted. Honors the single-hop
	 * invariant documented on {@link SpawnedUsageReport}.
	 *
	 * @returns the id of the entry that holds the report: the one appended, or for a report id already recorded the entry
	 * that recorded it first (found through the report-id index, never a scan).
	 */
	addSpawnedUsage(usage: Usage, opts?: SpawnedUsageOptions): string | undefined {
		const reportId = opts?.reportId;
		const held = reportId === undefined ? undefined : this.getRawSpawnedReportEntries().get(reportId);
		if (held !== undefined) return held;
		const report: SpawnedUsageReport = {
			usage,
			usageComponents: opts?.usageComponents,
			label: opts?.label,
			sourceSessionId: opts?.sourceSessionId,
			sourceInstance: opts?.sourceInstance,
			provider: opts?.provider,
			model: opts?.model,
			goalId: opts?.goalId,
			from: opts?.from,
			through: opts?.through,
			recordedAt: opts?.recordedAt,
			meteredUsd: opts?.meteredUsd,
			ranOn: opts?.ranOn,
			reportId,
		};
		const entryId = this.deps.getSessionManager().appendCustomEntry(SPAWNED_USAGE_CUSTOM_TYPE, report);
		if (reportId) this.getRawSpawnedReportEntries();
		// The session's usage grew: its views redraw, and a bot's host charges what its session spent (`BotTurnAccounting`).
		this.deps.onDailyUsageUpdated?.();
		return entryId;
	}

	/**
	 * Deliver an immutable outbox receipt through the existing spawned-usage ledger. Only a matching
	 * record read back from the owning parent's file permits the sender to discard its receipt.
	 * New sessions buffer entries before their first assistant; successful append alone is insufficient.
	 */
	createSpawnedUsageReceiptPort(isCurrent: () => boolean): {
		isCurrent(): boolean;
		deliver(usage: Usage, options: SpawnedUsageReceiptOptions): SpawnedUsageReceiptDisposition;
	} {
		return {
			isCurrent,
			deliver: (usage, options) => {
				if (!isCurrent()) return "foreign_session";
				return deliverSpawnedUsageReceipt(this.deps.getSessionManager(), this, usage, options);
			},
		};
	}

	private getAccountingSession() {
		const sessionManager = this.deps.getSessionManager();
		const entryCount = sessionManager.getEntryCount?.() ?? sessionManager.getEntries().length;
		const previous = this._accountingSession;
		const sameLineage =
			previous &&
			isSessionBindingCurrent(sessionManager, previous) &&
			entryCount >= previous.entryCount &&
			(!previous.lastEntry ||
				(sessionManager.getEntry ? sessionManager.getEntry(previous.lastEntry.id) === previous.lastEntry : true));
		if (!sameLineage) {
			this.accountingHistory.reset();
			this._rawSpawnedReports = undefined;
			this._currentSessionCostCache = undefined;
			this._dailyUsageCache = undefined;
			this._costSummaryCache = undefined;
			this._taskMetricsCache = undefined;
		}
		if (sameLineage && entryCount === previous.entryCount) return previous;
		const tail =
			entryCount > 0
				? (sessionManager.getEntriesSince?.(entryCount - 1) ?? sessionManager.getEntries()).at(-1)
				: undefined;
		this._accountingSession = { ...captureSessionBinding(sessionManager), entryCount, lastEntry: tail };
		return this._accountingSession;
	}

	/**
	 * The entry that first recorded each spawned report id in the session's own transcript. Physical append idempotency must
	 * not consult recovered or virtual accounting rows.
	 */
	private getRawSpawnedReportEntries(): ReadonlyMap<string, string> {
		const { session, entryCount: count } = this.getAccountingSession();
		const index = this._rawSpawnedReports ?? { entryCount: 0, entries: new Map<string, string>() };
		for (const entry of session.getEntriesSince(index.entryCount)) {
			if (entry.type !== "custom" || entry.customType !== SPAWNED_USAGE_CUSTOM_TYPE) continue;
			const report = entry.data as SpawnedUsageReport | undefined;
			if (report?.reportId && !index.entries.has(report.reportId)) index.entries.set(report.reportId, entry.id);
		}
		index.entryCount = count;
		this._rawSpawnedReports = index;
		return index.entries;
	}

	private getCurrentSessionCostTotals(): CurrentSessionCostAccumulator {
		const { session: sessionManager, entryCount } = this.getAccountingSession();
		const entries = this.accountingHistory.entries();
		const projectionRevision = this.accountingHistory.projectionRevision();
		let cache = this._currentSessionCostCache;
		const getEntriesSince = sessionManager.getEntriesSince?.bind(sessionManager);
		if (
			!cache ||
			entryCount < cache.entryCount ||
			!getEntriesSince ||
			cache.projectionRevision !== projectionRevision
		) {
			cache = {
				entryCount,
				projectionRevision,
				accumulator: accumulateCurrentSessionCostsFromEntries(createCurrentSessionCostAccumulator(), entries),
			};
			this._currentSessionCostCache = cache;
		} else if (entryCount > cache.entryCount) {
			const appended = getEntriesSince(cache.entryCount);
			if (
				!this.accountingHistory.hasProjection() ||
				(!this.accountingHistory.hasPendingReports() && !this.accountingHistory.touchesProjection(appended))
			) {
				accumulateCurrentSessionCostsFromEntries(cache.accumulator, appended);
				cache.entryCount = entryCount;
			} else {
				cache = {
					entryCount,
					projectionRevision,
					accumulator: accumulateCurrentSessionCostsFromEntries(createCurrentSessionCostAccumulator(), entries),
				};
				this._currentSessionCostCache = cache;
			}
		}
		return cache.accumulator;
	}

	/**
	 * Aggregate all recorded spawned-usage reports (see {@link addSpawnedUsage}). The append-ordered
	 * accumulator processes only new entries, so repeated turns do not rescan the full session.
	 */
	getSpawnedUsage(): SpawnedUsageTotals {
		// The same pending projection as CURRENT: background spend /context reads is never below it (the cost guard reads its
		// metered part, getSpawnedMeteredUsd).
		const pending = this.deps.getPendingSemanticUsage();
		const totals = projectPendingSemanticCost(this.getCurrentSessionCostTotals(), pending.reports, pending.overflow);
		return { cost: totals.subagentCost, reports: totals.subagentReports };
	}

	/**
	 * The metered (API) part of the background spend {@link getSpawnedUsage} totals (spawned reports, usage receipts, history
	 * summaries and their journal's overflow, held reports included), in dollars, read share by share as every dollar
	 * ceiling reads spend (`meteredUsageShare`): `billing` the models' billing, `workers` the session's worker attempts.
	 * Each share's metered part is fixed at its first reading in this process (`usageShareKey`), so a share is never read
	 * again under the models and billing of a later reading (a subscription logged in or out): the guard's turn baseline
	 * and its later readings differ by the shares new since. The journal's overflow, which names no share, is read as it is.
	 */
	getSpawnedMeteredUsd(
		billing: SpendBilling,
		workers: { getTaskRuntimeSnapshot(): TaskRuntimeProjection | undefined },
	): number {
		const sessionId = this.deps.getSessionManager().getSessionId();
		const metered = meteredUsageShare({
			billing,
			sessionId,
			snapshot: workers.getTaskRuntimeSnapshot(),
			ownModel: this.deps.getModel(),
		});
		let fixed = this._fixedBackgroundMetered;
		if (fixed?.sessionId !== sessionId) {
			fixed = { sessionId, byShare: new Map() };
			this._fixedBackgroundMetered = fixed;
		}
		const { byShare } = fixed;
		const pending = this.deps.getPendingSemanticUsage();
		return meteredCumulativeUsd(
			this.getAccountingEntries(),
			(usage, share) => {
				if (!isBackgroundShare(share)) return 0;
				const key = usageShareKey(share);
				const held = key === undefined ? undefined : byShare.get(key);
				if (held !== undefined) return held;
				const usd = metered(usage, share);
				if (key !== undefined) byShare.set(key, usd);
				return usd;
			},
			pending.reports,
			pending.overflow?.usage,
		);
	}

	getCostSummary(now = new Date()): SessionCostSummary {
		const { entryCount } = this.getAccountingSession();
		const window = getLocalDayWindow(now);
		const dailyTotals = this.getDailyUsageTotals(now);
		const pending = this.deps.getPendingSemanticUsage();
		const accountingStatus = this.accountingHistory.status();
		const cached = this._costSummaryCache;
		if (
			cached?.entryCount === entryCount &&
			cached.summary.accountingStatus === accountingStatus &&
			cached.summary.usageAccountingIncomplete === pending.uncertain &&
			cached.pendingRevision === pending.revision &&
			cached.dailyTotals === dailyTotals &&
			cached.summary.todayPending === dailyTotals.pending &&
			cached.windowStartMs === window.startMs &&
			cached.windowEndMs === window.endMs
		) {
			return cached.summary;
		}
		const totals = this.getCurrentSessionCostTotals();
		const summary = createSessionCostSummary({
			currentTotals: projectPendingSemanticCost(totals, pending.reports, pending.overflow),
			dailyTotals,
			todayWindow: window,
		});
		if (pending.unresolved) summary.unresolvedUsageRequests = pending.unresolved;
		if (pending.uncertain) summary.usageAccountingIncomplete = true;
		summary.sessionTokens = { ...totals.directTokens };
		summary.accountingStatus = accountingStatus;
		this._costSummaryCache = {
			entryCount,
			pendingRevision: pending.revision,
			dailyTotals,
			windowStartMs: window.startMs,
			windowEndMs: window.endMs,
			summary,
		};
		return summary;
	}

	getTaskAndModelMetrics(
		options: {
			goalState?: TaskMetricsGoalInput;
			taskState?: TaskMetricsPlanInput;
			isStreaming?: boolean;
			nowMs?: number;
		} = {},
	): SessionTaskAndModelSummary {
		options = {
			goalState: this.deps.getGoalState?.(),
			taskState: this.deps.getTaskState?.(),
			isStreaming: this.deps.isStreaming?.(),
			...options,
		};
		const { entryCount } = this.getAccountingSession();
		const nowMs = options.nowMs ?? Date.now();
		const goal = options.goalState;
		const goalKey = goal
			? `${goal.goalId}:${goal.revision ?? 0}:${goal.status}:${goal.updatedAt}:${goal.continuationWallClockMs ?? 0}:${goal.continuationTurnsUsed ?? 0}`
			: "none";
		const plan = options.taskState;
		const doneSteps = plan ? plan.steps.filter((s) => s.status === "completed").length : 0;
		const taskKey = plan
			? `${plan.steps.length}:${doneSteps}:${plan.archive.completed}:${plan.archive.cancelled}`
			: "none";
		const streaming = options.isStreaming === true;
		const cached = this._taskMetricsCache;
		if (
			cached &&
			cached.entryCount === entryCount &&
			cached.goalKey === goalKey &&
			cached.taskKey === taskKey &&
			cached.streaming === streaming
		) {
			const current = cached.summary.currentTask;
			if (!current || !isTaskExecutionActive(current.status)) return cached.summary;
			const elapsed = Math.max(0, nowMs - cached.computedAt);
			const projected = {
				...current,
				wallMs: current.wallMs + elapsed,
				activeMs: current.activeMs + (current.timingEstimated && streaming ? elapsed : 0),
			};
			return {
				...cached.summary,
				currentTask: projected,
				tasks: cached.summary.tasks.map((task) => (task === current ? projected : task)),
			};
		}
		const summary = computeSessionTaskAndModelMetrics({
			entries: this.accountingHistory.entries(),
			goalState: options.goalState,
			taskState: options.taskState,
			isStreaming: options.isStreaming,
			nowMs,
		});
		this._taskMetricsCache = {
			entryCount,
			goalKey,
			taskKey,
			streaming,
			computedAt: nowMs,
			summary,
		};
		return summary;
	}

	getDailyUsageTotals(now = new Date()): DailyUsageTotals {
		const binding = this.getAccountingSession();
		const { session: sessionManager, sessionFile } = binding;
		const scope = usageScope(sessionManager);
		const nowMs = now.getTime();
		const window = getLocalDayWindow(now);
		const previous = this._dailyUsageCache;
		const sameWindow =
			previous?.sessionDir === scope &&
			previous.windowStartMs === window.startMs &&
			previous.windowEndMs === window.endMs;
		if (sameWindow && (previous.expiresAt > nowMs || this.dailyRefresh || nowMs < this.dailyRetryAfter))
			return previous.totals;
		const liveSession = sessionFile
			? { filePath: sessionFile, entries: this.accountingHistory.entries() }
			: undefined;
		if (!sameWindow) this.dailyRetryAfter = 0;
		const projection = sameWindow
			? previous
			: {
					sessionDir: scope,
					windowStartMs: window.startMs,
					windowEndMs: window.endMs,
					expiresAt: 0,
					totals: aggregateDailyUsageFromEntries(liveSession?.entries ?? [], window),
				};
		this._dailyUsageCache = projection;
		const totals = projection.totals;
		totals.pending = true;
		if (!this.dailyRefresh && nowMs >= this.dailyRetryAfter) {
			const refreshIsCurrent = () =>
				!this.deps.isDisposed?.() &&
				isSessionBindingCurrent(this.deps.getSessionManager(), binding) &&
				this._dailyUsageCache === projection;
			this.dailyRefresh = aggregateDailyUsageAsync(
				scope,
				sessionManager.usesDefaultSessionDir(),
				window,
				liveSession,
				undefined,
				this.ensureUsageLedger(),
			)
				.then((refreshed) => {
					if (!refreshIsCurrent()) return;
					this._dailyUsageCache = {
						...projection,
						expiresAt: Math.min(Date.now() + 10_000, window.endMs),
						totals: refreshed,
					};
					this.deps.onDailyUsageUpdated?.();
				})
				.catch((error: unknown) => {
					if (!refreshIsCurrent()) return;
					this.dailyRetryAfter = Date.now() + 10_000;
					if (!(error instanceof FileSnapshotChangedError)) this.deps.onDailyUsageError?.(error);
				})
				.finally(() => {
					this.dailyRefresh = undefined;
					// A newer projection waited for this slot; let it start without another keystroke.
					if (
						!this.deps.isDisposed?.() &&
						this._dailyUsageCache !== projection &&
						this._dailyUsageCache?.totals.pending
					)
						this.deps.onDailyUsageUpdated?.();
				});
		}

		return totals;
	}

	getDailyUsageBreakdown(formatLabel?: (label: string) => string, now = new Date()): string {
		return formatDailyUsageBreakdown(this.getDailyUsageTotals(now), formatLabel);
	}

	/**
	 * Spend and proactive wakes inside `window` across the sessions the daily totals cover, counting this session's held
	 * paid receipts its ledger does not carry yet. Uncached: an admission decision reads current evidence, and the
	 * aggregator's per-file cache keeps the rescan of unchanged files cheap.
	 */
	aggregateUsageWindow(window: DailyUsageWindow): Promise<DailyUsageTotals> {
		const { session: sessionManager, sessionFile } = this.getAccountingSession();
		const entries = this.accountingHistory.entries();
		const pending = this.deps.getPendingSemanticUsage().reports;
		if (!sessionFile) return Promise.resolve(aggregateDailyUsageFromEntries(entries, window, pending));
		return aggregateDailyUsageAsync(
			usageScope(sessionManager),
			sessionManager.usesDefaultSessionDir(),
			window,
			{ filePath: sessionFile, entries },
			pending,
			this.ensureUsageLedger(),
		);
	}

	private _contextUsageCache?: {
		messages: readonly AgentMessage[];
		revision: number;
		estimate: ReturnType<typeof estimateContextTokens>;
	};

	getContextUsage(): ContextUsage | undefined {
		const model = this.deps.getModel();
		if (!model) return undefined;

		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;

		// After compaction, the last assistant usage reflects pre-compaction context size.
		// Walk backward only to the nearest compaction instead of rebuilding the whole branch on
		// every footer invalidation; the distance is bounded by the live post-compaction context.
		const { checkpoint, usage } = this.compaction.find(this.deps.getSessionManager());
		if (checkpoint && !(usage && calculateContextTokens(usage) > 0)) {
			return { tokens: null, contextWindow, percent: null };
		}

		const messages = this.deps.getMessages();
		const revision = messageRevision(messages);
		const cached = this._contextUsageCache;
		const estimate =
			revision !== undefined && cached?.messages === messages && cached.revision === revision
				? cached.estimate
				: estimateContextTokens(messages);
		this._contextUsageCache = revision === undefined ? undefined : { messages, revision, estimate };

		// Under ICM a turn's requests carry only that turn after its chat view: usage recorded before the turn start
		// measured an earlier turn's request, so until this turn's first response the size is unknown, as after compaction.
		const turnStart = this.deps.getContinuousChatTurnStartIndex?.(messages);
		if (turnStart !== undefined && (estimate.lastUsageIndex === null || estimate.lastUsageIndex < turnStart)) {
			return { tokens: null, contextWindow, percent: null };
		}
		const percent = (estimate.tokens / contextWindow) * 100;

		return {
			tokens: estimate.tokens,
			contextWindow,
			percent,
		};
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string): Promise<string> {
		const sessionManager = this.deps.getSessionManager();
		const themeName = this.deps.getSettingsManager().getTheme();

		// Create tool renderer if we have an extension runner (for custom tool HTML rendering)
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolDefinition: (name) => this.deps.getToolDefinition(name),
			theme,
			cwd: sessionManager.getCwd(),
		});

		return await exportSessionToHtml(sessionManager, this.deps.getState(), {
			outputPath,
			themeName,
			toolRenderer,
			agentDir: this.deps.getAgentDir(),
		});
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		const sessionManager = this.deps.getSessionManager();
		const filePath = resolvePath(
			outputPath ?? `session-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`,
			process.cwd(),
		);
		mkdirSync(dirname(filePath), { recursive: true });
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: sessionManager.getSessionId(),
			timestamp: new Date().toISOString(),
			cwd: sessionManager.getCwd(),
		};

		const branchEntries = sessionManager.getBranch();
		function* linearizedEntries(): Generator<SessionHeader | SessionEntry> {
			yield header;
			let prevId: string | null = null;
			for (const entry of branchEntries) {
				yield { ...entry, parentId: prevId };
				prevId = entry.id;
			}
		}
		writeJsonLinesSync(filePath, linearizedEntries());
		return filePath;
	}

	/**
	 * Get text content of last assistant message.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists
	 */
	getLastAssistantText(): string | undefined {
		return latestAssistantText(this.deps.getMessages());
	}
}
