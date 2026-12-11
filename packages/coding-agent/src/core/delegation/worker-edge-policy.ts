/**
 * The worker policy members the parent's edge answers: its grants, the operation gate a worker's call is refused by
 * unless granted, the delivery binding, and the owner's model-pool policy. Every source is a reader or a gate built
 * from readers (`sessionEdgeGrants` over `edgeRecordsOnBranch`, `createSessionOperationGate`, `ModelPoolPolicyView`),
 * so a parent opened away composes the same members. Owner words exist only in the foreground: a host without them
 * has nothing to settle.
 */

import type { Api, Model } from "@caupulican/pi-ai";
import type { BeforeToolCallResult } from "../../kernel/index.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import type { EdgeGrantView } from "../autonomy/edge-policy.ts";
import type { ModelPoolPolicyView } from "../model-router/owner-model-policy.ts";
import type { OperationGate } from "../system-one/operation-gate.ts";
import type { ParentExecutionPolicy } from "./parent-execution-context.ts";

export interface WorkerEdgeSource {
	getEdgeGrants(standingOnly?: boolean): readonly EdgeGrantView[];
	getOperationGate(): Pick<OperationGate, "check">;
	getModelPolicy(): Pick<ModelPoolPolicyView, "allows">;
	/** Whether the model can be allocated at all (the router's pool when it is on). */
	isAllocatable(model: Model<Api>): boolean;
	/** The branch local commits are bound to, as the owner set it. */
	localCommitBranch(): string | undefined;
	/** Settles the owner's queued words; a host without owner words has none. */
	settleOwnerPolicy?(): Promise<void>;
	/** Repo-tier Tier 1 and local-test-on-demand boundary check shared with delegated workers. */
	checkWorkerBoundary?(
		toolName: string,
		args: unknown,
		executionCwd: string,
		origin: TurnOriginRecord | undefined,
	): BeforeToolCallResult | undefined;
}

export function createWorkerEdgePolicy(
	source: WorkerEdgeSource,
): Required<Pick<ParentExecutionPolicy, "getEdgeGrants" | "checkOperation" | "localCommitBranch" | "isModelAllowed">> &
	Pick<ParentExecutionPolicy, "settleOwnerPolicy" | "checkWorkerBoundary"> {
	const settleOwnerPolicy = source.settleOwnerPolicy;
	const checkWorkerBoundary = source.checkWorkerBoundary;
	return {
		getEdgeGrants: (standingOnly) => source.getEdgeGrants(standingOnly),
		...(settleOwnerPolicy ? { settleOwnerPolicy: () => settleOwnerPolicy() } : {}),
		...(checkWorkerBoundary
			? {
					checkWorkerBoundary: (tool, args, cwd, origin) => checkWorkerBoundary(tool, args, cwd, origin),
				}
			: {}),
		checkOperation: (tool, args, cwd, thirdParty, purpose) =>
			source
				.getOperationGate()
				.check(tool, args, cwd, { actor: "worker", thirdParty, ...(purpose ? { purpose } : {}) }),
		localCommitBranch: () => source.localCommitBranch(),
		isModelAllowed: (model) => source.getModelPolicy().allows(model) && source.isAllocatable(model),
	};
}
