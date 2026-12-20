import { stripVTControlCharacters } from "node:util";
import type { Api, Model } from "@caupulican/pi-ai";
import {
	Container,
	CURSOR_MARKER,
	getKeybindings,
	InputOnlyTerminal,
	libraryText,
	SettingsList,
	setKeybindings,
	setLibraryText,
	TUI,
} from "@caupulican/pi-tui";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { interfaceLanguage, interfaceText, setInterfaceLanguage } from "../src/core/language/interface-text.ts";
import { resolveRouterCandidatePool } from "../src/core/model-router/candidate-pool.ts";
import { resolveModelScopeWithDiagnostics } from "../src/core/models/model-resolver.ts";
import { SessionModelScope } from "../src/core/models/session-model-scope.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { AskQuestionDialog } from "../src/core/tools/ask-question.ts";
import { KeybindingsManager } from "../src/core/util/keybindings.ts";
import { BotTeamSelectorComponent } from "../src/modes/interactive/components/bot-team-selector.ts";
import { ExtensionSelectorComponent } from "../src/modes/interactive/components/extension-selector.ts";
import {
	closeInspectionOverlays,
	showFloatingSelector,
	showInspectionOverlay,
} from "../src/modes/interactive/components/inspection-overlay.ts";
import {
	ModelSelectorComponent,
	type ModelSelectorModelSource,
} from "../src/modes/interactive/components/model-selector.ts";
import { ProfileResourceEditorComponent } from "../src/modes/interactive/components/profile-resource-editor.ts";
import { ScopedModelsSelectorComponent } from "../src/modes/interactive/components/scoped-models-selector.ts";
import { ModelSelectionSubmenu } from "../src/modes/interactive/components/settings-submenu-primitives.ts";
import { ThinkingSelectorComponent } from "../src/modes/interactive/components/thinking-selector.ts";
import { TreeSelectorComponent } from "../src/modes/interactive/components/tree-selector.ts";
import { TrustSelectorComponent } from "../src/modes/interactive/components/trust-selector.ts";
import { UsageActionSelectorComponent } from "../src/modes/interactive/components/usage-action-selector.ts";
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
import {
	handleModelCommand,
	type SessionFlowHost,
	showModelsSelector,
} from "../src/modes/interactive/session-flow-commands.ts";
import { SlashCommandController } from "../src/modes/interactive/slash-command-controller.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";
import { getSettingsListTheme, theme } from "../src/presentation/theme-model.ts";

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

it.each(["en", "pt-BR"] as const)(
	"keeps chat selection independent of %s row labels and unread counts",
	async (language) => {
		useModelKeys();
		const previous = interfaceLanguage();
		onTestFinished(async () => {
			await setInterfaceLanguage(previous);
		});
		await setInterfaceLanguage(language);
		const onSelectTarget = vi.fn();
		const picker = new BotTeamSelectorComponent({
			activeTarget: { kind: "team", teamId: "dev" },
			rootModelLabel: "fixture",
			rootStatusLabel: "ready",
			onCancel: vi.fn(),
			onSelectTarget,
			teams: [
				{
					teamId: "dev",
					name: "Builders",
					memberAgentIds: ["a", "b"],
					unreadCount: 2,
					description: "Day shift",
					createdAt: "",
					updatedAt: "",
				},
			],
			bots: [
				{
					agentId: "a",
					displayName: "A",
					provider: "fixture",
					modelId: "m",
					modelRef: "fixture/m",
					state: "running",
					teamIds: ["dev"],
					persistent: true,
					controllable: true,
					updatedAt: "",
					unreadCount: 1,
				},
			],
		});
		const rows = picker.getSelectList();
		expect(rows.getSelectedItem()).toMatchObject({
			value: "team:dev",
			label: language === "en" ? "✓ Team: Builders" : "✓ Equipe: Builders",
			description: language === "en" ? "[a, b] · 2 unread · Day shift" : "[a, b] · 2 não lidas · Day shift",
		});
		picker.handleInput("\r");
		expect(onSelectTarget).toHaveBeenCalledExactlyOnceWith({ kind: "team", teamId: "dev" });
		rows.setSelectedIndex(2);
		expect(rows.getSelectedItem()?.label).toBe("● Bot: a");
		picker.handleInput("\r");
		expect(onSelectTarget).toHaveBeenLastCalledWith({ kind: "bot", agentId: "a" });
	},
);

function pickerModel(id: string, provider = "ollama"): Model<Api> {
	return { provider, id, name: id } as Model<Api>;
}

function useModelKeys(bindings = new KeybindingsManager()): void {
	const previous = getKeybindings();
	setKeybindings(bindings);
	onTestFinished(() => setKeybindings(previous));
}

function pickerRegistry(models: Model<Api>[]): ModelSelectorModelSource {
	return {
		refreshForDiscovery: vi.fn(),
		getError: () => undefined,
		getAvailable: () => models,
		find: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
		isUsingSubscription: () => false,
		isUsingOAuth: () => false,
		getProviderAuthStatus: () => ({ configured: true }),
		getProviderDisplayName: (provider) => provider,
	};
}

function modelPicker(models: Model<Api>[], favorites: Model<Api>[] = [], scoped: Model<Api>[] = []) {
	useModelKeys();
	const select = vi.fn();
	const rendered = Promise.withResolvers<void>();
	const picker = new ModelSelectorComponent(
		{ requestRender: rendered.resolve } as unknown as TUI,
		models[0],
		SettingsManager.inMemory({ modelFavorites: favorites.map(({ provider, id }) => ({ provider, modelId: id })) }),
		pickerRegistry(models),
		scoped.map((model) => ({ model })),
		select,
		vi.fn(),
	);
	return { picker, models, select, rendered: rendered.promise };
}

