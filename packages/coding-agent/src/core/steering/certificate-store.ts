/**
 * Durable Steering Certificate Store.
 * Implements S1A-002..S1A-007, S1A-170, PH-020..PH-028.
 */

import { readFileSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { isWorkerSession } from "../../kernel/boundary-ports.ts";
import { isMissingFileError, withFileLock, writeFileAtomic } from "../util/atomic-file.ts";
import type { CertificateLookupQuery, SteeringCertificate } from "./types.ts";

export class SteeringCertificateStoreError extends Error {
	constructor(message: string, cause?: unknown) {
		super(message, { cause });
		this.name = "SteeringCertificateStoreError";
	}
}

export function isValidCertificateRecord(item: unknown): item is SteeringCertificate {
	if (!item || typeof item !== "object") return false;
	const c = item as Record<string, unknown>;
	return (
		typeof c.certificate_id === "string" &&
		(c.evaluation_id === undefined || typeof c.evaluation_id === "string") &&
		typeof c.objective_id === "string" &&
		typeof c.checkpoint_id === "string" &&
		typeof c.state_digest === "string" &&
		typeof c.evidence_revision === "number" &&
		c.answers !== null &&
		typeof c.answers === "object" &&
		typeof c.directive === "string" &&
		c.policy !== null &&
		typeof c.policy === "object" &&
		c.question_pack !== null &&
		typeof c.question_pack === "object" &&
		c.engine !== null &&
		typeof c.engine === "object"
	);
}

/** Bound the persisted judgment cache. An evicted judgment is evaluated again. */
export const MAX_RETAINED_CERTIFICATES = 512;
export const EPHEMERAL_STEERING_CHECKPOINTS: ReadonlySet<string> = new Set(["JEV-WORKER-SUPERVISION"]);
export const MAX_EPHEMERAL_CERTIFICATES = 64;
/** Bounded in-memory L1 LRU cache sitting ahead of the durable steering certificate store. */
export const STEERING_L1_CACHE_MAX_ENTRIES = 256;
export const STEERING_L1_CACHE_TTL_MS = 10 * 60 * 1000;
const CERTIFICATE_WRITE_DELAY_MS = 20;

interface L1CacheEntry {
	readonly certificate: SteeringCertificate;
	readonly insertedAtMs: number;
}

function l1CacheKey(checkpointId: string, programDigest: string, stateDigest: string): string {
	return `${checkpointId}\0${programDigest}\0${stateDigest}`;
}

/**
 * Bounded LRU cache (default 256 entries, 10-minute TTL) keyed by `(checkpointId, programDigest, stateDigest)`.
 * Still validates the full `CertificateLookupQuery` binding before returning a hit so scope never leaks.
 */
export class SteeringL1Cache {
	private readonly entries = new Map<string, L1CacheEntry>();
	private readonly maxEntries: number;
	private readonly ttlMs: number;
	private readonly now: () => number;

	constructor(
		maxEntries: number = STEERING_L1_CACHE_MAX_ENTRIES,
		ttlMs: number = STEERING_L1_CACHE_TTL_MS,
		now: () => number = Date.now,
	) {
		this.maxEntries = maxEntries;
		this.ttlMs = ttlMs;
		this.now = now;
	}

	get(query: CertificateLookupQuery): SteeringCertificate | undefined {
		const key = l1CacheKey(query.request.checkpointId, query.programDigest, query.stateDigest);
		const entry = this.entries.get(key);
		if (!entry) return undefined;
		if (this.now() - entry.insertedAtMs >= this.ttlMs) {
			this.entries.delete(key);
			return undefined;
		}
		if (!matchesCertificateQuery(entry.certificate, query)) return undefined;
		this.entries.delete(key);
		this.entries.set(key, entry);
		return entry.certificate;
	}

	set(checkpointId: string, programDigest: string, stateDigest: string, certificate: SteeringCertificate): void {
		const key = l1CacheKey(checkpointId, programDigest, stateDigest);
		this.entries.delete(key);
		this.entries.set(key, { certificate, insertedAtMs: this.now() });
		while (this.entries.size > this.maxEntries) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}

	get size(): number {
		return this.entries.size;
	}

	clear(): void {
		this.entries.clear();
	}
}

function isEphemeralCheckpoint(checkpointId: string): boolean {
	return EPHEMERAL_STEERING_CHECKPOINTS.has(checkpointId);
}

function fileSignature(stats: { mtimeMs: number; size: number }): string {
	return `${stats.mtimeMs}:${stats.size}`;
}

function certificateMap(text: string): Map<string, SteeringCertificate> {
	const parsed: unknown = JSON.parse(text);
	return new Map(
		Array.isArray(parsed)
			? parsed
					.filter(
						(item): item is SteeringCertificate =>
							isValidCertificateRecord(item) && !isEphemeralCheckpoint(item.checkpoint_id),
					)
					.map((cert) => [cert.certificate_id, cert])
			: [],
	);
}

function evictBeyondBound(certificates: Map<string, SteeringCertificate>, limit = MAX_RETAINED_CERTIFICATES): void {
	while (certificates.size > limit) {
		certificates.delete(certificates.keys().next().value!);
	}
}

function matchesCertificateQuery(cert: SteeringCertificate, query: CertificateLookupQuery): boolean {
	const { request } = query;
	if (cert.objective_id !== query.objectiveId || cert.checkpoint_id !== request.checkpointId) return false;
	if ((cert.task_id ?? null) !== (request.taskId ?? null)) return false;
	if ((cert.work_unit_id ?? null) !== (request.workUnitId ?? null)) return false;
	if (cert.consequence !== query.consequence) return false;
	if (cert.state_digest !== query.stateDigest || cert.evidence_revision !== query.evidenceRevision) return false;
	if (cert.policy.digest !== query.policyDigest || cert.question_pack.digest !== query.programDigest) return false;
	if (cert.engine.provider !== query.provider || cert.engine.model !== query.model) return false;
	return isDeepStrictEqual(cert.parent_certificate_ids ?? [], request.parentCertificateIds ?? []);
}

interface CertificateBatch {
	certificates: Map<string, SteeringCertificate>;
	completion: ReturnType<typeof Promise.withResolvers<void>>;
}

export class SteeringCertificateStore {
	private certificatesById = new Map<string, SteeringCertificate>();
	private readonly ephemeralById = new Map<string, SteeringCertificate>();
	readonly persistentPath?: string;
	private readonly readOnly: boolean;
	private loaded = false;
	private closed = false;
	private lastDiskSignature?: string;
	private pending?: CertificateBatch;
	private timer?: ReturnType<typeof setTimeout>;
	private writing = Promise.resolve();

	constructor(persistentPath?: string, options?: { readOnly?: boolean }) {
		this.persistentPath = persistentPath;
		this.readOnly = options?.readOnly ?? isWorkerSession();
	}

	hasDurableBackend(): boolean {
		return Boolean(this.persistentPath);
	}

	private ensureLoaded(): void {
		if (this.loaded || !this.persistentPath) return;
		try {
			this.lastDiskSignature = fileSignature(statSync(this.persistentPath));
			this.certificatesById = certificateMap(readFileSync(this.persistentPath, "utf8"));
			evictBeyondBound(this.certificatesById);
		} catch (error) {
			this.lastDiskSignature = undefined;
			if (!isMissingFileError(error))
				throw new SteeringCertificateStoreError("Failed to read steering certificates", error);
		}
		this.loaded = true;
	}

	private async saveBatch(path: string, certificates: ReadonlyMap<string, SteeringCertificate>): Promise<void> {
		try {
			await withFileLock(path, async () => {
				let merged: Map<string, SteeringCertificate> | undefined;
				try {
					const diskSignature = fileSignature(await stat(path));
					if (this.loaded && this.lastDiskSignature !== undefined && diskSignature === this.lastDiskSignature) {
						merged = new Map(this.certificatesById);
					} else {
						merged = certificateMap(await readFile(path, "utf8"));
					}
				} catch (error) {
					if (!isMissingFileError(error) && !(error instanceof SyntaxError)) throw error;
					merged = new Map();
				}
				for (const [id, cert] of certificates) {
					if (!isEphemeralCheckpoint(cert.checkpoint_id)) merged.set(id, cert);
				}
				evictBeyondBound(merged);
				await writeFileAtomic(path, JSON.stringify([...merged.values()]));
				try {
					this.lastDiskSignature = fileSignature(await stat(path));
				} catch {
					this.lastDiskSignature = undefined;
				}
				this.certificatesById = merged;
				this.loaded = true;
			});
		} catch (error) {
			throw new SteeringCertificateStoreError("Failed atomic persistence of steering certificates", error);
		}
	}

	/** Flush queued certificates. Awaiters observe the durable write of their own batch. */
	flush(): Promise<void> {
		clearTimeout(this.timer);
		this.timer = undefined;
		const batch = this.pending;
		if (!batch || !this.persistentPath) return this.writing.catch(() => undefined);
		this.pending = undefined;
		const path = this.persistentPath;
		this.writing = this.writing.catch(() => undefined).then(() => this.saveBatch(path, batch.certificates));
		void this.writing.then(batch.completion.resolve, batch.completion.reject);
		return this.writing;
	}

	dispose(): Promise<void> {
		this.closed = true;
		return this.flush();
	}

	async persist(cert: SteeringCertificate): Promise<SteeringCertificate> {
		if (this.closed) throw new SteeringCertificateStoreError("Steering certificate store is closed");
		if (!isValidCertificateRecord(cert)) {
			const certId = (cert as unknown as Record<string, unknown>)?.certificate_id ?? "unknown";
			throw new SteeringCertificateStoreError(`Cannot persist invalid certificate: ${certId}`);
		}
		if (isEphemeralCheckpoint(cert.checkpoint_id)) {
			this.ephemeralById.delete(cert.certificate_id);
			this.ephemeralById.set(cert.certificate_id, cert);
			evictBeyondBound(this.ephemeralById, MAX_EPHEMERAL_CERTIFICATES);
			return cert;
		}
		if (!this.persistentPath || this.readOnly) {
			this.ensureLoaded();
			this.certificatesById.set(cert.certificate_id, cert);
			evictBeyondBound(this.certificatesById);
		} else {
			this.pending ??= { certificates: new Map(), completion: Promise.withResolvers<void>() };
			const batch = this.pending;
			batch.certificates.set(cert.certificate_id, cert);
			const flush = () => {
				void this.flush().catch(() => undefined);
			};
			if (batch.certificates.size >= MAX_RETAINED_CERTIFICATES) flush();
			else this.timer ??= setTimeout(flush, CERTIFICATE_WRITE_DELAY_MS);
			await batch.completion.promise;
		}
		return cert;
	}

	get(certificateId: string): SteeringCertificate | undefined {
		const ephemeral = this.ephemeralById.get(certificateId);
		if (ephemeral) return ephemeral;
		this.ensureLoaded();
		return this.certificatesById.get(certificateId);
	}

	listForObjective(objectiveId: string): readonly SteeringCertificate[] {
		this.ensureLoaded();
		const results: SteeringCertificate[] = [];
		const seen = new Set<string>();
		for (const cert of this.ephemeralById.values()) {
			if (cert.objective_id === objectiveId) {
				results.push(cert);
				seen.add(cert.certificate_id);
			}
		}
		for (const cert of this.certificatesById.values()) {
			if (cert.objective_id === objectiveId && !seen.has(cert.certificate_id)) {
				results.push(cert);
			}
		}
		return results;
	}

	/** Reuse a verdict only for the scope, evidence and confidence floor that earned it. */
	findCurrent(query: CertificateLookupQuery): SteeringCertificate | undefined {
		for (const cert of this.ephemeralById.values()) {
			if (matchesCertificateQuery(cert, query)) return cert;
		}
		if (isEphemeralCheckpoint(query.request.checkpointId)) return undefined;
		this.ensureLoaded();
		for (const cert of this.certificatesById.values()) {
			if (matchesCertificateQuery(cert, query)) return cert;
		}
		return undefined;
	}

	/**
	 * Returns all certificates matching a checkpoint ID for an objective.
	 */
	findByCheckpoint(objectiveId: string, checkpointId: string): readonly SteeringCertificate[] {
		return this.listForObjective(objectiveId).filter((c) => c.checkpoint_id === checkpointId);
	}

	clear(): void {
		this.loaded = true;
		this.lastDiskSignature = undefined;
		this.ephemeralById.clear();
		this.certificatesById.clear();
	}
}
