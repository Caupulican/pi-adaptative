/** Authorizes, saves and projects the routines held by a single session. */
import { isDeepStrictEqual } from "node:util";
import { strictCanonicalDigest } from "../../kernel/canonical.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { NestedCallAdmission } from "../../kernel/tool-contracts/nested-tool-call-contracts.ts";
import type { WorkerDelegationRequest } from "../delegation/worker-delegation-request.ts";
import type { WorkerSavedIntent } from "../delegation/worker-saved-intent.ts";
import { englishText } from "../language/interface-text.ts";
import type { WorkerReceiptOrigin } from "../orchestration/worker-receipt-origin.ts";
import { wrapUntrustedText } from "../security/untrusted-boundary.ts";
import type { RoutineCallFacts } from "../tool-capability-policy.ts";
import { type TurnAuthority, turnAuthorityCovers } from "../turn-origin.ts";
import { hostTimeZone } from "./calendar-schedule.ts";
import { type RoutineAwayHostFacts, routineAwayReadiness } from "./routine-away-readiness.ts";
import { routineTeamTaskRecipient } from "./routine-bot-recipient.ts";
import { routinePromptDelivered } from "./routine-bot-reference.ts";
import {
	nextRoutineAt,
	ROUTINE_UNFINISHED_PHASES,
	type RoutineDefinitionView,
	type RoutineEventAnchor,
	type RoutineIntakeOrigin,
	RoutineIntakeRefusal,
	type RoutineIntakeRefusalReason,
	type RoutineOccurrence,
	type RoutineSchedule,
	type RoutineScheduleInput,
	routineEnded,
	routineScheduleInputOf,
	routineStartWindow,
	routineZoneUnsupported,
} from "./routine-contract.ts";
import { latestRoutineOriginLoss } from "./routine-origin-reach.ts";
import { describeRoutineProgress, routineProgressLine } from "./routine-progress.ts";
import { MAX_ARM_OWNER_SOURCES, type RoutineArmAuthority, routineWatchAuthority } from "./routine-provenance.ts";
import type { SessionClockAdmission, SessionClockCommand } from "./routine-request-admission.ts";
import type { RetiredRoutineRecord } from "./routine-retired.ts";
import { isSessionPromptSchedule, routineRunsWorkers } from "./routine-save-origin.ts";
import type { RoutineSchedulerController } from "./routine-scheduler-controller.ts";
import type { RoutineStorePort } from "./routine-store-port.ts";
import {
	createRoutineToolDefinition,
	isValidRoutineCommand,
	parseRoutineToolInput,
	type RoutineToolInput,
	type RoutineToolPort,
	type RoutineToolRetired,
	type RoutineToolRetiredSummary,
	type RoutineToolSummary,
	type RoutineToolView,
} from "./routine-tool.ts";
import { ROUTINE_TOOL_NAME } from "./routine-tool-names.ts";
import { isWatchSchedule } from "./routine-watch-arming.ts";
import { admitWatchCheck, spendWatchApproval, type WatchCheckAdmitter } from "./watch-check-admission.ts";
import { describeWatchCondition, parseWatchCondition } from "./watch-contract.ts";
import { routineWorkerAuthority, type WorkerWatchAuthority } from "./worker-watch-scope.ts";

export interface RoutineBotBinding {
	readonly agentId: string;
	readonly projectCwd: string;
	guard(): void;
}

export interface RoutineTeamBinding {
	readonly target: { readonly kind: "team"; readonly teamId: string; readonly teamIncarnationId: string };
	readonly projectCwd: string;
	guard(): void;
}

interface RoutineSessionDeps extends WatchCheckAdmitter {
	readonly store: RoutineStorePort;
	readonly scheduler: RoutineSchedulerController;
	awayHost(): RoutineAwayHostFacts;
	readonly parentSessionId: string;
	/** Resolve owner-named bot against this host's current project and recheck at persistence. */
	resolveNamedBot?(name: string): RoutineBotBinding;
	resolveNamedTeam?(name: string): RoutineTeamBinding;
	namedRecipientFromSources?(sources: readonly string[]): { kind: "bot" | "team"; name: string } | undefined;
	servesProject?(cwd: string): boolean;
	canUseOrigin?(origin: WorkerReceiptOrigin): boolean;
	capture(request: WorkerDelegationRequest, signal?: AbortSignal): Promise<WorkerSavedIntent>;
	/** The session's current position, captured for a watch, which saves no worker authority since no worker runs for it. */
	captureOrigin(): WorkerReceiptOrigin;
	invocationKey(callId: string): string;
	/** The session ledger's current position; read only when an event routine is saved. */
	eventAnchor(): RoutineEventAnchor;
	/**
	 * Owner sources recorded in the current run: the model's context holds every one of them while a tool call of the
	 * run executes. Empty when the owner said nothing in it (a routine result, CI event or other host input opened it)
	 * or no run is active.
	 */
	ownerTurnSources(): readonly string[];
	admitSessionClock(
		command: SessionClockCommand,
		sources: readonly string[],
		signal?: AbortSignal,
	): Promise<SessionClockAdmission>;
	/** Shows the owner a warning in the session (owner-facing text, in the interface language). */
	warnOwner(message: string): void;
	now(): number;
	isDisposed(): boolean;
}

/**
 * What a save records of where it was made: a routine that runs workers, the worker authority captured for its runs (which
 * carries the position); a watch or session prompt, the position alone (`routine-save-origin.ts`).
 */
type RoutineSave = { readonly intent: WorkerSavedIntent } | { readonly watchOrigin: WorkerReceiptOrigin };

