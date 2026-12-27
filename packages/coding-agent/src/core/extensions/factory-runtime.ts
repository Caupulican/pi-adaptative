import * as path from "node:path";
import type { KeyId } from "@caupulican/pi-tui";
import type { EventBus } from "../../kernel/event-bus.ts";
import type { SessionManager } from "../../kernel/node.ts";
import { createSyntheticSourceInfo, syntheticSourceName } from "../../kernel/source-info.ts";
import { runSettlesWithin } from "../../kernel/timer-port.ts";
import { assertExtensionCustomType, assertExtensionToolName } from "../../kernel/turn-origin.ts";
import { resolvePath } from "../../utils/paths.ts";
import { getAgentDir } from "../storage/runtime-config.ts";
import type { ExecOptions } from "../util/exec.ts";
import { execCommand } from "../util/exec.ts";
import { assertSessionIdentityDeclaration } from "./extension-session-scope.ts";
import { disposeExtensionEventSubscriptions, isExtensionGenerationInactive } from "./lifecycle.ts";
import { DEFAULT_STALE_EXTENSION_CONTEXT_MESSAGE } from "./stale-context.ts";
import { createExtensionStorage } from "./storage.ts";
import { createToolOnlyExtensionAPI } from "./tool-only-api.ts";
import type {
	Extension,
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
	ExtensionRuntime,
	HandlerFn,
	MessageRenderer,
	ProviderConfig,
	RegisteredCommand,
	RegisteredTool,
	ToolDefinition,
} from "./types.ts";

export const EXTENSION_FACTORY_TIMEOUT_MS = 30_000;

class ExtensionFactoryTimeoutError extends Error {}

/** Create the shared pre-bind state used by both file-backed and inline extension factories. */
export function createExtensionRuntime(): ExtensionRuntime {
	const notInitialized = () => {
		throw new Error("Extension runtime not initialized. Action methods cannot be called during extension loading.");
	};
	const state: { staleMessage?: string } = {};
	const assertActive = () => {
		if (state.staleMessage) throw new Error(state.staleMessage);
	};
	const providerRegistrations: ExtensionRuntime["providerRegistrations"] = new Map();
	const memoryProvidersByExtension = new Map<string, Set<Parameters<ExtensionRuntime["registerMemoryProvider"]>[0]>>();
	const contextMemoryProvidersByExtension = new Map<
		string,
		Set<Parameters<ExtensionRuntime["registerContextMemoryProvider"]>[0]>
	>();
	const extensionStorageOwners = new Map<string, Extension>();
	const runtime: ExtensionRuntime = {
		sendMessage: notInitialized,
		sendUserMessage: notInitialized,
		appendEntry: notInitialized,
		queueSessionMutation: notInitialized,
		setSessionName: notInitialized,
		getSessionName: notInitialized,
		setLabel: notInitialized,
		getActiveTools: notInitialized,
		getAllTools: notInitialized,
		setActiveTools: notInitialized,
		refreshTools: () => {},
		getCommands: notInitialized,
		setModel: notInitialized,
		getThinkingLevel: notInitialized,
		setThinkingLevel: notInitialized,
		getExternalResourceRoots: notInitialized,
		getEffectiveResourceProfile: notInitialized,
		registerMemoryProvider: notInitialized,
		registerContextMemoryProvider: notInitialized,
		reportSpawnedUsage: notInitialized,
		reportManagedLane: notInitialized,
		getHandoffPersonaGuidance: notInitialized,
		projectKnowledgeForHandoff: notInitialized,
		flagValues: new Map(),
		pendingProviderRegistrations: [],
		loadingGenerationOwners: new Set<object>(),
		assertActive,
		assertResourceMutation: () => {},
		invalidate: (message) => {
			state.staleMessage ??= message ?? DEFAULT_STALE_EXTENSION_CONTEXT_MESSAGE;
		},
		registerProvider: (name, config, extensionPath = "<unknown>", owner) => {
			runtime.pendingProviderRegistrations.push({ name, config, extensionPath, ...(owner ? { owner } : {}) });
		},
		unregisterProvider: (name, extensionPath, owner) => {
			runtime.pendingProviderRegistrations = runtime.pendingProviderRegistrations.filter(
				(entry) =>
					entry.name !== name ||
					(owner !== undefined
						? entry.owner !== owner
						: extensionPath !== undefined && entry.extensionPath !== extensionPath),
			);
		},
		providerRegistrations,
		getProvidersForExtension: (extensionPath, owner) => {
			const names: string[] = [];
			for (const [name, registration] of providerRegistrations)
				if (registration.extensionPath === extensionPath && (!owner || registration.owner === owner))
					names.push(name);
			return names;
		},
		memoryProvidersByExtension,
		contextMemoryProvidersByExtension,
		extensionStorageOwners,
	};
	return runtime;
}

