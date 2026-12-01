import { TOOL_SCHEMA_SEARCH_NAME } from "@caupulican/pi-ai";
import type { HarnessCapability } from "./capability-contract.ts";
import { CHANNEL_REPLY_TOOL_NAME } from "./channels/channel-tool-names.ts";
import { BOT_TOOL_NAME } from "./delegation/bot-creation.ts";
import { BOT_MESSAGE_TOOL_NAME } from "./delegation/bot-message-contract.ts";
import { TASK_EVENTS_TOOL_NAME } from "./events/host-event-tool-names.ts";
import { GOAL_LIFECYCLE_TOOL_NAMES } from "./goals/goal-tool-names.ts";
import { KNOWLEDGE_TOOL_NAME } from "./memory/knowledge-tool.ts";
import {
	CONTINUOUS_CHAT_DATE_TOOL_NAME,
	CONTINUOUS_CHAT_ZOOM_TOOL_NAME,
	isRootMemoryReadAction,
	ROOT_MEMORY_TOOL_NAME,
	WORKER_MEMORY_READ_TOOL_NAME,
} from "./memory/worker-memory-tools.ts";
import type { CapabilityEnforcementKind, OrchestrationProfile } from "./orchestration/contracts.ts";
import { PROACTIVITY_TOOL_NAME } from "./proactivity/proactivity-tool.ts";
import { ROUTINE_TOOL_NAME, TASK_WATCH_TOOL_NAME, WATCH_TOOL_NAME } from "./routines/routine-tool-names.ts";
import { SYSTEM_ONE_TOOL_NAME } from "./system-one/tool-names.ts";
import { ASSIGN_TOOL_NAME } from "./tools/assign-tool-name.ts";
import { BOT_MAIL_TOOL_NAME } from "./tools/bot-mail-tool-name.ts";
import { LOOKUP_TOOL_NAME } from "./tools/lookup-tool-name.ts";
import { PLAN_TOOL_NAME } from "./tools/plan-tool-name.ts";

export interface ToolCapabilityPolicy {
	/** AND across clauses; OR across the capability alternatives inside one clause. */
	capabilityClauses: readonly (readonly HarnessCapability[])[];
	enforcements: readonly CapabilityEnforcementKind[];
}

export type ToolPathAccess = "none" | "read" | "write";

const READ_PATH_CAPABILITIES: ReadonlySet<HarnessCapability> = new Set([
	"filesystem.read",
	"worktree.read",
	"repo.read",
	"skill.read",
	"source.read",
]);
const WRITE_PATH_CAPABILITIES: ReadonlySet<HarnessCapability> = new Set([
	"filesystem.write",
	"worktree.mutate",
	"skill.write",
	"source.write",
]);

function policy(
	capabilityClauses: readonly (readonly HarnessCapability[])[],
	enforcements: CapabilityEnforcementKind | readonly CapabilityEnforcementKind[],
): ToolCapabilityPolicy {
	return Object.freeze({
		capabilityClauses: Object.freeze(capabilityClauses.map((clause) => Object.freeze([...clause]))),
		enforcements: Object.freeze(typeof enforcements === "string" ? [enforcements] : [...enforcements]),
	});
}

const READ_POLICY = policy([["filesystem.read", "worktree.read"]], "path-scope");
const WRITE_POLICY = policy([["filesystem.write", "worktree.mutate"]], "path-scope");
const PROCESS_POLICY = policy([["process.exec", "tests.execute"]], "process-launcher");
const NETWORK_POLICY = policy([["network.http", "service.mcp"]], "service-proxy");
const DELEGATE_POLICY = policy([["workflow.delegate"]], "control-plane");
const TOOL_SCHEMA_SEARCH_POLICY = policy([], "control-plane");

