/** Bounded, session-local provider history retained only from accepted native requests. */

import type { Api, AssistantMessage, Context, Message, Model } from "@caupulican/pi-ai";
import {
	countHistoryWork,
	inheritHistoryWork,
	providerMessagePrefix,
	registerProviderMessagePrefix,
} from "@caupulican/pi-ai/history-work";
import type { AgentContextPlan, AgentProviderHistoryPlan, ProviderHistoryCandidate } from "../../kernel/loop-config.ts";
import { immutableHistoryMessage, messageSourceOf } from "../../kernel/message-revision.ts";
import { convertToLlm } from "../../kernel/messages.ts";
import type { PathAliasLegendEntry } from "../../kernel/path-alias-legend.ts";
import { providerMessageProjectionScope } from "../../kernel/provider-message-projection.ts";
import {
	estimateProviderRequestTokens,
	markImageFreeProviderMessages,
} from "../../kernel/provider-request-estimator.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { isActiveSkillRecord, isReplayableSkillRecord, replayableSkillRecord } from "../util/skill-header-record.ts";
import {
	classifyReplayableControl,
	mergeRetainedAliases,
	renderRetainedAliasAdditions,
	replayableBodyAliases,
} from "./continuous-chat-history-aliases.ts";
import { ContinuousChatMessageDependencies, MAX_RETAINED_MESSAGES } from "./continuous-chat-message-dependencies.ts";
import type { IcmTurnHandle } from "./continuous-chat-turn-coordinator.ts";

const MAX_HISTORY_INPUT_TOKENS = 192_000;
const MAX_RETAINED_HANDOFF_ATTEMPTS = 128;

export interface ProviderHistoryContinuation {
	readonly work?: { readonly text: string; isCurrent(): boolean };
	readonly settledWake?: { readonly wakeId: string; isCurrent(): boolean };
}
export interface ProviderHistoryRetentionSource {
	proveContinuation(
		previous: IcmTurnHandle,
		next: IcmTurnHandle,
		history: readonly AgentMessage[],
		handoff: AgentMessage | undefined,
	): ProviderHistoryContinuation | undefined;
	readLiveHandoffAttempts?(message: AgentMessage): readonly string[] | undefined;
	readLiveTerminalReceipt?(message: AgentMessage): readonly string[] | undefined;
	readLiveProactiveWakeId?(opening: AgentMessage, manifest: AgentMessage): string | undefined;
	allowsHistoryTokens?(model: Model<Api>, tokens: number): boolean;
}

export interface ProviderHistoryFrame {
	headMessages: number;
	head: readonly AgentMessage[];
	turnMessages: readonly AgentMessage[];
	legend?: readonly PathAliasLegendEntry[];
	activeParentWakeId?: string;
	bodyAliases(
		openings: readonly AgentMessage[],
		retainTerminalReceipt: (message: AgentMessage) => boolean,
	): readonly PathAliasLegendEntry[] | undefined;
	verifyAliases: AgentContextPlan["verifyPathAliases"];
}

export interface HandoffEvidence {
	readonly keys: readonly string[];
	isCurrent(): boolean;
}
const NOTE_EVIDENCE_SINK = Symbol("pi.providerHistory.noteEvidence");
type NoteEvidenceSink = (evidence: readonly HandoffEvidence[]) => void;
export function attachProviderHistoryNoteEvidence(
	plan: AgentProviderHistoryPlan,
	evidence: readonly HandoffEvidence[],
): void {
	const sink = (plan as { [NOTE_EVIDENCE_SINK]?: NoteEvidenceSink })[NOTE_EVIDENCE_SINK];
	sink?.(evidence);
}
interface HistoryOffer {
	messages: Message[];
	requestOnly: ProviderHistoryCandidate["requestOnly"];
	frameLength: number;
	skillHeaders: ReadonlyMap<string, string>;
	activeControls: ReadonlySet<string>;
	handoffs: readonly HandoffEvidence[];
	model: Model<Api>;
	tokens: number;
	freshTokens?: number;
	midTurn?: boolean;
}