export function isExtensionOwnerActive(runtime: ExtensionRuntime, owner: object): boolean {
	return (
		!runtime.activeGenerationOwners ||
		runtime.activeGenerationOwners.has(owner) ||
		Boolean(runtime.loadingGenerationOwners?.has(owner))
	);
}

export function assertActiveProviderOwner(
	runtime: ExtensionRuntime,
	extensionPath: string | undefined,
	owner?: object,
): void {
	if (!extensionPath) throw new Error("Model registry writes require an active extension owner.");
	if (owner && !isExtensionOwnerActive(runtime, owner)) {
		throw new Error(`Extension generation is no longer active: ${extensionPath}`);
	}
}

/** Startup needs models before bindCore. Both phases admit only the selected generation
 * and record the last successful owner for rollback and live unload. */
export function applyPendingProviders(
	runtime: ExtensionRuntime,
	extensions: readonly Extension[],
	register: (name: string, config: ProviderConfig) => number | undefined,
	report: (path: string, error: unknown) => void,
): ExtensionRuntime["registerProvider"] {
	const apply: ExtensionRuntime["registerProvider"] = (name, config, extensionPath, owner) => {
		const generation = register(name, config);
		runtime.providerRegistrations.set(name, {
			config,
			extensionPath,
			...(owner ? { owner } : {}),
			...(generation !== undefined ? { generation } : {}),
		});
	};
	if (runtime.pendingProviderRegistrations.length) {
		const allowed = new Set(extensions.map((extension) => extension.path));
		const allowedOwners = new Set<object>(extensions.map((extension) => extension.disposers));
		for (const { name, config, extensionPath, owner } of runtime.pendingProviderRegistrations) {
			if (!allowed.has(extensionPath) || (owner && !allowedOwners.has(owner))) continue;
			try {
				apply(name, config, extensionPath, owner);
			} catch (error) {
				report(extensionPath, error);
			}
		}
		runtime.pendingProviderRegistrations = [];
	}
	return apply;
}

export function createExtension(extensionPath: string, resolvedPath: string): Extension {
	const source = syntheticSourceName(extensionPath) ?? "local";
	const baseDir = extensionPath.startsWith("<") ? undefined : path.dirname(resolvedPath);
	return {
		path: extensionPath,
		resolvedPath,
		sourceInfo: createSyntheticSourceInfo(extensionPath, { source, baseDir }),
		handlers: new Map(),
		tools: new Map(),
		messageRenderers: new Map(),
		markdownTransformers: [],
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
		eventUnsubscribes: [],
		disposers: [],
	};
}

interface FactoryRegistrationState {
	state: "pending" | "live" | "discarded";
	staged?: { ext: Extension; flagValues: Map<string, boolean | string> };
	assertAdmitted?: () => void;
}

