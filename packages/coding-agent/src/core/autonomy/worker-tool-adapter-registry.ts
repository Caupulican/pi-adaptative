import type { Usage } from "@caupulican/pi-ai";
import type { TSchema } from "typebox";
import {
	BOT_MESSAGE_TOOL_NAME,
	type BotMessageBrokerRef as BotMessageBroker,
} from "../../kernel/delegation-contracts.ts";
import type { AgentTool } from "../../kernel/index.ts";
import type { ArtifactStore } from "../../kernel/l2b-context-ports.ts";
import { getL2bRuntimePort } from "../../kernel/l2b-runtime-ports.ts";
import type { ToolCatalogPort } from "../../kernel/tool-catalog-port.ts";
import type { TypeSafeEvidenceStore } from "../review/typesafe-evidence-store.ts";
import type { SystemOneReviewer } from "../review/typesafe-reviewer.ts";
import type { CredentialExposureBoundary } from "../secrets/credential-exposure-guard.ts";
import { SYSTEM_ONE_TOOL_NAME } from "../system-one/tool-names.ts";

let defaultToolCatalog: ToolCatalogPort | undefined;

/**
 * Register the Layer 5 `ToolCatalogPort` implementation from the Layer 6 composition root
 * (`sdk.ts` / `runtime-builder.ts`) so `core/autonomy/*` never imports `core/tools/*`.
 */
export function registerDefaultToolCatalog(catalog: ToolCatalogPort): void {
	defaultToolCatalog = catalog;
}

/** Return the registered `ToolCatalogPort`, failing explicitly if L6 bootstrap never wired one. */
export function getDefaultToolCatalog(): ToolCatalogPort {
	if (!defaultToolCatalog) {
		throw new Error(
			"ToolCatalogPort is not registered. Pass `toolCatalog` explicitly or call `registerDefaultToolCatalog(createToolCatalog())` from L6 bootstrap (`sdk.ts` / `runtime-builder.ts`).",
		);
	}
	return defaultToolCatalog;
}

/**
 * Host-owned inputs available while constructing one fresh worker tool.
 *
 * An adapter is deliberately a factory, not a live AgentTool. This keeps worker retries and
 * concurrent lanes from sharing mutable foreground/session state. The host owns the broker
 * callbacks and is responsible for preserving its cancellation and credential boundaries.
 */
export interface WorkerToolAdapterContext {
	cwd: string;
	signal?: AbortSignal;
	credentialBoundary?: CredentialExposureBoundary;
	reportUsage?: (toolCallId: string, usage: Usage) => void;
}

export type WorkerToolAdapterFactory = (context: WorkerToolAdapterContext) => AgentTool<TSchema, unknown>;

export interface WorkerToolAdapter {
	readonly name: string;
	readonly description: string;
	readonly create: WorkerToolAdapterFactory;
}

/** Root/session controls are never brokered into a leaf, even when a host registers factories. */
export const WORKER_TOOL_ADAPTER_FORBIDDEN_NAMES: ReadonlySet<string> = {
	has: (value) => getL2bRuntimePort().workerToolAdapterForbiddenNames().has(value),
	get size() {
		return getL2bRuntimePort().workerToolAdapterForbiddenNames().size;
	},
	[Symbol.iterator]: () => getL2bRuntimePort().workerToolAdapterForbiddenNames()[Symbol.iterator](),
	entries: () => getL2bRuntimePort().workerToolAdapterForbiddenNames().entries(),
	keys: () => getL2bRuntimePort().workerToolAdapterForbiddenNames().keys(),
	values: () => getL2bRuntimePort().workerToolAdapterForbiddenNames().values(),
	forEach: (cb, thisArg) => getL2bRuntimePort().workerToolAdapterForbiddenNames().forEach(cb, thisArg),
} as ReadonlySet<string>;

/** Adapter names with host-owned factories; explicit profiles must have these active in foreground. */
export const WORKER_TOOL_ADAPTER_NAMES: ReadonlySet<string> = new Set([
	BOT_MESSAGE_TOOL_NAME,
	"artifact_retrieve",
	"run_toolkit_script",
	"skill",
	"skill_audit",
	SYSTEM_ONE_TOOL_NAME,
]);

export type WorkerToolAdapterMaterialization =
	| { ok: true; tool: AgentTool<TSchema, unknown> }
	| { ok: false; reason: string };

/** Structural shape matching `ToolkitScript` without importing `core/toolkit/*` or `core/tools/*`. */
export interface WorkerToolkitScript {
	name: string;
	description: string;
	aliases?: string[];
	runner: "uv" | "powershell" | "bash";
	path: string;
	danger?: boolean;
}

/** Structural shape matching `ScriptExecution`. */
export interface WorkerToolkitScriptExecution {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	durationMs: number;
	timedOut: boolean;
}

/** Structural shape matching `RunToolkitScriptDependencies`. */
export interface WorkerToolkitScriptSource {
	getScripts: () => WorkerToolkitScript[];
	execute: (
		script: WorkerToolkitScript,
		args: readonly string[],
		signal?: AbortSignal,
	) => Promise<WorkerToolkitScriptExecution>;
	artifactStore?: ArtifactStore;
	interpret?: (request: string, scripts: readonly WorkerToolkitScript[]) => Promise<unknown>;
	authorize?: (
		request: { readonly script: WorkerToolkitScript; readonly args: readonly string[] },
		signal?: AbortSignal,
	) =>
		| Promise<{ authorized: boolean; reason?: string; correction?: string }>
		| { authorized: boolean; reason?: string; correction?: string };
}

