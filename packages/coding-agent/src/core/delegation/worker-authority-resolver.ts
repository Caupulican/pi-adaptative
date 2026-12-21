import { isDeepStrictEqual } from "node:util";
import type { Api, Model } from "@caupulican/pi-ai";
import { getThinkingCapabilities, resolveModelThinkingLevel, stepThinkingLevel } from "@caupulican/pi-ai/models";
import type { CapabilityEnvelope } from "../../kernel/autonomy-contracts.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import { SUBAGENT_CORE_SYSTEM_PROMPT } from "../../kernel/provider-prompt-contracts.ts";
import { sealSystemPrompt } from "../../kernel/sealed-directives.ts";
import { LOOKUP_TOOL_NAME } from "../../kernel/tool-contracts/lookup-tool-name.ts";
import {
	capabilitySurvivesReadOnly,
	envelopeHasToolCapability,
	getToolCapabilityPolicy,
	toolSurvivesReadOnly,
} from "../../kernel/tool-contracts/tool-capability-policy.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import { PACKED_TOOL_OUTPUT_TOOLS } from "../context/tool-output-packer.ts";
import {
	lendableToolSurface,
	mapToolNamesForPlatform,
	STABLE_SHELL_TOOL_NAME,
} from "../execution/default-tool-surface.ts";
import { areProvidersIndependent } from "../execution/swarm/orchestrator-profile-compiler.ts";
import {
	lendsMemoryReadTool,
	WORKER_CHAT_NAVIGATION_TOOL_NAME_SET,
	WORKER_ROOT_MEMORY_TOOL_NAMES,
} from "../memory/worker-memory-tools.ts";
import {
	DEFAULT_WORKHORSE_PROVIDER_ORDER,
	isEligibleAgentModel,
	isStickyWorkhorseModelId,
	resolveAntigravityEffortSibling,
	selectLatestProviderModel,
} from "../models/latest-model-selector.ts";
import { deriveModelCapabilityProfile, filterToolNamesForCapability } from "../models/model-capability.ts";
import { formatModelRef } from "../models/model-identity.ts";
import type { OutcomeRankQuery } from "../models/outcome-ledger-store.ts";
import {
	type HarnessCapability,
	MAX_WORKER_SOUL_LENGTH,
	ORCHESTRATION_SCHEMA_VERSION,
	type OrchestrationDelegationLimits,
	type OrchestrationModelBinding,
	type OrchestrationProfile,
	type OrchestrationThinkingLevel,
	type WorkerRole,
} from "../orchestration/contracts.ts";
import { CLASSIFIED_LANE_TOOL_NAMES } from "../orchestration/lane-tool-manifests.ts";
import {
	formatOrchestrationModelRefusals,
	type OrchestrationModelUnusableCause,
	resolvePinnedOrchestrationModelResolution,
} from "../orchestration/model-binding.ts";
import { intersectRiskBudgets } from "../orchestration/risk-budget.ts";
import { workerPromptSoul } from "../orchestration/worker-execution-contract.ts";
import { LEAF_WORKER_DELEGATION_LIMITS } from "../orchestration/worker-fleet-limits.ts";
import { DEFAULT_WORKER_DELEGATION_ACCOUNT, DEFAULT_WORKER_DELEGATION_THINKING } from "../settings/settings-rules.ts";
import type { WorkerAccountRouting, WorkerThinkingPolicy } from "../settings/settings-schema.ts";
import type { AuthStorage } from "../storage/auth-storage.ts";
import { SYSTEM_ONE_TOOL_NAME } from "../system-one/tool-names.ts";
import { checkSoulText } from "../util/agent-identity.ts";
import { resolveWorkerWorkspacePath, workerAuthorityPathBase } from "../util/worker-machine-scope.ts";
import { BOT_MESSAGE_TOOL_NAME } from "./bot-message-contract.ts";
import { selectReviewerSubagentModel } from "./review-loop.ts";
import type { WorkerDelegationAuthorityRequest, WorkerDelegationRequest } from "./worker-delegation-request.ts";
import { type WorkerExecutionPlan, YOLO_WORKER_CAPABILITIES } from "./worker-execution-policy.ts";
import { workerDelegationLimitsOf } from "./worker-nested-start.ts";
import type { ResolvedWorkerProfile } from "./worker-profile-resolver.ts";

/** The model registry members this module uses, declared by the module itself; the composition root passes the ModelRegistry. */
export interface WorkerAuthorityResolverModelSource {
	readonly authStorage: AuthStorage;
	find(provider: string, modelId: string): Model<Api> | undefined;
	getAvailable(): Model<Api>[];
	isModelInProviderScope(model: Model<Api>): boolean;
	hasConfiguredAuth(model: Model<Api>): boolean;
}

/** Smallest token grant a worker can survive on. A worker's first response pays the full uncached system prompt (~3.3k budgeted tokens in the field), so grants below this floor starve mid-flight with every tool call denied `token_budget_exhausted` — reject them at admission with an explicit reason instead (field session 019fd4dc: 8-9k grants died in 2-3 responses under face-value cache-read counting; the floor plus discounted counting makes small grants viable again). */
export const MIN_VIABLE_WORKER_TOKEN_BUDGET = 5_000;

const DEFAULT_TOOL_NAMES = [
	"read",
	"grep",
	"find",
	"ls",
	"write",
	"edit",
	"python",
	STABLE_SHELL_TOOL_NAME,
	"repo_read",
	"artifact_retrieve",
	"skill",
	"skill_audit",
	SYSTEM_ONE_TOOL_NAME,
] as const;
const AVAILABLE_TOOL_NAMES: ReadonlySet<string> = new Set(CLASSIFIED_LANE_TOOL_NAMES);
const DEFAULT_CAPABILITIES: readonly HarnessCapability[] = [
	"filesystem.read",
	"filesystem.write",
	"worktree.read",
	"worktree.mutate",
	"repo.read",
	"process.exec",
	"network.http",
	"credentials.use",
	"service.mcp",
	"skill.read",
	"semantic.judge",
];
export interface WorkerAuthorityResolutionInput {
	/** Bypass the parent execution surface while retaining selected role ceilings and lifecycle identity. */
	yolo?: boolean;
	authority?: WorkerDelegationAuthorityRequest;
	planStep?: WorkerDelegationRequest["planStep"];
	base?: ResolvedWorkerProfile;
	/** A selected orchestrator role controls model order and review and narrows the caller's execution authority. */
	orchestratorRole?: ResolvedWorkerProfile;
	modelPin?: OrchestrationModelBinding;
	/** A model the harness itself chose for this worker (a route judgment, a lane re-admission, a reused worker's last binding). It leads the routed order and the rest of that order stays as fallbacks: it is never an owner pin. Ignored when routing no longer offers it; where nothing is routed it binds as given. */
	routeChoice?: OrchestrationModelBinding;
	foregroundModel?: Model<Api>;
	foregroundThinkingLevel?: OrchestrationThinkingLevel;
	/** How an inherited foreground thinking level is applied to the worker; default `step_down`. */
	foregroundThinkingPolicy?: WorkerThinkingPolicy;
	/** Which account a fresh, unpinned worker runs on; default routes away from the foreground's. */
	accountRouting?: WorkerAccountRouting;
	foregroundToolNames?: readonly string[];
	/** Whether the host brokers artifact_retrieve to workers: the companion a packed-output tool brings. */
	artifactRetrieveAvailable?: boolean;
	/** Host materializable adapters, independent of the active parent tool list in YOLO. */
	workerToolAdapterNames?: readonly string[];
	foregroundEnvelope?: CapabilityEnvelope;
	/** The worker's dispatch carries a third party's words (its turn origin). Such a worker is not granted what only the owner's own words may use: the owner's settings view and bot messaging. Memory is already withheld from a tainted start. */
	thirdParty?: boolean;
	cwd?: string;
	/** Caller task cwd for explicit relative path intent; preset paths remain anchored to cwd. */
	executionCwd?: string;
	modelRegistry: WorkerAuthorityResolverModelSource;
	/** Why the host reports the model unusable right now; undefined when it is usable. */
	modelUnusableCause(model: Model<Api>): OrchestrationModelUnusableCause | undefined;
	/** True while the model's account has a live machine-wide limit (see provider-admission/limit-state.ts). */
	isModelLimited?(model: Model<Api>): boolean;
	/** The owner's live model policy; a worker bound to a model it disallows is reallocated. */
	isModelAllowed?(model: Model<Api>): boolean;
	/** The best model the policy allows, for a worker whose own binding it disallows. */
	allocateAllowedModel?(): Model<Api> | undefined;
	/** Verifier/review lead models to exclude when reallocating an owner-policy-disallowed verifier model. */
	excludeLeadModels?: ReadonlyArray<{ readonly provider: string; readonly modelId: string }>;
	/** Orders the routed candidates by outcome evidence (see `models/outcome-ledger-store.ts`). Applies only to a fresh worker nothing has bound; it must return exactly the candidates it was given. */
	rankRoutedModels?(models: readonly Model<Api>[], query: OutcomeRankQuery): Model<Api>[];
	/** The delegation limits the compiled runtime is granted (host-only, from a leader's start). Absent, the runtime is a leaf. The ceilings in `worker-fleet-limits.ts` still bound what is granted. */
	delegationLimits?: OrchestrationDelegationLimits;
	/** Host-only: the compiled worker reports the routine `progress` section (a routine's run). Absent, it does not. Only a present flag enters the descriptor, so every other worker keeps its profile id. */
	reportsProgress?: boolean;
	/** Host-only report capability for read-only work placed by another machine. */
	reportsLeaderActions?: true;
}

