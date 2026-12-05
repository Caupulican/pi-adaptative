/**
 * The session side of the owner channel: the owner's words from a verified owner channel (a phone) enter the session here,
 * and the channels core reads back here whether the run they opened still holds the owner's authority. The channels core
 * decides liveness (`live`, asked at every guarded call); the session only keeps each answer by the batch that opened the
 * run. A later run that answers the same batch (a continuation, a wake, a routine) reads the same answer, so it is kept
 * until the delivery is refused, ends undelivered or is evicted at capacity; a remote-owner run whose answer is gone
 * holds no authority.
 */

import type { Api, AssistantMessage, Model } from "@caupulican/pi-ai";
import { RequestAuthorityRefusedError } from "../kernel/agent.ts";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import type { TurnOriginRecord } from "../kernel/turn-origin-stamp.ts";
import type { AgentEvent, AgentMessage } from "../kernel/types.ts";
import type { PromptOptions } from "./agent-session-contracts.ts";
import type { MeteredMoveGate } from "./agent-session-model-access.ts";
import { createOwnerDraftDecisions } from "./autonomy/owner-draft-decisions.ts";
import {
	isOwnerChannelRevocationEntry,
	OWNER_CHANNEL_REVOCATION_TYPE,
	type OwnerChannelControl,
	type OwnerChannelDelivery,
	type OwnerChannelOrigin,
	type OwnerChannelRevocationData,
	type OwnerChannelStop,
	type OwnerDraftView,
	type OwnerQuotaAllowance,
	type OwnerSessionWork,
} from "./channels/owner-channel-types.ts";
import type { ForegroundRecoveryController } from "./foreground-recovery-controller.ts";
import { IndependentObserverSet } from "./observer-dispatch.ts";
import { isMeteredSpend, type ModelBilling } from "./orchestration/risk-budget.ts";
import type { OrdinaryWorkController } from "./ordinary-work-controller.ts";
import { governingOrdinaryWorkOrigin, ordinaryWorkSnapshotOwner } from "./ordinary-work-late-answer.ts";
import { ORDINARY_WORK_CONTINUATION_TYPE, ordinaryWorkContinuationRef } from "./ordinary-work-policy.ts";
import { cancelScheduledOrdinaryWorkResume } from "./ordinary-work-resume.ts";
import { awaitsLaunchedWork } from "./ordinary-work-wait.ts";
import type { OwnerDecisionItem } from "./owner-decisions/owner-decision-queue.ts";
import { isOwnerSpokenInputId } from "./owner-input-ledger.ts";
import { awaitSessionMutation } from "./session-mutation-queue.ts";
import {
	entryTurnOrigin,
	isDecisiveOrigin,
	isHostContextEntry,
	isRemoteOwnerOrigin,
	ownerChannelTurnOrigin,
	type RunAuthorizationScope,
} from "./turn-origin.ts";

/**
 * The batches whose answers are kept at once; past it the oldest one that neither awaits its approval entry nor decides
 * the run in progress is dropped (its runs hold no authority), and with none such the new delivery is refused.
 */
const MAX_OWNER_CHANNEL_RUNS = 64;
/** The channels cores that can hear the drafts held at once (one per channel hosted by this session). */
const MAX_DRAFT_LISTENERS = 8;

/** What the owner channel uses of the session: its submission path, its agent's events and abort, and its warnings. */
export interface OwnerChannelSessionHost {
	prompt(text: string, options?: PromptOptions): Promise<void>;
	readonly ordinaryWork: Pick<OrdinaryWorkController, "onAbort" | "readStatus" | "lateAnswer"> &
		Partial<Pick<OrdinaryWorkController, "recoverableRecord" | "current">>;
	restoreOrdinaryWorkAfterResume?(): void;
	readonly agent: { subscribe(listener: (event: AgentEvent) => void): () => void; abort(reason: string): void };
	/** The session's canonical work state: whether it works now, and why it rests when it does not. */
	getSessionWorkState(): OwnerSessionWork;
	emitHostWarning(message: string): void;
	/** Whose spend is metered (`isMeteredSpend`): an owner turn's dollar bound counts that spend alone. */
	readonly modelRegistry: ModelBilling & { find(provider: string, modelId: string): Model<Api> | undefined };
	/** Holds the session's moves to metered models to a host's gate until the returned release (`AgentSession`). */
	holdMeteredMoves(gate: MeteredMoveGate): () => void;
	/** Whether a usage-reset wake is currently settling or armed for `refusal`. */
	hasPendingUsageResetFor?(refusal: AssistantMessage): boolean;
}

/** What the owner channel reads and writes of the session's store: its branch, its identity and its custom entries. */
export type OwnerChannelSessionStore = Pick<
	SessionManager,
	"getBranch" | "appendCustomEntry" | "getSessionId" | "getCwd"
> &
	Partial<Pick<SessionManager, "getMessageEntryId" | "queueMutation" | "whenMutationIdle">>;

/** The foreground run's authority, and the aborts of the submission that owns it and of its retry. */
export type OwnerChannelForeground = Pick<
	ForegroundRecoveryController,
	"turnOrigin" | "abortSubmission" | "abortRetry"
> &
	Partial<Pick<ForegroundRecoveryController, "assertRunAuthorized" | "currentRunAuthorized">>;

/** One batch the channels core handed in, by its `ref`. */
interface OwnerChannelRun {
	readonly channel: string;
	readonly live: () => boolean;
	readonly senderDigest: string;
	/** The batch was offered under `ownerAuthority: "full"` (`OwnerChannelOrigin.full`). */
	readonly full: boolean;
	/** An accepted approval delivery whose entry has not landed on the branch yet. */
	approvalPending: boolean;
	/**
	 * Took the session's foreground as its own turn (`OwnerChannelSubmission.onOwnTurn`) and its run not begun, accepted or
	 * not yet: the moves its preparation makes (an opening talker, a routed swap) are its. Cleared at its run's first
	 * message and when its submission ends.
	 */
	preparing: boolean;
	/** Whether the opening entry of this delivery has durably landed on the session branch. */
	committed: boolean;
}

