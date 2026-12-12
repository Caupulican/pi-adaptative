import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { startEpochWatcher } from "../src/core/worktree-sync/watcher.ts";
import { watchWithErrorHandler } from "../src/utils/fs-watch.ts";

vi.mock("node:fs/promises", () => ({ readFile: vi.fn() }));
vi.mock("../src/utils/fs-watch.ts", () => ({ watchWithErrorHandler: vi.fn() }));

it("drops an epoch advance read across stop even after an earlier live advance", async () => {
	vi.useFakeTimers();
	try {
		const epoch = (value: number) => JSON.stringify({ epoch: value, changedPaths: [] });
		const pending = Promise.withResolvers<string>();
		vi.mocked(readFile)
			.mockResolvedValueOnce(epoch(1))
			.mockResolvedValueOnce(epoch(2))
			.mockReturnValueOnce(pending.promise);
		const notify = vi.fn();
		const watcher = startEpochWatcher({ epochFile: "epoch.json", laneKey: "mine", notify, debounceMs: 1 });
		const changed = vi.mocked(watchWithErrorHandler).mock.calls[0]![1];
		changed("rename", "epoch.json");
		await vi.advanceTimersByTimeAsync(1);
		expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("epoch 2"));
		changed("rename", "epoch.json");
		await vi.advanceTimersByTimeAsync(1);
		expect(readFile).toHaveBeenCalledTimes(3);
		watcher.stop();
		pending.resolve(epoch(3));
		await vi.advanceTimersByTimeAsync(0);
		expect(notify).toHaveBeenCalledOnce();
	} finally {
		vi.useRealTimers();
	}
});