it("does not reinsert a retired Command Code ID into the scoped picker after discovery", async () => {
	const old = pickerModel("example/flash", "command-code");
	const other = pickerModel("example/flash-fast", "command-code");
	const { picker, select, rendered } = modelPicker([other], [], [old]);
	await rendered;
	picker.handleInput("\r");
	expect(select).not.toHaveBeenCalled();
});

it("selects the refreshed price, not the scoped model snapshot", async () => {
	const old = pickerModel("example/flash", "command-code");
	const current = { ...old, cost: { input: 3, output: 5, cacheRead: 1, cacheWrite: 0 } };
	const { picker, select, rendered } = modelPicker([current], [], [old]);
	await rendered;
	picker.handleInput("\r");
	expect(select).toHaveBeenCalledExactlyOnceWith(current);
});

it("keeps the open picker focused on the latest catalog and drops late results after disposal", async () => {
	useModelKeys();
	const original = pickerModel("example/flash", "command-code");
	const retired = pickerModel("example/withdrawn", "command-code");
	const current = { ...original, cost: { input: 7, output: 5, cacheRead: 1, cacheWrite: 0 } };
	const models = [original, retired];
	const registry = pickerRegistry(models);
	const unsubscribe = vi.fn();
	let publish!: () => void;
	registry.subscribeRefresh = (listener) => {
		publish = listener;
		return unsubscribe;
	};
	const stale = Promise.withResolvers<Model<Api>[]>();
	const closing = Promise.withResolvers<Model<Api>[]>();
	const available = vi.spyOn(registry, "getAvailable");
	const select = vi.fn();
	let render = Promise.withResolvers<void>();
	const requestRender = vi.fn(() => render.resolve());
	const picker = new ModelSelectorComponent(
		{ requestRender } as unknown as TUI,
		original,
		SettingsManager.inMemory(),
		registry,
		[],
		select,
		vi.fn(),
	);
	await render.promise;
	picker.focused = true;
	for (const key of "example") picker.handleInput(key);
	render = Promise.withResolvers<void>();
	available.mockReturnValueOnce(stale.promise);
	publish();
	models.splice(0, models.length, current);
	publish();
	await render.promise;
	stale.resolve([retired]);
	await stale.promise;
	expect(picker.getSearchInput().focused).toBe(true);
	expect(picker.getSearchInput().getValue()).toBe("example");
	expect(stripVTControlCharacters(picker.render(180).join("\n"))).not.toContain("withdrawn");
	picker.handleInput("\r");
	expect(select).toHaveBeenCalledExactlyOnceWith(current);
	expect(registry.refreshForDiscovery).toHaveBeenCalledTimes(1);
	available.mockReturnValueOnce(closing.promise);
	publish();
	picker.dispose();
	picker.dispose();
	requestRender.mockClear();
	closing.resolve([retired]);
	await closing.promise;
	publish();
	await Promise.resolve();
	expect(unsubscribe).toHaveBeenCalledTimes(1);
	expect(available).toHaveBeenCalledTimes(4);
	expect(requestRender).not.toHaveBeenCalled();
});

it("reports a withdrawn route without offering an alias or switching the session", async () => {
	const id = "z-ai/glm-4.5v";
	const sibling = { ...pickerModel("z-ai/glm-4.6v", "openrouter"), catalogAliases: [id] };
	const host = {
		session: { setModel: vi.fn() },
		getModelCandidates: async () => [sibling],
		showSelector: vi.fn(),
		showError: vi.fn(),
	};
	await handleModelCommand(host as unknown as SessionFlowHost, `openrouter/${id}`);
	expect(host.showError).toHaveBeenCalledWith(expect.stringContaining(`openrouter/${id}`));
	expect(host.showSelector).not.toHaveBeenCalled();
	expect(host.session.setModel).not.toHaveBeenCalled();
});

it.each(["new", "updated", "retired", "restricted", "switched"])(
	"resolves direct Command Code choices against the current session and catalog: %s",
	async (state) => {
		const previous = pickerModel("example/flash", "command-code");
		const current = { ...previous, name: "New metadata" };
		const setModel = vi.fn();
		const modelScope = new SessionModelScope({
			scopedModels: state === "new" ? undefined : state === "restricted" ? [] : [{ model: previous }],
		});
		const session = { setModel, modelScope, scopedModels: modelScope.cycling ?? [] };
		const available = state === "new" ? [] : [previous];
		const host = {
			session,
			getModelCandidates: async () => [previous],
			modelRegistry: {
				refreshForDiscovery: async () => {
					if (state === "switched") host.session = { ...session };
					available.splice(0, available.length, ...(state === "retired" ? [] : [current]));
				},
				getAvailable: () => available,
			},
			extensionRunner: { emit: vi.fn() },
			showSelector: vi.fn(),
			showError: vi.fn(),
			footer: { invalidate: vi.fn() },
			updateEditorBorderColor: vi.fn(),
			showStatus: vi.fn(),
			maybeWarnAboutAnthropicSubscriptionAuth: vi.fn(),
			checkDaxnutsEasterEgg: vi.fn(),
		};
		await handleModelCommand(
			host as unknown as SessionFlowHost,
			state === "updated" ? previous.id : "command-code/example/flash",
		);
		expect(host.showError).not.toHaveBeenCalled();
		if (state === "new" || state === "updated")
			expect(setModel).toHaveBeenCalledExactlyOnceWith(current, { isCurrent: expect.any(Function) });
		else expect(setModel).not.toHaveBeenCalled();
		expect(host.showSelector).toHaveBeenCalledTimes(state === "retired" || state === "restricted" ? 1 : 0);
	},
);

