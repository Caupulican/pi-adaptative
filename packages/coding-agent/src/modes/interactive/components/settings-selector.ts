import type { Transport } from "@caupulican/pi-ai";
import { Container, getCapabilities, type SelectItem, type SettingItem, SettingsList } from "@caupulican/pi-tui";
import { getContextGcSettings } from "../../../core/context-gc.ts";
import { type CostGuardSettings, DEFAULT_ENABLED_COST_GUARD_MAX_TURN_USD } from "../../../core/cost-guard.ts";
import type {
	HmoeIndependence,
	HmoePreference,
	HmoePreset,
	HmoeTeamStrategy,
} from "../../../core/expert-routing/vocabulary.ts";
import { formatHttpIdleTimeoutMs, HTTP_IDLE_TIMEOUT_CHOICES } from "../../../core/http-dispatcher.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import type { LanguageSetting } from "../../../core/language/language.ts";
import {
	AUTONOMY_AUTO_LEARN_PRESETS,
	DEFAULT_AUTO_LEARN_SETTINGS,
	resolveAutoLearnSettings,
} from "../../../core/learning/auto-learn-settings.ts";
import { describeRouterCalibrationScope } from "../../../core/model-router/calibration.ts";
import {
	resolveAutonomySettings,
	resolveLearningPolicySettings,
} from "../../../core/settings/autonomy-edge-settings.ts";
import {
	resolveContextCurationSettings,
	resolveContextPromptEnforcementSettings,
	resolveMemoryRetrievalSettings,
} from "../../../core/settings/context-memory-settings.ts";
import { resolveModelCapabilitySettings } from "../../../core/settings/model-routing-settings.ts";
import { resolveResearchLaneSettings } from "../../../core/settings/proactivity-lane-settings.ts";
import {
	normalizeCostGuardSettings,
	resolveSelfModificationSettings,
} from "../../../core/settings/session-runtime-settings.ts";
import {
	DEFAULT_WORKER_DELEGATION_ENABLED,
	DEFAULT_WORKER_DELEGATION_MAX_USD,
	HMOE_INDEPENDENCE_LEVELS,
	HMOE_PREFERENCES,
	HMOE_PRESETS,
	HMOE_TEAM_STRATEGIES,
} from "../../../core/settings/settings-rules.ts";
import type {
	AdvisorSettings,
	AutoLearnSettings,
	AutonomyMode,
	AutonomySettings,
	ContextCurationSettings,
	ContextPromptEnforcementSettings,
	LearningPolicySettings,
	MemoryRetrievalSettings,
	ModelCapabilitySettings,
	ModelRouterPoolPreference,
	ModelRouterSelectionMode,
	ModelRouterSettings,
	ResearchLaneSettings,
	SelfModificationSettings,
	Settings,
	SettingsScope,
	WarningSettings,
	WorkerDelegationSettings,
} from "../../../core/settings/settings-schema.ts";
import { TREE_FILTER_MODES, type TreeFilterMode } from "../../../core/settings/settings-schema.ts";
import type { WorkerDelegationSettingsPatch } from "../../../core/settings/worker-delegation-settings.ts";
import { SYSTEM_ONE_PROVIDER_CHOICES, type SystemOneProviderChoice } from "../../../core/system-one/access.ts";
import type { ThinkingLevel } from "../../../kernel/index.ts";
import { keyDisplayText } from "../../../presentation/keybinding-hints.ts";
import { getSettingsListTheme } from "../../../presentation/theme-model.ts";
import { THINKING_LEVEL_DESCRIPTIONS, thinkingLevelOption } from "../thinking-level-descriptions.ts";
import { AdvisorSettingsSubmenu, formatAdvisorSummary } from "./advisor-settings-submenu.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { languageSettingsItem } from "./language-settings-item.ts";
import { SelectorHeading } from "./selector-list.ts";
import {
	ModelSelectionSubmenu,
	SelectSubmenu,
	SettingsListSubmenu,
	screenText,
	TextInputSubmenu,
} from "./settings-submenu-primitives.ts";
import { booleanSettingValue, normalizeOptionalString, optionalStringValue } from "./settings-value-text.ts";
import {
	type WorkerDelegationEditableView,
	WorkerDelegationSettingsSubmenu,
} from "./worker-delegation-settings-submenu.ts";

export { SelectSubmenu };

const MODEL_ROUTER_UNSET_MODEL_VALUE = "__unset_model_router_model__";
const MODEL_ROUTER_INHERIT_THINKING_VALUE = "__inherit_model_router_thinking__";

const AUTONOMY_MODES = Object.keys(AUTONOMY_AUTO_LEARN_PRESETS);
const AUTONOMY_GOAL_CONTINUE_TURN_VALUES = ["0", "1", "3", "5", "10", "20"];
const AUTONOMY_MAX_STALL_TURN_VALUES = ["0", "5", "10", "20", "30", "50", "100"];
const AUTONOMY_GOAL_CONTINUE_MAX_WALL_CLOCK_MINUTE_VALUES = ["0", "15", "30", "60", "120", "240", "480", "1440"];
const AUTONOMY_GOAL_AUTO_CONTINUE_DELAY_MS_VALUES = ["0", "250", "1000", "5000", "30000", "60000"];

const RESEARCH_LANE_MAX_USD_VALUES = ["0.05", "0.1", "0.25", "0.5", "1", "2"];
const RESEARCH_LANE_MAX_WALL_CLOCK_MS_VALUES = ["0", "30000", "60000", "120000", "300000", "600000"];
const RESEARCH_LANE_IDLE_DELAY_MS_VALUES = ["0", "250", "1000", "5000", "30000", "60000"];
const RESEARCH_LANE_MAX_RUNS_PER_SESSION_VALUES = ["0", "1", "3", "5", "10", "25", "50"];

const CONTEXT_POLICY_PRESERVE_RECENT_MESSAGES_VALUES = ["2", "4", "8", "16", "24", "32"];
const CONTEXT_POLICY_MIN_CHARS_VALUES = ["300", "600", "1200", "2400", "4800"];

const CONTEXT_MEMORY_RETRIEVAL_MAX_RESULTS_VALUES = ["1", "3", "5", "10", "20"];

function routerTierValue(
	model: string | undefined,
	thinking: ThinkingLevel | undefined,
	fallback = screenText().values.notSet,
): string {
	return screenText().summaries.routerTier(
		optionalStringValue(model, fallback),
		thinking ?? screenText().values.inherit,
	);
}

function selfModificationSummary(settings: SelfModificationSettings): string {
	if (!(settings.enabled ?? false)) return screenText().summaries.disabled;
	const hasPath =
		Boolean(settings.sourcePath?.trim()) ||
		(Array.isArray(settings.sourcePaths) && settings.sourcePaths.some((candidate) => Boolean(candidate?.trim())));
	return screenText().summaries.selfModification(hasPath);
}

function costGuardSummary(settings: CostGuardSettings): string {
	if (!settings.enabled) return screenText().summaries.disabled;
	const action = screenText().valueLabels.costGuardAction[settings.action] ?? settings.action;
	return screenText().summaries.costGuard(action, interfaceText().reports.formats.amount(settings.maxTurnUsd, 2));
}

function autonomyModeValue(settings: AutonomySettings): AutonomyMode {
	return settings.mode && AUTONOMY_MODES.includes(settings.mode) ? settings.mode : "off";
}

function autonomySummary(settings: AutonomySettings): string {
	const mode = autonomyModeValue(settings);
	const turns = settings.goalContinueTurns ?? defaults.autonomy.goalContinueTurns;
	const stall = settings.maxStallTurns ?? defaults.autonomy.maxStallTurns;
	const autoContinue = settings.goalAutoContinue ?? defaults.autonomy.goalAutoContinue;
	const text = screenText();
	const modeLabel = mode === "full" ? text.values.autonomyModeFull : mode;
	const autoContinueLabel = autoContinue ? text.values.onLower : text.values.offLower;
	return text.summaries.autonomy(modeLabel, text.summaries.turns(turns), stall, autoContinueLabel);
}

function researchLaneSummary(settings: ResearchLaneSettings): string {
	if (!(settings.enabled ?? defaults.researchLane.enabled)) return screenText().summaries.disabled;
	const maxUsd = settings.maxUsd ?? defaults.researchLane.maxUsd;
	const maxRuns = settings.maxRunsPerSession ?? defaults.researchLane.maxRunsPerSession;
	return screenText().summaries.researchLane(String(maxUsd), maxRuns);
}

function contextCurationSummary(settings: ContextCurationSettings): string {
	if (!settings.enabled) return screenText().summaries.disabled;
	return screenText().summaries.contextCuration(
		settings.model ?? screenText().values.noModel,
		settings.maxJobsPerTurn ?? 4,
	);
}

