import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { memoryLifecycleContext } from "../src/core/memory/memory-provider.ts";
import { OkfProjectMemoryStore } from "../src/core/memory/okf-project-memory-store.ts";
import { FileStoreProvider } from "../src/core/memory/providers/file-store.ts";

it("reports characters separately from bytes and publishes only completed drift repairs", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-managed-memory-"));
	try {
		const agentDir = join(root, "agent");
		const changed = vi.fn();
		const provider = new FileStoreProvider({ onDurableMemoryChanged: changed });
		await provider.initialize("fixture", memoryLifecycleContext({ agentDir, cwd: root, isChildSession: false }));
		changed.mockClear();
		const path = join(agentDir, "MEMORY.md");
		writeFileSync(path, "café");
		const tool = provider.getToolDefinitions()[0]!;
		const result = await tool.execute(
			"list",
			{ action: "list", target: "memory" },
			undefined,
			undefined,
			undefined as never,
		);
		expect(result.details).toMatchObject({ files: [{ currentBytes: 5, currentChars: 4, drift: true }] });
		expect(await provider.acceptDrift("memory")).toMatchObject({
			ok: true,
			message: expect.stringContaining("5 bytes"),
		});
		expect((await provider.acceptDrift("memory")).ok).toBe(true);
		expect(changed).toHaveBeenCalledTimes(1);
		writeFileSync(path, "different");
		expect((await provider.restoreManaged("memory")).ok).toBe(true);
		expect(readFileSync(path, "utf8")).toBe("café");
		expect(changed).toHaveBeenCalledTimes(2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("publishes only OKF records that the same store can compare and remove", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-okf-record-")));
	try {
		const store = new OkfProjectMemoryStore(root, root);
		const record = {
			type: "Implementation Note" as const,
			title: "Storage",
			description: "Keep a bounded record",
			scope: "project" as const,
			body: "café",
			evidenceRefs: ["source:1"],
		};
		await expect(store.put({ ...record, body: "界".repeat(6_000) })).rejects.toThrow(/byte limit/);
		const written = await store.put(record);
		expect(written.created).toBe(true);
		expect(await store.put(record)).toEqual({ ...written, created: false });
		await expect(store.remove(record.type, record.title, "different")).rejects.toThrow(/refusing removal/);
		expect(await store.remove(record.type, record.title, written.digest)).toEqual({ removed: true });
		expect(await store.remove(record.type, record.title, written.digest)).toEqual({ removed: false });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
