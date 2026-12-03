/** Maps configured search APIs onto the same public-address-checked web transport. */
import { createHash } from "node:crypto";
import { isPlainRecord } from "../util/value-guards.ts";
import { PublicWebClient, PublicWebHttpError } from "./public-web-client.ts";
import { convertWebContent } from "./web-content.ts";

export interface WebSearchQuery {
	query: string;
	limit: number;
	recencyDays?: number;
	includeDomains: readonly string[];
	excludeDomains: readonly string[];
}

export interface WebSearchHit {
	title: string;
	url: string;
	snippet: string;
	publishedDate?: string;
}

export interface WebSearchProvider {
	readonly name: string;
	readonly supportsRecency?: boolean;
	redactResult?(result: WebSearchHit): WebSearchHit | undefined;
	search(query: WebSearchQuery, signal: AbortSignal): Promise<readonly WebSearchHit[]>;
}

type SearchApiOptions = NonNullable<Parameters<PublicWebClient["request"]>[4]>;
const dateSince = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

function candidateLimit({ limit, includeDomains, excludeDomains }: WebSearchQuery): number {
	return includeDomains.length || excludeDomains.length ? Math.min(20, limit * 2) : limit;
}

function object(value: unknown): Record<string, unknown> {
	return isPlainRecord(value) ? value : {};
}

function records(value: unknown): Record<string, unknown>[] {
	if (!Array.isArray(value)) throw new Error("Invalid search response");
	return value.filter(isPlainRecord);
}

