/**
 * Cache economics: what continuing on a cached prefix costs against rewriting it. One module prices
 * every such choice: an early (pre-hard-boundary) compaction, a context-GC rewrite of already-sent
 * history, and the cold write a model switch pays. Safety and recovery compaction is not priced here.
 */

import { resolveModelCost } from "@caupulican/pi-ai/usage";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { CompactionCacheFacts } from "../context/cache-knowledge.ts";

/**
 * The comparison behind an early compaction: keep the prefix and resume, or compact now and continue on
 * the shorter one. Every quantity is learned or catalog-priced; nothing here is a tuned constant.
 *
 * Resume: the next request reads the prefix P, a share `retained` of it from cache (R), the rest at the
 * cold price; each further request reads P from cache.
 * Compact: the summarizer reads P (on the session lane at the same R; elsewhere cold), generates the
 * summary at the output price, the next request writes the compacted prefix P' cold, and each further
 * request reads P' from cache.
 */
export interface CompactionEconomicsInput {
	/** Context the next request would carry (P). */
	readonly prefixTokens: number;
	/**
	 * Non-compactable request envelope (system prompt and provider-visible tool schemas) that remains present
	 * after compaction and cannot be compressed by `afterRatio`. Active skills are not in it: each is a durable
	 * host record (one per skill) that a compaction carries past the cut, so it counts toward `compactedTokens`.
	 */
	readonly nonCompactableTokens?: number;
	/** Expected context after compacting (P'), from learned compaction outcomes. */
	readonly compactedTokens: number;
	/** Expected tokens the summarizer generates, from learned compaction outcomes. */
	readonly summaryOutputTokens: number;
	/** Requests expected on this history, the next one included (learned lineage lifetime). */
	readonly remainingRequests: number;
	/**
	 * The share of P the next request finds cached, from the lane's survival curve at the real idle gap,
	 * with its standard error. Undefined without evidence: then every share is possible.
	 */
	readonly retained?: { readonly retained: number; readonly standardError: number };
	/** The summarizer runs on the session lane (same model, the sent prefix): it reads P as resume would. */
	readonly summarizerSharesLane: boolean;
	/** The summarizer's cold price, when it runs on another lane and reads P uncached. */
	readonly summarizerColdUsdPerMillion?: number;
	/**
	 * The summary was prepared while the lane idled: its read of P and its output are already paid, so
	 * compacting now costs only writing and reading the compacted prefix.
	 */
	readonly summaryPrepared?: boolean;
	readonly cacheReadUsdPerMillion?: number;
	/** What a prefix the provider has not cached costs: its cache-write price, else its input price. */
	readonly coldUsdPerMillion?: number;
	/** The summarizer's output price. */
	readonly outputUsdPerMillion?: number;
	/** Prices at the compacted size, where a tiered model changes price below a threshold. */
	readonly compactedCacheReadUsdPerMillion?: number;
	readonly compactedColdUsdPerMillion?: number;
}

export type CompactionEconomicsVerdict =
	| {
			readonly proceed: true;
			readonly reason: string;
			/** Saving at the least favorable share the evidence allows. */
			readonly savingUsd: number;
			readonly resumeUsd: number;
			readonly compactUsd: number;
	  }
	| {
			readonly proceed: false;
			readonly reason: "insufficient_evidence" | "insufficient_savings";
			readonly detail: string;
			readonly savingUsd?: number;
	  };

/**
 * Compact only when compacting is cheaper at every cache share the evidence cannot rule out: the saving
 * is taken at the least favorable end of `retained` +/- one standard error (the whole [0, 1] range
 * without evidence), so an uncertain curve never forces a context-losing compaction.
 */
/** A priced compaction verdict as the decision ledger records it. */
export function compactionVerdictDecision(
	kind: string,
	verdict: CompactionEconomicsVerdict,
	decidedAt: number,
	detail: Readonly<Record<string, number | string>>,
): {
	kind: string;
	decidedAt: number;
	admit: boolean;
	reason: string;
	savingUsd?: number;
	detail: Readonly<Record<string, number | string>>;
} {
	harnessLog.debug("compaction", "an early compaction was priced", () => ({
		kind,
		admit: verdict.proceed,
		reason: verdict.reason,
		savingUsd: verdict.savingUsd ?? null,
	}));
	return {
		kind,
		decidedAt,
		admit: verdict.proceed,
		reason: verdict.proceed ? verdict.reason : `${verdict.reason}: ${verdict.detail}`,
		...(verdict.savingUsd !== undefined ? { savingUsd: verdict.savingUsd } : {}),
		detail,
	};
}

