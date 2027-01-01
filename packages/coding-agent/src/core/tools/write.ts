import { mkdir as fsMkdir, writeFile as fsWriteFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Container, Text } from "@caupulican/pi-tui";
import { harnessLog } from "../../kernel/harness-log.ts";
import { fsyncDirectory } from "../../kernel/storage/atomic-file.ts";
import {
	type WriteOperations,
	type WriteToolDetails,
	type WriteToolInput,
	writeSchema,
} from "../../kernel/tool-contracts/write.ts";
import type { AgentTool } from "../../kernel/types.ts";
import { keyHint } from "../../presentation/keybinding-hints.ts";
import { getLanguageFromPath, highlightCode, type Theme } from "../../presentation/theme-model.ts";
import type { ToolDefinition, ToolRenderResultOptions } from "../extensions/types.ts";
import { recordMutation } from "../system-one/mutation-receipts.ts";
import {
	assertMutationActive,
	bindFileMutation,
	type FileContentReference,
	type FileMutationIntentController,
	FileMutationPreflightError,
	type FileMutationToolOptions,
	resolveMutationPathTarget,
} from "./file-mutation-intent.ts";
import { traceToolCalls, trimTrailingEmptyLines } from "./read.ts";
import { normalizeDisplayText, renderToolPath, replaceTabs, str } from "./render-utils.ts";
import { assertNoNulInWriteContent } from "./text-nul-guard.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const defaultWriteOperations: WriteOperations = {
	createFile: async (path, content) => {
		await fsWriteFile(path, content, { encoding: "utf-8", flag: "wx", flush: true });
		await fsyncDirectory(dirname(path));
	},
	mkdir: (dir) => fsMkdir(dir, { recursive: true }).then(() => {}),
};

export type WriteToolOptions = FileMutationToolOptions<WriteOperations>;

type WriteHighlightCache = {
	argsRef: unknown;
	rawPath: string | null;
	countCompleteLines: boolean;
	expanded: boolean;
	renderedLines: string[];
	totalLines?: number;
	cappedByCharacters: boolean;
	cappedByLines: boolean;
};

class WriteCallRenderComponent extends Text {
	cache?: WriteHighlightCache;

	constructor() {
		super("", 0, 0);
	}
}

const WRITE_COLLAPSED_PREVIEW_LINES = 10;
const WRITE_COLLAPSED_PREVIEW_CHARS = 8_192;

function countWriteDisplayLines(fileContent: string): number {
	let lastContentIndex = fileContent.length - 1;
	while (lastContentIndex >= 0) {
		const code = fileContent.charCodeAt(lastContentIndex);
		if (code !== 10 && code !== 13) break;
		lastContentIndex--;
	}
	if (lastContentIndex < 0) return 0;

	let lines = 1;
	for (let i = 0; i <= lastContentIndex; i++) {
		if (fileContent.charCodeAt(i) === 10) lines++;
	}
	return lines;
}

function buildCollapsedWriteSource(fileContent: string): {
	source: string;
	cappedByCharacters: boolean;
	cappedByLines: boolean;
} {
	const rawPrefix = fileContent.slice(0, WRITE_COLLAPSED_PREVIEW_CHARS);
	const normalizedPrefix = replaceTabs(normalizeDisplayText(rawPrefix));
	let end = normalizedPrefix.length;
	let newlineCount = 0;
	for (let i = 0; i < normalizedPrefix.length; i++) {
		if (normalizedPrefix.charCodeAt(i) !== 10) continue;
		newlineCount++;
		if (newlineCount === WRITE_COLLAPSED_PREVIEW_LINES) {
			end = i;
			break;
		}
	}
	const cappedByLines = end < normalizedPrefix.length;
	return {
		source: normalizedPrefix.slice(0, end),
		cappedByCharacters: !cappedByLines && rawPrefix.length < fileContent.length,
		cappedByLines,
	};
}

function buildWriteHighlightCache(
	argsRef: unknown,
	rawPath: string | null,
	fileContent: string,
	countCompleteLines: boolean,
	expanded: boolean,
): WriteHighlightCache {
	const lang = rawPath ? getLanguageFromPath(rawPath) : undefined;
	if (expanded) {
		const source = replaceTabs(normalizeDisplayText(fileContent));
		const renderedLines = trimTrailingEmptyLines(lang ? highlightCode(source, lang) : source.split("\n"));
		return {
			argsRef,
			rawPath,
			countCompleteLines,
			expanded,
			renderedLines,
			totalLines: renderedLines.length,
			cappedByCharacters: false,
			cappedByLines: false,
		};
	}

	const preview = buildCollapsedWriteSource(fileContent);
	const renderedLines = trimTrailingEmptyLines(
		lang ? highlightCode(preview.source, lang) : preview.source.split("\n"),
	);
	return {
		argsRef,
		rawPath,
		countCompleteLines,
		expanded,
		renderedLines,
		totalLines: countCompleteLines ? countWriteDisplayLines(fileContent) : undefined,
		cappedByCharacters: preview.cappedByCharacters,
		cappedByLines: preview.cappedByLines,
	};
}

