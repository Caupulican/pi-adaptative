import "../entry/register-runtime-ports.ts";
import { basename } from "node:path";
import { type Api, type Model, resolveModelThinkingLevel, type ServiceTier, streamSimple } from "@caupulican/pi-ai";
import { getOAuthProvider } from "@caupulican/pi-ai/oauth";
import { registerBuiltInApiProviders } from "@caupulican/pi-ai/register-builtins";
import { Agent } from "../kernel/agent.ts";
import type { CapabilityEnvelope } from "../kernel/autonomy-contracts.ts";
import { isWorkerSession } from "../kernel/boundary-ports.ts";
import { resolveFastModeServiceTier } from "../kernel/fast-mode.ts";
import { harnessLog } from "../kernel/harness-log.ts";
import type { IntegrityExtension } from "../kernel/hooks.ts";
import type { AgentStreamOptions } from "../kernel/loop-config.ts";
import { createProviderMessageConverter } from "../kernel/messages.ts";
import { SessionManager } from "../kernel/session/session-manager.ts";
import type { ThinkingLevel } from "../kernel/types.ts";
import { resolvePath } from "../utils/paths.ts";
import { createProductionAdaptiveRuntimeStack } from "./adaptive/adaptive-runtime-factory.ts";
import { AdaptiveRuntimeReadiness } from "./adaptive/adaptive-runtime-readiness.ts";
import {
	CapabilityProofRunner,
	RealCapabilityBuilder,
	RealMechanicalVerifier,
	RealWorkerDispatcher,
} from "./adaptive/index.ts";
import { AgentSession } from "./agent-session.ts";
import { type SessionHostOptions, sessionHostOptions } from "./agent-session-contracts.ts";
import { type AgentSessionRuntimeDiagnostic, createTrustedSettingsManager } from "./agent-session-services.ts";
import { formatNoModelsAvailableMessage } from "./auth-guidance.ts";
import { compileExecutionCharter, type ExecutionCharter } from "./autonomy/execution-charter.ts";
import type { SessionPrivatePathScope } from "./autonomy/worker-session-private-scope.ts";
import {
	BEDROCK_PROVIDER_ID,
	bindSavedBedrockScope,
	getActiveBedrockScope,
	isUnscopedBedrockProxy,
} from "./bedrock-scope.ts";
import { recoverBedrockSsoAuthentication } from "./bedrock-sso-login.ts";
import { PromptPrefixMonitor } from "./cache-trace.ts";
import { captureSessionAccountingOrigin } from "./cost/accounting-origin.ts";
import { sessionSemanticUsageOf } from "./cost/semantic-usage-delivery.ts";
import { SessionCoworkBinding } from "./cowork/session-binding.ts";
import { daybreakProgramForRequest } from "./daybreak.ts";
import { resolveEffectiveCompletionProfile } from "./decision/completion-profile.ts";
import { registerBashExecutionControllerFactory } from "./execution/bash-execution-port.ts";
import { DEFAULT_ACTIVE_TOOL_NAMES } from "./execution/default-tool-surface.ts";
import { registerDefaultToolCatalog } from "./execution/lane-tool-surface.ts";
import { registerAgentSessionFactory } from "./execution/runtime-ports.ts";
import { PeerReviewJournal } from "./expert-routing/peer-review-journal.ts";
import { isExtensionAllowedAtRuntime } from "./extension-import-authority.ts";
import { applyPendingProviders } from "./extensions/factory-runtime.ts";
import type {
	ExtensionRunner,
	ExtensionRuntime,
	LoadExtensionsResult,
	SessionStartEvent,
	ToolDefinition,
} from "./extensions/index.ts";
import type { MachineReader } from "./fleet/capacity/machine-room.ts";
import type { WorkerTerminalDeliveryInterposer } from "./foreground-terminal-handoff-controller.ts";
import { ObjectivePrimaryBindingError } from "./goals/goal-session-controller.ts";
import { assertGoalIdentityUnambiguous, GOAL_STATE_CUSTOM_TYPE } from "./goals/session-goal-state.ts";
import { configureHarnessLog } from "./log/configure-harness-log.ts";
import { accountModelCatalogOf } from "./model-router/account-models.ts";
import { ModelAdaptationStore } from "./models/adaptation-store.ts";
import { FitnessStore } from "./models/fitness-store.ts";
import { ModelRegistry } from "./models/model-registry.ts";
import { type ProviderConfigInput, requestAuthOrThrow } from "./models/model-registry-contract.ts";
import { findInitialModel, resolveProfileModelSettings, resolveSavedModel } from "./models/model-resolver.ts";
import { materializeRequestAuth } from "./models/request-auth.ts";
import type { InitialRouterPool } from "./models/session-model-scope.ts";
import { observeDeliveryAdmission } from "./objective-execution/delivery-intent.ts";
import type { ExecutionLoopMode, ObjectiveExecutionController } from "./objective-execution/index.ts";
import { SessionObjectiveRuntime } from "./objective-execution/session-objective-runtime.ts";
import type { OrchestrationProfile } from "./orchestration/contracts.ts";
import { resolveConfiguredOrchestrationModel } from "./orchestration/model-binding.ts";
import { canonicalPath } from "./orchestration/orchestration-homes.ts";
import {
	assertOrchestrationProfileOwnsOptions,
	validateOrchestrationProfile,
} from "./orchestration/profile-registry.ts";
import type { RuntimeUpdateController } from "./orchestration/runtime-update-controller.ts";
import { ownerSessionStorageRoots, type SessionLeaseRole } from "./orchestration/session-bundle-lifecycle.ts";
import { resolveSessionStanding, type SessionStanding, sessionCapabilities } from "./orchestration/session-standing.ts";
import { currentProviderLane } from "./provider-admission/lane-context.ts";
import type { SubscriptionAllowancePort } from "./provider-admission/subscription-allowance.ts";
import { getAttributionHeaders } from "./provider-attribution-headers.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import { DefaultResourceLoader } from "./resource-loader.ts";
import { RuntimeBuilder, type RuntimeBuilderDeps } from "./runtime-builder.ts";
import { conditionalPayloadHook } from "./secrets/credential-request-projection.ts";
import { acquireOpeningSessionLease, observeSessionCleanupRelease } from "./session-open-lease.ts";
import { registerRuntimeBuilderFactory } from "./session-runtime-ports.ts";
import { watchSessionActivation } from "./session-shutdown.ts";
import { markGuardedProviderHandoffStream } from "./session-stream-chain.ts";
import { applyResourceProfileOptions, type ResourceProfileOptions } from "./settings/resource-profile-blocks.ts";
import type { SettingsManager } from "./settings/settings-manager.ts";
import type { ResourceProfileFilterSettings } from "./settings/settings-schema.ts";
import { SystemOneSteeringPlane } from "./steering/system-one-steering-plane.ts";
import { capabilityArtifactsDir, configFile, steeringCertificatesFile } from "./storage/agent-paths.ts";
import { AuthStorage } from "./storage/auth-storage.ts";
import { getAgentDir } from "./storage/runtime-config.ts";
import { isSystemOneEnabled, type SystemOneProviderChoice, systemOneAccessFromSession } from "./system-one/access.ts";
import { readGitHead } from "./system-one/candidate-snapshot.ts";
import { projectCanonicalTruth } from "./system-one/canonical-truth.ts";
import type { FileLister } from "./system-one/code-duplicates.ts";
import type { SystemOneController } from "./system-one/controller.ts";
import { IntegrityHookCoordinator } from "./system-one/integrity-hooks.ts";
import type { SystemOneHostSource } from "./system-one/session-source.ts";
import { createSessionSystemOneController, systemOneSourceOf } from "./system-one/session-source.ts";
import { createSessionWorkEvidenceJournal, readGoalWorkDiff } from "./system-one/session-work-diff.ts";
import { VERIFICATION_OBLIGATIONS_CUSTOM_TYPE } from "./system-one/verification-obligations.ts";
import { readWorkRepositoryRoot } from "./system-one/work-diff.ts";
import { time } from "./timings.ts";
import { BashExecutionController } from "./tools/bash-execution-controller.ts";
import "./tools/bot.ts";
import "./tools/bot-mail.ts";
import "./tools/codemode.ts";
import "./tools/nested-tool-call.ts";
import "./tools/plan.ts";
import "./tools/shell-execution-session.ts";
import "./tools/skill-audit.ts";
import "./tools/task-automation.ts";
import "./tools/tool-definition-wrapper.ts";
import "../presentation/theme/theme.ts";
import type { BashOperations } from "./tools/schemas/bash.ts";
import { createToolCatalog } from "./tools/surface-builder.ts";
import { createVisualizeToolDefinition } from "./tools/visualize.ts";
import type { AgentIdentity } from "./util/agent-identity.ts";
import { SYSTEM_TIMER_SOURCE, type TimerSource } from "./util/timer-port.ts";
import type { WorktreeSyncEnginePorts } from "./worktree-sync/runtime.ts";
/** What a session is created with; its host's own decisions are `SessionHostOptions`. */
export interface CreateAgentSessionOptions extends SessionHostOptions, ResourceProfileOptions {
	/** Cancels startup and closes a constructed session before the host retires shared resources. */
	activationSignal?: AbortSignal;
	/** Working directory for project-local discovery. Default: process.cwd() */
	cwd?: string;
	/** Global config directory. Default: the session manager's (its storage roots), else ~/.pi/agent; never another. */
	agentDir?: string;
	/** Auth storage for credentials. Default: AuthStorage.create(agentDir/auth.json) */
	authStorage?: AuthStorage;
	/** Model registry. Default: ModelRegistry.create(authStorage, agentDir/models.json) */
	modelRegistry?: ModelRegistry;
	/** Model to use. Default: from settings, else first available */
	model?: Model<Api>;
	/** Thinking level. Default: from settings, then the model's declared default, else 'medium'. */
	thinkingLevel?: ThinkingLevel;
	/** Default provider processing tier for this session. Per-request options take precedence. */
	serviceTier?: ServiceTier;
	/**
	 * Whether `model` came from an explicit CLI/SDK flag (vs. profile/settings resolution).
	 * When false (default), the active profile's model is re-applied on reload so live profile
	 * edits take effect; when true, the explicit launch-time model is preserved across reloads.
	 */
	isExplicitModel?: boolean;
	/** Whether `thinkingLevel` came from an explicit flag (see isExplicitModel). */
	isExplicitThinking?: boolean;
	/** What this session is (`session-standing.ts`; docs/sdk.md "Session Standing"). Default: a root. */
	standing?: SessionStanding;
	/** @deprecated Pass `standing`. True makes the session a worker (`{ kind: "worker" }`), false a root. */
	isChildSession?: boolean;
	/** Removed: pass `standing: { kind: "bot", agentId }`. */ holdsOwnWatches?: never;
	/** The role of the session's lifetime lease; default `session`. The phone session holds `channel-host`, a bot's own `bot-host`. */
	bundleLeaseRole?: SessionLeaseRole;
	/** A host that attaches turn observers after construction calls session.startBackgroundInputs() when ready. */
	backgroundInputStartup?: "host";
	/** Models available for cycling (Ctrl+P in interactive mode) */
	scopedModels?: Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }>;
	/**
	 * The model-router candidate pool and its provenance. Omit it to let a `scopedModels` scope be
	 * the pool; an orchestration profile never narrows it.
	 */
	routerPool?: InitialRouterPool;

	/**
	 * Optional default tool suppression mode when no explicit allowlist is provided.
	 *
	 * - "all": start with no tools enabled
	 * - "builtin": disable the default built-in tools (read, bash, python, edit, write,
	 *   goal, delegate, and run_toolkit_script)
	 *   but keep extension/custom tools enabled
	 */
	noTools?: "all" | "builtin";
	/**
	 * Optional allowlist of tool names.
	 *
	 * When omitted, pi enables the shared default built-in tool surface and leaves extension/custom
	 * tools enabled unless `noTools` changes that default.
	 * When provided, only the listed tool names are enabled.
	 */
	tools?: string[];
	/** Optional denylist of tool names to disable. Applies after `tools` when both are provided. */
	excludeTools?: string[];
	/** Optional resource-profile allow/block filters for tool names. */
	toolProfileFilter?: ResourceProfileFilterSettings;
	/** Immutable owner-authored orchestration policy for this session. */
	orchestrationProfile?: OrchestrationProfile;
	/**
	 * Scopes the file tools of a session that is not a worker process like a worker's: the private harness roots
	 * (credentials, auth, settings, memory, sessions, state, channels) are denied, plus `deniedPaths`. YOLO keeps it.
	 */
	privatePathScope?: SessionPrivatePathScope;
	/** The capability ceiling its tool gate holds every call to from its first turn (a profile bot's); YOLO skips it. */
	capabilityEnvelope?: CapabilityEnvelope;
	/** The session never leaves its model (no account default, failover or replacement); its host refuses a turn it cannot run. */
	pinnedModel?: boolean;
	/** The identity the system prompt opens with; default: the main agent's (`soul.md`). */
	agentIdentity?: AgentIdentity;
	/** Custom tools to register (in addition to built-in tools). */
	customTools?: ToolDefinition[];
	/** Shell backend for bash, shared by root and every worker lane; the native host shell is used when unset. */
	shellOperations?: BashOperations;
	/**
	 * Runs around each worker terminal delivery to this session's foreground (for example to observe or delay it): `deliver`
	 * performs the delivery, and a rejection is a failed handoff the notification outbox retries. Unset delivers directly.
	 */
	workerTerminalDelivery?: WorkerTerminalDeliveryInterposer;
	/**
	 * Process and file-probe ports for the worktree-sync engine (for example an embedder's own git
	 * executor). Members left out use the production defaults.
	 */
	worktreeSyncEnginePorts?: WorktreeSyncEnginePorts;
	/** HTTP transport for System One's decision endpoint; omitted means the global fetch. */
	systemOneFetch?: typeof fetch;
	/**
	 * The System One of the session hosting this one (a bot's host), followed in place of the options above: its on/off
	 * decides the controller (not this session's settings at this moment) and is read with its provider at each use.
	 */
	systemOneHost?: SystemOneHostSource;
	/**
	 * The one timer source of the session's recovery, retry and watchdog alarms and of the clocks they are due on (one port per
	 * `TimerOwner` of `util/timer-port.ts`); default: the system clock and the global timers, unreferenced unless the wait
	 * asks to keep the process alive (`TimerOptions.keepAlive`).
	 */
	timers?: TimerSource;
	/** The machine facts the fleet's room reads (memory and heap); default: the real machine. */
	machineFacts?: MachineReader;
	/**
	 * What the running model's subscription allows now, read for the owner channel's dollar bounds and the cost guard; default:
	 * the provider's own usage endpoint through the session's account usage monitor. An embedder with its own usage source
	 * supplies this port; it answers `unknown` for a model it cannot read.
	 */
	subscriptionAllowance?: SubscriptionAllowancePort;
	/** Bound of the background tool-task terminal cache; default: the controller's own (64). */
	maxRetainedTerminalTasks?: number;

	/** Resource loader. When omitted, DefaultResourceLoader is used. */
	resourceLoader?: ResourceLoader;

	/** Session manager; its storage roots name the session's home. Default: an owner's session in the cwd's default dir. */
	sessionManager?: SessionManager;

	/** Settings manager. Default: SettingsManager.create(cwd, agentDir, { projectTrusted }) */
	settingsManager?: SettingsManager;
	/** Whether project-local settings, instructions and extensions are trusted when settingsManager is omitted. */
	projectTrusted?: boolean;
	/** Session start event metadata for extension runtime startup. */
	sessionStartEvent?: SessionStartEvent;
	/** System One semantic control plane controller for Jev semantic validation. */
	systemOneController?: SystemOneController;
	/** Optional per-session source enumerator for semantic duplicate review. */
	codeDuplicateFileLister?: FileLister;
	/** Execution loop mode for objective execution ('legacy_goal', 'objective_shadow', 'objective_primary'). */
	executionLoopMode?: ExecutionLoopMode;
	/** Objective execution controller for deterministic loop authority and route evaluation. */
	objectiveExecutionController?: ObjectiveExecutionController;
	/** System One steering plane driving semantic validation and certification. */
	steeringPlane?: SystemOneSteeringPlane;
	/** Diagnostic readiness gate for adaptive runtime components. */
	adaptiveReadiness?: AdaptiveRuntimeReadiness;
	/** Optional flag to disable automatic System One semantic control plane controller construction. */
	disableSystemOne?: boolean;
	/** Optional flag to explicitly enable or disable System One semantic control plane. Takes precedence over settings. */
	systemOneEnabled?: boolean;
	/** Optional provider for System One. Takes precedence over settings. The engine version is pinned (Jev 1.13). */
	systemOneProvider?: SystemOneProviderChoice;
	/** Optional integrity extensions to register with the integrity hook coordinator. */
	integrityExtensions?: IntegrityExtension[];
	/** Optional pre-configured integrity hook coordinator. */
	hookCoordinator?: IntegrityHookCoordinator;
	/** Optional execution charter for adaptive runtime. */
	charter?: ExecutionCharter;
	/** Optional runtime update controller for adaptive runtime. */
	runtimeUpdateController?: RuntimeUpdateController;
	/** Optional session objective prompt. */
	prompt?: string;
}

