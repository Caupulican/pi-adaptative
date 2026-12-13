import { stripVTControlCharacters } from "node:util";
import type { Api, Model } from "@caupulican/pi-ai";
import { CURSOR_MARKER, getKeybindings, SettingsList, setKeybindings, type TUI } from "@caupulican/pi-tui";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { interfaceText } from "../src/core/language/interface-text.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { AskQuestionDialog } from "../src/core/tools/ask-question.ts";
import { ExtensionSelectorComponent } from "../src/modes/interactive/components/extension-selector.ts";
import { ModelSelectorComponent } from "../src/modes/interactive/components/model-selector.ts";
import { ProfileResourceEditorComponent } from "../src/modes/interactive/components/profile-resource-editor.ts";
import { ScopedModelsSelectorComponent } from "../src/modes/interactive/components/scoped-models-selector.ts";
import { ModelSelectionSubmenu } from "../src/modes/interactive/components/settings-submenu-primitives.ts";
import { TreeSelectorComponent } from "../src/modes/interactive/components/tree-selector.ts";
import { TrustSelectorComponent } from "../src/modes/interactive/components/trust-selector.ts";
import { UserMessageSelectorComponent } from "../src/modes/interactive/components/user-message-selector.ts";
import {
	WorkerDelegationSettingsSubmenu,
	type WorkerDelegationSubmenuOptions,
} from "../src/modes/interactive/components/worker-delegation-settings-submenu.ts";
import {
	confirmResourceChange,
	type InteractiveSelectionHost,
} from "../src/modes/interactive/interactive-selection-prompts.ts";
import {
	ProfileMenuController,
	type ProfileMenuControllerUi,
} from "../src/modes/interactive/profile-menu-controller.ts";
import { type SessionFlowHost, showModelsSelector } from "../src/modes/interactive/session-flow-commands.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";
import { theme } from "../src/presentation/theme-model.ts";

beforeAll(() => {
	initTheme("dark");
});

it("centers the answer cursor inside both the editor and the bounded question body", () => {
	let rows = 40;
	const dialog = new AskQuestionDialog({
		questions: [
			{
				id: "where",
				header: "Where",
				question: "Which side?",
				options: [
					{ label: "Left", description: "West" },
					{ label: "Right", description: "East" },
				],
			},
		],
		keybindings: new KeybindingsManager({ "tui.select.down": "d", "tui.select.confirm": "c" }),
		requestRender: vi.fn(),
		finish: vi.fn(),
		theme,
		maxRows: () => rows,
		createAnswerEditor: () => ({
			focused: false,
			handleInput() {},
			invalidate() {},
			getText: () => "",
			setText() {},
			insertTextAtCursor() {},
			render: () => Array.from({ length: 12 }, (_, i) => `row-${i}${i === 7 ? CURSOR_MARKER : ""}`),
		}),
	});
	for (const key of "ddc") dialog.handleInput(key);
	const words = interfaceText().dialogs.askQuestion;
	const full = stripVTControlCharacters(dialog.render(180).join("\n"));
	expect(full).toContain(words.earlierLines(3));
	expect(full).toContain(words.laterLines(1));
	rows = 12;
	dialog.invalidate();
	const bounded = dialog.render(180);
	expect(bounded).toHaveLength(rows);
	expect(bounded[6]).toContain(`row-7${CURSOR_MARKER}`);
	expect(bounded[2]).toContain(words.moreAbove(12));
	expect(bounded[9]).toContain(words.moreBelow(2));
});

