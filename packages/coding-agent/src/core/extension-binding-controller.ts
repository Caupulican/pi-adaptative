/**
 * Extension runtime binding: the boundary between {@link AgentSession} and the {@link
 * ExtensionRunner} it hosts. Owns the public `bindExtensions()` entry point (stores the
 * host-supplied UI/mode/callback bindings, applies them to the runner, fires the session-start
 * event, discovers extension-contributed resources, and initializes memory), the resource
 * discovery pass that turns extension-reported skill/prompt/theme paths into labeled {@link
 * ResourceExtensionPaths}, and `bindExtensionCore` — the ~30-method translation of the session's
 * own public surface (send message, set model, compact, abort, reload, …) into the `ExtensionActions`
 * / `ExtensionContextActions` shape `ExtensionRunner.bindCore` expects.
 *
 * Extracted verbatim from agent-session.ts (god-file decomposition). All logic here is pure code
 * motion — no behavior changes. State that other collaborators (RuntimeBuilder, LocalRuntimeController,
 * HumanInputController) also read (`_extensionUIContext`, `_extensionMode`, `_extensionCommandContextActions`,
 * `_extensionShutdownHandler`, `_extensionErrorListener`) stays host-owned and is reached through the
 * same get/set deps accessors those collaborators already use; `_extensionAbortHandler` and the
 * error-unsubscribe callback are touched only within this binding boundary, so they are owned here.
 *
 * Host-binding boundary note (see runtime-builder.ts): `bindExtensionCore` exposes session identity
 * to the extension runner, not tool-registry build logic, which is why it lives in its own dedicated
 * module rather than inside RuntimeBuilder; RuntimeBuilder still invokes it (and `applyExtensionBindings`
 * / `extendResourcesFromExtensions`) through {@link RuntimeBuilderDeps}, one level further delegated.
 */

import { basename, dirname } from "node:path";
import type { Api, ImageContent, Model, TextContent, Usage } from "@caupulican/pi-ai";
import type { Agent, ThinkingLevel } from "../kernel/index.ts";
import type { CustomMessage } from "../kernel/messages.ts";
import type { SessionManager } from "../kernel/node.ts";
import { runOrQueueCustomEntry } from "../kernel/session-mutation-queue.ts";
import { listSlashCommands, type SlashCommandResources } from "../kernel/slash-commands.ts";
import { spawnedUsageReportIdPrefix } from "../kernel/spawned-usage.ts";
import type { ExtensionBindings } from "./agent-session-contracts.ts";
import type { AgentSessionRuntime } from "./agent-session-runtime.ts";
import type { MemoryProvider as ContextMemoryProvider } from "./context/memory-provider-contract.ts";
import { BOT_SESSION_USAGE_LABEL } from "./cost/usage-records.ts";
import type {
	CompactOptions,
	ContextUsage,
	ExtensionCommandContextActions,
	ExtensionContext,
	ExtensionErrorListener,
	ExtensionRunner,
	ExtensionRuntime,
	ExtensionUIContext,
	SendUserMessageOptions,
	SessionStartEvent,
	ShutdownHandler,
	ToolInfo,
} from "./extensions/index.ts";
import {
	type ManagedLaneEvent,
	type ManagedLaneHostFacts,
	NO_MANAGED_LANE_HOST_FACTS,
} from "./extensions/managed-lane-records.ts";
import type { MemoryProvider } from "./extensions/types.ts";
import { blockedKnowledgeHandoff, type HandoffKnowledgePort } from "./memory/knowledge-projection.ts";
import type { ModelRegistry } from "./models/model-registry.ts";
import type { ResourceExtensionPaths, ResourceLoader } from "./resource-loader.ts";
import type {
	ResourceProfileFilterSettings,
	ResourceProfileKind,
	ResourceProfileSettings,
} from "./settings/settings-schema.ts";
import { RESOURCE_PROFILE_KINDS } from "./settings/settings-schema.ts";
import { assertExtensionCustomType } from "./turn-origin.ts";
import { type RuntimeWorkLease, runtimeGenerationAdmission } from "./util/runtime-generation-admission.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface ExtensionBindingControllerSettingsSource {
	getEffectiveExternalResourceRoots(): string[];
	getResourceProfileFilter(kind: ResourceProfileKind): Required<ResourceProfileFilterSettings>;
}

