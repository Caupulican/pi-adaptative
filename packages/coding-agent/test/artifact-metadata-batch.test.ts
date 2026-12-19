import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
	createFileArtifactStore,
	createInMemoryArtifactStore,
	createLineageArtifactStore,
	readArtifactRefs,
} from "../src/core/context/context-artifacts.ts";
import { captureBackgroundToolImages } from "../src/core/execution/background-tool-images.ts";

const write = { kind: "tool_output", content: "captured", createdAtTurn: 1, reproducible: true } as const;

it("observes metadata and payload changes on every file batch", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ref-batch-"));
	try {
		const baseDir = join(dir, "artifacts");
		const store = createFileArtifactStore({ baseDir });
		expect(readArtifactRefs(store, new Set(["abc"])).size).toBe(0);
		expect(existsSync(baseDir)).toBe(false);
		const { ref } = store.write(write);
		for (const source of [store, createInMemoryArtifactStore()]) {
			const { ref: bounded } = source.write({ ...write, content: "aé" });
			expect(source.read(bounded.id, { maxBytes: 3 })).toMatchObject({ content: "aé" });
			for (const maxBytes of [2, -1, NaN])
				expect(source.read(bounded.id, { maxBytes })).toMatchObject({ missing: true, reason: "unavailable" });
		}
		const ids = new Set([ref.id]);
		const meta = join(baseDir, `${ref.id}.meta.json`);
		const payload = join(baseDir, `${ref.id}.payload`);
		const original = readFileSync(meta, "utf8");
		const first = readArtifactRefs(store, ids);
		writeFileSync(meta, "{");
		expect(readArtifactRefs(store, ids).size).toBe(0);
		writeFileSync(meta, JSON.stringify({ ref: { ...ref, id: "different" }, references: [] }));
		expect(store.read(ref.id)).toMatchObject({ missing: true, reason: "unavailable" });
		expect(store.readRef(ref.id)).toBeUndefined();
		expect(store.has(ref.id)).toBe(false);
		expect(readArtifactRefs(store, ids).size).toBe(0);
		expect(store.addReference(ref.id, "holder")).toBe(false);
		expect(store.cleanup()).not.toContain(ref.id);
		expect(() => store.write(write)).toThrow(/different ID/);
		writeFileSync(meta, original);
		unlinkSync(payload);
		expect(readArtifactRefs(store, ids).size).toBe(0);
		store.write(write);
		expect(readArtifactRefs(store, ids).get(ref.id)).toEqual(ref);
		expect(first.get(ref.id)).toEqual(ref);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("retains legacy references when an existing marker names another holder", () => {
	const baseDir = mkdtempSync(join(tmpdir(), "pi-marker-conflict-"));
	try {
		const store = createFileArtifactStore({ baseDir });
		const { ref } = store.write(write);
		expect(store.addReference(ref.id, "owner")).toBe(true);
		const dir = join(baseDir, `${ref.id}.refs`);
		const path = join(dir, readdirSync(dir)[0]!);
		writeFileSync(path, "other");
		const meta = join(baseDir, `${ref.id}.meta.json`);
		const legacy = JSON.stringify({ ref, references: ["owner"] });
		writeFileSync(meta, legacy);
		expect(store.cleanup()).toEqual([]);
		expect(store.removeReference(ref.id, "owner")).toBe(false);
		expect(readFileSync(meta, "utf8")).toBe(legacy);
		writeFileSync(path, "owner");
		expect(store.removeReference(ref.id, "owner")).toBe(true);
		expect(store.cleanup()).toEqual([ref.id]);
	} finally {
		rmSync(baseDir, { recursive: true, force: true });
	}
});

it("keeps legacy holders through cleanup and releases only the last marker", () => {
	const baseDir = mkdtempSync(join(tmpdir(), "pi-artifact-holders-"));
	try {
		const store = createFileArtifactStore({ baseDir });
		const { ref } = store.write(write);
		const id = ref.id;
		writeFileSync(join(baseDir, `${id}.meta.json`), JSON.stringify({ ref, references: ["a", "b"] }));
		expect(store.cleanup()).toEqual([]);
		expect(store.removeReference(id, "a")).toBe(true);
		expect(store.addReference(id, "b")).toBe(true);
		expect(store.referenceCount(id)).toBe(1);
		expect(store.cleanup()).toEqual([]);
		expect(store.removeReference(id, "b")).toBe(true);
		expect(existsSync(join(baseDir, `${id}.refs`))).toBe(false);
		expect(store.cleanup()).toEqual([id]);
		expect(store.read(id)).toMatchObject({ missing: true, reason: "cleaned_up" });
	} finally {
		rmSync(baseDir, { recursive: true, force: true });
	}
});

it("looks up only genuine local misses in the parent and stops at an incomplete nearer copy", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-lineage-refs-"));
	try {
		const own = createFileArtifactStore({ baseDir: dir });
		const parent = createInMemoryArtifactStore();
		const local = own.write(write).ref;
		const inherited = parent.write({ ...write, content: "inherited" }).ref;
		parent.write(write);
		const parentRead = vi.fn((id: string) => parent.readRef(id));
		const resolveAncestors = vi.fn(() => [{ ...parent, readRef: parentRead, visitRefs: undefined }]);
		const lineage = createLineageArtifactStore(own, resolveAncestors);
		expect(readArtifactRefs(lineage, new Set([local.id])).get(local.id)).toEqual(local);
		expect(resolveAncestors).not.toHaveBeenCalled();
		unlinkSync(join(dir, `${local.id}.payload`));
		const found = readArtifactRefs(lineage, new Set([local.id, inherited.id]));
		expect([...found.keys()]).toEqual([inherited.id]);
		expect(parentRead.mock.calls).toEqual([[inherited.id]]);
		expect(lineage.readRef(local.id)).toBeUndefined();
		expect(lineage.has(local.id)).toBe(false);
		expect(lineage.has(inherited.id)).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("uses the public adapter of a wrapped store and ignores unrequested metadata", () => {
	const backing = createInMemoryArtifactStore();
	const known = backing.write(write).ref;
	const other = backing.write({ ...write, content: "other" }).ref;
	const wrapped = {
		...createLineageArtifactStore(backing, () => []),
		visitRefs: vi.fn((_ids: ReadonlySet<string>, visit: (id: string, ref: typeof known | undefined) => void) => {
			visit(other.id, other);
			visit(known.id, { ...known, toolName: "adapter" });
		}),
	};
	const result = readArtifactRefs(wrapped, new Set([known.id]));
	expect([...result.keys()]).toEqual([known.id]);
	expect(result.get(known.id)?.toolName).toBe("adapter");
	expect(wrapped.visitRefs).toHaveBeenCalledOnce();
});

it("retains background image payloads together and rolls back if the manifest cannot be retained", () => {
	const store = createInMemoryArtifactStore();
	const owner = { sessionId: "s", taskId: "t", toolName: "camera" };
	const images = [{ type: "image" as const, mimeType: "image/png", data: "AQ==" }];
	const writes = vi.spyOn(store, "write");
	const capture = captureBackgroundToolImages(store, images, owner);
	expect(writes.mock.calls.map(([request]) => [request.kind, request.sessionEntryId])).toEqual([
		["image", "t:image:1"],
		["tool_output", "t:images"],
	]);
	expect(store.cleanup()).toEqual([]);
	capture.discard();
	const ids = writes.mock.results.map((result) => result.value.ref.id);
	expect(ids.every((id) => !store.has(id))).toBe(true);
	const add = store.addReference;
	vi.spyOn(store, "addReference").mockImplementation(
		(id, holder) => store.readRef(id)?.kind === "image" && add(id, holder),
	);
	expect(() => captureBackgroundToolImages(store, images, owner)).toThrow("Image manifest could not be retained");
	expect(ids.every((id) => !store.has(id))).toBe(true);
});
