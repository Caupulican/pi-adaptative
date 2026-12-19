import { existsSync } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ToolResultMessage } from "@caupulican/pi-ai";
import { countHistoryWork, historyWorkFallback } from "@caupulican/pi-ai/history-work";
import { estimateTokens } from "../kernel/compaction/compaction.ts";
import type { AgentMessage } from "../kernel/index.ts";
import { PrefixFold } from "../kernel/index.ts";
import {
	immutableHistoryMessage,
	isImmutableHistoryMessage,
	type MessageHistoryVersion,
	messageHistoryVersion,
	registerProjectedMessageHistory,
	unchangedMessagePrefix,
	withMessageSource,
} from "../kernel/message-revision.ts";
import { TASK_STEPS_CONTEXT_CUSTOM_TYPE } from "../kernel/session/parent-input-custom-types.ts";
import { parentInputMetadataOfMessage } from "../kernel/session/parent-input-ledger.ts";
import { boundedTextPreview } from "../kernel/text-preview.ts";
import { invocationSucceeded, retainedToolInvocation } from "../kernel/tool-invocation-receipt.ts";
import { classifyTransientRecord, transientRecordPackedDetails } from "../kernel/transient-records.ts";
import { domainSha256 } from "../kernel/utils/sha256.ts";
import { normalizePath } from "../utils/paths.ts";
import {
	CODEMODE_PROMPT_TOOL_NAMES,
	CODEMODE_SEARCH_TOOL_NAME,
	hasSuccessfulCodeModeChildren,
	isCodeModeTool,
} from "./codemode/receipt.ts";
import type { SentPrefixRewriteVerdict } from "./compaction/early-compaction-economics.ts";
import { CONTEXT_ORIGINAL_KEY, type ContextOriginalMetadata } from "./context/artifact-retrieval.ts";
import {
	type ContextGcPackedRecord,
	type ContextGcReport,
	emptyContextGcReport,
	recordPack,
} from "./context/context-gc-report.ts";
import { getToolResultArtifactIds } from "./context/context-tool-result.ts";
import { quantizeRecentBoundary, resolveRecentBoundaryStride } from "./context/prefix-stability.ts";
import { PACKED_TOOL_OUTPUT_TOOLS } from "./context/tool-output-packer.ts";
import { writeFileAtomicSync } from "./util/atomic-file.ts";
import { isPlainRecord } from "./util/value-guards.ts";

export type { ContextGcPackedRecord, ContextGcReport } from "./context/context-gc-report.ts";

export interface SemanticMemoryGcSettings {
	enabled?: boolean;
	/** Number of newest Automata/Mind injected pages to preserve verbatim. */
	preserveRecentPages?: number;
	/** Minimum provider-visible text chars before a stale semantic memory page is packed. */
	minChars?: number;
	/** Markers that identify deterministic Automata/Mind context pages. */
	markers?: string[];
}

export interface ContextGcSettings {
	enabled?: boolean;
	/** Number of most recent AgentMessage rows to preserve verbatim. */
	preserveRecentMessages?: number;
	/**
	 * Grid the preserve-recent boundary advances on, in messages. Packing rewrites history in
	 * place, so a boundary that moves every turn re-prefills the conversation tail on every
	 * provider request; quantizing batches those rewrites onto a grid and leaves the prefix
	 * byte-identical in between (see context/prefix-stability.ts). Defaults to half the window;
	 * 1 restores continuous, pack-as-soon-as-it-ages behavior.
	 */
	packStrideMessages?: number;
	/** Minimum provider-visible text chars before a stale tool result is packed. */
	minToolResultChars?: number;
	/** Tool names eligible for stale result packing. */
	tools?: string[];
	/** Provider-context control for deterministic Automata/Mind semantic memory pages. */
	semanticMemory?: SemanticMemoryGcSettings;
}

export interface NormalizedContextGcSettings extends Omit<Required<ContextGcSettings>, "semanticMemory"> {
	semanticMemory: Required<SemanticMemoryGcSettings>;
}

/**
 * The already-sent part of a crossing's packing batch, offered to the host before anything below the
 * sent mark changes spelling. `rewrittenTokens` is the sent history from `earliestIndex` to the mark
 * as it is sent today (the suffix the provider would re-prefill); `savedTokens` is what the batch
 * removes from every later request.
 */
export interface SentPrefixRewriteBatch {
	earliestIndex: number;
	packCount: number;
	savedTokens: number;
	rewrittenTokens: number;
}

/**
 * Brain-curation hooks (both optional; absent hooks are byte-for-byte today's behavior).
 * `resolveDigest` is a pure lookup keyed by the record's content hash — it must return the digest
 * already fenced in the untrusted-content boundary (e.g. BrainCurator.getDigest), with the fence's
 * nonce fixed once at store time, since GC re-renders the stub from raw messages on every request
 * and renders the returned string VERBATIM. `onPacked` lets the caller enqueue digest work with the
 * exact original text at the moment it is packed.
 */
export interface ContextGcCurationHooks {
	resolveDigest?: (digestKey: string) => string | undefined;
	onPacked?: (record: ContextGcPackedRecord, originalText: string) => void;
}

export interface ContextGcOptions extends NormalizedContextGcSettings {
	cwd: string;
	storageDir?: string;
	/** Acquire the leased store only when an eligible payload is actually written. */
	acquireStorageDir?: () => string;
	writePayloads?: boolean;
	curation?: ContextGcCurationHooks;
	/**
	 * Prices a crossing's already-sent batch (see {@link SentPrefixRewriteBatch}). Absent, the sent
	 * prefix is never rewritten: packing an already-cached message is a cache break, and a break with
	 * no one to price it does not happen.
	 */
	admitSentPrefixRewrite?: (batch: SentPrefixRewriteBatch) => SentPrefixRewriteVerdict;
	/**
	 * Every index strictly below this mark has already gone out on an accepted provider request (see
	 * `context/prefix-stability.ts`'s `frozenPrefixLength`, which derives it from the request's
	 * `sentPrefixCount`). Between two grid crossings of the preserve-recent boundary nothing below the
	 * mark changes spelling: a message packed on an earlier request keeps its memoized packed form,
	 * everything else stays as sent. At a crossing every packable message below the mark (the batch that
	 * aged out, plus deep supersessions such as an older read of a re-read file) is offered as ONE batch
	 * to `admitSentPrefixRewrite`, which admits it only when the tokens it saves on the remaining
	 * requests pay for re-prefilling the suffix behind it. A declined batch stays as sent and is offered
	 * again, larger, at the next crossing. With no grid (`packStrideMessages` 1) there are no crossings
	 * and the mark is an absolute freeze. Always populated by `applyContextGc` below (clamped from its
	 * own optional `frozenBelow` input, defaulting to 0 for callers outside the live provider-request path).
	 */
	frozenBelow: number;
}

