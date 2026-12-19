/** Coordinate the goal journal, admission, budget attribution and direct or routed turns in one session. */
import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage } from "@caupulican/pi-ai";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { AgentRunawayStopInfo } from "../../kernel/index.ts";
import { classifyFailure, formatRunawayGoalReason } from "../../kernel/reliability/index.ts";
import { isContinuationNotAdmitted } from "../../kernel/run-admission.ts";
import { SessionAppendUncertainError } from "../../kernel/session/session-append-receipt.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { createGoalLoopControllerViaPort, goalBudgetExhaustionViaPort } from "../execution/runtime-ports.ts";
import type { OwnerEvidenceLedger } from "../learning/owner-evidence-ledger.ts";
import {
	assertCurrentGoalObjective,
	type GoalCompletionPresentation,
	GoalExecutionCustody,
	type GoalForegroundTurn,
	ObjectiveExecutionInterruptedError,
	sameGoalExecution,
	sameGoalInstance,
} from "../objective-execution/current-objective-execution.ts";
import type { ExecutionLoopMode, ObjectiveExecutionController } from "../objective-execution/index.ts";
import type { ObjectiveExecutionControllerDeps } from "../objective-execution/objective-execution-controller.ts";
import { isWaitRecoveryRoute } from "../objective-execution/objective-route-policy.ts";
import { budgetedTokens } from "../orchestration/capability-gateway.ts";
import type {
	GoalContinuationLoopOptions,
	GoalContinuationLoopResult,
	GoalContinuationOnceOptions,
	GoalContinuationOnceResult,
	GoalContinuationTurnOutcome,
	GoalLoopControllerPort,
	PromptOptions,
} from "../orchestration/session-contracts.ts";
import { goalObjectiveId } from "../orchestration/work-state-projection.ts";
import type { TimerSource } from "../util/timer-port.ts";
import { type ChatGoalAdmission, planExplicitChatGoal } from "./chat-goal-admission.ts";
import type { GoalTurnContext } from "./compact-goal-context.ts";
import { getGoalCompletionRefusal, reopenUnprovenRequirements } from "./goal-acceptance.ts";
import {
	type GoalAutoContinueHold,
	type GoalAutoContinueState,
	goalAutoContinueModelNote,
} from "./goal-auto-continue-state.ts";
import type { GoalCompletionSources } from "./goal-completion-admission.ts";
import type { GoalCompletionOwnerDecision } from "./goal-completion-owner-decision.ts";
import {
	GoalBudgetExhaustedError,
	isGoalProviderFailure,
	MIN_VIABLE_GOAL_TURN_OUTPUT_TOKENS,
	ObjectiveRootTurnErroredError,
	ObjectiveRootTurnInterruptedError,
} from "./goal-execution-errors.ts";
import { reportGoalIdentityConflict } from "./goal-journal-identity.ts";
import {
	type GoalResumeSource,
	type GoalStateRevision,
	type GoalSystemStop,
	getAutoResumableReasonPrefix,
	getGoalStateRevision,
	matchesGoalStateRevision,
	planSystemGoalResume,
	reopenUnsupportedGoalCompletion,
	stopGoalFromSystem,
} from "./goal-lifecycle.ts";
import { captureGoalBranch, createGoalTurns, runGoalPass, waitAfterRecovery } from "./goal-objective-root-turn.ts";
import {
	type ObjectiveTerminalPort,
	parkExhaustedExecutor,
	settleObjectiveTerminal,
} from "./goal-objective-terminal.ts";
import {
	buildGoalRuntimeSnapshot,
	type GoalRuntimeFacts,
	type GoalRuntimeSnapshot,
	type GoalRuntimeSnapshotSettings,
	goalHasInFlightWork,
} from "./goal-runtime-snapshot.ts";
import { clearSessionGoal, saveSessionGoal } from "./goal-snapshot-admission.ts";
import { applyGoalEvent, type GoalState, type GoalStopModel, isGoalExecutionActive } from "./goal-state.ts";
import { type GoalStartGrant, goalProgressSnapshot } from "./goal-tool-core.ts";
import { greetingWorkRefusal } from "./goal-work-admission.ts";
import {
	type ExplicitChatGoal,
	type ExplicitGoalStartAuthority,
	ownerChatGoal,
	priorUserPromptText,
} from "./natural-language-goal.ts";
import {
	assertGoalIdentityUnambiguous,
	type GoalUsage,
	goalIdentityConflict,
	postGoalUsage,
	recoverGoalUsage,
	retainGoalUsage,
} from "./session-goal-state.ts";
import { readGoalProofState, refreshGoalWorkerProof } from "./worker-requirement-evidence.ts";

export interface GoalSessionControllerDeps {
	getSessionManager(): SessionManager;
	/**
	 * The session's timer registry. The runtime snapshot reads two clocks from it: `goal-continuation`, whose reading is the
	 * snapshot's `now` (a bound worker's never-hang deadline is decided on the clock the goal tool stamped it on, and the
	 * wake is armed on that clock), and `orchestration`, which measures a plan wait (the plan stamps its movements on it).
	 * This controller's own event stamps and the lease's wall-clock accounting stay on the system clock.
	 */
	timers: TimerSource;
	getModel(): GoalStopModel | undefined;
	/** The live facts the runtime snapshot reads beside the branch: lanes, task runtime, tool tasks and bound watches. */
	runtimeFacts(): GoalRuntimeFacts;
	waitForObjectiveWorkers: import("../objective-execution/objective-route-execution.ts").ObjectiveWaiter["wait"];
	completionSources?(): GoalCompletionSources;
	currentWorkerEvidenceIds?(state: GoalState): ReadonlySet<string>;
	/** The owner evidence a started goal records the owner source it came from in. */
	getOwnerEvidence(): Pick<OwnerEvidenceLedger, "sourceOfEntry" | "currentTurnSources">;
	hasDurableGoalObjective?(goalId: string): boolean;
	synchronizeGoalState(state: GoalState): void;
	scheduleGoalAutoContinueFromIdle(): void;
	prompt(text: string, options?: PromptOptions): Promise<void>;
	/** The epoch of the foreground submission holding the foreground, undefined while none does. */
	getForegroundSubmissionEpoch(): number | undefined;
	emitWarning(message: string): void;
	/** Route an unresolved completion to the native panel or the durable handoff ledger. */
	resolveCompletionRejection?(input: {
		toolCallId: string;
		goalId: string;
		userGoal: string;
		reasons: readonly string[];
	}): Promise<GoalCompletionOwnerDecision>;
	getExecutionLoopMode?(): ExecutionLoopMode | undefined;
	getObjectiveExecutionController?(): ObjectiveExecutionController | undefined;
	/** Why automatic continuation is running, waiting or stopped, from the scheduler's facts; attached to every snapshot. */
	describeAutoContinue?(snapshot: GoalRuntimeSnapshot): GoalAutoContinueState;
	/** The reason automatic continuation is stopped that stays true across requests, for the model's goal context. */
	getAutoContinueHold?(): GoalAutoContinueHold | undefined;
	/** True while self-compaction is active or holds a pending continuation. */
	hasActiveSelfCompaction?(): boolean;
	/** Route cross-continuation consecutive empty replies through the session's runaway-recovery guard. */
	onEmptyContinuationRunaway?(info: import("../../kernel/loop-config.ts").AgentRunawayStopInfo): void;
}

