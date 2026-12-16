import path from "node:path";
import { TOOL_SCHEMA_SEARCH_NAME } from "@caupulican/pi-ai";
import { type Static, Type } from "typebox";
import {
	type AgentLoopConfig,
	type AgentTool,
	AgentToolPolicyDeniedError,
	type BeforeToolCallResult,
	describeThrownToolError,
} from "../../kernel/index.ts";
import { resolveInstalledManagedTool } from "../../utils/tools-manager.ts";
import type { ToolDecision } from "../autonomy-status/tool-manifest.ts";
import { CODEMODE_EXECUTE_TOOL_NAME, CODEMODE_PROMPT_TOOL_NAMES } from "../codemode/receipt.ts";
import { codeModeOptions, isWorkerCodeModeChild } from "../codemode/wiring.ts";
import type { ArtifactStore } from "../context/context-artifacts.ts";
import { expandParams, type PathAliasTable } from "../context/path-alias-table.ts";
import { wrapToolWithPathAliasExpansion } from "../context/path-alias-tool-wrap.ts";
import { STABLE_SHELL_TOOL_NAME } from "../default-tool-surface.ts";
import { settleIndependentLifecycle } from "../lifecycle-settlement.ts";
import { createContinuousChatNavigationTools } from "../memory/continuous-chat-tools.ts";
import { historyRefusalKind } from "../memory/history-tool.ts";
import { TRANSCRIPT_RECALL_RESULT_MARKER } from "../memory/transcript-memory-contracts.ts";
import { reasonSentence } from "../memory/transcript-source-tools.ts";
import {
	WORKER_MEMORY_BROKER_TOOL_NAMES,
	WORKER_MEMORY_READ_TOOL_NAME,
	type WorkerMemoryBroker,
	type WorkerMemoryReadOptions,
} from "../memory/worker-memory-tools.ts";
import { InitiativeEdits } from "../models/initiative-proof.ts";
import {
	CapabilityGateway,
	type GatewayInitialUsage,
	type SharedCapabilityBudget,
} from "../orchestration/capability-gateway.ts";
import type {
	ExecutionGrant,
	OrchestrationExecutionPolicy,
	ToolCapabilityManifest,
} from "../orchestration/contracts.ts";
import type { NormalizedProfile } from "../profile-registry.ts";
import {
	type CredentialExposureBoundary,
	wrapToolWithCredentialExposureGuard,
} from "../secrets/credential-exposure-guard.ts";
import { createCredentialPathPolicy } from "../secrets/native-credential-path-probe.ts";
import { fenceToolOutput } from "../security/untrusted-boundary.ts";
import { matchesResourceProfilePattern } from "../settings/settings-rules.ts";
import type { CodeModeSettings } from "../settings/settings-schema.ts";
import { wrapToolWithVerification } from "../system-one/session-verification-host.ts";
import type { VerificationCoordinator } from "../system-one/verification-coordinator.ts";
import { toolSurvivesReadOnly } from "../tool-capability-policy.ts";
import { type BashToolOptions, createBashTool } from "../tools/bash.ts";
import { createCodeModeExecuteTool, createCodeModeSearchTool } from "../tools/codemode.ts";
import { createEditTool, type EditToolOptions } from "../tools/edit.ts";
import { FileMutationIntentController } from "../tools/file-mutation-intent.ts";
import { mutationScopeForWorktree } from "../tools/file-mutation-queue.ts";
import { createFindTool, type FindToolOptions } from "../tools/find.ts";
import { createGrepTool, type GrepToolOptions } from "../tools/grep.ts";
import { createLookupToolDefinition } from "../tools/lookup.ts";
import { LOOKUP_SUB_TOOL_NAMES, LOOKUP_TOOL_NAME } from "../tools/lookup-tool-name.ts";
import { createLsTool, type LsToolOptions } from "../tools/ls.ts";
import type { NestedCallHost, NestedCallPurpose } from "../tools/nested-tool-call.ts";
import { createPythonTool, type PythonToolOptions } from "../tools/python.ts";
import { createReadTool, type ReadToolOptions } from "../tools/read.ts";
import { createRepoReadTool, type RepoReadToolOptions } from "../tools/repo-read.ts";
import { createRunProcessTool, type RunProcessToolOptions } from "../tools/run-process.ts";
import { disposeShellExecutionSessionAndWait } from "../tools/shell-execution-session.ts";
import { createToolSchemaSearchDefinition } from "../tools/tool_search.ts";
import { wrapToolDefinition } from "../tools/tool-definition-wrapper.ts";
import { wrapToolExecution } from "../tools/tool-execution-wrapper.ts";
import { createWebSearchTool } from "../tools/web-search.ts";
import { createWebFetchTool } from "../tools/webfetch.ts";
import { createWriteTool } from "../tools/write.ts";
import type { CapabilityEnvelope } from "./contracts.ts";
import { type LaneShellFacts, laneReadOnlyShellScope, laneReadRoots, laneRunsOffline } from "./lane-shell-scope.ts";
import { LaneToolAdmission, type LaneToolAdmissionEvent } from "./lane-tool-admission.ts";
import { LaneToolUsage } from "./lane-tool-usage.ts";
import { safeRealpathSync } from "./path-scope.ts";
import type { ProtectedPathWatch } from "./protected-path-watch.ts";
import { privatePathBoundary, type SessionReadScope } from "./session-read-scope.ts";
import { createWorkerRunEnvironment } from "./worker-run-environment.ts";
import type { WorkerToolAdapterRegistry } from "./worker-tool-adapter-registry.ts";

export { WORKER_WRITE_SCOPE_GUIDANCE } from "./lane-tool-admission.ts";

/**
 * The tool mechanics every agent shares with root: output reduction, the command prefix and shell,
 * the Windows shell engine, file encodings, and artifact packing. Lane identity (shell session,
 * mutation scope, mutation intents, output directory) stays the lane's own. Credential injection into
 * a shell or python environment is authority, never shared: a worker's commands never see the
 * owner's credentials.
 */
export interface SharedLaneToolOptions {
	readonly codeMode?: CodeModeSettings;
	/** The parent owns unresolved findings even when a worker executes concrete tools. */
	readonly getVerification?: () => VerificationCoordinator | undefined;
	readonly bash?: Pick<
		BashToolOptions,
		| "outputReduction"
		| "commandPrefix"
		| "shellPath"
		| "platform"
		| "windowsShellPythonEngine"
		| "windowsShellEngineOptions"
		| "scheduleWarmup"
		| "spawnHook"
		| "operations"
		| "managedToolResolver"
		| "outputDirectory"
		| "outputReadableByShellOnly"
	>;
	readonly python?: Pick<
		PythonToolOptions,
		"outputReduction" | "omitEnvironmentVariables" | "environment" | "outputDirectory"
	>;
	readonly runProcess?: Pick<RunProcessToolOptions, "attributionEnvironment">;
	readonly read?: ReadToolOptions;
	readonly grep?: GrepToolOptions;
	readonly find?: FindToolOptions;
	readonly ls?: LsToolOptions;
	readonly repoRead?: RepoReadToolOptions;
	readonly edit?: Pick<EditToolOptions, "fileEncodings">;
	/**
	 * The session's packed tool-output store. grep and find pack into it only on a lane that holds
	 * `artifact_retrieve`, so a packed handle is always resolvable by the agent that sees it.
	 */
	readonly artifactStore?: ArtifactStore;
}