interface HistoryLimit {
	readonly reason: "history_message_limit" | "history_token_limit" | "optional_history_budget";
	readonly measured: number;
	readonly freshTokens?: number;
	readonly midTurn?: boolean;
}
interface AcceptedRequest {
	handle: IcmTurnHandle;
	dependencies: ContinuousChatMessageDependencies;
	handoffs: readonly HandoffEvidence[];
	envelope: ProviderHistoryCandidate;
	scope: string;
	requestOnly: ProviderHistoryCandidate["requestOnly"];
	fixedHead: readonly Message[];
	skillHeaders: ReadonlyMap<string, string>;
	activeControls: ReadonlySet<string>;
	lastInput?: AgentMessage;
	aliases: readonly PathAliasLegendEntry[];
	verifyAliases: ProviderHistoryFrame["verifyAliases"];
	messages: readonly Message[];
	dispatched?: readonly Message[];
	terminal?: { wire: AssistantMessage; durable: AssistantMessage };
}

interface PreviousTurn {
	request: AcceptedRequest;
	terminal: NonNullable<AcceptedRequest["terminal"]>;
	history: readonly AgentMessage[];
}
interface RetentionPlan extends AgentProviderHistoryPlan {
	isCurrent(): boolean;
	readonly refusalReason?: string;
	[NOTE_EVIDENCE_SINK]?: NoteEvidenceSink;
}
function equalJson(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	try {
		return JSON.stringify(left) === JSON.stringify(right);
	} catch {
		return false;
	}
}

function comparableWireMessage(message: Message, ignoreBoundary: boolean): unknown {
	const { timestamp: _timestamp, ...body } = message;
	if (!ignoreBoundary || body.role !== "user" || typeof body.content === "string") return body;
	const content = body.content.map((block) => {
		if (block.type !== "text") return block;
		const { cacheBoundary: _cacheBoundary, ...text } = block;
		return text;
	});
	return { ...body, content };
}

function equalWireMessages(left: readonly Message[], right: readonly Message[], ignoreBoundary = false): boolean {
	return (
		left.length === right.length &&
		left.every((message, index) =>
			equalJson(
				comparableWireMessage(message, ignoreBoundary),
				comparableWireMessage(right[index]!, ignoreBoundary),
			),
		)
	);
}

type CustomMessage = Extract<AgentMessage, { role: "custom" }>;
function wasDelivered(record: CustomMessage, delivered: Message): boolean {
	const wire = convertToLlm([record])[0];
	return !!wire && delivered.timestamp === wire.timestamp && equalWireMessages([delivered], [wire], true);
}
function fixedFrameEvidence(candidate: ProviderHistoryCandidate, frame: ProviderHistoryFrame) {
	const fixedHead: Message[] = [];
	const fixedIndices: number[] = [];
	const stop = frame.headMessages - (frame.legend ? 1 : 0);
	for (let index = 0; index < stop; index++) {
		const record = frame.head[index];
		const wire = candidate.context.messages[index];
		if (!wire) return undefined;
		if (record && isReplayableSkillRecord(record)) {
			const digest = replayableSkillRecord(record);
			const admissible = isActiveSkillRecord(record) ? digest !== undefined : typeof digest === "string";
			if (!admissible || !wasDelivered(record, wire)) return undefined;
		} else {
			fixedHead.push(wire);
			fixedIndices.push(index);
		}
	}
	return { fixedHead, fixedIndices };
}

function skillHeaderRows(candidate: ProviderHistoryCandidate, frame: ProviderHistoryFrame) {
	const records = new Map<number, CustomMessage[]>();
	for (const rows of [frame.head, frame.turnMessages, candidate.transientTail]) {
		for (const record of rows) {
			if (!isReplayableSkillRecord(record)) continue;
			const atTime = records.get(record.timestamp);
			if (atTime) atTime.push(record);
			else records.set(record.timestamp, [record]);
		}
	}
	const rows = new Map<number, { kind: string; digest: string | null | undefined }>();
	if (records.size > 0) {
		for (const [index, wire] of candidate.context.messages.entries()) {
			const record = records.get(wire.timestamp)?.find((entry) => wasDelivered(entry, wire));
			if (record) rows.set(index, { kind: record.customType, digest: replayableSkillRecord(record) });
		}
	}
	return rows;
}

function applySkillHeader(headers: Map<string, string>, kind: string, digest: string | null | undefined): boolean {
	if (digest === null) return headers.delete(kind);
	if (digest === undefined) return true;
	if (headers.get(kind) === digest) return false;
	headers.set(kind, digest);
	return true;
}

