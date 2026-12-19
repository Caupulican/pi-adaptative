import { relative, sep } from "node:path";
import { type Component, RenderRevision, truncateToWidth, visibleWidth } from "@caupulican/pi-tui";
import type { AgentSession } from "../../../core/agent-session.ts";
import { formatFooterCostParts } from "../../../core/cost/cost-summary.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import type { ModelRegistry } from "../../../core/models/model-registry.ts";
import type { SettingsManager } from "../../../core/settings/settings-manager.ts";
import { getFastModeStatus } from "../../../kernel/fast-mode.ts";
import type { ReadonlyFooterDataProvider } from "../../../kernel/footer-data-contract.ts";
import { messageContentEpoch, messageRevision } from "../../../kernel/message-revision.ts";
import type { SessionManager } from "../../../kernel/node.ts";
import { isRelativeContained } from "../../../kernel/utils/paths.ts";
import { theme } from "../../../presentation/theme-model.ts";
import { isOfflineModeEnabled } from "../../../utils/managed-tool-policy.ts";
import { formatExtensionStatuses, sanitizeStatusText } from "./footer-status-text.ts";
import { type SelfCompactionGauge, selfCompactionGauge } from "./self-compaction-gauge.ts";

/**
 * Format token counts for compact footer display.
 */
export function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

export function styleFastBadge(label: string): string {
	return theme.bg("selectedBg", theme.bold(theme.fg("accent", label)));
}

/** Shared cache readings and countdown for the footer and both status bars. */
export function footerCacheStatus(hitPercent?: number, remainingMs?: number) {
	const percent =
		hitPercent !== undefined && Number.isFinite(hitPercent)
			? Math.max(0, Math.min(100, Math.round(hitPercent)))
			: undefined;
	const known = remainingMs !== undefined && Number.isFinite(remainingMs);
	const live = known && remainingMs > 0;
	const seconds = live ? Math.ceil(remainingMs / 1000) : undefined;
	return {
		percent,
		hitText: percent !== undefined ? interfaceText().frame.footer.cacheHitRate(percent) : undefined,
		clock:
			seconds !== undefined
				? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
				: known
					? interfaceText().frame.operator.cacheCold
					: undefined,
		live,
		expiring: live && remainingMs < 60_000,
	};
}

export function formatCwdForFooter(cwd: string, home: string | undefined): string {
	if (!home) return cwd;

	const relativeToHome = relative(home, cwd);
	if (!isRelativeContained(relativeToHome)) return cwd;
	return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

/** The session-scoped services the footer reads; the host that built the session supplies them. */
export interface FooterServices {
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;
	readonly modelRegistry: Pick<ModelRegistry, "isUsingSubscription">;
}

/**
 * Footer component that shows pwd, token stats, and context usage.
 * Computes token/context stats from session, gets git branch and extension statuses from provider.
 */
type FooterUsageSnapshot = {
	entryCount: number;
	messageCount: number;
	totalInput: number;
	totalOutput: number;
	totalCacheRead: number;
	totalCacheWrite: number;
	contextUsage: ReturnType<AgentSession["getContextUsage"]>;
	gauge: SelfCompactionGauge | null;
};

type CacheUsageSample = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
};

function hasCacheInputUsage(usage: CacheUsageSample | undefined): usage is CacheUsageSample {
	return usage !== undefined && usage.input + usage.cacheRead + usage.cacheWrite > 0;
}

type FooterCacheHitCache = {
	includePersisted: boolean;
	sessionManager: SessionManager;
	leafId: string | null | undefined;
	messagesRevision: number;
	contentEpoch: number;
	messages: unknown;
	messageCount: number;
	lastMessage: unknown;
	lastUsage: CacheUsageSample | undefined;
	lastInput: number;
	lastCacheRead: number;
	lastCacheWrite: number;
	resolvedUsage: CacheUsageSample | undefined;
	resolvedInput: number;
	resolvedCacheRead: number;
	resolvedCacheWrite: number;
	entryCount: number;
	value: number | undefined;
};

export class FooterComponent implements Component {
	private readonly revision = new RenderRevision();

