import { realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isMissingPathError } from "../util/filesystem-errors.ts";
import { waitInQueue } from "./abortable-queue-wait.ts";

/** Share this object across cooperating controllers on one backend. Keys are backend-canonical identities. */
export interface FileMutationQueueBackend {
	resolveKey(filePath: string): Promise<string>;
}

interface BackendQueueState {
	queues: Map<string, Promise<void>>;
	registration: Promise<void>;
}

interface FileMutationQueueRegistration {
	key: string;
	currentQueue: Promise<void>;
	chainedQueue: Promise<void>;
	releaseNext: () => void;
}
/**
 * Per-path serialization, process-wide on purpose. Two sessions that write the same file must still
 * take turns: that is a property of the FILE, not of the session. The group lock is scoped by the
 * caller (normally one worktree); emission order inside it is partitioned by announcing session.
 */
const backendQueues = new WeakMap<FileMutationQueueBackend, BackendQueueState>();

/**
 * Group lock shared by file mutations and command runs.
 *
 * File tools stay parallel with each other on different files; a shell command cannot statically
 * declare which files it touches, so it takes this coarse lock instead of a per-file one. What the
 * lock arbitrates is GROUPS, not individual callers:
 *
 * - `mutation` - a file mutation. Mutations hold the lock together (per-file ordering is the
 *   separate per-path queue below).
 * - `shell` - a command run the host announced. Announced command runs hold the lock together, so a
 *   wave of commands the model emitted in one message actually runs together on the shell lane pool.
 * - `exclusive` - a command run nobody announced. It holds the lock alone, which is what every
 *   caller saw before the group lock existed.
 *
 * Admission is strictly in arrival order: the first waiter that cannot share with the current
 * holders stops admission until they drain, so a continuous stream of one group can never starve
 * the other.
 */
type LockGroup = "mutation" | "shell" | "exclusive";

interface LockWaiter {
	group: LockGroup;
	admit: () => void;
	/** Detaches the abort listener, so a waiter admitted normally leaves nothing armed behind it. */
	detach: () => void;
}

function groupsShareTheLock(waiting: LockGroup, holding: LockGroup): boolean {
	return waiting === holding && waiting !== "exclusive";
}

/**
 * Rejects with the signal's reason when it aborts. `dispose` detaches the listener, so a waiter that
 * finished before the abort leaves nothing armed behind it.
 */
function abortRejection(signal: AbortSignal): { promise: Promise<never>; dispose: () => void } {
	let onAbort!: () => void;
	const promise = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
	});
	// Every waiter races this promise and rethrows the reason itself; marking it handled keeps a lost
	// race (the wait finished first, the run aborts later) from surfacing as an unhandled rejection.
	promise.catch(() => undefined);
	return { promise, dispose: () => signal.removeEventListener("abort", onAbort) };
}

/** Await `promise`, but stop waiting and throw the signal's reason the moment it aborts. */
async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) throw signal.reason;
	const watch = abortRejection(signal);
	try {
		return await Promise.race([promise, watch.promise]);
	} finally {
		watch.dispose();
	}
}

/**
 * Emission-order bookkeeping for one assistant message's tool-call wave.
 *
 * The group lock's contract - "a command run and a file mutation never overlap" - is only meaningful
 * if the two are ordered the way the model emitted them. A mutation tool joins the lock deep inside
 * its own execute, after its lease/credential preflight, so a sibling command run dispatched in the
 * same parallel batch reaches the lock first and sees no mutation at all. Live,
 * `[write rotina.json, bash "tfps run rotina"]` ran the command before the file existed.
 *
 * The host therefore ANNOUNCES every reserved call with its emission index before any body in the
 * wave starts. Fairness is that index, in both directions: a command run waits for every
 * earlier-emitted mutation, and a mutation waits for every earlier-emitted command run, until that
 * call either joins the lock (from then on the holders cover it) or reaches its terminal. A call
 * nobody announced keeps the pre-announcement behavior.
 */
export type ToolCallKind = "mutation" | "shell" | "other";

interface ToolCallAnnouncement {
	/** 0-based position of the call in its assistant message's tool calls. */
	index: number;
	/** What this call does to the workspace, as far as the host and the call itself have declared. */
	kind: ToolCallKind;
	/** True once this call joined the lock, or can never join it any more. */
	joined: boolean;
	/** Reservation wave identity, when the host supplies one. */
	batchId: string | undefined;
	/**
	 * The session that announced the call. Emission order is meaningful only among one session's
	 * calls: another session's index 0 says nothing about this session's index 3, and a wave switch in
	 * one session must never retire the announcements another session is still ordered by.
	 */
	announcer: string | undefined;
}