function applyControlTransitions(active: Set<string>, messages: readonly AgentMessage[]): Set<string> {
	for (const message of messages) {
		if (message.role !== "custom") continue;
		const state = classifyReplayableControl(message);
		if (state === "active") active.add(message.customType);
		else if (state === "cleared") active.delete(message.customType);
	}
	return active;
}

function providerHistoryScope(candidate: ProviderHistoryCandidate): string | undefined {
	return providerMessageProjectionScope({
		model: candidate.model,
		account: candidate.accountKey,
		context: candidate.context,
		policy: candidate.compressionPolicy,
		blockImages: candidate.blockImages,
		conversation: candidate.conversation,
	});
}

function hasImages(messages: readonly Message[]): boolean {
	return messages.some(
		(message) => Array.isArray(message.content) && message.content.some((block) => block.type === "image"),
	);
}
function emptyFailedTerminal(message: AssistantMessage): boolean {
	return (message.stopReason === "error" || message.stopReason === "aborted") && message.content.length === 0;
}
function sameTerminal(provider: AssistantMessage, final: AssistantMessage, model: Model<Api>): boolean {
	return (
		provider.stopReason === final.stopReason &&
		(provider.stopReason === "stop" || emptyFailedTerminal(provider)) &&
		provider.provider === model.provider &&
		provider.api === model.api &&
		provider.model === model.id &&
		provider.provider === final.provider &&
		provider.api === final.api &&
		provider.model === final.model &&
		provider.responseId === final.responseId &&
		!provider.content.some((block) => block.type === "toolCall") &&
		equalJson(provider.content, final.content)
	);
}

function captureHandoff(
	read: () => readonly string[] | undefined,
	kind: "worker" | "terminal" | "wake",
): HandoffEvidence | undefined {
	try {
		const ids = read()?.slice();
		if (!ids?.length || ids.length >= MAX_RETAINED_HANDOFF_ATTEMPTS) return undefined;
		return {
			keys: ids.map((id) => `${kind}:${id}`),
			isCurrent: () => {
				const current = read();
				return current?.length === ids.length && ids.every((id, index) => id === current[index]);
			},
		};
	} catch {
		return undefined;
	}
}

function bindHandoffWork(
	opening: HandoffEvidence,
	work: NonNullable<ProviderHistoryContinuation["work"]>,
): HandoffEvidence {
	return { keys: opening.keys, isCurrent: () => opening.isCurrent() && work.isCurrent() };
}
function handoffsCurrent(handoffs: readonly HandoffEvidence[]): boolean {
	try {
		return handoffs.every((handoff) => handoff.isCurrent());
	} catch {
		return false;
	}
}
function admissibleHandoffs(handoffs: readonly HandoffEvidence[]): boolean {
	const seen = new Set<string>();
	for (const { keys } of handoffs) {
		for (const key of keys) {
			if (seen.size >= MAX_RETAINED_HANDOFF_ATTEMPTS || seen.has(key)) return false;
			seen.add(key);
		}
	}
	return handoffsCurrent(handoffs);
}
function indexedAliases(aliases: ReadonlyMap<string, string>): PathAliasLegendEntry[] {
	return [...aliases].map(([id, path]) => ({ id, path }));
}

export class ContinuousChatProviderHistory {
	private readonly source: ProviderHistoryRetentionSource;
	private accepted: AcceptedRequest | undefined;
	private active: { handle: IcmTurnHandle; previous: PreviousTurn | undefined } | undefined;

	constructor(source: ProviderHistoryRetentionSource) {
		this.source = source;
	}

