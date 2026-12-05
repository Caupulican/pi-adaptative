/** Root-session channel coordinator: providers, admission, turn routing, and outbox-backed replies/drafts. */

import { harnessLog } from "../../kernel/harness-log.ts";
import { claimThenEffect } from "../../kernel/outbox.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import { channelsDir } from "../agent-paths.ts";
import type { SendUserMessageOptions } from "../extensions/types.ts";
import {
	type ChannelMessage,
	type ChannelProvider,
	GatewayRegistry,
	type JobSchedulerProvider,
} from "../gateways/channel-provider.ts";
import {
	type HarnessNoticeKind,
	type HarnessNoticeObservation,
	transcriptKeepsNotices,
	wordedNotice,
} from "../harness-notice.ts";
import { englishText, interfaceText } from "../language/interface-text.ts";
import { hasMaskableSecretText } from "../security/secret-text.ts";
import { branchHoldsTurnRef } from "../turn-origin.ts";
import { SYSTEM_TIMER_PORT, type TimerPort } from "../util/timer-port.ts";
import { type AwayChannelServing, awayHostUnmetered } from "./away-channels.ts";
import {
	type BatchBranchSource,
	type BatchOutcome,
	createOwnerMeteredMoveGate,
	meteredSpendUsd,
	ownerUnansweredNotice,
	settleOwnerReplyUsd,
} from "./batch-outcome.ts";
import { settleChannelDraft } from "./channel-draft-send.ts";
import {
	type ChannelBatchRecord,
	type ChannelDraftRecord,
	ChannelJournal,
	type ChannelJournalState,
	type ChannelPendingMessage,
	type ChannelPendingOwnerControl,
	channelDayUsage,
	digest,
	isDraftOpen,
} from "./channel-journal.ts";
import {
	admitInboundChannelMessage,
	adoptSessionChannelRecovery,
	applyChannelStartOutcome,
	applyChannelStatusUpdate,
	batchMayAnswer,
	checkHeldControlWake,
	collectChannelStates,
	deleteLiveHolder,
	enqueueInboundOwnerControl,
	isChannelHeldAgainst,
	isChannelServedElsewhere,
	isPreemptedHostBusy,
	observeChannelDraftNotice,
	observeChannelGapNotice,
	observeOwnerUnansweredNotice,
	observeUnknownChannelSender,
	offerHolds,
	offerOwnerChannelBatch,
	offerThirdPartyChannelBatch,
	parseInboundChannelEvent,
	pickWaitingChannelBatch,
	producerLive,
	readChannelReply,
	recordIgnoredInboundEvent,
	refreshChannelTaskAuthority,
	sendInFlight,
	sessionLive,
	setLocalChannelSession,
	syncBuiltInChannels,
	takeChannelHold,
	tellChannelUntold,
	throwFullChannelJournal,
	updateChannelRuntimeState,
} from "./channel-message.ts";
import {
	applyBatchSettlement,
	buildAcceptedBatch,
	buildAndSettleDraft,
	channelJournalWakeAt,
	clearOfferedBatchMarks,
	collectChannelJournalSummaries,
	computeOwnerBoundPush,
	expireUnofferedPending,
	formatDraftFailureReason,
	hasPendingLateOwnerBatch,
	ownerAnswerDraftReason,
	peekNextDeferredOwnerControl,
	projectChannelDraftViews,
	projectHeldSenderViews,
	readHeldPendingOwnerControl,
	reconcileDeadAndLandedAcceptedBatches,
	reconcileLandedOfferedBatches,
	recordAcceptedChannelBatch,
	recordPendingOwnerControl,
	resolveReplySendPlan,
	sessionHoldsTurnRef,
	settleClosedChannelBatches,
	superviseRecoverableOwnerBatches,
	thirdPartyAnswerDraftReason,
} from "./channel-outbox-helpers.ts";
import {
	type ChannelPolicyResolution,
	explicitChannels,
	hasExplicitChannelPolicy,
	isValidChannelName,
	type ResolvedChannelPolicy,
} from "./channel-policy.ts";
import { channelSendDisposition } from "./channel-transport.ts";
import type {
	ChannelDraftView,
	ChannelHeldSenderView,
	ChannelJournalSummary,
	ChannelRuntimeState,
	ChannelStateView,
} from "./channel-views.ts";
import {
	buildApprovalBatchRecord,
	type ChannelRetryBackoff,
	clearNoticeOnlyChannelRetry,
	clearSessionUnbufferedReplyFences,
	collectRetainedRecoveryChannels,
	computeNextChannelWakeAt,
	deliverChannelOwnerTurn,
	drainChannelPendingControls,
	type ExpectedChannelHolder,
	fencedControlDigests,
	fencedControlWakeAt,
	hasForeignLiveAcceptedBatch,
	hasUnbackedRecovery,
	isChannelBackedOff,
	matchesHolder,
	pruneSettledUnheldRetries,
	recordChannelRetry,
	scanUnattemptedActiveControls,
	seedAttemptedControlDigests,
	trackPendingApprovalCallback,
	unregisterSessionRecovery,
} from "./control-fence-store.ts";
import {
	type ChannelCustodyState,
	cancelPendingHolderRelease,
	controlRecoveryDir,
	flushControlRecovery,
	handoffControlRecovery,
	hasControlRecoveryFor,
	hasOrphanedRecoveryForSession,
	mergeControlRecovery,
	orphanedReplyDigestsForChannel,
	type PendingControlRecovery,
	type PendingControlRollback,
	type PendingDecisionReply,
	parkChannelControlRecovery,
	releaseChannelHold,
} from "./control-recovery-store.ts";
import { JournalDirWatch } from "./journal-dir-watch.ts";
import {
	listedOwnerDigests,
	ownerAdmission,
	ownerAuthority,
	ownerChannelWired,
	ownerDollarsApply,
	ownerLiveCheck,
	ownerRoom,
	ownerSenderDigest,
	policyFingerprint,
	readOwnerQuota,
	senderListed,
	turnUsageHold,
} from "./owner-channel.ts";
import type {
	OwnerChannelControl,
	OwnerChannelOrigin,
	OwnerChannelStop,
	OwnerDraftView,
	OwnerQuotaAllowance,
	SessionChannelsOwnerDeps,
} from "./owner-channel-types.ts";
import {
	buildPendingOwnerControl,
	deliverOwnerApprovalBatch,
	deliverPendingControlReply,
	deliverTaskAdmissionReply,
	hasAnyUnattemptedDueControl,
	isOwnerSenderAuthorized,
	parseOwnerControl,
	presentHeldChannelDraft,
	recordAndDeliverControlReply,
	runDraftOwnerControl,
	runStatusOwnerControl,
	runStopOwnerControl,
	sendOwnerControlReply,
	syncOwnerAuthorityNotice,
} from "./owner-control.ts";
import { hasOwedLateAnswer, type LateAnswerPass, routeLateAnswers } from "./owner-late-answers.ts";
import { OwnerMeteredMoves, type OwnerMoveRun } from "./owner-metered-moves.ts";
import {
	channelCapWords,
	nameableSenderId,
	ownerRefusalWords,
	ownerStopPush,
	type Worded,
} from "./owner-notice-text.ts";
import { OwnerPush } from "./owner-push.ts";
import type { OwnerTaskPort } from "./owner-task.ts";
import {
	admitOwnerConversation,
	drainTaskControls,
	type TaskAdmission,
	takeTaskChannel,
} from "./owner-task-controls.ts";
import { OwnerWaitingNotices } from "./owner-waiting-notices.ts";
import { sendReplyParts } from "./reply-parts.ts";

/** Pending drafts per channel; past it the channel delivers nothing new until the owner sends or dismisses some. */
const MAX_PENDING_DRAFTS = 32;
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Sessions of this process serving channels: a channel one of them gives up is offered to the others at once. */
const startedSessions = new Set<SessionChannels>();

/** What the delivery pass found in the journal for this session. */
type DeliveryPick =
	| { readonly kind: "not_holder" | "busy" | "idle" }
	/** `worded`: the cap in each catalogue's words (a third party's bounds, the owner pool's), `cap` its English. */
	| { readonly kind: "capped"; readonly cap: string; readonly worded: Worded }
	| {
			readonly kind: "deliver";
			readonly batch: readonly ChannelPendingMessage[];
			readonly batchId: string;
			readonly owner: boolean;
	  };
/** An owner turn this session offered or runs: its `live` closure, its spend observer, whether it was stopped. */
interface OwnerRun extends OwnerMoveRun {
	readonly ownerSessionId?: string;
	readonly live: () => boolean;
	accepted: boolean;
	stopped: false | OwnerChannelStop;
	unobserve?: () => void;
}

/** What a session exposes: a deployment wrapper registers providers and reads their states; it never starts them. */
export type SessionChannelsView = Pick<SessionChannels, "registerChannel" | "registerScheduler" | "getStates">;

export interface SessionChannelsDeps extends SessionChannelsOwnerDeps, Pick<BatchBranchSource, "getModelRegistry"> {
	readonly ownerTasks?: OwnerTaskPort;
	getAgentDir(): string;
	getSessionManager(): SessionManager;
	/** Where owner turns run when not in this session (the daemon's phone session); this session's own when omitted. */
	getOwnerSessionManager?(): Pick<SessionManager, "getBranch"> & Partial<Pick<SessionManager, "getSessionId">>;
	getChannelPolicies(): ReadonlyMap<string, ChannelPolicyResolution>;
	subscribeSettings(listener: () => void): () => void;
	subscribeForegroundActivity(listener: () => void): () => void;
	isForegroundBusy(): boolean;
	sendUserMessage(text: string, options: SendUserMessageOptions): Promise<void>;
	/** Whether the owner is told (`HarnessNoticeController.observe`); `onLost` fires once if dropped unsaved. */
	observeNotice(
		kind: HarnessNoticeKind,
		read: () => HarnessNoticeObservation | undefined,
		onLost?: () => void,
	): boolean;
	warn(message: string): void;
	isDisposed(): boolean;
	servesChannels(): boolean;
	/** Rebuild the session's tools: the release tool is offered only while a channel has an explicit policy. */
	refreshTools?(): void;
	now?(): number;
	/** The schedule clock a shipped polling transport waits on (`channel-poll`); the system clock when omitted. */
	timers?: TimerPort;
	/** The clock of the one expiry alarm (`channel-expiry`); the system clock when omitted. */
	wakeTimers?: TimerPort;
	/** Set for the daemon's host while no open session serves; tracks away marks and spend bounds. */
	away?: AwayChannelServing;
}

interface ChannelRuntime {
	state: ChannelRuntimeState;
	detail?: string;
	/** This session recorded itself as the channel's serving session. */
	holding: boolean;
	/** A batch handed to `sendUserMessage` whose acceptance is not known yet. */
	offering: boolean;
	/** Why the started provider reported it receives nothing, until it reports it is connected again. */
	connection?: string;
	/** The daemon's host yielded the channel to an open session and still routes the batches it accepted. */
	draining?: boolean;
	/** True after this session yielded custody to another live holder; cleared on fresh acquisition. */
	yielded?: boolean;
	/** Exact `state.holder.gen` token captured when this session acquired custody. */
	holderGen?: string;
}

