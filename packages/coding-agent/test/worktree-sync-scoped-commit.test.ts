import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { workerAuthorIdentity } from "../src/core/autonomy/worker-git-identity.ts";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { resolveWorktreeSyncSettings } from "../src/core/settings/fleet-capacity-settings.ts";
import { createWorktreeSyncToolDefinition, type WorktreeSyncToolInput } from "../src/core/tools/worktree-sync.ts";
import {
	createDefaultWorktreeSyncExec,
	createLane,
	runGit,
	type WorktreeSyncEngineDeps,
} from "../src/core/worktree-sync/git-engine.ts";
import { bindWorkerLaneByPath } from "../src/core/worktree-sync/worker-lane.ts";

const laneKey = "review";
const tracked = "src/one file.ts";
const sibling = "src/other.ts";

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "pi-lane-commit-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const cwd = join(root, "hub");
	await mkdir(join(cwd, "src"), { recursive: true });
	const exec = createDefaultWorktreeSyncExec();
	const deps: WorktreeSyncEngineDeps = {
		cwd,
		worktreesBaseDir: join(root, "lanes"),
		options: { maxLanes: 1 },
		exec: (command, args, options) =>
			exec(command, args, {
				...options,
				env: {
					PATH: process.env.PATH,
					SystemRoot: process.env.SystemRoot,
					HOME: root,
					USERPROFILE: root,
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: join(root, "empty-config"),
					GIT_AUTHOR_NAME: "Fixture",
					GIT_COMMITTER_NAME: "Fixture",
					GIT_AUTHOR_EMAIL: "fixture@example.invalid",
					GIT_COMMITTER_EMAIL: "fixture@example.invalid",
				},
			}),
	};
	const git = async (directory: string, ...args: string[]) => {
		const result = await runGit(deps, directory, args);
		expect(result.code, result.stderr).toBe(0);
		return result.stdout.trim();
	};
	await git(cwd, "init", "-q", "-b", "main", "--template=");
	for (const file of [tracked, sibling, "src/removed.ts"]) await writeFile(join(cwd, file), "original\n");
	await git(cwd, "add", "--", "src");
	await git(cwd, "commit", "-qm", "fixture");
	const created = await createLane(deps, { laneKey });
	if (created.code !== "ok") throw new Error(created.message);
	const lane = created.lane.worktreePath;
	expect((await bindWorkerLaneByPath(deps, lane, "worker-one"))?.code).toBe("bound");
	for (const file of [tracked, sibling, "src/new.ts"]) await writeFile(join(lane, file), "modified\n");
	await rm(join(lane, "src/removed.ts"));
	const tool = createWorktreeSyncToolDefinition({
		engineDeps: () => deps,
		settings: () => resolveWorktreeSyncSettings({}),
		isWorker: () => false,
		boundLaneKey: () => undefined,
	});
	const call = (input: WorktreeSyncToolInput, signal?: AbortSignal) =>
		tool.execute("fixture", { laneKey, ...input }, signal, undefined, {} as ExtensionContext);
	const invoke = async (input: WorktreeSyncToolInput, signal?: AbortSignal) => (await call(input, signal)).details;
	const commit = (paths?: string[], signal?: AbortSignal) =>
		invoke({ action: "git_commit", message: "Reviewed", paths }, signal);
	return { deps, lane, git: (...args: string[]) => git(lane, ...args), invoke, call, commit };
}

it("commits only named tracked modifications and preserves worker authorship and unrelated changes", async () => {
	const { commit, git } = await fixture();
	expect(await commit([tracked])).toMatchObject({ code: "ok", action: "git_commit" });
	expect(await git("show", "--format=", "--name-only", "HEAD")).toBe(tracked);
	expect(await git("log", "-1", "--format=%an <%ae>")).toBe(workerAuthorIdentity("worker-one"));
	expect(await git("show", `HEAD:${sibling}`)).toBe("original");
	expect(await git("diff", "--name-only")).toContain(sibling);
	expect(await git("rev-list", "--count", "main")).toBe("1");
});

it("refuses mixed or pre-staged work without changing the index and keeps the explicit staged workflow", async () => {
	const { commit, git, invoke } = await fixture();
	expect(await invoke({ action: "git_add", paths: ["src/new.ts"] })).toMatchObject({ code: "ok" });
	const index = await git("write-tree");
	expect(await commit([tracked])).toMatchObject({ code: "git_failed" });
	expect(await commit([])).toMatchObject({ code: "path_outside_lane" });
	expect(await git("write-tree")).toBe(index);
	expect(await commit()).toMatchObject({ code: "ok", action: "git_commit" });
	expect(await git("show", "--format=", "--name-only", "HEAD")).toBe("src/new.ts");
	expect(await git("show", `HEAD:${tracked}`)).toBe("original");
});

it("reads all unstaged changes by default but treats explicit diff and add paths literally", async () => {
	const { call, invoke, git } = await fixture();
	const diff = async (paths?: string[]) => (await call({ action: "git_diff", paths })).content;
	expect(JSON.stringify(await diff())).toContain(sibling);
	expect(JSON.stringify(await diff([tracked]))).toContain(tracked);
	expect(JSON.stringify(await diff(["src/*.ts"]))).not.toContain(sibling);
	for (const root of [".", "src/.."]) {
		expect(await invoke({ action: "git_add", paths: [tracked, root] })).toMatchObject({ code: "path_outside_lane" });
	}
	expect(await invoke({ action: "git_add", paths: ["src/*.ts"] })).toMatchObject({ code: "git_failed" });
	expect(await git("diff", "--cached", "--name-only")).toBe("");
});

it("refuses broad, untracked, deleted, escaping and partly invalid file lists before any mutation", async () => {
	const { commit, git, lane } = await fixture();
	const head = await git("rev-parse", "HEAD");
	for (const path of [
		"",
		".",
		"src",
		"src/*.ts",
		":(glob)src/*",
		"src/new.ts",
		"src/removed.ts",
		"../outside",
		lane,
	]) {
		expect(await commit([tracked, path])).toMatchObject({
			code: expect.stringMatching(/^(git_failed|path_outside_lane)$/),
		});
	}
	await git("switch", "-qc", "different");
	expect(await commit([tracked])).toMatchObject({ code: "git_failed" });
	expect(await git("rev-parse", "HEAD")).toBe(head);
	expect(await git("diff", "--cached", "--name-only")).toBe("");
});

it("stops on incomplete or cancelled status before invoking Git commit", async () => {
	const { deps, commit, git } = await fixture();
	const controller = new AbortController();
	const exec = deps.exec;
	let cancel = false;
	deps.exec = async (command, args, options) => {
		if (args.includes("commit")) throw new Error("unexpected commit");
		const result = await exec(command, args, options);
		if (!args.includes("--porcelain=v2")) return result;
		if (cancel) controller.abort(new Error("cancelled during status"));
		return { ...result, stdoutTruncated: !cancel };
	};
	expect(await commit([tracked])).toMatchObject({ code: "git_failed" });
	cancel = true;
	await expect(commit([tracked], controller.signal)).rejects.toThrow("cancelled during status");
	expect(await git("rev-list", "--count", "HEAD")).toBe("1");
});