export interface ContextGcResult {
	/** Packing preserves tool positions, call IDs, error flags and prior enforcement annotations. */
	preservesToolPolicyIdentity?: true;
	compressionPolicy?: string;
	/** Publish packed rows only when the surrounding provider request really ran. */
	acceptProviderHistory?(): void;
	messages: AgentMessage[];
	report: ContextGcReport;
	/**
	 * Whether a pass over the same messages now would pack them identically. The only input that can
	 * change underneath a plan between preview and commit is the curator digest a packed record
	 * renders, so this re-resolves exactly the digests the pass looked up and nothing else.
	 */
	isCurrent(): boolean;
	/**
	 * Store each packed original. Already done when the pass ran with `writePayloads`; otherwise
	 * deferred to here so a plan can be previewed, checked and committed from ONE pass instead of
	 * being recomputed per stage. (`curation.onPacked` fires during the pass, as it always has; a
	 * caller that wants it deferred collects in the hook and drains at its own commit.)
	 */
	commit(): void;
}

/** Only a full, non-cumulative host transient replaces earlier records of its kind. */
function isReplaceableHostRecord(
	message: AgentMessage,
): message is Extract<AgentMessage, { role: "custom" }> & { content: string } {
	if (message.role !== "custom" || typeof message.content !== "string") return false;
	const record = classifyTransientRecord(message.content, message.details);
	return record.transient && !record.cumulative && parentInputMetadataOfMessage(message) === undefined;
}

/**
 * Pure projection for the compaction summarizer: every superseded host record (a custom record
 * with a later record of the same kind) becomes its one-line packed form. No storage, no memo:
 * the summarizer must not read stale copies the live request already packs (measured live: the
 * summarizer request reached 596k to 861k tokens for 202k to 418k conversations and overflowed).
 */
export function packSupersededHostRecords(messages: readonly AgentMessage[]): AgentMessage[] {
	const lastIndexByKind = new Map<string, number>();
	messages.forEach((message, index) => {
		if (isReplaceableHostRecord(message)) lastIndexByKind.set(message.customType, index);
	});
	return messages.map((message, index) => {
		if (!isReplaceableHostRecord(message)) return message;
		if ((lastIndexByKind.get(message.customType) ?? -1) <= index) return message;
		return {
			...message,
			content: `[Context GC packed superseded ${message.customType} record; a later record of this kind is current]`,
			details: transientRecordPackedDetails(message.details, "compaction_projection"),
		};
	});
}

const DEFAULT_SEMANTIC_MEMORY_GC_SETTINGS: Required<SemanticMemoryGcSettings> = {
	enabled: true,
	preserveRecentPages: 1,
	minChars: 900,
	markers: [
		// Generic memory-subsystem recall page marker (brand-free). Provider-specific markers are
		// merged in dynamically at runtime via MemoryManager.getContextMarkers().
		"<memory_context",
		// Pre-existing provider-specific markers (to be generalized to provider-declared markers).
		"<automata_context",
		"<automata_response",
		"<automata_query",
		"<automata_fetch",
		"<memory_lifecycle_audit",
		"<memory_lifecycle_purge",
		"<automata_doctor",
		"<automata_optimizer",
		"<automata_mesh",
		// The host's task_steps page has a dedicated type. Pipeline pages can also arrive in tool results.
		"<pipeline_context",
	],
};

export const DEFAULT_CONTEXT_GC_SETTINGS: NormalizedContextGcSettings = {
	enabled: true,
	preserveRecentMessages: 24,
	packStrideMessages: resolveRecentBoundaryStride(24),
	minToolResultChars: 1200,
	tools: [
		...CODEMODE_PROMPT_TOOL_NAMES,
		"read",
		"bash",
		"python",
		"powershell",
		"rg",
		...PACKED_TOOL_OUTPUT_TOOLS,
		"ls",
		"skill_open",
		"automata_graph_status",
		"automata_graph_search",
		"automata_graph_query",
		"automata_graph_neighbors",
		"automata_graph_path",
		"automata_graph_pointer_pack",
		"learning_query_memory",
		"subagent",
		"delegate",
		"task_steps",
		"pipeline",
		"task_background",
		"task_goal",
		"run_ledger",
		"artifact_retrieve",
	],
	semanticMemory: DEFAULT_SEMANTIC_MEMORY_GC_SETTINGS,
};

type ToolCallMeta = {
	id: string;
	name: string;
	args: Record<string, unknown>;
	messageIndex: number;
	/** The call's `path` argument resolved against the working directory, once, at plan time. */
	path?: string;
};

function normalizeSemanticMemoryGcSettings(settings?: SemanticMemoryGcSettings): Required<SemanticMemoryGcSettings> {
	return {
		enabled: settings?.enabled ?? DEFAULT_SEMANTIC_MEMORY_GC_SETTINGS.enabled,
		preserveRecentPages: Math.max(
			0,
			Math.floor(settings?.preserveRecentPages ?? DEFAULT_SEMANTIC_MEMORY_GC_SETTINGS.preserveRecentPages),
		),
		minChars: Math.max(0, Math.floor(settings?.minChars ?? DEFAULT_SEMANTIC_MEMORY_GC_SETTINGS.minChars)),
		markers:
			settings?.markers && settings.markers.length > 0
				? settings.markers
				: DEFAULT_SEMANTIC_MEMORY_GC_SETTINGS.markers,
	};
}

export function getContextGcSettings(settings?: ContextGcSettings): NormalizedContextGcSettings {
	const preserveRecentMessages = Math.max(
		0,
		Math.floor(settings?.preserveRecentMessages ?? DEFAULT_CONTEXT_GC_SETTINGS.preserveRecentMessages),
	);
	return {
		enabled: settings?.enabled ?? DEFAULT_CONTEXT_GC_SETTINGS.enabled,
		preserveRecentMessages,
		packStrideMessages: resolveRecentBoundaryStride(preserveRecentMessages, settings?.packStrideMessages),
		minToolResultChars: Math.max(
			0,
			Math.floor(settings?.minToolResultChars ?? DEFAULT_CONTEXT_GC_SETTINGS.minToolResultChars),
		),
		tools: settings?.tools && settings.tools.length > 0 ? settings.tools : DEFAULT_CONTEXT_GC_SETTINGS.tools,
		semanticMemory: normalizeSemanticMemoryGcSettings(settings?.semanticMemory),
	};
}