/** Select one mode before either capability admission or saving; older worker routines keep their mode on update. */
function authoredMode(
	input: RoutineToolInput,
	prior: RoutineDefinitionView | undefined,
	toolCreate: boolean,
	namedBot = false,
): RoutineToolInput {
	const schedule = input.schedule;
	if (schedule.kind !== "interval" && schedule.kind !== "calendar") return input;
	const workerPreferences =
		input.profileId !== undefined ||
		(input.knowledge?.length ?? 0) > 0 ||
		schedule.readyBy === true ||
		schedule.readyLeadMs !== undefined;
	if (
		!namedBot &&
		schedule.kind === "calendar" &&
		schedule.dailyWindow !== undefined &&
		(workerPreferences || schedule.wakeSession === false)
	)
		throw new Error("A daily window schedules a session prompt and cannot specify worker options.");
	const wakeSession = namedBot
		? false
		: (schedule.wakeSession ??
			(schedule.kind === "calendar" && schedule.dailyWindow !== undefined
				? true
				: workerPreferences
					? false
					: prior
						? isSessionPromptSchedule(prior.schedule)
						: toolCreate));
	if (wakeSession && workerPreferences)
		throw new Error("A session prompt cannot specify a worker profile, knowledge, or readyBy options.");
	return {
		...input,
		schedule: {
			...schedule,
			wakeSession,
			...(schedule.kind === "calendar" && schedule.timeZone === undefined
				? { timeZone: prior?.schedule.kind === "calendar" ? prior.schedule.timeZone : hostTimeZone() }
				: {}),
		},
	};
}

function routineMode(schedule: RoutineSchedule): RoutineToolRetired["mode"] {
	return isSessionPromptSchedule(schedule) ? "session_prompt" : isWatchSchedule(schedule) ? "watch" : "worker";
}

function routineStatus(schedule: RoutineSchedule, status: string): string {
	return isSessionPromptSchedule(schedule) && status === "succeeded" ? "scheduled" : status;
}

/** A host intake creation: the routine, or why the routine owner refused it. Other failures are thrown. */
export type RoutineIntakeCreation =
	| { readonly created: RoutineToolView }
	| { readonly refused: RoutineIntakeRefusalReason; readonly reason: string };

/** The deterministic routine id of one intake origin, so a replay meets its own routine. */
export function routineIntakeRoutineId(origin: RoutineIntakeOrigin): string {
	return `owner-${origin.key.slice(0, 16)}`;
}

function summary(
	routine: RoutineDefinitionView,
	store: RoutineStorePort,
	host: RoutineAwayHostFacts,
	occurrences?: readonly RoutineOccurrence[],
): RoutineToolSummary {
	const delivery = routine.target.kind === "bot" ? store.botScheduleStatus(routine) : undefined;
	const nowMs = host.now;
	const unschedulable =
		routine.target.kind === "team" && (!routine.teamProjectCwd || !routine.target.teamIncarnationId)
			? "This legacy team schedule needs an owner-approved update in its project before it can run."
			: routineZoneUnsupported(routine.schedule);
	const nextRunAt =
		unschedulable === undefined && !routine.conditionMet
			? nextRoutineAt(routine.schedule, routine.cursor)
			: undefined;
	// The window as the claim reads it: an unfinished run of the routine holds it shut, and an ended routine starts nothing.
	const opensAt =
		nextRunAt === undefined || routineEnded(routine, nowMs) !== undefined
			? undefined
			: routineStartWindow(
					routine,
					routine.cursor,
					occurrences ??
						store.listRoutineOccurrences({ routineId: routine.routineId, phases: ROUTINE_UNFINISHED_PHASES }),
				)?.opensAt;
	return {
		routineId: routine.routineId,
		mode: delivery ? "bot" : routine.target.kind === "team" ? "team" : routineMode(routine.schedule),
		...(delivery?.turn ? { botTurn: delivery.turn } : {}),
		...(routine.target.kind === "bot" ? { targetBot: routine.target.agentId } : {}),
		...(routine.target.kind === "team" ? { targetTeam: routine.target.teamId } : {}),
		revision: routine.revision,
		unattended: routineAwayReadiness(routine, delivery ? { ...host, bot: delivery.bot } : host),
		enabled: routine.enabled,
		schedule: routineScheduleInputOf(routine.schedule),
		...(routine.schedule.kind === "event" && routine.schedule.source === "watch"
			? { scheduleText: describeWatchCondition(routine.schedule.condition, englishText().chat.watch) }
			: {}),
		...(nextRunAt === undefined ? {} : { nextRunAt }),
		...(opensAt === undefined || nextRunAt === undefined || opensAt >= nextRunAt ? {} : { startsFrom: opensAt }),
		...(routine.lastRunAt === undefined ? {} : { lastRunAt: routine.lastRunAt }),
		...(routine.lastStatus === undefined
			? {}
			: {
					lastStatus: routinePromptDelivered(routine)
						? "delivered"
						: routineStatus(routine.schedule, routine.lastStatus),
				}),
		...(unschedulable === undefined ? {} : { unschedulable }),
		...(routine.failurePause === undefined ? {} : { pausedAfterFailures: routine.failurePause.after }),
		...(routine.conditionMet ? { endReportedMet: true as const } : {}),
	};
}

