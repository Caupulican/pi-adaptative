/**
 * What a root session does when a run ends on its provider's usage limit. A subscription's used-up usage that resets at
 * a stated time (`provider-admission/usage-reset.ts`, the rule a worker's attempt ladder reads too) is waited out without
 * a question. Once the run has settled with the transcript still ending on the refusal (no failover moved the work to
 * another model, no queued input ran), one wall alarm on the provider admission clock is armed for the reset and the
 * owner is told when the session continues; at the alarm the session continues what the refusal stopped. A goal a usage or rate
 * limit stopped is resumed and continued; otherwise the stopped turn is continued from its transcript. Nothing is
 * continued when anything ran since the refusal (the owner's own words, a wake): the transcript's last message is then no
 * longer the refusal, and a goal no longer stopped is not resumed. A reset the recorded exhaustion moved later (another
 * process met the limit again) re-arms the alarm for it.
 *
 * A metered (API-key) model's refusal, one that states no reset, one whose reset is too near to be a usage reset, and a
 * rate limit the turn's own retry waits out (its stated delay within the retry's limit, whose backoff the owner may cancel)
 * arm nothing: those stop as before. A worker process's session arms nothing: its attempt ladder waits for it. The alarm
 * lives in this process; after a restart or a switch to the session (`restoreWait`) the wait is armed again from what the
 * session kept: a goal the limit stopped waits for the reset its stop recorded, otherwise a transcript still ending on the
 * refusal waits for the reset that refusal stated, counted from when it arrived; the owner is told when it continues, or
 * that it continues now. Its notices are held until the session has a listener. A Codex usage limit also says whether
 * the account holds a usage reset to redeem (`/usage`); a redeemed reset ends the wait at once.
 *
 * How each wait ended is recorded in the transcript (`usage-wake-record.ts`): resumed, lapsed (nothing waited on it any
 * more), failed, or declined by the owner's stop. A stop a record answers is not waited out again, here or by a host reading the closed session; a continuation that
 * threw is tried again after a delay that grows with each failure in a row, up to a bound, never given up.
 */

import {
	type Api,
	type AssistantMessage,
	listOpenAICodexRateLimitResetCredits,
	type Model,
	modelsAreEqual,
} from "@caupulican/pi-ai";
import { type ClassifiedError, classifyFailure } from "../kernel/reliability/index.ts";
import type { TurnOriginRecord } from "../kernel/turn-origin-stamp.ts";
import type { AgentMessage } from "../kernel/types.ts";
import type { GoalSessionController } from "./goals/goal-session-controller.ts";
import type { GoalState, GoalStopModel } from "./goals/goal-state.ts";
import { interfaceText } from "./language/interface-text.ts";
import type { ModelRegistryContract } from "./model-registry-contract.ts";
import { awaitPreflight } from "./preflight.ts";
import { usageResetWaitMs } from "./provider-admission/usage-reset.ts";
import { bindAccountRead } from "./request-auth.ts";
import type { RunAuthorizationScope } from "./turn-origin.ts";
import {
	latestUsageWake,
	recordUsageWake,
	type UsageWakeLog,
	type UsageWakeRecord,
	type UsageWakeWriter,
	usageStopContinuesAt,
	usageWakeRetryDelayMs,
} from "./usage-wake-record.ts";
import { alarmAt, type TimerPort, type WallAlarm } from "./util/timer-port.ts";

/** The session's transcript: its messages, and the entries the wait's records are read from and written to. */
export interface UsageTranscript {
	readonly agent: {
		readonly state: { readonly model: Model<Api> | undefined; readonly messages: readonly AgentMessage[] };
	};
	readonly sessionManager: UsageWakeLog & UsageWakeWriter;
}