interface EarlierCallWaiter {
	index: number;
	awaited: ToolCallKind;
	announcer: string | undefined;
	resolve: () => void;
}

interface ExclusiveHold {
	/** Releases this run's place in the lock. Set once the run has actually joined. */
	release?: () => void;
	/** True while the run has not joined the lock yet. */
	queued: boolean;
	/** Set on a still-queued run: when its turn comes it runs `fn` without holding the lock at all. */
	lockless: boolean;
	/** True once the hold has been released early, or its `fn` has settled: nothing left to release. */
	done: boolean;
}

/** Provider call ids are local to a session; encode the complete owner tuple without delimiter ambiguity. */
function ownedCallId(callId: string, announcer: string | undefined): string {
	return JSON.stringify([announcer ?? null, callId]);
}

/**
 * One worktree's group lock and the emission-order announcements of the sessions working in it.
 *
 * A worktree scope deliberately interlocks every session that can mutate that worktree. Emission
 * order remains session-local: a wave announced by A must neither replace B's same-id calls nor
 * compare A's emission indices with B's. Provider call ids and exclusive holds are therefore owned
 * by the exact `(announcer, call id)` tuple inside the shared lock.
 */
export class MutationLockScope {
	readonly key: string;
	private holders: { readonly group: LockGroup; count: number } | undefined;
	private readonly waiters: LockWaiter[] = [];
	/** Armed by runs that gave up the lock but must still not start in the middle of somebody's write. */
	private readonly drainWaiters = new Set<() => void>();
	private readonly announcements = new Map<string, ToolCallAnnouncement>();
	/** The wave each announcer is currently in; a new wave retires that announcer's older announcements only. */
	private readonly announcedBatchIds = new Map<string | undefined, string>();
	private readonly earlierCallWaiters = new Set<EarlierCallWaiter>();
	/** Sessions and lanes holding this scope open; the scope is disposed only when the last one leaves. */
	users = 0;
	/** Live named command runs, keyed by the exact announcing-session and tool-call-id tuple. */
	private readonly exclusiveHolds = new Map<string, ExclusiveHold>();
	/** A disposed scope leaves the registry only once nothing in it is still live. */
	private disposeRequested = false;

	constructor(key: string) {
		this.key = key;
	}

	/** Nothing holds, waits for, or is announced in this scope: it carries no state worth keeping. */
	get idle(): boolean {
		return (
			this.holders === undefined &&
			this.waiters.length === 0 &&
			this.drainWaiters.size === 0 &&
			this.announcements.size === 0 &&
			this.earlierCallWaiters.size === 0 &&
			this.exclusiveHolds.size === 0
		);
	}

	requestDispose(): void {
		this.disposeRequested = true;
		this.settle();
	}

	/** Drop a disposed scope from the registry at the first moment it holds nothing. */
	private settle(): void {
		if (!this.disposeRequested || this.users > 0 || !this.idle) return;
		if (mutationLockScopes.get(this.key) === this) mutationLockScopes.delete(this.key);
	}

	/** Admit every waiter at the front of the queue that can share the lock with the current holders. */
	private pumpLock(): void {
		while (this.waiters.length > 0) {
			const head = this.waiters[0];
			if (this.holders && !groupsShareTheLock(head.group, this.holders.group)) return;
			this.waiters.shift();
			head.detach();
			if (this.holders) this.holders.count += 1;
			else this.holders = { group: head.group, count: 1 };
			head.admit();
		}
	}

	/**
	 * Join `group`. Joins synchronously when the lock is free or already held by the same group and
	 * nobody is queued, so a run that starts checking the holders right after can never miss this join.
	 */
	acquireLock(group: LockGroup, signal: AbortSignal | undefined): Promise<void> {
		if (signal?.aborted) return Promise.reject(signal.reason);
		if (this.waiters.length === 0 && (!this.holders || groupsShareTheLock(group, this.holders.group))) {
			if (this.holders) this.holders.count += 1;
			else this.holders = { group, count: 1 };
			return Promise.resolve();
		}
		return waitInQueue<LockWaiter, void>(
			this.waiters,
			signal,
			(admit, _reject, detach) => ({ group, admit, detach }),
			() => {
				// The abandoned position may have been the one blocking everything behind it.
				this.pumpLock();
				this.settle();
			},
		);
	}

