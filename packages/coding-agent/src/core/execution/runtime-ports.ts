/**
 * Layer 3 dependency-inversion ports for L6 session creation and L5 tool-surface adapters.
 * Zero imports from L4, L5, or L6 so L3/L4 modules never import upward.
 * Concrete implementations are registered by L5 origin modules and L6 `core/sdk.ts` bootstrap.
 */

import type { TSchema } from "typebox";
import { Type } from "typebox";
import type { WorkerClaim } from "../../kernel/autonomy-contracts.ts";
import type { SessionManager } from "../../kernel/node.ts";
import type {
	GoalToolEvidenceResolution,
	GoalUserEvidenceResolution,
} from "../../kernel/tool-contracts/tool-helper-contracts.ts";

export { DEFAULT_BOUNDED_SKILL_AUDIT_LIMITS } from "../../kernel/tool-contracts/tool-helper-contracts.ts";

import type { TransientRecordPayload } from "../../kernel/transient-records.ts";
import type { AgentTool } from "../../kernel/types.ts";
import type { VerificationObligationTracker } from "../../kernel/verification-obligations.ts";
import type { TaskAutomationController } from "../automation/task-automation-controller.ts";
import type { LaneRecord } from "../autonomy/lane-tracker.ts";
import type { BotToolPort } from "../bots/bot-creation.ts";
import type { BotMailPort } from "../bots/bot-mail.ts";
import type { CodeModeSourceTool } from "../codemode/catalog.ts";
import type { Skill } from "../context/skills.ts";
import {
	type HostEventSubscriptionInput,
	MAX_HOST_EVENT_SUBSCRIPTIONS_PER_TASK,
	parseHostEventSubscriptions,
} from "../events/host-event-contract.ts";
import {
	type HostEventControlPort,
	type HostEventControlScope,
	MAX_HOST_EVENT_PAGE_ITEMS,
} from "../events/host-event-control.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import type { GoalFileEvidenceResolution } from "../goals/file-evidence.ts";
import type { GoalCompletionSources } from "../goals/goal-completion-admission.ts";
import type { GoalState } from "../goals/goal-state.ts";
import { MAX_ORCHESTRATION_IDENTIFIER_LENGTH } from "../orchestration/contracts.ts";
import type {
	AwayResourcesResultPort,
	AwayResourcesRole,
	DefaultResourceLoaderOptionsPort,
	GoalLoopControllerDeps,
	GoalLoopControllerPort,
	IsolatedCompletionRunner,
	IsolatedTextCompletionOptions,
	IsolatedTextCompletionResult,
	ReloadableResourceLoaderPort,
	SessionTurnTimeBound,
	SessionTurnTimeBoundHost,
	SupervisionWiringDeps,
} from "../orchestration/session-contracts.ts";
import type { PipelineRun } from "../pipelines/index.ts";
import type { PlanExecutorPort } from "../plan/plan-executor-port.ts";
import { wrapUntrustedText } from "../security/untrusted-boundary.ts";
import type { WorkerSupervisionCoordinator } from "../supervision/worker-supervision-coordinator.ts";
import type { VerificationCoordinator } from "../system-one/verification-coordinator.ts";
import type { TimerPort } from "../util/timer-port.ts";
import type { SteerDecision, WaitStatusEvent } from "../util/wait.ts";

export type { GoalToolEvidenceResolution, GoalUserEvidenceResolution };

/* ── Goal completion host slice (replaces L3 -> L6 `RuntimeBuilderDeps` import) ── */

export interface GoalCompletionHostDeps {
	getWorkerLaneRecords(): readonly LaneRecord[];
	getVerificationTracker(): Pick<VerificationObligationTracker, "getActiveIds" | "isBackgroundResultSuperseded">;
	getTaskStepsStateSnapshot: () => import("../tasks/task-state.ts").TaskStepsState | undefined;
	getBackgroundToolTasks: NonNullable<GoalCompletionSources["getBackgroundToolTasks"]>;
	getPipelineRunSnapshot: () => PipelineRun | undefined;
	getSystemOneController?(): { verification: Pick<VerificationCoordinator, "status"> } | undefined;
}

