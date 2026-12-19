/**
 * Wraps an agent tool so harness path-alias tokens in its arguments are expanded, and alias ids the harness never minted are rejected before execution.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { CODEMODE_EXECUTE_TOOL_NAME } from "../../kernel/codemode-contracts.ts";
import type { AgentTool } from "../../kernel/index.ts";
import { wrapToolExecution } from "../../kernel/tool-contracts/tool-execution-wrapper.ts";
import { collectUnknownAliasTokensInPathParams, expandParams, type PathAliasTable } from "./path-alias-table.ts";

const MAX_REPORTED_UNKNOWN_TOKENS = 3;

export const PATH_ALIAS_EXPANDER_SYMBOL = Symbol.for("@caupulican/pi-coding-agent/path-alias-expander");

export interface PathAliasExpandableTool {
	[PATH_ALIAS_EXPANDER_SYMBOL]?: (params: Record<string, unknown>) => Record<string, unknown>;
}

/**
 * Reject alias ids the harness never minted, before the tool runs.
 *
 * An unminted `p/...` token survives expansion untouched and reaches the tool as a literal
 * relative path, where it fails with `ENOENT ... /p/<name>` — an error that describes a `p/`
 * directory the project does not have instead of naming the mistake, costing the model a turn to
 * misdiagnose. A token that DOES name something on disk is a real file under a literal `p/` tree
 * and must pass through untouched (the same case `isIdTaken` protects at mint time).
 */
function assertNoUnmintedAliases(table: PathAliasTable, params: unknown, cwd: string): void {
	const unknown = collectUnknownAliasTokensInPathParams(table, params).filter(
		(token) => !existsSync(resolve(cwd, token)),
	);
	if (unknown.length === 0) return;
	const [first, ...rest] = unknown;
	const also = rest.length > 0 ? ` Also unminted: ${rest.slice(0, MAX_REPORTED_UNKNOWN_TOKENS - 1).join(", ")}.` : "";
	throw new Error(
		`Unminted path alias ${JSON.stringify(first)}: not in the PATH ALIASES legend and no such file exists. ` +
			`Never invent p/ tokens — use the literal path or an id from the legend.${also}`,
	);
}

/** Expand harness P# tokens in tool args without wrapping the same AgentTool twice. */
export function wrapToolWithPathAliasExpansion(
	tool: AgentTool,
	getTable: () => PathAliasTable,
	wrapped: WeakSet<AgentTool>,
	getCwd: () => string,
): AgentTool {
	// Never text-expand path aliases inside JS `execute` code: nested tools already expand structured arguments.
	if (wrapped.has(tool) || tool.name === CODEMODE_EXECUTE_TOOL_NAME) return tool;
	const prepareArguments = tool.prepareArguments?.bind(tool);
	const expandAliasParams = (params: Record<string, unknown>): Record<string, unknown> =>
		expandParams(getTable(), params, true) as Record<string, unknown>;
	const next = wrapToolExecution(tool, (executor, context) => ({
		...executor,
		[PATH_ALIAS_EXPANDER_SYMBOL]: expandAliasParams,
		// Arguments are prepared before any directory is admitted and executed inside one: the only
		// spelling that means the same file in both places is absolute under the legend root.
		prepareArguments: (args) => {
			const expanded = expandParams(getTable(), args, true);
			return prepareArguments ? prepareArguments(expanded) : expanded;
		},
		execute: (toolCallId, params, signal, onUpdate) => {
			const table = getTable();
			assertNoUnmintedAliases(table, params, context?.cwd ?? getCwd());
			return executor.execute(toolCallId, expandParams(table, params, true) as typeof params, signal, onUpdate);
		},
	}));
	(next as AgentTool & PathAliasExpandableTool)[PATH_ALIAS_EXPANDER_SYMBOL] = expandAliasParams;
	// Only a descriptor that actually owns expansion is wrapped. The registry may reactivate
	// the original descriptor repeatedly; marking that original would bypass expansion later.
	wrapped.add(next);
	return next;
}
