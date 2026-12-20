import { join } from "node:path";
import { TOOL_SCHEMA_SEARCH_NAME } from "@caupulican/pi-ai";
import { HARNESS_CAPABILITIES } from "../../kernel/capability-contract.ts";
import { LOOKUP_TOOL_NAME } from "../../kernel/tool-contracts/lookup-tool-name.ts";
import {
	getToolCapabilityPolicy,
	requiredEnvelopeCapabilities,
	toolSurvivesReadOnly,
} from "../../kernel/tool-contracts/tool-capability-policy.ts";
import { privateMemoryPaths } from "../autonomy/lane-private-paths.ts";
import { readScopeRefusal } from "../autonomy/session-read-scope.ts";
import { CODEMODE_PROMPT_TOOL_NAMES } from "../codemode/receipt.ts";
import { mapToolNamesForPlatform, STABLE_SHELL_TOOL_NAME } from "../execution/default-tool-surface.ts";
import { isWorkerProcessToolAllowed } from "../execution/worker-tool-ceiling.ts";
import {
	WORKER_MEMORY_BROKER_TOOL_NAME_SET,
	WORKER_MEMORY_BROKER_TOOL_NAMES,
	WORKER_MEMORY_READ_TOOL_NAME,
	WORKER_ROOT_MEMORY_TOOL_NAMES,
} from "../memory/worker-memory-tools.ts";
import type {
	ExecutionGrant,
	HarnessCapability,
	OrchestrationProfile,
	ResourcePointer,
	RiskBudget,
	ToolCapabilityManifest,
	WorkerExecutionAuthorityContract,
	WorkerRole,
} from "../orchestration/contracts.ts";
import { buildLaneToolManifests } from "../orchestration/lane-tool-manifests.ts";
import { ExecutionPolicyCompiler } from "../orchestration/policy-compiler.ts";
import { intersectRiskBudgets } from "../orchestration/risk-budget.ts";
import { createWorkerExecutionContract } from "../orchestration/worker-execution-contract.ts";
import type { ResolvedWorkerDelegationSettings } from "../settings/settings-schema.ts";
import {
	intersectPathScopes,
	resolveWorkerWorkspacePath,
	workerMachinePathRoots,
} from "../util/worker-machine-scope.ts";
import {
	capabilitiesUnderCeiling,
	describeCeilingHolds,
	toolUnderShellLine,
	type WorkerCeiling,
	type WorkerParentCeiling,
} from "./worker-parent-ceiling.ts";
import type { ResolvedWorkerProfile } from "./worker-profile-resolver.ts";

export const READ_TOOL_NAMES = ["read", "grep", "find", "ls"] as const;
export const REPO_READ_TOOL_NAME = "repo_read";
export const WRITE_TOOL_NAMES = ["write", "edit"] as const;

/** A worker may receive selected knowledge through the broker. Raw storage is never a workspace or a write grant. */
export function workerMemoryScopeRefusal(
	agentDir: string,
	plan: Pick<WorkerExecutionPlan, "cwd" | "writePaths" | "writeReservationPaths">,
): "worker_private_memory_scope" | "worker_workspace_unresolvable" | undefined {
	try {
		const deniedPaths = privateMemoryPaths(agentDir);
		const check = (target: string, subtree: boolean) =>
			readScopeRefusal(
				{ cwd: plan.cwd, deniedPaths, readRoots: [resolveWorkerWorkspacePath(plan.cwd, target)] },
				target,
				subtree,
			);
		const refused =
			check(plan.cwd, false) ??
			(plan.writeReservationPaths ?? plan.writePaths)
				.map((root) => check(root, true))
				.find((reason) => reason !== undefined);
		if (refused) return refused === "denied" ? "worker_private_memory_scope" : "worker_workspace_unresolvable";
	} catch {
		return "worker_workspace_unresolvable";
	}
	return undefined;
}
/** Adapter tools that read the owner's stored content by name: skill texts, skill audits and packed tool outputs. */
const READ_BY_NAME_ADAPTER_TOOLS: ReadonlySet<string> = new Set(["skill", "skill_audit", "artifact_retrieve"]);

/** The YOLO lane still excludes root-only control-plane capabilities. */
export const YOLO_WORKER_CAPABILITIES = HARNESS_CAPABILITIES.filter(
	(capability) => capability !== "workflow.delegate" && capability !== "memory.mutate",
);

