/** Composes Code Mode tool surfaces, nested admission, and the operator-facing discovery contract. */

import type { NestedCallAdmitter } from "../../kernel/tool-contracts/nested-tool-call-contracts.ts";
import type { AgentTool } from "../../kernel/types.ts";
import { PEER_PLAN_GUIDANCE } from "../delegation/review-loop.ts";
import {
	type CodeModeExecuteToolOptions,
	createCodeModeExecuteToolDefinitionViaPort,
	createCodeModeSearchToolDefinitionViaPort,
} from "../execution/runtime-ports.ts";
import type { AdvisorSettings, CodeModeSettings } from "../settings/settings-schema.ts";
import {
	buildBoundedCodeModeIndex,
	CODEMODE_EXCLUDED_META_TOOLS,
	type CodeModeSourceTool,
	codeModeBatchQuery,
	resolveCodeModeToolByName,
} from "./catalog.ts";
import { CODEMODE_EXECUTE_TOOL_NAME, CODEMODE_PROMPT_TOOL_NAMES } from "./receipt.ts";

export function codeModeOptions(
	settings: CodeModeSettings,
	getTools: () => readonly AgentTool[],
	admit?: NestedCallAdmitter,
	getCwd?: () => string,
): CodeModeExecuteToolOptions {
	return {
		getTools,
		pureSurface: settings.surface !== "hybrid",
		...(getCwd ? { getCwd } : {}),
		getHost: () =>
			admit && {
				resolveTool: (name) => resolveCodeModeToolByName(getTools(), name),
				admit,
			},
	};
}

export function codeModeDefinition(name: "search" | "execute", options?: CodeModeExecuteToolOptions) {
	const input = options ?? { getTools: () => [], pureSurface: false };
	return name === "search"
		? createCodeModeSearchToolDefinitionViaPort(input.getTools)
		: createCodeModeExecuteToolDefinitionViaPort(input);
}

/** Worker scripts may compose granted leaf tools and attempt controls. Python is a direct-only worker tool. */
export function isWorkerCodeModeChild(name: string): boolean {
	return name !== "python" && !CODEMODE_EXCLUDED_META_TOOLS.has(name);
}

export function codeModePrompt(
	names: readonly string[],
	tools: readonly CodeModeSourceTool[],
	advisor?: AdvisorSettings,
	indexBudget = 700,
): string {
	const sections: string[] = [];
	if (CODEMODE_PROMPT_TOOL_NAMES.every((name) => names.includes(name))) {
		sections.push(
			`CODE MODE is your primary native tool interface. Batch exact names in one search with query "${codeModeBatchQuery(tools)}". Keywords must all match one tool. Submit JavaScript directly to execute using the call paths shown by search. Categories are filters. ` +
				// biome-ignore lint/suspicious/noTemplateCurlyInString: documents JavaScript template syntax inside String.raw
				"Batch independent reads, searches, and disjoint-file edits with Promise.allSettled(...) (uncaught Promise.all rejections cancel siblings; same-file mutations auto-serialize). Use shQuote(value) for shell arguments and String.raw`...` inside bash/regex arguments with backslashes (JavaScript still evaluates ${...} and ends at unescaped backticks there; do not escape as \\${ inside String.raw). Wrapping the entire script in a string executes no code. Typed results expose .data and retain their text behavior. Use tools.mapLimit(items, concurrency, fn) for bounded batches. YAML, diff, sha256, shQuote, btoa, and atob are pure local helpers. Return a concise value or log the values you need. Catch ToolRefused, ToolFailed and ToolLimit.",
		);
		const index = buildBoundedCodeModeIndex(tools, indexBudget);
		if (index) sections.push(index);
	}
	if (names.includes("peer") && advisor?.enabled !== false) {
		const call = names.includes(CODEMODE_EXECUTE_TOOL_NAME)
			? 'await tools.peer({action:"consult"})'
			: 'peer({action:"consult"})';
		sections.push(
			`Advisor/peer configured: ${advisor?.model ?? "Agent chooses"}${advisor?.thinkingLevel ? ` [${advisor.thinkingLevel}]` : ""}. Use ${call} for general advice on a redacted excerpt of active work. ${PEER_PLAN_GUIDANCE} Use review with explicit evidence for delivery. New calls incur usage.`,
		);
	}
	return sections.join("\n");
}

export function advisorBadge(advisor: AdvisorSettings | undefined) {
	if (!advisor?.model || advisor.enabled === false) return undefined;
	return {
		value: "peer",
		tone: "muted" as const,
	};
}