	releaseLock(): void {
		if (!this.holders) return;
		this.holders.count -= 1;
		if (this.holders.count > 0) return;
		const released = this.holders.group;
		this.holders = undefined;
		if (released === "mutation") {
			// Resolve from a snapshot: each waiter removes its own entry when it wakes.
			const waiters = [...this.drainWaiters];
			this.drainWaiters.clear();
			for (const waiter of waiters) waiter();
		}
		this.pumpLock();
		this.settle();
	}

	/**
	 * Wait until no file mutation holds the lock. Aborting the wait removes this waiter, so an abandoned
	 * wait never leaves a resolver armed for the next drain.
	 */
	private async waitForMutationsToDrain(signal: AbortSignal | undefined): Promise<void> {
		if (this.holders?.group !== "mutation") return;
		let waiter!: () => void;
		const drained = new Promise<void>((resolveDrained) => {
			waiter = resolveDrained;
			this.drainWaiters.add(waiter);
		});
		try {
			await raceAbort(drained, signal);
		} finally {
			this.drainWaiters.delete(waiter);
		}
	}

	private hasPendingCallBefore(index: number, kind: ToolCallKind, announcer: string | undefined): boolean {
		for (const announcement of this.announcements.values()) {
			if (announcement.announcer !== announcer) continue;
			if (announcement.kind === kind && !announcement.joined && announcement.index < index) return true;
		}
		return false;
	}

	private releaseClearedWaiters(): void {
		for (const waiter of [...this.earlierCallWaiters]) {
			if (this.hasPendingCallBefore(waiter.index, waiter.awaited, waiter.announcer)) continue;
			this.earlierCallWaiters.delete(waiter);
			waiter.resolve();
		}
	}

	announce(
		callId: string,
		index: number,
		kind: boolean | ToolCallKind,
		batchId: string | undefined,
		announcer: string | undefined,
	): () => void {
		const identity = ownedCallId(callId, announcer);
		const resolvedKind: ToolCallKind = typeof kind === "boolean" ? (kind ? "mutation" : "other") : kind;
		if (batchId !== undefined && batchId !== this.announcedBatchIds.get(announcer)) {
			for (const [announcedCallId, announcement] of this.announcements) {
				if (announcement.announcer === announcer && announcement.batchId !== batchId) {
					this.announcements.delete(announcedCallId);
				}
			}
			this.announcedBatchIds.set(announcer, batchId);
		}
		const announcement = { index, kind: resolvedKind, joined: false, batchId, announcer };
		this.announcements.set(identity, announcement);
		this.releaseClearedWaiters();
		return () => {
			// Detached completion may outlive a new wave that reused the provider's call id.
			if (this.announcements.get(identity) === announcement) this.retire(callId, announcer);
		};
	}

	retire(callId: string, announcer?: string): void {
		if (!this.announcements.delete(ownedCallId(callId, announcer))) return;
		let hasOtherForOwner = false;
		for (const item of this.announcements.values()) {
			if (item.announcer === announcer) {
				hasOtherForOwner = true;
				break;
			}
		}
		if (!hasOtherForOwner) this.announcedBatchIds.delete(announcer);
		this.releaseClearedWaiters();
		this.settle();
	}

	/** The announcement stops being "pending": it joined the lock, or it never will. */
	private markAnnouncementJoined(
		callId: string | undefined,
		announcer: string | undefined,
		expected?: ToolCallAnnouncement,
	): void {
		if (callId === undefined) return;
		const announcement = this.announcements.get(ownedCallId(callId, announcer));
		if (!announcement || announcement.joined) return;
		if (expected !== undefined && announcement !== expected) return;
		announcement.joined = true;
		this.releaseClearedWaiters();
	}

	private resolveAnnouncement(
		callId: string | undefined,
		announcer: string | undefined,
	): { announcement: ToolCallAnnouncement; isOwn: boolean } | undefined {
		if (callId === undefined) return undefined;
		const own = this.announcements.get(ownedCallId(callId, announcer));
		if (own) return { announcement: own, isOwn: true };
		const hashIndex = callId.lastIndexOf("#");
		if (hashIndex === -1) return undefined;
		const parent = this.announcements.get(ownedCallId(callId.slice(0, hashIndex), announcer));
		return parent ? { announcement: parent, isOwn: false } : undefined;
	}