export interface ExtensionBindingControllerDeps {
	getAgentDir(): string;
	getAgent(): Agent;
	getExtensionRunner(): ExtensionRunner;
	getSessionStartEvent(): SessionStartEvent;
	getCwd(): string;
	getResourceLoader(): ResourceLoader;
	getSessionManager(): SessionManager;
	getSettingsManager(): ExtensionBindingControllerSettingsSource;
	getModelRegistry(): ModelRegistry;
	getModel(): Model<Api> | undefined;
	getActiveToolNames(): string[];
	getAllTools(): ToolInfo[];
	setActiveToolsByName(toolNames: string[], assertCurrent?: () => void): void;
	refreshToolRegistry(): void;
	rebuildSystemPrompt(toolNames: string[]): string;
	setBaseSystemPrompt(prompt: string): void;
	readonly commandResources: SlashCommandResources;
	getThinkingLevel(): ThinkingLevel;
	setThinkingLevel(level: ThinkingLevel, assertCurrent?: () => void): void;
	setModel(model: Model<Api>, assertCurrent?: () => void): Promise<void>;
	sendCustomMessage(
		message: Pick<CustomMessage, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
		runtimeLease?: RuntimeWorkLease,
	): Promise<void>;
	sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: SendUserMessageOptions,
		runtimeLease?: RuntimeWorkLease,
	): Promise<void>;
	setSessionName(name: string, assertCurrent?: () => void): void;
	registerMemoryProvider(provider: MemoryProvider, assertCurrent?: () => void): void;
	registerContextMemoryProvider(provider: ContextMemoryProvider, assertCurrent?: () => void): void;
	addSpawnedUsage(
		usage: Usage,
		opts?: { label?: string; sourceSessionId?: string; reportId?: string },
	): string | undefined;
	recordManagedLane(event: ManagedLaneEvent, host: ManagedLaneHostFacts): void;
	/** Owner preferences and exact granted knowledge for a handoff an extension starts; absent in minimal hosts. */
	handoffKnowledge?: HandoffKnowledgePort;
	isForegroundBusy(): boolean;
	getPendingMessageCount(): number;
	isStreaming(): boolean;
	isCompacting(): boolean;
	getContextUsage(): ContextUsage | undefined;
	compactForExtension(options?: CompactOptions): void;
	reload(): Promise<void>;
	abort(): Promise<void>;
	getSystemPrompt(): string;
	getExtensionCommandContextActions(): ExtensionCommandContextActions | undefined;
	refreshCurrentModelFromRegistry(): void;
	initializeMemory(): Promise<void>;
	getExtensionUIContext(): ExtensionUIContext | undefined;
	setExtensionUIContext(uiContext: ExtensionUIContext | undefined): void;
	getExtensionMode(): ExtensionContext["mode"];
	setExtensionMode(mode: ExtensionContext["mode"]): void;
	setExtensionCommandContextActions(actions: ExtensionCommandContextActions | undefined): void;
	getExtensionShutdownHandler(): ShutdownHandler | undefined;
	setExtensionShutdownHandler(handler: ShutdownHandler | undefined): void;
	getExtensionErrorListener(): ExtensionErrorListener | undefined;
	setExtensionErrorListener(listener: ExtensionErrorListener | undefined): void;
}

/** Compile the current session's effective resource authority into a self-contained profile.
 * Empty allows become explicit wildcards so activating this snapshot in a child preserves the
 * parent's unrestricted kinds instead of triggering strict-profile deny-all semantics. */
export function compileEffectiveResourceProfileSnapshot(
	settingsManager: Pick<ExtensionBindingControllerSettingsSource, "getResourceProfileFilter">,
): ResourceProfileSettings {
	const snapshot: ResourceProfileSettings = {};
	for (const kind of RESOURCE_PROFILE_KINDS) {
		const filter = settingsManager.getResourceProfileFilter(kind);
		snapshot[kind] = {
			allow: filter.allow.length > 0 ? [...filter.allow] : ["*"],
			block: [...filter.block],
		};
	}
	return snapshot;
}

/** The fields an extension's usage report is declared to carry (`ExtensionAPI.reportSpawnedUsage`). */
type ExtensionUsageReport = { label?: string; sourceSessionId?: string; reportId?: string };
const EXTENSION_USAGE_REPORT_FIELDS: ReadonlySet<string> = new Set(["label", "sourceSessionId", "reportId"]);

/**
 * An extension's usage report as recorded: exactly its declared fields. Any other field (a charged range's `from` or
 * `through`, its instance or date, a model or components), a field that is not a primitive string, the label
 * `bot-session` and a report id in the bot charges' namespace are refused, naming them: a bot
 * session's charged ranges are the bot host's alone, so an extension's report cannot mask or reshape a bot's charges.
 */
