/**
 * Paths a typed edit/write actually produced for one objective.
 * Shell output is not an ownership source. A digest that no longer matches the file is drift.
 * An empty or drifted ledger stays fail-closed for automatic shared-worktree commit.
 * Isolated per-objective worktrees are the future mode that could attribute shell edits.
 * This ledger does not infer that mode: shell mutation stays unattributed.
 */

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { openContainedFileSync, readFileDescriptorBoundedSync } from "../../kernel/storage/bounded-file.ts";
import { normalizeSlashes, pathContains, relativePathInside } from "../../kernel/utils/paths.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { canonicalizePath } from "../../utils/paths.ts";

export interface OwnedPathDigest {
	readonly path: string;
	readonly digest: string;
}

export type DeliveryOwnershipBlock = "shell_mutation_unattributed" | "ownership_drift";

export function normalizeRepoRelativePath(repoRoot: string, filePath: string): string | undefined {
	const canonRoot = canonicalizeDir(repoRoot);
	const abs = isAbsolute(filePath) ? canonicalizeExistingParent(filePath) : resolve(canonRoot, filePath);
	return relativePathInside(canonRoot, abs) || undefined;
}

export function hashFileContents(absolutePath: string, repoRoot?: string): string | undefined {
	try {
		const rootReal = repoRoot ? realpathSync.native(repoRoot) : undefined;
		return openContainedFileSync(rootReal, absolutePath, "Mutation ledger digest", (fd) => {
			const buf = readFileDescriptorBoundedSync(fd, 16 * 1024 * 1024);
			return buf ? sha256Hex(buf) : undefined;
		});
	} catch {
		return undefined;
	}
}

interface OwnedEntry {
	readonly root: string;
	readonly relative: string;
	readonly absolute: string;
	readonly digest: string | undefined;
}

/**
 * Canonicalize the deepest existing ancestor directory using `realpathSync.native`,
 * re-appending missing segments and the untouched basename so symlink leaves are never followed.
 */
export function canonicalizeExistingParent(absPath: string): string {
	const resolved = resolve(absPath);
	const leaf = basename(resolved);
	let current = dirname(resolved);
	if (current === resolved) return resolved;
	const missing: string[] = [];
	while (true) {
		try {
			const real = realpathSync.native(current);
			return missing.length > 0 ? join(real, ...missing.reverse(), leaf) : join(real, leaf);
		} catch {
			const parent = dirname(current);
			if (parent === current) return resolved;
			missing.push(basename(current));
			current = parent;
		}
	}
}

function canonicalizeDir(p: string): string {
	return canonicalizePath(resolve(p));
}

function formatNativeOrWin(p: string): string {
	return process.platform === "win32" ? normalizeSlashes(p) : p;
}

function projectPath(entry: OwnedEntry, targetRoot?: string): string {
	if (!targetRoot) return entry.relative;
	const target = canonicalizeDir(targetRoot);
	return pathContains(target, entry.absolute)
		? formatNativeOrWin(relative(target, entry.absolute)) || "."
		: formatNativeOrWin(entry.absolute);
}

export class ObjectiveMutationLedger {
	private boundId = "";
	private readonly owned = new Map<string, Map<string, OwnedEntry>>();
	private readonly shellUnsafe = new Set<string>();
	private readonly drifted = new Set<string>();

	/** Move records captured before the charter id existed onto that objective. */
	bindObjective(objectiveId: string): void {
		if (!objectiveId || this.boundId === objectiveId) {
			this.boundId = objectiveId;
			return;
		}
		const previous = this.boundId;
		this.boundId = objectiveId;
		if (!previous) return;
		const prior = this.owned.get(previous);
		if (prior) {
			const next = this.owned.get(objectiveId) ?? new Map<string, OwnedEntry>();
			for (const [absPath, entry] of prior) next.set(absPath, entry);
			this.owned.set(objectiveId, next);
			this.owned.delete(previous);
		}
		if (this.shellUnsafe.delete(previous)) this.shellUnsafe.add(objectiveId);
		if (this.drifted.delete(previous)) this.drifted.add(objectiveId);
	}