	/**
	 * Declare an announced call a command run. Taking the group lock is the declaration: only the run
	 * itself knows it is one, since the host announces a command exactly like any other non-mutating
	 * tool. Returns false for a call nobody announced, which keeps the pre-announcement behavior.
	 */
	private declareAnnouncedShellRun(callId: string | undefined, announcer: string | undefined): boolean {
		const resolved = this.resolveAnnouncement(callId, announcer);
		if (!resolved || resolved.announcement.kind === "mutation") return false;
		// Nested sub-calls inherit their parent wave position without overwriting the shared parent kind.
		if (resolved.isOwn) resolved.announcement.kind = "shell";
		return true;
	}

	/**
	 * Wait until no call of `awaited` announced EARLIER than `callId` is still pending. Returns at once
	 * for a call that was never announced, so a host that does not announce sees today's behavior.
	 */
	async waitForEarlierAnnouncedCalls(
		callId: string | undefined,
		awaited: ToolCallKind,
		signal: AbortSignal | undefined,
		announcer?: string,
	): Promise<void> {
		const resolved = this.resolveAnnouncement(callId, announcer);
		if (!resolved || (!resolved.isOwn && resolved.announcement.kind === "mutation")) return;
		const { announcement } = resolved;
		if (!this.hasPendingCallBefore(announcement.index, awaited, announcement.announcer)) return;
		let waiter!: EarlierCallWaiter;
		const cleared = new Promise<void>((resolveCleared) => {
			waiter = { index: announcement.index, awaited, announcer: announcement.announcer, resolve: resolveCleared };
			this.earlierCallWaiters.add(waiter);
		});
		try {
			await raceAbort(cleared, signal);
		} finally {
			this.earlierCallWaiters.delete(waiter);
		}
	}

	/** See {@link withExclusiveMutationBarrier}; this is that barrier inside one scope. */
	runExclusive<T>(
		fn: () => Promise<T>,
		options?: { signal?: AbortSignal; holdId?: string; announcer?: string },
	): Promise<T> {
		const signal = options?.signal;
		// Already cancelled before it queued: nothing to schedule, and no position to release.
		if (signal?.aborted) return Promise.reject(signal.reason);
		const holdId = options?.holdId;
		const announcer = options?.announcer;
		const holdIdentity = holdId === undefined ? undefined : ownedCallId(holdId, announcer);
		let initialAnnouncement = holdIdentity === undefined ? undefined : this.announcements.get(holdIdentity);
		let syntheticAnnouncement: ToolCallAnnouncement | undefined;
		if (holdIdentity !== undefined && initialAnnouncement === undefined) {
			const resolved = this.resolveAnnouncement(holdId, announcer);
			if (resolved && !resolved.isOwn && resolved.announcement.kind !== "mutation") {
				// Nested shell runs inherit their parent's wave position via a temporary child announcement
				// so later-emitted mutations wait for this run without mutating the parent announcement.
				syntheticAnnouncement = {
					index: resolved.announcement.index,
					kind: "shell",
					joined: false,
					batchId: resolved.announcement.batchId,
					announcer: resolved.announcement.announcer,
				};
				this.announcements.set(holdIdentity, syntheticAnnouncement);
				initialAnnouncement = syntheticAnnouncement;
			}
		}
		// Declared synchronously, before any await: from here on a later-emitted mutation knows there is
		// a command run ahead of it that has not taken the lock yet.
		const group: LockGroup = this.declareAnnouncedShellRun(holdId, announcer) ? "shell" : "exclusive";
		const hold: ExclusiveHold = { queued: true, lockless: false, done: false };
		if (holdIdentity !== undefined) this.exclusiveHolds.set(holdIdentity, hold);
		const unregister = (): void => {
			hold.done = true;
			hold.release = undefined;
			// A run that never joined the lock never will: only mark the exact announcement this hold declared,
			// never a later wave that reused the same provider call id.
			if (initialAnnouncement !== undefined) {
				this.markAnnouncementJoined(holdId, announcer, initialAnnouncement);
			}
			if (
				syntheticAnnouncement !== undefined &&
				holdIdentity !== undefined &&
				this.announcements.get(holdIdentity) === syntheticAnnouncement
			) {
				this.announcements.delete(holdIdentity);
				this.releaseClearedWaiters();
			}
			if (holdIdentity !== undefined && this.exclusiveHolds.get(holdIdentity) === hold)
				this.exclusiveHolds.delete(holdIdentity);
			this.settle();
		};

		return (async () => {
			// Emission order, before the lock is touched: a command run must not outrun a file mutation
			// its own batch emitted earlier but that has not reached the lock yet. This wait has to happen
			// BEFORE this run joins, or the mutation it is waiting for would park behind this very run.
			try {
				await this.waitForEarlierAnnouncedCalls(holdId, "mutation", signal, announcer);
			} catch (error) {
				unregister();
				throw error;
			}
			if (hold.lockless) {
				// Released before it joined: the run no longer claims a place in the group, so it never
				// takes the lock. It still waits for the mutations that were already in flight when it
				// arrived - "nobody waits for this run any more" is not "this run may start in the middle
				// of somebody else's write".
				try {
					await this.waitForMutationsToDrain(signal);
					return await fn();
				} finally {
					unregister();
				}
			}
			try {
				await this.acquireLock(group, signal);
			} catch (error) {
				unregister();
				throw error;
			}
			hold.queued = false;
			let holdsLock = true;
			const release = (): void => {
				if (!holdsLock) return;
				holdsLock = false;
				this.releaseLock();
			};
			if (hold.lockless) {
				// Handed off while it was still waiting for the lock. It has the lock now; giving it back
				// at once is the same thing as never having taken it, minus a race with the hand-off.
				release();
				try {
					await this.waitForMutationsToDrain(signal);
					return await fn();
				} finally {
					unregister();
				}
			}
			hold.release = release;
			this.markAnnouncementJoined(holdId, announcer);
			try {
				return await fn();
			} finally {
				release();
				unregister();
			}
		})();
	}

