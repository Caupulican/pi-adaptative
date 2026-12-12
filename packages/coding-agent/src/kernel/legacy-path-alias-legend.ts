/**
 * Sanitizes retained legacy (pre-`excludesLocalShell`) `path_alias_legend` records across every
 * model-facing transcript reader so alias entries backed solely by excluded local-only `!!` shell
 * rows (`excludeFromContext: true`) or bare assistant alias echoes never leak onto the wire.
 *
 * Clean `v0.105.20+` histories carry `excludesLocalShell: true` on every emitted legend and pay an
 * incremental `PrefixFold` append check (`oldRowsRead === 0`, returning the input array untouched).
 */

import { countHistoryWork, inheritHistoryWork, sameUnversionedSequence } from "@caupulican/pi-ai/history-work";
import {
	appendProjectedRows,
	createVersionedMessageHistory,
	type MessageHistoryVersion,
	messageContentEpoch,
	messageHistoryVersion,
	projectHistoryMessage,
	unchangedMessagePrefix,
} from "./message-revision.ts";
import {
	type PathAliasLegendEntry as LegacyLegendEntry,
	PATH_ALIAS_LEGEND_PAUSED_LINE,
	PATH_ALIAS_LEGEND_RESUMED_LINE,
	type PathAliasLegendRecord,
	renderPathAliasLegend,
	renderPathAliasLegendFrame,
} from "./path-alias-legend.ts";
import { PrefixFold } from "./prefix-fold.ts";
import { readTransientRecordPayload } from "./transient-records.ts";
import type { AgentMessage } from "./types.ts";
import { DRIVE_LETTER_DISPLAY_RE, isAbsoluteAliasPath } from "./utils/paths.ts";
import { isPlainRecord } from "./utils/value-guards.ts";

const PATH_ALIAS_LEGEND_CUSTOM_TYPE = "path_alias_legend";
const START_WORD_CHAR_RE = /[A-Za-z0-9_./-]/;
const ABS_START_WORD_CHAR_RE = /[A-Za-z0-9_.-]/;
const END_WORD_CHAR_RE = /[A-Za-z0-9_./-]/;

interface ParsedLegacyLegend {
	readonly entries: readonly LegacyLegendEntry[];
	readonly paused: boolean | undefined;
	readonly resumed: boolean | undefined;
	readonly isFrame: boolean;
}

interface LegacyScanState {
	readonly legacyIndices: number[];
	readonly visibleTexts: string[];
}

interface LastSanitizedSnapshot {
	readonly cwd: string | undefined;
	readonly inputVersion: MessageHistoryVersion | undefined;
	readonly inputLength: number;
	readonly inputSnapshot: readonly AgentMessage[] | undefined;
	readonly projectedVersion: MessageHistoryVersion | undefined;
	readonly legacyCount: number;
	readonly visibleTextStart: number;
	readonly unresolvedPaths: ReadonlySet<string>;
	readonly changed: ReadonlyMap<number, AgentMessage>;
	readonly output: AgentMessage[];
}

/** True when a retained legend was emptied on sanitization and must be omitted from wire conversion. */
export function isSuppressedPathAliasLegend(message: AgentMessage): boolean {
	return (
		message.role === "custom" &&
		message.customType === PATH_ALIAS_LEGEND_CUSTOM_TYPE &&
		message.content === "" &&
		isPlainRecord(message.details) &&
		message.details.suppressed === true
	);
}

const EMPTY_RETAINED_ENTRIES: readonly { id: string; path: string }[] = [];

interface InactiveLegendEntriesState {
	readonly byId: Map<string, string>;
	entries: readonly { id: string; path: string }[];
	dirty: boolean;
}

function collectLegendEntriesInto(byId: Map<string, string>, message: AgentMessage): boolean {
	if (message.role !== "custom" || message.customType !== PATH_ALIAS_LEGEND_CUSTOM_TYPE) return false;
	if (isSuppressedPathAliasLegend(message)) return false;
	let changed = false;
	for (const entry of parseLegacyLegend(message).entries) {
		if (byId.get(entry.id) !== entry.path) {
			byId.set(entry.id, entry.path);
			changed = true;
		}
	}
	return changed;
}

