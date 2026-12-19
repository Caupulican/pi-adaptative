/**
 * The plan executor: applies `plan` tool calls and runs every open plan of the session to its end.
 *
 * Event-driven, never polling: it reconciles (`plan-reconcile.ts`) after each orchestration store commit (worker
 * outcomes, lane terminals, its own plan events), each fleet room change, each goal synchronization and each tool
 * call. One drain runs at a time. Asynchronous releases, judgments and deliveries ask for a drain on completion.
 * A capacity refusal parks until room changes. A permanent local admission refusal holds the step for replanning.
 *
 * Restart recovery is the same reconcile: every fact it reads is durable (plan events, task outcomes, the parent-input
 * receipts of plan-updates), a release replays through the fleet's idempotency key, and a plan-update's delivery id is
 * the plan, the step and the event's sequence.
 */

import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WorkerClaim } from "../../kernel/autonomy-contracts.ts";
import { renderCommsStateLine } from "../../kernel/comms-records.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import { observeMachine, registerMachine } from "../../kernel/machine-spec.ts";
import { SYSTEM_TIMER_PORT, type TimerPort } from "../../kernel/timer-port.ts";
import { causeHeadline } from "../../kernel/utils/error-text.ts";
import type { Outcome } from "../../kernel/worker-outcome-contract.ts";
import type { WorkerLaneIsolationDeps } from "../delegation/worker-lane-isolation.ts";
import type { GoalState } from "../goals/goal-state.ts";
import type { HarnessNoticeObservation } from "../harness-notice.ts";
import { withSessionBundleAdmission } from "../orchestration/session-bundle-lifecycle.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import { goalObjectiveId } from "../orchestration/work-state-projection.ts";
import type { WorkerReceiptOrigin } from "../orchestration/worker-receipt-origin.ts";
import type { ParentInputDelivery, ParentInputDeliveryOptions } from "../parent-input-delivery.ts";
import type { ProofStakesLevel } from "../proof/stakes-levels.ts";
import { workerResultStakes } from "../proof/worker-proof-sheet.ts";
import { type OrchestrationHome, orchestrationSessionDir } from "../storage/agent-paths.ts";
import type { OperationEffectEngine } from "../system-one/operation-classifier.ts";
import { judgeVoteStep } from "../system-one/plan-vote-rubric.ts";
import { writeFileAtomicSync } from "../util/atomic-file.ts";
import { DeliveryRetry } from "../util/retry-backoff.ts";
import {
	decideCodeJoin,
	isJoinResult,
	JOIN_RESULT_MAX_BYTES,
	type JoinIdentity,
	type JoinResult,
	joinArtifactPath,
	joinOutcomeId,
	mergeResult,
	settleVote,
	workerJoinResult,
} from "./joins.ts";
import { acceptPlanCall } from "./plan-acceptance.ts";
import { tryBuildPlanDispatch } from "./plan-dispatch.ts";
import { planStepTaskId } from "./plan-evidence.ts";
import type { PlanCallContext, PlanExecutorPort, PlanToolInput, PlanToolResult } from "./plan-executor-port.ts";
import { PlanFingerprint, sameVisibleView } from "./plan-fingerprint.ts";
import {
	checkPlanFacts,
	derivePlanId,
	isPlanFromNewerBuild,
	nextPlanJoinNumber,
	PLAN_LIMITS,
	type PlanCloseStatus,
	type PlanNodeSpec,
	type PlanNodeState,
	type PlanRecord,
	type PlanRuntimeState,
	planCriticalPath,
	planNodeOrigin,
	planReleaseKey,
	planVersionOrigins,
} from "./plan-graph.ts";
import { lostPlanNotices } from "./plan-lost-notice.ts";
import { MergeLandings, type MergeStep, mergeLanes, mergeWorkerNodes } from "./plan-merge.ts";
import { PLAN_NODE_MACHINE } from "./plan-node-machine.ts";
import { type PlanAction, type PlanUpdateIntent, reconcilePlans } from "./plan-reconcile.ts";
import { planNodeOfTask } from "./plan-reducer.ts";
import { type PlanReleasePorts, PlanReleases } from "./plan-releases.ts";
import { PlanResultGates } from "./plan-result-gates.ts";
import { placeHereNodes, resolveSince, verifyWrapNodes } from "./plan-revision.ts";
import { planUpdateDelivery, planUpdateDeliveryId } from "./plan-update.ts";
import {
	activeRootPlan,
	isActivePlanView,
	type PlanView,
	planNodeBrief,
	planNodeOutcome,
	planProgressText,
	planView,
} from "./plan-view.ts";
import type { WorkerWriteReach } from "./plan-write-facts.ts";

/** Reconcile passes one drain may run before it yields to the next event. */
const MAX_DRAIN_PASSES = 16;

export interface PlanExecutorDeps extends PlanReleasePorts {
	/** Fires after every orchestration store commit. */
	readonly subscribeStore: (listener: () => void) => () => void;
	/** Where the session's workers may write, read at each plan call (F11). */
	readonly workerWrites: () => WorkerWriteReach;
	readonly engine: () => OperationEffectEngine | undefined;
	readonly goal: () => GoalState | undefined;
	readonly orchestrationHome: () => OrchestrationHome;
	/** The root's session branch, root to leaf (the J4 excerpt and the request a plan answers). */
	readonly rootEntries: () => readonly unknown[];
	readonly captureOrigin: () => WorkerReceiptOrigin;
	/**
	 * The host's claim of one worker attempt (its receipts, changed files and findings), as the session holds it when the
	 * step settles. Undefined when the attempt left no claim; the step's stakes then read from its outcome alone.
	 */
	readonly workerClaim: (taskId: string, attemptId: string) => WorkerClaim | undefined;
	readonly deliverParentInput: (
		delivery: ParentInputDelivery,
		options: ParentInputDeliveryOptions,
	) => Promise<unknown>;
	readonly isDelivered: (deliveryId: string) => boolean;
	/** Acknowledges routed terminal notifications the plan consumed. */
	readonly acknowledge: (notificationIds: readonly string[]) => void;
	/** Retires a worker a closed plan made for one of its steps; the retirement also frees its worktree lane when it had one. */
	readonly retireWorker: (agentId: string) => void;
	/** Fires when a plan's visible state changes (a step starts, settles or is held, a plan opens or closes). */
	readonly planChanged: () => void;
	/** Tells the owner of a plan an older build lost (`lostPlanNotices`), as a harness notice (`plan-lost`). */
	readonly observeNotice: (read: () => HarnessNoticeObservation) => void;
	readonly timers?: () => TimerPort;
	readonly lanes?: () => WorkerLaneIsolationDeps;
	readonly landGate?: () => { readonly gate: "on" | "off"; readonly gateCommand?: string };
}