function createExtensionAPI(
	extension: Extension,
	runtime: ExtensionRuntime,
	cwd: string,
	eventBus: EventBus,
	agentDir: string,
	registration: FactoryRegistrationState,
): ExtensionAPI {
	const generationAbort = new AbortController();
	// This host-owned disposer is registered before the factory receives the API, so generation
	// teardown cancels admitted commands before any extension-owned disposer can wait on them.
	extension.disposers.push(() => {
		registration.state = "discarded";
		registration.staged = undefined;
		generationAbort.abort();
	});
	const targetExtension = () =>
		registration.state === "pending" && registration.staged ? registration.staged.ext : extension;
	const sharedRuntime = runtime;
	runtime = new Proxy(sharedRuntime, {
		get(target, property, receiver) {
			if (property === "assertActive") {
				return () => {
					target.assertActive();
					if (
						registration.state === "discarded" ||
						isExtensionGenerationInactive(extension) ||
						!isExtensionOwnerActive(target, extension.disposers)
					) {
						throw new Error(`Extension generation is no longer active: ${extension.path}`);
					}
				};
			}
			return Reflect.get(target, property, receiver);
		},
	});

	return {
		getStorage(namespace: string) {
			runtime.assertActive();
			if (extension.storage) {
				if (extension.storage.namespace !== namespace) {
					throw new Error(
						`Extension ${extension.path} already owns storage namespace ${extension.storage.namespace}; cannot also use ${namespace}`,
					);
				}
				return extension.storage;
			}
			const storage = createExtensionStorage(agentDir, namespace, runtime.assertActive, (disposer) =>
				extension.disposers.push(disposer),
			);
			const previousOwner = runtime.extensionStorageOwners.get(namespace);
			if (previousOwner && previousOwner.path !== extension.path) {
				throw new Error(
					`Extension storage namespace ${namespace} is already owned by ${previousOwner.path}; ${extension.path} cannot also use it`,
				);
			}
			runtime.extensionStorageOwners.set(namespace, extension);
			extension.disposers.push(() => {
				if (runtime.extensionStorageOwners.get(namespace) !== extension) return;
				if (previousOwner && !isExtensionGenerationInactive(previousOwner)) {
					runtime.extensionStorageOwners.set(namespace, previousOwner);
				} else {
					runtime.extensionStorageOwners.delete(namespace);
				}
			});
			extension.storage = storage;
			return storage;
		},
		on(event: string, handler: HandlerFn): void {
			runtime.assertActive();
			runtime.assertResourceMutation?.();
			const target = targetExtension();
			const handlers = target.handlers.get(event) ?? [];
			handlers.push(handler);
			target.handlers.set(event, handlers);
		},
		registerTool(tool: ToolDefinition): void {
			runtime.assertActive();
			registration.assertAdmitted?.();
			runtime.assertResourceMutation?.();
			// A malformed parameter schema used to be accepted here and only failed later, inside
			// provider request serialization, taking every tool of the request down with it.
			// Hand-ported from upstream acaa253cc (#9300).
			if (typeof tool.parameters !== "object" || tool.parameters === null || Array.isArray(tool.parameters)) {
				throw new Error(
					`Tool "${tool.name}" registered by extension "${extension.path}" must define an object parameter schema.`,
				);
			}
			assertExtensionToolName(tool.name);
			assertSessionIdentityDeclaration(tool);
			const registered: RegisteredTool = { definition: tool, sourceInfo: extension.sourceInfo };
			if (registration.state === "pending" && registration.staged) {
				registration.staged.ext.tools.set(tool.name, registered);
				return;
			}
			const previousTool = extension.tools.get(tool.name);
			extension.tools.set(tool.name, registered);
			try {
				runtime.refreshTools();
			} catch (error) {
				if (previousTool !== undefined) extension.tools.set(tool.name, previousTool);
				else extension.tools.delete(tool.name);
				throw error;
			}
		},
		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
			runtime.assertActive();
			registration.assertAdmitted?.();
			runtime.assertResourceMutation?.();
			targetExtension().commands.set(name, { name, sourceInfo: extension.sourceInfo, ...options });
		},
		registerShortcut(
			shortcut: KeyId,
			options: {
				description?: string;
				handler: (ctx: ExtensionContext) => Promise<void> | void;
			},
		): void {
			runtime.assertActive();
			registration.assertAdmitted?.();
			runtime.assertResourceMutation?.();
			targetExtension().shortcuts.set(shortcut, { shortcut, extensionPath: extension.path, ...options });
		},
		registerFlag(
			name: string,
			options: { description?: string; type: "boolean" | "string"; default?: boolean | string },
		): void {
			runtime.assertActive();
			registration.assertAdmitted?.();
			runtime.assertResourceMutation?.();
			if (registration.state === "pending" && registration.staged) {
				registration.staged.ext.flags.set(name, { name, extensionPath: extension.path, ...options });
				if (
					options.default !== undefined &&
					!runtime.flagValues.has(name) &&
					!registration.staged.flagValues.has(name)
				)
					registration.staged.flagValues.set(name, options.default);
				return;
			}
			extension.flags.set(name, { name, extensionPath: extension.path, ...options });
			if (options.default !== undefined && !runtime.flagValues.has(name))
				runtime.flagValues.set(name, options.default);
		},
		registerMessageRenderer<T>(customType: string, renderer: MessageRenderer<T>): void {
			runtime.assertActive();
			runtime.assertResourceMutation?.();
			targetExtension().messageRenderers.set(customType, renderer as MessageRenderer);
		},
		registerMarkdownTransformer(transformer): void {
			runtime.assertActive();
			runtime.assertResourceMutation?.();
			targetExtension().markdownTransformers.push(transformer);
		},
		getFlag(name: string) {
			runtime.assertActive();
			return extension.flags.has(name) ? runtime.flagValues.get(name) : undefined;
		},
		sendMessage(message, options): void {
			runtime.assertActive();
			runtime.sendMessage(message, options);
		},
		sendUserMessage(content, options): void {
			try {
				runtime.assertActive();
			} catch (error) {
				try {
					options?.onAccepted?.(false);
				} catch (callbackError) {
					throw new AggregateError([error, callbackError], "Extension message refusal callback failed");
				}
				throw error;
			}
			runtime.sendUserMessage(content, options);
		},
		appendEntry(customType, data): void {
			runtime.assertActive();
			runtime.appendEntry(customType, data);
		},
		async appendEntryAsync(customType, data) {
			runtime.assertActive();
			await runtime.queueSessionMutation(() => runtime.appendEntry(customType, data));
		},
		setSessionName(name): void {
			runtime.assertActive();
			runtime.setSessionName(name);
		},
		async setSessionNameAsync(name) {
			runtime.assertActive();
			await runtime.queueSessionMutation(() => runtime.setSessionName(name));
		},
		getSessionName() {
			runtime.assertActive();
			return runtime.getSessionName();
		},
		setLabel(entryId, label): void {
			runtime.assertActive();
			runtime.setLabel(entryId, label);
		},
		async setLabelAsync(entryId, label) {
			runtime.assertActive();
			await runtime.queueSessionMutation(() => runtime.setLabel(entryId, label));
		},
		exec(command: string, args: string[], options?: ExecOptions) {
			runtime.assertActive();
			return execCommand(command, args, options?.cwd ?? cwd, {
				...options,
				signal: options?.signal
					? AbortSignal.any([options.signal, generationAbort.signal])
					: generationAbort.signal,
			});
		},
		getActiveTools() {
			runtime.assertActive();
			return runtime.getActiveTools();
		},
		getAllTools() {
			runtime.assertActive();
			return runtime.getAllTools();
		},
		setActiveTools(toolNames): void {
			runtime.assertActive();
			runtime.setActiveTools(toolNames);
		},
		getCommands() {
			runtime.assertActive();
			return runtime.getCommands();
		},
		getExternalResourceRoots() {
			runtime.assertActive();
			return runtime.getExternalResourceRoots();
		},
		getEffectiveResourceProfile() {
			runtime.assertActive();
			return runtime.getEffectiveResourceProfile();
		},
		registerMemoryProvider(provider): void {
			runtime.assertActive();
			runtime.registerMemoryProvider(provider);
			const providers = runtime.memoryProvidersByExtension.get(extension.path) ?? new Set();
			providers.add(provider);
			runtime.memoryProvidersByExtension.set(extension.path, providers);
		},
		registerContextMemoryProvider(provider): void {
			runtime.assertActive();
			runtime.registerContextMemoryProvider(provider);
			const providers = runtime.contextMemoryProvidersByExtension.get(extension.path) ?? new Set();
			providers.add(provider);
			runtime.contextMemoryProvidersByExtension.set(extension.path, providers);
		},
		reportSpawnedUsage(usage, options): void {
			runtime.assertActive();
			runtime.reportSpawnedUsage(usage, options);
		},
		reportManagedLane(event): void {
			runtime.assertActive();
			runtime.reportManagedLane(event);
		},
		getHandoffPersonaGuidance(): string | undefined {
			runtime.assertActive();
			return runtime.getHandoffPersonaGuidance();
		},
		projectKnowledgeForHandoff(references, maxBytes) {
			runtime.assertActive();
			return runtime.projectKnowledgeForHandoff(references, maxBytes);
		},
		setModel(model) {
			runtime.assertActive();
			return runtime.setModel(model);
		},
		getThinkingLevel() {
			runtime.assertActive();
			return runtime.getThinkingLevel();
		},
		setThinkingLevel(level): void {
			runtime.assertActive();
			runtime.setThinkingLevel(level);
		},
		async setThinkingLevelAsync(level) {
			runtime.assertActive();
			await runtime.queueSessionMutation(() => runtime.setThinkingLevel(level));
		},
		registerProvider(name, config): void {
			runtime.assertActive();
			registration.assertAdmitted?.();
			runtime.registerProvider(name, config, extension.path, extension.disposers);
		},
		unregisterProvider(name): void {
			runtime.assertActive();
			runtime.unregisterProvider(name, extension.path, extension.disposers);
		},
		onDispose(disposer): void {
			runtime.assertActive();
			extension.disposers.push(disposer);
		},
		events: {
			emit: (channel, data) => {
				runtime.assertActive();
				eventBus.emit(channel, data);
			},
			on: (channel, handler) => {
				runtime.assertActive();
				const unsubscribe = eventBus.on(channel, handler);
				extension.eventUnsubscribes.push(unsubscribe);
				return unsubscribe;
			},
		},
	} as ExtensionAPI;
}

