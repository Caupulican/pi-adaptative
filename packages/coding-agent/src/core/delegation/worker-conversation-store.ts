import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AssistantMessageDiagnostic, Message, Usage } from "@caupulican/pi-ai";
import {
	type CompactionPreparation,
	type CompactionResult,
	createDeterministicCompaction,
	estimateCharacterTokens,
	estimateContextTokens,
	prepareCompaction,
} from "../../kernel/compaction/compaction.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { ProviderRequestSnapshotContext } from "../../kernel/index.ts";
import {
	type CustomMessage,
	convertToLlm,
	isCoreConversationMessageRole,
	isWireNativeAgentMessageRole,
} from "../../kernel/messages.ts";
import { cloneResumeContext } from "../../kernel/session/agent-identity.ts";
import { indexSessionLifecycle, type SessionLifecycleToolResult } from "../../kernel/session/lifecycle-ledger.ts";
import { compactToolResultDetailsForRetention } from "../../kernel/session/message-retention.ts";
import type { SessionStorageRoots } from "../../kernel/session/session-bundle-paths.ts";
import {
	withSessionFileMutation,
	withWorkerTranscriptContinuation,
} from "../../kernel/session/session-file-admission.ts";
import { stringifySessionJson } from "../../kernel/session/session-json.ts";
import {
	assertValidSessionId,
	MAX_SESSION_ENTRY_VISIT_COUNT,
	type ReadonlySessionManager,
	type SessionContext,
	SessionManager,
	type SessionRequestSnapshotInput,
} from "../../kernel/session/session-manager.ts";
import {
	assertExactConversationMetadata,
	assertExactConversationMetadataValue,
	MAX_WORKER_CONVERSATION_METADATA_BYTES,
	readWorkerConversationMetadata,
	type WorkerConversationMetadata,
	writeWorkerConversationMetadata,
} from "../../kernel/session/worker-conversation-metadata.ts";
import {
	projectEnrollmentKey,
	WORKER_PROJECT_ENROLLMENT_CUSTOM_TYPE,
} from "../../kernel/session/worker-project-enrollment.ts";
import {
	assertWorkerConversationFile,
	matchesWorkerTranscriptLocation,
	workerConversationMetadataFile,
	workerTranscriptLocation,
} from "../../kernel/session/worker-storage-identity.ts";
import type { AgentMessage, AgentMessageOrigin } from "../../kernel/types.ts";
import { addUsage, createEmptyUsage, getSessionEntryUsage } from "../../kernel/usage.ts";
import {
	parseWorkerControlRecord,
	stampWorkerControl,
	type WorkerControlBody,
	type WorkerControlRecord,
	workerControlOf,
} from "../../kernel/worker-control-stamp.ts";
import type { OrchestrationHome } from "../agent-paths.ts";
import { type CompactionToolSurface, compactionToolActivationDetails } from "../compaction/compaction-entry-details.ts";
import {
	type HostEventDeliveryBinding,
	HostEventError,
	type HostEventTranscriptReceipt,
} from "../events/host-event-contract.ts";
import type { HostEventRuntime } from "../events/host-event-runtime.ts";
import { sameAgentResumeIdentity } from "../orchestration/agent-resume.ts";
import {
	usageDeltaFromProviderUsage,
	validateAttemptUsageSnapshot,
	validateProviderUsage,
} from "../orchestration/attempt-usage.ts";
import type {
	AgentBindingContract,
	AgentResumeContext,
	AttemptUsageSnapshot,
	ResourcePointer,
} from "../orchestration/contracts.ts";
import { withSessionBundleAdmission } from "../orchestration/session-bundle-lifecycle.ts";
import {
	acquireSpecialistContext,
	assertSpecialistContextClaim,
	createSpecialistContextOwnership,
	handoffSpecialistContext,
	normalizeSpecialistContextOwnership,
	releaseSpecialistContext,
	type SpecialistContextClaim,
	type SpecialistContextOwner,
	type SpecialistContextOwnership,
} from "../orchestration/specialist-context-ownership.ts";
import { MAX_WORKER_BRIEF_CHARS } from "../orchestration/worker-brief-attachment.ts";
import type { WorkerContextForkReference } from "../orchestration/worker-context-fork-reference.ts";
import { buildRequestSnapshotInput } from "../request-snapshot-fingerprints.ts";
import { boundedRedactedDiagnosticText } from "../security/secret-text.ts";
import { currentSynchronousFileLockScope, withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";
import { readBoundedTextFileSync } from "../util/bounded-file.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import { WeakValueCache } from "../weak-value-cache.ts";
import {
	collectBoundedWorkerClaimChangedFiles,
	MAX_WORKER_CLAIM_CHANGED_FILES,
	MAX_WORKER_CLAIM_TERMINAL_ATTEMPT_ID_CHARS,
} from "./worker-claim.ts";
import {
	openWorkerBirthContext,
	readWorkerBirthView,
	type WorkerContextForkSnapshot,
} from "./worker-context-fork-store.ts";
import {
	advanceWorkerSessionHeadAfterOwnedAppend,
	readWorkerConversationFileRevision,
	sameWorkerConversationFileRevision,
	scanWorkerSessionFile,
	type WorkerConversationFileRevision,
	WorkerConversationOwnershipError,
	type WorkerSessionFileHead,
} from "./worker-conversation-revision.ts";
import {
	bindWorkerMailboxRecord,
	readWorkerMailboxRecord,
	type WorkerMailboxContextReference,
	workerMailboxPath,
} from "./worker-mailbox-record.ts";
import { WorkerRequestPrefix } from "./worker-request-prefix.ts";
import { equalWorkerTranscriptValues } from "./worker-transcript-equality.ts";
import {
	boundedTranscriptJsonBytes,
	projectWorkerAttemptTask,
	projectWorkerTranscriptForInspection,
	reconcileWorkerTaskContext,
	workerRecoveryEntryCharge,
} from "./worker-transcript-projection.ts";
import { type BoundedProviderContext, WorkerTranscriptProviderHistory } from "./worker-transcript-provider-history.ts";
import { encodeWorkerTranscriptReference, parseWorkerTranscriptReference } from "./worker-transcript-reference.ts";

export const WORKER_CHANGED_FILE_CUSTOM_TYPE = "worker-changed-file";
export const EXISTING_WORKER_FILE_LOCK_OPTIONS = Object.freeze({ createParentDirectories: false });
export const WORKER_ATTEMPT_USAGE_BOUNDARY_CUSTOM_TYPE = "worker-attempt-usage-boundary";
const MAX_PERSISTED_WORKER_DIAGNOSTICS = 8;
const MAX_WORKER_CONTROL_ENTRY_PREFIX_BYTES = 16 * 1024;
// Canonical JSON can escape each body code unit into six ASCII bytes; addresses, stamps and the entry frame are bounded.
const MAX_MAILBOX_TRANSCRIPT_ENTRY_BYTES = 6 * MAX_WORKER_BRIEF_CHARS + 64 * 1024;
export const MAX_WORKER_TRANSCRIPT_PAGE_MESSAGES = 64;
export const MAX_WORKER_TRANSCRIPT_PAGE_BYTES = 128 * 1024;

interface WorkerConversationTranscriptPageOptions {
	/** Opaque raw-entry offset returned by the previous page. */
	cursor?: number;
	maxMessages?: number;
	maxBytes?: number;
	/** Removes replay-only signatures before the output budget; raw input remains bounded. */
	projection?: "inspection";
}

interface WorkerConversationTranscriptPage {
	/** Opaque raw-entry offset used for this page; it is not a message count. */
	cursor: number;
	messages: Message[];
	nextCursor?: number;
	/** Messages consumed but not cloned because one message exceeded the complete page byte ceiling. */
	omittedMessages: number;
	/** Exact UTF-8 JSON byte length of `messages`, including array framing. */
	serializedBytes: number;
}

interface WorkerControlTranscriptExpectation {
	messageId: string;
	content: string;
}

interface WorkerControlTranscriptReconciliation {
	delivered: boolean;
	appended: boolean;
}

export interface CreateWorkerConversationOptions {
	agentDir: string;
	/** The parent session's orchestration home: the worker's transcript lives in its bundle there. */
	orchestrationHome: OrchestrationHome;
	parentSessionId: string;
	/** Durable logical identity for the worker/lane. It never becomes a path segment directly. */
	logicalAgentId: string;
	cwd: string;
	orchestrationProfileId?: string;
	modelRef?: string;
	resourceProfileNames: readonly string[];
	contextPointers: readonly ResourcePointer[];
	/** Immutable sanitized parent context captured before this logical agent is admitted. */
	birthContextForkReference?: WorkerContextForkReference;
	projectClaim?: SpecialistContextClaim;
}

export interface OpenWorkerConversationOptions extends WorkerConversationRoots {
	resumeContext: AgentResumeContext;
	expectedLogicalAgentId?: string;
	projectClaim?: SpecialistContextClaim;
}

/** Where a worker conversation's files live: the agent directory and the owning session's orchestration home. */
export type WorkerConversationRoots = SessionStorageRoots;

/** Open options for a registered agent's own transcript: its resume context, checked against its logical identity. */
export function agentConversation(
	roots: WorkerConversationRoots,
	agent: Pick<AgentBindingContract, "agentId" | "contextOrigin" | "resumeContext">,
): OpenWorkerConversationOptions {
	return {
		agentDir: roots.agentDir,
		orchestrationHome: roots.orchestrationHome,
		resumeContext: agent.resumeContext,
		expectedLogicalAgentId: agent.contextOrigin?.logicalAgentId ?? agent.agentId,
	};
}

/**
 * Explicit, token-based retention for a durable worker transcript.
 *
 * This deliberately has no default: the worker model/context policy belongs to orchestration, not
 * the transcript store. Call only at a safe worker turn boundary, after all messages from that turn
 * have been durably committed. The execution controller provides `generateVerifiedCompaction`
 * through the shared model-aware pipeline; this store owns only preparation, append-only apply,
 * and its deterministic verified fallback.
 */
export interface WorkerConversationRetentionPolicy {
	/** Maximum provider-visible context tokens after a checkpoint is applied. */
	maxContextTokens: number;
	/** Shared compaction's retained recent-context target. Must be lower than the maximum. */
	keepRecentTokens: number;
	toolActivationSurface?: CompactionToolSurface;
	/**
	 * Below the maximum, whether an early compaction pays for itself now (the same priced early band
	 * root's session lane has); the history the next request would carry is passed.
	 */
	admitEarlyCompaction?: (contextTokens: number, messages: readonly AgentMessage[]) => boolean;
	/**
	 * Generate a verified shared compaction result. Failures, malformed results, and omitted
	 * generators fall back to `createDeterministicCompaction`; raw transcript entries are never
	 * replaced or removed.
	 */
	generateVerifiedCompaction?: (preparation: CompactionPreparation) => Promise<CompactionResult>;
	/**
	 * Cumulative provider usage spent by the current verified generation if it failed before it
	 * could return a CompactionResult. This usage is attached to the deterministic checkpoint so
	 * recovery never loses rejected-summary spend.
	 */
	getFailedCompactionUsage?: () => Usage | undefined;
}
interface WorkerConversationRetentionOutcome {
	status: "within_limit" | "compacted_verified" | "compacted_deterministic" | "cannot_compact";
	context: SessionContext;
	contextUsage: ReturnType<typeof estimateContextTokens>;
	/** Message-only counts for learning, separate from the full request estimate used for capacity. */
	compacted?: { tokensBefore: number; tokensAfter: number; usage?: Usage };
}

interface WorkerConversationMetadataState {
	logicalAgentId: string;
	parentSessionId?: string;
	birthContextForkReference?: WorkerContextForkReference;
	usageAccountingVersion?: 1;
}

interface WorkerConversationMetadataBinding extends WorkerConversationMetadataState {
	file: string;
	agentDir: string;
	orchestrationHome: OrchestrationHome;
}

interface WorkerConversationCore {
	sessionManager: SessionManager;
	head?: WorkerSessionFileHead;
	metadataRevision?: WorkerConversationFileRevision;
	metadataState?: WorkerConversationMetadataState;
	invalid: boolean;
	generation: number;
	activeTranscriptCursors: number;
	/** Sent-prefix marks carried across this conversation's runs in this process (see `requestPrefix`). */
	requestPrefix?: WorkerRequestPrefix;
	providerHistory?: WorkerTranscriptProviderHistory;
}

export interface WorkerTranscriptCommitCursor {
	readonly kind: "worker-transcript-suffix-v1";
}

interface WorkerTranscriptCommitCursorState {
	core: WorkerConversationCore;
	entryIndex: number;
	generation: number;
	status: "active" | "committed" | "aborted";
	committedSuffix?: WorkerTranscriptMessage[];
}

const workerTranscriptCommitCursorStates = new WeakMap<
	WorkerTranscriptCommitCursor,
	WorkerTranscriptCommitCursorState
>();

interface CachedWorkerConversationCore extends WorkerConversationCore {
	resumeContext: AgentResumeContext;
	metadataFile: string;
	agentDir: string;
	orchestrationHome: OrchestrationHome;
}

type WorkerSessionEntry = ReturnType<SessionManager["getEntries"]>[number];
type WorkerSessionMessage = Extract<WorkerSessionEntry, { type: "message" }>["message"];

/**
 * A worker transcript entry that is genuine conversation content: either an already wire-native
 * `Message`, or a durable custom transient record (the kernel's transient-records.ts - the
 * tool-failure ledger, a verification obligation) that still needs `convertToLlm`'s conversion
 * before it can reach a provider but is nonetheless real, persisted conversation history. See
 * `isCoreConversationMessageRole`'s doc comment (packages/coding-agent/src/kernel/messages.ts) for the full
 * reasoning on why these, and only these, are the roles a worker transcript can legitimately hold.
 */
export type WorkerTranscriptMessage = Message | CustomMessage;

export interface WorkerAttemptTranscriptSnapshot {
	readonly attemptId: string;
	readonly messages: readonly { readonly entryId: string; readonly message: Message }[];
	readonly toolResults: readonly SessionLifecycleToolResult[];
}

function isRawWorkerTranscriptMessage(message: WorkerSessionMessage): message is WorkerTranscriptMessage {
	return isCoreConversationMessageRole(message.role);
}

function rawWorkerTranscriptMessage(entry: Readonly<WorkerSessionEntry>): WorkerTranscriptMessage | undefined {
	if (entry.type !== "message" || !isRawWorkerTranscriptMessage(entry.message)) return undefined;
	return entry.message;
}

/** Object-level wrapper around `isWireNativeAgentMessageRole` (the kernel) so a role check on
 * `message.role` narrows `message` itself - a role-only predicate applied to a property access does
 * not automatically narrow its parent object. Delegates to the same canonical, exhaustively-checked
 * logic; adds no role list of its own. */
function isWireNativeWorkerTranscriptMessage(message: WorkerTranscriptMessage): message is Message {
	return isWireNativeAgentMessageRole(message.role);
}

function visitWorkerSessionEntries(
	sessionManager: Pick<ReadonlySessionManager, "visitEntries">,
	startIndex: number,
	endIndex: number,
	visitor: (entry: Readonly<WorkerSessionEntry>, index: number, persistedBytes?: number) => void,
): void {
	let cursor = startIndex;
	while (cursor < endIndex) {
		cursor = sessionManager.visitEntries(cursor, Math.min(MAX_SESSION_ENTRY_VISIT_COUNT, endIndex - cursor), visitor);
	}
}

function assertLinearWorkerSession(sessionManager: SessionManager): void {
	const ids = new Set<string>();
	let previousId: string | null = null;
	visitWorkerSessionEntries(sessionManager, 0, sessionManager.getEntryCount(), (entry) => {
		if (
			typeof entry.id !== "string" ||
			!entry.id ||
			entry.id.length > 128 ||
			ids.has(entry.id) ||
			entry.parentId !== previousId
		) {
			throw new WorkerConversationOwnershipError("Worker conversation entries are not one linear chain.");
		}
		ids.add(entry.id);
		previousId = entry.id;
	});
}

function assertWorkerConversationOpenRevision(
	file: string,
	expectedRevision: WorkerConversationFileRevision,
	errorMessage: string,
): void {
	if (!sameWorkerConversationFileRevision(expectedRevision, readWorkerConversationFileRevision(file))) {
		throw new WorkerConversationOwnershipError(errorMessage);
	}
}

function assertWorkerSessionHeadContent(
	expected: WorkerSessionFileHead,
	actual: WorkerSessionFileHead,
	errorMessage: string,
): void {
	if (
		expected.revision.dev !== actual.revision.dev ||
		expected.revision.ino !== actual.revision.ino ||
		expected.headerDigest !== actual.headerDigest ||
		expected.entryDigest !== actual.entryDigest ||
		expected.entryCount !== actual.entryCount
	) {
		throw new WorkerConversationOwnershipError(errorMessage);
	}
}

/**
 * The mailbox message id a transcript user message carries: the typed record its entry names, else, for an entry
 * persisted before entries named it, the id in the rendered `[Worker control ...]` header.
 */
function workerControlMessageId(entry: Readonly<{ workerControl?: unknown }>, content: string): string | undefined {
	const record = parseWorkerControlRecord(entry.workerControl);
	if (record) return record.k === "task" || record.k === "host_event" ? undefined : record.id;
	// comms-legacy-decoder: an entry persisted before entries carried `workerControl` names its mailbox message only in the rendered header.
	return /^\[Worker control (worker-message-[^\]\s]+)(?: [^\]]+)?\]\n/.exec(content)?.[1];
}

