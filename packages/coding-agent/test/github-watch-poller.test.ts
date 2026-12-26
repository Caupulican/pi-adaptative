import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { createCiAttemptTerminalEvent } from "../src/core/events/host-event-contract.ts";
import {
	GithubWatchLink,
	GithubWatchPoller,
	type GithubWatchPollerDeps,
} from "../src/core/watches/github-watch-poller.ts";
import { type GithubWatchReader, githubReadingOutcome } from "../src/core/watches/github-watch-source.ts";

const sha = "a".repeat(40);
function attempt(runAttempt: number, repositoryId = 1) {
	return createCiAttemptTerminalEvent({
		identity: {
			provider: "github-actions",
			host: "example.org",
			repositoryId,
			workflowId: 2,
			runId: 3,
			runNumber: 4,
			runAttempt,
		},
		headSha: sha,
		workflowPath: ".github/workflows/ci.yml",
		runUrl: `https://example.org/org/repo${repositoryId}/actions/runs/3`,
		observedAt: "2026-11-05T00:01:00.000Z",
		conclusion: "failure",
	});
}

function waiting(watchId: string, runAttempt = 1) {
	return { watchId, incarnationId: `${watchId}-1`, sha, runId: 3, runAttempt };
}

function setup(events = [attempt(1)], now = () => 0) {
	const link = new GithubWatchLink();
	const failedCiJob = vi.fn<GithubWatchReader["failedCiJob"]>();
	const observe = vi.fn<GithubWatchReader["observe"]>();
	const observeCi = vi.fn<GithubWatchReader["observeCi"]>();
	link.provideReader({ failedCiJob, observe, observeCi, runsCreatedSince: vi.fn(), releasedBefore: vi.fn() });
	link.followCi({ runsOnPush: vi.fn() });
	const watches = {
		githubWatches: vi.fn<GithubWatchPollerDeps["watches"]["githubWatches"]>().mockReturnValue([]),
		ciJobsAwaited: vi.fn<GithubWatchPollerDeps["watches"]["ciJobsAwaited"]>().mockReturnValue([]),
		claimCi: vi.fn(),
		settleFailedJob: vi.fn(),
		observeGithub: vi.fn<GithubWatchPollerDeps["watches"]["observeGithub"]>(),
		subscribe: vi.fn(() => vi.fn()),
		noteFailing: vi.fn(),
		settleDeadlineRead: vi.fn(),
	};
	const poller = new GithubWatchPoller({
		link,
		watches,
		hostEvents: {
			feed: () => ({
				replayGaps: "",
				events: events.map((event, index) => ({
					event,
					acceptedOrdinal: index + 1,
					sourceSequence: index + 1,
					ready: true,
					current: true,
					rootApplicable: true,
				})),
			}),
			subscribe: () => vi.fn(),
		},
		timers: { now, setTimeout: vi.fn(), clearTimeout: vi.fn() },
		isDisposed: () => false,
		warn: vi.fn(),
	});
	return { poller, watches, failedCiJob, observe, observeCi, link };
}

it("shares a failed job across recipients even when claiming CI synchronously requests a new pass", async () => {
	const { poller, watches, failedCiJob, link } = setup();
	watches.githubWatches.mockReturnValueOnce([
		{ watchId: "root", incarnationId: "root-1", source: { type: "ci", sha } },
	]);
	const jobs = [waiting("root"), waiting("worker")];
	watches.ciJobsAwaited.mockImplementation(() => jobs.slice(watches.settleFailedJob.mock.calls.length));
	watches.claimCi.mockImplementationOnce(() => link.changed());
	failedCiJob.mockResolvedValue("build");
	poller.start();
	try {
		await nextTurn();
		expect(watches.claimCi).toHaveBeenCalledOnce();
		expect(failedCiJob).toHaveBeenCalledOnce();
		expect(watches.settleFailedJob.mock.calls).toEqual([
			["root", "root-1", { job: "build" }],
			["worker", "worker-1", { job: "build" }],
		]);
	} finally {
		await poller.stop();
	}
});

it("shares a failed read within a pass but isolates retries and new attempts", async () => {
	const { poller, watches, failedCiJob, link } = setup([attempt(1), attempt(2)]);
	watches.ciJobsAwaited.mockReturnValueOnce([waiting("a"), waiting("b", 2), waiting("c")]);
	failedCiJob
		.mockRejectedValueOnce(new Error("unavailable"))
		.mockResolvedValueOnce("retry")
		.mockResolvedValueOnce("new");
	poller.start();
	try {
		await nextTurn();
		const unread = { unread: { reason: "read-failed", detail: "unavailable" } };
		expect(watches.settleFailedJob.mock.calls).toEqual([
			["a", "a-1", unread],
			["b", "b-1", { job: "retry" }],
			["c", "c-1", unread],
		]);
		watches.ciJobsAwaited.mockReturnValueOnce([waiting("d")]);
		link.changed();
		await nextTurn();
		expect(watches.settleFailedJob).toHaveBeenCalledWith("d", "d-1", { job: "new" });
		expect(failedCiJob.mock.calls.map(([id]) => id.runAttempt)).toEqual([1, 2, 1]);
	} finally {
		await poller.stop();
	}
});

it("never guesses between two repositories sharing the replay identifiers", async () => {
	const { poller, watches, failedCiJob } = setup([attempt(1), attempt(1, 2)]);
	watches.ciJobsAwaited.mockReturnValueOnce([waiting("a")]);
	poller.start();
	try {
		await nextTurn();
		expect(watches.settleFailedJob).toHaveBeenCalledWith("a", "a-1", { unread: { reason: "attempt-gone" } });
		expect(failedCiJob).not.toHaveBeenCalled();
	} finally {
		await poller.stop();
	}
});