function extensionUsageReport(opts: ExtensionUsageReport | undefined): ExtensionUsageReport {
	if (opts === undefined) return {};
	if (typeof opts !== "object" || opts === null) throw new Error("reportSpawnedUsage: its options must be an object.");
	for (const key of Reflect.ownKeys(opts))
		if (typeof key === "symbol" || !EXTENSION_USAGE_REPORT_FIELDS.has(key))
			throw new Error(`reportSpawnedUsage: an extension's report cannot carry "${String(key)}".`);
	// Each field is read once, as an own data property: a getter could answer the checks and the record differently, and
	// a String object passes `===` against a string, so only a primitive string is taken.
	const field = (name: keyof ExtensionUsageReport): string | undefined => {
		const descriptor = Object.getOwnPropertyDescriptor(opts, name);
		if (descriptor === undefined) return undefined;
		if (!("value" in descriptor))
			throw new Error(`reportSpawnedUsage: "${name}" must be a plain value, not an accessor.`);
		const value: unknown = descriptor.value;
		if (value === undefined) return undefined;
		if (typeof value !== "string") throw new Error(`reportSpawnedUsage: "${name}" must be a string.`);
		return value;
	};
	const label = field("label");
	const sourceSessionId = field("sourceSessionId");
	const reportId = field("reportId");
	if (reportId?.startsWith(spawnedUsageReportIdPrefix(BOT_SESSION_USAGE_LABEL)))
		throw new Error(
			`reportSpawnedUsage: report ids starting "${spawnedUsageReportIdPrefix(BOT_SESSION_USAGE_LABEL)}" are reserved for bot session charges.`,
		);
	if (label === BOT_SESSION_USAGE_LABEL)
		throw new Error(
			`reportSpawnedUsage: the label "${BOT_SESSION_USAGE_LABEL}" is reserved for bot session charges.`,
		);
	return { label, sourceSessionId, reportId };
}

export class ExtensionBindingController {
	private readonly deps: ExtensionBindingControllerDeps;
	private extensionAbortHandler?: () => void;
	private extensionErrorUnsubscriber?: () => void;
	private reloadProviderTx: symbol | undefined;
	private retiringProviderRunner: ExtensionRunner | undefined;

	constructor(deps: ExtensionBindingControllerDeps) {
		this.deps = deps;
	}

	setReloadProviderTransaction(token: symbol | undefined): void {
		this.reloadProviderTx = token;
	}

	setRetiringProviderRunner(runner: ExtensionRunner | undefined): void {
		this.retiringProviderRunner = runner;
	}

	/** Host-only provider cleanup for an unloading extension generation. */
	unregisterExtensionProviders(runtime: ExtensionRuntime, extensionPath: string): void {
		const registry = this.deps.getModelRegistry();
		const names = runtime.getProvidersForExtension(extensionPath);
		const entries = names.map((name) => ({
			name,
			generation: runtime.providerRegistrations.get(name)?.generation ?? registry.getProviderGeneration(name),
		}));
		if (entries.length > 0) registry.unregisterProvidersIfGenerationMatches(entries, this.reloadProviderTx);
		for (const name of names) runtime.providerRegistrations.delete(name);
		this.deps.refreshCurrentModelFromRegistry();
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this.deps.setExtensionUIContext(bindings.uiContext);
		}
		if (bindings.mode !== undefined) {
			this.deps.setExtensionMode(bindings.mode);
		}
		if (bindings.commandContextActions !== undefined) {
			this.deps.setExtensionCommandContextActions(bindings.commandContextActions);
		}
		if (bindings.abortHandler !== undefined) {
			this.extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this.deps.setExtensionShutdownHandler(bindings.shutdownHandler);
		}
		if (bindings.onError !== undefined) {
			this.deps.setExtensionErrorListener(bindings.onError);
		}