/**
 * Whether an oversized entry (read by its raw JSON prefix, never loaded) is the transcript copy of mailbox message
 * `messageId`: its typed record sits first on the serialized entry, ahead of the message content.
 */
function coldWorkerControlPrefixContains(sessionManager: SessionManager, entryId: string, messageId: string): boolean {
	const rawPrefix = sessionManager.readEntryJsonPrefix(entryId, MAX_WORKER_CONTROL_ENTRY_PREFIX_BYTES);
	if (rawPrefix === undefined) return false;
	const typed = `"timestamp":"`;
	const at = rawPrefix.indexOf(typed);
	if (at >= 0) {
		const afterTimestamp = rawPrefix.indexOf('",', at + typed.length);
		if (
			afterTimestamp >= 0 &&
			["steer", "follow_up"].some((kind) =>
				rawPrefix.startsWith(`"workerControl":{"v":1,"k":"${kind}","id":"${messageId}"`, afterTimestamp + 2),
			)
		) {
			return true;
		}
	}
	// comms-legacy-decoder: an oversized entry persisted before entries carried `workerControl` starts its content with the header.
	return rawPrefix.includes(`"role":"user","content":"[Worker control ${messageId}`);
}

/** Carries a message's typed worker-control identity onto its persisted copy, which a clone would otherwise drop. */
function carryWorkerControl<T extends AgentMessage>(persisted: T, control: WorkerControlRecord | undefined): T {
	if (control !== undefined && persisted.role === "user") stampWorkerControl(persisted, control);
	return persisted;
}

function workerDiagnosticForPersistence(
	diagnostic: AssistantMessageDiagnostic,
): AssistantMessageDiagnostic | undefined {
	if (!Number.isFinite(diagnostic.timestamp) || diagnostic.timestamp < 0) return undefined;
	const type = boundedRedactedDiagnosticText(diagnostic.type) ?? "provider_diagnostic";
	if (!diagnostic.error) return { type, timestamp: diagnostic.timestamp };
	const name = diagnostic.error.name ? boundedRedactedDiagnosticText(diagnostic.error.name) : undefined;
	const code =
		typeof diagnostic.error.code === "string"
			? boundedRedactedDiagnosticText(diagnostic.error.code)
			: typeof diagnostic.error.code === "number" && Number.isFinite(diagnostic.error.code)
				? diagnostic.error.code
				: undefined;
	return {
		type,
		timestamp: diagnostic.timestamp,
		error: {
			...(name ? { name } : {}),
			message: boundedRedactedDiagnosticText(diagnostic.error.message) ?? "Provider diagnostic unavailable.",
			...(code !== undefined ? { code } : {}),
		},
	};
}

/** Clone a transcript message in its durable JSON shape, regardless of nesting depth. */
function clonePersistableWorkerMessage<T extends WorkerTranscriptMessage>(message: T): T {
	const serialized = stringifySessionJson(message);
	if (serialized === undefined) throw new TypeError("Worker transcript message is not JSON-persistable.");
	return JSON.parse(serialized) as T;
}

/** Apply the canonical JSON, diagnostic, and shared details-retention shape used on session reopen. */
function workerMessageForPersistence(message: WorkerTranscriptMessage): WorkerTranscriptMessage {
	let projected: WorkerTranscriptMessage = message;
	if (message.role === "assistant") {
		const errorMessage =
			message.errorMessage === undefined
				? undefined
				: (boundedRedactedDiagnosticText(message.errorMessage) ?? "Provider request failed.");
		// Later retry/transport diagnostics are the most actionable, so retain the newest bounded suffix.
		const diagnostics = message.diagnostics
			?.slice(-MAX_PERSISTED_WORKER_DIAGNOSTICS)
			.map(workerDiagnosticForPersistence)
			.filter((diagnostic): diagnostic is AssistantMessageDiagnostic => diagnostic !== undefined);
		if (errorMessage !== undefined || diagnostics !== undefined) {
			projected = {
				...message,
				...(errorMessage !== undefined ? { errorMessage } : {}),
				...(diagnostics !== undefined ? { diagnostics } : {}),
			};
		}
	}

	// SessionManager persists messages as JSON. Normalize before both append and comparison so own
	// optional properties with `undefined` values cannot look divergent after the canonical reopen
	// drops them. Real value, ordering, and content differences remain fail-closed.
	const persisted = clonePersistableWorkerMessage(projected);
	compactToolResultDetailsForRetention(persisted);
	return persisted;
}

/**
 * The message as the model emitted it. The agent loop normalizes a tool call's arguments in place after the message ends
 * (a path alias expanded, an argument repaired, a default filled) and keeps what the model wrote in `rawArguments`; whether
 * the transcript copy was written before or after that, it is the same message. The commit check compares the emitted form
 * on both sides, so a host normalization is never read as a divergence, while a change to what the model said still is.
 */
function modelEmittedMessage(message: WorkerTranscriptMessage): WorkerTranscriptMessage {
	if (message.role !== "assistant") return message;
	return {
		...message,
		content: message.content.map((block) => {
			if (block.type !== "toolCall") return block;
			const { rawArguments, repairNotes: _repairNotes, ...call } = block;
			return rawArguments === undefined ? call : { ...call, arguments: rawArguments };
		}),
	};
}

/** The role and, for a host-injected record, its type: enough to say which message two transcripts disagree on, never its text. */
function describeTranscriptMessage(message: WorkerTranscriptMessage): string {
	return message.role === "custom" ? `custom ${message.customType}` : message.role;
}

/** The top-level fields whose values differ between two transcript messages, by name only. */
function differingFields(left: WorkerTranscriptMessage, right: WorkerTranscriptMessage): string {
	const a = left as unknown as Record<string, unknown>;
	const b = right as unknown as Record<string, unknown>;
	const differing = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
		(key) => !equalWorkerTranscriptValues(a[key], b[key]),
	);
	return differing.length > 0 ? differing.join(", ") : "none";
}

function expectedResumeContext(options: CreateWorkerConversationOptions): AgentResumeContext {
	const location = workerTranscriptLocation(options.orchestrationHome, options);
	if (!options.cwd.trim()) throw new TypeError("A worker conversation working directory is required.");
	return {
		provider: "pi",
		...location,
		cwd: resolve(options.cwd),
		...(options.orchestrationProfileId ? { orchestrationProfileId: options.orchestrationProfileId } : {}),
		...(options.modelRef ? { modelRef: options.modelRef } : {}),
		resourceProfileNames: [...options.resourceProfileNames],
		contextPointers: structuredClone(options.contextPointers),
	};
}

/** Immutable birth identity, separate from a claiming parent's local worker handle. */
export interface WorkerProjectContextReference {
	parentSessionId: string;
	logicalAgentId: string;
	resumeContext: AgentResumeContext;
}

function cloneWorkerConversationMetadataState(
	metadata: WorkerConversationMetadataState,
): WorkerConversationMetadataState {
	return {
		logicalAgentId: metadata.logicalAgentId,
		...(metadata.parentSessionId ? { parentSessionId: metadata.parentSessionId } : {}),
		...(metadata.birthContextForkReference
			? { birthContextForkReference: structuredClone(metadata.birthContextForkReference) }
			: {}),
		...(metadata.usageAccountingVersion ? { usageAccountingVersion: metadata.usageAccountingVersion } : {}),
	};
}

function bindWorkerConversationMetadata(
	file: string,
	agentDir: string,
	orchestrationHome: OrchestrationHome,
	state: WorkerConversationMetadataState,
): WorkerConversationMetadataBinding {
	return { file, agentDir, orchestrationHome, ...cloneWorkerConversationMetadataState(state) };
}

function assertCachedWorkerConversationMetadata(
	previous: WorkerConversationMetadataState,
	next: WorkerConversationMetadataState,
): void {
	if (next.logicalAgentId !== previous.logicalAgentId) {
		throw new Error("Worker conversation logical agent identity conflicts with the persisted transcript.");
	}
	if (next.parentSessionId !== previous.parentSessionId) {
		throw new Error("Worker conversation parent session identity conflicts with the persisted transcript.");
	}
	if (!isDeepStrictEqual(next.birthContextForkReference, previous.birthContextForkReference)) {
		throw new Error("Worker conversation birth context reference conflicts with the persisted transcript.");
	}
	assertWorkerConversationUsageAccountingVersion(previous.usageAccountingVersion, next.usageAccountingVersion);
}

function assertWorkerConversationUsageAccountingVersion(previous: 1 | undefined, next: 1 | undefined): void {
	if (previous === 1 && next !== 1) {
		throw new Error("Worker conversation usage accounting version cannot be downgraded.");
	}
}

function assertStableExactConversationMetadata(
	metadataFile: string,
	expected: AgentResumeContext,
	logicalAgentId?: string,
	parentSessionId?: string,
	birthContextForkReference?: WorkerContextForkReference,
): {
	metadata: WorkerConversationMetadata;
	revision: WorkerConversationFileRevision;
	content: string;
} {
	const before = existsSync(metadataFile) ? readWorkerConversationFileRevision(metadataFile) : undefined;
	const first = readWorkerConversationMetadata(metadataFile);
	const between = readWorkerConversationFileRevision(metadataFile);
	const second = readWorkerConversationMetadata(metadataFile);
	const revision = readWorkerConversationFileRevision(metadataFile);
	if (
		!before ||
		!sameWorkerConversationFileRevision(before, between) ||
		!sameWorkerConversationFileRevision(between, revision) ||
		first.content !== second.content
	) {
		throw new WorkerConversationOwnershipError("Worker conversation metadata changed while it was verified.");
	}
	const metadata = assertExactConversationMetadataValue(
		first.metadata,
		expected,
		logicalAgentId,
		parentSessionId,
		birthContextForkReference,
	);
	return { metadata, revision, content: first.content };
}

function assertWorkerConversationMetadataContent(
	metadataFile: string,
	expectedRevision: WorkerConversationFileRevision,
	expectedContent: string,
	errorMessage: string,
): void {
	try {
		const before = readWorkerConversationFileRevision(metadataFile);
		const content = readBoundedTextFileSync(
			metadataFile,
			MAX_WORKER_CONVERSATION_METADATA_BYTES,
			"Worker conversation metadata durable size bound",
		);
		const after = readWorkerConversationFileRevision(metadataFile);
		if (
			!sameWorkerConversationFileRevision(expectedRevision, before) ||
			!sameWorkerConversationFileRevision(before, after) ||
			content !== expectedContent
		) {
			throw new WorkerConversationOwnershipError(errorMessage);
		}
	} catch (error) {
		if (error instanceof WorkerConversationOwnershipError) throw error;
		throw new WorkerConversationOwnershipError(errorMessage);
	}
}

function assertProjectConversationAccess(
	metadata: WorkerConversationMetadata,
	session: ReadonlySessionManager,
	claim?: SpecialistContextClaim,
	intent: "mutation" | "inspection" = "mutation",
): void {
	const enrollment = projectEnrollmentKey(session);
	if (enrollment !== metadata.projectContext?.specializationKey || (claim && !metadata.projectContext))
		throw new Error("Worker project context enrollment is missing or changed.");
	if (metadata.projectContext && intent === "mutation")
		assertSpecialistContextClaim(metadata.projectContext.ownership, claim);
}

/**
 * Verify the immutable message prefix and optionally close only the safe append-prefix crash window.
 * A partial prefix may contain no custom/compaction/attempt state: birth messages must land first.
 */
function verifyWorkerBirthContextPrefix(
	sessionManager: SessionManager,
	snapshot: WorkerContextForkSnapshot,
	recoverMissingSuffix: boolean,
): boolean {
	const entryCount = sessionManager.getEntryCount();
	const sharedLength = Math.min(entryCount, snapshot.messages.length);
	let divergenceIndex: number | undefined;
	visitWorkerSessionEntries(sessionManager, 0, sharedLength, (entry, index) => {
		if (divergenceIndex !== undefined) return;
		if (
			entry.type !== "message" ||
			(entry.message.role !== "user" && entry.message.role !== "assistant") ||
			!equalWorkerTranscriptValues(
				workerMessageForPersistence(entry.message),
				workerMessageForPersistence(snapshot.messages[index]!),
			)
		) {
			divergenceIndex = index;
		}
	});
	if (divergenceIndex !== undefined) {
		throw new Error(`Worker conversation birth context diverges at message ${divergenceIndex}.`);
	}
	if (entryCount >= snapshot.messages.length) return false;
	if (!recoverMissingSuffix) {
		throw new Error("Worker conversation birth context prefix is incomplete; reopen through ensure for recovery.");
	}
	for (const message of snapshot.messages.slice(entryCount)) {
		sessionManager.appendMessage(workerMessageForPersistence(message));
	}
	return true;
}

function assertAttemptUsageId(attemptId: string): string {
	const normalized = attemptId.trim();
	if (!normalized || normalized.length > MAX_WORKER_CLAIM_TERMINAL_ATTEMPT_ID_CHARS) {
		throw new TypeError("Worker usage-boundary attempt id is invalid or exceeds its durable bound.");
	}
	return normalized;
}

interface AttemptUsageBoundaryIndex {
	sessionId: string;
	sessionFile?: string;
	scannedEntryCount: number;
	orderedIndices: number[];
	indicesByAttemptId: Map<string, number[]>;
}

const attemptUsageBoundaryIndices = new WeakMap<SessionManager, AttemptUsageBoundaryIndex>();

function attemptUsageBoundaryId(entry: Readonly<WorkerSessionEntry>): string | undefined {
	if (entry.type !== "custom" || entry.customType !== WORKER_ATTEMPT_USAGE_BOUNDARY_CUSTOM_TYPE) return undefined;
	const data = entry.data;
	if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(data, "attemptId");
	if (!descriptor || !("value" in descriptor) || typeof descriptor.value !== "string") return undefined;
	return descriptor.value;
}