export class SessionChannels {
	private readonly deps: SessionChannelsDeps;
	private readonly registry: GatewayRegistry;
	private readonly runtimes = new Map<string, ChannelRuntime>();
	private readonly journals = new Map<string, ChannelJournal>();
	private readonly unsubscribes: (() => void)[] = [];
	private started = false;
	/** When the daemon's host started serving: it reports to the daemon the gaps it sees from then on. */
	private startedAt = 0;
	/** Set while a record waits to be told until the session's transcript keeps a notice: its next saved entry. */
	private transcriptWait: (() => void) | undefined;
	private routing = false;
	private rerun = false;
	private drainQueued = false;
	/** Whether a channel had an explicit policy when the tools were last built for it. */
	private toolsOfferRelease = false;
	/** Shipped transports this session registered, by channel name. */
	private readonly builtIns = new Map<string, ChannelProvider>();
	/** Names a deployment wrapper registered: its provider wins over a shipped one. */
	private readonly wrapperNames = new Set<string>();
	/** Per channel taken over from the daemon's host: that host's session, whose last turns still write drafts. */
	private readonly followed = new Map<string, string>();
	/** Watch on the journal directory for open sessions; daemon hosts use their own watch (`away-channel-host.ts`). */
	private readonly dirWatch = new JournalDirWatch({
		dir: () => channelsDir(this.deps.getAgentDir()),
		extraDirs: () => [controlRecoveryDir(this.deps.getAgentDir())],
		onChange: () => this.journalChanged(),
		onFailure: (reason) =>
			this.deps.warn(
				`Channels: the journal directory cannot be watched (${reason}); a channel another session gives up is taken at the next settings change, and what the daemon left is told at this session's next channel pass (its next turn, message or settings change).`,
			),
	});
	/** Updates to the owner's chats (`owner-push.ts`); pushes nothing without owner authority and the wiring. */
	readonly ownerPush: OwnerPush;
	/** The notices of the calls that wait on the owner in the session hosting their work (`owner-waiting-notices.ts`). */
	private readonly waitingNotices: OwnerWaitingNotices;
	/** Owner turns this session offered or runs, by batch id (`ref`). */
	private readonly ownerRuns = new Map<string, OwnerRun>();
	private readonly runningControls = new Set<string>();
	private readonly pendingApprovalDigests = new Map<string, Set<string>>();
	private readonly ownedBatchGens = new Set<string>();
	/** The owner pool's hold on the owner session's moves to metered models, while this session serves. */
	private readonly ownerMoves: OwnerMeteredMoves;
	/** The held-draft subscription and the control handle it is on. */
	private draftSubscription: { readonly control: OwnerChannelControl; readonly unsubscribe: () => void } | undefined;
	/** The owner-authority notice each channel shows now (`ownerNotice`), so an unchanged state observes nothing. */
	private readonly ownerNotices = new Map<string, string>();
	/** The one alarm for the earliest time a held item expires or a bound lifts (`armWake`); none while nothing is due. */
	private wake: { readonly at: number; readonly handle: unknown } | undefined;
	/** Bounded retry backoff in ms when a work() pass or channel throws; resets on a clean pass. */
	private workRetryMs = 1_000;
	/** Next scheduled retry deadline for faulted channels; preserved across unrelated events until cleared or fired. */
	private workRetryAt: number | undefined;
	/** True when a channel `admit` faulted on journal read and needs `refreshChannels()` once the wake fires. */
	private admitRetryNeeded = false;
	/** Claimed control-reply rollbacks deferred after a journal write failure, keyed by `channel:eventDigest`. */
	private readonly pendingControlRollbacks = new Map<string, PendingControlRollback>();
	/** Deferred approval/lapse control replies whose journal write failed asynchronously, keyed by `channel:eventDigest`. */
	private readonly pendingDecisionReplies = new Map<string, PendingDecisionReply>();
	/** Channels whose `.recovery.json` sidecar has been adopted and remains unlinked only after flush completes. */
	private readonly persistedRecoveryChannels = new Set<string>();
	/** Per-channel exponential fault backoff (`1s -> 2s -> ... -> 60s`), isolated from healthy channels. */
	private readonly channelRetries = new Map<string, ChannelRetryBackoff>();
	/** The cause the last reading of the subscription's usage failed with, told once (`ownerQuota`); none after one read. */
	private usageUnreadTold: string | undefined;

