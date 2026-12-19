import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, Usage } from "@caupulican/pi-ai";
import { assistantResultText } from "../../kernel/assistant-answer.ts";
import type { IsolatedCompletionResult } from "../../kernel/isolated-completion.ts";
import type { RequestPreflightContext, RequestPreflightResult } from "../../kernel/loop-config.ts";
import { addUsage, createEmptyUsage } from "../../kernel/usage.ts";
import { usageDeltaFromProviderUsage } from "../orchestration/attempt-usage.ts";
import type {
	CapabilityGateway,
	GatewayUsageDelta,
	ProviderBudgetReservation,
} from "../orchestration/capability-gateway.ts";
import type { WorkerTranscriptMessage } from "./worker-conversation-store.ts";
import { equalWorkerTranscriptValues } from "./worker-transcript-equality.ts";

export class WorkerCompletionProtocolError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WorkerCompletionProtocolError";
	}
}

function settledResponse(reason: string): boolean {
	return reason !== "error" && reason !== "aborted";
}

/** Connect one provider-turn receipt owner to the generation's usage gateway. */
export function workerProviderBilling(gateway: CapabilityGateway | undefined) {
	return gateway
		? {
				requestIsMetered: () => gateway.requestIsMetered(),
				recordUsage: (delta: GatewayUsageDelta, metered: boolean) => gateway.recordUsage(delta, metered),
				beginRequest: () => gateway.providerRequest(true),
				closeRequest: () => gateway.providerRequest(false),
			}
		: {};
}

// Provider usage supplies cost components, while billing classification belongs to the host.
interface ChargedUsageDelta extends Required<Omit<GatewayUsageDelta, "meteredCostUsd">> {
	inputCostUsd: number;
	outputCostUsd: number;
	cacheReadCostUsd: number;
	cacheWriteCostUsd: number;
}

function positiveUsageDelta(reported: Usage, accounted: Usage): ChargedUsageDelta {
	return {
		inputTokens: Math.max(0, reported.input - accounted.input),
		outputTokens: Math.max(0, reported.output - accounted.output),
		cacheReadTokens: Math.max(0, reported.cacheRead - accounted.cacheRead),
		cacheWriteTokens: Math.max(0, reported.cacheWrite - accounted.cacheWrite),
		totalTokens: Math.max(0, reported.totalTokens - accounted.totalTokens),
		costUsd: Math.max(0, reported.cost.total - accounted.cost.total),
		inputCostUsd: Math.max(0, reported.cost.input - accounted.cost.input),
		outputCostUsd: Math.max(0, reported.cost.output - accounted.cost.output),
		cacheReadCostUsd: Math.max(0, reported.cost.cacheRead - accounted.cost.cacheRead),
		cacheWriteCostUsd: Math.max(0, reported.cost.cacheWrite - accounted.cost.cacheWrite),
	};
}

function hasUsage(delta: ChargedUsageDelta): boolean {
	return (
		delta.inputTokens !== 0 ||
		delta.outputTokens !== 0 ||
		delta.cacheReadTokens !== 0 ||
		delta.cacheWriteTokens !== 0 ||
		delta.totalTokens !== 0 ||
		delta.costUsd !== 0 ||
		delta.inputCostUsd !== 0 ||
		delta.outputCostUsd !== 0 ||
		delta.cacheReadCostUsd !== 0 ||
		delta.cacheWriteCostUsd !== 0
	);
}

/**
 * Owns one provider request's reservation epochs and usage evidence. The caller remains responsible
 * for persisting the assistant and checkpoint between accounting and consuming an epoch.
 */
export class WorkerProviderTurnProtocol {
	private readonly acquireReservation: (request?: RequestPreflightContext) => Promise<ProviderBudgetReservation>;
	private readonly recordUsage: ((delta: GatewayUsageDelta, metered: boolean) => void) | undefined;
	private readonly requestIsMetered: () => boolean;
	private readonly beginRequest: () => void;
	private readonly closeRequest: () => void;
	private readonly signal: AbortSignal;
	private readonly onFailure: (error: unknown) => void;
	private readonly callbackAccountedUsage = createEmptyUsage();
	private readonly chargedUsage = createEmptyUsage();
	private held: ProviderBudgetReservation | undefined;
	private heldConsumed = false;
	private assistantUsageAccounted = false;
	private inFlight = false;
	private generation = 0;
	private closed = false;
	private lateAssistantPending = false;
	private heldMetered = true;
	private lateMetered = true;
	private heldUnpriced = false;
	private lateUnpriced = false;
	private heldMayCost = false;
	private lateMayCost = false;
	private meteredPreflights = 0;
	private requestClosed = true;
	private successfulPreflights = 0;
	private consumedPreflights = 0;