/**
 * The API a factory receives. With `toolOnly` (the tool names a worker launch profile granted from this
 * file) it is the restricted view of `tool-only-api.ts`; if that view cannot be built the load is refused,
 * never served the full API.
 */
function createFactoryAPI(
	extension: Extension,
	runtime: ExtensionRuntime,
	cwd: string,
	eventBus: EventBus,
	agentDir: string,
	toolOnly: readonly string[] | undefined,
	registration: FactoryRegistrationState,
): ExtensionAPI {
	const api = createExtensionAPI(extension, runtime, cwd, eventBus, agentDir, registration);
	if (toolOnly === undefined) return api;
	try {
		return createToolOnlyExtensionAPI(api, extension, toolOnly);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(
			`Granted worker extension ${extension.path} was refused: its tool-only extension view could not be built (${reason}). The grant was not widened; fix the launch profile's extensionToolGrants entry.`,
		);
	}
}

/** All extension entry points share registration, timeout, disposal and rollback. */
export async function runExtensionFactory(
	factory: ExtensionFactory,
	extension: Extension,
	runtime: ExtensionRuntime,
	cwd: string,
	eventBus: EventBus,
	agentDir: string,
	{
		factoryTimeoutMs: timeoutMs = EXTENSION_FACTORY_TIMEOUT_MS,
		toolOnly,
		assertAdmitted,
	}: { factoryTimeoutMs?: number; toolOnly?: readonly string[]; assertAdmitted?: () => void } = {},
): Promise<void> {
	const registration: FactoryRegistrationState = {
		state: "pending",
		staged: extension.lazy
			? { ext: createExtension(extension.path, extension.resolvedPath), flagValues: new Map() }
			: undefined,
		assertAdmitted,
	};
	const wasLazyLoaded = Boolean(extension.lazy?.loaded);
	const snapshot = snapshotExtensionLoadRuntime(runtime, extension);
	const assertCurrent = () => {
		runtime.assertActive();
		if (
			registration.state === "discarded" ||
			isExtensionGenerationInactive(extension) ||
			(extension.lazy && runtime.activeGenerationOwners && !runtime.activeGenerationOwners.has(extension.disposers))
		) {
			throw new Error(`Extension generation is no longer active: ${extension.path}`);
		}
		assertAdmitted?.();
	};
	runtime.loadingGenerationOwners?.add(extension.disposers);
	try {
		assertCurrent();
		const api = createFactoryAPI(extension, runtime, cwd, eventBus, agentDir, toolOnly, registration);
		const completion = Promise.resolve().then(() => factory(api));
		if (!(await runSettlesWithin(completion, Math.max(0, timeoutMs))))
			throw new ExtensionFactoryTimeoutError(`Extension factory timed out after ${timeoutMs}ms`);
		await completion;
		assertCurrent();
		if (registration.staged) {
			runtime.assertResourceMutation?.();
			registration.state = "live";
			const { ext: stagedExt, flagValues: stagedFlagValues } = registration.staged;
			for (const [name, tool] of stagedExt.tools) extension.tools.set(name, tool);
			for (const [name, cmd] of stagedExt.commands) extension.commands.set(name, cmd);
			for (const [key, shortcut] of stagedExt.shortcuts) extension.shortcuts.set(key, shortcut);
			for (const [name, flag] of stagedExt.flags) extension.flags.set(name, flag);
			for (const [name, value] of stagedFlagValues)
				if (!runtime.flagValues.has(name)) runtime.flagValues.set(name, value);
			for (const [event, handlers] of stagedExt.handlers) {
				const existing = extension.handlers.get(event) ?? [];
				existing.push(...handlers);
				extension.handlers.set(event, existing);
			}
			for (const [customType, renderer] of stagedExt.messageRenderers)
				extension.messageRenderers.set(customType, renderer);
			extension.markdownTransformers.push(...stagedExt.markdownTransformers);
			registration.staged = undefined;
			if (extension.lazy) extension.lazy.loaded = true;
			runtime.refreshTools?.();
		} else {
			registration.state = "live";
		}
	} catch (error) {
		registration.state = "discarded";
		registration.staged = undefined;
		if (extension.lazy) extension.lazy.loaded = wasLazyLoaded;
		restoreExtensionLoadRuntime(runtime, extension, snapshot);
		// A lazy factory may retry an ordinary failure. A timed-out factory can still be running.
		await disposeExtensionEventSubscriptions([extension], {
			deactivate: !extension.lazy || error instanceof ExtensionFactoryTimeoutError,
		});
		if (!extension.lazy) {
			try {
				runtime.refreshTools?.();
			} catch {}
		}
		throw error;
	} finally {
		runtime.loadingGenerationOwners?.delete(extension.disposers);
	}
}