export class OwnerChannelSession implements OwnerChannelDelivery {
	private readonly host: OwnerChannelSessionHost;
	private readonly getForeground: () => OwnerChannelForeground;
	/** Aborts the prompt submission that owns the foreground, if one does (`PromptSubmissionController.abortSubmission`). */
	private readonly abortPromptSubmission: (reason: string) => void;
	private readonly getSessionManager: () => OwnerChannelSessionStore;
	private readonly isClosed: () => boolean;
	private readonly readQuotaAllowance: (maxUsedPercent: number) => OwnerQuotaAllowance;
	/** Insertion order is age: the first entry is the oldest. */
	private readonly runs = new Map<string, OwnerChannelRun>();
	private readonly revokedRefs = new Set<string>();
	private readonly pendingRevocations = new Map<string, Promise<boolean>>();
	private readonly pendingDraftDecisions = new Map<string, Promise<boolean>>();
	private readonly pendingApprovalCommits = new Set<string>();
	private readonly inFlightOpeningAppends = new Map<string, number>();
	private readonly uncertainOpeningAppends = new Set<string>();
	private readonly draftListeners = new IndependentObserverSet<(view: OwnerDraftView) => void>();
	private readonly controlValue: OwnerChannelControl;

	constructor(
		host: OwnerChannelSessionHost,
		getForeground: () => OwnerChannelForeground,
		abortPromptSubmission: (reason: string) => void,
		getSessionManager: () => OwnerChannelSessionStore,
		isClosed: () => boolean,
		readQuotaAllowance: (maxUsedPercent: number) => OwnerQuotaAllowance,
		readOwnerDecisions: () => readonly OwnerDecisionItem[],
	) {
		this.readQuotaAllowance = readQuotaAllowance;
		this.host = host;
		this.getForeground = getForeground;
		this.abortPromptSubmission = abortPromptSubmission;
		this.getSessionManager = getSessionManager;
		this.isClosed = isClosed;
		let insideSerializedCommit = false;
		const decisions = createOwnerDraftDecisions({
			getBranch: () => this.getSessionManager().getBranch(),
			appendCustomEntry: (customType, data) => {
				const manager = this.getSessionManager();
				if (insideSerializedCommit) {
					manager.appendCustomEntry(customType, data);
					return;
				}
				const record = data as { readonly by?: { readonly eventDigest?: unknown } } | undefined;
				const key = typeof record?.by?.eventDigest === "string" ? record.by.eventDigest : undefined;
				let nextReceipt: Promise<boolean>;
				try {
					nextReceipt = awaitSessionMutation(manager, () => {
						manager.appendCustomEntry(customType, data);
						return true;
					}).then(
						(ok) => ok,
						() => false,
					);
				} catch {
					nextReceipt = Promise.resolve(false);
				}
				if (key) this.pendingDraftDecisions.set(key, nextReceipt);
			},
			getLiveRun: () => this.getForeground().turnOrigin.live(),
			isApprovalDeliveryPending: (ref) => this.isApprovalDeliveryPending(ref),
		});
		this.controlValue = {
			drafts: () => decisions.drafts(),
			approve: (draftId, by, policy) => decisions.approve(draftId, by, policy),
			deny: (draftId, by) => decisions.deny(draftId, by),
			flushDecision: async () => {
				const pending = [...this.pendingDraftDecisions.values()];
				if (pending.length === 0) return true;
				const results = await Promise.all(pending);
				return results.every(Boolean);
			},
			commitDecision: async (kind, draftId, by, policy, canCommit) => {
				const manager = this.getSessionManager();
				try {
					return await awaitSessionMutation(manager, () => {
						if (canCommit && !canCommit()) {
							return { result: "absent" as const, decided: false, persisted: false, aborted: true };
						}
						const view = decisions.drafts().find((d) => d.id === draftId);
						if (kind === "approve") {
							if (!view) return { result: "absent" as const, decided: false, persisted: true };
							if (view.state !== "pending") return { result: view.state, decided: false, persisted: true };
							let result: ReturnType<typeof decisions.approve>;
							try {
								insideSerializedCommit = true;
								result = decisions.approve(draftId, by, policy ?? { terminalOnlyClasses: [] });
							} finally {
								insideSerializedCommit = false;
							}
							if (result === "approved") {
								this.pendingApprovalCommits.add(by.ref);
								return { result: "approved" as const, decided: true, persisted: true };
							}
							return { result, decided: false, persisted: true };
						}
						if (!view) return { result: "absent" as const, decided: false, persisted: true };
						if (view.state !== "pending" && view.state !== "approved")
							return { result: view.state, decided: false, persisted: true };
						let result: ReturnType<typeof decisions.deny>;
						try {
							insideSerializedCommit = true;
							result = decisions.deny(draftId, by);
						} finally {
							insideSerializedCommit = false;
						}
						return { result, decided: result === "denied", persisted: true };
					});
				} catch {
					return { result: "absent" as const, decided: false, persisted: false };
				}
			},
			releaseApprovalCommit: (ref) => {
				this.pendingApprovalCommits.delete(ref);
			},
			onDraftHeld: (listener) => {
				if (this.draftListeners.size >= MAX_DRAFT_LISTENERS)
					throw new Error(`At most ${MAX_DRAFT_LISTENERS} owner-channel draft listeners are kept.`);
				return this.draftListeners.subscribe(listener);
			},
			ordinaryWork: (channel, ownsBatch) =>
				this.host.ordinaryWork.readStatus(
					(sessionId, origin) =>
						origin?.k === "owner-channel" &&
						origin.channel === channel &&
						origin.ref !== undefined &&
						ownsBatch(sessionId, origin.ref),
				),
			lateAnswer: (channel, ref, afterEntryId, settlePending) =>
				this.host.ordinaryWork.lateAnswer(channel, ref, afterEntryId, settlePending),
			waiting: () => {
				const shown = new Set(
					decisions.drafts().flatMap((draft) => (isRemoteOwnerOrigin(draft.origin) ? [draft.id] : [])),
				);
				const store = this.getSessionManager();
				const { busy, phase } = this.host.getSessionWorkState();
				return {
					sessionId: store.getSessionId(),
					cwd: store.getCwd(),
					work: { busy, phase },
					calls: readOwnerDecisions().filter((item) => item.source !== "outward_draft" || !shown.has(item.id)),
				};
			},
		};
	}

