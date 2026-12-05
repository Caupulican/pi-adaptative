/** Exposes bounded public search results and provider failures as untrusted evidence. */
import { Type } from "typebox";
import { markNativeParallelDispatch } from "../codemode/receipt.ts";
import type { ArtifactStore } from "../context/context-artifacts.ts";
import { formatArtifactNotice, packToolOutput } from "../context/tool-output-packer.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { fencedUntrustedBlock, UNTRUSTED_WEB_OUTPUT } from "../security/untrusted-boundary.ts";
import type { WebCache } from "../web/web-cache.ts";
import type { WebSearchResult } from "../web/web-search.ts";
import type { WebSearchProvider } from "../web/web-search-providers.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const query = Type.String({ minLength: 1, maxLength: 1024 });
const domainFilters = Type.Array(Type.String({ minLength: 1, maxLength: 253 }), { maxItems: 20 });
const webSearchSchema = Type.Object({
	query: Type.Optional(query),
	queries: Type.Optional(Type.Array(query, { minItems: 1, maxItems: 5 })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
	recencyDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
	includeDomains: Type.Optional(domainFilters),
	excludeDomains: Type.Optional(domainFilters),
});

export interface WebSearchOptions {
	providers?: readonly WebSearchProvider[];
	artifactStore?: ArtifactStore;
}

function formatSearchEvidence(
	results: readonly WebSearchResult[],
	failures: readonly { provider: string; reason: string }[],
): string {
	const lines = results.map((item, index) => {
		let host = "";
		try {
			host = new URL(item.url).hostname;
		} catch {
			host = "";
		}
		const meta = [
			host,
			item.publishedDate ? item.publishedDate.slice(0, 10) : undefined,
			item.provider,
			item.cached ? "cached" : undefined,
		]
			.filter(Boolean)
			.join(", ");
		return [`[${index + 1}] ${item.title}${meta ? ` (${meta})` : ""}`, item.url, item.snippet]
			.filter(Boolean)
			.join("\n");
	});
	const body = lines.length ? lines.join("\n\n") : "No results.";
	if (!failures.length) return body;
	const failed = failures.map((failure) => `${failure.provider}: ${failure.reason}`).join("; ");
	return `${body}\n\nProvider failures: ${failed}`;
}

export function createWebSearchToolDefinition(options?: WebSearchOptions) {
	let injectedCache: WebCache | undefined;
	const definition: ToolDefinition<typeof webSearchSchema> = {
		name: "web_search",
		label: "web_search",
		readOnly: true,
		description: "Search public sources with one query or up to five queries. Filter by domain or recency.",
		promptSnippet: "Search public sources by query or queries",
		parameters: webSearchSchema,
		async execute(toolCallId, input, signal) {
			const [{ searchWeb }, { configuredWebSearchProviders }] = await Promise.all([
				import("../web/web-search.ts"),
				import("../web/web-search-providers.ts"),
			]);
			let providers: readonly WebSearchProvider[];
			let key: string;
			let cache: WebCache | undefined;
			if (options?.providers) {
				if (!injectedCache) {
					const { WebCache: WebCacheCtor } = await import("../web/web-cache.ts");
					injectedCache = new WebCacheCtor();
				}
				providers = options.providers;
				key = "injected";
				cache = injectedCache;
			} else {
				const configured = configuredWebSearchProviders();
				providers = configured.providers;
				key = configured.key;
				cache = undefined;
			}
			const { results, failures, failedQueries, queryCount } = await searchWeb(input, providers, key, signal, cache);
			signal?.throwIfAborted();
			const serialized = formatSearchEvidence(results, failures);
			const packed = packToolOutput(
				{
					toolName: "web_search",
					rawContent: serialized,
					sessionEntryId: toolCallId,
					reproducible: false,
					truncation: { maxBytes: 16 * 1024 },
				},
				options?.artifactStore,
				toolCallId,
			);
			const evidence = fencedUntrustedBlock({ type: "text", text: packed.content }, UNTRUSTED_WEB_OUTPUT);
			return {
				content: [
					evidence,
					...(packed.artifactId ? [{ type: "text" as const, text: formatArtifactNotice(packed.artifactId) }] : []),
				],
				details: {
					results,
					failures,
					failedQueries,
					truncated: packed.truncation.truncated,
					artifactId: packed.artifactId,
				},
				...(failedQueries === queryCount ? { isError: true } : {}),
			};
		},
	};
	return markNativeParallelDispatch(definition);
}

export function createWebSearchTool(options?: WebSearchOptions) {
	return wrapToolDefinition(createWebSearchToolDefinition(options));
}
