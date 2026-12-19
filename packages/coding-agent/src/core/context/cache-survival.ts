/**
 * Learned provider-cache survival: how much of a lane's previous prompt the provider still serves
 * from cache after an idle gap, R(gap), and how many more requests a history lineage lives before a
 * compaction or the session's end rewrites it. Pure: observations in, estimates out, no I/O.
 *
 * R(gap) is measured, never assumed. Gaps fall into log-spaced bins (measurement resolution only);
 * each bin holds a decay-weighted mean of the observed retained share and its effective sample
 * count. A sparse lane borrows from the same model on other APIs, then from its provider, then from
 * the expiry captured from this account and lane's actual wire policy when known; the borrowed weight is fixed, so it fades as the lane's own evidence grows. The final
 * curve is made non-increasing by pool-adjacent-violators: an older cache never holds more.
 *
 * Only observations whose prefix was intact measure the provider. A request whose own prefix
 * changed (`prefixIntact: "false"`) lost cache to the harness, not to time, and is excluded; one
 * recorded before prefix tracking existed (`"unknown"`) is kept and counted as lower confidence.
 * Gaps are wall time: a provider's cache keeps aging while the host is suspended.
 */

export interface CacheExpiryPolicy {
	readonly lane: string;
	readonly accountScope: string;
	readonly kind: "fixed" | "automatic" | "disabled" | "unknown";
	readonly wirePolicy: string;
	readonly capturedAt: number;
	readonly cacheTouched: boolean;
	readonly ttlMs?: number;
}

export function cacheExpiryPolicyKey(policy: CacheExpiryPolicy | undefined): string {
	return JSON.stringify(
		policy ? [policy.lane, policy.accountScope, policy.kind, policy.wirePolicy, policy.ttlMs ?? null] : null,
	);
}

export function cacheExpiryBounds(
	previous: CacheResponsePolicy | undefined,
): { warmUntilMs: number; coldAfterMs: number } | undefined {
	const policy = previous?.cachePolicy;
	if (
		!policy ||
		!previous ||
		policy.kind !== "fixed" ||
		!policy.cacheTouched ||
		policy.ttlMs === undefined ||
		!Number.isSafeInteger(policy.capturedAt) ||
		policy.capturedAt < 0 ||
		!Number.isSafeInteger(previous.observedAt) ||
		previous.observedAt < policy.capturedAt
	)
		return;
	return {
		warmUntilMs: Math.max(0, policy.ttlMs - (previous.observedAt - policy.capturedAt)),
		coldAfterMs: policy.ttlMs,
	};
}

/** One provider response on a lane, as the decision ledger (or a session-log replay) records it. */
export interface CacheResponsePolicy {
	readonly observedAt: number;
	readonly cachePolicy?: CacheExpiryPolicy;
}

export interface CachePromptUsage {
	readonly input?: number;
	readonly cacheRead?: number;
	readonly cacheWrite?: number;
}

/** Prompt size excludes generated output. Older usage records can omit any of the three input counts. */
export function cachePromptCounts(usage: CachePromptUsage) {
	const cacheRead = usage.cacheRead ?? 0;
	return { cacheRead, prompt: (usage.input ?? 0) + cacheRead + (usage.cacheWrite ?? 0) };
}

export interface SurvivalObservation {
	readonly measuredCachePolicy?: CacheExpiryPolicy;
	/** `cacheLaneKey(api, provider, modelId)`. */
	readonly lane: string;
	readonly observedAt: number;
	/** Wall time from the lane's previous response to this request; absent on a lane's first request. */
	readonly gapMs?: number;
	/** Cache-read tokens over the lane's previous prompt, in [0, 1]; absent on a lane's first request. */
	readonly retained?: number;
	readonly promptTokens: number;
	readonly cacheReadTokens: number;
	readonly prefixIntact: "true" | "false" | "unknown";
}

export interface SurvivalSettings {
	/** Age at which an observation's weight halves; `Infinity` weighs all history equally. */
	readonly halfLifeMs: number;
	/** Effective observations a parent level (model, provider, TTL prior) counts for in a lane's bin. */
	readonly poolingWeight: number;
	/** Gap bins per factor of ten. */
	readonly binsPerDecade: number;
}

