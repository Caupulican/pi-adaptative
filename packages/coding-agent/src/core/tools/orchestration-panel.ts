import type { Component } from "@caupulican/pi-tui";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@caupulican/pi-tui";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { Theme, ThemeColor } from "../../presentation/theme-model.ts";
import { renderTitleBadge, type TitleBadgeStatus } from "../../presentation/tool-title.ts";
import type { GoalEvidenceKind, GoalEvidenceRef, Requirement } from "../goals/goal-state.ts";
import { isTrustedGoalEvidence } from "../goals/goal-state.ts";
import { interfaceText } from "../language/interface-text.ts";
import type { TaskStep } from "../tasks/task-state.ts";

export type OrchestrationRowStatus =
	| "pending"
	| "queued"
	| "running"
	| "in_progress"
	| "completed"
	| "succeeded"
	| "partial"
	| "blocked"
	| "failed"
	| "timeout"
	| "budget_exhausted"
	| "cancelled"
	| "canceled"
	| "reviewed"
	| "info";

/** The headings this build draws for itself: identities the code groups and compares rows by, never the words drawn. */
export const FIXED_SECTIONS = [
	"requirements",
	"evidence",
	"taskSteps",
	"checks",
	"peerFindings",
	"workers",
	"backgroundTools",
] as const;

export type FixedSectionId = (typeof FIXED_SECTIONS)[number];

const FIXED_SECTION_SET: ReadonlySet<string> = new Set(FIXED_SECTIONS);

/** Whether a row's heading is one of the fixed identities rather than words its producer owns. */
export function isFixedSection(section: string): section is FixedSectionId {
	return FIXED_SECTION_SET.has(section);
}

/** The words of a heading: the catalogue's for a fixed identity, the producer's own words otherwise. */
export function sectionHeading(section: string): string {
	return isFixedSection(section) ? interfaceText().inspector.heading[section] : section;
}

export interface OrchestrationPanelRow {
	status: OrchestrationRowStatus;
	label: string;
	/** The heading the row sits under: an identity the renderer groups rows by, drawn through `sectionHeading`. */
	section?: string;
	meta?: readonly string[];
	details?: readonly string[];
}

export interface OrchestrationPanelNotice {
	status: "info" | "success" | "warning" | "error";
	text: string;
}

export interface OrchestrationPanelModel {
	label: string;
	action?: string;
	status?: TitleBadgeStatus;
	summary?: readonly string[];
	rows?: readonly OrchestrationPanelRow[];
	notices?: readonly OrchestrationPanelNotice[];
	emptyText?: string;
	hiddenRowCount?: number;
	/** Full context shown beneath the title. Detailed inspector surfaces wrap this instead of truncating it. */
	description?: string;
	/** Preserve complete row/detail text across wrapped lines. Compact tool surfaces keep the legacy one-line form. */
	wrapRows?: boolean;
}

interface RowStyle {
	icon: string;
	color: ThemeColor;
	strike?: boolean;
	bold?: boolean;
}

const ROW_STYLES: Record<OrchestrationRowStatus, RowStyle> = {
	pending: { icon: "○", color: "muted" },
	queued: { icon: "◌", color: "warning" },
	running: { icon: "●", color: "accent", bold: true },
	in_progress: { icon: "●", color: "accent", bold: true },
	completed: { icon: "✓", color: "success", strike: true },
	succeeded: { icon: "✓", color: "success" },
	partial: { icon: "!", color: "warning" },
	blocked: { icon: "!", color: "warning", bold: true },
	failed: { icon: "×", color: "error", bold: true },
	timeout: { icon: "×", color: "warning" },
	budget_exhausted: { icon: "!", color: "warning" },
	cancelled: { icon: "–", color: "muted", strike: true },
	canceled: { icon: "–", color: "muted", strike: true },
	reviewed: { icon: "✓", color: "success" },
	info: { icon: "·", color: "muted" },
};

const NOTICE_STYLES: Record<OrchestrationPanelNotice["status"], { icon: string; color: ThemeColor }> = {
	info: { icon: "·", color: "muted" },
	success: { icon: "✓", color: "success" },
	warning: { icon: "!", color: "warning" },
	error: { icon: "×", color: "error" },
};