it.each(["match", "miss", "failure", "overlay", "scope"])(
	"discards superseded model discovery in the same session (%s)",
	async (result) => {
		const first = pickerModel("example/flash", "command-code");
		const second = pickerModel("second");
		const pending = Promise.withResolvers<void>();
		let generation = 0;
		const setModel = vi.fn();
		const host = {
			session: { modelScope: new SessionModelScope({}), scopedModels: [], setModel },
			getModelCandidates: async () => [second],
			modelRegistry: {
				refreshForDiscovery: () => pending.promise,
				getAvailable: () => (result === "miss" ? [] : [first]),
			},
			captureSelectionContext: () => {
				const atStart = generation;
				return () => atStart === generation;
			},
			showSelector: vi.fn(),
			showError: vi.fn(),
			showStatus: vi.fn(),
			extensionRunner: { emit: vi.fn() },
			footer: { invalidate: vi.fn() },
			updateEditorBorderColor: vi.fn(),
			maybeWarnAboutAnthropicSubscriptionAuth: vi.fn(),
			checkDaxnutsEasterEgg: vi.fn(),
		};
		const flow = host as unknown as SessionFlowHost;
		const earlier =
			result === "scope" ? showModelsSelector(flow) : handleModelCommand(flow, "command-code/example/flash");
		if (result === "overlay") generation++;
		else await handleModelCommand(flow, "ollama/second");
		if (result === "failure") pending.reject(new Error("obsolete reply"));
		else pending.resolve();
		await earlier;
		expect(host.showSelector).not.toHaveBeenCalled();
		expect(host.showError).not.toHaveBeenCalled();
		if (result === "overlay") expect(setModel).not.toHaveBeenCalled();
		else expect(setModel).toHaveBeenCalledExactlyOnceWith(second, { isCurrent: expect.any(Function) });
	},
);

it("reports a superseded scope lookup to Router Setup before a selector has mounted", async () => {
	const pending = Promise.withResolvers<void>();
	let active = true;
	const showSelector = vi.fn();
	const commands = new SlashCommandController({
		showSelector,
		sessionFlowHost: () => ({
			session: editorSession(new SessionModelScope({})),
			captureSelectionContext: () => () => active,
			modelRegistry: { refreshForDiscovery: () => pending.promise },
		}),
	} as unknown as ConstructorParameters<typeof SlashCommandController>[0]);
	const result = commands.showModelsSelector();
	active = false;
	pending.resolve();
	await expect(result).resolves.toBe("superseded");
	expect(showSelector).not.toHaveBeenCalled();
});

it("only commits the last choice from a mounted model picker", async () => {
	useModelKeys();
	const model = pickerModel("one");
	const rendered = Promise.withResolvers<void>();
	const first = Promise.withResolvers<void>();
	const last = Promise.withResolvers<void>();
	const setModel = vi
		.fn<(_model: Model<Api>, options: { isCurrent(): boolean }) => Promise<void>>()
		.mockReturnValueOnce(first.promise)
		.mockReturnValueOnce(last.promise);
	const done = vi.fn();
	let mounted!: ReturnType<Parameters<SessionFlowHost["showSelector"]>[0]>;
	const host = {
		session: { model, scopedModels: [], setModel },
		modelRegistry: pickerRegistry([model]),
		settingsManager: SettingsManager.inMemory(),
		ui: { requestRender: rendered.resolve },
		extensionRunner: { emit: vi.fn() },
		showSelector: ((create) => {
			mounted = create(done);
		}) satisfies SessionFlowHost["showSelector"],
		showStatus: vi.fn(),
		showError: vi.fn(),
		footer: { invalidate: vi.fn() },
		updateEditorBorderColor: vi.fn(),
		maybeWarnAboutAnthropicSubscriptionAuth: vi.fn(),
		checkDaxnutsEasterEgg: vi.fn(),
	};
	await handleModelCommand(host as unknown as SessionFlowHost);
	await rendered.promise;
	mounted.focus.handleInput?.("\r");
	mounted.focus.handleInput?.("\x13");
	expect(setModel.mock.calls.map(([, { isCurrent }]) => isCurrent())).toEqual([false, true]);
	last.resolve();
	await last.promise;
	first.reject(new Error("superseded"));
	await Promise.resolve();
	expect(done).toHaveBeenCalledOnce();
	expect(host.showError).not.toHaveBeenCalled();
	expect(host.showStatus).toHaveBeenCalledExactlyOnceWith(interfaceText().sessions.model.defaultChosen(model.id));
});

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