/* ── Goal evidence resolution slice (replaces L3 -> L5 `core/tools/goal.ts` import) ── */

export interface GoalEvidenceResolverDeps {
	cwd?: () => string;
	resolveFileEvidence?: (uri: string, signal?: AbortSignal) => Promise<GoalFileEvidenceResolution>;
	resolveUserEvidence?: (summary: string, uri?: string) => GoalUserEvidenceResolution;
	resolveToolEvidence?: (uri: string, kind: "tool" | "test") => GoalToolEvidenceResolution;
	getLaneRecords?: GoalCompletionSources["getLaneRecords"];
	getWorkerClaimSnapshots?: () => readonly Pick<
		WorkerClaim,
		"requestId" | "status" | "parentReviewRequired" | "parentReviewedAt" | "hostVerdict"
	>[];
}

/* ── Skill broker & audit contracts (replaces L3/L4 -> L5 `skill.ts` / `skill-audit.ts` imports) ── */

export interface SkillHeaderShape {
	readonly name: string;
	readonly description: string;
}

export interface SkillSearchResultShape {
	readonly candidates: readonly SkillHeaderShape[];
	readonly ranking?: "exact" | "format" | "intent" | "semantic" | "lexical";
	readonly semantic?: "reused" | "uncertain" | "unavailable";
	readonly ambiguous?: true;
}

export interface SkillPromptSectionShape {
	readonly name: string;
	readonly section: string;
	readonly recordId?: string;
	readonly discovery?: { readonly sourceId: string; readonly order: number; readonly digest: string };
}

export type SkillReadResultShape =
	| { ok: true; name: string; description: string; body: string }
	| {
			ok: false;
			reason: "not_found" | "body_too_large" | "invalid_body" | "read_failed" | "excluded" | "project_context_off";
			message: string;
	  };

export interface ReadOnlySkillBroker {
	search(query: string, signal?: AbortSignal): SkillSearchResultShape | Promise<SkillSearchResultShape>;
	readonly headers?: {
		previewSkillHeaders(
			inventory?: readonly Skill[],
			isEligible?: (skill: Skill) => boolean,
		): readonly SkillPromptSectionShape[];
		restoreSkillHeaders(
			readRecord: (id: string) =>
				| {
						readonly content: string | undefined;
						readonly record: TransientRecordPayload | undefined;
				  }
				| undefined,
		): void;
	};
	read(name: string): SkillReadResultShape;
}

export interface SkillAuditToolOptions {
	/** Host-owned metadata source. Omitted uses the foreground global discovery path. */
	getSkills?: () => readonly Skill[];
	/** Redacts host paths in the structured report before they can reach a worker. */
	redactPath?: (path: string) => string;
	/** Optional host-enforced bounds used by worker adapters; foreground callers remain unbounded. */
	maxSkills?: number;
	maxComparisonPairs?: number;
	maxDraftFieldChars?: number;
}

export interface SkillAuditRunOptions {
	signal?: AbortSignal;
	/** Maximum number of host-provided skills considered by a bounded worker audit. */
	maxSkills?: number;
	/** Maximum number of pair comparisons performed by a bounded worker audit. */
	maxComparisonPairs?: number;
	/** Maximum characters accepted in each draft field before any discovery or comparison work. */
	maxDraftFieldChars?: number;
}

export interface SkillSummary {
	name: string;
	description: string;
	path: string;
	scope: string;
	keywords: string[];
}

export interface SkillAuditReport {
	generatedAt: string;
	skills: SkillSummary[];
	nearDuplicates: Array<{ a: string; b: string; similarity: number; reason: string }>;
	compartmentWarnings: Array<{ skill: string; path: string; reason: string }>;
	nameCollisions: Array<{ name: string; paths: string[] }>;
	truncated?: boolean;
	recommendations?: string[];
}

/* ── CodeMode tool options & nested-call port types ── */

export interface CodeModeExecuteToolOptions {
	readonly getTools: () => readonly CodeModeSourceTool[];
	readonly getHost?: () =>
		| import("../../kernel/tool-contracts/nested-tool-call-contracts.ts").NestedCallHost
		| undefined;
	readonly pureSurface?: boolean;
	readonly getCwd?: () => string;
}

