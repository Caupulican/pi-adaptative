import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ciSubjectKey, createCiAttemptTerminalEvent } from "../src/core/events/host-event-contract.ts";
import type { CiCommandPort } from "../src/host/ci/ci-provider.ts";
import { CiSourceStore } from "../src/host/ci/ci-source-store.ts";
import { reconcile, runCiStatusCommand } from "../src/host/ci/ci-status-command.ts";
import { readCiStatus, statusFile } from "../src/host/ci/ci-status-record.ts";
import { GithubWatchHostReader } from "../src/host/ci/github-watch-reader.ts";

const { git, port, spawn, stdin } = vi.hoisted(() => ({
	git: vi.fn(),
	spawn: vi.fn(),
	stdin: vi.fn(),
	port: { run: vi.fn<CiCommandPort["run"]>(), wait: vi.fn(), tail: vi.fn() },
}));
vi.mock("node:child_process", async (load) => ({
	...(await load<typeof import("node:child_process")>()),
	execFileSync: git,
	spawn,
}));
vi.mock("node:fs", async (load) => {
	const fs = await load<typeof import("node:fs")>();
	return {
		...fs,
		readFileSync: (...args: Parameters<typeof fs.readFileSync>) =>
			args[0] === 0 ? stdin() : fs.readFileSync(...args),
	};
});
vi.mock("../src/core/process-matrix/self-launch-target.ts", () => ({
	getStableSelfLaunchTarget: () => ({ executable: "pi", argsPrefix: [] }),
}));
vi.mock("../src/host/ci/github-actions-ci-provider.ts", async (load) => ({
	...(await load<typeof import("../src/host/ci/github-actions-ci-provider.ts")>()),
	createCiCommandPort: () => port,
}));

const sha = "a".repeat(40);
const checkout = JSON.stringify({ nameWithOwner: "org/repo", url: "https://github.com/org/repo" });

afterEach(() => {
	vi.resetAllMocks();
});

it("binds the detached watch to the push while a manual watch starts its own registration", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-ci-handoff-"));
	const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	try {
		const paths = { root, gitDir: root, commonDir: root, statusDir: join(root, "pi-ci") };
		git.mockImplementation((_command, args) => {
			if (args[0] === "rev-parse") return [root, root, root].join("\n");
			throw new Error("unrelated history");
		});
		stdin.mockReturnValue(`refs/heads/main ${sha} refs/heads/main ${"0".repeat(40)}`);
		spawn.mockReturnValue({ on: vi.fn(), unref: vi.fn() });
		await runCiStatusCommand(["pre-push"], root);
		const argv = spawn.mock.calls[0]![1];
		const file = statusFile("main", paths);
		const read = () => readCiStatus("main", paths);
		expect(read()).toMatchObject({ state: "pending", sha });
		const newer = { state: "pending", sha: "b".repeat(40) };
		const starts: ReturnType<typeof read>[] = [];
		port.run.mockImplementation(async () => {
			starts.push(read());
			throw new Error("offline");
		});
		writeFileSync(file, JSON.stringify(newer));
		await runCiStatusCommand(argv, root);
		expect(read()).toEqual(newer);
		const pending = { state: "pending", sha, startedAt: "2026-11-05T00:01:00.000Z" };
		writeFileSync(file, JSON.stringify(pending));
		await runCiStatusCommand(argv, root);
		writeFileSync(file, JSON.stringify(newer));
		await runCiStatusCommand(["watch", sha, "main"], root);
		expect(starts).toMatchObject([
			newer,
			{ ...pending, pid: process.pid },
			{ sha, state: "pending", pid: process.pid },
		]);
		expect(read()).toMatchObject({ state: "watch_failed", sha });
	} finally {
		output.mockRestore();
		rmSync(root, { recursive: true, force: true });
	}
});

it("reconciles only this workflow's history and leaves a concurrent replacement of the branch intact", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-ci-status-"));
	try {
		const paths = { root, gitDir: root, commonDir: root, statusDir: join(root, "pi-ci") };
		const store = new CiSourceStore(paths.statusDir);
		const workflowPath = ".github/workflows/ci.yml";
		const event = createCiAttemptTerminalEvent({
			identity: {
				provider: "github-actions",
				host: "other.example",
				repositoryId: 1,
				workflowId: 2,
				runId: 3,
				runNumber: 1,
				runAttempt: 1,
			},
			headSha: sha,
			workflowPath,
			observedAt: "2026-11-05T00:01:00.000Z",
			conclusion: "success",
			runUrl: "https://other.example/org/repo/actions/runs/3",
		});
		expect(ciSubjectKey(event)).toBe(ciSubjectKey({ ...event.identity, headSha: sha }));
		expect(ciSubjectKey({ ...event, headSha: "b".repeat(40) })).not.toBe(ciSubjectKey(event));
		store.retain([event]);
		const file = statusFile("feature/test", paths);
		writeFileSync(file, JSON.stringify({ state: "pending", sha }));
		const newer = { state: "pending", sha: "b".repeat(40) };
		git.mockReturnValueOnce([root, root, root].join("\n")).mockImplementation(() => {
			throw new Error("unrelated history");
		});
		const listing = JSON.stringify({ total_count: 1, workflow_runs: [{ id: 3, run_number: 1, run_attempt: 2 }] });
		const attempts: number[] = [];
		port.run.mockImplementation(async (command, args) => {
			expect(command).toBe("gh");
			if (args[0] === "repo") return checkout;
			expect(args.slice(0, 3)).toEqual(["api", "--hostname", "github.com"]);
			const path = args.at(-1)!;
			if (path === "repos/org/repo") return '{"id":1}';
			if (path.endsWith("/workflows/ci.yml")) return JSON.stringify({ id: 2, path: workflowPath });
			if (path.endsWith(`/workflows/2/runs?head_sha=${sha}&per_page=100`)) return listing;
			const attempt = Number(path.split("/attempts/")[1]);
			attempts.push(attempt);
			writeFileSync(file, JSON.stringify(newer));
			return JSON.stringify({
				id: 3,
				run_number: 1,
				run_attempt: attempt,
				head_sha: sha,
				workflow_id: 2,
				repository: { id: 1 },
				status: "completed",
				conclusion: "success",
				html_url: "https://github.com/org/repo/actions/runs/3",
			});
		});
		await reconcile("feature/test", root);
		expect(attempts).toEqual([1, 2]);
		expect(readCiStatus("feature/test", paths)).toEqual(newer);
		expect(store.snapshot().runs).toHaveLength(2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("rejects a mismatched direct watch response while keeping the listed run and its GitHub time", async () => {
	const reader = new GithubWatchHostReader(port);
	const run = {
		id: 3,
		run_attempt: 1,
		status: "completed",
		conclusion: "success",
		updated_at: "2026-11-05T00:01:00Z",
	};
	const response = (body: unknown) => `Date: Thu, 05 Nov 2026 00:02:00 GMT\r\n\r\n${JSON.stringify(body)}`;
	port.run
		.mockResolvedValueOnce(checkout)
		.mockResolvedValueOnce(response({ workflow_runs: [run] }))
		.mockResolvedValueOnce(response(run));
	const source = { type: "github_run", repo: "org/repo", runId: 3 } as const;
	const [listed, other] = await reader.observe(
		source.repo,
		[source, { ...source, runId: 4 }],
		new AbortController().signal,
	);
	expect(listed).toMatchObject({ ok: true, result: { runId: 3, state: "done" } });
	expect(listed?.ok && listed.doneAgoMs).toBeGreaterThanOrEqual(60_000);
	expect(other).toMatchObject({ ok: false, reason: expect.stringContaining("different run") });
});
