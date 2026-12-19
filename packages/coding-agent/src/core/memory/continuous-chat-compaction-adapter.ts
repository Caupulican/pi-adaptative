/**
 * Compaction port over the foreground's accepted provider prefix. A summary model that is the accepted request's own
 * model repeats that request's system prompt and tools, so the compaction reads the turns' cached prefix. Any other
 * summary model shares no cache with the turns: it gets the chat's own stable system prompt and no tools, so a call does
 * not pay for the foreground's prompt and tool schemas. The view and task go through the isolated request path. A reply
 * is plain text: a tool call or a stop other than "stop" fails the node. A node's requests all run on the model and
 * thinking level resolved when it opened: a different resolution (a fallback model, a changed setting) is refused, never
 * sent, so this lane cannot drift onto a costlier model.
 */

import { randomUUID } from "node:crypto";
import type { Api, Message, Model, Tool } from "@caupulican/pi-ai";
import { getProviderResponseAccount, type ProviderResponseAccount } from "@caupulican/pi-ai/stream";
import { type CacheLaneModel, sameCacheLane } from "../../kernel/cache-lane.ts";
import { countsAgainstDollars, type SemanticUsageLedgerIdentity } from "../../kernel/cost-contracts.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { IsolatedCompletionOptions, IsolatedCompletionResult } from "../../kernel/isolated-completion.ts";
import type { AgentContext } from "../../kernel/loop-config.ts";
import {
	isolatedCompletionError,
	logProviderLanePark,
	providerAdmissionRefusalOf,
} from "../../kernel/provider-admission-refusal.ts";
import { projectToolsForProvider } from "../../kernel/provider-tool-projection.ts";
import { classifyFailure } from "../../kernel/reliability/classifier.ts";
import type { FailureReason } from "../../kernel/reliability/failure-reason.ts";
import { computeRetryDelayMs, DEFAULT_RETRY_POLICY, sleepAbortable } from "../../kernel/reliability/retry.ts";
import { safeErrorMessage } from "../../kernel/types.ts";
import {
	type CompletionResponseUsageContract as CompletionResponseUsage,
	getUsageDeliveryRuntimePort,
	type ModelBilling,
	type SessionSemanticUsageDeliveryContract as SessionSemanticUsageDelivery,
} from "../../kernel/usage-delivery-contracts.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import type { TimerPort } from "../util/timer-port.ts";
import {
	buildContinuousChatAccountingDiagnostic,
	type ContinuousChatAccountingHoldDiagnostic,
} from "./continuous-chat-accounting-health.ts";
import type {
	ContinuousChatCompactionConversation,
	ContinuousChatCompactionPort,
	ContinuousChatCompactionPrefix,
	ContinuousChatDispatchHold,
} from "./continuous-chat-compaction.ts";
import { ContinuousChatAccountingHold } from "./continuous-chat-compaction.ts";
import { renderContinuousChatViewBlocks } from "./continuous-chat-projection.ts";
import { CONTINUOUS_CHAT_SYSTEM_PROMPT } from "./continuous-chat-prompt.ts";
import type { ContinuousChatSummaryModelResolution } from "./continuous-chat-settings.ts";
import {
	ContinuousChatAccountingBusy,
	ContinuousChatAccountingClaimWriteError,
	type ContinuousChatAccountingRepairResult,
	ContinuousChatAccountingUnresolved,
	type ContinuousChatAccountingWait,
	type ContinuousChatSpendMeter,
} from "./continuous-chat-spend.ts";
import type { ContinuousChatSummaryAdmission } from "./continuous-chat-summary-demand.ts";
import type { ContinuousChatNodeCoordinate } from "./continuous-chat-tree.ts";

/** The exact system prompt, tools and model of a provider request. A compaction on the same model repeats all three. */
export interface ContinuousChatPrefixSnapshot {
	systemPrompt: string;
	tools: readonly Tool[];
	model: CacheLaneModel | undefined;
}

/** The model and thinking level a node opened with; every request of the node runs on exactly these. */
interface PinnedSummary {
	model: Model<Api>;
	thinkingLevel: Extract<ContinuousChatSummaryModelResolution, { ok: true }>["thinkingLevel"];
}

function userText(text: string): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

