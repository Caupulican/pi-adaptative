import { createHash } from "node:crypto";
import type { Message } from "@caupulican/pi-ai/types";
import type { CustomMessage } from "../messages.ts";
import { isPlainRecord } from "../utils/value-guards.ts";
import { PARENT_INPUT_WAKE_CUSTOM_TYPE, PROACTIVE_ANGLE_CUSTOM_TYPE } from "./parent-input-custom-types.ts";
import type { SessionAppendReceipt } from "./session-append-receipt.ts";
import type { CustomEntry, SessionEntry } from "./session-entries.ts";

export interface ParentInputAppendReceipt extends SessionAppendReceipt {
	readonly created: boolean;
}

export type ParentInputAppendGuard = (append: () => ParentInputAppendReceipt) => ParentInputAppendReceipt;

export function appendWithParentInputGuard(
	append: () => SessionAppendReceipt,
	guard?: ParentInputAppendGuard,
): ParentInputAppendReceipt {
	let receipt: ParentInputAppendReceipt | undefined;
	let open = true;
	const admit = () => {
		if (!open) throw new Error("Parent input append admission has ended.");
		open = false;
		receipt = { ...append(), created: true };
		return receipt;
	};
	try {
		if (guard) guard(admit);
		else admit();
		if (!receipt) throw new Error("Parent input producer did not admit the append.");
		return receipt;
	} catch (error) {
		if (receipt) return receipt;
		throw error;
	} finally {
		open = false;
	}
}

export const PARENT_INPUT_SETTLED_CUSTOM_TYPE = "parent_input_wake_settled";
export { PARENT_INPUT_WAKE_CUSTOM_TYPE, PROACTIVE_ANGLE_CUSTOM_TYPE };
export const MAX_PENDING_PARENT_INPUTS = 256;
export const MAX_PARENT_WAKE_CHARS = 64 * 1024;
export const PARENT_NOTE_REQUEST_CUSTOM_TYPE = "parent_note_request";
export const PARENT_INPUT_CONSUMED_CUSTOM_TYPE = "parent_input_consumed";
const HARNESS_NOTICE_CUSTOM_TYPE = "harness-notice";

/** Publish the terminal settlement and its consumption receipt in one ordered batch. */
export function parentWakeSettlementEntries(
	wakeId: string,
	completed: NonNullable<ParentInputWake["completed"]>,
	consumption: ParentInputConsumption,
	parentId: string | null,
	settlementId: string,
	receiptId: string,
	timestamp: string,
): [CustomEntry, CustomEntry] {
	return [
		{
			type: "custom",
			id: settlementId,
			parentId,
			timestamp,
			customType: PARENT_INPUT_SETTLED_CUSTOM_TYPE,
			data: { version: 1, wakeId, ...completed },
		},
		{
			type: "custom",
			id: receiptId,
			parentId: settlementId,
			timestamp,
			customType: PARENT_INPUT_CONSUMED_CUSTOM_TYPE,
			data: consumption,
		},
	];
}
export type ParentInputMode = "turn" | "next-owner-turn";
const parentInputCache = new WeakMap<SessionEntry, PersistedParentInput | undefined>();
const parentMessageCache = new WeakMap<CustomMessage<unknown>, ParentInputMetadata | undefined>();

export interface ParentInputOrigin {
	readonly sessionId: string;
	readonly sessionFile?: string;
	readonly leafId: string;
}

export interface ParentInputIdentity {
	readonly deliveryId: string;
	readonly payloadDigest: string;
	readonly origin: ParentInputOrigin;
	readonly goalId?: string;
	readonly mode?: ParentInputMode;
}

export interface ParentInputMetadata extends ParentInputIdentity {
	readonly version: 2;
	readonly mode: ParentInputMode;
	readonly messageDigest: string;
}

export interface PersistedParentInput {
	readonly entryId: string;
	readonly metadata: ParentInputMetadata;
}

/** Caller identity and physical body identity are both checked on replay. */
export function parentInputMessage(
	identity: ParentInputIdentity,
	message: Pick<CustomMessage<unknown>, "customType" | "content" | "display" | "details">,
): CustomMessage<unknown> {
	if (identity.mode !== undefined && identity.mode !== "turn" && identity.mode !== "next-owner-turn")
		throw new TypeError("Parent input delivery mode is invalid.");
	if (!identity.deliveryId || identity.deliveryId.length > 256 || !/^[a-f0-9]{64}$/.test(identity.payloadDigest))
		throw new TypeError("Parent input requires a bounded delivery ID and SHA-256 payload digest.");
	const body = {
		customType: message.customType,
		content: structuredClone(message.content),
		display: message.display,
		details: structuredClone(message.details),
	};
	if (typeof body.content !== "string") throw new TypeError("Parent input requires a text payload.");
	if (JSON.stringify(body).length > MAX_PARENT_WAKE_CHARS)
		throw new RangeError("Parent input exceeds its bounded payload.");
	const metadata: ParentInputMetadata = {
		...structuredClone(identity),
		version: 2,
		mode: identity.mode ?? "turn",
		messageDigest: createHash("sha256").update(JSON.stringify(body)).digest("hex"),
	};
	return {
		...body,
		role: "custom",
		details: { parentInput: metadata, originalDetails: body.details },
		timestamp: Date.now(),
	};
}

/** Malformed reserved metadata is an error, not evidence that a delivery never existed. */
export function parentInputOf(entry: SessionEntry): PersistedParentInput | undefined {
	if (parentInputCache.has(entry)) return parentInputCache.get(entry);
	const value = parseParentInput(entry);
	parentInputCache.set(entry, value);
	return value;
}

/** The caller's details of a canonical parent input, which the ledger stores beside its own metadata. */
export function parentInputOriginalDetails(entry: SessionEntry): unknown {
	return entry.type === "custom_message" && parentInputOf(entry) && isPlainRecord(entry.details)
		? entry.details.originalDetails
		: undefined;
}

export function parentInputMetadataOfMessage(message: CustomMessage<unknown>): ParentInputMetadata | undefined {
	if (parentMessageCache.has(message)) return parentMessageCache.get(message);
	const input = parentInputOf({
		type: "custom_message",
		id: "message",
		parentId: null,
		timestamp: String(message.timestamp),
		customType: message.customType,
		content: message.content,
		display: message.display,
		details: message.details,
	});
	parentMessageCache.set(message, input?.metadata);
	return input?.metadata;
}

