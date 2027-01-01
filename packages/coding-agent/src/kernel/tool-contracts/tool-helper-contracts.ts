/** Pure Layer 0 tool constants, panel shapes, skill-audit token helpers, and batch binder shared across layers. Lifted verbatim from `core/tools/*` (which re-export them) so L2A/L2B/L3/L4 never import L5 upward. */

import { bindToolCallBatch } from "../tool-call-batch.ts";
import type { AgentToolCall } from "../types.ts";

export const DECISION_LEDGER_READ_TOOL_NAME = "decision_ledger_read";
export const MAX_DELEGATE_STATUS_OUTPUT_BYTES = 16 * 1024;
export const BUILTIN_TOOL_NAMES = [
	"search",
	"execute",
	"read",
	"bash",
	"python",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
	"repo_read",
	"skill_audit",
	"skillify",
	"extensionify",
	"artifact_retrieve",
	"decision_ledger_read",
	"tool_search",
	"webfetch",
	"web_search",
] as const;

export type ToolName = (typeof BUILTIN_TOOL_NAMES)[number];
export const allToolNames: ReadonlySet<ToolName> = new Set(BUILTIN_TOOL_NAMES);
export type TitleBadgeStatus =
	| "pending"
	| "running"
	| "success"
	| "warning"
	| "error"
	| "failed"
	| "failure"
	| "blocked"
	| "cancelled"
	| "persistent"
	| "idle"
	| "disabled"
	| "muted"
	| "info";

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

/** Immutable identity of the worker attempt represented by an operator row. */
export interface OrchestrationPanelWorkerTarget {
	readonly type: string;
	readonly laneId: string;
	readonly agentId?: string;
	readonly attemptId?: string;
}

export interface OrchestrationPanelRow {
	status: OrchestrationRowStatus;
	label: string;
	/** The heading the row sits under: an identity the renderer groups rows by, drawn through `sectionHeading`. */
	section?: string;
	meta?: readonly string[];
	details?: readonly string[];
	/** Host navigation metadata, never inferred from the label or rendered text. */
	workerTarget?: OrchestrationPanelWorkerTarget;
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

export const DEFAULT_BOUNDED_SKILL_AUDIT_LIMITS = Object.freeze({
	maxSkills: 256,
	maxComparisonPairs: 32_768,
	maxDraftFieldChars: 16_384,
});
export const DEFAULT_WORKER_SKILL_AUDIT_MAX_SKILLS = DEFAULT_BOUNDED_SKILL_AUDIT_LIMITS.maxSkills;
export const DEFAULT_WORKER_SKILL_AUDIT_MAX_COMPARISON_PAIRS = DEFAULT_BOUNDED_SKILL_AUDIT_LIMITS.maxComparisonPairs;
export const DEFAULT_WORKER_SKILL_AUDIT_MAX_DRAFT_FIELD_CHARS = DEFAULT_BOUNDED_SKILL_AUDIT_LIMITS.maxDraftFieldChars;

import { jaccardKeywords, tokenizeKeywords } from "../l2a-policy-ports.ts";

export { jaccardKeywords as jaccard, tokenizeKeywords as tokenize };

/** A bridge creates one binder per execution. Calls that reach it in one microtask share a cohort. */
export function createAssignBatchBinder() {
	let cohort: AgentToolCall[] | undefined;
	return (signal: AbortSignal, call: AgentToolCall): AbortSignal => {
		if (!cohort) {
			cohort = [];
			queueMicrotask(() => {
				cohort = undefined;
			});
		}
		cohort.push(call);
		return bindToolCallBatch(signal, cohort);
	};
}

export type GoalEvidenceOutcome = "succeeded" | "failed" | "canceled";
export type GoalToolEvidenceResolution =
	| { verified: true; toolCallId: string; outcome: GoalEvidenceOutcome; observation?: string }
	| { verified: false; reason: string };

export type GoalUserEvidenceResolution =
	| { verified: true; messageEntryId: string }
	| { verified: false; reason: string };