/** The owner's word for each evidence kind; the stored kind stays in the harness log. */
const EVIDENCE_KIND_WORDS: Readonly<Record<GoalEvidenceKind, string>> = {
	file: "file",
	test: "test run",
	tool: "tool result",
	user: "your input",
	finding: "finding",
	worker: "worker report",
	check: "check",
};

export function goalRequirementPanelRow(requirement: Requirement): OrchestrationPanelRow {
	harnessLog.debug("ui", "a requirement row was built", () => ({
		requirementId: requirement.id,
		boundLaneId: requirement.boundLaneId ?? null,
		dependencyIds: requirement.dependencies ?? [],
		evidenceIds: requirement.evidenceIds,
	}));
	const dependencyCount = requirement.dependencies?.length ?? 0;
	return {
		status:
			requirement.status === "satisfied" ? "completed" : requirement.status === "blocked" ? "blocked" : "pending",
		label: requirement.text,
		section: "requirements",
		meta: [
			requirement.evidenceIds.length > 0 ? `${requirement.evidenceIds.length} evidence` : undefined,
			requirement.boundLaneId ? "worker assigned" : undefined,
		].filter((value): value is string => value !== undefined),
		details: [
			requirement.blockedReason ? `blocked: ${requirement.blockedReason}` : undefined,
			dependencyCount ? `depends on ${dependencyCount} requirement${dependencyCount === 1 ? "" : "s"}` : undefined,
			requirement.evidenceIds.length ? `${requirement.evidenceIds.length} evidence linked` : undefined,
		].filter((value): value is string => value !== undefined),
	};
}

export function goalEvidencePanelRow(evidence: GoalEvidenceRef): OrchestrationPanelRow {
	const trusted = isTrustedGoalEvidence(evidence);
	harnessLog.debug("ui", "an evidence row was built", () => ({ evidenceId: evidence.id, kind: evidence.kind }));
	return {
		status: trusted ? (evidence.outcome ?? "reviewed") : "info",
		label: evidence.summary,
		section: "evidence",
		meta: [
			EVIDENCE_KIND_WORDS[evidence.kind],
			trusted ? "verified" : "unverified",
			evidence.outcome ? `operation ${evidence.outcome}` : undefined,
		].filter((value): value is string => value !== undefined),
		details: evidence.uri ? [`source: ${evidence.uri}`] : undefined,
	};
}

export function taskStepPanelRow(step: TaskStep): OrchestrationPanelRow {
	harnessLog.debug("ui", "a task step row was built", () => ({
		stepId: step.id,
		pipelineRunId: step.pipelineRunId ?? null,
		pipelineStageId: step.pipelineStageId ?? null,
	}));
	const meta = [
		step.priority === "high" ? "high priority" : undefined,
		step.owner ? `@${step.owner}` : undefined,
		step.requirementIds?.length
			? `${step.requirementIds.length} requirement${step.requirementIds.length === 1 ? "" : "s"}`
			: undefined,
		step.pipelineRunId && step.pipelineStageId ? "pipeline stage" : undefined,
		step.evidence.length ? `${step.evidence.length} evidence` : undefined,
	].filter((value): value is string => value !== undefined);
	const details = [
		...step.notes.slice(-2).map((note) => `note: ${note}`),
		...step.evidence.slice(-2).map((evidence) => `evidence: ${evidence}`),
	];
	return {
		status: step.status,
		label: step.status === "in_progress" ? (step.activeForm ?? step.content) : step.content,
		meta,
		details,
	};
}

function styledRowLabel(theme: Theme, text: string, style: RowStyle): string {
	let label = style.bold ? theme.bold(text) : text;
	if (style.strike) label = theme.strikethrough(label);
	return theme.fg(style.strike ? "dim" : "text", label);
}

function panelText(text: string, available: number, wrap?: boolean): string[] {
	const width = Math.max(4, available);
	return wrap ? wrapTextWithAnsi(text, width) : [truncateToWidth(text, width, "…")];
}

