/**
 * Extension runner - executes extensions and manages their lifecycle.
 */

import type { ImageContent, Usage } from "@caupulican/pi-ai";
import type { KeyId } from "@caupulican/pi-tui";
import type { ResourceDiagnostic } from "../../kernel/diagnostics.ts";
import type { ExecutionContext } from "../../kernel/index.ts";
import { snapshotMessageData } from "../../kernel/message-data.ts";
import type { SessionManager } from "../../kernel/node.ts";
import { IndependentObserverSet } from "../../kernel/observer-dispatch.ts";
import { type Theme, theme } from "../../kernel/presentation-contracts.ts";
import { measureJsonLength } from "../../kernel/provider-request-estimator.ts";
import { assertExtensionCustomType, isUnchangedCustomMessage } from "../../kernel/turn-origin.ts";
import { type AgentMessage, safeErrorMessage } from "../../kernel/types.ts";
import { combineUsage } from "../../kernel/usage.ts";
import type { ModelRegistry } from "../models/model-registry.ts";
import { createBoundModelRegistryView, type ModelRegistryContract } from "../models/model-registry-contract.ts";
import { assertToolResultProofUnchanged } from "../proof/proof-sheet.ts";
import type { KeybindingsConfig } from "../util/keybindings.ts";
import { runRuntimeCandidateHandler } from "../util/runtime-generation-admission.ts";
import {
	assertActiveProviderOwner,
	bindProviderRuntime,
	extensionSetupSessionManager,
	isExtensionOwnerActive,
} from "./factory-runtime.ts";
import { isExtensionGenerationInactive } from "./lifecycle.ts";
import { resolveExtensionShortcuts } from "./shortcut-resolution.ts";
import { DEFAULT_STALE_EXTENSION_CONTEXT_MESSAGE } from "./stale-context.ts";
import { createToolOnlyExtensionContext } from "./tool-only-api.ts";
import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	BeforeProviderHeadersEvent,
	BeforeProviderRequestEvent,
	BuildSystemPromptOptions,
	ContextEvent,
	ContextEventResult,
	Extension,
	ExtensionActions,
	ExtensionCommandContext,
	ExtensionCommandContextActions,
	ExtensionContext,
	ExtensionContextActions,
	ExtensionError,
	ExtensionEvent,
	ExtensionFlag,
	ExtensionRuntime,
	ExtensionShortcut,
	ExtensionUIContext,
	HandlerFn,
	InputEvent,
	InputEventResult,
	InputSource,
	MarkdownTransformerContext,
	MessageEndEvent,
	MessageEndEventResult,
	MessageRenderer,
	ProviderConfig,
	RegisteredCommand,
	RegisteredTool,
	ReplacedSessionContext,
	ResolvedCommand,
	ResourcesDiscoverEvent,
	ResourcesDiscoverResult,
	SessionBeforeCompactResult,
	SessionBeforeForkResult,
	SessionBeforeSwitchResult,
	SessionBeforeTreeResult,
	SessionShutdownEvent,
	ToolCallEvent,
	ToolCallEventResult,
	ToolResultEvent,
	ToolResultEventResult,
	UiPromptKind,
	UserBashEvent,
	UserBashEventResult,
} from "./types.ts";

/** Combined result from all before_agent_start handlers */
interface BeforeAgentStartCombinedResult {
	messages?: NonNullable<BeforeAgentStartEventResult["message"]>[];
	systemPrompt?: string;
	/** `"now"` when any extension that changed the system prompt asked for it at once. */
	systemPromptUrgency?: "now";
}
interface SessionBeforeTreeCombinedResult {
	/** Last handler decision (or the first cancellation), without reading unrelated extension fields. */
	result?: SessionBeforeTreeResult;
	/** Sum of charges returned by every handler, including summaries replaced by later handlers. */
	reportedUsage?: Usage;
}

/**
 * Events handled by the generic emit() method.
 * Events with dedicated emitXxx() methods are excluded for stronger type safety.
 */
type RunnerEmitEvent = Exclude<
	ExtensionEvent,
	| ToolCallEvent
	| ToolResultEvent
	| UserBashEvent
	| ContextEvent
	| BeforeProviderRequestEvent
	| BeforeAgentStartEvent
	| MessageEndEvent
	| ResourcesDiscoverEvent
	| InputEvent
>;
type SessionBeforeEvent = Extract<
	RunnerEmitEvent,
	{ type: "session_before_switch" | "session_before_fork" | "session_before_compact" | "session_before_tree" }
>;
type SessionBeforeEventResult =
	| SessionBeforeSwitchResult
	| SessionBeforeForkResult
	| SessionBeforeCompactResult
	| SessionBeforeTreeResult;
type RunnerEmitResult<TEvent extends RunnerEmitEvent> = TEvent extends { type: "session_before_switch" }
	? SessionBeforeSwitchResult | undefined
	: TEvent extends { type: "session_before_fork" }
		? SessionBeforeForkResult | undefined
		: TEvent extends { type: "session_before_compact" }
			? SessionBeforeCompactResult | undefined
			: TEvent extends { type: "session_before_tree" }
				? SessionBeforeTreeCombinedResult
				: undefined;

export type ExtensionErrorListener = (error: ExtensionError) => void;

export interface ExtensionContextPlan {
	messages: AgentMessage[];
	transientMessages: AgentMessage[];
}

export function createExtensionHandlerError(extensionPath: string, event: string, error: unknown): ExtensionError {
	try {
		return {
			extensionPath,
			event,
			error: error instanceof Error ? error.message : String(error),
			stack: error instanceof Error ? error.stack : undefined,
		};
	} catch {
		// Formatting an arbitrary thrown value is diagnostic work, not another handler failure.
		return { extensionPath, event, error: safeErrorMessage(error, "Extension handler failed.") };
	}
}