	/** See {@link releaseExclusiveHold}; this is that release inside one scope. */
	releaseHold(holdId: string, announcer: string | undefined): boolean {
		const hold = this.exclusiveHolds.get(ownedCallId(holdId, announcer));
		if (!hold || hold.done) return false;
		// It stops claiming the lock here, so nothing ordered behind this announcement may keep waiting
		// for it to take one - a handed-off command runs for as long as it likes.
		this.markAnnouncementJoined(holdId, announcer);
		if (hold.queued) {
			hold.done = true;
			hold.lockless = true;
			return true;
		}
		const release = hold.release;
		if (!release) return false;
		hold.done = true;
		hold.release = undefined;
		release();
		return true;
	}

	/** Join the mutation group and mark this call's announcement covered by the holders. */
	async joinMutationGroup(
		callId: string | undefined,
		signal: AbortSignal | undefined,
		announcer?: string,
	): Promise<void> {
		await this.acquireLock("mutation", signal);
		// The announcement this call was reserved with stops being "pending" exactly here: the lock
		// holders now cover it, so a command run waiting on it can stop waiting.
		this.markAnnouncementJoined(callId, announcer);
	}
}

/**
 * Scope key for every caller that names no session. Hosts that never scope keep exactly one group
 * lock and one announcement table, which is what a single-session process had all along.
 */
export const DEFAULT_MUTATION_SCOPE = "process";

const mutationLockScopes = new Map<string, MutationLockScope>();

/** The lock and announcements for one scope key, created on first use. */
export function getMutationLockScope(key: string = DEFAULT_MUTATION_SCOPE): MutationLockScope {
	let scope = mutationLockScopes.get(key);
	if (!scope) {
		scope = new MutationLockScope(key);
		mutationLockScopes.set(key, scope);
	}
	return scope;
}

/**
 * Forget a session's lock and announcements. A scope that still holds live state stays registered
 * until its last holder, waiter and announcement is gone: dropping it early would hand the next
 * caller a fresh lock while somebody is still writing under the old one.
 */
/**
 * Hold a scope open for one session or lane. Several sessions share a worktree scope, so the scope
 * is disposed only when the last holder releases it (see {@link disposeMutationLockScope}).
 */
export function retainMutationLockScope(key: string): void {
	getMutationLockScope(key).users += 1;
}

/**
 * The lock scope of a worktree: every session working in the same directory tree shares the group
 * lock (a lane's write must still wait for the parent's running command and the reverse), while
 * emission order stays per announcing session. Canonicalized so two spellings of one directory meet.
 */