function learningPolicySummary(settings: LearningPolicySettings): string {
	const text = screenText();
	if (!(settings.enabled ?? defaults.learningPolicy.enabled)) return text.summaries.disabledLegacyDirectApply;
	const autoApply = settings.autoApplyEnabled ?? defaults.learningPolicy.autoApplyEnabled;
	const confidence = settings.confidenceThreshold ?? defaults.learningPolicy.confidenceThreshold;
	return text.summaries.learningPolicy(autoApply ? text.values.onLower : text.values.offLower, confidence);
}

function modelCapabilitySummary(settings: ModelCapabilitySettings): string {
	const mode = settings.mode ?? "auto";
	return mode === "auto"
		? screenText().summaries.modelCapabilityAuto
		: (screenText().valueLabels.modelCapability[mode] ?? mode);
}

function workerDelegationSummary(settings: WorkerDelegationSettings): string {
	if (!(settings.enabled ?? DEFAULT_WORKER_DELEGATION_ENABLED)) return screenText().summaries.disabled;
	const maxUsd = settings.maxUsd ?? DEFAULT_WORKER_DELEGATION_MAX_USD;
	return maxUsd > 0
		? screenText().summaries.workerDelegationBudget(String(maxUsd))
		: screenText().summaries.enabledUnbounded;
}

function autoLearnSummary(settings: AutoLearnSettings, autonomyMode: AutonomyMode): string {
	const effective = resolveAutoLearnSettings(autonomyMode, settings);
	return effective.enabled ? screenText().summaries.autoLearn(effective.model) : screenText().summaries.disabled;
}

function contextPolicyEnforcementSummary(settings: ContextPromptEnforcementSettings): string {
	if (!(settings.enabled ?? defaults.contextPolicyEnforcement.enabled)) return screenText().summaries.disabled;
	const preserve = settings.preserveRecentMessages ?? defaults.contextPolicyEnforcement.preserveRecentMessages;
	const minChars = settings.minChars ?? defaults.contextPolicyEnforcement.minChars;
	return screenText().summaries.contextPolicy(preserve, minChars);
}

function contextMemoryRetrievalSummary(settings: MemoryRetrievalSettings): string {
	const text = screenText();
	const externalEgress = settings.allowExternalEgress ?? defaults.contextMemoryRetrieval.allowExternalEgress;
	const consent = text.summaries.contextMemoryExternalConsent(externalEgress);
	if (!(settings.enabled ?? defaults.contextMemoryRetrieval.enabled)) {
		return text.summaries.contextMemoryOff(consent);
	}
	const maxResults = settings.maxResults ?? defaults.contextMemoryRetrieval.maxResults;
	const includeInPrompt = settings.includeInPrompt ?? defaults.contextMemoryRetrieval.includeInPrompt;
	const inPrompt = includeInPrompt ? text.summaries.contextMemoryInPrompt : "";
	const external = text.summaries.contextMemoryExternal(externalEgress);
	return text.summaries.contextMemory(maxResults, inPrompt, external);
}

/**
 * The router's candidate pool as the settings screen shows it: derived by the flow from the
 * session's available favorites, optional Models scope and existing fitness evidence.
 */
export interface ModelRouterPoolView {
	customized: boolean;
	/**
	 * The pool as the router itself describes it, provenance included (`formatRouterPoolSummary`).
	 * The screen never re-derives this wording: the operator reads the same sentence here and in
	 * router diagnostics.
	 */
	summary: string;
	refs: string[];
	subscriptionRefs: string[];
	favoriteRefs: string[];
	/** One formatted calibration row per ref, same order as `refs`. */
	calibration: string[];
	/** Refs whose router evidence is missing or stale. */
	needsCalibration: string[];
}

function modelRouterPoolSummary(pool: ModelRouterPoolView | undefined): string {
	return pool ? pool.summary : screenText().values.unknown;
}

function modelRouterTierLabel(model: string | undefined, mode: ModelRouterSelectionMode | undefined): string {
	if (model) return model;
	return mode === "auto" || mode === "hybrid" ? screenText().values.auto : screenText().values.notSet;
}

function modelRouterSummary(settings: ModelRouterSettings, pool?: ModelRouterPoolView): string {
	const text = screenText();
	const state = settings.enabled ? text.summaries.enabled : text.summaries.disabled;
	const mode = text.valueLabels.routerSelection[settings.selectionMode ?? "manual"] ?? settings.selectionMode;
	const preference =
		text.valueLabels.routerPoolPreference[settings.poolPreference ?? "subscription-first"] ?? settings.poolPreference;
	const tier = (model: string | undefined) => modelRouterTierLabel(model, settings.selectionMode);
	const learn = optionalStringValue(settings.learningModel, DEFAULT_AUTO_LEARN_SETTINGS.model);
	return text.summaries.router({
		state,
		mode,
		pool: modelRouterPoolSummary(pool),
		preference,
		gate: text.summaries.routerGate(Boolean(settings.fitnessGate)),
		cheap: tier(settings.cheapModel),
		medium: tier(settings.mediumModel),
		expensive: tier(settings.expensiveModel),
		learn: learn === DEFAULT_AUTO_LEARN_SETTINGS.model ? text.values.active : learn,
	});
}

function activeModelOption(currentModelPattern: string | undefined): SelectItem {
	return {
		value: DEFAULT_AUTO_LEARN_SETTINGS.model,
		label: screenText().values.active,
		description: currentModelPattern
			? screenText().modelPicker.activeOptionWithModel(currentModelPattern)
			: screenText().modelPicker.activeOption,
	};
}

function routerModelOptions(configured: SelectItem[], pool?: ModelRouterPoolView): SelectItem[] {
	if (!pool) return configured;
	const favorites = new Set(pool.favoriteRefs);
	const inPool = new Set(pool.refs);
	// Favorites come first. Models outside the eligible pool stay selectable and marked.
	const ordered = [
		...configured.filter((option) => favorites.has(option.value)),
		...configured.filter((option) => !favorites.has(option.value) && inPool.has(option.value)),
		...configured.filter((option) => !favorites.has(option.value) && !inPool.has(option.value)),
	];
	return ordered.map((option) => {
		const marks = [
			...(favorites.has(option.value) ? [screenText().modelPicker.favoriteMark] : []),
			...(!inPool.has(option.value) ? [screenText().modelPicker.outsidePoolMark] : []),
		];
		return marks.length ? { ...option, description: `${option.description} · ${marks.join(" · ")}` } : option;
	});
}

function buildModelRouterThinkingOptions(
	inheritDescription: string,
	availableLevels: ThinkingLevel[] = Object.keys(THINKING_LEVEL_DESCRIPTIONS) as ThinkingLevel[],
): SelectItem[] {
	return [
		{
			value: MODEL_ROUTER_INHERIT_THINKING_VALUE,
			label: screenText().values.inherit,
			description: inheritDescription,
		},
		...availableLevels.map(thinkingLevelOption),
	];
}

export interface SettingsConfig {
	/** Show resolved values while only writing the selected layer. A project view includes inherited defaults. */
	readSettingsScope?: (scope: SettingsScope) => {
		values: ScopedValues;
		layer: { [K in keyof ScopedValues]?: Partial<ScopedValues[K]> };
	};
	autoCompact: boolean;
	costGuard: CostGuardSettings;
	costGuardScope?: SettingsScope;
	showImages: boolean;
	imageWidthCells: number;
	autoResizeImages: boolean;
	blockImages: boolean;
	enableSkillCommands: boolean;
	steeringMode: "all" | "one-at-a-time";
	followUpMode: "all" | "one-at-a-time";
	transport: Transport;
	httpIdleTimeoutMs: number;
	thinkingLevel: ThinkingLevel;
	availableThinkingLevels: ThinkingLevel[];
	currentTheme: string;
	language: LanguageSetting;
	availableThemes: string[];
	hideThinkingBlock: boolean;
	projectContextFiles: "off" | "on-demand";
	projectContextFilesScope?: SettingsScope;
	readProjectContextFiles?: (scope: SettingsScope) => "off" | "on-demand";
	readModelRouterSettings?: (scope?: SettingsScope) => ModelRouterSettings;
	collapseChangelog: boolean;
	doubleEscapeAction: "fork" | "tree" | "none";
	treeFilterMode: TreeFilterMode;
	showHardwareCursor: boolean;
	editorPaddingX: number;
	autocompleteMaxVisible: number;
	quietStartup: boolean;
	clearOnShrink: boolean;
	showTerminalProgress: boolean;
	warnings: WarningSettings;
	selfModification: {
		enabled: boolean;
		sourcePath?: string;
		sourcePaths?: string[];
	};
	selfModificationScope?: SettingsScope;
	autonomy: AutonomySettings;
	autonomyScope?: SettingsScope;
	researchLane: ResearchLaneSettings;
	researchLaneScope?: SettingsScope;
	workerDelegation: WorkerDelegationSettings;
	/** Scope-aware reader for `/settings -> Worker delegation`, keeping display separate from scope-local patches. */
	readWorkerDelegationState?: (scope: SettingsScope) => WorkerDelegationEditableView;
	/** Authenticated providers shown in the worker routing provider picker. */
	workerRoutingProviderOptions?: SelectItem[];
	contextCuration: ContextCurationSettings;
	contextCurationScope?: SettingsScope;
	learningPolicy: LearningPolicySettings;
	learningPolicyScope?: SettingsScope;
	advisor?: AdvisorSettings & { error?: string };
	advisorScope?: SettingsScope;
	getAdvisorSettingsScope?: () => SettingsScope | undefined;
	readAdvisorScopeSettings?: (scope: SettingsScope) => AdvisorSettings;
	modelCapability: ModelCapabilitySettings;
	modelCapabilityScope?: SettingsScope;
	workerDelegationScope?: SettingsScope;
	modelRouter: ModelRouterSettings;
	modelRouterScope?: SettingsScope;
	modelRouterPool?: ModelRouterPoolView;
	/** Which key System One authenticates with. */
	systemOneProvider?: SystemOneProviderChoice;
	/** What a provider choice resolves to right now (provider in force, or the key it lacks). */
	describeSystemOneAccess?: (choice: SystemOneProviderChoice) => string;
	autoLearn: AutoLearnSettings;
	autoLearnScope?: SettingsScope;
	contextPolicyEnforcement: ContextPromptEnforcementSettings;
	contextPolicyEnforcementScope?: SettingsScope;
	contextMemoryRetrieval: MemoryRetrievalSettings;
	contextMemoryRetrievalScope?: SettingsScope;
	currentModelPattern?: string;
	autoLearnModelOptions?: SelectItem[];
	/** Resolve the concrete thinking surface for a configured model pattern. */
	resolveModelThinkingLevels?: (modelPattern: string | undefined) => ThinkingLevel[] | undefined;
	/**
	 * Open the settings screen with this item already focused and its submenu open (e.g.
	 * "model-router" to land straight in Router Setup). Unknown ids leave the plain list showing.
	 */
	initialItemId?: string;
	activeProfileName?: string;
	profileOptions?: SelectItem[];
	externalResourceRoots?: string[];
	trustedResourceRoots?: string[];
}

