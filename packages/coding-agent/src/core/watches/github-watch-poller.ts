/**
 * Reads CI watches from accepted host events and batches run and release observations by repository.
 * Each watch keeps its own failure streak and deadline. At the deadline even CI watches need a direct read
 * to establish completion time. A reopening session allows one poll interval for its reader to attach.
 */
import nodePath from "node:path";
import { pathContains } from "../../kernel/utils/paths.ts";
import type { CiAttemptIdentity, CiAttemptTerminalEvent } from "../events/host-event-contract.ts";
import type { RoutineHostEventFeed } from "../routines/routine-contract.ts";
import type { TimerPort } from "../util/timer-port.ts";
import {
	type CiPushTriggers,
	type GithubPolledSource,
	type GithubWatchReader,
	type GithubWatchReading,
	type GithubWatchSource,
	githubWatchSubject,
} from "./github-watch-source.ts";
import type { SessionWatchService } from "./session-watch-service.ts";

/** How often a run or a release a session waits on is read. */
export const GITHUB_WATCH_POLL_MS = 60_000;
/** Reads in a row that failed before the armer is told the watch is failing, as a condition watch's checks. */
export const GITHUB_WATCH_FAILING_AFTER = 5;

/** A checkout's CI source and the push triggers it follows. */
interface CiFollower {
	readonly triggers: CiPushTriggers;
	readonly root?: string;
	readonly matchesIdentity?: (identity: CiAttemptIdentity) => boolean;
}

export class GithubWatchLink {
	private reader: GithubWatchReader | undefined;
	private readonly ciFollowers: CiFollower[] = [];
	private commits: () => readonly string[] = () => [];
	private readonly listeners = new Set<() => void>();

	/** The host offers its reader of GitHub; the returned function withdraws it. */
	provideReader(reader: GithubWatchReader): () => void {
		this.reader = reader;
		this.changed();
		return () => {
			if (this.reader !== reader) return;
			this.reader = undefined;
			this.changed();
		};
	}

	/** Register a CI source follower; optional `root`/`matchesIdentity` disambiguate multi-repo workspaces. */
	followCi(
		triggers: CiPushTriggers,
		meta?: { readonly root?: string; readonly matchesIdentity?: (identity: CiAttemptIdentity) => boolean },
	): () => void {
		const follower: CiFollower = {
			triggers: { runsOnPush: triggers.runsOnPush.bind(triggers) },
			...(meta?.root ? { root: nodePath.resolve(meta.root) } : {}),
			...(meta?.matchesIdentity ? { matchesIdentity: meta.matchesIdentity } : {}),
		};
		this.ciFollowers.push(follower);
		this.changed();
		return () => {
			const index = this.ciFollowers.indexOf(follower);
			if (index < 0) return;
			this.ciFollowers.splice(index, 1);
			this.changed();
		};
	}

	get current(): GithubWatchReader | undefined {
		return this.reader;
	}

	/** Whether the host offers its reader of GitHub now. */
	get readsGithub(): boolean {
		return this.reader !== undefined;
	}

	get followsCi(): boolean {
		return this.ciFollowers.length > 0;
	}

	/** Whether the followed CI workflow runs for a push, while the CI source follows the checkout. */
	get ciTriggers(): CiPushTriggers | undefined {
		return this.ciTriggersFor();
	}

	/** Longest-prefix match for `dir` across followed repos, falling back to the last rootless follower. */
	ciTriggersFor(dir?: string): CiPushTriggers | undefined {
		if (dir) {
			const resolved = nodePath.resolve(dir);
			let best: CiFollower | undefined;
			for (const follower of this.ciFollowers) {
				if (!follower.root || !pathContains(follower.root, resolved)) continue;
				if (!best?.root || follower.root.length > best.root.length) best = follower;
			}
			if (best) return best.triggers;
		}
		return (this.ciFollowers.findLast((f) => !f.root) ?? (dir ? undefined : this.ciFollowers.at(-1)))?.triggers;
	}

	/** Return the local repo root owning a CI attempt identity, if a follower matches it. */
	repoRootFor(identity: CiAttemptIdentity): string | undefined {
		return this.ciFollowers.findLast((f) => f.root && f.matchesIdentity?.(identity))?.root;
	}

	/** The commits the session's live `ci` watches wait on, for the CI source to collect as subjects of its own. */
	ciShas(): readonly string[] {
		return this.commits();
	}

