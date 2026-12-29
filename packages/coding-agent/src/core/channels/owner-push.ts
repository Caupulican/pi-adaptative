/**
 * Updates the harness pushes to the owner's own chats (`ownerConversations`, learned from admitted owner messages): at
 * most one push per key ever (the journal's `push:<key>` records, kept a week), `ownerPushPerHour` per channel over a
 * rolling hour and then one line a hour saying how many more wait, each recorded before it is sent (a crash loses a push
 * rather than sending it twice). A push is Pi's own words: bounded to `MAX_OWNER_PUSH_CHARS`, refused when it looks like
 * it holds a secret, and never a third party's message text or a held answer in full. A held draft's presentation is the
 * one longer push (its complete rendering, fenced) and goes only to the chat whose turn held it.
 *
 * A notice (`tell`) is the one kind of push a session sends about work no phone turn opened: its caller writes the
 * words (a waiting call's notice carries the line the session's status shows that call by). Only the session that
 * serves a channel sends on it, so a notice from any other session of the agent directory waits in the channel's
 * journal and the serving session sends it as that key's push (`drain`): at once when the journal directory's watch
 * tells it, and at its next channel pass otherwise.
 */

import { claimThenEffect } from "../../kernel/outbox.ts";
import { isProcessAlive } from "../../kernel/process-liveness.ts";
import type { ChannelChoice, ChannelProvider } from "../gateways/channel-provider.ts";
import { hasMaskableSecretText } from "../security/secret-text.ts";
import { shippedChannelDiagnostic } from "./built-in-providers.ts";
import {
	type ChannelJournal,
	type ChannelJournalState,
	type ChannelOwnerConversation,
	type ChannelOwnerNoticeRecord,
	DAY_MS,
	digest,
} from "./channel-journal.ts";
import type { ResolvedChannelPolicy } from "./channel-policy.ts";
import {
	attachChannelSendAuthorize,
	ChannelAuthorizationError,
	channelSendDisposition,
	isChannelSendPermanentUnsent,
	isChannelSendUnsent,
} from "./channel-transport.ts";
import { type ExpectedChannelHolder, matchesHolder, registerPendingCleanup } from "./control-fence-store.ts";
import { listedOwnerDigests } from "./owner-channel.ts";

/** The longest push but a draft presentation. */
export const MAX_OWNER_PUSH_CHARS = 600;
const HOUR_MS = 60 * 60 * 1000;
const OVERFLOW_PREFIX = "push:overflow:";

/** What a push needs of the channels core that hosts it. */
export interface OwnerPushHost {
	journal(channel: string): ChannelJournal;
	provider(channel: string): ChannelProvider | undefined;
	/** The policy while the channel carries owner authority in this session (wired, shipped, listed); else undefined. */
	ownerPolicy(channel: string): ResolvedChannelPolicy | undefined;
	/** The channels that carry owner authority in this session. */
	ownerChannels(): readonly string[];
	/** Whether this session serves `channel` with its transport started: the only session that sends on it. */
	serves(channel: string, expectedHolder?: ExpectedChannelHolder): boolean;
	expectedHolder?(channel: string): ExpectedChannelHolder | undefined;
	checkCustody?(channel: string, expectedHolder?: ExpectedChannelHolder): "held" | "not_held" | "fault";
	checkJournalCustody?(channel: string, expectedHolder?: ExpectedChannelHolder): "held" | "not_held" | "fault";
	isProducerLive?(sessionId: string, pid: number, gen?: string): boolean;
	onFault?(channel: string): void;
	onRetryScheduled?(): void;
	now(): number;
	warn(message: string): void;
}

/** How one push is sent: rated (counted against the hourly bound) and to one conversation or every owner chat. */
interface PushOptions {
	readonly rated: boolean;
	/** The one conversation it goes to (a draft presentation); every listed owner chat otherwise. */
	readonly to?: string;
	/** With `to`: the sender digest that conversation must have been learned from. */
	readonly from?: string;
	/** Exempt from `MAX_OWNER_PUSH_CHARS` (a draft presentation). */
	readonly long?: boolean;
	/** One-tap answers under the push (a draft presentation's two decisions), where the transport shows them. */
	readonly choices?: readonly ChannelChoice[];
	/** Expected journal holder tuple verified before mutating or sending on the channel. */
	readonly expectedHolder?: ExpectedChannelHolder;
}

type PushPlan =
	| { readonly kind: "skip" }
	| {
			readonly kind: "send";
			readonly k: string;
			readonly targets: readonly ChannelOwnerConversation[];
			readonly text: string;
			/** Whether this send is the push itself (it carries the choices) or the line that says more are waiting. */
			readonly own: boolean;
			readonly attemptAt?: number;
			readonly debitAt: number;
	  };

function presentationKey(draftId: string, conversationKey: string): string {
	return `draft:${draftId}:${digest(conversationKey).slice(0, 12)}`;
}

function bounded(text: string): string {
	return text.length > MAX_OWNER_PUSH_CHARS ? `${text.slice(0, MAX_OWNER_PUSH_CHARS - 1)}…` : text;
}

const pendingNoticeFinalizations = new Map<string, () => boolean>();
const pendingNoticeAdmissions = new Map<string, () => boolean>();
const pendingNoticeRetractions = new Map<string, () => boolean>();

function flushPendingNoticeMap(map: Map<string, () => boolean>, journalPath: string, onFault?: () => void): boolean {
	const prefix = `${journalPath}\0`;
	for (const [key, work] of [...map.entries()]) {
		if (!key.startsWith(prefix)) continue;
		try {
			if (work()) map.delete(key);
			else {
				onFault?.();
				return false;
			}
		} catch {
			onFault?.();
			return false;
		}
	}
	return true;
}

