import { existsSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { type Component, visibleWidth, wrapTextWithAnsi } from "@caupulican/pi-tui";
import { isReadOnlyCodeModeReport } from "../../../core/codemode/receipt.ts";
import { interfaceText } from "../../../core/language/interface-text.ts";
import { shortModelName } from "../../../core/route-text.ts";
import type { SemanticEvaluationRecord } from "../../../core/system-one/semantic-evaluation-ledger.ts";
import { formatCompactDuration } from "../../../core/util/format-duration.ts";
import { isRecordObject } from "../../../core/util/value-guards.ts";
import { sanitizeBinaryOutput } from "../../../kernel/utils/shell-output.ts";
import { renderDiff } from "../../../presentation/diff.ts";
import { getLanguageFromPath, highlightCode, theme } from "../../../presentation/theme-model.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { SYSTEM_ONE_TONE } from "./decision-graph-render.ts";
import { harnessRecordText, toolFailureText } from "./tool-failure-text.ts";
import { metaRow, toneRow } from "./workbench-pane.ts";

/** Who produced a piece of evidence, captured when the preview is created, never re-derived later. */
export interface PreviewAttribution {
	readonly kind: "root" | "worker" | "system-one";
	readonly label: string;
	readonly modelRef?: string;
	/** The model's display name (`Grok 4.7`), as the status line shows it; the id is the fallback. */
	readonly modelName?: string;
}

/**
 * Who produced it, only when it is not the session's own model: the status line already names that one, so
 * repeating it on every entry is noise. A routed turn or another actor is named, by its display name.
 */
export function attributionText(by: PreviewAttribution): string | undefined {
	if (by.kind === "system-one") return interfaceText().conversation.systemOne;
	if (by.label === "root") return undefined;
	return `${by.label} · ${by.modelName ?? shortModelName(by.modelRef)}`;
}

/** The state of an entry's call: its bar's tone and mark. */
export type EntryState = "done" | "failed" | "running";

/** The call's bar tone by state; the output's box has its own distinct surface (`OUTPUT_BACKGROUND`). */
const BAR_BACKGROUND = { done: "toolSuccessBg", failed: "toolErrorBg", running: "toolPendingBg" } as const;
const BAR_MARK = { done: ["✓", "success"], failed: ["✗", "error"], running: ["●", "accent"] } as const;

/** What an Execution entry says: the call (a bar) and, apart from it, what came out (a gutter block). */
export interface ExecutionEntry {
	readonly state: EntryState;
	/** The tool or source, in bold: `bash`, `edit`, `System One`. */
	readonly name: string;
	/** What it ran or touched: the command, the file, the evaluation. */
	readonly subject?: string;
	/** Who produced it, at the right of the bar. */
	readonly by?: string;
	/** The label of the output box (`output · 3 lines`, `diff +2 −1`); the box is absent without a body. */
	readonly outputLabel?: string;
	/** The output, one styled string per source line. */
	readonly body?: readonly string[];
	/** Number the source lines (plain command output); a diff carries its own numbers. */
	readonly numbered?: boolean;
	/** What a collapsed entry shows at the right of its bar in place of the output (`3 lines`, `+2 −1`, `error`). */
	readonly summary?: string;
}

/** How much of an entry shows: just its call, the call with a bounded output, or the whole output. */
export type EntryView = "collapsed" | "expanded" | "full";

/** What a row of a rendered entry is, so a click can be answered: the call bar, the show-all row, or output. */
export type RowRole = "bar" | "more" | "body";

/** An output past this many source lines is trimmed to it in the `expanded` view, with a row to show all. */
const PREVIEW_LINES = 12;

const OUTPUT_BACKGROUND = "codeBlockBg";

/**
 * One Execution entry as rows, and what each row is. The CALL is a full-width bar on its tool surface (a chevron
 * when it has output, the status mark, the tool, what it ran, and at the right a non-default producer or, when
 * collapsed, the output's summary). The OUTPUT is its own bordered box beneath it, on a distinct surface, titled
 * in its border, in the main text color with its source lines numbered: one object that cannot be mistaken for the
 * call or for a column of calls. `collapsed` draws only the bar; `expanded` trims a long output to a preview with a
 * row to show all; `full` draws every line.
 */
export function renderExecutionEntry(
	entry: ExecutionEntry,
	width: number,
	view: EntryView = "expanded",
): { readonly rows: string[]; readonly roles: RowRole[] } {
	const [mark, markTone] = BAR_MARK[entry.state];
	const hasOutput = Boolean(entry.body?.length);
	const collapsed = hasOutput && view === "collapsed";
	const chevron = hasOutput ? `${theme.fg("muted", collapsed ? "▸" : "▾")} ` : "  ";
	const left = `${chevron}${theme.fg(markTone, mark)} ${theme.bold(theme.fg(entry.state === "failed" ? "error" : "toolTitle", entry.name))}${
		entry.subject ? `  ${theme.fg("text", entry.subject)}` : ""
	}`;
	const leftWidth =
		2 + visibleWidth(mark) + 1 + visibleWidth(entry.name) + (entry.subject ? 2 + visibleWidth(entry.subject) : 0);
	const right = [
		collapsed && entry.summary ? theme.fg("muted", entry.summary) : "",
		entry.by ? theme.fg("text", entry.by) : "",
	]
		.filter(Boolean)
		.join("  ");
	const bar = toneRow(
		BAR_BACKGROUND[entry.state],
		` ${metaRow(left, right, Math.max(1, width - 2), leftWidth)} `,
		width,
	);
	if (!hasOutput || collapsed || !entry.body) return { rows: [bar], roles: ["bar"] };

	const edge = (text: string) => theme.fg(entry.state === "failed" ? "error" : "border", text);
	const inner = Math.max(6, width - 4);
	const shown = view === "full" ? entry.body : entry.body.slice(0, PREVIEW_LINES);
	const hidden = entry.body.length - shown.length;
	const numberWidth = entry.numbered ? String(entry.body.length).length : 0;
	const textWidth = Math.max(1, inner - 2 - (numberWidth ? numberWidth + 2 : 0));
	const rows: string[] = [];
	shown.forEach((line, index) => {
		wrapTextWithAnsi(line, textWidth).forEach((part, piece) => {
			const number = numberWidth
				? `${piece === 0 ? theme.fg("dim", String(index + 1).padStart(numberWidth)) : " ".repeat(numberWidth)}  `
				: "";
			rows.push(`${number}${part}`);
		});
	});
	const label = entry.outputLabel ? ` ${entry.outputLabel} ` : "";
	const top = `${edge("╭─")}${label ? theme.fg("muted", label) : ""}${edge(`${"─".repeat(Math.max(0, inner - 1 - visibleWidth(label)))}╮`)}`;
	const bottom = edge(`╰${"─".repeat(inner)}╯`);
	const boxed = (row: string) => ` ${edge("│")}${toneRow(OUTPUT_BACKGROUND, ` ${row}`, inner)}${edge("│")}`;
	const more = hidden > 0 ? [boxed(theme.fg("mdLink", `▾ ${interfaceText().conversation.moreLines(hidden)}`))] : [];
	return {
		rows: [bar, ` ${top}`, ...rows.map(boxed), ...more, ` ${bottom}`],
		roles: ["bar", "body", ...rows.map((): RowRole => "body"), ...more.map((): RowRole => "more"), "body"],
	};
}

/**
 * A preview the Execution pane manages: it can be shown collapsed, expanded or in full, and says what each of its
 * rows is so a click lands on the right thing. The pane (not the entry) decides the view.
 */
export interface ExecutionPreview extends Component {
	readonly entryId: string;
	/** Needs attention: kept open unless the operator closes it. */
	readonly failed: boolean;
	/** Has an output that can fold. */
	readonly collapsible: boolean;
	setView(view: EntryView): void;
	/** The role of every row of the last render. */
	rowRoles(): readonly RowRole[];
}

export function isExecutionPreview(preview: Component): preview is ExecutionPreview {
	return "entryId" in preview && "setView" in preview;
}

let previewSequence = 0;

/** A preview that renders an entry at whatever width it is given; the entry is fixed when the receipt is made. */
export function createExecutionPreview(entry: ExecutionEntry, entryId?: string): ExecutionPreview {
	let view: EntryView = "expanded";
	let roles: RowRole[] = [];
	return {
		entryId: entryId || `exec-${++previewSequence}`,
		failed: entry.state === "failed",
		collapsible: Boolean(entry.body?.length),
		setView(next) {
			view = next;
		},
		rowRoles: () => roles,
		render(width) {
			const rendered = renderExecutionEntry(entry, width, view);
			roles = rendered.roles;
			return rendered.rows;
		},
		invalidate() {},
	};
}

export interface PreviewResult {
	isError?: boolean;
	content: readonly { type: string; text?: string }[];
	details?: unknown;
}

/**
 * A FAILED System One evaluation as Execution evidence: a call bar on the error surface naming the evaluation,
 * its reasons as the output block. (A routine judgment is not evidence here; the Decision graph shows it.)
 */
export function createSystemOneEvaluationPreview(record: SemanticEvaluationRecord): ExecutionPreview {
	const failed = record.outcome === "failed";
	const cancelled = record.outcome === "cancelled";
	const label = sanitizeBinaryOutput(stripAnsi(record.label)).slice(0, 200);
	const outcome = failed ? "failed" : cancelled ? "cancelled" : (record.verdict ?? "ok");
	const reasons = (record.reasons ?? [])
		.slice(0, 6)
		.map((reason) => sanitizeBinaryOutput(stripAnsi(reason)).slice(0, 240));
	return createExecutionPreview({
		state: failed ? "failed" : "done",
		name: interfaceText().conversation.systemOne,
		subject: `${label} · ${outcome} · ${formatCompactDuration(record.durationMs)}`,
		...(reasons.length
			? {
					outputLabel: interfaceText().conversation.reasons,
					summary: interfaceText().conversation.reasonCount(reasons.length),
					body: reasons.map((reason) => theme.fg(failed ? "error" : SYSTEM_ONE_TONE, reason)),
				}
			: {}),
	});
}

/** Most tokens of one output that are looked up on disk: a path is recognised by existing, never by its shape. */
const MAX_PATH_LOOKUPS = 400;

interface OutputPaths {
	readonly cwd: string;
	/** Where a bare name in the output may live: the folder itself, then each existing folder the command named. */
	readonly bases: readonly string[];
	lookups: number;
}

/** The folders an output's names may be relative to: the working folder and the directories the command named. */
function outputPaths(cwd: string, command: string): OutputPaths {
	const bases = [cwd];
	for (const word of command.split(/[\s;|&()<>]+/)) {
		const candidate = word.replace(/^['"]|['"]$/g, "");
		if (!candidate || candidate.startsWith("-")) continue;
		const folder = isAbsolute(candidate) ? candidate : resolve(cwd, candidate);
		try {
			if (statSync(folder).isDirectory() && !bases.includes(folder)) bases.push(folder);
		} catch {
			// Not a folder the command named: it only means no extra base.
		}
	}
	return { cwd, bases: bases.slice(0, 4), lookups: 0 };
}

/** A path inside the working folder as `./path`, a path outside it absolute; folders end with `/`. */
function displayPath(paths: OutputPaths, absolute: string, isFolder: boolean): string {
	const rel = relative(paths.cwd, absolute);
	const shown = rel === "" ? "./" : rel.startsWith("..") || isAbsolute(rel) ? absolute : `./${rel}`;
	return isFolder && !shown.endsWith("/") ? `${shown}/` : shown;
}

/**
 * One output line in the main text color, with every word that names something that EXISTS on disk shown as a path
 * (`./src/app.ts`, `./packages/ai/`, with its `:line` kept) in the path tone, so a file stands out from plain text.
 */
function styleOutputLine(line: string, paths: OutputPaths | undefined): string {
	if (!paths) return theme.fg("text", line);
	return line
		.split(/(\s+)/)
		.map((token) => {
			if (!token.trim() || paths.lookups >= MAX_PATH_LOOKUPS) return theme.fg("text", token);
			const match = /^(.*?)((?::\d+){1,2})?$/.exec(token);
			const name = match?.[1] ?? token;
			const suffix = match?.[2] ?? "";
			if (!name || name.length > 512 || /^https?:\/\//.test(name)) return theme.fg("text", token);
			for (const base of paths.bases) {
				paths.lookups++;
				const absolute = isAbsolute(name) ? name : resolve(base, name);
				if (!existsSync(absolute)) {
					if (isAbsolute(name)) break;
					continue;
				}
				let isFolder = false;
				try {
					isFolder = statSync(absolute).isDirectory();
				} catch {
					// Vanished between the two calls: show it as a file.
				}
				return theme.fg("mdLink", `${displayPath(paths, absolute, isFolder)}${suffix}`);
			}
			return theme.fg("text", token);
		})
		.join("");
}

const PREVIEW_TOOLS = new Set(["edit", "write", "bash", "python", "shell", "execute"]);
const DELEGATE_DISPATCH_ACTIONS = new Set(["start", "follow_up", "send", "race", "slices"]);
const MAX_PREVIEW_BYTES = 16_384;
const MAX_PREVIEW_LINES = 40;
const MAX_SUBJECT_CHARS = 512;

function isDelegateDispatch(name: string, parameters: Record<string, unknown>): boolean {
	return (
		name === "delegate" &&
		(parameters.action === undefined || DELEGATE_DISPATCH_ACTIONS.has(String(parameters.action)))
	);
}

function codePreviewLine(parameters: Record<string, unknown>): string {
	if (typeof parameters.code !== "string") return "";
	const cleaned = sanitizeBinaryOutput(stripAnsi(parameters.code.slice(0, 2048))).replace(/\r/g, "");
	for (const rawLine of cleaned.split("\n")) {
		const trimmed = rawLine.trim();
		if (trimmed) return trimmed.slice(0, MAX_SUBJECT_CHARS);
	}
	return "";
}

function codeModeSubject(details: Record<string, unknown>, parameters: Record<string, unknown>): string {
	const codeMode = isRecordObject(details.codeMode) ? details.codeMode : undefined;
	const byTool = codeMode && isRecordObject(codeMode.byTool) ? codeMode.byTool : undefined;
	if (codeMode && byTool) {
		const orderedNames: string[] = [];
		const seen = new Set<string>();
		const pushName = (toolName: unknown): void => {
			if (typeof toolName !== "string" || !toolName || seen.has(toolName)) return;
			seen.add(toolName);
			orderedNames.push(toolName);
		};
		if (Array.isArray(codeMode.tools)) {
			for (const toolName of codeMode.tools) pushName(toolName);
		}
		for (const toolName of Object.keys(byTool)) pushName(toolName);

		const counts: string[] = [];
		for (const toolName of orderedNames) {
			const count = byTool[toolName];
			if (typeof count === "number" && Number.isFinite(count) && count > 0) {
				counts.push(count === 1 ? toolName : `${toolName}×${count}`);
			}
		}
		if (counts.length > 0) {
			const zeroSettledMutations = details.kind === "codemode_execute" && details.settledMutations === 0;
			const changedPaths =
				!zeroSettledMutations && Array.isArray(codeMode.changedPaths)
					? codeMode.changedPaths.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
					: [];
			const suffix = changedPaths.length
				? ` · ${changedPaths.slice(0, 3).join(", ")}${changedPaths.length > 3 ? ` +${changedPaths.length - 3}` : ""}`
				: "";
			return `${counts.join(", ")}${suffix}`;
		}
	}
	return codePreviewLine(parameters);
}

function extractCommandLine(parameters: Record<string, unknown>): string {
	return typeof parameters.command === "string" ? (parameters.command.split("\n", 1)[0] ?? "").trim() : "";
}

function previewSubject(
	name: string,
	parameters: Record<string, unknown>,
	details: Record<string, unknown>,
	path: string,
	command: string,
): string {
	const delegateSubject = name === "delegate" ? String(parameters.agentId ?? parameters.action ?? "start") : "";
	const raw =
		name === "execute"
			? codeModeSubject(details, parameters)
			: path || command || (name === "python" ? codePreviewLine(parameters) : "") || delegateSubject;
	return sanitizeBinaryOutput(stripAnsi(raw)).slice(0, MAX_SUBJECT_CHARS);
}

function collectTextBody(
	content: readonly { type: string; text?: string }[],
	mapText?: (text: string) => string | undefined,
): string {
	let body = "";
	for (const block of content) {
		if (body.length >= MAX_PREVIEW_BYTES) break;
		if (block.type === "text" && block.text) {
			const mapped = mapText?.(block.text);
			body += `${mapped ?? block.text.slice(0, MAX_PREVIEW_BYTES - body.length)}\n`;
		}
	}
	return body;
}

function boundPreviewBody(body: string): {
	readonly bounded: string;
	readonly sourceLines: readonly string[];
	readonly lineCount: number;
	readonly truncated: boolean;
} {
	const bounded = sanitizeBinaryOutput(stripAnsi(body.slice(0, MAX_PREVIEW_BYTES)))
		.replace(/\r/g, "")
		.split("\n", MAX_PREVIEW_LINES)
		.join("\n");
	const trimmedEnd = bounded.trim() ? bounded.trimEnd() : "";
	const sourceLines = trimmedEnd ? trimmedEnd.split("\n") : [];
	return {
		bounded,
		sourceLines,
		lineCount: sourceLines.length,
		truncated: body.length > bounded.length + 1,
	};
}

/** Live running preview shown in the Execution pane while a tool is still executing. */
export function createRunningWorkbenchToolPreview(
	name: string,
	args: unknown,
	partialResult?: PreviewResult,
	by?: PreviewAttribution,
	entryId?: string,
): ExecutionPreview | undefined {
	const parameters = isRecordObject(args) ? args : {};
	if (!PREVIEW_TOOLS.has(name) && !isDelegateDispatch(name, parameters)) return undefined;
	const text = interfaceText().conversation;
	const details = isRecordObject(partialResult?.details) ? partialResult.details : {};
	const path = typeof parameters.path === "string" ? parameters.path : "";
	const command = extractCommandLine(parameters);
	const subject = previewSubject(name, parameters, details, path, command);
	const attribution = by ? attributionText(by) : undefined;
	const { sourceLines, lineCount } = partialResult?.content?.length
		? boundPreviewBody(collectTextBody(partialResult.content))
		: { sourceLines: [], lineCount: 0 };
	const styled = sourceLines.map((line) => theme.fg("text", line));
	return createExecutionPreview(
		{
			state: "running",
			name,
			...(subject ? { subject } : {}),
			...(attribution ? { by: attribution } : {}),
			...(styled.length
				? {
						outputLabel: text.outputLabel(lineCount),
						body: styled,
						numbered: true,
						summary: text.lineCount(lineCount),
					}
				: {}),
		},
		entryId,
	);
}

/** Text-only effect projection; never expands the canonical action or hydrates routine read payloads. */
export function createWorkbenchToolPreview(
	name: string,
	args: unknown,
	result: PreviewResult,
	by?: PreviewAttribution,
	cwd?: string,
	entryId?: string,
): ExecutionPreview | undefined {
	const text = interfaceText().conversation;
	const parameters = isRecordObject(args) ? args : {};
	const failed = Boolean(result.isError);
	// A delegation dispatch is a receipt for the Execution pane; its reads and waits are not.
	const delegateDispatch = isDelegateDispatch(name, parameters);
	if (!failed && !delegateDispatch && !PREVIEW_TOOLS.has(name)) return undefined;
	const details = isRecordObject(result.details) ? result.details : {};
	const path = typeof parameters.path === "string" ? parameters.path : "";
	const command = extractCommandLine(parameters);
	let body = "";
	let diff = false;
	if (!failed && ["edit", "write"].includes(name) && typeof details.diff === "string") {
		body = details.diff;
		diff = true;
	} else if (!failed && name === "write" && typeof parameters.content === "string") {
		body = parameters.content
			.slice(0, MAX_PREVIEW_BYTES)
			.split("\n", MAX_PREVIEW_LINES)
			.map((line, index) => `+${index + 1} ${line}`)
			.join("\n");
		diff = true;
	} else {
		// A bounced call reads as the owner's sentence, never the JSON record written for the model.
		const bounced = failed ? toolFailureText(result.details) : undefined;
		body = bounced ? `${bounced}\n` : collectTextBody(result.content, failed ? harnessRecordText : undefined);
	}
	const { bounded, sourceLines, lineCount, truncated } = boundPreviewBody(body);
	let added = 0;
	let removed = 0;
	if (diff) {
		for (const line of bounded.split("\n")) {
			if (line.startsWith("+") && !line.startsWith("+++")) added++;
			else if (line.startsWith("-") && !line.startsWith("---")) removed++;
		}
	}
	// What the receipt is about: the file for an edit, the command for a shell, so the bar says what ran.
	const subject = previewSubject(name, parameters, details, path, command);
	const paths = diff || !cwd || name === "execute" ? undefined : outputPaths(cwd, command);
	const styledLines = diff
		? renderDiff(bounded, {
				highlightContent: (content) =>
					highlightCode(content, getLanguageFromPath(path), { plainColor: "text" }).join("\n"),
			}).split("\n")
		: sourceLines.map((line) => styleOutputLine(line, paths));
	const styled = [
		...(sourceLines.length ? styledLines : []),
		...(truncated ? [theme.fg("dim", text.fullResultInTranscript)] : []),
	];
	const attribution = by ? attributionText(by) : undefined;
	const summary = failed
		? text.errorCount(lineCount)
		: diff
			? text.diffSummary(added, removed)
			: text.lineCount(lineCount);
	const outputLabel = failed ? text.errorLabel : diff ? text.diffLabel(added, removed) : text.outputLabel(lineCount);
	return createExecutionPreview(
		{
			state: failed ? "failed" : "done",
			name,
			...(subject ? { subject } : {}),
			...(attribution ? { by: attribution } : {}),
			...(styled.length ? { outputLabel, body: styled, numbered: !diff, summary } : {}),
		},
		entryId,
	);
}

/** Whether tool details represent a background-handoff stub still running asynchronously. */
export function isRunningBackgroundHandoff(details: unknown): boolean {
	return (
		isRecordObject(details) &&
		details.status === "running" &&
		typeof details.taskId === "string" &&
		isRecordObject(details.piToolInvocation) &&
		details.piToolInvocation.execution === "running"
	);
}

/** Whether an `execute` batch touched zero mutations and ran only read-only tools. */
export function isReadOnlyExecuteBatch(details: unknown): boolean {
	if (!isRecordObject(details)) return false;
	if (details.kind === "codemode_execute" && details.readOnlyExecute === true && details.settledMutations === 0) {
		return true;
	}
	if (details.kind === "codemode_execute" && details.readOnlyExecute === false) return false;
	if (isRecordObject(details.codeMode) && details.codeMode.readOnly === false) return false;
	if (isRecordObject(details.codeMode) && details.codeMode.readOnly === true) {
		return !(typeof details.codeMode.settledMutations === "number" && details.codeMode.settledMutations > 0);
	}
	if (!isRecordObject(details.codeMode)) return false;
	const { settledMutations, tools } = details.codeMode;
	return Array.isArray(tools) && isReadOnlyCodeModeReport(tools, settledMutations);
}