export interface UsageResetResumeDeps {
	/** False in a worker process's session, whose attempt ladder waits out its usage reset. */
	readonly enabled: boolean;
	/** The provider admission clock: the clock the recorded exhaustions are kept on. */
	readonly clock: TimerPort;
	readonly modelRegistry: Pick<ModelRegistryContract, "find" | "isUsingSubscription" | "getApiKeyAndHeaders">;
	/** The longest stated delay the turn's own retry waits out (`retry.provider.maxRetryDelayMs`). */
	inRunRetryMaxMs(): number;
	/** The quota exhaustion recorded for a model ref and its reset, when one holds. */
	modelExhaustion(ref: string): { readonly until: number | undefined } | undefined;
	readonly transcript: UsageTranscript;
	waitForIdle(): Promise<void>;
	isDisposed(): boolean;
	goals(): Pick<GoalSessionController, "getState" | "resumeUsageLimitedGoal">;
	/** Continue the stopped turn from its transcript, its trailing refusal dropped. */
	continueTurn(
		isCurrent: () => boolean,
		isAuthorized?: () => boolean,
		inheritedOrigin?: TurnOriginRecord,
	): Promise<boolean>;
	/** Capture repeatable authorization for the run that just hit a usage stop. */
	captureRunAuthorization?(): (() => boolean) | undefined;
	/** Capture paired repeatable authorization and owner-channel identity for the run that just hit a usage stop. */
	captureRunScope?(): RunAuthorizationScope | undefined;
	/** Derive repeatable authorization from the restored branch before continuing a trailing refusal. */
	restoredRefusalAuthorization?(): (() => boolean) | undefined;
	/** Derive paired repeatable authorization and owner-channel identity from the restored branch. */
	restoredRefusalScope?(refusal?: AssistantMessage): RunAuthorizationScope | undefined;
	/** Tell the owner now, or hold the notice until the session has a listener. */
	warn(message: string): void;
}

/** The wait a restore found: when it ends, and whether it is a goal's that a usage or rate limit stopped. */
export interface RestoredUsageWait {
	readonly until: number;
	readonly goal: boolean;
}

interface PendingResume {
	readonly ref: string;
	readonly provider: string;
	/** The refusal that stopped the turn; absent for a goal's wait restored from its record, which resumes the goal only. */
	readonly refusal?: AssistantMessage;
	/** When the stop was made: a wake record at or after it answers it. */
	readonly stopAt: number;
	readonly at: number;
	readonly isAuthorized?: () => boolean;
	readonly inheritedOrigin?: TurnOriginRecord;
	readonly alarm: WallAlarm;
}

export class UsageResetResume {
	private pending: PendingResume | undefined;
	private waking: { readonly pending: PendingResume; readonly stop: number } | undefined;
	private settling:
		| {
				readonly stop: number;
				readonly refusal: AssistantMessage;
				readonly isAuthorized?: () => boolean;
		  }
		| undefined;
	/** Counts the stops seen, so a stop settling after a newer one arms nothing. */
	private stops = 0;
	private readonly resetOffered = new Set<string>();
	private resetLookup?: AbortController;
	private resetCheck?: { account: string; controller: AbortController; verify(): void };
	private readonly deps: UsageResetResumeDeps;

	constructor(deps: UsageResetResumeDeps) {
		this.deps = deps;
	}

