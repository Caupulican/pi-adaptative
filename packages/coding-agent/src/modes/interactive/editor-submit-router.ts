/** Decide command intent from the original editor input and preserve it through chat addressing and queueing. */
import type { ImageContent } from "@caupulican/pi-ai";
import { interfaceText } from "../../core/language/interface-text.ts";
import { type OwnerTextRange, trimOwnerWords } from "../../core/learning/owner-evidence-ledger.ts";
import { formatSessionAutonomyStatus } from "../../core/operator-projection/autonomy-status-format.ts";
import { namedPlanViews } from "../../core/plan/plan-views-named.ts";
import { latestProofSheet } from "../../core/proof/review-gauge.ts";
import {
	BUILTIN_SLASH_COMMANDS_BY_NAME,
	type BuiltinCommandName,
	isForegroundTurnLive,
	parseSlashCommand,
	resolveSlashCommandConcurrency,
} from "../../kernel/slash-commands.ts";
import {
	buildUserInputSubmission,
	takeClipboardImagesForText,
	type UserInputSubmission,
} from "../../presentation/clipboard-input.ts";
import { keyText } from "../../presentation/keybinding-hints.ts";
import type { AuthDialogsController } from "./auth-dialogs-controller.ts";
import type { BotTeamChatController, ChatEditorDraft } from "./bot-team-chat-controller.ts";
import { expandedEditorText } from "./components/custom-editor.ts";
import { canShowLiveInspectionOverlay, showInspectionOverlay } from "./components/inspection-overlay.ts";
import { handleEdgeCommand } from "./edge-commands.ts";
import { handleFastModeCommand } from "./fast-mode-command.ts";
import { handleKnowledgeCommand } from "./knowledge-commands.ts";
import { handleLeadCommand } from "./leader-commands.ts";
import { handleEstopCommand, handleLoadCommand } from "./load-commands.ts";
import { handleMemoryCommand } from "./memory-commands.ts";
import { handlePlanCommand } from "./plan-commands.ts";
import * as proactivityCommands from "./proactivity-commands.ts";
import {
	isQueueTurnActive,
	type QueuedMessageController,
	type QueuedMessageHost,
} from "./queued-message-controller.ts";
import { handleQuizCommand } from "./quiz-commands.ts";
import * as reportCommands from "./report-commands.ts";
import * as sessionFlows from "./session-flow-commands.ts";
import type { SlashCommandController, SlashCommandHost } from "./slash-command-controller.ts";
import { handleTasteCommand } from "./taste-commands.ts";
import { handleVerificationCommand } from "./verification-commands.ts";
import { handleVerifyCommand } from "./verify-commands.ts";

export interface EditorSubmitHost extends SlashCommandHost, QueuedMessageHost {
	readonly authDialogs: AuthDialogsController;
	readonly botTeamChat: BotTeamChatController;
	isBashMode: boolean;
	handleAutonomyCommand(text: string): void;
	handleAutoLearnCommand(text: string): void;
	handleModelsCommand(argsText: string): Promise<void>;
	handleOrchestratorCommand?(args: string): void | Promise<void>;
	handleCoworkCommand?(args: string): void | Promise<void>;
	showFitnessModelSelector(): void;
	showSettingsSelector(initialItemId?: string): void;
	showUserMessageSelector(newSessionName?: string): void;
	showTreeSelector(initialSelectedId?: string): void;
	showTrustSelector(): void;
	showSessionSelector(): void;
	shutdown(options?: { fromSignal?: boolean }): Promise<void>;
	takeClipboardImagesForText(text: string): ImageContent[] | undefined;
	updateEditorBorderColor(): void;
	buildUserInputSubmission(text: string): UserInputSubmission;
	deliverUserInput(submission: UserInputSubmission): void;
}

function isExtensionCommandAlways(
	cmd: { concurrency?: "always" | "idle_only" | ((args: string) => "always" | "idle_only") } | undefined,
	args: string,
): boolean {
	if (!cmd?.concurrency) return false;
	return (typeof cmd.concurrency === "function" ? cmd.concurrency(args) : cmd.concurrency) === "always";
}