	plan(
		handle: IcmTurnHandle,
		messages: readonly AgentMessage[],
		start: number,
		sourceMessage: ((message: AgentMessage) => AgentMessage) | undefined,
		frame: ProviderHistoryFrame,
		dependencies: ContinuousChatMessageDependencies,
		canUseHistory: () => boolean,
		noteFrame: (frame: readonly AgentMessage[], lineageStartedAt?: number, loss?: HistoryLimit | "unproven") => void,
	): RetentionPlan {
		let active = this.active;
		const previous =
			active?.handle === handle ? active.previous : this.previousTurn(handle, messages, start, sourceMessage);
		let selected: HistoryOffer | undefined;
		let declined: { candidate: ProviderHistoryCandidate; limit: HistoryLimit } | undefined;
		let refusalReason: string | undefined;
		let offeredAliases: readonly PathAliasLegendEntry[] | undefined;
		let committed: AcceptedRequest | undefined;
		let continuation: ProviderHistoryContinuation | undefined;
		let handoff: HandoffEvidence | undefined;
		let receipts: HandoffEvidence[] = [];
		let noteEvidence: readonly HandoffEvidence[] = [];
		const opening = messages[start];
		const durableOpening = opening && sourceMessage ? sourceMessage(opening) : opening;
		const handoffEvidence = (retain?: PreviousTurn): readonly HandoffEvidence[] => {
			const prior = retain?.request.handoffs ?? [];
			const worker = handoff && retain && continuation?.work ? bindHandoffWork(handoff, continuation.work) : handoff;
			const settled = retain && continuation?.settledWake;
			if (!worker && !settled && receipts.length === 0 && noteEvidence.length === 0) return prior;
			const evidence = [...prior, ...receipts, ...noteEvidence];
			if (worker) evidence.push(worker);
			if (settled) evidence.push({ keys: [`settled:${settled.wakeId}`], isCurrent: settled.isCurrent });
			return evidence;
		};
		const aliasesCurrent = (aliases: readonly PathAliasLegendEntry[]): boolean => {
			try {
				return aliases.length === 0 || frame.verifyAliases?.(aliases) === true;
			} catch {
				return false;
			}
		};
		const prove = (): ProviderHistoryContinuation | undefined => {
			if (
				!previous?.request.dependencies.isCurrent() ||
				previous.request.handle.latestCompaction !== undefined ||
				!dependencies.complete ||
				!canUseHistory() ||
				handle.latestCompaction !== undefined
			)
				return undefined;
			try {
				const aliases = previous.request.aliases;
				if (
					!aliasesCurrent(aliases) ||
					(aliases.length > 0 && previous.request.verifyAliases?.(aliases) !== true) ||
					(offeredAliases !== undefined && !aliasesCurrent(offeredAliases)) ||
					(selected !== undefined &&
						this.tokenLimit(selected.model, selected.tokens, selected.freshTokens, selected.midTurn) !==
							undefined)
				)
					return undefined;
				return this.source.proveContinuation(
					previous.request.handle,
					handle,
					previous.history,
					handoff ? durableOpening : undefined,
				);
			} catch {
				return undefined;
			}
		};
		const authorized = (): boolean => {
			const current = prove();
			return (
				current !== undefined &&
				current.work?.text === continuation?.work?.text &&
				current.settledWake?.wakeId === continuation?.settledWake?.wakeId
			);
		};

		return {
			trackDependencies: (messages) => dependencies.add(messages),
			[NOTE_EVIDENCE_SINK]: (evidence: readonly HandoffEvidence[]) => {
				noteEvidence = evidence;
			},
			get refusalReason() {
				return refusalReason;
			},
			offer: (candidate) => {
				selected = undefined;
				declined = undefined;
				refusalReason = undefined;
				offeredAliases = undefined;
				continuation = undefined;
				handoff = undefined;
				receipts = [];
				if (!dependencies.complete || !dependencies.isCurrent() || !canUseHistory() || !candidate.nativeHistory)
					return undefined;
				const scope = providerHistoryScope(candidate);
				const fixed = fixedFrameEvidence(candidate, frame);
				if (scope === undefined || !fixed) return undefined;
				const first = candidate.requestOnly.start + candidate.requestOnly.count;
				const wire = candidate.context.messages;
				const openings: AgentMessage[] = [];
				const wakeId = frame.activeParentWakeId;
				if (wakeId) {
					const next = messages[start + 1];
					const manifest = next && sourceMessage ? sourceMessage(next) : next;
					if (durableOpening?.role !== "custom" || manifest?.role !== "custom") return undefined;
					const wake = captureHandoff(
						() =>
							this.source.readLiveProactiveWakeId?.(durableOpening, manifest) === wakeId ? [wakeId] : undefined,
						"wake",
					);
					if (!wake || !wire[first] || !wasDelivered(durableOpening, wire[first])) return undefined;
					// Replayed skill headers sit after the first row, never before the opening or in its place.
					const headers = skillHeaderRows(candidate, frame);
					let index = first + 1;
					while (headers.has(index)) index++;
					const marker = wire[index];
					if (!marker || !wasDelivered(manifest, marker)) return undefined;
					receipts.push(wake);
					openings.push(durableOpening, manifest);
				} else if (durableOpening) {
					handoff = captureHandoff(() => this.source.readLiveHandoffAttempts?.(durableOpening), "worker");
				}
				if (durableOpening && handoff) {
					const row = wire[first];
					if (
						!row ||
						row.timestamp !== durableOpening.timestamp ||
						!equalWireMessages([row], convertToLlm([durableOpening]))
					)
						return undefined;
					openings.push(durableOpening);
				}
				const bodyAliases = frame.bodyAliases(openings, (message) => {
					const durable = sourceMessage?.(message) ?? message;
					if (durable.role !== "custom" || message.role !== "custom" || message.content !== durable.content)
						return false;
					const evidence = captureHandoff(() => this.source.readLiveTerminalReceipt?.(durable), "terminal");
					if (
						!evidence ||
						!candidate.context.messages.some(
							(wire) => wire.timestamp === durable.timestamp && wasDelivered(durable, wire),
						)
					)
						return false;
					receipts.push(evidence);
					return true;
				});
				if (!bodyAliases) {
					refusalReason = "unreplayable_body";
					return undefined;
				}
				const tail = replayableBodyAliases(candidate.transientTail, true);
				if (!tail) {
					refusalReason = "unreplayable_transient_tail";
					return undefined;
				}
				const aliases = [...(frame.legend ?? []), ...bodyAliases, ...tail];
				const local = mergeRetainedAliases([], aliases);
				if (!local || !aliasesCurrent(aliases)) return undefined;
				offeredAliases = indexedAliases(local);
				continuation = prove();
				if (!previous) {
					refusalReason = "no_previous_accepted";
					return undefined;
				}
				if (!continuation) {
					refusalReason = "continuation_unproven";
					return undefined;
				}
				const handoffs = handoffEvidence(previous);
				if (!admissibleHandoffs(handoffs)) return undefined;
				const priorMappings = mergeRetainedAliases([], previous.request.aliases)!;
				const merged = mergeRetainedAliases(previous.request.aliases, offeredAliases);
				if (!merged) return undefined;
				const additions = (frame.legend ?? []).filter(({ id }) => !priorMappings.has(id));
				const extension = this.extend(
					previous,
					candidate,
					scope,
					frame,
					fixed,
					additions,
					handle.boundary.totalMessages,
					continuation,
					handoffs,
					(reason) => {
						refusalReason = reason;
					},
				);
				if (extension && "reason" in extension) {
					declined = { candidate, limit: extension };
					refusalReason = `${extension.reason}=${extension.measured}`;
					return undefined;
				}
				selected = extension;
				if (selected) {
					dependencies.add(selected.messages.slice(previous.request.messages.length, selected.frameLength));
					if (!dependencies.complete) {
						selected = undefined;
						return undefined;
					}
					offeredAliases = indexedAliases(merged);
				}
				return selected;
			},
			isCurrent: () =>
				active === this.active &&
				dependencies.isCurrent() &&
				(declined?.limit.reason !== "optional_history_budget" ||
					this.tokenLimit(
						declined.candidate.model,
						declined.limit.measured,
						declined.limit.freshTokens,
						declined.limit.midTurn,
					) !== undefined) &&
				handoffsCurrent(selected?.handoffs ?? handoffEvidence()) &&
				(selected ? authorized() : offeredAliases === undefined || aliasesCurrent(offeredAliases)),
			accept: (candidate, messages, lastSource) => {
				if (active !== this.active) return;
				const retained = selected?.messages === messages ? selected : undefined;
				// An offer alone cannot authorize a cache break. Recheck the retained evidence at commit.
				const lost = !retained && active?.handle === handle && previous;
				const limit =
					lost &&
					declined?.candidate === candidate &&
					messages === candidate.context.messages &&
					this.accepted?.dependencies.isCurrent() &&
					authorized() &&
					handoffsCurrent(handoffEvidence(previous))
						? declined.limit
						: undefined;
				declined = undefined;
				active = { handle, previous: retained ? previous : undefined };
				this.active = active;
				committed = undefined;
				this.accepted = undefined;
				if (retained && previous) {
					noteFrame(messages.slice(0, retained.frameLength), previous.request.handle.lineageStartedAt);
				} else noteFrame([], undefined, lost ? (limit ?? "unproven") : undefined);
				if (
					!canUseHistory() ||
					!dependencies.complete ||
					!dependencies.isCurrent() ||
					handle.latestCompaction ||
					!candidate.nativeHistory ||
					!offeredAliases ||
					!aliasesCurrent(offeredAliases) ||
					(!retained && typeof this.measureHistory(candidate, candidate.context) !== "number")
				)
					return;
				const scope = providerHistoryScope(candidate);
				const fixed = fixedFrameEvidence(candidate, frame);
				if (scope === undefined || !fixed) return;
				const { start, count } = candidate.requestOnly;
				const frameMessages: Message[] = [];
				for (let index = 0; index < start + count; index++) {
					const stable = immutableHistoryMessage(candidate.context.messages[index]!);
					if (!stable) return;
					frameMessages.push(stable as Message);
				}
				const envelope = {
					...candidate,
					model: { ...candidate.model },
					transientTail: [],
					hasRequestOnlySuffix:
						candidate.hasRequestOnlySuffix || (retained && previous?.request.envelope.hasRequestOnlySuffix),
					context: { ...candidate.context, messages: frameMessages },
				};
				const retainedDependencies = new ContinuousChatMessageDependencies();
				const certified = candidate.certifiedWire && Object.isFrozen(messages) && !!providerMessagePrefix(messages);
				const prefix = retained && previous?.request.dispatched && certified ? previous.request : undefined;
				if (prefix) retainedDependencies.includeSealed(prefix.dependencies);
				else if (retained && previous) retainedDependencies.include(previous.request.dependencies);
				retainedDependencies.include(dependencies);
				retainedDependencies.add(prefix ? messages.slice(prefix.messages.length) : messages);
				if (!retainedDependencies.complete || !retainedDependencies.isCurrent()) return;
				const handoffs = retained?.handoffs ?? handoffEvidence();
				if (!admissibleHandoffs(handoffs)) return;
				const stableMessages = certified ? messages : this.copyMessages(messages);
				if (!stableMessages) return;
				const skillHeaders = new Map<string, string>();
				const activeControls = new Set<string>();
				if (!retained) {
					for (const { kind, digest } of skillHeaderRows(candidate, frame).values()) {
						applySkillHeader(skillHeaders, kind, digest);
					}
					applyControlTransitions(activeControls, frame.turnMessages);
					applyControlTransitions(activeControls, candidate.transientTail);
				}
				committed = {
					handle,
					dependencies: retainedDependencies,
					handoffs,
					envelope,
					scope,
					requestOnly: retained?.requestOnly ?? candidate.requestOnly,
					fixedHead: fixed.fixedIndices.map((index) => frameMessages[index]!),
					skillHeaders: retained?.skillHeaders ?? skillHeaders,
					activeControls: retained?.activeControls ?? activeControls,
					lastInput: lastSource,
					aliases: offeredAliases,
					verifyAliases: frame.verifyAliases,
					messages: stableMessages,
					dispatched: certified ? messages : undefined,
				};
				this.accepted = committed;
			},
			observeAssistant: (provider, final) => {
				if (
					!committed ||
					this.accepted !== committed ||
					committed.terminal !== undefined ||
					!committed.dependencies.isCurrent() ||
					!handoffsCurrent(committed.handoffs) ||
					!sameTerminal(provider, final, committed.envelope.model)
				)
					return;
				committed.dependencies.add([provider, final]);
				const stableProvider = immutableHistoryMessage(provider);
				if (committed.dependencies.complete && stableProvider?.role === "assistant") {
					committed.terminal = { wire: stableProvider, durable: final };
					committed.dependencies.seal();
				}
			},
		};
	}

