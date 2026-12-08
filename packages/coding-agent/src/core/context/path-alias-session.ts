import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { countHistoryWork, inheritHistoryWork } from "@caupulican/pi-ai/history-work";
import { isLiteralCommittedToolReceipt } from "../../kernel/committed-tool-receipt.ts";
import { readTransientRecordPayload } from "../../kernel/index.ts";
import { hasLiteralPathEvidence, LegacyPathAliasLegendSanitizer } from "../../kernel/legacy-path-alias-legend.ts";
import {
	createVersionedMessageHistory,
	immutableHistoryMessage,
	isImmutableHistoryMessage,
	type MessageHistoryVersion,
	messageContentEpoch,
	messageHistoryVersion,
	unchangedMessagePrefix,
	withMessageSource,
} from "../../kernel/message-revision.ts";
import { createCustomMessage } from "../../kernel/messages.ts";
import { PrefixFold, PrefixFoldByFirstItem } from "../../kernel/prefix-fold.ts";
import { transientRecordMessageOf } from "../../kernel/transient-records.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { resolvePath } from "../../utils/paths.ts";
import { COMMS_RECORD_VERSION } from "../comms/comms-records.ts";
import {
	PATH_ALIAS_LEGEND_PAUSED_LINE,
	PATH_ALIAS_LEGEND_RESUMED_LINE,
	type PathAliasLegendRecord,
	readPathAliasLegendRecord,
	renderPathAliasLegendFrame,
} from "../comms/host-injection-records.ts";
import {
	buildPathAliasLegendDelta,
	buildResumedPathAliasLegend,
	collectActiveAliasIds,
	collectMessageTexts,
	collectReferencedAliasIds,
	collectWireTexts,
	displayPath,
	emptyPathAliasTable,
	extendPathAliasTable,
	hasPathSeparator,
	MAX_RESERVED_TOKENS,
	PATH_ALIAS_LEGEND_CUSTOM_TYPE,
	type PathAliasTable,
	rewriteAgentMessagesWith,
	rewriteText,
} from "./path-alias-table.ts";
import {
	createSqlitePathAliasStore,
	openPathAliasStoreReadOnly,
	type SqlitePathAliasRow,
	type SqlitePathAliasStore,
} from "./sqlite-runtime-index.ts";

const RESERVED_TOKENS_KEY = "reserved_alias_tokens";
const EXCLUDES_LOCAL_SHELL_KEY = "excludes_local_shell";
const SCANNED_PERSIST_INTERVAL_MS = 5_000;
const TABLE_CWD_KEY = "table_cwd";
const MAX_RETAINED_WORKER_STATES = 64;

interface PathAliasRecord {
	/** Posix absolute (or drive-style) path — the durable, cwd-independent identity. */
	absolute: string;
	id: string;
}

/**
 * PREFIX-STABILITY INVARIANT: every provider request re-sends the whole conversation, and the
 * provider serves it from a cache keyed by the longest byte-identical prefix. So the projection
 * this runtime produces must be APPEND-ONLY across requests — request N+1 reproduces request N's
 * bytes for everything already sent, and only appends. Two rules enforce that here:
 *
 * - a text span keeps the spelling it was FIRST sent with ({@link PathAliasRuntime.renderFrozen}),
 *   even after a later turn mints an alias that would also match it. Retro-rewriting already-sent
 *   history moves bytes deep inside the cached prefix and forces a full re-prefill of the
 *   conversation;
 * - the legend never retracts a line: a legend record, once in the history, stays there, and a
 *   later record only adds the lines of aliases that became visible since.
 *
 * VISIBILITY RULE: a legend record lists the aliases the model can see on this request's wire and
 * no committed record lists - ids referenced by the rendered messages, the request's transients and
 * the text the kernel and a host projection carry around them (the failure ledger, a turn view).
 * An alias the model can no longer see gets no line: a projection that sends only the running turn
 * (continuous chat) would otherwise re-send every alias minted in the session at every turn. Tool
 * arguments never depend on the legend: the tool wrapper expands any minted alias against the full
 * table (`wrapToolWithPathAliasExpansion`), so the rule is a model-visibility concern only.
 */
/** Legend bytes below which the budget never pauses minting (a table this small cannot be the cost). */
const LEGEND_BUDGET_FLOOR_CHARS = 4096;
/**
 * The legend may cost up to this multiple of what the aliases saved before minting pauses. One:
 * a legend line that saves less than it costs is a loss the rest of the session keeps paying
 * (measured live: 315 lines minted from directory listings that nothing ever mentioned).
 */
const LEGEND_BUDGET_MARGIN = 1;

export interface PathAliasSyncResult {
	/** Text substitution preserves tool positions, call IDs, error flags and prior enforcement annotations. */
	preservesToolPolicyIdentity?: true;
	/** False when any message row identity changed relative to the input array (`rewritten !== input`). */
	preservesOriginalIdentity?: boolean;
	messages: AgentMessage[];
	/** Verify advertised aliases against the live table and the cwd this projection used. */
	verifyPathAliases?: (entries: readonly { id: string; path: string }[]) => boolean;
	/**
	 * The cumulative delta legend record for one request: the aliases the model can see on the wire (these rendered messages,
	 * plus the request's other `visibleMessages` and `visibleTexts`) that no legend record in the synced history, or on the
	 * wire, lists. While alias minting is paused, the first request of the pause carries a pause-only record (no lines); a
	 * request whose history already shows the pause carries nothing more for it, and a delta that lists aliases carries the
	 * pause line itself. When minting resumes while a pause note is on the wire, the record clears it (`resumed`) and lists the
	 * aliases pending on that request. Undefined when every visible alias already has a line and no pause note needs a change.
	 */
	legendFor?(
		visibleMessages: readonly AgentMessage[],
		visibleTexts: readonly string[],
	): PathAliasLegendRecord | undefined;
	/**
	 * The cumulative legend of a carried frame: every alias the frame's texts reference, in the order they were first listed
	 * in this runtime. Its text is append-only (`renderPathAliasLegendFrame`): a frame that lists more aliases starts with the
	 * text of one that listed fewer, so the carried copy stays a byte prefix of every later one. It carries no pause state;
	 * the delta legend does.
	 */
	frameLegend?(frameTexts: readonly string[]): AgentMessage | undefined;
	/** Commit this request's admitted alias table for tool argument expansion on its conversation. */
	commitTable?: () => void;
	/** True while this request's conversation alias custody remains valid and un-evicted. */
	isTableCurrent?: () => boolean;
}

