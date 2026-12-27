/**
 * Layer 4 session-runtime ports inverting L4 dependencies on L6 `core/sdk.ts` and `core/runtime-builder.ts`.
 * Zero imports from L5 or L6. Concrete implementations are registered by L6 `core/sdk.ts` bootstrap.
 */

import type { SessionManager } from "../kernel/node.ts";
import type { SourceInfo } from "../kernel/source-info.ts";
import type { AgentTool } from "../kernel/types.ts";
import type { AgentSession } from "./agent-session.ts";
import type { TaskAutomationContextPlan } from "./automation/task-automation-runtime-adapter.ts";
import type { SessionCommandEnvironment } from "./autonomy/session-command-environment.ts";
import type { SessionConfinement } from "./autonomy/session-confinement.ts";
import type { SharedLaneToolOptions } from "./execution/lane-tool-surface.ts";
import type { PeerReviewController } from "./expert-routing/peer-review.ts";
import type {
	ExtensionErrorListener,
	ExtensionRunner,
	LoadExtensionsResult,
	ToolDefinition,
	ToolInfo,
} from "./extensions/index.ts";
import type { GoalCompletionSources } from "./goals/goal-completion-admission.ts";
import type { GoalEvidenceRef } from "./goals/goal-state.ts";
import type { createSessionGoalEvidenceReader } from "./goals/session-goal-evidence.ts";
import type { ToolDecision } from "./operator-projection/tool-manifest.ts";
import type { CredentialExposureBoundary } from "./secrets/credential-exposure-guard.ts";
import type { CredentialManager } from "./secrets/credential-manager.ts";
import type {
	RuntimeMutationHandoff,
	RuntimeMutationLease,
	RuntimeWorkLease,
} from "./util/runtime-generation-admission.ts";
import type { TimerPort } from "./util/timer-port.ts";
import type { WaitStatusEvent } from "./util/wait.ts";

/** Options accepted by `RuntimeBuilder.reload`. */
export interface RuntimeReloadOptions {
	ownerCommandLease?: RuntimeWorkLease;
	ownerHandoff?: RuntimeMutationHandoff;
	/** Session resynchronization belongs inside the same generation transaction as the rebuild. */
	beforeReload?: () => void;
}

/** Structural mirror of L6 `CreateAgentSessionResult` so L4 `agent-session-runtime.ts` never imports `sdk.ts`. */
export interface CreateAgentSessionResultPort {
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
	diagnostics?: readonly { type: "info" | "warning" | "error"; message: string }[];
}

/** Narrow L4 surface over L6 `RuntimeBuilder` used by session facade controllers. */
export interface RuntimeBuilderPort {
	readonly credentialExposureBoundary: CredentialExposureBoundary;
	readonly commandEnvironment: SessionCommandEnvironment;
	readonly sessionConfinement: SessionConfinement;
	readonly taskCwd: string;
	readonly credentialManager: CredentialManager;
	readonly observeGoalEvidence: ReturnType<typeof createSessionGoalEvidenceReader>["observe"];
	getSharedLaneToolOptions(): SharedLaneToolOptions;
	withTaskDirectoryContext<T>(
		operation: () => T | Promise<T>,
		signal?: AbortSignal,
		onAdmissionError?: (error: unknown) => T | Promise<T>,
	): Promise<T>;
	noteCapabilityOmissions(withheld: readonly ToolDecision[]): void;
	noteRoutedCapabilityOmissions(withheld: readonly ToolDecision[]): void;
	getToolOmissions(): readonly ToolDecision[];
	closeMutationAdmission(): void;
	checkDirectScriptExecution(
		toolName: string,
		args: unknown,
		cwd?: string,
	): { block: true; reason: string } | undefined;
	hasTool(name: string): boolean;
	getRegisteredTool(name: string): AgentTool | undefined;
	getToolPromptSnippet(name: string): string | undefined;
	getToolPromptGuidelines(name: string): string[] | undefined;
	getAllTools(): ToolInfo[];
	getToolDefinition(name: string): ToolDefinition | undefined;
	goalCompletionSources(): GoalCompletionSources;
	holdsGoalTools(): boolean;
	getPeerReviewController(): PeerReviewController | undefined;
	peerFollowUp(openingEntryId: string): { reviewIds: string[]; available: boolean } | undefined;
	getToolSourceInfo(name: string): SourceInfo | undefined;
	dispose(holdWarning?: (message: string) => void): Promise<void>;
	assertCanAwaitDisposal(): void;
	settleMutations(report?: (event: WaitStatusEvent) => void, clock?: TimerPort): Promise<void>;
	refreshToolRegistry(options?: {
		activeToolNames?: string[];
		includeAllExtensionTools?: boolean;
		assertCurrent?: () => void;
		assertCommitted?: () => void;
	}): void;
	buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
		onError?: ExtensionErrorListener;
		mutationLease?: RuntimeMutationLease;
	}): (() => void) | undefined;
	reloadExtension(extensionPath: string, options?: RuntimeReloadOptions): Promise<void>;
	reload(options?: RuntimeReloadOptions): Promise<void>;
	unloadExtensionLive(extensionPath: string, options?: RuntimeReloadOptions): Promise<void>;
	rollbackExtensionLive(
		path: string,
		verify: () => boolean,
		restore: () => boolean,
		reload: boolean,
		begin: () => void,
	): Promise<void>;
	loadExtensionLive(extensionPath: string, options?: RuntimeReloadOptions): Promise<void>;
	reconcileLoadedExtensions(options?: RuntimeReloadOptions): Promise<void>;
	assertTaskStepsTransition(
		previous: readonly { id: string; status?: string }[] | undefined,
		next: readonly { id: string; status?: string }[],
	): void;
	previewTaskAutomationContext(): TaskAutomationContextPlan;
	holdsAgainAtExecution(call: { readonly toolName: string; readonly args: unknown }): boolean;
}

export type RuntimeBuilderFactory<TDeps = unknown, TInstance = RuntimeBuilderPort> = (deps: TDeps) => TInstance;

let registeredRuntimeBuilderFactory: RuntimeBuilderFactory<unknown, unknown> | undefined;

export function registerRuntimeBuilderFactory<TDeps, TInstance>(
	factory: RuntimeBuilderFactory<TDeps, TInstance>,
): void {
	registeredRuntimeBuilderFactory = factory as RuntimeBuilderFactory<unknown, unknown>;
}

export function createRuntimeBuilderViaPort<TDeps = unknown, TInstance = RuntimeBuilderPort>(deps: TDeps): TInstance {
	if (!registeredRuntimeBuilderFactory) {
		throw new Error(
			"RuntimeBuilderFactory is not registered. Import core/sdk.ts or call registerRuntimeBuilderFactory() from composition bootstrap.",
		);
	}
	return registeredRuntimeBuilderFactory(deps) as TInstance;
}

export type { GoalEvidenceRef };