interface ExtensionLoadRuntimeSnapshot {
	pendingProviderRegistrations: ExtensionRuntime["pendingProviderRegistrations"];
	flagValues: Map<string, boolean | string>;
	providerRegistrations: ExtensionRuntime["providerRegistrations"];
	tools: Extension["tools"];
	commands: Extension["commands"];
	markdownTransformers: Extension["markdownTransformers"];
	storage: Extension["storage"];
}

/**
 * Snapshot both the shared runtime state and the loading extension's own registries, so a
 * mid-factory failure can be rolled back to exactly this point (F9). Tools/commands/markdown
 * transformers live on the `Extension` object itself, not the shared runtime, hence the extra
 * parameter.
 */
function snapshotExtensionLoadRuntime(runtime: ExtensionRuntime, extension: Extension): ExtensionLoadRuntimeSnapshot {
	return {
		pendingProviderRegistrations: [...runtime.pendingProviderRegistrations],
		flagValues: new Map(runtime.flagValues),
		providerRegistrations: new Map(runtime.providerRegistrations),
		tools: new Map(extension.tools),
		commands: new Map(extension.commands),
		markdownTransformers: [...extension.markdownTransformers],
		storage: extension.storage,
	};
}

function restoreExtensionLoadRuntime(
	runtime: ExtensionRuntime,
	extension: Extension,
	snapshot: ExtensionLoadRuntimeSnapshot,
): void {
	for (const [name, current] of runtime.providerRegistrations) {
		const previous = snapshot.providerRegistrations.get(name);
		if (
			!previous ||
			previous.config !== current.config ||
			previous.extensionPath !== current.extensionPath ||
			previous.owner !== current.owner
		) {
			try {
				runtime.unregisterProvider(name, current.extensionPath, current.owner);
			} catch {}
		}
	}
	for (const [name, previous] of snapshot.providerRegistrations) {
		const current = runtime.providerRegistrations.get(name);
		if (
			current?.config === previous.config &&
			current.extensionPath === previous.extensionPath &&
			current.owner === previous.owner
		)
			continue;
		try {
			runtime.registerProvider(name, previous.config, previous.extensionPath, previous.owner);
		} catch {}
	}
	runtime.pendingProviderRegistrations = snapshot.pendingProviderRegistrations;
	runtime.flagValues.clear();
	for (const [name, value] of snapshot.flagValues) runtime.flagValues.set(name, value);
	// Only lazy tool placeholders exist before the first factory call.
	extension.handlers.clear();
	extension.messageRenderers.clear();
	extension.flags.clear();
	extension.shortcuts.clear();
	extension.tools.clear();
	for (const [name, tool] of snapshot.tools) extension.tools.set(name, tool);
	extension.commands.clear();
	for (const [name, command] of snapshot.commands) extension.commands.set(name, command);
	extension.markdownTransformers.length = 0;
	extension.markdownTransformers.push(...snapshot.markdownTransformers);
	extension.storage = snapshot.storage;
}