const WEB_LANE_TOOL_NAMES = ["webfetch", "web_search"] as const;
const READ_ONLY_LANE_TOOL_NAMES = ["read", "grep", "find", "ls", "repo_read", LOOKUP_TOOL_NAME] as const;
const WRITE_LANE_TOOL_NAMES = ["write", "edit"] as const;
const PYTHON_LANE_TOOL_NAME = "python" as const;
const PROCESS_LANE_TOOL_NAME = "run_process" as const;
const MAX_LANE_MEMORY_QUERY_CHARS = 4_096;
const MAX_LANE_MEMORY_REF_CHARS = 600;
const laneMemoryFields = Type.Object({
	query: Type.Optional(Type.String({ maxLength: MAX_LANE_MEMORY_QUERY_CHARS })),
	ref: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: MAX_LANE_MEMORY_REF_CHARS,
			description: "A tx:... source or txn:... summary handle cited by an earlier memory_read result in this task",
		}),
	),
	cursor: Type.Optional(
		Type.Integer({ minimum: 0, description: "With ref: byte cursor from the previous page's continuation hint" }),
	),
});
// Exactly one of query (search) or ref (open a cited source); the explicit object root and parent
// properties stay for subscription-provider projection, as in the root memory tool.
const laneMemorySchema = {
	...laneMemoryFields,
	anyOf: [Type.Object({ query: Type.String() }), Type.Object({ ref: Type.String() })],
};
type LaneMemoryParams = Static<typeof laneMemorySchema>;
const PROCESS_TOOL_NAMES = new Set<string>([STABLE_SHELL_TOOL_NAME, PYTHON_LANE_TOOL_NAME, PROCESS_LANE_TOOL_NAME]);

export function isLaneProcessTool(name: string): boolean {
	return PROCESS_TOOL_NAMES.has(name);
}

export interface LaneToolSurface {
	readonly initiativeEdits?: InitiativeEdits;
	/** Fresh tools owned by this lane only; no foreground tool instances or extension state leak in. */
	tools: AgentTool[];
	/** Install this attempt’s trusted task controls for the direct surface and nested calls. */
	bindAttemptTools(tools: readonly AgentTool[]): AgentTool[];
	/** Release exact mutation payload leases owned by this isolated lane. */
	dispose(): Promise<void>;
	/** Exact names after profile globs are expanded. Safe to persist in a capability envelope. */
	allowedTools: string[];
	/** Exact safe-candidate names denied by the profile's block patterns. */
	deniedTools: string[];
	/** Explicit grants that bind to no classified lane candidate (opaque tools stay fail-closed). */
	unboundAllowPatterns: string[];
	/** Each candidate the surface left off and each unbound grant, with the rule here that decided it. */
	withheld: ToolDecision[];
	/** `offline`: a read-only shell without `network.http`; `granted`: the grant holds `network.http`. */
	network?: "granted" | "offline";
	/** Per-call path and capability gate for the isolated worker loop. */
	beforeToolCall: NonNullable<AgentLoopConfig["beforeToolCall"]>;
	/**
	 * Whether the lane would run this call now, with every check a call of its own faces (grant, budget, edge, path) and no
	 * attribution: what the host does on the lane's behalf (a watch it arms) is admitted as the call the lane would make.
	 */
	admitHostCall(
		toolName: string,
		args: unknown,
		signal?: AbortSignal,
		purpose?: NestedCallPurpose,
	): Promise<BeforeToolCallResult | undefined>;
	/** What the lane's grant fixed about its commands and pages, for what the host keeps doing for it after it ends. */
	shellFacts: LaneShellFacts;
	/** A carrier can return while an aborted child is still unwinding. Waiters do not cancel this drain. */
	pendingInvocations(): Promise<void> | undefined;
	/** Retained fatal admission failures must be checked before accepting a lane result. */
	assertHealthy(): void;
	/** Register the owner of execution-admitted mutation and tool-selection attribution. */
	onToolAdmitted(observer: (event: LaneToolAdmissionEvent) => void): () => void;
	/**
	 * Hears each admitted call of the lane start and end, with its result (undefined when it threw): what the host does
	 * after a call of the lane (the waits it arms on a push) reads it there.
	 */
	onToolExecution(observer: LaneToolExecutionObserver): () => void;
	/** Canonical cumulative authority/budget meter for a compiled worker grant. */
	gateway?: CapabilityGateway;
	toolUsage: LaneToolUsage;
}

/** One admitted call of a lane, as it starts and as it ends. */
export interface LaneToolExecutionObserver {
	start(toolCallId: string, toolName: string, args: unknown, parentToolCallId?: string): void;
	end(
		toolCallId: string,
		result: Awaited<ReturnType<AgentTool["execute"]>> | undefined,
		addNote?: (text: string) => void,
	): void;
}