	private previousTurn(
		handle: IcmTurnHandle,
		messages: readonly AgentMessage[],
		start: number,
		sourceMessage: ((message: AgentMessage) => AgentMessage) | undefined,
	): PreviousTurn | undefined {
		const request = this.accepted;
		const terminal = request?.terminal;
		const first = request?.handle.startMessage;
		if (!request || !terminal || !first) return undefined;
		if (emptyFailedTerminal(terminal.wire) && request.envelope.hasRequestOnlySuffix) return undefined;
		if (request.handle.latestCompaction || request.handle.turnId + 1 !== handle.turnId) return undefined;
		const terminalRow = messages[start - 1];
		if (!terminalRow) return undefined;
		const terminalSource = messageSourceOf(terminalRow);
		const matchesLast =
			emptyFailedTerminal(terminal.wire) &&
			!!request.lastInput &&
			terminalSource === messageSourceOf(request.lastInput);
		if (terminalSource !== messageSourceOf(terminal.durable) && !matchesLast) return undefined;
		const firstSource = messageSourceOf(first);
		for (let index = start - 1, count = 1; index >= 0 && count <= MAX_RETAINED_MESSAGES; index--, count++) {
			if (messageSourceOf(messages[index]!) !== firstSource) continue;
			const history = messages.slice(index, start);
			return { request, terminal, history: sourceMessage ? history.map(sourceMessage) : history };
		}
		return undefined;
	}