export function priceCompaction(input: CompactionEconomicsInput | undefined): CompactionEconomicsVerdict {
	if (!input)
		return {
			proceed: false,
			reason: "insufficient_evidence",
			detail: "no compaction on record to learn a compaction's size and cost from",
		};
	const costs = compactionCosts(input);
	if (!costs) {
		return { proceed: false, reason: "insufficient_evidence", detail: "prices unknown; no fabricated savings" };
	}
	const compact = (share: number) => (input.summaryPrepared ? 0 : costs.summarize(share)) + costs.continueCompacted;
	const shares = input.retained
		? [
				Math.max(0, input.retained.retained - input.retained.standardError),
				Math.min(1, input.retained.retained + input.retained.standardError),
			]
		: [0, 1];
	const worst = shares
		.map((share) => ({ share, saving: costs.resume(share) - compact(share) }))
		.reduce((a, b) => (b.saving < a.saving ? b : a));
	const resumeUsd = costs.resume(worst.share);
	const compactUsd = compact(worst.share);
	const basis = `${input.remainingRequests} requests, cache share ${worst.share.toFixed(2)}`;
	if (worst.saving <= 0) {
		return {
			proceed: false,
			reason: "insufficient_savings",
			detail: `compacting ${compactUsd.toFixed(6)} USD is not below resuming ${resumeUsd.toFixed(6)} USD (${basis})`,
			savingUsd: worst.saving,
		};
	}
	return {
		proceed: true,
		reason: `compacting saves ${worst.saving.toFixed(6)} USD: ${compactUsd.toFixed(6)} against resuming ${resumeUsd.toFixed(6)} (${basis})`,
		savingUsd: worst.saving,
		resumeUsd,
		compactUsd,
	};
}

/**
 * The three costs every compaction price is made of, or undefined without prices:
 * - `resume(share)`: the next request reads the prefix with `share` of it cached, and each further
 *   request reads it from cache;
 * - `summarize(share)`: the summarizer reads the prefix (on the session lane at `share`, elsewhere cold)
 *   and generates the summary at the output price;
 * - `continueCompacted`: the next request writes the compacted prefix cold, and each further request
 *   reads it from cache.
 */
function compactionCosts(
	input: Omit<CompactionEconomicsInput, "retained">,
): { resume(share: number): number; summarize(share: number): number; continueCompacted: number } | undefined {
	const read = input.cacheReadUsdPerMillion;
	const cold = input.coldUsdPerMillion;
	const output = input.outputUsdPerMillion;
	if (read === undefined || cold === undefined || output === undefined) return undefined;
	const prefix = Math.max(0, input.prefixTokens);
	const nonCompactable = Math.min(prefix, Math.max(0, Math.round(input.nonCompactableTokens ?? 0)));
	const compacted = Math.max(nonCompactable, Math.max(0, input.compactedTokens));
	const further = Math.max(0, input.remainingRequests - 1);
	const firstRead = (share: number) => usd(prefix, share * read + (1 - share) * cold);
	return {
		resume: (share) => firstRead(share) + further * usd(prefix, read),
		summarize: (share) =>
			(input.summarizerSharesLane ? firstRead(share) : usd(prefix, input.summarizerColdUsdPerMillion ?? cold)) +
			usd(input.summaryOutputTokens, output),
		continueCompacted:
			usd(compacted, input.compactedColdUsdPerMillion ?? cold) +
			further * usd(compacted, input.compactedCacheReadUsdPerMillion ?? read),
	};
}

/** Everything {@link planIdlePreparation} prices a preparation with. */
export interface IdlePreparationInput extends Omit<CompactionEconomicsInput, "retained" | "summaryPrepared"> {
	/** The lane's survival curve: the share still cached after an idle gap, with its standard error. */
	retainedAt(gapMs: number): { readonly retained: number; readonly standardError: number } | undefined;
	/** Learned idle gaps before the next request, for whatever holds the lane now. */
	readonly returnGapsMs: readonly number[];
	/** Moments the preparation may run at (the curve's measurement resolution). */
	readonly candidateTimesMs: readonly number[];
}

/**
 * When to prepare a compaction while the lane idles, if ever. Preparing at t pays the summarizer at the
 * cache share left at t, and helps only when the next request comes after t: then the best of resuming
 * and compacting without a summary, `min(resume, summarize + continue)`, becomes the best with one,
 * `min(resume, continue)`. The expected value over the learned return gaps is maximized over the
 * candidate moments; nothing is planned when no moment has a positive value. Shares are taken at their
 * least favorable end: the preparation's read at the colder bound, a return's at the warmer (a warm
 * return needs no summary). A gap the curve has no evidence for counts as fully warm.
 */
