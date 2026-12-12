/**
 * Context and memory settings: context garbage collection, prompt enforcement, curation, memory retrieval and the
 * memory history. Each resolver is pure over the settings slice it is given; the manager delegates to them.
 */

import type { NormalizedContextGcSettings } from "../context-gc.ts";
import { clampIntegerSetting, sanitizeIntegerSetting } from "./settings-rules.ts";
import type { MemoryHistorySettings, MemoryRetrievalSettings, Settings } from "./settings-schema.ts";

const maxResults = (value: unknown) => clampIntegerSetting(value, 1, 20) ?? 5;

/** Memory retrieval as written to settings, with the result count clamped when it is given. */
export function normalizeMemoryRetrievalSettings(settings: MemoryRetrievalSettings): MemoryRetrievalSettings {
	return {
		enabled: settings.enabled,
		maxResults: settings.maxResults === undefined ? undefined : maxResults(settings.maxResults),
		includeInPrompt: settings.includeInPrompt,
		allowExternalEgress: settings.allowExternalEgress,
	};
}

/** Memory history as written to settings: the summary model trimmed and the bounds clamped where given. */
export function normalizeMemoryHistorySettings(settings: MemoryHistorySettings): MemoryHistorySettings {
	const { compactionThinkingLevel: level, compactionMaxUsdPerDay: budget, summaryModel } = settings;
	return {
		hierarchy: settings.hierarchy,
		summaryModel: typeof summaryModel === "string" ? summaryModel.trim() || undefined : undefined,
		compactionThinkingLevel:
			typeof level === "string" && ["minimal", "low", "medium", "high", "xhigh"].includes(level) ? level : undefined,
		compactionMaxUsdPerDay: typeof budget === "number" && Number.isFinite(budget) && budget >= 0 ? budget : undefined,
		allowExternalSummaryEgress: settings.allowExternalSummaryEgress,
		allowExternalAdmissionEgress: settings.allowExternalAdmissionEgress,
		maxConcurrentSummaries: clampIntegerSetting(settings.maxConcurrentSummaries, 1, 4),
		frontierMaxBytes: clampIntegerSetting(settings.frontierMaxBytes, 1024, 16384),
		retentionDays: clampIntegerSetting(settings.retentionDays, 1, 3650),
	};
}

/** Prompt enforcement; its unset fields mirror the live context-gc settings. */
export function resolveContextPromptEnforcementSettings(
	settings: Pick<Settings, "contextPolicy">,
	gcSettings: NormalizedContextGcSettings,
): { enabled: boolean; preserveRecentMessages: number; minChars: number } {
	// Enforcement's own default MIRRORS the live context-gc settings (not a second hardcoded
	// literal) so tuning contextGc.preserveRecentMessages/minToolResultChars moves this default
	// with it instead of silently drifting. An explicitly configured enforcement value always
	// wins over the mirror -- see the ContextPromptEnforcementSettings doc comment.
	return {
		enabled: settings.contextPolicy?.enforcement?.enabled ?? false,
		preserveRecentMessages:
			settings.contextPolicy?.enforcement?.preserveRecentMessages ?? gcSettings.preserveRecentMessages,
		minChars: settings.contextPolicy?.enforcement?.minChars ?? gcSettings.minToolResultChars,
	};
}

/** Context curation: switch, optional model and the jobs-per-turn bound. */
export function resolveContextCurationSettings(settings: Pick<Settings, "contextPolicy">): {
	enabled: boolean;
	model?: string;
	maxJobsPerTurn: number;
} {
	return {
		enabled: settings.contextPolicy?.curation?.enabled ?? false,
		model: settings.contextPolicy?.curation?.model?.trim() || undefined,
		maxJobsPerTurn: sanitizeIntegerSetting(settings.contextPolicy?.curation?.maxJobsPerTurn, 4, 1, 16),
	};
}

/** Memory retrieval: switch, the clamped result count, prompt inclusion and external egress. */
export function resolveMemoryRetrievalSettings(settings: Pick<Settings, "contextPolicy">): {
	enabled: boolean;
	maxResults: number;
	includeInPrompt: boolean;
	allowExternalEgress: boolean;
} {
	return {
		enabled: settings.contextPolicy?.memory?.enabled ?? true,
		maxResults: maxResults(settings.contextPolicy?.memory?.maxResults),
		includeInPrompt: settings.contextPolicy?.memory?.includeInPrompt ?? true,
		allowExternalEgress: settings.contextPolicy?.memory?.allowExternalEgress === true,
	};
}

/**
 * Memory history: hierarchy, summary model, compaction bounds, egress flags and retention, validated field by field.
 */
export function resolveMemoryHistorySettings(settings: Pick<Settings, "contextPolicy">): {
	hierarchy: boolean;
	summaryModel: string | undefined;
	compactionThinkingLevel: MemoryHistorySettings["compactionThinkingLevel"];
	compactionMaxUsdPerDay: number | undefined;
	allowExternalSummaryEgress: boolean;
	allowExternalAdmissionEgress: boolean;
	maxConcurrentSummaries: number;
	frontierMaxBytes: number;
	retentionDays: number | undefined;
} {
	const history = normalizeMemoryHistorySettings(settings.contextPolicy?.memory?.history ?? {});
	// Only literal true in stored JSON opts into hierarchy or external access.
	return {
		hierarchy: history.hierarchy === true,
		summaryModel: history.summaryModel,
		compactionThinkingLevel: history.compactionThinkingLevel,
		compactionMaxUsdPerDay: history.compactionMaxUsdPerDay,
		allowExternalSummaryEgress: history.allowExternalSummaryEgress === true,
		allowExternalAdmissionEgress: history.allowExternalAdmissionEgress === true,
		maxConcurrentSummaries: history.maxConcurrentSummaries ?? 2,
		frontierMaxBytes: history.frontierMaxBytes ?? 4096,
		retentionDays: history.retentionDays,
	};
}
