/**
 * A watch on the channel journal directory. Every journal write replaces `<name>.json` (`ChannelJournal.update`), so one
 * event tells that some session changed a journal: who serves a channel, a draft a host wrote, a notice left for the
 * owner. The watch is open only while its owner wants it, and it never keeps the process alive.
 */

import { type FSWatcher, statSync } from "node:fs";
import { basename } from "node:path";
import { watchPath } from "../../utils/fs-watch.ts";
import { isMissingFileError } from "../util/atomic-file.ts";

export interface JournalDirWatchDeps {
	/** The directory the journals are in. */
	dir(): string;
	/** Optional sidecar subdirectories to watch alongside the primary journal directory. */
	extraDirs?(): readonly string[];
	/** A journal or recovery sidecar changed. */
	onChange(): void;
	/** The watch could not be opened: told once per reason until it opens. */
	onFailure(reason: string): void;
}

export class JournalDirWatch {
	private readonly deps: JournalDirWatchDeps;
	private watcher: FSWatcher | undefined;
	private readonly extraWatchers = new Map<
		string,
		{ readonly watcher: FSWatcher; readonly dev: number; readonly ino: number }
	>();
	private readonly extraFailures = new Map<string, string>();
	private failure: string | undefined;
	private wanted = false;
	private primaryNeedsCatchUp = false;
	private readonly extraNeedsCatchUp = new Set<string>();
	private retryTimer: ReturnType<typeof setTimeout> | undefined;
	private retryMs = 1_000;

	constructor(deps: JournalDirWatchDeps) {
		this.deps = deps;
	}

	private clearRetry(): void {
		if (this.retryTimer) clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
	}

	private scheduleReattach(): void {
		if (!this.wanted || this.retryTimer) return;
		const delay = this.retryMs;
		this.retryMs = Math.min(30_000, this.retryMs * 2);
		const timer = setTimeout(() => {
			if (this.retryTimer !== timer) return;
			this.retryTimer = undefined;
			if (!this.wanted) return;
			this.sync(true);
		}, delay);
		timer.unref?.();
		this.retryTimer = timer;
	}

	private notifyChange(): void {
		try {
			this.deps.onChange();
		} catch (error) {
			this.deps.onFailure(error instanceof Error ? error.message : String(error));
		}
	}

	private reportExtraFailure(key: string, reason: string): void {
		if (this.extraFailures.get(key) === reason) return;
		this.extraFailures.set(key, reason);
		this.deps.onFailure(reason);
	}

	private closeExtraWatcher(dir: string): void {
		const entry = this.extraWatchers.get(dir);
		if (!entry) return;
		entry.watcher.close();
		this.extraWatchers.delete(dir);
	}

	private resolveExtraDirs(): readonly string[] {
		if (!this.deps.extraDirs) return [];
		try {
			const dirs = this.deps.extraDirs();
			this.extraFailures.delete("__list__");
			return dirs;
		} catch (error) {
			this.reportExtraFailure("__list__", error instanceof Error ? error.message : String(error));
			return [];
		}
	}

	private syncExtraWatchers(): boolean {
		let catchUp = false;
		const wanted = new Set(this.resolveExtraDirs());
		for (const dir of [...this.extraWatchers.keys()]) {
			if (wanted.has(dir)) continue;
			this.closeExtraWatcher(dir);
			this.extraFailures.delete(dir);
			this.extraNeedsCatchUp.delete(dir);
		}
		for (const dir of wanted) {
			try {
				const st = statSync(dir);
				if (!st.isDirectory()) {
					this.closeExtraWatcher(dir);
					this.reportExtraFailure(dir, `Channel recovery watch path is not a directory: ${dir}`);
					this.extraNeedsCatchUp.add(dir);
					continue;
				}
				const current = this.extraWatchers.get(dir);
				if (current && current.dev === st.dev && current.ino === st.ino) {
					this.extraFailures.delete(dir);
					if (this.extraNeedsCatchUp.delete(dir)) catchUp = true;
					continue;
				}
				this.closeExtraWatcher(dir);
				const w = watchPath(dir, { persistent: false }, (_event, filename) => {
					if (this.extraWatchers.get(dir)?.watcher !== w) return;
					if (filename === null || String(filename).endsWith(".json")) this.notifyChange();
				});
				w.on("error", () => {
					if (this.extraWatchers.get(dir)?.watcher !== w) return;
					w.close();
					this.extraWatchers.delete(dir);
					this.extraNeedsCatchUp.add(dir);
					this.scheduleReattach();
				});
				this.extraWatchers.set(dir, { watcher: w, dev: st.dev, ino: st.ino });
				this.extraFailures.delete(dir);
				if (this.extraNeedsCatchUp.delete(dir)) catchUp = true;
			} catch (error) {
				this.closeExtraWatcher(dir);
				if (isMissingFileError(error)) {
					this.extraFailures.delete(dir);
					this.extraNeedsCatchUp.delete(dir);
				} else {
					this.reportExtraFailure(dir, error instanceof Error ? error.message : String(error));
					this.extraNeedsCatchUp.add(dir);
				}
			}
		}
		return catchUp;
	}

	/** Open the watch while `wanted` and close it otherwise. A watch that failed after it opened is opened again here. */
	sync(wanted: boolean): void {
		if (!wanted) {
			this.wanted = false;
			this.primaryNeedsCatchUp = false;
			this.extraNeedsCatchUp.clear();
			this.retryMs = 1_000;
			this.clearRetry();
			this.watcher?.close();
			this.watcher = undefined;
			for (const entry of this.extraWatchers.values()) entry.watcher.close();
			this.extraWatchers.clear();
			this.extraFailures.clear();
			return;
		}
		this.wanted = true;
		let catchUp = false;
		if (!this.watcher) {
			try {
				const watcher = watchPath(this.deps.dir(), { persistent: false }, (_event, filename) => {
					if (this.watcher !== watcher) return;
					if (filename === null) {
						this.syncExtraWatchers();
						this.notifyChange();
						return;
					}
					const extraDirs = this.resolveExtraDirs();
					if (extraDirs.some((dir) => basename(dir) === String(filename))) {
						this.syncExtraWatchers();
						this.notifyChange();
						return;
					}
					// A journal is replaced by a rename onto `<name>.json`; its lock and temporary files change nothing.
					if (!String(filename).endsWith(".json")) return;
					this.notifyChange();
				});
				watcher.on("error", () => {
					if (this.watcher !== watcher) return;
					watcher.close();
					this.watcher = undefined;
					this.primaryNeedsCatchUp = true;
					this.scheduleReattach();
				});
				this.watcher = watcher;
				this.failure = undefined;
				if (this.primaryNeedsCatchUp) {
					this.primaryNeedsCatchUp = false;
					catchUp = true;
				}
			} catch (error) {
				this.primaryNeedsCatchUp = true;
				const reason = error instanceof Error ? error.message : String(error);
				if (this.failure !== reason) {
					this.failure = reason;
					this.deps.onFailure(reason);
				}
			}
		}
		if (this.syncExtraWatchers()) catchUp = true;
		if (catchUp) {
			queueMicrotask(() => {
				if (this.wanted) this.notifyChange();
			});
		}
		if (this.watcher === undefined || this.extraNeedsCatchUp.size > 0 || this.extraFailures.has("__list__")) {
			this.scheduleReattach();
		} else {
			this.retryMs = 1_000;
			this.clearRetry();
		}
	}
}
