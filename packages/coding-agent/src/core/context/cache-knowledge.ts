/**
 * Holds the session's learned view of provider caches from the decision ledger: lane survival curves, lineage lifetime and expected compaction outcomes.
 */
import type { CacheKnowledgeLedgerPort, CacheObservationRecord } from "../../kernel/cache-lane.ts";
import {
	type CacheResponsePolicy,
	cacheExpiryBounds,
	cacheExpiryPolicyKey,
	decayWeight,
	effectiveN,
	laneParts,
	lineageRemainingRequests,
	negligibleAgeMs,
	pooledMean,
	predictRetainedWithError,
	type SurvivalCurve,
	type SurvivalSettings,
	survivalCurve,
} from "./cache-survival.ts";
import { CACHE_SURVIVAL_CALIBRATION } from "./cache-survival-calibration.ts";

/** Learned facts behind an early-compaction price (see `priceCompaction`). */
export interface CompactionCacheFacts {
	/** The share of the prefix the next request finds cached after the lane's real idle gap. */
	readonly retained?: { readonly retained: number; readonly standardError: number };
	/** Requests expected on this history, the next one included. */
	readonly remainingRequests?: number;
	/** What a compaction on this lane leaves and generates, as shares of the context before it. */
	readonly outcome?: { readonly afterRatio: number; readonly outputRatio: number };
	/** The lane's survival curve at any idle gap, for deciding over idle time. */
	retainedAt?(gapMs: number): { readonly retained: number; readonly standardError: number } | undefined;
	/** Learned idle gaps that ended with `holder` waking a lane. */
	returnGapsMs?(holder: "owner" | "tool" | "host"): readonly number[];
	/** The curve's measurement resolution: the moments a decision over idle time can act at. */
	readonly gapResolutionMs?: readonly number[];
}

/** What a compaction on a lane is expected to leave and to generate, as shares of the context before it. */
export interface CompactionOutcomeEstimate {
	/** Context after the compaction over the context before it. */
	readonly afterRatio: number;
	/** Tokens the summarizer generated over the context before it. */
	readonly outputRatio: number;
	/** Effective count of the lane's own outcomes behind the estimate. */
	readonly laneEffectiveN: number;
}

/**
 * The session's learned view of provider caches, read from the decision ledger: each lane's survival
 * curve (retained cache over the idle gap), the lineage lifetime, and what compactions leave behind.
 * Rows are read once per provider and then extended by the observations this session records, so the
 * curves follow new evidence without re-reading the ledger; a lane's curve is recomputed only after a
 * new observation on its provider. Nothing here decides: the economics module prices with it.
 */
export class CacheKnowledge {
	private readonly getLedger: () => CacheKnowledgeLedgerPort | undefined;
	private readonly settings: SurvivalSettings;
	private readonly providers = new Map<
		string,
		{ rows: CacheObservationRecord[]; curves: Map<string, SurvivalCurve> }
	>();

	constructor(
		getLedger: () => CacheKnowledgeLedgerPort | undefined,
		settings: SurvivalSettings = CACHE_SURVIVAL_CALIBRATION,
	) {
		this.getLedger = getLedger;
		this.settings = settings;
	}

	/** A cache observation the session just recorded in the ledger. */
	noteObservation(row: CacheObservationRecord): void {
		const provider = this.providers.get(laneParts(row.lane).provider);
		if (!provider) return;
		if (row.measuredCachePolicy) provider.rows.push(row);
		provider.curves.clear();
	}

	/** The retained share, with its standard error, a request on `lane` can expect after `gapMs` idle. */
	retainedAfter(
		lane: string,
		gapMs: number,
		now: number,
		previous?: CacheResponsePolicy,
	): { retained: number; standardError: number } | undefined {
		return this.forecast(lane, now, previous)?.at(gapMs);
	}

	/** Learned idle gaps that ended with `holder` waking a lane (every lane: the wait is the holder's). */
	returnGaps(holder: "owner" | "tool" | "host", now: number): number[] {
		return this.getLedger()?.returnGaps(holder, now - negligibleAgeMs(this.settings.halfLifeMs)) ?? [];
	}

	/** One decision reads one response policy and resolves its curve once, across every candidate gap. */
	private forecast(lane: string, now: number, previous?: CacheResponsePolicy) {
		const curve = this.curve(lane, now, previous);
		return (
			curve && { curve, at: (gapMs: number) => predictRetainedWithError(curve, gapMs, this.settings.binsPerDecade) }
		);
	}

