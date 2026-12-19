/** Validates, caches and deduplicates search evidence independently of provider response shape. */
import { createConcurrencyLimiter } from "../../kernel/tool-contracts/search-contracts.ts";
import { sharedWebCache, type WebCache } from "./web-cache.ts";
import { convertWebContent } from "./web-content.ts";
import { safeSlicePrefix } from "./web-page.ts";
import type { WebSearchHit, WebSearchProvider, WebSearchQuery } from "./web-search-providers.ts";

export interface WebSearchInput {
	query?: string;
	queries?: readonly string[];
	limit?: number;
	recencyDays?: number;
	includeDomains?: readonly string[];
	excludeDomains?: readonly string[];
}

export interface WebSearchResult extends WebSearchHit {
	provider: string;
	cached: boolean;
}

interface SearchFailure {
	provider: string;
	reason: string;
}

interface CachedHit extends Omit<WebSearchResult, "cached"> {
	host: string;
	path: string;
	published: number;
}

interface CachedSearch {
	succeeded: boolean;
	results: CachedHit[];
	failures: SearchFailure[];
}

function domains(input: readonly string[] | undefined): string[] {
	if ((input?.length ?? 0) > 20) throw new Error("Use at most 20 domain filters per list");
	return [
		...new Set(
			(input ?? []).map((domain) => {
				const name = domain.trim().toLowerCase().replace(/\.$/u, "");
				if (
					name.length > 253 ||
					!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(name)
				)
					throw new Error("Domain filters must be hostnames");
				return name;
			}),
		),
	].sort();
}

