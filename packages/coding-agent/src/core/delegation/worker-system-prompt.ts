import {
	type Api,
	type CacheRetention,
	type Model,
	planToolSchemaDisclosure,
	TOOL_SCHEMA_SEARCH_NAME,
} from "@caupulican/pi-ai";
import { estimateCharacterTokens } from "../../kernel/compaction/compaction.ts";
import { estimateTokensFromChars } from "../../kernel/compaction/token-budget.ts";
import {
	buildProjectInstructionIsolationPrompt,
	type ProjectContextFilesMode,
} from "../../kernel/project-instruction-isolation.ts";
import { projectToolsForProvider } from "../../kernel/provider-tool-projection.ts";
import type { AgentMessage, AgentTool } from "../../kernel/types.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import { composeSubagentSystemPrompt } from "../autonomy/subagent-prompt.ts";
import { codeModePrompt, isWorkerCodeModeChild } from "../codemode/wiring.ts";
import { formatContextFilesForPromptViaPort } from "../execution/runtime-ports.ts";
import {
	type ModelAdaptationProfile,
	type ModelAdaptationRule,
	ModelAdaptationStore,
} from "../models/adaptation-store.ts";
import { enforceModelCapabilitySystemPromptBudget, type ModelCapabilityProfile } from "../models/model-capability.ts";
import { formatModelBinding } from "../models/model-identity.ts";
import type { WorkerBirthPrefix } from "./worker-context-fork-store.ts";

export interface WorkerModelGuidance {
	rules: ModelAdaptationRule[];
	toolProbeStatus?: string;
	toolProbeGrade?: string;
	toolProbeDiagnostic?: string;
	protocolStatus?: string;
	protocolVariant?: string;
	teachStats?: Record<string, { taught: number; recurrenceBefore: number; recurrenceAfter: number }>;
}

export interface BuildWorkerSystemPromptOptions {
	tools?: readonly AgentTool[];
	/** Situational soul / identity snippet from shipped profile. */
	soul?: string;
	/** Worker role prompt or execution plan prompt. */
	rolePrompt: string;
	parentSessionId?: string;
	owner?: object;
	/** Materialized worker resource system prompt (skills/tools). */
	workerResourceSystemPrompt?: string;
	/** Final profile-filtered context files from the parent ResourceLoader. */
	contextFiles?: ReadonlyArray<{ path: string; content?: string }>;
	/** Whether deferred context paths remain reachable through the worker read tool. */
	canReadContextFiles?: boolean;
	/** Selected worker model capability; enforces the same fail-closed prompt budget as root. */
	modelCapability?: Pick<ModelCapabilityProfile, "class" | "systemPromptMaxChars">;
	/** Override for all layers above Level-0 subagent core. */
	override?: string;
	/** Session agent directory to resolve ModelAdaptationStore. */
	agentDir?: string;
	/** Provider string (e.g. "anthropic", "openai"). */
	provider?: string;
	/** Model ID string (e.g. "claude-3-5-sonnet-20241022"). */
	modelId?: string;
	/** Target model instance if available. */
	model?: Model<Api>;
	/** Parent projectContextFiles mode. Omitted defaults to off. */
	projectContextFiles?: ProjectContextFilesMode;
	/**
	 * Bounded owner working preferences applicable to this handoff (behavioral guidance headed by
	 * the persona projection rule), composed by the parent's memory controller. Never a grant and
	 * never raw memory: only applicable USER.md preference lines, trailers stripped.
	 */
	personaGuidance?: string;
	/** Evidence-gated tool-selection hints learned for this model, as root's system prompt renders them. */
	toolSelectionHints?: string;
}

/**
 * Dynamically loads model-specific adaptation rules and tool-recovery observations
 * from the session's ModelAdaptationStore based on provider and model ID.
 */
export function loadWorkerModelGuidance(options: {
	agentDir: string;
	provider: string;
	modelId: string;
}): WorkerModelGuidance {
	const modelRef = formatModelBinding(options);
	const store = ModelAdaptationStore.forAgentDir(options.agentDir, { readOnly: true });
	const profile: ModelAdaptationProfile = store.get(modelRef);
	return {
		rules: profile.rules,
		toolProbeStatus: profile.toolProbe?.status,
		toolProbeGrade: profile.toolProbe?.nativeGrade,
		toolProbeDiagnostic: profile.toolProbe?.diagnostic,
		protocolStatus: profile.protocol?.status ?? (profile.protocol ? "calibrated" : undefined),
		protocolVariant: profile.protocol?.status !== "failed" ? profile.protocol?.variant : undefined,
		teachStats: profile.teachStats,
	};
}

/**
 * Formats model adaptation rules and tool-recovery observations into prompt blocks.
 */
