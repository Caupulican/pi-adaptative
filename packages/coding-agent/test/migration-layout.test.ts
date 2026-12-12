import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { configBackupsDir, stateFile, steeringCertificatesFile } from "../src/core/agent-paths.ts";
import { migrateAgentDirLayout, migrateRootSession, runMigrations } from "../src/migrations.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-layout-"));
	vi.stubEnv(ENV_AGENT_DIR, root);
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

it("plans root sessions without writes and rejects path names and non-session headers", () => {
	const session = JSON.stringify({ type: "session", id: "valid", cwd: "/project" });
	writeFileSync(join(root, "prior.jsonl"), session);
	writeFileSync(join(root, "foreign.jsonl"), JSON.stringify({ cwd: "/project" }));
	expect(migrateRootSession(root, "prior.jsonl", true)).toEqual({
		cwd: "/project",
		targetDir: join(root, "sessions", "--project--"),
	});
	for (const name of [
		"../prior.jsonl",
		"nested\\prior.jsonl",
		"C:prior.jsonl",
		join(root, "prior.jsonl"),
		"foreign.jsonl",
	])
		expect(migrateRootSession(root, name, true)).toHaveProperty("skipped");
	expect(readdirSync(root).sort()).toEqual(["foreign.jsonl", "prior.jsonl"]);
	expect(readFileSync(join(root, "prior.jsonl"), "utf8")).toBe(session);
});

it("leaves an occupied root-session target and its source unchanged", () => {
	const targetDir = join(root, "sessions", "--project--");
	mkdirSync(targetDir, { recursive: true });
	const source = JSON.stringify({ type: "session", id: "valid", cwd: "/project" });
	writeFileSync(join(root, "prior.jsonl"), source);
	writeFileSync(join(targetDir, "prior.jsonl"), "existing");
	for (const dryRun of [true, false])
		expect(migrateRootSession(root, "prior.jsonl", dryRun)).toEqual({ skipped: "target already exists" });
	expect(readFileSync(join(root, "prior.jsonl"), "utf8")).toBe(source);
	expect(readFileSync(join(targetDir, "prior.jsonl"), "utf8")).toBe("existing");
});

it.skipIf(process.platform === "win32")("does not replace a dangling root-session target", () => {
	const targetDir = join(root, "sessions", "--project--");
	mkdirSync(targetDir, { recursive: true });
	writeFileSync(join(root, "prior.jsonl"), JSON.stringify({ type: "session", id: "valid", cwd: "/project" }));
	symlinkSync("missing", join(targetDir, "prior.jsonl"));
	for (const dryRun of [true, false])
		expect(migrateRootSession(root, "prior.jsonl", dryRun)).toEqual({ skipped: "target already exists" });
	expect(readlinkSync(join(targetDir, "prior.jsonl"))).toBe("missing");
	expect(existsSync(join(root, "prior.jsonl"))).toBe(true);
});

it.skipIf(process.platform === "win32")(
	"keeps the shell command counting past its first row and dry runs without writes",
	() => {
		for (const name of ["first", "second"])
			writeFileSync(join(root, `${name}.jsonl`), JSON.stringify({ type: "session", id: name, cwd: "/project" }));
		writeFileSync(join(root, "bad.jsonl"), "invalid");
		writeFileSync(join(root, "keep.json"), "unrelated");
		const script = new URL("../scripts/migrate-sessions.sh", import.meta.url);
		const run = (args: string[]) =>
			execFileSync("bash", [fileURLToPath(script), ...args], {
				encoding: "utf8",
				env: { ...process.env, PI_AGENT_DIR: root },
			});
		expect(
			execFileSync(
				"node",
				[
					"--conditions=pi-source",
					fileURLToPath(new URL("../scripts/migrate-sessions.ts", import.meta.url)),
					root,
					"--dry-run",
				],
				{
					cwd: root,
					encoding: "utf8",
					env: process.env,
				},
			),
		).toContain("Migrated: 2\nSkipped:  1");
		expect(run(["--dry-run"])).toContain("Migrated: 2\nSkipped:  1");
		for (const args of [["--dryrun"], ["--dry-run", "extra"]]) expect(() => run(args)).toThrow();
		expect(readdirSync(root).sort()).toEqual(["bad.jsonl", "first.jsonl", "keep.json", "second.jsonl"]);
		expect(run([])).toContain("Migrated: 2\nSkipped:  1");
		expect(readdirSync(root).sort()).toEqual(["bad.jsonl", "keep.json", "sessions"]);
		expect(readdirSync(join(root, "sessions", "--project--")).sort()).toEqual(["first.jsonl", "second.jsonl"]);
		expect(
			execFileSync("bash", [fileURLToPath(script)], {
				encoding: "utf8",
				env: { ...process.env, PI_AGENT_DIR: join(root, "missing") },
			}),
		).toContain(`No session files found in ${join(root, "missing")}`);
	},
);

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
