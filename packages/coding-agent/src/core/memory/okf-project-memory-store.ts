import { promises as fs } from "node:fs";
import { join } from "node:path";
import { domainSha256, sha256Hex } from "../../kernel/utils/sha256.ts";
import { okfMemoryDir, okfProjectMemoryDir } from "../agent-paths.ts";
import { isPathWithinScope, safeRealpathSync } from "../autonomy/path-scope.ts";
import {
	formatOkfMemoryDocument,
	type OkfMemoryDocumentInput,
	type PiOkfType,
	validateOkfMemoryDocumentInput,
} from "../context/okf-memory.ts";
import { loadOkfMemoryBundle } from "../context/okf-memory-provider.ts";
import { getDirectoryResourceProfileInfo } from "../settings/settings-rules.ts";
import { ignoreMissing, withFileLock, writeFileAtomic } from "../util/atomic-file.ts";
import { readBoundedTextFile } from "../util/bounded-file.ts";
import { MemoryMutationAdmission } from "./memory-mutation-admission.ts";

const MAX_OKF_DOCUMENT_BYTES = 16_384;

export interface OkfProjectMemoryPutResult {
	created: boolean;
	digest: string;
	path: string;
}

export interface OkfProjectMemoryRemoveResult {
	removed: boolean;
}

/**
 * Durable storage owner for model-authored project OKF records. It owns project identity, bounds,
 * conflict policy, symlink containment, per-record locking, and atomic replacement. Existing
 * different content is never overwritten by an `add`; reflection must confront it explicitly.
 */
export class OkfProjectMemoryStore {
	readonly projectId: string;
	readonly projectRoot: string;
	private readonly agentDir: string;
	private readonly rootDir: string;
	private readonly projectDir: string;

	constructor(agentDir: string, cwd: string) {
		const identity = getDirectoryResourceProfileInfo(cwd, agentDir);
		this.agentDir = agentDir;
		this.rootDir = okfMemoryDir(agentDir);
		this.projectId = identity.hash;
		this.projectRoot = identity.root;
		this.projectDir = okfProjectMemoryDir(agentDir, identity.hash);
	}

	private mutate<T>(
		type: PiOkfType,
		title: string,
		admission: MemoryMutationAdmission,
		apply: (path: string, existing: string | undefined) => Promise<T>,
	): Promise<T> {
		const path = join(this.projectDir, `${domainSha256(type, title)}.okf.md`);
		if (!isPathWithinScope(path, this.projectDir)) throw new Error("OKF record escaped its project root.");
		this.assertContained(path);
		return withFileLock(path, async () => {
			admission.assertPending();
			this.assertContained(path);
			const existing = await readBoundedTextFile(path, MAX_OKF_DOCUMENT_BYTES, "OKF project record").catch(
				ignoreMissing,
			);
			return apply(path, existing);
		});
	}

	private assertContained(path: string): void {
		const canonicalAgentDir = safeRealpathSync(this.agentDir);
		const canonicalRootDir = safeRealpathSync(this.rootDir);
		const canonicalProjectDir = safeRealpathSync(this.projectDir);
		const canonicalPath = safeRealpathSync(path);
		if (!isPathWithinScope(canonicalRootDir, canonicalAgentDir)) {
			throw new Error("OKF memory root escapes the agent directory.");
		}
		if (!isPathWithinScope(canonicalProjectDir, canonicalRootDir)) {
			throw new Error("OKF project root escapes the OKF memory root.");
		}
		if (!isPathWithinScope(canonicalPath, canonicalProjectDir)) {
			throw new Error("OKF record escapes its project root.");
		}
	}

	async put(
		input: Omit<OkfMemoryDocumentInput, "projectId">,
		signal?: AbortSignal,
	): Promise<OkfProjectMemoryPutResult> {
		const admission = new MemoryMutationAdmission(signal);
		admission.assertPending();
		const errors = validateOkfMemoryDocumentInput(input, { projectOnly: true, requireEvidence: true });
		if (errors.length > 0) throw new Error(`Invalid OKF record: ${errors.join("; ")}`);
		const document = formatOkfMemoryDocument({ ...input, projectId: this.projectId });
		// Every published record must fit the bounded reread used for idempotency and audited removal.
		if (Buffer.byteLength(document) > MAX_OKF_DOCUMENT_BYTES)
			throw new Error("OKF project record exceeds its byte limit.");
		const documentDigest = sha256Hex(document);
		return this.mutate(input.type, input.title, admission, async (path, existing) => {
			if (existing !== undefined) {
				admission.assertPending();
				if (existing === document) return { created: false, digest: documentDigest, path };
				throw new Error("A different structured record already exists for this type and title.");
			}
			await writeFileAtomic(path, document, { mode: 0o600, beforeCommit: () => admission.begin() });
			return { created: true, digest: documentDigest, path };
		});
	}

	async remove(
		type: PiOkfType,
		title: string,
		expectedDigest?: string,
		signal?: AbortSignal,
	): Promise<OkfProjectMemoryRemoveResult> {
		const admission = new MemoryMutationAdmission(signal);
		admission.assertPending();
		return this.mutate(type, title, admission, async (path, existing) => {
			if (existing === undefined) return { removed: false };
			if (expectedDigest !== undefined && sha256Hex(existing) !== expectedDigest) {
				throw new Error("OKF record changed after the audited write; refusing removal.");
			}
			admission.begin();
			await fs.unlink(path);
			return { removed: true };
		});
	}

	list(maxDocuments = 64): string {
		return loadOkfMemoryBundle({
			rootDir: this.rootDir,
			projectId: this.projectId,
			projectRoot: this.projectRoot,
			maxDocuments,
		})
			.entries.map(({ path, parsed }) => {
				const item = parsed.item;
				// Absolute on purpose: a root-relative spelling in model-facing text was minted as a path
				// alias and resolved against the working directory (measured live: ENOENT on read).
				return item === undefined ? "" : `${path}: ${item.title ?? "Untitled"} — ${item.summary}`;
			})
			.filter((entry) => entry.length > 0)
			.join("\n")
			.slice(0, 8_000);
	}
}