	/** The poller names the commits its watches wait on; the returned function stops it. */
	watchCommits(read: () => readonly string[]): () => void {
		this.commits = read;
		return () => {
			if (this.commits === read) this.commits = () => [];
		};
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	changed(): void {
		for (const listener of [...this.listeners]) listener();
	}
}

export interface GithubWatchPollerDeps {
	readonly watches: Pick<
		SessionWatchService,
		| "githubWatches"
		| "observeGithub"
		| "noteFailing"
		| "subscribe"
		| "claimCi"
		| "ciJobsAwaited"
		| "settleFailedJob"
		| "settleDeadlineRead"
	>;
	readonly link: GithubWatchLink;
	/** The session's accepted host events; read while a `ci` watch is live or a fired one's failed job is read. */
	readonly hostEvents: { feed(): RoutineHostEventFeed; subscribe(listener: () => void): () => void };
	readonly timers: TimerPort;
	isDisposed(): boolean;
	warn(message: string): void;
}

type LiveGithubWatch = ReturnType<SessionWatchService["githubWatches"]>[number];
type PolledWatch = LiveGithubWatch & { readonly source: GithubPolledSource };

/** The fields retained by the watch ledger. Two host identities can share this key. */
function watchedAttempt(sha: string, runId?: number, runAttempt?: number): string {
	return `${sha}:${runId}:${runAttempt}`;
}

/** Why a read could not be made, in the words the armer is told. */
export const NO_READER =
	"GitHub cannot be read from this session (no GitHub checkout was found here, or the gh command is unavailable)";
export const NO_CI_SOURCE =
	"this session does not collect its checkout's CI results (proactivity.ciEvents is off, or the checkout has no CI workflow)";

export class GithubWatchPoller {
	private readonly deps: GithubWatchPollerDeps;
	private readonly abort = new AbortController();
	private started = false;
	private stopped = false;
	private timer: unknown;
	private pass: Promise<void> | undefined;
	private again = false;
	/** When each watch (by incarnation) is read next; a new one is read at once. */
	private readonly nextRead = new Map<string, number>();
	/** Reads in a row that failed, by incarnation, and whether the armer heard the streak. */
	private readonly streaks = new Map<string, { failures: number; reported: boolean }>();
	private readonly unsubscribers: (() => void)[] = [];

	constructor(deps: GithubWatchPollerDeps) {
		this.deps = deps;
	}

	start(): void {
		if (this.started || this.stopped) return;
		this.started = true;
		const request = () => this.request();
		this.unsubscribers.push(
			this.deps.link.watchCommits(() => this.ciShas()),
			// Notify both the CI source and our own link listener once per change.
			this.deps.watches.subscribe(() => this.deps.link.changed()),
			this.deps.link.subscribe(request),
			this.deps.hostEvents.subscribe(request),
		);
		this.request();
	}

	async stop(): Promise<void> {
		if (this.stopped) return;
		this.stopped = true;
		this.abort.abort();
		this.clearTimer();
		for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
		await this.pass;
	}

	private get active(): boolean {
		return this.started && !this.stopped && !this.deps.isDisposed();
	}

	private current(reader: GithubWatchReader | undefined): boolean {
		return this.active && reader === this.deps.link.current;
	}

	private ciShas(watches = this.deps.watches.githubWatches(this.deps.timers.now())): readonly string[] {
		return [...new Set(watches.flatMap(({ source }) => (source.type === "ci" ? [source.sha] : [])))];
	}

	/** One pass at a time; a request during a pass runs exactly one more. */
	private request(): void {
		if (!this.active) return;
		if (this.pass) {
			this.again = true;
			return;
		}
		// claimCi can synchronously notify us through the ledger. Reserve the pass before it can re-enter.
		this.pass = Promise.resolve()
			.then(() => (this.active ? this.run() : undefined))
			.catch((error: unknown) => {
				if (this.active)
					this.deps.warn(`GitHub watch read failed: ${error instanceof Error ? error.message : String(error)}`);
			})
			.finally(() => {
				this.pass = undefined;
				if (!this.again) return;
				this.again = false;
				this.request();
			});
	}

