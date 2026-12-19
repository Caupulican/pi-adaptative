/**
 * A session's prompt-cache guard over its lanes: custody of the cached prefix, the learned cache knowledge, one
 * observation per provider response, and worker conversations' request guard and early-compaction economics. It
 * reads only the session's id and directory and the decision ledger, so a parent opened away guards its worker
 * conversations the same way the foreground does.
 */

import type { Api, AssistantMessage, Model } from "@caupulican/pi-ai";
import type { CacheDecisionRecord, CacheLaneLedgerPort, CompactionOutcomeRecord } from "../../kernel/cache-lane.ts";
import { MessageTokenTotals } from "../../kernel/compaction/message-tokens.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { SessionRequestSnapshotInput } from "../../kernel/session/session-manager.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import {
	type CompactionEconomicsVerdict,
	compactionPricingFor,
	compactionVerdictDecision,
	priceCompaction,
} from "../compaction/early-compaction-economics.ts";
import { CacheCustody, type CustodyRequestFacts } from "./cache-custody.ts";
import { CacheKnowledge } from "./cache-knowledge.ts";
import {
	type CacheIdleHolder,
	CacheObservationRecorder,
	cacheLaneKey,
	historyLineage,
	idleHolder,
	messageCachePolicy,
} from "./cache-observation-recorder.ts";
import { type CacheResponsePolicy, cacheExpiryBounds } from "./cache-survival.ts";

const MAX_TRACKED_WORKER_CONVERSATIONS = 128;
const MAX_SANCTIONED_BREAK_REQUESTS = 64;
const UNEXPECTED_CACHE_MISS_MIN_TOKENS = 4096;

function rememberBoundedValue<T>(map: Map<string, T>, key: string, value: T, maxSize: number): void {
	map.delete(key);
	map.set(key, value);
	if (map.size > maxSize) map.delete(map.keys().next().value!);
}

export interface CacheLaneGuardDeps {
	getSessionId(): string;
	getCwd(): string;
	getDecisionLedger(): CacheLaneLedgerPort | undefined;
}

/** The request a provider response answered, on the conversation it belongs to. */
export type CacheResponseRequest = {
	readonly sessionId: string;
	readonly snapshot: SessionRequestSnapshotInput | undefined;
	readonly openedAt: number | undefined;
	readonly lineage: string;
} & ({ readonly history: readonly AgentMessage[] } | { readonly holder: CacheIdleHolder });

export class CacheLaneGuard {
	private readonly deps: CacheLaneGuardDeps;
	readonly custody = new CacheCustody();
	readonly knowledge: CacheKnowledge;
	private readonly observations: CacheObservationRecorder;
	private readonly workerTokens = new MessageTokenTotals();
	private readonly workerEarlyVerdicts = new Map<string, string>();
	private readonly workerEnvelopeTokens = new Map<string, number>();
	private readonly sanctionedBreakKindByRequestId = new Map<string, string>();

	constructor(deps: CacheLaneGuardDeps) {
		this.deps = deps;
		this.knowledge = new CacheKnowledge(() => this.deps.getDecisionLedger());
		this.observations = new CacheObservationRecorder((sessionId, lane) => {
			const last = this.deps.getDecisionLedger()?.latestCacheObservation(sessionId, lane);
			return last
				? {
						respondedAt: last.observedAt,
						promptTokens: last.promptTokens,
						...(last.cachePolicy ? { cachePolicy: last.cachePolicy } : {}),
					}
				: undefined;
		});
	}