	deliver(
		text: string,
		origin: OwnerChannelOrigin,
		live: () => boolean,
		onAccepted: (accepted: boolean) => void,
	): void {
		// The channels core's batch is one header line, then the owner's words: only those words are the owner's.
		const header = text.indexOf("\n");
		if (header === -1) {
			onAccepted(false);
			return;
		}
		this.submit(text, text.slice(header + 1), false, origin, live, onAccepted);
	}

	/** A task-targeted owner message, awaited by the bot inbox until its foreground submission ends. */
	async deliverTask(text: string, words: string, origin: OwnerChannelOrigin, live: () => boolean): Promise<boolean> {
		let accepted = false;
		await this.submit(text, words, false, origin, live, (value) => {
			accepted = value;
		});
		return accepted;
	}

	deliverApproval(
		text: string,
		origin: OwnerChannelOrigin,
		live: () => boolean,
		onAccepted: (accepted: boolean) => void,
		requestEntryId: string | undefined,
		onCommitted?: (committed: boolean) => void,
	): void {
		this.submit(text, "", { requestEntryId }, origin, live, onAccepted, onCommitted);
	}

	observeRunUsage(ref: string, onUsd: (usd: number) => void, onStarted: () => void): () => void {
		let usd = 0;
		let started = false;
		return this.host.agent.subscribe((event) => {
			if (event.type !== "message_end" || !this.isCommittedForegroundOwner(ref, this.runs.get(ref))) return;
			// The run's first message to end (the owner's words it took in) is seen before its first response is requested.
			if (!started) {
				started = true;
				const kept = this.runs.get(ref);
				if (kept) kept.preparing = false;
				onStarted();
			}
			if (event.message.role !== "assistant") return;
			// Only metered (API) spend is held by dollars; every response is still reported, so a subscription's turn is
			// asked about its usage windows at each.
			const registry = this.host.modelRegistry;
			const { provider, model } = event.message;
			if (isMeteredSpend(registry.find(provider, model), registry)) usd += event.message.usage?.cost?.total ?? 0;
			onUsd(usd);
		});
	}

	quotaAllowance(maxUsedPercent: number): OwnerQuotaAllowance {
		return this.readQuotaAllowance(maxUsedPercent);
	}

	holdMeteredMoves(gate: MeteredMoveGate): () => void {
		return this.host.holdMeteredMoves(gate);
	}

	private enrolledOwnerOrigins(record: {
		readonly openingEntryId: string;
		readonly frontierEntryId: string;
	}): TurnOriginRecord[] {
		const branch = this.getSessionManager().getBranch();
		const openIdx = branch.findIndex((entry) => entry.id === record.openingEntryId);
		if (openIdx === -1) return [];
		const frontierIdx = branch.findIndex((entry) => entry.id === record.frontierEntryId);
		const endIdx = frontierIdx >= openIdx ? frontierIdx : branch.length - 1;
		const origins: TurnOriginRecord[] = [];
		for (let i = openIdx; i <= endIdx; i++) {
			const entry = branch[i];
			if (!entry) continue;
			const enrolled =
				i === openIdx ||
				(entry.type === "message" &&
					entry.message.role === "user" &&
					entry.ownerInputId !== undefined &&
					isOwnerSpokenInputId(entry.ownerInputId));
			if (!enrolled) continue;
			const origin = entryTurnOrigin(entry);
			if (origin) origins.push(origin);
		}
		return origins;
	}

	private isEnrolledInRecord(
		record: { readonly openingEntryId: string; readonly frontierEntryId: string },
		ref: string,
	): boolean {
		return this.enrolledOwnerOrigins(record).some((origin) => origin.k === "owner-channel" && origin.ref === ref);
	}

	private hasOtherLiveEnrolledOwner(
		record: { readonly openingEntryId: string; readonly frontierEntryId: string },
		excludedRef: string,
	): boolean {
		for (const origin of this.enrolledOwnerOrigins(record)) {
			if (origin.k === "owner-typed") return true;
			if (origin.k === "owner-channel" && origin.channel && origin.ref && origin.ref !== excludedRef) {
				if (this.isBatchRevoked(origin.channel, origin.ref)) continue;
				const kept = this.runs.get(origin.ref);
				if (kept !== undefined && answersLive(kept.live)) return true;
			}
		}
		return false;
	}

	private abortOwnedOrdinaryWork(ref: string | undefined, stop: OwnerChannelStop, includeCurrent: boolean): void {
		if (!ref) return;
		const record = includeCurrent
			? (this.host.ordinaryWork.current?.() ?? this.host.ordinaryWork.recoverableRecord?.())
			: this.host.ordinaryWork.recoverableRecord?.();
		if (!record) return;
		const committed = ordinaryWorkSnapshotOwner(this.getSessionManager().getBranch(), record);
		if (committed !== undefined) {
			if (!isRemoteOwnerOrigin(committed) || committed.ref !== ref) return;
		} else if (stop.ordinaryWork === "hold") {
			if (!this.isEnrolledInRecord(record, ref) || this.hasOtherLiveEnrolledOwner(record, ref)) return;
		} else {
			const origin = this.governingOriginOf(record);
			if (!isRemoteOwnerOrigin(origin) || origin?.ref !== ref) return;
		}
		cancelScheduledOrdinaryWorkResume(this.host.ordinaryWork as OrdinaryWorkController, stop.reason);
		this.host.ordinaryWork.onAbort(stop.reason, stop.ordinaryWork);
	}

