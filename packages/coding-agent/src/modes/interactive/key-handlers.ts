/**
 * Editor/global key-handler wiring extracted from interactive-mode.
 *
 * `setupKeyHandlers` installs the escape/action/ctrl-D/change/paste/recall
 * callbacks on the default editor (and the global debug handler on the TUI),
 * each delegating to a host method or toggling the bash-mode/last-escape state.
 * It runs once at init through a wide `KeyHandlersHost` seam; interactive-mode
 * keeps a thin wrapper.
 */

import type { EditorComponent, TUI } from "@caupulican/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import { isForegroundTurnLive } from "../../kernel/slash-commands.ts";
import { keyText } from "../../presentation/keybinding-hints.ts";
import type { CustomEditor } from "./components/custom-editor.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface KeyHandlersSettingsSource {
	getDoubleEscapeAction(): "fork" | "tree" | "none";
}

export interface KeyHandlersHost {
	readonly defaultEditor: CustomEditor;
	readonly editor: EditorComponent;
	readonly ui: TUI;
	readonly session: Pick<
		AgentSession,
		| "isCompacting"
		| "abortCompaction"
		| "abortBranchSummary"
		| "isRetrying"
		| "abortRetry"
		| "isStreaming"
		| "isPreparingSubmission"
		| "abort"
		| "isBashRunning"
		| "abortBash"
		| "backgroundRunningToolCalls"
	> &
		Partial<Pick<AgentSession, "getForegroundActivity">>;
	readonly settingsManager: Pick<KeyHandlersSettingsSource, "getDoubleEscapeAction">;
	showWarning?(message: string): void;
	isBashMode: boolean;
	lastEscapeTime: number;
	isRootChatActive(): boolean;
	interruptActiveChatTarget(): void;
	restoreQueuedMessagesToEditor(options?: { abort?: boolean; currentText?: string }): number;
	updateEditorBorderColor(): void;
	showTreeSelector(initialSelectedId?: string): void;
	showUserMessageSelector(newSessionName?: string): void;
	handleCtrlC(): void;
	handleCtrlD(): void;
	handleCtrlZ(): void;
	cycleThinkingLevel(): void;
	cycleModel(direction: "forward" | "backward"): Promise<void>;
	handleDebugCommand(): void;
	showModelSelector(initialSearchInput?: string): Promise<void>;
	loadTuiHistoryOnDemand(): void;
	toggleToolOutputExpansion(): void;
	showTranscriptPager(): void;
	toggleAgentsOverlay(): void;
	showBotTeamSelector?(): void;
	toggleThinkingBlockVisibility(): Promise<void>;
	openExternalEditor(): Promise<void>;
	handleFollowUp(): Promise<void>;
	handleDequeue(): void;
	handleCopyCommand(): Promise<void>;
	handleClearCommand(newSessionName?: string): Promise<void>;
	showSessionSelector(): void;
	handleClipboardImagePaste(): Promise<void>;
}

