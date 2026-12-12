import { Container } from "@caupulican/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { ActiveChatTarget } from "../src/core/delegation/persistent-bot-team-store.ts";
import type { PersistentBotView } from "../src/core/delegation/persistent-bot-view-state.ts";
import { interruptActiveChatTarget } from "../src/modes/interactive/bot-chat-escape.ts";
import type { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { type EditorSubmitHost, EditorSubmitRouter } from "../src/modes/interactive/editor-submit-router.ts";
import {
	InteractiveEventController,
	type InteractiveEventPort,
} from "../src/modes/interactive/interactive-event-controller.ts";
import { type KeyHandlersHost, setupKeyHandlers } from "../src/modes/interactive/key-handlers.ts";
import type { QueuedMessageController } from "../src/modes/interactive/queued-message-controller.ts";
import { RuntimeStatusController } from "../src/modes/interactive/runtime-status-controller.ts";
import type { SlashCommandController } from "../src/modes/interactive/slash-command-controller.ts";

const rootTarget = { kind: "root" } as const;
const botTarget = { kind: "bot", agentId: "helper" } as const;
const teamTarget = { kind: "team", teamId: "helpers" } as const;

function bot(state: PersistentBotView["state"], fields: Partial<PersistentBotView> = {}): PersistentBotView {
	return {
		agentId: "helper",
		displayName: "Helper",
		provider: "test",
		modelId: "model",
		modelRef: "test/model",
		state,
		teamIds: [],
		persistent: true,
		controllable: true,
		updatedAt: "2026-12-04T00:00:00.000Z",
		...fields,
	};
}

function setup(target: ActiveChatTarget, roster: PersistentBotView[] = []) {
	const calls: string[] = [];
	const actions = new Map<string, () => void>();
	const editor = {
		getText: vi.fn(() => ""),
		setText: vi.fn(() => {
			calls.push("clear draft");
		}),
		onAction: (name: string, handler: () => void) => {
			actions.set(name, handler);
		},
	} as unknown as CustomEditor;
	const session = {
		isCompacting: true,
		isRetrying: true,
		isStreaming: true,
		isPreparingSubmission: true,
		isBashRunning: true,
		abortCompaction: vi.fn(() => calls.push("compaction")),
		abortBranchSummary: vi.fn(() => calls.push("summary")),
		abortRetry: vi.fn(() => calls.push("retry")),
		abort: vi.fn(async (_reason: string) => {
			calls.push("preparing");
		}),
		abortBash: vi.fn(() => calls.push("bash")),
		backgroundRunningToolCalls: vi.fn(() => 1),
	};
	const botHost = {
		session: {
			listPersistentBots: vi.fn(() => roster),
			stopPersistentBot: vi.fn(() => ({ stopped: true, detail: "Stopped Helper." })),
		},
		botTeamChat: {
			getActiveTarget: vi.fn(() => target),
			refreshActiveChatView: vi.fn(async () => {}),
		},
		showStatus: vi.fn(),
		showWarning: vi.fn(),
	} satisfies Parameters<typeof interruptActiveChatTarget>[0];
	let settled: Promise<void> | undefined;
	const host = {
		defaultEditor: editor,
		editor,
		ui: {} as KeyHandlersHost["ui"],
		session,
		settingsManager: { getDoubleEscapeAction: vi.fn<() => "tree" | "fork" | "none">(() => "tree") },
		isRootChatActive: () => target.kind === "root",
		interruptActiveChatTarget: () => {
			settled = interruptActiveChatTarget(botHost);
		},
		isBashMode: false as boolean,
		lastEscapeTime: 0,
		restoreQueuedMessagesToEditor: vi.fn((_options?: { abort?: boolean }) => {
			calls.push("streaming");
			return 1;
		}),
		updateEditorBorderColor: vi.fn(() => calls.push("editor border")),
		showTreeSelector: vi.fn(() => calls.push("tree")),
		showUserMessageSelector: vi.fn(() => calls.push("fork")),
		handleCtrlC: vi.fn(),
		handleCtrlD: vi.fn(),
		handleCtrlZ: vi.fn(),
		cycleThinkingLevel: vi.fn(),
		cycleModel: vi.fn(async () => {}),
		handleDebugCommand: vi.fn(),
		showModelSelector: vi.fn(async () => {}),
		loadTuiHistoryOnDemand: vi.fn(),
		toggleToolOutputExpansion: vi.fn(),
		showTranscriptPager: vi.fn(),
		toggleAgentsOverlay: vi.fn(),
		toggleThinkingBlockVisibility: vi.fn(async () => {}),
		openExternalEditor: vi.fn(async () => {}),
		handleFollowUp: vi.fn(async () => {}),
		handleDequeue: vi.fn(),
		handleCopyCommand: vi.fn(async () => {}),
		handleClearCommand: vi.fn(async () => {}),
		showSessionSelector: vi.fn(),
		handleClipboardImagePaste: vi.fn(async () => {}),
	} satisfies KeyHandlersHost;
	setupKeyHandlers(host);
	return { actions, botHost, calls, editor, host, pressEscape: editor.onEscape!, settled: () => settled };
}

describe("target-aware Escape", () => {
	it("runs the root cancellation handlers in precedence order", () => {
		const { calls, host, pressEscape } = setup(rootTarget);
		const time = vi.spyOn(Date, "now").mockReturnValue(1_000);
		try {
			host.isBashMode = true;
			pressEscape();
			host.session.isCompacting = false;
			pressEscape();
			host.session.isRetrying = false;
			pressEscape();
			host.session.isStreaming = false;
			pressEscape();
			host.session.isPreparingSubmission = false;
			pressEscape();
			host.session.isBashRunning = false;
			pressEscape();
			expect(calls).toEqual([
				"compaction",
				"summary",
				"retry",
				"streaming",
				"preparing",
				"bash",
				"clear draft",
				"editor border",
			]);
			expect(host.restoreQueuedMessagesToEditor).toHaveBeenCalledWith({ abort: true });
			expect(host.session.abort).toHaveBeenCalledWith("user interrupt");
			expect(host.isBashMode).toBe(false);
			pressEscape();
			expect(host.showTreeSelector).not.toHaveBeenCalled();
			pressEscape();
			expect(host.showTreeSelector).toHaveBeenCalledOnce();
		} finally {
			time.mockRestore();
		}
	});

	it.each(["running", "queued"] as const)(
		"stops only the selected %s bot and reports after refreshing",
		async (state) => {
			const { botHost, calls, pressEscape, settled } = setup(botTarget, [bot(state)]);
			const refresh = Promise.withResolvers<void>();
			botHost.botTeamChat.refreshActiveChatView.mockReturnValueOnce(refresh.promise);
			pressEscape();
			expect(botHost.session.stopPersistentBot).toHaveBeenCalledExactlyOnceWith("helper");
			expect(botHost.botTeamChat.refreshActiveChatView).toHaveBeenCalledOnce();
			expect(botHost.showStatus).not.toHaveBeenCalled();
			expect(botHost.showWarning).not.toHaveBeenCalled();
			expect(calls).toEqual([]);
			refresh.resolve();
			await settled();
			expect(botHost.showStatus).toHaveBeenCalledExactlyOnceWith("Stopped Helper.");
		},
	);

	it.each([
		bot("idle"),
		bot("awaiting_parent"),
		bot("failed"),
		bot("retired"),
		bot("offline"),
		bot("running", { remote: true }),
	])("keeps an uninterruptible bot's $state state", async (selected) => {
		const { botHost, calls, pressEscape, settled } = setup(botTarget, [selected]);
		pressEscape();
		await settled();
		expect(botHost.session.stopPersistentBot).not.toHaveBeenCalled();
		expect(botHost.botTeamChat.refreshActiveChatView).not.toHaveBeenCalled();
		expect(calls).toEqual([]);
	});

	it("lets an idle local leader stop its active delegated work", async () => {
		const { botHost, calls, pressEscape, settled } = setup(botTarget, [
			bot("idle", { leader: true }),
			bot("running", { agentId: "child", createdBy: "helper" }),
		]);
		pressEscape();
		await settled();
		expect(botHost.session.stopPersistentBot).toHaveBeenCalledExactlyOnceWith("helper");
		expect(calls).toEqual([]);
	});

	it.each(["awaiting_parent", "failed", "retired", "offline"] as const)(
		"does not stop a %s leader even if a child still has work",
		async (state) => {
			const { botHost, calls, pressEscape, settled } = setup(botTarget, [
				bot(state, { leader: true }),
				bot("running", { agentId: "child", createdBy: "helper" }),
			]);
			pressEscape();
			await settled();
			expect(botHost.session.stopPersistentBot).not.toHaveBeenCalled();
			expect(calls).toEqual([]);
		},
	);

	it("does not post bot stop feedback into a chat selected during refresh", async () => {
		const { botHost, pressEscape, settled } = setup(botTarget, [bot("running")]);
		const refresh = Promise.withResolvers<void>();
		botHost.botTeamChat.refreshActiveChatView.mockReturnValueOnce(refresh.promise);
		pressEscape();
		botHost.botTeamChat.getActiveTarget.mockReturnValue(rootTarget);
		refresh.resolve();
		await settled();
		expect(botHost.showStatus).not.toHaveBeenCalled();
		expect(botHost.showWarning).not.toHaveBeenCalled();
	});

	it("reports a refresh error on the selected bot chat", async () => {
		const { botHost, pressEscape, settled } = setup(botTarget, [bot("running")]);
		botHost.botTeamChat.refreshActiveChatView.mockRejectedValueOnce(new Error("Cannot refresh the bot."));
		pressEscape();
		await settled();
		expect(botHost.showStatus).not.toHaveBeenCalled();
		expect(botHost.showWarning).toHaveBeenCalledExactlyOnceWith("Cannot refresh the bot.");
	});

	it("keeps running team members and the root untouched", async () => {
		const { botHost, calls, pressEscape, settled } = setup(teamTarget, [bot("running")]);
		pressEscape();
		await settled();
		expect(botHost.session.stopPersistentBot).not.toHaveBeenCalled();
		expect(calls).toEqual([]);
	});

	it("clears a bash draft on a bot tab before interrupting", () => {
		const { botHost, calls, editor, host, pressEscape } = setup(botTarget, [bot("running")]);
		host.isBashMode = true;
		pressEscape();
		expect(editor.setText).toHaveBeenCalledExactlyOnceWith("");
		expect(host.isBashMode).toBe(false);
		expect(botHost.session.stopPersistentBot).not.toHaveBeenCalled();
		expect(calls).toEqual(["clear draft", "editor border"]);
	});

	it.each([
		{ target: botTarget, action: "tree" },
		{ target: botTarget, action: "fork" },
		{ target: teamTarget, action: "tree" },
		{ target: teamTarget, action: "fork" },
	] as const)("keeps double-Escape on $target.kind from opening root $action", async ({ target, action }) => {
		const { calls, host, pressEscape, settled } = setup(target);
		host.session.isCompacting = false;
		host.session.isRetrying = false;
		host.session.isStreaming = false;
		host.session.isPreparingSubmission = false;
		host.session.isBashRunning = false;
		host.settingsManager.getDoubleEscapeAction.mockReturnValue(action);
		const time = vi.spyOn(Date, "now").mockReturnValue(1_000);
		try {
			pressEscape();
			pressEscape();
			await settled();
			expect(calls).toEqual([]);
			expect(host.lastEscapeTime).toBe(0);
		} finally {
			time.mockRestore();
		}
	});
});

describe("other editor gestures", () => {
	it("keeps root queue and tool actions scoped to the root editor", () => {
		const { actions, editor, host } = setup(botTarget);
		expect(editor.onBackgroundTool?.()).toBe(false);
		expect(editor.onRecallQueued?.()).toBe(false);
		actions.get("app.message.followUp")?.();
		actions.get("app.message.dequeue")?.();
		expect(host.session.backgroundRunningToolCalls).not.toHaveBeenCalled();
		expect(host.restoreQueuedMessagesToEditor).not.toHaveBeenCalled();
		expect(host.handleFollowUp).not.toHaveBeenCalled();
		expect(host.handleDequeue).not.toHaveBeenCalled();

		const root = setup(rootTarget);
		expect(root.editor.onBackgroundTool?.()).toBe(true);
		expect(root.editor.onRecallQueued?.()).toBe(true);
		root.actions.get("app.message.followUp")?.();
		root.actions.get("app.message.dequeue")?.();
		expect(root.host.handleFollowUp).toHaveBeenCalledOnce();
		expect(root.host.handleDequeue).toHaveBeenCalledOnce();
	});

	it.each([botTarget, teamTarget])("does not send the root queue on empty Enter on a $kind tab", async () => {
		const getSessionWorkState = vi.fn(() => ({ foregroundBusy: true }));
		const host = {
			botTeamChat: { isRootChatActive: () => false },
			session: { getSessionWorkState, isStreaming: true, isRetrying: true },
		} as unknown as EditorSubmitHost;
		const queue = { hasQueuedMessages: vi.fn(() => true), sendQueuedMessagesNow: vi.fn(async () => {}) };
		const router = new EditorSubmitRouter(
			host,
			{} as SlashCommandController,
			queue as unknown as QueuedMessageController,
		);
		await router.route("   ");
		expect(getSessionWorkState).not.toHaveBeenCalled();
		expect(queue.sendQueuedMessagesNow).not.toHaveBeenCalled();
	});
});

describe("interactive event escape ownership", () => {
	it("leaves the installed handler in place across compaction and auto-retry events", async () => {
		const { editor, host, pressEscape } = setup(rootTarget);
		const ui = { requestRender: vi.fn() } as unknown as InteractiveEventPort["ui"];
		const statusContainer = new Container();
		const runtimeStatus = new RuntimeStatusController({
			ui,
			statusContainer,
			activityLane: undefined,
			hasHumanAudience: false,
			isStreaming: () => host.session.isStreaming,
			isThinkingHidden: () => false,
		});
		runtimeStatus.setWorkingIndicator({ frames: [] });
		const port = {
			defaultEditor: editor,
			footer: { invalidate: vi.fn() },
			ui,
			getSession: () => host.session,
			getSettings: () => ({ getShowTerminalProgress: () => false }),
			isInitialized: () => true,
			runtimeStatus,
			flushCompactionQueue: vi.fn(async () => {}),
		} as unknown as InteractiveEventPort;
		const controller = new InteractiveEventController(port);
		await controller.handle({ type: "compaction_start", reason: "overflow" });
		expect(statusContainer.children).toHaveLength(0);
		expect(runtimeStatus.loadingAnimation).toBeUndefined();
		expect(editor.onEscape).toBe(pressEscape);
		await controller.handle({
			type: "compaction_end",
			reason: "overflow",
			result: undefined,
			aborted: true,
			willRetry: false,
		});
		expect(editor.onEscape).toBe(pressEscape);
		vi.useFakeTimers();
		try {
			await controller.handle({
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 3,
				delayMs: 5_000,
				errorMessage: "Temporary.",
			});
			expect(editor.onEscape).toBe(pressEscape);
			await controller.handle({ type: "auto_retry_end", attempt: 1, success: true });
			expect(editor.onEscape).toBe(pressEscape);
		} finally {
			vi.useRealTimers();
		}
	});
});