function view(routine: RoutineDefinitionView, store: RoutineStorePort, host: RoutineAwayHostFacts): RoutineToolView {
	const progress = describeRoutineProgress(routineProgressLine(routine.progress), englishText().chat.routineProgress);
	const occurrences = store.listRoutineOccurrences({ routineId: routine.routineId });
	const originLoss = latestRoutineOriginLoss(routine, occurrences);
	// A watch runs no worker and a save of one takes no worker preferences, so an older watch's saved ones are not shown.
	const preferences = routineRunsWorkers(routine.schedule) ? routine.executionSnapshot : undefined;
	return {
		...summary(routine, store, host, occurrences),
		prompt: routine.prompt,
		...(routine.lastSummary === undefined
			? {}
			: { lastSummary: wrapUntrustedText(routine.lastSummary, `routine-last-summary:${routine.routineId}`) }),
		...(progress === undefined
			? {}
			: { progress: wrapUntrustedText(progress, `routine-progress:${routine.routineId}`) }),
		...(originLoss === undefined
			? {}
			: { lastOriginLoss: { run: originLoss.run, loss: originLoss.loss, settledAt: originLoss.settledAt } }),
		...(preferences?.profileId === undefined ? {} : { profileId: preferences.profileId }),
		knowledge: preferences?.savedIntent.knowledgeReferences ?? [],
	};
}

/** The most retired records `list` names after the live routines. */
const LISTED_RETIRED_ROUTINES = 5;

function retiredView(record: RetiredRoutineRecord): RoutineToolRetired {
	return {
		routineId: record.routineId,
		mode: routineMode(record.schedule),
		retired: true,
		reason: record.reason,
		retiredAt: record.retiredAt,
		schedule: routineScheduleInputOf(record.schedule),
		...(record.schedule.kind === "event" && record.schedule.source === "watch"
			? { scheduleText: describeWatchCondition(record.schedule.condition, englishText().chat.watch) }
			: {}),
		prompt: record.prompt,
		...(record.lastStatus === undefined ? {} : { lastStatus: routineStatus(record.schedule, record.lastStatus) }),
		...(record.lastRunAt === undefined ? {} : { lastRunAt: record.lastRunAt }),
		...(record.lastSummary === undefined
			? {}
			: { lastSummary: wrapUntrustedText(record.lastSummary, `routine-last-summary:${record.routineId}`) }),
	};
}

function retiredSummary(record: RetiredRoutineRecord): RoutineToolRetiredSummary {
	return {
		routineId: record.routineId,
		mode: routineMode(record.schedule),
		retired: true,
		reason: record.reason,
		retiredAt: record.retiredAt,
		...(record.lastStatus === undefined ? {} : { lastStatus: routineStatus(record.schedule, record.lastStatus) }),
	};
}

/** Model-facing commands are scoped here; target identity and compiled authority never come from model arguments. */
export class RoutineSessionController implements RoutineToolPort {
	private readonly deps: RoutineSessionDeps;
	readonly tool = createRoutineToolDefinition(() => this);

	constructor(deps: RoutineSessionDeps) {
		this.deps = deps;
	}

	async list(after: string | undefined, limit: number, signal?: AbortSignal) {
		this.check(signal);
		const entries = this.deps.store
			.listRoutines()
			.filter((routine) => this.owns(routine) && (after === undefined || routine.routineId > after))
			.sort((left, right) => (left.routineId < right.routineId ? -1 : left.routineId === right.routineId ? 0 : 1));
		const page = entries.slice(0, Math.max(1, Math.min(20, limit)));
		const last = entries.length <= page.length;
		// Retired records follow the live ones, on the last page only; an id a live routine holds again is not retired here.
		const live = new Set(this.deps.store.listRoutines().map((routine) => routine.routineId));
		const retired = last
			? this.deps.store
					.listRetiredRoutines(this.deps.parentSessionId)
					.filter((record) => !live.has(record.routineId))
					.slice(0, LISTED_RETIRED_ROUTINES)
					.map(retiredSummary)
			: [];
		const host = this.deps.awayHost();
		return {
			routines: page.map((routine) => summary(routine, this.deps.store, host)),
			...(retired.length > 0 ? { retired } : {}),
			...(last ? {} : { next: page.at(-1)!.routineId }),
		};
	}

	async get(routineId: string, signal?: AbortSignal): Promise<RoutineToolView | RoutineToolRetired | undefined> {
		this.check(signal);
		const routine = this.deps.store.getRoutine(routineId);
		if (routine) return this.owns(routine) ? view(routine, this.deps.store, this.deps.awayHost()) : undefined;
		const retired = this.deps.store
			.listRetiredRoutines(this.deps.parentSessionId)
			.find((record) => record.routineId === routineId.trim());
		return retired ? retiredView(retired) : undefined;
	}

	create(input: RoutineToolInput, invocationId: string, signal?: AbortSignal): Promise<RoutineToolView> {
		return this.save(input, undefined, invocationId, signal);
	}
	update(
		input: RoutineToolInput,
		expectedRevision: number,
		invocationId: string,
		signal?: AbortSignal,
	): Promise<RoutineToolView> {
		return this.save(input, expectedRevision, invocationId, signal);
	}
	/**
	 * The embedding host's own creation: no model turn answers it, so no owner turn is required or stamped, and no tool
	 * call carries it, so a watched command or page is admitted by the watch's own rules alone.
	 */
	createForHost(input: RoutineToolInput, signal?: AbortSignal): Promise<RoutineToolView> {
		return this.save(input, undefined, undefined, signal);
	}

	/**
	 * Cancels a routine watch an earlier build armed for the session's own wait with its `task_watch` tool (a bot's own
	 * session): one of its own session's watches that no worker armed, armed at the cancelling turn's `authority` or below
	 * (`routineWatchAuthority`). A worker's watch is the worker's own (`cancelForWorker`).
	 */
	async cancelForSession(routineId: string, authority: TurnAuthority, signal?: AbortSignal): Promise<void> {
		this.cancelWatch(
			routineId,
			(armedBy) => armedBy?.kind !== "worker" && turnAuthorityCovers(authority, routineWatchAuthority(armedBy)),
			signal,
		);
	}

