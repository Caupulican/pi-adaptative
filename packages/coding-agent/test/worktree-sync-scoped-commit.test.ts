import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { workerAuthorIdentity } from "../src/core/autonomy/worker-git-identity.ts";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { resolveWorktreeSyncSettings } from "../src/core/settings/fleet-capacity-settings.ts";
import { createWorktreeSyncToolDefinition, type WorktreeSyncToolInput } from "../src/core/tools/worktree-sync.ts";
import type { WorktreeSyncPolicy } from "../src/core/worktree-sync/codes.ts";
import {
	buildSyncStatus,
	createDefaultWorktreeSyncExec,
	createLane,
	runGit,
	type WorktreeSyncEngineDeps,
} from "../src/core/worktree-sync/git-engine.ts";
import { WorktreeLaneGate } from "../src/core/worktree-sync/lane-gate.ts";
import { syncStorePaths } from "../src/core/worktree-sync/store.ts";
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
		settings: () => resolveWorktreeSyncSettings({ worktreeSync: { gate: "on", gateCommand: "git diff --check" } }),
		isWorker: () => false,
		boundLaneKey: () => undefined,
	});
	const call = (input: WorktreeSyncToolInput, signal?: AbortSignal) =>
		tool.execute("fixture", { laneKey, ...input }, signal, undefined, {} as ExtensionContext);
	const invoke = async (input: WorktreeSyncToolInput, signal?: AbortSignal) => (await call(input, signal)).details;
	const commit = (paths?: string[], signal?: AbortSignal) =>
		invoke({ action: "git_commit", message: "Reviewed", paths }, signal);
	return {
		deps,
		lane,
		git: (...args: string[]) => git(lane, ...args),
		hubGit: (...args: string[]) => git(cwd, ...args),
		invoke,
		call,
		commit,
	};
}

