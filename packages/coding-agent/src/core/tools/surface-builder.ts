/**
 * Layer 5 `ToolCatalogPort` implementation wrapping concrete `core/tools/*` builders.
 * Injected from Layer 6 (`sdk.ts` / `runtime-builder.ts`) so `core/autonomy/*` (L2B)
 * has zero direct imports into `core/tools/*` (L5).
 */

import { TOOL_SCHEMA_SEARCH_NAME } from "@caupulican/pi-ai";
import type { AgentTool } from "../../kernel/index.ts";
import type {
	ToolCatalogPort,
	ToolMutationIntentHandle,
	ToolSurfaceSpec,
	WorkerToolAdapterFactorySpec,
	WorkerToolAdapterSourcesSpec,
} from "../../kernel/tool-catalog-port.ts";
import { LOOKUP_SUB_TOOL_NAMES, LOOKUP_TOOL_NAME } from "../../kernel/tool-contracts/lookup-tool-name.ts";
import { wrapToolExecution } from "../../kernel/tool-contracts/tool-execution-wrapper.ts";
import type { CodeModeSourceTool } from "../codemode/catalog.ts";
import type { ArtifactStore } from "../context/context-artifacts.ts";
import { BOT_MESSAGE_TOOL_NAME, type BotMessageBroker } from "../delegation/bot-message-contract.ts";
import { STABLE_SHELL_TOOL_NAME } from "../execution/default-tool-surface.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import type { OrchestrationExecutionPolicy } from "../orchestration/contracts.ts";
import { TypeSafeEvidenceMaterializer } from "../review/typesafe-evidence-materializer.ts";
import type { TypeSafeEvidenceStore } from "../review/typesafe-evidence-store.ts";
import { SystemOneReviewer } from "../review/typesafe-reviewer.ts";
import { type CredentialExposureBoundary, isProtectedCredentialPath } from "../secrets/credential-exposure-guard.ts";
import { SYSTEM_ONE_TOOL_NAME } from "../system-one/tool-names.ts";
import { mutationScopeForWorktree } from "../util/file-mutation-queue.ts";
import { createArtifactRetrieveTool } from "./artifact-retrieve.ts";
import { type BashToolOptions, createBashTool } from "./bash.ts";
import { createBotMessageToolDefinition } from "./bot-message.ts";
import { type CodeModeExecuteToolOptions, createCodeModeExecuteTool, createCodeModeSearchTool } from "./codemode.ts";
import { type CoworkWindowToolPort, createCoworkWindowToolDefinition } from "./cowork-window.ts";
import { createEditTool, type EditToolOptions } from "./edit.ts";
import { FileMutationIntentController } from "./file-mutation-intent.ts";
import { createFindTool, type FindToolOptions } from "./find.ts";
import { createGrepTool, type GrepToolOptions } from "./grep.ts";
import { createLookupToolDefinition } from "./lookup.ts";
import { createLsTool, type LsToolOptions } from "./ls.ts";
import type { NestedCallHost } from "./nested-tool-call.ts";
import { createPythonTool, type PythonToolOptions } from "./python.ts";
import { createReadTool, type ReadToolOptions } from "./read.ts";
import { createRepoReadTool, type RepoReadToolOptions } from "./repo-read.ts";
import { createRunProcessTool, type RunProcessToolOptions } from "./run-process.ts";
import { createRunToolkitScriptToolDefinition, type RunToolkitScriptDependencies } from "./run-toolkit-script.ts";
import { disposeShellExecutionSessionAndWait } from "./shell-execution-session.ts";
import { createReadOnlySkillToolDefinition, type ReadOnlySkillBroker } from "./skill.ts";
import {
	createSkillAuditToolDefinition,
	DEFAULT_WORKER_SKILL_AUDIT_MAX_COMPARISON_PAIRS,
	DEFAULT_WORKER_SKILL_AUDIT_MAX_DRAFT_FIELD_CHARS,
	DEFAULT_WORKER_SKILL_AUDIT_MAX_SKILLS,
	type SkillAuditToolOptions,
} from "./skill-audit.ts";
import { createSystemOneToolDefinition } from "./systemone.ts";
import { createToolSchemaSearchDefinition } from "./tool_search.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { createVisualizeToolDefinition, type VisualizeToolOptions } from "./visualize.ts";
import { createWebSearchTool } from "./web-search.ts";
import { createWebFetchTool } from "./webfetch.ts";
import { createWriteTool } from "./write.ts";

