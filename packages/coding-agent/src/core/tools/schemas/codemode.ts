/**
 * TypeBox parameter schemas and tool detail types for the CodeMode `search` and `execute` tools.
 */

import { type Static, Type } from "typebox";
import {
	DEFAULT_CODEMODE_MAX_CALLS,
	DEFAULT_CODEMODE_TIMEOUT_SECONDS,
	MAX_CODEMODE_CALLS,
	MAX_CODEMODE_TIMEOUT_SECONDS,
	MAX_SCRIPT_BYTES,
} from "../../codemode/limits.ts";
import type { CodeModeReport } from "../../codemode/receipt.ts";

export const codeModeSearchSchema = Type.Object(
	{
		query: Type.Optional(
			Type.String({
				description: 'Capability keywords, or "select:name1,name2" for exact tool names.',
				maxLength: 500,
			}),
		),
		category: Type.Optional(
			Type.String({
				description: "Filter by tool category (e.g. files, git, shell, web, mcp, orchestration).",
				maxLength: 100,
			}),
		),
		namespace: Type.Optional(
			Type.String({
				description: "Filter by tool namespace (e.g. core, mcp_github).",
				maxLength: 100,
			}),
		),
		limit: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: 50,
				description: "Maximum matching tools to return (default 20, max 50).",
			}),
		),
		detail: Type.Optional(
			Type.Union([Type.Literal("compact"), Type.Literal("full")], {
				description: "Output detail level: compact (signatures + summaries) or full (includes JSON schemas).",
			}),
		),
	},
	{ additionalProperties: false },
);

export type CodeModeSearchInput = Static<typeof codeModeSearchSchema>;

export const codeModeExecuteSchema = Type.Object(
	{
		code: Type.String({
			minLength: 1,
			maxLength: MAX_SCRIPT_BYTES,
			description:
				"JavaScript script run in a confined VM with `tools` and `search`. Supports async/await, top-level await, and top-level `return <value>`. Every `tools.<name>(args)` returns `Promise<string>` (or rejects with ToolRefused / ToolFailed / ToolLimit / ToolCancelled).",
		}),
		timeout: Type.Optional(
			Type.Number({
				description: `Wall-clock timeout in seconds (default ${DEFAULT_CODEMODE_TIMEOUT_SECONDS}, max ${MAX_CODEMODE_TIMEOUT_SECONDS}).`,
			}),
		),
		maxCalls: Type.Optional(
			Type.Number({
				description: `Maximum nested tool calls allowed in this run (default ${DEFAULT_CODEMODE_MAX_CALLS}, max ${MAX_CODEMODE_CALLS}).`,
			}),
		),
	},
	{ additionalProperties: false },
);

export type CodeModeExecuteInput = Static<typeof codeModeExecuteSchema>;

export interface CodeModeToolDetails {
	readonly kind: "codemode_execute" | "codemode_search";
	readonly codeMode?: CodeModeReport;
	readonly steps?: number;
	readonly durationMs?: number;
	readonly logs?: readonly string[];
	readonly valuePreview?: string;
}
