/** Fetches public pages and PDFs with bounded batch output, heading navigation and artifacts. */
import { type Static, Type } from "typebox";
import type { AgentTool } from "../../kernel/index.ts";
import { markNativeParallelDispatch } from "../codemode/receipt.ts";
import type { ArtifactStore } from "../context/context-artifacts.ts";
import { formatArtifactNotice, packToolOutput } from "../context/tool-output-packer.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { utf8PrefixByBytes } from "../util/bounded-value.ts";
import { MAX_WEB_TIMEOUT_SECONDS, PublicWebClient } from "../web/public-web-client.ts";
import { convertWebContentDegrading } from "../web/web-content.ts";
import { projectWebPage } from "../web/web-page.ts";
import { extractWebPdf } from "../web/web-pdf.ts";
import { createConcurrencyLimiter } from "./search-tool-runtime.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const urlSchema = Type.String({ maxLength: 8192 });
const webFetchSchema = Type.Object({
	url: Type.Optional(urlSchema),
	format: Type.Optional(Type.Union([Type.Literal("markdown"), Type.Literal("text"), Type.Literal("html")])),
	timeout: Type.Optional(
		Type.Number({
			description: "Timeout per URL in seconds (default 30)",
			exclusiveMinimum: 0,
			maximum: MAX_WEB_TIMEOUT_SECONDS,
		}),
	),
	urls: Type.Optional(Type.Array(urlSchema, { minItems: 1, maxItems: 8 })),
	extractMain: Type.Optional(Type.Boolean()),
	outline: Type.Optional(Type.Boolean()),
	section: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
	cursor: Type.Optional(Type.Integer({ minimum: 0 })),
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
	const client = options?.client ?? new PublicWebClient();
	return markNativeParallelDispatch<ToolDefinition<typeof webFetchSchema, WebFetchToolDetails>>({
		name: "webfetch",
		label: "webfetch",
		readOnly: true,
		description:
			"Fetch public HTTP(S) pages or PDFs. Use url or up to eight urls. Markdown is the default. Set extractMain false for the full page. Use outline, section, or the returned cursor to navigate long pages.",
		promptSnippet: "Fetch public pages with url or urls; use outline, section, cursor",
		parameters: webFetchSchema,
		async execute(toolCallId, input, signal) {
			const { format = "markdown", timeout, outline, section, cursor, extractMain } = input;
			if (!["markdown", "text", "html"].includes(format)) throw new Error("Invalid WebFetch format");
			if ((input.url === undefined) === (input.urls === undefined)) throw new Error("Supply url or urls");
			const urls = input.urls ?? [input.url!];
			if (urls.length < 1 || urls.length > 8) throw new Error("Supply one to eight URLs");
			const navigating = outline === true || section !== undefined || cursor !== undefined;
			if ((outline || section !== undefined) && format === "html")
				throw new Error("Use markdown or text for heading navigation");
			const accept =
				format === "html"
					? "text/html,application/xhtml+xml,text/plain;q=0.8,application/pdf;q=0.7"
					: "text/markdown,text/plain;q=0.9,text/html;q=0.8,application/pdf;q=0.8,application/json;q=0.7";
			const maxBytes = Math.min(PAGE_BYTES, Math.floor(BATCH_BYTES / urls.length) - 1024);
			const batchArtifacts = new Set<string>();
			const fetchPage = async (url: string) => {
				const result = await client.getCached(url, accept, timeout, signal, { allowPdf: true });
				const pdf = result.contentType === "application/pdf" ? extractWebPdf(result.rawBytes) : undefined;
				const converted = pdf
					? { content: pdf.content || "No supported PDF text found.", degraded: false }
					: convertWebContentDegrading(result.text, result.contentType, format, result.url, { extractMain });
				signal?.throwIfAborted();
				const page =
					navigating || Buffer.byteLength(converted.content) > maxBytes
						? projectWebPage(converted.content, input, maxBytes)
						: undefined;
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
				const notice = [
					converted.degraded ? "[HTML exceeded the conversion budget; plain-text extract of the same page.]" : "",
					pdf?.limited ? "[PDF extraction reached its safety limit. Text is partial.]" : "",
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
				const details: WebFetchDetails = {
					url: result.url,
					contentType: result.contentType,
					bytes: result.bytes,
					truncated: page?.truncated === true || packed?.truncation.truncated === true || pdf?.limited === true,
					artifactId: packed?.artifactId,
					...(page ? { nextCursor: page.nextCursor, totalChars: page.totalChars } : {}),
				};
				const source = input.urls ? utf8PrefixByBytes(result.url, 768) : result.url;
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