it("declines a resource change by default and ignores a superseded selector", async () => {
	const showSelector = vi.fn<InteractiveSelectionHost["showSelector"]>();
	const prompt = {
		title: "Restore?",
		description: "Replace profiles",
		acceptDescription: "Restore",
		rejectDescription: "Cancel",
	};
	const done = vi.fn();
	const first = confirmResourceChange({ showSelector }, prompt);
	showSelector.mock.calls[0]![0](done).focus.handleInput?.("\r");
	await expect(first).resolves.toBe(false);
	const next = confirmResourceChange({ showSelector }, prompt);
	const stale = showSelector.mock.calls[1]![0](done);
	stale.onSuperseded?.();
	stale.focus.handleInput?.("\x1b[A");
	stale.focus.handleInput?.("\r");
	await expect(next).resolves.toBe(false);
	expect(done).toHaveBeenCalledOnce();
});

function pickerModel(id: string, provider = "ollama"): Model<Api> {
	return { provider, id, name: id } as Model<Api>;
}

function useModelKeys(bindings = new KeybindingsManager()): void {
	const previous = getKeybindings();
	setKeybindings(bindings);
	onTestFinished(() => setKeybindings(previous));
}

function modelPicker(models: Model<Api>[], favorites: Model<Api>[] = []) {
	useModelKeys();
	const select = vi.fn();
	const rendered = Promise.withResolvers<void>();
	const picker = new ModelSelectorComponent(
		{ requestRender: rendered.resolve } as unknown as TUI,
		models[0],
		SettingsManager.inMemory({ modelFavorites: favorites.map(({ provider, id }) => ({ provider, modelId: id })) }),
		{
			refresh: vi.fn(),
			getError: () => undefined,
			getAvailable: () => models,
			find: () => undefined,
			isUsingSubscription: () => false,
			isUsingOAuth: () => false,
			getProviderAuthStatus: () => ({ configured: true }),
			getProviderDisplayName: (provider) => provider,
		},
		[],
		select,
		vi.fn(),
	);
	return { picker, models, select, rendered: rendered.promise };
}

it("uses the live search when the model catalog finishes loading", async () => {
	const { picker, models, select, rendered } = modelPicker([pickerModel("axe"), pickerModel("azure")]);
	picker.focused = true;
	expect(picker.getSearchInput().focused).toBe(true);
	picker.handleInput("z");
	await rendered;
	picker.handleInput("\r");
	expect(select).toHaveBeenCalledExactlyOnceWith(models[1]);
});

it("keeps the selected scope and latest matching favorite when loading finishes", async () => {
	const models = ["gpt-5.6", "gpt-6.10", "gpt-6.3"].map((id) => pickerModel(id));
	const { picker, select, rendered } = modelPicker(models, [models[0]!, models[2]!]);
	picker.handleInput("\t");
	for (const key of "gpt") picker.handleInput(key);
	await rendered;
	picker.handleInput("\r");
	expect(select).toHaveBeenCalledExactlyOnceWith(models[2]);
});

it("keeps newer releases above the active favorite through search and pin changes", async () => {
	const models = ["gpt-5.6-sol", "gpt-6.3-astra", "gpt-6.10-sol", "gpt-6.3.1-astra"].map((id) => pickerModel(id));
	const { picker, select, rendered } = modelPicker(models, models.slice(0, 3));
	await rendered;
	const rows = () => stripVTControlCharacters(picker.render(160).join("\n")).match(/gpt-[\d.]+-\w+/g);
	const favorites = ["gpt-6.10-sol", "gpt-6.3-astra", "gpt-5.6-sol"];
	// The detail line repeats the focused model below the list.
	expect(rows()?.slice(0, 4)).toEqual(["gpt-6.10-sol", "gpt-6.3.1-astra", "gpt-6.3-astra", "gpt-5.6-sol"]);
	picker.handleInput("\t");
	expect(rows()?.slice(0, 3)).toEqual(favorites);
	picker.handleInput("\r");
	expect(select).toHaveBeenCalledExactlyOnceWith(models[0]);
	picker.handleInput("s");
	expect(rows()?.slice(0, 3)).toEqual(favorites);
	picker.handleInput("\x06");
	expect(rows()?.slice(0, 2)).toEqual(["gpt-6.3-astra", "gpt-5.6-sol"]);
});