	private recordBatchRevocation(channel: string | undefined, ref: string, reason: string): void {
		const persist = (): boolean => {
			const manager = this.getSessionManager();
			const branch = manager.getBranch();
			let resolvedChannel = channel;
			if (!resolvedChannel) {
				for (let i = branch.length - 1; i >= 0; i--) {
					const entry = branch[i];
					if (!entry) continue;
					const origin = entryTurnOrigin(entry);
					if (origin?.k === "owner-channel" && origin.ref === ref && origin.channel) {
						resolvedChannel = origin.channel;
						break;
					}
				}
			}
			if (!resolvedChannel) return false;
			const activeChannel = resolvedChannel;
			if (branch.some((entry) => isOwnerChannelRevocationEntry(entry, activeChannel, ref))) return true;
			const data: OwnerChannelRevocationData = {
				source: "host",
				channel: activeChannel,
				ref,
				reason,
			};
			manager.appendCustomEntry(OWNER_CHANNEL_REVOCATION_TYPE, data);
			return true;
		};
		const prior = this.pendingRevocations.get(ref);
		let nextReceipt: Promise<boolean>;
		try {
			nextReceipt = awaitSessionMutation(this.getSessionManager(), persist).then(
				(ok) => ok,
				() => false,
			);
		} catch {
			nextReceipt = Promise.resolve(false);
		}
		const combined = prior ? prior.then((prev) => nextReceipt.then((ok) => prev || ok)) : nextReceipt;
		this.pendingRevocations.set(ref, combined);
	}

	/**
	 * Ends only the run `ref` decided and the submission that owns it (its preparation and tail, its foreground lease, its
	 * retry, the agent run), as the session's interrupt does for those; queued input awaiting admission, the owner's
	 * typed-word judgments, a pending human-input resume and runtime updates are left as they are.
	 */
	abortRun(ref: string, stop: OwnerChannelStop, channel?: string): void {
		const kept = this.runs.get(ref);
		const preserved = stop.ordinaryWork === "preserve";
		if (!preserved) {
			this.revokedRefs.add(ref);
			this.recordBatchRevocation(kept?.channel ?? channel, ref, stop.reason);
		}
		this.runs.delete(ref);
		const turnOrigin = this.getForeground().turnOrigin;
		const deadForegroundOwner =
			turnOrigin.isActive() &&
			(this.isRunning(ref) ||
				turnOrigin.hasActiveNoteMatching((origin) => origin.k === "owner-channel" && origin.ref === ref)) &&
			!turnOrigin.hasSurvivingLiveOwner((origin) => this.isOwnerChannelLive(origin)) &&
			(kept?.committed === true ||
				this.hasCommittedBranchEntry(ref) ||
				turnOrigin.hasActiveNoteMatching(
					(origin) =>
						origin.k === "owner-channel" && origin.ref !== undefined && this.hasCommittedBranchEntry(origin.ref),
				));
		if (this.isCommittedForegroundOwner(ref, kept) || deadForegroundOwner) {
			this.abortForeground(stop, ref);
			return;
		}
		if (preserved) {
			if (!this.getForeground().turnOrigin.isActive()) this.abortOwnedOrdinaryWork(ref, stop, false);
			return;
		}
		this.abortOwnedOrdinaryWork(ref, stop, true);
	}

	/** Releases a non-running run entry kept for `ref` when channel custody hands off or settles. */
	releaseRun(ref: string): void {
		this.runs.delete(ref);
		this.revokedRefs.delete(ref);
		this.pendingRevocations.delete(ref);
	}

	/** Waits for tracked durable revocation appends to settle before acking an explicit stop; returns true if all saved. */
	async flushRevocations(refs?: readonly string[]): Promise<boolean> {
		const targetRefs = refs ?? [...this.pendingRevocations.keys()];
		const entries: Array<readonly [string, Promise<boolean>]> = [];
		for (const ref of targetRefs) {
			const pending = this.pendingRevocations.get(ref);
			if (pending) entries.push([ref, pending]);
		}
		if (entries.length === 0) return true;
		const results = await Promise.all(entries.map(([, pending]) => pending));
		for (const [ref, pending] of entries) {
			if (this.pendingRevocations.get(ref) === pending) this.pendingRevocations.delete(ref);
		}
		return results.every(Boolean);
	}

	/** Interrupt only a foreground delivery whose exact origin a task stop captured. */
	abortTask(refs: ReadonlySet<string>, stop: OwnerChannelStop): boolean {
		const source = this.getForeground().turnOrigin;
		const ref = source.deliveryRef();
		if (!source.isActive() || !ref || !refs.has(ref)) return false;
		const origin = source.origin();
		if (
			isRemoteOwnerOrigin(origin) &&
			origin?.ref === ref &&
			!this.isCommittedForegroundOwner(ref, this.runs.get(ref))
		) {
			return false;
		}
		this.abortForeground(stop, ref);
		return true;
	}

	private abortForeground(stop: OwnerChannelStop, ref?: string): void {
		const { reason, ordinaryWork } = stop;
		const foreground = this.getForeground();
		const foregroundOrigin = foreground.turnOrigin.origin();
		const targetRef = ref ?? (isRemoteOwnerOrigin(foregroundOrigin) ? foregroundOrigin?.ref : undefined);
		this.abortPromptSubmission(reason);
		foreground.abortSubmission(reason);
		foreground.abortRetry();
		this.host.agent.abort(reason);
		if (this.host.ordinaryWork.current !== undefined || this.host.ordinaryWork.recoverableRecord !== undefined) {
			this.abortOwnedOrdinaryWork(targetRef, stop, true);
		} else if (isRemoteOwnerOrigin(foregroundOrigin)) {
			this.host.ordinaryWork.onAbort(reason, ordinaryWork);
		}
	}

	/** Whether the run `origin` decided still holds the owner's authority: the channels core's kept answer, false without one. */
	isOwnerChannelLive(origin: TurnOriginRecord): boolean {
		const run = this.runOf(origin);
		return run !== undefined && answersLive(run.live);
	}

	/** Whether the run `origin` decided holds the owner's own authority: offered under "full" and still live. */
	isOwnerChannelFull(origin: TurnOriginRecord): boolean {
		const run = this.runOf(origin);
		return run?.full === true && answersLive(run.live);
	}

	/** The digest of the verified sender whose batch opened the run `origin` decided; none once that batch is dropped. */
	ownerChannelSender(origin: TurnOriginRecord): string | undefined {
		return this.runOf(origin)?.senderDigest;
	}

	/** True from an accepted approval delivery until its entry lands on the branch or it ends undelivered. */
	isApprovalDeliveryPending(ref: string): boolean {
		return this.runs.get(ref)?.approvalPending === true || this.pendingApprovalCommits.has(ref);
	}

