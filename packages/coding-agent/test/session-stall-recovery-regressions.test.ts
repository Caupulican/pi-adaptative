import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { classifyTier1BoundaryOperations, enforceRepoTierBoundary } from "../src/core/autonomy/repo-tier-policy.ts";
import { classifyTestExecutionCommand } from "../src/core/autonomy/test-execution-guard.ts";
import { reuseAcceptedMessage } from "../src/core/delegation/delegate-reuse-start.ts";
import { defaultWorkerRole } from "../src/core/delegation/worker-authority-resolver.ts";
import { WorkerNotificationCoordinator } from "../src/core/delegation/worker-notification-coordinator.ts";
import { projectOutcome } from "../src/core/delegation/worker-outcome.ts";
import { ORCHESTRATION_SCHEMA_VERSION } from "../src/core/orchestration/contracts.ts";
import { pendingLaunchedAttempts } from "../src/core/orchestration/ordinary-work-wait.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import { wrapToolWithCredentialExposureGuard } from "../src/core/secrets/credential-exposure-guard.ts";
import { type SteeringPlane, WorkerSemanticSupervisor } from "../src/core/supervision/worker-semantic-supervisor.ts";
import { SYSTEM_TIMER_PORT } from "../src/core/util/timer-port.ts";
import { classifyStartedCall } from "../src/core/watches/watch-auto-arm.ts";
import type { AgentMessage, AgentTool } from "../src/kernel/index.ts";
import {
	createToolFailureMemoryTracker,
	rememberToolFailure,
	sanitizeToolFailureContext,
} from "../src/kernel/tool-failure-memory.ts";

const NOW = "2026-12-21T12:00:00.000Z";

function supervisionAnswers(state: string | undefined, needsIntervention: number) {
	const probabilities = {
		progressing: 0.05,
		stuck: 0.05,
		off_track: 0.05,
		repeating: 0.05,
		ready_for_verify: 0.05,
		blocked: 0.05,
	};
	if (state && state in probabilities) {
		probabilities[state as keyof typeof probabilities] = 0.75;
	} else {
		probabilities.progressing = 0.25;
		probabilities.stuck = 0.25;
		probabilities.off_track = 0.2;
		probabilities.repeating = 0.15;
		probabilities.ready_for_verify = 0.1;
		probabilities.blocked = 0.05;
	}
	return {
		worker_state: { choice: state ?? "progressing", probabilities },
		needs_intervention: needsIntervention,
	};
}