/** `objective_primary` without the named binding must not fall through to the legacy loop. */
export class ObjectivePrimaryBindingError extends Error {
	readonly missingBinding: string;

	constructor(missingBinding: string) {
		super(`objective_primary cannot start: missing required binding '${missingBinding}'`);
		this.name = "ObjectivePrimaryBindingError";
		this.missingBinding = missingBinding;
	}
}

/** Only the foreground submission owns this state. It ends at release, even on a failed run. */
interface GoalExecutionLease {
	readonly ownerEpoch: number;
	goalId?: string;
	turnContext?: GoalTurnContext;
	adoptNewGoal: boolean;
	adoptionBaselineGoalId?: string;
	provisionalTokenBudget?: number;
	pending: GoalUsage;
	assertBranch(): void;
	onBranch(view: SessionManager): boolean;
	/** Last persisted active-time boundary; absent until ordinary work creates its own goal. */
	lastAccountedAtMs?: number;
	admittedWhileActive: boolean;
	foreground?: GoalForegroundTurn;
	presentation?: GoalCompletionPresentation;
}

interface QueuedOwnerChatGoal {
	text: string;
	authority: ExplicitGoalStartAuthority;
}

/** What a bounded harness guard did to the active goal. */
export type GoalGuardRecovery = "resumed" | "blocked" | "no_goal";

/**
 * Owns durable goal state, exact continuation accounting, and the raw continuation loop. The
 * AgentSession facade supplies process collaborators but no longer implements goal lifecycle rules.
 */
export class GoalSessionController {
	private readonly deps: GoalSessionControllerDeps;
	private readonly loop: GoalLoopControllerPort;
	private readonly turns: ReturnType<typeof createGoalTurns>;
	readonly executionCustody = new GoalExecutionCustody();
	private executionLease: GoalExecutionLease | undefined;
	private waitRecheck?: ReturnType<typeof waitAfterRecovery>;
	private ownerInputRevision = 0;
	private startAuthority: ExplicitGoalStartAuthority | undefined;
	private executorsBoundTo?: ObjectiveExecutionController;
	private readonly queuedOwnerChatGoals = new WeakMap<AgentMessage, QueuedOwnerChatGoal>();

	constructor(deps: GoalSessionControllerDeps) {
		this.deps = deps;
		this.turns = createGoalTurns(
			deps,
			this.executionCustody,
			() => this.getState(),
			(decision) => this.isContinuationCurrent(decision),
			(turn, decision) => {
				// Extensions can intercept a prompt and accept it without starting a run.
				if (!this.executionLease) return false;
				this.executionLease.foreground = turn;
				const { goalId } = this.executionLease;
				if (goalId && (turn?.route || decision?.goalId === goalId)) {
					this.executionLease.turnContext = Object.freeze({ goalId, route: turn?.route, decision });
				}
				return true;
			},
		);
		this.loop = createGoalLoopControllerViaPort({
			getGoalRuntimeSnapshot: (settings) => this.getRuntimeSnapshot(settings),
			prompt: async (text, goal, decision) => {
				const pass = await this.runPass(goal, decision, () => this.turns.submit(text, goal));
				if ("error" in pass) throw pass.error;
				return pass.value;
			},
			reopenUnsupportedCompletion: () => this.reopenUnsupportedCompletion(),
			recordGoalContinuationFailure: (error, goal) => this.recordContinuationFailure(error, goal),
			markGoalBudgetLimited: (reason) => this.markBudgetLimited(reason),
			hasActiveSelfCompaction: deps.hasActiveSelfCompaction?.bind(deps),
			notifyContinuationEvaluated: (snapshot) => this.evaluateShadowRoute(snapshot.continuation.action),
			onEmptyContinuationRunaway: deps.onEmptyContinuationRunaway?.bind(deps),
		});
	}

	prepareCompletionPresentation(
		toolCallId: string,
		goal: GoalState,
		signal?: AbortSignal,
	): GoalCompletionPresentation | undefined {
		const lease = this.executionLease;
		if (!lease) return undefined;
		if (lease.goalId !== undefined && lease.goalId !== goal.goalId)
			throw new ObjectiveExecutionInterruptedError("goal_changed");
		const assertBranch = captureGoalBranch(this.deps);
		lease.foreground ??= this.executionCustody.openForeground(goal);
		return this.executionCustody.prepareCompletion(lease.foreground, goal, toolCallId, () => {
			signal?.throwIfAborted();
			assertBranch();
			if (this.executionLease !== lease || this.deps.getForegroundSubmissionEpoch() !== lease.ownerEpoch)
				throw new ObjectiveExecutionInterruptedError("session_replaced");
		});
	}

	/** Only the active goal tool can carry its own foreground turn through a requirement change. */
	saveToolState(state: GoalState, expected?: GoalStateRevision, presentation?: GoalCompletionPresentation): string {
		return this.saveState(state, expected, presentation, this.executionLease?.foreground);
	}

