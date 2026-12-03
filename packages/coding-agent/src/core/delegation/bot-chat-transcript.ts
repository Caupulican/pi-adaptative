/**
 * The chat an operator reads for a bot or a group. A bot's direct chat is read from its home alone, whichever process wrote
 * it: its own session's conversation with the owner and the worker runs its history index holds (what ran as a worker
 * before the bot had a session of its own, and the sends that still run as workers, each indexed when it is bound), shaped
 * into the messages the chat view draws and merged in by time. A machine joined over the link reads the remote hub's chat;
 * a group's chat is the group's worker conversation with the bot in this session, with the lane and group records as the
 * fallback when none exists, and a group's own message log. It reads through the ports the coordinator gives it and never
 * builds a worker, a store or a hub itself.
 */
import { resolve } from "node:path";
import type { AssistantMessage } from "@caupulican/pi-ai";
import { harnessLog } from "../../kernel/harness-log.ts";
import {
	messageContentEpoch,
	sessionMessageEntryIdOf,
	stampSessionMessageEntryId,
} from "../../kernel/message-revision.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { workerControlOf } from "../../kernel/worker-control-stamp.ts";
import { isModelFacingText } from "../../presentation/plain-text.ts";
import type { LaneRecord } from "../autonomy/lane-tracker.ts";
import { BotChatChronology, followedBotTranscript, mergeByTime } from "../bots/bot-chat-chronology.ts";
import { type BotHistoryRead, MAX_HISTORY_MESSAGES } from "../bots/bot-history.ts";
import type { BotSessionHost } from "../bots/bot-session-host.ts";
import { interfaceText } from "../language/interface-text.ts";
import { defaultFallbackWorkhorseModelId } from "../models/latest-model-selector.ts";
import type { RemoteHubController } from "../remote/hub-controller.ts";
import { botChatOperatorText, botReplyText } from "./bot-chat-text.ts";
import type { BotRuntimeBindings } from "./bot-runtime-bindings.ts";
import { isSyntheticBotReplyId } from "./bot-team-routine-helpers.ts";
import {
	normalizeBotOrTeamId,
	type PersistentBotRecord,
	type PersistentBotTeamStore,
	teamIncarnation,
} from "./persistent-bot-team-store.ts";
import type { WorkerConversation } from "./worker-conversation-store.ts";
import { SUBMIT_REPORT_TOOL_NAME } from "./worker-report.ts";
import type { DeepReadonly } from "./worker-transcript-provider-history.ts";

/** What the chat reads from the coordinator: the roster store, the hub's chat, the worker transcript and the lane records. */
export interface BotChatHost {
	getBotTeamStore(): PersistentBotTeamStore;
	getRemoteHub(): Pick<RemoteHubController, "chat">;
	openWorkerTranscript(agentId: string): WorkerConversation | undefined;
	getLaneRecords(): LaneRecord[];
	/**
	 * The bots' own conversations: a bot's session, loaded or on disk, its earlier worker conversations from its home, what
	 * waits in its inbox for the host of its session (or was refused by it), and what its session told the owner.
	 */
	readonly botSessions: Pick<BotSessionHost, "readMessages" | "readHistory" | "readInbox" | "readNotices">;
}

const MAX_LIVE_OVERLAY_CACHE_BOTS = 8;
const EMPTY_CURRENT: readonly AgentMessage[] = Object.freeze([]);

/** Reads the chat of a bot (its own generation, or a group's) and the message log of a group. */
export class BotChatTranscript {
	private readonly botBindings: Pick<BotRuntimeBindings, "runtime">;
	private readonly host: BotChatHost;
	private readonly chronology = new BotChatChronology();
	/** Each history read as the chat draws it, keyed by excluded live transcript so caches stay reusable. */
	private readonly shapedHistory = new WeakMap<BotHistoryRead, Map<string, AgentMessage[]>>();
	private readonly liveOverlayCache = new Map<
		string,
		{
			readonly history: BotHistoryRead;
			readonly liveKey: string;
			readonly epoch: number;
			readonly rawSlice: readonly DeepReadonly<AgentMessage>[];
			readonly combined: AgentMessage[];
		}
	>();
	private readonly syntheticSummaryCache = new Map<
		string,
		{
			readonly source: readonly AgentMessage[];
			sourceCount: number;
			readonly epoch: number;
			readonly replyId: string | undefined;
			readonly summary: string;
			readonly provider: string | undefined;
			readonly modelId: string | undefined;
			readonly botOutcomeAt: number | undefined;
			readonly summaryTimestamp: number;
			readonly result: AgentMessage[];
		}
	>();

