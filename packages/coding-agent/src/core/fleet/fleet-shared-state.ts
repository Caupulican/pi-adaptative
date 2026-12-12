/**
 * A small machine-wide fleet state file every pi process on one agent directory shares (account windows, metered spend).
 * A write never overwrites another process's newer facts: it reads the file under its lock, merges its own state into
 * what it finds, and writes the merge atomically, at most once per microtask. A reader re-reads only when the file's
 * modification time moved since its last read, at most once per microtask.
 */

import { readFileSync, statSync } from "node:fs";
import { harnessLog } from "../../kernel/harness-log.ts";
import { isMissingFileError, withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";

export class FleetSharedState<T> {
	private readonly path: string;
	private readonly parse: (value: unknown) => T | undefined;
	private readonly label: string;
	private lastMtimeMs: number | undefined;
	private checkedThisTick = false;
	private pending?: { merge(disk: T | undefined): T; committed?(state: T): void };

	constructor(path: string, label: string, parse: (value: unknown) => T | undefined) {
		this.path = path;
		this.label = label;
		this.parse = parse;
	}

	/** The file's state when it changed since the last read (or on the first read); undefined when unchanged or absent. */
	readIfChanged(): T | undefined {
		if (this.checkedThisTick) return undefined;
		this.checkedThisTick = true;
		queueMicrotask(() => {
			this.checkedThisTick = false;
		});
		let mtimeMs: number;
		try {
			mtimeMs = statSync(this.path).mtimeMs;
		} catch (error) {
			if (!isMissingFileError(error)) this.warn(error);
			return undefined;
		}
		if (mtimeMs === this.lastMtimeMs) return undefined;
		this.lastMtimeMs = mtimeMs;
		return this.readUnlocked();
	}

	/** Each owner merges its complete pending state. Only the latest schedule in a tick needs to run. */
	schedule(merge: (disk: T | undefined) => T, committed?: (state: T) => void): void {
		if (!this.pending) queueMicrotask(() => this.flush());
		this.pending = { merge, committed };
	}

	private flush(): void {
		const write = this.pending;
		this.pending = undefined;
		if (!write) return;
		let state: T;
		try {
			state = withFileLockSync(this.path, () => {
				const merged = write.merge(this.readUnlocked());
				writeFileAtomicSync(this.path, `${JSON.stringify(merged)}\n`, { mode: 0o600 });
				this.lastMtimeMs = statSync(this.path).mtimeMs;
				return merged;
			});
		} catch (error) {
			this.warn(error);
			return;
		}
		write.committed?.(state);
	}

	private readUnlocked(): T | undefined {
		try {
			return this.parse(JSON.parse(readFileSync(this.path, "utf8")));
		} catch (error) {
			if (!isMissingFileError(error)) this.warn(error);
			return undefined;
		}
	}

	private warn(error: unknown): void {
		harnessLog.warn(
			"fleet",
			"a shared fleet state file could not be read or written; this process keeps its own",
			() => ({
				file: this.label,
				error: error instanceof Error ? error.name : typeof error,
			}),
		);
	}
}