	/** Even a failed ledger write schedules the next pass one interval later. */
	private async run(): Promise<void> {
		const nowMs = this.deps.timers.now();
		const watches = this.deps.watches.githubWatches(nowMs);
		const listed = new Set(watches.map((watch) => watch.incarnationId));
		for (const map of [this.nextRead, this.streaks])
			for (const key of [...map.keys()]) if (!listed.has(key)) map.delete(key);
		const atDeadline = watches.filter((watch) => watch.deadlineReadSince !== undefined);
		const live = watches.filter((watch) => watch.deadlineReadSince === undefined);
		const followed = this.deps.link.followsCi;
		const clocked = followed ? live.filter((watch) => watch.source.type !== "ci") : live;
		// Marked before any read: what this pass is to read now is next read an interval on, whether or not the pass ends.
		const due = clocked.filter((watch) => (this.nextRead.get(watch.incarnationId) ?? 0) <= nowMs);
		for (const watch of due) this.nextRead.set(watch.incarnationId, nowMs + GITHUB_WATCH_POLL_MS);
		let waits: number[] = [];
		let passed = false;
		try {
			// A result the CI source collected reaches a watch past its end time too, which carries it to its deadline read.
			if (followed) this.readCi(this.ciShas(watches));
			await this.readFailedJobs();
			const waitingReader = await this.readAtDeadline(atDeadline, nowMs);
			waits = waitingReader.map((watch) => (watch.deadlineReadSince ?? nowMs) + GITHUB_WATCH_POLL_MS);
			if (!this.active) return;
			const polled: PolledWatch[] = [];
			for (const watch of due) {
				if (!this.active) return;
				if (isPolled(watch)) polled.push(watch);
				// A `ci` watch here is one no CI source collects for: it cannot be read.
				else this.failed(watch, NO_CI_SOURCE);
			}
			await this.readPolled(polled);
			passed = true;
		} finally {
			// A pass that threw is read again one interval on, whatever it held (a deadline read, a failed job, a CI result).
			this.followNextRead(clocked, passed ? waits : [...waits, nowMs + GITHUB_WATCH_POLL_MS]);
		}
	}

	/**
	 * The deadline read of each watch past its end time, settled whether it read the watch or failed; returns those still
	 * waiting for the host's reader (up to one read interval after their end time was reached).
	 */
	private async readAtDeadline(watches: readonly LiveGithubWatch[], nowMs: number): Promise<LiveGithubWatch[]> {
		const reader = this.deps.link.current;
		const ready = watches.filter(
			(watch) => reader !== undefined || nowMs >= (watch.deadlineReadSince ?? nowMs) + GITHUB_WATCH_POLL_MS,
		);
		await this.readPolled(ready.filter(isPolled));
		// A carried attempt also needs its own completion time. Only identical observations can be shared.
		const commits = ready.flatMap((watch) => (watch.source.type === "ci" ? [{ watch, sha: watch.source.sha }] : []));
		const byAttempt = Map.groupBy(commits, ({ sha, watch: { carried } }) =>
			watchedAttempt(sha, carried?.runId, carried?.runAttempt),
		);
		for (const group of byAttempt.values()) {
			if (!this.current(reader)) return [...watches];
			const { sha, watch } = group[0]!;
			const reading = reader
				? await reader.observeCi(sha, watch.carried, this.abort.signal)
				: ({ ok: false, reason: NO_READER } as const);
			const observedAt = this.deps.timers.now();
			for (const recipient of group) {
				if (!this.current(reader)) return [...watches];
				this.deliver(recipient.watch, reading, observedAt);
			}
		}
		for (const watch of ready) {
			if (!this.current(reader)) return [...watches];
			this.deps.watches.settleDeadlineRead(watch.watchId, watch.incarnationId);
		}
		return watches.filter((watch) => !ready.includes(watch));
	}

	/** Claim all watches on each commit together using its newest current result. */
	private readCi(shas: readonly string[]): void {
		if (!shas.length) return;
		const latest = new Map<string, { ordinal: number; event: CiAttemptTerminalEvent }>();
		for (const result of this.ciResults()) {
			const sha = result.event.headSha;
			const prior = latest.get(sha);
			if (result.current && (!prior || result.ordinal > prior.ordinal)) latest.set(sha, result);
		}
		for (const sha of shas) {
			const result = latest.get(sha);
			if (result && this.active) this.deps.watches.claimCi(result.event);
		}
	}

	private ciResults(): { ordinal: number; event: CiAttemptTerminalEvent; current: boolean }[] {
		return this.deps.hostEvents
			.feed()
			.events.flatMap((fact) =>
				fact.event.kind === "ci-attempt-terminal"
					? [{ ordinal: fact.acceptedOrdinal, event: fact.event, current: fact.current }]
					: [],
			);
	}

