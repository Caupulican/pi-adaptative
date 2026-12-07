import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import type { Api, ImageContent, Model, TextContent } from "@caupulican/pi-ai";
import { StreamingLineDecoder, type StreamingLineRecord } from "@caupulican/pi-ai/streaming-lines";
import { Text } from "@caupulican/pi-tui";
import { constants } from "fs";
import {
	access as fsAccess,
	lstat as fsLstat,
	open as fsOpen,
	readdir as fsReaddir,
	readFile as fsReadFile,
	stat as fsStat,
} from "fs/promises";
import type { TSchema } from "typebox";
import { getAgentDir, getReadmePath } from "../../config.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { AgentTool, AgentToolResult } from "../../kernel/types.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } from "../../kernel/utils/truncate.ts";
import { keyHint, keyText } from "../../presentation/keybinding-hints.ts";
import { getLanguageFromPath, highlightCode, type Theme } from "../../presentation/theme-model.ts";
import { formatDimensionNote, resizeImage } from "../../utils/image-resize.ts";
import { detectSupportedImageMimeTypeFromFile } from "../../utils/mime.ts";
import type { PathInputOptions } from "../../utils/paths.ts";
import { formatPathRelativeToCwdOrAbsolute } from "../../utils/paths.ts";
import { getProcessWorkRun } from "../../utils/work-directory.ts";
import type { ToolDefinition, ToolRenderResultOptions } from "../extensions/types.ts";
import { readBoundedLocalText } from "./bounded-local-text.ts";
import { buildCodeOutline, renderCodeOutline } from "./code-outline.ts";
import {
	describeFileEncodingSource,
	type FileEncodingRule,
	PYTHON_DETECTION_SOURCE,
	type ResolvedFileEncoding,
	recallDetectedFileEncoding,
	rememberDetectedFileEncoding,
	resolveFileEncoding,
} from "./file-encoding-metadata.ts";
import {
	FILE_CURRENT_TEXT_RECOVERY_TARGET_KIND,
	FILE_EXISTS_RECOVERY_TARGET_KIND,
	type FileFailureRecoveryAuthority,
	fileRecoveryTarget,
	selectFileFailureRecoveryAuthority,
} from "./file-failure-recovery.ts";
import { decodeReadText, decodeTextChunks } from "./file-text-decoder.ts";
import { LocalReadSession } from "./local-read-io.ts";
import { formatMissingPathLocateEvidence, resolveReadPathAsync, resolveToCwd } from "./path-utils.ts";
import { type ReadLine, readLineWindow } from "./read-line-window.ts";
import { boundReadResult, type ReadOperationFactory } from "./read-operation-context.ts";
import { getTextOutput, renderToolPath, replaceTabs, str } from "./render-utils.ts";
import { buildPastEndOfFileResult, type ReadToolDetails, readSchema } from "./schemas/read.ts";
import { isPiSessionJsonlPath, projectPiSessionJsonlLine } from "./session-transcript-read.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

/** One directory member as the read tool lists it. */
export interface ReadDirectoryEntry {
	name: string;
	kind: "dir" | "file" | "link" | "other";
	/** Bytes for regular files; omitted for directories, links, and unreadable entries. */
	size?: number;
}

/** Directory listings are orientation, not bulk transfer: keep them bounded like every read. */
const DIRECTORY_LISTING_MAX_ENTRIES = 500;

async function listLocalDirectory(absolutePath: string): Promise<ReadDirectoryEntry[] | undefined> {
	if (!(await fsStat(absolutePath)).isDirectory()) return undefined;
	const members = await fsReaddir(absolutePath, { withFileTypes: true });
	const entries: ReadDirectoryEntry[] = [];
	for (const member of members) {
		if (member.isDirectory()) {
			entries.push({ name: member.name, kind: "dir" });
		} else if (member.isSymbolicLink()) {
			entries.push({ name: member.name, kind: "link" });
		} else if (member.isFile()) {
			let size: number | undefined;
			try {
				size = (await fsLstat(join(absolutePath, member.name))).size;
			} catch {
				size = undefined;
			}
			entries.push({ name: member.name, kind: "file", ...(size !== undefined ? { size } : {}) });
		} else {
			entries.push({ name: member.name, kind: "other" });
		}
	}
	return entries;
}

/**
 * Directories first, then files, both by name, so a model orienting itself sees structure before
 * leaves. The cap keeps a huge directory from displacing the conversation the way a huge file would.
 */
function renderDirectoryListing(
	displayPath: string,
	entries: readonly ReadDirectoryEntry[],
): { text: string; details: NonNullable<ReadToolDetails["directory"]> } {
	const rank = (entry: ReadDirectoryEntry): number => (entry.kind === "dir" ? 0 : 1);
	const sorted = [...entries].sort((left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name));
	const shown = sorted.slice(0, DIRECTORY_LISTING_MAX_ENTRIES);
	const lines = shown.map((entry) => {
		if (entry.kind === "dir") return `${entry.name}/`;
		if (entry.kind === "link") return `${entry.name} -> (symlink)`;
		if (entry.kind === "file")
			return entry.size === undefined ? entry.name : `${entry.name}  ${formatSize(entry.size)}`;
		return `${entry.name}  (special)`;
	});
	const header = `Directory ${displayPath} (${entries.length} ${entries.length === 1 ? "entry" : "entries"})`;
	const footer =
		shown.length < entries.length
			? `\n[${entries.length - shown.length} more entries not shown. Read a subdirectory or search with grep/find for the rest.]`
			: "";
	return {
		text: entries.length === 0 ? `${header}\n(empty)` : `${header}\n${lines.join("\n")}${footer}`,
		details: { entries: entries.length, shown: shown.length },
	};
}

