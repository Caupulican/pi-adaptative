import { stripVTControlCharacters } from "node:util";
import { getCapabilities, setCapabilities } from "@caupulican/pi-tui";
import { beforeAll, expect, it, vi } from "vitest";
import type { ModelRouterSettings } from "../src/core/settings/settings-schema.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import {
	type SettingsCallbacks,
	type SettingsConfig,
	SettingsSelectorComponent,
} from "../src/modes/interactive/components/settings-selector.ts";
import { screenText } from "../src/modes/interactive/components/settings-submenu-primitives.ts";
import { modelPickerOptions } from "../src/modes/interactive/model-picker-options.ts";
import { routerCalibration } from "../src/modes/interactive/model-router-setup-commands.ts";
import {
	buildModelRouterPoolView,
	type SettingsSelectorHost,
	showSettingsSelector,
} from "../src/modes/interactive/settings-selector-flow.ts";
import { unverifiedModelWarning } from "../src/modes/interactive/unverified-model-warning.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

beforeAll(() => initTheme("dark"));

const enter = "\r";
const cancel = "\x1b";
const down = "\x1b[B";
const up = "\x1b[A";

it.each([null, "kitty"] as const)("keeps the plain settings order and typed callbacks with %s images", (images) => {
	const previous = getCapabilities();
	const received: Array<[string, unknown, boolean]> = [];
	const callbacks: Partial<SettingsCallbacks> = {};
	const rows: ReadonlyArray<readonly [string, string, boolean | number]> = [
		["autocompact", "onAutoCompactChange", true],
		...(images
			? ([
					["show-images", "onShowImagesChange", true],
					["image-width-cells", "onImageWidthCellsChange", 80],
				] as const)
			: []),
		["auto-resize-images", "onAutoResizeImagesChange", true],
		["block-images", "onBlockImagesChange", true],
		["skill-commands", "onEnableSkillCommandsChange", true],
		["show-hardware-cursor", "onShowHardwareCursorChange", true],
		["editor-padding", "onEditorPaddingXChange", 1],
		["autocomplete-max-visible", "onAutocompleteMaxVisibleChange", 5],
		["clear-on-shrink", "onClearOnShrinkChange", true],
		["terminal-progress", "onShowTerminalProgressChange", true],
	] as const;
	for (const [id, callback] of rows)
		Object.assign(callbacks, {
			[callback]: function (this: typeof callbacks, value: unknown) {
				received.push([id, value, this === callbacks]);
			},
		});
	try {
		setCapabilities({ ...previous, images });
		const list = new SettingsSelectorComponent(
			{ imageWidthCells: 60, editorPaddingX: 0, autocompleteMaxVisible: 3 } as SettingsConfig,
			callbacks as SettingsCallbacks,
		).getSettingsList();
		for (let index = 0; index < rows.length; index++) {
			if (index > 0) list.handleInput(down);
			list.handleInput(enter);
		}
		expect(received).toEqual(rows.map(([id, , value]) => [id, value, true]));
	} finally {
		setCapabilities(previous);
	}
});

it.each([
	["steering-mode", { steeringMode: "all" }, "onSteeringModeChange", "one-at-a-time"],
	["follow-up-mode", { followUpMode: "all" }, "onFollowUpModeChange", "one-at-a-time"],
	["transport", { transport: "sse" }, "onTransportChange", "websocket"],
	["double-escape-action", { doubleEscapeAction: "tree" }, "onDoubleEscapeActionChange", "fork"],
	["tree-filter-mode", { treeFilterMode: "default" }, "onTreeFilterModeChange", "no-tools"],
	["hide-thinking", { hideThinkingBlock: false }, "onHideThinkingBlockChange", true],
	["collapse-changelog", { collapseChangelog: false }, "onCollapseChangelogChange", true],
	["quiet-startup", { quietStartup: false }, "onQuietStartupChange", true],
] as const)("retains the choice and callback of %s", (id, config, callback, value) => {
	const save = vi.fn();
	const list = new SettingsSelectorComponent(
		config as SettingsConfig,
		{ [callback]: save } as unknown as SettingsCallbacks,
	).getSettingsList();
	expect(list.openItem(id)).toBe(true);
	expect(save).toHaveBeenCalledExactlyOnceWith(value);
});

