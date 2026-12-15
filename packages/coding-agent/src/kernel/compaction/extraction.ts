import { createBranchSummaryMessage, createCustomMessage, isLegacyGoalContinuation } from "../messages.ts";
import { restoreOwnerInput } from "../owner-input-stamp.ts";
import type { SessionEntry } from "../session/session-entries.ts";
import type { AgentMessage } from "../types.ts";
import { isPlainRecord } from "../utils/value-guards.ts";

export interface CompactionFileFact {
	path: string;
	kind: "modified" | "created" | "read";
	note: string;
}

export interface CompactionErrorFact {
	operation: string;
	error: string;
}

export interface CompactionDelegatedWorkerFact {
	/** Worker-authored text is evidence for the parent, never a verified decision or completion claim. */
	trust: "UNTRUSTED";
	task: string;
	summary: string;
}

export interface CompactionFacts {
	files: CompactionFileFact[];
	workingSet: CompactionFileFact[];
	actions: string[];
	errorFacts: CompactionErrorFact[];
	prohibitions: string[];
	cancelledText: string;
	activeTaskSource: string;
	/** Latest-first worker evidence retained only by deterministic checkpoints. */
	delegatedWorkerFacts?: CompactionDelegatedWorkerFact[];
	/**
	 * Spoken user sentences from the compacted span, oldest first, bounded. A summarizer-authored
	 * Mandatory Rule survives gap-fill only when one of these backs it or the previous checkpoint
	 * already carried it (2026-09-10 field incident: "just read the grimdex app" became the rule
	 * "do not modify project files", was copied forward verbatim past "your task is to finish it", and
	 * the model then refused to repair). Absent on hand-built facts, which disables that vetting.
	 */
	userStatements?: string[];
	/** Mandatory Rules bullets of the previous checkpoint; vetted when they entered it. */
	carriedRules?: string[];
}

interface ToolCallFact {
	id: string | undefined;
	name: string;
	path: string | undefined;
	baseKind: "modified" | "created" | "read" | null;
	finalKind: "modified" | "created" | "read" | null;
	verb: string;
	resolved: boolean;
	failed: boolean;
	discardedFailure: boolean;
}