interface CompactReadClassification {
	kind: "docs" | "resource" | "skill";
	label: string;
}

const COMPACT_RESOURCE_FILE_NAMES = new Set([
	"AGENTS.md",
	"AGENTS.MD",
	"CLAUDE.md",
	"CLAUDE.MD",
	"GEMINI.md",
	"GEMINI.MD",
]);

/**
 * Pluggable operations for the read tool.
 * Override these to delegate file reading to remote systems (for example SSH).
 */
export interface ReadOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Check if file is readable (throw if not) */
	access: (absolutePath: string) => Promise<void>;
	/** Detect image MIME type, return null or undefined for non-images */
	detectImageMimeType?: (absolutePath: string) => Promise<string | null | undefined>;
	/** File size in bytes, used to decide between whole-file and sliced reads. */
	stat?: (absolutePath: string) => Promise<{ size: number }>;
	/**
	 * Members of a directory, or undefined when the path is not a directory. A read tool that is a
	 * worker's only filesystem surface must be able to enumerate a tree; without this a read-only
	 * worker can only guess file names.
	 */
	listDirectory?: (absolutePath: string) => Promise<ReadDirectoryEntry[] | undefined>;
	/**
	 * Stream a slice of lines out of the file with bounded memory. Any region of an
	 * arbitrarily large file stays reachable in batches via offset continuation.
	 * Text-producing adapters must honor encoding/BOM and signal, never decode lossily.
	 */
	readLineSlice?: (absolutePath: string, options: LineSliceOptions) => Promise<LineSlice>;
	/** Count decoded lines using the same encoding and cancellation contract as readLineSlice. */
	countLines?: (
		absolutePath: string,
		options?: { encoding?: string; onEncodingDetected?: (encoding: string) => void; signal?: AbortSignal },
	) => Promise<number>;
}

export interface LineSliceOptions {
	/** Zero-based UTF-16 window position. */
	startColumn?: number;
	/** Maximum retained units per source line. The native adapter caps this at 16 MiB units. */
	maxLineChars?: number;
	/** Source encoding, shared by whole-file, outline, count, and sliced reads. */
	encoding?: string;
	/** Called with the charset the managed codec resolved when nothing declared one. */
	onEncodingDetected?: (encoding: string) => void;
	signal?: AbortSignal;
	/** 0-based line to start collecting at. */
	startLine: number;
	/** Maximum number of lines to collect. */
	maxLines: number;
	/** Maximum total characters to collect across lines. */
	maxChars: number;
}

export interface LineSlice {
	lines: ReadLine[];
	/** True when the end of the file was reached while collecting. */
	reachedEnd: boolean;
}

const SLICE_SCAN_CHUNK_BYTES = 1024 * 1024;

async function scanLines(
	absolutePath: string,
	onLine: (line: StreamingLineRecord, index: number) => boolean,
	options?: {
		encoding?: string;
		onEncodingDetected?: (encoding: string) => void;
		signal?: AbortSignal;
		maxLineChars?: number;
		startColumn?: number;
	},
): Promise<void> {
	const handle = await fsOpen(absolutePath, "r");
	try {
		const lineDecoder = new StreamingLineDecoder(
			Math.min(options?.maxLineChars ?? DEFAULT_MAX_BYTES + 1, 16 * 1024 * 1024),
			{
				lineEndings: "lf",
				overflow: "window",
				startColumn: options?.startColumn,
			},
		);
		/**
		 * Chunks of the file. The scan reads from the handle's own position; the encoding-detection
		 * pass reads the same file again `fromStart`, by explicit offset, so it neither moves that
		 * position nor writes into the chunk the scan is still holding (each call owns its buffer).
		 */
		async function* readChunks(fromStart: boolean) {
			const buffer = Buffer.allocUnsafe(SLICE_SCAN_CHUNK_BYTES);
			let position = 0;
			while (!options?.signal?.aborted) {
				const { bytesRead } = await handle.read(buffer, 0, buffer.length, fromStart ? position : null);
				if (bytesRead === 0) return;
				position += bytesRead;
				yield buffer.subarray(0, bytesRead);
			}
			throw new Error("Operation aborted");
		}
		let index = 0;
		let emittedAnyLine = false;
		for await (const text of decodeTextChunks(
			readChunks(false),
			absolutePath,
			options?.encoding,
			options?.signal,
			options?.onEncodingDetected,
			() => readChunks(true),
		)) {
			const lines = lineDecoder.pushRecords(text);
			for (const line of lines) {
				emittedAnyLine = true;
				if (!onLine(line, index++)) return;
			}
		}
		const finalLine = lineDecoder.finishRecord();
		if (finalLine !== undefined || !emittedAnyLine) {
			onLine(finalLine ?? { text: "", startColumn: 0, totalChars: 0 }, index);
		}
	} finally {
		await handle.close();
	}
}

async function readLocalLineSlice(absolutePath: string, options: LineSliceOptions): Promise<LineSlice> {
	const lines: ReadLine[] = [];
	let collectedChars = 0;
	let sawMore = false;
	await scanLines(
		absolutePath,
		(line, index) => {
			if (index < options.startLine) return true;
			if (lines.length >= options.maxLines || collectedChars > options.maxChars) {
				sawMore = true;
				return false;
			}
			const { text, startColumn, totalChars } = line;
			lines.push({
				text,
				originalIndex: index + 1,
				...(startColumn > 0 || text.length < totalChars ? { window: { startColumn, totalChars } } : {}),
			});
			collectedChars += text.length;
			return true;
		},
		{ ...options, maxLineChars: options?.maxLineChars ?? Math.min(options.maxChars, DEFAULT_MAX_BYTES + 1) },
	);
	return { lines, reachedEnd: !sawMore };
}

