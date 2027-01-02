import type { AssistantMessage } from "@caupulican/pi-ai";
import {
	CODEMODE_EXECUTE_TOOL_NAME,
	type CodeModeExpression as Expression,
	type CodeModeProgram as Program,
	parseCodeModeScript,
	type CodeModeSpreadElement as SpreadElement,
} from "../../kernel/codemode-contracts.ts";
import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import type { SessionEntryIndex } from "../../kernel/session-entry-index.ts";
import type { AgentToolCall } from "../../kernel/types.ts";
import { isNonNegativeFinite, isPlainRecord, isRecordObject } from "../../kernel/utils/value-guards.ts";

export const SELF_COMPACT_TOOL_NAME = "self_compact";
export const SELF_COMPACTION_GUIDANCE_CUSTOM_TYPE = "self_compaction_guidance";
export const SELF_COMPACTION_REQUEST_CUSTOM_TYPE = "self_compaction_request";
export const SELF_COMPACTION_HANDOFF_CUSTOM_TYPE = "self_compaction_handoff";
export const SELF_COMPACTION_ABANDONED_CUSTOM_TYPE = "self_compaction_abandoned";
export const SELF_COMPACTION_OWNER_REQUEST_CUSTOM_TYPE = "self_compaction_owner_request";
/**
 * Under ICM the end of the chat turn is the release: the next turn's request is rebuilt from the chat view, so no
 * compaction runs. This entry records that the turn holding the saved note ended, which moves the note to delivery.
 */
