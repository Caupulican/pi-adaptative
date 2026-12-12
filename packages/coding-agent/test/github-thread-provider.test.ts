import { expect, it, vi } from "vitest";
import { GithubThreadProvider } from "../src/host/ci/github-thread-provider.ts";

const repo = {
	host: "github.com",
	nameWithOwner: "org/project",
	repositoryId: 1,
	workflowId: 2,
	workflowPath: "ci.yml",
};
const signal = new AbortController().signal;
const cursor = { afterId: 4, since: "2026-01-01T00:00:00.000Z" };
const review = {
	id: 7,
	state: "APPROVED",
	submitted_at: cursor.since,
	user: { login: "owner" },
	html_url: "https://github.com/org/project/pull/3",
};

it("finishes a cursor-crossing issue page but continues reviews past older submissions", async () => {
	const actor = { login: "owner" };
	const issue = { number: 3, html_url: "https://github.com/org/project/issues/3" };
	const assignment = { created_at: cursor.since, event: "assigned", assignee: actor, actor };
	const provider = new GithubThreadProvider({
		wait: vi.fn(),
		tail: vi.fn(),
		run: async (_command, args) => {
			switch (args.at(-1)) {
				case "user":
					return JSON.stringify(actor);
				case "repos/org/project/issues/events?per_page=100&page=1":
					return JSON.stringify([
						...Array(97).fill({ id: 4, created_at: cursor.since }),
						null,
						{ ...assignment, id: 7, issue: { ...issue, html_url: "not-a-url" } },
						{ ...assignment, id: 8, issue },
					]);
				case "repos/org/project/pulls/3/reviews?per_page=100&page=1":
					return JSON.stringify([
						...Array(99).fill({ id: 12, state: "PENDING" }),
						{ id: 9, state: "APPROVED", submitted_at: "2025-12-31T23:59:59Z" },
					]);
				case "repos/org/project/pulls/3/reviews?per_page=100&page=2":
					return JSON.stringify([review]);
				case "repos/org/project/pulls/3":
					return JSON.stringify({ head: { repo: { id: 1 }, ref: "feature" } });
				default:
					throw new Error("Unexpected page");
			}
		},
	});
	expect(await provider.issueEvents(repo, cursor, signal, new Set())).toMatchObject({
		cursor: { afterId: 8 },
		events: [{ githubId: 8, kind: "issue-assigned" }],
		skipped: 2,
		truncated: false,
	});
	expect(await provider.reviews(repo, 3, cursor, signal, new Set())).toMatchObject({
		cursor: { afterId: 9 },
		events: [{ githubId: 7, state: "approved" }],
		skipped: 0,
		truncated: false,
	});
});

it("propagates a transport TypeError during a branch lookup", async () => {
	const fault = new TypeError("command failed");
	const provider = new GithubThreadProvider({
		run: vi
			.fn()
			.mockResolvedValueOnce(JSON.stringify([review]))
			.mockRejectedValueOnce(fault),
		wait: vi.fn(),
		tail: vi.fn(),
	});
	await expect(provider.reviews(repo, 3, cursor, signal, new Set())).rejects.toBe(fault);
});

it("rejects a malformed listing instead of skipping it as an individual comment", async () => {
	const provider = new GithubThreadProvider({ run: async () => "{}", wait: vi.fn(), tail: vi.fn() });
	await expect(
		provider.comments(repo, "review-comment", { at: cursor.since, ids: [] }, signal, new Set()),
	).rejects.toThrow("Invalid GitHub listing");
});