	private extend(
		previous: PreviousTurn,
		candidate: ProviderHistoryCandidate,
		scope: string,
		frame: ProviderHistoryFrame,
		fixed: NonNullable<ReturnType<typeof fixedFrameEvidence>>,
		additions: readonly PathAliasLegendEntry[],
		endId: number,
		continuation: ProviderHistoryContinuation,
		handoffs: HistoryOffer["handoffs"],
		onRefusal?: (reason: string) => void,
	): HistoryOffer | HistoryLimit | undefined {
		const fresh = candidate.context;
		const old = previous.request.envelope;
		const start = candidate.requestOnly.start;
		const end = start + candidate.requestOnly.count;
		const oldStart = old.requestOnly.start;
		const state = fresh.messages[frame.headMessages + 1];
		if (previous.request.scope !== scope) {
			onRefusal?.("scope_changed");
			return undefined;
		}
		if (start !== frame.headMessages + 2 || state?.role !== "user") return undefined;
		if (!equalWireMessages(previous.request.fixedHead, fixed.fixedHead, true)) {
			onRefusal?.("fixed_head_changed");
			return undefined;
		}
		if (
			!equalWireMessages(
				old.context.messages.slice(oldStart, oldStart + old.requestOnly.count),
				fresh.messages.slice(start, end),
			)
		) {
			onRefusal?.("request_only_changed");
			return undefined;
		}
		const firstId = previous.request.handle.boundary.totalMessages;
		const content =
			typeof state.content === "string" ? [{ type: "text" as const, text: state.content }] : state.content;
		const turnState =
			firstId < endId
				? {
						...state,
						content: [
							...content,
							{ type: "text" as const, text: `Previous turn: chat IDs ${firstId} through ${endId - 1}.` },
							...(continuation.work ? [{ type: "text" as const, text: continuation.work.text }] : []),
						],
					}
				: state;
		const tail: Message[] = emptyFailedTerminal(previous.terminal.wire)
			? [turnState]
			: [previous.terminal.wire, turnState];
		if (additions.length > 0) {
			tail.push({
				role: "user",
				content: [{ type: "text", text: renderRetainedAliasAdditions(additions) }],
				timestamp: state.timestamp,
			});
		}
		const headers = new Map(previous.request.skillHeaders);
		const skillRows = skillHeaderRows(candidate, frame);
		// Older requests can still carry a skill record in the head. Move only its delta after the accepted bytes.
		for (const [index, record] of skillRows) {
			if (index >= frame.headMessages) break;
			if (applySkillHeader(headers, record.kind, record.digest)) tail.push(fresh.messages[index]!);
		}
		const frameLength = previous.request.messages.length + tail.length;
		for (let index = end; index < fresh.messages.length; index++) {
			const record = skillRows.get(index);
			if (!record || applySkillHeader(headers, record.kind, record.digest)) tail.push(fresh.messages[index]!);
		}
		// An active header cannot disappear without a delivered clear (including a source or eligibility change).
		const current = new Set(
			[...skillRows.values()].flatMap(({ kind, digest }) => (digest === undefined ? [] : [kind])),
		);
		for (const kind of headers.keys()) {
			if (!current.has(kind)) {
				onRefusal?.("missing_skill_clear");
				return undefined;
			}
		}
		const midTurn = this.active?.previous === previous;
		const seenControls = new Set<string>();
		for (const message of [...frame.turnMessages, ...candidate.transientTail]) {
			if (message.role !== "custom") continue;
			if (classifyReplayableControl(message) !== undefined) seenControls.add(message.customType);
		}
		if (!midTurn && previous.request.activeControls.size > 0) {
			for (const kind of previous.request.activeControls) {
				if (!seenControls.has(kind)) {
					onRefusal?.("missing_control_clear");
					return undefined;
				}
			}
		}
		const activeControls = new Set(previous.request.activeControls);
		applyControlTransitions(activeControls, frame.turnMessages);
		applyControlTransitions(activeControls, candidate.transientTail);
		const predecessor = candidate.certifiedWire ? previous.request.dispatched : undefined;
		const stableTail = predecessor ? this.copyMessages(tail) : undefined;
		const certified = !!predecessor && !!stableTail && !hasImages(stableTail);
		const messages: Message[] = [...previous.request.messages, ...(stableTail ?? tail)];
		inheritHistoryWork(fresh.messages, messages);
		countHistoryWork(messages, "copiedRows", previous.request.messages.length);
		if (certified && predecessor) {
			Object.freeze(messages);
			registerProviderMessagePrefix(messages, predecessor, predecessor.length);
			markImageFreeProviderMessages(messages);
		}
		const context = { ...fresh, messages };
		const freshTokens = estimateProviderRequestTokens(candidate.context, candidate.model);
		if (!Number.isFinite(freshTokens)) return undefined;
		const tokens = this.measureHistory(candidate, context, certified, { freshTokens, midTurn });
		if (typeof tokens !== "number") {
			// A budget exit cannot explain a concurrent rewrite inside the running turn.
			if (tokens && midTurn) {
				const sent = this.accepted?.messages.slice(previous.request.messages.length);
				if (!sent || !equalWireMessages(sent, tail.slice(0, sent.length))) return undefined;
			}
			return tokens;
		}
		return {
			messages: context.messages,
			requestOnly: previous.request.requestOnly,
			frameLength,
			skillHeaders: headers,
			activeControls,
			handoffs,
			model: candidate.model,
			tokens,
			freshTokens,
			midTurn,
		};
	}