/** Capabilities that let a lane change files. */
function isWriteCapability(capability: HarnessCapability): boolean {
	return capability === "filesystem.write" || capability === "worktree.mutate";
}

/** Capabilities that put a lane's read paths in play (repo.read reads the repository under them). */
function isReadPathCapability(capability: HarnessCapability): boolean {
	return capability === "filesystem.read" || capability === "worktree.read" || capability === "repo.read";
}

function delegatedToolCapabilities(toolName: string): readonly HarnessCapability[] {
	return requiredEnvelopeCapabilities(toolName);
}

export interface WorkerExecutionPlan {
	/** Actual process and relative-tool working directory fixed at admission. */
	cwd: string;
	toolManifests: readonly ToolCapabilityManifest[];
	requiredCapabilities: readonly HarnessCapability[];
	readPaths: readonly string[];
	/**
	 * Whether `readPaths` confines the worker (a named read scope or the host's read root) rather than being the machine
	 * scope or a workspace focus. A confined lane's read-only shell and read tools both stay inside `readPaths`.
	 */
	readConfined: boolean;
	/** Whether `readPaths` is the profile's named read scope (`readPaths`), the only scope the project context files follow. */
	readScopeNamed: boolean;
	writePaths: readonly string[];
	/**
	 * The subset of `writePaths` that fences other lanes. Absent means all of `writePaths`. The default
	 * scope (the worker's own cwd with no explicit workspace or grant) is deliberately unreserved: reserving
	 * it would serialize every default worker sharing a repository.
	 */
	writeReservationPaths?: readonly string[];
	deniedPaths: readonly string[];
	readMemory: boolean;
	writeEnabled: boolean;
	processEnabled: boolean;
	/** A `readOnly` grant: the lane keeps only tools that edit nothing, in every mode, whether or not it has a shell. */
	readOnly: boolean;
	/**
	 * A `readOnly` grant: the lane's shell may run only commands that edit nothing that exists, create files
	 * only inside the worker's scratch directory and reach no network (`readOnlyShellViolation`).
	 */
	shellReadOnly: boolean;
	budget: RiskBudget;
	/**
	 * The session that starts the worker holds it to its ceiling (`worker-parent-ceiling.ts`): the worker's lane holds the
	 * compiled grant's tools and passes its checks in every mode, YOLO included (YOLO then removes permission prompts only).
	 */
	parentBound: boolean;
	/** What the starting session's ceiling withheld from what the request asked for, said to the parent; absent when nothing. */
	parentCeilingHolds?: readonly string[];
}

/** What decides the project context files a worker's prompt carries: its named read scope, when it has one. */
export type ContextFileReadScope = Pick<WorkerExecutionPlan, "cwd" | "readScopeNamed" | "readPaths" | "deniedPaths">;

/**
 * The project context files a worker's prompt may carry. A confined worker is given only those inside its read scope: its
 * prompt is a read the worker makes, so the owner's files outside its scope are not put in front of it. Unconfined, all of them.
 */
export function contextFilesWithinReadScope<T extends { readonly path: string }>(
	files: readonly T[],
	plan: ContextFileReadScope,
): T[] {
	if (!plan.readScopeNamed) return [...files];
	const scope = { cwd: plan.cwd, readRoots: plan.readPaths, deniedPaths: plan.deniedPaths };
	return files.filter((file) => readScopeRefusal(scope, file.path) === undefined);
}

/** A knowledge grant needs a worker that may read memory: the memory read tool under a `memory.query` capability. */
export function workerPlanReadsKnowledge(plan: WorkerExecutionPlan): boolean {
	return (
		plan.readMemory &&
		plan.requiredCapabilities.includes("memory.query") &&
		plan.toolManifests.some((tool) => tool.toolName === WORKER_MEMORY_READ_TOOL_NAME)
	);
}

/**
 * The plan of a worker that serves a third party's words: none of the owner's memory. Its memory broker tools leave the
 * plan with the capabilities only they required, so the grant compiled from it names no tool the lane cannot hold.
 */
export function withoutOwnerMemory(plan: WorkerExecutionPlan): WorkerExecutionPlan {
	const toolManifests = plan.toolManifests.filter(
		(manifest) => !WORKER_MEMORY_BROKER_TOOL_NAME_SET.has(manifest.toolName),
	);
	return {
		...plan,
		toolManifests,
		requiredCapabilities: [...new Set(toolManifests.flatMap((manifest) => manifest.capabilities))],
		readMemory: false,
	};
}