	get renderRevision(): number {
		if (this.operatorFooter && !this.diagnosticsMode) return this.revision.read([false]);
		const state = this.session.state;
		const manager = this.services.sessionManager;
		const usingSubscription = state.model ? this.services.modelRegistry.isUsingSubscription(state.model) : false;
		const guard = this.session.getLastCostGuardDecision?.();
		return this.revision.read([
			state.model,
			state.thinkingLevel,
			this.compact,
			this.session.autoCompactionEnabled,
			this.getUsageSnapshot(state.messages?.length ?? 0),
			this.cacheHitPercent(true),
			...formatFooterCostParts(this.session.getCostSummary(), 3, { subscription: usingSubscription }),
			this.services.settingsManager.getCostGuardSettings().enabled,
			guard?.over,
			guard?.estUsd,
			interfaceText().frame.footer,
			theme.fg("dim", "x"),
			this.fastModeEnabled(),
			this.footerData.getAvailableProviderCount(),
			manager.getCwd(),
			manager.getSessionName(),
			process.env.HOME || process.env.USERPROFILE,
			this.footerData.getGitBranch(),
			this.footerData.getAutonomyStatus(),
			...Array.from(this.footerData.getExtensionStatuses()).flat(),
		]);
	}

	/** One status row when the width allows (Workbench); otherwise the classic stacked rows. */
	private compact = false;
	private operatorFooter = false;
	private diagnosticsMode = false;
	private session: AgentSession;
	private services: FooterServices;
	private footerData: ReadonlyFooterDataProvider;
	private usageSnapshot?: FooterUsageSnapshot;
	private cumulativeUsage?: Omit<FooterUsageSnapshot, "messageCount" | "contextUsage" | "gauge">;
	private cacheHitCache?: FooterCacheHitCache;
	private persistedCacheUsage?: {
		sessionManager: SessionManager;
		entryCount: number;
		leafId: string | null | undefined;
		usage?: CacheUsageSample;
	};

	constructor(session: AgentSession, services: FooterServices, footerData: ReadonlyFooterDataProvider) {
		this.session = session;
		this.services = services;
		this.footerData = footerData;
	}

	setSession(session: AgentSession, services: FooterServices): void {
		this.revision.invalidate();
		this.session = session;
		this.services = services;
		this.usageSnapshot = undefined;
		this.cumulativeUsage = undefined;
		this.cacheHitCache = undefined;
		this.persistedCacheUsage = undefined;
	}

	setCompact(compact: boolean): void {
		this.compact = compact;
	}

	setOperatorFooter(enabled: boolean): void {
		this.operatorFooter = enabled;
	}

	setDiagnosticsMode(enabled: boolean): void {
		this.diagnosticsMode = enabled;
	}

	isDiagnosticsMode(): boolean {
		return this.diagnosticsMode;
	}

	/**
	 * Invalidate cached footer stats when session state changes.
	 */
	invalidate(): void {
		this.revision.invalidate();
		this.usageSnapshot = undefined;
		this.cacheHitCache = undefined;
		this.persistedCacheUsage = undefined;
	}

	/**
	 * Clean up resources.
	 * Git watcher cleanup now handled by provider.
	 */
	dispose(): void {
		// Git watcher cleanup handled by provider
	}

	private getSessionEntryCount(): number {
		const sessionManager = this.services.sessionManager as SessionManager & {
			getEntryCount?: () => number;
		};
		return sessionManager.getEntryCount?.() ?? sessionManager.getEntries().length;
	}

	private getUsageSnapshot(messageCount: number): FooterUsageSnapshot {
		const entryCount = this.getSessionEntryCount();
		const cached = this.usageSnapshot;
		if (cached && cached.entryCount === entryCount && cached.messageCount === messageCount) {
			return cached;
		}

		// Session entries are append ordered. Reuse accumulated totals and process only the delta;
		// invalidating footer layout/context state must not force a full history scan.
		const previous = this.cumulativeUsage;
		const incrementalSessionManager = this.services.sessionManager as unknown as {
			getEntriesSince?: (startIndex: number) => ReturnType<SessionManager["getEntries"]>;
		};
		const canExtend = previous !== undefined && entryCount >= previous.entryCount;
		let totalInput = canExtend ? previous.totalInput : 0;
		let totalOutput = canExtend ? previous.totalOutput : 0;
		let totalCacheRead = canExtend ? previous.totalCacheRead : 0;
		let totalCacheWrite = canExtend ? previous.totalCacheWrite : 0;

		const entries =
			canExtend && incrementalSessionManager.getEntriesSince
				? incrementalSessionManager.getEntriesSince(previous.entryCount)
				: this.services.sessionManager.getEntries();
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const usage = entry.message.usage;
			if (!usage) continue;
			totalInput += usage.input;
			totalOutput += usage.output;
			totalCacheRead += usage.cacheRead;
			totalCacheWrite += usage.cacheWrite;
		}