/** The prefix an agent context sends, with its tools projected the way the request planner projects them. */
export function continuousChatPrefixOf(
	context: Pick<AgentContext, "systemPrompt" | "tools"> & { model?: CacheLaneModel },
): ContinuousChatPrefixSnapshot {
	return {
		systemPrompt: context.systemPrompt,
		tools: projectToolsForProvider(context.tools ?? []),
		model: context.model,
	};
}

/**
 * The accepted provider prefix. The accepted-request hook records it. Until a request is accepted, `resolve` falls back
 * to the agent's current prefix, which is what the next request will send.
 */
export class ContinuousChatPrefixSource {
	private accepted: ContinuousChatPrefixSnapshot | undefined;

	/** Records what an accepted provider request sent: its system prompt and tools, and the model that cached them. */
	record(context: { systemPrompt?: string; tools?: readonly Tool[] }, model: CacheLaneModel): void {
		this.accepted = { systemPrompt: context.systemPrompt ?? "", tools: context.tools ?? [], model };
	}

	/** Discards the recorded snapshot, so `resolve` falls back to the agent's current prefix again. */
	reset(): void {
		this.accepted = undefined;
	}

	current(): ContinuousChatPrefixSnapshot | undefined {
		return this.accepted;
	}

	resolve(fallback: () => ContinuousChatPrefixSnapshot): ContinuousChatPrefixSnapshot {
		return this.accepted ?? fallback();
	}
}

/** Background compaction port. `validate()` reports availability without controlling chat activation. */
export interface ContinuousChatCompactionAdapterPort extends ContinuousChatCompactionPort {
	/** Throws one actionable Error when the configured summary model cannot run the chat's compactions. */
	validate(): void;
	/** Read-only inspection of any owner-actionable unresolved accounting hold. */
	inspectAccountingHold?(): ContinuousChatAccountingHoldDiagnostic | undefined;
	/** Inspects accounting health, logging and publishing any transition into or out of an owner-actionable hold. */
	checkAccountingHealth?(): ContinuousChatAccountingHoldDiagnostic | undefined;
	/** Operator-acknowledged clearing of unrecoverable spend holds. */
	acknowledgeAccountingHold?(): ContinuousChatAccountingRepairResult;
}

export interface ContinuousChatCompactionAdapterDeps {
	/** The owner's isolated completion, `ReflectionController.runIsolatedCompletion`. */
	complete(options: IsolatedCompletionOptions): Promise<IsolatedCompletionResult>;
	/** The getter the runtime also receives as `prefixHead`, so a compaction and its job agree on the snapshot. */
	prefixHead(): ContinuousChatPrefixSnapshot;
	/** The configured summary model, checked now: setting, registry, egress and thinking level. */
	summary(): ContinuousChatSummaryModelResolution;
	/** Resolved once when a job opens, so physical responses retain their original session owner. */
	usage(): SessionSemanticUsageDelivery;
	/** The summaries' daily spend, shared across projects: new claims wait once its limit is reached. */
	spend: ContinuousChatSpendMeter;
	/**
	 * The model registry's billing: the daily limit then counts and holds metered summaries only, and a summary on a
	 * subscription model is held by its plan's usage windows instead.
	 */
	billing?: ModelBilling;
	/** Notifies the session when a summary model fails at runtime so `summary()` can self-heal onto a healthy model. */
	onModelFailure?(
		model: Model<Api>,
		errorMessage: string | undefined,
		account?: ProviderResponseAccount,
	): void | Promise<void>;
	/** Called when owner-actionable unresolved accounting holds appear, change, or clear. */
	onAccountingHoldObserved?(diagnostic: ContinuousChatAccountingHoldDiagnostic | undefined): void;
}

const UNMETERED_SUMMARY_SLOTS = 4;

export class ContinuousChatCompactionAdapter implements ContinuousChatCompactionAdapterPort {
	private readonly deps: ContinuousChatCompactionAdapterDeps;
	private readonly timers: TimerPort;
	/** Settlements whose durable update failed; their persisted in-flight claims keep other owners fenced. */
	private readonly pendingSettlements = new Map<
		string,
		{
			key: string;
			token: string;
			healthy: boolean;
			physicalAttempted: boolean;
			metered: boolean;
			measuredCostUsd?: number;
			observedAtMs?: number;
			onSettled?: () => void;
			warned?: boolean;
		}
	>();
	private settlementAlarm: unknown;
	private settlementAlarmScheduled = false;
	/** Epoch milliseconds before which the provider refused this lane; claims wait for it. */
	private providerHoldUntil = 0;
	private lastObservedAccountingHoldKey: string | undefined;
	private accountingHoldNoticed = false;