/** Caller-owned choices supplied to the resolver, before session infrastructure is attached. */
export type WorkerAuthorityRequest = Pick<
	WorkerAuthorityResolutionInput,
	| "authority"
	| "planStep"
	| "foregroundModel"
	| "base"
	| "orchestratorRole"
	| "modelPin"
	| "routeChoice"
	| "excludeLeadModels"
	| "executionCwd"
	| "thirdParty"
	| "delegationLimits"
	| "reportsProgress"
	| "reportsLeaderActions"
>;

function resolveReadScopeEntries(base: string, entries: readonly string[]): string[] {
	return [
		...new Set(
			entries.map((entry) => {
				const trimmed = entry.trim();
				return trimmed.length > 0 && !entry.includes("\0") ? resolveWorkerWorkspacePath(base, trimmed) : entry;
			}),
		),
	];
}

/** Normalize optional `delegate start` authority overrides, resolving relative `readPaths` against `dispatchCwd`. */
export function resolveDelegateAuthorityOverrides(
	tool: {
		model?: { provider: string; modelId: string };
		thinkingLevel?: OrchestrationThinkingLevel;
		path?: string;
		writePaths?: readonly string[];
		readPaths?: readonly string[];
		toolNames?: readonly string[];
		readOnly?: boolean;
	},
	dispatchCwd?: string,
): WorkerDelegationAuthorityRequest | undefined {
	const hasAuthority =
		tool.model !== undefined ||
		tool.thinkingLevel !== undefined ||
		tool.path !== undefined ||
		tool.writePaths !== undefined ||
		tool.readPaths !== undefined ||
		tool.toolNames !== undefined ||
		tool.readOnly !== undefined;
	if (!hasAuthority) return undefined;
	const readPaths =
		tool.readPaths === undefined ? undefined : resolveReadScopeEntries(dispatchCwd ?? process.cwd(), tool.readPaths);
	return {
		...(tool.model ? { model: structuredClone(tool.model) } : {}),
		...(tool.thinkingLevel ? { thinkingLevel: tool.thinkingLevel } : {}),
		...(tool.path ? { path: tool.path } : {}),
		...(tool.writePaths ? { writePaths: [...tool.writePaths] } : {}),
		...(readPaths !== undefined ? { readPaths } : {}),
		...(tool.toolNames ? { toolNames: [...tool.toolNames] } : {}),
		...(tool.readOnly !== undefined ? { readOnly: tool.readOnly } : {}),
	};
}

export type WorkerAuthorityResolution =
	| {
			ok: true;
			shipment: ResolvedWorkerProfile;
	  }
	| { ok: false; reason: string };

/** Bind a compiled implementation profile to the compiled verifier identity it will persist. Verifier admission can legitimately derive a new immutable profile id (for example when the host forces a legacy delegation-capable preset to the leaf contract), so retaining the configured source id would make the execution contract internally inconsistent. Rebinding changes compiled content and therefore derives a fresh implementation identity as well. */
function bindCompiledVerifierIdentity(
	shipment: ResolvedWorkerProfile,
	verifierProfileId: string,
): ResolvedWorkerProfile {
	if (shipment.profile.verificationProfileId === verifierProfileId) return shipment;
	const profile: OrchestrationProfile = {
		...shipment.profile,
		verificationProfileId: verifierProfileId,
		profileId: adaptiveProfileId({
			baseProfileId: shipment.profile.profileId,
			verificationProfileId: verifierProfileId,
		}),
	};
	return { ...shipment, profile };
}

/** Bind the immutable profile snapshot to the exact native tools its host plan materialized. */
export function bindCompiledToolSurface(
	shipment: ResolvedWorkerProfile,
	plan: WorkerExecutionPlan,
): ResolvedWorkerProfile {
	const toolNames = plan.toolManifests.map((manifest) => manifest.toolName);
	if (isDeepStrictEqual(shipment.profile.toolNames, toolNames)) return shipment;
	const profile: OrchestrationProfile = {
		...shipment.profile,
		toolNames,
		profileId: adaptiveProfileId({
			baseProfileId: shipment.profile.profileId,
			toolNames,
		}),
	};
	return { ...shipment, profile };
}

