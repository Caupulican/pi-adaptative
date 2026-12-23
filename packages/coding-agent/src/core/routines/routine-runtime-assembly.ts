/** Assembly and joined shutdown owner for a session's routine runtime: the scheduler that dispatches saved routines, the session that saves them from the routine tool and the host, automatic intake of the owner's words, and the watch monitor, each wired to the session's ports. A routine's result is delivered to its parent through the same parent-input port as every other note, and its workers start through the worker runtime. The coordinator supplies the runtime and the operator sends through its host port and keeps the routine state and the start of the runtime to itself. */

import { randomUUID } from "node:crypto";
import type { Api, Model } from "@caupulican/pi-ai";
import { type HarnessNotice, wordedNotice } from "../../kernel/harness-notice-contracts.ts";
import { realPathIdentity } from "../../kernel/path-scope.ts";
import { latestBranchOrigin, turnAuthorityOf } from "../../kernel/turn-origin.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import { sha256Hex, sha256Json } from "../../kernel/utils/sha256.ts";
import { thirdPartyProtectedWritePaths } from "../autonomy/lane-private-paths.ts";
import { namedBotSessionRefusal, namedBotWindowRefusal } from "../bots/bot-execution-policy.ts";
import { captureTeamScheduleTarget } from "../bots/bot-group-room.ts";
import { botInboxStopWaiting } from "../bots/bot-inbox.ts";
import type {
	BotOperatorMessageDispatchResult,
	BotOperatorMessageOptions,
} from "../bots/bot-operator-message-options.ts";
import { BotUnreachableError } from "../bots/bot-unreachable.ts";
import { sessionSemanticUsageOf } from "../cost/semantic-usage-delivery.ts";
import type {
	PersistentBotTeamStore,
	TeamOperatorMessageDispatchResult,
} from "../delegation/persistent-bot-team-store.ts";
import type { WorkerDelegationController } from "../delegation/worker-delegation-controller.ts";
import type { WorkerLifecycle } from "../delegation/worker-lifecycle.ts";
import { captureWorkerReceiptOrigin } from "../delegation/worker-receipt-origin.ts";
import { requirementKey } from "../goals/goal-acceptance.ts";
import { GoalOutsideWait } from "../goals/goal-outside-wait.ts";
import type { GoalWatchFacts } from "../goals/goal-runtime-snapshot.ts";
import { boundRequirement } from "../goals/requirement-dependencies.ts";
import { currentGoalRequirements } from "../goals/requirement-proof.ts";
import { admitRequirementWatchBinding } from "../goals/requirement-watch-binding.ts";
import type { BackgroundLaneControllerDeps } from "../orchestration/background-lane-deps.ts";
import { envelopeCeilingUsd } from "../orchestration/risk-budget.ts";
import type { ParentInputDelivery } from "../orchestration/session-contracts.ts";
import { findSteeredDelivery } from "../orchestration/session-contracts.ts";
import type { WorkerReceiptOrigin } from "../orchestration/worker-receipt-origin.ts";
import { rollingDayWindow } from "../proactivity/proactivity-controller.ts";
import { sessionLedgerPath } from "../storage/session-ledger.ts";
import { persistedSessionFile } from "../storage/session-snapshot.ts";
import type { TimerPort } from "../util/timer-port.ts";
import { type GithubWatchLink, GithubWatchPoller } from "../watches/github-watch-poller.ts";
import {
	SessionWatchLedger,
	type SessionWatchRequirement,
	type SessionWatchServed,
} from "../watches/session-watch-ledger.ts";
import { SessionWatchService } from "../watches/session-watch-service.ts";
import type { AutoArmContext, SessionAutoWatchPort, WatchAutoArmPort } from "../watches/watch-auto-arm.ts";
import type { SessionWatchPort } from "../watches/watch-tool.ts";
import { botScheduleAccepted, NamedBotScheduleClock } from "./named-bot-schedule.ts";
import { readRoutineAwayHost } from "./routine-away-host-facts.ts";
import { describeRoutineAway, routineAwayReadiness } from "./routine-away-readiness.ts";
import { scheduledBotId, scheduledTeamId } from "./routine-bot-recipient.ts";
import {
	ROUTINE_FAILURE_PAUSE_THRESHOLD,
	type RoutineDefinitionView,
	type RoutineDelivery,
	RoutineIntakeRefusal,
	type RoutineOccurrence,
	routineEnded,
} from "./routine-contract.ts";
import { routineCiWorkflowPaths, routineEventAnchor } from "./routine-event-projection.ts";
import { type RoutineScope, servesRoutineProject } from "./routine-holder.ts";
import { RoutineIntake } from "./routine-intake.ts";
import { routineOriginReach } from "./routine-origin-reach.ts";
import {
	deliverWhileOwed,
	deliverWhilePending,
	isCarriedRoutineCompletion,
	obsoleteSessionPrompt,
	ROUTINE_COMPLETION_TYPE,
	ROUTINE_RESULT_WAKES_HOLD,
	ROUTINE_SESSION_PROMPT_TYPE,
	type RoutineDeliveryReceipt,
	routineBotMessageOrigin,
	routineParentInput,
	routineResultInputIds,
	routineResultIsQuiet,
	routineTurnOrigin,
} from "./routine-parent-input.ts";
import { routineReceiptOrigin } from "./routine-save-origin.ts";
import { type RoutineHostEventPort, RoutineSchedulerController } from "./routine-scheduler-controller.ts";
import { RoutineSessionController } from "./routine-session-controller.ts";
import type { RoutineMessageResult } from "./routine-store-port.ts";
import { TASK_WATCH_TOOL_NAME } from "./routine-tool-names.ts";
import { routineWakeAddress } from "./routine-wake-address.ts";
import { agentArmedWatchCount, heldWatchCount, workerArmedWatchCount } from "./routine-watch-arming.ts";
import {
	finishRoutineShutdown,
	RoutineWatchMonitor,
	routineStoreWatches,
	type WatchFailing,
	type WatchObservationStore,
} from "./routine-watch-monitor.ts";
import {
	isOneShotWatch,
	routineWakeText,
	routineWatchCondition,
	routineWatchPlan,
	watchFailingWakeText,
} from "./routine-watch-wake.ts";
import { RoutineWorkerExecutor, routineWorkerRequest } from "./routine-worker-executor.ts";
import {
	WORKER_WAKE_PLAN_CHARS,
	WORKER_WAKE_RETRY_MS,
	type WorkerWakeHost,
	wakeWorkerRuntime,
	workerUnreachableLine,
	workerUntakenNoteLine,
} from "./routine-worker-wake.ts";
import type { TaskWatchPort } from "./task-watch-tool.ts";
import { WatchAdmission } from "./watch-admission.ts";
import type { WatchCheckAdmitter } from "./watch-check-admission.ts";
import type { WatchCondition } from "./watch-contract.ts";
import { WatchSampler } from "./watch-evaluators.ts";
import { workerRuntimeCarriesThirdPartyWords, workerRuntimeLive } from "./worker-watch-liveness.ts";
import type { WorkerWatchAuthority } from "./worker-watch-scope.ts";