function firstIndexAtOrAfter(indices: readonly number[], startIndex: number): number {
	let low = 0;
	let high = indices.length;
	while (low < high) {
		const middle = low + Math.floor((high - low) / 2);
		if (indices[middle]! < startIndex) low = middle + 1;
		else high = middle;
	}
	return indices[low] ?? -1;
}

/** Sole parser/index owner for durable attempt-usage boundary entries. */
function attemptUsageBoundaryIndex(
	sessionManager: SessionManager,
	attemptId: string | undefined,
	startIndex = 0,
): number {
	const entryCount = sessionManager.getEntryCount();
	let index = attemptUsageBoundaryIndices.get(sessionManager);
	if (
		!index ||
		index.sessionId !== sessionManager.getSessionId() ||
		index.sessionFile !== sessionManager.getSessionFile() ||
		index.scannedEntryCount > entryCount
	) {
		index = {
			sessionId: sessionManager.getSessionId(),
			...(sessionManager.getSessionFile() ? { sessionFile: sessionManager.getSessionFile() } : {}),
			scannedEntryCount: 0,
			orderedIndices: [],
			indicesByAttemptId: new Map(),
		};
		attemptUsageBoundaryIndices.set(sessionManager, index);
	}
	if (index.scannedEntryCount < entryCount) {
		visitWorkerSessionEntries(sessionManager, index.scannedEntryCount, entryCount, (entry, entryIndex) => {
			const boundaryAttemptId = attemptUsageBoundaryId(entry);
			if (!boundaryAttemptId) return;
			index.orderedIndices.push(entryIndex);
			const attemptIndices = index.indicesByAttemptId.get(boundaryAttemptId);
			if (attemptIndices) attemptIndices.push(entryIndex);
			else index.indicesByAttemptId.set(boundaryAttemptId, [entryIndex]);
		});
		index.scannedEntryCount = entryCount;
	}
	return firstIndexAtOrAfter(
		attemptId === undefined ? index.orderedIndices : (index.indicesByAttemptId.get(attemptId) ?? []),
		startIndex,
	);
}

function exactUserText(message: WorkerSessionMessage): string | undefined {
	if (!isRawWorkerTranscriptMessage(message) || message.role !== "user") return undefined;
	const content = message.content;
	if (typeof content === "string") return content;
	let text = "";
	for (const block of content) {
		if (block.type !== "text") return undefined;
		text += block.text;
	}
	return text;
}

function scanWorkerControlTranscript(
	sessionManager: SessionManager,
	expectations: readonly WorkerControlTranscriptExpectation[],
): Set<string> {
	const expectedById = new Map<string, string>();
	for (const expectation of expectations) {
		const messageId = expectation.messageId.trim();
		if (!messageId || !expectation.content) {
			throw new TypeError("Worker control transcript expectation is invalid.");
		}
		const existing = expectedById.get(messageId);
		if (existing !== undefined && existing !== expectation.content) {
			throw new Error("Worker control transcript identity has conflicting expected content.");
		}
		expectedById.set(messageId, expectation.content);
	}
	const matchCounts = new Map<string, number>();
	visitWorkerSessionEntries(sessionManager, 0, sessionManager.getEntryCount(), (entry, _index, persistedBytes) => {
		if (entry.type !== "message" || entry.message.role !== "user") return;
		let coldId: string | undefined;
		if (persistedBytes !== undefined) {
			const control = parseWorkerControlRecord(entry.workerControl);
			if (control) {
				if ((control.k !== "steer" && control.k !== "follow_up") || !expectedById.has(control.id)) return;
				coldId = control.id;
			} else {
				coldId = [...expectedById.keys()].find((id) =>
					coldWorkerControlPrefixContains(sessionManager, entry.id, id),
				);
				if (!coldId) return;
			}
			// Only hydrate the matching, size-bounded entry. An id in a prefix is never proof of delivery.
			if (persistedBytes > MAX_MAILBOX_TRANSCRIPT_ENTRY_BYTES)
				throw new Error("Worker control transcript identity conflicts with oversized persisted content.");
		}
		const content = exactUserText(entry.message);
		const messageId = content === undefined ? undefined : workerControlMessageId(entry, content);
		if (coldId !== undefined && messageId !== coldId)
			throw new Error("Worker control transcript identity conflicts with its persisted content.");
		if (!messageId || !expectedById.has(messageId)) return;
		if (expectedById.get(messageId) !== content) {
			throw new Error("Worker control transcript identity conflicts with existing content.");
		}
		const count = (matchCounts.get(messageId) ?? 0) + 1;
		if (count > 1) throw new Error("Worker control transcript contains a duplicate message id.");
		matchCounts.set(messageId, count);
	});
	return new Set(matchCounts.keys());
}

/**
 * Durable SessionManager-backed transcript for exactly one logical worker lane.
 *
 * The canonical session-file lock plus a raw-byte revision head fences competing processes. One
 * store shares the parsed core across lightweight resume-context views; unexpected durable changes
 * fail closed for active owners and only strict append-only recovery may replace the core.
 */
export class WorkerConversation {
	private readonly core: WorkerConversationCore;
	private readonly resumeContext: AgentResumeContext;
	private readonly roots?: SessionStorageRoots;
	private readonly metadataFile?: string;
	private readonly projectClaim?: SpecialistContextClaim;

	constructor(
		sessionManager: SessionManager,
		resumeContext: AgentResumeContext,
		metadata?: WorkerConversationMetadataBinding,
		sharedCore?: WorkerConversationCore,
		projectClaim?: SpecialistContextClaim,
	) {
		this.core = sharedCore ?? {
			sessionManager,
			...(metadata ? { metadataState: cloneWorkerConversationMetadataState(metadata) } : {}),
			invalid: false,
			generation: 0,
			activeTranscriptCursors: 0,
		};
		this.resumeContext = cloneResumeContext(resumeContext);
		this.roots = metadata && { agentDir: metadata.agentDir, orchestrationHome: metadata.orchestrationHome };
		this.metadataFile = metadata?.file;
		this.projectClaim = projectClaim ? structuredClone(projectClaim) : undefined;
	}

	/** Prepare to carry the previous request's marks only if the next request authenticates the same scope. */
	requestPrefix(history?: readonly Message[], cursor?: WorkerTranscriptCommitCursor): WorkerRequestPrefix {
		const { core } = this;
		const { generation, sessionManager } = core;
		const assertBranch = sessionManager.captureBranchContext();
		const owner = cursor && workerTranscriptCommitCursorStates.get(cursor);
		const overlap = cursor !== undefined && core.activeTranscriptCursors !== 1;
		if (overlap) core.requestPrefix = undefined;
		else core.requestPrefix ??= new WorkerRequestPrefix();
		const prefix = core.requestPrefix ?? new WorkerRequestPrefix();
		return prefix.beginRun(
			() => {
				if (core.invalid || core.generation !== generation || core.sessionManager !== sessionManager)
					throw new WorkerConversationOwnershipError("Worker prefix belongs to an earlier transcript generation.");
				if ((!overlap && core.requestPrefix !== prefix) || (cursor && owner?.core !== core))
					throw new WorkerConversationOwnershipError("Worker prefix belongs to another transcript attempt.");
				assertBranch();
			},
			!overlap && core.providerHistory?.ownsReplay(history) ? history : undefined,
		);
	}

	/** A view carries its original claim; refreshing a shared parsed core never grants new authority. */
	getProjectClaim(): SpecialistContextClaim | undefined {
		return this.projectClaim ? structuredClone(this.projectClaim) : undefined;
	}

	hasActiveTranscriptCommit(): boolean {
		return this.core.activeTranscriptCursors > 0;
	}

	private get sessionManager(): SessionManager {
		return this.core.sessionManager;
	}

	private set sessionManager(sessionManager: SessionManager) {
		this.core.sessionManager = sessionManager;
	}

	/** Persisted conversations share one adopted metadata state; direct in-memory instances are current. */
	private get usageAccountingVersion(): 1 | undefined {
		return this.metadataFile ? this.core.metadataState?.usageAccountingVersion : 1;
	}

	/** Immutable parent-context identity installed before this logical worker's first attempt. */
	getBirthContextForkReference(): WorkerContextForkReference | undefined {
		const reference = this.core.metadataState?.birthContextForkReference;
		return reference ? structuredClone(reference) : undefined;
	}
	readBirthView() {
		return readWorkerBirthView(this.roots?.orchestrationHome, this.core.metadataState);
	}
	private get providerHistory(): WorkerTranscriptProviderHistory {
		if (!this.core.providerHistory) this.core.providerHistory = new WorkerTranscriptProviderHistory();
		return this.core.providerHistory;
	}
	getProviderContext(): SessionContext;
	getProviderContext(options: { readonly maxMessages: number }): BoundedProviderContext;
	getProviderContext(options?: { readonly maxMessages: number }) {
		return this.providerHistory.inspectWithOptional(this, this.sessionManager, !!this.core.head, options);
	}

	getProviderMessages(): Message[] {
		return convertToLlm(this.getProviderContext().messages);
	}

	cacheResponseHistory(): ReturnType<WorkerTranscriptProviderHistory["cacheResponseHistory"]> {
		return this.providerHistory.cacheResponseHistory(this, this.sessionManager, !!this.core.head);
	}

	/** Resolve a live call only inside the latest accepted request; provider call IDs may repeat later. */
	toolInvocationIdentity(toolCallId: string, toolName: string): string {
		return this.sessionManager.activeProviderToolInvocationIdentity(toolCallId, toolName);
	}

	/** True when provider context is a compacted projection rather than the raw transcript prefix. */
	hasProviderCompaction(): boolean {
		return this.sessionManager.getBranch().some((entry) => entry.type === "compaction");
	}

	/**
	 * The immutable, append-only raw worker messages, including messages compacted out of provider
	 * context. This is recovery/audit data; it is never loaded into a provider request implicitly.
	 *
	 * Deliberately scoped to wire-native `Message` content only, unlike `commitTranscript`'s
	 * reconciliation (which must recognize a durable custom transient record - see
	 * `WorkerTranscriptMessage` - to avoid the off-by-one this type-narrowing caused there). A
	 * committed transient record is still real conversation history, but this method's own public
	 * `Message[]` contract has external callers outside this module (`getRawTranscriptPage` below,
	 * via `WorkerAgentControlPort`) that were never built to receive anything else; changing that
	 * contract is a separate, wider decision this fix does not make. `isWireNativeAgentMessageRole`
	 * filters explicitly here rather than relying on `rawWorkerTranscriptMessage`'s return type to
	 * narrow it away, so the exclusion is a visible, deliberate choice, not an accident of typing.
	 */
	getRawTranscript(): Message[] {
		const messages: Message[] = [];
		visitWorkerSessionEntries(this.sessionManager, 0, this.sessionManager.getEntryCount(), (entry) => {
			const message = rawWorkerTranscriptMessage(entry);
			if (message && isWireNativeWorkerTranscriptMessage(message))
				messages.push(clonePersistableWorkerMessage(message));
		});
		return messages;
	}

	/** Zero-clone count of wire-native assistant turns across the raw worker transcript. */
	getAssistantTurnCount(): number {
		let count = 0;
		visitWorkerSessionEntries(this.sessionManager, 0, this.sessionManager.getEntryCount(), (entry) => {
			const message = rawWorkerTranscriptMessage(entry);
			if (message && isWireNativeWorkerTranscriptMessage(message) && message.role === "assistant") count++;
		});
		return count;
	}

	/** Streams raw wire-native messages one durable entry at a time, without imposing a per-message byte ceiling. */
	*streamRawTranscriptMessages(): Generator<Message> {
		const entryCount = this.sessionManager.getEntryCount();
		for (let cursor = 0; cursor < entryCount; cursor++) {
			let message: Message | undefined;
			this.sessionManager.visitEntries(cursor, 1, (entry) => {
				const candidate = rawWorkerTranscriptMessage(entry);
				if (candidate && isWireNativeWorkerTranscriptMessage(candidate))
					message = clonePersistableWorkerMessage(candidate);
			});
			if (message !== undefined) yield message;
		}
	}

	/**
	 * Read one bounded raw-transcript page without materializing the complete session entry list.
	 * A message larger than the complete page ceiling is consumed as an omission so every valid
	 * non-terminal cursor advances. The opaque cursor is a raw-entry offset, so each entry is visited
	 * at most once across a complete pagination pass and a page may contain no transcript messages.
	 * `serializedBytes` measures the returned `messages` JSON array.
	 */
	getRawTranscriptPage(options: WorkerConversationTranscriptPageOptions = {}): WorkerConversationTranscriptPage {
		const cursor = options.cursor ?? 0;
		const maxMessages = options.maxMessages ?? MAX_WORKER_TRANSCRIPT_PAGE_MESSAGES;
		const maxBytes = options.maxBytes ?? MAX_WORKER_TRANSCRIPT_PAGE_BYTES;
		if (!Number.isSafeInteger(cursor) || cursor < 0)
			throw new TypeError("Worker transcript cursor must be a non-negative safe integer.");
		if (!Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > MAX_WORKER_TRANSCRIPT_PAGE_MESSAGES)
			throw new TypeError(
				`Worker transcript page message count must be from 1 through ${MAX_WORKER_TRANSCRIPT_PAGE_MESSAGES}.`,
			);
		if (!Number.isSafeInteger(maxBytes) || maxBytes < 2 || maxBytes > MAX_WORKER_TRANSCRIPT_PAGE_BYTES)
			throw new TypeError(
				`Worker transcript page byte ceiling must be from 2 through ${MAX_WORKER_TRANSCRIPT_PAGE_BYTES}.`,
			);

		const messages: Message[] = [];
		let consumedMessages = 0;
		let omittedMessages = 0;
		let serializedBytes = 2;
		let pageClosed = false;
		const singleMessageByteLimit = maxBytes - 2;
		const entryCount = this.sessionManager.getEntryCount();
		if (cursor > entryCount) throw new TypeError("Worker transcript cursor exceeds the durable transcript length.");
		let nextEntryCursor = cursor;
		const omit = (entryIndex: number): void => {
			consumedMessages += 1;
			omittedMessages += 1;
			nextEntryCursor = entryIndex + 1;
		};
		if (cursor < entryCount) {
			const visitedThrough = this.sessionManager.visitEntries(
				cursor,
				Math.min(MAX_SESSION_ENTRY_VISIT_COUNT, entryCount - cursor),
				(entry, entryIndex, persistedBytes) => {
					if (pageClosed) return;
					const message = rawWorkerTranscriptMessage(entry);
					// Same deliberate wire-native-only scope as getRawTranscript above - see its doc comment.
					if (!message || !isWireNativeWorkerTranscriptMessage(message)) {
						nextEntryCursor = entryIndex + 1;
						return;
					}
					if (consumedMessages >= maxMessages) {
						pageClosed = true;
						return;
					}

					const inputLimit =
						options.projection === "inspection" ? MAX_WORKER_TRANSCRIPT_PAGE_BYTES : singleMessageByteLimit;
					if (
						(persistedBytes !== undefined && persistedBytes > inputLimit) ||
						((options.projection !== "inspection" || persistedBytes === undefined) &&
							boundedTranscriptJsonBytes(message, inputLimit) > inputLimit)
					)
						return omit(entryIndex);

					let clonedMessage: Message;
					let messageBytes: number;
					try {
						const projected =
							options.projection === "inspection" ? projectWorkerTranscriptForInspection(message) : message;
						if (boundedTranscriptJsonBytes(projected, singleMessageByteLimit) > singleMessageByteLimit)
							return omit(entryIndex);
						const serializedMessage = stringifySessionJson(projected);
						if (serializedMessage === undefined)
							throw new TypeError("Worker transcript message is not JSON-persistable.");
						messageBytes = Buffer.byteLength(serializedMessage, "utf8");
						clonedMessage = JSON.parse(serializedMessage) as Message;
					} catch {
						return omit(entryIndex);
					}
					if (messageBytes > singleMessageByteLimit) return omit(entryIndex);
					const separatorBytes = messages.length > 0 ? 1 : 0;
					if (serializedBytes + separatorBytes + messageBytes > maxBytes) {
						pageClosed = true;
						return;
					}
					messages.push(clonedMessage);
					serializedBytes += separatorBytes + messageBytes;
					consumedMessages += 1;
					nextEntryCursor = entryIndex + 1;
				},
			);
			if (!pageClosed) nextEntryCursor = visitedThrough;
		}
		return {
			cursor,
			messages,
			nextCursor: nextEntryCursor < entryCount ? nextEntryCursor : undefined,
			omittedMessages,
			serializedBytes,
		};
	}