export const SELF_COMPACTION_RELEASED_CUSTOM_TYPE = "self_compaction_released";
export const SELF_COMPACTION_NOTE_MAX_CHARS = 24_000;
export const SELF_COMPACTION_MAX_ATTEMPTS = 3;
export const SELF_COMPACTION_PROMPT_KINDS = ["notice", "warning", "summary"] as const;
export type SelfCompactionPromptKind = (typeof SELF_COMPACTION_PROMPT_KINDS)[number];
export type SelfCompactionPrompts = Readonly<Partial<Record<SelfCompactionPromptKind, string>>>;
export const SELF_COMPACTION_PROMPT_MAX_CHARS = 8_000;
export const SELF_COMPACTION_TEMPLATE_KEYS = [
	"used_tokens",
	"used_percent",
	"context_window",
	"notice_tokens",
	"warning_tokens",
	"forced_tokens",
	"hard_tokens",
	"early_tokens",
	"tokens_until_warning",
	"tokens_until_forced",
	"cycle",
	"note_max_chars",
] as const;
export type SelfCompactionTemplateKey = (typeof SELF_COMPACTION_TEMPLATE_KEYS)[number];
export type SelfCompactionTemplateValues = Readonly<Record<SelfCompactionTemplateKey, string>>;
const TEMPLATE_PLACEHOLDER = /\{\{\s*([a-z_]+)\s*\}\}/g;
export interface SelfCompactionSettings {
	readonly enabled: boolean;
	readonly notice: number;
	readonly warning: number;
	readonly forced: number;
	readonly prompts: SelfCompactionPrompts;
	readonly error?: string;
}
export const DEFAULT_SELF_COMPACTION_SETTINGS: SelfCompactionSettings = {
	enabled: true,
	notice: 0.7,
	warning: 0.85,
	forced: 0.95,
	prompts: {},
};
function promptsError(raw: unknown): string | undefined {
	if (raw === undefined) return undefined;
	if (!isRecordObject(raw)) {
		return "compaction.selfMonitor.prompts must be an object with optional notice, warning and summary strings";
	}
	for (const [kind, text] of Object.entries(raw)) {
		if (!(SELF_COMPACTION_PROMPT_KINDS as readonly string[]).includes(kind)) {
			return `compaction.selfMonitor.prompts.${kind} is not a prompt; use ${SELF_COMPACTION_PROMPT_KINDS.join(", ")}`;
		}
		if (typeof text !== "string" || text.trim().length === 0 || text.length > SELF_COMPACTION_PROMPT_MAX_CHARS) {
			return `compaction.selfMonitor.prompts.${kind} must be non-blank text of at most ${SELF_COMPACTION_PROMPT_MAX_CHARS} characters`;
		}
		const unknown = [...text.matchAll(TEMPLATE_PLACEHOLDER)]
			.map((match) => match[1]!)
			.filter((key) => !(SELF_COMPACTION_TEMPLATE_KEYS as readonly string[]).includes(key));
		if (unknown.length > 0) {
			return `compaction.selfMonitor.prompts.${kind} uses unknown placeholders ${[...new Set(unknown)].map((key) => `{{${key}}}`).join(", ")}; known: ${SELF_COMPACTION_TEMPLATE_KEYS.join(", ")}`;
		}
	}
	return undefined;
}
export function renderSelfCompactionTemplate(text: string, values: SelfCompactionTemplateValues): string {
	return text.replace(TEMPLATE_PLACEHOLDER, (whole, key: string) =>
		key in values ? values[key as SelfCompactionTemplateKey] : whole,
	);
}
export function resolveSelfCompactionSettings(raw: {
	enabled?: unknown;
	notice?: unknown;
	warning?: unknown;
	forced?: unknown;
	prompts?: unknown;
}): SelfCompactionSettings {
	const pick = (value: unknown, fallback: number) => (value === undefined ? fallback : value);
	const notice = pick(raw.notice, DEFAULT_SELF_COMPACTION_SETTINGS.notice);
	const warning = pick(raw.warning, DEFAULT_SELF_COMPACTION_SETTINGS.warning);
	const forced = pick(raw.forced, DEFAULT_SELF_COMPACTION_SETTINGS.forced);
	const fraction = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1;
	let error: string | undefined;
	if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
		error = "compaction.selfMonitor.enabled must be true or false";
	} else if (![notice, warning, forced].every(fraction)) {
		error = "compaction.selfMonitor notice, warning and forced must be fractions in (0, 1] of the hard trigger";
	} else if ((notice as number) > (warning as number)) {
		error = "compaction.selfMonitor must satisfy notice <= warning";
	} else {
		error = promptsError(raw.prompts);
	}
	if (error) return { ...DEFAULT_SELF_COMPACTION_SETTINGS, enabled: false, error };
	return {
		enabled: raw.enabled === undefined ? DEFAULT_SELF_COMPACTION_SETTINGS.enabled : raw.enabled === true,
		notice: notice as number,
		warning: warning as number,
		forced: forced as number,
		prompts: { ...((raw.prompts as SelfCompactionPrompts | undefined) ?? {}) },
	};
}
export type SelfCompactionLevel = "unknown" | "idle" | "notice" | "warning" | "forced";
export interface SelfCompactionThresholds {
	readonly contextWindow: number;
	readonly hardTokens: number;
	readonly earlyTokens: number | null;
	readonly noticeTokens: number;
	readonly warningTokens: number;
	readonly forcedTokens: number;
}
export function resolveSelfCompactionThresholds(
	contextWindow: number,
	hardTokens: number | undefined,
	earlyTokens: number | undefined,
	settings: SelfCompactionSettings,
): SelfCompactionThresholds | undefined {
	if (!settings.enabled || !(contextWindow > 0) || hardTokens === undefined || !(hardTokens > 0)) return undefined;
	const early = earlyTokens !== undefined && earlyTokens > 0 && earlyTokens < hardTokens ? earlyTokens : undefined;
	// Anchor notice and warning to hardTokens so an early trigger fraction never double-discounts them.
	const threshold = (fraction: number) => {
		const floor = Math.floor(hardTokens * fraction);
		// 90,000 × 0.7 falls just below 63,000 in binary. Correct only an exact ratio match.
		return (floor + 1) / hardTokens === fraction ? floor + 1 : floor;
	};
	const noticeTokens = threshold(settings.notice);
	const warningTokens = Math.max(noticeTokens, threshold(settings.warning));
	return {
		contextWindow,
		hardTokens,
		earlyTokens: early ?? null,
		noticeTokens,
		warningTokens,
		forcedTokens: Math.max(warningTokens, threshold(settings.forced)),
	};
}
export function selfCompactionLevel(
	tokens: number | null | undefined,
	thresholds: SelfCompactionThresholds | undefined,
): SelfCompactionLevel {
	if (!thresholds || tokens === null || tokens === undefined || !Number.isFinite(tokens)) return "unknown";
	if (tokens >= thresholds.forcedTokens) return "forced";
	if (tokens >= thresholds.warningTokens) return "warning";
	if (tokens >= thresholds.noticeTokens) return "notice";
	return "idle";
}
const LEVEL_RANK: Readonly<Record<SelfCompactionLevel, number>> = {
	unknown: -1,
	idle: 0,
	notice: 1,
	warning: 2,
	forced: 3,
};
export function isSelfCompactionLevelAtLeast(level: SelfCompactionLevel, floor: SelfCompactionLevel): boolean {
	return LEVEL_RANK[level] >= LEVEL_RANK[floor];
}
const NOTE_CONTENTS =
	"goal, done work with exact paths and commands, in-progress state, key decisions, verified results, and the exact NEXT ACTION as the last line";
