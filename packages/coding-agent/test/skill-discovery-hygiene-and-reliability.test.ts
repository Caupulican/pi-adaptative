import "./setup-tool-catalog.ts";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	createEmptyUsage,
	getModel,
	type Model,
} from "@caupulican/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { AUTONOMY_TELEMETRY_EVENT_TYPES, type AutonomyTelemetryEvent } from "../src/core/autonomy/telemetry-events.ts";
import { AutonomyTelemetry } from "../src/core/autonomy-telemetry.ts";
import {
	ADVISORY_MAX_SKILL_LINES,
	auditSkillHygiene,
	FRONT_LOADED_TRIGGER_CHARS,
	inspectSkillFile,
	repairSkillFile,
} from "../src/core/context/skill-repair.ts";
import { loadSkillsFromDir } from "../src/core/context/skills.ts";
import { createSessionCostSummary } from "../src/core/cost/cost-summary.ts";
import { decideNextAction } from "../src/core/delegation/worker-escalation-policy.ts";
import { WORKER_TIMEOUT_BLOCKERS } from "../src/core/delegation/worker-lane-projection.ts";
import { runProviderCompletionWithBackoff } from "../src/core/delegation/worker-provider-backoff.ts";
import { runWorker } from "../src/core/delegation/worker-runner.ts";
import { GoalLoopController } from "../src/core/goal-loop-controller.ts";
import { createGoalState } from "../src/core/goals/goal-state.ts";
import { applyAutoLearnProposals } from "../src/core/learning/auto-learn-proposals.ts";
import {
	appendLearningDecisionSnapshot,
	getLearningDecisionSnapshots,
} from "../src/core/learning/session-learning-decision.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import {
	ReflectionController,
	type ReflectionControllerDeps,
	SKILL_OVERLAP_CONSOLIDATION_REASON_CODE,
} from "../src/core/reflection-controller.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import {
	DEFAULT_AUTO_DISCOVERED_SKILL_HEADERS,
	MAX_DISCOVERED_SKILL_HEADERS,
	NEAR_DUPLICATE_SKILL_OVERLAP,
	SkillDiscovery,
	skillTokenOverlap,
} from "../src/core/skill-header-discovery.ts";
import { SkillVaultController } from "../src/core/skill-vault.ts";
import { createSkillVaultToolDefinition } from "../src/core/tools/skill.ts";
import { boundReadResult, LOCAL_READ_RESULT_BYTES } from "../src/core/util/read-operation-context.ts";
import { SYSTEM_TIMER_PORT, type TimerPort } from "../src/core/util/timer-port.ts";
import { agentLoop, createAgentLoopContinuationState, runAgentLoopContinue } from "../src/kernel/agent-loop.ts";
import type { AgentContext, AgentRunawayStopInfo, StreamFn } from "../src/kernel/loop-config.ts";
import { convertToLlm } from "../src/kernel/messages.ts";
import {
	EmptyTurnTracker,
	endedOnEmptyReply,
	INFRA_DEGRADATION_MIN_LOST_MS,
	INFRA_DEGRADATION_MIN_RATIO,
	isAssistantReplyEmpty,
	RunInfraDegradationTracker,
	recordActiveRunInfraRetryWait,
	recordActiveRunInfraStall,
} from "../src/kernel/reliability/index.ts";
import { withRunInfraDegradationTracker } from "../src/kernel/reliability/node.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

function writeTestSkill(root: string, name: string, description: string, body = `Steps for ${name}.`): string {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	const filePath = join(dir, "SKILL.md");
	writeFileSync(filePath, `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`, "utf8");
	return filePath;
}

const emptyTurnModel: Model<"anthropic-messages"> = {
	id: "empty-turn-fixture",
	name: "Empty turn fixture",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://unused.invalid",
	reasoning: true,
	input: ["text"],
	contextWindow: 200_000,
	maxTokens: 8192,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function makeAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: emptyTurnModel.api,
		provider: emptyTurnModel.provider,
		model: emptyTurnModel.id,
		usage: createEmptyUsage(),
		stopReason,
		timestamp: Date.now(),
	};
}