/** Result from createAgentSession */
export interface CreateAgentSessionResult {
	/** The created session */
	session: AgentSession;
	/** The session's own manager, handed to the host that builds the session rather than read back through it. */
	sessionManager: SessionManager;
	/** The session's current extension runner. A reload replaces the runner, so hold this function, never its result. */
	getExtensionRunner(): ExtensionRunner;
	/** Extensions result (for UI context setup in interactive mode) */
	extensionsResult: LoadExtensionsResult;
	/** Warning if session was restored with a different model than saved */
	modelFallbackMessage?: string;
	/** Non-fatal startup diagnostics collected while loading resources or applying options. */
	diagnostics?: readonly AgentSessionRuntimeDiagnostic[];
}

// Re-exports

export type { Skill } from "./context/skills.ts";
export type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	SlashCommandInfo,
	SlashCommandSource,
	ToolDefinition,
} from "./extensions/index.ts";
export type { PromptTemplate } from "./prompt-templates.ts";
export type { Tool } from "./tools/index.ts";

// Tool factories (for custom cwd) and mutation coordination
export {
	createBashTool,
	createCodingTools,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadOnlyTools,
	createReadTool,
	createWriteTool,
	withFileMutationQueue,
} from "./tools/index.ts";

/**
 * Create an AgentSession with the specified options.
 *
 * @example
 * ```typescript
 * // Minimal - uses defaults
 * const { session } = await createAgentSession();
 *
 * // With explicit model
 * import { getModel } from '@caupulican/pi-ai';
 * const { session } = await createAgentSession({
 *   model: getModel('anthropic', 'claude-opus-4-5'),
 *   thinkingLevel: 'high',
 * });
 *
 * // Full control
 * const loader = new DefaultResourceLoader({
 *   cwd: process.cwd(),
 *   agentDir: getAgentDir(),
 *   settingsManager: SettingsManager.create(),
 * });
 * await loader.reload();
 * const { session } = await createAgentSession({
 *   model: myModel,
 *   tools: ["read", "bash"],
 *   resourceLoader: loader,
 *   sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(getAgentDir())),
 * });
 * ```
 */
