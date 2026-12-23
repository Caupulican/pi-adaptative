/**
 * A session watch's typed GitHub sources: a workflow run (`github_run`), the CI of a commit (`ci`) and a published
 * release (`release`), each observed by host code as structured facts (status, conclusion, failed job, URL) instead of
 * a command whose output the model would parse. They live only in the session's watch ledger (`session-watch-ledger.ts`):
 * the routine store's watch conditions (`watch-contract.ts`), which older builds parse strictly, never hold one.
 *
 * A `ci` watch is observed on the session's CI event stream (its commit is registered as a subject of the CI source,
 * `host/ci/ci-session-resource.ts`), a run or a release by one batched read per repository
 * (`github-watch-poller.ts`). A typed source fires on its first terminal observation: unlike a condition, its first
 * sight is no starting state, since the run or release it names is the thing waited for.
 */
import { Type } from "typebox";
import type { CiAttemptIdentity } from "../events/host-event-contract.ts";
import type { InterfaceText } from "../language/interface-text.ts";
import { describeWatchCondition, type WatchCondition } from "../routines/watch-contract.ts";
import { hasOnlyKeys, isNonNegativeSafeInteger, isPlainRecord, isPositiveSafeInteger } from "../util/value-guards.ts";

export const GITHUB_WATCH_SOURCE_TYPES = ["github_run", "ci", "release"] as const;

/** `repo` absent: the repository of the session's checkout. */
export type GithubWatchSource =
	| { readonly type: "github_run"; readonly repo: string; readonly runId: number }
	| { readonly type: "ci"; readonly sha: string }
	| { readonly type: "release"; readonly tag: string; readonly repo?: string };

/** The sources one batched read per repository observes; a `ci` source is observed on the CI event stream. */
export type GithubPolledSource = Exclude<GithubWatchSource, { readonly type: "ci" }>;

const REPO_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;
const SHA_PATTERN = /^[0-9a-f]{40}$/u;
/** A tag a release can be cut from: git's ref-name characters, never a path step or whitespace. */
const TAG_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.+/-]{0,199}$/u;
const MAX_RESULT_TEXT_CHARS = 200;
const MAX_RESULT_URL_CHARS = 2_048;

/** The authored typed sources' shapes in the model's words, for the description of the tool that arms them. */
export const GITHUB_WATCH_SHAPES =
	"{type:'github_run', repo:'owner/name', runId} (a GitHub Actions run), {type:'ci', sha} (the CI workflow of a pushed commit, full 40-hex sha) or {type:'release', tag, repo?} (a release published from a tag; repo defaults to this checkout's); each is read by the host as structured status, conclusion, failed job and URL, and fires once it is done, also when it already was at arming";

/** The authored typed sources: a discriminated union on `type`. */
export const githubWatchSourceSchema = Type.Union([
	Type.Object(
		{
			type: Type.Literal("github_run"),
			repo: Type.String({ pattern: REPO_PATTERN.source, description: "The run's repository, owner/name." }),
			runId: Type.Integer({
				minimum: 1,
				description: "The run id GitHub gave the run (its URL's /actions/runs/<id>).",
			}),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			type: Type.Literal("ci"),
			sha: Type.String({ pattern: SHA_PATTERN.source, description: "The full sha of the pushed commit." }),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			type: Type.Literal("release"),
			tag: Type.String({ pattern: TAG_PATTERN.source, description: "The tag the release is published from." }),
			repo: Type.Optional(
				Type.String({ pattern: REPO_PATTERN.source, description: "owner/name; this checkout's when omitted." }),
			),
		},
		{ additionalProperties: false },
	),
]);

export function isGithubWatchSource(value: { readonly type: string }): value is GithubWatchSource {
	return (GITHUB_WATCH_SOURCE_TYPES as readonly string[]).includes(value.type);
}

function matching(value: unknown, pattern: RegExp, label: string): string {
	if (typeof value !== "string" || !pattern.test(value) || value.includes(".."))
		throw new TypeError(`Watch ${label} is invalid.`);
	return value;
}

/** A typed source as the ledger keeps it, or a TypeError. */
export function parseGithubWatchSource(value: unknown): GithubWatchSource {
	if (!isPlainRecord(value)) throw new TypeError("Watch source is invalid.");
	if (value.type === "github_run" && hasOnlyKeys(value, ["type", "repo", "runId"])) {
		if (!isPositiveSafeInteger(value.runId)) throw new TypeError("Watch run id is invalid.");
		return { type: "github_run", repo: matching(value.repo, REPO_PATTERN, "repository"), runId: value.runId };
	}
	if (value.type === "ci" && hasOnlyKeys(value, ["type", "sha"]))
		return { type: "ci", sha: matching(value.sha, SHA_PATTERN, "commit") };
	if (value.type === "release" && hasOnlyKeys(value, ["type", "tag", "repo"]))
		return {
			type: "release",
			tag: matching(value.tag, TAG_PATTERN, "tag"),
			...(value.repo === undefined ? {} : { repo: matching(value.repo, REPO_PATTERN, "repository") }),
		};
	throw new TypeError("Watch source is invalid.");
}