it("shows the newest dated snapshot first among favorites and their search results", async () => {
	const models = ["gpt-4o-2024-08-06", "gpt-4o-2024-11-20"].map((id) => pickerModel(id));
	const { picker, rendered } = modelPicker(models, models);
	await rendered;
	picker.handleInput("\t");
	const rows = () =>
		stripVTControlCharacters(picker.render(160).join("\n"))
			.match(/gpt-4o-[\d-]+/g)
			?.slice(0, 2);
	const expected = [models[1]!.id, models[0]!.id];
	expect(rows()).toEqual(expected);
	for (const key of "gpt-4o") picker.handleInput(key);
	expect(rows()).toEqual(expected);
});

it("merges matching releases across providers without losing the selected model's identity", async () => {
	const models = [
		pickerModel("claude-opus-4-8", "anthropic"),
		pickerModel("anthropic/claude-opus-5.5", "openrouter"),
		pickerModel("claude-opus-5", "anthropic"),
	];
	const { picker, select, rendered } = modelPicker(models, [models[0]!]);
	await rendered;
	for (const key of "opus") picker.handleInput(key);
	const rows = picker
		.render(160)
		.map(stripVTControlCharacters)
		.filter((row) => row.includes("claude-opus-") && row.includes("["));
	expect(rows).toHaveLength(3);
	expect(rows[0]).toContain("anthropic/claude-opus-5.5 [openrouter");
	expect(rows[1]).toContain("claude-opus-5 [anthropic");
	expect(rows[2]).toContain("claude-opus-4-8 ✓ [anthropic");
	picker.handleInput("\r");
	expect(select).toHaveBeenCalledExactlyOnceWith(models[1]);
});

it("searches across the saved subset and remaining catalog, then restores the custom order", () => {
	const allModels = ["gpt-5.6", "gpt-6.3-astra", "gpt-6.10-astra"].map((id) => pickerModel(id));
	const callbacks = { onChange: vi.fn(), onPersist: vi.fn(), onCancel: vi.fn() };
	const automatic = new ScopedModelsSelectorComponent({ allModels, enabledModelIds: null }, callbacks);
	for (const key of "astra") automatic.handleInput(key);
	automatic.handleInput("\r");
	expect(callbacks.onChange).toHaveBeenCalledExactlyOnceWith(["ollama/gpt-6.10-astra"]);
	const enabledModelIds = ["ollama/gpt-5.6", "ollama/gpt-6.3-astra"];
	const custom = new ScopedModelsSelectorComponent({ allModels, enabledModelIds }, callbacks);
	custom.handleInput("\x1b[B");
	for (const key of "astra") custom.handleInput(key);
	custom.handleInput("\r");
	expect(callbacks.onChange).toHaveBeenLastCalledWith([...enabledModelIds, "ollama/gpt-6.10-astra"]);
	custom.handleInput("\x03");
	custom.handleInput("\r");
	expect(callbacks.onChange).toHaveBeenLastCalledWith(["ollama/gpt-6.3-astra", "ollama/gpt-6.10-astra"]);
});

it.each(["keep", "clear", "switch"])(
	"commits only the current session's latest model subset after %s",
	async (action) => {
		const models = ["one", "two"].map((id) => ({ provider: "ollama", id, name: id }));
		const session = {
			getRouterCandidatePool: () => ({ customized: false }),
			setScopedModels: vi.fn(),
			setRouterPool: vi.fn(),
		};
		const replacement = { setScopedModels: vi.fn(), setRouterPool: vi.fn() };
		const host = {
			session: session as typeof session | typeof replacement,
			modelRegistry: { refresh: vi.fn(), getAvailable: () => models },
			settingsManager: { getEnabledModels: () => undefined },
			updateAvailableProviderCount: vi.fn(),
			ui: { requestRender: vi.fn() },
			showSelector: ((create) => {
				const { focus } = create(vi.fn());
				focus.handleInput?.("\r");
				if (action === "clear") focus.handleInput?.("\r");
				if (action === "switch") host.session = replacement;
			}) satisfies SessionFlowHost["showSelector"],
		};
		await showModelsSelector(host as unknown as SessionFlowHost);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(replacement.setScopedModels).not.toHaveBeenCalled();
		expect(replacement.setRouterPool).not.toHaveBeenCalled();
		expect(session.setScopedModels.mock.calls).toEqual(
			action === "switch" ? [] : [[action === "keep" ? [{ model: models[0], thinkingLevel: undefined }] : []]],
		);
		expect(session.setRouterPool.mock.calls).toEqual(
			action === "switch"
				? []
				: [[action === "keep" ? { source: "models_selector", models: [models[0]] } : undefined]],
		);
	},
);