/** The routine runtime one session holds: built once, started with the session's inputs, closed when the session disposes. */
export interface RoutineRuntime {
	readonly scheduler: RoutineSchedulerController;
	shouldSkipPrompt(entryId: string): boolean;
	withPromptBinding<T>(action: () => T): T;
	readonly session: RoutineSessionController;
	/** Absent in a bot's own session: it holds only the watches it arms, so no owner words become routines there. */
	readonly intake?: RoutineIntake;
	readonly watches: RoutineWatchMonitor;
	/** The session's own watches (`core/watches/`), and the monitor that samples them with the same samplers. */
	readonly sessionWatches: SessionWatchService;
	readonly sessionWatchMonitor: RoutineWatchMonitor;
	/** Reads the session's watches on typed GitHub sources through the host's {@link GithubWatchLink}. */
	readonly githubWatchPoller: GithubWatchPoller;
	/** The session's own watches as its `watch` tool (and a bot's own `task_watch`) reach them. */
	readonly watchPort: SessionWatchPort;
	/** The session's watches as the host arms them after its own calls: an `auto` armer that tells the owner each result. */
	readonly autoWatches: SessionAutoWatchPort;
	/** The session's watches as its goal's continuation reads them, with System One's saved judgments of outside waits. */
	readonly goalWatches: GoalWatchFacts;
	/** Schedules an off-turn outside-wait judgment when an active goal reaches stall state. */
	noteGoalChanged?(goal: { readonly status: string; readonly stallTurns: number }): void;
	stop(): Promise<void>;
}

/** What the assembly reads from and asks of the coordinator: the worker runtime, the lifecycle and the operator sends. */
export interface RoutineAssemblyHost {
	workerController(): Pick<
		WorkerDelegationController,
		"startSavedIntent" | "captureSavedIntent" | "getAgentControl" | "attemptIsMetered"
	>;
	workerLifecycle(): WorkerLifecycle;
	parentWriteHolds(): ReadonlySet<string>;
	landRecordedParentWrites(lifecycle: WorkerLifecycle): void;
	hostEventFeed(): RoutineHostEventPort;
	/** What the host offers the session's typed GitHub watches: its reader and its CI source (`github-watch-poller.ts`). */
	githubWatches(): GithubWatchLink;
	/** Tells the owner once per key on the phone (`OwnerPush.tell`). */
	tellOwner(key: string, text: string): void;
	subscribeStateChanges(listener: () => void): () => void;
	subscribeOrchestrationStore(listener: () => void): () => void;
	sendOperatorMessageToBot(
		agentId: string,
		message: string,
		options: BotOperatorMessageOptions,
		beforeAccept?: () => void,
	): Promise<BotOperatorMessageDispatchResult>;
	sendOperatorMessageToTeam(
		teamId: string,
		message: string,
		routine: TurnOriginRecord,
		idempotencyKey?: string,
		expectedIncarnation?: string,
		beforePublish?: () => void,
	): Promise<TeamOperatorMessageDispatchResult>;
	resolveLaneModel(configuredPattern: string | undefined): Model<Api> | undefined;
	warn(message: string): void;
}

/** Builds the routine runtime of a session from its deps and host ports; the coordinator decides when it is built and started. */
export class RoutineRuntimeAssembly {
	private readonly deps: BackgroundLaneControllerDeps;
	private readonly host: RoutineAssemblyHost;

	constructor(deps: BackgroundLaneControllerDeps, host: RoutineAssemblyHost) {
		this.deps = deps;
		this.host = host;
	}

	/** Shares the daemon probe across the requested schedules. */
	awayReader(store: PersistentBotTeamStore): (routine: RoutineDefinitionView) => string {
		const facts = readRoutineAwayHost(this.deps, store, this.deps.botAgentId);
		return (routine) =>
			describeRoutineAway(
				routineAwayReadiness(
					routine,
					routine.target.kind === "bot"
						? { ...facts, bot: store.getBot(routine.target.agentId) }
						: routine.target.kind === "team"
							? { ...facts, team: store.getTeam(routine.target.teamId), teamRead: true, cwd: this.deps.getCwd() }
							: facts,
				),
			);
	}