/** One identity per thing waited on: two watches of one subject are one wait. */
export function githubWatchSubject(source: GithubWatchSource): string {
	if (source.type === "github_run") return `run:${source.repo.toLowerCase()}:${source.runId}`;
	if (source.type === "ci") return `ci:${source.sha}`;
	return `release:${source.repo?.toLowerCase() ?? ""}:${source.tag}`;
}

/** Reason the first failed job of a failed attempt could not be read (`detail` carries the raw error). */
export const GITHUB_JOB_UNREAD_REASONS = ["no-reader", "attempt-gone", "read-failed"] as const;
export type GithubJobUnreadReason = (typeof GITHUB_JOB_UNREAD_REASONS)[number];

export interface GithubJobUnread {
	readonly reason: GithubJobUnreadReason;
	readonly detail?: string;
}

/** Last observed state of a typed GitHub source (`status`/`conclusion` are GitHub's own words). */
export interface GithubWatchResult {
	readonly state: "pending" | "done";
	readonly status: string;
	readonly conclusion?: string;
	readonly failedJob?: string;
	/** Reason the first failed job could not be read, when unavailable. */
	readonly failedJobUnread?: GithubJobUnread;
	readonly url?: string;
	/** Run id and attempt number (absent for releases). */
	readonly runId?: number;
	readonly runAttempt?: number;
	/** Observation time on the session's routines clock (stamped by the service). */
	readonly observedAt: number;
	/** Completion time on the routines clock, placed via GitHub age so local and remote clocks are never compared. */
	readonly doneAt?: number;
}

function resultText(value: unknown, limit: number, label: string): string {
	if (typeof value !== "string" || value.length === 0 || value.length > limit)
		throw new TypeError(`Watch ${label} is invalid.`);
	return value;
}

function parseJobUnread(value: unknown): GithubJobUnread {
	if (
		!isPlainRecord(value) ||
		!hasOnlyKeys(value, ["reason", "detail"]) ||
		!(GITHUB_JOB_UNREAD_REASONS as readonly unknown[]).includes(value.reason)
	)
		throw new TypeError("Watch failed job reason is invalid.");
	return {
		reason: value.reason as GithubJobUnreadReason,
		...(value.detail === undefined
			? {}
			: { detail: resultText(value.detail, MAX_RESULT_TEXT_CHARS, "failed job reason detail") }),
	};
}

function positiveInteger(value: unknown, label: string): number {
	if (!isNonNegativeSafeInteger(value)) throw new TypeError(`Watch ${label} is invalid.`);
	return value;
}

export function parseGithubWatchResult(value: unknown): GithubWatchResult {
	if (
		!isPlainRecord(value) ||
		!hasOnlyKeys(value, [
			"state",
			"status",
			"conclusion",
			"failedJob",
			"failedJobUnread",
			"url",
			"runId",
			"runAttempt",
			"observedAt",
			"doneAt",
		]) ||
		(value.state !== "pending" && value.state !== "done")
	)
		throw new TypeError("Watch result is invalid.");
	return {
		state: value.state,
		status: resultText(value.status, MAX_RESULT_TEXT_CHARS, "result status"),
		...(value.conclusion === undefined
			? {}
			: { conclusion: resultText(value.conclusion, MAX_RESULT_TEXT_CHARS, "result conclusion") }),
		...(value.failedJob === undefined
			? {}
			: { failedJob: resultText(value.failedJob, MAX_RESULT_TEXT_CHARS, "failed job") }),
		...(value.failedJobUnread === undefined ? {} : { failedJobUnread: parseJobUnread(value.failedJobUnread) }),
		...(value.url === undefined ? {} : { url: resultText(value.url, MAX_RESULT_URL_CHARS, "result URL") }),
		...(value.runId === undefined ? {} : { runId: positiveInteger(value.runId, "result run") }),
		...(value.runAttempt === undefined ? {} : { runAttempt: positiveInteger(value.runAttempt, "result attempt") }),
		observedAt: positiveInteger(value.observedAt, "result time"),
		...(value.doneAt === undefined ? {} : { doneAt: positiveInteger(value.doneAt, "result done time") }),
	};
}

