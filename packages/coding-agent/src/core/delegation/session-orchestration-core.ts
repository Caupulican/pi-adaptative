/**
 * The session's orchestration core: the event store and the durable worker lifecycle over it, built from the session's
 * orchestration home, session id, timer source and current work-tree limit. The lane controller opens it on first use. The retention pass reads
 * the store and the runtime through it without the worker composition, and the full composition adopts the same pair, so a
 * session keeps one store and one durable runtime.
 */

import type { SessionManager } from "../../kernel/node.ts";
import { goalSourcePosition } from "../goals/session-goal-correction.ts";
import { assertGoalIdentityUnambiguous } from "../goals/session-goal-state.ts";
import { OrchestrationEventStore } from "../orchestration/event-store.ts";
import { goalObjectiveId } from "../orchestration/goal-objective-id.ts";
import type { SettingsManager } from "../settings/settings-manager.ts";
import type { OrchestrationHome } from "../storage/agent-paths.ts";
import type { TimerSource } from "../util/timer-port.ts";
import { WorkerLifecycle } from "./worker-lifecycle.ts";
import { accessExistingWorkerStore } from "./worker-receipt-delivery.ts";

interface SessionOrchestrationCoreOptions {
	readonly orchestrationHome: OrchestrationHome;
	readonly sessionId: string;
	readonly timers: TimerSource;
	readonly identitySource?: SessionManager;
	readonly settings?: Pick<SettingsManager, "getFleetSettings" | "subscribeChanges">;
}

/** The store and retry ladder must stamp events and compare deadlines on the same clock. */
export function openSessionTaskStore({
	orchestrationHome,
	sessionId,
	timers,
	identitySource,
	settings,
}: SessionOrchestrationCoreOptions) {
	const clock = timers.port("orchestration");
	const now = () => clock.now();
	const store = new OrchestrationEventStore({
		orchestrationHome,
		sessionId,
		now: () => new Date(now()).toISOString(),
		sleepSync: (delayMs) => timers.sleepSync(delayMs),
	});
	const treeCeiling = settings ? () => settings.getFleetSettings().ceiling.tree : undefined;
	return { orchestrationHome, sessionId, identitySource, treeCeiling, store, now };
}

export function openSessionOrchestrationCore({ identitySource, ...options }: ReturnType<typeof openSessionTaskStore>) {
	const lifecycle = new WorkerLifecycle({
		...options,
		goalSourcePosition: identitySource ? (goal) => goalSourcePosition(identitySource, goal) : undefined,
		assertGoalIdentity: identitySource ? (goal) => assertGoalIdentityUnambiguous(identitySource, goal) : undefined,
	});
	return { store: options.store, now: options.now, lifecycle };
}

export type SessionOrchestrationCore = ReturnType<typeof openSessionOrchestrationCore>;

/** A cold subscriber can bind to the store without replaying the journal or starting workers. */
export class SessionOrchestrationCoreCache {
	private binding?: ReturnType<typeof openSessionTaskStore>;
	private core?: SessionOrchestrationCore;
	private readonly options: () => SessionOrchestrationCoreOptions;
	constructor(options: () => SessionOrchestrationCoreOptions) {
		this.options = options;
	}
	private get taskStore() {
		this.binding ??= openSessionTaskStore(this.options());
		return this.binding;
	}
	get store(): OrchestrationEventStore {
		return this.taskStore.store;
	}
	/** Admission can resume on a terminal commit or an owner raising the limit while a plan waits. */
	subscribeWork(listener: () => void): () => void {
		const { treeCeiling, store } = this.taskStore;
		const off = store.subscribe(listener);
		let previous = treeCeiling?.();
		const offSettings = this.options().settings?.subscribeChanges(() => {
			const current = treeCeiling?.();
			if (current === previous) return;
			previous = current;
			listener();
		});
		return () => {
			off();
			offSettings?.();
		};
	}
	get(): SessionOrchestrationCore {
		this.core ??= openSessionOrchestrationCore(this.taskStore);
		return this.core;
	}
	peek(): SessionOrchestrationCore | undefined {
		return this.core;
	}
	existing(): SessionOrchestrationCore | undefined {
		if (this.core) return this.core;
		const exists = accessExistingWorkerStore(
			() => this.store.rootDir,
			undefined,
			(message) => {
				throw new Error(message);
			},
		);
		return exists ? this.get() : undefined;
	}
	hasGoalObjective(goalId: string): boolean {
		return Boolean(this.existing()?.lifecycle.getTaskRuntimeSnapshot().objectives[goalObjectiveId(goalId)]);
	}
}
