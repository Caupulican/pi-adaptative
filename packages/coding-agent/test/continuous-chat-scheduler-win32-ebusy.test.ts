import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdtemp, open, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	CONTINUOUS_CHAT_MESSAGE_INDEX_ENTRY_BYTES,
	copyDurableAtomic,
	rebuildKeysIndex,
	removeNodeIndexFile,
	writeDurableAtomic,
	writeNodeIndexAtomic,
} from "../src/core/memory/continuous-chat-index.ts";
import { ContinuousChatScheduler } from "../src/core/memory/continuous-chat-scheduler.ts";
import { openContinuousChatScheduler } from "../src/core/memory/continuous-chat-scheduler-store.ts";
import { retryTransientWin32, WIN32_TRANSIENT_RETRY_ATTEMPTS } from "../src/core/util/win32-transient-fs.ts";
import { SYSTEM_TIMER_PORT } from "../src/kernel/timer-port.ts";

vi.mock(import("node:fs/promises"), async (importOriginal) => {
	const fs = await importOriginal();
	return {
		...fs,
		lstat: vi.fn(fs.lstat) as typeof fs.lstat,
		open: vi.fn(fs.open),
		// The forwarding spy retains Node's encoding-dependent return type for callers.
		readFile: vi.fn(fs.readFile) as typeof fs.readFile,
		rm: vi.fn(fs.rm),
		rename: vi.fn(fs.rename),
		unlink: vi.fn(fs.unlink),
	};
});

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
let directory: string;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "pi-chat-win32-"));
	Object.defineProperty(process, "platform", { value: "win32" });
});

afterEach(async () => {
	Object.defineProperty(process, "platform", platform);
	vi.restoreAllMocks();
	vi.mocked(lstat).mockReset();
	vi.mocked(open).mockReset();
	vi.mocked(readFile).mockReset();
	vi.mocked(rm).mockReset();
	vi.mocked(rename).mockReset();
	vi.mocked(unlink).mockReset();
	await rm(directory, { recursive: true, force: true });
});

function busyError(): Error {
	return Object.assign(new Error("simulated sharing violation"), { code: "EBUSY" });
}

function abortDuringBackoff(): AbortSignal {
	const controller = new AbortController();
	const schedule = SYSTEM_TIMER_PORT.setTimeout;
	vi.spyOn(SYSTEM_TIMER_PORT, "setTimeout").mockImplementationOnce((...args) => {
		const handle = schedule(...args);
		queueMicrotask(() => controller.abort());
		return handle;
	});
	return controller.signal;
}

it("retries stale database removal and database promotion during queue migration", async () => {
	const provisional = join(directory, "queue.migrating.sqlite");
	const database = join(directory, "queue.sqlite");
	const queue = join(directory, "queue.json");
	const staleFiles = [provisional, `${provisional}-wal`, `${provisional}-shm`];
	const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	for (const file of staleFiles) {
		await writeFile(file, "interrupted migration");
		vi.mocked(rm).mockRejectedValueOnce(busyError()).mockImplementationOnce(fs.rm);
	}
	await writeFile(
		queue,
		JSON.stringify({
			schemaVersion: 2,
			origin: "fresh",
			queue: {
				schemaVersion: 2,
				revision: 0,
				generation: 0,
				totalMessages: 1,
				nextLeaf: 1,
				leafStreak: 0,
				readyLeaves: [0],
				readyParents: [],
				running: [],
				blocked: [],
				halfBuilt: [],
			},
		}),
	);
	vi.mocked(rename).mockRejectedValueOnce(busyError());
	const scheduler = await openContinuousChatScheduler(queue, 1, async () => false);
	try {
		const remaining = (await readdir(directory)).map((name) => join(directory, name));
		for (const path of staleFiles) {
			expect(vi.mocked(rm).mock.calls.filter(([target]) => target === path)).toHaveLength(2);
			expect(remaining).not.toContain(path);
		}
		const promotions = vi.mocked(rename).mock.calls.filter(([, to]) => to === database);
		expect(promotions).toHaveLength(2);
		expect(promotions[0]![0]).not.toBe(provisional);
		expect(promotions[1]).toEqual(promotions[0]);
		expect(JSON.parse(await readFile(queue, "utf8"))).toEqual({ schemaVersion: 3, storage: "sqlite" });
		expect(scheduler.claim()).toMatchObject({ level: 0, ordinal: 0 });
	} finally {
		scheduler.close();
	}
});

