/**
 * Canonical ingestion: committed session entries, imported legacy entries and worker terminal reports become chat
 * records. The mapping is pure and shared with the worker log and the legacy import. The ingestor owns order,
 * idempotence and the "everything announced so far is logged" barrier, and it is the only path that appends session
 * content to the chat.
 */

import type { ImageContent, TextContent } from "@caupulican/pi-ai";
import type { AgentMessage } from "../../kernel/index.ts";
import { resolveParentInputConsumption } from "../../kernel/session/parent-input-consumption.ts";
import {
	type ParentInputConsumptionSource,
	type ParentWakeSettlement,
	PROACTIVE_ANGLE_CUSTOM_TYPE,
	parentInputOf,
	parentWakeSettlementOf,
} from "../../kernel/session/parent-input-ledger.ts";
import type { CustomEntry, SessionEntry } from "../../kernel/session/session-entries.ts";
import type { SessionEntriesPersistedEvent } from "../../kernel/session/session-manager.ts";
import { parseWorkerTranscriptReference } from "../../kernel/session/worker-transcript-reference.ts";
import { isExternalEvidenceMessage, parseWorkerControlRecord } from "../../kernel/worker-control-stamp.ts";
import { boundedRedactedDiagnosticText } from "../security/secret-text.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import { isLiveWorkerReport } from "../util/worker-handoff-provenance.ts";
import type {
	ContinuousChatAppendInput,
	ContinuousChatImageInput,
	ContinuousChatMessageKind,
	ContinuousChatToolOutput,
} from "./continuous-chat-contracts.ts";
import { replayableBodyAliases } from "./continuous-chat-history-aliases.ts";
import type { ContinuousChatLegacyEntrySource } from "./continuous-chat-legacy-import.ts";
import { readLiveProactiveWake } from "./continuous-chat-live-entry.ts";
import { parseContinuousChatNavigationCommand } from "./continuous-chat-navigation.ts";
import type { ContinuousChatRuntime } from "./continuous-chat-runtime.ts";
import { CONTINUOUS_CHAT_MAX_BULK_INPUTS } from "./continuous-chat-store.ts";
import { continuousChatToolOutputFromResult } from "./continuous-chat-tool-output.ts";

/** One loggable piece of a session message. `part` is the raw content-block index, stable across thinking blocks. */
export interface ContinuousChatMessagePart {
	part: number;
	kind: Exclude<ContinuousChatMessageKind, "note">;
	text: string;
	images?: ContinuousChatImageInput[];
	toolOutput?: ContinuousChatToolOutput;
	/** Explicit idempotency identity for durable derived entries such as worker terminals. */
	sourceKey?: string;
	/** A derived work record retains the original canonical input as its source. */
	sourceEntryId?: string;
	/** Exact occurrence time when it differs from the containing session entry's persistence time. */
	date?: string;
}

export const CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE = "continuous_chat_work_report";

export interface ContinuousChatWorkReportEntry {
	version: 1;
	name: string;
	claimId: string;
	text: string;
	timestamp: number;
	/** Exact birth transcript; the display name is only a session-local alias. */
	transcriptReference?: string;
}

function workReportEntry(value: unknown): ContinuousChatWorkReportEntry | undefined {
	if (!isPlainRecord(value) || value.version !== 1) return undefined;
	if (
		typeof value.name !== "string" ||
		typeof value.claimId !== "string" ||
		typeof value.text !== "string" ||
		typeof value.timestamp !== "number" ||
		!Number.isFinite(value.timestamp) ||
		Number.isNaN(new Date(value.timestamp).getTime())
	) {
		return undefined;
	}
	if ("status" in parseContinuousChatNavigationCommand("zoom", { id: value.name, page: 0 })) return undefined;
	const transcriptReference =
		typeof value.transcriptReference === "string" && parseWorkerTranscriptReference(value.transcriptReference)
			? value.transcriptReference
			: undefined;
	return {
		version: 1,
		name: value.name,
		claimId: value.claimId,
		text: value.text,
		timestamp: value.timestamp,
		...(transcriptReference ? { transcriptReference } : {}),
	};
}