export function planIdlePreparation(
	input: IdlePreparationInput,
): { prepareAtMs: number; valueUsd: number } | undefined {
	if (!input.summarizerSharesLane) return undefined;
	const costs = compactionCosts(input);
	if (!costs) return undefined;
	const candidates = [...new Set(input.candidateTimesMs)]
		.filter((time) => time > 0)
		.sort((a, b) => a - b)
		.map((time) => ({ time, preparation: undefined as number | undefined, sum: 0 }));
	if (!candidates.length) return undefined;
	const share = (gapMs: number, bound: -1 | 1) => {
		const estimate = input.retainedAt(gapMs);
		if (!estimate) return bound > 0 ? 1 : 0;
		return Math.min(1, Math.max(0, estimate.retained + bound * estimate.standardError));
	};
	// Keep one sum per candidate, in observation order. Early returns still count in the denominator.
	let samples = 0;
	for (const gap of input.returnGapsMs) {
		if (!Number.isFinite(gap) || gap < 0) continue;
		samples++;
		if (candidates[0]!.time >= gap) continue;
		const warm = share(gap, 1);
		const resume = costs.resume(warm);
		const benefit =
			Math.min(resume, costs.summarize(warm) + costs.continueCompacted) - Math.min(resume, costs.continueCompacted);
		for (const candidate of candidates) {
			if (candidate.time >= gap) break;
			candidate.preparation ??= costs.summarize(share(candidate.time, -1));
			candidate.sum = candidate.sum + benefit - candidate.preparation;
		}
	}
	let best: { prepareAtMs: number; valueUsd: number } | undefined;
	for (const candidate of candidates) {
		if (candidate.preparation === undefined) break;
		const value = candidate.sum / samples;
		// Among equally valuable moments the latest wins: a later preparation wastes less on a return the
		// learned gaps did not show.
		if (value > 1e-6 && (!best || value >= best.valueUsd)) best = { prepareAtMs: candidate.time, valueUsd: value };
	}
	return best;
}

/**
 * Who executes a unit of work (conversation-continuity Q8 as refined by the KV-cache rule): the talker
 * on its own warm cache, or a worker given a brief. The talker pays each of its learned requests for the
 * work reading its whole prefix from cache. Each independent worker writes its own brief cold, reads its
 * small prefix on each request, and generates a bounded report; the combined evidence is appended to the
 * talker's prefix once, cold. Workers win only when the complete fan-out is cheaper; without prices, a
 * learned request count, or a valid fan-out count the talker keeps the work.
 */
export function priceExecutor(input: {
	readonly talkerPrefixTokens: number;
	readonly briefTokens: number;
	/**
	 * What a worker sends before its brief (system prompt and tool schemas), learned from the requests
	 * workers sent; the talker keeps the work while it is unknown.
	 */
	readonly workerPrefixTokens: number | undefined;
	readonly reportTokens: number;
	/** Independent worker conversations launched for this route. Every one pays prefix, brief, and output. */
	readonly workers: number;
	/** The requests this kind of work has learned to take on the talker. */
	readonly requests: number | undefined;
	readonly talker: EffectiveModelPricing | undefined;
	readonly worker: EffectiveModelPricing | undefined;
}): { executor: "root" | "worker"; reason: string; talkerUsd?: number; workerUsd?: number } {
	const { talker, worker, requests } = input;
	const workers = Number.isInteger(input.workers) && input.workers > 0 ? input.workers : undefined;
	if (
		!talker ||
		!worker ||
		requests === undefined ||
		requests <= 0 ||
		input.workerPrefixTokens === undefined ||
		worker.output === undefined ||
		workers === undefined
	) {
		return {
			executor: "root",
			reason: "no learned request count, worker prefix, valid fan-out count or prices; the talker keeps the work",
		};
	}
	const talkerUsd = requests * usd(input.talkerPrefixTokens, talker.cacheRead);
	// Every independent worker pays its own prefix and brief cold once, reads them on later requests,
	// and generates its own bounded report. Only the final combined evidence is appended to the talker.
	const workerStart = input.workerPrefixTokens + input.briefTokens;
	const workerUsd =
		workers *
			(usd(workerStart, coldInputPrice(worker)) +
				Math.max(0, requests - 1) * usd(workerStart, worker.cacheRead) +
				usd(input.reportTokens, worker.output)) +
		usd(input.reportTokens, coldInputPrice(talker));
	const workerLabel = `${workers} worker${workers === 1 ? "" : "s"}`;
	return workerUsd < talkerUsd
		? {
				executor: "worker",
				reason: `${workerLabel} on independent briefs cost ${workerUsd.toFixed(6)} USD against ${talkerUsd.toFixed(6)} USD on the talker over ${requests} requests`,
				talkerUsd,
				workerUsd,
			}
		: {
				executor: "root",
				reason: `the talker's warm prefix costs ${talkerUsd.toFixed(6)} USD against ${workerUsd.toFixed(6)} USD for ${workerLabel} over ${requests} requests`,
				talkerUsd,
				workerUsd,
			};
}