/** Digest identifying one legend content, for the frame legends and the cost count that a re-sent frame legend must not repeat. */
function legendDigest(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/** The text of a legend record: its string content, or the text blocks a carried frame re-sent it as. */
function legendText(message: Extract<AgentMessage, { role: "custom" }>): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** The render fold's state: the output aligned with the messages it covered, and the spellings they froze. */
interface RenderState {
	live: Map<string, string>;
	pinSpellings: Map<string, string>;
	rendered: AgentMessage[];
	rewritten: boolean;
	newPins: Array<readonly [string, string]>;
}

/** The legend fold's state over one history: the lines its records list, and whether a pause note is still on the wire. */
interface LegendHistoryState {
	listed: Set<string>;
	pauseVisible: boolean;
}

/** One durable legend record's reading: the aliases it lists, and the pause state it sets (`paused`) or clears (`resumed`). */
interface LegendRecordState {
	readonly ids: readonly string[];
	readonly paused: boolean;
	readonly resumed: boolean;
}

/**
 * The alias ids of a legend record written before legend records carried `details.record`: its `<id>=<path>`
 * lines. Such records are already in persisted histories and still name what the model can see.
 */
function legacyLegendIds(content: unknown): readonly string[] {
	if (typeof content !== "string") return [];
	const ids: string[] = [];
	// comms-legacy-decoder: legend records persisted before the typed record list their ids only as text lines.
	for (const line of content.split("\n")) {
		const sep = line.indexOf("=");
		if (sep > 0) ids.push(line.slice(0, sep));
	}
	return ids;
}

/** The characters a legend record's pause or resume line takes up in its text (each with the newline that joins it): state, not charged. */
function legendStateChars(record: PathAliasLegendRecord | undefined): number {
	return (
		(record?.paused ? PATH_ALIAS_LEGEND_PAUSED_LINE.length + 1 : 0) +
		(record?.resumed ? PATH_ALIAS_LEGEND_RESUMED_LINE.length + 1 : 0)
	);
}

interface RenderedHistoryOutput {
	readonly inputVersion: MessageHistoryVersion;
	readonly inputLength: number;
	readonly rows: AgentMessage[];
	readonly tableCwd: string;
	readonly epoch: number;
}

interface SyncProjection {
	readonly rewritten: AgentMessage[];
	readonly pauseVisible: boolean;
	readonly paused: boolean;
	readonly requestTable: PathAliasTable;
	readonly requestRenderTable: PathAliasTable;
	readonly baseSupportedIds: ReadonlySet<string> | undefined;
	readonly remainingLegacyEntries: readonly { readonly id: string; readonly path: string }[];
	readonly requestCommitted: ReadonlySet<string>;
	readonly legacyIdsSnapshot: ReadonlySet<string>;
	readonly inputVersion: MessageHistoryVersion | undefined;
	readonly inputLength: number;
	readonly hasAppendContinuity: boolean;
	readonly liveSpellings: ReadonlyMap<string, string> | undefined;
	readonly requestNewPins: ReadonlyArray<readonly [string, string]>;
	readonly pinEndCursor: number;
	readonly visible: ReadonlySet<string>;
	readonly preservesOriginalIdentity: boolean;
}

interface RenderContext {
	readonly table: PathAliasTable;
	readonly legacyIds: ReadonlySet<string>;
	readonly supportedIds: ReadonlySet<string> | undefined;
	readonly state: ConversationAliasState;
	readonly hasAppendContinuity: boolean;
	readonly paused: boolean;
}

interface SyncCacheEntry {
	readonly cwd: string;
	readonly version: MessageHistoryVersion | undefined;
	readonly snapshot: readonly AgentMessage[] | undefined;
	readonly length: number;
	readonly scanned: number;
	readonly borrowHistory: boolean;
	readonly projection: SyncProjection;
}

interface ConversationAliasState {
	readonly key: string;
	readonly isForeground: boolean;
	readonly sanitizer: LegacyPathAliasLegendSanitizer;
	readonly historyLegendFolds: PrefixFoldByFirstItem<AgentMessage, LegendHistoryState>;
	readonly wireLegendFolds: PrefixFoldByFirstItem<AgentMessage, LegendHistoryState>;
	readonly visibleAliasFold: PrefixFoldByFirstItem<AgentMessage, Set<string>>;
	renderFold: PrefixFold<AgentMessage, RenderState>;
	rendered: WeakMap<
		AgentMessage,
		{
			readonly message: AgentMessage;
			readonly spellings: ReadonlyArray<readonly [string, string]>;
			readonly pins: ReadonlyArray<readonly [string, string]>;
			readonly aliasIds: readonly string[];
		}
	>;
	frozenSpellings: Map<string, string>;
	lastPinFoldState: RenderState | undefined;
	committedPinCursor: number;
	lastCommittedVersion: MessageHistoryVersion | undefined;
	lastCommittedLength: number;
	lastCommittedProjection: SyncProjection | undefined;
	renderedOutput: RenderedHistoryOutput | undefined;
	lastSync: SyncCacheEntry | undefined;
}

export class PathAliasRuntime {
	private table: PathAliasTable;
	private retainedPaths?: { table: PathAliasTable; byId: ReadonlyMap<string, string> };
	private readonly isActive?: () => boolean;
	private records: PathAliasRecord[] = [];
	private store: SqlitePathAliasStore | undefined;
	private loaded = false;
	private scanned = new Set<string>();
	private readonly scanFingerprints = new WeakMap<AgentMessage, string>();
	/**
	 * Scanned fingerprints the store does not hold yet, and when they were last persisted.
	 * They are a resume optimization (which messages an earlier process already scanned), so they
	 * do not need to reach disk on every request: persisting per request was one synchronous
	 * journaled SQLite write per provider request -- 37% of host time on Windows in the CI profile.
	 * They land with any alias insert (already a write), at close, and otherwise at most every few
	 * seconds; a lag only means the next process rescans a few more messages, which is idempotent.
	 */
	private pendingScanned: string[] = [];
	private scannedPersistedAt = 0;
	/** Ids ever rendered in a message: whose mentions the legend budget's savings side counts (`getAliasEconomics`). */
	private readonly legendIds = new Set<string>();
	/**
	 * Characters of every distinct legend record seen in a synced history: the legend budget's cost side. A record is
	 * one object per conversation it was sent in, so a line re-sent to another conversation, or again after a
	 * compaction or in a continuous-chat turn, is paid again. A record that lists no alias is not charged, and neither
	 * is the pause or resume line of one that does: those notes describe minting, and a note charged to the budget that
	 * pauses minting would keep minting paused.
	 */
	private emittedLegendChars = 0;
	/**
	 * The aliases a carried frame legend lists, in the order they were first listed. Append-only: an id leaves it only when it
	 * leaves the table. A restarted runtime rebuilds it from the referenced aliases in table order, so its line order can differ
	 * from the live runtime's: at most one head cache miss.
	 */
	private frameLegendOrder: string[] = [];
	/** Digests of every frame legend content this runtime made, so a legend record is recognized as a frame's. */
	private readonly frameLegendDigests = new Set<string>();
	/**
	 * The characters of the frame legend the cost count holds. The frame text is append-only, so its longest version is every
	 * character the frame has ever sent once: a version that only extends it adds its new suffix, and a re-sent one adds nothing.
	 */
	private countedFrameLegendChars = 0;
	/** The alias ids each wire message references, read once per message object. */
	private readonly referencedIds = new WeakMap<AgentMessage, ReadonlySet<string>>();
	/** What each durable legend record says, read once per record object (see {@link LegendRecordState}). */
	private readonly legendRecordStates = new WeakMap<object, LegendRecordState>();
	private legacyLoadedIds = new Set<string>();
	private persistedIds = new Set<string>();
	private readonly acceptedTables = new Map<string, PathAliasTable>();
	private readonly pinnedSpellings = new Map<string, Map<string, string>>();
	private foregroundToken = Symbol("foreground");
	private readonly liveConversationTokens = new Map<string, symbol>();
	private renderContext: RenderContext | undefined;
	/** Mentions per alias id in rendered text, the savings side of the legend budget. */
	private readonly mentionsById = new Map<string, number>();
	private mintingPaused = false;
	private pauseNoticeEmitted = false;
	private foregroundState: ConversationAliasState = this.createConversationState("foreground", true);
	private readonly workerStates = new Map<string, ConversationAliasState>();
	/**
	 * A store that predates reservation persistence (`reservedIds` undefined after load) must have its
	 * whole history scanned for standalone tokens once, since none of its earlier scans were kept.
	 * Once per runtime; afterwards the persisted set carries forward and only new texts are scanned.
	 */
	private reservationHistoryScanned = false;
	private readonly getCwd: () => string;
	private readonly getDatabasePath: () => string;
	private readonly getTurnIndex: () => number;

	/**
	 * Whether a candidate must exist on disk (from the table's cwd) before it is minted. Production
	 * keeps this on: a spelling relative to another root would otherwise become an alias that
	 * resolves to ENOENT. Tests of the table mechanics turn it off to mint synthetic paths.
	 */
	private readonly requireExistingTargets: boolean;

	constructor(
		getCwd: () => string,
		getDatabasePath: () => string,
		getTurnIndex: () => number,
		options?: { requireExistingTargets?: boolean; isActive?: () => boolean },
	) {
		this.getCwd = getCwd;
		this.getDatabasePath = getDatabasePath;
		this.getTurnIndex = getTurnIndex;
		this.requireExistingTargets = options?.requireExistingTargets ?? true;
		this.isActive = options?.isActive;
		this.table = emptyPathAliasTable(".");
	}

	peekTable(conversationKey = "foreground"): PathAliasTable {
		return (
			this.acceptedTables.get(conversationKey) ?? emptyPathAliasTable(this.loaded ? this.table.cwd : this.getCwd())
		);
	}

	peekDisplayTable(): PathAliasTable {
		const accepted = this.acceptedTables.get("foreground");
		if (accepted) return accepted;
		if (!this.loaded) return emptyPathAliasTable(this.getCwd());
		return {
			...this.table,
			entries: this.table.entries.filter((e) => this.persistedIds.has(e.id) && !this.legacyLoadedIds.has(e.id)),
		};
	}

	syncInactive(messages: readonly AgentMessage[], conversationKey = "foreground"): PathAliasSyncResult {
		const isForeground = conversationKey === "foreground";
		const sanitizer = (isForeground ? this.foregroundState : this.getConversationState(conversationKey)).sanitizer;
		const cwd = this.getCwd();
		const out = sanitizer.sanitize(messages, cwd);
		const entries = sanitizer.collectRetainedEntries(out);
		const requestToken = isForeground ? this.foregroundToken : this.liveConversationTokens.get(conversationKey);
		const isTableCurrent = (): boolean =>
			isForeground
				? requestToken === this.foregroundToken
				: requestToken !== undefined && this.liveConversationTokens.get(conversationKey) === requestToken;
		return {
			messages: out,
			preservesToolPolicyIdentity: true,
			preservesOriginalIdentity: out === messages,
			isTableCurrent,
			commitTable: () => {
				if (!isTableCurrent())
					throw new Error(`Committed path alias table for ${conversationKey} is no longer current`);
				if (entries.length > 0) {
					const prev = this.acceptedTables.get(conversationKey);
					if (!prev || prev.cwd !== cwd || prev.entries !== entries) {
						this.acceptedTables.set(conversationKey, { cwd, entries });
					}
				} else this.acceptedTables.delete(conversationKey);
			},
		};
	}

	evictConversation(conversationKey: string): void {
		if (conversationKey === "foreground") return;
		this.workerStates.delete(conversationKey);
		this.acceptedTables.delete(conversationKey);
		this.pinnedSpellings.delete(conversationKey);
		this.liveConversationTokens.delete(conversationKey);
	}

	sync(
		messages: readonly AgentMessage[],
		borrowHistory = false,
		options?: { readonly conversationKey?: string },
	): PathAliasSyncResult {
		this.ensureLoaded();
		const conversationKey = options?.conversationKey ?? "foreground";
		const isForeground = conversationKey === "foreground";
		const convState = this.getConversationState(conversationKey);
		const cached = convState.lastSync;
		const version = messageHistoryVersion(messages);
		const sameCwd = cached?.cwd === this.table.cwd;
		const shared = sameCwd && cached.version && version ? unchangedMessagePrefix(cached.version, version) : 0;
		if (sameCwd && cached.borrowHistory === borrowHistory && cached.length === messages.length) {
			const exactMatch = version
				? cached.version && shared === messages.length
				: cached.snapshot && this.sameUnversionedSequence(cached.snapshot, messages);
			if (exactMatch) {
				inheritHistoryWork(messages, cached.projection.rewritten);
				return this.buildSyncResult(conversationKey, cached.projection, convState);
			}
		}
		// A candidate id that names a real file or directory under cwd (a literal `p/`
		// tree) must never be assigned, or expansion would redirect real-file references.
		// Every id lives under the literal relative prefix `p/`, so when no `p` entry
		// exists under cwd at all, one stat clears every candidate — a per-candidate stat
		// is a synchronous filesystem roundtrip that hangs large syncs on slow mounts
		// (WSL /mnt drives). When `p` does exist, per-id results are memoized for the sync.
		const pEntryExists = existsSync(join(this.table.cwd, "p"));
		const idTakenMemo = new Map<string, boolean>();
		// Reservations persist with the table whenever they grow, so texts scanned on an earlier
		// request have already reserved every standalone token they carry; only new texts need scanning.
		// Whole-table budget: an alias pays for itself per mention, but the legend is paid per line
		// in every record that carries it. Once the lines cost more than every mention saves, minting
		// stops (existing aliases keep working) until the balance recovers.
		if (isForeground) this.mintingPaused = this.legendCostExceedsSavings();
		const paused = this.mintingPaused;
		const sanitizer = convState.sanitizer;
		const inputMessages = sanitizer.sanitize(messages, this.table.cwd);
		const { listed: requestCommitted, pauseVisible } = this.legendHistory(
			inputMessages,
			convState.historyLegendFolds,
		);
		const legacyIdsSnapshot: ReadonlySet<string> = new Set(this.legacyLoadedIds);
		const scannedFrom = Math.min(shared, cached?.scanned ?? 0);
		const unscanned: AgentMessage[] = [];
		if (!paused) {
			const priorRead = Math.max(0, Math.min(cached?.length ?? 0, messages.length) - scannedFrom);
			countHistoryWork(messages, "oldRowsRead", priorRead);
			for (let index = scannedFrom; index < inputMessages.length; index++) {
				const message = inputMessages[index]!;
				if (message.role === "bashExecution" && message.excludeFromContext) continue;
				if (!this.scanned.has(this.scanFingerprint(message))) unscanned.push(message);
			}
		}
		const textsToScan = collectMessageTexts(unscanned);
		let scanWholeHistoryForReservations = !this.reservationHistoryScanned;
		const reservationTexts =
			scanWholeHistoryForReservations && unscanned.length < inputMessages.length
				? collectMessageTexts(inputMessages)
				: textsToScan;
		this.reservationHistoryScanned = true;
		const existsMemo = new Map<string, boolean>();
		if (textsToScan.length > 0 || reservationTexts.length > 0)
			countHistoryWork(messages, "auditRowsMaterialized", this.table.entries.length);
		const extended = extendPathAliasTable(this.table, textsToScan, {
			reservationTexts,
			...(this.requireExistingTargets
				? {
						candidateExists: (path: string) => {
							if (!existsMemo.has(path))
								existsMemo.set(path, existsSync(toStoredAbsolute(path, this.table.cwd)));
							return existsMemo.get(path)!;
						},
					}
				: {}),
			isIdTaken: (aliasId) => {
				if (!pEntryExists) return false;
				if (!idTakenMemo.has(aliasId)) idTakenMemo.set(aliasId, existsSync(join(this.table.cwd, aliasId)));
				return idTakenMemo.get(aliasId)!;
			},
		});
		if (extended.inserted.length > 0 || extended.table !== this.table) {
			const turn = this.getTurnIndex();
			const rows: SqlitePathAliasRow[] = [];
			for (const entry of extended.inserted) {
				const absolute = toStoredAbsolute(entry.path, this.table.cwd);
				this.records.push({ absolute, id: entry.id });
				rows.push({ fullPath: absolute, aliasId: entry.id, createdAtTurn: turn });
			}
			this.store?.upsertMany(rows);
			const reservationsGrew = (extended.table.reservedIds?.length ?? 0) !== (this.table.reservedIds?.length ?? 0);
			this.table = extended.table;
			if (reservationsGrew) {
				scanWholeHistoryForReservations = false;
				this.store?.setMeta(RESERVED_TOKENS_KEY, JSON.stringify(this.table.reservedIds ?? []));
			}
		}
		// The one-time whole-history scan is recorded even when it reserved nothing, so the next
		// process starts from the persisted set instead of scanning the history again.
		if (scanWholeHistoryForReservations)
			this.store?.setMeta(RESERVED_TOKENS_KEY, JSON.stringify(this.table.reservedIds ?? []));
		if (!paused) {
			for (const message of unscanned) {
				const fingerprint = this.scanFingerprint(message);
				if (this.scanned.has(fingerprint)) continue;
				this.scanned.add(fingerprint);
				this.pendingScanned.push(fingerprint);
			}
		}
		if (
			this.pendingScanned.length > 0 &&
			(extended.inserted.length > 0 || Date.now() - this.scannedPersistedAt >= SCANNED_PERSIST_INTERVAL_MS)
		)
			this.persistScanned();
		const requestTable = this.table;
		let requestRenderTable = requestTable;
		let baseSupportedIds: Set<string> | undefined;
		let remainingLegacyEntries: Array<{ readonly id: string; readonly path: string }> = [];
		if (legacyIdsSnapshot.size > 0) {
			const supportedEntries: Array<{ id: string; path: string }> = [];
			const unsupported: Array<{ readonly id: string; readonly path: string }> = [];
			baseSupportedIds = new Set<string>();
			for (const entry of requestTable.entries) {
				const supported =
					!legacyIdsSnapshot.has(entry.id) ||
					requestCommitted.has(entry.id) ||
					sanitizer.hasLiteralEvidence(entry.path, requestTable.cwd, undefined, messages);
				if (supported) {
					baseSupportedIds.add(entry.id);
					supportedEntries.push(entry);
				} else unsupported.push(entry);
			}
			countHistoryWork(messages, "auditRowsMaterialized", requestTable.entries.length);
			requestRenderTable = { ...requestTable, entries: supportedEntries };
			remainingLegacyEntries = unsupported;
		}
		const hasAppendContinuity =
			convState.lastCommittedVersion !== undefined &&
			convState.lastCommittedLength > 0 &&
			version !== undefined &&
			unchangedMessagePrefix(convState.lastCommittedVersion, version) >= convState.lastCommittedLength;
		const renderCtx: RenderContext = {
			table: requestRenderTable,
			legacyIds: legacyIdsSnapshot,
			supportedIds: baseSupportedIds,
			state: convState,
			hasAppendContinuity,
			paused,
		};
		const [rewritten, requestNewPins, pinEndCursor, liveSpellings] = this.renderFrozen(
			inputMessages,
			borrowHistory && version !== undefined,
			renderCtx,
		);
		const visible = new Set(convState.visibleAliasFold.fold(rewritten));
		const projection: SyncProjection = {
			rewritten,
			pauseVisible,
			paused,
			requestTable,
			requestRenderTable,
			baseSupportedIds,
			remainingLegacyEntries,
			requestCommitted,
			legacyIdsSnapshot,
			inputVersion: version,
			inputLength: messages.length,
			hasAppendContinuity,
			liveSpellings,
			requestNewPins,
			pinEndCursor,
			visible,
			preservesOriginalIdentity: rewritten === messages,
		};
		convState.lastSync = {
			cwd: requestTable.cwd,
			version,
			snapshot: version ? undefined : messages.slice(),
			length: messages.length,
			scanned: paused ? scannedFrom : messages.length,
			borrowHistory,
			projection,
		};
		if (!version) countHistoryWork(messages, "copiedRows", messages.length);
		return this.buildSyncResult(conversationKey, projection, convState);
	}

	private buildSyncResult(
		conversationKey: string,
		projection: SyncProjection,
		convState: ConversationAliasState,
	): PathAliasSyncResult {
		const { rewritten, requestTable, baseSupportedIds, remainingLegacyEntries, requestCommitted } = projection;
		const admittedLegacyIds = baseSupportedIds ? new Set(baseSupportedIds) : undefined;
		let finalActiveTable = projection.requestRenderTable;
		const isForeground = convState.isForeground;
		const requestToken = isForeground ? this.foregroundToken : this.liveConversationTokens.get(conversationKey);
		const isTableCurrent = (): boolean =>
			(isForeground
				? requestToken === this.foregroundToken
				: requestToken !== undefined && this.liveConversationTokens.get(conversationKey) === requestToken) &&
			(!this.loaded || this.table.cwd === requestTable.cwd);
		const admitExtraEvidence = (extraTexts: readonly string[]): PathAliasTable => {
			if (extraTexts.length === 0 || remainingLegacyEntries.length === 0) return finalActiveTable;
			let newlyAdmitted = false;
			for (const entry of remainingLegacyEntries) {
				if (
					!admittedLegacyIds!.has(entry.id) &&
					hasLiteralPathEvidence(extraTexts, entry.path, requestTable.cwd, { countChecksOn: rewritten })
				) {
					admittedLegacyIds!.add(entry.id);
					newlyAdmitted = true;
				}
			}
			if (newlyAdmitted) {
				countHistoryWork(rewritten, "auditRowsMaterialized", requestTable.entries.length);
				finalActiveTable = {
					...requestTable,
					entries: requestTable.entries.filter((entry) => admittedLegacyIds!.has(entry.id)),
				};
			}
			return finalActiveTable;
		};
		let emittedPauseNotice = false;
		return {
			preservesToolPolicyIdentity: true,
			preservesOriginalIdentity: projection.preservesOriginalIdentity,
			messages: rewritten,
			verifyPathAliases: (entries) => this.verifyRetainedPaths(requestTable.cwd, entries),
			legendFor: (visibleMessages, visibleTexts) => {
				// A legend record on the wire (a carried frame legend) lists its lines as the history's own records do.
				const wireLegend = this.legendHistory(visibleMessages, convState.wireLegendFolds);
				const pauseVisible = projection.pauseVisible || wireLegend.pauseVisible;
				if (convState.isForeground && projection.paused && pauseVisible) this.pauseNoticeEmitted = true;
				if (convState.isForeground && !projection.paused) this.pauseNoticeEmitted = false;
				if (convState.isForeground && projection.paused && this.pauseNoticeEmitted) return undefined;
				const ids = new Set(projection.visible);
				for (const message of visibleMessages) for (const id of this.referencedAliasIds(message)) ids.add(id);
				for (const id of collectReferencedAliasIds(visibleTexts)) ids.add(id);
				const onWire = wireLegend.listed;
				const listed = onWire.size === 0 ? requestCommitted : new Set([...requestCommitted, ...onWire]);
				const showPauseNotice = convState.isForeground && projection.paused && !pauseVisible;
				const textsForEvidence = [...visibleTexts, ...visibleMessages.flatMap(collectWireTexts)];
				const activeTable =
					projection.legacyIdsSnapshot.size > 0 ? admitExtraEvidence(textsForEvidence) : finalActiveTable;
				const tableEntries = activeTable.entries.length;
				if (tableEntries > 0) countHistoryWork(rewritten, "auditRowsMaterialized", tableEntries);
				const delta = buildPathAliasLegendDelta(activeTable, ids, listed, { paused: showPauseNotice });
				if (delta?.paused) emittedPauseNotice = true;
				if (projection.paused || !pauseVisible) return delta;
				return buildResumedPathAliasLegend(delta?.entries ?? []);
			},
			frameLegend: (frameTexts) =>
				this.frameLegendMessage(frameTexts, admitExtraEvidence(frameTexts), convState.isForeground),
			isTableCurrent,
			commitTable: () => {
				if (!isTableCurrent())
					throw new Error(`Committed path alias table for ${conversationKey} is no longer current`);
				if (emittedPauseNotice) this.pauseNoticeEmitted = true;
				this.acceptedTables.set(conversationKey, finalActiveTable);
				if (convState.lastCommittedProjection === projection) return;
				if (projection.hasAppendContinuity) {
					if (projection.requestNewPins.length > 0) {
						const target = this.pinnedSpellings.get(conversationKey) ?? new Map<string, string>();
						if (!this.pinnedSpellings.has(conversationKey)) this.pinnedSpellings.set(conversationKey, target);
						for (const [key, spelling] of projection.requestNewPins) target.set(key, spelling);
					}
				} else if (projection.liveSpellings && projection.liveSpellings.size > 0) {
					this.pinnedSpellings.set(conversationKey, new Map(projection.liveSpellings));
				} else this.pinnedSpellings.delete(conversationKey);
				convState.lastCommittedProjection = projection;
				convState.lastCommittedVersion = projection.inputVersion;
				convState.lastCommittedLength = projection.inputLength;
				convState.committedPinCursor = Math.max(convState.committedPinCursor, projection.pinEndCursor);
			},
		};
	}

	private verifyRetainedPaths(cwd: string, entries: readonly { id: string; path: string }[]): boolean {
		if (!this.loaded || this.isActive?.() === false || this.getCwd() !== cwd || this.table.cwd !== cwd) return false;
		if (this.retainedPaths?.table !== this.table)
			this.retainedPaths = { table: this.table, byId: new Map(this.table.entries.map((e) => [e.id, e.path])) };
		return entries.every(({ id, path }) => this.retainedPaths!.byId.get(id) === path);
	}

	/** The alias ids a wire message references (see {@link collectReferencedAliasIds}), read once per message object. */
	private referencedAliasIds(message: AgentMessage): ReadonlySet<string> {
		let ids = this.referencedIds.get(message);
		if (!ids) {
			ids = collectReferencedAliasIds(collectWireTexts(message));
			this.referencedIds.set(message, ids);
		}
		return ids;
	}

	/**
	 * What the legend records in `messages` list, and whether alias minting is paused in them: a pause note (a record with
	 * `paused`) stays on the wire until a clearing record (`resumed`) follows it. A frame record and a plain delta say nothing
	 * about the pause, so they leave it as it was. Read from `details.record`, once per record object.
	 */
	private legendHistory(
		messages: readonly AgentMessage[],
		folds: PrefixFoldByFirstItem<AgentMessage, LegendHistoryState>,
	): { listed: Set<string>; pauseVisible: boolean } {
		const state = folds.fold(messages);
		return { listed: new Set(state.listed), pauseVisible: state.pauseVisible };
	}

	/** One step of the legend fold: a legend record's lines join the listed set, and its pause reading moves the state. */
	private foldLegendRecord(state: LegendHistoryState, message: AgentMessage, countBudget = true): void {
		if (message.role !== "custom" || message.customType !== PATH_ALIAS_LEGEND_CUSTOM_TYPE) return;
		const record = this.legendRecordState(message, countBudget);
		for (const id of record.ids) state.listed.add(id);
		if (record.resumed) state.pauseVisible = false;
		else if (record.paused) state.pauseVisible = true;
	}

	/** One legend record's reading, made once per record object, and charged to the cost side the first time it is read. */
	private legendRecordState(
		message: Extract<AgentMessage, { role: "custom" }>,
		countBudget = true,
	): LegendRecordState {
		let state = this.legendRecordStates.get(message);
		if (!state) {
			const record = readPathAliasLegendRecord(readTransientRecordPayload(message.details));
			state = {
				ids: record ? record.entries.map((entry) => entry.id) : legacyLegendIds(message.content),
				paused: record?.paused === true,
				resumed: record?.resumed === true,
			};
			this.legendRecordStates.set(message, state);
			// A record that lists no alias is a note on minting, and is not charged to the budget that pauses it.
			if (countBudget && state.ids.length > 0) this.countLegendChars(message, record);
		}
		return state;
	}

	/**
	 * Counts a legend record's characters into the cost side, once per record object, except that a frame legend counts only the
	 * characters it adds to the frame: its bytes are paid once from the cached head, and a head that grows by a line pays for that
	 * line alone. Every other legend record counts per object, as a re-appended delta is paid each time it is sent, less the pause
	 * or resume line it carries (see {@link legendStateChars}). Until a frame legend exists, no digest is taken.
	 */
	private countLegendChars(
		message: Extract<AgentMessage, { role: "custom" }>,
		record: PathAliasLegendRecord | undefined,
	): void {
		const text = legendText(message);
		if (this.frameLegendDigests.size > 0 && this.frameLegendDigests.has(legendDigest(text))) {
			if (text.length > this.countedFrameLegendChars) {
				this.emittedLegendChars += text.length - this.countedFrameLegendChars;
				this.countedFrameLegendChars = text.length;
			}
			return;
		}
		this.emittedLegendChars += text.length - legendStateChars(record);
	}

	/**
	 * The cumulative legend of the frame that leads the wire: every alias `frameTexts` reference, listed in the order this runtime
	 * first listed them. The aliases one call adds follow in mint order, and the list only grows at the end, so the frame text is
	 * append-only (`renderPathAliasLegendFrame`). Returned as the record reconciliation would append for it (see
	 * `transientRecordMessageOf`), so the carried copy and any later reconciled copy are byte-identical.
	 */
	private frameLegendMessage(
		frameTexts: readonly string[],
		table: PathAliasTable,
		isForeground = true,
	): AgentMessage | undefined {
		const paths = new Map(table.entries.map((entry) => [entry.id, entry.path] as const));
		const referenced = collectReferencedAliasIds(frameTexts);
		// An id leaves the order only when it leaves the table. `Set.add` keeps an id already listed where it stands.
		const baseOrder = isForeground ? this.frameLegendOrder : [];
		const listed = new Set(baseOrder.filter((id) => paths.has(id)));
		for (const entry of table.entries) if (referenced.has(entry.id)) listed.add(entry.id);
		const order = [...listed];
		if (isForeground) this.frameLegendOrder = order;
		if (order.length === 0) return undefined;
		const entries = order.flatMap((id) => (paths.has(id) ? [{ id, path: paths.get(id)! }] : []));
		const record: PathAliasLegendRecord = {
			v: COMMS_RECORD_VERSION,
			k: "path_alias_legend",
			excludesLocalShell: true,
			entries,
		};
		const content = renderPathAliasLegendFrame(entries);
		// The host transient's timestamp is not part of the record: `transientRecordMessageOf` derives it from the content.
		const hostTransient = createCustomMessage(
			PATH_ALIAS_LEGEND_CUSTOM_TYPE,
			content,
			false,
			{ cumulative: true, record },
			new Date(0).toISOString(),
		);
		const carried = transientRecordMessageOf(hostTransient);
		if (isForeground && carried !== undefined) this.frameLegendDigests.add(legendDigest(content));
		return carried;
	}

	/** The legend budget: the legend characters actually sent against the characters the aliases saved. */
	getAliasEconomics(): { legendChars: number; savedChars: number; paused: boolean } {
		const byId = new Map(this.table.entries.map((entry) => [entry.id, entry] as const));
		let savedChars = 0;
		for (const id of this.legendIds) {
			const entry = byId.get(id);
			if (!entry) continue;
			savedChars += (this.mentionsById.get(id) ?? 0) * Math.max(0, entry.path.length - entry.id.length);
		}
		return { legendChars: this.emittedLegendChars, savedChars, paused: this.mintingPaused };
	}

	private legendCostExceedsSavings(): boolean {
		if (this.emittedLegendChars === 0) return false;
		const economics = this.getAliasEconomics();
		// A floor keeps a young table minting (every alias starts at one mention); above it the
		// legend must have paid for itself or minting stops until the mentions catch up.
		return (
			economics.legendChars > LEGEND_BUDGET_FLOOR_CHARS &&
			economics.legendChars > LEGEND_BUDGET_MARGIN * economics.savedChars
		);
	}

	/**
	 * Render every text span through its frozen spelling, minting one only for spans not yet sent.
	 * Called several times per provider request (preview, projection, commit) and must return the
	 * same bytes each time; it does, because the freeze is resolved before the fresh rewrite.
	 */
	private sameUnversionedSequence(left: readonly AgentMessage[], right: readonly AgentMessage[]): boolean {
		const same = sameMessageSequence(left, right);
		countHistoryWork(right, "oldRowsRead", right.length);
		return same;
	}

	private createConversationState(key: string, isForeground: boolean): ConversationAliasState {
		const newLegendFold = () =>
			new PrefixFoldByFirstItem<AgentMessage, LegendHistoryState>(
				() => ({ listed: new Set(), pauseVisible: false }),
				(acc, message) => this.foldLegendRecord(acc, message, isForeground),
			);
		return {
			key,
			isForeground,
			sanitizer: new LegacyPathAliasLegendSanitizer(),
			historyLegendFolds: newLegendFold(),
			wireLegendFolds: newLegendFold(),
			visibleAliasFold: new PrefixFoldByFirstItem<AgentMessage, Set<string>>(
				() => new Set(),
				(ids, m) => {
					for (const id of this.referencedAliasIds(m)) ids.add(id);
				},
			),
			renderFold: this.createRenderFold(isForeground),
			rendered: new WeakMap(),
			frozenSpellings: new Map(),
			lastPinFoldState: undefined,
			committedPinCursor: 0,
			lastCommittedVersion: undefined,
			lastCommittedLength: 0,
			lastCommittedProjection: undefined,
			renderedOutput: undefined,
			lastSync: undefined,
		};
	}

	private getConversationState(conversationKey: string): ConversationAliasState {
		if (conversationKey === "foreground") return this.foregroundState;
		if (!this.liveConversationTokens.has(conversationKey)) {
			this.liveConversationTokens.set(conversationKey, Symbol(conversationKey));
		}
		const existing = this.workerStates.get(conversationKey);
		if (existing) {
			this.workerStates.delete(conversationKey);
			this.workerStates.set(conversationKey, existing);
			return existing;
		}
		while (this.workerStates.size >= MAX_RETAINED_WORKER_STATES) {
			const oldest = this.workerStates.keys().next().value;
			if (oldest === undefined) break;
			// Evict only the heavyweight render/fold cache; keep acceptedTables and live tokens pinned until retirement.
			this.workerStates.delete(oldest);
		}
		const state = this.createConversationState(conversationKey, false);
		this.workerStates.set(conversationKey, state);
		return state;
	}

	private createRenderFold(isForeground: boolean): PrefixFold<AgentMessage, RenderState> {
		return new PrefixFold<AgentMessage, RenderState>(
			() => ({ live: new Map(), pinSpellings: new Map(), rendered: [], rewritten: false, newPins: [] }),
			(state, message) => this.renderMessage(state, message, isForeground),
		);
	}

	/**
	 * One step of the render fold. A fresh fold reads the frozen spellings of the last render, so a diverged history keeps the
	 * bytes it already sent; the spellings of this render become the frozen ones once it returns.
	 */
	private renderMessage(state: RenderState, message: AgentMessage, isForeground: boolean): void {
		// Host records pass through untouched. The legend defines the aliases: rewriting its own
		// text turned every alias display back into an alias. Every other host record (memory
		// evidence, goal context, skill context, the failure ledger) is sent raw as a fresh
		// transient before any alias pass and becomes durable afterwards; rendering it then changed
		// the bytes of an already-sent message (a skill record's base path, measured live), which
		// broke the cached prefix and disengaged the delta path on the very next request.
		// A submitted completion report names the exact unchecked files the owner will review.
		if (
			message.role === "custom" ||
			(message.role === "bashExecution" && message.excludeFromContext) ||
			isLiteralCommittedToolReceipt(message)
		) {
			state.rendered.push(message);
			return;
		}
		const owner = this.renderContext?.state ?? this.foregroundState;
		const memo = owner.rendered.get(message);
		if (memo) {
			// Its spellings stay live for any later message that repeats one of its spans.
			for (const [key, spelling] of memo.spellings) state.live.set(key, spelling);
			for (const [key, spelling] of memo.pins) {
				state.pinSpellings.set(key, spelling);
				state.newPins.push([key, spelling]);
			}
			state.rendered.push(memo.message);
			state.rewritten ||= memo.message !== message;
			return;
		}
		const spellings: Array<readonly [string, string]> = [];
		const pins: Array<readonly [string, string]> = [];
		const renderTable = this.renderContext?.table ?? this.table;
		const legacyIds = this.renderContext?.legacyIds ?? this.legacyLoadedIds;
		const pinnedSpellings = this.pinnedSpellings.get(owner.key);
		const paused = this.renderContext?.paused === true;
		const [rewritten] = rewriteAgentMessagesWith([message], (text) => {
			const key = createHash("sha256").update(text).digest("hex");
			const frozen = state.live.get(key) ?? owner.frozenSpellings.get(key) ?? pinnedSpellings?.get(key);
			const spelling = frozen ?? (paused ? text : rewriteText(renderTable, text));
			state.live.set(key, spelling);
			spellings.push([key, spelling]);
			if (spelling !== text || hasPathSeparator(text)) {
				state.pinSpellings.set(key, spelling);
				state.newPins.push([key, spelling]);
				pins.push([key, spelling]);
			}
			return spelling;
		});
		const output =
			rewritten !== message && isImmutableHistoryMessage(message)
				? (immutableHistoryMessage(withMessageSource(message, rewritten!)) ?? rewritten!)
				: rewritten!;
		const supportedIds = this.renderContext?.supportedIds;
		const aliasIds = [...collectActiveAliasIds(collectMessageTexts([output]))].filter(
			(id) => !legacyIds.has(id) || supportedIds?.has(id),
		);
		if (isForeground && !paused) {
			for (const id of aliasIds) {
				this.legendIds.add(id);
				this.mentionsById.set(id, (this.mentionsById.get(id) ?? 0) + 1);
			}
		}
		owner.rendered.set(message, { message: output, spellings, pins, aliasIds });
		state.rendered.push(output);
		state.rewritten ||= output !== message;
	}

	private renderFrozen(
		messages: readonly AgentMessage[],
		borrowHistory: boolean,
		context: RenderContext,
	): readonly [
		AgentMessage[],
		ReadonlyArray<readonly [string, string]>,
		number,
		ReadonlyMap<string, string> | undefined,
	] {
		const { state: convState } = context;
		this.renderContext = context;
		let state: RenderState;
		try {
			state = convState.renderFold.fold(messages);
		} finally {
			this.renderContext = undefined;
		}
		convState.frozenSpellings = state.live;
		const liveSpellings = context.hasAppendContinuity ? undefined : new Map(state.pinSpellings);
		if (state !== convState.lastPinFoldState) {
			convState.lastPinFoldState = state;
			convState.committedPinCursor = 0;
		}
		const newPins = state.newPins.slice(convState.committedPinCursor);
		const pinEndCursor = state.newPins.length;
		if (borrowHistory && !state.rewritten) {
			convState.renderedOutput = undefined;
			return [messages as AgentMessage[], newPins, pinEndCursor, liveSpellings];
		}
		const inputVersion = borrowHistory ? messageHistoryVersion(messages) : undefined;
		if (inputVersion === undefined) {
			// The caller keeps the array it is handed (the sync result), so the fold's own output is never shared out.
			convState.renderedOutput = undefined;
			countHistoryWork(messages, "copiedRows", state.rendered.length);
			return [state.rendered.slice(), newPins, pinEndCursor, liveSpellings];
		}
		const prev = convState.renderedOutput;
		const epoch = messageContentEpoch();
		const canExtend =
			prev !== undefined &&
			prev.tableCwd === this.table.cwd &&
			prev.epoch === epoch &&
			prev.rows.length === prev.inputLength &&
			unchangedMessagePrefix(prev.inputVersion, inputVersion) >= prev.inputLength &&
			state.rendered.length >= prev.inputLength;
		const saveOutput = (rows: AgentMessage[]) => {
			convState.renderedOutput = {
				inputVersion,
				inputLength: messages.length,
				rows,
				tableCwd: this.table.cwd,
				epoch,
			};
			return rows;
		};
		if (canExtend && prev) {
			const appendedCount = state.rendered.length - prev.inputLength;
			for (let i = prev.inputLength; i < state.rendered.length; i++) prev.rows.push(state.rendered[i]!);
			countHistoryWork(messages, "copiedRows", appendedCount);
			inheritHistoryWork(messages, prev.rows);
			return [saveOutput(prev.rows), newPins, pinEndCursor, liveSpellings];
		}
		let firstChanged = state.rendered.length;
		let scannedCount = 0;
		for (let index = 0; index < state.rendered.length; index++) {
			scannedCount++;
			if (state.rendered[index] !== messages[index]) {
				firstChanged = index;
				break;
			}
		}
		if (prev) countHistoryWork(messages, "oldRowsRead", Math.min(scannedCount, prev.inputLength));
		const rows = createVersionedMessageHistory(state.rendered, { version: inputVersion, prefix: firstChanged });
		countHistoryWork(messages, "copiedRows", rows.length);
		inheritHistoryWork(messages, rows);
		return [saveOutput(rows), newPins, pinEndCursor, liveSpellings];
	}

	private persistScanned(): void {
		if (this.pendingScanned.length === 0 || !this.store) return;
		this.store.insertScanned(this.pendingScanned);
		this.pendingScanned = [];
		this.scannedPersistedAt = Date.now();
	}

	close(): void {
		let failure: { error: unknown } | undefined;
		try {
			this.persistScanned();
		} catch (error) {
			failure = { error };
		}
		try {
			this.store?.close();
		} catch (error) {
			if (failure) throw new AggregateError([failure.error, error], "Path alias persistence and close failed");
			throw error;
		}
		this.store = undefined;
		this.records = [];
		this.retainedPaths = undefined;
		this.loaded = false;
		this.mintingPaused = false;
		this.pauseNoticeEmitted = false;
		this.resetRenderState();
		this.legacyLoadedIds = new Set();
		this.persistedIds = new Set();
		this.reservationHistoryScanned = false;
		this.scanned = new Set();
		this.pendingScanned = [];
		if (failure) throw failure.error;
	}

	private resetRenderState(): void {
		this.foregroundToken = Symbol("foreground");
		this.foregroundState = this.createConversationState("foreground", true);
		this.workerStates.clear();
		this.acceptedTables.clear();
		this.pinnedSpellings.clear();
		this.liveConversationTokens.clear();
		this.renderContext = undefined;
	}

	private ensureLoaded(): void {
		const cwd = this.getCwd();
		if (this.loaded) {
			if (this.table.cwd !== cwd) {
				this.table = this.buildTableForCwd(cwd);
				this.resetRenderState();
			}
			return;
		}
		const databasePath = this.getDatabasePath();
		mkdirSync(dirname(databasePath), { recursive: true });
		this.store = createSqlitePathAliasStore({ databasePath });
		// New rows store absolute paths; legacy rows stored cwd-relative displays and are
		// anchored to the cwd recorded at their creation (falling back to the current one).
		const storedCwd = this.store.getMeta(TABLE_CWD_KEY);
		const reservedTokensMeta = this.store.getMeta(RESERVED_TOKENS_KEY);
		const excludesLocalShellMeta = this.store.getMeta(EXCLUDES_LOCAL_SHELL_KEY);
		// Reservations persisted at all means every earlier scan is already carried forward.
		this.reservationHistoryScanned = reservedTokensMeta !== undefined;
		this.records = this.store.list().map((row) => ({
			absolute: toStoredAbsolute(row.fullPath, storedCwd ?? cwd),
			id: row.aliasId,
		}));
		this.persistedIds = new Set(this.records.map((record) => record.id));
		this.legacyLoadedIds =
			excludesLocalShellMeta !== "1" && this.records.length > 0 ? new Set(this.persistedIds) : new Set();
		if (excludesLocalShellMeta !== "1" && this.records.length === 0)
			this.store.setMeta(EXCLUDES_LOCAL_SHELL_KEY, "1");
		this.table = this.buildTableForCwd(cwd, readReservedTokens(reservedTokensMeta));
		if (!storedCwd) this.store.setMeta(TABLE_CWD_KEY, cwd);
		this.scanned = new Set(this.store.listScanned());
		// The persist interval counts from the load, so the first requests do not each write the mark.
		this.scannedPersistedAt = Date.now();
		this.loaded = true;
	}

	private buildTableForCwd(cwd: string, reservedIds = this.table.reservedIds ?? []): PathAliasTable {
		return {
			cwd,
			entries: this.records.map((record) => ({ id: record.id, path: displayPath(record.absolute, cwd) })),
			reservedIds,
		};
	}

	private scanFingerprint(message: AgentMessage): string {
		let fingerprint = this.scanFingerprints.get(message);
		if (fingerprint === undefined) {
			fingerprint = createHash("sha256")
				.update(JSON.stringify(collectMessageTexts([message])))
				.digest("hex");
			this.scanFingerprints.set(message, fingerprint);
		}
		return fingerprint;
	}
}

/**
 * Read-only counterpart to `ensureLoaded()`: loads the table for a session that is not (and must
 * not become) the live one — HTML export, primarily. Skips both of `ensureLoaded`'s write side
 * effects (the `table_cwd` meta backfill for legacy rows, and `createSqlitePathAliasStore`'s
 * schema-creating open) and never mints or extends — that is `sync()`'s job, and calling it here
 * would write new alias rows to a closed session's store. Returns `undefined` when the database
 * file does not exist (an old/foreign session with no alias table); any other failure to open or
 * read it propagates uncaught.
 */
export function loadPathAliasTableReadOnly(cwd: string, databasePath: string): PathAliasTable | undefined {
	const store = openPathAliasStoreReadOnly({ databasePath });
	if (!store) return undefined;
	try {
		const storedCwd = store.getMeta(TABLE_CWD_KEY);
		return {
			cwd,
			entries: store.list().map((row) => ({
				id: row.aliasId,
				path: displayPath(toStoredAbsolute(row.fullPath, storedCwd ?? cwd), cwd),
			})),
			reservedIds: readReservedTokens(store.getMeta(RESERVED_TOKENS_KEY)),
		};
	} finally {
		store.close();
	}
}

function toStoredAbsolute(path: string, cwd: string): string {
	if (path.startsWith("/") || /^[A-Za-z]:\//.test(path)) return path;
	return resolvePath(path, cwd).replaceAll("\\", "/");
}

function readReservedTokens(raw: string | undefined): string[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		// A legacy meta blob written before the cap existed could exceed it; trim on load
		// (first-come-keep, matching the in-table policy) so it can never grow again.
		return parsed.filter((token) => typeof token === "string").slice(0, MAX_RESERVED_TOKENS);
	} catch {
		return [];
	}
}

/**
 * Cheap same-input check for {@link PathAliasRuntime.sync}'s memo: a per-element reference scan,
 * never a content comparison — content equality is exactly the expensive question `sync` itself
 * answers, so testing it here would just move the cost rather than cut it.
 */
function sameMessageSequence(a: readonly AgentMessage[], b: readonly AgentMessage[]): boolean {
	return a === b || (a.length === b.length && a.every((item, index) => item === b[index]));
}
