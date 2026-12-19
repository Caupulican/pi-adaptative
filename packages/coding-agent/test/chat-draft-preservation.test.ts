import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TUI } from "@caupulican/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PersistentBotTeamStore } from "../src/core/delegation/persistent-bot-team-store.ts";
import { interfaceText } from "../src/core/language/interface-text.ts";
import { KeybindingsManager } from "../src/core/util/keybindings.ts";
import {
	BotTeamChatController,
	type BotTeamChatHost,
	captureEditorDraft,
	restoreEditorDraft,
} from "../src/modes/interactive/bot-team-chat-controller.ts";
import { parseBotSchedule } from "../src/modes/interactive/chat-routines.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { type EditorSubmitHost, EditorSubmitRouter } from "../src/modes/interactive/editor-submit-router.ts";
import type { QueuedMessageController } from "../src/modes/interactive/queued-message-controller.ts";
import type { SlashCommandController } from "../src/modes/interactive/slash-command-controller.ts";
import type { ClipboardQueueState } from "../src/presentation/clipboard-input.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";
import { getEditorTheme } from "../src/presentation/theme-model.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function setupHarness(
	overrides: Partial<Pick<BotTeamChatHost, "renderRootConversation" | "onActiveTargetChanged" | "showStatus">> & {
		sendBot?: () => Promise<{ delivered: boolean; incarnation: number }>;
	} = {},
) {
	initTheme("dark");
	const dir = mkdtempSync(join(tmpdir(), "pi-chat-draft-"));
	tempDirs.push(dir);
	const store = new PersistentBotTeamStore(dir);
	store.upsertBot({ agentId: "bot-a" });
	store.upsertBot({ agentId: "bot-b" });
	const keybindings = KeybindingsManager.create(dir);
	const tui = { requestRender: vi.fn() } as unknown as TUI;
	const editor = new CustomEditor(tui, getEditorTheme(), keybindings);
	const clipboard: ClipboardQueueState = { pendingClipboardImages: [], clipboardImageCounter: 0 };

	const sendTeam = vi.fn(async () => ({ deliveries: [] }));
	const resolveModelSpec = vi.fn(() => ({ provider: "fixture", modelId: "default" }));
	const errors: string[] = [];
	const warnings: string[] = [];
	const controller = new BotTeamChatController({
		ui: tui,
		getSessionPort: () =>
			({
				getRootModelLabel: () => "test-model",
				listPersistentBots: () =>
					store.listBots({ includeRetired: true }).map((bot) => ({
						...bot,
						modelRef: `${bot.provider}/${bot.modelId}`,
						state: bot.retired ? ("retired" as const) : ("idle" as const),
						teamIds: [],
						persistent: true,
						controllable: true,
					})),
				listPersistentTeams: () => store.listTeams(),
				resolveModelSpec,
				modelRegistry: { getAll: () => [] },
				createPersistentBot: store.createBotIfAbsent.bind(store),
				upsertPersistentBot: store.upsertBot.bind(store),
				setPersistentTeamMembers: store.setTeamMembers.bind(store),
				backgroundLanes: {
					captureBotScheduleOrigin: () => ({
						receiptOrigin: { sessionId: "root", leafId: "owner" },
						botProjectCwd: dir,
					}),
					get chatTargetCount() {
						return store.listBots().length + store.countTeams();
					},
				},
				getPersistentTeam: (id: string) => store.getTeam(id),
				upsertPersistentTeam: (input: Parameters<PersistentBotTeamStore["upsertTeam"]>[0]) =>
					store.upsertTeam(input),
				deletePersistentTeam: (id: string) => store.deleteTeam(id),
				readBotChatMessages: () => [],
				readTeamChatMessages: () => [],
				subscribeBotTeamUpdates: () => () => {},
				getBotTeamStore: () => store,
				sendOperatorMessageToBot: overrides.sendBot ?? vi.fn(async () => ({ delivered: true, incarnation: 1 })),
				sendOperatorMessageToTeam: sendTeam,
			}) as never,
		renderRootConversation: overrides.renderRootConversation ?? (async () => {}),
		appendRenderedMessageToTarget() {},
		showStatus: overrides.showStatus ?? (() => {}),
		showWarning: (message) => warnings.push(message),
		showError: (message) => errors.push(message),
		promptForEdit: async () => undefined,
		openSelectorModal() {},
		onActiveTargetChanged: overrides.onActiveTargetChanged,
		getEditorDraft: () => captureEditorDraft(editor, clipboard),
		setEditorDraft: (draft) => restoreEditorDraft(editor, draft, clipboard),
	});

	return { store, editor, clipboard, controller, sendTeam, resolveModelSpec, errors, warnings, dir };
}