/** Structural shape matching `Pick<SkillDiscovery, "previewSkillHeaders" | "restoreSkillHeaders">` without importing L4. */
export interface WorkerSkillHeaderDiscovery {
	restoreSkillHeaders(
		readRecord: (id: string) =>
			| {
					readonly content: string | undefined;
					readonly record: unknown;
			  }
			| undefined,
	): void;
	previewSkillHeaders(inventory?: readonly any[], isEligible?: (skill: any) => boolean): readonly any[];
}

/** Structural shape matching `ReadOnlySkillBroker`. */
export interface WorkerReadOnlySkillBroker {
	search(query: string, signal?: AbortSignal): unknown;
	readonly headers?: WorkerSkillHeaderDiscovery;
	read(name: string): unknown;
}

/** Structural shape matching bounded worker `SkillAuditToolOptions`. */
export interface WorkerSkillAuditSource {
	getSkills?: () => readonly unknown[];
	redactPath: (path: string) => string;
	maxSkills?: number;
	maxComparisonPairs?: number;
	maxDraftFieldChars?: number;
}

export interface WorkerToolAdapterSources {
	botMessages?: BotMessageBroker;
	/** Host-owned credential lookup; workers receive judgments, never credential access. */
	systemOne?: ConstructorParameters<typeof SystemOneReviewer>[0] & { evidenceStore: TypeSafeEvidenceStore };
	/** Session-owned packed output store; retrieval is bounded and identifier-only. */
	artifactStore?: ArtifactStore;
	/** The parent session's context-GC store: a forked worker can retrieve the stubs it inherited. */
	getContextGcStoreDir?: () => string | undefined;
	/** Host-owned script registry and bounded executor. */
	runToolkitScript?: WorkerToolkitScriptSource;
	/** Optional brokered read-only skill surface. */
	skill?: WorkerReadOnlySkillBroker;
	/** Optional read-only skill audit broker with host-path redaction. */
	skillAudit?: WorkerSkillAuditSource;
}

/**
 * Registry for the small set of foreground capabilities that can be brokered safely to a leaf
 * worker. It owns no session state and never clones or returns the foreground tool instance.
 *
 * Extension/MCP tools must be registered explicitly by a host broker. A missing registration is
 * a deterministic unsupported result so an omitted inherited tool cannot silently disappear.
 */
export class WorkerToolAdapterRegistry {
	private readonly adapters = new Map<string, WorkerToolAdapter>();

	register(adapter: WorkerToolAdapter): this {
		const name = adapter.name.trim();
		if (!name) throw new TypeError("Worker tool adapter name must not be empty.");
		if (WORKER_TOOL_ADAPTER_FORBIDDEN_NAMES.has(name.toLowerCase())) {
			throw new Error(`worker_tool_adapter_forbidden:${name}`);
		}
		if (this.adapters.has(name)) throw new Error(`Duplicate worker tool adapter: ${name}`);
		this.adapters.set(name, Object.freeze({ ...adapter, name }));
		return this;
	}

	has(name: string): boolean {
		return this.adapters.has(name);
	}

	names(): readonly string[] {
		return [...this.adapters.keys()];
	}

	description(name: string): string | undefined {
		return this.adapters.get(name)?.description;
	}

	materialize(name: string, context: WorkerToolAdapterContext): WorkerToolAdapterMaterialization {
		const adapter = this.adapters.get(name);
		if (!adapter) return { ok: false, reason: unsupportedWorkerToolReason(name) };
		try {
			const tool = adapter.create({ ...context });
			if (tool.name !== name) {
				return {
					ok: false,
					reason: `worker_tool_adapter_contract_violation:${name}:created=${tool.name}`,
				};
			}
			return { ok: true, tool };
		} catch (error) {
			return {
				ok: false,
				reason: `worker_tool_adapter_failed:${name}:${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}
}

/** Build the default safe adapters from host-owned brokers. Omitted sources stay unsupported. */
export function createWorkerToolAdapterRegistry(
	sources: WorkerToolAdapterSources = {},
	toolCatalog?: ToolCatalogPort,
): WorkerToolAdapterRegistry {
	const registry = new WorkerToolAdapterRegistry();
	const hasSources = Boolean(
		sources.botMessages ||
			sources.systemOne ||
			sources.artifactStore ||
			sources.runToolkitScript ||
			sources.skill ||
			sources.skillAudit,
	);
	if (!hasSources) return registry;
	const catalog = toolCatalog ?? getDefaultToolCatalog();
	for (const adapter of catalog.createDefaultWorkerAdapters(sources)) {
		registry.register({
			name: adapter.name,
			description: adapter.description,
			create: (context) => adapter.create(context),
		});
	}
	return registry;
}

export function unsupportedWorkerToolReason(name: string): string {
	return `worker_tool_adapter_unavailable:${name}`;
}