	/** Sends a bot or group routine's prompt. A bot that is retired or missing takes no prompt (`bot-unreachable.ts`): the run failed, and the owner is told once, until a run reaches the bot again. A group run failed when no member took the prompt. Any other error leaves the run uncertain. */
	private async dispatchRoutineMessage(
		occurrence: RoutineOccurrence,
		store: PersistentBotTeamStore,
	): Promise<RoutineMessageResult> {
		const { target, routineId } = occurrence;
		const prompt = occurrence.definition.prompt;
		// A bot that answers in a session of its own takes the prompt there as its turn, under the routine's origin.
		const origin = routineBotMessageOrigin(occurrence, prompt);
		const guard = () => {
			if (this.isDisposed() || !servesRoutineProject(occurrence.definition, this.servesProject))
				throw new Error("The schedule's saved project is no longer served by this session.");
			store.assertRoutineMessageDispatch(occurrence, this.routineNow());
		};
		if (target.kind === "bot") {
			if (!servesRoutineProject(occurrence.definition, this.servesProject))
				return {
					outcome: "cancelled",
					summary: "The bot schedule's saved project is no longer served by this session.",
					facts: { reasonCode: "bot_project_changed", step: "dispatch" },
				};
			if (occurrence.trigger.kind === "schedule") {
				store.reload(true);
				const refusal = namedBotWindowRefusal(occurrence.definition, store.getBot(target.agentId));
				if (refusal)
					return {
						outcome: "failed",
						summary: refusal,
						facts: { reasonCode: "bot_window_ineligible", step: "dispatch" },
					};
			}
			const notice = (state: HarnessNotice | "clear") =>
				this.deps.observeHarnessNotice?.("routine-bot-unreachable", () => ({ scope: routineId, state }));
			const beforeAccept = occurrence.definition.botProjectCwd ? guard : undefined;
			try {
				beforeAccept?.();
				const result = await this.host.sendOperatorMessageToBot(
					target.agentId,
					prompt,
					{ fromRoutine: origin, idempotencyKey: origin.ref },
					beforeAccept,
				);
				notice("clear");
				return botScheduleAccepted(target.agentId, result.mode);
			} catch (error) {
				if (!(error instanceof BotUnreachableError)) throw error;
				const { agentId, state } = error;
				notice(
					wordedNotice(`${routineId}:${agentId}:${state}`, (words) =>
						words.notices.routineStates.botUnreachable(
							routineId,
							agentId,
							state,
							ROUTINE_FAILURE_PAUSE_THRESHOLD,
						),
					),
				);
				return {
					outcome: "failed",
					summary: error.message,
					facts: { reasonCode: `bot_${state}`, step: "dispatch" },
				};
			}
		}
		if (target.kind === "team") {
			guard();
			const { deliveries } = await this.host.sendOperatorMessageToTeam(
				target.teamId,
				prompt,
				origin,
				origin.ref,
				target.teamIncarnationId,
				guard,
			);
			const failed = deliveries.filter((delivery) => delivery.outcome === "failed");
			const why = failed.map((delivery) => `${delivery.agentId}: ${delivery.detail ?? "not delivered"}`).join("; ");
			const status = deliveries
				.map(
					(delivery) =>
						`${delivery.agentId}: ${delivery.outcome}${delivery.detail ? ` (${delivery.detail})` : ""}`,
				)
				.join("; ");
			if (failed.length === deliveries.length)
				return {
					outcome: "failed",
					summary: `No member of group ${target.teamId} took the prompt (${why}).`,
					facts: { reasonCode: "team_undelivered", step: "dispatch" },
				};
			const accepted = deliveries.length - failed.length;
			if (failed.length > 0)
				return {
					outcome: "failed",
					summary: `Partial team delivery (${accepted} of ${deliveries.length} accepted): ${status}. The members' answers are not part of this run.`,
					facts: { reasonCode: "team_partial_delivery", step: "dispatch" },
				};
			return {
				outcome: "succeeded",
				summary: `Prompt accepted for ${accepted} of ${deliveries.length} team deliveries; the members' answers are not part of this run.`,
				facts: { reasonCode: "delivered" },
			};
		}
		throw new Error("Session routines require the native worker executor.");
	}

	/** A guard captured now that throws `message` once the session's branch moved, the session was replaced or disposed, or `stillValid` no longer holds: what a routine origin or an intake decision is checked against before it is saved. */
	private sessionBranchGuard(message: string, stillValid: () => boolean = () => true): () => void {
		const manager = this.deps.getSessionManager();
		const assertBranch = manager.captureBranchContext();
		return () => {
			assertBranch();
			if (this.deps.isDisposed() || this.deps.getSessionManager() !== manager || !stillValid())
				throw new Error(message);
		};
	}

	/** The parent input still carrying an earlier result of this routine, quiet or held, to the owner's next turn. */
	private findCarriedRoutineResult(routineId: string, cause: "quiet" | "held"): { entryId: string } | undefined {
		const manager = this.deps.getSessionManager();
		const carried = manager
			.getPendingParentInputs("next-owner-turn")
			.find((input) => isCarriedRoutineCompletion(manager.getEntry(input.entryId), routineId, cause));
		return carried ? { entryId: carried.entryId } : undefined;
	}

	/** The watch a worker runtime arms through: this session's watch service, which holds the worker's bounds and wakes it. */
	taskWatches(runtime: () => RoutineRuntime | undefined): TaskWatchPort {
		return {
			available: () => runtime() !== undefined,
			arm: async (worker, watch, signal) => {
				const routines = runtime();
				if (!routines) throw new Error("Watches are unavailable in this session.");
				return routines.sessionWatches.arm(
					{
						...watch,
						armedBy: { kind: "worker", runtimeId: worker.runtimeId, scope: worker.scope },
						parentToolName: TASK_WATCH_TOOL_NAME,
					},
					signal,
				);
			},
			cancel: async (worker, watchId, signal) => {
				const routines = runtime();
				if (!routines) throw new Error("Watches are unavailable in this session.");
				// The ledger holds the worker's watches; a routine watch of that id is one an earlier build armed for it.
				if (routines.sessionWatches.holds(watchId))
					routines.sessionWatches.cancel(watchId, { kind: "worker", runtimeId: worker.runtimeId }, signal);
				else await routines.session.cancelForWorker(worker, watchId, signal);
			},
			autoArm: (worker) => {
				const routines = runtime();
				return (
					routines &&
					this.autoWatchPort(
						routines.sessionWatches,
						this.deps.getTimers().port("routines"),
						routines.autoWatches.closing,
						() => ({
							armer: { kind: "worker", runtimeId: worker.runtimeId, scope: worker.scope },
						}),
					)
				);
			},
			// Called only until the worker's attempt run ends (`followOwnCalls`' settle), so the note goes to that attempt's loop
			// rather than to an idle runtime, where it would start a new task; a runtime that does not take it now still hears
			// each armed watch's result when it fires, and what the note asked for action goes to the session instead.
			noteWorker: (worker, text, key) => {
				const wake = wakeWorkerRuntime(this.workerWakeHost(), worker.runtimeId, text, key);
				return wake.kind === "sent" ? wake.messageId : undefined;
			},
			// Delivered by the session's watches as their wakes are, under the same guard of an owner's stop of the bot.
			noteSessionForWorker: (worker, text, key, callStartedAt) =>
				runtime()?.sessionWatches.noteSession(
					key,
					`${workerUntakenNoteLine(worker.runtimeId)}\n${text}`,
					callStartedAt,
				),
		};
	}