	/** Whether an active, authorized usage-reset wait is settling, waking, or armed for `refusal`. */
	hasPendingResetFor(refusal: AssistantMessage): boolean {
		if (this.deps.isDisposed()) return false;
		const candidates: {
			readonly refusal: AssistantMessage;
			readonly stopAt: number;
			readonly at: number;
			readonly isAuthorized?: () => boolean;
		}[] = [];
		if (this.settling) {
			candidates.push({
				refusal: this.settling.refusal,
				stopAt: this.settling.refusal.timestamp,
				at: this.deps.clock.now(),
				isAuthorized: this.settling.isAuthorized,
			});
		}
		if (this.waking && this.waking.stop === this.stops && !this.pending && this.waking.pending.refusal) {
			candidates.push({
				refusal: this.waking.pending.refusal,
				stopAt: this.waking.pending.stopAt,
				at: this.waking.pending.at,
				isAuthorized: this.waking.pending.isAuthorized,
			});
		}
		if (this.pending?.refusal) {
			candidates.push({
				refusal: this.pending.refusal,
				stopAt: this.pending.stopAt,
				at: this.pending.at,
				isAuthorized: this.pending.isAuthorized,
			});
		}
		if (candidates.length === 0) return false;
		const prior = latestUsageWake(this.deps.transcript.sessionManager);
		return candidates.some(
			(candidate) =>
				(!candidate.isAuthorized || candidate.isAuthorized()) &&
				isSameRefusal(candidate.refusal, refusal) &&
				this.modelStillSelected(candidate.refusal) &&
				isSameRefusal(this.lastMessage(), candidate.refusal) &&
				usageStopContinuesAt(candidate.stopAt, candidate.at, prior) !== undefined,
		);
	}

	/** A run ended on a classified provider failure no retry took. */
	runStopped(message: AssistantMessage, classified: ClassifiedError): void {
		const stop = ++this.stops;
		const scope = this.captureScope();
		const model = findRefusingModel(this.deps.modelRegistry, message.provider, message.model);
		if (model && classified.reason === "billing_or_quota") void this.offerCodexReset(model);
		const resetMs = model === undefined ? undefined : this.resetWaitMs(classified, model);
		if (resetMs !== undefined) {
			this.settling = {
				stop,
				refusal: message,
				...(scope?.isAuthorized ? { isAuthorized: scope.isAuthorized } : {}),
			};
			void this.settle(stop, message, this.deps.clock.now() + resetMs, scope);
		} else {
			this.settling = undefined;
		}
	}

	/**
	 * After a restart or a switch to this session, the wait its stop would have armed, from what the session kept. A goal a
	 * usage or rate limit stopped waits for the reset its stop stated, read from the goal's own record (the stop's time, the
	 * refusal it kept and the model that refused, on a subscription). Otherwise a transcript ending on a refusal waits for
	 * the reset that refusal stated, counted from its arrival, and the turn is continued at the reset as when the stop armed
	 * it. The same rule decides both: a stop with no stated reset, a metered model's and a near reset arm nothing. A reset
	 * already passed continues at once. The owner is told which; the wait found, undefined when there is none.
	 */
	restoreWait(goal: GoalState | undefined): RestoredUsageWait | undefined {
		const goalStopped = goal !== undefined && goalUsageStop(goal) !== undefined;
		const restored = this.pending ? { resume: this.pending, at: this.pending.at } : this.restoredStop(goal);
		if (!restored) return undefined;
		if (restored.resume.refusal && !goalStopped && !this.modelStillSelected(restored.resume.refusal)) {
			this.pending?.alarm.stop();
			this.pending = undefined;
			return undefined;
		}
		if (this.pending) return { until: this.pending.at, goal: goalStopped };
		const scope = restored.resume.refusal && !goalStopped ? this.restoredScope(restored.resume.refusal) : undefined;
		const resume =
			restored.resume.refusal && !goalStopped
				? {
						...restored.resume,
						...(scope?.isAuthorized ? { isAuthorized: scope.isAuthorized } : {}),
						...(scope?.origin ? { inheritedOrigin: scope.origin } : {}),
					}
				: restored.resume;
		this.arm(resume, restored.at);
		const words = interfaceText().notices.usageReset;
		this.deps.warn(
			restored.at > this.deps.clock.now()
				? words.sessionWaits(new Date(restored.at).toISOString())
				: words.sessionContinuesNow(),
		);
		return { until: restored.at, goal: goalStopped };
	}

	/** The wait a kept stop calls for ({@link restoredUsageStop}); none in a worker process's session. */
	private restoredStop(goal: GoalState | undefined): RestoredUsageStop | undefined {
		if (!this.deps.enabled) return undefined;
		return restoredUsageStop(
			this.lastMessage(),
			goal,
			latestUsageWake(this.deps.transcript.sessionManager),
			this.deps,
		);
	}