/* ── L6 `createAgentSession` / `openAgentSession` factory port ── */

export interface AgentSessionFactoryPort<TOptions = Record<string, unknown>, TResult = { session: unknown }> {
	createAgentSession(options?: TOptions): Promise<TResult>;
	openAgentSession(options: TOptions, mode: "prepared"): Promise<TResult>;
}

let registeredSessionFactory: AgentSessionFactoryPort<never, unknown> | undefined;

export function registerAgentSessionFactory<TOptions, TResult>(
	factory: AgentSessionFactoryPort<TOptions, TResult>,
): void {
	registeredSessionFactory = factory as unknown as AgentSessionFactoryPort<never, unknown>;
}

function requireAgentSessionFactory(): AgentSessionFactoryPort<unknown, unknown> {
	if (!registeredSessionFactory) {
		throw new Error(
			"AgentSessionFactoryPort is not registered. Import core/sdk.ts or call registerAgentSessionFactory() from composition bootstrap.",
		);
	}
	return registeredSessionFactory as unknown as AgentSessionFactoryPort<unknown, unknown>;
}

export function createAgentSessionViaPort<TOptions = Record<string, unknown>, TResult = { session: unknown }>(
	options?: TOptions,
): Promise<TResult> {
	return requireAgentSessionFactory().createAgentSession(options) as Promise<TResult>;
}

export function openAgentSessionViaPort<TOptions = Record<string, unknown>, TResult = { session: unknown }>(
	options: TOptions,
	mode: "prepared",
): Promise<TResult> {
	return requireAgentSessionFactory().openAgentSession(options, mode) as Promise<TResult>;
}

/* ── L5 tool-surface adapter ports (registered by L5 modules & L6 `sdk.ts`) ── */

export interface TaskAutomationInput {
	action: "status" | "spec" | "validate" | "run" | "bind";
	name?: string;
	stepId?: string;
	operationIdentity?: string;
	description?: string;
	runner?: "bash" | "powershell" | "uv";
	path?: string;
	args?: Record<string, unknown>;
	danger?: boolean;
	background?: boolean;
	[key: string]: unknown;
}

// ToolDefinition callbacks are contravariant in parameter/details types; registry ports store heterogeneous defs.
type AnyToolDefinition = ToolDefinition<any, any>;

export interface ToolSurfaceAdapters {
	createTaskAutomationToolDefinition?: (controller: TaskAutomationController) => AnyToolDefinition;
	createBotMailToolDefinition?: (
		port: BotMailPort,
		resolveInvocation: (toolCallId: string, toolName: string) => string | undefined,
	) => AnyToolDefinition;
	createBotToolDefinition?: (port: BotToolPort) => AnyToolDefinition;
	createCodeModeExecuteToolDefinition?: (options: CodeModeExecuteToolOptions) => AnyToolDefinition;
	createCodeModeSearchToolDefinition?: (getTools: () => readonly CodeModeSourceTool[]) => AnyToolDefinition;
	createPlanToolDefinition?: (getPort: () => PlanExecutorPort | undefined) => AnyToolDefinition;
	wrapToolDefinition?: <TParameters extends TSchema, TDetails = unknown>(
		definition: ToolDefinition<TParameters, TDetails>,
		ctxFactory?: () => ExtensionContext,
	) => AgentTool<TParameters, TDetails>;
	runSkillAudit?: (
		cwd: string,
		draftSkill?: { name?: string; description?: string; body?: string },
		providedSkills?: readonly Skill[],
		redactPath?: (path: string) => string,
		runOptions?: SkillAuditRunOptions,
	) => SkillAuditReport;
	startNestedCall?: (
		host: import("../../kernel/tool-contracts/nested-tool-call-contracts.ts").NestedCallHost,
		parentToolCallId: string,
		callId: string,
		toolName: string,
		rawArgs: Record<string, unknown>,
		signal?: AbortSignal,
	) => Promise<unknown>;
}

const registeredToolAdapters: ToolSurfaceAdapters = {};