	/** Track an admitted opening append for `ref` until persistence settles; returns an idempotent release callback. */
	beginOpeningAppend(ref: string): () => void {
		this.inFlightOpeningAppends.set(ref, (this.inFlightOpeningAppends.get(ref) ?? 0) + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = (this.inFlightOpeningAppends.get(ref) ?? 0) - 1;
			if (next <= 0) this.inFlightOpeningAppends.delete(ref);
			else this.inFlightOpeningAppends.set(ref, next);
		};
	}

	hasInFlightOpeningAppend(ref: string): boolean {
		return (this.inFlightOpeningAppends.get(ref) ?? 0) > 0 || this.uncertainOpeningAppends.has(ref);
	}

	/** Retain an expiry barrier when an opening append fails with an uncertain disk receipt. */
	noteUncertainOpeningAppend(ref: string): void {
		this.uncertainOpeningAppends.add(ref);
	}

	/** Clear any uncertain opening append barrier once the opening is confirmed persisted. */
	clearUncertainOpeningAppend(ref: string): void {
		this.uncertainOpeningAppends.delete(ref);
	}

	/** A draft held on a remote-owner run, told to every channels core that listens. */
	presentOwnerDraft(view: OwnerDraftView): void {
		this.draftListeners.notify(
			(listener) => listener(view),
			() => this.host.emitHostWarning("An owner-channel draft listener failed."),
		);
	}

	/** The owner's decisions over this session's drafts and the stream of newly held ones. */
	control(): OwnerChannelControl {
		return this.controlValue;
	}