function noticeInFlightRecord(
	holder: ExpectedChannelHolder,
	attemptAt: number,
	k: string,
	kind: "own" | "overflow",
	debitAt: number,
): NonNullable<ChannelOwnerNoticeRecord["inFlight"]> {
	return {
		attemptAt,
		sessionId: holder.sessionId,
		pid: holder.pid ?? process.pid,
		phase: "target",
		k,
		kind,
		debitAt,
		...(holder.gen ? { gen: holder.gen } : {}),
	};
}

function dispatchHasDurableEvidence(entry: ChannelOwnerNoticeRecord, kind: "own" | "overflow" | undefined): boolean {
	if (kind === "overflow") {
		return (
			(entry.overflowTargets?.deliveredTo?.length ?? 0) > 0 || (entry.overflowTargets?.ambiguousTo?.length ?? 0) > 0
		);
	}
	return (entry.deliveredTo?.length ?? 0) > 0 || (entry.ambiguousTo?.length ?? 0) > 0;
}

function noticeHasPartialProgress(entry: ChannelOwnerNoticeRecord): boolean {
	return (
		(entry.deliveredTo?.length ?? 0) > 0 ||
		(entry.ambiguousTo?.length ?? 0) > 0 ||
		(entry.permanentTo?.length ?? 0) > 0 ||
		(entry.overflowTargets?.deliveredTo?.length ?? 0) > 0 ||
		(entry.overflowTargets?.ambiguousTo?.length ?? 0) > 0 ||
		(entry.overflowTargets?.permanentTo?.length ?? 0) > 0
	);
}

function planPushInState(
	state: ChannelJournalState,
	channel: string,
	k: string,
	text: string,
	options: PushOptions,
	policy: ResolvedChannelPolicy,
	listed: ReadonlySet<string>,
	now: number,
	notice?: {
		readonly index: number;
		readonly record: ChannelOwnerNoticeRecord;
		readonly holder: ExpectedChannelHolder;
	},
): PushPlan {
	const pushes = state.ownerPushes ?? [];
	// A presentation recorded but never shown (its send failed or the process ended) is sent again by `status`.
	const existing = pushes.find((entry) => entry.k === k);
	const hasPartialTargets =
		(notice?.record.deliveredTo?.length ?? 0) > 0 ||
		(notice?.record.ambiguousTo?.length ?? 0) > 0 ||
		(notice?.record.permanentTo?.length ?? 0) > 0;
	if (existing && !hasPartialTargets && (options.to === undefined || options.rated || existing.c !== undefined))
		return { kind: "skip" };
	const baseTargets = (state.ownerConversations ?? []).filter(
		(conversation) =>
			listed.has(conversation.senderDigest) &&
			(options.to === undefined || conversation.conversationKey === options.to) &&
			(options.from === undefined || conversation.senderDigest === options.from),
	);
	const handledOwn = new Set([
		...(notice?.record.deliveredTo ?? []),
		...(notice?.record.ambiguousTo ?? []),
		...(notice?.record.permanentTo ?? []),
	]);
	const ownTargets = baseTargets.filter((c) => !handledOwn.has(c.conversationKey));
	if (ownTargets.length === 0) return { kind: "skip" };
	const attemptAt = pushes.reduce((max, entry) => Math.max(max, entry.at), now - 1) + 1;
	if (options.rated && policy.ownerPushPerHour === 0) return { kind: "skip" };
	if (options.rated && !(notice && existing)) {
		const recent = pushes.filter((entry) => now - entry.at < HOUR_MS);
		const rated = recent.filter((entry) => !entry.k.startsWith(OVERFLOW_PREFIX));
		if (rated.length >= policy.ownerPushPerHour) {
			let suppressed = state.ownerPushSuppressed ?? 0;
			if (notice?.record.overflowCounted !== true) {
				suppressed += 1;
				state.ownerPushSuppressed = suppressed;
			}
			const existingOv = notice?.record.overflowTargets;
			if (recent.some((entry) => entry.k.startsWith(OVERFLOW_PREFIX) && entry.k !== existingOv?.k))
				return { kind: "skip" };
			const handledOv = new Set([
				...(existingOv?.deliveredTo ?? []),
				...(existingOv?.ambiguousTo ?? []),
				...(existingOv?.permanentTo ?? []),
			]);
			const ovTargets = baseTargets.filter((c) => !handledOv.has(c.conversationKey));
			if (ovTargets.length === 0) return { kind: "skip" };
			const overflowKey = existingOv?.k ?? `${OVERFLOW_PREFIX}${attemptAt}`;
			const existingOvPush = pushes.find((entry) => entry.k === overflowKey);
			const debitAt = existingOvPush ? existingOvPush.at : attemptAt;
			if (!existingOvPush) state.ownerPushes = [...pushes, { k: overflowKey, at: attemptAt }];
			if (notice && state.ownerNotices) {
				state.ownerNotices[notice.index] = {
					...notice.record,
					overflowCounted: true,
					inFlight: noticeInFlightRecord(notice.holder, attemptAt, overflowKey, "overflow", debitAt),
					overflowTargets: { ...(existingOv ?? {}), k: overflowKey },
				};
			}
			return {
				kind: "send",
				k: overflowKey,
				targets: ovTargets,
				text: `${Math.max(1, suppressed)} more update(s) waiting past channels.${channel}.ownerPushPerHour; send status.`,
				own: false,
				attemptAt,
				debitAt,
			};
		}
	}
	const debitAt = notice && existing ? existing.at : attemptAt;
	if (!existing) state.ownerPushes = [...pushes, { k, at: attemptAt }];
	else if (!notice) existing.at = attemptAt;
	if (notice && state.ownerNotices) {
		state.ownerNotices[notice.index] = {
			...notice.record,
			inFlight: noticeInFlightRecord(notice.holder, attemptAt, k, "own", debitAt),
		};
	}
	return { kind: "send", k, targets: ownTargets, text, own: true, attemptAt, debitAt };
}

interface DispatchOutcome {
	readonly delivered: readonly string[];
	readonly ambiguous: readonly string[];
	readonly permanentUnsent: readonly string[];
	readonly transientUnsent: readonly string[];
	readonly authSkipped: readonly string[];
	readonly custodyFault: readonly string[];
}