/** A result's words bounded as the ledger keeps them: a GitHub field longer than the bound is cut, never refused. */
export function boundedGithubWatchResult(result: GithubWatchResult): GithubWatchResult {
	const cut = (text: string | undefined, limit: number) =>
		text === undefined || text.length === 0 ? undefined : text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
	const conclusion = cut(result.conclusion, MAX_RESULT_TEXT_CHARS);
	const failedJob = cut(result.failedJob, MAX_RESULT_TEXT_CHARS);
	const unreadDetail = cut(result.failedJobUnread?.detail, MAX_RESULT_TEXT_CHARS);
	const failedJobUnread =
		result.failedJobUnread === undefined
			? undefined
			: { reason: result.failedJobUnread.reason, ...(unreadDetail === undefined ? {} : { detail: unreadDetail }) };
	const url = result.url && result.url.length <= MAX_RESULT_URL_CHARS ? result.url : undefined;
	return {
		state: result.state,
		status: cut(result.status, MAX_RESULT_TEXT_CHARS) ?? "unknown",
		...(conclusion === undefined ? {} : { conclusion }),
		...(failedJob === undefined ? {} : { failedJob }),
		...(failedJobUnread === undefined ? {} : { failedJobUnread }),
		...(url === undefined ? {} : { url }),
		...(result.runId === undefined ? {} : { runId: result.runId }),
		...(result.runAttempt === undefined ? {} : { runAttempt: result.runAttempt }),
		observedAt: result.observedAt,
		...(result.doneAt === undefined ? {} : { doneAt: result.doneAt }),
	};
}

/** A typed source's firing as a wake's details carry it (`details.github`), or undefined when they hold none this build reads. */
export function parseGithubWatchWake(
	value: unknown,
): { readonly source: GithubWatchSource; readonly result: GithubWatchResult } | undefined {
	if (!isPlainRecord(value)) return undefined;
	try {
		return { source: parseGithubWatchSource(value.source), result: parseGithubWatchResult(value.result) };
	} catch {
		return undefined;
	}
}

/** The leading characters of a commit's sha a sentence names it by, in the model's and the owner's words alike. */
const SHORT_SHA_CHARS = 12;

/** A release's state in the reader's words (`GithubWatchResult.status`), which the sentences below read back. */
export const RELEASE_STATUS = {
	missing: "not published",
	draft: "draft",
	published: "published",
	prerelease: "published as a prerelease",
} as const;

type GithubWatchWords = InterfaceText["chat"]["watch"]["github"];

/** What a typed source waits on, formatted in `words` (model or owner language). */
export function describeGithubWatchSource(source: GithubWatchSource, words: GithubWatchWords): string {
	if (source.type === "github_run") return words.run(source.runId, source.repo);
	if (source.type === "ci") return words.ci(source.sha.slice(0, SHORT_SHA_CHARS));
	return words.release(source.tag, source.repo);
}

/** What a session watch waits on, a condition or a typed source, in `words`. */
export function describeSessionWatchSource(
	source: WatchCondition | GithubWatchSource,
	words: InterfaceText["chat"]["watch"],
): string {
	return isGithubWatchSource(source)
		? describeGithubWatchSource(source, words.github)
		: describeWatchCondition(source, words);
}

/** Format a done result in `words`: run conclusion/failed job or published release. */
export function describeGithubWatchResult(
	source: GithubWatchSource,
	result: GithubWatchResult,
	words: GithubWatchWords,
): string {
	const subject = describeGithubWatchSource(source, words);
	if (source.type === "release") return words.released(subject, result.status === RELEASE_STATUS.prerelease);
	const unread = result.failedJob === undefined ? result.failedJobUnread : undefined;
	return words.runEnded(
		subject,
		result.conclusion ?? result.status,
		result.failedJob,
		unread === undefined ? undefined : words.jobUnread[unread.reason],
		unread?.detail,
	);
}

/** Whether the checkout's CI workflow triggers on a pushed commit. */
export type CiPushVerdict =
	| { readonly verdict: "runs" }
	| { readonly verdict: "none"; readonly why: string }
	| { readonly verdict: "unknown"; readonly why: string };

/** The host's reading of the CI workflow's triggers at a pushed commit (`host/ci/ci-workflow-triggers.ts`). */
export interface CiPushTriggers {
	/** `ref` is the destination ref the push updated, as `git push` reports it. Rejects only when `signal` aborts. */
	runsOnPush(push: { readonly sha: string; readonly ref: string }, signal: AbortSignal): Promise<CiPushVerdict>;
}

/** Host-verified metadata about a GitHub Actions workflow run, bounded for System One judgments. */
export interface GithubRunMetadata {
	readonly name?: string;
	readonly displayTitle?: string;
	readonly headBranch?: string;
	readonly headSha?: string;
	readonly event?: string;
	readonly workflowPath?: string;
	readonly status?: string;
}