/** Link the compiled verifier and apply any persistent bot soul to the admitted worker, so every turn of that worker (mailbox reuse, queued dispatch, retry, restart recovery) opens its system prompt with it, before the profile soul. It is kept apart from the profile soul: the profile soul is what a child inherits and is held to, the bot's soul is this worker's alone. The soul is judged again here because this is where it becomes standing instructions: the stored record can have been edited by hand. The soul has no size limit of its own; the two souls together must fit the worker contract limit and, with the subagent core, the model's system prompt budget, or the executor would fail on the first provider request. Each refusal is a skip reason that names the limit exceeded, never a throw. */
export function bindCompiledWorker(
	worker: ResolvedWorkerProfile,
	verifier: ResolvedWorkerProfile | undefined,
	botSoul: string | undefined,
	systemPromptMaxChars: number | undefined,
): { ok: true; shipment: ResolvedWorkerProfile } | { ok: false; skipReason: string } {
	if (
		verifier?.verifierProviderPolicy?.requireIndependentProvider &&
		!areProvidersIndependent(worker.model.provider, verifier.model.provider)
	)
		return { ok: false, skipReason: "independent_verifier_unavailable:provider_collision" };
	const shipment = verifier ? bindCompiledVerifierIdentity(worker, verifier.profile.profileId) : worker;
	if (botSoul === undefined) return { ok: true, shipment };
	const checked = checkSoulText(botSoul);
	if (!checked.ok) return { ok: false, skipReason: `bot_soul_invalid:${checked.reason}` };
	if (checked.soul === undefined) return { ok: true, shipment };
	const soul = workerPromptSoul({ soul: shipment.soul, botSoul: checked.soul }) ?? "";
	if (soul.length > MAX_WORKER_SOUL_LENGTH) {
		return {
			ok: false,
			skipReason: `bot_soul_exceeds_worker_contract_limit:the bot soul and the profile soul total ${soul.length} characters; the worker contract limit (MAX_WORKER_SOUL_LENGTH) is ${MAX_WORKER_SOUL_LENGTH}`,
		};
	}
	// Separator included: the prompt is the core, a blank line, then the soul.
	const minimumPromptChars = sealSystemPrompt(SUBAGENT_CORE_SYSTEM_PROMPT).length + 2 + soul.length;
	if (systemPromptMaxChars !== undefined && minimumPromptChars > systemPromptMaxChars) {
		return {
			ok: false,
			skipReason: `bot_soul_exceeds_prompt_budget:the sealed worker core and the soul take ${minimumPromptChars} characters; this model's system prompt budget (systemPromptMaxChars) is ${systemPromptMaxChars}`,
		};
	}
	return { ok: true, shipment: { ...shipment, botSoul: checked.soul } };
}

/** Only explicit inheritance carries a long-running foreground mode into a fresh worker or bot. */
export function workerForegroundLevel(
	model: Model<Api>,
	level: OrchestrationThinkingLevel | undefined,
	policy: WorkerThinkingPolicy = DEFAULT_WORKER_DELEGATION_THINKING,
): OrchestrationThinkingLevel {
	return level !== undefined && (level !== "persistent" || policy === "inherit")
		? level
		: resolveModelThinkingLevel(model, undefined);
}

/** Step down on the foreground model before clamping to a routed model. Keep reasoning on when already at its floor. */
export function workerInheritedThinking(
	model: Model<Api>,
	level: OrchestrationThinkingLevel | undefined,
	policy: WorkerThinkingPolicy = DEFAULT_WORKER_DELEGATION_THINKING,
): OrchestrationThinkingLevel {
	const current = workerForegroundLevel(model, level, policy);
	if (policy === "inherit" || current === "off" || current === "minimal") return current;
	const next = stepThinkingLevel(current, "down", getThinkingCapabilities(model));
	return next && next !== "off" ? next : current;
}

/** The model a fresh worker for `role` would run on now, by the same choice admission makes: the owner's pin for the role, else account routing, else the foreground model. */
export function previewWorkerModel(input: {
	foregroundModel: Model<Api>;
	pin: OrchestrationModelBinding | undefined;
	routing: WorkerAccountRouting;
	role: string;
	modelRegistry: WorkerAuthorityResolverModelSource;
	isModelExhausted: (model: Model<Api>) => boolean;
	isModelLimited?: (model: Model<Api>) => boolean;
}): Model<Api> {
	if (input.pin) return input.modelRegistry.find(input.pin.provider, input.pin.modelId) ?? input.foregroundModel;
	return selectRoutedWorkerModel(input) ?? input.foregroundModel;
}

function appendForegroundFallback(
	routed: Model<Api>[],
	input: Parameters<typeof selectRoutedWorkerModel>[0],
): Model<Api>[] {
	if (
		routed.length > 0 &&
		input.routing.account === "other" &&
		input.modelRegistry.hasConfiguredAuth(input.foregroundModel) &&
		!input.isModelExhausted(input.foregroundModel) &&
		deriveModelCapabilityProfile({ contextWindow: input.foregroundModel.contextWindow }).backgroundLanesEnabled &&
		!input.isModelLimited?.(input.foregroundModel) &&
		!routed.some(
			(entry) => entry.provider === input.foregroundModel.provider && entry.id === input.foregroundModel.id,
		)
	) {
		routed.push(input.foregroundModel);
	}
	return routed;
}

/** The model a fresh, unpinned worker runs on under `account: "other"`: the first routing candidate (`provider` or `provider/modelId`, in the configured order, then every other authenticated provider in catalog order) that is not the foreground's provider, has configured auth, and is not exhausted. Undefined when no alternative exists, in which case the worker inherits the foreground. */
export function selectRoutedWorkerModel(input: {
	foregroundModel: Model<Api>;
	routing: WorkerAccountRouting;
	/** The worker's role; a `routeProvidersByRole` list for it replaces `routeProviders`. */
	role?: string;
	modelRegistry: WorkerAuthorityResolverModelSource;
	isModelExhausted: (model: Model<Api>) => boolean;
	isModelLimited?: (model: Model<Api>) => boolean;
}): Model<Api> | undefined {
	return collectRoutedWorkerModels(input, 1)[0];
}

export function isStickyWorkhorseModel(provider: string, modelId: string): boolean {
	return isStickyWorkhorseModelId(provider, modelId);
}

interface RoutedWorkerEntry {
	readonly model: Model<Api>;
	/** True when the entry resolved dynamically from a bare provider or automatic routing (may promote effort siblings). */
	readonly dynamicFamily: boolean;
}

function isEligibleRoutedWorkerModel(
	model: Model<Api>,
	input: {
		modelRegistry: WorkerAuthorityResolverModelSource;
		isModelExhausted: (model: Model<Api>) => boolean;
		isModelLimited?: (model: Model<Api>) => boolean;
	},
): boolean {
	if (!input.modelRegistry.hasConfiguredAuth(model) || input.isModelExhausted(model)) return false;
	if (!isEligibleAgentModel(model, { requireBackgroundLanes: true })) return false;
	// A candidate whose account is limited right now (a 429 a sibling saw, an exhausted window)
	// is skipped for this dispatch: the ledger is a scheduler input, not only a wait.
	if (input.isModelLimited?.(model)) return false;
	return true;
}

