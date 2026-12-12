import { blockingSleepMs, SYSTEM_TIMER_PORT, type TimerPort } from "../../kernel/timer-port.ts";

/** Session owners share the provider timer contract. */
export {
	alarmAt,
	type RepeatingAlarm,
	repeatEvery,
	SYSTEM_TIMER_PORT,
	type TimerOptions,
	type TimerPort,
	type WallAlarm,
} from "../../kernel/timer-port.ts";

/**
 * The owners whose alarms run on the session's injected timers. Each is one time domain: the deadlines an owner
 * persists and the alarms it arms for them read the same port, so a host that drives one owner's time never moves
 * another owner's.
 * - `write-reservation`: the retained write-reservation release backoff.
 * - `orchestration`: the durable task runtime's clock and the worker retry ladder's alarms (the ladder persists its
 *   not-before deadline through that runtime, which checks it again when the retry resumes). A worker attempt's lease
 *   deadline is persisted and checked on this clock too.
 * - `retention`: the idle delay of orchestration retention's release pass.
 * - `worker-notification`: the worker terminal handoff retry and its observation watchdog.
 * - `background-tool-task`: the foreground handoff delay, task watchdogs, wait bound and wake-up delivery retry.
 * - `history`: the summary hierarchy's domain time and the timers that wake it.
 * - `system-one-retry`: the backoff between System One provider requests.
 * - `session-release`: the independent bound for releasing session inputs, mutations and context consumers.
 * - `session-closing`: the shared monotonic grace for trailing session producers.
 * - `foreground`: the overdue watchdog of the waits for the foreground (submission, history claim, idle).
 * - `foreground-retry`: the foreground auto-retry backoff and its overdue watchdog.
 * - `provider-admission`: the provider admission gate's pauses (model quota, provider limit, capacity, emergency stop)
 *   and the admission ledger's hold heartbeat and staleness clock, and the clock of the model exhaustions whose resets
 *   the gate waits out.
 * - `worker-lease`: the heartbeat that renews a running worker attempt's lease. It is its own owner so a host that
 *   drives `orchestration` past a lease deadline expires the lease instead of firing the renewal first.
 * - `goal-continuation`: the goal auto-continue wake and the clock of a bound worker's never-hang deadline. The goal
 *   tool stamps its events (a dispatched worker's `boundAt` among them), the runtime snapshot decides the deadline, and
 *   the wake (the continuation delay, a persisted worker-deadline resume and the scheduled-failure retry) is armed for
 *   what is left of it, all on this port. The goal session's own stamps (pause, resume, system stops, accounting) and
 *   the goal's wall-clock budget stay on the system clock.
 * - `worker-wait`: the bound of a delegate wait and the watchdog of its blocked write-reservation restore.
 * - `ordinary-work`: the clock ordinary request records are stamped on, and the alarm for when a request's wait on the
 *   workers it launched runs out (`ordinary-work-wait.ts`). A worker retry's instant is read from `orchestration` and
 *   carried over as an offset.
 * - `compaction-retry`: the backoff between attempts of a compaction whose summarizer request failed transiently.
 * - `worker-attempt`: elapsed supervision time and the worker's per-attempt wall-clock bound.
 * - `worker-prefix`: a worker waiting for a sibling to warm a shared prompt prefix.
 * - `worker-provider-retry`: the backoff between a worker's transiently failed provider request and its retry.
 * - `worker-accounting`: retry of a received worker usage receipt whose persistence or publication failed.
 * - `worker-settlement`: the bounded join of a worker's physically executing inner calls after logical completion.
 * - `branch-summary-retry`: the backoff between attempts of a tree navigation's branch summary request.
 * - `worktree-sync`: the backoff between rename attempts of a worktree store record replacement (epoch, landing
 *   transaction, lane registration) whose rename failed transiently.
 * - `tool-recovery-log`: the bound of a flush of the tool recovery log, which a closing session waits on for the log
 *   worker's acknowledgement.
 * - `proactivity`: the idle delay and shared read window of a proactive review. Only idle foregrounds arm reviews and
 *   every gate is checked again when the alarm fires.
 * - `knowledge-collection`: the original-owner collector's idle delay and bounded pass deadline.
 * - `routines`: the clock routine edits, claims and results are stamped with, and the scheduler's slot, lease and retry
 *   alarms (`alarmAt`, which re-reads this clock at least every `WALL_ALARM_RECHECK_MS`).
 * - `routine-intake`: the idle delay after an owner turn before routine intake reads it, the intake pass deadline and
 *   its retry delay.
 * - `continuous-chat`: bounded summary-request transport backoff and the chat's retained work-claim releases. After
 *   request recovery is exhausted, failed summary work retries on a later arrival, never on an alarm. One wall alarm
 *   wakes dispatch when a daily-spend, provider-limit, or response-accounting hold may have lifted.
 * - `system-prompt`: the clock the date a system prompt states is read from, pinned at the first build and advanced
 *   only at a cold moment. It arms no alarm.
 * - `channel-poll`: the schedule of a shipped channel transport that polls (Gmail): the wait between quiet polls, its
 *   error backoffs and its access-token expiry clock. Its request timeouts stay on the system clock.
 * - `channel-send`: the interval between deliveries to the same destination on a built-in channel.
 * - `channel-expiry`: the one alarm of a channel runtime for the earliest time a held item expires or a bound lifts,
 *   kept apart from `channel-poll` so a day-long expiry never reads as the transport's next scheduled wait. The notices
 *   of the calls waiting on the owner measure a call's age and arm their one alarm on this clock too.
 * - `bot-sessions`: the idle bound after which a bot's own session, loaded for its owner's messages, is closed.
 * - `bot-replies`: the retry of a root session's reading of the bots' answers to its asks after a delivery failed, and
 *   the clock their records are written and expire on.
 * - `semantic-usage`: the retry backoff of a session's System One usage journal (`cost/semantic-usage-delivery.ts`) after a
 *   failed journal write or read: the pending usage report is retried on the session's clock.
 */