	/**
	 * The first failed job of each failed attempt a watch fired on. The attempt's conclusion is the result the watch fired
	 * on; the wake waits for this read, which names the job, finds none, or says why it could not be read.
	 */
	private async readFailedJobs(): Promise<void> {
		const awaited = this.deps.watches.ciJobsAwaited();
		if (awaited.length === 0) return;
		const reader = this.deps.link.current;
		const results = new Map<string, CiAttemptTerminalEvent | null>();
		for (const { event } of this.ciResults()) {
			const id = watchedAttempt(event.headSha, event.identity.runId, event.identity.runAttempt);
			const prior = results.get(id);
			// Replayed watches have no repository field. A conflict must remain ambiguous for this pass.
			results.set(id, prior === undefined || prior?.eventId === event.eventId ? event : null);
		}
		// The session and its workers can all fire on one attempt. Share its result only within this pass.
		const reads = new Map<string, Parameters<SessionWatchService["settleFailedJob"]>[2]>();
		for (const watch of awaited) {
			if (!this.current(reader)) return;
			const attempt = results.get(watchedAttempt(watch.sha, watch.runId, watch.runAttempt));
			let read = attempt ? reads.get(attempt.eventId) : undefined;
			if (!reader) read = { unread: { reason: "no-reader" } };
			else if (!attempt) read = { unread: { reason: "attempt-gone" } };
			else if (!read) {
				try {
					const job = await reader.failedCiJob(attempt.identity, this.abort.signal);
					read = job === undefined ? {} : { job };
				} catch (error) {
					read = {
						unread: { reason: "read-failed", detail: error instanceof Error ? error.message : String(error) },
					};
				}
				if (!this.current(reader)) return;
				reads.set(attempt.eventId, read);
			}
			this.deps.watches.settleFailedJob(watch.watchId, watch.incarnationId, read);
		}
	}

	/** One read per repository of the runs and releases waited on in it. */
	private async readPolled(watches: readonly PolledWatch[]): Promise<void> {
		if (watches.length === 0) return;
		const reader = this.deps.link.current;
		if (!reader) {
			for (const watch of watches) if (this.current(reader)) this.failed(watch, NO_READER);
			return;
		}
		const byRepo = Map.groupBy(watches, ({ source }) => source.repo?.toLowerCase());
		for (const group of byRepo.values()) {
			if (!this.current(reader)) return;
			const sources: GithubPolledSource[] = [];
			const slots = new Map<string, number>();
			for (const { source } of group) {
				const subject = githubWatchSubject(source);
				if (slots.has(subject)) continue;
				slots.set(subject, sources.length);
				sources.push(source);
			}
			// Only GitHub's read counts toward a watch's failing streak: a ledger write that fails below throws to the
			// pass's warning (`request`), and the pass reads again one interval on.
			let readings: readonly GithubWatchReading[];
			try {
				readings = await reader.observe(group[0]!.source.repo, sources, this.abort.signal);
				if (readings.length !== sources.length) throw new Error("GitHub returned a different number of readings.");
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				readings = sources.map(() => ({ ok: false, reason }));
			}
			const observedAt = this.deps.timers.now();
			for (const watch of group) {
				if (!this.current(reader)) return;
				this.deliver(watch, readings[slots.get(githubWatchSubject(watch.source))!], observedAt);
			}
		}
	}

	private deliver(watch: LiveGithubWatch, reading: GithubWatchReading | undefined, observedAt: number): void {
		if (!reading?.ok) {
			this.failed(watch, reading?.reason ?? "no reading");
			return;
		}
		this.streaks.delete(watch.incarnationId);
		this.deps.watches.observeGithub(watch.watchId, watch.incarnationId, reading, observedAt);
	}

	/** One more failed read of a watch; the armer hears the streak once it reaches {@link GITHUB_WATCH_FAILING_AFTER}. */
	private failed(watch: LiveGithubWatch, reason: string): void {
		const streak = this.streaks.get(watch.incarnationId) ?? { failures: 0, reported: false };
		streak.failures += 1;
		this.streaks.set(watch.incarnationId, streak);
		if (streak.failures < GITHUB_WATCH_FAILING_AFTER || streak.reported) return;
		streak.reported = true;
		this.deps.watches.noteFailing({
			routineId: watch.watchId,
			incarnationId: watch.incarnationId,
			cause: "check-failed",
			failures: streak.failures,
			reason: reason.slice(0, 500),
		});
	}

	/** One timer at the next read of a watch read on a clock, or at the end of a deadline read's wait for the reader. */
	private followNextRead(watches: readonly LiveGithubWatch[], waits: readonly number[]): void {
		this.clearTimer();
		if (!this.active || watches.length + waits.length === 0) return;
		const next = Math.min(...watches.map((watch) => this.nextRead.get(watch.incarnationId) ?? 0), ...waits);
		this.timer = this.deps.timers.setTimeout(
			() => {
				this.timer = undefined;
				this.request();
			},
			Math.max(0, next - this.deps.timers.now()),
		);
	}

	private clearTimer(): void {
		if (this.timer === undefined) return;
		this.deps.timers.clearTimeout(this.timer);
		this.timer = undefined;
	}
}

function isPolled(watch: { readonly source: GithubWatchSource }): watch is PolledWatch {
	return watch.source.type !== "ci";
}
