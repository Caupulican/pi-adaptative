import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { HarnessNoticeController } from "../src/core/harness-notice.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

it.each([true, false])("shares an in-flight notice when its reason recurs before save (kept %s)", async (kept) => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()));
	const keep = vi.fn(() => kept);
	const notices = new HarnessNoticeController({
		getSessionManager: () => manager,
		destination: { kind: "owner-line", line: { heldIds: () => new Set(), keep } },
		deliver: async () => {
			throw new Error("Unexpected transcript delivery");
		},
		warn: vi.fn(),
	});
	const lost = vi.fn();
	try {
		for (const reason of ["a", "b", "a"])
			notices.observe("worker-login", () => ({ reason, text: reason }), reason === "a" ? lost : undefined);
		await setImmediate();
		expect(keep).toHaveBeenCalledTimes(2);
		expect(notices.observedStates().unsaved).toBe(0);
		expect(lost).toHaveBeenCalledTimes(kept ? 0 : 2);
	} finally {
		notices.close();
	}
});
