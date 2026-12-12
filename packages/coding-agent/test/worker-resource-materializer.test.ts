import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { workerResourcePointerId } from "../src/core/delegation/worker-resource-catalog.ts";
import { WorkerResourceMaterializer } from "../src/core/delegation/worker-resource-materializer.ts";
import { sha256Hex } from "../src/kernel/utils/sha256.ts";

const beforeRead = vi.hoisted(() => vi.fn());
vi.mock("../src/core/util/bounded-file.ts", async (load) => {
	const storage = await load<typeof import("../src/core/util/bounded-file.ts")>();
	return {
		...storage,
		readFileDescriptorBoundedSync: (...args: Parameters<typeof storage.readFileDescriptorBoundedSync>) => {
			beforeRead();
			return storage.readFileDescriptorBoundedSync(...args);
		},
	};
});

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-worker-resource-"));
	beforeRead.mockReset();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function resource(maxTotalBytes: number) {
	const path = join(root, "prompt");
	const id = workerResourcePointerId("prompt", path);
	const reader = new WorkerResourceMaterializer({
		resources: [{ id, kind: "prompt", uri: pathToFileURL(path).href, readOnly: true, digest: sha256Hex("ok") }],
		maxResourceBytes: 3,
		maxTotalBytes,
	});
	return { path, read: () => reader.materialize(id) };
}

it.each([
	[2, "xy", "aggregate_oversize"],
	[3, "xyz", "resource_oversize"],
	[3, "y", "pointer_changed"],
] as const)("keeps growth and version failures distinct with %i total bytes and suffix %s", (total, suffix, code) => {
	const { path, read } = resource(total);
	writeFileSync(path, "x");
	beforeRead.mockImplementationOnce(() => appendFileSync(path, suffix));
	expect(read()).toMatchObject({ ok: false, code });
	writeFileSync(path, "ok");
	expect(read()).toMatchObject({ ok: true, content: "ok" });
});

it("prioritizes initial file limits and charges only verified bytes", () => {
	const { path, read } = resource(2);
	expect(read()).toMatchObject({ code: "missing_pointer" });
	writeFileSync(path, "four");
	expect(read()).toMatchObject({ code: "resource_oversize" });
	writeFileSync(path, "abc");
	expect(read()).toMatchObject({ code: "aggregate_oversize" });
	expect(beforeRead).not.toHaveBeenCalled();
	writeFileSync(path, "no");
	expect(read()).toMatchObject({ code: "digest_mismatch" });
	writeFileSync(path, "ok");
	expect(read()).toMatchObject({ ok: true, content: "ok" });
	expect(read()).toMatchObject({ code: "aggregate_oversize" });
	rmSync(path);
	mkdirSync(path);
	expect(read()).toMatchObject({ code: "not_regular_file" });
});