it("publishes without delete access to the SQLite source and discards it on the next open", async () => {
	const queue = join(directory, "queue.json");
	const provisional = join(directory, "queue.migrating.sqlite");
	const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	vi.mocked(rename).mockImplementation(async (source, destination) => {
		if (source === provisional) throw busyError();
		await fs.rename(source, destination);
	});
	vi.mocked(unlink).mockRejectedValueOnce(busyError());
	const scheduler = await openContinuousChatScheduler(queue, 1024, async () => false);
	try {
		expect(unlink).toHaveBeenCalledWith(provisional);
		expect((await fs.stat(provisional)).size).toBeGreaterThan(64 * 1024);
		expect(JSON.parse(await readFile(queue, "utf8"))).toEqual({ schemaVersion: 3, storage: "sqlite" });
		expect(scheduler.claim()).toMatchObject({ level: 0, ordinal: 0 });
		scheduler.complete({ level: 0, ordinal: 0 });
	} finally {
		scheduler.close();
	}
	const reopened = await openContinuousChatScheduler(queue, 1024, async () => false);
	try {
		expect(await readdir(directory)).not.toContain("queue.migrating.sqlite");
		expect(reopened.claim()).toMatchObject({ level: 0, ordinal: 1 });
	} finally {
		reopened.close();
	}
});

it.runIf(process.platform === "win32")(
	"publishes the queue under a native Windows delete-sharing lock",
	async () => {
		const queue = join(directory, "queue.json");
		const provisional = join(directory, "queue.migrating.sqlite");
		const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		const close = vi.spyOn(ContinuousChatScheduler.prototype, "close");
		let release: (() => Promise<void>) | undefined;
		// Intercept the first read after SQLite closes. All file operations, including the failed rename, are native.
		vi.mocked(open).mockImplementation(async (...args) => {
			if (args[0] === provisional && !release) {
				expect(close).toHaveReturnedTimes(1);
				const script = `
				$ErrorActionPreference = 'Stop'
				$file = [IO.File]::Open($env:PI_TEST_QUEUE, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
				try { [Console]::WriteLine('locked'); [void][Console]::ReadLine() } finally { $file.Dispose() }
			`;
				const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
					env: { ...process.env, PI_TEST_QUEUE: provisional },
					stdio: ["pipe", "pipe", "inherit"],
					windowsHide: true,
					timeout: 15_000,
				});
				const closed = once(child, "close");
				release = async () => {
					child.stdin.end();
					expect(await closed).toEqual([0, null]);
				};
				const lines = createInterface({ input: child.stdout });
				expect(await Promise.race([once(lines, "line"), closed])).toEqual(["locked"]);
				await expect(fs.rename(provisional, `${provisional}.moved`)).rejects.toMatchObject({
					code: expect.stringMatching(/^(EBUSY|EPERM|EACCES)$/),
				});
			}
			return fs.open(...args);
		});
		try {
			const scheduler = await openContinuousChatScheduler(queue, 2, async () => false);
			try {
				expect(release).toBeDefined();
				expect(await readdir(directory)).toContain("queue.migrating.sqlite");
				expect(JSON.parse(await readFile(queue, "utf8"))).toEqual({ schemaVersion: 3, storage: "sqlite" });
				expect(scheduler.claim()).toMatchObject({ level: 0, ordinal: 0 });
				scheduler.complete({ level: 0, ordinal: 0 });
			} finally {
				scheduler.close();
			}
		} finally {
			await release?.();
		}
		const reopened = await openContinuousChatScheduler(queue, 2, async () => false);
		try {
			expect(await readdir(directory)).not.toContain("queue.migrating.sqlite");
			expect(reopened.claim()).toMatchObject({ level: 0, ordinal: 1 });
		} finally {
			reopened.close();
		}
	},
	30_000,
);

it("rejects a changed queue source before retrying publication and removes the staged copy", async () => {
	const queue = join(directory, "queue.json");
	vi.mocked(rename).mockImplementationOnce(async () => {
		await writeFile(join(directory, "queue.migrating.sqlite"), "changed");
		throw busyError();
	});
	await expect(openContinuousChatScheduler(queue, 1, async () => false)).rejects.toMatchObject({
		name: "FileSnapshotChangedError",
		message: "Continuous-chat staging source changed while it was being read.",
	});
	expect(rename).toHaveBeenCalledTimes(1);
	expect(await readdir(directory)).toEqual(["queue.migrating.sqlite"]);
});