function parseParentInput(entry: SessionEntry): PersistedParentInput | undefined {
	if (entry.type !== "custom_message" || !isPlainRecord(entry.details) || !("parentInput" in entry.details))
		return undefined;
	const value = entry.details.parentInput;
	if (
		!isPlainRecord(value) ||
		(value.version !== 1 && value.version !== 2) ||
		(value.version === 2 && value.mode !== "turn" && value.mode !== "next-owner-turn") ||
		(value.version === 1 && value.mode !== undefined) ||
		typeof value.deliveryId !== "string" ||
		!value.deliveryId ||
		value.deliveryId.length > 256 ||
		typeof value.payloadDigest !== "string" ||
		!/^[a-f0-9]{64}$/.test(value.payloadDigest) ||
		typeof value.messageDigest !== "string" ||
		!/^[a-f0-9]{64}$/.test(value.messageDigest) ||
		!isPlainRecord(value.origin) ||
		typeof value.origin.sessionId !== "string" ||
		typeof value.origin.leafId !== "string" ||
		(value.origin.sessionFile !== undefined && typeof value.origin.sessionFile !== "string") ||
		(value.goalId !== undefined && typeof value.goalId !== "string")
	)
		throw new Error("Parent input metadata requires inspection.");
	const body = {
		customType: entry.customType,
		content: entry.content,
		display: entry.display,
		details: entry.details.originalDetails,
	};
	if (createHash("sha256").update(JSON.stringify(body)).digest("hex") !== value.messageDigest)
		throw new Error("Parent input payload does not match its saved digest.");
	return {
		entryId: entry.id,
		metadata: {
			// Version one represented only immediately waking deliveries.
			version: 2,
			mode: value.version === 1 ? "turn" : (value.mode as ParentInputMode),
			deliveryId: value.deliveryId,
			payloadDigest: value.payloadDigest,
			messageDigest: value.messageDigest,
			origin: {
				sessionId: value.origin.sessionId,
				leafId: value.origin.leafId,
				...(value.origin.sessionFile === undefined ? {} : { sessionFile: value.origin.sessionFile }),
			},
			...(value.goalId === undefined ? {} : { goalId: value.goalId }),
		},
	};
}

export const PARENT_INPUT_WAKE_REQUEST_CUSTOM_TYPE = "parent_input_wake_request";
export const MAX_PARENT_WAKE_INPUTS = 32;

export interface ParentWakeInput {
	readonly entryId: string;
	readonly deliveryId: string;
	readonly payloadDigest: string;
}

export interface ParentNoteSelection {
	readonly ownerInputId: string;
	readonly inputs: readonly ParentWakeInput[];
	readonly messages: readonly CustomMessage<unknown>[];
	readonly selectionId: string;
	readonly isCurrent: () => boolean;
}

export interface ParentInputConsumptionSource {
	readonly sessionId: string;
	readEntries(ids: readonly string[], signal?: AbortSignal): Promise<ReadonlyMap<string, SessionEntry>>;
	isAncestor(ancestorId: string, descendantId: string, signal?: AbortSignal): Promise<boolean>;
	findAncestors(
		descendantId: string,
		query: ParentInputEvidenceQuery,
		signal?: AbortSignal,
	): Promise<readonly string[]>;
}

export interface ParentInputEvidenceQuery {
	readonly type: SessionEntry["type"];
	readonly customType?: string;
	readonly requestId?: string;
	readonly wakeId?: string;
	readonly deliveryId?: string;
	readonly limit?: number;
}

export function isParentNoteOwnerId(value: string): boolean {
	return /^(prompt|steer|followUp):.+/.test(value) && value.length <= 256;
}

function parseParentInputReferences(value: unknown): readonly ParentWakeInput[] {
	if (!Array.isArray(value) || !value.length || value.length > MAX_PARENT_WAKE_INPUTS)
		throw new Error("Parent input selection exceeds its bound.");
	const ids = new Set<string>();
	const deliveries = new Set<string>();
	return value.map((item) => {
		if (
			!isPlainRecord(item) ||
			typeof item.entryId !== "string" ||
			!item.entryId ||
			typeof item.deliveryId !== "string" ||
			!item.deliveryId ||
			item.deliveryId.length > 256 ||
			typeof item.payloadDigest !== "string" ||
			!/^[a-f0-9]{64}$/.test(item.payloadDigest) ||
			ids.has(item.entryId) ||
			deliveries.has(item.deliveryId)
		)
			throw new Error("Parent input reference is invalid.");
		ids.add(item.entryId);
		deliveries.add(item.deliveryId);
		return { entryId: item.entryId, deliveryId: item.deliveryId, payloadDigest: item.payloadDigest };
	});
}

export type ParentInputRequestBinding =
	| {
			readonly kind: "owner";
			readonly requestId: string;
			readonly ownerEntryId: string;
			readonly ownerInputId: string;
			readonly inputs: readonly ParentWakeInput[];
	  }
	| { readonly kind: "wake"; readonly requestId: string; readonly wakeId: string };

export function parentInputRequestBindingOf(entry: SessionEntry): ParentInputRequestBinding | undefined {
	if (
		entry.type !== "custom" ||
		(entry.customType !== PARENT_NOTE_REQUEST_CUSTOM_TYPE &&
			entry.customType !== PARENT_INPUT_WAKE_REQUEST_CUSTOM_TYPE)
	)
		return undefined;
	const data = entry.data;
	if (!isPlainRecord(data) || data.version !== 1 || typeof data.requestId !== "string" || !data.requestId)
		throw new Error("Parent request binding is invalid.");
	if (entry.customType === PARENT_NOTE_REQUEST_CUSTOM_TYPE) {
		if (
			typeof data.ownerEntryId !== "string" ||
			!data.ownerEntryId ||
			typeof data.ownerInputId !== "string" ||
			!isParentNoteOwnerId(data.ownerInputId)
		)
			throw new Error("Parent request owner is invalid.");
		return {
			kind: "owner",
			requestId: data.requestId,
			ownerEntryId: data.ownerEntryId,
			ownerInputId: data.ownerInputId,
			inputs: parseParentInputReferences(data.inputs),
		};
	}
	if (typeof data.wakeId !== "string" || !/^[a-f0-9]{64}$/.test(data.wakeId))
		throw new Error("Parent request wake is invalid.");
	return { kind: "wake", requestId: data.requestId, wakeId: data.wakeId };
}

