/**
 * A parent session opened away: the worker execution context of a persisted parent whose session is not open in any
 * process, composed from paths and settings so a routine host can run that parent's saved routine runs.
 *
 * - The parent transcript is read only, through a read-only manager reopened when the file changes; every write the
 *   parent must see goes through the away write port (`createAwayParentWrites`), which records it on the attempt for the
 *   parent to import on open. Nothing here holds a session writer.
 * - The parent bundle is held with a lifetime lease (never claimed by a session) in the `away-host` role, so its stores
 *   are not reclaimed while the host runs, and the hold never counts as the parent's open session (it takes back no
 *   collaboration job).
 * - Every worker reads only inside the parent's directory (`workerReadRoot`), plus its own scratch directory.
 * - Model calls go through ONE ephemeral in-process `AgentSession` built by the public `createAgentSession` (in-memory
 *   manager, child session, no extensions, no tools, System One off): only its `runIsolatedCompletion` is used, so
 *   credentials resolve through the existing auth storage exactly as in every other session.
 * - Policy is the foreground's with System One off: no route judge, reviews or settlement ladder, an operation gate
 *   without an engine (the deterministic gates decide, as in a session with System One off), the branch's edge grants
 *   and model-pool policy, model exhaustion from the shared provider-admission store, and no memory.
 * - The worker controller runs only the parent's routine runs (`runsAttempt`, and `runsControlMessage` for a run's
 *   mailbox turn before its attempt exists): every other attempt, mailbox turn and reply of the parent stays durable
 *   for the parent. Terminal notices stay pending for the parent's own delivery.
 */

import { statSync } from "node:fs";
import type { Api, Model } from "@caupulican/pi-ai";
import {
	acquireSessionBundleLease,
	ownerOrchestrationHome,
	type SessionBundleLease,
	sessionBundleLeaseToken,
} from "../../kernel/session/session-bundle-lifecycle.ts";
import { type ReadonlySessionManager, SessionManager } from "../../kernel/session/session-manager.ts";
import type { IsolatedCompletionOptions, IsolatedCompletionResult } from "../../kernel/session-contracts.ts";
import { AwayParentWriteRefusal, createAwayParentWrites } from "../delegation/away-parent-writes.ts";
import { AWAY_DAY_BOUND_REFUSALS } from "../delegation/budget-reason-codes.ts";
import type { ParentExecutionSettingsSource } from "../delegation/parent-execution-context.ts";
import { openSessionOrchestrationCore, openSessionTaskStore } from "../delegation/session-orchestration-core.ts";
import { workerAgentMessageId } from "../delegation/worker-agent-control.ts";
import { WorkerDelegationController } from "../delegation/worker-delegation-controller.ts";
import { createWorkerEdgePolicy } from "../delegation/worker-edge-policy.ts";
import type { WorkerLifecycle } from "../delegation/worker-lifecycle.ts";
import { readGoalMailSpentUsd } from "../delegation/worker-mail-ledger.ts";
import { WorkerNotificationCoordinator } from "../delegation/worker-notification-coordinator.ts";
import { createAgentSessionViaPort, loadAwayResourcesViaPort } from "../execution/runtime-ports.ts";
import { SessionSemanticPlaneController } from "../execution/session-semantic-plane-controller.ts";
import { subscriptionAllowancePort } from "../fleet/capacity/allowance-room.ts";
import type { MachineFacts } from "../fleet/capacity/machine-room.ts";
import { awayFleetQueueKey, settleEarlierAwayFleetQueue } from "../fleet/fleet-queue-store.ts";
import { interfaceText } from "../language/interface-text.ts";
import {
	isModelInRouterPool,
	type RouterPoolState,
	resolveRouterCandidatePool,
} from "../model-router/candidate-pool.ts";
import { branchPoolPolicyReader, ModelPoolPolicyView } from "../model-router/owner-model-policy.ts";
import { isLocalOrManagedRouterModel } from "../model-router/tool-escalation.ts";
import { expiryFromRetryAfter, sharedExhaustions } from "../models/billing-failover-controller.ts";
import { ModelRegistry } from "../models/model-registry.ts";
import { resolveModelScopeWithDiagnostics, resolveSavedModel } from "../models/model-resolver.ts";
import { edgeRecordsOnBranch, sessionEdgeGrants, standingEdgeGrants } from "../orchestration/agent-session-edge.ts";
import { selectedTaskAttempt } from "../orchestration/attempt-ordering.ts";
import { followedOrchestrationHome, sessionHomeNow, sessionHomes } from "../orchestration/orchestration-homes.ts";
import { isMeteredSpend } from "../orchestration/risk-budget.ts";
import {
	ACTIVE_WORKER_ATTEMPT_STATUSES,
	type AttemptRuntimeState,
	attemptAwaitsDispatch,
	type TaskRuntimeProjection,
} from "../orchestration/task-runtime-state.ts";
import { verificationSubjectAttempt } from "../orchestration/verification-identity.ts";
import { openSubscriptionAllowance } from "../provider-admission/subscription-allowance.ts";
import { hostMetacognitionSettings } from "../settings/metacognition-settings.ts";
import type { SettingsManager } from "../settings/settings-manager.ts";
import { configFile } from "../storage/agent-paths.ts";
import { AuthStorage } from "../storage/auth-storage.ts";
import { createSessionOperationGate } from "../system-one/operation-gate-wiring.ts";
import type { TimerSource } from "../util/timer-port.ts";
import type { AwayMeteredRunHold, AwayMeteredRunRefusal } from "./away-metered-runs.ts";

