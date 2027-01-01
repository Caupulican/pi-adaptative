import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Box, Container, Spacer, Text } from "@caupulican/pi-tui";
import {
	type FileHandle,
	chmod as fsChmod,
	lstat as fsLstat,
	open as fsOpen,
	readFile as fsReadFile,
	realpath as fsRealpath,
	rename as fsRename,
	stat as fsStat,
	unlink as fsUnlink,
} from "fs/promises";
import { harnessLog } from "../../kernel/harness-log.ts";
import { fsyncDirectory } from "../../kernel/storage/atomic-file.ts";
import { readFileRangeInto, writeFileRangeFrom } from "../../kernel/storage/positioned-file.ts";
import { retryTransientWin32 } from "../../kernel/storage/win32-transient-fs.ts";
import type { AgentTool } from "../../kernel/types.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { renderDiff } from "../../presentation/diff.ts";
import type { Theme } from "../../presentation/theme-model.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import type { InitiativeEdits } from "../models/initiative-proof.ts";
import { mutationPreimage, recordMutation } from "../system-one/mutation-receipts.ts";
import {
	describeFileEncodingSource,
	type FileEncodingRule,
	PYTHON_DETECTION_SOURCE,
	recallDetectedFileEncoding,
	rememberDetectedFileEncoding,
	resolveFileEncoding,
} from "../util/file-encoding-metadata.ts";
import { isMissingPathError, pathErrorCode } from "../util/filesystem-errors.ts";
import { isNonNullObject, isRecordObject } from "../util/value-guards.ts";
import { decodeEditDocument } from "./edit-byte-codec.ts";
import {
	applyEditMatchPlanToSource,
	boundedDiffForModel,
	computeEditsPlannedDiff,
	type Edit,
	type EditDiffError,
	type EditDiffResult,
	type EditMatchPlan,
	editEndingNotice,
	generateDiffString,
	generateUnifiedPatch,
	normalizeToLF,
	planEditsToNormalizedContent,
} from "./edit-diff.ts";
import {
	assertMutationActive,
	bindFileMutation,
	FileMutationIdentityError,
	type FileMutationIntentController,
	type FileMutationLease,
	FileMutationPreflightError,
	type FileMutationToolOptions,
	type FilePathIdentity,
	identitiesMatch,
	normalizeFilePathIdentity,
	resolveMutationPathTarget,
} from "./file-mutation-intent.ts";
import { traceToolCalls } from "./read.ts";
import { renderToolPath, str } from "./render-utils.ts";
import {
	type EditOperations,
	type EditToolDetails,
	type EditToolInput,
	editSchema,
	type OpenEditFile,
} from "./schemas/edit.ts";
import { assertNoNulInEditReplacements } from "./text-nul-guard.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

type EditPreview = EditDiffResult | EditDiffError;

// Retry budget for observed identity changes before the pre-write check passes.
const MAX_STALE_LEASE_REFRESHES = 2;
type EditRenderState = {
	callComponent?: EditCallRenderComponent;
};
const ATOMIC_STAGING_FALLBACK_CODES = new Set(["EACCES", "EPERM", "EROFS", "EXDEV"]);