export interface SurvivalBin {
	/** Inclusive lower and exclusive upper gap bound of the bin. */
	readonly fromMs: number;
	readonly toMs: number;
	/** Estimated retained share; undefined when no level has evidence for this gap. */
	readonly retained: number | undefined;
	/** The lane's own effective sample count in this bin. */
	readonly laneEffectiveN: number;
	/**
	 * Standard error of `retained`: the spread of a share estimated from the lane's own effective count
	 * plus the pooling weight its parents count for. Zero where `retained` is certain (0 or 1).
	 */
	readonly standardError: number | undefined;
	/** The deepest level that had evidence: the lane itself, or what it borrowed from. */
	readonly source: "lane" | "model" | "provider" | "prior" | "none";
	/** Share of the lane's own weight in this bin from observations without prefix tracking. */
	readonly lowConfidenceShare: number;
}

export interface SurvivalCurve {
	readonly lane: string;
	readonly bins: readonly SurvivalBin[];
	/** The smallest prompt this lane ever served a cache read for: below it the provider caches nothing. */
	readonly minCacheableTokens: number | undefined;
	readonly laneObservations: number;
	/** The provider's documented cache lifetime the curve fell back to, where it has one. */
	readonly priorTtlMs: number | undefined;
	readonly priorWarmUntilMs: number | undefined;
}

/** Gap resolution floor: the first bin holds every gap under one second. */
const FIRST_BIN_UPPER_MS = 1_000;

export function laneParts(lane: string): { api: string; provider: string; modelId: string } {
	const [api = "", provider = "", modelId = ""] = lane.split("\u0000");
	return { api, provider, modelId };
}

/**
 * Who serves a lane's cache. A routing or hosting provider names its models `vendor/model`: each vendor
 * behind it keeps its own cache, so lanes pool with their vendor's lanes, never with every model the
 * provider fronts.
 */
function cacheHostKey({ provider, modelId }: ReturnType<typeof laneParts>): string {
	const slash = modelId.indexOf("/");
	return slash <= 0 ? provider : `${provider}/${modelId.slice(0, slash)}`;
}

export function gapBinIndex(gapMs: number, binsPerDecade: number): number {
	if (!(gapMs >= FIRST_BIN_UPPER_MS)) return 0;
	return 1 + Math.floor(Math.log10(gapMs / FIRST_BIN_UPPER_MS) * binsPerDecade);
}

function binBounds(index: number, binsPerDecade: number): { fromMs: number; toMs: number } {
	if (index === 0) return { fromMs: 0, toMs: FIRST_BIN_UPPER_MS };
	return {
		fromMs: FIRST_BIN_UPPER_MS * 10 ** ((index - 1) / binsPerDecade),
		toMs: FIRST_BIN_UPPER_MS * 10 ** (index / binsPerDecade),
	};
}

/** Share of a bin that lies below a TTL, measured on the log scale the bins are spaced on. */
function priorRetained(warmUntilMs: number, coldAfterMs: number, fromMs: number, toMs: number): number | undefined {
	if (toMs <= warmUntilMs) return 1;
	if (fromMs >= coldAfterMs) return 0;
	return undefined;
}

export function decayWeight(ageMs: number, halfLifeMs: number): number {
	if (!Number.isFinite(halfLifeMs)) return 1;
	return 0.5 ** (Math.max(0, ageMs) / halfLifeMs);
}

interface BinAccumulator {
	weight: number;
	weightSquared: number;
	weightedRetained: number;
	lowConfidenceWeight: number;
}

function measuring(observation: SurvivalObservation): observation is SurvivalObservation & {
	gapMs: number;
	retained: number;
} {
	return (
		observation.prefixIntact !== "false" &&
		typeof observation.gapMs === "number" &&
		Number.isFinite(observation.gapMs) &&
		typeof observation.retained === "number" &&
		Number.isFinite(observation.retained)
	);
}

