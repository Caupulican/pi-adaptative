/** Shared session entry index module relocated into its owning architectural layer. */

import type { Usage } from "@caupulican/pi-ai";
import type { CompactionEntry, SessionEntry, SessionManager } from "./node.ts";

export interface SessionEntryIndex {
	leafId: string | null;
	getEntry(id: string): SessionEntry | undefined;
}

/** Resolve the optional indexed branch adapter used by narrow SessionManager test and embedding seams. */
export function resolveSessionEntryIndex(
	sessionManager: Partial<Pick<SessionManager, "getLeafId" | "getEntry">>,
): SessionEntryIndex | undefined {
	const candidate = sessionManager as unknown as {
		getLeafId?: () => string | null | undefined;
		getEntry?: (id: string) => SessionEntry | undefined;
	};
	const getLeafId = candidate.getLeafId;
	const getEntry = candidate.getEntry;
	if (!getLeafId || !getEntry) return undefined;
	const leafId = getLeafId.call(sessionManager);
	if (leafId === undefined) return undefined;
	return {
		leafId,
		getEntry: (id) => getEntry.call(sessionManager, id),
	};
}

/**
 * The latest compaction entry on the current branch, remembered per leaf. Entries append at the
 * leaf, so the next lookup walks only what was appended since the remembered leaf; reaching the
 * root without meeting that leaf means a different branch, and the full walk was the answer.
 * Walking from the leaf on every request grew with the branch: with no compaction yet, it was the
 * whole session, twice per request.
 */
export class LatestCompactionEntryScan {
	private remembered?: { leaf: SessionEntry; checkpoint: CompactionEntry | null; usage?: Usage };

	reset(): void {
		this.remembered = undefined;
	}

	find(sessionManager: Partial<Pick<SessionManager, "getLeafId" | "getEntry">> & Pick<SessionManager, "getBranch">): {
		readonly checkpoint: CompactionEntry | null;
		readonly usage?: Usage;
	} {
		const index = resolveSessionEntryIndex(sessionManager);
		const branch = index ? undefined : sessionManager.getBranch();
		let position = branch?.length ?? 0;
		const leaf = index ? (index.leafId === null ? undefined : index.getEntry(index.leafId)) : branch?.[--position];
		if (!leaf) {
			this.reset();
			return { checkpoint: null };
		}
		const cached = index && this.remembered;
		if (leaf === cached?.leaf) return cached;
		let entry: SessionEntry | undefined = leaf;
		let usage: Usage | undefined;
		const seen = index ? new Set<string>() : undefined;
		while (entry && entry.type !== "compaction") {
			if (entry === cached?.leaf) {
				usage ??= cached.usage;
				entry = cached.checkpoint ?? undefined;
				break;
			}
			if (seen?.has(entry.id)) {
				entry = undefined;
				break;
			}
			seen?.add(entry.id);
			if (!usage && entry.type === "message" && entry.message.role === "assistant") {
				const message = entry.message;
				if (message.stopReason !== "aborted" && message.stopReason !== "error") usage = message.usage;
			}
			entry = index ? (entry.parentId === null ? undefined : index.getEntry(entry.parentId)) : branch?.[--position];
		}
		const result = { leaf, checkpoint: entry ?? null, usage };
		this.remembered = index ? result : undefined;
		return result;
	}
}
