export {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatMiddleOmissionMarker,
	formatSize,
	type TruncationOptions,
	type TruncationResult,
	truncateHead,
	truncateKnownHeadTail,
	truncateLine,
	truncateMiddle,
	truncateTail,
} from "../../kernel/node.ts";
export type {
	LsOperations,
	LsToolDetails,
	LsToolInput,
} from "../../kernel/tool-contracts/ls.ts";
export type {
	WriteOperations,
	WriteToolDetails,
	WriteToolInput,
} from "../../kernel/tool-contracts/write.ts";
export { withFileMutationQueue } from "../util/file-mutation-queue.ts";
export {
	type ArtifactRetrieveToolDetails,
	type ArtifactRetrieveToolInput,
	type ArtifactRetrieveToolOptions,
	createArtifactRetrieveTool,
	createArtifactRetrieveToolDefinition,
} from "./artifact-retrieve.ts";
export {
	type BashSpawnContext,
	type BashSpawnHook,
	type BashToolOptions,
	createBashTool,
	createBashToolDefinition,
	createLocalBashOperations,
	createLocalPlatformShellOperations,
	createLocalPowerShellOperations,
} from "./bash.ts";
export {
	CONTEXT_SCOUT_GUIDANCE,
	type ContextScoutToolDependencies,
	type ContextScoutToolDetails,
	type ContextScoutToolInput,
	createContextScoutToolDefinition,
	formatScoutResult,
} from "./context-scout.ts";
export {
	createDecisionLedgerReadTool,
	createDecisionLedgerReadToolDefinition,
	DECISION_LEDGER_READ_TOOL_NAME,
	type DecisionLedgerReadToolDetails,
	type DecisionLedgerReadToolInput,
	type DecisionLedgerReadToolOptions,
} from "./decision-ledger-read.ts";
export {
	createEditTool,
	createEditToolDefinition,
	type EditToolOptions,
	localEditOperations,
} from "./edit.ts";
export {
	createExtensionifyTool,
	createExtensionifyToolDefinition,
	type ExtensionifyInput,
	type ExtensionifyReport,
	type ExtensionifyToolDetails,
	type ExtensionifyToolOptions,
} from "./extensionify.ts";
export {
	createFileFailureRecoveryAuthority,
	type FileFailureRecoveryAuthority,
} from "./file-failure-recovery.ts";
export {
	type FileContentReference,
	FileMutationIntentController,
	type FileMutationIntentControllerOptions,
	type FileMutationIntentOperations,
	type FileMutationKind,
	type FileMutationLease,
	type FileMutationPayloadReference,
	FileMutationPreflightError,
	type FileMutationPreflightFailureReason,
	type FilePathIdentity,
	type FilePathInspection,
	localFileMutationIntentOperations,
	normalizeFilePathIdentity,
	type OpenEditFileInspection,
} from "./file-mutation-intent.ts";
export {
	createFindTool,
	createFindToolDefinition,
	type FindToolOptions,
} from "./find.ts";
export {
	createGrepTool,
	createGrepToolDefinition,
	type GrepToolOptions,
} from "./grep.ts";
export {
	createLsTool,
	createLsToolDefinition,
	type LsToolOptions,
} from "./ls.ts";
export {
	createPythonTool,
	createPythonToolDefinition,
	type PythonToolOptions,
	resolvePythonToolPath,
} from "./python.ts";
export {
	createReadTool,
	createReadToolDefinition,
	type ReadOperations,
	type ReadToolOptions,
} from "./read.ts";
export {
	createRepoReadTool,
	createRepoReadToolDefinition,
	REPO_READ_ACTIONS,
	type RepoReadAction,
	type RepoReadToolDetails,
	type RepoReadToolInput,
	type RepoReadToolOptions,
} from "./repo-read.ts";
export type { BashOperations, BashResult, BashToolDetails, BashToolInput } from "./schemas/bash.ts";
export type {
	EditOperations,
	EditToolDetails,
	EditToolInput,
	OpenEditFile,
} from "./schemas/edit.ts";
export type {
	FindOperations,
	FindToolDetails,
	FindToolInput,
} from "./schemas/find.ts";
export type {
	GrepOperations,
	GrepToolDetails,
	GrepToolInput,
} from "./schemas/grep.ts";
export {
	DEFAULT_PYTHON_TIMEOUT_SECONDS,
	MAX_PYTHON_OUTPUT_BYTES,
	MAX_PYTHON_TIMEOUT_SECONDS,
	type PythonExecutionRequest,
	type PythonExecutionResult,
	type PythonOperations,
	type PythonToolDetails,
	type PythonToolInput,
} from "./schemas/python.ts";
export type {
	ReadToolDetails,
	ReadToolInput,
} from "./schemas/read.ts";
export {
	createSecretStoreToolDefinition,
	type SecretStoreStatus,
	type SecretStoreToolDetails,
	type SecretStoreToolInput,
	type SecretStoreToolOptions,
} from "./secret-store.ts";
export {
	createSkillVaultToolDefinition,
	createWorkerSkillVaultToolDefinition,
	type SkillToolDetails,
	type SkillToolInput,
} from "./skill.ts";
export {
	createSkillAuditTool,
	createSkillAuditToolDefinition,
	jaccard,
	type SkillAuditInput,
	type SkillAuditReport,
	type SkillAuditToolDetails,
	type SkillAuditToolOptions,
	tokenize,
} from "./skill-audit.ts";
export {
	createSkillifyTool,
	createSkillifyToolDefinition,
	type SkillifyInput,
	type SkillifyReport,
	type SkillifyToolDetails,
	type SkillifyToolOptions,
} from "./skillify.ts";
export {
	createWriteTool,
	createWriteToolDefinition,
	type WriteToolOptions,
} from "./write.ts";

