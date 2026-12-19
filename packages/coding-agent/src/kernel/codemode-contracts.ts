/** Pure L0 CodeMode constants, minimal AST contracts, and script-parser port for L2A consumers. */

// shortcut: re-exported from core/codemode/receipt.ts.
export const CODEMODE_SEARCH_TOOL_NAME = "search";
export const CODEMODE_EXECUTE_TOOL_NAME = "execute";
export const CODEMODE_PROMPT_TOOL_NAMES = [CODEMODE_SEARCH_TOOL_NAME, CODEMODE_EXECUTE_TOOL_NAME] as const;
export const CODEMODE_MUTATION_TOOL_NAMES: ReadonlySet<string> = new Set(["edit", "write"]);
export const MAX_CODEMODE_TRACE_LINES = 24;

export function isCodeModeTool(name: string): boolean {
	return CODEMODE_PROMPT_TOOL_NAMES.some((candidate) => candidate === name);
}

export function isCodeModeMutationTool(name: string): boolean {
	return CODEMODE_MUTATION_TOOL_NAMES.has(name);
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

export function codeModeMayHaveChanged(details: unknown): boolean {
	if (!isRecord(details)) return true;
	const marked = (row: Record<string, unknown>) =>
		(Array.isArray(row.tools) && row.tools.some((n) => typeof n === "string" && isCodeModeMutationTool(n))) ||
		(row.settledMutations !== undefined && row.settledMutations !== 0) ||
		(row.unsettledAfterAbort !== undefined && row.unsettledAfterAbort !== 0) ||
		(row.omittedChangedPaths !== undefined && row.omittedChangedPaths !== 0) ||
		(row.changedPaths !== undefined && (!Array.isArray(row.changedPaths) || row.changedPaths.length > 0));
	return marked(details) || (isRecord(details.codeMode) && marked(details.codeMode));
}

export function hasSuccessfulCodeModeChildren(details: unknown, child: string): boolean {
	if (!isRecord(details) || details.kind !== "codemode_execute" || details.tools !== undefined) return false;
	const report = details.codeMode;
	if (!isRecord(report) || report.verifiedChecks !== undefined) return false;
	const { tools, calls, byTool, outcomes, trace } = report;
	if (!Array.isArray(tools) || tools.length !== 1 || tools[0] !== child || codeModeMayHaveChanged(details))
		return false;
	if (!isPosInt(calls) || calls > MAX_CODEMODE_TRACE_LINES || !isRecord(byTool) || byTool[child] !== calls)
		return false;
	if (
		!isRecord(outcomes) ||
		outcomes.ok !== calls ||
		outcomes.error !== 0 ||
		outcomes.refused !== 0 ||
		outcomes.limit !== 0 ||
		outcomes.cancelled !== 0 ||
		!Array.isArray(trace) ||
		trace.length !== calls
	)
		return false;
	const seen = new Set<number>();
	for (const entry of trace) {
		if (
			!isRecord(entry) ||
			!isPosInt(entry.n) ||
			entry.n > calls ||
			seen.has(entry.n) ||
			entry.tool !== child ||
			entry.outcome !== "ok" ||
			entry.producer !== undefined
		)
			return false;
		seen.add(entry.n);
	}
	return true;
}

export interface CodeModeIdentifier {
	readonly type: "Identifier";
	readonly name: string;
}

export interface CodeModeIdentifierPattern {
	readonly type: "IdentifierPattern";
	readonly name: string;
}

export interface CodeModeLiteral {
	readonly type: "Literal";
	readonly value: string | number | boolean | null | undefined;
}

export interface CodeModeTemplateLiteral {
	readonly type: "TemplateLiteral";
	readonly quasis: readonly string[];
	readonly rawQuasis: readonly string[];
	readonly expressions: readonly CodeModeExpression[];
}

export interface CodeModeMemberExpression {
	readonly type: "MemberExpression";
	readonly object: CodeModeExpression;
	readonly property: string | CodeModeExpression;
	readonly computed: boolean;
	readonly optional: boolean;
}

export interface CodeModeTaggedTemplateExpression {
	readonly type: "TaggedTemplateExpression";
	readonly tag: CodeModeExpression;
	readonly quasi: CodeModeTemplateLiteral;
}

export interface CodeModeSpreadElement {
	readonly type: "SpreadElement";
	readonly argument: CodeModeExpression;
}

export interface CodeModeObjectProperty {
	readonly type: "ObjectProperty";
	readonly key: string | CodeModeExpression;
	readonly value: CodeModeExpression;
	readonly computed: boolean;
	readonly method: boolean;
}

export interface CodeModeObjectExpression {
	readonly type: "ObjectExpression";
	readonly properties: readonly (CodeModeObjectProperty | CodeModeSpreadElement)[];
}

export interface CodeModeCallExpression {
	readonly type: "CallExpression";
	readonly callee: CodeModeExpression;
	readonly arguments: readonly (CodeModeExpression | CodeModeSpreadElement)[];
	readonly optional: boolean;
}

export interface CodeModeAwaitExpression {
	readonly type: "AwaitExpression";
	readonly argument: CodeModeExpression;
}

export type CodeModeExpression =
	| CodeModeIdentifier
	| CodeModeLiteral
	| CodeModeTemplateLiteral
	| CodeModeTaggedTemplateExpression
	| CodeModeMemberExpression
	| CodeModeObjectExpression
	| CodeModeCallExpression
	| CodeModeAwaitExpression
	| { readonly type: string };

export interface CodeModeVariableDeclarator {
	readonly id: CodeModeIdentifierPattern | { readonly type: string };
	readonly init: CodeModeExpression | null;
}

export type CodeModeStatement =
	| { readonly type: "EmptyStatement" }
	| { readonly type: "ExpressionStatement"; readonly expression: CodeModeExpression }
	| { readonly type: "ReturnStatement"; readonly argument: CodeModeExpression | null }
	| {
			readonly type: "VariableDeclaration";
			readonly kind: "const" | "let" | "var";
			readonly declarations: readonly CodeModeVariableDeclarator[];
	  }
	| { readonly type: string };

export interface CodeModeProgram {
	readonly type: "Program";
	readonly body: readonly CodeModeStatement[];
}

export type CodeModeScriptParser = (code: string) => CodeModeProgram;

let registeredScriptParser: CodeModeScriptParser | undefined;

/** Wire the concrete CodeMode script parser (`core/codemode/parser.ts` `parseScript`) from composition/origin. */
export function registerCodeModeScriptParser(parser: CodeModeScriptParser): void {
	registeredScriptParser = parser;
}

/** Parse a CodeMode script through the registered L3 parser port. Fails loudly when unbound. */
export function parseCodeModeScript(code: string): CodeModeProgram {
	if (!registeredScriptParser) {
		throw new Error("CodeMode script parser port is not registered (bind core/codemode/parser.ts parseScript).");
	}
	return registeredScriptParser(code);
}