/** Collect retained alias entries from non-suppressed `path_alias_legend` records after sanitization. */
export function collectRetainedPathAliasEntries(
	messages: readonly AgentMessage[],
): Array<{ id: string; path: string }> {
	const byId = new Map<string, string>();
	for (const message of messages) collectLegendEntriesInto(byId, message);
	return [...byId.entries()].map(([id, path]) => ({ id, path }));
}

function isLegacyPathAliasLegend(message: AgentMessage): message is Extract<AgentMessage, { role: "custom" }> {
	if (message.role !== "custom" || message.customType !== PATH_ALIAS_LEGEND_CUSTOM_TYPE) return false;
	if (isSuppressedPathAliasLegend(message)) return false;
	const record = readTransientRecordPayload(message.details);
	if (
		record?.k === PATH_ALIAS_LEGEND_CUSTOM_TYPE &&
		(record as { excludesLocalShell?: unknown }).excludesLocalShell === true
	) {
		return false;
	}
	return true;
}

function parseLegacyLegend(message: Extract<AgentMessage, { role: "custom" }>): ParsedLegacyLegend {
	const record = readTransientRecordPayload(message.details) as
		| {
				v?: unknown;
				k?: unknown;
				paused?: unknown;
				resumed?: unknown;
				entries?: unknown;
		  }
		| undefined;
	if (record && record.v === 1 && record.k === PATH_ALIAS_LEGEND_CUSTOM_TYPE && Array.isArray(record.entries)) {
		const entries: LegacyLegendEntry[] = [];
		let valid = true;
		for (const item of record.entries) {
			if (
				typeof item === "object" &&
				item !== null &&
				typeof (item as { id?: unknown }).id === "string" &&
				typeof (item as { path?: unknown }).path === "string"
			) {
				entries.push({ id: (item as { id: string }).id, path: (item as { path: string }).path });
			} else {
				valid = false;
				break;
			}
		}
		if (valid) {
			const paused = typeof record.paused === "boolean" ? record.paused : undefined;
			const resumed = typeof record.resumed === "boolean" ? record.resumed : undefined;
			return {
				entries,
				paused,
				resumed,
				isFrame:
					paused === undefined &&
					resumed === undefined &&
					typeof message.content === "string" &&
					message.content.startsWith("PATH ALIASES (cumulative:"),
			};
		}
	}
	if (typeof message.content !== "string") {
		return { entries: [], paused: undefined, resumed: undefined, isFrame: false };
	}
	const entries: LegacyLegendEntry[] = [];
	let paused: boolean | undefined;
	let resumed: boolean | undefined;
	// comms-legacy-decoder: pre-typed path_alias_legend messages persisted before details.record carry <id>=<path> lines.
	for (const line of message.content.split("\n")) {
		if (line === PATH_ALIAS_LEGEND_PAUSED_LINE) {
			paused = true;
			continue;
		}
		if (line === PATH_ALIAS_LEGEND_RESUMED_LINE) {
			resumed = true;
			continue;
		}
		const separator = line.indexOf("=");
		if (separator > 0) entries.push({ id: line.slice(0, separator), path: line.slice(separator + 1) });
	}
	return {
		entries,
		paused,
		resumed,
		isFrame: paused === undefined && resumed === undefined && message.content.startsWith("PATH ALIASES (cumulative:"),
	};
}

function collectTextParts(content: unknown, out: string[]): void {
	if (typeof content === "string") {
		out.push(content.replace(/\\/g, "/"));
		return;
	}
	if (!Array.isArray(content)) return;
	for (const part of content) {
		if (
			part &&
			typeof part === "object" &&
			"type" in part &&
			part.type === "text" &&
			"text" in part &&
			typeof (part as { text?: unknown }).text === "string"
		) {
			out.push((part as { text: string }).text.replace(/\\/g, "/"));
		}
	}
}