function addMeasurement(
	bins: Map<number, BinAccumulator>,
	index: number,
	weight: number,
	weightedRetained: number,
	lowConfidence: boolean,
): void {
	let bin = bins.get(index);
	if (!bin) {
		bin = { weight: 0, weightSquared: 0, weightedRetained: 0, lowConfidenceWeight: 0 };
		bins.set(index, bin);
	}
	bin.weight += weight;
	bin.weightSquared += weight * weight;
	bin.weightedRetained += weightedRetained;
	if (lowConfidence) bin.lowConfidenceWeight += weight;
}

/** Kish effective sample size: equal weights give the count, skewed weights give fewer. */
export function effectiveN(bin: { weight: number; weightSquared: number } | undefined): number {
	return bin && bin.weightSquared > 0 ? (bin.weight * bin.weight) / bin.weightSquared : 0;
}

/** Give the parent estimate a fixed weight as the lane accumulates its own evidence. */
export function pooledMean(mean: number, n: number, parent: number, poolingWeight: number): number {
	return (n * mean + poolingWeight * parent) / (n + poolingWeight);
}

function shrink(
	own: BinAccumulator | undefined,
	parent: number | undefined,
	poolingWeight: number,
): number | undefined {
	if (!own || !(own.weight > 0)) return parent;
	const mean = own.weightedRetained / own.weight;
	return parent === undefined ? mean : pooledMean(mean, effectiveN(own), parent, poolingWeight);
}

/** Pool-adjacent-violators for a non-increasing sequence; entries without a value are skipped. */
export function nonIncreasing(
	values: readonly (number | undefined)[],
	weights: readonly number[],
): (number | undefined)[] {
	const blocks: { value: number; weight: number; end: number }[] = [];
	values.forEach((value, index) => {
		if (value === undefined) return;
		const block = { value, weight: Math.max(weights[index] ?? 0, Number.EPSILON), end: index };
		while (blocks.length) {
			const previous = blocks[blocks.length - 1]!;
			if (previous.value >= block.value) break;
			const weight = previous.weight + block.weight;
			block.value = (previous.value * previous.weight + block.value * block.weight) / weight;
			block.weight = weight;
			blocks.pop();
		}
		blocks.push(block);
	});
	const out = values.slice();
	let index = 0;
	for (const block of blocks) {
		for (; index <= block.end; index++) if (values[index] !== undefined) out[index] = block.value;
	}
	return out;
}

/**
 * The survival curve of one lane from every observation available (all lanes: the lane's model and
 * provider peers are its pooling parents). Only the previous response can supply the TTL prior.
 */