const PROHIBITION_PATTERN = /\b(do not|don't|never|avoid|stop (?:doing|using|changing)|no more)\b/i;
// Deliberately narrow: a bare "stop" ("stop the server and rerun") is everyday phrasing, not a
// reversal of the prior work — matching it marked whole turns cancelled and made the
// cancelled-work gate fight the recall gates (2026-07-06 incident).
const REVERSAL_PATTERN =
	/\b(undo|revert|roll back|never mind|scrap that|forget (?:it|that)|stop (?:that|this|it|everything|working on))\b/i;

/** User messages longer than this are documents/pastes, not spoken prohibitions. */
const PROHIBITION_SOURCE_MAX_CHARS = 1_500;
/** Upper bound on gate-demanded rules; most recent win (same bounding rationale as Done carry-over). */
const MAX_PROHIBITIONS = 8;
const PROHIBITION_MAX_CHARS = 160;
/** Spoken user sentences kept as rule backing; most recent win. */
const MAX_USER_STATEMENTS = 64;
const USER_STATEMENT_MAX_CHARS = 200;
/** Upper bound on gate-demanded actions; mirrors the prompt's "15 most recent Done items" rule. */
const MAX_ACTIONS = 15;
const MAX_WORKING_SET_FILES = 8;
const MAX_ERROR_FACTS = 5;
const ERROR_LINE_MAX_CHARS = 160;
const COMMAND_PREFIX_MAX_CHARS = 80;
const MAX_DELEGATED_WORKER_FACTS = 4;
const DELEGATED_WORKER_TASK_MAX_CHARS = 240;
const DELEGATED_WORKER_SUMMARY_MAX_CHARS = 600;
/** Shared clamp for the active-task text because verification can only demand what the prompt receives. */
export const ACTIVE_TASK_SOURCE_MAX_CHARS = 4_000;

const FILE_KIND_PRIORITY: Record<NonNullable<ToolCallFact["finalKind"]>, number> = {
	read: 1,
	created: 2,
	modified: 3,
};

const TOOL_KIND_BY_NAME: Record<string, "modified" | "created" | "read" | null> = {
	read: "read",
	grep: "read",
	find: "read",
	write: "modified",
	edit: "modified",
	bash: null,
};

const TOOL_VERB_BY_NAME: Record<string, string> = {
	write: "WRITE",
	edit: "EDIT",
	bash: "RUN",
	read: "READ",
	grep: "READ",
	find: "READ",
};

function messageToText(message: AgentMessage): string {
	const rawContent = (message as { content?: unknown }).content;
	if (typeof rawContent === "string") {
		return rawContent;
	}
	if (!Array.isArray(rawContent)) {
		return "";
	}

	const parts: string[] = [];
	for (const block of rawContent) {
		if (!block || typeof block !== "object") {
			continue;
		}

		if ((block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string") {
			parts.push((block as { text: string }).text);
		}
	}
	return (parts.length === 1 ? parts[0] : parts.join(" ")).trim();
}

function assistantToolCallTarget(name: string, rawArgs: unknown): string | undefined {
	if (!rawArgs || typeof rawArgs !== "object") {
		return undefined;
	}
	const args = rawArgs as Record<string, unknown>;

	if (
		(name === "read" || name === "grep" || name === "find" || name === "write" || name === "edit") &&
		typeof args.path === "string" &&
		args.path.length > 0
	) {
		return args.path;
	}

	if (name === "bash" && typeof args.command === "string" && args.command.length > 0) {
		return args.command;
	}

	return undefined;
}

export function clampText(text: string, maxLen: number): string {
	return text.length > maxLen ? text.slice(0, maxLen) : text;
}

function normalizeDelegatedWorkerText(text: string, maxLen: number): string {
	let normalized = "";
	for (const match of text.matchAll(/\S+/g)) {
		const separator = normalized.length > 0 ? " " : "";
		const remaining = maxLen - normalized.length - separator.length;
		if (remaining <= 0) break;
		normalized += `${separator}${match[0].slice(0, remaining)}`;
		if (match[0].length >= remaining) break;
	}
	return normalized;
}

function extractDelegatedWorkerFact(entry: SessionEntry): CompactionDelegatedWorkerFact | undefined {
	if (entry.type !== "custom" || entry.customType !== "worker_result" || !isPlainRecord(entry.data)) {
		return undefined;
	}
	if (entry.data.version !== 1 || !isPlainRecord(entry.data.result)) return undefined;

	const result = entry.data.result;
	if (typeof result.requestId !== "string" || typeof result.summary !== "string") return undefined;
	if (typeof result.status !== "string" || !["completed", "blocked", "failed", "cancelled"].includes(result.status)) {
		return undefined;
	}
	if (!Array.isArray(result.changedFiles) || !result.changedFiles.every((file) => typeof file === "string")) {
		return undefined;
	}

	const request = entry.data.request;
	const instructions =
		isPlainRecord(request) && typeof request.instructions === "string" ? request.instructions : undefined;
	const task = normalizeDelegatedWorkerText(
		instructions ?? `Worker request ${result.requestId}`,
		DELEGATED_WORKER_TASK_MAX_CHARS,
	);
	const summary = normalizeDelegatedWorkerText(result.summary, DELEGATED_WORKER_SUMMARY_MAX_CHARS);

	return {
		trust: "UNTRUSTED",
		task: task || "(empty task)",
		summary: summary || "(empty summary)",
	};
}

function extractDelegatedWorkerFacts(
	entries: readonly SessionEntry[],
	start: number,
	end: number,
): CompactionDelegatedWorkerFact[] {
	const facts: CompactionDelegatedWorkerFact[] = [];
	for (let i = end - 1; i >= start && facts.length < MAX_DELEGATED_WORKER_FACTS; i--) {
		const fact = extractDelegatedWorkerFact(entries[i]);
		if (fact) facts.push(fact);
	}
	return facts;
}

function appearsCreated(message: AgentMessage): boolean {
	if (message.role !== "toolResult") {
		return false;
	}

	const text = messageToText(message).toLowerCase();
	if (/(\bnew file\b|\bcreated\b|\bcreated file\b)/.test(text)) {
		return true;
	}

	const details = (message as { details?: unknown }).details;
	if (!details || typeof details !== "object") {
		return false;
	}

	if (typeof (details as { created?: unknown }).created === "boolean") {
		return (details as { created: boolean }).created;
	}
	if (typeof (details as { isCreated?: unknown }).isCreated === "boolean") {
		return (details as { isCreated: boolean }).isCreated;
	}
	if (typeof (details as { isNewFile?: unknown }).isNewFile === "boolean") {
		return (details as { isNewFile: boolean }).isNewFile;
	}

	return false;
}

export function splitSentenceLines(text: string): string[] {
	return text
		.split(/(?<=[.!?])\s+|\n+/)
		.map((line) => line.trim().replace(/[.!?]+$/, ""))
		.filter(Boolean);
}

/** Compaction reads the original conversation. Its previous summary is carried separately. */
export function getMessageFromEntryForCompaction(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") {
		const message = restoreOwnerInput(entry.message, entry.ownerInputId);
		return isLegacyGoalContinuation(message) ? undefined : message;
	}
	if (entry.type === "custom_message")
		return createCustomMessage(entry.customType, entry.content, entry.display, entry.details, entry.timestamp);
	if (entry.type === "branch_summary") return createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp);
	return undefined;
}