type ContentBlock = TextContent | ImageContent;

/** A failed/aborted turn is a recovery fact even when it has no model-authored text. */
function assistantFailureParts(message: Extract<AgentMessage, { role: "assistant" }>): ContinuousChatMessagePart[] {
	if (message.stopReason !== "error" && message.stopReason !== "aborted") return [];
	const fallback =
		message.stopReason === "aborted" ? "The turn was stopped before it finished." : "No failure detail was recorded.";
	const reason = boundedRedactedDiagnosticText(message.errorMessage ?? "") ?? fallback;
	return [
		{
			// After every content block: a block's own index can never name the failure part.
			part: message.content.length,
			kind: "pi",
			text: `[Harness turn ${message.stopReason}] ${reason}`,
		},
	];
}

function blockText(blocks: readonly ContentBlock[]): string {
	return blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function blockImages(blocks: readonly ContentBlock[]): ContinuousChatImageInput[] {
	return blocks.flatMap((block) => (block.type === "image" ? [{ mimeType: block.mimeType, data: block.data }] : []));
}

/** A whole message as one part: its text lines and its images. An empty message has no part. */
function wholeMessagePart(
	kind: ContinuousChatMessagePart["kind"],
	content: string | readonly ContentBlock[],
): ContinuousChatMessagePart[] {
	const text = typeof content === "string" ? content : blockText(content);
	const images = typeof content === "string" ? [] : blockImages(content);
	if (text.length === 0 && images.length === 0) return [];
	return [{ part: 0, kind, text, ...(images.length > 0 ? { images } : {}) }];
}

/**
 * The chat parts of one message: user text, assistant text (one part per text block), tool calls (name, newline,
 * JSON input) and tool results. Thinking, custom and summary messages are not conversation turns and are not logged.
 * Every tool result is an echo, history reads included: each session entry is logged once under its own source key,
 * so no entry reaches the chat twice.
 */
export function continuousChatMessageParts(message: AgentMessage): ContinuousChatMessagePart[] {
	switch (message.role) {
		case "user":
			return wholeMessagePart(isExternalEvidenceMessage(message) ? "work" : "user", message.content);
		case "assistant": {
			const parts: ContinuousChatMessagePart[] = [];
			message.content.forEach((block, index) => {
				if (block.type === "text" && block.text.length > 0) {
					parts.push({ part: index, kind: "pi", text: block.text });
				} else if (block.type === "toolCall") {
					parts.push({ part: index, kind: "tool", text: `${block.name}\n${JSON.stringify(block.arguments)}` });
				}
			});
			return [...parts, ...assistantFailureParts(message)];
		}
		case "toolResult": {
			const parts = wholeMessagePart("echo", message.content);
			const output = continuousChatToolOutputFromResult(message.toolName, message.details);
			return output ? parts.map((part) => ({ ...part, toolOutput: output })) : parts;
		}
		default:
			// Custom messages, committed transient records among them, bash runs and summaries are never chat turns.
			return [];
	}
}

/**
 * The chat parts of a session entry. Only the harness's own synthetic failure messages (origin `local`, written by the
 * agent loop and the agent) contribute only bounded failure facts; their synthetic content remains excluded.
 */
export function continuousChatEntryParts(entry: SessionEntry): ContinuousChatMessagePart[] {
	if (entry.type === "custom_message") {
		// Validate reserved metadata, but defer every version's work history until proven consumption.
		parentInputOf(entry);
		return [];
	}
	if (entry.type === "message") {
		const control = parseWorkerControlRecord(entry.workerControl);
		if (entry.message.role === "user" && control?.hostEvent) {
			return wholeMessagePart("work", entry.message.content).map((part) => ({
				...part,
				sourceEntryId: entry.id,
				sourceKey: `host-event:${control.hostEvent!.bindingDigest}:${part.part}`,
			}));
		}
		if (entry.origin !== "local") return continuousChatMessageParts(entry.message);
		return entry.message.role === "assistant" ? assistantFailureParts(entry.message) : [];
	}
	if (entry.type !== "custom" || entry.customType !== CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE) return [];
	const report = workReportEntry(entry.data);
	if (report === undefined) return [];
	return [
		{
			part: 0,
			kind: "work",
			// Old entries retain their exact bytes: chunk idempotency depends on the original text boundaries.
			text: report.transcriptReference
				? `[${report.name}] [transcript ${report.transcriptReference}] ${report.text}`
				: `[${report.name}] ${report.text}`,
			sourceKey: `work:${report.claimId}`,
		},
	];
}

/** Live and recovered records must have identical source keys and occurrence times. */
function appendInput(
	sessionId: string,
	entry: SessionEntry,
	piece: ContinuousChatMessagePart,
	asNote = false,
): ContinuousChatAppendInput {
	const key = `${sessionId}:${entry.id}:${piece.part}`;
	return {
		kind: asNote ? "note" : piece.kind,
		date: asNote ? entry.timestamp : (piece.date ?? entry.timestamp),
		text: asNote ? `${piece.kind}: ${piece.text}` : piece.text,
		...(piece.images ? { images: piece.images } : {}),
		...(piece.toolOutput ? { toolOutput: piece.toolOutput } : {}),
		sourceKey: asNote ? key : (piece.sourceKey ?? key),
		source: { sessionId, entryId: piece.sourceEntryId ?? entry.id },
	};
}

export interface ContinuousChatIngestorDeps {
	appender: Pick<ContinuousChatRuntime, "append" | "appendMany">;
	/** The entry of an announced persistence; the ingestor never reads the session file itself. */
	readEntry(entryId: string): SessionEntry | undefined;
	isLiveBranchEntry?(entryId: string): boolean;
	getParentInputConsumptionSource(): ParentInputConsumptionSource;
	warn(message: string): void;
}

// A live continuation only needs a short suffix. Older or untracked ranges fall back to the complete tree view.
const MAX_TRACKED_ARRIVALS = 256;

export interface LiveWorkerReportArrival {
	readonly id: number;
	readonly attemptId: string;
	readonly name: string;
}

interface LiveArrivalProof {
	readonly reports: readonly LiveWorkerReportArrival[];
	readonly settledWakeId?: string;
	isCurrent(): boolean;
}

type LiveArrival = {
	id: number;
	sessionId: string;
	entryId: string;
	settlement?: ParentWakeSettlement & { id: string };
};

type IngestTask = { sessionId: string; entryId: string; leafAppend: boolean };

export class ContinuousChatIngestor {
	private readonly deps: ContinuousChatIngestorDeps;
	/** Announced work in arrival order. The head stays until it is logged, so a failure never drops an event. */
	private readonly queue: IngestTask[] = [];
	/** Passes run one at a time. Each pass works from the head until the queue is empty or the head fails. */
	private tail: Promise<void> = Promise.resolve();
	/** Set by a failed head, cleared when the head is logged. Every `settled()` rejects with it while it is set. */
	private failure: Error | undefined;
	private closed = false;
	private readonly liveArrivals: Array<LiveArrival | undefined> = [];

	constructor(deps: ContinuousChatIngestorDeps) {
		this.deps = deps;
	}

	/** Announcements of durable session writes. Each entry is logged once, in announcement order. */
	notifyEntriesPersisted(event: SessionEntriesPersistedEvent): void {
		this.enqueue(event.sessionId, event.entryIds, !event.rewritten && event.leafAppend !== undefined);
	}

	/** A restart can recover the log, never live delivery evidence for a prior wake. */
	ingestEntries(sessionId: string, entryIds: readonly string[]): void {
		this.enqueue(sessionId, entryIds, false);
	}

	private enqueue(sessionId: string, entryIds: readonly string[], leafAppend: boolean): void {
		if (this.closed) return;
		for (const entryId of entryIds) this.queue.push({ sessionId, entryId, leafAppend });
		void this.schedule();
	}

	/** The entries of one earlier session, streamed into bounded bulk appends in file order. */
	async importLegacySession(
		sessionId: string,
		source: ContinuousChatLegacyEntrySource,
		signal?: AbortSignal,
	): Promise<void> {
		// Refused, never skipped: a silent return would let the import mark itself complete without these entries.
		if (this.closed) throw new Error("Continuous-chat ingestion is closed; the legacy import cannot run.");
		await this.logSessionEntries(sessionId, source, "legacy", signal);
	}

	/** Recover an unsettled session or only its proven parent inputs, ordered with live appends. */
	recoverSession(
		sessionId: string,
		source: ContinuousChatLegacyEntrySource,
		mode: "canonical" | "parent",
		signal?: AbortSignal,
	): Promise<void> {
		if (this.closed)
			return Promise.reject(new Error("Continuous-chat ingestion is closed; cannot recover session entries."));
		const run = this.tail.then(() => this.logSessionEntries(sessionId, source, mode, signal));
		this.tail = run.catch(() => undefined);
		return run;
	}

	/** Retries the head now and resolves once the queue is empty. Rejects with the failure while one is outstanding. */
	async flush(): Promise<void> {
		await this.schedule();
		this.throwFailure();
	}

	/** Resolves once the queue is empty. Rejects with the stored failure while one is outstanding; never retries. */
	async settled(): Promise<void> {
		await this.idle();
		this.throwFailure();
	}

	/** Stops accepting announcements. Records already queued still run; see `idle`. */
	dispose(): void {
		this.closed = true;
	}

	/** Waits until no pass is running or scheduled. Never rejects: a failed head is left queued and reported. */
	async idle(): Promise<void> {
		let tail: Promise<void>;
		do {
			tail = this.tail;
			await tail;
		} while (tail !== this.tail);
	}

	private throwFailure(): void {
		if (this.failure !== undefined) throw this.failure;
	}

	/** Queues one pass after the running ones. Each pass retries the head, so every later call is also a retry. */
	private schedule(): Promise<void> {
		this.tail = this.tail.then(() => this.pass());
		return this.tail;
	}

	private async pass(): Promise<void> {
		while (this.queue.length > 0) {
			try {
				const consumed = await this.ingestNextBatch();
				this.failure = undefined;
				this.queue.splice(0, consumed);
			} catch (error) {
				const failure = error instanceof Error ? error : new Error(String(error));
				// Each retry of the same failure is silent: only a new cause is reported.
				if (this.failure?.message !== failure.message) {
					this.deps.warn(`Continuous chat ingestion is waiting to retry: ${failure.message}`);
				}
				this.failure = failure;
				return;
			}
		}
	}

	private async entryParts(
		entry: SessionEntry,
		source: ParentInputConsumptionSource,
		signal?: AbortSignal,
	): Promise<ContinuousChatMessagePart[]> {
		const consumed = await resolveParentInputConsumption(entry, source, signal);
		return [
			...continuousChatEntryParts(entry),
			...consumed.map((input, part) => ({
				part,
				kind: "work" as const,
				text: `[Harness background delivery ${input.deliveryId}; not owner-authored evidence] ${input.text}`,
				sourceKey: `parent:${source.sessionId}:${input.entryId}:0`,
				sourceEntryId: input.entryId,
			})),
		];
	}

	private async ingestNextBatch(): Promise<number> {
		const source = this.deps.getParentInputConsumptionSource();
		const pending: Array<{ input: ContinuousChatAppendInput; arrival?: Omit<LiveArrival, "id"> }> = [];
		let tasksProcessed = 0;
		for (const task of this.queue) {
			let entry: SessionEntry | undefined;
			let parts: ContinuousChatMessagePart[];
			try {
				entry = this.deps.readEntry(task.entryId);
				if (entry === undefined || entry.id !== task.entryId)
					throw new Error(`Persisted session entry ${task.entryId} is not readable.`);
				parts = await this.entryParts(entry, source);
			} catch (error) {
				if (tasksProcessed > 0) break;
				throw error;
			}
			if (tasksProcessed > 0 && pending.length + parts.length > CONTINUOUS_CHAT_MAX_BULK_INPUTS) break;
			const workerReport = this.liveWorkerReport(entry) !== undefined;
			// The settlement logs the proven input first. Its following consumption receipt shares that source key.
			const settled =
				task.leafAppend && task.sessionId === source.sessionId && parts.length === 1
					? parentWakeSettlementOf(entry)
					: undefined;
			for (const piece of parts) {
				let arrival: Omit<LiveArrival, "id"> | undefined;
				if (piece.sourceEntryId === undefined) {
					if ((entry.type === "message" && piece.kind !== "work") || workerReport)
						arrival = { sessionId: task.sessionId, entryId: task.entryId };
				} else if (settled) {
					const input = this.deps.readEntry(piece.sourceEntryId);
					if (input?.type === "custom_message" && input.customType === PROACTIVE_ANGLE_CUSTOM_TYPE)
						arrival = {
							sessionId: task.sessionId,
							entryId: piece.sourceEntryId,
							settlement: { ...settled, id: entry.id },
						};
				}
				pending.push({
					input: appendInput(task.sessionId, entry, piece),
					arrival,
				});
			}
			tasksProcessed++;
			if (pending.length >= CONTINUOUS_CHAT_MAX_BULK_INPUTS) break;
		}
		if (pending.length === 1) {
			const item = pending[0]!;
			this.recordLiveArrivals(item, await this.deps.appender.append(item.input));
		} else {
			for (let offset = 0; offset < pending.length; offset += CONTINUOUS_CHAT_MAX_BULK_INPUTS) {
				const chunk = pending.slice(offset, offset + CONTINUOUS_CHAT_MAX_BULK_INPUTS);
				const results = await this.deps.appender.appendMany(chunk.map((item) => item.input));
				for (let index = 0; index < chunk.length; index++) {
					const result = results[index];
					if (result) this.recordLiveArrivals(chunk[index]!, result);
				}
			}
		}
		return tasksProcessed;
	}

	private recordLiveArrivals(
		item: { arrival?: Omit<LiveArrival, "id"> },
		result: {
			deduplicated: boolean;
			records: Array<{ id: number; source?: { sessionId: string; entryId: string } }>;
		},
	): void {
		// Replayed appends cannot establish provenance for an arrival already present in the chat.
		const { arrival } = item;
		if (result.deduplicated || !arrival || (arrival.settlement && result.records.length !== 1)) return;
		for (const record of result.records) {
			if (record.source?.sessionId !== arrival.sessionId || record.source.entryId !== arrival.entryId) continue;
			const { id } = record;
			this.liveArrivals[id % MAX_TRACKED_ARRIVALS] = { id, ...arrival };
		}
	}

	private liveWorkerReport(entry: SessionEntry): ContinuousChatWorkReportEntry | undefined {
		if (entry.type !== "custom" || entry.customType !== CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE) return undefined;
		const report = workReportEntry(entry.data);
		return report && isLiveWorkerReport(entry.data, report.claimId) ? report : undefined;
	}

	/** Accounts for each arrival from the previous turn or from one of the current handoff's exact live reports. */
	proveLiveArrivals(
		sessionId: string,
		first: number,
		end: number,
		history: readonly AgentMessage[],
		handoff?: {
			attemptIds: readonly string[];
			isReportOnBranch(entryId: string): boolean;
		},
		readLiveBranchMessageEntry?: (message: AgentMessage) => SessionEntry | undefined,
	): LiveArrivalProof | undefined {
		if (end < first || end - first > MAX_TRACKED_ARRIVALS) return undefined;
		const messages = new Set(history);
		const attempts = new Set(handoff?.attemptIds);
		const reports: LiveWorkerReportArrival[] = [];
		const reportEntries = new Map<string, { id: string; entry: CustomEntry; data: unknown }>();
		let angle: LiveArrival | undefined;
		for (let id = first; id < end; id++) {
			const arrival = this.liveArrivals[id % MAX_TRACKED_ARRIVALS];
			if (arrival?.id !== id || arrival.sessionId !== sessionId) return undefined;
			if (arrival.settlement) {
				if (angle) return undefined;
				angle = arrival;
				continue;
			}
			const entry = this.deps.readEntry(arrival.entryId);
			if (!entry) return undefined;
			if (entry.type === "message" && messages.has(entry.message)) continue;
			if (entry.type !== "custom") return undefined;
			const report = this.liveWorkerReport(entry);
			if (!report || !attempts.has(report.claimId) || !handoff?.isReportOnBranch(entry.id)) return undefined;
			const previous = reportEntries.get(report.claimId);
			if (previous !== undefined && previous.entry !== entry) return undefined;
			reportEntries.set(report.claimId, { id: entry.id, entry, data: entry.data });
			reports.push({ id, attemptId: report.claimId, name: report.name });
		}
		if (reports.length > 0 && reportEntries.size !== attempts.size) return undefined;
		const opening = history[0];
		let angleCurrent: (() => boolean) | undefined;
		if (angle || (opening?.role === "custom" && opening.customType === PROACTIVE_ANGLE_CUSTOM_TYPE)) {
			if (!angle?.settlement || !readLiveBranchMessageEntry) return undefined;
			// A delivered nudge can carry its own tool loop and replayable controls, never a second instruction.
			const body = history.slice(2);
			if (body.some((row) => row.role === "user") || !replayableBodyAliases(body, false)) return undefined;
			const { settlement, entryId, id } = angle;
			const manifest = history[1];
			const terminal = history.at(-1);
			if (terminal?.role !== "assistant") return undefined;
			angleCurrent = () => {
				if (
					this.liveArrivals[id % MAX_TRACKED_ARRIVALS]?.id !== id ||
					!this.deps.isLiveBranchEntry?.(settlement.id)
				)
					return false;
				const wake = readLiveProactiveWake(opening, manifest, sessionId, readLiveBranchMessageEntry);
				return (
					wake?.wakeId === settlement.wakeId &&
					wake.inputs[0]?.entryId === entryId &&
					readLiveBranchMessageEntry(terminal)?.id === settlement.assistantMessageEntryId
				);
			};
			if (!angleCurrent()) return undefined;
		}
		return {
			reports,
			settledWakeId: angle?.settlement?.wakeId,
			isCurrent: () => {
				if (angleCurrent && !angleCurrent()) return false;
				for (const { id, entry, data } of reportEntries.values()) {
					if (
						this.deps.readEntry(id) !== entry ||
						entry.customType !== CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE ||
						entry.data !== data ||
						!handoff?.isReportOnBranch(id)
					)
						return false;
				}
				return true;
			},
		};
	}

	/**
	 * Streams an earlier session in bounded bulk calls: the chat never holds more than one batch of the session at a
	 * time. Legacy sessions wrap conversational parts as `note` records while preserving canonical `work` reports;
	 * recovered ICM sessions keep all canonical message kinds. Every unit is deduplicated by its own source key.
	 */
	private async logSessionEntries(
		sessionId: string,
		source: ContinuousChatLegacyEntrySource,
		mode: "legacy" | "canonical" | "parent",
		signal?: AbortSignal,
	): Promise<void> {
		signal?.throwIfAborted();
		const maxLegacyParts = 32;
		let batch: ContinuousChatAppendInput[] = [];
		let derived: ContinuousChatAppendInput[] = [];
		for await (const entry of source.entries) {
			signal?.throwIfAborted();
			for (const piece of await this.entryParts(entry, source, signal)) {
				if (mode === "parent" && piece.sourceEntryId === undefined) continue;
				if (mode === "legacy" && piece.kind === "echo") continue;
				const asNote = mode === "legacy" && piece.sourceEntryId === undefined;
				const target = mode === "legacy" && !asNote ? derived : batch;
				target.push(appendInput(sessionId, entry, piece, asNote));
				if (!asNote && target.length === CONTINUOUS_CHAT_MAX_BULK_INPUTS) {
					await this.deps.appender.appendMany(target, "history");
					signal?.throwIfAborted();
					if (target === derived) derived = [];
					else batch = [];
				} else if (asNote && batch.length > maxLegacyParts * 2) {
					batch = batch.slice(-maxLegacyParts);
				}
			}
		}
		signal?.throwIfAborted();
		if (mode === "legacy" && batch.length > maxLegacyParts) {
			batch = batch.slice(-maxLegacyParts);
		}
		if (batch.length > 0) await this.deps.appender.appendMany(batch, "history");
		if (derived.length > 0) await this.deps.appender.appendMany(derived, "history");
		signal?.throwIfAborted();
	}
}