export function workerExecutionContractFromPlans(
	worker: ResolvedWorkerProfile,
	plan: WorkerExecutionPlan,
	verifier?: { shipment: ResolvedWorkerProfile; plan: WorkerExecutionPlan },
) {
	return createWorkerExecutionContract({
		worker: { ...worker, authority: workerExecutionAuthorityFromPlan(plan) },
		...(verifier
			? { verifier: { ...verifier.shipment, authority: workerExecutionAuthorityFromPlan(verifier.plan) } }
			: {}),
	});
}

function workerExecutionAuthorityFromPlan(plan: WorkerExecutionPlan): WorkerExecutionAuthorityContract {
	return {
		cwd: plan.cwd,
		capabilities: [...plan.requiredCapabilities],
		toolNames: plan.toolManifests.map((manifest) => manifest.toolName),
		readPaths: [...plan.readPaths],
		writePaths: [...plan.writePaths],
		deniedPaths: [...plan.deniedPaths],
		budget: { ...plan.budget },
	};
}

/** Apply live revocations to admitted authority without allowing later settings to widen it. */
export function narrowWorkerExecutionPlan(
	admitted: WorkerExecutionAuthorityContract,
	current: WorkerExecutionPlan,
): WorkerExecutionPlan {
	const admittedTools = new Set(mapToolNamesForPlatform(admitted.toolNames));
	const admittedCapabilities = new Set(admitted.capabilities);
	const toolManifests = current.toolManifests.filter(
		(manifest) =>
			!WORKER_ROOT_MEMORY_TOOL_NAMES.has(manifest.toolName) &&
			admittedTools.has(manifest.toolName) &&
			manifest.capabilities.every((capability) => admittedCapabilities.has(capability)),
	);
	const requiredCapabilities = [...new Set(toolManifests.flatMap((manifest) => manifest.capabilities))];
	const grantedTools = new Set(toolManifests.map((manifest) => manifest.toolName));
	const readEnabled = requiredCapabilities.some(isReadPathCapability);
	const writeEnabled = grantedTools.has("write") || grantedTools.has("edit");
	return {
		cwd: admitted.cwd ?? current.cwd,
		toolManifests,
		requiredCapabilities,
		readPaths: readEnabled ? intersectPathScopes(admitted.readPaths, current.readPaths) : [],
		writePaths: writeEnabled ? intersectPathScopes(admitted.writePaths, current.writePaths) : [],
		...(current.writeReservationPaths
			? {
					writeReservationPaths: writeEnabled
						? intersectPathScopes(admitted.writePaths, current.writeReservationPaths)
						: [],
				}
			: {}),
		deniedPaths: [
			...new Set(
				[...admitted.deniedPaths, ...current.deniedPaths].map((entry) =>
					resolveWorkerWorkspacePath(current.cwd, entry),
				),
			),
		],
		readMemory: WORKER_MEMORY_BROKER_TOOL_NAMES.some((name) => grantedTools.has(name)),
		writeEnabled,
		processEnabled:
			grantedTools.has("python") ||
			grantedTools.has("run_process") ||
			grantedTools.has(STABLE_SHELL_TOOL_NAME) ||
			grantedTools.has("run_toolkit_script"),
		readConfined: current.readConfined,
		readScopeNamed: current.readScopeNamed,
		readOnly: current.readOnly,
		shellReadOnly: current.shellReadOnly,
		budget: intersectRiskBudgets(admitted.budget, current.budget),
		// The admitted contract records no bound; the bound is the starting session's standing (`lendsOwnerReach`), fixed
		// for the session's life, and the contracts narrowed here were admitted by the same session.
		parentBound: current.parentBound,
	};
}

/** The capabilities a YOLO worker's tools are classified under: no write capability when it is read-only, its parent's ceiling. */
function yoloCapabilities(readOnly: boolean, ceiling: WorkerParentCeiling | undefined): readonly HarnessCapability[] {
	const capabilities = readOnly
		? YOLO_WORKER_CAPABILITIES.filter((capability) => !isWriteCapability(capability))
		: YOLO_WORKER_CAPABILITIES;
	return ceiling ? capabilitiesUnderCeiling(capabilities, ceiling) : capabilities;
}