function collectRoutedWorkerEntries(
	input: {
		foregroundModel: Model<Api>;
		routing: WorkerAccountRouting;
		role?: string;
		preferredEffort?: OrchestrationThinkingLevel;
		modelRegistry: WorkerAuthorityResolverModelSource;
		isModelExhausted: (model: Model<Api>) => boolean;
		isModelLimited?: (model: Model<Api>) => boolean;
	},
	limit: number,
): RoutedWorkerEntry[] {
	const found: RoutedWorkerEntry[] = [];
	const add = (model: Model<Api> | undefined, dynamicFamily: boolean): boolean => {
		if (model && !found.some((entry) => entry.model.provider === model.provider && entry.model.id === model.id)) {
			found.push({ model, dynamicFamily });
		}
		return found.length >= limit;
	};
	if (input.routing.account !== "other" || input.foregroundModel.provider === "faux") return found;
	const { foregroundModel, modelRegistry } = input;
	const configuredOrder =
		(input.role !== undefined ? input.routing.routeProvidersByRole?.[input.role] : undefined) ??
		input.routing.routeProviders;
	const available = modelRegistry.getAvailable();
	// Automatic candidates are ACCOUNTS: providers with a stored credential (OAuth or API key). A
	// provider that merely needs no auth (a local llama-cpp server, a models.json entry with a
	// placeholder key) is not a separate budget and would swallow a worker wave the owner never
	// pointed at it; the owner can still name such a provider explicitly in `routeProviders`.
	const isAccount = (provider: string): boolean => modelRegistry.authStorage.hasAuth(provider);
	// Subscriptions are always preferred: a provider reached only by an API key joins a worker wave when the owner names it in
	// `routeProviders` (an explicit choice), never because the harness found a key lying there.
	const isSubscription = (provider: string): boolean => modelRegistry.authStorage.get(provider)?.type === "oauth";
	const isForegroundExact = (model: Model<Api>): boolean =>
		model.provider === foregroundModel.provider && model.id === foregroundModel.id;

	const selectDynamicForProvider = (
		provider: string,
		options: { explicit: boolean; allowForegroundProvider: boolean },
	): Model<Api> | undefined => {
		if (!options.explicit && !isSubscription(provider)) return undefined;
		if (!options.allowForegroundProvider && provider === foregroundModel.provider) return undefined;
		const eligible = available.filter(
			(model) =>
				model.provider === provider && !isForegroundExact(model) && isEligibleRoutedWorkerModel(model, input),
		);
		return selectLatestProviderModel(provider, eligible, {
			tier: "workhorse",
			preferredEffort: input.preferredEffort,
			requireBackgroundLanes: true,
		});
	};

	const selectExact = (provider: string, modelId: string, explicit: boolean): Model<Api> | undefined => {
		if (!explicit && !isSubscription(provider)) return undefined;
		const model = modelRegistry.find(provider, modelId);
		if (!model || isForegroundExact(model) || !isEligibleRoutedWorkerModel(model, input)) return undefined;
		return model;
	};

	if (configuredOrder.length > 0) {
		for (const entry of configuredOrder) {
			const slash = entry.indexOf("/");
			if (slash > 0) {
				if (add(selectExact(entry.slice(0, slash), entry.slice(slash + 1), true), false)) return found;
			} else {
				// An explicit bare provider resolves dynamically to the latest eligible workhorse on that provider,
				// excluding only the exact foreground model id rather than rejecting the whole provider.
				if (add(selectDynamicForProvider(entry, { explicit: true, allowForegroundProvider: true }), true))
					return found;
			}
		}
	} else {
		for (const provider of DEFAULT_WORKHORSE_PROVIDER_ORDER) {
			if (add(selectDynamicForProvider(provider, { explicit: false, allowForegroundProvider: true }), true)) {
				return found;
			}
		}
	}

	const seen = new Set<string>();
	for (const model of available) {
		if (seen.has(model.provider)) continue;
		seen.add(model.provider);
		if (!isAccount(model.provider)) continue;
		if (add(selectDynamicForProvider(model.provider, { explicit: false, allowForegroundProvider: false }), true)) {
			return found;
		}
	}
	return found;
}

function collectRoutedWorkerModels(
	input: Parameters<typeof collectRoutedWorkerEntries>[0],
	limit: number,
): Model<Api>[] {
	return collectRoutedWorkerEntries(input, limit).map((entry) => entry.model);
}

function selectModelBinding(
	modelPin: OrchestrationModelBinding | undefined,
	authority: WorkerDelegationAuthorityRequest | undefined,
	base: ResolvedWorkerProfile | undefined,
	foregroundModel: Model<Api> | undefined,
	foregroundThinkingLevel: OrchestrationThinkingLevel | undefined,
	foregroundThinkingPolicy: WorkerThinkingPolicy,
	modelRegistry: WorkerAuthorityResolverModelSource,
	accountRouting: WorkerAccountRouting,
	isModelExhausted: (model: Model<Api>) => boolean,
	isModelLimited: ((model: Model<Api>) => boolean) | undefined,
	isModelAllowed: ((model: Model<Api>) => boolean) | undefined,
	routeChoice: OrchestrationModelBinding | undefined,
	rankRoutedModels: WorkerAuthorityResolutionInput["rankRoutedModels"],
):
	| {
			binding: OrchestrationModelBinding;
			/** Where the worker moves, in order, when its model's account is out of quota or its login is unusable: the routed order, or a base's own ordered policy. An explicit caller model, an owner pin and a fixed policy have none. */
			fallbacks: OrchestrationModelBinding[];
	  }
	| undefined {
	if (modelPin) return { binding: modelPin, fallbacks: [] };
	const preferredEffort =
		authority?.thinkingLevel ??
		(foregroundModel && workerInheritedThinking(foregroundModel, foregroundThinkingLevel, foregroundThinkingPolicy));
	// Routing applies only to a fresh worker nothing has bound: no pin, no authority model, no
	// profile binding. An authored choice is never moved to another account.
	if (!authority?.model && !base && foregroundModel) {
		const role = defaultWorkerRole(authority, base);
		const routeInput = {
			foregroundModel,
			routing: accountRouting,
			role,
			preferredEffort,
			modelRegistry,
			isModelExhausted,
			isModelLimited,
		};
		const entries = collectRoutedWorkerEntries(routeInput, Number.POSITIVE_INFINITY);
		const dynamicFamilyRefs = new Set(
			entries.filter((entry) => entry.dynamicFamily).map((entry) => formatModelRef(entry.model)),
		);
		const eligible = appendForegroundFallback(
			entries.map((entry) => entry.model),
			routeInput,
		);
		// Evidence orders the subscription-filtered list; it never adds or removes a candidate.
		const routed = rankRoutedModels
			? rankRoutedModels(eligible, { role, write: authority?.readOnly !== true })
			: eligible;
		if (routed.length > 0) {
			const explicitThinking = authority?.thinkingLevel;
			const bind = (model: Model<Api>): OrchestrationModelBinding => ({
				provider: model.provider,
				modelId: model.id,
				thinkingLevel: resolveModelThinkingLevel(
					model,
					explicitThinking === undefined && isStickyWorkhorseModel(model.provider, model.id)
						? "high"
						: preferredEffort,
				),
			});
			const order = routed.map(bind);
			// An explicit effort request can select a capable sibling on the same routed account. Pins and explicitly named models bypass this path.
			if (explicitThinking && order[0]?.thinkingLevel !== explicitThinking) {
				const primary = routed[0]!;
				const routedSibling = resolveAntigravityEffortSibling(primary, explicitThinking, routed);
				if (routedSibling) {
					const siblingIndex = routed.findIndex(
						(candidate) => candidate.provider === routedSibling.provider && candidate.id === routedSibling.id,
					);
					if (siblingIndex > 0) order.unshift(...order.splice(siblingIndex, 1));
				} else if (dynamicFamilyRefs.has(formatModelRef(primary))) {
					// Only bare-provider or automatic routing promotes from the live registry; explicit `provider/modelId`
					// routes never substitute an unlisted sibling.
					const registrySiblings = modelRegistry
						.getAvailable()
						.filter(
							(candidate) =>
								candidate.provider === primary.provider &&
								!(candidate.provider === foregroundModel.provider && candidate.id === foregroundModel.id) &&
								isEligibleRoutedWorkerModel(candidate, routeInput) &&
								(!isModelAllowed || isModelAllowed(candidate)),
						);
					const sibling = resolveAntigravityEffortSibling(primary, explicitThinking, registrySiblings);
					if (sibling) order.unshift(bind(sibling));
				}
			}
			// The harness's own choice moves to the front; the routed order behind it stays the worker's way out.
			const chosen = routeChoice
				? order.findIndex(
						(entry) => entry.provider === routeChoice.provider && entry.modelId === routeChoice.modelId,
					)
				: -1;
			if (routeChoice && chosen >= 0) {
				order.splice(chosen, 1);
				order.unshift(structuredClone(routeChoice));
			}
			const [first, ...rest] = order;
			return { binding: first!, fallbacks: rest };
		}
	}
	// A base's own ordered policy (an owner profile's list, or a routed worker's admitted order on reuse) stays its way
	// out; an explicit caller model and a fixed policy keep none.
	const baseFallbacks = (binding: OrchestrationModelBinding): OrchestrationModelBinding[] =>
		!authority?.model && base?.profile.modelPolicy.mode === "ordered-fallback"
			? base.profile.modelPolicy.candidates
					.filter((candidate) => candidate.provider !== binding.provider || candidate.modelId !== binding.modelId)
					.map((candidate) => structuredClone(candidate))
			: [];
	if (routeChoice) return { binding: structuredClone(routeChoice), fallbacks: baseFallbacks(routeChoice) };
	const provider = authority?.model?.provider ?? base?.modelBinding.provider ?? foregroundModel?.provider;
	const modelId = authority?.model?.modelId ?? base?.modelBinding.modelId ?? foregroundModel?.id;
	if (!provider || !modelId) return undefined;
	const authored = (binding: OrchestrationModelBinding) => ({ binding, fallbacks: baseFallbacks(binding) });
	const sameAsBase = provider === base?.modelBinding.provider && modelId === base.modelBinding.modelId;
	const selectedModel = modelRegistry.find(provider, modelId);
	// Only the branch that copies the FOREGROUND level is subject to the thinking policy: an
	// authority pin and a profile binding are authored choices and stay exactly as written.
	const thinkingLevel =
		authority?.thinkingLevel ??
		(sameAsBase
			? base.modelBinding.thinkingLevel
			: isStickyWorkhorseModel(provider, modelId) && selectedModel
				? resolveModelThinkingLevel(selectedModel, "high")
				: foregroundModel && provider === foregroundModel.provider && modelId === foregroundModel.id
					? resolveModelThinkingLevel(foregroundModel, preferredEffort)
					: selectedModel
						? resolveModelThinkingLevel(selectedModel, undefined)
						: "off");
	return authored({ provider, modelId, thinkingLevel });
}