export const PARENT_INPUT_SKIPPED_CUSTOM_TYPE = "parent_input_skipped";

/**
 * A held next-owner-turn input its producer proved stale before any owner turn selected it. It names the exact pending
 * input; the input leaves the pending set and never reaches the model.
 */
export interface ParentInputSkip {
	readonly version: 1;
	readonly deliveryId: string;
	readonly entryId: string;
	readonly payloadDigest: string;
	/** Stable producer reason, e.g. `superseded`. */
	readonly reason: string;
}

export function parentInputSkipOf(entry: SessionEntry): ParentInputSkip | undefined {
	if (entry.type !== "custom" || entry.customType !== PARENT_INPUT_SKIPPED_CUSTOM_TYPE) return undefined;
	const data = entry.data;
	if (
		!isPlainRecord(data) ||
		data.version !== 1 ||
		typeof data.deliveryId !== "string" ||
		!data.deliveryId ||
		data.deliveryId.length > 256 ||
		typeof data.entryId !== "string" ||
		!data.entryId ||
		typeof data.payloadDigest !== "string" ||
		!/^[a-f0-9]{64}$/.test(data.payloadDigest) ||
		typeof data.reason !== "string" ||
		!/^[a-z][a-z_-]{0,63}$/.test(data.reason)
	)
		throw new Error("Parent input skip is invalid.");
	return {
		version: 1,
		deliveryId: data.deliveryId,
		entryId: data.entryId,
		payloadDigest: data.payloadDigest,
		reason: data.reason,
	};
}

export interface ParentWakeSettlement {
	readonly wakeId: string;
	readonly requestId: string;
	readonly assistantMessageEntryId: string;
}
export function parentWakeSettlementOf(entry: SessionEntry): ParentWakeSettlement | undefined {
	if (entry.type !== "custom" || entry.customType !== PARENT_INPUT_SETTLED_CUSTOM_TYPE) return undefined;
	const data = entry.data;
	if (
		!isPlainRecord(data) ||
		data.version !== 1 ||
		typeof data.wakeId !== "string" ||
		!/^[a-f0-9]{64}$/.test(data.wakeId) ||
		typeof data.requestId !== "string" ||
		!data.requestId ||
		typeof data.assistantMessageEntryId !== "string" ||
		!data.assistantMessageEntryId
	)
		throw new Error("Parent wake settlement is invalid.");
	return { wakeId: data.wakeId, requestId: data.requestId, assistantMessageEntryId: data.assistantMessageEntryId };
}

/** Sparse immutable keys for the shared source index; no content bodies are retained. */
export function parentInputEvidenceMetadata(entry: SessionEntry): readonly ParentInputEvidenceQuery[] {
	const key: ParentInputEvidenceQuery = { type: entry.type };
	if (entry.type === "request_snapshot" || entry.type === "provider_request_terminal")
		return [{ ...key, requestId: entry.requestId }];
	if (entry.type !== "custom" && entry.type !== "custom_message") return [];
	const base = { ...key, customType: entry.customType };
	const wake = parentWakeOf(entry);
	if (wake)
		return [
			{ ...base, wakeId: wake.wakeId },
			...wake.inputs.map((item) => ({ ...base, wakeId: wake.wakeId, deliveryId: item.deliveryId })),
		];
	const binding = parentInputRequestBindingOf(entry);
	if (binding?.kind === "wake") return [{ ...base, requestId: binding.requestId, wakeId: binding.wakeId }];
	if (binding?.kind === "owner")
		return [
			{ ...base, requestId: binding.requestId },
			...binding.inputs.map((item) => ({ ...base, requestId: binding.requestId, deliveryId: item.deliveryId })),
		];
	const settlement = parentWakeSettlementOf(entry);
	if (settlement) return [{ ...base, requestId: settlement.requestId, wakeId: settlement.wakeId }];
	const consumed = parentInputConsumptionOf(entry);
	if (consumed)
		return [
			{ ...base, requestId: consumed.requestId },
			...consumed.inputs.map((item) => ({ ...base, requestId: consumed.requestId, deliveryId: item.deliveryId })),
		];
	return [];
}

export interface ParentInputConsumption {
	readonly version: 1;
	readonly mode: ParentInputMode;
	readonly requestId: string;
	readonly requestSnapshotEntryId: string;
	readonly bindingEntryId: string;
	readonly authorizationEntryId: string;
	readonly terminalEntryId: string;
	readonly assistantMessageEntryId: string;
	readonly inputs: readonly ParentWakeInput[];
}

/**
 * Match only the former writer's mixed wake authority and owner binding, on its exact settlement chain.
 * @deprecated Separate per-mode receipts replace hybrid records; remove after sessions containing mixed-binding receipts are migrated or retired.
 */
export function isLegacyHybridConsumption(
	entry: SessionEntry,
	settlementEntry: SessionEntry,
	note: ParentInputConsumption,
	wake: ParentInputConsumption,
): boolean {
	const actual = parentInputConsumptionOf(entry);
	const settlement = parentWakeSettlementOf(settlementEntry);
	if (!actual || !settlement || note.mode !== "next-owner-turn" || wake.mode !== "turn") return false;
	if (
		entry.parentId !== settlementEntry.id ||
		settlementEntry.parentId !== wake.terminalEntryId ||
		note.requestId !== wake.requestId ||
		note.requestSnapshotEntryId !== wake.requestSnapshotEntryId ||
		note.terminalEntryId !== wake.terminalEntryId ||
		note.assistantMessageEntryId !== wake.assistantMessageEntryId ||
		settlement.requestId !== wake.requestId ||
		settlement.assistantMessageEntryId !== wake.assistantMessageEntryId ||
		note.inputs.some((item) =>
			wake.inputs.some((other) => other.entryId === item.entryId || other.deliveryId === item.deliveryId),
		)
	)
		return false;
	return (
		JSON.stringify(actual) === JSON.stringify({ ...wake, bindingEntryId: note.bindingEntryId, inputs: note.inputs })
	);
}

