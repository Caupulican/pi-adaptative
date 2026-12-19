import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ProcessMatrixEntry } from "../src/core/process-matrix/codes.ts";
import { startProcessMatrixRuntime } from "../src/core/process-matrix/runtime.ts";
import {
	entryPath,
	listEntries,
	readEntry,
	readEntrySync,
	removeEntryIfUnchanged,
	writeEntry,
	writeEntryIfUnchanged,
	writeEntryIfUnchangedSync,
} from "../src/core/process-matrix/store.ts";
import {
	buildProcessEntry,
	markClosed,
	PROCESS_MATRIX_PARENT_LOST_RETENTION_MS,
	reconcileMatrix,
} from "../src/core/process-matrix/supervisor.ts";

vi.mock("../src/core/process-matrix/presence.ts", () => ({ watchPresence: () => ({ dispose() {} }) }));
vi.mock("../src/kernel/reliability/host-identity.ts", () => ({
	warmHostIdentity: async () => {},
	readHostIdentity: () => ({ hostname: "fixture" }),
}));

const agent: ProcessMatrixEntry["agent"] = {
	agentId: "worker",
	resumeContext: {
		provider: "pi",
		sessionId: "worker",
		cwd: process.cwd(),
		contextPointers: [],
		resourceProfileNames: [],
	},
};

it.each(["shutdown", "replacement", "expiry"] as const)(
	"bounds the idle wait and respects %s while a parent verdict is in flight",
	async (event) => {
		vi.stubEnv("PI_PARENT_PID", "42");
		vi.stubEnv("PI_PARENT_SESSION", "parent");
		vi.stubEnv("PI_WORKTREE_LANE", undefined);
		const reading = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<undefined>();
		let now = 0;
		let tick: (() => void) | undefined;
		let worker: ProcessMatrixEntry | undefined;
		const requestExit = vi.fn(async () => {});
		const runtime = await startProcessMatrixRuntime({
			agentDir: "fixture",
			agent,
			settings: { enabled: true, heartbeatMs: 20, adoptionGraceMs: 10, watcherPollMs: 10 },
			timers: {
				now: () => now,
				setTimeout: (callback) => (tick = callback),
				clearTimeout: (handle) => {
					if (tick === handle) tick = undefined;
				},
			},
			store: {
				writeEntry: async (_, entry) => {
					worker = entry;
				},
				readEntry: async (_, id) => {
					if (id === worker?.entryId) return worker;
					reading.resolve();
					return finish.promise;
				},
				writeEntryIfUnchanged: async (_, _id, expected, next) => {
					if (worker !== expected) return false;
					worker = next;
					return true;
				},
				listEntries: async () => [],
				removeEntryIfUnchanged: async () => false,
				writeEntryIfUnchangedSync: () => false,
			},
			observeProcess: () => (now === 0 ? "dead" : "alive"),
			notify: () => {},
			requestExit,
		});
		try {
			tick?.();
			expect(await runtime.waitForIdle()).toBe("idle");
			expect(worker?.status).toBe("resumable");
			now = 10;
			tick?.();
			await reading.promise;
			expect(await runtime.waitForIdle({ timeoutMs: 0 })).toBe("timed_out");
			if (event === "shutdown") await runtime.stop();
			if (event === "replacement")
				worker = { ...worker!, startedAt: new Date(now).toISOString(), status: "running" };
			finish.resolve(undefined);
			expect(await runtime.waitForIdle()).toBe("idle");
			expect(requestExit).toHaveBeenCalledTimes(event === "expiry" ? 1 : 0);
			expect(worker?.status).toBe(event === "replacement" ? "running" : "resumable");
			expect(tick).toBeUndefined();
		} finally {
			finish.resolve(undefined);
			vi.unstubAllEnvs();
			await runtime.stop();
		}
	},
);

it("uses the same disk identity for legacy reads, registration, conditional writes, exit and removal", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-process-matrix-"));
	try {
		const entry = buildProcessEntry(agent, { pid: 42, hostname: "fixture" }, new Date(0).toISOString());
		const { entryId } = entry;
		await writeEntry(dir, entry);
		const legacy = { ...entry, processStartTime: "123" };
		writeFileSync(entryPath(dir, entryId), JSON.stringify(legacy));
		writeFileSync(entryPath(dir, "master-other"), JSON.stringify(legacy));
		const current = { ...entry, startTime: "123" };
		expect(await listEntries(dir)).toEqual([current]);
		expect(readEntrySync(dir, entryId)).toEqual(current);
		expect(readEntrySync(dir, "master-other")).toBeUndefined();
		const next = { ...current, startedAt: new Date(100).toISOString() };
		expect(await writeEntryIfUnchanged(dir, entryId, undefined, next)).toBe(false);
		expect(await writeEntryIfUnchanged(dir, entryId, current, next)).toBe(true);
		expect(writeEntryIfUnchangedSync(dir, current, markClosed(current, next.startedAt))).toBe(false);
		expect(await removeEntryIfUnchanged(dir, current)).toBe(false);
		expect(await readEntry(dir, entryId)).toEqual(next);
		const closed = markClosed(next, next.startedAt);
		expect(writeEntryIfUnchangedSync(dir, next, closed)).toBe(true);
		expect(await removeEntryIfUnchanged(dir, closed)).toBe(true);
		expect(await writeEntryIfUnchanged(dir, entryId, undefined, next)).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("expires dead parent_lost resumable workers after 24h while keeping other resumable workers longer", () => {
	const now = 3 * 24 * 60 * 60_000;
	const heartbeatAt = new Date(now - PROCESS_MATRIX_PARENT_LOST_RETENTION_MS - 1).toISOString();
	const recentHeartbeatAt = new Date(now - PROCESS_MATRIX_PARENT_LOST_RETENTION_MS + 60_000).toISOString();
	const base = buildProcessEntry(agent, { pid: 101, hostname: "fixture" }, heartbeatAt, {
		parentPid: 202,
		parentSessionId: "parent",
	});
	const resumablePayload = { agent, lastCode: "resumable" as const };
	const expiredParentLost: ProcessMatrixEntry = {
		...base,
		status: "resumable",
		windDownReason: "parent_lost",
		resumable: resumablePayload,
	};
	const recentParentLost: ProcessMatrixEntry = {
		...expiredParentLost,
		entryId: "worker-recent",
		heartbeatAt: recentHeartbeatAt,
	};
	const parentShutdown: ProcessMatrixEntry = {
		...expiredParentLost,
		entryId: "worker-shutdown",
		windDownReason: "parent_shutdown",
	};
	const aliveParent: ProcessMatrixEntry = {
		...expiredParentLost,
		entryId: "worker-alive-parent",
		parentPid: 303,
	};

	const result = reconcileMatrix([expiredParentLost, recentParentLost, parentShutdown, aliveParent], {
		judge: (owner) => (owner.pid === 303 ? "alive" : "dead"),
		now,
		resumableTtlMs: 30 * 24 * 60 * 60_000,
	});

	expect(result.prunedEntryIds).toEqual([expiredParentLost.entryId]);
	expect(result.kept.map((entry) => entry.entryId)).toEqual([
		"worker-recent",
		"worker-shutdown",
		"worker-alive-parent",
	]);
});
