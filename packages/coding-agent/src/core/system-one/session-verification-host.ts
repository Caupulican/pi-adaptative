import { resolve } from "node:path";
import type { TSchema } from "typebox";
import type { GoalStateRef as GoalState } from "../../kernel/goal-policy-contracts.ts";
import type { AgentTool } from "../../kernel/index.ts";
import { CODEMODE_EXECUTE_TOOL_NAME } from "../../kernel/l2b-tool-ports.ts";
import type { SessionManager } from "../../kernel/node.ts";
import { wrapToolExecution } from "../../kernel/tool-contracts/tool-execution-wrapper.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import { isSessionAppendAnchorCurrent } from "../storage/session-snapshot.ts";
import {
	captureCandidateSnapshot,
	captureCandidateSnapshotAsync,
	findCandidateRepository,
} from "./candidate-snapshot.ts";
import type { StageExecutionScopeSource } from "./controller.ts";
import type { VerificationCoordinator, VerificationHost } from "./verification-coordinator.ts";
import { createSessionVerificationStorage } from "./verification-session-storage.ts";

/** Infrastructure adapter: the active branch journal and actual worktree own identity. */
export function createSessionVerificationHost(
	getManager: () => SessionManager,
	getCwd: () => string,
): VerificationHost {
	const getReceiverId = () => getManager().getSessionId();
	const locateCandidate = (operationCwd?: string) => {
		const cwd = operationCwd ? resolve(getCwd(), operationCwd) : getCwd();
		const root = findCandidateRepository(cwd);
		return root
			? { kind: "repository" as const, scope: root }
			: { id: `outcome:${sha256Json([getReceiverId(), cwd])}`, scope: cwd, kind: "outcome" as const };
	};
	return {
		storage: createSessionVerificationStorage(getManager),
		getReceiverId,
		getCandidateScope: (cwd) => locateCandidate(cwd).scope,
		getCandidate: (operationCwd) => {
			const where = locateCandidate(operationCwd);
			return where.kind === "outcome" ? where : { id: captureCandidateSnapshot(where.scope).digest, ...where };
		},
		captureCandidate: async (operationCwd) => {
			const where = locateCandidate(operationCwd);
			return where.kind === "outcome"
				? where
				: { id: (await captureCandidateSnapshotAsync(where.scope)).digest, ...where };
		},
		captureFence: () => {
			const manager = getManager();
			const session = manager.getSessionId();
			const leaf = manager.getLeafId();
			return () => {
				return (
					getManager() === manager && isSessionAppendAnchorCurrent(manager, { sessionId: session, leafId: leaf })
				);
			};
		},
	};
}

/** A pending goal-stage answer retains its goal identity, objective words and branch ancestry. */
export function createSessionStageExecutionScope(
	host: Pick<VerificationHost, "captureFence">,
	getGoal: () => Pick<GoalState, "goalId" | "userGoal"> | undefined,
	isClosed: () => boolean,
): StageExecutionScopeSource {
	return () => {
		const branchCurrent = host.captureFence();
		const goal = getGoal();
		const goalId = goal?.goalId;
		const userGoal = goal?.userGoal;
		return () => {
			if (isClosed()) return "session_disposed";
			if (!branchCurrent()) return "goal_replaced";
			const current = getGoal();
			return current?.goalId === goalId && current?.userGoal === userGoal ? undefined : "goal_replaced";
		};
	};
}

/** One execution decorator for the foreground registry and isolated worker tool surfaces. */
export function wrapToolWithVerification<TParameters extends TSchema, TDetails>(
	tool: AgentTool<TParameters, TDetails>,
	getVerification: () => VerificationCoordinator | undefined,
	getCwd: () => string,
	options?: { receiverId?: string; nativeTool?: boolean },
): AgentTool<TParameters, TDetails> {
	// The native confined VM has no independent operation authority. Its nested host resolves
	// the same guarded executors as direct calls, which also own the verification receipts.
	if (options?.nativeTool && tool.name === CODEMODE_EXECUTE_TOOL_NAME) return tool;
	return wrapToolExecution(tool, (executor, context) => ({
		...executor,
		async execute(callId, args, signal, onUpdate) {
			const verification = getVerification();
			if (!verification) return executor.execute(callId, args, signal, onUpdate);
			return verification.executeOperation(
				{
					tool: tool.name,
					args,
					cwd: context?.cwd ?? getCwd(),
					readOnly: tool.readOnly === true,
					nativeTool: options?.nativeTool === true,
					receiverId: options?.receiverId ?? context?.sessionId,
				},
				(input) => executor.execute(callId, input, signal, onUpdate),
				signal,
			);
		},
	}));
}