	/** Exact modern attempt window for bounded recovery; missing, repeated or oversized evidence refuses replay. */
	getAttemptTranscript(attemptId: string): WorkerAttemptTranscriptSnapshot | undefined {
		if (this.usageAccountingVersion !== 1) return undefined;
		const normalizedAttemptId = assertAttemptUsageId(attemptId);
		if (normalizedAttemptId !== attemptId) return undefined;
		return this.withCanonicalSessionLock(
			(sessionManager) => {
				const boundary = attemptUsageBoundaryIndex(sessionManager, normalizedAttemptId);
				if (boundary < 0 || attemptUsageBoundaryIndex(sessionManager, normalizedAttemptId, boundary + 1) >= 0)
					return undefined;
				const next = attemptUsageBoundaryIndex(sessionManager, undefined, boundary + 1);
				const end = next < 0 ? sessionManager.getEntryCount() : next;
				if (end - boundary > MAX_SESSION_ENTRY_VISIT_COUNT) return undefined;
				const entries: WorkerSessionEntry[] = [];
				const messages: { entryId: string; message: Message }[] = [];
				let bytes = 2;
				let remainingBodyChars = MAX_WORKER_BRIEF_CHARS;
				let omitted = false;
				visitWorkerSessionEntries(sessionManager, boundary + 1, end, (entry, _index, persistedBytes) => {
					if (omitted) return;
					const charge = workerRecoveryEntryCharge(
						entry,
						persistedBytes,
						MAX_WORKER_TRANSCRIPT_PAGE_BYTES - bytes - 1,
						remainingBodyChars,
					);
					if (bytes + charge.bytes + 1 > MAX_WORKER_TRANSCRIPT_PAGE_BYTES) {
						omitted = true;
						return;
					}
					bytes += charge.bytes + 1;
					remainingBodyChars -= charge.bodyChars;
					entries.push(entry);
					const message = rawWorkerTranscriptMessage(entry);
					if (!message || !isWireNativeWorkerTranscriptMessage(message)) return;
					if (messages.length >= MAX_WORKER_TRANSCRIPT_PAGE_MESSAGES) {
						omitted = true;
						return;
					}
					messages.push({ entryId: entry.id, message: clonePersistableWorkerMessage(message) });
				});
				if (omitted) return undefined;
				const lifecycle = indexSessionLifecycle(entries);
				if (lifecycle.ambiguousResultEntryIds.length > 0 || lifecycle.unmatchedResultEntryIds.length > 0)
					return undefined;
				return { attemptId, messages, toolResults: lifecycle.toolResults.map((result) => ({ ...result })) };
			},
			false,
			"inspection",
		);
	}

	/** Last durable provider message owned by one attempt, never an earlier persistent-worker turn. */
	getLastAttemptMessage(attemptId: string): Message | undefined {
		const normalizedAttemptId = assertAttemptUsageId(attemptId);
		const boundaryIndex = attemptUsageBoundaryIndex(this.sessionManager, normalizedAttemptId);
		if (boundaryIndex < 0) {
			if (this.usageAccountingVersion === 1) return undefined;
			const legacyLast = this.getProviderMessages().at(-1);
			return legacyLast ? clonePersistableWorkerMessage(legacyLast) : undefined;
		}
		const nextBoundaryIndex = attemptUsageBoundaryIndex(this.sessionManager, undefined, boundaryIndex + 1);
		const lastAttemptEntry = nextBoundaryIndex >= 0 ? nextBoundaryIndex : this.sessionManager.getEntryCount();
		let lastMessage: Message | undefined;
		visitWorkerSessionEntries(this.sessionManager, boundaryIndex + 1, lastAttemptEntry, (entry) => {
			if (entry.type !== "message") return;
			if (
				entry.message.role !== "user" &&
				entry.message.role !== "assistant" &&
				entry.message.role !== "toolResult"
			) {
				return;
			}
			lastMessage = clonePersistableWorkerMessage(entry.message);
		});
		return lastMessage;
	}

	/** Durable host-observed mutation progress. Custom entries never enter provider context. */
	recordChangedFile(attemptId: string, filePath: string): void {
		if (!attemptId.trim() || attemptId.length > MAX_WORKER_CLAIM_TERMINAL_ATTEMPT_ID_CHARS) {
			throw new TypeError("Worker changed-file progress attempt id is invalid or exceeds its durable bound.");
		}
		const candidate = collectBoundedWorkerClaimChangedFiles([filePath]);
		if (candidate.overflowed || candidate.values.length !== 1) {
			throw new TypeError("Worker changed-file progress path is invalid or exceeds its durable bound.");
		}
		const path = candidate.values[0]!;
		if (this.usageAccountingVersion === 1) this.beginAttemptUsage(attemptId);
		const existing = this.getChangedFiles(attemptId);
		if (existing.includes(path)) return;
		if (existing.length >= MAX_WORKER_CLAIM_CHANGED_FILES) {
			throw new Error("Worker changed-file progress exceeds its durable entry bound.");
		}
		this.appendSessionEntry((sessionManager) =>
			sessionManager.appendCustomEntry(WORKER_CHANGED_FILE_CUSTOM_TYPE, { attemptId, path }),
		);
	}

	recordUncertainMutation(attemptId: string): void {
		if (this.usageAccountingVersion === 1) this.beginAttemptUsage(attemptId);
		this.appendSessionEntry((sessionManager) =>
			sessionManager.appendCustomEntry(WORKER_CHANGED_FILE_CUSTOM_TYPE, { attemptId, uncertain: true }),
		);
	}

	/** Record the pre-execution intent or close it as a confirmed write and return its saved path. */
	recordNativeWriteProgress(attemptId: string, writeId: string, path?: string): string | undefined {
		attemptId = assertAttemptUsageId(attemptId);
		if (writeId.length !== 36) throw new TypeError("Worker native write identity is invalid.");
		const candidate = path === undefined ? undefined : collectBoundedWorkerClaimChangedFiles([path]);
		if (candidate && (candidate.overflowed || candidate.values.length !== 1)) {
			throw new TypeError("Worker changed-file progress path is invalid or exceeds its durable bound.");
		}
		const recordedPath = candidate?.values[0];
		if (this.usageAccountingVersion === 1) this.beginAttemptUsage(attemptId);
		this.appendSessionEntry((sessionManager) =>
			sessionManager.appendCustomEntry(WORKER_CHANGED_FILE_CUSTOM_TYPE, {
				attemptId,
				writeId,
				...(recordedPath === undefined ? {} : { path: recordedPath }),
			}),
		);
		return recordedPath;
	}

	getChangedFiles(attemptId: string): string[] {
		return this.getMutationProgress(attemptId).changedFiles;
	}

	/** Rehydrate host mutation evidence across owner-session disposal and worker resume. */
	getMutationProgress(attemptId: string): { changedFiles: string[]; uncertain: boolean; matched: boolean } {
		let firstEntry = 0;
		let lastEntry = this.sessionManager.getEntryCount();
		let matched = false;
		if (this.usageAccountingVersion === 1) {
			const boundaryIndex = attemptUsageBoundaryIndex(this.sessionManager, assertAttemptUsageId(attemptId));
			if (boundaryIndex < 0) return { changedFiles: [], uncertain: false, matched };
			matched = true;
			firstEntry = boundaryIndex + 1;
			const nextBoundaryIndex = attemptUsageBoundaryIndex(this.sessionManager, undefined, firstEntry);
			if (nextBoundaryIndex >= 0) lastEntry = nextBoundaryIndex;
		}
		const paths: string[] = [];
		const unfinished = new Set<string>();
		let uncertain = false;
		visitWorkerSessionEntries(this.sessionManager, firstEntry, lastEntry, (entry) => {
			if (entry.type !== "custom" || entry.customType !== WORKER_CHANGED_FILE_CUSTOM_TYPE) return;
			const data = entry.data;
			if (!data || typeof data !== "object" || Array.isArray(data)) return;
			const attemptDescriptor = Object.getOwnPropertyDescriptor(data, "attemptId");
			if (!attemptDescriptor || !("value" in attemptDescriptor) || attemptDescriptor.value !== attemptId) return;
			matched = true;
			if (Object.getOwnPropertyDescriptor(data, "uncertain")?.value === true) uncertain = true;
			const writeId: unknown = Object.getOwnPropertyDescriptor(data, "writeId")?.value;
			const path: unknown = Object.getOwnPropertyDescriptor(data, "path")?.value;
			if (typeof writeId === "string" && writeId.length === 36) {
				if (typeof path === "string") {
					if (!unfinished.delete(writeId)) return;
				} else {
					unfinished.add(writeId);
				}
			}
			if (typeof path === "string") paths.push(path);
		});
		const changedFiles = collectBoundedWorkerClaimChangedFiles(paths);
		return {
			changedFiles: changedFiles.values,
			uncertain: uncertain || unfinished.size > 0 || changedFiles.overflowed,
			matched,
		};
	}

	/**
	 * Mark the first transcript entry owned by one durable attempt. Persistent logical workers share
	 * a conversation across tasks, so recovery accounting must not replay an earlier task's spend as
	 * the new attempt's baseline. The marker is idempotent and never enters provider context.
	 */
	beginAttemptUsage(attemptId: string, parentSessionId?: string): void {
		const normalizedAttemptId = assertAttemptUsageId(attemptId);
		this.enableAttemptUsageBoundaries();
		if (attemptUsageBoundaryIndex(this.sessionManager, normalizedAttemptId) >= 0) return;
		this.appendSessionEntry((sessionManager) =>
			sessionManager.appendCustomEntry(WORKER_ATTEMPT_USAGE_BOUNDARY_CUSTOM_TYPE, {
				attemptId: normalizedAttemptId,
				// Which parent session ran the attempt: a later task in another session knows its context aged.
				...(parentSessionId ? { parentSessionId } : {}),
			}),
		);
	}