	private lastMessage(): AgentMessage | undefined {
		return this.deps.transcript.agent.state.messages.at(-1);
	}

	private modelStillSelected(refusal: AssistantMessage): boolean {
		return modelsAreEqual(this.deps.transcript.agent.state.model, { provider: refusal.provider, id: refusal.model });
	}

	private waitStillApplies(refusal: AssistantMessage | undefined): boolean {
		if (!refusal || this.modelStillSelected(refusal)) return true;
		const goal = this.deps.goals().getState();
		return goal !== undefined && goalUsageStop(goal) !== undefined;
	}

	/** The owner redeemed a usage reset for `provider`: a wait on it ends now, and a later limit is offered again. */
	noteUsageReset(provider: string): void {
		if (provider === "openai-codex") {
			this.cancelCreditRead();
			this.resetOffered.clear();
		}
		const pending = this.pending;
		if (pending?.provider === provider) this.arm(pending, this.deps.clock.now());
	}

	dispose(): void {
		this.settling = undefined;
		this.waking = undefined;
		this.pending?.alarm.stop();
		this.pending = undefined;
		this.cancelCreditRead();
	}

	private cancelCreditRead(): void {
		this.resetLookup?.abort();
		this.resetCheck?.controller.abort();
		this.resetLookup = undefined;
		this.resetCheck = undefined;
	}

	/** The usage reset a refusal on `model` is waited out for here ({@link usageResetWait}); none in a worker process's session. */
	private resetWaitMs(classified: ClassifiedError, model: Model<Api>): number | undefined {
		return this.deps.enabled ? usageResetWait(classified, model, this.deps) : undefined;
	}

	private captureScope(): RunAuthorizationScope | undefined {
		if (this.deps.captureRunScope) return this.deps.captureRunScope();
		const isAuthorized = this.deps.captureRunAuthorization?.();
		return isAuthorized ? { isAuthorized } : undefined;
	}

	private restoredScope(refusal: AssistantMessage): RunAuthorizationScope | undefined {
		if (this.deps.restoredRefusalScope) return this.deps.restoredRefusalScope(refusal);
		const isAuthorized = this.deps.restoredRefusalAuthorization?.();
		return isAuthorized ? { isAuthorized } : undefined;
	}

	/** Arms the wait once the stopped run has settled and nothing moved the work on from the refusal. */
	private async settle(
		stop: number,
		refusal: AssistantMessage,
		at: number,
		scope: RunAuthorizationScope | undefined,
	): Promise<void> {
		try {
			await this.deps.waitForIdle();
			if (stop !== this.stops || this.deps.isDisposed()) return;
			if (!isSameRefusal(this.lastMessage(), refusal) || !this.waitStillApplies(refusal)) return;
			const resume = {
				ref: `${refusal.provider}/${refusal.model}`,
				provider: refusal.provider,
				refusal,
				...(scope?.isAuthorized ? { isAuthorized: scope.isAuthorized } : {}),
				...(scope?.origin ? { inheritedOrigin: scope.origin } : {}),
			};
			this.arm({ ...resume, stopAt: refusal.timestamp }, at);
			this.deps.warn(interfaceText().notices.usageReset.sessionWaits(new Date(at).toISOString()));
		} finally {
			if (this.settling?.stop === stop) this.settling = undefined;
		}
	}