	/** Price the current idle gap with the policy on that same response. */
	currentRetention(sessionId: string, lane: string, now: number) {
		const previous = this.getLedger()?.latestCacheObservation(sessionId, lane);
		const forecast = this.forecast(lane, now, previous);
		const retained = previous && forecast?.at(Math.max(0, now - previous.observedAt));
		return { previous, retained, forecast };
	}

	/** One decision on one lane. Only priceable histories need the retention curve or lineage ledger. */
	compactionFacts(sessionId: string, lane: string, now: number, lineage: () => string): CompactionCacheFacts {
		const outcome = this.compactionOutcome(lane, now);
		if (!outcome) return {};
		let learned: ReturnType<CacheKnowledge["currentRetention"]> | undefined;
		const retention = () => (learned ??= this.currentRetention(sessionId, lane, now));
		const knowledge = this;
		return {
			outcome,
			get retained() {
				return retention().retained;
			},
			get retainedAt() {
				return retention().forecast?.at;
			},
			returnGapsMs: (holder) => this.returnGaps(holder, now),
			get gapResolutionMs() {
				return retention().forecast?.curve.bins.map((bin) => bin.fromMs);
			},
			get remainingRequests() {
				const requests = knowledge.lineage(sessionId, lineage(), now);
				return requests?.remaining ?? requests?.elapsed;
			},
		};
	}

	medianWorkerPrefixTokens(now: number): number | undefined {
		return this.getLedger()?.medianWorkerPrefixTokens(now - negligibleAgeMs(this.settings.halfLifeMs));
	}

	/** The live lineage's requests so far and the learned median further requests. */
	lineage(
		sessionId: string,
		lineage: string,
		now: number,
	): { elapsed: number; remaining: number | undefined; lineages: number } | undefined {
		const ledger = this.getLedger();
		if (!ledger) return undefined;
		return lineageRemainingRequests(ledger.lineageEpisodes(), { sessionId, lineage }, now, this.settings.halfLifeMs);
	}

	/**
	 * What a compaction on `lane` is expected to leave and generate: the lane's own recency-weighted
	 * outcomes, pooled toward every recorded outcome with the same weight the survival curve pools with.
	 * Undefined before any compaction was recorded.
	 */
	compactionOutcome(lane: string, now: number): CompactionOutcomeEstimate | undefined {
		const ledger = this.getLedger();
		if (!ledger) return undefined;
		const { halfLifeMs, poolingWeight } = this.settings;
		const all = { weight: 0, after: 0, output: 0 };
		const own = { ...all, weightSquared: 0 };
		for (const row of ledger.compactionOutcomesSince(now - negligibleAgeMs(halfLifeMs))) {
			if (row.tokensBefore <= 0) continue;
			const w = decayWeight(now - row.observedAt, halfLifeMs);
			const after = w * (row.tokensAfter / row.tokensBefore);
			const output = w * (row.outputTokens / row.tokensBefore);
			all.weight += w;
			all.after += after;
			all.output += output;
			if (row.lane !== lane) continue;
			own.weight += w;
			own.weightSquared += w * w;
			own.after += after;
			own.output += output;
		}
		if (!(all.weight > 0)) return undefined;
		const laneEffectiveN = effectiveN(own);
		const estimate = (key: "after" | "output") => {
			const parent = all[key] / all.weight;
			return own.weight > 0 ? pooledMean(own[key] / own.weight, laneEffectiveN, parent, poolingWeight) : parent;
		};
		return { afterRatio: estimate("after"), outputRatio: estimate("output"), laneEffectiveN };
	}

	private curve(lane: string, now: number, previous?: CacheResponsePolicy): SurvivalCurve | undefined {
		const policy = previous?.cachePolicy;
		if (!policy || policy.lane !== lane || policy.kind === "unknown") return undefined;
		const provider = laneParts(lane).provider;
		let evidence = this.providers.get(provider);
		if (!evidence) {
			const ledger = this.getLedger();
			if (!ledger) return undefined;
			const rows = ledger.measuredCacheObservationsForProvider(
				provider,
				now - negligibleAgeMs(this.settings.halfLifeMs),
			);
			evidence = { rows, curves: new Map() };
			this.providers.set(provider, evidence);
		}
		const policyKey = JSON.stringify([cacheExpiryPolicyKey(policy), cacheExpiryBounds(previous) ?? null]);
		const cached = evidence.curves.get(policyKey);
		if (cached) return cached;
		const curve = survivalCurve(evidence.rows, lane, this.settings, now, previous);
		evidence.curves.set(policyKey, curve);
		return curve;
	}
}