export async function createAgentSession(options: CreateAgentSessionOptions = {}): Promise<CreateAgentSessionResult> {
	return openAgentSession(options, "sdk");
}

/** @internal Both callers validate the selected profile. Only fresh profile inputs replace loaded resources. */
export async function openAgentSession(
	options: CreateAgentSessionOptions,
	source: "sdk" | "prepared",
): Promise<CreateAgentSessionResult> {
	// The SDK root: a session is the program for an embedder, so it owns built-in provider registration.
	registerBuiltInApiProviders();
	const { activationSignal } = options;
	activationSignal?.throwIfAborted();
	const cwd = resolvePath(options.cwd ?? options.sessionManager?.getCwd() ?? process.cwd());
	// One agent directory: the session manager's storage roots name it, and `agentDir` only where no manager is given.
	const agentDir = resolvePath(
		options.sessionManager?.getStorageRoots().agentDir ?? options.agentDir ?? getAgentDir(),
	);
	if (options.agentDir && canonicalPath(options.agentDir) !== canonicalPath(agentDir))
		throw new Error("createAgentSession: agentDir is not the directory its session manager's storage roots name.");
	let resourceLoader = options.resourceLoader;
	let ownedResourceLoader: DefaultResourceLoader | undefined;
	let sessionConstructed = false;
	let activationCommitted = false;
	let didDeferredReload = false;
	const priorConfigs = new Map<string, ProviderConfigInput>();
	const newlyAddedNames = new Set<string>();
	let extRuntime: ExtensionRuntime | undefined;
	let savedPending: ExtensionRuntime["pendingProviderRegistrations"] | undefined;
	let savedOwned: ExtensionRuntime["providerRegistrations"] | undefined;
	// Use provided or create AuthStorage and ModelRegistry
	const authStorage = options.authStorage ?? AuthStorage.create(configFile(agentDir, "auth.json"));
	const modelRegistry =
		options.modelRegistry ?? ModelRegistry.create(authStorage, configFile(agentDir, "models.json"));
	const settingsManager =
		options.settingsManager ?? createTrustedSettingsManager(cwd, agentDir, options.projectTrusted);
	configureHarnessLog(agentDir, settingsManager);
	bindSavedBedrockScope(settingsManager, modelRegistry);
	const standing = resolveSessionStanding(options);
	const capabilities = sessionCapabilities(standing);
	const { serviceTier: defaultServiceTier, orchestrationProfile } = options;
	if (orchestrationProfile) {
		validateOrchestrationProfile(orchestrationProfile);
		assertOrchestrationProfileOwnsOptions(orchestrationProfile, options);
	}
	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	const needsProfileReload = applyResourceProfileOptions(
		settingsManager,
		options,
		source === "sdk" ? orchestrationProfile?.resourceProfileNames : undefined,
		(message) => diagnostics.push({ type: "warning", message }),
	);
	const sessionManager = options.sessionManager ?? SessionManager.create(cwd, ownerSessionStorageRoots(agentDir));
	// The session's home is its manager's: its own writes are admitted against the bundle lease taken there.
	const { orchestrationHome } = sessionManager.getStorageRoots();
	// An AgentSession never opens a session a channel or bot host holds (`SessionHostedError`); theirs is that host's own.
	// It releases an interrupted cleanup of the session, told once the session is built.
	const bundleLease = await acquireOpeningSessionLease(sessionManager, options.bundleLeaseRole ?? "session");
	let bundleTransferred = false;
	try {
		const loadResources = !resourceLoader || needsProfileReload;
		const previousProviderNames =
			options.resourceLoader && needsProfileReload
				? [...(resourceLoader?.getExtensions()?.runtime?.providerRegistrations?.keys() ?? [])]
				: [];
		if (!resourceLoader) {
			ownedResourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
			resourceLoader = ownedResourceLoader;
		}
		if (loadResources) {
			if (options.resourceLoader && needsProfileReload) {
				await resourceLoader.reload({ deferExtensionDispose: true });
				didDeferredReload = true;
			} else {
				await resourceLoader.reload();
			}
			time("resourceLoader.reload");
		}
		activationSignal?.throwIfAborted();
		const initialExtensionsResult = resourceLoader.getExtensions();
		const runtime = initialExtensionsResult?.runtime;
		if (runtime && (previousProviderNames.length > 0 || runtime.pendingProviderRegistrations.length > 0)) {
			extRuntime = runtime;
			savedPending = [...runtime.pendingProviderRegistrations];
			savedOwned = new Map(runtime.providerRegistrations);
			const priorProviders = modelRegistry.createReloadSnapshot?.()?.registeredProviders;
			for (const name of previousProviderNames) {
				const prior = priorProviders?.get(name);
				if (prior) priorConfigs.set(name, prior);
			}
			for (const { name } of runtime.pendingProviderRegistrations) {
				const prior = priorProviders?.get(name);
				if (prior && !priorConfigs.has(name)) priorConfigs.set(name, prior);
			}
			if (previousProviderNames.length > 0 && typeof modelRegistry.unregisterProviders === "function") {
				modelRegistry.unregisterProviders(previousProviderNames);
			}
			applyPendingProviders(
				runtime,
				initialExtensionsResult.extensions.filter((extension) =>
					isExtensionAllowedAtRuntime(settingsManager, extension),
				),
				(name, config) => {
					if (!priorConfigs.has(name)) newlyAddedNames.add(name);
					modelRegistry.registerProvider(name, config);
				},
				(extensionPath, error) =>
					diagnostics.push({
						type: "error",
						message: `Extension "${extensionPath}" error: ${error instanceof Error ? error.message : String(error)}`,
					}),
			);
		}

		// AgentSession installs the detached history after the startup hook. Only routing choices are needed here.
		const { hasExistingSession, savedModel, savedThinking } = sessionManager.readSessionContext(
			({ messages, model, thinkingLevel }) => ({
				hasExistingSession: messages.length > 0,
				savedModel: model && { ...model },
				savedThinking: thinkingLevel,
			}),
		);
		const hasThinkingEntry =
			hasExistingSession && sessionManager.getBranch().some((entry) => entry.type === "thinking_level_change");

		const orchestrationModel = orchestrationProfile
			? resolveConfiguredOrchestrationModel(orchestrationProfile, modelRegistry)
			: undefined;
		if (orchestrationProfile && !orchestrationModel) {
			throw new TypeError(
				`Orchestration profile '${orchestrationProfile.profileId}' has no configured, authenticated model that supports its exact thinking level.`,
			);
		}
		let model = orchestrationModel?.model ?? options.model;
		let modelFallbackMessage: string | undefined;
		// A saved model can be newer than the bundle, particularly on the first launch after an upgrade.
		if (!model && capabilities.liveOwnerTurns) {
			const saved = hasExistingSession ? savedModel : undefined;
			const provider = saved?.provider ?? settingsManager.getDefaultProvider();
			const id = saved?.modelId ?? settingsManager.getDefaultModel();
			if (provider === "command-code" && id && !modelRegistry.find(provider, id))
				await modelRegistry.refreshModelCatalog?.("lookup");
		}

		let thinkingLevel = orchestrationModel?.binding.thinkingLevel ?? options.thinkingLevel;

		if (!orchestrationProfile) {
			const profileSettings = resolveProfileModelSettings(settingsManager, modelRegistry, cwd, {
				model,
				thinkingLevel,
			});
			model = profileSettings.model;
			thinkingLevel = profileSettings.thinkingLevel;
			if (profileSettings.retired) throw new Error(profileSettings.error);
			if (profileSettings.error) {
				modelFallbackMessage = `Profile model resolution error: ${profileSettings.error}`;
			}
		}

		// If session has data, try to restore model from it
		if (!model && hasExistingSession && savedModel) {
			const { model: restoredModel, error } = resolveSavedModel(
				savedModel.provider,
				savedModel.modelId,
				modelRegistry,
			);
			if (error) throw new Error(error);
			if (restoredModel && modelRegistry.hasConfiguredAuth(restoredModel)) {
				model = restoredModel;
			}
			if (!model) {
				modelFallbackMessage = `Could not restore model ${savedModel.provider}/${savedModel.modelId}`;
			}
		}

		// If still no model, use findInitialModel (checks settings default, then provider defaults)
		if (!model) {
			const initial = findInitialModel(settingsManager, modelRegistry);
			if (initial.error) throw new Error(initial.error);
			model = initial.model;
			if (!model) {
				modelFallbackMessage = formatNoModelsAvailableMessage();
			} else if (modelFallbackMessage) {
				modelFallbackMessage += `. Using ${model.provider}/${model.id}`;
			}
		}

		// If session has data, restore thinking level from it
		if (thinkingLevel === undefined && hasThinkingEntry) thinkingLevel = savedThinking as ThinkingLevel;

		// Preference, metadata, harness fallback and capability clamping resolve as CLI startup and lanes resolve them.
		if (!model) {
			thinkingLevel = "off";
		} else {
			thinkingLevel = resolveModelThinkingLevel(
				model,
				thinkingLevel ?? settingsManager.getDefaultThinkingLevel(),
			) as ThinkingLevel;
		}

		const configuredDefaultTools =
			!isWorkerSession() && !orchestrationProfile ? settingsManager.getDefaultTools() : undefined;
		const defaultActiveToolNames = configuredDefaultTools
			? [...configuredDefaultTools]
			: [...DEFAULT_ACTIVE_TOOL_NAMES, ...(settingsManager.getScoutSettings().enabled ? ["context_scout"] : [])];
		const toolProfileFilter = options.toolProfileFilter ?? settingsManager.getResourceProfileFilter("tools");
		const allowedToolNames = orchestrationProfile
			? [...orchestrationProfile.toolNames]
			: (options.tools ??
				(options.noTools === "all" ? [] : configuredDefaultTools ? [...configuredDefaultTools] : undefined));
		const excludedToolNames = orchestrationProfile ? undefined : options.excludeTools;
		const excludedToolNameSet = excludedToolNames ? new Set(excludedToolNames) : undefined;
		const initialActiveToolNames: string[] = (
			orchestrationProfile
				? [...orchestrationProfile.toolNames]
				: options.tools
					? [...options.tools]
					: options.noTools
						? []
						: defaultActiveToolNames
		).filter((name) => !excludedToolNameSet?.has(name));

		let agent: Agent;

		const convertToLlmWithBlockImages = createProviderMessageConverter(() => settingsManager.getBlockImages());

		const extensionRunnerRef: { current?: ExtensionRunner } = {};
		const sessionRef: { current?: AgentSession } = {};
		const promptPrefixMonitor = new PromptPrefixMonitor();
		agent = new Agent({
			initialState: { systemPrompt: "", model, thinkingLevel, tools: [] },
			convertToLlm: convertToLlmWithBlockImages,
			// The session decides the variant each request sends (a third party's run withholds the owner's memory).
			projectSystemPrompt: (systemPrompt) =>
				sessionRef.current?.ownerSystemPrompt.forRequest(systemPrompt) ?? systemPrompt,
			getApiKey: async (_provider, requestModel) => {
				if (!requestModel) return authStorage.getApiKey(_provider);
				const auth = await modelRegistry.getApiKeyAndHeaders(requestModel);
				return auth.ok ? auth.apiKey : undefined;
			},
			resolveProviderRequestAuth: async (requestModel) =>
				materializeRequestAuth(await requestAuthOrThrow(modelRegistry, requestModel)),
			streamFn: markGuardedProviderHandoffStream(async (model, context, streamOptions) => {
				// Stripped before transport: keys only the prefix monitor.
				const { conversationId, ...options }: AgentStreamOptions = streamOptions ?? {};
				const bedrockScope =
					model.provider === BEDROCK_PROVIDER_ID ? getActiveBedrockScope(settingsManager) : undefined;
				if (model.provider === BEDROCK_PROVIDER_ID && !bedrockScope && !isUnscopedBedrockProxy()) {
					throw new Error(
						"Amazon Bedrock requires a verified profile/region scope. Run /login amazon-bedrock before using this model.",
					);
				}
				const requestApiKey = options?.apiKey;
				const providerRetrySettings = settingsManager.getProviderRetrySettings();
				const httpIdleTimeoutMs = settingsManager.getHttpIdleTimeoutMs();
				// SDKs treat timeout=0 as immediate, so clamp disabled idle timeouts to max int32.
				const effectiveTimeoutMs = httpIdleTimeoutMs === 0 ? 2147483647 : httpIdleTimeoutMs;
				const timeoutMs = options?.timeoutMs ?? providerRetrySettings.timeoutMs ?? effectiveTimeoutMs;
				const websocketConnectTimeoutMs =
					options?.websocketConnectTimeoutMs ?? settingsManager.getWebSocketConnectTimeoutMs();
				const attributionHeaders = getAttributionHeaders(model, options?.sessionId);
				// Branch preferences apply only to live foreground owner turns, not workers, bots or background runs.
				const requestLane = currentProviderLane();
				const foregroundRequest =
					capabilities.liveOwnerTurns &&
					requestLane === "foreground" &&
					(options?.interactionMode ?? "user") !== "background";
				const openaiCodexAccessProgram =
					model.provider === "openai-codex"
						? await daybreakProgramForRequest(
								model,
								accountModels,
								foregroundRequest ? sessionManager : undefined,
								options?.signal,
							)
						: undefined;
				const { tiers: serviceTiers, defaultTier } = accountModels.speedCatalog(model);
				const fastModeServiceTier = foregroundRequest
					? resolveFastModeServiceTier(
							model,
							settingsManager.getFastModePreference(model.provider),
							serviceTiers,
							defaultTier,
						)
					: undefined;
				const serviceTier =
					options?.serviceTier === undefined ? (fastModeServiceTier ?? defaultServiceTier) : options.serviceTier;
				harnessLog.debug("provider", "request tier chosen", () => ({
					lane: foregroundRequest
						? "foreground"
						: requestLane === "worker" || isWorkerSession()
							? "worker"
							: "background",
					tier: serviceTier ?? null,
				}));
				if (
					(serviceTier === "ultrafast" || (model.provider === "openai-codex" && serviceTier === "priority")) &&
					resolveFastModeServiceTier(model, serviceTier === "ultrafast" ? "ultrafast" : true, serviceTiers) !==
						serviceTier
				) {
					throw new Error(
						`The model/account catalog does not advertise ${serviceTier} for ${model.provider}/${model.id}.`,
					);
				}
				const providerOptions = {
					...options,
					serviceTier,
					...(bedrockScope ? { region: bedrockScope.region, profile: bedrockScope.profile } : {}),
					interactionMode: capabilities.interactiveAuth ? (options?.interactionMode ?? "user") : "background",
					onInteractiveAuthRecovery: options?.onInteractiveAuthRecovery ?? recoverBedrockSsoAuthentication,
					apiKey: requestApiKey,
					onAuthRejection:
						requestApiKey && (model.provider === "openai-codex" || getOAuthProvider(model.provider) !== undefined)
							? async () =>
									modelRegistry.recoverRejectedOAuthApiKey(model, requestApiKey, options?.providerAccountKey)
							: options?.onAuthRejection,
					timeoutMs,
					websocketConnectTimeoutMs,
					maxRetries: options?.maxRetries ?? providerRetrySettings.maxRetries,
					maxRetryDelayMs: options?.maxRetryDelayMs ?? providerRetrySettings.maxRetryDelayMs,
					headers:
						attributionHeaders || options?.headers ? { ...attributionHeaders, ...options?.headers } : undefined,
					credentialHeaders: options?.credentialHeaders,
					credentialHeadersFor: (apiKey: string) =>
						modelRegistry.authStorage.getOAuthRequestHeaders(model.provider, apiKey),
				};
				const requestModel =
					model.provider === "openai-codex" &&
					(serviceTiers !== model.serviceTiers || openaiCodexAccessProgram !== model.openaiCodexAccessProgram)
						? { ...model, serviceTiers, openaiCodexAccessProgram }
						: model;
				const prefixChange = promptPrefixMonitor.check(requestModel, context, {
					sessionId: providerOptions.sessionId,
					conversationId,
					lineage: sessionRef.current?.ownerSystemPrompt.lineageOf(context.systemPrompt ?? ""),
				});
				if (prefixChange) sessionRef.current?.emitHostWarning(prefixChange);
				return streamSimple(requestModel, context, providerOptions);
			}),
			onPayload: conditionalPayloadHook(
				() => !!extensionRunnerRef.current?.hasHandlers("before_provider_request"),
				async (payload, _model) => {
					const runner = extensionRunnerRef.current;
					if (!runner?.hasHandlers("before_provider_request")) {
						return payload;
					}
					return runner.emitBeforeProviderRequest(payload);
				},
			),
			onResponse: async (response, _model) => {
				const runner = extensionRunnerRef.current;
				if (!runner?.hasHandlers("after_provider_response")) {
					return;
				}
				await runner.emit({
					type: "after_provider_response",
					status: response.status,
					headers: response.headers,
				});
			},
			sessionId: sessionManager.getSessionId(),
			steeringMode: settingsManager.getSteeringMode(),
			followUpMode: settingsManager.getFollowUpMode(),
			transport: settingsManager.getTransport(),
			thinkingBudgets: settingsManager.getThinkingBudgets(),
			maxRetryDelayMs: settingsManager.getProviderRetrySettings().maxRetryDelayMs,
		});

		const systemOneSettings = settingsManager.getSystemOneSettings();
		const systemOneHost = options.systemOneHost;
		let systemOneEnabled =
			systemOneHost?.enabled ??
			isSystemOneEnabled(settingsManager, { enabled: options.systemOneEnabled, disabled: options.disableSystemOne });
		let systemOneController = systemOneEnabled ? options.systemOneController : undefined;
		const systemOneSource = systemOneSourceOf(options, () => systemOneEnabled);

		const hookCoordinator =
			options.hookCoordinator ??
			(options.integrityExtensions ? new IntegrityHookCoordinator(options.integrityExtensions) : undefined);
		// The session's one usage owner, recovered before any paid work. It exists whether or not System One is bound,
		// so pending usage from an earlier run is never left unreplayed.
		// Which models the owner's accounts offer, read by the provider path below; constructing it starts no work.
		const accountModels = accountModelCatalogOf(
			modelRegistry,
			() => sessionRef.current?.canReuseAccountIdentity() ?? true,
		);
		const timers = options.timers ?? SYSTEM_TIMER_SOURCE;
		const semanticUsage = sessionSemanticUsageOf(sessionManager, timers.port("semantic-usage"));
		let constructed: AgentSession | undefined;
		try {
			if (!systemOneController && systemOneEnabled) {
				const access = systemOneAccessFromSession(settingsManager, authStorage, () => systemOneSource.provider);
				// A session without any System One key starts without System One, as before; with one, every
				// evaluation resolves provider, model and key anew, so a provider switch needs no restart.
				const resolvedAccess = await access.resolve();
				if (
					resolvedAccess.kind === "missing_key" &&
					(systemOneHost?.enabled ?? options.systemOneEnabled) !== true &&
					settingsManager.settings.systemOne?.enabled !== true &&
					systemOneSettings.completionProfile !== "system_one_required" &&
					!options.steeringPlane &&
					!sessionManager.getLatestCustomEntryOnBranch(VERIFICATION_OBLIGATIONS_CUSTOM_TYPE) &&
					!new PeerReviewJournal(() => sessionManager).read().some((review) => review.scope.semanticEnabled)
				) {
					// A never-configured optional evaluator is absent, not an outage of an active policy.
					// Existing semantic history or an explicit required/enabled choice never takes this path.
					systemOneEnabled = false;
				}
				if (resolvedAccess.kind === "ready")
					systemOneController = await createSessionSystemOneController({
						access,
						fetch: systemOneSource.fetch,
						retrySleep: systemOneSource.retrySleep,
						registry: modelRegistry,
						boundary: () => sessionRef.current?.credentialExposureBoundary,
						usage: semanticUsage,
						cwd,
						runId: sessionManager.getSessionId(),
						hookCoordinator,
						getSystemOneFlags: () => settingsManager.getSystemOneFlags(),
					});
			}

			// System One's integrity hooks see the session start or resume, read-only.
			const runSessionHook = async (hook: "resume" | "session_start") => {
				const id = sessionManager.getSessionId();
				const context = { schema_version: "1.0", run_id: id, session_id: id, hook, impact: "read_only" } as const;
				if (systemOneController?.hookCoordinator?.hasExtensions())
					await systemOneController.hookCoordinator.runHook(hook, context);
			};
			// Routing is judged by System One, so an unset `modelRouter.enabled` follows whether this session has it.
			settingsManager.setModelRouterDefaultEnabled(systemOneController !== undefined);

			if (hasExistingSession) {
				if (!hasThinkingEntry) {
					sessionManager.appendThinkingLevelChange(thinkingLevel);
				}
				if (systemOneController) {
					const currentRevision = readGitHead(cwd);
					if (currentRevision) systemOneController.store.revalidateOnResume(currentRevision);
					await runSessionHook("resume");
				}
			} else {
				// Save initial model and thinking level for new sessions so they can be restored on resume
				if (model) {
					sessionManager.appendModelChange(model.provider, model.id);
				}
				sessionManager.appendThinkingLevelChange(thinkingLevel);
				await runSessionHook("session_start");
			}
			let steeringPlane = systemOneEnabled ? options.steeringPlane : undefined;
			const adaptiveReadiness = options.adaptiveReadiness;
			const objectiveExecutionController = options.objectiveExecutionController;
			// Explicit SDK mode retains its required-binding checks. Otherwise semantic loop settings
			// apply only while enabled, and an evaluator-free session defaults to legacy continuation.
			const executionLoopMode: ExecutionLoopMode =
				options.executionLoopMode ??
				(systemOneEnabled
					? (systemOneSettings.loopMode ?? (systemOneController ? "objective_primary" : "legacy_goal"))
					: "legacy_goal");

			// Phase A — Core session construction (AgentSession, runtimeUpdates, skillVault, extensionRunner, backgroundLanes)
			// The account catalog's refresh asks the providers while the session starts; the first turn waits for the answer
			// before anything is routed.
			activationSignal?.throwIfAborted();
			void accountModels.refresh();
			// A throwing constructor can already have live resources; retain its hold until process exit.
			bundleTransferred = true;
			registerDefaultToolCatalog(createToolCatalog());
			const session = new AgentSession({
				agent,
				...sessionHostOptions(options),
				createCowork: (hooks) => new SessionCoworkBinding(hooks),
				extraTools: [createVisualizeToolDefinition() as unknown as import("./extensions/index.ts").ToolDefinition],
				sessionManager,
				bundleLease,
				settingsManager,
				cwd,
				scopedModels: orchestrationModel
					? [{ model: orchestrationModel.model, thinkingLevel: orchestrationModel.binding.thinkingLevel }]
					: options.scopedModels,
				routerPool: options.routerPool,
				resourceLoader,
				customTools: options.customTools,
				modelRegistry,
				initialActiveToolNames,
				allowedToolNames,
				excludedToolNames,
				shellOperations: options.shellOperations,
				workerTerminalDelivery: options.workerTerminalDelivery,
				worktreeSyncEnginePorts: options.worktreeSyncEnginePorts,
				extensionRunnerRef,
				toolProfileFilter,
				isExplicitModel: orchestrationProfile ? true : (options.isExplicitModel ?? options.model != null),
				isExplicitThinking: orchestrationProfile
					? true
					: (options.isExplicitThinking ?? options.thinkingLevel !== undefined),
				standing,
				orchestrationProfile,
				privatePathScope: options.privatePathScope,
				capabilityEnvelope: options.capabilityEnvelope,
				pinnedModel: options.pinnedModel,
				agentIdentity: options.agentIdentity,
				sessionStartEvent: options.sessionStartEvent,
				systemOneController,
				codeDuplicateFileLister: options.codeDuplicateFileLister,
				systemOne: systemOneSource,
				timers,
				machineFacts: options.machineFacts,
				...(options.subscriptionAllowance ? { subscriptionAllowance: options.subscriptionAllowance } : {}),
				maxRetainedTerminalTasks: options.maxRetainedTerminalTasks,
				accountModels,
				executionLoopMode,
				objectiveExecutionController,
				steeringPlane,
				adaptiveReadiness:
					adaptiveReadiness ??
					(steeringPlane || systemOneController ? new AdaptiveRuntimeReadiness({ isUnbound: true }) : undefined),
				runtimeUpdateController: options.runtimeUpdateController,
			});
			constructed = session;
			sessionConstructed = true;
			using _activation = watchSessionActivation(session, activationSignal);
			sessionRef.current = session;
			// The AgentSession constructor builds the first runner; a reload swaps it through the same ref.
			const getExtensionRunner = (): ExtensionRunner => {
				const runner = extensionRunnerRef.current;
				if (!runner)
					throw new Error("The session's extension runner is built by its constructor and must exist here.");
				return runner;
			};
			session.setWorkEvidenceJournal(createSessionWorkEvidenceJournal(() => sessionManager));
			await session.recoverGoalWorkEvidence();
			activationSignal?.throwIfAborted();
			// Phase B — Adaptive runtime late binding to live session-owned ports
			if (steeringPlane || systemOneController) {
				if (!steeringPlane && systemOneController) {
					steeringPlane = new SystemOneSteeringPlane({
						adapter: systemOneController.adapter,
						persistentPath: steeringCertificatesFile(agentDir),
						thresholds: systemOneController.config.thresholds,
						captureOrigin: () => captureSessionAccountingOrigin(sessionManager),
					});
				}

				const fitnessStore = FitnessStore.forAgentDir(agentDir);
				const adaptationStore = ModelAdaptationStore.forAgentDir(agentDir);
				const durableTaskRuntime = session.backgroundLanes.taskRuntime;
				const getOwnerRules = () => session.renderOwnerRulesForMission();
				const workerDispatcher = new RealWorkerDispatcher({
					session,
					getAttemptResult: (id) => session.backgroundLanes.getWorkerAttemptResult(id),
					provenance: "production-live",
					getOwnerRules,
				});

				// Synthesized capability artifacts are runtime state of the session that built them, never a project change.
				const capabilityArtifactRoot = capabilityArtifactsDir(orchestrationHome, sessionManager.getSessionId());

				const capabilityBuilder = new RealCapabilityBuilder({
					taskProfiles: session.backgroundLanes,
					workerDispatcher,
					capabilityArtifactRoot,
				});
				const proofRunner = new CapabilityProofRunner();
				const mechanicalVerifier = new RealMechanicalVerifier({
					proofRunner,
					cwd,
					provenance: "production-live",
				});

				const charter =
					options.charter ??
					compileExecutionCharter({
						objectiveId: `obj-${sessionManager.getSessionId()}`,
						prompt: options.prompt ?? "Perform safe scoped execution with full adaptive runtime",
						admission: observeDeliveryAdmission(cwd, settingsManager.getNpmCommand()),
					});

				// Goal reconciliation and execution use the session's current scope and identity.
				const objectiveRuntime = new SessionObjectiveRuntime({
					assertGoalIdentity: (goal) => assertGoalIdentityUnambiguous(sessionManager, goal),
					runtime: durableTaskRuntime,
					cwd,
					getCwd: () => session.taskCwd,
					getGoalState: () => session.getGoalStateSnapshot(),
					synchronizeGoalState: (goal) => session.backgroundLanes.synchronizeGoalState(goal),
					saveGoalState: (state, expected) => session.saveGoalStateSnapshot(state, expected),
					emitWarning: (message) => session.emitHostWarning(message),
					getArtifactStore: () => session.getToolArtifactStore(),
					getVerificationObligations: () => session.getVerificationObligations(),
					noteDecision: (kind, detail) =>
						session.operatorProjection.eventBridge.recordPlanMilestone(
							kind === "repair" ? "Repair requested" : "Replan requested",
							detail,
						),
				});
				const stack = createProductionAdaptiveRuntimeStack({
					agentDir,
					steeringPlane,
					modelRegistry,
					getCandidateModels: () =>
						session.getRouterCandidatePool().models.filter((candidate) => session.isModelAllowed(candidate)),
					fitnessStore,
					adaptationStore,
					getSelectionJudge: () =>
						settingsManager.getModelRouterSettings().enabled ? session.systemOneController : undefined,
					objectiveRuntime,
					objectiveController: options.objectiveExecutionController,
					readiness: options.adaptiveReadiness,
					loopMode: executionLoopMode,
					completionProfile: resolveEffectiveCompletionProfile({
						requestedProfile: systemOneSettings.completionProfile,
						steeringMode: steeringPlane?.policy.mode,
						systemOneBound: Boolean(steeringPlane || systemOneController),
						systemOneEnabled,
					}),
					reviewer: {
						review: (input) =>
							session.getPeerReviewController()?.reviewCompletion(input) ?? {
								passed: false,
								reviewerRef: "root-advisor",
								blockingIssues: [
									"Enable the root peer tool and obtain a delivery review of the current objective.",
								],
							},
					},
					taskProfiles: session.backgroundLanes,
					contractFactory: { createContract: (request) => session.backgroundLanes.previewWorkerContract(request) },
					capabilityBuilder,
					runtimeUpdateController: options.runtimeUpdateController ?? session.runtimeUpdates,
					workerDispatcher,
					mechanicalVerifier,
					charter,
					cwd,
					capabilityArtifactRoot,
					projectRules: session.projectRules,
					proofRunner,
					kindSupportContext: {
						projectInstructionsEnabled: settingsManager.areProjectInstructionsEnabled(),
					},
					// The live extension runtime: loads an extension by path and exposes the active registry,
					// which is what makes `extension` an activatable kind rather than an advertised one.
					extensionRuntime: {
						reload: (extensionPath) => session.reloadExtension(extensionPath),
						listActive: () =>
							getExtensionRunner().activeExtensions.map((extension) => ({
								// `resolvedPath` is what the runtime actually loaded, which is what an
								// activation lookup has to match against the artifact it was given.
								name: basename(extension.path),
								path: extension.resolvedPath,
							})),
					},
				});

				session.attachAdaptiveRuntime(stack);
			}
			if (systemOneController) {
				systemOneController.setTruthSource(
					() => {
						const repositoryRoot = readWorkRepositoryRoot(session.taskCwd) ?? session.taskCwd;
						const currentRevision = readGitHead(repositoryRoot) || "unversioned";
						const baselineRevision =
							session.getGoalWorkEvidence().find((scope) => scope.baseline?.root === repositoryRoot)?.baseline
								?.revision ?? currentRevision;
						return projectCanonicalTruth({
							goal: session.getGoalStateSnapshot(),
							observeGoalEvidence: (evidence) => session.observeGoalEvidence(evidence),
							runtime: session.backgroundLanes.getTaskRuntimeSnapshot(),
							verificationObligations: session.getVerificationObligations(),
							lastRoute: session.objectiveExecutionController?.getLastRoute(),
							currentRevision,
							repository: { root: repositoryRoot, baseline_revision: baselineRevision },
						});
					},
					() =>
						sessionManager.getLatestCustomEntryOnBranch(GOAL_STATE_CUSTOM_TYPE) !== undefined ||
						session.objectiveExecutionController?.getLastRoute()?.objective_id !== undefined,
				);
				systemOneController.syncCanonicalTruth();
				systemOneController.setWorkDiffSource(async (signal) => {
					const goal = session.getGoalStateSnapshot();
					return goal
						? readGoalWorkDiff(session.getGoalWorkEvidence(), {
								...(signal ? { signal } : {}),
								deadline: Date.now() + 60_000,
							})
						: undefined;
				});
			}
			if (executionLoopMode === "objective_primary" && !session.objectiveExecutionController) {
				// The outer catch closes the constructed session; the binding error stays the cause.
				throw new ObjectivePrimaryBindingError("ObjectiveExecutionController");
			}
			try {
				// The initial runtime has now bound providers from profile-granted extensions. Re-resolve the
				// profile model against that authoritative registry generation, then resync model capability.
				await session.reapplyActiveProfileModelSettings();
				if (modelFallbackMessage?.startsWith("Profile model resolution error:")) {
					modelFallbackMessage = undefined;
				}
			} catch (error) {
				// Preserve the established non-fatal fallback for a genuinely unresolved profile model.
				if (!modelFallbackMessage?.startsWith("Profile model resolution error:")) {
					throw error;
				}
			}
			// File-store memory tools exist only after providers initialize. Do this here so an SDK session
			// that never calls bindExtensions still has the requested `memory` tool when the grant allows it.
			activationSignal?.throwIfAborted();
			await session.initializeMemory();
			activationSignal?.throwIfAborted();
			const extensionsResult = resourceLoader.getExtensions();
			if (options.backgroundInputStartup !== "host") session.startBackgroundInputs();
			if (didDeferredReload) {
				await resourceLoader.commitReload?.();
				didDeferredReload = false;
			}
			observeSessionCleanupRelease(session, sessionManager);
			activationCommitted = true;
			return {
				session,
				sessionManager,
				getExtensionRunner,
				extensionsResult,
				modelFallbackMessage,
				...(diagnostics.length > 0 ? { diagnostics } : {}),
			};
		} catch (error) {
			if (constructed === undefined) {
				// The owner was made for this session and no session took it: release its timers and listeners before rethrowing.
				semanticUsage.dispose();
				throw error;
			}
			// A session that was constructed and then failed (memory initialization, extension discovery) is closed in full: its extensions,
			// shell and usage owner. The creation failure, a failed disposal and a failing warning sink are all collected and none replaces
			// another; the held closing warnings are drained on BOTH disposal outcomes (the caller never receives the session to recover
			// them), and they never go to stderr (the creating host may be running a terminal UI).
			const failures: unknown[] = [error];
			try {
				await constructed.disposeAndWait({ drainClosingWarnings: false });
			} catch (disposeError: unknown) {
				failures.push(disposeError);
			}
			const closingWarnings = constructed.takeUndeliveredWarnings();
			let carriedWarnings: string | undefined;
			if (closingWarnings.length > 0) {
				if (options.onClosingWarnings) {
					try {
						options.onClosingWarnings(closingWarnings);
					} catch (sinkError: unknown) {
						// The sink never accepted them and no session is returned to recover them: they ride the failure.
						failures.push(sinkError);
						carriedWarnings = closingWarnings.join(" ");
					}
				} else {
					carriedWarnings = closingWarnings.join(" ");
				}
			}
			const originalMessage = error instanceof Error ? error.message : String(error);
			const failure: unknown =
				failures.length === 1
					? error
					: new AggregateError(failures, `${originalMessage} (its cleanup also failed)`);
			if (carriedWarnings === undefined) throw failure;
			throw new Error(`${originalMessage} ${carriedWarnings}`, { cause: failure });
		}
	} catch (error) {
		const failures: unknown[] = [error];
		let resourceDisposeFailed = false;
		let rollbackFailed = false;
		if (!activationCommitted) {
			const namesToRemove = new Set([...newlyAddedNames, ...priorConfigs.keys()]);
			if (namesToRemove.size > 0 || priorConfigs.size > 0) {
				try {
					if (namesToRemove.size > 0) modelRegistry.unregisterProviders?.(namesToRemove);
					for (const [name, prior] of priorConfigs) modelRegistry.registerProvider(name, prior);
				} catch (rollbackError) {
					rollbackFailed = true;
					failures.push(rollbackError);
				}
			}
			if (!ownedResourceLoader) {
				try {
					if (didDeferredReload) {
						await resourceLoader?.rollbackReload?.();
					} else if (extRuntime && savedPending && savedOwned) {
						extRuntime.pendingProviderRegistrations = savedPending;
						extRuntime.providerRegistrations.clear();
						for (const [name, registration] of savedOwned) {
							extRuntime.providerRegistrations.set(name, registration);
						}
					}
				} catch (rollbackError) {
					rollbackFailed = true;
					failures.push(rollbackError);
				}
			}
		}
		if (!sessionConstructed && ownedResourceLoader) {
			try {
				await ownedResourceLoader.dispose();
			} catch (disposeError) {
				resourceDisposeFailed = true;
				failures.push(disposeError);
			}
		}
		if (!bundleTransferred) {
			try {
				bundleLease?.release();
			} catch (releaseError) {
				failures.push(releaseError);
			}
		}
		if (failures.length > 1) {
			throw new AggregateError(
				failures,
				resourceDisposeFailed
					? "Session creation and cleanup failed."
					: rollbackFailed
						? "Session creation and provider rollback failed."
						: "Session creation and bundle lease release failed.",
			);
		}
		throw error;
	}
}

registerAgentSessionFactory({ createAgentSession, openAgentSession });
registerRuntimeBuilderFactory<RuntimeBuilderDeps, RuntimeBuilder>((deps) => new RuntimeBuilder(deps));
registerBashExecutionControllerFactory((deps) => new BashExecutionController(deps));