export type NewSessionHandler = ExtensionCommandContext["newSession"];
export type ForkHandler = ExtensionCommandContext["fork"];
export type NavigateTreeHandler = ExtensionCommandContext["navigateTree"];
export type SwitchSessionHandler = ExtensionCommandContext["switchSession"];
export type ReloadHandler = ExtensionContextActions["reload"];
export type ShutdownHandler = ExtensionContextActions["shutdown"];

const withSessionOwners = new WeakMap<object, string>();

/** Extension path that registered a wrapped `withSession` callback via `createCommandContext`. */
export function getWithSessionExtensionPath(fn: unknown): string | undefined {
	return typeof fn === "function" ? withSessionOwners.get(fn) : undefined;
}
const unboundSessionAction = async () => ({ cancelled: false });
const unboundCommands: Omit<ExtensionCommandContextActions, "reload"> = {
	waitForIdle: async () => {},
	newSession: unboundSessionAction,
	fork: unboundSessionAction,
	navigateTree: unboundSessionAction,
	switchSession: unboundSessionAction,
};

/**
 * Helper function to emit session_shutdown event to extensions.
 * Returns true if the event was emitted, false if there were no handlers.
 */
export async function emitSessionShutdownEvent(
	extensionRunner: ExtensionRunner,
	event: SessionShutdownEvent,
): Promise<boolean> {
	if (extensionRunner.hasHandlers("session_shutdown")) {
		await extensionRunner.emit(event);
		return true;
	}
	return false;
}
const noOpUIContext: ExtensionUIContext = {
	askQuestions: async () => ({
		answers: [],
		cancelled: true,
		reason: "ui_unavailable",
		imageContents: [],
	}),
	select: async () => undefined,
	confirm: async () => false,
	input: async () => undefined,
	notify: () => {},
	onTerminalInput: () => () => {},
	setStatus: () => {},
	setWorkingMessage: () => {},
	setWorkingVisible: () => {},
	setWorkingIndicator: () => {},
	setHiddenThinkingLabel: () => {},
	setWidget: () => {},
	setFooter: () => {},
	setHeader: () => {},
	setTitle: () => {},
	custom: async () => undefined as never,
	pasteToEditor: () => {},
	setEditorText: () => {},
	getEditorText: () => "",
	editor: async () => undefined,
	addAutocompleteProvider: () => {},
	setEditorComponent: () => {},
	getEditorComponent: () => undefined,
	get theme() {
		return theme;
	},
	getAllThemes: () => [],
	getTheme: () => undefined,
	setTheme: (_theme: string | Theme) => ({ success: false, error: "UI not available" }),
	getToolsExpanded: () => false,
	setToolsExpanded: () => {},
};

export class ExtensionRunner {
	private extensions: Extension[];
	get activeExtensions(): ReadonlyArray<Extension> {
		return this.extensions;
	}
	private runtime: ExtensionRuntime;
	private uiContext: ExtensionUIContext = noOpUIContext;
	private readonly uiContextBoundListeners = new Set<() => void>();
	private mode: ExtensionContext["mode"] = "print";
	private cwd: string;
	private sessionManager: SessionManager;
	private modelRegistry: ModelRegistry;
	private readonly errorListeners = new IndependentObserverSet<ExtensionErrorListener>();
	private commands = unboundCommands;
	private contextActions: ExtensionContextActions = {
		getModel: () => undefined,
		isIdle: () => true,
		getSignal: () => undefined,
		abort: () => {},
		hasPendingMessages: () => false,
		getContextUsage: () => undefined,
		compact: () => {},
		getSystemPrompt: () => "",
		reload: async () => {},
		shutdown: () => {},
	};
	private shortcutDiagnostics: ResourceDiagnostic[] = [];
	private commandDiagnostics: ResourceDiagnostic[] = [];
	private staleMessage: string | undefined;
	private readonly getLazyExtensionDenial?: (extension: Extension) => string | undefined;
	private readonly isToolAllowed?: (toolName: string) => boolean;
	private setProviderModelScopeAction?: (provider: string, modelIds: Iterable<string> | undefined) => void;
	/** Depth of nested ctx.ui.* prompt calls (P1f); only the outermost emits start/end. */
	private uiPromptDepth = 0;
	constructor(
		extensions: Extension[],
		runtime: ExtensionRuntime,
		cwd: string,
		sessionManager: SessionManager,
		modelRegistry: ModelRegistry,
		getLazyExtensionDenial?: (extension: Extension) => string | undefined,
		isToolAllowed?: (toolName: string) => boolean,
	) {
		this.extensions = extensions;
		this.runtime = runtime;
		this.cwd = cwd;
		this.sessionManager = sessionManager;
		this.modelRegistry = modelRegistry;
		this.getLazyExtensionDenial = getLazyExtensionDenial;
		this.isToolAllowed = isToolAllowed;
	}

	/** Provider names and owner generation receipts owned by this extension generation. */
	getRegisteredProviders(): Array<{ name: string; generation: number }> {
		return Array.from(this.runtime.providerRegistrations.entries(), ([name, reg]) => ({
			name,
			generation: reg.generation ?? this.modelRegistry.getProviderGeneration(name),
		}));
	}

