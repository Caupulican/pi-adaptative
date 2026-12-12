import { lstatSync, mkdtempSync, readSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	createWorkerResultContract,
	MAX_WORKER_ARTIFACT_HASH_BYTES,
	MAX_WORKER_ARTIFACT_HASH_TOTAL_BYTES,
} from "../src/core/orchestration/worker-result-adapter.ts";
import {
	FileSnapshotChangedError,
	readBoundedFile,
	readBoundedFileSync,
	readBoundedPublishedFile,
	readOptionalBoundedTextFileSync,
	sha256File,
	sha256FileHandle,
	sha256FileRangeSync,
	sha256ObservedFileSync,
	withStableFileDescriptorSync,
} from "../src/kernel/storage/bounded-file.ts";
import { sha256Hex } from "../src/kernel/utils/sha256.ts";
import { hostFileIdentity } from "../src/utils/host-write-transition.ts";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-range-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("reads the admitted snapshot across empty, single and multiple chunks while enforcing the byte limit", async () => {
	const path = join(dir, "state");
	expect(readOptionalBoundedTextFileSync(path, 0, "state")).toBeUndefined();
	for (const size of [0, 1, 65536, 65537]) {
		const body = "a".repeat(size);
		writeFileSync(path, body);
		expect(readOptionalBoundedTextFileSync(path, size, "state")).toBe(body);
		expect(readBoundedFileSync(path, size + 1, "state").toString()).toBe(body);
		for (const read of [readBoundedFile, readBoundedPublishedFile]) {
			expect((await read(path, size, "state")).toString()).toBe(body);
			if (size) await expect(read(path, size - 1, "state")).rejects.toThrow("exceeds its byte limit");
		}
	}
	expect(() => readOptionalBoundedTextFileSync(path, 1, "state")).toThrow("exceeds its byte limit");
	expect(() => readOptionalBoundedTextFileSync(dir, 100, "state")).toThrow("not a regular file");
});

it("hashes only the admitted bytes across chunks without moving the file cursor or accepting short reads", () => {
	const path = join(dir, "file");
	const range = Buffer.alloc(65537, 0xab);
	const content = Buffer.concat([Buffer.from("a"), range, Buffer.from("z")]);
	writeFileSync(path, content);
	withStableFileDescriptorSync(path, "fixture", (fd) => {
		expect(sha256FileRangeSync(fd, 1, range.length, "short")).toBe(sha256Hex(range));
		expect(sha256FileRangeSync(fd, content.length, 0, "short")).toBe(sha256Hex(""));
		expect(() => sha256FileRangeSync(fd, 1, content.length, "short")).toThrow("short");
		expect(() => sha256FileRangeSync(fd, Number.MAX_SAFE_INTEGER, 1, "short")).toThrow(TypeError);
		const first = Buffer.alloc(1);
		expect(readSync(fd, first, 0, 1, null)).toBe(1);
		expect(first.toString()).toBe("a");
	});
	expect(hostFileIdentity(path)?.split(":").at(-1)).toBe(sha256Hex(content));
});

it("agrees on path and descriptor bytes and refuses a changed watch size", async () => {
	const path = join(dir, "watched");
	const bytes = Buffer.alloc(65537, 0xab);
	writeFileSync(path, bytes);
	const file = await open(path);
	try {
		const sha256 = sha256Hex(bytes);
		await expect(sha256File(path)).resolves.toBe(sha256);
		await expect(sha256FileHandle(file)).resolves.toEqual({ sha256, size: bytes.length });
		const prefix = "420\0";
		await expect(sha256FileHandle(file, undefined, prefix)).resolves.toMatchObject({
			sha256: sha256Hex(Buffer.concat([Buffer.from(prefix), bytes])),
		});
		await expect(sha256File(path, undefined, bytes.length - 1)).rejects.toThrow(FileSnapshotChangedError);
		await expect(sha256File(path, undefined, bytes.length + 1)).rejects.toThrow(FileSnapshotChangedError);
	} finally {
		await file.close();
	}
});

it("rejects a same-size replacement before hashing and distinguishes absence from a budget omission", () => {
	const path = join(dir, "observed");
	expect(hostFileIdentity(path)).toBe("absent");
	writeFileSync(path, "old");
	const version = lstatSync(path, { bigint: true });
	expect(sha256ObservedFileSync(path, version, 2)).toBeUndefined();
	renameSync(path, join(dir, "previous"));
	writeFileSync(path, "new");
	expect(() => sha256ObservedFileSync(path, version, 3)).toThrow(FileSnapshotChangedError);
	expect(hostFileIdentity(path)?.split(":").at(-1)).toBe(sha256Hex("new"));
});

it("reports the file and aggregate digest limits separately and charges only captured bytes", () => {
	const at = "2026-11-18T00:00:00.000Z";
	const cap = MAX_WORKER_ARTIFACT_HASH_BYTES;
	for (const [name, size] of [
		["oversize", cap + 1],
		["first", cap],
		["second", MAX_WORKER_ARTIFACT_HASH_TOTAL_BYTES - cap],
		["last", 1],
	] as const) {
		const path = join(dir, name);
		writeFileSync(path, "");
		truncateSync(path, size);
	}
	const { artifacts } = createWorkerResultContract({
		handle: {
			objectiveId: "goal",
			taskId: "edit",
			attemptId: "writer",
			leaseId: "lease",
			fencingToken: 1,
			expiresAt: at,
		},
		claim: {
			requestId: "edit",
			status: "partial",
			summary: "Changed files",
			usageReportId: "usage",
			createdAt: at,
			changedFiles: ["missing", "oversize", "first", "second", "last"],
		},
		cwd: dir,
		accepted: false,
		wallClockMs: 1,
		toolCalls: 1,
		createdAt: at,
	});
	expect(artifacts.map((item) => item.metadata?.digestStatus)).toEqual([
		"not_available",
		"omitted_size_limit",
		"computed",
		"computed",
		"omitted_aggregate_limit",
	]);
	expect(artifacts[0]?.metadata?.fileState).toBe("missing");
	expect(artifacts[1]?.metadata?.digestMaxBytes).toBe(cap);
	expect(artifacts[2]?.digest).toMatch(/^[a-f0-9]{64}$/u);
	expect(artifacts[4]?.metadata?.digestTotalMaxBytes).toBe(MAX_WORKER_ARTIFACT_HASH_TOTAL_BYTES);
});
