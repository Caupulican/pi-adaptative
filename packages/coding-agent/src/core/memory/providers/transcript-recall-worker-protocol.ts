import { isNonNegativeSafeInteger, isNonNullObject, isPositiveSafeInteger } from "../../util/value-guards.ts";
import {
	TRANSCRIPT_LINEAGE_MAX_RANGE_CHECKS,
	TRANSCRIPT_MAX_PARTS_PER_ENTRY,
	type TranscriptCaptureRole,
	type TranscriptCoverage,
	type TranscriptIndexChangeEvent,
	type TranscriptIndexObservation,
	type TranscriptLineage,
	type TranscriptLineageRangeCheck,
	type TranscriptLineageRangeVerdict,
	type TranscriptLineageReader,
	type TranscriptLineageSpansResult,
	type TranscriptLineageVerifyResult,
	type TranscriptReadUnavailableStatus,
	type TranscriptSearchHit,
	type TranscriptSessionSummary,
	type TranscriptSourcePageResult,
	type TranscriptSourceRef,
	type TranscriptSourceSpan,
} from "../transcript-memory-contracts.ts";

export const TRANSCRIPT_RECALL_MAX_QUERY_CHARS = 4_000;
/** Protocol ceiling on hits per query; callers ask for fewer. */
export const TRANSCRIPT_RECALL_MAX_HITS = 20;
export const TRANSCRIPT_RECALL_MAX_SNIPPET_CHARS = 600;
export const TRANSCRIPT_RECALL_MAX_ERROR_CHARS = 500;
/** Protocol ceiling on one source page, in UTF-8 bytes. */
export const TRANSCRIPT_RECALL_MAX_SOURCE_PAGE_BYTES = 16_384;
export const TRANSCRIPT_RECALL_MIN_SOURCE_PAGE_BYTES = 4;
export const TRANSCRIPT_RECALL_MAX_ID_CHARS = 256;
/** The longest path a supported platform accepts (Windows extended-length paths), so no real session path is refused. */
export const TRANSCRIPT_RECALL_MAX_PATH_CHARS = 32_767;

/** Ceiling on sessions in one listing or change event; beyond it the worker answers `unavailable`. */
export const TRANSCRIPT_RECALL_MAX_LISTED_SESSIONS = 50_000;
/** Ceiling on spans in one lineage page. */
export const TRANSCRIPT_RECALL_MAX_LINEAGE_SPANS = 256;

const MAX_TIMESTAMP_CHARS = 128;
const MAX_HANDLE_CHARS = 1_024;
const MAX_SKIP_REASONS = 32;
const MAX_SKIP_REASON_CHARS = 128;
const MAX_PART_INDEX = TRANSCRIPT_MAX_PARTS_PER_ENTRY - 1;

export interface TranscriptRecallInitializeRequest {
	type: "initialize";
	generation: number;
	sessionId: string;
	agentDir: string;
	cwd: string;
	projectId: string;
	/**
	 * The active session's file, so the start scan captures it even when it is stored outside the project's
	 * default session directories. Absent when the host cannot name it.
	 */
	sessionFile?: string;
}

/** Shared cancellation is readable while the worker is executing synchronous local I/O. */
export interface TranscriptRecallReadControl {
	deadlineAt: number;
	cancelled: Int32Array<SharedArrayBuffer>;
}

export interface TranscriptRecallQueryRequest {
	control: TranscriptRecallReadControl;
	type: "query";
	generation: number;
	requestId: number;
	query: string;
	maxResults: number;
	includeAlternateBranches: boolean;
	includeCurrentSession: boolean;
}

export interface TranscriptRecallSourceRequest {
	control: TranscriptRecallReadControl;
	type: "source";
	generation: number;
	requestId: number;
	sessionId: string;
	entryId: string;
	part: number;
	digest: string;
	cursor: number;
	maxBytes: number;
}

export interface TranscriptRecallSessionsRequest {
	control: TranscriptRecallReadControl;
	type: "sessions";
	generation: number;
	requestId: number;
}

export interface TranscriptRecallLineageRequest {
	control: TranscriptRecallReadControl;
	type: "lineage";
	generation: number;
	requestId: number;
	sessionId: string;
	fromIndex: number;
	maxSpans: number;
}

export interface TranscriptRecallVerifyRequest {
	control: TranscriptRecallReadControl;
	type: "verify";
	generation: number;
	requestId: number;
	checks: TranscriptLineageRangeCheck[];
}