	/** The open requirement of the session's goal a watch is armed for; any other id is the caller's mistake. */
	private goalRequirement(requirementId: string): SessionWatchRequirement {
		const goal = this.deps.getGoalStateSnapshot();
		const requirement = goal && currentGoalRequirements(goal).find((entry) => entry.id === requirementId);
		if (!goal || requirement?.status !== "open")
			throw new Error(`forRequirement ${requirementId} names no open requirement of the session's goal`);
		return { goalId: goal.goalId, requirementId, definitionKey: requirementKey(requirement) };
	}

	/** The port the host arms waits through after a caller's own calls (`watch-auto-arm.ts`): this session's watches, read through the host's GitHub link, each telling the owner its result on the phone besides waking its armer. */
	private autoWatchPort(
		sessionWatches: SessionWatchService,
		timers: TimerPort,
		closing: AbortSignal,
		armingContext: () => AutoArmContext,
	): WatchAutoArmPort {
		return {
			ciTriggers: (dir?: string) => this.host.githubWatches().ciTriggersFor(dir),
			github: () => this.host.githubWatches().current,
			armingContext,
			armedOn: (source, armer) => sessionWatches.armedOn(source, armer),
			arm: (watch, { armer, served }) =>
				sessionWatches.arm({
					...watch,
					armedBy: armer,
					tellOwner: true,
					...(served === undefined ? {} : { served }),
				}),
			stopEnded: (callStartedAt) => sessionWatches.stopEnded(callStartedAt),
			timers,
			closing,
		};
	}

	private readonly warn = (message: string) => this.host.warn(message);
	private readonly isDisposed = () => this.deps.isDisposed();
	private readonly servesProject = (cwd: string) => realPathIdentity(cwd) === realPathIdentity(this.deps.getCwd());
	private readonly routineNow = () => this.deps.getTimers().port("routines").now();
	private readonly captureOrigin = () => captureWorkerReceiptOrigin(this.deps.getSessionManager());
	private readonly workerRuntimeLive = (runtimeId: string) =>
		workerRuntimeLive(this.host.workerLifecycle().getTaskRuntimeSnapshot(), runtimeId);

	/** What waking a worker runtime reads and asks of the worker runtime: its durable task state and the session root's follow-up. */
	private workerWakeHost(): WorkerWakeHost {
		return {
			snapshot: () => this.host.workerLifecycle().getTaskRuntimeSnapshot(),
			followUp: (runtimeId, text, idempotencyKey, origin) =>
				this.host
					.workerController()
					.getAgentControl()
					.followUpSessionRootWorkerAgent(runtimeId, text, {
						idempotencyKey,
						agentWords: origin ? { turnOrigin: origin } : {},
					}),
		};
	}

	/** One wake of the session itself, as a routine-completion parent input in steer mode (a running turn reads it at its next model step, an idle session starts a turn): what a failing watch tells its armer, what a worker's watch delivers when its worker cannot take the wake (the event is not lost), and what the host left unwatched for a worker whose attempt had ended. */
	private sessionWake(deliveryId: string, content: string, details: unknown): ParentInputDelivery {
		return {
			deliveryId,
			payloadDigest: sha256Hex(content),
			message: { customType: ROUTINE_COMPLETION_TYPE, display: true, content, details },
			origin: this.captureOrigin(),
			mode: "steer",
		};
	}

	/** Delivers a watch event to the worker runtime that armed it. A runtime that is gone settles without a wake. One that does not take it now is retried for {@link WORKER_WAKE_RETRY_MS}, then the session is woken with the event instead, so a stuck worker never holds the deliveries behind it and the event is never lost. */
	private async deliverToWorker(
		runtimeId: string,
		delivery: RoutineDelivery,
		send: (input: ParentInputDelivery) => Promise<RoutineDeliveryReceipt>,
	): Promise<RoutineDeliveryReceipt> {
		const input = routineParentInput(delivery);
		const wake = wakeWorkerRuntime(
			this.workerWakeHost(),
			runtimeId,
			routineWakeText(delivery, false, WORKER_WAKE_PLAN_CHARS),
			input.deliveryId,
			routineTurnOrigin(delivery.occurrence),
		);
		if (wake.kind === "sent") return { entryId: `worker-message:${wake.messageId}` };
		if (wake.kind === "void") return { entryId: `worker-unwoken:${input.deliveryId}` };
		if (this.routineNow() - delivery.occurrence.createdAt < WORKER_WAKE_RETRY_MS)
			throw new Error(`Worker ${runtimeId} could not take the watch wake now (${wake.reason}); it is tried again.`);
		return send(
			this.sessionWake(
				routineResultInputIds(delivery)[1],
				`${workerUnreachableLine(runtimeId, wake.reason)}\n${input.message.content}`,
				input.message.details,
			),
		);
	}

	/** Tells the armer of a watch that its checks keep failing, or that its firing keeps finding the journal full, as one more wake (a session's parent input, a worker's message). The delivery is keyed by the watch's incarnation, its firing count and the words, so a restart that finds the same failure tells the armer nothing twice. It is not a routine result, so the day's wake bound does not hold it. */
	private readonly failingInputs = new WeakMap<
		WatchFailing,
		{
			origin: WorkerReceiptOrigin;
			deliveryId: string;
			text: string;
			workerText: string;
			worker?: string;
			details: { routineId: string; routineRevision: number; failing: true; held?: true };
			fallback?: string;
		}
	>();

