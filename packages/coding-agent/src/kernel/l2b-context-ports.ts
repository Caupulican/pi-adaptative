/** Structural Layer 0 ports and contracts replacing L2B -> L2A context/memory/learning type edges. Implementations remain in L2A (`core/context`, `core/memory`, `core/learning`). */

import type { MemoryStandingCapabilities as MemoryStanding } from "./context-contracts.ts";
import {
	CONTINUOUS_CHAT_DATE_TOOL_NAME,
	CONTINUOUS_CHAT_NAVIGATION_TOOL_NAMES,
	CONTINUOUS_CHAT_ZOOM_TOOL_NAME,
	WORKER_MEMORY_BROKER_TOOL_NAMES,
	WORKER_MEMORY_READ_TOOL_NAME,
} from "./tool-contracts/tool-names.ts";
import type { AgentToolErrorKind, AgentToolResult } from "./types.ts";

export {
	CONTINUOUS_CHAT_DATE_TOOL_NAME,
	CONTINUOUS_CHAT_NAVIGATION_TOOL_NAMES,
	CONTINUOUS_CHAT_ZOOM_TOOL_NAME,
	type MemoryStanding,
	WORKER_MEMORY_BROKER_TOOL_NAMES,
	WORKER_MEMORY_READ_TOOL_NAME,
};

/**
 * The error kind of a typed history refusal, for the root tool and the worker's `memory_read` alike. A `pending`
 * read did not run to completion (the index is still starting), so it is a tool failure, which the shared
 * not-ready class admits once unchanged; every other typed refusal is the completed answer for that request or
 * handle, delivered verbatim, and repeating it unchanged cannot change it.
 */
export function historyRefusalKind(status: string): AgentToolErrorKind {
	return status === "pending" ? "tool_failure" : "operation_outcome";
}

export function reasonSentence(reason: string): string {
	const text = reason.trim();
	if (text === "") return text;
	const capitalised = `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
	return /[.!?]$/.test(capitalised) ? capitalised : `${capitalised}.`;
}

export interface MemoryReadSourceReference {
	readonly kind: "transcript" | "summary" | "knowledge" | "managed" | "icm";
	readonly ref: string;
	readonly revision: string;
}

export interface MemoryReadReceipt {
	readonly id: string;
	readonly kind: "search" | "source" | "navigation";
	readonly sources: readonly MemoryReadSourceReference[];
	readonly textDigest: string;
	readonly complete: boolean;
	readonly disposition: "read" | "refused" | "unavailable";
	/** Source/policy freshness only; later receiving-request capacity revisions do not invalidate evidence. */
	isCurrent(): boolean;
	/** Caller supplies its reserved revalidation deadline. Does not issue a new evidence receipt. */
	revalidate(options: WorkerMemoryReadOptions): Promise<boolean>;
}

export interface WorkerMemoryReadOptions {
	readonly signal?: AbortSignal;
	readonly deadlineAt?: number;
	/** Host-only restriction; ordinary callers retain their existing provider behavior. */
	readonly admission?: "native-only";
	/** Maximum decoded image bytes admitted by navigation; zero retains descriptors without loading images. */
	readonly maxImageBytes?: number;
	readonly observe?: (receipt: MemoryReadReceipt) => void;
}

/**
 * One worker source read's answer: the page or expansion text, or a typed refusal (`memory_source_<status>: ...`)
 * that the worker sees verbatim, exact-source pointers included, exactly as the root sees its history refusals.
 */
export type WorkerMemorySourceAnswer = { ok: true; text: string } | { ok: false; status: string; text: string };

export interface WorkerMemoryBrokerRef {
	projectKnowledge?(budget: unknown): unknown;
	read(query: string, options?: WorkerMemoryReadOptions): Promise<string>;
	readSource(ref: string, cursor?: number, options?: WorkerMemoryReadOptions): Promise<WorkerMemorySourceAnswer>;
	navigate(
		tool: (typeof CONTINUOUS_CHAT_NAVIGATION_TOOL_NAMES)[number],
		args: unknown,
		signal?: AbortSignal,
		options?: WorkerMemoryReadOptions,
	): Promise<AgentToolResult<Record<string, unknown>>>;
}

export type ContextArtifactKind =
	| "tool_output"
	| "image"
	| "file_snapshot"
	| "test_output"
	| "diff"
	| "transcript_slice";

export interface ContextArtifactRef {
	id: string;
	kind: ContextArtifactKind;
	storagePath?: string;
	sessionEntryId?: string;
	toolName?: string;
	command?: string;
	path?: string;
	byteLength: number;
	lineCount?: number;
	createdAtTurn: number;
	reproducible: boolean;
}

export interface ArtifactWriteRequest {
	kind: ContextArtifactKind;
	content: string;
	toolName?: string;
	command?: string;
	path?: string;
	sessionEntryId?: string;
	createdAtTurn: number;
	reproducible: boolean;
}

export interface ArtifactRecord {
	ref: ContextArtifactRef;
	content: string;
}

export interface ArtifactReadOptions {
	/** Hard payload byte limit, enforced before allocating or reading payload contents. */
	maxBytes: number;
}

/** Unavailable preserves read/corruption failures; it is not evidence of absence. */
export type MissingArtifactReason = "not_found" | "cleaned_up" | "unavailable";

export interface MissingArtifactMarker {
	id: string;
	missing: true;
	reason: MissingArtifactReason;
}

export function isMissingArtifactMarker(value: ArtifactRecord | MissingArtifactMarker): value is MissingArtifactMarker {
	return (value as MissingArtifactMarker).missing === true;
}

type ArtifactRefVisitor = (id: string, ref: ContextArtifactRef | undefined) => void;

export interface ArtifactStore {
	write(request: ArtifactWriteRequest): ArtifactRecord;
	read(id: string, options?: ArtifactReadOptions): ArtifactRecord | MissingArtifactMarker;
	readRef(id: string): ContextArtifactRef | undefined;
	visitRefs?(ids: ReadonlySet<string>, visit: ArtifactRefVisitor): void;
	has(id: string): boolean;
	addReference(id: string, holderId: string): boolean;
	removeReference(id: string, holderId: string): boolean;
	referenceCount(id: string): number;
	cleanup(): string[];
}

/** Narrow read port over `core/learning/owner-evidence-ledger.ts`. */
export interface OwnerEvidenceLedgerRef {
	sourceOfEntry(entryId: string): string | undefined;
}

export function servesLaneMemoryFor(standing: Pick<MemoryStanding, "ownsHistory" | "readsOwnerMemory">): boolean {
	return standing.ownsHistory || standing.readsOwnerMemory;
}