it("commits only named tracked modifications and preserves worker authorship and unrelated changes", async () => {
	const { commit, git } = await fixture();
	expect(await commit([tracked])).toMatchObject({ code: "ok", action: "git_commit", laneKey, truncated: false });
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

it("marks incomplete lane reviews and refuses to treat interrupted commands as successful", async () => {
	const { call, lane, deps } = await fixture();
	const diff = () => call({ action: "git_diff", paths: [tracked] });
	const receipt = { code: "ok", action: "git_diff", laneKey };
	expect((await diff()).details).toMatchObject({ ...receipt, truncated: false });
	await writeFile(join(lane, tracked), "changed".repeat(1300));
	const clipped = await diff();
	expect(clipped.details).toMatchObject({ ...receipt, truncated: true });
	expect(clipped.content[0]).toMatchObject({ text: expect.stringContaining("[output truncated]") });
	await writeFile(join(lane, tracked), "changed\n");
	const exec = deps.exec;
	let killed = false;
	deps.exec = async (command, args, options) => {
		const result = await exec(command, args, options);
		return args.includes("diff") ? { ...result, stdoutTruncated: !killed, killed } : result;
	};
	expect((await diff()).details).toMatchObject({ ...receipt, truncated: true });
	killed = true;
	expect((await diff()).details).toMatchObject({ code: "git_failed", action: "git_diff", laneKey });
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

it("keeps main at its prior tip when the configured gate is interrupted despite exit zero", async () => {
	const { deps, commit, git, invoke } = await fixture();
	const main = await git("rev-parse", "main");
	await git("add", "--", "src");
	expect(await commit()).toMatchObject({ code: "ok" });
	const tip = await git("rev-parse", "HEAD");
	expect(tip).not.toBe(main);
	const exec = deps.exec;
	const cancel = new AbortController();
	let gates = 0;
	deps.exec = async (command, args, options) => {
		const result = await exec(command, args, options);
		if (args.at(-1) !== "git diff --check") return result;
		expect(result.code).toBe(0);
		if (++gates === 1) return { ...result, killed: true };
		if (gates === 2) cancel.abort();
		return result;
	};
	for (const signal of [undefined, cancel.signal]) {
		expect(await invoke({ action: "land" }, signal)).toMatchObject({
			code: "gate_failed",
			message: expect.stringContaining("interrupted"),
		});
		expect(await git("rev-parse", "main")).toBe(main);
	}
	expect(await invoke({ action: "land" })).toMatchObject({ code: "ok", mainSha: tip, gate: "passed", epoch: 1 });
	expect(gates).toBe(3);
	expect(await git("rev-parse", "main")).toBe(tip);
});

it("refuses spawn errorMessage on exit zero and clears landing transaction on pre-ref abort or CAS failure", async () => {
	const { deps, commit, git, hubGit, invoke } = await fixture();
	const main = await git("rev-parse", "main");
	const txFile = syncStorePaths(join(deps.cwd, ".git")).landingTransactionFile;
	await git("add", "--", "src");
	expect(await commit()).toMatchObject({ code: "ok" });
	const tip = await git("rev-parse", "HEAD");
	const exec = deps.exec;
	deps.exec = async (command, args, options) => {
		const result = await exec(command, args, options);
		return args.at(-1) === "git diff --check" ? { ...result, errorMessage: "spawn EACCES" } : result;
	};
	expect(await invoke({ action: "land" })).toMatchObject({
		code: "gate_failed",
		gitStderr: expect.stringContaining("spawn EACCES"),
	});
	expect(await git("rev-parse", "main")).toBe(main);
	for (const cancelAt of [1, 2]) {
		const cancel = new AbortController();
		let scans = 0;
		let gates = 0;
		deps.exec = async (command, args, options) => {
			if (args[0] === "update-ref") throw new Error("unexpected update-ref after abort");
			if (args.at(-1) === "git diff --check") gates++;
			const result = await exec(command, args, options);
			if (args.includes("--porcelain=v2") && basename(options.cwd) === "hub" && ++scans === cancelAt)
				cancel.abort(new Error("stop pre-ref"));
			return result;
		};
		await expect(invoke({ action: "land" }, cancel.signal)).rejects.toThrow("stop pre-ref");
		expect(gates).toBe(cancelAt - 1);
		expect(existsSync(txFile)).toBe(false);
		expect(await git("rev-parse", "main")).toBe(main);
	}
	{
		const cancel = new AbortController();
		let sawGate = false;
		deps.exec = async (command, args, options) => {
			if (args[0] === "update-ref") throw new Error("unexpected update-ref after post-gate abort");
			if (args.at(-1) === "git diff --check") sawGate = true;
			const result = await exec(command, args, options);
			if (sawGate && args[0] === "rev-parse" && args.at(-1) === `refs/heads/pi/wt/${laneKey}`) {
				cancel.abort(new Error("stop post-gate tip"));
				return { ...result, code: 1, killed: true };
			}
			return result;
		};
		await expect(invoke({ action: "land" }, cancel.signal)).rejects.toThrow("stop post-gate tip");
		expect(sawGate).toBe(true);
		expect(existsSync(txFile)).toBe(false);
		expect(await git("rev-parse", "main")).toBe(main);
	}
	// Simulate an external main advance right before update-ref so CAS fails cleanly without leaving a stale transaction.
	deps.exec = async (command, args, options) => {
		if (args[0] === "update-ref") await hubGit("commit", "--allow-empty", "-qm", "external advance");
		return exec(command, args, options);
	};
	expect(await invoke({ action: "land" })).toMatchObject({ code: "git_error" });
	expect(existsSync(txFile)).toBe(false);
	expect(await git("rev-parse", "main")).not.toBe(tip);
	deps.exec = exec;
	expect(await hubGit("reset", "--hard", main)).toBeDefined();
	expect(await invoke({ action: "land" })).toMatchObject({ code: "ok", mainSha: tip, gate: "passed", epoch: 1 });
});

it("refuses overlaps on both rename sources and literal untracked names before moving main", async () => {
	const { deps, lane, git, hubGit, commit, invoke } = await fixture();
	const main = await git("rev-parse", "main");
	await hubGit("mv", "--", tracked, "src/hub-renamed.ts");
	await writeFile(join(deps.cwd, tracked), "recreated\n");
	await writeFile(join(deps.cwd, sibling), "local\n");
	await git("mv", "--", sibling, "src/lane-renamed.ts");
	for (const name of ["src/lane-renamed.ts", "src/removed.ts"]) await writeFile(join(lane, name), "original\n");
	const names = ["  leading.ts", "src/nested/file.ts"];
	if (process.platform !== "win32") names.push("src/arrow -> line\nbreak ");
	for (const root of [deps.cwd, lane]) {
		await mkdir(join(root, "src/nested"));
		for (const name of names) await writeFile(join(root, name), root === lane ? "incoming\n" : "local\n");
	}
	const hubStatusBefore = await hubGit("status", "--porcelain=v2", "-z", "--untracked-files=all");
	await git("add", "--", "src", names[0]!);
	expect(await commit()).toMatchObject({ code: "ok" });
	const landed = await invoke({ action: "land" });
	expect(landed).toMatchObject({
		code: "hub_dirty",
		paths: expect.arrayContaining([tracked, sibling, ...names]),
	});
	const paths = (landed as { paths?: string[] }).paths ?? [];
	expect(paths.filter((path) => path === tracked)).toHaveLength(1);
	expect(await git("rev-parse", "main")).toBe(main);
	expect(await hubGit("status", "--porcelain=v2", "-z", "--untracked-files=all")).toBe(hubStatusBefore);
});

it("refuses a disjoint unmerged hub index entry before moving main", async () => {
	const { deps, git, commit, invoke } = await fixture();
	const main = await git("rev-parse", "main");
	await git("add", "--", "src");
	expect(await commit()).toMatchObject({ code: "ok" });
	const exec = deps.exec;
	deps.exec = async (command, args, options) => {
		const result = await exec(command, args, options);
		if (args.includes("--porcelain=v2") && basename(options.cwd) === "hub") {
			return {
				...result,
				stdout: `${result.stdout}u UU N... 100644 100644 100644 100644 aaa bbb ccc unrelated-conflict.ts\0`,
			};
		}
		return result;
	};
	expect(await invoke({ action: "land" })).toMatchObject({
		code: "hub_dirty",
		paths: ["unrelated-conflict.ts"],
	});
	expect(await git("rev-parse", "main")).toBe(main);
});

it("rechecks file and directory collisions in both directions after the gate and before moving main", async () => {
	const { deps, lane, git, commit, invoke } = await fixture();
	const main = await git("rev-parse", "main");
	await mkdir(join(lane, "src/tree"));
	await writeFile(join(lane, "src/tree/incoming"), "incoming\n");
	await writeFile(join(lane, "src/leaf"), "incoming\n");
	await git("add", "--", "src");
	expect(await commit()).toMatchObject({ code: "ok" });
	const exec = deps.exec;
	deps.exec = async (command, args, options) => {
		const result = await exec(command, args, options);
		if (args.at(-1) === "git diff --check") {
			await mkdir(join(deps.cwd, "src/leaf"));
			await writeFile(join(deps.cwd, "src/leaf/local"), "local\n");
			await writeFile(join(deps.cwd, "src/tree"), "local\n");
		}
		return result;
	};
	expect(await invoke({ action: "land" })).toMatchObject({
		code: "hub_dirty",
		paths: expect.arrayContaining(["src/leaf/local", "src/tree"]),
	});
	expect(await git("rev-parse", "main")).toBe(main);
});

it("lands disjoint changes without disturbing staged or unstaged work on a similarly named path", async () => {
	const { deps, git, hubGit, commit, invoke } = await fixture();
	const keep = "src/new.ts.notes";
	await writeFile(join(deps.cwd, keep), "staged\n");
	await hubGit("add", "--", keep);
	await writeFile(join(deps.cwd, keep), "unstaged\n");
	await git("add", "--", "src");
	expect(await commit()).toMatchObject({ code: "ok" });
	const tip = await git("rev-parse", "HEAD");
	expect(await invoke({ action: "land" })).toMatchObject({ code: "ok", mainSha: tip, gate: "passed" });
	expect(await git("rev-parse", "main")).toBe(tip);
	expect(await hubGit("show", `:${keep}`)).toBe("staged");
	expect(await readFile(join(deps.cwd, keep), "utf8")).toBe("unstaged\n");
});

it("fails closed on interrupted, truncated or malformed landing path scans", async () => {
	const { deps, git, commit, invoke } = await fixture();
	const main = await git("rev-parse", "main");
	await git("add", "--", "src");
	expect(await commit()).toMatchObject({ code: "ok" });
	const exec = deps.exec;
	for (const scan of ["--name-only", "--porcelain=v2"]) {
		const malformed =
			scan === "--name-only" ? "missing terminator" : "2 R. N... 100644 100644 100644 abc abc R100 new\0";
		for (const fault of [{ killed: true }, { stdoutTruncated: true }, { stdout: malformed }]) {
			deps.exec = async (command, args, options) => {
				const result = await exec(command, args, options);
				return args.includes(scan) && basename(options.cwd) === "hub" ? { ...result, ...fault } : result;
			};
			expect(await invoke({ action: "land" })).toMatchObject({ code: "git_error" });
			expect(await git("rev-parse", "main")).toBe(main);
		}
	}
});

const notes = "src/new.ts.notes";
const blocked = { allowed: false, code: "sync_required" };

/** Bind the gate while fresh, then advance main outside Pi without touching the epoch file. */
async function staleLane() {
	const base = await fixture();
	const { deps, lane, git, hubGit, commit } = base;
	let policy: WorktreeSyncPolicy = "overlap_mandatory";
	const gate = new WorktreeLaneGate({ laneKey, engineDeps: () => ({ ...deps, cwd: lane }), policy: () => policy });
	const check = (signal?: AbortSignal) => gate.checkMutation("edit", undefined, join(lane, tracked), signal);
	await git("add", "--", "src");
	expect(await commit()).toMatchObject({ code: "ok" });
	expect(await check()).toEqual({ allowed: true });
	await writeFile(join(deps.cwd, notes), "disjoint\n");
	await hubGit("add", "--", notes);
	await hubGit("commit", "-qm", "independent change");
	return {
		...base,
		check,
		gate,
		status: () => buildSyncStatus(deps, { policy }),
		setPolicy: (next: WorktreeSyncPolicy) => {
			policy = next;
		},
	};
}

it("keeps the gate and status aligned across ordinary commits, policy changes and a later disjoint land", async () => {
	const { deps, hubGit, check, gate, status, setPolicy, invoke } = await staleLane();
	const stale = { laneKey, stale: true, overlapWithLastLand: [] };
	expect(await check()).toEqual({ allowed: true });
	expect(await status()).toMatchObject({
		code: "ok",
		epoch: 0,
		lanes: [{ ...stale, syncRequired: false }],
		advice: "stale lanes must sync before landing",
	});
	setPolicy("on_land_mandatory");
	expect(await check()).toMatchObject(blocked);
	expect(await status()).toMatchObject({ code: "ok", epoch: 0, lanes: [{ ...stale, syncRequired: true }] });
	setPolicy("overlap_mandatory");
	expect(await check()).toEqual({ allowed: true });
	await hubGit("mv", "--", tracked, "src/moved.ts");
	await hubGit("commit", "-qm", "rename overlapping source");
	expect(await check()).toMatchObject(blocked);
	expect(await status()).toMatchObject({ code: "ok", epoch: 0, lanes: [{ ...stale, syncRequired: true }] });
	for (const command of ["git status", "git add -- src/other.ts", "git commit -m save"])
		expect(await gate.checkMutation("bash", command)).toEqual({ allowed: true });
	expect(await gate.checkMutation("bash", "git update-ref refs/heads/main HEAD")).toMatchObject({
		allowed: false,
		code: "main_mutation_refused",
	});
	setPolicy("land_time_only");
	expect(await check()).toEqual({ allowed: true });
	setPolicy("overlap_mandatory");

	const later = await createLane({ ...deps, options: { maxLanes: 2 } }, { laneKey: "later" });
	if (later.code !== "ok") throw new Error(later.message);
	await writeFile(join(later.lane.worktreePath, notes), "later disjoint change\n");
	expect(await invoke({ action: "git_commit", laneKey: "later", message: "Follow up", paths: [notes] })).toMatchObject(
		{ code: "ok" },
	);
	expect(await invoke({ action: "land", laneKey: "later" })).toMatchObject({
		code: "ok",
		epoch: 1,
		changedPaths: [notes],
	});
	expect(await check()).toMatchObject(blocked);
	expect(await status()).toMatchObject({
		code: "ok",
		epoch: 1,
		advice: expect.stringContaining("must rebase main"),
		lanes: expect.arrayContaining([expect.objectContaining({ ...stale, syncRequired: true })]),
	});
});

it("refuses malformed or interrupted Git evidence in both the gate and status", async () => {
	const { deps, check, status } = await staleLane();
	const exec = deps.exec;
	for (const [scan, fault] of [
		["--verify", { stdout: "abc123\n" }],
		["--verify", { killed: true }],
		["--is-ancestor", { code: 0, stdout: "yes\n" }],
		["--is-ancestor", { code: 0, killed: true }],
		["merge-base", { stdout: "abc123\n" }],
		["merge-base", { killed: true }],
		["--name-only", { killed: true }],
	] as const) {
		deps.exec = async (command, args, options) => {
			const result = await exec(command, args, options);
			if (scan === "merge-base" && args.includes("--is-ancestor")) return result;
			if (scan === "--verify" && args.includes("refs/heads/main")) return result;
			return args.includes(scan) ? { ...result, ...fault } : result;
		};
		const code = scan === "merge-base" || scan === "--name-only" ? "sync_required" : "git_error";
		expect(await check(), scan).toMatchObject({ allowed: false, code });
		expect(await status(), scan).toMatchObject({ code: "git_error" });
	}
});

it("checks fresh tips without walking worktree contents or counting history before each edit", async () => {
	const { deps, check, status } = await staleLane();
	const exec = deps.exec;
	const commands: string[] = [];
	deps.exec = async (command, args, options) => {
		commands.push(args[0]!);
		const result = await exec(command, args, options);
		return args[0] === "rev-list" ? { ...result, stdout: "1\n" } : result;
	};
	expect(await check()).toEqual({ allowed: true });
	expect(commands).toContain("merge-base");
	for (const extra of ["worktree", "rev-list", "status"]) expect(commands).not.toContain(extra);
	expect(await status()).toMatchObject({ code: "git_error", message: expect.stringContaining("divergence") });
});

it("keeps a bound gate closed after losing repository context or the lane registration", async () => {
	const { deps, check, gate } = await staleLane();
	const exec = deps.exec;
	deps.exec = async (command, args, options) => {
		const result = await exec(command, args, options);
		return args.includes("--show-toplevel")
			? { ...result, code: 128, stdout: "", stderr: "not a git repository" }
			: result;
	};
	expect(await check()).toMatchObject({ allowed: false, code: "not_a_git_repo" });
	expect(await gate.checkMutation("bash", "git add -A && git commit -m save")).toMatchObject({
		allowed: false,
		code: "not_a_git_repo",
	});
	expect(await gate.checkMutation("bash", "git branch -D main")).toMatchObject({
		allowed: false,
		code: "main_mutation_refused",
	});
	deps.exec = exec;
	expect(await check()).toEqual({ allowed: true });
	await rm(join(syncStorePaths(join(deps.cwd, ".git")).lanesDir, `${laneKey}.json`));
	expect(await check()).toMatchObject({ allowed: false, code: "lane_not_found" });
	expect(await gate.checkMutation("bash", "git add -A && git commit -m save")).toMatchObject({
		allowed: false,
		code: "lane_not_found",
	});
});

it("propagates cancellation during the last overlap scan without approving or poisoning the next edit", async () => {
	const { deps, check, lane } = await staleLane();
	const cancel = new AbortController();
	deps.signal = new AbortController().signal;
	const exec = deps.exec;
	let scans = 0;
	deps.exec = async (command, args, options) => {
		const result = await exec(command, args, options);
		if (args.includes("--name-only") && ++scans === 2) {
			expect(options.signal?.aborted).toBe(false);
			cancel.abort(new Error("cancelled during overlap scan"));
			expect(options.signal?.aborted).toBe(true);
		}
		return result;
	};
	await expect(check(cancel.signal)).rejects.toThrow("cancelled during overlap scan");
	expect(deps.signal.aborted).toBe(false);
	expect(await check()).toEqual({ allowed: true });
	expect(await readFile(join(lane, tracked), "utf8")).toBe("modified\n");
});

it("keeps status available when an active lane checkout vanishes while keeping the gate closed and refusing redirected add", async () => {
	const { deps, lane, call, check, gate, status, setPolicy } = await staleLane();
	setPolicy("on_land_mandatory");
	expect(await gate.checkMutation("bash", "git -C /outside add -A")).toMatchObject({
		allowed: false,
		code: "main_mutation_refused",
	});
	const healthy = await createLane({ ...deps, options: { maxLanes: 2 } }, { laneKey: "healthy" });
	if (healthy.code !== "ok") throw new Error(healthy.message);
	const hubGate = new WorktreeLaneGate({ laneKey, engineDeps: () => deps, policy: () => "land_time_only" });
	for (const outside of [
		hubGate.checkMutation("bash", "git add -A"),
		gate.checkMutation("bash", "git add -A", deps.cwd),
	])
		expect(await outside).toMatchObject({ allowed: false, code: "path_outside_lane" });
	await rm(lane, { recursive: true, force: true });
	expect(await status()).toMatchObject({
		code: "ok",
		advice: expect.stringContaining("reconcile"),
		lanes: expect.arrayContaining([
			expect.objectContaining({
				laneKey,
				worktreePresent: false,
				syncRequired: false,
				syncBlockedBy: "worktree_missing",
			}),
			expect.objectContaining({ laneKey: "healthy", worktreePresent: true }),
		]),
	});
	const view = await call({ action: "status" });
	expect(view.content).toContainEqual(expect.objectContaining({ text: expect.stringContaining("worktree_missing") }));
	// The bound cwd itself is gone. A watcher still in the hub can identify the missing checkout.
	expect(await check()).toMatchObject({ allowed: false, code: "git_error" });
	for (const cmd of ["git add -A", "touch file"])
		expect(await hubGate.checkMutation("bash", cmd, lane)).toMatchObject({
			allowed: false,
			code: "worktree_missing",
		});
});

it("distinguishes a missing lane branch from ordinary staleness even with advisory sync", async () => {
	const { hubGit, check, gate, status, setPolicy } = await staleLane();
	setPolicy("land_time_only");
	await hubGit("update-ref", "-d", `refs/heads/pi/wt/${laneKey}`);
	expect(await status()).toMatchObject({
		code: "ok",
		lanes: [{ laneKey, worktreePresent: true, syncRequired: false, syncBlockedBy: "lane_not_found" }],
	});
	expect(await check()).toMatchObject({ allowed: false, code: "lane_not_found" });
	expect(await gate.checkMutation("bash", "git commit -m save")).toMatchObject({
		allowed: false,
		code: "lane_not_found",
	});
});