	constructor(deps: ContinuousChatCompactionAdapterDeps) {
		this.deps = deps;
		this.timers = deps.spend.timers;
	}

	private accountingKey(model: CacheLaneModel, sessionId: string): string {
		return sha256Json([sessionId, model.provider, model.id, model.api, model.baseUrl]);
	}

	private accountingKeys(model: CacheLaneModel, sessionId: string, metered: boolean): string[] {
		if (metered) return [this.accountingKey(model, sessionId)];
		return Array.from({ length: UNMETERED_SUMMARY_SLOTS }, (_, slot) =>
			sha256Json([sessionId, model.provider, model.id, model.api, model.baseUrl, slot]),
		);
	}

	/** Whether a summary on `model` counts against the daily dollar limit (`countsAgainstDollars`). */
	private metered(model: Model<Api> | undefined): boolean {
		return countsAgainstDollars(model, this.deps.billing);
	}

	private settleAccounting(
		key: string,
		token: string,
		healthy: boolean,
		measuredCostUsd?: number,
		observedAtMs?: number,
		physicalAttempted = false,
		metered = true,
		onSettled?: () => void,
	): boolean {
		this.pendingSettlements.set(token, {
			key,
			token,
			healthy,
			physicalAttempted,
			metered,
			...(measuredCostUsd !== undefined ? { measuredCostUsd } : {}),
			...(observedAtMs !== undefined ? { observedAtMs } : {}),
			...(onSettled ? { onSettled } : {}),
		});
		this.flushSettlements();
		return !this.pendingSettlements.has(token);
	}

	private flushSettlements(): void {
		for (const [token, pending] of this.pendingSettlements) {
			try {
				this.deps.spend.settle(
					pending.key,
					token,
					pending.healthy,
					pending.measuredCostUsd,
					pending.observedAtMs,
					pending.physicalAttempted,
					pending.metered,
				);
				this.pendingSettlements.delete(token);
				try {
					pending.onSettled?.();
				} catch {
					/* Deferred cleanup failure must not block remaining settlements. */
				}
			} catch (error) {
				// The persisted claim remains the fence; the next dispatch poll retries the same settlement.
				if (!pending.warned) {
					pending.warned = true;
					harnessLog.warn("memory", "summary accounting settlement is waiting for storage", {
						reason: safeErrorMessage(error, "Accounting storage is unavailable."),
					});
				}
			}
		}
		if (this.pendingSettlements.size === 0) {
			if (this.settlementAlarmScheduled) this.timers.clearTimeout(this.settlementAlarm);
			this.settlementAlarmScheduled = false;
			this.settlementAlarm = undefined;
		} else if (!this.settlementAlarmScheduled) {
			// Keep retrying a retained settlement after the logical session stops; this alarm never keeps the process alive.
			this.settlementAlarmScheduled = true;
			try {
				this.settlementAlarm = this.timers.setTimeout(() => {
					this.settlementAlarmScheduled = false;
					this.settlementAlarm = undefined;
					this.flushSettlements();
				}, DEFAULT_RETRY_POLICY.baseDelayMs);
			} catch (error) {
				this.settlementAlarmScheduled = false;
				harnessLog.warn("memory", "summary accounting retry could not be scheduled", {
					reason: safeErrorMessage(error, "Accounting timer is unavailable."),
				});
			}
		}
	}

	private waitForKey(key: string): ContinuousChatAccountingWait {
		try {
			return this.deps.spend.accountingWait(key);
		} catch {
			return DEFAULT_RETRY_POLICY.maxDelayMs;
		}
	}

	private accountingHoldForKeys(keys: readonly string[]): ContinuousChatAccountingWait {
		this.flushSettlements();
		let best: ContinuousChatAccountingWait | undefined;
		for (const key of keys) {
			const wait = this.waitForKey(key);
			if (wait === 0) return 0;
			if (best === undefined || best === "in-flight" || (typeof wait === "number" && wait < best)) best = wait;
		}
		return best ?? "in-flight";
	}