	/** Cancels a watch worker runtime `worker` armed for its own wait; one any other runtime or the session armed is absent to it. */
	async cancelForWorker(worker: WorkerWatchAuthority, routineId: string, signal?: AbortSignal): Promise<void> {
		this.cancelWatch(
			routineId,
			(armedBy) => armedBy?.kind === "worker" && armedBy.runtimeId === worker.runtimeId,
			signal,
		);
	}

	/** Deletes the session's watch `routineId` when `armedByCaller` says its caller armed it; absent to the caller otherwise. */
	private cancelWatch(
		routineId: string,
		armedByCaller: (armedBy: RoutineArmAuthority | undefined) => boolean,
		signal?: AbortSignal,
	): void {
		this.check(signal);
		const routine = this.deps.store.getRoutine(routineId);
		if (!routine || !this.owns(routine) || !isWatchSchedule(routine.schedule) || !armedByCaller(routine.armedBy))
			throw new Error(`No watch "${routineId}" you armed is waiting.`);
		if (!this.deps.store.deleteRoutine(routineId, routine.revision, this.deps.now()))
			throw new Error("Watch changed before it was cancelled.");
		harnessLog.info("routines", "a watch was cancelled by its armer", { routineId });
	}

	async setEnabled(
		routineId: string,
		expectedRevision: number,
		enabled: boolean,
		signal?: AbortSignal,
	): Promise<RoutineToolView> {
		this.check(signal);
		// Pausing only narrows standing work, so any turn may do it; resuming restarts it and needs the owner's request.
		const routine = this.require(routineId, expectedRevision);
		const schedule = routineScheduleInputOf(routine.schedule);
		if (enabled && routine.target.kind === "team" && (!routine.teamProjectCwd || !routine.target.teamIncarnationId))
			throw new Error("Update this legacy team schedule in its project before resuming it.");
		const bot = enabled ? this.bindStoredBot(routine) : undefined;
		const team = enabled ? this.bindStoredTeam(routine) : undefined;
		const authority = enabled
			? await this.authorizeToolAction(
					"resume",
					{ routineId, prompt: routine.prompt, schedule },
					routine,
					signal,
					routine.target.kind === "bot" ? routine.target.agentId : undefined,
					routine.target.kind === "team" ? routine.target.teamId : undefined,
				)
			: undefined;
		const { requestGuard: ownerGuard, ...admission } = authority ?? {};
		const saved = this.deps.store.upsertRoutine({
			routineId,
			expectedRevision,
			target: routine.target,
			prompt: routine.prompt,
			schedule,
			...admission,
			...(ownerGuard || bot || team
				? {
						requestGuard: () => {
							ownerGuard?.();
							bot?.guard();
							team?.guard();
						},
					}
				: {}),
			enabled,
			executionSnapshot: routine.executionSnapshot,
			receiptOrigin: routine.receiptOrigin,
			...(routine.botProjectCwd ? { botProjectCwd: routine.botProjectCwd } : {}),
			...(routine.teamProjectCwd ? { teamProjectCwd: routine.teamProjectCwd } : {}),
			...(routine.target.kind === "team" ? { teamAuthorSessionId: this.deps.parentSessionId } : {}),
			nowMs: this.deps.now(),
		});
		harnessLog.info("routines", enabled ? "a routine was resumed" : "a routine was paused", () => ({
			routineId,
			revision: saved.revision,
		}));
		return view(saved, this.deps.store, this.deps.awayHost());
	}

	async delete(routineId: string, expectedRevision: number, signal?: AbortSignal): Promise<void> {
		this.check(signal);
		this.require(routineId, expectedRevision);
		if (!this.deps.store.deleteRoutine(routineId, expectedRevision, this.deps.now()))
			throw new Error("Routine changed before deletion.");
		harnessLog.info("routines", "a routine was deleted", { routineId });
	}

	async run(routineId: string, expectedRevision: number, invocationId: string, signal?: AbortSignal) {
		this.check(signal);
		// A watch starts no run: when its condition becomes true it wakes whoever armed it, so there is nothing for a worker to run.
		const routine = this.require(routineId, expectedRevision);
		if (routine.target.kind === "team" && (!routine.teamProjectCwd || !routine.target.teamIncarnationId))
			throw new Error("Update this legacy team schedule in its project before running it.");
		if (isWatchSchedule(routine.schedule))
			throw new Error(
				"A watch has no run to start: it wakes the agent that armed it when its condition becomes true. Delete it to stop waiting, or arm another.",
			);
		const authority = await this.authorizeToolAction(
			"run",
			{ routineId, prompt: routine.prompt, schedule: routineScheduleInputOf(routine.schedule) },
			routine,
			signal,
			routine.target.kind === "bot" ? routine.target.agentId : undefined,
			routine.target.kind === "team" ? routine.target.teamId : undefined,
		);
		authority.requestGuard?.();
		this.bindStoredBot(routine)?.guard();
		this.bindStoredTeam(routine)?.guard();
		const commandId = strictCanonicalDigest({
			parentSessionId: this.deps.parentSessionId,
			invocation: this.deps.invocationKey(invocationId),
		});
		const occurrenceId = this.deps.scheduler.run(routineId, expectedRevision, commandId);
		return isSessionPromptSchedule(routine.schedule)
			? { occurrenceId, status: "scheduled" as const }
			: { occurrenceId };
	}

	async note(routineId: string, text: string, signal?: AbortSignal): Promise<RoutineToolView> {
		this.check(signal);
		// Every later run reads the note: only the owner's words write it, never a turn a run's own result opened.
		this.requireOwnerTurn();
		this.requireOwned(routineId);
		const saved = this.deps.store.noteRoutineProgress({ routineId, text, nowMs: this.deps.now() });
		harnessLog.info("routines", "the owner noted where a routine's task stands", { routineId });
		return view(saved, this.deps.store, this.deps.awayHost());
	}

