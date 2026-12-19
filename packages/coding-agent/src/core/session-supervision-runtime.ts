import type { ProcessObservation } from "../kernel/reliability/process-tree.ts";
import { runOrQueueCustomEntry } from "../kernel/session-mutation-queue.ts";
import type { AgentSession } from "./agent-session.ts";
import type { ActiveSessionContext, AgentSessionRuntimeResource } from "./agent-session-runtime.ts";
import { createCollaborationPeerContext } from "./collaboration/peer-context.ts";
import { isGoalExecutionActive } from "./goals/goal-state.ts";
import { createAgentIdentity } from "./orchestration/agent-resume.ts";
import type { ResumablePayload } from "./process-matrix/codes.ts";
import {
	CLOCK_JUMP_CUSTOM_TYPE,
	getOrchestrationAgentId,
	getProcessTaskRef,
	type ProcessMatrixRuntimeHandle,
	type ResumeWorkerLaunchOutcome,
	startProcessMatrixRuntime,
} from "./process-matrix/runtime.ts";
import { getBoundWorktreeLaneKey } from "./worktree-sync/lane-binding.ts";
import { startWorktreeSyncRuntime, type WorktreeSyncRuntimeHandle } from "./worktree-sync/runtime.ts";

function rejectionReasons(results: readonly PromiseSettledResult<unknown>[]): unknown[] {
	return results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
}

function throwLifecycleErrors(errors: readonly unknown[], message: string): void {
	if (errors.length === 1) throw errors[0];
	if (errors.length > 1) throw new AggregateError(errors, message);
}

export interface SessionSupervisionRuntimeOptions {
	agentDir: string;
	orchestrationProfileId?: string;
	observeProcess: (pid: number) => ProcessObservation;
	resumeWorker: (payload: ResumablePayload, parentSessionId: string) => Promise<ResumeWorkerLaunchOutcome>;
	onDiagnostic: (message: string) => void;
	requestExit: () => Promise<void>;
}

/**
 * Owns the process-matrix and worktree-sync handles for the currently active session.
 * Replacement stops the old generation before a new one is started, so no watcher can retain a
 * disposed session or deliver a notice across a `/new`, `/resume`, or `/fork` boundary.
 */
export class SessionSupervisionRuntime implements AgentSessionRuntimeResource {
	private readonly options: SessionSupervisionRuntimeOptions;
	private generation = 0;
	private lifecycleTail: Promise<void> = Promise.resolve();
	private processMatrix?: ProcessMatrixRuntimeHandle;
	private worktreeSync?: WorktreeSyncRuntimeHandle;

	constructor(options: SessionSupervisionRuntimeOptions) {
		this.options = options;
	}

	start(session: AgentSession, active: ActiveSessionContext): Promise<void> {
		const generation = ++this.generation;
		return this.enqueueLifecycle(() => this.startGeneration(session, active, generation));
	}

