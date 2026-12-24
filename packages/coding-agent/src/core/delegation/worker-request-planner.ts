/**
 * A worker conversation's request planning and cache guard. The parent's context pipeline plans each worker request
 * on the worker's own context-policy lane (the mechanics every agent needs, none of the head-only steps), and the
 * parent's lane guard guards it as its own conversation. Composed from any pipeline and lane guard, so a parent
 * opened away plans its workers' requests the way the foreground does.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentContextPlan, AgentContextWire } from "../../kernel/index.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import type { EdgeClass, EdgeGrantView } from "../autonomy/edge-policy.ts";
import type { CacheLaneGuard } from "../context/cache-lane-guard.ts";
import type { ExecutionGrant } from "../orchestration/contracts.ts";
import type { StartedDelegationAttempt } from "../orchestration/delegation-ledger.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime-state.ts";
import type { ParentExecutionPolicy } from "./parent-execution-context.ts";
import { workerAttemptAuthority } from "./worker-execution-boundary.ts";
import type { WorkerExecutionPlan } from "./worker-execution-policy.ts";
import type { WorkerReportCapabilities } from "./worker-report.ts";

const workerGrantScope = new AsyncLocalStorage<{
	handle: StartedDelegationAttempt;
	allowed: ReadonlySet<EdgeClass>;
}>();

export function stripContinuousChatZoomDirectives(view: string): string {
	return view
		.replaceAll(/,\s*auto-summary:\s*zoom for [^.\r\n]+\./g, ".")
		.replaceAll(/\bauto-summary:\s*zoom for [^.\r\n]+\.\s*/g, "")
		.replaceAll(/:\s*zoom it\)/g, ")");
}

export function wrapPlanRequestWithEdgeScope(
	options: Parameters<typeof allowedWorkerEdgeClasses>[0] & {
		durableHandle: StartedDelegationAttempt;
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
	const scope = { handle: { ...options.durableHandle }, allowed: allowedWorkerEdgeClasses(options) };
	return (messages, sentPrefixCount, signal, wire) =>
		workerGrantScope.run(scope, () => base(messages, sentPrefixCount, signal, wire));
}

function allowedWorkerEdgeClasses({
	executionPlan,
	grant,
	reportCapabilities,
}: {
	executionPlan: Pick<WorkerExecutionPlan, "readOnly" | "writePaths" | "shellReadOnly">;
	grant: Pick<ExecutionGrant, "capabilities">;
	reportCapabilities: Pick<WorkerReportCapabilities, "rootAnswer">;
}): ReadonlySet<EdgeClass> {
	const caps = grant.capabilities;
	const allowed = new Set<EdgeClass>();
	if (reportCapabilities.rootAnswer && caps.includes("workflow.delegate")) allowed.add("agent.delegate");
	if (!executionPlan.readOnly) {
		const canProcess = !executionPlan.shellReadOnly && caps.includes("process.exec");
		const hasWritePath = executionPlan.writePaths.length > 0;
		if (hasWritePath || canProcess) allowed.add("destructive.fs");
		if ((hasWritePath && caps.includes("settings.write")) || canProcess) allowed.add("settings.authority");
		if (canProcess) {
			allowed.add("git.publish");
			allowed.add("package.publish");
			allowed.add("package.install");
			allowed.add("toolkit.script");
			allowed.add("operation.irreversible");
		}
		if (canProcess || (hasWritePath && caps.includes("skill.write"))) allowed.add("forge.write");
	}
	return allowed;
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
	getTaskRuntimeSnapshot(): TaskRuntimeProjection | undefined;
	readonly clock: { now(): number };
	getEdgeGrants(origin: TurnOriginRecord | undefined): readonly EdgeGrantView[];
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
			return deps.getPipeline().planWorkerRequest(input, () => {
				if (!scope?.allowed.size) return [];
				const snapshot = deps.getTaskRuntimeSnapshot();
				if (!snapshot) return [];
				const authority = workerAttemptAuthority(snapshot, scope.handle, deps.clock.now());
				if (authority.refusal || authority.agentId !== input.agentId) return [];
				return deps.getEdgeGrants(authority.origin).filter((grant) => scope.allowed.has(grant.class));
			});
		},
		observeWorkerRequest: (agentId, snapshot, prefixTokens) =>
			guard.observeWorkerRequest(agentId, snapshot, prefixTokens),
		observeWorkerResponse: (message, observation) => guard.observeWorkerResponse(message, observation),
		admitWorkerEarlyCompaction: ({ agentId, model, contextTokens, messages }) =>
			guard.admitWorkerEarlyCompaction(agentId, model, contextTokens, messages),
		recordWorkerCompactionOutcome: ({ agentId, ...outcome }) => guard.recordCompactionOutcome(outcome, agentId),
	};
}