export const localEditOperations: EditOperations = {
	readFile: (path) => fsReadFile(path),
	openFile: async (path) => {
		const targetPath = await fsRealpath(path);
		let handle = await fsOpen(path, "r+");
		let readIdentity: FilePathIdentity | undefined;
		const writeAtomicallyOrInPlace = async (content: string | Buffer): Promise<void> => {
			const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
			const stats = await handle.stat({ bigint: true });
			const expected = readIdentity ?? normalizeFilePathIdentity(stats);
			// A displaced handle may still name a live backup. Never write through a stale lease.
			const assertTarget = async (): Promise<void> => {
				const target = await fsLstat(targetPath, { bigint: true });
				if (
					(await fsRealpath(path)) !== targetPath ||
					!target.isFile() ||
					target.nlink !== stats.nlink ||
					!identitiesMatch(expected, normalizeFilePathIdentity(target))
				)
					throw new FileMutationIdentityError(path);
			};
			// shortcut: sync in place when replacing the inode would break links, ownership or permissions.
			// Interruptions before sync need filesystem transaction support to guarantee rollback.
			const writeInPlace = async (): Promise<void> => {
				await assertTarget();
				await writeFileRangeFrom(handle, buffer, 0, "edit");
				await handle.truncate(buffer.length);
				await handle.sync();
			};
			const isPosix = process.platform !== "win32";
			if (stats.nlink !== 1n || (isPosix && process.geteuid?.() !== Number(stats.uid))) return writeInPlace();
			await assertTarget();
			const dir = dirname(targetPath);
			const mode = Number(stats.mode & 0o7777n);
			const tmpPath = join(dir, `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
			let tmpHandle: FileHandle;
			try {
				tmpHandle = await fsOpen(tmpPath, "wx+", mode);
			} catch (error) {
				if (ATOMIC_STAGING_FALLBACK_CODES.has(pathErrorCode(error) ?? "")) return writeInPlace();
				throw error;
			}
			let staged: BigIntStats | undefined;
			const assertStaged = (current: BigIntStats) => {
				if (!staged || current.dev !== staged.dev || current.ino !== staged.ino || !current.isFile())
					throw new FileMutationIdentityError(path);
			};
			try {
				staged = await tmpHandle.stat({ bigint: true });
				await writeFileRangeFrom(tmpHandle, buffer, 0, "staged edit");
				if (isPosix) {
					if (typeof tmpHandle.chmod === "function") await tmpHandle.chmod(mode);
					else await fsChmod(tmpPath, mode);
				}
				await tmpHandle.sync();
				if (!isPosix) {
					await tmpHandle.close();
					await handle.close();
				}
				await retryTransientWin32(async () => {
					await assertTarget();
					assertStaged(await fsLstat(tmpPath, { bigint: true }));
					await fsRename(tmpPath, targetPath);
				});
			} catch (error) {
				await tmpHandle.close().catch(() => {});
				await retryTransientWin32(async () => {
					assertStaged(await fsLstat(tmpPath, { bigint: true }));
					await fsUnlink(tmpPath);
				}).catch((failure) => {
					if (!isMissingPathError(failure))
						harnessLog.warn("tools", "could not remove staged edit", { code: pathErrorCode(failure) });
				});
				throw error;
			}
			if (isPosix) {
				const previousHandle = handle;
				handle = tmpHandle;
				await previousHandle.close().catch(() => {});
				await fsyncDirectory(dir);
			} else {
				await retryTransientWin32(async () => {
					handle = await fsOpen(targetPath, "r+");
				});
				assertStaged(await handle.stat({ bigint: true }));
			}
		};
		return {
			async readFile() {
				const stats = await handle.stat({ bigint: true });
				if (stats.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("File is too large to edit safely.");
				readIdentity = normalizeFilePathIdentity(stats);
				const content = Buffer.alloc(Number(stats.size));
				await readFileRangeInto(handle, content, 0, "edit");
				return content;
			},
			async writeFile(content) {
				await writeAtomicallyOrInPlace(content).catch((error: unknown) => {
					if (isMissingPathError(error) || pathErrorCode(error) === "ELOOP")
						throw new FileMutationIdentityError(path);
					throw error;
				});
				readIdentity = undefined;
			},
			async inspect() {
				const stats = await handle.stat({ bigint: true });
				return { identity: normalizeFilePathIdentity(stats), linkCount: String(stats.nlink) };
			},
			close: () => handle.close(),
		};
	},
};

export interface EditToolOptions extends FileMutationToolOptions<EditOperations> {
	initiativeEdits?(): InitiativeEdits | undefined;
	/** User-declared source charsets by glob, consulted before the project's `.editorconfig`. */
	fileEncodings?: readonly FileEncodingRule[];
}
function isSingleEditInput(value: unknown, accepts: typeof isNonNullObject): value is Edit {
	return accepts(value) && typeof value.oldText === "string" && typeof value.newText === "string";
}
function prepareEditArguments(input: unknown): EditToolInput {
	if (!isRecordObject(input)) {
		return input as EditToolInput;
	}
	let args = input;
	if (isSingleEditInput(args, isRecordObject)) {
		const edits = Array.isArray(args.edits) ? [...args.edits] : [];
		edits.push({ oldText: args.oldText, newText: args.newText });
		const { oldText: _oldText, newText: _newText, ...rest } = args;
		args = { ...rest, edits };
	} else if (isSingleEditInput(args.edits, isRecordObject)) {
		args = { ...args, edits: [args.edits] };
	}
	return args as EditToolInput;
}
function validateEdits(edits: unknown): Edit[] {
	if (!Array.isArray(edits) || edits.length === 0) {
		throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
	}
	for (const edit of edits) {
		if (!isSingleEditInput(edit, isNonNullObject)) {
			throw new Error("Edit tool input is invalid. Every edit requires string oldText and newText fields.");
		}
	}
	// Refuse replacements carrying U+0000 before entering the mutation queue or reading the file.
	assertNoNulInEditReplacements(edits as Edit[]);
	return edits as Edit[];
}
function validateEditInput(
	input: EditToolInput,
): (
	| { path: string; edits: Edit[]; payloadRef?: undefined }
	| { path: string; edits?: undefined; payloadRef: string }
) & { encoding?: string } {
	if ("payloadRef" in input) return { path: input.path, payloadRef: input.payloadRef, encoding: input.encoding };
	return { path: input.path, edits: validateEdits(input.edits), encoding: input.encoding };
}
type RenderableEditArgs = {
	path?: string;
	file_path?: string;
	edits?: Edit[] | Edit;
	payloadRef?: string;
	oldText?: string;
	newText?: string;
};
type EditToolResultLike = {
	content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
	details?: EditToolDetails;
};
type EditCallRenderComponent = Box & {
	preview?: EditPreview;
	previewRequestId: number;
	previewPending?: boolean;
	settledError?: boolean;
};
function createEditCallRenderComponent(): EditCallRenderComponent {
	return Object.assign(new Box(1, 1, (text: string) => text), {
		preview: undefined as EditPreview | undefined,
		previewRequestId: 0,
		previewPending: false,
		settledError: false,
	});
}
function getEditCallRenderComponent(state: EditRenderState, lastComponent: unknown): EditCallRenderComponent {
	if (lastComponent instanceof Box) state.callComponent = lastComponent as EditCallRenderComponent;
	else state.callComponent ??= createEditCallRenderComponent();
	return state.callComponent;
}
function getRenderablePreviewInput(args: RenderableEditArgs | undefined): { path: string; edits: Edit[] } | null {
	if (!args) return null;
	const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : null;
	if (!path) return null;
	if (
		Array.isArray(args.edits) &&
		args.edits.length > 0 &&
		args.edits.every((edit) => typeof edit?.oldText === "string" && typeof edit?.newText === "string")
	)
		return { path, edits: args.edits };
	if (isSingleEditInput(args.edits, isRecordObject)) return { path, edits: [args.edits] };
	if (typeof args.oldText === "string" && typeof args.newText === "string")
		return { path, edits: [{ oldText: args.oldText, newText: args.newText }] };
	return null;
}
interface CachedEditMatchPlan {
	absolutePath: string;
	edits: Edit[];
	plan: EditMatchPlan;
	sourceDigest: string;
	diff: string;
	firstChangedLine: number | undefined;
}
function snapshotEdits(edits: Edit[]): Edit[] {
	return edits.map((edit) => ({
		oldText: edit.oldText,
		newText: edit.newText,
		...(edit.range ? { range: { startLine: edit.range.startLine, endLine: edit.range.endLine } } : {}),
	}));
}
function editsMatch(left: Edit[], right: Edit[]): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index++) {
		const leftEdit = left[index];
		const rightEdit = right[index];
		if (
			leftEdit.oldText !== rightEdit.oldText ||
			leftEdit.newText !== rightEdit.newText ||
			leftEdit.range?.startLine !== rightEdit.range?.startLine ||
			leftEdit.range?.endLine !== rightEdit.range?.endLine
		) {
			return false;
		}
	}
	return true;
}
function formatEditCall(args: RenderableEditArgs | undefined, theme: Theme, cwd: string): string {
	const pathDisplay = renderToolPath(str(args?.file_path ?? args?.path), theme, cwd);
	return `${theme.fg("toolTitle", theme.bold("edit"))} ${pathDisplay}`;
}
function formatEditResult(
	args: RenderableEditArgs | undefined,
	preview: EditPreview | undefined,
	result: EditToolResultLike,
	theme: Theme,
	isError: boolean,
): string | undefined {
	const rawPath = str(args?.file_path ?? args?.path);
	const previewDiff = preview && !("error" in preview) ? preview.diff : undefined;
	const previewError = preview && "error" in preview ? preview.error : undefined;
	if (isError) {
		const errorText = result.content
			.filter((c) => c.type === "text")
			.map((c) => c.text || "")
			.join("\n");
		return !errorText || errorText === previewError ? undefined : theme.fg("error", errorText);
	}
	const resultDiff = result.details?.diff;
	return resultDiff && resultDiff !== previewDiff
		? renderDiff(resultDiff, { filePath: rawPath ?? undefined })
		: undefined;
}
async function editPathFailureWithRetainedPayload(
	error: FileMutationPreflightError,
	validated: ReturnType<typeof validateEditInput>,
	intentController: FileMutationIntentController,
	signal?: AbortSignal,
): Promise<Error> {
	const failureIdentity = error.reason === "edit_missing" ? "edit_missing (ENOENT)" : "edit_not_file";
	if (validated.payloadRef) {
		await intentController.assertMutationPayload(validated.payloadRef, "edit", signal);
		return new Error(
			`PI_FILE_MUTATION_RETARGET ${failureIdentity}: payloadRef ${validated.payloadRef}. Choose only a corrected path naming an existing file; the exact valid edit payload is retained for full revalidation.`,
		);
	}
	try {
		const retained = await intentController.retainMutationPayload(
			"edit",
			JSON.stringify({ edits: validated.edits, encoding: validated.encoding }),
		);
		if (retained) {
			return new Error(
				`PI_FILE_MUTATION_RETARGET ${failureIdentity}: payloadRef ${retained.payloadRef}. Choose only a corrected path naming an existing file; the exact valid edit payload is retained for full revalidation.`,
			);
		}
	} catch {
		// The path failure remains authoritative when the bounded retry cache is unavailable.
	}
	return new Error(`${error.message} The edit payload could not be retained within the secure retry-cache bound.`);
}
function getEditHeaderBg(
	preview: EditPreview | undefined,
	settledError: boolean | undefined,
	theme: Theme,
): (text: string) => string {
	if (preview) return (text: string) => theme.bg("error" in preview ? "toolErrorBg" : "toolSuccessBg", text);
	return (text: string) => theme.bg(settledError ? "toolErrorBg" : "toolPendingBg", text);
}
const COLLAPSED_EDIT_SNIPPET_LINES = 2;
function countEditBlocks(args: RenderableEditArgs | undefined): number | undefined {
	return getRenderablePreviewInput(args)?.edits.length;
}
function snippetLines(text: string, maxLines: number): string {
	return text
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.slice(0, maxLines)
		.join("\n");
}
function buildEditCallComponent(
	component: EditCallRenderComponent,
	args: RenderableEditArgs | undefined,
	theme: Theme,
	cwd: string,
	options?: { expanded?: boolean },
): EditCallRenderComponent {
	component.setBgFn(getEditHeaderBg(component.preview, component.settledError, theme));
	component.clear();
	const header = formatEditCall(args, theme, cwd);
	const blockCount = countEditBlocks(args);
	const blockMeta =
		blockCount === undefined ? "" : theme.fg("dim", ` · ${blockCount} block${blockCount === 1 ? "" : "s"}`);
	component.addChild(new Text(options?.expanded ? header : header + blockMeta, 0, 0));
	if (!component.preview) return component;
	const body =
		"error" in component.preview ? theme.fg("error", component.preview.error) : renderDiff(component.preview.diff);
	if (options?.expanded) {
		component.addChild(new Spacer(1));
		component.addChild(new Text(body, 0, 0));
	} else {
		const snippet = snippetLines(body, COLLAPSED_EDIT_SNIPPET_LINES);
		if (snippet) component.addChild(new Text(snippet, 0, 0));
	}
	return component;
}
function setEditPreview(component: EditCallRenderComponent, preview: EditPreview): boolean {
	const current = component.preview;
	const changed =
		current === undefined ||
		("error" in current && "error" in preview
			? current.error !== preview.error
			: "error" in current !== "error" in preview) ||
		(!("error" in current) &&
			!("error" in preview) &&
			(current.diff !== preview.diff || current.firstChangedLine !== preview.firstChangedLine));
	component.preview = preview;
	component.previewPending = false;
	return changed;
}

export function createEditToolDefinition(
	cwd: string,
	options?: EditToolOptions,
): ToolDefinition<typeof editSchema, EditToolDetails | undefined, EditRenderState> {
	return traceToolCalls(buildEditToolDefinition(cwd, options));
}
function buildEditToolDefinition(
	cwd: string,
	options?: EditToolOptions,
): ToolDefinition<typeof editSchema, EditToolDetails | undefined, EditRenderState> {
	const ops = options?.operations ?? localEditOperations;
	const { intentController, failureRecovery } = bindFileMutation("edit", cwd, options);
	const promptSnippet = "Exact oldText → newText, even whole existing files.";
	let cachedMatchPlan: CachedEditMatchPlan | undefined;
	return {
		name: "edit",
		label: "edit",
		description: `${promptSnippet} The harness preserves untouched bytes, line endings and encoding. Send all of a file's edits in one call and merge overlapping edits. Do not reread the file after a successful edit.`,
		promptSnippet,
		neverDefer: true,
		parameters: editSchema,
		mutationTarget: resolveMutationPathTarget,
		renderShell: "self",
		prepareArguments: prepareEditArguments,
		failureRecovery: {
			...failureRecovery,
			getFailureEvidence: (_params, failure) =>
				failure.failureCode === "edit_old_text_not_found" ? failure.message : undefined,
		},
		async execute(toolCallId, input: EditToolInput, signal?: AbortSignal, _onUpdate?, _ctx?) {
			const validated = validateEditInput(input);
			const history = options?.initiativeEdits?.();
			const restricted = history?.restricted;
			const { path } = validated;
			const absolutePath = intentController.resolvePath(path, cwd);
			let lease: FileMutationLease;
			try {
				lease = await intentController.prepare("edit", absolutePath, signal, path);
			} catch (error) {
				if (
					error instanceof FileMutationPreflightError &&
					(error.reason === "edit_missing" || error.reason === "edit_not_file")
				) {
					harnessLog.warn("tools", "an edit was refused before it changed the file", { reason: error.reason });
					throw await editPathFailureWithRetainedPayload(error, validated, intentController, signal);
				}
				throw error;
			}
			return intentController.withMutationQueue(
				absolutePath,
				async () => {
					assertMutationActive(signal);
					let payloadRef: string | undefined;
					let encoding = validated.encoding;
					let edits: Edit[];
					if (validated.edits !== undefined) {
						edits = validated.edits;
					} else {
						payloadRef = validated.payloadRef;
						const retained: unknown = JSON.parse(
							await intentController.readMutationPayload(payloadRef, "edit", signal),
						);
						if (!isNonNullObject(retained) || !("edits" in retained))
							throw new Error("Invalid retained edit payload");
						edits = validateEdits(retained.edits);
						const retainedEncoding = "encoding" in retained ? retained.encoding : undefined;
						if (retainedEncoding !== undefined && typeof retainedEncoding !== "string")
							throw new Error("Invalid retained encoding");
						if (encoding !== undefined && retainedEncoding !== undefined && encoding !== retainedEncoding)
							throw new Error("Retarget cannot change the retained source encoding");
						encoding ??= retainedEncoding;
					}
					// Encoding precedence: call argument -> fileEncodings -> .editorconfig -> detected cache (local only).
					const fileMtime = async () => (await fsStat(absolutePath).catch(() => undefined))?.mtimeMs;
					let encodingSource: string | undefined;
					let sourceMtimeMs: number | undefined;
					if (encoding === undefined && options?.operations === undefined) {
						const resolved = await resolveFileEncoding(absolutePath, cwd, {
							fileEncodings: options?.fileEncodings,
							signal,
						});
						assertMutationActive(signal);
						encoding = resolved?.encoding;
						encodingSource = resolved ? describeFileEncodingSource(resolved, cwd) : undefined;
						if (encoding === undefined) {
							sourceMtimeMs = await fileMtime();
							assertMutationActive(signal);
							const cached =
								sourceMtimeMs === undefined
									? undefined
									: recallDetectedFileEncoding(absolutePath, sourceMtimeMs);
							if (cached !== undefined) {
								encoding = cached;
								encodingSource = PYTHON_DETECTION_SOURCE;
							}
						}
					}
					let staleLeaseRefreshes = 0;
					const confirmLeaseOrRefresh = async (opened?: OpenEditFile): Promise<boolean> => {
						try {
							if (opened) {
								await intentController.assertOpenEditFileCurrent(lease, await opened.inspect(), signal);
							} else {
								await intentController.assertCurrent(lease, signal);
							}
							return true;
						} catch (error) {
							if (
								!(error instanceof FileMutationIdentityError) ||
								staleLeaseRefreshes >= MAX_STALE_LEASE_REFRESHES
							) {
								throw error;
							}
							staleLeaseRefreshes++;
							await intentController.refreshIdentity(lease, signal);
							return false;
						}
					};

					// Bind read and write to one open handle; verify path and handle identity before read, before write, and after write.
					const runEditRound = async (): Promise<
						| {
								baseContent: string;
								newContent: string;
								finalContent: string | Buffer;
								before: string | undefined;
								encodingRecovery?: EditToolDetails["encodingRecovery"];
								matchPlanReused: boolean;
								diffResult: { diff: string; firstChangedLine: number | undefined };
						  }
						| undefined
					> => {
						assertMutationActive(signal);
						const opened = await ops.openFile(absolutePath);
						try {
							if (!(await confirmLeaseOrRefresh(opened))) return undefined;
							assertMutationActive(signal);
							const buffer = await opened.readFile();
							const before = mutationPreimage(buffer);
							const {
								text: content,
								bom,
								recovery: recovered,
							} = await decodeEditDocument(buffer, path, encoding, signal);
							assertMutationActive(signal);

							// Strip BOM before matching. The model will not include an invisible BOM in oldText.
							const normalizedContent = normalizeToLF(content);
							if (history && (restricted || history.restricted))
								history.assertCurrent(path, edits, normalizedContent);
							const cachedForInput =
								cachedMatchPlan?.absolutePath === absolutePath && editsMatch(cachedMatchPlan.edits, edits)
									? cachedMatchPlan
									: undefined;
							if (cachedForInput) cachedMatchPlan = undefined;
							const matchPlanReused =
								cachedForInput !== undefined && cachedForInput.sourceDigest === sha256Hex(normalizedContent);
							let applied: ReturnType<typeof applyEditMatchPlanToSource>;
							try {
								const plan = matchPlanReused
									? cachedForInput.plan
									: planEditsToNormalizedContent(normalizedContent, edits, path);
								applied = applyEditMatchPlanToSource(content, plan, path);
							} catch (error) {
								throw error instanceof Error && intentController.hasProducedContent(absolutePath, buffer)
									? new Error(
											`The current content of ${path} was produced by an earlier mutation in this run; re-match oldText against it. ${error.message}`,
										)
									: error;
							}
							assertMutationActive(signal);
							const finalContent = recovered
								? await recovered.encode(applied.splices)
								: bom + applied.sourceContent;
							if (recovered?.detected && sourceMtimeMs !== undefined) {
								rememberDetectedFileEncoding(absolutePath, sourceMtimeMs, recovered.encoding);
							}
							if (!(await confirmLeaseOrRefresh(opened))) return undefined;
							assertMutationActive(signal);
							const expectedContent = Buffer.isBuffer(finalContent)
								? Buffer.from(finalContent)
								: Buffer.from(finalContent, "utf8");
							// Keep the verification witness private: an adapter may mutate the buffer it receives.
							await opened.writeFile(Buffer.from(expectedContent));
							if (!(await opened.readFile()).equals(expectedContent)) {
								throw new Error(
									"Edit write verification failed; file outcome requires inspection before retry.",
								);
							}
							await intentController.assertOpenEditFileStillTarget(lease, await opened.inspect(), signal);
							// Cache the detected encoding under the post-write mtime to avoid re-detecting on next access.
							if (recovered?.detected && options?.operations === undefined) {
								const written = await fileMtime();
								if (written !== undefined)
									rememberDetectedFileEncoding(absolutePath, written, recovered.encoding);
							}
							assertMutationActive(signal);
							return {
								baseContent: applied.baseContent,
								newContent: applied.newContent,
								finalContent,
								before,
								...(recovered
									? {
											encodingRecovery: {
												codec: "python" as const,
												encoding: recovered.encoding,
												verified: true as const,
												source: recovered.detected
													? PYTHON_DETECTION_SOURCE
													: (encodingSource ?? "the encoding argument"),
											},
										}
									: {}),
								matchPlanReused,
								diffResult:
									matchPlanReused && cachedForInput
										? { diff: cachedForInput.diff, firstChangedLine: cachedForInput.firstChangedLine }
										: generateDiffString(applied.baseContent, applied.newContent),
							};
						} finally {
							await opened.close();
						}
					};
					let completedRound: Awaited<ReturnType<typeof runEditRound>>;
					do {
						completedRound = await runEditRound();
					} while (completedRound === undefined);
					const { finalContent, matchPlanReused, diffResult, baseContent, newContent } = completedRound;
					const contentReference = intentController.rememberContent(absolutePath, finalContent);
					const digest = intentController.contentDigest(contentReference.contentRef);
					history?.record(path, edits, baseContent, newContent);
					if (payloadRef) await intentController.discardMutationPayload(payloadRef);
					const patch = generateUnifiedPatch(path, baseContent, newContent);
					recordMutation(
						signal,
						"edit",
						toolCallId,
						absolutePath,
						{ byteLength: contentReference.byteLength, digest },
						completedRound.before,
					);
					return {
						content: [
							{
								type: "text",
								// Name the codec when editing through a resolved non-UTF-8 encoding.
								text: `Successfully replaced ${edits.length} block(s) in ${path}. The changed region now reads (new-file line numbers; no need to read it back):\n${boundedDiffForModel(diffResult.diff)}${editEndingNotice(baseContent, newContent)}\nTo copy these exact bytes to a different new path, call write once for that path with contentRef ${contentReference.contentRef}.${
									completedRound.encodingRecovery
										? `\n[edited through the python codec as ${completedRound.encodingRecovery.encoding} (${completedRound.encodingRecovery.source})]`
										: ""
								}`,
							},
						],
						details: {
							phase: "edited" as const,
							...(completedRound.encodingRecovery ? { encodingRecovery: completedRound.encodingRecovery } : {}),
							contentRef: contentReference.contentRef,
							diff: diffResult.diff,
							patch,
							firstChangedLine: diffResult.firstChangedLine,
							matchPlanReused,
						},
					};
				},
				{ callId: toolCallId },
			);
		},
		renderCall(args, theme, context) {
			const component = getEditCallRenderComponent(context.state, context.lastComponent);
			const previewInput = getRenderablePreviewInput(args as RenderableEditArgs | undefined);
			if ((!context.argsComplete || !previewInput) && (component.preview || component.previewPending)) {
				component.preview = undefined;
				component.previewPending = false;
				component.settledError = false;
				component.previewRequestId++;
			}
			if (context.argsComplete && previewInput && !component.preview && !component.previewPending) {
				component.previewPending = true;
				const requestId = ++component.previewRequestId;
				void computeEditsPlannedDiff(
					previewInput.path,
					previewInput.edits,
					cwd,
					{
						resolvePath: (path, directory) => intentController.resolvePath(path, directory),
						readFile: (path) => ops.readFile(path),
					},
					args.encoding,
				).then((preview) => {
					if (component.previewRequestId === requestId) {
						if (!("error" in preview) && !options?.operations) {
							cachedMatchPlan = {
								absolutePath: intentController.resolvePath(previewInput.path, cwd),
								edits: snapshotEdits(previewInput.edits),
								plan: preview.plan,
								sourceDigest: preview.sourceDigest,
								diff: preview.diff,
								firstChangedLine: preview.firstChangedLine,
							};
						}
						setEditPreview(component, preview);
						context.invalidate();
					}
				});
			}
			return buildEditCallComponent(component, args, theme, context.cwd, {
				expanded: context.expanded,
			});
		},
		renderResult(result, options, theme, context) {
			const callComponent = context.state.callComponent;
			const typedResult = result as EditToolResultLike;
			const resultDiff = !context.isError ? typedResult.details?.diff : undefined;
			let changed = false;
			if (callComponent) {
				callComponent.previewRequestId++;
				if (typeof resultDiff === "string") {
					changed =
						setEditPreview(callComponent, {
							diff: resultDiff,
							firstChangedLine: typedResult.details?.firstChangedLine,
						}) || changed;
				}
				if (callComponent.settledError !== context.isError) {
					callComponent.settledError = context.isError;
					changed = true;
				}
				if (changed) {
					buildEditCallComponent(
						callComponent,
						context.args as RenderableEditArgs | undefined,
						theme,
						context.cwd,
						{
							expanded: context.expanded,
						},
					);
				}
			}
			if (!options.expanded && !context.isError) {
				const hidden = (context.lastComponent as Container | undefined) ?? new Container();
				hidden.clear();
				return hidden;
			}
			const output = formatEditResult(context.args, callComponent?.preview, typedResult, theme, context.isError);
			const component = (context.lastComponent as Container | undefined) ?? new Container();
			component.clear();
			if (!output) {
				return component;
			}
			component.addChild(new Spacer(1));
			component.addChild(new Text(output, 1, 0));
			return component;
		},
	};
}

export function createEditTool(cwd: string, options?: EditToolOptions): AgentTool<typeof editSchema> {
	return wrapToolDefinition(createEditToolDefinition(cwd, options));
}
