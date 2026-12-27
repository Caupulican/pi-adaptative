import type { Api, Model, ServiceTier } from "@caupulican/pi-ai";
import type { SessionManager } from "../kernel/node.ts";
import type { ThinkingLevel } from "../kernel/types.ts";
import { resolvePath } from "../utils/paths.ts";
import { bindSavedBedrockScope } from "./bedrock-scope.ts";
import { createAgentSessionViaPort, openAgentSessionViaPort } from "./execution/runtime-ports.ts";
import { isExtensionAllowedAtRuntime } from "./extension-import-authority.ts";
import { applyPendingProviders } from "./extensions/factory-runtime.ts";
import type { SessionStartEvent, ToolDefinition } from "./extensions/index.ts";
import { describeToolOnlyIgnored } from "./extensions/tool-only-api.ts";
import { ModelRegistry } from "./models/model-registry.ts";
import type { InitialRouterPool } from "./models/session-model-scope.ts";
import type { OrchestrationProfile } from "./orchestration/contracts.ts";
import { DefaultResourceLoader, type DefaultResourceLoaderOptions, type ResourceLoader } from "./resource-loader.ts";
import type { CreateAgentSessionResultPort as CreateAgentSessionResult } from "./session-runtime-ports.ts";
import type { ResourceProfileOptions } from "./settings/resource-profile-blocks.ts";
import { SettingsManager } from "./settings/settings-manager.ts";
import type { ResourceProfileFilterSettings } from "./settings/settings-schema.ts";
import { readGlobalProjectTrustDefault } from "./settings/settings-storage.ts";
import { configFile } from "./storage/agent-paths.ts";
import { AuthStorage } from "./storage/auth-storage.ts";
import { getAgentDir } from "./storage/runtime-config.ts";
import { ProjectTrustStore, resolveProjectTrust } from "./trust-manager.ts";

interface ServiceActivationOptions extends ResourceProfileOptions {
	activationSignal?: AbortSignal;
	model?: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	serviceTier?: ServiceTier;
	isExplicitModel?: boolean;
	isExplicitThinking?: boolean;
	scopedModels?: Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }>;
	routerPool?: InitialRouterPool;
	tools?: string[];
	excludeTools?: string[];
	noTools?: "all" | "builtin";
	toolProfileFilter?: ResourceProfileFilterSettings;
	customTools?: ToolDefinition[];
	orchestrationProfile?: OrchestrationProfile;
	sessionStartEvent?: SessionStartEvent;
}

interface SessionActivationPayload extends ServiceActivationOptions {
	cwd?: string;
	agentDir?: string;
	authStorage?: AuthStorage;
	settingsManager?: SettingsManager;
	modelRegistry?: ModelRegistry;
	resourceLoader?: ResourceLoader;
	sessionManager?: SessionManager;
}

/**
 * Non-fatal issues collected while creating services or sessions.
 *
 * Runtime creation returns diagnostics to the caller instead of printing or
 * exiting. The app layer decides whether warnings should be shown and whether
 * errors should abort startup.
 */
export interface AgentSessionRuntimeDiagnostic {
	type: "info" | "warning" | "error";
	message: string;
}

/**
 * Inputs for creating cwd-bound runtime services.
 *
 * These services are recreated whenever the effective session cwd changes.
 * CLI-provided resource paths should be resolved to absolute paths before they
 * reach this function, so later cwd switches do not reinterpret them.
 */
export interface CreateAgentSessionServicesOptions {
	cwd: string;
	agentDir?: string;
	authStorage?: AuthStorage;
	settingsManager?: SettingsManager;
	/** Whether project-local settings, instructions and extensions are trusted when settingsManager is omitted. */
	projectTrusted?: boolean;
	modelRegistry?: ModelRegistry;
	extensionFlagValues?: Map<string, boolean | string>;
	resourceLoaderOptions?: Omit<DefaultResourceLoaderOptions, "cwd" | "agentDir" | "settingsManager">;
}

// Only these session inputs cross the service boundary. Host privileges and storage roots stay with their owner.
const activationFields = [
	"activationSignal",
	"model",
	"thinkingLevel",
	"serviceTier",
	"isExplicitModel",
	"isExplicitThinking",
	"scopedModels",
	"routerPool",
	"tools",
	"excludeTools",
	"noTools",
	"toolProfileFilter",
	"resourceProfileDefinitions",
	"resourceProfileJson",
	"resourceProfiles",
	"customTools",
	"orchestrationProfile",
	"sessionStartEvent",
] as const satisfies readonly (keyof ServiceActivationOptions)[];
type ActivationField = (typeof activationFields)[number];

export interface CreateAgentSessionFromServicesOptions extends Pick<ServiceActivationOptions, ActivationField> {
	services: AgentSessionServices;
	sessionManager: SessionManager;
}

/**
 * Coherent cwd-bound runtime services for one effective session cwd.
 *
 * This is infrastructure only. The AgentSession itself is created separately so
 * session options can be resolved against these services first.
 */
export interface AgentSessionServices {
	cwd: string;
	agentDir: string;
	authStorage: AuthStorage;
	settingsManager: SettingsManager;
	modelRegistry: ModelRegistry;
	resourceLoader: ResourceLoader;
	diagnostics: AgentSessionRuntimeDiagnostic[];
}

