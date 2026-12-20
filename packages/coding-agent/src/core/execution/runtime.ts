/** Thin L3 ExecutionRuntime facade composing Swarm handoffs, bounded shared context, and optional durable inbox dispatch. */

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
import type { CompiledOrchestratorProfile } from "./swarm/orchestrator-profile-compiler.ts";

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
export type ExecutionProfileRunOptions = Omit<
	ExecutionRunOptions,
	"agents" | "entryAgentId" | "maxHandoffs" | "maxTurnsPerAgent"
> & {
	readonly profile: CompiledOrchestratorProfile;
	readonly entryAgentId?: string;
	readonly maxHandoffs?: number;
	readonly maxTurnsPerAgent?: number;
};
export type ExecutionRunResult = Awaited<ReturnType<SwarmHandoffLoop["run"]>>;
export interface ExecutionInboxDrainResult {
	readonly delivered: number;
	readonly retried: number;
	readonly failed: number;
}

export class ExecutionRuntime {
	readonly contextStore: OrchestrationContextStore;
	readonly handoffLoop: SwarmHandoffLoop;
	readonly inbox?: MessageInbox;

	constructor(options: ExecutionRuntimeOptions = {}) {
		this.contextStore = options.contextStore ?? new OrchestrationContextStore(options.contextStoreOptions);
		this.handoffLoop = options.handoffLoop ?? new SwarmHandoffLoop();
		this.inbox = options.inbox ?? (options.inboxOptions ? new MessageInbox(options.inboxOptions) : undefined);
	}

	run(options: ExecutionRunOptions): Promise<ExecutionRunResult> {
		return this.handoffLoop.run({ ...options, contextStore: options.contextStore ?? this.contextStore });
	}
	runProfile(options: ExecutionProfileRunOptions): Promise<ExecutionRunResult> {
		const { profile, entryAgentId, maxHandoffs, maxTurnsPerAgent, ...rest } = options;
		// Explicit agent budgets can differ from the profile default. A call can only narrow them.
		const agents =
			maxTurnsPerAgent === undefined
				? profile.swarmAgents
				: Object.fromEntries(
						Object.entries(profile.swarmAgents).map(([id, agent]) => {
							const budget = agent.maxTurns ?? profile.maxTurnsPerAgent ?? maxTurnsPerAgent;
							return [id, { ...agent, maxTurns: Math.min(budget, maxTurnsPerAgent) }] as const;
						}),
					);
		return this.run({
			...rest,
			agents,
			entryAgentId: entryAgentId ?? profile.entryAgent,
			maxHandoffs: Math.min(maxHandoffs ?? profile.maxHandoffs, profile.maxHandoffs),
			maxTurnsPerAgent: profile.maxTurnsPerAgent,
		});
	}
	runAndStream(options: ExecutionRunOptions): AsyncGenerator<SwarmEvent, SwarmRunResult, void> {
		return this.handoffLoop.runAndStream({ ...options, contextStore: options.contextStore ?? this.contextStore });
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

	async drainInbox(
		recipient: string,
		dispatch: (entry: InboxEntry) => Promise<void> | void,
	): Promise<ExecutionInboxDrainResult> {
		const inbox = this.requireInbox();
		let [delivered, retried, failed] = [0, 0, 0];
		for (const entry of inbox.pending(recipient)) {
			try {
				await dispatch(entry);
				if (inbox.settle(recipient, entry.sender, entry.id)) delivered += 1;
			} catch (error) {
				const outcome = inbox.recordFailure(
					recipient,
					entry.sender,
					entry.id,
					error instanceof Error ? error.message : String(error),
				);
				if (outcome === "retry") retried += 1;
				else if (outcome === "failed") failed += 1;
			}
		}
		return { delivered, retried, failed };
	}

	private requireInbox(): MessageInbox {
		if (!this.inbox) throw new Error("ExecutionRuntime has no MessageInbox configured.");
		return this.inbox;
	}
}

/** Run a supplied profile using only the host’s agent and tool callbacks. */
export const runCompiledOrchestratorProfile = (options: ExecutionProfileRunOptions): Promise<ExecutionRunResult> =>
	new ExecutionRuntime({ contextStore: options.contextStore }).runProfile(options);