export interface SettingsCallbacks {
	onAutoCompactChange: (enabled: boolean) => void;
	onCostGuardChange: (settings: CostGuardSettings, scope: SettingsScope) => void;
	onShowImagesChange: (enabled: boolean) => void;
	onImageWidthCellsChange: (width: number) => void;
	onAutoResizeImagesChange: (enabled: boolean) => void;
	onBlockImagesChange: (blocked: boolean) => void;
	onEnableSkillCommandsChange: (enabled: boolean) => void;
	onSteeringModeChange: (mode: "all" | "one-at-a-time") => void;
	onFollowUpModeChange: (mode: "all" | "one-at-a-time") => void;
	onTransportChange: (transport: Transport) => void;
	onHttpIdleTimeoutMsChange: (timeoutMs: number) => void;
	onThinkingLevelChange: (level: ThinkingLevel) => void;
	onThemeChange: (theme: string) => void;
	onLanguageChange: (language: LanguageSetting) => void;
	onThemePreview?: (theme: string) => void;
	onHideThinkingBlockChange: (hidden: boolean) => void;
	onProjectContextFilesChange: (mode: "off" | "on-demand", scope: SettingsScope) => void;
	onCollapseChangelogChange: (collapsed: boolean) => void;
	onDoubleEscapeActionChange: (action: "fork" | "tree" | "none") => void;
	onTreeFilterModeChange: (mode: TreeFilterMode) => void;
	onShowHardwareCursorChange: (enabled: boolean) => void;
	onEditorPaddingXChange: (padding: number) => void;
	onAutocompleteMaxVisibleChange: (maxVisible: number) => void;
	onQuietStartupChange: (enabled: boolean) => void;
	onClearOnShrinkChange: (enabled: boolean) => void;
	onShowTerminalProgressChange: (enabled: boolean) => void;
	onWarningsChange: (warnings: WarningSettings) => void;
	onSelfModificationChange: (settings: SelfModificationSettings, scope: SettingsScope) => void;
	onAutonomyChange: (settings: AutonomySettings, scope: SettingsScope) => void;
	onResearchLaneChange: (settings: ResearchLaneSettings, scope: SettingsScope) => void;
	onWorkerDelegationChange: (settings: WorkerDelegationSettings, scope: SettingsScope) => void;
	onWorkerDelegationPatch?: (patch: WorkerDelegationSettingsPatch, scope: SettingsScope) => void;
	onContextCurationChange: (settings: ContextCurationSettings, scope: SettingsScope) => void;
	onLearningPolicyChange: (settings: LearningPolicySettings, scope: SettingsScope) => void;
	onAdvisorChange?: (settings: AdvisorSettings, scope: SettingsScope) => AdvisorSettings & { error?: string };
	onAdvisorClear?: (scope: SettingsScope) => AdvisorSettings & { error?: string };
	onModelCapabilityChange: (settings: ModelCapabilitySettings, scope: SettingsScope) => void;
	onSystemOneProviderChange?: (choice: SystemOneProviderChoice) => void;
	onModelRouterChange: (settings: ModelRouterSettings, scope: SettingsScope) => void;
	onAutoLearnChange: (settings: AutoLearnSettings, scope: SettingsScope) => void;
	onContextPolicyEnforcementChange: (settings: ContextPromptEnforcementSettings, scope: SettingsScope) => void;
	onContextMemoryRetrievalChange: (settings: MemoryRetrievalSettings, scope: SettingsScope) => void;
	onResourcesHubAction?: (action: string) => void;
	/** Router Setup actions: configure-models, calibrate-*, preview:<task>, preview-live:<task>, diagnostics. */
	onModelRouterAction?: (action: string) => void;
	onCancel: () => void;
}

function projectContextFilesSummary(mode: "off" | "on-demand", scope: SettingsScope | undefined): string {
	const words = interfaceText().settingsScreen.projectContextScope;
	if (mode !== "on-demand") return words.globalOnly;
	return scope === "project" ? words.thisProject : scope === "global" ? words.allProjects : words.thisDirectory;
}

interface ScopedRows {
	items: SettingItem[];
	onChange(id: string, raw: string): void;
	heading?: string;
}

/** Changing destination rebuilds the view. Only edits to the rows below it can reach a writer. */
class ScopedSettingsSubmenu extends SettingsListSubmenu {
	constructor(
		title: SettingText,
		initial: SettingsScope,
		rows: (scope: SettingsScope) => ScopedRows,
		cancel: () => void,
		directory = false,
	) {
		super();
		const words = screenText().valueLabels;
		const mount = (scope: SettingsScope) => {
			const { items, onChange, heading } = rows(scope);
			this.clear();
			if (heading) this.addChild(new SelectorHeading(heading, ""));
			const destination: SettingItem = {
				id: "scope",
				...title,
				currentValue: scope,
				values: directory ? ["directoryProfile", "project", "global"] : ["global", "project"],
				valueLabels: directory
					? {
							directoryProfile: words.projectContextScope["this-directory"],
							project: words.projectContextScope["this-project"],
							global: words.projectContextScope["all-projects"],
						}
					: words.scope,
			};
			this.mountSettingsList(
				[destination, ...items],
				(id, value) => {
					if (id === destination.id) mount(value as SettingsScope);
					else onChange(id, value);
				},
				cancel,
			);
		};
		mount(initial);
	}
}

type ScopedValues = Pick<
	SettingsConfig,
	| "costGuard"
	| "selfModification"
	| "contextCuration"
	| "autonomy"
	| "autoLearn"
	| "researchLane"
	| "learningPolicy"
	| "modelCapability"
	| "contextPolicyEnforcement"
	| "contextMemoryRetrieval"
>;
export function resolveScopedValues(layer: Settings) {
	const autonomy = resolveAutonomySettings(layer);
	return {
		autonomy,
		costGuard: normalizeCostGuardSettings(layer.costGuard ?? {}),
		selfModification: resolveSelfModificationSettings(layer),
		contextCuration: resolveContextCurationSettings(layer),
		autoLearn: resolveAutoLearnSettings(autonomy.mode, {
			...layer.autoLearn,
			model: layer.autoLearn?.model ?? layer.modelRouter?.learningModel,
		}),
		researchLane: resolveResearchLaneSettings(layer),
		learningPolicy: resolveLearningPolicySettings(layer),
		modelCapability: resolveModelCapabilitySettings(layer),
		contextPolicyEnforcement: resolveContextPromptEnforcementSettings(layer, getContextGcSettings(layer.contextGc)),
		contextMemoryRetrieval: resolveMemoryRetrievalSettings(layer),
	};
}
const defaults = resolveScopedValues({});
type SettingText = Pick<SettingItem, "label" | "description">;
type SettingField<T> = [
	key: keyof T & string,
	text: SettingText,
	choices: string[] | NonNullable<SettingItem["submenu"]>,
	labels?: SettingItem["valueLabels"],
];