	/**
	 * The parent session the most recent other attempt on this conversation ran under, when its boundary
	 * recorded one: a reused specialist's previous task.
	 */
	previousAttemptParentSession(currentAttemptId: string): string | undefined {
		let previous: string | undefined;
		for (const entry of this.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== WORKER_ATTEMPT_USAGE_BOUNDARY_CUSTOM_TYPE) continue;
			const data = entry.data as { attemptId?: unknown; parentSessionId?: unknown } | undefined;
			if (data?.attemptId === currentAttemptId) continue;
			if (typeof data?.parentSessionId === "string") previous = data.parentSessionId;
		}
		return previous;
	}

	/** Reconcile the task inside its durable attempt boundary and report whether its context is on the row. */
	ensureAttemptUserPrompt(attemptId: string, prompt: string, body?: WorkerControlBody, taskContext?: string): boolean {
		const normalizedAttemptId = assertAttemptUsageId(attemptId);
		if (!prompt.trim()) throw new TypeError("Worker attempt prompt is required.");
		this.beginAttemptUsage(normalizedAttemptId);
		const boundaryIndex = attemptUsageBoundaryIndex(this.sessionManager, normalizedAttemptId);
		if (boundaryIndex < 0) throw new Error("Worker attempt prompt boundary was not persisted.");
		const nextBoundaryIndex = attemptUsageBoundaryIndex(this.sessionManager, undefined, boundaryIndex + 1);
		const endIndex = nextBoundaryIndex < 0 ? this.sessionManager.getEntryCount() : nextBoundaryIndex;
		let hasTaskContext: boolean | undefined;
		visitWorkerSessionEntries(this.sessionManager, boundaryIndex + 1, endIndex, (entry) => {
			if (entry?.type !== "message" || entry.message.role !== "user") return;
			hasTaskContext = reconcileWorkerTaskContext(hasTaskContext, entry.message, normalizedAttemptId, prompt, () =>
				exactUserText(entry.message),
			);
		});
		if (hasTaskContext !== undefined) return hasTaskContext;
		const task = projectWorkerAttemptTask(normalizedAttemptId, prompt, body, taskContext);
		this.appendSessionEntry((sessionManager) => sessionManager.appendMessage(task));
		return true;
	}

	/**
	 * What the latest attempt's own messages last said: the last assistant text after the newest attempt boundary.
	 * `versioned` is false for a conversation that has no attempt boundaries (written before they existed), whose
	 * caller must bound the attempt another way.
	 */
	latestAttemptAssistantText(): { versioned: boolean; text?: string } {
		if (!this.usesAttemptUsageBoundaries()) return { versioned: false };
		const entryCount = this.sessionManager.getEntryCount();
		let boundary = -1;
		for (let next = attemptUsageBoundaryIndex(this.sessionManager, undefined, 0); next >= 0; ) {
			boundary = next;
			next = attemptUsageBoundaryIndex(this.sessionManager, undefined, next + 1);
		}
		if (boundary < 0) return { versioned: false };
		let text: string | undefined;
		visitWorkerSessionEntries(this.sessionManager, boundary + 1, entryCount, (entry) => {
			const message = rawWorkerTranscriptMessage(entry);
			if (!message || !isWireNativeWorkerTranscriptMessage(message) || message.role !== "assistant") return;
			const said = message.content
				.flatMap((block) => (block.type === "text" ? [block.text] : []))
				.join("")
				.trim();
			if (said) text = said;
		});
		return { versioned: true, ...(text !== undefined ? { text } : {}) };
	}

	/** Whether missing attempt markers have versioned, fail-closed accounting semantics. */
	usesAttemptUsageBoundaries(): boolean {
		return this.usageAccountingVersion === 1;
	}

	/**
	 * Upgrade a legacy idle conversation before its next durable task is prepared. Persisting this
	 * evidence first closes the crash window where the task exists but its transcript marker does not.
	 */
	enableAttemptUsageBoundaries(): void {
		if (this.usageAccountingVersion === 1) return;
		const metadataFile = this.metadataFile;
		if (!metadataFile) return;
		const sessionFile = this.resumeContext.sessionFile;
		if (!sessionFile) throw new Error("Worker conversation cannot version usage without a session file.");
		withFileLockSync(
			sessionFile,
			() => {
				this.synchronizeCoreLocked(false);
				const currentMetadataState = this.core.metadataState;
				let metadata = assertExactConversationMetadata(
					metadataFile,
					this.resumeContext,
					currentMetadataState?.logicalAgentId,
					currentMetadataState?.parentSessionId,
					currentMetadataState?.birthContextForkReference,
				);
				assertProjectConversationAccess(metadata, this.sessionManager, this.projectClaim);
				if (metadata.usageAccountingVersion !== 1) {
					metadata = { ...metadata, usageAccountingVersion: 1 };
					writeWorkerConversationMetadata(metadataFile, metadata);
				}
				const metadataState = cloneWorkerConversationMetadataState(metadata);
				const metadataRevision = readWorkerConversationFileRevision(metadataFile);
				this.core.metadataState = metadataState;
				this.core.metadataRevision = metadataRevision;
			},
			EXISTING_WORKER_FILE_LOCK_OPTIONS,
		);
	}

	/**
	 * Recover cumulative accounting from raw entry metadata without cloning or resolving message
	 * payloads that compaction deliberately moved out of the provider-visible working set. Attempts
	 * created before usage boundaries existed conservatively fall back to the complete transcript.
	 */
	getRawTranscriptUsage(attemptId?: string): AttemptUsageSnapshot {
		const usage: AttemptUsageSnapshot = {
			toolCalls: 0,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: 0,
			costUsd: 0,
			activeWallClockMs: 0,
		};
		let firstUsageEntry = 0;
		let lastUsageEntry = this.sessionManager.getEntryCount();
		if (attemptId !== undefined) {
			const normalizedAttemptId = assertAttemptUsageId(attemptId);
			const boundaryIndex = attemptUsageBoundaryIndex(this.sessionManager, normalizedAttemptId);
			if (boundaryIndex >= 0) {
				firstUsageEntry = boundaryIndex + 1;
				const nextBoundaryIndex = attemptUsageBoundaryIndex(this.sessionManager, undefined, firstUsageEntry);
				if (nextBoundaryIndex >= 0) lastUsageEntry = nextBoundaryIndex;
			} else if (this.usageAccountingVersion === 1) firstUsageEntry = lastUsageEntry;
		}
		const billed = createEmptyUsage();
		visitWorkerSessionEntries(this.sessionManager, firstUsageEntry, lastUsageEntry, (entry) => {
			if (entry.type === "message" && entry.message.role === "toolResult") usage.toolCalls += 1;
			const reported = getSessionEntryUsage(entry);
			if (reported) addUsage(billed, validateProviderUsage(reported, "worker transcript usage"));
		});
		return validateAttemptUsageSnapshot(
			{ ...usage, ...usageDeltaFromProviderUsage(billed) },
			"worker transcript usage",
		);
	}

	/**
	 * Locate a bounded set of durable mailbox delivery commits without materializing or cloning the
	 * complete raw transcript. Recovery uses this only to close the narrow crash window after a
	 * control message was appended but before its mailbox acknowledgement was persisted.
	 */
	findDeliveredWorkerControlMessageIds(expectations: readonly WorkerControlTranscriptExpectation[]): Set<string> {
		if (expectations.length === 0) return new Set();
		return this.withCanonicalSessionLock(
			(sessionManager) => scanWorkerControlTranscript(sessionManager, expectations),
			true,
			"inspection",
		);
	}

	/**
	 * Atomically prove one exact worker-control identity and optionally append it. Reopening inside
	 * the canonical session-file lock makes two stale recovery owners serialize on the latest durable
	 * transcript instead of both observing absence and appending a duplicate.
	 */
	reconcileWorkerControlMessage(
		expectation: WorkerControlTranscriptExpectation,
		message: Message,
		appendIfMissing: boolean,
	): WorkerControlTranscriptReconciliation {
		if (workerControlOf(message)?.k === "host_event")
			throw new TypeError("Host events require guarded transcript consumption.");
		if (message.role !== "user" || typeof message.content !== "string" || message.content !== expectation.content) {
			throw new TypeError("Worker control transcript message does not match its expectation.");
		}
		return this.withCanonicalSessionLock(
			(sessionManager) => {
				const delivered = scanWorkerControlTranscript(sessionManager, [expectation]).has(expectation.messageId);
				if (delivered || !appendIfMissing) return { delivered, appended: false };
				const control = workerControlOf(message);
				this.appendSessionEntryLocked(sessionManager, (owner) =>
					owner.appendMessage(carryWorkerControl(workerMessageForPersistence(message), control)),
				);
				return { delivered: true, appended: true };
			},
			true,
			appendIfMissing ? "mutation" : "inspection",
		);
	}

	/** The transcript lock and runtime lock jointly fence physical append, receipt recovery and rebind. */
	withHostEventControl<T>(parentSessionId: string, operation: () => T): T {
		if (!this.roots)
			throw new WorkerConversationOwnershipError("Host event control requires a durable worker conversation.");
		return withSessionBundleAdmission(this.roots.orchestrationHome, parentSessionId, () =>
			this.withCanonicalSessionLock(() => operation()),
		);
	}

	reconcileHostEvent(
		binding: HostEventDeliveryBinding,
		message: Message,
		hostEvents: HostEventRuntime,
		mode: "consume" | "reconcile",
	): WorkerControlTranscriptReconciliation {
		const control = workerControlOf(message);
		if (
			message.role !== "user" ||
			typeof message.content !== "string" ||
			control?.k !== "host_event" ||
			!isDeepStrictEqual(control.hostEvent, binding) ||
			createHash("sha256").update(message.content).digest("hex") !== binding.contentDigest ||
			this.resumeContext.sessionId !== binding.execution.sessionId ||
			this.resumeContext.sessionFile !== binding.execution.sessionFile ||
			!this.roots
		)
			throw new TypeError("Host event does not belong to this exact worker transcript.");
		if (mode === "consume" && !isDeepStrictEqual(this.projectClaim, binding.execution.contextClaim))
			throw new WorkerConversationOwnershipError("Host event specialist context claim changed.");
		const { orchestrationHome } = this.roots;
		const transcriptReceipt = (entryId: string): HostEventTranscriptReceipt => ({
			sessionId: binding.execution.sessionId,
			sessionFile: binding.execution.sessionFile,
			entryId,
			taskId: binding.execution.taskId,
			attemptId: binding.execution.attemptId,
			messageId: binding.messageId,
			contentDigest: binding.contentDigest,
			bindingDigest: binding.bindingDigest,
		});
		return withSessionBundleAdmission(orchestrationHome, hostEvents.parentSessionId, () =>
			this.withCanonicalSessionLock(
				(sessionManager) => {
					const boundary = attemptUsageBoundaryIndex(sessionManager, binding.execution.attemptId);
					if (
						boundary >= 0 &&
						attemptUsageBoundaryIndex(sessionManager, binding.execution.attemptId, boundary + 1) >= 0
					)
						throw new WorkerConversationOwnershipError("Host event attempt has repeated transcript boundaries.");
					const nextBoundary =
						boundary < 0 ? -1 : attemptUsageBoundaryIndex(sessionManager, undefined, boundary + 1);
					const end = nextBoundary < 0 ? sessionManager.getEntryCount() : nextBoundary;
					let receipt: HostEventTranscriptReceipt | undefined;
					visitWorkerSessionEntries(
						sessionManager,
						0,
						sessionManager.getEntryCount(),
						(entry, index, persistedBytes) => {
							if (entry.type !== "message" || entry.message.role !== "user") return;
							const stored = parseWorkerControlRecord(entry.workerControl);
							if (isPlainRecord(entry.workerControl) && entry.workerControl.k === "host_event" && !stored)
								throw new WorkerConversationOwnershipError(
									"Worker transcript contains malformed host-event proof.",
								);
							if (stored?.k !== "host_event" || stored.id !== binding.messageId) return;
							if (
								receipt ||
								persistedBytes !== undefined ||
								boundary < 0 ||
								index <= boundary ||
								index >= end ||
								!isDeepStrictEqual(stored.hostEvent, binding) ||
								exactUserText(entry.message) !== message.content
							)
								throw new WorkerConversationOwnershipError(
									"Host event physical receipt conflicts with its exact binding or attempt window.",
								);
							receipt = transcriptReceipt(entry.id);
						},
					);
					if (receipt || mode === "reconcile")
						return hostEvents.guardedDelivery(binding, "reconcile", (transaction) => {
							if (receipt) transaction.consume(receipt);
							else transaction.retireUnconsumedBinding();
							return { delivered: receipt !== undefined, appended: false };
						});
					// The copy's attempt is not the transcript's open window: an execution fence, settled by
					// the copy's lifecycle owners instead of failing the run that met it.
					if (boundary < 0 || nextBoundary >= 0)
						throw new HostEventError("stale_execution", "Host event attempt window is no longer open.");
					return hostEvents.guardedDelivery(binding, "consume", (transaction) => {
						const entryId = this.appendSessionEntryLocked(sessionManager, (owner) =>
							owner.appendMessage(carryWorkerControl(workerMessageForPersistence(message), control)),
						);
						transaction.consume(transcriptReceipt(entryId));
						return { delivered: true, appended: true };
					});
				},
				mode === "reconcile",
				mode === "consume" ? "mutation" : "inspection",
			),
		);
	}

	/**
	 * Append one shared-compaction checkpoint when the current provider-visible context exceeds the
	 * explicit worker policy. The source transcript remains append-only; only the projection sent to
	 * the next provider call changes. The method is idempotent while no new messages are appended.
	 */
	async compactProviderContext(
		policy: WorkerConversationRetentionPolicy,
		signal?: AbortSignal,
	): Promise<WorkerConversationRetentionOutcome> {
		assertRetentionPolicy(policy);
		signal?.throwIfAborted();
		const preparationEntryCount = this.withCanonicalSessionLock((sessionManager) => sessionManager.getEntryCount());
		const before = this.getProviderContext();
		const beforeUsage = estimateContextTokens(before.messages);
		if (
			beforeUsage.tokens <= policy.maxContextTokens &&
			policy.admitEarlyCompaction?.(beforeUsage.tokens, before.messages) !== true
		) {
			return { status: "within_limit", context: before, contextUsage: beforeUsage };
		}

		const preparation = prepareCompaction(
			this.sessionManager.getBranch(),
			{
				enabled: true,
				// Store-only cut-point fallback; controller-provided verified generator owns model reserve/retry policy.
				reserveTokens: Math.max(1, Math.floor(policy.maxContextTokens / 4)),
				keepRecentTokens: policy.keepRecentTokens,
				triggerPercent: 0,
			},
			{ parentInputs: this.sessionManager.getParentCompactionInputs() },
		);
		if (!preparation) {
			return { status: "cannot_compact", context: before, contextUsage: beforeUsage };
		}

		let result: CompactionResult;
		let status: WorkerConversationRetentionOutcome["status"] = "compacted_deterministic";
		if (policy.generateVerifiedCompaction) {
			try {
				const verified = await policy.generateVerifiedCompaction(preparation);
				signal?.throwIfAborted();
				assertApplicableCompactionResult(verified, preparation);
				result = {
					...verified,
					...(preparation.coveredThroughEntryId
						? { coveredThroughEntryId: preparation.coveredThroughEntryId }
						: {}),
					...(preparation.summarizedGapEntryIds !== undefined
						? { summarizedGapEntryIds: [...preparation.summarizedGapEntryIds] }
						: {}),
				};
				status = "compacted_verified";
			} catch {
				// Retiring owner must not append a fallback after cancellation/suspension releases its fence.
				signal?.throwIfAborted();
				const failedUsage = policy.getFailedCompactionUsage?.();
				result = {
					...createDeterministicCompaction(preparation),
					...(failedUsage ? { usage: structuredClone(failedUsage) } : {}),
				};
			}
		} else {
			result = createDeterministicCompaction(preparation);
		}

		signal?.throwIfAborted();
		this.appendSessionEntry((sm) => {
			if (sm.getEntryCount() !== preparationEntryCount)
				throw new WorkerConversationOwnershipError(
					"Worker conversation changed while its compaction checkpoint was generated.",
				);
			return sm.appendCompaction(
				result.summary,
				result.firstKeptEntryId,
				result.tokensBefore,
				compactionToolActivationDetails(sm.getBranch(), result, policy.toolActivationSurface, sm.getSessionId()),
				false,
				result.usage,
				result.retention,
				result.coveredThroughEntryId,
				result.summarizedGapEntryIds,
			);
		});
		const context = this.getProviderContext();
		const tokensBefore = estimateCharacterTokens(before.messages);
		return {
			status,
			context,
			contextUsage: estimateContextTokens(context.messages),
			compacted: { tokensBefore, tokensAfter: estimateCharacterTokens(context.messages), usage: result.usage },
		};
	}

	/** Append one already-authorized worker message to the canonical transcript. */
	appendMessage(message: WorkerTranscriptMessage, origin?: AgentMessageOrigin): string {
		const control = workerControlOf(message);
		if (control?.k === "host_event") throw new TypeError("Host events require guarded transcript consumption.");
		return this.appendSessionEntry((sessionManager) =>
			sessionManager.appendMessage(carryWorkerControl(workerMessageForPersistence(message), control), origin),
		);
	}

	/**
	 * Record one accepted provider request of this worker as a `request_snapshot` entry, the same
	 * bounded shape the owner session writes (see request-snapshot-fingerprints.ts). Lifecycle
	 * entries are not transcript messages: transcript reconciliation (`commitTranscript`) and the
	 * provider projection skip them, so a snapshot may sit anywhere between two messages. Without
	 * it a worker's request start time and reasoning level were unrecoverable from its conversation.
	 */
	appendRequestSnapshot(context: ProviderRequestSnapshotContext): {
		entryId: string;
		snapshot: SessionRequestSnapshotInput;
	} {
		let snapshot: SessionRequestSnapshotInput | undefined;
		const entryId = this.appendSessionEntry((sessionManager) => {
			snapshot = buildRequestSnapshotInput(context, sessionManager);
			return sessionManager.appendRequestSnapshot(snapshot);
		});
		if (!snapshot) throw new Error("Worker request snapshot was appended without being built.");
		return { entryId, snapshot };
	}

	private appendSessionEntry(operation: (sessionManager: SessionManager) => string): string {
		return this.withCanonicalSessionLock((sessionManager) =>
			this.appendSessionEntryLocked(sessionManager, operation),
		);
	}

	private appendSessionEntryLocked(
		sessionManager: SessionManager,
		operation: (sessionManager: SessionManager) => string,
	): string {
		const beforeCount = sessionManager.getEntryCount();
		const head = this.core.head;
		let entryId: string;
		let encodedEntry: string | undefined;
		try {
			if (head) {
				({ entryId, encodedEntry } = sessionManager.capturePersistedAppend(() => operation(sessionManager)));
			} else {
				entryId = operation(sessionManager);
			}
		} catch (error) {
			this.core.invalid = true;
			throw error;
		}
		if (sessionManager.getEntryCount() !== beforeCount + 1) {
			this.core.invalid = true;
			throw new WorkerConversationOwnershipError("Worker conversation append did not advance exactly one entry.");
		}
		if (!head || encodedEntry === undefined) return entryId;
		const entry = sessionManager.getEntry(entryId);
		if (!entry) {
			this.core.invalid = true;
			throw new WorkerConversationOwnershipError("Worker conversation appended entry is unavailable.");
		}
		try {
			this.core.head = advanceWorkerSessionHeadAfterOwnedAppend(this.resumeContext.sessionFile!, head, encodedEntry);
		} catch (error) {
			this.core.invalid = true;
			throw error;
		}
		if (entry.type === "message") {
			try {
				sessionManager.releasePersistedMessagePayload(entryId);
			} catch (error) {
				this.core.invalid = true;
				throw error;
			}
		}
		this.core.invalid = false;
		return entryId;
	}

	private reopenVerifiedSessionManagerLocked(
		expectedEntryCount: number,
		failure: "recovery state" | "appended suffix",
	): SessionManager {
		const sessionFile = this.resumeContext.sessionFile!;
		const sessionDir = this.resumeContext.sessionDir ?? dirname(sessionFile);
		const sessionManager = SessionManager.openCanonical(sessionFile, this.roots!, sessionDir);
		if (
			sessionManager.getSessionId() !== this.resumeContext.sessionId ||
			sessionManager.getCwd() !== resolve(this.resumeContext.cwd) ||
			sessionManager.getEntryCount() !== expectedEntryCount
		) {
			throw new WorkerConversationOwnershipError(`Worker conversation ${failure} is invalid.`);
		}
		assertLinearWorkerSession(sessionManager);
		return sessionManager;
	}

	private synchronizeCoreLocked(allowExternalAppend: boolean): void {
		const sessionFile = this.resumeContext.sessionFile;
		if (!sessionFile) return;
		if (this.metadataFile && this.core.metadataRevision) {
			const metadataRevision = readWorkerConversationFileRevision(this.metadataFile);
			if (!sameWorkerConversationFileRevision(this.core.metadataRevision, metadataRevision)) {
				harnessLog.warn("workers", "a worker conversation's metadata changed under another owner", {
					sessionId: this.resumeContext.sessionId,
				});
				throw new WorkerConversationOwnershipError("Worker conversation metadata changed under a different owner.");
			}
		}
		const currentRevision = readWorkerConversationFileRevision(sessionFile);
		const head = this.core.head;
		if (!this.core.invalid && head && sameWorkerConversationFileRevision(head.revision, currentRevision)) return;
		const scanned = scanWorkerSessionFile(
			sessionFile,
			this.resumeContext.sessionId,
			this.resumeContext.cwd,
			head?.entryCount,
		);
		if (!head) {
			if (scanned.entryCount !== this.sessionManager.getEntryCount()) {
				throw new WorkerConversationOwnershipError("Worker conversation session entries are invalid.");
			}
			this.core.head = scanned;
			this.core.invalid = false;
			return;
		}
		if (scanned.revision.dev !== head.revision.dev || scanned.revision.ino !== head.revision.ino) {
			throw new WorkerConversationOwnershipError("Worker conversation file identity changed.");
		}
		if (
			scanned.headerDigest !== head.headerDigest ||
			scanned.entryCount < head.entryCount ||
			scanned.prefixDigest !== head.entryDigest
		) {
			throw new WorkerConversationOwnershipError("Worker conversation durable prefix changed.");
		}
		if (scanned.entryCount === head.entryCount) {
			if (scanned.entryDigest !== head.entryDigest) {
				throw new WorkerConversationOwnershipError("Worker conversation durable content changed.");
			}
			if (this.core.invalid || this.sessionManager.getEntryCount() !== scanned.entryCount) {
				this.sessionManager = this.reopenVerifiedSessionManagerLocked(scanned.entryCount, "recovery state");
				this.core.generation += 1;
			}
			this.core.head = scanned;
			this.core.invalid = false;
			return;
		}
		if (!allowExternalAppend) {
			throw new WorkerConversationOwnershipError("Worker conversation advanced under a different owner.");
		}
		if (this.core.activeTranscriptCursors > 0) {
			throw new WorkerConversationOwnershipError(
				"Worker conversation advanced while a transcript commit was active.",
			);
		}
		this.sessionManager = this.reopenVerifiedSessionManagerLocked(scanned.entryCount, "appended suffix");
		this.core.head = scanned;
		this.core.invalid = false;
		this.core.generation += 1;
	}

	/** Store-only refresh while the canonical session-file lock is already held. */
	refreshCachedCoreLocked(): void {
		this.synchronizeCoreLocked(true);
	}

	private captureTranscriptCommitCursorLocked(sessionManager: SessionManager): WorkerTranscriptCommitCursor {
		const cursor: WorkerTranscriptCommitCursor = Object.freeze({ kind: "worker-transcript-suffix-v1" });
		workerTranscriptCommitCursorStates.set(cursor, {
			core: this.core,
			entryIndex: sessionManager.getEntryCount(),
			generation: this.core.generation,
			status: "active",
		});
		this.core.activeTranscriptCursors += 1;
		return cursor;
	}

	/** Atomically capture the provider projection and the raw-entry cursor that immediately follows it. */
	beginTranscriptCommit(): { history: Message[]; cursor: WorkerTranscriptCommitCursor } {
		return this.withCanonicalSessionLock((sessionManager) => ({
			history: this.providerHistory.replay(this, sessionManager, !!this.core.head, this.hasActiveTranscriptCommit()),
			cursor: this.captureTranscriptCommitCursorLocked(sessionManager),
		}));
	}

	private withCanonicalSessionLock<Result>(
		operation: (sessionManager: SessionManager) => Result,
		allowExternalAppend = false,
		intent: "mutation" | "inspection" = "mutation",
	): Result {
		const sessionFile = this.resumeContext.sessionFile;
		if (!sessionFile) return operation(this.sessionManager);
		const { roots } = this;
		if (!roots) throw new Error("Worker conversation cannot lock a persisted transcript without its storage roots.");
		const run = () => {
			const borrowedScope = currentSynchronousFileLockScope(sessionFile);
			return withFileLockSync(
				sessionFile,
				() => {
					this.synchronizeCoreLocked(allowExternalAppend);
					const sessionManager = this.sessionManager;
					assertProjectConversationAccess(
						readWorkerConversationMetadata(this.metadataFile!).metadata,
						sessionManager,
						this.projectClaim,
						intent,
					);
					if (
						sessionManager.getSessionId() !== this.resumeContext.sessionId ||
						sessionManager.getCwd() !== resolve(this.resumeContext.cwd)
					) {
						throw new Error("Worker conversation changed identity while acquiring its transcript lock.");
					}
					return intent === "mutation" && this.projectClaim
						? withWorkerTranscriptContinuation(roots, sessionManager, this.projectClaim, () =>
								operation(sessionManager),
							)
						: operation(sessionManager);
				},
				{ ...EXISTING_WORKER_FILE_LOCK_OPTIONS, ...(borrowedScope ? { borrowedScope } : {}) },
			);
		};
		if (intent === "mutation" && !this.projectClaim) {
			const parent = readWorkerConversationMetadata(this.metadataFile!).metadata.parentSessionId;
			if (!parent) throw new Error("Worker mutation requires its birth parent identity.");
			return withSessionBundleAdmission(roots.orchestrationHome, parent, run);
		}
		return run();
	}

	/** Commit only the bounded child-loop suffix captured by an opaque raw-entry cursor. */
	captureTranscriptCommitCursor(): WorkerTranscriptCommitCursor {
		return this.withCanonicalSessionLock((sessionManager) =>
			this.captureTranscriptCommitCursorLocked(sessionManager),
		);
	}

	abortTranscriptCommit(cursor: WorkerTranscriptCommitCursor): void {
		const state = workerTranscriptCommitCursorStates.get(cursor);
		if (!state || state.core !== this.core) {
			throw new WorkerConversationOwnershipError("Worker transcript cursor belongs to a different conversation.");
		}
		if (state.status === "active") {
			state.status = "aborted";
			this.core.activeTranscriptCursors -= 1;
		}
	}

	commitTranscript(
		cursor: WorkerTranscriptCommitCursor,
		suffix: readonly WorkerTranscriptMessage[],
		options?: { appendMissing?: boolean },
	): number {
		const state = workerTranscriptCommitCursorStates.get(cursor);
		if (!state || state.core !== this.core) {
			throw new WorkerConversationOwnershipError("Worker transcript cursor belongs to a different conversation.");
		}
		const normalizedSuffix = suffix.map((message) => workerMessageForPersistence(message));
		if (state.status === "aborted") {
			throw new WorkerConversationOwnershipError("Worker transcript cursor is no longer active.");
		}
		if (state.status === "committed") {
			if (!equalWorkerTranscriptValues(state.committedSuffix, normalizedSuffix)) {
				throw new WorkerConversationOwnershipError(
					"Worker transcript cursor replay conflicts with its committed suffix.",
				);
			}
			return 0;
		}
		return this.withCanonicalSessionLock((sessionManager) => {
			if (state.generation !== this.core.generation) {
				throw new WorkerConversationOwnershipError(
					"Worker transcript cursor was invalidated by owner replacement.",
				);
			}
			let persistedMessages = 0;
			let divergenceIndex: number | undefined;
			let divergenceDetail = "";
			visitWorkerSessionEntries(sessionManager, state.entryIndex, sessionManager.getEntryCount(), (entry) => {
				if (divergenceIndex !== undefined) return;
				const persisted = rawWorkerTranscriptMessage(entry);
				if (!persisted) return;
				const candidate = normalizedSuffix[persistedMessages];
				if (!candidate) {
					divergenceIndex = persistedMessages;
					divergenceDetail = ` (persisted ${describeTranscriptMessage(persisted)}, no message in the suffix)`;
					return;
				}
				const emittedPersisted = modelEmittedMessage(workerMessageForPersistence(persisted));
				const emittedCandidate = modelEmittedMessage(candidate);
				if (!equalWorkerTranscriptValues(emittedPersisted, emittedCandidate)) {
					divergenceIndex = persistedMessages;
					divergenceDetail = ` (persisted ${describeTranscriptMessage(emittedPersisted)}, suffix ${describeTranscriptMessage(emittedCandidate)}; differing fields: ${differingFields(emittedPersisted, emittedCandidate)})`;
				}
				persistedMessages += 1;
			});
			if (divergenceIndex !== undefined) {
				if (divergenceIndex >= normalizedSuffix.length) {
					throw new Error("Worker conversation suffix is shorter than its persisted raw context.");
				}
				throw new Error(
					`Worker conversation suffix diverges from persisted context at message ${divergenceIndex}${divergenceDetail}.`,
				);
			}
			if (options?.appendMissing === false && persistedMessages < normalizedSuffix.length) {
				throw new WorkerConversationOwnershipError(
					"Worker conversation is missing callback-persisted transcript suffix entries.",
				);
			}
			// Prepare detached append copies first. The manager can release their payloads in place,
			// while replay must keep the original normalized suffix without cold-file reads.
			const missingMessages = normalizedSuffix.slice(persistedMessages).map((message, index) => {
				const control = workerControlOf(suffix[persistedMessages + index]!);
				if (control?.k === "host_event")
					throw new WorkerConversationOwnershipError(
						"Missing host event consumption cannot be appended through generic transcript reconciliation.",
					);
				return carryWorkerControl(clonePersistableWorkerMessage(message), control);
			});
			for (const message of missingMessages) {
				this.appendSessionEntryLocked(sessionManager, (owner) => owner.appendMessage(message));
			}
			state.committedSuffix = normalizedSuffix;
			state.status = "committed";
			this.core.activeTranscriptCursors -= 1;
			return normalizedSuffix.length - persistedMessages;
		});
	}

	/** Return an isolated copy suitable for durable orchestration/process-resume state. */
	getResumeContext(): AgentResumeContext {
		return cloneResumeContext(this.resumeContext);
	}
}
function assertRetentionPolicy(policy: WorkerConversationRetentionPolicy): void {
	if (!Number.isSafeInteger(policy.maxContextTokens) || policy.maxContextTokens < 2) {
		throw new TypeError("Worker conversation maximum context tokens must be an integer of at least 2.");
	}
	if (
		!Number.isSafeInteger(policy.keepRecentTokens) ||
		policy.keepRecentTokens < 1 ||
		policy.keepRecentTokens >= policy.maxContextTokens
	) {
		throw new TypeError("Worker conversation retained context tokens must be an integer below the maximum.");
	}
}