export interface AwayParentContextInput {
	readonly agentDir: string;
	readonly parentSessionId: string;
	/** The parent's persisted transcript, from its routines' pinned origin. */
	readonly sessionFile: string;
	readonly timers: TimerSource;
	/** The machine facts this host's fleet reads (memory and heap); absent reads the real machine. */
	readonly machineFacts?: () => MachineFacts;
	/** The spend bound of one run away; every worker budget of this host is narrowed to it. */
	maxUsdPerRun(): number;
	/** The parent's routine runs this host may run: the dispatch keys of its away occurrences. */
	awayDispatchKeys(): ReadonlySet<string>;
	/**
	 * Reserves the run of this dispatch key on the away spend bound as a metered attempt of it starts
	 * (`reserveAwayMeteredRun`): a run admitted as a subscription run reserved nothing. Undefined: reserved; else why
	 * not (no room, charges on the bound that do not read, or a reservation not written).
	 */
	reserveMeteredRun(dispatchKey: string): AwayMeteredRunRefusal | undefined;
	/**
	 * Why the run of this dispatch key may not spend metered dollars now (`awayMeteredRunHold`); undefined when it may:
	 * it is charged as a metered run already, or the away day bound has room to reserve it. While it may not, its
	 * attempts are held off metered models (`runModelHold`).
	 */
	meteredRunHold(dispatchKey: string): AwayMeteredRunHold | undefined;
	/** The host's diagnostics: warnings, closing warnings and every write it cannot record. */
	report(message: string): void;
	/** Shared credential owners, when the caller already has them; otherwise built as the SDK builds them. */
	readonly authStorage?: AuthStorage;
	readonly modelRegistry?: ModelRegistry;
}

export interface AwayParentContext {
	readonly parentSessionId: string;
	readonly lifecycle: WorkerLifecycle;
	readonly workers: WorkerDelegationController;
	/** The token of this context's own hold on the parent bundle; every other live holder means the parent is open. */
	readonly holdToken: string;
	/** The registry this context's runs resolve and price their models in. */
	readonly modelRegistry: ModelRegistry;
	/** The parent transcript as last read; reopened when the file changed. */
	reader(): ReadonlySessionManager;
	/** Every orchestration ledger event this context records (worker admission, progress and terminals). */
	subscribeExecution(listener: () => void): () => void;
	/** Whether an attempt of a run this context runs is queued, leased or running: closing now would interrupt it. */
	hasLiveRun(): boolean;
	isClosed(): boolean;
	/** Stops worker execution, the ephemeral model-call session and the bundle hold. Idempotent. */
	close(): Promise<void>;
}

/** Why the parent cannot be opened away; reported once on its due routines, never thrown past the host. */
export class AwayParentUnavailable extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AwayParentUnavailable";
	}
}

