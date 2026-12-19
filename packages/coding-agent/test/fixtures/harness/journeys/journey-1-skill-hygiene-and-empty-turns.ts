import "../builtin-install.ts";
import { join } from "node:path";
import { expect } from "vitest";
import { RUNAWAY_STOP_CUSTOM_TYPE } from "../../../../src/core/agent-session-contracts.ts";
import { ADVISORY_MAX_SKILL_LINES, FRONT_LOADED_TRIGGER_CHARS } from "../../../../src/core/context/skill-repair.ts";
import { createGoalState, type GoalState } from "../../../../src/core/goals/goal-state.ts";
import { appendGoalStateSnapshot } from "../../../../src/core/goals/session-goal-state.ts";
import {
	ORCHESTRATION_SCHEMA_VERSION,
	type OrchestrationProfile,
} from "../../../../src/core/orchestration/contracts.ts";
import { OrchestrationProfileStore } from "../../../../src/core/orchestration/profile-store.ts";
import { DEFAULT_AUTO_DISCOVERED_SKILL_HEADERS } from "../../../../src/core/skill-header-discovery.ts";
import { createReadToolDefinition } from "../../../../src/core/tools/read.ts";
import {
	createReadOperationFactory,
	LOCAL_READ_RESULT_BYTES,
} from "../../../../src/core/util/read-operation-context.ts";
import { createBarrier, HARNESS_PROVIDER, type ScriptedRequest } from "../scripted-provider.ts";
import { HARNESS_PROJECT_CWD, type HarnessWorld, projectPath, withDeadline } from "../session-fixture.ts";
import { carriesTask, delegateStart, handoffBlocks } from "./journey-9-shared.ts";
import { ICM_INTAKE_JUDGMENTS } from "./shared.ts";

const NOW = "2026-10-08T00:00:00.000Z";
const WORKER_TASK = "Inspect Limits file silently without hijacking root goal.";
const J1_READ_PATH = projectPath("docs", "j1-bounded-large.txt");

const GOAL_STEP_JUDGMENTS = {
	objective_coherent: { kind: "noul", probability: 0.97 },
	ambiguity_severity: { kind: "score", level: 0, confidence: 1 },
	missing_information: { kind: "noul", probability: 0.02 },
	acceptance_complete: { kind: "noul", probability: 0.97 },
	grounding_sufficient: { kind: "noul", probability: 0.97 },
	work_remaining: { kind: "noul", probability: 0.97 },
	missing_work_class: { kind: "choice", choice: "implement", confidence: 0.97 },
	evidence_sufficient: { kind: "noul", probability: 0.02 },
	semantic_progress: { kind: "score", level: 1, confidence: 0.97 },
	strategy_repetition: { kind: "noul", probability: 0.02 },
	context_stale: { kind: "noul", probability: 0.02 },
	independent_worker_required: { kind: "noul", probability: 0.02 },
	capability_escalation_required: { kind: "noul", probability: 0.02 },
	capability_gap_suspected: { kind: "noul", probability: 0.02 },
	completion_plausible: { kind: "noul", probability: 0.02 },
	step_relevant: { kind: "noul", probability: 0.97 },
	evidence_sufficient_to_act: { kind: "noul", probability: 0.97 },
	unsupported_assumption_present: { kind: "noul", probability: 0.02 },
	route: { kind: "choice", choice: "reason", confidence: 0.97 },
	action_accomplished_step: { kind: "noul", probability: 0.02 },
	conclusions_supported: { kind: "noul", probability: 0.97 },
	scope_violation: { kind: "noul", probability: 0.02 },
	unrelated_behavior_change: { kind: "noul", probability: 0.02 },
	replan_required: { kind: "noul", probability: 0.02 },
	next_status: { kind: "choice", choice: "continue", confidence: 0.97 },
} as const;

function extractVersionFromInspect(textOutput: string): string {
	const match = /\(version ([^)]+)\)/.exec(textOutput);
	if (!match?.[1]) throw new Error(`Missing version in inspect output: ${textOutput}`);
	return match[1];
}

function batchToolResult(request: ScriptedRequest, toolCallId: string): { isError: boolean; text: string } {
	for (let i = request.context.messages.length - 1; i >= 0; i--) {
		const msg = request.context.messages[i];
		if (msg?.role === "toolResult" && msg.toolCallId === toolCallId) {
			return {
				isError: msg.isError,
				text: msg.content.map((b) => (b.type === "text" ? b.text : b.type)).join("\n"),
			};
		}
	}
	throw new Error(`Missing toolResult for ${toolCallId}`);
}

