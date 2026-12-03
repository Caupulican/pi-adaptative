/** Owns the immutable replay and cache observation projection of a worker's canonical transcript. */

import type { Message } from "@caupulican/pi-ai";
import { countHistoryWork, historyWorkFallback, inheritHistoryWork } from "@caupulican/pi-ai/history-work";
import {
	createVersionedMessageHistory,
	immutableHistoryMessage,
	type MessageHistoryVersion,
	messageContentEpoch,
	messageContentRevision,
	messageHistoryVersion,
} from "../../kernel/message-revision.ts";
import { convertMessage, convertToLlm } from "../../kernel/messages.ts";
import type { SessionContext, SessionManager } from "../../kernel/session/session-manager.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { addIdleHolderRole, type CacheIdleHolder, compactionLineage } from "../context/cache-observation-recorder.ts";

export type DeepReadonly<T> = T extends (...args: never[]) => unknown
	? T
	: T extends ReadonlyArray<infer U>
		? readonly DeepReadonly<U>[]
		: T extends object
			? { readonly [K in keyof T]: DeepReadonly<T[K]> }
			: T;

export type BoundedProviderContext = Readonly<{
	messages: readonly DeepReadonly<AgentMessage>[];
	thinkingLevel: string;
	model: Readonly<{ provider: string; modelId: string }> | null;
}>;
export type BoundedContextOption = { readonly maxMessages: number };

function assertValidMaxMessages(maxMessages: number): void {
	if (!Number.isInteger(maxMessages) || maxMessages < 0) {
		throw new RangeError(`maxMessages must be a finite nonnegative integer, received ${String(maxMessages)}.`);
	}
}