	/**
	 * Submit one owner-channel delivery as a follow-up: never a command, a skill or a template (`PromptOptions.ownerChannel`).
	 * Its answer is kept from now; a delivery not accepted, or one that ends undelivered, drops it. A late callback drops
	 * only the answer it kept, never a later delivery's under the same `ref`.
	 */
	private submit(
		text: string,
		ownerText: string,
		approval: false | { readonly requestEntryId: string | undefined },
		origin: OwnerChannelOrigin,
		live: () => boolean,
		onAccepted: (accepted: boolean) => void,
		onCommitted?: (committed: boolean) => void,
	): Promise<void> | undefined {
		let committedReported = false;
		const reportCommitted = (committed: boolean): void => {
			if (committedReported) return;
			committedReported = true;
			onCommitted?.(committed);
		};
		const run =
			this.isClosed() ||
			this.runs.has(origin.ref) ||
			this.isBatchRevoked(origin.channel, origin.ref) ||
			!answersLive(live)
				? undefined
				: this.keep(origin, live);
		if (run !== undefined && approval !== false) run.approvalPending = true;
		this.pendingApprovalCommits.delete(origin.ref);
		if (run === undefined) {
			onAccepted(false);
			reportCommitted(false);
			return;
		}
		const drop = (): void => {
			if (this.runs.get(origin.ref) === run) this.runs.delete(origin.ref);
			reportCommitted(false);
		};
		// The channels core hears exactly one verdict: the submission's own acceptance, or a refusal when it ended (returned
		// or threw) without reaching one.
		let answered = false;
		let delivered = false;
		const answer = (accepted: boolean): void => {
			if (answered) return;
			answered = true;
			if (!accepted) drop();
			else if (approval && !delivered) run.approvalPending = true;
			onAccepted(accepted);
		};
		const settleDelivered = (): void => {
			delivered = true;
			run.approvalPending = false;
			run.committed = true;
			this.uncertainOpeningAppends.delete(origin.ref);
			reportCommitted(true);
		};
		const runLive = (): boolean => this.runs.get(origin.ref) === run && answersLive(live);
		return this.host
			.prompt(text, {
				streamingBehavior: "followUp",
				ownerChannel: {
					origin,
					ownerText,
					approval: approval !== false,
					...(approval && approval.requestEntryId !== undefined ? { answers: approval.requestEntryId } : {}),
					onDelivered: settleDelivered,
					onUndelivered: drop,
					// From here its preparation holds the foreground; a delivery queued behind a run never takes it.
					onOwnTurn: () => {
						run.preparing = true;
					},
					...(run.full ? { full: runLive } : {}),
					isLive: runLive,
				},
				preflightResult: (success) => answer(success),
			})
			.finally(() => {
				// Its submission ended (its turn ran, or it ended before one): it prepares nothing any more.
				run.preparing = false;
			})
			.then(
				() => answer(false),
				(error: unknown) => {
					answer(false);
					this.host.emitHostWarning(
						`An owner-channel turn failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				},
			);
	}

	/** Keep the batch's answer, evicting at capacity (`MAX_OWNER_CHANNEL_RUNS`); undefined when nothing may be evicted. */
	private keep(origin: OwnerChannelOrigin, live: () => boolean, committed = false): OwnerChannelRun | undefined {
		if (this.runs.size >= MAX_OWNER_CHANNEL_RUNS) {
			const deciding = this.getForeground().turnOrigin.origin();
			const decidingRef = isRemoteOwnerOrigin(deciding) ? deciding?.ref : undefined;
			let evicted = false;
			for (const [ref, kept] of this.runs) {
				if (kept.approvalPending || ref === decidingRef) continue;
				this.runs.delete(ref);
				evicted = true;
				break;
			}
			if (!evicted) return undefined;
		}
		const run: OwnerChannelRun = {
			channel: origin.channel,
			live,
			senderDigest: origin.senderDigest,
			full: origin.full === true,
			approvalPending: false,
			preparing: false,
			committed,
		};
		this.runs.set(origin.ref, run);
		this.revokedRefs.delete(origin.ref);
		return run;
	}

	/** The kept batch the remote-owner `origin` names. */
	private runOf(origin: TurnOriginRecord | undefined): OwnerChannelRun | undefined {
		return isRemoteOwnerOrigin(origin) && origin?.ref !== undefined ? this.runs.get(origin.ref) : undefined;
	}

	/** Whether the turn `ref` opened holds the foreground: its run is in progress, or it is being prepared as its own turn. */
	holdsForeground(ref: string): boolean {
		const kept = this.runs.get(ref);
		return this.isCommittedForegroundOwner(ref, kept) || kept?.preparing === true;
	}

	private governingOriginOf(record: {
		readonly openingEntryId: string;
		readonly frontierEntryId: string;
	}): TurnOriginRecord | undefined {
		return governingOrdinaryWorkOrigin(this.getSessionManager().getBranch(), record);
	}

	isBatchRevoked(channel: string, ref: string): boolean {
		if (this.revokedRefs.has(ref)) return true;
		const kept = this.runs.get(ref);
		if (kept !== undefined && !answersLive(kept.live)) return true;
		return this.getSessionManager()
			.getBranch()
			.some((entry) => isOwnerChannelRevocationEntry(entry, channel, ref));
	}

	private activeResumableRecord() {
		const record = this.host.ordinaryWork.current?.();
		return record !== undefined &&
			(record.status === "active" ||
				(record.status === "unverified" && record.reason === "process_interrupted") ||
				awaitsLaunchedWork(record))
			? record
			: undefined;
	}

	/** Whether durable ordinary work on this session can still resume the opening or joined follow-up of `ref`. */
	hasRecoverableBatch(channel: string, ref: string): boolean {
		if (this.isBatchRevoked(channel, ref)) return false;
		const kept = this.runs.get(ref);
		const record =
			this.host.ordinaryWork.recoverableRecord?.() ??
			(kept !== undefined && answersLive(kept.live) ? this.activeResumableRecord() : undefined);
		const origin = record ? this.governingOriginOf(record) : undefined;
		return origin?.k === "owner-channel" && origin.channel === channel && origin.ref === ref;
	}

	/** Whether durable ordinary work on `ref` still needs stop/reporting review before its candidate answer is final. */
	hasPendingReplyReview(channel: string, ref: string): boolean {
		const current = this.host.ordinaryWork.recoverableRecord?.();
		if (!current || awaitsLaunchedWork(current)) return false;
		const origin = this.governingOriginOf(current);
		return origin?.k === "owner-channel" && origin.channel === channel && origin.ref === ref;
	}

	/** Resume a recoverable ordinary-work turn for `origin` under live owner-channel tool-gate supervision. */
	resumeRecoverableBatch(origin: OwnerChannelOrigin, live: () => boolean): boolean {
		if (
			this.isClosed() ||
			this.isBatchRevoked(origin.channel, origin.ref) ||
			this.holdsForeground(origin.ref) ||
			!answersLive(live)
		)
			return false;
		const current = this.host.ordinaryWork.recoverableRecord?.();
		const governing = current ? this.governingOriginOf(current) : undefined;
		if (governing?.k !== "owner-channel" || governing.channel !== origin.channel || governing.ref !== origin.ref)
			return false;
		this.runs.delete(origin.ref);
		const effectiveOrigin: OwnerChannelOrigin = {
			channel: origin.channel,
			ref: origin.ref,
			senderDigest: origin.senderDigest,
			...(origin.full === true ? { full: true as const } : {}),
		};
		const kept = this.keep(effectiveOrigin, live, true);
		if (!kept) return false;
		this.host.restoreOrdinaryWorkAfterResume?.();
		if (!this.host.ordinaryWork.recoverableRecord?.()) {
			if (this.runs.get(origin.ref) === kept) this.runs.delete(origin.ref);
			return false;
		}
		return true;
	}

	isAnsweringBatch(channel: string, ref: string): boolean {
		const turn = this.getForeground().turnOrigin.live();
		return (
			turn?.decidedInRun === true &&
			turn.origin.k === "owner-channel" &&
			turn.origin.channel === channel &&
			turn.origin.ref === ref
		);
	}

	isBatchInActiveRun(channel: string, ref: string): boolean {
		return (
			this.getForeground().turnOrigin.hasActiveNoteFor(channel, ref) &&
			this.isOwnerChannelLive(ownerChannelTurnOrigin({ channel, ref }))
		);
	}

	/** Captures paired repeatable channel/run authorization and governing origin before foreground context clears. */
	captureRunScope(): RunAuthorizationScope | undefined {
		const live = this.getForeground().turnOrigin.live();
		if (live?.decidedInRun === true) {
			if (live.origin.k === "owner-channel") {
				const origin = live.origin;
				return { isAuthorized: () => this.isOwnerChannelLive(origin), origin };
			}
			return isDecisiveOrigin(live.origin) ? { origin: live.origin } : undefined;
		}
		const active = this.getForeground().currentRunAuthorized?.();
		if (active) {
			return {
				isAuthorized: active,
				...(live?.origin ? { origin: live.origin } : {}),
			};
		}
		if (live?.explicitlyInherited === true && isDecisiveOrigin(live.origin) && live.origin.k !== "owner-channel") {
			return { origin: live.origin };
		}
		return undefined;
	}

	/** Captures repeatable channel/run authorization for a stopped turn before its foreground context clears. */
	captureRunAuthorization(): (() => boolean) | undefined {
		return this.captureRunScope()?.isAuthorized;
	}

	/** Authoritative owner-channel scope governing the active foreground provider request (`"none"` for non-channel runs). */
	activeRequestOwnerChannel(): { readonly channel: string; readonly ref: string } | "none" {
		const live = this.getForeground().turnOrigin.live();
		if (live?.decidedInRun === true) {
			return live.origin.k === "owner-channel" && live.origin.channel && live.origin.ref
				? { channel: live.origin.channel, ref: live.origin.ref }
				: "none";
		}
		if (
			this.getForeground().currentRunAuthorized?.() !== undefined &&
			live?.origin.k === "owner-channel" &&
			live.origin.channel &&
			live.origin.ref
		) {
			return { channel: live.origin.channel, ref: live.origin.ref };
		}
		return "none";
	}

	/** Authoritative dispatch-time scope for `request_snapshot`, distinguishing typed work from unowned runs. */
	activeRequestSnapshotScope(): {
		readonly requestOwnerChannel: { readonly channel: string; readonly ref: string } | "none";
		readonly requestGoverningOrigin?: "owner-typed" | "none";
	} {
		const requestOwnerChannel = this.activeRequestOwnerChannel();
		if (requestOwnerChannel !== "none") return { requestOwnerChannel };
		const fg = this.getForeground();
		const live = fg.turnOrigin.live();
		const isTypedRun =
			live?.origin.k === "owner-typed" &&
			(live.decidedInRun === true || live.explicitlyInherited === true || fg.currentRunAuthorized?.() !== undefined);
		return {
			requestOwnerChannel: "none",
			requestGoverningOrigin: isTypedRun ? "owner-typed" : "none",
		};
	}

	/** Whether `entryId` names the assistant refusal currently held by an active, authorized usage-reset wait. */
	hasPendingUsageResetForEntry(entryId: string): boolean {
		const entry = this.getSessionManager()
			.getBranch()
			.find((item) => item.id === entryId);
		if (entry?.type !== "message" || entry.message.role !== "assistant" || entry.message.stopReason !== "error") {
			return false;
		}
		return this.host.hasPendingUsageResetFor?.(entry.message) === true;
	}

	/** Resolves the governing scope (authorization predicate + origin) for postflight claim correction on `opening`. */
	resolvePostflightScope(opening: AgentMessage, fallback?: RunAuthorizationScope): RunAuthorizationScope | undefined {
		const manager = this.getSessionManager();
		const openingEntryId = manager.getMessageEntryId?.(opening);
		const branch = manager.getBranch();
		const startIdx = openingEntryId ? branch.findLastIndex((entry) => entry.id === openingEntryId) : -1;
		if (startIdx === -1) return fallback;
		for (let i = branch.length - 1; i >= startIdx; i--) {
			const entry = branch[i];
			if (!entry) continue;
			const origin = entryTurnOrigin(entry);
			if (!origin || !isDecisiveOrigin(origin)) continue;
			if (origin.k === "owner-channel") return { isAuthorized: () => this.isOwnerChannelLive(origin), origin };
			return undefined;
		}
		return fallback;
	}

	/** Resolves the governing authorization for postflight claim correction on the turn opened by `opening`. */
	resolvePostflightAuthorization(opening: AgentMessage, fallback?: () => boolean): (() => boolean) | undefined {
		return this.resolvePostflightScope(opening, fallback ? { isAuthorized: fallback } : undefined)?.isAuthorized;
	}

	/** Derives repeatable scope (authorization + owner-channel origin) for a restored refusal on the branch. */
	restoredRefusalScope(refusal?: AssistantMessage): RunAuthorizationScope | undefined {
		const manager = this.getSessionManager();
		const branch = manager.getBranch();
		const isTranscript = (entry: (typeof branch)[number]): boolean =>
			entry.type === "message" ||
			(entry.type === "custom_message" && !isHostContextEntry(entry)) ||
			entry.type === "compaction" ||
			entry.type === "branch_summary";
		let refusalIdx = -1;
		if (refusal) {
			const refusalEntryId = manager.getMessageEntryId?.(refusal);
			if (refusalEntryId) refusalIdx = branch.findLastIndex((entry) => entry.id === refusalEntryId);
		}
		if (refusalIdx === -1) {
			for (let i = branch.length - 1; i >= 0; i--) {
				const entry = branch[i];
				if (!entry || !isTranscript(entry)) continue;
				if (
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.stopReason === "error"
				) {
					refusalIdx = i;
				}
				break;
			}
		}
		if (refusalIdx === -1) return undefined;
		const refusalEntry = branch[refusalIdx];
		let correlatedTerminal: (typeof branch)[number] | undefined;
		if (refusalEntry) {
			for (let i = branch.length - 1; i > refusalIdx; i--) {
				const entry = branch[i];
				if (entry?.type === "provider_request_terminal" && entry.assistantMessageEntryId === refusalEntry.id) {
					correlatedTerminal = entry;
					break;
				}
			}
		}
		let correlatedSnapshot: Extract<(typeof branch)[number], { type: "request_snapshot" }> | undefined;
		if (correlatedTerminal?.type === "provider_request_terminal") {
			for (let i = refusalIdx - 1; i >= 0; i--) {
				const entry = branch[i];
				if (entry?.type === "request_snapshot" && entry.requestId === correlatedTerminal.requestId) {
					correlatedSnapshot = entry;
					break;
				}
			}
		} else {
			const terminatedRequestIds = new Set<string>();
			for (let i = refusalIdx - 1; i >= 0; i--) {
				const entry = branch[i];
				if (!entry) continue;
				if (entry.type === "provider_request_terminal") {
					terminatedRequestIds.add(entry.requestId);
					continue;
				}
				if (entry.type === "request_snapshot") {
					if (terminatedRequestIds.has(entry.requestId)) continue;
					correlatedSnapshot = entry;
					break;
				}
				if (isTranscript(entry)) break;
			}
		}
		const noOwnerChannel = correlatedSnapshot?.requestOwnerChannel === "none";
		if (correlatedSnapshot?.requestOwnerChannel !== undefined && correlatedSnapshot.requestOwnerChannel !== "none") {
			const origin = ownerChannelTurnOrigin(correlatedSnapshot.requestOwnerChannel);
			return { isAuthorized: () => this.isOwnerChannelLive(origin), origin };
		}
		if (correlatedSnapshot?.requestGoverningOrigin === "owner-typed") {
			return { origin: { v: 1, k: "owner-typed" } };
		}
		if (correlatedSnapshot?.requestGoverningOrigin === "none") {
			return undefined;
		}
		const isSameRunNonDecisive = (customOrigin: TurnOriginRecord | undefined): boolean =>
			customOrigin !== undefined &&
			!isDecisiveOrigin(customOrigin) &&
			(customOrigin.k === "extension-message" || customOrigin.k === "worker-result");
		const continuationOrigin = (index: number, details: unknown): TurnOriginRecord | undefined => {
			const ref = ordinaryWorkContinuationRef(details);
			if (!ref) return undefined;
			const openIdx = branch.findIndex((item) => item.id === ref.openingEntryId);
			if (openIdx === -1 || openIdx >= index) return undefined;
			return governingOrdinaryWorkOrigin(branch.slice(0, index), {
				openingEntryId: ref.openingEntryId,
				frontierEntryId: branch[index - 1]?.id ?? ref.openingEntryId,
			});
		};
		const isRetriedInterruptedRequest = (
			terminalIdx: number,
			requestId: string,
			retriedIds: ReadonlySet<string>,
		): boolean => {
			for (let k = terminalIdx - 1; k >= 0; k--) {
				const prev = branch[k];
				if (!prev) continue;
				if (prev.type === "request_snapshot" && prev.requestId === requestId) return false;
				if (
					prev.type === "message" &&
					prev.message.role === "assistant" &&
					prev.message.stopReason === "error" &&
					retriedIds.has(prev.id)
				) {
					return true;
				}
			}
			return false;
		};
		const trackRetryLink = (
			entryIdx: number,
			entry: (typeof branch)[number],
			interruptedIds: Set<string>,
			retriedIds: Set<string>,
			crossedExtensionContext: boolean,
		): "stop" | "skip" | "none" => {
			if (entry.type === "provider_request_terminal" && entry.outcome === "interrupted") {
				const retried = isRetriedInterruptedRequest(entryIdx, entry.requestId, retriedIds);
				if (!retried) interruptedIds.add(entry.requestId);
				if (crossedExtensionContext && !retried) {
					return "stop";
				}
				return "skip";
			}
			if (entry.type === "request_snapshot") {
				if (!interruptedIds.has(entry.requestId) && entry.retryOfAssistantEntryId) {
					retriedIds.add(entry.retryOfAssistantEntryId);
				}
				return "skip";
			}
			return "none";
		};
		const claimOrigin = (index: number): TurnOriginRecord | undefined => {
			let sawExtensionContext = false;
			const interruptedIds = new Set<string>();
			const retriedIds = new Set<string>();
			for (let j = index - 1; j >= 0; j--) {
				const entry = branch[j];
				if (!entry || isHostContextEntry(entry)) continue;
				const linkState = trackRetryLink(j, entry, interruptedIds, retriedIds, sawExtensionContext);
				if (linkState === "stop") return undefined;
				if (linkState === "skip") continue;
				if (entry.type === "custom_message") {
					if (entry.customType === "claim_delivery") {
						if (sawExtensionContext) return undefined;
						continue;
					}
					if (entry.customType === ORDINARY_WORK_CONTINUATION_TYPE) return continuationOrigin(j, entry.details);
					const customOrigin = entryTurnOrigin(entry);
					if (isSameRunNonDecisive(customOrigin)) {
						sawExtensionContext = true;
						continue;
					}
					return customOrigin;
				}
				if (entry.type !== "message") continue;
				if (
					entry.message.role === "toolResult" ||
					(entry.message.role === "assistant" && entry.message.stopReason === "toolUse")
				)
					continue;
				if (entry.message.role === "assistant") {
					if (sawExtensionContext && !(entry.message.stopReason === "error" && retriedIds.has(entry.id)))
						return undefined;
					continue;
				}
				return entryTurnOrigin(entry);
			}
			return undefined;
		};
		let sawExtensionContext = false;
		const interruptedIds = new Set<string>();
		const retriedIds = new Set<string>();
		for (let i = refusalIdx; i >= 0; i--) {
			const entry = branch[i];
			if (!entry) continue;
			const linkState = trackRetryLink(i, entry, interruptedIds, retriedIds, sawExtensionContext);
			if (linkState === "stop") return undefined;
			if (linkState === "skip") continue;
			if (entry.type !== "message" && entry.type !== "custom_message") continue;
			if (isHostContextEntry(entry)) continue;
			let origin: TurnOriginRecord | undefined;
			if (entry.type === "custom_message") {
				if (entry.customType === ORDINARY_WORK_CONTINUATION_TYPE) {
					origin = continuationOrigin(i, entry.details);
				} else if (entry.customType === "claim_delivery") {
					origin = claimOrigin(i);
				} else {
					const customOrigin = entryTurnOrigin(entry);
					if (isSameRunNonDecisive(customOrigin)) {
						sawExtensionContext = true;
						continue;
					}
					origin = customOrigin;
				}
			} else {
				const role = entry.message.role;
				if (role === "toolResult" || (role === "assistant" && entry.message.stopReason === "toolUse")) continue;
				if (role === "assistant" && entry.message.stopReason === "error") {
					if (sawExtensionContext && !retriedIds.has(entry.id)) return undefined;
					continue;
				}
				origin = entryTurnOrigin(entry);
			}
			if (!origin) return undefined;
			if (origin.k === "owner-channel") {
				return noOwnerChannel ? undefined : { isAuthorized: () => this.isOwnerChannelLive(origin), origin };
			}
			return isDecisiveOrigin(origin) ? { origin } : undefined;
		}
		return undefined;
	}

	/** Derives repeatable channel authorization if the branch's latest turn ending in a refusal opened on an owner channel. */
	restoredRefusalAuthorization(refusal?: AssistantMessage): (() => boolean) | undefined {
		return this.restoredRefusalScope(refusal)?.isAuthorized;
	}

	/** Throws before provider dispatch if the active foreground run's authority or live channel delivery lapsed. */
	assertForegroundRequestAuthorized(): undefined {
		const live = this.getForeground().turnOrigin.live();
		if (live?.decidedInRun === true) {
			if (live.origin.k === "owner-channel" && !this.isOwnerChannelLive(live.origin))
				throw new RequestAuthorityRefusedError("Owner channel authority is no longer active.");
			return undefined;
		}
		this.getForeground().assertRunAuthorized?.();
		return undefined;
	}

	private hasCommittedBranchEntry(ref: string): boolean {
		const branch = this.getSessionManager().getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry?.type !== "message" || entry.message.role !== "user") continue;
			const origin = entryTurnOrigin(entry);
			if (origin?.k === "owner-channel" && origin.ref === ref) return true;
		}
		return false;
	}

	private isCommittedForegroundOwner(ref: string, kept: OwnerChannelRun | undefined): boolean {
		return this.isRunning(ref) && (kept?.committed === true || this.hasCommittedBranchEntry(ref));
	}

	/** Whether the foreground run in progress is the one the batch `ref` decided. */
	private isRunning(ref: string): boolean {
		const turnOrigin = this.getForeground().turnOrigin;
		const origin = turnOrigin.origin();
		return turnOrigin.isActive() && isRemoteOwnerOrigin(origin) && origin?.ref === ref;
	}
}

/** The channels core's liveness answer; a check that throws is not live. */
function answersLive(live: () => boolean): boolean {
	try {
		return live();
	} catch {
		return false;
	}
}