function isToolCallBlock(block: unknown): block is { type: "toolCall"; id?: string; name: string; arguments: unknown } {
	if (!block || typeof block !== "object") {
		return false;
	}
	if ((block as { type?: unknown }).type !== "toolCall") {
		return false;
	}
	if (typeof (block as { name?: unknown }).name !== "string") {
		return false;
	}
	if (!(block as { arguments?: unknown }).arguments) {
		return false;
	}
	return true;
}

function toolCallVerb(name: string): string {
	return TOOL_VERB_BY_NAME[name] ?? name.toUpperCase();
}

function isHarnessPlumbingTarget(target: string | undefined): boolean {
	if (!target) return false;
	return (
		target.includes("/.pi/agent/context-gc/") ||
		target.includes("~/.pi/agent/context-gc/") ||
		/\/tmp\/pi-bash-[^\s]+\.log\b/.test(target)
	);
}

function normalizeOperationTarget(toolName: string, path: string | undefined): string {
	if (!path) return "(unknown)";
	if (toolName !== "bash") return path;
	return clampText(path.replace(/\s+/g, " ").trim(), COMMAND_PREFIX_MAX_CHARS);
}

function operationKey(toolName: string, path: string | undefined): string {
	return `${toolName}:${normalizeOperationTarget(toolName, path)}`;
}

function operationLabel(toolName: string, path: string | undefined): string {
	return `${toolCallVerb(toolName)} ${normalizeOperationTarget(toolName, path)}`;
}

function resultExitCode(message: AgentMessage): number | undefined {
	const details = (message as { details?: unknown }).details;
	if (!details || typeof details !== "object") return undefined;
	const raw = (details as { exitCode?: unknown }).exitCode;
	if (typeof raw === "number" && Number.isFinite(raw)) return raw;
	if (typeof raw === "string" && /^\d+$/.test(raw)) return Number(raw);
	return undefined;
}

function isOutcomeBearingTool(toolName: string | undefined): boolean {
	return toolName === "bash";
}

function isOpenProblemTool(toolName: string | undefined): boolean {
	return toolName === "bash" || toolName === "edit" || toolName === "write";
}

