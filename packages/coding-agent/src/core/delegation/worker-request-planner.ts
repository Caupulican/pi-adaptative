/**
 * A worker conversation's request planning and cache guard. The parent's context pipeline plans each worker request
 * on the worker's own context-policy lane (the mechanics every agent needs, none of the head-only steps), and the
 * parent's lane guard guards it as its own conversation. Composed from any pipeline and lane guard, so a parent
 * opened away plans its workers' requests the way the foreground does.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { HarnessCapability } from "../../kernel/capability-contract.ts";
import type { AgentContextPlan, AgentContextWire } from "../../kernel/index.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import type { EdgeClass, EdgeGrantView } from "../autonomy/edge-policy.ts";
import type { CacheLaneGuard } from "../context/cache-lane-guard.ts";
import type { ExecutionGrant } from "../orchestration/contracts.ts";
import type { ParentExecutionPolicy } from "./parent-execution-context.ts";
import type { WorkerExecutionPlan } from "./worker-execution-policy.ts";
import type { WorkerReportCapabilities } from "./worker-report.ts";

export interface WorkerEdgeGrantScope {
	readonly readOnly: boolean;
	readonly writePaths: readonly string[];
	readonly delegationLimits?: { readonly maxDepth: number };
	readonly capabilities?: readonly HarnessCapability[];
	readonly shellReadOnly?: boolean;
	readonly allowedClasses?: ReadonlySet<EdgeClass>;
}

const workerGrantScope = new AsyncLocalStorage<WorkerEdgeGrantScope>();

export function stripContinuousChatZoomDirectives(view: string): string {
	return view
		.replaceAll(/,\s*auto-summary:\s*zoom for [^.\r\n]+\./g, ".")
		.replaceAll(/\bauto-summary:\s*zoom for [^.\r\n]+\.\s*/g, "")
		.replaceAll(/:\s*zoom it\)/g, ")");
}

export function withWorkerEdgeGrantScope<T>(scope: WorkerEdgeGrantScope, fn: () => T): T {
	return workerGrantScope.run(scope, fn);
}

export function wrapPlanRequestWithEdgeScope(
	options: Parameters<typeof workerEdgeGrantScope>[0] & {
		planRequest?: (
			messages: AgentMessage[],
			sentPrefixCount: number,
			signal?: AbortSignal,
			wire?: AgentContextWire,
		) => Promise<AgentContextPlan>;
	},
): typeof options.planRequest {
	const base = options.planRequest;
	if (!base) return undefined;
	const scope = workerEdgeGrantScope(options);
	return (messages, sentPrefixCount, signal, wire) =>
		workerGrantScope.run(scope, () => base(messages, sentPrefixCount, signal, wire));
}

export function workerEdgeGrantScope(input: {
	executionPlan: Pick<WorkerExecutionPlan, "readOnly" | "writePaths" | "shellReadOnly">;
	grant: Pick<ExecutionGrant, "capabilities">;
	reportCapabilities: Pick<WorkerReportCapabilities, "rootAnswer">;
}): WorkerEdgeGrantScope {
	return {
		readOnly: input.executionPlan.readOnly,
		writePaths: input.executionPlan.writePaths,
		delegationLimits: { maxDepth: input.reportCapabilities.rootAnswer ? 1 : 0 },
		capabilities: input.grant.capabilities,
		shellReadOnly: input.executionPlan.shellReadOnly,
	};
}

export function allowedWorkerEdgeClasses(scope: WorkerEdgeGrantScope): ReadonlySet<EdgeClass> {
	const caps = scope.capabilities;
	const hasCap = (cap: HarnessCapability): boolean => caps === undefined || caps.includes(cap);
	const canDelegate = (scope.delegationLimits?.maxDepth ?? 0) > 0 && hasCap("workflow.delegate");
	const allowed = new Set<EdgeClass>();
	if (canDelegate) allowed.add("agent.delegate");
	if (!scope.readOnly) {
		const canProcess = !scope.shellReadOnly && hasCap("process.exec");
		const hasWritePath = scope.writePaths.length > 0;
		if (hasWritePath || canProcess) allowed.add("destructive.fs");
		if ((hasWritePath && hasCap("settings.write")) || canProcess) allowed.add("settings.authority");
		if (canProcess) {
			allowed.add("git.publish");
			allowed.add("package.publish");
			allowed.add("package.install");
			allowed.add("toolkit.script");
			allowed.add("operation.irreversible");
		}
		if (canProcess || (hasWritePath && hasCap("skill.write"))) allowed.add("forge.write");
	}
	if (scope.allowedClasses) {
		for (const edgeClass of allowed) {
			if (!scope.allowedClasses.has(edgeClass)) allowed.delete(edgeClass);
		}
	}
	return allowed;
}

export function filterWorkerEdgeGrants(
	grants: readonly EdgeGrantView[],
	scope: WorkerEdgeGrantScope | undefined,
): readonly EdgeGrantView[] {
	if (!scope || grants.length === 0) return grants;
	const allowed = allowedWorkerEdgeClasses(scope);
	return allowed.size === 0 ? [] : grants.filter((grant) => allowed.has(grant.class));
}

export interface WorkerRequestPlannerDeps {
	/** Read per request: the foreground builds its pipeline after the worker coordinator. */
	getPipeline(): {
		planWorkerRequest(
			input: Parameters<NonNullable<ParentExecutionPolicy["planWorkerRequest"]>>[0],
			getEdgeGrants: () => readonly EdgeGrantView[],
		): Promise<AgentContextPlan>;
	};
	readonly guard: CacheLaneGuard;
	getEdgeGrants(): readonly EdgeGrantView[];
}

export type WorkerRequestPlanner = Required<
	Pick<
		ParentExecutionPolicy,
		| "planWorkerRequest"
		| "observeWorkerRequest"
		| "observeWorkerResponse"
		| "admitWorkerEarlyCompaction"
		| "recordWorkerCompactionOutcome"
	>
>;

export function createWorkerRequestPlanner(deps: WorkerRequestPlannerDeps): WorkerRequestPlanner {
	const { guard } = deps;
	return {
		planWorkerRequest: (input) => {
			const scope = workerGrantScope.getStore();
			return deps.getPipeline().planWorkerRequest(input, () => filterWorkerEdgeGrants(deps.getEdgeGrants(), scope));
		},
		observeWorkerRequest: (agentId, snapshot, prefixTokens) =>
			guard.observeWorkerRequest(agentId, snapshot, prefixTokens),
		observeWorkerResponse: (message, observation) => guard.observeWorkerResponse(message, observation),
		admitWorkerEarlyCompaction: ({ agentId, model, contextTokens, messages }) =>
			guard.admitWorkerEarlyCompaction(agentId, model, contextTokens, messages),
		recordWorkerCompactionOutcome: ({ agentId, ...outcome }) => guard.recordCompactionOutcome(outcome, agentId),
	};
}
