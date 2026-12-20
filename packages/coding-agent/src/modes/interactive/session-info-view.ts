/**
 * `/session`: the block that reports what the session holds, its messages, its tokens, its cost and the model router's
 * state. It only reads the session and draws one block, so it stands apart from the flows that change the session.
 */

import type { AgentSession } from "../../core/agent-session.ts";
import { hasCostSummarySignal } from "../../core/cost/cost-summary.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import { theme } from "../../presentation/theme-model.ts";
import { presentInspectionReport } from "./components/inspection-overlay.ts";
import { appendReport, formatCacheBreaks, formatCostReport, type ReportRenderHost } from "./report-commands.ts";

export interface SessionInfoCommandHost extends ReportRenderHost {
	readonly session: {
		getSessionStats: () => ReturnType<AgentSession["getSessionStats"]>;
		getCostSummary: () => ReturnType<AgentSession["getCostSummary"]>;
		getModelRouterStatus: (formatLabel: (label: string) => string) => string;
	};
	readonly sessionManager: { getSessionName: () => string | undefined };
}

export function formatSessionInfo(host: Pick<SessionInfoCommandHost, "session" | "sessionManager">): string {
	const words = interfaceText().sessions.info;
	const stats = host.session.getSessionStats();
	const sessionName = host.sessionManager.getSessionName();
	const label = (word: string) => theme.fg("dim", word);

	const lines = [theme.bold(words.title), ""];
	if (sessionName) {
		lines.push(`${label(words.name)} ${sessionName}`);
	}
	lines.push(
		`${label(words.file)} ${stats.sessionFile ?? words.inMemory}`,
		`${label(words.id)} ${stats.sessionId}`,
		"",
		theme.bold(words.messages),
		`${label(words.user)} ${stats.userMessages}`,
		`${label(words.assistant)} ${stats.assistantMessages}`,
		`${label(words.toolCalls)} ${stats.toolCalls}`,
		`${label(words.toolResults)} ${stats.toolResults}`,
		`${label(words.total)} ${stats.totalMessages}`,
		"",
		theme.bold(words.tokens),
		`${label(words.input)} ${stats.tokens.input.toLocaleString()}`,
		`${label(words.output)} ${stats.tokens.output.toLocaleString()}`,
	);
	for (const field of ["cacheRead", "cacheWrite"] as const) {
		const tokens = stats.tokens[field];
		if (tokens > 0) lines.push(`${label(words[field])} ${tokens.toLocaleString()}`);
	}
	lines.push(`${label(words.total)} ${stats.tokens.total.toLocaleString()}`);
	const cacheBreaks = formatCacheBreaks(stats.cacheBreaks);
	if (cacheBreaks) lines.push(cacheBreaks);

	const costs = host.session.getCostSummary();
	const costLines = hasCostSummarySignal(costs)
		? ["", theme.bold(words.cost), formatCostReport(costs), "", theme.bold(words.modelRouter)]
		: ["", "", theme.bold(words.modelRouter)];
	return [...lines, ...costLines, host.session.getModelRouterStatus(label)].join("\n");
}

export function handleSessionCommand(host: SessionInfoCommandHost): void {
	presentInspectionReport(host.session, host.ui, "/session", formatSessionInfo(host), (body) =>
		appendReport(host, body),
	);
}