export function buildWorkerExecutionPlan(args: {
	codeModeEnabled?: boolean;
	yolo?: boolean;
	profile: OrchestrationProfile;
	settings: ResolvedWorkerDelegationSettings;
	cwd: string;
	deniedPaths: readonly string[];
	/** Fresh caller task cwd. Does not re-anchor profile paths or change an admitted grant. */
	executionCwd?: string;
	/** The foreground session's dollar ceilings (`envelopeCostBudget`), inherited as worker budget ceilings. */
	foregroundBudget?: Pick<RiskBudget, "maxCostUsd" | "maxMeteredCostUsd">;
	memoryEnabled: boolean;
	workerToolAdapterNames?: readonly string[];
	/** The host confines every worker's reads to this directory (`ParentExecutionPolicy.workerReadRoot`). */
	readRoot?: string;
	/** The ceiling the session that starts the worker holds over it (`worker-parent-ceiling.ts`), in every mode. */
	parentCeiling: WorkerCeiling;
	/** Where the parent checkout's reads anchor: relocated into a worktree lane, or null when lane placement is unknown. */
	parentReadAnchor?: string | null;
}): WorkerExecutionPlan {
	const ceiling = args.parentCeiling === "unbounded" ? undefined : args.parentCeiling;
	// The worker holds no capability its parent's ceiling does not: the profile's ceiling is narrowed before any tool is enabled.
	const profile: OrchestrationProfile = ceiling
		? { ...args.profile, capabilityCeiling: capabilitiesUnderCeiling(args.profile.capabilityCeiling, ceiling) }
		: args.profile;
	const expandSurface = args.yolo === true && profile.preserveExecutionCeiling !== true;
	const parentCwd = resolveWorkerWorkspacePath(args.cwd, args.cwd);
	const cwd = profile.workspacePath
		? resolveWorkerWorkspacePath(parentCwd, profile.workspacePath)
		: resolveWorkerWorkspacePath(parentCwd, args.executionCwd ?? parentCwd);
	// Reads keep the host's machine scope unless an explicit workspace focuses them (which still keeps `parentCwd`
	// readable alongside `cwd` when no narrower explicit read scope was requested), or the host confines them (in YOLO
	// too: YOLO removes permission prompts, never the host's scope). Writes never default to the machine: a worker
	// writes inside its own cwd, plus only the extra roots the root's grant names. A confined worker still reads its own
	// cwd when its profile's workspace lies elsewhere.
	// A named read scope (`readPaths`) is the whole read scope in every mode, YOLO included, and within the host's root
	// when the host confines reads. It is not widened by the cwd: an empty one reads nothing.
	const hostReadRoot = args.readRoot === undefined ? undefined : resolveWorkerWorkspacePath(parentCwd, args.readRoot);
	const namedReadScope = profile.readPaths?.map((entry) => resolveWorkerWorkspacePath(cwd, entry));
	const hostReadScopes =
		namedReadScope !== undefined
			? hostReadRoot === undefined
				? [...new Set(namedReadScope)]
				: intersectPathScopes(namedReadScope, [hostReadRoot])
			: hostReadRoot !== undefined
				? [...new Set([hostReadRoot, cwd])]
				: args.yolo || !profile.workspacePath
					? workerMachinePathRoots(parentCwd)
					: args.parentReadAnchor === null
						? [cwd]
						: [
								...new Set([
									cwd,
									args.parentReadAnchor !== undefined
										? resolveWorkerWorkspacePath(parentCwd, args.parentReadAnchor)
										: parentCwd,
								]),
							];
	// A parent with read roots bounds its worker's reads: the worker reads no root its parent does not.
	const readScopes = ceiling?.readRoots ? intersectPathScopes(hostReadScopes, ceiling.readRoots) : hostReadScopes;
	// The read scope is confined by a named scope, the host's read root or the parent's read roots. A workspace focus keeps
	// its reads as they were: the read tools follow the focus through the gateway, and the shell reads the machine scope.
	const readConfined = namedReadScope !== undefined || hostReadRoot !== undefined || ceiling?.readRoots !== undefined;
	// A confined scope with no root reads nothing: its read tools and `repo_read` are not granted at all.
	const readScopeNone = readConfined && readScopes.length === 0;
	const grantedWriteRoots = (profile.writePaths ?? []).map((entry) => resolveWorkerWorkspacePath(cwd, entry));
	// A parent with write roots bounds its worker's: a place outside them is not the worker's to write.
	const underParentWrites = (paths: readonly string[]) =>
		ceiling?.writeRoots ? intersectPathScopes(paths, ceiling.writeRoots) : [...paths];
	const requestedWriteScopes = [...new Set([cwd, ...grantedWriteRoots])];
	const writeScopes = underParentWrites(requestedWriteScopes);
	// Only an explicit workspace or granted root fences other lanes; the bare cwd default does not.
	const writeReservationScopes = profile.workspacePath ? writeScopes : underParentWrites(grantedWriteRoots);
	// A readOnly grant stays read-only in YOLO too: YOLO removes permission prompts, not the parent's
	// promise that this worker edits nothing. A parent that edits nothing, or whose write roots leave the worker no place
	// to write, makes it read-only as well.
	const readOnly = profile.readOnly === true || ceiling?.readOnly === true || writeScopes.length === 0;
	const profileToolNames = new Set(
		mapToolNamesForPlatform(profile.toolNames).filter((name) => !WORKER_ROOT_MEMORY_TOOL_NAMES.has(name)),
	);
	if (expandSurface)
		for (const name of [
			...READ_TOOL_NAMES,
			REPO_READ_TOOL_NAME,
			LOOKUP_TOOL_NAME,
			TOOL_SCHEMA_SEARCH_NAME,
			// A parent held to the read-only shell line lends no interpreter (`toolUnderShellLine`).
			...(readOnly ? [] : [...WRITE_TOOL_NAMES, ...(ceiling?.shellReadOnly ? [] : ["python"])]),
			STABLE_SHELL_TOOL_NAME,
		])
			profileToolNames.add(name);
	const grantsRead =
		!readScopeNone &&
		(expandSurface ||
			profile.capabilityCeiling.includes("filesystem.read") ||
			profile.capabilityCeiling.includes("worktree.read"));
	const grantsRepoRead = !readScopeNone && (expandSurface || profile.capabilityCeiling.includes("repo.read"));
	const writeEligible =
		!readOnly &&
		(expandSurface ||
			((args.yolo || args.settings.writeEnabled) && profile.capabilityCeiling.some(isWriteCapability)));
	const memoryEligible =
		args.memoryEnabled &&
		WORKER_MEMORY_BROKER_TOOL_NAMES.some((name) => profileToolNames.has(name)) &&
		profile.capabilityCeiling.includes("memory.query");
	const processEligible =
		expandSurface ||
		profile.capabilityCeiling.includes("process.exec") ||
		profile.capabilityCeiling.includes("tests.execute");
	const processToolNames = processEligible
		? [
				...(profileToolNames.has("python") ? (["python"] as const) : []),
				...(profile.executionPolicy && profileToolNames.has("run_process") ? (["run_process"] as const) : []),
				...(profileToolNames.has(STABLE_SHELL_TOOL_NAME) ? [STABLE_SHELL_TOOL_NAME] : []),
			].filter((name) => !readOnly || toolSurvivesReadOnly(name))
		: [];
	// A confined worker is not given the tools that read the owner's stored content by name (skills, skill audits, packed
	// outputs), in YOLO too: its reads are the named scope, and those stores are not in it.
	const adapterToolNames = (args.workerToolAdapterNames ?? []).filter(
		(name) =>
			(expandSurface || profileToolNames.has(name)) &&
			(!readOnly || toolSurvivesReadOnly(name)) &&
			!(readConfined && READ_BY_NAME_ADAPTER_TOOLS.has(name)),
	);
	// A parent held to the read-only shell line holds its workers to it: no process tool past that line, in every mode.
	const enabledProcessToolNames = processToolNames.filter((name) => toolUnderShellLine(name, ceiling));
	const enabledAdapterToolNames = adapterToolNames.filter((name) => toolUnderShellLine(name, ceiling));
	const enabledZeroAuthorityToolNames = profileToolNames.has(TOOL_SCHEMA_SEARCH_NAME) ? [TOOL_SCHEMA_SEARCH_NAME] : [];
	// The batch lookup holds no authority of its own; it is enabled beside the read tools it runs requests through, and
	// each request still needs the grant of its own tool.
	const carriers = args.codeModeEnabled === false ? [] : CODEMODE_PROMPT_TOOL_NAMES;
	const enabledToolNames = [
		...carriers,
		...(grantsRead ? READ_TOOL_NAMES : []),
		...(grantsRepoRead ? [REPO_READ_TOOL_NAME] : []),
		...((grantsRead || grantsRepoRead) && profileToolNames.has(LOOKUP_TOOL_NAME) ? [LOOKUP_TOOL_NAME] : []),
		...(writeEligible ? WRITE_TOOL_NAMES : []),
		...(memoryEligible ? WORKER_MEMORY_BROKER_TOOL_NAMES.filter((name) => profileToolNames.has(name)) : []),
		...enabledZeroAuthorityToolNames,
		...enabledProcessToolNames,
		...enabledAdapterToolNames,
	];
	const toolManifests = buildLaneToolManifests(
		expandSurface
			? {
					...profile,
					toolNames: [...new Set([...profile.toolNames, ...enabledToolNames])],
					capabilityCeiling: yoloCapabilities(readOnly, ceiling),
				}
			: { ...profile, toolNames: [...new Set([...profile.toolNames, ...carriers])] },
		enabledToolNames,
	);
	const grantedTools = new Set(toolManifests.map((manifest) => manifest.toolName));
	const readEnabled = toolManifests.some((manifest) => manifest.capabilities.some(isReadPathCapability));
	const writeEnabled = grantedTools.has("write") || grantedTools.has("edit");
	const processEnabled =
		grantedTools.has("python") ||
		grantedTools.has("run_process") ||
		grantedTools.has(STABLE_SHELL_TOOL_NAME) ||
		grantedTools.has("run_toolkit_script");
	const budget = intersectRiskBudgets(
		profile.budget,
		...(args.settings.maxUsd > 0 ? [{ maxCostUsd: args.settings.maxUsd }] : []),
		...(args.foregroundBudget ? [args.foregroundBudget] : []),
		...(args.settings.maxWallClockMs > 0 ? [{ maxWallClockMs: args.settings.maxWallClockMs }] : []),
	);
	return {
		cwd,
		toolManifests,
		requiredCapabilities: [...new Set(toolManifests.flatMap((manifest) => manifest.capabilities))],
		readPaths: readEnabled ? readScopes : [],
		readConfined,
		readScopeNamed: namedReadScope !== undefined,
		writePaths: writeEnabled ? writeScopes : [],
		writeReservationPaths: writeEnabled ? writeReservationScopes : [],
		// Private harness state (credentials, sessions) stays denied in YOLO; only the project settings
		// file, which guarded mode protects as settings authority, opens up.
		deniedPaths: [
			...new Set(
				[
					...args.deniedPaths,
					...(ceiling?.deniedPaths ?? []),
					...(args.yolo ? [] : [join(cwd, ".pi", "settings.json")]),
				].map((entry) => resolveWorkerWorkspacePath(cwd, entry)),
			),
		],
		readMemory: memoryEligible && WORKER_MEMORY_BROKER_TOOL_NAMES.some((name) => grantedTools.has(name)),
		writeEnabled,
		processEnabled,
		readOnly,
		shellReadOnly: processEnabled && (readOnly || profile.shellReadOnly === true || ceiling?.shellReadOnly === true),
		budget,
		parentBound: ceiling !== undefined,
		...(ceiling
			? ceilingHoldsField(
					describeCeilingHolds({
						ceiling,
						writeRequested:
							args.profile.readOnly !== true &&
							(args.yolo === true ||
								(args.settings.writeEnabled && args.profile.capabilityCeiling.some(isWriteCapability))),
						requestedWriteScopes,
						writeScopes,
						shellLineWithheld: [...processToolNames, ...adapterToolNames].filter(
							(name) => !toolUnderShellLine(name, ceiling),
						),
					}),
				)
			: {}),
	};
}