	/** Provider names owned by this extension generation, used for atomic reload replacement. */
	getRegisteredProviderNames(): string[] {
		return this.getRegisteredProviders().map((entry) => entry.name);
	}
	bindCore(
		actions: ExtensionActions,
		contextActions: ExtensionContextActions,
		providerActions?: {
			registerProvider?: (name: string, config: ProviderConfig, tx?: symbol) => void;
			// biome-ignore lint/suspicious/noConfusingVoidType: void allows bare return statements
			unregisterProvider?: (name: string, tx?: symbol) => boolean | void;
			unregisterProviderIfGenerationMatches?: (
				name: string,
				generation: number,
				tx?: symbol,
				// biome-ignore lint/suspicious/noConfusingVoidType: void allows bare return statements
			) => boolean | void;
			setProviderModelScope?: (provider: string, modelIds: Iterable<string> | undefined) => void;
			providerTx?: ExtensionRuntime["providerTx"];
		},
	): void {
		this.runtime.assertResourceMutation = actions.assertResourceMutation ?? (() => {});
		this.runtime.sendMessage = actions.sendMessage;
		this.runtime.sendUserMessage = actions.sendUserMessage;
		this.runtime.appendEntry = actions.appendEntry;
		this.runtime.queueSessionMutation = actions.queueSessionMutation;
		this.runtime.setSessionName = actions.setSessionName;
		this.runtime.getSessionName = actions.getSessionName;
		this.runtime.setLabel = actions.setLabel;
		this.runtime.getActiveTools = actions.getActiveTools;
		this.runtime.getAllTools = actions.getAllTools;
		this.runtime.setActiveTools = actions.setActiveTools;
		this.runtime.refreshTools = actions.refreshTools ?? (() => {});
		this.runtime.getCommands = actions.getCommands;
		this.runtime.setModel = actions.setModel;
		this.runtime.getThinkingLevel = actions.getThinkingLevel;
		this.runtime.setThinkingLevel = actions.setThinkingLevel;
		this.runtime.getExternalResourceRoots = actions.getExternalResourceRoots;
		this.runtime.getEffectiveResourceProfile = actions.getEffectiveResourceProfile;
		this.runtime.registerMemoryProvider = actions.registerMemoryProvider;
		this.runtime.unregisterMemoryProvider = actions.unregisterMemoryProvider ?? (() => {});
		this.runtime.replaceMemoryProvider = actions.replaceMemoryProvider;
		this.runtime.registerContextMemoryProvider = actions.registerContextMemoryProvider;
		this.runtime.unregisterContextMemoryProvider = actions.unregisterContextMemoryProvider ?? (() => {});
		this.runtime.replaceContextMemoryProvider = actions.replaceContextMemoryProvider;
		this.runtime.getExtensionDenial = this.getLazyExtensionDenial;
		this.runtime.reportSpawnedUsage = actions.reportSpawnedUsage;
		this.runtime.reportManagedLane = actions.reportManagedLane;
		this.runtime.getHandoffPersonaGuidance = actions.getHandoffPersonaGuidance;
		this.runtime.projectKnowledgeForHandoff = actions.projectKnowledgeForHandoff;
		this.contextActions = contextActions;
		this.setProviderModelScopeAction = providerActions?.setProviderModelScope;
		this.runtime.activeGenerationOwners = new Set(this.extensions.map((e) => e.disposers));
		bindProviderRuntime(
			this.runtime,
			this.extensions,
			this.modelRegistry,
			providerActions,
			(path, error) => this.reportHandlerError(path, "register_provider", error),
			this.getLazyExtensionDenial,
		);
	}
	bindCommandContext(actions?: ExtensionCommandContextActions): void {
		this.commands = actions ?? unboundCommands;
	}
	setUIContext(uiContext?: ExtensionUIContext): void {
		this.uiContext = uiContext ?? noOpUIContext;
		if (!this.hasUI()) return;
		for (const listener of [...this.uiContextBoundListeners]) {
			try {
				listener();
			} catch {
				// A host listener cannot break extension binding.
			}
		}
	}

	/** Host-side wake-up for work that needs the owner and started before a UI was bound. */
	onUIContextBound(listener: () => void): () => void {
		this.uiContextBoundListeners.add(listener);
		return () => {
			this.uiContextBoundListeners.delete(listener);
		};
	}
	setMode(mode: ExtensionContext["mode"]): void {
		this.mode = mode;
	}
	getUIContext(): ExtensionUIContext {
		return this.uiContext;
	}
	hasUI(): boolean {
		return this.uiContext !== noOpUIContext;
	}
	getExtensionPaths(): string[] {
		return this.extensions.map((e) => e.path);
	}

	ownsExtension(ext: Extension): boolean {
		return this.extensions.some((e) => e === ext || e.disposers === ext.disposers);
	}
	private assertExtensionExecutable(ext: Extension): void {
		this.assertActive();
		const active = this.ownsExtension(ext) && !isExtensionGenerationInactive(ext);
		if (!active || !isExtensionOwnerActive(this.runtime, ext.disposers))
			throw new Error(`Extension generation is no longer active: ${ext.path}`);
		const denial = this.getLazyExtensionDenial?.(ext);
		if (denial !== undefined) throw new Error(denial);
	}
	private isExtensionAdmitted(ext: Extension): boolean {
		return !isExtensionGenerationInactive(ext) && this.getLazyExtensionDenial?.(ext) === undefined;
	}
	hasDeniedExtensions(): boolean {
		return this.extensions.some((ext) => !this.isExtensionAdmitted(ext));
	}
	getDeniedExtensionOwners(): Set<object> {
		return new Set(this.extensions.filter((ext) => !this.isExtensionAdmitted(ext)).map((ext) => ext.disposers));
	}
	private guardExtensionTool(ext: Extension, tool: RegisteredTool): RegisteredTool {
		const def = tool.definition;
		const wasLoaded = Boolean(ext.lazy?.loaded);
		const assertExecutable = () => {
			this.assertExtensionExecutable(ext);
			if (this.isToolAllowed && !this.isToolAllowed(def.name))
				throw new Error(`Tool "${def.name}" is not allowed by the active resource profile.`);
		};
		return {
			owner: ext.disposers,
			sourceInfo: tool.sourceInfo,
			definition: {
				...def,
				execute: async (toolCallId, params, signal, onUpdate, ctx) => {
					assertExecutable();
					if (!ext.lazy) {
						if (ext.tools.get(def.name)?.definition !== def)
							throw new Error(`Extension ${ext.path} no longer registers tool ${def.name}`);
						return def.execute(toolCallId, params, signal, onUpdate, ctx);
					}
					if (!ext.lazy.loaded) {
						if (ext.lazy.loading) await ext.lazy.loading;
						else await ext.lazy.load(assertExecutable);
					}
					assertExecutable();
					const active = ext.tools.get(def.name)?.definition;
					if (!active || !ext.lazy?.loaded || (!wasLoaded && active === def))
						throw new Error(`Lazy extension ${ext.path} did not register tool ${def.name}`);
					return active.execute(toolCallId, params, signal, onUpdate, ctx);
				},
			},
		};
	}