/** A scope change selects a destination. Only a field edit publishes, against that layer's latest sparse settings. */
function scopedSetting<K extends keyof ScopedValues>(
	config: SettingsConfig,
	key: K,
	id: string,
	title: SettingText,
	scopeTitle: SettingText,
	summary: (settings: ScopedValues[K]) => string,
	save: (settings: ScopedValues[K], scope: SettingsScope) => void,
	fields: SettingField<ScopedValues[K]>[],
	fallback: ScopedValues[K] = defaults[key],
): SettingItem {
	const initial = config[`${key}Scope`] ?? "global";
	const local: Partial<Record<SettingsScope, ScopedValues[K]>> = { [initial]: config[key] };
	let current: ScopedValues[K] = { ...config[key] };
	return {
		id,
		...title,
		currentValue: summary(current),
		submenu: (_value, done) => {
			const project = config.readSettingsScope?.("project");
			return new ScopedSettingsSubmenu(
				scopeTitle,
				project ? (project.layer[key] ? "project" : "global") : initial,
				(scope) => {
					const state: ScopedValues[K] = config.readSettingsScope?.(scope).values[key] ?? local[scope] ?? fallback;
					const items = fields.map(
						([field, text, choices, labels]): SettingItem => ({
							id: field,
							...text,
							currentValue: String(state[field] ?? fallback[field] ?? ""),
							...(Array.isArray(choices) ? { values: choices } : { submenu: choices }),
							valueLabels:
								labels ?? (typeof fallback[field] === "boolean" ? screenText().valueLabels.onOff : undefined),
						}),
					);
					return {
						items,
						onChange(fieldId, raw) {
							const field = fields.find(([id]) => id === fieldId);
							if (!field) return;
							const [name] = field;
							const value =
								typeof fallback[name] === "boolean"
									? raw === "true"
									: typeof fallback[name] === "number"
										? Number(raw)
										: normalizeOptionalString(raw);
							const target = config.readSettingsScope
								? config.readSettingsScope(scope).layer[key]
								: local[scope];
							const next = { ...target, [name]: value } as ScopedValues[K];
							if (key === "costGuard") {
								const guard = normalizeCostGuardSettings({ ...state, ...next } as CostGuardSettings);
								if (name === "enabled" && guard.enabled && guard.maxTurnUsd <= 0) {
									guard.maxTurnUsd = DEFAULT_ENABLED_COST_GUARD_MAX_TURN_USD;
									items.find((item) => item.id === "maxTurnUsd")!.currentValue = String(guard.maxTurnUsd);
								}
								Object.assign(next, guard);
							}
							save(next, scope);
							if (!config.readSettingsScope) local[scope] = current = next;
						},
					};
				},
				() => done(summary(config.readSettingsScope?.("project").values[key] ?? current)),
			);
		},
	};
}

