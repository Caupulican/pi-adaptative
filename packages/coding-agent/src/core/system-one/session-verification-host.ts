import { resolve } from "node:path";
import type { TSchema } from "typebox";
import type { AgentTool } from "../../kernel/index.ts";
import type { SessionManager } from "../../kernel/node.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import { CODEMODE_EXECUTE_TOOL_NAME } from "../codemode/receipt.ts";
import type { GoalState } from "../goals/goal-state.ts";
import { isSessionAppendAnchorCurrent } from "../session-snapshot.ts";
import { wrapToolExecution } from "../tools/tool-execution-wrapper.ts";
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
			const input = structuredClone(args);
			const invocationCwd = context?.cwd ?? getCwd();
			const invocationReceiverId = options?.receiverId ?? context?.sessionId;
			const link = await verification.checkOperation(
				{
					tool: tool.name,
					args: input,
					cwd: invocationCwd,
					readOnly: tool.readOnly === true,
					nativeTool: options?.nativeTool === true,
					receiverId: invocationReceiverId,
				},
				signal,
			);
			signal?.throwIfAborted();
			const receiptCallId = await verification.beginCall(
				invocationReceiverId,
				tool.name,
				invocationCwd,
				link,
				input,
			);
			try {
				const result = await executor.execute(callId, input, signal, onUpdate);
				await verification.finishCall({
					callId: receiptCallId,
					tool: tool.name,
					args: input,
					output: result,
					succeeded: result.isError !== true && signal?.aborted !== true,
				});
				return result;
			} catch (error) {
				await verification.finishCall({
					callId: receiptCallId,
					tool: tool.name,
					args: input,
					output: { error: error instanceof Error ? error.message : String(error) },
					succeeded: false,
				});
				throw error;
			}
		},
	}));
}