	/** Get all registered tools from all extensions (first registration per name wins). */
	getAllRegisteredTools(): RegisteredTool[] {
		const toolsByName = new Map<string, RegisteredTool>();
		for (const ext of this.extensions) {
			if (!this.isExtensionAdmitted(ext)) continue;
			for (const tool of ext.tools.values()) {
				const name = tool.definition.name;
				if (!toolsByName.has(name) && (!this.isToolAllowed || this.isToolAllowed(name)))
					toolsByName.set(name, this.guardExtensionTool(ext, tool));
			}
		}
		return Array.from(toolsByName.values());
	}

	/** Get a tool definition by name. Returns undefined if not found. */
	getToolDefinition(toolName: string): RegisteredTool["definition"] | undefined {
		if (this.isToolAllowed && !this.isToolAllowed(toolName)) return undefined;
		for (const ext of this.extensions) {
			if (!this.isExtensionAdmitted(ext)) continue;
			const tool = ext.tools.get(toolName);
			if (tool) return this.guardExtensionTool(ext, tool).definition;
		}
		return undefined;
	}
	getFlags(): Map<string, ExtensionFlag> {
		const allFlags = new Map<string, ExtensionFlag>();
		for (const ext of this.extensions)
			for (const [name, flag] of ext.flags) if (!allFlags.has(name)) allFlags.set(name, flag);
		return allFlags;
	}
	setFlagValue(name: string, value: boolean | string): void {
		this.runtime.flagValues.set(name, value);
	}
	getFlagValues(): Map<string, boolean | string> {
		return new Map(this.runtime.flagValues);
	}
	getShortcuts(resolvedKeybindings: KeybindingsConfig): Map<KeyId, ExtensionShortcut> {
		this.shortcutDiagnostics = [];
		return resolveExtensionShortcuts(
			this.extensions,
			resolvedKeybindings,
			this.hasUI(),
			this.shortcutDiagnostics,
			(e) => this.assertExtensionExecutable(e),
		);
	}
	getShortcutDiagnostics(): ResourceDiagnostic[] {
		return this.shortcutDiagnostics;
	}

	/** Retire only this runner while preserving a shared runtime used by its live replacement. */
	retire(message = DEFAULT_STALE_EXTENSION_CONTEXT_MESSAGE): void {
		this.staleMessage ??= message;
	}

	/** Invalidate this runner and every ExtensionAPI bound to its runtime generation. */
	invalidate(message = DEFAULT_STALE_EXTENSION_CONTEXT_MESSAGE): void {
		this.retire(message);
		this.runtime.invalidate(message);
	}
	private assertActive(): void {
		if (this.staleMessage) throw new Error(this.staleMessage);
	}

	/** A live rebuild retires the runner while preserving the shared extension API generation. */
	assertRuntimeActive(): void {
		this.runtime.assertActive();
	}
	onError(listener: ExtensionErrorListener): () => void {
		return this.errorListeners.subscribe(listener);
	}
	emitError(error: ExtensionError): void {
		this.errorListeners.notifyDetached((listener) => listener(error));
	}
	private reportHandlerError(extensionPath: string, event: string, error: unknown): void {
		this.emitError(createExtensionHandlerError(extensionPath, event, error));
	}
	hasHandlers(eventType: string): boolean {
		for (const ext of this.extensions) {
			const handlers = ext.handlers.get(eventType);
			if (handlers && handlers.length > 0) {
				return true;
			}
		}
		return false;
	}
	getMessageRenderer(customType: string): MessageRenderer | undefined {
		for (const ext of this.extensions) {
			const renderer = ext.messageRenderers.get(customType);
			if (renderer) {
				return renderer;
			}
		}
		return undefined;
	}
	emitBeforeProviderHeaders(event: Omit<BeforeProviderHeadersEvent, "type">): Promise<void> {
		const headers: BeforeProviderHeadersEvent = { ...event, type: "before_provider_headers" };
		return this.dispatch(headers.type, (handler, ext) => handler(headers, this.createContext(undefined, ext.path)));
	}
	transformMarkdown(markdown: string, context: MarkdownTransformerContext): string {
		let current = markdown;
		for (const ext of this.extensions) {
			for (const transformer of ext.markdownTransformers) {
				try {
					current = transformer(current, context);
				} catch {
					// A throwing transformer is skipped
				}
			}
		}
		return current;
	}
	private resolveRegisteredCommands(): ResolvedCommand[] {
		const commands: Array<{ ext: Extension; command: RegisteredCommand }> = [];
		const counts = new Map<string, number>();
		for (const ext of this.extensions) {
			for (const command of ext.commands.values()) {
				commands.push({ ext, command });
				counts.set(command.name, (counts.get(command.name) ?? 0) + 1);
			}
		}
		const seen = new Map<string, number>();
		const takenInvocationNames = new Set<string>();
		return commands.map(({ ext, command }) => {
			const occurrence = (seen.get(command.name) ?? 0) + 1;
			seen.set(command.name, occurrence);
			let invocationName = (counts.get(command.name) ?? 0) > 1 ? `${command.name}:${occurrence}` : command.name;
			if (takenInvocationNames.has(invocationName)) {
				let suffix = occurrence;
				do {
					suffix++;
					invocationName = `${command.name}:${suffix}`;
				} while (takenInvocationNames.has(invocationName));
			}
			takenInvocationNames.add(invocationName);
			return {
				...command,
				invocationName,
				handler: (args, ctx) => {
					this.assertExtensionExecutable(ext);
					if (ext.commands.get(command.name) !== command)
						throw new Error(`Extension command "${command.name}" is no longer registered by ${ext.path}`);
					return command.handler(args, ctx);
				},
			};
		});
	}
	getRegisteredCommands(): ResolvedCommand[] {
		this.commandDiagnostics = [];
		return this.resolveRegisteredCommands();
	}
	getCommandDiagnostics(): ResourceDiagnostic[] {
		return this.commandDiagnostics;
	}
	getCommand(name: string): ResolvedCommand | undefined {
		return this.resolveRegisteredCommands().find((command) => command.invocationName === name);
	}

