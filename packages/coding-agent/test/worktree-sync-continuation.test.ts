import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { continueSync, type WorktreeSyncEngineDeps } from "../src/core/worktree-sync/git-engine.ts";
import { syncStorePaths, writeLane } from "../src/core/worktree-sync/store.ts";

it("refuses a partial index, then continues a rerere-staged stop once and records one completion", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-sync-continue-"));
	try {
		const paths = syncStorePaths(cwd);
		const laneKey = "review";
		const at = new Date(0).toISOString();
		await writeLane(paths, {
			laneKey,
			branch: "pi/wt/review",
			worktreePath: cwd,
			status: "active",
			createdAt: at,
			updatedAt: at,
		});
		let attempts = 0;
		let truncated = true;
		const merge = join(cwd, "rebase-merge");
		const deps: WorktreeSyncEngineDeps = {
			cwd,
			worktreesBaseDir: cwd,
			options: { maxLanes: 1 },
			fileExists: (path) => path === cwd || (path === merge && attempts < 2),
			exec: async (_command, args) => {
				const result = {
					stdout: "",
					stderr: "",
					code: 0,
					killed: false,
					stdoutTruncated: false,
					stderrTruncated: false,
				};
				if (args.includes("--show-toplevel")) return { ...result, stdout: `${cwd}\n${cwd}\n` };
				if (args.includes("--verify")) return { ...result, stdout: "a".repeat(40) };
				if (args[0] === "worktree") return { ...result, stdout: `worktree ${cwd}\nbranch refs/heads/main\n\n` };
				if (args.includes("--git-path")) return { ...result, stdout: `${merge}\n${join(cwd, "rebase-apply")}\n` };
				if (args[0] === "ls-files") return { ...result, stdoutTruncated: truncated };
				if (args.includes("--continue")) return { ...result, code: ++attempts === 1 ? 1 : 0 };
				throw new Error(`Unexpected Git command ${args.join(" ")}`);
			},
		};
		expect((await continueSync(deps, { laneKey })).code).toBe("git_error");
		expect(attempts).toBe(0);
		truncated = false;
		expect(await continueSync(deps, { laneKey })).toEqual({ code: "sync_clean", laneKey, autoContinued: 1 });
		expect(attempts).toBe(2);
		expect(JSON.parse(readFileSync(paths.eventsFile, "utf8"))).toMatchObject({
			event: "sync_completed",
			laneKey,
			autoContinued: 1,
		});
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