function textContentParts(content: unknown): string[] | undefined {
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const part of content) {
		if (typeof part !== "object" || part === null) return undefined;
		const typed = part as { type?: string; text?: string; mimeType?: string };
		if (typed.type === "text" && typeof typed.text === "string") parts.push(typed.text);
		else if (typed.type === "image") return undefined;
		else return undefined;
	}
	return parts;
}

function joinTextParts(parts: readonly string[]): string {
	if (parts.length === 0) return "";
	if (parts.length === 1) return parts[0];
	return parts.join("\n");
}

function contentText(content: unknown): string | undefined {
	if (typeof content === "string") return content;
	const parts = textContentParts(content);
	return parts ? joinTextParts(parts) : undefined;
}

function toolResultParts(message: ToolResultMessage): string[] {
	const parts: string[] = [];
	for (const part of message.content) {
		if (part.type === "text" && part.text) parts.push(part.text);
		else if (part.type === "image") parts.push(`[image ${part.mimeType}]`);
	}
	return parts;
}

function toolResultText(message: ToolResultMessage): string {
	return joinTextParts(toolResultParts(message));
}

/** A script may mix effects, pinned reads, nested artifacts and failures. Keep those results intact. */
function packableCodeModeResult(message: ToolResultMessage, tools: ReadonlySet<string>): boolean {
	if (message.isError || message.content.length !== 1 || message.content[0]?.type !== "text") return false;
	const receipt = retainedToolInvocation(message.details);
	if (!receipt || !invocationSucceeded(receipt) || receipt.postprocessingFailures.length) return false;
	if (getToolResultArtifactIds(message.details).length) return false;
	if (message.toolName === CODEMODE_SEARCH_TOOL_NAME)
		return isPlainRecord(message.details) && message.details.kind === "codemode_search";
	return tools.has("bash") && hasSuccessfulCodeModeChildren(message.details, "bash");
}

function smallStringSlice(value: string, start?: number, end?: number): string {
	const sliced = value.slice(start, end);
	return sliced ? ` ${sliced}`.slice(1) : "";
}

function joinedPartsContainMarker(parts: string[], marker: string): boolean {
	if (marker.length === 0) return true;
	const tailLength = marker.length - 1;
	let tail = "";
	let first = true;
	for (const part of parts) {
		if (part.includes(marker)) return true;
		if (!first && `${tail}\n${smallStringSlice(part, 0, tailLength)}`.includes(marker)) return true;
		if (tailLength === 0) tail = "";
		else if (part.length >= tailLength) tail = smallStringSlice(part, -tailLength);
		else tail = `${tail}${first ? "" : "\n"}${part}`.slice(-tailLength);
		first = false;
	}
	return false;
}

function joinedPartsContainAnyMarker(parts: string[], markers: readonly string[]): boolean {
	return markers.some((marker) => joinedPartsContainMarker(parts, marker));
}

// Gates which custom-message types are eligible for the semantic-memory packer below. Despite the
// name, this also covers deterministic injected task_steps and pipeline pages. They are
// re-derivable from live state exactly like a memory recall page, so they get the same GC treatment.
// A marker match alone
// is not enough: semanticMessageHasMarker/agentMessageText only inspect a custom message's text at all
// once it passes this gate, so a customType that doesn't match here never reaches the marker check.
function isSemanticMemoryCustomMessage(message: AgentMessage): boolean {
	if (message.role !== "custom") return false;
	const customType = String((message as { customType?: unknown }).customType ?? "").toLowerCase();
	return (
		customType.includes("automata") ||
		customType.includes("memory") ||
		customType.includes("mind") ||
		customType === TASK_STEPS_CONTEXT_CUSTOM_TYPE ||
		customType === "pipeline_context"
	);
}

function agentMessageText(message: AgentMessage): string | undefined {
	if (message.role === "toolResult") return toolResultText(message);
	if (isSemanticMemoryCustomMessage(message)) return contentText((message as { content?: unknown }).content);
	return undefined;
}

/**
 * Marker scans by message identity and marker set. Every GC pass scanned every tool result's text
 * for every marker -- the whole transcript's tool output, per request -- to answer a question whose
 * inputs (an immutable message, the configured markers) do not change between requests.
 */
const markersKeyCache = new WeakMap<readonly string[], string>();
function getMarkersKey(markers: readonly string[]): string {
	let key = markersKeyCache.get(markers);
	if (key === undefined) {
		key = markers.join("\0");
		markersKeyCache.set(markers, key);
	}
	return key;
}

const semanticMarkerScans = new WeakMap<AgentMessage, { readonly markersKey: string; readonly result: boolean }>();

function semanticMessageHasMarker(message: AgentMessage, settings: Required<SemanticMemoryGcSettings>): boolean {
	if (message.role !== "toolResult" && !isSemanticMemoryCustomMessage(message)) return false;
	// Text printed by a script cannot bypass its receipt and retrieval checks.
	if (message.role === "toolResult" && isCodeModeTool(message.toolName)) return false;
	if (message.role === "custom" && parentInputMetadataOfMessage(message)) return false;
	// Older sessions injected a full checklist on each turn. Current records are packed by supersession alone.
	if (message.role === "custom" && message.customType === TASK_STEPS_CONTEXT_CUSTOM_TYPE)
		return !isReplaceableHostRecord(message);
	const markersKey = getMarkersKey(settings.markers);
	const cached = semanticMarkerScans.get(message);
	if (cached && cached.markersKey === markersKey) return cached.result;
	let result = false;
	if (message.role === "toolResult") result = joinedPartsContainAnyMarker(toolResultParts(message), settings.markers);
	else {
		const parts = textContentParts((message as { content?: unknown }).content);
		result = parts ? joinedPartsContainAnyMarker(parts, settings.markers) : false;
	}
	semanticMarkerScans.set(message, { markersKey, result });
	return result;
}

interface ContextGcPlan {
	calls: Map<string, ToolCallMeta>;
	latestReadByPath: Map<string, string>;
	semanticIndexes: number[];
	/** Index of the newest replaceable host transient per kind. */
	lastRecordIndexByKind: Map<string, number>;
}

