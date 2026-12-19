import { type BigIntStats, readFileSync, statSync } from "node:fs";
import { arch, cpus, platform, totalmem } from "node:os";
import { resolve } from "node:path";
import { harnessLog } from "../../kernel/harness-log.ts";
import { withFileLock, withFileLockSync, writeFileAtomic, writeFileAtomicSync } from "../util/atomic-file.ts";
import { deepFreeze } from "../util/deep-freeze.ts";
import { isMissingPathError } from "../util/filesystem-errors.ts";
import { isNonNegativeFinite, isPlainRecord, isPositiveSafeInteger } from "../util/value-guards.ts";

export interface HostFingerprint {
	id: string;
	cpu: string;
	cores: number;
	totalMemGb: number;
}

function cpuSlug(cpu: string): string {
	return cpu
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
}

/** Total RAM rounded up to a power-of-two GB, so rounding at a boundary never splits one machine. */
function memoryBucketGb(totalMemGb: number): number {
	return totalMemGb <= 1 ? 1 : 2 ** Math.ceil(Math.log2(totalMemGb));
}

/**
 * The host id is built from properties that do not change while the machine stays the same: CPU model,
 * platform, architecture and the RAM bucket. Neither the available core count (a container or a VM
 * limit changes it) nor free memory is part of it, so the learned rows keyed by it are not orphaned
 * when the machine is seen with a different core allotment.
 */
export function currentHostFingerprint(): HostFingerprint {
	const cpuList = cpus();
	const cpu = (cpuList[0]?.model ?? "unknown-cpu").trim();
	const cores = Math.max(1, cpuList.length);
	const totalMemGb = Math.round(totalmem() / 1024 ** 3);
	const id = `${cpuSlug(cpu)}-${platform()}-${arch()}-${memoryBucketGb(totalMemGb)}g`;
	return { id, cpu, cores, totalMemGb };
}

let cachedDefaultHostFingerprint: HostFingerprint | undefined;

function defaultHostFingerprint(): HostFingerprint {
	cachedDefaultHostFingerprint ??= currentHostFingerprint();
	return cachedDefaultHostFingerprint;
}

const MAX_SHARED_CACHE_KEYS = 64;
const MAX_SHARED_ENTRIES_PER_KEY = 4;
const COARSE_MTIME_GUARD_MS = 15;

interface SharedParsedEntry<THostData = unknown> {
	readonly parseHost: (value: unknown, hostId: string) => THostData | undefined;
	readonly foldLegacyHosts: HostStateStoreOptions<THostData>["foldLegacyHosts"];
	readonly statKey: string;
	readonly text: string;
	readonly file: HostStateFile<THostData>;
	readonly writtenAtomically: boolean;
	readonly unpersistedFold: { hosts: number; rows: number } | undefined;
}

const sharedParsedCache = new Map<string, SharedParsedEntry[]>();

