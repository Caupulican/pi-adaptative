/**
 * The AgentSession open's side of its session's lifetime lease: the lease it takes on a persisted session, and what the
 * open owes the owner. The open releases an interrupted retention of the session (one whose removal began and stopped,
 * an earlier build's cleanup, or one whose wholeness proof does not read), which may already have removed part of its
 * worker and plan state, and records the release in the bundle (`session-cleanup-release.ts`), as a write that
 * recovers a bundle such a cleanup removed whole does; the owner is told each once, as a harness notice the release's
 * id names, so an open that ends before telling it leaves it for the next one. The lease and its admission are the
 * kernel's (`session-bundle-lifecycle.ts`).
 */

import { warmHostIdentity } from "../kernel/reliability/host-identity.ts";
import { readSessionCleanupRelease } from "../kernel/session/session-cleanup-release.ts";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import type { AgentSession } from "./agent-session.ts";
import { type HarnessNotice, wordedNotice } from "./harness-notice.ts";
import { managerSessionHomeNow } from "./orchestration/orchestration-homes.ts";
import {
	acquireSessionBundleLease,
	type SessionBundleLease,
	type SessionLeaseRole,
} from "./orchestration/session-bundle-lifecycle.ts";

/** Both initial open and live replacement must recheck the persisted session's home under the lease lock. */
export function sessionLeaseTarget(manager: SessionManager) {
	if (!manager.isPersisted()) return undefined;
	return {
		home: manager.getStorageRoots().orchestrationHome,
		sessionId: manager.getSessionId(),
		homeNow: managerSessionHomeNow(manager),
	};
}

/**
 * The open's lease on its session, in the home its manager's roots name; none for a session that is not persisted. A
 * session a channel or bot host holds is refused (`SessionHostedError`): theirs is that host's own. First, persisted or
 * not, the host identity is settled (`warmHostIdentity`): the lease and every record the session writes after it name
 * their owner by the machine id, which off Linux is read asynchronously; a record naming only a hostname may be judged by
 * another system sharing the name and the agent directory (Windows beside WSL), whose pids are not this one's.
 */
export async function acquireOpeningSessionLease(
	sessionManager: SessionManager,
	role: SessionLeaseRole,
): Promise<SessionBundleLease | undefined> {
	await warmHostIdentity();
	const target = sessionLeaseTarget(sessionManager);
	if (!target) return undefined;
	return acquireSessionBundleLease(target.home, target.sessionId, { role, opening: true, homeNow: target.homeNow });
}

/**
 * Observes, for the built session, the latest cancellation of an unfinished cleanup its bundle records (this open's or an
 * earlier one's) as a harness notice (`session-cleanup-released`): its reason carries the cancellation's id, so each is
 * told once, and a session opened again finds the notice already saved.
 */
export function observeSessionCleanupRelease(
	session: Pick<AgentSession, "observeHarnessNoticeOrWarn">,
	sessionManager: SessionManager,
): void {
	session.observeHarnessNoticeOrWarn("session-cleanup-released", () => sessionCleanupReleaseNotice(sessionManager));
}

function sessionCleanupReleaseNotice(sessionManager: SessionManager): HarnessNotice | undefined {
	if (!sessionManager.isPersisted()) return undefined;
	const sessionId = sessionManager.getSessionId();
	const release = readSessionCleanupRelease(sessionManager.getStorageRoots().orchestrationHome, sessionId);
	if (!release) return undefined;
	return wordedNotice(`cleanup-released:${release.releaseId}`, (words) => {
		const retention = words.sessions.retention;
		const by = { open: retention.releasedByOpen, write: retention.releasedByWrite }[release.by];
		return retention.interruptedRetentionReleased(sessionId, by);
	});
}
