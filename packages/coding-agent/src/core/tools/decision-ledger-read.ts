/**
 * `decision_ledger_read`: the bounded read surface over the decision ledger, for the root and
 * System One only. It answers where decisions went wrong and what to improve from the recorded
 * facts — stage transitions with their times and loops, and every Jev evaluation with its verdict —
 * and can replay a past session's graph from the same rows. Never exposed to workers.
 */

import { type Static, Type } from "typebox";
import type { AgentTool } from "../../kernel/index.ts";
import { DECISION_LEDGER_READ_TOOL_NAME } from "../../kernel/tool-contracts/tool-helper-contracts.ts";
import type { Theme } from "../../presentation/theme-model.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import type { DecisionLedgerStore, SemanticEvaluationLedgerRow } from "../operator-projection/decision-ledger-store.ts";
import type { DecisionStageStoredEntry } from "../operator-projection/decision-stage-log.ts";
import { formatCompactDuration } from "../util/format-duration.ts";
import { renderBoundedTextResult, renderTextComponent } from "./render-utils.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

export { DECISION_LEDGER_READ_TOOL_NAME };

const MAX_EVALUATIONS = 50;
const DEFAULT_EVALUATIONS = 20;
const MAX_SESSIONS = 20;

const decisionLedgerReadSchema = Type.Object({
	action: Type.Union(
		[
			Type.Literal("sessions"),
			Type.Literal("stages"),
			Type.Literal("evaluations"),
			Type.Literal("failures"),
			Type.Literal("replay"),
		],
		{
			description:
				"'sessions': recorded sessions in this working directory, newest first. 'stages': a session's stage transitions (default: this session). 'evaluations': recent System One evaluations with verdicts and reasons. 'failures': failed or unavailable evaluations, even when newer successes fill the recent results. 'replay': stages and evaluations together, as recorded.",
		},
	),
	sessionId: Type.Optional(
		Type.String({ description: "Session to read; defaults to the current session. Ids come from 'sessions'." }),
	),
	limit: Type.Optional(
		Type.Number({
			description: `Evaluations to return for 'evaluations'/'failures'/'replay' (default ${DEFAULT_EVALUATIONS}, max ${MAX_EVALUATIONS}).`,
		}),
	),
});

export type DecisionLedgerReadToolInput = Static<typeof decisionLedgerReadSchema>;

export interface DecisionLedgerReadToolDetails {
	action: DecisionLedgerReadToolInput["action"];
	sessionId?: string;
	rows: number;
	available: boolean;
}

export interface DecisionLedgerReadToolOptions {
	/** The session's ledger, opened lazily; absent (or throwing) the tool reports unavailable. */
	getLedger?: () => DecisionLedgerStore | undefined;
	getSessionId?: () => string;
	getCwd?: () => string;
}

function formatTime(ms: number): string {
	return new Date(ms).toISOString();
}

function formatDuration(ms: number): string {
	return ms < 1000 ? `${ms}ms` : formatCompactDuration(ms);
}

export function formatStageRows(entries: readonly DecisionStageStoredEntry[], nowMs: number): string {
	if (!entries.length) return "no stage transitions recorded";
	return entries
		.map((entry) => {
			const ended = entry.endedAt ?? nowMs;
			const open = entry.endedAt === undefined ? " (open)" : "";
			const reason = entry.reasonCode ? ` reason=${entry.reasonCode}` : "";
			const note = entry.note ? ` note=${entry.note}` : "";
			return `${formatTime(entry.enteredAt)} ${entry.stage} ${formatDuration(Math.max(0, ended - entry.enteredAt))} loop=${entry.loop} objective=${entry.objectiveId}${reason}${note}${open}`;
		})
		.join("\n");
}

export function formatEvaluationRows(rows: readonly SemanticEvaluationLedgerRow[]): string {
	if (!rows.length) return "no evaluations recorded";
	return rows
		.map((row) => {
			const outcome = row.outcome ?? "in flight";
			const verdict = row.verdict ? ` verdict=${row.verdict}` : "";
			const duration =
				row.endedAt !== undefined ? ` ${formatDuration(Math.max(0, row.endedAt - row.startedAt))}` : "";
			const model = row.model ? ` model=${row.provider ? `${row.provider}/` : ""}${row.model}` : "";
			const certificate = row.certificateId ? ` certificate=${row.certificateId}` : "";
			const usage = row.usageRefs?.map((ref) => `${ref.reportId}#${ref.attempt}`).join(",");
			const consequence = row.consequence ? ` consequence=${row.consequence}` : "";
			const reasons = row.reasons?.length ? `\n  ${row.reasons.join("\n  ")}` : "";
			return `${formatTime(row.startedAt)} ${row.label} [${row.programId}] ${outcome}${verdict}${duration}${model}${consequence}${certificate}${usage ? ` usage=${usage}` : ""}${reasons}`;
		})
		.join("\n");
}

