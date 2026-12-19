import type { AutoLearnSettings, AutonomyMode } from "../../kernel/settings-contracts.ts";

/** Current settings read by learning, collection, and their diagnostics. */
export interface AutoLearnSettingsSource {
	getAutonomySettings(): { mode: AutonomyMode };
	getAutoLearnSettings(): AutoLearnSettings;
}

/** The authoritative Auto Learn defaults used by runtime resolution and settings UI. */
export const DEFAULT_AUTO_LEARN_SETTINGS = {
	knowledgeMaxUsd: 0.05,
	history: true,
	historyMaxUsd: 0.25,
	knowledgeSessionMaxUsd: 0.5,
	knowledgeIdleDelayMs: 2_000,
	announce: true,
	knowledgeMaxSourcesPerPass: 4,
	enabled: true,
	model: "active",
	thinkingLevel: "low",
	leaseMinutes: 90,
	maxConcurrentLearners: 1,
	applyHighConfidence: false,
	reflectionReview: true,
	complexTaskToolCalls: 12,
} as const satisfies Required<AutoLearnSettings>;

export const AUTONOMY_AUTO_LEARN_PRESETS = {
	off: DEFAULT_AUTO_LEARN_SETTINGS,
	safe: {
		...DEFAULT_AUTO_LEARN_SETTINGS,
		leaseMinutes: 60,
	},
	balanced: DEFAULT_AUTO_LEARN_SETTINGS,
	full: {
		...DEFAULT_AUTO_LEARN_SETTINGS,
		applyHighConfidence: true,
	},
} as const satisfies Record<AutonomyMode, Required<AutoLearnSettings>>;

export function getAutoLearnPreset(mode: AutonomyMode, current: AutoLearnSettings = {}): Required<AutoLearnSettings> {
	const preset = AUTONOMY_AUTO_LEARN_PRESETS[mode] ?? AUTONOMY_AUTO_LEARN_PRESETS.off;
	return { ...preset, model: current.model?.trim() || preset.model };
}

export function resolveAutoLearnSettings(
	mode: AutonomyMode,
	settings: AutoLearnSettings = {},
): Required<AutoLearnSettings> {
	const preset = getAutoLearnPreset(mode, settings);
	return {
		knowledgeMaxUsd: settings.knowledgeMaxUsd ?? preset.knowledgeMaxUsd,
		history: settings.history ?? preset.history,
		historyMaxUsd: settings.historyMaxUsd ?? preset.historyMaxUsd,
		knowledgeSessionMaxUsd: settings.knowledgeSessionMaxUsd ?? preset.knowledgeSessionMaxUsd,
		knowledgeIdleDelayMs: settings.knowledgeIdleDelayMs ?? preset.knowledgeIdleDelayMs,
		announce: settings.announce ?? preset.announce,
		knowledgeMaxSourcesPerPass: settings.knowledgeMaxSourcesPerPass ?? preset.knowledgeMaxSourcesPerPass,
		enabled: settings.enabled ?? preset.enabled,
		model: preset.model,
		thinkingLevel: settings.thinkingLevel ?? preset.thinkingLevel,
		leaseMinutes: settings.leaseMinutes ?? preset.leaseMinutes,
		maxConcurrentLearners: settings.maxConcurrentLearners ?? preset.maxConcurrentLearners,
		applyHighConfidence: settings.applyHighConfidence ?? preset.applyHighConfidence,
		reflectionReview: settings.reflectionReview ?? preset.reflectionReview,
		complexTaskToolCalls: settings.complexTaskToolCalls ?? preset.complexTaskToolCalls,
	};
}

/** Resolve one current read without caching across settings changes or awaited work. */
export function readAutoLearnPolicy(source: AutoLearnSettingsSource) {
	const mode = source.getAutonomySettings().mode;
	return { mode, autoLearn: resolveAutoLearnSettings(mode, source.getAutoLearnSettings()) };
}

/** One settings/environment gate shared by root prompt construction and current-turn cue delivery. */
export function isCurrentSessionReflectionEnabled(
	settings: Pick<Required<AutoLearnSettings>, "enabled" | "reflectionReview">,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return (
		settings.enabled &&
		settings.reflectionReview &&
		env.PI_NATIVE_REFLECTION !== "0" &&
		env.PI_AUTO_LEARN_CHILD !== "1"
	);
}