	/**
	 * A wall alarm for `at`: it fires once the clock reads `at`, however far off (no platform timer limit) and however long
	 * the machine slept meanwhile.
	 */
	private arm(resume: Omit<PendingResume, "at" | "alarm">, at: number): void {
		this.pending?.alarm.stop();
		const { ref, provider, refusal, stopAt, isAuthorized, inheritedOrigin } = resume;
		const alarm = alarmAt(this.deps.clock, at, () => {
			this.wake().catch((error: unknown) => {
				const detail = error instanceof Error ? error.message : String(error);
				this.deps.warn(interfaceText().notices.usageReset.sessionWakeNotRecorded(detail));
			});
		});
		this.pending = {
			ref,
			provider,
			...(refusal ? { refusal } : {}),
			...(isAuthorized ? { isAuthorized } : {}),
			...(inheritedOrigin ? { inheritedOrigin } : {}),
			stopAt,
			at,
			alarm,
		};
	}

	private async wake(): Promise<void> {
		const pending = this.pending;
		const stop = this.stops;
		this.pending = undefined;
		if (!pending || this.deps.isDisposed()) return;
		const activeWake = { pending, stop };
		this.waking = activeWake;
		try {
			const until = this.deps.modelExhaustion(pending.ref)?.until;
			if (until !== undefined && until > this.deps.clock.now() && this.waitStillApplies(pending.refusal)) {
				this.arm(pending, until);
				return;
			}
			await this.deps.waitForIdle();
			// A newer refusal re-armed the wait, or the session closed, while the foreground finished.
			if (this.pending || this.deps.isDisposed()) return;
			const transcript = this.deps.transcript.sessionManager;
			const prior = latestUsageWake(transcript);
			// The owner's stop declined this wait after it was armed (a failed try of the same stop is retried).
			if (usageStopContinuesAt(pending.stopAt, pending.at, prior) === undefined) return;
			// The goal the limit stopped continues, else the refused turn; neither waiting any more is an answer too, so a restore
			// does not wake for the stop again. Either continuation that throws is tried again after the backoff.
			let outcome: "resumed" | "lapsed";
			try {
				if (this.deps.goals().resumeUsageLimitedGoal()) outcome = "resumed";
				else if (
					pending.refusal &&
					this.modelStillSelected(pending.refusal) &&
					isSameRefusal(this.lastMessage(), pending.refusal)
				) {
					const refusal = pending.refusal;
					const continued = await this.deps.continueTurn(
						() =>
							!this.deps.isDisposed() &&
							stop === this.stops &&
							!this.pending &&
							(!pending.isAuthorized || pending.isAuthorized()) &&
							this.modelStillSelected(refusal) &&
							isSameRefusal(this.lastMessage(), refusal) &&
							usageStopContinuesAt(pending.stopAt, pending.at, latestUsageWake(transcript)) !== undefined,
						pending.isAuthorized,
						pending.inheritedOrigin,
					);
					outcome = continued ? "resumed" : "lapsed";
				} else outcome = "lapsed";
			} catch (error) {
				this.retryAfterFailure(pending, prior, error);
				return;
			}
			recordUsageWake(transcript, outcome, pending.stopAt, this.deps.clock.now(), 0);
		} finally {
			if (this.waking === activeWake) this.waking = undefined;
		}
	}

	/** A continuation of `pending` threw: it is tried again after the delay its failures in a row earn, and recorded failed. */
	private retryAfterFailure(pending: PendingResume, prior: UsageWakeRecord | undefined, error: unknown): void {
		const now = this.deps.clock.now();
		const failures = prior?.outcome === "failed" && pending.stopAt <= prior.stopAt ? prior.failures + 1 : 1;
		const retryAt = now + usageWakeRetryDelayMs(failures);
		this.arm(pending, retryAt);
		const detail = error instanceof Error ? error.message : String(error);
		this.deps.warn(interfaceText().notices.usageReset.sessionResumeFailed(detail, new Date(retryAt).toISOString()));
		recordUsageWake(this.deps.transcript.sessionManager, "failed", pending.stopAt, now, failures);
	}