function formatTokens(tokens: number): string {
	return tokens.toLocaleString("en-US");
}
export function selfCompactionTemplateValues(
	thresholds: SelfCompactionThresholds,
	usedTokens: number | null,
	cycles: number,
): SelfCompactionTemplateValues {
	const count = (tokens: number | null) => (tokens === null ? "unknown" : formatTokens(tokens));
	return {
		used_tokens: count(usedTokens),
		used_percent: usedTokens === null ? "unknown" : `${((usedTokens / thresholds.contextWindow) * 100).toFixed(1)}%`,
		context_window: formatTokens(thresholds.contextWindow),
		notice_tokens: formatTokens(thresholds.noticeTokens),
		warning_tokens: formatTokens(thresholds.warningTokens),
		forced_tokens: formatTokens(thresholds.forcedTokens),
		hard_tokens: formatTokens(thresholds.hardTokens),
		early_tokens: thresholds.earlyTokens === null ? "off" : formatTokens(thresholds.earlyTokens),
		tokens_until_warning: count(usedTokens === null ? null : Math.max(0, thresholds.warningTokens - usedTokens)),
		tokens_until_forced: count(usedTokens === null ? null : Math.max(0, thresholds.forcedTokens - usedTokens)),
		cycle: String(cycles),
		note_max_chars: formatTokens(SELF_COMPACTION_NOTE_MAX_CHARS),
	};
}
export function selfCompactionGuidance(
	level: SelfCompactionLevel,
	thresholds: SelfCompactionThresholds,
	prompts: SelfCompactionPrompts = {},
	values?: SelfCompactionTemplateValues,
	releasesAtTurnEnd = false,
	blockedReason?: string,
): string | undefined {
	if ((level === "warning" || level === "forced") && blockedReason !== undefined) {
		return `[self-compaction · ${level}] Context ${level === "forced" ? "reached the forced line" : "passed the warning line"} (notice ${formatTokens(thresholds.noticeTokens)}, warning ${formatTokens(thresholds.warningTokens)}, forced ${formatTokens(thresholds.forcedTokens)} tokens of a ${formatTokens(thresholds.contextWindow)}-token window). A ${SELF_COMPACT_TOOL_NAME} note cannot free context now: ${blockedReason}. No tool is refused; keep working.`;
	}
	if ((level === "notice" || level === "warning") && prompts[level] !== undefined) {
		return renderSelfCompactionTemplate(prompts[level], values ?? selfCompactionTemplateValues(thresholds, null, 0));
	}
	const host =
		thresholds.earlyTokens === null
			? `the host compacts on its own at ${formatTokens(thresholds.hardTokens)}`
			: `the host may compact on its own from ${formatTokens(thresholds.earlyTokens)} when that is cheaper and always at ${formatTokens(thresholds.hardTokens)}`;
	const lines = `notice ${formatTokens(thresholds.noticeTokens)}, warning ${formatTokens(thresholds.warningTokens)}, forced ${formatTokens(thresholds.forcedTokens)} tokens of a ${formatTokens(thresholds.contextWindow)}-token window; ${host}`;
	switch (level) {
		case "notice":
			return `[self-compaction · notice] Context passed the notice line (${lines}). Nothing is required; keep working. At a clean checkpoint you may call ${SELF_COMPACT_TOOL_NAME} with note_to_self (${NOTE_CONTENTS}). Call ${SELF_COMPACT_TOOL_NAME} without a note for live numbers.`;
		case "warning":
			return `[self-compaction · warning] Context passed the warning line (${lines}). Finish only the current atomic step, then call ${SELF_COMPACT_TOOL_NAME} with note_to_self (${NOTE_CONTENTS}). At the forced line every tool except ${SELF_COMPACT_TOOL_NAME} is refused.`;
		case "forced":
			return `[self-compaction · forced] Context reached the forced line (${lines}). Every tool except ${SELF_COMPACT_TOOL_NAME} is refused until ${releasesAtTurnEnd ? "your note releases this turn's context" : "the context is compacted"}. Write note_to_self (${NOTE_CONTENTS}) and call ${SELF_COMPACT_TOOL_NAME} now.`;
		default:
			return undefined;
	}
}
/** Why a request carries no self-compaction guidance after an earlier request did. */
export type SelfCompactionClearedCause = "below-notice" | "usage-unknown" | "handoff" | "off" | "tool-not-offered";
/** The record that replaces the last guidance, worded by why the request carries none. */
export const SELF_COMPACTION_GUIDANCE_CLEARED_TEXTS: Readonly<Record<SelfCompactionClearedCause, string>> = {
	"below-notice": "[self-compaction] Context is below the notice line; no self-compaction action is needed.",
	"usage-unknown": "[self-compaction] The context's size is not known yet; no self-compaction action is needed.",
	handoff: "[self-compaction] Your saved note is being handed off; no other self-compaction action is needed.",
	off: "[self-compaction] Self-compaction is off; no self-compaction action is needed.",
	"tool-not-offered": `[self-compaction] ${SELF_COMPACT_TOOL_NAME} is not offered in this request; no self-compaction action is needed.`,
};
export const SELF_COMPACTION_SUMMARY_INSTRUCTIONS =
	"The agent wrote its own note_to_self before this compaction. The note is delivered verbatim as the next message after this summary; do not reproduce or replace it. Summarize everything else the agent needs to continue, keeping pending work pending.";
