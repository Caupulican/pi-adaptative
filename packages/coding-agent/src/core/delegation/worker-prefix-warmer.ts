/** Shares cold worker prefix admission and marks the immutable ICM birth row for the provider. */

import {
	acquirePromptCacheWrite,
	type Message,
	markSharedWorkerPrefix,
	type PromptCacheWriteReservation,
	type UserMessage,
} from "@caupulican/pi-ai";
import type { ProviderRequestSnapshotContext } from "../../kernel/loop-config.ts";
import { estimateProviderRequestTokens } from "../../kernel/provider-request-estimator.ts";
import type { TimerPort } from "../../kernel/timer-port.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import {
	type SanitizedContextForkMessage,
	type SanitizedContextForkMode,
	selectSanitizedContextFork,
} from "./sanitized-context-fork.ts";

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
export function markWorkerBirthBoundary(messages: Message[], birth: UserMessage): Message[] {
	const index = messages.findIndex(
		(message) =>
			message.role === "user" && message.timestamp === birth.timestamp && message.content === birth.content,
	);
	if (index < 0 || typeof birth.content !== "string") return messages;
	return messages.with(index, { ...birth, content: [{ type: "text", text: birth.content, cacheBoundary: true }] });
}

type WorkerPrefixContext = Pick<
	ProviderRequestSnapshotContext,
	"model" | "providerAccountKey" | "context" | "reasoning"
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

/** Anthropic already gates on the actual marked wire prefix after its tool and account transforms. */
export function reserveWorkerPrefix(
	context: WorkerPrefixContext,
	signal: AbortSignal,
	timers: TimerPort,
): Promise<PromptCacheWriteReservation> | undefined {
	const { model, providerAccountKey } = context;
	const messages = context.context.messages;
	const boundary = messages.findIndex(
		(message) =>
			message.role === "user" &&
			Array.isArray(message.content) &&
			message.content.some((block) => block.type === "text" && block.cacheBoundary),
	);
	if (model.api === "anthropic-messages") {
		markSharedWorkerPrefix(context.context);
		return;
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
		messages.slice(0, boundary + 1),
	]);
	return acquirePromptCacheWrite(`worker:${key}`, signal, timers);
}

export function estimateWorkerPrefixTokens({ systemPrompt, tools }: ProviderRequestSnapshotContext["context"]): number {
	return estimateProviderRequestTokens({ systemPrompt, tools, messages: [] });
}