/** Reference-only work projection; bodies remain owned by their original accepted inputs. */
export function parentInputConsumptionOf(entry: SessionEntry): ParentInputConsumption | undefined {
	if (entry.type !== "custom" || entry.customType !== PARENT_INPUT_CONSUMED_CUSTOM_TYPE) return undefined;
	const data = entry.data;
	if (
		!isPlainRecord(data) ||
		data.version !== 1 ||
		typeof data.requestId !== "string" ||
		!data.requestId ||
		(data.mode !== "turn" && data.mode !== "next-owner-turn") ||
		typeof data.requestSnapshotEntryId !== "string" ||
		!data.requestSnapshotEntryId ||
		typeof data.bindingEntryId !== "string" ||
		!data.bindingEntryId ||
		typeof data.authorizationEntryId !== "string" ||
		!data.authorizationEntryId ||
		typeof data.terminalEntryId !== "string" ||
		!data.terminalEntryId ||
		typeof data.assistantMessageEntryId !== "string" ||
		!data.assistantMessageEntryId ||
		!Array.isArray(data.inputs) ||
		!data.inputs.length ||
		data.inputs.length > MAX_PARENT_WAKE_INPUTS
	)
		throw new Error("Consumed parent note projection requires inspection.");
	const inputs = parseParentInputReferences(data.inputs);
	return {
		version: 1,
		mode: data.mode,
		requestId: data.requestId,
		requestSnapshotEntryId: data.requestSnapshotEntryId,
		bindingEntryId: data.bindingEntryId,
		authorizationEntryId: data.authorizationEntryId,
		terminalEntryId: data.terminalEntryId,
		assistantMessageEntryId: data.assistantMessageEntryId,
		inputs,
	};
}

export function parentNoteMarker(selectionId: string): string {
	return `[Parent notes ${selectionId}]`;
}

/** Both wake modes bind only to a request that actually carries every selected canonical body. */
export function assertParentInputVisible(
	messages: readonly Message[],
	marker: string,
	contents: readonly string[],
): void {
	if (messages.at(-1)?.role === "assistant") throw new Error("Parent input request ends with an assistant answer.");
	const texts = messages.flatMap((message) => {
		if (message.role !== "user") return [];
		return typeof message.content === "string"
			? [message.content]
			: message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
	});
	if (![marker, ...contents].every((text) => texts.some((part) => part.includes(text))))
		throw new Error("The provider request does not carry every exact selected parent input.");
}
export interface ParentInputWake {
	readonly entryId: string;
	readonly wakeId: string;
	readonly inputs: readonly ParentWakeInput[];
	/** Exact accepted text, including for a wake recovered from an older transcript. */
	readonly content: string;
	/** Active request window reconstructed from the branch. */
	readonly window?: ParentWakeRequestWindow;
	readonly completed?: {
		readonly requestId: string;
		readonly assistantMessageEntryId: string;
		readonly terminalEntryId: string;
	};
}

export interface ParentWakeRequestWindow {
	admitsPriorEntry(entryId: string): boolean;
	readonly hasExcludedHistory: boolean;
}

/** Retain the accepted manifest and previous exchanges bound to it, leaving earlier history available for recall. */
export function parentWakeRequestWindow(
	branch: readonly SessionEntry[],
	wake: ParentInputWake,
): ParentWakeRequestWindow {
	const accepted = new Set<string>([wake.entryId, ...wake.inputs.map((input) => input.entryId)]);
	const start = branch.findIndex((entry) => entry.id === wake.inputs[0]?.entryId);
	if (start < 0) throw new Error("Parent wake request window has no canonical opening.");
	const priorHistory = new Set<string>();
	const bound = new Set<string>();
	for (let index = start; index < branch.length; index++) {
		const entry = branch[index]!;
		if (
			(entry.type === "message" && !(entry.message.role === "bashExecution" && entry.message.excludeFromContext)) ||
			entry.type === "custom_message" ||
			entry.type === "compaction" ||
			(entry.type === "branch_summary" && entry.summary)
		)
			priorHistory.add(entry.id);
		const binding = parentInputRequestBindingOf(entry);
		if (binding?.kind === "wake" && binding.wakeId === wake.wakeId) bound.add(binding.requestId);
	}
	for (let index = start; index < branch.length; index++) {
		const entry = branch[index]!;
		if (
			entry.type === "provider_request_terminal" &&
			bound.has(entry.requestId) &&
			entry.outcome === "completed" &&
			entry.assistantMessageEntryId
		)
			accepted.add(entry.assistantMessageEntryId);
		if (
			entry.type === "foreground_tool_terminal" &&
			bound.has(entry.requestId) &&
			accepted.has(entry.assistantMessageEntryId)
		)
			accepted.add(entry.resultMessageEntryId);
	}
	for (const id of accepted) priorHistory.delete(id);
	return { admitsPriorEntry: (id) => !priorHistory.has(id), hasExcludedHistory: priorHistory.size > 0 };
}

export function parentWakeContent(wakeId: string, inputs: readonly ParentWakeInput[]): string {
	return `${parentWakeMarker(wakeId)}\nRespond to these background deliveries above without continuing a goal: ${JSON.stringify(inputs.map(({ deliveryId }) => deliveryId))}`;
}

export function parentWakeMarker(wakeId: string): string {
	return `[Parent input wake ${wakeId}]`;
}

export function parentWakeOf(entry: SessionEntry): ParentInputWake | undefined {
	if (entry.type !== "custom_message" || entry.customType !== PARENT_INPUT_WAKE_CUSTOM_TYPE) return undefined;
	const data = entry.details;
	if (
		!isPlainRecord(data) ||
		(data.version !== 1 && data.version !== 2) ||
		data.detached !== true ||
		typeof data.wakeId !== "string" ||
		!/^[a-f0-9]{64}$/.test(data.wakeId) ||
		!Array.isArray(data.inputs) ||
		!data.inputs.length ||
		data.inputs.length > MAX_PARENT_WAKE_INPUTS
	)
		throw new Error("Parent wake manifest requires inspection.");
	const inputs = parseParentInputReferences(data.inputs);
	const expected =
		data.version === 1
			? `${parentWakeMarker(data.wakeId)}\nRespond to this detached batch of background inputs in the preceding canonical history. It does not continue any active goal.\n${JSON.stringify(inputs)}`
			: parentWakeContent(data.wakeId, inputs);
	if (createHash("sha256").update(JSON.stringify(inputs)).digest("hex") !== data.wakeId || entry.content !== expected)
		throw new Error("Parent wake content does not match its manifest.");
	return { entryId: entry.id, wakeId: data.wakeId, inputs, content: entry.content };
}

