import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { killTree, killTreeNow, registerOwnedProcessGroupReaper } from "../src/kernel/reliability/process-tree.ts";

it.skipIf(process.platform === "win32")("keeps the exit grace after the spawned child's streams close", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const pid = 1_000_000_000;
	const signal = vi.spyOn(process, "kill").mockReturnValue(true);
	try {
		const child = Object.assign(new EventEmitter(), {
			pid,
			exitCode: null as number | null,
			signalCode: null,
			unref() {},
		});
		const owned = child as unknown as ChildProcess;
		let groupGone = false;
		const reap = vi.fn((signal: "SIGTERM" | "SIGKILL" | 0) =>
			signal === 0 && groupGone ? { success: false, gone: true } : { success: true },
		);
		registerOwnedProcessGroupReaper(owned, reap);
		const settled = killTree(owned, { graceMs: 100 });
		expect(signal).toHaveBeenCalledWith(-pid, "SIGTERM");
		child.exitCode = 0;
		child.emit("exit", 0);
		child.emit("close", 0);
		await vi.advanceTimersByTimeAsync(99);
		expect(reap).not.toHaveBeenCalledWith("SIGKILL");
		await vi.advanceTimersByTimeAsync(1);
		expect(reap).toHaveBeenCalledWith("SIGKILL");
		groupGone = true;
		await vi.advanceTimersByTimeAsync(1_000);
		await expect(settled).resolves.toBe("killed");

		groupGone = false;
		reap.mockClear();
		const afterClose = killTree(owned, { graceMs: 100 });
		expect(reap).toHaveBeenCalledWith("SIGTERM");
		expect(reap).not.toHaveBeenCalledWith("SIGKILL");
		await vi.advanceTimersByTimeAsync(1_100);
		await expect(afterClose).resolves.toBe("failed");
		expect(killTreeNow(owned).success).toBe(true);
	} finally {
		signal.mockRestore();
		vi.useRealTimers();
	}
});