export function survivalCurve(
	observations: readonly SurvivalObservation[],
	lane: string,
	settings: SurvivalSettings,
	now: number,
	previous?: CacheResponsePolicy,
): SurvivalCurve {
	const target = laneParts(lane);
	const host = cacheHostKey(target);
	const policy = previous?.cachePolicy;
	const laneBins = new Map<number, BinAccumulator>();
	const modelBins = new Map<number, BinAccumulator>();
	const providerBins = new Map<number, BinAccumulator>();
	let laneObservations = 0;
	let minCacheableTokens: number | undefined;
	let lastIndex = -1;
	if (policy?.lane === lane && policy.kind !== "unknown") {
		for (const row of observations) {
			const measured = row.measuredCachePolicy;
			if (
				measured?.lane !== row.lane ||
				measured.accountScope !== policy.accountScope ||
				measured.kind !== policy.kind ||
				measured.wirePolicy !== policy.wirePolicy ||
				measured.ttlMs !== policy.ttlMs
			)
				continue;
			const own = row.lane === lane;
			// An observed hit establishes a cacheable size even when the prefix changed.
			if (own) {
				laneObservations++;
				if (row.cacheReadTokens > 0)
					minCacheableTokens = Math.min(minCacheableTokens ?? row.promptTokens, row.promptTokens);
			}
			if (!measuring(row)) continue;
			const parts = own ? target : laneParts(row.lane);
			const sameModel = parts.provider === target.provider && parts.modelId === target.modelId;
			if (!sameModel && cacheHostKey(parts) !== host) continue;
			const weight = decayWeight(now - row.observedAt, settings.halfLifeMs);
			if (!(weight > 0)) continue;
			const index = gapBinIndex(row.gapMs, settings.binsPerDecade);
			lastIndex = Math.max(lastIndex, index);
			const retained = weight * Math.min(1, Math.max(0, row.retained));
			const lowConfidence = row.prefixIntact === "unknown";
			addMeasurement(providerBins, index, weight, retained, lowConfidence);
			if (sameModel) addMeasurement(modelBins, index, weight, retained, lowConfidence);
			if (own) addMeasurement(laneBins, index, weight, retained, lowConfidence);
		}
	}
	const bounds = policy?.lane === lane ? cacheExpiryBounds(previous) : undefined;
	const ttlMs = bounds?.coldAfterMs;
	const warmUntilMs = bounds?.warmUntilMs;

	if (ttlMs !== undefined) lastIndex = Math.max(lastIndex, gapBinIndex(ttlMs, settings.binsPerDecade) + 1);

	const raw: (number | undefined)[] = [];
	const weights: number[] = [];
	const sources: SurvivalBin["source"][] = [];
	for (let index = 0; index <= lastIndex; index++) {
		const { fromMs, toMs } = binBounds(index, settings.binsPerDecade);
		const prior = ttlMs !== undefined ? priorRetained(warmUntilMs ?? 0, ttlMs, fromMs, toMs) : undefined;
		const fromProvider = shrink(providerBins.get(index), prior, settings.poolingWeight);
		const fromModel = shrink(modelBins.get(index), fromProvider, settings.poolingWeight);
		const value = shrink(laneBins.get(index), fromModel, settings.poolingWeight);
		raw.push(value);
		weights.push(effectiveN(laneBins.get(index)) + (value === undefined ? 0 : settings.poolingWeight));
		sources.push(
			laneBins.has(index)
				? "lane"
				: modelBins.has(index)
					? "model"
					: providerBins.has(index)
						? "provider"
						: prior !== undefined
							? "prior"
							: "none",
		);
	}
	const monotone = nonIncreasing(raw, weights);

	return {
		lane,
		bins: monotone.map((retained, index) => {
			const own = laneBins.get(index);
			const weight = weights[index] ?? 0;
			return {
				...binBounds(index, settings.binsPerDecade),
				retained,
				laneEffectiveN: effectiveN(own),
				standardError:
					retained === undefined || weight <= 0 ? undefined : Math.sqrt((retained * (1 - retained)) / weight),
				source: sources[index] ?? "none",
				lowConfidenceShare: own && own.weight > 0 ? own.lowConfidenceWeight / own.weight : 0,
			};
		}),
		minCacheableTokens,
		laneObservations,
		priorTtlMs: ttlMs,
		priorWarmUntilMs: warmUntilMs,
	};
}

/**
 * The curve's estimate for a gap. Past the last bin only a documented TTL still speaks (the cache is
 * gone after it); otherwise, past the evidence, there is no estimate.
 */
export function predictRetained(curve: SurvivalCurve, gapMs: number, binsPerDecade: number): number | undefined {
	return predictRetainedWithError(curve, gapMs, binsPerDecade)?.retained;
}

/** {@link predictRetained} with the estimate's standard error. */
export function predictRetainedWithError(
	curve: SurvivalCurve,
	gapMs: number,
	binsPerDecade: number,
): { retained: number; standardError: number } | undefined {
	const bin = curve.bins[gapBinIndex(gapMs, binsPerDecade)];
	if (bin) {
		return bin.retained === undefined ? undefined : { retained: bin.retained, standardError: bin.standardError ?? 0 };
	}
	return curve.priorTtlMs !== undefined && gapMs >= curve.priorTtlMs ? { retained: 0, standardError: 0 } : undefined;
}

/**
 * Oldest observation age that can still move an estimate: past it a row's decay weight is below the
 * double-precision resolution of a fresh row's weight (2^-52), so it adds nothing representable.
 */
export function negligibleAgeMs(halfLifeMs: number): number {
	return Number.isFinite(halfLifeMs) ? 52 * halfLifeMs : Number.POSITIVE_INFINITY;
}

