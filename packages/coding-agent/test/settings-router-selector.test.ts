import { stripVTControlCharacters } from "node:util";
import { beforeAll, expect, it, vi } from "vitest";
import type { ModelRouterSettings } from "../src/core/settings/settings-schema.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import {
	type SettingsCallbacks,
	type SettingsConfig,
	SettingsSelectorComponent,
} from "../src/modes/interactive/components/settings-selector.ts";
import { screenText } from "../src/modes/interactive/components/settings-submenu-primitives.ts";
import { type SettingsSelectorHost, showSettingsSelector } from "../src/modes/interactive/settings-selector-flow.ts";
import { unverifiedModelWarning } from "../src/modes/interactive/unverified-model-warning.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

beforeAll(() => initTheme("dark"));

const enter = "\r";
const cancel = "\x1b";
const down = "\x1b[B";
const up = "\x1b[A";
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

function openRouter() {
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

it("saves routing before warning about unresolved medium and executor models", () => {
	const events: string[] = [];
	const settingsManager = SettingsManager.inMemory({
		modelRouter: { mediumModel: "fixture/medium", executorModel: "fixture/executor" },
	});
	vi.spyOn(settingsManager, "setModelRouterSettings").mockImplementation(() => {
		events.push("save");
	});
	const host: Partial<SettingsSelectorHost> = {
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
			focus.handleInput?.(down);
			focus.handleInput?.(enter);
		},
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