	recordOwnedWrite(objectiveId: string, repoRoot: string, filePath: string): void {
		const resolvedRoot = resolve(repoRoot);
		const canonRoot = canonicalizeDir(resolvedRoot);
		const lexicalAbs = isAbsolute(filePath) ? resolve(filePath) : undefined;
		const abs =
			lexicalAbs === undefined
				? resolve(canonRoot, filePath)
				: pathContains(resolvedRoot, lexicalAbs)
					? resolve(canonRoot, relative(resolvedRoot, lexicalAbs))
					: canonicalizeExistingParent(lexicalAbs);
		if (!pathContains(canonRoot, abs)) return;
		const rel = formatNativeOrWin(relative(canonRoot, abs));
		if (!rel || rel === ".") return;
		const digest = hashFileContents(abs, canonRoot);
		const paths = this.owned.get(objectiveId) ?? new Map<string, OwnedEntry>();
		paths.set(abs, { root: canonRoot, relative: rel, absolute: abs, digest });
		this.owned.set(objectiveId, paths);
		if (!digest) this.drifted.add(objectiveId);
	}

	markShellUnsafe(objectiveId: string): void {
		this.shellUnsafe.add(objectiveId);
	}

	/** An owned path whose bytes changed without a new owned write is drift. */
	reconcile(objectiveId: string, _repoRoot: string): void {
		const paths = this.owned.get(objectiveId);
		if (!paths) return;
		for (const entry of paths.values()) {
			if (entry.digest === undefined || hashFileContents(entry.absolute, entry.root) !== entry.digest) {
				this.drifted.add(objectiveId);
			}
		}
	}

	deliveryBlockReason(objectiveId: string): DeliveryOwnershipBlock | undefined {
		if (this.shellUnsafe.has(objectiveId)) return "shell_mutation_unattributed";
		if (this.drifted.has(objectiveId)) return "ownership_drift";
		return undefined;
	}

	hasIncompleteDigest(objectiveId: string): boolean {
		for (const entry of this.owned.get(objectiveId)?.values() ?? []) {
			if (entry.digest === undefined) return true;
		}
		return false;
	}

	private deliveryEntriesForRoot(objectiveId: string, targetRoot?: string): readonly OwnedEntry[] {
		const entries = [...(this.owned.get(objectiveId)?.values() ?? [])];
		if (entries.length === 0) return [];
		if (targetRoot !== undefined) {
			const target = canonicalizeDir(targetRoot);
			if (entries.some((e) => !pathContains(target, e.absolute))) return [];
			return entries;
		}
		return new Set(entries.map((e) => e.root)).size > 1 ? [] : entries;
	}

	provenOwnedPaths(objectiveId: string, targetRoot?: string): readonly string[] {
		if (this.deliveryBlockReason(objectiveId)) return [];
		return [...new Set(this.deliveryEntriesForRoot(objectiveId, targetRoot).map((e) => projectPath(e, targetRoot)))];
	}

	/**
	 * Every path a typed edit or write touched, with no delivery gate.
	 *
	 * Distinct from `provenOwnedPaths`, which returns nothing once shell mutation or drift makes the
	 * set unfit to commit from. A caller asking "did this session write here at all" needs the raw
	 * record: for that question an empty set means "this session wrote nothing", and answering it
	 * with the delivery gate's empty set would claim the session authored none of its own work.
	 */
	writtenPaths(objectiveId: string, targetRoot?: string): readonly string[] {
		return [...new Set([...(this.owned.get(objectiveId)?.values() ?? [])].map((e) => projectPath(e, targetRoot)))];
	}

	ownedDigests(objectiveId: string, targetRoot?: string): readonly OwnedPathDigest[] {
		if (this.deliveryBlockReason(objectiveId)) return [];
		return this.deliveryEntriesForRoot(objectiveId, targetRoot)
			.filter((e): e is OwnedEntry & { readonly digest: string } => e.digest !== undefined)
			.map((e) => ({ path: projectPath(e, targetRoot), digest: e.digest }));
	}
}