export interface LaneToolSurfaceOptions {
	/** Bypass harness tool, path and edge permission gates for this lane; private state stays denied. */
	yolo?: boolean;
	/**
	 * A YOLO lane held to the ceiling of the session that started it (`WorkerExecutionPlan.parentBound`): its tools and
	 * calls follow the compiled grant and manifests as a guarded lane's do, and YOLO removes permission prompts only.
	 */
	yoloGrantBound?: boolean;
	denyCommands?: readonly string[];
	/**
	 * A `readOnly` grant: the lane keeps only the tools a read-only grant keeps, in every mode. Independent of
	 * `shellReadOnly`, which is about the shell tool's own commands and is false for a lane without a shell.
	 */
	readOnly?: boolean;
	/**
	 * A `readOnly` grant's shell: commands may not edit anything that exists, create a file outside the
	 * worker's scratch directory, reach the network without `network.http` or read a denied path.
	 */
	shellReadOnly?: boolean;
	/**
	 * The directories a confined lane may read (its read scope, from the admitted plan: a named read scope, the host's read
	 * root or a workspace focus). Its read tools and `repo_read` read nothing outside them, in every mode, and a read-only
	 * shell reads nothing outside them; its own scratch directory is always readable. Absent, the lane reads the machine
	 * scope and only the grant's and the denied paths apply.
	 */
	readScopeRoots?: readonly string[];
	laneReadCounterpart?(absolutePath: string): string | undefined;
	cwd: string;
	profile?: NormalizedProfile;
	/** Private harness state that generic file tools must never traverse. */
	deniedPaths?: readonly string[];
	/**
	 * Harness resources the lane may read but never write (skills, extensions, hooks, git config, ...;
	 * `getHarnessWriteProtectedPaths`). Enforced before the YOLO, gateway and envelope branches alike,
	 * so no mode and no explicit write scope can reach them.
	 */
	writeProtectedPaths?: readonly string[];
	/** Orchestrator-requested, policy-filtered read-only memory broker. Omitted means no memory tool. */
	memoryBroker?: WorkerMemoryBroker;
	/** Per-invocation host limits and receipt observer for the broker's read-only operations. */
	memoryReadOptions?: (toolCallId: string) => WorkerMemoryReadOptions;
	/** Research never sets this. Workers require both this flag and at least one write path. */
	writeEnabled?: boolean;
	writePaths?: readonly string[];
	/** Present only for process-capable owner profiles; absent means no process tool is materialized. */
	executionPolicy?: OrchestrationExecutionPolicy;
	processMaxWallClockMs?: number;
	/** Stable per-agent shell identity. Omitted when the compiled plan does not grant a host shell. */
	shellSessionKey?: string;
	/**
	 * The worker's own id, the label its commands and git commits carry (committer `pi-worker <label>`). Falls back to
	 * the shell session key, which is longer and gets truncated.
	 */
	workerLabel?: string;
	/**
	 * Fingerprints the harness write-protected set around every process-tool call (bash, python, run_process): a
	 * change is recorded as an attributed finding for the parent's review, never refused or reverted. The caller
	 * reads its findings after the run, before the claim is built.
	 */
	protectedPathWatch?: ProtectedPathWatch;
	/** Told which processes were still running (and so ended) when the worker's tool surface was disposed. */
	onWorkerProcessesReaped?: (processes: readonly string[]) => void;
	/** Compiled policy path. When present, it is the only authorization source for this surface. */
	grant?: ExecutionGrant;
	toolManifests?: readonly ToolCapabilityManifest[];
	/** Durable cumulative active usage to seed the compiled grant's gateway on resume. */
	initialUsage?: GatewayInitialUsage;
	/** Owner aggregate meter shared across retries and verification for this durable worker task. */
	sharedBudget?: SharedCapabilityBudget;
	/** Whether the grant's spend is metered now, which the gateway's dollar ceiling counts alone (`CapabilityGatewayOptions`). */
	meteredSpend?: () => boolean;
	/** Host-owned fresh factories for worker-safe foreground/extension tools. */
	workerToolAdapters?: WorkerToolAdapterRegistry;
	/** Host-owned immutable task binding, installed before execution guards. */
	bindTool?: (tool: AgentTool) => AgentTool;
	/** Optional edge authorization port for checking operations against admitted parent authority. */
	checkEdge?: (
		toolName: string,
		args: unknown,
		cwd: string,
		/** What a host call is made for (a watch's check), for the operation gate's notice. */
		purpose?: NestedCallPurpose,
	) => Promise<BeforeToolCallResult | undefined> | BeforeToolCallResult | undefined;
	/** Synchronous authority check of final arguments immediately before physical execution. */
	checkBeforeStart?: (toolName: string, args: unknown, cwd: string) => BeforeToolCallResult | undefined;
	/** Host-owned path alias table getter for expanding alias tokens in tool arguments. */
	getPathAliasTable?: () => PathAliasTable;
	/** Root's tool mechanics, shared (see {@link SharedLaneToolOptions}). */
	sharedToolOptions?: SharedLaneToolOptions;
}

function strictLaneProfilePatterns(profile: NormalizedProfile | undefined): {
	allow: string[];
	block: string[];
} {
	if (!profile) return { allow: [], block: [] };
	const filter = profile.resources.tools;
	const allow = [...(filter?.allow ?? [])];
	const block = [...(filter?.block ?? [])];
	// Strict UAC: a shipped profile is the complete authority grant. Grant-all must be explicit.
	if (allow.length === 0 && block.length === 0) return { allow: [], block: ["*"] };
	return { allow, block };
}

function resolveWriteRoots(cwd: string, writePaths: readonly string[]): string[] {
	return writePaths.map((entry) => (path.isAbsolute(entry) ? path.resolve(entry) : path.resolve(cwd, entry)));
}

/** Host-built local readers, catalogs and lookup's independently accounted nested calls. */
const UNMETERED_LOCAL_TOOLS = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"repo_read",
	LOOKUP_TOOL_NAME,
	"search",
	TOOL_SCHEMA_SEARCH_NAME,
]);