describe("session stall recovery regressions", () => {
	it("coalesces concurrent worker completions arriving while notify() is in flight", async () => {
		const gate = Promise.withResolvers<void>();
		const batches: string[][] = [];
		const coordinator = new WorkerNotificationCoordinator({
			timers: SYSTEM_TIMER_PORT,
			getWorkerRecords: () => [],
			emitStatus: vi.fn(),
			notify: async (records) => {
				batches.push(records.map((record) => record.laneId));
				if (batches.length === 1) await gate.promise;
			},
			warn: vi.fn(),
			markDurableDelivered: vi.fn(),
		});
		const terminal = (laneId: string, attemptId: string) => ({
			laneId,
			type: "worker" as const,
			attemptId,
			status: "succeeded" as const,
			completedAt: NOW,
		});
		try {
			coordinator.recordTerminal(terminal("w1", "a1"));
			await Promise.resolve();
			await Promise.resolve();
			expect(batches).toEqual([["w1"]]);

			coordinator.recordTerminal(terminal("w2", "a2"));
			await Promise.resolve();
			coordinator.recordTerminal(terminal("w3", "a3"));
			await Promise.resolve();
			expect(batches).toEqual([["w1"]]);

			gate.resolve();
			for (let i = 0; i < 10; i++) await Promise.resolve();
			expect(batches).toEqual([["w1"], ["w2", "w3"]]);
		} finally {
			coordinator.dispose();
		}
	});

	it("preserves the retry backoff alarm when notify() rejects", async () => {
		const armed: Array<{ handle: number; delayMs: number }> = [];
		const cleared = new Set<unknown>();
		let timerSeq = 0;
		const coordinator = new WorkerNotificationCoordinator({
			timers: {
				now: () => 0,
				setTimeout: (_fn, delayMs) => {
					const handle = ++timerSeq;
					armed.push({ handle, delayMs });
					return handle;
				},
				clearTimeout: (handle) => {
					cleared.add(handle);
				},
			},
			getWorkerRecords: () => [],
			emitStatus: vi.fn(),
			notify: async () => {
				throw new Error("delivery refused");
			},
			warn: vi.fn(),
			markDurableDelivered: vi.fn(),
		});
		try {
			coordinator.recordTerminal({
				laneId: "w-retry",
				type: "worker" as const,
				attemptId: "a-retry",
				status: "succeeded" as const,
				completedAt: NOW,
			});
			for (let i = 0; i < 10; i++) await Promise.resolve();
			const retry = armed.find((entry) => entry.delayMs === 100);
			expect(retry).toBeDefined();
			expect(cleared.has(retry!.handle)).toBe(false);
		} finally {
			coordinator.dispose();
		}
	});

	it("keeps terminal attempts with pending notifications in pendingLaunchedAttempts", () => {
		const snapshot = emptyProjection();
		snapshot.attempts = {
			"att-pending": {
				attemptId: "att-pending",
				taskId: "t1",
				status: "completed",
				createdAt: NOW,
				updatedAt: NOW,
				checkpointIds: [],
				dispatch: {
					logicalLaneId: "w1",
					dispatchSequence: 1,
					executionKind: "in-process",
					taskId: "t1",
					profileId: "reader",
					instructions: "check",
					resourcePointerIds: [],
					receiptOrigin: { sessionId: "s1", leafId: "e1" },
				},
			},
			"att-delivered": {
				attemptId: "att-delivered",
				taskId: "t2",
				status: "completed",
				createdAt: NOW,
				updatedAt: NOW,
				checkpointIds: [],
				dispatch: {
					logicalLaneId: "w2",
					dispatchSequence: 2,
					executionKind: "in-process",
					taskId: "t2",
					profileId: "reader",
					instructions: "check",
					resourcePointerIds: [],
					receiptOrigin: { sessionId: "s1", leafId: "e1" },
				},
			},
		};
		snapshot.notifications = {
			n1: {
				notificationId: "n1",
				objectiveId: "o1",
				attemptId: "att-pending",
				status: "pending",
				message: "done",
				createdAt: NOW,
			},
			n2: {
				notificationId: "n2",
				objectiveId: "o1",
				attemptId: "att-delivered",
				status: "delivered",
				message: "done",
				createdAt: NOW,
				deliveredAt: NOW,
			},
		};
		const pending = pendingLaunchedAttempts(snapshot, "s1", [
			{ type: "message", id: "e1", parentId: null, timestamp: NOW } as never,
		]);
		expect(pending.map((attempt) => attempt.attemptId)).toEqual(["att-pending"]);
	});

	it("tracks cd and git -C push directories in classifyStartedCall", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-watch-push-"));
		try {
			const repoA = join(root, "repo-a");
			const repoB = join(root, "repo-b");
			const cdPush = classifyStartedCall(
				"bash",
				{ command: `cd ${repoA.replace(/\\/g, "/")} && git push origin main` },
				root,
			);
			expect(cdPush?.pushes).toBe(true);
			expect(cdPush?.pushDirs).toEqual([repoA]);

			const flagPush = classifyStartedCall(
				"bash",
				{ command: `git -C ${repoB.replace(/\\/g, "/")} push origin main` },
				root,
			);
			expect(flagPush?.pushes).toBe(true);
			expect(flagPush?.pushDirs).toEqual([repoB]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("handles temp, scratch, rebuildable cache cleanup, and actionable Tier 1 refusals", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-tier1-stall-"));
		try {
			const workspace = join(root, "workspace");
			const repo = join(workspace, "app");
			const agentDir = join(root, "agent");
			mkdirSync(join(repo, ".git"), { recursive: true });
			mkdirSync(join(agentDir, "work", "scratch"), { recursive: true });

			for (const command of [
				"cd /tmp/work && rm -f out.txt",
				"R=/tmp/work; rm -f $R/out.txt",
				`rm -rf ${join(agentDir, "work", "scratch", "tmp-run").replace(/\\/g, "/")}`,
				`cd ${repo.replace(/\\/g, "/")} && rm -rf __pycache__`,
			]) {
				expect(
					classifyTier1BoundaryOperations({
						toolName: "bash",
						args: { command },
						cwd: workspace,
						scopeCwd: workspace,
						repoTier: "personal",
						scratchDirs: [join(agentDir, "work", "scratch")],
					}),
					command,
				).toEqual([]);
			}

			const blocked = enforceRepoTierBoundary(
				{
					getRepoTier: () => "personal",
					getCwd: () => repo,
					getAgentDir: () => agentDir,
				},
				"bash",
				{ command: "gh release edit v0.105.47 --notes-file notes.md" },
				repo,
				() => [],
			);
			expect(blocked?.block).toBe(true);
			expect(blocked?.reason).toContain("[edgeClass: package.publish]");
			expect(blocked?.reason).toContain('goal({ action: "grant_edge"');
			expect(blocked?.reason).toContain("/edge allow package.publish");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("matches trial script names on basename or test directories only", () => {
		expect(classifyTestExecutionCommand("bash", { command: "node /tmp/cc353-probe/sink.mjs" })).toBeUndefined();
		expect(classifyTestExecutionCommand("bash", { command: "sh scripts/check-probe.sh" })?.matched).toBe(true);
		expect(classifyTestExecutionCommand("bash", { command: "node test/foo.js" })?.matched).toBe(true);
	});

	it("prevents wall-clock stall promotion, premature reroutes, and wrong explorer defaults", async () => {
		const baseAttempt = {
			agentId: "worker",
			attemptId: "att-sup",
			taskId: "task-sup",
			objectiveId: "obj-sup",
			role: "implementer" as const,
			mission: "Inspect modules",
			elapsedMs: 180_000,
			toolCalls: 5,
		};
		const unbound = new WorkerSemanticSupervisor({ debounceMs: 0 });
		const longRunning = await unbound.observe(baseAttempt);
		expect(longRunning?.action).toBe("continue");
		expect(longRunning?.reason_codes).toContain("worker_progressing_normally");

		let nextAnswers = supervisionAnswers("off_track", 0.9);
		const requireCertificate: SteeringPlane["requireCertificate"] = vi.fn(async () => ({
			certificate_id: "cert-1",
			answers: nextAnswers,
		}));
		const supervised = new WorkerSemanticSupervisor({
			debounceMs: 0,
			steering: { requireCertificate },
		});
		supervised.noteSteering(baseAttempt.attemptId, 5);
		const offTrack = await supervised.observe({
			...baseAttempt,
			toolCalls: 9,
			isStalled: false,
			isRepeating: false,
		});
		expect(offTrack?.action).toBe("continue");
		expect(offTrack?.reason_codes).toContain("reroute_without_observed_stall");

		nextAnswers = supervisionAnswers("progressing", 0.05);
		await supervised.observe({
			...baseAttempt,
			toolCalls: 12,
			callsSinceLastChangeOrSteer: 2,
		});
		expect(supervised.getPriorSteeringCount(baseAttempt.attemptId)).toBe(0);

		const uncertain = new WorkerSemanticSupervisor({
			debounceMs: 0,
			steering: {
				requireCertificate: vi.fn(async () => ({
					certificate_id: "cert-2",
					answers: supervisionAnswers(undefined, 0.9),
				})),
			},
		});
		const uncertainVerdict = await uncertain.observe({
			...baseAttempt,
			attemptId: "att-uncertain",
			isStalled: false,
			isRepeating: false,
		});
		expect(uncertainVerdict?.action).toBe("continue");

		expect(defaultWorkerRole({ shellReadOnly: true })).toBe("explorer");
		expect(defaultWorkerRole({ readPaths: ["/a"] })).toBe("explorer");
	});

	it("prints effective model and thinking level on reuse acceptance", () => {
		const message = reuseAcceptedMessage({
			agentId: "worker-1",
			record: { agentId: "worker-1", laneId: "lane-1", modelRef: "openai/gpt-5", thinkingLevel: "high" },
		});
		expect(message).toContain("; effective model openai/gpt-5, thinking high");
	});

	it("maps overlap host findings to unverified_result instead of scope_denied", () => {
		const snapshot = emptyProjection();
		const taskId = "lane-1:turn:1";
		const attemptId = "att-overlap";
		snapshot.tasks = {
			[taskId]: {
				task: {
					schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
					objectiveId: "goal:g",
					taskId,
					title: "Edit file",
					description: "Edit file",
					role: "implementer",
					status: "completed",
					dependsOn: [],
					requiredCapabilities: [],
					acceptanceCriterionIds: [],
					riskBudget: {},
					createdAt: NOW,
					updatedAt: NOW,
				},
				attemptIds: [attemptId],
			},
		};
		snapshot.attempts = {
			[attemptId]: {
				attemptId,
				taskId,
				status: "completed",
				createdAt: NOW,
				updatedAt: NOW,
				checkpointIds: [],
				dispatch: {
					logicalLaneId: "lane-1",
					dispatchSequence: 1,
					executionKind: "managed-process",
					taskId,
					profileId: "editor",
					instructions: "Edit file",
					resourcePointerIds: [],
				},
			},
		};
		const outcome = projectOutcome({
			snapshot,
			attemptId,
			claim: {
				requestId: "lane-1",
				terminalAttemptId: attemptId,
				status: "completed",
				summary: "Edited",
				changedFiles: ["src/a.ts"],
				parentReviewRequired: true,
				hostFindings: [
					{
						code: "overlap",
						text: "Overlapping edit on src/a.ts",
					},
				],
			},
			generation: 1,
			outcomeId: "out-overlap",
			recordedAt: NOW,
		});
		expect(outcome?.blocker).toBe("unverified_result");
	});

	it("preserves signature fields in harness search tool output under credential exposure guard", async () => {
		const payload = JSON.stringify({ name: "demo", signature: "fn(a: string) => void" });
		const searchTool: AgentTool<ReturnType<typeof Type.Object>> = {
			name: "search",
			label: "search",
			description: "Search tools",
			parameters: Type.Object({ query: Type.String() }),
			execute: async () => ({ content: [{ type: "text", text: payload }], details: undefined }),
		};
		const guarded = wrapToolWithCredentialExposureGuard(searchTool, process.cwd(), undefined, "mock", true);
		const result = await guarded.execute("call-1", { query: "demo" }, undefined, undefined);
		const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		expect(text).toContain("signature");
		expect(text).toContain("fn(a: string) => void");
		expect(text).not.toContain("<mocked:");
	});

	it("clears abandoned execution failures on a new user turn while keeping owner_authorization_required", () => {
		const execHistory: AgentMessage[] = [
			{
				role: "assistant",
				api: "openai-responses",
				provider: "openai",
				model: "gpt-4.1",
				timestamp: 1,
				stopReason: "toolUse",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				content: [{ type: "toolCall", id: "exec-1", name: "bash", arguments: { command: "false" } }],
			},
			{
				role: "toolResult",
				toolCallId: "exec-1",
				toolName: "bash",
				timestamp: 2,
				isError: true,
				content: [{ type: "text", text: "Command exited with code 1" }],
			},
			{ role: "user", content: "Next user turn", timestamp: 3 },
		];
		sanitizeToolFailureContext(execHistory, "");
		expect(createToolFailureMemoryTracker(execHistory).size).toBe(0);

		const authRecord = rememberToolFailure(
			new Map(),
			"bash",
			{ command: "git push --force" },
			"rejected",
			"owner_authorization_required",
			"Ask the owner before retrying.",
			"Blocked: owner authorization required",
			"policy",
		);
		const authHistory: AgentMessage[] = [
			{
				role: "assistant",
				api: "openai-responses",
				provider: "openai",
				model: "gpt-4.1",
				timestamp: 1,
				stopReason: "toolUse",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				content: [{ type: "toolCall", id: "auth-1", name: "bash", arguments: { command: "git push --force" } }],
			},
			{
				role: "toolResult",
				toolCallId: "auth-1",
				toolName: "bash",
				timestamp: 2,
				isError: true,
				details: { piToolFailureMemory: authRecord },
				content: [{ type: "text", text: "Blocked: owner authorization required" }],
			},
			{ role: "user", content: "Next user turn", timestamp: 3 },
		];
		expect(createToolFailureMemoryTracker(authHistory).size).toBe(1);
	});
});