describe("BotTeamChatController per-target draft preservation (M7)", () => {
	it("keeps add and set distinct and never retargets a named bot schedule", async () => {
		const { controller, store, warnings } = setupHarness();
		await controller.handleTargetCommand("bot", "schedule add daily bot-a 30m Check queue");
		const original = store.getRoutine("daily")!;
		expect(original.target).toEqual({ kind: "bot", agentId: "bot-a" });
		await controller.handleTargetCommand("bot", "schedule add daily bot-b 1h Wrong task");
		expect(store.getRoutine("daily")).toEqual(original);
		await controller.handleTargetCommand("bot", "schedule set daily bot-b 1h Wrong target");
		expect(store.getRoutine("daily")).toEqual(original);
		await controller.handleTargetCommand("bot", "schedule set missing bot-a 1h Wrong id");
		expect(store.getRoutine("missing")).toBeUndefined();
		expect(warnings).toHaveLength(3);
		await controller.handleTargetCommand("bot", "schedule set daily bot-a 1h Check backlog");
		expect(store.getRoutine("daily")).toMatchObject({ target: original.target, prompt: "Check backlog" });
	});

	it("applies the same create and target rules to team schedules", async () => {
		const { controller, store, warnings } = setupHarness();
		store.upsertTeam({ teamId: "crew", memberAgentIds: ["bot-a"] });
		store.upsertTeam({ teamId: "other", memberAgentIds: ["bot-b"] });
		await controller.handleTargetCommand("team", "schedule add daily crew 30m Check queue");
		const original = store.getRoutine("daily")!;
		await controller.handleTargetCommand("team", "schedule add daily other 1h Wrong task");
		await controller.handleTargetCommand("team", "schedule set daily other 1h Wrong target");
		expect(store.getRoutine("daily")).toEqual(original);
		expect(warnings).toHaveLength(2);
		await controller.handleTargetCommand("team", "schedule set daily crew 1h Check backlog");
		expect(store.getRoutine("daily")).toMatchObject({
			target: { kind: "team", teamId: "crew" },
			prompt: "Check backlog",
		});
	});

	it("does not recreate a schedule deleted by another store during set", async () => {
		const { controller, store, dir, errors } = setupHarness();
		await controller.handleTargetCommand("bot", "schedule add daily bot-a 30m Check queue");
		const second = new PersistentBotTeamStore(dir);
		const write = store.upsertRoutine.bind(store);
		try {
			vi.spyOn(store, "upsertRoutine").mockImplementationOnce((input) => {
				second.deleteRoutine("daily");
				return write(input);
			});
			await controller.handleTargetCommand("bot", "schedule set daily bot-a 1h Check backlog");
			expect(store.getRoutine("daily")).toBeUndefined();
			expect(errors).toHaveLength(1);
		} finally {
			second.dispose();
		}
	});

	it("does not overwrite a schedule created by another store during add", async () => {
		const { controller, store, dir, errors } = setupHarness();
		const second = new PersistentBotTeamStore(dir);
		const write = store.upsertRoutine.bind(store);
		try {
			vi.spyOn(store, "upsertRoutine").mockImplementationOnce((input) => {
				second.upsertRoutine({ ...input, prompt: "Concurrent task" });
				return write(input);
			});
			await controller.handleTargetCommand("bot", "schedule add daily bot-a 30m Check queue");
			expect(store.getRoutine("daily")?.prompt).toBe("Concurrent task");
			expect(errors).toHaveLength(1);
		} finally {
			second.dispose();
		}
	});

	it("preserves prompts starting with from while rejecting malformed clock-shaped windows", () => {
		expect(parseBotSchedule("30m", "from the audit log extract errors")).toEqual({
			schedule: { kind: "interval", intervalMs: 1_800_000 },
			prompt: "from the audit log extract errors",
		});
		expect(parseBotSchedule("30m", "from 2024 logs extract errors").prompt).toBe("from 2024 logs extract errors");
		expect(() => parseBotSchedule("30m", "from 8am until 6pm Check queue")).toThrow();
		expect(() => parseBotSchedule("30m", "from 9-17 only Check queue")).toThrow();
		expect(() => parseBotSchedule("30m", "from noon to 6pm only Check queue")).toThrow();
		expect(parseBotSchedule("30m", "from 8 to 18 only Check queue").schedule.kind).toBe("calendar");
	});

	it("rejects missing team members without creating bots or changing membership", async () => {
		const { controller, store, resolveModelSpec, errors } = setupHarness();
		store.upsertTeam({ teamId: "crew", memberAgentIds: ["bot-a"] });
		await controller.handleTargetCommand("team", "members crew bot-a,bot-c,bot-d,bot-c");
		expect(store.getTeam("crew")?.memberAgentIds).toEqual(["bot-a"]);
		expect(store.getBot("bot-c")).toBeUndefined();
		expect(errors).toHaveLength(1);
		await controller.handleTargetCommand("team", "members missing bot-typo");
		expect(store.getBot("bot-typo")).toBeUndefined();
		await controller.handleTargetCommand("team", "members crew bot-b,bot-a");
		expect(store.getTeam("crew")?.memberAgentIds).toEqual(["bot-b", "bot-a"]);
		expect(resolveModelSpec).not.toHaveBeenCalled();
	});

	it("requires explicit configuration and does not recreate a bot", async () => {
		const { controller, store, errors } = setupHarness();
		store.upsertBot({ agentId: "bot-a", displayName: "Custom", provider: "old", modelId: "model", canWrite: true });
		await controller.handleTargetCommand("bot", "new bot-a");
		expect(store.getBot("bot-a")).toMatchObject({
			displayName: "Custom",
			provider: "old",
			modelId: "model",
			canWrite: true,
		});
		expect(errors).toHaveLength(1);
		await controller.handleTargetCommand("bot", "write bot-a off");
		expect(store.getBot("bot-a")?.canWrite).toBe(false);
		await controller.handleTargetCommand("bot", "model bot-a fixture/default");
		expect(store.getBot("bot-a")).toMatchObject({ provider: "fixture", modelId: "default", canWrite: false });
		store.retireBot("bot-a");
		await controller.handleTargetCommand("bot", "new bot-a");
		expect(store.getBot("bot-a")?.retired).toBe(true);
		expect(errors).toHaveLength(2);
	});

	it("reads the title and switch count together and keeps only the open retired chat selectable", async () => {
		const { controller, store } = setupHarness();
		const bots = vi.spyOn(store, "listBots");
		const teams = vi.spyOn(store, "listTeams");
		const text = interfaceText().chat;
		expect(controller.getConversationHeader()).toEqual({
			title: text.conversationRoot,
			switchLabel: text.switchCount(2),
		});
		expect(bots).toHaveBeenCalledOnce();
		expect(teams).not.toHaveBeenCalled();
		await controller.switchTarget({ kind: "bot", agentId: "bot-a" });
		store.retireBot("bot-a");
		store.retireBot("bot-b");
		expect(controller.getChatRoster()).toMatchObject({
			activeTarget: { kind: "bot", agentId: "bot-a" },
			rootModelLabel: "test-model",
			bots: [{ agentId: "bot-a" }],
		});
		teams.mockClear();
		expect(controller.getConversationHeader().switchLabel).toBe(text.switchBack);
		expect(teams).not.toHaveBeenCalled();
		await controller.switchTarget({ kind: "root" });
		expect(controller.getChatBots()).toEqual([]);
		expect(controller.getConversationHeader()).toEqual({ title: text.conversation, switchLabel: text.switchChip });
	});

	it("uses the active bot for an unqualified team inbox and honors an explicit team", async () => {
		const { store, controller } = setupHarness();
		await controller.switchTarget({ kind: "bot", agentId: "bot-a" });
		const botInbox = vi.spyOn(store, "listBotInbox").mockReturnValue([]);
		const teamInbox = vi.spyOn(store, "listTeamInbox").mockReturnValue([]);
		await controller.handleTargetCommand("team", "inbox");
		expect(botInbox).toHaveBeenCalledWith("bot-a", 10);
		expect(teamInbox).not.toHaveBeenCalled();
		await controller.handleTargetCommand("team", "inbox squad");
		expect(teamInbox).toHaveBeenCalledWith("squad", 10);
		expect(botInbox).toHaveBeenCalledOnce();
	});

	it("keeps command delivery modes and open-chat wait ownership distinct", async () => {
		const sendBot = vi.fn(async () => ({ delivered: true, incarnation: 1 }));
		const { controller, editor, sendTeam } = setupHarness({ sendBot });
		const router = new EditorSubmitRouter(
			{ botTeamChat: controller, editor } as unknown as EditorSubmitHost,
			{} as SlashCommandController,
			{} as QueuedMessageController,
		);
		await router.route("/bot steer bot-a go  now");
		await router.route("/bots queue bot-a later");
		await router.route("/teams steer bot-a wrong target");
		await router.route("/bot broadcast bot-a wrong target");
		await router.route("/teams broadcast team-a all  hands");
		expect(sendTeam.mock.calls).toEqual([["team-a", "all  hands"]]);
		await controller.switchTarget({ kind: "bot", agentId: "bot-a" });
		await controller.tryInterceptSubmission("open chat");
		await router.route("/bot msg bot-a command");
		expect(sendBot.mock.calls).toEqual([
			["bot-a", "go  now", { mode: "follow_up", answerInSession: true, showsWaits: true }],
			["bot-a", "later", { mode: "queue", answerInSession: true, showsWaits: true }],
			["bot-a", "open chat", { answerInSession: false, showsWaits: false }],
			["bot-a", "command", { answerInSession: false, showsWaits: true }],
		]);
	});

	it.each([
		["@root", "/new"],
		["@brain", "!echo"],
	])("delivers %s %s as literal owner text without replacing the saved Root draft", async (address, prefix) => {
		const { controller, editor } = setupHarness();
		const deliverUserInput = vi.fn<EditorSubmitHost["deliverUserInput"]>();
		const commands = { handleClearCommand: vi.fn(), handleBashCommand: vi.fn() };
		const router = new EditorSubmitRouter(
			{
				botTeamChat: controller,
				editor,
				session: { getSessionWorkState: () => ({ foregroundBusy: false }), getForegroundActivity: () => ({}) },
				buildUserInputSubmission: (text: string) => ({ text }),
				deliverUserInput,
				updateEditorBorderColor: vi.fn(),
			} as unknown as EditorSubmitHost,
			commands as unknown as SlashCommandController,
			{ flushPendingBashComponents: vi.fn() } as unknown as QueuedMessageController,
		);
		const bot = { kind: "bot", agentId: "bot-a" } as const;
		editor.pasteText("root draft");
		await controller.switchTarget(bot);
		let routed: Promise<void> | undefined;
		editor.onSubmit = (text, pasted) => {
			routed = router.route(text, pasted);
		};
		editor.setText(`${address}   ${prefix}  `);
		editor.pasteText("two  words");
		editor.insertTextAtCursor("  tail");
		editor.handleInput("\r");
		await routed;

		expect(commands.handleClearCommand).not.toHaveBeenCalled();
		expect(commands.handleBashCommand).not.toHaveBeenCalled();
		expect(deliverUserInput).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				text: `${prefix}  two  words  tail`,
				pasted: [{ start: prefix.length + 2, end: prefix.length + 2 + "two  words".length }],
				...(prefix === "/new" ? { processSlashCommands: false, expandPromptTemplates: false } : {}),
			}),
		);
		expect(controller.getActiveTarget()).toEqual({ kind: "root" });
		await controller.switchTarget(bot);
		expect(editor.getExpandedText()).toBe("");
		await controller.switchTarget({ kind: "root" });
		expect(editor.getExpandedText()).toBe("root draft");
		expect(editor.getPastedRanges()).toEqual([{ start: 0, end: "root draft".length }]);
	});

	it.each(["plain words", "@root plain words", "@unknown plain words"])(
		"hands off Root text and ranges before a subsequent selection can run for %s",
		async (input) => {
			const { controller, editor } = setupHarness();
			const deliverUserInput = vi.fn();
			const router = new EditorSubmitRouter(
				{
					botTeamChat: controller,
					editor,
					session: { getSessionWorkState: () => ({ foregroundBusy: false }), getForegroundActivity: () => ({}) },
					buildUserInputSubmission: (text: string) => ({ text }),
					deliverUserInput,
				} as unknown as EditorSubmitHost,
				{} as SlashCommandController,
				{ flushPendingBashComponents: vi.fn() } as unknown as QueuedMessageController,
			);
			const start = input.indexOf("words");
			const routing = router.route(input, [{ start, end: start + 5 }]);
			const text = input.replace(/^@root /, "");
			const shifted = text.indexOf("words");
			expect(deliverUserInput).toHaveBeenCalledExactlyOnceWith({
				text,
				pasted: [{ start: shifted, end: shifted + 5 }],
			});
			await controller.switchTarget({ kind: "bot", agentId: "bot-a" });
			await routing;
			expect(editor.getExpandedText()).toBe("");
		},
	);

	it.each(["target callback", "router await", "session replacement"] as const)(
		"keeps the addressed draft and images at their source on a change during %s",
		async (when) => {
			let supersede = () => {};
			const { controller, editor, clipboard, warnings } = setupHarness({
				onActiveTargetChanged: (target) => {
					if (target.kind === "root" && when === "target callback") supersede();
				},
				showStatus: () => {
					if (when !== "target callback") queueMicrotask(supersede);
				},
			});
			const deliverUserInput = vi.fn();
			const submitLiveMessage = vi.fn();
			const session = {
				sessionId: "source",
				getSessionWorkState: () => ({ foregroundBusy: when === "session replacement" }),
				getForegroundActivity: () => ({}),
			};
			const host = {
				botTeamChat: controller,
				editor,
				session,
				clipboardQueue: clipboard,
				buildUserInputSubmission: (text: string) => ({ text }),
				takeClipboardImagesForText: vi.fn(),
				deliverUserInput,
			};
			const router = new EditorSubmitRouter(
				host as unknown as EditorSubmitHost,
				{} as SlashCommandController,
				{ flushPendingBashComponents: vi.fn(), submitLiveMessage } as unknown as QueuedMessageController,
			);
			const source = { kind: "bot" as const, agentId: "bot-a" };
			await controller.switchTarget(source);
			const attachment = {
				label: "[Attachment #1]",
				content: { type: "image" as const, mimeType: "image/png", data: "AQ==" },
			};
			clipboard.pendingClipboardImages.push(attachment);
			clipboard.clipboardImageCounter = 1;
			const text = `@root work ${attachment.label}`;
			const pasted = [{ start: 6, end: 10 }];
			let switched: Promise<void> | undefined;
			supersede = () => {
				if (when === "session replacement") host.session = { ...session };
				else switched = controller.switchTarget({ kind: "bot", agentId: "bot-b" });
			};
			await router.route(text, pasted);
			await switched;
			expect(deliverUserInput).not.toHaveBeenCalled();
			expect(submitLiveMessage).not.toHaveBeenCalled();
			expect(host.takeClipboardImagesForText).not.toHaveBeenCalled();
			expect(warnings).toEqual([interfaceText().chat.rootSendInterrupted]);
			expect(controller.hasPendingAddressedInput()).toBe(true);
			host.session = session;
			await controller.switchTarget(source);
			expect(controller.hasPendingAddressedInput()).toBe(false);
			expect(editor.getExpandedText()).toBe(text);
			expect(editor.getPastedRanges()).toEqual(pasted);
			expect(clipboard.pendingClipboardImages).toEqual([attachment]);
		},
	);

	it("sends only the addressed image when the next draft pastes the same label during loading", async () => {
		const loading = Promise.withResolvers<void>();
		const { controller, editor, clipboard } = setupHarness({ renderRootConversation: () => loading.promise });
		const deliverUserInput = vi.fn();
		const router = new EditorSubmitRouter(
			{
				botTeamChat: controller,
				editor,
				clipboardQueue: clipboard,
				session: { getSessionWorkState: () => ({ foregroundBusy: false }), getForegroundActivity: () => ({}) },
				deliverUserInput,
			} as unknown as EditorSubmitHost,
			{} as SlashCommandController,
			{ flushPendingBashComponents: vi.fn() } as unknown as QueuedMessageController,
		);
		const source = { kind: "bot" as const, agentId: "bot-a" };
		await controller.switchTarget(source);
		const label = "[Attachment #1]";
		const sent = { type: "image" as const, mimeType: "image/png", data: "AQ==" };
		const next = { label, content: { ...sent, data: "Ag==" } };
		clipboard.pendingClipboardImages.push({ label, content: sent });
		clipboard.clipboardImageCounter = 1;
		const sending = router.route(`@root send ${label}`);
		expect(controller.hasPendingAddressedInput()).toBe(true);
		expect(clipboard.pendingClipboardImages).toEqual([]);
		editor.setText(`later ${label}`);
		clipboard.pendingClipboardImages.push(next);
		clipboard.clipboardImageCounter = 1;
		loading.resolve();
		await sending;
		expect(controller.hasPendingAddressedInput()).toBe(false);
		expect(deliverUserInput).toHaveBeenCalledExactlyOnceWith({ text: `send ${label}`, images: [sent], pasted: [] });
		expect(editor.getExpandedText()).toBe(`later ${label}`);
		expect(clipboard.pendingClipboardImages).toEqual([next]);
		await controller.switchTarget(source);
		expect(editor.getExpandedText()).toBe("");
		expect(clipboard.pendingClipboardImages).toEqual([]);
	});

	it("keeps an interrupted send pending until the source is visible, even when the old history finishes later", async () => {
		const loading = Promise.withResolvers<void>();
		const { controller, editor } = setupHarness({ renderRootConversation: () => loading.promise });
		const source = { kind: "bot" as const, agentId: "bot-a" };
		editor.setText("ordinary Root text");
		await controller.switchTarget(source);
		expect(controller.hasPendingAddressedInput()).toBe(false);
		const sending = controller.tryInterceptSubmission("@root interrupted");
		expect(controller.hasPendingAddressedInput()).toBe(true);
		await controller.switchTarget({ kind: "bot", agentId: "bot-b" });
		expect(controller.hasPendingAddressedInput()).toBe(true);
		await controller.switchTarget(source);
		expect(editor.getExpandedText()).toBe("@root interrupted");
		expect(controller.hasPendingAddressedInput()).toBe(false);
		loading.resolve();
		expect(await sending).toBe(true);
		expect(editor.getExpandedText()).toBe("@root interrupted");
		expect(controller.hasPendingAddressedInput()).toBe(false);
	});

	it.each(["editor", "history"])(
		"releases retirement after a failed %s returns the submission to its source",
		async (step) => {
			const { controller, editor } = setupHarness({
				renderRootConversation: async () => {
					throw new Error("history");
				},
			});
			await controller.switchTarget({ kind: "bot", agentId: "bot-a" });
			if (step === "editor")
				vi.spyOn(editor, "setText").mockImplementationOnce(() => {
					throw new Error("editor");
				});
			await expect(controller.tryInterceptSubmission("@root failed")).rejects.toThrow(step);
			expect(editor.getExpandedText()).toBe("@root failed");
			expect(controller.hasPendingAddressedInput()).toBe(false);
		},
	);

	it.each(["command", "store"])("does not block retirement for a source removed by the %s", async (how) => {
		const loading = Promise.withResolvers<void>();
		const { controller, store } = setupHarness({ renderRootConversation: () => loading.promise });
		store.upsertTeam({ teamId: "squad", memberAgentIds: ["bot-a"] });
		await controller.switchTarget({ kind: "team", teamId: "squad" });
		const sending = controller.tryInterceptSubmission("@root interrupted");
		expect(controller.hasPendingAddressedInput()).toBe(true);
		if (how === "command") await controller.handleTargetCommand("team", "delete squad");
		else store.deleteTeam("squad");
		expect(controller.hasPendingAddressedInput()).toBe(false);
		loading.resolve();
		expect(await sending).toBe(true);
		expect(controller.hasPendingAddressedInput()).toBe(false);
	});

	it("preserves large compressed pastes, pasted ranges, and per-target undo history without leaking undo across targets", async () => {
		const { editor, controller } = setupHarness();

		// Large paste (>10 lines) collapses inside getText() as [paste #1 +N lines] and records pasted provenance.
		const largePaste = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n");
		editor.pasteText(largePaste);
		editor.insertTextAtCursor(" tail");
		expect(editor.getText()).toContain("[paste #1");
		const expectedRootText = `${largePaste} tail`;
		expect(editor.getExpandedText()).toBe(expectedRootText);
		expect(editor.getPastedRanges()).toEqual([{ start: 0, end: largePaste.length }]);

		// Switch to bot-a: editor clears and Undo must NOT resurrect Root's draft inside bot-a.
		await controller.switchTarget({ kind: "bot", agentId: "bot-a" });
		expect(editor.getExpandedText()).toBe("");
		editor.handleInput("\x1f");
		expect(editor.getExpandedText()).toBe("");

		// Small paste + edit in bot-a stays isolated to bot-a.
		editor.pasteText("tiny");
		editor.insertTextAtCursor(" check");
		expect(editor.getPastedRanges()).toEqual([{ start: 0, end: 4 }]);

		// Switching back to Root restores full expanded large paste, pasted ranges, AND Root's own undo stack.
		await controller.switchTarget({ kind: "root" });
		expect(editor.getExpandedText()).toBe(expectedRootText);
		expect(editor.getPastedRanges()).toEqual([{ start: 0, end: largePaste.length }]);
		editor.handleInput("\x1f");
		expect(editor.getExpandedText()).not.toBe(expectedRootText);

		// Switching back to bot-a keeps bot-a's draft and pasted ranges intact.
		await controller.switchTarget({ kind: "bot", agentId: "bot-a" });
		expect(editor.getExpandedText()).toBe("tiny check");
		expect(editor.getPastedRanges()).toEqual([{ start: 0, end: 4 }]);
	});

	it("preserves a saved Root draft across an addressed @root return and subsequent ordinary switches", async () => {
		const { editor, controller } = setupHarness();

		editor.setText("unsent root work");
		await controller.switchTarget({ kind: "bot", agentId: "bot-a" });
		expect(editor.getText()).toBe("");

		// An addressed return to Root parks the saved draft until the next ordinary visit.
		editor.setText("@root deploy check");
		const consumed = await controller.tryInterceptSubmission("@root deploy check");
		expect(consumed).toBe(false);
		expect(controller.getActiveTarget()).toEqual({ kind: "root" });

		// InteractiveMode submits the @root prompt and clears the editor afterwards.
		editor.setText("");

		// Switching away from Root while editor is still untouched after @root must NOT delete the earlier saved Root draft.
		await controller.switchTarget({ kind: "bot", agentId: "bot-a" });
		expect(editor.getText()).toBe("");

		// Returning normally to Root restores the saved draft.
		await controller.switchTarget({ kind: "root" });
		expect(editor.getExpandedText()).toBe("unsent root work");

		// If the user explicitly edits Root after an @root return, the new draft supersedes the old one.
		await controller.switchTarget({ kind: "bot", agentId: "bot-a" });
		editor.setText("@root second check");
		await controller.tryInterceptSubmission("@root second check");
		editor.setText("replacement root work");
		await controller.switchTarget({ kind: "bot", agentId: "bot-a" });
		await controller.switchTarget({ kind: "root" });
		expect(editor.getExpandedText()).toBe("replacement root work");
	});

	it("clones undoStack on capture/restore and preserves mid-switch edits and pastes made during a delayed Root history load", async () => {
		let blockNextRootRender = true;
		let resolveRootHistory: (() => void) | undefined;
		const { editor, controller } = setupHarness({
			renderRootConversation: async () => {
				if (!blockNextRootRender) return;
				blockNextRootRender = false;
				await new Promise<void>((resolve) => {
					resolveRootHistory = resolve;
				});
			},
		});

		// Verify undoStack snapshot isolation (mutating live editor does not mutate a captured draft's undoState).
		editor.setText("root base");
		const snapshot = captureEditorDraft(editor);
		editor.insertTextAtCursor(" extra");
		const snapshotAfterExtra = captureEditorDraft(editor);
		expect((snapshot.undoState as { length: number }).length).toBeLessThan(
			(snapshotAfterExtra.undoState as { length: number }).length,
		);
		editor.setText("root base");

		await controller.switchTarget({ kind: "bot", agentId: "bot-a" });
		editor.setText("bot unsent");

		// Start async switch back to Root; custody swaps synchronously before renderRootConversation resolves.
		const switchPromise = controller.switchTarget({ kind: "root" });
		expect(controller.getActiveTarget()).toEqual({ kind: "root" });
		expect(editor.getExpandedText()).toBe("root base");

		// User edits and pastes into Root BEFORE delayed history render finishes.
		editor.insertTextAtCursor(" ");
		editor.pasteText("pasted-token");
		editor.insertTextAtCursor(" done");
		const midSwitchText = editor.getExpandedText();
		expect(midSwitchText).toBe("root base pasted-token done");

		// Pressing Enter while history is pending routes to Root (not bot-a).
		expect(controller.tryInterceptSubmission(midSwitchText)).toBe(false);

		await vi.waitFor(() => expect(resolveRootHistory).toBeTypeOf("function"));
		resolveRootHistory?.();
		await switchPromise;

		// Resolving history MUST NOT discard or overwrite edits/pastes made during the await.
		expect(editor.getExpandedText()).toBe("root base pasted-token done");
		expect(editor.getPastedRanges()).toEqual([{ start: "root base ".length, end: "root base pasted-token".length }]);

		// Switching away and back preserves both targets' buffers independently.
		await controller.switchTarget({ kind: "bot", agentId: "bot-a" });
		expect(editor.getExpandedText()).toBe("bot unsent");
		await controller.switchTarget({ kind: "root" });
		expect(editor.getExpandedText()).toBe("root base pasted-token done");
	});

	it("does not overwrite restored Root draft or post-switch edits when a deferred bot send completes (M5)", async () => {
		let resolveBotSend!: (value: { delivered: boolean; incarnation: number }) => void;
		const { editor, controller } = setupHarness({
			sendBot: () =>
				new Promise((resolve) => {
					resolveBotSend = resolve;
				}),
		});
		const router = new EditorSubmitRouter(
			{ botTeamChat: controller, editor } as unknown as EditorSubmitHost,
			{} as SlashCommandController,
			{ hasQueuedMessages: () => false } as unknown as QueuedMessageController,
		);

		editor.setText("root unsent");
		await controller.switchTarget({ kind: "bot", agentId: "bot-a" });

		// Simulate Editor Enter clearing the originating buffer before router.route runs, then start deferred bot send.
		editor.setText("");
		const routePromise = router.route("ping bot");
		await vi.waitFor(() => expect(resolveBotSend).toBeTypeOf("function"));

		// Switch back to Root while the bot send is still pending, then edit & paste into Root.
		await controller.switchTarget({ kind: "root" });
		expect(editor.getExpandedText()).toBe("root unsent");
		editor.insertTextAtCursor(" ");
		editor.pasteText("after-switch");
		const expectedText = "root unsent after-switch";

		// Resolving the deferred bot send must NOT clear or overwrite Root's restored draft + post-switch paste.
		resolveBotSend({ delivered: true, incarnation: 1 });
		await routePromise;
		expect(editor.getExpandedText()).toBe(expectedText);
		expect(editor.getPastedRanges()).toEqual([{ start: "root unsent ".length, end: expectedText.length }]);
	});

	it("scopes draft custody to persistent chat incarnation so recreated team handles start empty (M6)", async () => {
		const { store, editor, controller } = setupHarness();
		store.upsertTeam({ teamId: "squad", memberAgentIds: ["bot-a"] });

		// Leave unsent text + paste in squad incarnation #1 and switch back to Root.
		await controller.switchTarget({ kind: "team", teamId: "squad" });
		editor.setText("old team draft");
		await controller.switchTarget({ kind: "root" });

		// Live same-incarnation switch still restores the saved team draft.
		await controller.switchTarget({ kind: "team", teamId: "squad" });
		expect(editor.getExpandedText()).toBe("old team draft");
		await controller.switchTarget({ kind: "root" });

		// Delete squad and recreate it under the same handle with new members.
		await controller.handleTargetCommand("team", "delete squad");
		store.upsertTeam({ teamId: "squad", memberAgentIds: ["bot-b"] });

		// Recreated team starts empty instead of restoring incarnation #1's stale draft.
		await controller.switchTarget({ kind: "team", teamId: "squad" });
		expect(editor.getExpandedText()).toBe("");

		// New incarnation preserves its own draft normally.
		editor.setText("new team draft");
		await controller.switchTarget({ kind: "root" });
		await controller.switchTarget({ kind: "team", teamId: "squad" });
		expect(editor.getExpandedText()).toBe("new team draft");
	});
});