function assertApplicableCompactionResult(result: CompactionResult, preparation: CompactionPreparation): void {
	if (
		!result ||
		typeof result.summary !== "string" ||
		result.firstKeptEntryId !== preparation.firstKeptEntryId ||
		result.tokensBefore !== preparation.tokensBefore
	) {
		throw new Error("Worker verified compaction result does not match the prepared durable transcript.");
	}
}

/** Creates and reopens canonical SessionManager transcripts for logical Pi worker lanes. */
export class WorkerConversationStore {
	/** Active views own an exact shared core; the durable JSONL file owns it after the last view. */
	private readonly cachedCores = new WeakValueCache<string, CachedWorkerConversationCore>();

	/** Projects an existing native binding without opening, creating or claiming its transcript. */
	static transcriptReferenceForBinding(
		orchestrationHome: OrchestrationHome,
		parentSessionId: string,
		binding: Pick<AgentBindingContract, "agentId" | "contextOrigin" | "resumeContext">,
	): string | undefined {
		const context = binding.resumeContext;
		if (context.provider !== "pi" || !context.sessionFile) return undefined;
		const identity = binding.contextOrigin ?? { parentSessionId, logicalAgentId: binding.agentId };
		try {
			const reference = encodeWorkerTranscriptReference(identity);
			const location = workerTranscriptLocation(orchestrationHome, identity);
			if (!matchesWorkerTranscriptLocation(context, location)) return undefined;
			return reference;
		} catch {
			return undefined;
		}
	}

	/** Pure planned identity for allocation journaling before the transcript is created. */
	static describe(options: CreateWorkerConversationOptions): AgentResumeContext {
		return expectedResumeContext(options);
	}

	/** Mailbox mutations and ownership transfer serialize on this same transcript lock. */
	static withProjectMailboxMutation<T>(
		{ agentDir, orchestrationHome }: WorkerConversationRoots,
		reference: WorkerMailboxContextReference,
		parentSessionId: string,
		claim: SpecialistContextClaim | undefined,
		operation: () => T,
	): T {
		const file = assertWorkerConversationFile(orchestrationHome, reference.sessionFile, reference.sessionId);
		return withFileLockSync(
			file,
			() => {
				const metadata = readWorkerConversationMetadata(workerConversationMetadataFile(file)).metadata;
				assertExactConversationMetadataValue(
					metadata,
					metadata.resumeContext,
					reference.logicalAgentId,
					reference.parentSessionId,
				);
				if (
					metadata.resumeContext.sessionId !== reference.sessionId ||
					metadata.resumeContext.sessionFile !== file ||
					!metadata.projectContext ||
					claim?.parentSessionId !== parentSessionId
				)
					throw new Error("Worker mailbox project claim is missing or foreign.");
				assertProjectConversationAccess(
					metadata,
					SessionManager.openReadOnly(file, { agentDir, orchestrationHome }),
					claim,
				);
				return operation();
			},
			EXISTING_WORKER_FILE_LOCK_OPTIONS,
		);
	}

	bindProjectMailbox(
		roots: WorkerConversationRoots,
		parentSessionId: string,
		agentId: string,
		conversation: WorkerConversation,
	): void {
		const { orchestrationHome } = roots;
		const context = conversation.getResumeContext();
		const binding = this.getProjectContextBinding({ ...roots, resumeContext: context });
		if (!binding || !context.sessionFile) throw new Error("Worker project binding is missing.");
		const reference = {
			parentSessionId: binding.reference.parentSessionId,
			logicalAgentId: binding.reference.logicalAgentId,
			sessionId: context.sessionId,
			sessionFile: context.sessionFile,
		};
		const mailbox = workerMailboxPath(orchestrationHome, parentSessionId, agentId);
		withSessionBundleAdmission(orchestrationHome, parentSessionId, () =>
			withFileLockSync(mailbox, () =>
				WorkerConversationStore.withProjectMailboxMutation(
					roots,
					reference,
					parentSessionId,
					conversation.getProjectClaim(),
					() => bindWorkerMailboxRecord(mailbox, reference, parentSessionId, agentId),
				),
			),
		);
	}

	getProjectContextBinding(
		options: OpenWorkerConversationOptions,
	):
		| { specializationKey: string; reference: WorkerProjectContextReference; ownership: SpecialistContextOwnership }
		| undefined {
		const context = options.resumeContext;
		if (!context.sessionFile) return undefined;
		const sessionFile = assertWorkerConversationFile(
			options.orchestrationHome,
			context.sessionFile,
			context.sessionId,
		);
		return withFileLockSync(
			sessionFile,
			() => {
				const metadata = assertExactConversationMetadata(
					workerConversationMetadataFile(sessionFile),
					context,
					options.expectedLogicalAgentId,
				);
				this.openExisting(options, { recoverBirthContextPrefix: false });
				const enrollment = projectEnrollmentKey(SessionManager.openReadOnly(sessionFile, options));
				if (enrollment !== metadata.projectContext?.specializationKey)
					throw new Error("Worker project enrollment changed.");
				if (!metadata.projectContext) return undefined;
				if (!metadata.parentSessionId) throw new Error("Worker project birth parent is missing.");
				return {
					specializationKey: metadata.projectContext.specializationKey,
					reference: {
						parentSessionId: metadata.parentSessionId,
						logicalAgentId: metadata.logicalAgentId,
						resumeContext: cloneResumeContext(context),
					},
					ownership: normalizeSpecialistContextOwnership(metadata.projectContext.ownership),
				};
			},
			EXISTING_WORKER_FILE_LOCK_OPTIONS,
		);
	}