/** SessionManager owns this incremental projection; encoded bodies are verified once per append/load. */
export class ParentInputIndex {
	private readonly sessionId: string | undefined;
	private readonly accepted = new Map<string, PersistedParentInput>();
	private readonly pending = new Map<string, PersistedParentInput>();
	private readonly foreignPending = new Set<string>();
	private readonly skipped = new Set<string>();
	private readonly wakes = new Map<string, ParentInputWake>();
	private readonly settled = new Set<string>();
	private readonly foreignWakes = new Map<string, ParentInputWake>();
	private readonly angleInputIds = new Set<string>();
	private openAngleWakeId: string | undefined;
	private activeAngleRequest = false;
	private activeAngleRequestId: string | undefined;
	private inAngleToolFollowup = false;
	private readonly angleWakeEntryIds = new Set<string>();

	private trackAngleWakeStart(entryId: string, wakeId: string, isAngleWake: boolean): void {
		this.openAngleWakeId = isAngleWake ? wakeId : undefined;
		this.activeAngleRequest = false;
		this.activeAngleRequestId = undefined;
		this.inAngleToolFollowup = false;
		if (isAngleWake) this.angleWakeEntryIds.add(entryId);
	}

	private clearOpenAngleWake(wakeId: string): void {
		if (wakeId !== this.openAngleWakeId) return;
		this.openAngleWakeId = undefined;
		this.activeAngleRequest = false;
		this.activeAngleRequestId = undefined;
		this.inAngleToolFollowup = false;
	}

	private trackAngleEntry(entry: SessionEntry): void {
		if (entry.type === "message") {
			if (entry.message.role === "assistant") {
				if (this.openAngleWakeId !== undefined && this.activeAngleRequest) {
					this.angleWakeEntryIds.add(entry.id);
				} else if (!this.activeAngleRequest) {
					this.inAngleToolFollowup = false;
				}
				return;
			}
			if (this.openAngleWakeId !== undefined && (this.activeAngleRequest || this.inAngleToolFollowup)) {
				this.angleWakeEntryIds.add(entry.id);
			}
			return;
		}
		if (
			entry.type === "custom_message" &&
			this.openAngleWakeId !== undefined &&
			(this.activeAngleRequest || this.inAngleToolFollowup)
		) {
			this.angleWakeEntryIds.add(entry.id);
		}
	}
	private readonly foreignRequests = new Set<string>();

	constructor(sessionId?: string) {
		this.sessionId = sessionId;
	}

	private isForeignOrigin(sessionId: string): boolean {
		return this.sessionId !== undefined && sessionId !== this.sessionId;
	}
	private currentRequestId: string | undefined;
	private currentRequestEntryId: string | undefined;
	private currentWakeId: string | undefined;
	private readonly requestWakes = new Map<string, string>();
	private readonly requestNotes = new Map<string, readonly ParentWakeInput[]>();
	private readonly requestOwnerBindings = new Map<string, { entryId: string; snapshotEntryId: string }>();
	private readonly requestWakeBindings = new Map<string, { entryId: string; snapshotEntryId: string }>();
	private readonly expectedConsumptions = new Map<string, ParentInputConsumption>();
	private activeOwnerNote:
		| {
				readonly ownerEntryId: string;
				readonly inputs: readonly ParentWakeInput[];
				readonly bindingEntryId: string;
				requestId: string;
				awaitingToolFollowup: boolean;
				lastToolUseAssistantEntryId?: string;
		  }
		| undefined;
	private awaitingImmediateConsumption: { terminalId: string; mode: ParentInputMode } | undefined;
	private legacyNote: ParentInputConsumption | undefined;
	private consumptionKey(terminalId: string, mode: ParentInputMode): string {
		return `${mode}:${terminalId}`;
	}

	private isHarnessNoticeBatch(
		inputs: readonly ParentWakeInput[],
		lookup: (id: string) => SessionEntry | undefined,
	): boolean {
		return inputs.every((item) => {
			const saved = lookup(item.entryId);
			return saved?.type === "custom_message" && saved.customType === HARNESS_NOTICE_CUSTOM_TYPE;
		});
	}

	/** Prepared before the atomic terminal+projection publication; no independent receipt state. */
	consumption(
		terminal: SessionEntry,
		lookup: (id: string) => SessionEntry | undefined,
		mode: ParentInputMode,
	): ParentInputConsumption | undefined {
		if (
			terminal.type !== "provider_request_terminal" ||
			terminal.outcome !== "completed" ||
			!terminal.assistantMessageEntryId
		)
			return undefined;
		const wakeId = mode === "turn" ? this.requestWakes.get(terminal.requestId) : undefined;
		let inputs =
			mode === "turn"
				? wakeId
					? this.wakes.get(wakeId)?.inputs
					: undefined
				: this.requestNotes.get(terminal.requestId);
		let binding = (mode === "turn" ? this.requestWakeBindings : this.requestOwnerBindings).get(terminal.requestId);
		if (
			(!inputs?.length || !binding) &&
			mode === "next-owner-turn" &&
			this.activeOwnerNote &&
			!this.activeOwnerNote.awaitingToolFollowup &&
			this.activeOwnerNote.requestId === terminal.requestId &&
			this.currentRequestId === terminal.requestId &&
			this.currentRequestEntryId !== undefined
		) {
			inputs = this.activeOwnerNote.inputs;
			binding = { entryId: this.activeOwnerNote.bindingEntryId, snapshotEntryId: this.currentRequestEntryId };
		}
		if (!inputs?.length || !binding) return undefined;
		const answer = lookup(terminal.assistantMessageEntryId);
		const allowToolUse = mode === "next-owner-turn" && this.isHarnessNoticeBatch(inputs, lookup);
		if (
			answer?.type !== "message" ||
			answer.origin === "local" ||
			answer.message.role !== "assistant" ||
			(answer.message.stopReason !== "stop" &&
				answer.message.stopReason !== "length" &&
				(!allowToolUse || answer.message.stopReason !== "toolUse"))
		)
			return undefined;
		const bindingEntry = lookup(binding.entryId);
		const authorizationEntryId = wakeId
			? this.wakes.get(wakeId)?.entryId
			: bindingEntry?.type === "custom" &&
					isPlainRecord(bindingEntry.data) &&
					typeof bindingEntry.data.ownerEntryId === "string"
				? bindingEntry.data.ownerEntryId
				: undefined;
		if (!authorizationEntryId) throw new Error("Parent consumption authority is missing.");
		return {
			version: 1,
			mode,
			requestId: terminal.requestId,
			requestSnapshotEntryId: binding.snapshotEntryId,
			bindingEntryId: binding.entryId,
			authorizationEntryId,
			terminalEntryId: terminal.id,
			assistantMessageEntryId: terminal.assistantMessageEntryId,
			inputs,
		};
	}

