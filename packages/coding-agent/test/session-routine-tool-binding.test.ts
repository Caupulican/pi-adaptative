import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { createAgentSession } from "../src/core/sdk.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import type { RoutineCallFacts } from "../src/core/tool-capability-policy.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

it("supplies routine facts only for the active built-in tool", async () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-routine-binding-"));
	const cwd = home.path;
	const agentDir = join(cwd, "agent");
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		model: getModel("openai-codex", "gpt-6.3-astra"),
		authStorage: AuthStorage.inMemory(),
		sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(agentDir), cwd),
		settingsManager: SettingsManager.inMemory({
			memorySystem: "okf",
			autoLearn: { enabled: false },
			proactivity: { enabled: false },
		}),
		systemOneEnabled: false,
	});
	try {
		const internals = session as unknown as {
			_runtimeBuilder: { getToolSourceInfo(name: string): { source: string } | undefined };
			_backgroundLanes: { toolCallFacts(name: string, args: unknown): RoutineCallFacts | undefined };
			_toolGate: { deps: { toolCallFacts(name: string, args: unknown): RoutineCallFacts | undefined } };
		};
		const source = vi.spyOn(internals._runtimeBuilder, "getToolSourceInfo");
		const facts: RoutineCallFacts = { tool: "routine", targetRunsWorkers: false };
		const owner = vi.spyOn(internals._backgroundLanes, "toolCallFacts").mockReturnValue(facts);
		const call = () => internals._toolGate.deps.toolCallFacts("routine", { action: "run" });
		source.mockReturnValue({ source: "builtin" });
		expect(call()).toBe(facts);
		for (const replacement of [{ source: "extension" }, { source: "sdk" }, undefined]) {
			source.mockReturnValue(replacement);
			expect(call()).toBeUndefined();
		}
		expect(owner).toHaveBeenCalledTimes(1);
	} finally {
		await session.disposeAndWait();
	}
});