const TOOL_CAPABILITY_POLICIES = new Map<string, ToolCapabilityPolicy>([
	...["read", "ls", "grep", "find"].map((toolName) => [toolName, READ_POLICY] as const),
	// Bounded read-only git remains available even when a caller uses no shell.
	["repo_read", policy([["repo.read"]], "path-scope")],
	// The batch lookup holds no authority of its own: each request is admitted as its equivalent `read`, `repo_read`
	// or `grep` call, under that tool's capability and path scope.
	[LOOKUP_TOOL_NAME, policy([], "control-plane")],
	...["write", "edit", "edit-diff"].map((toolName) => [toolName, WRITE_POLICY] as const),
	...["bash", "python", "powershell", "shell", "run_toolkit_script", "run_process"].map(
		(toolName) => [toolName, PROCESS_POLICY] as const,
	),
	...["fetch", "web_search"].map((toolName) => [toolName, NETWORK_POLICY] as const),
	["webfetch", policy([["network.http"]], "service-proxy")],
	[SYSTEM_ONE_TOOL_NAME, policy([["semantic.judge"]], "service-proxy")],
	["peer", policy([["workflow.delegate"]], ["service-proxy", "control-plane"])],
	["search", TOOL_SCHEMA_SEARCH_POLICY],
	["execute", policy([], "control-plane")],
	[TOOL_SCHEMA_SEARCH_NAME, TOOL_SCHEMA_SEARCH_POLICY],
	[
		"image_generate",
		policy([["network.http"], ["credentials.use"], ["filesystem.read"]], ["service-proxy", "path-scope"]),
	],
	// `skill` reads and loads by default; its `repair` action rewrites a skill file and requires
	// skill.write (toolCapabilityRequirementClauses resolves the action).
	["skill", policy([["skill.read"]], "path-scope")],
	["skill_audit", policy([["skill.read"]], "path-scope")],
	// Pure analysis: validates a draft against the existing skills and proposes a path; writes nothing.
	["skillify", policy([["skill.read"]], "path-scope")],
	// Executes the draft's factory with host privileges in a throwaway runtime, so it keeps write authority.
	["extensionify", policy([["source.write"]], "path-scope")],
	["runtime_update", policy([["source.write"], ["process.exec"]], "control-plane")],
	["goal", policy([["memory.mutate", "memory.query"]], "memory-broker")],
	[GOAL_LIFECYCLE_TOOL_NAMES[0], policy([["memory.mutate"]], "memory-broker")],
	[GOAL_LIFECYCLE_TOOL_NAMES[1], policy([["memory.query"]], "memory-broker")],
	[GOAL_LIFECYCLE_TOOL_NAMES[2], policy([["memory.mutate"]], "memory-broker")],
	[ROOT_MEMORY_TOOL_NAME, policy([["memory.mutate", "memory.query"]], "memory-broker")],
	[KNOWLEDGE_TOOL_NAME, policy([["memory.query", "memory.mutate"]], "memory-broker")],
	[WORKER_MEMORY_READ_TOOL_NAME, policy([["memory.query"]], "memory-broker")],
	[CONTINUOUS_CHAT_ZOOM_TOOL_NAME, policy([["memory.query"]], "memory-broker")],
	[CONTINUOUS_CHAT_DATE_TOOL_NAME, policy([["memory.query"]], "memory-broker")],
	["secret_store", policy([["credentials.use"]], ["service-proxy", "path-scope"])],
	["delegate", DELEGATE_POLICY],
	// An admitted worker may inspect or narrow its own task's subscriptions; it gains no new authority.
	[TASK_EVENTS_TOOL_NAME, policy([], "control-plane")],
	// A worker's own wait: one-shot, bounded, on a condition its tools could check; it cancels only a watch it armed and
	// reads and changes no other routine.
	[TASK_WATCH_TOOL_NAME, policy([["workflow.plan"]], "control-plane")],
	["model_fitness", policy([["research.execute"]], "control-plane")],
	["task_steps", policy([["workflow.plan", "memory.mutate"]], "control-plane")],
	["task_directory", policy([["workflow.plan", "memory.mutate"]], "control-plane")],
	["pipeline", policy([["workflow.plan"], ["filesystem.write", "worktree.mutate"]], ["control-plane", "path-scope"])],
	["tool_task", policy([["process.exec", "workflow.delegate"]], "control-plane")],
	["worktree_sync", policy([["worktree.mutate", "filesystem.write"]], "path-scope")],
	["ask_question", policy([["workflow.plan", "memory.query"]], "control-plane")],
	["self_compact", policy([["workflow.plan"]], "control-plane")],
	[PROACTIVITY_TOOL_NAME, policy([["settings.read", "settings.write"]], "control-plane")],
	[ROUTINE_TOOL_NAME, policy([["workflow.plan"]], "control-plane")],
	// The session's own wait: one-shot, bounded, on a condition its tools could check; it reads and changes no routine.
	[WATCH_TOOL_NAME, policy([["workflow.plan"]], "control-plane")],
	[BOT_TOOL_NAME, policy([["workflow.delegate"]], "control-plane")],
	[ASSIGN_TOOL_NAME, policy([["workflow.delegate"]], "control-plane")],
	[PLAN_TOOL_NAME, policy([["workflow.delegate"]], "control-plane")],
	[CHANNEL_REPLY_TOOL_NAME, policy([["workflow.message"]], "control-plane")],
	["artifact_retrieve", policy([["filesystem.read"]], "path-scope")],
	["decision_ledger_read", policy([["memory.query"]], "memory-broker")],
	["context_scout", policy([["filesystem.read"]], "path-scope")],
	["pi_collaboration", policy([["process.exec"], ["workflow.delegate"]], "process-launcher")],
	["list_peers", policy([["workflow.delegate"]], "control-plane")],
	["agent_send", policy([["workflow.delegate"]], "control-plane")],
	[BOT_MESSAGE_TOOL_NAME, policy([["workflow.message"]], "control-plane")],
	// A bot's own session mails another bot's session; the words carry no owner's authority.
	[BOT_MAIL_TOOL_NAME, policy([["workflow.message"]], "control-plane")],
	["improvement_loop", policy([["process.exec", "tests.execute"]], "process-launcher")],
	["task_automation", policy([["process.exec", "tests.execute"]], "process-launcher")],
]);

