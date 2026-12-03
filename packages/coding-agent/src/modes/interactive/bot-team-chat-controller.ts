import type { Container, TUI } from "@caupulican/pi-tui";
import type { AwayChannelStatus } from "../../core/channels/away-channels.ts";
import { type BotDaemonLaunchResult, describeBotDaemonLaunch } from "../../core/delegation/bot-daemon-launch.ts";
import { type BotDaemonStopResult, describeBotDaemonStop } from "../../core/delegation/bot-daemon-stop.ts";
import { displayNameFor } from "../../core/delegation/bot-naming.ts";
import type { BotOperatorMessageDispatchResult } from "../../core/delegation/bot-operator-message-options.ts";
import {
	extractBotChatAckSnapshot,
	extractTeamChatAckSnapshot,
} from "../../core/delegation/bot-team-routine-helpers.ts";
import {
	type ActiveChatTarget,
	type BotTeamChange,
	normalizeBotOrTeamId,
	type PersistentBotDaemonStatus,
	type PersistentBotRecord,
	type PersistentBotTeamStore,
	type PersistentBotView,
	type PersistentTeamRecord,
	parseDirectChatAddress,
	parseDurationIntervalMs,
	type TeamOperatorMessageDispatchResult,
	teamIncarnation,
	type UpsertPersistentBotInput,
	type UpsertPersistentTeamInput,
} from "../../core/delegation/persistent-bot-team-store.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import type { ModelRegistry } from "../../core/model-registry.ts";
import { isModelReference } from "../../core/model-resolver.ts";
import type { WorkerReceiptOrigin } from "../../core/orchestration/worker-receipt-origin.ts";
import type { RemoteHubController } from "../../core/remote/hub-controller.ts";
import { routineJobStatusLines } from "../../core/remote/routine-job-results.ts";
import type { AwayService } from "../../core/routines/away-service.ts";
import type { RoutineDefinitionView } from "../../core/routines/routine-contract.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { theme } from "../../presentation/theme-model.ts";
import { describeBotDaemonStatusLines } from "./bot-daemon-status.ts";
import { currentActivity, TargetChatViewRegistry, targetKey } from "./bot-team-chat-target-view.ts";
import { formatBotList, formatBotSend, formatRoutineList, formatTeamList, formatTeamSend } from "./bot-team-lines.ts";
import { chatRoutine, routineScheduleLabel } from "./chat-routines.ts";
import { formatActiveChatTargetBadge } from "./chat-target-badge.ts";
import { botDisplayText, botStateGlyph, REMOTE_MARK } from "./components/bot-state-mark.ts";
import { teamSpeakerTone } from "./components/custom-message.ts";
import type { ReplyBylineTracker } from "./components/reply-byline.ts";
import type { ToolExecutionComponent } from "./components/tool-execution.ts";
import { runRemoteCommand } from "./remote-commands.ts";

export interface BotTeamChatSessionPort {
	listPersistentBots(defaultModelRef?: string, teamId?: string): PersistentBotView[];
	listPersistentTeams(): PersistentTeamRecord[];
	getPersistentTeam(teamId: string): PersistentTeamRecord | undefined;
	upsertPersistentBot(input: UpsertPersistentBotInput): PersistentBotRecord;
	retirePersistentBot(agentId: string): { retired: boolean; detail: string };
	stopPersistentBot(agentId: string): { stopped: boolean; detail: string };
	upsertPersistentTeam(input: UpsertPersistentTeamInput): PersistentTeamRecord;
	setPersistentTeamMembers(teamId: string, memberAgentIds: readonly string[]): PersistentTeamRecord;
	deletePersistentTeam(teamId: string): boolean;
	sendOperatorMessageToBot(
		agentId: string,
		message: string,
		options?: { mode?: "follow_up" | "queue" | "start"; answerInSession?: boolean; showsWaits?: boolean },
	): Promise<BotOperatorMessageDispatchResult>;
	sendOperatorMessageToTeam(teamId: string, message: string): Promise<TeamOperatorMessageDispatchResult>;
	readBotChatMessages(agentId: string, teamId?: string): AgentMessage[];
	readTeamChatMessages(teamId: string): AgentMessage[];
	subscribeBotTeamUpdates(listener: (change: BotTeamChange) => void): () => void;
	resolveModelSpec(rawModel?: string): { provider: string; modelId: string; thinkingLevel?: string };
	readonly modelRegistry: Pick<ModelRegistry, "getAll">;
	getRootModelLabel(): string;
	getRootStatusLabel(): string;
	getBotTeamStore?(): PersistentBotTeamStore;
	tickPersistentRoutines?(routineId?: string): Promise<{ dispatched: string[]; failed: string[] }>;
	getPersistentBotDaemonStatus?(): PersistentBotDaemonStatus;
	startPersistentBotDaemon?(): BotDaemonLaunchResult;
	stopPersistentBotDaemon?(): BotDaemonStopResult;
	/** The session's background lanes: the always-on service of its agent directory and its channels served away. */
	readonly backgroundLanes?: {
		readonly botChat?: { viewBotChatMessages(agentId: string): readonly AgentMessage[] };
		captureBotScheduleOrigin(): { receiptOrigin: WorkerReceiptOrigin; botProjectCwd: string };
		routineAwayReader?(): (routine: RoutineDefinitionView) => string;
		getAwayService(): AwayService;
		readAwayChannelStatus(): readonly AwayChannelStatus[];
		getRemoteHub(): RemoteHubController;
		readonly channels: { reload(): void };
	};
}

export interface BotTeamChatHost {
	readonly ui: TUI;
	getSessionPort(): BotTeamChatSessionPort;
	renderRootConversation(): Promise<void>;
	appendRenderedMessageToTarget(
		container: Container,
		pendingToolCalls: Map<string, ToolExecutionComponent>,
		message: AgentMessage,
		bylines: ReplyBylineTracker,
	): void;
	showStatus(message: string): void;
	showWarning(message: string): void;
	showError(message: string): void;
	/** Opens a multi-line editor panel with `prefill`; undefined when the owner cancels. Text is returned exactly as typed. */
	promptForEdit(title: string, prefill: string): Promise<string | undefined>;
	openSelectorModal(): void;
	onActiveTargetChanged?(target: ActiveChatTarget): void;
}