	saveState(
		state: GoalState,
		expected?: GoalStateRevision,
		presentation?: GoalCompletionPresentation,
		author?: GoalForegroundTurn,
	): string {
		refreshGoalWorkerProof(state, this.deps);
		const current = this.getState();
		if (expected && !matchesGoalStateRevision(current, expected)) {
			throw new Error(
				`Goal state changed concurrently; expected ${expected.goalId}@${expected.revision}, found ${current ? `${current.goalId}@${current.revision ?? 0}` : "none"}. Retry against the latest state.`,
			);
		}
		const manager = this.deps.getSessionManager();
		const entryId = saveSessionGoal(manager, state, current, this.executionCustody, this.deps, presentation, author);
		if (presentation?.committed && this.executionLease) {
			this.executionLease.presentation = presentation;
			this.executionLease.goalId ??= state.goalId;
		}
		if (current?.goalId !== state.goalId) {
			harnessLog.info("goals", "a goal was set", {
				goalId: state.goalId,
				status: state.status,
				requirements: state.requirements.length,
			});
		} else if (current && current.status !== state.status) {
			const stopped =
				state.status === "blocked" || state.status === "usage_limited" || state.status === "budget_limited";
			const message = stopped
				? "a goal was stopped"
				: state.status === "completed"
					? "a goal was completed"
					: "a goal's status changed";
			harnessLog.log(stopped ? "warn" : "info", "goals", message, {
				goalId: state.goalId,
				from: current.status,
				to: state.status,
			});
		} else if (current && (current.progressRevision ?? 0) !== (state.progressRevision ?? 0)) {
			harnessLog.debug("goals", "goal progress was recorded", () => ({
				goalId: state.goalId,
				progressRevision: state.progressRevision ?? 0,
				satisfied: state.requirements.filter((requirement) => requirement.status === "satisfied").length,
				requirements: state.requirements.length,
			}));
		}
		const lease = this.executionLease;
		// Only a newly persisted active goal starts the clock, for ordinary work or the lease of its stopped predecessor.
		if (
			lease &&
			current?.goalId !== state.goalId &&
			isGoalExecutionActive(state.status) &&
			(lease.goalId === undefined
				? !lease.adoptNewGoal
				: current !== undefined && current.goalId === lease.goalId && !isGoalExecutionActive(current.status))
		) {
			lease.goalId = state.goalId;
			lease.lastAccountedAtMs = Date.now();
		}
		try {
			this.deps.synchronizeGoalState(state);
		} catch (error) {
			this.deps.emitWarning(
				`Goal state persisted but durable worker reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		return entryId;
	}

	clearState(state: GoalState, now: string): string {
		return clearSessionGoal(this.deps.getSessionManager(), this.executionCustody, state, now, (goal) =>
			this.deps.synchronizeGoalState(goal),
		);
	}

	getState(): GoalState | undefined {
		return readGoalProofState(this.deps);
	}

	/**
	 * A bounded runaway/provider-turn guard stops one autonomous run, not the owner's durable intent.
	 * Resume that narrow class immediately or during restoration while preserving deliberate blocks,
	 * terminal tool failures, pauses, and quota/budget stops.
	 *
	 * `source: "system"` (automatic) honours the recovery allowance: a runaway signature resumes once
	 * (the durable consumed-signature collection refuses a repeat and refuses everything once full)
	 * and a transient provider failure resumes once per streak. `source: "owner"` is the owner's own
	 * prompt: it always resumes a system block and the reducer restarts the allowance. Only the owner
	 * prompt path may pass it; automatic callers never impersonate owner intent.
	 */
	resumeSystemBlockedGoal(now = new Date().toISOString(), source: GoalResumeSource = "system"): string | undefined {
		return this.resumeMatchingSystemBlockedGoal(now, source);
	}

	/** Resume and continue the goal its subscription's used-up usage stopped, once the usage reset; whether one was. */
	resumeUsageLimitedGoal(): boolean {
		if (this.resumeMatchingSystemBlockedGoal(new Date().toISOString(), "usage_reset") === undefined) return false;
		this.deps.scheduleGoalAutoContinueFromIdle();
		return true;
	}

	/** Resume only the capability-loss block once the permanent foreground surface restores control. */
	resumeGoalToolAvailable(now = new Date().toISOString()): string | undefined {
		return this.resumeMatchingSystemBlockedGoal(now, "system", "goal_tool_unavailable:");
	}

	private resumeMatchingSystemBlockedGoal(
		now: string,
		source: GoalResumeSource,
		requiredPrefix?: string,
	): string | undefined {
		const current = this.getState();
		const resumed = current && planSystemGoalResume(current, now, source, requiredPrefix);
		if (!current || !resumed) return undefined;
		this.saveState(resumed, getGoalStateRevision(current));
		if (source === "owner") {
			this.deps.getObjectiveExecutionController?.()?.resetVerificationRecovery(goalObjectiveId(current.goalId));
		}
		return resumed.goalId;
	}

	/** Only the delivered owner message can authorize a start. Preserve any unfinished goal. */
	private startOwnerChatGoal(
		text: string,
		authority: ExplicitGoalStartAuthority | undefined,
		messages: readonly { role: string; content?: unknown }[],
		entryId: string,
	): string | undefined {
		const goal = ownerChatGoal(text, authority, priorUserPromptText(messages, text));
		const admission = this.admitExplicitChatGoal(goal, entryId);
		if (admission.status === "started") return admission.state.goalId;
		if (admission.status === "unfinished_goal_exists") {
			this.deps.emitWarning(
				`Explicit chat goal was not started because unfinished goal '${admission.state.goalId}' is ${admission.state.status}. Complete, clear, or explicitly replace it first.`,
			);
		}
		return undefined;
	}

	queueOwnerChatGoal(message: AgentMessage, text: string, authority: ExplicitGoalStartAuthority): void {
		this.queuedOwnerChatGoals.set(message, { text, authority });
	}

	/** A run read a user message: the routed instruction it ran under is no longer the newest instruction. */
	noteUserMessageRead(): void {
		this.ownerInputRevision++;
		this.waitRecheck = undefined;
		if (this.executionLease) this.executionLease.turnContext = undefined;
	}

	/** A queued request starts only when the owner message reaches the journal. */
	activateQueuedOwnerChatGoal(
		{ message, entryId }: { readonly message: AgentMessage; readonly entryId: string },
		messages: readonly { role: string; content?: unknown }[],
	): void {
		const queued = this.queuedOwnerChatGoals.get(message);
		if (!queued) return;
		this.queuedOwnerChatGoals.delete(message);
		const goalId = this.startOwnerChatGoal(queued.text, queued.authority, messages, entryId);
		if (!goalId) return;
		this.setStartAuthority(queued.authority);
		const held = this.executionLease;
		if (held) {
			this.bindExecution(held, goalId);
			return;
		}
		// A delivery no submission runs has no run to attribute, and its start authority has no turn to authorize.
		if (this.deps.getForegroundSubmissionEpoch() === undefined) this.setStartAuthority(undefined);
		else this.beginExecution(goalId);
	}

	/** System One can return after delivery. Only a held execution may adopt the new goal. */
	startJudgedOwnerGoal(objective: string, entryId: string): ChatGoalAdmission {
		const branch = this.deps.getSessionManager().getBranch();
		if (!branch.some((entry) => entry.id === entryId)) return { status: "not_explicit" };
		const admission = this.admitExplicitChatGoal({ objective }, entryId);
		if (admission.status !== "started") return admission;
		const held = this.executionLease;
		if (held) {
			this.setStartAuthority({});
			this.bindExecution(held, admission.state.goalId);
		}
		// A turn that already ended could not schedule the newly saved goal.
		if (this.deps.getForegroundSubmissionEpoch() === undefined) {
			try {
				this.deps.scheduleGoalAutoContinueFromIdle();
			} catch (error) {
				this.deps.emitWarning(
					`Goal '${admission.state.goalId}' started, but its continuation could not be scheduled: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		return admission;
	}

	/** Preview the typed instruction without changing state. Delivery rechecks it against the current goal. */
	previewOwnerPromptGoal(
		text: string,
		authority: ExplicitGoalStartAuthority | undefined,
		messages: readonly { role: string; content?: unknown }[],
	): string | undefined {
		if (greetingWorkRefusal({ text })) return undefined;
		const now = new Date().toISOString();
		const current = this.getState();
		const resumed = current && planSystemGoalResume(current, now, "owner");
		const admission = planExplicitChatGoal(
			resumed ?? current,
			ownerChatGoal(text, authority, priorUserPromptText(messages, text)),
			now,
		);
		return resumed?.goalId ?? (admission.status === "started" ? admission.state.goalId : undefined);
	}

	/** Delivery resumes a system stop or starts an explicit goal on the submitting turn. */
	applyDeliveredOwnerPrompt(
		text: string,
		authority: ExplicitGoalStartAuthority | undefined,
		messages: readonly { role: string; content?: unknown }[],
		entryId: string,
	): void {
		if (greetingWorkRefusal({ text })) return;
		const recoveredGoalId = this.resumeSystemBlockedGoal(undefined, "owner");
		const goalId = this.startOwnerChatGoal(text, authority, messages, entryId) ?? recoveredGoalId;
		const lease = this.executionLease;
		if (goalId !== undefined && lease) this.bindExecution(lease, goalId);
	}

	/** Settle the previous goal before adoption. An unbound turn keeps its original start time. */
	private bindExecution(lease: GoalExecutionLease, goalId: string): void {
		const state = this.getState();
		if (state?.goalId !== goalId || !isGoalExecutionActive(state.status)) return;
		assertGoalIdentityUnambiguous(this.deps.getSessionManager(), state);
		this.resolveExecutionState(lease);
		if (lease.goalId === goalId) return;
		if (lease.goalId !== undefined) {
			this.flushPendingExecutionUsage(lease);
			lease.lastAccountedAtMs = undefined;
		}
		lease.lastAccountedAtMs ??= Date.now();
		lease.goalId = goalId;
	}

	/** The chat goal the owner's message persisted as `entryId` asked for, recording that message's owner source. */
	admitExplicitChatGoal(goal: ExplicitChatGoal | undefined, entryId: string): ChatGoalAdmission {
		const current = this.getState();
		const ownerSourceId = this.deps.getOwnerEvidence().sourceOfEntry(entryId);
		const admission = planExplicitChatGoal(current, goal, new Date().toISOString(), ownerSourceId);
		if (admission.status === "started")
			this.saveState(admission.state, current ? getGoalStateRevision(current) : undefined);
		return admission;
	}

	/** Attribute turn/wall-clock telemetry without inferring progress (public/manual accounting seam). */
	recordContinuationTelemetry(pass: { turns: number; wallClockMs: number }): void {
		this.persistContinuationPass(pass);
	}

	/** Only accepted prompts spend a continuation turn. The execution lease accounts for active time. */
	private async runPass<T>(goal: GoalState, decision: GoalRuntimeSnapshot["continuation"], run: () => Promise<T>) {
		const owner = this.ownerInputRevision;
		const pass = await runGoalPass(this.deps, decision, run, (outcome) =>
			this.persistContinuationPass({ turns: 1, wallClockMs: 0 }, goal, outcome),
		);
		if (
			decision.reasonCode === "worker_wait_timeout" &&
			decision.timeoutIdentity &&
			owner === this.ownerInputRevision &&
			!("error" in pass) &&
			pass.turn?.recoveringWait &&
			pass.turn.result?.outcome === "completed"
		)
			this.waitRecheck = waitAfterRecovery(
				this.deps,
				goal,
				decision.timeoutIdentity,
				this.deps.timers.port("goal-continuation").now(),
			);
		return pass;
	}

	private persistContinuationPass(
		pass: { turns: number; wallClockMs: number },
		goal?: GoalState,
		outcome?: GoalContinuationTurnOutcome["outcome"],
	): void {
		const state = this.getState();
		if (!state) return;
		if (goal && !sameGoalInstance(goal, state)) {
			this.deps.emitWarning(
				`Goal continuation accounting skipped because goal '${goal.goalId}' was replaced by '${state.goalId}' during the pass.`,
			);
			return;
		}
		const now = new Date().toISOString();
		const current = goal && sameGoalExecution(goal, state);
		let updated = applyGoalEvent(state, {
			type: "record_continuation_budget",
			turns: pass.turns,
			wallClockMs: pass.wallClockMs,
			tokens: 0,
			spendUsd: 0,
			outcome,
			completionTurn: current && outcome === "completed" ? (goal.continuationTurnsUsed ?? 0) + 1 : undefined,
			now,
		});
		if (
			current &&
			isGoalExecutionActive(state.status) &&
			(state.progressRevision ?? 0) <= (goal.progressRevision ?? 0) &&
			state.stallTurns <= goal.stallTurns
		) {
			updated = applyGoalEvent(updated, { type: "no_progress", now });
		}
		this.saveState(updated, getGoalStateRevision(state));
	}

	/** The current submission may bind an existing goal now or adopt a new goal later. */
	beginExecution(
		goalId: string | undefined,
		options: {
			adoptNewGoal?: boolean;
			provisionalTokenBudget?: number;
		} = {},
	): void {
		if (this.executionLease) throw new Error("Goal execution attribution is already active");
		const ownerEpoch = this.deps.getForegroundSubmissionEpoch();
		if (ownerEpoch === undefined) throw new Error("Goal execution attribution needs a foreground submission");
		const manager = this.deps.getSessionManager();
		recoverGoalUsage(manager, manager, this.saveUsage);
		const state = this.getState();
		if (goalId) assertCurrentGoalObjective(goalObjectiveId(goalId), state);
		if (goalId && state) assertGoalIdentityUnambiguous(manager, state);
		if (goalId && (!state || !isGoalExecutionActive(state.status)))
			throw new ObjectiveExecutionInterruptedError("goal_changed");
		this.executionLease = {
			ownerEpoch,
			goalId,
			assertBranch: captureGoalBranch(this.deps),
			onBranch: manager.captureBranchReturn(manager.getLeafId() ?? undefined),
			admittedWhileActive: false,
			adoptNewGoal: options.adoptNewGoal === true,
			adoptionBaselineGoalId: options.adoptNewGoal ? state?.goalId : undefined,
			provisionalTokenBudget: options.provisionalTokenBudget,
			pending: { tokens: 0, spendUsd: 0, wallClockMs: 0 },
			lastAccountedAtMs: goalId || options.adoptNewGoal ? Date.now() : undefined,
		};
	}

	/** Release the foreground even if its final accounting write failed. */
	endSubmissionExecution(epoch: number): void {
		this.startAuthority = undefined;
		const lease = this.executionLease;
		if (lease?.ownerEpoch !== epoch) return;
		// Read before the save: a save that succeeded moves the lease's accounted time to or past it.
		const endedAtMs = Date.now();
		try {
			this.flushPendingExecutionUsage(lease, true);
		} catch (error) {
			this.retainUnsavedUsage(lease, error, endedAtMs);
		} finally {
			lease.foreground?.release();
			this.executionLease = undefined;
		}
	}

	private retainUnsavedUsage(lease: GoalExecutionLease, error: unknown, endedAtMs: number): void {
		const cause = error instanceof Error ? error.message : String(error);
		const { goalId, onBranch, pending: usage } = lease;
		usage.wallClockMs += Math.max(0, endedAtMs - (lease.lastAccountedAtMs ?? endedAtMs));
		if (!goalId || !(usage.tokens || usage.spendUsd || usage.wallClockMs)) {
			this.deps.emitWarning(`Goal execution could not end cleanly: ${cause}`);
			return;
		}
		retainGoalUsage(this.deps.getSessionManager(), { goalId, onBranch, usage });
		this.deps.emitWarning(
			`Goal usage for '${goalId}' could not be saved (${cause}). Retained ${usage.tokens} tokens, $${usage.spendUsd.toFixed(6)} and ${usage.wallClockMs} ms on its original branch.`,
		);
	}

	/** Admission and follow-up requests compare the same facts. The display message never decides ownership. */
	private isContinuationCurrent(decision: GoalRuntimeSnapshot["continuation"]): boolean {
		const { maxStallTurns } = decision;
		if (maxStallTurns === undefined) return false;
		const { message: _old, ...expected } = decision;
		const { message: _new, ...current } = this.getRuntimeSnapshot({ maxStallTurns }).continuation;
		return isDeepStrictEqual(expected, current);
	}

	/** Only this admitted continuation can supply a next action. A steer, replacement or end retires it. */
	getGoalTurnContext(): GoalTurnContext | undefined {
		const lease = this.executionLease;
		if (!lease?.turnContext || lease.foreground?.signal.aborted || lease.goalId !== lease.turnContext.goalId)
			return undefined;
		const { goalId, route, decision } = lease.turnContext;
		if (this.getOwnershipGoalId() !== goalId) return undefined;
		// A tool can resolve the reason for waking within the turn. Retire that instruction permanently, even
		// if a later assignment happens to reuse its IDs. An independent route retains its original scope.
		if (
			decision &&
			decision.maxStallTurns !== undefined &&
			(decision.reasonCode !== "goal_active" ||
				decision.endedWatches ||
				decision.unwatchedRequirementIds ||
				decision.blockedRequirementIds.length ||
				(decision.runnableRequirementIds &&
					decision.runnableRequirementIds.length < decision.openRequirementIds.length)) &&
			!this.isContinuationCurrent(decision)
		) {
			lease.turnContext = route && !isWaitRecoveryRoute(route) ? Object.freeze({ goalId, route }) : undefined;
		}
		return lease.turnContext;
	}

	/**
	 * Identity of the goal that OWNS work started right now, or undefined when no goal is executing.
	 *
	 * Distinct from {@link getExecutionGoalId}, which reports budget attribution and answers only
	 * under an execution lease — held on continuation passes. Ownership is a property of the
	 * session's goal, not of how the current turn was admitted, so work backgrounded during an
	 * ordinary foreground turn belongs to the goal just the same. Tagging that work is what lets the
	 * completion gate see it (`findBlockingToolTasks` matches on `goalId`) and stops its terminal
	 * from waking a parent whose goal already finished (`resolveWake` treats a missing `goalId` as
	 * goal-independent). A bound execution can retain a replaced goal; execution-owned background
	 * tasks use {@link getBackgroundToolTaskGoalId} to preserve that attribution.
	 */
	getOwnershipGoalId(): string | undefined {
		const state = this.getState();
		return state && isGoalExecutionActive(state.status) ? state.goalId : undefined;
	}

	/** Goal identity authoritatively owned by the current foreground execution, if one was adopted. */
	getExecutionGoalId(): string | undefined {
		const lease = this.executionLease;
		if (!lease) return undefined;
		this.resolveExecutionState(lease);
		return lease.goalId;
	}

	/** Background tool work keeps its execution goal, with current-goal ownership for unbound turns. */
	getBackgroundToolTaskGoalId(): string | undefined {
		return this.getExecutionGoalId() ?? this.getOwnershipGoalId();
	}

	/** Post-turn judgments belong to the held execution, including any goal it legitimately adopted. */
	assertExecutionGoalCurrent(): GoalForegroundTurn["route"] {
		const goalId = this.getExecutionGoalId();
		if (goalId !== undefined) assertCurrentGoalObjective(goalObjectiveId(goalId), this.getState());
		return this.executionLease?.foreground?.route;
	}

	/** Charge one observed assistant response exactly once, including routed responses buffered from persistence. */
	recordExecutionUsage(message: AssistantMessage): void {
		const lease = this.executionLease;
		if (!lease) return;
		if (!lease.goalId && !lease.adoptNewGoal) return;
		lease.pending.tokens += budgetedTokens({
			inputTokens: Math.max(0, message.usage.input),
			outputTokens: Math.max(0, message.usage.output),
			cacheReadTokens: Math.max(0, message.usage.cacheRead),
			cacheWriteTokens: Math.max(0, message.usage.cacheWrite),
			totalTokens: Math.max(0, message.usage.totalTokens),
		});
		lease.pending.spendUsd += Math.max(0, message.usage.cost.total);
		const state = this.resolveExecutionState(lease);
		if (state) this.chargeExecutionUsage(lease, state);
	}

	private readonly saveUsage = (next: GoalState, previous: GoalState) =>
		this.saveState(next, getGoalStateRevision(previous));

	private chargeExecutionUsage(lease: GoalExecutionLease, state: GoalState): void {
		const now = Date.now();
		const started = lease.lastAccountedAtMs ?? now;
		const accounted = Math.max(now, started);
		const usage = { ...lease.pending, wallClockMs: lease.pending.wallClockMs + (accounted - started) };
		const manager = this.deps.getSessionManager();
		const result = postGoalUsage(manager, state, usage, this.saveUsage);
		lease.lastAccountedAtMs = accounted;
		lease.pending = { tokens: 0, spendUsd: 0, wallClockMs: 0 };
		if (!result.ok) {
			if (result.error instanceof SessionAppendUncertainError) {
				retainGoalUsage(manager, {
					goalId: state.goalId,
					onBranch: lease.onBranch,
					usage,
					uncertain: result.error,
				});
				this.deps.emitWarning("Goal usage write is uncertain. Reopen the session before retrying.");
			}
			throw result.error;
		}
		const exhausted = goalBudgetExhaustionViaPort(result.state);
		if (exhausted) this.markBudgetLimited(`${exhausted} during goal execution`);
	}

	markProtocolFailureBlocked(errorMessage: string): boolean {
		const lease = this.executionLease;
		if (!lease) return false;
		const state = this.resolveExecutionState(lease);
		if (!state || !isGoalExecutionActive(state.status)) return false;
		return this.stopActiveGoal("blocked", errorMessage.slice(0, 500), undefined, state);
	}

	setStartAuthority(authority: ExplicitGoalStartAuthority | undefined): void {
		this.startAuthority = authority;
	}

	/**
	 * What the current run grants a goal its model starts: the token budget the owner's typed words set (none drops the
	 * model's own), and the owner source of the newest owner message the run read, which the goal records.
	 */
	authorizeStartFromTool(_input: { tokenBudget?: number }): GoalStartGrant {
		const ownerSourceId = this.deps.getOwnerEvidence().currentTurnSources().at(-1);
		return { tokenBudget: this.startAuthority?.tokenBudget ?? null, ...(ownerSourceId ? { ownerSourceId } : {}) };
	}

	/** Stop cleanly at the turn boundary before planning another request. Admission guards fresh turns. */
	hasExecutionLeaseCrossedBudgetLimit(): boolean {
		const lease = this.executionLease;
		if (!lease) return false;
		return this.resolveExecutionState(lease)?.status === "budget_limited";
	}

	/** A committed foreground result closes this submission to subsequent work. */
	getCompletionPresentationSignal(): AbortSignal | undefined {
		return this.executionLease?.presentation?.signal;
	}

	/** Reserve only remaining output capacity; actual provider usage is charged on response. */
	admitProviderRequest(reportSignal?: AbortSignal, reportCallId?: string): number | undefined {
		const lease = this.executionLease;
		if (!lease) return undefined;
		this.flushPendingExecutionUsage(lease);
		const state = this.resolveExecutionState(lease);
		if (state) assertGoalIdentityUnambiguous(this.deps.getSessionManager(), state);
		if (state?.status === "budget_limited") {
			throw new GoalBudgetExhaustedError(`goal_token_budget_exhausted: ${state.blockedReason ?? lease.goalId}`);
		}
		lease.presentation?.signal.throwIfAborted();
		if (state && !isGoalExecutionActive(state.status)) {
			if (
				state.status === "completed"
					? !lease.presentation?.committed ||
						lease.presentation.reportDispatched ||
						reportSignal !== lease.presentation.signal ||
						reportCallId !== lease.presentation.toolCallId
					: !lease.admittedWhileActive
			)
				throw new Error(`goal_execution_not_active: ${state.goalId} is ${state.status}`);
			// A previously admitted turn may still describe its ordinary block or pause.
			if (state.status !== "completed") return undefined;
		}
		if (!state && lease.goalId !== undefined) {
			throw new Error(`goal_execution_not_active: ${lease.goalId} no longer exists`);
		}
		lease.admittedWhileActive = true;
		const tokenBudget = state?.tokenBudget ?? lease.provisionalTokenBudget;
		if (tokenBudget === undefined) return undefined;
		const tokensUsed = state?.tokensUsed ?? lease.pending.tokens;
		const remaining = Math.max(0, tokenBudget - tokensUsed);
		if (remaining < MIN_VIABLE_GOAL_TURN_OUTPUT_TOKENS) {
			// Below the floor, remaining is too small to hand to the provider as an output cap without
			// dooming the turn to a mid-generation truncation that still burns the full input cost.
			// Stop cleanly now instead of sending a request that cannot possibly complete.
			if (state) {
				this.markBudgetLimited(
					`token budget nearly exhausted (${tokensUsed}/${tokenBudget}, ${remaining} remaining is below the ` +
						`${MIN_VIABLE_GOAL_TURN_OUTPUT_TOKENS}-token minimum viable turn) before provider request`,
				);
			}
			throw new GoalBudgetExhaustedError(
				`goal_token_budget_exhausted: ${remaining} tokens remain, below the ${MIN_VIABLE_GOAL_TURN_OUTPUT_TOKENS}-token minimum viable turn`,
			);
		}
		return remaining;
	}

	private resolveExecutionState(lease: GoalExecutionLease): GoalState | undefined {
		lease.assertBranch();
		const state = this.getState();
		if (!state) return undefined;
		if (lease.goalId === state.goalId) return state;
		if (lease.goalId !== undefined || !lease.adoptNewGoal) return undefined;
		if (lease.adoptionBaselineGoalId === state.goalId) return undefined;
		lease.goalId = state.goalId;
		return state;
	}

	private flushPendingExecutionUsage(lease: GoalExecutionLease, includeTime = false): void {
		const hasPendingUsage =
			lease.pending.tokens !== 0 || lease.pending.spendUsd !== 0 || lease.pending.wallClockMs !== 0;
		// Admission may flush new usage once, but elapsed time alone cannot mutate the request
		// snapshot on every retry. Time commits at response/end boundaries instead.
		if (
			!hasPendingUsage &&
			(!includeTime || lease.lastAccountedAtMs === undefined || Date.now() <= lease.lastAccountedAtMs)
		)
			return;
		const state = this.resolveExecutionState(lease);
		if (!state) {
			// Keep explicitly owned pre-goal usage across admission checks. If no goal is ever
			// created, ending the lease discards that unattached buffer with the lease itself.
			if (lease.goalId === undefined) return;
			// Report lost usage against its original goal. A replacement must never inherit the failure.
			if (hasPendingUsage) {
				this.deps.emitWarning(
					`Goal usage cursor is no longer resolvable for '${lease.goalId}'; ${lease.pending.tokens} pending tokens and $${lease.pending.spendUsd.toFixed(6)} pending spend could not be attributed and were dropped.`,
				);
				this.recordContinuationFailure(new Error("goal_usage_cursor_lost"), lease.goalId);
			}
			lease.pending = { tokens: 0, spendUsd: 0, wallClockMs: 0 };
			return;
		}
		this.chargeExecutionUsage(lease, state);
	}

	markToolUnavailable(): void {
		this.stopActiveGoal(
			"blocked",
			"goal_tool_unavailable: the active capability surface cannot update durable goal state (goal tools need a full-class model; select one with /model and the goal resumes on its own)",
		);
	}

	recoverFromHarnessGuard(info: AgentRunawayStopInfo): GoalGuardRecovery {
		// The durable signature must survive restarts and changes in the repeat count.
		const reason = formatRunawayGoalReason(info);
		const alreadyResumedForSignature =
			info.reason !== "provider_turn_limit" && (this.getState()?.consumedRunawaySignatures ?? []).includes(reason);
		if (!this.stopActiveGoal("blocked", reason)) return "no_goal";
		if (alreadyResumedForSignature) return "blocked";
		return this.resumeSystemBlockedGoal() !== undefined ? "resumed" : "blocked";
	}

	markTerminalToolFailureBlocked(toolName: string): boolean {
		return this.stopActiveGoal(
			"blocked",
			`terminal_tool_failure: ${toolName} reported an unrecoverable error and terminated the run`,
		);
	}

	getRuntimeSnapshot(settings: GoalRuntimeSnapshotSettings): GoalRuntimeSnapshot {
		const continuationClock = this.deps.timers.port("goal-continuation");
		const planClock = this.deps.timers.port("orchestration");
		const snapshot = buildGoalRuntimeSnapshot({
			sessionManager: this.deps.getSessionManager(),
			settings,
			now: () => new Date(continuationClock.now()).toISOString(),
			planNow: () => planClock.now(),
			...this.deps.runtimeFacts(),
		});
		if (this.waitRecheck) {
			const waiting = this.waitRecheck(snapshot, continuationClock.now());
			if (waiting) snapshot.continuation = waiting;
			else this.waitRecheck = undefined;
		}
		const autoContinue = this.deps.describeAutoContinue?.(snapshot);
		return autoContinue === undefined ? snapshot : { ...snapshot, autoContinue };
	}

	/** The one sentence the model is told when automatic continuation is stopped for a lasting reason; undefined otherwise. */
	autoContinueNote(): string | undefined {
		return goalAutoContinueModelNote(this.deps.getAutoContinueHold?.());
	}

	private evaluateShadowRoute(legacyAction: string): Promise<void> | undefined {
		const objectiveController = this.deps.getObjectiveExecutionController?.();
		const mode = this.deps.getExecutionLoopMode?.() ?? objectiveController?.getMode() ?? "legacy_goal";
		if (mode !== "objective_shadow" || !objectiveController) return;

		const state = this.getState();
		if (!state?.goalId) return;

		// A shadow observation cannot decide or block this turn.
		return objectiveController
			.evaluateRouteOnce(goalObjectiveId(state.goalId), { legacyActionHint: legacyAction })
			.then(
				() => undefined,
				() => undefined,
			);
	}

	/** The session's foreground executor for routed work. */
	objectiveRootExecutor(): NonNullable<ObjectiveExecutionControllerDeps["rootExecutor"]> {
		return this.turns.executor;
	}

	/** The objective controller with this session's executors bound once; undefined outside primary mode. */
	private bindPrimaryController(controller: ObjectiveExecutionController): ObjectiveExecutionController {
		if (this.executorsBoundTo !== controller) {
			controller.bindSessionExecutors({
				rootExecutor: this.objectiveRootExecutor(),
				getGoalProgress: () => goalProgressSnapshot(this.getState()),
			});
			this.executorsBoundTo = controller;
		}
		return controller;
	}

	/** What an objective terminal settles the goal through: this session's state and stop path, and its owner and scheduler hooks. */
	private terminalPort(snapshot: () => GoalRuntimeSnapshot): ObjectiveTerminalPort {
		return {
			completionSources: this.deps.completionSources,
			getContinuation: () => snapshot().continuation,
			getState: () => this.getState(),
			saveState: (state, expected) => {
				this.saveState(state, expected);
			},
			stopActiveGoal: (status, reason) => this.stopActiveGoal(status, reason),
			emitWarning: (message) => this.deps.emitWarning(message),
			scheduleGoalAutoContinueFromIdle: () => this.deps.scheduleGoalAutoContinueFromIdle(),
			resolveCompletionRejection: (input) => this.deps.resolveCompletionRejection?.(input),
		};
	}

	/** Primary mode needs the live objective controller; missing that binding is a reject, not legacy. */
	private withPrimaryOrLegacy<T>(
		run: (controller: ObjectiveExecutionController) => Promise<T>,
		legacy: () => Promise<T>,
	): Promise<T> {
		const controller = this.deps.getObjectiveExecutionController?.();
		const mode = this.deps.getExecutionLoopMode?.() ?? controller?.getMode();
		if (mode !== "objective_primary") return legacy();
		if (!controller) return Promise.reject(new ObjectivePrimaryBindingError("ObjectiveExecutionController"));
		return run(this.bindPrimaryController(controller));
	}

	private reopenUnsupportedCompletion(): boolean {
		const state = this.getState();
		if (!state) return false;
		return reopenUnsupportedGoalCompletion(
			state,
			this.deps.runtimeFacts().taskRuntime?.objectives[goalObjectiveId(state.goalId)]?.objective.status,
			{
				saveGoalState: (next, expected) => this.saveState(next, expected),
				emitWarning: (message) => this.deps.emitWarning(message),
			},
		);
	}

	continueOnce(options: GoalContinuationOnceOptions): Promise<GoalContinuationOnceResult> {
		return this.withPrimaryOrLegacy(
			async (controller) => (await this.runPrimaryCycle(controller, options)).result,
			() => this.continueLegacyOnce(options),
		);
	}

	/**
	 * As in primary mode, the pass that reopens ends there: the reopened goal's work runs from the next one. Shadow mode
	 * still evaluates its route for the snapshot the pass reports, as every legacy pass does.
	 */
	private async continueLegacyOnce(options: GoalContinuationOnceOptions): Promise<GoalContinuationOnceResult> {
		if (!this.reopenUnsupportedCompletion()) return this.loop.continueGoalOnce(options);
		const snapshot = this.getRuntimeSnapshot({ maxStallTurns: options.maxStallTurns });
		await this.evaluateShadowRoute(snapshot.continuation.action);
		return { submitted: false, snapshot };
	}

	/** One route may submit a root turn, dispatch a worker, wait, or settle without running a model. */
	private async runPrimaryCycle(
		controller: ObjectiveExecutionController,
		options: GoalContinuationOnceOptions,
		beforeSnapshot?: GoalRuntimeSnapshot,
	): Promise<{ result: GoalContinuationOnceResult; disposed: boolean }> {
		const state = this.getState();
		const snapshot = () => this.getRuntimeSnapshot({ maxStallTurns: options.maxStallTurns });
		if (state && goalIdentityConflict(this.deps.getSessionManager(), state))
			return { result: { submitted: false, snapshot: snapshot() }, disposed: false };
		if (state && this.reopenUnsupportedCompletion()) {
			await controller.evaluateRouteOnce(goalObjectiveId(state.goalId));
			return { result: { submitted: false, snapshot: snapshot() }, disposed: false };
		}
		const admission = beforeSnapshot ?? snapshot();
		if (parkExhaustedExecutor(this.terminalPort(() => admission)))
			return { result: { submitted: false, snapshot: snapshot() }, disposed: false };
		if (!state || !isGoalExecutionActive(state.status) || admission.continuation.action === "waiting")
			return { result: { submitted: false, snapshot: admission }, disposed: false };
		const objectiveId = goalObjectiveId(state.goalId);
		const signal = this.executionCustody.signalFor(objectiveId, state);
		const { continuation } = admission;
		const recovery =
			continuation.reasonCode === "worker_wait_timeout"
				? {
						requirementIds: continuation.timedOutRequirementIds ?? [],
						isCurrent: () => this.isContinuationCurrent(continuation),
					}
				: undefined;
		const pass = await this.runPass(state, admission.continuation, () =>
			controller.runCycles(objectiveId, 1, signal, recovery),
		);
		const { turn } = pass;
		const submitted = turn !== undefined;
		try {
			if ("error" in pass && pass.error instanceof ObjectiveExecutionInterruptedError) throw pass.error;
			signal?.throwIfAborted();
			if (!sameGoalExecution(state, this.getState())) throw new ObjectiveExecutionInterruptedError("goal_changed");
			if ("error" in pass) throw pass.error;
			const terminal = pass.value;
			const restart =
				terminal && (await settleObjectiveTerminal(this.terminalPort(snapshot), terminal, state.goalId, signal));
			return {
				result: {
					submitted,
					snapshot: snapshot(),
					...(restart ? { continuationRestartScheduled: true } : {}),
					...(turn ? { turnOutcome: turn.result?.outcome ?? "completed" } : {}),
					...(turn?.result?.endedEmpty ? { endedEmpty: true } : {}),
				},
				disposed: false,
			};
		} catch (error) {
			if (error instanceof ObjectiveExecutionInterruptedError) {
				const reported = turn?.completedGoal && sameGoalExecution(turn.completedGoal, this.getState());
				return {
					result: {
						submitted,
						snapshot: snapshot(),
						...(submitted ? { turnOutcome: reported ? "completed" : "interrupted" } : {}),
					},
					disposed: error.reason === "session_disposed",
				};
			}
			if (isContinuationNotAdmitted(error) || error instanceof GoalBudgetExhaustedError) throw error;
			if (error instanceof ObjectiveRootTurnInterruptedError)
				return { result: { submitted, snapshot: snapshot(), turnOutcome: "interrupted" }, disposed: false };
			this.recordContinuationFailure(error, state);
			if (error instanceof ObjectiveRootTurnErroredError)
				return {
					result: { submitted, snapshot: snapshot(), turnOutcome: "errored", turnError: error.message },
					disposed: false,
				};
			throw error;
		}
	}

	continueLoop(options: GoalContinuationLoopOptions): Promise<GoalContinuationLoopResult> {
		return this.withPrimaryOrLegacy(
			(controller) => {
				let idleCycles = 0;
				return this.loop.continueGoalLoop(options, async (before) => {
					const goal = before.goalState;
					// An unsupported completion reopens on the first cycle and does work on the next.
					if (!goal || (!isGoalExecutionActive(goal.status) && getGoalCompletionRefusal(goal) === undefined))
						return { submitted: false, snapshot: before, stopReason: "continuation_not_allowed" };
					const revision = this.deps.runtimeFacts().taskRuntime?.lastOrdinal;
					const { result, disposed } = await this.runPrimaryCycle(controller, options, before);
					if (disposed) return { ...result, stopReason: "session_disposed" };
					const after = result.snapshot.goalState;
					if (!after || !sameGoalInstance(goal, after) || !isGoalExecutionActive(after.status))
						return { ...result, stopReason: "continuation_not_allowed" };
					const route = controller.getLastRoute()?.route;
					if (
						route === "wait_for_worker" ||
						route === "wait_for_tool" ||
						result.snapshot.continuation.action === "waiting"
					)
						return { ...result, stopReason: "worker_in_flight" };
					const moved = result.submitted || this.deps.runtimeFacts().taskRuntime?.lastOrdinal !== revision;
					idleCycles = moved ? 0 : idleCycles + 1;
					if (idleCycles < 2) return result;
					this.deps.emitWarning(
						`System One routed ${route ?? "nothing"} twice without any execution; stopping this continuation pass.`,
					);
					return { ...result, stopReason: "continuation_not_allowed" };
				});
			},
			() => this.loop.continueGoalLoop(options),
		);
	}

	restoreAfterResume(settings: GoalRuntimeSnapshotSettings): boolean {
		const saved = this.getState();
		if (reportGoalIdentityConflict(this.deps, saved)) return false;
		const reviewed = saved && reopenUnprovenRequirements(saved, new Date().toISOString());
		if (saved && reviewed && reviewed !== saved) this.saveState(reviewed, getGoalStateRevision(saved));
		if (
			reviewed?.status === "active" &&
			parkExhaustedExecutor(this.terminalPort(() => this.getRuntimeSnapshot(settings)))
		)
			return false;
		const resumedGoalId = this.resumeSystemBlockedGoal();
		this.deps.scheduleGoalAutoContinueFromIdle();
		return resumedGoalId !== undefined;
	}

	/** A lost usage cursor belongs to the whole goal. A turn failure belongs only to the execution that admitted it. */
	private recordContinuationFailure(error: unknown, expected: GoalState | string): void {
		const state = this.getState();
		if (!state || !isGoalExecutionActive(state.status)) return;
		const { goalId } = state;
		if (typeof expected === "string" ? expected !== goalId : !sameGoalExecution(expected, state)) return;
		const message = error instanceof Error ? error.message : String(error);
		const model = this.deps.getModel();
		const classified = classifyFailure({ message, provider: model?.provider });
		const status = classified.reason === "billing_or_quota" ? "usage_limited" : "blocked";
		const refusedBy = isGoalProviderFailure(classified.reason) ? model : undefined;
		const reason = `${classified.reason}: ${message}`;
		harnessLog.warn("goals", "a goal continuation failed", { goalId, failure: classified.reason, stop: status });

		if (status === "usage_limited") {
			this.stopActiveGoal("usage_limited", reason, refusedBy);
			return;
		}

		const isTransient = classified.retryable || getAutoResumableReasonPrefix(reason) !== undefined;
		const inFlight = goalHasInFlightWork(state, this.deps.runtimeFacts());
		const currentStreak = state.systemFailureStreak ?? 0;

		if (!this.stopActiveGoal("blocked", reason, refusedBy)) return;

		// Active workers need the goal to resume in place. The resume policy still rejects permanent failures.
		if (inFlight) {
			this.resumeSystemBlockedGoal();
			return;
		}

		// Trusted progress resets the single retry allowed per streak.
		if (isTransient && currentStreak < 1 && this.resumeSystemBlockedGoal() !== undefined) {
			this.deps.scheduleGoalAutoContinueFromIdle();
		}
	}

	private markBudgetLimited(reason: string): void {
		this.stopActiveGoal("budget_limited", reason);
	}

	markLivenessFaultBlocked(reason: string): boolean {
		return this.stopActiveGoal("blocked", reason);
	}

	private stopActiveGoal(
		status: GoalSystemStop["status"],
		reason: string,
		refusedBy?: GoalStopModel,
		state = this.getState(),
	): boolean {
		const stopped = stopGoalFromSystem(state, { status, reason, refusedBy }, new Date().toISOString());
		if (!stopped.ok || !state) return false;
		this.saveState(stopped.state, getGoalStateRevision(state));
		return true;
	}
}