function extractVisibleLiteralTexts(message: AgentMessage, out: string[]): void {
	if (message.role === "bashExecution") {
		if (message.excludeFromContext) return;
		out.push(message.command.replace(/\\/g, "/"), message.output.replace(/\\/g, "/"));
		return;
	}
	if (message.role === "custom") {
		if (message.customType === PATH_ALIAS_LEGEND_CUSTOM_TYPE) return;
		collectTextParts(message.content, out);
		return;
	}
	if (message.role === "compactionSummary" || message.role === "branchSummary") {
		out.push(message.summary.replace(/\\/g, "/"));
		return;
	}
	if (message.role === "assistant") {
		for (const part of message.content) {
			if (part.type === "text") out.push(part.text.replace(/\\/g, "/"));
			else if (part.type === "thinking") out.push(part.thinking.replace(/\\/g, "/"));
			else if (part.type === "toolCall") out.push(JSON.stringify(part.arguments ?? {}).replace(/\\/g, "/"));
		}
		return;
	}
	if ("content" in message) collectTextParts(message.content, out);
}

function normalizePosixPath(path: string): string {
	const normalized = path.replace(/\\/g, "/");
	const isAbsolute = normalized.startsWith("/");
	const segments: string[] = [];
	for (const part of normalized.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") {
			if (segments.length > 0 && segments.at(-1) !== "..") segments.pop();
			else if (!isAbsolute) segments.push("..");
		} else {
			segments.push(part);
		}
	}
	const joined = segments.join("/");
	return isAbsolute ? `/${joined}` : joined;
}

function normalizeWithDrive(path: string): string {
	const slash = path.replace(/\\/g, "/");
	if (DRIVE_LETTER_DISPLAY_RE.test(slash)) return `${slash.slice(0, 2)}${normalizePosixPath(slash.slice(2))}`;
	return normalizePosixPath(slash);
}

function candidateLiteralPaths(entryPath: string, cwd?: string): string[] {
	const raw = entryPath.replace(/\\/g, "/");
	const isAbsolute = isAbsoluteAliasPath(raw);
	const norm = normalizeWithDrive(raw);
	const candidates = new Set<string>();
	if (norm) candidates.add(norm);
	if (!isAbsolute && norm && !norm.startsWith("../") && norm !== "..") {
		candidates.add(`./${norm}`);
	}
	if (cwd) {
		const normCwd = normalizeWithDrive(cwd).replace(/\/+$/, "");
		if (!isAbsolute && normCwd && norm) {
			candidates.add(normalizeWithDrive(`${normCwd}/${norm}`));
		} else if (isAbsolute && normCwd && norm.startsWith(`${normCwd}/`)) {
			const rel = norm.slice(normCwd.length + 1);
			if (rel) {
				candidates.add(rel);
				candidates.add(`./${rel}`);
			}
		}
	}
	return [...candidates];
}

function containsBoundaryPath(text: string, candidate: string): boolean {
	const startWordRe = candidate.startsWith("/") ? ABS_START_WORD_CHAR_RE : START_WORD_CHAR_RE;
	let from = 0;
	while (from <= text.length - candidate.length) {
		const index = text.indexOf(candidate, from);
		if (index < 0) return false;
		const beforeOk = index === 0 || !startWordRe.test(text[index - 1]!);
		const end = index + candidate.length;
		const afterOk = end === text.length || !END_WORD_CHAR_RE.test(text[end]!);
		if (beforeOk && afterOk) return true;
		from = index + 1;
	}
	return false;
}

/** Charge one check per text visited, including the first matching text. */
function scanLiteralPaths(
	texts: readonly string[],
	candidates: readonly string[],
	workOwner?: object,
	start = 0,
	normalizeSlashes = false,
): boolean {
	if (candidates.length === 0) return false;
	let matched = false;
	let index = start;
	while (!matched && index < texts.length) {
		const raw = texts[index++]!;
		const text = normalizeSlashes ? raw.replace(/\\/g, "/") : raw;
		for (const candidate of candidates) {
			if (containsBoundaryPath(text, candidate)) {
				matched = true;
				break;
			}
		}
	}
	if (workOwner && index > start) countHistoryWork(workOwner, "auditArtifactRefsChecked", index - start);
	return matched;
}