const NON_CANONICAL_POLICY_TOOL_NAMES: ReadonlySet<string> = new Set(["edit-diff", "powershell", "shell"]);

/** Model-facing runtime tools whose authority is owned by this policy catalogue. Platform aliases
 * and the internal managed-process adapter stay out of child CLI profiles. */
export const POLICY_OWNED_RUNTIME_TOOL_NAMES: readonly string[] = Object.freeze(
	[...TOOL_CAPABILITY_POLICIES.keys()].filter((toolName) => !NON_CANONICAL_POLICY_TOOL_NAMES.has(toolName)),
);

/**
 * The classification of an extension tool a worker launch profile granted to this worker PROCESS. The harness
 * does not know what the extension's code opens, so it is classified conservatively as filesystem authority
 * governed by the path envelopes: every path-looking argument is checked as a write (the clause lists write
 * first, so an envelope holding either filesystem capability, including the write-only default-scope and
 * harness-protection envelopes, selects it and applies). A tool whose arguments carry no path is unaffected.
 */
const GRANTED_EXTENSION_TOOL_POLICY = policy([["filesystem.write", "filesystem.read"]], "path-scope");

/**
 * Granted extension tools registered at worker startup. Process-local and worker-only (written by
 * {@link registerGrantedExtensionToolPolicies}); it never shadows the catalogue above, which stays the sole
 * owner of builtin classifications.
 */
const GRANTED_EXTENSION_TOOL_POLICIES = new Map<string, ToolCapabilityPolicy>();

/**
 * Classify the extension tools a worker process was granted. A name the catalogue already classifies is a
 * defect (a grant can never carry builtin authority) and throws; the caller does not start with that grant.
 */
export function registerGrantedExtensionToolPolicies(toolNames: Iterable<string>): void {
	for (const toolName of toolNames) {
		const name = toolName.toLowerCase();
		if (TOOL_CAPABILITY_POLICIES.has(name)) {
			throw new Error(`Extension tool grant '${toolName}' names a capability-catalogued tool.`);
		}
		GRANTED_EXTENSION_TOOL_POLICIES.set(name, GRANTED_EXTENSION_TOOL_POLICY);
	}
}

/** Whether `toolName` is an extension tool this worker process was granted (registered, never catalogued). */
export function isGrantedExtensionToolName(toolName: string): boolean {
	return GRANTED_EXTENSION_TOOL_POLICIES.has(toolName.toLowerCase());
}

/** Whether the harness catalogue itself classifies `toolName` (granted extension tools are not catalogued). */
export function hasCataloguedToolCapabilityPolicy(toolName: string): boolean {
	return TOOL_CAPABILITY_POLICIES.has(toolName.toLowerCase());
}