function hostFileStatKey(stat: BigIntStats): string {
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** An id of the earlier shape, `<cpu>-<cores>c-<gb>g`, that names `host`'s machine but not its current id. */
const LEGACY_HOST_ID_PATTERN = /^(.*)-(\d+)c-(\d+)g$/;

/**
 * @deprecated Matches a host id of the earlier shape; remove when no host-state file keeps an id of that shape (the next locked write rewrites it).
 */
export function isLegacyHostIdOf(host: HostFingerprint, candidateId: string): boolean {
	if (candidateId === host.id) return false;
	const match = LEGACY_HOST_ID_PATTERN.exec(candidateId);
	if (!match) return false;
	return match[1] === cpuSlug(host.cpu) && memoryBucketGb(Number(match[3])) === memoryBucketGb(host.totalMemGb);
}

export function isHostFingerprint(value: unknown): value is HostFingerprint {
	return (
		isPlainRecord(value) &&
		typeof value.id === "string" &&
		value.id.length > 0 &&
		typeof value.cpu === "string" &&
		isPositiveSafeInteger(value.cores) &&
		isNonNegativeFinite(value.totalMemGb)
	);
}

interface HostStateFile<THostData> {
	version: number;
	hosts: Record<string, THostData>;
}

/** The record backed by more samples, the later one on a tie. */
export function foldKeyedByLargerSample<T>(
	maps: ReadonlyArray<Record<string, T>>,
	samples: (record: T) => number,
	timestamp: (record: T) => string,
): Record<string, T> {
	const folded: Record<string, T> = Object.create(null);
	for (const records of maps) {
		for (const [key, record] of Object.entries(records)) {
			const current = folded[key];
			if (
				!current ||
				samples(record) > samples(current) ||
				(samples(record) === samples(current) && Date.parse(timestamp(record)) > Date.parse(timestamp(current)))
			)
				folded[key] = record;
		}
	}
	return folded;
}

export function encodeHostState<T>(file: HostStateFile<T>): string {
	return `${JSON.stringify(file)}\n`;
}

export interface HostStateMutation<TResult> {
	result: TResult;
	changed: boolean;
}

export interface HostStateWriteBehindOptions {
	/** Idle time after the last mutation before pending mutations are flushed (default 250ms). */
	debounceMs?: number;
	/** Pending mutations that force a flush regardless of idleness (default 64). */
	maxPending?: number;
}

export interface HostStateStoreOptions<THostData> {
	filePath: string;
	version: number;
	fingerprint?: () => HostFingerprint;
	readOnly?: boolean;
	parseHost(value: unknown, hostId: string): THostData | undefined;
	/**
	 * Fold the rows stored under earlier host ids of this machine into one row for the current id. Called
	 * when a file holds no row for the current id but at least one legacy-id row (see
	 * {@link isLegacyHostIdOf}); the result is persisted by the next locked write, which prunes those
	 * legacy-id rows once the current id is written. Per key, the entry backed by the larger sample
	 * count wins, never a sum, so a second fold of the same rows cannot double-count. Without it,
	 * legacy rows are only readable by id.
	 */
	foldLegacyHosts?(legacy: readonly THostData[], host: HostFingerprint): { data: THostData; rows: number };
	/** Optional cross-host retention invoked before persisting to bound host-keyed state files. */
	pruneHosts?(hosts: Readonly<Record<string, THostData>>, currentHostId: string): Record<string, THostData>;
	/**
	 * Apply mutations in memory immediately and persist them in batches (see
	 * {@link HostStateStore.flush}) instead of one durable transaction per mutation. For stores
	 * mutated on every tool call whose contents are advisory statistics; readers in this process see
	 * every mutation at once, other processes see them at the next flush.
	 */
	writeBehind?: HostStateWriteBehindOptions;
}

const DEFAULT_WRITE_BEHIND_DEBOUNCE_MS = 250;
const DEFAULT_WRITE_BEHIND_MAX_PENDING = 64;

/** Every pending-write flush a process exit must run for owners that did not get to close. */
const exitFlushes = new Set<() => void>();
let exitFlushInstalled = false;

/** Run `flush` at process exit until the returned unregister is called. Synchronous flushes only. */
export function registerProcessExitFlush(flush: () => void): () => void {
	exitFlushes.add(flush);
	if (!exitFlushInstalled) {
		exitFlushInstalled = true;
		process.on("exit", () => {
			for (const pending of exitFlushes) {
				try {
					pending();
				} catch {
					// Exit is not the place to fail; the durable file keeps its last flushed state.
				}
			}
		});
	}
	return () => {
		exitFlushes.delete(flush);
	};
}

/** Shared lock-safe, atomic substrate for versioned state partitioned by host fingerprint. */
export class HostStateStore<THostData> {
	private readonly filePath: string;
	private readonly version: number;
	private readonly fingerprint: () => HostFingerprint;
	private readonly readOnly: boolean;
	private readonly parseHost: (value: unknown, hostId: string) => THostData | undefined;
	private readonly foldLegacyHosts: HostStateStoreOptions<THostData>["foldLegacyHosts"];
	private readonly pruneHosts: HostStateStoreOptions<THostData>["pruneHosts"];
	/** A fold the latest parse computed that no write has persisted yet; reported once, when it is written. */
	private unpersistedFold: { hosts: number; rows: number } | undefined;
	/**
	 * The host this process runs on does not change while it runs, but `currentHostFingerprint`
	 * asks the OS for its CPU list every time -- measured at 4% of host CPU across a 1,500-turn
	 * session, because every tool call resolves the host two or three times. Resolved once.
	 */
	private resolvedHost: HostFingerprint | undefined;
	/**
	 * The file text this instance last parsed or wrote, with the state it stands for. Every read
	 * re-parses the whole file and every reader re-validates every host record; a tool-performance
	 * file re-encodes up to a thousand observations per parse. Nearly every read follows this
	 * instance's own write, so the file text is compared to the text last seen and the parse is
	 * skipped when they are identical. Exact text comparison, so another process writing the same
	 * host file is always parsed fresh. The cached tree is deep-frozen and shared with readers;
	 * mutators work on a structured clone of it, and a mutation ends with the clone frozen and cached
	 * as what was written.
	 */
	private parsed: SharedParsedEntry<THostData> | undefined;
	private cacheKey: string | undefined;
	private readonly writeBehind: Required<HostStateWriteBehindOptions> | undefined;
	/**
	 * Write-behind state. `working` is the mutable tree every pending mutation has been applied to
	 * -- what this process reads while mutations are pending -- and `pending` is the replay log of
	 * those mutations, in order, so a flush can re-apply them onto a file another process changed in
	 * the meantime. Persisting the batch is therefore exactly equivalent to having run each
	 * mutation as its own transaction after that other process's writes.
	 */
	private working: HostStateFile<THostData> | undefined;
	/** Disk snapshot from which working was cloned; a failed flush must not advance it. */
	private workingBaseText: string | undefined;
	private pending: Array<(file: HostStateFile<THostData>) => HostStateMutation<unknown>> = [];
	private flushTimer: NodeJS.Timeout | undefined;
	private inFlightFlush: Promise<void> | undefined;
	private syncFlushRequested = false;
	private closed = false;
	private unregisterExitFlush: (() => void) | undefined;

	constructor(options: HostStateStoreOptions<THostData>) {
		this.filePath = options.filePath;
		this.version = options.version;
		this.fingerprint = options.fingerprint ?? defaultHostFingerprint;
		this.readOnly = options.readOnly ?? false;
		this.parseHost = options.parseHost;
		this.foldLegacyHosts = options.foldLegacyHosts;
		this.pruneHosts = options.pruneHosts;
		this.writeBehind =
			options.writeBehind && !this.readOnly
				? {
						debounceMs: options.writeBehind.debounceMs ?? DEFAULT_WRITE_BEHIND_DEBOUNCE_MS,
						maxPending: options.writeBehind.maxPending ?? DEFAULT_WRITE_BEHIND_MAX_PENDING,
					}
				: undefined;
		if (this.writeBehind) this.unregisterExitFlush = registerProcessExitFlush(() => this.flush());
	}

	private currentHost(): HostFingerprint {
		this.resolvedHost ??= this.fingerprint();
		return this.resolvedHost;
	}

	getHost(hostId = this.currentHost().id): THostData | undefined {
		return this.readableState().hosts[hostId];
	}

	getAllHosts(): THostData[] {
		return Object.values(this.readableState().hosts);
	}

	private readableState(): HostStateFile<THostData> {
		return this.working ?? (this.pending.length > 0 ? this.ensureWorkingState() : this.load());
	}

	private ensureWorkingState(): HostStateFile<THostData> {
		if (!this.working) {
			// Rejection must not make an admitted batch depend on another disk read. Its
			// original snapshot remains authoritative for local reads until flush rebases it.
			const replaying = this.pending.length > 0;
			const current = replaying
				? this.workingBaseText === undefined
					? { version: this.version, hosts: {} }
					: this.parseFile(this.workingBaseText)
				: this.load("mutation");
			const baseText = replaying ? this.workingBaseText : this.parsed?.text;
			this.working = this.replayPending(current);
			this.workingBaseText = baseText;
		}
		return this.working;
	}

	private discardWorkingState(): void {
		this.working = undefined;
		if (this.pending.length === 0) this.workingBaseText = undefined;
	}

	private getCacheKey(): string {
		if (!this.cacheKey) {
			const resolved = resolve(this.filePath);
			const normalized = process.platform === "win32" ? resolved.toLowerCase() : resolved;
			this.cacheKey = `${normalized}\0${this.version}\0${this.currentHost().id}`;
		}
		return this.cacheKey;
	}

	private getCachedEntry(): SharedParsedEntry<THostData> | undefined {
		const key = this.getCacheKey();
		const bucket = sharedParsedCache.get(key);
		if (bucket) {
			const index = bucket.findIndex(
				(item) => item.parseHost === this.parseHost && item.foldLegacyHosts === this.foldLegacyHosts,
			);
			if (index >= 0) {
				sharedParsedCache.delete(key);
				sharedParsedCache.set(key, bucket);
				return bucket[index] as SharedParsedEntry<THostData>;
			}
		}
		return this.parsed;
	}

	private storeCachedEntry(entry: SharedParsedEntry<THostData>): void {
		this.parsed = entry;
		this.unpersistedFold = entry.unpersistedFold;
		const key = this.getCacheKey();
		const bucket = sharedParsedCache.get(key);
		if (bucket) {
			sharedParsedCache.delete(key);
			const index = bucket.findIndex(
				(item) => item.parseHost === entry.parseHost && item.foldLegacyHosts === entry.foldLegacyHosts,
			);
			if (index >= 0) bucket.splice(index, 1);
			bucket.push(entry);
			if (bucket.length > MAX_SHARED_ENTRIES_PER_KEY) bucket.shift();
			sharedParsedCache.set(key, bucket);
			return;
		}
		if (sharedParsedCache.size >= MAX_SHARED_CACHE_KEYS) {
			const oldest = sharedParsedCache.keys().next().value;
			if (oldest !== undefined) sharedParsedCache.delete(oldest);
		}
		sharedParsedCache.set(key, [entry]);
	}

	private evictCachedEntry(): void {
		this.parsed = undefined;
		this.unpersistedFold = undefined;
		const key = this.getCacheKey();
		const bucket = sharedParsedCache.get(key);
		if (!bucket) return;
		const index = bucket.findIndex(
			(item) => item.parseHost === this.parseHost && item.foldLegacyHosts === this.foldLegacyHosts,
		);
		if (index < 0) return;
		bucket.splice(index, 1);
		if (bucket.length === 0) sharedParsedCache.delete(key);
	}

	private replayPending(
		file: HostStateFile<THostData>,
		mutations: readonly ((file: HostStateFile<THostData>) => HostStateMutation<unknown>)[] = this.pending,
	): HostStateFile<THostData> {
		const next = structuredClone(file);
		for (const apply of mutations) apply(next);
		return next;
	}

	mutateCurrentHost<TResult>(
		create: (host: HostFingerprint) => THostData,
		mutate: (data: THostData, host: HostFingerprint) => HostStateMutation<TResult>,
	): TResult {
		const host = this.currentHost();
		const apply = (file: HostStateFile<THostData>) => {
			const data = file.hosts[host.id] ?? create(host);
			file.hosts[host.id] = data;
			return mutate(data, host);
		};
		if (this.writeBehind && !this.closed) {
			// A failed cap-triggered flush retains its batch. Do not grow that replay log or
			// mutate its working tree again until the already-admitted batch can be persisted.
			if (this.pending.length >= this.writeBehind.maxPending) this.flush();
			// Successful admissions share one batch clone. A failed callback invalidates it;
			// the next read or admission rebuilds from durable state plus accepted mutations.
			const working = this.ensureWorkingState();
			let mutation: HostStateMutation<TResult>;
			try {
				mutation = apply(working);
			} catch (error) {
				this.discardWorkingState();
				throw error;
			}
			if (!mutation.changed) {
				this.discardWorkingState();
				return mutation.result;
			}
			this.pending.push(apply);
			if (this.pending.length >= this.writeBehind.maxPending) this.flush();
			else this.scheduleFlush();
			return mutation.result;
		}
		const execute = (): TResult => {
			// A clone, so a mutator that throws halfway leaves the cached tree exactly as persisted.
			const file = structuredClone(this.load(this.readOnly ? "read" : "mutation"));
			const mutation = apply(file);
			if (mutation.changed && !this.readOnly) {
				this.persistFile(file, host.id);
			}
			return mutation.result;
		};
		return this.readOnly ? execute() : withFileLockSync(this.filePath, execute);
	}

	private preparePersistFile(
		file: HostStateFile<THostData>,
		currentHostId: string,
	): { bounded: HostStateFile<THostData>; text: string } {
		let hosts = file.hosts;
		if (this.foldLegacyHosts && hosts[currentHostId] !== undefined) {
			const host = this.currentHost();
			const legacyKeys = Object.keys(hosts).filter((id) => isLegacyHostIdOf(host, id));
			if (legacyKeys.length > 0) {
				hosts = { ...hosts };
				for (const key of legacyKeys) delete hosts[key];
			}
		}
		const prunedHosts = this.pruneHosts ? this.pruneHosts(hosts, currentHostId) : hosts;
		const bounded = prunedHosts === file.hosts ? file : { ...file, hosts: prunedHosts };
		return { bounded, text: encodeHostState(bounded) };
	}

	private recordPersistedFile(bounded: HostStateFile<THostData>, text: string): void {
		let statKey = "";
		try {
			statKey = hostFileStatKey(statSync(this.filePath, { bigint: true }));
		} catch {
			// Leave statKey empty if the file disappeared immediately after rename.
		}
		this.reportPersistedFold();
		this.storeCachedEntry({
			parseHost: this.parseHost,
			foldLegacyHosts: this.foldLegacyHosts,
			statKey,
			text,
			file: deepFreeze(bounded),
			writtenAtomically: statKey !== "",
			unpersistedFold: undefined,
		});
	}

	private persistFile(file: HostStateFile<THostData>, currentHostId: string): void {
		const { bounded, text } = this.preparePersistFile(file, currentHostId);
		writeFileAtomicSync(this.filePath, text);
		this.recordPersistedFile(bounded, text);
	}

	/**
	 * Persist every pending write-behind mutation in ONE transaction. Under the lock the file is
	 * re-read: unchanged since this store last saw it, the working tree is what would have been
	 * written by the individual transactions and is written as-is; changed by another process, the
	 * pending mutations are replayed in order onto the fresh state, which is what the individual
	 * transactions would have produced had they run after that process's writes. No-op when nothing
	 * is pending. Synchronous, so it is safe from an `exit` handler.
	 */
	flush(): void {
		if (this.flushTimer) {
			clearTimeout(this.flushTimer);
			this.flushTimer = undefined;
		}
		if (this.inFlightFlush) {
			this.syncFlushRequested = true;
			return;
		}
		if (this.pending.length === 0) {
			this.discardWorkingState();
			return;
		}
		const working = this.working;
		const host = this.currentHost();
		// Pending state is cleared only after the write succeeded; a failed flush keeps every
		// mutation queued for the next attempt. Synchronous throughout, so nothing interleaves.
		withFileLockSync(this.filePath, () => {
			const current = this.load("mutation");
			const next = working && this.parsed?.text === this.workingBaseText ? working : this.replayPending(current);
			this.persistFile(next, host.id);
		});
		this.pending = [];
		this.discardWorkingState();
	}

	/** Flush pending mutations and stop batching; later mutations persist one transaction each. */
	close(): void {
		// A failed close retains batching and its exit hook until the batch is durable.
		this.flush();
		this.closed = true;
		if (!this.inFlightFlush) {
			this.unregisterExitFlush?.();
			this.unregisterExitFlush = undefined;
		}
	}

	private scheduleFlush(): void {
		if (!this.writeBehind || this.flushTimer || this.inFlightFlush) return;
		this.flushTimer = setTimeout(() => {
			this.flushTimer = undefined;
			this.startAsyncFlush();
		}, this.writeBehind.debounceMs);
		this.flushTimer.unref?.();
	}

	private startAsyncFlush(): void {
		if (this.inFlightFlush || this.pending.length === 0) return;
		const host = this.currentHost();
		let succeeded = false;
		const task = withFileLock(this.filePath, async () => {
			if (this.pending.length === 0) return;
			const batchCount = this.pending.length;
			const batch = this.pending.slice(0, batchCount);
			const current = this.load("mutation");
			const next =
				this.working && this.parsed?.text === this.workingBaseText
					? structuredClone(this.working)
					: this.replayPending(current, batch);
			const { bounded, text } = this.preparePersistFile(next, host.id);
			await writeFileAtomic(this.filePath, text);
			this.recordPersistedFile(bounded, text);
			this.pending.splice(0, batchCount);
			if (this.pending.length === 0) {
				this.discardWorkingState();
			} else {
				// Mutations arrived while writeFileAtomic was in flight; rebase onto the persisted text.
				this.workingBaseText = text;
				this.working = undefined;
			}
			succeeded = true;
		})
			.catch(() => {
				// A failed batch flush keeps its mutations pending for the next flush.
			})
			.finally(() => {
				if (this.inFlightFlush === task) this.inFlightFlush = undefined;
				if (this.syncFlushRequested) {
					this.syncFlushRequested = false;
					if (this.pending.length > 0) {
						try {
							this.flush();
						} catch {
							// Keep remaining pending mutations queued.
						}
					}
				} else if (succeeded && this.pending.length > 0 && !this.closed) {
					this.scheduleFlush();
				}
				if (this.closed && this.pending.length === 0) {
					this.unregisterExitFlush?.();
					this.unregisterExitFlush = undefined;
				}
			});
		this.inFlightFlush = task;
	}

	private load(access: "read" | "mutation" = "read"): HostStateFile<THostData> {
		let stat: BigIntStats;
		try {
			stat = statSync(this.filePath, { bigint: true });
		} catch (error) {
			// Advisory reads may fall back, but a write must not treat unreadable state as absent.
			if (access === "mutation" && !isMissingPathError(error)) throw error;
			this.evictCachedEntry();
			return { version: this.version, hosts: {} };
		}
		const statKey = hostFileStatKey(stat);
		const cached = this.getCachedEntry();
		if (
			cached &&
			cached.statKey === statKey &&
			(cached.writtenAtomically || Date.now() - Number(stat.mtimeNs / 1_000_000n) > COARSE_MTIME_GUARD_MS)
		) {
			this.parsed = cached;
			this.unpersistedFold = cached.unpersistedFold;
			return cached.file;
		}
		let text: string;
		try {
			text = readFileSync(this.filePath, "utf-8");
		} catch (error) {
			// Advisory reads may fall back, but a write must not treat unreadable state as absent.
			if (access === "mutation" && !isMissingPathError(error)) throw error;
			this.evictCachedEntry();
			return { version: this.version, hosts: {} };
		}
		let postStatKey = "";
		try {
			postStatKey = hostFileStatKey(statSync(this.filePath, { bigint: true }));
		} catch {
			// Leave statKey empty so the next load re-validates via readFileSync.
		}
		const stableStatKey = postStatKey === statKey ? statKey : "";
		if (cached && cached.text === text) {
			const refreshed: SharedParsedEntry<THostData> = {
				...cached,
				statKey: stableStatKey,
				writtenAtomically: false,
			};
			this.storeCachedEntry(refreshed);
			return refreshed.file;
		}
		const file = deepFreeze(this.parseFile(text));
		this.storeCachedEntry({
			parseHost: this.parseHost,
			foldLegacyHosts: this.foldLegacyHosts,
			statKey: stableStatKey,
			text,
			file,
			writtenAtomically: false,
			unpersistedFold: this.unpersistedFold,
		});
		return file;
	}

	private reportPersistedFold(): void {
		const fold = this.unpersistedFold;
		if (!fold) return;
		this.unpersistedFold = undefined;
		harnessLog.info("models", "folded learned host state of earlier host ids into the current host id", fold);
	}

	/**
	 * The current host's row is built from the legacy rows of the same machine when the file has none.
	 * Done at parse time so every reader, the locked mutation that persists it and a write-behind replay see
	 * one state; the next locked write persists the folded row and prunes those legacy rows.
	 */
	private withLegacyFold(file: HostStateFile<THostData>): HostStateFile<THostData> {
		this.unpersistedFold = undefined;
		if (!this.foldLegacyHosts) return file;
		const host = this.currentHost();
		if (file.hosts[host.id] !== undefined) return file;
		const legacy = Object.entries(file.hosts).filter(([hostId]) => isLegacyHostIdOf(host, hostId));
		if (legacy.length === 0) return file;
		const folded = this.foldLegacyHosts(
			legacy.map(([, data]) => data),
			host,
		);
		file.hosts[host.id] = folded.data;
		this.unpersistedFold = { hosts: legacy.length, rows: folded.rows };
		return file;
	}

	private parseFile(text: string): HostStateFile<THostData> {
		return this.withLegacyFold(this.parseRawFile(text));
	}

	private parseRawFile(text: string): HostStateFile<THostData> {
		try {
			const parsed: unknown = JSON.parse(text);
			if (!isPlainRecord(parsed) || parsed.version !== this.version || !isPlainRecord(parsed.hosts)) {
				return { version: this.version, hosts: {} };
			}
			const hosts: Record<string, THostData> = {};
			for (const [hostId, value] of Object.entries(parsed.hosts)) {
				const host = this.parseHost(value, hostId);
				if (host !== undefined) hosts[hostId] = host;
			}
			return { version: this.version, hosts };
		} catch {
			return { version: this.version, hosts: {} };
		}
	}
}