	inspectProjectContext(
		agentDir: string,
		orchestrationHome: OrchestrationHome,
		reference: WorkerProjectContextReference,
		specializationKey: string,
	): SpecialistContextOwnership {
		const binding = this.getProjectContextBinding({
			agentDir,
			orchestrationHome,
			resumeContext: reference.resumeContext,
			expectedLogicalAgentId: reference.logicalAgentId,
		});
		if (
			!binding ||
			binding.specializationKey !== specializationKey ||
			binding.reference.parentSessionId !== reference.parentSessionId
		)
			throw new Error("Worker project specialization changed.");
		return binding.ownership;
	}

	/** Settle only a never-dispatched setup: preserve enrolled context, discard only an unenrolled receipt. */
	settleCancelledProjectSetup(
		input: {
			agentDir: string;
			orchestrationHome: OrchestrationHome;
			reference: WorkerProjectContextReference;
			specializationKey: string;
			owner: SpecialistContextOwner;
			withQuiescence(operation: () => void): boolean;
			beforeRelease?(conversation: WorkerConversation | undefined): void;
		},
		operation: (enrolled: boolean) => void,
	): void {
		const { agentDir, orchestrationHome, reference } = input;
		const context = reference.resumeContext;
		if (!context.sessionFile) throw new Error("Worker allocation transcript identity is missing.");
		const file = assertWorkerConversationFile(orchestrationHome, context.sessionFile, context.sessionId);
		withSessionBundleAdmission(orchestrationHome, reference.parentSessionId, () => {
			const settled = input.withQuiescence(() =>
				withFileLockSync(file, () => {
					const metadataFile = workerConversationMetadataFile(file);
					const metadata = existsSync(metadataFile)
						? assertExactConversationMetadata(
								metadataFile,
								context,
								reference.logicalAgentId,
								reference.parentSessionId,
							)
						: undefined;
					const project = metadata?.projectContext;
					let conversation: WorkerConversation | undefined;
					if (project && (!existsSync(file) || project.specializationKey !== input.specializationKey))
						throw new Error("Worker allocation enrollment cannot be reconciled.");
					if (existsSync(file)) {
						conversation = this.openExisting(
							{
								agentDir,
								orchestrationHome,
								resumeContext: context,
								expectedLogicalAgentId: reference.logicalAgentId,
							},
							{ parentSessionId: reference.parentSessionId, recoverBirthContextPrefix: false },
						);
						if (conversation.hasActiveTranscriptCommit())
							throw new Error("Worker transcript commit is still active.");
						if (
							projectEnrollmentKey(SessionManager.openReadOnly(file, { agentDir, orchestrationHome })) !==
							project?.specializationKey
						)
							throw new Error("Worker allocation enrollment evidence changed.");
					}
					const claim = { ...input.owner, generation: 1 };
					// A retained receipt may complete after idle publication but before the directory write.
					const alreadyReleased =
						project?.ownership.state === "idle" && isDeepStrictEqual(project.ownership.claim, claim);
					if (project && !alreadyReleased) assertSpecialistContextClaim(project.ownership, claim);
					input.beforeRelease?.(conversation);
					if (project && metadata && !alreadyReleased)
						writeWorkerConversationMetadata(metadataFile, {
							...metadata,
							projectContext: { ...project, ownership: releaseSpecialistContext(project.ownership, claim) },
						});
					operation(project !== undefined);
				}),
			);
			if (!settled) throw new Error("Worker setup has pending mailbox obligations.");
		});
	}

	/** Caller has positively admitted the specialization; transfer and writes share the transcript lock. */
	claimProjectContext(
		options: OpenWorkerConversationOptions & {
			owner: SpecialistContextOwner;
			specializationKey: string;
			/** Host proof is re-read under the ownership lock, before either release or transfer. */
			assertBusyRecovery?: (ownership: SpecialistContextOwnership) => void;
		},
	): WorkerConversation {
		const context = options.resumeContext;
		if (!context.sessionFile || !/^[a-f0-9]{64}$/.test(options.specializationKey))
			throw new Error("Invalid project context claim.");
		const sessionFile = assertWorkerConversationFile(
			options.orchestrationHome,
			context.sessionFile,
			context.sessionId,
		);
		const birthMetadata = assertExactConversationMetadata(
			workerConversationMetadataFile(sessionFile),
			context,
			options.expectedLogicalAgentId,
		);
		const birthParent = birthMetadata.parentSessionId;
		if (!birthParent) throw new Error("Worker project birth parent is missing.");
		const mailbox = workerMailboxPath(options.orchestrationHome, birthParent, birthMetadata.logicalAgentId);
		return withSessionBundleAdmission(options.orchestrationHome, birthParent, () =>
			withFileLockSync(mailbox, () =>
				withFileLockSync(
					sessionFile,
					() => {
						const previous = this.openExisting(options, { recoverBirthContextPrefix: false });
						if (previous.hasActiveTranscriptCommit())
							throw new Error("Worker transcript commit is still active.");
						const file = workerConversationMetadataFile(sessionFile);
						const metadata = assertExactConversationMetadata(
							file,
							context,
							options.expectedLogicalAgentId,
							birthParent,
						);
						const session = SessionManager.openCanonical(sessionFile, options, dirname(sessionFile));
						const enrollment = projectEnrollmentKey(session);
						if (enrollment !== metadata.projectContext?.specializationKey)
							throw new Error("Worker project enrollment changed.");
						if (
							metadata.projectContext &&
							metadata.projectContext.specializationKey !== options.specializationKey
						)
							throw new Error("Worker project specialization changed.");
						if (!metadata.projectContext && metadata.parentSessionId !== options.owner.parentSessionId)
							throw new Error("Cannot enroll a foreign worker history.");
						let previousOwnership = metadata.projectContext?.ownership;
						if (previousOwnership?.state === "busy" && options.assertBusyRecovery) {
							options.assertBusyRecovery(normalizeSpecialistContextOwnership(previousOwnership));
							previousOwnership = releaseSpecialistContext(previousOwnership, previousOwnership.claim);
						}
						const ownership = previousOwnership
							? acquireSpecialistContext(previousOwnership, options.owner)
							: createSpecialistContextOwnership(options.owner);
						bindWorkerMailboxRecord(
							mailbox,
							{
								parentSessionId: birthParent,
								logicalAgentId: metadata.logicalAgentId,
								sessionId: context.sessionId,
								sessionFile,
							},
							birthParent,
							metadata.logicalAgentId,
						);
						writeWorkerConversationMetadata(file, {
							...metadata,
							projectContext: { specializationKey: options.specializationKey, ownership },
						});
						if (!enrollment)
							withWorkerTranscriptContinuation(
								options,
								session,
								ownership.claim,
								() =>
									session.appendCustomEntry(WORKER_PROJECT_ENROLLMENT_CUSTOM_TYPE, {
										specializationKey: options.specializationKey,
									}),
								true,
							);
						this.cachedCores.delete(sessionFile);
						return this.openExisting(
							{ ...options, projectClaim: ownership.claim },
							{ recoverBirthContextPrefix: false },
						);
					},
					EXISTING_WORKER_FILE_LOCK_OPTIONS,
				),
			),
		);
	}

	/**
	 * Reserve a closed owner's unfinished context without settling or rewriting its mailbox obligations.
	 * The controller supplies physical-settlement proof; this adapter owns mailbox/transcript serialization.
	 */
	handoffProjectContext(
		options: OpenWorkerConversationOptions & {
			parentSessionId: string;
			agentId: string;
			assertSettled(): void;
		},
	): void {
		const context = options.resumeContext;
		const claim = options.projectClaim;
		if (!context.sessionFile || !claim || claim.parentSessionId !== options.parentSessionId)
			throw new Error("Worker handoff claim is missing or foreign.");
		const sessionFile = assertWorkerConversationFile(
			options.orchestrationHome,
			context.sessionFile,
			context.sessionId,
		);
		const mailbox = workerMailboxPath(options.orchestrationHome, options.parentSessionId, options.agentId);
		withFileLockSync(
			mailbox,
			() =>
				withFileLockSync(
					sessionFile,
					() => {
						const file = workerConversationMetadataFile(sessionFile);
						const metadata = assertExactConversationMetadata(file, context, options.expectedLogicalAgentId);
						const record = readWorkerMailboxRecord(mailbox);
						if (
							!metadata.projectContext ||
							!isDeepStrictEqual(record.reference, {
								parentSessionId: metadata.parentSessionId,
								logicalAgentId: metadata.logicalAgentId,
								sessionId: context.sessionId,
								sessionFile,
							}) ||
							!isPlainRecord(record.mailbox) ||
							record.mailbox.parentSessionId !== options.parentSessionId ||
							record.mailbox.agentId !== options.agentId
						)
							throw new Error("Worker handoff mailbox context is missing or changed.");
						const conversation = this.openExisting(options, { recoverBirthContextPrefix: false });
						if (conversation.hasActiveTranscriptCommit())
							throw new Error("Worker transcript commit is still active.");
						assertProjectConversationAccess(metadata, SessionManager.openReadOnly(sessionFile, options), claim);
						options.assertSettled();
						writeWorkerConversationMetadata(file, {
							...metadata,
							projectContext: {
								...metadata.projectContext,
								ownership: handoffSpecialistContext(metadata.projectContext.ownership, claim),
							},
						});
					},
					EXISTING_WORKER_FILE_LOCK_OPTIONS,
				),
			EXISTING_WORKER_FILE_LOCK_OPTIONS,
		);
	}

	/** Availability is published only by the executing view after its outer executor has settled. */
	releaseProjectContext(conversation: WorkerConversation): void {
		const context = conversation.getResumeContext();
		const claim = conversation.getProjectClaim();
		if (!context.sessionFile || !claim) throw new Error("Worker project claim is missing.");
		withFileLockSync(
			context.sessionFile,
			() => {
				if (conversation.hasActiveTranscriptCommit()) throw new Error("Worker transcript commit is still active.");
				const file = workerConversationMetadataFile(context.sessionFile!);
				const metadata = assertExactConversationMetadata(file, context);
				if (!metadata.projectContext) throw new Error("Worker project enrollment is missing.");
				writeWorkerConversationMetadata(file, {
					...metadata,
					projectContext: {
						...metadata.projectContext,
						ownership: releaseSpecialistContext(metadata.projectContext.ownership, claim),
					},
				});
			},
			EXISTING_WORKER_FILE_LOCK_OPTIONS,
		);
	}

	clearCache(): void {
		for (const cached of this.cachedCores.values()) {
			if (cached.activeTranscriptCursors > 0) {
				throw new WorkerConversationOwnershipError(
					"Worker conversation cache cannot be cleared during an active transcript commit.",
				);
			}
		}
		this.cachedCores.clear();
	}

	create(options: CreateWorkerConversationOptions): WorkerConversation {
		const resumeContext = expectedResumeContext(options);
		const sessionFile = resumeContext.sessionFile!;
		return withSessionBundleAdmission(options.orchestrationHome, options.parentSessionId, () =>
			withFileLockSync(sessionFile, () => this.createLocked(options, resumeContext)),
		);
	}

	private createLocked(
		options: CreateWorkerConversationOptions,
		resumeContext: AgentResumeContext,
	): WorkerConversation {
		const sessionDir = resumeContext.sessionDir!;
		const sessionFile = resumeContext.sessionFile!;
		const metadataFile = workerConversationMetadataFile(sessionFile);
		if (existsSync(sessionFile)) {
			throw new Error(`Worker conversation already exists for logical agent '${options.logicalAgentId}'.`);
		}
		if (options.birthContextForkReference) {
			// Validate the content-addressed snapshot before publishing either conversation file.
			openWorkerBirthContext(
				options.orchestrationHome,
				options.parentSessionId,
				options.logicalAgentId,
				options.birthContextForkReference,
			);
		}

		// SessionManager intentionally defers a brand-new header until its first assistant message.
		// A worker must be resumable after its first user/tool message, so atomically seed the exact
		// SessionManager header and immediately reopen it through SessionManager for all later writes.
		const seed = SessionManager.create(resumeContext.cwd, options, sessionDir, {
			id: resumeContext.sessionId,
		});
		const header = seed.getHeader();
		if (!header) throw new Error("Unable to create a worker conversation session header.");
		if (existsSync(metadataFile)) {
			const metadata = assertExactConversationMetadata(
				metadataFile,
				resumeContext,
				options.logicalAgentId,
				options.parentSessionId,
			);
			if (metadata.projectContext)
				throw new Error("Enrolled worker transcript is missing; refusing to recreate it.");
			if (
				options.birthContextForkReference &&
				metadata.birthContextForkReference &&
				!isDeepStrictEqual(options.birthContextForkReference, metadata.birthContextForkReference)
			) {
				throw new Error("Worker conversation birth context reference conflicts with the persisted transcript.");
			}
			const reference = options.birthContextForkReference ?? metadata.birthContextForkReference;
			if (reference) {
				openWorkerBirthContext(
					options.orchestrationHome,
					options.parentSessionId,
					options.logicalAgentId,
					reference,
				);
			}
			writeWorkerConversationMetadata(metadataFile, {
				...metadata,
				parentSessionId: options.parentSessionId,
				...(reference ? { birthContextForkReference: reference } : {}),
				usageAccountingVersion: 1,
			});
		} else {
			// Metadata lands first: a crash leaves no visible conversation until the ordinary session
			// header is atomically published, while a later ensure can validate the exact intended identity.
			writeWorkerConversationMetadata(metadataFile, {
				logicalAgentId: options.logicalAgentId,
				parentSessionId: options.parentSessionId,
				resumeContext,
				...(options.birthContextForkReference
					? { birthContextForkReference: options.birthContextForkReference }
					: {}),
				usageAccountingVersion: 1,
			});
		}
		withSessionFileMutation(options, sessionFile, resumeContext.sessionId, "create", () =>
			writeFileAtomicSync(sessionFile, `${stringifySessionJson(header)}\n`),
		);
		const conversation = this.recoverBirthContextLocked(options, resumeContext);
		harnessLog.info("workers", "a worker conversation was created", {
			logicalAgentId: options.logicalAgentId,
			sessionId: resumeContext.sessionId,
		});
		return conversation;
	}

	private recoverBirthContextLocked(
		options: CreateWorkerConversationOptions,
		resumeContext: AgentResumeContext,
	): WorkerConversation {
		return this.openExisting(
			{
				agentDir: options.agentDir,
				orchestrationHome: options.orchestrationHome,
				resumeContext,
				expectedLogicalAgentId: options.logicalAgentId,
				projectClaim: options.projectClaim,
			},
			{
				parentSessionId: options.parentSessionId,
				birthContextForkReference: options.birthContextForkReference,
				recoverBirthContextPrefix: true,
			},
		);
	}

	/** Open the one canonical transcript or atomically create it with the exact same durable identity. */
	ensure(options: CreateWorkerConversationOptions): WorkerConversation {
		const resumeContext = expectedResumeContext(options);
		const sessionFile = resumeContext.sessionFile!;
		return withSessionBundleAdmission(options.orchestrationHome, options.parentSessionId, () =>
			withFileLockSync(sessionFile, () => {
				if (!existsSync(sessionFile)) return this.createLocked(options, resumeContext);
				return this.recoverBirthContextLocked(options, resumeContext);
			}),
		);
	}

