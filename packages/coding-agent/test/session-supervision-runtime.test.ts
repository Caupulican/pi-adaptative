import { expect, it, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import type { ActiveSessionContext } from "../src/core/agent-session-runtime.ts";
import { startProcessMatrixRuntime } from "../src/core/process-matrix/runtime.ts";
import { SessionSupervisionRuntime } from "../src/core/session-supervision-runtime.ts";
import { startWorktreeSyncRuntime } from "../src/core/worktree-sync/runtime.ts";

vi.mock("../src/core/collaboration/peer-context.ts", () => ({ createCollaborationPeerContext: vi.fn() }));
vi.mock("../src/core/worktree-sync/runtime.ts", () => ({ startWorktreeSyncRuntime: vi.fn() }));
vi.mock("../src/core/process-matrix/runtime.ts", () => ({
	CLOCK_JUMP_CUSTOM_TYPE: "clock-jump",
	getOrchestrationAgentId: vi.fn(),
	getProcessTaskRef: vi.fn(),
	startProcessMatrixRuntime: vi.fn(),
}));

function fixture() {
	const resumeWorker = vi.fn();
	const requestExit = vi.fn();
	const runtime = new SessionSupervisionRuntime({
		agentDir: "fixture",
		observeProcess: vi.fn(),
		resumeWorker,
		onDiagnostic: vi.fn(),
		requestExit,
	});
	const sendCustomMessage = vi.fn();
	const appendCustomEntry = vi.fn();
	const session = { sendCustomMessage, getGoalStateSnapshot: vi.fn() } as unknown as AgentSession;
	const context = {
		sessionManager: {
			getSessionId: () => "session",
			getSessionFile: vi.fn(),
			getSessionDir: () => "sessions",
			getCwd: process.cwd,
			appendCustomEntry,
		},
		services: {
			settingsManager: {
				getActiveOrchestrationProfile: vi.fn(),
				getActiveResourceProfileNames: () => [],
				getProcessMatrixSettings: vi.fn(),
			},
		},
	} as unknown as ActiveSessionContext;
	const worktree = vi.mocked(startWorktreeSyncRuntime).mockReset();
	const matrix = vi.mocked(startProcessMatrixRuntime).mockReset();
	return {
		runtime,
		start: () => runtime.start(session, context),
		sendCustomMessage,
		appendCustomEntry,
		resumeWorker,
		requestExit,
		worktree,
		matrix,
	};
}

it("skips superseded starts and fences pending callbacks even when reactivating the same session", async () => {
	const { runtime, start, sendCustomMessage, appendCustomEntry, resumeWorker, requestExit, worktree, matrix } =
		fixture();
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const stopWatcher = vi.fn();
	const stopMatrix = vi.fn();
	worktree.mockResolvedValue({ stop: stopWatcher }).mockImplementationOnce(async () => {
		entered.resolve();
		await finish.promise;
		return { stop: stopWatcher };
	});
	matrix.mockResolvedValue({ stop: stopMatrix, waitForIdle: async () => "idle" });
	const pending = start();
	await entered.promise;
	const first = matrix.mock.calls[0]![0];
	const skipped = start();
	const replacement = start();
	worktree.mock.calls[0]![0].notify("stale watcher");
	await expect(first.notify("terminal")).rejects.toThrow("superseded");
	first.recordClockJump!({ previousTickAt: "before", tickAt: "after", intervalMs: 10, gapMs: 100 });
	await expect(first.resumeWorker!({ agent: first.agent, lastCode: "resumable" })).resolves.toMatchObject({
		started: false,
	});
	await first.requestExit();
	for (const effect of [sendCustomMessage, appendCustomEntry, resumeWorker, requestExit])
		expect(effect).not.toHaveBeenCalled();
	finish.resolve();
	await Promise.all([pending, skipped, replacement]);
	expect(matrix).toHaveBeenCalledTimes(2);
	expect(worktree).toHaveBeenCalledTimes(2);
	expect(stopWatcher).toHaveBeenCalledOnce();
	expect(stopMatrix).toHaveBeenCalledOnce();
	const active = matrix.mock.calls[1]![0];
	await active.notify("current");
	expect(sendCustomMessage).toHaveBeenCalledExactlyOnceWith(
		{ customType: "process-matrix-notice", content: "current", display: true },
		{ triggerTurn: true, deliverAs: "steer" },
	);
	const stopped = runtime.stop();
	await expect(active.notify("late")).rejects.toThrow("superseded");
	await stopped;
	expect(stopWatcher).toHaveBeenCalledTimes(2);
	expect(stopMatrix).toHaveBeenCalledTimes(2);
});

it("invalidates a partially installed generation before rollback and preserves both failures", async () => {
	const { start, sendCustomMessage, worktree, matrix } = fixture();
	const failed = new Error("startup");
	const cleanup = new Error("rollback");
	worktree.mockImplementation(async ({ notify }) => ({
		stop() {
			notify("during rollback");
			throw cleanup;
		},
	}));
	matrix.mockImplementation(() => {
		throw failed;
	});
	await expect(start()).rejects.toMatchObject({ errors: [failed, cleanup] });
	expect(sendCustomMessage).not.toHaveBeenCalled();
});