const ROOT_TARGET: ActiveChatTarget = { kind: "root" };

/** Split off the first whitespace-delimited token; the remainder keeps its interior spacing. */
function splitHead(text: string): [string, string] {
	const trimmed = text.trimStart();
	const index = trimmed.search(/\s/);
	if (index === -1) {
		return [trimmed, ""];
	}
	return [trimmed.slice(0, index), trimmed.slice(index).trimStart()];
}

/** Split a comma-separated id list, dropping blanks and normalizing each id. */
function parseIdList(raw: string): string[] {
	return raw
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part.length > 0)
		.map((part) => normalizeBotOrTeamId(part, "agentId"));
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export class BotTeamChatController {
	private activeTarget: ActiveChatTarget = ROOT_TARGET;
	private committedTarget: ActiveChatTarget = ROOT_TARGET;
	private switchGeneration = 0;
	private unsubscribeUpdates?: () => void;
	private refreshQueued = false;
	private readonly host: BotTeamChatHost;
	private readonly targetViews = new TargetChatViewRegistry();

	constructor(host: BotTeamChatHost) {
		this.host = host;
	}

	getActiveContainer(): Container | undefined {
		return this.targetViews.getActiveContainer(this.activeTarget);
	}

	invalidate(): void {
		this.targetViews.invalidate();
	}

	setToolsExpanded(expanded: boolean): void {
		this.targetViews.setToolsExpanded(expanded);
	}

	setTranscriptActionsExpanded(expanded: boolean): void {
		this.targetViews.setTranscriptActionsExpanded(expanded);
	}

	setHideThinkingBlock(hide: boolean): void {
		this.targetViews.setHideThinkingBlock(hide);
	}

	setShowImages(show: boolean): void {
		this.targetViews.setShowImages(show);
	}

	setImageWidthCells(width: number): void {
		this.targetViews.setImageWidthCells(width);
	}

	resetViews(): void {
		this.targetViews.reset();
	}

	/** A replaced session must not keep painting into the previous one's chat, so the view returns to Root. */
	private resetTargetToRoot(): void {
		const needsNotify = targetKey(this.committedTarget) !== undefined;
		this.switchGeneration++;
		this.activeTarget = ROOT_TARGET;
		this.committedTarget = ROOT_TARGET;
		if (needsNotify) this.host.onActiveTargetChanged?.(this.activeTarget);
	}

	/** Subscribe to bot and team updates. Re-binding replaces the previous subscription. */
	bindSession(): void {
		this.resetViews();
		this.resetTargetToRoot();
		this.unsubscribeUpdates?.();
		this.unsubscribeUpdates = this.host.getSessionPort().subscribeBotTeamUpdates((change) => {
			if (!this.isRootChatActive()) {
				if (this.changeTouchesActiveChat(change)) this.scheduleRefresh();
			} else {
				this.host.ui.requestRender();
			}
		});
	}

	/** Whether `change` can alter what the open bot or team chat shows: a store change, its bot, or a member of its team. */
	private changeTouchesActiveChat(change: BotTeamChange): boolean {
		if (change === "all") return true;
		const target = this.activeTarget;
		if (target.kind === "bot") return change.includes(target.agentId);
		if (target.kind !== "team") return false;
		const members = this.host.getSessionPort().getPersistentTeam(target.teamId)?.memberAgentIds ?? [];
		return change.some((agentId) => members.includes(agentId));
	}

	dispose(): void {
		this.unsubscribeUpdates?.();
		this.unsubscribeUpdates = undefined;
		this.refreshQueued = false;
		this.resetViews();
		this.resetTargetToRoot();
	}

	getActiveTarget(): ActiveChatTarget {
		return this.activeTarget;
	}

	isRootChatActive(): boolean {
		return this.activeTarget.kind === "root";
	}

	/** Routes interactive target picks from pane/selector UI through the surfaced error boundary. */
	selectTargetFromUi(target: ActiveChatTarget): void {
		void this.switchTarget(target).catch((error: unknown) => {
			this.host.showError(errorMessage(error));
		});
	}

	getActiveTargetBadge(): string {
		const port = this.host.getSessionPort();
		return formatActiveChatTargetBadge(this.activeTarget, port.listPersistentBots(), port.listPersistentTeams());
	}

	getConversationTitleLabel(): string {
		const text = interfaceText().chat;
		const target = this.activeTarget;
		switch (target.kind) {
			case "root": {
				const port = this.host.getSessionPort();
				const hasPeers = port.listPersistentBots().length > 0 || port.listPersistentTeams().length > 0;
				return hasPeers ? text.conversationRoot : text.conversation;
			}
			case "bot":
			case "team":
				return text.conversationOf(this.getActiveTargetBadge());
			default: {
				const _exhaustive: never = target;
				return text.conversation;
			}
		}
	}

	getSwitchChipLabel(): string | undefined {
		const text = interfaceText().chat;
		const port = this.host.getSessionPort();
		const bots = port.listPersistentBots();
		const teams = port.listPersistentTeams();
		if (!this.isRootChatActive()) {
			return text.switchBack;
		}
		if (bots.length > 0 || teams.length > 0) {
			return text.switchCount(bots.length + teams.length);
		}
		return text.switchChip;
	}

	async switchTarget(target: ActiveChatTarget): Promise<void> {
		if (targetKey(this.activeTarget) === targetKey(target)) return;
		const generation = ++this.switchGeneration;
		this.activeTarget = target;
		try {
			await this.refreshActiveChatView();
		} catch (error) {
			if (this.switchGeneration === generation) this.activeTarget = this.committedTarget;
			throw error;
		}
		if (this.switchGeneration !== generation) return;
		this.committedTarget = target;
		this.host.onActiveTargetChanged?.(target);
	}

	async refreshActiveChatView(): Promise<void> {
		const target = this.activeTarget;
		switch (target.kind) {
			case "root":
				await this.host.renderRootConversation();
				return;
			case "bot":
				this.renderBotChat(target.agentId);
				return;
			case "team":
				this.renderTeamChat(target.teamId);
				return;
			default: {
				const _exhaustive: never = target;
				return;
			}
		}
	}

	/**
	 * Route a submitted prompt. Returns true when the controller consumed it. Returns false when the
	 * caller should submit normally; for an `@root` address the caller submits the text from `rootAddressBodyStart(rawText)`.
	 */
	async tryInterceptSubmission(rawText: string): Promise<boolean> {
		const port = this.host.getSessionPort();
		const knownBotIds = new Set(port.listPersistentBots().map((b) => b.agentId));
		const knownTeamIds = new Set(port.listPersistentTeams().map((t) => t.teamId));
		const addressed = parseDirectChatAddress(rawText, knownBotIds, knownTeamIds);

		if (addressed) {
			const target = addressed.target;
			switch (target.kind) {
				case "root":
					if (!this.isRootChatActive()) {
						await this.switchTarget(ROOT_TARGET);
						this.host.showStatus(interfaceText().chat.switchedToRoot);
					}
					return false;
				case "bot":
					if (this.activeTarget.kind === "team")
						return this.dispatchToTeam(this.activeTarget.teamId, `@${target.agentId} ${addressed.body}`, {
							refreshOnly: true,
						});
					return this.dispatchToBot(target.agentId, addressed.body);
				case "team":
					return this.dispatchToTeam(target.teamId, addressed.body);
				default: {
					const _exhaustive: never = target;
					return false;
				}
			}
		}

		const active = this.activeTarget;
		switch (active.kind) {
			case "root":
				return false;
			case "bot":
				return this.dispatchToBot(active.agentId, rawText, { refreshOnly: true });
			case "team":
				return this.dispatchToTeam(active.teamId, rawText, { refreshOnly: true });
			default: {
				const _exhaustive: never = active;
				return false;
			}
		}
	}

	/**
	 * Where the text after a leading `@root` or `@brain` address starts (0 without one): the rest submits to root. An
	 * offset, not the stripped text, so the caller keeps the submission's pasted ranges aligned.
	 */
	rootAddressBodyStart(rawText: string): number {
		return /^\s*@(?:root|brain)\s+(?=\S)/.exec(rawText)?.[0].length ?? 0;
	}

	async handleChatCommand(rawText: string): Promise<void> {
		const [, rest] = splitHead(rawText);
		const [arg] = splitHead(rest);
		const port = this.host.getSessionPort();

		if (arg.length === 0) {
			this.host.openSelectorModal();
			return;
		}
		if (arg === "root" || arg === "brain") {
			await this.switchTarget(ROOT_TARGET);
			return;
		}
		if (arg.startsWith("team:")) {
			await this.openTeam(arg.slice(5), port);
			return;
		}
		if (!arg.startsWith("bot:") && port.getPersistentTeam(arg)) {
			await this.openTeam(arg, port);
			return;
		}
		const botId = arg.startsWith("bot:") ? arg.slice(4) : arg;
		await this.openBot(botId, port);
	}

	/** `/remote ...`: machines joined to this session as bots, and hubs this session joined. */
	async handleRemoteCommand(rawText: string): Promise<void> {
		const lanes = this.host.getSessionPort().backgroundLanes;
		if (!lanes) {
			this.host.showWarning(interfaceText().botTeam.remoteUnavailable);
			return;
		}
		await runRemoteCommand(
			rawText,
			{ hub: lanes.getRemoteHub(), reloadChannels: () => lanes.channels.reload() },
			this.host,
		);
	}

	async handleBotCommand(rawText: string): Promise<void> {
		const port = this.host.getSessionPort();
		const [, afterCommand] = splitHead(rawText);
		const [sub, rest] = splitHead(afterCommand);

		try {
			switch (sub) {
				case "":
					this.host.openSelectorModal();
					return;
				case "list":
					this.host.showStatus(formatBotList(port.listPersistentBots()));
					return;
				case "new":
				case "create":
				case "spawn":
					await this.createBot(rest, port);
					return;
				case "open":
				case "chat": {
					const [id] = splitHead(rest);
					await this.openBot(id, port);
					return;
				}
				case "soul":
					await this.editBotSoul(rest, port);
					return;
				case "lead":
				case "unlead":
					this.setBotLeader(rest, sub === "lead", port);
					return;
				case "rename":
					this.renameBot(rest, port);
					return;
				case "msg":
				case "send":
					await this.sendToBotFromCommand(rest, port, undefined);
					return;
				case "steer":
					await this.sendToBotFromCommand(rest, port, "follow_up");
					return;
				case "queue":
					await this.sendToBotFromCommand(rest, port, "queue");
					return;
				case "stop": {
					const [id] = splitHead(rest);
					const normId = normalizeBotOrTeamId(id, "agentId");
					const result = port.stopPersistentBot(normId);
					if (result.stopped) {
						this.host.showStatus(result.detail);
					} else {
						this.host.showWarning(result.detail);
					}
					if (!this.isRootChatActive()) {
						await this.refreshActiveChatView();
					}
					return;
				}
				case "retire": {
					const [id] = splitHead(rest);
					const normId = normalizeBotOrTeamId(id, "agentId");
					const result = port.retirePersistentBot(normId);
					if (result.retired) {
						this.host.showStatus(result.detail);
						if (this.activeTarget.kind === "bot" && this.activeTarget.agentId === normId) {
							await this.switchTarget(ROOT_TARGET);
						} else if (!this.isRootChatActive()) {
							await this.refreshActiveChatView();
						}
					} else {
						this.host.showWarning(result.detail);
					}
					return;
				}
				case "inbox":
					this.handleBotInboxCommand(rest, port);
					return;
				case "ack":
					this.handleBotAckCommand(rest, port);
					return;
				case "schedule":
				case "routine":
					await this.handleBotScheduleCommand(rest, port);
					return;
				case "daemon":
					await this.handleBotDaemonCommand(rest, port);
					return;
				default:
					this.host.showWarning(interfaceText().botTeam.botUsage);
			}
		} catch (error) {
			this.host.showError(errorMessage(error));
		}
	}

	async handleTeamCommand(rawText: string): Promise<void> {
		const port = this.host.getSessionPort();
		const [, afterCommand] = splitHead(rawText);
		const [sub, rest] = splitHead(afterCommand);

		try {
			switch (sub) {
				case "":
					if (port.listPersistentTeams().length > 0 || port.listPersistentBots().length > 0) {
						this.host.openSelectorModal();
					} else {
						this.host.showStatus(formatTeamList(port.listPersistentTeams()));
					}
					return;
				case "list":
					this.host.showStatus(formatTeamList(port.listPersistentTeams()));
					return;
				case "create":
				case "new":
					await this.createTeam(rest, port);
					return;
				case "members":
					await this.setTeamMembersFromCommand(rest, port);
					return;
				case "open":
				case "chat": {
					const [id] = splitHead(rest);
					await this.openTeam(id, port);
					return;
				}
				case "msg":
				case "send":
				case "broadcast": {
					const [id, body] = splitHead(rest);
					const teamId = normalizeBotOrTeamId(id, "teamId");
					if (body.length === 0) {
						this.host.showWarning(interfaceText().botTeam.teamMessageUsage);
						return;
					}
					await this.dispatchToTeam(teamId, body);
					return;
				}
				case "delete":
				case "rm": {
					const [id] = splitHead(rest);
					const teamId = normalizeBotOrTeamId(id, "teamId");
					if (port.deletePersistentTeam(teamId)) {
						this.host.showStatus(interfaceText().botTeam.teamDeleted(teamId));
						if (this.activeTarget.kind === "team" && this.activeTarget.teamId === teamId) {
							await this.switchTarget(ROOT_TARGET);
						}
					} else {
						this.host.showWarning(interfaceText().botTeam.teamNotFound(teamId));
					}
					return;
				}
				case "inbox":
					this.handleTeamInboxCommand(rest, port);
					return;
				case "ack":
					this.handleTeamAckCommand(rest, port);
					return;
				case "schedule":
				case "routine":
					await this.handleTeamScheduleCommand(rest, port);
					return;
				default:
					this.host.showWarning(interfaceText().botTeam.teamUsage);
			}
		} catch (error) {
			this.host.showError(errorMessage(error));
		}
	}

	private scheduleRefresh(): void {
		if (this.refreshQueued) return;
		this.refreshQueued = true;
		queueMicrotask(() => {
			this.refreshQueued = false;
			this.refreshActiveChatView().catch((error: unknown) => this.host.showError(errorMessage(error)));
		});
	}

	private renderBotChat(agentId: string): void {
		const text = interfaceText();
		const port = this.host.getSessionPort();
		const bot = port.listPersistentBots().find((b) => b.agentId === agentId);
		const messages = port.backgroundLanes?.botChat?.viewBotChatMessages(agentId) ?? port.readBotChatMessages(agentId);
		const routines = (port.getBotTeamStore?.().listRoutines() ?? []).filter(
			(r) => r.target.kind === "bot" && r.target.agentId === agentId,
		);

		const modelLabel = bot?.modelRef ?? text.chat.unknownModel;
		const thinking = bot?.thinkingLevel ?? text.chat.defaultThinking;
		const state = bot ? text.common.botState(bot.state) : text.chat.unknownState;
		const teams = bot && bot.teamIds.length > 0 ? text.chat.teams(bot.teamIds.join(", ")) : undefined;
		const routineLabel =
			routines.length > 0
				? text.chat.routines(routines.map((r) => `${r.routineId} (${routineScheduleLabel(r)})`).join(", "))
				: undefined;
		const detail = [bot?.description, bot?.currentSummary]
			.map((part) => botDisplayText(part))
			.filter(Boolean)
			.join(" · ");

		const remote = bot?.remote ? ` ${REMOTE_MARK} ${text.chat.remote}` : "";
		const lines = [
			theme.fg("accent", theme.bold(`${text.chat.liveBotChat(agentId)}${remote}`)) +
				theme.fg("muted", text.chat.botFacts(modelLabel, thinking, state)),
		];
		const secondLine = [teams, routineLabel, detail].filter((part): part is string => !!part).join("  ");
		if (secondLine.length > 0) {
			lines.push(theme.fg("text", secondLine));
		}
		const memoryPath = bot?.memoryFilePath ?? `~/.pi/agent/memory/bots/${agentId}.md`;
		const continuity = bot?.lastTranscriptRef
			? text.chat.resumedVia(`${bot.lastTranscriptRef.slice(0, 22)}…`)
			: undefined;
		const memoryParts = [text.chat.memory(memoryPath), continuity].filter((part): part is string => Boolean(part));
		lines.push(theme.fg("muted", memoryParts.join(" · ")));
		lines.push(theme.fg("muted", text.chat.directChatHint(agentId)));
		const headerSignature = JSON.stringify({ kind: "bot", agentId, bot: bot ?? null, routines });
		this.targetViews.renderTargetChat(
			`bot:${agentId}`,
			lines,
			headerSignature,
			messages,
			text.chat.noMessagesWith(agentId),
			(container, pending, msg, bylines) =>
				this.host.appendRenderedMessageToTarget(container, pending, msg, bylines),
		);
		port.getBotTeamStore?.().acknowledgeBotInbox(agentId, extractBotChatAckSnapshot(messages));
		this.host.ui.requestRender();
	}

	private renderTeamChat(teamId: string): void {
		const port = this.host.getSessionPort();
		const team = port.getPersistentTeam(teamId);
		const members = team?.memberAgentIds ?? [];
		const liveBots = port.listPersistentBots(undefined, teamId);
		const memberStatus = members
			.map((memberId) => {
				const bot = liveBots.find((b) => b.agentId === memberId);
				return `${botStateGlyph(bot?.state ?? "idle")} ${theme.fg(teamSpeakerTone(memberId), memberId)}`;
			})
			.join("  ");
		// A member at work gets a live line: its current step, in its own colour, so the group shows what each bot is doing.
		const working = members.flatMap((memberId) => {
			const state = liveBots.find((b) => b.agentId === memberId)?.state;
			if (state !== "running" && state !== "queued") return [];
			const activity =
				state === "queued"
					? interfaceText().chat.waitingToStart
					: currentActivity(port.readBotChatMessages(memberId, teamId));
			return [{ memberId, activity: activity ?? interfaceText().chat.starting }];
		});
		const routines = (port.getBotTeamStore?.().listRoutines() ?? []).filter(
			(r) => r.target.kind === "team" && r.target.teamId === teamId,
		);
		const messages = port.readTeamChatMessages(teamId);

		const routineLine =
			routines.length > 0
				? `  ⏱ ${routines.map((r) => `${r.routineId} ${routineScheduleLabel(r)}`).join(", ")}`
				: "";
		// The members' own glyphs say who is working; the hint is the one thing a newcomer to the group needs.
		const teamName = botDisplayText(team?.name) || teamId;
		const lines = [
			theme.fg("accent", theme.bold(`◆ ${teamName}`)) +
				`  ${memberStatus.length > 0 ? memberStatus : theme.fg("muted", interfaceText().chat.noMembers)}${theme.fg("muted", routineLine)}`,
			theme.fg("dim", interfaceText().chat.teamHint),
		];
		const headerSignature = JSON.stringify({
			kind: "team",
			teamId,
			team: team ?? null,
			memberStatus,
			routines,
			working,
		});
		this.targetViews.renderTargetChat(
			`team:${teamId}`,
			lines,
			headerSignature,
			messages,
			interfaceText().chat.noTeamMessages(teamId),
			(container, pending, msg, bylines) =>
				this.host.appendRenderedMessageToTarget(container, pending, msg, bylines),
			working.map(
				({ memberId, activity }) =>
					`${theme.fg(teamSpeakerTone(memberId), `◐ ${memberId}`)} ${theme.fg("muted", activity)}`,
			),
		);
		const incarnation = team ? teamIncarnation(team) : undefined;
		port.getBotTeamStore?.().acknowledgeTeamInbox(teamId, extractTeamChatAckSnapshot(messages, incarnation));
		this.host.ui.requestRender();
	}

	/**
	 * Send a prompt to one bot. With `refreshOnly`, the prompt came from an open bot chat, so the view
	 * refreshes instead of posting a status line.
	 */
	private async dispatchToBot(
		agentId: string,
		body: string,
		options: { refreshOnly?: boolean } = {},
	): Promise<boolean> {
		try {
			const result = await this.host.getSessionPort().sendOperatorMessageToBot(agentId, body, {
				answerInSession: this.isRootChatActive(),
				// Only the status line below shows why the message waits: an open chat's send leaves that to the bot's host.
				showsWaits: !options.refreshOnly,
			});
			if (options.refreshOnly || !this.isRootChatActive()) {
				await this.refreshActiveChatView();
			}
			if (!options.refreshOnly) {
				this.host.showStatus(formatBotSend(agentId, result));
			}
		} catch (error) {
			this.host.showError(errorMessage(error));
		}
		return true;
	}

	private async dispatchToTeam(
		teamId: string,
		body: string,
		options: { refreshOnly?: boolean } = {},
	): Promise<boolean> {
		try {
			const result = await this.host.getSessionPort().sendOperatorMessageToTeam(teamId, body);
			if (options.refreshOnly || !this.isRootChatActive()) {
				await this.refreshActiveChatView();
			}
			if (!options.refreshOnly) {
				this.host.showStatus(formatTeamSend(teamId, result.deliveries));
			}
		} catch (error) {
			this.host.showError(errorMessage(error));
		}
		return true;
	}

	private async openBot(rawId: string, port: BotTeamChatSessionPort): Promise<void> {
		const agentId = normalizeBotOrTeamId(rawId, "agentId");
		const known = port.listPersistentBots().some((b) => b.agentId === agentId);
		if (!known) {
			this.host.showWarning(interfaceText().botTeam.botNotFound(agentId));
			return;
		}
		await this.switchTarget({ kind: "bot", agentId });
	}

	private async openTeam(rawId: string, port: BotTeamChatSessionPort): Promise<void> {
		const teamId = normalizeBotOrTeamId(rawId, "teamId");
		if (!port.getPersistentTeam(teamId)) {
			this.host.showWarning(interfaceText().botTeam.teamNotFoundCreate(teamId));
			return;
		}
		await this.switchTarget({ kind: "team", teamId });
	}

	private async createBot(rest: string, port: BotTeamChatSessionPort): Promise<void> {
		const [rawId, afterIdRaw] = splitHead(rest);
		const agentId = normalizeBotOrTeamId(rawId, "agentId");
		// --write lets the bot edit files; its replies are then structured reports rather than chat.
		const [maybeFlag, afterFlag] = splitHead(afterIdRaw);
		const canWrite = maybeFlag === "--write";
		const afterId = canWrite ? afterFlag : afterIdRaw;
		const [maybeModel, afterModel] = splitHead(afterId);
		// A token that names a registry model is the model; anything else begins the soul.
		const hasModel = isModelReference(maybeModel, port.modelRegistry.getAll());
		const modelSpec = port.resolveModelSpec(hasModel ? maybeModel : undefined);
		const soul = (hasModel ? afterModel : afterId).trim();
		const bot = port.upsertPersistentBot({
			agentId,
			displayName: displayNameFor(agentId),
			provider: modelSpec.provider,
			modelId: modelSpec.modelId,
			thinkingLevel: modelSpec.thinkingLevel,
			soul: soul.length > 0 ? soul : undefined,
			createdBy: "owner",
			...(canWrite ? { canWrite } : {}),
		});
		await this.switchTarget({ kind: "bot", agentId: bot.agentId });
		this.host.showStatus(interfaceText().botTeam.botCreated(bot.agentId, bot.provider, bot.modelId));
	}

	/** The persistent bot a `/bot` subcommand names, or a warning (usage, or no such bot) and undefined. */
	private namedPersistentBot(
		rest: string,
		usage: string,
		port: BotTeamChatSessionPort,
	): PersistentBotView | undefined {
		const [rawId] = splitHead(rest);
		if (rawId.length === 0) {
			this.host.showWarning(interfaceText().botTeam.usage(usage));
			return undefined;
		}
		const agentId = normalizeBotOrTeamId(rawId, "agentId");
		const bot = port.listPersistentBots().find((b) => b.agentId === agentId && b.persistent);
		if (!bot) this.host.showWarning(interfaceText().botTeam.botNotFoundSoul(agentId));
		return bot;
	}

	/** `/bot rename <id> <name...>`: what the screen shows for the bot; its id, the handle typed after `@`, stays. */
	private renameBot(rest: string, port: BotTeamChatSessionPort): void {
		const bot = this.namedPersistentBot(rest, "/bot rename <id> <name...>", port);
		if (!bot) return;
		const name = splitHead(rest)[1].trim();
		if (name.length === 0 || name.length > 60) {
			this.host.showWarning(interfaceText().botTeam.usageLength(interfaceText().botTeam.renameUsage));
			return;
		}
		port.upsertPersistentBot({ agentId: bot.agentId, displayName: name });
		this.host.showStatus(interfaceText().botTeam.botRenamed(bot.agentId, name));
	}

	/** `/bot lead <id>` and `/bot unlead <id>`: only the owner makes a bot a leader; its bots come from the orchestrator. */
	private setBotLeader(rest: string, leader: boolean, port: BotTeamChatSessionPort): void {
		const bot = this.namedPersistentBot(rest, `/bot ${leader ? "lead" : "unlead"} <id>`, port);
		if (!bot) return;
		port.upsertPersistentBot({ agentId: bot.agentId, leader });
		this.host.showStatus(
			leader ? interfaceText().botTeam.leaderOn(bot.agentId) : interfaceText().botTeam.leaderOff(bot.agentId),
		);
	}

	/** `/bot soul <id>`: edit the bot's soul in a panel and store it through the same write path as `/bot new`. */
	private async editBotSoul(rest: string, port: BotTeamChatSessionPort): Promise<void> {
		const bot = this.namedPersistentBot(rest, "/bot soul <id>", port);
		if (!bot) return;
		const agentId = bot.agentId;
		const edited = await this.host.promptForEdit(interfaceText().botTeam.soulEditorTitle(agentId), bot.soul ?? "");
		if (edited === undefined) {
			this.host.showStatus(interfaceText().botTeam.soulCancelled);
			return;
		}
		if (edited.trim() === (bot.soul ?? "")) {
			this.host.showStatus(interfaceText().botTeam.soulUnchanged(agentId));
			return;
		}
		// A rejected soul and a bot with a live worker both throw with their reason; the command handler shows it.
		const saved = port.upsertPersistentBot({ agentId, soul: edited });
		this.host.showStatus(
			saved.soul
				? interfaceText().botTeam.soulSaved(agentId, saved.soul.length)
				: interfaceText().botTeam.soulCleared(agentId),
		);
	}

	private async sendToBotFromCommand(
		rest: string,
		port: BotTeamChatSessionPort,
		mode: "follow_up" | "queue" | undefined,
	): Promise<void> {
		const [rawId, body] = splitHead(rest);
		const agentId = normalizeBotOrTeamId(rawId, "agentId");
		if (body.length === 0) {
			this.host.showWarning(interfaceText().botTeam.botMessageUsage);
			return;
		}
		const result = await port.sendOperatorMessageToBot(agentId, body, {
			...(mode ? { mode } : {}),
			answerInSession: this.isRootChatActive(),
			showsWaits: true,
		});
		if (!this.isRootChatActive()) {
			await this.refreshActiveChatView();
		}
		this.host.showStatus(formatBotSend(agentId, result));
	}

	private ensureTeamMembersExist(memberAgentIds: readonly string[], port: BotTeamChatSessionPort): void {
		for (const memberId of memberAgentIds) {
			if (!port.listPersistentBots().some((b) => b.agentId === memberId)) {
				const defaultSpec = port.resolveModelSpec();
				port.upsertPersistentBot({
					agentId: memberId,
					provider: defaultSpec.provider,
					modelId: defaultSpec.modelId,
					thinkingLevel: defaultSpec.thinkingLevel,
				});
			}
		}
	}

	private async createTeam(rest: string, port: BotTeamChatSessionPort): Promise<void> {
		const [rawId, afterId] = splitHead(rest);
		const teamId = normalizeBotOrTeamId(rawId, "teamId");
		const [rawMembers, description] = splitHead(afterId);
		const memberAgentIds = parseIdList(rawMembers);
		this.ensureTeamMembersExist(memberAgentIds, port);
		const team = port.upsertPersistentTeam({
			teamId,
			description: description.trim().length > 0 ? description.trim() : undefined,
			memberAgentIds,
		});
		await this.switchTarget({ kind: "team", teamId: team.teamId });
		this.host.showStatus(interfaceText().botTeam.teamCreated(team.teamId, team.memberAgentIds.join(", ")));
	}

	private async setTeamMembersFromCommand(rest: string, port: BotTeamChatSessionPort): Promise<void> {
		const [rawId, rawMembers] = splitHead(rest);
		const teamId = normalizeBotOrTeamId(rawId, "teamId");
		const memberAgentIds = parseIdList(rawMembers);
		this.ensureTeamMembersExist(memberAgentIds, port);
		const team = port.setPersistentTeamMembers(teamId, memberAgentIds);
		if (this.activeTarget.kind === "team" && this.activeTarget.teamId === team.teamId) {
			await this.refreshActiveChatView();
		}
		this.host.showStatus(
			interfaceText().botTeam.teamMembers(team.teamId, team.memberAgentIds.join(", ") || undefined),
		);
	}

	private handleBotInboxCommand(rest: string, port: BotTeamChatSessionPort): void {
		const words = interfaceText().botTeam;
		const store = port.getBotTeamStore?.();
		if (!store) {
			this.host.showWarning(words.botStoreUnavailable);
			return;
		}
		const [rawId] = splitHead(rest);
		const targetBotId = rawId
			? normalizeBotOrTeamId(rawId, "agentId")
			: this.activeTarget.kind === "bot"
				? this.activeTarget.agentId
				: undefined;
		if (targetBotId) {
			const entries = store.listBotInbox(targetBotId, 10);
			if (entries.length === 0) {
				this.host.showStatus(words.inboxEmptyBot(targetBotId));
				return;
			}
			const lines = entries.map(
				(e) =>
					`${e.unread ? "●" : "○"} [${new Date(e.timestamp).toISOString()}] (${e.kind}:${e.targetId}) ${e.sender}: ${e.text.replace(/\r?\n+/g, " ").slice(0, 120)}`,
			);
			this.host.showStatus(words.inboxBot(targetBotId, lines.join("\n")));
			return;
		}
		const bots = port.listPersistentBots();
		const teams = port.listPersistentTeams();
		const summary: string[] = [];
		for (const bot of bots) {
			if ((bot.unreadCount ?? 0) > 0 || bot.lastSummary) {
				summary.push(
					words.inboxBotRow(
						bot.agentId,
						bot.unreadCount ?? 0,
						(bot.lastSummary ?? words.noSummary).replace(/\r?\n+/g, " ").slice(0, 100),
					),
				);
			}
		}
		for (const team of teams) {
			if ((team.unreadCount ?? 0) > 0) summary.push(words.inboxTeamRow(team.teamId, team.unreadCount ?? 0));
		}
		this.host.showStatus(summary.length > 0 ? words.inboxOverview(summary.join("\n")) : words.inboxesCaughtUp);
	}

	private handleBotAckCommand(rest: string, port: BotTeamChatSessionPort): void {
		this.handleInboxAck("bot", rest, port);
	}

	private handleTeamAckCommand(rest: string, port: BotTeamChatSessionPort): void {
		this.handleInboxAck("team", rest, port);
	}

	private handleInboxAck(kind: "bot" | "team", rest: string, port: BotTeamChatSessionPort): void {
		const words = interfaceText().botTeam;
		const store = port.getBotTeamStore?.();
		if (!store) {
			this.host.showWarning(words.storeUnavailable);
			return;
		}
		const [rawId] = splitHead(rest);
		if (!rawId || rawId === "all") {
			const count = store.acknowledgeAllInboxes();
			this.host.showStatus(words.inboxAcknowledgedAll(count));
			this.host.ui.requestRender();
			return;
		}
		const normId = normalizeBotOrTeamId(rawId, kind === "bot" ? "agentId" : "teamId");
		const acknowledged = kind === "bot" ? store.acknowledgeBotInbox(normId) : store.acknowledgeTeamInbox(normId);
		if (acknowledged) {
			this.host.showStatus(words.inboxAcknowledged(kind, normId));
			this.host.ui.requestRender();
		} else {
			this.host.showWarning(words.notFound(kind, normId));
		}
	}

	private handleTeamInboxCommand(rest: string, port: BotTeamChatSessionPort): void {
		const words = interfaceText().botTeam;
		const store = port.getBotTeamStore?.();
		if (!store) {
			this.host.showWarning(words.teamStoreUnavailable);
			return;
		}
		const [rawId] = splitHead(rest);
		const targetTeamId = rawId
			? normalizeBotOrTeamId(rawId, "teamId")
			: this.activeTarget.kind === "team"
				? this.activeTarget.teamId
				: undefined;
		if (!targetTeamId) {
			this.handleBotInboxCommand("", port);
			return;
		}
		const entries = store.listTeamInbox(targetTeamId, 10);
		if (entries.length === 0) {
			this.host.showStatus(words.inboxEmptyTeam(targetTeamId));
			return;
		}
		const lines = entries.map(
			(e) =>
				`${e.unread ? "●" : "○"} [${new Date(e.timestamp).toISOString()}] ${e.sender}: ${e.text.replace(/\r?\n+/g, " ").slice(0, 120)}`,
		);
		this.host.showStatus(words.inboxTeam(targetTeamId, lines.join("\n")));
	}

	private async handleBotScheduleCommand(rest: string, port: BotTeamChatSessionPort): Promise<void> {
		await this.handleSchedule("bot", rest, port);
	}

	private async handleTeamScheduleCommand(rest: string, port: BotTeamChatSessionPort): Promise<void> {
		await this.handleSchedule("team", rest, port);
	}

	private async handleSchedule(kind: "bot" | "team", rest: string, port: BotTeamChatSessionPort): Promise<void> {
		const store = port.getBotTeamStore?.();
		if (!store) {
			this.host.showWarning(interfaceText().botTeam.storeUnavailable);
			return;
		}
		store.reload();
		const [sub, subRest] = splitHead(rest);
		if (!sub || sub === "list") {
			const routines = store
				.listRoutines()
				.filter((r) => (kind === "team" ? r.target.kind === "team" : r.target.kind !== "session"));
			const latest = store.latestBotOccurrenceIds();
			this.host.showStatus(
				formatRoutineList(routines, port.backgroundLanes?.routineAwayReader?.(), (routine) =>
					routineJobStatusLines(store, routine, latest),
				),
			);
			return;
		}
		if (sub === "rm" || sub === "delete") {
			const [id] = splitHead(subRest);
			const routineId = normalizeBotOrTeamId(id, "routineId");
			const routine = chatRoutine(store, routineId);
			if (routine && store.deleteRoutine(routineId, routine.revision)) {
				this.host.showStatus(interfaceText().botTeam.routineDeleted(routineId));
				this.host.ui.requestRender();
			} else {
				this.host.showWarning(interfaceText().botTeam.routineNotFound(routineId));
			}
			return;
		}
		if (kind === "bot" && (sub === "run" || sub === "tick")) {
			const [id] = splitHead(subRest);
			if (id) chatRoutine(store, normalizeBotOrTeamId(id, "routineId"));
			const res = await port.tickPersistentRoutines?.(id ? normalizeBotOrTeamId(id, "routineId") : undefined);
			const words = interfaceText().botTeam;
			this.host.showStatus(
				res
					? words.routinesDispatched(
							res.dispatched.join(", ") || words.none,
							res.failed.length ? words.routinesDispatchedFailures(res.failed.join("; ")) : "",
						)
					: words.routineTickUnavailable,
			);
			return;
		}
		if (sub === "add" || sub === "set") {
			const [rawRoutineId, afterRoutineId] = splitHead(subRest);
			const [rawTargetId, afterTargetId] = splitHead(afterRoutineId);
			const [rawInterval, prompt] = splitHead(afterTargetId);
			if (!rawRoutineId || !rawTargetId || !rawInterval || !prompt.trim()) {
				this.host.showWarning(interfaceText().botTeam.scheduleUsage(kind, kind));
				return;
			}
			const intervalMs = parseDurationIntervalMs(rawInterval);
			const existing = chatRoutine(store, normalizeBotOrTeamId(rawRoutineId, "routineId"));
			const revision = existing ? { expectedRevision: existing.revision } : { createOnly: true };
			if (kind === "bot") {
				const agentId = normalizeBotOrTeamId(rawTargetId, "agentId");
				this.ensureTeamMembersExist([agentId], port);
				if (!port.backgroundLanes) throw new Error("Save the bot schedule from its project session.");
				const routine = store.upsertRoutine({
					...revision,
					routineId: rawRoutineId,
					target: { kind: "bot", agentId },
					...port.backgroundLanes.captureBotScheduleOrigin(),
					schedule: { kind: "interval", intervalMs },
					prompt,
				});
				const saved = interfaceText().botTeam.routineScheduledBot(
					routine.routineId,
					agentId,
					routineScheduleLabel(routine),
				);
				this.host.showStatus(
					`${saved}\n${formatRoutineList([routine], port.backgroundLanes?.routineAwayReader?.())}`,
				);
			} else {
				const teamId = normalizeBotOrTeamId(rawTargetId, "teamId");
				if (!port.getPersistentTeam(teamId)) {
					this.host.showWarning(interfaceText().botTeam.teamNotFoundSchedule(teamId));
					return;
				}
				const routine = store.upsertRoutine({
					...revision,
					routineId: rawRoutineId,
					target: { kind: "team", teamId },
					schedule: { kind: "interval", intervalMs },
					prompt,
				});
				this.host.showStatus(
					interfaceText().botTeam.routineScheduledTeam(routine.routineId, teamId, routineScheduleLabel(routine)),
				);
			}
			this.host.ui.requestRender();
			return;
		}
		this.host.showWarning(
			interfaceText().botTeam.usage(
				`/${kind} schedule [list | add <routineId> <${kind}Id> <interval> <prompt...> | rm <routineId>${kind === "bot" ? " | run [routineId]" : ""}]`,
			),
		);
	}

	private async handleBotDaemonCommand(rest: string, port: BotTeamChatSessionPort): Promise<void> {
		const [sub, subRest] = splitHead(rest);
		switch (sub) {
			case "":
			case "status": {
				const status = port.getPersistentBotDaemonStatus?.() ?? port.getBotTeamStore?.().getDaemonStatus();
				if (!status) {
					this.host.showWarning(interfaceText().botTeam.daemonStatusUnavailable);
					return;
				}
				this.host.showStatus(describeBotDaemonStatusLines(status, port).join("\n"));
				return;
			}
			case "service": {
				const awayService = port.backgroundLanes?.getAwayService();
				if (!awayService) {
					this.host.showWarning(interfaceText().botTeam.awayServiceUnavailable);
					return;
				}
				const [action] = splitHead(subRest);
				if (action === "" || action === "status") {
					this.host.showStatus((await awayService.status()).join("\n"));
					return;
				}
				if (action === "install" || action === "uninstall") {
					const outcome = action === "install" ? await awayService.install() : await awayService.uninstall();
					if (outcome.ok) this.host.showStatus(outcome.detail);
					else this.host.showWarning(outcome.detail);
					return;
				}
				this.host.showWarning(interfaceText().botTeam.daemonServiceUsage);
				return;
			}
			case "start": {
				const res = port.startPersistentBotDaemon?.();
				if (!res) {
					this.host.showWarning(interfaceText().botTeam.daemonStartUnavailable);
					return;
				}
				const detail = describeBotDaemonLaunch(res.outcome, interfaceText());
				if (res.started) this.host.showStatus(detail);
				else this.host.showWarning(detail);
				return;
			}
			case "stop": {
				const res = port.stopPersistentBotDaemon?.();
				if (!res) {
					this.host.showWarning(interfaceText().botTeam.daemonStopUnavailable);
					return;
				}
				const detail = describeBotDaemonStop(res.outcome, interfaceText().botTeam);
				if (res.stopped) this.host.showStatus(detail);
				else this.host.showWarning(detail);
				return;
			}
			case "tick": {
				const res = await port.tickPersistentRoutines?.();
				const words = interfaceText().botTeam;
				this.host.showStatus(
					res ? words.tickDispatched(res.dispatched.join(", ") || words.none) : words.tickUnavailable,
				);
				return;
			}
			default:
				this.host.showWarning(interfaceText().botTeam.daemonUsage);
		}
	}
}
