import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { harnessLog } from "../../kernel/harness-log.ts";
import { isProcessAlive } from "../../kernel/process-liveness.ts";
import { stateFile } from "../storage/agent-paths.ts";
import { isMissingFileError, withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";
import { KeyedSignal } from "../util/keyed-signal.ts";
import { repeatEvery, SYSTEM_TIMER_PORT, type TimerPort } from "../util/timer-port.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import { splitProviderAccountKey } from "./account-key.ts";
import { retainDirectoryWatch } from "./admission-watch.ts";
import type { ProviderRequestLane } from "./lane-context.ts";
import { readProviderAdmissionRecord, safeSegment } from "./record-storage.ts";

/**
 * Machine-wide record of the provider requests currently in flight from every pi process on this
 * agent directory: owner sessions, their delegated workers, background lanes. One JSON file per
 * request under `state/provider-admission/`, written when the request is admitted and removed when
 * its stream settles, so counting a provider's load is one directory read and nothing has to
 * coordinate through a long-lived daemon.
 *
 * Why a file per request rather than one counter file: every process owns exactly its own entries,
 * a crash leaves entries a later reader can prove dead (their pid is gone or their heartbeat is
 * stale) and prune, and there is no read-modify-write of shared state outside the short admission
 * lock. Measured 2026-09-11 on the owner's box: no process knew what the others were sending, so
 * eight requests to one account overlapped while the owner's own turn waited behind them.
 */

export interface ProviderAdmissionEntry {
	id: string;
	provider: string;
	/** Credential identity the request runs under (see account-key.ts); absent when unkeyed. */
	account?: string;
	lane: ProviderRequestLane;
	pid: number;
	sessionId?: string;
	startedAt: string;
	heartbeatAt: string;
}

export interface ProviderAdmissionHold {
	readonly id: string;
	release(): void;
}

export interface ProviderInflightCount {
	total: number;
	byLane: Record<ProviderRequestLane, number>;
}

export interface ProviderAdmissionLedgerOptions {
	/**
	 * The `provider-admission` port: the clock entries are stamped and judged stale on, the hold heartbeat, and the
	 * admission gate's pauses. Defaults to the system timers.
	 */
	timers?: TimerPort;
	isProcessAlive?: (pid: number) => boolean;
	pid?: number;
	sessionId?: string;
	/** How often a held entry rewrites its heartbeat. */
	heartbeatMs?: number;
	/** An entry whose owner is alive but whose heartbeat is older than this is treated as abandoned. */
	staleMs?: number;
}

export const PROVIDER_ADMISSION_HEARTBEAT_MS = 10_000;
export const PROVIDER_ADMISSION_STALE_MS = 45_000;
const ENTRY_SUFFIX = ".json";
const LOCK_FILE = "admission.lock";
const LANES: readonly ProviderRequestLane[] = ["foreground", "worker", "background"];

/** A hold released, keyed by the ledger directory: by any ledger of this process, or seen gone by the directory watch. */
const releasedHolds = new KeyedSignal();

export function providerAdmissionDir(agentDir: string): string {
	return stateFile(agentDir, "provider-admission");
}

export function providerExhaustionsDir(agentDir: string): string {
	return join(providerAdmissionDir(agentDir), "exhausted");
}

/** The account key an entry was registered under. */
export function entryKey(entry: Pick<ProviderAdmissionEntry, "provider" | "account">): string {
	return entry.account ? `${entry.provider}#${entry.account}` : entry.provider;
}

function isEntry(value: unknown): value is ProviderAdmissionEntry {
	return (
		isPlainRecord(value) &&
		typeof value.id === "string" &&
		typeof value.provider === "string" &&
		(value.account === undefined || typeof value.account === "string") &&
		typeof value.lane === "string" &&
		LANES.includes(value.lane as ProviderRequestLane) &&
		Number.isSafeInteger(value.pid) &&
		typeof value.startedAt === "string" &&
		typeof value.heartbeatAt === "string" &&
		(value.sessionId === undefined || typeof value.sessionId === "string")
	);
}

export class ProviderAdmissionLedger {
	/** See `ProviderAdmissionLedgerOptions.timers`. */
	readonly timers: TimerPort;
	private readonly dir: string;
	private readonly lockPath: string;
	private readonly isAlive: (pid: number) => boolean;
	private readonly pid: number;
	private readonly sessionId: string | undefined;
	private readonly heartbeatMs: number;
	private readonly staleMs: number;
	private readonly holds = new Map<string, () => void>();
	private sequence = 0;

	constructor(agentDir: string, options: ProviderAdmissionLedgerOptions = {}) {
		this.dir = providerAdmissionDir(agentDir);
		this.lockPath = join(this.dir, LOCK_FILE);
		this.timers = options.timers ?? SYSTEM_TIMER_PORT;
		this.isAlive = options.isProcessAlive ?? ((pid) => isProcessAlive(pid));
		this.pid = options.pid ?? process.pid;
		this.sessionId = options.sessionId;
		this.heartbeatMs = options.heartbeatMs ?? PROVIDER_ADMISSION_HEARTBEAT_MS;
		this.staleMs = options.staleMs ?? PROVIDER_ADMISSION_STALE_MS;
	}

	/**
	 * Register one in-flight request unconditionally. `key` is a provider account key
	 * (`<provider>` or `<provider>#<identity>`, see account-key.ts); counting is per key.
	 */
	acquire(key: string, lane: ProviderRequestLane): ProviderAdmissionHold {
		this.ensureDir();
		return this.withLock(() => this.writeHold(key, lane));
	}

	/**
	 * Admit one request only if fewer than `limit` requests to `provider` are in flight across the
	 * machine, deciding and registering under the same lock so two processes cannot both see the
	 * last free slot. Returns the observed count when the request has to wait.
	 */
	tryAcquire(
		key: string,
		lane: ProviderRequestLane,
		limit: number,
	): { hold: ProviderAdmissionHold; inflight: number } | { hold?: undefined; inflight: number } {
		this.ensureDir();
		return this.withLock(() => {
			const inflight = this.countLocked(key).total;
			if (inflight >= limit) return { inflight };
			return { hold: this.writeHold(key, lane), inflight };
		});
	}

	/** Live requests under `key` from every process, after pruning entries whose owner is gone. */
	countInflight(key: string): ProviderInflightCount {
		if (!existsSync(this.dir)) return { total: 0, byLane: { foreground: 0, worker: 0, background: 0 } };
		return this.withLock(() => this.countLocked(key));
	}

	/** Every live in-flight request across the machine, after pruning abandoned entries. */
	listInflight(): ProviderAdmissionEntry[] {
		if (!existsSync(this.dir)) return [];
		return this.withLock(() => this.collectLocked());
	}

	/**
	 * Calls `onRelease` whenever a hold under this ledger's directory is released: in this process by any ledger at once,
	 * and in another process through a watch of the directory held while anyone listens (an entry that disappeared; a
	 * heartbeat rewrite changes no entry name and wakes no one). A holder that died without releasing produces no event:
	 * its entry is pruned by the next count once its pid is gone or its heartbeat is older than the staleness bound.
	 */
	subscribeRelease(onRelease: () => void): () => void {
		const dir = this.dir;
		const unsubscribe = releasedHolds.subscribe(dir, onRelease);
		const release = retainDirectoryWatch(`holds:${dir}`, () => ({
			dir,
			relevant: (name) => name.endsWith(ENTRY_SUFFIX),
			read: () => {
				try {
					return new Map(
						readdirSync(dir).flatMap((name): [string, string][] =>
							name.endsWith(ENTRY_SUFFIX) ? [[name, ""]] : [],
						),
					);
				} catch (error) {
					if (isMissingFileError(error)) return new Map();
					throw error;
				}
			},
			changed: (_names, removed) => {
				if (removed.length > 0) releasedHolds.notify(dir);
			},
		}));
		return () => {
			unsubscribe();
			release();
		};
	}

	/** Release every hold this ledger still owns (session disposal). */
	releaseAll(): void {
		for (const release of [...this.holds.values()]) {
			try {
				release();
			} catch {
				// Each release stops and forgets its heartbeat before removing the file. A failed unlink
				// leaves bounded stale evidence for normal pruning; it must not keep sibling holds alive or
				// abort the rest of session teardown.
			}
		}
	}

	private now(): number {
		return this.timers.now();
	}

	private ensureDir(): void {
		mkdirSync(this.dir, { recursive: true });
	}

	private withLock<T>(fn: () => T): T {
		return withFileLockSync(this.lockPath, fn);
	}

	private writeHold(key: string, lane: ProviderRequestLane): ProviderAdmissionHold {
		const { provider, account } = splitProviderAccountKey(key);
		this.sequence += 1;
		const id = `${safeSegment(key)}--${this.pid}--${this.now().toString(36)}-${this.sequence.toString(36)}`;
		const path = join(this.dir, `${id}${ENTRY_SUFFIX}`);
		const startedAt = new Date(this.now()).toISOString();
		const entry: ProviderAdmissionEntry = {
			id,
			provider,
			...(account ? { account } : {}),
			lane,
			pid: this.pid,
			...(this.sessionId ? { sessionId: this.sessionId } : {}),
			startedAt,
			heartbeatAt: startedAt,
		};
		writeFileAtomicSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
		let released = false;
		const heartbeat = repeatEvery(this.timers, this.heartbeatMs, () => {
			if (released) return;
			try {
				writeFileAtomicSync(
					path,
					`${JSON.stringify({ ...entry, heartbeatAt: new Date(this.now()).toISOString() })}\n`,
					{ mode: 0o600 },
				);
			} catch {
				// A missed heartbeat only shortens how long a crashed owner's entry survives.
			}
		});
		const release = (): void => {
			if (released) return;
			released = true;
			heartbeat.stop();
			this.holds.delete(id);
			try {
				rmSync(path, { force: true });
			} catch (error) {
				if (!isMissingFileError(error)) throw error;
			}
			releasedHolds.notify(this.dir);
		};
		this.holds.set(id, release);
		return { id, release };
	}

	private countLocked(key: string): ProviderInflightCount {
		const byLane: Record<ProviderRequestLane, number> = { foreground: 0, worker: 0, background: 0 };
		let total = 0;
		for (const entry of this.collectLocked()) {
			if (entryKey(entry) !== key) continue;
			total += 1;
			byLane[entry.lane] += 1;
		}
		return { total, byLane };
	}

	private collectLocked(): ProviderAdmissionEntry[] {
		const live: ProviderAdmissionEntry[] = [];
		let names: string[];
		try {
			names = readdirSync(this.dir);
		} catch (error) {
			if (isMissingFileError(error)) return live;
			throw error;
		}
		const nowMs = this.now();
		for (const name of names) {
			if (!name.endsWith(ENTRY_SUFFIX)) continue;
			const path = join(this.dir, name);
			const entry = readProviderAdmissionRecord(path);
			if (entry === undefined) continue;
			if (!isEntry(entry)) {
				rmSync(path, { force: true });
				continue;
			}
			const heartbeatMs = Date.parse(entry.heartbeatAt);
			const abandoned =
				(entry.pid !== this.pid && !this.isAlive(entry.pid)) ||
				!Number.isFinite(heartbeatMs) ||
				nowMs - heartbeatMs > this.staleMs;
			if (abandoned) {
				harnessLog.debug("provider", "a stale provider hold was pruned", () => ({
					provider: entry.provider,
					pid: entry.pid,
					ageMs: Number.isFinite(heartbeatMs) ? nowMs - heartbeatMs : undefined,
				}));
				rmSync(path, { force: true });
				continue;
			}
			live.push(entry);
		}
		return live.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
	}
}
