import type { AssistantMessage, ToolResultMessage } from "@caupulican/pi-ai";
import { humanInputToolName } from "../kernel/human-input-request.ts";
import type {
	Agent,
	AgentMessage,
	AgentMessageOrigin,
	ProviderRequestSnapshotContext,
	ToolCallPreflightRejectionContext,
	ToolCallStartContext,
	ToolCallStartReservation,
	ToolFailureMemoryRecord,
	ToolInvocationReceipt,
} from "../kernel/index.ts";
import { retainedToolFailureMemory, retainedToolInvocation, stampToolInvocation } from "../kernel/index.ts";
import { messageSourceOf } from "../kernel/message-revision.ts";
import {
	TOOL_NOT_STARTED,
	type TOOL_OUTCOME_UNKNOWN,
	UNKNOWN_RECOVERED_TOOL_RESULT_TEXT,
} from "../kernel/session/lifecycle-ledger.ts";
import type {
	SessionLifecycleInspection,
	SessionManager,
	SessionRequestSnapshotInput,
} from "../kernel/session/session-manager.ts";
import { sessionLifecycleToolIdentityKey } from "../kernel/session/session-manager.ts";
import { runOrQueueCustomEntry } from "../kernel/session-mutation-queue.ts";
import type { RoutedCommitScope } from "./model-router/session-buffer.ts";
import type { ModelRouterController } from "./model-router-controller.ts";
import { getResumableHumanInputSnapshot } from "./orchestration/human-input.ts";
import { buildRequestSnapshotInput } from "./orchestration/request-snapshot-fingerprints.ts";
import { dumpProviderRequest } from "./request-dump.ts";
import { getMutationLockScope } from "./util/file-mutation-queue.ts";
import { isRecordObject } from "./util/value-guards.ts";

/**
 * Durable, per-request record of which transport actually carried a provider request and whether
 * the WebSocket `previous_response_id` delta continuation engaged or fell back to a full send —
 * the turn-economics transport-telemetry investigation. Diagnostic only, keyed by `requestId` so
 * it can be joined against the `request_snapshot` entry the same request already produced; never
 * read by any runtime decision.
 */
export const PROVIDER_TRANSPORT_TELEMETRY_CUSTOM_TYPE = "provider_transport_telemetry";
/**
 * Durable record of one automatic provider retry (start: the failure and the backoff chosen; end:
 * whether the retried request eventually succeeded). Before this record existed the retry
 * controller's events reached only the live UI, so a rate limit or overload the harness retried
 * and recovered from left no trace in the session and could not be counted by a later census.
 * Joined to the request it retries through `requestId` (the latest `request_snapshot`); never
 * read by any runtime decision.
 */
export const PROVIDER_RETRY_CUSTOM_TYPE = "provider_retry";
/** Durable admission evidence used when a crash lands before the canonical error result. */
export const TOOL_PREFLIGHT_REJECTION_CUSTOM_TYPE = "tool_preflight_rejection";

/** The retry controller's two lifecycle events, as the recovery controller emits them. */
export type ProviderRetryLifecycleEvent =
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string };
const MAX_WARNING_LENGTH = 500;
const MAX_RETRY_ERROR_MESSAGE_LENGTH = 2_000;

/**
 * The subset of `Agent` this controller actually touches: setting the provider-request/tool-call
 * hooks, replacing `state.messages` during crash-recovery repair, and resetting the session-scoped
 * sanitizer horizon immediately after doing so. Narrowed instead of depending on the full `Agent`
 * class so a test stub missing one of these members fails `tsc` instead of crashing at runtime the
 * first time `repair()` reaches it -- a real `Agent` always structurally satisfies this regardless,
 * so production callers (ForegroundLifecycleAdapter) need no change. Field types are indexed off
 * `Agent` itself, not redeclared, so they can never drift out of sync with the real class.
 */
export interface ForegroundLifecycleAgentDependency {
	onProviderRequestSnapshot?: Agent["onProviderRequestSnapshot"];
	onToolCallPreflightRejected?: Agent["onToolCallPreflightRejected"];
	onToolCallStart?: Agent["onToolCallStart"];
	state: { messages: Agent["state"]["messages"] };
	resetSanitizerPrefixHorizon: Agent["resetSanitizerPrefixHorizon"];
}