function failureSignalLine(text: string): string | undefined {
	return text
		.split(/\r?\n/)
		.map((part) => part.trim())
		.find((line) => /exited with code [1-9]\d*/i.test(line) || /^(error|fatal|✗|FAIL)\b/i.test(line));
}

function firstErrorLine(text: string): string {
	const line =
		failureSignalLine(text) ??
		text
			.split(/\r?\n/)
			.map((part) => part.trim())
			.find(Boolean);
	return clampText(line ?? "failed", ERROR_LINE_MAX_CHARS);
}

function isFailureToolResult(message: AgentMessage, text: string): boolean {
	if (message.role !== "toolResult") return false;
	if ((message as { isError?: unknown }).isError === true) return true;
	const exitCode = resultExitCode(message);
	if (exitCode !== undefined) return exitCode !== 0;
	const toolName = (message as { toolName?: unknown }).toolName;
	return typeof toolName === "string" && isOutcomeBearingTool(toolName) && failureSignalLine(text) !== undefined;
}

function hasOneTurnFailureDirective(message: AgentMessage): boolean {
	if (message.role !== "toolResult") return false;
	const details = (message as { details?: unknown }).details;
	if (!isPlainRecord(details) || !isPlainRecord(details.piToolFailureDirective)) return false;
	const directive = details.piToolFailureDirective;
	return (
		directive.version === 1 &&
		(directive.state === "failed" || directive.state === "rejected") &&
		typeof directive.failureCode === "string" &&
		typeof directive.nextAction === "string"
	);
}

export function isCompactionReversal(text: string): boolean {
	return REVERSAL_PATTERN.test(text);
}