	/**
	 * Codex answered that the subscription's usage limit is reached: say whether the account holds a usage reset it can
	 * redeem (`/usage`); once told, not again this session until a reset is redeemed. Only a notice the owner received
	 * uses up the episode; a check that found no reset or could not complete is made again on the next limit answer.
	 */
	private async offerCodexReset(model: Model<Api>): Promise<void> {
		const { provider } = model;
		if (provider !== "openai-codex" || this.deps.isDisposed()) return;
		this.resetLookup?.abort();
		const check = new AbortController();
		this.resetLookup = check;
		const signal = AbortSignal.any([check.signal, AbortSignal.timeout(15_000)]);
		try {
			const auth = await awaitPreflight(() => this.deps.modelRegistry.getApiKeyAndHeaders(model), signal);
			if (!auth.ok) return;
			const request = bindAccountRead(model, auth, signal);
			if (!request) return;
			this.resetLookup = undefined;
			const account = auth.providerAccountKey;
			if (this.resetCheck?.account === account) {
				try {
					this.resetCheck.verify();
					return;
				} catch {}
			}
			this.resetCheck?.controller.abort();
			if (this.resetOffered.has(account)) return;
			this.resetCheck = { account, controller: check, verify: request.verify };
			const summary = await awaitPreflight(
				() =>
					listOpenAICodexRateLimitResetCredits({
						accessToken: request.apiKey,
						credentialHeaders: request.credentialHeaders,
						baseUrl: request.model.baseUrl,
						fetch: request.fetch,
						signal,
					}),
				signal,
			);
			request.verify();
			if (summary.availableCount === 0) return;
			this.resetOffered.add(account);
			this.deps.warn(interfaceText().notices.usageReset.codexResetsAvailable(summary.availableCount));
		} catch (error) {
			if (check.signal.aborted || this.deps.isDisposed()) return;
			const detail = error instanceof Error ? error.message : String(error);
			this.deps.warn(interfaceText().notices.usageReset.codexResetCheckFailed(detail));
		} finally {
			if (this.resetLookup === check) this.resetLookup = undefined;
			if (this.resetCheck?.controller === check) this.resetCheck = undefined;
		}
	}
}

/** What the rule of a kept stop reads: the refusing model, whether it runs on a subscription, and the in-run retry's bound. */
export interface RestoredUsageRules {
	readonly modelRegistry: Pick<UsageResetResumeDeps["modelRegistry"], "find" | "isUsingSubscription">;
	/** The longest stated delay the turn's own retry waits out (`retry.provider.maxRetryDelayMs`). */
	inRunRetryMaxMs(): number;
}

function findRefusingModel(
	registry: RestoredUsageRules["modelRegistry"],
	provider: string,
	id: string,
): Model<Api> | undefined {
	const found = registry.find(provider, id);
	return modelsAreEqual(found, { provider, id }) ? found : undefined;
}

/**
 * A kept stop's wait: what continues at its end (the model's ref, its provider, the refusal the turn stopped on and when the
 * stop was made), and when.
 */
export interface RestoredUsageStop {
	readonly resume: {
		readonly ref: string;
		readonly provider: string;
		readonly refusal?: AssistantMessage;
		readonly stopAt: number;
	};
	readonly at: number;
}

/**
 * The wait a kept stop calls for, read from what a session keeps (no alarm, no clock): the goal's recorded stop first,
 * classified against the model whose refusal it recorded (a stop recorded without one is read from the transcript
 * instead), else the refusal `lastMessage`, the transcript's last message, is. The same rule as a live stop's
 * ({@link usageResetWait}); undefined when it calls for none. A reset the provider admission recorded later is not folded in.
 * `wake`, the session's latest wake record, answers a stop made at or before the one it names: resumed or declined, it calls for no
 * wait; failed, for the next try (`usageStopContinuesAt`).
 */
export function restoredUsageStop(
	lastMessage: AgentMessage | undefined,
	goal: GoalState | undefined,
	wake: UsageWakeRecord | undefined,
	rules: RestoredUsageRules,
): RestoredUsageStop | undefined {
	const kept = keptUsageStop(lastMessage, goal, rules);
	if (!kept) return undefined;
	const at = usageStopContinuesAt(kept.resume.stopAt, kept.at, wake);
	return at === undefined ? undefined : { resume: kept.resume, at };
}

