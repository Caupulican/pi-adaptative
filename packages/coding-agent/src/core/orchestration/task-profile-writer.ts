import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getSupportedThinkingLevels, resolveModelThinkingLevel } from "@caupulican/pi-ai/models";
import type { Api, Model } from "@caupulican/pi-ai/types";
import { sameElements } from "@caupulican/pi-ai/value-guards";
import { isPathWithinScope } from "../autonomy/path-scope.ts";
import { PACKED_TOOL_OUTPUT_TOOLS } from "../context/tool-output-packer.ts";
import { LEAF_WORKER_DELEGATION_LIMITS } from "../delegation/worker-fleet-limits.ts";
import { intersectPathScopes, resolveWorkerWorkspacePath } from "../delegation/worker-machine-scope.ts";
import type { ModelRegistry } from "../model-registry.ts";
import { RuntimeGenerationAdmissionError, runtimeGenerationAdmission } from "../runtime-generation-admission.ts";
import type { OrchestrationModelBinding, OrchestrationProfile, OrchestrationThinkingLevel } from "./contracts.ts";
import { MAX_ORCHESTRATION_DESCRIPTION_LENGTH } from "./contracts.ts";
import {
	formatOrchestrationModelRefusals,
	type OrchestrationModelUnusableCause,
	resolvePinnedOrchestrationModelResolution,
} from "./model-binding.ts";
import { validateOrchestrationProfile } from "./profile-registry.ts";
import { loadOwnerProfiles } from "./profile-store.ts";
import type { SessionTaskProfileStore } from "./session-task-profile-store.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface TaskProfileWriterSettingsSource {
	isProjectTrusted(): boolean;
}

export interface TaskProfileModelSelection {
	provider: string;
	modelId: string;
}

export interface TaskProfileCreateInput {
	task: string;
	baseProfileId?: string;
	model?: TaskProfileModelSelection;
	thinkingLevel?: OrchestrationThinkingLevel;
	path?: string;
	/** A private output job drops every extra write root inherited from the base. */
	workspaceOnly?: true;
	toolNames?: readonly string[];
}

export interface TaskProfileInspection {
	baseProfiles: Array<{ profileId: string; role: string; description: string }>;
	/** Exact native-lane surface a no-base profile inherits from the live foreground session. */
	inheritedToolNames: readonly string[];
	models: Array<{
		provider: string;
		modelId: string;
		thinkingLevels: readonly OrchestrationThinkingLevel[];
	}>;
}

export interface TaskProfileCreateResult {
	created: boolean;
	reason?: string;
	profileId?: string;
	baseProfileId?: string;
	changedFields?: string[];
	/** Companions added to the requested tools (artifact_retrieve alongside a packed-output tool). */
	addedTools?: string[];
}

export interface TaskProfileWriterPort {
	inspectTaskProfileOptions(): TaskProfileInspection;
	createTaskProfile(input: TaskProfileCreateInput): TaskProfileCreateResult;
}

export interface TaskProfileWriterOptions {
	agentDir: string;
	cwd: string;
	store: SessionTaskProfileStore;
	getSettingsManager(): TaskProfileWriterSettingsSource;
	getModelRegistry(): ModelRegistry;
	modelUnusableCause(model: Model<Api>): OrchestrationModelUnusableCause | undefined;
	getActiveOrchestrationProfile(): OrchestrationProfile | undefined;
	/** Host-compiled foreground inheritance used when no owner-authored base is selected. */
	getInheritedBaseProfile(): OrchestrationProfile | undefined;
}

const MAX_INSPECTED_MODELS = 64;
export const MAX_TASK_DESCRIPTION_LENGTH = 3_500;
const INHERITED_BASE_PROFILE_ID = "inherited-foreground";

function isExactSubset(candidate: readonly string[], ceiling: readonly string[]): boolean {
	const allowed = new Set(ceiling);
	const unique = new Set(candidate);
	return unique.size === candidate.length && candidate.every((value) => allowed.has(value));
}

export class TaskProfileWriter implements TaskProfileWriterPort {
	private readonly options: TaskProfileWriterOptions;

	constructor(options: TaskProfileWriterOptions) {
		this.options = options;
	}