	constructor(botBindings: Pick<BotRuntimeBindings, "runtime">, host: BotChatHost) {
		this.botBindings = botBindings;
		this.host = host;
	}

	private createSyntheticBotSummaryMessage(bot: PersistentBotRecord | undefined, summary: string): AssistantMessage {
		const msg: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: `[Prior turn summary]: ${summary}` }],
			api: "anthropic-messages",
			provider: bot?.provider ?? "anthropic",
			model: bot?.modelId ?? defaultFallbackWorkhorseModelId(),
			usage: {
				totalTokens: 0,
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			stopReason: "stop",
			timestamp: bot?.lastOutcomeAt ?? bot?.lastMessageAt ?? Date.now(),
		};
		if (bot?.lastReplyId) stampSessionMessageEntryId(msg, bot.lastReplyId);
		return msg;
	}

	private withSyntheticBotSummary(
		normId: string,
		chat: readonly AgentMessage[],
		bot: PersistentBotRecord | undefined,
	): readonly AgentMessage[] {
		if (!bot?.lastSummary) {
			this.syntheticSummaryCache.delete(normId);
			return chat;
		}
		if (chat.length > 0 && !isSyntheticBotReplyId(bot.lastReplyId)) {
			this.syntheticSummaryCache.delete(normId);
			return chat;
		}
		const epoch = messageContentEpoch();
		const outcomeAt = bot.lastOutcomeAt ?? bot.lastMessageAt;
		const cached = this.syntheticSummaryCache.get(normId);
		if (
			cached &&
			cached.source === chat &&
			cached.epoch === epoch &&
			cached.replyId === bot.lastReplyId &&
			cached.summary === bot.lastSummary &&
			cached.provider === bot.provider &&
			cached.modelId === bot.modelId &&
			cached.botOutcomeAt === outcomeAt &&
			chat.length >= cached.sourceCount
		) {
			if (chat.length === cached.sourceCount) return cached.result;
			let canAppend = cached.sourceCount > 0;
			if (canAppend) {
				for (let i = cached.sourceCount; i < chat.length; i++) {
					const msg = chat[i]!;
					if (
						(msg.role === "assistant" && sessionMessageEntryIdOf(msg) === bot.lastReplyId) ||
						(msg.timestamp ?? 0) <= cached.summaryTimestamp
					) {
						canAppend = false;
						break;
					}
				}
			}
			if (canAppend) {
				for (let i = cached.sourceCount; i < chat.length; i++) cached.result.push(chat[i]!);
				cached.sourceCount = chat.length;
				return cached.result;
			}
		}
		if (
			chat.length > 0 &&
			chat.some((msg) => msg.role === "assistant" && sessionMessageEntryIdOf(msg) === bot.lastReplyId)
		) {
			this.syntheticSummaryCache.delete(normId);
			return chat;
		}
		const synthetic = this.createSyntheticBotSummaryMessage(bot, bot.lastSummary);
		const result = chat.length === 0 ? [synthetic] : mergeByTime(chat, [synthetic]);
		followedBotTranscript(result);
		this.syntheticSummaryCache.delete(normId);
		this.syntheticSummaryCache.set(normId, {
			source: chat,
			sourceCount: chat.length,
			epoch,
			replyId: bot.lastReplyId,
			summary: bot.lastSummary,
			provider: bot.provider,
			modelId: bot.modelId,
			botOutcomeAt: outcomeAt,
			summaryTimestamp: synthetic.timestamp,
			result,
		});
		if (this.syntheticSummaryCache.size > MAX_LIVE_OVERLAY_CACHE_BOTS) {
			const oldest = this.syntheticSummaryCache.keys().next().value;
			if (oldest !== undefined) this.syntheticSummaryCache.delete(oldest);
		}
		return result;
	}

	/** The bot's chat with the owner: its own session's conversation, after what ran as a worker before or beside it. */
	readBotChatMessages(agentId: string, teamId?: string): AgentMessage[] {
		return this.viewBotChatMessages(agentId, teamId).slice();
	}

	viewBotChatMessages(agentId: string, teamId?: string): readonly AgentMessage[] {
		const normId = normalizeBotOrTeamId(agentId, "agentId");
		const bot = this.host.getBotTeamStore().getBot(normId);
		if (bot?.remote) return this.host.getRemoteHub().chat(normId);
		// A group's chat is the group's own conversation with the bot, still a worker.
		if (teamId) return this.readGroupChatMessages(normId, teamId);
		// Nothing here resolves through this session's bindings or transcripts: another process reads the same chat.
		const history = this.host.botSessions.readHistory(normId);
		const current = this.host.botSessions.readMessages(normId) ?? EMPTY_CURRENT;
		const inbox = this.inboxMessages(normId, bot);
		const runtime = this.botBindings.runtime(normId);
		const live = this.readLiveWorkerContext(normId, runtime);
		if (live && live.rawMessages.length > 0) {
			const rawSlice =
				live.rawMessages.length > MAX_HISTORY_MESSAGES
					? live.rawMessages.slice(-MAX_HISTORY_MESSAGES)
					: live.rawMessages;
			const resolvedLiveFile = live.sessionFile ? resolve(live.sessionFile) : undefined;
			const liveKey = resolvedLiveFile ? `file:${resolvedLiveFile}` : `runtime:${runtime}`;
			const epoch = messageContentEpoch();
			const cached = this.liveOverlayCache.get(normId);
			let earlierWithLive: AgentMessage[] | undefined;
			if (
				cached &&
				cached.history === history &&
				cached.liveKey === liveKey &&
				cached.epoch === epoch &&
				cached.rawSlice.length === rawSlice.length &&
				cached.rawSlice.every((message, index) => message === rawSlice[index])
			) {
				this.liveOverlayCache.delete(normId);
				this.liveOverlayCache.set(normId, cached);
				earlierWithLive = cached.combined;
			} else {
				const liveMessages = this.shapeWorkerMessages(rawSlice);
				if (liveMessages && liveMessages.length > 0) {
					const earlier = this.shapeHistory(history, resolvedLiveFile, resolvedLiveFile ? undefined : runtime);
					const merged = mergeByTime(earlier, liveMessages);
					earlierWithLive = merged.length > MAX_HISTORY_MESSAGES ? merged.slice(-MAX_HISTORY_MESSAGES) : merged;
					this.liveOverlayCache.delete(normId);
					this.liveOverlayCache.set(normId, { history, liveKey, epoch, rawSlice, combined: earlierWithLive });
					if (this.liveOverlayCache.size > MAX_LIVE_OVERLAY_CACHE_BOTS) {
						const oldest = this.liveOverlayCache.keys().next().value;
						if (oldest !== undefined) this.liveOverlayCache.delete(oldest);
					}
				}
			}
			if (earlierWithLive) {
				return this.withSyntheticBotSummary(normId, this.chronology.view(earlierWithLive, current, inbox), bot);
			}
		}
		this.liveOverlayCache.delete(normId);
		const earlier = this.shapeHistory(history, undefined, undefined);
		return this.withSyntheticBotSummary(normId, this.chronology.view(earlier, current, inbox), bot);
	}

	private readLiveWorkerContext(
		agentId: string,
		runtime: string,
	): { rawMessages: readonly DeepReadonly<AgentMessage>[]; sessionFile: string | undefined } | undefined {
		try {
			const liveWorker = this.host.openWorkerTranscript(runtime);
			if (!liveWorker) return undefined;
			return {
				rawMessages: liveWorker.getProviderContext({ maxMessages: MAX_HISTORY_MESSAGES }).messages,
				sessionFile: liveWorker.getResumeContext?.().sessionFile,
			};
		} catch (error) {
			harnessLog.warn("bot-chat", "failed to read live worker transcript", {
				agentId,
				runtime,
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
	}

	private shapeHistory(
		history: BotHistoryRead,
		excludeSessionFile: string | undefined,
		excludeRuntime: string | undefined,
	): AgentMessage[] {
		const resolvedExclude = excludeSessionFile ? resolve(excludeSessionFile) : undefined;
		const cacheKey = resolvedExclude ? `file:${resolvedExclude}` : excludeRuntime ? `runtime:${excludeRuntime}` : "";
		let byKey = this.shapedHistory.get(history);
		if (!byKey) {
			byKey = new Map();
			this.shapedHistory.set(history, byKey);
		}
		const cached = byKey.get(cacheKey);
		if (cached) return cached;
		const runs = history.runs.filter((run) => {
			if (resolvedExclude) return !run.sessionFile || resolve(run.sessionFile) !== resolvedExclude;
			if (excludeRuntime) return run.runtime !== excludeRuntime;
			return true;
		});
		const earlier = runs.reduce<AgentMessage[]>(
			(all, run) => mergeByTime(all, this.shapeWorkerMessages(run.messages) ?? []),
			[],
		);
		byKey.set(cacheKey, earlier);
		return earlier;
	}

	/**
	 * What the bot's inbox holds, drawn in its chat and never sent to a model: each message another session sent that waits
	 * for the session hosting the bot, each one that session refused, with its reason, and each notice its session raised
	 * for the owner (a warning, a turn that failed or was stopped at its bound). Mail shows its words as the owner reads
	 * them (its origin's `shown`), never the frame written for the model.
	 */
	private inboxMessages(agentId: string, bot?: PersistentBotRecord): AgentMessage[] {
		const words = interfaceText().botTeam;
		const { waiting, refused } = this.host.botSessions.readInbox(agentId);
		const line = (content: string, timestamp: number, details?: Record<string, unknown>): AgentMessage => ({
			role: "custom",
			customType: "bot-inbox",
			content,
			display: true,
			...(details ? { details } : {}),
			timestamp,
		});
		const notices = this.host.botSessions
			.readNotices(agentId)
			.map((notice) => line(notice.text, notice.at, { botNoticeId: notice.id }));
		const markedId = bot?.lastNotice?.id;
		if (
			bot?.lastNotice &&
			markedId &&
			!notices.some(
				(row) =>
					row.role === "custom" &&
					(row.details as { botNoticeId?: unknown } | undefined)?.botNoticeId === markedId,
			)
		) {
			notices.push(line(bot.lastNotice.text, bot.lastNotice.at, { botNoticeId: markedId }));
		}
		return [
			...refused.map(({ message }) =>
				line(words.botInboxRefusedLine(message.reason, message.origin?.shown ?? message.text), message.at),
			),
			...waiting.map(({ message }) =>
				line(words.botInboxWaitingLine(message.origin?.shown ?? message.text), message.at),
			),
			...notices,
		].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
	}

	/**
	 * A worker conversation's messages as the chat draws them; undefined when it holds nothing the chat shows. A bot that
	 * answers through `submit_report` said its summary: the chat shows those words, not the call.
	 */
	private shapeWorkerMessages(msgs: readonly DeepReadonly<AgentMessage>[]): AgentMessage[] | undefined {
		const filtered = msgs.filter((msg) => {
			if (msg.role !== "user") return true;
			let text = "";
			if (typeof msg.content === "string") {
				text = msg.content;
			} else if (Array.isArray(msg.content)) {
				text = msg.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
			}
			const trimmed = text.trimStart();
			const isSyntheticBirth =
				(trimmed.startsWith("<chat>\n") || trimmed.startsWith("<chat>")) &&
				(trimmed.includes("The view") || trimmed.includes("id+n|"));
			return !isSyntheticBirth;
		});
		if (filtered.length === 0) return undefined;
		const shown: AgentMessage[] = [];
		for (const msg of filtered) {
			if (msg.role === "assistant") {
				const shaped = {
					...msg,
					content: msg.content.map((part) => {
						if (part.type === "text") return { ...part, text: botReplyText(part.text) };
						if (part.type === "toolCall" && part.name === SUBMIT_REPORT_TOOL_NAME) {
							const summary: unknown = part.arguments.summary;
							return { type: "text" as const, text: typeof summary === "string" ? summary : "" };
						}
						return part;
					}),
				} as AgentMessage;
				const entryId = sessionMessageEntryIdOf(msg);
				if (entryId) stampSessionMessageEntryId(shaped, entryId);
				shown.push(shaped);
				continue;
			}
			if (msg.role === "toolResult" && msg.toolName === SUBMIT_REPORT_TOOL_NAME) continue;
			if (msg.role !== "user") {
				shown.push(msg as AgentMessage);
				continue;
			}
			const control = workerControlOf(msg as AgentMessage);
			const text = botChatOperatorText(msg, control);
			if (!control?.body && isModelFacingText(text)) continue;
			// A follow-up reaches the bot twice, as its wake task and as its mailbox message: one line in the chat.
			const previous = shown.at(-1);
			if (previous?.role === "user" && previous.timestamp !== undefined && msg.timestamp !== undefined) {
				const previousText =
					typeof previous.content === "string"
						? previous.content
						: previous.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
				if (previousText === text) continue;
			}
			shown.push({ ...msg, content: [{ type: "text", text }] } as AgentMessage);
		}
		return shown;
	}

	/** What the bot said in the group's worker conversation, shaped for the chat; the lane and group records when none exists. */
	private readGroupChatMessages(normId: string, teamId: string): AgentMessage[] {
		const team = this.host.getBotTeamStore().getTeam(teamId);
		const runtime = this.botBindings.runtime(normId, teamId, team ? teamIncarnation(team) : undefined);
		const live = this.readLiveWorkerContext(normId, runtime);
		if (live && live.rawMessages.length > 0) {
			const bounded =
				live.rawMessages.length > MAX_HISTORY_MESSAGES
					? live.rawMessages.slice(-MAX_HISTORY_MESSAGES)
					: live.rawMessages;
			const shown = this.shapeWorkerMessages(bounded);
			if (shown) return shown;
		}

		const relevantTeamMessages = this.host
			.getBotTeamStore()
			.listTeamMessages(teamId)
			.filter((m) => m.targetAgentIds.includes(normId));
		const laneRecords = this.host.getLaneRecords().filter((r) => r.agentId === runtime || r.laneId === runtime);

		const fallbackMessages: AgentMessage[] = [];
		for (const record of laneRecords) {
			const label = record.label;
			if (label) {
				fallbackMessages.push({
					role: "user",
					content: [{ type: "text", text: label }],
					timestamp: record.startedAt ? new Date(record.startedAt).getTime() : Date.now(),
				});
			}
			if (record.status !== "running" && record.status !== "queued") {
				fallbackMessages.push({
					role: "custom",
					customType: "bot-lane-status",
					content: `[${normId}] ${record.reasonCode ?? `Task ${record.status}`}`,
					display: true,
					timestamp: record.completedAt ? new Date(record.completedAt).getTime() : Date.now(),
				});
			}
		}
		for (const tm of relevantTeamMessages) {
			fallbackMessages.push({
				role: "user",
				content: [{ type: "text", text: `[Team ${tm.teamId}] ${tm.text}` }],
				timestamp: tm.timestamp,
			});
		}
		fallbackMessages.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
		return fallbackMessages;
	}

	readTeamChatMessages(teamId: string): AgentMessage[] {
		const store = this.host.getBotTeamStore();
		const team = store.getTeam(teamId);
		const fallbackIncarnation = team ? teamIncarnation(team) : undefined;
		const teamMessages = store.listTeamMessages(teamId);
		const result: AgentMessage[] = [];

		for (const msg of teamMessages) {
			const incarnation = msg.teamIncarnationId ?? fallbackIncarnation;
			// One shape for every speaker: the text as written, and who spoke to whom as fields the chat view draws.
			result.push({
				role: "custom",
				customType: "team-message",
				content: msg.text,
				display: true,
				details: {
					teamId,
					messageId: msg.messageId,
					...(incarnation ? { teamIncarnationId: incarnation } : {}),
					from:
						msg.sender.kind === "bot" ? { kind: "bot", agentId: msg.sender.agentId } : { kind: msg.sender.kind },
					to: [...msg.targetAgentIds],
				},
				timestamp: msg.timestamp,
			});
		}

		result.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
		return result;
	}
}