/** True when any boundary-delimited literal path spelling for `entryPath` appears in `visibleTexts`. */
export function hasLiteralPathEvidence(
	visibleTexts: readonly string[],
	entryPath: string,
	cwd?: string,
	options?: { readonly countChecksOn?: object },
): boolean {
	return scanLiteralPaths(visibleTexts, candidateLiteralPaths(entryPath, cwd), options?.countChecksOn);
}

/**
 * Stateful O(1)-append sanitizer for retained legacy `path_alias_legend` entries across
 * `PathAliasRuntime`, constrained-tier `ContextPipeline`, and repeated transcript conversions.
 *
 * @deprecated Replaced by excludesLocalShell-stamped PathAliasLegendRecord entries; remove once pre-v0.105.20 transcripts expire.
 */
export class LegacyPathAliasLegendSanitizer {
	private readonly fold = new PrefixFold<AgentMessage, LegacyScanState>(
		() => ({ legacyIndices: [], visibleTexts: [] }),
		(state, message, index) => {
			if (isLegacyPathAliasLegend(message)) state.legacyIndices.push(index);
			extractVisibleLiteralTexts(message, state.visibleTexts);
		},
	);
	private readonly inactiveEntriesFold = new PrefixFold<AgentMessage, InactiveLegendEntriesState>(
		() => ({ byId: new Map(), entries: EMPTY_RETAINED_ENTRIES, dirty: false }),
		(state, message) => {
			if (collectLegendEntriesInto(state.byId, message)) state.dirty = true;
		},
	);
	private readonly replacements = new WeakMap<
		AgentMessage,
		{ readonly key: string; readonly message: AgentMessage }
	>();
	private readonly parsedLegends = new WeakMap<
		AgentMessage,
		{ readonly epoch: number; readonly parsed: ParsedLegacyLegend }
	>();
	private readonly matchedPathCursors = new Map<string, { matched: boolean; cursor: number }>();
	private lastFoldState: LegacyScanState | undefined;
	private lastSanitized: LastSanitizedSnapshot | undefined;

	private getParsedLegend(message: Extract<AgentMessage, { role: "custom" }>, epoch: number): ParsedLegacyLegend {
		const cached = this.parsedLegends.get(message);
		if (cached && cached.epoch === epoch) return cached.parsed;
		const parsed = parseLegacyLegend(message);
		this.parsedLegends.set(message, { epoch, parsed });
		return parsed;
	}

	/** Incrementally collect retained legend entries from sanitized history (`O(1)` on non-legend appends). */
	collectRetainedEntries(messages: readonly AgentMessage[]): readonly { id: string; path: string }[] {
		const state = this.inactiveEntriesFold.fold(messages);
		if (state.dirty) {
			state.entries = [...state.byId.entries()].map(([id, path]) => ({ id, path }));
			state.dirty = false;
		}
		return state.entries;
	}

	/** True when non-excluded, non-legend history (or optional extra wire texts) contains a literal boundary match for `entryPath`. */
	hasLiteralEvidence(entryPath: string, cwd?: string, extraTexts?: readonly string[], workOwner?: object): boolean {
		const key = `${entryPath}\0${cwd ?? ""}`;
		let memo = this.matchedPathCursors.get(key);
		if (memo?.matched) return true;
		const candidates = candidateLiteralPaths(entryPath, cwd);
		if (candidates.length === 0) return false;
		if (!memo) {
			memo = { matched: false, cursor: 0 };
			this.matchedPathCursors.set(key, memo);
		}
		const visibleTexts = this.lastFoldState?.visibleTexts ?? [];
		const start = memo.cursor > visibleTexts.length ? 0 : memo.cursor;
		memo.matched = scanLiteralPaths(visibleTexts, candidates, workOwner, start);
		memo.cursor = visibleTexts.length;
		// Wire-only evidence never certifies the persisted prefix.
		return memo.matched || (extraTexts !== undefined && scanLiteralPaths(extraTexts, candidates, workOwner, 0, true));
	}

