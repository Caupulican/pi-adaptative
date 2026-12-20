import { expect, it, vi } from "vitest";
import {
	type AutocompleteProviderHost,
	createBaseAutocompleteProvider,
} from "../src/modes/interactive/autocomplete-provider.ts";
import { type EditorSubmitHost, EditorSubmitRouter } from "../src/modes/interactive/editor-submit-router.ts";
import type { QueuedMessageController } from "../src/modes/interactive/queued-message-controller.ts";
import type { SlashCommandController } from "../src/modes/interactive/slash-command-controller.ts";

function editorRoute(busy = false) {
	const session = {
		isStreaming: busy,
		getSessionWorkState: () => ({ foregroundBusy: busy }),
		getForegroundActivity: () => ({}),
	};
	const editor = { getText: vi.fn(() => ""), setText: vi.fn(), addToHistory: vi.fn() };
	const host = {
		session,
		editor,
		showWarning: vi.fn(),
		deliverUserInput: vi.fn(),
		buildUserInputSubmission: (text: string) => ({ text }),
		takeClipboardImagesForText: vi.fn(),
	};
	const commands = {
		handleGoalCommand: vi.fn(),
		handlePeerCommand: vi.fn(),
		handleClearCommand: vi.fn(),
		handleDebugCommand: vi.fn(),
		handleExportCommand: vi.fn(),
	};
	const queue = { submitLiveMessage: vi.fn(), flushPendingBashComponents: vi.fn() };
	const router = new EditorSubmitRouter(
		host as unknown as EditorSubmitHost,
		commands as unknown as SlashCommandController,
		queue as unknown as QueuedMessageController,
	);
	return { router, host, commands, queue };
}

it("keeps local controls separate from an explicit follow-up, including pasted arguments", async () => {
	const { router, host, commands, queue } = editorRoute(true);
	for (const text of [
		"/goal resume",
		"/estop off",
		"/new group",
		"/peer",
		"/skill:review",
		"/bot list",
		"!echo hello",
	]) {
		await router.route(`>>  ${text}`, [{ start: 4, end: 7 }]);
		expect(queue.submitLiveMessage.mock.calls.at(-1)?.slice(0, 2)).toEqual([
			text,
			{
				streamingBehavior: "followUp",
				images: undefined,
				pasted: [{ start: 0, end: 3 }],
				processSlashCommands: false,
				...(text.startsWith("/") ? { expandPromptTemplates: false } : {}),
			},
		]);
	}
	for (const text of ["/settings extra", "/status warn message"]) {
		await router.route(text);
		expect(queue.submitLiveMessage.mock.calls.at(-1)?.[0]).toBe(text);
	}
	await router.route("/goal resume");
	await router.route("/advisor help");
	await router.route("/new  next  project");
	expect(commands.handleGoalCommand).toHaveBeenCalledExactlyOnceWith("/goal resume");
	expect(commands.handlePeerCommand).toHaveBeenCalledExactlyOnceWith("/advisor help");
	expect(commands.handleClearCommand).not.toHaveBeenCalled();
	expect(host.showWarning).toHaveBeenCalledOnce();
	expect(host.editor.setText).toHaveBeenLastCalledWith("/new  next  project", []);
	host.session.isStreaming = false;
	await router.route("/new  next  project");
	expect(commands.handleClearCommand).toHaveBeenCalledExactlyOnceWith("next  project");
});

it("keeps exact-only and hidden names distinct from extension invocations and suffixes", async () => {
	const { router, host, commands } = editorRoute();
	await router.route("/debug");
	expect(commands.handleDebugCommand).toHaveBeenCalledOnce();
	for (const text of ["/debug now", "/status warn message", "/toolprotocol-reset-other", "/toolrule-removeX"]) {
		await router.route(text);
		expect(host.deliverUserInput).toHaveBeenLastCalledWith({ text, pasted: [] });
	}
	await router.route(">> /new project");
	expect(host.editor.addToHistory).toHaveBeenLastCalledWith(">> /new project", []);
	expect(host.deliverUserInput).toHaveBeenLastCalledWith({
		text: "/new project",
		pasted: [],
		processSlashCommands: false,
		expandPromptTemplates: false,
	});
	expect(commands.handleClearCommand).not.toHaveBeenCalled();
});

it("clears the submitting editor before a switch or after a successful export only", async () => {
	const { router, host, commands } = editorRoute();
	await router.route("/new");
	expect(host.editor.setText).toHaveBeenCalledBefore(commands.handleClearCommand);
	host.editor.setText.mockClear();
	host.editor.getText.mockReturnValue("/export file");
	commands.handleExportCommand.mockRejectedValueOnce(new Error("write failed"));
	await expect(router.route("/export file")).rejects.toThrow("write failed");
	expect(host.editor.setText).not.toHaveBeenCalled();
	await router.route("/export file");
	expect(host.editor.setText).toHaveBeenCalledExactlyOnceWith("");
});

