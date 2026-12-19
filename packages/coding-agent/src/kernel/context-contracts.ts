/** Pure L0 context, session-standing, notice, tool-output-fidelity, and runtime ports for L2A consumers. */

import type { Api, Model } from "@caupulican/pi-ai";
import { COMMS_RECORD_VERSION } from "./comms-records.ts";
import type { PathAliasLegendEntry, PathAliasLegendRecord } from "./path-alias-legend.ts";
import type { SessionEntry } from "./session/session-entries.ts";
import type { OutputReductionDetails } from "./tool-contracts/output-reduction-types.ts";
import type { TurnOriginRecord } from "./turn-origin-stamp.ts";

export interface SentPrefixRewriteBatchContract {
	earliestIndex: number;
	packCount: number;
	savedTokens: number;
	rewrittenTokens: number;
}

export interface ContextGcReportContract<TRecord = unknown, TVerdict = Record<string, unknown>> {
	enabled: boolean;
	packedCount: number;
	originalTokens: number;
	packedTokens: number;
	savedTokens: number;
	records: TRecord[];
	sentPrefixRewrite?: SentPrefixRewriteBatchContract & TVerdict;
}

type StoredContextOriginalInvalidationListener = (targetDir: string) => void;
const invalidationListeners = new Set<StoredContextOriginalInvalidationListener>();

/** Subscribe `core/context-gc.ts` to invalidations emitted by `core/context/context-store-retention.ts`. */
export function subscribeStoredContextOriginalInvalidation(
	listener: StoredContextOriginalInvalidationListener,
): () => void {
	invalidationListeners.add(listener);
	return () => {
		invalidationListeners.delete(listener);
	};
}

/** Notify registered stored-context-original caches that `targetDir` entries were pruned or released. */
export function emitStoredContextOriginalInvalidation(targetDir: string): void {
	for (const listener of invalidationListeners) listener(targetDir);
}

export type SessionStandingContract =
	| { readonly kind: "root" }
	| { readonly kind: "worker" }
	| { readonly kind: "bot"; readonly agentId: string }
	| { readonly kind: "vehicle" };

export interface MemoryStandingCapabilities {
	readonly readsOwnerMemory: boolean;
	readonly ownsMemoryWrites: boolean;
	readonly ownsHistory: boolean;
}

export interface SessionCapabilitiesContract extends MemoryStandingCapabilities {
	readonly ownsWorkLifecycle: boolean;
}

/** Minimal standing projection consumed by L2A (`ownsWorkLifecycle` holds only for root sessions). */
export function sessionLifecycleCapabilities(standing: SessionStandingContract): SessionCapabilitiesContract {
	const isRoot = standing.kind === "root";
	return {
		readsOwnerMemory: isRoot,
		ownsMemoryWrites: isRoot,
		ownsHistory: isRoot,
		ownsWorkLifecycle: isRoot,
	};
}

export interface OrdinaryReportingRequirementsContract {
	readonly requirements: readonly { readonly id: string; readonly text: string }[];
	readonly complete: boolean;
	isCurrent(): boolean;
}

export type HarnessNoticeAudienceContract = "owner" | "internal";

export interface HarnessNoticeContract {
	readonly reason: string;
	readonly text: string;
	readonly ownerText?: string;
	readonly evidence?: string;
	readonly audience?: HarnessNoticeAudienceContract;
}

export type WordedNoticeContract = HarnessNoticeContract & { readonly ownerText: string };
export type HarnessNoticeObservationContract =
	| HarnessNoticeContract
	| "clear"
	| { readonly scope: string; readonly state: HarnessNoticeContract | "clear" };

export type ToolOutputReductionReceipt = Pick<
	OutputReductionDetails,
	"inputBytes" | "outputBytes" | "omittedLines" | "rawPath" | "omittedItems" | "clippedStrings"
>;

export interface ToolOutputFidelityContract {
	clipped?: true;
	artifactId?: string;
	artifactIds?: readonly string[];
	outputReduction?: ToolOutputReductionReceipt;
	stderrReduction?: ToolOutputReductionReceipt;
}