function formatCall(args: { action?: string; sessionId?: string } | undefined, theme: Theme): string {
	const action = args?.action ?? "?";
	const session = args?.sessionId ? theme.fg("muted", ` ${args.sessionId}`) : "";
	return `${theme.fg("toolTitle", theme.bold(DECISION_LEDGER_READ_TOOL_NAME))} ${theme.fg("accent", action)}${session}`;
}

export function createDecisionLedgerReadToolDefinition(
	_cwd: string,
	options?: DecisionLedgerReadToolOptions,
): ToolDefinition<typeof decisionLedgerReadSchema, DecisionLedgerReadToolDetails | undefined> {
	return {
		name: DECISION_LEDGER_READ_TOOL_NAME,
		label: DECISION_LEDGER_READ_TOOL_NAME,
		readOnly: true,
		description:
			"Read the decision ledger: stage transitions (understand, plan, build, dispatch, observe, verify, clarify, repair, deliver, done) with times and loops, and System One evaluations with verdicts and reasons, for this session or a recorded one.",
		promptSnippet: "Read the decision ledger",
		parameters: decisionLedgerReadSchema,
		async execute(_toolCallId, { action, sessionId, limit }: DecisionLedgerReadToolInput) {
			let ledger: DecisionLedgerStore | undefined;
			try {
				ledger = options?.getLedger?.();
			} catch {
				ledger = undefined;
			}
			if (!ledger) {
				return {
					content: [{ type: "text", text: "The decision ledger is unavailable in this session." }],
					details: { action, rows: 0, available: false },
				};
			}
			const target = sessionId ?? options?.getSessionId?.() ?? "";
			const bounded = Math.max(1, Math.min(MAX_EVALUATIONS, Math.floor(limit ?? DEFAULT_EVALUATIONS)));
			const nowMs = Date.now();
			if (action === "sessions") {
				const cwd = options?.getCwd?.() ?? _cwd;
				const sessions = ledger.listSessions(cwd, MAX_SESSIONS);
				const text = sessions.length
					? sessions
							.map(
								(session) =>
									`${session.sessionId} first=${formatTime(session.firstAt)} last=${formatTime(session.lastAt)} stages=${session.stageEntries} evaluations=${session.evaluations}`,
							)
							.join("\n")
					: `no sessions recorded for ${cwd}`;
				return { content: [{ type: "text", text }], details: { action, rows: sessions.length, available: true } };
			}
			if (!target) {
				return {
					content: [{ type: "text", text: "No session id: pass sessionId or run inside a session." }],
					details: { action, rows: 0, available: true },
				};
			}
			const evaluationsOnly = action === "evaluations" || action === "failures";
			const stages = evaluationsOnly ? [] : ledger.loadStages(target);
			const evaluations =
				action === "stages"
					? []
					: ledger
							.recentSemanticEvaluations(target, bounded, action === "failures" ? "failed" : undefined)
							.reverse();
			const sections: string[] = [];
			if (!evaluationsOnly) sections.push(`stages (${stages.length})\n${formatStageRows(stages, nowMs)}`);
			if (action !== "stages")
				sections.push(`evaluations (${evaluations.length})\n${formatEvaluationRows(evaluations)}`);
			return {
				content: [{ type: "text", text: `session ${target}\n${sections.join("\n\n")}` }],
				details: { action, sessionId: target, rows: stages.length + evaluations.length, available: true },
			};
		},
		renderCall(args, theme, context) {
			return renderTextComponent(context.lastComponent, formatCall(args, theme));
		},
		renderResult(result, renderOptions, theme, context) {
			return renderBoundedTextResult(result, renderOptions.expanded, theme, context.lastComponent, 24);
		},
	};
}

export function createDecisionLedgerReadTool(
	cwd: string,
	options?: DecisionLedgerReadToolOptions,
): AgentTool<typeof decisionLedgerReadSchema> {
	return wrapToolDefinition(createDecisionLedgerReadToolDefinition(cwd, options));
}
