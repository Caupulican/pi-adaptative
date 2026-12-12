/**
 * Durable Steering Certificate Store.
 * Implements S1A-002..S1A-007, S1A-170, PH-020..PH-028.
 */

import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { isWorkerSession } from "../session-role.ts";
import { isMissingFileError, withFileLock, writeFileAtomic } from "../util/atomic-file.ts";
import { canonicalJson } from "./canonical.ts";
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
const CERTIFICATE_WRITE_DELAY_MS = 20;

function certificateMap(text: string): Map<string, SteeringCertificate> {
	const parsed: unknown = JSON.parse(text);
	return new Map(
		Array.isArray(parsed) ? parsed.filter(isValidCertificateRecord).map((cert) => [cert.certificate_id, cert]) : [],
	);
}

function evictBeyondBound(certificates: Map<string, SteeringCertificate>): void {
	while (certificates.size > MAX_RETAINED_CERTIFICATES) {
		certificates.delete(certificates.keys().next().value!);
	}
}

interface CertificateBatch {
	certificates: Map<string, SteeringCertificate>;
	completion: ReturnType<typeof Promise.withResolvers<void>>;
}

export class SteeringCertificateStore {
	private certificatesById = new Map<string, SteeringCertificate>();
	readonly persistentPath?: string;
	private readonly readOnly: boolean;
	private loaded = false;
	private closed = false;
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
			this.certificatesById = certificateMap(readFileSync(this.persistentPath, "utf8"));
			evictBeyondBound(this.certificatesById);
		} catch (error) {
			if (!isMissingFileError(error))
				throw new SteeringCertificateStoreError("Failed to read steering certificates", error);
		}
		this.loaded = true;
	}

	private async saveBatch(path: string, certificates: ReadonlyMap<string, SteeringCertificate>): Promise<void> {
		try {
			await withFileLock(path, async () => {
				let merged: Map<string, SteeringCertificate>;
				try {
					merged = certificateMap(await readFile(path, "utf8"));
				} catch (error) {
					if (!isMissingFileError(error) && !(error instanceof SyntaxError)) throw error;
					merged = new Map();
				}
				for (const [id, cert] of certificates) merged.set(id, cert);
				evictBeyondBound(merged);
				await writeFileAtomic(path, canonicalJson([...merged.values()]));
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
		this.ensureLoaded();
		return this.certificatesById.get(certificateId);
	}

	listForObjective(objectiveId: string): readonly SteeringCertificate[] {
		this.ensureLoaded();
		const results: SteeringCertificate[] = [];
		for (const cert of this.certificatesById.values()) {
			if (cert.objective_id === objectiveId) {
				results.push(cert);
			}
		}
		return results;
	}

	/** Reuse a verdict only for the scope, evidence and confidence floor that earned it. */
	findCurrent(query: CertificateLookupQuery): SteeringCertificate | undefined {
		this.ensureLoaded();
		const { request } = query;
		for (const cert of this.certificatesById.values()) {
			if (cert.objective_id !== query.objectiveId || cert.checkpoint_id !== request.checkpointId) continue;
			if ((cert.task_id ?? null) !== (request.taskId ?? null)) continue;
			if ((cert.work_unit_id ?? null) !== (request.workUnitId ?? null)) continue;
			if (cert.consequence !== query.consequence) continue;
			if (cert.state_digest !== query.stateDigest || cert.evidence_revision !== query.evidenceRevision) continue;
			if (cert.policy.digest !== query.policyDigest || cert.question_pack.digest !== query.programDigest) continue;
			if (cert.engine.provider !== query.provider || cert.engine.model !== query.model) continue;
			if (!isDeepStrictEqual(cert.parent_certificate_ids ?? [], request.parentCertificateIds ?? [])) continue;
			return cert;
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
		this.certificatesById.clear();
	}
}
