/**
 * Thin L3 ExecutionRuntime facade composing Swarm handoffs, bounded shared context,
 * and optional durable inbox dispatch without duplicating loop or mailbox logic.
 *
 * `AgentRun` is not a standalone type in `core/` (only L4 `ForegroundRecoveryController`
 * defines `handlePostAgentRun`), so run dispatch delegates directly to `SwarmHandoffLoop`
 * and callers pass an explicit handler when draining durable inbox entries.
 */

import type { SwarmContextSnapshot, SwarmEvent } from "../../kernel/swarm-contracts.ts";
import {
	type InboxEnqueueInput,
	type InboxEnqueueResult,
	type InboxEntry,
	MessageInbox,
	type MessageInboxOptions,
} from "../messaging/inbox.ts";
import { OrchestrationContextStore, type OrchestrationContextStoreOptions } from "./swarm/context-store.ts";
import { SwarmHandoffLoop, type SwarmRunOptions, type SwarmRunResult } from "./swarm/handoff-loop.ts";

export interface ExecutionRuntimeOptions {
	readonly contextStore?: OrchestrationContextStore;
	readonly contextStoreOptions?: OrchestrationContextStoreOptions;
	readonly handoffLoop?: SwarmHandoffLoop;
	readonly inbox?: MessageInbox;
	readonly inboxOptions?: MessageInboxOptions;
}

export type ExecutionRunOptions = Omit<SwarmRunOptions, "contextStore"> & {
	readonly contextStore?: OrchestrationContextStore;
};

export interface ExecutionInboxDrainResult {
	readonly delivered: number;
	readonly retried: number;
	readonly failed: number;
}

/**
 * Cohesive L3 runtime binding shared Swarm context, direct handoff execution,
 * and optional durable `MessageInbox` dispatch.
 */
export class ExecutionRuntime {
	readonly contextStore: OrchestrationContextStore;
	readonly handoffLoop: SwarmHandoffLoop;
	readonly inbox?: MessageInbox;

	constructor(options: ExecutionRuntimeOptions = {}) {
		this.contextStore = options.contextStore ?? new OrchestrationContextStore(options.contextStoreOptions);
		this.handoffLoop = options.handoffLoop ?? new SwarmHandoffLoop();
		this.inbox = options.inbox ?? (options.inboxOptions ? new MessageInbox(options.inboxOptions) : undefined);
	}

	/** Execute a Swarm handoff run using this runtime's context store unless overridden. */
	run(options: ExecutionRunOptions): Promise<SwarmRunResult & { readonly events: readonly SwarmEvent[] }> {
		return this.handoffLoop.run({
			...options,
			contextStore: options.contextStore ?? this.contextStore,
		});
	}

	/** Stream structured Swarm events using this runtime's context store unless overridden. */
	runAndStream(options: ExecutionRunOptions): AsyncGenerator<SwarmEvent, SwarmRunResult, void> {
		return this.handoffLoop.runAndStream({
			...options,
			contextStore: options.contextStore ?? this.contextStore,
		});
	}

	snapshotContext(): SwarmContextSnapshot {
		return this.contextStore.snapshot();
	}

	restoreContext(snapshot: SwarmContextSnapshot): void {
		this.contextStore.restore(snapshot);
	}

	enqueueMessage(input: InboxEnqueueInput): InboxEnqueueResult {
		return this.requireInbox().enqueue(input);
	}

	pendingMessages(recipient: string): InboxEntry[] {
		return this.requireInbox().pending(recipient);
	}

	settleMessage(recipient: string, sender: string, id: string): boolean {
		return this.requireInbox().settle(recipient, sender, id);
	}

	recordMessageFailure(recipient: string, sender: string, id: string, reason: string): "retry" | "failed" | "missing" {
		return this.requireInbox().recordFailure(recipient, sender, id, reason);
	}

	/**
	 * Drain pending inbox messages for `recipient` through `dispatch`.
	 * Settles each message on success and delegates retry/failure bounds to `MessageInbox`.
	 */
	async drainInbox(
		recipient: string,
		dispatch: (entry: InboxEntry) => Promise<void> | void,
	): Promise<ExecutionInboxDrainResult> {
		const inbox = this.requireInbox();
		let delivered = 0;
		let retried = 0;
		let failed = 0;

		for (const entry of inbox.pending(recipient)) {
			try {
				await dispatch(entry);
				if (inbox.settle(recipient, entry.sender, entry.id)) delivered += 1;
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				const outcome = inbox.recordFailure(recipient, entry.sender, entry.id, reason);
				if (outcome === "retry") retried += 1;
				else if (outcome === "failed") failed += 1;
			}
		}

		return { delivered, retried, failed };
	}

	private requireInbox(): MessageInbox {
		if (!this.inbox) {
			throw new Error("ExecutionRuntime has no MessageInbox configured.");
		}
		return this.inbox;
	}
}
