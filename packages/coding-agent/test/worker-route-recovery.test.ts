import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { capabilityArtifactPath } from "../src/core/adaptive/capability-proof-obligations.ts";
import {
	RealCapabilityBuilder,
	RealMechanicalVerifier,
	RealWorkerDispatcher,
} from "../src/core/adaptive/execution-ports.ts";
import type { CapabilitySpec, MaterializedSpecialist } from "../src/core/adaptive/types.ts";
import { SessionOrchestrationCoreCache } from "../src/core/delegation/session-orchestration-core.ts";
import { startsOwnWorker } from "../src/core/delegation/worker-delegation-request.ts";
import { composeObjectiveRoute } from "../src/core/objective-execution/objective-route-policy.ts";
import { DecisionLedgerStore } from "../src/core/operator-projection/decision-ledger-store.ts";
import {
	reconcileArchivedWorkerRouteStarts,
	subscribeWorkerRouteStarts,
} from "../src/core/operator-projection/worker-route-starts.ts";
import type { WorkerResultContract } from "../src/core/orchestration/contracts.ts";
import { projectionForStorage } from "../src/core/orchestration/dispatch-storage.ts";
import { OrchestrationEventStore } from "../src/core/orchestration/event-store.ts";
import {
	buildRetentionArchive,
	retentionArchiveDir,
	sessionRetentionArchives,
	writeRetentionArchive,
} from "../src/core/orchestration/retention-archive.ts";
import { retentionArchiveId } from "../src/core/orchestration/retention-event.ts";
import { DurableTaskRuntime } from "../src/core/orchestration/task-runtime.ts";
import { carriedPlansFold } from "../src/core/plan/plan-carry.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";
import { SYSTEM_TIMER_PORT, SYSTEM_TIMER_SOURCE } from "../src/core/util/timer-port.ts";
import { sha256Hex } from "../src/kernel/utils/sha256.ts";