it("claims the newest current result once and shares only identical carried attempts at the deadline", async () => {
	const { poller, watches, observeCi } = setup([attempt(1), attempt(2)]);
	const carried = { runId: 3, runAttempt: 1 };
	watches.githubWatches.mockReturnValueOnce(
		[carried, carried, { ...carried, runAttempt: 2 }, undefined].map((prior, index) => ({
			watchId: String(index),
			incarnationId: `id-${index}`,
			source: { type: "ci", sha },
			carried: prior,
			deadlineReadSince: 0,
		})),
	);
	observeCi.mockResolvedValue({ ok: true, result: { state: "pending", status: "queued" } });
	poller.start();
	try {
		await nextTurn();
		expect(watches.claimCi.mock.calls).toEqual([[attempt(2)]]);
		expect(observeCi.mock.calls.map(([, prior]) => prior)).toEqual([
			carried,
			{ ...carried, runAttempt: 2 },
			undefined,
		]);
		expect(watches.observeGithub).toHaveBeenCalledTimes(4);
		expect(watches.settleDeadlineRead.mock.calls).toEqual([0, 1, 2, 3].map((n) => [String(n), `id-${n}`]));
	} finally {
		await poller.stop();
	}
});

it("does not settle an aborted lookup even if the reader returns a result", async () => {
	const { poller, watches, failedCiJob } = setup();
	const pending = Promise.withResolvers<string>();
	watches.ciJobsAwaited.mockReturnValueOnce([waiting("a"), waiting("b")]);
	failedCiJob.mockReturnValue(pending.promise);
	poller.start();
	await nextTurn();
	const stopped = poller.stop();
	pending.resolve("late");
	await stopped;
	expect(failedCiJob).toHaveBeenCalledOnce();
	expect(failedCiJob.mock.calls[0]![1].aborted).toBe(true);
	expect(watches.settleFailedJob).not.toHaveBeenCalled();
});

it("reads each polled subject once per repository and returns results in watch order", async () => {
	const { poller, watches, observe } = setup();
	const run = { type: "github_run", repo: "org/one", runId: 3 } as const;
	const other = { ...run, repo: "org/two" };
	const release = { type: "release", repo: run.repo, tag: "v1" } as const;
	watches.githubWatches.mockReturnValueOnce(
		[run, release, { ...run, repo: "Org/One" }, other].map((source, i) => ({
			watchId: String(i),
			incarnationId: `id-${i}`,
			source,
		})),
	);
	const reading = (status: string) => ({ ok: true, result: { state: "pending", status } }) as const;
	observe.mockResolvedValueOnce([reading("run"), reading("tag")]).mockResolvedValueOnce([reading("other")]);
	poller.start();
	try {
		await nextTurn();
		expect(observe.mock.calls.map(([repo, sources]) => [repo, sources])).toEqual([
			[run.repo, [run, release]],
			[other.repo, [other]],
		]);
		expect(watches.observeGithub.mock.calls).toEqual([
			["0", "id-0", reading("run"), 0],
			["1", "id-1", reading("tag"), 0],
			["2", "id-2", reading("run"), 0],
			["3", "id-3", reading("other"), 0],
		]);
	} finally {
		await poller.stop();
	}
});

it("anchors a shared result and its carried attempt before a synchronous ledger write advances the clock", async () => {
	let now = 61_000;
	const { poller, watches, observeCi } = setup([], () => now);
	const carried = { runId: 3, runAttempt: 1 };
	const result = { ...carried, state: "done", status: "completed", conclusion: "success" } as const;
	watches.githubWatches.mockReturnValueOnce(
		["a", "b"].map((id) => ({
			watchId: id,
			incarnationId: id,
			source: { type: "ci", sha },
			carried,
			deadlineReadSince: 60_000,
		})),
	);
	observeCi.mockResolvedValue({
		ok: true,
		result: { ...result, runAttempt: 2 },
		doneAgoMs: 900,
		carried: { result, doneAgoMs: 1_001 },
	});
	watches.observeGithub.mockImplementation(() => {
		now += 10;
		return "fired";
	});
	poller.start();
	try {
		await nextTurn();
		expect(observeCi).toHaveBeenCalledOnce();
		expect(watches.observeGithub).toHaveBeenCalledTimes(2);
		for (const [, , reading, observedAt] of watches.observeGithub.mock.calls) {
			expect(observedAt).toBe(61_000);
			const held = { ...result, observedAt: 60_000 };
			expect(githubReadingOutcome(60_000, held, reading, observedAt!)).toMatchObject({
				outcome: "fired",
				result: { runAttempt: 1, doneAt: 59_999 },
			});
		}
	} finally {
		await poller.stop();
	}
});

it("discards a shared observation when a recipient replaces the reader during delivery", async () => {
	const { poller, watches, observeCi, link } = setup([]);
	watches.githubWatches.mockReturnValueOnce(
		["a", "b"].map((id) => ({
			watchId: id,
			incarnationId: id,
			source: { type: "ci", sha },
			deadlineReadSince: 0,
		})),
	);
	observeCi.mockResolvedValue({ ok: true, result: { state: "pending", status: "queued" } });
	watches.observeGithub.mockImplementationOnce(() => {
		link.provideReader({ ...link.current!, observeCi: vi.fn() });
		return "recorded";
	});
	poller.start();
	try {
		await nextTurn();
		expect(watches.observeGithub).toHaveBeenCalledOnce();
		expect(watches.settleDeadlineRead).not.toHaveBeenCalled();
	} finally {
		await poller.stop();
	}
});