function modelRouterRows(
	settings: ModelRouterSettings,
	currentModelPattern: string | undefined,
	modelOptions: SelectItem[] | undefined,
	resolveModelThinkingLevels: SettingsConfig["resolveModelThinkingLevels"],
	onChange: (settings: ModelRouterSettings) => void,
	pool?: ModelRouterPoolView,
	onAction?: (action: string) => void,
): ScopedRows {
	let state: ModelRouterSettings = {
		...settings,
		enabled: settings.enabled ?? false,
		selectionMode: settings.selectionMode ?? "manual",
		poolPreference: settings.poolPreference ?? "subscription-first",
	};
	const manualTiers = () => state.selectionMode === "manual";
	const tierValue = (model: string | undefined, thinking: ThinkingLevel | undefined): string =>
		routerTierValue(model, thinking, manualTiers() ? screenText().values.notSet : screenText().values.auto);
	const levelsForModel = (modelPattern: string | undefined): ThinkingLevel[] | undefined =>
		resolveModelThinkingLevels?.(modelPattern ?? currentModelPattern);
	const keepSupportedThinking = (
		level: ThinkingLevel | undefined,
		modelPattern: string | undefined,
	): ThinkingLevel | undefined => {
		const levels = levelsForModel(modelPattern);
		return level && levels && !levels.includes(level) ? undefined : level;
	};
	state.cheapThinking = keepSupportedThinking(state.cheapThinking, state.cheapModel);
	state.mediumThinking = keepSupportedThinking(state.mediumThinking, state.mediumModel);
	state.expensiveThinking = keepSupportedThinking(state.expensiveThinking, state.expensiveModel);
	state.executorThinking = keepSupportedThinking(state.executorThinking, state.executorModel);
	const candidates = routerModelOptions(modelOptions ?? [], pool);
	const tierOptions = (clear: string): SelectItem[] => [
		{
			value: MODEL_ROUTER_UNSET_MODEL_VALUE,
			label: manualTiers() ? screenText().values.unset : screenText().values.autoTier,
			description: manualTiers() ? clear : screenText().modelRouter.autoSelectTier,
		},
		...candidates,
	];
	const tierClearLabels = {
		cheap: screenText().modelRouter.clearCheap,
		medium: screenText().modelRouter.clearMedium,
		expensive: screenText().modelRouter.clearExpensive,
	};
	const executorModelOptions = [
		{
			value: MODEL_ROUTER_UNSET_MODEL_VALUE,
			label: screenText().values.unset,
			description: screenText().modelRouter.clearExecutor,
		},
		...candidates,
	];
	const learningModelOptions = [activeModelOption(currentModelPattern), ...candidates];
	const routedTierThinkingOptions = (modelPattern: string | undefined) =>
		buildModelRouterThinkingOptions(screenText().modelRouter.inheritThinking, levelsForModel(modelPattern));

	const items: SettingItem[] = [
		{
			id: "model-router-enabled",
			label: screenText().modelRouter.enabled.label,
			description: screenText().modelRouter.enabled.description,
			currentValue: booleanSettingValue(state.enabled),
			values: ["false", "true"],
			valueLabels: screenText().valueLabels.onOff,
		},
		{
			id: "model-router-selection-mode",
			label: screenText().modelRouter.selectionMode.label,
			description: screenText().modelRouter.selectionMode.description,
			currentValue: state.selectionMode ?? "manual",
			values: ["manual", "auto", "hybrid"],
			valueLabels: screenText().valueLabels.routerSelection,
		},
		{
			id: "model-router-pool",
			label: screenText().modelRouter.pool.label,
			description: screenText().modelRouter.pool.description,
			currentValue: modelRouterPoolSummary(pool),
			submenu: (_currentValue, done) => {
				const options: SelectItem[] = [
					{
						value: "configure-models",
						label: screenText().modelRouter.configureModels.label,
						description: screenText().modelRouter.configureModels.description,
					},
					...(pool?.refs ?? []).map((ref, index) => ({
						value: `calibrate:${ref}`,
						label: ref,
						description: pool?.calibration[index] ?? ref,
					})),
				];
				return new SelectSubmenu(
					screenText().modelRouter.poolMenuTitle,
					pool
						? screenText().modelRouter.poolMenuDescription(
								modelRouterPoolSummary(pool),
								pool.subscriptionRefs.length,
							)
						: screenText().modelRouter.poolUnavailable,
					options,
					"",
					(value) => {
						done(modelRouterPoolSummary(pool));
						onAction?.(value);
					},
					() => done(modelRouterPoolSummary(pool)),
				);
			},
		},
		{
			id: "model-router-pool-preference",
			label: screenText().modelRouter.poolPreference.label,
			description: screenText().modelRouter.poolPreference.description,
			currentValue: state.poolPreference ?? "subscription-first",
			values: ["subscription-first", "balanced"],
			valueLabels: screenText().valueLabels.routerPoolPreference,
		},
		...(["cheap", "medium", "expensive"] as const).map((tier): SettingItem => {
			const modelKey = `${tier}Model` as const;
			const thinkingKey = `${tier}Thinking` as const;
			return {
				id: `model-router-${tier}`,
				label: screenText().modelRouter[modelKey].label,
				description: screenText().modelRouter[modelKey].description,
				currentValue: tierValue(state[modelKey], state[thinkingKey]),
				submenu: (_currentValue, done) =>
					new ModelSelectionSubmenu(
						tierOptions(tierClearLabels[tier]),
						state[modelKey] ?? MODEL_ROUTER_UNSET_MODEL_VALUE,
						(value) => {
							const model = value === MODEL_ROUTER_UNSET_MODEL_VALUE ? undefined : value;
							state = {
								...state,
								[modelKey]: model,
								[thinkingKey]: keepSupportedThinking(state[thinkingKey], model),
							};
							publishChange();
							done(tierValue(state[modelKey], state[thinkingKey]));
						},
						() => done(),
						{
							title: screenText().modelPicker[tier].title,
							description: screenText().modelPicker.description,
							customTitle: screenText().modelPicker[tier].customTitle,
							customDescription: screenText().modelPicker.customDescription,
							customEmptyHint: screenText().modelPicker.emptyClears,
							customEmptyValue: MODEL_ROUTER_UNSET_MODEL_VALUE,
						},
					),
			};
		}),
		{
			id: "model-router-executor",
			label: screenText().modelRouter.executorModel.label,
			description: screenText().modelRouter.executorModel.description,
			currentValue: routerTierValue(state.executorModel, state.executorThinking),
			submenu: (_currentValue, done) =>
				new ModelSelectionSubmenu(
					executorModelOptions,
					state.executorModel ?? MODEL_ROUTER_UNSET_MODEL_VALUE,
					(value) => {
						const executorModel = value === MODEL_ROUTER_UNSET_MODEL_VALUE ? undefined : value;
						state = {
							...state,
							executorModel,
							executorThinking: keepSupportedThinking(state.executorThinking, executorModel),
						};
						publishChange();
						done(routerTierValue(state.executorModel, state.executorThinking));
					},
					() => done(),
					{
						title: screenText().modelPicker.executor.title,
						description: screenText().modelPicker.executorDescription,
						customTitle: screenText().modelPicker.executor.customTitle,
						customDescription: screenText().modelPicker.customDescription,
						customEmptyHint: screenText().modelPicker.emptyClears,
						customEmptyValue: MODEL_ROUTER_UNSET_MODEL_VALUE,
					},
				),
		},
		{
			id: "model-router-learning",
			label: screenText().modelRouter.learningModel.label,
			description: screenText().modelRouter.learningModel.description,
			currentValue: optionalStringValue(state.learningModel, "active"),
			submenu: (_currentValue, done) =>
				new ModelSelectionSubmenu(
					learningModelOptions,
					state.learningModel ?? DEFAULT_AUTO_LEARN_SETTINGS.model,
					(value) => {
						state = { ...state, learningModel: value };
						publishChange();
						done(optionalStringValue(state.learningModel, "active"));
					},
					() => done(),
					{
						title: screenText().modelPicker.learning.title,
						description: screenText().modelPicker.learning.description,
						customTitle: screenText().modelPicker.learning.customTitle,
						customDescription: screenText().modelPicker.learning.customDescription,
						customEmptyHint: screenText().modelPicker.learning.customEmptyHint,
						customEmptyValue: DEFAULT_AUTO_LEARN_SETTINGS.model,
					},
				),
		},
		...(["cheap", "medium", "expensive", "executor"] as const).map((tier): SettingItem => {
			const modelKey = `${tier}Model` as const;
			const thinkingKey = `${tier}Thinking` as const;
			return {
				id: `model-router-${tier}-thinking`,
				label: screenText().modelRouter[thinkingKey].label,
				description: screenText().modelRouter[thinkingKey].description,
				currentValue: state[thinkingKey] ?? screenText().values.inherit,
				submenu: (_currentValue, done) =>
					new SelectSubmenu(
						screenText().modelRouter[`${tier}ThinkingTitle`],
						screenText().modelRouter[`${tier}ThinkingDescription`],
						routedTierThinkingOptions(state[modelKey]),
						state[thinkingKey] ?? MODEL_ROUTER_INHERIT_THINKING_VALUE,
						(value) => {
							state = {
								...state,
								[thinkingKey]:
									value === MODEL_ROUTER_INHERIT_THINKING_VALUE ? undefined : (value as ThinkingLevel),
							};
							publishChange();
							done(state[thinkingKey] ?? screenText().values.inherit);
						},
						() => done(),
					),
			};
		}),
		{
			id: "model-router-fitness-gate",
			label: screenText().modelRouter.fitnessGate.label,
			description: screenText().modelRouter.fitnessGate.description,
			currentValue: booleanSettingValue(state.fitnessGate),
			values: ["false", "true"],
			valueLabels: screenText().valueLabels.onOff,
		},
		{
			id: "model-router-calibrate",
			label: screenText().modelRouter.calibrate.label,
			description: screenText().modelRouter.calibrate.description,
			currentValue: pool
				? screenText().modelRouter.calibrate.currentValue(pool.needsCalibration.length)
				: screenText().modelRouter.calibrate.currentValue(undefined),
			submenu: (_currentValue, done) => {
				const count = pool?.refs.length ?? 0;
				const pending = pool?.needsCalibration.length ?? 0;
				const options: SelectItem[] = [
					{
						value: "calibrate-one",
						label: screenText().modelRouter.calibrate.one.label,
						description: screenText().modelRouter.calibrate.one.description(describeRouterCalibrationScope()),
					},
					{
						value: "calibrate-unprobed",
						label: screenText().modelRouter.calibrate.unprobed.label(pending),
						description: screenText().modelRouter.calibrate.unprobed.description,
					},
					{
						value: "calibrate-all",
						label: screenText().modelRouter.calibrate.all.label(count),
						description: screenText().modelRouter.calibrate.all.description,
					},
				];
				return new SelectSubmenu(
					screenText().modelRouter.calibrate.title,
					screenText().modelRouter.calibrate.subtitle(describeRouterCalibrationScope()),
					options,
					"",
					(value) => {
						done();
						onAction?.(value);
					},
					() => done(),
				);
			},
		},
		{
			id: "model-router-preview",
			label: screenText().modelRouter.preview.label,
			description: screenText().modelRouter.preview.description,
			currentValue: screenText().values.enterTask,
			submenu: (_currentValue, done) =>
				new TextInputSubmenu(
					screenText().modelRouter.preview.title,
					screenText().modelRouter.preview.taskDescription,
					"",
					(value) => {
						done();
						const task = value.trim();
						if (!task) return;
						onAction?.(
							task.startsWith("live:") ? `preview-live:${task.slice("live:".length).trim()}` : `preview:${task}`,
						);
					},
					() => done(),
					screenText().modelRouter.preview.emptyHint,
				),
		},
		{
			id: "model-router-diagnostics",
			label: screenText().modelRouter.diagnostics.label,
			description: screenText().modelRouter.diagnostics.description,
			currentValue: screenText().values.show,
			submenu: (_currentValue, done) =>
				new SelectSubmenu(
					screenText().modelRouter.diagnostics.title,
					screenText().modelRouter.diagnostics.reportInto,
					[
						{
							value: "diagnostics",
							label: screenText().modelRouter.diagnostics.show.label,
							description: screenText().modelRouter.diagnostics.show.description,
						},
					],
					"diagnostics",
					(value) => {
						done();
						onAction?.(value);
					},
					() => done(),
				),
		},
		{
			id: "model-router-hmoe-preset",
			label: screenText().modelRouter.hmoePreset.label,
			description: screenText().modelRouter.hmoePreset.description,
			currentValue: state.hmoePreset ?? "balanced",
			values: [...HMOE_PRESETS],
			valueLabels: screenText().valueLabels.hmoePreset,
		},
		{
			id: "model-router-hmoe-team",
			label: screenText().modelRouter.hmoeTeam.label,
			description: screenText().modelRouter.hmoeTeam.description,
			currentValue: state.hmoeTeamStrategy ?? "single",
			values: [...HMOE_TEAM_STRATEGIES],
			valueLabels: screenText().valueLabels.hmoeTeam,
		},
		{
			id: "model-router-hmoe-independence",
			label: screenText().modelRouter.hmoeIndependence.label,
			description: screenText().modelRouter.hmoeIndependence.description,
			currentValue: state.hmoeIndependence ?? "none",
			values: [...HMOE_INDEPENDENCE_LEVELS],
			valueLabels: screenText().valueLabels.hmoeIndependence,
		},
		{
			id: "model-router-hmoe-preference",
			label: screenText().modelRouter.hmoePreference.label,
			description: screenText().modelRouter.hmoePreference.description,
			currentValue: state.hmoePreference ?? "prefer_subscription",
			values: [...HMOE_PREFERENCES],
			valueLabels: screenText().valueLabels.hmoePreference,
		},
	];

	const publishChange = () => {
		for (const tier of ["cheap", "medium", "expensive", "executor"] as const) {
			const model = state[`${tier}Model`];
			const thinking = state[`${tier}Thinking`];
			const modelRow = items.find((item) => item.id === `model-router-${tier}`);
			if (modelRow)
				modelRow.currentValue = tier === "executor" ? routerTierValue(model, thinking) : tierValue(model, thinking);
			const thinkingRow = items.find((item) => item.id === `model-router-${tier}-thinking`);
			if (thinkingRow) thinkingRow.currentValue = thinking ?? screenText().values.inherit;
		}
		onChange({ ...state });
	};

	return {
		items,
		heading: screenText().rows.modelRouter.label,
		onChange(id, newValue) {
			switch (id) {
				case "model-router-enabled":
					state = { ...state, enabled: newValue === "true" };
					break;
				case "model-router-selection-mode":
					state = { ...state, selectionMode: newValue as ModelRouterSelectionMode };
					break;
				case "model-router-pool-preference":
					state = { ...state, poolPreference: newValue as ModelRouterPoolPreference };
					break;
				case "model-router-fitness-gate":
					state = { ...state, fitnessGate: newValue === "true" };
					break;
				case "model-router-hmoe-preset":
					state = { ...state, hmoePreset: newValue as HmoePreset };
					break;
				case "model-router-hmoe-team":
					state = { ...state, hmoeTeamStrategy: newValue as HmoeTeamStrategy };
					break;
				case "model-router-hmoe-independence":
					state = { ...state, hmoeIndependence: newValue as HmoeIndependence };
					break;
				case "model-router-hmoe-preference":
					state = { ...state, hmoePreference: newValue as HmoePreference };
					break;
				default:
					return;
			}
			publishChange();
		},
	};
}