	private copyMessages(messages: readonly Message[]): Message[] | undefined {
		const rows: Message[] = [];
		for (const message of messages) {
			const stable = immutableHistoryMessage(message);
			if (!stable) return undefined;
			rows.push(stable as Message);
		}
		return rows;
	}

	private measureHistory(
		candidate: ProviderHistoryCandidate,
		context: Context,
		imageFree = false,
		options?: { readonly freshTokens?: number; readonly midTurn?: boolean },
	): number | HistoryLimit | undefined {
		if (!candidate.nativeHistory || candidate.accountKey === undefined) return undefined;
		if (context.messages.length >= MAX_RETAINED_MESSAGES)
			return { reason: "history_message_limit", measured: context.messages.length };
		if (!imageFree && hasImages(context.messages)) return undefined;
		const tokens = estimateProviderRequestTokens(context, candidate.model);
		if (!Number.isFinite(tokens)) return undefined;
		return this.tokenLimit(candidate.model, tokens, options?.freshTokens, options?.midTurn) ?? tokens;
	}

	private allowsOptionalHistory(model: Model<Api>, tokens: number): boolean {
		return this.source.allowsHistoryTokens?.(model, tokens) ?? tokens <= model.contextWindow / 3;
	}

	private tokenLimit(
		model: Model<Api>,
		tokens: number,
		freshTokens?: number,
		midTurn = false,
	): HistoryLimit | undefined {
		const optionalTokens = freshTokens === undefined ? tokens : Math.max(0, tokens - freshTokens);
		if (!midTurn && optionalTokens > MAX_HISTORY_INPUT_TOKENS) {
			return { reason: "history_token_limit", measured: optionalTokens, freshTokens, midTurn };
		}
		if (this.allowsOptionalHistory(model, tokens)) return undefined;
		return { reason: "optional_history_budget", measured: tokens, freshTokens, midTurn };
	}
}
