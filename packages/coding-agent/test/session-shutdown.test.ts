import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { readAccountingProjection } from "../src/core/cost/accounting-history.ts";
import { SPAWNED_USAGE_CUSTOM_TYPE } from "../src/core/cost/usage-records.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionRuntimeAdmissionController } from "../src/core/session-runtime-admission-controller.ts";
import {
	CLOSING_RUN_SETTLE_MS,
	NON_CRITICAL_SHUTDOWN_STEP_MS,
	runBoundedShutdownStep,
	settleClosingSessionMemory,
	waitForProcessRuntimeShutdown,
	watchSessionActivation,
} from "../src/core/session-shutdown.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { stateFile } from "../src/core/storage/agent-paths.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import { openSqliteStore, SessionUsageLedger } from "../src/core/storage/sqlite-store.ts";
import { RuntimeGenerationAdmission } from "../src/core/util/runtime-generation-admission.ts";
import { orchestrationHomeHoldsSession } from "../src/kernel/session/session-bundle-lifecycle.ts";
import { ownerOrchestrationHome, ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { createEmptyUsage } from "../src/kernel/usage.ts";
import { sha256Hex } from "../src/kernel/utils/sha256.ts";
import { SIGNAL_SHUTDOWN_DEADLINE_MS } from "../src/modes/interactive/signal-lifecycle.ts";

async function createShutdownSession(cwd: string, agentDir: string, sessionManager?: SessionManager) {
	const settingsManager = SettingsManager.inMemory({
		memorySystem: "okf",
		systemOne: { enabled: false },
		proactivity: { enabled: false },
		autoLearn: { enabled: false },
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd,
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
	return createAgentSession({
		cwd,
		agentDir,
		sessionManager,
		settingsManager,
		resourceLoader,
		model: getModel("openai", "gpt-4.1"),
		authStorage: AuthStorage.inMemory({ openai: { type: "api_key", key: "synthetic-shutdown-fixture" } }),
	});
}

it("reconciles a charge persisted by memory shutdown after the session stops accepting work", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-shutdown-usage-"));
	const agentDir = join(cwd, "agent");
	try {
		const manager = SessionManager.create(cwd, ownerSessionStorageRoots(agentDir), join(cwd, "sessions"));
		manager.appendMessage({ role: "user", content: "Shutdown fixture", timestamp: Date.now() });
		manager.flushBufferedEntries();
		const file = manager.getSessionFile()!;
		const { session } = await createShutdownSession(cwd, agentDir, manager);
		try {
			session.getSessionStats();
			await vi.waitFor(
				() => {
					expect(session.getDurableCumulativeUsage()).toMatchObject({ settled: true, usage: { totalTokens: 0 } });
				},
				{ timeout: 5_000 },
			);
			expect(await readAccountingProjection(file, { exactSource: true })).toBeUndefined();
			const memory = session["_memory"];
			const shutdown = memory.shutdown.bind(memory);
			vi.spyOn(memory, "shutdown").mockImplementation(async () => {
				await shutdown();
				expect(session["_disposed"]).toBe(true);
				const usage = createEmptyUsage();
				usage.input = usage.totalTokens = 17;
				usage.cost.input = usage.cost.total = 0.25;
				manager.appendCustomEntry(SPAWNED_USAGE_CUSTOM_TYPE, { reportId: "shutdown-charge", usage });
				manager.flushBufferedEntries();
			});
		} finally {
			await session.disposeAndWait();
		}
		const bytes = readFileSync(file);
		const projection = await readAccountingProjection(file, { exactSource: true });
		expect(projection?.source).toEqual({ path: file, size: bytes.length, sha256: sha256Hex(bytes) });
		const store = openSqliteStore({ databasePath: stateFile(agentDir, "session-usage-ledger.sqlite") });
		try {
			const ledger = new SessionUsageLedger(store.database);
			expect(ledger.getSessionSource(file)).toMatchObject({
				sessionId: manager.getSessionId(),
				sourceSize: bytes.length,
				complete: true,
			});
			expect(
				store.database.prepare("SELECT event_id, total_tokens, spawned_cost FROM session_usage_ledger").all(),
			).toEqual([{ event_id: "spawned:shutdown-charge", total_tokens: 17, spawned_cost: 0.25 }]);
		} finally {
			store.close();
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

it("still reports the worker settlement failure after the independent producer grace expires", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-shutdown-fixture-"));
	const agentDir = join(cwd, "agent");
	try {
		const { session } = await createShutdownSession(cwd, agentDir);
		const workerSettlement = Promise.withResolvers<void>();
		const ledger = session["_providerAdmissionLedger"];
		const memory = session["_memory"];
		const closeMemory = memory.shutdown.bind(memory);
		const account = "summary-fixture";
		ledger.acquire(account, "background");
		const release = vi.spyOn(ledger, "releaseAll");
		const duringShutdown: number[] = [];
		vi.spyOn(memory, "shutdown").mockImplementation(async () => {
			duringShutdown.push(ledger.countInflight(account).total);
			await closeMemory();
			duringShutdown.push(ledger.countInflight(account).total);
		});
		const failure = new Error("Worker fixture attempt physical settlement timed out after 5000ms");
		const closeLanes = session.backgroundLanes.abortInFlightLanes.bind(session.backgroundLanes);
		const abort = vi
			.spyOn(session.backgroundLanes, "abortInFlightLanes")
			.mockImplementation(() => Promise.all([closeLanes(), workerSettlement.promise]).then(() => undefined));
		const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		try {
			const disposal = session.disposeAndWait();
			const rejected = expect(disposal).rejects.toBe(failure);
			await vi.advanceTimersByTimeAsync(CLOSING_RUN_SETTLE_MS + 1);
			expect(abort).toHaveBeenCalledOnce();
			workerSettlement.reject(failure);
			await rejected;
		} finally {
			workerSettlement.resolve();
			vi.useRealTimers();
			await session.disposeAndWait().catch(() => undefined);
			await vi.waitFor(
				() => {
					expect(orchestrationHomeHoldsSession(ownerOrchestrationHome(agentDir), session.sessionId)).toBe(false);
				},
				{ timeout: 5_000 },
			);
			abort.mockRestore();
			warning.mockRestore();
		}
		// A worker rejection can precede physical memory cleanup. The bundle stays held until both have ended.
		expect(duringShutdown).toEqual([1, 1]);
		expect(release).toHaveBeenCalledOnce();
		expect(ledger.countInflight(account).total).toBe(0);
	} finally {
		rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

it("shares the quit grace across stalled producers and still closes the consumers", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	try {
		const stalled = new Promise<void>(() => {});
		const holdLateWork = vi.fn();
		const holdWarning = vi.fn();
		const shutdownMemory = vi.fn(async () => {});
		const disposeSemanticUsage = vi.fn();
		const closing = settleClosingSessionMemory({
			waitForAgentIdle: () => stalled,
			settleReflectionTurn: () => stalled,
			settleCompaction: async () => {},
			settleOwnerGoalIntent: () => stalled,
			settleRoutineIntake: async () => {},
			releaseAgentConsumer: () => {},
			holdLateWork,
			holdWarning,
			shutdownMemory,
			disposeSemanticUsage,
		});
		// Allow the immediate timers reached once the shared grace expires.
		await vi.advanceTimersByTimeAsync(CLOSING_RUN_SETTLE_MS + 5);
		expect(shutdownMemory).toHaveBeenCalledOnce();
		await closing;
		expect(holdLateWork).toHaveBeenCalledTimes(3);
		expect(holdWarning).toHaveBeenCalledTimes(3);
		expect(disposeSemanticUsage).toHaveBeenCalledOnce();
	} finally {
		vi.useRealTimers();
	}
});

it("gives session shutdown cleanup a 20s deadline and bounds stalling non-critical teardown steps", async () => {
	expect(SIGNAL_SHUTDOWN_DEADLINE_MS).toBe(20_000);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		const stalled = new Promise<void>(() => {});
		const step = runBoundedShutdownStep("stalled hook", () => stalled, NON_CRITICAL_SHUTDOWN_STEP_MS);
		const expectation = expect(step).rejects.toThrow("stalled hook exceeded");
		await vi.advanceTimersByTimeAsync(NON_CRITICAL_SHUTDOWN_STEP_MS + 5);
		await expectation;
	} finally {
		vi.useRealTimers();
	}
});

it.each([false, true])("releases consumers once in order after memory settles (overdue %s)", async (overdue) => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	try {
		const memory = Promise.withResolvers<void>();
		const late: Promise<void>[] = [];
		const released: string[] = [];
		const settle = async () => {};
		const closing = settleClosingSessionMemory({
			waitForAgentIdle: settle,
			settleReflectionTurn: settle,
			settleCompaction: settle,
			settleOwnerGoalIntent: settle,
			settleRoutineIntake: settle,
			releaseAgentConsumer() {},
			shutdownMemory: () => memory.promise,
			disposeSemanticUsage() {
				released.push("usage");
			},
			async settleBackgroundLanes() {
				released.push("lanes");
			},
			async disposeAnalytics() {
				released.push("analytics");
			},
			holdWarning() {},
			holdLateWork: (work) => late.push(work),
		});
		if (overdue) {
			await vi.advanceTimersByTimeAsync(CLOSING_RUN_SETTLE_MS + 1);
			await closing;
			expect(late).toHaveLength(1);
			expect(released).toEqual([]);
			memory.resolve();
			await Promise.all(late);
		} else {
			const failure = new Error("memory shutdown failed");
			const rejection = expect(closing).rejects.toBe(failure);
			await vi.advanceTimersByTimeAsync(0);
			memory.reject(failure);
			await rejection;
			expect(late).toHaveLength(0);
		}
		expect(released).toEqual(["usage", "lanes", "analytics"]);
	} finally {
		vi.useRealTimers();
	}
});

it("closes runtime admission at the signal budget and observes physical cleanup failures", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	try {
		const disposal = Promise.withResolvers<void>();
		const closeAdmission = vi.fn();
		const waiting = waitForProcessRuntimeShutdown(disposal.promise, 50, closeAdmission);
		const timeout = expect(waiting).rejects.toThrow("exceeded the signal shutdown budget");
		await vi.advanceTimersByTimeAsync(49);
		expect(closeAdmission).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await timeout;
		expect(closeAdmission).toHaveBeenCalledOnce();
		const failure = new Error("late fixture failure");
		disposal.reject(failure);
		await Promise.resolve();
		expect(warning).toHaveBeenCalledWith(failure);
	} finally {
		warning.mockRestore();
		vi.useRealTimers();
	}
});

it("closes an initializing session on signal until the activation hands it back", () => {
	const activation = new AbortController();
	const session = { dispose: vi.fn() };
	using _watch = watchSessionActivation(session, activation.signal);
	expect(session.dispose).not.toHaveBeenCalled();
	activation.abort();
	expect(session.dispose).toHaveBeenCalledOnce();
});

it("holds a synchronous resource reader through failure and honors accepted candidate authority during close", () => {
	const admission = new RuntimeGenerationAdmission();
	const session = new SessionRuntimeAdmissionController(admission, () => {});
	const replace = () => admission.tryBeginMutation({ action: "replace" });
	const write = vi.fn(() => "changed");
	expect(() =>
		session.mutateResources("fixture", () => {
			expect(replace).toThrow("resource:fixture");
			throw new Error("write failed");
		}),
	).toThrow("write failed");
	const writer = replace();
	try {
		expect(() => session.mutateResources("fixture", write)).toThrow(
			"Cannot change fixture during runtime generation replacement.",
		);
		expect(write).not.toHaveBeenCalled();
		session.close();
		expect(() => session.mutateResources("fixture", write)).toThrow("Session disposed");
		expect(session.mutateResources("fixture", write, () => writer.assertCurrent())).toBe("changed");
		expect(write).toHaveBeenCalledOnce();
	} finally {
		writer.release();
	}
});

it("awaits required cleanup past the producer deadline when inputs settle in time", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	try {
		const controller = new SessionRuntimeAdmissionController(new RuntimeGenerationAdmission(), () => {});
		const input = Promise.withResolvers<void>();
		const cleanup = Promise.withResolvers<void>();
		const finish = vi.fn(() => cleanup.promise);
		const closing = controller.finishClose({ input: input.promise }, finish);
		const failure = new Error("required cleanup failed");
		const expected = expect(closing).rejects.toMatchObject({ errors: [failure] });
		await vi.advanceTimersByTimeAsync(CLOSING_RUN_SETTLE_MS - 1);
		input.resolve();
		await vi.advanceTimersByTimeAsync(CLOSING_RUN_SETTLE_MS);
		expect(finish).toHaveBeenCalledOnce();
		expect(warning).not.toHaveBeenCalled();
		cleanup.reject(failure);
		await expected;
	} finally {
		warning.mockRestore();
		vi.useRealTimers();
	}
});

it("keeps the bundle until deferred input, mutation and any newly enrolled cleanup settle", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	try {
		const release = vi.fn();
		const controller = new SessionRuntimeAdmissionController(new RuntimeGenerationAdmission(), () => {}, { release });
		const input = Promise.withResolvers<void>();
		const mutation = Promise.withResolvers<void>();
		const cleanup = Promise.withResolvers<void>();
		const finish = vi.fn(async () => controller.holdBundleUntil(cleanup.promise));
		const closing = controller.finishClose({ input: input.promise, mutation: mutation.promise }, finish);
		await vi.advanceTimersByTimeAsync(CLOSING_RUN_SETTLE_MS);
		await closing;
		controller.releaseBundle();
		input.resolve();
		await vi.advanceTimersByTimeAsync(1);
		expect(finish).not.toHaveBeenCalled();
		mutation.resolve();
		await vi.advanceTimersByTimeAsync(1);
		expect(finish).toHaveBeenCalledOnce();
		expect(release).not.toHaveBeenCalled();
		cleanup.resolve();
		await vi.advanceTimersByTimeAsync(1);
		expect(release).toHaveBeenCalledOnce();
	} finally {
		warning.mockRestore();
		vi.useRealTimers();
	}
});

it.each([false, true])(
	"names only pending shutdown consumers and preserves late cleanup, rejection=%s",
	async (reject) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		try {
			const release = vi.fn();
			const controller = new SessionRuntimeAdmissionController(new RuntimeGenerationAdmission(), () => {}, {
				release,
			});
			const tools = Promise.withResolvers<void>();
			const lanes = Promise.withResolvers<void>();
			const failure = new Error("lane cleanup failed");
			const finish = vi.fn();
			const closing = controller.finishClose(
				{
					"agent run": Promise.resolve(),
					compaction: Promise.resolve(),
					"background tools": tools.promise,
					"worker lanes": lanes.promise,
				},
				finish,
				"context storage consumers",
			);
			if (reject) lanes.reject(failure);
			else lanes.resolve();
			await vi.advanceTimersByTimeAsync(CLOSING_RUN_SETTLE_MS - 1);
			expect(warning).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			await closing;
			expect(warning).toHaveBeenCalledExactlyOnceWith(
				"context storage consumers is still settling after session shutdown (background tools)",
			);
			controller.releaseBundle();
			expect(finish).not.toHaveBeenCalled();
			expect(release).not.toHaveBeenCalled();
			tools.resolve();
			await vi.advanceTimersByTimeAsync(1);
			expect(finish).toHaveBeenCalledOnce();
			expect(release).toHaveBeenCalledOnce();
			if (reject) expect(warning).toHaveBeenLastCalledWith(expect.objectContaining({ errors: [failure] }));
			else expect(warning).toHaveBeenCalledOnce();
		} finally {
			warning.mockRestore();
			vi.useRealTimers();
		}
	},
);

it("reports a late cleanup failure and still releases the bundle after physical settlement", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	try {
		const release = vi.fn();
		const controller = new SessionRuntimeAdmissionController(new RuntimeGenerationAdmission(), () => {}, { release });
		const work = Promise.withResolvers<void>();
		const closing = controller.settleForClose("fixture", work.promise);
		await vi.advanceTimersByTimeAsync(CLOSING_RUN_SETTLE_MS);
		await closing;
		controller.releaseBundle();
		expect(release).not.toHaveBeenCalled();
		const failure = new Error("late cleanup failed");
		work.reject(failure);
		await vi.advanceTimersByTimeAsync(1);
		expect(warning).toHaveBeenCalledWith(failure);
		expect(release).toHaveBeenCalledOnce();
	} finally {
		warning.mockRestore();
		vi.useRealTimers();
	}
});

it("preserves an early rejection and observes late failure after the shutdown deadline", async () => {
	const failure = new Error("hook failed");
	await expect(runBoundedShutdownStep("early", () => Promise.reject(failure))).rejects.toBe(failure);
	vi.useFakeTimers();
	try {
		const late = Promise.withResolvers<void>();
		const shutdown = runBoundedShutdownStep("late", () => late.promise, 10);
		const expired = expect(shutdown).rejects.toThrow("late exceeded 10ms during runtime shutdown");
		await vi.advanceTimersByTimeAsync(10);
		await expired;
		late.reject(failure);
		await Promise.resolve();
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});