function string(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function urlWith(base: string, parameters: Record<string, string>): string {
	const url = new URL(base);
	for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
	return url.href;
}

function hit(raw: Record<string, unknown>, summary: unknown, date?: unknown): WebSearchHit {
	return {
		title: string(raw.title),
		url: string(raw.url),
		snippet: string(summary),
		publishedDate: string(date) || undefined,
	};
}

function provider(
	name: string,
	client: PublicWebClient,
	build: (input: WebSearchQuery, page?: number) => { url: string; options?: SearchApiOptions },
	project: (body: Record<string, unknown>) => WebSearchHit[],
	secret?: string,
	paged = false,
): WebSearchProvider {
	return {
		name,
		...(secret
			? {
					redactResult(item: WebSearchHit): WebSearchHit | undefined {
						let decodedUrl = item.url;
						try {
							decodedUrl = decodeURIComponent(item.url);
						} catch {
							// The raw spelling remains available if a result has malformed escapes.
						}
						if (item.url.includes(secret) || decodedUrl.includes(secret)) return undefined;
						return {
							...item,
							title: item.title.replaceAll(secret, "[redacted]"),
							snippet: item.snippet.replaceAll(secret, "[redacted]"),
						};
					},
				}
			: {}),
		async search(input, signal) {
			try {
				const loadPage = async (page?: number) => {
					const { url, options } = build(input, page);
					const result = await client.request(url, "application/json", 12, signal, {
						...options,
						maxBytes: 1024 * 1024,
					});
					if (result.notModified) throw new Error("Unexpected search response");
					return project(object(JSON.parse(result.text))).slice(0, 100);
				};
				const hits = await loadPage();
				const target = candidateLimit(input);
				// SearXNG serves engine-sized pages. Fetch at most one extra page when filters need more candidates.
				if (paged && target > input.limit && hits.length < target) {
					const more = await loadPage(2).catch((error) => {
						signal.throwIfAborted();
						if (hits.length === 0) throw error;
						return [];
					});
					hits.push(...more);
				}
				return hits.slice(0, 100);
			} catch (error) {
				signal.throwIfAborted();
				// Transport failures can contain request objects or endpoints. Keep only the host-owned status.
				throw new Error(error instanceof PublicWebHttpError ? `HTTP ${error.status}` : "Provider unavailable");
			}
		},
	};
}

export function configuredWebSearchProviders(client = new PublicWebClient(), env = process.env) {
	const brave = env.BRAVE_SEARCH_API_KEY?.trim();
	const tavily = env.TAVILY_API_KEY?.trim();
	const exa = env.EXA_API_KEY?.trim();
	const searx = env.SEARXNG_URL?.trim();
	const providers: WebSearchProvider[] = [];
	if (brave)
		providers.push(
			provider(
				"Brave",
				client,
				(input) => ({
					url: urlWith("https://api.search.brave.com/res/v1/web/search", {
						q: input.query,
						count: String(candidateLimit(input)),
						...(input.recencyDays === undefined
							? {}
							: { freshness: `${dateSince(input.recencyDays).slice(0, 10)}to${dateSince(0).slice(0, 10)}` }),
					}),
					options: { credential: { header: "X-Subscription-Token", value: brave } },
				}),
				(body) =>
					records(object(body.web).results ?? []).map((entry) => hit(entry, entry.description, entry.page_age)),
				brave,
			),
		);

	if (tavily)
		providers.push(
			provider(
				"Tavily",
				client,
				({ query, limit, recencyDays, includeDomains, excludeDomains }) => ({
					url: "https://api.tavily.com/search",
					options: {
						credential: { header: "Authorization", value: `Bearer ${tavily}` },
						json: {
							query,
							max_results: limit,
							...(recencyDays === undefined ? {} : { start_date: dateSince(recencyDays).slice(0, 10) }),
							...(includeDomains.length ? { include_domains: includeDomains } : {}),
							...(excludeDomains.length ? { exclude_domains: excludeDomains } : {}),
						},
					},
				}),
				(body) => records(body.results).map((entry) => hit(entry, entry.content, entry.published_date)),
				tavily,
			),
		);

	if (exa)
		providers.push(
			provider(
				"Exa",
				client,
				({ query, limit, recencyDays, includeDomains, excludeDomains }) => ({
					url: "https://api.exa.ai/search",
					options: {
						credential: { header: "x-api-key", value: exa },
						json: {
							query,
							numResults: limit,
							contents: { text: { maxCharacters: 900 }, highlights: { numSentences: 3, highlightsPerUrl: 2 } },
							...(recencyDays === undefined ? {} : { startPublishedDate: dateSince(recencyDays) }),
							...(includeDomains.length ? { includeDomains } : {}),
							...(excludeDomains.length ? { excludeDomains } : {}),
						},
					},
				}),
				(body) =>
					records(body.results).map((entry) => {
						const baseUrl = typeof entry.url === "string" ? entry.url : "https://exa.ai";
						const highlights = Array.isArray(entry.highlights)
							? entry.highlights
									.filter((item): item is string => typeof item === "string" && item.trim() !== "")
									.slice(0, 4)
									.filter(
										(item) =>
											convertWebContent(item.slice(0, 1200), "text/html", "text", baseUrl, {
												extractMain: false,
											}).trim() !== "",
									)
							: [];
						return hit(entry, highlights.length ? highlights.join(" ... ") : entry.text, entry.publishedDate);
					}),
				exa,
			),
		);

	if (searx)
		providers.push(
			provider(
				"SearXNG",
				client,
				({ query, recencyDays }, page) => {
					const url = new URL(searx);
					if (url.username || url.password || url.search) throw new Error("Invalid search endpoint");
					if (!url.pathname.endsWith("/search")) url.pathname = `${url.pathname.replace(/\/$/u, "")}/search`;
					return {
						url: urlWith(url.href, {
							q: query,
							format: "json",
							...(page ? { pageno: String(page) } : {}),
							...(recencyDays === undefined
								? {}
								: { time_range: recencyDays <= 1 ? "day" : recencyDays <= 30 ? "month" : "year" }),
						}),
					};
				},
				(body) => records(body.results).map((entry) => hit(entry, entry.content, entry.publishedDate)),
				undefined,
				true,
			),
		);

	if (!providers.length)
		providers.push({
			...provider(
				"Wikipedia",
				client,
				(input) => ({
					url: urlWith("https://en.wikipedia.org/w/api.php", {
						action: "query",
						list: "search",
						format: "json",
						srsearch: input.query,
						srlimit: String(candidateLimit(input)),
					}),
				}),
				(body) =>
					records(object(body.query).search).flatMap((entry) => {
						if (typeof entry.pageid !== "number" || !Number.isSafeInteger(entry.pageid) || entry.pageid < 1)
							return [];
						return [
							{
								title: string(entry.title),
								url: `https://en.wikipedia.org/?curid=${entry.pageid}`,
								snippet: string(entry.snippet),
							},
						];
					}),
			),
			supportsRecency: false,
		});

	// Credential rotation partitions search results; the cache receives only this digest.
	const key = createHash("sha256")
		.update(JSON.stringify([brave, tavily, exa, searx]))
		.digest("hex");
	return { providers, key };
}
