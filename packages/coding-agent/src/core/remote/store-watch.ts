/**
 * A watch over job store directories: one callback per burst of record changes, from any process writing them. A
 * record rewrite lands as several file events (the temporary file, the rename, the lock), so they settle for a moment
 * and are handled once. Event-driven only; a directory that cannot be watched is reported, never polled.
 */

import { type FSWatcher, mkdirSync } from "node:fs";
import { harnessLog } from "../../kernel/harness-log.ts";
import { closeWatcher, FS_WATCH_RETRY_DELAY_MS, watchPath } from "../../utils/fs-watch.ts";
import { CANCEL_EXTENSION, parseNamedFile } from "./job-record-name.ts";

const SETTLE_MS = 150;

export class DirectoryWatch {
	private readonly dirs: readonly string[];
	private readonly onChange: () => void;
	/** A missing handle marks a failed directory until its first successful rearm. */
	private readonly watchers = new Map<string, FSWatcher | undefined>();
	private retry: ReturnType<typeof setTimeout> | undefined;
	private settle: ReturnType<typeof setTimeout> | undefined;

	constructor(dirs: readonly string[], onChange: () => void) {
		this.dirs = [...new Set(dirs)];
		this.onChange = onChange;
	}

	get active(): boolean {
		return this.dirs.some((dir) => this.watchers.get(dir));
	}

	start(): void {
		for (const dir of this.dirs) {
			if (this.watchers.get(dir)) continue;
			try {
				mkdirSync(dir, { recursive: true });
				const watcher = watchPath(dir, { persistent: false }, (_event, filename) => {
					if (this.watchers.get(dir) !== watcher) return;
					const name = filename?.toString();
					// Cancelling an unreadable record writes only the marker beside it.
					if (name === undefined || name.endsWith(".json") || parseNamedFile(name)?.extension === CANCEL_EXTENSION)
						this.schedule("settle");
				});
				const lost = (error?: Error) => {
					if (this.watchers.get(dir) === watcher) this.failed(dir, error);
				};
				watcher.on("error", lost);
				watcher.on("close", lost);
				if (this.watchers.has(dir)) this.schedule("settle");
				this.watchers.set(dir, watcher);
			} catch (error) {
				this.failed(dir, error);
			}
		}
		if (this.retry && this.dirs.every((dir) => this.watchers.get(dir))) {
			clearTimeout(this.retry);
			this.retry = undefined;
		}
	}

	private failed(dir: string, error: unknown): void {
		const watcher = this.watchers.get(dir);
		// Give each loss one delayed rearm. Further failures wait for another explicit start.
		if (!watcher && this.watchers.has(dir)) return;
		harnessLog.warn("link", "a job store watch failed and will be retried once", {
			reason: error instanceof Error ? error.name : "unknown",
		});
		this.watchers.set(dir, undefined);
		closeWatcher(watcher);
		this.schedule("retry");
	}

	stop(): void {
		for (const [dir, watcher] of this.watchers) {
			this.watchers.delete(dir);
			closeWatcher(watcher);
		}
		clearTimeout(this.retry);
		this.retry = undefined;
		clearTimeout(this.settle);
		this.settle = undefined;
	}

	private schedule(kind: "settle" | "retry"): void {
		if (this[kind]) return;
		const timer = setTimeout(
			() => {
				if (this[kind] !== timer) return;
				this[kind] = undefined;
				if (kind === "retry") this.start();
				else this.onChange();
			},
			kind === "retry" ? FS_WATCH_RETRY_DELAY_MS : SETTLE_MS,
		);
		timer.unref?.();
		this[kind] = timer;
	}
}
