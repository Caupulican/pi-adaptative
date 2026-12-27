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
	const memoryProvidersByExtension = new Map<string, Set<MemoryProviderEntry>>();
	const contextMemoryProvidersByExtension = new Map<string, Set<ContextMemoryProviderEntry>>();
	const memoryProvidersByOwner = new WeakMap<object, Set<MemoryProviderEntry>>();
	const contextMemoryProvidersByOwner = new WeakMap<object, Set<ContextMemoryProviderEntry>>();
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
		unregisterMemoryProvider: () => {},
		registerContextMemoryProvider: notInitialized,
		unregisterContextMemoryProvider: () => {},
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
		memoryProvidersByOwner,
		contextMemoryProvidersByOwner,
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
	register: (name: string, config: ProviderConfig, tx?: symbol) => number | undefined,
	report: (path: string, error: unknown) => void,
): ExtensionRuntime["registerProvider"] {
	const apply: ExtensionRuntime["registerProvider"] = (name, config, extensionPath, owner, tx) => {
		const generation = register(name, config, tx);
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
/** Bind provider registration/unregistration, transaction hooks, and live admission defense-in-depth onto `runtime`. */
export function bindProviderRuntime(
	runtime: ExtensionRuntime,
	extensions: readonly Extension[],
	modelRegistry: {
		registerProvider: (name: string, config: ProviderConfig) => void;
		registerProviderInTransaction?: (name: string, config: ProviderConfig, tx: symbol) => void;
		unregisterProvider: (name: string) => void;
		unregisterProvidersIfGenerationMatches: (
			entries: ReadonlyArray<{ name: string; generation: number }>,
			tx?: symbol,
		) => unknown;
		getProviderGeneration: (name: string) => number;
	},
	providerActions:
		| {
				registerProvider?: (name: string, config: ProviderConfig, tx?: symbol) => void;
				// biome-ignore lint/suspicious/noConfusingVoidType: void allows bare return statements
				unregisterProvider?: (name: string, tx?: symbol) => boolean | void;
				unregisterProviderIfGenerationMatches?: (
					name: string,
					generation: number,
					tx?: symbol,
					// biome-ignore lint/suspicious/noConfusingVoidType: void allows bare return statements
				) => boolean | void;
				providerTx?: ExtensionRuntime["providerTx"];
		  }
		| undefined,
	reportError: (path: string, error: unknown) => void,
	getLazyExtensionDenial?: (extension: Extension) => string | undefined,
): void {
	const applyRegisterProvider = applyPendingProviders(
		runtime,
		extensions,
		(name, config, tx) => {
			if (providerActions?.registerProvider) providerActions.registerProvider(name, config, tx);
			else if (tx && modelRegistry.registerProviderInTransaction)
				modelRegistry.registerProviderInTransaction(name, config, tx);
			else modelRegistry.registerProvider(name, config);
			return modelRegistry.getProviderGeneration(name);
		},
		reportError,
	);
	runtime.providerTx = providerActions?.providerTx;
	runtime.registerProvider = (name, config, extensionPath, owner, tx) => {
		assertActiveProviderOwner(runtime, extensionPath, owner);
		if (getLazyExtensionDenial && (!owner || !runtime.loadingGenerationOwners?.has(owner))) {
			const ext = extensions.find((e) => (owner ? e.disposers === owner : e.path === extensionPath));
			const denial = ext ? getLazyExtensionDenial(ext) : undefined;
			if (denial !== undefined) throw new Error(denial);
		}
		applyRegisterProvider(name, config, extensionPath!, owner, tx);
	};
	runtime.unregisterProvider = (name, extensionPath, owner, tx) => {
		assertActiveProviderOwner(runtime, extensionPath, owner);
		const entry = runtime.providerRegistrations.get(name);
		if (!entry || entry.extensionPath !== extensionPath || (owner && entry.owner !== owner)) return;
		let applied = true;
		if (entry.generation !== undefined) {
			if (providerActions?.unregisterProviderIfGenerationMatches)
				applied = providerActions.unregisterProviderIfGenerationMatches(name, entry.generation, tx) !== false;
			else modelRegistry.unregisterProvidersIfGenerationMatches([{ name, generation: entry.generation }], tx);
		} else if (providerActions?.unregisterProvider) applied = providerActions.unregisterProvider(name, tx) !== false;
		else modelRegistry.unregisterProvider(name);
		if (applied) runtime.providerRegistrations.delete(name);
	};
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
type StagedProviderOp =
	| { kind: "register"; name: string; config: ProviderConfig }
	| { kind: "unregister"; name: string };
type StagedEventSub = {
	channel: string;
	handler: (data: unknown) => void;
	unsubscribed: boolean;
	liveUnsubscribe?: () => void;
};
type MemoryProviderEntry = Parameters<ExtensionRuntime["registerMemoryProvider"]>[0];
type ContextMemoryProviderEntry = Parameters<ExtensionRuntime["registerContextMemoryProvider"]>[0];
type PendingProviderEntry = ExtensionRuntime["pendingProviderRegistrations"][number];
type BoundProviderEntry = NonNullable<ReturnType<ExtensionRuntime["providerRegistrations"]["get"]>>;
type PendingProviderUndoEntry =
	| { kind: "pending-add"; entries: Set<PendingProviderEntry> }
	| { kind: "pending-remove"; entries: PendingProviderEntry[] };
type MemoryUndoEntry<T> =
	| { kind: "add"; provider: T }
	| { kind: "adopt"; provider: T }
	| { kind: "replace"; previous: T; next: T };
interface StagedFactoryState {
	ext: Extension;
	flagValues: Map<string, boolean | string>;
	memoryProviders: MemoryProviderEntry[];
	contextMemoryProviders: ContextMemoryProviderEntry[];
	providerOps: StagedProviderOp[];
	eventSubscriptions: StagedEventSub[];
}
interface FactoryRegistrationState {
	state: "pending" | "live" | "discarded";
	staged?: StagedFactoryState;
	assertAdmitted?: () => void;
	assertAttemptActive?: () => void;
}
interface AttemptJournal {
	recordFlag(name: string, value: boolean | string): void;
	registerMemoryProvider(provider: MemoryProviderEntry): void;
	registerContextMemoryProvider(provider: ContextMemoryProviderEntry): void;
	registerProvider(name: string, config: ProviderConfig): void;
	unregisterProvider(name: string): void;
	commit(): void;
	rollback(): void;
}
function createAttemptJournal(runtime: ExtensionRuntime, extension: Extension): AttemptJournal {
	const addedFlags: Array<{ name: string; value: boolean | string }> = [];
	const memUndo: MemoryUndoEntry<MemoryProviderEntry>[] = [];
	const ctxMemUndo: MemoryUndoEntry<ContextMemoryProviderEntry>[] = [];
	const pendingOps: PendingProviderUndoEntry[] = [];
	const boundByName = new Map<
		string,
		{ previous: BoundProviderEntry | undefined; lastApplied: BoundProviderEntry | undefined }
	>();
	let tx: symbol | undefined;
	let committed = false;
	const ensureTx = (): symbol | undefined => {
		if (!committed && tx === undefined) tx = runtime.providerTx?.begin();
		return tx;
	};
	const removeEntry = <K, T>(m: { get(k: K): Set<T> | undefined; delete(k: K): boolean }, k: K, x: T) => {
		const s = m.get(k);
		if (s?.delete(x) && s.size === 0) m.delete(k);
	};
	const addEntry = <K, T>(m: { get(k: K): Set<T> | undefined; set(k: K, v: Set<T>): unknown }, k: K, x: T) => {
		const s = m.get(k) ?? new Set<T>();
		const added = !s.has(x);
		s.add(x);
		m.set(k, s);
		return added;
	};
	const ownedByAny = <T>(m: Map<string, Set<T>>, x: T) => [...m.values()].some((s) => s.has(x));
	const ownedByOther = <T>(m: Map<string, Set<T>>, match: (x: T) => boolean) => {
		for (const [p, s] of m) if (p !== extension.path) for (const x of s) if (match(x)) return true;
		return false;
	};
	const tryRestore = <T>(register: (p: T) => boolean | undefined, p: T) => {
		try {
			register(p);
		} catch {}
	};
	const memSpec = () =>
		[
			runtime.memoryProvidersByExtension,
			runtime.memoryProvidersByOwner,
			memUndo,
			(p: MemoryProviderEntry) => p.name,
			(p: MemoryProviderEntry) => runtime.registerMemoryProvider(p),
			runtime.unregisterMemoryProvider,
		] as const;
	const ctxSpec = () =>
		[
			runtime.contextMemoryProvidersByExtension,
			runtime.contextMemoryProvidersByOwner,
			ctxMemUndo,
			(p: ContextMemoryProviderEntry) => p.id,
			(p: ContextMemoryProviderEntry) => runtime.registerContextMemoryProvider(p),
			runtime.unregisterContextMemoryProvider,
		] as const;
	const registerTracked = <T>(
		provider: T,
		byPath: Map<string, Set<T>>,
		byOwner: WeakMap<object, Set<T>> | undefined,
		undo: MemoryUndoEntry<T>[],
		getKey: (p: T) => string,
		register: (p: T) => boolean | undefined,
		unregister: ((p: T) => void) | undefined,
	) => {
		const key = getKey(provider);
		const pathSet = byPath.get(extension.path);
		const ownerSet = byOwner?.get(extension.disposers);
		const prior = pathSet ? [...pathSet].find((e) => e === provider || getKey(e) === key) : undefined;
		if (
			prior !== undefined &&
			!ownerSet?.has(prior) &&
			!ownedByOther(byPath, (x) => x === prior || getKey(x) === key)
		) {
			if (prior === provider) {
				if (byOwner && addEntry(byOwner, extension.disposers, provider) && !committed)
					undo.push({ kind: "adopt", provider });
				return;
			}
			if (unregister) {
				unregister(prior);
				let inserted: boolean | undefined;
				try {
					inserted = register(provider);
				} catch (error) {
					tryRestore(register, prior);
					throw error;
				}
				if (inserted === false) return tryRestore(register, prior);
				pathSet!.delete(prior);
				addEntry(byPath, extension.path, provider);
				if (byOwner) addEntry(byOwner, extension.disposers, provider);
				if (!committed) undo.push({ kind: "replace", previous: prior, next: provider });
				return;
			}
		}
		const inserted = register(provider);
		if (inserted === false || (inserted === undefined && ownedByAny(byPath, provider))) return;
		const addedToPath = addEntry(byPath, extension.path, provider);
		if (byOwner) addEntry(byOwner, extension.disposers, provider);
		if (!committed && addedToPath) undo.push({ kind: "add", provider });
	};
	const rollbackTracked = <T>(
		byPath: Map<string, Set<T>>,
		byOwner: WeakMap<object, Set<T>> | undefined,
		undo: MemoryUndoEntry<T>[],
		_getKey: (p: T) => string,
		register: (p: T) => boolean | undefined,
		unregister: ((p: T) => void) | undefined,
	) => {
		for (let i = undo.length - 1; i >= 0; i--) {
			const op = undo[i]!;
			if (op.kind === "adopt") {
				if (byOwner) removeEntry(byOwner, extension.disposers, op.provider);
				continue;
			}
			const target = op.kind === "add" ? op.provider : op.next;
			try {
				unregister?.(target);
			} catch {}
			removeEntry(byPath, extension.path, target);
			if (byOwner) removeEntry(byOwner, extension.disposers, target);
			if (op.kind === "replace") {
				tryRestore(register, op.previous);
				addEntry(byPath, extension.path, op.previous);
			}
		}
	};
	return {
		recordFlag: (name, value) => addedFlags.push({ name, value }),
		registerMemoryProvider: (provider) => registerTracked(provider, ...memSpec()),
		registerContextMemoryProvider: (provider) => registerTracked(provider, ...ctxSpec()),
		registerProvider: (name, config) => {
			const activeTx = ensureTx();
			const prevPending = new Set(runtime.pendingProviderRegistrations);
			const previous = runtime.providerRegistrations.get(name);
			runtime.registerProvider(name, config, extension.path, extension.disposers, activeTx);
			const added = runtime.pendingProviderRegistrations.filter((entry) => !prevPending.has(entry));
			if (added.length > 0) pendingOps.push({ kind: "pending-add", entries: new Set(added) });
			const applied = runtime.providerRegistrations.get(name);
			if (applied && applied !== previous) {
				const tracked = boundByName.get(name);
				if (tracked) tracked.lastApplied = applied;
				else boundByName.set(name, { previous, lastApplied: applied });
			}
		},
		unregisterProvider: (name) => {
			const activeTx = ensureTx();
			const prevPending = runtime.pendingProviderRegistrations;
			const previous = runtime.providerRegistrations.get(name);
			runtime.unregisterProvider(name, extension.path, extension.disposers, activeTx);
			const curPending = new Set(runtime.pendingProviderRegistrations);
			const removed = prevPending.filter((entry) => !curPending.has(entry));
			if (removed.length > 0) pendingOps.push({ kind: "pending-remove", entries: removed });
			if (previous && !runtime.providerRegistrations.has(name)) {
				const tracked = boundByName.get(name);
				if (tracked) tracked.lastApplied = undefined;
				else boundByName.set(name, { previous, lastApplied: undefined });
			}
		},
		commit: () => {
			if (committed) return;
			committed = true;
			if (tx !== undefined) {
				const token = tx;
				tx = undefined;
				runtime.providerTx?.commit(token);
			}
			boundByName.clear();
			pendingOps.length = 0;
			memUndo.length = 0;
			ctxMemUndo.length = 0;
			addedFlags.length = 0;
		},
		rollback: () => {
			if (tx !== undefined) {
				const token = tx;
				tx = undefined;
				try {
					runtime.providerTx?.rollback(token);
				} catch {}
				for (const [name, { previous, lastApplied }] of boundByName) {
					if (runtime.providerRegistrations.get(name) !== lastApplied) continue;
					if (previous) runtime.providerRegistrations.set(name, previous);
					else runtime.providerRegistrations.delete(name);
				}
			} else {
				for (const [name, { previous, lastApplied }] of boundByName) {
					if (runtime.providerRegistrations.get(name) !== lastApplied) continue;
					if (lastApplied !== undefined) {
						try {
							runtime.unregisterProvider(name, lastApplied.extensionPath, lastApplied.owner);
						} catch {}
					}
					if (previous && (!previous.owner || isExtensionOwnerActive(runtime, previous.owner))) {
						try {
							runtime.registerProvider(name, previous.config, previous.extensionPath, previous.owner);
						} catch {}
					}
				}
			}
			for (let i = pendingOps.length - 1; i >= 0; i--) {
				const op = pendingOps[i]!;
				if (op.kind === "pending-add") {
					runtime.pendingProviderRegistrations = runtime.pendingProviderRegistrations.filter(
						(entry) => !op.entries.has(entry),
					);
				} else {
					const cur = new Set(runtime.pendingProviderRegistrations);
					for (const entry of op.entries) if (!cur.has(entry)) runtime.pendingProviderRegistrations.push(entry);
				}
			}
			rollbackTracked(...memSpec());
			rollbackTracked(...ctxSpec());
			for (const { name, value } of addedFlags) {
				if (runtime.flagValues.get(name) === value) runtime.flagValues.delete(name);
			}
		},
	};
}
function createExtensionAPI(
	extension: Extension,
	runtime: ExtensionRuntime,
	cwd: string,
	eventBus: EventBus,
	agentDir: string,
	registration: FactoryRegistrationState,
	journal: AttemptJournal,
): ExtensionAPI {
	const generationAbort = new AbortController();
	extension.disposers.push(() => {
		registration.state = "discarded";
		registration.staged = undefined;
		registration.assertAttemptActive = undefined;
		generationAbort.abort();
	});
	const targetExtension = () =>
		registration.state === "pending" && registration.staged ? registration.staged.ext : extension;
	const sharedRuntime = runtime;
	const shouldCheckRuntimeDenial = () =>
		registration.state !== "pending" || Boolean(extension.lazy) || !registration.assertAdmitted;
	const assertRegistrationAdmitted = () => {
		if (registration.state === "pending") registration.assertAttemptActive?.();
		registration.assertAdmitted?.();
		if (shouldCheckRuntimeDenial()) {
			const denial = sharedRuntime.getExtensionDenial?.(extension);
			if (denial !== undefined) throw new Error(denial);
		}
	};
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
			assertRegistrationAdmitted();
			runtime.assertResourceMutation?.();
			const target = targetExtension();
			const handlers = target.handlers.get(event) ?? [];
			handlers.push(handler);
			target.handlers.set(event, handlers);
		},
		registerTool(tool: ToolDefinition): void {
			runtime.assertActive();
			assertRegistrationAdmitted();
			runtime.assertResourceMutation?.();
			if (typeof tool.parameters !== "object" || tool.parameters === null || Array.isArray(tool.parameters)) {
				throw new Error(
					`Tool "${tool.name}" registered by extension "${extension.path}" must define an object parameter schema.`,
				);
			}
			const promptSnippet = tool.promptSnippet;
			if (promptSnippet !== undefined && typeof promptSnippet !== "string") {
				throw new Error(
					`Tool "${tool.name}" registered by extension "${extension.path}" has a non-string promptSnippet.`,
				);
			}
			const promptGuidelines = tool.promptGuidelines;
			if (
				promptGuidelines !== undefined &&
				(!Array.isArray(promptGuidelines) || promptGuidelines.some((line) => typeof line !== "string"))
			) {
				throw new Error(
					`Tool "${tool.name}" registered by extension "${extension.path}" must define promptGuidelines as an array of strings.`,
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
			let refreshed = false;
			let postRefreshChecked = false;
			const assertCommitted = () => {
				postRefreshChecked = true;
				runtime.assertActive();
				assertRegistrationAdmitted();
			};
			try {
				runtime.refreshTools(assertCommitted);
				refreshed = true;
				if (!postRefreshChecked) assertCommitted();
			} catch (error) {
				if (previousTool !== undefined) extension.tools.set(tool.name, previousTool);
				else extension.tools.delete(tool.name);
				if (refreshed) {
					try {
						runtime.refreshTools();
					} catch {}
				}
				throw error;
			}
		},
		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
			runtime.assertActive();
			assertRegistrationAdmitted();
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
			assertRegistrationAdmitted();
			runtime.assertResourceMutation?.();
			targetExtension().shortcuts.set(shortcut, { shortcut, extensionPath: extension.path, ...options });
		},
		registerFlag(
			name: string,
			options: { description?: string; type: "boolean" | "string"; default?: boolean | string },
		): void {
			runtime.assertActive();
			assertRegistrationAdmitted();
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
			if (options.default !== undefined && !runtime.flagValues.has(name)) {
				runtime.flagValues.set(name, options.default);
				journal.recordFlag(name, options.default);
			}
		},
		registerMessageRenderer<T>(customType: string, renderer: MessageRenderer<T>): void {
			runtime.assertActive();
			assertRegistrationAdmitted();
			runtime.assertResourceMutation?.();
			targetExtension().messageRenderers.set(customType, renderer as MessageRenderer);
		},
		registerMarkdownTransformer(transformer): void {
			runtime.assertActive();
			assertRegistrationAdmitted();
			runtime.assertResourceMutation?.();
			targetExtension().markdownTransformers.push(transformer);
		},
		getFlag(name: string) {
			runtime.assertActive();
			if (registration.state === "pending" && registration.staged?.ext.flags.has(name)) {
				return runtime.flagValues.has(name)
					? runtime.flagValues.get(name)
					: registration.staged.flagValues.get(name);
			}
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
			assertRegistrationAdmitted();
			if (registration.state === "pending" && registration.staged) {
				registration.staged.memoryProviders.push(provider);
				return;
			}
			journal.registerMemoryProvider(provider);
		},
		registerContextMemoryProvider(provider): void {
			runtime.assertActive();
			assertRegistrationAdmitted();
			if (registration.state === "pending" && registration.staged) {
				registration.staged.contextMemoryProviders.push(provider);
				return;
			}
			journal.registerContextMemoryProvider(provider);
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
			assertRegistrationAdmitted();
			if (registration.state === "pending" && registration.staged) {
				registration.staged.providerOps.push({ kind: "register", name, config });
				return;
			}
			journal.registerProvider(name, config);
		},
		unregisterProvider(name): void {
			runtime.assertActive();
			if (registration.state === "pending" && registration.staged) {
				registration.staged.providerOps.push({ kind: "unregister", name });
				return;
			}
			journal.unregisterProvider(name);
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
				assertRegistrationAdmitted();
				if (registration.state === "pending" && registration.staged) {
					const entry: StagedEventSub = { channel, handler, unsubscribed: false };
					registration.staged.eventSubscriptions.push(entry);
					return () => {
						entry.unsubscribed = true;
						entry.liveUnsubscribe?.();
						entry.liveUnsubscribe = undefined;
					};
				}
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
	journal: AttemptJournal,
): ExtensionAPI {
	const api = createExtensionAPI(extension, runtime, cwd, eventBus, agentDir, registration, journal);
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
		assertAttemptActive,
	}: {
		factoryTimeoutMs?: number;
		toolOnly?: readonly string[];
		assertAdmitted?: () => void;
		assertAttemptActive?: () => void;
	} = {},
): Promise<void> {
	const registration: FactoryRegistrationState = {
		state: "pending",
		staged: extension.lazy
			? {
					ext: createExtension(extension.path, extension.resolvedPath),
					flagValues: new Map(),
					memoryProviders: [],
					contextMemoryProviders: [],
					providerOps: [],
					eventSubscriptions: [],
				}
			: undefined,
		assertAdmitted,
		assertAttemptActive,
	};
	const wasLazyLoaded = Boolean(extension.lazy?.loaded);
	const localSnapshot = snapshotLocalExtensionState(extension);
	const journal = createAttemptJournal(runtime, extension);
	let toolsCommitted = false,
		postRefreshChecked = false,
		refreshed = false;
	const checkRuntimeDenial = () => registration.state !== "pending" || Boolean(extension.lazy) || !assertAdmitted;
	const assertCurrent = () => {
		runtime.assertActive();
		if (
			registration.state === "discarded" ||
			isExtensionGenerationInactive(extension) ||
			(extension.lazy && runtime.activeGenerationOwners && !runtime.activeGenerationOwners.has(extension.disposers))
		) {
			throw new Error(`Extension generation is no longer active: ${extension.path}`);
		}
		if (registration.state === "pending") registration.assertAttemptActive?.();
		assertAdmitted?.();
		if (checkRuntimeDenial()) {
			const denial = runtime.getExtensionDenial?.(extension);
			if (denial !== undefined) throw new Error(denial);
		}
	};
	runtime.loadingGenerationOwners?.add(extension.disposers);
	try {
		assertCurrent();
		const api = createFactoryAPI(extension, runtime, cwd, eventBus, agentDir, toolOnly, registration, journal);
		const completion = Promise.resolve().then(() => factory(api));
		if (!(await runSettlesWithin(completion, Math.max(0, timeoutMs))))
			throw new ExtensionFactoryTimeoutError(`Extension factory timed out after ${timeoutMs}ms`);
		await completion;
		assertCurrent();
		if (registration.staged) {
			runtime.assertResourceMutation?.();
			const staged = registration.staged;
			const { ext: stagedExt } = staged;
			for (const [name, value] of staged.flagValues) {
				if (!runtime.flagValues.has(name)) {
					runtime.flagValues.set(name, value);
					journal.recordFlag(name, value);
				}
			}
			for (const op of staged.providerOps) {
				if (op.kind === "register") journal.registerProvider(op.name, op.config);
				else journal.unregisterProvider(op.name);
			}
			for (const provider of staged.memoryProviders) journal.registerMemoryProvider(provider);
			for (const provider of staged.contextMemoryProviders) journal.registerContextMemoryProvider(provider);
			for (const sub of staged.eventSubscriptions) {
				if (sub.unsubscribed) continue;
				const unsub = eventBus.on(sub.channel, sub.handler);
				sub.liveUnsubscribe = unsub;
				extension.eventUnsubscribes.push(unsub);
			}
			for (const [name, tool] of stagedExt.tools) extension.tools.set(name, tool);
			for (const [name, cmd] of stagedExt.commands) extension.commands.set(name, cmd);
			for (const [key, shortcut] of stagedExt.shortcuts) extension.shortcuts.set(key, shortcut);
			for (const [name, flag] of stagedExt.flags) extension.flags.set(name, flag);
			for (const [event, handlers] of stagedExt.handlers) {
				const existing = extension.handlers.get(event) ?? [];
				existing.push(...handlers);
				extension.handlers.set(event, existing);
			}
			for (const [customType, renderer] of stagedExt.messageRenderers)
				extension.messageRenderers.set(customType, renderer);
			extension.markdownTransformers.push(...stagedExt.markdownTransformers);
			if (extension.lazy) extension.lazy.loaded = true;
			const assertCommitted = () => {
				postRefreshChecked = true;
				assertCurrent();
			};
			toolsCommitted = true;
			runtime.refreshTools?.(assertCommitted);
			refreshed = true;
			if (!postRefreshChecked) assertCommitted();
			journal.commit();
			registration.state = "live";
			registration.staged = undefined;
			registration.assertAttemptActive = undefined;
		} else {
			journal.commit();
			registration.state = "live";
			registration.assertAttemptActive = undefined;
		}
	} catch (error) {
		registration.state = "discarded";
		registration.staged = undefined;
		registration.assertAttemptActive = undefined;
		if (extension.lazy) extension.lazy.loaded = wasLazyLoaded;
		restoreLocalExtensionState(extension, localSnapshot);
		journal.rollback();
		if (!extension.lazy || (toolsCommitted && (!postRefreshChecked || refreshed))) {
			try {
				runtime.refreshTools?.();
			} catch {}
		}
		await disposeExtensionEventSubscriptions([extension], {
			deactivate: !extension.lazy || error instanceof ExtensionFactoryTimeoutError,
		});
		throw error;
	} finally {
		runtime.loadingGenerationOwners?.delete(extension.disposers);
	}
}

interface LocalExtensionSnapshot {
	tools: Extension["tools"];
	commands: Extension["commands"];
	handlers: Extension["handlers"];
	messageRenderers: Extension["messageRenderers"];
	flags: Extension["flags"];
	shortcuts: Extension["shortcuts"];
	markdownTransformers: Extension["markdownTransformers"];
	storage: Extension["storage"];
}

function snapshotLocalExtensionState(extension: Extension): LocalExtensionSnapshot {
	return {
		tools: new Map(extension.tools),
		commands: new Map(extension.commands),
		handlers: new Map(Array.from(extension.handlers, ([event, list]) => [event, [...list]])),
		messageRenderers: new Map(extension.messageRenderers),
		flags: new Map(extension.flags),
		shortcuts: new Map(extension.shortcuts),
		markdownTransformers: [...extension.markdownTransformers],
		storage: extension.storage,
	};
}

function restoreLocalExtensionState(extension: Extension, snapshot: LocalExtensionSnapshot): void {
	extension.handlers.clear();
	for (const [event, list] of snapshot.handlers) extension.handlers.set(event, list);
	extension.messageRenderers.clear();
	for (const [type, renderer] of snapshot.messageRenderers) extension.messageRenderers.set(type, renderer);
	extension.flags.clear();
	for (const [name, flag] of snapshot.flags) extension.flags.set(name, flag);
	extension.shortcuts.clear();
	for (const [key, shortcut] of snapshot.shortcuts) extension.shortcuts.set(key, shortcut);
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