/**
 * Root and worker lanes price compaction using the catalog prices and learned after/output ratios.
 * Both ratios apply to compactable tokens. The retained messages are added to the fixed request floor.
 */
export function compactionPricingFor(input: {
	readonly model: Parameters<typeof resolveEffectiveModelPricing>[0];
	readonly summarizer: Parameters<typeof resolveEffectiveModelPricing>[0];
	readonly summarizerSharesLane: boolean;
	readonly prefixTokens: number;
	readonly nonCompactableTokens?: number;
	readonly facts: CompactionCacheFacts;
}): CompactionEconomicsInput | undefined {
	const { outcome } = input.facts;
	if (!outcome) return;
	const nonCompactableTokens = Math.max(0, Math.min(input.prefixTokens, Math.round(input.nonCompactableTokens ?? 0)));
	const compactableTokens = Math.max(0, input.prefixTokens - nonCompactableTokens);
	const compactedTokens = Math.max(
		nonCompactableTokens,
		Math.min(input.prefixTokens, nonCompactableTokens + Math.round(compactableTokens * outcome.afterRatio)),
	);
	const pre = resolveEffectiveModelPricing(input.model, input.prefixTokens);
	const post =
		compactedTokens === input.prefixTokens ? pre : resolveEffectiveModelPricing(input.model, compactedTokens);
	const summarizerPricing =
		input.summarizer === input.model ? pre : resolveEffectiveModelPricing(input.summarizer, input.prefixTokens);
	return {
		prefixTokens: input.prefixTokens,
		...(input.nonCompactableTokens !== undefined ? { nonCompactableTokens } : {}),
		compactedTokens,
		summaryOutputTokens: Math.round(compactableTokens * outcome.outputRatio),
		remainingRequests: Math.max(1, input.facts.remainingRequests ?? 1),
		retained: input.facts.retained,
		summarizerSharesLane: input.summarizerSharesLane,
		cacheReadUsdPerMillion: pre?.cacheRead,
		coldUsdPerMillion: pre && coldInputPrice(pre),
		summarizerColdUsdPerMillion: summarizerPricing && coldInputPrice(summarizerPricing),
		outputUsdPerMillion: summarizerPricing?.output,
		compactedCacheReadUsdPerMillion: post?.cacheRead,
		compactedColdUsdPerMillion: post && coldInputPrice(post),
	};
}

export interface EffectiveModelPricing {
	readonly input: number;
	/** Undefined when the catalog prices no output. */
	readonly output: number | undefined;
	readonly cacheRead: number;
	readonly cacheWrite: number;
}

export function coldInputPrice(pricing: EffectiveModelPricing): number {
	return pricing.cacheWrite > 0 ? pricing.cacheWrite : pricing.input;
}

/** Use the same whole-request rates as measured usage, including the summarizer's output tier. */
export function resolveEffectiveModelPricing(
	model: Parameters<typeof resolveModelCost>[0],
	tokens: number,
): EffectiveModelPricing | undefined {
	return model.cost?.input === undefined ? undefined : resolveModelCost(model, tokens);
}

export function usd(tokens: number, perMillion: number): number {
	return (tokens / 1_000_000) * perMillion;
}

/**
 * A proposed rewrite of already-sent history: context GC packing messages the provider has already
 * cached. The provider re-prefills everything from the first rewritten message on, so the rewrite is
 * paid once on that suffix; the packed tokens are then saved on every later request that reads the
 * shorter prefix instead of the original.
 */
