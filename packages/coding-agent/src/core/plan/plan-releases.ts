/**
 * The lifetime of a plan step between readiness and a durable task receipt. Every version has one entry.
 * Preparation owns its allocation until admission, refusal, replacement, or disposal. A wait records what
 * can wake it, so unrelated progress never retries a refused backend or unblocks a permanent hold.
 */
import { harnessLog } from "../../kernel/harness-log.ts";
import { causeHeadline } from "../../kernel/utils/error-text.ts";
import { workerAgentMessageId } from "../delegation/worker-agent-control.ts";
import { PLAN_VERIFIER_UNAVAILABLE } from "../delegation/worker-profile-resolver.ts";
import {
	type FleetDispatch,
	type FleetRefusal,
	type FleetScheduler,
	fleetWorkerReplayKey,
	type RoomQuery,
} from "../fleet/fleet-types.ts";
import { weightOf } from "../fleet/local-admit.ts";
import { PLACEMENT_ABANDONED, placedJobOfLane } from "../orchestration/linked-placement.ts";
import type { DurableTaskRuntime, TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import type { AttemptRuntimeState } from "../orchestration/task-runtime-state.ts";
import { WORK_TREE_CAPACITY_EXHAUSTED, WorkTreeCapacityError } from "../orchestration/work-tree-capacity.ts";
import type { Placement } from "../placement/placement-types.ts";
import { type PlanNodeSpec, planReleaseKey } from "./plan-graph.ts";
import { WORKTREE_UNAVAILABLE, worktreeUnavailableWords } from "./plan-merge.ts";
import { type PlanBotTarget, pinnedBotOf, placementFor } from "./plan-placement.ts";

type PlanFleet = Pick<
	FleetScheduler,
	| "prepare"
	| "admit"
	| "cancel"
	| "room"
	| "subscribeRoom"
	| "releasePrepared"
	| "placementCandidates"
	| "boundMachine"
	| "hasRemoteBackend"
	| "subscribeCandidates"
>;
export interface PlanReleasePorts {
	readonly runtime: () => DurableTaskRuntime;
	readonly fleet: () => PlanFleet;
	readonly sessionId: () => string;
	readonly namedBot?: (alias: string) => PlanBotTarget | undefined;
}

type Step = NonNullable<FleetDispatch["plan"]>;
type Phase =
	| { kind: "ready" }
	| { kind: "preparing"; placement: Placement }
	| { kind: "tree" }
	| { kind: "window" }
	| { kind: "room" }
	| { kind: "machine" };

interface Release {
	readonly key: string;
	readonly step: Step;
	readonly query: RoomQuery;
	readonly roomKey: string;
	phase: Phase;
	prepared?: Placement;
	refused: Set<string>;
	botDeclined?: true;
}

const WORKER_START_ERROR = "worker_start_error:";

function waiting(snapshot: TaskRuntimeProjection, { planId, nodeId, version }: Step): boolean {
	const plan = snapshot.plans[planId];
	const node = plan?.nodes[nodeId];
	return !!node && !plan.closed && node.since === version && !node.release && !node.held && !node.join;
}

function sameTarget(previous: Placement, next: Placement): boolean {
	if (previous.kind === "bot") return next.kind === "bot" && previous.botId === next.botId;
	if (previous.kind === "remote_machine")
		return next.kind === "remote_machine" && previous.machineId === next.machineId;
	return previous.kind === next.kind;
}

export class PlanReleases {
	private readonly ports: PlanReleasePorts;
	private readonly signal: AbortSignal;
	private readonly wake: () => void;
	private readonly hold: (planId: string, nodeId: string, version: number, detail: string) => void;
	private readonly entries = new Map<string, Release>();
	private indexed?: TaskRuntimeProjection["attempts"];
	private readonly receipts = new Map<string, AttemptRuntimeState | null>();
	private readonly starts = new Set<Promise<void>>();
	private readonly subscriptions = new Map<string, () => void>();
	private unsubscribeCandidates?: () => void;
	private readonly free = new Map<string, number>();
	private available: number | undefined;

	constructor(
		ports: PlanReleasePorts,
		signal: AbortSignal,
		wake: () => void,
		hold: (planId: string, nodeId: string, version: number, detail: string) => void,
	) {
		this.ports = ports;
		this.signal = signal;
		this.wake = wake;
		this.hold = hold;
	}

	/** Preparation is executing for this exact step. */
	hasActiveOperation(planId: string, nodeId: string, since: number): boolean {
		return this.entries.get(planReleaseKey(planId, nodeId, since))?.phase.kind === "preparing";
	}

	dispose(): void {
		this.unsubscribeCandidates?.();
		for (const unsubscribe of this.subscriptions.values()) unsubscribe();
		this.subscriptions.clear();
		for (const entry of this.entries.values()) this.release(entry);
		this.entries.clear();
		this.receipts.clear();
		this.indexed = undefined;
	}

	private release(entry: Release): void {
		if (entry.prepared) this.ports.fleet().releasePrepared(entry.key);
		entry.prepared = undefined;
	}

	/** Only active plan versions can retain prepared offers. A later completion checks the same identity again. */
	begin(snapshot: TaskRuntimeProjection): void {
		this.free.clear();
		this.available = undefined;
		for (const [key, entry] of this.entries) {
			if (waiting(snapshot, entry.step)) continue;
			this.release(entry);
			this.entries.delete(key);
		}
	}

	reconsider(): void {
		for (const entry of this.entries.values()) if (entry.phase.kind !== "preparing") entry.phase = { kind: "ready" };
	}

	async settleStarts(): Promise<void> {
		await Promise.allSettled(this.starts);
	}

	/** Index once per immutable revision, only if a step is ready. Historical native attempts have just the
	 * session-scoped control id. A killed preparation without a published job is never a release receipt. */
	private recover(snapshot: TaskRuntimeProjection, step: Step, key: string, node: PlanNodeSpec): boolean {
		if (this.indexed !== snapshot.attempts) {
			this.receipts.clear();
			for (const attempt of Object.values(snapshot.attempts)) {
				if ((attempt.result?.reasonCode ?? attempt.reasonCode) === PLACEMENT_ABANDONED) continue;
				const { placement, controlMessageId } = attempt.dispatch;
				const identity = placement?.idempotencyKey ?? controlMessageId;
				if (!identity) continue;
				const prior = this.receipts.get(identity);
				this.receipts.set(identity, prior === undefined || prior?.taskId === attempt.taskId ? attempt : null);
			}
			this.indexed = snapshot.attempts;
		}
		if (!this.receipts.size) return false;
		const control = workerAgentMessageId(this.ports.sessionId(), fleetWorkerReplayKey(key));
		const attempt = this.receipts.has(key) ? this.receipts.get(key) : this.receipts.get(control);
		if (attempt === undefined) return false;
		const conflict = () => {
			this.hold(
				step.planId,
				step.nodeId,
				step.version,
				"The existing attempt has conflicting plan evidence. Check its task before revising this step.",
			);
			return true;
		};
		if (!attempt) return conflict();
		const { placement, executionKind, logicalLaneId, controlMessageId, provider, authorizationId } = attempt.dispatch;
		const plan = placement?.plan;
		if (
			placement &&
			(placement.idempotencyKey !== key ||
				plan?.planId !== step.planId ||
				plan.nodeId !== step.nodeId ||
				plan.version !== step.version)
		)
			return conflict();
		let target: Placement;
		let exit: string;
		if (executionKind === "managed-process") {
			const placed = logicalLaneId && placedJobOfLane(logicalLaneId, { authorizationId });
			if (
				!placed ||
				!placement ||
				placement.botId ||
				provider !== "link" ||
				attempt.dispatch.profileId !== "remote-job"
			)
				return conflict();
			target = { kind: "remote_machine", machineId: placed.machineId };
			exit = "bound_machine";
		} else {
			if (controlMessageId !== control) return conflict();
			const botId = placement?.botId;
			if (botId && botId !== pinnedBotOf(node)?.trim()) return conflict();
			target = botId ? { kind: "bot", botId } : { kind: "local_worker" };
			exit = botId ? "pin_bot_local" : "local_replay";
		}
		this.ports.runtime().releasePlanNode({ ...step, taskId: attempt.taskId, placement: target, exit });
		return true;
	}

	/** A full tree waits for a durable terminal or a settings change. Running and queued tasks share the bound. */
	ready(snapshot: TaskRuntimeProjection, planId: string, node: PlanNodeSpec): boolean {
		const key = planReleaseKey(planId, node.id, node.since);
		const prior = this.entries.get(key);
		if (prior?.phase.kind === "preparing") return false;
		const step = { planId, nodeId: node.id, version: node.since };
		if (this.recover(snapshot, step, key, node)) return false;
		if (prior?.phase.kind === "room" || prior?.phase.kind === "machine") return false;
		if (this.available === undefined) {
			this.available = this.ports.runtime().workTreeHeadroom();
			for (const entry of this.entries.values()) if (entry.phase.kind === "preparing") this.available--;
		}
		return this.available > 0;
	}

	start(node: PlanNodeSpec, dispatch: FleetDispatch): void {
		const step = dispatch.plan!;
		const key = dispatch.idempotencyKey;
		const fleet = this.ports.fleet();
		const query = {
			objectiveId: dispatch.demand.objectiveId,
			weight: weightOf(dispatch.demand, dispatch.writeScope),
		};
		const roomKey = `${query.objectiveId}|${query.weight}`;
		const entry: Release = this.entries.get(key) ?? {
			key,
			step,
			query,
			roomKey,
			phase: { kind: "ready" },
			refused: new Set(),
		};
		this.entries.set(key, entry);
		const candidates = fleet.placementCandidates();
		const local = candidates.length ? fleet.room(query) : undefined;
		const alias = pinnedBotOf(node);
		const namedBot =
			alias !== undefined && node.kind === "work" && !entry.botDeclined && !dispatch.turnOrigin?.thirdParty
				? this.ports.namedBot?.(alias)
				: undefined;
		const chosen = placementFor(node, {
			namedBot,
			localRunnable: local?.runnableNow ?? 0,
			candidates,
			refused: entry.refused,
			remoteBackend: fleet.hasRemoteBackend(),
			boundMachine: fleet.boundMachine(key),
		});
		if ("hold" in chosen) {
			this.release(entry);
			this.hold(step.planId, step.nodeId, step.version, chosen.hold);
			return;
		}
		const { placement, exit } = chosen;
		if (entry.prepared && !sameTarget(entry.prepared, placement)) this.release(entry);
		if (placement.kind !== "remote_machine") {
			let room = this.free.get(roomKey);
			if (room === undefined) {
				room = (local ?? fleet.room(query)).readyWindowFree;
				for (const held of this.entries.values())
					if (
						held.phase.kind === "preparing" &&
						held.roomKey === roomKey &&
						held.phase.placement.kind !== "remote_machine"
					)
						room--;
			}
			if (room <= 0) {
				entry.phase = { kind: "window" };
				return;
			}
			this.free.set(roomKey, room - 1);
		}
		if (this.available !== undefined) this.available--;
		entry.phase = { kind: "preparing", placement };
		const run = this.admit(entry, dispatch, placement, exit, node).finally(() => {
			this.starts.delete(run);
			if (this.signal.aborted) return;
			if (entry.phase.kind === "preparing") entry.phase = { kind: "ready" };
			this.wake();
		});
		this.starts.add(run);
	}

	private async admit(
		entry: Release,
		dispatch: FleetDispatch,
		placement: Placement,
		exit: string,
		node: PlanNodeSpec,
	): Promise<void> {
		const { step, key } = entry;
		const must = node.pin?.mode === "must";
		const { planId, nodeId, version } = step;
		const fleet = this.ports.fleet();
		const hold = (detail: string) => {
			this.release(entry);
			this.hold(planId, nodeId, version, detail);
		};
		const refused = (refusal: FleetRefusal) => {
			const { detail, reason } = refusal;
			if (detail === WORK_TREE_CAPACITY_EXHAUSTED) {
				this.release(entry);
				entry.phase = { kind: "tree" };
				return;
			}
			if (detail.startsWith(`${PLAN_VERIFIER_UNAVAILABLE}:`)) return hold(`the verifier cannot run: ${detail}`);
			if (detail.startsWith(WORKTREE_UNAVAILABLE)) return hold(worktreeUnavailableWords(detail));
			if (detail.startsWith(WORKER_START_ERROR))
				return hold(`this step could not be started: ${detail.slice(WORKER_START_ERROR.length)}`);
			if (placement.kind === "remote_machine") {
				if (must && reason === "preflight")
					return hold(`The required remote step could not be admitted. ${detail}`);
				if (must || refusal.retryAt !== undefined) entry.phase = { kind: "machine" };
				else {
					this.release(entry);
					entry.refused.add(placement.machineId);
					entry.phase = { kind: "ready" };
				}
			} else if (reason === "preflight" || reason === "authority_digest_mismatch") {
				if (placement.kind !== "bot" || must || reason === "authority_digest_mismatch")
					return hold(`this step could not be admitted: ${detail}`);
				this.release(entry);
				entry.botDeclined = true;
				entry.phase = { kind: "ready" };
			} else entry.phase = { kind: "room" };
			harnessLog.info("plan", "a plan release was refused", { planId, nodeId, reason, wait: entry.phase.kind });
		};
		let admitted = false;
		try {
			const prepared = await fleet.prepare(dispatch, placement, this.signal);
			if (prepared.kind === "prepared") entry.prepared = placement;
			if (
				this.signal.aborted ||
				this.entries.get(key) !== entry ||
				!waiting(this.ports.runtime().getSnapshot(), step)
			) {
				this.release(entry);
				return;
			}
			if (prepared.kind === "refused") return refused(prepared);
			const alias = pinnedBotOf(node);
			if (alias !== undefined && placement.kind === "remote_machine" && (exit === "pin_bot_remote" || must)) {
				const target = this.ports.namedBot?.(alias);
				if (target?.kind !== "remote" || target.machineId !== placement.machineId)
					return hold(
						"The linked bot changed while its job was being prepared. Check its link before revising the step.",
					);
			}
			const decision = fleet.admit(dispatch, placement);
			if (decision.kind === "refused") return refused(decision);
			admitted = true;
			entry.prepared = undefined;
			this.ports.runtime().releasePlanNode({ ...step, taskId: decision.taskId, placement, exit });
			this.entries.delete(key);
			harnessLog.info("plan", "a plan step is released", {
				planId,
				nodeId,
				taskId: decision.taskId,
				admitted: decision.kind,
				exit,
			});
		} catch (error) {
			this.release(entry);
			if (this.signal.aborted || this.entries.get(key) !== entry) return;
			// The attempt can commit before its plan binding. Reconcile that receipt before taking more room.
			if (admitted) entry.phase = { kind: "ready" };
			else if (error instanceof WorkTreeCapacityError) entry.phase = { kind: "tree" };
			else return hold(`The step could not be prepared. ${causeHeadline(error)}`);
			harnessLog.warn("plan", "a plan step release waits", { planId, nodeId, error: causeHeadline(error) });
		}
	}

	/** Only wake offers whose resource changed. Other holds and in-flight preparations keep their state. */
	subscribe(): void {
		const wanted = new Map<string, RoomQuery>();
		let candidates = false;
		for (const { phase, roomKey, query } of this.entries.values()) {
			if (phase.kind === "room" || phase.kind === "window") wanted.set(roomKey, query);
			if (phase.kind === "machine" || phase.kind === "window") candidates = true;
		}
		if (!candidates && this.unsubscribeCandidates) {
			this.unsubscribeCandidates();
			this.unsubscribeCandidates = undefined;
		}
		if (candidates)
			this.unsubscribeCandidates ??= this.ports.fleet().subscribeCandidates(() => {
				for (const entry of this.entries.values())
					if (entry.phase.kind === "machine") entry.phase = { kind: "ready" };
				this.wake();
			});
		for (const [key, unsubscribe] of this.subscriptions) {
			if (wanted.has(key)) continue;
			unsubscribe();
			this.subscriptions.delete(key);
		}
		for (const [key, query] of wanted) {
			if (this.subscriptions.has(key)) continue;
			this.subscriptions.set(
				key,
				this.ports.fleet().subscribeRoom(query, () => {
					for (const entry of this.entries.values())
						if (entry.roomKey === key && entry.phase.kind === "room") entry.phase = { kind: "ready" };
					this.wake();
				}),
			);
		}
	}
}