function applyExtensionFlagValues(
	resourceLoader: ResourceLoader,
	extensionFlagValues: Map<string, boolean | string> | undefined,
): AgentSessionRuntimeDiagnostic[] {
	if (!extensionFlagValues) {
		return [];
	}

	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	const extensionsResult = resourceLoader.getExtensions();
	const registeredFlags = new Map<string, { type: "boolean" | "string" }>();
	for (const extension of extensionsResult.extensions) {
		for (const [name, flag] of extension.flags) {
			registeredFlags.set(name, { type: flag.type });
		}
	}

	const unknownFlags: string[] = [];
	for (const [name, value] of extensionFlagValues) {
		const flag = registeredFlags.get(name);
		if (!flag) {
			unknownFlags.push(name);
			continue;
		}
		if (flag.type === "boolean") {
			extensionsResult.runtime.flagValues.set(name, true);
			continue;
		}
		if (typeof value === "string") {
			extensionsResult.runtime.flagValues.set(name, value);
			continue;
		}
		diagnostics.push({
			type: "error",
			message: `Extension flag "--${name}" requires a value`,
		});
	}

	if (unknownFlags.length > 0) {
		diagnostics.push({
			type: "error",
			message: `Unknown option${unknownFlags.length === 1 ? "" : "s"}: ${unknownFlags.map((name) => `--${name}`).join(", ")}`,
		});
	}

	return diagnostics;
}

/**
 * Create cwd-bound runtime services.
 *
 * Returns services plus diagnostics. It does not create an AgentSession.
 */
export function createTrustedSettingsManager(cwd: string, agentDir: string, projectTrusted?: boolean): SettingsManager {
	return SettingsManager.create(cwd, agentDir, {
		projectTrusted:
			projectTrusted ??
			resolveProjectTrust(
				cwd,
				new ProjectTrustStore(agentDir, { readOnly: true }),
				readGlobalProjectTrustDefault(agentDir),
			),
	});
}

export async function createAgentSessionServices(
	options: CreateAgentSessionServicesOptions,
): Promise<AgentSessionServices> {
	const cwd = resolvePath(options.cwd);
	const agentDir = options.agentDir ? resolvePath(options.agentDir) : getAgentDir();
	const authStorage = options.authStorage ?? AuthStorage.create(configFile(agentDir, "auth.json"));
	const settingsManager =
		options.settingsManager ?? createTrustedSettingsManager(cwd, agentDir, options.projectTrusted);
	const modelRegistry =
		options.modelRegistry ?? ModelRegistry.create(authStorage, configFile(agentDir, "models.json"));
	bindSavedBedrockScope(settingsManager, modelRegistry);
	const resourceLoader = new DefaultResourceLoader({
		...(options.resourceLoaderOptions ?? {}),
		cwd,
		agentDir,
		settingsManager,
	});
	try {
		await resourceLoader.reload();

		const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
		const extensionsResult = resourceLoader.getExtensions();
		applyPendingProviders(
			extensionsResult.runtime,
			extensionsResult.extensions.filter((extension) =>
				isExtensionAllowedAtRuntime(settingsManager, extension, undefined, cwd, agentDir),
			),
			(name, config) => {
				modelRegistry.registerProvider(name, config);
				return modelRegistry.getProviderGeneration(name);
			},
			(extensionPath, error) => {
				const message = error instanceof Error ? error.message : String(error);
				diagnostics.push({ type: "error", message: `Extension "${extensionPath}" error: ${message}` });
			},
		);
		diagnostics.push(...applyExtensionFlagValues(resourceLoader, options.extensionFlagValues));
		// A worker's tool-grant extension runs whole but only its granted tools take effect; name what it asked for
		// beyond that so the narrowing is visible, not silent.
		for (const extension of extensionsResult.extensions) {
			const ignored = describeToolOnlyIgnored(extension);
			if (ignored) diagnostics.push({ type: "warning", message: ignored });
		}

		return {
			cwd,
			agentDir,
			authStorage,
			settingsManager,
			modelRegistry,
			resourceLoader,
			diagnostics,
		};
	} catch (error) {
		try {
			await resourceLoader.dispose();
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], "Session service preparation and cleanup failed.");
		}
		throw error;
	}
}

/**
 * Create an AgentSession from previously created services.
 *
 * This keeps session creation separate from service creation so callers can
 * resolve model, thinking, tools, and other session inputs against the target
 * cwd before constructing the session.
 */
export async function createAgentSessionFromServices(
	options: CreateAgentSessionFromServicesOptions,
): Promise<CreateAgentSessionResult> {
	return createAgentSessionViaPort<SessionActivationPayload, CreateAgentSessionResult>(sessionOptions(options));
}

/** The CLI applied the profile before loading extensions and assigning flags. Activate that exact generation. */
export function activatePreparedCliSession(
	options: Omit<CreateAgentSessionFromServicesOptions, keyof ResourceProfileOptions>,
): Promise<CreateAgentSessionResult> {
	return openAgentSessionViaPort<SessionActivationPayload, CreateAgentSessionResult>(
		sessionOptions(options),
		"prepared",
	);
}

function sessionOptions(options: CreateAgentSessionFromServicesOptions): SessionActivationPayload {
	const { cwd, agentDir, authStorage, settingsManager, modelRegistry, resourceLoader } = options.services;
	const session: SessionActivationPayload = {
		cwd,
		agentDir,
		authStorage,
		settingsManager,
		modelRegistry,
		resourceLoader,
		sessionManager: options.sessionManager,
	};
	activationFields.forEach(<K extends ActivationField>(key: K) => {
		session[key] = options[key];
	});
	return session;
}