const PYTHON_LANE_TOOL_NAME = "python" as const;
const PROCESS_LANE_TOOL_NAME = "run_process" as const;

type SystemOneAdapterDeps = ConstructorParameters<typeof SystemOneReviewer>[0] & {
	evidenceStore: TypeSafeEvidenceStore;
};

type SkillAuditAdapterSource = Pick<
	SkillAuditToolOptions,
	"getSkills" | "maxSkills" | "maxComparisonPairs" | "maxDraftFieldChars"
> &
	Required<Pick<SkillAuditToolOptions, "redactPath">>;

function composeCredentialExposureBoundaries(
	host: CredentialExposureBoundary | undefined,
	lane: CredentialExposureBoundary | undefined,
): CredentialExposureBoundary | undefined {
	if (!host) return lane;
	if (!lane) return host;
	const hostTextRedactor = host.createSensitiveTextRedactor;
	const laneTextRedactor = lane.createSensitiveTextRedactor;
	return {
		protectedFiles: [...new Set([...(host.protectedFiles ?? []), ...(lane.protectedFiles ?? [])])],
		protectedDirectories: [...new Set([...(host.protectedDirectories ?? []), ...(lane.protectedDirectories ?? [])])],
		searchableFiles: [...new Set([...(host.searchableFiles ?? []), ...(lane.searchableFiles ?? [])])],
		...((host.agentDir ?? lane.agentDir) ? { agentDir: host.agentDir ?? lane.agentDir } : {}),
		redactSensitiveText: (text, additionalValues) =>
			host.redactSensitiveText(lane.redactSensitiveText(text), additionalValues),
		...(hostTextRedactor && laneTextRedactor
			? {
					createSensitiveTextRedactor: (additionalValues?: readonly string[]) => {
						const laneRedact = laneTextRedactor.call(lane);
						const hostRedact = hostTextRedactor.call(host, additionalValues);
						return (text: string) => hostRedact(laneRedact(text));
					},
				}
			: {}),
		...(host.getSensitiveValues ? { getSensitiveValues: () => host.getSensitiveValues?.() ?? [] } : {}),
		...((lane.getPathProbe ?? host.getPathProbe) ? { getPathProbe: lane.getPathProbe ?? host.getPathProbe } : {}),
	};
}

function unwrapMutationIntentController(handle: ToolMutationIntentHandle): FileMutationIntentController {
	if (handle instanceof FileMutationIntentController) return handle;
	throw new Error("Mutation intent handle was not created by this ToolCatalogPort implementation.");
}