function normalizeToolPath(cwd: string, value: unknown): string | undefined {
	if (typeof value !== "string" || value.trim() === "") return undefined;
	const path = value.trim();
	return normalizePath(isAbsolute(path) ? path : resolve(cwd, path));
}

/**
 * The plan is a left fold over the history -- every tool call, the latest read per path, the
 * semantic-memory pages -- so it resumes past the prefix it already covered instead of walking and
 * re-resolving every message on every request. One fold per conversation, keyed by its first
 * message; a change of working directory or marker set starts a new one, since both shape the plan.
 */
interface GcPlanFold {
	readonly cwd: string;
	readonly markersKey: string;
	readonly fold: PrefixFold<AgentMessage, ContextGcPlan>;
}

const gcPlanFolds = new WeakMap<AgentMessage, GcPlanFold>();

const semanticMarkerKeyCache = new WeakMap<readonly string[], string>();
function semanticMarkerKey(semanticSettings: Required<SemanticMemoryGcSettings>): string {
	let markersPart = semanticMarkerKeyCache.get(semanticSettings.markers);
	if (markersPart === undefined) {
		markersPart = JSON.stringify(semanticSettings.markers);
		semanticMarkerKeyCache.set(semanticSettings.markers, markersPart);
	}
	return `[${semanticSettings.enabled},${markersPart}]`;
}

function createGcPlanFold(cwd: string, semanticSettings: Required<SemanticMemoryGcSettings>): GcPlanFold {
	const fold = new PrefixFold<AgentMessage, ContextGcPlan>(
		() => ({ calls: new Map(), latestReadByPath: new Map(), semanticIndexes: [], lastRecordIndexByKind: new Map() }),
		(plan, message, messageIndex) => {
			if (isReplaceableHostRecord(message)) {
				plan.lastRecordIndexByKind.set(message.customType, messageIndex);
			}
			if (message.role === "assistant") {
				for (const part of message.content) {
					if (part.type !== "toolCall") continue;
					const args = part.arguments ?? {};
					const path = normalizeToolPath(cwd, args.path);
					plan.calls.set(part.id, { id: part.id, name: part.name, args, messageIndex, ...(path ? { path } : {}) });
				}
			} else if (message.role === "toolResult" && message.toolName === "read") {
				const path = plan.calls.get(message.toolCallId)?.path;
				if (path) plan.latestReadByPath.set(path, message.toolCallId);
			}
			if (semanticSettings.enabled && semanticMessageHasMarker(message, semanticSettings)) {
				plan.semanticIndexes.push(messageIndex);
			}
		},
	);
	return { cwd, markersKey: semanticMarkerKey(semanticSettings), fold };
}

function collectContextGcPlan(
	messages: AgentMessage[],
	cwd: string,
	semanticSettings: Required<SemanticMemoryGcSettings>,
): ContextGcPlan {
	const first = messages[0];
	if (!first) return createGcPlanFold(cwd, semanticSettings).fold.fold(messages);
	const markersKey = semanticMarkerKey(semanticSettings);
	let planFold = gcPlanFolds.get(first);
	if (!planFold || planFold.cwd !== cwd || planFold.markersKey !== markersKey) {
		planFold = createGcPlanFold(cwd, semanticSettings);
		gcPlanFolds.set(first, planFold);
	}
	return planFold.fold.fold(messages);
}

function retrievedContextKey(details: unknown): string | undefined {
	const key =
		typeof details === "object" && details !== null
			? (details as { retrievedKey?: unknown }).retrievedKey
			: undefined;
	return typeof key === "string" && CONTEXT_ORIGINAL_KEY.test(key) ? key : undefined;
}

function storagePathFor(storageDir: string | undefined, key: string): string | undefined {
	if (!storageDir || !isAbsolute(storageDir)) return undefined;
	return resolve(storageDir, `${key}.txt`);
}

/**
 * Originals this process has already stored, grouped by resolved storage dir so lease disposal or
 * retention pruning can invalidate positive availability without statting active-lease hits.
 */
type StoredOriginals = { paths: Set<string>; epoch: number; staging?: "retry" | "held" };
const storedOriginalsByDir = new Map<string, StoredOriginals>();

function storedOriginals(dir: string): StoredOriginals {
	let entry = storedOriginalsByDir.get(dir);
	if (!entry) {
		entry = { paths: new Set(), epoch: 0 };
		storedOriginalsByDir.set(dir, entry);
	}
	return entry;
}

/** Clear cached positive original-availability entries when a context lease is released or pruned. */
export function invalidateStoredContextOriginals(targetDir: string): void {
	const normalized = resolve(targetDir);
	const prefix = normalized.endsWith(sep) ? normalized : `${normalized}${sep}`;
	for (const [dir, entry] of storedOriginalsByDir) {
		if (dir !== normalized && !dir.startsWith(prefix)) continue;
		entry.paths.clear();
		entry.staging = undefined;
		entry.epoch++;
	}
}

function contextOriginalAvailable(storagePath: string | undefined): boolean {
	return Boolean(
		storagePath &&
			(storedOriginalsByDir.get(dirname(storagePath))?.paths.has(storagePath) || existsSync(storagePath)),
	);
}

function storeOriginal(options: ContextGcOptions, record: ContextGcPackedRecord, original: string): boolean {
	try {
		const key = record.key ?? "";
		const storageDir = options.acquireStorageDir?.() ?? options.storageDir;
		const path = storagePathFor(storageDir, key);
		if (!path || !storageDir || (record.storagePath && path !== record.storagePath)) return false;
		const entry = storedOriginals(dirname(path));
		if (entry.paths.has(path)) return true;
		// Content-addressed and immutable: a concurrent writer produces the same bytes and the atomic
		// rename leaves whichever lands last, identical, so the write needs no lock around it.
		if (!existsSync(path)) writeFileAtomicSync(path, original);
		// The sidecar is what `artifact_retrieve context:<key>` reports as metadata and carries the
		// original tool, so its trust wrapping survives retrieval.
		const sidecar = resolve(storageDir, `${key}.json`);
		if (!existsSync(sidecar)) {
			const metadata: ContextOriginalMetadata = {
				tool: record.toolName,
				reason: reasonText(record),
				chars: record.originalChars,
				...(record.command ? { command: record.command } : {}),
				...(record.path ? { path: record.path } : {}),
			};
			writeFileAtomicSync(sidecar, JSON.stringify(metadata));
		}
		if (!existsSync(path)) return false;
		entry.paths.add(path);
		return true;
	} catch {
		// Best-effort: the packed message still names the planned path; a missing original reads as
		// unavailable rather than failing the request.
		return false;
	}
}

