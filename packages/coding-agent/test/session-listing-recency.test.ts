import { mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	findMostRecentSession,
	newestSessionFileIn,
	SessionFileLinkError,
} from "../src/kernel/session/session-listing.ts";

it("checks newer headers first while preserving cwd and exclusion filters", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-resume-recency-"));
	try {
		const write = (id: string, seconds: number, cwd = dir) => {
			const path = join(dir, `${id}.jsonl`);
			writeFileSync(path, `${JSON.stringify({ type: "session", id, cwd, timestamp: new Date(0).toISOString() })}\n`);
			utimesSync(path, seconds, seconds);
			return path;
		};
		write("older", 100);
		const wanted = write("eligible", 200);
		write("skip", 300);
		write("foreign", 400, join(dir, "other"));
		write("auto-learn-fixture", 500);
		const damaged = join(dir, "damaged.jsonl");
		writeFileSync(damaged, "incomplete\n");
		utimesSync(damaged, 600, 600);
		expect(findMostRecentSession(dir, dir, (id) => id === "skip")).toBe(wanted);
		expect(newestSessionFileIn(dir, (id) => id === "skip" || id === "foreign", "refuse")?.path).toBe(wanted);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it.skipIf(process.platform === "win32")("only discovers a symlink when the read-only caller opts in", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-resume-link-"));
	try {
		const target = join(dir, "target");
		const alias = join(dir, "alias.jsonl");
		writeFileSync(target, `${JSON.stringify({ type: "session", id: "fixture", cwd: dir })}\n`);
		symlinkSync(target, alias);
		expect(findMostRecentSession(dir)).toBeNull();
		expect(() => newestSessionFileIn(dir, undefined, "refuse")).toThrow(SessionFileLinkError);
		expect(newestSessionFileIn(dir, undefined, "follow")?.path).toBe(alias);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