	async resetProgress(routineId: string, signal?: AbortSignal): Promise<RoutineToolView> {
		this.check(signal);
		this.requireOwnerTurn();
		this.requireOwned(routineId);
		const saved = this.deps.store.resetRoutineProgress({ routineId });
		harnessLog.info("routines", "a routine's progress was reset", { routineId });
		return view(saved, this.deps.store, this.deps.awayHost());
	}

	/**
	 * What a routine command can start, read before any gate (`ToolCallFacts`): only the store knows whether an existing
	 * routine runs workers. Only this session's routine at the
	 * revision the call expects may read as one that does not, since the call's write fails on any other revision; a
	 * missing, foreign, changed, malformed or unreadable routine reads as running workers. Total on raw arguments;
	 * undefined for actions that cannot start standing work.
	 */
	callFacts(args: unknown): RoutineCallFacts | undefined {
		const call = args && typeof args === "object" ? (args as Record<string, unknown>) : undefined;
		const { routineId, expectedRevision } = call ?? {};
		if (!["create", "update", "run", "resume"].includes(String(call?.action))) return;
		try {
			if (!isValidRoutineCommand(args) || this.deps.isDisposed()) throw new Error("Invalid routine command.");
			this.deps.store.reload();
			if (call?.action === "run" || call?.action === "resume") {
				return {
					tool: ROUTINE_TOOL_NAME,
					targetRunsWorkers: this.targetRunsWorkers(routineId as string, expectedRevision as number),
				};
			}
			const prior =
				call?.action === "update" ? this.require(routineId as string, expectedRevision as number) : undefined;
			const input = parseRoutineToolInput(call as unknown as Parameters<typeof parseRoutineToolInput>[0]);
			const sources = this.deps.ownerTurnSources();
			const named = this.deps.namedRecipientFromSources?.(sources);
			const normalized = authoredMode(
				input,
				prior,
				call?.action === "create",
				!!named || prior?.target.kind === "bot" || prior?.target.kind === "team",
			);
			return {
				tool: ROUTINE_TOOL_NAME,
				targetRunsWorkers: routineRunsWorkers(normalized.schedule),
			};
		} catch {
			return { tool: ROUTINE_TOOL_NAME, targetRunsWorkers: true };
		}
	}

	private targetRunsWorkers(routineId: string, expectedRevision: number): boolean {
		try {
			if (this.deps.isDisposed()) return true;
			const routine = this.deps.store.getRoutine(routineId);
			if (!routine || !this.owns(routine) || routine.revision !== expectedRevision) return true;
			return routineRunsWorkers(routine.schedule);
		} catch (error) {
			harnessLog.warn("routines", "a routine could not be read for its call's capability", { error: String(error) });
			return true;
		}
	}

	/** Resolve before the intent check and keep this same binding through the locked save. */
	bindNamedBot(name: string): RoutineBotBinding {
		if (!this.deps.resolveNamedBot) throw new Error("Named bot schedules are unavailable.");
		return this.deps.resolveNamedBot(name);
	}

	bindNamedTeam(name: string): RoutineTeamBinding {
		if (!this.deps.resolveNamedTeam) throw new Error("Named team schedules are unavailable.");
		return this.deps.resolveNamedTeam(name);
	}

	private bindStoredBot(routine: RoutineDefinitionView | undefined): RoutineBotBinding | undefined {
		return routine?.target.kind === "bot" ? this.bindNamedBot(`@${routine.target.agentId}`) : undefined;
	}

	private bindStoredTeam(routine: RoutineDefinitionView | undefined): RoutineTeamBinding | undefined {
		if (routine?.target.kind !== "team") return undefined;
		const team = this.bindNamedTeam(`@${routine.target.teamId}`);
		if (routine.target.teamIncarnationId && team.target.teamIncarnationId !== routine.target.teamIncarnationId)
			throw new Error("The saved team was replaced; create a new schedule for its current generation.");
		return team;
	}

	private assertTeamTask(prompt: string, team: RoutineTeamBinding): void {
		const recipient = routineTeamTaskRecipient(prompt);
		if (recipient && this.bindNamedTeam(recipient).target.teamId === team.target.teamId)
			throw new Error(
				"The task repeats its own team assignment. Use the owner's exact task words without that assignment.",
			);
	}

	/**
	 * Creates a routine the host derived from the owner's own words: the same parent check, zone default, event
	 * anchor and store write as a tool save. A direct check retains its session position. A worker is read-only.
	 * `guard` throws {@link RoutineIntakeBranchChanged} once the owner's branch changed since the request was judged;
	 * it is checked after admission and again under the store lock, so a request navigated away from creates nothing.
	 * Widening its authority is a later routine tool update, never intake.
	 */
	async createFromIntake(
		spec: {
			readonly prompt: string;
			readonly schedule: RoutineScheduleInput;
			readonly bot?: RoutineBotBinding;
			readonly team?: RoutineTeamBinding;
		},
		origin: RoutineIntakeOrigin,
		guard: () => void,
		signal?: AbortSignal,
	): Promise<RoutineIntakeCreation> {
		this.check(signal);
		let saved: RoutineSave;
		const { bot, team } = spec;
		if (bot && team) throw new Error("A routine cannot target both a bot and a team.");
		try {
			if (team && spec.schedule.kind !== "interval") throw new Error("Team schedules support intervals only.");
			if (team) this.assertTeamTask(spec.prompt, team);
			saved =
				bot || team || isSessionPromptSchedule(spec.schedule)
					? { watchOrigin: this.deps.captureOrigin() }
					: {
							intent: await this.deps.capture(
								{
									instructions: spec.prompt,
									knowledge: [],
									objectiveId: null,
									authority: { readOnly: true },
									reportsProgress: true,
								},
								signal,
							),
						};
		} catch (error) {
			// An abort, a disposed session or a branch change is not the admission's answer; the caller retries or stops.
			this.check(signal);
			guard();
			return { refused: "admission", reason: error instanceof Error ? error.message : String(error) };
		}
		this.check(signal);
		guard();
		try {
			const created = this.persist(
				{ routineId: routineIntakeRoutineId(origin), prompt: spec.prompt, schedule: spec.schedule, knowledge: [] },
				saved,
				{
					enabled: true,
					intakeOrigin: origin,
					requestGuard: () => {
						guard();
						bot?.guard();
						team?.guard();
					},
					...(bot ? { bot } : {}),
					...(team ? { team } : {}),
				},
			);
			return { created };
		} catch (error) {
			if (error instanceof RoutineIntakeRefusal) return { refused: error.reason, reason: error.message };
			throw error;
		}
	}