export function setupKeyHandlers(host: KeyHandlersHost): void {
	const clearBashDraft = () => {
		host.editor.setText("");
		host.isBashMode = false;
		host.updateEditorBorderColor();
	};
	const runWhenIdle = (command: string, action: () => void) => {
		if (isForegroundTurnLive(host.session)) {
			host.showWarning?.(interfaceText().interactive.foregroundBusy(command, keyText("app.interrupt")));
			return;
		}
		action();
	};
	// Set up handlers on defaultEditor - they use host.editor for text access
	// so they work correctly regardless of which editor is active
	host.defaultEditor.onEscape = () => {
		if (!host.isRootChatActive()) {
			host.lastEscapeTime = 0;
			if (host.isBashMode) clearBashDraft();
			else host.interruptActiveChatTarget();
			return;
		}
		if (host.session.isCompacting) {
			host.session.abortCompaction();
			host.session.abortBranchSummary();
		} else if (host.session.isRetrying) {
			host.session.abortRetry();
		} else if (host.session.isStreaming) {
			host.restoreQueuedMessagesToEditor({ abort: true });
		} else if (host.session.isPreparingSubmission) {
			// Routing or System One is still preparing the turn: the interrupt cancels the submission.
			void host.session.abort("user interrupt");
		} else if (host.session.isBashRunning) {
			host.session.abortBash();
		} else if (host.isBashMode) {
			clearBashDraft();
		} else if (!host.editor.getText().trim()) {
			// Double-escape with empty editor triggers /tree, /fork, or nothing based on setting
			const action = host.settingsManager.getDoubleEscapeAction();
			if (action !== "none") {
				const now = Date.now();
				if (host.lastEscapeTime !== 0 && now - host.lastEscapeTime < 500) {
					if (action === "tree") {
						host.showTreeSelector();
					} else {
						runWhenIdle("fork", () => host.showUserMessageSelector());
					}
					host.lastEscapeTime = 0;
				} else {
					host.lastEscapeTime = now;
				}
			}
		}
	};

	// Register app action handlers
	host.defaultEditor.onAction("app.clear", () => host.handleCtrlC());
	host.defaultEditor.onCtrlD = () => host.handleCtrlD();
	host.defaultEditor.onAction("app.suspend", () => host.handleCtrlZ());
	host.defaultEditor.onAction("app.thinking.cycle", () => host.cycleThinkingLevel());
	host.defaultEditor.onAction("app.model.cycleForward", () => host.cycleModel("forward"));
	host.defaultEditor.onAction("app.model.cycleBackward", () => host.cycleModel("backward"));

	// Global debug handler on TUI (works regardless of focus)
	host.ui.onDebug = () => host.handleDebugCommand();
	host.defaultEditor.onAction("app.model.select", () => void host.showModelSelector());
	host.defaultEditor.onAction("app.tools.expand", () => host.toggleToolOutputExpansion());
	host.defaultEditor.onAction("app.history.load", () => host.loadTuiHistoryOnDemand());
	host.defaultEditor.onBackgroundTool = () => host.isRootChatActive() && host.session.backgroundRunningToolCalls() > 0;
	host.defaultEditor.onAction("app.transcript.open", () => host.showTranscriptPager());
	host.defaultEditor.onAction("app.agents.open", () => host.toggleAgentsOverlay());
	host.defaultEditor.onAction("app.chat.switch", () => host.showBotTeamSelector?.());
	host.defaultEditor.onAction("app.thinking.toggle", () => void host.toggleThinkingBlockVisibility());
	host.defaultEditor.onAction("app.editor.external", () => host.openExternalEditor());
	host.defaultEditor.onAction("app.message.followUp", () => {
		if (host.isRootChatActive()) void host.handleFollowUp();
	});
	host.defaultEditor.onAction("app.message.dequeue", () => {
		if (host.isRootChatActive()) host.handleDequeue();
	});
	host.defaultEditor.onAction("app.message.copy", () => void host.handleCopyCommand());
	// Plain Up arrow on an empty editor recalls queued messages for editing
	// before history navigation. Many terminals (e.g. Windows Terminal) swallow
	// the alt-chord bindings, so the queue must be reachable without them.
	host.defaultEditor.onRecallQueued = () => host.isRootChatActive() && host.restoreQueuedMessagesToEditor() > 0;
	host.defaultEditor.onAction("app.session.new", () => runWhenIdle("new", () => void host.handleClearCommand()));
	host.defaultEditor.onAction("app.session.tree", () => host.showTreeSelector());
	host.defaultEditor.onAction("app.session.fork", () => runWhenIdle("fork", () => host.showUserMessageSelector()));
	host.defaultEditor.onAction("app.session.resume", () => runWhenIdle("resume", () => host.showSessionSelector()));

	host.defaultEditor.onChangeSummary = ({ firstNonWhitespace }) => {
		const wasBashMode = host.isBashMode;
		host.isBashMode = firstNonWhitespace === "!";
		if (wasBashMode !== host.isBashMode) {
			host.updateEditorBorderColor();
		}
	};

	// Handle the configurable platform paste chord (Ctrl+V on Unix, Alt+V on Windows).
	host.defaultEditor.onPasteImage = () => {
		host.handleClipboardImagePaste();
	};
}