/**
 * Verifies composed interactions for:
 * - Subleg A: Consecutive thinking-only empty replies trigger one-shot goal recovery then durable block on the root goal,
 *   while an isolated worker running on the foreground model with empty replies never hijacks the root goal.
 * - Subleg B: Turn-start skill discovery enforces top-3 and cross-turn Jaccard dedup, while `skill repair` rejects leaked
 *   session identifiers and surfaces length/line advisory warnings.
 * - Subleg C: Bounded `read` continuation aligns `offset=<N>` with `details.nextOffset` without skipping lines.
 */
export async function runJourney1SkillHygieneAndEmptyTurnsPhase(world: HarnessWorld): Promise<void> {
	const trace = world.trace;

	// --- Subleg A: Worker isolation on foreground model + root consecutive_empty_replies runaway guard ---
	const sublegADir = `${world.agentDir}-j1-empty-guard`;
	const profileStore = new OrchestrationProfileStore({
		agentDir: sublegADir,
		cwd: HARNESS_PROJECT_CWD,
		projectTrusted: false,
	});
	const fgWorkerProfile: OrchestrationProfile = {
		schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
		profileId: "j1-fg-worker",
		description: "Read-only worker pinned to foreground root model.",
		role: "explorer",
		modelPolicy: {
			mode: "fixed",
			candidates: [{ provider: HARNESS_PROVIDER, modelId: "root", thinkingLevel: "off" }],
		},
		capabilityCeiling: ["filesystem.read"],
		readOnly: true,
		toolNames: ["read"],
		resourceProfileNames: [],
		dispatchProfileIds: [],
		budget: { maxTokens: 100_000 },
		maxConcurrent: 1,
		leaseTtlMs: 60_000,
		requireIndependentVerification: false,
		createdAt: NOW,
		updatedAt: NOW,
	};
	profileStore.save(fgWorkerProfile, "global");

	const smA = world.createSessionManager(sublegADir);
	const initialGoal: GoalState = createGoalState({
		goalId: "j1-empty-guard-goal",
		userGoal: "Finish checking configuration cleanly.",
		now: NOW,
	});
	appendGoalStateSnapshot(smA, initialGoal);

	const workerDone = createBarrier();
	const isRootSkillSurface = (request: ScriptedRequest): boolean =>
		Boolean(request.context.tools?.some((tool) => tool.name === "skill"));
	const isFgWorkerRequest = (request: ScriptedRequest): boolean =>
		carriesTask(WORKER_TASK)(request) && !isRootSkillSurface(request);
	world.provider.enqueueTrack(
		"j1-a-root",
		"root",
		isRootSkillSurface,
		{
			name: "j1-a-delegate-start",
			reply: {
				content: [delegateStart("j1-a-del-call", { profileId: "j1-fg-worker", instructions: WORKER_TASK })],
				stopReason: "toolUse",
			},
		},
		{ name: "j1-a-delegate-started-reply", reply: { content: [{ type: "text", text: "Worker started." }] } },
		{
			name: "j1-a-worker-handoff",
			maxRequests: 6,
			until: (request) => {
				if (handoffBlocks(request).length === 0) return false;
				workerDone.release();
				return true;
			},
			reply: { content: [{ type: "text", text: "Worker finished without affecting root goal." }] },
		},
		{ name: "j1-a-interrupted", reply: { content: [], stopReason: "aborted" } },
		// A fresh manual continuation after interruption gets its own empty-turn guard.
		{
			name: "j1-a-root-empty-1",
			reply: { content: [{ type: "thinking", thinking: "silent 1" }], stopReason: "stop" },
		},
		{
			name: "j1-a-root-empty-2",
			reply: { content: [{ type: "thinking", thinking: "silent 2" }], stopReason: "stop" },
		},
		{
			name: "j1-a-root-empty-3",
			reply: { content: [{ type: "thinking", thinking: "silent 3" }], stopReason: "stop" },
		},
		{
			name: "j1-a-root-empty-4",
			reply: { content: [{ type: "thinking", thinking: "silent 4" }], stopReason: "stop" },
		},
	);
	world.provider.enqueueTrack(
		"j1-a-worker-empty",
		"root",
		isFgWorkerRequest,
		{
			name: "j1-a-worker-empty-1",
			reply: { content: [{ type: "thinking", thinking: "w silent 1" }], stopReason: "stop" },
		},
		{
			name: "j1-a-worker-empty-2",
			reply: { content: [{ type: "thinking", thinking: "w silent 2" }], stopReason: "stop" },
		},
	);
	world.systemOne.enterPhase("j1-empty-guard", {
		...ICM_INTAKE_JUDGMENTS,
		...GOAL_STEP_JUDGMENTS,
	});

	const createdA = await world.createRootSession("root", {
		agentDir: sublegADir,
		sessionManager: smA,
		settings: {
			autonomy: { mode: "full", goalAutoContinue: false },
			proactivity: { enabled: false },
			autoLearn: { enabled: false },
		},
	});
	const sessionA = createdA.session;
	try {
		await withDeadline(
			trace,
			"J1 empty worker isolation turn",
			sessionA.prompt("Start the foreground-model worker to check Limits without touching the goal."),
		);
		await withDeadline(trace, "J1 empty worker settled", workerDone.promise);
		await withDeadline(trace, "J1 empty worker idle", sessionA.waitForForegroundIdle());

		// Root goal must remain active with ZERO runaway_stop entries from the isolated worker.
		expect(sessionA.getGoalStateSnapshot()?.status, "worker empty turns never hijack root goal").toBe("active");
		expect(
			smA.getEntries().filter((e) => e.type === "custom" && e.customType === RUNAWAY_STOP_CUSTOM_TYPE),
		).toHaveLength(0);

		// Both loop modes reject an invalid limit before a turn, even when the deadline has also elapsed.
		const before = sessionA.getGoalStateSnapshot();
		const attempt = (maxTurns: number) => {
			let now = 0;
			return sessionA.continueGoalLoop({
				maxTurns,
				maxStallTurns: 10,
				maxWallClockMinutes: 1,
				now: () => (now += 60_000),
			});
		};
		for (const limit of [-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
			await attempt(limit).then(
				() => expect.fail(`Invalid maxTurns was admitted: ${limit}`),
				(error: unknown) =>
					trace.claimRejection(error, /^Goal continuation maxTurns must be a non-negative safe integer/),
			);
		}
		await expect(attempt(0)).resolves.toMatchObject({ turnsSubmitted: 0, stopReason: "wall_clock_budget_reached" });
		expect(sessionA.getGoalStateSnapshot()).toEqual(before);

		const interrupted = await withDeadline(
			trace,
			"J1 interrupted after admission",
			sessionA.continueGoalLoop({ maxTurns: 2, maxStallTurns: 10 }),
		);
		expect(interrupted).toMatchObject({ stopReason: "turn_interrupted", turnsSubmitted: 1 });
		expect(sessionA.getGoalStateSnapshot()?.continuationTurnsUsed).toBe((before?.continuationTurnsUsed ?? 0) + 1);

		const loopResult = await withDeadline(
			trace,
			"J1 root empty continuation loop",
			sessionA.continueGoalLoop({ maxTurns: 6, maxStallTurns: 10 }),
		);
		expect(loopResult.turnsSubmitted).toBe(4);
		expect(loopResult.stopReason).toBe("continuation_not_allowed");
		const finalGoal = sessionA.getGoalStateSnapshot();
		expect(finalGoal?.status).toBe("blocked");
		expect(finalGoal?.blockedReason).toContain("consecutive_empty_replies:");
		const runawayEntries = smA
			.getEntries()
			.filter((e) => e.type === "custom" && e.customType === RUNAWAY_STOP_CUSTOM_TYPE);
		expect(runawayEntries).toHaveLength(2);
		expect(await world.disposeSessionInBody(sessionA), "subleg A disposes cleanly").toBeUndefined();
		trace.mark("root", "j1.consecutive-empty-replies-and-worker-isolation");
	} catch (error) {
		await world.disposeSessionInBody(sessionA).catch(() => undefined);
		throw error;
	}

	// --- Subleg B: Skill discovery top-3 + cross-turn dedup + `skill repair` hygiene & warnings ---
	const sublegBDir = `${world.agentDir}-j1-skill-hygiene`;
	const skillsDir = join(sublegBDir, "skills");
	const seededSkills: ReadonlyArray<readonly [string, string, string]> = [
		[
			"j1-alpha-primary",
			"Audit deployment pipeline canary stages checksums and rollout checks.",
			"Run canary checks.",
		],
		[
			"j1-alpha-mirror",
			"Audit deployment pipeline canary stages checksums and rollout checks.",
			"Run mirror checks.",
		],
		["j1-alpha-tests", "Validate automated pipeline unit and integration verification suites.", "Run test checks."],
		[
			"j1-alpha-builds",
			"Inspect compiler build outputs, bundle sizes, and artifact signatures.",
			"Run build checks.",
		],
		["j1-alpha-metrics", "Review pipeline latency histograms and error rate budgets.", "Run metric checks."],
	];
	for (const [name, desc, body] of seededSkills) {
		const dir = join(skillsDir, name);
		world.io.mkdirSync(dir, { recursive: true });
		world.io.writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\n\n${body}\n`);
	}
	const smB = world.createSessionManager(sublegBDir);
	const observedDiscoveredTurn1: string[] = [];
	const observedDiscoveredTurn2: string[] = [];
	const extractDiscoveredNames = (request: ScriptedRequest): string[] => {
		const wire = JSON.stringify(request.context.messages);
		return Array.from(
			wire.matchAll(/DISCOVERED SKILL \[(?:\d+|skill-[^\]]+)\] \\"(j1-alpha-[^"\\]+)\\"/g),
			(m) => m[1]!,
		);
	};
	const longDesc = "Deploy pipeline ".repeat(20).trim();
	const longBody = Array.from({ length: ADVISORY_MAX_SKILL_LINES + 5 }, (_, idx) => `Step ${idx + 1}`).join("\n");
	let capturedVersion = "";

	world.provider.enqueue(
		"root",
		{
			name: "j1-b-discovery-turn-1",
			check: (request) => {
				observedDiscoveredTurn1.push(...extractDiscoveredNames(request));
			},
			reply: { content: [{ type: "text", text: "Noted." }] },
		},
		{
			name: "j1-b-discovery-turn-2",
			check: (request) => {
				observedDiscoveredTurn2.push(...extractDiscoveredNames(request));
			},
			reply: { content: [{ type: "text", text: "Noted." }] },
		},
		{
			name: "j1-b-skill-load",
			reply: {
				content: [
					{
						type: "toolCall",
						id: "j1-b-load",
						name: "skill",
						arguments: { action: "load", name: "j1-alpha-tests" },
					},
				],
				stopReason: "toolUse",
			},
		},
		{
			name: "j1-b-skill-inspect",
			check: (request) => {
				expect(batchToolResult(request, "j1-b-load").isError).toBe(false);
			},
			reply: {
				content: [
					{
						type: "toolCall",
						id: "j1-b-inspect",
						name: "skill",
						arguments: { action: "inspect", name: "j1-alpha-tests" },
					},
				],
				stopReason: "toolUse",
			},
		},
		{
			name: "j1-b-skill-final",
			check: (request) => {
				const inspected = batchToolResult(request, "j1-b-inspect");
				expect(inspected.isError).toBe(false);
				capturedVersion = extractVersionFromInspect(inspected.text);
			},
			reply: { content: [{ type: "text", text: "Noted." }] },
		},
	);
	world.systemOne.enterPhase("j1-skill-hygiene", {
		...ICM_INTAKE_JUDGMENTS,
		carries_0: { kind: "noul", probability: 0.02 },
	});

	const createdB = await world.createRootSession("root", {
		agentDir: sublegBDir,
		sessionManager: smB,
		settings: {
			autonomy: { mode: "full" },
			autoLearn: { enabled: true },
			proactivity: { enabled: false },
		},
	});
	const sessionB = createdB.session;
	try {
		await withDeadline(
			trace,
			"J1 skill discovery turn 1",
			sessionB.prompt("Audit deployment pipeline canary stages checksums and verification builds metrics."),
		);
		expect(
			observedDiscoveredTurn1.length,
			"turn 1 auto-discovery stays within DEFAULT_AUTO_DISCOVERED_SKILL_HEADERS",
		).toBeLessThanOrEqual(DEFAULT_AUTO_DISCOVERED_SKILL_HEADERS);
		expect(observedDiscoveredTurn1.length).toBeGreaterThan(0);
		expect(
			observedDiscoveredTurn1.includes("j1-alpha-primary") && observedDiscoveredTurn1.includes("j1-alpha-mirror"),
		).toBe(false);

		await withDeadline(
			trace,
			"J1 skill discovery turn 2",
			sessionB.prompt("Check pipeline canary stages checksums."),
		);
		expect(
			observedDiscoveredTurn2.includes("j1-alpha-primary") && observedDiscoveredTurn2.includes("j1-alpha-mirror"),
			"near-duplicate skill mirror stays suppressed across turns",
		).toBe(false);

		await withDeadline(trace, "J1 skill load and inspect", sessionB.prompt("Load and inspect j1-alpha-tests."));

		// Drive repair directly via the session's registered skill tool using the inspected version to verify both
		// hard rejection on leaked `/sessions/...` and surfaced warnings on long repaired descriptions/bodies.
		const skillTool = sessionB.agent.state.tools.find((tool) => tool.name === "skill");
		if (!skillTool) throw new Error("Missing registered skill tool on session.");
		expect(capturedVersion.length).toBeGreaterThan(0);

		const badRepair = await skillTool.execute(
			"j1-b-direct-bad",
			{
				action: "repair",
				name: "j1-alpha-tests",
				expectedVersion: capturedVersion,
				body: "Read /sessions/abc12345678/trace.jsonl first.",
			},
			new AbortController().signal,
			undefined,
		);
		const badText = badRepair.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
		expect((badRepair as { isError?: boolean }).isError).toBe(true);
		expect(badText).toMatch(/session/i);

		const warnedRepair = await skillTool.execute(
			"j1-b-direct-warn",
			{
				action: "repair",
				name: "j1-alpha-tests",
				expectedVersion: capturedVersion,
				description: longDesc,
				body: longBody,
			},
			new AbortController().signal,
			undefined,
		);
		const warnText = warnedRepair.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
		expect((warnedRepair as { isError?: boolean }).isError).not.toBe(true);
		expect(warnText).toContain("skill repaired: j1-alpha-tests");
		expect(warnText).toContain("Warnings:");
		expect(warnText).toContain(`${ADVISORY_MAX_SKILL_LINES}`);
		expect(warnText).toContain(`${FRONT_LOADED_TRIGGER_CHARS}`);

		expect(await world.disposeSessionInBody(sessionB), "subleg B disposes cleanly").toBeUndefined();
		trace.mark("root", "j1.skill-discovery-dedup-and-repair-hygiene");
	} finally {
		for (const [name] of seededSkills) {
			world.io.rmSync(join(skillsDir, name), { recursive: true, force: true });
		}
	}

	// --- Subleg C: Bounded read continuation ---
	world.io.mkdirSync(projectPath("docs"), { recursive: true });
	const largeContent = Array.from(
		{ length: 300 },
		(_, idx) => `line ${idx + 1}: ${"payload-".repeat(6)}${idx + 1}`,
	).join("\n");
	world.io.writeFileSync(J1_READ_PATH, `${largeContent}\n`);
	try {
		const readTool = createReadToolDefinition(HARNESS_PROJECT_CWD, {
			readOperation: createReadOperationFactory({
				signal: new AbortController().signal,
				authorizePath: async () => undefined,
				authorizeSubtree: async () => undefined,
				isCurrent: () => true,
				observe: () => undefined,
			}),
		});
		const first = await readTool.execute(
			"j1-c-read-1",
			{ path: "docs/j1-bounded-large.txt", offset: 1 },
			new AbortController().signal,
			undefined,
			undefined as never,
		);
		const firstText = first.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
		expect(Buffer.byteLength(firstText, "utf8")).toBeLessThanOrEqual(LOCAL_READ_RESULT_BYTES);
		const match = firstText.match(/Use offset=(\d+) to continue\./);
		expect(match?.[1]).toBeTruthy();
		const nextOffset = Number(match![1]);
		expect((first.details as { truncated?: boolean; nextOffset?: number })?.truncated).toBe(true);
		expect((first.details as { nextOffset?: number })?.nextOffset).toBe(nextOffset);

		const second = await readTool.execute(
			"j1-c-read-2",
			{ path: "docs/j1-bounded-large.txt", offset: nextOffset },
			new AbortController().signal,
			undefined,
			undefined as never,
		);
		const secondText = second.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
		expect(secondText.startsWith(`line ${nextOffset}:`), `resumes at exact line ${nextOffset}`).toBe(true);
		trace.mark("root", "j1.bounded-read-continuation");
	} finally {
		world.io.rmSync(J1_READ_PATH, { force: true });
	}
}
