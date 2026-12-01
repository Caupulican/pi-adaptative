/** A terminal paint reads the last PR observation without starting a subprocess. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { FooterDataProvider } from "../src/core/footer-data-provider.ts";
import {
	peekPullRequestView,
	pullRequestViewFromJson,
	readPullRequestView,
	refreshPullRequestView,
} from "../src/core/pull-request-view.ts";

const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (load) => ({ ...(await load<typeof import("node:child_process")>()), execFile }));

it("peeks at cold, cached, absent and stale branches without invoking gh", () => {
	vi.useFakeTimers();
	try {
		const cwd = "/fixture/pr";
		const branch = "feature";
		expect(peekPullRequestView(cwd, branch)).toBeUndefined();
		execFile.mockClear();
		for (const invalid of [null, "", "HEAD", "--help"]) {
			expect(readPullRequestView(cwd, invalid)).toBeUndefined();
		}
		expect(execFile).not.toHaveBeenCalled();
		refreshPullRequestView(cwd, branch);
		refreshPullRequestView(cwd, branch);
		expect(execFile).toHaveBeenCalledTimes(1);
		expect(execFile.mock.calls[0]![1]).toEqual([
			"pr",
			"view",
			branch,
			"--json",
			"number,state,isDraft,url,headRefName",
		]);
		const result = { number: 42, url: "https://example.test/pr/42", state: "OPEN" };
		execFile.mock.calls[0]![3](null, JSON.stringify({ ...result, headRefName: branch }));
		vi.advanceTimersByTime(180_000);
		expect(peekPullRequestView(cwd, branch)).toEqual({ ...result, state: "open" });
		expect(peekPullRequestView(cwd, "other")).toBeUndefined();
		expect(execFile).toHaveBeenCalledTimes(1);
		expect(readPullRequestView(cwd, branch)?.number).toBe(42);
		expect(execFile).toHaveBeenCalledTimes(2);
		execFile.mock.calls[1]![3](new Error("no PR"), "");
		expect(peekPullRequestView(cwd, branch)).toBeUndefined();
		expect(execFile).toHaveBeenCalledTimes(2);
	} finally {
		vi.useRealTimers();
	}
});

it("keeps overlapping branch responses in their own cache entries", () => {
	const cwd = "/fixture/branch-switch";
	execFile.mockClear();
	refreshPullRequestView(cwd, "branch-a");
	refreshPullRequestView(cwd, "branch-b");
	expect(execFile.mock.calls.map((call) => call[1][2])).toEqual(["branch-a", "branch-b"]);
	const result = { number: 99, state: "OPEN", url: "https://example.test/pr/99", headRefName: "branch-b" };
	const body = JSON.stringify(result);
	execFile.mock.calls[1]![3](null, body);
	execFile.mock.calls[0]![3](null, body);
	expect(peekPullRequestView(cwd, "branch-a")).toBeUndefined();
	expect(peekPullRequestView(cwd, "branch-b")).toEqual(pullRequestViewFromJson(body));
	expect(peekPullRequestView(cwd, "branch-b")?.number).toBe(99);
});

it("requires exact string headRefName when expectedBranch is given and handles numeric branch names", () => {
	const cwd = "/fixture/numeric-and-head";
	const bodyNoHead = JSON.stringify({ number: 77, state: "OPEN", url: "https://example.test/pr/77" });
	const bodyNullHead = JSON.stringify({
		number: 77,
		state: "OPEN",
		url: "https://example.test/pr/77",
		headRefName: null,
	});
	const bodyNumberHead = JSON.stringify({
		number: 77,
		state: "OPEN",
		url: "https://example.test/pr/77",
		headRefName: 123,
	});
	expect(pullRequestViewFromJson(bodyNoHead, "feature")).toBeUndefined();
	expect(pullRequestViewFromJson(bodyNullHead, "feature")).toBeUndefined();
	expect(pullRequestViewFromJson(bodyNumberHead, "123")).toBeUndefined();
	expect(
		pullRequestViewFromJson(
			JSON.stringify([
				{ number: 300, state: "OPEN", url: "https://example.test/pr/300", headRefName: "other" },
				{ number: 301, state: "MERGED", url: "https://example.test/pr/301", headRefName: "123" },
			]),
			"123",
		),
	).toEqual({ number: 301, state: "merged", url: "https://example.test/pr/301" });
	execFile.mockClear();
	refreshPullRequestView(cwd, "123");
	refreshPullRequestView(cwd, "#123");
	expect(execFile.mock.calls.map((call) => call[1])).toEqual([
		["pr", "list", "--head", "123", "--state", "all", "--json", "number,state,isDraft,url,headRefName"],
		["pr", "list", "--head", "#123", "--state", "all", "--json", "number,state,isDraft,url,headRefName"],
	]);
	execFile.mock.calls[0]![3](
		null,
		JSON.stringify([
			{ number: 399, state: "OPEN", url: "https://example.test/pr/399", headRefName: "wrong" },
			{ number: 400, state: "CLOSED", url: "https://example.test/pr/400", headRefName: "123" },
			{ number: 456, state: "OPEN", url: "https://example.test/pr/456", headRefName: "123" },
		]),
	);
	expect(peekPullRequestView(cwd, "123")?.number).toBe(456);
});

it("distinguishes a detached checkout from a branch literally named detached", () => {
	const cwd = mkdtempSync(join(tmpdir(), "workbench-pr-ref-"));
	try {
		mkdirSync(join(cwd, ".git"));
		for (const [head, expected] of [
			["a".repeat(40), "HEAD"],
			["ref: refs/heads/detached", "detached"],
		] as const) {
			writeFileSync(join(cwd, ".git", "HEAD"), `${head}\n`);
			const footer = new FooterDataProvider(cwd, { watchGit: false });
			try {
				expect(footer.getGitBranch()).toBe("detached");
				expect(footer.getGitHeadRef()).toBe(expected);
			} finally {
				footer.dispose();
			}
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