/** The role a worker runs as when the caller names none: an authored role, else the base profile's, else what the grant makes it. A `readOnly` worker cannot change files, so it explores and reports; judging it as an implementer is what made supervision call a healthy review "stalled". */
export function defaultWorkerRole(
	authority: Pick<WorkerDelegationAuthorityRequest, "role" | "readOnly" | "shellReadOnly" | "readPaths"> | undefined,
	base?: Pick<ResolvedWorkerProfile, "profile">,
): WorkerRole {
	const constrainedRead = authority?.readOnly || authority?.shellReadOnly || authority?.readPaths !== undefined;
	return authority?.role ?? base?.profile.role ?? (constrainedRead ? "explorer" : "implementer");
}

const ADAPTIVE_PROFILE_PREFIX = "adaptive-";

export function adaptiveProfileId(value: object): string {
	return `${ADAPTIVE_PROFILE_PREFIX}${sha256Json(value).slice(0, 32)}`;
}

/** Whether a profile id was compiled from admission rather than registered: the one place that prefix is read. */
export function isAdaptiveProfileId(profileId: string): boolean {
	return profileId.startsWith(ADAPTIVE_PROFILE_PREFIX);
}

/** Whether two admissions of one request compiled the same worker, apart from where it works. A registered profile is the same by its id. An adaptive profile's id hashes its workspace and its write paths, so the same request admitted for another directory (a worktree lane in place of the shared checkout) carries another id by design: such a pair is the same worker when everything else it was compiled with is equal. The two compile instants are not part of that. */
export function sameWorkerApartFromPlace(left: OrchestrationProfile, right: OrchestrationProfile): boolean {
	if (!isAdaptiveProfileId(left.profileId) || !isAdaptiveProfileId(right.profileId))
		return left.profileId === right.profileId;
	const apartFromPlace = (profile: OrchestrationProfile) => {
		const {
			profileId: _id,
			workspacePath: _place,
			writePaths: _writes,
			createdAt: _made,
			updatedAt: _changed,
			...rest
		} = profile;
		return rest;
	};
	return isDeepStrictEqual(apartFromPlace(left), apartFromPlace(right));
}

function tokenBudgetFloorFailure(maxTokens: number | undefined): string | undefined {
	return maxTokens !== undefined && maxTokens < MIN_VIABLE_WORKER_TOKEN_BUDGET
		? `token_budget_below_floor:requested=${maxTokens},min=${MIN_VIABLE_WORKER_TOKEN_BUDGET}`
		: undefined;
}

/** What the rules for an explicitly requested model read: both a worker's admission and a bot's own session apply them. */
export type ExplicitModelAdmissionInput = Pick<
	WorkerAuthorityResolutionInput,
	| "authority"
	| "base"
	| "modelPin"
	| "modelRegistry"
	| "foregroundModel"
	| "accountRouting"
	| "modelUnusableCause"
	| "isModelAllowed"
>;

/** The refusal of a model the owner's model policy disallows, when an explicit request names it. */
export function modelNotAllowedReason(model: Model<Api>): string {
	return `worker_model_not_allowed:${formatModelRef(model)}`;
}

/** Subscription models are always preferred: an explicit model on a provider paid by API key runs only when the owner chose it. The owner's channels are a pin (never reaches here), `routeProviders` (by provider or `provider/modelId`, global or for the worker's role), the session's own provider, and a model the owner themselves picked (`authority.modelChosenBy`). Anything else, while an allowed subscription model is usable now, is refused rather than moved: an explicit model is a request, so running another one would be a mislabelled success. Undefined = fine. */
export function explicitMeteredModelRefusal(input: ExplicitModelAdmissionInput): string | undefined {
	const refused = meteredModelRefusalFacts(input);
	return refused
		? `worker_model_metered:${refused.ref}:${refused.ref} is paid by API key and the owner has not chosen it for workers while subscription models are usable. Use a subscription model such as ${refused.alternatives.join(", ")}, or add ${refused.provider} to workerDelegation.routeProviders.`
		: undefined;
}

/** The facts of `explicitMeteredModelRefusal`'s refusal (the model, the usable subscription models), for a caller's own words. */
export function meteredModelRefusalFacts(
	input: ExplicitModelAdmissionInput,
): { readonly ref: string; readonly provider: string; readonly alternatives: readonly string[] } | undefined {
	const requested = input.authority?.model;
	if (!requested || input.modelPin || input.authority?.modelChosenBy === "owner") return undefined;
	const { modelRegistry } = input;
	const model = modelRegistry.find(requested.provider, requested.modelId);
	// An unknown model is refused later with its own cause; a free model (local, zero price) costs nothing to run.
	if (!model || (model.cost.input <= 0 && model.cost.output <= 0)) return undefined;
	const isSubscription = (provider: string): boolean => modelRegistry.authStorage.get(provider)?.type === "oauth";
	if (isSubscription(model.provider) || input.foregroundModel?.provider === model.provider) return undefined;
	const routing = input.accountRouting;
	const role = defaultWorkerRole(input.authority, input.base);
	const named = [...(routing?.routeProviders ?? []), ...(routing?.routeProvidersByRole?.[role] ?? [])];
	if (named.some((entry) => entry === model.provider || entry === formatModelRef(model))) return undefined;
	const usable = modelRegistry
		.getAvailable()
		.filter(
			(candidate) =>
				isSubscription(candidate.provider) &&
				modelRegistry.hasConfiguredAuth(candidate) &&
				!input.modelUnusableCause(candidate) &&
				(!input.isModelAllowed || input.isModelAllowed(candidate)),
		);
	if (usable.length === 0) return undefined;
	const ref = formatModelRef(model);
	const alternatives = [...new Map(usable.map((candidate) => [candidate.provider, candidate])).values()]
		.slice(0, 3)
		.map(formatModelRef);
	harnessLog.info("delegation", "an explicit API-key model was refused while subscription models are usable", () => ({
		model: ref,
		subscriptionProviders: new Set(usable.map((candidate) => candidate.provider)).size,
	}));
	return { ref, provider: model.provider, alternatives };
}