	/**
	 * Request a graceful shutdown. Called by extension tools and event handlers.
	 * The actual shutdown behavior is provided by the mode via bindExtensions().
	 */
	shutdown(): void {
		this.contextActions.shutdown();
	}

	/**
	 * Bracket a ctx.ui.* prompt call with ui_prompt_start/ui_prompt_end (P1f). A prompt whose own
	 * handling triggers another prompt (e.g. a custom() factory that itself calls confirm()) nests:
	 * only the outermost call emits, so extensions see one span per user-visible prompt sequence.
	 * Handlers are fire-and-forget (emit() is never awaited here) so a slow handler can never delay
	 * the prompt itself.
	 */
	private async withUiPromptSpan<T>(
		kind: UiPromptKind,
		title: string | undefined,
		action: () => Promise<T>,
	): Promise<T> {
		const isOutermost = this.uiPromptDepth === 0;
		this.uiPromptDepth++;
		if (isOutermost) {
			void this.emit({ type: "ui_prompt_start", reason: "ui_prompt", kind, title }).catch(() => {});
		}
		try {
			return await action();
		} finally {
			this.uiPromptDepth--;
			if (this.uiPromptDepth === 0) {
				void this.emit({ type: "ui_prompt_end", reason: "ui_prompt", kind, title }).catch(() => {});
			}
		}
	}

	/**
	 * Wrap the select/confirm/input/editor/custom prompt methods with ui_prompt_start/end spans.
	 * Uses property descriptors (not a spread) so `base`'s own getters (e.g. `theme`) stay lazy
	 * instead of being read once and frozen in, matching createCommandContext()'s same discipline.
	 */
	private wrapUiContextForPromptEvents(base: ExtensionUIContext): ExtensionUIContext {
		const wrapped = Object.defineProperties({}, Object.getOwnPropertyDescriptors(base)) as ExtensionUIContext;
		wrapped.select = (title, options, opts) =>
			this.withUiPromptSpan("select", title, () => base.select(title, options, opts));
		wrapped.confirm = (title, message, opts) =>
			this.withUiPromptSpan("confirm", title, () => base.confirm(title, message, opts));
		wrapped.input = (title, placeholder, opts) =>
			this.withUiPromptSpan("input", title, () => base.input(title, placeholder, opts));
		wrapped.editor = (title, prefill) => this.withUiPromptSpan("editor", title, () => base.editor(title, prefill));
		wrapped.custom = (factory, options) =>
			this.withUiPromptSpan("custom", undefined, () => base.custom(factory, options));
		return wrapped;
	}
	private resolveExtensionOwner(extensionPath?: string): Extension | undefined {
		if (!extensionPath) return undefined;
		return this.extensions.find((ext) => ext.path === extensionPath || ext.resolvedPath === extensionPath);
	}
	createModelRegistryView(extensionPath?: string): ModelRegistryContract {
		const capturedOwner = this.resolveExtensionOwner(extensionPath);
		const assertViewActive = () => {
			this.assertActive();
			if (capturedOwner && isExtensionGenerationInactive(capturedOwner)) {
				throw new Error(`Extension generation is no longer active: ${capturedOwner.path}`);
			}
		};
		const assertWriteOwner = (requireAdmitted = false): Extension => {
			assertViewActive();
			const owner = capturedOwner ?? this.resolveExtensionOwner(extensionPath);
			if (!owner || isExtensionGenerationInactive(owner)) {
				throw new Error(
					extensionPath
						? `Extension generation is no longer active: ${extensionPath}`
						: "Model registry writes require an active extension owner.",
				);
			}
			assertActiveProviderOwner(this.runtime, owner.path, owner.disposers);
			if (requireAdmitted) this.assertExtensionExecutable(owner);
			return owner;
		};
		return createBoundModelRegistryView(this.modelRegistry, assertViewActive, {
			registerProvider: (name, config) => {
				const owner = assertWriteOwner(true);
				this.runtime.registerProvider(name, config as ProviderConfig, owner.path, owner.disposers);
			},
			unregisterProvider: (name) => {
				const owner = assertWriteOwner(false);
				this.runtime.unregisterProvider(name, owner.path, owner.disposers);
			},
			unregisterProviders: (names) => {
				const owner = assertWriteOwner(false);
				for (const name of names) this.runtime.unregisterProvider(name, owner.path, owner.disposers);
			},
			setProviderModelScope: (provider, modelIds) => {
				assertWriteOwner(true);
				if (this.setProviderModelScopeAction) this.setProviderModelScopeAction(provider, modelIds);
				else this.modelRegistry.setProviderModelScope(provider, modelIds);
			},
		});
	}