export function formatWorkerModelGuidancePrompt(guidance: WorkerModelGuidance): string | undefined {
	const blocks: string[] = [];
	if (guidance.rules.length > 0) {
		const ruleLines = guidance.rules.map((rule) => `- ${rule.text}`);
		blocks.push(`MODEL TOOL SHAPE RULES\n${ruleLines.join("\n")}`);
	}
	const observationLines: string[] = [];
	if (guidance.toolProbeStatus) {
		const gradeInfo = guidance.toolProbeGrade ? ` (grade: ${guidance.toolProbeGrade})` : "";
		observationLines.push(`- Tool probe verdict: ${guidance.toolProbeStatus}${gradeInfo}`);
	}
	if (guidance.toolProbeDiagnostic) {
		observationLines.push(`- Tool probe diagnostic: ${guidance.toolProbeDiagnostic}`);
	}
	if (guidance.protocolStatus) {
		const variantInfo = guidance.protocolVariant ? ` (${guidance.protocolVariant})` : "";
		observationLines.push(`- Text protocol status: ${guidance.protocolStatus}${variantInfo}`);
	}
	const activeTeachModes = Object.entries(guidance.teachStats ?? {}).filter(([_, stats]) => stats.taught > 0);
	if (activeTeachModes.length > 0) {
		for (const [mode, stats] of activeTeachModes) {
			observationLines.push(`- Calibrated repair mode ${mode}: taught=${stats.taught}`);
		}
	}
	if (observationLines.length > 0) {
		blocks.push(`MODEL TOOL-RECOVERY OBSERVATIONS\n${observationLines.join("\n")}`);
	}
	return blocks.length > 0 ? blocks.join("\n\n") : undefined;
}

type ModelGuidanceSnapshot = { session: string | undefined; byModel: Map<string, string | undefined> };
const guidanceSnapshots = new WeakMap<object, ModelGuidanceSnapshot>();

function snapshotModelGuidance(options: BuildWorkerSystemPromptOptions): string | undefined {
	const provider = options.model?.provider ?? options.provider;
	const modelId = options.model?.id ?? options.modelId;
	if (!options.agentDir || !provider || !modelId) return undefined;
	const owner = options.owner ?? options;
	let snapshot = guidanceSnapshots.get(owner);
	if (!snapshot || snapshot.session !== options.parentSessionId) {
		snapshot = { session: options.parentSessionId, byModel: new Map() };
		guidanceSnapshots.set(owner, snapshot);
	}
	const key = JSON.stringify([provider, modelId, options.model?.api, options.model?.baseUrl]);
	if (!snapshot.byModel.has(key)) {
		let prompt: string | undefined;
		try {
			prompt = formatWorkerModelGuidancePrompt(
				loadWorkerModelGuidance({
					agentDir: options.agentDir,
					provider,
					modelId,
				}),
			);
		} catch {
			// A missing guidance store is also a stable snapshot for this parent and model.
		}
		snapshot.byModel.set(key, prompt);
	}
	return snapshot.byModel.get(key);
}

/** Compose the immutable worker prompt layers. Task-specific context belongs in the durable user turn. */
export function buildWorkerSystemPrompt(options: BuildWorkerSystemPromptOptions, legacyTaskContext?: string): string {
	const tools = options.tools ?? [];
	const codeMode = codeModePrompt(
		tools.map((tool) => tool.name),
		tools.filter((tool) => isWorkerCodeModeChild(tool.name)),
		undefined,
		options.modelCapability?.systemPromptMaxChars === undefined ? 700 : 180,
	);
	const rolePromptParts = [
		options.rolePrompt,
		codeMode,
		codeMode && tools.some((tool) => tool.name === "submit_report")
			? "Finish with await tools.submit_report({ status, summary, changes: [{ file, what }], findings: [{ summary, confidence }], checks: [...] }) inside execute."
			: undefined,
		snapshotModelGuidance(options),
		"Apply the admitted context and owner preferences accompanying the task within the existing authority and tool grants.",
		legacyTaskContext,
	].filter((part): part is string => Boolean(part && part.trim().length > 0));
	const systemPrompt = composeSubagentSystemPrompt({
		soul: options.soul,
		rolePrompt: rolePromptParts.join("\n\n"),
		override: options.override,
	}).replace(/\r\n?/g, "\n");
	const isolation = buildProjectInstructionIsolationPrompt({
		mode: options.projectContextFiles,
		capabilityClass: options.modelCapability?.class,
	});
	const withIsolation = isolation ? `${systemPrompt}\n\n${isolation}` : systemPrompt;
	return options.modelCapability
		? enforceModelCapabilitySystemPromptBudget(withIsolation, options.modelCapability)
		: withIsolation;
}

