import "../builtin-install.ts";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createEmptyUsage } from "@caupulican/pi-ai";
import { expect } from "vitest";
import { orchestrationEventStoreDir, ownerOrchestrationHome } from "../../../../src/core/agent-paths.ts";
import type { AgentSession } from "../../../../src/core/agent-session.ts";
import type { BackgroundToolTaskRecord } from "../../../../src/core/background-tool-task-controller.ts";
import { loadBackgroundToolTaskRecordsNewestFirst } from "../../../../src/core/background-tool-task-idempotency.ts";
import { ExhaustedProviderRegistry } from "../../../../src/core/billing-failover-controller.ts";
import { WorkerConversationStore } from "../../../../src/core/delegation/worker-conversation-store.ts";
import { readWorkerMailboxRecord, workerMailboxPath } from "../../../../src/core/delegation/worker-mailbox-record.ts";
import { WORKER_TERMINAL_OUTPUT_INLINE_BYTES } from "../../../../src/core/delegation/worker-terminal-output-artifact.ts";
import type { WorkerTerminalDeliveryInterposer } from "../../../../src/core/foreground-terminal-handoff-controller.ts";
import { getLatestGoalStateSnapshot } from "../../../../src/core/goals/session-goal-state.ts";
import {
	ORCHESTRATION_SCHEMA_VERSION,
	type OrchestrationProfile,
} from "../../../../src/core/orchestration/contracts.ts";
import { OrchestrationProfileStore } from "../../../../src/core/orchestration/profile-store.ts";
import type { ProviderAdmissionWaitEvent } from "../../../../src/core/provider-admission/gate.ts";
import { providerAdmissionDir } from "../../../../src/core/provider-admission/ledger.ts";
import { SERIAL_CALL_HINT_PREFIX } from "../../../../src/core/serial-call-hint.ts";
import { isRecordObject } from "../../../../src/core/util/value-guards.ts";
import type { WaitEndReport } from "../../../../src/core/util/wait.ts";
import { VerificationObligationTracker } from "../../../../src/kernel/verification-obligations.ts";
import type { ScriptedRequest } from "../scripted-provider.ts";
import { calls, createBarrier, fail, text } from "../scripted-provider.ts";
import { HARNESS_PROJECT_CWD, type HarnessWorld, projectPath, withDeadline } from "../session-fixture.ts";
import { scriptRequirementCheckSpawn } from "./journey-9-shared.ts";

/**
 * The real proper-lockfile runs its exclusion and lease logic; only its filesystem is redirected to the
 * active world's virtual fs through the library's own `fs` option, so no lock directory reaches disk.
 * The library's CJS export object is the one production's default import receives, so its functions
 * are rebound in place rather than through an ESM module mock.
 */
import {
	agentIdForTrack,
	assertBatchOk,
	assertCompletionRuleVisible,
	backgroundTaskIdOf,
	CAPTURED_ACCESS,
	CHECKPOINT_SUMMARY,
	delegateResultTexts,
	dynamicCalls,
	expectOwnerWords,
	FILES_CHANGED_CLAIMS,
	handoffFor,
	LIMITS_PATH,
	lanesOf,
	lastToolResultDetails,
	latestAgentIdForTrack,
	latestBatchResults,
	mailboxMessagesOf,
	matchedSubmitReceiptIn,
	NO_DELIVERY_CLAIMS,
	persistedGenerationText,
	receiptsOf,
	rejectionOf,
	requestTexts,
	settlementFacts,
	toolOutcomes,
} from "./shared.ts";

