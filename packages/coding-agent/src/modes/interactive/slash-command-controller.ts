/**
 * Slash-command handlers for the interactive mode: the body of each `/command` the editor routes, the operator
 * command hosts those bodies use, the shortcut window, and the reload and extension-refresh paths. The mode builds the
 * SlashCommandHost port; the editor submit router calls these methods in its ordered dispatch.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { EditorComponent, MarkdownTheme } from "@caupulican/pi-tui";
import { type Component, Container, type Loader, type OverlayHandle, Spacer, Text, type TUI } from "@caupulican/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import type { EdgeClass } from "../../core/autonomy/edge-policy.ts";
import {
	DEFAULT_GOAL_CONTINUE_MAX_STALL_TURNS,
	DEFAULT_GOAL_CONTINUE_MAX_TURNS,
	DEFAULT_GOAL_CONTINUE_MAX_WALL_CLOCK_MINUTES,
	MAX_GOAL_CONTINUE_MAX_STALL_TURNS,
	MAX_GOAL_CONTINUE_MAX_TURNS,
	MAX_GOAL_CONTINUE_MAX_WALL_CLOCK_MINUTES,
} from "../../core/goals/goal-continuation-defaults.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import type { ManagedMemoryTarget } from "../../core/memory/providers/file-store.ts";
import { recordLessonCandidate } from "../../core/proof/lesson-candidates.ts";
import { getSharedAccountUsageMonitor } from "../../core/provider-admission/account-usage-monitor.ts";
import type { MemorySystem } from "../../core/settings/settings-schema.ts";
import { isForegroundTurnLive } from "../../core/slash-commands.ts";
import type { SessionManager } from "../../kernel/node.ts";
import { keyText, primaryKeyText } from "../../presentation/keybinding-hints.ts";
import { theme } from "../../presentation/theme-model.ts";
import type { ActivityLaneComponent } from "./components/activity-lane.ts";
import type { BashExecutionComponent } from "./components/bash-execution.ts";
import { DynamicBorder } from "./components/dynamic-border.ts";
import type { FooterComponent } from "./components/footer.ts";
import { showInspectionOverlay } from "./components/inspection-overlay.ts";
import { type ShortcutSection, ShortcutsWindow } from "./components/shortcuts-window.ts";
import { TreeSelectorComponent } from "./components/tree-selector.ts";
import * as configBackup from "./config-backup.ts";
import type { EditorOverlayHost } from "./editor-overlay-host.ts";
import type { ExtensionUiHost } from "./extension-ui-host.ts";
import type { InteractiveLayout } from "./interactive-layout.ts";
import type { LoadedResourcesViewOptions } from "./loaded-resources-view.ts";
import { handlePeerCommand } from "./peer-command.ts";
import type { ProfileMenuController } from "./profile-menu-controller.ts";
import * as reportCommands from "./report-commands.ts";
import * as resourceShellCommands from "./resource-shell-commands.ts";
import { SecretMenuController } from "./secret-menu-controller.ts";
import * as sessionFlows from "./session-flow-commands.ts";
import * as sessionIoCommands from "./session-io-commands.ts";
import { replaceSession, type SessionReplacementHost } from "./session-replacement-errors.ts";
import { handleSoulCommand } from "./soul-command.ts";
import { handleSystemPromptCommand } from "./system-prompt-command.ts";
import * as usageCommands from "./usage-commands.ts";

export interface SlashCommandHost extends SessionReplacementHost {
	readonly runtimeHost: AgentSessionRuntime;
	readonly session: AgentSession;
	readonly sessionManager: SessionManager;
	readonly settingsManager: AgentSessionRuntime["services"]["settingsManager"];
	readonly modelRegistry: AgentSessionRuntime["services"]["modelRegistry"];
	readonly extensionRunner: AgentSessionRuntime["extensionRunner"];
	readonly ui: TUI;
	readonly chatContainer: Container;
	readonly statusContainer: Container;
	readonly editorContainer: Container;
	readonly pendingMessagesContainer: Container;
	readonly editor: EditorComponent;
	readonly footer: FooterComponent;
	readonly overlayHost: EditorOverlayHost;
	readonly keybindings: KeybindingsManager;
	readonly extensionUiHost: ExtensionUiHost;
	readonly profileMenu: ProfileMenuController;
	readonly layout: InteractiveLayout;
	readonly activityLane: ActivityLaneComponent | undefined;
	readonly hasHumanAudience: boolean;
	loadingAnimation: Loader | undefined;
	pendingBashComponents: BashExecutionComponent[];
	showWarning(message: string): void;
	showSelector(
		create: (done: () => void) => { component: Component; focus: Component; onSuperseded?: () => void },
	): void;
	refreshActivityLane(options?: { replace?: boolean }): void;
	refreshAutonomyFooterStatus(): void;
	rebuildChatFromMessages(options?: { checkpointWhenDeferred?: boolean }): Promise<boolean>;
	refreshExtensionPresentation(source: "reload" | "live"): Promise<boolean>;
	showLoadedResources(options?: LoadedResourcesViewOptions): void;
	sessionFlowHost(): sessionFlows.SessionFlowHost;
	getMarkdownThemeWithSettings(): MarkdownTheme;
}

export class SlashCommandController {
	private readonly host: SlashCommandHost;
	private shortcutsHandle: OverlayHandle | undefined;

	constructor(host: SlashCommandHost) {
		this.host = host;
	}

	loadHost() {
		return {
			getLoadView: () => this.host.session.getProviderLoadView(),
			setEmergencyStop: (engaged: boolean, reason?: string) => this.host.session.setEmergencyStop(engaged, reason),
			...this.operatorCommandOutput(),
		};
	}

	verificationHost() {
		return {
			listVerificationFindings: () => this.host.session.listVerificationFindings(),
			waiveVerificationFindings: (ids: readonly string[] | "all", note: string) => {
				const closed = this.host.session.waiveVerificationFindings(ids, note);
				if (closed.length) this.host.refreshActivityLane();
				return closed;
			},
			...this.operatorCommandOutput(),
		};
	}

	edgeHost() {
		return {
			getEdgeGrants: () => this.host.session.getEdgeGrants(),
			grantEdge: async (edgeClass: EdgeClass, note?: string) => {
				this.host.session.grantEdge(edgeClass, "operator", note ? { note } : {});
				this.host.refreshActivityLane();
			},
			revokeEdge: async (edgeClass: EdgeClass) => {
				const revoked = this.host.session.revokeEdge(edgeClass);
				this.host.refreshActivityLane();
				return revoked;
			},
			...this.operatorCommandOutput(),
		};
	}

	/** The three ways an operator-only command speaks: a status row, an error row, or a block in the conversation. */
	operatorCommandOutput() {
		return {
			showStatus: (message: string) => this.host.showStatus(message),
			showError: (message: string) => this.host.showError(message),
			showText: (body: string) => {
				reportCommands.appendReport(this.host, body);
			},
		};
	}

	memoryCommandHost() {
		return {
			getTranscriptHistoryStatus: () => this.host.session.getTranscriptHistoryStatus(),
			getKnowledgeCollectionStatus: () => this.host.session.memoryOperator.getKnowledgeCollectionStatus(),
			memoryDriftReport: () => this.host.session.memoryOperator.memoryDriftReport(),
			memoryAcceptDrift: (target: ManagedMemoryTarget) => this.host.session.memoryOperator.memoryAcceptDrift(target),
			memoryRestoreManaged: (target: ManagedMemoryTarget) =>
				this.host.session.memoryOperator.memoryRestoreManaged(target),
			forgetHistorySession: (sessionId: string) => this.host.session.memoryOperator.forgetHistorySession(sessionId),
			repairHistoryForgetState: () => this.host.session.memoryOperator.repairHistoryForgetState(),
			getContinuousChatAccountingDiagnostic: () =>
				this.host.session.memoryOperator.getContinuousChatAccountingDiagnostic(),
			repairHistoryAccountingState: () => this.host.session.memoryOperator.repairHistoryAccountingState(),
			getMemorySystem: () => this.host.session.getMemorySystem(),
			setMemorySystem: (system: MemorySystem) => this.host.session.setMemorySystem(system),
			...this.operatorCommandOutput(),
		};
	}

	verifyHost() {
		return {
			getVerificationObligations: () => this.host.session.getVerificationObligations(),
			dismissVerificationObligations: async (ids: readonly string[], note?: string) => {
				const dismissed = await this.host.session.dismissVerificationObligations(ids, note);
				if (dismissed.length) this.host.refreshActivityLane();
				return dismissed;
			},
			...this.operatorCommandOutput(),
		};
	}

	handleSecretsCommand(): Promise<void> {
		if (!this.host.hasHumanAudience) {
			this.host.showWarning(interfaceText().commandController.commands.secretsNeedsTerminal);
			return Promise.resolve();
		}
		const controller = new SecretMenuController({
			manager: this.host.session.credentialManager,
			cwd: this.host.sessionManager.getCwd(),
		});
		return controller.open(this.host.extensionUiHost.createExtensionUIContext());
	}

	handleProfilesCommand(profileName?: string): Promise<void> {
		return this.host.profileMenu.handleProfilesCommand(profileName);
	}

	async handleModelCommand(searchTerm?: string): Promise<void> {
		await sessionFlows.handleModelCommand(this.host.sessionFlowHost(), searchTerm);
	}

	async handleThinkingCommand(arg?: string): Promise<void> {
		await sessionFlows.handleThinkingCommand(this.host.sessionFlowHost(), arg);
	}

	async handlePeerCommand(argsText = ""): Promise<void> {
		await handlePeerCommand(this.host, argsText);
	}

	/**
	 * Open the Models editor and resolve once it leaves the screen: "closed" when the operator
	 * closed it, "superseded" when another overlay took the slot first. The flow's own promise only
	 * covers mounting the selector, so the close signal is taken from the `done` callback the flow
	 * hands its component.
	 */
	async showModelsSelector(): Promise<"closed" | "superseded"> {
		const left = Promise.withResolvers<"closed" | "superseded">();
		const host = this.host.sessionFlowHost();
		host.showSelector = (create) => {
			this.host.showSelector((done) => {
				const selector = create(() => {
					done();
					left.resolve("closed");
				});
				return {
					...selector,
					onSuperseded: () => {
						left.resolve("superseded");
						selector.onSuperseded?.();
					},
				};
			});
		};
		const result = await sessionFlows.showModelsSelector(host);
		return result === "mounted" ? left.promise : result === "empty" ? "closed" : result;
	}

	handleCloneCommand(newSessionName?: string): Promise<void> {
		return sessionFlows.handleCloneCommand(this.host, newSessionName);
	}

	async handleReloadCommand(): Promise<void> {
		await this.handleReloadCommandWithResult();
	}

	/** Reload and report whether the previous runtime was replaced successfully. */
	async handleReloadCommandWithResult(): Promise<boolean> {
		if (this.host.session.isStreaming) {
			this.host.showWarning(interfaceText().commandController.commands.reloadWaitingForResponse);
			return false;
		}
		if (this.host.session.isCompacting) {
			this.host.showWarning(interfaceText().commandController.commands.reloadWaitingForCompaction);
			return false;
		}

		this.host.extensionUiHost.resetExtensionUI();

		const reloadBox = new Container();
		const borderColor = (s: string) => theme.fg("border", s);
		reloadBox.addChild(new DynamicBorder(borderColor));
		reloadBox.addChild(new Spacer(1));
		reloadBox.addChild(new Text(theme.fg("muted", interfaceText().commandController.commands.reloading), 1, 0));
		reloadBox.addChild(new Spacer(1));
		reloadBox.addChild(new DynamicBorder(borderColor));

		const previousEditor = this.host.editor;
		let reloadBoxActive = true;
		this.host.overlayHost.swap(reloadBox, {
			render: "sync",
			onUnmount: () => {
				reloadBoxActive = false;
			},
		});
		// Let the terminal paint the reload notice before CPU-heavy extension/theme
		// work begins. process.nextTick runs before I/O and can still make reloads
		// appear frozen.
		await new Promise((resolve) => setImmediate(resolve));

		const dismissReloadBox = (editor: Component) => {
			if (!reloadBoxActive) return;
			reloadBoxActive = false;
			this.host.overlayHost.swap(editor);
		};

		try {
			await this.host.session.reload();
			await this.host.refreshExtensionPresentation("reload");
			dismissReloadBox(this.host.editor as Component);
			this.host.showLoadedResources({
				force: false,
				showDiagnosticsWhenQuiet: true,
			});
			const modelsJsonError = this.host.modelRegistry.getError();
			if (modelsJsonError) {
				this.host.showError(interfaceText().commandController.commands.modelsJsonError(modelsJsonError));
			}
			this.host.showStatus(interfaceText().commandController.commands.reloaded);
			return true;
		} catch (error) {
			dismissReloadBox(previousEditor as Component);
			this.host.showError(
				interfaceText().commandController.commands.reloadFailed(
					error instanceof Error ? error.message : String(error),
				),
			);
			return false;
		}
	}

	/**
	 * Refresh UI after extensions are loaded/unloaded live.
	 * Performs the same refresh calls as handleReloadCommand but without the full reload.
	 */
	async refreshUIAfterExtensionsChanged(): Promise<void> {
		try {
			await this.host.refreshExtensionPresentation("live");
			this.host.footer.invalidate();
			this.host.ui.requestRender();
		} catch (error) {
			this.host.showError(
				interfaceText().commandController.commands.extensionRefreshFailed(
					error instanceof Error ? error.message : String(error),
				),
			);
		}
	}

	handleExportCommand(text: string): Promise<void> {
		return sessionIoCommands.handleExportCommand(this.host, text);
	}

	handleImportCommand(text: string): Promise<void> {
		return sessionIoCommands.handleImportCommand(this.host, text);
	}

	handleShareCommand(): Promise<void> {
		return sessionIoCommands.handleShareCommand({
			showError: (message) => this.host.showError(message),
			showStatus: (message) => this.host.showStatus(message),
			session: this.host.session,
			ui: this.host.ui,
			overlayHost: this.host.overlayHost,
			editor: this.host.editor,
		});
	}

	handleCopyCommand(): Promise<void> {
		return sessionIoCommands.handleCopyCommand({
			session: this.host.session,
			sessionManager: this.host.sessionManager,
			showError: (message) => this.host.showError(message),
			showStatus: (message) => this.host.showStatus(message),
			getSelectionText: () => {
				const activeOverlay = this.host.editorContainer.children[0];
				return activeOverlay instanceof TreeSelectorComponent
					? activeOverlay.getSelectedCopyText()
					: activeOverlay === this.host.editor
						? this.host.layout.workbench?.selectionText()
						: undefined;
			},
		});
	}

	handleNameCommand(text: string): Promise<void> {
		return sessionIoCommands.handleNameCommand(this.host, text);
	}

	parseGoalContinueCommand(
		text: string,
	):
		| { ok: true; maxTurns: number; maxStallTurns: number; maxWallClockMinutes: number }
		| { ok: false; error: string } {
		const usage = interfaceText().commandController.commands.goalContinueUsage;
		const parts = text.trim().split(/\s+/).slice(1);
		if (parts.length > 3) {
			return { ok: false, error: usage };
		}

		const parseBoundedInteger = (
			value: string | undefined,
			fallback: number,
			min: number,
			max: number,
		): number | undefined => {
			if (value === undefined || value.length === 0) return fallback;
			if (!/^\d+$/.test(value)) return undefined;
			const parsed = Number.parseInt(value, 10);
			if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return undefined;
			return parsed;
		};

		const maxTurns = parseBoundedInteger(parts[0], DEFAULT_GOAL_CONTINUE_MAX_TURNS, 0, MAX_GOAL_CONTINUE_MAX_TURNS);
		const maxStallTurns = parseBoundedInteger(
			parts[1],
			DEFAULT_GOAL_CONTINUE_MAX_STALL_TURNS,
			0,
			MAX_GOAL_CONTINUE_MAX_STALL_TURNS,
		);
		const maxWallClockMinutes = parseBoundedInteger(
			parts[2],
			DEFAULT_GOAL_CONTINUE_MAX_WALL_CLOCK_MINUTES,
			0,
			MAX_GOAL_CONTINUE_MAX_WALL_CLOCK_MINUTES,
		);
		if (maxTurns === undefined || maxStallTurns === undefined || maxWallClockMinutes === undefined) {
			return { ok: false, error: usage };
		}
		return { ok: true, maxTurns, maxStallTurns, maxWallClockMinutes };
	}

	async handleGoalCommand(text: string): Promise<void> {
		let statusMessage: string | undefined;
		await sessionFlows.handleGoalCommand(
			{
				session: this.host.session,
				promptForGoalEdit: (currentObjective) =>
					this.host.extensionUiHost.showExtensionEditor(
						interfaceText().commandController.commands.editGoalObjective,
						currentObjective,
					),
				recordLessonCandidate: (entry) =>
					recordLessonCandidate(
						this.host.runtimeHost.services.agentDir,
						{ ...entry, sessionId: this.host.sessionManager.getSessionId() },
						(message) => this.host.showWarning(message),
					),
				getMaxStallTurns: () => this.host.settingsManager?.getAutonomySettings().maxStallTurns ?? 20,
				showStatus: (message) => {
					statusMessage = message;
				},
				showError: (message) => this.host.showError(message),
				refreshAutonomyFooterStatus: () => this.host.refreshAutonomyFooterStatus(),
			},
			text,
		);
		this.host.refreshActivityLane?.();
		if (statusMessage) this.host.activityLane?.announce(statusMessage, "neutral");
	}

	/** The editor panel and status surface shared by the owner commands that edit text verbatim. */
	ownerTextCommandSurface() {
		return {
			promptForEdit: (title: string, prefill: string) =>
				this.host.extensionUiHost.showExtensionEditor(title, prefill, { exactText: true }),
			showStatus: (message: string) => this.host.showStatus(message),
			showError: (message: string) => this.host.showError(message),
		};
	}

	async handleSoulCommand(text: string): Promise<void> {
		await handleSoulCommand({ soul: this.host.session.soul, ...this.ownerTextCommandSurface() }, text);
	}

	async handleSystemPromptCommand(text: string): Promise<void> {
		await handleSystemPromptCommand(
			{ prompt: this.host.session.ownerSystemPrompt, ...this.ownerTextCommandSurface() },
			text,
		);
	}

	handleTaskCommand(text: string): void {
		let statusMessage: string | undefined;
		sessionFlows.handleTaskCommand(
			{
				session: this.host.session,
				showStatus: (message) => {
					statusMessage = message;
				},
				showError: (message) => this.host.showError(message),
			},
			text,
		);
		this.host.refreshActivityLane?.();
		const state = this.host.session.getTaskStepsStateSnapshot();
		if ((!state || state.steps.length === 0 || statusMessage?.startsWith("/task ")) && statusMessage) {
			this.host.activityLane?.announce(statusMessage, "neutral");
		}
	}

	async handleGoalContinueCommand(text: string): Promise<void> {
		await sessionFlows.handleGoalContinueCommand(
			{
				session: this.host.session,
				parseGoalContinueCommand: (t) => this.parseGoalContinueCommand(t),
				showStatus: (message) => this.host.activityLane?.announce(message),
				showError: (message) => this.host.showError(message),
				refreshAutonomyFooterStatus: () => this.host.refreshAutonomyFooterStatus(),
			},
			text,
		);
		this.host.refreshActivityLane?.();
	}

	handleSessionCommand(): void {
		if (isForegroundTurnLive(this.host.session)) {
			const innerWidth = Math.max(36, Math.min(96, Math.max(40, this.host.ui.terminal.columns - 8)) - 4);
			const parts: string[] = [];
			sessionFlows.handleSessionCommand({
				session: this.host.session,
				sessionManager: this.host.sessionManager,
				chatContainer: {
					addChild: (component) => {
						if (component instanceof Text) {
							parts.push(
								component
									.render(innerWidth)
									.map((line) => line.replace(/ +$/, ""))
									.join("\n"),
							);
						}
					},
				},
				ui: {
					requestRender: () => {
						if (parts.length) showInspectionOverlay(this.host.ui, "/session", parts.join("\n"));
					},
				},
			});
			return;
		}
		sessionFlows.handleSessionCommand({
			session: this.host.session,
			sessionManager: this.host.sessionManager,
			chatContainer: this.host.chatContainer,
			ui: this.host.ui,
		});
	}

	async handleSelfCompactNowCommand(): Promise<void> {
		try {
			const outcome = await this.host.session.selfCompactNow();
			if (outcome.kind === "refused")
				this.host.showError(interfaceText().commandController.commands.selfCompactionRefused(outcome.reason));
			else if (outcome.kind === "resumed")
				this.host.showStatus(
					interfaceText().commandController.commands.selfCompactionResumed(
						interfaceText().reports.formats.number(outcome.noteChars),
					),
				);
			else this.host.showStatus(interfaceText().commandController.commands.selfCompactionAsked);
		} catch (error) {
			this.host.showError(
				interfaceText().commandController.commands.selfCompactionFailed(
					error instanceof Error ? error.message : String(error),
				),
			);
		}
	}

	handleUsageCommand(): void {
		reportCommands.handleUsageCommand(this.host);
	}

	handleUsageMenuCommand(text: string): void {
		const registry = this.host.modelRegistry;
		usageCommands.handleUsageMenuCommand(
			{
				modelRegistry: registry,
				session: this.host.session,
				usageMonitor: getSharedAccountUsageMonitor(registry),
				ui: this.host.ui,
				showSelector: (create) => this.host.showSelector(create),
				showStatus: (message) => this.host.showStatus(message),
				showError: (message) => this.host.showError(message),
				requestRender: () => this.host.ui.requestRender(),
				terminalRows: () => this.host.ui.terminal.rows,
			},
			text,
		);
	}

	handleChangelogCommand(): void {
		reportCommands.handleChangelogCommand(this.host);
	}

	handleHotkeysCommand(): void {
		reportCommands.handleHotkeysCommand({
			extensionRunner: this.host.extensionRunner,
			keybindings: this.host.keybindings,
			showShortcuts: (sections) => this.showShortcutsWindow(sections),
		});
	}

	/** The shortcuts as a floating window over the conversation, closed by escape or the key that opened it. */
	showShortcutsWindow(sections: readonly ShortcutSection[]): void {
		this.shortcutsHandle?.hide();
		const window = new ShortcutsWindow({
			sections,
			viewportRows: () => this.host.ui.terminal.rows,
			closeLabel: primaryKeyText("app.shortcuts.show", this.host.keybindings),
			isCloseKey: (data) => this.host.keybindings.matches(data, "app.shortcuts.show"),
			requestRender: () => this.host.ui.requestRender(),
			onClose: () => this.shortcutsHandle?.hide(),
		});
		this.shortcutsHandle = this.host.ui.showOverlay(window, {
			anchor: "center",
			width: Math.min(92, Math.max(40, this.host.ui.terminal.columns - 8)),
			minWidth: 40,
			maxHeight: "85%",
			onRemove: () => {
				this.shortcutsHandle = undefined;
			},
		});
	}

	async handleClearCommand(newSessionName?: string): Promise<void> {
		await replaceSession(this.host, {
			replace: () => this.host.runtimeHost.newSession(),
			committed: async () => {
				if (newSessionName) await this.host.session.setSessionNameAsync(newSessionName);
				const words = interfaceText().commandController.commands;
				const label = newSessionName ? words.newSessionNamed(newSessionName) : words.newSession;
				reportCommands.appendReport(this.host, new Text(theme.fg("accent", label), 1, 1));
			},
			failed: interfaceText().commandController.commands.createSessionFailed,
		});
	}

	copyResourcesRecursively(
		src: string,
		dest: string,
		force: boolean,
		stats: { installed: string[]; skipped: string[] },
	): void {
		if (!fs.existsSync(src)) return;

		const entries = fs.readdirSync(src, { withFileTypes: true });
		fs.mkdirSync(dest, { recursive: true });

		for (const entry of entries) {
			const srcPath = path.join(src, entry.name);
			const destPath = path.join(dest, entry.name);

			if (entry.isDirectory()) {
				this.copyResourcesRecursively(srcPath, destPath, force, stats);
			} else if (entry.isFile()) {
				if (fs.existsSync(destPath) && !force) {
					stats.skipped.push(destPath);
				} else {
					fs.copyFileSync(srcPath, destPath);
					stats.installed.push(destPath);
				}
			}
		}
	}

	handleInstallResourcesCommand(argsString: string): Promise<void> {
		return resourceShellCommands.handleInstallResourcesCommand(
			{
				settingsManager: this.host.settingsManager,
				showError: (message) => this.host.showError(message),
				showStatus: (message) => this.host.showStatus(message),
				showSelector: (create) => this.host.showSelector(create),
				handleReloadCommand: () => this.handleReloadCommand(),
				copyResourcesRecursively: (src, dest, force, stats) =>
					this.copyResourcesRecursively(src, dest, force, stats),
			},
			argsString,
		);
	}

	/**
	 * `/curate` — skill curator (#32). With no args, lists reflection-promoted skills proposed for
	 * archival (stale/unused) and pairs proposed for consolidation (overlapping). PROPOSE-ONLY: the user
	 * applies actions explicitly via `/curate archive <name>` / `/curate restore <name>`. Never touches
	 * hand-authored skills; archival is restorable.
	 */
	handleCurateCommand(args: string): void {
		resourceShellCommands.handleCurateCommand(this.host, args);
	}

	handleConfigBackupCommand(fileArg?: string): Promise<void> {
		return configBackup.handleConfigBackupCommand(this.host, fileArg);
	}

	async handleConfigRestoreCommand(fileArg: string): Promise<void> {
		await configBackup.handleConfigRestoreCommand(
			{
				settingsManager: this.host.settingsManager,
				showStatus: (message) => this.host.showStatus(message),
				showError: (message) => this.host.showError(message),
				showSelector: (create) => this.host.showSelector(create),
				handleReloadCommand: () => this.handleReloadCommandWithResult(),
			},
			fileArg,
		);
	}

	handleDebugCommand(): void {
		reportCommands.handleDebugCommand(this.host);
	}

	handleArminSaysHi(): void {
		reportCommands.handleArminSaysHi(this.host);
	}

	handleDementedDelves(): void {
		reportCommands.handleDementedDelves(this.host);
	}

	handleBashCommand(command: string, excludeFromContext = false): Promise<void> {
		return resourceShellCommands.handleBashCommand(this.host, command, excludeFromContext);
	}

	handleCompactCommand(customInstructions?: string): Promise<void> {
		return resourceShellCommands.handleCompactCommand(this.host, customInstructions);
	}
}

/** Allow read-only `/tree` browsing while a foreground turn is live, but block branch mutations. */
export function withLiveTreeGuard(host: sessionFlows.SessionFlowHost): sessionFlows.SessionFlowHost {
	const session = host.session;
	const guardedNavigateTree: typeof session.navigateTree = (targetId, options) => {
		if (isForegroundTurnLive(session)) {
			const warning = interfaceText().interactive.foregroundBusy("tree", keyText("app.interrupt"));
			const warn = (host as { showWarning?: (message: string) => void }).showWarning;
			if (warn) warn(warning);
			else host.showError(warning);
			return Promise.resolve({ cancelled: true });
		}
		return session.navigateTree(targetId, options);
	};
	const guardedSession = new Proxy(session, {
		get(target, prop) {
			if (prop === "navigateTree") return guardedNavigateTree;
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { ...host, session: guardedSession };
}