export type ForegroundLifecycleModelRouterDependency = Pick<ModelRouterController, "commitSessionBuffer">;

type RequestSnapshotScopeInput =
	| { readonly channel: string; readonly ref: string }
	| "none"
	| {
			readonly requestOwnerChannel: { readonly channel: string; readonly ref: string } | "none";
			readonly requestGoverningOrigin?: "owner-typed" | "none";
	  };

export interface ForegroundLifecycleControllerDeps {
	agent: ForegroundLifecycleAgentDependency;
	sessionManager: SessionManager;
	modelRouter: ForegroundLifecycleModelRouterDependency;
	emitWarning(message: string): void;
	observeProviderRequest?(
		context: ProviderRequestSnapshotContext,
		deliveredNoteIds: readonly string[],
		snapshot: SessionRequestSnapshotInput,
	): void;
	/** Whether a provider request ran under metered (API) billing rather than a subscription at admission. */
	isRequestMetered?(model: ProviderRequestSnapshotContext["model"]): boolean;
	/** Told of a wave of calls before any of them is reserved. Advisory: a throw is reported and the wave proceeds. */
	prewarmToolCalls?(calls: readonly ToolCallStartContext[], signal?: AbortSignal): void;
	/**
	 * Session identity of the group lock these announcements order (see file-mutation-queue.ts).
	 * Omitted announces into the process-wide default scope, which is what a single-session host had.
	 */
	getMutationScope?(): string;
	/** The session announcing its calls; emission order is compared only among one announcer's calls. */
	getAnnouncer?(): string;
	getRequestOwnerChannel?(): RequestSnapshotScopeInput;
}

interface StartedToolIdentity {
	requestId: string;
	assistantMessageEntryId: string;
	callId: string;
	toolName: string;
}

interface ToolPreflightRejectionRecord extends StartedToolIdentity {
	version: 1;
	message: string;
	invocation: ToolInvocationReceipt;
	failureMemory: ToolFailureMemoryRecord;
}

function boundedPreflightText(value: string): string {
	return value
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
		.trim()
		.slice(0, 4_000);
}

function preflightRecord(value: unknown): ToolPreflightRejectionRecord | undefined {
	if (!isRecordObject(value)) return undefined;
	if (value.version !== 1) return undefined;
	for (const key of ["requestId", "assistantMessageEntryId", "callId", "toolName", "message"]) {
		if (typeof value[key] !== "string" || value[key].length === 0 || value[key].length > 4_000) return undefined;
	}
	const invocation = retainedToolInvocation({ piToolInvocation: value.invocation });
	if (invocation?.execution !== "not_started" || invocation.requestId !== value.requestId) return undefined;
	const failureMemory = retainedToolFailureMemory({
		piToolInvocation: invocation,
		piToolFailureMemory: value.failureMemory,
	});
	if (
		failureMemory?.phase !== "preflight" ||
		failureMemory.state !== "rejected" ||
		failureMemory.tool !== value.toolName
	)
		return undefined;
	return {
		version: 1,
		requestId: value.requestId as string,
		assistantMessageEntryId: value.assistantMessageEntryId as string,
		callId: value.callId as string,
		toolName: value.toolName as string,
		message: value.message as string,
		invocation,
		failureMemory,
	};
}