	private async reportWatchFailing(
		store: PersistentBotTeamStore,
		failing: WatchFailing,
		signal: AbortSignal,
	): Promise<void> {
		const routine = store.getRoutine(failing.routineId);
		const address = routine && routineWakeAddress(routine);
		if (
			!routine?.enabled ||
			!address ||
			routine.incarnationId !== failing.incarnationId ||
			routineEnded(routine, this.routineNow()) !== undefined
		)
			return;
		let input = this.failingInputs.get(failing);
		if (!input) {
			const plan = routineWatchPlan(routine);
			const condition = routineWatchCondition(routine.schedule);
			const expiresAt = routine.schedule.kind === "once" ? undefined : routine.schedule.expiresAt;
			const text = watchFailingWakeText(plan, routine.incarnationId, condition, expiresAt, failing);
			const fires = routine.cursor.kind === "watch" ? routine.cursor.fires : 0;
			input = {
				origin: routineReceiptOrigin(routine) ?? this.captureOrigin(),
				deliveryId: `watch-failing:${sha256Json([routine.incarnationId, fires, text])}`,
				text,
				workerText: watchFailingWakeText(
					plan,
					routine.incarnationId,
					condition,
					expiresAt,
					failing,
					WORKER_WAKE_PLAN_CHARS,
				),
				...(address.kind === "worker" ? { worker: address.runtimeId } : {}),
				details: {
					routineId: routine.routineId,
					routineRevision: routine.revision,
					failing: true,
					...(failing.cause === "journal-full" ? { held: true as const } : {}),
				},
			};
			this.failingInputs.set(failing, input);
		}
		const reach = routineOriginReach(this.deps.getSessionManager(), input.origin);
		if (reach === "session-file-gone" || reach === "origin-entry-absent") return;
		if (reach !== "usable") throw new Error("Watch failure notice waits for its original session branch.");
		signal.throwIfAborted();
		if (input.worker && input.fallback === undefined) {
			const wake = wakeWorkerRuntime(this.workerWakeHost(), input.worker, input.workerText, input.deliveryId);
			if (wake.kind !== "refused") return;
			input.fallback = `${workerUnreachableLine(input.worker, wake.reason)}\n${input.text}`;
		}
		const current = input;
		await this.deps.deliverParentInput(
			{
				...this.sessionWake(current.deliveryId, current.fallback ?? current.text, current.details),
				origin: current.origin,
			},
			{
				signal,
				beforeOwnership: () => {
					const latest = store.getRoutine(failing.routineId);
					if (
						!latest?.enabled ||
						latest.incarnationId !== failing.incarnationId ||
						routineEnded(latest, this.routineNow()) !== undefined ||
						routineOriginReach(this.deps.getSessionManager(), current.origin) !== "usable"
					)
						throw new Error("Watch failure notice is no longer on its original session branch.");
				},
			},
		);
	}

	/** The transcript entry an arming happens at, which its watch's wakes are charged to; undefined with none. */
	private armingEntry(): SessionWatchServed | undefined {
		const current = this.deps.getSessionManager();
		const leafId = current.getLeafId();
		return leafId === null ? undefined : { sessionId: current.getSessionId(), leafId };
	}

	/** The session's own watches over its ledger beside the session's transcript (in memory while it has none). Routine watches an earlier build armed without the owner's words hold slots of the same bound; a bot's own session counts every routine watch it holds, since all of them are its own waits. */
	private sessionWatches(
		store: PersistentBotTeamStore,
		scope: RoutineScope,
		checks: WatchCheckAdmitter,
	): SessionWatchService {
		const sessionId = this.deps.getSessionId();
		const manager = this.deps.getSessionManager();
		const timers = this.deps.getTimers().port("routines");
		const bot = this.deps.botAgentId;
		const stopWaiting = () => bot !== undefined && botInboxStopWaiting(this.deps.getAgentDir(), bot);
		const ledger = new SessionWatchLedger({
			sessionId,
			path: () => {
				const file = persistedSessionFile(manager);
				return file === undefined ? undefined : sessionLedgerPath(file, "watches");
			},
			now: () => timers.now(),
			warn: this.warn,
		});
		return new SessionWatchService({
			ledger,
			sessionId,
			timers,
			checks,
			requirementIsCurrent: (binding) => boundRequirement(this.deps.getGoalStateSnapshot(), binding) !== undefined,
			admitRequirementBinding: (binding, condition, signal, watchMeta) =>
				admitRequirementWatchBinding({
					binding,
					condition,
					goal: () => this.deps.getGoalStateSnapshot(),
					engine: this.deps.systemOne.semanticDecisionEngine(),
					signal,
					watchMeta,
					inspectGithubRun: (repo, runId, inspectSignal) =>
						this.host.githubWatches().current?.inspectRun?.(repo, runId, inspectSignal) ??
						Promise.resolve(undefined),
				}),
			legacyAgentWatches: () =>
				(scope === "own-watches" ? heldWatchCount : agentArmedWatchCount)(
					store.listRoutines(),
					sessionId,
					timers.now(),
				),
			legacyWorkerWatches: (runtimeId) =>
				workerArmedWatchCount(store.listRoutines(), sessionId, runtimeId, timers.now()),
			workerRuntimeLive: this.workerRuntimeLive,
			subscribeWorkers: (listener) => this.host.subscribeOrchestrationStore(listener),
			deliverToSession: async (deliveryId, content, details, owed) => {
				// Appended only while the wake is still owed and no owner's stop of the bot waits, as a routine result is.
				const receipt = await deliverWhileOwed(
					this.sessionWake(deliveryId, content, details),
					(next, options) => this.deps.deliverParentInput(next, options),
					owed,
					stopWaiting,
				);
				return receipt === "settled" ? "settled" : "delivered";
			},
			wakeWorker: (runtimeId, text, key, origin) =>
				wakeWorkerRuntime(this.workerWakeHost(), runtimeId, text, key, origin),
			armingEntry: () => this.armingEntry(),
			warnOwner: this.warn,
			tellOwner: (key, text) => this.host.tellOwner(key, text),
			stopWaiting,
			isDisposed: this.isDisposed,
			warn: this.warn,
		});
	}

