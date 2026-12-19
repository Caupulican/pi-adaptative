import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	readSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { inspectAgentDirectoryLayout } from "../src/core/agent-directory-layout.ts";
import { getHarnessWriteProtectedPaths } from "../src/core/autonomy/lane-private-paths.ts";
import { type RepoTier, resolveRepoTier } from "../src/core/autonomy/repo-tier-policy.ts";
import { configBackupsDir, stateFile, steeringCertificatesFile } from "../src/core/storage/agent-paths.ts";
import { MAX_SESSION_HEADER_BYTES } from "../src/kernel/session/session-identity.ts";
import { migrateAgentDirLayout, migrateRootSession, runMigrations } from "../src/migrations.ts";

vi.mock("node:fs", async (load) => {
	const fs = await load<typeof import("node:fs")>();
	return { ...fs, readSync: vi.fn(fs.readSync) };
});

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

it("continues a short header read even when its prefix is valid JSON", async () => {
	const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
	const header = JSON.stringify({ type: "session", id: "valid", cwd: "/project" });
	writeFileSync(join(root, "prior.jsonl"), `${header}junk\n${header}\n`);
	const read = vi.mocked(readSync).mockClear();
	read.mockImplementationOnce((fd, buffer) => fs.readSync(fd, buffer, 0, header.length, 0));
	expect(migrateRootSession(root, "prior.jsonl", true)).toEqual({ skipped: "invalid session header" });
	expect(read.mock.calls.length).toBeGreaterThan(1);
	expect(read.mock.calls[0]?.[1].byteLength).toBeLessThan(MAX_SESSION_HEADER_BYTES);
});

it("admits a complete UTF-8 first line only within the session header byte limit", () => {
	const file = join(root, "prior.jsonl");
	const plan = () => migrateRootSession(root, "prior.jsonl", true);
	const header = JSON.stringify({ type: "session", id: "valid", cwd: "/project", note: "🌱".repeat(1024) });
	const exact = header + " ".repeat(MAX_SESSION_HEADER_BYTES - Buffer.byteLength(header));
	writeFileSync(file, `${header}\r\nignored\n`);
	expect(plan()).toHaveProperty("cwd", "/project");
	writeFileSync(file, `${exact}\n`);
	expect(plan()).toHaveProperty("cwd", "/project");
	writeFileSync(file, `${exact} \n`);
	expect(plan()).toEqual({ skipped: "invalid session header" });
	const malformed = Buffer.from(header);
	malformed[malformed.indexOf("🌱")] = 0xff;
	writeFileSync(file, malformed);
	expect(plan()).toEqual({ skipped: "invalid session header" });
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
		const options = { encoding: "utf8", timeout: 10_000, stdio: "pipe" } as const;
		const run = (args: string[], agentDir = root) =>
			execFileSync("bash", [fileURLToPath(script), ...args], {
				...options,
				env: { ...process.env, PI_AGENT_DIR: agentDir },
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
				{ ...options, cwd: root },
			),
		).toContain("Migrated: 2\nSkipped:  1");
		expect(run(["--dry-run"])).toContain("Migrated: 2\nSkipped:  1");
		for (const args of [["--dryrun"], ["--dry-run", "extra"]])
			expect(() => run(args)).toThrow("Usage: migrate-sessions.sh [--dry-run]");
		expect(readdirSync(root).sort()).toEqual(["bad.jsonl", "first.jsonl", "keep.json", "second.jsonl"]);
		expect(run([])).toContain("Migrated: 2\nSkipped:  1");
		expect(readdirSync(root).sort()).toEqual(["bad.jsonl", "keep.json", "sessions"]);
		expect(readdirSync(join(root, "sessions", "--project--")).sort()).toEqual(["first.jsonl", "second.jsonl"]);
		const missing = join(root, "missing");
		expect(run([], missing)).toContain(`No session files found in ${missing}`);
	},
);

it("keeps the active repository policy at startup without reactivating archived permissions", () => {
	const policy = (defaultTier: RepoTier) =>
		JSON.stringify({ schemaVersion: 1, defaultTier, precedence: [], rules: [], overrides: [] });
	const tier = () => resolveRepoTier({ cwd: root, agentDir: root, remotes: [] });
	const archive = stateFile(root, "legacy-layout", "root-files");
	mkdirSync(archive, { recursive: true });
	writeFileSync(join(archive, "repo-tiers.json"), policy("personal"));
	migrateAgentDirLayout(root);
	expect(tier()).toBeUndefined();

	const active = join(root, "repo-tiers.json");
	writeFileSync(active, policy("client"));
	writeFileSync(join(root, "unrelated.json"), "{}");
	expect(inspectAgentDirectoryLayout(root).unexpectedEntries).toEqual(["unrelated.json"]);
	expect(getHarnessWriteProtectedPaths(root, root)).toContain(active);
	expect(tier()).toBe("client");
	migrateAgentDirLayout(root);
	expect(readFileSync(active, "utf8")).toBe(policy("client"));
	expect(tier()).toBe("client");
	expect(readFileSync(join(archive, "unrelated.json"), "utf8")).toBe("{}");
	expect(readFileSync(join(archive, "repo-tiers.json"), "utf8")).toBe(policy("personal"));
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