async function countLocalLines(
	absolutePath: string,
	options?: { encoding?: string; onEncodingDetected?: (encoding: string) => void; signal?: AbortSignal },
): Promise<number> {
	let count = 0;
	await scanLines(
		absolutePath,
		() => {
			count++;
			return true;
		},
		{ ...options, maxLineChars: 0 },
	);
	return count;
}

const defaultReadOperations: ReadOperations = {
	readFile: (path) => fsReadFile(path),
	access: (path) => fsAccess(path, constants.R_OK),
	detectImageMimeType: detectSupportedImageMimeTypeFromFile,
	stat: async (path) => ({ size: (await fsStat(path)).size }),
	listDirectory: listLocalDirectory,
	readLineSlice: readLocalLineSlice,
	countLines: countLocalLines,
};

// Loading a whole file before truncation lets a single giant file spike the heap
// to its full size. Beyond these budgets, text reads stream line slices (every
// region stays reachable in batches — lossless). The image budget is deliberately
// far above any real screenshot/photo so quality-degrading workarounds are never
// needed in practice; it only guards against pathological files.
const DEFAULT_MAX_TEXT_READ_BYTES = 16 * 1024 * 1024;
/** An outline of an oversized file reads this much of its head. */
const OUTLINE_MAX_SOURCE_LINES = 50_000;
const OUTLINE_MAX_SOURCE_CHARS = 8 * 1024 * 1024;
const DEFAULT_MAX_IMAGE_READ_BYTES = 128 * 1024 * 1024;

export interface ReadToolOptions {
	readOperation?: ReadOperationFactory;
	/** Whether to auto-resize images to 2000x2000 max. Default: true */
	autoResizeImages?: boolean;
	/** Custom operations for file reading. Default: local filesystem */
	operations?: ReadOperations;
	/** Custom backend path dialect and home; omitted means native path semantics. */
	pathOptions?: Pick<PathInputOptions, "flavor" | "homeDir">;
	/** Shared backend identity for exact cross-tool recovery with custom operations. */
	failureRecoveryAuthority?: FileFailureRecoveryAuthority;
	/** Whole-file load budget for text reads; larger files stream line slices instead. Default 16 MiB. */
	maxTextReadBytes?: number;
	/** Pathology guard for image reads; larger images return downscale guidance. Default 128 MiB. */
	maxImageReadBytes?: number;
	/** User-declared source charsets by glob, consulted before the project's `.editorconfig`. */
	fileEncodings?: readonly FileEncodingRule[];
}

type ReadRenderArgs = { path?: string; file_path?: string; offset?: number; limit?: number };