function getWriteHighlightCache(
	cache: WriteHighlightCache | undefined,
	argsRef: unknown,
	rawPath: string | null,
	fileContent: string,
	countCompleteLines: boolean,
	expanded: boolean,
): WriteHighlightCache {
	if (
		cache &&
		cache.argsRef === argsRef &&
		cache.rawPath === rawPath &&
		cache.countCompleteLines === countCompleteLines &&
		cache.expanded === expanded
	) {
		return cache;
	}
	return buildWriteHighlightCache(argsRef, rawPath, fileContent, countCompleteLines, expanded);
}

function formatWriteCall(
	args: { path?: string; file_path?: string; content?: string; contentRef?: string; payloadRef?: string } | undefined,
	options: ToolRenderResultOptions,
	theme: Theme,
	cache: WriteHighlightCache | undefined,
	cwd: string,
): string {
	const rawPath = str(args?.file_path ?? args?.path);
	const fileContent = str(args?.content);
	const hasContent = typeof args?.content === "string";
	const pathDisplay = renderToolPath(rawPath, theme, cwd);
	let text = `${theme.fg("toolTitle", theme.bold("write"))} ${pathDisplay}`;

	if (!hasContent && typeof args?.contentRef !== "string" && typeof args?.payloadRef !== "string") {
		text += `\n\n${theme.fg("error", "[invalid content arg - expected string]")}`;
	} else if (hasContent && fileContent) {
		const lang = rawPath ? getLanguageFromPath(rawPath) : undefined;
		const displayLines = cache?.renderedLines ?? [];
		text += `\n\n${displayLines.map((line) => (lang ? line : theme.fg("toolOutput", replaceTabs(line)))).join("\n")}`;
		if (!options.expanded && cache && (cache.cappedByCharacters || cache.cappedByLines)) {
			const total = cache.totalLines;
			if (cache.cappedByCharacters) {
				const totalSuffix = total === undefined ? "" : `; ${total} total line${total === 1 ? "" : "s"}`;
				text += `${theme.fg("muted", `\n... (preview capped at ${WRITE_COLLAPSED_PREVIEW_CHARS} characters${totalSuffix},`)} ${keyHint("app.tools.expand", "to expand")})`;
			} else if (total === undefined) {
				text += `${theme.fg("muted", "\n... (preview capped,")} ${keyHint("app.tools.expand", "to expand")})`;
			} else {
				const remaining = Math.max(0, total - displayLines.length);
				if (remaining > 0) {
					text += `${theme.fg("muted", `\n... (${remaining} more lines, ${total} total,`)} ${keyHint("app.tools.expand", "to expand")})`;
				}
			}
		}
	} else if (args?.contentRef) {
		text += `\n\n${theme.fg("muted", `reuse ${args.contentRef}`)}`;
	} else if (args?.payloadRef) {
		text += `\n\n${theme.fg("muted", `retarget ${args.payloadRef}`)}`;
	}

	return text;
}

async function writeCollisionWithRetainedPayload(
	error: FileMutationPreflightError,
	input: WriteToolInput,
	intentController: FileMutationIntentController,
	signal?: AbortSignal,
): Promise<Error> {
	const retargetError = (reference: string): Error =>
		new Error(
			`PI_FILE_MUTATION_RETARGET write_collision: ${reference}. write only creates new files. Reuse this ref only with write. For existing files use edit({path,edits:[{oldText,newText}]}).`,
		);
	if ("contentRef" in input) {
		await intentController.assertContentReference(input.contentRef, signal);
		return retargetError(`contentRef ${input.contentRef}`);
	}
	if ("payloadRef" in input) {
		await intentController.assertMutationPayload(input.payloadRef, "write", signal);
		return retargetError(`payloadRef ${input.payloadRef}`);
	}

	try {
		const retained = await intentController.retainMutationPayload("write", input.content);
		if (retained) {
			return retargetError(`payloadRef ${retained.payloadRef}`);
		}
	} catch {
		// The collision remains authoritative when the bounded retry cache is unavailable.
	}
	return new Error(
		`${error.message} write only creates new files; use edit to modify an existing file. The payload could not be retained within the secure retry-cache bound.`,
	);
}

function formatWriteResult(
	result: { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean },
	theme: Theme,
): string | undefined {
	if (!result.isError) {
		return undefined;
	}
	const output = result.content
		.filter((c) => c.type === "text")
		.map((c) => c.text || "")
		.join("\n");
	if (!output) {
		return undefined;
	}
	return `\n${theme.fg("error", output)}`;
}

export function createWriteToolDefinition(
	cwd: string,
	options?: WriteToolOptions,
): ToolDefinition<typeof writeSchema, WriteToolDetails> {
	return traceToolCalls(buildWriteToolDefinition(cwd, options));
}

function buildWriteToolDefinition(
	cwd: string,
	options?: WriteToolOptions,
): ToolDefinition<typeof writeSchema, WriteToolDetails> {
	const ops = options?.operations ?? defaultWriteOperations;
	const { intentController, failureRecovery } = bindFileMutation("write", cwd, options);
	return {
		name: "write",
		label: "write",
		description:
			"Create a new file; it never overwrites, so use edit for existing files. Pass content, or contentRef to copy bytes already written or edited in this session.",
		promptSnippet: "Create new files",
		neverDefer: true,
		parameters: writeSchema,
		mutationTarget: resolveMutationPathTarget,
		failureRecovery,
		async execute(toolCallId, input: WriteToolInput, signal?: AbortSignal, _onUpdate?, _ctx?) {
			const { path } = input;
			const absolutePath = intentController.resolvePath(path, cwd);
			const content = "content" in input && typeof input.content === "string" ? input.content : undefined;
			const contentRef =
				"contentRef" in input && typeof input.contentRef === "string" ? input.contentRef : undefined;
			const payloadRef =
				"payloadRef" in input && typeof input.payloadRef === "string" ? input.payloadRef : undefined;
			if ([content, contentRef, payloadRef].filter((value) => value !== undefined).length !== 1) {
				throw new Error("Write requires exactly one of content, contentRef, or payloadRef.");
			}
			// Validation phase: content carrying U+0000 is refused here, before the mutation queue and
			// before the parent directory or the file itself is created. A reference instead of inline
			// content names bytes this guard already cleared when they were first authored.
			if (content !== undefined) assertNoNulInWriteContent(content);
			try {
				const lease = await intentController.prepare("write", absolutePath, signal, path);
				return await intentController.withMutationQueue(
					absolutePath,
					async () => {
						assertMutationActive(signal);
						await intentController.assertCurrent(lease, signal);
						await ops.mkdir(intentController.parentPath(absolutePath));
						assertMutationActive(signal);

						let contentReference: FileContentReference;
						try {
							if (content !== undefined) {
								await ops.createFile(absolutePath, content);
								contentReference = intentController.rememberContent(absolutePath, content);
							} else if (contentRef !== undefined) {
								contentReference = await intentController.copyReferencedContent(
									contentRef,
									absolutePath,
									signal,
								);
							} else {
								if (payloadRef === undefined) throw new Error("Write requires a payload reference.");
								contentReference = await intentController.copyMutationPayload(payloadRef, absolutePath, signal);
							}
						} catch (error) {
							if (typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST") {
								throw new FileMutationPreflightError(
									"write_collision",
									`Write collision: ${path} already exists; no content was overwritten.`,
								);
							}
							throw error;
						}
						assertMutationActive(signal);

						const byteCount = contentReference.byteLength;
						recordMutation(signal, "write", toolCallId, absolutePath, {
							byteLength: byteCount,
							digest: intentController.contentDigest(contentReference.contentRef),
						});
						return {
							content: [
								{
									type: "text" as const,
									text: `Successfully wrote ${byteCount} bytes to ${path}; this write is complete, so do not call write again for this path. To copy these exact bytes to a different new path, call write once for that path with contentRef ${contentReference.contentRef}.`,
								},
							],
							details: {
								phase: "written" as const,
								contentRef: contentReference.contentRef,
								byteCount,
							},
						};
					},
					{ callId: toolCallId },
				);
			} catch (error) {
				if (error instanceof FileMutationPreflightError) {
					harnessLog.warn("tools", "a write was refused before it changed the file", { reason: error.reason });
				}
				if (error instanceof FileMutationPreflightError && error.reason === "write_collision") {
					throw await writeCollisionWithRetainedPayload(error, input, intentController, signal);
				}
				throw error;
			}
		},
		renderCall(args, theme, context) {
			const renderArgs = args as
				| { path?: string; file_path?: string; content?: string; contentRef?: string; payloadRef?: string }
				| undefined;
			const rawPath = str(renderArgs?.file_path ?? renderArgs?.path);
			const fileContent = str(renderArgs?.content);
			const component =
				(context.lastComponent as WriteCallRenderComponent | undefined) ?? new WriteCallRenderComponent();
			if (fileContent !== null) {
				component.cache = getWriteHighlightCache(
					component.cache,
					args,
					rawPath,
					fileContent,
					context.argsComplete,
					context.expanded,
				);
			} else {
				component.cache = undefined;
			}
			component.setText(
				formatWriteCall(
					renderArgs,
					{ expanded: context.expanded, isPartial: context.isPartial },
					theme,
					component.cache,
					context.cwd,
				),
			);
			return component;
		},
		renderResult(result, _options, theme, context) {
			const output = formatWriteResult({ ...result, isError: context.isError }, theme);
			if (!output) {
				const component = (context.lastComponent as Container | undefined) ?? new Container();
				component.clear();
				return component;
			}
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			text.setText(output);
			return text;
		},
	};
}

export function createWriteTool(cwd: string, options?: WriteToolOptions): AgentTool<typeof writeSchema> {
	return wrapToolDefinition(createWriteToolDefinition(cwd, options));
}