/** The session manager writers that name the custom type they write (a custom entry, a custom message, a batch's custom item). */
const CUSTOM_TYPE_WRITERS: ReadonlySet<string> = new Set([
	"appendCustomEntry",
	"appendCustomMessageEntry",
	"appendMessage",
	"appendMessageBatch",
	"appendParentInput",
]);

/** The custom types one call of a custom-type writer writes, read from the argument shape that writer takes. */
function customTypesWritten(writer: string, args: readonly unknown[]): string[] {
	const first: unknown = args[0];
	if (writer === "appendCustomEntry" || writer === "appendCustomMessageEntry")
		return typeof first === "string" ? [first] : [];
	if (writer === "appendMessageBatch") {
		if (!Array.isArray(first)) return [];
		return first.flatMap(
			(item: { kind?: unknown; message?: { role?: unknown; customType?: unknown } } | undefined) =>
				(item?.kind === "custom" || item?.message?.role === "custom") &&
				typeof item.message?.customType === "string"
					? [item.message.customType]
					: [],
		);
	}
	const message = first as { role?: unknown; customType?: unknown } | undefined;
	const isCustom = writer === "appendParentInput" || message?.role === "custom";
	return isCustom && typeof message?.customType === "string" ? [message.customType] : [];
}

/**
 * The session manager writers only the host runs. Each records an entry a host reader trusts for a decision (a compaction, a
 * request or tool record, a parent-input wake or note, a branch summary) under a type that is not a custom one, or under one
 * the writer picks itself, so the custom-type check cannot cover it: a setup is refused them outright.
 */
