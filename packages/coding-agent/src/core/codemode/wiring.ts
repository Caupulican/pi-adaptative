/** Composes Code Mode tool surfaces, nested admission, and the operator-facing discovery contract. */
import type { AgentTool } from "../../kernel/types.ts";
import type { AdvisorSettings, CodeModeSettings } from "../settings/settings-schema.ts";
import {
	type CodeModeExecuteToolOptions,
	createCodeModeExecuteToolDefinition,
	createCodeModeSearchToolDefinition,
} from "../tools/codemode.ts";
import type { NestedCallAdmitter } from "../tools/nested-tool-call.ts";
import { buildCodeModePromptIndex, CODEMODE_EXCLUDED_META_TOOLS, type CodeModeSourceTool } from "./catalog.ts";
import { CODEMODE_PROMPT_TOOL_NAMES } from "./receipt.ts";

const toolIndexCache = new WeakMap<readonly AgentTool[], Map<string, number>>();

function resolveToolByName(tools: readonly AgentTool[], name: string): AgentTool | undefined {
	const indexMap = toolIndexCache.get(tools);
	if (indexMap) {
		const slot = indexMap.get(name);
		if (slot !== undefined && slot < tools.length && tools[slot]?.name === name) {
			return tools[slot];
		}
	}
	const rebuilt = new Map<string, number>();
	for (let i = 0; i < tools.length; i++) {
		const tool = tools[i];
		if (tool && !rebuilt.has(tool.name)) rebuilt.set(tool.name, i);
	}
	toolIndexCache.set(tools, rebuilt);
	const slot = rebuilt.get(name);
	return slot !== undefined ? tools[slot] : undefined;
}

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
				resolveTool: (name) => resolveToolByName(getTools(), name),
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
			"CODE MODE is your primary native tool interface. Use search by query, category or namespace for exact TypeScript signatures. Use execute for async JS/TS calling tools.name(args) or tools.ns.name(args). Batch independent reads, searches, and disjoint-file edits with Promise.all or Promise.allSettled (same-file mutations auto-serialize). Return a concise value or log the values you need. Catch ToolRefused, ToolFailed and ToolLimit.",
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
		sections.push(
			`Advisor/peer configured: ${advisor?.model ?? "Agent chooses"}${advisor?.thinkingLevel ? ` [${advisor.thinkingLevel}]` : ""}. Consult peer before committing to a difficult plan or complex delivery.`,
		);
	}
	return sections.join("\n");
}

export function advisorBadge(advisor: AdvisorSettings | undefined, lead?: { id: string }) {
	if (!advisor?.model || advisor.enabled === false) return undefined;
	// Match peer-review independence rules: identical model IDs across providers are still ineligible.
	const modelId = advisor.model.slice(advisor.model.indexOf("/") + 1);
	return {
		value: "peer",
		tone: modelId === lead?.id ? ("warning" as const) : ("muted" as const),
	};
}
