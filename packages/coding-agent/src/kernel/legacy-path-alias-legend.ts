/**
 * Sanitizes retained legacy (pre-`excludesLocalShell`) `path_alias_legend` records across every
 * model-facing transcript reader so alias entries backed solely by excluded local-only `!!` shell
 * rows (`excludeFromContext: true`) or bare assistant alias echoes never leak onto the wire.
 *
 * Clean `v0.105.20+` histories carry `excludesLocalShell: true` on every emitted legend and pay an
 * incremental `PrefixFold` append check (`oldRowsRead === 0`, returning the input array untouched).
 */

import { countHistoryWork, inheritHistoryWork } from "@caupulican/pi-ai/history-work";
import {
	createVersionedMessageHistory,
	immutableHistoryMessage,
	isImmutableHistoryMessage,
	type MessageHistoryVersion,
	messageContentEpoch,
	messageHistoryVersion,
	unchangedMessagePrefix,
	withMessageSource,
} from "./message-revision.ts";
import { PrefixFold } from "./prefix-fold.ts";
import { readTransientRecordPayload } from "./transient-records.ts";
import type { AgentMessage } from "./types.ts";
import { isPlainRecord } from "./utils/value-guards.ts";

const PATH_ALIAS_LEGEND_CUSTOM_TYPE = "path_alias_legend";
const PATH_ALIAS_LEGEND_PAUSED_LINE = "(alias minting paused: the legend costs more than the aliases save)";
const PATH_ALIAS_LEGEND_RESUMED_LINE = "(alias minting resumed: new paths get aliases again)";
const PATH_ALIAS_LEGEND_FRAME_HEADER = "PATH ALIASES (cumulative: every line stays valid, new lines are added below)";
const START_WORD_CHAR_RE = /[A-Za-z0-9_./-]/;
const ABS_START_WORD_CHAR_RE = /[A-Za-z0-9_.-]/;
const END_WORD_CHAR_RE = /[A-Za-z0-9_./-]/;

interface LegacyLegendEntry {
	readonly id: string;
	readonly path: string;
}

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

