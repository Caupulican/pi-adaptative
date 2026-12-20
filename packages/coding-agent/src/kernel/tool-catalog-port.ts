/**
 * Pure Layer 0 contracts for concrete tool surface materialization and worker tool adapters.
 * Zero imports from outer layers so `core/autonomy/*` (L2B) never imports `core/tools/*` (L5).
 */

import type { Usage } from "@caupulican/pi-ai";
import type { ExecutionContext, ExecutionPathAuthority } from "./execution-context.ts";
import type { NestedCallHost } from "./tool-contracts/nested-tool-call-contracts.ts";
import type { AgentTool } from "./types.ts";

/** Pure Layer 0 shell spawn context passed to bash spawn hooks without importing `core/tools/bash.ts`. */
export interface BashSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

/** Pure Layer 0 hook transforming a shell spawn context before command execution. */
export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;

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
	readonly nestedHost?: NestedCallHost;
	readonly getNestedTools?: () => readonly AgentTool[];
	readonly codeModeExecuteOptions?: unknown;
	readonly excludeGrepFile?: (file: string) => boolean;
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