export class EditorSubmitRouter {
	private readonly commands: ReadonlyMap<string, EditorAction>;
	private readonly host: EditorSubmitHost;
	private readonly slashCommands: SlashCommandController;
	private readonly queue: QueuedMessageController;

	constructor(host: EditorSubmitHost, slashCommands: SlashCommandController, queue: QueuedMessageController) {
		this.host = host;
		this.commands = editorCommands(host, slashCommands);
		this.slashCommands = slashCommands;
		this.queue = queue;
	}

	/** True when `text` is a slash command that executes immediately even while busy. */
	isAlwaysConcurrentCommand(text: string): boolean {
		const slash = parseSlashCommand(text.trim());
		if (!slash) return false;
		const candidate = BUILTIN_SLASH_COMMANDS_BY_NAME.get(slash.name);
		const extensionCmd = this.host.extensionRunner?.getCommand(slash.name);
		const hasArgs = slash.args.trim().length > 0;
		if (candidate?.exact && hasArgs) return isExtensionCommandAlways(extensionCmd, slash.args);
		if (candidate) return resolveSlashCommandConcurrency(candidate, slash.args) === "always";
		return isExtensionCommandAlways(extensionCmd, slash.args);
	}

	/** Routes one submitted editor text; the first matching branch below decides. */
	async route(text: string, pasted?: readonly OwnerTextRange[]): Promise<void> {
		// `pasted` follows `text` through every transform below: the owner evidence records which words were pasted.
		const original = trimOwnerWords({ text, pasted });
		({ text, pasted } = original);
		if (!text) {
			if (!this.host.botTeamChat.isRootChatActive()) return;
			// Enter on an empty editor while a message waits behind the running turn: the second
			// Enter means "stop and take it now", the one gesture Escape-then-retype used to be.
			const workState = this.host.session.getSessionWorkState();
			if (isQueueTurnActive(this.host.session, workState.foregroundBusy) && this.queue.hasQueuedMessages())
				await this.queue.sendQueuedMessagesNow();
			return;
		}

		// A command must start the owner's original input. Removing an address or >> can expose inert slash or bash text.
		const slash = parseSlashCommand(text);
		const bash = text.startsWith("!");
		const candidate = slash && BUILTIN_SLASH_COMMANDS_BY_NAME.get(slash.name);
		const extensionCmd = slash ? this.host.extensionRunner?.getCommand(slash.name) : undefined;
		const hasArgs = slash ? slash.args.trim().length > 0 : false;
		const builtin = candidate?.exact && hasArgs ? undefined : candidate;
		const builtinConcurrency = builtin && slash ? resolveSlashCommandConcurrency(builtin, slash.args) : undefined;
		const action = slash && (!hasArgs || builtin) ? this.commands.get(slash.name) : undefined;
		if (slash && action && builtinConcurrency === "always") return action(text, slash.args, pasted);
		if (slash?.name === "goal" && builtinConcurrency === "idle_only" && isForegroundTurnLive(this.host.session)) {
			this.host.editor.setText(text, pasted);
			this.host.showWarning(interfaceText().interactive.foregroundBusy("goal", keyText("app.interrupt")));
			return;
		}
		if (
			slash?.name === "goal" &&
			(await sessionFlows.tryHandleGoalEditorSubmit(text, {
				session: this.host.session,
				editor: this.host.editor,
				handleGoalCommand: (input) => this.slashCommands.handleGoalCommand(input),
				showError: (message) => this.host.showError(message),
			}))
		)
			return;

		// A ">>" prefix queues the message as a follow-up (delivered after the
		// current work finishes, starting the next round) instead of steering.
		// This is the chord-free alternative to app.message.followUp, which many
		// terminals swallow (e.g. Windows Terminal claims alt+enter).
		const queueAsFollowUp = text.startsWith(">>");
		if (queueAsFollowUp) {
			({ text, pasted } = trimOwnerWords({ text, pasted }, 2));
			if (!text) return;
		}

		let claimRoot: (() => ChatEditorDraft | undefined) | undefined;
		if (!text.startsWith("/") && !text.startsWith("!")) {
			// Retirement may already have checked the outgoing drafts. Never create a new handoff during teardown.
			if (this.host.runtimeHost?.isReplacing) {
				this.host.editor.setText(original.text, original.pasted);
				this.host.showStatus(interfaceText().chat.sessionSwitching);
				return;
			}
			const originatingTarget = this.host.botTeamChat.getActiveTarget();
			const rootAddress = this.host.botTeamChat.rootAddressBodyStart(text);
			if (rootAddress && originatingTarget.kind !== "root") {
				const session = this.host.session;
				const { sessionId, sessionFile } = session;
				claimRoot = () =>
					this.host.botTeamChat.claimRootDelivery(
						original,
						this.host.session === session &&
							session.sessionId === sessionId &&
							session.sessionFile === sessionFile &&
							!this.host.runtimeHost?.isReplacing,
					);
			}
			const editorUndoLen = () =>
				(Reflect.get(this.host.editor, "undoStack") as { length?: number } | undefined)?.length ?? 0;
			let preCleared = false;
			if (
				!this.host.botTeamChat.isRootChatActive() &&
				rootAddress === 0 &&
				expandedEditorText(this.host.editor) === text
			) {
				this.host.editor.addToHistory?.(original.text, original.pasted);
				this.host.editor.setText("");
				preCleared = true;
			}
			const beforeText = expandedEditorText(this.host.editor);
			const beforeUndoLen = editorUndoLen();
			const routing = this.host.botTeamChat.tryInterceptSubmission(text, original);
			const intercepted = typeof routing === "boolean" ? routing : await routing;
			if (intercepted) {
				// A cancelled @root handoff already returned the input to its source.
				if (rootAddress) return;
				const currentTarget = this.host.botTeamChat.getActiveTarget();
				if (
					!preCleared &&
					originatingTarget === currentTarget &&
					expandedEditorText(this.host.editor) === beforeText &&
					editorUndoLen() === beforeUndoLen
				) {
					this.host.editor.addToHistory?.(original.text, original.pasted);
					this.host.editor.setText("");
				}
				return;
			}
			({ text, pasted } = trimOwnerWords({ text, pasted }, rootAddress));
		}

		// Other input submitted during work is steering. Slash/bang text must not execute
		// commands that would interrupt the current stream or compaction, so it steers only while a
		// foreground turn is live; background work (a worker, a backgrounded tool, System One
		// checking an answer, an armed continuation) is nothing a command interrupts.
		const workState = this.host.session.getSessionWorkState();
		const isCommandText = slash !== undefined || bash;
		const literal =
			!slash && text.startsWith("/")
				? ({ processSlashCommands: false, expandPromptTemplates: false } as const)
				: undefined;
		const foregroundTurnLive = isForegroundTurnLive(this.host.session);
		if (builtin && foregroundTurnLive && builtinConcurrency === "idle_only") {
			this.host.editor.setText(text, pasted);
			this.host.showWarning(interfaceText().interactive.foregroundBusy(builtin.name, keyText("app.interrupt")));
			return;
		}
		if (!builtin && slash && extensionCmd) {
			if (isExtensionCommandAlways(extensionCmd, slash.args)) {
				this.host.editor.addToHistory?.(original.text, original.pasted);
				this.host.editor.setText("");
				try {
					await this.host.session.prompt(text, { processSlashCommands: true, expandPromptTemplates: false });
				} finally {
					this.host.refreshAutonomyFooterStatus();
				}
				return;
			}
			if (foregroundTurnLive) {
				return this.queue.submitLiveMessage(
					text,
					{
						streamingBehavior: queueAsFollowUp ? "followUp" : "steer",
						images: this.host.takeClipboardImagesForText(text),
						pasted,
						processSlashCommands: true,
						expandPromptTemplates: false,
					},
					original,
					claimRoot ? "preserve" : undefined,
				);
			}
		}
		if (!builtin && workState.foregroundBusy && (!isCommandText || foregroundTurnLive)) {
			const submission = claimRoot
				? this.claimSubmission(text, claimRoot)
				: { images: this.host.takeClipboardImagesForText(text) };
			if (!submission) return;
			return this.queue.submitLiveMessage(
				text,
				{
					streamingBehavior: queueAsFollowUp ? "followUp" : "steer",
					images: submission.images,
					pasted,
					processSlashCommands: false,
					...literal,
				},
				original,
				claimRoot ? "preserve" : undefined,
			);
		}

		if (slash && action) return action(text, slash.args, pasted);
		// Handle bash command (! for normal, !! for excluded from context)
		if (bash) {
			const isExcluded = text.startsWith("!!");
			const command = isExcluded ? text.slice(2).trim() : text.slice(1).trim();
			if (command) {
				if (this.host.session.isBashRunning) {
					this.host.showWarning(interfaceText().interactive.bashAlreadyRunning);
					this.host.editor.setText(text, pasted);
					return;
				}
				this.host.editor.addToHistory?.(original.text, original.pasted);
				await this.slashCommands.handleBashCommand(command, isExcluded);
				this.host.isBashMode = false;
				this.host.updateEditorBorderColor();
				return;
			}
		}

		// Normal message submission
		// First, move any pending bash components to chat
		this.queue.flushPendingBashComponents();

		const submission = claimRoot ? this.claimSubmission(text, claimRoot) : this.host.buildUserInputSubmission(text);
		if (!submission) return;
		this.host.deliverUserInput({
			...submission,
			pasted,
			...literal,
		});
		this.host.editor.addToHistory?.(original.text, original.pasted);
	}