it("refreshes the System One description after delivering its choice", () => {
	const save = vi.fn();
	const describe = vi.fn((choice: string) => `resolved-${choice}`);
	const config: Partial<SettingsConfig> = { systemOneProvider: "auto", describeSystemOneAccess: describe };
	const list = new SettingsSelectorComponent(
		config as SettingsConfig,
		{ onSystemOneProviderChange: save } as unknown as SettingsCallbacks,
	).getSettingsList();
	expect(list.openItem("system-one-provider")).toBe(true);
	expect(save).toHaveBeenCalledExactlyOnceWith("typesafe");
	expect(describe).toHaveBeenLastCalledWith("typesafe");
	expect(list.render(168).map(stripVTControlCharacters).join("\n")).toContain("resolved-typesafe");
});

it.each([
	["self-modification", "onSelfModificationChange", 1, { enabled: true }],
	["context-curation", "onContextCurationChange", 3, { maxJobsPerTurn: 8 }],
	["cost-guard", "onCostGuardChange", 1, { enabled: true, maxTurnUsd: 0.5, action: "warn" }],
	["research-lane", "onResearchLaneChange", 2, { maxUsd: 0.5 }],
	["learning-policy", "onLearningPolicyChange", 4, { confidenceThreshold: 60 }],
	["model-capability", "onModelCapabilityChange", 1, { mode: "off" }],
	["auto-learn", "onAutoLearnChange", 3, { leaseMinutes: 180 }],
	["context-policy-enforcement", "onContextPolicyEnforcementChange", 2, { preserveRecentMessages: 32 }],
	["context-memory-retrieval", "onContextMemoryRetrievalChange", 3, { includeInPrompt: false }],
] as const)("changes only the selected scope on %s and saves the next typed value", (id, callback, offset, edit) => {
	const save = vi.fn();
	const list = new SettingsSelectorComponent(
		{ initialItemId: id } as SettingsConfig,
		{ [callback]: save } as unknown as SettingsCallbacks,
	).getSettingsList();
	list.handleInput(enter);
	expect(save).not.toHaveBeenCalled();
	for (let row = 0; row < offset; row++) list.handleInput(down);
	list.handleInput(enter);
	list.handleInput(cancel);
	expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(edit), "project");
});

it("switches the instruction destination without changing admission until the load row is edited", () => {
	const save = vi.fn();
	const list = new SettingsSelectorComponent(
		{ initialItemId: "project-context-files", projectContextFiles: "off" } as SettingsConfig,
		{ onProjectContextFilesChange: save } as unknown as SettingsCallbacks,
	).getSettingsList();
	for (const key of [enter, enter, enter]) list.handleInput(key);
	expect(save).not.toHaveBeenCalled();
	for (const key of [down, enter, cancel]) list.handleInput(key);
	expect(save).toHaveBeenCalledExactlyOnceWith("on-demand", "directoryProfile");
});

it("does not promote project settings when a standalone selector has no reader for another scope", () => {
	const save = vi.fn();
	const list = new SettingsSelectorComponent(
		{
			initialItemId: "autonomy",
			autonomyScope: "project",
			autonomy: { mode: "safe", maxStallTurns: 50 },
		} as SettingsConfig,
		{ onAutonomyChange: save } as unknown as SettingsCallbacks,
	).getSettingsList();
	for (const key of [enter, down, down, enter, cancel]) list.handleInput(key);
	expect(save).toHaveBeenCalledExactlyOnceWith({ goalAutoContinue: false }, "global");
});

it("keeps the learning model picker cancellable and saves the selected model only once", () => {
	const save = vi.fn();
	const list = new SettingsSelectorComponent(
		{
			initialItemId: "auto-learn",
			autoLearnModelOptions: [{ value: "fixture/low", label: "low" }],
		} as SettingsConfig,
		{ onAutoLearnChange: save } as unknown as SettingsCallbacks,
	).getSettingsList();
	for (const key of [down, down, enter, down, cancel]) list.handleInput(key);
	expect(save).not.toHaveBeenCalled();
	for (const key of [enter, down, enter, cancel]) list.handleInput(key);
	expect(save).toHaveBeenCalledExactlyOnceWith({ model: "fixture/low" }, "global");
});