	constructor(options: {
		/** `request`: the provider request about to be sent, offered to a budget that prices it. */
		acquireReservation(request?: RequestPreflightContext): Promise<ProviderBudgetReservation>;
		recordUsage?(delta: GatewayUsageDelta, metered: boolean): void;
		requestIsMetered?(): boolean;
		beginRequest?(): void;
		closeRequest?(): void;
		signal: AbortSignal;
		onFailure(error: unknown): void;
	}) {
		this.acquireReservation = options.acquireReservation;
		this.recordUsage = options.recordUsage;
		this.requestIsMetered = options.requestIsMetered ?? (() => true);
		this.beginRequest = options.beginRequest ?? (() => undefined);
		this.closeRequest = options.closeRequest ?? (() => undefined);
		this.signal = options.signal;
		this.onFailure = options.onFailure;
	}

	async requestPreflight(request?: RequestPreflightContext): Promise<RequestPreflightResult> {
		if (this.closed || this.inFlight || (this.held && !this.heldConsumed)) {
			const error = new WorkerCompletionProtocolError(
				"Worker completion attempted an overlapping or out-of-order provider preflight.",
			);
			this.generation += 1;
			this.onFailure(error);
			this.releaseHeldReservation();
			throw error;
		}
		// A terminal assistant retains capacity until either its result is reconciled or the adapter
		// proves that another provider turn is starting.
		this.releaseHeldReservation();
		this.inFlight = true;
		const generation = ++this.generation;
		let acquired: ProviderBudgetReservation | undefined;
		try {
			acquired = await this.acquireReservation(request);
			this.signal.throwIfAborted();
			if (this.closed || generation !== this.generation) {
				throw new WorkerCompletionProtocolError(
					"Worker completion provider preflight resolved after its ownership fence closed.",
				);
			}
			const metered = this.requestIsMetered();
			this.beginRequest();
			this.requestClosed = false;
			this.held = acquired;
			this.heldMetered = metered;
			this.heldUnpriced = metered && (request === undefined || request.model.costDefaulted === true);
			this.heldMayCost =
				metered &&
				request !== undefined &&
				Object.values(request.model.cost).some((rate) => typeof rate === "number" && rate > 0);
			if (this.heldMetered) this.meteredPreflights += 1;
			this.heldConsumed = false;
			this.assistantUsageAccounted = false;
			acquired = undefined;
			this.successfulPreflights += 1;
			return { maxTokens: this.held.maxTokens, discardUndispatched: () => this.discardUndispatched(generation) };
		} catch (error) {
			this.onFailure(error);
			acquired?.release();
			this.releaseHeldReservation();
			throw error;
		} finally {
			this.inFlight = false;
		}
	}

	/** Only the plan that acquired this epoch may cancel it before any provider output exists. */
	private discardUndispatched(generation: number): void {
		if (this.closed || this.generation !== generation || !this.held) return;
		if (this.heldConsumed || this.assistantUsageAccounted)
			this.fail(
				new WorkerCompletionProtocolError("Worker completion attempted to discard an accounted provider epoch."),
			);
		this.generation += 1;
		this.successfulPreflights -= 1;
		if (this.heldMetered) this.meteredPreflights -= 1;
		this.settleRequest();
		this.releaseHeldReservation();
	}

	accountAssistantUsage(usage: Usage, settled = true): void {
		this.assertOutstandingReservation();
		if (this.assistantUsageAccounted) {
			this.fail(
				new WorkerCompletionProtocolError(
					"Worker completion attempted to account more than one assistant under one provider preflight.",
				),
			);
		}
		this.recordAssistantReceipt(usage, this.heldMetered);
		if (settled && this.hasFinalPricedUsage(usage, this.heldUnpriced, this.heldMayCost)) this.settleRequest();
		this.assistantUsageAccounted = true;
	}

	accountAssistantMessage(message: { usage: Usage; stopReason: string }): void {
		this.accountAssistantUsage(message.usage, settledResponse(message.stopReason));
	}

	/** Billing survives abort for the one admitted response that had not yet been accounted. */
	accountLateAssistantUsage(usage: Usage, settled = true): void {
		if (!this.closed || !this.signal.aborted || !this.lateAssistantPending) {
			this.fail(new WorkerCompletionProtocolError("Worker completion has no pending late assistant receipt."));
		}
		this.recordAssistantReceipt(usage, this.lateMetered);
		if (settled && this.hasFinalPricedUsage(usage, this.lateUnpriced, this.lateMayCost)) this.settleRequest();
		this.lateAssistantPending = false;
	}