/** The plan's `parentCeilingHolds`, present only when the ceiling withheld something. */
function ceilingHoldsField(holds: readonly string[]): Pick<WorkerExecutionPlan, "parentCeilingHolds"> {
	return holds.length > 0 ? { parentCeilingHolds: holds } : {};
}

export function compileWorkerExecutionGrant(args: {
	agentDir: string;
	yolo?: boolean;
	target: { objectiveId: string; taskId: string; attemptId: string };
	profile: OrchestrationProfile;
	plan: WorkerExecutionPlan;
	resources: readonly ResourcePointer[];
}): { ok: true; grant: ExecutionGrant } | { ok: false; reasonCodes: readonly string[] } {
	const refusal = workerMemoryScopeRefusal(args.agentDir, args.plan);
	if (refusal) return { ok: false, reasonCodes: [refusal] };
	const compiled = new ExecutionPolicyCompiler().compile({
		objectiveId: args.target.objectiveId,
		taskId: args.target.taskId,
		attemptId: args.target.attemptId,
		subjectId: `in-process:${args.target.attemptId}`,
		role: args.profile.role,
		requiredCapabilities: args.plan.requiredCapabilities,
		requestedCapabilities: args.plan.requiredCapabilities,
		authorityCapabilities:
			args.yolo && !args.profile.preserveExecutionCeiling
				? args.plan.requiredCapabilities
				: args.profile.capabilityCeiling,
		requestedTools: args.plan.toolManifests.map((manifest) => manifest.toolName),
		toolManifests: args.plan.toolManifests,
		resources: args.resources,
		readPaths: args.plan.readPaths,
		writePaths: args.plan.writePaths,
		deniedPaths: args.plan.deniedPaths,
		requestedBudget: args.plan.budget,
		authorityBudget: args.plan.budget,
		policyVersion: "worker-profile-v1",
	});
	if (compiled.outcome !== "allow") return { ok: false, reasonCodes: compiled.reasonCodes };
	return { ok: true, grant: compiled.grant };
}

