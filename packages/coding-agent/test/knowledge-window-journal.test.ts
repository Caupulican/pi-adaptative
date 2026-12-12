import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { KnowledgeStore } from "../src/core/memory/knowledge-store.ts";
import { sha256Hex } from "../src/kernel/utils/sha256.ts";

it("restores only the original held window and rejects stale coverage changes", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-knowledge-window-"));
	const store = KnowledgeStore.open(dir);
	try {
		const journal = store.collection;
		const text = "first owner statement";
		const identity = {
			sourceId: "session/entry",
			digest: sha256Hex(text),
			createdAt: "2026-11-01T00:00:00.000Z",
		};
		const source = { ...identity, entryId: "entry", text, chars: text.length };
		const claim = journal.claim(
			{ ...identity, scope: { project: "", role: "", audience: "owner" }, extractorVersion: "1" },
			() => source.digest,
		)!;
		const window = journal.windows.next(claim, source)!;
		const plan = journal.install(claim, window.id, []);
		journal.windows.checkpoint(claim, window, "held");
		expect(() => journal.windows.checkpoint(claim, window, "done")).toThrow(/no longer pending/);
		expect(() => journal.windows.next(claim, { ...source, text: text.toUpperCase() })).toThrow(/identity changed/);
		expect(journal.read(claim)).toBeUndefined();
		expect(journal.windows.next(claim, source)).toEqual(window);
		expect(journal.read(claim)).toEqual(plan);
		journal.windows.checkpoint(claim, window, "done");
		expect(() => journal.windows.checkpoint(claim, window, "held")).toThrow(/no longer pending/);
		expect(() => journal.windows.split(claim, source, window)).toThrow(/no longer pending/);
		journal.windows.finish(claim, source.chars);
		expect(() => journal.assertCurrent(claim)).toThrow(/no longer current/);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