/**
 * One history lineage: the requests made on one session's history between compactions. A lineage
 * ends at the next compaction or at the session's last request; the lineage still being written is
 * open (censored), since its end is not known yet.
 */
export interface LineageEpisode {
	readonly requests: number;
	readonly ended: boolean;
	/** Weight of the episode's evidence (recency decay); 1 when unweighted. */
	readonly weight?: number;
}

/** Minimum exposed survivor weight required by learned lineage Kaplan-Meier estimates to avoid thin-tail spikes. */
export const MIN_LINEAGE_EXPOSED_WEIGHT = 8;

/**
 * Median number of further requests a lineage makes, given it has already made `elapsed`: the
 * weighted Kaplan-Meier survival of lineage lengths, conditioned on surviving past `elapsed`, read at
 * one half. Open lineages count as survivors up to their length and are then censored. Undefined when
 * the evidence never falls to one half past `elapsed` (or when exposed weight falls below `minExposedWeight`).
 */
export function medianRemainingRequests(
	episodes: readonly LineageEpisode[],
	elapsed: number,
	minExposedWeight = 0,
): number | undefined {
	const lengths = new Map<number, { requests: number; exposed: number; ended: number }>();
	for (const { requests, ended, weight = 1 } of episodes) {
		if (!(requests > elapsed) || weight === 0) continue;
		let group = lengths.get(requests);
		if (!group) {
			group = { requests, exposed: 0, ended: 0 };
			lengths.set(requests, group);
		}
		group.exposed += weight;
		if (ended) group.ended += weight;
	}
	// A censored episode contributes through its last request, including any endings tied there.
	const ordered = [...lengths.values()].sort((a, b) => a.requests - b.requests);
	for (let i = ordered.length - 2; i >= 0; i--) ordered[i]!.exposed += ordered[i + 1]!.exposed;
	let survival = 1;
	for (const { requests, exposed, ended } of ordered) {
		if (exposed < minExposedWeight) return undefined;
		if (ended === 0 || exposed <= 0) continue;
		survival *= 1 - ended / exposed;
		if (survival <= 0.5) return requests - elapsed;
	}
	return undefined;
}

/** Split a session's ordered request lineage keys into episodes; the last one is open when `open`. */
export function lineageEpisodes(lineageKeys: readonly string[], open: boolean, weight?: number): LineageEpisode[] {
	const episodes: LineageEpisode[] = [];
	let current: string | undefined;
	let count = 0;
	for (const key of lineageKeys) {
		if (current !== undefined && key !== current) {
			episodes.push({ requests: count, ended: true, ...(weight !== undefined ? { weight } : {}) });
			count = 0;
		}
		current = key;
		count++;
	}
	if (count > 0) episodes.push({ requests: count, ended: !open, ...(weight !== undefined ? { weight } : {}) });
	return episodes;
}

/** One recorded lineage, as the decision ledger aggregates it. */
export interface RecordedLineage {
	readonly sessionId: string;
	readonly lineage: string;
	readonly requests: number;
	readonly lastObservedAt: number;
}

/**
 * The live lineage's requests so far and the median further requests learned from every recorded
 * lineage (recency-weighted by `halfLifeMs`). The live lineage is open; every other one ended when
 * its session compacted or stopped. `remaining` is undefined when no lineage that long has ended.
 */
export function lineageRemainingRequests(
	recorded: readonly RecordedLineage[],
	current: { readonly sessionId: string; readonly lineage: string },
	now: number,
	halfLifeMs: number,
	minExposedWeight = MIN_LINEAGE_EXPOSED_WEIGHT,
): { elapsed: number; remaining: number | undefined; lineages: number } {
	let elapsed = 0;
	const episodes = recorded.map((row) => {
		const open = row.sessionId === current.sessionId && row.lineage === current.lineage;
		if (open) elapsed = row.requests;
		return { requests: row.requests, ended: !open, weight: decayWeight(now - row.lastObservedAt, halfLifeMs) };
	});
	return {
		elapsed,
		remaining: medianRemainingRequests(episodes, elapsed, minExposedWeight),
		lineages: episodes.length,
	};
}
