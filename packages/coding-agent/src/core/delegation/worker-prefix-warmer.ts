/** Shares cold worker prefix admission and marks the immutable ICM birth row for the provider. */

import {
	acquirePromptCacheWrite,
	type Message,
	markSharedWorkerPrefix,
	type PromptCacheWriteReservation,
	type UserMessage,
} from "@caupulican/pi-ai";
import { estimateCharacterTokens, estimateContextTokens } from "../../kernel/compaction/compaction.ts";
import type { ProviderRequestSnapshotContext } from "../../kernel/loop-config.ts";
import { isImmutableHistoryMessage, projectHistoryMessage, withMessageSource } from "../../kernel/message-revision.ts";
import { estimateProviderRequestTokens } from "../../kernel/provider-request-estimator.ts";
import type { TimerPort } from "../../kernel/timer-port.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import {
	type SanitizedContextForkMessage,
	type SanitizedContextForkMode,
	selectSanitizedContextFork,
} from "./sanitized-context-fork.ts";
import type { WorkerBirthPrefix } from "./worker-context-fork-store.ts";
import { equalWorkerTranscriptValues } from "./worker-transcript-equality.ts";

interface ForkSource {
	getLeafId(): string | null | undefined;
	buildSessionContext(): { messages: AgentMessage[] };
}
type PinnedFork = { leaf: ReturnType<ForkSource["getLeafId"]>; views: Map<string, SanitizedContextForkMessage[]> };
const rootForks = new WeakMap<ForkSource, PinnedFork>();

export function sharedRootWorkerFork(
	source: ForkSource,
	mode: SanitizedContextForkMode,
): SanitizedContextForkMessage[] {
	const leaf = source.getLeafId();
	let pin = rootForks.get(source);
	if (!pin || pin.leaf !== leaf) {
		pin = { leaf, views: new Map() };
		rootForks.set(source, pin);
	}
	const key = mode.kind === "last_user_turns" ? String(mode.count) : mode.kind;
	const cached = pin.views.get(key);
	if (cached) return cached;
	const fork = selectSanitizedContextFork(source.buildSessionContext().messages, mode);
	// shortcut: cache bounded fork modes per live branch; additional modes are selected on demand.
	if (pin.views.size < 4) pin.views.set(key, fork);
	return fork;
}
const markedBirthRows = new WeakMap<AgentMessage, UserMessage>();

export interface MatchedWorkerBirthPrefix {
	readonly count: number;
	readonly head: readonly AgentMessage[];
	readonly birth: WorkerBirthPrefix;
}

function markWorkerBirthRow(source: AgentMessage, birth: UserMessage): UserMessage {
	if (typeof birth.content !== "string") return source as UserMessage;
	const immutable = isImmutableHistoryMessage(source);
	if (immutable) {
		const cached = markedBirthRows.get(source);
		if (
			cached &&
			cached.timestamp === birth.timestamp &&
			Array.isArray(cached.content) &&
			cached.content.length === 1 &&
			cached.content[0]?.type === "text" &&
			cached.content[0].text === birth.content &&
			cached.content[0].cacheBoundary === true
		) {
			return cached;
		}
	}
	const marked: UserMessage = { ...birth, content: [{ type: "text", text: birth.content, cacheBoundary: true }] };
	const projected = immutable
		? (projectHistoryMessage(source, withMessageSource(source, marked)) as UserMessage)
		: marked;
	if (immutable) markedBirthRows.set(source, projected);
	return projected;
}

/** Match the surviving immutable birth prefix at the start of `messages` and mark any declared ICM view row. */
export function matchWorkerBirthPrefix(
	messages: readonly AgentMessage[],
	birth: WorkerBirthPrefix | undefined,
): MatchedWorkerBirthPrefix | undefined {
	if (!birth || birth.messages.length === 0 || messages.length < birth.messages.length) return undefined;
	for (let index = 0; index < birth.messages.length; index++) {
		if (!equalWorkerTranscriptValues(messages[index], birth.messages[index])) return undefined;
	}
	const head = messages.slice(0, birth.messages.length);
	if (birth.view) head[0] = markWorkerBirthRow(head[0]!, birth.view);
	return { count: birth.messages.length, head, birth };
}