	private accountingAdmission(key: string, identity: SemanticUsageLedgerIdentity, metered: boolean): string {
		try {
			return this.deps.spend.claim(key, identity, metered);
		} catch (error) {
			if (error instanceof ContinuousChatAccountingClaimWriteError) this.settleAccounting(key, error.token, false);
			throw new ContinuousChatAccountingHold(error);
		}
	}

	private claimAvailableSlot(
		keys: readonly string[],
		identity: SemanticUsageLedgerIdentity,
		metered: boolean,
	): { key: string; token: string } {
		if (keys.length === 1) {
			const key = keys[0]!;
			return { key, token: this.accountingAdmission(key, identity, metered) };
		}
		this.flushSettlements();
		let lastBusy: unknown;
		for (const key of keys) {
			if (this.waitForKey(key) !== 0) continue;
			try {
				return { key, token: this.deps.spend.claim(key, identity, metered) };
			} catch (error) {
				if (error instanceof ContinuousChatAccountingClaimWriteError) {
					this.settleAccounting(key, error.token, false);
					throw new ContinuousChatAccountingHold(error);
				}
				if (error instanceof ContinuousChatAccountingBusy) {
					lastBusy = error;
					continue;
				}
				throw new ContinuousChatAccountingHold(error);
			}
		}
		throw new ContinuousChatAccountingHold(lastBusy);
	}

	validate(): void {
		this.summaryModel();
	}

	private inspectAccountingHoldStatus():
		| { readonly ok: true; readonly diagnostic: ContinuousChatAccountingHoldDiagnostic | undefined }
		| { readonly ok: false } {
		try {
			return { ok: true, diagnostic: buildContinuousChatAccountingDiagnostic(this.deps.spend.inspectUnresolved()) };
		} catch {
			return { ok: false };
		}
	}

	inspectAccountingHold(): ContinuousChatAccountingHoldDiagnostic | undefined {
		const status = this.inspectAccountingHoldStatus();
		return status.ok ? status.diagnostic : undefined;
	}

	checkAccountingHealth(): ContinuousChatAccountingHoldDiagnostic | undefined {
		const status = this.inspectAccountingHoldStatus();
		if (!status.ok) return undefined;
		const { diagnostic } = status;
		if (diagnostic !== undefined) {
			const keyChanged = this.lastObservedAccountingHoldKey !== diagnostic.reasonKey;
			this.lastObservedAccountingHoldKey = diagnostic.reasonKey;
			const buildAccountingHoldLogPayload = () => ({
				count: diagnostic.count,
				oldestDay: diagnostic.oldestDay ?? null,
				sessions: diagnostic.sessionIds.map((id) => id.slice(0, 8)),
				tokens: diagnostic.circuits.map((circuit) => circuit.token.slice(0, 8)),
			});
			if (!this.accountingHoldNoticed) {
				this.accountingHoldNoticed = true;
				harnessLog.warn("memory", "memory summary accounting hold is unresolved", buildAccountingHoldLogPayload);
				this.deps.onAccountingHoldObserved?.(diagnostic);
			} else if (keyChanged) {
				harnessLog.warn(
					"memory",
					"memory summary accounting hold updated while still unresolved",
					buildAccountingHoldLogPayload,
				);
			}
		} else if (this.lastObservedAccountingHoldKey !== undefined || this.accountingHoldNoticed) {
			this.lastObservedAccountingHoldKey = undefined;
			this.accountingHoldNoticed = false;
			this.deps.onAccountingHoldObserved?.(undefined);
		}
		return diagnostic;
	}

	acknowledgeAccountingHold(): ContinuousChatAccountingRepairResult {
		const result = this.deps.spend.acknowledgeUnresolved();
		this.checkAccountingHealth();
		return result;
	}