	/** `toolCallId` names the routine tool call that saves; the host's own save has none. */
	private async save(
		input: RoutineToolInput,
		expectedRevision: number | undefined,
		toolCallId: string | undefined,
		signal?: AbortSignal,
	): Promise<RoutineToolView> {
		this.check(signal);
		// Read before admission waits: the sources in this call's context, never words the owner sends meanwhile.
		const prior = expectedRevision === undefined ? undefined : this.require(input.routineId, expectedRevision);
		const sources = this.deps.ownerTurnSources();
		const named = toolCallId === undefined ? undefined : this.deps.namedRecipientFromSources?.(sources);
		const priorBot = prior?.target.kind === "bot" ? prior.target.agentId : undefined;
		const priorTeam = prior?.target.kind === "team" ? prior.target.teamId : undefined;
		const bot = named?.kind === "bot" ? this.bindNamedBot(named.name) : named ? undefined : this.bindStoredBot(prior);
		const team =
			named?.kind === "team" ? this.bindNamedTeam(named.name) : named ? undefined : this.bindStoredTeam(prior);
		if (prior && !priorBot && bot) throw new Error("An existing routine cannot be retargeted to a named bot.");
		if (priorBot && bot?.agentId !== priorBot) throw new Error("A routine cannot change its named bot.");
		if (prior && !priorTeam && team) throw new Error("An existing routine cannot be retargeted to a named team.");
		if (priorTeam && team?.target.teamId !== priorTeam) throw new Error("A routine cannot change its named team.");
		if (
			team &&
			prior?.target.kind === "team" &&
			prior.target.teamIncarnationId &&
			team.target.teamIncarnationId !== prior.target.teamIncarnationId
		)
			throw new Error("The saved team was replaced; create a new schedule for its current generation.");
		if (bot && input.schedule.kind !== "interval" && input.schedule.kind !== "calendar")
			throw new Error("Named bot schedules require a recurring clock.");
		if (team && input.schedule.kind !== "interval")
			throw new Error("Team schedules support intervals only; daily windows cannot be enforced.");
		if (team && input.schedule.kind === "interval" && input.schedule.wakeSession === true)
			throw new Error("A team schedule cannot be a session prompt.");
		if (team) this.assertTeamTask(input.prompt, team);
		if (
			((bot || team) && (input.profileId || input.knowledge?.length)) ||
			(team &&
				input.schedule.kind === "interval" &&
				(input.schedule.readyBy || input.schedule.readyLeadMs !== undefined))
		)
			throw new Error("A named recipient schedule cannot specify worker options.");
		input = authoredMode(input, prior, toolCallId !== undefined && expectedRevision === undefined, !!bot || !!team);
		const authority =
			toolCallId === undefined
				? undefined
				: await this.authorizeToolAction(
						prior ? "update" : "create",
						input,
						prior,
						signal,
						named?.kind === "bot" ? named.name : bot?.agentId,
						named?.kind === "team" ? named.name : team?.target.teamId,
					);
		// An update of a worker's watch is admitted under the scope the worker armed it with, which the store keeps.
		const worker = prior && routineWorkerAuthority(prior);
		let check: NestedCallAdmission | undefined;
		if (toolCallId !== undefined && isWatchSchedule(input.schedule)) {
			const armed =
				prior?.schedule.kind === "event" && prior.schedule.source === "watch" ? prior.schedule : undefined;
			const admitted = await admitWatchCheck(
				this.deps,
				{
					toolCallId,
					parentToolName: ROUTINE_TOOL_NAME,
					watchId: input.routineId,
					condition: parseWatchCondition(input.schedule.condition),
					...(worker ? { worker } : {}),
					...(armed ? { armed: armed.condition } : {}),
				},
				signal,
			);
			check = admitted.check;
		}
		let persisted: RoutineToolView;
		let replaced: RoutineDefinitionView | undefined;
		try {
			// Watches and session prompts save only their parent position; worker routines save their worker authority.
			const saved: RoutineSave =
				!bot && !team && routineRunsWorkers(input.schedule)
					? { intent: await this.captureIntent(input, prior, signal) }
					: { watchOrigin: this.deps.captureOrigin() };
			this.check(signal);
			// What an armed watch's save replaces, read after the awaits (the check above reloaded), so an undo restores it.
			if (check && expectedRevision !== undefined) replaced = this.require(input.routineId, expectedRevision);
			persisted = this.persist(input, saved, {
				...(worker ? { worker } : {}),
				enabled: prior?.enabled ?? true,
				...(expectedRevision === undefined ? {} : { expectedRevision }),
				...authority,
				...(bot
					? {
							bot,
							requestGuard: () => {
								authority?.requestGuard?.();
								bot.guard();
							},
						}
					: {}),
				...(team
					? {
							team,
							requestGuard: () => {
								authority?.requestGuard?.();
								team.guard();
							},
						}
					: {}),
			});
		} catch (error) {
			// Nothing was armed: an owner approval the check claimed is freed, not spent.
			check?.abandon();
			throw error;
		}
		if (!check) return persisted;
		const approvalUnrecorded = spendWatchApproval(check, persisted.routineId, "routine", this.deps, () =>
			this.deps.store.revertRoutineSave({
				routineId: persisted.routineId,
				savedRevision: persisted.revision,
				...(replaced ? { prior: replaced } : {}),
			}),
		);
		return approvalUnrecorded ? { ...persisted, approvalUnrecorded } : persisted;
	}