function boundedWarning(message: string): string {
	const normalized = message
		.replace(/[\u0000-\u001F\u007F]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return normalized.length > MAX_WARNING_LENGTH ? `${normalized.slice(0, MAX_WARNING_LENGTH)}…` : normalized;
}

function outcomeForToolResult(result: ToolResultMessage): "success" | "error" {
	return result.isError ? "error" : "success";
}

function isAmbiguousInspection(inspection: SessionLifecycleInspection): boolean {
	return inspection.refusalReasons.length > 0;
}

/**
 * Foreground persistence boundary for provider requests and tool execution.
 *
 * Agent-core deliberately owns provider/tool ordering while coding-agent owns the session log. This
 * controller is the adapter between those lifecycles: request snapshots are written before transport,
 * cheap routed messages are committed before a prepared tool body starts, and canonical result message
 * ids are linked to one bounded terminal record. It never persists request content, tool arguments, or
 * tool results in lifecycle metadata.
 */
export class ForegroundLifecycleController {
	private readonly deps: ForegroundLifecycleControllerDeps;
	private readonly startedTools = new Map<string, StartedToolIdentity>();
	private readonly pendingToolsByCall = new Map<string, Set<string>>();
	private completedResultMessages = new WeakSet<object>();
	private completedProviderMessages = new WeakSet<object>();
	private readonly terminalProviderRequests = new Set<string>();
	/**
	 * The requestId of the most recently snapshotted provider request, captured in
	 * `onProviderRequestSnapshot` (which always runs before the resulting assistant message can
	 * complete) so `recordTransportTelemetry` can correlate the two without agent-core needing to
	 * carry a requestId on `AssistantMessage` itself.
	 */
	private lastRequestId: string | undefined;
	private retryOfAssistantEntryId: string | undefined;
	/** Exact transport model captured with `lastRequestId`; session model state may already differ. */
	private lastRequestModel: { provider: string; id: string; accountKey: string } | undefined;

	constructor(deps: ForegroundLifecycleControllerDeps) {
		this.deps = deps;
	}

	/** Install the two agent-core callbacks at the host-owned durability boundary. */
	install(): void {
		this.deps.agent.onProviderRequestSnapshot = (context, signal) => this.onProviderRequestSnapshot(context, signal);
		this.deps.agent.onToolCallPreflightRejected = (context, signal) =>
			this.onToolCallPreflightRejected(context, signal);
		this.deps.agent.onToolCallStart = (calls, signal) => this.onToolCallStart(calls, signal);
	}

	/** Drop in-flight associations when the host swaps/reloads the active session branch. */
	resetForSessionReload(): void {
		this.startedTools.clear();
		this.pendingToolsByCall.clear();
		this.completedResultMessages = new WeakSet();
		this.completedProviderMessages = new WeakSet();
		this.terminalProviderRequests.clear();
		this.lastRequestId = undefined;
		this.retryOfAssistantEntryId = undefined;
		this.lastRequestModel = undefined;
	}

	getPersistedMessageEntryId(message: AgentMessage): string | undefined {
		return this.deps.sessionManager.getMessageEntryId(messageSourceOf(message));
	}

	/** Link the next provider request snapshot to the failed assistant response being retried (or clear when undefined). */
	noteRetryOfAssistantMessage(message: AgentMessage | undefined): void {
		this.retryOfAssistantEntryId =
			message?.role === "assistant" && message.stopReason === "error"
				? this.getPersistedMessageEntryId(message)
				: undefined;
	}

	/** Commit the prompt prefix before compaction or a provider snapshot, and all buffered messages before irrevocable work. */
	commitRoutedMessages(scope: RoutedCommitScope): void {
		for (const [message, entryId] of this.deps.modelRouter.commitSessionBuffer(scope))
			this.onMessagePersisted(message, entryId);
	}

	private async onProviderRequestSnapshot(
		context: ProviderRequestSnapshotContext,
		signal?: AbortSignal,
	): Promise<void> {
		await this.deps.sessionManager.queueMutation(() => {
			signal?.throwIfAborted();
			this.deps.sessionManager.getActiveParentInputWake();
			this.commitRoutedMessages("prefix");
			const requestId = context.requestId;
			this.lastRequestId = requestId;
			const provider = context.model.provider;
			this.lastRequestModel = {
				provider,
				id: context.model.id,
				accountKey: context.providerAccountKey ?? provider,
			};
			const retryOfAssistantEntryId = this.retryOfAssistantEntryId;
			this.retryOfAssistantEntryId = undefined;
			const metered = this.deps.isRequestMetered?.(context.model);
			const rawOwnerScope = this.deps.getRequestOwnerChannel?.();
			const { requestOwnerChannel, requestGoverningOrigin } =
				rawOwnerScope !== undefined && typeof rawOwnerScope === "object" && "requestOwnerChannel" in rawOwnerScope
					? rawOwnerScope
					: { requestOwnerChannel: rawOwnerScope, requestGoverningOrigin: undefined };
			const snapshot: SessionRequestSnapshotInput = {
				...buildRequestSnapshotInput(context, this.deps.sessionManager),
				...(retryOfAssistantEntryId ? { retryOfAssistantEntryId } : {}),
				...(metered !== undefined ? { metered } : {}),
				...(requestOwnerChannel !== undefined ? { requestOwnerChannel } : {}),
				...(requestGoverningOrigin !== undefined ? { requestGoverningOrigin } : {}),
			};
			this.deps.sessionManager.appendRequestSnapshot(snapshot);
			this.deps.sessionManager.recordParentInputWakeRequest(requestId, context.context.messages);
			const deliveredNoteIds = this.deps.sessionManager.recordParentNoteRequest(
				requestId,
				context.sourceContext.messages,
				context.context.messages,
			);
			dumpProviderRequest(requestId, context.context);
			signal?.throwIfAborted();
			this.deps.observeProviderRequest?.(context, deliveredNoteIds, snapshot);
		});
	}

	private commitToolAssistant(
		context: ToolCallStartContext | ToolCallPreflightRejectionContext,
		signal?: AbortSignal,
	) {
		signal?.throwIfAborted();
		this.commitRoutedMessages("all");
		return this.getPersistedMessageEntryId(context.assistantMessage);
	}

	private async onToolCallPreflightRejected(
		context: ToolCallPreflightRejectionContext,
		signal?: AbortSignal,
	): Promise<void> {
		await this.deps.sessionManager.queueMutation(() => {
			const assistantMessageEntryId = this.commitToolAssistant(context, signal);
			if (!assistantMessageEntryId) {
				throw new Error("Tool preflight rejection cannot be retained before the assistant message is persisted");
			}
			const message = boundedPreflightText(
				context.result.content
					.filter(
						(block): block is Extract<(typeof context.result.content)[number], { type: "text" }> =>
							block.type === "text",
					)
					.map((block) => block.text)
					.join("\n"),
			);
			const invocation = retainedToolInvocation(context.result.details);
			const failureMemory = retainedToolFailureMemory(context.result.details);
			if (
				invocation?.execution !== "not_started" ||
				failureMemory?.phase !== "preflight" ||
				failureMemory.state !== "rejected"
			) {
				throw new Error("Tool preflight rejection is missing its canonical failure receipt");
			}
			runOrQueueCustomEntry(this.deps.sessionManager, TOOL_PREFLIGHT_REJECTION_CUSTOM_TYPE, {
				version: 1,
				requestId: context.requestId,
				assistantMessageEntryId,
				callId: context.toolCall.id,
				toolName: context.toolCall.name,
				message: message || "Tool preflight failed before execution.",
				invocation,
				failureMemory,
			} satisfies ToolPreflightRejectionRecord);
		});
	}

	/**
	 * Durably record this completed assistant message's `provider_transport` diagnostics (see
	 * `openai-codex-responses.ts`), correlated to the request that produced it via
	 * `lastRequestId`. A no-op for a message with none (every provider besides the Codex
	 * WebSocket/SSE one, or a diagnostic-free success). Never throws: a failed diagnostic write
	 * must never fail the request it observes, exactly like `dumpProviderRequest`.
	 */
	recordTransportTelemetry(message: AssistantMessage): void {
		const diagnostics = message.diagnostics;
		if (!diagnostics || diagnostics.length === 0) return;
		for (const diagnostic of diagnostics) {
			if (diagnostic.type !== "provider_transport") continue;
			this.queueDiagnostic(PROVIDER_TRANSPORT_TELEMETRY_CUSTOM_TYPE, diagnostic.details);
		}
	}

	/**
	 * Durably record one automatic retry lifecycle event, correlated to the request that failed via
	 * `lastRequestId` and stamped with the exact model captured by that request snapshot. Never throws: a failed
	 * diagnostic write must never fail the recovery it observes (see `recordTransportTelemetry`).
	 */
	recordRetryEvent(
		event: ProviderRetryLifecycleEvent,
	): { provider: string; id: string; accountKey: string } | undefined {
		const model = this.lastRequestModel;
		this.noteRetryOfAssistantMessage(
			event.type === "auto_retry_start" ? this.deps.agent.state.messages.at(-1) : undefined,
		);
		const data =
			event.type === "auto_retry_start"
				? {
						phase: "start" as const,
						attempt: event.attempt,
						maxAttempts: event.maxAttempts,
						delayMs: event.delayMs,
						errorMessage: event.errorMessage.slice(0, MAX_RETRY_ERROR_MESSAGE_LENGTH),
					}
				: {
						phase: "end" as const,
						attempt: event.attempt,
						success: event.success,
						...(event.finalError === undefined
							? {}
							: { finalError: event.finalError.slice(0, MAX_RETRY_ERROR_MESSAGE_LENGTH) }),
					};
		this.queueDiagnostic(PROVIDER_RETRY_CUSTOM_TYPE, {
			...(model ? { provider: model.provider, modelId: model.id } : {}),
			...data,
		});
		return model;
	}

	private queueDiagnostic(type: string, data?: object): void {
		const manager = this.deps.sessionManager;
		const record = { requestId: this.lastRequestId, ...data };
		void manager.queueMutation(() => manager.appendCustomEntry(type, record)).catch(() => undefined);
	}

	private async onToolCallStart(
		calls: readonly ToolCallStartContext[],
		signal?: AbortSignal,
	): Promise<ToolCallStartReservation | undefined> {
		if (calls.length === 0) return;
		signal?.throwIfAborted();
		const requestId = calls[0]!.requestId;
		if (calls.some((call) => call.requestId !== requestId)) {
			throw new Error("Tool reservation wave contains multiple provider request identities");
		}
		// Advisory only: the durable reservation below never depends on it.
		try {
			this.deps.prewarmToolCalls?.(calls, signal);
		} catch (error) {
			this.deps.emitWarning(
				`Tool pre-warm failed (${error instanceof Error ? error.message : String(error)}); the calls run without it.`,
			);
		}

		return this.deps.sessionManager.queueMutation(() => {
			const assistantMessageEntryId = this.commitToolAssistant(calls[0]!, signal);
			if (!assistantMessageEntryId) {
				throw new Error("Foreground tool reservation rejected: assistant message is not canonically persisted.");
			}
			const identities: StartedToolIdentity[] = [];
			for (const call of calls) {
				const identity: StartedToolIdentity = {
					requestId,
					assistantMessageEntryId,
					callId: call.callId,
					toolName: call.toolName,
				};
				const key = this.toolKey(identity);
				if (this.startedTools.has(key)) throw new Error(`Duplicate foreground tool reservation: ${call.callId}.`);
				identities.push(identity);
			}
			this.deps.sessionManager.appendForegroundToolStarts(identities);
			// Emission-order announcement for the whole wave, before any body starts. A mutation tool only
			// reaches the mutation queue deep inside its own execute, so without this a sibling exclusive
			// run (bash, python) dispatched in the same batch takes the writer lock first and runs against
			// the pre-mutation workspace. Announcing every call -- not only the mutations -- is what lets
			// an exclusive run find its own emission index.
			const batchId = `${requestId}\u0000${assistantMessageEntryId}`;
			const mutationScope = getMutationLockScope(this.deps.getMutationScope?.());
			const announcer = this.deps.getAnnouncer?.();
			const releases = new Map<string, () => void>();
			const reservation: ToolCallStartReservation = {
				release(callId) {
					const release = releases.get(callId);
					releases.delete(callId);
					release?.();
				},
			};
			try {
				for (const call of calls) {
					const kind = call.mutation
						? "mutation"
						: call.toolName === "bash" || call.toolName === "python"
							? "shell"
							: "other";
					releases.set(call.callId, mutationScope.announce(call.toolCall, call.index, kind, batchId, announcer));
				}
				for (const identity of identities) this.trackStartedTool(identity);
				signal?.throwIfAborted();
				// Core owns each exact release from here. Persistence and replay can see a reused call id.
				return reservation;
			} catch (error) {
				// The core cannot own a lease that this hook never returned. Durable starts remain for
				// canonical result/repair handling; live queue dependencies must end immediately.
				for (const callId of releases.keys()) reservation.release(callId);
				throw error;
			}
		});
	}

	private toolKey(identity: StartedToolIdentity): string {
		return [identity.requestId, identity.assistantMessageEntryId, identity.callId, identity.toolName].join("\u0000");
	}

	/** Exact currently reserved invocation; provider call IDs alone are reusable across requests. */
	getStartedToolKey(callId: string, toolName: string): string {
		const pending = this.pendingToolsByCall.get(this.callKey(callId, toolName));
		if (pending?.size !== 1) throw new Error("Tool invocation has no unique current canonical reservation.");
		const key = pending.values().next().value;
		const identity = key === undefined ? undefined : this.startedTools.get(key);
		if (key === undefined || !identity || identity.callId !== callId || identity.toolName !== toolName)
			throw new Error("Tool invocation reservation is no longer current.");
		return key;
	}

	private callKey(callId: string, toolName: string): string {
		return `${callId}\u0000${toolName}`;
	}

	/** Associate one canonically started call with its eventual result, including native question replay. */
	private trackStartedTool(identity: StartedToolIdentity): void {
		const key = this.toolKey(identity);
		this.startedTools.set(key, identity);
		const callKey = this.callKey(identity.callId, identity.toolName);
		const pending = this.pendingToolsByCall.get(callKey) ?? new Set<string>();
		pending.add(key);
		this.pendingToolsByCall.set(callKey, pending);
	}

	/** Called after the canonical message entry has been appended by AgentSession. */
	onMessagePersisted(message: AgentMessage, entryId: string, origin?: AgentMessageOrigin): void {
		if (message.role === "assistant") {
			if (this.completedProviderMessages.has(message)) return;
			const requestId = this.lastRequestId;
			if (!requestId) return;
			if (origin === "local") {
				this.completedProviderMessages.add(message);
				if (this.terminalProviderRequests.has(requestId)) return;
				this.deps.sessionManager.appendProviderRequestTerminal(requestId, "interrupted");
				this.terminalProviderRequests.add(requestId);
				return;
			}
			this.deps.sessionManager.appendProviderRequestTerminal(
				requestId,
				message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" ? "error" : "completed",
				entryId,
			);
			this.terminalProviderRequests.add(requestId);
			this.completedProviderMessages.add(message);
			return;
		}
		if (message.role !== "toolResult") return;
		if (this.completedResultMessages.has(message)) return;
		const result = message as ToolResultMessage;
		const callKey = this.callKey(result.toolCallId, result.toolName);
		const pending = this.pendingToolsByCall.get(callKey);
		if (pending?.size !== 1) return;
		const key = pending.values().next().value as string;
		const identity = this.startedTools.get(key);
		if (!identity) return;
		const metadata = result.isError
			? { resultMessageEntryId: entryId, errorKind: result.errorKind ?? "tool_failure" }
			: { resultMessageEntryId: entryId };
		this.deps.sessionManager.appendForegroundToolTerminal(
			identity.requestId,
			identity.assistantMessageEntryId,
			identity.callId,
			identity.toolName,
			outcomeForToolResult(result),
			metadata,
		);
		this.completedResultMessages.add(message);
		this.startedTools.delete(key);
		this.pendingToolsByCall.delete(callKey);
	}

	/**
	 * Repair incomplete lifecycle records on construction/reload. The active branch is inspected first;
	 * duplicate, mismatched, or out-of-order records are left untouched and reported rather than guessed.
	 */
	repair(): string[] {
		const inspection = this.deps.sessionManager.inspectSessionLifecycle();
		for (const terminal of inspection.providerRequestTerminals) {
			this.terminalProviderRequests.add(terminal.requestId);
		}
		if (isAmbiguousInspection(inspection)) {
			const warning = boundedWarning(
				"Session lifecycle repair refused: duplicate, mismatched, or out-of-order records require manual review.",
			);
			this.deps.emitWarning(warning);
			return [warning];
		}
		const plan = this.deps.sessionManager.planSessionLifecycleRepair();
		const index = this.deps.sessionManager.getSessionLifecycleIndex();
		const preflightRejections = new Map<string, ToolPreflightRejectionRecord>();
		for (const entry of this.deps.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== TOOL_PREFLIGHT_REJECTION_CUSTOM_TYPE) continue;
			const rejection = preflightRecord(entry.data);
			if (rejection) preflightRejections.set(this.toolKey(rejection), rejection);
		}
		const humanInput = getResumableHumanInputSnapshot(this.deps.sessionManager);
		// Human request snapshots identify a call, not a provider generation. Reused ids cannot be
		// assigned to a foreground start by guess, including a competing never-started call.
		const humanClosers = humanInput
			? plan.toolClosers.filter((closer) => closer.callId === humanInput.request.toolCallId)
			: [];
		const preservedCloser =
			humanInput &&
			humanClosers.length === 1 &&
			humanClosers[0]!.toolName === humanInputToolName(humanInput.request.toolName)
				? humanClosers[0]
				: undefined;
		const warnings: string[] = [];
		for (const closer of plan.providerRequestClosers) {
			this.deps.sessionManager.appendProviderRequestTerminal(closer.requestId, closer.outcome);
			this.terminalProviderRequests.add(closer.requestId);
		}
		for (const closer of plan.toolClosers) {
			const record = index.toolsByIdentity.get(
				sessionLifecycleToolIdentityKey(closer.requestId, closer.assistantMessageEntryId, closer.callId),
			);
			const call = record?.assistantCalls[0];
			if (!call) continue;
			if (record?.start && closer === preservedCloser) {
				// The native input owner can still settle this exact durable question. A generic UNKNOWN
				// result would erase its replay eligibility. Restore only the canonical result association;
				// no tool body, mutation reservation or authority is replayed here.
				this.trackStartedTool({
					requestId: record.start.requestId,
					assistantMessageEntryId: record.start.assistantMessageEntryId,
					callId: record.start.callId,
					toolName: record.start.toolName,
				});
				continue;
			}
			const rejection = preflightRejections.get(
				this.toolKey({
					requestId: closer.requestId ?? "",
					assistantMessageEntryId: closer.assistantMessageEntryId,
					callId: closer.callId,
					toolName: closer.toolName,
				}),
			);
			const synthetic = this.appendRepairResult(closer.toolName, closer.callId, closer.code, rejection);
			if (closer.sourceEntryId && closer.requestId !== undefined) {
				this.deps.sessionManager.appendForegroundToolTerminal(
					closer.requestId,
					closer.assistantMessageEntryId,
					closer.callId,
					closer.toolName,
					"error",
					{ resultMessageEntryId: synthetic, errorKind: "tool_failure" },
				);
			}
		}
		for (const promotion of plan.terminalPromotions) {
			const record = index.toolsByIdentity.get(
				sessionLifecycleToolIdentityKey(promotion.requestId, promotion.assistantMessageEntryId, promotion.callId),
			);
			// A canonical immediate result has no foreground start and must remain terminal-free.
			if (!record?.start) continue;
			if (promotion.requestId === undefined) continue;
			this.deps.sessionManager.appendForegroundToolTerminal(
				promotion.requestId,
				promotion.assistantMessageEntryId,
				promotion.callId,
				promotion.toolName,
				promotion.outcome,
				{
					resultMessageEntryId: promotion.resultMessageEntryId,
					...(promotion.errorKind === undefined ? {} : { errorKind: promotion.errorKind }),
				},
			);
		}
		for (const closer of plan.compactionClosers) {
			if (closer.outcome === "success" && closer.compactionEntryId !== undefined) {
				this.deps.sessionManager.appendCompactionEnd(closer.compactionId, "success", {
					compactionEntryId: closer.compactionEntryId,
				});
			} else {
				this.deps.sessionManager.appendCompactionEnd(closer.compactionId, "interrupted", {
					error: "Compaction was interrupted before its terminal outcome was recorded.",
				});
			}
		}
		if (plan.toolClosers.length > 0 || plan.terminalPromotions.length > 0 || plan.compactionClosers.length > 0) {
			this.deps.agent.state.messages = this.deps.sessionManager.buildSessionContext().messages;
			// Crash-recovery repair rebuilds in-memory state from durable storage at startup, the same
			// "session load" case Agent.resetSanitizerPrefixHorizon's doc comment calls out.
			this.deps.agent.resetSanitizerPrefixHorizon();
		}
		for (const warning of warnings) this.deps.emitWarning(warning);
		return warnings;
	}

	private appendRepairResult(
		toolName: string,
		callId: string,
		code: typeof TOOL_NOT_STARTED | typeof TOOL_OUTCOME_UNKNOWN,
		rejection?: ToolPreflightRejectionRecord,
	): string {
		const message: ToolResultMessage = {
			role: "toolResult",
			toolCallId: callId,
			toolName,
			content: [
				{
					type: "text",
					text:
						rejection?.message ??
						(code === TOOL_NOT_STARTED
							? "The harness recorded that this tool call was never started. Treat it as not run and decide whether to retry."
							: UNKNOWN_RECOVERED_TOOL_RESULT_TEXT),
				},
			],
			...(rejection
				? {
						details: stampToolInvocation({ piToolFailureMemory: rejection.failureMemory }, rejection.invocation),
					}
				: { details: { piLifecycleRecovery: { version: 1, code } } }),
			isError: true,
			errorKind: "tool_failure",
			timestamp: Date.now(),
		};
		return this.deps.sessionManager.appendMessage(message);
	}
}