it("labels hidden choices in both pickers and leaves them out of bulk scope additions", async () => {
	const visible = pickerModel("regular", "command-code");
	const manual = { ...pickerModel("extra", "command-code"), catalogHidden: true as const, costDefaulted: true };
	const allModels = [visible, manual];
	const { picker, rendered, select } = modelPicker(allModels);
	await rendered;
	for (const key of "unpriced") picker.handleInput(key);
	expect(stripVTControlCharacters(picker.render(180).join("\n"))).toMatch(/extra.*hidden.*unpriced/);
	picker.handleInput("\r");
	expect(select).toHaveBeenCalledExactlyOnceWith(manual);
	const callbacks = { onChange: vi.fn(), onPersist: vi.fn(), onCancel: vi.fn() };
	const editor = new ScopedModelsSelectorComponent({ allModels, enabledModelIds: ["offline/saved"] }, callbacks);
	editor.handleInput("\x01");
	expect(callbacks.onChange).toHaveBeenLastCalledWith(["offline/saved", "command-code/regular"]);
	for (const key of "extra") editor.handleInput(key);
	expect(stripVTControlCharacters(editor.render(180).join("\n"))).toMatch(/extra.*hidden.*unpriced/);
	editor.handleInput("\r");
	expect(callbacks.onChange).toHaveBeenLastCalledWith(["offline/saved", "command-code/regular", "command-code/extra"]);
});

it("keeps newest-first rows after clearing search while preserving the saved cycle order", () => {
	const allModels = ["gpt-5.6", "gpt-6.3-astra", "gpt-6.10-astra"].map((id) => pickerModel(id));
	const callbacks = { onChange: vi.fn(), onPersist: vi.fn(), onCancel: vi.fn() };
	const automatic = new ScopedModelsSelectorComponent({ allModels, enabledModelIds: null }, callbacks);
	for (const key of "astra") automatic.handleInput(key);
	automatic.handleInput("\r");
	expect(callbacks.onChange).toHaveBeenCalledExactlyOnceWith(["ollama/gpt-6.10-astra"]);
	const enabledModelIds = ["ollama/gpt-5.6", "ollama/gpt-6.3-astra"];
	const custom = new ScopedModelsSelectorComponent({ allModels, enabledModelIds }, callbacks);
	const rows = () =>
		custom
			.render(180)
			.map(stripVTControlCharacters)
			.filter((row) => row.includes("[ollama]"));
	expect(rows()).toEqual([
		expect.stringContaining("gpt-6.10-astra [ollama]"),
		expect.stringContaining("gpt-6.3-astra [ollama] · cycle #2"),
		expect.stringContaining("gpt-5.6 [ollama] · cycle #1"),
	]);
	custom.handleInput("\x1b[B");
	for (const key of "astra") custom.handleInput(key);
	custom.handleInput("\r");
	expect(callbacks.onChange).toHaveBeenLastCalledWith([...enabledModelIds, "ollama/gpt-6.10-astra"]);
	custom.handleInput("\x03");
	// Clearing the query retains the catalog order, independently of the enabled models' cycle positions.
	expect(rows()).toEqual([
		expect.stringContaining("gpt-6.10-astra [ollama] · cycle #3"),
		expect.stringContaining("gpt-6.3-astra [ollama] · cycle #2"),
		expect.stringContaining("gpt-5.6 [ollama] · cycle #1"),
	]);
	custom.handleInput("\r");
	expect(callbacks.onChange).toHaveBeenLastCalledWith(enabledModelIds);
});

it("orders unavailable saved models with the catalog and retains their cycle positions until removed", () => {
	const callbacks = { onChange: vi.fn(), onPersist: vi.fn(), onCancel: vi.fn() };
	const picker = new ScopedModelsSelectorComponent(
		{
			allModels: [pickerModel("gpt-5.6"), pickerModel("gpt-6.3")],
			enabledModelIds: ["ollama/gpt-5.6", "offline/gpt-7"],
		},
		callbacks,
	);
	const rows = () =>
		picker
			.render(180)
			.map(stripVTControlCharacters)
			.filter((row) => /(?:\[ollama\]|\[unavailable\])/.test(row));
	expect(rows()).toEqual([
		expect.stringContaining("offline/gpt-7 [unavailable] · cycle #2"),
		expect.stringContaining("gpt-6.3 [ollama]"),
		expect.stringContaining("gpt-5.6 [ollama] · cycle #1"),
	]);
	picker.handleInput("\r");
	expect(callbacks.onChange).toHaveBeenCalledExactlyOnceWith(["ollama/gpt-5.6"]);
	expect(rows()).toHaveLength(2);
});

function editorSession(scope: SessionModelScope) {
	return {
		modelScope: {
			get selection() {
				return scope.selection;
			},
			apply: vi.fn(scope.apply.bind(scope)),
		},
	};
}

it.each(["close", "superseded"])("settles a pending scope edit on %s", async (action) => {
	useModelKeys();
	const scope = new SessionModelScope({});
	const session = editorSession(scope);
	let generation = 0;
	let mounted!: ReturnType<Parameters<SessionFlowHost["showSelector"]>[0]>;
	const host = {
		session,
		settingsManager: { getEnabledModels: () => undefined },
		modelRegistry: { refreshForDiscovery: vi.fn(), getAvailable: () => [pickerModel("one"), pickerModel("two")] },
		captureSelectionContext: () => {
			const captured = generation;
			return () => generation === captured;
		},
		updateAvailableProviderCount: vi.fn(),
		ui: { requestRender: vi.fn() },
		showSelector: ((create) => {
			mounted = create(() => {
				generation++;
			});
			generation++;
		}) satisfies SessionFlowHost["showSelector"],
	};
	await showModelsSelector(host as unknown as SessionFlowHost);
	mounted.focus.handleInput?.("\r");
	if (action === "close") mounted.focus.handleInput?.("\x1b");
	else mounted.onSuperseded?.();
	await Promise.resolve();
	expect(session.modelScope.apply).toHaveBeenCalledTimes(action === "close" ? 1 : 0);
	expect(scope.cycling?.map(({ model }) => model.id)).toEqual(action === "close" ? ["one"] : undefined);
});