	constructor(deps: SessionChannelsDeps) {
		this.deps = deps;
		const checkJournalCustody = (name: string, expected?: ExpectedChannelHolder): "held" | "not_held" | "fault" => {
			if (!this.runtimes.get(name)?.holding) return "not_held";
			try {
				return this.holdsJournal(name, expected) ? "held" : "not_held";
			} catch {
				return "fault";
			}
		};
		const checkCustody = (name: string, expected?: ExpectedChannelHolder): "held" | "not_held" | "fault" => {
			const state = this.runtimes.get(name)?.state;
			return state === "armed" || state === "capped" ? checkJournalCustody(name, expected) : "not_held";
		};
		this.ownerPush = new OwnerPush({
			journal: (name) => this.journal(name),
			provider: (name) => this.registry.getChannel(name),
			ownerPolicy: (name) => this.ownerPolicy(name),
			ownerChannels: () => [...deps.getChannelPolicies().keys()].filter((name) => this.ownerPolicy(name)),
			checkCustody,
			checkJournalCustody,
			serves: (name, expected) => checkCustody(name, expected) === "held",
			expectedHolder: (name) => (this.runtimes.get(name)?.holding ? this.expectedHolder(name) : undefined),
			isProducerLive: (sid, pid, gen) => producerLive(sid, pid, gen),
			onRetryScheduled: () => this.scheduleWork(),
			now: () => this.now(),
			warn: (message) => deps.warn(message),
			onFault: (name) => this.armFaultWake(name, "notice"),
		});
		this.waitingNotices = new OwnerWaitingNotices({
			push: this.ownerPush,
			waiting: () => deps.ownerControl?.()?.waiting(),
			timers: deps.wakeTimers ?? SYSTEM_TIMER_PORT,
			warn: (message) => deps.warn(message),
		});
		this.ownerMoves = new OwnerMeteredMoves({
			runs: this.ownerRuns,
			policy: (name) => this.policy(name),
			journal: (name) => this.journal(name),
			sessionId: () => this.sessionId(),
			started: (ref) => this.deps.ownerDelivery?.holdsForeground(ref) === true,
			now: () => this.now(),
			warn: (message) => deps.warn(message),
		});
		this.registry = new GatewayRegistry({
			onDiagnostic: (message) => deps.warn(message),
			admitChannel: (name) => this.admit(name),
			onChannelStarting: (name) => {
				const rt = this.started ? this.runtime(name) : undefined;
				if (!rt || (rt.state === "suspended" && rt.connection !== undefined)) return;
				if (rt.state !== "armed" && rt.state !== "capped" && rt.state !== "starting")
					this.setState(name, "starting");
			},
			onChannelStart: (name, outcome, reason) => {
				if (!this.started) return;
				applyChannelStartOutcome(
					this.runtime(name),
					this.registry.getChannel(name),
					outcome,
					reason,
					(s, d) => this.setState(name, s, d),
					() => this.scheduleWork(),
				);
				if (outcome !== "fulfilled" && this.runtime(name).holding) this.scheduleWork();
			},
			onChannelStatus: (name, status) => {
				if (this.started)
					applyChannelStatusUpdate(
						this.runtime(name),
						status,
						(s, d) => this.setState(name, s, d),
						() => this.scheduleWork(),
					);
			},
		});
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	/** The session this serves channels for: the id the journal records it by. */
	sessionId(): string {
		return this.deps.getSessionManager().getSessionId();
	}

	private journal(name: string): ChannelJournal {
		let journal = this.journals.get(name);
		if (!journal) {
			journal = new ChannelJournal(this.deps.getAgentDir(), name);
			this.journals.set(name, journal);
		}
		return journal;
	}

	private runtime(name: string): ChannelRuntime {
		let runtime = this.runtimes.get(name);
		if (!runtime) {
			runtime = { state: "stopped", holding: false, offering: false };
			this.runtimes.set(name, runtime);
		}
		return runtime;
	}

	private policy(name: string): ResolvedChannelPolicy | undefined {
		const resolution = this.deps.getChannelPolicies().get(name);
		return resolution?.kind === "policy" && resolution.policy.mode === "explicit" ? resolution.policy : undefined;
	}

	/** The channel's policy while it carries owner authority in this session: wired, shipped, platform ids, listed. */
	private ownerPolicy(name: string): ResolvedChannelPolicy | undefined {
		if (!this.started || !ownerChannelWired(this.deps)) return undefined;
		const policy = this.policy(name);
		return policy && ownerAuthority(this.registry.getChannel(name), policy) ? policy : undefined;
	}

	/** Engaged, or not known (no probe, or the probe failed): no owner turn starts. */
	private emergencyStopEngaged(): boolean {
		try {
			return this.deps.isEmergencyStopEngaged?.() ?? true;
		} catch {
			return true;
		}
	}

	/** Read the owner pool's current quota (`readOwnerQuota`); failures warn once per cause until one succeeds. */
	private ownerQuota(policy: ResolvedChannelPolicy): OwnerQuotaAllowance {
		return readOwnerQuota(this.deps.ownerDelivery, policy, (unread) => {
			if (unread !== undefined && unread !== this.usageUnreadTold)
				this.deps.warn(interfaceText().notices.channels.owner.usageUnread(unread));
			this.usageUnreadTold = unread;
		});
	}

	/** Why no owner turn may start now (`ownerRefusalWords`), optionally skipping dollar capacity checks. */
	private ownerTurnRefusal(
		name: string,
		policy: ResolvedChannelPolicy,
		state: ChannelJournalState,
		now: number,
		skipDollars = false,
	) {
		return ownerRefusalWords(name, policy, {
			authority: this.ownerPolicy(name) !== undefined,
			emergencyStop: () => this.emergencyStopEngaged(),
			quota: () => this.ownerQuota(policy),
			room: (quota) => ownerRoom(name, state, policy, now, skipDollars || !ownerDollarsApply(quota)),
		});
	}

	/** The closure an owner turn's every guarded call asks (`ownerLiveCheck`). */
	private ownerLive(name: string, senderDigest: string, policy: ResolvedChannelPolicy): () => boolean {
		return ownerLiveCheck({
			channel: name,
			senderDigest,
			fingerprint: policyFingerprint(policy),
			getPolicy: () => this.deps.getChannelPolicies().get(name),
			getProvider: () => this.registry.getChannel(name),
			...(this.deps.isEmergencyStopEngaged
				? { isEmergencyStopEngaged: () => this.deps.isEmergencyStopEngaged?.() ?? true }
				: {}),
			isServing: () => this.started && !this.deps.isDisposed() && ownerChannelWired(this.deps),
		});
	}

	/** Register a deployment-supplied channel. It starts only under its policy, now or once the session starts. */
	registerChannel(provider: ChannelProvider): void {
		this.wrapperNames.add(provider.name);
		// The registry stops the shipped provider it replaces; that provider's last report is not the wrapper's.
		if (this.builtIns.delete(provider.name) && this.runtimes.has(provider.name))
			this.runtime(provider.name).connection = undefined;
		this.registry.registerChannel(provider);
		this.refreshTaskAuthority(provider.name);
		if (this.started) this.adoptChannelRecovery(provider.name);
	}

	registerScheduler(provider: JobSchedulerProvider): void {
		this.registry.registerScheduler(provider);
	}

	/** Register shipped transports for explicit built-in channels not covered by wrappers; retire when removed. */
	private syncBuiltIns(): void {
		syncBuiltInChannels({
			policies: this.deps.getChannelPolicies(),
			builtIns: this.builtIns,
			runtimes: this.runtimes,
			wrapperNames: this.wrapperNames,
			agentDir: this.deps.getAgentDir(),
			warn: (message) => this.deps.warn(message),
			timers: this.deps.timers,
			register: (provider) => this.registry.registerChannel(provider),
			unregister: (name) => void this.registry.unregisterChannel(name),
			dropHold: (name) => this.dropHold(name),
			getRuntime: (name) => this.runtime(name),
			setState: (name, state, detail) => this.setState(name, state, detail),
			observeNotice: this.deps.observeNotice,
		});
	}

	/** Every registered channel and what it is doing, and a built-in one whose policy cannot be read; read-only. */
	getStates(): ChannelStateView[] {
		return collectChannelStates(this.registry.channelNames, this.runtimes, this.started);
	}

	/** Whether any channel has an explicit policy: the release tool is offered only then. */
	hasExplicitPolicy(): boolean {
		return hasExplicitChannelPolicy(this.deps.getChannelPolicies());
	}

	/** Start serving the session's channels, hands-off, once it binds; only a session that serves channels starts them. */
	start(): void {
		if (this.started || !this.deps.servesChannels() || this.deps.isDisposed()) return;
		this.started = true;
		this.startedAt = this.now();
		this.toolsOfferRelease = this.hasExplicitPolicy();
		startedSessions.add(this);
		setLocalChannelSession(this, true);
		this.unsubscribes.push(
			this.deps.subscribeSettings(() => this.onSettingsChanged()),
			this.deps.subscribeForegroundActivity(() => this.onActivity()),
			// A call that starts waiting on the owner is written to the session before anything else tells of it.
			this.deps.getSessionManager().onEntriesPersisted(() => this.waitingNotices.touch()),
		);
		// Engaged, the pass stops the owner runs (the kill switches); lifted, it offers the owner messages that waited.
		if (this.deps.subscribeEmergencyStop)
			this.unsubscribes.push(this.deps.subscribeEmergencyStop(() => this.onActivity()));
		const releaseMoves = this.deps.ownerDelivery?.holdMeteredMoves(this.ownerMoveGate());
		if (releaseMoves) this.unsubscribes.push(releaseMoves);
		this.syncOwnerSubscription();
		this.syncBuiltIns();
		void this.registry.start((name, message) => this.receive(name, message));
		for (const name of new Set([...this.deps.getChannelPolicies().keys(), ...this.registry.channelNames]))
			this.adoptChannelRecovery(name);
	}

	private armFaultWake(channel?: string, scope: "notice" | "work" = "work"): void {
		if (channel !== undefined) recordChannelRetry(this.channelRetries, channel, this.now(), scope);
		else this.noteWorkFault();
		if (!this.routing) this.armWake();
	}

	private adoptChannelRecovery(name: string): boolean {
		return adoptSessionChannelRecovery({
			agentDir: this.deps.getAgentDir(),
			channel: name,
			persistedChannels: this.persistedRecoveryChannels,
			started: this.started,
			disposed: this.deps.isDisposed(),
			eligible: Boolean(this.policy(name) && this.registry.getChannel(name)),
			hasSibling: Boolean(this.custodySibling(name)),
			readJournal: () => {
				const j = this.journal(name);
				return { path: j.path, holder: j.read().result.holder };
			},
			heldAgainst: (path, holder, sid) => this.heldAgainst(path, holder, sid, this.runtime(name).yielded === true),
			sessionId: this.sessionId(),
			runtimeState: this.runtime(name).state,
			adopt: (recovery) => this.adoptPendingControlRecovery(recovery),
			warn: this.deps.warn,
			onFault: () => this.armFaultWake(),
		});
	}

	private custodyState(channel: string): ChannelCustodyState {
		if (this.deps.isDisposed()) return "unheld";
		try {
			return this.holdsJournal(channel) ? "held" : "unheld";
		} catch {
			return "fault";
		}
	}

	private custodySibling(channel: string): SessionChannels | undefined {
		return [...startedSessions].find(
			(other) =>
				other !== this &&
				other.deps.getAgentDir() === this.deps.getAgentDir() &&
				other.custodyState(channel) === "held",
		);
	}

	private handoffRecovery(channel?: string, keepFailedInMaps = false): ReadonlySet<string> {
		const failed = handoffControlRecovery(
			this.deps.getAgentDir(),
			this.pendingControlRollbacks,
			this.pendingDecisionReplies,
			(ch) => this.custodySibling(ch),
			this.deps.warn,
			{ channel, keepFailedInMaps, persistedChannels: this.persistedRecoveryChannels },
		);
		if (keepFailedInMaps && failed.size > 0) this.armFaultWake();
		return failed;
	}

	private expectedHolder(name: string): ExpectedChannelHolder {
		return { sessionId: this.sessionId(), pid: process.pid, gen: this.runtime(name).holderGen };
	}

	private parkRecovery(rollback?: PendingControlRollback, reply?: PendingDecisionReply): void {
		parkChannelControlRecovery({
			agentDir: this.deps.getAgentDir(),
			started: this.started,
			persistedChannels: this.persistedRecoveryChannels,
			rollbacks: this.pendingControlRollbacks,
			replies: this.pendingDecisionReplies,
			findSibling: (ch) => this.custodySibling(ch),
			journal: (ch) => this.journal(ch),
			now: this.now(),
			warn: this.deps.warn,
			onFaultWake: () => this.armFaultWake(),
			rollback,
			reply,
		});
	}

	/** Merge unflushed control recovery items from a stopping session and arm the recovery wake. */
	adoptPendingControlRecovery(recovery: PendingControlRecovery): void {
		if (
			!mergeControlRecovery(
				this.pendingControlRollbacks,
				this.pendingDecisionReplies,
				recovery,
				this.persistedRecoveryChannels,
				this.deps.getAgentDir(),
			)
		)
			return;
		this.noteWorkFault();
		this.armWake();
	}

	/** Stop every provider and give up held channels; daemon host settles closed batches while open sessions leave gaps. */
	async stop(): Promise<void> {
		const wasStarted = this.started;
		this.started = false;
		startedSessions.delete(this);
		try {
			for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe();
			this.draftSubscription?.unsubscribe();
			this.draftSubscription = undefined;
			// Their `live` closures answer false from here on (`isServing`); the runs themselves are aborted.
			for (const [ref, run] of this.ownerRuns) this.stopOwnerRun(ref, run, undefined);
			this.transcriptWait?.();
			this.transcriptWait = undefined;
			this.clearWake();
			this.workRetryMs = 1_000;
			this.workRetryAt = undefined;
			this.admitRetryNeeded = false;
			this.waitingNotices.stop();
			this.followed.clear();
			this.runningControls.clear();
			this.channelRetries.clear();
			this.syncDirWatch();
			await this.registry.stop();
			if (!wasStarted) {
				this.pendingControlRollbacks.clear();
				this.pendingDecisionReplies.clear();
				this.persistedRecoveryChannels.clear();
				return;
			}
			this.flushRecoveryPass(false, () => {});
			for (const [name, runtime] of this.runtimes) {
				if (this.deps.away) this.settleOnClose(name);
				if (runtime.holding) this.releaseHold(name);
				if (runtime.state !== "stopped")
					harnessLog.info("channels", "a channel stopped", { channel: name, from: runtime.state });
				runtime.state = "stopped";
				runtime.draining = false;
				runtime.connection = undefined;
			}
			this.handoffRecovery();
			this.persistedRecoveryChannels.clear();
			clearSessionUnbufferedReplyFences({
				channels: [...this.runtimes.keys()],
				journal: (ch) => this.journal(ch),
				agentDir: this.deps.getAgentDir(),
				holder: { sessionId: this.sessionId(), pid: process.pid },
				ownedGens: new Set(this.ownedBatchGens),
				now: () => this.now(),
				replies: this.pendingDecisionReplies,
				isLiveBatch: batchMayAnswer,
				orphanedReplyDigests: orphanedReplyDigestsForChannel,
				pendingDigests: (ch) => this.pendingApprovalDigests.get(ch),
			});
		} finally {
			unregisterSessionRecovery(this.persistedRecoveryChannels);
			setLocalChannelSession(this, false);
			for (const other of startedSessions) if (other !== this) queueMicrotask(() => other.scheduleWork());
		}
	}

	private settleOnClose(name: string): void {
		const now = this.now();
		try {
			settleClosedChannelBatches({
				journal: this.journal(name),
				sessionId: this.sessionId(),
				ownsBatch: (b) => this.ownsBatch(b),
				now,
				readOutcome: (batch) => readChannelReply(this.deps, name, batch, now),
				hasLateAnswer: (batchId, entryId) => hasOwedLateAnswer(this.latePass(name), batchId, entryId),
				hasRecoverableBatch: (batchId) => this.deps.ownerDelivery?.hasRecoverableBatch?.(name, batchId) === true,
				keepDraft: (b, t, u, late) =>
					this.keepDraft(name, b, t, "the daemon stopped serving the channel", u, { lateAnswerAfter: late }),
				settleUnanswered: (batch, usd) => this.settleBatch(name, batch, "unanswered", usd, undefined),
			});
		} catch (error) {
			this.deps.warn(
				`Channel ${name}: the turns this host accepted could not be settled (${error instanceof Error ? error.message : String(error)}); the next session that serves the channel settles them.`,
			);
		}
	}

	private setState(name: string, state: ChannelRuntimeState, detail?: string, worded?: Worded): void {
		updateChannelRuntimeState({
			name,
			runtime: this.runtime(name),
			state,
			detail,
			worded,
			builtIn: this.builtIns.has(name),
			observeNotice: this.deps.observeNotice,
		});
		this.syncDirWatch();
	}

	/** The registry's start gate: policy, name and the one serving session. Never throws. */
	private admit(name: string): boolean {
		if (!this.started || this.deps.isDisposed()) return false;
		const runtime = this.runtime(name);
		if (!isValidChannelName(name)) {
			if (runtime.state !== "invalid")
				this.setState(name, "invalid", "its name is not a plain lowercase channel name");
			return false;
		}
		const resolution = this.deps.getChannelPolicies().get(name);
		if (!resolution) {
			if (runtime.state !== "not_configured") this.setState(name, "not_configured");
			return this.dropHold(name);
		}
		if (resolution.kind === "invalid") {
			if (runtime.state !== "invalid" || runtime.detail !== resolution.reason)
				this.setState(name, "invalid", resolution.reason);
			return this.dropHold(name);
		}
		if (resolution.policy.mode !== "explicit") {
			if (runtime.state !== "ignored") this.setState(name, "ignored");
			return this.dropHold(name);
		}
		const yieldHeld = (detail?: string): false => {
			if (runtime.holding) {
				this.endChannelHold(name, true);
				this.handoffRecovery(name, this.started);
				if (this.deps.away) this.scheduleWork();
			}
			if (runtime.state !== "served_elsewhere") this.setState(name, "served_elsewhere", detail);
			return false;
		};
		try {
			if (runtime.holding && !this.holdsJournal(name))
				return yieldHeld(this.deps.away ? "an open session took it over" : undefined);
			if (this.deps.away && this.servedElsewhere(name)) return yieldHeld("an open session took it over");
			if (!runtime.holding && !this.takeHold(name)) {
				if (runtime.state !== "served_elsewhere") this.setState(name, "served_elsewhere");
				return false;
			}
		} catch (error) {
			this.setState(
				name,
				"suspended",
				`its journal is unavailable: ${error instanceof Error ? error.message : String(error)}`,
			);
			this.admitRetryNeeded = true;
			this.noteWorkFault();
			this.armWake();
			return false;
		}
		this.adoptChannelRecovery(name);
		return true;
	}

	/** Whether another live session holds the channel, read without writing the journal. */
	private servedElsewhere(name: string): boolean {
		const runtime = this.runtime(name);
		const expected =
			runtime.yielded && !runtime.holding
				? { sessionId: this.sessionId(), pid: process.pid, gen: "" }
				: this.expectedHolder(name);
		return isChannelServedElsewhere(this.journal(name), expected);
	}

	private dropHold(name: string): false {
		this.channelRetries.delete(name);
		this.ownerNotice(name, undefined);
		const runtime = this.runtime(name);
		runtime.connection = undefined;
		if (runtime.holding) this.releaseHold(name);
		return false;
	}

	/** Whether another live session holds the channel that this one may not take from it. */
	private heldAgainst(
		journalPath: string,
		holder: ChannelJournalState["holder"],
		sessionId: string,
		yielded = false,
	): boolean {
		return isChannelHeldAgainst(
			journalPath,
			holder,
			{ sessionId, pid: process.pid, ...(yielded ? { gen: "" } : {}) },
			this.deps.away !== undefined,
		);
	}

	/** Settle accepted batches of dead processes into gaps, leaving live sessions' and unknown-process day batches intact. */
	private settleDeadBatches(
		name: string,
		state: ChannelJournalState,
		sessionId: string,
		now: number,
		previousHolder?: ChannelJournalState["holder"],
	): void {
		reconcileDeadAndLandedAcceptedBatches({
			name,
			state,
			sessionId,
			now,
			batchMayAnswer,
			previousHolder,
			ownsBatch: (b) => this.ownsBatch(b),
			source: this.deps,
		});
	}

	/** Claim channel hold unless another live session holds it; preempts away hosts and settles dead batches. */
	private takeHold(name: string): boolean {
		const sessionId = this.sessionId();
		const journal = this.journal(name);
		const away = this.deps.away !== undefined;
		const runtime = this.runtime(name);
		const now = this.now();
		const res = takeChannelHold({
			journal,
			sessionId,
			away,
			yielded: runtime.yielded === true,
			now,
			takeChannel: (state) => takeTaskChannel(state, sessionId, away, this.ownerPolicy(name)),
			settleDead: (state, prev) => this.settleDeadBatches(name, state, sessionId, now, prev),
			hasForeignBatch: (state, self) => hasForeignLiveAcceptedBatch(state, self, now, batchMayAnswer),
			afterJournal: (reset) => this.afterJournal(name, reset),
		});
		if (!res) return false;
		cancelPendingHolderRelease(this.deps.getAgentDir(), name, sessionId);
		runtime.holding = true;
		runtime.draining = false;
		runtime.yielded = false;
		runtime.holderGen = res.holderGen;
		if (res.holderGen) this.ownedBatchGens.add(res.holderGen);
		if (res.preempted !== undefined) {
			this.offerToOthers();
			this.followed.set(name, res.preempted);
			this.followStep(name, res.preempted);
			this.syncDirWatch();
		} else if (!away) this.tellUntold(name);
		return true;
	}

	/** Reads only; follow ends once no non-recovering accepted batch or live offer of the preempted host may answer. */
	private followStep(name: string, preempted: string): boolean {
		const busy = isPreemptedHostBusy(name, this.journal(name), preempted, this.now());
		if (busy === undefined) return false;
		if (!busy) {
			this.followed.delete(name);
			this.syncDirWatch();
			this.tellUntold(name);
			this.scheduleWork();
		}
		return true;
	}

	/** Tell the owner what the channel journal holds that no session has told yet (unless still following a preempted host). */
	private tellUntold(name: string): void {
		if (!this.started || this.deps.away || this.deps.isDisposed()) return;
		tellChannelUntold({
			name,
			journal: this.journal(name),
			sessionId: this.sessionId(),
			expectedHolder: this.expectedHolder(name),
			now: () => this.now(),
			withAway: !this.followed.has(name),
			keepsNotices: transcriptKeepsNotices(this.deps.getSessionManager()),
			onAwaitTranscript: () => this.awaitTranscript(),
			afterJournal: (reset) => this.afterJournal(name, reset),
			observeNotice: this.deps.observeNotice,
			warn: this.deps.warn,
		});
	}

	/** Run the work pass again at the session's next saved entry: a notice saved before it would wait unkept. */
	private awaitTranscript(): void {
		if (this.transcriptWait) return;
		this.transcriptWait = this.deps.getSessionManager().onEntriesPersisted(() => {
			this.transcriptWait?.();
			this.transcriptWait = undefined;
			this.scheduleWork();
		});
	}

	/** Watch the journal directory while following a host, waiting on a channel, or serving owner authority. */
	private syncDirWatch(): void {
		const watched = ([, runtime]: [string, ChannelRuntime]) =>
			runtime.state === "served_elsewhere" || runtime.holding;
		this.dirWatch.sync(
			this.started && !this.deps.away && (this.followed.size > 0 || [...this.runtimes].some(watched)),
		);
	}

	private wakeControls(): boolean {
		if (!this.started || this.deps.isDisposed() || this.deps.away?.isShuttingDown?.()) return false;
		const { wake, failed } = checkHeldControlWake(this.deps.getAgentDir(), this.runtimes, (ch) => this.journal(ch));
		if (wake) this.scheduleWork();
		return failed;
	}

	/** Wake a work pass when a held channel has pending deferred owner controls; arms bounded retry on read faults. */
	wakePendingControls(): void {
		if (this.wakeControls()) this.armFaultWake();
	}

	private noteWorkFault(): void {
		const now = this.now();
		if (this.workRetryAt !== undefined && this.workRetryAt > now) return;
		this.workRetryAt = now + this.workRetryMs;
		this.workRetryMs = Math.min(60_000, this.workRetryMs * 2);
	}

	private refreshChannels(): void {
		void this.registry.refreshChannels().catch((error: unknown) => {
			harnessLog.warn("channels", "channel ownership could not be refreshed", { reason: errText(error) });
		});
	}

	private async drainNotices(name: string, holder?: ExpectedChannelHolder): Promise<boolean> {
		const ok = await this.ownerPush.drain(name, holder);
		if (!ok) recordChannelRetry(this.channelRetries, name, this.now(), "notice");
		return ok;
	}

	/** Re-syncs channels, drains notices, wakes pending controls, and recomputes expiry wakes after journal edits. */
	handleExternalJournalChange(channels: Iterable<string> = this.runtimes.keys(), priorFailed = false): void {
		for (const name of channels) {
			if (isChannelBackedOff(this.channelRetries, name, this.now())) continue;
			void this.drainNotices(name).then(
				(ok) => {
					if (!ok) return this.armFaultWake(name, "notice");
					clearNoticeOnlyChannelRetry(this.channelRetries, name);
					if (!this.routing) this.armWake();
				},
				() => this.armFaultWake(name, "notice"),
			);
		}
		this.wakePendingControls();
		if (priorFailed) this.armFaultWake();
		else if (!this.routing) this.armWake();
	}

	private journalChanged(): void {
		let failed = false;
		for (const [name, preempted] of this.followed) if (!this.followStep(name, preempted)) failed = true;
		// Admission reads the journal before it locks it, so a channel still served elsewhere costs no write here.
		if ([...this.runtimes.values()].some((runtime) => runtime.state === "served_elsewhere")) this.refreshChannels();
		this.handleExternalJournalChange(this.runtimes.keys(), failed);
		this.syncDirWatch();
	}

	/** Another session of this process waiting on a channel, or yielding one, re-reads it past the caller's stack. */
	private offerToOthers(): void {
		for (const other of startedSessions) if (other !== this) queueMicrotask(() => other.refreshChannels());
	}

	/** Re-read channel ownership (starts newly servable channels and stops any taken over by another session). */
	refresh(): void {
		if (this.started) this.refreshChannels();
	}

	/** The policies changed outside the settings files (a hub was joined or left): read them again. */
	reload(): void {
		this.onSettingsChanged();
	}

	private endChannelHold(name: string, yielded = false): ChannelJournal {
		this.channelRetries.delete(name);
		const runtime = this.runtime(name);
		const gen = runtime.holderGen;
		runtime.holding = false;
		runtime.draining = true;
		runtime.holderGen = undefined;
		if (yielded) runtime.yielded = true;
		const journal = this.journal(name);
		deleteLiveHolder(journal.path, { sessionId: this.sessionId(), gen });
		return journal;
	}

	/** The journal names another holder: stop delivering, keep routing what this session accepted, and re-admit. */
	private lostHold(name: string): void {
		this.endChannelHold(name, true);
		this.handoffRecovery(name, this.started);
		this.refreshChannels();
	}

	/** Give the channel up; the batches this session accepted are still routed while it runs (`draining`). */
	private releaseHold(name: string): void {
		this.followed.delete(name);
		this.syncDirWatch();
		const expectedHolder = { sessionId: this.sessionId(), pid: process.pid, gen: this.runtime(name).holderGen };
		releaseChannelHold({
			agentDir: this.deps.getAgentDir(),
			channel: name,
			expectedHolder,
			journal: this.endChannelHold(name),
			now: () => this.now(),
			started: this.started,
			rollbacks: this.pendingControlRollbacks,
			replies: this.pendingDecisionReplies,
			handoff: (keepFailedInMaps) => this.handoffRecovery(name, keepFailedInMaps),
			warn: this.deps.warn,
			onPendingActive: () => this.armFaultWake(),
		});
		this.offerToOthers();
		this.scheduleWork();
	}

	private fencedDigests(name: string): Set<string> {
		const journal = this.journal(name);
		return fencedControlDigests({
			agentDir: this.deps.getAgentDir(),
			channel: name,
			state: journal.read().result,
			journalPath: journal.path,
			holder: this.expectedHolder(name),
			now: this.now(),
			isLiveBatch: batchMayAnswer,
			isLiveHolder: (_path, by) => sessionLive(by.sessionId, by.pid),
			hasOrphanedReply: hasOrphanedRecoveryForSession,
		});
	}

	private refreshTaskAuthority(name: string): void {
		if (!this.runtime(name).holding) return;
		const policy = this.ownerPolicy(name);
		refreshChannelTaskAuthority(
			this.journal(name),
			this.now(),
			this.expectedHolder(name),
			policy ? digest(policyFingerprint(policy)) : undefined,
		);
	}

	private onSettingsChanged(): void {
		for (const name of this.runtimes.keys()) this.refreshTaskAuthority(name);
		if (!this.started) return;
		this.syncBuiltIns();
		this.refreshChannels();
		this.scheduleWork();
		const offerRelease = this.hasExplicitPolicy();
		if (offerRelease === this.toolsOfferRelease || !this.deps.refreshTools) return;
		try {
			this.deps.refreshTools();
			this.toolsOfferRelease = offerRelease;
		} catch (error) {
			// Refused while another runtime generation replaces the session's resources: the next settings change retries.
			this.deps.warn(
				`The channel release tool could not follow the channel policy yet: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private onActivity(): void {
		if (this.started) this.scheduleWork();
	}

	/** Reply routing and delivery run after the caller's stack, one pass at a time. */
	private scheduleWork(): void {
		if (this.drainQueued) return;
		this.drainQueued = true;
		queueMicrotask(() => {
			this.drainQueued = false;
			void this.work();
		});
	}

	private async work(): Promise<void> {
		if (!this.started || this.deps.isDisposed() || this.deps.away?.isShuttingDown?.()) return;
		if (this.routing) {
			this.rerun = true;
			return;
		}
		this.routing = true;
		this.rerun = false;
		const attemptedControls = new Map<string, Set<string>>();
		const failedChannels = new Set<string>();
		let passFailed = false;
		const sid = this.sessionId();
		const ownerSid = this.deps.getOwnerSessionManager?.()?.getSessionId?.() ?? sid;
		const stopping = () => this.deps.away?.isShuttingDown?.() === true;
		const recoveryFaultChannels = new Set<string>();
		const failChannel = (ch: string) => {
			failedChannels.add(ch);
			recordChannelRetry(this.channelRetries, ch, this.now(), "work");
		};
		try {
			for (const name of this.runtimes.keys())
				if (!isChannelBackedOff(this.channelRetries, name, this.now()) && !this.adoptChannelRecovery(name)) {
					recoveryFaultChannels.add(name);
					failChannel(name);
				}
			this.flushRecoveryPass(true, failChannel);
			// A follow ends here too, so a directory watch that failed or saw nothing withholds no summary.
			for (const [name, preempted] of this.followed) if (!this.followStep(name, preempted)) failedChannels.add(name);
			// Owner kill switches: abort any run whose authority lapsed.
			this.syncOwnerSubscription();
			for (const [ref, run] of this.ownerRuns)
				if (!run.stopped && !run.live()) this.stopOwnerRun(ref, run, "authority");
			for (const [name, runtime] of this.runtimes) {
				if (!runtime.holding && !runtime.draining) continue;
				if (isChannelBackedOff(this.channelRetries, name, this.now())) continue;
				try {
					const holder = this.expectedHolder(name);
					if (runtime.holding && !this.holdsJournal(name, holder)) {
						this.lostHold(name);
						continue;
					}
					// Removed policy mid-turn still routes remaining answers as drafts.
					const policy = this.policy(name);
					if (runtime.holding) this.ownerNotice(name, policy);
					const state = this.journal(name).read().result;
					const waiting = await this.routeReplies(name, policy, state.batches);
					await routeLateAnswers(
						this.latePass(name),
						this.journal(name).read().result.batches,
						(batch, text) =>
							this.sendOwnerAnswer(
								name,
								policy,
								batch,
								text,
								0,
								batch.state === "drafted" ? "drafted" : "replied",
							),
						(id) => this.endOwnerRun(id, true),
					);
					if (stopping()) break;
					if (!runtime.holding || !policy) {
						if (runtime.holding && !(await this.drainNotices(name, holder))) failedChannels.add(name);
						const current = this.journal(name).read().result;
						if (
							!waiting &&
							!hasPendingLateOwnerBatch(current, sid, (b) => this.ownsBatch(b)) &&
							!runtime.offering
						)
							runtime.draining = false;
						if (!failedChannels.has(name)) this.channelRetries.delete(name);
						continue;
					}
					const provider = this.registry.getChannel(name);
					if (provider && this.deps.ownerTasks && state.ownerTaskCommands?.length)
						await drainTaskControls(
							this.deps.ownerTasks,
							state.ownerTaskCommands,
							this.journal(name),
							this.deps.getAgentDir(),
							name,
							this.now(),
							(sender, hash) =>
								this.holdsJournal(name, holder) &&
								digest(policyFingerprint(policy)) === hash &&
								this.ownerLive(name, sender, policy)(),
							(chat, key, text, authorize) =>
								sendOwnerControlReply(this.deps.warn, name, provider, chat, key, text, true, authorize).then(
									() => undefined,
								),
							() => stopping(),
							{
								expectedHolder: holder,
								holdsJournal: () => this.holdsJournal(name, holder),
								isClaimLive: (claim) => producerLive(claim.sessionId, claim.pid, claim.gen),
								onClaimReleased: () => {
									if (this.started && !this.deps.isDisposed()) this.armFaultWake();
									for (const other of startedSessions)
										if (other !== this) queueMicrotask(() => other.scheduleWork());
								},
							},
						);
					if (stopping()) break;
					if (provider && !stopping() && !recoveryFaultChannels.has(name)) {
						const attempted = seedAttemptedControlDigests({
							rollbacks: this.pendingControlRollbacks,
							replies: this.pendingDecisionReplies,
							fenced: this.fencedDigests(name),
							channel: name,
						});
						attemptedControls.set(name, attempted);
						await drainChannelPendingControls({
							isStopping: stopping,
							isHolding: () => runtime.holding,
							peekNext: () =>
								peekNextDeferredOwnerControl(this.journal(name), holder, ownerSid, this.now(), attempted),
							eventDigest: (d) => d.eventDigest,
							attempted,
							runControl: (d) => this.runOwnerControl(name, d, provider),
							onFailed: () => failChannel(name),
						});
						if (stopping()) break;
					}
					if (runtime.state === "armed" || runtime.state === "capped") this.deliverNext(name, policy);
					if (runtime.holding)
						superviseRecoverableOwnerBatches({
							name,
							policy,
							journal: this.journal(name),
							sessionId: sid,
							ownsBatch: (batch) => this.ownsBatch(batch),
							expectedHolder: holder,
							now: this.now(),
							ownerRuns: this.ownerRuns,
							source: this.deps,
							isHolding: () => !stopping() && this.holdsJournal(name, holder),
							ownerLive: (senderDigest) => this.ownerLive(name, senderDigest, policy),
							canAdmit: (at) =>
								this.ownerTurnRefusal(name, policy, this.journal(name).read().result, at, true) === undefined,
							readNow: () => this.now(),
							hasRoom: (current, now) => this.ownerTurnRefusal(name, policy, current, now) === undefined,
							readQuota: () => this.ownerQuota(policy),
							onUsage: (ref, usd) => this.onOwnerUsage(ref, usd),
							onStarted: () => this.onOwnerStarted(name),
							onStop: (ref, run, why) => this.stopOwnerRun(ref, run as OwnerRun, why),
						});
					this.tellUntold(name);
					if (!(await this.drainNotices(name, holder))) failedChannels.add(name);
					if (!failedChannels.has(name)) this.channelRetries.delete(name);
				} catch (error) {
					failChannel(name);
					this.deps.warn(`Channel ${name} delivery failed: ${errText(error)}`);
				}
			}
			this.waitingNotices.touch();
		} catch (error) {
			passFailed = true;
			this.deps.warn(`Channel delivery failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			this.routing = false;
			let scanFailed = false;
			if (!this.rerun && !passFailed && this.started && !this.deps.isDisposed() && !stopping()) {
				const scan = scanUnattemptedActiveControls({
					runtimes: this.runtimes,
					failedChannels,
					isEligible: (n) =>
						Boolean(this.policy(n) && this.registry.getChannel(n)) &&
						!isChannelBackedOff(this.channelRetries, n, this.now()),
					journal: (n) => this.journal(n),
					attemptedControls,
					expectedHolder: (n) => this.expectedHolder(n),
					checkDue: (active, onError) => hasAnyUnattemptedDueControl(active, sid, ownerSid, this.now(), onError),
				});
				this.rerun = scan.rerun;
				scanFailed = scan.scanFailed;
			}
			pruneSettledUnheldRetries(this.channelRetries, this.runtimes, failedChannels, this.retainedRecovery());
			const globalFailed =
				passFailed ||
				scanFailed ||
				this.admitRetryNeeded ||
				hasUnbackedRecovery(
					this.channelRetries,
					this.pendingControlRollbacks.values(),
					this.pendingDecisionReplies.values(),
					this.now(),
				);
			if (globalFailed) this.noteWorkFault();
			this.armWake(!globalFailed && failedChannels.size === 0);
			if (this.rerun) this.scheduleWork();
			this.syncDirWatch();
		}
	}

	private retainedRecovery(): Set<string> {
		return collectRetainedRecoveryChannels(
			this.pendingControlRollbacks.values(),
			this.pendingDecisionReplies.values(),
			this.persistedRecoveryChannels,
		);
	}

	private clearWake(): void {
		if (!this.wake) return;
		(this.deps.timers ?? SYSTEM_TIMER_PORT).clearTimeout(this.wake.handle);
		this.wake = undefined;
	}

	private nextWakeAt(now: number): { readonly at: number | undefined; readonly failed: boolean } {
		return computeNextChannelWakeAt({
			runtimes: this.runtimes,
			now,
			channelRetries: this.channelRetries,
			retainedRecoveryChannels: this.retainedRecovery(),
			readWakeAt: (name, runtime) => {
				const capped = runtime.state === "capped";
				const policy = capped ? this.policy(name) : undefined;
				return channelJournalWakeAt(
					name,
					this.journal(name).read().result,
					now,
					capped,
					policy,
					policy && this.ownerPolicy(name) ? this.ownerQuota(policy) : undefined,
					capped ? turnUsageHold(this.deps)?.retryAt : undefined,
					(batch) => this.ownsBatch(batch),
				);
			},
			readFencedWakeAt: (name) =>
				fencedControlWakeAt(this.journal(name).read().result, this.expectedHolder(name), now),
			onFault: (channel, error) =>
				harnessLog.warn("channels", "a channel journal could not be read for its expiry wake", {
					channel,
					reason: errText(error),
				}),
		});
	}

	/** Arm one expiry/unlock or fault-retry timer so resting channels recover without polling. */
	private armWake(resetOnClean = false): void {
		if (!this.started) return;
		const now = this.now();
		const { at: next, failed: expiryFailed } = this.nextWakeAt(now);
		if (expiryFailed) this.noteWorkFault();
		else if (resetOnClean) {
			this.workRetryAt = undefined;
			this.workRetryMs = 1_000;
		}
		const retryAt = this.workRetryAt !== undefined && this.workRetryAt > now ? this.workRetryAt : undefined;
		const at = retryAt !== undefined && (next === undefined || retryAt < next) ? retryAt : next;
		if (this.wake?.at === at) return;
		this.clearWake();
		if (at === undefined) return;
		const handle = (this.deps.wakeTimers ?? SYSTEM_TIMER_PORT).setTimeout(() => {
			if (this.wake?.handle !== handle) return;
			this.wake = undefined;
			if (this.workRetryAt !== undefined && this.now() >= this.workRetryAt) this.workRetryAt = undefined;
			if (this.admitRetryNeeded) {
				this.admitRetryNeeded = false;
				this.refreshChannels();
			}
			harnessLog.debug("channels", "the expiry wake fired");
			this.onActivity();
		}, at - now);
		this.wake = { at, handle };
		harnessLog.debug("channels", "an expiry wake was armed", { inMs: at - now });
	}

	/** Tell the owner what the journal recorded that they have not been told: a reset and its gaps. */
	private afterJournal(name: string, reset: boolean): void {
		if (reset)
			this.deps.warn(`Channel ${name}: its journal could not be read; it was moved aside and a new one started.`);
	}

	/** An inbound event, from the provider's own handler. Resolves once the journal holds it; throws to make it redeliver. */
	private async receive(name: string, raw: ChannelMessage): Promise<void> {
		const policy = this.started && !this.deps.away?.isShuttingDown?.() ? this.policy(name) : undefined;
		if (!policy || !this.runtime(name).holding) throw new Error(`Channel ${name} is not admitted in this session.`);
		const now = this.now();
		const parsed = parseInboundChannelEvent(raw, now);
		const journal = this.journal(name);
		const expectedHolder = this.expectedHolder(name);
		if (!parsed.ok) {
			if (!recordIgnoredInboundEvent(journal, name, parsed.reason, now, this.deps.warn, expectedHolder))
				this.lostHold(name);
			return;
		}
		const event = parsed.event;
		const eventDigest = digest(event.eventId);
		const provider = this.registry.getChannel(name);
		const senderIds = provider?.senderIds;
		// The owner's ids are implied in the allowlist: without owner authority their messages are a third party's.
		const allowlisted = senderListed([...policy.allowedSenders, ...policy.ownerSenders], event.senderId, provider);
		const owner = ownerChannelWired(this.deps) && ownerAdmission(provider, event, policy);
		const control = owner ? parseOwnerControl(event.text) : undefined;
		const senderDigest = owner ? ownerSenderDigest(name, event.senderId, provider) : undefined;
		let taskAdmission: TaskAdmission | undefined;
		const namedId = nameableSenderId(name, event.senderId, senderIds);
		const sessionId = this.sessionId();
		const ownerSessionId = this.deps.getOwnerSessionManager?.()?.getSessionId?.() ?? sessionId;
		let pendingControl: ChannelPendingOwnerControl | undefined;
		const update = journal.update(now, (state) => {
			if (!matchesHolder(state.holder, expectedHolder)) return "not_holder" as const;
			if (state.seen.some((entry) => entry.d === eventDigest)) return "duplicate" as const;
			if (senderDigest !== undefined)
				taskAdmission = admitOwnerConversation(
					this.deps.ownerTasks,
					state,
					{ conversationKey: event.conversationKey, address: event.address, senderDigest, at: now },
					{ text: event.text, key: eventDigest, cwd: this.deps.getSessionManager().getCwd() },
					policy,
					this.ownerLive(name, senderDigest, policy)(),
				);
			// A control word is answered by the harness and never waits for a turn; the seen record keeps it once.
			if (control || taskAdmission) {
				state.seen.push({ d: eventDigest, at: now, outcome: "delivered" });
				if (control && senderDigest !== undefined && !taskAdmission) {
					pendingControl = buildPendingOwnerControl({
						event,
						eventDigest,
						senderDigest,
						control,
						now,
						ownerSessionId,
						sessionId,
						channel: name,
						batches: state.batches,
						ownerRuns: this.ownerRuns,
					});
					recordPendingOwnerControl(state, pendingControl);
				}
				return "control" as const;
			}
			return admitInboundChannelMessage({
				state,
				name,
				event,
				eventDigest,
				now,
				away: Boolean(this.deps.away),
				allowlisted,
				owner,
				namedId,
				maxPendingPerConversation: policy.maxPendingPerConversation,
			});
		});
		this.afterJournal(name, update.reset);
		if (update.result === "not_holder") throw new Error(`Channel ${name} is no longer held by this session.`);
		if (update.result === "full") throwFullChannelJournal(name, this.deps.observeNotice);
		if (update.result === "pending") {
			harnessLog.debug("channels", "an inbound message was admitted", { channel: name, owner });
			this.scheduleWork();
		}
		if (update.result === "tell_owner")
			observeUnknownChannelSender(this.deps.observeNotice, name, event.senderId, namedId, now);
		// Answered past the provider's handler, which resolves once the journal holds the event.
		if (taskAdmission && senderDigest !== undefined) {
			const ownerLive = this.ownerLive(name, senderDigest, policy);
			await deliverTaskAdmissionReply({
				warn: this.deps.warn,
				name,
				provider,
				event,
				eventDigest,
				pending: taskAdmission.pending === true,
				reply: taskAdmission.reply,
				isOwnerLive: ownerLive,
				canSend: () =>
					this.holdsJournal(name, expectedHolder) && !this.deps.away?.isShuttingDown?.() && ownerLive(),
				scheduleWork: () => this.scheduleWork(),
			});
			return;
		}
		const queuedControl = pendingControl;
		if (update.result === "control" && queuedControl && provider)
			enqueueInboundOwnerControl(
				name,
				() => this.runOwnerControl(name, queuedControl, provider),
				this.deps.warn,
				() => {
					this.noteWorkFault();
					this.armWake();
				},
			);
	}

	/** Why the channel delivers no third party's turn now (`channelCapWords`), or undefined. Reads the state it is given. */
	private capReason(name: string, policy: ResolvedChannelPolicy, state: ChannelJournalState, now: number) {
		const { wakes, usd } = channelDayUsage(state, now);
		const openDrafts = state.drafts.filter(isDraftOpen).length;
		const usage = () => turnUsageHold(this.deps);
		return channelCapWords(name, policy, { wakes, usd, openDrafts, maxDrafts: MAX_PENDING_DRAFTS, usage });
	}

	/** Settles stale offers/dead accepted batches before picking the next waiting third-party or owner turn. */
	private pickDelivery(
		name: string,
		policy: ResolvedChannelPolicy,
		state: ChannelJournalState,
		sessionId: string,
		now: number,
	): DeliveryPick {
		if (!matchesHolder(state.holder, this.expectedHolder(name))) return { kind: "not_holder" };
		// An earlier build rewriting the holder drops the daemon's role; without it an open session would not take over.
		if (this.deps.away && state.holder && !state.holder.away) state.holder.away = true;
		const provider = this.registry.getChannel(name);
		reconcileLandedOfferedBatches({
			state,
			name,
			sessionId,
			now,
			offerHolds,
			source: this.deps,
			away: Boolean(this.deps.away),
			awayUnmetered: awayHostUnmetered(this.deps.away),
			resolveOwnerMeta: (latest) => ({
				senderDigest: ownerSenderDigest(name, latest.senderId, provider),
				...(ownerDollarsApply(this.ownerQuota(policy)) ? {} : { quota: true as const }),
			}),
		});
		expireUnofferedPending(state, name, now, Boolean(this.deps.away));
		this.settleDeadBatches(name, state, sessionId, now);
		return pickWaitingChannelBatch({
			name,
			state,
			sessionId,
			now,
			maxBatch: policy.maxBatch,
			ownerListed: (entry) => entry.verified === true && senderListed(policy.ownerSenders, entry.senderId, provider),
			thirdPartyCap: () => this.capReason(name, policy, state, now) ?? this.deps.away?.capReason(now),
			ownerCap: () => this.ownerTurnRefusal(name, policy, state, now),
			ownerSessionId: this.deps.getOwnerSessionManager?.()?.getSessionId?.() ?? sessionId,
			away: Boolean(this.deps.away),
			awayUnmetered: awayHostUnmetered(this.deps.away),
		});
	}

	/** Deliver the oldest waiting conversation; reads journal first and locks only on mutation or delivery. */
	private deliverNext(name: string, policy: ResolvedChannelPolicy): void {
		const runtime = this.runtime(name);
		if (runtime.offering || this.deps.away?.isShuttingDown?.()) return;
		const sessionId = this.sessionId();
		const now = this.now();
		const journal = this.journal(name);
		const read = journal.read();
		let state = read.result;
		const before = JSON.stringify(state);
		const beforeBatches = JSON.stringify(state.batches);
		let pick = this.pickDelivery(name, policy, state, sessionId, now);
		if (read.reset || pick.kind === "deliver" || JSON.stringify(state) !== before) {
			const update = journal.update(now, (current) => {
				const result = this.pickDelivery(name, policy, current, sessionId, now);
				return { pick: result, state: structuredClone(current) };
			});
			this.afterJournal(name, update.reset);
			pick = update.result.pick;
			state = update.result.state;
			if (JSON.stringify(state.batches) !== beforeBatches) this.scheduleWork();
		}
		// The daemon's host reports the gaps it sees to the daemon; an open session tells them to the owner (`tellUntold`).
		if (this.deps.away)
			for (const gap of state.gaps)
				if (gap.at >= this.startedAt) observeChannelGapNotice(this.deps.observeNotice, name, gap);
		if (pick.kind === "not_holder") {
			this.lostHold(name);
			return;
		}
		if (this.ownerPolicy(name)) {
			const push = computeOwnerBoundPush(name, policy, state, now, this.ownerQuota(policy));
			if (push) void this.ownerPush.push(name, push.key, push.text);
		}
		if (pick.kind === "capped") {
			if (runtime.state !== "capped" || runtime.detail !== pick.cap)
				this.setState(name, "capped", pick.cap, pick.worded);
			return;
		}
		if (runtime.state === "capped") this.setState(name, "armed");
		if (pick.kind !== "deliver") return;
		if (pick.owner) this.offerOwner(name, policy, pick.batch, pick.batchId);
		else this.offer(name, pick.batch, pick.batchId);
	}

	/** Free the offer marks of a batch this session did not deliver. */
	private unmarkOffer(name: string, batchId: string, sessionId: string): void {
		try {
			this.journal(name).update(this.now(), (state) => clearOfferedBatchMarks(state, batchId, sessionId));
		} catch {
			// Left marked: the next delivery pass of the channel's holder frees it.
		}
	}

	/** The record of a batch the turn of this session accepted; it answers `latest`. */
	private acceptedBatch(
		name: string,
		batchId: string,
		latest: Pick<ChannelPendingMessage, "conversationKey" | "address">,
		eventDigests: readonly string[],
		allowlisted: boolean,
		now: number,
		ownerRun?: { readonly ownerSessionId?: string },
		holderGen = this.runtime(name).holderGen,
	): ChannelBatchRecord {
		return buildAcceptedBatch({
			batchId,
			sessionId: this.sessionId(),
			latest,
			eventDigests,
			allowlisted,
			now,
			away: Boolean(this.deps.away),
			holderGen,
			ownerRun,
		});
	}

	/** Record an accepted batch: its messages leave the pending list as delivered, the batch is kept once. */
	private recordAccepted(name: string, batch: ChannelBatchRecord, now: number, requireHeld = false): boolean {
		try {
			return this.journal(name).update(now, (state) => {
				if (requireHeld && !matchesHolder(state.holder, this.expectedHolder(name))) return false;
				recordAcceptedChannelBatch(state, batch);
				return true;
			}).result;
		} catch (error) {
			this.deps.warn(
				`Channel ${name}: a delivered batch was not recorded (${error instanceof Error ? error.message : String(error)}); it may be delivered again.`,
			);
			return false;
		}
	}

	/** Hand the batch the journal marked offered to this session to the session; record it once accepted. */
	private offer(name: string, messages: readonly ChannelPendingMessage[], batchId: string): void {
		const runtime = this.runtime(name);
		const sessionId = this.sessionId();
		offerThirdPartyChannelBatch({
			name,
			messages,
			batchId,
			validName: isValidChannelName(name),
			isAwayUnmetered: () => awayHostUnmetered(this.deps.away),
			holdsTurnRef: branchHoldsTurnRef(this.deps.getSessionManager(), batchId),
			now: () => this.now(),
			setOffering: (offering) => {
				runtime.offering = offering;
			},
			unmarkOffer: () => this.unmarkOffer(name, batchId, sessionId),
			makeBatch: (latest, delivered, verified, at) =>
				this.acceptedBatch(name, batchId, latest, delivered, verified, at),
			recordAccepted: (batch, at) => this.recordAccepted(name, batch, at),
			sendUserMessage: (text, opts) => this.deps.sendUserMessage(text, opts),
			warn: this.deps.warn,
		});
	}

	/** Hand an offered owner batch to `ownerDelivery`, recording its accepted batch and spend observer. */
	private offerOwner(
		name: string,
		policy: ResolvedChannelPolicy,
		messages: readonly ChannelPendingMessage[],
		batchId: string,
	): void {
		const runtime = this.runtime(name);
		const sessionId = this.sessionId();
		const latest = messages[messages.length - 1];
		const ownerSession = this.deps.getOwnerSessionManager?.() ?? this.deps.getSessionManager();
		const senderDigest = latest ? ownerSenderDigest(name, latest.senderId, this.registry.getChannel(name)) : "";
		offerOwnerChannelBatch({
			name,
			messages,
			batchId,
			validName: isValidChannelName(name),
			hasDelivery: Boolean(this.deps.ownerDelivery),
			holdsTurnRef: sessionHoldsTurnRef(ownerSession, batchId),
			isDollarMetered: ownerDollarsApply(this.ownerQuota(policy)),
			senderDigest,
			fullAuthority: policy.ownerFullAuthority === true,
			ownerLive: this.ownerLive(name, senderDigest, policy),
			isShuttingDown: () => this.deps.away?.isShuttingDown?.() === true,
			holdsJournal: () => this.holdsJournal(name),
			now: () => this.now(),
			setOffering: (offering) => {
				runtime.offering = offering;
			},
			unmarkOffer: () => this.unmarkOffer(name, batchId, sessionId),
			makeBatch: (l, delivered, at, run) => this.acceptedBatch(name, batchId, l, delivered, true, at, run),
			recordAccepted: (batch, at, requireHeld) => this.recordAccepted(name, batch, at, requireHeld),
			deliverTurn: (origin, text, live, onAccepted) =>
				this.deliverOwnerTurn(name, origin, text, live, false, onAccepted),
			ownerSessionId: ownerSession.getSessionId?.(),
			warn: this.deps.warn,
		});
	}

	/** Deliver one owner turn (message or approval) with `live` and spend observation; aborts immediately if `live` is false. */
	private deliverOwnerTurn(
		name: string,
		origin: OwnerChannelOrigin,
		text: string,
		live: () => boolean,
		approval: false | Pick<OwnerDraftView, "requestEntryId">,
		onAccepted: (accepted: boolean, run: OwnerRun) => number | false,
		onCommitted?: (committed: boolean) => void,
		expectedHolder?: ExpectedChannelHolder,
	): void {
		const holder = expectedHolder ?? this.expectedHolder(name);
		deliverChannelOwnerTurn({
			name,
			origin,
			text,
			live,
			approval,
			delivery: this.deps.ownerDelivery,
			ownerSessionId: this.deps.getOwnerSessionManager?.().getSessionId?.(),
			ownerRuns: this.ownerRuns,
			createRun: (ownerSessionId) => ({ name, live, ownerSessionId, accepted: false, stopped: false }),
			now: () => this.now(),
			started: () => this.started,
			holdsJournal: () => this.holdsJournal(name, holder),
			onAccepted,
			onCommitted,
			onUsage: (ref, usd) => this.onOwnerUsage(ref, usd),
			onStarted: () => this.onOwnerStarted(name),
			abortRun: (ref, stop) => this.abortOwnerRun(ref, name, stop),
			stopRun: (ref, run, why) => this.stopOwnerRun(ref, run, why),
			scheduleWork: () => this.scheduleWork(),
			warn: this.deps.warn,
		});
	}

	/** Stop an owner turn that passed its per-turn bound or lost authority; re-abort if spend continues. */
	private onOwnerUsage(ref: string, usd: number): void {
		const run = this.ownerRuns.get(ref);
		if (!run) return;
		if (run.stopped) {
			this.abortOwnerRun(ref, run.name, run.stopped);
			return;
		}
		const policy = this.policy(run.name);
		// Stop metered turns at ownerMaxUsdPerTurn; stop subscription turns when usage quota exhausts.
		const quota = policy && this.ownerQuota(policy);
		const dollars = quota !== undefined && (ownerDollarsApply(quota) || run.metered === true);
		if (!policy || !quota) this.stopOwnerRun(ref, run, "bound");
		else if (dollars ? usd >= policy.ownerMaxUsdPerTurn : quota.kind === "exhausted")
			this.stopOwnerRun(ref, run, dollars ? "bound" : "quota");
		else if (!run.live()) this.stopOwnerRun(ref, run, "authority");
	}

	/** An owner turn started: on a metered model its subscription batch is charged to its pool (`OwnerMeteredMoves`). */
	private onOwnerStarted(name: string): void {
		const policy = this.policy(name);
		if (!policy || ownerDollarsApply(this.ownerQuota(policy))) this.ownerMoveGate().reserve("charge");
	}

	private ownerMoveGate() {
		const session = () => this.deps.getOwnerSessionManager?.() ?? this.deps.getSessionManager();
		return createOwnerMeteredMoveGate(this.ownerMoves, this.ownerRuns, (c) => this.journal(c), session);
	}

	private abortOwnerRun(ref: string, name: string, stop: OwnerChannelStop): void {
		try {
			this.deps.ownerDelivery?.abortRun(ref, stop, name);
		} catch (error) {
			this.deps.warn(`Channel ${name}: an owner turn could not be aborted (${errText(error)}).`);
		}
	}

	/** Abort an owner turn (or its offer), keeping spend observed until settled and notifying the owner if authorized. */
	private stopOwnerRun(ref: string, run: OwnerRun, why: "bound" | "quota" | "authority" | "owner" | undefined): void {
		if (!run.stopped) {
			const fields = { channel: run.name, ref, reason: why ?? "the session stopped" };
			if (why === "bound" || why === "quota")
				harnessLog.warn("channels", "an owner turn was stopped at a spend bound", fields);
			else harnessLog.info("channels", "an owner turn was stopped", fields);
		}
		const stop: OwnerChannelStop = {
			reason: `owner channel ${why ?? (this.started ? "supervision" : "shutdown")}`,
			ordinaryWork: why === "owner" ? "cancel" : why === undefined && !this.started ? "preserve" : "hold",
		};
		run.stopped = stop;
		this.abortOwnerRun(ref, run.name, stop);
		if (!this.started) {
			run.unobserve?.();
			this.ownerRuns.delete(ref);
		}
		const policy = this.policy(run.name);
		const engaged = why === "authority" && this.emergencyStopEngaged();
		const told = ownerStopPush(why, run.name, policy, (read) => this.ownerQuota(read), engaged);
		if (told) void this.ownerPush.push(run.name, `stopped:${ref}`, told);
		this.scheduleWork();
	}

	private endOwnerRun(ref: string, release = false): void {
		const run = this.ownerRuns.get(ref);
		if (run) {
			run.unobserve?.();
			this.ownerRuns.delete(ref);
		}
		if (release) this.deps.ownerDelivery?.releaseRun?.(ref);
	}

	/** Settle accepted turns whose answer arrived; returns whether any stay pending. */
	private async routeReplies(
		name: string,
		policy: ResolvedChannelPolicy | undefined,
		batches: ChannelBatchRecord[],
	): Promise<boolean> {
		const now = this.now();
		let waiting = false;
		for (const batch of batches) {
			if (batch.state !== "accepted" || !this.ownsBatch(batch)) continue;
			const outcome = readChannelReply(this.deps, name, batch, now);
			if (outcome.kind === "waiting") {
				waiting = true;
				continue;
			}
			harnessLog.info("channels", "a turn finished", () => ({
				channel: name,
				batch: batch.id,
				owner: batch.owner === true,
				outcome: outcome.kind,
				usd: outcome.usd,
				...(outcome.kind === "unanswered" ? { reason: outcome.reason } : {}),
			}));
			if (batch.owner === true) await this.routeOwnerReply(name, policy, batch, outcome);
			else if (outcome.kind === "unanswered") {
				if (this.settleBatch(name, batch, "unanswered", outcome.usd, undefined))
					this.deps.observeNotice("channel-reply", () => ({
						scope: `${name}:${batch.id}`,
						state: wordedNotice(`unanswered:${name}:${batch.id}`, (words) =>
							words.notices.channels.unanswered(name, outcome.reason),
						),
					}));
			} else {
				const provider = this.registry.getChannel(name);
				const draftReason = thirdPartyAnswerDraftReason(
					policy,
					batch.allowlisted,
					hasMaskableSecretText(outcome.text),
					provider,
					this.runtime(name).state === "armed" || this.runtime(name).state === "capped",
				);
				await this.deliverReply(name, batch, outcome.text, outcome.usd, provider, draftReason);
			}
		}
		return waiting;
	}

	/** Saves a draft or marks the batch replied and sends parts cleanly. */
	private async deliverReply(
		name: string,
		batch: ChannelBatchRecord,
		text: string,
		usd: number,
		provider: ChannelProvider | undefined,
		draftReason: string | undefined,
		from: "accepted" | "replied" | "drafted" = "accepted",
		lateAnswerAfter?: string,
		authorize?: () => boolean,
	): Promise<"sent" | "drafted" | "unsent"> {
		const plan = resolveReplySendPlan(text, provider, draftReason);
		const lateAnswer = from !== "accepted";
		if (!plan.ok) {
			this.keepDraft(name, batch, text, plan.reason, usd, { from, lateAnswer, lateAnswerAfter });
			return "drafted";
		}
		const onFail = (draftState: "pending" | "sending") => (claim: { accepted: readonly string[] }, error: unknown) =>
			this.keepDraft(name, batch, text, formatDraftFailureReason(plan.provider, error), 0, {
				from: from === "accepted" ? "replied" : from,
				accepted: claim.accepted,
				draftState,
				lateAnswer,
			});
		try {
			const run = await claimThenEffect({
				claim: () =>
					!lateAnswer && !this.settleBatch(name, batch, "replied", usd, undefined, "accepted", lateAnswerAfter)
						? undefined
						: { accepted: [] as readonly string[] },
				effect: (claim, token) =>
					sendReplyParts(
						plan.provider,
						batch,
						plan.parts,
						token,
						[],
						(digests) => {
							claim.accepted = digests;
						},
						authorize,
					),
				classifyFailure: channelSendDisposition,
				release: onFail("pending"),
				onReleaseFailed: (error) =>
					this.deps.warn(`Channel ${name}: failed reply draft could not be saved (${errText(error)}).`),
				onUnknownOutcome: onFail("sending"),
				settle: () =>
					harnessLog.info("channels", "a reply was sent", {
						channel: name,
						batch: batch.id,
						parts: plan.parts.length,
					}),
			});
			return run.kind === "skipped" ? "unsent" : "sent";
		} catch {
			return "unsent";
		}
	}

	/** Settle an ended owner turn; answers sent while sub-work continues track late-answer cursors. */
	private async routeOwnerReply(
		name: string,
		policy: ResolvedChannelPolicy | undefined,
		batch: ChannelBatchRecord,
		outcome: Exclude<BatchOutcome, { readonly kind: "waiting" }>,
	): Promise<void> {
		const entryId = outcome.kind === "answered" ? outcome.entryId : undefined;
		const lateAfter = entryId && hasOwedLateAnswer(this.latePass(name), batch.id, entryId) ? entryId : undefined;
		const quotaCovered = Boolean(policy && !ownerDollarsApply(this.ownerQuota(policy)));
		const usd = settleOwnerReplyUsd(batch, quotaCovered, this.ownerRuns.get(batch.id)?.metered, outcome);
		this.endOwnerRun(batch.id, lateAfter !== undefined || outcome.kind === "unanswered");
		if (outcome.kind === "unanswered") {
			const ownerNotice = ownerUnansweredNotice(batch.id, outcome.reason);
			if (!this.settleBatch(name, batch, "unanswered", usd, undefined, "accepted", undefined, ownerNotice)) return;
			const drain = (c: string) => void this.ownerPush.drain(c);
			observeOwnerUnansweredNotice(this.deps.observeNotice, drain, name, batch.id, outcome.reason);
			return;
		}
		await this.sendOwnerAnswer(name, policy, batch, outcome.text, usd, "accepted", lateAfter);
	}

	/** Routes one owner answer to private chat while live, or saves it as a draft when policy/authority/secret blocks sending. */
	private async sendOwnerAnswer(
		name: string,
		policy: ResolvedChannelPolicy | undefined,
		batch: ChannelBatchRecord,
		text: string,
		usd: number,
		from: "accepted" | "replied" | "drafted",
		lateAnswerAfter?: string,
	): Promise<"sent" | "drafted" | "unsent"> {
		const expectedHolder = this.expectedHolder(name);
		const provider = this.registry.getChannel(name);
		const ownerPolicy = this.ownerPolicy(name);
		const secret = hasMaskableSecretText(text);
		const draftReason = ownerAnswerDraftReason(
			policy,
			ownerPolicy,
			batch.senderDigest,
			ownerPolicy ? listedOwnerDigests(name, ownerPolicy, provider) : undefined,
			secret,
			provider,
			this.runtime(name).state === "armed" || this.runtime(name).state === "capped",
		);
		const delivery = await this.deliverReply(
			name,
			batch,
			text,
			usd,
			provider,
			draftReason,
			from,
			lateAnswerAfter,
			() =>
				isOwnerSenderAuthorized(
					name,
					batch.senderDigest,
					provider,
					this.ownerPolicy(name),
					this.registry.getChannel(name),
					this.holdsJournal(name, expectedHolder) && !this.deps.away?.isShuttingDown?.(),
				),
		);
		if (delivery === "drafted" && secret)
			void this.ownerPush.push(
				name,
				`held:${batch.id}`,
				"Answer held: it looks like it contains a secret; read it at the terminal (channel_reply).",
				expectedHolder,
			);
		return delivery;
	}

	private latePass(name: string): LateAnswerPass {
		return {
			name,
			journal: this.journal(name),
			now: this.now(),
			sessionId: this.sessionId(),
			readNow: () => this.now(),
			ownsBatch: (batch) => this.ownsBatch(batch),
			holdsForeground: (id) => this.deps.ownerDelivery?.holdsForeground(id) === true,
			control: () => (ownerChannelWired(this.deps) ? this.deps.ownerControl?.() : undefined),
			meteredUsd: (spend) => meteredSpendUsd(spend, this.deps.getModelRegistry?.()),
		};
	}

	private settleBatch(
		name: string,
		batch: string | Pick<ChannelBatchRecord, "id" | "holderGen" | "acceptanceId">,
		state: ChannelBatchRecord["state"],
		usd: number,
		draft: ChannelDraftRecord | undefined,
		from: ChannelBatchRecord["state"] = "accepted",
		lateAnswerAfter?: string,
		ownerNotice?: { readonly key: string; readonly text: string },
	): boolean {
		const now = this.now();
		const batchId = typeof batch === "string" ? batch : batch.id;
		return this.journal(name).update(now, (journal) =>
			applyBatchSettlement({
				journal,
				name,
				batchId,
				state,
				usd,
				draft,
				from,
				now,
				away: Boolean(this.deps.away),
				lateAnswerAfter,
				ownerNotice,
				...(typeof batch === "string"
					? {}
					: { expectedHolderGen: batch.holderGen, expectedAcceptanceId: batch.acceptanceId }),
			}),
		).result;
	}

	private keepDraft(
		name: string,
		batch: ChannelBatchRecord,
		text: string,
		reason: string,
		usd: number,
		options?: {
			readonly from?: ChannelBatchRecord["state"];
			readonly accepted?: readonly string[];
			readonly draftState?: "pending" | "sending";
			readonly lateAnswer?: boolean;
			readonly lateAnswerAfter?: string;
		},
	): void {
		const from = options?.from ?? "accepted";
		const now = this.now();
		const draft = this.journal(name).update(now, (j) =>
			buildAndSettleDraft(
				j,
				name,
				batch,
				text,
				reason,
				usd,
				from,
				now,
				Boolean(this.deps.away),
				options?.accepted ?? [],
				options?.draftState ?? "pending",
				options?.lateAnswer ?? false,
				options?.lateAnswerAfter,
			),
		).result;
		if (!draft) return;
		observeChannelDraftNotice(this.deps.observeNotice, name, batch.id, draft.id, reason, from);
	}

	/** Warn once per channel while listed owner senders lack authority; clear when fixed or emptied. */
	private ownerNotice(name: string, policy: ResolvedChannelPolicy | undefined): void {
		syncOwnerAuthorityNotice({
			name,
			policy,
			provider: this.registry.getChannel(name),
			deps: this.deps,
			ownerNotices: this.ownerNotices,
		});
	}

	private holdsJournal(name: string, expected?: ExpectedChannelHolder): boolean {
		const runtime = this.runtimes.get(name);
		if (!runtime?.holding) return false;
		return (
			(expected?.gen === undefined || runtime.holderGen === expected.gen) &&
			matchesHolder(this.journal(name).read().result.holder, expected ?? this.expectedHolder(name))
		);
	}

	private ownsBatch(batch: ChannelBatchRecord): boolean {
		return (
			batch.sessionId === this.sessionId() &&
			(batch.pid === undefined || batch.pid === process.pid) &&
			(batch.holderGen === undefined || this.ownedBatchGens.has(batch.holderGen))
		);
	}

	/** Whether `gen` belongs to any journal hold generation acquired by this session instance. */
	hasOwnedGen(gen: string): boolean {
		return this.ownedBatchGens.has(gen);
	}

	private readOwnerControl(): OwnerChannelControl | undefined {
		try {
			return this.deps.ownerControl?.();
		} catch {
			return undefined;
		}
	}

	/** Hear the drafts the hosting session holds through its current control handle; re-subscribe when it changes. */
	private syncOwnerSubscription(): void {
		const control = this.started && ownerChannelWired(this.deps) ? this.readOwnerControl() : undefined;
		if (this.draftSubscription?.control === control) return;
		this.draftSubscription?.unsubscribe();
		this.draftSubscription = undefined;
		if (!control) return;
		try {
			const unsubscribe = control.onDraftHeld((view) => {
				queueMicrotask(() => {
					if (this.started)
						void presentHeldChannelDraft({
							view,
							runtimes: this.runtimes,
							ownerPolicy: (name) => this.ownerPolicy(name),
							readBatches: (name) => this.journal(name).read().result.batches,
							present: (name, id, body, key, sender, rated) =>
								this.ownerPush.present(name, id, body, key, sender, rated),
							onError: (channel, error) => {
								harnessLog.warn("channels", "a held draft could not be presented", {
									channel,
									reason: errText(error),
								});
								this.noteWorkFault();
								this.armWake();
							},
						});
				});
			});
			this.draftSubscription = { control, unsubscribe };
		} catch (error) {
			this.deps.warn(
				`Channels: held drafts cannot be shown on the owner's chat (${error instanceof Error ? error.message : String(error)}).`,
			);
		}
	}

	private flushRecoveryPass(activeWork: boolean, onFailedChannel: (channel: string) => void): void {
		flushControlRecovery({
			replies: this.pendingDecisionReplies,
			rollbacks: this.pendingControlRollbacks,
			agentDir: this.deps.getAgentDir(),
			persistedChannels: this.persistedRecoveryChannels,
			journal: (ch) => this.journal(ch),
			now: () => this.now(),
			warn: this.deps.warn,
			currentSessionId: this.sessionId(),
			currentHolder: (ch) => this.expectedHolder(ch),
			canHold: (ch) => this.policy(ch) !== undefined && this.registry.getChannel(ch) !== undefined,
			onFailedChannel,
			onRetryScheduled: () => this.wakeOtherControlSessions(activeWork),
			onUnauthorizedApplied: () => this.wakeOtherControlSessions(),
			onReplyRecorded: () => this.wakeOtherControlSessions(),
			shouldSkipChannel: activeWork ? (ch) => isChannelBackedOff(this.channelRetries, ch, this.now()) : undefined,
			reclaim: {
				custodyState: (ch) => this.custodyState(ch),
				findSibling: (ch) => this.custodySibling(ch),
				keepFailedInMaps: activeWork,
			},
		});
	}

	private wakeOtherControlSessions(scheduleSelf = false): void {
		if (scheduleSelf) this.scheduleWork();
		for (const other of startedSessions) if (other !== this) queueMicrotask(() => other.wakePendingControls());
	}

	/** Answer one owner control word; it never becomes a turn. Replies go to the chat it came from. */
	private async runOwnerControl(
		name: string,
		pending: ChannelPendingOwnerControl,
		admittedProvider: ChannelProvider,
	): Promise<boolean> {
		if (this.deps.away?.isShuttingDown?.()) return true;
		if (!this.adoptChannelRecovery(name)) return false;
		const { event, eventDigest, senderDigest, control } = pending;
		const currentOwnerSid = this.deps.getOwnerSessionManager?.()?.getSessionId?.() ?? this.sessionId();
		const journal = this.journal(name);
		const expectedHolder = this.expectedHolder(name);
		let current: ChannelPendingOwnerControl | undefined;
		try {
			current = readHeldPendingOwnerControl(journal, expectedHolder, currentOwnerSid, eventDigest, this.now());
		} catch (error) {
			this.deps.warn(`Channel ${name}: deferred owner control could not be read (${errText(error)}).`);
			this.noteWorkFault();
			this.armWake();
			return false;
		}
		if (!current) return true;
		const policy = this.started ? this.policy(name) : undefined;
		const provider = this.registry.getChannel(name);
		const isOwnerAuthorized = (livePolicy = this.started ? this.policy(name) : undefined): boolean =>
			this.started &&
			!this.deps.isDisposed() &&
			!this.deps.away?.isShuttingDown?.() &&
			this.holdsJournal(name, expectedHolder) &&
			livePolicy !== undefined &&
			provider !== undefined &&
			this.registry.getChannel(name) === provider &&
			ownerChannelWired(this.deps) &&
			ownerAdmission(provider, event, livePolicy) &&
			ownerSenderDigest(name, event.senderId, provider) === senderDigest;
		if (!policy || !provider || provider !== admittedProvider) return true;
		try {
			if (!isOwnerAuthorized(policy)) return true;
		} catch (error) {
			this.deps.warn(`Channel ${name}: deferred owner control custody could not be checked (${errText(error)}).`);
			this.armFaultWake();
			return false;
		}
		const controlKey = `${name}:${eventDigest}`;
		if (hasControlRecoveryFor(this.pendingControlRollbacks, this.pendingDecisionReplies, name, eventDigest))
			return false;
		if (this.runningControls.has(controlKey)) return true;
		this.runningControls.add(controlKey);
		let keepLocked = false;
		let deliveryOk = true;
		const replyBase = {
			journal,
			sessionId: this.sessionId(),
			expectedHolder,
			name,
			provider,
			event,
			eventDigest,
			warn: this.deps.warn,
			now: () => this.now(),
			isAuthorized: () => isOwnerAuthorized(),
			onRetryScheduled: () => this.wakeOtherControlSessions(true),
			onRollbackFailed: (rollback: PendingControlRollback) => this.parkRecovery(rollback),
		};
		const recordAndDeliver = async (replyText: string): Promise<boolean> => {
			const ok = await recordAndDeliverControlReply({ ...replyBase, replyText });
			if (!ok) deliveryOk = false;
			return ok;
		};
		try {
			if (current.decisionReply !== undefined) {
				const res = await deliverPendingControlReply(replyBase);
				return res !== "rollback_failed" && res !== "fault";
			}
			if (this.fencedDigests(name).has(eventDigest)) return true;
			if (control.kind === "status") {
				const now = this.now();
				const state = journal.read().result;
				await runStatusOwnerControl({
					name,
					policy,
					state,
					event,
					senderDigest,
					quota: this.ownerQuota(policy),
					refusal: this.ownerTurnRefusal(name, policy, state, now),
					running: [...this.ownerRuns.values()].some((run) => run.name === name && run.accepted && !run.stopped),
					deps: this.deps,
					expectedHolder,
					holdsJournal: () => this.holdsJournal(name, expectedHolder),
					ownerPush: this.ownerPush,
					now,
					recordAndDeliver,
				});
				return deliveryOk;
			}
			if (control.kind !== "approve" && control.kind !== "deny") {
				await runStopOwnerControl({
					name,
					ownerRuns: this.ownerRuns,
					targetRefs: current.targetRefs,
					stopRun: (ref, run) => this.stopOwnerRun(ref, run, "owner"),
					abortUnregistered: (ref) =>
						this.abortOwnerRun(ref, name, { reason: "owner channel owner", ordinaryWork: "cancel" }),
					flushRevocations: (refs) => this.deps.ownerDelivery?.flushRevocations?.(refs) ?? true,
					recordAndDeliver,
				});
				return deliveryOk;
			}
			const ownerSession = this.deps.getOwnerSessionManager?.() ?? this.deps.getSessionManager();
			const isShuttingDown = () => !this.started || this.deps.away?.isShuttingDown?.() === true;
			const makeApprovalBatch = (
				ref: string,
				draftId: string,
				at: number,
				run: { readonly ownerSessionId?: string; readonly metered?: boolean },
				holder: ExpectedChannelHolder,
			) =>
				buildApprovalBatchRecord(
					this.acceptedBatch(name, ref, event, [eventDigest], true, at, run, holder.gen),
					senderDigest,
					draftId,
					!ownerDollarsApply(this.ownerQuota(policy)) && !run.metered,
					holder.acceptanceId,
				);
			({ keepLocked } = await runDraftOwnerControl({
				...replyBase,
				control,
				senderDigest,
				policy,
				away: Boolean(this.deps.away),
				ownerSession,
				ownerRuns: this.ownerRuns,
				ownerDelivery: this.deps.ownerDelivery,
				handle: this.readOwnerControl(),
				presentedAt: (draftId) => this.ownerPush.presentedAt(name, draftId, event.conversationKey),
				turnRefusal: () => this.ownerTurnRefusal(name, policy, journal.read().result, this.now())?.(englishText()),
				makeAcceptedBatch: (ref, now, run) => makeApprovalBatch(ref, control.draftId, now, run, expectedHolder),
				deliverApproval: (view, by, onFinish, attemptHolder) =>
					deliverOwnerApprovalBatch({
						name,
						policy,
						journal,
						sessionId: this.sessionId(),
						expectedHolder: attemptHolder,
						view,
						by,
						live: this.ownerLive(name, by.senderDigest, policy),
						holdsJournal: () => this.holdsJournal(name, attemptHolder),
						isShuttingDown,
						now: () => this.now(),
						makeBatch: (at, run) => makeApprovalBatch(by.ref, view.id, at, run, attemptHolder),
						deliverTurn: (origin, text, live, onAccepted, onCommitted) =>
							this.deliverOwnerTurn(name, origin, text, live, view, onAccepted, onCommitted, attemptHolder),
						warn: this.deps.warn,
						onFinish: trackPendingApprovalCallback(
							this.pendingApprovalDigests,
							name,
							eventDigest,
							onFinish,
							journal.path,
							attemptHolder,
						),
					}),
				endOwnerRun: (ref) => this.endOwnerRun(ref),
				settleDropped: (ref) => {
					if (!sessionHoldsTurnRef(ownerSession, ref)) this.settleBatch(name, ref, "unanswered", 0, undefined);
					this.endOwnerRun(ref);
				},
				isStillHeld: () =>
					!this.deps.away?.isShuttingDown?.() &&
					this.holdsJournal(name, expectedHolder) &&
					(this.deps.getOwnerSessionManager?.()?.getSessionId?.() ?? this.sessionId()) === currentOwnerSid &&
					isOwnerAuthorized(),
				isShuttingDown,
				recordAndDeliver,
				onReplyWriteFailed: (reply, error) => {
					if (error !== undefined)
						this.deps.warn(`Channel ${name}: deferred control reply could not be saved (${errText(error)}).`);
					this.parkRecovery(undefined, reply);
				},
				onReleaseLock: () => this.runningControls.delete(controlKey),
			}));
			return deliveryOk;
		} catch (error) {
			this.deps.warn(`Channel ${name}: an owner control word was not carried out (${errText(error)}).`);
			this.armFaultWake();
			return false;
		} finally {
			if (!keepLocked) this.runningControls.delete(controlKey);
		}
	}

	/** The pending reply drafts of every channel with an explicit policy. */
	listDrafts(): ChannelDraftView[] {
		return explicitChannels(this.deps.getChannelPolicies()).flatMap(([name]) =>
			projectChannelDraftViews(name, this.journal(name).read().result, sendInFlight),
		);
	}

	/** Verified senders held in the last 24 hours whose id the owner notice could not name, because the sender chose it. */
	listHeldSenders(): ChannelHeldSenderView[] {
		const now = this.now();
		return explicitChannels(this.deps.getChannelPolicies()).flatMap(([name, policy]) =>
			projectHeldSenderViews(name, policy, this.journal(name).read().result, this.registry.getChannel(name), now),
		);
	}

	/** Daily bound usage and undelivered state across explicit channels (read-only, no third-party text). */
	readJournalSummaries(): ChannelJournalSummary[] {
		return collectChannelJournalSummaries(
			this.deps.getChannelPolicies(),
			explicitChannels,
			(name) => this.journal(name).read().result,
			(policy) => this.ownerQuota(policy),
			this.sessionId(),
			this.now(),
		);
	}

	/** Claim an open draft (`sending`) and send or dismiss it at-most-once; failed transport releases the claim. */
	async settleDraft(id: string, action: "send" | "dismiss"): Promise<string> {
		return settleChannelDraft({
			id,
			action,
			listDrafts: () => this.listDrafts(),
			getRuntime: (name) => this.runtime(name),
			getProvider: (name) => this.registry.getChannel(name),
			journal: (name) => this.journal(name),
			sessionId: () => this.sessionId(),
			expectedHolder: (name) => this.expectedHolder(name),
			holdsJournal: (name, expected) => this.holdsJournal(name, expected),
			isDisposed: () => this.deps.isDisposed(),
			isShuttingDown: () => !this.started || this.deps.away?.isShuttingDown?.() === true,
			now: () => this.now(),
			warn: this.deps.warn,
			scheduleWork: () => this.scheduleWork(),
		});
	}
}