export const SELF_COMPACTION_OWNER_REQUEST_TEXT = `[self-compaction · owner request] The owner asked you to compact now. Finish only the current atomic step, then write note_to_self (${NOTE_CONTENTS}) and call ${SELF_COMPACT_TOOL_NAME} as your only tool call.`;
export function selfCompactionPromptSource(settings: SelfCompactionSettings, kind: SelfCompactionPromptKind): string {
	return settings.prompts[kind] === undefined ? "built-in" : `settings (compaction.selfMonitor.prompts.${kind})`;
}
export interface SelfCompactionReleaseEvidence {
	readonly floorTokens: number;
	readonly tokensBefore?: number;
	readonly laneKey?: string;
}
export interface SelfCompactionReleaseOutcome {
	readonly tokensBefore: number;
	readonly tokensAfter: number;
	readonly outputTokens: number;
	readonly laneKey?: string;
}
function validLaneKey(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0 && value.length <= 2048;
}
export function captureReleaseEvidence(
	floorTokens: number | undefined,
	tokensBefore: number | undefined,
	laneKey: string | undefined,
): SelfCompactionReleaseEvidence | undefined {
	if (!isNonNegativeFinite(floorTokens)) return undefined;
	return {
		floorTokens: Math.round(floorTokens),
		...(isNonNegativeFinite(tokensBefore) ? { tokensBefore } : {}),
		...(validLaneKey(laneKey) ? { laneKey } : {}),
	};
}
function isReleaseEvidence(value: unknown): value is SelfCompactionReleaseEvidence {
	return (
		isPlainRecord(value) &&
		isNonNegativeFinite(value.floorTokens) &&
		(value.tokensBefore === undefined || isNonNegativeFinite(value.tokensBefore)) &&
		(value.laneKey === undefined || validLaneKey(value.laneKey))
	);
}
export interface SelfCompactionRequestRecord {
	readonly id: string;
	readonly note: string;
	readonly requestedAt: string;
	readonly level: SelfCompactionLevel;
	readonly tokens: number | null;
	readonly releaseEvidence?: SelfCompactionReleaseEvidence;
}
export type SelfCompactionStatus = "none" | "pending" | "compacted" | "delivered" | "answered" | "abandoned";
export interface SelfCompactionState {
	readonly status: SelfCompactionStatus;
	/** A matching abandonment record was committed for this request. */
	readonly abandonmentRecorded?: true;
	readonly request?: SelfCompactionRequestRecord;
	readonly attempts: number;
	readonly lastError?: string;
	readonly cycles: number;
	readonly ownerRequested: boolean;
}
const NO_REQUEST: SelfCompactionState = { status: "none", attempts: 0, cycles: 0, ownerRequested: false };
const MAX_HANDOFF_ID_CHARS = 128;
const RECORD_LEVELS: ReadonlySet<unknown> = new Set(["unknown", "idle", "notice", "warning", "forced"]);
function isRequestRecord(value: unknown): value is SelfCompactionRequestRecord {
	if (!isRecordObject(value)) return false;
	const record = value as Partial<Record<keyof SelfCompactionRequestRecord, unknown>>;
	return (
		typeof record.id === "string" &&
		record.id.length > 0 &&
		record.id.length <= MAX_HANDOFF_ID_CHARS &&
		validateSelfCompactionNote(record.note).ok &&
		typeof record.requestedAt === "string" &&
		Number.isFinite(Date.parse(record.requestedAt)) &&
		RECORD_LEVELS.has(record.level) &&
		(record.tokens === null || (typeof record.tokens === "number" && Number.isFinite(record.tokens))) &&
		(record.releaseEvidence === undefined || isReleaseEvidence(record.releaseEvidence))
	);
}
function handoffIdOf(value: unknown): string | undefined {
	if (!value || typeof value !== "object") return undefined;
	const id = (value as { handoffId?: unknown }).handoffId;
	return typeof id === "string" ? id : undefined;
}
function compactionHandoffId(details: unknown): string | undefined {
	if (!details || typeof details !== "object") return undefined;
	return handoffIdOf((details as { selfCompaction?: unknown }).selfCompaction);
}
export function applySelfCompactionEntry(
	state: SelfCompactionState,
	entry: SessionEntry,
	suppressedId?: string,
): SelfCompactionState {
	if (entry.type === "custom" && entry.customType === SELF_COMPACTION_REQUEST_CUSTOM_TYPE) {
		return isRequestRecord(entry.data)
			? {
					status: suppressedId === entry.data.id ? "abandoned" : "pending",
					request: entry.data,
					attempts: 0,
					cycles: state.cycles,
					ownerRequested: false,
				}
			: state;
	}
	if (entry.type === "custom_message" && entry.customType === SELF_COMPACTION_OWNER_REQUEST_CUSTOM_TYPE) {
		if (isPlainRecord(entry.details) && "supersedesHandoffId" in entry.details) {
			if (!state.request || entry.details.supersedesHandoffId !== state.request.id) return state;
			if (isActiveSelfCompactionStatus(state.status))
				return { ...state, status: "abandoned", abandonmentRecorded: true, ownerRequested: true };
		}
		return isActiveSelfCompactionStatus(state.status) ? state : { ...state, ownerRequested: true };
	}
	const request = state.request;
	if (
		entry.type === "compaction" &&
		!(state.status === "pending" && compactionHandoffId(entry.details) === request?.id)
	) {
		return state.ownerRequested ? { ...state, ownerRequested: false } : state;
	}
	if (
		state.ownerRequested &&
		entry.type === "message" &&
		entry.message.role === "assistant" &&
		entry.message.stopReason !== "toolUse" &&
		entry.message.stopReason !== "error"
	) {
		return { ...state, ownerRequested: false };
	}
	if (!request) return state;
	if (entry.type === "custom" && entry.customType === SELF_COMPACTION_ABANDONED_CUSTOM_TYPE) {
		return handoffIdOf(entry.data) === request.id && state.status !== "answered"
			? {
					...state,
					status: "abandoned",
					abandonmentRecorded: true,
					ownerRequested:
						state.ownerRequested || (isPlainRecord(entry.data) && entry.data.ownerRequested === true),
				}
			: state;
	}
	switch (state.status) {
		case "pending":
			if (
				(entry.type === "compaction" && compactionHandoffId(entry.details) === request.id) ||
				(entry.type === "custom" &&
					entry.customType === SELF_COMPACTION_RELEASED_CUSTOM_TYPE &&
					handoffIdOf(entry.data) === request.id)
			) {
				return { ...state, status: "compacted", cycles: state.cycles + 1, lastError: undefined };
			}
			if (entry.type === "compaction_end" && (entry.outcome === "failure" || entry.outcome === "cancelled")) {
				return {
					...state,
					attempts: state.attempts + 1,
					lastError:
						entry.outcome === "cancelled" ? "compaction was cancelled" : (entry.error ?? "compaction failed"),
				};
			}
			return state;
		case "compacted":
			if (
				entry.type === "custom_message" &&
				entry.customType === SELF_COMPACTION_HANDOFF_CUSTOM_TYPE &&
				handoffIdOf(entry.details) === request.id
			) {
				return { ...state, status: "delivered" };
			}
			if (entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason !== "error") {
				return { ...state, status: "abandoned" };
			}
			return state;
		case "delivered":
			if (entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason !== "error") {
				return { ...state, status: "answered" };
			}
			return state;
		default:
			return state;
	}
}
export function deriveSelfCompactionState(branch: readonly SessionEntry[], suppressedId?: string): SelfCompactionState {
	let state = NO_REQUEST;
	for (const entry of branch) state = applySelfCompactionEntry(state, entry, suppressedId);
	return state;
}
export class SelfCompactionStateScan {
	private remembered: { leafId: string; state: SelfCompactionState; suppressedId?: string } | undefined;
	reset(): void {
		this.remembered = undefined;
	}
	find(index: SessionEntryIndex, suppressedId?: string): SelfCompactionState {
		const leafId = index.leafId;
		if (leafId === null) {
			this.remembered = undefined;
			return NO_REQUEST;
		}
		const remembered = this.remembered?.suppressedId === suppressedId ? this.remembered : undefined;
		if (remembered?.leafId === leafId) return remembered.state;
		const appended: SessionEntry[] = [];
		let entry = index.getEntry(leafId);
		let base: SelfCompactionState | undefined;
		while (entry) {
			if (remembered && entry.id === remembered.leafId) {
				base = remembered.state;
				break;
			}
			appended.push(entry);
			entry = entry.parentId === null ? undefined : index.getEntry(entry.parentId);
		}
		let state = base ?? NO_REQUEST;
		for (let position = appended.length - 1; position >= 0; position--) {
			state = applySelfCompactionEntry(state, appended[position]!, suppressedId);
		}
		this.remembered = { leafId, state, suppressedId };
		return state;
	}
}
export function isActiveSelfCompactionStatus(status: SelfCompactionStatus): boolean {
	return status === "pending" || status === "compacted" || status === "delivered";
}
export type SelfCompactionNoteValidation = { ok: true; note: string } | { ok: false; reason: string };
export function validateSelfCompactionNote(value: unknown): SelfCompactionNoteValidation {
	if (typeof value !== "string" || value.trim().length === 0) {
		return {
			ok: false,
			reason: `note_to_self must be a non-blank string: ${NOTE_CONTENTS}.`,
		};
	}
	if (value.length > SELF_COMPACTION_NOTE_MAX_CHARS) {
		return {
			ok: false,
			reason: `note_to_self is ${value.length.toLocaleString("en-US")} characters; the limit is ${SELF_COMPACTION_NOTE_MAX_CHARS.toLocaleString("en-US")}. Shorten it and call ${SELF_COMPACT_TOOL_NAME} again.`,
		};
	}
	return { ok: true, note: value };
}
export function batchSelfCompactCalls(assistantMessage: AssistantMessage): AgentToolCall[] {
	return assistantMessage.content.filter(
		(block): block is AgentToolCall => block.type === "toolCall" && block.name === SELF_COMPACT_TOOL_NAME,
	);
}
type ParsedCodeModeSelfCompaction = { kind: "none" } | { kind: "status" } | { kind: "handoff"; note: string };
function staticStringOf(expr: Expression): string | undefined {
	if (expr.type === "Literal" && "value" in expr && typeof expr.value === "string") return expr.value;
	if (expr.type === "TemplateLiteral" && "expressions" in expr && "quasis" in expr && expr.expressions.length === 0)
		return expr.quasis[0] ?? "";
	if (
		expr.type === "TaggedTemplateExpression" &&
		"tag" in expr &&
		"quasi" in expr &&
		expr.tag.type === "MemberExpression" &&
		"optional" in expr.tag &&
		"computed" in expr.tag &&
		"object" in expr.tag &&
		"property" in expr.tag &&
		!expr.tag.optional &&
		!expr.tag.computed &&
		expr.tag.object.type === "Identifier" &&
		"name" in expr.tag.object &&
		expr.tag.object.name === "String" &&
		expr.tag.property === "raw" &&
		expr.quasi.expressions.length === 0
	) {
		return expr.quasi.rawQuasis[0] ?? "";
	}
	return undefined;
}
function staticKeyName(raw: string | Expression, computed: boolean): string | undefined {
	if (!computed) return typeof raw === "string" ? raw : undefined;
	return typeof raw !== "string" && raw.type === "Literal" && "value" in raw && typeof raw.value === "string"
		? raw.value
		: undefined;
}
function extractCodeModeCallExpression(stmt: Program["body"][number]): Expression | undefined {
	let expr: Expression;
	if (stmt.type === "ExpressionStatement" && "expression" in stmt) expr = stmt.expression;
	else if (stmt.type === "ReturnStatement" && "argument" in stmt && stmt.argument !== null) expr = stmt.argument;
	else return undefined;
	return expr.type === "AwaitExpression" && "argument" in expr ? expr.argument : expr;
}
function extractStaticConstNoteBinding(
	stmt: Program["body"][number],
): { readonly name: string; readonly value: string } | undefined {
	if (
		stmt.type !== "VariableDeclaration" ||
		!("kind" in stmt) ||
		!("declarations" in stmt) ||
		stmt.kind !== "const" ||
		stmt.declarations.length !== 1
	) {
		return undefined;
	}
	const decl = stmt.declarations[0]!;
	if (decl.id.type !== "IdentifierPattern" || !("name" in decl.id) || decl.init === null) return undefined;
	if (decl.id.name === "tools" || decl.id.name === "String") return undefined;
	const value = staticStringOf(decl.init);
	return value === undefined ? undefined : { name: decl.id.name, value };
}
export function parseCodeModeSelfCompaction(toolName: string, args: unknown): ParsedCodeModeSelfCompaction {
	if (toolName !== CODEMODE_EXECUTE_TOOL_NAME || !isPlainRecord(args) || typeof args.code !== "string") {
		return { kind: "none" };
	}
	let program: Program;
	try {
		program = parseCodeModeScript(args.code);
	} catch {
		return { kind: "none" };
	}
	const statements = program.body.filter((stmt) => stmt.type !== "EmptyStatement");
	if (statements.length < 1 || statements.length > 2) return { kind: "none" };
	const boundNote = statements.length === 2 ? extractStaticConstNoteBinding(statements[0]!) : undefined;
	if (statements.length === 2 && !boundNote) return { kind: "none" };
	const expr = extractCodeModeCallExpression(statements[statements.length - 1]!);
	if (
		expr?.type !== "CallExpression" ||
		!("callee" in expr) ||
		expr.optional ||
		expr.callee.type !== "MemberExpression" ||
		!("property" in expr.callee) ||
		expr.callee.optional ||
		expr.callee.object.type !== "Identifier" ||
		!("name" in expr.callee.object) ||
		expr.callee.object.name !== "tools"
	) {
		return { kind: "none" };
	}
	const propName = staticKeyName(expr.callee.property, expr.callee.computed);
	let payloadArg: Expression | SpreadElement | undefined;
	if (propName === SELF_COMPACT_TOOL_NAME) {
		if (expr.arguments.length > 1) return { kind: "none" };
		payloadArg = expr.arguments[0];
	} else if (propName === "call") {
		if (expr.arguments.length < 1 || expr.arguments.length > 2) return { kind: "none" };
		const targetArg = expr.arguments[0]!;
		if (targetArg.type === "SpreadElement" || staticStringOf(targetArg) !== SELF_COMPACT_TOOL_NAME) {
			return { kind: "none" };
		}
		payloadArg = expr.arguments[1];
	} else {
		return { kind: "none" };
	}
	if (payloadArg === undefined) return boundNote ? { kind: "none" } : { kind: "status" };
	if (payloadArg.type !== "ObjectExpression" || !("properties" in payloadArg)) return { kind: "none" };
	if (payloadArg.properties.length === 0) return boundNote ? { kind: "none" } : { kind: "status" };
	if (payloadArg.properties.length !== 1) return { kind: "none" };
	const prop = payloadArg.properties[0]!;
	if (prop.type !== "ObjectProperty" || prop.method) return { kind: "none" };
	const keyName = staticKeyName(prop.key, prop.computed);
	if (keyName?.toLowerCase() !== "note_to_self") return { kind: "none" };
	const note = boundNote
		? prop.value.type === "Identifier" && "name" in prop.value && prop.value.name === boundNote.name
			? boundNote.value
			: undefined
		: staticStringOf(prop.value);
	return note === undefined ? { kind: "none" } : { kind: "handoff", note };
}
export function isCodeModeSelfCompactionCall(toolName: string, args: unknown): boolean {
	return parseCodeModeSelfCompaction(toolName, args).kind !== "none";
}
export function isCodeModeSelfCompactionHandoffCall(toolName: string, args: unknown): boolean {
	const parsed = parseCodeModeSelfCompaction(toolName, args);
	return parsed.kind === "handoff" && validateSelfCompactionNote(parsed.note).ok;
}
export function batchSelfCompactionNote(assistantMessage: AssistantMessage): string | undefined {
	for (const call of batchSelfCompactCalls(assistantMessage)) {
		const args = call.arguments;
		if (!isPlainRecord(args)) continue;
		const key = Object.hasOwn(args, "note_to_self")
			? "note_to_self"
			: Object.keys(args).find((candidate) => candidate.toLowerCase() === "note_to_self");
		if (key === undefined) continue;
		const note = validateSelfCompactionNote(args[key]);
		if (note.ok) return note.note;
	}
	for (const block of assistantMessage.content) {
		if (block.type !== "toolCall") continue;
		const parsed = parseCodeModeSelfCompaction(block.name, block.arguments);
		if (parsed.kind !== "handoff") continue;
		const validated = validateSelfCompactionNote(parsed.note);
		if (validated.ok) return validated.note;
	}
	return undefined;
}
