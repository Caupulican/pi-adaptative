import { execFileSync, type SpawnSyncReturns, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";

const script = fileURLToPath(new URL("../../../scripts/check-publication.mjs", import.meta.url));
const marker = `apikey_${"f".repeat(45)}_${"z".repeat(64)}`;

function repository() {
	const cwd = mkdtempSync(join(tmpdir(), "pi-publication-"));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	// Hooks can inherit an index or object directory belonging to the caller's real repository.
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
	env.GIT_CONFIG_NOSYSTEM = "1";
	env.GIT_CONFIG_GLOBAL = join(cwd, "fixture.gitconfig");
	writeFileSync(env.GIT_CONFIG_GLOBAL, "");
	env.GIT_TERMINAL_PROMPT = "0";
	const options = { cwd, env, encoding: "utf8", timeout: 10_000 } as const;
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
			...options,
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	const check = (input = "", destination?: string) =>
		spawnSync(process.execPath, [script, ...(input ? ["--push", ...(destination ? [destination] : [])] : [])], {
			...options,
			input,
		});
	git("init", "--template=", "--initial-branch=main", "-q");
	const file = join(cwd, "fixture");
	const commit = (content: string, subject: string) => {
		writeFileSync(file, content);
		git("add", "fixture");
		git("commit", "-qm", subject);
		return git("rev-parse", "HEAD");
	};
	return { cwd, git, check, file, commit };
}

function blocked(result: SpawnSyncReturns<string>) {
	expect(result.status).toBe(1);
	expect(result.stderr).toMatch(/Blocked possible credential/);
	expect((result.stdout + result.stderr).includes(marker)).toBe(false);
}

it("checks staged bytes and intermediate outgoing commits without echoing a candidate", () => {
	const { git, check, file } = repository();
	writeFileSync(file, "safe");
	git("add", "fixture");
	writeFileSync(file, marker);
	expect(check().status).toBe(0);
	git("commit", "-qm", "clean");
	const base = git("rev-parse", "HEAD");
	git("add", "fixture");
	writeFileSync(file, "safe");
	blocked(check());
	git("commit", "-qm", "intermediate");
	git("commit", "-qam", "clean again");
	const head = git("rev-parse", "HEAD");
	blocked(check(`HEAD ${head} refs/heads/main ${base}\n`));
	expect(check(`HEAD ${head} refs/heads/main ${git("rev-parse", "HEAD^")}\n`).status).toBe(0);
});

it("checks a new ref when the destination HEAD is absent locally and admits ref deletion", () => {
	const local = repository();
	const destination = repository();
	const head = local.commit("safe", "local clean");
	const remoteHead = destination.commit("destination baseline", "destination clean");
	expect(local.git("cat-file", "--batch-check=%(objectname)", "--batch-all-objects").split("\n")).not.toContain(
		remoteHead,
	);
	const zero = "0".repeat(head.length);
	const update = (next: string, prior = zero) => `HEAD ${next} refs/heads/new ${prior}\n`;
	expect(local.check(update(head), destination.cwd).status).toBe(0);
	local.commit(marker, "intermediate");
	const cleaned = local.commit("safe", "clean again");
	blocked(local.check(update(cleaned), destination.cwd));
	expect(local.check(update(zero, cleaned), destination.cwd).status).toBe(0);
});

it("reports an actionable error when the remote prior commit is not fetched locally", () => {
	const local = repository();
	const head = local.commit("safe", "local clean");
	const missingPrior = "a".repeat(head.length);
	const result = local.check(`HEAD ${head} refs/heads/main ${missingPrior}\n`);
	expect(result.status).toBe(1);
	expect(result.stderr).toContain(
		`Publication check could not diff against refs/heads/main (${missingPrior.slice(0, 12)}) because that remote commit is not in your local repository. Run 'git fetch' and rebase/merge before pushing. Nothing was sent.`,
	);
});