import type { AgentTool } from "../../kernel/index.ts";
import { createBashTool } from "./bash.ts";
import { createEditTool } from "./edit.ts";
import { createDefaultExtensionifyRuntimeOptions, type ExtensionifyToolOptions } from "./extensionify.ts";
import { FileMutationIntentController } from "./file-mutation-intent.ts";
import { createFindTool } from "./find.ts";
import { createGrepTool } from "./grep.ts";
import { createLsTool } from "./ls.ts";
import { createPythonTool } from "./python.ts";
import { createReadTool } from "./read.ts";
import { createRepoReadTool } from "./repo-read.ts";
import {
	BUILTIN_TOOL_NAMES,
	createToolDefinitionWithRuntime,
	type ToolDef,
	type ToolDefinitionOptions,
	type ToolName,
} from "./tool-definition-factory.ts";
import { createWriteTool } from "./write.ts";

export * from "./codemode.ts";
export {
	COWORK_WINDOW_TOOL_NAME,
	type CoworkWindowToolPort,
	createCoworkWindowToolDefinition,
} from "./cowork-window.ts";
export { createImageGenerateTool, createImageGenerateToolDefinition } from "./image-generate.ts";
export { createToolSchemaSearchDefinition, type ToolSchemaSearchInput } from "./tool_search.ts";
export { allToolNames, type ToolDef, type ToolName } from "./tool-definition-factory.ts";
export {
	createVisualizeToolDefinition,
	sanitizeVisualSlug,
	type VisualizeArtifact,
	type VisualizeInput,
	type VisualizeToolDetails,
	type VisualizeToolOptions,
} from "./visualize.ts";
export { createWebSearchTool, createWebSearchToolDefinition, type WebSearchOptions } from "./web-search.ts";
export {
	createWebFetchTool,
	createWebFetchToolDefinition,
	type WebFetchDetails,
	type WebFetchInput,
	type WebFetchOptions,
	type WebFetchToolDetails,
} from "./webfetch.ts";

export type Tool = AgentTool<any>;

export interface ToolsOptions extends Omit<ToolDefinitionOptions, "extensionify"> {
	extensionify?: ExtensionifyToolOptions;
}

function withSharedFileMutationIntents(options?: ToolsOptions): ToolsOptions {
	const writeController = options?.write?.intentController;
	const editController = options?.edit?.intentController;
	if ((options?.write?.operations || options?.edit?.operations) && !writeController && !editController) {
		throw new Error("Custom file operations require an explicit shared file mutation intent controller.");
	}
	if (writeController && editController && writeController !== editController) {
		throw new Error("Write and edit tools in one surface must share one file mutation intent controller.");
	}
	const intentController = writeController ?? editController ?? new FileMutationIntentController();
	return {
		...options,
		write: { ...options?.write, intentController },
		edit: { ...options?.edit, intentController },
	};
}

export function createAllToolDefinitions(
	cwd: string,
	options?: ToolsOptions,
	platform: NodeJS.Platform = process.platform,
): Partial<Record<ToolName, ToolDef>> {
	const runtime: ToolDefinitionOptions = {
		...withSharedFileMutationIntents(options),
		bash: { ...options?.bash, platform },
		extensionify: createDefaultExtensionifyRuntimeOptions(options?.extensionify),
	};
	return Object.fromEntries(
		BUILTIN_TOOL_NAMES.map((name) => [name, createToolDefinitionWithRuntime(name, cwd, runtime)]),
	);
}

export function createCodingTools(
	cwd: string,
	options?: ToolsOptions,
	platform: NodeJS.Platform = process.platform,
): Tool[] {
	const sharedOptions = withSharedFileMutationIntents(options);
	const bashOptions = { ...options?.bash, platform };
	return [
		createReadTool(cwd, options?.read),
		createBashTool(cwd, bashOptions),
		createPythonTool(cwd, options?.python),
		createEditTool(cwd, sharedOptions.edit),
		createWriteTool(cwd, sharedOptions.write),
	];
}

export function createReadOnlyTools(cwd: string, options?: ToolsOptions): Tool[] {
	return [
		createReadTool(cwd, options?.read),
		createGrepTool(cwd, options?.grep),
		createFindTool(cwd, options?.find),
		createLsTool(cwd, options?.ls),
		createRepoReadTool(cwd, options?.repo_read),
	];
}