	accountLateAssistantMessage(message: { usage: Usage; stopReason: string }): void {
		this.accountLateAssistantUsage(message.usage, settledResponse(message.stopReason));
	}

	/** Account usage before releasing a tool-request turn for nested or subsequent provider work. */
	consumeToolAssistantAndRelease(): void {
		this.consumeAccountedAssistant();
		this.releaseHeldReservation();
	}

	/** Account usage while retaining a terminal turn's remaining capacity through result verification. */
	consumeTerminalAssistantAndHold(): void {
		this.consumeAccountedAssistant();
	}

	assertEverySuccessfulPreflightConsumed(): void {
		if (
			!this.inFlight &&
			(!this.held || this.heldConsumed) &&
			this.consumedPreflights === this.successfulPreflights
		) {
			return;
		}
		this.fail(
			new WorkerCompletionProtocolError(
				"Worker completion returned with a provider preflight authority epoch that no assistant consumed.",
			),
		);
	}

	assertProviderOutputPreflight(kind: "completion" | "compaction" = "completion"): void {
		if (this.successfulPreflights > 0) return;
		this.fail(
			new WorkerCompletionProtocolError(
				kind === "compaction"
					? "Worker compaction returned provider output without a successful authority preflight."
					: "Worker completion returned provider output without a successful authority preflight.",
			),
		);
	}

	hasSuccessfulPreflight(): boolean {
		return this.successfulPreflights > 0;
	}

	hasOutstandingAssistantReservation(): boolean {
		return this.held !== undefined && !this.heldConsumed;
	}

	/** shortcut: aggregate-only mixed-billing usage is metered; upgrade when results identify each request's usage. */
	accountUnverifiedResultUsageDelta(reported: Usage): boolean {
		return this.chargeCumulativeUsage(reported, this.successfulPreflights === 0 || this.meteredPreflights > 0);
	}

	close(): void {
		if (!this.closed) {
			this.lateAssistantPending = this.hasOutstandingAssistantReservation() && !this.assistantUsageAccounted;
			this.lateMetered = this.heldMetered;
			this.lateUnpriced = this.heldUnpriced;
			this.lateMayCost = this.heldMayCost;
			this.closed = true;
			this.generation += 1;
		}
		this.releaseHeldReservation();
	}

	private recordAssistantReceipt(usage: Usage, metered: boolean): void {
		try {
			usageDeltaFromProviderUsage(usage);
		} catch (error) {
			this.onFailure(error);
			throw error;
		}
		const cumulative = structuredClone(this.callbackAccountedUsage);
		addUsage(cumulative, usage);
		this.chargeCumulativeUsage(cumulative, metered);
		addUsage(this.callbackAccountedUsage, usage);
	}

	private settleRequest(): void {
		if (this.requestClosed) return;
		this.requestClosed = true;
		this.closeRequest();
	}

	private hasFinalPricedUsage(usage: Usage, unpriced: boolean, mayCost: boolean): boolean {
		return (
			!unpriced && hasUsage(positiveUsageDelta(usage, createEmptyUsage())) && !(mayCost && usage.cost.total === 0)
		);
	}

	/** Callback sums and a returned aggregate describe the same spend, in either arrival order. */
	private chargeCumulativeUsage(reported: Usage, metered: boolean): boolean {
		try {
			usageDeltaFromProviderUsage(reported);
			const delta = positiveUsageDelta(reported, this.chargedUsage);
			if (!hasUsage(delta)) return false;
			this.recordUsage?.(delta, metered);
			addUsage(this.chargedUsage, {
				input: delta.inputTokens,
				output: delta.outputTokens,
				cacheRead: delta.cacheReadTokens,
				cacheWrite: delta.cacheWriteTokens,
				totalTokens: delta.totalTokens,
				cost: {
					input: delta.inputCostUsd,
					output: delta.outputCostUsd,
					cacheRead: delta.cacheReadCostUsd,
					cacheWrite: delta.cacheWriteCostUsd,
					total: delta.costUsd,
				},
			});
			return this.recordUsage !== undefined;
		} catch (error) {
			this.onFailure(error);
			throw error;
		}
	}

	private consumeAccountedAssistant(): void {
		this.assertOutstandingReservation();
		if (!this.assistantUsageAccounted) {
			this.fail(
				new WorkerCompletionProtocolError(
					"Worker completion attempted to consume an assistant before its provider usage was accounted.",
				),
			);
		}
		this.consumedPreflights += 1;
		this.heldConsumed = true;
	}

