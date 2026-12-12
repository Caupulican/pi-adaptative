import { expect, it, vi } from "vitest";
import {
	AgentSessionRuntime,
	type CreateAgentSessionRuntimeResult,
	prepareAgentSessionRuntime,
} from "../src/core/agent-session-runtime.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

function runtimeFixture(onActivate?: () => Promise<void>) {
	const cwd = process.cwd();
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(cwd), cwd);
	const closed: number[] = [];
	const reasons: string[] = [];
	const result = (sessionManager: SessionManager, generation: number) =>
		({
			sessionManager,
			session: {
				disposeAndWait: async () => {
					closed.push(generation);
				},
				takeUndeliveredWarnings: () => [],
			},
			getExtensionRunner: () => ({ hasHandlers: () => false }),
			services: { cwd, agentDir: cwd },
			diagnostics: [],
		}) as unknown as CreateAgentSessionRuntimeResult;
	const runtime = new AgentSessionRuntime(
		result(manager, 0),
		async ({ sessionStartEvent }) => {
			const generation = reasons.push(sessionStartEvent!.reason);
			return prepareAgentSessionRuntime({
				activate: async (next) => {
					await onActivate?.();
					return result(next, generation);
				},
				dispose: () => {},
			});
		},
		() => {},
	);
	const resource = { start: vi.fn(async () => {}), stop: vi.fn() };
	runtime.registerSessionResource(resource);
	return { runtime, manager, closed, reasons, resource };
}

it("reconstructs the previous owner after an in-memory fork fails to bind", async () => {
	const { runtime, manager, closed, reasons, resource } = runtimeFixture();
	const entry = manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const rebound: SessionManager[] = [];
	runtime.setRebindSession(async () => {
		rebound.push(runtime.sessionManager);
		if (rebound.length === 1) throw new Error("rebind failed");
	});
	await expect(runtime.fork(entry)).rejects.toMatchObject({ phase: "activation", recovered: true });
	expect(reasons).toEqual(["fork", "resume"]);
	expect(rebound[0]!.isPersisted()).toBe(false);
	expect(rebound[0]!.getEntryCount()).toBe(0);
	expect(runtime.sessionManager).toBe(manager);
	expect(resource.start).toHaveBeenCalledExactlyOnceWith(runtime.session, runtime);
	await runtime.dispose();
	expect(closed).toEqual([0, 1, 2]);
});

it("owns an activation returned after shutdown without retiring the predecessor twice", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { runtime, closed, reasons, resource } = runtimeFixture(() => {
		entered.resolve();
		return release.promise;
	});
	const replacement = runtime.newSession();
	await entered.promise;
	await expect(runtime.newSession()).rejects.toThrow("already in progress");
	const quitting = runtime.dispose({ remainingMs: 10_000 });
	release.resolve();
	await expect(replacement).rejects.toMatchObject({ phase: "activation", recovered: false });
	await quitting;
	expect(reasons).toEqual(["new"]);
	expect(closed).toEqual([0, 1]);
	expect(resource.start).not.toHaveBeenCalled();
	expect(resource.stop).toHaveBeenCalledTimes(1);
});

it("retries only the resource whose cleanup failed after rollback restarted it", async () => {
	const { runtime, closed, resource } = runtimeFixture();
	runtime.setRebindSession(
		vi.fn().mockRejectedValueOnce(new Error("candidate rejected")).mockResolvedValue(undefined),
	);
	const next = {
		start: vi.fn(async () => {
			throw new Error("restore start failed");
		}),
		stop: vi.fn(),
	};
	runtime.registerSessionResource(next);
	resource.stop.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("cleanup failed"));
	await expect(runtime.newSession()).rejects.toMatchObject({ phase: "activation", recovered: false });
	expect(resource.start).toHaveBeenCalledOnce();
	expect(resource.stop).toHaveBeenCalledTimes(2);
	await runtime.dispose();
	expect(resource.stop).toHaveBeenCalledTimes(3);
	expect(next.stop).toHaveBeenCalledTimes(2);
	expect(closed).toEqual([0, 1, 2]);
});