it("applies bulk edits in registry order while keeping unavailable saved models", () => {
	useModelKeys();
	const allModels = [pickerModel("gpt-5.6"), pickerModel("gpt-6.10"), pickerModel("qwen3", "other")];
	const callbacks = { onChange: vi.fn(), onPersist: vi.fn(), onCancel: vi.fn() };
	const picker = new ScopedModelsSelectorComponent({ allModels, enabledModelIds: ["offline/saved"] }, callbacks);
	for (const key of "gpt") picker.handleInput(key);
	picker.handleInput("\x01");
	const saved = ["offline/saved", "ollama/gpt-5.6", "ollama/gpt-6.10"];
	expect(callbacks.onChange).toHaveBeenLastCalledWith(saved);
	picker.handleInput("\x10");
	expect(callbacks.onChange).toHaveBeenLastCalledWith(["offline/saved"]);
	picker.handleInput("\x10");
	picker.handleInput("\x13");
	expect(callbacks.onPersist).toHaveBeenCalledExactlyOnceWith(saved);
	picker.handleInput("\x18");
	expect(callbacks.onChange).toHaveBeenLastCalledWith(["offline/saved"]);
});

it("keeps the reordered model selected across a hidden neighbor and publishes copies", () => {
	useModelKeys(new KeybindingsManager({ "app.models.reorderDown": "x" }));
	const onChange = vi.fn();
	const onPersist = vi.fn();
	const picker = new ScopedModelsSelectorComponent(
		{ allModels: [], enabledModelIds: ["q1", "hidden", "q2"] },
		{ onChange, onPersist, onCancel: vi.fn() },
	);
	picker.handleInput("q");
	// The search lists q2 first. Move q1 past its hidden neighbor in the saved order.
	picker.handleInput("\x1b[B");
	picker.handleInput("x");
	expect(onChange).toHaveBeenCalledExactlyOnceWith(["hidden", "q1", "q2"]);
	onChange.mock.calls[0]![0].pop();
	picker.handleInput("\r");
	picker.handleInput("\x13");
	expect(onPersist).toHaveBeenCalledExactlyOnceWith(["hidden", "q2"]);
});

it("refreshes the profile header on a single toggle and clears search before canceling", () => {
	const onCancel = vi.fn();
	const editor = new ProfileResourceEditorComponent({
		profileName: "fixture",
		profileScope: "global",
		initialResources: {},
		kinds: [{ kind: "skills", label: "Skills", items: [{ id: "quick" }, { id: "second" }] }],
		onSave: vi.fn(),
		onCancel,
	});
	editor.handleInput("\r");
	const text = interfaceText().profilesScreen.editor;
	expect(stripVTControlCharacters(editor.render(160).join("\n"))).toContain(
		text.enabledCount(1, 2, text.framingBlock),
	);
	editor.handleInput("q");
	editor.handleInput("\x03");
	expect(editor.getSearchInput().getValue()).toBe("");
	expect(onCancel).not.toHaveBeenCalled();
	editor.handleInput("\x03");
	expect(onCancel).toHaveBeenCalledOnce();
});