/** Read access to GitHub for the session's typed watches; the host supplies it (core never starts a process). */
export interface GithubWatchReader {
	/** Optional host lookup of bounded run metadata for watch-binding admission; fail-soft undefined on error. */
	inspectRun?(repo: string, runId: number, signal: AbortSignal): Promise<GithubRunMetadata | undefined>;
	/** Batch-observe runs and releases for one repository (checkout when `repo` is omitted), in order. */
	observe(
		repo: string | undefined,
		sources: readonly GithubPolledSource[],
		signal: AbortSignal,
	): Promise<readonly GithubWatchReading[]>;
	/** Observe the newest CI workflow run for `sha` (plus `carried` attempt timing when another attempt is current). */
	observeCi(sha: string, carried: GithubRunAttempt | undefined, signal: AbortSignal): Promise<GithubWatchReading>;
	/** The first failed job of a failed CI attempt. */
	failedCiJob(identity: CiAttemptIdentity, signal: AbortSignal): Promise<string | undefined>;
	/** Runs created since monotonic instant `since` (placed on GitHub's clock), newest first. */
	runsCreatedSince(
		repo: string | undefined,
		since: number,
		narrow: GithubRunNarrowing,
		signal: AbortSignal,
	): Promise<readonly GithubCreatedRun[]>;
	/** True if the release of `tag` existed before monotonic instant `since` on GitHub's clock. */
	releasedBefore(repo: string | undefined, tag: string, since: number, signal: AbortSignal): Promise<boolean>;
}

/** What a listing of runs keeps: a workflow (its id, file name or display name), a branch or tag, an event. */
export interface GithubRunNarrowing {
	readonly workflow?: string;
	readonly branch?: string;
	readonly event?: "workflow_dispatch";
}

/** A run GitHub created, with its repository (owner/name) and creation time (epoch ms, on GitHub's clock). */
export interface GithubCreatedRun {
	readonly repo: string;
	readonly runId: number;
	readonly createdAt: number;
}

/** Reader observation without routines-clock timestamps (`observedAt`/`doneAt`). */
export type GithubWatchSeen = Omit<GithubWatchResult, "observedAt" | "doneAt">;

/** Sighting paired with GitHub-clock age (`doneAgoMs`) so the service stamps `doneAt` on the routines clock. */
export interface GithubWatchSighting {
	readonly result: GithubWatchSeen;
	readonly doneAgoMs?: number;
}

/** A run's attempt, by its run id and attempt number. */
export interface GithubRunAttempt {
	readonly runId: number;
	readonly runAttempt: number;
}

/** One source's reading (optionally carrying a re-timed completed attempt) or failure reason. */
export type GithubWatchReading =
	| (GithubWatchSighting & { readonly ok: true; readonly carried?: GithubWatchSighting })
	| { readonly ok: false; readonly reason: string };

/** True when a fired `ci` failure still owes a single failed-job lookup. */
export function owesFailedJobRead(conditionType: string, result: GithubWatchResult): boolean {
	return (
		conditionType === "ci" &&
		result.conclusion === "failure" &&
		result.runId !== undefined &&
		result.failedJob === undefined &&
		result.failedJobUnread === undefined
	);
}

/** Decide whether a reading fires, records, or leaves a typed watch unchanged on the routines clock. */
export function githubReadingOutcome(
	expiresAt: number,
	held: GithubWatchResult | undefined,
	reading: GithubWatchSighting & { readonly carried?: GithubWatchSighting },
	nowMs: number,
): { readonly outcome: "fired" | "recorded" | "unchanged"; readonly result: GithubWatchResult } {
	const placed = ({ result, doneAgoMs }: GithubWatchSighting): GithubWatchResult => {
		const doneAt = result.state === "done" && doneAgoMs !== undefined ? Math.max(0, nowMs - doneAgoMs) : undefined;
		return boundedGithubWatchResult({ ...result, observedAt: nowMs, ...(doneAt === undefined ? {} : { doneAt }) });
	};
	const byEnd = (result: GithubWatchResult) => result.doneAt !== undefined && result.doneAt <= expiresAt;
	const current = placed(reading);
	if (current.state === "done" && (nowMs < expiresAt || byEnd(current))) return { outcome: "fired", result: current };
	const completed = held?.state === "done" ? held : undefined;
	const again = reading.carried;
	const kept =
		completed &&
		again?.result.state === "done" &&
		again.result.runId === completed.runId &&
		again.result.runAttempt === completed.runAttempt
			? placed(again)
			: completed;
	if (kept && byEnd(kept)) return { outcome: "fired", result: kept };
	const result = current.state === "pending" && kept ? kept : current;
	const same =
		held?.state === result.state &&
		held.status === result.status &&
		held.conclusion === result.conclusion &&
		held.runId === result.runId &&
		held.runAttempt === result.runAttempt &&
		held.doneAt === result.doneAt;
	return { outcome: same ? "unchanged" : "recorded", result };
}