/**
 * A submenu component for selecting from a list of options.
 */
class WarningSettingsSubmenu extends SettingsListSubmenu {
	private state: WarningSettings;

	constructor(warnings: WarningSettings, onChange: (warnings: WarningSettings) => void, onCancel: () => void) {
		super();

		this.state = { ...warnings };

		const items: SettingItem[] = [
			{
				id: "anthropic-extra-usage",
				label: screenText().warnings.anthropicExtraUsage.label,
				description: screenText().warnings.anthropicExtraUsage.description,
				currentValue: (this.state.anthropicExtraUsage ?? false) ? "true" : "false",
				values: ["true", "false"],
				valueLabels: screenText().valueLabels.onOff,
			},
		];

		this.mountSettingsList(
			items,
			(id, newValue) => {
				switch (id) {
					case "anthropic-extra-usage":
						this.state = { ...this.state, anthropicExtraUsage: newValue === "true" };
						onChange({ ...this.state });
						break;
				}
			},
			onCancel,
		);
	}
}

/**
 * Main settings selector component.
 */
export class SettingsSelectorComponent extends Container {
	private settingsList: SettingsList;

	constructor(config: SettingsConfig, callbacks: SettingsCallbacks) {
		super();

		const supportsImages = getCapabilities().images;
		const followUpKey = keyDisplayText("app.message.followUp");
		let currentWarnings = { ...config.warnings };
		const words = screenText();
		let currentAdvisor: AdvisorSettings & { error?: string } = { ...config.advisor };
		const advisorDescription = () =>
			currentAdvisor.error ??
			screenText().peer.description(
				screenText().scopes[config.getAdvisorSettingsScope?.() ?? config.advisorScope ?? "global"],
			);
		let currentWorkerDelegation: WorkerDelegationSettings = { ...config.workerDelegation };
		const routerScope = config.modelRouterScope ?? "global";
		const localRouter: Partial<Record<SettingsScope, ModelRouterSettings>> = { [routerScope]: config.modelRouter };
		const instructionScope = config.projectContextFilesScope ?? "directoryProfile";
		const localInstructions: Partial<Record<SettingsScope, "off" | "on-demand">> = {
			[instructionScope]: config.projectContextFiles,
		};
		let currentModelRouter: ModelRouterSettings = { ...config.modelRouter };
		const changes = new Map<string, (value: string) => void>();
		const bind = (item: SettingItem, change: (value: string) => void): SettingItem => {
			changes.set(item.id, change);
			return item;
		};
		const toggle = (id: string, title: SettingText, current: boolean, save: (value: boolean) => void) =>
			bind(
				{
					id,
					...title,
					currentValue: current ? "true" : "false",
					values: ["true", "false"],
					valueLabels: words.valueLabels.onOff,
				},
				(value) => save(value === "true"),
			);
		const items: SettingItem[] = [
			toggle("autocompact", words.rows.autoCompact, config.autoCompact, (value) =>
				callbacks.onAutoCompactChange(value),
			),
			...(supportsImages
				? [
						toggle("show-images", words.rows.showImages, config.showImages, (value) =>
							callbacks.onShowImagesChange(value),
						),
						bind(
							{
								id: "image-width-cells",
								...words.rows.imageWidth,
								currentValue: String(config.imageWidthCells),
								values: ["60", "80", "120"],
							},
							(value) => callbacks.onImageWidthCellsChange(parseInt(value, 10)),
						),
					]
				: []),
			toggle("auto-resize-images", words.rows.autoResizeImages, config.autoResizeImages, (value) =>
				callbacks.onAutoResizeImagesChange(value),
			),
			toggle("block-images", words.rows.blockImages, config.blockImages, (value) =>
				callbacks.onBlockImagesChange(value),
			),
			toggle("skill-commands", words.rows.skillCommands, config.enableSkillCommands, (value) =>
				callbacks.onEnableSkillCommandsChange(value),
			),
			toggle("show-hardware-cursor", words.rows.showHardwareCursor, config.showHardwareCursor, (value) =>
				callbacks.onShowHardwareCursorChange(value),
			),
			bind(
				{
					id: "editor-padding",
					...words.rows.editorPadding,
					currentValue: String(config.editorPaddingX),
					values: ["0", "1", "2", "3"],
				},
				(value) => callbacks.onEditorPaddingXChange(parseInt(value, 10)),
			),
			bind(
				{
					id: "autocomplete-max-visible",
					...words.rows.autocompleteMaxItems,
					currentValue: String(config.autocompleteMaxVisible),
					values: ["3", "5", "7", "10", "15", "20"],
				},
				(value) => callbacks.onAutocompleteMaxVisibleChange(parseInt(value, 10)),
			),
			toggle("clear-on-shrink", words.rows.clearOnShrink, config.clearOnShrink, (value) =>
				callbacks.onClearOnShrinkChange(value),
			),
			toggle("terminal-progress", words.rows.terminalProgress, config.showTerminalProgress, (value) =>
				callbacks.onShowTerminalProgressChange(value),
			),
			scopedSetting(
				config,
				"costGuard",
				"cost-guard",
				words.rows.costGuard,
				words.costGuard.scope,
				costGuardSummary,
				callbacks.onCostGuardChange,
				[
					["enabled", words.costGuard.enabled, ["false", "true"]],
					[
						"maxTurnUsd",
						words.costGuard.maxTurnUsd,
						(current, done) =>
							new TextInputSubmenu(
								words.costGuard.title,
								words.costGuard.description,
								current,
								(text) => {
									const amount = Number(text.trim());
									done(Number.isFinite(amount) && amount >= 0 ? String(amount) : undefined);
								},
								() => done(),
								words.costGuard.hint,
							),
					],
					["action", words.costGuard.action, ["warn", "downgrade"], words.valueLabels.costGuardAction],
				],
			),
			bind(
				{
					id: "steering-mode",
					...words.rows.steeringMode,
					currentValue: config.steeringMode,
					values: ["one-at-a-time", "all"],
					valueLabels: screenText().valueLabels.delivery,
				},
				(value) => callbacks.onSteeringModeChange(value as "all" | "one-at-a-time"),
			),
			bind(
				{
					id: "follow-up-mode",
					label: screenText().rows.followUpMode.label,
					description: screenText().rows.followUpMode.description(followUpKey),
					currentValue: config.followUpMode,
					values: ["one-at-a-time", "all"],
					valueLabels: screenText().valueLabels.delivery,
				},
				(value) => callbacks.onFollowUpModeChange(value as "all" | "one-at-a-time"),
			),
			bind(
				{
					id: "transport",
					...words.rows.transport,
					currentValue: config.transport,
					values: ["sse", "websocket", "websocket-cached", "auto"],
					valueLabels: screenText().valueLabels.transport,
				},
				(value) => callbacks.onTransportChange(value as Transport),
			),
			bind(
				{
					id: "http-idle-timeout",
					...words.rows.httpIdleTimeout,
					currentValue: formatHttpIdleTimeoutMs(config.httpIdleTimeoutMs),
					values: HTTP_IDLE_TIMEOUT_CHOICES.map((choice) => choice.label),
					valueLabels: screenText().valueLabels.httpIdleTimeout,
				},
				(value) => {
					const choice = HTTP_IDLE_TIMEOUT_CHOICES.find((item) => item.label === value);
					if (choice) callbacks.onHttpIdleTimeoutMsChange(choice.timeoutMs);
				},
			),
			toggle("hide-thinking", words.rows.hideThinking, config.hideThinkingBlock, (value) =>
				callbacks.onHideThinkingBlockChange(value),
			),
			{
				id: "project-context-files",
				...words.rows.projectInstructions,
				currentValue: projectContextFilesSummary(config.projectContextFiles, config.projectContextFilesScope),
				submenu: (_value, done) =>
					new ScopedSettingsSubmenu(
						words.projectContext.scope,
						config.projectContextFilesScope ?? "directoryProfile",
						(scope) => ({
							items: [
								{
									id: "load",
									...words.projectContext.load,
									currentValue: config.readProjectContextFiles?.(scope) ?? localInstructions[scope] ?? "off",
									values: ["off", "on-demand"],
									valueLabels: {
										off: words.valueLabels.projectContextLoad["global-only"],
										"on-demand": words.valueLabels.projectContextLoad["on-demand"],
									},
								},
							],
							onChange: (_id, value) => {
								const mode = value === "on-demand" ? "on-demand" : "off";
								callbacks.onProjectContextFilesChange(mode, scope);
								localInstructions[scope] = config.projectContextFiles = mode;
								config.projectContextFilesScope = scope;
							},
						}),
						() => done(projectContextFilesSummary(config.projectContextFiles, config.projectContextFilesScope)),
						true,
					),
			},
			toggle("collapse-changelog", words.rows.collapseChangelog, config.collapseChangelog, (value) =>
				callbacks.onCollapseChangelogChange(value),
			),
			toggle("quiet-startup", words.rows.quietStartup, config.quietStartup, (value) =>
				callbacks.onQuietStartupChange(value),
			),
			bind(
				{
					id: "double-escape-action",
					...words.rows.doubleEscapeAction,
					currentValue: config.doubleEscapeAction,
					values: ["tree", "fork", "none"],
					valueLabels: screenText().valueLabels.doubleEscape,
				},
				(value) => callbacks.onDoubleEscapeActionChange(value as "fork" | "tree"),
			),
			bind(
				{
					id: "tree-filter-mode",
					...words.rows.treeFilterMode,
					currentValue: config.treeFilterMode,
					values: [...TREE_FILTER_MODES],
					valueLabels: screenText().valueLabels.treeFilter,
				},
				(value) => callbacks.onTreeFilterModeChange(value as TreeFilterMode),
			),
			scopedSetting(
				config,
				"selfModification",
				"self-modification",
				words.rows.selfModification,
				words.selfModification.scope,
				selfModificationSummary,
				callbacks.onSelfModificationChange,
				[
					["enabled", words.selfModification.enabled, ["true", "false"]],
					[
						"sourcePath",
						words.selfModification.sourcePath,
						(current, done) =>
							new TextInputSubmenu(
								words.selfModification.sourcePathTitle,
								words.selfModification.sourcePathDescription,
								current,
								(value) => done(value.trim()),
								() => done(),
							),
						{ "": words.values.notSet },
					],
				],
			),
			scopedSetting(
				config,
				"autonomy",
				"autonomy",
				words.rows.autonomy,
				words.autonomy.scope,
				autonomySummary,
				(settings, scope) => {
					callbacks.onAutonomyChange(settings, scope);
					const live = config.readSettingsScope?.("project").values;
					if (live) {
						this.settingsList.updateValue(
							"auto-learn",
							autoLearnSummary(live.autoLearn, autonomyModeValue(live.autonomy)),
						);
					}
				},
				[
					["mode", words.autonomy.mode, AUTONOMY_MODES, words.valueLabels.autonomyMode],
					["goalAutoContinue", words.autonomy.autoContinue, ["true", "false"]],
					["goalContinueTurns", words.autonomy.turns, AUTONOMY_GOAL_CONTINUE_TURN_VALUES],
					["maxStallTurns", words.autonomy.recoveryThreshold, AUTONOMY_MAX_STALL_TURN_VALUES],
					[
						"goalContinueMaxWallClockMinutes",
						words.autonomy.maxMinutes,
						AUTONOMY_GOAL_CONTINUE_MAX_WALL_CLOCK_MINUTE_VALUES,
					],
					["goalAutoContinueDelayMs", words.autonomy.delayMs, AUTONOMY_GOAL_AUTO_CONTINUE_DELAY_MS_VALUES],
				],
			),
			scopedSetting(
				config,
				"researchLane",
				"research-lane",
				words.rows.researchLane,
				words.researchLane.scope,
				researchLaneSummary,
				callbacks.onResearchLaneChange,
				[
					["enabled", words.researchLane.enabled, ["true", "false"]],
					["maxUsd", words.researchLane.budget, RESEARCH_LANE_MAX_USD_VALUES],
					["maxWallClockMs", words.researchLane.maxMilliseconds, RESEARCH_LANE_MAX_WALL_CLOCK_MS_VALUES],
					["idleDelayMs", words.researchLane.idleDelayMs, RESEARCH_LANE_IDLE_DELAY_MS_VALUES],
					["maxRunsPerSession", words.researchLane.runsPerSession, RESEARCH_LANE_MAX_RUNS_PER_SESSION_VALUES],
				],
			),
			{
				id: "worker-delegation",
				...words.rows.workerDelegation,
				currentValue: workerDelegationSummary(currentWorkerDelegation),
				submenu: (_currentValue, done) => {
					const readState =
						config.readWorkerDelegationState ??
						((_scope: SettingsScope): WorkerDelegationEditableView => ({
							effective: {
								enabled: currentWorkerDelegation.enabled ?? DEFAULT_WORKER_DELEGATION_ENABLED,
								maxUsd: currentWorkerDelegation.maxUsd ?? DEFAULT_WORKER_DELEGATION_MAX_USD,
								maxWallClockMs: currentWorkerDelegation.maxWallClockMs ?? 0,
								writeEnabled: currentWorkerDelegation.writeEnabled ?? true,
								account: currentWorkerDelegation.account ?? "other",
								thinking: currentWorkerDelegation.thinking ?? "step_down",
								routeProviders: currentWorkerDelegation.routeProviders ?? [],
								defaultPin: currentWorkerDelegation.modelPins?.default,
							},
							scopeLayer: currentWorkerDelegation,
							globalHasRouteProviders: (currentWorkerDelegation.routeProviders?.length ?? 0) > 0,
							latestWorkhorseByProvider: {},
						}));
					return new WorkerDelegationSettingsSubmenu({
						readState,
						providerOptions: config.workerRoutingProviderOptions ?? [],
						modelOptions: config.autoLearnModelOptions ?? [],
						resolveModelThinkingLevels: config.resolveModelThinkingLevels,
						onPatch: (patch, scope) => {
							if (callbacks.onWorkerDelegationPatch) {
								callbacks.onWorkerDelegationPatch(patch, scope);
							} else {
								currentWorkerDelegation = { ...currentWorkerDelegation, ...patch };
								callbacks.onWorkerDelegationChange(currentWorkerDelegation, scope);
							}
							const refreshed = readState(scope);
							currentWorkerDelegation = {
								...currentWorkerDelegation,
								enabled: refreshed.effective.enabled,
								maxUsd: refreshed.effective.maxUsd,
								maxWallClockMs: refreshed.effective.maxWallClockMs,
								writeEnabled: refreshed.effective.writeEnabled,
								account: refreshed.effective.account,
								thinking: refreshed.effective.thinking,
								routeProviders: [...refreshed.effective.routeProviders],
							};
						},
						onCancel: () => done(workerDelegationSummary(currentWorkerDelegation)),
						initialScope: config.workerDelegationScope ?? "global",
					});
				},
			},
			scopedSetting(
				config,
				"learningPolicy",
				"learning-policy",
				words.rows.learningPolicy,
				words.learningPolicy.scope,
				learningPolicySummary,
				callbacks.onLearningPolicyChange,
				[
					["enabled", words.learningPolicy.enabled, ["true", "false"]],
					["autoApplyEnabled", words.learningPolicy.autoApply, ["true", "false"]],
					["autoApplySupersessions", words.learningPolicy.autoApplySupersessions, ["true", "false"]],
					["confidenceThreshold", words.learningPolicy.confidence, ["25", "50", "60", "75", "90"]],
					["minObservations", words.learningPolicy.minObservations, ["1", "2", "3", "5"]],
				],
			),
			scopedSetting(
				config,
				"modelCapability",
				"model-capability",
				words.rows.modelCapability,
				words.modelCapability.scope,
				modelCapabilitySummary,
				callbacks.onModelCapabilityChange,
				[
					[
						"mode",
						words.modelCapability.mode,
						["auto", "off", "full", "lean", "minimal", "chat"],
						words.valueLabels.modelCapability,
					],
				],
			),
			scopedSetting(
				config,
				"contextCuration",
				"context-curation",
				words.rows.contextCuration,
				words.contextCuration.scope,
				contextCurationSummary,
				callbacks.onContextCurationChange,
				[
					["enabled", words.contextCuration.enabled, ["true", "false"]],
					[
						"model",
						words.contextCuration.model,
						["", ...(config.autoLearnModelOptions ?? []).map((option) => option.value).filter(Boolean)],
						{ "": words.valueLabels.unsetModel["(unset)"]! },
					],
					["maxJobsPerTurn", words.contextCuration.maxJobsPerTurn, ["1", "2", "4", "8", "16"]],
				],
			),
			...(config.systemOneProvider
				? [
						bind(
							{
								id: "system-one-provider",
								label: screenText().rows.systemOneProvider.label,
								description: config.describeSystemOneAccess?.(config.systemOneProvider) ?? "",
								currentValue: config.systemOneProvider,
								values: [...SYSTEM_ONE_PROVIDER_CHOICES],
								valueLabels: screenText().valueLabels.systemOneProvider,
							},
							(value) => {
								const choice = value as SystemOneProviderChoice;
								callbacks.onSystemOneProviderChange?.(choice);
								const row = items.find((item) => item.id === "system-one-provider");
								if (row && config.describeSystemOneAccess)
									row.description = config.describeSystemOneAccess(choice);
							},
						),
					]
				: []),
			{
				id: "advisor",
				label: screenText().rows.peer.label.toLowerCase().includes("advisor")
					? screenText().rows.peer.label
					: `${screenText().rows.peer.label} / Advisor`,
				description: advisorDescription(),
				currentValue: formatAdvisorSummary(currentAdvisor),
				submenu: (_value, done) =>
					new AdvisorSettingsSubmenu(
						currentAdvisor,
						config.autoLearnModelOptions ?? [],
						(model) => config.resolveModelThinkingLevels?.(model),
						(settings, scope) => {
							currentAdvisor = { ...(callbacks.onAdvisorChange?.(settings, scope) ?? settings) };
							const row = items.find((item) => item.id === "advisor");
							if (row) row.description = advisorDescription();
							return currentAdvisor;
						},
						() => done(formatAdvisorSummary(currentAdvisor)),
						config.getAdvisorSettingsScope?.() ?? config.advisorScope ?? "global",
						{
							readScopeSettings: config.readAdvisorScopeSettings,
							onClear: callbacks.onAdvisorClear
								? (scope) => {
										currentAdvisor = { ...(callbacks.onAdvisorClear?.(scope) ?? currentAdvisor) };
										const row = items.find((item) => item.id === "advisor");
										if (row) row.description = advisorDescription();
										return currentAdvisor;
									}
								: undefined,
						},
					),
			},
			{
				id: "model-router",
				...words.rows.modelRouter,
				currentValue: modelRouterSummary(currentModelRouter, config.modelRouterPool),
				submenu: (_value, done) => {
					const close = () =>
						done(
							modelRouterSummary(
								config.readModelRouterSettings?.() ?? currentModelRouter,
								config.modelRouterPool,
							),
						);
					return new ScopedSettingsSubmenu(
						words.modelRouter.scope,
						routerScope,
						(scope) =>
							modelRouterRows(
								config.readModelRouterSettings?.(scope) ?? localRouter[scope] ?? {},
								config.currentModelPattern,
								config.autoLearnModelOptions,
								config.resolveModelThinkingLevels,
								(settings) => {
									callbacks.onModelRouterChange(settings, scope);
									localRouter[scope] = currentModelRouter = settings;
								},
								config.modelRouterPool,
								(action) => {
									close();
									callbacks.onModelRouterAction?.(action);
								},
							),
						close,
					);
				},
			},
			scopedSetting(
				config,
				"autoLearn",
				"auto-learn",
				words.rows.autoLearn,
				words.autoLearn.scope,
				(settings) => autoLearnSummary(settings, autonomyModeValue(config.autonomy ?? {})),
				callbacks.onAutoLearnChange,
				[
					["enabled", words.autoLearn.enabled, ["true", "false"]],
					[
						"model",
						{
							label: words.autoLearn.model.label,
							description: words.autoLearn.model.description(config.currentModelPattern),
						},
						(model, done) =>
							new ModelSelectionSubmenu(
								[activeModelOption(config.currentModelPattern), ...(config.autoLearnModelOptions ?? [])],
								model,
								done,
								() => done(),
							),
						{ [DEFAULT_AUTO_LEARN_SETTINGS.model]: words.values.active },
					],
					["leaseMinutes", words.autoLearn.lease, ["30", "60", "90", "180"]],
					["maxConcurrentLearners", words.autoLearn.maxLearners, ["1", "2", "3", "4"]],
					["applyHighConfidence", words.autoLearn.applyHighConfidence, ["false", "true"]],
					["reflectionReview", words.autoLearn.reflectionReview, ["true", "false"]],
					["complexTaskToolCalls", words.autoLearn.complexTaskToolCalls, ["3", "5", "8", "12"]],
				],
				resolveAutoLearnSettings(autonomyModeValue(config.autonomy ?? {}), config.autoLearn),
			),
			scopedSetting(
				config,
				"contextPolicyEnforcement",
				"context-policy-enforcement",
				words.rows.contextPolicy,
				words.contextPolicy.scope,
				contextPolicyEnforcementSummary,
				callbacks.onContextPolicyEnforcementChange,
				[
					["enabled", words.contextPolicy.enabled, ["false", "true"]],
					[
						"preserveRecentMessages",
						words.contextPolicy.preserveRecent,
						CONTEXT_POLICY_PRESERVE_RECENT_MESSAGES_VALUES,
					],
					["minChars", words.contextPolicy.minChars, CONTEXT_POLICY_MIN_CHARS_VALUES],
				],
			),
			scopedSetting(
				config,
				"contextMemoryRetrieval",
				"context-memory-retrieval",
				words.rows.contextMemory,
				words.contextMemory.scope,
				contextMemoryRetrievalSummary,
				callbacks.onContextMemoryRetrievalChange,
				[
					["enabled", words.contextMemory.enabled, ["false", "true"]],
					["maxResults", words.contextMemory.maxResults, CONTEXT_MEMORY_RETRIEVAL_MAX_RESULTS_VALUES],
					["includeInPrompt", words.contextMemory.includeInPrompt, ["false", "true"]],
					["allowExternalEgress", words.contextMemory.externalQueries, ["false", "true"]],
				],
			),
			{
				id: "warnings",
				...words.rows.warnings,
				currentValue: screenText().values.configure,
				submenu: (_currentValue, done) =>
					new WarningSettingsSubmenu(
						currentWarnings,
						(warnings) => {
							currentWarnings = warnings;
							callbacks.onWarningsChange(warnings);
						},
						() => done(),
					),
			},
			{
				id: "thinking",
				...words.rows.thinkingLevel,
				currentValue: config.thinkingLevel,
				submenu: (currentValue, done) =>
					new SelectSubmenu(
						screenText().dialogs.thinkingTitle,
						screenText().dialogs.thinkingDescription,
						config.availableThinkingLevels.map(thinkingLevelOption),
						currentValue,
						(value) => {
							callbacks.onThinkingLevelChange(value as ThinkingLevel);
							done(value);
						},
						() => done(),
					),
			},
			bind(languageSettingsItem(config.language), (value) => callbacks.onLanguageChange(value as LanguageSetting)),
			{
				id: "theme",
				...words.rows.theme,
				currentValue: config.currentTheme,
				submenu: (currentValue, done) =>
					new SelectSubmenu(
						screenText().dialogs.themeTitle,
						screenText().dialogs.themeDescription,
						config.availableThemes.map((t) => ({
							value: t,
							label: t,
						})),
						currentValue,
						(value) => {
							callbacks.onThemeChange(value);
							done(value);
						},
						() => {
							// Restore original theme on cancel
							callbacks.onThemePreview?.(currentValue);
							done();
						},
						(value) => {
							// Preview theme on selection change
							callbacks.onThemePreview?.(value);
						},
					),
			},
		];

		const externalRoots = config.externalResourceRoots ?? [];
		const hasSources = externalRoots.length > 0;
		const hasProfiles = (config.profileOptions ?? []).filter((o) => o.value !== "(none)").length > 0;

		items.push({
			id: "resources",
			...words.rows.resources,
			currentValue: config.activeProfileName ?? screenText().values.none,
			submenu: (_currentValue, done) => {
				const options: SelectItem[] = [];

				if (!hasSources && !hasProfiles) {
					options.push({
						value: "nudge-add-source",
						label: screenText().resourcesMenu.addCatalog.label,
						description: screenText().resourcesMenu.addCatalog.description,
					});
				}

				options.push({
					value: "active-profile",
					label: screenText().resourcesMenu.profile.label,
					description: screenText().resourcesMenu.profile.description(
						config.activeProfileName ?? screenText().values.none,
					),
				});

				options.push({
					value: "manage-library",
					label: screenText().resourcesMenu.library.label,
					description: screenText().resourcesMenu.library.description,
				});

				options.push({
					value: "manage-profiles",
					label: screenText().resourcesMenu.profiles.label,
					description: screenText().resourcesMenu.profiles.description,
				});

				options.push({
					value: "sources",
					label: screenText().resourcesMenu.sources.label,
					description: screenText().resourcesMenu.sources.description(externalRoots.length),
				});

				return new SelectSubmenu(
					screenText().resourcesMenu.title,
					screenText().resourcesMenu.description,
					options,
					"",
					(value) => {
						done();
						callbacks.onResourcesHubAction?.(value);
					},
					() => done(),
				);
			},
		});

		// Add borders
		this.addChild(new DynamicBorder());

		this.settingsList = new SettingsList(
			items,
			10,
			getSettingsListTheme(),
			(id, value) => changes.get(id)?.(value),
			callbacks.onCancel,
			{ enableSearch: true },
		);

		this.addChild(this.settingsList);
		this.addChild(new DynamicBorder());

		if (config.initialItemId) this.settingsList.openItem(config.initialItemId);
	}

	getSettingsList(): SettingsList {
		return this.settingsList;
	}
}
