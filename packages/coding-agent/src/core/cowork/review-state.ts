/**
 * Live cowork review gate state: tracks accepted diff hashes, active file blocks,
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

export interface CoworkReviewCheckpoint {
	readonly blockedFiles: CoworkBlockRecord[];
	readonly holdReason?: string;
}

export interface CoworkReviewStore {
	load(): CoworkReviewCheckpoint;
	save(checkpoint: CoworkReviewCheckpoint): void;
}

type DiffHashReader = (repoRoot: string, file: string) => string | undefined;

export class CoworkReviewState implements CoworkReviewStatePort {
	private readonly acceptedHashes = new Map<string, string>();
	private readonly blockedFiles = new Map<string, CoworkBlockRecord>();
	private holdReason: string | undefined;

	private readonly store?: CoworkReviewStore;
	private readonly readDiff?: DiffHashReader;

	constructor(store?: CoworkReviewStore, readDiff?: DiffHashReader) {
		this.store = store;
		this.readDiff = readDiff;
	}

	private restore(): void {
		if (!this.store) return;
		const state = this.store.load();
		this.holdReason = state.holdReason;
		this.blockedFiles.clear();
		for (const block of state.blockedFiles) {
			const key = reviewKey(block.repoRoot, block.file);
			this.blockedFiles.set(key, block);
			this.acceptedHashes.delete(key);
		}
	}

	private save(): void {
		this.store?.save({
			blockedFiles: [...this.blockedFiles.values()],
			...(this.holdReason ? { holdReason: this.holdReason } : {}),
		});
	}

	applyVerdict(event: CoworkVerdictEvent): CoworkVerdictOutcome {
		this.restore();
		const repoRoot = resolve(event.repoRoot);
		const accepted = new Map<string, string>();
		const clearedBlocks: string[] = [];
		let blockedFile: string | undefined;

		switch (event.verdict) {
			case "accept": {
				const rel = requireRelFile(event.file, "accept");
				const key = reviewKey(repoRoot, rel);
				accepted.set(rel, event.diffHash ?? "");
				if (this.blockedFiles.delete(key)) clearedBlocks.push(rel);
				break;
			}
			case "accept_all": {
				for (const [key, block] of this.blockedFiles) {
					if (resolve(block.repoRoot) !== repoRoot) continue;
					accepted.set(block.file, block.diffHash);
					this.blockedFiles.delete(key);
					clearedBlocks.push(block.file);
				}
				const rel = event.file ? normalizeCoworkRelPath(event.file) : undefined;
				if (rel) accepted.set(rel, event.diffHash ?? "");
				break;
			}
			case "block": {
				const rel = requireRelFile(event.file, "block");
				const key = reviewKey(repoRoot, rel);
				const record: CoworkBlockRecord = {
					repoRoot,
					...(event.worktreePath ? { worktreePath: resolve(event.worktreePath) } : {}),
					file: rel,
					diffHash: event.diffHash?.trim() || this.readDiff?.(repoRoot, rel) || "",
					reason: event.reason?.trim() || "Blocked in cowork review",
					...(event.agentId ? { agentId: event.agentId } : {}),
					at: event.at,
				};
				this.blockedFiles.set(key, record);
				blockedFile = rel;
				break;
			}
			case "comment":
				break;
			case "pause":
				this.holdReason = event.reason?.trim() || event.note?.trim() || "Paused from cowork review";
				break;
			case "resume":
				this.holdReason = undefined;
				break;
		}
		if (event.verdict !== "comment") this.save();
		if (blockedFile) this.acceptedHashes.delete(reviewKey(repoRoot, blockedFile));
		for (const [file, hash] of accepted) this.acceptedHashes.set(reviewKey(repoRoot, file), hash);
		return {
			verdict: event.verdict,
			acceptedFiles: [...accepted.keys()],
			clearedBlocks,
			...(blockedFile ? { blockedFile } : {}),
			coworkHold: this.holdReason !== undefined,
			...(this.holdReason ? { holdReason: this.holdReason } : {}),
		};
	}

	isCompletionBlocked(repoRoot: string, getCurrentDiffHash: DiffHashReader): CoworkBlockRecord[] {
		this.restore();
		let changed = false;
		const checkAll = !repoRoot || repoRoot === "*";
		const targetRoot = checkAll ? "" : resolve(repoRoot);
		const active: CoworkBlockRecord[] = [];
		for (const [key, block] of this.blockedFiles) {
			if (!checkAll && resolve(block.repoRoot) !== targetRoot) continue;
			const currentHash = getCurrentDiffHash(block.repoRoot, block.file);
			// A failed read cannot establish that a rejected diff changed.
			if (currentHash && block.diffHash && currentHash !== block.diffHash) {
				this.blockedFiles.delete(key);
				changed = true;
				continue;
			}
			if (currentHash && !block.diffHash) {
				const baseline = { ...block, diffHash: currentHash };
				this.blockedFiles.set(key, baseline);
				changed = true;
				active.push({ ...baseline });
			} else active.push({ ...block });
		}
		if (changed) this.save();
		return active;
	}

	isHeld(): boolean {
		return this.getHoldReason() !== undefined;
	}

	getHoldReason(): string | undefined {
		this.restore();
		return this.holdReason;
	}

	getAcceptedHash(repoRoot: string, file: string): string | undefined {
		this.restore();
		const rel = normalizeCoworkRelPath(file);
		return rel ? this.acceptedHashes.get(reviewKey(repoRoot, rel)) : undefined;
	}

	clearAllBlocks(): number {
		this.restore();
		const count = this.blockedFiles.size;
		this.blockedFiles.clear();
		if (count) this.save();
		return count;
	}

	snapshot(): CoworkReviewSnapshot {
		this.restore();
		return {
			acceptedCount: this.acceptedHashes.size,
			acceptedHashes: Object.fromEntries(this.acceptedHashes),
			blockedFiles: [...this.blockedFiles.values()].map((entry) => ({ ...entry })),
			coworkHold: this.holdReason !== undefined,
			...(this.holdReason ? { holdReason: this.holdReason } : {}),
		};
	}
}