function createLaneTools(
	cwd: string,
	names: readonly string[],
	fileMutationIntents: FileMutationIntentController,
	initiativeEdits: InitiativeEdits,
	mutationScope: string,
	toolUsage: LaneToolUsage,
	privatePathBoundary?: CredentialExposureBoundary,
	memoryBroker?: WorkerMemoryBroker,
	memoryReadOptions?: (toolCallId: string) => WorkerMemoryReadOptions,
	executionPolicy?: OrchestrationExecutionPolicy,
	processMaxWallClockMs = 0,
	shellSessionKey?: string,
	workerToolAdapters?: WorkerToolAdapterRegistry,
	bindTool?: (tool: AgentTool) => AgentTool,
	shared: SharedLaneToolOptions = {},
	nestedHost?: NestedCallHost,
	getNestedTools?: () => readonly AgentTool[],
	readOnlyBash = false,
	onCredentialGuardedTool?: (toolName: string) => void,
	beforeAuthorizedExecute?: (toolCallId: string, args: unknown, signal?: AbortSignal) => void,
): AgentTool[] {
	const packing =
		shared.artifactStore && names.includes("artifact_retrieve") ? { artifactStore: shared.artifactStore } : {};
	const factories = new Map<string, () => AgentTool>([
		["read", () => createReadTool(cwd, shared.read)],
		[
			"grep",
			() => {
				// A judgment that cannot be made skips the file: a skipped file is reported nowhere, a read one is exposed.
				const readPolicy = createCredentialPathPolicy(
					cwd,
					privatePathBoundary,
					undefined,
					privatePathBoundary?.getPathProbe?.(),
				).asReadOnly();
				const verdicts = new Map<string, boolean>();
				const excludeFile = (file: string): boolean => {
					let verdict = verdicts.get(file);
					if (verdict === undefined) {
						try {
							verdict = readPolicy.isProtected(file);
						} catch {
							verdict = true;
						}
						verdicts.set(file, verdict);
					}
					return verdict;
				};
				return createGrepTool(cwd, { ...shared.grep, ...packing, excludeFile });
			},
		],
		["find", () => createFindTool(cwd, { ...shared.find, ...packing })],
		["ls", () => createLsTool(cwd, shared.ls)],
		["repo_read", () => createRepoReadTool(cwd, shared.repoRead)],
		["webfetch", () => createWebFetchTool(cwd, packing)],
		["web_search", () => createWebSearchTool(packing)],
		...(nestedHost
			? [[LOOKUP_TOOL_NAME, () => wrapToolDefinition(createLookupToolDefinition(nestedHost, names))] as const]
			: []),
		["write", () => createWriteTool(cwd, { intentController: fileMutationIntents })],
		[
			"edit",
			() =>
				createEditTool(cwd, {
					...shared.edit,
					intentController: fileMutationIntents,
					initiativeEdits: () => initiativeEdits,
				}),
		],
		...(nestedHost && getNestedTools
			? ([
					["search", () => createCodeModeSearchTool(getNestedTools)],
					[
						"execute",
						() =>
							createCodeModeExecuteTool(
								codeModeOptions(shared.codeMode ?? {}, getNestedTools, nestedHost.admit, () => cwd),
							),
					],
				] as const)
			: []),
		[TOOL_SCHEMA_SEARCH_NAME, () => wrapToolDefinition(createToolSchemaSearchDefinition())],
		[
			PYTHON_LANE_TOOL_NAME,
			() =>
				createPythonTool(cwd, {
					...shared.python,
					mutationScope,
					...(shellSessionKey ? { mutationAnnouncer: shellSessionKey } : {}),
				}),
		],
	]);
	if (executionPolicy) {
		factories.set(PROCESS_LANE_TOOL_NAME, () =>
			createRunProcessTool(cwd, {
				...shared.runProcess,
				policy: executionPolicy,
				maxWallClockMs: processMaxWallClockMs,
			}),
		);
	}
	if (shellSessionKey) {
		factories.set(STABLE_SHELL_TOOL_NAME, () => {
			const tool = createBashTool(cwd, {
				...shared.bash,
				sessionKey: shellSessionKey,
				mutationScope,
				mutationAnnouncer: shellSessionKey,
				forceCwd: true,
				prewarmWindowsShell: true,
			});
			return readOnlyBash ? { ...tool, readOnly: true } : tool;
		});
	}
	if (memoryBroker) {
		const readOptions = (toolCallId: string, signal: AbortSignal | undefined): WorkerMemoryReadOptions => {
			const options = memoryReadOptions?.(toolCallId);
			return {
				...options,
				signal: signal && options?.signal ? AbortSignal.any([signal, options.signal]) : (signal ?? options?.signal),
			};
		};
		factories.set(WORKER_MEMORY_READ_TOOL_NAME, () => ({
			name: WORKER_MEMORY_READ_TOOL_NAME,
			label: "Read Memory",
			readOnly: true,
			neverDefer: true,
			description:
				"Read-only, bounded, source-labeled memory for this delegated task: past-conversation evidence and, where the session keeps it, standing memory. A query searches; a cited tx:... handle as ref opens that source's exact text (cursor pages it), a txn:... handle expands that summary one level.",
			parameters: laneMemorySchema,
			execute: async (toolCallId, params, signal) => {
				const { query: rawQuery, ref, cursor } = params as LaneMemoryParams;
				// A typed refusal reaches the worker verbatim (pointers included) with the root's error kind and marker.
				const refusal = (status: string, text: string) => ({
					content: [{ type: "text" as const, text }],
					details: { readOnly: true, status, [TRANSCRIPT_RECALL_RESULT_MARKER]: true },
					isError: true,
					errorKind: historyRefusalKind(status),
				});
				// A malformed request is typed `invalid_request`, as the root's history actions type theirs.
				const invalidQuery = (reason: string) =>
					refusal("invalid_request", `memory_query_invalid: ${reasonSentence(reason)}`);
				if (ref !== undefined) {
					if (rawQuery !== undefined) return invalidQuery("pass either query or ref, not both");
					const answer = await memoryBroker.readSource(ref, cursor, readOptions(toolCallId, signal));
					if (answer.ok) {
						return {
							content: [{ type: "text" as const, text: answer.text }],
							details: { readOnly: true, [TRANSCRIPT_RECALL_RESULT_MARKER]: true },
						};
					}
					return refusal(answer.status, answer.text);
				}
				const query = rawQuery?.trim();
				if (!query || query.length > MAX_LANE_MEMORY_QUERY_CHARS) {
					return invalidQuery(`query must contain from 1 through ${MAX_LANE_MEMORY_QUERY_CHARS} characters`);
				}
				return {
					content: [
						{ type: "text" as const, text: await memoryBroker.read(query, readOptions(toolCallId, signal)) },
					],
					details: { readOnly: true, [TRANSCRIPT_RECALL_RESULT_MARKER]: true },
				};
			},
		}));
		// The chat's read tools, through the same broker: the root's definitions, bounded for this lane.
		const navigation = createContinuousChatNavigationTools(
			(tool, args, signal, toolCallId) => memoryBroker.navigate(tool, args, signal, readOptions(toolCallId, signal)),
			{ agentLogs: false },
		);
		for (const definition of navigation) factories.set(definition.name, () => wrapToolDefinition(definition));
	}
	return names.flatMap((name) => {
		const factory = factories.get(name);
		let tool: AgentTool;
		if (factory) tool = factory();
		else {
			if (!workerToolAdapters) return [];
			const materialized = workerToolAdapters.materialize(name, {
				cwd,
				credentialBoundary: privatePathBoundary,
				reportUsage: (toolCallId, usage) => toolUsage.report(toolCallId, usage),
			});
			if (!materialized.ok) throw new Error(materialized.reason);
			tool = materialized.tool;
		}
		// A lane's private-path boundary is authority, not visibility: it denies before running.
		onCredentialGuardedTool?.(name);
		const privateGuarded = wrapToolWithCredentialExposureGuard(
			bindTool ? bindTool(tool) : tool,
			cwd,
			privatePathBoundary,
			"deny",
			factory !== undefined,
			beforeAuthorizedExecute,
		);
		const guarded = shared.getVerification
			? wrapToolWithVerification(privateGuarded, shared.getVerification, () => cwd, {
					receiverId: `worker:${shellSessionKey ?? mutationScope}`,
					nativeTool: factory !== undefined,
				})
			: privateGuarded;
		return [guarded];
	});
}

/**
 * Materialize a fresh, fail-closed tool surface for one isolated lane.
 *
 * Admission selects only tools this isolated lane can materialize. A compiled grant is the only
 * authority source for worker lanes. Write/edit additionally require the global write switch and a
 * positive path scope.
 */