	dispatchHold(): ContinuousChatDispatchHold | undefined {
		const meter = this.deps.spend;
		const summary = this.deps.summary();
		if (!summary.ok) {
			return { message: summary.reason, reasons: ["configuration"], retryInMs: DEFAULT_RETRY_POLICY.maxDelayMs };
		}
		const metered = this.metered(summary.model);
		let spend: string | undefined;
		try {
			spend = meter.hold(metered);
		} catch (error) {
			const diagnostic =
				error instanceof ContinuousChatAccountingUnresolved ? this.checkAccountingHealth() : undefined;
			const retryInMs =
				diagnostic !== undefined && !meter.hasPendingRecovery?.()
					? Math.max(DEFAULT_RETRY_POLICY.maxDelayMs, meter.resetsInMs())
					: DEFAULT_RETRY_POLICY.maxDelayMs;
			return {
				message: "Memory summaries wait for accounting storage.",
				reasons: ["accounting"],
				retryInMs,
			};
		}
		const providerWaitMs = this.providerHoldUntil - this.timers.now();
		const accountingWait = this.accountingHoldForKeys(
			this.accountingKeys(summary.model, this.deps.usage().captureOrigin().sessionId, metered),
		);
		if (spend === undefined && providerWaitMs <= 0 && accountingWait === 0) {
			if (this.lastObservedAccountingHoldKey !== undefined) this.checkAccountingHealth();
			return undefined;
		}
		// The hold lifts when its earliest reason may have: the next UTC day for the limit, the reset for the provider.
		const wakes: number[] = [];
		const reasons: ContinuousChatDispatchHold["reasons"][number][] = [];
		let message = spend;
		if (spend !== undefined) {
			wakes.push(meter.resetsInMs());
			reasons.push("spend");
		}
		if (providerWaitMs > 0) {
			wakes.push(providerWaitMs);
			reasons.push("provider");
			message ??= "Memory summaries wait for the model provider's limit to reset.";
		}
		if (accountingWait !== 0) {
			wakes.push(accountingWait === "in-flight" ? DEFAULT_RETRY_POLICY.baseDelayMs : accountingWait);
			// A failed settlement also leaves a live slot on disk. Keep its recovery warning visible.
			if (accountingWait === "in-flight" && this.pendingSettlements.size === 0) {
				reasons.push("in-flight");
				message ??= "Memory summaries wait for an earlier summary request to finish.";
			} else {
				reasons.push("accounting");
			}
		}
		return {
			message: message ?? "Memory summaries wait for response usage accounting to recover.",
			reasons,
			retryInMs: Math.min(...wakes),
		};
	}

	/** A refused request parks new claims until the provider can admit them again; it never counts as a failed attempt. */
	private noteProviderRefusal(source: unknown): void {
		const refusal = providerAdmissionRefusalOf(source);
		if (refusal === undefined) return;
		this.providerHoldUntil = Math.max(this.providerHoldUntil, refusal.retryAt);
		logProviderLanePark("continuous_chat", refusal);
	}

	recoveryKey(): string | undefined {
		const summary = this.deps.summary();
		if (!summary.ok) return undefined;
		const { provider, id, api, baseUrl } = summary.model;
		const prefix = this.deps.prefixHead();
		const shared = prefix.model !== undefined && sameCacheLane(prefix.model, summary.model);
		return sha256Json([
			provider,
			id,
			api,
			baseUrl,
			summary.thinkingLevel,
			shared ? prefix.systemPrompt : CONTINUOUS_CHAT_SYSTEM_PROMPT,
			shared ? prefix.tools : [],
		]);
	}

	private summaryModel(): Model<Api> {
		return this.summaryResolution().model;
	}

	private summaryResolution(): Extract<ContinuousChatSummaryModelResolution, { ok: true }> {
		const summary = this.deps.summary();
		if (!summary.ok) throw new Error(summary.reason);
		return summary;
	}

	/**
	 * Throws unless the summary configuration resolves, now, to the model and thinking level the node opened with. An
	 * attempted substitution is logged at warn and fails the attempt in plain words; nothing is sent to the other model.
	 */
	private assertPinned(pinned: PinnedSummary, signal: AbortSignal | undefined): void {
		signal?.throwIfAborted();
		const current = this.summaryResolution();
		if (sameCacheLane(pinned.model, current.model) && pinned.thinkingLevel === current.thinkingLevel) return;
		this.refuseSubstitution(pinned, current);
	}

	private refuseSubstitution(pinned: PinnedSummary, attempted: PinnedSummary): never {
		const from = `${pinned.model.provider}/${pinned.model.id}`;
		const to = `${attempted.model.provider}/${attempted.model.id}`;
		harnessLog.warn("memory", "a summary request was refused because its model would change", {
			from,
			to,
			fromThinking: pinned.thinkingLevel,
			toThinking: attempted.thinkingLevel,
		});
		throw new ContinuousChatAccountingHold(
			new Error(
				`The ICM chat's summaries run only on ${from} at ${pinned.thinkingLevel} thinking, and this one would have run on ${to} at ${attempted.thinkingLevel} thinking, so it was not sent. If ${from} is unavailable, restore it or set contextPolicy.memory.history.summaryModel to another model.`,
			),
		);
	}