export function registerToolSurfaceAdapters(adapters: Partial<ToolSurfaceAdapters>): void {
	Object.assign(registeredToolAdapters, adapters);
}

function requireToolAdapter<K extends keyof ToolSurfaceAdapters>(key: K): NonNullable<ToolSurfaceAdapters[K]> {
	const adapter = registeredToolAdapters[key];
	if (!adapter) {
		throw new Error(
			`ToolSurfaceAdapters.${String(key)} is not registered. Import core/sdk.ts or the owning L5 tool module from composition bootstrap.`,
		);
	}
	return adapter as NonNullable<ToolSurfaceAdapters[K]>;
}

export function createTaskAutomationToolDefinitionViaPort(controller: TaskAutomationController): ToolDefinition {
	return requireToolAdapter("createTaskAutomationToolDefinition")(controller);
}

export function createBotMailToolDefinitionViaPort(
	port: BotMailPort,
	resolveInvocation: (toolCallId: string, toolName: string) => string | undefined,
): ToolDefinition<TSchema> {
	return requireToolAdapter("createBotMailToolDefinition")(port, resolveInvocation);
}

export function createBotToolDefinitionViaPort(port: BotToolPort): ToolDefinition {
	return requireToolAdapter("createBotToolDefinition")(port);
}

export function createCodeModeExecuteToolDefinitionViaPort(options: CodeModeExecuteToolOptions): ToolDefinition {
	return requireToolAdapter("createCodeModeExecuteToolDefinition")(options);
}

export function createCodeModeSearchToolDefinitionViaPort(
	getTools: () => readonly CodeModeSourceTool[],
): ToolDefinition {
	return requireToolAdapter("createCodeModeSearchToolDefinition")(getTools);
}

export function createPlanToolDefinitionViaPort(getPort: () => PlanExecutorPort | undefined): ToolDefinition {
	return requireToolAdapter("createPlanToolDefinition")(getPort);
}

export function wrapToolDefinitionViaPort<TParameters extends TSchema, TDetails = unknown>(
	definition: ToolDefinition<TParameters, TDetails>,
	ctxFactory?: () => ExtensionContext,
): AgentTool<TParameters, TDetails> {
	return requireToolAdapter("wrapToolDefinition")(definition, ctxFactory);
}

export function runSkillAuditViaPort(
	cwd: string,
	draftSkill?: { name?: string; description?: string; body?: string },
	providedSkills?: readonly Skill[],
	redactPath?: (path: string) => string,
	runOptions?: SkillAuditRunOptions,
): SkillAuditReport {
	return requireToolAdapter("runSkillAudit")(cwd, draftSkill, providedSkills, redactPath, runOptions);
}