		this.applyExtensionBindings(this.deps.getExtensionRunner());
		await this.deps.getExtensionRunner().emit(this.deps.getSessionStartEvent());
		await this.extendResourcesFromExtensions(
			this.deps.getSessionStartEvent().reason === "reload" ? "reload" : "startup",
		);
		// Initialize the memory subsystem after extensions have had a chance to register providers.
		await this.deps.initializeMemory();
	}

	async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		const runner = this.deps.getExtensionRunner();
		if (!runner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await runner.emitResourcesDiscover(this.deps.getCwd(), reason);

		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this.deps.getResourceLoader().extendResources(extensionPaths);
		const rebuiltSystemPrompt = this.deps.rebuildSystemPrompt(this.deps.getActiveToolNames());
		this.deps.setBaseSystemPrompt(rebuiltSystemPrompt);
		this.deps.getAgent().state.systemPrompt = rebuiltSystemPrompt;
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = entry.extensionPath.startsWith("<") ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (extensionPath.startsWith("<")) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	applyExtensionBindings(runner: ExtensionRunner): void {
		runner.setUIContext(this.deps.getExtensionUIContext());
		runner.setMode(this.deps.getExtensionMode());
		runner.bindCommandContext(this.deps.getExtensionCommandContextActions());

		this.extensionErrorUnsubscriber?.();
		const errorListener = this.deps.getExtensionErrorListener();
		this.extensionErrorUnsubscriber = errorListener ? runner.onError(errorListener) : undefined;
	}

	bindExtensionCore(runner: ExtensionRunner): void {
		const admission = runtimeGenerationAdmission(this.deps.getAgentDir());
		const assertResourceMutation = (): void => {
			runner.assertRuntimeActive();
			admission.assertResourceMutation(runner);
		};
		const sendInSettledGeneration = async (send: (lease: RuntimeWorkLease) => Promise<void>): Promise<void> => {
			await admission.deliverMessageIntent(async (lease) => {
				// Rollback invalidates the rejected candidate before publication wakes this intent.
				// A surviving old generation's rollback-start messages remain deliverable.
				runner.assertRuntimeActive();
				await send(lease);
			});
		};
		runner.bindCore(
			{
				sendMessage: (message, options) => {
					assertExtensionCustomType(message.customType);
					sendInSettledGeneration((lease) => this.deps.sendCustomMessage(message, options, lease)).catch((err) => {
						this.deps.getExtensionRunner().emitError({
							extensionPath: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				sendUserMessage: (content, options) => {
					let deliveryEntered = false;
					sendInSettledGeneration(async (lease) => {
						deliveryEntered = true;
						await this.deps.sendUserMessage(content, options, lease);
					}).catch((err) => {
						if (!deliveryEntered) {
							try {
								options?.onAccepted?.(false);
							} catch (callbackError) {
								this.deps.getExtensionRunner().emitError({
									extensionPath: "<runtime>",
									event: "send_user_message_acceptance",
									error: callbackError instanceof Error ? callbackError.message : String(callbackError),
								});
							}
						}
						this.deps.getExtensionRunner().emitError({
							extensionPath: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				appendEntry: (customType, data) => {
					assertResourceMutation();
					assertExtensionCustomType(customType);
					const manager = this.deps.getSessionManager();
					runOrQueueCustomEntry(manager, customType, data);
				},
				queueSessionMutation: (commit) => {
					assertResourceMutation();
					return this.deps.getSessionManager().queueMutation(() => {
						assertResourceMutation();
						commit();
					});
				},
				setSessionName: (name) => {
					assertResourceMutation();
					this.deps.setSessionName(name, assertResourceMutation);
				},
				getSessionName: () => {
					return this.deps.getSessionManager().getSessionName();
				},
				setLabel: (entryId, label) => {
					assertResourceMutation();
					this.deps.getSessionManager().appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.deps.getActiveToolNames(),
				getAllTools: () => this.deps.getAllTools(),
				setActiveTools: (toolNames) => {
					assertResourceMutation();
					this.deps.setActiveToolsByName(toolNames, assertResourceMutation);
				},
				refreshTools: () => {
					assertResourceMutation();
					this.deps.refreshToolRegistry();
				},
				getCommands: () => listSlashCommands(runner.getRegisteredCommands(), this.deps.commandResources),
				setModel: async (model) => {
					assertResourceMutation();
					const resource = admission.beginResourceMutation(runner);
					try {
						if (!this.deps.getModelRegistry().hasConfiguredAuth(model)) return false;
						await this.deps.setModel(model, resource.assertCurrent);
						return true;
					} finally {
						resource.release();
					}
				},
				getThinkingLevel: () => this.deps.getThinkingLevel(),
				setThinkingLevel: (level) => {
					assertResourceMutation();
					this.deps.setThinkingLevel(level, assertResourceMutation);
				},
				getExternalResourceRoots: () => this.deps.getSettingsManager().getEffectiveExternalResourceRoots(),
				getEffectiveResourceProfile: () => compileEffectiveResourceProfileSnapshot(this.deps.getSettingsManager()),
				registerMemoryProvider: (provider) => {
					assertResourceMutation();
					this.deps.registerMemoryProvider(provider, assertResourceMutation);
				},
				registerContextMemoryProvider: (provider) => {
					assertResourceMutation();
					this.deps.registerContextMemoryProvider(provider, assertResourceMutation);
				},
				reportSpawnedUsage: (usage, opts) => {
					this.deps.addSpawnedUsage(usage, extensionUsageReport(opts));
				},
				reportManagedLane: (event) => {
					// An extension's report is its claim: the host facts (a placed job's placement) are never taken from it.
					this.deps.recordManagedLane(event, NO_MANAGED_LANE_HOST_FACTS);
				},
				getHandoffPersonaGuidance: () => this.deps.handoffKnowledge?.getHandoffPersonaGuidance(),
				projectKnowledgeForHandoff: (references, maxBytes) =>
					this.deps.handoffKnowledge?.projectKnowledgeForHandoff(references, maxBytes) ??
					blockedKnowledgeHandoff("knowledge_unavailable"),
			},
			{
				getModel: () => this.deps.getModel(),
				isIdle: () => !this.deps.isForegroundBusy(),
				getSignal: () => this.deps.getAgent().signal,
				abort: () => {
					if (this.extensionAbortHandler) {
						this.extensionAbortHandler();
						return;
					}
					void this.deps.abort();
				},
				hasPendingMessages: () => this.deps.getPendingMessageCount() > 0,
				shutdown: () => {
					this.deps.getExtensionShutdownHandler()?.();
				},
				getContextUsage: () => this.deps.getContextUsage(),
				compact: (options) => this.deps.compactForExtension(options),
				reload: () => {
					if (this.deps.isStreaming()) {
						return Promise.reject(
							new Error(
								"ctx.reload() cannot run while the agent is streaming or a tool call is active. Wait for ctx.isIdle(), queue a follow-up /reload, or use an idle command/event handler so hot reload cannot destabilize the UI.",
							),
						);
					}
					if (this.deps.isCompacting()) {
						return Promise.reject(
							new Error(
								"ctx.reload() cannot run during context compaction or branch summarization. Let compaction finish before reloading so the session tree and UI remain stable.",
							),
						);
					}
					const actions = this.deps.getExtensionCommandContextActions();
					if (!actions) {
						return this.deps.reload();
					}
					return actions.reload();
				},
				getSystemPrompt: () => this.deps.getSystemPrompt(),
			},
			{
				registerProvider: (name, config) => {
					assertResourceMutation();
					if (this.retiringProviderRunner === runner) {
						throw new Error("Retiring extension cannot register providers during shutdown.");
					}
					const registry = this.deps.getModelRegistry();
					if (this.reloadProviderTx) registry.registerProviderInTransaction(name, config, this.reloadProviderTx);
					else registry.registerProvider(name, config);
					this.deps.refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					assertResourceMutation();
					if (this.retiringProviderRunner === runner) return false;
					const registry = this.deps.getModelRegistry();
					if (this.reloadProviderTx)
						registry.unregisterProvidersIfGenerationMatches(
							[{ name, generation: registry.getProviderGeneration(name) }],
							this.reloadProviderTx,
						);
					else registry.unregisterProvider(name);
					this.deps.refreshCurrentModelFromRegistry();
					return true;
				},
				unregisterProviderIfGenerationMatches: (name, generation) => {
					assertResourceMutation();
					if (this.retiringProviderRunner === runner) return false;
					this.deps
						.getModelRegistry()
						.unregisterProvidersIfGenerationMatches([{ name, generation }], this.reloadProviderTx);
					this.deps.refreshCurrentModelFromRegistry();
					return true;
				},
				setProviderModelScope: (provider, modelIds) => {
					assertResourceMutation();
					if (this.retiringProviderRunner === runner) {
						throw new Error("Retiring extension cannot modify provider model scopes during shutdown.");
					}
					const registry = this.deps.getModelRegistry();
					if (this.reloadProviderTx)
						registry.setProviderModelScopeInTransaction(provider, modelIds, this.reloadProviderTx);
					else registry.setProviderModelScope(provider, modelIds);
				},
			},
		);
	}
}

/** Print and RPC follow the session bound by the host, including after a fork or switch. */
export function headlessCommandActions(
	host: Pick<AgentSessionRuntime, "newSession" | "fork" | "switchSession">,
	session: () => AgentSessionRuntime["session"],
): ExtensionCommandContextActions {
	return {
		waitForIdle: () => session().agent.waitForIdle(),
		newSession: async (options) => host.newSession(options),
		fork: async (entryId, options) => {
			const { cancelled } = await host.fork(entryId, options);
			return { cancelled };
		},
		navigateTree: async (targetId, options) => {
			const { cancelled } = await session().navigateTree(targetId, {
				summarize: options?.summarize,
				customInstructions: options?.customInstructions,
				replaceInstructions: options?.replaceInstructions,
				label: options?.label,
			});
			return { cancelled };
		},
		switchSession: async (sessionPath, options) => host.switchSession(sessionPath, options),
		reload: async () => {
			await session().reload();
		},
	};
}