		this.cumulativeUsage = {
			entryCount,
			totalInput,
			totalOutput,
			totalCacheRead,
			totalCacheWrite,
		};
		const snapshot: FooterUsageSnapshot = {
			...this.cumulativeUsage,
			messageCount,
			// Calculate context usage from session (handles compaction correctly).
			// After compaction, tokens are unknown until the next LLM response.
			contextUsage: this.session.getContextUsage(),
			gauge: selfCompactionGauge(this.session.getSelfCompactionView()),
		};
		this.usageSnapshot = snapshot;
		return snapshot;
	}

	fastModeEnabled(): boolean {
		return getFastModeStatus({
			model: this.session.model,
			settingsManager: this.services.settingsManager,
			getFastModeCatalog: (model) => this.session.getFastModeCatalog(model),
		}).enabled;
	}

	cacheHitPercent(includePersisted = false): number | undefined {
		const messages = this.session.state.messages;
		const messageCount = messages?.length ?? 0;
		const lastMessage = messageCount > 0 ? messages[messageCount - 1] : undefined;
		const lastUsage = lastMessage?.role === "assistant" ? lastMessage.usage : undefined;
		const lastInput = lastUsage?.input ?? -1;
		const lastCacheRead = lastUsage?.cacheRead ?? -1;
		const lastCacheWrite = lastUsage?.cacheWrite ?? -1;
		const { sessionManager } = this.services;
		const leafId =
			includePersisted && typeof sessionManager.getLeafId === "function" ? sessionManager.getLeafId() : undefined;
		const rev = messages && messageRevision(messages);
		const contentEpoch = messageContentEpoch();
		const entryCount = includePersisted ? this.getSessionEntryCount() : 0;

		const cached = this.cacheHitCache;
		if (
			rev !== undefined &&
			cached?.messagesRevision === rev &&
			cached.contentEpoch === contentEpoch &&
			cached.sessionManager === sessionManager &&
			cached.leafId === leafId &&
			cached.includePersisted === includePersisted &&
			cached.messages === messages &&
			cached.messageCount === messageCount &&
			cached.lastMessage === lastMessage &&
			cached.lastUsage === lastUsage &&
			cached.lastInput === lastInput &&
			cached.lastCacheRead === lastCacheRead &&
			cached.lastCacheWrite === lastCacheWrite &&
			cached.entryCount === entryCount &&
			(cached.resolvedUsage === undefined ||
				(cached.resolvedUsage.input === cached.resolvedInput &&
					cached.resolvedUsage.cacheRead === cached.resolvedCacheRead &&
					cached.resolvedUsage.cacheWrite === cached.resolvedCacheWrite))
		) {
			return cached.value;
		}

		let lastAssistantUsage: CacheUsageSample | undefined;
		if (messages && messageCount > 0) {
			for (let i = messageCount - 1; i >= 0; i--) {
				const m = messages[i];
				if (m.role === "assistant" && hasCacheInputUsage(m.usage)) {
					lastAssistantUsage = m.usage;
					break;
				}
			}
		}
		if (!lastAssistantUsage && includePersisted) {
			if (
				this.persistedCacheUsage?.sessionManager !== sessionManager ||
				this.persistedCacheUsage.entryCount !== entryCount ||
				this.persistedCacheUsage.leafId !== leafId
			) {
				const entries =
					typeof sessionManager.getBranch === "function"
						? sessionManager.getBranch()
						: sessionManager.getEntries();
				const entry = entries.findLast(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						hasCacheInputUsage(entry.message.usage),
				);
				const usage =
					entry?.type === "message" && entry.message.role === "assistant" ? entry.message.usage : undefined;
				this.persistedCacheUsage = { sessionManager, entryCount, leafId, usage };
			}
			lastAssistantUsage = this.persistedCacheUsage.usage;
		}

		let value: number | undefined;
		if (lastAssistantUsage) {
			const totalInputWithCache =
				lastAssistantUsage.input + lastAssistantUsage.cacheRead + lastAssistantUsage.cacheWrite;
			if (totalInputWithCache > 0 && (lastAssistantUsage.cacheRead > 0 || lastAssistantUsage.cacheWrite > 0)) {
				value = Math.round((lastAssistantUsage.cacheRead / totalInputWithCache) * 100);
			}
		}

		if (rev === undefined) return value;
		this.cacheHitCache = {
			messagesRevision: rev,
			contentEpoch,
			sessionManager,
			leafId,
			includePersisted,
			messages,
			messageCount,
			lastMessage,
			lastUsage,
			lastInput,
			lastCacheRead,
			lastCacheWrite,
			resolvedUsage: lastAssistantUsage,
			resolvedInput: lastAssistantUsage?.input ?? -1,
			resolvedCacheRead: lastAssistantUsage?.cacheRead ?? -1,
			resolvedCacheWrite: lastAssistantUsage?.cacheWrite ?? -1,
			entryCount,
			value,
		};
		return value;
	}

	render(width: number): string[] {
		if (this.operatorFooter && !this.diagnosticsMode) {
			// Location and branch live on the Workbench title strip; operator truth lives on the POV
			// lane. Nothing is shown twice, so the band carries only notices and widgets here.
			return [];
		}

		const text = interfaceText().frame.footer;
		const state = this.session.state;
		const usageSnapshot = this.getUsageSnapshot(state.messages?.length ?? 0);
		const { totalInput, totalOutput, totalCacheRead, totalCacheWrite, contextUsage, gauge } = usageSnapshot;
		const costSummary = this.session.getCostSummary();
		const contextWindow = contextUsage?.contextWindow ?? state.model?.contextWindow ?? 0;
		const contextPercentValue = contextUsage?.percent ?? 0;
		const contextPercent = contextUsage?.percent !== null ? contextPercentValue.toFixed(1) : "?";

		// Replace home directory with ~
		let pwd = formatCwdForFooter(this.services.sessionManager.getCwd(), process.env.HOME || process.env.USERPROFILE);

		// Add git branch if available
		const branch = this.footerData.getGitBranch();
		if (branch) {
			pwd = `${pwd} (${branch})`;
		}

		// Add session name if set
		const sessionName = this.services.sessionManager.getSessionName();
		if (sessionName) {
			pwd = `${pwd} • ${sessionName}`;
		}

		// Build stats line
		const statsParts: string[] = [];
		if (totalInput) statsParts.push(`↑${formatTokens(totalInput)}`);
		if (totalOutput) statsParts.push(`↓${formatTokens(totalOutput)}`);
		if (totalCacheRead) statsParts.push(`R${formatTokens(totalCacheRead)}`);
		if (totalCacheWrite) statsParts.push(`W${formatTokens(totalCacheWrite)}`);

		const { hitText } = footerCacheStatus(this.cacheHitPercent(true));
		if (hitText) statsParts.push(hitText);

		const usingSubscription = state.model ? this.services.modelRegistry.isUsingSubscription(state.model) : false;
		statsParts.push(...formatFooterCostParts(costSummary, 3, { subscription: usingSubscription }));

		// Keep the warning-only guard proactive without duplicating the authoritative
		// CURRENT/TODAY/SUBAGENTS totals rendered above.
		const costGuard = this.session.getLastCostGuardDecision?.();
		if (this.services.settingsManager.getCostGuardSettings().enabled && costGuard?.over) {
			statsParts.push(
				theme.fg("warning", text.overLimit(interfaceText().reports.formats.amount(costGuard.estUsd, 2))),
			);
		}

		const autoIndicator = this.session.autoCompactionEnabled ? ` ${text.autoCompaction}` : "";
		const contextPercentDisplay =
			contextPercent === "?"
				? `?/${formatTokens(contextWindow)}${autoIndicator}`
				: `${contextPercent}%/${formatTokens(contextWindow)}${autoIndicator}`;
		const contextTone = gauge
			? gauge.tone
			: contextPercentValue > 90
				? "error"
				: contextPercentValue > 70
					? "warning"
					: null;
		const contextText = (detail: 0 | 1 | 2): string => {
			const text = [
				detail === 0 && gauge ? gauge.bar : undefined,
				contextPercentDisplay,
				gauge?.tag ?? undefined,
				detail < 2 ? (gauge?.cycle ?? undefined) : undefined,
			]
				.filter(Boolean)
				.join(" ");
			return contextTone ? theme.fg(contextTone, text) : text;
		};

		// Add model display name on the right side, plus thinking level if model supports it
		const modelName = state.model?.name || state.model?.id || text.noModel;
		const fastModeEnabled = this.fastModeEnabled();
		const modelDisplayName = fastModeEnabled ? `${modelName} ${text.fastBadge}` : modelName;

		// Calculate available space for padding (minimum 2 spaces between stats and model)
		const minPadding = 2;

		// Add thinking level indicator if model supports reasoning
		let rightSideWithoutProvider = modelDisplayName;
		if (state.model?.reasoning) {
			const thinkingLevel = state.thinkingLevel || "off";
			rightSideWithoutProvider = text.withThinking(
				modelDisplayName,
				thinkingLevel === "off" ? text.thinkingOff : thinkingLevel,
			);
		}

		const rightSideRoom = minPadding + visibleWidth(rightSideWithoutProvider);
		const statsVariants = ([0, 1, 2] as const).map((detail) => [...statsParts, contextText(detail)].join(" "));
		let statsLeft =
			statsVariants.find((variant) => visibleWidth(variant) + rightSideRoom <= width) ??
			statsVariants[gauge ? 2 : 0];

		let statsLeftWidth = visibleWidth(statsLeft);

		if (statsLeftWidth > width) {
			statsLeft = truncateToWidth(statsLeft, width, "...");
			statsLeftWidth = visibleWidth(statsLeft);
		}

		// Prepend the provider in parentheses if there are multiple providers and there's enough room
		let rightSide = rightSideWithoutProvider;
		if (this.footerData.getAvailableProviderCount() > 1 && state.model) {
			rightSide = `(${state.model!.provider}) ${rightSideWithoutProvider}`;
			if (statsLeftWidth + minPadding + visibleWidth(rightSide) > width) {
				// Too wide, fall back
				rightSide = rightSideWithoutProvider;
			}
		}

		const rightSideWidth = visibleWidth(rightSide);

		// Apply dim to each part separately. statsLeft may contain color codes (for context %)
		// that end with a reset, which would clear an outer dim wrapper. So we dim the parts
		// before and after the colored section independently.
		const dimStatsLeft = theme.fg("dim", statsLeft);
		const dimTail = (leftWidth: number): string => {
			const available = width - leftWidth - minPadding;
			const fits = leftWidth + minPadding + rightSideWidth <= width;
			if (!fits && available <= 0) return theme.fg("dim", "");
			const shown = fits ? rightSide : truncateToWidth(rightSide, available, "");
			const padding = Math.max(0, width - leftWidth - (fits ? rightSideWidth : visibleWidth(shown)));
			const remainder = " ".repeat(padding) + shown;
			const badgeIndex = fastModeEnabled ? remainder.indexOf(text.fastBadge) : -1;
			return badgeIndex === -1
				? theme.fg("dim", remainder)
				: theme.fg("dim", remainder.slice(0, badgeIndex)) +
						styleFastBadge(text.fastBadge) +
						theme.fg("dim", remainder.slice(badgeIndex + text.fastBadge.length));
		};

		// Extension statuses share a single line. Learning-related statuses are folded into
		// one compact chip so independent learning systems do not render brittle duplicates
		// like "(learning) (learning) auto".
		const extensionStatuses = this.footerData.getExtensionStatuses();
		const autonomyStatus = this.footerData.getAutonomyStatus();
		const statusParts: string[] = [];
		if (isOfflineModeEnabled()) {
			statusParts.push(theme.fg("warning", interfaceText().common.offline));
		}
		if (autonomyStatus) {
			const sanitizedAutonomyStatus = sanitizeStatusText(autonomyStatus);
			if (sanitizedAutonomyStatus) {
				statusParts.push(sanitizedAutonomyStatus);
			}
		}
		if (extensionStatuses.size > 0) {
			const extLine = formatExtensionStatuses(extensionStatuses).join(" ");
			if (extLine) {
				statusParts.push(extLine);
			}
		}
		const statusLine = statusParts.join(" ");

		if (this.compact) {
			// Location, usage and extension status side by side, model on the right, one row.
			const leftWidth = visibleWidth(pwd) + 2 + statsLeftWidth + (statusLine ? 2 + visibleWidth(statusLine) : 0);
			if (leftWidth + minPadding + rightSideWidth <= width) {
				const left = [theme.fg("dim", pwd), dimStatsLeft, statusLine].filter(Boolean).join("  ");
				return [left + dimTail(leftWidth)];
			}
		}

		const pwdLine = truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "..."));
		const lines = [pwdLine, dimStatsLeft + dimTail(statsLeftWidth)];
		if (statusLine) {
			lines.push(truncateToWidth(statusLine, width, theme.fg("dim", "...")));
		}

		return lines;
	}
}