	/**
	 * One cache observation per provider response (see CacheObservationRecorder), joined to the request
	 * snapshot that opened it, so the cache-survival estimator can learn each lane's cache lifetime.
	 * Best effort: a ledger that cannot be written never affects the turn.
	 */
	observeResponse(message: AssistantMessage, request: CacheResponseRequest): void {
		try {
			const { snapshot, sessionId } = request;
			const lane = cacheLaneKey(message.api, message.provider, message.model);
			const snapshotLane = snapshot ? cacheLaneKey(snapshot.api, snapshot.provider, snapshot.modelId) : undefined;
			const matched = snapshotLane === lane ? snapshot : undefined;
			const requestOpenedAt = matched ? request.openedAt : undefined;
			const sanctionedKind =
				matched?.requestId !== undefined ? this.sanctionedBreakKindByRequestId.get(matched.requestId) : undefined;
			const divergenceKind =
				matched?.prefixIntact === false
					? (sanctionedKind ?? matched.firstDivergentKind)
					: matched?.firstDivergentKind;
			const row = this.observations.observe({
				sessionId,
				lane,
				respondedAt: Date.now(),
				usage: message.usage,
				cachePolicy: messageCachePolicy(message),
				...(requestOpenedAt !== undefined ? { requestOpenedAt } : {}),
				...(matched?.prefixIntact !== undefined ? { prefixIntact: matched.prefixIntact } : {}),
				...(divergenceKind ? { divergenceKind } : {}),
				lineage: request.lineage,
				holder: "holder" in request ? request.holder : idleHolder(request.history, message),
			});
			if (row) {
				const policy = row.measuredCachePolicy;
				if (
					policy !== undefined &&
					row.prefixIntact === "true" &&
					row.cacheReadTokens === 0 &&
					row.retained === 0 &&
					row.promptTokens >= UNEXPECTED_CACHE_MISS_MIN_TOKENS &&
					row.gapMs !== undefined &&
					requestOpenedAt !== undefined
				) {
					const previous: CacheResponsePolicy = {
						observedAt: requestOpenedAt - row.gapMs,
						cachePolicy: policy,
					};
					let retentionBasis: "fixed_policy" | "measured_survival" | undefined;
					if (policy.kind === "fixed") {
						const warmUntilMs = cacheExpiryBounds(previous)?.warmUntilMs;
						if (warmUntilMs !== undefined && row.gapMs < warmUntilMs) {
							retentionBasis = "fixed_policy";
						}
					} else if (policy.kind === "automatic") {
						const expected = this.knowledge.retainedAfter(lane, row.gapMs, requestOpenedAt, previous);
						if (expected !== undefined && expected.retained - expected.standardError >= 0.5) {
							retentionBasis = "measured_survival";
						}
					}
					if (retentionBasis !== undefined) {
						harnessLog.warn("context", "unexpected cache miss on an intact prefix", () => ({
							sessionId,
							requestId: matched?.requestId ?? null,
							lane,
							promptTokens: row.promptTokens,
							gapMs: row.gapMs,
							retentionBasis,
							lineage: row.lineage ?? null,
							holder: row.holder ?? null,
						}));
					}
				}
				const recorded = { ...row, sessionId, cwd: this.deps.getCwd() };
				this.deps.getDecisionLedger()?.recordCacheObservation(recorded);
				this.knowledge.noteObservation(recorded);
			}
		} catch {
			// Telemetry only.
		}
	}

	/**
	 * A worker conversation's response. Each worker conversation is its own history (the gap is measured on it), on
	 * the same provider lane.
	 */
	observeWorkerResponse(
		message: AssistantMessage,
		conversation: {
			readonly agentId: string;
			readonly snapshot: SessionRequestSnapshotInput | undefined;
			readonly requestOpenedAt: number | undefined;
			readonly history: Pick<CacheResponseRequest, "lineage"> &
				({ readonly history: readonly AgentMessage[] } | { readonly holder: CacheIdleHolder });
		},
	): void {
		try {
			this.observeResponse(message, {
				sessionId: `${this.deps.getSessionId()}/worker:${conversation.agentId}`,
				snapshot: conversation.snapshot,
				openedAt: conversation.requestOpenedAt,
				...conversation.history,
			});
		} catch {
			// Telemetry only.
		}
	}

	/**
	 * The guard, once per request: classify it against the lane's surface. A break the gate sanctioned is
	 * recorded as priced; one it did not is recorded as unsanctioned, with its kind and index.
	 */
	guardSurface(
		snapshot: SessionRequestSnapshotInput | undefined,
		{ conversation, prompt }: Pick<CustodyRequestFacts, "conversation" | "prompt">,
	): void {
		if (!snapshot) return;
		const lane = cacheLaneKey(snapshot.api, snapshot.provider, snapshot.modelId);
		const verdict = this.custody.classify({
			conversation,
			lane,
			prompt,
			prefixIntact: snapshot.prefixIntact,
			systemPromptOnly: snapshot.systemPromptOnly,
			requestOnlyProjectionReplacement: snapshot.requestOnlyProjectionReplacement,
			toolSchemaDisclosureExpansion: snapshot.toolSchemaDisclosureExpansion,
			firstDivergentKind: snapshot.firstDivergentKind,
			firstDivergentIndex: snapshot.firstDivergentIndex,
			reasoning: snapshot.reasoning,
		});
		if (verdict.classification === "append" || verdict.classification === "first") return;
		if (verdict.classification === "sanctioned" && snapshot.requestId) {
			rememberBoundedValue(
				this.sanctionedBreakKindByRequestId,
				snapshot.requestId,
				verdict.kind,
				MAX_SANCTIONED_BREAK_REQUESTS,
			);
		}
		if (verdict.classification === "unsanctioned") {
			const { kind, index } = verdict;
			harnessLog.warn("context", "an unsanctioned cache break: the request prefix changed", () => ({
				requestId: snapshot.requestId,
				lane,
				kind,
				index: index ?? null,
				messageCount: snapshot.messageCount ?? null,
			}));
		}
		this.recordDecision({
			kind: "cache_break",
			decidedAt: Date.now(),
			admit: verdict.classification === "sanctioned",
			reason:
				verdict.classification === "sanctioned"
					? `sanctioned:${verdict.kind} (${verdict.reason})`
					: `unsanctioned:${verdict.kind}@${verdict.index ?? "?"}`,
			detail: {
				requestId: snapshot.requestId,
				model: `${snapshot.provider}/${snapshot.modelId}`,
				...(conversation ? { conversation } : {}),
			},
		});
	}