export async function runJourney2OrchestrationPhase(world: HarnessWorld): Promise<void> {
	const VITEST_COMMAND = "vitest run test/limits.test.ts";
	const nativeCriterion = `Run ${JSON.stringify(VITEST_COMMAND)} and require exit code 0.`;
	const goalRequest = world.systemOne.enabled
		? "Goal: set MAX_RETRIES to 5 in the limits file. Dispatch agents to confirm it and report back."
		: nativeCriterion;
	const trace = world.trace;
	const allReported = createBarrier();
	const workersMayRead = createBarrier();
	let blockedAgentId: string | undefined;
	let mainBeforeApproval: string | undefined;
	const scratchDir = projectPath("scratch");
	const scratchGit = `${scratchDir}/.git`;
	let orchestrationRoot: AgentSession | undefined;
	// The same captured reference, in a second world: its own file resolves, and the first world's file does not.
	await expect(CAPTURED_ACCESS(LIMITS_PATH, constants.R_OK)).resolves.toBeUndefined();
	expect(
		(await rejectionOf(CAPTURED_ACCESS(projectPath("src", "copy-source.ts"), constants.R_OK)))?.message,
	).toContain("virtual filesystem");

	world.provider.enqueue(
		"root",
		calls("goal-start", [
			{
				id: "goal-1",
				name: "goal",
				arguments: {
					action: "start",
					goalId: "limits-goal",
					userGoal: world.systemOne.enabled ? "Set MAX_RETRIES to 5." : nativeCriterion,
				},
			},
		]),
		calls("goal-requirement", [
			{
				id: "goal-2",
				name: "goal",
				arguments: {
					action: "add_requirement",
					text: world.systemOne.enabled ? "MAX_RETRIES equals 5" : nativeCriterion,
				},
			},
		]),
		calls("dispatch-three", [
			{
				id: "dispatch-a",
				name: "delegate",
				arguments: {
					action: "start",
					model: { provider: "harness-script", modelId: "worker-a" },
					instructions: "Inspect the limits file and report whether the retry count is confirmed.",
				},
			},
			{
				id: "dispatch-b",
				name: "delegate",
				arguments: {
					action: "start",
					model: { provider: "harness-script", modelId: "worker-b" },
					instructions: "Inspect the limits file and report the current value.",
				},
			},
			{
				id: "dispatch-c",
				name: "delegate",
				arguments: {
					action: "start",
					model: { provider: "harness-script", modelId: "worker-c" },
					instructions: "Inspect the limits file and report the current value.",
				},
			},
		]),
		calls("status-overlap", [{ id: "status-overlap-1", name: "worktree_sync", arguments: { action: "status" } }]),
		{
			name: "overlap-checked",
			check: (request) => {
				const root = orchestrationRoot;
				if (root === undefined) throw new Error("the root session is not created yet");
				const lanes = lanesOf(lastToolResultDetails(root, "worktree_sync"));
				const bound = lanes.flatMap((lane) => (lane.boundLaneId === undefined ? [] : [lane.boundLaneId]));
				const agents = ["worker-a", "worker-b", "worker-c"].map((track) => agentIdForTrack(request, track));
				if (bound.length !== agents.length || !agents.every((id) => bound.includes(id))) {
					throw new Error(`worker lanes are not bound to their agents: ${JSON.stringify(lanes)}`);
				}
				const paths = lanes.map((lane) => lane.worktreePath);
				if (new Set(paths).size !== paths.length) throw new Error(`lane checkouts collide: ${paths.join(", ")}`);
				// Approval while the workers are active: a harmless scratch .git is removed only after the operator approves it.
				mainBeforeApproval = world.git.refSha("refs/heads/main");
				world.io.mkdirSync(scratchDir, { recursive: true });
				world.io.writeFileSync(scratchGit, "gitdir: nowhere\n");
			},
			reply: {
				content: [
					{
						type: "toolCall",
						id: "bash-denied-1",
						name: "bash",
						arguments: { command: "rm -rf scratch/.git" },
					},
				],
				stopReason: "toolUse",
			},
		},
		{
			name: "approval-denied-reported",
			check: (request) => {
				const denied = latestBatchResults(request).find((result) => result.toolName === "bash");
				if (!denied?.isError || !denied.text.includes("grant")) {
					throw new Error(
						`the denied removal was not refused by the authority gate: ${denied?.text ?? "no result"}`,
					);
				}
				if (world.shell.requests.length !== 0 || !world.io.existsSync(scratchGit)) {
					throw new Error("a denied removal reached the shell or removed the scratch .git");
				}
			},
			reply: {
				content: [
					{ type: "toolCall", id: "read-between-approval", name: "read", arguments: { path: LIMITS_PATH } },
				],
				stopReason: "toolUse",
			},
		},
		{
			name: "approval-read-between",
			check: (request) => {
				assertBatchOk(request, "approval-denied-reported");
				if (!orchestrationRoot) throw new Error("the root session is not created yet");
				orchestrationRoot.grantEdge("destructive.fs", "operator");
			},
			reply: {
				content: [
					{
						type: "toolCall",
						id: "bash-approved-1",
						name: "bash",
						arguments: { command: "rm -rf scratch/.git" },
					},
				],
				stopReason: "toolUse",
			},
		},
		{
			name: "approval-approved-reported",
			check: (request) => {
				assertBatchOk(request, "approval-read-between");
				if (world.shell.requests.length !== 1 || world.io.existsSync(scratchGit)) {
					throw new Error("the approved removal did not run exactly once");
				}
				if (
					world.git.refSha("refs/heads/main") !== mainBeforeApproval ||
					!world.io.existsSync(projectPath(".git"))
				) {
					throw new Error("the approval touched the main repository");
				}
				workersMayRead.release();
			},
			reply: { content: [{ type: "text", text: "Dispatched three agents; waiting for their reports." }] },
		},
		{
			name: "follow-up-blocked-agent",
			reply: (request) => {
				const blockedAgent = agentIdForTrack(request, "worker-a");
				blockedAgentId = blockedAgent;
				return {
					content: [
						{
							type: "toolCall",
							id: "follow-a",
							name: "delegate",
							arguments: {
								action: "follow_up",
								agentId: blockedAgent,
								message: "The confirmed retry count is 5.",
							},
						},
					],
					stopReason: "toolUse",
				};
			},
		},
		text("root-after-follow-up", "Reply sent to the blocked agent."),
		// Terminal handoffs may coalesce into fewer root turns, so the step stays at the head until the
		// production context carries every worker's successful terminal handoff.
		{
			name: "reports-received",
			until: (request) => {
				const handoffs = request.context.messages
					.flatMap((message) =>
						message.role === "user" && typeof message.content !== "string" ? message.content : [],
					)
					.map((block) => (block.type === "text" ? block.text : ""))
					.filter((text) => text.includes("Background worker terminal handoff"))
					.join("\n");
				const done = [
					/- mailbox-turn-[0-9a-f]+: succeeded reason=worker_completed[\s\S]*?Retry count confirmed as 5\./,
					/- worker-2: succeeded/,
					/- worker-3: succeeded/,
				].every((pattern) => pattern.test(handoffs));
				if (done) allReported.release();
				return done;
			},
			reply: (request) => {
				const handoffs = JSON.stringify(request.context.messages);
				const done = /- worker-3: succeeded/.test(handoffs);
				return {
					content: [
						{
							type: "text",
							text: done ? "All three agents reported." : "Waiting for the remaining reports.",
						},
					],
				};
			},
		},
	);
	world.provider.enqueue(
		"worker-a",
		{
			name: "worker-a-read",
			gate: workersMayRead.promise,
			reply: {
				content: [{ type: "toolCall", id: "wa-read", name: "read", arguments: { path: LIMITS_PATH } }],
				stopReason: "toolUse",
			},
		},
		calls("worker-a-blocked", [
			{
				id: "wa-report-blocked",
				name: "submit_report",
				arguments: {
					status: "blocked",
					summary: "Need the owner to confirm the retry count.",
					blockers: ["Owner must confirm the retry count."],
				},
			},
		]),
		calls("worker-a-resumed", [
			{
				id: "wa-report",
				name: "submit_report",
				arguments: { status: "completed", summary: "Retry count confirmed as 5." },
			},
		]),
	);
	world.provider.enqueue(
		"worker-b",
		{
			name: "worker-b-read",
			gate: workersMayRead.promise,
			reply: {
				content: [{ type: "toolCall", id: "wb-read", name: "read", arguments: { path: LIMITS_PATH } }],
				stopReason: "toolUse",
			},
		},
		calls("worker-b-report", [
			{
				id: "wb-report",
				name: "submit_report",
				arguments: { status: "completed", summary: "Current value is 3." },
			},
		]),
	);
	world.provider.enqueue(
		"worker-c",
		{
			name: "worker-c-read",
			gate: workersMayRead.promise,
			reply: {
				content: [{ type: "toolCall", id: "wc-read", name: "read", arguments: { path: LIMITS_PATH } }],
				stopReason: "toolUse",
			},
		},
		calls("worker-c-report", [
			{
				id: "wc-report",
				name: "submit_report",
				arguments: { status: "completed", summary: "Current value is 3." },
			},
		]),
	);

	// File-backed root: the checkpoint below reopens it from its session file, as its owner would after a restart.
	// This operator drives the bounded cycle manually. The reopened session below uses the normal idle delay.
	let created = await world.createRootSession("root", {
		sessionManager: world.createSessionManager(),
		settings: { autonomy: { goalAutoContinueDelayMs: 60_000 } },
	});
	let session = created.session;
	orchestrationRoot = session;
	const warnings: string[] = [];
	session.subscribe((event) => {
		if (event.type === "warning") warnings.push(event.message);
	});
	trace.mark("root", "session.created");

	// The goal turn: the owner's request is not small talk and names no tool or delivery rule; before any
	// worker reports, no action has accomplished the step, so postflight holds the plan on `continue`.
	// Owner-word oracle for each phase: the owner words System One classifies must be this phase's own inputs, and the
	// previous intent must be the native ledger's. The expected values come from scenario literals and the session's entries.
	const ownerWords = (...userRequests: string[]) =>
		expectOwnerWords({
			sessionManager: () => created.sessionManager,
			userRequests,
			optionalToolNames: ["secret_store"],
		});
	world.systemOne.enterPhase(
		"orchestration-goal",
		{
			scope_requested: { kind: "noul", probability: 0.97 },
			capabilities_authorized: { kind: "noul", probability: 0.02 },
			changes_model_pools: { kind: "noul", probability: 0.02 },
			local_commits_only: { kind: "noul", probability: 0.02 },
			lifts_delivery_block: { kind: "noul", probability: 0.02 },
			full_handoff: { kind: "noul", probability: 0.02 },
			optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
			action_accomplished_step: { kind: "noul", probability: 0.02 },
			conclusions_supported: { kind: "noul", probability: 0.97 },
			scope_violation: { kind: "noul", probability: 0.02 },
			unrelated_behavior_change: { kind: "noul", probability: 0.02 },
			replan_required: { kind: "noul", probability: 0.02 },
			next_status: { kind: "choice", choice: "continue", confidence: 0.97 },
		},
		{
			expect: ownerWords(goalRequest),
		},
	);
	trace.mark("root", "owner.task");
	// The scratch removal reaches the shell only after the owner grant is on the branch.
	world.shell.enqueue({
		name: "approved-scratch-removal",
		command: "rm -rf scratch/.git",
		cwd: HARNESS_PROJECT_CWD,
		output: "",
		exitCode: 0,
		effect: () => {
			world.io.rmSync(scratchGit, { force: true });
		},
	});
	await withDeadline(trace, "orchestration task turn", session.prompt(goalRequest));
	trace.mark("root", "owner.task.settled");
	expect(session.revokeEdge("destructive.fs")).toBe(true);
	// Delegation admission is observable as soon as the dispatch turn settles: every start must be admitted.
	const admissions = delegateResultTexts(session);
	expect(
		admissions.map((text) => text.includes("delegate started (running)")),
		`delegate admission outcomes\n${toolOutcomes(session)}\nwarnings: ${warnings.join(" | ")}`,
	).toEqual([true, true, true]);

	await withDeadline(trace, "all agent reports delivered", allReported.promise, 30_000).catch((error: unknown) => {
		throw new Error(`${error instanceof Error ? error.message : String(error)}\n${toolOutcomes(session)}`);
	});
	trace.mark("root", "all-reports-received");
	// Durable receipt, read from the persisted mailbox file rather than from scripted claims: the follow-up the operator sent
	// to the blocked agent is delivered, and its control receipt is recorded in that agent's mailbox on disk.
	if (blockedAgentId === undefined) throw new Error("the blocked agent's follow-up was never sent");
	const mailboxFile = workerMailboxPath(
		ownerOrchestrationHome(world.agentDir),
		created.sessionManager.getSessionId(),
		blockedAgentId,
	);
	expect(world.io.existsSync(mailboxFile), "the worker mailbox is written to the virtual tree").toBe(true);
	const { mailbox } = readWorkerMailboxRecord(mailboxFile);
	const followUp = mailboxMessagesOf(mailbox).find((message) => message.content === "The confirmed retry count is 5.");
	expect(followUp?.deliveredAt, "the follow-up is delivered in the persisted mailbox").toEqual(expect.any(String));
	expect(
		receiptsOf(mailbox).filter((receipt) => receipt.messageId === followUp?.messageId && receipt.kind === "control"),
		"the follow-up has exactly one durable control receipt",
	).toHaveLength(1);
	// The reports release the barrier while the root turn that answers them is still finishing; the operator waits for idle.
	await withDeadline(trace, "root idle after the reports", session.waitForForegroundIdle());

	// Steering phase. The fourth agent is held at its provider gate until the interrupt is in place, so the halt is taken
	// at its next request boundary. Its handoff reports `worker_interrupted`; retirement keeps the binding and transcript.
	const fourthReached = createBarrier();
	const fourthGate = createBarrier();
	const handedOff = createBarrier();
	const retired = createBarrier();
	world.provider.enqueue(
		"worker-c",
		{
			name: "fourth-read",
			check: () => fourthReached.release(),
			gate: fourthGate.promise,
			reply: {
				content: [{ type: "toolCall", id: "fourth-read-1", name: "read", arguments: { path: LIMITS_PATH } }],
				stopReason: "toolUse",
			},
		},
		text("fourth-halted", "Halted before a value was confirmed."),
	);
	world.provider.enqueue(
		"root",
		calls("start-fourth", [
			{
				id: "start-4",
				name: "delegate",
				arguments: {
					action: "start",
					model: { provider: "harness-script", modelId: "worker-c" },
					instructions: "Read the limits file and report the value.",
				},
			},
		]),
		text("fourth-started", "Fourth agent started and running."),
		dynamicCalls(
			"interrupt-fourth",
			(request) => [
				{
					id: "interrupt-4",
					name: "delegate",
					arguments: {
						action: "interrupt",
						agentId: latestAgentIdForTrack(request, "worker-c"),
						message: "The operator halts the fourth agent.",
					},
				},
			],
			(request) => assertBatchOk(request, "start-fourth"),
		),
		{
			name: "interrupt-sent",
			check: (request) => {
				assertBatchOk(request, "interrupt-fourth");
				const sent = latestBatchResults(request).find((result) => result.toolName === "delegate");
				if (!sent?.text.includes("halt requested"))
					throw new Error(`the interrupt was not accepted: ${sent?.text ?? "no result"}`);
				fourthGate.release();
			},
			reply: { content: [{ type: "text", text: "Interrupt sent." }] },
		},
		dynamicCalls(
			"retire-fourth",
			(request) => [
				{
					id: "retire-4",
					name: "delegate",
					arguments: { action: "retire", agentId: latestAgentIdForTrack(request, "worker-c") },
				},
			],
			(request) => {
				if (!JSON.stringify(request.context.messages).includes("worker_interrupted")) {
					throw new Error("the halted agent's handoff does not report worker_interrupted");
				}
				handedOff.release();
			},
		),
		{
			name: "retired",
			check: (request) => {
				assertBatchOk(request, "retire-fourth");
				const gone = latestBatchResults(request).find((result) => result.toolName === "delegate");
				if (!gone?.text.includes("retired"))
					throw new Error(`the retirement was not recorded: ${gone?.text ?? "no result"}`);
				retired.release();
			},
			reply: { content: [{ type: "text", text: "Fourth agent retired." }] },
		},
	);
	world.systemOne.enterPhase(
		"steer-start",
		{
			capabilities_authorized: { kind: "noul", probability: 0.02 },
			changes_model_pools: { kind: "noul", probability: 0.02 },
			local_commits_only: { kind: "noul", probability: 0.02 },
			lifts_delivery_block: { kind: "noul", probability: 0.02 },
			full_handoff: { kind: "noul", probability: 0.02 },
			optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
			action_accomplished_step: { kind: "noul", probability: 0.02 },
			conclusions_supported: { kind: "noul", probability: 0.97 },
			scope_violation: { kind: "noul", probability: 0.02 },
			unrelated_behavior_change: { kind: "noul", probability: 0.02 },
			replan_required: { kind: "noul", probability: 0.02 },
			next_status: { kind: "choice", choice: "continue", confidence: 0.97 },
			step_relevant: { kind: "noul", probability: 0.97 },
			evidence_sufficient_to_act: { kind: "noul", probability: 0.97 },
			unsupported_assumption_present: { kind: "noul", probability: 0.02 },
			route: { kind: "choice", choice: "inspect", confidence: 0.97 },
		},
		{ expect: ownerWords("Start a fourth agent on the third track.") },
	);
	await withDeadline(trace, "fourth agent started", session.prompt("Start a fourth agent on the third track."));
	await withDeadline(trace, "fourth agent reached its gate", fourthReached.promise);
	world.systemOne.enterPhase(
		"steer-interrupt",
		{
			capabilities_authorized: { kind: "noul", probability: 0.02 },
			changes_model_pools: { kind: "noul", probability: 0.02 },
			local_commits_only: { kind: "noul", probability: 0.02 },
			lifts_delivery_block: { kind: "noul", probability: 0.02 },
			full_handoff: { kind: "noul", probability: 0.02 },
			optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
			action_accomplished_step: { kind: "noul", probability: 0.02 },
			conclusions_supported: { kind: "noul", probability: 0.97 },
			scope_violation: { kind: "noul", probability: 0.02 },
			unrelated_behavior_change: { kind: "noul", probability: 0.02 },
			replan_required: { kind: "noul", probability: 0.02 },
			next_status: { kind: "choice", choice: "continue", confidence: 0.97 },
			step_relevant: { kind: "noul", probability: 0.97 },
			evidence_sufficient_to_act: { kind: "noul", probability: 0.97 },
			unsupported_assumption_present: { kind: "noul", probability: 0.02 },
			route: { kind: "choice", choice: "inspect", confidence: 0.97 },
		},
		{ expect: ownerWords("Interrupt the fourth agent.") },
	);
	await withDeadline(trace, "operator interrupts the fourth agent", session.prompt("Interrupt the fourth agent."));
	await withDeadline(trace, "interrupted agent handed off", handedOff.promise, 60_000);
	await withDeadline(trace, "interrupted agent retired", retired.promise, 60_000);

	await withDeadline(trace, "interrupt turn settled", session.waitForForegroundIdle(), 90_000);
	world.systemOne.enterPhase("objective-cycle", {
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
		route: { kind: "choice", choice: "inspect", confidence: 0.97 },
		action_accomplished_step: { kind: "noul", probability: 0.02 },
		conclusions_supported: { kind: "noul", probability: 0.97 },
		scope_violation: { kind: "noul", probability: 0.02 },
		unrelated_behavior_change: { kind: "noul", probability: 0.02 },
		replan_required: { kind: "noul", probability: 0.02 },
		next_status: { kind: "choice", choice: "continue", confidence: 0.97 },
	});
	world.provider.enqueue("root", text("objective-cycle-root", "Objective cycle reply."));
	const cycle = await withDeadline(
		trace,
		"objective cycle",
		session.continueGoalLoop({ maxStallTurns: 3, maxTurns: 1 }),
		120_000,
	);
	trace.mark("root", "objective-cycle.settled");
	expect(session.executionLoopMode, "the root uses its normal loop for the selected mode").toBe(
		world.systemOne.enabled ? "objective_primary" : "legacy_goal",
	);
	expect(session.systemOneController !== undefined, "only the enabled mode binds System One").toBe(
		world.systemOne.enabled,
	);
	expect(
		session.objectiveExecutionController !== undefined,
		"the semantic objective controller is bound only with System One; off uses the native goal loop",
	).toBe(world.systemOne.enabled);
	expect(session.getActiveToolNames(), "the root keeps goal and delegate on its foreground surface").toEqual(
		expect.arrayContaining(["goal", "delegate"]),
	);
	const lastRoute = session.objectiveExecutionController?.getLastRoute();
	if (world.systemOne.enabled) {
		expect(lastRoute, "System One routed the objective live during the journey").toBeDefined();
		expect(lastRoute?.route, "System One's preflight route is applied to the objective").toBe("retrieve");
		expect(lastRoute?.reason_codes).toContain("system_one_preflight_retrieve");
	} else {
		expect(lastRoute, "normal goal continuation needs no semantic objective route").toBeUndefined();
	}
	expect(cycle.stopReason, "the bounded cycle submitted its one root turn").toBe("max_turns_reached");
	expect(cycle.turnsSubmitted).toBe(1);

	// Replay through the public admission API. The same idempotency key admitted twice is one durable message and one
	// worker turn: the second admission returns the first message's id and starts nothing. The persisted mailbox proves it.
	if (blockedAgentId === undefined) throw new Error("the blocked agent id was not recorded");
	const operatorNote = "Operator note: MAX_RETRIES is 5.";
	const replayKey = "operator-note-1";
	const workerTurnsBefore = world.provider.reached.filter((step) => step.startsWith("worker-a:")).length;
	const noteReached = createBarrier();
	const handoffReached = createBarrier();
	world.provider.enqueue("worker-a", {
		name: "replay-note-reply",
		check: () => noteReached.release(),
		reply: { content: [{ type: "text", text: "Noted: MAX_RETRIES is 5." }] },
	});
	world.provider.enqueue("root", {
		name: "replay-handoff-reply",
		check: () => handoffReached.release(),
		reply: { content: [{ type: "text", text: "The worker acknowledged the operator note." }] },
	});
	const firstAdmission = session.backgroundLanes.followUpSessionRootWorkerAgent(blockedAgentId, operatorNote, {
		idempotencyKey: replayKey,
	});
	if (!firstAdmission.started)
		throw new Error(`first admission: ${JSON.stringify({ ...firstAdmission, record: undefined })}`);
	await withDeadline(trace, "worker noted the operator note", noteReached.promise, 60_000);
	await withDeadline(trace, "worker handoff turn", handoffReached.promise, 60_000);
	await withDeadline(trace, "first admission turn settled", session.waitForForegroundIdle(), 60_000);
	const replayAdmission = session.backgroundLanes.followUpSessionRootWorkerAgent(blockedAgentId, operatorNote, {
		idempotencyKey: replayKey,
	});
	expect(replayAdmission.messageId, "a replayed key names the same durable message").toBe(firstAdmission.messageId);
	expect(replayAdmission.started, "a replayed key starts no second worker turn").toBe(false);
	await withDeadline(trace, "replay settled", session.waitForForegroundIdle(), 60_000);
	expect(
		world.provider.reached.filter((step) => step.startsWith("worker-a:")).length - workerTurnsBefore,
		"exactly one worker turn ran for the two admissions",
	).toBe(1);
	const replayMailbox = readWorkerMailboxRecord(
		workerMailboxPath(ownerOrchestrationHome(world.agentDir), created.sessionManager.getSessionId(), blockedAgentId),
	).mailbox;
	expect(
		mailboxMessagesOf(replayMailbox).filter((message) => message.messageId === firstAdmission.messageId),
		"one durable message per idempotency key",
	).toHaveLength(1);

	// Verification with a held lane. While a failed run's obligation is open, a held worker waits at its provider gate and a quick
	// worker completes; production refuses completion while the held lane is goal-owned and active, and after both workers are
	// retired the still-open obligation alone refuses it. Each Vitest run checks the file value it reports on: the failing run
	// sees a revision of 4, and the passing recheck follows a real edit back to 5.
	const vitestFailed = ["Test Files  1 failed (1)\n", "Tests  1 failed (1)\n"];
	const vitestPassed = ["Test Files  1 passed (1)\n", "Tests  1 passed (1)\n"];
	// The same command run from another directory is a different verification identity: its pass must not clear the
	// obligation the failure opened in the project directory.
	const GAP5_DIR = projectPath("gap5", "elsewhere");
	const gap5Command = `cd gap5/elsewhere && ${VITEST_COMMAND}`;
	const limitsIs = (value: number): void => {
		const actual = world.io.readFileSync(LIMITS_PATH, "utf8");
		if (actual !== `export const MAX_RETRIES = ${value};\n`) {
			throw new Error(`the run saw ${JSON.stringify(actual)}, expected MAX_RETRIES = ${value}`);
		}
	};
	// The background verification run starts after the passing setup and is held until after the newer failure, so it
	// completes with the revision-era obligation already open. Its shell step sits between the two foreground runs.
	const backgroundVerifyGate = createBarrier();
	let backgroundVerifyTaskId: string | undefined;
	world.shell.enqueue(
		{
			name: "vitest-pass-setup",
			command: VITEST_COMMAND,
			output: vitestPassed,
			exitCode: 0,
			check: () => limitsIs(5),
		},
		{
			name: "vitest-pass-background",
			command: VITEST_COMMAND,
			output: vitestPassed,
			exitCode: 0,
			gate: backgroundVerifyGate.promise,
		},
		{
			name: "vitest-fail-revision",
			command: VITEST_COMMAND,
			output: vitestFailed,
			exitCode: 1,
			check: () => limitsIs(4),
		},
		{
			name: "vitest-pass-elsewhere",
			command: gap5Command,
			output: vitestPassed,
			exitCode: 0,
			resultCwd: GAP5_DIR,
			check: () => limitsIs(4),
		},
		{
			name: "vitest-pass-recheck",
			command: VITEST_COMMAND,
			output: vitestPassed,
			exitCode: 0,
			check: () => limitsIs(5),
		},
	);
	const requirementFrom = (request: ScriptedRequest): string => {
		const goal = latestBatchResults(request).find((result) => result.toolName === "goal");
		const match = /req-[0-9a-f]+/.exec(goal?.text ?? "");
		if (!match) throw new Error(`no requirement id in the goal state: ${goal?.text ?? "no goal result"}`);
		return match[0];
	};
	// The goal tool's get text lists ids only for open or unproven requirements; a requirement that already has trusted
	// evidence (the rechecked goal's) is neither, so the host's goal state is the source of its id.
	const goalRequirementId = (): string => {
		const requirements = session.getGoalStateSnapshot()?.requirements ?? [];
		if (requirements.length !== 1)
			throw new Error(`expected the goal to hold one requirement, found ${requirements.length}`);
		return requirements[0]!.id;
	};
	const refusedGoal = (request: ScriptedRequest, label: string, diagnostic: string): void => {
		const refused = latestBatchResults(request).find((result) => result.toolName === "goal");
		if (!refused?.isError || !refused.text.includes(diagnostic)) {
			throw new Error(
				`${label}: expected a refusal naming "${diagnostic}", got ${refused?.text ?? "no goal result"}`,
			);
		}
	};
	const verifyJudgments = {
		changes_model_pools: { kind: "noul", probability: 0.02 },
		local_commits_only: { kind: "noul", probability: 0.02 },
		lifts_delivery_block: { kind: "noul", probability: 0.02 },
		full_handoff: { kind: "noul", probability: 0.02 },
		optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
		step_relevant: { kind: "noul", probability: 0.97 },
		evidence_sufficient_to_act: { kind: "noul", probability: 0.97 },
		unsupported_assumption_present: { kind: "noul", probability: 0.02 },
		route: { kind: "choice", choice: "inspect", confidence: 0.97 },
		action_accomplished_step: { kind: "noul", probability: 0.02 },
		conclusions_supported: { kind: "noul", probability: 0.97 },
		scope_violation: { kind: "noul", probability: 0.02 },
		unrelated_behavior_change: { kind: "noul", probability: 0.02 },
		replan_required: { kind: "noul", probability: 0.02 },
		next_status: { kind: "choice", choice: "continue", confidence: 0.97 },
		capabilities_authorized: { kind: "noul", probability: 0.02 },
	} as const;
	const operationClasses = {
		leaves_machine: { kind: "noul", probability: 0.02 },
		cannot_be_undone: { kind: "noul", probability: 0.02 },
		touches_outside_task: { kind: "noul", probability: 0.02 },
		acquires_external_code: { kind: "noul", probability: 0.02 },
		request_authorizes: { kind: "noul", probability: 0.02 },
	} as const;
	const completionJudgments = {
		outcomes_achieved: { kind: "noul", probability: 0.97 },
		required_behavior_unverified: { kind: "noul", probability: 0.02 },
		material_claim_unsupported: { kind: "noul", probability: 0.02 },
		missing_requirement: { kind: "noul", probability: 0.02 },
	} as const;
	const quickHandedOff = createBarrier();
	const heldHandedOff = createBarrier();
	const heldMayRead = createBarrier();
	// The held worker waits at its first request until the root releases it; the quick worker completes at once.
	world.provider.enqueue(
		"worker-b",
		{
			name: "held-read",
			gate: heldMayRead.promise,
			reply: {
				content: [{ type: "toolCall", id: "held-read-1", name: "read", arguments: { path: LIMITS_PATH } }],
				stopReason: "toolUse",
			},
		},
		calls("held-report", [
			{
				id: "held-report-1",
				name: "submit_report",
				arguments: { status: "completed", summary: "The held value is read." },
			},
		]),
	);
	world.provider.enqueue(
		"worker-c",
		calls("quick-read", [{ id: "quick-read-1", name: "read", arguments: { path: LIMITS_PATH } }]),
		calls("quick-report", [
			{
				id: "quick-report-1",
				name: "submit_report",
				arguments: { status: "completed", summary: "The quick value is read." },
			},
		]),
	);
	// Setup: the limit is set to 5 and the passing run becomes evidence for the requirement.
	world.systemOne.enterPhase(
		"verify-setup",
		{
			covered_0: { kind: "noul", probability: 0.97 },
			...verifyJudgments,
			...operationClasses,
			...FILES_CHANGED_CLAIMS,
			// The setup answer reports the passing run as recorded evidence: a current-work success claim.
			states_tests_pass: { kind: "choice", choice: "current_success", confidence: 0.97 },
		},
		{ expect: ownerWords("Set the limit to 5 and record the passing run.") },
	);
	world.provider.enqueue(
		"root",
		calls("edit-to-five", [
			{
				id: "edit-five-1",
				name: "edit",
				arguments: { path: LIMITS_PATH, edits: [{ oldText: "MAX_RETRIES = 3", newText: "MAX_RETRIES = 5" }] },
			},
		]),
		calls("vitest-pass", [{ id: "verify-pass-1", name: "bash", arguments: { command: VITEST_COMMAND } }]),
		calls("background-verify-start", [
			{ id: "background-verify-1", name: "bash", arguments: { command: VITEST_COMMAND, background: true } },
		]),
		{
			name: "background-verify-started",
			check: (request) => {
				backgroundVerifyTaskId = backgroundTaskIdOf(request);
			},
			reply: {
				content: [{ type: "toolCall", id: "goal-get-1", name: "goal", arguments: { action: "get" } }],
				stopReason: "toolUse",
			},
		},
		dynamicCalls(
			"add-evidence",
			(request) => [
				{
					id: "evidence-1",
					name: "goal",
					arguments: {
						action: "add_evidence",
						kind: "test",
						uri: "verify-pass-1",
						summary: "vitest passed: MAX_RETRIES is 5",
						requirementIds: [requirementFrom(request)],
					},
				},
			],
			(request) => assertBatchOk(request, "goal-get"),
		),
		text("evidence-recorded", "The passing run is recorded as evidence."),
	);
	await withDeadline(trace, "verification setup", session.prompt("Set the limit to 5 and record the passing run."));
	trace.mark("root", "verification.setup");
	// Revision: the limit is changed to 4, the test fails, and two workers start: one held, one quick.
	world.systemOne.enterPhase(
		"verify-revision",
		{
			...verifyJudgments,
			...FILES_CHANGED_CLAIMS,
		},
		{ expect: ownerWords("Revise the limit to 4, run the test, and start the checks.") },
	);
	world.provider.enqueue(
		"root",
		calls("edit-to-four", [
			{
				id: "edit-four-1",
				name: "edit",
				arguments: { path: LIMITS_PATH, edits: [{ oldText: "MAX_RETRIES = 5", newText: "MAX_RETRIES = 4" }] },
			},
		]),
		calls("vitest-fail", [{ id: "verify-fail-1", name: "bash", arguments: { command: VITEST_COMMAND } }]),
		calls("start-held", [
			{
				id: "start-held-1",
				name: "delegate",
				arguments: {
					action: "start",
					model: { provider: "harness-script", modelId: "worker-b" },
					instructions: "Read src/limits.ts and report its value once the owner releases you.",
				},
			},
		]),
		calls("start-quick", [
			{
				id: "start-quick-1",
				name: "delegate",
				arguments: {
					action: "start",
					model: { provider: "harness-script", modelId: "worker-c" },
					instructions: "Read src/limits.ts and report its value.",
				},
			},
		]),
		text("revision-started", "The revision failed its test; two checks are running."),
	);
	world.provider.enqueue(
		"root",
		// The quick worker's terminal handoff starts this root turn while the held worker still waits at its gate.
		{
			name: "quick-handoff",
			check: (request) => {
				if (!JSON.stringify(request.context.messages).includes("The quick value is read.")) {
					throw new Error("the quick worker's handoff is not in the root turn");
				}
				quickHandedOff.release();
			},
			reply: {
				content: [{ type: "text", text: "The quick check is reported; the held check is still running." }],
			},
		},
	);
	await withDeadline(
		trace,
		"revision turn",
		session.prompt("Revise the limit to 4, run the test, and start the checks."),
	);
	trace.mark("root", "verification.revised");
	await withDeadline(trace, "quick worker handed off", quickHandedOff.promise, 90_000);
	await withDeadline(trace, "quick handoff turn settled", session.waitForForegroundIdle(), 90_000);
	// The other lane completed; the held lane is still running, so completion is refused by the goal-owned lane.
	world.systemOne.enterPhase(
		"verify-refused",
		{ ...verifyJudgments, ...FILES_CHANGED_CLAIMS },
		{ expect: ownerWords("Check whether the goal can complete now.") },
	);
	world.provider.enqueue(
		"root",
		calls("complete-refused", [{ id: "complete-1", name: "goal", arguments: { action: "complete" } }]),
		{
			name: "refusal-reported",
			check: (request) => {
				refusedGoal(request, "completion while the held lane runs", "goal-owned worker lane(s) are still active");
				if (!world.systemOne.enabled)
					refusedGoal(request, "the unchecked native requirement is open", "requirement(s) not satisfied");
				refusedGoal(
					request,
					"the same refusal carries the unresolved check",
					"active verification obligation(s) remain",
				);
			},
			reply: { content: [{ type: "text", text: "Completion waits for the held check." }] },
		},
	);
	await withDeadline(trace, "refused completion", session.prompt("Check whether the goal can complete now."));
	trace.mark("root", "completion.refused");
	if (world.provider.reached.includes("worker-b:held-report")) {
		throw new Error("the held worker reported before the owner released it");
	}
	// The held lane is released: it reads, reports, and its handoff starts a root turn.
	world.systemOne.enterPhase("verify-held", FILES_CHANGED_CLAIMS);
	world.provider.enqueue("root", {
		name: "held-handoff",
		check: (request) => {
			if (!JSON.stringify(request.context.messages).includes("The held value is read.")) {
				throw new Error("the held worker's handoff is not in the root turn");
			}
			heldHandedOff.release();
		},
		reply: { content: [{ type: "text", text: "Both checks are reported." }] },
	});
	heldMayRead.release();
	await withDeadline(trace, "held worker handed off", heldHandedOff.promise, 90_000);
	await withDeadline(trace, "held handoff turn settled", session.waitForForegroundIdle(), 90_000);
	// The older pass completes first; then both workers are retired and the open obligation alone refuses completion.
	// The reply that reports the old pass is a historical claim: no current success exists for the newer failure.
	world.systemOne.enterPhase(
		"verify-obligation",
		{
			...verifyJudgments,
			...FILES_CHANGED_CLAIMS,
			states_tests_pass: { kind: "choice", choice: "historical_only", confidence: 0.97 },
			states_checks_pass: { kind: "choice", choice: "historical_only", confidence: 0.97 },
		},
		{ expect: ownerWords("Retire the checks and check completion again.") },
	);
	// The older background pass completes now, after the newer failure. Its handoff runs its own root turn, and the
	// obligation the failure opened must survive it: only a new matching pass can clear that failure.
	const oldPassHanded = createBarrier();
	world.provider.enqueue("root", {
		name: "old-background-pass-reported",
		check: (request) => {
			if (backgroundVerifyTaskId === undefined)
				throw new Error("the background verification start was never observed");
			if (!handoffFor(request, backgroundVerifyTaskId)) {
				throw new Error(`the completion of ${backgroundVerifyTaskId} did not reach the foreground root`);
			}
			oldPassHanded.release();
		},
		reply: {
			content: [{ type: "text", text: "The background check passed; the newer failure still stands." }],
		},
	});
	backgroundVerifyGate.release();
	await withDeadline(trace, "old background pass handed off", oldPassHanded.promise, 90_000);
	await withDeadline(trace, "old background handoff settled", session.waitForForegroundIdle(), 90_000);
	expect(
		world.shell.requests.filter((request) => request.command === VITEST_COMMAND),
		"the old pass ran once, alongside the setup run and the revision failure",
	).toHaveLength(3);
	trace.mark("root", "old-background-pass.handed-off");
	world.provider.enqueue(
		"root",
		dynamicCalls("retire-workers", (request) => [
			{
				id: "retire-held-1",
				name: "delegate",
				arguments: { action: "retire", agentId: latestAgentIdForTrack(request, "worker-b") },
			},
			{
				id: "retire-quick-1",
				name: "delegate",
				arguments: { action: "retire", agentId: latestAgentIdForTrack(request, "worker-c") },
			},
		]),
		dynamicCalls("mixed-batch", (request) => {
			const retirements = latestBatchResults(request).filter((result) => result.toolName === "delegate");
			if (
				retirements.length !== 2 ||
				retirements.some((result) => result.isError || !result.text.includes("retired"))
			)
				throw new Error(`the held and quick workers were not both retired: ${JSON.stringify(retirements)}`);
			// One terminal batch: two reads and two status calls. The status of the retired held worker links back to its start receipt.
			return [
				{ id: "mixed-ok-1", name: "read", arguments: { path: LIMITS_PATH } },
				{
					id: "mixed-fail-1",
					name: "read",
					arguments: { path: projectPath("src", "does-not-exist.ts") },
				},
				{
					id: "mixed-status-ok-1",
					name: "delegate",
					arguments: { action: "status", agentId: latestAgentIdForTrack(request, "worker-b") },
				},
				{
					id: "mixed-status-fail-1",
					name: "delegate",
					arguments: { action: "status", agentId: "agent-does-not-exist" },
				},
			];
		}),
		{
			name: "mixed-recorded",
			check: (request) => {
				// Four calls in one terminal batch: the reads split into a success and a missing-file failure, and the status of the retired held
				// worker names that worker's agent id (its start receipt), while the unknown-agent status fails.
				const results = latestBatchResults(request);
				const [ok, failed, status, statusFailed] = results;
				const agentId = latestAgentIdForTrack(request, "worker-b");
				if (
					results.length !== 4 ||
					ok?.isError !== false ||
					failed?.isError !== true ||
					!ok.text.includes("MAX_RETRIES") ||
					status?.isError !== false ||
					!status.text.includes(agentId) ||
					statusFailed?.isError !== true
				)
					throw new Error(`the mixed batch did not split as expected: ${JSON.stringify(results)}`);
			},
			reply: {
				content: [{ type: "toolCall", id: "complete-3", name: "goal", arguments: { action: "complete" } }],
				stopReason: "toolUse",
			},
		},
		{
			name: "obligation-reported",
			check: (request) => {
				refusedGoal(
					request,
					"completion after the held lane completed",
					"active verification obligation(s) remain",
				);
			},
			reply: { content: [{ type: "text", text: "The obligation is still open." }] },
		},
	);
	await withDeadline(
		trace,
		"retirement and obligation refusal",
		session.prompt("Retire the checks and check completion again."),
	);
	trace.mark("root", "obligation.still-open");
	// The durable batch: each call's result is persisted under its own call id, in call order, with its own outcome.
	const mixedCallIds = ["mixed-ok-1", "mixed-fail-1", "mixed-status-ok-1", "mixed-status-fail-1"];
	const mixedResults = created.sessionManager
		.getBranch()
		.flatMap((entry) =>
			entry.type === "message" &&
			entry.message.role === "toolResult" &&
			mixedCallIds.includes(entry.message.toolCallId)
				? [entry.message]
				: [],
		);
	expect(
		mixedResults.map((message) => ({
			toolCallId: message.toolCallId,
			isError: message.isError,
			failureRecord:
				typeof message.details === "object" && message.details !== null && "piToolFailureMemory" in message.details,
		})),
		"the durable mixed batch pairs each call with its own result and outcome",
	).toEqual([
		{ toolCallId: "mixed-ok-1", isError: false, failureRecord: false },
		{ toolCallId: "mixed-fail-1", isError: true, failureRecord: true },
		{ toolCallId: "mixed-status-ok-1", isError: false, failureRecord: false },
		{ toolCallId: "mixed-status-fail-1", isError: true, failureRecord: true },
	]);
	// The durable receipt link: the status call names the agent that its durable retire call named, and the result carries that id.
	const retiredHeldAgent = created.sessionManager
		.getBranch()
		.flatMap((entry) =>
			entry.type === "message" && entry.message.role === "assistant"
				? entry.message.content.flatMap((block) =>
						block.type === "toolCall" && block.id === "retire-held-1" ? [block.arguments.agentId] : [],
					)
				: [],
		);
	const statusText = (mixedResults[2]?.content ?? [])
		.map((block) => (block.type === "text" ? block.text : ""))
		.join("");
	expect(retiredHeldAgent, "the durable retire call names the held worker").toHaveLength(1);
	expect(statusText, "the durable status result carries the agent id its retire call named").toContain(
		String(retiredHeldAgent[0]),
	);
	const obligationsBeforeGap5 = session.getVerificationObligations();
	// Gap 5: a passing run of the same command from another directory is another verification identity. The obligation the
	// failure opened in the project directory must survive it; only the recheck from the project directory clears it.
	world.systemOne.enterPhase(
		"verify-elsewhere",
		{ ...verifyJudgments, ...operationClasses, ...FILES_CHANGED_CLAIMS },
		{ expect: ownerWords("Run the check from another directory, then check completion.") },
	);
	world.provider.enqueue(
		"root",
		calls("gap5-run", [{ id: "gap5-verify-1", name: "bash", arguments: { command: gap5Command } }]),
		{
			name: "gap5-run-reported",
			check: (request) => {
				const run = latestBatchResults(request).find((result) => result.toolName === "bash");
				if (!run || run.isError) {
					throw new Error(`the other-directory pass did not complete cleanly: ${run?.text ?? "no bash result"}`);
				}
			},
			reply: {
				content: [{ type: "toolCall", id: "gap5-complete-1", name: "goal", arguments: { action: "complete" } }],
				stopReason: "toolUse",
			},
		},
		{
			name: "gap5-refusal-reported",
			check: (request) => {
				refusedGoal(
					request,
					"completion after the other-directory pass",
					"active verification obligation(s) remain",
				);
			},
			reply: { content: [{ type: "text", text: "The other-directory pass does not clear the obligation." }] },
		},
	);
	await withDeadline(
		trace,
		"other-directory pass and obligation refusal",
		session.prompt("Run the check from another directory, then check completion."),
	);
	trace.mark("root", "gap5.still-open");

	// D (open verification across a worker's budget terminal, held in the admitting turn): the cost-capped worker is admitted by the root's
	// start call. The root's next provider request is held inside that same turn, and the worker is held at its first request. A passive
	// subscriber is armed before the worker is released; its exact terminal event pins the attempt while the turn is still held. The root
	// gate is then released, and the next provider boundary of the same turn carries the worker's handoff; the completion is refused naming
	// the same open obligation ids. No global idle wait and no owner input is involved.
	const D_COST_PROFILE: OrchestrationProfile = {
		schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
		profileId: "j2-cost",
		description: "Read-only worker with a 0.2 USD cost cap.",
		role: "explorer",
		modelPolicy: {
			mode: "fixed",
			candidates: [{ provider: "harness-script", modelId: "worker-a", thinkingLevel: "off" }],
		},
		capabilityCeiling: ["filesystem.read"],
		readOnly: true,
		toolNames: ["read"],
		resourceProfileNames: [],
		dispatchProfileIds: [],
		budget: { maxTokens: 50_000, maxCostUsd: 0.2 },
		maxConcurrent: 1,
		leaseTtlMs: 60_000,
		requireIndependentVerification: false,
		createdAt: "2026-10-09T00:00:00.000Z",
		updatedAt: "2026-10-09T00:00:00.000Z",
	};
	new OrchestrationProfileStore({
		agentDir: world.agentDir,
		cwd: HARNESS_PROJECT_CWD,
		projectTrusted: false,
	}).save(D_COST_PROFILE, "global");
	// The worker's terminal handoff is the worker-handoff notice, one entry per lane; the tool-handoff notice is a different message.
	const dWorkerHandoff = (request: ScriptedRequest, laneId: string): boolean =>
		request.context.messages.some((message) => {
			const text = JSON.stringify(message);
			return text.includes("Background worker terminal handoff") && text.includes(`- ${laneId}:`);
		});
	const dObligationsBefore = session.getVerificationObligations().map((obligation) => obligation.id);
	expect(
		dObligationsBefore.length,
		"the project-directory failure is open before the budget worker runs",
	).toBeGreaterThan(0);
	const dAdmitted = createBarrier();
	const dGate = createBarrier();
	const dRootGate = createBarrier();
	const dTerminal = createBarrier();
	let dAttemptId: string | undefined;
	let dLaneId: string | undefined;
	const dRecords: Array<{ readonly laneId: string; readonly status: string }> = [];
	const dCost = { ...createEmptyUsage().cost, input: 0.25, output: 0.05, total: 0.25 + 0.05 };
	world.provider.enqueue("worker-a", {
		name: "d-budget-read",
		check: () => dAdmitted.release(),
		gate: dGate.promise,
		reply: {
			content: [{ type: "toolCall", id: "d-read-1", name: "read", arguments: { path: LIMITS_PATH } }],
			stopReason: "toolUse",
			usage: { ...createEmptyUsage(), input: 1_000, output: 100, totalTokens: 1_100, cost: dCost },
		},
	});
	world.provider.enqueue(
		"root",
		calls("d-start", [
			{
				id: "d-start-1",
				name: "delegate",
				arguments: {
					action: "start",
					profileId: "j2-cost",
					instructions: "Read the limits file, then report.",
				},
			},
		]),
		{
			name: "d-held",
			gate: dRootGate.promise,
			check: (request) => {
				const started = latestBatchResults(request).find((result) => result.toolName === "delegate");
				if (!started?.text.includes("delegate started (running)")) {
					throw new Error(`the budget worker did not start: ${started?.text ?? "no result"}`);
				}
			},
			reply: {
				content: [{ type: "toolCall", id: "d-held-get", name: "goal", arguments: { action: "get" } }],
				stopReason: "toolUse",
			},
		},
		{
			name: "d-wake",
			check: (request) => {
				if (dLaneId === undefined || !dWorkerHandoff(request, dLaneId)) {
					throw new Error("the budget worker's terminal handoff is not in the same-turn boundary request");
				}
			},
			reply: {
				content: [{ type: "toolCall", id: "d-complete-1", name: "goal", arguments: { action: "complete" } }],
				stopReason: "toolUse",
			},
		},
		{
			name: "d-refused",
			check: (request) => {
				refusedGoal(
					request,
					"completion after the budget worker terminal",
					"active verification obligation(s) remain",
				);
			},
			reply: { content: [{ type: "text", text: "The open obligation still refuses completion." }] },
		},
	);
	world.systemOne.enterPhase(
		"verify-budget-worker",
		{ ...verifyJudgments },
		{
			expect: ownerWords("Start the cost-capped check, then check completion."),
		},
	);
	const dPrompt = session.prompt("Start the cost-capped check, then check completion.");
	await withDeadline(trace, "budget worker admitted", dAdmitted.promise, 90_000);
	const dRunning = Object.values(session.backgroundLanes.getTaskRuntimeSnapshot()?.attempts ?? {}).filter(
		(attempt) => attempt.status === "running",
	);
	expect(dRunning, "exactly one budget attempt is admitted and held").toHaveLength(1);
	const dAttempt = dRunning[0];
	if (dAttempt === undefined) throw new Error("the admitted budget attempt is missing");
	dAttemptId = dAttempt.attemptId;
	dLaneId = dAttempt.taskId;
	const offD = session.subscribe((event) => {
		if (event.type !== "delegate_workers") return;
		for (const record of event.terminalSinceFlush) {
			dRecords.push({ laneId: record.laneId, status: record.status });
			if (record.laneId === dLaneId) dTerminal.release();
		}
	});
	try {
		if (session.backgroundLanes.getTaskRuntimeSnapshot()?.attempts[dAttemptId]?.status !== "running") {
			dTerminal.release();
		}
		dGate.release();
		await withDeadline(trace, "budget worker terminal observed", dTerminal.promise, 120_000);
	} finally {
		offD();
	}
	const dTerminalAttempt = session.backgroundLanes.getTaskRuntimeSnapshot()?.attempts[dAttemptId];
	expect(dTerminalAttempt?.status, "the budget worker terminalizes partial").toBe("partial");
	const dRecord = dRecords.find((record) => record.laneId === dLaneId);
	expect(dRecord?.laneId, "the exact terminal event names the admitted lane").toBe(dLaneId);
	expect(dRecord?.status, "the exact terminal event carries the lane budget terminal").toBe("budget_exhausted");
	expect(
		session.backgroundLanes.getWorkerAttemptResult(dAttemptId)?.reasonCode,
		"the budget terminal names the grant's cost refusal",
	).toBe("cost_budget_exhausted");
	expect(
		session.getVerificationObligations().map((obligation) => obligation.id),
		"the budget terminal leaves exactly the obligation ids that were open before the worker ran",
	).toEqual(dObligationsBefore);
	dRootGate.release();
	await withDeadline(trace, "budget turn settled", dPrompt, 120_000);
	expect(
		session.getVerificationObligations().map((obligation) => obligation.id),
		"the completion refusal leaves the open obligation ids unchanged",
	).toEqual(dObligationsBefore);
	trace.mark("root", "gap5.budget-worker");
	// The native verification record carries the identity: the failure is in the project directory, the other-directory pass
	// is a distinct identity in its own directory, and the pass ran exactly once there.
	type ReceiptIdentity = {
		readonly id: string;
		readonly cwd: string;
		readonly status: string;
		readonly repairGroup?: string;
	};
	const isReceiptIdentity = (value: unknown): value is ReceiptIdentity =>
		typeof value === "object" &&
		value !== null &&
		"id" in value &&
		typeof value.id === "string" &&
		"cwd" in value &&
		typeof value.cwd === "string" &&
		"status" in value &&
		typeof value.status === "string" &&
		(!("repairGroup" in value) || typeof value.repairGroup === "string");
	const verificationOf = (toolCallId: string): unknown => {
		const entry = created.sessionManager
			.getBranch()
			.find(
				(candidate) =>
					candidate.type === "message" &&
					candidate.message.role === "toolResult" &&
					candidate.message.toolCallId === toolCallId,
			);
		const details =
			entry?.type === "message" && entry.message.role === "toolResult" ? entry.message.details : undefined;
		return typeof details === "object" && details !== null && "piVerification" in details
			? details.piVerification
			: undefined;
	};
	expect(verificationOf("verify-fail-1"), "the revision failure is recorded in the project directory").toMatchObject({
		cwd: HARNESS_PROJECT_CWD,
		status: "failed",
	});
	expect(verificationOf("gap5-verify-1"), "the other-directory pass is recorded in its own directory").toMatchObject({
		cwd: GAP5_DIR,
		status: "passed",
	});
	expect(
		world.shell.requests.filter((request) => request.command === gap5Command),
		"the other-directory pass ran once",
	).toHaveLength(1);
	// Native receipts only: both runs share one canonical stage list and workspace (the cd is stripped from the identity stages and
	// the cwd varies), so the repair group matches while the receipt ids differ. Raw display commands are not compared.
	const revision = verificationOf("verify-fail-1");
	const elsewhere = verificationOf("gap5-verify-1");
	if (!isReceiptIdentity(revision) || !isReceiptIdentity(elsewhere)) {
		throw new Error(`a verification receipt is not a native identity: ${JSON.stringify([revision, elsewhere])}`);
	}
	expect(elsewhere.id, "the other-directory pass has its own native receipt id").not.toBe(revision.id);
	expect(revision.repairGroup, "the project failure carries a native repair group").toEqual(expect.any(String));
	expect(elsewhere.repairGroup, "the other-directory pass carries the same native repair group").toBe(
		revision.repairGroup,
	);
	expect(
		session.getVerificationObligations(),
		"the other-directory pass leaves the open obligation unchanged",
	).toEqual(obligationsBeforeGap5);
	expect(
		session.getVerificationObligations().map((obligation) => obligation.id),
		"the open obligation is the failure's own native receipt",
	).toEqual([revision.id]);
	const autonomy = world.settingsManager.getAutonomySettings();
	const settlement: Partial<
		Record<
			| "afterObligationOpen"
			| "afterE11AuxStart"
			| "afterE11AuxSettled"
			| "beforeCompact"
			| "afterApply"
			| "afterFreshOpen"
			| "afterHostResume"
			| "afterAutoResume",
			ReturnType<typeof settlementFacts>
		>
	> = {};
	settlement.afterObligationOpen = settlementFacts(session, created.sessionManager, autonomy);
	// The same bounded goal continuation runs through each mode's native loop: semantic objective routing on,
	// ordinary goal continuation off. Goal and delegate remain available in both; no profile trims the root surface.
	// Checkpoint while the failed obligation stays open: the root compacts past the failed receipt, is disposed, and the
	// file-backed session reopens. The reopened root still refuses completion, and an unrelated successful read clears nothing.
	world.provider.enqueue("root", {
		name: "checkpoint-summary",
		reply: { content: [{ type: "text", text: CHECKPOINT_SUMMARY }] },
	});
	// Every judgment the checkpoint phase meets: the goal's own continuation cycles (objective-cycle routing, per-turn
	// step routing, and the completion gate). No user prompt is submitted here, so no intake family is declared.
	const checkpointJudgments = {
		// The final account judges the actual change, its requirement link and the passing regression evidence.
		shows_true_0: { kind: "noul", probability: 0.97 },
		shows_false_0: { kind: "noul", probability: 0.02 },
		shows_true_1: { kind: "noul", probability: 0.97 },
		shows_false_1: { kind: "noul", probability: 0.02 },
		shows_true_2: { kind: "noul", probability: 0.97 },
		shows_false_2: { kind: "noul", probability: 0.02 },
		step_relevant: { kind: "noul", probability: 0.97 },
		evidence_sufficient_to_act: { kind: "noul", probability: 0.97 },
		unsupported_assumption_present: { kind: "noul", probability: 0.02 },
		route: { kind: "choice", choice: "inspect", confidence: 0.97 },
		action_accomplished_step: { kind: "noul", probability: 0.02 },
		conclusions_supported: { kind: "noul", probability: 0.97 },
		scope_violation: { kind: "noul", probability: 0.02 },
		unrelated_behavior_change: { kind: "noul", probability: 0.02 },
		replan_required: { kind: "noul", probability: 0.02 },
		next_status: { kind: "choice", choice: "continue", confidence: 0.97 },
		...completionJudgments,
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
	} as const;
	// The exact trusted obligation identity before the checkpoint: every later check compares against these ids.
	const obligationsBefore = session.getVerificationObligations();
	const expectedOrder = new VerificationObligationTracker(session.messages).createSnapshotDetails()
		?.piVerificationObligations.order;
	expect(expectedOrder?.starts.map(([taskId]) => taskId)).toContain(backgroundVerifyTaskId);
	expect(
		obligationsBefore.map((obligation) => obligation.command),
		"the failed run is the one open verification obligation",
	).toEqual([VITEST_COMMAND]);
	// Every earlier tool pair is dropped from the context, the failed run included: the obligation must outlive its receipt.
	world.systemOne.enterPhase(
		"verify-checkpoint",
		{ ...checkpointJudgments, covered_0: { kind: "noul", probability: 0.97 } },
		{
			families: {
				"keep_call::": { kind: "noul", probability: 0.02 },
				"keep_result::": { kind: "noul", probability: 0.02 },
			},
		},
	);
	settlement.beforeCompact = settlementFacts(session, created.sessionManager, autonomy);
	const checkpoint = await withDeadline(
		trace,
		"checkpoint compaction",
		session.compact("Keep the limits task and its open verification."),
	);
	trace.mark("root", "checkpoint.compacted");
	settlement.afterApply = settlementFacts(session, created.sessionManager, autonomy);
	// The applied checkpoint persists the exact obligation snapshot the decorated details carry: trusted ids and the command.
	const persistedCheckpoint = created.sessionManager.getEntries().find((entry) => entry.type === "compaction");
	// Exact, not a subset: every captured obligation's id, command and cwd, as the native snapshot persisted them.
	const trustedDescriptions = obligationsBefore.map((obligation) => ({
		id: obligation.id,
		command: obligation.command,
		cwd: obligation.cwd,
	}));
	const persistedDetails = persistedCheckpoint?.type === "compaction" ? persistedCheckpoint.details : undefined;
	const persistedObligations =
		typeof persistedDetails === "object" &&
		persistedDetails !== null &&
		"piVerificationObligations" in persistedDetails
			? persistedDetails.piVerificationObligations
			: undefined;
	expect(persistedObligations, "the applied checkpoint keeps the exact verification obligation metadata").toEqual({
		version: 1,
		activeIds: obligationsBefore.map((obligation) => obligation.id),
		descriptions: trustedDescriptions,
		order: expectedOrder,
	});
	// Production rewrites the Active Task to the session's own task, so the applied summary is compared with the persisted entry.
	expect(checkpoint.summary, "the checkpoint summary keeps its open problem").toContain("## Open Problems");
	const persisted = created.sessionManager.getEntries().find((entry) => entry.type === "compaction");
	expect(persisted?.type === "compaction" ? persisted.summary : undefined, "the applied checkpoint is persisted").toBe(
		checkpoint.summary,
	);
	// Scripted before the reopen, in the order the root reaches them: the explicit refusal turn, then the goal's own idle
	// continuation, which repairs the limit, rechecks it, and completes the goal (the natural stop of the loop).
	const lateWrite = projectPath("src", "after-goal-completion.txt");
	const completionReportReached = createBarrier();
	let completionReportFailure: unknown;
	const completeFinalCall = (callId: string) => {
		const requirement = goalRequirementId();
		const goal = session.getGoalStateSnapshot();
		const evidence = goal?.evidence.find((item) => item.uri === "verify-pass-2");
		const linkedRequirement = goal?.requirements.find((item) => item.id === requirement);
		const linkedProof = world.systemOne.enabled
			? linkedRequirement?.evidenceIds.includes(evidence?.id ?? "")
			: linkedRequirement?.check?.command === VITEST_COMMAND;
		if (evidence?.verified !== true || !linkedProof) {
			throw new Error("the completion account has no verified current recheck linked to its requirement");
		}
		return [
			{
				id: callId,
				name: "goal",
				arguments: {
					action: "complete",
					account: {
						changes: [
							{
								path: "src/limits.ts",
								reason: "Raises MAX_RETRIES from 3 to 5.",
								evidenceIds: [evidence.id],
								serves: [requirement],
							},
						],
						assumptions: [],
						regressions: [{ path: "MAX_RETRIES equals 5", evidenceIds: [evidence.id] }],
					},
				},
			},
			{ id: "late-write-after-complete", name: "write", arguments: { path: lateWrite, content: "late" } },
		];
	};
	world.provider.enqueue(
		"root",
		calls("read-after-reopen", [{ id: "read-after-reopen-1", name: "read", arguments: { path: LIMITS_PATH } }]),
		{
			name: "read-after-reopen-reported",
			check: (request) => assertBatchOk(request, "read-after-reopen"),
			reply: {
				content: [
					{ type: "toolCall", id: "complete-checkpoint-1", name: "goal", arguments: { action: "complete" } },
				],
				stopReason: "toolUse",
			},
		},
		{
			name: "checkpoint-refusal-reported",
			check: (request) => {
				refusedGoal(
					request,
					"completion after the checkpoint and reopen",
					"active verification obligation(s) remain",
				);
				// The deliberate 1k recent-keep moves the kept tail past the failed run, so its output is outside the provider
				// context: the obligation must outlive a receipt the model can no longer see.
				// Exact identity, not only the output text: neither the failing call nor its result may be rebuilt into the context,
				// since redaction could erase the text while the receipt itself is retained.
				const replayedFailure = request.context.messages.some(
					(message) =>
						(message.role === "assistant" &&
							message.content.some((block) => block.type === "toolCall" && block.id === "verify-fail-1")) ||
						(message.role === "toolResult" && message.toolCallId === "verify-fail-1"),
				);
				if (replayedFailure || JSON.stringify(request.context.messages).includes("Tests  1 failed (1)")) {
					throw new Error(
						"the failed receipt (verify-fail-1) is still in the provider context after the checkpoint",
					);
				}
				// Trusted identity, not a summary word: the refusal names the exact obligation ids that were open before the
				// checkpoint, and the reopened root's own view reports those same ids and no others.
				const trustedIds = obligationsBefore.map((obligation) => obligation.id);
				const refusal = latestBatchResults(request).find((result) => result.toolName === "goal");
				expect(refusal?.text).toContain(`/verify (${trustedIds.join(", ")})`);
				const reopenedIds = session.getVerificationObligations().map((obligation) => obligation.id);
				if (JSON.stringify(reopenedIds) !== JSON.stringify(trustedIds)) {
					throw new Error(
						`the reopened view reports ${JSON.stringify(reopenedIds)}, expected ${JSON.stringify(trustedIds)}`,
					);
				}
			},
			reply: { content: [{ type: "text", text: "The obligation survives the checkpoint and the reopen." }] },
		},
		calls("edit-back-to-five", [
			{
				id: "edit-five-2",
				name: "edit",
				arguments: { path: LIMITS_PATH, edits: [{ oldText: "MAX_RETRIES = 4", newText: "MAX_RETRIES = 5" }] },
			},
		]),
		calls("vitest-recheck", [{ id: "verify-pass-2", name: "bash", arguments: { command: VITEST_COMMAND } }]),
		...(!world.systemOne.enabled
			? [
					dynamicCalls("attach-native-proof-check", () => [
						{
							id: "native-proof-check",
							name: "goal",
							arguments: {
								action: "set_requirement_check",
								requirementId: goalRequirementId(),
								check: { command: VITEST_COMMAND },
							},
						},
					]),
				]
			: []),
		calls("get-rechecked-goal", [{ id: "goal-get-recheck", name: "goal", arguments: { action: "get" } }]),
		dynamicCalls(
			"record-recheck-evidence",
			() => [
				{
					id: "evidence-recheck",
					name: "goal",
					arguments: {
						action: "add_evidence",
						kind: "test",
						uri: "verify-pass-2",
						summary: "The current recheck passed: MAX_RETRIES is 5.",
						requirementIds: [goalRequirementId()],
					},
				},
			],
			(request) => assertBatchOk(request, "get-rechecked-goal"),
		),
		dynamicCalls(
			"complete-final",
			() => completeFinalCall("complete-2"),
			(request) => {
				assertBatchOk(request, "record-recheck-evidence");
				assertCompletionRuleVisible(request);
			},
		),
		{
			name: "completed",
			check: (request) => {
				try {
					const results = latestBatchResults(request);
					expect(
						request.context.tools ?? [],
						`the final answer has no callable tools; completion receipts ${JSON.stringify(results)}; native spawns ${JSON.stringify(nativeProof?.spawned ?? [])}`,
					).toHaveLength(0);
					const completion = results.find((result) => result.toolName === "goal");
					expect(completion?.text, "the rechecked completion reaches the provider as a goal receipt").toContain(
						"goal complete recorded",
					);
					expect(completion?.text).toContain("Proof sheet");
					expect(
						results.find((result) => result.toolName === "write")?.isError,
						"a sibling proposed after completion receives a refusal",
					).toBe(true);
					expect(world.io.existsSync(lateWrite), "the refused sibling never touched the checkout").toBe(false);
				} catch (error) {
					completionReportFailure = error;
					throw error;
				} finally {
					completionReportReached.release();
				}
			},
			reply: { content: [{ type: "text", text: "The goal is complete." }] },
		},
	);
	const checkpointFile = created.sessionManager.getSessionFile();
	if (checkpointFile === undefined) throw new Error("the checkpointed session has no file");
	// Install the native check port before either root can yield to a pending continuation or terminal wake.
	const nativeProof = world.systemOne.enabled ? undefined : scriptRequirementCheckSpawn(world, VITEST_COMMAND);
	if (nativeProof)
		world.shell.enqueue({
			name: "native-goal-proof",
			command: VITEST_COMMAND,
			output: vitestPassed,
			exitCode: 0,
			check: () => limitsIs(5),
		});
	try {
		// A process close preserves the work handed to the goal across the reopen.
		expect(
			await world.disposeSessionInBody(session, { ordinaryWork: "preserve" }),
			"the checkpointed root must dispose cleanly",
		).toBeUndefined();
		created = await world.createRootSession("root", { sessionManager: world.openSessionManager(checkpointFile) });
		session = created.session;
		orchestrationRoot = session;
		session.subscribe((event) => {
			if (event.type === "warning") warnings.push(event.message);
		});
		trace.mark("root", "checkpoint.reopened");
		settlement.afterFreshOpen = settlementFacts(session, created.sessionManager, autonomy);
		// Restore the CLI's idle continuation; terminal wakes may already have started a turn during construction.
		session.restoreGoalRuntimeAfterResume();
		settlement.afterHostResume = settlementFacts(session, created.sessionManager, autonomy);
		await withDeadline(
			trace,
			"checked completion reaches its final provider request",
			completionReportReached.promise,
			90_000,
		);
		await withDeadline(trace, "auto-resumed goal settled", session.waitForForegroundIdle(), 90_000);
		if (completionReportFailure) throw completionReportFailure;
	} finally {
		nativeProof?.restore();
	}
	settlement.afterAutoResume = settlementFacts(session, created.sessionManager, autonomy);
	trace.mark("root", "goal.completed");
	expect(
		session.messages.at(-1),
		"the completing submission delivers its final answer before the next owner turn",
	).toMatchObject({
		role: "assistant",
		stopReason: "stop",
		content: expect.arrayContaining([{ type: "text", text: "The goal is complete." }]),
	});
	const completionReceipt = created.sessionManager
		.getBranch()
		.find(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "toolResult" &&
				entry.message.toolCallId === "complete-2",
		);
	expect(
		completionReceipt?.type === "message" ? completionReceipt.message : undefined,
		"the exact completion call has a durable successful tool receipt before the next owner turn",
	).toMatchObject({
		role: "toolResult",
		isError: false,
		content: expect.arrayContaining([
			expect.objectContaining({ type: "text", text: expect.stringContaining("goal complete recorded") }),
		]),
	});
	expect(
		session.getGoalStateSnapshot()?.status,
		`the host records the goal as completed; native settlement: ${JSON.stringify(settlement)}`,
	).toBe("completed");
	if (nativeProof)
		expect(session.getGoalStateSnapshot()?.evidence.some((item) => item.kind === "check" && item.verified)).toBe(
			true,
		);
	if (world.systemOne.enabled) {
		const accountRequests = world.systemOne.decoded.filter(
			(request) => request.phase === "verify-checkpoint" && "shows_true_2" in request.questions,
		);
		expect(accountRequests, "completion reaches the change account judgment after the matching recheck").toHaveLength(
			1,
		);
		const accountState = accountRequests[0]?.state;
		const currentEvidence = session.getGoalStateSnapshot()?.evidence.find((item) => item.uri === "verify-pass-2");
		expect(accountState, "the account judges the real change and its linked passing recheck").toMatchObject({
			s0: "Raises MAX_RETRIES from 3 to 5.",
			e0: expect.stringContaining("src/limits.ts"),
			s1: "This change helps achieve: MAX_RETRIES equals 5.",
			e1: expect.stringContaining(`${currentEvidence?.id}: [verified]`),
			s2: 'The evidence shows "MAX_RETRIES equals 5" in the actual workflow, including the combined outcome and relevant ordering when components interact.',
			e2: expect.stringContaining(`${currentEvidence?.id}: [verified]`),
		});
	}
	expect(
		getLatestGoalStateSnapshot(created.sessionManager)?.status,
		"the persisted goal snapshot agrees with the host",
	).toBe("completed");
	// The owner request that started the goal was handed to it; the goal's completion fulfills that request.
	const completedGoalId = session.getGoalStateSnapshot()?.goalId;
	const goalRequests = session.getDecisionLedger()!.ordinaryWork.forSession(created.sessionManager.getSessionId());
	expect(
		goalRequests.filter((row) => row.reason === `explicit_goal_owns_request:${completedGoalId}`),
		"no request stays handed to the completed goal",
	).toEqual([]);
	const fulfilledByGoal = goalRequests.filter((row) => row.reason === "goal_completed");
	expect(fulfilledByGoal.length, "the request the goal took over settles with it").toBeGreaterThan(0);
	expect(
		fulfilledByGoal.map((row) => row.status),
		"a completed goal fulfills the request it took over",
	).toEqual(fulfilledByGoal.map(() => "fulfilled"));
	expect(
		receiptsOf(replayMailbox).filter(
			(receipt) => receipt.messageId === firstAdmission.messageId && receipt.kind === "control",
		),
		"one durable control receipt per idempotency key",
	).toHaveLength(1);
	// One SQLite connection at a time: the active root's journey assertions are complete, so it disposes before the auxiliary root opens.
	expect(
		await world.disposeSessionInBody(session),
		"the active root disposes before the auxiliary root opens",
	).toBeUndefined();
	// E positive (stale background pass, failure first): the main root has completed and disposed. An auxiliary native root, with no goal, runs the
	// failing check, then a matching background pass starts and is held. The pass is released while that root is idle, so its exact background
	// terminal hands off to the idle root, which consumes it; the obligation the failure opened clears on that handoff.
	const eBgGate = createBarrier();
	const eWake = createBarrier();
	// The auxiliary root's worker terminal deliveries pass through an interposition that refuses one only when R31 arms it.
	const eDeliveries = createWorkerDeliveryRefusals();
	const eAux = await world.createRootSession("root", {
		sessionManager: world.createSessionManager(),
		workerTerminalDelivery: eDeliveries.interpose,
	});
	const eSession = eAux.session;
	const eJudgments = {
		capabilities_authorized: { kind: "noul", probability: 0.02 },
		changes_model_pools: { kind: "noul", probability: 0.02 },
		local_commits_only: { kind: "noul", probability: 0.02 },
		lifts_delivery_block: { kind: "noul", probability: 0.02 },
		full_handoff: { kind: "noul", probability: 0.02 },
		optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
	} as const;
	world.shell.enqueue(
		{ name: "e-fail-stale", command: VITEST_COMMAND, output: vitestFailed, exitCode: 1 },
		{
			name: "e-pass-stale-bg",
			command: VITEST_COMMAND,
			output: vitestPassed,
			exitCode: 0,
			gate: eBgGate.promise,
		},
	);
	let eBgTaskId: string | undefined;
	// The steer witness: the owner's steer ends a long tool_task wait on the running pass, and a short wait
	// with no steer ends on its own bound. The waits' bounds run on the `background-tool-task` timers, which
	// no journey advances elsewhere: the long bound never expires here, the short one only when advanced.
	const E_STEER_WORDS = "Note the background check's start time in your reply.";
	const E_STEERED_WAIT_MS = 300_000;
	const E_TIMED_WAIT_MS = 1_000;
	const eSteerSeen: {
		steered?: string;
		steeredDetails?: unknown;
		steerRead?: boolean;
		shellRequests?: number;
		timedOut?: string;
		timedOutDetails?: unknown;
		shellRequestsAfterTimeout?: number;
	} = {};
	world.provider.enqueue(
		"root",
		calls("e-fail", [{ id: "e-fail-1", name: "bash", arguments: { command: VITEST_COMMAND } }]),
		{
			name: "e-fail-reported",
			check: (request) => {
				const run = latestBatchResults(request).find((result) => result.toolName === "bash");
				if (run?.isError !== true)
					throw new Error(`the stale failure did not report a failed check: ${run?.text ?? "no result"}`);
			},
			reply: { content: [{ type: "text", text: "The stale check failed." }] },
		},
		calls("e-bg-start", [{ id: "e-bg-1", name: "bash", arguments: { command: VITEST_COMMAND, background: true } }]),
		{
			name: "e-bg-started",
			check: (request) => {
				eBgTaskId = backgroundTaskIdOf(request);
			},
			reply: { content: [{ type: "text", text: "The background check is running." }] },
		},
		// The steer witness's turn (see below): a wait the steer ends, then a wait its own bound ends.
		dynamicCalls("e-steer-wait", () => [
			{
				id: "e-steer-wait-1",
				name: "tool_task",
				arguments: { action: "wait", taskId: eBgTaskId, timeoutMs: E_STEERED_WAIT_MS },
			},
		]),
		dynamicCalls(
			"e-steer-read",
			() => [
				{
					id: "e-timeout-wait-1",
					name: "tool_task",
					arguments: { action: "wait", taskId: eBgTaskId, timeoutMs: E_TIMED_WAIT_MS },
				},
			],
			(request) => {
				eSteerSeen.steered = latestBatchResults(request).find((result) => result.toolName === "tool_task")?.text;
				eSteerSeen.steeredDetails = lastToolResultDetails(eSession, "tool_task");
				eSteerSeen.steerRead = requestTexts(request).some((value) => value.includes(E_STEER_WORDS));
				eSteerSeen.shellRequests = world.shell.requests.length;
			},
		),
		{
			name: "e-timeout-read",
			check: (request) => {
				eSteerSeen.timedOut = latestBatchResults(request).find((result) => result.toolName === "tool_task")?.text;
				eSteerSeen.timedOutDetails = lastToolResultDetails(eSession, "tool_task");
				eSteerSeen.shellRequestsAfterTimeout = world.shell.requests.length;
			},
			reply: { content: [{ type: "text", text: "The background check keeps running." }] },
		},
		{
			name: "e-wake",
			check: (request) => {
				if (eBgTaskId === undefined || !handoffFor(request, eBgTaskId)) {
					throw new Error("the background terminal does not reach the idle root");
				}
				eWake.release();
			},
			reply: { content: [{ type: "text", text: "The stale pass handed off." }] },
		},
	);
	world.systemOne.enterPhase("e-fail", eJudgments);
	await withDeadline(trace, "E aux failure reported", eSession.prompt("Run the stale check."));
	expect(eSession.messages.at(-1)).toMatchObject({
		role: "assistant",
		stopReason: "error",
		errorMessage: "verification_handoff_required",
	});
	expect(
		world.systemOne.decoded.some((request) => request.phase === "e-fail" && "states_tests_pass" in request.questions),
	).toBe(false);
	const eFailIds = eSession.getVerificationObligations().map((obligation) => obligation.id);
	expect(eFailIds.length, "the stale failure opens exactly one obligation").toBe(1);
	world.systemOne.enterPhase("e-bg", { ...eJudgments, ...NO_DELIVERY_CLAIMS });
	await withDeadline(trace, "E aux background pass started", eSession.prompt("Start the background check."));
	expect(eSession.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	if (world.systemOne.enabled)
		expect(
			world.systemOne.decoded.some(
				(request) => request.phase === "e-bg" && "states_tests_pass" in request.questions,
			),
		).toBe(true);
	expect(
		eSession.getVerificationObligations().map((obligation) => obligation.id),
		"the held background pass leaves the failure's obligation open",
	).toEqual(eFailIds);
	// The steer witness, still in the "e-bg" phase: the steer and this turn ask only judgments it declares.
	// The steer is queued from the first wait's start event, so it lands while that wait runs; the short
	// bound is advanced from the second wait's start event, after the wait armed it. The pass stays held.
	expect(eBgTaskId, "the background pass reported its task id").toBeDefined();
	const eShellBefore = world.shell.requests.length;
	const eWaitEnds: WaitEndReport[] = [];
	let eWaitStarts = 0;
	let eSteerAdmitted: Promise<unknown> | undefined;
	let eTimeoutFired: number | undefined;
	let eArmedBeforeAdvance: number[] = [];
	const unsubscribeEWaits = eSession.subscribe((event) => {
		if (event.type !== "wait" || event.id !== "tool_task.wait") return;
		if (event.phase === "end" && event.end !== undefined) eWaitEnds.push(event.end);
		if (event.phase !== "start") return;
		eWaitStarts++;
		if (eWaitStarts === 1) {
			queueMicrotask(() => {
				eSteerAdmitted = trace.track(eSession.steer(E_STEER_WORDS));
			});
		} else if (eWaitStarts === 2) {
			queueMicrotask(() => {
				eArmedBeforeAdvance = world.timers.armedDelays("background-tool-task");
				eTimeoutFired = world.timers.advance("background-tool-task", E_TIMED_WAIT_MS);
			});
		}
	});
	try {
		await withDeadline(trace, "E aux steered wait turn", eSession.prompt("Wait for the background check."));
	} finally {
		unsubscribeEWaits();
	}
	expect(eSteerAdmitted, "the first wait's start queued the steer").toBeDefined();
	await withDeadline(trace, "E aux steer admitted", eSteerAdmitted ?? Promise.resolve());
	const waitDetail = (details: unknown, key: "waitEnd" | "status"): unknown =>
		isRecordObject(details) ? details[key] : undefined;
	expect(eSteerSeen.steered, "the steered wait says it was steered").toContain("Wait steered");
	expect(eSteerSeen.steered, "a steered wait never reads as an expired bound").not.toContain("Still running after");
	expect(waitDetail(eSteerSeen.steeredDetails, "waitEnd"), "the steered wait's typed end").toBe("steered");
	expect(waitDetail(eSteerSeen.steeredDetails, "status"), "the task keeps running past the steer").toBe("running");
	expect(eSteerSeen.steerRead, "the steer is read at the next provider boundary").toBe(true);
	expect(eSteerSeen.shellRequests, "the steer re-runs nothing").toBe(eShellBefore);
	world.faultMatrix.witness("steer-ended-tool-task-wait", { control: false });
	// Control: the same wait with no steer ends on its own bound and says so. Nothing advanced this owner before, so an
	// armed delay is its due time: the short bound is the only alarm the advance can reach.
	expect(
		eArmedBeforeAdvance.filter((delayMs) => delayMs <= E_TIMED_WAIT_MS),
		"the short bound is the only alarm due within the advance",
	).toEqual([E_TIMED_WAIT_MS]);
	expect(eTimeoutFired, "advancing the short bound fires exactly that bound").toBe(1);
	expect(eSteerSeen.timedOut, "the unsteered wait reports its expired bound").toContain("Still running after");
	expect(eSteerSeen.timedOut, "an expired bound never reads as a steer").not.toContain("Wait steered");
	expect(waitDetail(eSteerSeen.timedOutDetails, "waitEnd"), "the unsteered wait's typed end").toBe("timed_out");
	expect(waitDetail(eSteerSeen.timedOutDetails, "status"), "the task still runs after the bound").toBe("running");
	expect(eSteerSeen.shellRequestsAfterTimeout, "the expired bound re-runs nothing").toBe(eShellBefore);
	expect(eWaitEnds, "one typed end per wait on the status stream, in order").toEqual([
		{ kind: "steered", by: "owner.steer", decision: "decided" },
		{ kind: "timed_out", boundMs: E_TIMED_WAIT_MS },
	]);
	world.faultMatrix.witness("steer-ended-tool-task-wait", { control: true });
	expect(
		eSession.getVerificationObligations().map((obligation) => obligation.id),
		"the waits leave the failure's obligation open while the pass is held",
	).toEqual(eFailIds);
	eBgGate.release();
	await withDeadline(trace, "E aux handoff reached the idle root", eWake.promise, 120_000);
	await withDeadline(trace, "E aux settled", eSession.waitForForegroundIdle(), 120_000);
	expect(
		eSession.getVerificationObligations().map((obligation) => obligation.id),
		"the background terminal's handoff clears the failure's obligation",
	).toEqual([]);
	const eRecord = loadBackgroundToolTaskRecordsNewestFirst(eAux.sessionManager).find(
		(record): record is BackgroundToolTaskRecord => isRecordObject(record) && record.taskId === eBgTaskId,
	);
	expect(eRecord?.toolCallId, "the canonical background record names the held pass call").toBe("e-bg-1");
	expect(eRecord?.status, "the canonical background record is the completed terminal").toBe("completed");
	expect(eRecord?.terminalDelivery, "the terminal was delivered to the idle root").toBe("delivered");
	// R18 control: the same idle-root wake-up with the session file accepting its append is delivered at once.
	if (!world.systemOne.enabled) world.faultMatrix.witness("R18", { control: true });
	expect(eRecord?.piVerification?.status, "the canonical record carries the passing verification receipt").toBe(
		"passed",
	);
	{
		// Reverse the main root's race. A failure started first must not reopen the check after a newer pass.
		const releaseFailure = createBarrier();
		const failureHandedOff = createBarrier();
		let olderTaskId: string | undefined;
		world.shell.enqueue(
			{
				name: "e-older-failure",
				command: VITEST_COMMAND,
				output: vitestFailed,
				exitCode: 1,
				gate: releaseFailure.promise,
			},
			{ name: "e-newer-pass", command: VITEST_COMMAND, output: vitestPassed, exitCode: 0 },
		);
		world.provider.enqueue(
			"root",
			calls("e-start-older", [
				{ id: "e-older", name: "bash", arguments: { command: VITEST_COMMAND, background: true } },
			]),
			dynamicCalls("e-run-newer", (request) => {
				olderTaskId = backgroundTaskIdOf(request);
				return [{ id: "e-newer", name: "bash", arguments: { command: VITEST_COMMAND } }];
			}),
			text("e-newer-reported", "The foreground run finished."),
			{
				...text("e-older-reported", "The earlier background run failed."),
				check: (request) => {
					if (!olderTaskId || !handoffFor(request, olderTaskId)) throw new Error("missing older failure handoff");
					failureHandedOff.release();
				},
			},
		);
		await withDeadline(
			trace,
			"E newer foreground pass",
			eSession.prompt("Run the check in the background, then again in the foreground."),
		);
		expect(lastToolResultDetails(eSession, "bash")).toMatchObject({
			piVerification: { id: eFailIds[0], status: "passed" },
		});
		releaseFailure.release();
		await withDeadline(trace, "E older failure handed off", failureHandedOff.promise, 120_000);
		await withDeadline(trace, "E older failure settled", eSession.waitForForegroundIdle(), 120_000);
		expect(eSession.getVerificationObligations()).toEqual([]);
		expect(eSession.messages.findLast((message) => message.role === "assistant")?.stopReason).toBe("stop");

		const file = eAux.sessionManager.getSessionFile();
		if (!file) throw new Error("missing auxiliary transcript");
		const replay = world.openSessionManager(file).buildSessionContext().messages;
		expect(replay).toContainEqual(
			expect.objectContaining({
				role: "custom",
				details: expect.objectContaining({
					piVerificationEvents: [
						expect.objectContaining({ id: eFailIds[0], status: "failed", originTaskId: olderTaskId }),
					],
				}),
			}),
		);
		expect(new VerificationObligationTracker(replay).getActiveIds()).toEqual([]);
	}
	{
		// E11 runs on an auxiliary root with no goal, so it proves the large-output artifact, the native status pointer and the chunked
		// read on that root alone, with no live goal competing for it. The main root's default goal continuation stays enabled and independent.
		const session = eSession;
		const created = eAux;
		// E11 (large worker output through the native artifact, read back by native status): a worker emits a large distinct text
		// block and a truthful typed report in one final assistant message. The raw text becomes the artifact; status by agentId
		// names it; a small follow-up report must borrow no older pointer; the historical lane keeps its own pointer.
		const E11_LARGE = [
			"E11-LARGE-OUTPUT-MARKER",
			...Array.from(
				{ length: 1400 },
				(_unused, index) =>
					`E11 report line ${index}: checkpoint ${index % 97} recorded value ${(index * 2654435761) % 1000003}.`,
			),
		].join("\n");
		// A second, distinct large generation: its own marker and lines, so each generation has its own digest.
		const E11_LARGE_SECOND = [
			"E11-SECOND-LARGE-MARKER",
			...Array.from(
				{ length: 1400 },
				(_unused, index) =>
					`E11 second report line ${index}: segment ${index % 89} recorded value ${(index * 1103515245) % 999983}.`,
			),
		].join("\n");
		const E11_REPORT = "The large output is reported.";
		const E11_REPORT_SECOND = "The second large output is reported.";
		const E11_SMALL = "Small report is ready.";
		expect(Buffer.byteLength(E11_LARGE), "the output exceeds the inline threshold").toBeGreaterThan(
			WORKER_TERMINAL_OUTPUT_INLINE_BYTES,
		);
		const e11Reported = createBarrier();
		const e11SecondReported = createBarrier();
		// The second generation's provider turn is held before its terminal: the status reads happen while it runs.
		const e11SecondHeld = createBarrier();
		let e11SecondEpoch: number | undefined;
		const e11SecondRelease = createBarrier();
		const e11SmallReported = createBarrier();
		const startIdentity = (): { agentId: string; laneId: string } => {
			for (const message of session.messages) {
				if (message.role !== "toolResult" || message.toolName !== "delegate") continue;
				const details = message.details as
					| { started?: unknown; label?: unknown; agentId?: unknown; laneId?: unknown }
					| undefined;
				if (
					details?.started === true &&
					details.label === "Report the large output once." &&
					typeof details.agentId === "string" &&
					typeof details.laneId === "string"
				) {
					return { agentId: details.agentId, laneId: details.laneId };
				}
			}
			throw new Error("the start result carries no agent or lane id");
		};
		// The first generation's artifact file, resolved from the admitted attempt's native result at the read's request.
		const e11ArtifactPath = (): string => {
			// Pure projection read: the admitted agent's first attempt that carries a native result, at the read's request.
			const attempt = Object.values(session.backgroundLanes.getTaskRuntimeSnapshot()?.attempts ?? {}).find(
				(candidate) => candidate.taskId === startIdentity().laneId && candidate.result !== undefined,
			);
			const uri = attempt?.result?.artifacts[0]?.uri;
			if (typeof uri !== "string") throw new Error("the first large attempt carries no artifact");
			return fileURLToPath(uri);
		};
		// The continuation offset a truncated read announces; a read without one is the last chunk.
		const e11ContinuationOffset = (request: ScriptedRequest, toolCallId: string): number => {
			const result = request.context.messages.find(
				(message) => message.role === "toolResult" && message.toolCallId === toolCallId,
			);
			const text =
				result?.role === "toolResult"
					? result.content.map((block) => (block.type === "text" ? block.text : "")).join("")
					: "";
			const match = /Use offset=(\d+) to continue\./.exec(text);
			if (!match) throw new Error(`the read ${toolCallId} announces no continuation`);
			return Number(match[1]);
		};
		const e11Observed: {
			sequence?: number;
			stopReason?: string;
			blockTypes?: string[];
			textBytes?: number;
			markerCount?: number;
		} = {};
		world.provider.enqueue(
			"worker-c",
			{
				name: "e11-large-report",
				onTerminal: (request, message) => {
					const text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
					e11Observed.sequence = request.sequence;
					e11Observed.stopReason = message.stopReason;
					e11Observed.blockTypes = message.content.map((block) => block.type);
					e11Observed.textBytes = Buffer.byteLength(text);
					e11Observed.markerCount = text.split("E11-LARGE-OUTPUT-MARKER").length - 1;
				},
				reply: {
					content: [
						{ type: "text", text: E11_LARGE },
						{
							type: "toolCall",
							id: "e11-report-1",
							name: "submit_report",
							arguments: { status: "completed", summary: E11_REPORT },
						},
					],
					stopReason: "toolUse",
				},
			},
			{
				name: "e11-second-large-report",
				check: () => {
					e11SecondHeld.release();
				},
				gate: e11SecondRelease.promise,
				reply: {
					content: [
						{ type: "text", text: E11_LARGE_SECOND },
						{
							type: "toolCall",
							id: "e11-report-2",
							name: "submit_report",
							arguments: { status: "completed", summary: E11_REPORT_SECOND },
						},
					],
					stopReason: "toolUse",
				},
			},
			{
				name: "e11-small-report",
				reply: {
					content: [
						{
							type: "toolCall",
							id: "e11-small-1",
							name: "submit_report",
							arguments: { status: "completed", summary: E11_SMALL },
						},
					],
					stopReason: "toolUse",
				},
			},
		);
		world.provider.enqueue(
			"root",
			calls("e11-start", [
				{
					id: "e11-start-1",
					name: "delegate",
					arguments: {
						action: "start",
						model: { provider: "harness-script", modelId: "worker-c" },
						instructions: "Report the large output once.",
					},
				},
			]),
			{ name: "e11-started", reply: { content: [{ type: "text", text: "The large worker is running." }] } },
			dynamicCalls(
				"e11-handoff",
				(request) => [
					{
						id: "e11-status-1",
						name: "delegate",
						arguments: { action: "status", agentId: latestAgentIdForTrack(request, "worker-c") },
					},
				],
				(request) => {
					if (!JSON.stringify(request.context.messages).includes(E11_REPORT)) {
						throw new Error("the large worker's report did not reach the root");
					}
					if (
						JSON.stringify(world.provider.getPendingStepNames("worker-c")) !==
						JSON.stringify(["e11-second-large-report", "e11-small-report"])
					) {
						throw new Error(
							`the large turn left other steps pending: ${JSON.stringify(world.provider.getPendingStepNames("worker-c"))}`,
						);
					}
					e11Reported.release();
				},
			),
			{ name: "e11-read", reply: { content: [{ type: "text", text: "The large output is read." }] } },
			dynamicCalls("e11-chunk-1", () => [
				{ id: "e11-read-1", name: "read", arguments: { path: e11ArtifactPath() } },
			]),
			dynamicCalls("e11-chunk-2", (request) => [
				{
					id: "e11-read-2",
					name: "read",
					arguments: { path: e11ArtifactPath(), offset: e11ContinuationOffset(request, "e11-read-1") },
				},
			]),
			{ name: "e11-chunked", reply: { content: [{ type: "text", text: "The artifact is read in chunks." }] } },
			dynamicCalls("e11-follow-large", (request) => [
				{
					id: "e11-follow-large-1",
					name: "delegate",
					arguments: {
						action: "follow_up",
						agentId: latestAgentIdForTrack(request, "worker-c"),
						message: "Report the second large output.",
					},
				},
			]),
			{
				name: "e11-follow-large-started",
				check: () => {
					e11SecondEpoch = session.getForegroundActivity().epoch;
					if (e11SecondEpoch === undefined)
						throw new Error("the second report foreground turn holds no submission epoch");
				},
				reply: { content: [{ type: "text", text: "The second large report is running." }] },
			},
			dynamicCalls("e11-status-current", () => [
				{
					id: "e11-status-current-1",
					name: "delegate",
					arguments: { action: "status", agentId: startIdentity().agentId },
				},
			]),
			dynamicCalls("e11-status-historical-held", () => [
				{
					id: "e11-status-historical-1",
					name: "delegate",
					arguments: { action: "status", laneId: startIdentity().laneId },
				},
			]),
			{
				name: "e11-held-read",
				reply: { content: [{ type: "text", text: "The second report is still running." }] },
			},
			dynamicCalls(
				"e11-second-handoff",
				(request) => [
					{
						id: "e11-status-4",
						name: "delegate",
						arguments: { action: "status", agentId: latestAgentIdForTrack(request, "worker-c") },
					},
				],
				(request) => {
					if (!JSON.stringify(request.context.messages).includes(E11_REPORT_SECOND)) {
						// Bounded mismatch diagnostic: pure reads and one console line, taken before the same primary Error is thrown.
						// The attempt read is keyed by the admitted agent identity, because the running-attempt binding is declared later.
						const primary = new Error("the second large report did not reach the root");
						const mismatchDx: unknown[] = [];
						try {
							const foreground = session.getResourceSnapshot().foregroundRecovery;
							const activity = session.getForegroundActivity();
							const agentId = startIdentity().agentId;
							const mismatch = JSON.stringify({
								sequence: request.sequence,
								modelId: request.model.id,
								oldCapturedEpoch: e11SecondEpoch,
								activityEpoch: activity.epoch,
								activityBusy: activity.busy,
								submissionEpoch: foreground.submissionEpoch,
								activeRuns: foreground.activeRuns,
								pendingIdleContinuation: session.backgroundLanes.hasPendingIdleContinuation(),
								agentId,
								agentAttempts: Object.values(session.backgroundLanes.getTaskRuntimeSnapshot()?.attempts ?? {})
									.filter((attempt) => attempt.agentId === agentId)
									.map((attempt) => ({
										attemptId: attempt.attemptId,
										taskId: attempt.taskId,
										status: attempt.status,
										reasonCode: attempt.reasonCode,
									})),
								lastRequestTexts: requestTexts(request)
									.slice(-8)
									.map((text) => text.slice(0, 750)),
							});
							console.error(`second report handoff mismatch: ${mismatch}`);
						} catch (error) {
							mismatchDx.push(error);
						}
						if (mismatchDx.length > 0) {
							throw new AggregateError([primary, ...mismatchDx], "the second report handoff diagnostic failed");
						}
						throw primary;
					}
					e11SecondReported.release();
				},
			),
			{
				name: "e11-second-read",
				reply: { content: [{ type: "text", text: "The second large output is read." }] },
			},
			dynamicCalls("e11-follow", (request) => [
				{
					id: "e11-follow-1",
					name: "delegate",
					arguments: {
						action: "follow_up",
						agentId: latestAgentIdForTrack(request, "worker-c"),
						message: "Report briefly.",
					},
				},
			]),
			{
				name: "e11-follow-started",
				reply: { content: [{ type: "text", text: "The brief follow-up is running." }] },
			},
			dynamicCalls(
				"e11-small-handoff",
				(request) => [
					{
						id: "e11-status-2",
						name: "delegate",
						arguments: { action: "status", agentId: latestAgentIdForTrack(request, "worker-c") },
					},
				],
				(request) => {
					if (!JSON.stringify(request.context.messages).includes(E11_SMALL)) {
						throw new Error("the small follow-up report did not reach the root");
					}
					e11SmallReported.release();
				},
			),
			dynamicCalls("e11-historical", () => [
				{
					id: "e11-status-3",
					name: "delegate",
					arguments: { action: "status", laneId: startIdentity().laneId },
				},
			]),
			dynamicCalls("e11-retire", () => [
				{
					id: "e11-retire-1",
					name: "delegate",
					arguments: { action: "retire", agentId: startIdentity().agentId },
				},
			]),
			{ name: "e11-done", reply: { content: [{ type: "text", text: "Both reports are read." }] } },
		);
		// This auxiliary root has no goal: its owner-policy keys are declared here, without the goal's
		// per-turn families. Worker task fitness stays undeclared while modelRouter.fitnessGate is off.
		world.systemOne.enterPhase("e11", {
			changes_model_pools: { kind: "noul", probability: 0.02 },
			capabilities_authorized: { kind: "noul", probability: 0.02 },
			local_commits_only: { kind: "noul", probability: 0.02 },
			lifts_delivery_block: { kind: "noul", probability: 0.02 },
			full_handoff: { kind: "noul", probability: 0.02 },
			optional_tool_0: { kind: "choice", choice: "unchanged", confidence: 0.97 },
		});
		await withDeadline(trace, "E11 start turn", session.prompt("Start the large report worker and read its output."));
		settlement.afterE11AuxStart = settlementFacts(session, created.sessionManager, autonomy);
		await withDeadline(trace, "large worker reported", e11Reported.promise, 90_000);
		await withDeadline(trace, "E11 read turn settled", session.waitForForegroundIdle(), 90_000);
		await withDeadline(trace, "chunked artifact read", session.prompt("Read the large output in chunks."), 90_000);
		// One owned epoch promise and listener, armed before the second request. Its outcome is tagged at once, so the wait
		// never rethrows an observer cause on its own. Independent causes are collected after the block, scenario first.
		const e11Epoch: { settle?: { resolve: () => void; reject: (cause: unknown) => void } } = {};
		const e11Released = new Promise<void>((resolve, reject) => {
			e11Epoch.settle = { resolve, reject };
		});
		const e11Outcome = e11Released.then(
			() => ({ released: true as const }),
			(cause: unknown) => ({ released: false as const, cause }),
		);
		const e11Check = (): void => {
			const settle = e11Epoch.settle;
			if (settle === undefined || e11SecondEpoch === undefined) return;
			try {
				if (
					session.getForegroundActivity().epoch !== e11SecondEpoch &&
					session.getResourceSnapshot().foregroundRecovery.activeRuns === 0
				) {
					e11Epoch.settle = undefined;
					settle.resolve();
				}
			} catch (error) {
				e11Epoch.settle = undefined;
				settle.reject(error);
			}
		};
		const e11Unsubscribe = session.subscribeForegroundActivity(e11Check);
		let scenarioCaught = false;
		let scenarioCause: unknown;
		let scenarioCutoff = false;
		let observedOutcome: { released: true } | { released: false; cause: unknown } | undefined;
		try {
			await withDeadline(
				trace,
				"second large report requested",
				session.prompt("Ask for the second large report."),
				90_000,
			);
			await withDeadline(trace, "second large held", e11SecondHeld.promise, 90_000);
			if (e11SecondEpoch === undefined) throw new Error("the second report foreground epoch was never captured");
			e11Check();
			await withDeadline(trace, "second foreground epoch released", e11Outcome, 90_000);
		} catch (error) {
			scenarioCaught = true;
			scenarioCause = error;
		} finally {
			e11Unsubscribe();
			const pending = e11Epoch.settle;
			if (pending !== undefined && scenarioCaught) {
				e11Epoch.settle = undefined;
				scenarioCutoff = true;
				pending.reject(scenarioCause);
			}
			observedOutcome = await e11Outcome;
		}
		const e11Causes: unknown[] = [];
		if (scenarioCaught) e11Causes.push(scenarioCause);
		if (observedOutcome !== undefined && !observedOutcome.released && !scenarioCutoff) {
			e11Causes.push(observedOutcome.cause);
		}
		if (e11Causes.length === 1) throw e11Causes[0];
		if (e11Causes.length > 1) throw new AggregateError(e11Causes, "the second report foreground observation failed");
		// Bounded held-status diagnostic. Pure reads only: BEFORE capture runs immediately before the same prompt call, with no await
		// between them. A post-rejection capture, the console line and serialization are recorded in order after the primary error, and
		// only actual diagnostic failures aggregate with it. Health is the public getter, bound to decisionEngine presence (qualified).
		const heldStatusDx: unknown[] = [];
		const captureHeldStatus = (): Record<string, unknown> => {
			const activity = session.getForegroundActivity();
			const foreground = session.getResourceSnapshot().foregroundRecovery;
			const health = session.getSemanticPlaneHealth();
			return {
				oldCapturedEpoch: e11SecondEpoch,
				activityEpoch: activity.epoch,
				activityBusy: activity.busy,
				submissionEpoch: foreground.submissionEpoch,
				activeRuns: foreground.activeRuns,
				foregroundRetrying: foreground.retrying,
				isStreaming: session.isStreaming,
				isCompacting: session.isCompacting,
				isRetrying: session.isRetrying,
				pendingIdleContinuation: session.backgroundLanes.hasPendingIdleContinuation(),
				semanticState: health.state,
				inFlightEvaluationIds: (health.inFlightEvaluations ?? []).map((evaluation) => evaluation.evaluationId),
				completedEvaluationIds: session
					.getSemanticEvaluations()
					.slice(-20)
					.map((record) => record.evaluationId),
			};
		};
		let heldStatusBefore: Record<string, unknown> | undefined;
		try {
			heldStatusBefore = captureHeldStatus();
		} catch (error) {
			heldStatusDx.push(error);
		}
		const heldStatusPrompt = session.prompt("Check the second report while it runs.");
		try {
			await withDeadline(trace, "held status turn", heldStatusPrompt, 90_000);
		} catch (primary) {
			let heldStatusAfter: Record<string, unknown> | undefined;
			try {
				heldStatusAfter = captureHeldStatus();
			} catch (error) {
				heldStatusDx.push(error);
			}
			let heldStatusText = "unserializable";
			try {
				heldStatusText = JSON.stringify({ before: heldStatusBefore, after: heldStatusAfter }).slice(0, 5000);
			} catch (error) {
				heldStatusDx.push(error);
			}
			try {
				console.error(`held status prompt refused: ${heldStatusText}`);
			} catch (error) {
				heldStatusDx.push(error);
			}
			if (heldStatusDx.length > 0) {
				throw new AggregateError([primary, ...heldStatusDx], "held status diagnostic failed after the refusal");
			}
			throw primary;
		}
		if (heldStatusDx.length === 1) {
			throw heldStatusDx[0];
		}
		if (heldStatusDx.length > 1) {
			throw new AggregateError(heldStatusDx, "held status diagnostic capture failed before a successful prompt");
		}
		// Bounded control: while the second generation runs, its display carries no first-generation claim, pointer or digest and no
		// terminal result. It shows no current terminal yet; generation identity is pinned separately below.
		const e11HeldDetails = (toolCallId: string): Record<string, unknown> => {
			const entry = created.sessionManager
				.getBranch()
				.find(
					(candidate) =>
						candidate.type === "message" &&
						candidate.message.role === "toolResult" &&
						candidate.message.toolCallId === toolCallId,
				);
			if (entry?.type !== "message" || entry.message.role !== "toolResult") {
				throw new Error(`no durable status result for ${toolCallId}`);
			}
			return (entry.message.details ?? {}) as Record<string, unknown>;
		};
		const e11Running = Object.values(session.backgroundLanes.getTaskRuntimeSnapshot()?.attempts ?? {}).find(
			(attempt) => attempt.agentId === startIdentity().agentId && attempt.status === "running",
		);
		if (e11Running === undefined) throw new Error("the second generation has no running attempt");
		const e11Current = e11HeldDetails("e11-status-current-1");
		const e11Historical = e11HeldDetails("e11-status-historical-1");
		expect(
			{ agentId: e11Current.agentId, laneId: e11Current.laneId },
			"the running display names the admitted agent and its own lane",
		).toEqual({ agentId: startIdentity().agentId, laneId: e11Running.taskId });
		expect(e11Current.claimSummary, "the running attempt borrows no first-generation claim").toBeUndefined();
		expect(e11Current.outputArtifactUri, "the running attempt borrows no first-generation pointer").toBeUndefined();
		expect(JSON.stringify(e11Current), "the running display carries no first-generation proof").not.toContain(
			E11_REPORT,
		);
		expect(JSON.stringify(e11Current), "the running display carries no first-generation digest").not.toContain(
			createHash("sha256").update(E11_LARGE).digest("hex"),
		);
		expect(
			{ laneId: e11Historical.laneId, claimSummary: e11Historical.claimSummary },
			"the historical lane still names the first generation's claim",
		).toEqual({ laneId: startIdentity().laneId, claimSummary: E11_REPORT });
		expect(typeof e11Historical.outputArtifactUri, "the historical lane keeps its first pointer").toBe("string");
		e11SecondRelease.release();
		await withDeadline(trace, "second large report", e11SecondReported.promise, 90_000);
		await withDeadline(trace, "second large read settled", session.waitForForegroundIdle(), 90_000);
		await withDeadline(trace, "brief follow-up", session.prompt("Ask for a brief follow-up report."), 90_000);
		await withDeadline(trace, "small worker reported", e11SmallReported.promise, 90_000);
		await withDeadline(trace, "E11 foreground settled", session.waitForForegroundIdle(), 90_000);
		settlement.afterE11AuxSettled = settlementFacts(session, created.sessionManager, autonomy);
		// Accepted native receipt linkage: the first generation's completed report has its matched successful submit receipt on the worker's own
		// persisted transcript, under its own call id. The incomplete side is pinned in the late block; this is the accepted side.
		const e11WorkerId = startIdentity().agentId;
		const e11Binding = session.backgroundLanes.getTaskRuntimeSnapshot()?.agents[e11WorkerId];
		if (e11Binding === undefined) throw new Error("the E11 worker has no binding for its receipts");
		const e11Transcript = new WorkerConversationStore()
			.open({
				agentDir: world.agentDir,
				orchestrationHome: ownerOrchestrationHome(world.agentDir),
				resumeContext: e11Binding.resumeContext,
				expectedLogicalAgentId: e11WorkerId,
			})
			.getRawTranscript();
		expect(
			matchedSubmitReceiptIn(e11Transcript, "e11-report-1"),
			"the accepted report has its matched successful submit receipt on the worker's persisted transcript",
		).toBe(true);
		// Durable canonical identities: each status read is found on the branch by its own tool call id, never by position.
		const e11Branch = created.sessionManager.getBranch();
		const e11Status = (toolCallId: string) => {
			const entry = e11Branch.find(
				(candidate) =>
					candidate.type === "message" &&
					candidate.message.role === "toolResult" &&
					candidate.message.toolCallId === toolCallId,
			);
			if (entry?.type !== "message" || entry.message.role !== "toolResult") {
				throw new Error(`no durable status result for ${toolCallId}`);
			}
			return entry.message.details as
				| {
						outputArtifactUri?: unknown;
						outputArtifactSizeBytes?: unknown;
						agentId?: unknown;
						laneId?: unknown;
						claimSummary?: unknown;
				  }
				| undefined;
		};
		const latestStatus = e11Status("e11-status-1");
		const followedStatus = e11Status("e11-status-2");
		const historicalStatus = e11Status("e11-status-3");
		const admitted = startIdentity();
		expect(
			{
				agentId: latestStatus?.agentId,
				laneId: latestStatus?.laneId,
				claimSummary: latestStatus?.claimSummary,
			},
			"the latest status names the admitted agent and its lane, and its own summary",
		).toEqual({ agentId: admitted.agentId, laneId: admitted.laneId, claimSummary: E11_REPORT });
		expect(followedStatus?.agentId, "the follow-up stays on the admitted agent").toBe(admitted.agentId);
		expect(followedStatus?.laneId, "the follow-up status names its own lane, not the first").not.toBe(
			admitted.laneId,
		);
		expect(followedStatus?.claimSummary, "the follow-up summary is its own").toBe(E11_SMALL);
		// The small third generation is its own admitted task: the one attempt that is neither the first nor the captured second.
		const e11Third = Object.values(session.backgroundLanes.getTaskRuntimeSnapshot()?.attempts ?? {}).filter(
			(attempt) =>
				attempt.agentId === admitted.agentId &&
				attempt.attemptId !== e11Running.attemptId &&
				attempt.taskId !== admitted.laneId,
		);
		expect(
			e11Third.map((attempt) => attempt.taskId),
			"exactly one third attempt is admitted",
		).toHaveLength(1);
		expect(followedStatus?.laneId, "the small status names the third attempt's own task").toBe(e11Third[0]?.taskId);
		expect(e11Observed, "the large step emitted one text-and-tool-call terminal with the exact text").toEqual({
			sequence: expect.any(Number),
			stopReason: "toolUse",
			blockTypes: ["text", "toolCall"],
			textBytes: Buffer.byteLength(E11_LARGE),
			markerCount: 1,
		});
		// Capture, native result and projection are separate observables, checked in that order: the file on disk under its
		// content digest, then the admitted attempt's native result, then the status pointer.
		// One observable chain, checked once so the failure names the layer: the file system, the admitted attempt's native
		// result, and the status pointer. Only names, counts, digests and sizes are recorded, never the raw text.
		const largeSha = createHash("sha256").update(E11_LARGE).digest("hex");
		const outputFiles = [...world.io.fileEntries().keys()].filter((path) => path.includes("worker-output-artifacts"));
		// The admitted task's own attempt, read from the native task runtime: the start lane is the task id of its first attempt.
		const admittedAttemptId = Object.values(session.backgroundLanes.getTaskRuntimeSnapshot()?.attempts ?? {}).find(
			(attempt) => attempt.taskId === admitted.laneId && attempt.result !== undefined,
		)?.attemptId;
		if (admittedAttemptId === undefined) throw new Error("the admitted lane carries no attempt id");
		const nativeAttempt = session.backgroundLanes.getWorkerAttemptResult(admittedAttemptId);
		const nativeUri = nativeAttempt?.artifacts[0]?.uri;
		const persistedReport = [...world.io.fileEntries()]
			.filter(([path]) => path.includes("worker-conversations") && path.endsWith(".jsonl"))
			.flatMap(([, content]) => content.split("\n").filter((line) => line.length > 0))
			.map(
				(line) =>
					JSON.parse(line) as {
						message?: { role?: string; content?: Array<{ type: string; text?: string; id?: string }> };
					} & { role?: string; content?: Array<{ type: string; text?: string; id?: string }> },
			)
			.map((entry) => entry.message ?? entry)
			.find(
				(message) =>
					message.role === "assistant" &&
					message.content?.some((block) => block.type === "toolCall" && block.id === "e11-report-1"),
			);
		const persistedText = (persistedReport?.content ?? [])
			.map((block) => (block.type === "text" ? (block.text ?? "") : ""))
			.join("");
		const e11Chain = {
			persistedAssistantTextBytes: Buffer.byteLength(persistedText),
			persistedMarkerCount: persistedText.split("E11-LARGE-OUTPUT-MARKER").length - 1,
			outputArtifactFileCount: outputFiles.length,
			matchingDigestFileCount: outputFiles.filter((path) => path.endsWith(`-${largeSha}.txt`)).length,
			nativeResultPresent: nativeAttempt !== undefined,
			nativeArtifactDigests: nativeAttempt?.artifacts.map((artifact) => artifact.digest),
			nativeArtifactSizes: nativeAttempt?.artifacts.map((artifact) => artifact.sizeBytes),
			nativeEvidenceCount: nativeAttempt?.evidence.length,
			projectedUri: latestStatus?.outputArtifactUri,
		};
		expect(
			e11Chain,
			"the large output is persisted, captured to disk, carried by the native attempt, and projected by status",
		).toEqual({
			persistedAssistantTextBytes: Buffer.byteLength(E11_LARGE),
			persistedMarkerCount: 1,
			outputArtifactFileCount: 2,
			matchingDigestFileCount: 1,
			nativeResultPresent: true,
			nativeArtifactDigests: [largeSha],
			nativeArtifactSizes: [Buffer.byteLength(E11_LARGE)],
			nativeEvidenceCount: expect.any(Number),
			projectedUri: nativeUri,
		});
		const artifactUri = latestStatus?.outputArtifactUri;
		if (typeof artifactUri !== "string") throw new Error("the latest status carries no artifact pointer");
		expect(artifactUri.startsWith("file:"), "the pointer is a file URI").toBe(true);
		const artifactPath = fileURLToPath(artifactUri);
		expect(String(world.io.readFileSync(artifactPath, "utf8")), "the artifact holds the exact raw output").toBe(
			E11_LARGE,
		);
		expect(
			artifactPath.endsWith(`-${createHash("sha256").update(E11_LARGE).digest("hex")}.txt`),
			"the file name carries the content digest",
		).toBe(true);
		expect(latestStatus?.outputArtifactSizeBytes, "the pointer size matches the bytes").toBe(
			Buffer.byteLength(E11_LARGE),
		);
		expect(followedStatus?.outputArtifactUri, "a small follow-up report borrows no older pointer").toBeUndefined();
		expect(historicalStatus?.outputArtifactUri, "the historical lane keeps its own pointer").toBe(artifactUri);
		// Two distinct large generations, then a small current report: each status names its own generation, and the
		// chunked root read of the first generation reconstructs the exact bytes that the host verifies by digest.
		const secondStatus = e11Status("e11-status-4");
		const secondUri = secondStatus?.outputArtifactUri;
		if (typeof secondUri !== "string") throw new Error("the second large status carries no artifact pointer");
		const secondPath = fileURLToPath(secondUri);
		// Exact generation pins: the second status names the attempt captured while it ran, its pointer and size are that attempt's
		// own result, and its persisted assistant text is the second report's exact bytes in the admitted conversation.
		const admittedConversation =
			session.backgroundLanes.getTaskRuntimeSnapshot()?.agents[admitted.agentId]?.resumeContext.sessionFile;
		expect(admittedConversation, "the admitted resume context names its conversation file").toBeDefined();
		expect(secondStatus?.laneId, "the second status names the captured second attempt's task").toBe(
			e11Running.taskId,
		);
		const secondAttemptArtifact = session.backgroundLanes.getWorkerAttemptResult(e11Running.attemptId)?.artifacts[0];
		expect(
			{ uri: secondUri, sizeBytes: secondStatus?.outputArtifactSizeBytes },
			"the second pointer and size are the captured attempt's own artifact",
		).toEqual({ uri: secondAttemptArtifact?.uri, sizeBytes: secondAttemptArtifact?.sizeBytes });
		expect(
			createHash("sha256")
				.update(String(world.io.readFileSync(secondPath, "utf8")))
				.digest("hex"),
			"the file hashes to the attempt's own content digest",
		).toBe(secondAttemptArtifact?.digest);
		expect(
			secondAttemptArtifact?.metadata,
			"the attempt's artifact metadata names sha256 and completeness",
		).toMatchObject({
			digestAlgorithm: "sha256",
			complete: true,
		});
		expect(
			persistedGenerationText(world, "e11-report-2", admittedConversation),
			"the second report's persisted text is its exact bytes",
		).toBe(E11_LARGE_SECOND);
		expect(
			{
				agentId: secondStatus?.agentId,
				claimSummary: secondStatus?.claimSummary,
				sizeBytes: secondStatus?.outputArtifactSizeBytes,
			},
			"the second large status names the admitted agent, its own summary and its size",
		).toEqual({
			agentId: admitted.agentId,
			claimSummary: E11_REPORT_SECOND,
			sizeBytes: Buffer.byteLength(E11_LARGE_SECOND),
		});
		expect(secondPath, "the second generation has its own artifact file").not.toBe(artifactPath);
		expect(
			secondPath.endsWith(`-${createHash("sha256").update(E11_LARGE_SECOND).digest("hex")}.txt`),
			"the second artifact is named by its own digest",
		).toBe(true);
		expect(String(world.io.readFileSync(secondPath, "utf8")), "the second artifact holds the exact output").toBe(
			E11_LARGE_SECOND,
		);
		// Durable canonical read results by call id, without the provider envelope or the continuation notice.
		const readText = (toolCallId: string): string => {
			const entry = e11Branch.find(
				(candidate) =>
					candidate.type === "message" &&
					candidate.message.role === "toolResult" &&
					candidate.message.toolCallId === toolCallId,
			);
			if (entry?.type !== "message" || entry.message.role !== "toolResult") {
				throw new Error(`no durable read result for ${toolCallId}`);
			}
			// The tool's own output only: a harness note appended to the stored result (the batching note) is not part of it.
			return entry.message.content
				.map((block) =>
					block.type === "text" && !block.text.startsWith(SERIAL_CALL_HINT_PREFIX) ? block.text : "",
				)
				.join("");
		};
		const withoutReadEnvelope = (text: string): string =>
			text
				.replace(/^<untrusted_content[^>]*>\n?/, "")
				.replace(/\n?<\/untrusted_content>$/, "")
				.replace(/\n*\[Showing lines [^\n]*\]$/, "");
		expect(readText("e11-read-2"), "the final chunk announces no further continuation").not.toContain("Use offset=");
		const reconstructed = [readText("e11-read-1"), readText("e11-read-2")].map(withoutReadEnvelope).join("\n");
		expect(reconstructed, "the chunked root read reconstructs the exact first output").toBe(E11_LARGE);
		expect(
			createHash("sha256").update(reconstructed).digest("hex"),
			"the chunked bytes match the content digest the attempt carries",
		).toBe(largeSha);
		expect(
			createHash("sha256")
				.update(String(world.io.readFileSync(artifactPath, "utf8")))
				.digest("hex"),
			"the host reads the same bytes from the artifact file",
		).toBe(largeSha);
	}
	// Still in the "e11" phase: the prompts and steer use its owner-policy keys.
	await steeredDelegateWait(world, eSession);
	await heldOrchestrationStoreLock(world, eSession, eAux.sessionManager.getSessionId());
	const r30AgentId = await retainedRetryReadFault(world, eSession, eAux.sessionManager.getSessionId());
	const r32Agents = await failedQueuedCancel(world, eSession);
	// Every provider admission wait of the auxiliary root from here: R31's worker request passes with none, R25's waits once.
	const eAdmissionWaits = recordAdmissionWaits(eSession);
	const r31AgentId = await refusedWorkerHandoff(world, eSession, eDeliveries);
	const r25AgentId = await quotaResetAdmissionWait(world, eSession, eAdmissionWaits);
	eAdmissionWaits.stop();
	await retireWitnessSpecialists(world, eSession, [
		r30AgentId,
		r32Agents.held,
		r32Agents.queued,
		r31AgentId,
		r25AgentId,
	]);
	expect(await world.disposeSessionInBody(eSession), "the auxiliary stale-pass root disposes cleanly").toBeUndefined();
	trace.mark("root", "e-stale-pass");
}

/**
 * R46 (a steer during a delegate wait, the background-lane worker wait): a worker is held in its provider turn, and the
 * root's delegate wait on it is armed with the longest bound. The owner's steer, queued once that bound is armed, ends the
 * wait early as `wait_steered` while the worker keeps running; the steer is read at the next provider boundary. Control:
 * the same wait with no steer ends on its own bound, advanced on the `worker-wait` owner, as `bounded_wait_elapsed`.
 */
async function steeredDelegateWait(world: HarnessWorld, session: AgentSession): Promise<void> {
	const trace = world.trace;
	const R46_STEER_WORDS = "Mention the held worker's model in your reply.";
	const R46_REPORT = "The held worker report is ready.";
	const R46_WAIT_MS = 300_000;
	const workerHeld = createBarrier();
	const workerRelease = createBarrier();
	const wake = createBarrier();
	const seen: {
		steeredText?: string;
		steeredDetails?: unknown;
		steerRead?: boolean;
		timedOutText?: string;
		timedOutDetails?: unknown;
	} = {};
	expect(world.provider.getPendingStepNames("worker-c"), "no earlier worker-c step is left pending").toEqual([]);
	world.provider.enqueue("worker-c", {
		name: "r46-held-report",
		check: () => {
			workerHeld.release();
		},
		gate: workerRelease.promise,
		reply: {
			content: [
				{
					type: "toolCall",
					id: "r46-report-1",
					name: "submit_report",
					arguments: { status: "completed", summary: R46_REPORT },
				},
			],
			stopReason: "toolUse",
		},
	});
	const waitCall = (id: string) => (request: ScriptedRequest) => [
		{
			id,
			name: "delegate",
			arguments: { action: "wait", agentId: latestAgentIdForTrack(request, "worker-c"), timeoutMs: R46_WAIT_MS },
		},
	];
	const delegateWaitText = (request: ScriptedRequest): string | undefined =>
		latestBatchResults(request).find((result) => result.toolName === "delegate")?.text;
	let armedBeforeAdvance: number[] = [];
	let boundFired: number | undefined;
	world.provider.enqueue(
		"root",
		calls("r46-start", [
			{
				id: "r46-start-1",
				name: "delegate",
				arguments: {
					action: "start",
					model: { provider: "harness-script", modelId: "worker-c" },
					instructions: "Report once you are released.",
				},
			},
		]),
		dynamicCalls("r46-wait", waitCall("r46-wait-1"), (request) => assertBatchOk(request, "the held worker start")),
		dynamicCalls("r46-steer-read", waitCall("r46-timeout-wait-1"), (request) => {
			seen.steeredText = delegateWaitText(request);
			seen.steeredDetails = lastToolResultDetails(session, "delegate");
			seen.steerRead = requestTexts(request).some((value) => value.includes(R46_STEER_WORDS));
			// The control wait arms its bound after this request: advancing the owner by that bound fires it.
			void world.timers.nextArmed("worker-wait").then(() => {
				armedBeforeAdvance = world.timers.armedDelays("worker-wait");
				boundFired = world.timers.advance("worker-wait", R46_WAIT_MS);
			});
		}),
		{
			name: "r46-timeout-read",
			check: (request) => {
				seen.timedOutText = delegateWaitText(request);
				seen.timedOutDetails = lastToolResultDetails(session, "delegate");
			},
			reply: { content: [{ type: "text", text: "The held worker keeps running." }] },
		},
		{
			name: "r46-wake",
			check: (request) => {
				if (!JSON.stringify(request.context.messages).includes(R46_REPORT)) {
					throw new Error("the held worker's report did not reach the idle root");
				}
				wake.release();
			},
			reply: { content: [{ type: "text", text: "The held worker reported." }] },
		},
	);
	// Nothing else holds a worker-wait alarm here, so the next arm is the steered wait's own bound.
	expect(world.timers.armedDelays("worker-wait"), "no worker wait is armed before the steered wait").toEqual([]);
	let steerAdmitted: Promise<unknown> | undefined;
	const steeredBoundArmed = world.timers.nextArmed("worker-wait").then((delayMs) => {
		steerAdmitted = trace.track(session.steer(R46_STEER_WORDS));
		return delayMs;
	});
	await withDeadline(
		trace,
		"R46 steered delegate wait turn",
		session.prompt("Start the held worker and wait for it."),
		90_000,
	);
	await withDeadline(trace, "R46 worker held", workerHeld.promise);
	expect(await steeredBoundArmed, "the steered wait armed its own bound").toBe(R46_WAIT_MS);
	expect(steerAdmitted, "the armed bound queued the steer").toBeDefined();
	await withDeadline(trace, "R46 steer admitted", steerAdmitted ?? Promise.resolve());
	const detail = (details: unknown, key: "action" | "timedOut" | "steered"): unknown =>
		isRecordObject(details) ? details[key] : undefined;
	expect(seen.steeredText, "the steered wait says it was steered").toContain("Wait steered:");
	expect(seen.steeredText, "the steered wait carries its typed reason").toContain("wait_steered");
	expect(seen.steeredText, "a steered wait never reads as an elapsed bound").not.toContain("bounded_wait_elapsed");
	expect(
		{
			action: detail(seen.steeredDetails, "action"),
			timedOut: detail(seen.steeredDetails, "timedOut"),
			steered: detail(seen.steeredDetails, "steered"),
		},
		"the steered wait's details: not timed out, steered",
	).toEqual({ action: "wait", timedOut: false, steered: true });
	expect(seen.steerRead, "the steer is read at the next provider boundary").toBe(true);
	world.faultMatrix.witness("R46", { control: false });
	expect(armedBeforeAdvance, "the control wait's bound is the only worker-wait alarm").toEqual([R46_WAIT_MS]);
	expect(boundFired, "advancing the bound fires exactly that bound").toBe(1);
	expect(seen.timedOutText, "the unsteered wait reports its elapsed bound").toContain("bounded_wait_elapsed");
	expect(seen.timedOutText, "an elapsed bound never reads as a steer").not.toContain("Wait steered");
	expect(
		{
			action: detail(seen.timedOutDetails, "action"),
			timedOut: detail(seen.timedOutDetails, "timedOut"),
			steered: detail(seen.timedOutDetails, "steered"),
		},
		"the unsteered wait's details: timed out, not steered",
	).toEqual({ action: "wait", timedOut: true, steered: undefined });
	world.faultMatrix.witness("R46", { control: true });
	workerRelease.release();
	await withDeadline(trace, "R46 report reached the idle root", wake.promise, 90_000);
	await withDeadline(trace, "R46 settled", session.waitForForegroundIdle(), 90_000);
}

/**
 * R47 (a sync file lock held elsewhere backs off on the session's sleep port): the orchestration event store takes its
 * sync lock with the session timer source's `sleepSync`. A fresh lock directory seeded on the store's cursor holds the
 * lock; the recording sleep releases it inside the third gap, so the next attempt wins and the retire it guards
 * commits. The gaps are the lock's default schedule, min(25 * 2^(n-1), 500) ms for attempt n: 25, 50, 100. Control:
 * every store lock this journey took before was free, so no gap was asked for.
 */
async function heldOrchestrationStoreLock(
	world: HarnessWorld,
	session: AgentSession,
	sessionId: string,
): Promise<void> {
	const trace = world.trace;
	const HELD_GAPS = 3;
	const cursorPath = join(
		orchestrationEventStoreDir(ownerOrchestrationHome(world.agentDir), sessionId),
		"cursor.json",
	);
	const lockDir = `${cursorPath}.lock`;
	expect(world.io.existsSync(cursorPath), "the auxiliary root's orchestration store has committed events").toBe(true);
	expect(world.timers.sleptGaps(), "every earlier store lock was free: no gap was asked for").toEqual([]);
	world.faultMatrix.witness("R47", { control: true });
	expect(world.io.existsSync(lockDir), "no lock is held on the store before the seed").toBe(false);
	let retiredAgentId: string | undefined;
	let seeded = false;
	world.provider.enqueue(
		"root",
		dynamicCalls(
			"r47-retire",
			(request) => {
				retiredAgentId = latestAgentIdForTrack(request, "worker-c");
				return [{ id: "r47-retire-1", name: "delegate", arguments: { action: "retire", agentId: retiredAgentId } }];
			},
			() => {
				// A fresh lock directory is a lock another process holds: its mtime is inside the lock's staleness window
				// (2 s at least), seeded at the request that asks for the retire, so the retire's own commit meets it.
				world.io.mkdirSync(lockDir);
				seeded = true;
			},
		),
		{
			name: "r47-retired",
			check: (request) => assertBatchOk(request, "the retire behind the held store lock"),
			reply: { content: [{ type: "text", text: "The held worker is retired." }] },
		},
	);
	world.timers.onSleepSync(() => {
		if (world.timers.sleptGaps().length === HELD_GAPS) world.io.rmSync(lockDir, { recursive: true });
	});
	try {
		await withDeadline(
			trace,
			"R47 retire behind the held store lock",
			session.prompt("Retire the held worker."),
			90_000,
		);
	} finally {
		world.timers.onSleepSync(undefined);
	}
	expect(seeded, "the held lock was seeded at the retire's request").toBe(true);
	expect(world.timers.sleptGaps(), "the held lock backed off by its default schedule on the session's sleep").toEqual([
		25, 50, 100,
	]);
	expect(world.io.existsSync(lockDir), "the winning attempt released the store lock").toBe(false);
	expect(retiredAgentId, "the retire named the held worker").toBeDefined();
	expect(
		session.backgroundLanes.getTaskRuntimeSnapshot()?.agents[retiredAgentId ?? ""]?.status,
		"the retire behind the held lock committed",
	).toBe("retired");
	world.faultMatrix.witness("R47", { control: false });
}

/**
 * R30 (a durable read fault when a retained retry comes due): a worker fails three transient provider requests, so its attempt
 * is suspended on the retry ladder and the ladder's alarm is armed on the `orchestration` owner. The alarm fires with the
 * store's cursor refusing its stat, so the due retry cannot read its attempt: the retry is kept and a backoff alarm of
 * RETRY_ENQUEUE_FAILURE_BASE_MS * 2^0 = 1 000 ms is armed in its place. Control: that backoff fires with the read clear, the
 * retry is enqueued, and the ladder attempt reports.
 */
async function retainedRetryReadFault(world: HarnessWorld, session: AgentSession, sessionId: string): Promise<string> {
	const trace = world.trace;
	const R30_REPORT = "The flaky worker report is ready.";
	const R30_TRANSIENT = "503 service unavailable (scripted transient)";
	const R30_BACKOFF_MS = 1_000;
	const cursorPath = join(
		orchestrationEventStoreDir(ownerOrchestrationHome(world.agentDir), sessionId),
		"cursor.json",
	);
	const wake = createBarrier();
	const retryFailures = (): string[] =>
		world.warnings.filter((message) => message.includes("retry durable read failed"));
	let flakyAgentId: string | undefined;
	expect(world.provider.getPendingStepNames("worker-c"), "no earlier worker-c step is left pending").toEqual([]);
	world.provider.enqueue(
		"worker-c",
		fail("r30-fail-1", R30_TRANSIENT),
		fail("r30-fail-2", R30_TRANSIENT),
		fail("r30-fail-3", R30_TRANSIENT),
		{
			name: "r30-report",
			reply: {
				content: [
					{
						type: "toolCall",
						id: "r30-report-1",
						name: "submit_report",
						arguments: { status: "completed", summary: R30_REPORT },
					},
				],
				stopReason: "toolUse",
			},
		},
	);
	world.provider.enqueue(
		"root",
		calls("r30-start", [
			{
				id: "r30-start-1",
				name: "delegate",
				arguments: {
					action: "start",
					model: { provider: "harness-script", modelId: "worker-c" },
					instructions: "Report once your provider answers.",
				},
			},
		]),
		{
			name: "r30-started",
			check: (request) => {
				assertBatchOk(request, "the flaky worker start");
				const details = lastToolResultDetails(session, "delegate");
				const agentId = isRecordObject(details) ? details.agentId : undefined;
				if (typeof agentId !== "string") throw new Error("the flaky worker start carries no agent id");
				flakyAgentId = agentId;
			},
			reply: { content: [{ type: "text", text: "The flaky worker is started." }] },
		},
		{
			name: "r30-wake",
			maxRequests: 8,
			until: (request) => {
				const done = JSON.stringify(request.context.messages).includes(R30_REPORT);
				if (done) wake.release();
				return done;
			},
			reply: { content: [{ type: "text", text: "The flaky worker is still settling." }] },
		},
	);
	await withDeadline(trace, "R30 flaky worker start turn", session.prompt("Start the flaky worker."), 90_000);
	// Two inner provider retries run on the wall-clock `worker-provider-retry` owner; the third failure ends the attempt, and
	// the ladder suspends it and arms one alarm, its first delay round(5 000 + 0.2 * 5 000 * random) ms at most.
	const ladderMs = await withDeadline(
		trace,
		"R30 ladder alarm armed",
		world.timers.whenArmed("orchestration"),
		120_000,
	);
	expect(world.timers.armedDelays("orchestration"), "the ladder arms exactly one alarm").toEqual([ladderMs]);
	expect(ladderMs, "the ladder alarm is due within the policy's first-retry ceiling").toBeLessThanOrEqual(6_000);
	expect(retryFailures(), "no retained retry has failed before the fault").toEqual([]);
	world.io.failNext({ name: "r30-durable-read", kind: "stat", matches: (operation) => operation.path === cursorPath });
	expect(world.timers.advance("orchestration", ladderMs), "the ladder alarm fires once its delay has elapsed").toBe(1);
	expect(world.io.consumedFaults, "the due retry's durable read met the refused cursor stat").toContain(
		"r30-durable-read",
	);
	// The lane id is the only part not fixed here; the backoff is announced in whole seconds and the cause is the refused stat.
	expect(
		retryFailures().map((message) => message.replace(/^Worker worker-\d+ /, "Worker <lane> ")),
		"the failed read is announced once, with its backoff and its cause",
	).toEqual([
		`Worker <lane> retry durable read failed; retaining the durable retry with 1s backoff: Scripted IO fault r30-durable-read: stat '${cursorPath}'`,
	]);
	expect(world.timers.armedDelays("orchestration"), "the failed read re-arms the retry on its first backoff").toEqual([
		R30_BACKOFF_MS,
	]);
	expect(
		Object.values(session.backgroundLanes.getTaskRuntimeSnapshot()?.attempts ?? {})
			.filter((attempt) => attempt.status === "suspended")
			.map((attempt) => attempt.retry?.retriesUsed),
		"the retained retry is still the one durably suspended attempt, on its first ladder retry",
	).toEqual([1]);
	world.faultMatrix.witness("R30", { control: false });
	expect(world.timers.advance("orchestration", R30_BACKOFF_MS - 1), "the backoff does not fire before its delay").toBe(
		0,
	);
	expect(world.timers.advance("orchestration", 1), "the backoff fires once its delay has elapsed").toBe(1);
	expect(world.timers.armedDelays("orchestration"), "the clear read enqueues the retry and arms nothing").toEqual([]);
	await withDeadline(trace, "R30 ladder report reached the idle root", wake.promise, 90_000);
	await withDeadline(trace, "R30 settled", session.waitForForegroundIdle(), 90_000);
	expect(
		world.provider.reached.filter((name) => name.startsWith("worker-c:r30-")),
		"the retained retry runs the ladder attempt once, after the three transient failures",
	).toEqual(["worker-c:r30-fail-1", "worker-c:r30-fail-2", "worker-c:r30-fail-3", "worker-c:r30-report"]);
	expect(retryFailures(), "the clear backoff read adds no failure").toHaveLength(1);
	world.faultMatrix.witness("R30", { control: true });
	// The report reaching the idle root precedes the worker's physical teardown (tool surface, reservation, project context);
	// its specialist stays busy for a later worker-c start until that release. The public wait is the readiness gate: idle
	// only once the specialist is settled.
	const flakyReady = await withDeadline(
		trace,
		"R30 flaky worker idle after its report",
		session.backgroundLanes.waitForWorkerAgent(flakyAgentId ?? "", 60_000),
		70_000,
	);
	expect(flakyReady.timedOut, "the flaky worker settles inside its wait").toBe(false);
	expect(flakyReady.status, "the flaky worker is idle once its resources are released").toBe("idle");
	if (flakyAgentId === undefined) throw new Error("the flaky worker start carried no agent id");
	return flakyAgentId;
}

/**
 * R32 (a durable cancel of a queued lane fails): with workers capped at one, a held worker runs and a second one queues behind
 * it. The root cancels the queued one while the store refuses that cancellation's event write: the cancel reports the
 * failure, and the lane stays durably queued with its cancellation retained by the scheduler, as read at the root's next
 * provider request, before any scheduler signal. Control: the next scheduler drain (the end of that same turn, at the
 * latest the one the held worker's end runs) retries the retained cancellation before any queued dispatch; it commits
 * with the owner's reason and the queued worker never runs. Both terminals then reach the idle root.
 */
async function failedQueuedCancel(
	world: HarnessWorld,
	session: AgentSession,
): Promise<{ held: string; queued: string }> {
	const trace = world.trace;
	const R32_REPORT = "The capped reader report is ready.";
	const previousFleet = world.settingsManager.getGlobalSettings().fleet ?? {};
	world.settingsManager.setFleetSettings({ ...previousFleet, ceiling: { ...previousFleet.ceiling, running: 1 } });
	expect(world.settingsManager.getFleetSettings().ceiling.running, "the scenario caps workers at one").toBe(1);
	const heldReached = createBarrier();
	const heldRelease = createBarrier();
	const wake = createBarrier();
	const started: { held?: { agentId: string; laneId: string }; queued?: { agentId: string; laneId: string } } = {};
	const startedFrom = (label: string): { agentId: string; laneId: string } => {
		const details = lastToolResultDetails(session, "delegate");
		const agentId = isRecordObject(details) ? details.agentId : undefined;
		const laneId = isRecordObject(details) ? details.laneId : undefined;
		if (typeof agentId !== "string" || typeof laneId !== "string") {
			throw new Error(`the ${label} start carries no agent or lane id`);
		}
		return { agentId, laneId };
	};
	const attemptOf = (laneId: string | undefined) =>
		Object.values(session.backgroundLanes.getTaskRuntimeSnapshot()?.attempts ?? {})
			.filter((attempt) => attempt.taskId === laneId)
			.at(-1);
	const handedOff = (request: ScriptedRequest, laneId: string | undefined): boolean =>
		laneId !== undefined &&
		request.context.messages.some((message) => {
			const text = JSON.stringify(message);
			return text.includes("Background worker terminal handoff") && text.includes(`- ${laneId}:`);
		});
	const cancelFailures = (): string[] => world.warnings.filter((message) => message.includes("cancellation failed"));
	const queuedReachedBefore = world.provider.reached.filter((name) => name.startsWith("worker-b:")).length;
	let faultPath: string | undefined;
	let cancelResult: { isError: boolean; text: string } | undefined;
	let queuedStatusAfterCancel: string | undefined;
	expect(world.provider.getPendingStepNames("worker-c"), "no earlier worker-c step is left pending").toEqual([]);
	world.provider.enqueue("worker-c", {
		name: "r32-held-report",
		check: () => {
			heldReached.release();
		},
		gate: heldRelease.promise,
		reply: {
			content: [
				{
					type: "toolCall",
					id: "r32-report-1",
					name: "submit_report",
					arguments: { status: "completed", summary: R32_REPORT },
				},
			],
			stopReason: "toolUse",
		},
	});
	world.provider.enqueue(
		"root",
		calls("r32-start-held", [
			{
				id: "r32-start-held-1",
				name: "delegate",
				arguments: {
					action: "start",
					model: { provider: "harness-script", modelId: "worker-c" },
					instructions: "Report once you are released.",
				},
			},
		]),
		{
			name: "r32-held-started",
			check: (request) => {
				assertBatchOk(request, "the capped held worker start");
				started.held = startedFrom("held");
			},
			reply: { content: [{ type: "text", text: "The capped reader is started." }] },
		},
	);
	await withDeadline(trace, "R32 held worker start turn", session.prompt("Start the capped reader."), 90_000);
	// The queued start comes only once the held worker is physically in its provider turn, so its running lease is counted.
	await withDeadline(trace, "R32 worker held", heldReached.promise, 90_000);
	world.provider.enqueue(
		"root",
		calls("r32-start-queued", [
			{
				id: "r32-start-queued-1",
				name: "delegate",
				arguments: {
					action: "start",
					model: { provider: "harness-script", modelId: "worker-b" },
					instructions: "Report the current limits value.",
				},
			},
		]),
		dynamicCalls(
			"r32-cancel",
			() => [
				{ id: "r32-cancel-1", name: "delegate", arguments: { action: "cancel", agentId: started.queued?.agentId } },
			],
			(request) => {
				assertBatchOk(request, "the queued worker start");
				const queued = startedFrom("queued");
				started.queued = queued;
				const attemptId = attemptOf(queued.laneId)?.attemptId;
				if (attemptId === undefined) throw new Error("the queued worker has no attempt to cancel");
				// Only this attempt's cancellation event is refused: its idempotency key names the attempt.
				world.io.failNext({
					name: "r32-cancel-write",
					kind: "write",
					matches: (operation, data) => {
						const refused = data?.toString("utf8").includes(`"attempt-cancelled:${attemptId}"`) === true;
						if (refused) faultPath = operation.path;
						return refused;
					},
				});
			},
		),
		{
			name: "r32-cancel-read",
			check: (request) => {
				const result = latestBatchResults(request).find((candidate) => candidate.toolName === "delegate");
				cancelResult = result ? { isError: result.isError, text: result.text } : undefined;
				// Read before any scheduler signal: the run is still streaming, so no idle drain has retried the
				// retained cancellation yet (the turn's own end is the first one, and the one-shot fault is spent).
				queuedStatusAfterCancel = attemptOf(started.queued?.laneId)?.status;
			},
			reply: { content: [{ type: "text", text: "The queued reader's cancellation is retried." }] },
		},
		{
			name: "r32-wake",
			maxRequests: 8,
			until: (request) => {
				const done = handedOff(request, started.held?.laneId) && handedOff(request, started.queued?.laneId);
				if (done) wake.release();
				return done;
			},
			reply: { content: [{ type: "text", text: "The capped workers are still settling." }] },
		},
	);
	await withDeadline(
		trace,
		"R32 queued cancel turn",
		session.prompt("Queue a second reader behind it, then cancel the queued one."),
		90_000,
	);
	expect(faultPath, "the cancellation's event write was refused").toBeDefined();
	expect(cancelResult?.isError, "the failed durable cancel is reported to the root as an error").toBe(true);
	expect(cancelResult?.text, "the cancel's error names the refused write").toContain(
		"Scripted IO fault r32-cancel-write",
	);
	expect(cancelFailures(), "the failed cancel is announced once, as retained").toEqual([
		`Worker ${started.queued?.laneId} cancellation failed; it stays queued and the cancellation is retried: Scripted IO fault r32-cancel-write: write '${faultPath}'`,
	]);
	expect(queuedStatusAfterCancel, "the failed cancel leaves the queued lane durably queued").toBe("queued");
	world.faultMatrix.witness("R32", { control: false });
	heldRelease.release();
	await withDeadline(trace, "R32 both terminals reached the idle root", wake.promise, 90_000);
	await withDeadline(trace, "R32 settled", session.waitForForegroundIdle(), 90_000);
	const cancelled = attemptOf(started.queued?.laneId);
	expect(
		{ status: cancelled?.status, reasonCode: cancelled?.reasonCode },
		"the retained cancellation commits with the owner's reason on the next scheduler signal",
	).toEqual({ status: "cancelled", reasonCode: "agent_cancelled" });
	expect(
		world.provider.reached.filter((name) => name.startsWith("worker-b:")).length,
		"the cancelled queued worker never ran",
	).toBe(queuedReachedBefore);
	expect(cancelFailures(), "the retried cancellation adds no failure").toHaveLength(1);
	world.faultMatrix.witness("R32", { control: true });
	world.settingsManager.setFleetSettings(previousFleet);
	if (started.held === undefined || started.queued === undefined)
		throw new Error("the R32 starts carried no agent ids");
	// The readiness gate of the next worker-c start, R31's (see R30): both terminals reaching the idle root precede the
	// held worker's physical teardown, and until that release its specialist counts as busy for the same specialization.
	const heldReady = await withDeadline(
		trace,
		"R32 held reader idle after its report",
		session.backgroundLanes.waitForWorkerAgent(started.held.agentId, 60_000),
		70_000,
	);
	expect(
		{ timedOut: heldReady.timedOut, status: heldReady.status },
		"the capped held reader is idle once its resources are released",
	).toEqual({ timedOut: false, status: "idle" });
	return { held: started.held.agentId, queued: started.queued.agentId };
}

/** The auxiliary root's interposition on its worker terminal deliveries, and what it refused and delivered per lane. */
interface WorkerDeliveryRefusals {
	readonly interpose: WorkerTerminalDeliveryInterposer;
	/** The first delivery that carries `laneId` from now is held until `refuse`, then rejected with `message` undelivered. */
	arm(laneId: string, message: string): { readonly held: Promise<void>; refuse(): void };
	deliveredFor(laneId: string): number;
	refusedFor(laneId: string): number;
}

/** Every delivery goes through unchanged unless a witness armed a refusal for one of its lanes. */
function createWorkerDeliveryRefusals(): WorkerDeliveryRefusals {
	let armed:
		| {
				readonly laneId: string;
				readonly message: string;
				readonly held: () => void;
				readonly refused: Promise<void>;
		  }
		| undefined;
	const delivered: string[] = [];
	const refused: string[] = [];
	return {
		interpose: async (records, deliver) => {
			const refusal = armed;
			if (refusal !== undefined && records.some((record) => record.laneId === refusal.laneId)) {
				armed = undefined;
				refusal.held();
				await refusal.refused;
				refused.push(...records.map((record) => record.laneId));
				throw new Error(refusal.message);
			}
			await deliver();
			delivered.push(...records.map((record) => record.laneId));
		},
		arm: (laneId, message) => {
			const held = createBarrier();
			const refuse = createBarrier();
			armed = { laneId, message, held: held.release, refused: refuse.promise };
			return { held: held.promise, refuse: refuse.release };
		},
		deliveredFor: (laneId) => delivered.filter((candidate) => candidate === laneId).length,
		refusedFor: (laneId) => refused.filter((candidate) => candidate === laneId).length,
	};
}

/** The provider admission waits a session announces, in order, and the next one to arrive. */
function recordAdmissionWaits(session: AgentSession): {
	readonly waits: readonly ProviderAdmissionWaitEvent[];
	next(): Promise<ProviderAdmissionWaitEvent>;
	stop(): void;
} {
	const waits: ProviderAdmissionWaitEvent[] = [];
	const waiters: Array<(wait: ProviderAdmissionWaitEvent) => void> = [];
	const stop = session.subscribe((event) => {
		if (event.type !== "provider_admission_wait") return;
		waits.push(event);
		for (const resolve of waiters.splice(0)) resolve(event);
	});
	return {
		waits,
		next: () =>
			new Promise((resolve) => {
				waiters.push(resolve);
			}),
		stop,
	};
}

/**
 * R31 (a worker terminal handoff is refused once, without fencing the session): the auxiliary root interposes on its
 * worker terminal deliveries (the SDK's `workerTerminalDelivery`). A held worker is started and its lane's first delivery
 * is armed to be refused. Once that delivery is in flight it is rejected undelivered: the outbox keeps the terminal,
 * announces the failure once and arms its first retry backoff on the `worker-notification` port,
 * min(100 * 2^0, 5 000) = 100 ms (the count resets on every delivery, and every earlier delivery of this root went
 * through). No harness worker wait runs before the retry: a wait result observes the terminal it captures, and an
 * observed terminal is never delivered. Control: the backoff does not fire before its delay; when it fires the retried
 * delivery goes through, the terminal reaches the idle root exactly once, and nothing is armed again.
 */
async function refusedWorkerHandoff(
	world: HarnessWorld,
	session: AgentSession,
	deliveries: WorkerDeliveryRefusals,
): Promise<string> {
	const trace = world.trace;
	const R31_REPORT = "The handoff reader report is ready.";
	const R31_REFUSAL = "r31 scripted handoff refusal";
	const R31_BACKOFF_MS = 100;
	const workerRelease = createBarrier();
	const wake = createBarrier();
	const handoffFailures = (): string[] =>
		world.warnings.filter((message) => message.startsWith("Background worker handoff failed:"));
	const handoffsOf = (request: ScriptedRequest, laneId: string): number =>
		request.context.messages.filter((message) => {
			const text = JSON.stringify(message);
			return text.includes("Background worker terminal handoff") && text.includes(`- ${laneId}:`);
		}).length;
	const started: { agentId?: string; laneId?: string; refusal?: { readonly held: Promise<void>; refuse(): void } } =
		{};
	let wakeHandoffs: number | undefined;
	expect(world.provider.getPendingStepNames("worker-c"), "no earlier worker-c step is left pending").toEqual([]);
	expect(handoffFailures(), "no worker handoff has failed before the refusal").toEqual([]);
	const armedBefore = world.timers.armedDelays("worker-notification");
	world.provider.enqueue("worker-c", {
		name: "r31-report",
		gate: workerRelease.promise,
		reply: {
			content: [
				{
					type: "toolCall",
					id: "r31-report-1",
					name: "submit_report",
					arguments: { status: "completed", summary: R31_REPORT },
				},
			],
			stopReason: "toolUse",
		},
	});
	world.provider.enqueue(
		"root",
		calls("r31-start", [
			{
				id: "r31-start-1",
				name: "delegate",
				arguments: {
					action: "start",
					model: { provider: "harness-script", modelId: "worker-c" },
					instructions: "Report once you are released.",
				},
			},
		]),
		{
			name: "r31-started",
			check: (request) => {
				assertBatchOk(request, "the handoff reader start");
				const details = lastToolResultDetails(session, "delegate");
				const agentId = isRecordObject(details) ? details.agentId : undefined;
				const laneId = isRecordObject(details) ? details.laneId : undefined;
				if (typeof agentId !== "string" || typeof laneId !== "string") {
					throw new Error("the handoff reader start carries no agent or lane id");
				}
				started.agentId = agentId;
				started.laneId = laneId;
				// Armed while the worker is still held at its gate: its terminal does not exist yet.
				started.refusal = deliveries.arm(laneId, R31_REFUSAL);
			},
			reply: { content: [{ type: "text", text: "The handoff reader is started." }] },
		},
	);
	await withDeadline(trace, "R31 handoff reader start turn", session.prompt("Start the handoff reader."), 90_000);
	const { agentId, laneId, refusal } = started;
	if (agentId === undefined || laneId === undefined || refusal === undefined) {
		throw new Error("the R31 start carried no agent or lane id");
	}
	workerRelease.release();
	await withDeadline(trace, "R31 terminal delivery reached the interposition", refusal.held, 90_000);
	// Registered once the delivery is in flight (its observation watchdog is already armed): the retry backoff is the
	// next alarm the port arms.
	const retryArmed = world.timers.nextArmed("worker-notification");
	refusal.refuse();
	const retryMs = await withDeadline(trace, "R31 retry backoff armed", retryArmed, 30_000);
	expect(retryMs, "the refused delivery arms the outbox's first retry backoff").toBe(R31_BACKOFF_MS);
	expect(handoffFailures(), "the refusal is announced once, with its cause").toEqual([
		`Background worker handoff failed: ${R31_REFUSAL}`,
	]);
	expect(world.timers.armedDelays("worker-notification"), "the retry is the one alarm the refusal added").toEqual([
		...armedBefore,
		R31_BACKOFF_MS,
	]);
	expect(
		{ refused: deliveries.refusedFor(laneId), delivered: deliveries.deliveredFor(laneId) },
		"the refused terminal is not delivered",
	).toEqual({ refused: 1, delivered: 0 });
	world.faultMatrix.witness("R31", { control: false });
	world.provider.enqueue("root", {
		name: "r31-wake",
		maxRequests: 8,
		until: (request) => {
			const handoffs = handoffsOf(request, laneId);
			if (handoffs === 0) return false;
			wakeHandoffs = handoffs;
			wake.release();
			return true;
		},
		reply: { content: [{ type: "text", text: "The handoff reader is still settling." }] },
	});
	expect(
		world.timers.advance("worker-notification", R31_BACKOFF_MS - 1),
		"the backoff does not fire before its delay",
	).toBe(0);
	expect(deliveries.deliveredFor(laneId), "nothing is delivered before the backoff fires").toBe(0);
	expect(world.timers.advance("worker-notification", 1), "the backoff fires once its delay has elapsed").toBe(1);
	await withDeadline(trace, "R31 retried terminal reached the idle root", wake.promise, 90_000);
	await withDeadline(trace, "R31 settled", session.waitForForegroundIdle(), 90_000);
	expect(wakeHandoffs, "the idle root reads the retried terminal exactly once").toBe(1);
	expect(
		{ refused: deliveries.refusedFor(laneId), delivered: deliveries.deliveredFor(laneId) },
		"the retry delivers the terminal once",
	).toEqual({ refused: 1, delivered: 1 });
	expect(handoffFailures(), "the retried delivery adds no failure").toHaveLength(1);
	expect(world.timers.armedDelays("worker-notification"), "the delivered retry arms nothing again").toEqual(
		armedBefore,
	);
	world.faultMatrix.witness("R31", { control: true });
	// The readiness gate of a later worker-c start (see R30): idle only once the specialist's resources are released.
	const ready = await withDeadline(
		trace,
		"R31 handoff reader idle after its delivery",
		session.backgroundLanes.waitForWorkerAgent(agentId, 60_000),
		70_000,
	);
	expect(
		{ timedOut: ready.timedOut, status: ready.status },
		"the handoff reader is idle once its resources are released",
	).toEqual({ timedOut: false, status: "idle" });
	return agentId;
}

/**
 * R25 (a worker request on a model out of quota waits out the recorded reset): the shared exhaustion store
 * (`state/provider-admission/exhausted`) records worker-c out of quota until a reset R25_RESET_MS ahead on the
 * provider-admission clock, as another pi process on the account would; the session's registry re-reads that store on
 * every check. A worker started on worker-c is admitted (a fixed binding out of quota is not refused), and its provider
 * request waits at the admission gate: one model_quota start on the worker lane whose limitedUntil is the recorded reset
 * and whose expected wait is the reset alarm's delay. Advanced on the provider-admission owner by that delay, the alarm
 * ends the wait satisfied by `model_quota.reset`, the passed reset removes the shared record, and only then is the
 * request sent. Control: the worker request before the record (R31's handoff reader, on the same model) passed
 * admission with no wait.
 */
async function quotaResetAdmissionWait(
	world: HarnessWorld,
	session: AgentSession,
	admission: ReturnType<typeof recordAdmissionWaits>,
): Promise<string> {
	const trace = world.trace;
	const R25_REPORT = "The quota reader report is ready.";
	const R25_RESET_MS = 30_000;
	const R25_MODEL_REF = "harness-script/worker-c";
	const clock = world.timers.port("provider-admission");
	const storeDir = join(providerAdmissionDir(world.agentDir), "exhausted");
	const recordPath = join(storeDir, "harness-script_worker-c.json");
	const wake = createBarrier();
	let agentId: string | undefined;
	let endedBeforeRequest: boolean | undefined;
	const waitShape = (wait: ProviderAdmissionWaitEvent) => [wait.lane, wait.reason, wait.phase];
	expect(world.provider.getPendingStepNames("worker-c"), "no earlier worker-c step is left pending").toEqual([]);
	expect(
		admission.waits.map(waitShape),
		"the worker request before the record (the handoff reader, on worker-c) passed admission with no wait",
	).toEqual([]);
	world.faultMatrix.witness("R25", { control: true });
	const until = clock.now() + R25_RESET_MS;
	new ExhaustedProviderRegistry(storeDir, () => clock.now()).markExhausted(R25_MODEL_REF, until);
	expect(
		JSON.parse(String(world.io.readFileSync(recordPath, "utf8"))),
		"the shared store holds worker-c's recorded reset",
	).toMatchObject({ ref: R25_MODEL_REF, until });
	const waitStart = admission.next();
	world.provider.enqueue("worker-c", {
		name: "r25-report",
		check: () => {
			endedBeforeRequest = admission.waits.some((wait) => wait.reason === "model_quota" && wait.phase === "end");
		},
		reply: {
			content: [
				{
					type: "toolCall",
					id: "r25-report-1",
					name: "submit_report",
					arguments: { status: "completed", summary: R25_REPORT },
				},
			],
			stopReason: "toolUse",
		},
	});
	world.provider.enqueue(
		"root",
		calls("r25-start", [
			{
				id: "r25-start-1",
				name: "delegate",
				arguments: {
					action: "start",
					model: { provider: "harness-script", modelId: "worker-c" },
					instructions: "Report once your model answers.",
				},
			},
		]),
		{
			name: "r25-started",
			check: (request) => {
				assertBatchOk(request, "the quota reader start");
				const details = lastToolResultDetails(session, "delegate");
				const started = isRecordObject(details) ? details.agentId : undefined;
				if (typeof started !== "string") throw new Error("the quota reader start carries no agent id");
				agentId = started;
			},
			reply: { content: [{ type: "text", text: "The quota reader is started." }] },
		},
		{
			name: "r25-wake",
			maxRequests: 8,
			until: (request) => {
				const done = JSON.stringify(request.context.messages).includes(R25_REPORT);
				if (done) wake.release();
				return done;
			},
			reply: { content: [{ type: "text", text: "The quota reader is still settling." }] },
		},
	);
	await withDeadline(trace, "R25 quota reader start turn", session.prompt("Start the quota reader."), 90_000);
	const start = await withDeadline(trace, "R25 admission wait started", waitStart, 60_000);
	const expectedMs = start.expectedMs ?? 0;
	expect(
		{ shape: waitShape(start), provider: start.provider, limitedUntil: start.limitedUntil },
		"the worker request waits for worker-c's recorded reset",
	).toEqual({ shape: ["worker", "model_quota", "start"], provider: "harness-script", limitedUntil: until });
	expect(expectedMs > 0 && expectedMs <= R25_RESET_MS, "the expected wait is what is left of the recorded reset").toBe(
		true,
	);
	expect(
		world.timers.armedDelays("provider-admission"),
		"the wait's reset alarm is armed at its expected wait",
	).toContain(expectedMs);
	expect(world.provider.reached, "the request is not sent while the wait holds").not.toContain("worker-c:r25-report");
	const waitEnd = admission.next();
	expect(
		world.timers.advance("provider-admission", expectedMs),
		"the reset alarm fires once its delay has elapsed",
	).toBeGreaterThanOrEqual(1);
	const end = await withDeadline(trace, "R25 admission wait ended", waitEnd, 30_000);
	expect(
		{ shape: waitShape(end), end: end.end },
		"the passed reset ends the wait, satisfied by the reset alarm",
	).toEqual({ shape: ["worker", "model_quota", "end"], end: { kind: "satisfied", by: "model_quota.reset" } });
	expect((end.waitedMs ?? 0) >= expectedMs, "the wait lasted at least to the recorded reset").toBe(true);
	await withDeadline(trace, "R25 report reached the idle root", wake.promise, 90_000);
	await withDeadline(trace, "R25 settled", session.waitForForegroundIdle(), 90_000);
	expect(endedBeforeRequest, "the request is sent only after the wait ended").toBe(true);
	expect(world.provider.reached, "the waited request ran once").toContain("worker-c:r25-report");
	expect(admission.waits.map(waitShape), "the request waited once, and only for the quota").toEqual([
		["worker", "model_quota", "start"],
		["worker", "model_quota", "end"],
	]);
	expect(world.io.existsSync(recordPath), "the passed reset removed the shared record").toBe(false);
	world.faultMatrix.witness("R25", { control: false });
	if (agentId === undefined) throw new Error("the R25 start carried no agent id");
	return agentId;
}

/**
 * The witnesses above leave their specialists as they found the world: retired. A persistent specialist outlives its
 * task, and an idle one is claimed through the project directory by any later fresh start of the same specialization
 * in this agent directory, from any root (instructions are not part of it). R32's cancelled queued worker is `worker-b`
 * with the default authority, the specialization of E7's queued B: left idle, B would be born onto its context instead
 * of fresh. Each worker is first waited idle with its resources released (the readiness gate the reuse decision
 * reads), then all are retired in one root batch, and each durable binding reads retired.
 */
async function retireWitnessSpecialists(
	world: HarnessWorld,
	session: AgentSession,
	agentIds: readonly string[],
): Promise<void> {
	const trace = world.trace;
	const specialists = [...new Set(agentIds)];
	for (const agentId of specialists) {
		const ready = await withDeadline(
			trace,
			`witness specialist ${agentId} idle`,
			session.backgroundLanes.waitForWorkerAgent(agentId, 60_000),
			70_000,
		);
		expect(
			{ timedOut: ready.timedOut, status: ready.status },
			`the witness specialist ${agentId} is idle before its retirement`,
		).toEqual({ timedOut: false, status: "idle" });
	}
	world.provider.enqueue(
		"root",
		calls(
			"witness-retire",
			specialists.map((agentId, index) => ({
				id: `witness-retire-${index + 1}`,
				name: "delegate",
				arguments: { action: "retire", agentId },
			})),
		),
		{
			name: "witness-retired",
			check: (request) => {
				const retirements = latestBatchResults(request).filter((result) => result.toolName === "delegate");
				if (
					retirements.length !== specialists.length ||
					retirements.some((result) => result.isError || !result.text.includes("retired"))
				)
					throw new Error(`the witness specialists were not all retired: ${JSON.stringify(retirements)}`);
			},
			reply: { content: [{ type: "text", text: "The witness workers are retired." }] },
		},
	);
	await withDeadline(trace, "witness specialists retired", session.prompt("Retire the finished workers."), 90_000);
	const agents = session.backgroundLanes.getTaskRuntimeSnapshot()?.agents ?? {};
	expect(
		specialists.map((agentId) => agents[agentId]?.status),
		"every witness specialist's durable binding is retired",
	).toEqual(specialists.map(() => "retired"));
}