export interface TranscriptRecallIngestRequest {
	type: "ingest";
	generation: number;
	sessionId: string;
	sessionFile: string;
	/** True when the session file was rewritten and earlier byte offsets are no longer valid. */
	rewritten: boolean;
	/** The parent's post-order sequence of this ingest in its generation (from 1); answers report the highest received. */
	seq: number;
}

export interface TranscriptRecallShutdownRequest {
	type: "shutdown";
	generation: number;
}

export type TranscriptRecallWorkerRequest =
	| TranscriptRecallInitializeRequest
	| TranscriptRecallQueryRequest
	| TranscriptRecallSourceRequest
	| TranscriptRecallSessionsRequest
	| TranscriptRecallLineageRequest
	| TranscriptRecallVerifyRequest
	| TranscriptRecallIngestRequest
	| TranscriptRecallShutdownRequest;

export interface TranscriptRecallReadyResponse {
	type: "ready";
	generation: number;
	coverage: TranscriptCoverage;
	/** Every indexed session, so a consumer can read what became available. Nothing is invalidated. */
	change?: TranscriptIndexChangeEvent;
}

export interface TranscriptRecallResultResponse {
	type: "result";
	generation: number;
	requestId: number;
	hits: TranscriptSearchHit[];
	observation: TranscriptIndexObservation;
	coverage: TranscriptCoverage;
}

export interface TranscriptRecallSourceResponse {
	type: "source";
	generation: number;
	requestId: number;
	result: TranscriptSourcePageResult;
}

/** A query that threw inside the worker; the worker keeps serving and the caller gets the real cause. */
export interface TranscriptRecallQueryFailedResponse {
	type: "queryFailed";
	generation: number;
	requestId: number;
	error: string;
}

/** A listing and the coverage of the one index state it was taken from. */
export type TranscriptRecallSessionsResult = Awaited<ReturnType<TranscriptLineageReader["listSessions"]>>;

export interface TranscriptRecallSessionsResponse {
	type: "sessions";
	generation: number;
	requestId: number;
	result: TranscriptRecallSessionsResult;
}

export interface TranscriptRecallLineageResponse {
	type: "lineage";
	generation: number;
	requestId: number;
	result: TranscriptLineageSpansResult;
}

export interface TranscriptRecallVerifyResponse {
	type: "verify";
	generation: number;
	requestId: number;
	result: TranscriptLineageVerifyResult;
}

/** A session's new lineage revision and the lowest selected-lineage position its change can have affected. */
export interface TranscriptRecallLineageBump {
	sessionId: string;
	lineageRevision: number;
	lowestChanged: number;
}

export interface TranscriptRecallCoverageResponse {
	type: "coverage";
	generation: number;
	coverage: TranscriptCoverage;
	/** Present when an ingest changed, reloaded or evicted sessions. */
	change?: TranscriptIndexChangeEvent;
	/**
	 * One per invalidated session of `change`, posted before any later answer. A ready response carries none: every
	 * revision of a new generation starts at 0.
	 */
	bumps?: TranscriptRecallLineageBump[];
}

export interface TranscriptRecallFailedResponse {
	type: "failed";
	generation: number;
	error: string;
}

export interface TranscriptRecallStoppedResponse {
	type: "stopped";
	generation: number;
}

export type TranscriptRecallWorkerResponse =
	| TranscriptRecallReadyResponse
	| TranscriptRecallResultResponse
	| TranscriptRecallQueryFailedResponse
	| TranscriptRecallSourceResponse
	| TranscriptRecallSessionsResponse
	| TranscriptRecallLineageResponse
	| TranscriptRecallVerifyResponse
	| TranscriptRecallCoverageResponse
	| TranscriptRecallFailedResponse
	| TranscriptRecallStoppedResponse;

function isBoundedString(value: unknown, maxChars: number): value is string {
	return typeof value === "string" && value.length <= maxChars;
}

function isNonEmptyBoundedString(value: unknown, maxChars: number): value is string {
	return isBoundedString(value, maxChars) && value.length > 0;
}