	private assertOutstandingReservation(): void {
		if (this.held && !this.heldConsumed) return;
		this.fail(
			new WorkerCompletionProtocolError(
				"Worker completion attempted to persist an assistant without a held provider reservation.",
			),
		);
	}

	private releaseHeldReservation(): void {
		const held = this.held;
		this.held = undefined;
		this.heldConsumed = false;
		this.assistantUsageAccounted = false;
		held?.release();
	}

	private fail(error: WorkerCompletionProtocolError): never {
		this.onFailure(error);
		throw error;
	}
}

/** Verifies a completion against the messages its callbacks durably emitted: the exact suffix and its terminal assistant. */
export function callbackEvidencedCompletion(
	result: IsolatedCompletionResult,
	historyLength: number,
	emittedMessages: readonly WorkerTranscriptMessage[],
	endToolName?: string,
	endCarrierCallId?: string,
): { completion: IsolatedCompletionResult; suffix: WorkerTranscriptMessage[] } {
	if (result.messageSuffix !== undefined && result.messages !== undefined)
		throw new WorkerCompletionProtocolError("Worker completion protocol returned conflicting message evidence.");
	if (result.messages !== undefined && result.messages.length < historyLength)
		throw new WorkerCompletionProtocolError(
			"Worker completion protocol returned fewer messages than its input history.",
		);
	// `result.messages` is declared `Message[]` (IsolatedCompletionResult, agent-session-contracts.ts)
	// but a child loop that committed a transient record (the kernel's step-3 host-gap hook) makes
	// it genuinely WorkerTranscriptMessage[] at runtime - widening here, not narrowing, so this
	// assignment needs no cast; only reflection-controller.ts's construction of `result.messages`
	// itself still does, where a wide value is forced into that narrower declared field. See
	// worker-conversation-store.ts's `WorkerTranscriptMessage` doc comment.
	let suffix: WorkerTranscriptMessage[];
	if (result.messageSuffix !== undefined || result.messages !== undefined) {
		suffix = result.messageSuffix ?? result.messages!.slice(historyLength);
		if (!equalWorkerTranscriptValues(suffix, emittedMessages)) {
			throw new WorkerCompletionProtocolError(
				"Worker completion protocol returned a suffix without exact callback evidence.",
			);
		}
	} else {
		suffix = [...emittedMessages];
	}
	if (suffix.length === 0)
		throw new WorkerCompletionProtocolError("Worker completion protocol returned no durable message suffix.");
	if (!suffix.some((message) => message.role === "assistant"))
		throw new WorkerCompletionProtocolError(
			"Worker completion protocol returned no assistant in its durable suffix.",
		);
	const assistants = emittedMessages.filter((message): message is AssistantMessage => message.role === "assistant");
	const finalMessage = assistants.at(-1);
	// A run ends on its last assistant message, or on the results of the tool calls that assistant made when
	// one of them is the end tool (`submit_report`): the call and its result are both durable, nothing else
	// may follow it.
	const trailing = finalMessage ? emittedMessages.slice(emittedMessages.lastIndexOf(finalMessage) + 1) : [];
	const endedOnEndTool =
		finalMessage !== undefined &&
		endToolName !== undefined &&
		trailing.length > 0 &&
		finalMessage.content.some(
			(content) => content.type === "toolCall" && (content.name === endToolName || content.id === endCarrierCallId),
		) &&
		trailing.every(
			(message) =>
				message.role === "toolResult" &&
				finalMessage.content.some((content) => content.type === "toolCall" && content.id === message.toolCallId),
		);
	if (finalMessage === undefined || (trailing.length > 0 && !endedOnEndTool)) {
		throw new WorkerCompletionProtocolError(
			"Worker completion protocol did not durably emit an assistant as its terminal message.",
		);
	}
	const usage = createEmptyUsage();
	for (const assistant of assistants) addUsage(usage, assistant.usage);
	const text = assistantResultText(finalMessage);
	if (
		result.text !== text ||
		result.stopReason !== finalMessage.stopReason ||
		!isDeepStrictEqual(result.usage, usage) ||
		result.errorMessage !== finalMessage.errorMessage
	) {
		throw new WorkerCompletionProtocolError(
			"Worker completion result disagrees with its durable callback-evidenced terminal assistant.",
		);
	}
	return {
		suffix,
		completion: {
			text,
			usage,
			stopReason: finalMessage.stopReason,
			...(finalMessage.errorMessage ? { errorMessage: finalMessage.errorMessage } : {}),
		},
	};
}