	/** Builds the routine runtime of this session's store: the scheduler, the routine tool's session, intake and the watch monitor, over the routines `scope` holds (`routine-holder.ts`). A bot's own session ("own-watches") dispatches no run and has no intake: its scheduler only delivers the firings of its watches and retires the ended ones. */
	assemble(store: PersistentBotTeamStore, scope: RoutineScope): RoutineRuntime {
		const [parentSessionId, bot] = [this.deps.getSessionId(), this.deps.botAgentId];
		const canUseOrigin = (origin: WorkerReceiptOrigin): boolean =>
			routineOriginReach(this.deps.getSessionManager(), origin) === "usable";
		const worker = new RoutineWorkerExecutor({
			getSnapshot: () => {
				this.host.workerController();
				return this.host.workerLifecycle().getTaskRuntimeSnapshot();
			},
			start: (input, signal) => this.host.workerController().startSavedIntent(input, signal),
			isMeteredAttempt: (attempt) => this.host.workerController().attemptIsMetered(attempt),
		});
		const notificationAttempts = (occurrence: RoutineOccurrence) => {
			const intent = occurrence.definition.executionSnapshot?.savedIntent;
			return occurrence.dispatchKey && intent
				? worker.notificationAttemptIds(routineWorkerRequest(occurrence, intent, occurrence.dispatchKey))
				: undefined;
		};
		const { servesProject } = this;
		const sessionClock = () => ({ now: this.routineNow, openedAt: scheduler.getSessionOpenedAt() });
		const scheduler: RoutineSchedulerController = new RoutineSchedulerController({
			...(scope === "session" && !this.deps.hostedChannels
				? {
						servesProject,
						namedBotClock: new NamedBotScheduleClock({
							agentDir: this.deps.getAgentDir(),
							store,
							now: this.routineNow,
							serves: servesProject,
						}),
						projectBotFallback: (routine: RoutineDefinitionView) =>
							routine.target.kind === "bot" && !!namedBotSessionRefusal(store.getBot(routine.target.agentId)),
					}
				: {}),
			store,
			worker,
			parentSessionId,
			scope,
			owner: randomUUID(),
			timers: this.deps.getTimers().port("routines"),
			isDisposed: this.isDisposed,
			canDispatch: () => scope === "session" && this.deps.isDelegateToolActive(),
			getReceiptOrigin: this.captureOrigin,
			canUseOrigin,
			captureOriginGuard: (origin) =>
				this.sessionBranchGuard("Routine origin is not on the current durable parent branch.", () =>
					canUseOrigin(origin),
				),
			subscribeContext: (listener) => this.deps.subscribeForegroundActivity(listener),
			subscribeExecution: (listener) => this.host.subscribeOrchestrationStore(listener),
			hostEvents: this.host.hostEventFeed(),
			subscribeCapacity: (listener) => this.host.subscribeStateChanges(listener),
			workerRuntimeLive: this.workerRuntimeLive,
			delivery: {
				deliver: async (delivery) => {
					const { occurrence } = delivery;
					const address = routineWakeAddress(occurrence.definition);
					// Each input is appended only while the result is still pending and no owner's stop of the bot waits.
					const send = (input: ParentInputDelivery) =>
						deliverWhilePending(
							store,
							delivery,
							input,
							(next, options) => this.deps.deliverParentInput(next, options),
							() => bot !== undefined && botInboxStopWaiting(this.deps.getAgentDir(), bot),
							sessionClock(),
						);
					if (address?.kind === "worker") return this.deliverToWorker(address.runtimeId, delivery, send);
					// An away run's parent claims must land before its result. Local runs already wrote their claims.
					const attemptIds = occurrence.executor === "away" ? notificationAttempts(occurrence) : undefined;
					if (attemptIds) {
						this.host.landRecordedParentWrites(this.host.workerLifecycle());
						for (const attemptId of attemptIds)
							if (this.host.parentWriteHolds().has(attemptId))
								throw new Error("Routine result is waiting for the claims its run recorded away to land.");
					}
					const input = routineParentInput(delivery);
					// The report limit is for unsolicited worker results. Owner-scheduled turns keep their own cadence.
					if (
						input.message.customType === ROUTINE_SESSION_PROMPT_TYPE ||
						input.mode === "next-owner-turn" ||
						isOneShotWatch(occurrence.definition.schedule)
					)
						return send(input);
					const manager = this.deps.getSessionManager();
					// A replay repeats the saved mode, so a saved or steered delivery is never measured again.
					const saved = manager.getParentInput(input.deliveryId);
					let held = saved !== undefined && saved.metadata.mode === "next-owner-turn";
					if (!saved && !findSteeredDelivery(manager, input.deliveryId)) {
						const day = await this.deps.aggregateUsageWindow(rollingDayWindow(Date.now()));
						const bound = this.deps.getSettingsManager().getRoutinesSettings().maxResultWakesPerDay;
						held = day.routineResultTurnWakes >= bound;
						if (held) {
							this.deps.observeHarnessNotice?.("routine-result-wakes", () =>
								wordedNotice(ROUTINE_RESULT_WAKES_HOLD, (words) => words.notices.routineResultWakesHeld(bound)),
							);
							// One held result of a routine is carried at a time; later ones are recorded against it.
							const carried = this.findCarriedRoutineResult(delivery.occurrence.routineId, "held");
							if (carried) return carried;
						} else this.deps.observeHarnessNotice?.("routine-result-wakes", () => "clear");
					}
					return send(held ? routineParentInput(delivery, true) : input);
				},
				findCarriedQuietResult: ({ occurrence, result }) =>
					routineResultIsQuiet(result) ? this.findCarriedRoutineResult(occurrence.routineId, "quiet") : undefined,
				acknowledgeWorkerNotification: (occurrence) => {
					const attemptIds = occurrence.target.kind === "session" ? notificationAttempts(occurrence) : undefined;
					if (!attemptIds) return;
					const lifecycle = this.host.workerLifecycle();
					const ids: string[] = [];
					for (const attemptId of attemptIds) {
						const notification = lifecycle.getAttemptTerminalNotification(attemptId);
						if (!notification) throw new Error("Routine completion is waiting for its native terminal receipt.");
						if (notification.status === "pending") ids.push(notification.notificationId);
					}
					lifecycle.markNotificationsDelivered(ids);
				},
				originLoss: (origin) => {
					const reach = routineOriginReach(this.deps.getSessionManager(), origin);
					return reach === "usable" || reach === "waiting" ? undefined : reach;
				},
				noticeRoutineState: (kind, routineId, notice) =>
					this.deps.observeHarnessNotice?.(kind, () => ({ scope: routineId, state: notice ?? "clear" })),
			},
			dispatchMessage: (occurrence) => this.dispatchRoutineMessage(occurrence, store),
			warn: this.warn,
		});
		// One admission serves a watch when it is saved and at every evaluation, so a saved watch never runs with more
		// authority than the session has now.
		const watchAdmission = new WatchAdmission({
			getCwd: () => this.deps.getCwd(),
			getAgentDir: () => this.deps.getAgentDir(),
			getCapabilityEnvelope: () => this.deps.getCapabilityEnvelope(),
			getCredentialExposureBoundary: () => this.deps.getCredentialExposureBoundary?.(),
			getSessionConfinement: () => this.deps.getSessionConfinement(),
			getEdgeGrants: (standingOnly) => this.deps.getEdgeGrants?.(standingOnly) ?? [],
			getEdgeMode: () => this.deps.getSettingsManager().getEdgeSettings().mode,
			getDenyCommands: () => this.deps.getSettingsManager().getEdgeSettings().deny,
			localCommitBranch: () => this.deps.localCommitBranch?.(),
			workerCarriesThirdPartyWords: (runtimeId) =>
				workerRuntimeCarriesThirdPartyWords(this.host.workerLifecycle().getTaskRuntimeSnapshot(), runtimeId),
			thirdPartyProtectedWrites: (cwd) =>
				thirdPartyProtectedWritePaths(cwd, this.deps.getAgentDir(), this.deps.getSessionManager()),
			commandBase: this.deps.watchCommandBase,
		});
		const routineTimers = this.deps.getTimers().port("routines");
		const sampler = new WatchSampler({
			admission: watchAdmission,
			agentDir: () => this.deps.getAgentDir(),
			now: () => routineTimers.now(),
		});
		const monitorOver = (
			observed: WatchObservationStore,
			onFailing: (failing: WatchFailing, signal: AbortSignal) => void | Promise<void>,
		) =>
			new RoutineWatchMonitor({
				watches: observed,
				sessionId: parentSessionId,
				sampler,
				onFailing,
				timers: routineTimers,
				agentDir: () => this.deps.getAgentDir(),
				isDisposed: this.isDisposed,
				warn: this.warn,
			});
		const watches = monitorOver(
			routineStoreWatches(store, { sessionId: parentSessionId, scope }),
			(failing, signal) => this.reportWatchFailing(store, failing, signal),
		);
		const checks = {
			admitWatch: (condition: WatchCondition, worker?: WorkerWatchAuthority) =>
				watchAdmission.admit(condition, worker),
			admitSubCall: this.deps.admitNestedToolCall.bind(this.deps),
			holdsTool: (toolName: string) => this.deps.getForegroundToolNames().includes(toolName),
		} satisfies WatchCheckAdmitter;
		const sessionWatches = this.sessionWatches(store, scope, checks);
		const sessionWatchMonitor = monitorOver(sessionWatches, (failing) => sessionWatches.noteFailing(failing));
		const outsideWait = new GoalOutsideWait({
			engine: () => this.deps.systemOne.semanticDecisionEngine(),
			goal: () => this.deps.getGoalStateSnapshot(),
			linked: (goalId) => new Set(sessionWatches.boundTo(goalId).map((watch) => watch.requirementId)),
			saved: () => sessionWatches.requirementJudgments(),
			save: (judgment) => sessionWatches.saveRequirementJudgment(judgment),
			now: () => routineTimers.now(),
			warn: this.warn,
			isDisposed: this.isDisposed,
		});
		// One of the session's own watches arming or ending is when its goal's open requirements are asked whether they wait outside.
		const ownLiveKeys = () =>
			sessionWatches
				.list()
				.filter((watch) => watch.status === "live" && watch.armedBy.kind !== "worker")
				.map((watch) => `${watch.watchId}:${watch.armedAt}`);
		let endedSeen = new Set(sessionWatches.endedOwn());
		let liveSeen = new Set(ownLiveKeys());
		const unfollowEnded = sessionWatches.subscribe(() => {
			const ended = sessionWatches.endedOwn();
			const live = ownLiveKeys();
			if (ended.some((incarnationId) => !endedSeen.has(incarnationId)) || live.some((key) => !liveSeen.has(key)))
				outsideWait.scheduleCheck();
			endedSeen = new Set(ended);
			liveSeen = new Set(live);
		});
		const goalWatches: GoalWatchFacts = {
			boundTo: (goalId) => sessionWatches.boundTo(goalId),
			anyLive: () => sessionWatches.ownLive(),
			liveRemainingMs: () => sessionWatches.ownLiveRemainingMs(),
			waitsOutside: (state) => outsideWait.waitsOutside(state),
		};
		const githubWatchPoller = new GithubWatchPoller({
			watches: sessionWatches,
			link: this.host.githubWatches(),
			hostEvents: this.host.hostEventFeed(),
			timers: routineTimers,
			isDisposed: this.isDisposed,
			warn: this.warn,
		});
		const namedProject = (kind: "bot" | "team") => {
			const persisted = () => !this.deps.hostedChannels && !!persistedSessionFile(this.deps.getSessionManager());
			if (!persisted()) throw new Error(`A named ${kind} schedule needs a persisted project session.`);
			const projectCwd = this.deps.getCwd();
			store.reload();
			return {
				projectCwd,
				guard: (sameTarget: boolean) => {
					if (!sameTarget || !servesProject(projectCwd) || !persisted())
						throw new RoutineIntakeRefusal(
							"admission",
							`The named ${kind} or project changed before the schedule was saved.`,
						);
				},
			};
		};
		const resolveNamedBot = (name: string) => {
			const { projectCwd, guard } = namedProject("bot");
			const resolve = () => scheduledBotId(name, store.listBots({ includeRetired: true }));
			const agentId = resolve();
			return { agentId, projectCwd, guard: () => guard(resolve() === agentId) };
		};
		const resolveNamedTeam = (name: string) => {
			const { projectCwd, guard } = namedProject("team");
			const resolve = () => {
				const id = scheduledTeamId(name, store.listTeams());
				const team = store.getTeam(id);
				if (!team) throw new RoutineIntakeRefusal("admission", "The named team is missing.");
				const target = captureTeamScheduleTarget(team);
				if (!target.teamIncarnationId)
					throw new RoutineIntakeRefusal("admission", "The named team has no generation.");
				return { ...target, teamIncarnationId: target.teamIncarnationId };
			};
			const target = resolve();
			return {
				target,
				projectCwd,
				guard: () => {
					const current = resolve();
					guard(current.teamId === target.teamId && current.teamIncarnationId === target.teamIncarnationId);
				},
			};
		};
		const session: RoutineSessionController = new RoutineSessionController({
			awayHost: () => readRoutineAwayHost(this.deps, store, bot),
			store,
			scheduler,
			parentSessionId,
			resolveNamedBot,
			resolveNamedTeam,
			canUseOrigin,
			servesProject,
			namedRecipientFromSources: (sources) => intake?.namedRecipientFromSources(sources),
			...checks,
			capture: (request, signal) => this.host.workerController().captureSavedIntent(request, signal),
			captureOrigin: this.captureOrigin,
			invocationKey: (callId) => this.deps.getToolInvocationKey(callId, "routine"),
			eventAnchor: () => routineEventAnchor(this.host.workerLifecycle().getTaskRuntimeSnapshot()),
			ownerTurnSources: () => this.deps.getOwnerEvidence().currentTurnSources(),
			admitSessionClock: (command, sources, signal) => {
				if (!intake) throw new Error("Session checks need the parent session.");
				return intake.admitSessionClock(command, sources, signal);
			},
			warnOwner: this.warn,
			now: this.routineNow,
			isDisposed: this.isDisposed,
		});
		const intake: RoutineIntake | undefined =
			scope !== "session"
				? undefined
				: new RoutineIntake({
						parentSessionId,
						store,
						routines: session,
						evidence: this.deps.getOwnerEvidence(),
						time: this.deps.getTimers().port("routine-intake"),
						hostInactiveReason: () => {
							if (!persistedSessionFile(this.deps.getSessionManager())) return "ephemeral_session";
							return this.deps.getSettingsManager().getRoutinesSettings().automaticIntake
								? undefined
								: "disabled";
						},
						model: () => this.host.resolveLaneModel(undefined),
						systemOne: () => this.deps.systemOne.recordingSemanticEngine(),
						usageOwner: () => sessionSemanticUsageOf(this.deps.getSessionManager()),
						billing: this.deps.getModelRegistry(),
						// The same selection the intake makes: a bound System One judges, otherwise the lane model does.
						maxEstimatedUsd: () =>
							envelopeCeilingUsd(
								this.deps.getCapabilityEnvelope(),
								this.deps.systemOne.recordingSemanticEngine()
									? undefined
									: this.host.resolveLaneModel(undefined),
								this.deps.getModelRegistry(),
							),
						isForegroundBusy: () => this.deps.isForegroundBusy(),
						subscribeActivity: (listener) => this.deps.subscribeForegroundActivity(listener),
						captureOrigin: this.captureOrigin,
						captureBranchGuard: () =>
							this.sessionBranchGuard("Routine intake session changed before its decision was saved."),
						deliver: (notice, signal) => this.deps.deliverParentInput(notice, { signal }),
						isDelivered: (deliveryId) => this.deps.getSessionManager().getParentInput(deliveryId) !== undefined,
						observeHarnessNotice: (kind, read) => this.deps.observeHarnessNotice?.(kind, read),
						runIsolatedCompletion: (options) => this.deps.runIsolatedCompletion(options),
						ciWorkflowPaths: () => {
							const lifecycle = this.host.workerLifecycle();
							const events = lifecycle.ledger.runtime.hostEvents;
							return routineCiWorkflowPaths(lifecycle.getTaskRuntimeSnapshot(), (sourceId) =>
								events.isSourceReady(sourceId),
							);
						},
						warn: this.warn,
					});
		let shutdown: Promise<void> | undefined;
		// Aborted as the runtime stops: the host's reads for an arming after a call end with the session.
		const closing = new AbortController();
		const stop = (): Promise<void> => {
			if (shutdown) return shutdown;
			closing.abort();
			const done = Promise.withResolvers<void>();
			shutdown = done.promise;
			const start = (label: string, operation: () => void | Promise<void>): Promise<void> => {
				try {
					return Promise.resolve(operation());
				} catch (error) {
					try {
						this.host.warn(`Failed to ${label}: ${error instanceof Error ? error.message : String(error)}`);
					} catch {
						/* Shutdown diagnostics have no lifecycle authority. */
					}
					return Promise.resolve().then(() => {
						throw error;
					});
				}
			};
			const completions = [
				start("stop routine watches", () => watches.dispose()),
				start("stop session watches", async () => {
					unfollowEnded();
					await Promise.all([sessionWatchMonitor.dispose(), githubWatchPoller.stop(), outsideWait.stop()]);
					await sessionWatches.stop();
				}),
				start("stop routine scheduler", () => scheduler.close()),
				start("stop routine intake", () => intake?.stop()),
			];
			finishRoutineShutdown(done, completions, "Routine runtime shutdown failed");
			return shutdown;
		};
		// The authority of the turn a call runs in: the latest decisive origin of the branch it extends.
		const authority = () => turnAuthorityOf(latestBranchOrigin(this.deps.getSessionManager()));
		const turn = () => ({ kind: "turn" as const, authority: authority() });
		const watchPort: SessionWatchPort = {
			arm: ({ forRequirement, ...watch }, toolCallId, signal) =>
				sessionWatches.arm(
					{
						...watch,
						...(forRequirement === undefined ? {} : { forRequirement: this.goalRequirement(forRequirement) }),
						armedBy: { kind: "session", authority: authority() },
						toolCallId,
					},
					signal,
				),
			list: () => sessionWatches.listFor(turn()),
			get: (watchId) => sessionWatches.get(watchId, turn()),
			cancel: (watchId, signal) => sessionWatches.cancel(watchId, turn(), signal),
			// A bot's own session's: its ledger's watch, else a routine watch an earlier build armed under that id.
			cancelOwn: async (watchId, signal) => {
				const caller = { ...turn(), sessionOnly: true };
				if (sessionWatches.holds(watchId)) sessionWatches.cancel(watchId, caller, signal);
				else await session.cancelForSession(watchId, caller.authority, signal);
			},
			now: () => routineTimers.now(),
		};
		const autoWatches: SessionAutoWatchPort = {
			...this.autoWatchPort(sessionWatches, routineTimers, closing.signal, () => {
				const served = this.armingEntry();
				return { armer: { kind: "auto", authority: authority() }, ...(served === undefined ? {} : { served }) };
			}),
			tellNote: (callStartedAt, steer) => sessionWatches.tellArmingNote(callStartedAt, steer),
		};
		return {
			scheduler,
			shouldSkipPrompt: (entryId) =>
				obsoleteSessionPrompt(store, this.deps.getSessionManager().getEntry(entryId), sessionClock()),
			withPromptBinding: (action) => store.withRoutineReadLock(action),
			session,
			intake,
			watches,
			sessionWatches,
			sessionWatchMonitor,
			githubWatchPoller,
			watchPort,
			autoWatches,
			goalWatches,
			noteGoalChanged: (goal) => {
				if (goal.stallTurns >= 1 && (sessionWatches.ownLive() || sessionWatches.endedOwn().length > 0))
					outsideWait.scheduleCheck();
			},
			stop,
		};
	}
}
