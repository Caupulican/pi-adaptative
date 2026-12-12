import {
	createGithubThreadEvent,
	type GithubReviewState,
	type GithubThreadEvent,
	type GithubThreadEventKind,
	githubBranchName,
	githubEventBody,
	githubLogin,
	HostEventError,
} from "../../core/events/host-event-contract.ts";
import { MAX_OWN_PULL_REQUESTS } from "../../core/events/host-event-kinds.ts";
import { isPositiveSafeInteger, isRecordObject } from "../../kernel/utils/value-guards.ts";
import type { CiCommandPort, CiRepository } from "./ci-provider.ts";
import { readGithubJson } from "./github-actions-ci-provider.ts";

/** Items per GitHub page, and the pages one endpoint reads per collection. */
const PER_PAGE = 100;
const MAX_PAGES = 10;
/** Pull requests whose reviews one collection reads; the rest wait for the next collection. */
export const MAX_REVIEWED_PULL_REQUESTS = 16;
const REVIEW_STATES: Readonly<Record<string, GithubReviewState>> = {
	APPROVED: "approved",
	CHANGES_REQUESTED: "changes_requested",
	COMMENTED: "commented",
	DISMISSED: "dismissed",
};

/**
 * A comment endpoint's position: the newest creation instant read, and the ids created at that instant, so a
 * comment sharing the instant is neither repeated nor skipped. `since` selects by update time, so an edited older
 * comment is listed again and ignored by its creation time.
 */
export interface GithubCommentCursor {
	readonly at: string;
	readonly ids: readonly number[];
}

/** An id-ordered endpoint's position: occurrences after `afterId`, none created before `since`. */
export interface GithubIdCursor {
	readonly afterId: number;
	readonly since: string;
}

export interface GithubCollection<C> {
	readonly events: readonly GithubThreadEvent[];
	readonly cursor: C;
	/** The page bound was reached: occurrences past it may be missing. */
	readonly truncated: boolean;
	/** Items that did not fit a thread event and were skipped. */
	readonly skipped: number;
}

/** One listed item does not fit a thread event: it is skipped and counted. A failed command fails the collection. */
class GithubItemError extends Error {}

function skippable(error: unknown): boolean {
	return error instanceof GithubItemError || error instanceof HostEventError;
}

function record(value: unknown): Record<string, unknown> {
	if (!isRecordObject(value)) throw new GithubItemError("Invalid GitHub object.");
	return value;
}

interface ThreadOccurrence {
	kind: GithubThreadEventKind;
	url: unknown;
	thread: { number: number; pullRequest: boolean };
	author: unknown;
	at: string;
	body?: unknown;
	state?: GithubReviewState;
}

function positive(value: unknown): number {
	if (!isPositiveSafeInteger(value)) throw new GithubItemError("Invalid GitHub id.");
	return value;
}

function instant(value: unknown): string {
	const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
	if (!Number.isFinite(time)) throw new GithubItemError("Invalid GitHub time.");
	return new Date(time).toISOString();
}

