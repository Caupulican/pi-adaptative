/** One receipt-based review of interrupted ordinary work after session restoration, under foreground ownership. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import type { TurnOriginRecord } from "../kernel/turn-origin-stamp.ts";
import type { ForegroundRecoveryController, ForegroundSubmissionLease } from "./foreground-recovery-controller.ts";
import { governingOrdinaryWorkOrigin } from "./orchestration/ordinary-work-late-answer.ts";
import { ordinaryWorkContinuationRef } from "./orchestration/ordinary-work-policy.ts";
import type { OrdinaryWorkController, OrdinaryWorkRecord } from "./ordinary-work-controller.ts";
import { findUnansweredOrdinaryContinuation, reviewOrdinaryWork } from "./ordinary-work-settlement.ts";
import type { SettlementJudges } from "./system-one/settlement-judges.ts";

export interface OrdinaryWorkResumeHost {
	readonly manager?: SessionManager;
	readonly ownerChannel?: {
		isOwnerChannelLive(origin: TurnOriginRecord): boolean;
		isOwnerChannelRecoverable?(origin: TurnOriginRecord): boolean;
	};
	warn?(message: string): void;
	emitHostWarning?(message: string): void;
}

interface ScheduledResume {
	readonly expected: OrdinaryWorkRecord;
	readonly abort: AbortController;
}

const scheduled = new WeakMap<OrdinaryWorkController, ScheduledResume>();
const ownAdmission = new AsyncLocalStorage<true>();

export function hasPendingOrdinaryWorkResume(work: OrdinaryWorkController): boolean {
	return scheduled.has(work) && ownAdmission.getStore() !== true;
}

/** The ordinary-work record currently scheduled or executing under recovery resume, if any. */
export function scheduledOrdinaryWorkResume(work: OrdinaryWorkController): OrdinaryWorkRecord | undefined {
	return scheduled.get(work)?.expected;
}

/** Cancels only the scheduled ordinary-work recovery itself without aborting an unrelated foreground submission. */
export function cancelScheduledOrdinaryWorkResume(work: OrdinaryWorkController, reason: string): boolean {
	const entry = scheduled.get(work);
	if (!entry) return false;
	entry.abort.abort(reason);
	return true;
}

export function scheduleOrdinaryWorkResume(
	work: OrdinaryWorkController,
	foreground: ForegroundRecoveryController,
	judges: Pick<SettlementJudges, "decideOrdinaryWorkStop">,
	options: {
		readonly expected: OrdinaryWorkRecord;
		readonly manager: SessionManager;
		readonly inheritedOrigin?: TurnOriginRecord;
		mayDispatch(): boolean;
		warn(message: string): void;
	},
): void {
	if (scheduled.has(work)) return;
	const assertBranch = options.manager.captureBranchContext();
	const mayDispatch = (): boolean => {
		try {
			assertBranch();
			return options.mayDispatch();
		} catch {
			return false;
		}
	};
	const abort = new AbortController();
	scheduled.set(work, { expected: options.expected, abort });
	foreground.wakeIdleWaiters();
	void ownAdmission
		.run(true, async () => {
			let lease: ForegroundSubmissionLease | undefined;
			let signal: AbortSignal | undefined;
			try {
				if (abort.signal.aborted || !mayDispatch()) return;
				lease = await foreground.acquireSubmission(abort.signal);
				signal = AbortSignal.any([lease.signal, abort.signal]);
				foreground.beginTurnPreparation(lease);
				if (signal.aborted || !mayDispatch() || !work.isCurrent(options.expected)) return;
				const owned = lease;
				const mayStart = (): boolean => !signal!.aborted && mayDispatch();
				const pendingEntry = findUnansweredOrdinaryContinuation(options.manager.getBranch(), options.expected);
				const tail = foreground.getTranscriptTail();
				if (
					pendingEntry?.type === "custom_message" &&
					tail &&
					options.manager.getMessageEntryId(tail) === pendingEntry.id
				) {
					const ref = ordinaryWorkContinuationRef(pendingEntry.details);
					const recovered =
						ref && !ref.initiative
							? work.recoverCommittedContinuation(options.expected, {
									...(ref.responseMode === "answer_only" ? { responseMode: "answer_only" as const } : {}),
									reportingRevision: ref.reportingRevision,
								})
							: undefined;
					if (recovered && mayStart()) {
						await foreground.runCommittedPrompt(tail, lease, signal, mayStart, options.inheritedOrigin);
						return;
					}
				}
				const message = await reviewOrdinaryWork(work, judges, {
					expected: options.expected,
					signal,
					mayDispatch: () => {
						if (!mayStart()) return false;
						foreground.assertSubmissionCurrent(owned);
						return true;
					},
					warn: options.warn,
				});
				if (message && mayStart())
					await foreground.runAgentPrompt(message, lease, signal, undefined, mayStart, options.inheritedOrigin);
			} catch (error) {
				if (mayDispatch() && !(signal ?? abort.signal).aborted)
					options.warn(
						`Ordinary work recovery stopped: ${error instanceof Error ? error.message : String(error)}`,
					);
			} finally {
				scheduled.delete(work);
				try {
					if (lease && foreground.ownsSubmission(lease)) foreground.releaseSubmission(lease);
				} finally {
					foreground.wakeIdleWaiters();
				}
			}
		})
		.catch((error: unknown) => options.warn(`Ordinary work recovery cleanup failed: ${String(error)}`));
}

/**
 * Review the ordinary work a restored session recovered (an interrupted request, or one whose launched work reported
 * while it waited), once, under foreground ownership. Restored run modes call it after extensions, subscriptions and
 * any runtime-update recovery are ready.
 */
export function resumeRecoveredOrdinaryWork(
	work: OrdinaryWorkController,
	foreground: ForegroundRecoveryController,
	judges: Pick<SettlementJudges, "decideOrdinaryWorkStop">,
	host: OrdinaryWorkResumeHost,
): void {
	if (!work.mayReview()) return;
	const manager = host.manager ?? work.manager();
	const current = work.current();
	const origin = current ? governingOrdinaryWorkOrigin(manager.getBranch(), current) : undefined;
	const ownerChannelRecoverable = (): boolean =>
		origin?.k !== "owner-channel" ||
		!host.ownerChannel ||
		(host.ownerChannel.isOwnerChannelRecoverable?.(origin) ?? host.ownerChannel.isOwnerChannelLive(origin));
	if (!ownerChannelRecoverable()) return;
	const recovered = work.recover();
	if (recovered)
		scheduleOrdinaryWorkResume(work, foreground, judges, {
			expected: recovered.record,
			manager,
			inheritedOrigin: origin,
			mayDispatch: () => work.mayReview() && ownerChannelRecoverable(),
			warn: (message) => (host.warn ?? host.emitHostWarning)?.(message),
		});
}