interface DispatchTargetsResult {
	readonly outcome: DispatchOutcome;
	readonly perTargetPersistFailed: boolean;
	readonly attemptedCount: number;
}

function buildUpdatedNotice(
	base: ChannelOwnerNoticeRecord,
	deliveredTo: readonly string[],
	ambiguousTo: readonly string[],
	permanentTo: readonly string[],
	retryAt: number | undefined,
	attempts: number | undefined,
	overflowTargets?: ChannelOwnerNoticeRecord["overflowTargets"],
): ChannelOwnerNoticeRecord {
	return {
		key: base.key,
		text: base.text,
		at: base.at,
		...(base.overflowCounted ? { overflowCounted: true as const } : {}),
		...(deliveredTo.length > 0 ? { deliveredTo } : {}),
		...(ambiguousTo.length > 0 ? { ambiguousTo } : {}),
		...(permanentTo.length > 0 ? { permanentTo } : {}),
		...(retryAt !== undefined ? { retryAt } : {}),
		...(attempts !== undefined ? { attempts } : {}),
		...(overflowTargets !== undefined ? { overflowTargets } : {}),
	};
}

export class OwnerPush {
	private readonly host: OwnerPushHost;
	private readonly inFlightPresentations = new Set<string>();
	private readonly inFlightNotices = new Set<string>();
	private readonly admittedChannels = new Map<string, Set<string>>();
	constructor(host: OwnerPushHost) {
		this.host = host;
	}
	private recordAdmittedChannel(key: string, channel: string): void {
		let channels = this.admittedChannels.get(key);
		if (!channels) {
			channels = new Set();
			this.admittedChannels.set(key, channels);
		}
		channels.add(channel);
	}
	private custodyOf(channel: string, holder: ExpectedChannelHolder | undefined): "held" | "not_held" | "fault" {
		if (this.host.checkCustody) return this.host.checkCustody(channel, holder);
		return this.host.serves(channel, holder) ? "held" : "not_held";
	}

	/** Push `text` once for `key` to every owner chat of `channel`; resolves whether it was sent. */
	async push(channel: string, key: string, text: string, expectedHolder?: ExpectedChannelHolder): Promise<boolean> {
		const said = bounded(text);
		if (hasMaskableSecretText(said)) return false;
		const holder = expectedHolder ?? this.host.expectedHolder?.(channel);
		if (!this.queueNotice(channel, key, said)) {
			const admitKey = `${this.host.journal(channel).path}\0${key}`;
			registerPendingCleanup(pendingNoticeAdmissions, "notice-admit", admitKey, () => {
				if (!this.queueNotice(channel, key, said, false)) return false;
				this.host.onRetryScheduled?.();
				return true;
			});
			return false;
		}
		const custody = this.custodyOf(channel, holder);
		if (custody === "fault") {
			this.host.onFault?.(channel);
			return false;
		}
		if (custody !== "held") return false;
		return (await this.drainInternal(channel, holder, key)).deliveredTarget;
	}

	/**
	 * A held draft's presentation to one chat of `senderDigest` (the one whose turn held it, or the one asking `status`,
	 * then unrated). It counts as shown only once the send resolved; `status` sends again one recorded but never shown.
	 */
	present(
		channel: string,
		draftId: string,
		presentation: { readonly text: string; readonly choices: readonly ChannelChoice[] },
		conversationKey: string,
		senderDigest: string,
		rated: boolean,
		expectedHolder?: ExpectedChannelHolder,
	): Promise<boolean> {
		return this.send(channel, presentationKey(draftId, conversationKey), presentation.text, {
			rated,
			to: conversationKey,
			from: senderDigest,
			long: true,
			expectedHolder,
			...(presentation.choices.length > 0 ? { choices: presentation.choices } : {}),
		});
	}

	/** Whether any channel carries owner authority in this session now. */
	hasOwnerChannel(): boolean {
		return this.host.ownerChannels().length > 0;
	}

	/**
	 * Tell the owner once for `key` on every channel that carries owner authority in this session: durably admitted to
	 * `ownerNotices` and drained immediately where held. Returns `false` if any channel failed durable admission.
	 */
	tell(key: string, text: string, retractable = false): boolean {
		const said = bounded(text);
		if (hasMaskableSecretText(said)) return true;
		let allQueued = true;
		for (const channel of this.host.ownerChannels()) {
			if (!this.queueNotice(channel, key, said, true, retractable)) {
				allQueued = false;
				continue;
			}
			const holder = this.host.expectedHolder?.(channel);
			const custody = this.custodyOf(channel, holder);
			if (custody === "fault") this.host.onFault?.(channel);
			else if (custody === "held") void this.drain(channel, holder);
		}
		return allQueued;
	}

	/** Take back a notice no session sent yet: what it told of no longer waits. A sent one stays sent. */
	retract(key: string): boolean {
		let allOk = true;
		const channels = new Set([...this.host.ownerChannels(), ...(this.admittedChannels.get(key) ?? [])]);
		const clearAdmitted = (channel: string): void => {
			const recorded = this.admittedChannels.get(key);
			if (!recorded) return;
			recorded.delete(channel);
			if (recorded.size === 0) this.admittedChannels.delete(key);
		};
		for (const channel of channels) {
			const journal = this.host.journal(channel);
			const retractMapKey = `${journal.path}\0${key}`;
			pendingNoticeAdmissions.delete(retractMapKey);
			const applyRetract = (): boolean => {
				journal.update(
					() => this.host.now(),
					(state) => {
						const notices = state.ownerNotices;
						const idx = notices?.findIndex((notice) => notice.key === key) ?? -1;
						if (idx === -1 || !notices) return;
						const entry = notices[idx]!;
						if (entry.inFlight) {
							if (entry.retracted !== true) {
								const next = [...notices];
								next[idx] = { ...entry, retracted: true };
								state.ownerNotices = next;
							}
							return;
						}
						const next = notices.filter((notice) => notice.key !== key);
						state.ownerNotices = next.length > 0 ? next : undefined;
					},
				);
				clearAdmitted(channel);
				return true;
			};
			try {
				applyRetract();
				pendingNoticeRetractions.delete(retractMapKey);
			} catch {
				allOk = false;
				this.host.onFault?.(channel);
				registerPendingCleanup(pendingNoticeRetractions, "notice-retract", retractMapKey, () => {
					const ok = applyRetract();
					if (ok) this.host.onRetryScheduled?.();
					return ok;
				});
			}
		}
		return allOk;
	}

