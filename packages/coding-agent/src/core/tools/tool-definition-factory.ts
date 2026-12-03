import { codeModeDefinition } from "../codemode/wiring.ts";
import { type ArtifactRetrieveToolOptions, createArtifactRetrieveToolDefinition } from "./artifact-retrieve.ts";
import { type BashToolOptions, createBashToolDefinition } from "./bash.ts";
import type { CodeModeExecuteToolOptions } from "./codemode.ts";
import { createDecisionLedgerReadToolDefinition, type DecisionLedgerReadToolOptions } from "./decision-ledger-read.ts";
import { createEditToolDefinition, type EditToolOptions } from "./edit.ts";
import {
	createExtensionifyToolDefinitionWithRuntime,
	type ExtensionifyRuntimeOptions,
} from "./extensionify-runtime.ts";
import { createFindToolDefinition, type FindToolOptions } from "./find.ts";
import { createGrepToolDefinition, type GrepToolOptions } from "./grep.ts";
import { createLsToolDefinition, type LsToolOptions } from "./ls.ts";
import { createPythonToolDefinition, type PythonToolOptions } from "./python.ts";
import { createReadToolDefinition, type ReadToolOptions } from "./read.ts";
import { createRepoReadToolDefinition, type RepoReadToolOptions } from "./repo-read.ts";
import { createSkillAuditToolDefinition, type SkillAuditToolOptions } from "./skill-audit.ts";
import { createSkillifyToolDefinition, type SkillifyToolOptions } from "./skillify.ts";
import { createToolSchemaSearchDefinition } from "./tool_search.ts";
import { createWebSearchToolDefinition, type WebSearchOptions } from "./web-search.ts";
import { createWebFetchToolDefinition, type WebFetchOptions } from "./webfetch.ts";
import { createWriteToolDefinition, type WriteToolOptions } from "./write.ts";

// ToolDefinition callbacks are contravariant in their schema-derived parameter type. A registry
// intentionally stores heterogeneous schemas, so this boundary must erase those two type axes.
export type ToolDef = ToolDefinition<any, any>;
export type ToolName =
	| "search"
	| "execute"
	| "read"
	| "bash"
	| "python"
	| "edit"
	| "write"
	| "grep"
	| "find"
	| "ls"
	| "repo_read"
	| "skill_audit"
	| "skillify"
	| "extensionify"
	| "artifact_retrieve"
	| "decision_ledger_read"
	| "tool_search"
	| "webfetch"
	| "web_search";

export const allToolNames: ReadonlySet<ToolName> = new Set([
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
]);

export interface ToolDefinitionOptions {
	codemode?: CodeModeExecuteToolOptions;
	read?: ReadToolOptions;
	bash?: BashToolOptions;
	python?: PythonToolOptions;
	write?: WriteToolOptions;
	edit?: EditToolOptions;
	grep?: GrepToolOptions;
	find?: FindToolOptions;
	ls?: LsToolOptions;
	repo_read?: RepoReadToolOptions;
	skill_audit?: SkillAuditToolOptions;
	skillify?: SkillifyToolOptions;
	extensionify: ExtensionifyRuntimeOptions;
	artifact_retrieve?: ArtifactRetrieveToolOptions;
	decision_ledger_read?: DecisionLedgerReadToolOptions;
	webfetch?: WebFetchOptions;
	web_search?: WebSearchOptions;
}

export function createToolDefinitionWithRuntime(
	toolName: ToolName,
	cwd: string,
	options: ToolDefinitionOptions,
): ToolDef {
	switch (toolName) {
		case "search":
		case "execute":
			return codeModeDefinition(toolName, options.codemode);
		case "read":
			return createReadToolDefinition(cwd, options.read);
		case "bash":
			return createBashToolDefinition(cwd, options.bash);
		case "python":
			return createPythonToolDefinition(cwd, options.python);
		case "edit":
			return createEditToolDefinition(cwd, options.edit);
		case "write":
			return createWriteToolDefinition(cwd, options.write);
		case "grep":
			return createGrepToolDefinition(cwd, options.grep);
		case "find":
			return createFindToolDefinition(cwd, options.find);
		case "ls":
			return createLsToolDefinition(cwd, options.ls);
		case "repo_read":
			return createRepoReadToolDefinition(cwd, options.repo_read);
		case "skill_audit":
			return createSkillAuditToolDefinition(cwd, options.skill_audit);
		case "skillify":
			return createSkillifyToolDefinition(cwd, options.skillify);
		case "extensionify":
			return createExtensionifyToolDefinitionWithRuntime(cwd, options.extensionify);
		case "artifact_retrieve":
			return createArtifactRetrieveToolDefinition(cwd, options.artifact_retrieve);
		case "decision_ledger_read":
			return createDecisionLedgerReadToolDefinition(cwd, options.decision_ledger_read);
		case "tool_search":
			return createToolSchemaSearchDefinition();
		case "web_search":
			return createWebSearchToolDefinition(options.web_search);
		case "webfetch":
			return createWebFetchToolDefinition(cwd, options.webfetch);
	}
}

import type { ToolDefinition } from "../extensions/types.ts";