const initial: ModelRouterSettings = {
	enabled: true,
	selectionMode: "manual",
	poolPreference: "balanced",
	learningModel: "active",
	cheapThinking: "high",
	mediumThinking: "high",
	expensiveThinking: "high",
	executorThinking: "high",
};

function openRouter(overrides: Partial<SettingsConfig> = {}) {
	const save = vi.fn<SettingsCallbacks["onModelRouterChange"]>();
	const config: Partial<SettingsConfig> = {
		initialItemId: "model-router",
		modelRouterScope: "project",
		modelRouter: { ...initial },
		currentModelPattern: "fixture/current",
		autoLearnModelOptions: ["fixture/low", "fixture/full", "fixture/unknown"].map((value) => ({
			value,
			label: value,
		})),
		resolveModelThinkingLevels: (model) =>
			model === "fixture/unknown" ? undefined : model === "fixture/low" ? ["low"] : ["low", "high"],
		...overrides,
	};
	const callbacks: Partial<SettingsCallbacks> = { onModelRouterChange: save };
	const list = new SettingsSelectorComponent(
		config as SettingsConfig,
		callbacks as SettingsCallbacks,
	).getSettingsList();
	const press = (...keys: string[]) => {
		for (const key of keys) list.handleInput(key);
	};
	const moveDown = (rows: number) => {
		for (let i = 0; i < rows; i++) press(down);
	};
	const lines = () => list.render(168).map(stripVTControlCharacters);
	const row = (label: string) => lines().find((line) => line.includes(label));
	return { save, press, moveDown, lines, row };
}

it("keeps newer versions above the active favorite in peer choices and router searches", () => {
	const models = ["gpt-6.3-astra", "gpt-6.10-astra"].map((id) => ({
		provider: "fixture",
		id,
		catalogMinimumPlan: "GOAT",
	}));
	const registry = {
		refresh: vi.fn(),
		getAvailable: () => models,
		getProviderDisplayName: (provider: string) => provider,
		hasConfiguredAuth: () => true,
		isUsingSubscription: () => true,
		getProviderAuthStatus: () => ({
			configured: true,
			source: "stored",
			oauth: { status: "valid", permanent: true },
		}),
	} as unknown as Parameters<typeof modelPickerOptions>[0];
	const older = "fixture/gpt-6.3-astra";
	const newer = "fixture/gpt-6.10-astra";
	const peer = modelPickerOptions(registry, undefined, { enabled: true, model: older });
	expect(peer.items.map((item) => item.value)).toEqual([newer, older]);
	const { items } = modelPickerOptions(registry, registry.getAvailable()[0]);
	expect(items.map((item) => item.value)).toEqual([newer, older]);
	for (const item of [...items, ...peer.items]) {
		expect(item.description).toContain("GOAT");
		expect(item.description).toContain("no expiry");
	}
	const lane = { succeeded: 1, total: 1 };
	const host = {
		modelRegistry: registry,
		settingsManager: { getModelFavorites: () => [{ provider: "fixture", modelId: "gpt-6.3-astra" }] },
		session: {
			getRouterCandidatePool: () => ({ customized: true, source: "models_selector", models }),
			getStoredFitnessReports: () => [
				{ model: newer, at: new Date().toISOString(), report: { research: lane, worker: lane, toolCall: lane } },
			],
			getToolProbeRecord: () => undefined,
		},
	} as unknown as Parameters<typeof buildModelRouterPoolView>[0];
	const modelRouterPool = buildModelRouterPoolView(host);
	expect(modelRouterPool.refs).toEqual([newer, older]);
	expect(modelRouterPool.calibration[0]).toContain(newer);
	expect(routerCalibration(host).executionRows.map((row) => row.ref)).toEqual([older, newer]);
	const pending = routerCalibration(host, true);
	expect(pending.rows.map((row) => row.ref)).toEqual([older]);
	expect(pending.executionRows).toEqual(pending.rows);
	expect(models[0]?.id).toBe("gpt-6.3-astra");
	const { save, moveDown, press, row } = openRouter({ autoLearnModelOptions: items, modelRouterPool });
	moveDown(5);
	press(enter);
	expect(row(older)).toContain(screenText().modelPicker.favoriteMark);
	press(..."astra", enter);
	expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cheapModel: newer }), "project");
});