	/**
	 * The job's own system prompt and tools are not sent: the accepted request's snapshot is, when the summary model
	 * shares its cache, and the chat's stable system prompt without tools otherwise. Every send is an independent request:
	 * the node's causal view, its task, and only the latest correction note when the send carries one. No earlier reply
	 * (thinking included) and no earlier note is replayed. Every physical request reserves its own durable receipt
	 * before dispatch, bound to the job and node, even if the logical completion is cancelled.
	 */
	open(
		prefix: ContinuousChatCompactionPrefix,
		target: ContinuousChatNodeCoordinate,
		closing?: AbortSignal,
		admission?: ContinuousChatSummaryAdmission,
	): ContinuousChatCompactionConversation {
		const jobId = randomUUID();
		const usageOwner = this.deps.usage();
		const capturedOrigin = usageOwner.captureOrigin();
		let accountingIdentity: SemanticUsageLedgerIdentity;
		try {
			accountingIdentity = usageOwner.summarySpendIdentity();
			if (accountingIdentity.sessionId !== capturedOrigin.sessionId)
				throw new Error("Summary accounting identity changed before admission.");
		} catch (error) {
			throw new ContinuousChatAccountingHold(error);
		}
		const node = `node-${target.level}-${target.ordinal}`;
		// A background node can summarize several tasks. Its execution-time goal is not its billing owner.
		const origin = { sessionId: capturedOrigin.sessionId, operationId: `${jobId}:${node}` };
		const head = this.deps.prefixHead();
		const { model: pinnedModel, thinkingLevel: pinnedThinking } = this.summaryResolution();
		const pinned: PinnedSummary = { model: pinnedModel, thinkingLevel: pinnedThinking };
		const metered = this.metered(pinnedModel);
		const accountingKeys = this.accountingKeys(pinnedModel, capturedOrigin.sessionId, metered);
		let accountingKey = accountingKeys[0]!;
		const view: Message = {
			role: "user",
			content: renderContinuousChatViewBlocks(prefix.view, prefix.viewCache),
			timestamp: Date.now(),
		};
		return {
			physicalAdmission: admission,
			send: async ({ task, correction }, signal) => {
				signal?.throwIfAborted();
				closing?.throwIfAborted();
				if (this.accountingHoldForKeys(accountingKeys) !== 0) throw new ContinuousChatAccountingHold();
				const initialClaim = this.claimAvailableSlot(accountingKeys, accountingIdentity, metered);
				accountingKey = initialClaim.key;
				let reservedToken: string | undefined = initialClaim.token;
				let usage: CompletionResponseUsage;
				try {
					usage = getUsageDeliveryRuntimePort().createCompletionResponseUsage(
						usageOwner,
						"history_summary",
						DEFAULT_RETRY_POLICY.maxAttempts,
						origin,
					);
				} catch (error) {
					this.settleAccounting(accountingKey, reservedToken, false);
					reservedToken = undefined;
					if (!getUsageDeliveryRuntimePort().isCompletionAccountingAdmissionError(error)) throw error;
					throw new ContinuousChatAccountingHold(error);
				}
				try {
					let attempt = 0;
					const request: Message[] = [view, userText(task)];
					if (correction !== undefined) request.push(userText(correction));
					const runTurn = async (toolFree = false) => {
						this.assertPinned(pinned, signal);
						const { model, thinkingLevel } = pinned;
						const sharesCache = head.model !== undefined && sameCacheLane(head.model, model);
						const systemPrompt = sharesCache ? head.systemPrompt : CONTINUOUS_CHAT_SYSTEM_PROMPT;
						const activeTools = sharesCache && !toolFree ? [...head.tools] : [];
						let guardRejected = false;
						let admittedInFlight = false;
						let accountingRejection: ContinuousChatAccountingHold | Error | undefined;
						const requestGuard = (
							requestModel: Model<Api>,
							requestSignal: AbortSignal | undefined,
						): undefined => {
							try {
								if (admittedInFlight) {
									if (this.providerHoldUntil > this.timers.now()) throw new ContinuousChatAccountingHold();
									usage.assertNoFailure();
								} else {
									closing?.throwIfAborted();
									if (
										(admission && !admission.available()) ||
										this.providerHoldUntil > this.timers.now() ||
										(reservedToken === undefined && this.accountingHoldForKeys(accountingKeys) !== 0)
									)
										throw new ContinuousChatAccountingHold();
									usage.assertAvailable();
								}
								this.assertPinned(pinned, requestSignal);
								if (!sameCacheLane(pinned.model, requestModel)) {
									this.refuseSubstitution(pinned, {
										model: requestModel,
										thinkingLevel: pinned.thinkingLevel,
									});
								}
								return undefined;
							} catch (error) {
								if (
									error instanceof ContinuousChatAccountingHold ||
									getUsageDeliveryRuntimePort().isCompletionUsagePending(error)
								)
									accountingRejection = error as ContinuousChatAccountingHold | Error;
								guardRejected = true;
								throw error;
							}
						};
						attempt++;
						const completion = await this.deps
							.complete({
								systemPrompt,
								messages: [],
								requestContext: { systemPrompt, tools: activeTools, messages: request },
								model,
								thinkingLevel,
								cacheRetention: "short",
								laneKind: "continuous-chat",
								requestPreflight: ({ model: requestModel }, requestSignal) =>
									requestGuard(requestModel, requestSignal),
								requestGuard,
								providerResponseObserver: {
									begin: (requestModel, requestSignal) => {
										let token: string | undefined;
										let admittedKey = accountingKey;
										try {
											if (reservedToken !== undefined) {
												token = reservedToken;
												reservedToken = undefined;
											} else {
												const claimed = this.claimAvailableSlot(
													accountingKeys,
													accountingIdentity,
													metered,
												);
												admittedKey = claimed.key;
												accountingKey = admittedKey;
												token = claimed.token;
											}
											const admittedToken = token;
											let returnReservation: (() => void) | undefined;
											let observedAtMs: number | undefined;
											let terminal = "transport_failure";
											let failure: FailureReason | undefined;
											const ticket = usage.begin(
												requestModel,
												requestSignal,
												(settlement) => {
													admittedInFlight = false;
													if (settlement.undispatched === true) {
														returnReservation?.();
														return this.settleAccounting(
															admittedKey,
															admittedToken,
															false,
															undefined,
															undefined,
															false,
															metered,
															() => usage.retireDeferredUndispatched(admittedToken),
														);
													}
													if (settlement.error && settlement.measuredCostUsd === undefined) {
														harnessLog.warn("cost", "history summary usage is unknown", {
															requestId: admittedToken,
															node,
															terminal,
															...(failure !== undefined ? { failure } : {}),
															closing: closing?.aborted === true,
															cancelled: requestSignal?.aborted === true,
														});
													}
													return this.settleAccounting(
														admittedKey,
														admittedToken,
														settlement.error === undefined,
														settlement.measuredCostUsd,
														observedAtMs,
														true,
														metered,
													);
												},
												{
													receiptId: admittedToken,
													observedAtMs: () => observedAtMs,
													admitPhysical: () => {
														// Session closure can overtake asynchronous provider admission.
														closing?.throwIfAborted();
														returnReservation = admission?.reserve();
														if (admission && !returnReservation) throw new ContinuousChatAccountingHold();
														try {
															this.deps.spend.attempt(admittedKey, admittedToken, metered);
														} catch (error) {
															returnReservation?.();
															throw error;
														}
													},
													markUndispatched: () =>
														getUsageDeliveryRuntimePort().markUndispatchedSummarySpend(
															accountingIdentity,
															admittedToken,
														),
													metered,
												},
											);
											admittedInFlight = true;
											return {
												complete: (message) => {
													// Freeze host observation time before the usage journal performs synchronous I/O.
													observedAtMs = this.timers.now();
													terminal = message.stopReason;
													if (terminal === "error") {
														// A diagnostic must never interrupt settlement or log the provider's text.
														try {
															failure = classifyFailure({
																message: message.errorMessage ?? "",
																provider: requestModel.provider,
															}).reason;
														} catch {
															failure = "unknown";
														}
													}
													ticket.complete(message);
												},
												failed: (error) => {
													admittedInFlight = false;
													ticket.failed(error);
												},
												markPreWire: () => ticket.markPreWire?.(),
												markWireSent: () => ticket.markWireSent?.(),
											};
										} catch (error) {
											admittedInFlight = false;
											if (token) this.settleAccounting(admittedKey, token, false);
											if (getUsageDeliveryRuntimePort().isCompletionAccountingAdmissionError(error)) {
												accountingRejection = new ContinuousChatAccountingHold(error);
												throw accountingRejection;
											}
											if (error instanceof ContinuousChatAccountingHold) accountingRejection = error;
											throw error;
										}
									},
								},
								signal,
							})
							.catch((error: unknown) => {
								admittedInFlight = false;
								this.noteProviderRefusal(error);
								if (accountingRejection) throw accountingRejection;
								throw error;
							});
						if (accountingRejection) throw accountingRejection;
						this.noteProviderRefusal(completion);
						if (providerAdmissionRefusalOf(completion))
							throw isolatedCompletionError(completion, "The provider refused the summary request.");
						usage.assertHealthy();
						const reply = completion.messages?.at(-1);
						const assistant = reply?.role === "assistant" ? reply : undefined;
						return { completion, assistant, guardRejected, sentTools: activeTools.length > 0 };
					};
					let turn = await runTurn();
					let toolFree = false;
					while (true) {
						signal?.throwIfAborted();
						const { completion: result, assistant, guardRejected, sentTools } = turn;
						if (guardRejected || closing?.aborted) break;
						const failed = result.stopReason === "error";
						if (failed && this.deps.onModelFailure) {
							const account =
								assistant && assistant.errorMessage === result.errorMessage
									? getProviderResponseAccount(assistant)
									: undefined;
							await this.deps.onModelFailure(pinned.model, result.errorMessage, account);
							signal?.throwIfAborted();
						}
						if (attempt >= DEFAULT_RETRY_POLICY.maxAttempts || (admission && !admission.available())) break;
						if (failed) {
							const nextSummary = this.deps.summary();
							if (!nextSummary.ok) break;
							if (!sameCacheLane(pinned.model, nextSummary.model)) this.refuseSubstitution(pinned, nextSummary);
							const failure = classifyFailure({
								message: result.errorMessage ?? "",
								provider: pinned.model.provider,
							});
							if (!failure.retryable) break;
							const delayMs = computeRetryDelayMs(DEFAULT_RETRY_POLICY, attempt, failure);
							harnessLog.warn("memory", "a summary request failed and will be retried", () => ({
								attempt,
								failure: failure.reason,
								delayMs,
								model: pinned.model.id,
							}));
							await sleepAbortable(delayMs, signal, this.timers);
						} else if (
							sentTools &&
							(result.stopReason === "toolUse" || assistant?.content.some((block) => block.type === "toolCall"))
						) {
							toolFree = true;
						} else {
							break;
						}
						turn = await runTurn(toolFree);
					}
					const { completion: result, assistant } = turn;
					if (assistant === undefined) throw new Error("Continuous-chat compaction produced no assistant reply.");
					if (result.stopReason !== "stop") {
						const reason = result.errorMessage ?? "no error message";
						throw new Error(`Continuous-chat compaction stopped (${result.stopReason}): ${reason}`);
					}
					if (assistant.content.some((block) => block.type === "toolCall")) {
						throw new Error("Continuous-chat compaction called a tool; compactions are tool-free.");
					}
					return result.text;
				} catch (error) {
					// A watchdog can return a logical result ahead of the provider ticket. Release the node for
					// replay once the existing physical response settles, without consuming a model failure.
					if (getUsageDeliveryRuntimePort().isCompletionUsagePending(error))
						throw new ContinuousChatAccountingHold(error);
					throw error;
				} finally {
					if (reservedToken !== undefined) this.settleAccounting(accountingKey, reservedToken, false);
					usage.release();
				}
			},
		};
	}
}

/** Builds the compaction port that the runtime and the chat host receive. */
export function createContinuousChatCompactionAdapter(
	deps: ContinuousChatCompactionAdapterDeps,
): ContinuousChatCompactionAdapterPort {
	return new ContinuousChatCompactionAdapter(deps);
}