/** The pull request or issue number a GitHub URL names, and whether it names a pull request. */
function threadOf(url: unknown): { number: number; pullRequest: boolean } {
	const parsed = typeof url === "string" ? URL.parse(url) : null;
	if (!parsed) throw new GithubItemError("Invalid GitHub URL.");
	const match = /\/(pull|pulls|issues)\/(\d+)(?:[/#?]|$)/.exec(parsed.pathname);
	if (!match) throw new GithubItemError("GitHub URL names no thread.");
	return { number: positive(Number(match[2])), pullRequest: match[1] !== "issues" };
}

/**
 * Reads GitHub thread occurrences of one repository through the `gh` command. Read-only: every call is a GET.
 * A pull request's head branch is recorded only for a head in the same repository with a valid branch name.
 */
export class GithubThreadProvider {
	private readonly port: CiCommandPort;
	private readonly branches = new Map<number, string | null>();
	private viewer?: string;

	constructor(port: CiCommandPort) {
		this.port = port;
	}

	private async listing(
		repository: CiRepository,
		endpoint: string,
		signal: AbortSignal,
		page?: number,
	): Promise<unknown[]> {
		const path = `repos/${repository.nameWithOwner}/${endpoint}${endpoint.includes("?") ? "&" : "?"}per_page=${PER_PAGE}`;
		const items = await readGithubJson(
			this.port,
			repository.host,
			page === undefined ? path : `${path}&page=${page}`,
			signal,
		);
		if (!Array.isArray(items)) throw new Error("Invalid GitHub listing.");
		return items;
	}

	/** The signed-in login: review requests and assignments are the ones naming it. */
	private async login(repository: CiRepository, signal: AbortSignal): Promise<string> {
		this.viewer ??= githubLogin(
			record(await readGithubJson(this.port, repository.host, "user", signal)).login,
		).toLowerCase();
		return this.viewer;
	}

	private async branchOf(repository: CiRepository, number: number, signal: AbortSignal): Promise<string | undefined> {
		if (!this.branches.has(number)) {
			const pull = record(
				await readGithubJson(
					this.port,
					repository.host,
					`repos/${repository.nameWithOwner}/pulls/${number}`,
					signal,
				),
			);
			const head = record(pull.head);
			let branch: string | null = null;
			try {
				if (record(head.repo).id === repository.repositoryId) branch = githubBranchName(head.ref);
			} catch {
				// A fork's head, a deleted head repository or a branch name outside the bounded ref grammar: no branch.
			}
			this.branches.set(number, branch);
		}
		return this.branches.get(number) ?? undefined;
	}

	private async event(
		repository: CiRepository,
		id: number,
		item: ThreadOccurrence,
		owned: ReadonlySet<number>,
		signal: AbortSignal,
	): Promise<GithubThreadEvent> {
		const branch = item.thread.pullRequest ? await this.branchOf(repository, item.thread.number, signal) : undefined;
		const ownedByViewer = item.thread.pullRequest && owned.has(item.thread.number);
		if (item.body !== undefined && item.body !== null && typeof item.body !== "string")
			throw new GithubItemError("Invalid GitHub body.");
		const text = typeof item.body === "string" && item.body ? item.body : undefined;
		return createGithubThreadEvent({
			kind: item.kind,
			githubId: id,
			repository: { host: repository.host, repositoryId: repository.repositoryId },
			thread: {
				...item.thread,
				...(branch === undefined ? {} : { branch }),
				...(ownedByViewer ? { ownedByViewer: true as const } : {}),
			},
			author: githubLogin(record(item.author).login),
			occurredAt: item.at,
			url: typeof item.url === "string" ? item.url : "",
			...(item.kind === "review-submitted" ? { state: item.state } : {}),
			...(text === undefined ? {} : { body: githubEventBody(text) }),
		});
	}

	/** Finish a page even after reaching the cursor. Only malformed occurrences are skippable. */
	private async collect(
		repository: CiRepository,
		endpoint: string,
		signal: AbortSignal,
		owned: ReadonlySet<number>,
		select: (item: Record<string, unknown>, id: number) => ThreadOccurrence | "reached" | undefined,
	) {
		const events: GithubThreadEvent[] = [];
		let skipped = 0;
		for (let page = 1; page <= MAX_PAGES; page++) {
			const items = await this.listing(repository, endpoint, signal, page);
			let reached = items.length < PER_PAGE;
			for (const value of items) {
				try {
					const item = record(value);
					const id = positive(item.id);
					const selected = select(item, id);
					if (selected === "reached") reached = true;
					else if (selected) events.push(await this.event(repository, id, selected, owned, signal));
				} catch (error) {
					if (!skippable(error)) throw error;
					skipped++;
				}
			}
			if (reached) return { events, skipped, truncated: false };
		}
		return { events, skipped, truncated: true };
	}

	/**
	 * Pull request conversation comments (`issues/comments`) or review comments (`pulls/comments`) since a cursor.
	 * `owned` names the pull requests the signed-in login opened ({@link ownPullRequests}); their occurrences say so.
	 */
	async comments(
		repository: CiRepository,
		kind: "pull-request-comment" | "review-comment",
		cursor: GithubCommentCursor,
		signal: AbortSignal,
		owned: ReadonlySet<number>,
	): Promise<GithubCollection<GithubCommentCursor>> {
		const endpoint = kind === "review-comment" ? "pulls/comments" : "issues/comments";
		const seen = new Set(cursor.ids);
		let at = cursor.at;
		let ids = [...cursor.ids];
		const collection = await this.collect(
			repository,
			`${endpoint}?since=${encodeURIComponent(cursor.at)}&sort=updated&direction=asc`,
			signal,
			owned,
			(item, id) => {
				const created = instant(item.created_at);
				// Edited earlier comments are listed by update time. Only creation at or after the cursor is new.
				if (created < cursor.at || (created === cursor.at && seen.has(id))) return;
				if (created > at) {
					at = created;
					ids = [];
				}
				if (created === at) ids.push(id);
				seen.add(id);
				const thread = threadOf(kind === "review-comment" ? item.pull_request_url : item.html_url);
				if (!thread.pullRequest) return;
				return { kind, url: item.html_url, thread, author: item.user, at: created, body: item.body };
			},
		);
		return { ...collection, cursor: { at, ids: [...new Set(ids)] } };
	}

	/**
	 * Review requests and assignments naming the signed-in login, merges and closes of pull requests (`issues/events`).
	 * The listing's order is not documented; GitHub serves it newest first, so pages are read until one reaches the
	 * cursor (an id at or below it, or a creation before `since`). Every item is still filtered by id.
	 */
	async issueEvents(
		repository: CiRepository,
		cursor: GithubIdCursor,
		signal: AbortSignal,
		owned: ReadonlySet<number>,
	): Promise<GithubCollection<GithubIdCursor>> {
		const viewer = await this.login(repository, signal);
		let afterId = cursor.afterId;
		const collection = await this.collect(repository, "issues/events", signal, owned, (item, id) => {
			const created = instant(item.created_at);
			if (id <= cursor.afterId || created < cursor.since) return "reached";
			afterId = Math.max(afterId, id);
			const issue = record(item.issue);
			const thread = { number: positive(issue.number), pullRequest: issue.pull_request !== undefined };
			const kind = this.issueEventKind(item, thread.pullRequest, viewer);
			if (!kind) return;
			return { kind, url: issue.html_url, thread, author: item.actor, at: created };
		});
		return { ...collection, cursor: { afterId, since: cursor.since } };
	}

	private issueEventKind(
		item: Record<string, unknown>,
		pullRequest: boolean,
		viewer: string,
	): GithubThreadEventKind | undefined {
		const named = (value: unknown) => {
			if (!value || typeof value !== "object") return false;
			const login = (value as { login?: unknown }).login;
			return typeof login === "string" && login.toLowerCase() === viewer;
		};
		if (item.event === "review_requested")
			return pullRequest && named(item.requested_reviewer) ? "review-requested" : undefined;
		if (item.event === "assigned") return named(item.assignee) ? "issue-assigned" : undefined;
		if (item.event === "merged") return pullRequest ? "pull-request-merged" : undefined;
		if (item.event === "closed") return pullRequest ? "pull-request-closed" : undefined;
		return undefined;
	}

	/** Submitted reviews of one pull request; the listing is in submission order. Pending reviews are not submitted. */
	async reviews(
		repository: CiRepository,
		pullRequest: number,
		cursor: GithubIdCursor,
		signal: AbortSignal,
		owned: ReadonlySet<number>,
	): Promise<GithubCollection<GithubIdCursor>> {
		let afterId = cursor.afterId;
		const collection = await this.collect(repository, `pulls/${pullRequest}/reviews`, signal, owned, (item, id) => {
			const state = typeof item.state === "string" ? REVIEW_STATES[item.state] : undefined;
			if (id <= cursor.afterId || !state || item.submitted_at === undefined || item.submitted_at === null) return;
			const submitted = instant(item.submitted_at);
			afterId = Math.max(afterId, id);
			if (submitted < cursor.since) return;
			return {
				kind: "review-submitted",
				url: item.html_url,
				thread: { number: pullRequest, pullRequest: true },
				author: item.user,
				at: submitted,
				body: item.body,
				state,
			};
		});
		return { ...collection, cursor: { afterId, since: cursor.since } };
	}

	/** Pull requests, open or closed, whose head is `branch` in this repository. */
	async pullRequestsOf(repository: CiRepository, branch: string, signal: AbortSignal): Promise<number[]> {
		const owner = repository.nameWithOwner.split("/")[0]!;
		const items = await this.listing(
			repository,
			`pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=all`,
			signal,
		);
		return items.flatMap((value) => {
			try {
				return [positive(record(value).number)];
			} catch {
				return [];
			}
		});
	}

	/**
	 * Pull requests the signed-in login opened among the repository's 100 most recently updated pull requests in any
	 * state (a just-merged or just-closed one is still among them), read from one listing, at most
	 * {@link MAX_OWN_PULL_REQUESTS}. `bounded`: more of the login's pull requests were listed than are kept. A login that
	 * cannot be read fails the collection.
	 */
	async ownPullRequests(
		repository: CiRepository,
		signal: AbortSignal,
	): Promise<{ readonly numbers: ReadonlySet<number>; readonly bounded: boolean }> {
		const viewer = await this.login(repository, signal);
		const items = await this.listing(repository, "pulls?state=all&sort=updated&direction=desc", signal);
		const numbers: number[] = [];
		for (const value of items) {
			try {
				const item = record(value);
				const login = record(item.user).login;
				if (typeof login === "string" && login.toLowerCase() === viewer) numbers.push(positive(item.number));
			} catch (error) {
				if (!skippable(error)) throw error;
			}
		}
		return {
			numbers: new Set(numbers.slice(0, MAX_OWN_PULL_REQUESTS)),
			bounded: numbers.length > MAX_OWN_PULL_REQUESTS,
		};
	}
}
