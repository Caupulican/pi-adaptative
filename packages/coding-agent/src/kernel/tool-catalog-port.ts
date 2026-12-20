/**
 * Pure Layer 0 contracts for concrete tool surface materialization and worker tool adapters.
 * Zero imports from outer layers so `core/autonomy/*` (L2B) never imports `core/tools/*` (L5).
 */

import type { Usage } from "@caupulican/pi-ai";
import type { ExecutionContext, ExecutionPathAuthority } from "./execution-context.ts";
import type { AgentTool, AgentToolResult } from "./types.ts";

/** Minimal tool metadata shape shared across autonomy and policy layers without importing `core/tools/*`. */
export interface ToolMetadata {
	readonly name: string;
	readonly label?: string;
	readonly description: string;
	readonly readOnly?: boolean;
	readonly neverDefer?: boolean;
}

/** Pure Layer 0 shell spawn context passed to bash spawn hooks without importing `core/tools/bash.ts`. */
export interface BashSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

/** Pure Layer 0 hook transforming a shell spawn context before command execution. */
export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;

/** Structural equivalent of a watch/nested-call purpose carried into admission checks. */
export interface ToolNestedCallPurpose {
	readonly kind: "watch_check";
	readonly watchId: string;
	readonly parentToolName: string;
}

/** One sub-call a carrying tool (e.g. `lookup`, `execute`) asks its surface to admit. */
export interface ToolNestedCall {
	readonly id: string;
	readonly toolName: string;
	readonly args: Record<string, unknown>;
	readonly executionContext?: ExecutionContext;
	readonly pathAuthority?: ExecutionPathAuthority;
	readonly purpose?: ToolNestedCallPurpose;
}

export interface ToolNestedCallAdmission {
	readonly kind: "admitted";
	start(): void;
	finish(
		result: AgentToolResult<unknown>,
		isError: boolean,
		signal?: AbortSignal,
	): Promise<{ content: AgentToolResult<unknown>["content"]; details?: unknown; isError: boolean }>;
	abandon(): void;
	consume(): void;
}

export interface ToolNestedCallRefusal {
	readonly kind: "refused";
	readonly reason: string;
	readonly correction?: string;
}

export type ToolNestedCallAdmitter = (
	parentToolCallId: string,
	call: ToolNestedCall,
	signal?: AbortSignal,
) => Promise<ToolNestedCallAdmission | ToolNestedCallRefusal>;

export interface ToolNestedCallHost {
	resolveTool(name: string): AgentTool | undefined;
	admit: ToolNestedCallAdmitter;
}

export type ToolExecutionDecorator<T extends { execute: (...args: never[]) => unknown }> = (
	executor: T,
	executionContext?: ExecutionContext,
	pathAuthority?: ExecutionPathAuthority,
) => T;

/** Opaque handle for a lane's file-mutation intent controller owned by the catalog implementation. */
export interface ToolMutationIntentHandle {
	dispose(): Promise<void>;
}

export interface ToolMutationIntentOptions {
	readonly mutationScope: string;
	readonly mutationAnnouncer?: string;
}

/**
 * Structural option bags forwarded from `SharedLaneToolOptions` into concrete tool builders.
 * Concrete `core/tools/*` option types stay inside L5 `core/tools/surface-builder.ts`.
 */
export interface LaneToolOptionsBag {
	readonly bash?: Readonly<object>;
	readonly python?: Readonly<object>;
	readonly runProcess?: Readonly<object>;
	readonly read?: Readonly<object>;
	readonly grep?: Readonly<object>;
	readonly find?: Readonly<object>;
	readonly ls?: Readonly<object>;
	readonly repoRead?: Readonly<object>;
	readonly edit?: Readonly<object>;
	readonly artifactStore?: unknown;
	readonly visualize?: unknown;
	readonly coworkWindow?: unknown;
}

/** Specification describing one isolated lane's concrete built-in tool factories. */
export interface ToolSurfaceSpec {
	readonly cwd: string;
	readonly names: readonly string[];
	readonly mutationScope: string;
	readonly mutationIntents: ToolMutationIntentHandle;
	readonly initiativeEdits?: unknown;
	readonly sharedOptions: LaneToolOptionsBag;
	readonly executionPolicy?: unknown;
	readonly processMaxWallClockMs?: number;
	readonly shellSessionKey?: string;
	readonly readOnlyBash?: boolean;
	readonly nestedHost?: ToolNestedCallHost;
	readonly getNestedTools?: () => readonly AgentTool[];
	readonly codeModeExecuteOptions?: unknown;
	readonly excludeGrepFile?: (file: string) => boolean;
}

/** Metadata descriptor for a host-brokered worker tool adapter. */
export interface WorkerToolAdapterDescriptor extends ToolMetadata {
	readonly source?: string;
}

/** Host-owned inputs available while constructing one fresh worker tool via a registered adapter. */
export interface WorkerToolAdapterContextSpec {
	cwd: string;
	signal?: AbortSignal;
	credentialBoundary?: unknown;
	reportUsage?: (toolCallId: string, usage: Usage) => void;
}

/** Factory specification returned by `ToolCatalogPort.createDefaultWorkerAdapters`. */
export interface WorkerToolAdapterFactorySpec {
	readonly name: string;
	readonly description: string;
	readonly create: (context: WorkerToolAdapterContextSpec) => AgentTool;
}

/** Opaque source bundle for materializing the built-in safe worker tool adapters. */
export interface WorkerToolAdapterSourcesSpec {
	readonly botMessages?: unknown;
	readonly systemOne?: unknown;
	readonly artifactStore?: unknown;
	readonly getContextGcStoreDir?: () => string | undefined;
	readonly runToolkitScript?: unknown;
	readonly skill?: unknown;
	readonly skillAudit?: unknown;
}

/**
 * Layer 0 port implemented by Layer 5 `core/tools/surface-builder.ts` and injected from Layer 6
 * (`sdk.ts` / `runtime-builder.ts`) into `core/autonomy/*`.
 */
export interface ToolCatalogPort {
	readonly lookupToolName: string;
	readonly lookupSubToolNames: readonly string[];
	mutationScopeForWorktree(cwd: string): string;
	createMutationIntentController(options: ToolMutationIntentOptions): ToolMutationIntentHandle;
	disposeShellExecutionSessionAndWait(sessionKey: string, timeoutMs?: number): Promise<void>;
	wrapToolExecution<T extends { execute: (...args: never[]) => unknown }>(
		tool: T,
		decorate: ToolExecutionDecorator<T>,
	): T;
	wrapToolDefinition(definition: unknown): AgentTool;
	createBuiltInToolFactories(spec: ToolSurfaceSpec): ReadonlyMap<string, () => AgentTool>;
	createDefaultWorkerAdapters(sources: WorkerToolAdapterSourcesSpec): readonly WorkerToolAdapterFactorySpec[];
}