/**
 * What a message packed into last time, keyed by message identity. A message stays packed for
 * every request after it first qualifies, and each request used to re-read its text, re-hash it,
 * re-estimate its tokens and rebuild the packed replacement -- the same work for the same answer,
 * on every message between the frozen prefix and the recent window. The memo returns the SAME
 * packed object while the inputs that shape it are unchanged, which also keeps the provider-facing
 * message identity stable across requests.
 */
interface PackedMemo {
	readonly source: AgentMessage;
	readonly policy: string;
	readonly originalText: string;
	readonly originalTokens: number;
	readonly key: string;
	/** The message index the key was derived from; only the semantic-memory key includes it. */
	readonly keyIndex: number | undefined;
	/** Everything `makePacked` renders from, so a changed reason, digest or path repacks. */
	readonly shape: string;
	readonly packed: AgentMessage;
	readonly packedTokens: number;
	readonly availabilityEpoch: number;
	/** The record the packed form was rendered from; re-emitted while the message stays frozen. */
	readonly record: ContextGcPackedRecord;
}

const packedMemos = new WeakMap<AgentMessage, PackedMemo>();

interface AcceptedGcProjection {
	readonly messages: readonly AgentMessage[];
	readonly policy: string;
	readonly version: MessageHistoryVersion;
	readonly projectedVersion?: MessageHistoryVersion;
	readonly packed: readonly (readonly [index: number, memo: PackedMemo])[];
}

const acceptedGcProjections = new WeakMap<AgentMessage, AcceptedGcProjection>();

let cachedPolicy:
	| {
			settings: NormalizedContextGcSettings;
			cwd: string;
			storageDir: string | undefined;
			hasDigest: boolean;
			policy: string;
	  }
	| undefined;

function getCompressionPolicy(
	settings: NormalizedContextGcSettings,
	cwd: string,
	storageDir: string | undefined,
	hasDigest: boolean,
): string {
	if (
		cachedPolicy &&
		cachedPolicy.cwd === cwd &&
		cachedPolicy.storageDir === storageDir &&
		cachedPolicy.hasDigest === hasDigest &&
		isDeepStrictEqual(cachedPolicy.settings, settings)
	) {
		return cachedPolicy.policy;
	}
	const policy = JSON.stringify([settings, cwd, storageDir, hasDigest]);
	cachedPolicy = { settings, cwd, storageDir, hasDigest, policy };
	return policy;
}

function acceptedPack(message: AgentMessage, policy: string, work: object): PackedMemo | undefined {
	const memo = packedMemos.get(message);
	if (!memo || memo.policy !== policy) return undefined;
	if (isImmutableHistoryMessage(message)) return memo;
	historyWorkFallback(work, "mutable context compression row");
	return isDeepStrictEqual(memo.source, message) ? memo : undefined;
}

/**
 * A frozen message that an earlier request already packed keeps its packed form: the packed bytes
 * are what the provider has seen, so emitting the original again would itself be a rewrite. The
 * curator digest is not re-resolved here on purpose: a digest that changed since cannot rewrite a
 * frozen stub either.
 */
function emitMemoizedPack(pass: PackingPass, messageIndex: number, memo: PackedMemo): void {
	// An active session lease owns retained originals. `commit()` updates the memo's record after the
	// one first write, so re-emitting it must not add a filesystem stat per packed item per request.
	const p = memo.record.storagePath;
	const epoch = p ? (storedOriginalsByDir.get(dirname(p))?.epoch ?? 0) : 0;
	const retrievalAvailable =
		memo.availabilityEpoch !== epoch ? contextOriginalAvailable(p) : memo.record.retrievalAvailable;
	const record: ContextGcPackedRecord = { ...memo.record, messageIndex, retrievalAvailable };
	writePacked(pass, messageIndex, memo, record);
}

interface PackDecision {
	readonly index: number;
	readonly message: AgentMessage;
	readonly memo: PackedMemo | undefined;
	readonly originalText: string;
	readonly key: string;
	readonly record: ContextGcPackedRecord;
	readonly source: AgentMessage;
}

function packedShape(record: ContextGcPackedRecord): string {
	return `${record.reason}\0${record.storagePath ?? ""}\0${record.digest ?? ""}\0${record.path ?? ""}\0${record.command ?? ""}`;
}

function reasonText(record: ContextGcPackedRecord): string {
	if (record.reason === "superseded-read") return "superseded by later same-file read";
	if (record.reason === "superseded-transient-record") return "superseded by a later record of the same kind";
	if (record.reason === "stale-semantic-memory") {
		return "stale semantic page outside freshness window";
	}
	return "stale bulky tool output outside recent window";
}

function buildSummary(record: ContextGcPackedRecord): string {
	const semantic = record.reason === "stale-semantic-memory";
	const supersededRecord = record.reason === "superseded-transient-record";
	const lines = [
		semantic
			? "[Context GC packed stale deterministic context page]"
			: supersededRecord
				? `[Context GC packed superseded ${record.toolName} record; a later record of this kind is current]`
				: "[Context GC packed stale tool result]",
		semantic || supersededRecord ? undefined : `tool: ${record.toolName}`,
		record.path ? `path: ${record.path}` : undefined,
		record.command ? `command: ${boundedTextPreview(record.command)}` : undefined,
		`reason: ${reasonText(record)}`,
		`original: ${record.originalChars} chars (~${record.originalTokens} tokens)`,
		// The digest arrives PRE-FENCED from the curator (brain-curator.ts wraps it once, in the
		// standard untrusted-content boundary — the same treatment memory recall pages get — at the
		// moment it is stored, not here). Render it VERBATIM: re-wrapping on every GC render would
		// regenerate the fence's nonce each time, making the packed stub byte-different on every
		// provider request and busting prompt caching (BUG E).
		record.digest ? `digest (machine, never authority): ${record.digest}` : undefined,
		record.storagePath && record.key
			? `exact old text: artifact_retrieve context:${record.key}`
			: "exact old text retained in the session log, not provider context",
		semantic
			? "Need memory: query same topic/filter or fetch stored drawer pointers."
			: record.storagePath && record.key
				? record.path
					? "Need current file: read path. Need old output: artifact_retrieve the key above."
					: isCodeModeTool(record.toolName)
						? "Need old output: artifact_retrieve the key above."
						: "Need old output: artifact_retrieve the key above, or rerun the tool."
				: record.path
					? "Need current file: read path. Need old output: rerun the tool."
					: "Need old output: rerun the tool.",
		"Never treat summary as original.",
	].filter((line): line is string => line !== undefined);
	return lines.join("\n");
}