/** The `stakes` field of a settlement record, present only when a level was read for the step. */
function optionalStakes(stakes: ProofStakesLevel | undefined): { stakes?: ProofStakesLevel } {
	return stakes !== undefined ? { stakes } : {};
}

/** A join result file the executor wrote; anything else, a partial record included, reads as absent. */
function readJoinResult(path: string): JoinResult | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		return isJoinResult(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export class PlanExecutor implements PlanExecutorPort {
	private readonly deps: PlanExecutorDeps;
	private readonly abort = new AbortController();
	private readonly parked = new Set<string>();
	private readonly releases: PlanReleases;
	private readonly pendingJoins = new Map<string, string>();
	private readonly delivering = new Set<string>();
	private readonly currentUpdates = new Set<string>();
	/** After a failed preparation or join, retry only the hold write for this exact version. */
	private readonly failedHolds = new Map<string, string>();
	/** This executor's shadow of every plan step's state; listed in the session's status view while the executor lives. */
	private readonly nodeMachine = observeMachine(PLAN_NODE_MACHINE, { entities: true });
	private readonly unregisterMachine: () => void;
	/** Which plans' inputs moved since the last observation, by reference. */
	private readonly fingerprint = new PlanFingerprint();
	/** The R3 gates on settled results: a dependent or reduce step waits on its review (`plan-result-gates.ts`). */
	private readonly resultGates = new PlanResultGates({
		engine: () => this.deps.engine(),
		signal: this.abort.signal,
		hold: (planId, nodeId, since, detail) => this.holdStep(planId, nodeId, since, detail),
		drain: () => this.requestDrain(),
		canHold: (key) => this.canRetry(key),
		holdFailed: (key) => this.retryFailure(key),
		holdSucceeded: (key) => this.retrySucceeded(key),
	});
	private readonly merges: MergeLandings;
	/** A step's claim report, the source of its open items: the host's claim of that attempt. */
	private readonly reportOf = (taskId: string, attemptId: string | undefined) =>
		attemptId === undefined ? undefined : this.deps.workerClaim(taskId, attemptId)?.report;
	/** The plan views at the last observed snapshot; a view that differs from the one here is a visible change. */
	private readonly visibleViews = new Map<string, PlanView>();
	private unsubscribeStore: (() => void) | undefined;
	private lastSnapshot: TaskRuntimeProjection | undefined;
	private draining = false;
	private dirty = false;
	private disposed = false;
	private readonly retries = new Map<string, DeliveryRetry>();
	private readonly liveRetries = new Set<string>();

	constructor(deps: PlanExecutorDeps) {
		this.deps = deps;
		this.releases = new PlanReleases(
			deps,
			this.abort.signal,
			() => this.requestDrain(),
			(planId, nodeId, version, detail) => this.holdAfterOperation(planId, nodeId, version, detail),
		);
		this.merges = new MergeLandings(deps, () => this.requestDrain());
		this.unregisterMachine = registerMachine(this.nodeMachine, deps.sessionId());
	}

	/** Subscribes to the store and runs the startup reconcile (restart recovery), telling the owner of each lost plan. */
	start(): void {
		if (this.unsubscribeStore || this.disposed) return;
		for (const notice of lostPlanNotices(this.deps.runtime().getSnapshot().plans))
			this.deps.observeNotice(() => notice);
		this.unsubscribeStore = this.deps.subscribeStore(() => {
			this.resetExhaustedRetries();
			this.requestDrain();
		});
		this.requestDrain();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.abort.abort();
		for (const retry of this.retries.values()) retry.reset();
		this.retries.clear();
		this.failedHolds.clear();
		this.unsubscribeStore?.();
		this.releases.dispose();
		this.merges.dispose();
		this.unregisterMachine();
	}

	/** Re-read requirements and wake parked work after a goal or plan change. */
	reconsider(): void {
		this.parked.clear();
		this.resetExhaustedRetries();
		this.releases.reconsider();
		this.requestDrain();
	}

	/**
	 * Closes every open plan `covers` names as cancelled for `reason` (the owner's stop, `stopSessionWorkers`): its running
	 * steps, prepared dispatches and placed jobs stop for `reasonCode`, as a planner's cancel stops them for `plan_closed`.
	 */
	cancelOpenPlans(reason: string, reasonCode: string, covers: (planId: string) => boolean): void {
		for (const [planId, plan] of Object.entries(this.deps.runtime().getSnapshot().plans))
			if (!plan.closed && covers(planId)) this.closePlan(planId, "cancelled", reason, reasonCode);
	}

	/** Whether a release, review, vote or landing for this step is executing now. */
	hasActiveOperation(planId: string, nodeId: string): boolean {
		if (this.disposed) return false;
		const snapshot = this.deps.runtime().getSnapshot();
		const plan = snapshot.plans[planId];
		if (!plan || plan.closed || isPlanFromNewerBuild(plan.record)) return false;
		const node = plan.nodes[nodeId];
		if (!node || node.held || node.release || node.join) return false;
		return (
			this.releases.hasActiveOperation(planId, nodeId, node.since) ||
			this.resultGates.hasActiveOperation(snapshot, planId, nodeId) ||
			this.pendingJoins.get(`${planId}:${nodeId}`) === `${plan.record.version}:${node.since}` ||
			this.merges.awaitingRetry(planId, nodeId, plan.record.version)
		);
	}

	/** The terminal route's predicate: the task runs (or ran) a step of a retained plan. */
	ownsTask(taskId: string): boolean {
		return planNodeOfTask(this.deps.runtime().getSnapshot(), taskId) !== undefined;
	}

	async applyToolCall(input: PlanToolInput, context: PlanCallContext): Promise<PlanToolResult> {
		if (this.disposed) return { ok: false, text: "Plans are unavailable: the session is closing." };
		const runtime = this.deps.runtime();
		const snapshot = runtime.getSnapshot();
		const active = activeRootPlan(snapshot);
		const nowIso = new Date(this.now()).toISOString();
		if (input.action === "cancel") {
			if (!active) return { ok: false, text: "No plan is active." };
			this.closePlan(
				active.planId,
				"cancelled",
				input.reason?.trim().slice(0, PLAN_LIMITS.reasonChars) || "cancelled by the planner",
				"plan_closed",
			);
			harnessLog.info("plan", "a plan is cancelled", { planId: active.planId });
			await this.releaseNow();
			return this.result(
				active.planId,
				["PLAN_UPDATE"],
				[
					"The plan is cancelled. Cancellation was requested for its running steps; their terminal results confirm when they stop.",
				],
			);
		}
		if (input.action === "start" && active) {
			return {
				ok: false,
				text: `A plan is already active ("${active.title}", ${active.planId}). Revise it or cancel it first.`,
			};
		}
		if (input.action === "revise" && !active) return { ok: false, text: "No plan is active; start one." };
		const planId =
			active && input.action === "revise" ? active.planId : derivePlanId(this.deps.sessionId(), context.toolCallId);
		if (input.action === "start" && snapshot.plans[planId]) {
			return this.result(planId, ["PLAN_STARTED"], ["This plan call was already applied."]);
		}
		const plan = snapshot.plans[planId];
		const current = plan && !isPlanFromNewerBuild(plan.record) ? { record: plan.record, runtime: plan } : undefined;
		const goal = this.deps.goal();
		// The input this call serves is read before acceptance awaits: the steps it states serve it, released when they may.
		const origin = this.deps.captureOrigin();
		const accepted = await acceptPlanCall(input, {
			planId,
			objectiveId: goal ? goalObjectiveId(goal.goalId) : `session:${this.deps.sessionId()}`,
			goal,
			...(current ? { current } : {}),
			headroom: runtime.getProjectionCapacity().headroom,
			workerWrites: this.deps.workerWrites(),
			engine: this.deps.engine(),
			entries: this.deps.rootEntries(),
			now: nowIso,
			origin,
			...(context.signal ? { signal: context.signal } : {}),
		});
		if (!accepted.ok) {
			harnessLog.info("plan", "a plan call is refused", {
				action: input.action,
				problems: accepted.problems.length,
			});
			const verb = input.action === "start" ? "started" : "revised";
			return {
				ok: false,
				text: [`The plan was not ${verb}. Fix:`, ...accepted.problems.map((line) => `- ${line}`)].join("\n"),
			};
		}
		runtime.recordPlan(accepted.record);
		harnessLog.info("plan", input.action === "start" ? "a plan is recorded" : "a plan is revised", {
			planId,
			version: accepted.record.version,
			steps: accepted.record.nodes.length,
			unjudged: accepted.record.unjudged,
		});
		await this.releaseNow();
		return this.result(planId, [input.action === "start" ? "PLAN_STARTED" : "PLAN_UPDATE"], accepted.notes);
	}

	private now(): number {
		return (this.deps.timers?.() ?? SYSTEM_TIMER_PORT).now();
	}

	/**
	 * Closes a plan. Its running steps stop through their own cancels (the reconcile); a prepared step that was never
	 * admitted is released here, by the plan's scope, since nothing else would release it.
	 */
	private closePlan(planId: string, status: PlanCloseStatus, reason: string, laneReasonCode: string): void {
		this.deps.runtime().closePlan({ planId, status, reason });
		this.resultGates.forgetPlan(planId);
		this.merges.forgetPlan(planId);
		for (const key of this.pendingJoins.keys()) if (key.startsWith(`${planId}:`)) this.pendingJoins.delete(key);
		this.deps.fleet().cancel({ kind: "plan", planId }, laneReasonCode);
	}

	/**
	 * Holds a step for re-planning in plain words, only on the spec version the caller read and while the step still waits: a
	 * step revised, released or held since is left as it is.
	 */
	private holdStep(planId: string, nodeId: string, since: number, detail: string): void {
		const plan = this.deps.runtime().getSnapshot().plans[planId];
		const runtime = plan?.nodes[nodeId];
		if (
			!plan ||
			plan.closed ||
			!runtime ||
			runtime.since !== since ||
			runtime.release ||
			runtime.held ||
			runtime.join
		)
			return;
		this.deps.runtime().holdPlanNode({
			planId,
			nodeId,
			reason: "replan",
			detail: detail.slice(0, PLAN_LIMITS.detailChars),
			generation: since,
		});
		harnessLog.info("plan", "a plan step waits for re-planning", { planId, nodeId });
	}

	private holdAfterOperation(planId: string, nodeId: string, since: number, detail: string): void {
		if (this.disposed) return;
		const plan = this.deps.runtime().getSnapshot().plans[planId];
		if (!plan || plan.closed || isPlanFromNewerBuild(plan.record)) return;
		const key = this.operationHoldKey(planId, nodeId, since, plan.record.version);
		try {
			this.holdStep(planId, nodeId, since, detail);
			this.failedHolds.delete(key);
			this.retrySucceeded(key);
		} catch (error) {
			this.failedHolds.set(key, detail.slice(0, PLAN_LIMITS.detailChars));
			this.liveRetries.add(key);
			this.retryFailure(key);
			harnessLog.warn("plan", "a step hold could not be recorded", { planId, nodeId, error: causeHeadline(error) });
		}
	}

	private operationHoldKey(planId: string, nodeId: string, since: number, version: number): string {
		return JSON.stringify(["operation-hold", planId, nodeId, since, version]);
	}

	/** Runs a drain now (parked work included) and waits for the releases it started. */
	private async releaseNow(): Promise<void> {
		this.reconsider();
		await Promise.resolve();
		await this.releases.settleStarts();
	}

	private result(
		planId: string,
		codes: Parameters<typeof renderCommsStateLine>[0],
		notes: readonly string[],
	): PlanToolResult {
		const view = planView(this.deps.runtime().getSnapshot(), planId);
		if (!view) return { ok: false, text: "The plan is no longer retained." };
		const codeLine = renderCommsStateLine(codes);
		const lines = [
			...(codeLine ? [codeLine] : []),
			`Plan ${view.planId} "${view.title}" version ${view.version}: ${planProgressText(view.counts)}`,
			...view.nodes.map(
				(node) =>
					`- ${node.id} (${node.kind}): ${PLAN_NODE_MACHINE.plain(node.state)}: ${(node.held?.detail ?? node.intent).replace(/\s+/g, " ").slice(0, 160)}`,
			),
			...(view.rootOwned.length > 0 ? [`Requirements no step proves (yours): ${view.rootOwned.join(", ")}.`] : []),
			...notes,
			...(!isActivePlanView(view)
				? []
				: view.counts.held > 0
					? ["Address held steps within your authority; if no independent work remains, end the turn."]
					: view.nodes.some(
								(node) => node.state === "ready" || node.state === "admitted" || node.state === "running",
							)
						? [
								"Continue independent work, or end the turn if none remains; the plan wakes you when a result or decision needs you.",
							]
						: ["If no independent work remains, end the turn."]),
		];
		return {
			ok: true,
			text: lines.join("\n"),
			planId,
			version: view.version,
			counts: view.counts,
			started: view.counts.running,
			waiting: view.counts.waiting,
		};
	}

	// ---- the drain ----

	/** Retry state keeps only identity; each attempt is rebuilt from the latest projection. */
	private canRetry(key: string): boolean {
		this.liveRetries.add(key);
		const retry = this.retries.get(key);
		return !retry || (!retry.pending && !retry.exhausted);
	}

	private retryFailure(key: string): void {
		if (this.disposed) return;
		let retry = this.retries.get(key);
		if (!retry) {
			retry = new DeliveryRetry({
				timers: this.deps.timers,
				wake: () => this.requestDrain(),
				onError: (error) =>
					harnessLog.warn("plan", "a plan recovery timer failed", { error: causeHeadline(error) }),
			});
			this.retries.set(key, retry);
		}
		retry.schedule();
	}

	private retrySucceeded(key: string): void {
		const state = this.retries.get(key);
		if (!state) return;
		this.retries.delete(key);
		state.reset();
	}

	private resetExhaustedRetries(): void {
		for (const [key, retry] of this.retries) if (retry.exhausted) this.retrySucceeded(key);
	}

	private pruneRetries(): void {
		for (const key of this.retries.keys()) if (!this.liveRetries.has(key)) this.retrySucceeded(key);
		for (const key of this.failedHolds.keys()) if (!this.liveRetries.has(key)) this.failedHolds.delete(key);
	}

	private requestDrain(): void {
		this.dirty = true;
		if (this.draining || this.disposed) return;
		this.draining = true;
		queueMicrotask(() => this.drain());
	}

	private drain(): void {
		let passes = 0;
		try {
			while (this.dirty && !this.disposed && passes < MAX_DRAIN_PASSES) {
				this.dirty = false;
				passes += 1;
				this.pass();
			}
			if (this.dirty && passes >= MAX_DRAIN_PASSES)
				harnessLog.warn("plan", "a plan drain reached its pass bound; the next event resumes it", { passes });
		} catch (error) {
			harnessLog.warn("plan", "a plan drain failed", { error: causeHeadline(error) });
		} finally {
			this.draining = false;
		}
	}

	private pass(): void {
		const runtime = this.deps.runtime();
		const snapshot = runtime.getSnapshot();
		this.liveRetries.clear();
		this.releases.begin(snapshot);
		if (Object.keys(snapshot.plans).length === 0) {
			this.currentUpdates.clear();
			this.releases.subscribe();
			this.pruneRetries();
			// A plan the snapshot dropped must still leave the panel, even when no plan is left to reconcile.
			this.observe(snapshot);
			return;
		}
		this.resultGates.refresh(snapshot, this.reportOf);
		const result = reconcilePlans(snapshot, this.deps.goal());
		for (const action of result.actions) {
			if (this.failedHolds.size && (action.kind === "release" || action.kind === "code_join")) {
				const { planId, nodeId } = action;
				const plan = snapshot.plans[planId];
				const since = plan?.nodes[nodeId]?.since;
				if (plan && since !== undefined) {
					const key = this.operationHoldKey(planId, nodeId, since, plan.record.version);
					const detail = this.failedHolds.get(key);
					if (detail !== undefined) {
						if (this.canRetry(key)) this.holdAfterOperation(planId, nodeId, since, detail);
						continue;
					}
				}
			}
			const key = this.actionKey(action);
			const durable = action.kind === "hold" || action.kind === "settle";
			const retryKey = durable
				? JSON.stringify([
						"action",
						action.kind,
						action.planId,
						action.nodeId,
						snapshot.plans[action.planId]?.nodes[action.nodeId]?.since,
						action.generation,
					])
				: undefined;
			if (this.parked.has(key) || (retryKey !== undefined && !this.canRetry(retryKey))) continue;
			try {
				if (action.kind === "release") this.release(action, snapshot);
				else this.apply(action);
				if (retryKey !== undefined) this.retrySucceeded(retryKey);
			} catch (error) {
				// A hold or settlement has a versioned journal key. Other effects can have partially run.
				if (retryKey !== undefined) this.retryFailure(retryKey);
				else this.parked.add(key);
				harnessLog.warn("plan", "a plan action failed", {
					action: action.kind,
					planId: action.planId,
					error: causeHeadline(error),
				});
			}
		}
		for (const id of result.acknowledge) {
			const key = JSON.stringify(["ack", id]);
			if (!this.canRetry(key)) continue;
			try {
				this.deps.acknowledge([id]);
				this.retrySucceeded(key);
			} catch (error) {
				this.retryFailure(key);
				harnessLog.warn("plan", "a terminal acknowledgement failed", { error: causeHeadline(error) });
			}
		}
		this.deliverUpdates(result.updates);
		this.pruneRetries();
		this.releases.subscribe();
		this.observe(runtime.getSnapshot());
	}

	private actionKey(action: PlanAction): string {
		switch (action.kind) {
			case "cancel_task":
				return `cancel:${action.taskId}`;
			case "close":
				return `close:${action.planId}`;
			case "retire_worker":
				return `retire:${action.agentId}`;
			case "release": {
				const plan = this.deps.runtime().getSnapshot().plans[action.planId];
				const since = plan?.nodes[action.nodeId]?.since ?? 0;
				return planReleaseKey(action.planId, action.nodeId, since);
			}
			default:
				return `${action.kind}:${action.planId}:${action.nodeId}`;
		}
	}

	private planOf(planId: string): { snapshot: TaskRuntimeProjection; plan: PlanRuntimeState; record: PlanRecord } {
		const snapshot = this.deps.runtime().getSnapshot();
		const plan = snapshot.plans[planId];
		if (!plan || isPlanFromNewerBuild(plan.record)) throw new Error(`plan ${planId} is not runnable`);
		return { snapshot, plan, record: plan.record };
	}

	private nodeOf(record: PlanRecord, nodeId: string): PlanNodeSpec {
		const node = record.nodes.find((entry) => entry.id === nodeId);
		if (!node) throw new Error(`plan ${record.planId} has no step ${nodeId}`);
		return node;
	}

	private apply(action: Exclude<PlanAction, { kind: "release" }>): void {
		const runtime = this.deps.runtime();
		switch (action.kind) {
			case "settle": {
				const { snapshot, plan } = this.planOf(action.planId);
				runtime.settlePlanNode({
					planId: action.planId,
					nodeId: action.nodeId,
					outcomeId: action.outcomeId,
					generation: action.generation,
					...optionalStakes(this.stakesOfStep(snapshot, plan, action.nodeId, action.outcome)),
				});
				harnessLog.info("plan", "a plan step is settled", { planId: action.planId, nodeId: action.nodeId });
				return;
			}
			case "hold":
				runtime.holdPlanNode({
					planId: action.planId,
					nodeId: action.nodeId,
					reason: action.reason,
					detail: action.detail,
					generation: action.generation,
				});
				harnessLog.info("plan", "a plan step is held", {
					planId: action.planId,
					nodeId: action.nodeId,
					reason: action.reason,
				});
				return;
			case "close":
				this.closePlan(action.planId, action.status, action.reason, "plan_closed");
				harnessLog.info("plan", "a plan is closed", {
					planId: action.planId,
					status: action.status,
					reason: action.reason,
				});
				return;
			case "cancel_task":
				this.cancelTask(action.taskId, action.reason);
				return;
			case "retire_worker":
				this.deps.retireWorker(action.agentId);
				harnessLog.info("plan", "a closed plan's worker is retired", { planId: action.planId });
				return;
			case "code_join":
			case "worker_join":
				this.decideJoin(action);
				return;
			case "verify_wrap": {
				const revised = this.hostRevision(
					action.planId,
					action.nodeId,
					action.outcome.generation,
					"an independent check",
					(record, version) => verifyWrapNodes(record, action.nodeId, action.requirementIds, version),
				);
				if (revised && !action.settled) {
					const { snapshot, plan } = this.planOf(action.planId);
					const { outcomeId, generation } = action.outcome;
					const stakes = this.stakesOfStep(snapshot, plan, action.nodeId, action.outcome);
					runtime.settlePlanNode({
						planId: action.planId,
						nodeId: action.nodeId,
						outcomeId,
						generation,
						...optionalStakes(stakes),
					});
				}
				return;
			}
			case "replace":
				this.hostRevision(
					action.planId,
					action.nodeId,
					action.outcome.generation,
					"a re-placement on this machine",
					(record, version) => placeHereNodes(record, action.nodeId, version),
				);
				return;
		}
	}

	/** Stops a task the plan no longer runs: through its lane when an attempt is live, else in the store. */
	private cancelTask(taskId: string, reason: string): void {
		const snapshot = this.deps.runtime().getSnapshot();
		const task = snapshot.tasks[taskId];
		if (!task) return;
		const attemptId = task.attemptIds[task.attemptIds.length - 1];
		const status = attemptId ? snapshot.attempts[attemptId]?.status : undefined;
		const live =
			status !== undefined &&
			!["completed", "partial", "blocked", "failed", "cancelled", "expired"].includes(status);
		if (live) {
			this.deps.fleet().cancel({ kind: "lane", laneId: taskId }, reason);
			// The lane's terminal arrives as a store commit; until then the same cancel is not repeated.
			this.parked.add(`cancel:${taskId}`);
		} else this.deps.runtime().cancelTask(taskId, reason);
		harnessLog.info("plan", "a plan task is stopped", { taskId, reason, live });
	}

	/**
	 * A host revision (verify wrap, re-placement): version+1 with the new nodes; a version the facts refuse holds the step
	 * for the root's revise instead.
	 */
	private hostRevision(
		planId: string,
		nodeId: string,
		generation: number,
		what: string,
		build: (record: PlanRecord, version: number) => { nodes: PlanNodeSpec[]; final: string } | undefined,
	): boolean {
		const runtime = this.deps.runtime();
		const { plan, record } = this.planOf(planId);
		const version = record.version + 1;
		const built = build(record, version);
		const nodes = built ? resolveSince(record, plan, built.nodes, version, false) : undefined;
		const cited = [...new Set((nodes ?? []).flatMap((node) => node.requirementIds))];
		const facts =
			built && nodes
				? checkPlanFacts(record.title, nodes, built.final, {
						version,
						requirementIds: cited,
						openRequirementIds: [],
						headroom: runtime.getProjectionCapacity().headroom,
						releasedTasks: Object.values(plan.nodes).filter((entry) => entry.release).length,
						maxScopeChars: PLAN_LIMITS.scopeChars,
						sessionCwd: this.deps.workerWrites().cwd,
					})
				: undefined;
		if (!built || !facts?.ok) {
			const detail = `step ${nodeId} needs ${what}, and the plan has no room for it; revise the plan`;
			runtime.holdPlanNode({ planId, nodeId, reason: "replan", detail, generation });
			harnessLog.info("plan", "a host revision does not fit; the step is held", { planId, nodeId, what });
			return false;
		}
		// The steps a host revision states serve the input the step it revises for served.
		const served = record.nodes.find((node) => node.id === nodeId);
		const origin = served ? planNodeOrigin(record, served) : undefined;
		runtime.recordPlan({
			...record,
			version,
			nodes: facts.nodes,
			final: built.final,
			revisedAt: new Date(this.now()).toISOString(),
			origins: planVersionOrigins(record.origins, facts.nodes, version, origin),
		});
		harnessLog.info("plan", "a plan is revised by the host", { planId, nodeId, what, version });
		return true;
	}

	private joinIdentity(plan: PlanRuntimeState, planId: string, nodeId: string): JoinIdentity {
		const n = nextPlanJoinNumber(plan.nodes[nodeId]);
		const relative = joinArtifactPath(planId, nodeId, n);
		const absolute = join(orchestrationSessionDir(this.deps.orchestrationHome(), this.deps.sessionId()), relative);
		return {
			outcomeId: joinOutcomeId(planId, nodeId, n),
			generation: n,
			recordedAt: new Date(this.now()).toISOString(),
			artifact: absolute.length <= PLAN_LIMITS.artifactChars ? absolute : relative,
		};
	}

	/** A join uses one current plan snapshot and settlement identity before dispatching on its rule. */
	private decideJoin(action: Extract<PlanAction, { kind: "code_join" | "worker_join" }>): void {
		const { planId, nodeId } = action;
		const { snapshot, plan, record } = this.planOf(planId);
		const node = this.nodeOf(record, nodeId);
		const identity = this.joinIdentity(plan, planId, nodeId);
		if (action.kind === "worker_join") {
			const stakes = this.stakesOfStep(snapshot, plan, nodeId, action.outcome);
			const findings = this.resultGates.findingsOf(planId, nodeId);
			this.settleJoin(
				planId,
				nodeId,
				workerJoinResult(snapshot, plan, record, node, action.outcome, identity, stakes, findings),
			);
			return;
		}
		const decision = decideCodeJoin(snapshot, plan, record, node, identity);
		if (decision.kind === "wait") return;
		if (decision.kind === "settle") {
			this.settleJoin(planId, nodeId, decision.result);
			for (const member of decision.cancel) {
				const taskId = planStepTaskId(snapshot, plan.nodes[member]);
				if (taskId && !plan.nodes[member]?.settled) this.cancelTask(taskId, "plan_join_settled");
			}
			return;
		}
		const key = `${planId}:${nodeId}`;
		const version = `${record.version}:${node.since}`;
		if (this.pendingJoins.get(key) === version) return;
		const work =
			decision.kind === "merge"
				? this.merges
						.start(planId, nodeId, record.version, mergeLanes(snapshot, plan, record, node), () => {
							if (!this.mergeIsCurrent(planId, nodeId, record.version, node.since))
								throw new Error("The merge plan changed.");
						})
						?.then((step) => {
							if (this.mergeIsCurrent(planId, nodeId, record.version, node.since))
								this.actOnMerge(planId, nodeId, node.since, step);
						})
				: this.judgeVote(planId, nodeId, node.since, decision.candidates);
		if (!work) return;
		this.pendingJoins.set(key, version);
		void work.then(
			() => {
				if (this.pendingJoins.get(key) === version) this.pendingJoins.delete(key);
				this.requestDrain();
			},
			(error: unknown) => {
				if (this.disposed || this.pendingJoins.get(key) !== version) return;
				this.pendingJoins.delete(key);
				try {
					if (this.planOf(planId).record.version === record.version)
						this.holdAfterOperation(
							planId,
							nodeId,
							node.since,
							`The join could not finish: ${causeHeadline(error)}`,
						);
				} catch (holdError) {
					harnessLog.warn("plan", "a failed join could not record its hold", {
						planId,
						nodeId,
						error: causeHeadline(error),
						holdError: causeHeadline(holdError),
					});
				}
				this.requestDrain();
			},
		);
	}

	/**
	 * S6: the vote's candidates are judged on its criteria and the exit they reach acts (`plan-vote-rubric.ts`). The plan is
	 * re-read after the judgment: a vote that moved on in the meantime is left as it is.
	 */
	private async judgeVote(
		planId: string,
		nodeId: string,
		since: number,
		candidates: readonly { readonly nodeId: string; readonly outcome: Outcome }[],
	): Promise<void> {
		const { snapshot, plan, record } = this.planOf(planId);
		const { step } = await judgeVoteStep(this.deps.engine(), {
			snapshot,
			plan,
			record,
			vote: this.nodeOf(record, nodeId),
			candidates,
			reportOf: this.reportOf,
			signal: this.abort.signal,
		});
		const current = this.planOf(planId);
		const runtime = current.plan.nodes[nodeId];
		if (
			this.abort.signal.aborted ||
			!runtime ||
			runtime.held ||
			runtime.join ||
			runtime.since !== since ||
			current.record.version !== record.version ||
			current.plan.closed
		)
			return;
		const identity = this.joinIdentity(current.plan, planId, nodeId);
		const node = this.nodeOf(current.record, nodeId);
		const latest = decideCodeJoin(current.snapshot, current.plan, current.record, node, identity);
		if (
			latest.kind !== "rubric" ||
			latest.candidates.length !== candidates.length ||
			latest.candidates.some(({ nodeId: id, outcome }, index) => {
				const before = candidates[index];
				return (
					before?.nodeId !== id ||
					before.outcome.outcomeId !== outcome.outcomeId ||
					before.outcome.generation !== outcome.generation
				);
			})
		)
			return;
		this.settleJoin(
			planId,
			nodeId,
			settleVote(latest.candidates, current.plan, current.record, node, identity, step),
		);
	}

	private mergeIsCurrent(planId: string, nodeId: string, version: number, since: number): boolean {
		if (this.disposed) return false;
		const plan = this.deps.runtime().getSnapshot().plans[planId];
		const node = plan?.nodes[nodeId];
		return (
			!!plan && !plan.closed && plan.record.version === version && node?.since === since && !node.held && !node.join
		);
	}

	/** Applies a landing's step to its merge join: settle, wait for a retry, add the merge worker, or hold with its words. */
	private actOnMerge(planId: string, nodeId: string, since: number, step: MergeStep): void {
		const { snapshot, plan, record } = this.planOf(planId);
		if (step.kind === "hold") this.holdAfterOperation(planId, nodeId, since, step.detail);
		else if (step.kind === "retry") this.merges.retry(planId, nodeId, step.afterMs);
		else if (step.kind === "merge_worker")
			this.hostRevision(planId, nodeId, since, "a merge worker", (fresh, version) =>
				mergeWorkerNodes(fresh, nodeId, step, version),
			);
		else {
			const identity = this.joinIdentity(plan, planId, nodeId);
			this.settleJoin(planId, nodeId, mergeResult(snapshot, plan, record, this.nodeOf(record, nodeId), identity));
		}
	}

	/**
	 * The stakes a released step's settled outcome reads: the host's claim of that attempt (receipts, changed files, findings)
	 * and the outcome. Read here, when the step settles, and recorded on the step, so the plan's sheet never reads the branch.
	 * A reading that fails is logged and the step settles without a level, as a proof sheet that cannot be built does: stakes
	 * inform and never hold a step.
	 */
	private stakesOfStep(
		snapshot: TaskRuntimeProjection,
		plan: PlanRuntimeState,
		nodeId: string,
		outcome: Outcome,
	): ProofStakesLevel | undefined {
		try {
			const taskId = planStepTaskId(snapshot, plan.nodes[nodeId]);
			const attemptId = outcome.attempts.at(-1)?.attemptId;
			const claim =
				taskId !== undefined && attemptId !== undefined ? this.deps.workerClaim(taskId, attemptId) : undefined;
			return workerResultStakes({ claim, outcome }).level;
		} catch (error) {
			harnessLog.warn("proof", "a plan step's stakes could not be read; the step settles without a level", {
				nodeId,
				error: causeHeadline(error),
			});
			return undefined;
		}
	}

	/** Writes the join's full result, then records the settlement. A failed write is logged; the plan still moves. */
	private settleJoin(planId: string, nodeId: string, result: JoinResult): void {
		const bounded = (value: JoinResult): string => JSON.stringify(value);
		let text = bounded(result);
		if (Buffer.byteLength(text, "utf8") > JOIN_RESULT_MAX_BYTES) {
			text = bounded({ ...result, changedFiles: result.changedFiles.slice(0, 64), gaps: result.gaps.slice(0, 32) });
		}
		const path = result.artifact;
		if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
			try {
				withSessionBundleAdmission(this.deps.orchestrationHome(), this.deps.sessionId(), () => {
					mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
					writeFileAtomicSync(path, text, { mode: 0o600 });
				});
			} catch (error) {
				harnessLog.warn("plan", "a join result could not be written", {
					planId,
					nodeId,
					error: causeHeadline(error),
				});
			}
		}
		this.deps.runtime().settlePlanJoin({
			planId,
			nodeId,
			outcome: result.outcome,
			artifact: path,
			...(result.stakes !== undefined ? { stakes: result.stakes } : {}),
		});
		harnessLog.info("plan", "a plan join is settled", {
			planId,
			nodeId,
			status: result.outcome.status,
			members: result.members.length,
		});
	}

	// ---- releases ----

	/**
	 * Rule 5: one release through the fleet. A read-only step may go to a linked machine (`plan-placement.ts`); otherwise it
	 * starts here, within the room's ready window.
	 */
	private release(action: Extract<PlanAction, { kind: "release" }>, snapshot: TaskRuntimeProjection): void {
		const plan = snapshot.plans[action.planId];
		if (!plan || isPlanFromNewerBuild(plan.record)) return;
		const record = plan.record;
		const node = this.nodeOf(record, action.nodeId);
		if (this.resultGates.waiting(record.planId, node.id) || !this.releases.ready(snapshot, record.planId, node))
			return;
		const built = tryBuildPlanDispatch(snapshot, plan, record, node, planCriticalPath(record), {
			reportOf: this.reportOf,
			conflictingFindings: this.resultGates.findingsRead(record.planId, node.id, "conflict"),
			openFindings: this.resultGates.findingsRead(record.planId, node.id, "open"),
		});
		if (!built.ok || (node.kind === "verify" && built.dispatch.verification === undefined)) {
			const reason = !built.ok ? built.reason : "a result or attempt needed for this review is missing";
			this.holdAfterOperation(record.planId, node.id, node.since, reason);
			return;
		}
		this.releases.start(node, built.dispatch);
	}

	// ---- plan-updates and the machine shadow ----

	private deliverUpdates(updates: readonly PlanUpdateIntent[]): void {
		this.currentUpdates.clear();
		if (updates.length === 0) return;
		const snapshot = this.deps.runtime().getSnapshot();
		for (const intent of updates) {
			const deliveryId = planUpdateDeliveryId(intent.planId, intent.input);
			this.currentUpdates.add(deliveryId);
			const retryKey = JSON.stringify(["update", deliveryId]);
			if (this.deps.isDelivered(deliveryId)) {
				this.retrySucceeded(retryKey);
				continue;
			}
			if (!this.canRetry(retryKey) || this.delivering.has(deliveryId)) continue;
			const view = planView(snapshot, intent.planId);
			if (!view) continue;
			const result = intent.artifact ? readJoinResult(intent.artifact) : undefined;
			// A plan that finished on a plain step has no combined result to read: its update carries that step's outcome.
			const plan = snapshot.plans[intent.planId];
			const stepOutcome =
				!result && plan && intent.input.kind === "settled" && intent.input.nodeId !== undefined
					? planNodeOutcome(snapshot, plan, intent.input.nodeId)
					: undefined;
			const brief = planNodeBrief(snapshot, intent.planId, intent.input.nodeId);
			// The join's recorded level: the highest its steps settled at, read from the durable record, not the artifact.
			const joinStakes =
				intent.input.nodeId !== undefined
					? snapshot.plans[intent.planId]?.nodes[intent.input.nodeId]?.join?.stakes
					: undefined;
			const delivery = planUpdateDelivery(
				view,
				{
					...intent.input,
					...(result ? { result } : {}),
					...(stepOutcome ? { stepOutcome } : {}),
					...(brief ? { brief } : {}),
					...(joinStakes ? { stakes: joinStakes } : {}),
				},
				this.deps.captureOrigin(),
				snapshot,
			);
			void this.deliverUpdate(deliveryId, retryKey, intent, delivery);
		}
	}

	private async deliverUpdate(
		deliveryId: string,
		retryKey: string,
		intent: PlanUpdateIntent,
		delivery: ParentInputDelivery,
	): Promise<void> {
		this.delivering.add(deliveryId);
		try {
			await this.deps.deliverParentInput(delivery, {
				signal: this.abort.signal,
				withAppend: (append) => {
					if (
						this.disposed ||
						!this.currentUpdates.has(deliveryId) ||
						!reconcilePlans(this.deps.runtime().getSnapshot(), this.deps.goal()).updates.some(
							(current) => planUpdateDeliveryId(current.planId, current.input) === deliveryId,
						)
					)
						throw new Error("The plan update changed before delivery.");
					return append();
				},
			});
			this.retrySucceeded(retryKey);
			harnessLog.info("plan", "a plan update is delivered", { planId: intent.planId, kind: intent.input.kind });
		} catch (error) {
			if (!this.disposed && this.currentUpdates.has(deliveryId)) {
				this.retryFailure(retryKey);
				harnessLog.warn("plan", "a plan update could not be delivered", {
					planId: intent.planId,
					error: causeHeadline(error),
				});
			}
		} finally {
			this.delivering.delete(deliveryId);
		}
	}

	private observe(snapshot: TaskRuntimeProjection): void {
		if (snapshot === this.lastSnapshot) return;
		this.lastSnapshot = snapshot;
		let visibleChange = false;
		// A plan the snapshot no longer holds leaves the panel, and its fingerprint goes with it.
		for (const planId of [...this.visibleViews.keys()]) {
			if (snapshot.plans[planId] !== undefined) continue;
			this.visibleViews.delete(planId);
			this.fingerprint.forget(planId);
			visibleChange = true;
		}
		// Only a plan whose inputs moved is rebuilt: its steps' state moves go to the machine shadow, and its view is compared
		// with the one the panel last saw.
		for (const planId of this.fingerprint.changed(snapshot)) {
			// planView is undefined only for an id the snapshot lacks; `changed` reads the snapshot's own plans.
			const view = planView(snapshot, planId);
			if (view === undefined) continue;
			const before = this.visibleViews.get(planId);
			if (before === undefined || !sameVisibleView(before, view)) visibleChange = true;
			this.recordStepMoves(before, view);
			this.visibleViews.set(planId, view);
		}
		// The panel is a function of these views; the store commits of other work leave them as they were, so the owner's
		// screen redraws only when a plan's visible state moves (a step starts, settles or is held, a plan opens or closes,
		// or its text changes).
		if (visibleChange) this.deps.planChanged();
	}

	/** Records each step of a plan whose state moved since the last observation; a step new to the plan moves nothing. */
	private recordStepMoves(before: PlanView | undefined, view: PlanView): void {
		if (before === undefined) return;
		const states = new Map<string, PlanNodeState>(before.nodes.map((node) => [node.id, node.state] as const));
		for (const node of view.nodes) {
			const was = states.get(node.id);
			if (was !== undefined && was !== node.state)
				this.nodeMachine.record(was, node.state, `plan step ${view.planId}/${node.id}`);
		}
	}
}