export function getToolCapabilityPolicy(toolName: string): ToolCapabilityPolicy | undefined {
	const name = toolName.toLowerCase();
	return TOOL_CAPABILITY_POLICIES.get(name) ?? GRANTED_EXTENSION_TOOL_POLICIES.get(name);
}

export function hasToolCapabilityPolicy(toolName: string): boolean {
	return getToolCapabilityPolicy(toolName) !== undefined;
}

/**
 * Whether a capability survives a `readOnly` worker grant. Process execution survives for the
 * host-provided shell, whose commands must then be read-only (see {@link toolSurvivesReadOnly});
 * write, network, and delegation grants are removed.
 */
export function capabilitySurvivesReadOnly(capability: HarnessCapability): boolean {
	return (
		resolveCapabilityPathAccess([capability]) === "read" ||
		capability === "process.exec" ||
		capability === "memory.query" ||
		capability === "semantic.judge" ||
		capability === "workflow.message" ||
		capability === "settings.read"
	);
}

/**
 * Whether a tool can still be granted once `readOnly` has narrowed the capability set: every
 * conjunctive clause must keep at least one surviving alternative. Unknown tools are reported as
 * excluded so a caller never claims a grant this policy cannot back.
 */
/**
 * The process tools a `readOnly` lane keeps: a shell whose command text the read/write line can judge
 * (`readOnlyShellViolation`). Interpreters and scripts cannot be judged from their arguments.
 */
export const READ_ONLY_SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(["bash", "powershell", "shell"]);

export function toolSurvivesReadOnly(toolName: string): boolean {
	const policy = getToolCapabilityPolicy(toolName);
	if (!policy) return false;
	// The harness cannot judge what a granted extension's code writes, so a read-only lane never keeps it.
	if (isGrantedExtensionToolName(toolName)) return false;
	if (policy === PROCESS_POLICY && !READ_ONLY_SHELL_TOOL_NAMES.has(toolName.toLowerCase())) return false;
	return policy.capabilityClauses.every((clause) => clause.some(capabilitySurvivesReadOnly));
}

/** Split a tool list into what a `readOnly` grant keeps and what it silently drops. */
export function partitionToolsForReadOnly(toolNames: readonly string[]): { kept: string[]; excluded: string[] } {
	const kept: string[] = [];
	const excluded: string[] = [];
	for (const toolName of toolNames) (toolSurvivesReadOnly(toolName) ? kept : excluded).push(toolName);
	return { kept, excluded };
}

export function toolUsesPathScope(toolName: string): boolean {
	return getToolCapabilityPolicy(toolName)?.enforcements.includes("path-scope") ?? false;
}

/** Whether a routine tool call's schedule is a watch (an event routine on the watch source). */
function argsSaveWatchSchedule(args: unknown): boolean {
	const schedule =
		args && typeof args === "object" && "schedule" in args ? (args as { schedule: unknown }).schedule : undefined;
	return (
		typeof schedule === "object" &&
		schedule !== null &&
		"kind" in schedule &&
		schedule.kind === "event" &&
		"source" in schedule &&
		schedule.source === "watch"
	);
}

/**
 * What a routine's owner read in its store about the routine a call names: whether that routine, at the revision the
 * call expects, runs workers. A missing, foreign, changed or unreadable target reads as running them.
 */
export interface RoutineCallFacts {
	readonly tool: typeof ROUTINE_TOOL_NAME;
	readonly targetRunsWorkers: boolean;
}

/**
 * Facts about one call's target that its arguments only name, resolved by the tool's owner from its own store before any
 * gate. Host-internal: only the root-only lane tools resolve them (`BackgroundLaneController.toolCallFacts`, by tool
 * name), never an extension. Every reader of a call's requirement takes the same facts, so the gate, its approval
 * description and the observation policy decide alike; absent facts keep the strictest requirement.
 */
export type ToolCallFacts = RoutineCallFacts;