export function extractCompactionFacts(
	entries: SessionEntry[],
	start: number,
	end: number,
	factEnd = end,
): CompactionFacts {
	const rangeStart = Math.max(0, start);
	const rangeEnd = Math.min(entries.length, Math.max(rangeStart, end));

	if (rangeStart >= rangeEnd) {
		return {
			files: [],
			workingSet: [],
			actions: [],
			errorFacts: [],
			prohibitions: [],
			cancelledText: "",
			activeTaskSource: "",
			userStatements: [],
			delegatedWorkerFacts: [],
		};
	}
	const delegatedWorkerFacts = extractDelegatedWorkerFacts(entries, rangeStart, Math.min(rangeEnd, factEnd));

	const filesByPath = new Map<string, CompactionFileFact & { lastTouch: number }>();
	const filesNotes = new Map<string, string>();
	const seenProhibitions = new Set<string>();
	const actionFacts: ToolCallFact[] = [];
	const pendingById = new Map<string, number[]>();
	const pendingByOrder: number[] = [];

	const actions: string[] = [];
	const openErrors = new Map<string, CompactionErrorFact & { lastTouch: number }>();
	const prohibitions: string[] = [];
	const userStatements: string[] = [];
	let activeTaskSource = "";
	const cancelledParts: string[] = [];
	const sinceLastUser: string[] = [];

	for (let i = rangeStart; i < rangeEnd; i++) {
		const message = getMessageFromEntryForCompaction(entries[i]);
		if (!message) {
			continue;
		}

		if (message.role === "user") {
			const userText = messageToText(message);
			if (isCompactionReversal(userText)) {
				cancelledParts.push(...sinceLastUser);
			}
			sinceLastUser.length = 0;

			if (userText && i < factEnd) {
				activeTaskSource = clampText(userText, ACTIVE_TASK_SOURCE_MAX_CHARS);
				// Mandatory Rules exist for SPOKEN durable prohibitions ("do not touch X"), not for
				// documents. A long pasted text (plan, instruction file) can contain dozens of
				// "never/do not" lines; harvesting them makes the verification gate demand the
				// checkpoint reproduce the document (2026-07-06 field incident: 13 fragment rules
				// extracted from one pasted instruction). Documents live on disk; skip them here.
				if (userText.length <= PROHIBITION_SOURCE_MAX_CHARS) {
					for (const sentence of splitSentenceLines(userText)) {
						userStatements.push(clampText(sentence, USER_STATEMENT_MAX_CHARS));
						if (!PROHIBITION_PATTERN.test(sentence)) {
							continue;
						}
						const normalized = clampText(sentence, PROHIBITION_MAX_CHARS);
						const dedupeKey = normalized.toLowerCase();
						if (!seenProhibitions.has(dedupeKey)) {
							seenProhibitions.add(dedupeKey);
							prohibitions.push(normalized);
						}
					}
				}
			}
			continue;
		}

		if (message.role === "assistant" || message.role === "toolResult") {
			const messageText = messageToText(message);
			if (messageText) {
				sinceLastUser.push(messageText);
			}
		}

		if (i >= factEnd) continue;

		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (!isToolCallBlock(block)) {
					continue;
				}
				const name = block.name;
				const verb = toolCallVerb(name);
				const path = assistantToolCallTarget(name, block.arguments);
				const baseKind = TOOL_KIND_BY_NAME[name] ?? null;
				const fact: ToolCallFact = {
					id: block.id,
					name,
					path,
					baseKind,
					finalKind: baseKind,
					verb,
					resolved: false,
					failed: false,
					discardedFailure: false,
				};
				actionFacts.push(fact);
				const index = actionFacts.length - 1;
				pendingByOrder.push(index);
				if (fact.id) {
					const bucket = pendingById.get(fact.id) ?? [];
					bucket.push(index);
					pendingById.set(fact.id, bucket);
				}
			}
		}

		if (message.role === "toolResult") {
			const toolCallId = (message as { toolCallId?: string }).toolCallId;
			const toolName = (message as { toolName?: string }).toolName;
			let matchedIndex: number | undefined;

			if (toolCallId) {
				const bucket = pendingById.get(toolCallId);
				if (bucket && bucket.length > 0) {
					matchedIndex = bucket.shift();
					if (bucket.length === 0) {
						pendingById.delete(toolCallId);
					}
				}
			}

			if (matchedIndex === undefined && toolName) {
				for (const index of pendingByOrder) {
					const candidate = actionFacts[index];
					if (!candidate.resolved && candidate.name === toolName) {
						matchedIndex = index;
						break;
					}
				}
			}

			if (matchedIndex !== undefined) {
				const fact = actionFacts[matchedIndex];
				const resultText = messageToText(message);
				const failed = isFailureToolResult(message, resultText);
				const discardedFailure = failed && hasOneTurnFailureDirective(message);
				fact.resolved = true;
				fact.failed = failed;
				fact.discardedFailure = discardedFailure;
				if (!failed && fact.baseKind === "modified" && appearsCreated(message)) {
					fact.finalKind = "created";
				}

				if (!failed && fact.path && fact.finalKind && !isHarnessPlumbingTarget(fact.path)) {
					const existing = filesByPath.get(fact.path);
					const nextKind = fact.finalKind;
					const note = fact.verb;
					if (!existing || FILE_KIND_PRIORITY[nextKind] > FILE_KIND_PRIORITY[existing.kind]) {
						filesByPath.set(fact.path, { path: fact.path, kind: nextKind, note, lastTouch: i });
					} else if (existing.kind === nextKind) {
						existing.note = note;
						existing.lastTouch = i;
					} else {
						existing.lastTouch = i;
					}
				}

				const key = operationKey(fact.name, fact.path);
				if (failed && !discardedFailure && isOpenProblemTool(fact.name)) {
					openErrors.set(key, {
						operation: operationLabel(fact.name, fact.path),
						error: firstErrorLine(resultText),
						lastTouch: i,
					});
				} else if (!failed) {
					openErrors.delete(key);
				}

				const pendingPos = pendingByOrder.indexOf(matchedIndex);
				if (pendingPos >= 0) {
					pendingByOrder.splice(pendingPos, 1);
				}
				if (toolCallId) {
					const bucket = pendingById.get(toolCallId);
					if (bucket) {
						const pos = bucket.indexOf(matchedIndex);
						if (pos >= 0) {
							bucket.splice(pos, 1);
						}
						if (bucket.length === 0) {
							pendingById.delete(toolCallId);
						}
					}
				}
			}
		}
	}

	for (const action of actionFacts) {
		if (isHarnessPlumbingTarget(action.path)) {
			continue;
		}
		if (action.discardedFailure) {
			continue;
		}
		if (action.resolved && action.failed && action.name !== "bash") {
			continue;
		}
		if ((!action.resolved || !action.failed) && action.finalKind && action.path && !filesByPath.has(action.path)) {
			filesByPath.set(action.path, {
				path: action.path,
				kind: action.finalKind,
				note: action.verb,
				lastTouch: actionFacts.indexOf(action),
			});
		}

		actions.push(`${action.verb} ${action.path ?? "(unknown)"}`);
	}

	for (const file of filesByPath.values()) {
		if (!file.note && filesNotes.has(file.path)) {
			continue;
		}
		if (file.note && filesNotes.get(file.path) === file.note) {
			continue;
		}
		if (file.note) {
			filesNotes.set(file.path, file.note);
		}
	}

	for (const file of filesByPath.values()) {
		const suffix = filesNotes.get(file.path);
		if (suffix) {
			file.note = suffix;
		}
	}

	const files = Array.from(filesByPath.values())
		.sort(
			(a, b) =>
				b.lastTouch - a.lastTouch ||
				FILE_KIND_PRIORITY[b.kind] - FILE_KIND_PRIORITY[a.kind] ||
				a.path.localeCompare(b.path),
		)
		.map(({ lastTouch: _lastTouch, ...file }) => file);

	return {
		files,
		workingSet: files.slice(0, MAX_WORKING_SET_FILES),
		actions: dedupeMostRecent(actions).slice(-MAX_ACTIONS),
		errorFacts: Array.from(openErrors.values())
			.sort((a, b) => a.lastTouch - b.lastTouch)
			.slice(-MAX_ERROR_FACTS)
			.map(({ lastTouch: _lastTouch, ...error }) => error),
		prohibitions: prohibitions.slice(-MAX_PROHIBITIONS),
		cancelledText: cancelledParts.join("\n"),
		activeTaskSource,
		delegatedWorkerFacts,
		userStatements: userStatements.slice(-MAX_USER_STATEMENTS),
	};
}