it("never clears a later draft or a replacement editor when a command finishes", async () => {
	const { router, host, commands } = editorRoute();
	for (const replace of [false, true]) {
		const previous = host.editor;
		previous.getText.mockReturnValue("/export file");
		const pending = Promise.withResolvers<void>();
		commands.handleExportCommand.mockReturnValueOnce(pending.promise);
		const done = router.route("/export file");
		if (replace) host.editor = { getText: vi.fn(() => "/export file"), setText: vi.fn(), addToHistory: vi.fn() };
		else previous.getText.mockReturnValue("next draft");
		pending.resolve();
		await done;
		expect(previous.setText).not.toHaveBeenCalled();
		expect(host.editor.setText).not.toHaveBeenCalled();
	}
});

it.each([true, false])("orders /model completions by version across providers (scoped %s)", async (scoped) => {
	const models = [
		{ provider: "local", id: "qwen3.5-397b" },
		{ provider: "gateway", id: "qwen/qwen3.8-27b" },
		{ provider: "local", id: "qwen3.7-max" },
	];
	const provider = createBaseAutocompleteProvider({
		sessionManager: { getCwd: () => process.cwd() },
		session: { promptTemplates: [], scopedModels: scoped ? models.map((model) => ({ model })) : [] },
		settingsManager: { getEnableSkillCommands: () => false },
		extensionRunner: { getRegisteredCommands: () => [] },
		modelRegistry: { getAvailable: () => (scoped ? [] : models) },
	} as unknown as AutocompleteProviderHost);
	const line = "/model qwen";
	const result = await provider.getSuggestions([line], 0, line.length, { signal: new AbortController().signal });
	expect(result?.items.map((item) => item.value)).toEqual([
		"gateway/qwen/qwen3.8-27b",
		"local/qwen3.7-max",
		"local/qwen3.5-397b",
	]);
});

it("offers each callable extension alias and the built-in once alongside the active skills", async () => {
	const provider = createBaseAutocompleteProvider({
		sessionManager: { getCwd: () => process.cwd() },
		session: {
			promptTemplates: [],
			skillVault: { getSkillsSnapshot: () => [{ name: "visible" }] },
		},
		settingsManager: { getEnableSkillCommands: () => true },
		extensionRunner: {
			getRegisteredCommands: () =>
				["new", "new:1", "new:2"].map((invocationName) => ({ name: "new", invocationName })),
		},
	} as unknown as AutocompleteProviderHost);
	const result = await provider.getSuggestions(["/"], 0, 1, { signal: new AbortController().signal });
	const names = result?.items.map((item) => item.value);
	expect(names?.filter((name) => name === "new" || name.startsWith("new:"))).toEqual(["new", "new:1", "new:2"]);
	expect(names?.filter((name) => name.startsWith("skill:"))).toEqual(["skill:visible"]);
});

it("unlocks read-only multi-token subcommands while busy and guards mutating commands", async () => {
	const { router, host, commands, queue } = editorRoute(true);
	Object.assign(host, {
		handleAutoLearnCommand: vi.fn(),
		handleModelsCommand: vi.fn(),
		showFitnessModelSelector: vi.fn(),
		showTrustSelector: vi.fn(),
		settingsManager: { getProactivitySettings: () => ({ preferences: "" }) },
		extensionRunner: {
			getCommand: (name: string) =>
				name === "pi-collaboration"
					? { concurrency: "always" }
					: name === "pi-chat"
						? { concurrency: (args: string) => (args.trim() === "status" ? "always" : "idle_only") }
						: undefined,
		},
		session: {
			...host.session,
			prompt: vi.fn(),
		},
		refreshAutonomyFooterStatus: vi.fn(),
	});
	Object.assign(commands, {
		handleTaskCommand: vi.fn(),
		handleSoulCommand: vi.fn(),
		handleSystemPromptCommand: vi.fn(),
		handleProfilesCommand: vi.fn(),
	});

	for (const cmd of [
		"/learn review",
		"/task list",
		"/task all",
		"/task list all",
		"/task list --all",
		"/steps list",
		"/steps all",
		"/steps list all",
		"/steps list --all",
		"/proactivity prefs",
		"/auto-learn agents-md",
		"/auto-learn agents-md review",
		"/auto-learn agents-md status",
		"/auto-learn comparison run-1 0",
		"/models list",
		"/soul show",
		"/soul history",
		"/pi-collaboration",
		"/pi-chat status",
	]) {
		expect(router.isAlwaysConcurrentCommand(cmd)).toBe(true);
	}

	for (const cmd of [
		"/profiles",
		"/profiles dev",
		"/trust",
		"/sysprompt",
		"/soul",
		"/models add llama3",
		"/fitness",
		"/goal edit",
		"/auto-learn run",
	]) {
		expect(router.isAlwaysConcurrentCommand(cmd)).toBe(false);
		host.showWarning.mockClear();
		host.editor.setText.mockClear();
		queue.submitLiveMessage.mockClear();
		await router.route(cmd);
		expect(host.showWarning).toHaveBeenCalledOnce();
		expect(host.editor.setText).toHaveBeenCalledWith(cmd, []);
		expect(queue.submitLiveMessage).not.toHaveBeenCalled();
	}

	expect(router.isAlwaysConcurrentCommand("/pi-chat setup")).toBe(false);
	queue.submitLiveMessage.mockClear();
	await router.route("/pi-chat setup");
	expect(queue.submitLiveMessage).toHaveBeenCalledOnce();
});