/** The settings worker execution reads, narrowed to what a run away may do: no memory, no System One, its spend bound. */
function awaySettingsSource(settings: SettingsManager, maxUsdPerRun: () => number): ParentExecutionSettingsSource {
	return {
		subscribeChanges: (listener) => settings.subscribeChanges(listener),
		getCompactionSettings: () => settings.getCompactionSettings(),
		getEdgeSettings: () => settings.getEdgeSettings(),
		getFleetSettings: () => settings.getFleetSettings(),
		getProviderAdmissionSettings: () => settings.getProviderAdmissionSettings(),
		getMemoryRetrievalSettings: () => ({ ...settings.getMemoryRetrievalSettings(), enabled: false }),
		getModelCapabilitySettings: () => settings.getModelCapabilitySettings(),
		getModelFavorites: () => settings.getModelFavorites(),
		getModelRouterSettings: () => settings.getModelRouterSettings(),
		getProfileRegistry: () => settings.getProfileRegistry(),
		getProjectContextFiles: () => settings.getProjectContextFiles(),
		getSystemOneSettings: () => ({ ...settings.getSystemOneSettings(), enabled: false }),
		getToolkitScripts: () => settings.getToolkitScripts(),
		getWorkerAccountRouting: () => settings.getWorkerAccountRouting(),
		getWorkerOutcomeSettings: () => settings.getWorkerOutcomeSettings(),
		getWorkerDelegationSettings: () => {
			const configured = settings.getWorkerDelegationSettings();
			const perRun = maxUsdPerRun();
			return { ...configured, maxUsd: configured.maxUsd > 0 ? Math.min(configured.maxUsd, perRun) : perRun };
		},
		getWorkerModelPinPolicy: () => settings.getWorkerModelPinPolicy(),
		getWorkerThinkingPolicy: () => settings.getWorkerThinkingPolicy(),
		isProjectTrusted: () => settings.isProjectTrusted(),
	};
}

function fileStamp(path: string): string {
	const stat = statSync(path);
	return `${stat.size}:${stat.mtimeMs}`;
}

/**
 * Opens the parent away. Throws {@link AwayParentUnavailable} when its transcript cannot be read or is not this
 * parent's; any other failure releases what was acquired and propagates.
 */
