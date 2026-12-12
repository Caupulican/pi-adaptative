/**
 * Forget progress of the transcript memory coordinator: the ready jobs a forget dropped before its removal counted them,
 * and whether a refresh of the permanent forget state is already queued on the mailbox. Both are written only through
 * the commands below.
 */
export class ForgetProgress {
	/** A failed removal can retry alongside another session's forget. Only publication settles its count. */
	private readonly earlyDropped = new Map<string, number>();
	/** A refresh of the permanent forget state is already queued on the mailbox. */
	private refreshQueued = false;

	addEarlyDropped(sessionId: string, count: number): number {
		const total = (this.earlyDropped.get(sessionId) ?? 0) + count;
		if (count > 0) this.earlyDropped.set(sessionId, total);
		return total;
	}

	revocationPublished(sessionId: string): void {
		this.earlyDropped.delete(sessionId);
	}

	/** Marks a refresh queued; false when one already is (nothing new is queued then). */
	queueRefresh(): boolean {
		if (this.refreshQueued) return false;
		this.refreshQueued = true;
		return true;
	}

	/** The queued refresh has started on the mailbox; another may be queued after it. */
	refreshStarted(): void {
		this.refreshQueued = false;
	}

	reset(): void {
		this.earlyDropped.clear();
		this.refreshQueued = false;
	}
}
