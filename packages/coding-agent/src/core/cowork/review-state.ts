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
import { computeFileDiffHashSync } from "./lazygit-overlay.ts";

/** Normalizes a repo-relative file path; rejects traversal, absolute, drive-prefixed, empty, and NUL paths. */
export function normalizeCoworkRelPath(file: string): string | undefined {
	if (!file || file.includes("\0")) return undefined;
	const slash = file.replaceAll("\\", "/").trim();
	if (!slash || slash.startsWith("/") || /^[A-Za-z]:/.test(slash)) return undefined;
	const norm = posix.normalize(slash);
	if (!norm || norm === "." || norm === ".." || norm.startsWith("../") || norm.startsWith("/")) return undefined;
	return norm;
}

const reviewKey = (repoRoot: string, relFile: string) => `${resolve(repoRoot)}::${relFile}`;

function requireRelFile(file: string | undefined, verdict: string): string {
	const rel = file ? normalizeCoworkRelPath(file) : undefined;
	if (!rel) throw new Error(`Cowork ${verdict} verdict requires a valid repo-relative file path.`);
	return rel;
}

export class CoworkReviewState implements CoworkReviewStatePort {
	private readonly acceptedHashes = new Map<string, string>();
	private readonly blockedFiles = new Map<string, CoworkBlockRecord>();
	private coworkHold = false;
	private holdReason: string | undefined;

	applyVerdict(event: CoworkVerdictEvent): CoworkVerdictOutcome {
		const repoRoot = resolve(event.repoRoot);
		const acceptedFiles: string[] = [];
		const clearedBlocks: string[] = [];
		let blockedFile: string | undefined;

		switch (event.verdict) {
			case "accept": {
				const rel = requireRelFile(event.file, "accept");
				const key = reviewKey(repoRoot, rel);
				this.acceptedHashes.set(key, event.diffHash ?? "");
				acceptedFiles.push(rel);
				if (this.blockedFiles.delete(key)) clearedBlocks.push(rel);
				break;
			}
			case "accept_all": {
				for (const [key, block] of this.blockedFiles) {
					if (resolve(block.repoRoot) !== repoRoot) continue;
					this.acceptedHashes.set(key, block.diffHash);
					this.blockedFiles.delete(key);
					acceptedFiles.push(block.file);
					clearedBlocks.push(block.file);
				}
				const rel = event.file ? normalizeCoworkRelPath(event.file) : undefined;
				if (rel) {
					this.acceptedHashes.set(reviewKey(repoRoot, rel), event.diffHash ?? "");
					if (!acceptedFiles.includes(rel)) acceptedFiles.push(rel);
				}
				break;
			}
			case "block": {
				const rel = requireRelFile(event.file, "block");
				const key = reviewKey(repoRoot, rel);
				const record: CoworkBlockRecord = {
					repoRoot,
					...(event.worktreePath ? { worktreePath: resolve(event.worktreePath) } : {}),
					file: rel,
					diffHash: event.diffHash?.trim() || computeFileDiffHashSync(repoRoot, rel) || "",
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
		const checkAll = !repoRoot || repoRoot === "*";
		const targetRoot = checkAll ? "" : resolve(repoRoot);
		const active: CoworkBlockRecord[] = [];
		for (const [key, block] of this.blockedFiles) {
			if (!checkAll && resolve(block.repoRoot) !== targetRoot) continue;
			const currentHash = getCurrentDiffHash(block.repoRoot, block.file);
			if (currentHash === block.diffHash || (block.diffHash === "" && currentHash === undefined)) {
				active.push({ ...block });
			} else {
				this.blockedFiles.delete(key); // Auto-clear stale blocks once the file's diff has actually changed.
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
		return rel ? this.acceptedHashes.get(reviewKey(repoRoot, rel)) : undefined;
	}

	clearAllBlocks(): number {
		const count = this.blockedFiles.size;
		this.blockedFiles.clear();
		return count;
	}

	snapshot(): CoworkReviewSnapshot {
		return {
			acceptedCount: this.acceptedHashes.size,
			acceptedHashes: Object.fromEntries(this.acceptedHashes),
			blockedFiles: [...this.blockedFiles.values()].map((entry) => ({ ...entry })),
			coworkHold: this.coworkHold,
			...(this.holdReason ? { holdReason: this.holdReason } : {}),
		};
	}
}