	private buildReplacement(
		message: Extract<AgentMessage, { role: "custom" }>,
		parsed: ParsedLegacyLegend,
		kept: readonly LegacyLegendEntry[],
	): AgentMessage {
		const key = kept.map((entry) => entry.id).join("\n");
		const cached = this.replacements.get(message);
		if (cached?.key === key) return cached.message;

		let next: AgentMessage;
		if (kept.length === 0 && parsed.paused !== true && parsed.resumed !== true) {
			next = {
				...message,
				content: "",
				details: {
					...(isPlainRecord(message.details) ? message.details : {}),
					record: { v: 1, k: PATH_ALIAS_LEGEND_CUSTOM_TYPE, entries: [] },
					suppressed: true,
				},
			};
		} else {
			const record: PathAliasLegendRecord = {
				v: 1,
				k: PATH_ALIAS_LEGEND_CUSTOM_TYPE,
				...(parsed.paused !== undefined ? { paused: parsed.paused } : {}),
				...(parsed.resumed !== undefined ? { resumed: parsed.resumed } : {}),
				excludesLocalShell: true as const,
				entries: kept.map((entry) => ({ id: entry.id, path: entry.path })),
			};
			const { suppressed: _suppressed, ...restDetails } = isPlainRecord(message.details) ? message.details : {};
			next = {
				...message,
				content: parsed.isFrame ? renderPathAliasLegendFrame(kept) : renderPathAliasLegend(record),
				details: { ...restDetails, record },
			};
		}
		const wrapped = projectHistoryMessage(message, next);
		this.replacements.set(message, { key, message: wrapped });
		return wrapped;
	}