function createBuiltInToolFactories(spec: ToolSurfaceSpec): ReadonlyMap<string, () => AgentTool> {
	const fileMutationIntents = unwrapMutationIntentController(spec.mutationIntents);
	const artifactStore = spec.sharedOptions.artifactStore as ArtifactStore | undefined;
	const packing = artifactStore && spec.names.includes("artifact_retrieve") ? { artifactStore } : {};
	const sharedBash = spec.sharedOptions.bash as BashToolOptions | undefined;
	const sharedPython = spec.sharedOptions.python as PythonToolOptions | undefined;
	const sharedRunProcess = spec.sharedOptions.runProcess as RunProcessToolOptions | undefined;
	const sharedRead = spec.sharedOptions.read as ReadToolOptions | undefined;
	const sharedGrep = spec.sharedOptions.grep as GrepToolOptions | undefined;
	const sharedFind = spec.sharedOptions.find as FindToolOptions | undefined;
	const sharedLs = spec.sharedOptions.ls as LsToolOptions | undefined;
	const sharedRepoRead = spec.sharedOptions.repoRead as RepoReadToolOptions | undefined;
	const sharedEdit = spec.sharedOptions.edit as EditToolOptions | undefined;
	const initiativeEdits = spec.initiativeEdits as EditToolOptions["initiativeEdits"] | undefined;
	const nestedHost = spec.nestedHost as NestedCallHost | undefined;
	const executionPolicy = spec.executionPolicy as OrchestrationExecutionPolicy | undefined;
	const processMaxWallClockMs = spec.processMaxWallClockMs ?? 0;

	const factories = new Map<string, () => AgentTool>([
		["read", () => createReadTool(spec.cwd, sharedRead)],
		[
			"grep",
			() =>
				createGrepTool(spec.cwd, {
					...sharedGrep,
					...packing,
					...(spec.excludeGrepFile ? { excludeFile: spec.excludeGrepFile } : {}),
				}),
		],
		["find", () => createFindTool(spec.cwd, { ...sharedFind, ...packing })],
		["ls", () => createLsTool(spec.cwd, sharedLs)],
		["repo_read", () => createRepoReadTool(spec.cwd, sharedRepoRead)],
		["webfetch", () => createWebFetchTool(spec.cwd, packing)],
		["web_search", () => createWebSearchTool(packing)],
		...(nestedHost
			? [[LOOKUP_TOOL_NAME, () => wrapToolDefinition(createLookupToolDefinition(nestedHost, spec.names))] as const]
			: []),
		["write", () => createWriteTool(spec.cwd, { intentController: fileMutationIntents })],
		[
			"edit",
			() =>
				createEditTool(spec.cwd, {
					...sharedEdit,
					intentController: fileMutationIntents,
					...(initiativeEdits ? { initiativeEdits } : {}),
				}),
		],
		...(nestedHost && spec.getNestedTools && spec.codeModeExecuteOptions
			? (() => {
					const getNestedTools = spec.getNestedTools;
					const codeModeExecuteOptions = spec.codeModeExecuteOptions;
					return [
						["search", () => createCodeModeSearchTool(getNestedTools as () => readonly CodeModeSourceTool[])],
						["execute", () => createCodeModeExecuteTool(codeModeExecuteOptions as CodeModeExecuteToolOptions)],
					] as const;
				})()
			: []),
		[TOOL_SCHEMA_SEARCH_NAME, () => wrapToolDefinition(createToolSchemaSearchDefinition())],
		[
			"visualize",
			() =>
				wrapToolDefinition(
					createVisualizeToolDefinition(spec.sharedOptions.visualize as VisualizeToolOptions | undefined),
				),
		],
		...(spec.sharedOptions.coworkWindow
			? ([
					[
						"cowork_window",
						() =>
							wrapToolDefinition(
								createCoworkWindowToolDefinition(spec.sharedOptions.coworkWindow as CoworkWindowToolPort),
							),
					],
				] as const)
			: []),
		[
			PYTHON_LANE_TOOL_NAME,
			() =>
				createPythonTool(spec.cwd, {
					...sharedPython,
					mutationScope: spec.mutationScope,
					...(spec.shellSessionKey ? { mutationAnnouncer: spec.shellSessionKey } : {}),
				}),
		],
	]);

	if (executionPolicy) {
		factories.set(PROCESS_LANE_TOOL_NAME, () =>
			createRunProcessTool(spec.cwd, {
				...sharedRunProcess,
				policy: executionPolicy,
				maxWallClockMs: processMaxWallClockMs,
			}),
		);
	}
	if (spec.shellSessionKey) {
		const shellSessionKey = spec.shellSessionKey;
		factories.set(STABLE_SHELL_TOOL_NAME, () => {
			const tool = createBashTool(spec.cwd, {
				...sharedBash,
				sessionKey: shellSessionKey,
				mutationScope: spec.mutationScope,
				mutationAnnouncer: shellSessionKey,
				forceCwd: true,
				prewarmWindowsShell: true,
			});
			return spec.readOnlyBash ? { ...tool, readOnly: true } : tool;
		});
	}
	return factories;
}