describe("skill discovery dedup, repair hygiene, reliability guards, and read continuation", () => {
	it("records a learner's overlapping skill as one proposal in the audit, snapshot and telemetry", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-learner-overlap-"));
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(root), root);
		const settings = SettingsManager.inMemory({
			memorySystem: "icm",
			autonomy: { mode: "full" },
			autoLearn: { enabled: true, applyHighConfidence: true },
		});
		const telemetry: AutonomyTelemetryEvent[] = [];
		const deps: Partial<ReflectionControllerDeps> = {
			getAgentDir: () => root,
			getCwd: () => root,
			getSettingsManager: () => settings,
			getSessionManager: () => manager,
			getReflectionSignal: () => new AbortController().signal,
			getSkillsForAudit: () => loadSkillsFromDir({ dir: join(root, "skills"), source: "user" }).skills,
			isDisposed: () => false,
			standing: { ownsLearning: true },
			saveLearningDecisionSnapshot: (decision) => appendLearningDecisionSnapshot(manager, decision),
			emitAutonomyTelemetry: (event) => telemetry.push(event),
		};
		const controller = new ReflectionController(deps as ReflectionControllerDeps);
		try {
			const description = "Verify pipeline canary stages, checksums, rollout metrics and rollback thresholds.";
			writeTestSkill(join(root, "skills"), "pipeline-review", description);
			const result = await controller.applyLearnerWrites(
				[{ kind: "promote_skill", name: "pipeline-check", description, body: "Verify rollout metrics." }],
				{ runId: "overlap" },
			);
			const reasonCode = SKILL_OVERLAP_CONSOLIDATION_REASON_CODE;
			const proposal = { kind: "proposal", reasonCode, layer: "skill" };
			expect(result).toMatchObject({ applied: true, entries: [{ outcome: { action: "propose", reasonCode } }] });
			const audits = controller.getLearningAuditRecords();
			expect(audits).toMatchObject([
				{ action: "propose", reasonCode, decision: { kind: "proposal", reasonCode, requiresApproval: true } },
			]);
			expect(audits[0]?.rollback).toBeUndefined();
			expect(getLearningDecisionSnapshots(manager.getEntries())).toEqual([audits[0]?.decision]);
			expect(telemetry.map(({ type, payload }) => ({ type, payload }))).toEqual([
				{
					type: AUTONOMY_TELEMETRY_EVENT_TYPES.learningDecision,
					payload: { ...proposal, confidence: audits[0]?.decision.confidence, requiresApproval: true },
				},
				{ type: AUTONOMY_TELEMETRY_EVENT_TYPES.approvalRequest, payload: proposal },
			]);
			expect(existsSync(join(root, "skills", "pipeline-check", "SKILL.md"))).toBe(false);
		} finally {
			controller.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("suppresses near-duplicate skills in discoverTopK and defaults turn discovery to top-3 within 8 LRU slots", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-skill-dedup-test-"));
		try {
			const distinctSkills: ReadonlyArray<readonly [string, string]> = [
				["deploy-pipeline-primary", "Verify deploy pipeline canary stages, checksums, and rollout verification."],
				["deploy-pipeline-mirror", "Verify deploy pipeline canary stages, checksums, and rollout verification."],
				["deploy-containers", "Inspect deploy container image SBOM manifests and registry vulnerability scans."],
				["deploy-databases", "Validate deploy schema migrations, lock timeouts, and replica lag safeguards."],
				["deploy-networks", "Check deploy ingress TLS certificates, weighted routing, and health endpoints."],
				["deploy-rollback", "Automate deploy traffic draining, Helm rollback revisions, and alert silencing."],
				["deploy-secrets", "Verify deploy vault leases, key rotation intervals, and sealed secret sync."],
				["deploy-metrics", "Inspect deploy latency histograms, error budgets, and synthetic smoke checks."],
				["deploy-audit", "Review deploy change approvals, artifact provenance, and compliance trails."],
			];
			for (const [name, description] of distinctSkills) {
				writeTestSkill(root, name, description);
			}

			expect(
				skillTokenOverlap(
					{ name: "deploy-pipeline-primary", description: distinctSkills[0]![1] },
					{ name: "deploy-pipeline-mirror", description: distinctSkills[1]![1] },
				),
			).toBeGreaterThanOrEqual(NEAR_DUPLICATE_SKILL_OVERLAP);

			const skills = loadSkillsFromDir({ dir: root, source: "user" }).skills;
			const discovery = new SkillDiscovery({
				getEligibleSkills: () => skills,
				matchesWorkPaths: () => false,
				workPathsRevision: () => 0,
				now: () => 1000,
			});

			const topEight = await discovery.discoverTopK("deploy pipeline canary verification", { limit: 8 });
			const pickedNames = topEight.map((header) => header.name);
			expect(pickedNames.includes("deploy-pipeline-primary") && pickedNames.includes("deploy-pipeline-mirror")).toBe(
				false,
			);
			expect(pickedNames).toHaveLength(8);

			const vault = new SkillVaultController({ getSkills: () => skills });
			const turnDefault = await vault.discoverForTurnPrompt("deploy pipeline verification");
			expect(DEFAULT_AUTO_DISCOVERED_SKILL_HEADERS).toBe(3);
			expect(MAX_DISCOVERED_SKILL_HEADERS).toBe(8);
			expect(turnDefault.headers).toHaveLength(3);

			const turnExpanded = await vault.discoverForTurnPrompt("deploy container database network rollback secrets", {
				limit: 8,
			});
			expect(turnExpanded.headers).toHaveLength(8);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("deduplicates near-duplicate skills across turns and supports Unicode/stopword normalization", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-skill-cross-turn-"));
		try {
			writeTestSkill(
				root,
				"cache-warmup-alpha",
				"Preload cache shards and verify warm lookup latency in the cluster.",
			);
			writeTestSkill(
				root,
				"cache-warmup-beta",
				"Preload cache shards and verify warm lookup latency in the cluster.",
			);
			writeTestSkill(root, "cache-eviction-audit", "Audit cache eviction counts and stale key expiration.");
			const skills = loadSkillsFromDir({ dir: root, source: "user" }).skills;
			let nowMs = 1000;
			const discovery = new SkillDiscovery({
				getEligibleSkills: () => skills,
				matchesWorkPaths: () => false,
				workPathsRevision: () => 0,
				now: () => ++nowMs,
			});

			const turn1 = await discovery.discoverTopK("cache-warmup-alpha", { limit: 1 });
			expect(turn1.map((h) => h.name)).toEqual(["cache-warmup-alpha"]);

			// Turn 2 asks specifically for warmup-beta, but alpha is already in this.selected -> mirror is suppressed across turns.
			const turn2 = await discovery.discoverTopK("preload cache shards warm lookup latency", { limit: 3 });
			const turn2Names = turn2.map((h) => h.name);
			expect(turn2Names).toContain("cache-warmup-alpha");
			expect(turn2Names).not.toContain("cache-warmup-beta");

			const unicodeOverlap = skillTokenOverlap(
				{ name: "résumé-check-1", description: "Valide les données d’entrée et les journaux." },
				{ name: "résumé-check-2", description: "Valide les données d’entrée et les journaux." },
			);
			expect(unicodeOverlap).toBeGreaterThanOrEqual(NEAR_DUPLICATE_SKILL_OVERLAP);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("hard-rejects leaked session identifiers or temp paths in skill repairs and surfaces warnings to callers", async () => {
		const uuidAudit = auditSkillHygiene(
			"Clean trigger cues for staging builds.",
			"Run diagnostics with session 123e4567-e89b-12d3-a456-426614174000 attached.",
		);
		expect(uuidAudit.error).toMatch(/session UUIDs/i);
		expect(uuidAudit.error).toContain("(body)");

		const placeholderUuidAudit = auditSkillHygiene(
			"Clean trigger cues for staging builds.",
			"Pass placeholder correlation id 00000000-0000-0000-0000-000000000000 in tests.",
		);
		expect(placeholderUuidAudit.error).toBeUndefined();

		for (const sessionsLeak of [
			"/sessions/abc12345678/trace.jsonl",
			"Inspect /sessions/abc12345678/trace.jsonl",
			'Read "/sessions/abc12345678/trace.jsonl"',
		]) {
			const audit = auditSkillHygiene("Clean cues.", sessionsLeak);
			expect(audit.error, sessionsLeak).toMatch(/session/i);
		}

		for (const winTmpLeak of [
			"C:\\Users\\alice\\AppData\\Local\\Temp\\pi-scratch-1\\out.txt",
			"C:/Users/alice/AppData/Local/Temp/pi-scratch-1/out.txt",
			"C:/Windows/Temp/pi-run-99/state.json",
		]) {
			const audit = auditSkillHygiene("Clean cues.", winTmpLeak);
			expect(audit.error, winTmpLeak).toMatch(/temp-directory paths/i);
		}

		const tempAudit = auditSkillHygiene(
			"Clean trigger cues.",
			`Copy artifact from ${join(tmpdir(), "pi-scratch-1234", "output.json")}.`,
		);
		expect(tempAudit.error).toMatch(/temp-directory paths/i);

		const longDescription = "Deploy pipeline ".repeat(20).trim();
		const longBody = Array.from({ length: ADVISORY_MAX_SKILL_LINES + 5 }, (_, idx) => `Step ${idx + 1}`).join("\n");
		expect(longDescription.length).toBeGreaterThan(FRONT_LOADED_TRIGGER_CHARS);

		const advisoryAudit = auditSkillHygiene(longDescription, longBody);
		expect(advisoryAudit.error).toBeUndefined();
		expect(advisoryAudit.warnings).toHaveLength(2);

		const root = mkdtempSync(join(tmpdir(), "pi-skill-repair-hygiene-"));
		try {
			const filePath = writeTestSkill(root, "sample-skill", "Short description.");
			const inspected = inspectSkillFile(filePath, "sample-skill");
			expect(inspected.ok).toBe(true);
			if (!inspected.ok) return;

			const rejected = repairSkillFile(filePath, {
				name: "sample-skill",
				expectedVersion: inspected.version,
				body: "Read /tmp/pi-temp-999/trace.log before proceeding.",
			});
			expect(rejected).toEqual({
				ok: false,
				reason: "invalid_body",
				message: "Repaired skill (body) must not embed ephemeral OS temp-directory paths.",
			});

			const vault = new SkillVaultController({
				getSkills: () => loadSkillsFromDir({ dir: root, source: "user" }).skills,
			});
			const skillTool = createSkillVaultToolDefinition(vault, {
				getSettingsManager: () =>
					({
						getAutonomySettings: () => ({ mode: "full" }),
						getAutoLearnSettings: () => ({ enabled: true }),
					}) as never,
			});
			await skillTool.execute(
				"load-1",
				{ action: "load", name: "sample-skill" },
				undefined,
				undefined,
				undefined as never,
			);
			const toolOut = await skillTool.execute(
				"call-1",
				{
					action: "repair",
					name: "sample-skill",
					expectedVersion: inspected.version,
					description: longDescription,
					body: longBody,
				},
				undefined,
				undefined,
				undefined as never,
			);
			const toolText = toolOut.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map((block) => block.text)
				.join("\n");
			expect(toolText).toContain("skill repaired: sample-skill");
			expect(toolText).toContain("Warnings:");
			expect(toolText).toContain(`${ADVISORY_MAX_SKILL_LINES}`);
			expect(toolText).toContain(`${FRONT_LOADED_TRIGGER_CHARS}`);

			const reinspected = inspectSkillFile(filePath, "sample-skill");
			expect(reinspected.ok).toBe(true);
			if (!reinspected.ok) return;
			const autoLearnReport = await applyAutoLearnProposals(
				{
					verdict: "PASS",
					rationale: "Keep skill updated.",
					writes: [],
					skillUpdates: [{ index: 0, name: "sample-skill", description: longDescription, body: longBody }],
					settings: [],
					forwarded: [],
					malformed: [],
				},
				"run-warn",
				{
					reviewedSkillComparison: true,
					context: () => undefined,
					settingsManager: {
						getAutonomySettings: () => ({ mode: "full" }),
						getAutoLearnSettings: () => ({ enabled: true }),
						getGlobalSettings: () => ({}),
						setAutoLearnSettings: () => undefined,
					},
					skillVault: {
						inspect: () => reinspected,
						repairSkill: (input) => vault.repairSkill(input),
						getLoadedSkillNames: () => ["sample-skill"],
					},
					applyWrites: async () => ({ applied: true, entries: [] }),
				},
			);
			expect(autoLearnReport[0]?.outcome).toBe("applied");
			expect(autoLearnReport[0]?.detail).toContain(`${ADVISORY_MAX_SKILL_LINES}`);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects a missing model synchronously before starting the provider stream", () => {
		const model = getModel("anthropic", "fixture-no-such-model");
		const streamFn = vi.fn<StreamFn>();
		expect(() =>
			agentLoop(
				[{ role: "user", content: "Start", timestamp: 1 }],
				{ systemPrompt: "", messages: [] },
				{ model: model!, convertToLlm },
				undefined,
				streamFn,
			),
		).toThrow("Agent loop requires a model.");
		expect(streamFn).not.toHaveBeenCalled();
	});

	it("halts agentLoop on 2 consecutive empty/reasoning-only turns, resets on error/aborted, and bounds empty goal continuations", async () => {
		const tracker = new EmptyTurnTracker();
		const thinkingOnly = makeAssistantMessage([{ type: "thinking", thinking: "pondering quietly" }]);
		const commentaryOnly = makeAssistantMessage([
			{ type: "text", text: "draft commentary", textSignature: JSON.stringify({ phase: "commentary" }) },
		]);
		const visibleReply = makeAssistantMessage([{ type: "text", text: "Completed step cleanly." }]);
		const errorReply = makeAssistantMessage([], "error");

		expect(isAssistantReplyEmpty(thinkingOnly)).toBe(true);
		expect(isAssistantReplyEmpty(commentaryOnly)).toBe(true);
		expect(isAssistantReplyEmpty(visibleReply)).toBe(false);
		expect(endedOnEmptyReply([thinkingOnly])).toBe(true);

		expect(tracker.recordTurn(thinkingOnly)).toEqual({ streak: 1, exceeded: false });
		expect(tracker.recordTurn(visibleReply)).toEqual({ streak: 0, exceeded: false });
		expect(tracker.recordTurn(commentaryOnly)).toEqual({ streak: 1, exceeded: false });
		expect(tracker.recordTurn(errorReply)).toEqual({ streak: 0, exceeded: false });
		expect(tracker.recordTurn(thinkingOnly)).toEqual({ streak: 1, exceeded: false });
		expect(tracker.recordTurn(commentaryOnly)).toEqual({ streak: 2, exceeded: true });

		const stops: AgentRunawayStopInfo[] = [];
		let turnNumber = 0;
		const stream = agentLoop(
			[{ role: "user", content: "Execute check", timestamp: 1 }],
			{ systemPrompt: "Test loop", messages: [] },
			{
				model: emptyTurnModel,
				convertToLlm,
				onRunawayStop: (info) => stops.push(info),
				getFollowUpMessages: async () =>
					turnNumber === 1 ? [{ role: "user", content: "Continue", timestamp: 2 }] : [],
			},
			undefined,
			() => {
				turnNumber += 1;
				const eventStream = createAssistantMessageEventStream();
				const emptyMsg = makeAssistantMessage([{ type: "thinking", thinking: `thought turn ${turnNumber}` }]);
				queueMicrotask(() => {
					eventStream.push({ type: "done", reason: "stop", message: emptyMsg });
				});
				return eventStream;
			},
		);

		for await (const _event of stream) {
			// drain stream
		}
		expect(turnNumber).toBe(2);
		expect(stops).toEqual([
			{
				reason: "consecutive_empty_replies",
				signature: "consecutive_empty_replies",
				repeats: 2,
			},
		]);

		// Reset across [empty, error, empty] continuations sharing one AgentLoopContinuationState: error resets the empty streak.
		const resetStops: AgentRunawayStopInfo[] = [];
		const sharedContinuationState = createAgentLoopContinuationState();
		const loopContext: AgentContext = {
			systemPrompt: "Reset check",
			messages: [{ role: "user", content: "Start", timestamp: 1 }],
		};
		const emitStreamTurn = (msg: AssistantMessage) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() =>
				s.push(
					msg.stopReason === "error"
						? { type: "error", reason: "error", error: msg }
						: { type: "done", reason: "stop", message: msg },
				),
			);
			return s;
		};
		const replies = [thinkingOnly, errorReply, commentaryOnly];
		for (let replyIdx = 0; replyIdx < replies.length; replyIdx++) {
			if (replyIdx > 0)
				loopContext.messages.push({ role: "user", content: `Continue ${replyIdx}`, timestamp: replyIdx + 1 });
			await runAgentLoopContinue(
				loopContext,
				{ model: emptyTurnModel, convertToLlm, onRunawayStop: (info) => resetStops.push(info) },
				async (ev) => {
					if (ev.type === "message_end") loopContext.messages.push(ev.message);
				},
				undefined,
				() => emitStreamTurn(replies[replyIdx]!),
				sharedContinuationState,
			);
		}
		expect(resetStops).toEqual([]);

		// Cross-continuation goal loop guard stops after 2 consecutive empty continuation passes.
		const goalStops: AgentRunawayStopInfo[] = [];
		let goalStatus: "active" | "blocked" = "active";
		const goalLoop = new GoalLoopController({
			getGoalRuntimeSnapshot: () => ({
				goalState: {
					...createGoalState({ goalId: "g-empty", userGoal: "Test", now: "2026-10-08T00:00:00Z" }),
					status: goalStatus,
				},
				continuation:
					goalStatus === "active"
						? {
								action: "continue",
								reasonCode: "goal_active",
								message: "active",
								openRequirementIds: [],
								blockedRequirementIds: [],
								satisfiedRequirementIds: [],
							}
						: {
								action: "stop",
								reasonCode: "goal_blocked",
								message: "blocked",
								openRequirementIds: [],
								blockedRequirementIds: [],
								satisfiedRequirementIds: [],
							},
				stallDetected: false,
				remainingMs: 0,
				inFlightWorkers: 0,
				workerClaims: [],
				learningDecisions: [],
			}),
			prompt: async () => ({ outcome: "completed", endedEmpty: true }),
			recordGoalContinuationFailure: () => undefined,
			markGoalBudgetLimited: () => undefined,
			onEmptyContinuationRunaway: (info) => {
				goalStops.push(info);
				goalStatus = "blocked";
			},
		});
		const goalResult = await goalLoop.continueGoalLoop({ maxTurns: 5, maxStallTurns: 10 });
		expect(goalResult.turnsSubmitted).toBe(2);
		expect(goalResult.stopReason).toBe("continuation_not_allowed");
		expect(goalStops).toEqual([
			{ reason: "consecutive_empty_replies", signature: "consecutive_empty_replies", repeats: 2 },
		]);
	});

	it("tracks retry/stall lost time, records worker backoff waits, and routes infra_degraded to E5b", async () => {
		const nowMs = { value: 100_000 };
		const tracker = new RunInfraDegradationTracker(80_000, () => nowMs.value);
		expect(tracker.snapshot()).toMatchObject({ degraded: false, lostMs: 0 });

		// Above minimum lostMs (10s) and above 10% ratio (12s / 20s = 60%)
		tracker.recordRetryWait(INFRA_DEGRADATION_MIN_LOST_MS - 2_000);
		tracker.recordStall(4_000);
		const snap = tracker.snapshot();
		expect(snap.lostMs).toBe(12_000);
		expect(snap.lostRatio).toBeGreaterThanOrEqual(INFRA_DEGRADATION_MIN_RATIO);
		expect(snap.degraded).toBe(true);

		const recordedEvents: AutonomyTelemetryEvent[] = [];
		const telemetry = new AutonomyTelemetry({
			getSessionManager: () => ({
				appendCustomEntry: (_type, data) => {
					recordedEvents.push(data as AutonomyTelemetryEvent);
					return "entry-1";
				},
				getEntries: () => [],
			}),
			getLastModelRouterDecision: () => undefined,
			getLastResearchLaneSkipReason: () => undefined,
			getCostSummary: () =>
				createSessionCostSummary({
					entries: [],
					dailyTotals: {
						ownCost: 0,
						reportedTotalCost: 0,
						spawnedCost: 0,
						historySummaryCost: 0,
						proactivityCost: 0,
						proactivitySpend: [],
						proactiveTurnWakes: 0,
						hostEventTurnWakes: 0,
						routineResultTurnWakes: 0,
						actAheadAttempts: 0,
						actAheadUsd: 0,
						totalCost: 0,
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						sessions: 0,
						reports: 0,
					},
					todayWindow: { startMs: 0, endMs: 1 },
				}),
			getGoalStateSnapshot: () => undefined,
			getActiveLaneCount: () => 0,
			getLearningAuditRecords: () => [],
		});
		telemetry.recordInfraDegradation({ ...snap, source: "worker", reasonCode: "infra_degraded" });
		expect(recordedEvents).toHaveLength(1);
		expect(recordedEvents[0]?.type).toBe(AUTONOMY_TELEMETRY_EVENT_TYPES.infraDegraded);

		await withRunInfraDegradationTracker(new RunInfraDegradationTracker(0, () => 25_000), async () => {
			recordActiveRunInfraRetryWait(9_000);
			recordActiveRunInfraStall(3_000);
		});

		const observedCallbacks: string[] = [];
		const baseRequest = {
			id: "worker-timeout-1",
			instructions: "Inspect pipeline configuration.",
			route: { tier: "cheap" as const, risk: "read-only" as const, confidence: 1, reasonCode: "test", reasons: [] },
			envelope: { id: "env-1", capabilities: ["filesystem.read" as const] },
		};

		const degradedOutcome = await runWorker({
			request: baseRequest,
			maxWallClockMs: 15,
			usageReportId: "usage-1",
			onInfraDegraded: (info) => observedCallbacks.push(info.reasonCode),
			complete: async ({ signal }) => {
				recordActiveRunInfraRetryWait(8_000);
				recordActiveRunInfraStall(4_000);
				await new Promise((resolve) => {
					if (signal.aborted) resolve(undefined);
					else signal.addEventListener("abort", () => resolve(undefined), { once: true });
				});
				throw new Error("timed out waiting on provider");
			},
		});
		expect(degradedOutcome.reasonCode).toBe("infra_degraded");
		expect(degradedOutcome.accepted).toBe(false);
		expect(observedCallbacks).toEqual(["infra_degraded"]);

		const cleanTimeoutOutcome = await runWorker({
			request: { ...baseRequest, id: "worker-timeout-2" },
			maxWallClockMs: 15,
			usageReportId: "usage-2",
			complete: async ({ signal }) => {
				await new Promise((resolve) => {
					if (signal.aborted) resolve(undefined);
					else signal.addEventListener("abort", () => resolve(undefined), { once: true });
				});
				throw new Error("timed out running workload");
			},
		});
		expect(cleanTimeoutOutcome.reasonCode).toBe("wall_clock_exceeded");

		// Worker backoff sleeps record directly into RunInfraDegradationTracker via runProviderCompletionWithBackoff.
		let virtualNow = 10_000;
		const virtualTimers: TimerPort = {
			...SYSTEM_TIMER_PORT,
			now: () => virtualNow,
			setTimeout: (cb, delayMs) => {
				queueMicrotask(() => {
					virtualNow += delayMs;
					cb();
				});
				return 1;
			},
			clearTimeout: () => undefined,
		};
		let backoffCalls = 0;
		const backoffTimeoutOutcome = await runWorker({
			request: { ...baseRequest, id: "worker-timeout-backoff" },
			maxWallClockMs: 15,
			usageReportId: "usage-3",
			nowMs: () => virtualNow,
			complete: async ({ signal }) => {
				await runProviderCompletionWithBackoff({
					provider: "anthropic",
					laneId: "worker-1",
					warn: () => undefined,
					signal,
					timers: virtualTimers,
					onAttemptFailure: () => undefined,
					attempt: async () => {
						backoffCalls += 1;
						if (backoffCalls === 1) {
							return {
								text: "",
								costUsd: 0,
								usage: createEmptyUsage(),
								stopReason: "error",
								errorMessage: "HTTP 503 try again in 12s",
							};
						}
						await new Promise((resolve) => {
							if (signal.aborted) resolve(undefined);
							else signal.addEventListener("abort", () => resolve(undefined), { once: true });
						});
						throw new Error("timed out on retry attempt");
					},
				});
				throw new Error("unreachable");
			},
		});
		expect(backoffTimeoutOutcome.reasonCode).toBe("infra_degraded");
		expect(backoffTimeoutOutcome.claim.summary).not.toContain("; infra_degraded");

		// Escalation policy: infra_degraded -> provider_transient -> E5b fallback model; wall_clock_exceeded -> time_exhausted.
		expect(WORKER_TIMEOUT_BLOCKERS.infra_degraded).toBe("provider_transient");
		expect(WORKER_TIMEOUT_BLOCKERS.wall_clock_exceeded).toBe("time_exhausted");
		const infraEscalation = decideNextAction({
			scope: "node",
			nodeId: "node-1",
			status: "failed",
			blocker: WORKER_TIMEOUT_BLOCKERS.infra_degraded,
			coverage: { required: ["req-1"], covered: [], uncovered: [{ id: "req-1", text: "Check" }] as never },
			writeCapable: false,
			modelRef: "harness/primary",
			thinking: "off",
			modelBound: false,
			candidates: [{ modelRef: "harness/primary" }, { modelRef: "harness/fallback" }],
			triedModelRefs: ["harness/primary"],
			escalations: [],
			settings: { enabled: true, maxRungs: 2 },
			executor: true,
			hostCheckable: [],
			budgetLeft: true,
		});
		expect(infraEscalation.exit).toBe("E5b");
		expect(infraEscalation.nextAction).toEqual(
			expect.objectContaining({
				kind: "rerun_uncovered",
				requirementIds: ["req-1"],
				modelRef: "harness/fallback",
				rung: 2,
			}),
		);
	});

	it("bounds read results cleanly, preserves UTF-8/single-line invariants, and avoids stale offsets", () => {
		const bigLines = Array.from({ length: 400 }, (_, index) => `line-${index + 1}: ${"x".repeat(40)}`).join("\n");
		const derived = boundReadResult(bigLines, { firstLine: 10 });
		expect(derived.truncated).toBe(true);
		expect(Buffer.byteLength(derived.text, "utf8")).toBeLessThanOrEqual(LOCAL_READ_RESULT_BYTES);
		const match = derived.text.match(
			/\[Partial result: evidence text limit reached\. Use offset=(\d+) to continue\.\]$/,
		);
		expect(match).not.toBeNull();
		const prefix = derived.text.slice(0, derived.text.lastIndexOf("\n[Partial result:"));
		const newlineCount = [...prefix].filter((ch) => ch === "\n").length;
		expect(derived.nextOffset).toBe(10 + newlineCount);
		expect(Number(match?.[1])).toBe(derived.nextOffset);

		// Unlined/filtered read never fabricates a stale pre-truncation offset.
		const unlined = boundReadResult(bigLines);
		expect(unlined.truncated).toBe(true);
		expect(unlined.nextOffset).toBeUndefined();
		expect(unlined.text).not.toContain("Use offset=");

		// Single >12KB line does not advance offset past line 1.
		const singleLongLine = "a".repeat(12_000);
		const single = boundReadResult(singleLongLine, { firstLine: 1 });
		expect(single.truncated).toBe(true);
		expect(single.nextOffset).toBeUndefined();
		expect(Buffer.byteLength(single.text, "utf8")).toBeLessThanOrEqual(LOCAL_READ_RESULT_BYTES);

		// Multi-byte UTF-8 boundary stays valid and strictly bounded.
		const utf8Lines = Array.from({ length: 200 }, (_, index) => `linha-${index + 1}: ${"é".repeat(35)}`).join("\n");
		expect(boundReadResult("\uFEFFshort").text).toBe("\uFEFFshort");
		const utf8Bounded = boundReadResult(`\uFEFF${utf8Lines}`, { firstLine: 1 });
		expect(utf8Bounded.text.startsWith("\uFEFF")).toBe(false);
		expect(utf8Bounded.truncated).toBe(true);
		expect(Buffer.byteLength(utf8Bounded.text, "utf8")).toBeLessThanOrEqual(LOCAL_READ_RESULT_BYTES);
		expect(utf8Bounded.text).not.toContain("\uFFFD");
	});
});
