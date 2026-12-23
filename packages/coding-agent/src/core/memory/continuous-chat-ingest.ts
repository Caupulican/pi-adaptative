/** Canonical, idempotent ingestion from session entries, legacy imports, and worker reports into chat records. */

import type { ImageContent, TextContent } from "@caupulican/pi-ai";
import type { AgentMessage } from "../../kernel/index.ts";
import { resolveParentInputConsumption } from "../../kernel/session/parent-input-consumption.ts";
import {
	type ParentInputConsumptionSource,
	type ParentWakeSettlement,
	parentInputConsumptionOf,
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
import { isLiveTailWakeType, readLiveProactiveWake } from "./continuous-chat-live-entry.ts";
import { parseContinuousChatNavigationCommand } from "./continuous-chat-navigation.ts";
import type { ContinuousChatRuntime } from "./continuous-chat-runtime.ts";
import { CONTINUOUS_CHAT_MAX_BULK_INPUTS } from "./continuous-chat-store.ts";
import { continuousChatToolOutputFromResult } from "./continuous-chat-tool-output.ts";

const isLiveTailWakeEntry = (entry: SessionEntry | undefined): boolean =>
	entry?.type === "custom_message" && isLiveTailWakeType(entry.customType, entry.details);
const isLiveTailWakeMessage = (message: AgentMessage | undefined): boolean =>
	message?.role === "custom" && isLiveTailWakeType(message.customType, message.details);
export interface ContinuousChatMessagePart {
	part: number;
	kind: Exclude<ContinuousChatMessageKind, "note">;
	text: string;
	images?: ContinuousChatImageInput[];
	toolOutput?: ContinuousChatToolOutput;
	sourceKey?: string;
	sourceEntryId?: string;
	date?: string;
}
export const CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE = "continuous_chat_work_report";
export interface ContinuousChatWorkReportEntry {
	version: 1;
	name: string;
	claimId: string;
	text: string;
	timestamp: number;
	transcriptReference?: string;
}

function workReportEntry(value: unknown): ContinuousChatWorkReportEntry | undefined {
	if (!isPlainRecord(value) || value.version !== 1) return undefined;
	const { name, claimId, text, timestamp } = value;
	if (
		typeof name !== "string" ||
		typeof claimId !== "string" ||
		typeof text !== "string" ||
		typeof timestamp !== "number" ||
		!Number.isFinite(timestamp) ||
		Number.isNaN(new Date(timestamp).getTime())
	)
		return undefined;
	if ("status" in parseContinuousChatNavigationCommand("zoom", { id: name, page: 0 })) return undefined;
	const transcriptReference =
		typeof value.transcriptReference === "string" && parseWorkerTranscriptReference(value.transcriptReference)
			? value.transcriptReference
			: undefined;
	return { version: 1, name, claimId, text, timestamp, ...(transcriptReference ? { transcriptReference } : {}) };
}

type ContentBlock = TextContent | ImageContent;

function assistantFailureParts(message: Extract<AgentMessage, { role: "assistant" }>): ContinuousChatMessagePart[] {
	if (message.stopReason !== "error" && message.stopReason !== "aborted") return [];
	const fallback =
		message.stopReason === "aborted" ? "The turn was stopped before it finished." : "No failure detail was recorded.";
	const reason = boundedRedactedDiagnosticText(message.errorMessage ?? "") ?? fallback;
	// After every content block: a block's own index can never name the failure part.
	return [{ part: message.content.length, kind: "pi", text: `[Harness turn ${message.stopReason}] ${reason}` }];
}

function blockText(blocks: readonly ContentBlock[]): string {
	return blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}
function blockImages(blocks: readonly ContentBlock[]): ContinuousChatImageInput[] {
	return blocks.flatMap((block) => (block.type === "image" ? [{ mimeType: block.mimeType, data: block.data }] : []));
}

function wholeMessagePart(
	kind: ContinuousChatMessagePart["kind"],
	content: string | readonly ContentBlock[],
): ContinuousChatMessagePart[] {
	const text = typeof content === "string" ? content : blockText(content);
	const images = typeof content === "string" ? [] : blockImages(content);
	if (text.length === 0 && images.length === 0) return [];
	return [{ part: 0, kind, text, ...(images.length > 0 ? { images } : {}) }];
}

/** Chat parts for one message (user, assistant text/toolCalls, toolResult echoes); custom/thinking are skipped. */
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

/** Chat parts for a session entry; synthetic local failures contribute bounded facts only. */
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
	readEntry(entryId: string): SessionEntry | undefined;
	isLiveBranchEntry?(entryId: string): boolean;
	getParentInputConsumptionSource(): ParentInputConsumptionSource;
	warn(message: string): void;
}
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
	noteConsumption?: { id: string; authorizationEntryId: string };
};
type IngestTask = { sessionId: string; entryId: string; leafAppend: boolean };
export class ContinuousChatIngestor {
	private readonly deps: ContinuousChatIngestorDeps;
	private readonly queue: IngestTask[] = [];
	private tail: Promise<void> = Promise.resolve();
	private failure: Error | undefined;
	private closed = false;
	private readonly liveArrivals: Array<LiveArrival | undefined> = [];