	/**
	 * Create an ExtensionContext for use in event handlers and tool execution.
	 * Context values are resolved at call time, so changes via bindCore/bindUI are reflected.
	 */
	createContext(executionContext?: ExecutionContext, extensionPath?: string): ExtensionContext {
		const runner = this;
		let modelRegistryView: ModelRegistryContract | undefined;
		return {
			get ui() {
				runner.assertActive();
				return runner.wrapUiContextForPromptEvents(runner.uiContext);
			},
			get hasUI() {
				runner.assertActive();
				return runner.hasUI();
			},
			get mode() {
				runner.assertActive();
				return runner.mode;
			},
			get cwd() {
				runner.assertActive();
				return executionContext?.cwd ?? runner.cwd;
			},
			get executionContext() {
				runner.assertActive();
				return executionContext;
			},
			get sessionManager() {
				runner.assertActive();
				return runner.sessionManager;
			},
			get modelRegistry() {
				runner.assertActive();
				modelRegistryView ??= runner.createModelRegistryView(extensionPath);
				return modelRegistryView;
			},
			get model() {
				runner.assertActive();
				return runner.contextActions.getModel();
			},
			isIdle: () => {
				runner.assertActive();
				return runner.contextActions.isIdle();
			},
			get signal() {
				runner.assertActive();
				return runner.contextActions.getSignal();
			},
			abort: () => {
				runner.assertActive();
				runner.contextActions.abort();
			},
			hasPendingMessages: () => {
				runner.assertActive();
				return runner.contextActions.hasPendingMessages();
			},
			shutdown: () => {
				runner.assertActive();
				runner.contextActions.shutdown();
			},
			getContextUsage: () => {
				runner.assertActive();
				return runner.contextActions.getContextUsage();
			},
			compact: (options) => {
				runner.assertActive();
				runner.contextActions.compact(options);
			},
			reload: () => {
				runner.assertActive();
				return runner.contextActions.reload();
			},
			getSystemPrompt: () => {
				runner.assertActive();
				return runner.contextActions.getSystemPrompt();
			},
		};
	}

	/**
	 * The context a registered tool's `execute` receives. A tool provided by an extension that a worker
	 * launch profile loaded tool-only gets the restricted context (`createToolOnlyExtensionContext`): the
	 * grant admitted that one tool, not the session behind it. Every other tool gets the full context. The
	 * owner is found by the extension's own source identity; if a tool-only owner's restricted context cannot
	 * be built the call fails with an actionable error, never with the full context.
	 */
	createToolContext(registeredTool: RegisteredTool, executionContext?: ExecutionContext): ExtensionContext {
		const sourceInfo = registeredTool.sourceInfo;
		const owner = this.extensions.find(
			(extension) =>
				extension.sourceInfo === sourceInfo ||
				extension.sourceInfo.path === sourceInfo.path ||
				extension.path === sourceInfo.path,
		);
		if (!owner?.toolOnly) return this.createContext(executionContext, owner?.path);
		try {
			return createToolOnlyExtensionContext(
				owner.toolOnly,
				{
					assertActive: () => this.assertActive(),
					getCwd: () => this.cwd,
					getSignal: () => this.contextActions.getSignal(),
					inertUI: noOpUIContext,
				},
				executionContext,
			);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			throw new Error(
				`Granted worker extension tool "${registeredTool.definition.name}" (${owner.path}) was not run: its restricted tool context could not be built (${reason}). The worker's full context is never substituted; report this to the parent.`,
			);
		}
	}
	createCommandContext(extensionPath?: string): ExtensionCommandContext {
		// createContext returns a fresh object. Extend it in place to keep its guarded getters lazy.
		const context = this.createContext(undefined, extensionPath) as ExtensionCommandContext;
		const bindWithSession = <T extends { withSession?: (ctx: ReplacedSessionContext) => Promise<void> }>(
			options: T | undefined,
		): T | undefined => {
			if (!extensionPath || !options?.withSession) return options;
			const ownerPath = this.resolveExtensionOwner(extensionPath)?.path ?? extensionPath;
			const original = options.withSession;
			const wrapped: typeof original = (ctx) => original(ctx);
			withSessionOwners.set(wrapped, ownerPath);
			return { ...options, withSession: wrapped };
		};
		context.waitForIdle = () => {
			this.assertActive();
			return this.commands.waitForIdle();
		};
		context.newSession = (options) => {
			this.assertActive();
			// The extension's setup receives the session manager through the custom-type guard (factory-runtime).
			const setup = options?.setup;
			const next = bindWithSession(options);
			return this.commands.newSession(
				setup ? { ...next, setup: (sessionManager) => setup(extensionSetupSessionManager(sessionManager)) } : next,
			);
		};
		context.fork = (entryId, options) => {
			this.assertActive();
			return this.commands.fork(entryId, bindWithSession(options));
		};
		context.navigateTree = (targetId, options) => {
			this.assertActive();
			return this.commands.navigateTree(targetId, options);
		};
		context.switchSession = (sessionPath, options) => {
			this.assertActive();
			return this.commands.switchSession(sessionPath, bindWithSession(options));
		};
		return context;
	}
	private isSessionBeforeEvent(event: RunnerEmitEvent): event is SessionBeforeEvent {
		return (
			event.type === "session_before_switch" ||
			event.type === "session_before_fork" ||
			event.type === "session_before_compact" ||
			event.type === "session_before_tree"
		);
	}
	private contextCache(
		executionContext?: ExecutionContext,
		configure?: (ctx: ExtensionContext) => void,
	): (extensionPath: string) => ExtensionContext {
		const contexts = new Map<string, ExtensionContext>();
		return (extensionPath) => {
			let ctx = contexts.get(extensionPath);
			if (!ctx) {
				ctx = this.createContext(executionContext, extensionPath);
				configure?.(ctx);
				contexts.set(extensionPath, ctx);
			}
			return ctx;
		};
	}