	sanitize(
		messages: readonly AgentMessage[],
		cwd?: string,
		evidenceMessages?: readonly AgentMessage[],
	): AgentMessage[] {
		const inputVersion = evidenceMessages === undefined ? messageHistoryVersion(messages) : undefined;
		const prev = evidenceMessages === undefined && this.lastSanitized?.cwd === cwd ? this.lastSanitized : undefined;
		const reusable =
			prev !== undefined &&
			(prev.changed.size === 0 ||
				(prev.output.length === prev.inputLength && messageHistoryVersion(prev.output) === prev.projectedVersion));
		const canExtend =
			reusable &&
			inputVersion !== undefined &&
			prev.inputVersion !== undefined &&
			unchangedMessagePrefix(prev.inputVersion, inputVersion) >= prev.inputLength;
		if (
			reusable &&
			prev.inputLength === messages.length &&
			(canExtend ||
				(!inputVersion &&
					prev.inputSnapshot !== undefined &&
					sameUnversionedSequence(prev.inputSnapshot, messages)))
		) {
			return prev.changed.size === 0 ? (messages as AgentMessage[]) : prev.output;
		}

		let legacyIndices: number[];
		let visibleTexts: string[];
		if (evidenceMessages !== undefined) {
			countHistoryWork(messages, "oldRowsRead", messages.length);
			legacyIndices = [];
			for (let index = 0; index < messages.length; index++) {
				if (isLegacyPathAliasLegend(messages[index]!)) legacyIndices.push(index);
			}
			if (legacyIndices.length === 0) return messages as AgentMessage[];
			visibleTexts = [];
			for (const message of evidenceMessages) extractVisibleLiteralTexts(message, visibleTexts);
			for (const message of messages) extractVisibleLiteralTexts(message, visibleTexts);
		} else {
			const state = this.fold.fold(messages);
			if (state !== this.lastFoldState) {
				this.matchedPathCursors.clear();
				this.lastFoldState = state;
			}
			legacyIndices = state.legacyIndices;
			visibleTexts = state.visibleTexts;
		}
		const save = (
			output: AgentMessage[],
			changed: ReadonlyMap<number, AgentMessage>,
			unresolvedPaths: ReadonlySet<string>,
		) => {
			if (evidenceMessages === undefined) {
				this.lastSanitized = {
					cwd,
					inputVersion,
					inputLength: messages.length,
					inputSnapshot: inputVersion ? undefined : messages.slice(),
					projectedVersion: changed.size === 0 ? inputVersion : messageHistoryVersion(output),
					legacyCount: legacyIndices.length,
					visibleTextStart: visibleTexts.length,
					unresolvedPaths,
					changed,
					output,
				};
			}
			return output;
		};
		if (legacyIndices.length === 0) return save(messages as AgentMessage[], new Map(), new Set());
		if (canExtend && legacyIndices.length === prev.legacyCount) {
			let resolvedOld = false;
			if (prev.unresolvedPaths.size > 0 && prev.visibleTextStart < visibleTexts.length) {
				for (const path of prev.unresolvedPaths) {
					if (this.hasLiteralEvidence(path, cwd, undefined, messages)) {
						resolvedOld = true;
						break;
					}
				}
			}
			if (!resolvedOld) {
				const output =
					prev.changed.size === 0
						? (messages as AgentMessage[])
						: appendProjectedRows(messages, prev.output, (index) => messages[index]!);
				return save(output, prev.changed, prev.unresolvedPaths);
			}
		}

		const epoch = messageContentEpoch();
		if (evidenceMessages === undefined && this.lastSanitized !== undefined) {
			countHistoryWork(messages, "oldRowsRead", legacyIndices.length);
		}
		const changed = new Map<number, AgentMessage>();
		const unresolvedPaths = new Set<string>();
		for (const index of legacyIndices) {
			const message = messages[index]!;
			if (!isLegacyPathAliasLegend(message)) continue;
			const parsed = this.getParsedLegend(message, epoch);
			const kept: LegacyLegendEntry[] = [];
			for (const entry of parsed.entries) {
				const supported =
					evidenceMessages === undefined
						? this.hasLiteralEvidence(entry.path, cwd, undefined, messages)
						: hasLiteralPathEvidence(visibleTexts, entry.path, cwd, { countChecksOn: messages });
				if (supported) kept.push(entry);
				else unresolvedPaths.add(entry.path);
			}
			if (kept.length < parsed.entries.length) {
				changed.set(index, this.buildReplacement(message, parsed, kept));
			}
		}
		if (changed.size === 0) return save(messages as AgentMessage[], changed, unresolvedPaths);

		let changedMatchesPrevious = canExtend && prev.changed.size > 0;
		if (changedMatchesPrevious && prev) {
			for (const [index, prevReplacement] of prev.changed) {
				if (changed.get(index) !== prevReplacement) {
					changedMatchesPrevious = false;
					break;
				}
			}
			if (changedMatchesPrevious) {
				for (const index of changed.keys()) {
					if (index < prev.inputLength && !prev.changed.has(index)) {
						changedMatchesPrevious = false;
						break;
					}
				}
			}
		}

		if (changedMatchesPrevious && prev) {
			const output = appendProjectedRows(messages, prev.output, (index) => changed.get(index) ?? messages[index]!);
			return save(output, changed, unresolvedPaths);
		}
		if (this.lastSanitized !== undefined && evidenceMessages === undefined) {
			countHistoryWork(messages, "oldRowsRead", Math.min(this.lastSanitized.inputLength, messages.length));
		}
		const initialRows = messages.slice();
		let firstChanged = initialRows.length;
		for (const [index, replacement] of changed) {
			initialRows[index] = replacement;
			if (index < firstChanged) firstChanged = index;
		}
		const output =
			evidenceMessages === undefined
				? createVersionedMessageHistory(
						initialRows,
						inputVersion !== undefined ? { version: inputVersion, prefix: firstChanged } : undefined,
					)
				: initialRows;
		countHistoryWork(messages, "copiedRows", output.length);
		inheritHistoryWork(messages, output);
		return save(output, changed, unresolvedPaths);
	}
}

/**
 * Stateless single-pass legacy `path_alias_legend` sanitization for compaction, conversion, and audit readers.
 *
 * @deprecated Replaced by excludesLocalShell-stamped PathAliasLegendRecord entries; remove once pre-v0.105.20 transcripts expire.
 */
export function sanitizeLegacyPathAliasLegends(
	messages: readonly AgentMessage[],
	options?: { readonly cwd?: string; readonly evidenceMessages?: readonly AgentMessage[] },
): AgentMessage[] {
	let hasLegacy = false;
	for (const message of messages) {
		if (isLegacyPathAliasLegend(message)) {
			hasLegacy = true;
			break;
		}
	}
	if (!hasLegacy) return messages as AgentMessage[];
	return new LegacyPathAliasLegendSanitizer().sanitize(messages, options?.cwd, options?.evidenceMessages);
}
