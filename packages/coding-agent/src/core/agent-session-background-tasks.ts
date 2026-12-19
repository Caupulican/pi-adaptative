/**
 * Construction of the session's background tool-task controller, extracted from the session
 * coordinator (decomposition ratchet: the coordinator only wires, its line ceiling only moves
 * down). Every dependency the controller needs from the session is a getter here, so this file
 * owns the shape of that wiring and its own test.
 */

import type { Usage } from "@caupulican/pi-ai";
import type { BackgroundToolCallHost } from "../kernel/loop-config.ts";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import { runOrQueueCustomEntry } from "../kernel/session-mutation-queue.ts";
import type { AgentSessionEvent } from "./agent-session-contracts.ts";
import {
	BackgroundToolTaskController,
	type BackgroundToolTaskControllerDeps,
	type BackgroundToolTaskRecord,
	type BackgroundToolTerminalDeliveryResult,
} from "./execution/background-tool-task-controller.ts";
import {
	BACKGROUND_TOOL_TASK_CUSTOM_TYPE,
	BACKGROUND_TOOL_TASK_DELIVERY_CUSTOM_TYPE,
	loadBackgroundToolTaskRecordsNewestFirst,
} from "./execution/background-tool-task-idempotency.ts";
import type { TimerPort } from "./util/timer-port.ts";

export interface SessionBackgroundToolTaskDeps {
	/** The session's `background-tool-task` clock covers handoff, task watchdogs and wake-up retries. */
	timers: TimerPort;
	/** Bound of the terminal-task cache; absent keeps the controller default. */
	maxRetainedTerminalTasks?: number;
	getSessionManager(): SessionManager;
	getGoalId(): string | undefined;
	getCurrentSubmissionEpoch(): number | undefined;
	isForegroundWait(toolName: string, args: unknown): boolean;
	getArtifactStore(): ReturnType<BackgroundToolTaskControllerDeps["getArtifactStore"]>;
	canRetrieveTextArtifacts?(): boolean;
	/** Resolves with the ids whose output the delivered wake-up carried; those count as observed. */
	notifyTerminal(
		records: readonly BackgroundToolTaskRecord[],
		wakeParent: boolean,
	): BackgroundToolTerminalDeliveryResult | Promise<BackgroundToolTerminalDeliveryResult>;
	/** Session identity of the group lock a handed-off command run holds. */
	getMutationScope(): string;
	/** Owner of provider-local tool-call ids within the shared group lock. */
	getMutationAnnouncer(): string;
	emit(event: AgentSessionEvent): void;
	onActivityChanged(): void;
	addSpawnedUsage(usage: Usage, options: { label?: string; sourceSessionId?: string; reportId?: string }): void;
}

/** The agent loop's handoff host: the session's task controller, which can take a call while `tool_task` is active. */
export function taskHandoffHost(
	tasks: BackgroundToolTaskController,
	getActiveToolNames: () => readonly string[],
): BackgroundToolCallHost {
	return {
		timers: tasks.timers,
		canHandOff: () => getActiveToolNames().includes("tool_task"),
		handoff: (context) => tasks.handoff(context),
	};
}

export function createSessionBackgroundToolTasks(deps: SessionBackgroundToolTaskDeps): BackgroundToolTaskController {
	return new BackgroundToolTaskController({
		timers: deps.timers,
		maxRetainedTerminalTasks: deps.maxRetainedTerminalTasks,
		getSessionId: () => deps.getSessionManager().getSessionId(),
		getGoalId: () => deps.getGoalId(),
		getCurrentSubmissionEpoch: () => deps.getCurrentSubmissionEpoch(),
		isPersistenceFenced: () => deps.getSessionManager().isPersistenceStateUncertain(),
		getSessionLineageIds: () => deps.getSessionManager().getSessionLineageIds(),
		isForegroundWait: (tool, args) => deps.isForegroundWait(tool, args),
		getMutationScope: () => deps.getMutationScope(),
		getMutationAnnouncer: () => deps.getMutationAnnouncer(),
		getArtifactStore: () => deps.getArtifactStore(),
		canRetrieveTextArtifacts: () => deps.canRetrieveTextArtifacts?.() ?? true,
		loadPersistedRecordsNewestFirst: () => loadBackgroundToolTaskRecordsNewestFirst(deps.getSessionManager()),
		queueMutation: (commit) => deps.getSessionManager().queueMutation(commit),
		persist: (record, kind) => {
			const manager = deps.getSessionManager();
			if (kind === "delivery_receipt") {
				if (!record.completedAt) throw new Error("Background tool delivery receipt requires completion identity.");
				runOrQueueCustomEntry(manager, BACKGROUND_TOOL_TASK_DELIVERY_CUSTOM_TYPE, {
					sessionId: record.sessionId,
					taskId: record.taskId,
					completedAt: record.completedAt,
					terminalDelivery: "delivered",
				});
				return;
			}
			runOrQueueCustomEntry(manager, BACKGROUND_TOOL_TASK_CUSTOM_TYPE, record);
		},
		notifyTerminal: (records, options) => deps.notifyTerminal(records, options.wakeParent),
		onActivityChanged: deps.onActivityChanged,
		onLiveTasksChanged: (tasks) => deps.emit({ type: "background_tools", tasks }),
		recordUsage: (taskId, usage) => {
			const sessionId = deps.getSessionManager().getSessionId();
			deps.addSpawnedUsage(usage, {
				label: "background-tool",
				sourceSessionId: sessionId,
				reportId: `background-tool:${sessionId}:${taskId}`,
			});
		},
		onError: (message, error) =>
			deps.emit({
				type: "warning",
				message: `${message}: ${error instanceof Error ? error.message : String(error)}`,
			}),
	});
}
