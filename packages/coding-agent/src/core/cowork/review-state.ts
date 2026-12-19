/**
 * In-memory live cowork review gate state: tracks accepted diff hashes, active file blocks,
 * and pause/resume hold state. Stale blocks auto-clear when their file diff hash changes.
 */

import { posix, resolve } from "node:path";
import type {
	CoworkBlockRecord,
	CoworkReviewSnapshot,
	CoworkReviewStatePort,
	CoworkVerdictEvent,
	CoworkVerdictOutcome,
} from "../../kernel/cowork-contracts.ts";

/**
 * Normalizes a repo-relative file path for cowork verdict keys and rejects traversal,
 * absolute paths, drive-prefixed paths, empty paths, and NUL bytes.
 */
export function normalizeCoworkRelPath(file: string): string | undefined {
	if (!file || file.includes("\0")) return undefined;
	const slash = file.replaceAll("\\", "/").trim();
	if (!slash || slash.startsWith("/") || /^[A-Za-z]:/.test(slash)) return undefined;
	const normalized = posix.normalize(slash);
	if (
		!normalized ||
		normalized === "." ||
		normalized === ".." ||
		normalized.startsWith("../") ||
		normalized.startsWith("/")
	) {
		return undefined;
	}
	return normalized;
}

function normalizeRepoRoot(repoRoot: string): string {
	return resolve(repoRoot);
}

function reviewKey(repoRoot: string, relFile: string): string {
	return `${normalizeRepoRoot(repoRoot)}::${relFile}`;
}

export class CoworkReviewState implements CoworkReviewStatePort {
	private readonly acceptedHashes = new Map<string, string>();
	private readonly blockedFiles = new Map<string, CoworkBlockRecord>();
	private coworkHold = false;
	private holdReason: string | undefined;

	applyVerdict(event: CoworkVerdictEvent): CoworkVerdictOutcome {
		const repoRoot = normalizeRepoRoot(event.repoRoot);
		const acceptedFiles: string[] = [];
		const clearedBlocks: string[] = [];
		let blockedFile: string | undefined;

		switch (event.verdict) {
			case "accept": {
				const rel = event.file ? normalizeCoworkRelPath(event.file) : undefined;
				if (!rel) throw new Error("Cowork accept verdict requires a valid repo-relative file path.");
				const key = reviewKey(repoRoot, rel);
				this.acceptedHashes.set(key, event.diffHash ?? "");
				acceptedFiles.push(rel);
				if (this.blockedFiles.delete(key)) clearedBlocks.push(rel);
				break;
			}
			case "accept_all": {
				for (const [key, block] of this.blockedFiles) {
					if (normalizeRepoRoot(block.repoRoot) !== repoRoot) continue;
					this.acceptedHashes.set(key, block.diffHash);
					this.blockedFiles.delete(key);
					acceptedFiles.push(block.file);
					clearedBlocks.push(block.file);
				}
				const rel = event.file ? normalizeCoworkRelPath(event.file) : undefined;
				if (rel) {
					const key = reviewKey(repoRoot, rel);
					this.acceptedHashes.set(key, event.diffHash ?? "");
					if (!acceptedFiles.includes(rel)) acceptedFiles.push(rel);
				}
				break;
			}
			case "block": {
				const rel = event.file ? normalizeCoworkRelPath(event.file) : undefined;
				if (!rel) throw new Error("Cowork block verdict requires a valid repo-relative file path.");
				const key = reviewKey(repoRoot, rel);
				const record: CoworkBlockRecord = {
					repoRoot,
					...(event.worktreePath ? { worktreePath: resolve(event.worktreePath) } : {}),
					file: rel,
					diffHash: event.diffHash ?? "",
					reason: event.reason?.trim() || "Blocked in cowork review",
					...(event.agentId ? { agentId: event.agentId } : {}),
					at: event.at,
				};
				this.acceptedHashes.delete(key);
				this.blockedFiles.set(key, record);
				blockedFile = rel;
				break;
			}
			case "comment":
				// Comments steer live work without changing acceptance or block gates.
				break;
			case "pause":
				this.coworkHold = true;
				this.holdReason = event.reason?.trim() || event.note?.trim() || "Paused from cowork review";
				break;
			case "resume":
				this.coworkHold = false;
				this.holdReason = undefined;
				break;
		}

		return {
			verdict: event.verdict,
			acceptedFiles,
			clearedBlocks,
			...(blockedFile ? { blockedFile } : {}),
			coworkHold: this.coworkHold,
			...(this.holdReason ? { holdReason: this.holdReason } : {}),
		};
	}

	isCompletionBlocked(
		repoRoot: string,
		getCurrentDiffHash: (repoRoot: string, file: string) => string | undefined,
	): CoworkBlockRecord[] {
		const targetRoot = normalizeRepoRoot(repoRoot);
		const active: CoworkBlockRecord[] = [];
		for (const [key, block] of this.blockedFiles) {
			if (normalizeRepoRoot(block.repoRoot) !== targetRoot) continue;
			const currentHash = getCurrentDiffHash(block.repoRoot, block.file);
			if (currentHash === block.diffHash) {
				active.push({ ...block });
			} else {
				// Auto-clear stale blocks once the file's diff has actually changed.
				this.blockedFiles.delete(key);
			}
		}
		return active;
	}

	isHeld(): boolean {
		return this.coworkHold;
	}

	getHoldReason(): string | undefined {
		return this.holdReason;
	}

	getAcceptedHash(repoRoot: string, file: string): string | undefined {
		const rel = normalizeCoworkRelPath(file);
		if (!rel) return undefined;
		return this.acceptedHashes.get(reviewKey(repoRoot, rel));
	}

	clearAllBlocks(): number {
		const count = this.blockedFiles.size;
		this.blockedFiles.clear();
		return count;
	}

	snapshot(): CoworkReviewSnapshot {
		const hashes: Record<string, string> = {};
		for (const [key, hash] of this.acceptedHashes) hashes[key] = hash;
		const blocked = [...this.blockedFiles.values()].map((entry) => ({ ...entry }));
		return {
			acceptedCount: this.acceptedHashes.size,
			acceptedHashes: hashes,
			blockedFiles: blocked,
			coworkHold: this.coworkHold,
			...(this.holdReason ? { holdReason: this.holdReason } : {}),
		};
	}
}