function renderSanitizedLegendContent(
	entries: readonly LegacyLegendEntry[],
	paused: boolean | undefined,
	resumed: boolean | undefined,
	isFrame: boolean,
): string {
	const lines = entries.map((entry) => `${entry.id}=${entry.path}`);
	if (isFrame) return [PATH_ALIAS_LEGEND_FRAME_HEADER, ...lines].join("\n");
	if (resumed === true && entries.length === 0) return PATH_ALIAS_LEGEND_RESUMED_LINE;
	return [
		`PATH ALIASES +${entries.length} (adds to every earlier PATH ALIASES list; earlier lines stay valid)`,
		...(paused === true ? [PATH_ALIAS_LEGEND_PAUSED_LINE] : []),
		...(resumed === true ? [PATH_ALIAS_LEGEND_RESUMED_LINE] : []),
		...lines,
	].join("\n");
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
	if (/^[A-Za-z]:\//.test(slash)) return `${slash.slice(0, 2)}${normalizePosixPath(slash.slice(2))}`;
	return normalizePosixPath(slash);
}

function candidateLiteralPaths(entryPath: string, cwd?: string): string[] {
	const raw = entryPath.replace(/\\/g, "/");
	const isAbsolute = raw.startsWith("/") || /^[A-Za-z]:\//.test(raw);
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

function matchesAnyCandidate(text: string, candidates: readonly string[]): boolean {
	for (const candidate of candidates) {
		if (containsBoundaryPath(text, candidate)) return true;
	}
	return false;
}

/** True when any boundary-delimited literal path spelling for `entryPath` appears in `visibleTexts`. */
export function hasLiteralPathEvidence(
	visibleTexts: readonly string[],
	entryPath: string,
	cwd?: string,
	options?: { readonly countChecksOn?: object },
): boolean {
	const candidates = candidateLiteralPaths(entryPath, cwd);
	if (candidates.length === 0) return false;
	let checks = 0;
	for (const text of visibleTexts) {
		checks++;
		if (matchesAnyCandidate(text, candidates)) {
			if (options?.countChecksOn && checks > 0) {
				countHistoryWork(options.countChecksOn, "auditArtifactRefsChecked", checks);
			}
			return true;
		}
	}
	if (options?.countChecksOn && checks > 0) {
		countHistoryWork(options.countChecksOn, "auditArtifactRefsChecked", checks);
	}
	return false;
}

function sameMessageSequence(left: readonly AgentMessage[], right: readonly AgentMessage[]): boolean {
	return left.length === right.length && left.every((item, index) => item === right[index]);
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
	private versionedOutput: AgentMessage[] | undefined;
	private lastSanitized: LastSanitizedSnapshot | undefined;

	private sameUnversionedSequence(left: readonly AgentMessage[], right: readonly AgentMessage[]): boolean {
		const same = sameMessageSequence(left, right);
		countHistoryWork(right, "oldRowsRead", right.length);
		return same;
	}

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
		const visibleTexts = this.lastFoldState?.visibleTexts ?? [];
		const candidates = candidateLiteralPaths(entryPath, cwd);
		if (candidates.length === 0) return false;
		const key = `${entryPath}\0${cwd ?? ""}`;
		let memo = this.matchedPathCursors.get(key);
		if (!memo) {
			memo = { matched: false, cursor: 0 };
			this.matchedPathCursors.set(key, memo);
		}
		if (memo.matched) return true;
		if (memo.cursor > visibleTexts.length) memo.cursor = 0;
		let checks = 0;
		for (let index = memo.cursor; index < visibleTexts.length; index++) {
			checks++;
			if (matchesAnyCandidate(visibleTexts[index]!, candidates)) {
				memo.matched = true;
				memo.cursor = visibleTexts.length;
				if (workOwner && checks > 0) countHistoryWork(workOwner, "auditArtifactRefsChecked", checks);
				return true;
			}
		}
		memo.cursor = visibleTexts.length;
		if (extraTexts) {
			for (const text of extraTexts) {
				checks++;
				if (matchesAnyCandidate(text.replace(/\\/g, "/"), candidates)) {
					if (workOwner && checks > 0) countHistoryWork(workOwner, "auditArtifactRefsChecked", checks);
					return true;
				}
			}
		}
		if (workOwner && checks > 0) countHistoryWork(workOwner, "auditArtifactRefsChecked", checks);
		return false;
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
			const record = {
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
				content: renderSanitizedLegendContent(kept, parsed.paused, parsed.resumed, parsed.isFrame),
				details: { ...restDetails, record },
			};
		}
		const wrapped = isImmutableHistoryMessage(message)
			? (immutableHistoryMessage(withMessageSource(message, next)) ?? next)
			: next;
		this.replacements.set(message, { key, message: wrapped });
		return wrapped;
	}

	sanitize(
		messages: readonly AgentMessage[],
		cwd?: string,
		evidenceMessages?: readonly AgentMessage[],
	): AgentMessage[] {
		const inputVersion = evidenceMessages === undefined ? messageHistoryVersion(messages) : undefined;
		if (
			evidenceMessages === undefined &&
			this.lastSanitized &&
			this.lastSanitized.cwd === cwd &&
			this.lastSanitized.inputLength === messages.length &&
			(inputVersion !== undefined
				? this.lastSanitized.inputVersion !== undefined &&
					unchangedMessagePrefix(this.lastSanitized.inputVersion, inputVersion) >= messages.length
				: this.lastSanitized.inputSnapshot !== undefined &&
					this.sameUnversionedSequence(this.lastSanitized.inputSnapshot, messages))
		) {
			return this.lastSanitized.output;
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
			if (legacyIndices.length === 0) {
				const output = messages as AgentMessage[];
				this.lastSanitized = {
					cwd,
					inputVersion,
					inputLength: messages.length,
					inputSnapshot: inputVersion ? undefined : messages.slice(),
					projectedVersion: inputVersion,
					legacyCount: 0,
					visibleTextStart: visibleTexts.length,
					unresolvedPaths: new Set(),
					changed: new Map(),
					output,
				};
				return output;
			}
			const prevFast = this.lastSanitized;
			const canExtendPrev =
				prevFast !== undefined &&
				prevFast.cwd === cwd &&
				inputVersion !== undefined &&
				prevFast.inputVersion !== undefined &&
				unchangedMessagePrefix(prevFast.inputVersion, inputVersion) >= prevFast.inputLength;
			if (canExtendPrev && prevFast && legacyIndices.length === prevFast.legacyCount) {
				let resolvedOld = false;
				if (prevFast.unresolvedPaths.size > 0 && prevFast.visibleTextStart < visibleTexts.length) {
					let unresolvedChecks = 0;
					for (const unresolvedPath of prevFast.unresolvedPaths) {
						const candidates = candidateLiteralPaths(unresolvedPath, cwd);
						if (candidates.length === 0) continue;
						for (let textIndex = prevFast.visibleTextStart; textIndex < visibleTexts.length; textIndex++) {
							unresolvedChecks++;
							if (matchesAnyCandidate(visibleTexts[textIndex]!, candidates)) {
								this.matchedPathCursors.set(`${unresolvedPath}\0${cwd ?? ""}`, {
									matched: true,
									cursor: visibleTexts.length,
								});
								resolvedOld = true;
								break;
							}
						}
						if (resolvedOld) break;
					}
					if (unresolvedChecks > 0) {
						countHistoryWork(messages, "auditArtifactRefsChecked", unresolvedChecks);
					}
				}
				if (!resolvedOld) {
					if (prevFast.changed.size === 0) {
						const output = messages as AgentMessage[];
						this.lastSanitized = {
							cwd,
							inputVersion,
							inputLength: messages.length,
							inputSnapshot: undefined,
							projectedVersion: inputVersion,
							legacyCount: legacyIndices.length,
							visibleTextStart: visibleTexts.length,
							unresolvedPaths: prevFast.unresolvedPaths,
							changed: prevFast.changed,
							output,
						};
						return output;
					}
					if (this.versionedOutput) {
						const appendedCount = messages.length - prevFast.inputLength;
						for (let index = prevFast.inputLength; index < messages.length; index++) {
							this.versionedOutput.push(messages[index]!);
						}
						countHistoryWork(messages, "copiedRows", appendedCount);
						inheritHistoryWork(messages, this.versionedOutput);
						const projectedVersion = messageHistoryVersion(this.versionedOutput);
						this.lastSanitized = {
							cwd,
							inputVersion,
							inputLength: messages.length,
							inputSnapshot: undefined,
							projectedVersion,
							legacyCount: legacyIndices.length,
							visibleTextStart: visibleTexts.length,
							unresolvedPaths: prevFast.unresolvedPaths,
							changed: prevFast.changed,
							output: this.versionedOutput,
						};
						return this.versionedOutput;
					}
				}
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
		if (changed.size === 0) {
			const output = messages as AgentMessage[];
			if (evidenceMessages === undefined) {
				this.lastSanitized = {
					cwd,
					inputVersion,
					inputLength: messages.length,
					inputSnapshot: inputVersion ? undefined : messages.slice(),
					projectedVersion: inputVersion,
					legacyCount: legacyIndices.length,
					visibleTextStart: visibleTexts.length,
					unresolvedPaths,
					changed: new Map(),
					output,
				};
			}
			return output;
		}

		const prev = this.lastSanitized;
		let changedMatchesPrevious =
			evidenceMessages === undefined &&
			prev !== undefined &&
			prev.cwd === cwd &&
			prev.changed.size > 0 &&
			inputVersion !== undefined &&
			prev.inputVersion !== undefined &&
			unchangedMessagePrefix(prev.inputVersion, inputVersion) >= prev.inputLength;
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

		let output: AgentMessage[];
		let projectedVersion: MessageHistoryVersion | undefined;
		if (changedMatchesPrevious && prev && this.versionedOutput) {
			const appendedCount = messages.length - prev.inputLength;
			for (let index = prev.inputLength; index < messages.length; index++) {
				this.versionedOutput.push(changed.get(index) ?? messages[index]!);
			}
			output = this.versionedOutput;
			countHistoryWork(messages, "copiedRows", appendedCount);
			inheritHistoryWork(messages, output);
			projectedVersion = messageHistoryVersion(output);
		} else {
			if (prev !== undefined && evidenceMessages === undefined) {
				countHistoryWork(messages, "oldRowsRead", Math.min(prev.inputLength, messages.length));
			}
			const initialRows = messages.slice();
			let firstChanged = initialRows.length;
			for (const [index, replacement] of changed) {
				initialRows[index] = replacement;
				if (index < firstChanged) firstChanged = index;
			}
			this.versionedOutput =
				evidenceMessages === undefined
					? createVersionedMessageHistory(
							initialRows,
							inputVersion !== undefined ? { version: inputVersion, prefix: firstChanged } : undefined,
						)
					: initialRows;
			output = this.versionedOutput;
			countHistoryWork(messages, "copiedRows", output.length);
			inheritHistoryWork(messages, output);
			projectedVersion = messageHistoryVersion(output);
		}

		if (evidenceMessages === undefined) {
			this.lastSanitized = {
				cwd,
				inputVersion,
				inputLength: messages.length,
				inputSnapshot: inputVersion ? undefined : messages.slice(),
				projectedVersion,
				legacyCount: legacyIndices.length,
				visibleTextStart: visibleTexts.length,
				unresolvedPaths,
				changed,
				output,
			};
		}
		return output;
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