export function createLaneToolSurface(options: LaneToolSurfaceOptions): LaneToolSurface {
	// The lock scope is the worktree's: a lane working in the parent's directory tree interlocks
	// with the parent's command runs and writes (a lane's write waits for the parent's running
	// build), while a lane in its own worktree shares nothing (see tools/file-mutation-queue.ts).
	const mutationScope = mutationScopeForWorktree(options.cwd);
	// YOLO widens a lane to every tool except where the lane is read-only (the parent's promise) or its parent's ceiling
	// bounds it to the compiled grant (`yoloGrantBound`).
	const yoloSurface = options.yolo === true && options.yoloGrantBound !== true;
	const yoloWrites = yoloSurface && options.readOnly !== true;
	const writeCapable = yoloWrites || (options.writeEnabled === true && (options.writePaths?.length ?? 0) > 0);
	const pythonCapable =
		yoloWrites || options.toolManifests?.some((manifest) => manifest.toolName === PYTHON_LANE_TOOL_NAME) === true;
	const schemaSearchCapable =
		options.toolManifests?.some((manifest) => manifest.toolName === TOOL_SCHEMA_SEARCH_NAME) === true;
	const builtInCandidateNames = [
		...READ_ONLY_LANE_TOOL_NAMES,
		...WEB_LANE_TOOL_NAMES.filter((name) => options.toolManifests?.some((manifest) => manifest.toolName === name)),
		...(options.sharedToolOptions?.codeMode?.enabled !== false ? CODEMODE_PROMPT_TOOL_NAMES : []),
		...(schemaSearchCapable ? [TOOL_SCHEMA_SEARCH_NAME] : []),
		...(options.memoryBroker ? WORKER_MEMORY_BROKER_TOOL_NAMES : []),
		...(writeCapable ? WRITE_LANE_TOOL_NAMES : []),
		...(pythonCapable ? [PYTHON_LANE_TOOL_NAME] : []),
		...(options.executionPolicy ? [PROCESS_LANE_TOOL_NAME] : []),
		...(options.shellSessionKey ? [STABLE_SHELL_TOOL_NAME] : []),
	];
	const builtInNameSet = new Set<string>(builtInCandidateNames);
	const conflictingAdapter = options.workerToolAdapters?.names().find((name) => builtInNameSet.has(name));
	if (conflictingAdapter) {
		throw new Error(`Worker tool adapter '${conflictingAdapter}' conflicts with a built-in lane tool.`);
	}
	const candidateNames = [...builtInCandidateNames, ...(options.workerToolAdapters?.names() ?? [])];
	const candidateNameSet = new Set<string>(candidateNames);
	const patterns = strictLaneProfilePatterns(options.profile);
	const compiledToolNames = new Set(options.grant?.allowedTools ?? []);
	const unmaterializedGrantTool = options.grant?.allowedTools.find((name) => !candidateNameSet.has(name));
	if (unmaterializedGrantTool) {
		throw new Error(`Compiled lane grant references unmaterializable tool '${unmaterializedGrantTool}'.`);
	}
	// YOLO skips permission gates, never the role ceiling: a readOnly lane (the parent's promise that it
	// edits nothing) keeps only what a read-only grant keeps, whatever the mode.
	const readOnlyDropped =
		options.readOnly === true ? candidateNames.filter((name) => !toolSurvivesReadOnly(name)) : [];
	const deniedTools = yoloSurface
		? readOnlyDropped
		: candidateNames.filter(
				(name) =>
					readOnlyDropped.includes(name) ||
					(options.grant ? !compiledToolNames.has(name) : matchesResourceProfilePattern(name, patterns.block)),
			);
	const unboundAllowPatterns =
		yoloSurface || options.grant
			? []
			: patterns.allow.filter(
					(pattern) => !candidateNames.some((name) => matchesResourceProfilePattern(name, [pattern])),
				);
	const selectedTools = yoloSurface
		? candidateNames.filter((name) => !readOnlyDropped.includes(name))
		: options.grant
			? candidateNames.filter((name) => compiledToolNames.has(name) && !readOnlyDropped.includes(name))
			: candidateNames.filter(
					(name) =>
						(patterns.allow.length === 0 || matchesResourceProfilePattern(name, patterns.allow)) &&
						!matchesResourceProfilePattern(name, patterns.block) &&
						!readOnlyDropped.includes(name),
				);
	const hasLookupOperation = LOOKUP_SUB_TOOL_NAMES.some((name) => selectedTools.includes(name));
	const allowedTools = hasLookupOperation ? selectedTools : selectedTools.filter((name) => name !== LOOKUP_TOOL_NAME);
	const allowedToolSet = new Set<string>(allowedTools);
	// The rule above that left each candidate off the surface, for the run's tool manifest.
	const withheld: ToolDecision[] = [
		...candidateNames.flatMap((name): ToolDecision[] => {
			if (allowedToolSet.has(name)) return [];
			if (name === LOOKUP_TOOL_NAME && !hasLookupOperation)
				return [
					{
						tool: name,
						code: "tool-selection",
						owner: "worker profile",
						detail: "no batch lookup operation was granted",
					},
				];
			if (readOnlyDropped.includes(name))
				return [{ tool: name, code: "read-only-lane", owner: "read-only lane", detail: "the tool can edit" }];
			if (options.grant)
				return [
					{ tool: name, code: "capability-ceiling", owner: "worker grant", detail: "outside the compiled grant" },
				];
			return [
				{
					tool: name,
					code: "tool-selection",
					owner: "worker profile",
					detail: matchesResourceProfilePattern(name, patterns.block)
						? "blocked by the worker profile"
						: "outside the worker profile's allow list",
				},
			];
		}),
		...unboundAllowPatterns.map(
			(pattern): ToolDecision => ({
				tool: pattern,
				code: "extension-not-loaded",
				owner: "worker profile",
				detail: "the grant binds to no lane tool",
			}),
		),
	];
	const manifestsByName = new Map(options.toolManifests?.map((manifest) => [manifest.toolName, manifest]) ?? []);
	if (!yoloSurface && options.grant?.allowedTools.some((name) => !manifestsByName.has(name))) {
		throw new Error("Compiled lane grant references a tool without a capability manifest.");
	}
	const fileMutationIntents = new FileMutationIntentController({
		mutationScope,
		...(options.shellSessionKey ? { mutationAnnouncer: options.shellSessionKey } : {}),
	});
	// A worker's commands run in the worker run environment (per-worker temp directory, no inherited
	// credentials, an ownership marker): disposal ends every process still carrying the marker and removes
	// the scratch directory, so a shell lane leaves nothing behind.
	// Every route a worker has to a process (bash, python, run_process) gets the same environment, so no tool is
	// the unattributed or credential-bearing one; a worker with none of them has nothing to run and no scratch.
	// Created before admission: a read-only shell may write only inside this scratch directory.
	const runsProcesses =
		options.shellSessionKey !== undefined ||
		allowedToolSet.has(PYTHON_LANE_TOOL_NAME) ||
		allowedToolSet.has(PROCESS_LANE_TOOL_NAME);
	// A lane with a read-only shell and no `network.http` reaches no network through git's implicit paths either.
	const networkGranted = options.grant?.capabilities.includes("network.http") === true;
	const shellFacts: LaneShellFacts = {
		cwd: options.cwd,
		shellReadOnly: options.shellReadOnly === true,
		readOnly: options.readOnly === true,
		network: networkGranted,
		deniedPaths: options.deniedPaths?.map((entry) => path.resolve(entry)) ?? [],
		...(options.readScopeRoots ? { readRoots: options.readScopeRoots.map((entry) => path.resolve(entry)) } : {}),
	};
	const offline = laneRunsOffline(shellFacts);
	const runEnvironment = runsProcesses
		? createWorkerRunEnvironment(
				options.workerLabel ?? options.shellSessionKey ?? mutationScope,
				options.onWorkerProcessesReaped,
				{ offline, readOnly: options.readOnly === true },
			)
		: undefined;
	const scratchRoots = runEnvironment
		? [...new Set([runEnvironment.scratchDirectory, safeRealpathSync(runEnvironment.scratchDirectory)])]
		: [];
	const gateway = options.grant
		? new CapabilityGateway({
				grant: options.grant,
				cwd: options.cwd,
				...(options.initialUsage !== undefined ? { initialUsage: options.initialUsage } : {}),
				...(options.sharedBudget ? { sharedBudget: options.sharedBudget } : {}),
				...(options.meteredSpend !== undefined ? { meteredSpend: options.meteredSpend } : {}),
				...(scratchRoots.length > 0 ? { scratchReadPaths: scratchRoots } : {}),
			})
		: undefined;
	const toolUsage = new LaneToolUsage(
		gateway ? (usage) => gateway.recordUsage(usage) : undefined,
		gateway ? () => gateway.providerRequest(true) : undefined,
		gateway ? () => gateway.providerRequest(false) : undefined,
	);
	const deniedPaths = options.deniedPaths ? shellFacts.deniedPaths : undefined;
	// The lane's grep tool skips every protected file a directory search reaches (`excludeFile` above), so the
	// boundary admits such a search without a file filter; process lanes scope spills to their own scratch directory
	// and exempt provably observational reads of that scratch directory without exposing `<workRoot>` or sibling lanes.
	const laneBoundary: CredentialExposureBoundary = {
		...privatePathBoundary(deniedPaths, options.cwd),
		...(runEnvironment ? { toolStreamsDirectory: runEnvironment.scratchDirectory } : {}),
		...(scratchRoots.length > 0 ? { exemptReadDirectories: scratchRoots } : {}),
	};
	const readEnvelope: CapabilityEnvelope = {
		id: "isolated-lane-read-tools",
		capabilities: [
			"filesystem.read",
			...(allowedToolSet.has("repo_read") ? (["repo.read"] as const) : []),
			...(WORKER_MEMORY_BROKER_TOOL_NAMES.some((name) => allowedToolSet.has(name))
				? (["memory.query"] as const)
				: []),
			...(allowedToolSet.has(PYTHON_LANE_TOOL_NAME) ||
			allowedToolSet.has(PROCESS_LANE_TOOL_NAME) ||
			allowedToolSet.has(STABLE_SHELL_TOOL_NAME)
				? (["process.exec"] as const)
				: []),
		],
		allowedTools,
		deniedTools,
		allowedPaths: [path.resolve(options.cwd), ...scratchRoots],
		...(scratchRoots.length > 0 ? { exemptReadPaths: scratchRoots } : {}),
		...(deniedPaths && deniedPaths.length > 0 ? { deniedPaths } : {}),
	};
	const writeProtectionEnvelope: CapabilityEnvelope | undefined =
		options.writeProtectedPaths && options.writeProtectedPaths.length > 0
			? {
					id: "isolated-lane-harness-write-protection",
					capabilities: ["filesystem.write"],
					deniedPaths: options.writeProtectedPaths.map((entry) => path.resolve(entry)),
				}
			: undefined;
	const writeEnvelope: CapabilityEnvelope = {
		id: "isolated-lane-write-tools",
		capabilities: ["filesystem.write"],
		allowedTools,
		deniedTools,
		allowedPaths: resolveWriteRoots(options.cwd, options.writePaths ?? []),
		...(deniedPaths && deniedPaths.length > 0 ? { deniedPaths } : {}),
	};

	// YOLO skips permission prompts, never the role ceiling: a YOLO lane writes inside its own cwd plus the
	// roots its dispatcher granted with writePaths, exactly like a guarded lane's default scope.
	const yoloWriteScopeEnvelope: CapabilityEnvelope | undefined = options.yolo
		? {
				id: "isolated-lane-yolo-write-scope",
				capabilities: ["filesystem.write"],
				allowedPaths: [
					...new Set([path.resolve(options.cwd), ...resolveWriteRoots(options.cwd, options.writePaths ?? [])]),
				],
			}
		: undefined;

	const readScopeRoots = laneReadRoots(options.readScopeRoots);
	const readOnlyShell = options.shellReadOnly
		? laneReadOnlyShellScope(shellFacts, scratchRoots, laneBoundary, readScopeRoots)
		: undefined;
	// A confined lane's read tools read the roots its shell reads, its scratch directory included (the shell's own
	// output lives there). Checked in every mode: YOLO removes prompts, not the read scope.
	const readScope: SessionReadScope | undefined =
		readScopeRoots === undefined
			? undefined
			: {
					cwd: options.cwd,
					readRoots: [...readScopeRoots, ...scratchRoots],
					deniedPaths: deniedPaths ?? [],
					...(scratchRoots.length > 0 ? { exemptReadPaths: scratchRoots } : {}),
				};

	const credentialGuardedTools = new Set<string>();
	// Hold the identity from admission through the last observer, even when the body has no usage receipt.
	type Invocation = { toolName: string; charge?: () => void; executing?: boolean };
	const invocations = new Map<string, Invocation>();
	let drain: PromiseWithResolvers<void> | undefined;
	const release = (id: string, invocation: Invocation) => {
		if (invocations.get(id) !== invocation) return;
		invocations.delete(id);
		if (!invocations.size) {
			drain?.resolve();
			drain = undefined;
		}
	};
	const reserve = (id: string, toolName: string): Invocation => {
		toolUsage.assertAvailable(id);
		if (invocations.has(id)) throw new Error("Lane tool invocation identity is already active.");
		const invocation = { toolName };
		invocations.set(id, invocation);
		return invocation;
	};
	const admission = new LaneToolAdmission({
		cwd: options.cwd,
		allowedTools: allowedToolSet,
		manifests: manifestsByName,
		gateway,
		yolo: options.yolo,
		grantBound: options.yoloGrantBound,
		readOnlyShell,
		readScope,
		laneReadCounterpart: options.laneReadCounterpart,
		readGrant: options.grant && {
			cwd: options.cwd,
			readRoots: options.grant.readPaths,
			deniedPaths: options.grant.deniedPaths,
		},
		denyCommands: options.denyCommands,
		readEnvelope,
		writeEnvelope,
		writeProtectionEnvelope,
		yoloWriteScopeEnvelope,
		credentialBoundary: laneBoundary,
		deferGrantCharge: (toolName, toolCallId, charge) => {
			if (!credentialGuardedTools.has(toolName)) return false;
			const invocation = invocations.get(toolCallId);
			if (!invocation || invocation.toolName !== toolName || invocation.charge)
				throw new Error("Lane grant charge does not match its invocation.");
			invocation.charge = charge;
			return true;
		},
		assertOpen: () => toolUsage.assertOpen(),
		checkEdge: options.checkEdge,
		checkBeforeStart: options.checkBeforeStart,
	});

	// A process tool saves its full output in the worker's scratch directory, the one place its read-only shell may
	// read besides its read roots; the file goes with the scratch directory when the surface is disposed.
	const processToolOptions: SharedLaneToolOptions | undefined = runEnvironment
		? {
				...options.sharedToolOptions,
				bash: {
					...options.sharedToolOptions?.bash,
					spawnHook: runEnvironment.spawnHook,
					outputDirectory: runEnvironment.scratchDirectory,
					outputReadableByShellOnly: !allowedToolSet.has("read"),
				},
				python: {
					...options.sharedToolOptions?.python,
					outputDirectory: runEnvironment.scratchDirectory,
					environment: (cwd) => ({
						...options.sharedToolOptions?.python?.environment?.(cwd),
						...runEnvironment.attributionEnvironment,
					}),
					omitEnvironmentVariables: [
						...(options.sharedToolOptions?.python?.omitEnvironmentVariables ?? []),
						...runEnvironment.omittedEnvironmentVariables,
					],
				},
				runProcess: {
					...options.sharedToolOptions?.runProcess,
					attributionEnvironment: runEnvironment.attributionEnvironment,
				},
			}
		: options.sharedToolOptions;
	// Provisioning search tools reaches the network even in a file-only writer. Use installed tools on every lane without a network grant.
	const installedToolsOnly = { managedToolResolver: resolveInstalledManagedTool };
	const sharedToolOptions: SharedLaneToolOptions | undefined = !networkGranted
		? {
				...processToolOptions,
				bash: { ...processToolOptions?.bash, ...installedToolsOnly },
				grep: { ...processToolOptions?.grep, ...installedToolsOnly, fff: false },
				find: { ...processToolOptions?.find, ...installedToolsOnly, fff: false },
			}
		: processToolOptions;
	// A lookup request or a script's tool call runs through the lane's watched, path-alias-expanded tools (credential
	// guard, task binding and protected-path watch inside their `execute`, without top-level call attribution), resolved
	// late because the catalog includes the attempt’s host controls. A tool the lane did not materialize does not resolve, so it is refused.
	const getPathAliasTable = options.getPathAliasTable;
	let laneToolsByName: ReadonlyMap<string, AgentTool> = new Map();
	let attemptTools: ReadonlyMap<string, AgentTool> | undefined;
	let catalog: readonly AgentTool[] = [];
	const getNestedTools = () => catalog;
	const executionObservers = new Set<LaneToolExecutionObserver>();
	const endObservers = (
		observers: readonly LaneToolExecutionObserver[],
		id: string,
		result: Parameters<LaneToolExecutionObserver["end"]>[1],
		addNote?: (text: string) => void,
	) => {
		const errors: unknown[] = [];
		for (const observer of observers) {
			try {
				observer.end(id, result, addNote);
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length === 1) throw errors[0];
		if (errors.length) throw new AggregateError(errors, "Lane tool observers failed to settle.");
	};
	const nestedHost: NestedCallHost = {
		resolveTool: (name) => laneToolsByName.get(name),
		admit: async (parentToolCallId, call, signal) => {
			if (!isWorkerCodeModeChild(call.toolName)) {
				return { kind: "refused", reason: `${call.toolName} cannot run as a sub-call of another tool call` };
			}
			// Code Mode scripts parse nested tool strings in-VM; the outer `execute` boundary fences the
			// combined return value once so inner outputs are neither broken nor double-escaped.
			const parent = invocations.get(parentToolCallId);
			if (!parent?.executing) return { kind: "refused", reason: "The parent tool is no longer running." };
			const skipUntrustedFence = parent.toolName === CODEMODE_EXECUTE_TOOL_NAME;
			const args = getPathAliasTable ? expandParams(getPathAliasTable(), call.args, true) : call.args;
			// The same checks a standalone call faces (grant, budget, edge, path), with no attribution of the sub-call of its own.
			const hostTool = attemptTools?.has(call.toolName);
			const assertReady = () => {
				signal?.throwIfAborted();
				toolUsage.assertOpen();
				if (!parent.executing || invocations.get(parentToolCallId) !== parent)
					throw new Error("The parent tool is no longer running.");
				if (hostTool) admission.assertHealthy();
				else admission.assertAdmittedHealthy();
			};
			const invocation = reserve(call.id, call.toolName);
			let refused: BeforeToolCallResult | undefined;
			try {
				if (!hostTool) {
					refused = await admission.admitNested(
						call.toolName,
						args,
						signal,
						undefined,
						call.executionContext,
						call.pathAuthority,
						call.id,
					);
				}
				assertReady();
				if (refused?.block) {
					release(call.id, invocation);
					return {
						kind: "refused",
						reason: refused.reason ?? "refused by this lane's tool policy",
						correction: refused.correction,
					};
				}
			} catch (error) {
				release(call.id, invocation);
				throw error;
			}
			const observers: LaneToolExecutionObserver[] = [];
			let started = false;
			const settle = (result?: Awaited<ReturnType<AgentTool["execute"]>>): string[] => {
				const notes: string[] = [];
				if (invocations.get(call.id) !== invocation) return notes;
				try {
					endObservers(observers.reverse(), call.id, result, (text) => notes.push(text));
				} finally {
					try {
						if (started) toolUsage.settle(call.id, result?.usage);
					} finally {
						release(call.id, invocation);
					}
				}
				return notes;
			};
			return {
				kind: "admitted",
				start() {
					assertReady();
					if (started || invocations.get(call.id) !== invocation)
						throw new Error("Nested admission is no longer available.");
					admission.assertBeforeStart(call.toolName, args);
					toolUsage.assertAvailable(call.id);
					started = true;
					for (const observer of executionObservers) {
						observers.push(observer);
						observer.start(call.id, call.toolName, args, parentToolCallId);
					}
					if (observers.length) admission.assertBeforeStart(call.toolName, args);
				},
				finish: async (result, isError) => {
					const notes = settle(result);
					const content = skipUntrustedFence ? result.content : fenceToolOutput(call.toolName, result.content);
					return {
						content: [...content, ...notes.map((text) => ({ type: "text" as const, text }))],
						details: result.details,
						isError,
					};
				},
				abandon() {
					settle();
				},
				consume() {
					settle();
				},
			};
		},
	};
	const initiativeEdits = new InitiativeEdits();
	let rawTools: AgentTool[];
	try {
		rawTools = createLaneTools(
			options.cwd,
			allowedTools,
			fileMutationIntents,
			initiativeEdits,
			mutationScope,
			toolUsage,
			laneBoundary,
			options.memoryBroker,
			options.memoryReadOptions,
			options.executionPolicy,
			options.processMaxWallClockMs,
			options.shellSessionKey,
			options.workerToolAdapters,
			options.bindTool,
			sharedToolOptions,
			nestedHost,
			getNestedTools,
			options.readOnly === true && !writeCapable,
			(toolName) => credentialGuardedTools.add(toolName),
			(toolCallId, args, signal) => {
				const invocation = invocations.get(toolCallId);
				if (!invocation?.charge) return;
				const { charge, toolName } = invocation;
				admission.assertBeforeStart(toolName, args);
				delete invocation.charge;
				admission.chargeOrDeny(charge, toolName, args, signal);
			},
		);
	} catch (error) {
		runEnvironment?.dispose();
		fileMutationIntents.dispose();
		throw error;
	}
	const wrappedTools = new WeakSet<AgentTool>();
	const protectedPathWatch = options.protectedPathWatch;
	// Process tools are host-trust boundaries (see protected-path-watch.ts): each call runs between two
	// fingerprints of the harness write-protected set, and a change is recorded, never refused or reverted.
	const watchedTools = protectedPathWatch
		? rawTools.map((tool) =>
				isLaneProcessTool(tool.name)
					? wrapToolExecution(tool, (executor) => ({
							...executor,
							execute: (toolCallId, ...args) =>
								protectedPathWatch.guard(() => executor.execute(toolCallId, ...args)),
						}))
					: tool,
			)
		: rawTools;
	const admittedTools = watchedTools.map((tool) =>
		wrapToolExecution(tool, (executor, executionContext, pathAuthority) => ({
			...executor,
			execute: async (toolCallId, args, signal, onUpdate) => {
				const invocation = reserve(toolCallId, tool.name);
				try {
					const refused = await admission.admit(
						{ toolCallId, toolName: tool.name, args, executionContext, pathAuthority },
						signal,
					);
					signal?.throwIfAborted();
					toolUsage.assertOpen();
					admission.assertAdmittedHealthy();
					if (refused?.block)
						throw new AgentToolPolicyDeniedError(refused.reason, refused.terminate, refused.correction);
					admission.assertBeforeStart(tool.name, args);
					return await toolUsage.run(
						toolCallId,
						async () => {
							const observers = [...executionObservers];
							let started = 0;
							let result: Awaited<ReturnType<typeof executor.execute>> | undefined;
							invocation.executing = true;
							try {
								for (const observer of observers) {
									started++;
									observer.start(toolCallId, tool.name, args);
								}
								admission.assertBeforeStart(tool.name, args);
								const rawResult = await executor.execute(toolCallId, args, signal, onUpdate);
								const content = fenceToolOutput(tool.name, rawResult.content);
								result = content === rawResult.content ? rawResult : { ...rawResult, content };
								return result;
							} catch (error) {
								const { receipt } = describeThrownToolError(error);
								if (receipt) result = { content: [], details: receipt, isError: true };
								throw error;
							} finally {
								invocation.executing = false;
								endObservers(observers.slice(0, started), toolCallId, result);
							}
						},
						UNMETERED_LOCAL_TOOLS.has(tool.name),
					);
				} finally {
					release(toolCallId, invocation);
				}
			},
		})),
	);
	const tools = getPathAliasTable
		? admittedTools.map((tool) =>
				wrapToolWithPathAliasExpansion(tool, getPathAliasTable, wrappedTools, () => options.cwd),
			)
		: admittedTools;
	const nestedWrappedTools = new WeakSet<AgentTool>();
	const nestedTools = getPathAliasTable
		? watchedTools.map((tool) =>
				wrapToolWithPathAliasExpansion(tool, getPathAliasTable, nestedWrappedTools, () => options.cwd),
			)
		: watchedTools;

	catalog = nestedTools
		.filter((tool) => isWorkerCodeModeChild(tool.name))
		.map((tool) =>
			wrapToolExecution(tool, (executor) => ({
				...executor,
				execute: (id, ...args) =>
					toolUsage.run(id, () => executor.execute(id, ...args), UNMETERED_LOCAL_TOOLS.has(tool.name)),
			})),
		);
	laneToolsByName = new Map(catalog.map((tool) => [tool.name, tool]));

	return {
		tools,
		bindAttemptTools(hostTools) {
			toolUsage.assertOpen();
			const hosts = new Map(hostTools.map((tool) => [tool.name, tool]));
			if (attemptTools || hosts.size !== hostTools.length || tools.some((tool) => hosts.has(tool.name))) {
				throw new Error("Worker host tools conflict with an existing lane binding.");
			}
			attemptTools = hosts;
			catalog = [...catalog, ...hostTools];
			return [...tools, ...hostTools];
		},
		dispose: () =>
			settleIndependentLifecycle(
				[
					() => toolUsage.close(),
					() =>
						options.shellSessionKey ? disposeShellExecutionSessionAndWait(options.shellSessionKey) : undefined,
					() => runEnvironment?.dispose(),
					() => fileMutationIntents.dispose(),
				],
				"Lane tool surface disposal failed",
				{ sequential: true },
			),
		allowedTools,
		deniedTools,
		unboundAllowPatterns,
		withheld,
		...(offline ? { network: "offline" as const } : networkGranted ? { network: "granted" as const } : {}),
		toolUsage,
		initiativeEdits,
		pendingInvocations() {
			if (!invocations.size) return;
			drain ??= Promise.withResolvers<void>();
			return drain.promise;
		},
		assertHealthy: () => admission.assertHealthy(),
		onToolAdmitted: (observer) => admission.subscribe(observer),
		onToolExecution: (observer) => {
			executionObservers.add(observer);
			return () => executionObservers.delete(observer);
		},
		beforeToolCall: async ({ toolCall, args }, signal) => {
			signal?.throwIfAborted();
			return admission.check(toolCall.name, args);
		},
		admitHostCall: (toolName, args, signal, purpose) => admission.admitNested(toolName, args, signal, purpose),
		shellFacts,
		...(gateway ? { gateway } : {}),
	};
}