const HOST_ONLY_WRITERS: ReadonlySet<string> = new Set([
	"appendMessageBatchAwaitable",
	"appendMessageBatchWithReceipt",
	"enableBackgroundAppends",
	"settleBackgroundAppends",
	"queueMutation",
	"appendCompaction",
	"appendCompactionStart",
	"appendCompactionEnd",
	"appendRequestSnapshot",
	"appendProviderRequestTerminal",
	"appendForegroundToolStarts",
	"appendForegroundToolStart",
	"appendForegroundToolTerminal",
	"appendSteeredParentInput",
	"skipPendingParentInput",
	"recordParentNoteRequest",
	"beginParentInputWake",
	"recordParentInputWakeRequest",
	"settleParentInputWake",
	"branchWithSummary",
]);

/**
 * The session manager an extension's `newSession` setup receives. A write that names a custom type is refused first when the
 * host reserves that type (`assertExtensionCustomType`); a host-only writer (`HOST_ONLY_WRITERS`) is refused outright; every
 * other member reaches the manager unchanged, its methods bound to it, so reads and the host's own writes behave as before.
 */
export function extensionSetupSessionManager(sessionManager: SessionManager): SessionManager {
	return new Proxy(sessionManager, {
		get(target, property) {
			const value: unknown = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			const method = value as (...args: unknown[]) => unknown;
			const name = typeof property === "string" ? property : undefined;
			if (name !== undefined && HOST_ONLY_WRITERS.has(name))
				return () => {
					throw new Error(
						`Session manager method "${name}" is reserved by the host; an extension cannot call it.`,
					);
				};
			const customWriter = name !== undefined && CUSTOM_TYPE_WRITERS.has(name) ? name : undefined;
			return (...args: unknown[]) => {
				if (customWriter !== undefined)
					for (const customType of customTypesWritten(customWriter, args)) assertExtensionCustomType(customType);
				return method.apply(target, args);
			};
		},
	});
}

export async function loadExtensionFromFactory(
	factory: ExtensionFactory,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	extensionPath = "<inline>",
	options: { factoryTimeoutMs?: number; agentDir?: string } = {},
): Promise<Extension> {
	const extension = createExtension(extensionPath, extensionPath);
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(options.agentDir ?? getAgentDir());
	try {
		await runExtensionFactory(factory, extension, runtime, resolvedCwd, eventBus, resolvedAgentDir, options);
	} catch (error) {
		// Attach the rolled-back extension so callers (and tests) can confirm the doomed
		// registrations are gone, without loosening the throw-on-failure contract.
		if (error instanceof Error) (error as Error & { extension?: Extension }).extension = extension;
		throw error;
	}
	return extension;
}