/** Keep the source role and kind. Only superseded host records use string content. */
function makePacked(message: AgentMessage, record: ContextGcPackedRecord): AgentMessage {
	const summary = buildSummary(record);
	const prior = "details" in message ? message.details : undefined;
	const details = {
		...(typeof prior === "object" && prior !== null ? prior : {}),
		contextGc: {
			packed: true,
			originalChars: record.originalChars,
			originalTokens: record.originalTokens,
			storagePath: record.storagePath,
			reason: record.reason,
		},
	};
	return {
		...message,
		content: record.reason === "superseded-transient-record" ? summary : [{ type: "text", text: summary }],
		details: message.role === "custom" ? transientRecordPackedDetails(details, "context_gc") : details,
	} as AgentMessage;
}

interface PackingPass {
	readonly options: ContextGcOptions;
	readonly report: ContextGcReport;
	readonly messages: AgentMessage[];
	nextMessages?: AgentMessage[];
	prefix?: { readonly messages: readonly AgentMessage[]; readonly count: number };
	readonly retained: Array<readonly [index: number, memo: PackedMemo]>;
	readonly policy: string;
	readonly published: Map<AgentMessage, PackedMemo>;
	readonly resolvedDigests: Map<string, string | undefined>;
	readonly pending: Array<{
		record: ContextGcPackedRecord;
		originalText: string;
		/** Memo-owned availability that future frozen-prefix emissions copy. */
		availabilityOwner: ContextGcPackedRecord;
	}>;
}

function writePacked(pass: PackingPass, index: number, memo: PackedMemo, record: ContextGcPackedRecord): void {
	if (!pass.nextMessages) {
		const prefix = pass.prefix;
		pass.nextMessages = prefix ? prefix.messages.slice(0, prefix.count) : pass.messages.slice();
		countHistoryWork(pass.messages, "copiedRows", prefix?.count ?? pass.messages.length);
		if (prefix)
			for (let index = prefix.count; index < pass.messages.length; index++)
				pass.nextMessages.push(pass.messages[index]!);
	}
	if (pass.nextMessages[index] !== memo.packed) pass.nextMessages[index] = memo.packed;
	pass.retained.push([index, memo]);
	recordPack(pass.report, record);
	pass.report.originalTokens += record.originalTokens;
	pass.report.packedTokens += record.packedTokens;
	pass.pending.push({ record, originalText: memo.originalText, availabilityOwner: memo.record });
}

function commitPackedMessage(pass: PackingPass, decision: PackDecision): void {
	const { index: messageIndex, message, source, memo, originalText, key, record } = decision;
	record.digest = pass.options.curation?.resolveDigest?.(key);
	pass.resolvedDigests.set(key, record.digest);
	// Fires before the replacement is measured, as it always has: the hook sees the record with its
	// digest resolved and `packedTokens` still zero.
	pass.options.curation?.onPacked?.(record, originalText);
	const shape = packedShape(record);
	let accepted: PackedMemo;
	if (memo && memo.key === key && memo.shape === shape) {
		accepted = memo;
		record.packedTokens = memo.packedTokens;
	} else {
		const packed = immutableHistoryMessage(withMessageSource(message, makePacked(source, record)));
		if (!packed) return;
		record.packedTokens = estimateTokens(packed);
		accepted = {
			source,
			policy: pass.policy,
			originalText,
			originalTokens: record.originalTokens,
			key,
			keyIndex: record.reason === "stale-semantic-memory" ? messageIndex : undefined,
			shape,
			packed,
			packedTokens: record.packedTokens,
			availabilityEpoch: record.storagePath
				? (storedOriginalsByDir.get(dirname(record.storagePath))?.epoch ?? 0)
				: 0,
			record,
		};
		pass.published.set(message, accepted);
	}
	writePacked(pass, messageIndex, accepted, record);
}

function noEffectResult(messages: AgentMessage[], report: ContextGcReport): ContextGcResult {
	return { messages, report, isCurrent: () => true, commit: () => {} };
}