	/** Send the notices left for the owner on a channel this session serves, oldest first, each as its key's push. */
	async drain(channel: string, expectedHolder?: ExpectedChannelHolder): Promise<boolean> {
		const holder = expectedHolder ?? this.host.expectedHolder?.(channel);
		return (await this.drainInternal(channel, holder)).ok;
	}
	private async drainInternal(
		channel: string,
		holder: ExpectedChannelHolder | undefined,
		targetKey?: string,
	): Promise<{ readonly ok: boolean; readonly deliveredTarget: boolean }> {
		let deliveredTarget = false;
		const journalPath = this.host.journal(channel).path;
		const onFault = () => this.host.onFault?.(channel);
		if (
			!flushPendingNoticeMap(pendingNoticeAdmissions, journalPath, onFault) ||
			!flushPendingNoticeMap(pendingNoticeRetractions, journalPath, onFault) ||
			!flushPendingNoticeMap(pendingNoticeFinalizations, journalPath, onFault)
		) {
			return { ok: false, deliveredTarget };
		}
		while (true) {
			const transportCustody = this.custodyOf(channel, holder);
			if (transportCustody === "fault") {
				onFault();
				return { ok: false, deliveredTarget };
			}
			const journalCustody =
				transportCustody === "held"
					? "held"
					: holder && this.host.checkJournalCustody
						? this.host.checkJournalCustody(channel, holder)
						: "not_held";
			if (journalCustody === "fault") {
				onFault();
				return { ok: false, deliveredTarget };
			}
			if (journalCustody !== "held" || !holder) return { ok: true, deliveredTarget };
			const policy = this.host.ownerPolicy(channel);
			const provider = this.host.provider(channel);
			if (transportCustody !== "held" || !policy || !provider) {
				let snap: ChannelJournalState;
				try {
					snap = this.host.journal(channel).read().result;
				} catch {
					onFault();
					return { ok: false, deliveredTarget };
				}
				const checkNow = this.host.now();
				const needsCleanup = (snap.ownerNotices ?? []).some(
					(e) =>
						e.inFlight !== undefined ||
						e.retracted === true ||
						(typeof e.at === "number" && checkNow - e.at >= DAY_MS),
				);
				if (needsCleanup) {
					try {
						this.host.journal(channel).update(
							() => this.host.now(),
							(state, lockedNow) => {
								if (!matchesHolder(state.holder, holder)) return;
								this.settleNoticesInState(state, journalPath, lockedNow, false);
							},
						);
					} catch {
						onFault();
						return { ok: false, deliveredTarget };
					}
				}
				return { ok: true, deliveredTarget };
			}
			const listed = listedOwnerDigests(channel, policy, provider);
			type DrainStep =
				| { readonly kind: "done" | "stop" | "skip" }
				| {
						readonly kind: "send";
						readonly notice: ChannelOwnerNoticeRecord;
						readonly plan: Extract<PushPlan, { readonly kind: "send" }>;
				  };
			let step: DrainStep;
			try {
				step = this.host.journal(channel).update(
					() => this.host.now(),
					(state, lockedNow): DrainStep => {
						if (!matchesHolder(state.holder, holder)) return { kind: "stop" };
						const noticeIdx = this.settleNoticesInState(state, journalPath, lockedNow, true);
						if (noticeIdx === -1) return { kind: "done" };
						const notice = state.ownerNotices![noticeIdx]!;
						const removeNotice = (): void => {
							const rest = (state.ownerNotices ?? []).filter((entry) => entry.key !== notice.key);
							state.ownerNotices = rest.length > 0 ? rest : undefined;
						};
						if (hasMaskableSecretText(notice.text) || notice.text.length > MAX_OWNER_PUSH_CHARS) {
							removeNotice();
							return { kind: "skip" };
						}
						const k = `push:${notice.key}`;
						const plan = planPushInState(
							state,
							channel,
							k,
							notice.text,
							{ rated: true, expectedHolder: holder },
							policy,
							listed,
							lockedNow,
							{ index: noticeIdx, record: notice, holder },
						);
						if (plan.kind === "skip") {
							removeNotice();
							return { kind: "skip" };
						}
						const updated = state.ownerNotices?.[noticeIdx] ?? notice;
						return { kind: "send", notice: structuredClone(updated), plan };
					},
				).result;
			} catch {
				onFault();
				return { ok: false, deliveredTarget };
			}
			if (step.kind === "skip") continue;
			if (step.kind !== "send") return { ok: true, deliveredTarget };
			const noticeMapKey = `${journalPath}\0${step.notice.key}`;
			this.inFlightNotices.add(noticeMapKey);
			let outcome: DispatchOutcome;
			let perTargetPersistFailed = false;
			let attemptedCount = 0;
			try {
				({ outcome, perTargetPersistFailed, attemptedCount } = await this.dispatchTargets(
					channel,
					provider,
					step.plan,
					{},
					holder,
					step.notice.key,
				));
			} finally {
				this.inFlightNotices.delete(noticeMapKey);
			}
			if (targetKey === step.notice.key && step.plan.own && outcome.delivered.length > 0) {
				deliveredTarget = true;
			}
			const hasUnattemptedTargets = attemptedCount < step.plan.targets.length;
			let persistedRetryAt = false;
			const runFinalization = (fromRetry: boolean): boolean => {
				persistedRetryAt = false;
				this.host.journal(channel).update(
					() => this.host.now(),
					(state, lockedNow) => {
						const notices = state.ownerNotices ?? [];
						const current = notices.find((entry) => entry.key === step.notice.key);
						if (!current || current.inFlight?.attemptAt !== step.plan.attemptAt) return;
						const replaceNotice = (updated: ChannelOwnerNoticeRecord | undefined): void => {
							const next = updated
								? notices.map((entry) => (entry.key === step.notice.key ? updated : entry))
								: notices.filter((entry) => entry.key !== step.notice.key);
							state.ownerNotices = next.length > 0 ? next : undefined;
						};
						const retryableRemaining =
							perTargetPersistFailed ||
							hasUnattemptedTargets ||
							outcome.authSkipped.length > 0 ||
							outcome.transientUnsent.length > 0 ||
							outcome.custodyFault.length > 0;
						const needsTransientBackoff =
							perTargetPersistFailed || outcome.transientUnsent.length > 0 || outcome.custodyFault.length > 0;
						const prev = step.plan.own ? current : current.overflowTargets;
						const mergedDelivered = [...new Set([...(prev?.deliveredTo ?? []), ...outcome.delivered])];
						const mergedAmbiguous = [...new Set([...(prev?.ambiguousTo ?? []), ...outcome.ambiguous])];
						const mergedPermanent = [...new Set([...(prev?.permanentTo ?? []), ...outcome.permanentUnsent])];
						const hasDurable = mergedDelivered.length > 0 || mergedAmbiguous.length > 0;
						if (!hasDurable) {
							this.releaseClaimInState(state, step.plan.k, step.plan.debitAt);
						}
						if (current.retracted === true || !retryableRemaining) {
							replaceNotice(undefined);
							return;
						}
						const attempts = needsTransientBackoff ? (current.attempts ?? 0) + 1 : current.attempts;
						const retryAt = needsTransientBackoff
							? lockedNow + Math.min(60_000, 1_000 * 2 ** ((attempts ?? 1) - 1))
							: undefined;
						if (retryAt !== undefined) persistedRetryAt = true;
						if (step.plan.own) {
							replaceNotice(
								buildUpdatedNotice(
									current,
									mergedDelivered,
									mergedAmbiguous,
									mergedPermanent,
									retryAt,
									attempts,
									current.overflowTargets,
								),
							);
						} else {
							const nextOverflowTargets =
								hasDurable || mergedPermanent.length > 0
									? {
											k: step.plan.k,
											...(mergedDelivered.length > 0 ? { deliveredTo: mergedDelivered } : {}),
											...(mergedAmbiguous.length > 0 ? { ambiguousTo: mergedAmbiguous } : {}),
											...(mergedPermanent.length > 0 ? { permanentTo: mergedPermanent } : {}),
										}
									: undefined;
							replaceNotice(
								buildUpdatedNotice(
									{ ...current, overflowCounted: true },
									current.deliveredTo ?? [],
									current.ambiguousTo ?? [],
									current.permanentTo ?? [],
									retryAt,
									attempts,
									nextOverflowTargets,
								),
							);
						}
					},
				);
				if (fromRetry) this.host.onRetryScheduled?.();
				return true;
			};
			try {
				runFinalization(false);
				if (persistedRetryAt) this.host.onRetryScheduled?.();
			} catch {
				registerPendingCleanup(pendingNoticeFinalizations, "notice-final", noticeMapKey, () =>
					runFinalization(true),
				);
				onFault();
				return { ok: false, deliveredTarget };
			}
			if (perTargetPersistFailed || outcome.custodyFault.length > 0) return { ok: false, deliveredTarget };
			if (hasUnattemptedTargets || outcome.authSkipped.length > 0 || outcome.transientUnsent.length > 0) {
				return { ok: true, deliveredTarget };
			}
		}
	}
	private settleNoticesInState(
		state: ChannelJournalState,
		journalPath: string,
		lockedNow: number,
		pickNextSend: boolean,
	): number {
		let noticeIdx = -1;
		for (let i = 0; i < (state.ownerNotices?.length ?? 0); i++) {
			const entry = state.ownerNotices![i]!;
			const mapKey = `${journalPath}\0${entry.key}`;
			if (this.inFlightNotices.has(mapKey) || pendingNoticeFinalizations.has(mapKey)) continue;
			let current: ChannelOwnerNoticeRecord = entry;
			if (entry.inFlight) {
				const live = this.host.isProducerLive
					? this.host.isProducerLive(entry.inFlight.sessionId, entry.inFlight.pid, entry.inFlight.gen)
					: isProcessAlive(entry.inFlight.pid);
				if (live) continue;
				const { inFlight: staleInFlight, ...restEntry } = entry;
				current = restEntry;
				if (staleInFlight.target !== undefined) {
					const target = staleInFlight.target;
					const pushes = state.ownerPushes ?? [];
					const hasOwnDebit =
						staleInFlight.kind === "own" ||
						(staleInFlight.kind === undefined && pushes.some((p) => p.k === `push:${entry.key}`));
					const hasOverflowDebit =
						staleInFlight.kind === "overflow" ||
						(staleInFlight.kind === undefined &&
							entry.overflowTargets !== undefined &&
							pushes.some((p) => p.k === entry.overflowTargets!.k));
					const markOwn = hasOwnDebit || !hasOverflowDebit;
					const ov = hasOverflowDebit
						? (entry.overflowTargets ?? {
								k: staleInFlight.k ?? `${OVERFLOW_PREFIX}${staleInFlight.attemptAt}`,
							})
						: entry.overflowTargets;
					current = {
						...restEntry,
						...(markOwn ? { ambiguousTo: [...new Set([...(entry.ambiguousTo ?? []), target])] } : {}),
						...(hasOverflowDebit && ov
							? {
									overflowTargets: {
										...ov,
										ambiguousTo: [...new Set([...(ov.ambiguousTo ?? []), target])],
									},
								}
							: {}),
					};
				} else if (staleInFlight.phase === "target") {
					if (!dispatchHasDurableEvidence(current, staleInFlight.kind) && staleInFlight.k !== undefined) {
						if (staleInFlight.debitAt !== undefined) {
							this.releaseClaimInState(state, staleInFlight.k, staleInFlight.debitAt);
						} else {
							const existing = (state.ownerPushes ?? []).find((p) => p.k === staleInFlight.k);
							if (
								existing &&
								existing.at <= staleInFlight.attemptAt &&
								existing.c === undefined &&
								existing.u === undefined
							) {
								this.releaseClaimInState(state, existing.k, existing.at);
							}
						}
					}
				} else {
					const pushKey = `push:${entry.key}`;
					const alreadyRecorded = (state.ownerPushes ?? []).some(
						(p) => p.k === pushKey || (entry.overflowTargets !== undefined && p.k === entry.overflowTargets.k),
					);
					if (!noticeHasPartialProgress(entry) && alreadyRecorded) {
						const kept = state.ownerNotices!.filter((n) => n.key !== entry.key);
						state.ownerNotices = kept.length > 0 ? kept : undefined;
						i--;
						continue;
					}
				}
				state.ownerNotices![i] = current;
			}
			if (current.retracted === true || lockedNow - current.at >= DAY_MS) {
				const kept = state.ownerNotices!.filter((n) => n.key !== current.key);
				state.ownerNotices = kept.length > 0 ? kept : undefined;
				i--;
				continue;
			}
			if (!pickNextSend || (current.retryAt ?? 0) > lockedNow) continue;
			noticeIdx = i;
			break;
		}
		return noticeIdx;
	}
	private queueNotice(channel: string, key: string, said: string, warnOnError = true, retractable = false): boolean {
		if (retractable) this.recordAdmittedChannel(key, channel);
		try {
			this.host.journal(channel).update(
				() => this.host.now(),
				(state, lockedNow) => {
					if (
						state.ownerNotices?.some((entry) => entry.key === key) ||
						state.ownerPushes?.some((entry) => entry.k === `push:${key}`)
					)
						return;
					state.ownerNotices = [...(state.ownerNotices ?? []), { key, text: said, at: lockedNow }];
				},
			);
			return true;
		} catch (error) {
			this.host.onFault?.(channel);
			if (warnOnError) {
				this.host.warn(
					`Channel ${channel}: a notice for the owner was not recorded (${error instanceof Error ? error.message : String(error)}).`,
				);
			}
			return false;
		}
	}