	inspectTaskProfileOptions(): TaskProfileInspection {
		return this.withRuntimeProfileRead(() => {
			const active = this.options.getActiveOrchestrationProfile();
			const baseProfiles = loadOwnerProfiles(this.options)
				.profiles.filter((profile) => !baseProfileRefusal(profile, active))
				.map((profile) => ({
					profileId: profile.profileId,
					role: profile.role,
					description: profile.description,
				}));
			const models = this.options
				.getModelRegistry()
				.getAvailable()
				.filter((model) => this.options.modelUnusableCause(model) === undefined)
				.sort((left, right) => `${left.provider}/${left.id}`.localeCompare(`${right.provider}/${right.id}`))
				.slice(0, MAX_INSPECTED_MODELS)
				.map((model) => ({
					provider: model.provider,
					modelId: model.id,
					thinkingLevels: getSupportedThinkingLevels(model),
				}));
			return {
				baseProfiles,
				models,
				inheritedToolNames: [...(this.inheritedBase(active)?.toolNames ?? [])],
			};
		});
	}

	createTaskProfile(input: TaskProfileCreateInput): TaskProfileCreateResult {
		try {
			return this.withRuntimeProfileRead(() => {
				const task = input.task.trim();
				if (!task || task.length > MAX_TASK_DESCRIPTION_LENGTH) {
					return { created: false, reason: "task_profile_description_invalid" };
				}
				const activeProfile = this.options.getActiveOrchestrationProfile();
				const requestedBaseProfileId = input.baseProfileId?.trim();
				let baseProfileId: string;
				let base: OrchestrationProfile | undefined;
				if (requestedBaseProfileId) {
					baseProfileId = requestedBaseProfileId;
					base = loadOwnerProfiles(this.options).registry.get(baseProfileId);
					if (!base) return { created: false, reason: "task_profile_base_not_found" };
					const reason = baseProfileRefusal(base, activeProfile);
					if (reason) return { created: false, reason };
				} else {
					base = this.inheritedBase(activeProfile);
					baseProfileId = activeProfile?.profileId ?? INHERITED_BASE_PROFILE_ID;
					if (!base) return { created: false, reason: "task_profile_inherited_base_unavailable" };
				}

				const compatibleBaseToolNames = base.toolNames.filter((toolName) => toolName !== "delegate");
				const toolNames = input.toolNames ? [...input.toolNames] : compatibleBaseToolNames;
				if (!isExactSubset(toolNames, compatibleBaseToolNames)) {
					return { created: false, reason: "task_profile_tool_authority_expansion" };
				}
				// A tool whose output is packed brings artifact_retrieve, as on the root's surface, so the
				// profile's large outputs are packed and stay retrievable. Only a companion the base already
				// holds is added: the profile never gains authority its base lacks.
				const addedTools: string[] = [];
				if (
					toolNames.some((toolName) => PACKED_TOOL_OUTPUT_TOOLS.has(toolName)) &&
					!toolNames.includes("artifact_retrieve") &&
					compatibleBaseToolNames.includes("artifact_retrieve")
				) {
					toolNames.push("artifact_retrieve");
					addedTools.push("artifact_retrieve");
				}
				const budget = structuredClone(base.budget);

				let modelPolicy = structuredClone(base.modelPolicy);
				if (input.model || input.thinkingLevel) {
					// Every base carries at least one candidate: owner profiles are validated on load, and an inherited base is
					// built from a bound shipment, so no empty-policy case reaches this read.
					const baseBinding = base.modelPolicy.candidates[0];
					const provider = input.model?.provider ?? baseBinding.provider;
					const modelId = input.model?.modelId ?? baseBinding.modelId;
					const model = this.options.getModelRegistry().find(provider, modelId);
					if (!model) return { created: false, reason: "task_profile_model_unavailable:model_not_found" };
					const sameModel = provider === baseBinding.provider && modelId === baseBinding.modelId;
					const binding: OrchestrationModelBinding = {
						provider,
						modelId,
						thinkingLevel:
							input.thinkingLevel ??
							(sameModel ? baseBinding.thinkingLevel : resolveModelThinkingLevel(model, undefined)),
					};
					const outcome = resolvePinnedOrchestrationModelResolution(
						binding,
						this.options.getModelRegistry(),
						(candidate) => this.options.modelUnusableCause(candidate),
					);
					if (!outcome.ok) {
						return {
							created: false,
							reason: `task_profile_model_unavailable:${formatOrchestrationModelRefusals(outcome.refusals)}`,
						};
					}
					modelPolicy = { mode: "fixed", candidates: [binding] };
				}

				let workspacePath = base.workspacePath;
				if (input.path !== undefined) {
					const trimmedPath = input.path.trim();
					if (!trimmedPath) return { created: false, reason: "task_profile_path_invalid" };
					const requestedPath = resolveWorkerWorkspacePath(this.options.cwd, trimmedPath);
					if (base.workspacePath && !isPathWithinScope(requestedPath, base.workspacePath)) {
						return { created: false, reason: "task_profile_path_authority_expansion" };
					}
					workspacePath = requestedPath;
				}

				const now = new Date().toISOString();
				const profile = structuredClone(base);
				delete profile.sourcePath;
				if (input.workspaceOnly) {
					if (!input.path || !workspacePath) return { created: false, reason: "task_profile_path_invalid" };
					delete profile.writePaths;
					profile.shellReadOnly = true;
					const roots = [this.options.cwd, workspacePath];
					profile.readPaths = base.readPaths
						? intersectPathScopes(
								roots,
								base.readPaths.map((scope) => resolveWorkerWorkspacePath(this.options.cwd, scope)),
							)
						: roots;
				}

				profile.profileId = `task-${randomUUID()}`;
				profile.description = `Task-scoped worker: ${task}`.slice(0, MAX_ORCHESTRATION_DESCRIPTION_LENGTH);
				profile.modelPolicy = modelPolicy;
				profile.capabilityCeiling = base.capabilityCeiling.filter(
					(capability) => capability !== "workflow.delegate" && capability !== "memory.mutate",
				);
				profile.toolNames = toolNames;
				if (workspacePath) profile.workspacePath = workspacePath;
				else delete profile.workspacePath;
				profile.resourceProfileNames = [...base.resourceProfileNames];
				profile.dispatchProfileIds = [];
				profile.delegationLimits = structuredClone(LEAF_WORKER_DELEGATION_LIMITS);
				profile.budget = budget;
				profile.createdAt = now;
				profile.updatedAt = now;
				validateOrchestrationProfile(profile);

				this.options.store.append({
					baseProfileId,
					...(activeProfile ? { authorProfileId: activeProfile.profileId } : {}),
					profile,
				});
				const changedFields = ["description"];
				if ((input.model || input.thinkingLevel) && !isDeepStrictEqual(modelPolicy, base.modelPolicy)) {
					changedFields.push(input.model ? "model" : "thinking");
				}
				if (workspacePath !== base.workspacePath) changedFields.push("path");
				if (!sameElements(toolNames, base.toolNames)) changedFields.push("tools");
				return {
					created: true,
					profileId: profile.profileId,
					baseProfileId,
					changedFields,
					...(addedTools.length > 0 ? { addedTools } : {}),
				};
			});
		} catch (error) {
			return { created: false, reason: error instanceof Error ? error.message : String(error) };
		}
	}

	private inheritedBase(active: OrchestrationProfile | undefined) {
		return active ?? this.options.getInheritedBaseProfile();
	}

	private withRuntimeProfileRead<T>(operation: () => T): T {
		return runtimeGenerationAdmission(this.options.agentDir).runNow(
			{ kind: "task-profile", label: "task profile policy and authoring" },
			operation,
			() => {
				throw new RuntimeGenerationAdmissionError("Task profile policy is being replaced by a runtime generation.");
			},
		);
	}
}

function baseProfileRefusal(profile: OrchestrationProfile, active: OrchestrationProfile | undefined) {
	if (profile.role === "orchestrator") return "task_profile_base_not_found";
	if (active && (active.role !== "orchestrator" || !active.dispatchProfileIds.includes(profile.profileId))) {
		return "task_profile_base_not_authorized";
	}
	return undefined;
}