export interface SentPrefixRewriteEconomicsInput {
	/** Tokens the batch removes from every later request (original minus packed form). */
	readonly savedTokens: number;
	/** Tokens of already-sent history from the first rewritten message to the sent mark, as sent. */
	readonly rewrittenTokens: number;
	/** Later requests expected to read this prefix before it is rewritten anyway (compaction). */
	readonly remainingRequests: number;
	/** Where `remainingRequests` came from, named in the verdict's reason. */
	readonly remainingBasis?: string;
	readonly cacheReadUsdPerMillion?: number;
	/** What a prefix the provider has not cached costs: its cache-write price, else its input price. */
	readonly coldUsdPerMillion?: number;
	/** When false (unmetered/subscription lane), gate rewrites behind compaction pressure and higher margins. */
	readonly metered?: boolean;
	/** Current estimated context size in tokens, checked against `compactionTriggerTokens` for unmetered lanes. */
	readonly currentTokens?: number;
	/** Compaction trigger threshold in tokens for the executing lane. */
	readonly compactionTriggerTokens?: number;
}

/** Scale an estimated rewrite suffix up when a live usage anchor exceeds its heuristic token estimate. */
export function calibratedSentPrefixRewriteTokens(
	rewrittenTokens: number,
	estimatedAnchoredTokens: number,
	actualUsageTokens: number,
	frameOverheadTokens: number,
): number {
	const scale = actualUsageTokens > 0 ? Math.max(1, actualUsageTokens / Math.max(1, estimatedAnchoredTokens)) : 1;
	return Math.round(rewrittenTokens * scale) + frameOverheadTokens;
}

export interface SentPrefixRewriteVerdict {
	readonly admit: boolean;
	readonly reason: string;
	readonly savingUsd?: number;
	readonly costUsd?: number;
}

/**
 * Admit a rewrite of already-sent history only when it pays: the suffix that must be re-prefilled
 * costs its cold price instead of its cache-read price once, and the batch saves its tokens at the
 * cache-read price on every remaining request. Require a positive re-prefill cost, a 50% saving margin,
 * and at least one cent in net savings before accepting a change to the sent prefix.
 */
export function priceSentPrefixRewrite(input: SentPrefixRewriteEconomicsInput): SentPrefixRewriteVerdict {
	const verdict = priceRewriteVerdict(input);
	harnessLog.log(
		verdict.admit ? "info" : "debug",
		"compaction",
		verdict.admit
			? "a rewrite of already-sent history was admitted"
			: "a rewrite of already-sent history was not admitted",
		() => ({
			savedTokens: input.savedTokens,
			rewrittenTokens: input.rewrittenTokens,
			remainingRequests: input.remainingRequests,
			savingUsd: verdict.savingUsd ?? null,
			costUsd: verdict.costUsd ?? null,
		}),
	);
	return verdict;
}

function priceRewriteVerdict(input: SentPrefixRewriteEconomicsInput): SentPrefixRewriteVerdict {
	const read = input.cacheReadUsdPerMillion;
	const cold = input.coldUsdPerMillion;
	if (read === undefined || cold === undefined) {
		return { admit: false, reason: "prices unknown; the sent prefix stays as sent" };
	}
	if (input.savedTokens <= 0) return { admit: false, reason: "the batch saves nothing" };
	const unmetered = input.metered === false;
	if (
		unmetered &&
		input.compactionTriggerTokens !== undefined &&
		input.currentTokens !== undefined &&
		input.currentTokens < 0.65 * input.compactionTriggerTokens
	) {
		return { admit: false, reason: "unmetered lane is below compaction pressure; keeping sent prefix intact" };
	}
	const reprefilled = Math.max(0, input.rewrittenTokens - input.savedTokens);
	const costUsd = usd(reprefilled, Math.max(0, cold - read));
	const savingUsd = usd(input.savedTokens, read) * Math.max(0, input.remainingRequests);
	const requestsText = `${input.remainingRequests} requests${input.remainingBasis ? ` (${input.remainingBasis})` : ""}`;
	if (costUsd <= 0) {
		return { admit: false, reason: "no positive re-prefill cost was established", savingUsd, costUsd };
	}
	const margin = unmetered ? 2.5 : 1.5;
	const minNetUsd = unmetered ? 0.05 : 0.01;
	return savingUsd >= costUsd * margin && savingUsd - costUsd >= minNetUsd
		? {
				admit: true,
				reason: `saves ${savingUsd.toFixed(6)} USD over ${requestsText} against a ${costUsd.toFixed(6)} USD re-prefill`,
				savingUsd,
				costUsd,
			}
		: {
				admit: false,
				reason: `re-prefill ${costUsd.toFixed(6)} USD leaves insufficient margin on ${savingUsd.toFixed(6)} USD saved over ${requestsText}`,
				savingUsd,
				costUsd,
			};
}
