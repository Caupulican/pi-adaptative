import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { configBackupsDir, stateFile, steeringCertificatesFile } from "../src/core/agent-paths.ts";
import { migrateAgentDirLayout, runMigrations } from "../src/migrations.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-layout-"));
	vi.stubEnv(ENV_AGENT_DIR, root);
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

it("leaves dedicated migrations their inputs and preserves both binaries on a collision", () => {
	for (const dir of ["commands", "tools", "bin"]) mkdirSync(join(root, dir));
	writeFileSync(join(root, "commands", "review.md"), "review");
	writeFileSync(join(root, "tools", "fd"), "old");
	writeFileSync(join(root, "bin", "fd"), "current");
	writeFileSync(join(root, "tools", "rg"), "search");
	const session = JSON.stringify({ type: "session", id: "valid", cwd: "/project" });
	writeFileSync(join(root, "prior.jsonl"), session);
	const foreign = JSON.stringify({ type: "session", id: "other", cwd: "C:\\project" });
	writeFileSync(join(root, "other.jsonl"), foreign);
	writeFileSync(join(root, "invalid.jsonl"), "{");
	runMigrations(root);
	expect(readFileSync(join(root, "sessions", "--project--", "prior.jsonl"), "utf8")).toBe(session);
	expect(readFileSync(join(root, "sessions", "--C--project--", "other.jsonl"), "utf8")).toBe(foreign);
	writeFileSync(join(root, "prior.jsonl"), `${session}\n`);
	migrateAgentDirLayout(root);
	expect(readFileSync(join(root, "prior.jsonl"), "utf8")).toBe(`${session}\n`);
	expect(readFileSync(join(root, "sessions", "--project--", "prior.jsonl"), "utf8")).toBe(session);
	expect(readFileSync(join(root, "invalid.jsonl"), "utf8")).toBe("{");
	expect(readFileSync(join(root, "prompts", "review.md"), "utf8")).toBe("review");
	expect(readFileSync(join(root, "bin", "rg"), "utf8")).toBe("search");
	expect(readFileSync(join(root, "bin", "fd"), "utf8")).toBe("current");
	expect(readFileSync(join(root, "tools", "fd"), "utf8")).toBe("old");
});

it("retains conflicting files and directory entries, leaving failed moves for their owner", () => {
	const backups = configBackupsDir(root);
	mkdirSync(backups, { recursive: true });
	mkdirSync(stateFile(root, "steering"));
	writeFileSync(join(backups, "item"), "current");
	writeFileSync(steeringCertificatesFile(root), "current");
	writeFileSync(stateFile(root, "runtime"), "occupied");
	mkdirSync(join(root, "runtime"));
	for (const [value, suffix] of [
		["first", ""],
		["second", ".legacy-1"],
	] as const) {
		mkdirSync(join(root, "backups"));
		writeFileSync(join(root, "backups", "item"), value);
		writeFileSync(join(root, "certificates.json"), value);
		migrateAgentDirLayout(root);
		const conflicts = stateFile(root, "migration-conflicts");
		expect(readFileSync(join(conflicts, "backups", `item${suffix}`), "utf8")).toBe(value);
		expect(readFileSync(join(conflicts, "root-files", `certificates.json${suffix}`), "utf8")).toBe(value);
	}
	expect(readFileSync(join(backups, "item"), "utf8")).toBe("current");
	expect(readFileSync(steeringCertificatesFile(root), "utf8")).toBe("current");
	expect(existsSync(join(root, "runtime"))).toBe(true);
});

it.skipIf(process.platform === "win32")("treats dangling destinations as occupied", () => {
	mkdirSync(stateFile(root, "steering"), { recursive: true });
	symlinkSync("missing", steeringCertificatesFile(root));
	writeFileSync(join(root, "certificates.json"), "legacy");
	migrateAgentDirLayout(root);
	expect(readlinkSync(steeringCertificatesFile(root))).toBe("missing");
	expect(readFileSync(stateFile(root, "migration-conflicts", "root-files", "certificates.json"), "utf8")).toBe(
		"legacy",
	);
});
