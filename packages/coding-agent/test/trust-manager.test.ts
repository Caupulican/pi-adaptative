import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ProjectTrustStore, readTrustFile } from "../src/core/trust-manager.ts";
import { migrateAgentDirLayout } from "../src/migrations.ts";

it("relocates the legacy store intact when no canonical decision exists", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-trust-relocate-"));
	try {
		const legacy = join(root, "trust.json");
		const original = '{"project":false}';
		writeFileSync(legacy, original);
		migrateAgentDirLayout(root);
		expect(existsSync(legacy)).toBe(false);
		expect(readFileSync(join(root, "state", "trust.json"), "utf8")).toBe(original);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("leaves both trust inputs intact for retry and gives canonical decisions precedence", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-trust-merge-"));
	try {
		const legacy = join(root, "trust.json");
		const canonical = join(root, "state", "trust.json");
		mkdirSync(join(root, "state"));
		const valid = '\uFEFF{"project":true,"other":null}';
		for (const [oldText, newText] of [
			[valid, "{"],
			[valid, "[]"],
			['{"project":"yes"}', valid],
		] as const) {
			writeFileSync(legacy, oldText);
			writeFileSync(canonical, newText);
			migrateAgentDirLayout(root);
			expect(readFileSync(legacy, "utf8")).toBe(oldText);
			expect(readFileSync(canonical, "utf8")).toBe(newText);
		}
		writeFileSync(legacy, valid);
		writeFileSync(canonical, '{"project":false}');
		migrateAgentDirLayout(root);
		expect(readTrustFile(legacy)).toBeUndefined();
		expect(readTrustFile(canonical)).toEqual({ project: false, other: null });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("keeps worker reads lock-free and refuses to overwrite malformed JSON or invalid decisions", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-trust-read-"));
	try {
		const worker = new ProjectTrustStore(root, { readOnly: true });
		const owner = new ProjectTrustStore(root, { readOnly: false });
		const path = join(root, "state", "trust.json");
		expect(worker.get(root)).toBeNull();
		worker.set(root, true);
		expect(existsSync(join(root, "state"))).toBe(false);
		owner.set(root, false);
		expect(worker.get(root)).toBe(false);
		writeFileSync(path, "{");
		owner.set(root, true);
		expect(readFileSync(path, "utf8")).toBe("{");
		writeFileSync(path, "[]");
		expect(() => worker.get(root)).toThrow("expected an object");
		writeFileSync(path, '{"project":1}');
		expect(() => owner.set(root, true)).toThrow('value for "project" must be true, false, or null');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