/** A deep plan step raises each fresh model's effort once. Replay, lane relocation and fit checks reuse routeChoice. */
function planBinding(
	input: WorkerAuthorityResolutionInput,
	model: Model<Api>,
	binding: OrchestrationModelBinding,
): OrchestrationModelBinding {
	if (
		input.planStep?.deep !== true ||
		input.modelPin ||
		input.orchestratorRole ||
		input.base ||
		input.authority?.thinkingLevel !== undefined ||
		isDeepStrictEqual(input.routeChoice, binding)
	)
		return binding;
	const thinkingLevel = stepThinkingLevel(binding.thinkingLevel, "up", getThinkingCapabilities(model));
	return thinkingLevel ? { ...binding, thinkingLevel } : binding;
}

/** Materialize free-form model choices as one immutable profile-shaped execution snapshot. */
export function resolveWorkerAuthority(input: WorkerAuthorityResolutionInput): WorkerAuthorityResolution {
	const isModelExhausted = (model: Model<Api>) => input.modelUnusableCause(model) !== undefined;
	const meteredRefusal = explicitMeteredModelRefusal(input);
	if (meteredRefusal) return { ok: false, reason: meteredRefusal };
	const roleProfile = input.orchestratorRole;
	const executionCeilings = [
		roleProfile?.profile,
		input.base?.profile.preserveExecutionCeiling ? input.base.profile : undefined,
	].filter((profile): profile is OrchestrationProfile => profile !== undefined);
	const selected = selectModelBinding(
		input.modelPin,
		input.authority,
		roleProfile ?? input.base,
		input.foregroundModel,
		input.foregroundThinkingLevel,
		input.foregroundThinkingPolicy ?? DEFAULT_WORKER_DELEGATION_THINKING,
		input.modelRegistry,
		input.accountRouting ?? { account: DEFAULT_WORKER_DELEGATION_ACCOUNT, routeProviders: [] },
		isModelExhausted,
		input.isModelLimited,
		input.isModelAllowed,
		roleProfile ? undefined : input.routeChoice,
		input.rankRoutedModels,
	);
	if (!selected) {
		harnessLog.warn("delegation", "no model could be chosen for a worker", () => ({
			foreground: input.foregroundModel ? formatModelRef(input.foregroundModel) : null,
			account: input.accountRouting?.account,
		}));
		return { ok: false, reason: "orchestration_model_required" };
	}
	const { binding } = selected;
	const bound = resolvePinnedOrchestrationModelResolution(binding, input.modelRegistry, (model) =>
		input.modelUnusableCause(model),
	);
	if (!bound.ok) {
		return {
			ok: false,
			reason: `orchestration_model_unavailable:${formatOrchestrationModelRefusals(bound.refusals)}`,
		};
	}
	const boundModel = bound.resolved;
	// The owner's model policy outranks any binding, pins included: the work is reallocated to an
	// allowed model instead of running on one the owner ruled out.
	let resolvedModel = boundModel;
	// A routed worker keeps its routing order as an ordered-fallback policy: a quota failure moves it to
	// the next candidate on retry. An owner-policy reallocation below is a single allowed model.
	// The owner's model policy bounds the fallbacks as it bounds the first choice.
	const fallbacks: OrchestrationModelBinding[] = [];
	if (input.isModelAllowed && !input.isModelAllowed(boundModel.model)) {
		// An explicit caller model is a request, not a default: running a different model would hide the
		// refusal behind a mislabelled success, so it fails closed and names the model and its way out.
		if (!input.modelPin && input.authority?.model !== undefined) {
			return { ok: false, reason: modelNotAllowedReason(boundModel.model) };
		}
		// The pool may offer none (a fresh setup has no router pool); the session's own model runs, so it is allowed to work.
		const allocated =
			input.allocateAllowedModel?.() ??
			(input.foregroundModel && input.isModelAllowed(input.foregroundModel) ? input.foregroundModel : undefined);
		let allowed = allocated;
		if (input.excludeLeadModels?.length) {
			const availableAllowed = input.modelRegistry
				.getAvailable()
				.filter(
					(model) =>
						input.modelRegistry.isModelInProviderScope(model) &&
						input.isModelAllowed!(model) &&
						input.modelUnusableCause(model) === undefined,
				);
			const excluded = input.excludeLeadModels.map((item) => ({ provider: item.provider, id: item.modelId }));
			const choice = selectReviewerSubagentModel(excluded[0]!, availableAllowed, undefined, excluded);
			if (choice.mode === "distinct_subagent") {
				allowed = availableAllowed.find((model) => formatModelRef(model) === choice.modelRef) ?? allowed;
			}
		}
		harnessLog.info("delegation", "the worker's model was outside the owner's policy", () => ({
			wanted: formatModelRef(boundModel.model),
			reallocatedTo: allowed ? formatModelRef(allowed) : null,
			foreground: input.foregroundModel ? formatModelRef(input.foregroundModel) : null,
			foregroundAllowed: input.foregroundModel ? input.isModelAllowed?.(input.foregroundModel) : null,
			account: input.accountRouting?.account,
			routeProviders: input.accountRouting?.routeProviders,
		}));
		if (!allowed) return { ok: false, reason: "orchestration_model_policy_no_allowed_model" };
		resolvedModel = {
			model: allowed,
			binding: {
				provider: allowed.provider,
				modelId: allowed.id,
				thinkingLevel: resolveModelThinkingLevel(allowed, boundModel.binding.thinkingLevel),
			},
		};
	} else {
		for (const fallback of selected.fallbacks) {
			const model = input.modelRegistry.find(fallback.provider, fallback.modelId);
			if (model && (!input.isModelAllowed || input.isModelAllowed(model)))
				fallbacks.push(planBinding(input, model, fallback));
		}
	}
	const modelBinding = planBinding(input, resolvedModel.model, resolvedModel.binding);
	const requiredBinding = input.modelPin ?? roleProfile?.modelBinding;
	if (
		requiredBinding &&
		((input.authority?.model !== undefined &&
			(input.authority.model.provider !== requiredBinding.provider ||
				input.authority.model.modelId !== requiredBinding.modelId)) ||
			(input.authority?.thinkingLevel !== undefined &&
				input.authority.thinkingLevel !== requiredBinding.thinkingLevel))
	) {
		return {
			ok: false,
			reason: `worker_model_pin_conflict:${defaultWorkerRole(input.authority, input.base)}`,
		};
	}

	const inheritedForegroundToolNames = mapToolNamesForPlatform(
		input.foregroundToolNames ?? input.foregroundEnvelope?.allowedTools ?? DEFAULT_TOOL_NAMES,
	).filter(
		(toolName) =>
			AVAILABLE_TOOL_NAMES.has(toolName) &&
			!WORKER_ROOT_MEMORY_TOOL_NAMES.has(toolName) &&
			// A chat read is granted by name, never inherited from the foreground.
			!WORKER_CHAT_NAVIGATION_TOOL_NAME_SET.has(toolName),
	);
	const requestedForbiddenTool = input.authority?.toolNames?.find((toolName) =>
		WORKER_ROOT_MEMORY_TOOL_NAMES.has(toolName),
	);
	if (requestedForbiddenTool) {
		return { ok: false, reason: `orchestration_tool_unavailable:${requestedForbiddenTool}` };
	}
	const baseForbiddenTool = input.base?.profile.toolNames.find((toolName) =>
		WORKER_ROOT_MEMORY_TOOL_NAMES.has(toolName),
	);
	if (baseForbiddenTool) {
		return { ok: false, reason: `orchestration_tool_unavailable:${baseForbiddenTool}` };
	}
	// A parent with bash lends the catalog read tools natively (see lendableToolSurface); a request
	// for grep/find/ls/repo_read is therefore satisfied with read authority, never with bash.
	const inheritedSurfaceNames = lendableToolSurface(
		input.base ? input.base.profile.toolNames : inheritedForegroundToolNames,
	);
	const configuredToolNames = mapToolNamesForPlatform(
		input.authority?.toolNames ?? input.base?.profile.toolNames ?? inheritedSurfaceNames,
	).filter((toolName) => !WORKER_ROOT_MEMORY_TOOL_NAMES.has(toolName));
	// The parent brokers local messages separately from its own external chat tool surface.
	// Explicit tool lists and profiles remain exact.
	const defaultBotMessaging =
		!input.base &&
		input.authority?.toolNames === undefined &&
		input.workerToolAdapterNames?.includes(BOT_MESSAGE_TOOL_NAME) === true;
	if (defaultBotMessaging) configuredToolNames.push(BOT_MESSAGE_TOOL_NAME);
	const deniedForegroundTools = new Set(input.base ? [] : (input.foregroundEnvelope?.deniedTools ?? []));
	const requestedToolNames = [
		...new Set(
			(input.yolo
				? [
						"read",
						"grep",
						"find",
						"ls",
						"repo_read",
						LOOKUP_TOOL_NAME,
						"write",
						"edit",
						"python",
						STABLE_SHELL_TOOL_NAME,
						...(input.workerToolAdapterNames ?? []),
						...configuredToolNames,
					]
				: configuredToolNames
			).filter((toolName) => toolName !== "delegate" && (input.yolo || !deniedForegroundTools.has(toolName))),
		),
	];
	const uniqueToolNames = filterToolNamesForCapability(
		requestedToolNames,
		deriveModelCapabilityProfile({ contextWindow: resolvedModel.model.contextWindow }),
		resolvedModel.model,
	);
	for (const ceiling of executionCeilings) {
		const roleTools = new Set(mapToolNamesForPlatform(ceiling.toolNames));
		for (let i = uniqueToolNames.length - 1; i >= 0; i--) {
			if (!roleTools.has(uniqueToolNames[i]!)) uniqueToolNames.splice(i, 1);
		}
	}
	// Worker shell is a host guarantee, independent of the parent's surface and task-level narrowing.
	if (!uniqueToolNames.includes(STABLE_SHELL_TOOL_NAME)) uniqueToolNames.push(STABLE_SHELL_TOOL_NAME);
	if (input.authority?.toolNames?.includes("delegate")) {
		return { ok: false, reason: "orchestration_tool_unavailable:delegate" };
	}
	const unavailableTools = uniqueToolNames.filter((toolName) => !AVAILABLE_TOOL_NAMES.has(toolName));
	if (unavailableTools.length > 0) {
		return { ok: false, reason: `orchestration_tool_unavailable:${unavailableTools.join(",")}` };
	}
	if (!input.yolo && input.authority?.toolNames !== undefined) {
		const inheritedSurface = new Set(inheritedSurfaceNames);
		const foregroundTools = input.foregroundToolNames ?? input.foregroundEnvelope?.allowedTools ?? DEFAULT_TOOL_NAMES;
		// The bounded memory reads (memory_read, zoom, date) may be granted when the foreground reads memory itself.
		const uninheritedTools = uniqueToolNames.filter(
			(toolName) =>
				toolName !== STABLE_SHELL_TOOL_NAME &&
				!inheritedSurface.has(toolName) &&
				!(
					lendsMemoryReadTool(foregroundTools, toolName) &&
					input.foregroundEnvelope?.capabilities.includes("memory.query") === true
				) &&
				!(
					!input.base &&
					toolName === BOT_MESSAGE_TOOL_NAME &&
					input.workerToolAdapterNames?.includes(BOT_MESSAGE_TOOL_NAME) &&
					input.authority?.capabilities?.includes("workflow.message")
				) &&
				!(
					!input.base &&
					toolName === "artifact_retrieve" &&
					input.artifactRetrieveAvailable === true &&
					uniqueToolNames.some((name) => PACKED_TOOL_OUTPUT_TOOLS.has(name))
				),
		);
		if (uninheritedTools.length > 0) {
			return { ok: false, reason: `orchestration_tool_unavailable:${uninheritedTools.join(",")}` };
		}
	}
	const capabilities = new Set<HarnessCapability>(
		input.authority?.capabilities ??
			input.base?.profile.capabilityCeiling ??
			input.foregroundEnvelope?.capabilities ??
			DEFAULT_CAPABILITIES,
	);
	capabilities.delete("workflow.delegate");
	capabilities.delete("memory.mutate");
	if (defaultBotMessaging && input.authority?.capabilities === undefined) capabilities.add("workflow.message");
	if (input.yolo) {
		for (const capability of YOLO_WORKER_CAPABILITIES) {
			capabilities.add(capability);
		}
	}
	// A third party's words never reach the owner's settings or the owner's bots: YOLO and the default grant do not add them back.
	if (input.thirdParty === true) {
		capabilities.delete("settings.read");
		capabilities.delete("workflow.message");
	}
	// A parent that may run processes can already read its repository through git; the read grain
	// of that authority is lent alongside. An explicit capability list or a base profile stays exact.
	if (
		!input.authority?.capabilities &&
		!input.base &&
		(capabilities.has("process.exec") || capabilities.has("tests.execute"))
	) {
		capabilities.add("repo.read");
	}
	for (const profile of executionCeilings) {
		const ceiling = new Set(profile.capabilityCeiling);
		for (const capability of capabilities) if (!ceiling.has(capability)) capabilities.delete(capability);
	}
	// readOnly is the caller's promise that this worker edits nothing. It is not a permission check,
	// so YOLO keeps it: the parent may be relying on it to run workers side by side.
	const readOnly =
		input.authority?.readOnly === true ||
		input.base?.profile.readOnly === true ||
		roleProfile?.profile.readOnly === true;
	const authorityPathBase = workerAuthorityPathBase(
		input.cwd ?? process.cwd(),
		input.authority?.path,
		input.executionCwd,
	);
	// The read scope is a host-owned confinement: a worker confined to roots reads them through a read-only shell, so the
	// shell's commands cannot reach past the roots the file tools cannot reach either.
	const readPaths =
		input.authority?.readPaths !== undefined
			? resolveReadScopeEntries(authorityPathBase, input.authority.readPaths)
			: input.base?.profile.readPaths;
	// A read-only shell beside the write tools: the shell keeps `readOnly`'s rules, the file tools stay.
	const shellReadOnly =
		!readOnly &&
		(input.authority?.shellReadOnly === true ||
			roleProfile?.profile.shellReadOnly === true ||
			input.base?.profile.shellReadOnly === true ||
			readPaths !== undefined);
	if (readOnly) {
		for (const capability of capabilities) {
			if (!capabilitySurvivesReadOnly(capability)) capabilities.delete(capability);
		}
	}
	capabilities.add("process.exec");
	const capabilityList = [...capabilities];
	const toolNames: string[] = [];
	for (const toolName of uniqueToolNames) {
		const policy = getToolCapabilityPolicy(toolName);
		if (!policy) return { ok: false, reason: `orchestration_tool_unclassified:${toolName}` };
		if (envelopeHasToolCapability(capabilityList, toolName) && (!readOnly || toolSurvivesReadOnly(toolName))) {
			toolNames.push(toolName);
			continue;
		}
		if (input.authority?.toolNames !== undefined) {
			return { ok: false, reason: `orchestration_tool_capability_missing:${toolName}` };
		}
	}
	// The root's rule for its own surface: a tool whose output is packed brings artifact_retrieve, so the
	// worker's large outputs are packed too and every packed handle stays resolvable by the agent that sees it.
	// A named profile retains its authored tools plus the host-guaranteed shell.
	if (
		!input.base &&
		input.artifactRetrieveAvailable === true &&
		toolNames.some((toolName) => PACKED_TOOL_OUTPUT_TOOLS.has(toolName)) &&
		!toolNames.includes("artifact_retrieve") &&
		envelopeHasToolCapability(capabilityList, "artifact_retrieve")
	) {
		toolNames.push("artifact_retrieve");
	}
	const budget = intersectRiskBudgets(
		input.authority?.budget ?? {},
		input.base?.profile.budget ?? {},
		roleProfile?.profile.budget ?? {},
	);
	const floorFailure = tokenBudgetFloorFailure(budget.maxTokens);
	if (floorFailure) return { ok: false, reason: floorFailure };
	const role = defaultWorkerRole(input.authority, input.base);
	const delegationLimits = input.delegationLimits
		? workerDelegationLimitsOf(input.delegationLimits)
		: structuredClone(LEAF_WORKER_DELEGATION_LIMITS);
	const reportsProgress = input.reportsProgress === true;
	const reportsLeaderActions = input.reportsLeaderActions === true;
	if (reportsLeaderActions && (!readOnly || input.thirdParty !== true))
		return { ok: false, reason: "Leader action reports require a read-only placed worker with third-party origin." };
	const requestedWorkspacePath = input.authority?.path ?? input.base?.profile.workspacePath;
	const workspacePath = requestedWorkspacePath
		? resolveWorkerWorkspacePath(authorityPathBase, requestedWorkspacePath)
		: undefined;
	// Extra write roots are an explicit grant the caller (or an owner profile) names; the worker's own
	// cwd is always writable, everything else is not unless it appears here.
	const writePaths = [
		...new Set([
			...(input.base?.profile.writePaths ?? []),
			...(input.authority?.writePaths ?? []).map((entry) => resolveWorkerWorkspacePath(authorityPathBase, entry)),
		]),
	];
	const now = new Date().toISOString();
	const review = input.base?.profile.requireIndependentVerification ? input.base.profile : roleProfile?.profile;
	const verifierProviderPolicy =
		role === "verifier"
			? input.base?.verifierProviderPolicy?.requireIndependentProvider
				? input.base.verifierProviderPolicy
				: (roleProfile?.verifierProviderPolicy ?? input.base?.verifierProviderPolicy)
			: undefined;
	const maxConcurrent = Math.min(
		input.base?.profile.maxConcurrent ?? Number.MAX_SAFE_INTEGER,
		roleProfile?.profile.maxConcurrent ?? Number.MAX_SAFE_INTEGER,
	);
	const preserveExecutionCeiling = executionCeilings.length > 0;
	const descriptor = {
		...(preserveExecutionCeiling ? { preserveExecutionCeiling: true } : {}),
		...(verifierProviderPolicy ? { verifierProviderPolicy } : {}),
		...(roleProfile ? { maxConcurrent, roleLeaseTtlMs: roleProfile.profile.leaseTtlMs } : {}),
		baseProfileId: input.base?.profile.profileId ?? null,
		role,
		readOnly,
		...(shellReadOnly ? { shellReadOnly } : {}),
		binding: modelBinding,
		fallbacks,
		capabilities: [...capabilities],
		toolNames,
		budget,
		delegationLimits: delegationLimits ?? null,
		...(reportsProgress ? { reportsProgress } : {}),
		...(reportsLeaderActions ? { reportsLeaderActions: true as const } : {}),
		workspacePath: workspacePath ?? null,
		...(writePaths.length > 0 ? { writePaths } : {}),
		...(readPaths !== undefined ? { readPaths } : {}),
		resourceProfileNames: input.base?.profile.resourceProfileNames ?? [],
		dispatchProfileIds: input.base?.profile.dispatchProfileIds ?? [],
		executionPolicy: input.base?.profile.executionPolicy ?? null,
		requireIndependentVerification: review?.requireIndependentVerification ?? false,
		verificationProfileId: review?.verificationProfileId ?? null,
	};
	const maxWallClockMs = budget.maxWallClockMs ?? 0;
	const wallClockLeaseTtlMs =
		maxWallClockMs > Number.MAX_SAFE_INTEGER - 30_000 ? Number.MAX_SAFE_INTEGER : maxWallClockMs + 30_000;
	const profile: OrchestrationProfile = {
		schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
		...(preserveExecutionCeiling ? { preserveExecutionCeiling: true } : {}),
		profileId: input.base?.profile.profileId ?? "",
		description: input.base?.profile.description ?? "Admission-time adaptive agent authority",
		role,
		modelPolicy:
			fallbacks.length > 0
				? { mode: "ordered-fallback", candidates: [modelBinding, ...fallbacks] }
				: { mode: "fixed", candidates: [modelBinding] },
		capabilityCeiling: [...capabilities],
		toolNames,
		...(readOnly ? { readOnly: true } : {}),
		...(shellReadOnly ? { shellReadOnly: true } : {}),
		...(workspacePath ? { workspacePath } : {}),
		...(writePaths.length > 0 ? { writePaths } : {}),
		...(readPaths !== undefined ? { readPaths: [...readPaths] } : {}),
		resourceProfileNames: [...(input.base?.profile.resourceProfileNames ?? [])],
		dispatchProfileIds: [...(input.base?.profile.dispatchProfileIds ?? [])],
		...(input.base?.profile.executionPolicy ? { executionPolicy: input.base.profile.executionPolicy } : {}),
		delegationLimits,
		...(reportsProgress ? { reportsProgress } : {}),
		...(reportsLeaderActions ? { reportsLeaderActions: true as const } : {}),
		budget,
		maxConcurrent,
		leaseTtlMs: Math.min(
			Math.max(input.base?.profile.leaseTtlMs ?? 0, wallClockLeaseTtlMs, 90_000),
			...executionCeilings.map((profile) => profile.leaseTtlMs),
		),
		requireIndependentVerification: descriptor.requireIndependentVerification,
		...(review?.verificationProfileId ? { verificationProfileId: review.verificationProfileId } : {}),
		createdAt: input.base?.profile.createdAt ?? now,
		updatedAt: input.base?.profile.updatedAt ?? now,
	};
	const unchangedBase = input.base && isDeepStrictEqual(profile, input.base.profile);
	profile.profileId = unchangedBase ? profile.profileId : adaptiveProfileId(descriptor);
	return {
		ok: true,
		shipment: {
			...(verifierProviderPolicy ? { verifierProviderPolicy } : {}),
			model: resolvedModel.model,
			modelBinding,
			profile,
			resourcePointers: structuredClone(input.base?.resourcePointers ?? []),
			...(input.base?.soul ? { soul: input.base.soul } : {}),
		},
	};
}