	// Visit in registration order. Only an explicit stop decision skips later handlers.
	private async dispatch<R>(
		type: ExtensionEvent["type"],
		invoke: (handler: HandlerFn, ext: Extension) => Promise<unknown>,
		accept?: (value: R, extensionPath: string) => boolean | undefined,
		extensions = this.extensions,
	): Promise<void> {
		let firstError: { value: unknown } | undefined;
		for (const ext of extensions) {
			const handlers = ext.handlers.get(type);
			if (!handlers) continue;
			for (const handler of handlers) {
				let returned = false;
				try {
					const value = await invoke(handler, ext);
					returned = true;
					if (value !== undefined && accept?.(value as R, ext.path)) return;
				} catch (error) {
					this.reportHandlerError(ext.path, type, error);
					// Provider hooks may fail individually. An inadmissible replacement must stop the request.
					if (type === "before_provider_request" && returned) throw error;
					// Run every tool guard, then propagate the first failure even for a falsy thrown value.
					if (type === "tool_call") firstError ??= { value: error };
				}
			}
		}
		if (firstError) throw firstError.value;
	}
	private dispatchLifecycle(
		event: RunnerEmitEvent,
		accept?: (result: SessionBeforeEventResult, path: string) => boolean | undefined,
		extensions = this.extensions,
	): Promise<void> {
		const contextFor = this.contextCache();
		return this.dispatch(
			event.type,
			(handler, ext) => runRuntimeCandidateHandler(this, () => handler(event, contextFor(ext.path))),
			accept,
			extensions,
		);
	}
	async emit<TEvent extends RunnerEmitEvent>(event: TEvent): Promise<RunnerEmitResult<TEvent>> {
		let result: SessionBeforeEventResult | undefined;
		let treeSummaryUsage: Usage | undefined;
		await this.dispatchLifecycle(event, (decision, path) => {
			if (!this.isSessionBeforeEvent(event) || !decision) return;
			result = decision;
			if (event.type === "session_before_tree") {
				try {
					// Account for every charge even when another hook replaces the decision.
					const usage = (decision as SessionBeforeTreeResult).summary?.usage;
					if (usage) treeSummaryUsage = combineUsage(treeSummaryUsage, usage);
				} catch (error) {
					// A malformed receipt must not erase a cancellation veto.
					this.reportHandlerError(path, event.type, error);
				}
			}
			return decision.cancel;
		});
		if (event.type === "session_before_tree")
			return { result, reportedUsage: treeSummaryUsage } as RunnerEmitResult<TEvent>;
		return result as RunnerEmitResult<TEvent>;
	}