	private claimSubmission(text: string, claim: () => ChatEditorDraft | undefined): UserInputSubmission | undefined {
		const source = claim();
		if (!source) return;
		// An addressed message brings its own attachments, even if Root acquired the same label while loading.
		const clipboard = source.clipboard ?? { pendingClipboardImages: [], clipboardImageCounter: 0 };
		return buildUserInputSubmission(
			{
				takeClipboardImagesForText: (body) =>
					takeClipboardImagesForText({ ...clipboard, clipboardImageStore: this.host.clipboardImageStore }, body),
			},
			text,
		);
	}
}

type EditorAction = (text: string, args: string, pasted?: readonly OwnerTextRange[]) => void | Promise<void>;
type PrivateCommand = "debug" | "arminsayshi" | "dementedelves";

/** Bind once. Resolve the current session, editor and targets only when the owner submits a command. */
function editorCommands(host: EditorSubmitHost, commands: SlashCommandController) {
	const clear = () => host.editor.setText("");
	const before =
		(run: EditorAction): EditorAction =>
		(text, args) => {
			clear();
			return run(text, args.trim());
		};
	const after =
		(run: EditorAction): EditorAction =>
		(text, args) => {
			const editor = host.editor;
			const result = run(text, args.trim());
			if (result)
				return result.then(() => {
					if (editor === host.editor && expandedEditorText(editor) === text) clear();
				});
			clear();
		};
	const chat =
		(run: EditorAction): EditorAction =>
		(text, args, pasted) => {
			host.editor.addToHistory?.(text, pasted);
			clear();
			return run(text, args);
		};
	const bot = chat((_, args) => host.botTeamChat.handleTargetCommand("bot", args));
	const team = chat((_, args) => host.botTeamChat.handleTargetCommand("team", args));
	const peer = before((text) => commands.handlePeerCommand(text));
	const learn = after((text) => host.handleAutoLearnCommand(text));
	const task = after((text) => commands.handleTaskCommand(text));
	const quit = before(() => host.shutdown());
	const showStatus = (message: string) => host.showStatus(message);
	const fast = (text: string) => {
		handleFastModeCommand(
			{
				session: {
					model: host.session.model,
					settingsManager: host.settingsManager,
					getFastModeCatalog: (model) => host.session.getFastModeCatalog(model),
				},
				showStatus,
			},
			text,
		);
		clear();
		host.footer.invalidate();
	};
	const actions = {
		settings: after(() => host.showSettingsSelector()),
		secrets: before(() => commands.handleSecretsCommand()),
		autonomy: after((text) => host.handleAutonomyCommand(text)),
		status: before(async () => {
			const report = formatSessionAutonomyStatus(await host.session.autonomyStatus());
			if (canShowLiveInspectionOverlay(host.session, host.ui)) showInspectionOverlay(host.ui, "/status", report);
			else showStatus(report);
		}),
		plan: before((text) => {
			const ledger = host.session.backgroundLanes.getTaskRuntimeSnapshot();
			handlePlanCommand(
				{
					listPlans: () => namedPlanViews(ledger, host.runtimeHost.services.agentDir),
					getGoalStateSnapshot: () => host.session.getGoalStateSnapshot(),
					...commands.operatorCommandOutput("/plan"),
				},
				text,
			);
		}),
		quiz: before((text) =>
			handleQuizCommand(
				{
					latestProofSheet: () => latestProofSheet(host.sessionManager.getBranch()),
					...(host.hasHumanAudience
						? { askQuestions: (request) => host.extensionUiHost.createExtensionUIContext().askQuestions(request) }
						: {}),
					...commands.operatorCommandOutput("/quiz"),
				},
				text,
			),
		),
		proactivity: after((text) =>
			proactivityCommands.handleProactivityCommand(
				{
					session: host.session,
					settingsManager: host.settingsManager,
					ui: host.ui,
					showStatus,
				},
				text,
			),
		),
		verify: before((text) => handleVerifyCommand(commands.verifyHost(), text)),
		memory: before((text) => handleMemoryCommand(commands.memoryCommandHost(), text)),
		knowledge: before((text) =>
			handleKnowledgeCommand({ session: host.session, ...commands.operatorCommandOutput("/knowledge") }, text),
		),
		taste: before((text) =>
			handleTasteCommand(
				{
					session: host.session,
					cwd: host.sessionManager.getCwd(),
					...commands.operatorCommandOutput("/taste"),
				},
				text,
			),
		),
		edge: before((text) => handleEdgeCommand(commands.edgeHost(), text)),
		load: before((text) => handleLoadCommand(commands.loadHost(), text)),
		estop: before((text) => handleEstopCommand(commands.loadHost(), text)),
		models: after((_, args) => void host.handleModelsCommand(args)),
		fitness: before((_, args) => {
			if (args) host.handleAutonomyCommand(`/autonomy fitness ${args}`);
			else host.showFitnessModelSelector();
		}),
		context: after(() => {
			const report = host.session.formatContextCompositionDashboard();
			if (canShowLiveInspectionOverlay(host.session, host.ui)) showInspectionOverlay(host.ui, "/context", report);
			else showStatus(report);
		}),
		sysprompt: before((text) => commands.handleSystemPromptCommand(text)),
		soul: before((text) => commands.handleSoulCommand(text)),
		toolhealth: after(() => showStatus(host.session.formatToolRepairHealthReport())),
		toolprobe: before(async (_, args) => {
			showStatus(interfaceText().interactive.toolProbeRunning);
			try {
				showStatus((await host.session.probeToolCalling(args || undefined)).table);
			} catch (error: unknown) {
				host.showWarning(error instanceof Error ? error.message : String(error));
			}
		}),
		"toolrule-remove": after((_, args) => {
			const [model, mode] = args.split(/\s+/, 2);
			const words = interfaceText().interactive;
			showStatus(
				model && mode
					? host.session.removeToolRepairRule(model, mode)
						? words.toolRuleRemoved(mode, model)
						: words.toolRuleMissing(mode, model)
					: words.toolRuleUsage,
			);
		}),
		"toolprotocol-reset": after((_, model) => {
			const words = interfaceText().interactive;
			showStatus(
				model
					? host.session.resetToolProtocolCalibration(model)
						? words.protocolReset(model)
						: words.protocolMissing(model)
					: words.protocolUsage,
			);
		}),
		"auto-learn": learn,
		learn,
		"goal-continue": after((text) => commands.handleGoalContinueCommand(text)),
		task,
		steps: task,
		chat: chat((text) => host.botTeamChat.handleChatCommand(text)),
		remote: chat((text) => host.botTeamChat.handleRemoteCommand(text)),
		bot,
		bots: bot,
		team,
		teams: team,
		lead: before((text) =>
			handleLeadCommand(
				{ session: host.session, ui: host.ui, showStatus, showError: (message) => host.showError(message) },
				text,
			),
		),
		verification: before((text) => handleVerificationCommand(commands.verificationHost(), text)),
		model: before((_, args) => commands.handleModelCommand(args || undefined)),
		thinking: before((_, args) => commands.handleThinkingCommand(args || undefined)),
		peer,
		advisor: peer,
		daybreak: before(async (_, args) => {
			const words = interfaceText().smallCommands.daybreak;
			if (args !== "" && args !== "on" && args !== "off" && args !== "status") return showStatus(words.usage);
			const status = await host.session.daybreak(args || "toggle");
			if (!status) return showStatus(words.provider);
			if (status.required && status.program) return showStatus(words.required(status.program));
			const detail = status.unavailable
				? words[status.unavailable]
				: status.program
					? words.selected(status.program)
					: words.available;
			showStatus(`${words.state(status.preference)} ${detail}`);
		}),
		fast,
		ultrafast: fast,
		profiles: before((_, args) => commands.handleProfilesCommand(args || undefined)),
		"scoped-models": before(async () => {
			await commands.showModelsSelector();
		}),
		export: after((text) => commands.handleExportCommand(text)),
		import: after((text) => commands.handleImportCommand(text)),
		share: after(() => commands.handleShareCommand()),
		copy: after(() => commands.handleCopyCommand()),
		name: after((text) => commands.handleNameCommand(text)),
		session: after(() => commands.handleSessionCommand()),
		cost: after(() => commands.handleUsageCommand()),
		usage: after((text) => commands.handleUsageMenuCommand(text)),
		changelog: after(() => commands.handleChangelogCommand()),
		hotkeys: after(() => commands.handleHotkeysCommand()),
		fork: after((_, args) => host.showUserMessageSelector(args || undefined)),
		clone: before((_, args) => commands.handleCloneCommand(args || undefined)),
		tree: after(() => host.showTreeSelector()),
		trust: after(() => host.showTrustSelector()),
		login: after((_, args) => host.authDialogs.showOAuthSelector("login", args || undefined)),
		logout: after((_, args) => host.authDialogs.showOAuthSelector("logout", args || undefined)),
		new: before((_, args) => commands.handleClearCommand(args || undefined)),
		compact: before((_, args) => commands.handleCompactCommand(args || undefined)),
		"self-compact-info": before(() =>
			reportCommands.handleSelfCompactInfoCommand({
				session: host.session,
				chatContainer: host.chatContainer,
				ui: host.ui,
			}),
		),
		"self-compact-now": before(() => commands.handleSelfCompactNowCommand()),
		curate: before((_, args) => commands.handleCurateCommand(args)),
		resume: after(() => host.showSessionSelector()),
		reload: before(() => commands.handleReloadCommand()),
		exit: quit,
		quit,
		"install-resources": before((_, args) => commands.handleInstallResourcesCommand(args)),
		"config-backup": before((_, args) => commands.handleConfigBackupCommand(args || undefined)),
		"config-restore": before((_, args) => commands.handleConfigRestoreCommand(args)),
		orchestrator: before((_, args) =>
			host.handleOrchestratorCommand
				? host.handleOrchestratorCommand(args)
				: showStatus("/orchestrator is not wired in this build yet."),
		),
		cowork: before((_, args) =>
			host.handleCoworkCommand
				? host.handleCoworkCommand(args)
				: showStatus("/cowork is not wired in this build yet."),
		),
		debug: after(() => commands.handleDebugCommand()),
		arminsayshi: after(() => commands.handleArminSaysHi()),
		dementedelves: after(() => commands.handleDementedDelves()),
	} satisfies Record<Exclude<BuiltinCommandName, "goal"> | PrivateCommand, EditorAction>;
	return new Map<string, EditorAction>(Object.entries(actions));
}