export type TimerOwner =
	| "write-reservation"
	| "orchestration"
	| "retention"
	| "worker-notification"
	| "background-tool-task"
	| "history"
	| "system-one-retry"
	| "session-release"
	| "session-closing"
	| "foreground"
	| "foreground-retry"
	| "provider-admission"
	| "worker-lease"
	| "goal-continuation"
	| "worker-wait"
	| "ordinary-work"
	| "compaction-retry"
	| "worker-attempt"
	| "worker-prefix"
	| "worker-provider-retry"
	| "worker-accounting"
	| "worker-settlement"
	| "branch-summary-retry"
	| "worktree-sync"
	| "continuous-chat"
	| "proactivity"
	| "knowledge-collection"
	| "routines"
	| "routine-intake"
	| "tool-recovery-log"
	| "system-prompt"
	| "channel-poll"
	| "channel-send"
	| "channel-expiry"
	| "semantic-usage"
	| "fleet"
	| "leaders"
	| "bot-sessions"
	| "bot-replies"
	| "bot-home-watch";

/** The one timer source a session is built with: the port each owner arms its alarms on. */
export interface TimerSource {
	port(owner: TimerOwner): TimerPort;
	/**
	 * The wait between a sync file lock's acquisition attempts (`AtomicFileLockOptions.sleepSync`) of the session stores
	 * that take it: the orchestration event store. Called once per gap with that gap's delay; it returns only when the gap
	 * is over and cannot take an abort, as the lock's caller is fully synchronous.
	 */
	sleepSync(delayMs: number): void;
}

/** Native clocks and global timers; closing grace uses monotonic time, and sync lock gaps block the calling thread. */
const MONOTONIC_TIMER_PORT: TimerPort = {
	...SYSTEM_TIMER_PORT,
	now: monotonicNow,
	// A native closing wait holds the process open until the work or its grace settles.
	setTimeout: (callback, delayMs, options) =>
		SYSTEM_TIMER_PORT.setTimeout(callback, delayMs, options ?? { keepAlive: true }),
};
export const SYSTEM_TIMER_SOURCE: TimerSource = {
	port: (owner) =>
		owner === "session-closing" || owner === "session-release" ? MONOTONIC_TIMER_PORT : SYSTEM_TIMER_PORT,
	sleepSync: blockingSleepMs,
};

/**
 * The clock an owner's stop of a bot is dated on, and every stamp the stop decides by against it: the owner's words in a
 * bot's inbox and the arming of a session's own watch (`core/watches/`). A stop is made in whichever process the owner
 * stops from and a watch is armed in the process that hosts the bot's session, each built with timers of its own, so the
 * one clock both read is the system clock; a watch's deadline and samples stay on the `routines` port.
 */
export const OWNER_STOP_CLOCK: TimerPort = SYSTEM_TIMER_PORT;

/**
 * Milliseconds on the process's monotonic clock (`performance.now()`): a time elapsed between two of its readings is not
 * moved by a jump of the system clock. Its instants mean nothing outside the process that read them.
 */
export function monotonicNow(): number {
	return performance.now();
}
