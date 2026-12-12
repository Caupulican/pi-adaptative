import { expect, it, vi } from "vitest";
import { createCiAttemptTerminalEvent } from "../src/core/events/host-event-contract.ts";
import { parseSessionWatchRecord, SessionWatchLedger } from "../src/core/watches/session-watch-ledger.ts";
import { SessionWatchService } from "../src/core/watches/session-watch-service.ts";

const headSha = "a".repeat(40);
const event = createCiAttemptTerminalEvent({
	identity: {
		provider: "github-actions",
		host: "example.org",
		repositoryId: 1,
		workflowId: 2,
		runId: 3,
		runNumber: 4,
		runAttempt: 1,
	},
	headSha,
	workflowPath: ".github/workflows/ci.yml",
	runUrl: "https://example.org/org/repo/actions/runs/3",
	observedAt: "2026-11-05T00:01:00.000Z",
	conclusion: "failure",
});

function watches() {
	const sessionId = "s";
	const now = () => 10;
	const ledger = new SessionWatchLedger({ sessionId, path: () => undefined, now, warn: vi.fn() });
	const service = new SessionWatchService({
		sessionId,
		ledger,
		timers: { now, setTimeout: vi.fn(), clearTimeout: vi.fn() },
		checks: { admitWatch: vi.fn(), admitSubCall: vi.fn(), holdsTool: vi.fn() },
		legacyAgentWatches: vi.fn(),
		legacyWorkerWatches: vi.fn(),
		workerRuntimeLive: vi.fn(),
		subscribeWorkers: vi.fn(),
		deliverToSession: vi.fn(),
		wakeWorker: vi.fn(),
		armingEntry: vi.fn(),
		warnOwner: vi.fn(),
		stopWaiting: vi.fn(),
		isDisposed: vi.fn(),
		warn: vi.fn(),
	});
	const record = (watchId: string, expiresAt: number) =>
		parseSessionWatchRecord({
			watchId,
			incarnationId: watchId,
			condition: { type: "ci", sha: headSha },
			armedAt: 1,
			expiresAt,
			armedBy: { kind: "session", authority: "owner" },
			onFire: "Report",
			status: "live",
			cursor: { kind: "watch", truth: null, fires: 0 },
			wakes: [],
		});
	ledger.commit([record("live", 11), record("due", 10)]);
	return { ledger, service };
}

it("commits the live firing and held CI reading once and reuses coverage on replay", () => {
	const { ledger, service } = watches();
	const committed = vi.fn();
	ledger.subscribe(committed);
	expect(service.claimCi(event)).toBe(true);
	expect(service.claimCi(event)).toBe(true);
	expect(committed).toHaveBeenCalledTimes(1);
	expect(ledger.get("live")).toMatchObject({
		status: "fired",
		awaitingFailedJob: true,
		cursor: { fires: 1, spent: true },
		wakes: [{ kind: "fired", at: 10, delivered: false }],
	});
	expect(ledger.get("due")).toMatchObject({ status: "live", cursor: { fires: 0 }, result: { runId: 3 }, wakes: [] });
	const result = {
		state: "done",
		status: "completed",
		conclusion: "failure",
		runId: 3,
		runAttempt: 1,
		failedJob: "build",
	} as const;
	expect(service.observeGithub("due", "due", { result, doneAgoMs: 0 })).toBe("fired");
	expect(service.observeGithub("due", "due", { result, doneAgoMs: 0 })).toBe("stale");
	expect(ledger.get("due")).toMatchObject({ cursor: { fires: 1, spent: true }, wakes: [{ kind: "fired", at: 10 }] });
	expect(service.ciJobsAwaited().map(({ watchId }) => watchId)).toEqual(["live"]);
});

it("keeps an incomplete failure identity visible to the poller across replay", () => {
	const { ledger, service } = watches();
	const result = { state: "done", status: "completed", conclusion: "failure", runId: 3, url: "" } as const;
	expect(service.observeGithub("live", "live", { result })).toBe("fired");
	const replay = parseSessionWatchRecord(ledger.get("live"));
	ledger.commit([replay]);
	expect(service.ciJobsAwaited()).toEqual([
		{ watchId: "live", incarnationId: "live", sha: headSha, runId: 3, runAttempt: undefined },
	]);
	service.settleFailedJob("live", "live", { unread: { reason: "attempt-gone" } });
	expect(ledger.get("live")?.awaitingFailedJob).toBeUndefined();
	expect(ledger.get("live")?.wakes).toEqual(replay.wakes);
});

it("checks coverage against the ledger after synchronous commit listeners", () => {
	const { ledger, service } = watches();
	const unsubscribe = ledger.subscribe(() => {
		unsubscribe();
		ledger.commit([]);
	});
	expect(service.claimCi(event)).toBe(false);
});