it("repairs only provable worker decisions on recovery and on later starts without another objective turn", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-route-recovery-"));
	const sessionId = "parent";
	const openJournal = () => new OrchestrationEventStore({ sessionId, orchestrationHome: ownerOrchestrationHome(dir) });
	const store = openJournal();
	const runtime = new DurableTaskRuntime({ store });
	const ledger = new DecisionLedgerStore({ databasePath: join(dir, "decisions.sqlite") });
	let off: (() => void) | undefined;
	try {
		const { objectiveId } = runtime.createObjective({
			objectiveId: `session:${sessionId}`,
			title: "Investigation",
			description: "Collect a receipt",
		});
		const record = (cycleId: string, route = "retrieve", scope = objectiveId, session = sessionId) =>
			ledger.recordRoute({
				sessionId: session,
				cwd: dir,
				objectiveId: scope,
				cycleId,
				route,
				reasonCodes: [],
				decidedAt: 1,
				evidenceMarker: 1,
			});
		const read = (cycle: string, scope = objectiveId, session = sessionId) =>
			ledger
				.recentRoutes(session, scope, 64)
				.filter((row) => row.cycleId === cycle)
				.map((row) => row.executor);
		const prepare = (cycleId: string, origin = true) => {
			const taskId = `task-${cycleId}`;
			return runtime.prepareTaskAttempt(
				{ taskId, objectiveId, title: "Work", description: "Read", role: "implementer" },
				{
					taskId,
					profileId: "reader",
					instructions: "Read",
					resourcePointerIds: [],
					...(origin && {
						objectiveRouteOrigin: {
							sessionId,
							objectiveId,
							cycleId,
							executor: cycleId === "escalated" ? "worker:escalated" : "worker",
						},
					}),
				},
				"grant",
			).attempt;
		};
		const run = (cycle: string, origin = true) => {
			const { attemptId } = prepare(cycle, origin);
			const lease = runtime.leaseAttempt(attemptId, sessionId, 60_000);
			runtime.startAttempt(attemptId, lease.leaseId, lease.fencingToken);
			runtime.cancelAttempt(attemptId, "test_finished");
		};
		record("terminal");
		run("terminal");
		record("legacy");
		run("legacy", false);
		record("foreign", "retrieve", "other-objective");
		run("foreign");
		record("other-session", "retrieve", objectiveId, "foreign-session");
		run("other-session");
		record("stamp");
		ledger.noteRouteExecutor(sessionId, "stamp", "root", objectiveId);
		run("stamp");
		record("duplicate");
		record("duplicate");
		run("duplicate");
		record("wait", "wait_for_worker");
		run("wait");
		record("escalated", "escalate_capability");
		run("escalated");
		run("missing-row");
		record("later");
		const queued = prepare("later");
		const checkpoint = runtime.getSnapshot();
		store.compactIfNeeded(checkpoint.lastOrdinal, carriedPlansFold(checkpoint), undefined, true);
		const opened = openJournal();
		const reopenedRuntime = new DurableTaskRuntime({ store: opened });
		const host = { getSessionId: () => sessionId, systemOne: { getDecisionLedger: () => ledger } };
		const observe = () =>
			subscribeWorkerRouteStarts(
				opened,
				{ getTaskRuntimeSnapshot: () => reopenedRuntime.getSnapshot() },
				host,
				() => {},
			);
		off = observe();
		expect(read("terminal")).toEqual(["worker"]);
		expect(read("legacy")).toEqual([undefined]);
		expect(read("foreign", "other-objective")).toEqual([undefined]);
		expect(read("other-session", objectiveId, "foreign-session")).toEqual([undefined]);
		expect(read("stamp")).toEqual(["root"]);
		expect(read("duplicate")).toEqual([undefined, undefined]);
		expect(read("wait")).toEqual([undefined]);
		expect(read("escalated")).toEqual(["worker:escalated"]);
		expect(read("missing-row")).toEqual([]);
		expect(read("later")).toEqual([undefined]);
		const lease = reopenedRuntime.leaseAttempt(queued.attemptId, sessionId, 60_000);
		off();
		off = observe();
		expect(read("later")).toEqual([undefined]);
		reopenedRuntime.startAttempt(queued.attemptId, lease.leaseId, lease.fencingToken);
		expect(read("later")).toEqual(["worker"]);
		off();
		off = observe();
		expect(read("later")).toEqual(["worker"]);
		const terminal = checkpoint.tasks["task-terminal"]!;
		const archive = buildRetentionArchive({
			sessionId,
			cutoff: new Date().toISOString(),
			projection: projectionForStorage(checkpoint),
			selection: {
				objectiveIds: [],
				taskIds: [terminal.task.taskId],
				attemptIds: terminal.attemptIds,
				planIds: [],
				agentIds: [],
				dependents: { checkpointIds: [], notificationIds: [], approvalIds: [], planIds: [], subscriptionIds: [] },
				carry: new Map(),
				held: 0,
				truncated: false,
			},
		});
		writeRetentionArchive(retentionArchiveDir(store.rootDir), archive);
		const committed = [retentionArchiveId(archive.digest)];
		expect([...sessionRetentionArchives(store.rootDir, sessionId, undefined)]).toEqual([]);
		expect([...sessionRetentionArchives(store.rootDir, sessionId, "all")]).toEqual([archive]);
		expect([...sessionRetentionArchives(store.rootDir, "foreign-session", committed)]).toEqual([]);
		expect([...sessionRetentionArchives(store.rootDir, "foreign-session", "all")]).toEqual([]);
		const archivedLedger = new DecisionLedgerStore({ databasePath: ":memory:" });
		try {
			archivedLedger.recordRoute({
				sessionId,
				objectiveId,
				cycleId: "terminal",
				route: "retrieve",
				reasonCodes: [],
				cwd: dir,
				decidedAt: 1,
				evidenceMarker: 1,
			});
			const archivedExecutor = () => archivedLedger.recentRoutes(sessionId, objectiveId, 1)[0]?.executor;
			reconcileArchivedWorkerRouteStarts(sessionId, store.rootDir, ["ar-uncommitted"], () => archivedLedger);
			expect(archivedExecutor()).toBeUndefined();
			reconcileArchivedWorkerRouteStarts(sessionId, store.rootDir, committed, () => archivedLedger);
			expect(archivedExecutor()).toBe("worker");
		} finally {
			archivedLedger.close();
		}
	} finally {
		off?.();
		ledger.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

function nativeResult(objectiveId: string): WorkerResultContract {
	return {
		schemaVersion: 1,
		resultId: "R",
		objectiveId,
		taskId: "native-task",
		attemptId: "native-attempt",
		leaseId: "native-lease",
		fencingToken: 1,
		status: "completed",
		reasonCode: "done",
		summary: "Read",
		artifacts: [],
		evidence: [],
		errors: [],
		usage: { wallClockMs: 1, toolCalls: 1 },
		createdAt: "2026-11-26T12:00:00.000Z",
	};
}
it("keeps the native specialist's real attempt identity and requires a start before importing its result", async () => {
	const route = composeObjectiveRoute({
		objectiveId: "session:scope",
		cycleId: "S",
		semantic: { capabilityEscalationRequired: true },
	});
	const specialist = {
		workerRequest: {
			profileId: "reviewer",
			objectiveId: route.objective_id,
			instructions: "Read the function",
			requireExactModel: true,
			authority: { role: "explorer", model: { provider: "local", modelId: "small" }, thinkingLevel: "high" },
		},
		expert: { providerId: "local", modelId: "small" },
		spec: { mission: "Read the function", task_id: "requested-task" },
	} as MaterializedSpecialist;
	const result = nativeResult(route.objective_id);
	for (const admitted of [false, true]) {
		const record = {
			laneId: result.taskId,
			attemptId: result.attemptId,
			type: "worker" as const,
			status: admitted ? ("succeeded" as const) : ("canceled" as const),
			...(admitted && { firstStartedAt: result.createdAt }),
		};
		const read = vi.fn(() => result);
		const dispatch = new RealWorkerDispatcher({
			getAttemptResult: read,
			getOwnerRules: () => "Respect workspace rules",
			session: {
				sessionId: "parent",
				runWorkerDelegationOnce: async (request) => {
					expect(request).toMatchObject({
						...specialist.workerRequest,
						instructions: "Read the function\n\nRespect workspace rules",
						objectiveId: route.objective_id,
						objectiveRouteOrigin: {
							sessionId: "parent",
							objectiveId: route.objective_id,
							cycleId: "S",
							executor: "worker:escalated",
						},
					});
					return { started: true, record };
				},
			},
		});
		const actual = await dispatch.dispatchSpecialist({
			route,
			objectiveId: route.objective_id,
			specialist,
		});
		if (admitted) {
			expect(actual).toBe(result);
			expect(read).toHaveBeenCalledWith("native-attempt");
		} else {
			expect(actual).toMatchObject({ started: false });
			expect(read).not.toHaveBeenCalled();
		}
	}
});

it("delivers the first adaptive commit to cold subscribers through the same store adopted by workers", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-cold-orchestration-"));
	try {
		let time = 1700000000000;
		const port = vi.fn(() => ({ ...SYSTEM_TIMER_PORT, now: () => time }));
		const cache = new SessionOrchestrationCoreCache(() => ({
			orchestrationHome: ownerOrchestrationHome(dir),
			sessionId: "parent",
			timers: { ...SYSTEM_TIMER_SOURCE, port },
		}));
		const commits: string[] = [];
		const stop = cache.store.subscribe((event) => commits.push(event.occurredAt));
		expect(cache.existing()).toBeUndefined();
		expect(cache.peek()).toBeUndefined();
		const runtime = cache.get().lifecycle.ledger.runtime;
		time += 100;
		const objective = runtime.createObjective({ title: "Review", description: "Collect one receipt" });
		expect(commits).toEqual([new Date(time).toISOString()]);
		expect(objective.createdAt).toBe(commits[0]);
		expect(cache.existing()?.lifecycle.ledger.runtime).toBe(runtime);
		expect(port).toHaveBeenCalledExactlyOnceWith("orchestration");
		stop();
		runtime.createObjective({ title: "Review", description: "After unsubscribe" });
		expect(commits).toHaveLength(1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each(["valid", "digest", "path", "attempt"] as const)(
	"publishes only the exact capability file proved by its native worker (%s)",
	async (mode) => {
		const root = mkdtempSync(join(tmpdir(), "pi-published-"));
		const spec = { capability_id: "build", kind: "ephemeral_script", purpose: "format data" } as CapabilitySpec;
		const target = capabilityArtifactPath(root, spec.capability_id);
		const result = nativeResult("obj-cap-build");
		let stage = "";
		const code = "export const format = String;";
		try {
			const workerDispatcher = new RealWorkerDispatcher({
				getAttemptResult: () => (mode === "attempt" ? { ...result, attemptId: "foreign" } : result),
				session: {
					runWorkerDelegationOnce: async (request) => {
						expect(startsOwnWorker(request)).toBe(true);
						expect(request).toMatchObject({
							profileId: "isolated",
							delegationObjectiveId: result.objectiveId,
							requireExactModel: true,
							authority: { model: { provider: "local", modelId: "small" } },
						});
						const path = capabilityArtifactPath(stage, spec.capability_id);
						expect(request.instructions).toContain(path);
						expect(request.instructions).not.toContain(target);
						writeFileSync(path, code);
						const file = {
							artifactId: "source",
							kind: "file" as const,
							uri: pathToFileURL(path).href,
							digest: sha256Hex(code),
							createdAt: result.createdAt,
						};
						result.artifacts = [
							{ ...file, artifactId: "unrelated", uri: pathToFileURL(join(stage, "extra.mjs")).href },
							...(mode === "path" ? [] : [{ ...file, digest: mode === "digest" ? "stale" : file.digest }]),
						];
						return {
							started: true,
							record: {
								laneId: result.taskId,
								attemptId: result.attemptId,
								type: "worker",
								firstStartedAt: result.createdAt,
								status: "succeeded",
							},
						};
					},
				},
			});
			const builder = new RealCapabilityBuilder({
				capabilityArtifactRoot: root,
				workerDispatcher,
				taskProfiles: {
					inspectTaskProfileOptions: () => ({
						baseProfiles: [],
						models: [],
						inheritedToolNames: ["read", "write"],
					}),
					createTaskProfile: (input) => {
						expect(input.workspaceOnly).toBe(true);
						stage = input.path!;
						return { created: true, profileId: "isolated" };
					},
				},
			});
			const run = builder.build(spec, undefined, { provider: "local", model_id: "small" });
			if (mode === "valid") {
				await expect(run).resolves.toMatchObject({
					code,
					artifactUri: pathToFileURL(target).href,
					builderEvidence: { attemptId: result.attemptId },
				});
				expect(readFileSync(target, "utf8")).toBe(code);
				const verifier = new RealMechanicalVerifier({ cwd: root, proofRunner: { runProof: vi.fn() } });
				const verification = await verifier.verifyCandidate(
					{ ...(await run), code: "different payload" },
					{ ...spec, denied_behavior: [] },
				);
				expect(verification.failures).toContain("Candidate code does not match its artifact digest");
			} else {
				await expect(run).rejects.toThrow(
					mode === "attempt" ? /lineage/ : mode === "digest" ? /digest mismatch/ : /did not prove/,
				);
				expect(existsSync(target)).toBe(false);
			}
			expect(stage).toBeTruthy();
			expect(existsSync(stage)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);