function isRecallId(value: unknown): value is string {
	return isNonEmptyBoundedString(value, TRANSCRIPT_RECALL_MAX_ID_CHARS);
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

const RANGE_DIGEST = /^[0-9a-f]{32}$/;

/**
 * One well-formed range check: a session id, `fromIndex >= 0`, `count >= 1`, a range end that is still a safe
 * integer, and a fixed-width lowercase hex range digest.
 */
export function isTranscriptRecallRangeCheck(value: unknown): value is TranscriptLineageRangeCheck {
	return (
		isNonNullObject(value) &&
		isRecallId(value.sessionId) &&
		isNonNegativeSafeInteger(value.fromIndex) &&
		isPositiveSafeInteger(value.count) &&
		Number.isSafeInteger(value.fromIndex + value.count) &&
		typeof value.digest === "string" &&
		RANGE_DIGEST.test(value.digest)
	);
}

export function isTranscriptRecallWorkerRequest(value: unknown): value is TranscriptRecallWorkerRequest {
	if (!isNonNullObject(value) || !Number.isSafeInteger(value.generation)) return false;
	switch (value.type) {
		case "shutdown":
			return true;
		case "ingest":
			return (
				isRecallId(value.sessionId) &&
				isNonEmptyBoundedString(value.sessionFile, TRANSCRIPT_RECALL_MAX_PATH_CHARS) &&
				typeof value.rewritten === "boolean" &&
				isPositiveSafeInteger(value.seq)
			);
		case "initialize":
			return (
				isRecallId(value.sessionId) &&
				isNonEmptyBoundedString(value.agentDir, TRANSCRIPT_RECALL_MAX_PATH_CHARS) &&
				isNonEmptyBoundedString(value.cwd, TRANSCRIPT_RECALL_MAX_PATH_CHARS) &&
				isRecallId(value.projectId) &&
				(value.sessionFile === undefined ||
					isNonEmptyBoundedString(value.sessionFile, TRANSCRIPT_RECALL_MAX_PATH_CHARS))
			);
	}
	if (
		!isNonNullObject(value.control) ||
		!Number.isFinite(value.control.deadlineAt) ||
		!(value.control.cancelled instanceof Int32Array) ||
		!(value.control.cancelled.buffer instanceof SharedArrayBuffer) ||
		value.control.cancelled.length !== 1 ||
		!isNonNegativeSafeInteger(value.requestId)
	)
		return false;
	switch (value.type) {
		case "query":
			return (
				isBoundedString(value.query, TRANSCRIPT_RECALL_MAX_QUERY_CHARS) &&
				isIntegerInRange(value.maxResults, 1, TRANSCRIPT_RECALL_MAX_HITS) &&
				typeof value.includeAlternateBranches === "boolean" &&
				typeof value.includeCurrentSession === "boolean"
			);
		case "source":
			return (
				isSourcePart(value) &&
				isNonNegativeSafeInteger(value.cursor) &&
				isIntegerInRange(
					value.maxBytes,
					TRANSCRIPT_RECALL_MIN_SOURCE_PAGE_BYTES,
					TRANSCRIPT_RECALL_MAX_SOURCE_PAGE_BYTES,
				)
			);
		case "sessions":
			return true;
		case "lineage":
			return (
				isRecallId(value.sessionId) &&
				isNonNegativeSafeInteger(value.fromIndex) &&
				isIntegerInRange(value.maxSpans, 1, TRANSCRIPT_RECALL_MAX_LINEAGE_SPANS)
			);
		case "verify":
			return (
				Array.isArray(value.checks) &&
				value.checks.length >= 1 &&
				value.checks.length <= TRANSCRIPT_LINEAGE_MAX_RANGE_CHECKS &&
				value.checks.every(isTranscriptRecallRangeCheck)
			);
		default:
			return false;
	}
}

const CAPTURE_ROLES: ReadonlySet<TranscriptCaptureRole> = new Set(["user", "assistant", "tool_call", "tool_result"]);
const LINEAGES: ReadonlySet<TranscriptLineage> = new Set(["selected", "alternate"]);
const UNAVAILABLE_STATUSES: ReadonlySet<TranscriptReadUnavailableStatus> = new Set([
	"not_found",
	"expired",
	"uncaptured",
	"forbidden",
	"pending",
	"stale_snapshot",
	"unavailable",
]);

function isSourceRef(value: unknown): value is TranscriptSourceRef {
	return isNonNullObject(value) && isRecallId(value.projectId) && isSourcePart(value);
}

function isSourcePart(value: Record<string, unknown>): boolean {
	return (
		isRecallId(value.sessionId) &&
		isRecallId(value.entryId) &&
		isIntegerInRange(value.part, 0, MAX_PART_INDEX) &&
		isRecallId(value.digest)
	);
}

function isSourceSpan(value: unknown): value is TranscriptSourceSpan {
	if (!isNonNullObject(value) || !isSourceRef(value.ref)) return false;
	return (
		typeof value.role === "string" &&
		CAPTURE_ROLES.has(value.role as TranscriptCaptureRole) &&
		typeof value.lineage === "string" &&
		LINEAGES.has(value.lineage as TranscriptLineage) &&
		(value.timestamp === undefined || isBoundedString(value.timestamp, MAX_TIMESTAMP_CHARS)) &&
		(value.toolName === undefined || isBoundedString(value.toolName, TRANSCRIPT_RECALL_MAX_ID_CHARS)) &&
		(value.toolCallId === undefined || isBoundedString(value.toolCallId, TRANSCRIPT_RECALL_MAX_ID_CHARS)) &&
		(value.isError === undefined || typeof value.isError === "boolean") &&
		(value.origin === undefined || value.origin === "host") &&
		isNonNegativeSafeInteger(value.bytes) &&
		isRecallId(value.textDigest)
	);
}

function isObservation(value: unknown): value is TranscriptIndexObservation {
	return (
		isNonNullObject(value) &&
		Number.isSafeInteger(value.generation) &&
		isNonNegativeSafeInteger(value.ingestSeq) &&
		(value.indexRevision === undefined || isNonNegativeSafeInteger(value.indexRevision)) &&
		Array.isArray(value.sessions) &&
		value.sessions.length <= TRANSCRIPT_LINEAGE_MAX_RANGE_CHECKS &&
		value.sessions.every(
			(session) =>
				isNonNullObject(session) &&
				isRecallId(session.sessionId) &&
				isNonNegativeSafeInteger(session.lineageRevision) &&
				isNonNegativeSafeInteger(session.dependsThrough) &&
				(session.captureRevision === undefined || isNonNegativeSafeInteger(session.captureRevision)),
		)
	);
}

function isLineageBumps(value: unknown): boolean {
	return (
		Array.isArray(value) &&
		value.length <= TRANSCRIPT_RECALL_MAX_LISTED_SESSIONS &&
		value.every(
			(bump) =>
				isNonNullObject(bump) &&
				isRecallId(bump.sessionId) &&
				isIntegerInRange(bump.lineageRevision, 1, Number.MAX_SAFE_INTEGER) &&
				isNonNegativeSafeInteger(bump.lowestChanged),
		)
	);
}

function isSearchHit(value: unknown): value is TranscriptSearchHit {
	return (
		isNonNullObject(value) &&
		isSourceSpan(value.span) &&
		typeof value.score === "number" &&
		Number.isFinite(value.score) &&
		isBoundedString(value.snippet, TRANSCRIPT_RECALL_MAX_SNIPPET_CHARS + 6)
	);
}

function isReasonCounts(value: unknown): boolean {
	if (!isNonNullObject(value)) return false;
	const reasons = Object.entries(value);
	return (
		reasons.length <= MAX_SKIP_REASONS &&
		reasons.every(([reason, count]) => reason.length <= MAX_SKIP_REASON_CHARS && isNonNegativeSafeInteger(count))
	);
}

function isLastError(value: unknown): value is NonNullable<TranscriptCoverage["lastError"]> {
	return (
		isNonNullObject(value) &&
		isNonEmptyBoundedString(value.at, MAX_TIMESTAMP_CHARS) &&
		isBoundedString(value.message, TRANSCRIPT_RECALL_MAX_ERROR_CHARS)
	);
}

function isCoverage(value: unknown): value is TranscriptCoverage {
	if (
		!isNonNullObject(value) ||
		!isNonNegativeSafeInteger(value.sessionsEligible) ||
		!isNonNegativeSafeInteger(value.sessionsIndexed) ||
		!isNonNegativeSafeInteger(value.sessionsUnsupported) ||
		!isNonNegativeSafeInteger(value.sessionsSkipped) ||
		!isNonNegativeSafeInteger(value.spansIndexed) ||
		!isNonNegativeSafeInteger(value.spansUncaptured) ||
		!isNonNegativeSafeInteger(value.activeFailures) ||
		typeof value.truncated !== "boolean" ||
		(value.lastError !== undefined && !isLastError(value.lastError)) ||
		(value.lastRecoveryAt !== undefined && !isNonEmptyBoundedString(value.lastRecoveryAt, MAX_TIMESTAMP_CHARS))
	) {
		return false;
	}
	return isReasonCounts(value.skipped) && isReasonCounts(value.unsupported) && isReasonCounts(value.uncaptured);
}

function isIdList(value: unknown): boolean {
	return Array.isArray(value) && value.length <= TRANSCRIPT_RECALL_MAX_LISTED_SESSIONS && value.every(isRecallId);
}

function isIndexChange(value: unknown): value is TranscriptIndexChangeEvent {
	return isNonNullObject(value) && isIdList(value.sessionIds) && isIdList(value.invalidatedSessionIds);
}

function isUnavailable(value: Record<string, unknown>): boolean {
	return (
		typeof value.status === "string" &&
		UNAVAILABLE_STATUSES.has(value.status as TranscriptReadUnavailableStatus) &&
		isBoundedString(value.reason, TRANSCRIPT_RECALL_MAX_ERROR_CHARS) &&
		// The recovery pointer exists only on a stale exact-source answer.
		(value.currentRef === undefined || (value.status === "stale_snapshot" && isSourceRef(value.currentRef)))
	);
}

function isSessionSummary(value: unknown): value is TranscriptSessionSummary {
	return (
		isNonNullObject(value) &&
		isRecallId(value.sessionId) &&
		(value.timestamp === undefined || isBoundedString(value.timestamp, MAX_TIMESTAMP_CHARS)) &&
		typeof value.current === "boolean" &&
		isNonNegativeSafeInteger(value.selectedSpanCount) &&
		isRecallId(value.lineageDigest)
	);
}

const RANGE_VERDICTS: ReadonlySet<TranscriptLineageRangeVerdict> = new Set(["live", "moved", "session_gone"]);

function isReadResult(type: "sessions" | "lineage" | "verify" | "source", value: unknown): boolean {
	if (!isNonNullObject(value)) return false;
	if (value.status !== "ok") return isUnavailable(value);
	switch (type) {
		case "sessions":
			return (
				Array.isArray(value.sessions) &&
				value.sessions.length <= TRANSCRIPT_RECALL_MAX_LISTED_SESSIONS &&
				value.sessions.every(isSessionSummary) &&
				isCoverage(value.coverage)
			);
		case "lineage":
			return (
				isRecallId(value.sessionId) &&
				isRecallId(value.lineageDigest) &&
				isNonNegativeSafeInteger(value.fromIndex) &&
				isNonNegativeSafeInteger(value.total) &&
				Array.isArray(value.spans) &&
				value.spans.length <= TRANSCRIPT_RECALL_MAX_LINEAGE_SPANS &&
				value.spans.every(isSourceSpan) &&
				isObservation(value.observation)
			);
		case "verify":
			return (
				Array.isArray(value.verdicts) &&
				value.verdicts.length <= TRANSCRIPT_LINEAGE_MAX_RANGE_CHECKS &&
				value.verdicts.every(
					(verdict) => typeof verdict === "string" && RANGE_VERDICTS.has(verdict as TranscriptLineageRangeVerdict),
				) &&
				isObservation(value.observation)
			);
		case "source":
			return (
				isSourceSpan(value.span) &&
				isObservation(value.observation) &&
				isBoundedString(value.text, TRANSCRIPT_RECALL_MAX_SOURCE_PAGE_BYTES) &&
				isNonNegativeSafeInteger(value.cursor) &&
				(value.nextCursor === undefined || isNonNegativeSafeInteger(value.nextCursor)) &&
				(value.nextPartHandle === undefined || isBoundedString(value.nextPartHandle, MAX_HANDLE_CHARS))
			);
	}
}

export function isTranscriptRecallWorkerResponse(value: unknown): value is TranscriptRecallWorkerResponse {
	if (!isNonNullObject(value) || !Number.isSafeInteger(value.generation)) return false;
	switch (value.type) {
		case "ready":
		case "coverage":
			return (
				isCoverage(value.coverage) &&
				(value.change === undefined || isIndexChange(value.change)) &&
				(value.type === "ready" || value.bumps === undefined || isLineageBumps(value.bumps))
			);
		case "failed":
			return isBoundedString(value.error, TRANSCRIPT_RECALL_MAX_ERROR_CHARS);
		case "stopped":
			return true;
	}
	if (!isNonNegativeSafeInteger(value.requestId)) return false;
	switch (value.type) {
		case "result":
			return (
				Array.isArray(value.hits) &&
				value.hits.length <= TRANSCRIPT_RECALL_MAX_HITS &&
				value.hits.every(isSearchHit) &&
				isObservation(value.observation) &&
				isCoverage(value.coverage)
			);
		case "queryFailed":
			return isBoundedString(value.error, TRANSCRIPT_RECALL_MAX_ERROR_CHARS);
		case "source":
		case "sessions":
		case "lineage":
		case "verify":
			return isReadResult(value.type, value.result);
		default:
			return false;
	}
}