it.each(["database", "keys"])("rejects nanosecond-only source drift before retrying %s publication", async (mode) => {
	const source = join(directory, "source");
	const target = join(directory, "target");
	await writeFile(source, Buffer.alloc(CONTINUOUS_CHAT_MESSAGE_INDEX_ENTRY_BYTES));
	await writeFile(target, "published");
	const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	vi.mocked(rename).mockImplementationOnce(async () => {
		vi.mocked(lstat).mockImplementationOnce(async (...args) => {
			const snapshot = await fs.lstat(...args);
			if ("mtimeNs" in snapshot) snapshot.mtimeNs += 1n;
			return snapshot;
		});
		throw busyError();
	});
	const publish = mode === "database" ? copyDurableAtomic(source, target) : rebuildKeysIndex(target, source, 1);
	await expect(publish).rejects.toMatchObject({ name: "FileSnapshotChangedError" });
	expect(rename).toHaveBeenCalledTimes(1);
	expect(await readFile(target, "utf8")).toBe("published");
	expect((await readdir(directory)).sort()).toEqual(["source", "target"]);
});

it("cancels a pending backoff without firing its timer or starting another attempt", async () => {
	const controller = new AbortController();
	const armed = Promise.withResolvers<void>();
	const handle = Symbol("pending timer");
	const timers = {
		now: Date.now,
		setTimeout: () => {
			armed.resolve();
			return handle;
		},
		clearTimeout: vi.fn(),
	};
	const operation = vi.fn().mockRejectedValue(busyError());
	const result = retryTransientWin32(operation, { signal: controller.signal, timers });
	await armed.promise;
	const reason = "migration cancelled";
	controller.abort(reason);
	await expect(result).rejects.toBe(reason);
	expect(timers.clearTimeout).toHaveBeenCalledExactlyOnceWith(handle);
	expect(operation).toHaveBeenCalledTimes(1);
});

it("revalidates the key index source before a retried rename and removes the rejected staging file", async () => {
	const source = join(directory, "messages.idx");
	const keys = join(directory, "keys.idx");
	await writeFile(keys, "published keys");
	vi.mocked(rename).mockImplementationOnce(async () => {
		await writeFile(source, "new revision");
		throw busyError();
	});
	vi.mocked(unlink).mockRejectedValueOnce(busyError());
	await expect(rebuildKeysIndex(keys, source, 0)).rejects.toThrow("Message index appeared during key rebuild");
	expect(rename).toHaveBeenCalledTimes(1);
	const [[staging]] = vi.mocked(rename).mock.calls;
	expect(vi.mocked(unlink).mock.calls).toEqual([[staging], [staging]]);
	expect(await readFile(keys, "utf8")).toBe("published keys");
	expect((await readdir(directory)).sort()).toEqual(["keys.idx", "messages.idx"]);
});

it("cancels scheduler promotion during rename backoff before publishing the queue", async () => {
	const queue = join(directory, "queue.json");
	vi.mocked(rename).mockRejectedValueOnce(busyError());
	await expect(openContinuousChatScheduler(queue, 1, async () => false, abortDuringBackoff())).rejects.toMatchObject({
		name: "AbortError",
	});
	expect(rename).toHaveBeenCalledExactlyOnceWith(
		expect.stringMatching(/queue\.sqlite\..+\.tmp$/),
		join(directory, "queue.sqlite"),
	);
	expect(await readdir(directory)).toEqual(["queue.migrating.sqlite"]);
});

it("keeps the published node index when recovery is cancelled during rename backoff", async () => {
	const path = join(directory, "0.idx");
	await writeFile(path, "published");
	vi.mocked(rename).mockRejectedValueOnce(busyError());
	await expect(writeNodeIndexAtomic(path, 0, new Map(), abortDuringBackoff())).rejects.toMatchObject({
		name: "AbortError",
	});
	expect(rename).toHaveBeenCalledTimes(1);
	expect(await readFile(path, "utf8")).toBe("published");
	expect(await readdir(directory)).toEqual(["0.idx"]);
});