export async function openAwayParentContext(input: AwayParentContextInput): Promise<AwayParentContext> {
	const { agentDir, parentSessionId, sessionFile } = input;
	// The away host opens one of the owner's closed sessions: its bundle lives in the owner's orchestration home, and a
	// session another home holds is not followed.
	const orchestrationHome = followedOrchestrationHome(
		sessionHomes(agentDir),
		ownerOrchestrationHome(agentDir),
		parentSessionId,
	);
	if (!orchestrationHome) throw new AwayParentUnavailable("it is held by another orchestration home.");
	// The parent's file is read, and the run's model-call vehicle kept, in the parent's own roots.
	const roots = { agentDir, orchestrationHome };
	let current: { reader: ReadonlySessionManager; stamp: string };
	try {
		const stamp = fileStamp(sessionFile);
		current = { reader: SessionManager.openReadOnly(sessionFile, roots), stamp };
	} catch (error) {
		throw new AwayParentUnavailable(
			`its session file cannot be read (${error instanceof Error ? error.message : String(error)}).`,
		);
	}
	if (current.reader.getSessionId() !== parentSessionId)
		throw new AwayParentUnavailable("its pinned session file belongs to another session.");
	const cwd = current.reader.getCwd();
	const readerNow = (): ReadonlySessionManager => {
		let stamp: string;
		try {
			stamp = fileStamp(sessionFile);
		} catch {
			return current.reader;
		}
		if (stamp === current.stamp) return current.reader;
		try {
			current = { reader: SessionManager.openReadOnly(sessionFile, roots), stamp };
		} catch (error) {
			// A file caught mid-replacement is read again on its next change; the last whole read stays current.
			input.report(
				`The parent transcript could not be read again: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		return current.reader;
	};

	const hold: SessionBundleLease = acquireSessionBundleLease(orchestrationHome, parentSessionId, {
		role: "away-host",
		homeNow: () => sessionHomeNow(roots, sessionFile, parentSessionId),
	});
	const holdToken = sessionBundleLeaseToken(hold);
	let ephemeral:
		| {
				readonly model: Model<Api> | undefined;
				runIsolatedCompletion(options: IsolatedCompletionOptions): Promise<IsolatedCompletionResult>;
				disposeAndWait(): Promise<void>;
		  }
		| undefined;
	let closed = false;
	try {
		const authStorage = input.authStorage ?? AuthStorage.create(configFile(agentDir, "auth.json"));
		const modelRegistry =
			input.modelRegistry ?? ModelRegistry.create(authStorage, configFile(agentDir, "models.json"));
		const { settingsManager: settings, resourceLoader } = await loadAwayResourcesViaPort<SettingsManager>(
			cwd,
			agentDir,
			"parent",
		);

		// The parent's own model, restored as the SDK restores a session's model.
		const savedModel = current.reader.buildSessionContext().model;
		const { model: restored, error } = resolveSavedModel(savedModel?.provider, savedModel?.modelId, modelRegistry);
		if (error) throw new AwayParentUnavailable(error);
		const parentModel = restored && modelRegistry.hasConfiguredAuth(restored) ? restored : undefined;

		// Validate the owner's scope before creating an ephemeral session with its own defaults.
		const patterns = settings.getEnabledModels();
		let routerPool: RouterPoolState | undefined;
		if (patterns !== undefined) {
			const scope = await resolveModelScopeWithDiagnostics(patterns, modelRegistry);
			for (const diagnostic of scope.diagnostics) {
				if (diagnostic.type === "error") throw new AwayParentUnavailable(diagnostic.message);
				input.report(diagnostic.message);
			}
			routerPool = { source: "enabled_models", models: scope.scopedModels.map((scoped) => scoped.model) };
		}

		// The model-call vehicle: its own settings and minimal loader, so building it changes nothing this context reads.
		ephemeral = (
			await createAgentSessionViaPort<
				Record<string, unknown>,
				{
					session: {
						readonly model: Model<Api> | undefined;
						runIsolatedCompletion(options: IsolatedCompletionOptions): Promise<IsolatedCompletionResult>;
						disposeAndWait(): Promise<void>;
					};
				}
			>({
				cwd,
				agentDir,
				authStorage,
				modelRegistry,
				...(await loadAwayResourcesViaPort<SettingsManager>(cwd, agentDir, "vehicle")),
				sessionManager: SessionManager.inMemory(roots, cwd),
				standing: { kind: "vehicle" },
				disableSystemOne: true,
				noTools: "all",
				...(parentModel ? { model: parentModel } : {}),
				timers: input.timers,
				machineFacts: input.machineFacts,
				onClosingWarnings: (warnings: string[]) => {
					for (const warning of warnings) input.report(warning);
				},
			})
		).session;
		const modelCalls = ephemeral;

		const isAllocatable = (model: Model<Api>): boolean =>
			!settings.getModelRouterSettings().enabled ||
			isModelInRouterPool(
				resolveRouterCandidatePool(routerPool, modelRegistry, {
					favorites: settings.getModelFavorites(),
					isRuntimeDisabled: (runtime) => !settings.isLocalRuntimeEnabled(runtime),
				}),
				model,
			);

		const exhausted = sharedExhaustions(agentDir, input.timers);
		// A run's subscription is held by its usage windows, as in the session: its workers wait at the fleet's line.
		const allowance = openSubscriptionAllowance({ modelRegistry, timers: input.timers }, () => undefined);
		// The same grants the session reads: a standing-only read is the owner's typed grants and `edge.thirdPartyAllow`.
		const edgeGrantDeps = {
			getEdgeRecords: () => edgeRecordsOnBranch(readerNow()),
			getSettingsAllow: () => settings.getEdgeSettings().allow,
			getThirdPartySettingsAllow: () => settings.getEdgeSettings().thirdPartyAllow,
		};
		const getEdgeGrants = (standingOnly?: boolean) =>
			standingOnly ? standingEdgeGrants(edgeGrantDeps) : sessionEdgeGrants(edgeGrantDeps);
		const operationGate = createSessionOperationGate({
			getEngine: () => undefined,
			// Never read without an engine; a run away carries no owner request.
			getRequest: () => "",
			getTurnKey: () => "away",
			notify: (message) => input.report(message),
			getCwd: () => cwd,
			getSessionId: () => parentSessionId,
			getLedger: () => undefined,
			getEdgeGrants,
		});
		const modelPolicy = new ModelPoolPolicyView(
			{
				isSubscription: (model) => modelRegistry.isUsingSubscription(model),
				isLocal: (model) => isLocalOrManagedRouterModel(model),
			},
			branchPoolPolicyReader(() => readerNow()),
		);

		const { store, lifecycle, now } = openSessionOrchestrationCore(
			openSessionTaskStore({
				orchestrationHome,
				sessionId: parentSessionId,
				timers: input.timers,
				settings,
			}),
		);
		const writes = createAwayParentWrites({
			getRuntime: () => lifecycle.ledger.runtime,
			getAgentDir: () => agentDir,
			getParentSessionId: () => parentSessionId,
			now,
			report: (message) => input.report(message),
		});
		// Every terminal stays pending in the durable outbox: the parent's own coordinator delivers it when it opens.
		const notifications = new WorkerNotificationCoordinator({
			timers: input.timers.port("worker-notification"),
			getWorkerRecords: () => lifecycle.getAllRecords(),
			emitStatus: () => {},
			deliveryOwner: () => "separate",
			notify: (records) => writes.notifyWorkerTerminalHandoff(records),
			warn: (message) => input.report(message),
			markDurableDelivered: () => {},
		});
		// The routine run a worker control message dispatches. The keys are read at each call, so a run marked dispatching
		// a moment ago is already this host's, and so is its mailbox turn before any attempt carries it.
		const awayRunKeyOf = (controlMessageId: string | undefined): string | undefined => {
			if (controlMessageId === undefined) return undefined;
			for (const dispatchKey of input.awayDispatchKeys())
				if (workerAgentMessageId(parentSessionId, dispatchKey) === controlMessageId) return dispatchKey;
			return undefined;
		};
		// The routine run an attempt serves: its own dispatch, or for a verifier its subject's.
		const awayRunKey = (attempt: AttemptRuntimeState, snapshot: TaskRuntimeProjection): string | undefined => {
			const task = snapshot.tasks[attempt.taskId]?.task;
			const subject = task?.verificationOfTaskId ? verificationSubjectAttempt(snapshot, task) : attempt;
			return awayRunKeyOf(subject?.dispatch.controlMessageId);
		};
		const runsAttempt = (attempt: AttemptRuntimeState, snapshot: TaskRuntimeProjection): boolean =>
			awayRunKey(attempt, snapshot) !== undefined;
		// One run's subject, retries and verifier share the run's spend bound, as the away spend gate reserves it.
		const runCostBound = (attempt: AttemptRuntimeState, snapshot: TaskRuntimeProjection, metered: boolean) => {
			const runId = awayRunKey(attempt, snapshot);
			if (runId === undefined) return undefined;
			const includes = (candidate: AttemptRuntimeState) => awayRunKey(candidate, snapshot) === runId;
			// A metered attempt's run is reserved on the away day bound before it spends (a subscription run that failed over
			// is reserved here; `runModelHold` keeps it off metered models while there is no room). Room gone since its model
			// was resolved refuses its metered requests under a zero bound of the day bound's own, which names it and leaves
			// the run's bound as it was for an attempt that starts once room returns; a day bound whose charges do not read,
			// or a reservation that could not be written, refuses them under one of its own, which names that cause.
			const refused = metered ? input.reserveMeteredRun(runId) : undefined;
			if (refused !== undefined) return { ...AWAY_DAY_BOUND_REFUSALS[refused](runId), maxCostUsd: 0, includes };
			// A run away holds its metered spend to its bound; a metered attempt on a model with no price is refused.
			return { runId, maxCostUsd: input.maxUsdPerRun(), includes };
		};
		// A run admitted reserving nothing is held off metered models while the away day bound has no room for it, or its
		// charges do not read, so a failover does not move it there: it waits on its own model for the usage reset.
		const runModelHold = (attempt: AttemptRuntimeState, snapshot: TaskRuntimeProjection, model: Model<Api>) => {
			const runId = awayRunKey(attempt, snapshot);
			if (runId === undefined || !isMeteredSpend(model, modelRegistry)) return undefined;
			const hold = input.meteredRunHold(runId);
			if (hold === undefined) return undefined;
			return hold === "unread" ? ("away_day_spend_bound_unread" as const) : ("away_day_spend_bound_full" as const);
		};
		const settingsSource = awaySettingsSource(settings, () => input.maxUsdPerRun());
		// An away parent can record deterministic decisions without binding a semantic engine.
		const diagnostics = new SessionSemanticPlaneController({
			agentDirForLedger: agentDir,
			isDisposed: () => closed,
			getSessionManager: readerNow,
			getSystemOneSettings: () => ({ enabled: false }),
		});
		// The file an earlier build named this controller's fleet queue metadata by is its own only when its ledger claims
		// every entry: an attempt of that lane its dispatch starts or resumes (the attempt its dispatch token names), with
		// the entry's flow.
		const asideFleetQueue = settleEarlierAwayFleetQueue(
			orchestrationHome,
			parentSessionId,
			(entry) => {
				const flow = lifecycle.getLaneFlow(entry.id);
				return (
					attemptAwaitsDispatch(selectedTaskAttempt(lifecycle.getTaskRuntimeSnapshot(), entry.id)) &&
					flow?.objectiveId === entry.objectiveId &&
					flow.subtreeId === entry.subtreeId
				);
			},
			now(),
		);
		if (asideFleetQueue !== undefined) input.report(interfaceText().sessions.awayFleetQueueSetAside(asideFleetQueue));
		const workers = new WorkerDelegationController(
			{
				...writes,
				metacognition: {
					getSessionId: () => parentSessionId,
					getSettings: () => hostMetacognitionSettings(settings),
					getLedger: () => diagnostics.getDecisionLedger(),
					isDisposed: () => closed,
				},
				isDisposed: () => closed,
				getSessionId: () => parentSessionId,
				getCwd: () => cwd,
				getAgentDir: () => agentDir,
				getOrchestrationHome: () => orchestrationHome,
				getSessionManager: () => readerNow(),
				getSettingsManager: () => settingsSource,
				getResourceLoader: () => resourceLoader,
				getModelRegistry: () => modelRegistry,
				getTimers: () => input.timers,
				readMachine: input.machineFacts,
				fleetAllowance: subscriptionAllowancePort(() => allowance),
				modelUnusableCause: (model) =>
					exhausted.isExhausted(`${model.provider}/${model.id}`) ? "model_quota_exhausted" : undefined,
				markModelExhausted: (model, retryAfterMs) =>
					exhausted.markExhausted(
						`${model.provider}/${model.id}`,
						expiryFromRetryAfter(retryAfterMs, exhausted.now()),
					),
				// System One is off away: no route judge, reviews or settlement, and no fitness gate.
				isSystemOneEnabled: () => false,
				// Its parent is the root, which lends memory reads; a run that reads it waits for its session (below).
				servesLaneMemory: () => true,
				createLaneMemoryBroker: () => {
					throw new AwayParentWriteRefusal(
						"A parent opened away has no memory: a run that needs it waits for its session.",
					);
				},
				runIsolatedCompletion: (options) => modelCalls.runIsolatedCompletion(options),
				...createWorkerEdgePolicy({
					getEdgeGrants,
					getOperationGate: () => operationGate,
					getModelPolicy: () => modelPolicy,
					isAllocatable,
					// The delivery binding is owner-word state of the open session; a run away commits nothing.
					localCommitBranch: () => undefined,
				}),
				runsAttempt,
				runsControlMessage: (controlMessageId) => awayRunKeyOf(controlMessageId) !== undefined,
				runCostBound,
				runModelHold,
				workerReadRoot: () => cwd,
				// The parent opened away is the owner's session: it lends its workers the owner's reach, bounded by the read root.
				workerCeiling: () => "unbounded",
				getModel: () => parentModel ?? modelCalls.model,
				isDelegateToolActive: () => true,
				getCapabilityEnvelope: () => undefined,
				getGoalStateSnapshot: () => undefined,
				// The parent may open while this host still runs: each keeps its own fleet queue metadata.
				fleetQueueKey: awayFleetQueueKey(parentSessionId),
				// The parent's own record of its goals' mail, read as it is now: the parent may record more while this runs. This
				// host reads no message another turn would read (`runsControlMessage`), so no bot's reply: it tells no read.
				workerMail: {
					goalSpentUsd: (objectiveId) => readGoalMailSpentUsd(sessionFile, parentSessionId, objectiveId),
				},
			},
			notifications,
			lifecycle,
		);
		const vehicle = ephemeral;
		return {
			parentSessionId,
			lifecycle,
			workers,
			holdToken,
			modelRegistry,
			reader: () => readerNow(),
			subscribeExecution: (listener) => store.subscribe(() => listener()),
			hasLiveRun: () => {
				const snapshot = lifecycle.getTaskRuntimeSnapshot();
				return Object.values(snapshot.attempts).some(
					(attempt) => ACTIVE_WORKER_ATTEMPT_STATUSES.has(attempt.status) && runsAttempt(attempt, snapshot),
				);
			},
			isClosed: () => closed,
			close: async () => {
				if (closed) return;
				closed = true;
				const failures: unknown[] = [];
				for (const step of [
					() => workers.abort(),
					async () => diagnostics.closeDecisionLedger(),
					async () => notifications.dispose(),
					() => vehicle.disposeAndWait(),
					async () => hold.release(),
				]) {
					try {
						await step();
					} catch (error) {
						failures.push(error);
					}
				}
				if (failures.length > 0)
					throw new AggregateError(failures, "The parent opened away did not close cleanly.");
			},
		};
	} catch (error) {
		closed = true;
		try {
			await ephemeral?.disposeAndWait();
		} finally {
			hold.release();
		}
		throw error;
	}
}
