/** Fetches public pages and PDFs with bounded batch output, heading navigation and artifacts. */
import { type Static, Type } from "typebox";
import type { AgentTool } from "../../kernel/index.ts";
import { markNativeParallelDispatch } from "../codemode/receipt.ts";
import type { ArtifactStore } from "../context/context-artifacts.ts";
import { formatArtifactNotice, packToolOutput } from "../context/tool-output-packer.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { utf8PrefixByBytes } from "../util/bounded-value.ts";
import type { PublicWebClient } from "../web/public-web-client.ts";
import type { projectWebPage as projectWebPageFn } from "../web/web-page.ts";
import { MAX_WEBFETCH_TIMEOUT_SECONDS } from "../web/webfetch-limits.ts";
import { createConcurrencyLimiter } from "./search-tool-runtime.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const urlSchema = Type.String({ maxLength: 8192 });
const webFetchSchema = Type.Object({
	url: Type.Optional(urlSchema),
	format: Type.Optional(Type.Union([Type.Literal("markdown"), Type.Literal("text"), Type.Literal("html")])),
	timeout: Type.Optional(
		Type.Number({
			description: "Seconds",
			exclusiveMinimum: 0,
			maximum: MAX_WEBFETCH_TIMEOUT_SECONDS,
		}),
	),
	urls: Type.Optional(Type.Array(urlSchema, { minItems: 1, maxItems: 8 })),
	extractMain: Type.Optional(Type.Boolean()),
	outline: Type.Optional(Type.Boolean()),
	section: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
	cursor: Type.Optional(Type.Integer({ minimum: 0 })),
	query: Type.Optional(Type.String({ maxLength: 512 })),
});
export type WebFetchInput = Static<typeof webFetchSchema>;
export interface WebFetchDetails {
	url: string;
	contentType: string;
	bytes: number;
	truncated: boolean;
	artifactId?: string;
	nextCursor?: number;
	totalChars?: number;
}
type WebFetchItem = WebFetchDetails | { error: string };
export type WebFetchToolDetails =
	| WebFetchDetails
	| { items: WebFetchItem[]; artifactIds: string[]; truncated: boolean };

export interface WebFetchOptions {
	client?: PublicWebClient;
	artifactStore?: ArtifactStore;
}

const PAGE_BYTES = 16 * 1024;
const BATCH_BYTES = 48 * 1024;