	/** The worker authority a routine's runs use: the saved one when nothing it was captured from changed, else captured now. */
	private async captureIntent(
		input: RoutineToolInput,
		prior: RoutineDefinitionView | undefined,
		signal?: AbortSignal,
	): Promise<WorkerSavedIntent> {
		const snapshot = prior?.executionSnapshot;
		if (
			snapshot &&
			prior.prompt === input.prompt &&
			snapshot.profileId === input.profileId &&
			isDeepStrictEqual(snapshot.savedIntent.knowledgeReferences, input.knowledge ?? []) &&
			// An intent captured before routine runs reported progress is captured again, so its runs keep the section.
			snapshot.savedIntent.executionContract.worker.profile.reportsProgress === true
		)
			return snapshot.savedIntent;
		return this.deps.capture(
			{
				instructions: input.prompt,
				profileId: input.profileId,
				knowledge: input.knowledge ?? [],
				objectiveId: null,
				reportsProgress: true,
			},
			signal,
		);
	}

	/**
	 * The one write of a saved routine for every creation path: the parent check, the calendar zone default, the
	 * event anchor and the store upsert. A create is `createOnly`; an update names the revision it replaces. A calendar
	 * rule without a zone takes the host's zone. Edits already carry their saved zone. A tool save records the
	 * owner sources its model's context held; an intake creation carries the origin it consumes and its branch guard.
	 */
	private persist(
		input: RoutineToolInput,
		save: RoutineSave,
		extras: {
			readonly enabled: boolean;
			readonly expectedRevision?: number;
			readonly toolAnsweredSources?: readonly string[];
			readonly armedBy?: RoutineArmAuthority;
			/** A worker's watch: admitted under its scope too, which a creation stores (`worker-watch-scope.ts`). */
			readonly worker?: WorkerWatchAuthority;
			readonly intakeOrigin?: RoutineIntakeOrigin;
			readonly bot?: { readonly agentId: string; readonly projectCwd: string };
			readonly team?: RoutineTeamBinding;
			readonly requestGuard?: () => void;
		},
	): RoutineToolView {
		const savedAt = "intent" in save ? save.intent.receiptOrigin : save.watchOrigin;
		if (savedAt.sessionId !== this.deps.parentSessionId) throw new Error("Routine parent changed during admission.");
		const authored = input.schedule;
		const watching = authored.kind === "event" && authored.source === "watch";
		const saved = this.deps.store.upsertRoutine({
			routineId: input.routineId,
			prompt: input.prompt,
			target: extras.team
				? extras.team.target
				: extras.bot
					? { kind: "bot", agentId: extras.bot.agentId }
					: { kind: "session", parentSessionId: this.deps.parentSessionId },
			...(extras.bot ? { botProjectCwd: extras.bot.projectCwd } : {}),
			...(extras.team ? { teamProjectCwd: extras.team.projectCwd } : {}),
			...(extras.team ? { teamAuthorSessionId: this.deps.parentSessionId } : {}),
			// A calendar rule without a zone keeps the routine's saved zone, or follows the authoring session's wall clock.
			// A watch condition is admitted by the session before it is saved, so only what it may watch is stored.
			schedule:
				authored.kind === "calendar" && authored.timeZone === undefined
					? { ...authored, timeZone: hostTimeZone() }
					: authored.kind === "event" && authored.source === "watch"
						? {
								...authored,
								condition: this.deps.admitWatch(parseWatchCondition(authored.condition), extras.worker),
							}
						: authored,
			enabled: extras.enabled,
			nowMs: this.deps.now(),
			// A watch is decided by its monitor and the store, not by the session's host-event ledger: no anchor, no ledger.
			...(authored.kind === "event" && !watching ? { eventAnchor: this.deps.eventAnchor() } : {}),
			// A worker routine keeps the authority its runs use; a watch has no worker, so its worker preferences are not saved.
			...("intent" in save
				? {
						executionSnapshot: {
							parentSessionId: this.deps.parentSessionId,
							parentBranchAnchor: savedAt.leafId,
							savedIntent: save.intent,
							...(input.profileId === undefined ? {} : { profileId: input.profileId }),
						},
					}
				: extras.team
					? {}
					: { receiptOrigin: save.watchOrigin }),
			...(extras.expectedRevision === undefined
				? { createOnly: true }
				: { expectedRevision: extras.expectedRevision }),
			...(extras.toolAnsweredSources === undefined ? {} : { toolAnsweredSources: extras.toolAnsweredSources }),
			...(extras.armedBy === undefined ? {} : { armedBy: extras.armedBy }),
			...(extras.worker === undefined ? {} : { workerScope: extras.worker.scope }),
			// A watch wakes the session that saved it, stamped once at creation from this controller, never from the call's arguments.
			...(watching ? { wake: { kind: "session" as const, sessionId: this.deps.parentSessionId } } : {}),
			...(extras.intakeOrigin === undefined ? {} : { intakeOrigin: extras.intakeOrigin }),
			...(extras.requestGuard === undefined ? {} : { requestGuard: extras.requestGuard }),
		});
		const origin =
			extras.intakeOrigin !== undefined ? "intake" : extras.expectedRevision === undefined ? "create" : "update";
		harnessLog.info("routines", "a routine was saved", () => ({
			routineId: input.routineId,
			origin,
			schedule: input.schedule.kind,
			revision: saved.revision,
		}));
		return view(saved, this.deps.store, this.deps.awayHost());
	}