function matchesDomain(hostname: string, names: readonly string[]): boolean {
	return names.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

function normalizedHost(url: URL | null): string {
	return url?.hostname.replace(/\.$/u, "").toLowerCase() ?? "";
}

function publishedWithin(date: number, cutoff: number, now = Date.now()): boolean {
	return date >= cutoff && date <= now + 86_400_000;
}

function normalizedHit(
	hit: WebSearchHit,
	input: WebSearchQuery,
	provider: WebSearchProvider,
	cutoff?: number,
): CachedHit | undefined {
	if (hit.url.length > 2048) return undefined;
	const url = URL.parse(hit.url);
	if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return undefined;
	const hostname = normalizedHost(url);
	if (
		matchesDomain(hostname, input.excludeDomains) ||
		(input.includeDomains.length && !matchesDomain(hostname, input.includeDomains))
	)
		return undefined;
	const date = hit.publishedDate ? Date.parse(hit.publishedDate) : NaN;
	if (cutoff !== undefined && !publishedWithin(date, cutoff)) return undefined;
	url.hash = "";
	for (const key of [...url.searchParams.keys()]) {
		if (/^(utm_|fbclid$|gclid$)/iu.test(key)) url.searchParams.delete(key);
	}
	const display = (value: string, limit: number) =>
		safeSlicePrefix(
			convertWebContent(safeSlicePrefix(value, limit * 4), "text/html", "text", url.href, { extractMain: false })
				.replace(/\s+/gu, " ")
				.replace(/(?:\s*\.\.\.\s*){2,}/gu, " ... ")
				.trim(),
			limit,
		);
	const title = display(hit.title, 240);
	if (!title) return undefined;
	const publishedDate = Number.isFinite(date) ? new Date(date).toISOString() : undefined;
	const normalized = {
		title,
		url: url.href,
		snippet: display(hit.snippet, 800),
		...(publishedDate && { publishedDate }),
	};
	const result = provider.redactResult ? provider.redactResult(normalized) : normalized;
	if (!result) return undefined;
	// A custom redactor may replace fields. Keep only metadata for the returned evidence.
	const source = result.url === url.href ? url : URL.parse(result.url);
	return {
		...result,
		provider: provider.name,
		host: source === url ? hostname : normalizedHost(source),
		path: source?.pathname.toLowerCase() ?? "",
		published: result.publishedDate === publishedDate ? date : Date.parse(result.publishedDate ?? ""),
	};
}

function rankAndDiversifyResults(
	entries: readonly (CachedHit & { cached: boolean })[],
	queries: readonly string[],
): WebSearchResult[] {
	if (entries.length === 0) return [];
	const tokens = [
		...new Set(
			(
				queries
					.join(" ")
					.toLowerCase()
					.match(/[\p{L}\p{N}][\p{L}\p{N}._/-]*/gu) ?? []
			).filter((token) => token.length >= 2 || /[^\x00-\x7f]/u.test(token)),
		),
	].slice(0, 16);
	const now = Date.now();
	const recentCutoff = now - 90 * 86_400_000;
	const scored = entries.map(({ host, path, published, ...entry }, index) => {
		const title = entry.title.toLowerCase();
		const snippet = entry.snippet.toLowerCase();
		let relevance = 0;
		for (const token of tokens) {
			if (title.includes(token)) relevance += 2.5;
			if (snippet.includes(token)) relevance += 1;
			if (path.includes(token)) relevance += 0.5;
		}
		const recency = publishedWithin(published, recentCutoff, now) ? 0.5 : 0;
		return { entry, host, index, score: relevance > 0 ? relevance + recency : 0 };
	});
	scored.sort((a, b) => b.score - a.score || a.index - b.index);
	const primary: WebSearchResult[] = [];
	const overflow: WebSearchResult[] = [];
	const unmatched: WebSearchResult[] = [];
	const hostCounts = new Map<string, number>();
	for (const { entry, host, score } of scored) {
		if (score <= 0) {
			unmatched.push(entry);
			continue;
		}
		const seen = hostCounts.get(host) ?? 0;
		if (seen < 2) {
			hostCounts.set(host, seen + 1);
			primary.push(entry);
		} else {
			overflow.push(entry);
		}
	}
	return [...primary, ...overflow, ...unmatched];
}

export async function searchWeb(
	input: WebSearchInput,
	providers: readonly WebSearchProvider[],
	providerKey: string,
	signal?: AbortSignal,
	cache: WebCache = sharedWebCache,
): Promise<{ results: WebSearchResult[]; failures: SearchFailure[]; failedQueries: number; queryCount: number }> {
	if ((input.query === undefined) === (input.queries === undefined)) throw new Error("Supply query or queries");
	const queries = (input.queries ?? [input.query ?? ""]).map((query) => query.trim().normalize("NFC"));
	if (!queries.length || queries.length > 5 || queries.some((query) => !query || query.length > 1024))
		throw new Error("Supply one to five non-empty queries of at most 1,024 characters each");
	const { limit = 8, recencyDays } = input;
	if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error("Limit must be between 1 and 20");
	if (recencyDays !== undefined && (!Number.isSafeInteger(recencyDays) || recencyDays < 1 || recencyDays > 3650))
		throw new Error("Recency must be between 1 and 3,650 days");
	const includeDomains = domains(input.includeDomains);
	const excludeDomains = domains(input.excludeDomains);
	const run = createConcurrencyLimiter(4);
	const batches = await Promise.all(
		[...new Set(queries)].map((query) =>
			run(async () => {
				const criteria = { query, limit, recencyDays, includeDomains, excludeDomains };
				const key = JSON.stringify(["search", providerKey, criteria]);
				const timeout = AbortSignal.timeout(30_000);
				const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
				return cache.read<CachedSearch>(
					key,
					5 * 60_000,
					async (_stale, owner) => {
						const failures: SearchFailure[] = [];
						let succeeded = false;
						const cutoff = recencyDays === undefined ? undefined : Date.now() - recencyDays * 86_400_000;
						for (const provider of providers) {
							owner.throwIfAborted();
							if (cutoff !== undefined && provider.supportsRecency === false) {
								failures.push({ provider: provider.name, reason: "Recency filtering is unavailable" });
								continue;
							}
							try {
								const hits = await provider.search(criteria, owner);
								succeeded = true;
								const byUrl = new Map<string, CachedHit>();
								for (const hit of hits) {
									const result = normalizedHit(hit, criteria, provider, cutoff);
									if (result && !byUrl.has(result.url)) byUrl.set(result.url, result);
									if (byUrl.size >= limit) break;
								}
								if (!byUrl.size) continue;
								const value = { results: [...byUrl.values()], failures, succeeded };
								return { value, bytes: Buffer.byteLength(JSON.stringify(value)) };
							} catch (error) {
								owner.throwIfAborted();
								const message = error instanceof Error ? error.message : "";
								failures.push({
									provider: provider.name,
									reason: /^HTTP [1-5]\d{2}$/u.test(message) ? message : "Provider unavailable",
								});
							}
						}
						const value = { results: [], failures, succeeded };
						return {
							value,
							bytes: Buffer.byteLength(JSON.stringify(value)),
							cacheable: succeeded && failures.length === 0,
						};
					},
					deadline,
				);
			}, signal),
		),
	);
	const results = new Map<string, CachedHit & { cached: boolean }>();
	const failures = new Map<string, SearchFailure>();
	for (const { value, cached } of batches) {
		for (const item of value.results) {
			if (!results.has(item.url)) results.set(item.url, { ...item, cached });
		}
		for (const failure of value.failures) failures.set(`${failure.provider}:${failure.reason}`, failure);
	}
	return {
		results: rankAndDiversifyResults([...results.values()], queries),
		failures: [...failures.values()],
		failedQueries: batches.filter(({ value }) => !value.succeeded).length,
		queryCount: batches.length,
	};
}