it("closes the profile picker before applying and returns to settings only after completion", async () => {
	const settings = SettingsManager.inMemory();
	const showSelector = vi.fn<ProfileMenuControllerUi["showSelector"]>();
	const showSettingsSelector = vi.fn();
	const menu = new ProfileMenuController({
		getSettingsManager: () => settings,
		getSessionManager: vi.fn(),
		getSession: vi.fn(),
		getModelRegistry: vi.fn(),
		ui: {
			showSelector,
			showSettingsSelector,
			getAutoLearnModelOptions: () => [{ value: "fixture/gpt-6.3", label: "GPT 6.3" }],
		} as unknown as ProfileMenuControllerUi,
	});
	const actions = menu as unknown as {
		applyProfile(value: string): Promise<void>;
		selectProfileModel(profileModel?: string): Promise<string | null | undefined>;
	};
	const pending = Promise.withResolvers<void>();
	const apply = vi.spyOn(actions, "applyProfile").mockReturnValue(pending.promise);
	const done = vi.fn();
	await menu.handleResourcesHubAction("active-profile");
	showSelector.mock.calls[0]![0](done).focus.handleInput?.("\r");
	expect(apply).toHaveBeenCalledExactlyOnceWith("");
	expect(done.mock.invocationCallOrder[0]).toBeLessThan(apply.mock.invocationCallOrder[0]!);
	expect(showSettingsSelector).not.toHaveBeenCalled();
	pending.resolve();
	await pending.promise;
	expect(showSettingsSelector).toHaveBeenCalledOnce();

	const model = actions.selectProfileModel();
	showSelector.mock.calls[1]![0](done).onSuperseded?.();
	await expect(model).resolves.toBeUndefined();
	expect(done).toHaveBeenCalledOnce();

	const saved = actions.selectProfileModel("fixture/gpt-5.6");
	const { focus } = showSelector.mock.calls[2]![0](done);
	focus.handleInput?.("\x1b[A");
	focus.handleInput?.("\r");
	await expect(saved).resolves.toBe("fixture/gpt-6.3");
});

function workerSettings() {
	const onPatch = vi.fn();
	const defaultPin = { provider: "fixture", modelId: "offline", thinkingLevel: "low" } as const;
	const readState = vi.fn<WorkerDelegationSubmenuOptions["readState"]>((scope) => ({
		effective: {
			enabled: true,
			maxUsd: 1,
			maxWallClockMs: 2000,
			writeEnabled: false,
			account: "other",
			thinking: "inherit",
			routeProviders: [],
			defaultPin: scope === "project" ? { ...defaultPin, modelId: "project-model" } : defaultPin,
		},
		scopeLayer: undefined,
		globalHasRouteProviders: false,
		latestWorkhorseByProvider: {},
	}));
	const menu = new WorkerDelegationSettingsSubmenu({
		readState,
		providerOptions: [],
		modelOptions: [{ value: "fixture/available", label: "Available" }],
		resolveModelThinkingLevels: () => ["low", "medium"],
		onPatch,
		onCancel: vi.fn(),
	});
	const settings = menu.children.find((child) => child instanceof SettingsList);
	return { settings, menu, onPatch, defaultPin, readState };
}

it("refreshes all worker rows from one scope snapshot on entry, scope change and route close", () => {
	const { settings, menu, onPatch, readState } = workerSettings();
	const rows = () => stripVTControlCharacters(menu.render(120).join("\n"));
	expect(rows()).toContain("fixture/offline (low)");
	expect(settings?.openItem("worker-delegation-scope")).toBe(true);
	expect(rows()).toContain("fixture/project-model (low)");
	expect(settings?.openItem("worker-delegation-routing")).toBe(true);
	menu.handleInput("\x1b");
	expect(rows()).toContain("fixture/project-model (low)");
	expect(readState.mock.calls).toEqual([["global"], ["project"], ["project"], ["project"]]);
	expect(onPatch).not.toHaveBeenCalled();
});