export function createWebFetchToolDefinition(
	_cwd: string,
	options?: WebFetchOptions,
): ToolDefinition<typeof webFetchSchema, WebFetchToolDetails> {
	let client = options?.client;
	return markNativeParallelDispatch<ToolDefinition<typeof webFetchSchema, WebFetchToolDetails>>({
		name: "webfetch",
		label: "webfetch",
		readOnly: true,
		description:
			"Fetch pages or PDFs (url or up to 8 urls). Markdown default. Use query, outline, section, or cursor for long pages.",
		promptSnippet: "Fetch public pages/PDFs",
		parameters: webFetchSchema,
		async execute(toolCallId, input, signal) {
			const [
				{ PublicWebClient: PublicWebClientCtor },
				{ convertWebContentDegrading },
				{ projectWebPage, SectionNotFoundError, validateWebPageOptions },
				{ extractWebPdf },
			] = await Promise.all([
				import("../web/public-web-client.ts"),
				import("../web/web-content.ts"),
				import("../web/web-page.ts"),
				import("../web/web-pdf.ts"),
			]);
			if (!client) client = new PublicWebClientCtor();
			const activeClient = client;
			const { format = "markdown", timeout, outline, section, cursor, extractMain, query } = input;
			if (!["markdown", "text", "html"].includes(format)) throw new Error("Invalid WebFetch format");
			if ((input.url === undefined) === (input.urls === undefined)) throw new Error("Supply url or urls");
			const urls = input.urls ?? [input.url!];
			if (urls.length < 1 || urls.length > 8) throw new Error("Supply one to eight URLs");
			validateWebPageOptions({ outline, section, cursor, query });
			const navigating = outline === true || section !== undefined || cursor !== undefined || query !== undefined;
			if ((outline || section !== undefined || query !== undefined) && format === "html")
				throw new Error("Use markdown or text for heading navigation");
			const accept =
				format === "html"
					? "text/html,application/xhtml+xml,text/plain;q=0.8,application/pdf;q=0.7"
					: "text/markdown,text/plain;q=0.9,text/html;q=0.8,application/pdf;q=0.8,application/json;q=0.7";
			const maxBytes = Math.min(PAGE_BYTES, Math.floor(BATCH_BYTES / urls.length) - 1024);
			const batchArtifacts = new Set<string>();
			const fetchPage = async (url: string) => {
				const result = await activeClient.getCached(url, accept, timeout, signal, { allowPdf: true });
				const pdf = result.contentType === "application/pdf" ? extractWebPdf(result.rawBytes) : undefined;
				const converted = pdf
					? { content: pdf.content || "No supported PDF text found.", degraded: false }
					: convertWebContentDegrading(result.text, result.contentType, format, result.url, { extractMain });
				signal?.throwIfAborted();
				const source = input.urls ? utf8PrefixByBytes(result.url, 512) : result.url;
				let page: ReturnType<typeof projectWebPageFn> | undefined;
				try {
					page =
						navigating || Buffer.byteLength(converted.content) > maxBytes
							? projectWebPage(converted.content, input, maxBytes)
							: undefined;
				} catch (error) {
					if (!(error instanceof SectionNotFoundError)) throw error;
					const statusLine = error.indexTruncated
						? "[Section not found; heading index reached limit and later headings were omitted.]"
						: "[Section not found]";
					const headingsText = error.availableHeadings.length
						? `\n\nAvailable headings:\n${error.availableHeadings.map((heading) => `- ${heading}`).join("\n")}`
						: "";
					const fullBody = `${statusLine}${headingsText}`;
					const body = utf8PrefixByBytes(fullBody, maxBytes);
					return {
						text: `Source: ${source}\n\n${body}`,
						details: {
							url: result.url,
							contentType: result.contentType,
							bytes: result.bytes,
							truncated: error.indexTruncated || body.length < fullBody.length,
						},
					};
				}
				const packed =
					!page || (page.truncated && !outline)
						? packToolOutput(
								{
									toolName: "webfetch",
									path: result.url,
									rawContent: converted.content,
									sessionEntryId: toolCallId,
									reproducible: false,
									truncation: { maxBytes },
								},
								options?.artifactStore,
								toolCallId,
							)
						: undefined;
				if (input.urls && packed?.artifactId) batchArtifacts.add(packed?.artifactId);
				const coreNotices = [
					converted.degraded ? "[HTML exceeded the conversion budget; plain-text extract of the same page.]" : "",
					pdf?.limited ? "[PDF extraction reached its safety limit. Text is partial.]" : "",
					page?.indexTruncated ? "[Heading index reached limit; later headings omitted.]" : "",
					outline && page?.truncated ? "[Heading outline truncated. Use section or cursor to continue.]" : "",
					page?.nextCursor !== undefined ? `Next cursor: ${page.nextCursor} of ${page.totalChars} characters` : "",
					packed?.artifactId
						? formatArtifactNotice(packed?.artifactId)
						: packed?.truncation.truncated
							? "[Output truncated; artifact storage unavailable.]"
							: "",
				]
					.filter(Boolean)
					.map((line) => `\n${line}`)
					.join("");
				const envelopeRemaining = Math.max(0, 1024 - Buffer.byteLength(`Source: ${source}\n\n${coreNotices}`));
				const clippedAmbiguity =
					page?.ambiguityNote && envelopeRemaining >= 40
						? `\n${utf8PrefixByBytes(page.ambiguityNote, envelopeRemaining - 1)}`
						: "";
				const notice = `${clippedAmbiguity}${coreNotices}`;
				const details: WebFetchDetails = {
					url: result.url,
					contentType: result.contentType,
					bytes: result.bytes,
					truncated: page?.truncated === true || packed?.truncation.truncated === true || pdf?.limited === true,
					artifactId: packed?.artifactId,
					...(page ? { nextCursor: page.nextCursor, totalChars: page.totalChars } : {}),
				};
				return {
					text: `Source: ${source}\n\n${page?.content ?? packed?.content ?? converted.content}${notice}`,
					details,
				};
			};
			if (input.url !== undefined) {
				const { text, details } = await fetchPage(input.url);
				return { content: [{ type: "text", text }], details };
			}
			const run = createConcurrencyLimiter(4);
			const items = await Promise.all(
				urls.map((url, index) =>
					run(async () => {
						try {
							return await fetchPage(url);
						} catch (error) {
							signal?.throwIfAborted();
							const reason = error instanceof Error ? error.message.slice(0, 256) : "Fetch failed";
							return { text: `URL ${index + 1}: ${reason}`, details: { error: reason } };
						}
					}, signal),
				),
			)
				.then((values) => {
					signal?.throwIfAborted();
					return values;
				})
				.catch((error) => {
					// A cancelled batch publishes no artifact references. Existing leases belong only to completed results.
					for (const id of batchArtifacts) options?.artifactStore?.removeReference(id, toolCallId);
					throw error;
				});
			const details = items.map((item) => item.details);
			const successful = details.filter((item): item is WebFetchDetails => !("error" in item));
			return {
				content: items.map(({ text }) => ({ type: "text" as const, text })),
				details: {
					items: details,
					artifactIds: [...new Set(successful.flatMap(({ artifactId }) => artifactId ?? []))],
					truncated: successful.some((item) => item.truncated),
				},
				...(successful.length === 0 ? { isError: true } : {}),
			};
		},
	});
}

export function createWebFetchTool(
	cwd: string,
	options?: WebFetchOptions,
): AgentTool<typeof webFetchSchema, WebFetchToolDetails> {
	return wrapToolDefinition(createWebFetchToolDefinition(cwd, options));
}
