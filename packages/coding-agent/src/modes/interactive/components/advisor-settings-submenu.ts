/**
 * Interactive `/settings -> Peer / Advisor` submenu: manages scope selection, enable/disable toggle,
 * model picking (including manual entry and scope-override clearing), and reasoning-effort selection.
 */

import type { SelectItem, SettingItem } from "@caupulican/pi-tui";
import type { AdvisorSettings, SettingsScope } from "../../../core/settings/settings-schema.ts";
import type { ThinkingLevel } from "../../../kernel/index.ts";
import { THINKING_LEVEL_DESCRIPTIONS } from "../thinking-level-descriptions.ts";
import {
	AUTO_LEARN_CUSTOM_MODEL_VALUE,
	ModelSelectionSubmenu,
	SelectSubmenu,
	SettingsListSubmenu,
	screenText,
} from "./settings-submenu-primitives.ts";

const ADVISOR_CLEAR_OVERRIDE_VALUE = "__clear_advisor_override__";

export interface AdvisorSettingsSubmenuOptions {
	/** Reads the raw advisor settings stored in a specific scope when switching `advisor-scope`. */
	readScopeSettings?: (scope: SettingsScope) => AdvisorSettings;
	/** Clears the advisor override in the given scope and returns the newly effective advisor settings. */
	onClear?: (scope: SettingsScope) => AdvisorSettings & { error?: string };
}

/** Display summary for the `advisor-model` row (`model (thinkingLevel)` when both are set). */
export function formatAdvisorModelSummary(settings: AdvisorSettings): string {
	if (settings.model && settings.thinkingLevel) return `${settings.model} (${settings.thinkingLevel})`;
	if (settings.model) return settings.model;
	return screenText().values.agentChooses;
}

/** Display summary for the top-level `/settings` Peer / Advisor row. */
export function formatAdvisorSummary(settings: AdvisorSettings): string {
	if (settings.enabled === false) return screenText().values.off;
	if (settings.model && settings.thinkingLevel) return `${settings.model} (${settings.thinkingLevel})`;
	if (settings.model) return settings.model;
	if (settings.thinkingLevel) return `${screenText().values.agentChooses} (${settings.thinkingLevel})`;
	return screenText().values.agentChooses;
}

function buildAdvisorModelPickerOptions(
	modelOptions: SelectItem[],
	currentModel: string | undefined,
	saveScope: SettingsScope,
	canClear: boolean,
): SelectItem[] {
	const options: SelectItem[] = [
		{
			value: "",
			label: screenText().values.agentChooses,
			description: screenText().peer.choosesForEachReview,
		},
	];
	if (canClear && (saveScope === "project" || saveScope === "directoryProfile")) {
		const scopeLabel = screenText().valueLabels.scope[saveScope] ?? saveScope;
		options.push({
			value: ADVISOR_CLEAR_OVERRIDE_VALUE,
			label: "Clear override",
			description: `Remove ${scopeLabel} peer override and inherit from parent scope`,
		});
	}
	const seen = new Set(options.map((option) => option.value));
	for (const option of modelOptions) {
		if (seen.has(option.value)) continue;
		options.push(option);
		seen.add(option.value);
	}
	if (currentModel && !seen.has(currentModel)) {
		options.push({
			value: currentModel,
			label: currentModel,
			description: screenText().modelPicker.customSetting,
		});
		seen.add(currentModel);
	}
	options.push({
		value: AUTO_LEARN_CUSTOM_MODEL_VALUE,
		label: screenText().modelPicker.manualOption,
		description: screenText().modelPicker.manualOptionDescription,
	});
	return options;
}