	open(options: OpenWorkerConversationOptions): WorkerConversation {
		const context = options.resumeContext;
		if (context.provider !== "pi" || !context.sessionFile) {
			return this.openExisting(options, { recoverBirthContextPrefix: false });
		}
		assertValidSessionId(context.sessionId);
		const sessionFile = assertWorkerConversationFile(
			options.orchestrationHome,
			context.sessionFile,
			context.sessionId,
		);
		return withFileLockSync(
			sessionFile,
			() => this.openExisting(options, { recoverBirthContextPrefix: false }),
			EXISTING_WORKER_FILE_LOCK_OPTIONS,
		);
	}

	private openExisting(
		options: OpenWorkerConversationOptions,
		birthContext: {
			parentSessionId?: string;
			birthContextForkReference?: WorkerContextForkReference;
			recoverBirthContextPrefix: boolean;
		},
	): WorkerConversation {
		const context = cloneResumeContext(options.resumeContext);
		if (context.provider !== "pi") throw new TypeError("Only Pi worker conversations can be reopened.");
		if (!context.sessionFile)
			throw new TypeError("A persisted worker session file is required to reopen a conversation.");
		if (!context.cwd.trim()) throw new TypeError("A worker conversation working directory is required.");
		assertValidSessionId(context.sessionId);

		const sessionFile = assertWorkerConversationFile(
			options.orchestrationHome,
			context.sessionFile,
			context.sessionId,
		);
		if (!existsSync(sessionFile)) throw new Error(`Worker conversation session file does not exist: ${sessionFile}`);
		const sessionDir = dirname(sessionFile);
		if (context.sessionDir && resolve(context.sessionDir) !== sessionDir) {
			throw new Error(
				"Worker conversation resume context has a session directory that disagrees with its session file.",
			);
		}

		const metadataFile = workerConversationMetadataFile(sessionFile);
		if (birthContext.recoverBirthContextPrefix) {
			assertProjectConversationAccess(
				readWorkerConversationMetadata(metadataFile).metadata,
				SessionManager.openReadOnly(sessionFile, options),
				options.projectClaim,
			);
		}
		const cached = this.cachedCores.get(sessionFile);
		if (cached) {
			if (!sameAgentResumeIdentity(cached.resumeContext, context)) {
				throw new Error("Worker conversation resume context conflicts with the persisted transcript.");
			}
			let {
				metadata,
				revision: metadataRevision,
				content: metadataContent,
			} = assertStableExactConversationMetadata(
				metadataFile,
				context,
				options.expectedLogicalAgentId,
				birthContext.parentSessionId,
			);
			const previousMetadataState = cached.metadataState;
			if (!previousMetadataState) {
				throw new WorkerConversationOwnershipError("Worker conversation cached metadata state is missing.");
			}
			let metadataState = cloneWorkerConversationMetadataState(metadata);
			assertCachedWorkerConversationMetadata(previousMetadataState, metadataState);
			const requestedReference = birthContext.birthContextForkReference;
			let boundFirstReference = false;
			if (requestedReference && !previousMetadataState.birthContextForkReference) {
				if (cached.activeTranscriptCursors > 0) {
					throw new WorkerConversationOwnershipError(
						"Worker conversation birth context changed while a transcript commit was active.",
					);
				}
				const parentSessionId = birthContext.parentSessionId;
				if (!parentSessionId) throw new Error("Worker conversation birth context parent session is missing.");
				const snapshot = openWorkerBirthContext(
					options.orchestrationHome,
					parentSessionId,
					metadataState.logicalAgentId,
					requestedReference,
				);
				if (cached.sessionManager.getEntryCount() > 0) {
					throw new Error("Worker conversation cannot bind birth context after transcript use.");
				}
				metadata = {
					...metadata,
					parentSessionId,
					birthContextForkReference: requestedReference,
				};
				try {
					// Bind identity before the first prefix entry. A crash leaves an exact suffix for cold recovery.
					writeWorkerConversationMetadata(metadataFile, metadata);
					const boundMetadata = assertStableExactConversationMetadata(
						metadataFile,
						context,
						metadataState.logicalAgentId,
						parentSessionId,
						requestedReference,
					);
					assertWorkerConversationUsageAccountingVersion(
						previousMetadataState.usageAccountingVersion,
						boundMetadata.metadata.usageAccountingVersion,
					);
					metadata = boundMetadata.metadata;
					metadataRevision = boundMetadata.revision;
					metadataContent = boundMetadata.content;
					verifyWorkerBirthContextPrefix(cached.sessionManager, snapshot, true);
					const boundHead = scanWorkerSessionFile(sessionFile, context.sessionId, context.cwd);
					if (cached.sessionManager.getEntryCount() !== boundHead.entryCount) {
						throw new WorkerConversationOwnershipError(
							"Worker conversation bound birth context entries are invalid.",
						);
					}
					assertLinearWorkerSession(cached.sessionManager);
					metadataState = cloneWorkerConversationMetadataState(metadata);
					assertWorkerConversationMetadataContent(
						metadataFile,
						metadataRevision,
						metadataContent,
						"Worker conversation metadata changed while its birth context was bound.",
					);
					cached.head = boundHead;
					cached.metadataState = metadataState;
					cached.metadataRevision = metadataRevision;
					cached.invalid = false;
					cached.generation += 1;
					boundFirstReference = true;
				} catch (error) {
					cached.invalid = true;
					this.cachedCores.delete(sessionFile);
					throw error;
				}
			}
			if (requestedReference && !isDeepStrictEqual(metadataState.birthContextForkReference, requestedReference)) {
				throw new Error("Worker conversation birth context reference conflicts with the persisted transcript.");
			}
			const revisionChanged =
				!cached.metadataRevision || !sameWorkerConversationFileRevision(cached.metadataRevision, metadataRevision);
			const currentSessionRevision = readWorkerConversationFileRevision(sessionFile);
			const sessionRevisionChanged =
				!cached.head || !sameWorkerConversationFileRevision(cached.head.revision, currentSessionRevision);
			if (!revisionChanged && !boundFirstReference && !isDeepStrictEqual(previousMetadataState, metadataState)) {
				throw new WorkerConversationOwnershipError(
					"Worker conversation metadata content changed without a new durable revision.",
				);
			}
			const previousMetadataRevision = cached.metadataRevision;
			if (revisionChanged) {
				if (cached.activeTranscriptCursors > 0) {
					throw new WorkerConversationOwnershipError(
						"Worker conversation metadata changed while a transcript commit was active.",
					);
				}
			}
			if (sessionRevisionChanged && cached.activeTranscriptCursors > 0) {
				throw new WorkerConversationOwnershipError(
					"Worker conversation advanced while a transcript commit was active.",
				);
			}
			const reference = metadataState.birthContextForkReference;
			if ((revisionChanged || sessionRevisionChanged) && reference) {
				const parentSessionId = metadataState.parentSessionId;
				if (!parentSessionId) throw new Error("Worker conversation birth context parent session is missing.");
				const snapshot = openWorkerBirthContext(
					options.orchestrationHome,
					parentSessionId,
					metadataState.logicalAgentId,
					reference,
				);
				const verificationManager = sessionRevisionChanged
					? SessionManager.openCanonical(sessionFile, cached, sessionDir)
					: cached.sessionManager;
				const recoveredBirthSuffix = verifyWorkerBirthContextPrefix(
					verificationManager,
					snapshot,
					sessionRevisionChanged && birthContext.recoverBirthContextPrefix,
				);
				if (recoveredBirthSuffix) {
					harnessLog.info("workers", "a worker conversation's birth context suffix was recovered", {
						sessionId: context.sessionId,
					});
					const recoveredHead = scanWorkerSessionFile(sessionFile, context.sessionId, context.cwd);
					if (verificationManager.getEntryCount() !== recoveredHead.entryCount) {
						throw new WorkerConversationOwnershipError(
							"Worker conversation recovered birth context entries are invalid.",
						);
					}
					assertLinearWorkerSession(verificationManager);
					cached.sessionManager = verificationManager;
					cached.head = recoveredHead;
					cached.invalid = false;
					cached.generation += 1;
				}
			}
			assertWorkerConversationMetadataContent(
				metadataFile,
				metadataRevision,
				metadataContent,
				"Worker conversation metadata changed while its cached state was opened.",
			);
			if (revisionChanged) {
				cached.metadataState = metadataState;
				cached.metadataRevision = metadataRevision;
			}
			const conversation = new WorkerConversation(
				cached.sessionManager,
				{ ...context, sessionDir, sessionFile, cwd: cached.sessionManager.getCwd() },
				bindWorkerConversationMetadata(
					cached.metadataFile,
					cached.agentDir,
					cached.orchestrationHome,
					metadataState,
				),
				cached,
				options.projectClaim,
			);
			try {
				conversation.refreshCachedCoreLocked();
			} catch (error) {
				if (revisionChanged) {
					cached.metadataState = previousMetadataState;
					cached.metadataRevision = previousMetadataRevision;
				}
				throw error;
			}
			return conversation;
		}

		const scannedHead = scanWorkerSessionFile(sessionFile, context.sessionId, context.cwd);
		const sessionManager = SessionManager.openCanonical(sessionFile, options, sessionDir);
		const openedHead = scanWorkerSessionFile(sessionFile, context.sessionId, context.cwd);
		assertWorkerSessionHeadContent(
			scannedHead,
			openedHead,
			"Worker conversation changed while its canonical session was opened.",
		);
		if (sessionManager.getSessionId() !== context.sessionId) {
			throw new Error("Worker conversation session file does not contain the requested durable session id.");
		}
		if (sessionManager.getCwd() !== resolve(context.cwd)) {
			throw new Error("Worker conversation resume context working directory disagrees with the persisted session.");
		}
		if (sessionManager.getEntryCount() !== openedHead.entryCount) {
			throw new WorkerConversationOwnershipError("Worker conversation session entries are invalid.");
		}
		assertLinearWorkerSession(sessionManager);
		let {
			metadata,
			revision: metadataRevision,
			content: metadataContent,
		} = assertStableExactConversationMetadata(
			metadataFile,
			context,
			options.expectedLogicalAgentId,
			birthContext.parentSessionId,
		);
		const expectedReference = birthContext.birthContextForkReference;
		const expectedParentSessionId = birthContext.parentSessionId ?? metadata.parentSessionId;
		if (expectedReference && !expectedParentSessionId) {
			throw new Error("Worker conversation birth context parent session is missing.");
		}
		const expectedSnapshot =
			expectedReference && expectedParentSessionId
				? openWorkerBirthContext(
						options.orchestrationHome,
						expectedParentSessionId,
						metadata.logicalAgentId,
						expectedReference,
					)
				: undefined;
		if (expectedReference) {
			if (metadata.birthContextForkReference) {
				if (!isDeepStrictEqual(metadata.birthContextForkReference, expectedReference)) {
					throw new Error("Worker conversation birth context reference conflicts with the persisted transcript.");
				}
			} else {
				if (!birthContext.recoverBirthContextPrefix || sessionManager.getEntryCount() > 0) {
					throw new Error("Worker conversation cannot bind birth context after transcript use.");
				}
				const parentSessionId = birthContext.parentSessionId;
				if (!parentSessionId) throw new Error("Worker conversation birth context parent session is missing.");
				const previousUsageAccountingVersion = metadata.usageAccountingVersion;
				metadata = {
					...metadata,
					parentSessionId,
					birthContextForkReference: expectedReference,
				};
				// Bind identity before the first prefix entry. A crash can only leave an exact suffix to recover.
				writeWorkerConversationMetadata(metadataFile, metadata);
				const boundMetadata = assertStableExactConversationMetadata(
					metadataFile,
					context,
					metadata.logicalAgentId,
					parentSessionId,
					expectedReference,
				);
				assertWorkerConversationUsageAccountingVersion(
					previousUsageAccountingVersion,
					boundMetadata.metadata.usageAccountingVersion,
				);
				metadata = boundMetadata.metadata;
				metadataRevision = boundMetadata.revision;
				metadataContent = boundMetadata.content;
			}
		}
		const reference = metadata.birthContextForkReference;
		if (reference) {
			const parentSessionId = metadata.parentSessionId;
			if (!parentSessionId) throw new Error("Worker conversation birth context parent session is missing.");
			const snapshot =
				expectedSnapshot && isDeepStrictEqual(reference, expectedReference)
					? expectedSnapshot
					: openWorkerBirthContext(options.orchestrationHome, parentSessionId, metadata.logicalAgentId, reference);
			verifyWorkerBirthContextPrefix(sessionManager, snapshot, birthContext.recoverBirthContextPrefix);
		}

		let currentHead: WorkerSessionFileHead;
		if (sessionManager.getEntryCount() === openedHead.entryCount) {
			assertWorkerConversationOpenRevision(
				sessionFile,
				openedHead.revision,
				"Worker conversation changed while its canonical session was opened.",
			);
			currentHead = openedHead;
		} else {
			currentHead = scanWorkerSessionFile(sessionFile, context.sessionId, context.cwd);
		}
		if (sessionManager.getEntryCount() !== currentHead.entryCount) {
			throw new WorkerConversationOwnershipError("Worker conversation session entries are invalid.");
		}
		const metadataState = cloneWorkerConversationMetadataState(metadata);
		assertWorkerConversationMetadataContent(
			metadataFile,
			metadataRevision,
			metadataContent,
			"Worker conversation metadata changed while its canonical state was opened.",
		);
		const core: CachedWorkerConversationCore = {
			sessionManager,
			head: currentHead,
			metadataRevision,
			metadataState,
			invalid: false,
			generation: 0,
			activeTranscriptCursors: 0,
			resumeContext: cloneResumeContext(context),
			metadataFile,
			agentDir: options.agentDir,
			orchestrationHome: options.orchestrationHome,
		};
		const conversation = new WorkerConversation(
			sessionManager,
			{
				...context,
				sessionDir,
				sessionFile,
				cwd: sessionManager.getCwd(),
			},
			bindWorkerConversationMetadata(metadataFile, options.agentDir, options.orchestrationHome, metadataState),
			core,
			options.projectClaim,
		);
		this.cachedCores.set(sessionFile, core);
		harnessLog.debug("workers", "a worker conversation was loaded into the cache", { sessionId: context.sessionId });
		return conversation;
	}

	/** Opens one exact birth transcript. Names, execution directories and modification times never select history. */
	openTranscriptReference(roots: WorkerConversationRoots, reference: string): WorkerConversation | undefined {
		const { agentDir, orchestrationHome } = roots;
		const identity = parseWorkerTranscriptReference(reference);
		if (identity === undefined) return undefined;
		const location = workerTranscriptLocation(orchestrationHome, identity);
		const { sessionFile } = location;
		if (!existsSync(sessionFile)) return undefined;
		return withFileLockSync(
			sessionFile,
			() => {
				const metadata = readWorkerConversationMetadata(workerConversationMetadataFile(sessionFile)).metadata;
				const context = metadata.resumeContext;
				if (
					metadata.parentSessionId !== identity.parentSessionId ||
					metadata.logicalAgentId !== identity.logicalAgentId ||
					!matchesWorkerTranscriptLocation(context, location)
				) {
					throw new WorkerConversationOwnershipError(
						"Worker transcript reference disagrees with its stored identity.",
					);
				}
				return this.openExisting(
					{ agentDir, orchestrationHome, resumeContext: context, expectedLogicalAgentId: identity.logicalAgentId },
					{ parentSessionId: identity.parentSessionId, recoverBirthContextPrefix: false },
				);
			},
			EXISTING_WORKER_FILE_LOCK_OPTIONS,
		);
	}
}
