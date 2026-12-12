import { vi } from "vitest";
import {
	AgentSessionRuntime,
	type CreateAgentSessionRuntimeResult,
	prepareAgentSessionRuntime,
} from "../../src/core/agent-session-runtime.ts";
import { ownerSessionStorageRoots } from "../../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../../src/kernel/session/session-manager.ts";

export function runtimeFixture(
	onActivate?: () => Promise<void>,
	manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd()),
) {
	const cwd = manager.getCwd();
	const closed: number[] = [];
	const reasons: string[] = [];
	const result = (sessionManager: SessionManager, generation: number) =>
		({
			sessionManager,
			session: {
				sessionFile: sessionManager.getSessionFile(),
				disposeAndWait: async () => {
					closed.push(generation);
				},
				takeUndeliveredWarnings: () => [],
			},
			getExtensionRunner: () => ({ hasHandlers: () => false }),
			services: { cwd, agentDir: sessionManager.getStorageRoots().agentDir },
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