export class AdvisorSettingsSubmenu extends SettingsListSubmenu {
	constructor(
		settings: AdvisorSettings,
		modelOptions: SelectItem[],
		resolveLevels: (model?: string) => ThinkingLevel[] | undefined,
		onChange: (settings: AdvisorSettings, scope: SettingsScope) => AdvisorSettings & { error?: string },
		onCancel: () => void,
		scope: SettingsScope = "global",
		options: AdvisorSettingsSubmenuOptions = {},
	) {
		super();
		let saveScope: SettingsScope = scope;
		let state: AdvisorSettings = options.readScopeSettings
			? { ...options.readScopeSettings(saveScope) }
			: { ...settings };

		const syncItems = () => {
			const enabledItem = items.find((item) => item.id === "advisor-enabled");
			if (enabledItem) enabledItem.currentValue = String(state.enabled ?? true);
			const modelItem = items.find((item) => item.id === "advisor-model");
			if (modelItem) modelItem.currentValue = formatAdvisorModelSummary(state);
			const thinkingItem = items.find((item) => item.id === "advisor-thinking");
			if (thinkingItem) thinkingItem.currentValue = state.thinkingLevel ?? screenText().values.agentChooses;
		};

		const publish = () => {
			const effective = onChange({ ...state }, saveScope);
			if (options.readScopeSettings && !effective.error) {
				state = { ...options.readScopeSettings(saveScope) };
			}
			syncItems();
		};

		const items: SettingItem[] = [
			{
				id: "advisor-scope",
				label: screenText().peer.scope.label,
				description: screenText().peer.scope.description,
				currentValue: saveScope,
				values: ["global", "project", "directoryProfile"],
				valueLabels: screenText().valueLabels.scope,
			},
			{
				id: "advisor-enabled",
				label: screenText().peer.enabled.label,
				description: screenText().peer.enabled.description,
				currentValue: String(state.enabled ?? true),
				values: ["true", "false"],
				valueLabels: screenText().valueLabels.onOff,
			},
			{
				id: "advisor-model",
				label: screenText().peer.model.label,
				description: screenText().peer.model.description,
				currentValue: formatAdvisorModelSummary(state),
				submenu: (_value, done) =>
					new ModelSelectionSubmenu(
						buildAdvisorModelPickerOptions(modelOptions, state.model, saveScope, Boolean(options.onClear)),
						state.model ?? "",
						(value) => {
							if (value === ADVISOR_CLEAR_OVERRIDE_VALUE && options.onClear) {
								const result = options.onClear(saveScope);
								state = options.readScopeSettings ? { ...options.readScopeSettings(saveScope) } : { ...result };
								syncItems();
								done(formatAdvisorModelSummary(state));
								return;
							}
							const model = value || undefined;
							const levels = model ? resolveLevels(model) : undefined;
							state = {
								...state,
								model,
								enabled: true,
								thinkingLevel:
									state.thinkingLevel && levels?.includes(state.thinkingLevel)
										? state.thinkingLevel
										: undefined,
							};
							publish();
							done(formatAdvisorModelSummary(state));
						},
						() => done(),
						{
							title: screenText().modelPicker.peer.title,
							description: screenText().modelPicker.peer.description,
							customTitle: screenText().modelPicker.peer.customTitle,
							customDescription: screenText().modelPicker.peer.customDescription,
							customEmptyHint: screenText().modelPicker.peer.customEmptyHint,
							customEmptyValue: "",
						},
					),
			},
			{
				id: "advisor-thinking",
				label: screenText().peer.thinking.label,
				description: screenText().peer.thinking.description,
				currentValue: state.thinkingLevel ?? screenText().values.agentChooses,
				submenu: (_value, done) =>
					new SelectSubmenu(
						screenText().peer.thinkingTitle,
						screenText().peer.thinkingDescription,
						[
							{ value: "", label: screenText().values.agentChooses },
							...(state.model ? (resolveLevels(state.model) ?? []) : []).map((level) => ({
								value: level,
								label: level,
								description: THINKING_LEVEL_DESCRIPTIONS[level],
							})),
						],
						state.thinkingLevel ?? "",
						(value) => {
							state = { ...state, thinkingLevel: value ? (value as ThinkingLevel) : undefined };
							publish();
							done(state.thinkingLevel ?? screenText().values.agentChooses);
						},
						() => done(),
					),
			},
		];

		this.mountSettingsList(
			items,
			(id, value) => {
				if (id === "advisor-scope") {
					saveScope = value as SettingsScope;
					if (options.readScopeSettings) {
						state = { ...options.readScopeSettings(saveScope) };
						syncItems();
					}
					return;
				}
				if (id === "advisor-enabled") {
					state = { ...state, enabled: value === "true" };
					publish();
				}
			},
			onCancel,
		);
	}
}