/**
 * Carry user-owned checkpoint facts across an iterative compaction without rescanning the discarded
 * session prefix. Facts from the current span win; only the most recent bounded rules survive.
 */
export function mergePersistentCompactionUserFacts(
	current: CompactionFacts,
	previous: Pick<CompactionFacts, "activeTaskSource" | "prohibitions">,
): CompactionFacts {
	const seen = new Set<string>();
	const prohibitions: string[] = [];
	for (let i = previous.prohibitions.length + current.prohibitions.length - 1; i >= 0; i--) {
		const rule =
			i >= previous.prohibitions.length
				? current.prohibitions[i - previous.prohibitions.length]
				: previous.prohibitions[i];
		const boundedRule = clampText(rule, PROHIBITION_MAX_CHARS);
		const key = boundedRule.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		prohibitions.push(boundedRule);
		if (prohibitions.length === MAX_PROHIBITIONS) break;
	}
	prohibitions.reverse();

	return {
		...current,
		activeTaskSource: current.activeTaskSource || clampText(previous.activeTaskSource, ACTIVE_TASK_SOURCE_MAX_CHARS),
		prohibitions,
	};
}

function dedupeMostRecent(values: string[]): string[] {
	const seen = new Set<string>();
	const kept: string[] = [];
	for (let i = values.length - 1; i >= 0; i--) {
		const value = values[i];
		if (seen.has(value)) {
			continue;
		}
		seen.add(value);
		kept.push(value);
	}
	return kept.reverse();
}