	constructor(deps: ContinuousChatIngestorDeps) {
		this.deps = deps;
	}
	notifyEntriesPersisted(event: SessionEntriesPersistedEvent): void {
		this.enqueue(event.sessionId, event.entryIds, !event.rewritten && event.leafAppend !== undefined);
	}
	ingestEntries(sessionId: string, entryIds: readonly string[]): void {
		this.enqueue(sessionId, entryIds, false);
	}

	private enqueue(sessionId: string, entryIds: readonly string[], leafAppend: boolean): void {
		if (this.closed) return;
		for (const entryId of entryIds) this.queue.push({ sessionId, entryId, leafAppend });
		void this.schedule();
	}
	async importLegacySession(
		sessionId: string,
		source: ContinuousChatLegacyEntrySource,
		signal?: AbortSignal,
	): Promise<void> {
		if (this.closed) throw new Error("Continuous-chat ingestion is closed; the legacy import cannot run.");
		await this.logSessionEntries(sessionId, source, "legacy", signal);
	}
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

	async flush(): Promise<void> {
		await this.schedule();
		this.throwFailure();
	}
	async settled(): Promise<void> {
		await this.idle();
		this.throwFailure();
	}
	dispose(): void {
		this.closed = true;
	}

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
				date: input.timestamp,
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
			const rawConsumption =
				task.leafAppend && task.sessionId === source.sessionId ? parentInputConsumptionOf(entry) : undefined;
			const noteConsumed = rawConsumption?.mode === "next-owner-turn" ? rawConsumption : undefined;
			for (const piece of parts) {
				let arrival: Omit<LiveArrival, "id"> | undefined;
				if (piece.sourceEntryId === undefined) {
					if ((entry.type === "message" && piece.kind !== "work") || workerReport)
						arrival = { sessionId: task.sessionId, entryId: task.entryId };
				} else if (settled) {
					const input = this.deps.readEntry(piece.sourceEntryId);
					if (isLiveTailWakeEntry(input))
						arrival = {
							sessionId: task.sessionId,
							entryId: piece.sourceEntryId,
							settlement: { ...settled, id: entry.id },
						};
				} else if (noteConsumed?.inputs.some((item) => item.entryId === piece.sourceEntryId)) {
					arrival = {
						sessionId: task.sessionId,
						entryId: piece.sourceEntryId,
						noteConsumption: { id: entry.id, authorizationEntryId: noteConsumed.authorizationEntryId },
					};
				}
				pending.push({ input: appendInput(task.sessionId, entry, piece), arrival });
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
		const noteConsumptions: Array<{
			id: number;
			receiptId: string;
			entry: SessionEntry;
			authId: string;
			authEntry: SessionEntry;
		}> = [];
		let angle: LiveArrival | undefined;
		for (let id = first; id < end; id++) {
			const arrival = this.liveArrivals[id % MAX_TRACKED_ARRIVALS];
			if (arrival?.id !== id || arrival.sessionId !== sessionId) return undefined;
			if (arrival.settlement) {
				if (angle) return undefined;
				angle = arrival;
				continue;
			}
			if (arrival.noteConsumption) {
				const receiptEntry = this.deps.readEntry(arrival.noteConsumption.id);
				const authEntry = this.deps.readEntry(arrival.noteConsumption.authorizationEntryId);
				if (
					!receiptEntry ||
					!authEntry ||
					authEntry.type !== "message" ||
					!messages.has(authEntry.message) ||
					!this.deps.isLiveBranchEntry?.(receiptEntry.id) ||
					!this.deps.isLiveBranchEntry?.(authEntry.id)
				)
					return undefined;
				const parsed = parentInputConsumptionOf(receiptEntry);
				if (
					parsed?.mode !== "next-owner-turn" ||
					parsed.authorizationEntryId !== arrival.noteConsumption.authorizationEntryId ||
					!parsed.inputs.some((item) => item.entryId === arrival.entryId)
				)
					return undefined;
				noteConsumptions.push({
					id,
					receiptId: receiptEntry.id,
					entry: receiptEntry,
					authId: authEntry.id,
					authEntry,
				});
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
		if (angle || isLiveTailWakeMessage(opening)) {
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
				for (const item of noteConsumptions) {
					if (
						this.liveArrivals[item.id % MAX_TRACKED_ARRIVALS]?.id !== item.id ||
						this.deps.readEntry(item.receiptId) !== item.entry ||
						this.deps.readEntry(item.authId) !== item.authEntry ||
						!this.deps.isLiveBranchEntry?.(item.receiptId) ||
						!this.deps.isLiveBranchEntry?.(item.authId)
					)
						return false;
				}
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
		if (mode === "legacy" && batch.length > maxLegacyParts) batch = batch.slice(-maxLegacyParts);
		if (batch.length > 0) await this.deps.appender.appendMany(batch, "history");
		if (derived.length > 0) await this.deps.appender.appendMany(derived, "history");
		signal?.throwIfAborted();
	}
}