export function toolCapabilityRequirementClauses(
	toolName: string,
	args?: unknown,
	facts?: ToolCallFacts,
): readonly (readonly HarnessCapability[])[] {
	const name = toolName.toLowerCase();
	if (name === ROUTINE_TOOL_NAME && args !== undefined) {
		const action =
			args && typeof args === "object" && "action" in args ? (args as { action: unknown }).action : undefined;
		// A watch runs no worker: its firing wakes the agent that armed it, so saving or resuming one is planning, not
		// delegation. Only the store knows what a resumed routine is, so resume relaxes on its owner's facts alone.
		const savesWatch = (action === "create" || action === "update") && argsSaveWatchSchedule(args);
		const resumesWatch = action === "resume" && facts?.tool === ROUTINE_TOOL_NAME && !facts.targetRunsWorkers;
		return action === "list" ||
			action === "get" ||
			action === "pause" ||
			action === "delete" ||
			savesWatch ||
			resumesWatch
			? [["workflow.plan"]]
			: [["workflow.plan"], ["workflow.delegate"]];
	}
	if (name === PROACTIVITY_TOOL_NAME && args !== undefined) {
		const action =
			args && typeof args === "object" && "action" in args ? (args as { action: unknown }).action : undefined;
		return action === "view" ? [["settings.read"]] : [["settings.write"]];
	}
	if (name === KNOWLEDGE_TOOL_NAME && args !== undefined) {
		const action =
			args && typeof args === "object" && "action" in args ? (args as { action: unknown }).action : undefined;
		return action === "search" || action === "read" || action === "history" || action === "evidence"
			? [["memory.query"]]
			: [["memory.mutate"]];
	}
	if (name === "peer" && args && typeof args === "object" && !Array.isArray(args)) {
		const record = args as Record<string, unknown>;
		const review = record.review;
		if (
			record.action === "resolve" ||
			(record.action === "review" &&
				review &&
				typeof review === "object" &&
				"selection" in review &&
				review.selection === "stronger")
		) {
			return [["workflow.delegate"], ["semantic.judge"]];
		}
	}
	if (name === ROOT_MEMORY_TOOL_NAME && args !== undefined) {
		const record =
			args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : undefined;
		const isUnambiguousQuery =
			record !== undefined &&
			typeof record.query === "string" &&
			Object.keys(record).every((key) => key === "query");
		// list inspects current memory and history recall reads captured conversation evidence; both return
		// before any write path in the memory tool. Every action the history-only (ICM) `memory` tool admits
		// is a history action, so that tool is never classified as mutating.
		const isRead = isRootMemoryReadAction(record?.action);
		return isUnambiguousQuery || isRead ? [["memory.query"]] : [["memory.mutate"]];
	}
	if (name === "goal" && args !== undefined) {
		const action =
			args && typeof args === "object" && !Array.isArray(args) && "action" in args
				? (args as { action: unknown }).action
				: undefined;
		return action === "get" ? [["memory.query"]] : [["memory.mutate"]];
	}
	if (name === "skill" && args !== undefined) {
		const action =
			args && typeof args === "object" && !Array.isArray(args) && "action" in args
				? (args as { action: unknown }).action
				: undefined;
		return action === "repair" ? [["skill.write"]] : [["skill.read"]];
	}
	if (name === SYSTEM_ONE_TOOL_NAME && args && typeof args === "object" && !Array.isArray(args)) {
		// Locate reads repository excerpts before judging them, so it needs read authority as well.
		if ((args as { action?: unknown }).action === "locate")
			return [["semantic.judge"], ["filesystem.read", "worktree.read"]];
	}
	if (name === "pipeline") {
		const action =
			args && typeof args === "object" && "action" in args ? (args as { action: unknown }).action : undefined;
		if (action === "list" || action === "status") {
			return [["workflow.plan", "filesystem.read"]];
		}
		return [["workflow.plan"], ["filesystem.write", "worktree.mutate"]];
	}
	const itemPolicy = getToolCapabilityPolicy(name);
	if (!itemPolicy) return [];
	return itemPolicy.capabilityClauses;
}

export function requiredEnvelopeCapabilities(
	toolName: string,
	args?: unknown,
	facts?: ToolCallFacts,
): readonly HarnessCapability[] {
	const clauses = toolCapabilityRequirementClauses(toolName, args, facts);
	return clauses.map((clause) => clause[0]).filter((c): c is HarnessCapability => c !== undefined);
}

export function formatToolCapabilityRequirement(toolName: string, args?: unknown, facts?: ToolCallFacts): string {
	return toolCapabilityRequirementClauses(toolName, args, facts)
		.map((clause) => (clause.length === 1 ? clause[0] : `(${clause.join(" or ")})`))
		.filter((clause): clause is string => clause !== undefined)
		.join(" and ");
}