export function renderFactsBlock(facts: CompactionFacts): string {
	const lines: string[] = ["verification demands:"];
	lines.push("files-modified-recall (must appear in ## Files):");
	for (const file of facts.files.filter((file) => file.kind !== "read")) {
		lines.push(file.path);
	}
	lines.push("files-read-recall (must appear as exact paths in ## Files, path recall threshold applies):");
	for (const file of facts.files.filter((file) => file.kind === "read")) {
		lines.push(file.path);
	}
	lines.push("working-set-recall (must appear in ## Working Set):");
	for (const file of facts.workingSet) {
		lines.push(`${file.path} — ${file.note || file.kind}`);
	}
	lines.push("open-errors-recall (must appear in ## Open Problems):");
	for (const error of facts.errorFacts) {
		lines.push(`${error.operation}: ${error.error}`);
	}
	lines.push("actions-recall (must appear in ## Done):");
	for (const action of facts.actions) {
		lines.push(action);
	}
	lines.push("mandatory-rules-recall (must appear in ### Mandatory Rules):");
	for (const prohibition of facts.prohibitions) {
		lines.push(prohibition);
	}
	// The active-task gate demands near-verbatim recall of this text, but the conversation the
	// summarizer sees may be pre-digested or truncated — the facts block is the one channel
	// guaranteed to reach the prompt, so the gated text must ride in it (bounded).
	lines.push("active-task-containment (must appear in ## Active Task):");
	if (facts.activeTaskSource) {
		lines.push(clampText(facts.activeTaskSource, ACTIVE_TASK_SOURCE_MAX_CHARS));
	}
	lines.push("cancelled-work-dropped (must NOT appear outside ### Mandatory Rules):");
	if (facts.cancelledText) {
		lines.push(facts.cancelledText);
	}
	return lines.join("\n");
}

export function readPersistedCompactionUserFacts(
	details: unknown,
): Pick<CompactionFacts, "activeTaskSource" | "prohibitions"> | undefined {
	if (!isPlainRecord(details)) return undefined;
	if (typeof details.activeTaskSource !== "string") return undefined;
	if (!Array.isArray(details.prohibitions) || !details.prohibitions.every((rule) => typeof rule === "string")) {
		return undefined;
	}
	return {
		activeTaskSource: details.activeTaskSource.slice(0, ACTIVE_TASK_SOURCE_MAX_CHARS),
		prohibitions: [...details.prohibitions],
	};
}

/**
 * Facts for the span to summarize, merged with the persisted user facts of the previous checkpoint
 * and carrying that checkpoint's Mandatory Rules bullets (vetted when they entered it) so the
 * deterministic gap-fill can tell a copied-forward rule from one the summarizer just invented.
 */
export function extractCheckpointFacts(
	pathEntries: SessionEntry[],
	start: number,
	boundaryEnd: number,
	prevCompactionIndex: number,
	previousUserFacts: Pick<CompactionFacts, "activeTaskSource" | "prohibitions"> | undefined,
	carriedRules: string[],
	activeTask: string | undefined,
	factEnd = boundaryEnd,
): CompactionFacts {
	let facts = extractCompactionFacts(pathEntries, start, boundaryEnd, factEnd);
	if (prevCompactionIndex >= 0) {
		// Older checkpoints did not persist these exact facts. Pay one linear migration scan, then
		// persist the result below so later compactions stay incremental instead of becoming quadratic.
		const persistedUserFacts = previousUserFacts ?? extractCompactionFacts(pathEntries, 0, boundaryEnd, factEnd);
		facts = mergePersistentCompactionUserFacts(facts, persistedUserFacts);
	}
	return {
		...facts,
		...(activeTask?.trim() ? { activeTaskSource: clampText(activeTask.trim(), ACTIVE_TASK_SOURCE_MAX_CHARS) } : {}),
		...(!activeTask?.trim() &&
		pathEntries.slice(factEnd, boundaryEnd).some((entry) => entry.type === "message" && entry.message.role === "user")
			? { activeTaskSource: "" }
			: {}),
		carriedRules,
	};
}