function renderRow(
	theme: Theme,
	row: OrchestrationPanelRow,
	width: number,
	expanded: boolean,
	wrap: boolean,
): string[] {
	const style = ROW_STYLES[row.status];
	const prefix = `  ${theme.fg(style.color, style.icon)} `;
	const continuationPrefix = " ".repeat(visibleWidth(prefix));
	const meta = row.meta?.filter(Boolean).join(" · ") ?? "";
	const suffix = meta ? `  ${theme.fg("dim", meta)}` : "";
	const labelLines = panelText(row.label, width - visibleWidth(prefix) - visibleWidth(suffix), wrap);
	const firstLabel = labelLines[0] ?? "";
	const lines = [`${prefix}${styledRowLabel(theme, firstLabel, style)}${suffix}`];
	for (const continuation of labelLines.slice(1)) {
		lines.push(`${continuationPrefix}${styledRowLabel(theme, continuation, style)}`);
	}
	if (expanded) {
		for (const detail of row.details ?? []) {
			for (const line of panelText(detail, width - 4, wrap)) lines.push(`    ${theme.fg("dim", line)}`);
		}
	}
	return lines;
}

/** Rows, empty text, overflow count and notices without the title badge; Workbench panes title themselves. */
export function renderOrchestrationPanelRows(
	theme: Theme,
	model: Pick<OrchestrationPanelModel, "rows" | "emptyText" | "hiddenRowCount" | "notices" | "wrapRows">,
	width: number,
	expanded = false,
): string[] {
	const safeWidth = Math.max(1, width);
	const lines: string[] = [];
	const rows = model.rows ?? [];
	if (rows.length > 0) {
		let section: string | undefined;
		for (const row of rows) {
			if (row.section && row.section !== section) {
				section = row.section;
				lines.push(`  ${theme.fg("muted", theme.bold(sectionHeading(row.section)))}`);
			}
			lines.push(...renderRow(theme, row, safeWidth, expanded, model.wrapRows === true));
		}
	} else if (model.emptyText) {
		lines.push(`  ${theme.fg("muted", model.emptyText)}`);
	}
	if ((model.hiddenRowCount ?? 0) > 0) {
		lines.push(`  ${theme.fg("dim", `… ${model.hiddenRowCount} more`)}`);
	}
	for (const notice of model.notices ?? []) {
		const style = NOTICE_STYLES[notice.status];
		lines.push(`  ${theme.fg(style.color, style.icon)} ${theme.fg("dim", notice.text)}`);
	}
	return lines.map((line) => truncateToWidth(line, safeWidth, ""));
}

export function renderOrchestrationPanelLines(
	theme: Theme,
	model: OrchestrationPanelModel,
	width: number,
	expanded = false,
): string[] {
	const safeWidth = Math.max(1, width);
	const title = renderTitleBadge(theme, {
		label: model.label,
		action: model.action,
		status: model.status ?? "info",
	});
	const summary = model.summary?.filter(Boolean).join(theme.fg("dim", " · ")) ?? "";
	const lines = [summary ? `${title}  ${theme.fg("dim", summary)}` : title];
	if (model.description) {
		for (const line of panelText(model.description, safeWidth - 2, model.wrapRows))
			lines.push(`  ${theme.fg("text", line)}`);
	}
	lines.push(...renderOrchestrationPanelRows(theme, model, safeWidth, expanded));
	return lines.map((line) => truncateToWidth(line, safeWidth, ""));
}

export class OrchestrationPanelComponent implements Component {
	private cachedWidth?: number;
	private cachedLines?: string[];
	private readonly theme: Theme;
	private readonly model: OrchestrationPanelModel;
	private readonly expanded: boolean;

	constructor(theme: Theme, model: OrchestrationPanelModel, expanded = false) {
		this.theme = theme;
		this.model = model;
		this.expanded = expanded;
	}

	render(width: number): string[] {
		if (this.cachedWidth === width && this.cachedLines) return this.cachedLines;
		this.cachedWidth = width;
		this.cachedLines = renderOrchestrationPanelLines(this.theme, this.model, width, this.expanded);
		return this.cachedLines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}

export function renderOrchestrationToolResult(
	theme: Theme,
	model: OrchestrationPanelModel,
	options: { isPartial: boolean; collapse: boolean; expanded: boolean },
): Component {
	if (options.isPartial || options.collapse) return emptyOrchestrationCall();
	return new OrchestrationPanelComponent(theme, model, options.expanded);
}

export function emptyOrchestrationCall(): Component {
	return {
		render: () => [],
		invalidate() {},
	};
}