function createDefaultWorkerAdapters(sources: WorkerToolAdapterSourcesSpec): readonly WorkerToolAdapterFactorySpec[] {
	const adapters: WorkerToolAdapterFactorySpec[] = [];
	if (sources.botMessages) {
		const broker = sources.botMessages as BotMessageBroker;
		adapters.push({
			name: BOT_MESSAGE_TOOL_NAME,
			description: "Message existing bots through the parent-owned mailbox.",
			create: () => {
				const definition = createBotMessageToolDefinition(broker);
				return wrapToolDefinition({
					...definition,
					promptSnippet: definition.description,
				});
			},
		});
	}
	if (sources.systemOne) {
		const dependencies = sources.systemOne as SystemOneAdapterDeps;
		const artifactStore = sources.artifactStore as ArtifactStore | undefined;
		adapters.push({
			name: SYSTEM_ONE_TOOL_NAME,
			description: "Use System One through the host-owned review service.",
			create: (context) => {
				const credentialBoundary = composeCredentialExposureBoundaries(
					dependencies.credentialBoundary,
					context.credentialBoundary as CredentialExposureBoundary | undefined,
				);
				const definition = createSystemOneToolDefinition(
					new SystemOneReviewer(dependencies),
					dependencies.evidenceStore,
					context.reportUsage,
					new TypeSafeEvidenceMaterializer({
						getCwd: () => context.cwd,
						...(artifactStore ? { artifactStore } : {}),
						...(credentialBoundary ? { credentialBoundary } : {}),
					}),
				);
				// Isolated workers receive the full tool description as their provider description.
				return wrapToolDefinition<typeof definition.parameters, unknown>({
					...definition,
					promptSnippet: definition.description,
				});
			},
		});
	}
	if (sources.artifactStore) {
		const artifactStore = sources.artifactStore as ArtifactStore;
		adapters.push({
			name: "artifact_retrieve",
			description: "Retrieve a bounded slice from a host-owned packed tool-output artifact.",
			create: (context) =>
				createArtifactRetrieveTool(context.cwd, {
					artifactStore,
					...(sources.getContextGcStoreDir ? { getContextStoreDir: sources.getContextGcStoreDir } : {}),
				}),
		});
	}
	if (sources.runToolkitScript) {
		const dependencies = sources.runToolkitScript as RunToolkitScriptDependencies;
		adapters.push({
			name: "run_toolkit_script",
			description: "Run a registered toolkit script through the host-owned bounded executor.",
			create: (context) => {
				const boundary = context.credentialBoundary as CredentialExposureBoundary | undefined;
				return wrapToolDefinition(
					createRunToolkitScriptToolDefinition({
						...dependencies,
						getScripts: () =>
							dependencies
								.getScripts()
								.filter(
									(script) => !boundary || !isProtectedCredentialPath(script.path, context.cwd, boundary),
								),
					}),
				);
			},
		});
	}
	if (sources.skill) {
		const broker = sources.skill as ReadOnlySkillBroker;
		adapters.push({
			name: "skill",
			description: "Use the host-owned read-only skill broker.",
			create: () => wrapToolDefinition(createReadOnlySkillToolDefinition(broker)),
		});
	}
	if (sources.skillAudit) {
		const skillAudit = sources.skillAudit as SkillAuditAdapterSource;
		adapters.push({
			name: "skill_audit",
			description: "Audit skills through the host-owned read-only broker.",
			create: (context) =>
				wrapToolDefinition(
					createSkillAuditToolDefinition(context.cwd, {
						...skillAudit,
						maxSkills: Math.min(
							skillAudit.maxSkills ?? DEFAULT_WORKER_SKILL_AUDIT_MAX_SKILLS,
							DEFAULT_WORKER_SKILL_AUDIT_MAX_SKILLS,
						),
						maxComparisonPairs: Math.min(
							skillAudit.maxComparisonPairs ?? DEFAULT_WORKER_SKILL_AUDIT_MAX_COMPARISON_PAIRS,
							DEFAULT_WORKER_SKILL_AUDIT_MAX_COMPARISON_PAIRS,
						),
						maxDraftFieldChars: Math.min(
							skillAudit.maxDraftFieldChars ?? DEFAULT_WORKER_SKILL_AUDIT_MAX_DRAFT_FIELD_CHARS,
							DEFAULT_WORKER_SKILL_AUDIT_MAX_DRAFT_FIELD_CHARS,
						),
					}),
				),
		});
	}
	return adapters;
}

/** Create the concrete Layer 5 `ToolCatalogPort` wrapping `core/tools/*` builders. */
export function createToolCatalog(): ToolCatalogPort {
	return {
		lookupToolName: LOOKUP_TOOL_NAME,
		lookupSubToolNames: LOOKUP_SUB_TOOL_NAMES,
		mutationScopeForWorktree,
		createMutationIntentController: (options) => new FileMutationIntentController(options),
		disposeShellExecutionSessionAndWait,
		wrapToolExecution: (tool, decorate) => wrapToolExecution(tool, decorate),
		wrapToolDefinition: (definition) => wrapToolDefinition(definition as ToolDefinition),
		createBuiltInToolFactories,
		createDefaultWorkerAdapters,
	};
}