it("removes the staging file and retains both errors if sync and close fail", async () => {
	const syncError = new Error("sync failed");
	const closeError = new Error("close failed");
	const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	vi.mocked(open).mockImplementationOnce(async (...args) => {
		const handle = await fs.open(...args);
		vi.spyOn(handle, "sync").mockRejectedValueOnce(syncError);
		const close = handle.close.bind(handle);
		vi.spyOn(handle, "close").mockImplementationOnce(async () => {
			await close();
			throw closeError;
		});
		return handle;
	});
	await expect(writeDurableAtomic(join(directory, "state.json"), "new")).rejects.toMatchObject({
		constructor: AggregateError,
		errors: [syncError, closeError],
	});
	expect(unlink).toHaveBeenCalledTimes(1);
	expect(await readdir(directory)).toEqual([]);
});

it("preserves an authority read error and reports malformed JSON after a successful read", async () => {
	const queue = join(directory, "queue.json");
	await writeFile(queue, "{");
	const busy = busyError();
	vi.mocked(readFile).mockRejectedValueOnce(busy);
	await expect(openContinuousChatScheduler(queue, 0, async () => false)).rejects.toBe(busy);
	await expect(openContinuousChatScheduler(queue, 0, async () => false)).rejects.toMatchObject({
		name: "ContinuousChatCorruptError",
		filePath: queue,
	});
});

it.each(["provisional", "existing"])("preserves exhausted rename errors for a %s scheduler", async (mode) => {
	const queue = join(directory, "queue.json");
	const errors = Array.from({ length: WIN32_TRANSIENT_RETRY_ATTEMPTS + 1 }, busyError);
	for (const error of errors) vi.mocked(rename).mockRejectedValueOnce(error);
	vi.spyOn(SYSTEM_TIMER_PORT, "setTimeout").mockImplementation((callback) => queueMicrotask(callback));
	const cleanup = new Error("scheduler cleanup failed");
	if (mode === "existing") {
		// A promoted database with a missing authority marker must repair the marker while the store is open.
		const store = ContinuousChatScheduler.open(join(directory, "queue.sqlite"), true);
		store.initialize(1);
		store.enqueue([{ level: 0, ordinal: 0 }]);
		store.close();
		const close = ContinuousChatScheduler.prototype.close;
		function failClose(this: ContinuousChatScheduler): void {
			close.call(this);
			throw cleanup;
		}
		vi.spyOn(ContinuousChatScheduler.prototype, "close").mockImplementationOnce(failClose);
	}
	const result = openContinuousChatScheduler(queue, 1, async () => false);
	const lastError = errors.at(-1);
	if (mode === "existing") {
		await expect(result).rejects.toMatchObject({ constructor: AggregateError, errors: [lastError, cleanup] });
	} else {
		await expect(result).rejects.toBe(lastError);
	}
	expect(rename).toHaveBeenCalledTimes(errors.length);
	expect(await readdir(directory)).toEqual([mode === "existing" ? "queue.sqlite" : "queue.migrating.sqlite"]);
	vi.mocked(rename).mockReset();
	const recovered = await openContinuousChatScheduler(queue, 1, async () => false);
	try {
		expect(JSON.parse(await readFile(queue, "utf8"))).toEqual({ schemaVersion: 3, storage: "sqlite" });
		expect(recovered.claim()).toMatchObject({ level: 0, ordinal: 0 });
		expect(recovered.claim()).toBeUndefined();
	} finally {
		recovered.close();
	}
});

it("retries obsolete node index removal and accepts a subsequent missing file", async () => {
	const path = join(directory, "3.idx");
	await writeFile(path, "obsolete");
	vi.mocked(unlink).mockRejectedValueOnce(busyError());
	await removeNodeIndexFile(path);
	expect(await readdir(directory)).toEqual([]);
	await removeNodeIndexFile(path);
	expect(vi.mocked(unlink).mock.calls).toEqual([[path], [path], [path]]);
});

it("retries promotion of the same durable staging file", async () => {
	const destination = join(directory, "state.json");
	await writeFile(destination, "old");
	vi.mocked(rename).mockRejectedValueOnce(busyError());
	await writeDurableAtomic(destination, "new");
	const [[staging]] = vi.mocked(rename).mock.calls;
	expect(vi.mocked(rename).mock.calls).toEqual([
		[staging, destination],
		[staging, destination],
	]);
	expect(await readFile(destination, "utf8")).toBe("new");
});