export function mutationScopeForWorktree(cwd: string): string {
	let canonical: string;
	try {
		canonical = realpathSync.native(cwd);
	} catch {
		canonical = resolve(cwd);
	}
	return `worktree:${process.platform === "win32" ? canonical.toLowerCase() : canonical}`;
}

export function disposeMutationLockScope(key: string): void {
	const scope = mutationLockScopes.get(key);
	if (!scope) return;
	if (scope.users > 0) scope.users -= 1;
	if (scope.users === 0) scope.requestDispose();
}

/**
 * Record a reserved tool call at its emission position, before any body in the wave starts.
 *
 * `kind` says what the call does: `"mutation"` (or the legacy `true`) for a call whose tool declared
 * a file mutation target, `"shell"` for a command run, `"other"` (or the legacy `false`) for
 * anything else. Every reserved call is announced, because that is how a command run learns its own
 * emission index; a run announced as `"other"` declares itself a shell run when it takes the lock.
 * `batchId` names the reservation wave; a wave with a new identity retires whatever the previous one
 * left behind, which can never join any more - its results already produced the assistant message
 * this wave belongs to. `scope` names the shared lock; `announcer` names the session-local id owner.
 * Returns an idempotent release fenced to this exact announcement, safe after call-id reuse.
 */
export function announceToolCall(
	callId: string,
	index: number,
	kind: boolean | ToolCallKind,
	batchId?: string,
	scope?: string,
	announcer?: string,
): () => void {
	return getMutationLockScope(scope).announce(callId, index, kind, batchId, announcer);
}

/**
 * Drop a call's announcement at its terminal, whether or not it ever joined the lock. An aborted or
 * preflight-rejected write must never park a later command run for the rest of the batch.
 */
export function retireToolCall(callId: string, scope?: string, announcer?: string): void {
	getMutationLockScope(scope).retire(callId, announcer);
}

/** Wait until no mutation announced EARLIER than `callId` is still pending. */
export function waitForAnnouncedMutations(
	callId: string | undefined,
	signal?: AbortSignal,
	scope?: string,
	announcer?: string,
): Promise<void> {
	return getMutationLockScope(scope).waitForEarlierAnnouncedCalls(callId, "mutation", signal, announcer);
}

/**
 * Run fn against the shell-group lock: it waits for all in-flight (running or queued) file mutations
 * to drain, then blocks new ones until fn settles. An ANNOUNCED run joins the shell group, so the
 * command runs one assistant message emitted together overlap; a run nobody announced holds the lock
 * alone, against mutations and against every other run.
 *
 * `options.signal` makes the WAIT cancellable: an abort while the run is still waiting for the lock
 * rejects at once with the signal's reason, never runs fn, and frees the queue position.
 * `options.holdId` names the run so {@link releaseExclusiveHold} can stop it holding the lock while
 * its work keeps running, and is also the announcement this run is ordered by.
 * `options.scope` names the shared lock; `options.announcer` names the session-local id owner.
 */
export function withExclusiveMutationBarrier<T>(
	fn: () => Promise<T>,
	options?: { signal?: AbortSignal; holdId?: string; scope?: string; announcer?: string },
): Promise<T> {
	return getMutationLockScope(options?.scope).runExclusive(fn, options);
}

/**
 * Stop holding the group lock for `holdId` while its command keeps running.
 *
 * A handed-off command is a detached session task: it has already answered the batch that started
 * it, so it must not keep every file mutation and every sibling command run parked behind it for
 * the rest of its life. Returns true when this call released a hold that was still holding the lock
 * or still waiting for it; false for an unknown, already-released or already-settled hold.
 */
export function releaseExclusiveHold(holdId: string, scope?: string, announcer?: string): boolean {
	return getMutationLockScope(scope).releaseHold(holdId, announcer);
}

async function getMutationQueueKey(filePath: string): Promise<string> {
	const resolvedPath = resolve(filePath);
	try {
		return await realpath(resolvedPath);
	} catch (error) {
		if (!isMissingPathError(error)) throw error;
		// Walk up missing segments so concurrent creates through symlinked parent directories share one canonical key.
		const missingParts: string[] = [];
		let cursor = resolvedPath;
		while (true) {
			const parent = dirname(cursor);
			if (parent === cursor) return resolvedPath;
			missingParts.unshift(basename(cursor));
			cursor = parent;
			try {
				const realParent = await realpath(cursor);
				return join(realParent, ...missingParts);
			} catch (parentError) {
				if (!isMissingPathError(parentError)) throw parentError;
			}
		}
	}
}

