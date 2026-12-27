import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	AssistantMessageEventStream,
	type Context,
	collectToolActivationNames,
	createEmptyUsage,
	getModel,
	type ToolSchemaDisclosurePlan,
} from "@caupulican/pi-ai";
import { observeHistoryWork } from "@caupulican/pi-ai/history-work";
import { materializeProviderRequest } from "@caupulican/pi-ai/stream";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { LaneRecord } from "../src/core/autonomy/lane-tracker.ts";
import { type PathAliasLegendRecord, renderPathAliasLegend } from "../src/core/comms/host-injection-records.ts";
import { compactionToolActivationDetails } from "../src/core/compaction/compaction-entry-details.ts";
import { applyContextGc } from "../src/core/context/context-gc.ts";
import { acquireContextStoreRetention, getContextStoreDir } from "../src/core/context/context-store-retention.ts";
import { PathAliasRuntime } from "../src/core/context/path-alias-session.ts";
import { expandParams, expandText } from "../src/core/context/path-alias-table.ts";
import {
	PATH_ALIAS_EXPANDER_SYMBOL,
	type PathAliasExpandableTool,
	wrapToolWithPathAliasExpansion,
} from "../src/core/context/path-alias-tool-wrap.ts";
import { createSqlitePathAliasStore, type SqlitePathAliasRow } from "../src/core/context/sqlite-runtime-index.ts";
import { ContextPipeline } from "../src/core/context-pipeline.ts";
import { WorkerAgentControlCoordinator } from "../src/core/delegation/worker-agent-control-coordinator.ts";
import { WorkerDelegationController } from "../src/core/delegation/worker-delegation-controller.ts";
import type { WorkerLifecycle } from "../src/core/delegation/worker-lifecycle.ts";
import { captureWorkerReceiptOrigin } from "../src/core/delegation/worker-receipt-origin.ts";
import { createLaneToolSurface } from "../src/core/execution/lane-tool-surface.ts";
import { collectActiveContextAudit, createCoreDiagnosticsToolDefinitions } from "../src/core/extensions/builtin.ts";
import type {
	ForegroundRecoveryController,
	ForegroundSubmissionLease,
} from "../src/core/foreground-recovery-controller.ts";
import { createGoalState, type GoalState } from "../src/core/goals/goal-state.ts";
import { sessionLaneSummarizerRequest } from "../src/core/models/compaction-support.ts";
import { ModelRegistry } from "../src/core/models/model-registry.ts";
import type { AttemptRuntimeState, TaskRuntimeProjection } from "../src/core/orchestration/task-runtime-state.ts";
import {
	ParentInputDeliveryController,
	type ParentInputDeliveryDeps,
	syncSessionMessagesPreservingPrefix,
} from "../src/core/parent-input-delivery.ts";
import { projectParentInputs } from "../src/core/parent-input-projection.ts";
import {
	type ActiveInFlightWorkSnapshot,
	ActiveWorkProactivityController,
	batchCarriesProactiveAngle,
	buildActiveWorkAnglePrompt,
	collectInFlightWorkSnapshot,
	computeWorkEpochKey,
	createProactiveAngleExecutionPolicyState,
	enforceProactiveAngleToolPolicy,
	isPureProactiveAngleWake,
	lastProactiveAngleLackedEmpiricalProgress,
	PROACTIVE_ANGLE_CUSTOM_TYPE,
	resolveProactiveAnglePlan,
	WORKER_INITIATIVE_START,
} from "../src/core/proactivity/active-work-proactivity.ts";
import {
	createRaiseNoteTool,
	NOTE_KINDS,
	type ReviewCapture,
	renderNoteMessage,
} from "../src/core/proactivity/proactivity-review.ts";
import {
	PATH_ALIAS_LEGEND_CUSTOM_TYPE,
	ProviderRequestContextController,
} from "../src/core/provider-request-context-controller.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import {
	SessionEdgeIntentController,
	type SessionEdgeIntentControllerDeps,
} from "../src/core/session-edge-intent-controller.ts";
import {
	resolveActiveWorkProactivitySettings,
	resolveProactivitySettings,
} from "../src/core/settings/proactivity-lane-settings.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import { isHostReservedCustomType } from "../src/core/turn-origin.ts";
import { AsyncRetainedReleases } from "../src/core/util/resource-release.ts";
import { COMMS_RECORD_VERSION } from "../src/kernel/comms-records.ts";
import { prepareBranchEntries } from "../src/kernel/compaction/branch-summarization.ts";
import type { AgentMessage, AgentTool } from "../src/kernel/index.ts";
import { isSuppressedPathAliasLegend, LegacyPathAliasLegendSanitizer } from "../src/kernel/legacy-path-alias-legend.ts";
import type { AgentLoopConfig } from "../src/kernel/loop-config.ts";
import { createVersionedMessageHistory, immutableHistoryMessage } from "../src/kernel/message-revision.ts";
import { convertToLlm, createCustomMessage } from "../src/kernel/messages.ts";
import { type OwnerInputId, stampOwnerInput } from "../src/kernel/owner-input-stamp.ts";
import { startPlannedAgentProviderRequestWithId } from "../src/kernel/provider-request-planner.ts";
import { CODEMODE_PURE_WIRE_SYMBOL, toolActivationHistory } from "../src/kernel/provider-tool-projection.ts";
import { NO_ADDITIONAL_ANGLE_MARKER } from "../src/kernel/session/parent-input-custom-types.ts";
import {
	PARENT_INPUT_WAKE_CUSTOM_TYPE,
	parentInputMessage,
	proactiveAngleWakeEntryIds,
} from "../src/kernel/session/parent-input-ledger.ts";
import { ownerOrchestrationHome, ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

// A populated index without the local-shell exclusion stamp models a pre-v0.105.20 session.
function seedLegacyAliases(databasePath: string, rows: readonly SqlitePathAliasRow[]): void {
	const store = createSqlitePathAliasStore({ databasePath });
	try {
		store.upsertMany(rows);
	} finally {
		store.close();
	}
}

function removeAngleRoot(root: string) {
	return rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function inspectionTool(name = "read"): AgentTool {
	return {
		name,
		label: name,
		description: name,
		readOnly: true,
		parameters: Type.Object({}),
		execute: async () => {
			throw new Error("An idle gate must never run a tool.");
		},
	};
}

function foregroundSurface() {
	const model = getModel("openai", "gpt-4.1");
	if (!model) throw new Error("Missing disclosure fixture model");
	const surface = { model, tools: [inspectionTool()], messages: [] as AgentMessage[] };
	return { getForegroundToolSurface: () => surface, isToolBuiltin: (_name: string) => true };
}

describe("Active-work empirical proactivity", () => {
	it("resolves activeWork settings with defaults and clamped bounds", () => {
		expect(resolveActiveWorkProactivitySettings()).toEqual({
			enabled: true,
			idleDelayMs: 8_000,
			maxAnglesPerWorkEpoch: 2,
			maxAnglesPerSession: 8,
		});
		expect(
			resolveActiveWorkProactivitySettings({
				enabled: false,
				idleDelayMs: 50,
				maxAnglesPerWorkEpoch: 99,
				maxAnglesPerSession: -4,
			}),
		).toEqual({
			enabled: false,
			idleDelayMs: 8_000,
			maxAnglesPerWorkEpoch: 2,
			maxAnglesPerSession: 8,
		});
		expect(
			resolveActiveWorkProactivitySettings({
				enabled: false,
				idleDelayMs: 1_000,
				maxAnglesPerWorkEpoch: 3,
				maxAnglesPerSession: 0,
			}),
		).toEqual({
			enabled: false,
			idleDelayMs: 1_000,
			maxAnglesPerWorkEpoch: 3,
			maxAnglesPerSession: 0,
		});
	});

	it("collects active workers, reserved write scopes, pending handoffs, and stable epoch keys", () => {
		const lanes: LaneRecord[] = [
			{
				laneId: "w-1",
				type: "worker",
				status: "running",
				label: "Refactor scheduler",
				attemptId: "att-1",
			},
			{
				laneId: "w-done",
				type: "worker",
				status: "succeeded",
				label: "Finished slice",
				attemptId: "att-2",
			},
		];
		const runtimeProjection = {
			attempts: {
				"att-1": {
					attemptId: "att-1",
					taskId: "task-1",
					status: "running",
					dispatch: {
						instructions: "Fallback instructions",
						executionContract: {
							worker: {
								authority: {
									writePaths: ["src/scheduler.ts", "test/scheduler.test.ts"],
								},
							},
						},
					},
				},
			},
			notifications: {
				n1: {
					notificationId: "n1",
					objectiveId: "goal-1",
					status: "pending",
					message: "done",
					createdAt: "2026-12-06T12:00:00Z",
				},
			},
		} as unknown as TaskRuntimeProjection;

		const snap = collectInFlightWorkSnapshot(lanes, runtimeProjection);
		expect(snap.workers).toEqual([
			{
				id: "w-1",
				attemptId: "att-1",
				summary: "Refactor scheduler",
				writeScope: ["src/scheduler.ts", "test/scheduler.test.ts"],
			},
		]);
		expect(snap.hasPendingHandoff).toBe(true);

		const k1 = computeWorkEpochKey(
			{
				workers: [
					{ id: "b", summary: "B", writeScope: [] },
					{ id: "a", summary: "A", writeScope: [] },
				],
				backgroundTools: [],
				hasPendingHandoff: false,
			},
			"g-1",
		);
		const k2 = computeWorkEpochKey(
			{
				workers: [
					{ id: "a", summary: "A", writeScope: [] },
					{ id: "b", summary: "B", writeScope: [] },
				],
				backgroundTools: [],
				hasPendingHandoff: false,
			},
			"g-1",
		);
		expect(k1).toBe(k2);
	});

	it("collects running background tool tasks and flags pending terminalDelivery handoffs", () => {
		const snap = collectInFlightWorkSnapshot([], undefined, [
			{
				taskId: "bt-run",
				toolName: "bash",
				status: "running",
				summary: "Indexing workspace",
				terminalDelivery: undefined,
			},
			{
				taskId: "bt-run-fallback",
				toolName: "python",
				status: "running",
				summary: "",
				terminalDelivery: undefined,
			},
			{
				taskId: "bt-done",
				toolName: "bash",
				status: "completed",
				summary: "Completed task",
				terminalDelivery: "delivered",
			},
			{
				taskId: "bt-fail",
				toolName: "bash",
				status: "failed",
				summary: "Failed task",
				terminalDelivery: "delivered",
			},
			{
				taskId: "bt-cancel",
				toolName: "bash",
				status: "canceled",
				summary: "Canceled task",
				terminalDelivery: "delivered",
			},
		]);
		expect(snap.workers).toEqual([]);
		expect(snap.backgroundTools).toEqual([
			{ id: "bt-run", label: "Indexing workspace" },
			{ id: "bt-run-fallback", label: "python" },
		]);
		expect(snap.hasPendingHandoff).toBe(false);

		const pendingSnap = collectInFlightWorkSnapshot([], undefined, [
			{
				taskId: "bt-pending",
				toolName: "bash",
				status: "completed",
				summary: "Done waiting for handoff",
				terminalDelivery: "pending",
			},
		]);
		expect(pendingSnap.backgroundTools).toEqual([]);
		expect(pendingSnap.hasPendingHandoff).toBe(true);

		const scopedSnap = collectInFlightWorkSnapshot(
			[],
			undefined,
			[
				{
					sessionId: "ancestor-session",
					taskId: "bt-ancestor-run",
					toolName: "bash",
					status: "running",
					summary: "Ancestor job",
					terminalDelivery: "pending",
				},
				{
					sessionId: "current-session",
					taskId: "bt-current-run",
					toolName: "bash",
					status: "running",
					summary: "Current job",
					terminalDelivery: undefined,
				},
			],
			"current-session",
		);
		expect(scopedSnap.backgroundTools).toEqual([{ id: "bt-current-run", label: "Current job" }]);
		expect(scopedSnap.hasPendingHandoff).toBe(false);
	});

	it("carries a decline across mailbox turns until the owner speaks, without sharing task identity", () => {
		const work = (task: string, agent: string) =>
			collectInFlightWorkSnapshot([{ laneId: task, attemptId: "attempt-1", type: "worker", status: "running" }], {
				attempts: {
					"attempt-1": {
						attemptId: "attempt-1",
						taskId: task,
						dispatch: { logicalLaneId: agent },
					},
				},
			} as unknown as TaskRuntimeProjection);
		const started = work("mailbox-first", "specialist");
		const next = work("mailbox-next", "specialist");
		expect(started.workers[0]?.agentId).toBe("specialist");
		expect(computeWorkEpochKey(started)).not.toBe(computeWorkEpochKey(next));
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		manager.appendCustomMessageEntry(PROACTIVE_ANGLE_CUSTOM_TYPE, "angle", false, {
			workEpochKey: computeWorkEpochKey(started),
			progressKey: computeWorkEpochKey(started, undefined, "agent"),
		});
		const declined = {
			role: "assistant" as const,
			api: "openai-responses" as const,
			provider: "openai",
			model: "gpt-4.1",
			content: [{ type: "text" as const, text: NO_ADDITIONAL_ANGLE_MARKER }],
			stopReason: "stop" as const,
			usage: createEmptyUsage(),
			timestamp: 1,
		};
		manager.appendMessage(declined);
		manager.appendCustomMessageEntry("background-worker-completion", "done", true, {});
		manager.appendMessage({ ...declined, content: [{ type: "text", text: "Another handoff" }] });
		const blocked = (snapshot: ActiveInFlightWorkSnapshot, goal?: string) =>
			lastProactiveAngleLackedEmpiricalProgress(
				manager.getBranch(),
				computeWorkEpochKey(snapshot, goal),
				undefined,
				undefined,
				computeWorkEpochKey(snapshot, goal, "agent"),
			);
		expect(blocked(next)).toBe(true);
		expect(blocked(next, "different goal")).toBe(false);
		expect(blocked(work("mailbox-other", "another-agent"))).toBe(false);
		for (const source of ["host-steer", "prompt"]) {
			const message = { role: "user" as const, content: "next", timestamp: 2 };
			stampOwnerInput(message, `${source}:next` as OwnerInputId);
			manager.appendMessage(message);
			expect(blocked(next)).toBe(source === "host-steer");
		}
	});

	it("resolves proactive angle plans across single-angle and multi-angle epochs", () => {
		expect(resolveProactiveAnglePlan(1, 1)).toEqual({
			kind: "ideation",
			label: "Out-of-the-box empirical ideation & boundary audit",
		});
		expect(resolveProactiveAnglePlan(1, 2)).toEqual({
			kind: "ideation",
			label: "Out-of-the-box empirical ideation & framing challenge",
		});
		expect(resolveProactiveAnglePlan(2, 2)).toEqual({
			kind: "boundary_audit",
			label: "Empirical caller, invariant & sibling-defect audit",
		});
		expect(resolveProactiveAnglePlan(3, 3)).toEqual({
			kind: "verification_prep",
			label: "Failure-mode, integration & edge-case stress prep",
		});
	});

	it("renders angle prompts for ideation, boundary_audit, verification_prep, and active backgroundTools", () => {
		const snapshot: ActiveInFlightWorkSnapshot = {
			workers: [{ id: "w-cache", summary: "Refactor cache", writeScope: ["src/cache.ts"] }],
			backgroundTools: [{ id: "bt-1", label: "bash: cargo check" }],
			hasPendingHandoff: false,
		};

		const angle1 = buildActiveWorkAnglePrompt({
			snapshot,
			inspectionTools: ["read", "grep"],
			angleIndex: 1,
			maxAngles: 2,
			priorAngles: [],
		});
		expect(angle1).toContain(
			"[proactive-angle 1/2 · ideation · Out-of-the-box empirical ideation & framing challenge]",
		);
		expect(angle1).toContain("Ideation goal: challenge hidden assumptions via real workspace reads");
		expect(angle1).toContain(
			"The instructions and work snapshot below apply only to this proactive-angle wake. Once it ends, treat them as historical and follow the current owner and host instructions.",
		);
		expect(angle1).toContain("Rules for this wake:");
		expect(angle1).toContain("Empirical work is mandatory");
		expect(angle1).toContain("direct read-only tools: read, grep.");
		expect(angle1).toContain("Reserved write paths (DO NOT MODIFY): src/cache.ts");
		expect(angle1).toContain(NO_ADDITIONAL_ANGLE_MARKER);
		expect(angle1).toContain("In-flight work:\n- Worker w-cache: Refactor cache\n- Tool bt-1: bash: cargo check");
		const oversized = buildActiveWorkAnglePrompt({
			snapshot: {
				...snapshot,
				workers: [{ id: "worker", summary: "x".repeat(10_000), writeScope: ["a".repeat(10_000)] }],
			},
			inspectionTools: ["read"],
			angleIndex: 1,
			maxAngles: 2,
			priorAngles: ["z".repeat(10_000)],
		});
		expect(oversized.length).toBeLessThan(4_000);
		expect(oversized).toContain("stay read-only");
		expect(oversized).toContain(NO_ADDITIONAL_ANGLE_MARKER);

		const singleAngle = buildActiveWorkAnglePrompt({
			snapshot,
			inspectionTools: ["read"],
			angleIndex: 1,
			maxAngles: 1,
			priorAngles: [],
		});
		expect(singleAngle).toContain(
			"[proactive-angle 1/1 · ideation · Out-of-the-box empirical ideation & boundary audit]",
		);
		expect(singleAngle).toContain(
			"Also trace direct callers, shared invariants, and sibling defects outside reserved write paths.",
		);

		const angle2 = buildActiveWorkAnglePrompt({
			snapshot,
			inspectionTools: ["read"],
			angleIndex: 2,
			maxAngles: 2,
			priorAngles: ["Out-of-the-box empirical ideation & framing challenge"],
		});
		expect(angle2).toContain(
			"[proactive-angle 2/2 · boundary_audit · Empirical caller, invariant & sibling-defect audit]",
		);
		expect(angle2).toContain(
			"Boundary audit goal: trace direct callers/consumers, shared invariants, and sibling instances",
		);
		expect(angle2).toContain("Once it ends, treat them as historical");

		const angle3 = buildActiveWorkAnglePrompt({
			snapshot,
			inspectionTools: ["read"],
			angleIndex: 3,
			maxAngles: 3,
			priorAngles: [
				"Out-of-the-box empirical ideation & framing challenge",
				"Empirical caller, invariant & sibling-defect audit",
			],
		});
		expect(angle3).toContain(
			"[proactive-angle 3/3 · verification_prep · Failure-mode, integration & edge-case stress prep]",
		);
		expect(angle3).toContain(
			"Verification prep goal: trace failure, recovery, ordering, and concurrency edge cases and prepare concrete executable verification criteria",
		);
	});

	it("charges one shared start across worker reuse, scheduler races, replay and session limits", async () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const receiptOrigin = captureWorkerReceiptOrigin(manager);
		const attempt = (taskId: string, attemptId: string) =>
			({ taskId, attemptId, dispatch: { receiptOrigin } }) as AttemptRuntimeState;
		const first = attempt("lane", "a");
		let current = first;
		let busy = true;
		let pending = false;
		let racing: boolean | undefined;
		const foreground = foregroundSurface();
		const create = () =>
			new ActiveWorkProactivityController({
				...foreground,
				isDisposed: () => false,
				standing: { runsProactiveReview: true },
				isForegroundBusy: () => busy,
				hasPendingOwnerInput: () => pending,
				getSessionId: () => manager.getSessionId(),
				getSessionManager: () => manager,
				getSettingsManager: () => ({
					getProactivitySettings: () =>
						resolveProactivitySettings({
							proactivity: { enabled: true, activeWork: { maxAnglesPerWorkEpoch: 1, maxAnglesPerSession: 2 } },
						}),
				}),
				getGoalStateSnapshot: () => undefined,
				subscribeForegroundActivity: () => () => {},
				getInFlightWorkSnapshot: () => ({
					workers: [{ id: current.taskId, attemptId: current.attemptId, summary: "Review", writeScope: [] }],
					backgroundTools: [],
					hasPendingHandoff: false,
				}),
				deliverParentInput: async (input, options) => {
					racing = controller.reserveWorkerInitiative(current);
					options?.beforeOwnership?.();
					const { customType, content, display, details } = input.message;
					return {
						entryId: manager.appendCustomMessageEntry(customType, content, display, details),
						sessionId: manager.getSessionId(),
					};
				},
			});
		const controller: ActiveWorkProactivityController = create();
		expect(controller.reserveWorkerInitiative(first)).toBe(false);
		busy = false;
		pending = true;
		expect(controller.reserveWorkerInitiative(first)).toBe(false);
		pending = false;
		expect(controller.reserveWorkerInitiative(attempt("lane", "stale"))).toBe(false);
		expect(
			controller.reserveWorkerInitiative({ ...first, dispatch: { ...first.dispatch, receiptOrigin: undefined } }),
		).toBe(false);
		// A worker has its own surface. A missing parent tool must not block an otherwise eligible initiative.
		foreground.getForegroundToolSurface().tools = [];
		expect(controller.reserveWorkerInitiative(first)).toBe(true);
		foreground.getForegroundToolSurface().tools = [inspectionTool()];
		current = attempt("lane", "same-epoch");
		expect(create().reserveWorkerInitiative(current)).toBe(false);
		expect((await controller.runOnce()).skipReason).toBe("epoch_cap_reached");
		current = attempt("replacement", "a");
		expect(create().reserveWorkerInitiative(current)).toBe(false);
		current = attempt("replacement", "b");
		expect((await controller.runOnce()).started).toBe(true);
		expect(racing).toBe(false);
		current = attempt("new", "c");
		expect(create().reserveWorkerInitiative(current)).toBe(false);
		expect((await controller.runOnce()).skipReason).toBe("session_cap_reached");
		expect(isHostReservedCustomType(WORKER_INITIATIVE_START)).toBe(true);
	});

	it("requires a usable direct inspection tool at scheduling, acceptance and pending wake replay", async () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		manager.appendCustomEntry("anchor", {});
		const foreground = foregroundSurface();
		const surface = foreground.getForegroundToolSurface();
		const read = inspectionTool();
		const execute = Object.assign(inspectionTool("execute"), { [CODEMODE_PURE_WIRE_SYMBOL]: true });
		const pure = [read, execute, inspectionTool("search")];
		const deferred = [
			inspectionTool("tool_search"),
			...Array.from({ length: 10 }, (_, i) => ({
				...inspectionTool(`resident_${i}`),
				description: "x".repeat(2_000),
				neverDefer: true,
			})),
			read,
		];
		const setTimeout = vi.fn(() => Symbol("idle"));
		let builtin = true;
		let switchSurface = false;
		let attemptId = "attempt-1";
		const controller = new ActiveWorkProactivityController({
			...foreground,
			isToolBuiltin: () => builtin,
			isDisposed: () => false,
			standing: { runsProactiveReview: true },
			isForegroundBusy: () => false,
			getSessionId: () => manager.getSessionId(),
			getSessionManager: () => manager,
			getSettingsManager: () => ({
				getProactivitySettings: () => resolveProactivitySettings({ proactivity: { enabled: true } }),
			}),
			getGoalStateSnapshot: () => undefined,
			subscribeForegroundActivity: () => () => {},
			timers: { now: Date.now, setTimeout, clearTimeout: vi.fn() },
			getInFlightWorkSnapshot: () => ({
				workers: [{ id: "a", attemptId, summary: "Review", writeScope: [] }],
				backgroundTools: [],
				hasPendingHandoff: false,
			}),
			deliverParentInput: async ({ deliveryId, payloadDigest, origin, message }, options) => {
				if (switchSurface) surface.tools = pure;
				options?.beforeOwnership?.();
				const input = parentInputMessage({ deliveryId, payloadDigest, origin, mode: "turn" }, message);
				const receipt = manager.appendParentInput(input);
				return { entryId: receipt.entries[0]!.id, sessionId: receipt.sessionId };
			},
		});
		for (const tools of [pure, [inspectionTool("peer")], [{ ...read, readOnly: false }], deferred]) {
			surface.tools = tools;
			controller.scheduleFromIdle();
			expect(controller.getLastSkipReason()).toBe("no_inspection_tool");
			expect((await controller.runOnce()).skipReason).toBe("no_inspection_tool");
		}
		expect(setTimeout).not.toHaveBeenCalled();
		expect(manager.getPendingParentInputs()).toHaveLength(0);
		surface.tools = [read];
		builtin = false;
		expect((await controller.runOnce()).skipReason).toBe("no_inspection_tool");
		builtin = true;
		switchSurface = true;
		expect((await controller.runOnce()).skipReason).toBe("yielded");
		expect(manager.getPendingParentInputs()).toHaveLength(0);

		// Previously admitted deferred tools can run directly without tool_search.
		switchSurface = false;
		surface.tools = deferred;
		surface.messages = [
			{
				role: "compactionSummary",
				summary: "Prior work",
				tokensBefore: 1_000,
				timestamp: 1,
				details: { activatedTools: ["read"] },
			},
		];
		expect((await controller.runOnce()).started).toBe(true);
		const pending = manager.getPendingParentInputs("turn")[0]!;
		expect(controller.shouldSkipPendingTurnInput(pending)).toBe(false);
		surface.tools = pure;
		expect(controller.shouldSkipPendingTurnInput(pending)).toBe(true);
		surface.tools = [inspectionTool("grep")];
		expect(controller.shouldSkipPendingTurnInput(pending)).toBe(true);
		surface.tools = [read];
		attemptId = "attempt-2";
		expect(controller.shouldSkipPendingTurnInput(pending)).toBe(true);
	});

	it("enforces anti-deadlock, anti-uprising, empirical progress, and yield-before-ownership brakes", async () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		let currentManager = manager;
		let goal: GoalState | undefined;
		const clearTimeout = vi.fn();
		const setTimeout = vi.fn(() => Symbol("idle"));
		const unsubscribe = vi.fn();
		const subscribeForegroundActivity = vi.fn(() => unsubscribe);
		let foregroundBusy = false;
		let runsProactiveReview = true;
		let pendingOwnerInput = false;
		let maxAnglesPerWorkEpoch = 2;
		let maxAnglesPerSession = 8;
		let snapshot: ActiveInFlightWorkSnapshot = {
			workers: [],
			backgroundTools: [],
			hasPendingHandoff: false,
		};

		const delivered: Array<{ deliveryId: string; customType: string; content: string; details: unknown }> = [];
		const deliverParentInput = vi.fn(async (input, options) => {
			options?.beforeOwnership?.();
			delivered.push({
				deliveryId: input.deliveryId,
				customType: input.message.customType,
				content: input.message.content,
				details: input.message.details,
			});
			const entryId = manager.appendCustomMessageEntry(
				input.message.customType,
				input.message.content,
				input.message.display,
				input.message.details,
			);
			return { entryId, sessionId: manager.getSessionId() };
		});

		const foreground = foregroundSurface();
		const controller = new ActiveWorkProactivityController({
			...foreground,
			isDisposed: () => false,
			standing: {
				get runsProactiveReview() {
					return runsProactiveReview;
				},
			},
			isForegroundBusy: () => foregroundBusy,
			getSessionId: () => manager.getSessionId(),
			getSessionManager: () => currentManager,
			getSettingsManager: () => ({
				getProactivitySettings: () =>
					resolveProactivitySettings({
						proactivity: {
							enabled: true,
							activeWork: { maxAnglesPerWorkEpoch, maxAnglesPerSession },
						},
					}),
			}),
			getGoalStateSnapshot: () => goal,
			subscribeForegroundActivity,
			timers: { now: Date.now, setTimeout, clearTimeout },
			getInFlightWorkSnapshot: () => snapshot,
			hasPendingOwnerInput: () => pendingOwnerInput,
			deliverParentInput,
		});

		expect((await controller.runOnce()).skipReason).toBe("no_in_flight_work");

		snapshot = {
			workers: [
				{ id: "worker-x", agentId: "stable-x", summary: "Fix cache eviction", writeScope: ["src/cache.ts"] },
			],
			backgroundTools: [],
			hasPendingHandoff: false,
		};
		controller.scheduleFromIdle();
		expect(setTimeout).toHaveBeenCalledWith(expect.any(Function), 8_000);
		foregroundBusy = true;
		controller.scheduleFromIdle();
		expect(clearTimeout).toHaveBeenCalledExactlyOnceWith(setTimeout.mock.results[0]?.value);
		expect(controller.getLastSkipReason()).toBe("foreground_busy");
		expect(subscribeForegroundActivity).toHaveBeenCalledTimes(1);
		expect((await controller.runOnce()).skipReason).toBe("foreground_busy");
		foregroundBusy = false;

		runsProactiveReview = false;
		expect((await controller.runOnce()).skipReason).toBe("child_session");
		runsProactiveReview = true;

		pendingOwnerInput = true;
		expect((await controller.runOnce()).skipReason).toBe("pending_owner_input");
		pendingOwnerInput = false;

		snapshot = { ...snapshot, hasPendingHandoff: true };
		expect((await controller.runOnce()).skipReason).toBe("pending_handoff");
		snapshot = { ...snapshot, hasPendingHandoff: false };

		goal = createGoalState({ goalId: "held", userGoal: "Investigate", now: new Date(0).toISOString() });
		for (const status of ["blocked", "completed", "paused"] as const) {
			goal.status = status;
			expect((await controller.runOnce()).skipReason).toBe("inactive_goal");
		}
		goal = undefined;

		// Angle 1 delivers cleanly
		const r1 = await controller.runOnce();
		expect(r1.started).toBe(true);
		expect(r1.angleIndex).toBe(1);
		expect(delivered[0]?.customType).toBe(PROACTIVE_ANGLE_CUSTOM_TYPE);
		expect(deliverParentInput.mock.calls[0]?.[0].message.display).toBe(false);
		expect(delivered[0]?.content).toContain("direct read-only tools: read.");
		expect(delivered[0]?.deliveryId).toContain("proactive-angle:");
		expect(delivered[0]?.content).toContain("src/cache.ts");
		expect(delivered[0]?.content).toContain(NO_ADDITIONAL_ANGLE_MARKER);
		expect(delivered[0]?.details).toMatchObject({
			angleIndex: 1,
			angleKind: "ideation",
			progressKey: computeWorkEpochKey(snapshot, undefined, "agent"),
			mode: "empirical_ideation",
		});

		// Prose-only response without empirical tool call trips anti-uprising brake
		manager.appendMessage({
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "gpt-4.1",
			content: [{ type: "text", text: "Looks fine." }],
			stopReason: "stop",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		});
		expect((await controller.runOnce()).skipReason).toBe("no_empirical_progress");
		snapshot = { ...snapshot, workers: [{ ...snapshot.workers[0]!, id: "mailbox-new-task" }] };
		expect((await controller.runOnce()).skipReason).toBe("no_empirical_progress");

		// Fresh work epoch + empirical tool call permits Angle 2, then stops at maxAnglesPerWorkEpoch
		snapshot = {
			workers: [{ id: "worker-y", summary: "Fix queue drain", writeScope: ["src/queue.ts"] }],
			backgroundTools: [],
			hasPendingHandoff: false,
		};
		const r2 = await controller.runOnce();
		expect(r2.started).toBe(true);
		expect(r2.angleIndex).toBe(1);
		manager.appendMessage({
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "gpt-4.1",
			content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "src/caller.ts" } }],
			stopReason: "toolUse",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-1",
			toolName: "read",
			content: [{ type: "text", text: "caller content" }],
			isError: false,
			timestamp: Date.now(),
		});
		const r3 = await controller.runOnce();
		expect(r3.started).toBe(true);
		expect(r3.angleIndex).toBe(2);

		maxAnglesPerWorkEpoch = 2;
		expect((await controller.runOnce()).skipReason).toBe("epoch_cap_reached");

		// Session cap stops new epochs
		maxAnglesPerSession = 3;
		snapshot = {
			workers: [{ id: "worker-z", summary: "New work", writeScope: [] }],
			backgroundTools: [],
			hasPendingHandoff: false,
		};
		expect((await controller.runOnce()).skipReason).toBe("session_cap_reached");

		// Prompt rendering preserves reserved write paths and mandatory empirical instructions
		const prompt = buildActiveWorkAnglePrompt({
			snapshot,
			inspectionTools: ["read"],
			angleIndex: 1,
			maxAngles: 2,
			priorAngles: [],
		});
		expect(prompt).toContain("Empirical work is mandatory");
		expect(prompt).toContain(NO_ADDITIONAL_ANGLE_MARKER);

		// beforeOwnership yields safely when foreground turns busy or owner input arrives mid-delivery
		maxAnglesPerSession = 8;
		deliverParentInput.mockImplementationOnce(async (_input, options) => {
			foregroundBusy = true;
			options?.beforeOwnership?.();
			return { entryId: "unreachable", sessionId: manager.getSessionId() };
		});
		const yieldedOutcome = await controller.runOnce();
		expect(yieldedOutcome).toEqual({ started: false, skipReason: "yielded" });
		foregroundBusy = false;

		deliverParentInput.mockImplementationOnce(async (_input, options) => {
			pendingOwnerInput = true;
			options?.beforeOwnership?.();
			return { entryId: "unreachable", sessionId: manager.getSessionId() };
		});
		const yieldedOnOwnerInput = await controller.runOnce();
		expect(yieldedOnOwnerInput).toEqual({ started: false, skipReason: "yielded" });
		pendingOwnerInput = false;

		deliverParentInput.mockImplementationOnce(async (_input, options) => {
			currentManager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
			options?.beforeOwnership?.();
			return { entryId: "unreachable", sessionId: manager.getSessionId() };
		});
		await expect(controller.runOnce()).resolves.toEqual({ started: false, skipReason: "yielded" });
		controller.abort();
		controller.scheduleFromIdle();
		expect(unsubscribe).toHaveBeenCalledTimes(1);
		expect(setTimeout).toHaveBeenCalledTimes(1);
	});

	it("supports ideation notes in proactivity-review NOTE_KINDS, createRaiseNoteTool, and renderNoteMessage", async () => {
		expect(NOTE_KINDS).toContain("ideation");
		const capture: ReviewCapture = { raised: [] };
		const tool = createRaiseNoteTool(capture, 3, (ids, kind) => {
			if (kind === "ideation" && ids.length === 0) {
				throw new Error("An ideation note must cite at least one source read evidence ID.");
			}
		});
		const ungroundedIdeation = {
			kind: "ideation",
			text: "Replace polling loop with event subscription.",
			why: "Workspace reads show an existing emitter in the controller.",
		};
		await expect(
			tool.execute("tc-ideation-missing", ungroundedIdeation as Parameters<typeof tool.execute>[1]),
		).rejects.toThrow("evidence ID");

		const ideationInput = {
			...ungroundedIdeation,
			evidenceIds: ["ev-1"],
		};
		expect(Value.Check(tool.parameters, ideationInput)).toBe(true);
		const result = await tool.execute("tc-ideation", ideationInput as Parameters<typeof tool.execute>[1]);
		expect(result.details).toEqual({ recorded: true });
		expect(capture.raised).toEqual([
			{
				kind: "ideation",
				text: "Replace polling loop with event subscription.",
				why: "Workspace reads show an existing emitter in the controller.",
				evidenceIds: ["ev-1"],
			},
		]);
		expect(renderNoteMessage(capture.raised)).toBe(
			"[proactive note]\n- (ideation) Replace polling loop with event subscription.",
		);
	});

	it("enforces host tool policy, error-toolResult brake, branch-wide session cap, and obsolete wake skip", async () => {
		expect(enforceProactiveAngleToolPolicy("read", { path: "a.ts" }, true, true)).toBeUndefined();
		expect(enforceProactiveAngleToolPolicy("read", { path: "a.ts" }, true, false)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("grep", { pattern: "x" }, true)).toBeUndefined();
		expect(enforceProactiveAngleToolPolicy("repo_read", { path: "a.ts" }, true)).toBeUndefined();
		expect(enforceProactiveAngleToolPolicy("lookup", { query: "x" }, true)).toBeUndefined();
		expect(enforceProactiveAngleToolPolicy("tool_search", { query: "read" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("codemode_search", { query: "read" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("codemode", { code: "1" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("tool_task", { action: "list" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("webfetch", { url: "https://example.com" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("web_search", { query: "test" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("edit", { path: "a.ts" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("write", { path: "a.ts" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("bash", { command: "ls" }, false)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("delegate", { action: "wait" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("tool_task", { action: "wait" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("tool_task", { action: "cancel" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("peer", { action: "status" }, true)).toBeUndefined();
		expect(enforceProactiveAngleToolPolicy("peer", { action: "status" }, true, false)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("peer", { action: "options" }, true)).toBeUndefined();
		expect(enforceProactiveAngleToolPolicy("peer", { action: "obligations" }, true)).toBeUndefined();
		expect(enforceProactiveAngleToolPolicy("peer", { action: "review" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("peer", { action: "consult" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("peer", { action: "acknowledge" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("peer", { action: "resolve" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("assign", { task: "sub" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("systemone", { action: "resolve_uncertainty" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("systemone", { action: "evaluate" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("systemone", { action: "review" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("systemone", { action: "vision" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("systemone", { action: "status" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("systemone", { action: "locate" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("systemone", { action: "uncertainties" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("systemone", { action: "evidence" }, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("systemone", {}, true)?.block).toBe(true);
		expect(enforceProactiveAngleToolPolicy("custom_mutator", {}, undefined)?.block).toBe(true);

		expect(isPureProactiveAngleWake([{ customType: PROACTIVE_ANGLE_CUSTOM_TYPE }])).toBe(true);
		expect(
			isPureProactiveAngleWake([{ customType: PROACTIVE_ANGLE_CUSTOM_TYPE }, { customType: "proactive-note" }]),
		).toBe(false);
		expect(isPureProactiveAngleWake([])).toBe(false);
		expect(
			batchCarriesProactiveAngle([{ customType: PROACTIVE_ANGLE_CUSTOM_TYPE }, { customType: "proactive-note" }]),
		).toBe(true);
		expect(batchCarriesProactiveAngle([{ customType: "proactive-note" }])).toBe(false);

		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const rootAnchorId = manager.appendCustomEntry("anchor", { ok: true });
		let proactivityEnabled = true;
		let activeWorkEnabled = true;
		let snapshot: ActiveInFlightWorkSnapshot = {
			workers: [{ id: "w-1", summary: "Do work", writeScope: [] }],
			backgroundTools: [],
			hasPendingHandoff: false,
		};
		const foreground = foregroundSurface();
		const controller = new ActiveWorkProactivityController({
			...foreground,
			isDisposed: () => false,
			standing: { runsProactiveReview: true },
			isForegroundBusy: () => false,
			getSessionId: () => manager.getSessionId(),
			getSessionManager: () => manager,
			getSettingsManager: () => ({
				getProactivitySettings: () =>
					resolveProactivitySettings({
						proactivity: {
							enabled: proactivityEnabled,
							activeWork: { enabled: activeWorkEnabled, maxAnglesPerWorkEpoch: 3, maxAnglesPerSession: 2 },
						},
					}),
			}),
			getGoalStateSnapshot: () => undefined,
			subscribeForegroundActivity: () => () => {},
			getInFlightWorkSnapshot: () => snapshot,
			hasPendingOwnerInput: () => false,
			deliverParentInput: async (input) => {
				const entryId = manager.appendCustomMessageEntry(
					input.message.customType,
					input.message.content,
					input.message.display,
					input.message.details,
				);
				return { entryId, sessionId: manager.getSessionId() };
			},
		});

		// Angle 1 runs, then a failed toolResult (`isError: true`) still trips `no_empirical_progress`.
		expect((await controller.runOnce()).started).toBe(true);
		manager.appendMessage({
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "gpt-4.1",
			content: [{ type: "toolCall", id: "tc-err", name: "read", arguments: { path: "missing.ts" } }],
			stopReason: "toolUse",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-err",
			toolName: "read",
			content: [{ type: "text", text: "ENOENT" }],
			isError: true,
			timestamp: Date.now(),
		});
		expect((await controller.runOnce()).skipReason).toBe("no_empirical_progress");

		// Branch switching to an earlier leaf does not reset `maxAnglesPerSession`.
		snapshot = {
			workers: [{ id: "w-2", summary: "More work", writeScope: [] }],
			backgroundTools: [],
			hasPendingHandoff: false,
		};
		expect((await controller.runOnce()).started).toBe(true);
		manager.branch(rootAnchorId);
		expect((await controller.runOnce()).skipReason).toBe("session_cap_reached");

		// Unopened obsolete turn input is skipped via `allowUnopenedTurn: true`.
		const epochKey = computeWorkEpochKey(snapshot, undefined);
		const msg = parentInputMessage(
			{
				deliveryId: "angle-stale-1",
				payloadDigest: "a".repeat(64),
				origin: { sessionId: manager.getSessionId(), leafId: manager.getLeafId()! },
				mode: "turn",
			},
			{
				customType: PROACTIVE_ANGLE_CUSTOM_TYPE,
				content: "[proactive-angle]",
				display: true,
				details: { workEpochKey: epochKey },
			},
		);
		const appended = manager.appendParentInput(msg);
		const persisted = manager.getPendingParentInputs("turn").find((p) => p.entryId === appended.entries[0]!.id)!;
		// Replay already counted toward the session cap, but still yields to a new handoff.
		expect(controller.shouldSkipPendingTurnInput(persisted)).toBe(false);
		foreground.getForegroundToolSurface().tools = [inspectionTool("peer")];
		expect(controller.shouldSkipPendingTurnInput(persisted)).toBe(true);
		foreground.getForegroundToolSurface().tools = [inspectionTool()];
		snapshot = { ...snapshot, hasPendingHandoff: true };
		expect(controller.shouldSkipPendingTurnInput(persisted)).toBe(true);
		snapshot = { ...snapshot, hasPendingHandoff: false };
		proactivityEnabled = false;
		expect(controller.shouldSkipPendingTurnInput(persisted)).toBe(true);
		proactivityEnabled = true;
		activeWorkEnabled = false;
		expect(controller.shouldSkipPendingTurnInput(persisted)).toBe(true);
		activeWorkEnabled = true;
		snapshot = { workers: [], backgroundTools: [], hasPendingHandoff: false };
		expect(controller.shouldSkipPendingTurnInput(persisted)).toBe(true);
		expect(
			manager.skipPendingParentInput(persisted.metadata.deliveryId, "obsolete_angle", {
				allowUnopenedTurn: true,
			}),
		).toBe(true);
		expect(manager.getPendingParentInputs("turn").some((p) => p.metadata.deliveryId === "angle-stale-1")).toBe(false);
	});

	it("skips parent_input_wake markers, ignores blocked toolCall args in progress checks, and isolates angle wake batches", () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const epochKey = "epoch-wake-1";
		manager.appendCustomMessageEntry(PROACTIVE_ANGLE_CUSTOM_TYPE, "[proactive-angle]", true, {
			workEpochKey: epochKey,
		});
		manager.appendCustomMessageEntry(PARENT_INPUT_WAKE_CUSTOM_TYPE, "wake", false, {});
		manager.appendMessage({
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "gpt-4.1",
			content: [
				{ type: "toolCall", id: "tc-cancel", name: "tool_task", arguments: { action: "cancel", taskId: "t1" } },
				{ type: "toolCall", id: "tc-ack", name: "peer", arguments: { action: "acknowledge" } },
				{ type: "toolCall", id: "tc-peer-status", name: "peer", arguments: { action: "status" } },
				{ type: "toolCall", id: "tc-sys-status", name: "systemone", arguments: { action: "status" } },
				{ type: "toolCall", id: "tc-sys-uncert", name: "systemone", arguments: { action: "uncertainties" } },
			],
			stopReason: "toolUse",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 1,
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-cancel",
			toolName: "tool_task",
			content: [{ type: "text", text: "blocked" }],
			isError: false,
			timestamp: 2,
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-ack",
			toolName: "peer",
			content: [{ type: "text", text: "blocked" }],
			isError: false,
			timestamp: 3,
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-peer-status",
			toolName: "peer",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 3,
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-sys-status",
			toolName: "systemone",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 3,
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-sys-uncert",
			toolName: "systemone",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 3,
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-unmatched",
			toolName: "read",
			content: [{ type: "text", text: "unmatched" }],
			isError: false,
			timestamp: 3,
		});
		expect(lastProactiveAngleLackedEmpiricalProgress(manager.getBranch(), epochKey)).toBe(true);

		// Disallowed tools (systemone, webfetch, web_search, tool_search, codemode, tool_task) are rejected in progress checks too.
		for (const [toolName, args] of [
			["systemone", { action: "status" }],
			["systemone", { action: "uncertainties" }],
			["systemone", { action: "locate" }],
			["systemone", { action: "evidence" }],
			["webfetch", { url: "https://example.com" }],
			["web_search", { query: "test" }],
			["tool_search", { query: "read" }],
			["codemode_search", { query: "read" }],
			["codemode", { code: "1" }],
			["tool_task", { action: "list" }],
		] as const) {
			const mDisallowed = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
			mDisallowed.appendCustomMessageEntry(PROACTIVE_ANGLE_CUSTOM_TYPE, "[proactive-angle]", true, {
				workEpochKey: epochKey,
			});
			mDisallowed.appendMessage({
				role: "assistant",
				api: "openai-responses",
				provider: "openai",
				model: "gpt-4.1",
				content: [{ type: "toolCall", id: `tc-${toolName}`, name: toolName, arguments: args }],
				stopReason: "toolUse",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: 1,
			});
			mDisallowed.appendMessage({
				role: "toolResult",
				toolCallId: `tc-${toolName}`,
				toolName,
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 2,
			});
			expect(lastProactiveAngleLackedEmpiricalProgress(mDisallowed.getBranch(), epochKey, () => true)).toBe(true);
		}

		manager.appendMessage({
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "gpt-4.1",
			content: [{ type: "toolCall", id: "tc-read", name: "read", arguments: { path: "src/index.ts" } }],
			stopReason: "toolUse",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 4,
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-read",
			toolName: "read",
			content: [{ type: "text", text: "source" }],
			isError: false,
			timestamp: 5,
		});
		expect(lastProactiveAngleLackedEmpiricalProgress(manager.getBranch(), epochKey, () => false)).toBe(true);
		expect(
			lastProactiveAngleLackedEmpiricalProgress(
				manager.getBranch(),
				epochKey,
				() => true,
				(name) => name !== "read",
			),
		).toBe(true);
		expect(
			lastProactiveAngleLackedEmpiricalProgress(
				manager.getBranch(),
				epochKey,
				() => true,
				(name) => name === "read",
			),
		).toBe(false);

		// Mixed pending turn inputs: non-angle first stops before angle; angle first flushes only itself.
		const batchManager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const anchor = batchManager.appendCustomEntry("anchor", { ok: true });
		batchManager.appendParentInput(
			parentInputMessage(
				{
					deliveryId: "note-first",
					payloadDigest: "b".repeat(64),
					origin: { sessionId: batchManager.getSessionId(), leafId: anchor },
					mode: "turn",
				},
				{ customType: "worker-handoff", content: "Worker finished", display: true, details: {} },
			),
		);
		batchManager.appendParentInput(
			parentInputMessage(
				{
					deliveryId: "angle-second",
					payloadDigest: "c".repeat(64),
					origin: { sessionId: batchManager.getSessionId(), leafId: anchor },
					mode: "turn",
				},
				{ customType: PROACTIVE_ANGLE_CUSTOM_TYPE, content: "[proactive-angle]", display: true, details: {} },
			),
		);
		const wake1 = batchManager.beginParentInputWake();
		expect(wake1?.inputs.map((i) => i.deliveryId)).toEqual(["note-first"]);

		const angleOnlyManager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const anchor2 = angleOnlyManager.appendCustomEntry("anchor", { ok: true });
		angleOnlyManager.appendParentInput(
			parentInputMessage(
				{
					deliveryId: "angle-first",
					payloadDigest: "d".repeat(64),
					origin: { sessionId: angleOnlyManager.getSessionId(), leafId: anchor2 },
					mode: "turn",
				},
				{ customType: PROACTIVE_ANGLE_CUSTOM_TYPE, content: "[proactive-angle]", display: true, details: {} },
			),
		);
		angleOnlyManager.appendParentInput(
			parentInputMessage(
				{
					deliveryId: "note-second",
					payloadDigest: "e".repeat(64),
					origin: { sessionId: angleOnlyManager.getSessionId(), leafId: anchor2 },
					mode: "turn",
				},
				{ customType: "worker-handoff", content: "Worker finished", display: true, details: {} },
			),
		);
		const wake2 = angleOnlyManager.beginParentInputWake();
		expect(wake2?.inputs.map((i) => i.deliveryId)).toEqual(["angle-first"]);
	});

	it("preserves prefix object identity without resetting sanitizer horizon on strict append, resetting on divergence", () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const u1Id = manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Hello" }],
			timestamp: 1,
		});
		const initialMessages = manager.buildSessionContext().messages;
		const existingRef = initialMessages[0]!;
		const messagesRef = [...initialMessages];
		const resetSanitizerPrefixHorizon = vi.fn();
		const appendMessage = vi.fn((message: (typeof initialMessages)[number]) => {
			messagesRef.push(message);
		});
		const agent = {
			state: { messages: messagesRef },
			appendMessage,
			resetSanitizerPrefixHorizon,
		};

		// Equal-length strict match: zero reassignment, zero appendMessage, zero horizon reset.
		syncSessionMessagesPreservingPrefix(agent, manager);
		expect(agent.state.messages).toBe(messagesRef);
		expect(appendMessage).not.toHaveBeenCalled();
		expect(resetSanitizerPrefixHorizon).not.toHaveBeenCalled();

		// Strict append: appends tail via appendMessage, keeps live messagesRef and object identity, zero horizon reset.
		manager.appendCustomMessageEntry(PROACTIVE_ANGLE_CUSTOM_TYPE, "[proactive-angle]", true, { workEpochKey: "e1" });
		syncSessionMessagesPreservingPrefix(agent, manager);
		expect(agent.state.messages).toBe(messagesRef);
		expect(agent.state.messages).toHaveLength(2);
		expect(agent.state.messages[0]).toBe(existingRef);
		expect(appendMessage).toHaveBeenCalledTimes(1);
		expect(resetSanitizerPrefixHorizon).not.toHaveBeenCalled();

		// Prefix divergence (branch back before an appended message / shrink): replaces array and resets horizon.
		manager.branch(u1Id);
		manager.appendMessage({
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "gpt-4.1",
			content: [{ type: "text", text: "Branched answer" }],
			stopReason: "stop",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 2,
		});
		syncSessionMessagesPreservingPrefix(agent, manager);
		expect(resetSanitizerPrefixHorizon).toHaveBeenCalledTimes(1);
		expect(agent.state.messages).toHaveLength(2);

		// Shrink: removing messages resets horizon too.
		manager.branch(u1Id);
		syncSessionMessagesPreservingPrefix(agent, manager);
		expect(resetSanitizerPrefixHorizon).toHaveBeenCalledTimes(2);
		expect(agent.state.messages).toHaveLength(1);
	});

	it("skips host afterTurn and deferred settleOwnerPolicy on proactive-angle wakes while running them on non-angle wakes", async () => {
		const runDelivery = async (
			customType: string,
		): Promise<{
			afterTurnCalls: number;
			settleCalls: number;
			activeInsideRun: boolean;
			activeAfterRun: boolean;
		}> => {
			const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
			const anchor = manager.appendCustomEntry("anchor", { ok: true });
			const messages: ReturnType<SessionManager["buildSessionContext"]>["messages"] = [];
			const agent = {
				state: { messages },
				appendMessage: (message: (typeof messages)[number]) => {
					messages.push(message);
				},
				resetSanitizerPrefixHorizon: () => {},
			};
			const policy = createProactiveAngleExecutionPolicyState();
			const settleUnderlying = vi.fn(async () => {});
			const settleOwnerPolicy = () => (policy.isActive() ? Promise.resolve() : settleUnderlying());
			let activeInsideRun = false;
			const lease = { signal: new AbortController().signal, epoch: 1 } as unknown as ForegroundSubmissionLease;
			let reqSeq = 0;
			const foreground = {
				subscribeActivity: () => () => {},
				getCurrentSubmissionEpoch: () => 1,
				acquireSubmission: async (_signal: AbortSignal, options?: { beforeOwnership?: () => void }) => {
					options?.beforeOwnership?.();
					return lease;
				},
				assertSubmissionCurrent: () => {},
				ownsSubmission: () => true,
				releaseSubmission: () => {},
				runCommittedHistory: async () => {
					activeInsideRun = policy.isActive();
					await settleOwnerPolicy();
					const requestId = `req-${++reqSeq}`;
					manager.appendRequestSnapshot({
						requestId,
						reason: "initial",
						api: "openai-responses",
						provider: "openai",
						modelId: "gpt-4.1",
						effectiveConfigFingerprint: "config",
						systemFingerprint: "system",
						toolsFingerprint: "tools",
						historyFingerprint: "history",
						messageEntryIds: [],
					});
					const projected = await projectParentInputs(
						async ({ messages: projectedMessages }) => ({ messages: projectedMessages }),
						manager,
						() => 1,
					)({ messages: manager.buildSessionContext().messages, attempt: 0, sentPrefixCount: 0 });
					manager.recordParentInputWakeRequest(requestId, convertToLlm(projected.messages));
					const answerId = manager.appendMessage({
						role: "assistant",
						api: "openai-responses",
						provider: "openai",
						model: "gpt-4.1",
						content: [{ type: "text", text: "Done." }],
						stopReason: "stop",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						timestamp: Date.now(),
					});
					manager.appendProviderRequestTerminal(requestId, "completed", answerId);
				},
			} as unknown as ForegroundRecoveryController;

			const afterTurn = vi.fn(async () => {});
			const controller = new ParentInputDeliveryController(
				{
					getSessionManager: () => manager,
					getAgent: () => agent as unknown as ReturnType<ParentInputDeliveryDeps["getAgent"]>,
					prepareHistory: () => {},
					warn: () => {},
					holdLateWork: () => {},
					withWakeExecutionPolicy: (inputs, run) =>
						policy.wrap(
							inputs.map((input) => {
								const entry = manager.getEntry(input.entryId);
								return entry?.type === "custom_message" ? entry : undefined;
							}),
							run,
						),
				},
				foreground,
				{ beginExecution: () => {} },
				afterTurn,
			);
			controller.start();
			await controller.deliver({
				deliveryId: `delivery-${customType}`,
				payloadDigest: "f".repeat(64),
				origin: { sessionId: manager.getSessionId(), leafId: anchor },
				mode: "turn",
				message: {
					customType,
					content: "wake content",
					display: true,
					details: {},
				},
			});
			await controller.settled();
			controller.shutdown();
			return {
				afterTurnCalls: afterTurn.mock.calls.length,
				settleCalls: settleUnderlying.mock.calls.length,
				activeInsideRun,
				activeAfterRun: policy.isActive(),
			};
		};

		expect(await runDelivery(PROACTIVE_ANGLE_CUSTOM_TYPE)).toEqual({
			afterTurnCalls: 0,
			settleCalls: 0,
			activeInsideRun: true,
			activeAfterRun: false,
		});
		expect(await runDelivery("worker-handoff")).toEqual({
			afterTurnCalls: 1,
			settleCalls: 1,
			activeInsideRun: false,
			activeAfterRun: false,
		});
	});

	it("skips SessionEdgeIntentController settleOwnerPolicy and prewarmOperations while proactive-angle is active", async () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		let proactiveAngleActive = true;
		const screenCalls = vi.fn(async () => undefined);
		const edgeIntent = new SessionEdgeIntentController({
			getSessionManager: () => manager,
			getSettingsManager: () =>
				({
					getEdgeSettings: () => ({ mode: "guarded", allow: [], thirdPartyAllow: [], deny: [] }),
					getOrchestratorSettings: () => ({ delegationGate: false }),
				}) as unknown as ReturnType<SessionEdgeIntentControllerDeps["getSettingsManager"]>,
			getModelRegistry: () =>
				({ isUsingSubscription: () => false }) as unknown as ReturnType<
					SessionEdgeIntentControllerDeps["getModelRegistry"]
				>,
			getCwd: () => process.cwd(),
			getAgentDir: () => process.cwd(),
			standing: {
				ownsProcessSingletons: false,
				ownsHostDuties: false,
				answersForCheckout: false,
				managesBots: false,
				directsWorkers: false,
				runsProactiveReview: true,
				runsResearchLane: false,
				lendsOwnerReach: false,
				keepsOwnerFollowUps: false,
			} as unknown as SessionEdgeIntentControllerDeps["standing"],
			sessionStanding: "root" as unknown as SessionEdgeIntentControllerDeps["sessionStanding"],
			getForegroundToolNames: () => [],
			getSessionConfinement: () => ({}) as ReturnType<SessionEdgeIntentControllerDeps["getSessionConfinement"]>,
			isDisposed: () => false,
			getReflectionAbortSignal: () => new AbortController().signal,
			getSystemOneController: () =>
				({ screenOwnerWords: screenCalls }) as unknown as ReturnType<
					SessionEdgeIntentControllerDeps["getSystemOneController"]
				>,
			systemOne: {
				semanticDecisionEngine: () => undefined,
				configured: false,
			},
			getDecisionLedger: () => undefined,
			getCurrentSubmissionEpoch: () => 1,
			getLastUserRequest: () => "",
			getOwnerRulePolicies: () => [],
			getProjectRules: () => ({}) as ReturnType<SessionEdgeIntentControllerDeps["getProjectRules"]>,
			getWrittenMutationPaths: () => [],
			getAllTools: () => [],
			getToolSourceInfo: () => undefined,
			getRouterCandidatePool: () => ({}) as ReturnType<SessionEdgeIntentControllerDeps["getRouterCandidatePool"]>,
			withTaskDirectoryContext: async (fn) => fn(),
			noteSystemOneTaskDirectoryUnavailable: () => {},
			pushPendingNextTurnMessage: () => {},
			setOperatorBlocker: () => {},
			emitWarning: () => {},
			getForegroundRun: () =>
				({
					turnOrigin: { origin: () => undefined, authority: () => "root" },
					toolManifests: {},
				}) as unknown as ReturnType<SessionEdgeIntentControllerDeps["getForegroundRun"]>,
			getHarnessNotices: () => ({
				observe: () => false,
				observeOrWarn: () => false,
			}),
			isProactiveAngleActive: () => proactiveAngleActive,
		});

		const ownerPolicySettleSpy = vi.spyOn(edgeIntent.ownerPolicy, "settle").mockResolvedValue(undefined);
		await edgeIntent.settleOwnerPolicy("latest");
		edgeIntent.prewarmOperations([], undefined);
		expect(ownerPolicySettleSpy).not.toHaveBeenCalled();

		// Concurrent workerEdgeSource().settleOwnerPolicy() must still settle even while a foreground angle is active.
		await edgeIntent.workerEdgeSource().settleOwnerPolicy?.();
		expect(ownerPolicySettleSpy).toHaveBeenCalledTimes(1);

		proactiveAngleActive = false;
		await edgeIntent.settleOwnerPolicy("latest");
		await edgeIntent.workerEdgeSource().settleOwnerPolicy?.();
		expect(ownerPolicySettleSpy).toHaveBeenCalledTimes(3);
	});

	it("freezes toolActivationHistory during proactive-angle wakes and labels baseToolsOverride as sdk", async () => {
		const wakeAngle = createCustomMessage(PROACTIVE_ANGLE_CUSTOM_TYPE, "[proactive-angle]", true, {}, "1");
		const wakeEnvelope = createCustomMessage(PARENT_INPUT_WAKE_CUSTOM_TYPE, "wake", false, {}, "2");
		const angleAssistant = {
			role: "assistant" as const,
			api: "openai-responses" as const,
			provider: "openai",
			model: "gpt-4.1",
			content: [{ type: "toolCall" as const, id: "tc-angle", name: "deferred_secret_tool", arguments: {} }],
			stopReason: "toolUse" as const,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 1,
		};
		const ownerUser = {
			role: "user" as const,
			content: [{ type: "text" as const, text: "Check next" }],
			timestamp: 2,
		};
		const normalAssistant = {
			...angleAssistant,
			content: [{ type: "toolCall" as const, id: "tc-normal", name: "normal_deferred_tool", arguments: {} }],
			timestamp: 3,
		};
		const plan: ToolSchemaDisclosurePlan = {
			mode: "harness",
			enabled: true,
			tools: [
				{ name: "deferred_secret_tool", description: "deferred", parameters: {} as never },
				{ name: "normal_deferred_tool", description: "normal", parameters: {} as never },
			],
			eagerToolNames: new Set(),
			deferredToolNames: new Set(["deferred_secret_tool", "normal_deferred_tool"]),
			metrics: {
				totalToolCount: 2,
				eagerToolCount: 0,
				deferredToolCount: 2,
				eagerSchemaCharacters: 0,
				deferredSchemaCharacters: 0,
				estimatedEagerSchemaTokens: 0,
				estimatedDeferredSchemaTokens: 0,
			},
		};
		const activated = new Set(
			collectToolActivationNames(
				plan,
				toolActivationHistory([wakeAngle, wakeEnvelope, angleAssistant, ownerUser, normalAssistant]),
			),
		);
		expect(activated.has("deferred_secret_tool")).toBe(false);
		expect(activated.has("normal_deferred_tool")).toBe(true);

		const root = mkdtempSync(join(tmpdir(), "pi-angle-sdk-"));
		onTestFinished(() => removeAngleRoot(root));
		const agentDir = join(root, "agent");
		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey("openai", "test-key");
		const modelRegistry = ModelRegistry.create(authStorage, join(root, "models.json"));
		const model = modelRegistry.find("openai", "gpt-4.1");
		if (!model) throw new Error("Missing fixture model");

		// Real SessionManager + projectParentInputs + materializeProviderRequest lifecycle:
		// 1) Open & activate a [proactive-angle] wake, append refused deferred_tool_a, an UNMARKED custom steer,
		//    and refused deferred_tool_b -> wire tools[] stays byte-identical to baseline.
		// 2) Settle the wake, append a standalone custom turn + deferred_tool_a call -> activates deferred_tool_a.
		const bigPadding = "x".repeat(2_000);
		const disclosureTools = [
			{
				name: "tool_search",
				description: "Search deferred tools",
				parameters: Type.Object({ query: Type.String() }),
			},
			...Array.from({ length: 10 }, (_, i) => ({
				name: `resident_${i}`,
				description: `Resident tool ${i} ${bigPadding}`,
				parameters: Type.Object({ path: Type.String() }),
			})),
			{
				name: "deferred_tool_a",
				description: `Deferred tool A ${bigPadding}`,
				parameters: Type.Object({}),
			},
			{
				name: "deferred_tool_b",
				description: `Deferred tool B ${bigPadding}`,
				parameters: Type.Object({}),
			},
		];
		const baseline = materializeProviderRequest(
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }], tools: disclosureTools },
			undefined,
			model,
			toolActivationHistory([]),
		);
		expect(baseline.toolDisclosure?.plan.deferredToolNames.has("deferred_tool_a")).toBe(true);
		expect(baseline.toolDisclosure?.plan.deferredToolNames.has("deferred_tool_b")).toBe(true);

		const lifecycleManager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
		const anchorId = lifecycleManager.appendCustomEntry("anchor", { ok: true });
		lifecycleManager.appendParentInput(
			parentInputMessage(
				{
					deliveryId: "angle-wake-1",
					payloadDigest: "a".repeat(64),
					origin: { sessionId: lifecycleManager.getSessionId(), leafId: anchorId },
					mode: "turn",
				},
				{ customType: PROACTIVE_ANGLE_CUSTOM_TYPE, content: "[proactive-angle]", display: true, details: {} },
			),
		);
		const wake = lifecycleManager.beginParentInputWake()!;
		const endWake = lifecycleManager.activateParentInputWake(wake.wakeId);
		const projectPlan = projectParentInputs(
			async (request) => ({ messages: request.messages }),
			lifecycleManager,
			() => 1,
		);
		const reqId = "req-angle-1";
		lifecycleManager.appendRequestSnapshot({
			requestId: reqId,
			reason: "initial",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
		});
		const preCallPlan = await projectPlan({
			messages: lifecycleManager.buildSessionContext().messages,
			attempt: 0,
			sentPrefixCount: 0,
		});
		lifecycleManager.recordParentInputWakeRequest(reqId, convertToLlm(preCallPlan.messages));
		const toolCallEntryId = lifecycleManager.appendMessage({
			...angleAssistant,
			content: [{ type: "toolCall" as const, id: "tc-a1", name: "deferred_tool_a", arguments: {} }],
			stopReason: "toolUse",
			timestamp: 3,
		});
		lifecycleManager.appendProviderRequestTerminal(reqId, "completed", toolCallEntryId);
		lifecycleManager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-a1",
			toolName: "deferred_tool_a",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 3,
		});
		lifecycleManager.appendCustomMessageEntry("worktree-sync-notice", "Unmarked in-wake custom steer", false, {});
		lifecycleManager.appendMessage({
			role: "user",
			content: "Mid-wake owner steer",
			timestamp: 3,
		});
		const reqId2 = "req-angle-2";
		lifecycleManager.appendRequestSnapshot({
			requestId: reqId2,
			reason: "change",
			api: model.api,
			provider: model.provider,
			modelId: model.id,
			effectiveConfigFingerprint: "cfg",
			systemFingerprint: "sys",
			toolsFingerprint: "tools",
			historyFingerprint: "hist",
			messageEntryIds: [],
		});
		const secondCallPlan = await projectPlan({
			messages: lifecycleManager.buildSessionContext().messages,
			attempt: 0,
			sentPrefixCount: 0,
		});
		lifecycleManager.recordParentInputWakeRequest(reqId2, convertToLlm(secondCallPlan.messages));
		const answerEntryId = lifecycleManager.appendMessage({
			...angleAssistant,
			content: [{ type: "toolCall" as const, id: "tc-a2", name: "deferred_tool_b", arguments: {} }],
			stopReason: "stop",
			timestamp: 4,
		});
		const duringWakeMessages = lifecycleManager.buildSessionContext().messages;
		const duringWakePlan = await projectPlan({
			messages: duringWakeMessages,
			attempt: 0,
			sentPrefixCount: 0,
		});
		const materializedAngle = materializeProviderRequest(
			{ messages: convertToLlm(duringWakeMessages), tools: disclosureTools },
			undefined,
			model,
			toolActivationHistory(duringWakeMessages, duringWakePlan.excludeToolActivation),
		);
		expect(JSON.stringify(materializedAngle.context.tools)).toBe(JSON.stringify(baseline.context.tools));

		lifecycleManager.appendProviderRequestTerminal(reqId2, "completed", answerEntryId);
		endWake();
		lifecycleManager.settleParentInputWake(wake.wakeId);

		lifecycleManager.appendCustomMessageEntry("standalone-custom-turn", "Post-wake custom turn", true, {});
		lifecycleManager.appendMessage({
			...angleAssistant,
			content: [{ type: "toolCall" as const, id: "tc-n1", name: "deferred_tool_a", arguments: {} }],
			stopReason: "stop",
			timestamp: 5,
		});
		const afterSettleMessages = lifecycleManager.buildSessionContext().messages;
		const afterSettlePlan = await projectPlan({
			messages: afterSettleMessages,
			attempt: 0,
			sentPrefixCount: 0,
		});
		const materializedNormal = materializeProviderRequest(
			{ messages: convertToLlm(afterSettleMessages), tools: disclosureTools },
			undefined,
			model,
			toolActivationHistory(afterSettleMessages, afterSettlePlan.excludeToolActivation),
		);
		expect(materializedNormal.context.tools?.some((t) => t.name === "deferred_tool_a")).toBe(true);
		expect(materializedNormal.context.tools?.some((t) => t.name === "deferred_tool_b")).toBe(false);

		const postSettleKeptId = lifecycleManager.appendMessage({
			role: "user",
			content: "Post-settle kept turn",
			timestamp: 6,
		});
		const checkpointDetails = compactionToolActivationDetails(
			lifecycleManager.getBranch(),
			{ firstKeptEntryId: postSettleKeptId, details: {} },
			{ model, tools: disclosureTools },
			lifecycleManager.getSessionId(),
		);
		expect((checkpointDetails as { activatedTools?: string[] } | undefined)?.activatedTools).toEqual([
			"deferred_tool_a",
		]);

		const angleWakeIds = lifecycleManager.getProactiveAngleWakeEntryIds();
		const summarizerReq = sessionLaneSummarizerRequest({
			compactionModel: model,
			sessionModel: model,
			systemPrompt: "Summarize.",
			tools: disclosureTools,
			messagesToSummarize: afterSettleMessages,
			liveMessages: afterSettleMessages,
			lastSent: undefined,
			textToolCallProtocol: undefined,
			sessionId: lifecycleManager.getSessionId(),
			excludeToolActivation: (message) => {
				const id = lifecycleManager.getMessageEntryId(message);
				return id !== undefined && angleWakeIds.has(id);
			},
		});
		const summarizerTools = summarizerReq?.context.tools?.map((t) => t.name) ?? [];
		expect(summarizerTools).toContain("deferred_tool_a");
		expect(summarizerTools).not.toContain("deferred_tool_b");

		const settingsManager = SettingsManager.inMemory({
			proactivity: { enabled: false },
			systemOne: { enabled: false },
			modelCapability: { mode: "off" },
			modelRouter: { enabled: false },
			compaction: { enabled: false },
			retry: { enabled: false },
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager,
			installMissingPackages: false,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: root,
			agentDir,
			settingsManager,
			resourceLoader,
			authStorage,
			modelRegistry,
			model,
			pinnedModel: true,
			isExplicitModel: true,
			systemOneEnabled: false,
			tools: ["read"],
		});
		try {
			const runtimeBuilder = (
				session as unknown as {
					_baseToolsOverride?: Record<string, unknown>;
					_runtimeBuilder: { getToolSourceInfo(name: string): { source: string } | undefined };
				}
			)._runtimeBuilder;
			expect(runtimeBuilder.getToolSourceInfo("read")?.source).toBe("builtin");
			(session as unknown as { _baseToolsOverride?: Record<string, unknown> })._baseToolsOverride = {
				read: session.agent.state.tools[0],
			};
			await session.reload();
			expect(runtimeBuilder.getToolSourceInfo("read")?.source).toBe("sdk");
		} finally {
			await session.disposeAndWait();
		}
	});

	async function withAngleLifecycleFixture(
		run: (ctx: {
			root: string;
			model: NonNullable<ReturnType<ModelRegistry["find"]>>;
			disclosureTools: Array<{ name: string; description: string; parameters: ReturnType<typeof Type.Object> }>;
			angleAssistant: {
				role: "assistant";
				api: "openai-responses";
				provider: string;
				model: string;
				usage: {
					input: number;
					output: number;
					cacheRead: number;
					cacheWrite: number;
					totalTokens: number;
					cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
				};
			};
			appendSnapshot: (manager: SessionManager, requestId: string) => void;
			openAngleWake: (
				manager: SessionManager,
				deliveryId: string,
				content?: string,
			) => {
				wake: NonNullable<ReturnType<SessionManager["beginParentInputWake"]>>;
				endWake: () => void;
			};
			projectPlan: (manager: SessionManager) => ReturnType<ReturnType<typeof projectParentInputs>>;
			materialize: (manager: SessionManager) => Promise<ReturnType<typeof materializeProviderRequest>>;
		}) => Promise<void>,
	) {
		const root = mkdtempSync(join(tmpdir(), "pi-angle-reg-"));
		try {
			const authStorage = AuthStorage.inMemory();
			authStorage.setRuntimeApiKey("openai", "test-key");
			const modelRegistry = ModelRegistry.create(authStorage, join(root, "models.json"));
			const model = modelRegistry.find("openai", "gpt-4.1");
			if (!model) throw new Error("Missing fixture model");
			const pad = "x".repeat(2_000);
			const disclosureTools = [
				{
					name: "tool_search",
					description: "Search deferred tools",
					parameters: Type.Object({ query: Type.String() }),
				},
				...Array.from({ length: 10 }, (_, i) => ({
					name: `resident_${i}`,
					description: `Resident tool ${i} ${pad}`,
					parameters: Type.Object({ path: Type.String() }),
				})),
				{ name: "deferred_tool_a", description: `Deferred tool A ${pad}`, parameters: Type.Object({}) },
				{ name: "deferred_tool_b", description: `Deferred tool B ${pad}`, parameters: Type.Object({}) },
			];
			const angleAssistant = {
				role: "assistant" as const,
				api: "openai-responses" as const,
				provider: "openai",
				model: "gpt-4.1",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			const appendSnapshot = (manager: SessionManager, requestId: string) => {
				manager.appendRequestSnapshot({
					requestId,
					reason: "initial",
					api: model.api,
					provider: model.provider,
					modelId: model.id,
					effectiveConfigFingerprint: "cfg",
					systemFingerprint: "sys",
					toolsFingerprint: "tools",
					historyFingerprint: "hist",
					messageEntryIds: [],
				});
			};
			const openAngleWake = (manager: SessionManager, deliveryId: string, content = "[proactive-angle]") => {
				const anchorId = manager.appendCustomEntry("anchor", { ok: true });
				manager.appendParentInput(
					parentInputMessage(
						{
							deliveryId,
							payloadDigest: "a".repeat(64),
							origin: { sessionId: manager.getSessionId(), leafId: anchorId },
							mode: "turn",
						},
						{ customType: PROACTIVE_ANGLE_CUSTOM_TYPE, content, display: true, details: {} },
					),
				);
				const wake = manager.beginParentInputWake()!;
				const endWake = manager.activateParentInputWake(wake.wakeId);
				return { wake, endWake };
			};
			const projectPlan = async (manager: SessionManager) => {
				const msgs = manager.buildSessionContext().messages;
				return projectParentInputs(
					async (req) => ({ messages: req.messages }),
					manager,
					() => 1,
				)({
					messages: msgs,
					attempt: 0,
					sentPrefixCount: 0,
				});
			};
			const materialize = async (manager: SessionManager) => {
				const msgs = manager.buildSessionContext().messages;
				const plan = await projectPlan(manager);
				return materializeProviderRequest(
					{ messages: convertToLlm(msgs), tools: disclosureTools },
					undefined,
					model,
					toolActivationHistory(msgs, plan.excludeToolActivation),
				);
			};
			await run({
				root,
				model,
				disclosureTools,
				angleAssistant,
				appendSnapshot,
				openAngleWake,
				projectPlan,
				materialize,
			});
		} finally {
			await removeAngleRoot(root);
		}
	}

	it("keeps proactive-angle wake exclusions active across mid-wake compaction checkpoints", async () => {
		await withAngleLifecycleFixture(
			async ({ root, disclosureTools, angleAssistant, appendSnapshot, openAngleWake, projectPlan, materialize }) => {
				const manager = SessionManager.inMemory(ownerSessionStorageRoots(root), root);
				openAngleWake(manager, "angle-compact-1");
				const wakePlan1 = await projectPlan(manager);
				appendSnapshot(manager, "req-c1");
				manager.recordParentInputWakeRequest("req-c1", convertToLlm(wakePlan1.messages));
				const firstId = manager.appendMessage({
					...angleAssistant,
					content: [{ type: "toolCall" as const, id: "tc-c1", name: "deferred_tool_a", arguments: {} }],
					stopReason: "stop",
					timestamp: 1,
				});
				manager.appendProviderRequestTerminal("req-c1", "completed", firstId);
				manager.appendCompaction("Mid-wake compaction", firstId, 100);
				const wakePlan2 = await projectPlan(manager);
				appendSnapshot(manager, "req-c2");
				manager.recordParentInputWakeRequest("req-c2", convertToLlm(wakePlan2.messages));
				manager.appendMessage({
					...angleAssistant,
					content: [{ type: "toolCall" as const, id: "tc-c2", name: "deferred_tool_b", arguments: {} }],
					stopReason: "stop",
					timestamp: 2,
				});
				const materialized = await materialize(manager);
				expect(disclosureTools.some((t) => t.name === "deferred_tool_b")).toBe(true);
				expect(materialized.context.tools?.some((t) => t.name === "deferred_tool_a")).toBe(false);
				expect(materialized.context.tools?.some((t) => t.name === "deferred_tool_b")).toBe(false);
			},
		);
	});

	it("preserves ordinary owner tool activations during an interrupted proactive-angle wake", async () => {
		await withAngleLifecycleFixture(
			async ({
				root,
				model,
				disclosureTools,
				angleAssistant,
				appendSnapshot,
				openAngleWake,
				projectPlan,
				materialize,
			}) => {
				const manager = SessionManager.inMemory(ownerSessionStorageRoots(root), root);
				const { wake, endWake } = openAngleWake(manager, "angle-interrupt-1");
				const wakePlan1 = await projectPlan(manager);
				appendSnapshot(manager, "req-int-1");
				manager.recordParentInputWakeRequest("req-int-1", convertToLlm(wakePlan1.messages));
				manager.appendProviderRequestTerminal("req-int-1", "interrupted");
				endWake();

				manager.appendMessage({ role: "user", content: "Ordinary owner question", timestamp: 2 });
				appendSnapshot(manager, "req-owner-1");
				const ownToolCallId = manager.appendMessage({
					...angleAssistant,
					content: [{ type: "toolCall" as const, id: "tc-own", name: "deferred_tool_a", arguments: {} }],
					stopReason: "toolUse",
					timestamp: 3,
				});
				manager.appendProviderRequestTerminal("req-owner-1", "completed", ownToolCallId);
				manager.appendMessage({
					role: "toolResult",
					toolCallId: "tc-own",
					toolName: "deferred_tool_a",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: 4,
				});
				appendSnapshot(manager, "req-owner-2");
				const ownerDoneId = manager.appendMessage({
					...angleAssistant,
					content: [{ type: "text", text: "Owner answered." }],
					stopReason: "stop",
					timestamp: 5,
				});
				manager.appendProviderRequestTerminal("req-owner-2", "completed", ownerDoneId);

				const endResume = manager.activateParentInputWake(wake.wakeId);
				const wakePlan2 = await projectPlan(manager);
				appendSnapshot(manager, "req-int-2");
				manager.recordParentInputWakeRequest("req-int-2", convertToLlm(wakePlan2.messages));
				const angleDoneId = manager.appendMessage({
					...angleAssistant,
					content: [{ type: "toolCall" as const, id: "tc-ang", name: "deferred_tool_b", arguments: {} }],
					stopReason: "stop",
					timestamp: 6,
				});
				manager.appendProviderRequestTerminal("req-int-2", "completed", angleDoneId);
				endResume();
				manager.settleParentInputWake(wake.wakeId);

				const live = await materialize(manager);
				expect(live.context.tools?.some((t) => t.name === "deferred_tool_a")).toBe(true);
				expect(live.context.tools?.some((t) => t.name === "deferred_tool_b")).toBe(false);

				const keptId = manager.appendMessage({ role: "user", content: "Keep", timestamp: 7 });
				const details = compactionToolActivationDetails(
					manager.getBranch(),
					{ firstKeptEntryId: keptId, details: {} },
					{ model, tools: disclosureTools },
					manager.getSessionId(),
				);
				expect((details as { activatedTools?: string[] } | undefined)?.activatedTools).toEqual(["deferred_tool_a"]);
			},
		);
	});

	it("preserves settled proactive-angle exclusions across SessionManager.forkFrom", async () => {
		await withAngleLifecycleFixture(
			async ({
				root,
				model,
				disclosureTools,
				angleAssistant,
				appendSnapshot,
				openAngleWake,
				projectPlan,
				materialize,
			}) => {
				const roots = ownerSessionStorageRoots(root);
				const source = SessionManager.create(root, roots, root);
				const seedMsg = { role: "user" as const, content: "Seed session", timestamp: 0 };
				stampOwnerInput(seedMsg, "prompt:seed-settled" as OwnerInputId);
				source.appendMessage(seedMsg);
				const { wake, endWake } = openAngleWake(source, "angle-fork-1");
				const wakePlan = await projectPlan(source);
				appendSnapshot(source, "req-f1");
				source.recordParentInputWakeRequest("req-f1", convertToLlm(wakePlan.messages));
				const angleDoneId = source.appendMessage({
					...angleAssistant,
					content: [{ type: "toolCall" as const, id: "tc-fork", name: "deferred_tool_b", arguments: {} }],
					stopReason: "stop",
					timestamp: 1,
				});
				source.appendProviderRequestTerminal("req-f1", "completed", angleDoneId);
				endWake();
				source.settleParentInputWake(wake.wakeId);
				const keptId = source.appendMessage({ role: "user", content: "After fork", timestamp: 2 });

				const forked = SessionManager.forkFrom(source.getSessionFile()!, root, roots, root);
				expect(forked.getSessionId()).not.toBe(source.getSessionId());
				expect([...forked.getProactiveAngleWakeEntryIds()]).toEqual([
					...proactiveAngleWakeEntryIds(forked.getBranch(), forked.getSessionId()),
				]);
				expect(forked.getProactiveAngleWakeEntryIds().has(angleDoneId)).toBe(true);

				const live = await materialize(forked);
				expect(live.context.tools?.some((t) => t.name === "deferred_tool_b")).toBe(false);

				const details = compactionToolActivationDetails(
					forked.getBranch(),
					{ firstKeptEntryId: keptId, details: {} },
					{ model, tools: disclosureTools },
					forked.getSessionId(),
				);
				const activated = (details as { activatedTools?: string[] } | undefined)?.activatedTools ?? [];
				expect(activated).not.toContain("deferred_tool_b");

				const forkedMessages = forked.buildSessionContext().messages;
				const forkAngleIds = forked.getProactiveAngleWakeEntryIds();
				const sumReq = sessionLaneSummarizerRequest({
					compactionModel: model,
					sessionModel: model,
					systemPrompt: "Summarize.",
					tools: disclosureTools,
					messagesToSummarize: forkedMessages,
					liveMessages: forkedMessages,
					lastSent: undefined,
					textToolCallProtocol: undefined,
					sessionId: forked.getSessionId(),
					excludeToolActivation: (m) => {
						const id = forked.getMessageEntryId(m);
						return id !== undefined && forkAngleIds.has(id);
					},
				});
				expect(sumReq?.context.tools?.some((t) => t.name === "deferred_tool_b")).toBe(false);
			},
		);
	});

	it("preserves proactive-angle exclusions when wake and next-owner-turn note bindings share one request", async () => {
		await withAngleLifecycleFixture(
			async ({ root, model, disclosureTools, angleAssistant, appendSnapshot, openAngleWake, materialize }) => {
				const manager = SessionManager.inMemory(ownerSessionStorageRoots(root), root);
				const { wake, endWake } = openAngleWake(manager, "angle-mix-1");
				const noteAnchorId = manager.appendCustomEntry("note-anchor", { ok: true });
				manager.appendParentInput(
					parentInputMessage(
						{
							deliveryId: "note-mix-1",
							payloadDigest: "b".repeat(64),
							origin: { sessionId: manager.getSessionId(), leafId: noteAnchorId },
							mode: "next-owner-turn",
						},
						{ customType: "background-note", content: "Pending owner note body", display: true, details: {} },
					),
				);
				const ownerMsg = { role: "user" as const, content: "Mid-wake owner note check", timestamp: 1 };
				const ownerInputId = "prompt:mixed-owner" as OwnerInputId;
				stampOwnerInput(ownerMsg, ownerInputId);
				manager.appendMessage(ownerMsg);
				manager.authorizeParentNoteOwner(ownerInputId, 1);

				const plan = await projectParentInputs(
					async (req) => ({ messages: req.messages }),
					manager,
					() => 1,
				)({
					messages: manager.buildSessionContext().messages,
					attempt: 0,
					sentPrefixCount: 0,
				});
				appendSnapshot(manager, "req-mix-1");
				const llm = convertToLlm(plan.messages);
				manager.recordParentInputWakeRequest("req-mix-1", llm);
				expect(manager.recordParentNoteRequest("req-mix-1", plan.messages, llm)).toEqual(["note-mix-1"]);

				const answerId = manager.appendMessage({
					...angleAssistant,
					content: [{ type: "toolCall" as const, id: "tc-mix", name: "deferred_tool_b", arguments: {} }],
					stopReason: "stop",
					timestamp: 2,
				});
				manager.appendProviderRequestTerminal("req-mix-1", "completed", answerId);
				endWake();
				manager.settleParentInputWake(wake.wakeId);

				expect(manager.getProactiveAngleWakeEntryIds().has(answerId)).toBe(true);
				const live = await materialize(manager);
				expect(live.context.tools?.some((t) => t.name === "deferred_tool_b")).toBe(false);

				const keptId = manager.appendMessage({ role: "user", content: "After mixed wake", timestamp: 3 });
				const details = compactionToolActivationDetails(
					manager.getBranch(),
					{ firstKeptEntryId: keptId, details: {} },
					{ model, tools: disclosureTools },
					manager.getSessionId(),
				);
				const activated = (details as { activatedTools?: string[] } | undefined)?.activatedTools ?? [];
				expect(activated).not.toContain("deferred_tool_b");

				const liveMessages = manager.buildSessionContext().messages;
				const angleIds = manager.getProactiveAngleWakeEntryIds();
				const sumReq = sessionLaneSummarizerRequest({
					compactionModel: model,
					sessionModel: model,
					systemPrompt: "Summarize.",
					tools: disclosureTools,
					messagesToSummarize: liveMessages,
					liveMessages,
					lastSent: undefined,
					textToolCallProtocol: undefined,
					sessionId: manager.getSessionId(),
					excludeToolActivation: (m) => {
						const id = manager.getMessageEntryId(m);
						return id !== undefined && angleIds.has(id);
					},
				});
				expect(sumReq?.context.tools?.some((t) => t.name === "deferred_tool_b")).toBe(false);
			},
		);
	});

	it("cold-reopens and compacts a fork after an unfinished inherited wake and a new local wake", async () => {
		await withAngleLifecycleFixture(
			async ({
				root,
				model,
				disclosureTools,
				angleAssistant,
				appendSnapshot,
				openAngleWake,
				projectPlan,
				materialize,
			}) => {
				const roots = ownerSessionStorageRoots(root);
				const source = SessionManager.create(root, roots, root);
				const seedMsg = { role: "user" as const, content: "Seed session", timestamp: 0 };
				stampOwnerInput(seedMsg, "prompt:seed-unfinished" as OwnerInputId);
				source.appendMessage(seedMsg);
				const { endWake: endSourceWake } = openAngleWake(
					source,
					"angle-unfinished-src",
					"WITHHELD_INHERITED_ANGLE_BODY",
				);
				const srcPlan = await projectPlan(source);
				appendSnapshot(source, "req-src-1");
				source.recordParentInputWakeRequest("req-src-1", convertToLlm(srcPlan.messages));
				const abortedId = source.appendMessage({
					...angleAssistant,
					content: [{ type: "toolCall" as const, id: "tc-src-abort", name: "deferred_tool_b", arguments: {} }],
					stopReason: "aborted",
					timestamp: 1,
				});
				source.appendProviderRequestTerminal("req-src-1", "aborted", abortedId);
				endSourceWake();

				const forked = SessionManager.forkFrom(source.getSessionFile()!, root, roots, root);
				forked.appendMessage({ role: "user", content: "Owner turn in fork", timestamp: 2 });
				const preCompactionAudit = collectActiveContextAudit(forked.getBranch(), forked.getSessionId(), {
					activeWake: forked.getActiveParentInputWake(),
				});
				expect(JSON.stringify(preCompactionAudit.messages)).not.toContain("WITHHELD_INHERITED_ANGLE_BODY");
				expect(JSON.stringify(preCompactionAudit.rows)).not.toContain("WITHHELD_INHERITED_ANGLE_BODY");
				expect(JSON.stringify(preCompactionAudit.messages)).toContain("Owner turn in fork");
				expect(JSON.stringify(preCompactionAudit.rows)).toContain("Owner turn in fork");
				appendSnapshot(forked, "req-fork-own-1");
				const ownCallId = forked.appendMessage({
					...angleAssistant,
					content: [{ type: "toolCall" as const, id: "tc-fork-own", name: "deferred_tool_a", arguments: {} }],
					stopReason: "toolUse",
					timestamp: 3,
				});
				forked.appendProviderRequestTerminal("req-fork-own-1", "completed", ownCallId);
				forked.appendMessage({
					role: "toolResult",
					toolCallId: "tc-fork-own",
					toolName: "deferred_tool_a",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: 4,
				});
				appendSnapshot(forked, "req-fork-own-2");
				const ownDoneId = forked.appendMessage({
					...angleAssistant,
					content: [{ type: "text", text: "Owner done." }],
					stopReason: "stop",
					timestamp: 5,
				});
				forked.appendProviderRequestTerminal("req-fork-own-2", "completed", ownDoneId);

				const { wake: localWake, endWake: endLocalWake } = openAngleWake(forked, "angle-local-fork");
				const localPlan = await projectPlan(forked);
				appendSnapshot(forked, "req-fork-local-1");
				forked.recordParentInputWakeRequest("req-fork-local-1", convertToLlm(localPlan.messages));
				const localDoneId = forked.appendMessage({
					...angleAssistant,
					content: [{ type: "toolCall" as const, id: "tc-fork-local", name: "deferred_tool_b", arguments: {} }],
					stopReason: "stop",
					timestamp: 6,
				});
				forked.appendProviderRequestTerminal("req-fork-local-1", "completed", localDoneId);
				endLocalWake();
				forked.settleParentInputWake(localWake.wakeId);

				const keptId = forked.appendMessage({ role: "user", content: "Fork checkpoint kept", timestamp: 7 });
				const details = compactionToolActivationDetails(
					forked.getBranch(),
					{ firstKeptEntryId: keptId, details: {} },
					{ model, tools: disclosureTools },
					forked.getSessionId(),
				);
				expect((details as { activatedTools?: string[] } | undefined)?.activatedTools).toEqual(["deferred_tool_a"]);
				forked.appendCompaction("Fork compaction", keptId, 100, details);
				const forkedAudit = collectActiveContextAudit(forked.getBranch(), forked.getSessionId(), {
					activeWake: forked.getActiveParentInputWake(),
				});
				expect(forkedAudit.messages.length).toBeGreaterThan(0);
				expect(JSON.stringify(forkedAudit.messages)).not.toContain("WITHHELD_INHERITED_ANGLE_BODY");
				expect(JSON.stringify(forkedAudit.rows)).not.toContain("WITHHELD_INHERITED_ANGLE_BODY");
				expect(JSON.stringify(forkedAudit.messages)).toContain("Fork checkpoint kept");
				expect(JSON.stringify(forkedAudit.rows)).toContain("Fork checkpoint kept");

				const reopened = SessionManager.open(forked.getSessionFile()!, roots, root);
				const rebuilt = reopened.buildSessionContext();
				expect(rebuilt.messages.length).toBeGreaterThan(0);
				expect(reopened.getProactiveAngleWakeEntryIds().has(abortedId)).toBe(true);
				expect(reopened.getProactiveAngleWakeEntryIds().has(localDoneId)).toBe(true);
				const reopenedAudit = collectActiveContextAudit(reopened.getBranch(), reopened.getSessionId(), {
					activeWake: reopened.getActiveParentInputWake(),
				});
				expect(reopenedAudit.messages.length).toBeGreaterThan(0);
				expect(JSON.stringify(reopenedAudit.messages)).not.toContain("WITHHELD_INHERITED_ANGLE_BODY");
				expect(JSON.stringify(reopenedAudit.rows)).not.toContain("WITHHELD_INHERITED_ANGLE_BODY");
				expect(JSON.stringify(reopenedAudit.messages)).toContain("Fork checkpoint kept");
				expect(JSON.stringify(reopenedAudit.rows)).toContain("Fork checkpoint kept");

				const reopenedDetails = compactionToolActivationDetails(
					reopened.getBranch(),
					{ firstKeptEntryId: keptId, details: {} },
					{ model, tools: disclosureTools },
					reopened.getSessionId(),
				);
				expect((reopenedDetails as { activatedTools?: string[] } | undefined)?.activatedTools).toEqual([
					"deferred_tool_a",
				]);

				const live = await materialize(reopened);
				expect(live.context.tools?.some((t) => t.name === "deferred_tool_a")).toBe(true);
				expect(live.context.tools?.some((t) => t.name === "deferred_tool_b")).toBe(false);
			},
		);
	});

	it("filters collectActiveContextAudit by activeWake.window on resumed regular detached wakes", async () => {
		await withAngleLifecycleFixture(async ({ root, angleAssistant, appendSnapshot, projectPlan }) => {
			const manager = SessionManager.inMemory(ownerSessionStorageRoots(root), root);
			manager.appendMessage({ role: "user", content: "Seed owner message", timestamp: 0 });
			const anchorId = manager.appendCustomEntry("anchor", { ok: true });
			manager.appendParentInput(
				parentInputMessage(
					{
						deliveryId: "reg-wake-1",
						payloadDigest: "c".repeat(64),
						origin: { sessionId: manager.getSessionId(), leafId: anchorId },
						mode: "turn",
					},
					{ customType: "host-event-wake", content: "ADMITTED_REGULAR_WAKE_BODY", display: true, details: {} },
				),
			);
			const wake = manager.beginParentInputWake()!;
			const endWake = manager.activateParentInputWake(wake.wakeId);
			const wakePlan = await projectPlan(manager);
			appendSnapshot(manager, "req-reg-1");
			manager.recordParentInputWakeRequest("req-reg-1", convertToLlm(wakePlan.messages));
			manager.appendProviderRequestTerminal("req-reg-1", "interrupted");
			endWake();

			manager.appendMessage({ role: "user", content: "EXCLUDED_INTERVENING_OWNER_TEXT", timestamp: 2 });
			appendSnapshot(manager, "req-reg-own-1");
			const ownToolId = manager.appendMessage({
				...angleAssistant,
				content: [{ type: "toolCall" as const, id: "tc-reg-own", name: "deferred_tool_a", arguments: {} }],
				stopReason: "toolUse",
				timestamp: 3,
			});
			manager.appendProviderRequestTerminal("req-reg-own-1", "completed", ownToolId);
			manager.appendMessage({
				role: "toolResult",
				toolCallId: "tc-reg-own",
				toolName: "deferred_tool_a",
				content: [{ type: "text", text: "EXCLUDED_INTERVENING_TOOL_RESULT" }],
				isError: false,
				timestamp: 4,
			});
			appendSnapshot(manager, "req-reg-own-2");
			const ownDoneId = manager.appendMessage({
				...angleAssistant,
				content: [{ type: "text", text: "Owner answered in gap." }],
				stopReason: "stop",
				timestamp: 5,
			});
			manager.appendProviderRequestTerminal("req-reg-own-2", "completed", ownDoneId);

			const endResume = manager.activateParentInputWake(wake.wakeId);
			const activeAudit = collectActiveContextAudit(manager.getBranch(), manager.getSessionId(), {
				activeWake: manager.getActiveParentInputWake(),
			});
			expect(JSON.stringify(activeAudit.messages)).not.toContain("EXCLUDED_INTERVENING_OWNER_TEXT");
			expect(JSON.stringify(activeAudit.rows)).not.toContain("EXCLUDED_INTERVENING_OWNER_TEXT");
			expect(JSON.stringify(activeAudit.messages)).not.toContain("EXCLUDED_INTERVENING_TOOL_RESULT");
			expect(JSON.stringify(activeAudit.rows)).not.toContain("EXCLUDED_INTERVENING_TOOL_RESULT");
			expect(JSON.stringify(activeAudit.messages)).toContain("ADMITTED_REGULAR_WAKE_BODY");
			expect(JSON.stringify(activeAudit.rows)).toContain("ADMITTED_REGULAR_WAKE_BODY");

			endResume();
			const ordinaryAudit = collectActiveContextAudit(manager.getBranch(), manager.getSessionId());
			expect(JSON.stringify(ordinaryAudit.messages)).toContain("EXCLUDED_INTERVENING_OWNER_TEXT");
			expect(JSON.stringify(ordinaryAudit.rows)).toContain("EXCLUDED_INTERVENING_OWNER_TEXT");
			expect(JSON.stringify(ordinaryAudit.messages)).not.toContain("ADMITTED_REGULAR_WAKE_BODY");
			expect(JSON.stringify(ordinaryAudit.rows)).not.toContain("ADMITTED_REGULAR_WAKE_BODY");
		});
	});

	it("omits excludeFromContext bashExecution rows from collectActiveContextAudit and context_audit", async () => {
		await withAngleLifecycleFixture(async ({ root }) => {
			const manager = SessionManager.inMemory(ownerSessionStorageRoots(root), root);
			manager.appendMessage({
				role: "bashExecution",
				command: "echo secret",
				output: "EXCLUDED_DOUBLE_BANG_SECRET_OUTPUT",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				excludeFromContext: true,
				timestamp: 1,
			});
			manager.appendMessage({
				role: "bashExecution",
				command: "echo visible",
				output: "INCLUDED_SINGLE_BANG_CONTROL_OUTPUT",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				excludeFromContext: false,
				timestamp: 2,
			});

			const directAudit = collectActiveContextAudit(manager.getBranch(), manager.getSessionId());
			expect(JSON.stringify(directAudit.messages)).not.toContain("EXCLUDED_DOUBLE_BANG_SECRET_OUTPUT");
			expect(JSON.stringify(directAudit.rows)).not.toContain("EXCLUDED_DOUBLE_BANG_SECRET_OUTPUT");
			expect(JSON.stringify(directAudit.messages)).toContain("INCLUDED_SINGLE_BANG_CONTROL_OUTPUT");
			expect(JSON.stringify(directAudit.rows)).toContain("INCLUDED_SINGLE_BANG_CONTROL_OUTPUT");

			const contextAuditTool = createCoreDiagnosticsToolDefinitions(
				() => [],
				() => [],
			).find((tool) => tool.name === "context_audit")!;
			const result = await contextAuditTool.execute("tc-context-audit", {}, undefined, undefined, {
				sessionManager: manager,
				getContextUsage: () => undefined,
				getSystemPrompt: () => "",
			} as unknown as Parameters<typeof contextAuditTool.execute>[4]);
			const contentText = JSON.stringify(result.content);
			const detailsRowsText = JSON.stringify((result.details as { rows?: unknown } | undefined)?.rows ?? []);
			expect(contentText).not.toContain("EXCLUDED_DOUBLE_BANG_SECRET_OUTPUT");
			expect(detailsRowsText).not.toContain("EXCLUDED_DOUBLE_BANG_SECRET_OUTPUT");
			expect(contentText).toContain("INCLUDED_SINGLE_BANG_CONTROL_OUTPUT");
			expect(detailsRowsText).toContain("INCLUDED_SINGLE_BANG_CONTROL_OUTPUT");
		});
	});

	it("excludes excludeFromContext bashExecution rows from path aliasing, legend, and provider wire", async () => {
		await withAngleLifecycleFixture(async ({ root, model }) => {
			const excludedRelPath = "src/packages/feature/deep/module-name/excluded-only-path.ts";
			const includedRelPath = "src/packages/feature/deep/module-name/included-control-path.ts";
			for (const relPath of [excludedRelPath, includedRelPath]) {
				const abs = join(root, relPath);
				mkdirSync(dirname(abs), { recursive: true });
				writeFileSync(abs, "export {};\n");
			}
			const pathAliases = new PathAliasRuntime(
				() => root,
				() => join(root, "aliases.sqlite"),
				() => 1,
			);
			try {
				const controller = new ProviderRequestContextController({
					applyContextGc: (history) => applyContextGc(history, { enabled: false }),
					applyPathAliases: (history) => pathAliases.sync(history),
					getEdgeGrants: () => [],
				});
				const excludedBash = {
					role: "bashExecution" as const,
					command: `cat ${excludedRelPath}`,
					output: `Read ${excludedRelPath} and ${excludedRelPath} and ${excludedRelPath}`,
					exitCode: 0,
					cancelled: false,
					truncated: false,
					excludeFromContext: true,
					timestamp: 1,
				};
				const includedBash = {
					role: "bashExecution" as const,
					command: `cat ${includedRelPath}`,
					output: `Read ${includedRelPath} and ${includedRelPath} and ${includedRelPath}`,
					exitCode: 0,
					cancelled: false,
					truncated: false,
					excludeFromContext: false,
					timestamp: 2,
				};
				const messages = [excludedBash, includedBash];
				const planned = await controller.plan(messages, 0);
				expect(planned.messages[0]).toBe(excludedBash);
				// Fail-closed prior to commit(): newly minted aliases stay invisible to tool argument expansion until commit runs.
				expect(pathAliases.peekTable().entries).toHaveLength(0);

				let dispatched: Context | undefined;
				const config: AgentLoopConfig = {
					model,
					convertToLlm,
					planContext: (request) => controller.plan(request.messages, request.sentPrefixCount ?? 0),
				};
				const req = await startPlannedAgentProviderRequestWithId(
					{ systemPrompt: "", messages, tools: [] },
					config,
					undefined,
					(_, context) => {
						dispatched = context;
						const stream = new AssistantMessageEventStream();
						stream.push({
							type: "done",
							reason: "stop",
							message: {
								role: "assistant",
								api: model.api,
								provider: model.provider,
								model: model.id,
								content: [],
								stopReason: "stop",
								usage: createEmptyUsage(),
								timestamp: 3,
							},
						});
						return stream;
					},
				);
				await req.stream.result();

				const tableEntries = pathAliases.peekTable().entries;
				expect(tableEntries.some((entry) => entry.path.includes("excluded-only-path.ts"))).toBe(false);
				const includedEntry = tableEntries.find((entry) => entry.path.includes("included-control-path.ts"));
				expect(includedEntry).toBeDefined();

				const wireMessages = dispatched?.messages ?? [];
				const wireTexts = wireMessages.map((msg) => JSON.stringify(msg));
				const wireText = JSON.stringify(wireMessages);
				expect(wireText).not.toContain("excluded-only-path.ts");
				expect(
					wireTexts.some(
						(text) =>
							text.includes("PATH ALIASES +1") && text.includes(`${includedEntry!.id}=${includedEntry!.path}`),
					),
				).toBe(true);
				expect(
					wireTexts.some((text) => text.includes(includedEntry!.id) && !text.includes("PATH ALIASES +1")),
				).toBe(true);
			} finally {
				pathAliases.close();
			}
		});
	});

	it("sanitizes retained contaminated v0.105.19 path_alias_legend records across all readers without mutating history", async () => {
		await withAngleLifecycleFixture(async ({ root, model, angleAssistant }) => {
			const excludedRelPath = "src/excluded-only-path.ts";
			const includedRelPath = "src/included-control-path.ts";
			for (const relPath of [excludedRelPath, includedRelPath]) {
				const abs = join(root, relPath);
				mkdirSync(dirname(abs), { recursive: true });
				writeFileSync(abs, "export {};\n");
			}
			const pathAliases = new PathAliasRuntime(
				() => root,
				() => join(root, "aliases.sqlite"),
				() => 1,
			);
			try {
				let useLegacyPassthrough = true;
				const controller = new ProviderRequestContextController({
					applyContextGc: (history) => applyContextGc(history, { enabled: false }),
					applyPathAliases: (history) =>
						useLegacyPassthrough ? { messages: history } : pathAliases.sync(history, true),
					getEdgeGrants: () => [],
				});
				const projectionOwner = {};
				const send = async (messages: ReturnType<typeof createVersionedMessageHistory>) => {
					let dispatched: Context | undefined;
					const config: AgentLoopConfig = {
						model,
						providerAccountKey: "test-account",
						providerMessageProjectionOwner: projectionOwner,
						convertToLlm,
						planContext: (request) => controller.plan(request.messages, request.sentPrefixCount ?? 0),
					};
					const req = await startPlannedAgentProviderRequestWithId(
						{ systemPrompt: "", messages, tools: [] },
						config,
						undefined,
						(_, context) => {
							dispatched = context;
							const stream = new AssistantMessageEventStream();
							stream.push({
								type: "done",
								reason: "stop",
								message: {
									...angleAssistant,
									content: [],
									stopReason: "stop",
									timestamp: 99,
								},
							});
							return stream;
						},
					);
					await req.stream.result();
					return dispatched!;
				};

				// 1. Clean v0.105.20+ append keeps oldRowsRead === 0.
				useLegacyPassthrough = false;
				const cleanRecord: PathAliasLegendRecord = {
					v: COMMS_RECORD_VERSION,
					k: "path_alias_legend",
					paused: false,
					excludesLocalShell: true,
					entries: [{ id: "p/inc", path: includedRelPath }],
				};
				const cleanLegend = immutableHistoryMessage(
					createCustomMessage(
						PATH_ALIAS_LEGEND_CUSTOM_TYPE,
						renderPathAliasLegend(cleanRecord),
						false,
						{ cumulative: true, record: cleanRecord },
						"1970-01-01T00:00:00.001Z",
					),
				)!;
				const cleanUser = immutableHistoryMessage({ role: "user", content: "Clean base", timestamp: 0 })!;
				const cleanHistory = createVersionedMessageHistory([cleanUser, cleanLegend]);
				await send(cleanHistory);
				cleanHistory.push(immutableHistoryMessage({ role: "user", content: "Clean append", timestamp: 1 })!);
				const cleanWork = observeHistoryWork(cleanHistory);
				await send(cleanHistory);
				expect(cleanWork.oldRowsRead).toBe(0);

				// 2. Alias-enabled foreground: mixed v0.105.19 legend (p/excl + p/inc) with assistant echo "Check p/excl".
				const preLegendCustom = immutableHistoryMessage(
					createCustomMessage("goal_state", "Prior goal state.", false, undefined, "1970-01-01T00:00:00.000Z"),
				)!;
				const oldAssistant = immutableHistoryMessage({
					...angleAssistant,
					content: [{ type: "text", text: "Check p/excl" }],
					stopReason: "stop",
					timestamp: 1,
				})!;
				const excludedBashObj = {
					role: "bashExecution" as const,
					command: `cat ${excludedRelPath}`,
					output: `Read ${excludedRelPath}`,
					exitCode: 0,
					cancelled: false,
					truncated: false,
					excludeFromContext: true,
					timestamp: 2,
				};
				const excludedBash = immutableHistoryMessage(excludedBashObj)!;
				const includedBashObj = {
					role: "bashExecution" as const,
					command: "git status",
					output: `modified: ${includedRelPath}`,
					exitCode: 0,
					cancelled: false,
					truncated: false,
					excludeFromContext: false,
					timestamp: 3,
				};
				const includedBash = immutableHistoryMessage(includedBashObj)!;
				const mixedRecord: PathAliasLegendRecord = {
					v: COMMS_RECORD_VERSION,
					k: "path_alias_legend",
					paused: false,
					entries: [
						{ id: "p/excl", path: excludedRelPath },
						{ id: "p/inc", path: includedRelPath },
					],
				};
				const mixedLegend = immutableHistoryMessage(
					createCustomMessage(
						PATH_ALIAS_LEGEND_CUSTOM_TYPE,
						renderPathAliasLegend(mixedRecord),
						false,
						{ cumulative: true, record: mixedRecord },
						"1970-01-01T00:00:00.004Z",
					),
				)!;
				const historyA = createVersionedMessageHistory([
					preLegendCustom,
					oldAssistant,
					excludedBash,
					includedBash,
					mixedLegend,
				]);
				useLegacyPassthrough = true;
				const preUpgrade = await send(historyA);
				expect(JSON.stringify(preUpgrade.messages)).toContain("p/excl=");

				useLegacyPassthrough = false;
				const upgradedTurn1 = await send(historyA);
				expect(JSON.stringify(historyA)).toContain(excludedRelPath);
				expect(JSON.stringify(historyA)).toContain("p/excl=");
				const wireA1 = JSON.stringify(upgradedTurn1.messages);
				expect(wireA1).not.toContain(excludedRelPath);
				expect(wireA1).not.toContain("p/excl=");
				expect(wireA1).toContain(`p/inc=${includedRelPath}`);
				expect(upgradedTurn1.messages[0]).toBe(preUpgrade.messages[0]);
				expect(upgradedTurn1.messages[3]).not.toBe(preUpgrade.messages[3]);

				historyA.push(immutableHistoryMessage({ role: "user", content: "Follow-up after upgrade", timestamp: 5 })!);
				const sanitizedWork = observeHistoryWork(historyA);
				const upgradedTurn2 = await send(historyA);
				expect(sanitizedWork.oldRowsRead).toBe(0);
				expect(upgradedTurn2.messages[3]).toBe(upgradedTurn1.messages[3]);

				const standaloneSanitizer = new LegacyPathAliasLegendSanitizer();
				standaloneSanitizer.sanitize(historyA, root);
				historyA.push(immutableHistoryMessage({ role: "user", content: "Second follow-up", timestamp: 6 })!);
				const directSanitizeWork = observeHistoryWork(historyA);
				standaloneSanitizer.sanitize(historyA, root);
				expect(directSanitizeWork.oldRowsRead).toBe(0);
				expect(directSanitizeWork.copiedRows).toBeLessThanOrEqual(2);

				// Unsupported retained legacy legend session keeps O(1) oldRowsRead === 0 and copiedRows <= 2 across warm PathAliasRuntime.sync() append.
				const legacyDirectHistory = createVersionedMessageHistory([
					preLegendCustom,
					oldAssistant,
					excludedBash,
					includedBash,
					mixedLegend,
					immutableHistoryMessage({ role: "user", content: "Extra filler 1", timestamp: 5 })!,
				]);
				pathAliases.sync(legacyDirectHistory, true);
				legacyDirectHistory.push(
					immutableHistoryMessage({ role: "user", content: "Extra filler 2 after sync", timestamp: 6 })!,
				);
				const legacyDirectWork = observeHistoryWork(legacyDirectHistory);
				pathAliases.sync(legacyDirectHistory, true);
				expect(legacyDirectWork.oldRowsRead).toBe(0);
				expect(legacyDirectWork.copiedRows).toBeLessThanOrEqual(2);

				const exclOnlyRecord: PathAliasLegendRecord = {
					v: COMMS_RECORD_VERSION,
					k: "path_alias_legend",
					paused: false,
					entries: [{ id: "p/excl", path: excludedRelPath }],
				};
				const exclOnlyLegend = immutableHistoryMessage(
					createCustomMessage(
						PATH_ALIAS_LEGEND_CUSTOM_TYPE,
						renderPathAliasLegend(exclOnlyRecord),
						false,
						{ cumulative: true, record: exclOnlyRecord },
						"1970-01-01T00:00:00.006Z",
					),
				)!;
				const historyB = createVersionedMessageHistory([
					preLegendCustom,
					oldAssistant,
					excludedBash,
					exclOnlyLegend,
				]);
				const upgradedB = await send(historyB);
				expect(JSON.stringify(historyB)).toContain("p/excl=");
				const wireB = JSON.stringify(upgradedB.messages);
				expect(wireB).not.toContain(excludedRelPath);
				expect(wireB).not.toContain("p/excl=");
				expect(wireB).not.toContain("PATH ALIASES");
				expect(upgradedB.messages).toHaveLength(2);

				// 3. Constrained tier (isPathAliasingEnabled: () => false) sanitizes without opening SQLite alias DB.
				const constrainedAgentDir = join(root, "constrained-agent");
				const constrainedManager = SessionManager.inMemory(ownerSessionStorageRoots(root), root);
				const constrainedRegistry = ModelRegistry.inMemory(AuthStorage.inMemory());
				const pipeline = new ContextPipeline({
					getTurnIndex: () => 1,
					getSessionManager: () => constrainedManager,
					getSettingsManager: () => SettingsManager.inMemory({}),
					getModelRegistry: () => constrainedRegistry,
					getModel: () => model,
					getAgentDir: () => constrainedAgentDir,
					getCwd: () => root,
					getActiveToolNames: () => [],
					isDisposed: () => false,
					isPathAliasingEnabled: () => false,
					getMemoryManager: () => ({ getContextMarkers: () => [] }),
					addSpawnedUsage: () => undefined,
					runIsolatedCompletion: async () => {
						throw new Error("Unused");
					},
				});
				try {
					const constrainedA = pipeline.applyPathAliases(historyA);
					const constrainedAStr = JSON.stringify(constrainedA.messages);
					expect(constrainedAStr).not.toContain("p/excl=");
					expect(constrainedAStr).toContain(`p/inc=${includedRelPath}`);
					const constrainedB = pipeline.applyPathAliases(historyB);
					expect(constrainedB.messages.some(isSuppressedPathAliasLegend)).toBe(true);
					expect(convertToLlm(constrainedB.messages)).toHaveLength(2);
					expect(
						existsSync(getContextStoreDir(constrainedAgentDir, "index", constrainedManager.getSessionId())),
					).toBe(false);
				} finally {
					pipeline.releaseContextStorageOnDispose();
				}

				// 4. Compaction summarizer (sessionLaneSummarizerRequest) & branch summary (prepareBranchEntries -> convertToLlm).
				const sumA = sessionLaneSummarizerRequest({
					compactionModel: model,
					sessionModel: model,
					systemPrompt: "Summarize.",
					tools: [],
					messagesToSummarize: [mixedLegend],
					liveMessages: historyA,
					lastSent: undefined,
					textToolCallProtocol: undefined,
					sessionId: "upgrade-sum-a",
				});
				const sumAStr = JSON.stringify(sumA?.context.messages ?? []);
				expect(sumAStr).not.toContain(excludedRelPath);
				expect(sumAStr).not.toContain("p/excl=");
				expect(sumAStr).toContain(`p/inc=${includedRelPath}`);

				const sumB = sessionLaneSummarizerRequest({
					compactionModel: model,
					sessionModel: model,
					systemPrompt: "Summarize.",
					tools: [],
					messagesToSummarize: [exclOnlyLegend],
					liveMessages: historyB,
					lastSent: undefined,
					textToolCallProtocol: undefined,
					sessionId: "upgrade-sum-b",
				});
				const sumBStr = JSON.stringify(sumB?.context.messages ?? []);
				expect(sumBStr).not.toContain(excludedRelPath);
				expect(sumBStr).not.toContain("p/excl=");
				expect(sumBStr).not.toContain("PATH ALIASES");

				const branchMgr = SessionManager.inMemory(ownerSessionStorageRoots(root), root);
				branchMgr.appendCustomMessageEntry("goal_state", "Prior goal state.", false, undefined);
				branchMgr.appendMessage(excludedBashObj);
				branchMgr.appendMessage(includedBashObj);
				branchMgr.appendCustomMessageEntry(
					PATH_ALIAS_LEGEND_CUSTOM_TYPE,
					renderPathAliasLegend(mixedRecord),
					false,
					{ cumulative: true, record: mixedRecord },
				);
				const branchPrep = prepareBranchEntries(branchMgr.getBranch());
				const branchWire = JSON.stringify(convertToLlm(branchPrep.messages));
				expect(branchWire).not.toContain(excludedRelPath);
				expect(branchWire).not.toContain("p/excl=");
				expect(branchWire).toContain(`p/inc=${includedRelPath}`);

				// 5. context_audit (collectActiveContextAudit + tool execute) omits excluded-only-path.ts & keeps control path.
				branchMgr.appendCustomMessageEntry(
					PATH_ALIAS_LEGEND_CUSTOM_TYPE,
					renderPathAliasLegend(exclOnlyRecord),
					false,
					{ cumulative: true, record: exclOnlyRecord },
				);
				const directAudit = collectActiveContextAudit(branchMgr.getBranch(), branchMgr.getSessionId());
				const directAuditStr = JSON.stringify(directAudit);
				expect(directAuditStr).not.toContain(excludedRelPath);
				expect(directAuditStr).not.toContain("p/excl=");
				expect(directAuditStr).toContain(includedRelPath);

				const contextAuditTool = createCoreDiagnosticsToolDefinitions(
					() => [],
					() => [],
				).find((tool) => tool.name === "context_audit")!;
				const auditRes = await contextAuditTool.execute("tc-upgrade-audit", {}, undefined, undefined, {
					sessionManager: branchMgr,
					getContextUsage: () => undefined,
					getSystemPrompt: () => "",
				} as unknown as Parameters<typeof contextAuditTool.execute>[4]);
				const auditContentStr = JSON.stringify(auditRes.content);
				const auditRowsStr = JSON.stringify((auditRes.details as { rows?: unknown } | undefined)?.rows ?? []);
				expect(auditContentStr).not.toContain(excludedRelPath);
				expect(auditContentStr).not.toContain("p/excl=");
				expect(auditRowsStr).not.toContain(excludedRelPath);
				expect(auditRowsStr).not.toContain("p/excl=");
				expect(auditContentStr).toContain(includedRelPath);
				expect(auditRowsStr).toContain(includedRelPath);

				// 6. Populated pre-v0.105.20 SQLite DB (no excludes_local_shell meta) never re-issues p/excl under delta or frame.
				const longExclPath = "src/packages/feature/deep/module-name/excluded-only-path.ts";
				const longInclPath = "src/packages/feature/deep/module-name/included-control-path.ts";
				for (const relPath of [longExclPath, longInclPath]) {
					const abs = join(root, relPath);
					mkdirSync(dirname(abs), { recursive: true });
					writeFileSync(abs, "export {};\n");
				}
				const legacyDbPath = join(root, "legacy-runtime.sqlite");
				const legacyRows = [
					{ fullPath: join(root, longExclPath), aliasId: "p/excl", createdAtTurn: 1 },
					{ fullPath: join(root, longInclPath), aliasId: "p/inc", createdAtTurn: 1 },
				];
				seedLegacyAliases(legacyDbPath, legacyRows);

				const legacyRuntime = new PathAliasRuntime(
					() => root,
					() => legacyDbPath,
					() => 2,
				);
				try {
					const legacySync = legacyRuntime.sync(
						[
							preLegendCustom,
							oldAssistant,
							{ ...excludedBashObj, command: `cat ${longExclPath}`, output: `Read ${longExclPath}` },
							{ ...includedBashObj, command: "git status", output: `modified: ${longInclPath}` },
							createCustomMessage(
								PATH_ALIAS_LEGEND_CUSTOM_TYPE,
								renderPathAliasLegend({
									v: COMMS_RECORD_VERSION,
									k: "path_alias_legend",
									paused: false,
									entries: [
										{ id: "p/excl", path: longExclPath },
										{ id: "p/inc", path: longInclPath },
									],
								}),
								false,
								{
									cumulative: true,
									record: {
										v: COMMS_RECORD_VERSION,
										k: "path_alias_legend",
										paused: false,
										entries: [
											{ id: "p/excl", path: longExclPath },
											{ id: "p/inc", path: longInclPath },
										],
									},
								},
								"1970-01-01T00:00:00.004Z",
							),
						],
						true,
					);
					const legacyDelta = legacySync.legendFor?.([], []);
					expect(legacyDelta?.entries.some((entry) => entry.id === "p/excl")).not.toBe(true);
					const legacyFrame = legacySync.frameLegend?.(["Check p/excl", "Open p/inc"]);
					expect(JSON.stringify(legacyFrame ?? "")).not.toContain("p/excl");
					expect(JSON.stringify(legacyFrame ?? "")).toContain(`p/inc=${longInclPath}`);
					expect(expandParams(legacyRuntime.peekTable(), { command: "Open p/inc" }, true)).toEqual({
						command: "Open p/inc",
					});
					legacySync.commitTable?.();
					expect(expandParams(legacyRuntime.peekTable(), { command: "Open p/inc" }, true)).toEqual({
						command: `Open ${join(root, longInclPath)}`,
					});
					expect(expandParams(legacyRuntime.peekTable(), { command: "Open p/excl" }, true)).toEqual({
						command: "Open p/excl",
					});
					expect(expandText(legacyRuntime.peekTable(), "Open p/inc", false)).toBe(`Open ${longInclPath}`);
				} finally {
					legacyRuntime.close();
				}

				// 7. Compaction structured request omits withheld parent notes from literal evidence.
				const hiddenParentNote = immutableHistoryMessage(
					parentInputMessage(
						{
							deliveryId: "withheld-note-1",
							payloadDigest: "d".repeat(64),
							origin: { sessionId: "s1", leafId: "a1" },
							mode: "next-owner-turn",
						},
						{
							customType: "background-note",
							content: `Private note reading ${excludedRelPath}`,
							display: true,
							details: {},
						},
					),
				)!;
				const hiddenRequest = {
					compactionModel: model,
					sessionModel: model,
					systemPrompt: "Summarize.",
					tools: [],
					messagesToSummarize: [exclOnlyLegend],
					liveMessages: [preLegendCustom, hiddenParentNote, exclOnlyLegend],
					lastSent: undefined,
					textToolCallProtocol: undefined,
					sessionId: "upgrade-hidden-note",
					hiddenParentDeliveryIds: new Set(["withheld-note-1"]),
				};
				const sumHidden = sessionLaneSummarizerRequest(hiddenRequest);
				const sumHiddenStr = JSON.stringify(sumHidden?.context.messages ?? []);
				expect(sumHiddenStr).not.toContain(excludedRelPath);
				expect(sumHiddenStr).not.toContain("p/excl=");

				const ordinaryEvidenceMsg = immutableHistoryMessage({
					role: "user",
					content: `Admitted user check for ${excludedRelPath}`,
					timestamp: 8,
				})!;
				const sumAdmitted = sessionLaneSummarizerRequest({
					...hiddenRequest,
					liveMessages: [preLegendCustom, hiddenParentNote, ordinaryEvidenceMsg, exclOnlyLegend],
				});
				const admittedPrefix = [preLegendCustom, ordinaryEvidenceMsg];
				const cached = sessionLaneSummarizerRequest({
					compactionModel: model,
					sessionModel: model,
					systemPrompt: "Summarize.",
					tools: [],
					messagesToSummarize: [exclOnlyLegend],
					liveMessages: [...admittedPrefix, exclOnlyLegend],
					lastSent: {
						model,
						sourceMessages: admittedPrefix,
						context: { systemPrompt: "Summarize.", tools: [], messages: convertToLlm(admittedPrefix) },
					},
					textToolCallProtocol: undefined,
					sessionId: "upgrade-admitted-evidence",
				});
				const admittedAlias = `p/excl=${excludedRelPath}`;
				expect(JSON.stringify(sumAdmitted?.context.messages ?? [])).toContain(admittedAlias);
				expect(JSON.stringify(cached?.sentContext?.messages.at(-1) ?? [])).toContain(admittedAlias);
				expect(convertToLlm([exclOnlyLegend])).toEqual([]);

				// 8. Clean modern session with actual path rewrite preserves oldRowsRead === 0 on append and copiedRows <= 2 in sync().
				const rewriteTarget = "src/packages/feature/deep/module-name/rewrite-control-path.ts";
				const rewriteAbs = join(root, rewriteTarget);
				mkdirSync(dirname(rewriteAbs), { recursive: true });
				writeFileSync(rewriteAbs, "export {};\n");
				const rewriteBash = immutableHistoryMessage({
					role: "bashExecution",
					command: `cat ${rewriteTarget}`,
					output: `Read ${rewriteTarget} and ${rewriteTarget} and ${rewriteTarget}`,
					exitCode: 0,
					cancelled: false,
					truncated: false,
					excludeFromContext: false,
					timestamp: 9,
				})!;
				const rewriteHistory = createVersionedMessageHistory([
					cleanUser,
					immutableHistoryMessage({ role: "user", content: "Clean context pad 1", timestamp: 91 })!,
					immutableHistoryMessage({ role: "user", content: "Clean context pad 2", timestamp: 92 })!,
					immutableHistoryMessage({ role: "user", content: "Clean context pad 3", timestamp: 93 })!,
					immutableHistoryMessage({ role: "user", content: "Clean context pad 4", timestamp: 94 })!,
					rewriteBash,
				]);
				const firstRewriteWire = await send(rewriteHistory);
				expect(JSON.stringify(firstRewriteWire.messages)).toContain(rewriteTarget);
				expect(rewriteHistory.at(-1)).toMatchObject({ role: "custom", customType: PATH_ALIAS_LEGEND_CUSTOM_TYPE });
				rewriteHistory.push(
					immutableHistoryMessage({ role: "user", content: "Clean rewrite append", timestamp: 10 })!,
				);
				const rewriteWork = observeHistoryWork(rewriteHistory);
				const appendedWire = await send(rewriteHistory);
				expect(rewriteWork.oldRowsRead).toBe(0);
				expect(appendedWire.messages.slice(0, -1)).toEqual(firstRewriteWire.messages);

				const directRewriteRuntime = new PathAliasRuntime(
					() => root,
					() => join(root, "rewrite-direct.sqlite"),
					() => 1,
				);
				try {
					const directRewriteHistory = createVersionedMessageHistory([
						cleanUser,
						immutableHistoryMessage({ role: "user", content: "Warm prefix 1", timestamp: 11 })!,
						immutableHistoryMessage({ role: "user", content: "Warm prefix 2", timestamp: 12 })!,
						immutableHistoryMessage({ role: "user", content: "Warm prefix 3", timestamp: 13 })!,
						immutableHistoryMessage({ role: "user", content: "Warm prefix 4", timestamp: 14 })!,
						rewriteBash,
					]);
					const turn1RewriteSync = directRewriteRuntime.sync(directRewriteHistory, true);
					expect(turn1RewriteSync.messages).not.toBe(directRewriteHistory);
					directRewriteHistory.push(
						immutableHistoryMessage({ role: "user", content: "Direct rewrite append", timestamp: 15 })!,
					);
					const directRewriteWork = observeHistoryWork(directRewriteHistory);
					const turn2RewriteSync = directRewriteRuntime.sync(directRewriteHistory, true);
					expect(turn2RewriteSync.messages).toBe(turn1RewriteSync.messages);
					expect(directRewriteWork.oldRowsRead).toBe(0);
					expect(directRewriteWork.copiedRows).toBeLessThanOrEqual(2);
					const firstRow = turn2RewriteSync.messages[0];
					turn2RewriteSync.messages[0] = rewriteBash;
					const refreshed = directRewriteRuntime.sync(directRewriteHistory, true);
					expect(refreshed.messages[0]).toBe(firstRow);
					refreshed.messages[0] = rewriteBash;
					directRewriteHistory.push(cleanUser);
					expect(directRewriteRuntime.sync(directRewriteHistory, true).messages[0]).toBe(firstRow);
				} finally {
					directRewriteRuntime.close();
				}

				// 9. Commit-gated, conversation-scoped tool alias custody & worker-interleaving via ContextPipeline.
				const fgOnlyRelPath = "src/packages/feature/deep/module-name/foreground-only-path.ts";
				const workerOnlyRelPath = "src/packages/feature/deep/module-name/worker-only-path.ts";
				for (const relPath of [fgOnlyRelPath, workerOnlyRelPath]) {
					const abs = join(root, relPath);
					mkdirSync(dirname(abs), { recursive: true });
					writeFileSync(abs, "export {};\n");
				}
				const interleaveAgentDir = join(root, "interleave-agent");
				const interleaveMgr = SessionManager.inMemory(ownerSessionStorageRoots(root), root);
				const evictedConversations: string[] = [];
				const createSeededPipeline = (
					agentDir: string,
					manager: SessionManager,
					rows: readonly SqlitePathAliasRow[],
					isPathAliasingEnabled: () => boolean,
				) => {
					const lease = acquireContextStoreRetention(agentDir, manager.getSessionId());
					try {
						seedLegacyAliases(join(lease.indexDir, "runtime.sqlite"), rows);
					} finally {
						lease.release();
					}
					return new ContextPipeline({
						evictCustodyConversation: (key) => evictedConversations.push(key),
						getTurnIndex: () => 2,
						getSessionManager: () => manager,
						getSettingsManager: () => SettingsManager.inMemory({}),
						getModelRegistry: () => ModelRegistry.inMemory(AuthStorage.inMemory()),
						getModel: () => model,
						getAgentDir: () => agentDir,
						getCwd: () => root,
						getActiveToolNames: () => ["read"],
						isDisposed: () => false,
						isPathAliasingEnabled,
						getMemoryManager: () => ({ getContextMarkers: () => [] }),
						addSpawnedUsage: () => undefined,
						runIsolatedCompletion: async () => {
							throw new Error("Unused");
						},
					});
				};
				const activePipeline = createSeededPipeline(
					interleaveAgentDir,
					interleaveMgr,
					[...legacyRows, { fullPath: join(root, fgOnlyRelPath), aliasId: "p/fg_only", createdAtTurn: 1 }],
					() => true,
				);
				try {
					const legacyLongLegend = immutableHistoryMessage(
						createCustomMessage(
							PATH_ALIAS_LEGEND_CUSTOM_TYPE,
							renderPathAliasLegend({
								v: COMMS_RECORD_VERSION,
								k: "path_alias_legend",
								paused: false,
								entries: [
									{ id: "p/excl", path: longExclPath },
									{ id: "p/inc", path: longInclPath },
									{ id: "p/fg_only", path: fgOnlyRelPath },
								],
							}),
							false,
							{
								cumulative: true,
								record: {
									v: COMMS_RECORD_VERSION,
									k: "path_alias_legend",
									paused: false,
									entries: [
										{ id: "p/excl", path: longExclPath },
										{ id: "p/inc", path: longInclPath },
										{ id: "p/fg_only", path: fgOnlyRelPath },
									],
								},
							},
							"1970-01-01T00:00:00.004Z",
						),
					)!;
					const fgMessages = createVersionedMessageHistory([
						preLegendCustom,
						oldAssistant,
						immutableHistoryMessage({
							...excludedBashObj,
							command: `cat ${longExclPath}`,
							output: `Read ${longExclPath}`,
						})!,
						immutableHistoryMessage({
							...includedBashObj,
							command: "git status",
							output: `modified: ${longInclPath}`,
						})!,
						immutableHistoryMessage({
							role: "user",
							content: `Foreground only check on ${fgOnlyRelPath}`,
							timestamp: 15,
						})!,
						legacyLongLegend,
						immutableHistoryMessage({ role: "user", content: "Foreground warm check", timestamp: 16 })!,
					]);
					const readCalls: string[] = [];
					const rawReadTool: AgentTool = {
						name: "read",
						label: "read",
						description: "Read file",
						parameters: Type.Object({ path: Type.String() }),
						execute: async (_id, params) => {
							readCalls.push((params as { path: string }).path);
							return { content: [{ type: "text", text: "ok" }], details: {} };
						},
					};
					const wrappedFgRead = wrapToolWithPathAliasExpansion(
						rawReadTool,
						() => activePipeline.peekPathAliasTable("foreground"),
						new WeakSet(),
						() => root,
					);
					const wrappedWorkerRead = wrapToolWithPathAliasExpansion(
						rawReadTool,
						() => activePipeline.peekPathAliasTable("worker:w1"),
						new WeakSet(),
						() => root,
					);

					// Before commit, unverified legacy IDs stay fail-closed.
					expect(activePipeline.peekPathAliasTable("foreground").entries.some((e) => e.id === "p/fg_only")).toBe(
						false,
					);
					const fgSync = activePipeline.applyPathAliases(fgMessages);
					expect(activePipeline.peekPathAliasTable("foreground").entries.some((e) => e.id === "p/fg_only")).toBe(
						false,
					);

					// Interleave worker sync carrying literal longExclPath and bare p/fg_only before foreground commits or queries legends.
					const workerMessages = createVersionedMessageHistory([
						immutableHistoryMessage({
							role: "user",
							content: `Worker inspects ${longExclPath} and echoes p/fg_only; ${workerOnlyRelPath} ${workerOnlyRelPath} ${workerOnlyRelPath}`,
							timestamp: 17,
						})!,
					]);
					const workerPlan = await activePipeline.planWorkerRequest(
						{
							agentId: "w1",
							model,
							compactionTriggerTokens: 10_000,
							messages: workerMessages,
							sentPrefixCount: 0,
							toolNames: ["read"],
						},
						() => [],
					);
					workerPlan.commit?.();

					const fgDelta = fgSync.legendFor?.([], ["Check p/excl"]);
					expect(fgDelta?.entries.some((entry) => entry.id === "p/excl")).not.toBe(true);
					const fgFrame = fgSync.frameLegend?.(["Check p/excl", "Open p/inc"]);
					expect(JSON.stringify(fgFrame ?? "")).not.toContain("p/excl");
					expect(JSON.stringify(fgFrame ?? "")).toContain(`p/inc=${longInclPath}`);
					fgSync.commitTable?.();

					// Foreground wrapped read expands committed p/inc + p/fg_only and rejects unverified p/excl synchronously.
					expect(() => wrappedFgRead.execute("tc-read-excl", { path: "p/excl" }, undefined, undefined)).toThrow(
						/Unminted path alias/,
					);
					await wrappedFgRead.execute("tc-read-inc", { path: "p/inc" }, undefined, undefined);
					await wrappedFgRead.execute("tc-read-fg-only", { path: "p/fg_only" }, undefined, undefined);
					expect(readCalls).toEqual([join(root, longInclPath), join(root, fgOnlyRelPath)]);

					// Worker w1 expands its committed worker-only alias and rejects foreground-only legacy p/fg_only.
					const workerOnlyEntry = activePipeline
						.peekPathAliasTable("worker:w1")
						.entries.find((entry) => entry.path === workerOnlyRelPath);
					expect(workerOnlyEntry).toBeDefined();
					readCalls.length = 0;
					await wrappedWorkerRead.execute("tc-worker-only", { path: workerOnlyEntry!.id }, undefined, undefined);
					expect(readCalls).toEqual([join(root, workerOnlyRelPath)]);
					expect(() =>
						wrappedWorkerRead.execute("tc-worker-fg-only", { path: "p/fg_only" }, undefined, undefined),
					).toThrow(/Unminted path alias/);

					// Discarded Plan A widening via wire evidence must NOT leak into Plan B on exact-history cache hit.
					const fgController = new ProviderRequestContextController({
						applyContextGc: (history) => applyContextGc(history, { enabled: false }),
						applyPathAliases: (history) => activePipeline.applyPathAliases(history, "foreground"),
						getEdgeGrants: () => [],
					});
					const discardedPlanA = await fgController.plan(fgMessages, 0, undefined, {
						texts: [`Admitted wire literal ${longExclPath}`],
					});
					expect(discardedPlanA.messages.length).toBeGreaterThan(0);
					expect(activePipeline.peekPathAliasTable("foreground").entries.some((e) => e.id === "p/excl")).toBe(
						false,
					);
					const planB = await fgController.plan(fgMessages, 0);
					planB.commit?.();
					expect(activePipeline.peekPathAliasTable("foreground").entries.some((e) => e.id === "p/excl")).toBe(
						false,
					);

					// Speculative uncommitted plan admitting p/excl via wire evidence does not leak until commit() runs.
					const specPlan = await fgController.plan(fgMessages, 0, undefined, {
						texts: [`Admitted wire literal ${longExclPath}`],
					});
					expect(activePipeline.peekPathAliasTable("foreground").entries.some((e) => e.id === "p/excl")).toBe(
						false,
					);
					expect(() => wrappedFgRead.execute("tc-spec-excl", { path: "p/excl" }, undefined, undefined)).toThrow(
						/Unminted path alias/,
					);
					specPlan.commit?.();
					expect(activePipeline.peekPathAliasTable("foreground").entries.some((e) => e.id === "p/excl")).toBe(
						true,
					);
					readCalls.length = 0;
					await wrappedFgRead.execute("tc-committed-excl", { path: "p/excl" }, undefined, undefined);
					expect(readCalls).toEqual([join(root, longExclPath)]);

					// Research lane tool surface omits getPathAliasTable, keeping foreground legacy aliases unexpanded.
					const researchSurface = createLaneToolSurface({
						yolo: false,
						denyCommands: [],
						cwd: root,
						deniedPaths: [],
					});
					try {
						const researchRead = researchSurface.tools.find((tool) => tool.name === "read");
						expect(researchRead).toBeDefined();
						expect((researchRead as PathAliasExpandableTool)[PATH_ALIAS_EXPANDER_SYMBOL]).toBeUndefined();
					} finally {
						await researchSurface.dispose();
					}

					// Multi-legend (>= 3 retained legacy legends) warm append preserves oldRowsRead === 0 && copiedRows <= 2.
					const multiLegendSanitizer = new LegacyPathAliasLegendSanitizer();
					const makeLegacyLegendMsg = (tsSuffix: string) =>
						immutableHistoryMessage(
							createCustomMessage(
								PATH_ALIAS_LEGEND_CUSTOM_TYPE,
								renderPathAliasLegend(mixedRecord),
								false,
								{ cumulative: true, record: mixedRecord },
								`1970-01-01T00:00:00.${tsSuffix}Z`,
							),
						)!;
					const multiLegendHistory = createVersionedMessageHistory([
						preLegendCustom,
						excludedBash,
						includedBash,
						makeLegacyLegendMsg("010"),
						makeLegacyLegendMsg("011"),
						makeLegacyLegendMsg("012"),
						immutableHistoryMessage({ role: "user", content: "Multi-legend base tail", timestamp: 20 })!,
					]);
					multiLegendSanitizer.sanitize(multiLegendHistory, root);
					multiLegendHistory.push(
						immutableHistoryMessage({ role: "user", content: "Multi-legend warm append", timestamp: 21 })!,
					);
					const multiLegendWork = observeHistoryWork(multiLegendHistory);
					multiLegendSanitizer.sanitize(multiLegendHistory, root);
					expect(multiLegendWork.oldRowsRead).toBe(0);
					expect(multiLegendWork.copiedRows).toBeLessThanOrEqual(2);

					// Evicting a retired worker clears its accepted table and invalidates stale isTableCurrent()/commitTable() closures.
					// First verify 64+ other workers evicting render LRU keeps live worker:w1 acceptedTable pinned!
					for (let workerIdx = 2; workerIdx <= 66; workerIdx++) {
						activePipeline.applyPathAliases(
							[
								immutableHistoryMessage({
									role: "user",
									content: `Other worker ${workerIdx}`,
									timestamp: 30 + workerIdx,
								})!,
							],
							`worker:lru_${workerIdx}`,
						);
					}
					expect(
						activePipeline
							.peekPathAliasTable("worker:w1")
							.entries.some((entry) => entry.path === workerOnlyRelPath),
					).toBe(true);

					// Plan an uncommitted worker request, then retire via WorkerAgentControlCoordinator (shared with Model Handoff).
					const retireMessages = createVersionedMessageHistory([
						immutableHistoryMessage({
							role: "user",
							content: `Retiring worker ${longInclPath}`,
							timestamp: 110,
						})!,
					]);
					const retirePlan = await activePipeline.planWorkerRequest(
						{
							agentId: "w_retire",
							model,
							compactionTriggerTokens: 10_000,
							messages: retireMessages,
							sentPrefixCount: 0,
							toolNames: ["read"],
						},
						() => [],
					);
					const staleWorkerSync = activePipeline.applyPathAliases(retireMessages, "worker:w_retire");
					expect(staleWorkerSync.isTableCurrent?.()).toBe(true);
					expect(retirePlan.isCurrent?.()).toBe(true);

					const fakeAgents = new Map(
						["w1", "w_retire"].map((id) => [
							id,
							{
								agentId: id,
								rootAgentId: "session-root",
								depth: 1,
								role: "worker" as const,
								status: "registered" as "registered" | "retired",
								resumeContext: { sessionId: `s-${id}`, sessionFile: join(root, `${id}.jsonl`) },
								createdAt: "1970-01-01T00:00:00.001Z",
								updatedAt: "1970-01-01T00:00:00.001Z",
							},
						]),
					);
					const fakeLifecycle = {
						getAgent: (id: string) => fakeAgents.get(id),
						listAgents: () => [...fakeAgents.values()],
						getTaskRuntimeSnapshot: () => ({ agents: {}, attempts: {} }),
						retireAgent: (id: string) => {
							const existing = fakeAgents.get(id)!;
							const retired = { ...existing, status: "retired" as const };
							fakeAgents.set(id, retired);
							return retired;
						},
					} as unknown as WorkerLifecycle;
					const controlCoordinator = new WorkerAgentControlCoordinator({
						agentDir: interleaveAgentDir,
						orchestrationHome: ownerOrchestrationHome(interleaveAgentDir),
						parentSessionId: interleaveMgr.getSessionId(),
						processOwnerId: "test-owner",
						isControlAvailable: () => true,
						getLifecycle: () => fakeLifecycle,
						recoveredRequest: () => {
							throw new Error("Unused");
						},
						run: async () => {
							throw new Error("Unused");
						},
						scheduler: {
							enqueue: () => undefined,
							track: () => undefined,
							drain: () => undefined,
							dropQueued: () => false,
						},
						statusChanged: () => undefined,
						abortLane: () => undefined,
						cancelLane: () => undefined,
						onAgentRetired: (agentId) => activePipeline.evictPathAliasConversation(`worker:${agentId}`),
					});
					try {
						controlCoordinator.retireWorkerAgent("w1");
						controlCoordinator.retireWorkerAgent("w_retire");
					} finally {
						controlCoordinator.dispose();
					}
					expect(evictedConversations).toEqual(
						["w1", "w_retire"].map((id) => `${interleaveMgr.getSessionId()}/worker:${id}`),
					);
					activePipeline.clearWorkerContextPolicyLanes();
					expect(evictedConversations).toHaveLength(2);
					expect(activePipeline.peekPathAliasTable("worker:w1").entries).toEqual([]);
					expect(activePipeline.peekPathAliasTable("worker:w_retire").entries).toEqual([]);
					expect(staleWorkerSync.isTableCurrent?.()).toBe(false);
					expect(retirePlan.isCurrent?.()).toBe(false);
					expect(retirePlan.prepareCommit?.()).toBe(false);
					expect(() => retirePlan.commit?.()).toThrow();
					expect(() => staleWorkerSync.commitTable?.()).toThrow();
					expect(() => workerPlan.commit?.()).toThrow();
					expect(activePipeline.peekPathAliasTable("worker:w1").entries).toEqual([]);
					expect(activePipeline.peekPathAliasTable("worker:w_retire").entries).toEqual([]);

					// Distinct unresolved legacy paths (>= 3 vs 1) scale auditArtifactRefsChecked cleanly while oldRowsRead === 0.
					const distinctPaths = [
						"src/packages/feature/deep/module-name/unresolved-one.ts",
						"src/packages/feature/deep/module-name/unresolved-two.ts",
						"src/packages/feature/deep/module-name/unresolved-three.ts",
					];
					const makeDistinctLegacyLegend = (idx: number, relPath: string) =>
						immutableHistoryMessage(
							createCustomMessage(
								PATH_ALIAS_LEGEND_CUSTOM_TYPE,
								renderPathAliasLegend({
									v: COMMS_RECORD_VERSION,
									k: "path_alias_legend",
									paused: false,
									entries: [{ id: `p/u${idx}`, path: relPath }],
								}),
								false,
								{
									cumulative: true,
									record: {
										v: COMMS_RECORD_VERSION,
										k: "path_alias_legend",
										paused: false,
										entries: [{ id: `p/u${idx}`, path: relPath }],
									},
								},
								`1970-01-01T00:00:00.20${idx}Z`,
							),
						)!;
					const singleUnresolvedSanitizer = new LegacyPathAliasLegendSanitizer();
					const singleUnresolvedHistory = createVersionedMessageHistory([
						preLegendCustom,
						makeDistinctLegacyLegend(1, distinctPaths[0]!),
					]);
					singleUnresolvedSanitizer.sanitize(singleUnresolvedHistory, root);
					singleUnresolvedHistory.push(
						immutableHistoryMessage({ role: "user", content: "Unrelated single append", timestamp: 210 })!,
					);
					const singleUnresolvedWork = observeHistoryWork(singleUnresolvedHistory);
					singleUnresolvedSanitizer.sanitize(singleUnresolvedHistory, root);
					expect(singleUnresolvedWork.oldRowsRead).toBe(0);
					expect(singleUnresolvedWork.copiedRows).toBeLessThanOrEqual(2);
					expect(singleUnresolvedWork.auditArtifactRefsChecked).toBe(1);

					const triUnresolvedSanitizer = new LegacyPathAliasLegendSanitizer();
					const triUnresolvedHistory = createVersionedMessageHistory([
						preLegendCustom,
						makeDistinctLegacyLegend(1, distinctPaths[0]!),
						makeDistinctLegacyLegend(2, distinctPaths[1]!),
						makeDistinctLegacyLegend(3, distinctPaths[2]!),
					]);
					triUnresolvedSanitizer.sanitize(triUnresolvedHistory, root);
					triUnresolvedHistory.push(
						immutableHistoryMessage({ role: "user", content: "Unrelated multi append", timestamp: 211 })!,
					);
					const triUnresolvedWork = observeHistoryWork(triUnresolvedHistory);
					triUnresolvedSanitizer.sanitize(triUnresolvedHistory, root);
					expect(triUnresolvedWork.oldRowsRead).toBe(0);
					expect(triUnresolvedWork.copiedRows).toBeLessThanOrEqual(2);
					expect(triUnresolvedWork.auditArtifactRefsChecked).toBe(3);

					// Constrained-model branch switch clears stale foreground acceptedTable on commit(), while unconstrained control keeps p/inc.
					const branchAgentDir = join(root, "branch-switch-agent");
					const branchMgr = SessionManager.inMemory(ownerSessionStorageRoots(root), root);
					let branchAliasingEnabled = true;
					const branchPipeline = createSeededPipeline(
						branchAgentDir,
						branchMgr,
						legacyRows,
						() => branchAliasingEnabled,
					);
					try {
						const branchController = new ProviderRequestContextController({
							applyContextGc: (history) => applyContextGc(history, { enabled: false }),
							applyPathAliases: (history) => branchPipeline.applyPathAliases(history, "foreground"),
							getEdgeGrants: () => [],
						});
						const branchA = createVersionedMessageHistory([
							immutableHistoryMessage({
								role: "user",
								content: `Branch A inspects ${longExclPath}`,
								timestamp: 220,
							})!,
						]);
						const branchAPlan = await branchController.plan(branchA, 0);
						branchAPlan.commit?.();
						expect(
							expandParams(branchPipeline.peekPathAliasTable("foreground"), { command: "Open p/excl" }, true),
						).toEqual({ command: `Open ${join(root, longExclPath)}` });
						// Switch to constrained model on Branch B with bare alias echo only -> commit clears acceptedTable.
						branchAliasingEnabled = false;
						const branchB = createVersionedMessageHistory([
							immutableHistoryMessage({ role: "user", content: "Open p/excl", timestamp: 221 })!,
						]);
						const branchBPlan = await branchController.plan(branchB, 0);
						branchBPlan.commit?.();
						expect(branchPipeline.peekPathAliasTable("foreground").entries).toEqual([]);
						// Unconstrained Branch C with literal longInclPath expands p/inc cleanly.
						branchAliasingEnabled = true;
						const branchC = createVersionedMessageHistory([
							immutableHistoryMessage({
								role: "user",
								content: `Branch C inspects ${longInclPath}`,
								timestamp: 222,
							})!,
						]);
						const branchCPlan = await branchController.plan(branchC, 0);
						branchCPlan.commit?.();
						expect(
							expandParams(branchPipeline.peekPathAliasTable("foreground"), { command: "Open p/inc" }, true),
						).toEqual({ command: `Open ${join(root, longInclPath)}` });

						// Same-branch switch to constrained tier retains stamped excludesLocalShell legend on wire AND peekPathAliasTable.
						const stampedIncRecord: PathAliasLegendRecord = {
							v: COMMS_RECORD_VERSION,
							k: "path_alias_legend",
							paused: false,
							excludesLocalShell: true,
							entries: [{ id: "p/inc", path: longInclPath }],
						};
						const stampedIncLegend = immutableHistoryMessage(
							createCustomMessage(
								PATH_ALIAS_LEGEND_CUSTOM_TYPE,
								renderPathAliasLegend(stampedIncRecord),
								false,
								{ cumulative: true, record: stampedIncRecord },
								"1970-01-01T00:00:00.223Z",
							),
						)!;
						const sameBranch = createVersionedMessageHistory([
							immutableHistoryMessage({ role: "user", content: `Same branch ${longInclPath}`, timestamp: 223 })!,
							stampedIncLegend,
						]);
						const sameBranchActivePlan = await branchController.plan(sameBranch, 0);
						sameBranchActivePlan.commit?.();
						branchAliasingEnabled = false;
						sameBranch.push(
							immutableHistoryMessage({
								role: "user",
								content: "Constrained follow-up Open p/inc",
								timestamp: 224,
							})!,
						);
						const sameBranchConstrainedPlan = await branchController.plan(sameBranch, 0);
						sameBranchConstrainedPlan.commit?.();
						expect(JSON.stringify(convertToLlm(sameBranchConstrainedPlan.messages))).toContain(
							`p/inc=${longInclPath}`,
						);
						expect(
							expandParams(branchPipeline.peekPathAliasTable("foreground"), { command: "Open p/inc" }, true),
						).toEqual({ command: `Open ${join(root, longInclPath)}` });
					} finally {
						branchPipeline.releaseContextStorageOnDispose();
					}

					// Isolated admitExtraEvidence scaling: same fixed history checks 1 vs 4 wire texts & 2 vs 8 table entries without extendPathAliasTable triggers.
					const measureAdmitWork = (entryCount: number, wireTexts: readonly string[]) => {
						const tableDbPath = join(root, `admit-size-${entryCount}-${wireTexts.length}.sqlite`);
						seedLegacyAliases(
							tableDbPath,
							Array.from({ length: entryCount }, (_, idx) => ({
								fullPath: join(root, `src/packages/feature/deep/module-name/table-item-${idx}.ts`),
								aliasId: `p/t${idx}`,
								createdAtTurn: 1,
							})),
						);
						const rt = new PathAliasRuntime(
							() => root,
							() => tableDbPath,
							() => 2,
						);
						try {
							const hist = createVersionedMessageHistory([
								preLegendCustom,
								immutableHistoryMessage({ role: "user", content: "Unmatched base prompt", timestamp: 230 })!,
							]);
							const res = rt.sync(hist, true);
							const w = observeHistoryWork(res.messages);
							res.legendFor?.([], wireTexts);
							return w;
						} finally {
							rt.close();
						}
					};
					const oneWireWork = measureAdmitWork(2, ["unrelated wire 1"]);
					const fourWireWork = measureAdmitWork(2, ["u1", "u2", "u3", "u4"]);
					expect(oneWireWork.oldRowsRead).toBe(0);
					expect(fourWireWork.oldRowsRead).toBe(0);
					expect(oneWireWork.auditArtifactRefsChecked).toBe(2);
					expect(fourWireWork.auditArtifactRefsChecked).toBe(8);

					const smallAdmitTableWork = measureAdmitWork(2, [
						"src/packages/feature/deep/module-name/table-item-0.ts",
					]);
					const largeAdmitTableWork = measureAdmitWork(8, [
						"src/packages/feature/deep/module-name/table-item-0.ts",
					]);
					expect(smallAdmitTableWork.oldRowsRead).toBe(0);
					expect(largeAdmitTableWork.oldRowsRead).toBe(0);
					expect(largeAdmitTableWork.auditRowsMaterialized).toBeGreaterThan(
						smallAdmitTableWork.auditRowsMaterialized,
					);

					// Partial failure during retireWorkerAgent still evicts worker alias state immediately and replays lane release idempotently.
					const partialAgentId = "w_partial";
					const partialMsgs = createVersionedMessageHistory([
						immutableHistoryMessage({ role: "user", content: `Partial worker ${longInclPath}`, timestamp: 240 })!,
					]);
					const partialPlan = await activePipeline.planWorkerRequest(
						{
							agentId: partialAgentId,
							model,
							compactionTriggerTokens: 10_000,
							messages: partialMsgs,
							sentPrefixCount: 0,
							toolNames: ["read"],
						},
						() => [],
					);
					partialPlan.commit?.();
					expect(activePipeline.peekPathAliasTable(`worker:${partialAgentId}`).entries.length).toBeGreaterThan(0);

					const partialAgents = new Map([
						[
							partialAgentId,
							{
								agentId: partialAgentId,
								rootAgentId: "session-root",
								depth: 1,
								role: "worker" as const,
								status: "registered" as "registered" | "retired",
								resumeContext: { sessionId: "s-partial", sessionFile: join(root, "w_partial.jsonl") },
								createdAt: "1970-01-01T00:00:00.001Z",
								updatedAt: "1970-01-01T00:00:00.001Z",
							},
						],
					]);
					let basisCallCount = 0;
					const releasedLanes: string[] = [];
					const partialLifecycle = {
						getAgent: (id: string) => partialAgents.get(id),
						listAgents: () => [...partialAgents.values()],
						getTaskRuntimeSnapshot: () => ({ agents: {}, attempts: {} }),
						retireAgent: (id: string) => {
							const retired = { ...partialAgents.get(id)!, status: "retired" as const };
							partialAgents.set(id, retired);
							return retired;
						},
						getAgentTurnBasis: (id: string) => {
							basisCallCount++;
							if (basisCallCount === 1) throw new Error("Simulated turn basis refresh failure");
							return {
								attemptId: `att-${id}`,
								dispatch: { executionContract: { worker: { authority: { cwd: root } } } },
							};
						},
					} as unknown as WorkerLifecycle;
					const partialDelegation = Object.create(
						WorkerDelegationController.prototype,
					) as WorkerDelegationController;
					Object.assign(partialDelegation, {
						deps: {
							evictWorkerAliasState: (agentId: string) =>
								activePipeline.evictPathAliasConversation(`worker:${agentId}`),
						},
						lifecycle: partialLifecycle,
						laneIsolation: {
							release: async (_cwd: string, agentId: string) => {
								releasedLanes.push(agentId);
							},
						},
						laneReleases: { closed: false, retain: () => undefined },
						laneReleaseTasks: new Set<Promise<void>>(),
						pendingRetiredLaneReleases: new Set<string>(),
						safeWarn: () => undefined,
					});
					const handleRetired = Reflect.get(WorkerDelegationController.prototype, "handleAgentRetired") as (
						this: WorkerDelegationController,
						agentId: string,
						replayed: boolean,
					) => void;
					const partialCoord = new WorkerAgentControlCoordinator({
						agentDir: interleaveAgentDir,
						orchestrationHome: ownerOrchestrationHome(interleaveAgentDir),
						parentSessionId: interleaveMgr.getSessionId(),
						processOwnerId: "test-owner-partial",
						isControlAvailable: () => true,
						getLifecycle: () => partialLifecycle,
						recoveredRequest: () => {
							throw new Error("Unused");
						},
						run: async () => {
							throw new Error("Unused");
						},
						scheduler: {
							enqueue: () => undefined,
							track: () => undefined,
							drain: () => undefined,
							dropQueued: () => false,
						},
						statusChanged: () => undefined,
						abortLane: () => undefined,
						cancelLane: () => undefined,
						onAgentRetired: (agentId, replayed) => handleRetired.call(partialDelegation, agentId, replayed),
					});
					try {
						expect(() => partialCoord.retireWorkerAgent(partialAgentId)).toThrow(
							"Simulated turn basis refresh failure",
						);
						expect(activePipeline.peekPathAliasTable(`worker:${partialAgentId}`).entries).toEqual([]);
						expect(releasedLanes).toEqual([]);
						const replayRes = partialCoord.retireWorkerAgent(partialAgentId);
						expect(replayRes.replayed).toBe(true);
						await Promise.resolve();
						expect(releasedLanes).toEqual([partialAgentId]);
					} finally {
						partialCoord.dispose();
					}

					// Post-LRU worker pinnedSpellings preservation: w1 sent literal before file existed; w2 later mints alias; 65 workers evict LRU; w1 keeps exact literal prefix bytes.
					const lateRelPath = "src/packages/feature/deep/module-name/late-target.ts";
					const lateRuntime = new PathAliasRuntime(
						() => root,
						() => join(root, "late-spellings.sqlite"),
						() => 1,
					);
					try {
						const wSpellMsgs = createVersionedMessageHistory([
							immutableHistoryMessage({
								role: "user",
								content: `Worker spell check ${lateRelPath} and ${lateRelPath} and ${lateRelPath}`,
								timestamp: 250,
							})!,
						]);
						const wSpellSync1 = lateRuntime.sync(wSpellMsgs, true, { conversationKey: "worker:w_spell" });
						wSpellSync1.commitTable?.();
						expect(JSON.stringify(wSpellSync1.messages)).toContain(lateRelPath);

						const lateAbs = join(root, lateRelPath);
						mkdirSync(dirname(lateAbs), { recursive: true });
						writeFileSync(lateAbs, "export {};\n");
						const wMinterSync = lateRuntime.sync(
							[
								immutableHistoryMessage({
									role: "user",
									content: `Minter reads ${lateRelPath} and ${lateRelPath} and ${lateRelPath}`,
									timestamp: 251,
								})!,
							],
							true,
							{ conversationKey: "worker:w_minter" },
						);
						wMinterSync.commitTable?.();
						expect(lateRuntime.peekTable("worker:w_minter").entries.some((e) => e.path === lateRelPath)).toBe(
							true,
						);

						for (let idx = 1; idx <= 66; idx++) {
							lateRuntime.sync(
								[immutableHistoryMessage({ role: "user", content: `LRU evict ${idx}`, timestamp: 300 + idx })!],
								true,
								{ conversationKey: `worker:spell_lru_${idx}` },
							);
						}
						// Force re-render after LRU eviction on a fresh array carrying identical message content or same history.
						const wSpellRebuilt = lateRuntime.sync(
							[
								immutableHistoryMessage({
									role: "user",
									content: `Worker spell check ${lateRelPath} and ${lateRelPath} and ${lateRelPath}`,
									timestamp: 250,
								})!,
							],
							true,
							{ conversationKey: "worker:w_spell" },
						);
						expect(JSON.stringify(wSpellRebuilt.messages)).toContain(lateRelPath);
						expect(JSON.stringify(wSpellRebuilt.messages)).toBe(JSON.stringify(wSpellSync1.messages));
						wSpellRebuilt.commitTable?.();

						// Round 30 Medium 1b: short separator path ("componentxyz/f.ts") below MIN_ALIAS_CHARS survives later long-path minting + 66 LRU evictions.
						const shortRelPath = "componentxyz/f.ts";
						const wShortMsg = immutableHistoryMessage({
							role: "user",
							content: `Inspect ${shortRelPath}`,
							timestamp: 252,
						})!;
						const wShortSync1 = lateRuntime.sync([wShortMsg], true, { conversationKey: "worker:w_short" });
						wShortSync1.commitTable?.();
						expect(JSON.stringify(wShortSync1.messages)).toContain(shortRelPath);

						const shortAbsPath = join(root, shortRelPath);
						mkdirSync(dirname(shortAbsPath), { recursive: true });
						writeFileSync(shortAbsPath, "export {};\n");
						lateRuntime
							.sync(
								[
									immutableHistoryMessage({
										role: "user",
										content: `Mint short target ${shortAbsPath} and ${shortAbsPath} and ${shortAbsPath}`,
										timestamp: 253,
									})!,
								],
								true,
								{ conversationKey: "worker:w_short_minter" },
							)
							.commitTable?.();
						expect(
							lateRuntime.peekTable("worker:w_short_minter").entries.some((e) => e.path === shortRelPath),
						).toBe(true);

						for (let idx = 1; idx <= 66; idx++) {
							lateRuntime.sync(
								[immutableHistoryMessage({ role: "user", content: `Short LRU ${idx}`, timestamp: 400 + idx })!],
								true,
								{ conversationKey: `worker:short_lru_${idx}` },
							);
						}
						const wShortCloned = lateRuntime.sync(
							[immutableHistoryMessage({ role: "user", content: `Inspect ${shortRelPath}`, timestamp: 252 })!],
							true,
							{ conversationKey: "worker:w_short" },
						);
						expect(JSON.stringify(wShortCloned.messages)).toContain(shortRelPath);
						expect(JSON.stringify(wShortCloned.messages)).toBe(JSON.stringify(wShortSync1.messages));

						// Round 30 Medium 1c: root-changing compaction preserves retained pre-compaction spelling across 66 evictions while sweeping dropped branch keys.
						const compactKeepPath = "pre-compact/retained.ts";
						const compactDropPath = "branch-a/only.ts";
						const compactMsgRoot = immutableHistoryMessage({
							role: "user",
							content: "Compaction root message",
							timestamp: 254,
						})!;
						const compactMsgRetained = immutableHistoryMessage({
							role: "user",
							content: `Keep ${compactKeepPath}`,
							timestamp: 255,
						})!;
						const compactMsgDrop = immutableHistoryMessage({
							role: "user",
							content: `Drop ${compactDropPath}`,
							timestamp: 256,
						})!;
						const compactHist1 = createVersionedMessageHistory([
							compactMsgRoot,
							compactMsgRetained,
							compactMsgDrop,
						]);
						lateRuntime.sync(compactHist1, true, { conversationKey: "worker:w_compact" }).commitTable?.();

						for (const rel of [compactKeepPath, compactDropPath]) {
							const abs = join(root, rel);
							mkdirSync(dirname(abs), { recursive: true });
							writeFileSync(abs, "export {};\n");
							const absRepeated = `${abs} and ${abs} and ${abs}`;
							lateRuntime
								.sync(
									[immutableHistoryMessage({ role: "user", content: `Mint ${absRepeated}`, timestamp: 257 })!],
									true,
									{ conversationKey: "worker:w_compact_minter" },
								)
								.commitTable?.();
						}
						for (let idx = 1; idx <= 66; idx++) {
							lateRuntime.sync(
								[
									immutableHistoryMessage({
										role: "user",
										content: `Compact LRU ${idx}`,
										timestamp: 500 + idx,
									})!,
								],
								true,
								{ conversationKey: `worker:compact_lru_${idx}` },
							);
						}
						const compactSummary = immutableHistoryMessage({
							role: "compactionSummary",
							summary: "Compacted prior root",
							tokensBefore: 100,
							timestamp: 258,
						})!;
						const compactHist2 = createVersionedMessageHistory([compactSummary, compactMsgRetained]);
						const compactedSync = lateRuntime.sync(compactHist2, true, { conversationKey: "worker:w_compact" });
						compactedSync.commitTable?.();
						expect(JSON.stringify(compactedSync.messages)).toContain(compactKeepPath);

						const latePinsMap = Reflect.get(lateRuntime, "pinnedSpellings") as Map<string, Map<string, string>>;
						const compactPins = latePinsMap.get("worker:w_compact");
						const { createHash } = await import("node:crypto");
						expect(compactPins?.has(createHash("sha256").update(`Keep ${compactKeepPath}`).digest("hex"))).toBe(
							true,
						);
						expect(compactPins?.has(createHash("sha256").update(`Drop ${compactDropPath}`).digest("hex"))).toBe(
							false,
						);
						for (let idx = 1; idx <= 66; idx++) {
							lateRuntime.sync(
								[
									immutableHistoryMessage({
										role: "user",
										content: `Compact LRU2 ${idx}`,
										timestamp: 600 + idx,
									})!,
								],
								true,
								{ conversationKey: `worker:compact_lru2_${idx}` },
							);
						}
						const compactedCloned = lateRuntime.sync(
							[
								compactSummary,
								immutableHistoryMessage({
									role: "user",
									content: `Keep ${compactKeepPath}`,
									timestamp: 255,
								})!,
							],
							true,
							{ conversationKey: "worker:w_compact" },
						);
						expect(JSON.stringify(compactedCloned.messages)).toContain(compactKeepPath);
					} finally {
						lateRuntime.close();
					}

					// Round 29 Medium 1: pre-SQLite inactive syncInactive accepted table & token survive initial foreground ensureLoaded().
					const preDbPath = join(root, "pre-sqlite-retention.sqlite");
					const preRuntime = new PathAliasRuntime(
						() => root,
						() => preDbPath,
						() => 1,
					);
					try {
						const carriedIncRecord: PathAliasLegendRecord = {
							v: COMMS_RECORD_VERSION,
							k: "path_alias_legend",
							paused: false,
							excludesLocalShell: true,
							entries: [{ id: "p/inc", path: longInclPath }],
						};
						const carriedIncLegend = immutableHistoryMessage(
							createCustomMessage(
								PATH_ALIAS_LEGEND_CUSTOM_TYPE,
								renderPathAliasLegend(carriedIncRecord),
								false,
								{ cumulative: true, record: carriedIncRecord },
								"1970-01-01T00:00:00.260Z",
							),
						)!;
						const preWorkerMsgs = createVersionedMessageHistory([
							carriedIncLegend,
							immutableHistoryMessage({
								role: "user",
								content: `Pre-SQLite worker retained ${longInclPath}`,
								timestamp: 261,
							})!,
						]);
						const preInactive = preRuntime.syncInactive(preWorkerMsgs, "worker:w_pre_sqlite");
						preInactive.commitTable?.();
						expect(preInactive.isTableCurrent?.()).toBe(true);
						expect(preRuntime.peekTable("worker:w_pre_sqlite").entries).toEqual([
							{ id: "p/inc", path: longInclPath },
						]);

						const preFgSync = preRuntime.sync(
							createVersionedMessageHistory([
								immutableHistoryMessage({
									role: "user",
									content: "Initial foreground SQLite open",
									timestamp: 262,
								})!,
							]),
							true,
						);
						preFgSync.commitTable?.();
						expect(preInactive.isTableCurrent?.()).toBe(true);
						expect(preRuntime.peekTable("worker:w_pre_sqlite").entries).toEqual([
							{ id: "p/inc", path: longInclPath },
						]);
						expect(() => preInactive.commitTable?.()).not.toThrow();
					} finally {
						preRuntime.close();
					}

					// The stored alias and the legend share one evidence cursor for the same path and cwd.
					const unmatchedPath = "src/packages/feature/deep/module-name/legacy-unmatched.ts";
					const m2DbPath = join(root, "medium2-checks.sqlite");
					seedLegacyAliases(m2DbPath, [
						{ fullPath: join(root, unmatchedPath), aliasId: "p/leg", createdAtTurn: 1 },
					]);
					const m2Runtime = new PathAliasRuntime(
						() => root,
						() => m2DbPath,
						() => 1,
						{ requireExistingTargets: false },
					);
					try {
						const legacyUnmatchedRecord: PathAliasLegendRecord = {
							v: 1,
							k: "path_alias_legend",
							entries: [{ id: "p/leg", path: unmatchedPath }],
						};
						const legacyUnmatchedLegend = immutableHistoryMessage(
							createCustomMessage(
								PATH_ALIAS_LEGEND_CUSTOM_TYPE,
								renderPathAliasLegend(legacyUnmatchedRecord),
								false,
								{ cumulative: true, record: legacyUnmatchedRecord },
								"1970-01-01T00:00:00.270Z",
							),
						)!;
						const m2Hist = createVersionedMessageHistory([
							legacyUnmatchedLegend,
							immutableHistoryMessage({ role: "user", content: "Initial unrelated prompt", timestamp: 271 })!,
						]);
						m2Runtime.sync(m2Hist, true).commitTable?.();

						m2Hist.push(
							immutableHistoryMessage({ role: "user", content: "Appended unrelated 1", timestamp: 272 })!,
						);
						const workAppended1 = observeHistoryWork(m2Hist);
						const unmatched = m2Runtime.sync(m2Hist, true);
						unmatched.commitTable?.();
						expect(workAppended1.oldRowsRead).toBe(0);
						expect(workAppended1.auditArtifactRefsChecked).toBe(1);
						expect(isSuppressedPathAliasLegend(unmatched.messages[0]!)).toBe(true);
						expect(m2Runtime.peekTable().entries).toEqual([]);

						for (let k = 1; k <= 4; k++) {
							m2Hist.push(
								immutableHistoryMessage({
									role: "user",
									content: `Appended unrelated batch ${k}`,
									timestamp: 272 + k,
								})!,
							);
						}
						const workAppended4 = observeHistoryWork(m2Hist);
						m2Runtime.sync(m2Hist, true).commitTable?.();
						expect(workAppended4.oldRowsRead).toBe(0);
						expect(workAppended4.auditArtifactRefsChecked).toBe(4);

						m2Hist.push(immutableHistoryMessage({ role: "user", content: unmatchedPath, timestamp: 277 })!);
						const matchWork = observeHistoryWork(m2Hist);
						const matched = m2Runtime.sync(m2Hist, true);
						matched.commitTable?.();
						expect(matchWork.auditArtifactRefsChecked).toBe(1);
						expect(matched.messages[0]).toBe(legacyUnmatchedLegend);
						expect(m2Runtime.peekTable().entries).toEqual(legacyUnmatchedRecord.entries);
					} finally {
						m2Runtime.close();
					}

					// Round 32 Medium 1: populated legacy SQLite store reuses single request-scoped baseSupportedIds across M uncached rows.
					const legReuseDbPath = join(root, "r32-legacy-reuse.sqlite");
					const legacyRowsK = Array.from({ length: 8 }, (_, idx) => ({
						fullPath: join(root, `src/packages/feature/deep/module-name/legacy-item-${idx}.ts`),
						aliasId: `p/l${idx}`,
						createdAtTurn: 1,
					}));
					seedLegacyAliases(legReuseDbPath, legacyRowsK);
					const legRuntime = new PathAliasRuntime(
						() => root,
						() => legReuseDbPath,
						() => 1,
						{ requireExistingTargets: false },
					);
					try {
						const legHist = createVersionedMessageHistory([
							immutableHistoryMessage({
								role: "user",
								content: "Evidence src/packages/feature/deep/module-name/legacy-item-0.ts",
								timestamp: 277,
							})!,
							...Array.from(
								{ length: 6 },
								(_, rowIdx) =>
									immutableHistoryMessage({
										role: "user",
										content: `Uncached row ${rowIdx} mentions p/l0 and unsupported p/l5`,
										timestamp: 278 + rowIdx,
									})!,
							),
						]);
						let renderEntryMapCalls = 0;
						const renderSupportedIds: string[][] = [];
						const origRenderFrozen = Reflect.get(legRuntime, "renderFrozen") as PathAliasRuntime["renderFrozen"];
						Reflect.set(
							legRuntime,
							"renderFrozen",
							function (this: PathAliasRuntime, ...args: Parameters<typeof origRenderFrozen>) {
								renderSupportedIds.push([...(args[3].supportedIds ?? [])]);
								const origMap = Array.prototype.map;
								Array.prototype.map = function <T, U>(
									this: T[],
									callbackfn: (value: T, index: number, array: T[]) => U,
									thisArg?: unknown,
								): U[] {
									const first = this[0] as { id?: unknown; path?: unknown } | undefined;
									if (typeof first?.id === "string" && typeof first?.path === "string") renderEntryMapCalls++;
									return origMap.call(this, callbackfn, thisArg) as U[];
								};
								try {
									return origRenderFrozen.apply(this, args);
								} finally {
									Array.prototype.map = origMap;
								}
							},
						);

						const legWork = observeHistoryWork(legHist);
						legRuntime.sync(legHist, true).commitTable?.();
						expect(legWork.auditRowsMaterialized).toBe(16);
						expect(renderSupportedIds).toEqual([["p/l0"]]);
						expect(renderEntryMapCalls).toBe(0);
						const legendIds = Reflect.get(legRuntime, "legendIds") as Set<string>;
						expect(legendIds.has("p/l0")).toBe(true);
						expect(legendIds.has("p/l5")).toBe(false);

						legHist.push(
							immutableHistoryMessage({
								role: "user",
								content: "Uncached plain legacy suffix",
								timestamp: 285,
							})!,
						);
						const legSuffixWork = observeHistoryWork(legHist);
						legRuntime.sync(legHist, true).commitTable?.();
						expect(legSuffixWork.oldRowsRead).toBe(0);
						expect(legSuffixWork.auditRowsMaterialized).toBe(16);
						expect(renderSupportedIds).toEqual([["p/l0"], ["p/l0"]]);
						expect(renderEntryMapCalls).toBe(0);
					} finally {
						legRuntime.close();
					}

					// Round 30 Medium 2: warm append resolving a previously suppressed legacy legend meters exact auditArtifactRefsChecked without duplicate comparisons.
					const resolvePathRel = "src/packages/feature/deep/module-name/resolved-on-append.ts";
					const resolveSanitizer = new LegacyPathAliasLegendSanitizer();
					const resolveLegendRecord: PathAliasLegendRecord = {
						v: 1,
						k: "path_alias_legend",
						entries: [{ id: "p/res", path: resolvePathRel }],
					};
					const resolveLegendMsg = immutableHistoryMessage(
						createCustomMessage(
							PATH_ALIAS_LEGEND_CUSTOM_TYPE,
							renderPathAliasLegend(resolveLegendRecord),
							false,
							{ cumulative: true, record: resolveLegendRecord },
							"1970-01-01T00:00:00.277Z",
						),
					)!;
					const resolveHist = createVersionedMessageHistory([
						resolveLegendMsg,
						immutableHistoryMessage({
							role: "user",
							content: "Initial unrelated before resolve",
							timestamp: 278,
						})!,
					]);
					const suppressedInitial = resolveSanitizer.sanitize(resolveHist, root);
					expect(isSuppressedPathAliasLegend(suppressedInitial[0]!)).toBe(true);

					resolveHist.push(
						immutableHistoryMessage({ role: "user", content: `Now matches ${resolvePathRel}`, timestamp: 279 })!,
					);
					const resolveWork = observeHistoryWork(resolveHist);
					const restoredResolved = resolveSanitizer.sanitize(resolveHist, root);
					expect(isSuppressedPathAliasLegend(restoredResolved[0]!)).toBe(false);
					expect(JSON.stringify(restoredResolved[0]!)).toContain(resolvePathRel);
					expect(resolveWork.auditArtifactRefsChecked).toBe(1);

					// Round 29 Medium 3 & 4: ordinary non-path append on active & inactive histories keeps oldRowsRead=0, copiedRows<=2, and zero pin growth.
					const r29SteadyRuntime = new PathAliasRuntime(
						() => root,
						() => join(root, "r29-steady.sqlite"),
						() => 1,
					);
					try {
						const activeHist = createVersionedMessageHistory([
							immutableHistoryMessage({
								role: "user",
								content: `Active steady ${longInclPath} and ${longInclPath}`,
								timestamp: 280,
							})!,
						]);
						r29SteadyRuntime.sync(activeHist, true).commitTable?.();
						const pinsMap = Reflect.get(r29SteadyRuntime, "pinnedSpellings") as Map<string, Map<string, string>>;
						const initialPinMap = pinsMap.get("foreground");
						const initialPinSize = initialPinMap?.size ?? 0;
						expect(initialPinSize).toBeGreaterThan(0);

						// Round 31 Medium 2: exact repeated active commit skips copying populated pins.
						const activeExactWork = observeHistoryWork(activeHist);
						r29SteadyRuntime.sync(activeHist, true).commitTable?.();
						expect(activeExactWork.oldRowsRead).toBe(0);
						expect(pinsMap.get("foreground")).toBe(initialPinMap);
						expect(pinsMap.get("foreground")?.size ?? 0).toBe(initialPinSize);

						activeHist.push(
							immutableHistoryMessage({
								role: "user",
								content: "Ordinary reply without paths",
								timestamp: 281,
							})!,
						);
						const activeSteadyWork = observeHistoryWork(activeHist);
						r29SteadyRuntime.sync(activeHist, true).commitTable?.();
						expect(activeSteadyWork.oldRowsRead).toBe(0);
						expect(activeSteadyWork.copiedRows).toBeLessThanOrEqual(2);
						expect(pinsMap.get("foreground")?.size ?? 0).toBe(initialPinSize);

						const carriedWarmRecord: PathAliasLegendRecord = {
							v: COMMS_RECORD_VERSION,
							k: "path_alias_legend",
							paused: false,
							excludesLocalShell: true,
							entries: [{ id: "p/inc", path: longInclPath }],
						};
						const inactiveHist = createVersionedMessageHistory([
							immutableHistoryMessage(
								createCustomMessage(
									PATH_ALIAS_LEGEND_CUSTOM_TYPE,
									renderPathAliasLegend(carriedWarmRecord),
									false,
									{ cumulative: true, record: carriedWarmRecord },
									"1970-01-01T00:00:00.282Z",
								),
							)!,
							immutableHistoryMessage({
								role: "user",
								content: `Inactive warm ${longInclPath}`,
								timestamp: 283,
							})!,
						]);
						r29SteadyRuntime.syncInactive(inactiveHist, "worker:w_inactive_warm").commitTable?.();
						inactiveHist.push(
							immutableHistoryMessage({ role: "user", content: "Worker ordinary follow-up", timestamp: 284 })!,
						);
						const inactiveSteadyWork = observeHistoryWork(inactiveHist);
						r29SteadyRuntime.syncInactive(inactiveHist, "worker:w_inactive_warm").commitTable?.();
						expect(inactiveSteadyWork.oldRowsRead).toBe(0);
						expect(inactiveSteadyWork.copiedRows).toBeLessThanOrEqual(2);
						expect(r29SteadyRuntime.peekTable("worker:w_inactive_warm").entries).toEqual([
							{ id: "p/inc", path: longInclPath },
						]);

						// Round 30 Medium 3: collectRetainedEntries and syncInactive preserve entries & table object identity across identical retries and plain appends (K>=5).
						const multiEntries = Array.from({ length: 6 }, (_, i) => ({
							id: `p/s${i}`,
							path: `src/packages/feature/deep/module-name/steady-${i}.ts`,
						}));
						const multiWarmRecord: PathAliasLegendRecord = {
							v: COMMS_RECORD_VERSION,
							k: "path_alias_legend",
							paused: false,
							excludesLocalShell: true,
							entries: multiEntries,
						};
						const inactiveMultiHist = createVersionedMessageHistory([
							immutableHistoryMessage(
								createCustomMessage(
									PATH_ALIAS_LEGEND_CUSTOM_TYPE,
									renderPathAliasLegend(multiWarmRecord),
									false,
									{ cumulative: true, record: multiWarmRecord },
									"1970-01-01T00:00:00.285Z",
								),
							)!,
							immutableHistoryMessage({ role: "user", content: "Initial steady multi", timestamp: 286 })!,
						]);
						r29SteadyRuntime.syncInactive(inactiveMultiHist, "worker:w_stable_entries").commitTable?.();
						const stableTable1 = r29SteadyRuntime.peekTable("worker:w_stable_entries");
						r29SteadyRuntime.syncInactive(inactiveMultiHist, "worker:w_stable_entries").commitTable?.();
						expect(r29SteadyRuntime.peekTable("worker:w_stable_entries")).toBe(stableTable1);

						inactiveMultiHist.push(
							immutableHistoryMessage({ role: "user", content: "Plain non-legend append", timestamp: 287 })!,
						);
						const multiAppendWork = observeHistoryWork(inactiveMultiHist);
						r29SteadyRuntime.syncInactive(inactiveMultiHist, "worker:w_stable_entries").commitTable?.();
						expect(multiAppendWork.oldRowsRead).toBe(0);
						expect(r29SteadyRuntime.peekTable("worker:w_stable_entries")).toBe(stableTable1);

						const directSanitizer = new LegacyPathAliasLegendSanitizer();
						const directEntries1 = directSanitizer.collectRetainedEntries(inactiveMultiHist);
						expect(directEntries1).toHaveLength(6);
						inactiveMultiHist.push(
							immutableHistoryMessage({ role: "user", content: "Second plain row", timestamp: 288 })!,
						);
						expect(directSanitizer.collectRetainedEntries(inactiveMultiHist)).toBe(directEntries1);

						// Round 31 Medium 3: cold restore over N individual one-entry legend deltas materializes entries once.
						const splitDeltaHist = createVersionedMessageHistory(
							multiEntries.map((entry, idx) => {
								const deltaRecord: PathAliasLegendRecord = {
									v: COMMS_RECORD_VERSION,
									k: "path_alias_legend",
									paused: false,
									excludesLocalShell: true,
									entries: [entry],
								};
								return immutableHistoryMessage(
									createCustomMessage(
										PATH_ALIAS_LEGEND_CUSTOM_TYPE,
										renderPathAliasLegend(deltaRecord),
										false,
										{ record: deltaRecord },
										`1970-01-01T00:00:00.29${idx}Z`,
									),
								)!;
							}),
						);
						const splitSanitizer = new LegacyPathAliasLegendSanitizer();
						const splitEntries = splitSanitizer.collectRetainedEntries(splitDeltaHist);
						expect(splitEntries).toEqual(multiEntries);
						splitDeltaHist.push(
							immutableHistoryMessage({ role: "user", content: "Tail plain message", timestamp: 299 })!,
						);
						expect(splitSanitizer.collectRetainedEntries(splitDeltaHist)).toBe(splitEntries);
					} finally {
						r29SteadyRuntime.close();
					}

					// Round 30 Low 1: settleLaneReleases() retains async isolation.release failures even when laneReleases.closed is true, retries lastChance, and records shutdownErrors.
					const shutdownReleased: string[] = [];
					const shutdownWarnings: string[] = [];
					const shutdownErrors = new Set<unknown>();
					const shutdownPending = new Set<string>(["w_stuck_fail", "w_stuck_ok", "w_async_fail"]);
					const realLaneReleases = new AsyncRetainedReleases<{
						readonly isolation: {
							release: (cwd: string, agentId: string, attemptId: string) => Promise<unknown>;
						};
						readonly cwd: string;
						readonly agentId: string;
						readonly attemptId: string;
					}>({
						retryOwner: "test shutdown lane release",
						release: async ({ isolation, cwd, agentId, attemptId }) => {
							await isolation.release(cwd, agentId, attemptId);
							return "released";
						},
						reportFailure: () => undefined,
					});
					realLaneReleases.close();
					const shutdownDelegation = Object.create(
						WorkerDelegationController.prototype,
					) as WorkerDelegationController;
					Object.assign(shutdownDelegation, {
						lifecycle: {
							getAgentTurnBasis: (id: string) => {
								if (id === "w_stuck_fail") throw new Error("Simulated shutdown lane basis error");
								return {
									attemptId: `att-${id}`,
									dispatch: { executionContract: { worker: { authority: { cwd: root } } } },
								};
							},
						} as unknown as WorkerLifecycle,
						laneIsolation: {
							release: async (_cwd: string, agentId: string) => {
								if (agentId === "w_async_fail") throw new Error("Simulated async lane release failure");
								shutdownReleased.push(agentId);
								return { kind: "released" as const };
							},
						},
						laneReleases: realLaneReleases,
						laneReleaseTasks: new Set<Promise<void>>(),
						pendingRetiredLaneReleases: shutdownPending,
						shutdownErrors,
						safeWarn: (msg: string) => {
							shutdownWarnings.push(msg);
						},
					});
					const settleLaneReleases = Reflect.get(WorkerDelegationController.prototype, "settleLaneReleases") as (
						this: WorkerDelegationController,
					) => Promise<void>;
					await settleLaneReleases.call(shutdownDelegation);
					expect(shutdownReleased).toEqual(["w_stuck_ok"]);
					expect(shutdownPending.has("w_stuck_ok")).toBe(false);
					expect(shutdownPending.has("w_async_fail")).toBe(false);
					expect(shutdownPending.has("w_stuck_fail")).toBe(true);
					expect(realLaneReleases.has("lane:w_async_fail")).toBe(true);
					expect(shutdownErrors.size).toBe(2);
					expect(shutdownWarnings.some((w) => w.includes("w_stuck_fail"))).toBe(true);
					expect(shutdownWarnings.some((w) => w.includes("w_async_fail"))).toBe(true);

					fgMessages.push(
						immutableHistoryMessage({ role: "user", content: "Foreground pipeline append", timestamp: 18 })!,
					);
					const fgPipelineWork = observeHistoryWork(fgMessages);
					activePipeline.applyPathAliases(fgMessages);
					expect(fgPipelineWork.oldRowsRead).toBe(0);
					expect(fgPipelineWork.copiedRows).toBeLessThanOrEqual(2);
				} finally {
					activePipeline.releaseContextStorageOnDispose();
				}
			} finally {
				pathAliases.close();
			}
		});
	});
});