export function envelopeHasToolCapability(
	capabilities: readonly HarnessCapability[],
	toolName: string,
	args?: unknown,
	facts?: ToolCallFacts,
): boolean {
	return resolveToolCallCapabilities(capabilities, toolName, args, facts) !== undefined;
}

/** Resolve the exact alternative selected from every conjunctive clause for one invocation. */
export function resolveToolCallCapabilities(
	capabilities: readonly HarnessCapability[],
	toolName: string,
	args?: unknown,
	facts?: ToolCallFacts,
): readonly HarnessCapability[] | undefined {
	if (!getToolCapabilityPolicy(toolName)) return undefined;
	const clauses = toolCapabilityRequirementClauses(toolName, args, facts);
	if (clauses.length === 0) return [];
	const resolved: HarnessCapability[] = [];
	for (const clause of clauses) {
		const match = clause.find((capability) => capabilities.includes(capability));
		if (!match) return undefined;
		resolved.push(match);
	}
	return resolved;
}

export function resolveCapabilityPathAccess(
	capabilities: readonly HarnessCapability[],
): Exclude<ToolPathAccess, "none"> | undefined {
	if (capabilities.some((capability) => WRITE_PATH_CAPABILITIES.has(capability))) return "write";
	if (capabilities.some((capability) => READ_PATH_CAPABILITIES.has(capability))) return "read";
	return undefined;
}

/** Resolve whether one authorized invocation exposes caller-controlled paths to a scoped boundary. */
export function resolveToolCallPathAccess(
	capabilities: readonly HarnessCapability[],
	toolName: string,
	args?: unknown,
	facts?: ToolCallFacts,
): ToolPathAccess {
	const policy = getToolCapabilityPolicy(toolName);
	if (!policy?.enforcements.includes("path-scope")) return "none";
	const selected = resolveToolCallCapabilities(capabilities, toolName, args, facts);
	if (!selected) return "none";
	const name = toolName.toLowerCase();
	// These tools accept identifiers or natural-language queries, not filesystem paths. Their
	// fixed stores are owned by the tool, while context_scout gates each concrete child read.
	if (name === "artifact_retrieve" || name === "context_scout") return "none";
	if (name === "pipeline" && selected.includes("workflow.plan") && selected.length === 1) return "none";
	if (name === "secret_store") {
		const action =
			args && typeof args === "object" && !Array.isArray(args) && "action" in args
				? (args as { action: unknown }).action
				: undefined;
		return action === "migrate" || action === "discover" ? "read" : "none";
	}
	return resolveCapabilityPathAccess(selected) ?? "none";
}

export function resolveProfileToolCapabilities(
	profile: Pick<OrchestrationProfile, "capabilityCeiling">,
	toolName: string,
): readonly HarnessCapability[] | undefined {
	if (!getToolCapabilityPolicy(toolName)) return undefined;
	const clauses = toolCapabilityRequirementClauses(toolName);
	if (clauses.length === 0) return [];
	const resolved: HarnessCapability[] = [];
	for (const clause of clauses) {
		const match = clause.find((capability) => profile.capabilityCeiling.includes(capability));
		if (!match) return undefined;
		resolved.push(match);
	}
	return resolved;
}

export function describeToolCapabilityAuthority(toolName: string): string {
	switch (getToolCapabilityPolicy(toolName)?.capabilityClauses[0]?.[0]) {
		case "filesystem.read":
		case "worktree.read":
		case "repo.read":
			return "read";
		case "filesystem.write":
		case "worktree.mutate":
			return "write";
		case "process.exec":
		case "tests.execute":
			return "process";
		case "network.http":
		case "service.mcp":
			return "network";
		case "memory.query":
		case "memory.mutate":
			return "memory";
		case "semantic.judge":
			return "judgment";
		case "workflow.delegate":
			return "delegation";
		case "workflow.message":
			return "messaging";
		case "skill.read":
		case "skill.write":
			return "skill";
		case "source.read":
		case "source.write":
			return "source";
		case "research.execute":
			return "research";
		case "settings.read":
		case "settings.write":
			return "settings";
		case "publish.execute":
			return "publish";
		case "credentials.use":
			return "authentication";
		default:
			return "capability";
	}
}