	wakeConsumption(wakeId: string): ParentInputConsumption | undefined {
		const terminalId = this.wakes.get(wakeId)?.completed?.terminalEntryId;
		return terminalId ? this.expectedConsumptions.get(this.consumptionKey(terminalId, "turn")) : undefined;
	}

	apply(entry: SessionEntry, lookup: (id: string) => SessionEntry | undefined): void {
		if (entry.type === "custom_message" && entry.customType === PROACTIVE_ANGLE_CUSTOM_TYPE) {
			this.angleInputIds.add(entry.id);
		}
		const consumption = parentInputConsumptionOf(entry);
		if (this.awaitingImmediateConsumption) {
			const { terminalId, mode } = this.awaitingImmediateConsumption;
			if (consumption?.terminalEntryId !== terminalId || consumption.mode !== mode) {
				const key = this.consumptionKey(terminalId, mode);
				const settlement = parentWakeSettlementOf(entry);
				this.legacyNote =
					mode === "next-owner-turn" && settlement && entry.parentId === terminalId
						? this.expectedConsumptions.get(key)
						: undefined;
				this.expectedConsumptions.delete(key);
			}
		}
		this.awaitingImmediateConsumption = undefined;
		if (consumption) {
			if (
				consumption.inputs.some((item) => {
					const accepted = this.accepted.get(item.deliveryId);
					return accepted !== undefined && this.isForeignOrigin(accepted.metadata.origin.sessionId);
				})
			) {
				for (const item of consumption.inputs) this.foreignPending.delete(item.deliveryId);
				return;
			}
			const key = this.consumptionKey(consumption.terminalEntryId, consumption.mode);
			const expected = this.expectedConsumptions.get(key);
			const parent = entry.parentId ? lookup(entry.parentId) : undefined;
			const legacy = !!(
				expected &&
				parent &&
				this.legacyNote &&
				isLegacyHybridConsumption(entry, parent, this.legacyNote, expected)
			);
			if (!expected || (!legacy && JSON.stringify(expected) !== JSON.stringify(consumption)))
				throw new Error("Consumed parent note projection has no exact terminal proof.");
			if (consumption.mode === "turn" && this.openWake())
				throw new Error("Parent wake must settle before its work projection.");
			this.expectedConsumptions.delete(key);
			this.legacyNote = undefined;
			return;
		}
		const skip = parentInputSkipOf(entry);
		if (skip) {
			const accepted = this.accepted.get(skip.deliveryId);
			if (accepted && this.isForeignOrigin(accepted.metadata.origin.sessionId)) {
				this.foreignPending.delete(skip.deliveryId);
				this.skipped.add(skip.deliveryId);
				return;
			}
			const held = this.pending.get(skip.deliveryId);
			const inOpenWake = this.openWake()?.inputs.some((item) => item.deliveryId === skip.deliveryId) ?? false;
			if (
				!held ||
				(held.metadata.mode !== "next-owner-turn" && held.metadata.mode !== "turn") ||
				held.entryId !== skip.entryId ||
				held.metadata.payloadDigest !== skip.payloadDigest ||
				this.bound(skip.deliveryId) ||
				inOpenWake
			)
				throw new Error("Parent input skip does not name an exact unselected held input.");
			this.pending.delete(skip.deliveryId);
			this.skipped.add(skip.deliveryId);
			return;
		}
		const input = parentInputOf(entry);
		if (input) {
			if (this.accepted.has(input.metadata.deliveryId))
				throw new Error("Duplicate parent input delivery requires inspection.");
			this.accepted.set(input.metadata.deliveryId, input);
			if (!this.isForeignOrigin(input.metadata.origin.sessionId)) {
				this.pending.set(input.metadata.deliveryId, input);
				if (this.pending.size > MAX_PENDING_PARENT_INPUTS)
					throw new Error("Pending parent input capacity exceeded.");
			} else {
				this.foreignPending.add(input.metadata.deliveryId);
			}
			return;
		}
		const wake = parentWakeOf(entry);
		if (wake) {
			const hasForeignInput = wake.inputs.some((item) => {
				const accepted = this.accepted.get(item.deliveryId);
				return accepted !== undefined && this.isForeignOrigin(accepted.metadata.origin.sessionId);
			});
			const isAngleWake = wake.inputs.some((item) => this.angleInputIds.has(item.entryId));
			if (hasForeignInput) {
				this.foreignWakes.set(wake.wakeId, wake);
				this.activeOwnerNote = undefined;
				this.trackAngleWakeStart(entry.id, wake.wakeId, isAngleWake);
				return;
			}
			if (this.openWake() || this.wakes.has(wake.wakeId))
				throw new Error("Overlapping parent wake manifests require inspection.");
			for (const item of wake.inputs) {
				const accepted = this.pending.get(item.deliveryId);
				if (
					accepted?.entryId !== item.entryId ||
					accepted.metadata.payloadDigest !== item.payloadDigest ||
					accepted.metadata.mode !== "turn"
				)
					throw new Error("Parent wake does not name exact pending input.");
			}
			this.wakes.set(wake.wakeId, wake);
			this.currentWakeId = wake.wakeId;
			this.activeOwnerNote = undefined;
			this.trackAngleWakeStart(entry.id, wake.wakeId, isAngleWake);
			return;
		}
		if (
			(entry.type === "message" &&
				((entry.message.role === "user" && entry.origin !== "local") ||
					(entry.message.role === "assistant" &&
						entry.origin !== "local" &&
						this.activeOwnerNote?.awaitingToolFollowup))) ||
			entry.type === "custom_message" ||
			(entry.type === "foreground_tool_terminal" && entry.outcome === "cancelled")
		) {
			this.activeOwnerNote = undefined;
		}
		this.trackAngleEntry(entry);
		if (entry.type === "request_snapshot") {
			this.currentRequestId = entry.requestId;
			this.currentRequestEntryId = entry.id;
			this.activeAngleRequest = false;
			this.activeAngleRequestId = undefined;
			this.inAngleToolFollowup = false;
			if (this.activeOwnerNote) {
				const note = this.activeOwnerNote;
				const ids = entry.messageEntryIds;
				const lastId = note.lastToolUseAssistantEntryId;
				const idx = lastId && ids.length > 0 ? ids.indexOf(lastId) : -1;
				const validFollowup =
					!lastId ||
					ids.length === 0 ||
					(idx >= 0 &&
						ids.slice(idx + 1).every((id) => {
							const msg = lookup(id);
							return msg?.type === "message" && msg.message.role === "toolResult";
						}));
				if (
					!note.awaitingToolFollowup ||
					(ids.length > 0 && !ids.includes(note.ownerEntryId)) ||
					!validFollowup ||
					!note.inputs.every((item) => this.pending.has(item.deliveryId))
				) {
					this.activeOwnerNote = undefined;
				} else {
					note.awaitingToolFollowup = false;
					note.requestId = entry.requestId;
				}
			}
		}
		const requestBinding = parentInputRequestBindingOf(entry);
		if (requestBinding?.kind === "owner") {
			if (requestBinding.requestId !== this.activeAngleRequestId) {
				this.activeAngleRequest = false;
				this.activeAngleRequestId = undefined;
				this.inAngleToolFollowup = false;
			}
			if (
				requestBinding.inputs.some((item) => {
					const accepted = this.accepted.get(item.deliveryId);
					return accepted !== undefined && this.isForeignOrigin(accepted.metadata.origin.sessionId);
				})
			) {
				this.foreignRequests.add(requestBinding.requestId);
				return;
			}
			if (requestBinding.requestId !== this.currentRequestId || this.requestNotes.has(requestBinding.requestId))
				throw new Error("Parent note request binding requires inspection.");
			const owner = lookup(requestBinding.ownerEntryId);
			if (
				owner?.type !== "message" ||
				owner.message.role !== "user" ||
				owner.ownerInputId !== requestBinding.ownerInputId
			)
				throw new Error("Parent note request has no exact owner input.");
			let chars = 0;
			for (const item of requestBinding.inputs) {
				const input = this.pending.get(item.deliveryId);
				const saved = input && lookup(input.entryId);
				if (
					input?.metadata.mode !== "next-owner-turn" ||
					input.entryId !== item.entryId ||
					input.metadata.payloadDigest !== item.payloadDigest ||
					saved?.type !== "custom_message" ||
					typeof saved.content !== "string"
				)
					throw new Error("Parent note request does not name exact pending notes.");
				chars += saved.content.length;
				if (chars > MAX_PARENT_WAKE_CHARS) throw new Error("Parent note request exceeds its bounded payload.");
			}
			this.requestNotes.set(requestBinding.requestId, requestBinding.inputs);
			this.requestOwnerBindings.set(requestBinding.requestId, {
				entryId: entry.id,
				snapshotEntryId: this.currentRequestEntryId!,
			});
			this.activeOwnerNote = {
				ownerEntryId: requestBinding.ownerEntryId,
				inputs: requestBinding.inputs,
				bindingEntryId: entry.id,
				requestId: requestBinding.requestId,
				awaitingToolFollowup: false,
			};
		}
		if (requestBinding?.kind === "wake") {
			const isOpenAngleWake = this.openAngleWakeId !== undefined && requestBinding.wakeId === this.openAngleWakeId;
			this.activeAngleRequest = isOpenAngleWake;
			this.activeAngleRequestId = isOpenAngleWake ? requestBinding.requestId : undefined;
			this.inAngleToolFollowup = false;
			if (this.foreignWakes.has(requestBinding.wakeId)) {
				this.foreignRequests.add(requestBinding.requestId);
				return;
			}
			if (
				requestBinding.requestId !== this.currentRequestId ||
				!this.wakes.has(requestBinding.wakeId) ||
				this.settled.has(requestBinding.wakeId) ||
				this.requestWakes.has(requestBinding.requestId)
			)
				throw new Error("Parent wake request binding requires inspection.");
			this.requestWakes.set(requestBinding.requestId, requestBinding.wakeId);
			this.requestWakeBindings.set(requestBinding.requestId, {
				entryId: entry.id,
				snapshotEntryId: this.currentRequestEntryId!,
			});
			const current = this.wakes.get(requestBinding.wakeId)!;
			if (current.completed)
				this.expectedConsumptions.delete(this.consumptionKey(current.completed.terminalEntryId, "turn"));
			const { completed: _completed, ...pendingWake } = current;
			this.wakes.set(requestBinding.wakeId, pendingWake);
		}
		if (
			entry.type === "provider_request_terminal" &&
			entry.outcome === "completed" &&
			entry.assistantMessageEntryId
		) {
			const wakeId = this.requestWakes.get(entry.requestId);
			const current = wakeId && this.wakes.get(wakeId);
			const answer = lookup(entry.assistantMessageEntryId);
			if (
				current &&
				answer?.type === "message" &&
				answer.origin !== "local" &&
				answer.message.role === "assistant" &&
				(answer.message.stopReason === "stop" || answer.message.stopReason === "length")
			)
				this.wakes.set(current.wakeId, {
					...current,
					completed: { requestId: entry.requestId, assistantMessageEntryId: answer.id, terminalEntryId: entry.id },
				});
			const note = this.consumption(entry, lookup, "next-owner-turn");
			const wake = this.consumption(entry, lookup, "turn");
			if (wake) this.expectedConsumptions.set(this.consumptionKey(entry.id, "turn"), wake);
			if (note) {
				this.expectedConsumptions.set(this.consumptionKey(entry.id, "next-owner-turn"), note);
				for (const input of note.inputs) this.pending.delete(input.deliveryId);
				this.awaitingImmediateConsumption = { terminalId: entry.id, mode: "next-owner-turn" };
				this.activeOwnerNote = undefined;
			} else if (
				answer?.type === "message" &&
				answer.origin !== "local" &&
				answer.message.role === "assistant" &&
				answer.message.stopReason === "toolUse" &&
				this.activeOwnerNote &&
				!this.activeOwnerNote.awaitingToolFollowup &&
				this.activeOwnerNote.requestId === entry.requestId
			) {
				this.activeOwnerNote.awaitingToolFollowup = true;
				this.activeOwnerNote.lastToolUseAssistantEntryId = answer.id;
			} else {
				this.activeOwnerNote = undefined;
			}
		}
		if (entry.type === "provider_request_terminal") {
			if (entry.outcome !== "completed" || !entry.assistantMessageEntryId) this.activeOwnerNote = undefined;
			const wasAngleRequest = this.activeAngleRequest;
			this.activeAngleRequest = false;
			this.activeAngleRequestId = undefined;
			this.inAngleToolFollowup = wasAngleRequest;
			this.foreignRequests.delete(entry.requestId);
			this.requestNotes.delete(entry.requestId);
			this.requestOwnerBindings.delete(entry.requestId);
			this.requestWakeBindings.delete(entry.requestId);
		}
		const settlement = parentWakeSettlementOf(entry);
		if (settlement) {
			const foreignWake = this.foreignWakes.get(settlement.wakeId);
			if (foreignWake) {
				for (const item of foreignWake.inputs) this.foreignPending.delete(item.deliveryId);
				this.foreignWakes.delete(settlement.wakeId);
				this.clearOpenAngleWake(settlement.wakeId);
				return;
			}
			const data = settlement;
			const current = this.wakes.get(data.wakeId);
			if (
				!current?.completed ||
				this.settled.has(data.wakeId) ||
				data.requestId !== current.completed.requestId ||
				data.assistantMessageEntryId !== current.completed.assistantMessageEntryId
			)
				throw new Error("Parent wake settlement lacks matching provider evidence.");
			for (const item of current.inputs) this.pending.delete(item.deliveryId);
			this.awaitingImmediateConsumption = { terminalId: current.completed.terminalEntryId, mode: "turn" };
			this.settled.add(current.wakeId);
			this.currentWakeId = undefined;
			this.clearOpenAngleWake(data.wakeId);
			this.currentRequestId = undefined;
			this.requestWakes.clear();
		}
	}