function formatReadLineRange(args: ReadRenderArgs | undefined, theme: Theme): string {
	if (args?.offset === undefined && args?.limit === undefined) return "";
	const startLine = args.offset ?? 1;
	const endLine = args.limit !== undefined ? startLine + args.limit - 1 : "";
	return theme.fg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}`);
}

function formatReadCall(args: ReadRenderArgs | undefined, theme: Theme, cwd: string): string {
	const pathDisplay = renderToolPath(str(args?.file_path ?? args?.path), theme, cwd);
	return `${theme.fg("toolTitle", theme.bold("read"))} ${pathDisplay}${formatReadLineRange(args, theme)}`;
}

export function trimTrailingEmptyLines(lines: string[]): string[] {
	let end = lines.length;
	while (end > 0 && lines[end - 1] === "") {
		end--;
	}
	return lines.slice(0, end);
}

function splitContentLines(text: string): string[] {
	const lines = text.split("\n");
	if (text.endsWith("\n")) lines.pop();
	return lines;
}

function getNonVisionImageNote(model: Model<Api> | undefined): string | undefined {
	if (!model || model.input.includes("image")) {
		return undefined;
	}
	return "[Current model does not support images. The image will be omitted from this request.]";
}

function toPosixPath(filePath: string): string {
	return filePath.split(sep).join("/");
}

function getPiDocsClassification(absolutePath: string): CompactReadClassification | undefined {
	const packageRoot = dirname(getReadmePath());
	const relativePath = relative(resolvePath(packageRoot), resolvePath(absolutePath));
	if (
		relativePath === "" ||
		relativePath === ".." ||
		relativePath.startsWith(`..${sep}`) ||
		isAbsolute(relativePath)
	) {
		return undefined;
	}

	const label = toPosixPath(relativePath);
	if (label === "README.md" || label.startsWith("docs/") || label.startsWith("examples/")) {
		return { kind: "docs", label };
	}
	return undefined;
}

function getCompactReadClassification(
	args: ReadRenderArgs | undefined,
	cwd: string,
): CompactReadClassification | undefined {
	const rawPath = str(args?.file_path ?? args?.path);
	if (!rawPath) return undefined;

	const absolutePath = resolveToCwd(rawPath, cwd);
	const fileName = basename(absolutePath);
	if (fileName === "SKILL.md") {
		return { kind: "skill", label: basename(dirname(absolutePath)) || fileName };
	}

	const docsClassification = getPiDocsClassification(absolutePath);
	if (docsClassification) return docsClassification;

	if (COMPACT_RESOURCE_FILE_NAMES.has(fileName)) {
		return { kind: "resource", label: formatPathRelativeToCwdOrAbsolute(absolutePath, cwd) };
	}

	return undefined;
}

function formatCompactReadCall(
	classification: CompactReadClassification,
	args: ReadRenderArgs | undefined,
	theme: Theme,
): string {
	const expandHint = theme.fg("dim", ` (${keyText("app.tools.expand")} to expand)`);
	if (classification.kind === "skill") {
		return (
			theme.fg("customMessageLabel", `\x1b[1m[skill]\x1b[22m `) +
			theme.fg("customMessageText", classification.label) +
			formatReadLineRange(args, theme) +
			expandHint
		);
	}

	return (
		theme.fg("toolTitle", theme.bold(`read ${classification.kind}`)) +
		" " +
		theme.fg("accent", classification.label) +
		formatReadLineRange(args, theme) +
		expandHint
	);
}

function formatReadResult(
	args: ReadRenderArgs | undefined,
	result: { content: (TextContent | ImageContent)[]; details?: ReadToolDetails },
	options: ToolRenderResultOptions,
	theme: Theme,
	showImages: boolean,
	_cwd: string,
	isError: boolean,
): string {
	if (!options.expanded && !isError) {
		return "";
	}

	const rawPath = str(args?.file_path ?? args?.path);
	const output = getTextOutput(result, showImages);
	const lang = !isError && rawPath ? getLanguageFromPath(rawPath) : undefined;
	const renderedLines = lang ? highlightCode(replaceTabs(output), lang) : output.split("\n");
	const lines = trimTrailingEmptyLines(renderedLines);
	const maxLines = options.expanded ? lines.length : 10;
	const displayLines = lines.slice(0, maxLines);
	const remaining = lines.length - maxLines;
	let text = `\n${displayLines.map((line) => (lang ? replaceTabs(line) : theme.fg("toolOutput", replaceTabs(line)))).join("\n")}`;
	if (remaining > 0) {
		text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")})`;
	}

	const truncation = result.details?.truncation;
	if (truncation?.truncated) {
		if (truncation.firstLineExceedsLimit) {
			text += `\n${theme.fg("warning", `[First line exceeds ${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit]`)}`;
		} else if (truncation.truncatedBy === "lines") {
			text += `\n${theme.fg("warning", `[Truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${truncation.maxLines ?? DEFAULT_MAX_LINES} line limit)]`)}`;
		} else {
			text += `\n${theme.fg("warning", `[Truncated: ${truncation.outputLines} lines shown (${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit)]`)}`;
		}
	}
	return text;
}

/**
 * Wraps a basic tool's definition so each call writes one `trace` line: outcome, duration and output size. With trace
 * off the call reaches the tool unchanged, after one comparison.
 */
export function traceToolCalls<TParameters extends TSchema, TDetails, TState>(
	definition: ToolDefinition<TParameters, TDetails, TState>,
): ToolDefinition<TParameters, TDetails, TState> {
	const execute = definition.execute;
	definition.execute = async (toolCallId, params, signal, onUpdate, ctx) => {
		if (!harnessLog.enabled("trace", "tools"))
			return execute.call(definition, toolCallId, params, signal, onUpdate, ctx);
		const startedAt = Date.now();
		let result: AgentToolResult<TDetails> | undefined;
		let outcome = "ok";
		try {
			result = await execute.call(definition, toolCallId, params, signal, onUpdate, ctx);
			return result;
		} catch (error) {
			outcome = signal?.aborted ? "aborted" : "error";
			throw error;
		} finally {
			harnessLog.trace("tools", "a tool call finished", () => ({
				tool: definition.name,
				toolCallId,
				outcome,
				ms: Date.now() - startedAt,
				bytes:
					result?.content.reduce(
						(sum, part) => sum + (part.type === "text" ? Buffer.byteLength(part.text, "utf8") : part.data.length),
						0,
					) ?? 0,
			}));
		}
	};
	return definition;
}

export function createReadToolDefinition(
	cwd: string,
	options?: ReadToolOptions,
): ToolDefinition<typeof readSchema, ReadToolDetails | undefined> {
	return traceToolCalls(buildReadToolDefinition(cwd, options));
}

function buildReadToolDefinition(
	cwd: string,
	options?: ReadToolOptions,
): ToolDefinition<typeof readSchema, ReadToolDetails | undefined> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	const ops = options?.operations ?? defaultReadOperations;
	const localFileSystem = options?.operations === undefined;
	const pathOptions = Object.freeze({ ...options?.pathOptions, normalizeUnicodeSpaces: false, stripAtPrefix: false });
	if (
		!options?.operations &&
		options?.pathOptions?.flavor &&
		options.pathOptions.flavor !== (process.platform === "win32" ? "win32" : "posix")
	) {
		throw new Error("Non-native read path semantics require custom operations");
	}
	const failureRecoveryAuthority = selectFileFailureRecoveryAuthority(
		options?.operations !== undefined,
		options?.failureRecoveryAuthority,
	);
	const maxTextReadBytes = options?.maxTextReadBytes ?? DEFAULT_MAX_TEXT_READ_BYTES;
	const maxImageReadBytes = options?.maxImageReadBytes ?? DEFAULT_MAX_IMAGE_READ_BYTES;
	const configuredSessionDirectory = join(getAgentDir(), "sessions");
	return {
		name: "read",
		label: "read",
		readOnly: true,
		description: `Read a text file or an image (jpg, png, gif, webp; sent as an attachment). Text output is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB; the notice gives the offset to continue. For a file over ~300 lines start with mode="outline", then read only the ranges you need. Use instead of cat or sed.`,
		promptSnippet: "Read a file or image",
		neverDefer: true,
		parameters: readSchema,
		failureRecovery: {
			getFailureEvidence: (params, failure) =>
				localFileSystem && !options?.readOperation && failure.failureCode === "file_not_found"
					? formatMissingPathLocateEvidence(params.path, cwd, pathOptions)
					: undefined,
			getFailureTargets: (params, failure) =>
				failure.failureCode === "file_not_found" && failureRecoveryAuthority
					? [
							fileRecoveryTarget(
								failureRecoveryAuthority,
								FILE_EXISTS_RECOVERY_TARGET_KIND,
								params.path,
								cwd,
								pathOptions,
							),
						]
					: [],
			actions: failureRecoveryAuthority
				? [
						{
							kind: "correct",
							authority: failureRecoveryAuthority.contractAuthority,
							targetKind: FILE_CURRENT_TEXT_RECOVERY_TARGET_KIND,
							instruction:
								"Use read on the failed edit path to obtain current text, then submit a changed edit with exact current text.",
						},
					]
				: [],
		},
		async execute(
			_toolCallId,
			{
				path,
				encoding,
				offset,
				column,
				limit,
				mode,
				lineNumbers,
				tail,
				filter,
			}: {
				path: string;
				encoding?: string;
				offset?: number;
				column?: number;
				limit?: number;
				mode?: "outline";
				lineNumbers?: boolean;
				tail?: number;
				filter?: "none" | "minimal" | "aggressive";
			},
			signal?: AbortSignal,
			_onUpdate?,
			ctx?,
		) {
			let readOperations = ops;
			let boundedIo: LocalReadSession | undefined;
			let boundedEncoding: ResolvedFileEncoding | undefined;
			let boundedDetected: string | undefined;
			let boundedPath: string | undefined;
			if (options?.readOperation) {
				if (options.operations) throw new Error("Bounded local reads cannot use a foreign filesystem adapter");
				const operation = options.readOperation("read", _toolCallId, signal);
				const io = new LocalReadSession(operation);
				const absolute = resolveToCwd(path, cwd, pathOptions);
				boundedIo = io;
				boundedPath = absolute;
				const stats = await io.stat(absolute);
				if (!stats) throw new Error(`Path not found: ${path}`);
				if (stats.isDirectory()) {
					if (column !== undefined || offset !== undefined || tail !== undefined || mode !== undefined)
						throw new Error("Directory reads do not accept text windows");
					const listing = renderDirectoryListing(path, await io.list(absolute));
					const bounded = boundReadResult(
						listing.text + (io.partial ? "\n[Partial directory enumeration: work limit reached]" : ""),
					);
					const text = bounded.text;
					io.publish(
						absolute,
						JSON.stringify({ path }),
						text,
						bounded.truncated || listing.details.shown < listing.details.entries ? "partial" : "complete",
					);
					return { content: [{ type: "text" as const, text }], details: { directory: listing.details } };
				}
				const source = await readBoundedLocalText(io, absolute, cwd, {
					encoding,
					fileEncodings: options.fileEncodings,
				});
				boundedEncoding = source.declared;
				boundedDetected = source.detected;
				const captured = Buffer.from(source.text, "utf8");
				readOperations = {
					access: async (candidate) => {
						operation.assertCurrent();
						if (candidate !== absolute) throw new Error("Captured read path changed");
					},
					readFile: async () => captured,
					stat: async () => ({ size: captured.length }),
				};
				signal = operation.signal;
			}
			const localAccess = localFileSystem && boundedIo === undefined;
			if (
				column !== undefined &&
				(!Number.isSafeInteger(column) ||
					column < 1 ||
					mode !== undefined ||
					tail !== undefined ||
					(limit !== undefined && limit !== 1))
			) {
				throw new Error(
					"column requires a positive integer and a single-line read using offset. To read one line at a column, omit outline/tail and use limit=1; to read whole lines, leave column out.",
				);
			}
			const result = await new Promise<{
				content: (TextContent | ImageContent)[];
				details: ReadToolDetails | undefined;
			}>((resolve, reject) => {
				if (signal?.aborted) {
					reject(new Error("Operation aborted"));
					return;
				}
				let aborted = false;
				const onAbort = () => {
					aborted = true;
					reject(new Error("Operation aborted"));
				};
				signal?.addEventListener("abort", onAbort, { once: true });

				(async () => {
					try {
						const absolutePath = await resolveReadPathAsync(
							path,
							cwd,
							(candidate) => readOperations.access(candidate),
							pathOptions,
							signal,
						);
						if (aborted) return;
						const projectSessionTranscript = isPiSessionJsonlPath(absolutePath, configuredSessionDirectory);
						if (column !== undefined && projectSessionTranscript)
							throw new Error(
								"Session transcripts expose projected labels, not raw character windows. Use read with offset and limit, without column.",
							);
						let content: (TextContent | ImageContent)[];
						let details: ReadToolDetails | undefined;
						const directoryEntries = readOperations.listDirectory
							? await readOperations.listDirectory(absolutePath)
							: undefined;
						if (aborted) return;
						if (directoryEntries) {
							// A directory has no bytes to page; the useful read is its bounded listing.
							if (column !== undefined || offset !== undefined || tail !== undefined || mode !== undefined) {
								throw new Error(`${path} is a directory: read it without offset, tail, column, or mode.`);
							}
							const listing = renderDirectoryListing(path, directoryEntries);
							signal?.removeEventListener("abort", onAbort);
							resolve({
								content: [{ type: "text", text: listing.text }],
								details: { directory: listing.details },
							});
							return;
						}
						const mimeType = readOperations.detectImageMimeType
							? await readOperations.detectImageMimeType(absolutePath)
							: undefined;
						const nonVisionImageNote = getNonVisionImageNote(ctx?.model);
						const fileSize = readOperations.stat ? (await readOperations.stat(absolutePath)).size : undefined;
						if (aborted) return;
						// The single resolution point: the call's own argument, then the user's
						// fileEncodings rules, then the project's .editorconfig. A file none of them
						// names is resolved from its own bytes by the managed codec while decoding, so
						// legacy sources read on the first try instead of asking the model for a charset.
						// A foreign backend's metadata does not live on this filesystem, so only local
						// reads consult declarations or remember what detection found.
						const declaredEncoding: ResolvedFileEncoding | undefined =
							boundedEncoding ??
							(encoding === undefined && !mimeType && localAccess
								? await resolveFileEncoding(absolutePath, cwd, {
										fileEncodings: options?.fileEncodings,
										signal,
									})
								: undefined);
						if (aborted) return;
						// The modification time keys what detection found, so the edit that follows this
						// read resolves the same file to the same charset without detecting it again.
						const sourceMtimeMs =
							encoding === undefined && !declaredEncoding && !mimeType && localAccess
								? await fsStat(absolutePath).then(
										(stats) => stats.mtimeMs,
										() => undefined,
									)
								: undefined;
						if (aborted) return;
						const cachedDetection =
							sourceMtimeMs === undefined ? undefined : recallDetectedFileEncoding(absolutePath, sourceMtimeMs);
						const sourceEncoding = boundedIo
							? undefined
							: (encoding ?? declaredEncoding?.encoding ?? cachedDetection);
						let detectedEncoding: string | undefined = boundedDetected;
						const onEncodingDetected = (name: string): void => {
							detectedEncoding ??= name;
							if (sourceMtimeMs !== undefined) rememberDetectedFileEncoding(absolutePath, sourceMtimeMs, name);
						};
						/** Name the evidence in the result: a silent charset switch is a guess to the reader. */
						const withDeclaredEncoding = (
							parts: (TextContent | ImageContent)[],
							current: ReadToolDetails | undefined,
						): { content: (TextContent | ImageContent)[]; details: ReadToolDetails | undefined } => {
							const resolved = declaredEncoding
								? {
										name: declaredEncoding.encoding,
										source:
											declaredEncoding.source === "editorconfig"
												? (declaredEncoding.declaredIn ?? "")
												: declaredEncoding.source === "argument"
													? "encoding argument"
													: "settings fileEncodings",
										label: describeFileEncodingSource(declaredEncoding, cwd),
									}
								: (detectedEncoding ?? cachedDetection) !== undefined
									? {
											name: (detectedEncoding ?? cachedDetection) as string,
											source: PYTHON_DETECTION_SOURCE,
											label: PYTHON_DETECTION_SOURCE,
										}
									: undefined;
							if (!resolved) return { content: parts, details: current };
							const note = `[decoded as ${resolved.name} per ${resolved.label}]`;
							const last = parts[parts.length - 1];
							return {
								content:
									last?.type === "text"
										? [...parts.slice(0, -1), { ...last, text: `${last.text}\n${note}` }]
										: [...parts, { type: "text", text: note }],
								details: {
									...current,
									encoding: { name: resolved.name, source: resolved.source },
								},
							};
						};
						if (mimeType) {
							if (fileSize !== undefined && fileSize > maxImageReadBytes) {
								signal?.removeEventListener("abort", onAbort);
								resolve({
									content: [
										{
											type: "text",
											text: `Image file is ${formatSize(fileSize)} (${formatSize(maxImageReadBytes)} inline decode limit). Downscale it first, e.g. with bash (ImageMagick: magick "${path}" -resize 2000x2000 "${join(getProcessWorkRun(getAgentDir(), "images", "previews").path, "preview.png")}") and read the result.`,
										},
									],
									details: undefined,
								});
								return;
							}
							// Read image as binary.
							const buffer = await readOperations.readFile(absolutePath);
							if (autoResizeImages) {
								// Resize image if needed before sending it back to the model.
								const resized = await resizeImage(buffer, mimeType);
								if (!resized) {
									let textNote = `Read image file [${mimeType}]\n[Image omitted: could not be resized below the inline image size limit.]`;
									if (nonVisionImageNote) textNote += `\n${nonVisionImageNote}`;
									content = [{ type: "text", text: textNote }];
								} else {
									const dimensionNote = formatDimensionNote(resized);
									let textNote = `Read image file [${resized.mimeType}]`;
									if (dimensionNote) textNote += `\n${dimensionNote}`;
									if (nonVisionImageNote) textNote += `\n${nonVisionImageNote}`;
									content = [
										{ type: "text", text: textNote },
										{ type: "image", data: resized.data, mimeType: resized.mimeType },
									];
								}
							} else {
								let textNote = `Read image file [${mimeType}]`;
								if (nonVisionImageNote) textNote += `\n${nonVisionImageNote}`;
								content = [
									{ type: "text", text: textNote },
									{ type: "image", data: buffer.toString("base64"), mimeType },
								];
							}
						} else if (mode === "outline" && !projectSessionTranscript) {
							// Orientation instead of paging: the declarations with their line numbers, so the
							// next read is the range the model needs. Verbatim reads are untouched.
							const outlineSlice =
								fileSize !== undefined &&
								fileSize > maxTextReadBytes &&
								readOperations.readLineSlice !== undefined
									? await readOperations.readLineSlice(absolutePath, {
											startLine: 0,
											maxLines: OUTLINE_MAX_SOURCE_LINES,
											maxChars: OUTLINE_MAX_SOURCE_CHARS,
											encoding: sourceEncoding,
											onEncodingDetected,
											signal,
										})
									: undefined;
							const outlineText = outlineSlice
								? outlineSlice.lines.map((item) => (item.window ? "" : item.text)).join("\n")
								: await decodeReadText(
										await readOperations.readFile(absolutePath),
										absolutePath,
										sourceEncoding,
										signal,
										onEncodingDetected,
									);
							const outline = buildCodeOutline(path, outlineText);
							content = [{ type: "text", text: renderCodeOutline(path, outline) }];
							const omittedLine = outlineSlice?.lines.find((item) => item.window);
							if (omittedLine)
								content.push({
									type: "text",
									text: `[Oversized source lines omitted from outline. Use read offset=${omittedLine.originalIndex} column=1 to inspect the first omitted line.]`,
								});
							details = {
								outline: {
									language: outline.language,
									entries: outline.entries.length,
									totalLines: outline.totalLines,
									headFallback: outline.headFallback,
								},
							};
						} else {
							// Read text content. Oversized files are streamed as line slices so
							// any region stays reachable in batches without loading the whole file.
							const useSlicedRead =
								readOperations.readLineSlice !== undefined &&
								(column !== undefined || (fileSize !== undefined && fileSize > maxTextReadBytes));
							let startLine = 0;
							let userLimitedLines = column !== undefined ? 1 : limit;
							let totalFileLines: number | undefined;
							let moreContentRemains = false;
							let textContentForJsonCheck: string | undefined;
							let slicedLines: ReadLine[];
							const finishPastEof = (eofOffset: number, lines?: number) => {
								const eof = buildPastEndOfFileResult(eofOffset, lines);
								signal?.removeEventListener("abort", onAbort);
								if (!aborted) resolve(withDeclaredEncoding(eof.content, eof.details));
							};
							if (useSlicedRead && readOperations.readLineSlice) {
								if (offset !== undefined) {
									startLine = Math.max(0, offset - 1);
								} else if (tail !== undefined) {
									const counted = readOperations.countLines
										? await readOperations.countLines(absolutePath, {
												encoding: sourceEncoding,
												onEncodingDetected,
												signal,
											})
										: undefined;
									if (counted !== undefined) {
										totalFileLines = counted;
										startLine = Math.max(0, counted - tail);
									}
									if (limit === undefined) {
										userLimitedLines = tail;
									}
								}
								const slice = await readOperations.readLineSlice(absolutePath, {
									startColumn: column !== undefined ? column - 1 : undefined,
									maxLineChars: projectSessionTranscript ? DEFAULT_MAX_TEXT_READ_BYTES : undefined,
									startLine,
									maxLines: userLimitedLines ?? DEFAULT_MAX_LINES,
									maxChars: DEFAULT_MAX_BYTES * 4,
									encoding: sourceEncoding,
									onEncodingDetected,
									signal,
								});
								if (slice.lines.length === 0 && startLine > 0) return finishPastEof(startLine + 1);
								slicedLines = slice.lines;
								moreContentRemains = !slice.reachedEnd;
							} else {
								const buffer = await readOperations.readFile(absolutePath);
								const textContent = await decodeReadText(
									buffer,
									absolutePath,
									sourceEncoding,
									signal,
									onEncodingDetected,
								);
								textContentForJsonCheck = textContent;
								const allLines = splitContentLines(textContent);
								totalFileLines = allLines.length;
								// Apply offset/tail if specified. Convert from 1-indexed input to 0-indexed array access.
								if (offset !== undefined) {
									startLine = Math.max(0, offset - 1);
								} else if (tail !== undefined) {
									startLine = Math.max(0, totalFileLines - tail);
									if (limit === undefined) {
										userLimitedLines = tail;
									}
								}
								// Check if offset is out of bounds.
								if (startLine >= allLines.length && allLines.length > 0)
									return finishPastEof(startLine + 1, allLines.length);
								slicedLines =
									userLimitedLines !== undefined
										? allLines
												.map((line, idx) => ({ text: line, originalIndex: idx + 1 }))
												.slice(startLine, startLine + userLimitedLines)
										: allLines.map((line, idx) => ({ text: line, originalIndex: idx + 1 })).slice(startLine);
								moreContentRemains =
									userLimitedLines !== undefined && startLine + userLimitedLines < allLines.length;
							}
							const startLineDisplay = startLine + 1;
							if (projectSessionTranscript) {
								slicedLines = slicedLines.map((item) => ({
									text: item.window
										? "[Oversized session record omitted from bounded projection; raw payload withheld.]"
										: projectPiSessionJsonlLine(item.text),
									originalIndex: item.originalIndex,
								}));
							}
							const firstSelectedLine = slicedLines[0];
							if (
								!projectSessionTranscript &&
								firstSelectedLine &&
								(column !== undefined ||
									firstSelectedLine.window ||
									Buffer.byteLength(firstSelectedLine.text) > DEFAULT_MAX_BYTES - 64)
							) {
								const window = readLineWindow(firstSelectedLine, column);
								signal?.removeEventListener("abort", onAbort);
								if (!aborted)
									resolve(
										withDeclaredEncoding([{ type: "text", text: window.text }], {
											lineWindow: window.lineWindow,
										}),
									);
								return;
							}

							// Safe text filtering
							let canFilter = !projectSessionTranscript;
							if (mimeType) {
								canFilter = false;
							} else {
								const fileNameLower = path.toLowerCase();
								const unsafeExtensions = [".json", ".jsonl", ".yml", ".yaml", ".toml", ".xml", ".csv", ".tsv"];
								if (unsafeExtensions.some((ext) => fileNameLower.endsWith(ext))) {
									canFilter = false;
								} else if (textContentForJsonCheck !== undefined) {
									try {
										JSON.parse(textContentForJsonCheck);
										canFilter = false;
									} catch {}
								}
							}

							if (canFilter && filter && filter !== "none") {
								const filtered: typeof slicedLines = [];
								if (filter === "minimal") {
									let consecutiveBlank = 0;
									for (const item of slicedLines) {
										const trimmed = item.text.trimEnd();
										if (trimmed === "") {
											consecutiveBlank++;
											if (consecutiveBlank <= 1) {
												filtered.push({ text: "", originalIndex: item.originalIndex });
											}
										} else {
											consecutiveBlank = 0;
											filtered.push({ text: trimmed, originalIndex: item.originalIndex });
										}
									}
									while (filtered.length > 0 && filtered[filtered.length - 1].text === "") {
										filtered.pop();
									}
								} else if (filter === "aggressive") {
									for (const item of slicedLines) {
										const trimmed = item.text.trimEnd();
										const trimmedStart = trimmed.trimStart();
										if (trimmedStart === "") {
											continue;
										}
										if (
											trimmedStart.startsWith("//") ||
											trimmedStart.startsWith("#") ||
											(trimmedStart.startsWith("/*") && trimmedStart.endsWith("*/"))
										) {
											continue;
										}
										filtered.push({ text: trimmed, originalIndex: item.originalIndex });
									}
								}

								// If filtering would empty a non-empty list, keep original
								const isOriginalNotEmpty = slicedLines.some((item) => item.text.trim().length > 0);
								const isFilteredEmpty = filtered.every((item) => item.text.trim().length === 0);
								if (isOriginalNotEmpty && isFilteredEmpty) {
									// Fallback to slicedLines
								} else {
									slicedLines = filtered;
								}
							}

							const finalLines = slicedLines.map((item) =>
								lineNumbers ? `${item.originalIndex}: ${item.text}` : item.text,
							);
							const selectedContent = finalLines.join("\n");

							// Apply truncation, respecting both line and byte limits.
							const truncation = truncateHead(selectedContent);
							let outputText: string;
							const totalDisplay =
								totalFileLines !== undefined
									? String(totalFileLines)
									: `a ${fileSize !== undefined ? formatSize(fileSize) : "large"} file`;
							if (truncation.firstLineExceedsLimit) {
								const window = readLineWindow(slicedLines[0]);
								outputText = window.text;
								details = { lineWindow: window.lineWindow };
							} else if (truncation.truncated) {
								harnessLog.warn("tools", "read output was truncated", {
									totalBytes: truncation.totalBytes,
									outputBytes: truncation.outputBytes,
									totalLines: truncation.totalLines,
									outputLines: truncation.outputLines,
									limitedBy: truncation.truncatedBy,
								});
								// Truncation occurred. Build an actionable continuation notice.
								const endLineDisplay = slicedLines[truncation.outputLines - 1]!.originalIndex;
								const nextOffset = endLineDisplay + 1;
								outputText = truncation.content;
								if (truncation.truncatedBy === "lines") {
									outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalDisplay}. Use offset=${nextOffset} to continue.]`;
								} else {
									outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalDisplay} (${formatSize(DEFAULT_MAX_BYTES)} limit). Use offset=${nextOffset} to continue.]`;
								}
								details = { truncation, nextOffset };
							} else if (moreContentRemains) {
								// More content exists beyond this slice; hand the model a continuation pointer.
								const nextOffset = (slicedLines.at(-1)?.originalIndex ?? startLine) + 1;
								if (userLimitedLines === undefined) details = { nextOffset };
								const remaining =
									totalFileLines !== undefined && userLimitedLines !== undefined
										? `${totalFileLines - (startLine + userLimitedLines)} more lines in file`
										: "More content remains";
								outputText = `${truncation.content}\n\n[${remaining}. Use offset=${nextOffset} to continue.]`;
								if (
									!projectSessionTranscript &&
									userLimitedLines !== undefined &&
									truncation.outputLines >= userLimitedLines
								) {
									details = {
										...details,
										completeRangeFooter: { start: truncation.content.length, end: outputText.length },
									};
								}
							} else {
								// No truncation and no remaining content.
								outputText = truncation.content;
							}
							if (
								!projectSessionTranscript &&
								!details?.lineWindow &&
								slicedLines.length &&
								(!filter || filter === "none")
							) {
								details = {
									...details,
									sourceLines: { first: slicedLines[0]!.originalIndex, count: truncation.outputLines },
								};
							}
							if (projectSessionTranscript) {
								outputText = `Pi session transcript (user/assistant/summary/tool labels only; thinking and payloads omitted).\n${outputText}`;
							}
							content = [{ type: "text", text: outputText }];
						}

						if (aborted) return;
						signal?.removeEventListener("abort", onAbort);
						resolve(withDeclaredEncoding(content, details));
					} catch (error: unknown) {
						signal?.removeEventListener("abort", onAbort);
						if (!aborted) reject(error);
					}
				})();
			});
			if (boundedIo && boundedPath) {
				const bounded = boundReadResult(
					result.content
						.filter((item) => item.type === "text")
						.map((item) => item.text)
						.join("\n"),
					{
						firstLine: result.details?.sourceLines?.first,
					},
				);
				boundedIo.publish(
					boundedPath,
					JSON.stringify({ path, encoding, offset, column, limit, mode, lineNumbers, tail, filter }),
					bounded.text,
					bounded.truncated ? "partial" : "window",
				);
				if (bounded.truncated) {
					const {
						nextOffset: _staleNextOffset,
						sourceLines: existingSourceLines,
						...restDetails
					} = result.details ?? {};
					return {
						...result,
						details: {
							...restDetails,
							truncated: true as const,
							...(bounded.nextOffset !== undefined ? { nextOffset: bounded.nextOffset } : {}),
							...(existingSourceLines && bounded.outputLines !== undefined
								? { sourceLines: { first: existingSourceLines.first, count: bounded.outputLines } }
								: {}),
						},
						content: [{ type: "text" as const, text: bounded.text }],
					};
				}
				return {
					...result,
					content: [{ type: "text" as const, text: bounded.text }],
				};
			}
			return result;
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const classification = !context.expanded ? getCompactReadClassification(args, context.cwd) : undefined;
			text.setText(
				classification
					? formatCompactReadCall(classification, args, theme)
					: formatReadCall(args, theme, context.cwd),
			);
			return text;
		},
		renderResult(result, options, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			text.setText(
				formatReadResult(context.args, result, options, theme, context.showImages, context.cwd, context.isError),
			);
			return text;
		},
	};
}

export function createReadTool(cwd: string, options?: ReadToolOptions): AgentTool<typeof readSchema> {
	return wrapToolDefinition(createReadToolDefinition(cwd, options));
}