export function startNestedCallViaPort<TOutcome = unknown>(
	host: import("../../kernel/tool-contracts/nested-tool-call-contracts.ts").NestedCallHost,
	parentToolCallId: string,
	callId: string,
	toolName: string,
	rawArgs: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<TOutcome> {
	return requireToolAdapter("startNestedCall")(
		host,
		parentToolCallId,
		callId,
		toolName,
		rawArgs,
		signal,
	) as Promise<TOutcome>;
}

/* ── Delegate event parameter schemas & action executor (lifted verbatim from `core/tools/delegate-events.ts`) ── */

export const DELEGATE_EVENT_ACTIONS = ["events", "subscriptions"] as const;
export type DelegateEventAction = (typeof DELEGATE_EVENT_ACTIONS)[number];

export interface DelegateEventInput {
	readonly taskId?: string;
	readonly eventId?: string;
	readonly eventView?: "sources" | "events";
	readonly cursor?: number;
	readonly maxMessages?: number;
	readonly expectedRevision?: number;
	readonly subscriptions?: readonly HostEventSubscriptionInput[];
}

export interface DelegateEventToolDetails {
	readonly started: true;
	readonly action: DelegateEventAction;
	readonly kind: "events";
	readonly count: number;
	readonly changed: boolean;
	readonly taskId?: string;
}

export function createDelegateEventParameterSchemas() {
	const identifier = Type.String({ minLength: 1, maxLength: MAX_ORCHESTRATION_IDENTIFIER_LENGTH });
	return {
		taskId: Type.Optional(identifier),
		eventId: Type.Optional(identifier),
		eventView: Type.Optional(
			Type.Union([Type.Literal("sources"), Type.Literal("events")], {
				description:
					"events only: sources discovers exact CI subjects/thread keys; events recalls retained attempt evidence.",
			}),
		),
		expectedRevision: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
		subscriptions: Type.Optional(
			Type.Array(
				Type.Object(
					{
						threadKey: identifier,
						subject: Type.Object(
							{
								host: Type.String({ minLength: 1, maxLength: 253 }),
								repositoryId: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
								workflowId: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
								headSha: Type.String({ pattern: "^(?:[a-f0-9]{40}|[a-f0-9]{64})$" }),
							},
							{ additionalProperties: false },
						),
						wake: Type.Union([Type.Literal("never"), Type.Literal("resume_same_task")]),
					},
					{ additionalProperties: false },
				),
				{
					maxItems: MAX_HOST_EVENT_SUBSCRIPTIONS_PER_TASK,
					description:
						"Exact CI subjects from events/sources. start admits these with the task. subscriptions replaces the set using expectedRevision; [] revokes it. Workers may only narrow their own task. Events never widen execution authority.",
				},
			),
		),
	};
}

export function executeDelegateEventAction(
	action: DelegateEventAction,
	input: DelegateEventInput,
	port: HostEventControlPort,
	scope?: HostEventControlScope,
) {
	if (action === "subscriptions" && !input.taskId)
		throw new Error("delegate subscriptions requires taskId from delegate tasks.");
	if (input.subscriptions !== undefined && input.expectedRevision === undefined)
		throw new Error("Changing subscriptions requires expectedRevision from the subscriptions view.");
	if (input.expectedRevision !== undefined && input.subscriptions === undefined)
		throw new Error("expectedRevision applies only when replacing subscriptions.");
	const changed = action === "subscriptions" && input.subscriptions !== undefined;
	if (changed && (input.cursor !== undefined || input.maxMessages !== undefined))
		throw new Error("Pagination applies only when reading subscriptions.");
	const result = changed
		? port.changeHostEventSubscriptions(
				{
					taskId: input.taskId!,
					expectedRevision: input.expectedRevision!,
					subscriptions: parseHostEventSubscriptions(input.subscriptions, "subscriptions"),
				},
				scope,
			)
		: port.readHostEvents(
				{
					view: action === "subscriptions" ? "subscriptions" : input.eventView,
					taskId: input.taskId,
					eventId: input.eventId,
					cursor: input.cursor,
					maxItems: Math.min(input.maxMessages ?? 16, MAX_HOST_EVENT_PAGE_ITEMS),
				},
				scope,
			);
	const count = "items" in result ? result.items.length : result.subscriptions.length;
	const details: DelegateEventToolDetails = {
		started: true,
		action,
		kind: "events",
		count,
		changed,
		...(input.taskId ? { taskId: input.taskId } : {}),
	};
	return {
		content: [
			{
				type: "text" as const,
				text: `${changed ? "Subscriptions saved." : "Retained host evidence; current=false is historical, not a current failure. Page revision changes mean the collection changed."}\n${wrapUntrustedText(JSON.stringify(result), "host-event-evidence")}\nCI events arrive automatically. Do not poll; continue independent work.`,
			},
		],
		details,
	};
}

/* ── L3 session-facade runtime ports (registered by L6 `entry/register-runtime-ports.ts`) ── */

export interface L3SessionRuntimePorts {
	createDefaultResourceLoader?: (options: DefaultResourceLoaderOptionsPort) => ReloadableResourceLoaderPort;
	loadAwayResources?: (cwd: string, agentDir: string, role: AwayResourcesRole) => Promise<AwayResourcesResultPort>;
	usageScope?: (sessionManager: SessionManager) => string;
	boundSessionTurnTime?: (
		session: SessionTurnTimeBoundHost,
		timers: TimerPort,
		bound: SessionTurnTimeBound,
	) => () => void;
	createSupervision?: (deps: SupervisionWiringDeps) => WorkerSupervisionCoordinator;
	createSteerAwareWait?: (
		sessionId: string | undefined,
		signal: AbortSignal | undefined,
		report: (event: WaitStatusEvent) => void,
	) => { readonly signal: AbortSignal | undefined; readonly finalize: () => Promise<SteerDecision | undefined> };
	formatContextFilesForPrompt?: (
		contextFiles: ReadonlyArray<{ path: string; content?: string }>,
		options: { deferContents: boolean; canRead: boolean },
	) => string;
	createGoalLoopController?: (deps: GoalLoopControllerDeps) => GoalLoopControllerPort;
	goalBudgetExhaustion?: (state: GoalState) => string | undefined;
	runIsolatedTextCompletion?: (
		runner: IsolatedCompletionRunner,
		options: IsolatedTextCompletionOptions,
	) => Promise<IsolatedTextCompletionResult>;
}

const registeredL3SessionPorts: L3SessionRuntimePorts = {};

export function registerL3SessionRuntimePorts(ports: Partial<L3SessionRuntimePorts>): void {
	Object.assign(registeredL3SessionPorts, ports);
}

function requireL3SessionPort<K extends keyof L3SessionRuntimePorts>(key: K): NonNullable<L3SessionRuntimePorts[K]> {
	const port = registeredL3SessionPorts[key];
	if (!port) {
		throw new Error(
			`L3SessionRuntimePorts.${String(key)} is not registered. Call registerL3SessionRuntimePorts() from entry/register-runtime-ports.ts.`,
		);
	}
	return port as NonNullable<L3SessionRuntimePorts[K]>;
}

export function createDefaultResourceLoaderViaPort(
	options: DefaultResourceLoaderOptionsPort,
): ReloadableResourceLoaderPort {
	return requireL3SessionPort("createDefaultResourceLoader")(options);
}

export function loadAwayResourcesViaPort<TSettings = unknown>(
	cwd: string,
	agentDir: string,
	role: AwayResourcesRole,
): Promise<{ settingsManager: TSettings; resourceLoader: AwayResourcesResultPort["resourceLoader"] }> {
	return requireL3SessionPort("loadAwayResources")(cwd, agentDir, role) as Promise<{
		settingsManager: TSettings;
		resourceLoader: AwayResourcesResultPort["resourceLoader"];
	}>;
}

export function usageScopeViaPort(sessionManager: SessionManager): string {
	return requireL3SessionPort("usageScope")(sessionManager);
}

export function boundSessionTurnTimeViaPort(
	session: SessionTurnTimeBoundHost,
	timers: TimerPort,
	bound: SessionTurnTimeBound,
): () => void {
	return requireL3SessionPort("boundSessionTurnTime")(session, timers, bound);
}

export function createSupervisionViaPort(deps: SupervisionWiringDeps): WorkerSupervisionCoordinator {
	return requireL3SessionPort("createSupervision")(deps);
}

export function createSteerAwareWaitViaPort(
	sessionId: string | undefined,
	signal: AbortSignal | undefined,
	report: (event: WaitStatusEvent) => void,
): { readonly signal: AbortSignal | undefined; readonly finalize: () => Promise<SteerDecision | undefined> } {
	return requireL3SessionPort("createSteerAwareWait")(sessionId, signal, report);
}

export function formatContextFilesForPromptViaPort(
	contextFiles: ReadonlyArray<{ path: string; content?: string }>,
	options: { deferContents: boolean; canRead: boolean },
): string {
	return requireL3SessionPort("formatContextFilesForPrompt")(contextFiles, options);
}

export function createGoalLoopControllerViaPort(deps: GoalLoopControllerDeps): GoalLoopControllerPort {
	return requireL3SessionPort("createGoalLoopController")(deps);
}

export function goalBudgetExhaustionViaPort(state: GoalState): string | undefined {
	return requireL3SessionPort("goalBudgetExhaustion")(state);
}

export function runIsolatedTextCompletionViaPort(
	runner: IsolatedCompletionRunner,
	options: IsolatedTextCompletionOptions,
): Promise<IsolatedTextCompletionResult> {
	return requireL3SessionPort("runIsolatedTextCompletion")(runner, options);
}

export type { SessionManager };