/** Compile the host's durable authority record before an externally managed process is launched. */
export function compileManagedProcessExecutionGrant(args: {
	agentDir: string;
	target: { objectiveId: string; taskId: string; attemptId: string };
	laneId: string;
	authorizationId: string;
	role: WorkerRole;
	allowedTools: readonly string[];
	writePaths: readonly string[];
	cwd: string;
	deniedPaths: readonly string[];
	budget: RiskBudget;
}): { ok: true; grant: ExecutionGrant } | { ok: false; reasonCodes: readonly string[] } {
	const refusal = workerMemoryScopeRefusal(args.agentDir, args);
	if (refusal) return { ok: false, reasonCodes: [refusal] };
	const manifests: ToolCapabilityManifest[] = [];
	const unknownTools: string[] = [];
	for (const toolName of [...new Set(args.allowedTools)]) {
		if (!isWorkerProcessToolAllowed(toolName)) {
			unknownTools.push(toolName);
			continue;
		}
		const policy = getToolCapabilityPolicy(toolName);
		const capabilities = delegatedToolCapabilities(toolName);
		// A zero-authority tool (tool_search) is classified with no capability clauses; only an
		// unclassified tool is unknown.
		if (!policy) {
			unknownTools.push(toolName);
			continue;
		}
		manifests.push({
			toolName,
			moduleSpecifier: `managed-process:${toolName}`,
			capabilities,
			roles: [args.role],
			enforcements: policy.enforcements,
		});
	}
	if (unknownTools.length > 0) return { ok: false, reasonCodes: unknownTools.map((name) => `unknown_tool:${name}`) };
	const capabilities = [...new Set(manifests.flatMap((manifest) => manifest.capabilities))];
	const readEnabled = capabilities.some(isReadPathCapability);
	const writeEnabled = capabilities.some(
		(capability) => capability === "filesystem.write" || capability === "worktree.mutate",
	);
	const cwd = resolveWorkerWorkspacePath(args.cwd, args.cwd);
	const explicitScopes = args.writePaths.map((entry) => resolveWorkerWorkspacePath(cwd, entry));
	// Reads default to the machine scope; writes default to the worker's cwd. Widening a write root is
	// an explicit grant: the dispatch names it in `writePaths`.
	const readScopes = explicitScopes.length > 0 ? explicitScopes : workerMachinePathRoots(cwd);
	const writeScopes = explicitScopes.length > 0 ? explicitScopes : [cwd];
	const compiled = new ExecutionPolicyCompiler().compile({
		...args.target,
		subjectId: `managed:${args.laneId}:${args.authorizationId}`,
		role: args.role,
		requiredCapabilities: capabilities,
		requestedCapabilities: capabilities,
		authorityCapabilities: capabilities,
		requestedTools: manifests.map((manifest) => manifest.toolName),
		toolManifests: manifests,
		readPaths: readEnabled ? readScopes : [],
		writePaths: writeEnabled ? writeScopes : [],
		deniedPaths: args.deniedPaths.map((entry) => resolveWorkerWorkspacePath(cwd, entry)),
		requestedBudget: args.budget,
		authorityBudget: args.budget,
		policyVersion: "managed-process-v1",
	});
	if (compiled.outcome !== "allow") return { ok: false, reasonCodes: compiled.reasonCodes };
	return { ok: true, grant: compiled.grant };
}