	find(deliveryId: string): PersistedParentInput | undefined {
		return this.accepted.get(deliveryId);
	}
	/** A provider request on this branch carries the input and has not reached its terminal record. */
	bound(deliveryId: string): boolean {
		return [...this.requestNotes.values()].some((inputs) => inputs.some((item) => item.deliveryId === deliveryId));
	}
	hasActiveOwnerNoteBinding(ownerEntryId: string, inputs: readonly ParentWakeInput[]): boolean {
		return (
			this.activeOwnerNote !== undefined &&
			this.activeOwnerNote.ownerEntryId === ownerEntryId &&
			this.activeOwnerNote.inputs.length === inputs.length &&
			this.activeOwnerNote.inputs.every(
				(item, index) =>
					item.entryId === inputs[index]?.entryId &&
					item.deliveryId === inputs[index]?.deliveryId &&
					item.payloadDigest === inputs[index]?.payloadDigest,
			)
		);
	}
	skippedInputs(): ReadonlySet<string> {
		if (this.foreignPending.size === 0) return this.skipped;
		return new Set([...this.skipped, ...this.foreignPending]);
	}
	pendingInputs(mode?: ParentInputMode): readonly PersistedParentInput[] {
		return [...this.pending.values()].filter((input) => mode === undefined || input.metadata.mode === mode);
	}
	contextIds(): ReadonlySet<string> {
		const ids = new Set(this.pendingInputs().map((input) => input.entryId));
		const wake = this.openWake();
		if (wake) ids.add(wake.entryId);
		return ids;
	}
	openWake(): ParentInputWake | undefined {
		return this.currentWakeId ? this.wakes.get(this.currentWakeId) : undefined;
	}
	getAngleWakeEntryIds(): ReadonlySet<string> {
		return this.angleWakeEntryIds;
	}
}