	/**
	 * What a tool save may do in the current run. Standing work is created, changed, restarted or run only on the owner's
	 * own words: a run a routine result, CI event or other host input opened cannot extend or re-trigger the automation
	 * that woke it. A wait the model arms for its own work is not a routine: the `watch` tool arms it in any turn
	 * (`core/watches/`). A watch saved here is the owner's, stamped with the owner sources it answers.
	 */
	private async authorizeToolAction(
		action: SessionClockCommand["action"],
		{ routineId, prompt, schedule }: RoutineToolInput,
		prior: RoutineDefinitionView | undefined,
		signal?: AbortSignal,
		targetBot?: string,
		targetTeam?: string,
	): Promise<{ toolAnsweredSources: readonly string[]; requestGuard?: () => void; armedBy?: RoutineArmAuthority }> {
		const sources = this.requireOwnerTurn();
		if (!targetBot && !targetTeam && !isSessionPromptSchedule(schedule)) {
			const watch = !prior && isWatchSchedule(schedule);
			return {
				toolAnsweredSources: sources,
				...(watch ? { armedBy: { kind: "owner" as const, sourceIds: sources.slice(-MAX_ARM_OWNER_SOURCES) } } : {}),
			};
		}
		if (prior?.origin?.endCondition) throw new Error("A routine with a reported end condition needs its worker.");
		const admission = await this.deps.admitSessionClock(
			{
				action,
				routineId,
				...(targetBot ? { targetBot } : {}),
				...(targetTeam ? { targetTeam } : {}),
				prompt,
				schedule,
				...(prior
					? {
							prior: {
								prompt: prior.prompt,
								schedule: routineScheduleInputOf(prior.schedule),
								...(prior.target.kind === "bot" ? { targetBot: prior.target.agentId } : {}),
								...(prior.target.kind === "team" ? { targetTeam: prior.target.teamId } : {}),
								revision: prior.revision,
								enabled: prior.enabled,
							},
						}
					: {}),
			},
			sources,
			signal,
		);
		const { sourceId } = admission;
		const requestGuard = () => {
			signal?.throwIfAborted();
			admission.guard();
			if (
				!prior &&
				this.deps.store
					.listRoutines()
					.some(
						(routine) =>
							routine.origin?.sourceId === sourceId &&
							routine.prompt === prompt &&
							(routine.target.kind === "session"
								? routine.target.parentSessionId === this.deps.parentSessionId
								: routine.target.kind === "bot"
									? routine.receiptOrigin?.sessionId === this.deps.parentSessionId
									: routine.target.kind === "team" &&
										!!routine.teamProjectCwd &&
										this.deps.servesProject?.(routine.teamProjectCwd) === true),
					)
			)
				throw new Error("This owner request already created a routine through automatic intake.");
			if (
				this.deps.isDisposed() ||
				!sources.includes(sourceId) ||
				!isDeepStrictEqual(this.deps.ownerTurnSources(), sources)
			)
				throw new Error("The owner request changed during session check admission.");
		};
		this.check(signal);
		requestGuard();
		if (prior) this.require(routineId, prior.revision);
		return {
			toolAnsweredSources: [sourceId],
			requestGuard,
			...(!prior && !targetBot && !targetTeam ? { armedBy: { kind: "owner" as const, sourceIds: [sourceId] } } : {}),
		};
	}

	/** The owner sources the current run answers; the owner's own words are what standing work waits for. */
	private requireOwnerTurn(): readonly string[] {
		const sources = this.deps.ownerTurnSources();
		if (sources.length === 0) {
			harnessLog.warn("routines", "a routine change was refused: the owner has not spoken in this turn");
			throw new Error(
				"The owner has not spoken in this turn (a result or event started it): create, update, resume, run, note and reset_progress need the owner's request. To wait on your own work, arm a watch with the watch tool, which works in any turn.",
			);
		}
		return sources;
	}

	private owns(routine: RoutineDefinitionView): boolean {
		return (
			(routine.target.kind === "session" && routine.target.parentSessionId === this.deps.parentSessionId) ||
			(routine.target.kind === "bot" &&
				routine.receiptOrigin?.sessionId === this.deps.parentSessionId &&
				(this.deps.canUseOrigin?.(routine.receiptOrigin) ?? true) &&
				!!routine.botProjectCwd &&
				this.deps.servesProject?.(routine.botProjectCwd) === true) ||
			(routine.target.kind === "team" &&
				(!routine.teamProjectCwd || this.deps.servesProject?.(routine.teamProjectCwd) === true))
		);
	}

	private require(routineId: string, revision: number): RoutineDefinitionView {
		const routine = this.requireOwned(routineId);
		if (routine.revision !== revision) throw new Error("Routine revision changed; read it before editing.");
		return routine;
	}

	private requireOwned(routineId: string): RoutineDefinitionView {
		const routine = this.deps.store.getRoutine(routineId);
		if (!routine || !this.owns(routine)) throw new Error("Routine is absent from this session.");
		return routine;
	}

	private check(signal?: AbortSignal): void {
		signal?.throwIfAborted();
		if (this.deps.isDisposed()) throw new Error("Routine session is disposed.");
		this.deps.store.reload();
	}
}