	private async startGeneration(
		session: AgentSession,
		active: ActiveSessionContext,
		generation: number,
	): Promise<void> {
		await this.stopHandles();
		const current = () => generation === this.generation;
		if (!current()) return;
		const sessionManager = active.sessionManager;
		const settingsManager = active.services.settingsManager;
		const sessionId = sessionManager.getSessionId();
		const boundWorktreeLaneKey = getBoundWorktreeLaneKey();
		const orchestrationProfileId =
			this.options.orchestrationProfileId ??
			session.capabilityEnvelope?.profileId ??
			settingsManager.getActiveOrchestrationProfile();
		const sessionFile = sessionManager.getSessionFile();
		const goal = session.getGoalStateSnapshot();
		const taskRef = getProcessTaskRef() ?? goal?.goalId;
		const agent = createAgentIdentity(getOrchestrationAgentId() ?? sessionId, {
			provider: "pi",
			sessionId,
			sessionDir: sessionManager.getSessionDir(),
			...(sessionFile ? { sessionFile } : {}),
			cwd: sessionManager.getCwd(),
			...(boundWorktreeLaneKey ? { worktreeLaneKey: boundWorktreeLaneKey } : {}),
			...(orchestrationProfileId ? { orchestrationProfileId } : {}),
			resourceProfileNames: settingsManager.getActiveResourceProfileNames(),
			...(session.model ? { modelRef: `${session.model.provider}/${session.model.id}` } : {}),
			contextPointers: [],
		});

		const notify = async (customType: string, content: string) => {
			// A resolved process-matrix notice acknowledges a durable terminal handoff.
			if (!current()) throw new Error("Session superseded.");
			await session.sendCustomMessage(
				{ customType, content, display: true },
				{ triggerTurn: true, deliverAs: "steer" },
			);
		};
		const launch = async <T>(start: () => Promise<T>) => (current() ? start() : undefined);
		const [worktreeResult, processMatrixResult] = await Promise.allSettled([
			launch(() =>
				startWorktreeSyncRuntime({
					cwd: sessionManager.getCwd(),
					agentDir: this.options.agentDir,
					settingsManager,
					sessionId,
					integrationBranch: () => session.localCommitBranch() || undefined,
					notify: (text) => {
						void notify("worktree-sync-notice", text).catch((error) => {
							if (current())
								this.options.onDiagnostic(
									`worktree-sync-notice: failed to notify session: ${error instanceof Error ? error.message : String(error)}`,
								);
						});
					},
					onDiagnostic: this.options.onDiagnostic,
				}),
			),
			launch(() =>
				startProcessMatrixRuntime({
					agentDir: this.options.agentDir,
					parentOwnership: createCollaborationPeerContext()?.parentOwnership,
					agent,
					...(taskRef ? { taskRef } : {}),
					taskSummary: goal?.userGoal,
					allowAutomaticRecovery: goal === undefined || isGoalExecutionActive(goal.status),
					resumeWorker: async (payload) =>
						current()
							? this.options.resumeWorker(payload, sessionId)
							: { started: false, reason: "Session superseded." },
					settings: settingsManager.getProcessMatrixSettings(),
					observeProcess: this.options.observeProcess,
					notify: (text) => notify("process-matrix-notice", text),
					recordClockJump: (record) => {
						if (current()) runOrQueueCustomEntry(sessionManager, CLOCK_JUMP_CUSTOM_TYPE, record);
					},
					onDiagnostic: this.options.onDiagnostic,
					requestExit: async () => {
						if (current()) await this.options.requestExit();
					},
				}),
			),
		]);
		this.worktreeSync = worktreeResult.status === "fulfilled" ? worktreeResult.value : undefined;
		this.processMatrix = processMatrixResult.status === "fulfilled" ? processMatrixResult.value : undefined;
		const startupErrors = rejectionReasons([worktreeResult, processMatrixResult]);
		if (current()) {
			if (!startupErrors.length) return;
			this.generation++; // Invalidate callbacks before rolling back a partial start.
		}
		try {
			await this.stopHandles();
		} catch (error) {
			startupErrors.push(error);
		}
		throwLifecycleErrors(startupErrors, "Session supervision startup failed.");
	}

	stop(): Promise<void> {
		this.generation++;
		return this.enqueueLifecycle(() => this.stopHandles());
	}

	private enqueueLifecycle(operation: () => Promise<void>): Promise<void> {
		const current = this.lifecycleTail.then(operation);
		this.lifecycleTail = current.catch(() => {});
		return current;
	}

	private async stopHandles(): Promise<void> {
		const worktreeSync = this.worktreeSync;
		const processMatrix = this.processMatrix;
		this.worktreeSync = undefined;
		this.processMatrix = undefined;
		const results = await Promise.allSettled([
			Promise.resolve().then(() => worktreeSync?.stop()),
			Promise.resolve().then(() => processMatrix?.stop()),
		]);
		throwLifecycleErrors(rejectionReasons(results), "Session supervision shutdown failed.");
	}
}