function branchParentInputs(entries: readonly SessionEntry[], sessionId?: string): ParentInputIndex {
	const index = new ParentInputIndex(sessionId);
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	for (const entry of entries) index.apply(entry, (id) => byId.get(id));
	return index;
}

/** The saved deliveries an ordinary provider request cannot read, except through its active manifest. */
export function hiddenParentInputIds(
	pending: ReadonlySet<string>,
	skipped: ReadonlySet<string>,
	wake?: ParentInputWake,
): ReadonlySet<string> {
	const hidden = new Set([...pending, ...skipped]);
	for (const input of wake?.inputs ?? []) hidden.delete(input.deliveryId);
	return hidden;
}

/** Entry IDs produced inside any `[proactive-angle]` wake span (`parent_input_wake` -> `parent_input_wake_settled`). */
export function proactiveAngleWakeEntryIds(entries: readonly SessionEntry[], sessionId?: string): ReadonlySet<string> {
	return branchParentInputs(entries, sessionId).getAngleWakeEntryIds();
}

export function parentInputContextIds(entries: readonly SessionEntry[], sessionId?: string): ReadonlySet<string> {
	return branchParentInputs(entries, sessionId).contextIds();
}

/** A checkpoint outlives request-local wake authorization. Pending inputs stay pinned for their own delivery. */
export function parentCompactionInputs(
	index: ParentInputIndex | readonly SessionEntry[],
	sessionId?: string,
	activeWake?: ParentInputWake,
) {
	const ledger = index instanceof ParentInputIndex ? index : branchParentInputs(index, sessionId);
	const pending = new Set(ledger.pendingInputs().map((input) => input.metadata.deliveryId));
	const hiddenIds = hiddenParentInputIds(pending, ledger.skippedInputs(), activeWake);
	return {
		preservedIds: ledger.contextIds(),
		hasHiddenInputs: hiddenIds.size !== 0,
		hiddenDeliveryIds: hiddenIds,
		/** A body hidden from the summarizer still anchors checkpoint scopes and covered-through boundaries. */
		project(entry: SessionEntry): SessionEntry {
			const input = hiddenIds.size && entry.type === "custom_message" && parentInputOf(entry);
			if (!input || !hiddenIds.has(input.metadata.deliveryId)) return entry;
			return {
				type: "custom",
				customType: "withheld-parent-input",
				id: entry.id,
				parentId: entry.parentId,
				timestamp: entry.timestamp,
			};
		},
	};
}