function isolateUnsupportedMessage(message: AgentMessage): DeepReadonly<AgentMessage> {
	let plain: unknown;
	try {
		const serialized = JSON.stringify(message);
		if (serialized === undefined) throw new TypeError("Message is not JSON-serializable.");
		plain = JSON.parse(serialized);
	} catch (error) {
		throw new TypeError(
			`Bounded provider context cannot isolate non-serializable message payload: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const frozen = immutableHistoryMessage(plain as AgentMessage);
	if (!frozen) {
		throw new TypeError("Bounded provider context could not isolate message payload.");
	}
	return frozen as DeepReadonly<AgentMessage>;
}

export class WorkerTranscriptProviderHistory {
	private providerHistory?: {
		source: readonly AgentMessage[];
		through: number;
		messages: Message[];
		version: MessageHistoryVersion | undefined;
	};
	private replaySourceExposed?: SessionManager;
	private providerMessageViews?: WeakMap<AgentMessage, AgentMessage>;
	private boundedMessageViews?: WeakMap<
		AgentMessage,
		{ readonly revision: number; readonly snapshot: DeepReadonly<AgentMessage> }
	>;
	private tailView?: {
		source: readonly AgentMessage[];
		length: number;
		maxMessages: number;
		epoch: number;
		messages: readonly DeepReadonly<AgentMessage>[];
	};
	private responseHistory?: {
		source: readonly AgentMessage[];
		through: number;
		lineage: string;
		holder: CacheIdleHolder;
	};

	ownsReplay(history: readonly Message[] | undefined): boolean {
		return history !== undefined && history === this.providerHistory?.messages;
	}

	private detachMessages(
		owner: object,
		sessionManager: SessionManager,
		source: readonly AgentMessage[],
	): AgentMessage[] {
		// Canonical persisted rows stay private to the transcript owner. Observers may retain or edit
		// their view without changing the next worker request or what its replay proof describes.
		this.providerMessageViews ??= new WeakMap();
		const views = this.providerMessageViews;
		countHistoryWork(owner, "copiedRows", source.length);
		countHistoryWork(owner, "oldRowsRead", source.length);
		return source.map((message) => {
			const detached = views.get(message) ?? immutableHistoryMessage(message);
			if (detached) {
				views.set(message, detached);
				return detached;
			}
			this.replaySourceExposed = sessionManager;
			this.providerMessageViews = undefined;
			this.providerHistory = undefined;
			this.tailView = undefined;
			return message;
		});
	}

	private detachBoundedMessages(source: readonly AgentMessage[]): {
		readonly messages: readonly DeepReadonly<AgentMessage>[];
		readonly cacheable: boolean;
	} {
		this.boundedMessageViews ??= new WeakMap();
		const views = this.boundedMessageViews;
		let cacheable = true;
		const detached: DeepReadonly<AgentMessage>[] = [];
		for (const message of source) {
			const revision = messageContentRevision(message);
			const existing = views.get(message);
			if (existing && existing.revision === revision) {
				detached.push(existing.snapshot);
				continue;
			}
			const immutable = immutableHistoryMessage(message) as DeepReadonly<AgentMessage> | undefined;
			if (immutable !== undefined) {
				views.set(message, { revision, snapshot: immutable });
				detached.push(immutable);
				continue;
			}
			cacheable = false;
			detached.push(isolateUnsupportedMessage(message));
		}
		return { messages: Object.freeze(detached), cacheable };
	}

	/** Resolve current provider-visible messages (optionally a deeply frozen O(1)-cached bounded tail). */
	inspect(owner: object, sessionManager: SessionManager, persisted: boolean): SessionContext;
	inspect(
		owner: object,
		sessionManager: SessionManager,
		persisted: boolean,
		options: BoundedContextOption,
	): BoundedProviderContext;
	inspect(
		owner: object,
		sessionManager: SessionManager,
		persisted: boolean,
		options?: BoundedContextOption,
	): SessionContext | BoundedProviderContext {
		return this.inspectWithOptional(owner, sessionManager, persisted, options);
	}

	/** Internal dispatcher shared by typed overloads while enforcing option validation when provided. */
	inspectWithOptional(
		owner: object,
		sessionManager: SessionManager,
		persisted: boolean,
		options?: BoundedContextOption,
	): SessionContext | BoundedProviderContext {
		inheritHistoryWork(owner, sessionManager);
		if (options !== undefined) {
			const { maxMessages } = options;
			assertValidMaxMessages(maxMessages);
			return sessionManager.readSessionContext((context) => {
				const source = context.messages;
				const epoch = messageContentEpoch();
				const cached = this.tailView;
				if (
					cached &&
					cached.source === source &&
					cached.length === source.length &&
					cached.maxMessages === maxMessages &&
					cached.epoch === epoch
				) {
					const model = context.model ? Object.freeze({ ...context.model }) : null;
					return Object.freeze({
						thinkingLevel: context.thinkingLevel,
						model,
						messages: cached.messages,
					});
				}
				const tail = maxMessages > 0 ? source.slice(-maxMessages) : [];
				if (persisted && this.replaySourceExposed !== sessionManager) {
					countHistoryWork(owner, "copiedRows", tail.length);
					countHistoryWork(owner, "oldRowsRead", tail.length);
				}
				const { messages, cacheable } = this.detachBoundedMessages(tail);
				this.tailView = cacheable ? { source, length: source.length, maxMessages, epoch, messages } : undefined;
				const model = context.model ? Object.freeze({ ...context.model }) : null;
				return Object.freeze({
					thinkingLevel: context.thinkingLevel,
					model,
					messages,
				});
			});
		}
		const context = sessionManager.buildSessionContext();
		countHistoryWork(owner, "copiedRows", context.messages.length);
		if (!persisted || this.replaySourceExposed === sessionManager) return context;
		return {
			...context,
			messages: this.detachMessages(owner, sessionManager, context.messages),
		};
	}

	/** Cache observation inputs for the next assistant, which has not entered the transcript yet. */
	cacheResponseHistory(
		owner: object,
		sessionManager: SessionManager,
		persisted: boolean,
	): { lineage: string; holder: CacheIdleHolder } {
		return sessionManager.readSessionContext(({ messages: source }) => {
			const reusable = persisted && this.replaySourceExposed !== sessionManager;
			let history = reusable ? this.responseHistory : undefined;
			if (!history || history.source !== source) {
				history = { source, through: 0, lineage: "root", holder: "host" };
			}
			for (; history.through < source.length; history.through++) {
				countHistoryWork(owner, "oldRowsRead");
				const message = source[history.through]!;
				if (message.role === "compactionSummary") history.lineage = compactionLineage(message.timestamp);
				history.holder = message.role === "assistant" ? "host" : addIdleHolderRole(history.holder, message.role);
			}
			if (reusable) this.responseHistory = history;
			return { lineage: history.lineage, holder: history.holder };
		});
	}

	/** Replay the detached immutable provider projection, converting only new committed rows. */
	replay(owner: object, sessionManager: SessionManager, persisted: boolean, overlap: boolean): Message[] {
		inheritHistoryWork(owner, sessionManager);
		const cold = (reason: string): Message[] => {
			if (persisted) {
				this.replaySourceExposed = sessionManager;
				this.providerHistory = undefined;
				this.providerMessageViews = undefined;
			}
			historyWorkFallback(owner, reason);
			const context = sessionManager.buildSessionContext();
			countHistoryWork(owner, "copiedRows", context.messages.length);
			countHistoryWork(owner, "oldRowsRead", context.messages.length);
			countHistoryWork(owner, "providerRowsConverted", context.messages.length);
			const messages = convertToLlm(context.messages);
			countHistoryWork(owner, "copiedRows", messages.length);
			inheritHistoryWork(owner, messages);
			return messages;
		};
		if (!persisted || this.replaySourceExposed === sessionManager) return cold("unowned-worker-replay-source");
		if (overlap) return cold("overlapping-worker-replay");
		return sessionManager.readSessionContext(({ messages: source }) => {
			let replay = this.providerHistory;
			if (!replay || replay.source !== source || replay.version !== messageHistoryVersion(replay.messages)) {
				replay = {
					source,
					through: 0,
					messages: createVersionedMessageHistory() as Message[],
					version: undefined,
				};
				this.providerHistory = replay;
			}
			inheritHistoryWork(owner, replay.messages);
			for (; replay.through < source.length; replay.through++) {
				countHistoryWork(replay.messages, "oldRowsRead");
				const converted = convertMessage(source[replay.through]!);
				if (!converted) continue;
				countHistoryWork(replay.messages, "providerRowsConverted");
				const immutable = immutableHistoryMessage(converted);
				if (immutable === undefined) {
					// A cold payload reader or unusual value must remain on the authoritative replay path.
					return cold("unsafe-worker-replay-message");
				}
				replay.messages.push(immutable as Message);
				countHistoryWork(replay.messages, "copiedRows");
			}
			replay.version = messageHistoryVersion(replay.messages);
			return replay.messages;
		});
	}
}