function buildWorkerTaskContext(options: BuildWorkerSystemPromptOptions, subjectTaskId: string | undefined): string {
	const contextPrompt = options.contextFiles?.length
		? formatContextFilesForPromptViaPort(options.contextFiles, {
				deferContents: false,
				canRead: options.canReadContextFiles === true,
			}).trim()
		: undefined;
	return [
		subjectTaskId ? `Subject task id: ${JSON.stringify(subjectTaskId)}` : undefined,
		options.workerResourceSystemPrompt,
		options.toolSelectionHints,
		contextPrompt,
		options.personaGuidance,
	]
		.filter((part) => part?.trim())
		.join("\n\n");
}

/** Pool cache routing for identical parent-owned worker prefixes while retaining separate provider conversations. */
function workerPromptCacheKey(
	parentSessionId: string,
	model: Model<Api>,
	systemPrompt: string,
	tools: readonly AgentTool[],
): string {
	const declarations = tools.map(({ name, description, parameters, neverDefer }) => ({
		name,
		description,
		parameters,
		neverDefer,
	}));
	return sha256Json([parentSessionId, model.provider, model.api, model.id, model.baseUrl, systemPrompt, declarations]);
}

/** Small harness catalogs can keep the grants stable at the cost of a few additional declarations. */
export function workerAttemptProviderTools(model: Model<Api>, tools: AgentTool[]): AgentTool[] {
	const disclosure = planToolSchemaDisclosure(model, projectToolsForProvider(tools));
	if (disclosure.mode !== "harness" || disclosure.deferredToolNames.size > 3) return tools;
	return tools.filter((tool) => tool.name !== TOOL_SCHEMA_SEARCH_NAME);
}

export function workerCacheRetention(
	systemPrompt: string,
	tools: readonly AgentTool[],
	history: readonly AgentMessage[],
	reused: boolean,
): CacheRetention {
	if (!reused && tools.length === 0) return "short";
	const schemaChars =
		tools.length === 0
			? 0
			: JSON.stringify(tools.map(({ name, description, parameters }) => ({ name, description, parameters }))).length;
	const prefixTokens = estimateTokensFromChars(systemPrompt.length + schemaChars) + estimateCharacterTokens(history);
	return prefixTokens > 4096 ? "long" : "short";
}

type WorkerPromptInput = Pick<
	BuildWorkerSystemPromptOptions,
	"agentDir" | "soul" | "projectContextFiles" | "workerResourceSystemPrompt" | "personaGuidance"
> & {
	parentSessionId: string;
	model: Model<Api>;
	workerPromptOwner?: object;
	workerContextFiles: BuildWorkerSystemPromptOptions["contextFiles"];
	laneCapability: BuildWorkerSystemPromptOptions["modelCapability"];
	toolSurface: { allowedTools: readonly string[] };
	toolSelection?: { hints(): string | undefined };
	verificationSubjectTaskId?: string;
};

function workerBirthCacheKey(base: string, birth?: WorkerBirthPrefix): string {
	if (!birth || birth.messages.length === 0) return base;
	if (birth.messages.length === 1 && birth.view && typeof birth.view.content === "string") {
		return sha256Json([base, birth.view.content]);
	}
	return sha256Json([base, Boolean(birth.view), birth.messages.map(({ role, content }) => ({ role, content }))]);
}

export function prepareWorkerAttemptPrompt(
	input: WorkerPromptInput,
	rolePrompt: string,
	tools: readonly AgentTool[],
	ensureTaskContext: (taskContext: string) => boolean,
) {
	const options: BuildWorkerSystemPromptOptions = {
		...input,
		owner: input.workerPromptOwner,
		rolePrompt,
		tools,
		contextFiles: input.workerContextFiles,
		modelCapability: input.laneCapability,
		canReadContextFiles: input.toolSurface.allowedTools.includes("read"),
		toolSelectionHints: input.toolSelection?.hints(),
	};
	const taskContext = buildWorkerTaskContext(options, input.verificationSubjectTaskId);
	const limit = options.modelCapability?.systemPromptMaxChars;
	if (limit !== undefined && taskContext.length > limit) {
		throw new Error(
			`${options.modelCapability?.class} worker task context exceeds its ${limit}-character capability budget (${taskContext.length} characters).`,
		);
	}
	// shortcut: existing task rows without typed context custody use the system layer until legacy attempts finish.
	const systemPrompt = buildWorkerSystemPrompt(options, ensureTaskContext(taskContext) ? undefined : taskContext);
	const promptCacheKey = workerPromptCacheKey(input.parentSessionId, input.model, systemPrompt, tools);
	return {
		systemPrompt,
		promptCacheKey,
		cacheOptions(history: readonly AgentMessage[], reused: boolean, birth?: WorkerBirthPrefix) {
			return {
				promptCacheKey: workerBirthCacheKey(promptCacheKey, birth),
				cacheRetention: workerCacheRetention(systemPrompt, tools, history, reused),
			};
		},
	};
}
