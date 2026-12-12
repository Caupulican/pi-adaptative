import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { PersistentShellSession } from "../src/core/tools/shell-session.ts";

it.skipIf(process.platform === "win32")("keeps a ready Bash relay after a late bootstrap write error", async () => {
	let acknowledge!: (error: Error) => void;
	const stderr = new EventEmitter();
	const child = Object.assign(new EventEmitter(), {
		stderr,
		unref() {},
		stdin: {
			write(_input: string, callback: (error: Error) => void) {
				acknowledge = callback;
				stderr.emit("data", Buffer.from("\x1ePI_BASH_RELAY:123\x1e"));
			},
		},
	});
	const spawn = vi.fn(() => child as unknown as ChildProcess);
	const session = new PersistentShellSession("relay-ready", "bash", { spawn });
	try {
		await session.prewarm("/repo", {});
		acknowledge(new Error("late write error"));
		await session.prewarm("/repo", {});
		expect(spawn).toHaveBeenCalledTimes(1);
	} finally {
		session.dispose();
		child.emit("close", 0);
		await session.terminalPromise;
	}
});