export const localFileMutationQueueBackend: FileMutationQueueBackend = Object.freeze({
	resolveKey: getMutationQueueKey,
});

/**
 * Serialize file mutation operations targeting the same file.
 * Operations for different files still run in parallel.
 *
 * `options.scope` names the shared group lock; `options.announcer` names the session-local call-id
 * owner. The per-path queue is process-wide either way, so two sessions writing one file take turns.
 */
export async function withFileMutationQueue<T>(
	filePath: string,
	fn: () => Promise<T>,
	backend: FileMutationQueueBackend = localFileMutationQueueBackend,
	options?: { signal?: AbortSignal; callId?: string; scope?: string; announcer?: string },
): Promise<T> {
	let state = backendQueues.get(backend);
	if (!state) {
		state = { queues: new Map(), registration: Promise.resolve() };
		backendQueues.set(backend, state);
	}
	const queues = state.queues;
	const signal = options?.signal;
	// Resolve canonical file keys concurrently across disjoint files while keeping registration strictly ordered.
	const keyPromise = signal?.aborted ? Promise.reject(signal.reason) : raceAbort(backend.resolveKey(filePath), signal);
	keyPromise.catch(() => undefined);
	let registeredQueue: FileMutationQueueRegistration | undefined;
	const registration = state.registration.then(async () => {
		// Registration is backend-wide so two spellings that resolve to one identity cannot overtake
		// each other. Cancellation must still terminate this position: an abandoned resolver cannot
		// retain the tail and block unrelated files forever.
		if (signal?.aborted) throw signal.reason;
		const key = await raceAbort(keyPromise, signal);
		// The resolver and abort can settle in the same turn. Do not publish a queue position after
		// cancellation won at the ownership handoff.
		if (signal?.aborted) throw signal.reason;
		if (typeof key !== "string" || key.length === 0)
			throw new Error("Mutation backend returned an invalid resource identity.");
		const currentQueue = queues.get(key) ?? Promise.resolve();

		let releaseNext!: () => void;
		const nextQueue = new Promise<void>((resolveQueue) => {
			releaseNext = resolveQueue;
		});
		const chainedQueue = currentQueue.then(() => nextQueue);
		registeredQueue = { key, currentQueue, chainedQueue, releaseNext };
		queues.set(key, chainedQueue);

		return registeredQueue;
	});
	state.registration = registration.then(
		() => undefined,
		() => undefined,
	);

	let scope: MutationLockScope | undefined;
	let holdsLock = false;
	try {
		const { currentQueue } = await raceAbort(registration, signal);
		scope = getMutationLockScope(options?.scope);
		// Emission order, before the lock is touched: a mutation must not outrun a command run its own
		// batch emitted earlier but that has not reached the lock yet.
		await scope.waitForEarlierAnnouncedCalls(options?.callId, "shell", signal, options?.announcer);
		// Join the mutation group as soon as this call is admitted, before waiting on the per-file
		// queue: a mutation already queued behind another on the same file must still count as
		// in-flight for a command run, not just the one executing.
		await scope.joinMutationGroup(options?.callId, signal, options?.announcer);
		holdsLock = true;
		await raceAbort(currentQueue, signal);
		// The predecessor can settle in the same turn that cancellation arrives. Recheck at the exact
		// ownership handoff so a cancelled waiter never invokes its mutation after winning that race.
		if (signal?.aborted) throw signal.reason;
		return await fn();
	} finally {
		// A cancelled wait never joined the lock; releasing it would credit a holder that was never
		// counted and let a command run start while mutations are still in flight.
		if (holdsLock) scope?.releaseLock();
		// The outer abort race can win after registration published its queue entry but before its
		// promise resumes here. Cleanup waits until our chained tail settles (and identity confirms
		// we are still the map tail) so cancelling a waiter never clears an earlier active holder.
		if (registeredQueue) {
			const entry = registeredQueue;
			entry.releaseNext();
			void entry.chainedQueue.finally(() => {
				if (queues.get(entry.key) === entry.chainedQueue) {
					queues.delete(entry.key);
				}
			});
		}
	}
}