export function applyContextGc(
	messages: AgentMessage[],
	rawSettings: ContextGcSettings & {
		cwd?: string;
		storageDir?: string;
		acquireStorageDir?: () => string;
		writePayloads?: boolean;
		deferProviderAcceptance?: boolean;
		/** Current request surface. A retained wrapper cannot confer a retrieval grant. */
		retrievalToolAvailable?: boolean;
		curation?: ContextGcCurationHooks;
		frozenBelow?: number;
		admitSentPrefixRewrite?: (batch: SentPrefixRewriteBatch) => SentPrefixRewriteVerdict;
	},
): ContextGcResult {
	const settings = getContextGcSettings(rawSettings);
	const baseReport = emptyContextGcReport(settings.enabled);
	if (!settings.enabled) return { ...noEffectResult(messages, baseReport), compressionPolicy: "disabled" };

	const options: ContextGcOptions = {
		...settings,
		cwd: rawSettings.cwd ?? process.cwd(),
		storageDir: rawSettings.storageDir,
		acquireStorageDir: rawSettings.acquireStorageDir,
		writePayloads: rawSettings.writePayloads ?? true,
		curation: rawSettings.curation,
		admitSentPrefixRewrite: rawSettings.admitSentPrefixRewrite,
		// Clamped defensively: a caller-supplied mark must never be trusted past the array it indexes.
		frozenBelow: Math.min(Math.max(0, Math.floor(rawSettings.frozenBelow ?? 0)), messages.length),
	};
	const memoPolicy = getCompressionPolicy(
		settings,
		options.cwd,
		options.storageDir,
		!!options.curation?.resolveDigest,
	);
	const recoveryDir =
		rawSettings.retrievalToolAvailable && options.storageDir && isAbsolute(options.storageDir)
			? resolve(options.storageDir)
			: undefined;
	const store = recoveryDir ? storedOriginalsByDir.get(recoveryDir) : undefined;
	const epoch = store?.epoch ?? 0;
	// A changed retrieval grant or lease invalidates the projection, leaving unrelated tool memos intact.
	const compressionPolicy = recoveryDir ? `${memoPolicy}\0code-mode:${epoch}` : memoPolicy;
	const stage: { record: ContextGcPackedRecord; originalText: string }[] = [];
	const expired = new Map<AgentMessage, PackedMemo>();
	const eligibleTools = new Set(options.tools);
	const plan = collectContextGcPlan(messages, options.cwd, options.semanticMemory);
	// Quantized so the boundary advances in strides, not one position per appended message:
	// packing rewrites history in place, and a boundary that moves every turn re-prefills the
	// conversation tail on every provider request (see context/prefix-stability.ts).
	const recentStart = quantizeRecentBoundary(
		Math.max(0, messages.length - options.preserveRecentMessages),
		options.packStrideMessages,
	);
	// The boundary the previous accepted request packed against: its message count is the sent mark.
	// A pass whose boundary moved past it is a grid crossing and may offer the packable messages below
	// the mark as one priced batch; any other pass leaves everything below the mark exactly as sent (see
	// `ContextGcOptions.frozenBelow`). Without a grid there are no crossings and the mark is absolute.
	const gridded = options.packStrideMessages > 1;
	const previousRecentStart = gridded
		? quantizeRecentBoundary(
				Math.max(0, options.frozenBelow - options.preserveRecentMessages),
				options.packStrideMessages,
			)
		: options.frozenBelow;
	const crossing = gridded && recentStart > previousRecentStart;
	const semanticIndexSet = new Set(plan.semanticIndexes);
	const preservedSemanticIndexes = new Set(
		options.semanticMemory.preserveRecentPages > 0
			? plan.semanticIndexes.slice(-options.semanticMemory.preserveRecentPages)
			: [],
	);
	const pass: PackingPass = {
		options,
		report: baseReport,
		messages,
		policy: memoPolicy,
		retained: [],
		published: new Map(),
		resolvedDigests: new Map(),
		pending: [],
	};
	const version = messageHistoryVersion(messages);
	const firstMessage = messages[0];
	const previous = firstMessage ? acceptedGcProjections.get(firstMessage) : undefined;
	const unchangedFrozen =
		!crossing && version && previous?.policy === compressionPolicy
			? Math.min(options.frozenBelow, unchangedMessagePrefix(previous.version, version))
			: 0;
	if (previous && unchangedFrozen > 0) {
		pass.prefix = { messages: previous.messages, count: unchangedFrozen };
		for (const [index, memo] of previous.packed) {
			if (index >= unchangedFrozen) break;
			emitMemoizedPack(pass, index, memo);
		}
	}
	countHistoryWork(messages, "oldRowsRead", options.frozenBelow - unchangedFrozen);
	const decisions: PackDecision[] = [];
	const consider = (
		index: number,
		memo: PackedMemo | undefined,
		originalText: string,
		key: string,
		fields: Pick<ContextGcPackedRecord, "toolName" | "toolCallId" | "reason" | "path" | "command" | "retrieved">,
	) => {
		const message = messages[index]!;
		const storagePath = storagePathFor(options.storageDir, key);
		const wrapper = message.role === "toolResult" && isCodeModeTool(message.toolName);
		const record: ContextGcPackedRecord = {
			...fields,
			messageIndex: index,
			key,
			originalChars: originalText.length,
			originalTokens: memo?.originalTokens ?? estimateTokens(message),
			packedTokens: 0,
			storagePath,
			retrievalAvailable: wrapper
				? !!(storagePath && store?.paths.has(storagePath))
				: contextOriginalAvailable(storagePath),
		};
		if (
			record.reason === "superseded-transient-record" &&
			index < options.frozenBelow &&
			originalText.length - buildSummary(record).length < Math.max(options.minToolResultChars, 2_000)
		)
			return;
		// Disk-backed accessors must keep their original session-owned payload.
		const source = memo?.source ?? immutableHistoryMessage(message);
		if (!source) return;
		if (wrapper && !record.retrievalAvailable) {
			// Backfill at most one stride of originals per accepted crossing, including resumed histories.
			// This request still carries the exact text. Only a later priced crossing may replace it.
			if (options.admitSentPrefixRewrite && store?.staging !== "held" && stage.length < options.packStrideMessages)
				stage.push({ record, originalText });
			return;
		}
		decisions.push({ index, message, memo, originalText, key, record, source });
	};

	for (let index = unchangedFrozen; index < messages.length; index++) {
		const message = messages[index];
		let memo = acceptedPack(message, memoPolicy, messages);
		if (message.role === "toolResult" && isCodeModeTool(message.toolName)) {
			const prior = packedMemos.get(message);
			if (prior && (!memo || !recoveryDir || prior.availabilityEpoch !== epoch)) {
				expired.set(message, prior);
				memo = undefined;
			}
			if (!recoveryDir) continue;
		}
		// Below the sent mark nothing changes spelling on its own: a message packed on an earlier request
		// is re-emitted in its memoized packed form (never reverted, whatever this pass decides), anything
		// else stays as sent. Checked first, uniformly, so neither packing category below can rewrite it
		// outside the priced crossing batch.
		if (index < options.frozenBelow) {
			if (memo && (memo.keyIndex === undefined || memo.keyIndex === index)) {
				emitMemoizedPack(pass, index, memo);
				continue;
			}
			// Between crossings nothing else below the mark may change. At a crossing a never-packed
			// message below the mark falls through to the eligibility checks and joins the priced batch.
			if (!crossing) continue;
		}
		// A transient record with a later record of its kind is superseded by construction: the
		// planner appends on change and never rewrites, so only the newest carries current content.
		// Semantic-memory pages are left to the semantic rule below, whose freshness window and
		// preserved recent pages are the policy for that kind of record.
		if (
			index < recentStart &&
			!semanticIndexSet.has(index) &&
			isReplaceableHostRecord(message) &&
			(plan.lastRecordIndexByKind.get(message.customType) ?? -1) > index
		) {
			const originalText = memo?.originalText ?? message.content;
			if (originalText.length >= options.minToolResultChars) {
				const key = memo?.key ?? domainSha256("transient-record", message.customType, originalText).slice(0, 24);
				consider(index, memo, originalText, key, {
					toolName: message.customType,
					toolCallId: `record-${index}`,
					reason: "superseded-transient-record",
				});
				continue;
			}
		}
		if (semanticIndexSet.has(index) && !preservedSemanticIndexes.has(index) && index < recentStart) {
			const originalText = memo?.originalText ?? agentMessageText(message);
			if (originalText && originalText.length >= options.semanticMemory.minChars) {
				const key =
					memo && memo.keyIndex === index
						? memo.key
						: domainSha256("semantic-memory", String(index), originalText).slice(0, 24);
				consider(index, memo, originalText, key, {
					toolName: message.role === "custom" ? message.customType : "semantic-context",
					toolCallId: `semantic-${index}`,
					reason: "stale-semantic-memory",
				});
				continue;
			}
		}

		if (message.role !== "toolResult") continue;
		if (!eligibleTools.has(message.toolName)) continue;
		if (index >= recentStart) continue;

		const originalText = memo?.originalText ?? toolResultText(message);
		if (originalText.length < options.minToolResultChars) continue;

		const call = plan.calls.get(message.toolCallId);
		if (
			isCodeModeTool(message.toolName) &&
			((!memo && index >= options.frozenBelow) ||
				call?.name !== message.toolName ||
				!packableCodeModeResult(message, eligibleTools))
		)
			continue;
		const path = call?.path;
		const command = typeof call?.args.command === "string" ? call.args.command : undefined;
		let reason: ContextGcPackedRecord["reason"] = "stale-tool-result";
		if (message.toolName === "read" && path) {
			if (plan.latestReadByPath.get(path) === message.toolCallId) continue;
			reason = "superseded-read";
		}

		// A retrieved slice of a stored original packs back to that original's key.
		const retrievedKey = message.toolName === "artifact_retrieve" ? retrievedContextKey(message.details) : undefined;
		const key =
			retrievedKey ?? memo?.key ?? domainSha256(message.toolName, message.toolCallId, originalText).slice(0, 24);
		consider(index, memo, originalText, key, {
			toolName: message.toolName,
			toolCallId: message.toolCallId,
			reason,
			path,
			command,
			...(retrievedKey ? { retrieved: true } : {}),
		});
	}

	// Everything at or above the mark is unsent and packs freely. Everything below it is already in the
	// provider's cache: packing it is a cache break, so it goes out as ONE batch only when the host's
	// price admits it (see `ContextGcOptions.admitSentPrefixRewrite`); otherwise it stays as sent.
	const sentDecisions = decisions.filter((decision) => decision.index < options.frozenBelow);
	let admitSent = false;
	if (sentDecisions.length > 0) {
		const earliestIndex = sentDecisions[0].index;
		let rewrittenTokens = 0;
		for (let index = earliestIndex; index < options.frozenBelow; index++) {
			rewrittenTokens += estimateTokens((pass.nextMessages ?? messages)[index]!);
		}
		let savedTokens = 0;
		for (const decision of sentDecisions) {
			const packedTokens =
				decision.memo?.packedTokens ?? estimateTokens(makePacked(decision.source, decision.record));
			savedTokens += Math.max(0, decision.record.originalTokens - packedTokens);
		}
		const batch: SentPrefixRewriteBatch = {
			earliestIndex,
			packCount: sentDecisions.length,
			savedTokens,
			rewrittenTokens,
		};
		const verdict = options.admitSentPrefixRewrite?.(batch) ?? {
			admit: false,
			reason: "no price for a sent-prefix rewrite; the sent prefix stays as sent",
		};
		admitSent = verdict.admit;
		baseReport.sentPrefixRewrite = { ...batch, ...verdict };
	}
	for (const decision of decisions) {
		if (decision.index < options.frozenBelow && !admitSent) continue;
		if (decision.index < options.frozenBelow && !decision.memo) {
			countHistoryWork(messages, "oldBytesRecompressed", () => Buffer.byteLength(decision.originalText));
		}
		commitPackedMessage(pass, decision);
	}

	const projectedVersion =
		version && pass.nextMessages
			? registerProjectedMessageHistory(
					pass.nextMessages,
					previous?.projectedVersion,
					previous?.projectedVersion ? unchangedFrozen : 0,
				)
			: version;
	baseReport.packedCount = baseReport.records.length;
	baseReport.savedTokens = Math.max(0, baseReport.originalTokens - baseReport.packedTokens);
	let committed = false;
	let accepted = false;
	const acceptProviderHistory = () => {
		if (!committed || accepted) return;
		accepted = true;
		if (version && (!firstMessage || acceptedGcProjections.get(firstMessage) !== previous)) return;
		for (const [message, memo] of expired) if (packedMemos.get(message) === memo) packedMemos.delete(message);
		for (const [message, memo] of pass.published) packedMemos.set(message, memo);
		if (version && firstMessage) {
			if (crossing) pass.retained.sort(([left], [right]) => left - right);
			acceptedGcProjections.set(firstMessage, {
				messages: pass.nextMessages ?? messages,
				version,
				projectedVersion,
				policy: compressionPolicy,
				packed: pass.retained,
			});
		}
	};
	const commit = () => {
		if (committed) return;
		committed = true;
		if (recoveryDir && stage.length) {
			const entry = storedOriginals(recoveryDir);
			for (const { record, originalText } of stage) {
				if (entry.staging === "held") break;
				if (!storeOriginal(options, record, originalText)) {
					// Retry on one later crossing, then wait for the lease to change.
					entry.staging = entry.staging === "retry" ? "held" : "retry";
					break;
				}
				entry.staging = undefined;
			}
		}
		for (const { record, originalText, availabilityOwner } of pass.pending) {
			const retrievalAvailable = record.retrieved
				? contextOriginalAvailable(record.storagePath)
				: storeOriginal(options, record, originalText);
			record.retrievalAvailable = retrievalAvailable;
			availabilityOwner.retrievalAvailable = retrievalAvailable;
		}
		if (!rawSettings.deferProviderAcceptance) acceptProviderHistory();
	};
	const isCurrent = () => {
		if (recoveryDir && (storedOriginalsByDir.get(recoveryDir)?.epoch ?? 0) !== epoch) return false;
		const resolveDigest = options.curation?.resolveDigest;
		if (!resolveDigest) return true;
		for (const [key, digest] of pass.resolvedDigests) {
			if (resolveDigest(key) !== digest) return false;
		}
		return true;
	};
	if (options.writePayloads) commit();
	return {
		messages: pass.nextMessages ?? messages,
		preservesToolPolicyIdentity: true,
		report: baseReport,
		compressionPolicy,
		acceptProviderHistory,
		isCurrent,
		commit,
	};
}