it("changes the router destination without writing or carrying project effort into global edits", () => {
	const { save, press } = openRouter();
	press(enter);
	expect(save).not.toHaveBeenCalled();
	press(down, enter, cancel);
	expect(save).toHaveBeenCalledOnce();
	const [settings, scope] = save.mock.calls[0]!;
	expect(scope).toBe("global");
	expect(settings.enabled).toBe(true);
	expect(settings.cheapThinking).toBeUndefined();
});

it("rejects invalid cost guard amounts and refreshes the default when explicitly enabled", () => {
	const save = vi.fn();
	const list = new SettingsSelectorComponent(
		{ initialItemId: "cost-guard", costGuard: { enabled: false, maxTurnUsd: 0, action: "warn" } } as SettingsConfig,
		{ onCostGuardChange: save } as unknown as SettingsCallbacks,
	).getSettingsList();
	for (const key of [down, down, enter, "x", enter]) list.handleInput(key);
	expect(save).not.toHaveBeenCalled();
	for (const key of [up, enter]) list.handleInput(key);
	expect(save).toHaveBeenCalledExactlyOnceWith({ enabled: true, maxTurnUsd: 0.5, action: "warn" }, "global");
	expect(
		list
			.render(176)
			.map(stripVTControlCharacters)
			.find((line) => line.includes(screenText().costGuard.maxTurnUsd.label)),
	).toContain("0.5");
});

const tiers = ["cheap", "medium", "expensive", "executor"] as const;
it.each(tiers)("keeps the %s model and thinking rows synchronized with the saved scope", (tier) => {
	const { save, press, moveDown, row } = openRouter();
	const words = screenText();
	const model = `${tier}Model` as const;
	const thinking = `${tier}Thinking` as const;
	moveDown(5 + tiers.indexOf(tier));
	press(enter, down, cancel);
	expect(save).not.toHaveBeenCalled();
	press(enter, down, enter);
	const selected = { ...initial, [model]: "fixture/low", [thinking]: undefined };
	expect(save).toHaveBeenCalledExactlyOnceWith(selected, "project");

	moveDown(5);
	expect(row(words.modelRouter[thinking].label)).toContain(words.values.inherit);
	press(enter, down, cancel);
	expect(save).toHaveBeenCalledOnce();
	press(enter, down, enter);
	expect(save).toHaveBeenLastCalledWith({ ...selected, [thinking]: "low" }, "project");
	expect(row(words.modelRouter[model].label)).toContain(words.summaries.routerTier("fixture/low", "low"));
	press(enter, up, enter);
	expect(save).toHaveBeenLastCalledWith(selected, "project");
	expect(row(words.modelRouter[model].label)).toContain(
		words.summaries.routerTier("fixture/low", words.values.inherit),
	);
	expect(save).toHaveBeenCalledTimes(3);
});

it("retains compatible and unknown effort settings and uses the latest selection on reopen", () => {
	const { save, moveDown, press } = openRouter();
	moveDown(5);
	press(enter, down, down, enter);
	expect(save).toHaveBeenCalledExactlyOnceWith({ ...initial, cheapModel: "fixture/full" }, "project");
	press(enter, down, enter);
	expect(save).toHaveBeenLastCalledWith({ ...initial, cheapModel: "fixture/unknown" }, "project");
	press(enter, up, up, up, enter);
	expect(save).toHaveBeenLastCalledWith({ ...initial, cheapModel: undefined }, "project");
	expect(save.mock.calls[0][0].cheapModel).toBe("fixture/full");
});