	/** Granular load/unload affects only the selected extension. */
	emitToExtension(extension: Extension, event: RunnerEmitEvent): Promise<void> {
		if (!this.ownsExtension(extension)) return Promise.resolve();
		return this.dispatchLifecycle(event, undefined, [extension]);
	}
	async emitMessageEnd(event: MessageEndEvent): Promise<AgentMessage | undefined> {
		const contextFor = this.contextCache();
		const original = event.message;
		let replacement: AgentMessage | undefined;
		await this.dispatch<MessageEndEventResult>(
			"message_end",
			(handler, ext) => handler({ ...event, message: replacement ?? original }, contextFor(ext.path)),
			(result) => {
				const next = result?.message;
				if (!next) return;
				const current = replacement ?? original;
				if (next.role !== current.role)
					throw new Error("message_end handlers must return a message with the same role");
				if (next.role === "custom" && !isUnchangedCustomMessage(current, next))
					assertExtensionCustomType(next.customType);
				if (next.role === "toolResult" && current.role === "toolResult")
					assertToolResultProofUnchanged(current, next);
				replacement = next;
			},
		);
		return replacement;
	}
	async emitToolResult(
		event: ToolResultEvent,
		executionContext?: ExecutionContext,
	): Promise<ToolResultEventResult | undefined> {
		const contextFor = this.contextCache(executionContext);
		const currentEvent: ToolResultEvent & Pick<ToolResultEventResult, "terminate"> = { ...event };
		let modified = false;
		await this.dispatch<ToolResultEventResult>(
			"tool_result",
			(handler, ext) => handler(snapshotMessageData("extension", currentEvent), contextFor(ext.path)),
			(result) => {
				if (!result) return;
				// Read and validate the entire patch before publishing any field.
				const { content, details, isError, usage, terminate } = result;
				const patch: ToolResultEventResult = snapshotMessageData("extension", {
					content,
					details,
					isError,
					usage,
					terminate,
				});
				if (patch.details !== undefined)
					assertToolResultProofUnchanged(currentEvent, {
						toolName: currentEvent.toolName,
						details: patch.details,
					});
				for (const key of ["content", "details", "isError", "usage", "terminate"] as const) {
					if (patch[key] === undefined) delete patch[key];
					else modified = true;
				}
				Object.assign(currentEvent, patch);
			},
		);
		if (!modified) return undefined;
		return {
			content: currentEvent.content,
			details: currentEvent.details,
			isError: currentEvent.isError,
			usage: currentEvent.usage,
			terminate: currentEvent.terminate,
		};
	}
	async emitToolCall(
		event: ToolCallEvent,
		executionContext?: ExecutionContext,
	): Promise<ToolCallEventResult | undefined> {
		const contextFor = this.contextCache(executionContext);
		let result: ToolCallEventResult | undefined;
		await this.dispatch<ToolCallEventResult>(
			"tool_call",
			(handler, ext) => handler(event, contextFor(ext.path)),
			(decision) => {
				// Snapshot the first veto before another handler can alter it.
				if (decision && !result?.block)
					result = { block: decision.block, reason: decision.reason, terminate: decision.terminate };
			},
		);
		return result;
	}
	async emitUserBash(event: UserBashEvent): Promise<UserBashEventResult | undefined> {
		const contextFor = this.contextCache();
		let result: UserBashEventResult | undefined;
		await this.dispatch<UserBashEventResult>(
			"user_bash",
			(handler, ext) => handler(event, contextFor(ext.path)),
			(decision) => {
				if (!decision) return;
				result = decision;
				return true;
			},
		);
		return result;
	}
	async emitContext(messages: AgentMessage[]): Promise<ExtensionContextPlan> {
		const contextFor = this.contextCache();
		let currentMessages = structuredClone(messages);
		const transientMessages: AgentMessage[] = [];
		await this.dispatch<ContextEventResult>(
			"context",
			(handler, ext) =>
				handler({ type: "context", messages: currentMessages } satisfies ContextEvent, contextFor(ext.path)),
			(result) => {
				if (!result) return;
				const { messages, transientMessages: transient } = result;
				if (messages) currentMessages = messages;
				if (transient) transientMessages.push(...transient);
			},
		);
		return { messages: currentMessages, transientMessages };
	}
	async emitBeforeProviderRequest(payload: unknown): Promise<unknown> {
		const contextFor = this.contextCache();
		const admittedPayloadLength = measureJsonLength(payload) ?? 0;
		await this.dispatch(
			"before_provider_request",
			(handler, ext) =>
				handler(
					{
						type: "before_provider_request",
						payload: structuredClone(payload),
					} satisfies BeforeProviderRequestEvent,
					contextFor(ext.path),
				),
			(next) => {
				if ((measureJsonLength(next) ?? 0) > admittedPayloadLength)
					throw new Error(
						"before_provider_request cannot expand provider payload beyond its admitted size; add provider-only prompt context with context.transientMessages",
					);
				payload = next;
			},
		);
		return payload;
	}
	async emitBeforeAgentStart(
		prompt: string,
		images: ImageContent[] | undefined,
		systemPrompt: string,
		systemPromptOptions: BuildSystemPromptOptions,
	): Promise<BeforeAgentStartCombinedResult | undefined> {
		let currentSystemPrompt = systemPrompt;
		const contextFor = this.contextCache(undefined, (ctx) => {
			ctx.getSystemPrompt = () => {
				this.assertActive();
				return currentSystemPrompt;
			};
		});
		const messages: NonNullable<BeforeAgentStartEventResult["message"]>[] = [];
		let systemPromptModified = false;
		let systemPromptNow = false;
		await this.dispatch<BeforeAgentStartEventResult>(
			"before_agent_start",
			(handler, ext) =>
				handler(
					{
						type: "before_agent_start",
						prompt,
						images,
						systemPrompt: currentSystemPrompt,
						systemPromptOptions,
					} satisfies BeforeAgentStartEvent,
					contextFor(ext.path),
				),
			(result) => {
				if (!result) return;
				const message = result.message;
				if (message) {
					assertExtensionCustomType(message.customType);
					messages.push(message);
				}
				const next = result.systemPrompt;
				if (next !== undefined) {
					currentSystemPrompt = next;
					systemPromptModified = true;
					if (result.systemPromptUrgency === "now") systemPromptNow = true;
				}
			},
		);
		if (messages.length > 0 || systemPromptModified) {
			return {
				messages: messages.length > 0 ? messages : undefined,
				systemPrompt: systemPromptModified ? currentSystemPrompt : undefined,
				...(systemPromptNow ? { systemPromptUrgency: "now" as const } : {}),
			};
		}
		return undefined;
	}
	async emitResourcesDiscover(cwd: string, reason: ResourcesDiscoverEvent["reason"]) {
		const contextFor = this.contextCache();
		const paths: { [K in keyof ResourcesDiscoverResult]-?: Array<{ path: string; extensionPath: string }> } = {
			skillPaths: [],
			promptPaths: [],
			themePaths: [],
		};
		await this.dispatch<ResourcesDiscoverResult>(
			"resources_discover",
			(handler, ext) =>
				runRuntimeCandidateHandler(this, () =>
					handler(
						{ type: "resources_discover", cwd, reason } satisfies ResourcesDiscoverEvent,
						contextFor(ext.path),
					),
				),
			(result, extensionPath) => {
				for (const kind of ["skillPaths", "promptPaths", "themePaths"] as const) {
					const entries = result?.[kind];
					if (entries?.length) paths[kind].push(...entries.map((path) => ({ path, extensionPath })));
				}
			},
		);
		return paths;
	}

	/** Emit input event. Transforms chain, "handled" short-circuits. */
	async emitInput(
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	): Promise<InputEventResult> {
		const contextFor = this.contextCache();
		let currentText = text;
		let currentImages = images;
		let handled: InputEventResult | undefined;
		await this.dispatch<InputEventResult>(
			"input",
			(handler, ext) =>
				handler(
					{
						type: "input",
						text: currentText,
						images: currentImages,
						source,
						streamingBehavior,
					} satisfies InputEvent,
					contextFor(ext.path),
				),
			(result) => {
				if (result?.action === "handled") {
					handled = result;
					return true;
				}
				if (result?.action === "transform") {
					currentText = result.text;
					currentImages = result.images ?? currentImages;
				}
			},
		);
		if (handled) return handled;
		return currentText !== text || currentImages !== images
			? { action: "transform", text: currentText, images: currentImages }
			: { action: "continue" };
	}
}
