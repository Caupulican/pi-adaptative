/**
 * Tool output digesting and packing (Phase 3): "measure -> digest/preview/artifact ->
 * prompt item", per tool-output-artifacts.md's boundary rule. Large raw tool output is
 * captured to an artifact BEFORE truncation, so the artifact holds the exact raw payload;
 * the model only ever sees the bounded preview plus an artifact reference.
 *
 * This module is pure with respect to wiring: it takes an `ArtifactStore` by dependency
 * injection and does not know about sessions, transcripts, or prompt construction. A tool
 * (grep/find) that never passes an `ArtifactStore` gets byte-for-byte its prior behavior --
 * packing is opt-in per call site, not a global switch.
 */

import { harnessLog } from "../../kernel/harness-log.ts";
import { type TruncationOptions, type TruncationResult, truncateMiddle } from "../../kernel/utils/truncate.ts";
import type { ArtifactStore } from "./context-artifacts.ts";

/** Built-ins whose pack-time holder is the tool call id; shared activation and GC lifecycle. */
export const PACKED_TOOL_OUTPUT_TOOLS: ReadonlySet<string> = new Set([
	"grep",
	"find",
	"run_toolkit_script",
	"webfetch",
	"web_search",
]);

export interface PackToolOutputRequest {
	toolName: string;
	command?: string;
	path?: string;
	rawContent: string;
	sessionEntryId?: string;
	/**
	 * Turn number for artifact capture identity. Real session-turn wiring lands in a later
	 * slice; callers that don't track turns yet may pass 0.
	 */
	createdAtTurn?: number;
	/** Whether re-running the same tool call would reproduce this content. Default: true. */
	reproducible?: boolean;
	truncation?: TruncationOptions;
}

export interface PackedToolOutput {
	/**
	 * Bounded preview content -- head and tail with a middle-omission marker. Callers own
	 * per-tool footers and artifact links via `formatArtifactNotice`. An artifact exception
	 * adds one fixed-size loss warning beyond the raw-preview cap so every caller discloses it.
	 */
	content: string;
	truncation: TruncationResult;
	/** Present only if packing succeeded and the artifact is protected from cleanup. */
	artifactId?: string;
	/** Failed optional storage boundary; no raw diagnostics or retrievable artifact are claimed. */
	artifactFailure?: "lookup" | "write" | "reference";
	packed: boolean;
}

/** Footer notice text for a packed artifact, for callers to fold into their own notices. */
export function formatArtifactNotice(artifactId: string): string {
	return `Full output: artifact tool-output:${artifactId}`;
}

/**
 * Measure `request.rawContent`; if it fits within the caps, return it unchanged (small
 * output stays exactly as readable as before this module existed). If it's oversized and
 * an `ArtifactStore` is provided, capture the exact raw payload as an artifact first, then
 * return a head+tail preview so first hits and terminal errors both survive.
 *
 * Fails closed: if the artifact write succeeds but registering `holderId` as a reference
 * fails (`addReference` returns false), the artifact is not claimed in the result at all --
 * the caller falls back to the bounded/truncated content exactly as if no store had been
 * provided, since an unprotected artifact could be cleaned up at any time.
 * A throwing storage boundary likewise retains the preview, with an explicit loss warning.
 * A lazy store source is consulted only when output needs capture; inline output is independent
 * of optional storage availability. This function never retries storage or operation execution.
 */
export function packToolOutput(
	request: PackToolOutputRequest,
	artifactSource: ArtifactStore | (() => ArtifactStore | undefined) | undefined,
	holderId: string,
): PackedToolOutput {
	const truncation = truncateMiddle(request.rawContent, request.truncation);

	if (!truncation.truncated || !artifactSource) {
		return { content: truncation.content, truncation, packed: false };
	}

	let artifactFailure: NonNullable<PackedToolOutput["artifactFailure"]> = "lookup";
	try {
		const artifactStore = typeof artifactSource === "function" ? artifactSource() : artifactSource;
		if (!artifactStore) return { content: truncation.content, truncation, packed: false };
		artifactFailure = "write";
		const { ref } = artifactStore.write({
			kind: "tool_output",
			content: request.rawContent,
			toolName: request.toolName,
			command: request.command,
			path: request.path,
			sessionEntryId: request.sessionEntryId,
			createdAtTurn: request.createdAtTurn ?? 0,
			reproducible: request.reproducible ?? true,
		});

		artifactFailure = "reference";
		if (!artifactStore.addReference(ref.id, holderId)) {
			harnessLog.warn("context", "a tool output artifact was not claimed; its preview is kept", () => ({
				tool: request.toolName,
			}));
			return { content: truncation.content, truncation, packed: false };
		}
		harnessLog.debug("context", "a tool output was packed into an artifact", () => ({
			tool: request.toolName,
			bytes: Buffer.byteLength(request.rawContent, "utf8"),
			truncatedBy: truncation.truncatedBy,
		}));
		return { content: truncation.content, truncation, artifactId: ref.id, packed: true };
	} catch {
		harnessLog.warn("context", "a tool output could not be stored as an artifact; its preview is kept", () => ({
			tool: request.toolName,
			stage: artifactFailure,
		}));
		return {
			content: `${truncation.content}\n\n[Full output unavailable: artifact storage failed. This preview is partial. Do not repeat the operation merely to recover omitted output.]`,
			truncation,
			packed: false,
			artifactFailure,
		};
	}
}

export interface BroadQueryTracker {
	/** Record one more broad occurrence of `key`; returns the cumulative count including this one. */
	recordBroadQuery(key: string): number;
}

export function createInMemoryBroadQueryTracker(): BroadQueryTracker {
	const counts = new Map<string, number>();
	return {
		recordBroadQuery(key: string): number {
			const next = (counts.get(key) ?? 0) + 1;
			counts.set(key, next);
			return next;
		},
	};
}

/** Normalize a search-tool call into a stable repetition key: same query, same broadness. */
export function normalizeBroadQueryKey(input: {
	toolName: string;
	pattern?: string;
	path?: string;
	glob?: string;
}): string {
	return [input.toolName, input.pattern ?? "", input.path ?? "", input.glob ?? ""].join("␟");
}

const REPEATED_BROAD_QUERY_THRESHOLD = 2;

/**
 * When a broad-query condition (match/result limit hit, or byte truncation) repeats for
 * the same normalized query, produce a compact "do not repeat" style note. This is only
 * the Phase 3 signal; the durable invalidation ledger (supersession/expiry rules) is
 * Phase 6 per implementation-phases.md.
 */
export function broadQueryInvalidationNote(
	tracker: BroadQueryTracker | undefined,
	key: string,
	humanQueryDescription: string,
): string | undefined {
	if (!tracker) return undefined;
	const count = tracker.recordBroadQuery(key);
	if (count < REPEATED_BROAD_QUERY_THRESHOLD) return undefined;
	return `MANDATORY: Do not repeat unchanged. ${humanQueryDescription} returned broad/truncated results ${count} times. Narrow path/glob/pattern.`;
}