it("updates automatic defaults in the open menu and keeps the executor explicitly unset", () => {
	const { save, moveDown, press, row, lines } = openRouter();
	const words = screenText();
	const unset = words.summaries.routerTier(words.values.notSet, "high");
	expect(row(words.modelRouter.cheapModel.label)).toContain(unset);
	moveDown(2);
	press(enter);
	for (const tier of ["cheapModel", "mediumModel", "expensiveModel"] as const) {
		expect(row(words.modelRouter[tier].label)).toContain(words.summaries.routerTier(words.values.auto, "high"));
	}
	expect(row(words.modelRouter.executorModel.label)).toContain(unset);
	moveDown(3);
	press(enter);
	expect(lines().join("\n")).toContain(words.values.autoTier);
	press(cancel);
	moveDown(3);
	press(enter);
	expect(lines().join("\n")).toContain(words.values.unset);
	press(cancel);
	expect(save).toHaveBeenCalledExactlyOnceWith({ ...initial, selectionMode: "auto" }, "project");
});

function selectorHost(settingsManager: SettingsManager, ...keys: string[]): Partial<SettingsSelectorHost> {
	return {
		settingsManager,
		session: {
			getRouterCandidatePool: () => ({ customized: false, source: "favorites", models: [] }),
			getStoredFitnessReports: () => [],
			getAvailableThinkingLevels: () => ["off"],
		} as unknown as SettingsSelectorHost["session"],
		modelRegistry: {
			refresh: vi.fn(),
			getAvailable: () => [],
			getAll: () => [],
			authStorage: { hasAuth: () => false },
		} as unknown as SettingsSelectorHost["modelRegistry"],
		getAutoLearnModelOptions: () => [],
		showSelector: (create) => {
			const { focus } = create(vi.fn());
			for (const key of keys) focus.handleInput?.(key);
		},
		showStatus: vi.fn(),
		updateAutoLearnFooter: vi.fn(),
	};
}

it("validates inherited sources and learning models after a project edit without copying them", () => {
	const settingsManager = SettingsManager.inMemory({
		selfModification: { enabled: false, sourcePaths: ["global-checkout"] },
		autoLearn: { model: "fixture/global" },
	});
	settingsManager.setSelfModificationSettings({ sourcePath: "project" }, "project");
	settingsManager.setAutoLearnSettings({ enabled: false }, "project");
	const validateSelfModificationSource = vi.fn();
	const validateAutoLearnModelValue = vi.fn();
	showSettingsSelector(
		{
			...selectorHost(settingsManager, down, down, enter, "\x05", "x", enter),
			validateSelfModificationSource,
		} as SettingsSelectorHost,
		"self-modification",
	);
	expect(validateSelfModificationSource).toHaveBeenCalledExactlyOnceWith({
		enabled: false,
		sourcePaths: ["global-checkout"],
		sourcePath: "projectx",
	});
	expect(settingsManager.getProjectSettings().selfModification).toEqual({ sourcePath: "projectx" });
	showSettingsSelector(
		{
			...selectorHost(settingsManager, down, down, down, enter),
			validateAutoLearnModelValue,
		} as SettingsSelectorHost,
		"auto-learn",
	);
	expect(validateAutoLearnModelValue).toHaveBeenCalledExactlyOnceWith("fixture/global");
	expect(settingsManager.getProjectSettings().autoLearn).toEqual({ enabled: false, leaseMinutes: 180 });
});

it("saves routing before warning about unresolved medium and executor models", () => {
	const events: string[] = [];
	const settingsManager = SettingsManager.inMemory({
		modelRouter: { mediumModel: "fixture/medium", executorModel: "fixture/executor" },
	});
	vi.spyOn(settingsManager, "setModelRouterSettings").mockImplementation(() => {
		events.push("save");
	});
	const host: Partial<SettingsSelectorHost> = {
		...selectorHost(settingsManager, down, enter),
		validateAutoLearnModelValue: (value, setting) => {
			events.push(`${setting}/${value}`);
			return unverifiedModelWarning(value, [], setting);
		},
		showWarning: (message) => events.push(message),
		updateAutoLearnFooter: () => events.push("footer"),
		showStatus: () => events.push("status"),
	};
	showSettingsSelector(host as SettingsSelectorHost, "model-router");
	expect(events).toEqual([
		"save",
		"modelRouter/undefined",
		"modelRouter/fixture/medium",
		expect.stringContaining("fixture/medium"),
		"modelRouter/undefined",
		"modelRouter/active",
		"modelRouter/fixture/executor",
		expect.stringContaining("fixture/executor"),
		"footer",
		"status",
	]);
});
