/** Composes Code Mode tool surfaces, nested admission, and the operator-facing discovery contract. */
import type { AgentTool } from "../../kernel/types.ts";
import { PEER_PLAN_GUIDANCE } from "../delegation/review-loop.ts";
import type { AdvisorSettings, CodeModeSettings } from "../settings/settings-schema.ts";
import {
	type CodeModeExecuteToolOptions,
	createCodeModeExecuteToolDefinition,
	createCodeModeSearchToolDefinition,
} from "../tools/codemode.ts";
import type { NestedCallAdmitter } from "../tools/nested-tool-call.ts";
import {
	buildCodeModePromptIndex,
	CODEMODE_EXCLUDED_META_TOOLS,
	type CodeModeSourceTool,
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
		? createCodeModeSearchToolDefinition(input.getTools)
		: createCodeModeExecuteToolDefinition(input);
}

export function isCodeModeTool(name: string) {
	return CODEMODE_PROMPT_TOOL_NAMES.some((candidate) => candidate === name);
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
			"CODE MODE is your primary native tool interface. Use search by query, category or namespace for exact TypeScript signatures. Submit JavaScript directly to execute, calling tools.name(args) or tools.ns.name(args). Batch independent reads, searches, and disjoint-file edits with Promise.allSettled(...) (uncaught Promise.all rejections cancel siblings; same-file mutations auto-serialize). Use String.raw`...` inside bash/regex arguments that contain backslashes. Wrapping the entire script in a string executes no code. Typed results expose .data and retain their text behavior. Use tools.mapLimit(items, concurrency, fn) for bounded batches. YAML, diff, and sha256 are pure local helpers. Return a concise value or log the values you need. Catch ToolRefused, ToolFailed and ToolLimit.",
		);
		let index = "";
		for (const line of buildCodeModePromptIndex(tools).split("\n")) {
			if (!line) continue;
			const nextLen = index.length + line.length + 1;
			if (nextLen <= indexBudget) {
				index += `${line}\n`;
				continue;
			}
			const remaining = indexBudget - index.length - 1;
			if (remaining >= 24) {
				index += `${line.slice(0, remaining - 1).trimEnd()}…\n`;
			}
			break;
		}
		if (index.trim()) sections.push(index.trimEnd());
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