	/** When the presentation of `draftId` was sent to `conversationKey`; undefined if it never was. */
	presentedAt(channel: string, draftId: string, conversationKey: string): number | undefined {
		const k = `push:${presentationKey(draftId, conversationKey)}`;
		return this.host
			.journal(channel)
			.read()
			.result.ownerPushes?.find((entry) => entry.k === k && entry.c === conversationKey)?.at;
	}

	/** Updates the hourly bound kept from the owner since the last `status`; the count is cleared by the read. */
	takeSuppressed(channel: string, expectedHolder?: ExpectedChannelHolder): number {
		const holder = expectedHolder ?? this.host.expectedHolder?.(channel);
		return this.host.journal(channel).update(
			() => this.host.now(),
			(state) => {
				if (holder && !matchesHolder(state.holder, holder)) return 0;
				const count = state.ownerPushSuppressed ?? 0;
				state.ownerPushSuppressed = undefined;
				return count;
			},
		).result;
	}
	private releaseClaimInState(state: ChannelJournalState, k: string, attemptAt?: number): void {
		if (!state.ownerPushes) return;
		const remaining = state.ownerPushes.filter(
			(entry) =>
				!(
					entry.k === k &&
					(attemptAt === undefined || entry.at === attemptAt) &&
					entry.c === undefined &&
					entry.u === undefined
				),
		);
		state.ownerPushes = remaining.length > 0 ? remaining : undefined;
	}
	private async dispatchTargets(
		channel: string,
		provider: ChannelProvider,
		plan: Extract<PushPlan, { readonly kind: "send" }>,
		options: Pick<PushOptions, "choices"> & { readonly rated?: boolean },
		holder: ExpectedChannelHolder | undefined,
		noticeKey?: string,
	): Promise<DispatchTargetsResult> {
		const delivered: string[] = [];
		const ambiguous: string[] = [];
		const permanentUnsent: string[] = [];
		const transientUnsent: string[] = [];
		const authSkipped: string[] = [];
		const custodyFault: string[] = [];
		let sawCustodyFault = false;
		const rated = noticeKey !== undefined || options.rated === true;
		const authorizeTarget = (senderDigest: string, expectedTarget?: string): boolean => {
			const policy = this.host.ownerPolicy(channel);
			const providerLive = this.host.provider(channel) === provider;
			const custody = this.custodyOf(channel, holder);
			if (custody === "fault") {
				sawCustodyFault = true;
				this.host.onFault?.(channel);
				return false;
			}
			if (
				custody !== "held" ||
				policy === undefined ||
				(rated && policy.ownerPushPerHour <= 0) ||
				!providerLive ||
				!listedOwnerDigests(channel, policy, provider).has(senderDigest)
			) {
				return false;
			}
			if (noticeKey !== undefined) {
				const retractMapKey = `${this.host.journal(channel).path}\0${noticeKey}`;
				if (pendingNoticeRetractions.has(retractMapKey)) return false;
				try {
					const snap = this.host.journal(channel).read().result;
					if (!holder || !matchesHolder(snap.holder, holder)) return false;
					const notice = snap.ownerNotices?.find((entry) => entry.key === noticeKey);
					if (
						!notice ||
						notice.retracted === true ||
						notice.inFlight?.attemptAt !== plan.attemptAt ||
						(expectedTarget !== undefined && notice.inFlight?.target !== expectedTarget)
					) {
						return false;
					}
				} catch {
					sawCustodyFault = true;
					this.host.onFault?.(channel);
					return false;
				}
			}
			return true;
		};
		const consumeFault = (): boolean => {
			const hit = sawCustodyFault;
			sawCustodyFault = false;
			return hit;
		};
		type TargetOutcomeKind = "delivered" | "ambiguous" | "permanent" | "transient" | "auth_skipped" | "custody_fault";
		const pushTargetOutcome = (conversationKey: string, kind: TargetOutcomeKind): void => {
			if (kind === "delivered") delivered.push(conversationKey);
			else if (kind === "ambiguous") ambiguous.push(conversationKey);
			else if (kind === "permanent") permanentUnsent.push(conversationKey);
			else if (kind === "transient") transientUnsent.push(conversationKey);
			else if (kind === "custody_fault") custodyFault.push(conversationKey);
			else authSkipped.push(conversationKey);
		};
		const classifyErrorKind = (error: unknown): TargetOutcomeKind => {
			if (error instanceof ChannelAuthorizationError) {
				return consumeFault() ? "custody_fault" : "auth_skipped";
			}
			const said = shippedChannelDiagnostic(provider, error);
			const kind: TargetOutcomeKind = isChannelSendPermanentUnsent(error)
				? "permanent"
				: isChannelSendUnsent(error)
					? "transient"
					: "ambiguous";
			const status = kind === "ambiguous" ? "may have been delivered" : "was not sent";
			this.host.warn(`Channel ${channel}: an update for the owner ${status}${said ? ` (${said})` : ""}.`);
			return kind;
		};
		const recordTargetOutcome = (conversationKey: string, kind: TargetOutcomeKind): void => {
			if (noticeKey === undefined) return;
			const addIf = (list: readonly string[] | undefined, active: boolean) =>
				active ? [...new Set([...(list ?? []), conversationKey])] : list;
			this.host.journal(channel).update(
				() => this.host.now(),
				(state) => {
					const notices = state.ownerNotices ?? [];
					const idx = notices.findIndex((entry) => entry.key === noticeKey);
					if (idx === -1) return;
					const current = notices[idx]!;
					if (!current.inFlight || current.inFlight.attemptAt !== plan.attemptAt) return;
					const { target: _cleared, ...inFlightWithoutTarget } = current.inFlight;
					if (plan.own) {
						const nextD = addIf(current.deliveredTo, kind === "delivered");
						const nextA = addIf(current.ambiguousTo, kind === "ambiguous");
						const nextP = addIf(current.permanentTo, kind === "permanent");
						notices[idx] = {
							...current,
							inFlight: inFlightWithoutTarget,
							...(nextD?.length ? { deliveredTo: nextD } : {}),
							...(nextA?.length ? { ambiguousTo: nextA } : {}),
							...(nextP?.length ? { permanentTo: nextP } : {}),
						};
					} else {
						const prevOv = current.overflowTargets ?? { k: plan.k };
						const ovD = addIf(prevOv.deliveredTo, kind === "delivered");
						const ovA = addIf(prevOv.ambiguousTo, kind === "ambiguous");
						const ovP = addIf(prevOv.permanentTo, kind === "permanent");
						notices[idx] = {
							...current,
							inFlight: inFlightWithoutTarget,
							overflowTargets: {
								k: plan.k,
								...(ovD?.length ? { deliveredTo: ovD } : {}),
								...(ovA?.length ? { ambiguousTo: ovA } : {}),
								...(ovP?.length ? { permanentTo: ovP } : {}),
							},
						};
					}
				},
			);
		};
		let perTargetPersistFailed = false;
		let attemptedCount = 0;
		for (const target of plan.targets) {
			attemptedCount++;
			sawCustodyFault = false;
			if (!authorizeTarget(target.senderDigest)) {
				if (consumeFault()) {
					custodyFault.push(target.conversationKey);
					break;
				}
				authSkipped.push(target.conversationKey);
				continue;
			}
			let stopAfterTarget = false;
			const markPersistFailed = (): void => {
				perTargetPersistFailed = true;
				stopAfterTarget = true;
				this.host.onFault?.(channel);
			};
			try {
				const run = await claimThenEffect({
					claim: () => {
						if (noticeKey === undefined || !holder) return target;
						let preSendStatus: "ok" | "not_holder" | "fault" = "ok";
						try {
							preSendStatus = this.host.journal(channel).update(
								() => this.host.now(),
								(state): "ok" | "not_holder" => {
									if (!matchesHolder(state.holder, holder)) return "not_holder";
									const notices = state.ownerNotices ?? [];
									const idx = notices.findIndex((entry) => entry.key === noticeKey);
									if (idx === -1) return "not_holder";
									const current = notices[idx]!;
									if (
										current.retracted === true ||
										!current.inFlight ||
										current.inFlight.attemptAt !== plan.attemptAt
									)
										return "not_holder";
									const pushes = state.ownerPushes ?? [];
									if (!pushes.some((entry) => entry.k === plan.k)) {
										state.ownerPushes = [...pushes, { k: plan.k, at: plan.debitAt }];
									}
									notices[idx] = {
										...current,
										inFlight: { ...current.inFlight, target: target.conversationKey },
									};
									return "ok";
								},
							).result;
						} catch {
							preSendStatus = "fault";
						}
						if (preSendStatus === "not_holder") {
							authSkipped.push(target.conversationKey);
							stopAfterTarget = true;
							return undefined;
						}
						if (preSendStatus === "fault") {
							custodyFault.push(target.conversationKey);
							stopAfterTarget = true;
							this.host.onFault?.(channel);
							return undefined;
						}
						return target;
					},
					effect: async () => {
						sawCustodyFault = false;
						await provider.send(
							attachChannelSendAuthorize(
								{
									conversationKey: target.conversationKey,
									address: target.address,
									text: plan.text,
									kind: "message",
									eventId: `push:${digest(`${plan.k}:${target.conversationKey}`).slice(0, 16)}`,
									...(plan.own && options.choices && provider.capabilities?.choices
										? { choices: options.choices }
										: {}),
								},
								() => authorizeTarget(target.senderDigest, target.conversationKey),
							),
						);
					},
					classifyFailure: channelSendDisposition,
					release: (_claim, error) => {
						const kind = classifyErrorKind(error);
						pushTargetOutcome(target.conversationKey, kind);
						recordTargetOutcome(target.conversationKey, kind);
					},
					onReleaseFailed: markPersistFailed,
					onUnknownOutcome: (_claim, error) => {
						const kind = classifyErrorKind(error);
						pushTargetOutcome(target.conversationKey, kind);
						try {
							recordTargetOutcome(target.conversationKey, kind);
						} catch {
							markPersistFailed();
						}
					},
					settle: () => {
						pushTargetOutcome(target.conversationKey, "delivered");
						recordTargetOutcome(target.conversationKey, "delivered");
					},
				});
				if (run.kind === "settle_unrecorded") markPersistFailed();
			} catch {
				// Failure was classified, warned, bucketed, and recorded by release/onUnknownOutcome.
			}
			if (stopAfterTarget) break;
		}
		return {
			outcome: { delivered, ambiguous, permanentUnsent, transientUnsent, authSkipped, custodyFault },
			perTargetPersistFailed,
			attemptedCount,
		};
	}
	private async send(channel: string, key: string, text: string, options: PushOptions): Promise<boolean> {
		const policy = this.host.ownerPolicy(channel);
		const provider = this.host.provider(channel);
		if (!policy || !provider || hasMaskableSecretText(text)) return false;
		if (!options.long && text.length > MAX_OWNER_PUSH_CHARS) return false;
		const holder = options.expectedHolder ?? this.host.expectedHolder?.(channel);
		if (this.host.expectedHolder !== undefined && !holder) return false;
		const journalPath = this.host.journal(channel).path;
		if (!flushPendingNoticeMap(pendingNoticeFinalizations, journalPath, () => this.host.onFault?.(channel))) {
			return false;
		}
		const listed = listedOwnerDigests(channel, policy, provider);
		const k = `push:${key}`;
		const inFlightKey = options.to !== undefined ? `${channel}\0${k}` : undefined;
		if (inFlightKey !== undefined && this.inFlightPresentations.has(inFlightKey)) return false;
		let plan: PushPlan;
		try {
			plan = this.host.journal(channel).update(
				() => this.host.now(),
				(state, lockedNow): PushPlan => {
					if (holder && !matchesHolder(state.holder, holder)) return { kind: "skip" };
					return planPushInState(state, channel, k, text, options, policy, listed, lockedNow);
				},
			).result;
		} catch (error) {
			this.host.onFault?.(channel);
			this.host.warn(
				`Channel ${channel}: an update for the owner was not recorded (${error instanceof Error ? error.message : String(error)}); it is not sent.`,
			);
			return false;
		}
		if (plan.kind === "skip") return false;
		const trackInFlight = plan.own && inFlightKey !== undefined;
		if (trackInFlight) this.inFlightPresentations.add(inFlightKey);
		let sent = false;
		let ambiguousFailure = false;
		try {
			const { outcome } = await this.dispatchTargets(channel, provider, plan, options, holder);
			const confirmedAt = this.host.now();
			sent = outcome.delivered.length > 0;
			ambiguousFailure = outcome.ambiguous.length > 0;
			if (plan.own && plan.attemptAt !== undefined && options.to !== undefined) {
				if (sent) this.markShown(channel, plan.k, options.to, confirmedAt);
				else if (ambiguousFailure) this.markPresentationUncertain(channel, plan.k, options.to, plan.attemptAt);
			}
			if (!sent && !ambiguousFailure) {
				const releaseMapKey = `${journalPath}\0direct-release:${plan.k}:${plan.debitAt}`;
				const applyRelease = (): boolean => {
					this.host.journal(channel).update(
						() => this.host.now(),
						(state) => {
							this.releaseClaimInState(state, plan.k, plan.debitAt);
						},
					);
					return true;
				};
				try {
					applyRelease();
					pendingNoticeFinalizations.delete(releaseMapKey);
				} catch {
					registerPendingCleanup(pendingNoticeFinalizations, "direct-release", releaseMapKey, () => {
						const ok = applyRelease();
						if (ok) this.host.onRetryScheduled?.();
						return ok;
					});
					this.host.onFault?.(channel);
				}
			}
		} finally {
			if (trackInFlight) this.inFlightPresentations.delete(inFlightKey);
		}
		return sent;
	}
	private updateUnshownPush(
		channel: string,
		k: string,
		mutate: (entry: NonNullable<ChannelJournalState["ownerPushes"]>[number]) => void,
		onError?: (error: unknown) => void,
	): void {
		try {
			this.host.journal(channel).update(
				() => this.host.now(),
				(state) => {
					const entry = state.ownerPushes?.find((push) => push.k === k);
					if (!entry || entry.c !== undefined) return;
					mutate(entry);
				},
			);
		} catch (error) {
			onError?.(error);
		}
	}

	/** A presentation's send resolved: from now on it counts as shown to `conversationKey`, at this time. */
	private markShown(channel: string, k: string, conversationKey: string, shownAt: number): void {
		this.updateUnshownPush(
			channel,
			k,
			(entry) => {
				entry.c = conversationKey;
				delete entry.u;
				entry.at = shownAt;
			},
			(error) => {
				this.host.warn(
					`Channel ${channel}: a shown held action was not recorded (${error instanceof Error ? error.message : String(error)}); status shows it again.`,
				);
			},
		);
	}

	/** Records an unconfirmed presentation send without claiming positive proof of delivery (`c`). */
	private markPresentationUncertain(channel: string, k: string, conversationKey: string, attemptAt: number): void {
		this.updateUnshownPush(channel, k, (entry) => {
			if (entry.at === attemptAt) entry.u = conversationKey;
		});
	}
}