type WorkerPrefixContext = Pick<
	ProviderRequestSnapshotContext,
	"model" | "providerAccountKey" | "context" | "reasoning" | "requestOnlyMessageRange"
>;

/** One provider attempt owns the reservation until generation, terminal delivery or failure. */
export class WorkerPrefixReservation {
	private held?: PromptCacheWriteReservation;

	async acquire(context: WorkerPrefixContext, signal: AbortSignal, timers: TimerPort): Promise<void> {
		this.held = await reserveWorkerPrefix(context, signal, timers);
		signal.throwIfAborted();
	}

	settle(written: boolean): void {
		const pending = this.held;
		this.held = undefined;
		pending?.release(written);
	}
}

/** Exclude forked parent assistant usage when sizing a worker before its own first response. */
export function estimateWorkerContextTokens(
	messages: readonly AgentMessage[],
	birth: WorkerBirthPrefix | undefined,
): ReturnType<typeof estimateContextTokens> {
	const birthCount = matchWorkerBirthPrefix(messages, birth)?.count ?? 0;
	if (birthCount === 0) return estimateContextTokens(messages);
	const tailUsage = estimateContextTokens(messages.slice(birthCount));
	if (tailUsage.lastUsageIndex !== null) {
		return { ...tailUsage, lastUsageIndex: birthCount + tailUsage.lastUsageIndex };
	}
	const tokens = estimateCharacterTokens(messages.slice(0, birthCount)) + tailUsage.tokens;
	return { tokens, usageTokens: 0, trailingTokens: tokens, lastUsageIndex: null };
}

function wirePrefixMessageIdentity(message: Message) {
	if (message.role === "toolResult") {
		return {
			role: message.role,
			content: message.content,
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			isError: message.isError,
		};
	}
	return { role: message.role, content: message.content };
}

/** Anthropic already gates on the actual marked wire prefix after its tool and account transforms. */
export function reserveWorkerPrefix(
	context: WorkerPrefixContext,
	signal: AbortSignal,
	timers: TimerPort,
): Promise<PromptCacheWriteReservation> | undefined {
	const { model, providerAccountKey } = context;
	if (model.api === "anthropic-messages") {
		markSharedWorkerPrefix(context.context);
		return;
	}
	// Missing identity cannot establish that sibling requests share an account.
	if (!providerAccountKey?.trim()) return;
	const messages = context.context.messages;
	const range = context.requestOnlyMessageRange;
	const rangeStart =
		range !== undefined && Number.isInteger(range.start) && range.start >= 0
			? Math.min(range.start, messages.length)
			: 0;
	let sharedPrefixEnd: number;
	if (rangeStart > 0) {
		sharedPrefixEnd = rangeStart;
	} else {
		const boundary = messages.findLastIndex(
			(message) =>
				message.role === "user" &&
				Array.isArray(message.content) &&
				message.content.some((block) => block.type === "text" && block.cacheBoundary),
		);
		sharedPrefixEnd = boundary + 1;
	}
	const key = sha256Json([
		model.provider,
		model.api,
		model.id,
		model.baseUrl,
		providerAccountKey,
		context.reasoning,
		context.context.systemPrompt,
		context.context.tools,
		messages.slice(0, sharedPrefixEnd).map(wirePrefixMessageIdentity),
	]);
	return acquirePromptCacheWrite(`worker:${key}`, signal, timers);
}

export function estimateWorkerPrefixTokens({ systemPrompt, tools }: ProviderRequestSnapshotContext["context"]): number {
	return estimateProviderRequestTokens({ systemPrompt, tools, messages: [] });
}