export interface WorkerResponseHistoryContract {
	readonly messages: readonly unknown[];
	readonly prefixLen: number;
	readonly [key: string]: unknown;
}

export interface WorkerResponseObservationContract<TSnapshot = unknown, THistory = Record<string, unknown>> {
	readonly agentId: string;
	readonly snapshot: TSnapshot | undefined;
	readonly requestOpenedAt: number | undefined;
	readonly history: THistory;
}

export interface BackgroundToolInvocationObservation {
	readonly toolCallId: string;
	readonly isError: boolean;
	readonly details: unknown;
}

/** Validate and return a version-1 path-alias legend record from `details.record`. */
export function readPathAliasLegendRecord(record: unknown): PathAliasLegendRecord | undefined {
	if (typeof record !== "object" || record === null) return undefined;
	const candidate = record as Partial<Record<keyof PathAliasLegendRecord, unknown>>;
	if (candidate.v !== COMMS_RECORD_VERSION || candidate.k !== "path_alias_legend") return undefined;
	if (candidate.paused !== undefined && typeof candidate.paused !== "boolean") return undefined;
	if (candidate.resumed !== undefined && typeof candidate.resumed !== "boolean") return undefined;
	if (!Array.isArray(candidate.entries)) return undefined;
	const entries: PathAliasLegendEntry[] = [];
	for (const entry of candidate.entries as unknown[]) {
		if (typeof entry !== "object" || entry === null) return undefined;
		const { id, path } = entry as { id?: unknown; path?: unknown };
		if (typeof id !== "string" || typeof path !== "string") return undefined;
		entries.push({ id, path });
	}
	return {
		v: COMMS_RECORD_VERSION,
		k: "path_alias_legend",
		...(typeof candidate.paused === "boolean" ? { paused: candidate.paused } : {}),
		...(typeof candidate.resumed === "boolean" ? { resumed: candidate.resumed } : {}),
		...(candidate.excludesLocalShell === true ? { excludesLocalShell: true as const } : {}),
		entries,
	};
}

export interface NoticeWordsContract {
	readonly notices: {
		readonly knowledgeCollection: {
			readonly sessionSpent: (sentence: string) => string;
			readonly sourceUnpaid: string;
			readonly capReached: string;
			readonly paused: (
				reason: "invalid_settings" | "no_model" | "model_unpriced" | "no_engine",
				sentence: string,
			) => string;
		};
		readonly continuousChatAccountingHeld: (count: number, detail: string) => string;
	};
	readonly knowledgeCommands: {
		readonly memory: {
			readonly repairAccountingCleared: (cleared: number, remaining: number) => string;
			readonly repairAccountingActiveOwner: (remaining: number) => string;
			readonly repairAccountingNone: string;
		};
	};
}

export interface ContextL2aRuntimePort {
	wordedNotice(
		reason: string,
		line: (words: NoticeWordsContract) => string,
		evidence?: string,
		audience?: HarnessNoticeAudienceContract,
	): WordedNoticeContract;
	getInterfaceText(): NoticeWordsContract;
	entryTurnOrigin(entry: SessionEntry): TurnOriginRecord | undefined;
	isLocalExecutionModel(model: Pick<Model<Api>, "provider" | "baseUrl">): boolean;
	backgroundToolInvocationObservations(
		message: { readonly customType: string; readonly details?: unknown },
		options?: { requireCompleteBatch?: boolean },
	): BackgroundToolInvocationObservation[];
	parseToolOutputFidelity(value: unknown): ToolOutputFidelityContract | undefined;
	toolOutputFidelityFromResult(tool: string, details: unknown): ToolOutputFidelityContract | undefined;
}

let registeredContextPort: ContextL2aRuntimePort | undefined;

/** Register the L3/L4/L5 runtime adapter implementing {@link ContextL2aRuntimePort}. */
export function registerContextL2aRuntimePort(port: ContextL2aRuntimePort): void {
	registeredContextPort = port;
}

export function getContextL2aRuntimePort(): ContextL2aRuntimePort {
	if (!registeredContextPort) {
		throw new Error(
			"Context L2A runtime port is not registered (bind notice/i18n/turn-origin/endpoint/tool-output adapters).",
		);
	}
	return registeredContextPort;
}