it("keeps an unavailable worker pin selected ahead of manual entry", () => {
	const { settings, menu, onPatch, defaultPin } = workerSettings();
	expect(settings?.openItem("worker-delegation-default-pin")).toBe(true);
	menu.handleInput("\r");
	expect(onPatch).toHaveBeenCalledExactlyOnceWith({ defaultModelPin: defaultPin }, "global");
});

it("accepts fractional worker budgets but rejects fractional milliseconds without patching scope", () => {
	const { settings, menu, onPatch } = workerSettings();
	for (const field of ["max-usd", "max-wall-clock-ms"]) {
		expect(settings?.openItem(`worker-delegation-${field}`)).toBe(true);
		menu.handleInput(".");
		menu.handleInput("\r");
	}
	expect(onPatch).toHaveBeenCalledExactlyOnceWith({ maxUsd: 0.1 }, "global");
});

it("inserts a saved model by version and keeps matching actions behind numbered search results", () => {
	const select = vi.fn();
	const saved = "fixture/gpt-6.10-astra";
	const menu = new ModelSelectionSubmenu(
		[
			{ value: "active", label: "Astra" },
			{ value: "fixture/gpt-6.3-astra", label: "fixture/gpt-6.3-astra" },
		],
		saved,
		select,
		vi.fn(),
	);
	const rendered = stripVTControlCharacters(menu.render(160).join("\n"));
	expect(rendered).toMatch(/Astra[\s\S]+gpt-6\.10-astra[\s\S]+gpt-6\.3-astra/);
	for (const key of "astra") menu.handleInput(key);
	menu.handleInput("\r");
	expect(select).toHaveBeenCalledExactlyOnceWith(saved);
});

it("keeps manual input last and returns to the same choice on cancel", () => {
	const select = vi.fn();
	const cancel = vi.fn();
	const menu = new ModelSelectionSubmenu(
		[
			{ value: "", label: "Automatic" },
			{ value: "fixture/one", label: "One" },
			{ value: "fixture/one", label: "Duplicate" },
		],
		"fixture/one",
		select,
		cancel,
	);
	for (const key of ["\x1b[B", "\r", "\x1b", "\x1b[A", "\r"]) menu.handleInput(key);
	expect(select).toHaveBeenCalledExactlyOnceWith("fixture/one");
	expect(cancel).not.toHaveBeenCalled();
});

it("keeps a saved rejection selected and suppresses blank extension choices", () => {
	const select = vi.fn();
	new TrustSelectorComponent({
		cwd: "/project",
		savedDecision: false,
		projectTrusted: true,
		onSelect: select,
		onCancel: vi.fn(),
	}).handleInput("\n");
	const extension = new ExtensionSelectorComponent("Select", ["", "second"], select, vi.fn());
	for (const key of ["\n", "j", "j", "\n"]) extension.handleInput(key);
	expect(select.mock.calls).toEqual([[false], ["second"]]);
});

it("starts at the newest message and wraps with arrow keys only", () => {
	const select = vi.fn();
	const messages = Array.from({ length: 12 }, (_, index) => ({ id: String(index), text: String(index) }));
	const list = new UserMessageSelectorComponent(messages, select, vi.fn()).getMessageList();
	expect(list.render(80).join("\n")).toContain("(12/12)");
	for (const key of ["j", "\r", "\x1b[B", "\r", "\x1b[A", "\r"]) list.handleInput(key);
	expect(select.mock.calls).toEqual([["11"], ["0"], ["11"]]);
});

it("allows empty history selectors to render before cancellation", () => {
	vi.useFakeTimers();
	try {
		const cancel = vi.fn();
		new TreeSelectorComponent([], null, 24, vi.fn(), cancel);
		new UserMessageSelectorComponent([], vi.fn(), cancel);
		vi.advanceTimersByTime(99);
		expect(cancel).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(cancel).toHaveBeenCalledTimes(2);
	} finally {
		vi.useRealTimers();
	}
});
