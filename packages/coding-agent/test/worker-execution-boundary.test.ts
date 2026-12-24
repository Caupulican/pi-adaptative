import { rmSync } from "node:fs";
import { getModel } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { CacheLaneGuard } from "../src/core/context/cache-lane-guard.ts";
import type { ParentExecutionContext } from "../src/core/delegation/parent-execution-context.ts";
import { workerExecutionBoundary } from "../src/core/delegation/worker-execution-boundary.ts";
import {
	createWorkerRequestPlanner,
	wrapPlanRequestWithEdgeScope,
} from "../src/core/delegation/worker-request-planner.ts";
import {
	ownerEdgeGrants,
	type SessionEdgeDeps,
	visibleEdgeGrants,
} from "../src/core/orchestration/agent-session-edge.ts";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime-state.ts";
import type { TurnOriginRecord } from "../src/kernel/turn-origin-stamp.ts";
import { lifecycleFor, now, ROOT_AGENT } from "./fixtures/worker-lifecycle.ts";

it("rechecks the current conversation origin while preserving the dispatched owner lineage", () => {
	const { lifecycle, directory, handle } = lifecycleFor(2);
	try {
		const initial = lifecycle.getTaskRuntimeSnapshot();
		const attempt = initial.attempts[handle.attemptId]!;
		const receiptOrigin = { sessionId: "parent-session", leafId: "accepted-owner-input" };
		let snapshot: TaskRuntimeProjection = {
			...initial,
			attempts: {
				...initial.attempts,
				[handle.attemptId]: { ...attempt, dispatch: { ...attempt.dispatch, receiptOrigin } },
			},
		};
		let permitted = true;
		const check = vi.fn<NonNullable<ParentExecutionContext["checkWorkerBoundary"]>>((_name, _args, _cwd, origin) =>
			permitted && !origin?.thirdParty ? undefined : { block: true, reason: "Permission revoked" },
		);
		let at = Date.parse(now);
		const inspect = workerExecutionBoundary(() => snapshot, handle, { now: () => at }, check);
		const finalArgs = { command: "cargo test" };
		expect(inspect("bash", finalArgs, "/execution-checkout").refusal).toBeUndefined();
		expect(check).toHaveBeenLastCalledWith("bash", finalArgs, "/execution-checkout", undefined, receiptOrigin);
		permitted = false;
		expect(inspect("bash", finalArgs, "/execution-checkout").refusal).toMatchObject({ block: true });
		permitted = true;
		const thirdParty = { v: 1 as const, k: "inbound-channel" as const, thirdParty: true as const };
		snapshot = {
			...snapshot,
			attempts: {
				...snapshot.attempts,
				[handle.attemptId]: { ...snapshot.attempts[handle.attemptId]!, admittedTurnOrigin: thirdParty },
			},
		};
		expect(inspect("bash", finalArgs, "/execution-checkout").refusal).toMatchObject({ block: true });
		expect(check).toHaveBeenLastCalledWith("bash", finalArgs, "/execution-checkout", thirdParty, receiptOrigin);
		check.mockClear();
		at = Date.parse(handle.expiresAt);
		expect(inspect("bash", finalArgs, "/execution-checkout").refusal).toMatchObject({
			block: true,
			reason: expect.stringContaining("lease expired"),
		});
		at = Date.parse(now);
		lifecycle.suspendAgent(ROOT_AGENT, ROOT_AGENT, ROOT_AGENT);
		lifecycle.resumeAgent(ROOT_AGENT, ROOT_AGENT, 60_000);
		snapshot = lifecycle.getTaskRuntimeSnapshot();
		expect(inspect("bash", finalArgs, "/execution-checkout").refusal).toMatchObject({
			block: true,
			reason: expect.stringContaining("fencing token is stale"),
		});
		snapshot = { ...snapshot, attempts: {} };
		expect(inspect("bash", finalArgs, "/execution-checkout").refusal).toMatchObject({ block: true });
		expect(check).not.toHaveBeenCalled();
	} finally {
		lifecycle.closeSession();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("projects only the live worker's grants while a foreground run carries different authority", async () => {
	const { lifecycle, directory, handle } = lifecycleFor(2);
	try {
		const initial = lifecycle.getTaskRuntimeSnapshot();
		const attempt = initial.attempts[handle.attemptId]!;
		const inbound = { v: 1, k: "inbound-channel", thirdParty: true } as const;
		let foreground: TurnOriginRecord | undefined = inbound;
		const edge: SessionEdgeDeps = {
			getCwd: () => directory,
			getRepoTier: () => "shared",
			getBranch: () => [],
			getEdgeRecords: () => [],
			getSettingsAllow: () => ["package.publish", "git.publish", "agent.delegate"],
			getOwnerSettingsAllow: () => ["git.publish", "agent.delegate"],
			getRunOrigin: () => foreground,
			appendCustomEntry: vi.fn(),
			standing: { asksOwnerLive: false },
		};
		let snapshot = initial;
		let at = Date.parse(now);
		let projected: string[] = [];
		const planner = createWorkerRequestPlanner({
			guard: new CacheLaneGuard({
				getCwd: () => directory,
				getSessionId: () => "owner",
				getDecisionLedger: () => undefined,
			}),
			clock: { now: () => at },
			getTaskRuntimeSnapshot: () => snapshot,
			getEdgeGrants: (origin) => ownerEdgeGrants(edge, origin),
			getPipeline: () => ({
				planWorkerRequest: async ({ messages }, read) => {
					projected = read().map((grant) => grant.class);
					return { messages };
				},
			}),
		});
		let agentId = ROOT_AGENT;
		const plan = () =>
			planner.planWorkerRequest({
				agentId,
				model: getModel("openai", "gpt-4o")!,
				compactionTriggerTokens: undefined,
				messages: [],
				sentPrefixCount: 0,
				toolNames: ["bash"],
			});
		const request = wrapPlanRequestWithEdgeScope({
			durableHandle: handle,
			executionPlan: { readOnly: false, shellReadOnly: false, writePaths: [] },
			grant: { capabilities: ["process.exec"] },
			reportCapabilities: { rootAnswer: false },
			planRequest: plan,
		})!;
		expect(visibleEdgeGrants(edge, "run")).toEqual([]);
		await request([], 0);
		expect(projected).toEqual(["git.publish"]);
		await plan();
		expect(projected).toEqual([]);
		agentId = "other-worker";
		await request([], 0);
		expect(projected).toEqual([]);
		agentId = ROOT_AGENT;
		foreground = undefined;
		snapshot = {
			...initial,
			attempts: { ...initial.attempts, [handle.attemptId]: { ...attempt, admittedTurnOrigin: inbound } },
		};
		expect(visibleEdgeGrants(edge, "run")).toHaveLength(2);
		await request([], 0);
		expect(projected).toEqual([]);
		snapshot = initial;
		at = Date.parse(handle.expiresAt);
		await request([], 0);
		expect(projected).toEqual([]);
	} finally {
		lifecycle.closeSession();
		rmSync(directory, { recursive: true, force: true });
	}
});