it.each(["keep", "clear", "switch"])(
	"commits only the current session's latest model subset after %s",
	async (action) => {
		useModelKeys();
		const models = [pickerModel("one"), pickerModel("two")];
		const scope = new SessionModelScope({});
		const session = editorSession(scope);
		const replacement = editorSession(new SessionModelScope({}));
		const host = {
			session,
			modelRegistry: { refreshForDiscovery: vi.fn(), getAvailable: () => models },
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
		expect(replacement.modelScope.apply).not.toHaveBeenCalled();
		expect(session.modelScope.apply).toHaveBeenCalledTimes(action === "switch" ? 0 : 1);
		if (action === "switch") {
			expect(scope.cycling).toBeUndefined();
			expect(scope.router).toBeUndefined();
			return;
		}
		// Explicit empty is a real scope. Only an automatic selection leaves favorites unrestricted.
		const selected = action === "keep" ? [models[0]] : [];
		expect(scope.cycling).toEqual(selected.map((model) => ({ model, thinkingLevel: undefined })));
		expect(scope.router).toMatchObject({ source: "models_selector", models: selected });
	},
);

it.each(["cli_models", "sdk_models"] as const)(
	"edits and reopens the full %s order independently of router filtering",
	async (source) => {
		useModelKeys(new KeybindingsManager({ "app.models.reorderUp": "x" }));
		const models = [pickerModel("gpt-5.6"), pickerModel("gpt-6.3")];
		const pinned = { model: pickerModel("root") };
		const initial = await resolveModelScopeWithDiagnostics(
			["ollama/gpt-5.6:high", "offline/saved:low", "ollama/gpt-6.3:medium"],
			{ getAvailable: () => models },
		);
		const scope = new SessionModelScope(
			{
				routerPool: {
					source,
					models: initial.scopedModels,
					...(source === "cli_models" ? { selection: initial.selection } : {}),
				},
			},
			source === "cli_models" ? pinned : undefined,
		);
		const session = editorSession(scope);
		const settingsManager = { getEnabledModels: vi.fn(() => ["offline/unrelated"]), setEnabledModels: vi.fn() };
		let reopen = false;
		const host = {
			session,
			modelRegistry: { refreshForDiscovery: vi.fn(), getAvailable: vi.fn(() => models) },
			settingsManager,
			updateAvailableProviderCount: vi.fn(),
			ui: { requestRender: vi.fn() },
			showStatus: vi.fn(),
			showSelector: ((create) => {
				const { component, focus } = create(vi.fn());
				const rows = component.render(180).map(stripVTControlCharacters).join("\n");
				expect(rows).not.toContain("offline/unrelated");
				expect(rows.indexOf("gpt-6.3 [ollama]")).toBeLessThan(rows.indexOf("gpt-5.6 [ollama]"));
				if (reopen) {
					expect(rows).toContain("gpt-6.3 [ollama] · cycle #1");
					focus.handleInput?.("\x13");
				} else {
					focus.handleInput?.("x");
					if (source === "cli_models") focus.handleInput?.("x");
				}
			}) satisfies SessionFlowHost["showSelector"],
		};
		const live = () =>
			resolveRouterCandidatePool(
				scope.router,
				{ getAvailable: () => models },
				{
					favorites: [{ provider: "ollama", modelId: "gpt-5.6" }],
				},
			);
		expect(live().models).toEqual([models[0]]);
		await showModelsSelector(host as unknown as SessionFlowHost);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(session.modelScope.apply).toHaveBeenCalledTimes(1);
		const reordered = [models[1], models[0]];
		expect(scope.cycling).toEqual(source === "cli_models" ? [pinned] : [...initial.scopedModels].reverse());
		expect(scope.router).toMatchObject({ source: "models_selector", models: reordered });
		expect(live().models).toEqual([models[0]]);
		reopen = true;
		await showModelsSelector(host as unknown as SessionFlowHost);
		expect(settingsManager.getEnabledModels).not.toHaveBeenCalled();
		expect(host.modelRegistry.getAvailable).toHaveBeenCalledTimes(2);
		expect(settingsManager.setEnabledModels).toHaveBeenCalledExactlyOnceWith([
			"ollama/gpt-6.3:medium",
			"ollama/gpt-5.6:high",
			...(source === "cli_models" ? ["offline/saved:low"] : []),
		]);
	},
);

it("keeps saved unavailable models in their configured positions when reopening and saving", async () => {
	useModelKeys();
	const models = [pickerModel("gpt-5.6"), pickerModel("gpt-6.3")];
	const saved = ["ollama/gpt-5.6:high", "offline/gpt-7", "ollama/gpt-6.3"];
	const settingsManager = { getEnabledModels: () => saved, setEnabledModels: vi.fn() };
	const host = {
		session: editorSession(new SessionModelScope({})),
		updateAvailableProviderCount: vi.fn(),
		ui: { requestRender: vi.fn() },
		modelRegistry: { refreshForDiscovery: vi.fn(), getAvailable: vi.fn(() => models) },
		settingsManager,
		showStatus: vi.fn(),
		showSelector: ((create) => {
			const { component, focus } = create(vi.fn());
			const rows = component.render(180).map(stripVTControlCharacters).join("\n");
			expect(rows).toContain("offline/gpt-7 [unavailable] · cycle #2");
			expect(rows).toContain("gpt-6.3 [ollama] · cycle #3");
			focus.handleInput?.("\x13");
		}) satisfies SessionFlowHost["showSelector"],
	};
	await showModelsSelector(host as unknown as SessionFlowHost);
	expect(host.modelRegistry.getAvailable).toHaveBeenCalledTimes(1);
	expect(settingsManager.setEnabledModels).toHaveBeenCalledExactlyOnceWith(saved);
});

it("restores automatic cycling across an unsaved reopen without rereading a stale saved subset", async () => {
	useModelKeys();
	const models = [pickerModel("gpt-5.6"), pickerModel("gpt-6.3")];
	const scope = new SessionModelScope({});
	const settingsManager = { getEnabledModels: vi.fn(() => ["ollama/gpt-5.6"]), setEnabledModels: vi.fn() };
	let reopen = false;
	const host = {
		session: editorSession(scope),
		modelRegistry: { refreshForDiscovery: vi.fn(), getAvailable: () => models },
		settingsManager,
		updateAvailableProviderCount: vi.fn(),
		ui: { requestRender: vi.fn() },
		showStatus: vi.fn(),
		showSelector: ((create) => {
			const { component, focus } = create(vi.fn());
			const rows = component.render(180).map(stripVTControlCharacters).join("\n");
			if (reopen) {
				expect(rows).toContain("gpt-6.10 [ollama]");
				expect(rows).toContain("all enabled");
				expect(rows).not.toContain(" · cycle #");
				focus.handleInput?.("\x13");
			} else {
				expect(rows).toContain("gpt-5.6 [ollama] · cycle #1");
				focus.handleInput?.("\x01");
			}
		}) satisfies SessionFlowHost["showSelector"],
	};
	await showModelsSelector(host as unknown as SessionFlowHost);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(scope.router).toBeUndefined();
	expect(scope.cycling).toBeUndefined();
	expect(scope.selection).toBeNull();
	expect(settingsManager.setEnabledModels).not.toHaveBeenCalled();
	reopen = true;
	models.push(pickerModel("gpt-6.10"));
	await showModelsSelector(host as unknown as SessionFlowHost);
	expect(settingsManager.getEnabledModels).toHaveBeenCalledTimes(1);
	expect(settingsManager.setEnabledModels).toHaveBeenCalledExactlyOnceWith(undefined);
});

it("retries only unresolved scope entries after sign-in without rematching a missing exact identity", async () => {
	useModelKeys();
	const missing = pickerModel("gpt-5");
	const initial = await resolveModelScopeWithDiagnostics(
		["ollama/gpt-5:low", "remote/gpt-*:high", "remote/gpt-6.3:off", "local/new:medium"],
		{ getAvailable: () => [missing] },
	);
	const scope = new SessionModelScope({
		scopedModels: initial.scopedModels,
		routerPool: { source: "cli_models", models: initial.scopedModels, selection: initial.selection },
	});
	const remote = pickerModel("gpt-6.3", "remote");
	const added = pickerModel("new", "local");
	const models = [pickerModel("ollama/gpt-5-instruct", "proxy"), remote, added];
	const settingsManager = { setEnabledModels: vi.fn() };
	const host = {
		session: editorSession(scope),
		modelRegistry: { refreshForDiscovery: vi.fn(), getAvailable: () => models },
		settingsManager,
		updateAvailableProviderCount: vi.fn(),
		ui: { requestRender: vi.fn() },
		showStatus: vi.fn(),
		showSelector: ((create) => {
			const { component, focus } = create(vi.fn());
			const rows = component.render(180).map(stripVTControlCharacters).join("\n");
			expect(rows).toContain(
				models.includes(missing) ? "gpt-5 [ollama] · cycle #1" : "ollama/gpt-5 [unavailable] · cycle #1",
			);
			expect(rows).toContain("gpt-6.3 [remote] · cycle #2");
			expect(rows).toContain("new [local] · cycle #3");
			expect(rows).not.toContain("gpt-*");
			focus.handleInput?.("\x13");
		}) satisfies SessionFlowHost["showSelector"],
	};
	await showModelsSelector(host as unknown as SessionFlowHost);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(settingsManager.setEnabledModels).toHaveBeenCalledExactlyOnceWith([
		"ollama/gpt-5:low",
		"remote/gpt-6.3:high",
		"local/new:medium",
	]);
	expect(scope.cycling).toEqual([
		{ model: remote, thinkingLevel: "high" },
		{ model: added, thinkingLevel: "medium" },
	]);
	expect(scope.router?.models).toEqual([remote, added]);

	// The first save retained an unavailable exact identity. Restore it without another toggle.
	models.push(missing);
	await showModelsSelector(host as unknown as SessionFlowHost);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(scope.router?.models).toEqual([missing, remote, added]);
	expect(scope.cycling?.[0]).toEqual({ model: missing, thinkingLevel: "low" });
	expect(settingsManager.setEnabledModels.mock.calls[1]).toEqual(settingsManager.setEnabledModels.mock.calls[0]);
});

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

it.each(["en", "pt-BR"] as const)("shows active settings bindings and search behavior in %s", async (language) => {
	useModelKeys(new KeybindingsManager({ "tui.select.confirm": "y", "tui.select.cancel": "x" }));
	const previous = interfaceLanguage();
	const words = libraryText();
	onTestFinished(async () => {
		await setInterfaceLanguage(previous);
		setLibraryText(words);
	});
	await setInterfaceLanguage(language);
	setLibraryText(interfaceText().library);
	const list = new SettingsList(
		[{ id: "plan", label: "Plan", currentValue: "on", values: ["on", "off"] }],
		4,
		getSettingsListTheme(),
		vi.fn(),
		vi.fn(),
		{ enableSearch: true },
	);
	const hint = (width: number) => stripVTControlCharacters(list.render(width).at(-1)!).trim();
	expect(hint(90)).toContain(language === "pt-BR" ? "y/Espaço para alterar" : "y/Space to change");
	list.handleInput("p");
	expect(hint(90)).toContain(language === "pt-BR" ? "y para alterar" : "y to change");
	expect(hint(12)).toBe("y  x");
});

it("centers a long extension picker on its selection and shows the remapped actions", () => {
	useModelKeys(
		new KeybindingsManager({
			"tui.select.up": "u",
			"tui.select.down": "d",
			"tui.select.pageDown": "f",
			"tui.select.confirm": "y",
			"tui.select.cancel": "x",
		}),
	);
	const select = vi.fn();
	const choices = Array.from({ length: 32 }, (_, i) => `choice-${i + 1}`);
	const extension = new ExtensionSelectorComponent("Choose", choices, select, vi.fn());
	const read = (width: number) => extension.render(width).map(stripVTControlCharacters).join("\n");
	expect(read(90)).toContain("u/d");
	expect(read(90)).not.toContain("choice-11");
	extension.handleInput("f");
	const page = read(90);
	expect(page).toContain("→ choice-11");
	expect(page).toContain("(11/32)");
	expect(page.match(/choice-\d+/g)).toHaveLength(10);
	expect(read(12)).toContain("y  x");
	extension.handleInput("y");
	expect(select).toHaveBeenCalledExactlyOnceWith("choice-11");
});

it("pages by the painted choices of a compact extension selector and restores the full list after resize", () => {
	useModelKeys();
	const select = vi.fn();
	const choices = Array.from({ length: 33 }, (_, i) => `item-${i} ${"wide ".repeat(12)}`);
	const picker = new ExtensionSelectorComponent("Choose", choices, select, vi.fn());
	const draw = (height: number) => picker.renderInViewport(28, height).map(stripVTControlCharacters);
	expect(draw(5)).toHaveLength(5);
	picker.handleInput("\x1b[6~");
	expect(draw(5).join("\n")).toContain("→ item-3 ");
	for (let i = 0; i < 32; i++) picker.handleInput("\x1b[B");
	expect(draw(2).join("\n")).toContain("→ item-32 ");
	picker.handleInput("\r");
	expect(select).toHaveBeenCalledExactlyOnceWith(choices[32]);
	picker.render(120);
	picker.handleInput("\x1b[5~");
	expect(picker.render(120).map(stripVTControlCharacters).join("\n")).toContain("→ item-22 ");
});

it("keeps the search cursor and the model that will change visible on a short screen", () => {
	useModelKeys();
	const callbacks = { onChange: vi.fn(), onPersist: vi.fn(), onCancel: vi.fn() };
	const allModels = Array.from({ length: 25 }, (_, i) => pickerModel(`sample-${i}`));
	const picker = new ScopedModelsSelectorComponent({ allModels, enabledModelIds: null }, callbacks);
	picker.focused = true;
	for (const key of "sample") picker.handleInput(key);
	for (let i = 0; i < 16; i++) picker.handleInput("\x1b[B");
	let selected: string | undefined;
	for (const height of [8, 3, 2, 6]) {
		picker.render(50);
		const rows = picker.renderInViewport(50, height);
		expect(rows.length).toBeLessThanOrEqual(height);
		expect(rows.find((row) => row.includes(CURSOR_MARKER))).toContain("sample");
		const value = /→ (sample-\d+)/.exec(rows.map(stripVTControlCharacters).join("\n"))?.[1];
		expect(value).toBeDefined();
		selected ??= value;
		expect(value).toBe(selected);
	}
	picker.handleInput("\r");
	expect(callbacks.onChange).toHaveBeenCalledExactlyOnceWith([`ollama/${selected}`]);
});

it("requires room for the complete trust target and its action before accepting confirmation", () => {
	useModelKeys();
	const select = vi.fn();
	const path = "/shared/work/one/project";
	const picker = new TrustSelectorComponent({
		cwd: path,
		savedDecision: false,
		projectTrusted: false,
		onSelect: select,
		onCancel: vi.fn(),
	});
	for (const [width, height] of [
		[60, 1],
		[18, 2],
	] as const) {
		const frame = picker.renderInViewport(width, height);
		expect(frame.length).toBeLessThanOrEqual(height);
		picker.handleInput("\r");
		picker.handleInput("\n");
	}
	expect(select).not.toHaveBeenCalled();
	const frame = picker.renderInViewport(60, 2).map(stripVTControlCharacters);
	expect(frame[0]).toContain(path);
	expect(frame[1]).toContain("Do not trust");
	picker.handleInput("\r");
	expect(select).toHaveBeenCalledExactlyOnceWith(false);
});

it("preserves bounded choices, settles floating selectors once and restores the underlying prompt", () => {
	useModelKeys();
	const ui = new TUI(new InputOnlyTerminal());
	const prompt = new Container();
	ui.addChild(prompt);
	ui.setFocus(prompt);
	const live = { isStreaming: true, isCompacting: false, isRetrying: false };
	const superseded = vi.fn();
	const dispose = vi.fn();
	const selected = vi.fn();
	const mount = () =>
		showFloatingSelector(live, ui, (done) => {
			const picker = new UsageActionSelectorComponent({
				title: "Choose",
				subtitle: "long explanation ".repeat(24),
				items: [
					{ label: "Continue", value: "continue" },
					{ label: "Stop", value: "stop" },
				],
				initialSelectedIndex: 1,
				onSelect: (value) => {
					selected(value);
					done();
				},
				onCancel: done,
			});
			return {
				component: Object.assign(picker, { dispose }),
				focus: picker.getSelectList(),
				onSuperseded: superseded,
			};
		});
	expect(mount()).toBe(true);
	const surface = ui.getFocusedComponent()!;
	expect(stripVTControlCharacters(surface.renderInViewport!(40, 2).join("\n"))).toContain("→ Stop");
	surface.handleInput?.("\x1b[A");
	surface.handleInput?.("\r");
	expect(selected).toHaveBeenCalledExactlyOnceWith("continue");
	expect(dispose).toHaveBeenCalledOnce();
	expect(superseded).not.toHaveBeenCalled();
	expect(ui.getFocusedComponent()).toBe(prompt);

	mount();
	mount();
	expect(superseded).toHaveBeenCalledOnce();
	ui.hideOverlay();
	expect(superseded).toHaveBeenCalledTimes(2);
	expect(dispose).toHaveBeenCalledTimes(3);
	expect(ui.getFocusedComponent()).toBe(prompt);
	showFloatingSelector(live, ui, (done) => {
		done();
		return { component: Object.assign(new Container(), { dispose }), focus: prompt, onSuperseded: superseded };
	});
	expect(ui.hasOverlay()).toBe(false);
	expect(dispose).toHaveBeenCalledTimes(4);
	expect(superseded).toHaveBeenCalledTimes(2);
});

it("releases live selectors when a turn goes idle or the session is replaced without closing unrelated prompts", () => {
	const ui = new TUI(new InputOnlyTerminal());
	const prompt = new Container();
	ui.showOverlay(prompt);
	const live = { isStreaming: true, isCompacting: false, isRetrying: false };
	const superseded = vi.fn();
	const picker = new Container();
	const create = () => ({ component: picker, focus: picker, onSuperseded: superseded });
	showFloatingSelector(live, ui, create);
	expect(showFloatingSelector({ ...live, isStreaming: false }, ui, create)).toBe(false);
	expect(ui.getFocusedComponent()).toBe(prompt);
	expect(superseded).toHaveBeenCalledOnce();
	showFloatingSelector(live, ui, create);
	showInspectionOverlay(ui, "/status", "old session");
	closeInspectionOverlays(ui);
	expect(ui.getFocusedComponent()).toBe(prompt);
	expect(superseded).toHaveBeenCalledTimes(2);
	ui.hideOverlay();
	expect(ui.hasOverlay()).toBe(false);
});

it("keeps the active choice above long usage explanations and thinking shortcut hints", () => {
	useModelKeys();
	const select = vi.fn();
	const usage = new UsageActionSelectorComponent({
		title: "Choose",
		subtitle: "long explanation ".repeat(24),
		items: [
			{ label: "Continue", value: "continue" },
			{ label: "Stop", value: "stop" },
		],
		initialSelectedIndex: 1,
		onSelect: select,
		onCancel: vi.fn(),
	});
	expect(stripVTControlCharacters(usage.renderInViewport(40, 2).join("\n"))).toContain("→ Stop");
	usage.handleInput("\x1b[A");
	expect(stripVTControlCharacters(usage.renderInViewport(40, 4).join("\n"))).toContain("→ Continue");
	usage.handleInput("\r");
	const thinking = new ThinkingSelectorComponent("high", ["low", "medium", "high"], select, vi.fn());
	expect(stripVTControlCharacters(thinking.renderInViewport(48, 1)[0]!)).toMatch(/→ high/i);
	thinking.handleInput("\r");
	expect(select.mock.calls).toEqual([["continue"], ["high"]]);
});

it("keeps the fork target visible and pages by the painted choices after resizing", () => {
	useModelKeys();
	const select = vi.fn();
	const messages = Array.from({ length: 24 }, (_, i) => ({ id: String(i), text: `draft-${i} \n${"界".repeat(32)}` }));
	const picker = new UserMessageSelectorComponent(messages, select, vi.fn());
	const list = picker.getMessageList();
	const draw = (height: number) => {
		picker.render(28);
		const rows = picker.renderInViewport(30, height).map(stripVTControlCharacters);
		expect(rows.length).toBeLessThanOrEqual(height);
		return rows.join("\n");
	};
	expect(draw(5)).toContain("› draft-23 ");
	list.handleInput("\x1b[5~");
	expect(draw(5)).toContain("› draft-20 ");
	expect(draw(3)).toContain("› draft-20 ");
	list.handleInput("\x1b[5~");
	expect(draw(1)).toContain("› draft-19 ");
	list.handleInput("\r");
	expect(select).toHaveBeenCalledExactlyOnceWith("19");
	picker.render(80);
	list.handleInput("\x1b[5~");
	expect(draw(12)).toContain("› draft-9 ");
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