function keptUsageStop(
	lastMessage: AgentMessage | undefined,
	goal: GoalState | undefined,
	rules: RestoredUsageRules,
): RestoredUsageStop | undefined {
	const stop = goal ? goalUsageStop(goal) : undefined;
	const model = stop?.refusedBy && findRefusingModel(rules.modelRegistry, stop.refusedBy.provider, stop.refusedBy.id);
	if (stop?.refusedBy && model) {
		const resetMs = usageResetWait(
			classifyFailure({ message: stop.refusal, provider: model.provider }),
			model,
			rules,
		);
		if (resetMs !== undefined)
			return {
				resume: {
					ref: `${stop.refusedBy.provider}/${stop.refusedBy.id}`,
					provider: stop.refusedBy.provider,
					stopAt: stop.at,
				},
				at: stop.at + resetMs,
			};
	}
	const refusal = lastMessage;
	if (refusal?.role !== "assistant" || refusal.stopReason !== "error" || !refusal.errorMessage) return undefined;
	const refusalModel = findRefusingModel(rules.modelRegistry, refusal.provider, refusal.model);
	if (!refusalModel) return undefined;
	const resetMs = usageResetWait(
		classifyFailure({ message: refusal.errorMessage, provider: refusal.provider }),
		refusalModel,
		rules,
	);
	if (resetMs === undefined) return undefined;
	const resume = {
		ref: `${refusal.provider}/${refusal.model}`,
		provider: refusal.provider,
		refusal,
		stopAt: refusal.timestamp,
	};
	return { resume, at: refusal.timestamp + resetMs };
}

/** The usage reset a refusal on `model` is waited out for; a rate limit the turn's own retry waits out is not. */
function usageResetWait(classified: ClassifiedError, model: Model<Api>, rules: RestoredUsageRules): number | undefined {
	const resetMs = usageResetWaitMs(classified, rules.modelRegistry.isUsingSubscription(model));
	if (resetMs === undefined) return undefined;
	return classified.reason === "rate_limit" && resetMs <= rules.inRunRetryMaxMs() ? undefined : resetMs;
}

/** The transcript still ends on the refusal: nothing ran after it. */
function isSameRefusal(last: AgentMessage | undefined, refusal: AssistantMessage): boolean {
	if (last === refusal) return true;
	return (
		last?.role === "assistant" &&
		last.provider === refusal.provider &&
		last.model === refusal.model &&
		last.stopReason === refusal.stopReason &&
		last.timestamp === refusal.timestamp &&
		last.errorMessage === refusal.errorMessage
	);
}

/**
 * The usage or rate limit that stopped `goal`, from its own record: the refusal its stop kept, when it stopped and the
 * model that refused (the latest system stop in its event history; a stop recorded before the model was kept names none);
 * undefined when another stop holds it or the stop is no longer in its history.
 */
export function goalUsageStop(
	goal: GoalState,
): { readonly refusal: string; readonly at: number; readonly refusedBy?: GoalStopModel } | undefined {
	const prefix =
		goal.status === "usage_limited" ? "billing_or_quota: " : goal.status === "blocked" ? "rate_limit: " : undefined;
	if (prefix === undefined || !goal.blockedReason?.startsWith(prefix)) return undefined;
	for (let index = goal.events.length - 1; index >= 0; index--) {
		const event = goal.events[index];
		if (event?.type !== "system_stop_goal") continue;
		const at = Date.parse(event.now);
		return event.status === goal.status && event.reason === goal.blockedReason && Number.isFinite(at)
			? {
					refusal: goal.blockedReason.slice(prefix.length),
					at,
					...(event.refusedBy ? { refusedBy: event.refusedBy } : {}),
				}
			: undefined;
	}
	return undefined;
}
