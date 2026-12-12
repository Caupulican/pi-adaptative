import { EventEmitter } from "node:events";
import { type FSWatcher, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CANCEL_EXTENSION, recordFileName } from "../src/core/remote/job-record-name.ts";
import { DirectoryWatch } from "../src/core/remote/store-watch.ts";
import { harnessLog } from "../src/kernel/harness-log.ts";
import { FS_WATCH_RETRY_DELAY_MS, fsWatchSeam } from "../src/utils/fs-watch.ts";

it("rearms only missing job directories and ignores stale callbacks across stop and restart", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-job-watch-"));
	const inbox = join(root, "in");
	const outbox = join(root, "out");
	const changed = vi.fn();
	const watch = new DirectoryWatch([inbox, outbox], changed);
	const opened: FSWatcher[] = [];
	let unavailable = true;
	vi.useFakeTimers();
	vi.spyOn(harnessLog, "warn").mockImplementation(() => {});
	const arm = vi.spyOn(fsWatchSeam, "watchPath").mockImplementation((dir, _, listener) => {
		if (dir === outbox && unavailable) throw new Error("watch unavailable");
		const handle = Object.assign(new EventEmitter(), { close: vi.fn() }) as unknown as FSWatcher;
		handle.on("change", listener);
		opened.push(handle);
		return handle;
	});
	try {
		watch.start();
		vi.advanceTimersByTime(FS_WATCH_RETRY_DELAY_MS * 3);
		expect(arm.mock.calls.map(([dir]) => dir)).toEqual([inbox, outbox, outbox]);
		expect(changed).not.toHaveBeenCalled();
		unavailable = false;
		watch.start();
		watch.start();
		expect(opened).toHaveLength(2);
		const [first, second] = opened;
		first.emit("change", "rename", "job.json");
		second.emit("change", "change", null);
		vi.advanceTimersByTime(149);
		expect(changed).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(changed).toHaveBeenCalledTimes(1);

		first.emit("error", new Error("watch lost"));
		vi.advanceTimersByTime(FS_WATCH_RETRY_DELAY_MS + 150);
		expect(first.close).toHaveBeenCalledTimes(1);
		expect(second.close).not.toHaveBeenCalled();
		expect(opened).toHaveLength(3);
		expect(changed).toHaveBeenCalledTimes(2);
		first.emit("error", new Error("late loss"));
		first.emit("change", "rename", "late.json");
		second.emit("change", "rename", "temp.lock");
		vi.advanceTimersByTime(FS_WATCH_RETRY_DELAY_MS);
		expect(changed).toHaveBeenCalledTimes(2);

		second.emit("change", "rename", "job.json");
		opened[2].emit("close");
		watch.stop();
		expect(watch.active).toBe(false);
		watch.start();
		second.emit("change", "rename", "stale.json");
		vi.advanceTimersByTime(FS_WATCH_RETRY_DELAY_MS * 2);
		expect(opened).toHaveLength(5);
		expect(changed).toHaveBeenCalledTimes(2);
		opened[3].emit("change", "rename", recordFileName("peer.job", CANCEL_EXTENSION));
		vi.advanceTimersByTime(150);
		expect(changed).toHaveBeenCalledTimes(3);
	} finally {
		watch.stop();
		vi.restoreAllMocks();
		vi.useRealTimers();
		rmSync(root, { recursive: true, force: true });
	}
});
