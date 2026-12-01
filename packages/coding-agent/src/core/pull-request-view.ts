/**
 * The pull request of the current branch, as the status line shows it.
 *
 * Each background query names the captured branch and caches its answer by directory and branch.
 * A changed answer notifies listeners so a paint can read the cache. A missing PR, unavailable gh
 * command, or mismatched head leaves the view empty.
 */
import { execFile } from "node:child_process";

export type PullRequestState = "open" | "draft" | "merged" | "closed";

export interface PullRequestView {
	readonly number: number;
	readonly state: PullRequestState;
	readonly url: string;
}

const REFRESH_AFTER_MS = 120_000;
const GH_TIMEOUT_MS = 8_000;

interface CacheEntry {
	view: PullRequestView | undefined;
	checkedAt: number;
	refreshing: boolean;
}

const cache = new Map<string, CacheEntry>();
const listeners = new Set<() => void>();

function parsePullRequestRecord(record: unknown, expectedBranch?: string): PullRequestView | undefined {
	if (!record || typeof record !== "object") return undefined;
	const { number, state, isDraft, url, headRefName } = record as Record<string, unknown>;
	if (expectedBranch !== undefined && headRefName !== expectedBranch) return undefined;
	if (typeof number !== "number" || !Number.isInteger(number) || typeof url !== "string") return undefined;
	if (state === "MERGED") return { number, state: "merged", url };
	if (state === "CLOSED") return { number, state: "closed", url };
	if (state === "OPEN") return { number, state: isDraft === true ? "draft" : "open", url };
	return undefined;
}

/** Parse a gh response, optionally checking the requested head branch. */
export function pullRequestViewFromJson(text: string, expectedBranch?: string): PullRequestView | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!Array.isArray(parsed)) return parsePullRequestRecord(parsed, expectedBranch);
	const views = parsed
		.map((item) => parsePullRequestRecord(item, expectedBranch))
		.filter((view): view is PullRequestView => view !== undefined);
	return views.find((view) => view.state === "open" || view.state === "draft") ?? views[0];
}

function sameView(a: PullRequestView | undefined, b: PullRequestView | undefined): boolean {
	return a?.number === b?.number && a?.state === b?.state && a?.url === b?.url;
}

function refresh(cwd: string, branch: string, entry: CacheEntry): void {
	entry.refreshing = true;
	const fields = "number,state,isDraft,url,headRefName";
	// GitHub CLI interprets numeric selectors (and #digits) as PR numbers in `pr view`.
	const args = /^#?\d+$/.test(branch)
		? ["pr", "list", "--head", branch, "--state", "all", "--json", fields]
		: ["pr", "view", branch, "--json", fields];
	execFile("gh", args, { cwd, encoding: "utf8", timeout: GH_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
		entry.refreshing = false;
		entry.checkedAt = Date.now();
		const next = error ? undefined : pullRequestViewFromJson(stdout, branch);
		if (sameView(entry.view, next)) return;
		entry.view = next;
		for (const listener of listeners) listener();
	});
}

/** Last known answer for this branch. Safe to call during rendering. */
export function peekPullRequestView(cwd: string, branch: string | null): PullRequestView | undefined {
	return branch ? cache.get(`${cwd}\0${branch}`)?.view : undefined;
}

export function refreshPullRequestView(cwd: string, branch: string | null): void {
	if (!branch || branch === "HEAD" || branch.startsWith("-")) return;
	const key = `${cwd}\0${branch}`;
	let entry = cache.get(key);
	if (!entry) {
		entry = { view: undefined, checkedAt: -Infinity, refreshing: false };
		cache.set(key, entry);
	}
	if (!entry.refreshing && Date.now() - entry.checkedAt >= REFRESH_AFTER_MS) refresh(cwd, branch, entry);
}

/** Reads the cache and requests a background update when due. */
export function readPullRequestView(cwd: string, branch: string | null): PullRequestView | undefined {
	refreshPullRequestView(cwd, branch);
	return peekPullRequestView(cwd, branch);
}

/** Called when a refresh changes what a branch's pull request reads as. Returns the unsubscribe. */
export function onPullRequestChange(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}