	/**
	 * A worker conversation's early compaction, priced as root's session lane prices its own: the
	 * worker lane's learned compaction outcome, its cache retained after its own idle gap, and its own
	 * lineage's remaining requests. The summarizer extends the worker's warm lane.
	 */
	admitWorkerEarlyCompaction(
		agentId: string,
		model: Model<Api>,
		contextTokens: number,
		messages: readonly AgentMessage[],
	): boolean {
		const now = Date.now();
		const conversation = `${this.deps.getSessionId()}/worker:${agentId}`;
		const lane = cacheLaneKey(model.api, model.provider, model.id);
		const facts = this.knowledge.compactionFacts(conversation, lane, now, () => historyLineage(messages));
		let pricing: ReturnType<typeof compactionPricingFor>;
		if (facts.outcome) {
			const compactableTokens = this.workerTokens.measure(messages).tokens;
			const overhead = contextTokens - compactableTokens;
			const nonCompactableTokens =
				overhead > 0
					? overhead
					: (this.workerEnvelopeTokens.get(conversation) ?? this.knowledge.medianWorkerPrefixTokens(now));
			if (nonCompactableTokens !== undefined)
				pricing = compactionPricingFor({
					model,
					summarizer: model,
					summarizerSharesLane: true,
					prefixTokens: compactableTokens + nonCompactableTokens,
					nonCompactableTokens,
					facts,
				});
		}
		const verdict: CompactionEconomicsVerdict =
			facts.outcome && !pricing
				? {
						proceed: false,
						reason: "insufficient_evidence",
						detail: "worker request envelope has not been measured yet",
					}
				: priceCompaction(pricing);
		const key = !verdict.proceed && verdict.reason === "insufficient_evidence" ? verdict.detail : verdict.reason;
		if (verdict.proceed || this.workerEarlyVerdicts.get(conversation) !== key) {
			rememberBoundedValue(this.workerEarlyVerdicts, conversation, key, MAX_TRACKED_WORKER_CONVERSATIONS);
			this.recordDecision(
				compactionVerdictDecision("early_compaction", verdict, now, {
					conversation,
					prefixTokens: pricing?.prefixTokens ?? contextTokens,
					...(pricing ? { compactedTokens: pricing.compactedTokens } : {}),
					remainingRequests: pricing?.remainingRequests ?? 1,
				}),
			);
		}
		return verdict.proceed;
	}

	/** Worker lanes pass the same cache guard, each worker conversation as its own lane; the prefix it sent is recorded. */
	observeWorkerRequest(
		agentId: string,
		snapshot: SessionRequestSnapshotInput,
		prefixTokens: number | undefined,
	): void {
		const conversation = `${this.deps.getSessionId()}/worker:${agentId}`;
		this.guardSurface(snapshot, { conversation });
		if (prefixTokens === undefined || !Number.isFinite(prefixTokens) || prefixTokens <= 0) return;
		rememberBoundedValue(
			this.workerEnvelopeTokens,
			conversation,
			Math.round(prefixTokens),
			MAX_TRACKED_WORKER_CONVERSATIONS,
		);
		try {
			this.deps.getDecisionLedger()?.recordWorkerPrefix({
				sessionId: conversation,
				lane: cacheLaneKey(snapshot.api, snapshot.provider, snapshot.modelId),
				observedAt: Date.now(),
				prefixTokens,
			});
		} catch {
			// Telemetry only.
		}
	}

	/**
	 * A compaction's measured effect on its lane: the session's own, or with `agentId` a worker conversation's. A worker
	 * compaction replaced that worker's history, so its next request's break is sanctioned, as root's is.
	 */
	recordCompactionOutcome(
		outcome: Pick<CompactionOutcomeRecord, "tokensBefore" | "tokensAfter" | "outputTokens" | "basis"> & {
			readonly model: Model<Api>;
		},
		agentId?: string,
	): void {
		const { model, ...measurement } = outcome;
		const sessionId =
			agentId === undefined ? this.deps.getSessionId() : `${this.deps.getSessionId()}/worker:${agentId}`;
		if (agentId !== undefined)
			this.custody.sanction("compaction", "a worker compaction replaced its history", { conversation: sessionId });
		try {
			this.deps.getDecisionLedger()?.recordCompactionOutcome({
				sessionId,
				lane: cacheLaneKey(model.api, model.provider, model.id),
				observedAt: Date.now(),
				...measurement,
			});
		} catch {
			// Telemetry only.
		}
	}

	recordDecision(decision: Omit<CacheDecisionRecord, "sessionId" | "cwd">): void {
		try {
			this.deps.getDecisionLedger()?.recordCacheDecision({
				...decision,
				sessionId: this.deps.getSessionId(),
				cwd: this.deps.getCwd(),
			});
		} catch {
			// Telemetry only.
		}
	}
}
