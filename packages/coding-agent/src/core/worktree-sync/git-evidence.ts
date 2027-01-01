/** Parse complete Git observations before they can authorize worktree changes. */

import { takeStatusRecords } from "../objective-execution/repo-delivery-fingerprint.ts";
import type { ExecResult } from "../util/exec.ts";
import type { WorktreeSyncRefusal } from "./codes.ts";

export function gitError(message: string, result: ExecResult): WorktreeSyncRefusal<"git_error"> {
	return {
		code: "git_error",
		message,
		gitStderr: (result.errorMessage || result.stderr || result.stdout).trim().slice(0, 4000),
	};
}

/** diff/status -z preserve whitespace and newlines. Lossy output cannot identify a path or ref. */
export function completeGitOutput(result: ExecResult): boolean {
	return (
		!result.killed &&
		!result.errorMessage &&
		!result.stdoutTruncated &&
		!result.stderrTruncated &&
		!result.stdout.includes("\uFFFD")
	);
}

export function fullCommitSha(value: string): boolean {
	return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(value);
}

export function commitFromOutput(result: ExecResult) {
	const sha = result.stdout.replace(/\r?\n$/, "");
	if (result.code !== 0 || !completeGitOutput(result) || !fullCommitSha(sha))
		return gitError("git did not return a complete commit ID", result);
	return sha;
}

export function parseChangedPaths(result: ExecResult) {
	const paths = result.stdout.split("\0");
	if (result.code !== 0 || !completeGitOutput(result) || paths.pop() !== "" || paths.some((path) => !path))
		return gitError("could not read complete changed paths", result);
	return paths;
}

export function parseWorktreeStatus(status: ExecResult) {
	const failed = () => gitError("could not read complete worktree status", status);
	if (status.code !== 0 || !completeGitOutput(status)) return failed();
	const { records, rest } = takeStatusRecords(Buffer.from(status.stdout));
	const paths = new Set<string>();
	const unmerged = new Set<string>();
	let consumed = 0;
	for (const { text, path, origPath } of records) {
		const normalized = path?.endsWith("/") ? path.slice(0, -1) : path;
		if (!normalized || !/^(?:\? |[12u] [MADRCUT.]{2} [NS][.CMU]{3} )/.test(text)) return failed();
		paths.add(normalized);
		if (text.startsWith("u ")) unmerged.add(normalized);
		consumed += text.length + 1;
		if (text.startsWith("2 ")) {
			const original = origPath?.endsWith("/") ? origPath.slice(0, -1) : origPath;
			if (!origPath || !original) return failed();
			paths.add(original);
			consumed += origPath.length + 1;
		}
	}
	if (rest.length || consumed !== status.stdout.length) return failed();
	return { paths: [...paths], unmerged: [...unmerged] };
}

/** A file in either tree can block a directory in the other. Compare whole components in both directions. */
export function overlappingPaths(paths: string[], changed: ReadonlySet<string>): string[] {
	if (!paths.length || !changed.size) return [];
	const candidates = new Set(paths);
	const matches = new Set<string>();
	const scan = (from: ReadonlySet<string>, to: ReadonlySet<string>) => {
		for (const path of from) {
			for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
				const prefix = path.slice(0, end);
				if (to.has(prefix)) matches.add(from === candidates ? path : prefix);
			}
		}
	};
	scan(candidates, changed);
	scan(changed, candidates);
	return [...candidates].filter((path) => matches.has(path));
}

export interface WorktreeListEntry {
	path: string;
	/** Full ref (`refs/heads/x`) when a branch is checked out; undefined for detached/bare. */
	branchRef?: string;
}
/** Parse git worktree list --porcelain blocks. */
export function parseWorktrees(result: ExecResult) {
	if (result.code !== 0 || !completeGitOutput(result))
		return gitError("could not read complete worktree list", result);
	const entries: WorktreeListEntry[] = [];
	let current: WorktreeListEntry | undefined;
	for (const line of result.stdout.split(/\r?\n/)) {
		if (line.startsWith("worktree ")) {
			current = { path: line.slice("worktree ".length) };
			entries.push(current);
		} else if (line.startsWith("branch ") && current) {
			current.branchRef = line.slice("branch ".length);
		} else if (line.trim() === "") {
			current = undefined;
		}
	}
	return entries.length ? entries : gitError("git returned no worktree entries", result);
}
