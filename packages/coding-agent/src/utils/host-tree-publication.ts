/**
 * The managed-install publication owner. It stages bounded files or trees off watched paths, serializes cooperating
 * publishers, preserves prior generations for failed replacements, and records one exact transition batch only after
 * validating the expected bytes, paths and directory child sets.
 */

import {
	closeSync,
	copyFileSync,
	fstatSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readlinkSync,
	renameSync,
	rmdirSync,
	rmSync,
	symlinkSync,
	unlinkSync,
} from "node:fs";
import path from "node:path";
import { withFileLockSync } from "../kernel/storage/atomic-file.ts";
import { sameFileVersion, sha256FileRangeSync } from "../kernel/storage/bounded-file.ts";
import { pathContains } from "../kernel/utils/paths.ts";
import { sha256Hex } from "../kernel/utils/sha256.ts";
import { hostWatchedPathIdentity, recordHostPathTransitionBatch } from "./host-write-transition.ts";

const MAX_TREE_ENTRIES = 2_048;
/** Relative to the published package root; bin itself is watched to depth eight. */
const MAX_TREE_DEPTH = 7;
const MAX_TREE_BYTES = 256 * 1024 * 1024;

type EntryKind = "directory" | "file" | "symlink";

interface TreeEntry {
	readonly relativePath: string;
	readonly kind: EntryKind;
	readonly identity: string;
	readonly digest?: string;
	readonly linkTarget?: string;
	readonly linkType?: "dir" | "file";
	readonly size?: number;
}

interface TreeSnapshot {
	readonly root: string;
	readonly entries: ReadonlyMap<string, TreeEntry>;
}

export type HostTreePublication =
	| { readonly status: "published"; readonly attributed: boolean }
	| { readonly status: "failed"; readonly reason: string };

type FileContent = { kind: "file"; size: number; digest: string };

interface TreeBackup {
	target: string;
	backup: string;
	backupIdentity?: string;
	installedMovedIdentity?: string;
	expectedInstalled?: TreeEntry;
}

/** Check the same target-specific backup prefix we will create, under the shared publication lock. */
function withPublicationLock(
	root: string,
	targetPath: string,
	kind: "file" | "tree",
	publish: (target: string, backupPrefix: string) => HostTreePublication,
): HostTreePublication {
	try {
		mkdirSync(root, { recursive: true });
		return withFileLockSync(path.join(root, "managed-publication.lock"), () => {
			const target = path.resolve(targetPath);
			const key = sha256Hex(target).slice(0, 24);
			const prefix = `${kind === "file" ? "host-file-previous" : "fff-publish-backup"}-${key}-`;
			const retained = readdirSync(root).find((entry) => entry.startsWith(prefix));
			if (retained)
				throw new Error(`Previous managed ${kind} generation requires recovery at ${path.join(root, retained)}.`);
			return publish(target, path.join(root, prefix));
		});
	} catch (error) {
		return { status: "failed", reason: error instanceof Error ? error.message : String(error) };
	}
}

/** Publish one managed file with parent child-set evidence and an optional preserved prior generation. */
export function publishHostFile(
	sourcePath: string,
	targetPathValue: string,
	stagingRoot: string,
	journal?: string,
	options: { readonly replaceExisting?: boolean } = {},
): HostTreePublication {
	return withPublicationLock(stagingRoot, targetPathValue, "file", (target, backupPrefix) =>
		publishHostFileUnlocked(path.resolve(sourcePath), target, backupPrefix, journal, options.replaceExisting),
	);
}

function publishHostFileUnlocked(
	source: string,
	target: string,
	backupPrefix: string,
	journal?: string,
	replaceExisting?: boolean,
): HostTreePublication {
	const parent = path.dirname(target);
	let temporary: string | undefined;
	let backup: string | undefined;
	let publishedMovedIdentity: string | undefined;
	let backupIdentity: string | undefined;
	let staged: FileContent | undefined;
	let createdParent = false;
	let retainBackup = false;
	let committed = false;
	try {
		const sourceStat = lstatSync(source, { bigint: true });
		if (!sourceStat.isFile() || sourceStat.size > BigInt(MAX_TREE_BYTES))
			throw new Error("Native binding source is not a bounded regular file.");
		const size = Number(sourceStat.size);
		staged = { kind: "file", size, digest: contentDigest(source, size) };
		const targetBefore = hostWatchedPathIdentity(target);
		if (!targetBefore) throw new Error("Native binding destination is unreadable.");
		let previous: (FileContent & { movedIdentity: string }) | undefined;
		if (targetBefore !== "absent") {
			if (!replaceExisting || !targetBefore.startsWith("file:"))
				return { status: "failed", reason: "Managed file destination already exists." };
			const movedIdentity = movedObjectIdentity(target);
			if (!movedIdentity?.startsWith("file:")) throw new Error("Managed file destination changed type.");
			const previousSize = Number(lstatSync(target, { bigint: true }).size);
			if (previousSize > MAX_TREE_BYTES)
				throw new Error("Managed file destination exceeds the publication size bound.");
			previous = { kind: "file", size: previousSize, digest: contentDigest(target, previousSize), movedIdentity };
		}
		const parentBefore = hostWatchedPathIdentity(parent);
		if (!parentBefore) throw new Error("Managed file parent is unreadable.");
		if (parentBefore === "absent") {
			if (!hostWatchedPathIdentity(path.dirname(parent))?.startsWith("dir:"))
				throw new Error("Managed file parent cannot be created safely.");
			mkdirSync(parent);
			createdParent = true;
		}
		if (parentBefore !== "absent" && !parentBefore.startsWith("dir:"))
			throw new Error("Managed file parent is not a directory.");
		const siblingsBefore = parentBefore === "absent" ? new Map<string, string>() : childrenOf(parent);
		temporary = mkdtempSync(backupPrefix);
		const stagedFile = path.join(temporary, path.basename(target));
		copyFileSync(source, stagedFile);
		if (contentDigest(stagedFile, size) !== staged.digest) throw new Error("Native binding changed during staging.");
		if (hostWatchedPathIdentity(target) !== targetBefore)
			return { status: "failed", reason: "Managed file destination changed during staging." };
		if (previous) {
			backup = path.join(temporary, `${path.basename(target)}.previous`);
			renameSync(target, backup);
			if (!matchesPublishedEntry(backup, previous, previous.movedIdentity))
				throw new Error("Managed file destination changed while preserving its previous generation.");
			backupIdentity = hostWatchedPathIdentity(backup);
			if (hostWatchedPathIdentity(target) !== "absent")
				throw new Error("Managed file destination was replaced during publication.");
		}
		publishedMovedIdentity = linkStagedFile(stagedFile, target);
		unlinkSync(stagedFile);
		const after = hostWatchedPathIdentity(target);
		if (!after?.startsWith("file:") || !matchesPublishedEntry(target, staged, publishedMovedIdentity))
			throw new Error("Published managed file differs from its staged bytes.");
		const currentChildren = childrenOf(parent);
		if (
			currentChildren.size !== siblingsBefore.size + (targetBefore === "absent" ? 1 : 0) ||
			currentChildren.get(path.basename(target)) !== after
		)
			throw new Error("Managed file parent entries changed during publication.");
		for (const [name, identity] of siblingsBefore) {
			if (name !== path.basename(target) && currentChildren.get(name) !== identity)
				throw new Error(`Managed file sibling changed during publication: ${name}`);
		}
		const parentAfter = hostWatchedPathIdentity(parent);
		if (!parentAfter) throw new Error("Managed file parent became unreadable.");
		const transitions = [{ path: target, before: targetBefore, after }];
		if (parentBefore !== parentAfter) transitions.push({ path: parent, before: parentBefore, after: parentAfter });
		if (!recordHostPathTransitionBatch(transitions, journal))
			throw new Error("Managed file publication could not be recorded as one complete host transition.");
		committed = true;
		return { status: "published", attributed: true };
	} catch (error) {
		if (!committed && temporary) {
			try {
				if (staged && publishedMovedIdentity && matchesPublishedEntry(target, staged, publishedMovedIdentity))
					unlinkSync(target);
				if (
					backup &&
					hostWatchedPathIdentity(target) === "absent" &&
					backupIdentity !== undefined &&
					hostWatchedPathIdentity(backup) === backupIdentity
				)
					renameSync(backup, target);
			} catch {
				// Keep the backup in host-owned staging when restoring the old generation fails.
			}
		}
		if (createdParent) {
			try {
				rmdirSync(parent);
			} catch {
				// Concurrent or partial contents remain visible for protected-path review.
			}
		}
		retainBackup = Boolean(backup && hostWatchedPathIdentity(backup) !== "absent");
		const reason = error instanceof Error ? error.message : String(error);
		return {
			status: "failed",
			reason: retainBackup ? `${reason} Previous generation retained at ${backup}.` : reason,
		};
	} finally {
		if (temporary && (committed || !retainBackup)) {
			try {
				rmSync(temporary, { recursive: true, force: true });
			} catch {
				// Leftovers remain confined to the host-owned npm staging directory.
			}
		}
	}
}

function contentDigest(filePath: string, size: number): string {
	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
		const before = fstatSync(fd, { bigint: true });
		if (!before.isFile() || before.size !== BigInt(size))
			throw new Error("Staged file changed during publication scan.");
		const digest = sha256FileRangeSync(fd, 0, size, "Staged file ended during publication scan.");
		const after = fstatSync(fd, { bigint: true });
		if (!sameFileVersion(before, after)) throw new Error("Staged file changed during publication scan.");
		return digest;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function movedObjectIdentity(target: string): string | undefined {
	try {
		const stat = lstatSync(target, { bigint: true });
		const kind = stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other";
		const link = stat.isSymbolicLink() ? `:${Buffer.from(readlinkSync(target)).toString("base64")}` : "";
		return `${kind}:${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}${link}`;
	} catch {
		return undefined;
	}
}

/** Capture the staged inode before exclusive linking. Link count and ctime change during publication. */
function linkStagedFile(source: string, target: string): string {
	const identity = movedObjectIdentity(source);
	if (!identity?.startsWith("file:")) throw new Error(`Staged file identity is unreadable: ${source}`);
	linkSync(source, target);
	return identity;
}

function matchesPublishedEntry(
	target: string,
	expected: Pick<TreeEntry, "kind" | "size" | "digest" | "linkTarget">,
	movedIdentity: string,
): boolean {
	if (movedObjectIdentity(target) !== movedIdentity) return false;
	if (expected.kind === "file")
		return movedIdentity.startsWith("file:") && contentDigest(target, expected.size ?? -1) === expected.digest;
	return (
		expected.kind === "symlink" && movedIdentity.startsWith("link:") && readlinkSync(target) === expected.linkTarget
	);
}

function scanTree(root: string): TreeSnapshot {
	const normalizedRoot = path.resolve(root);
	const entries = new Map<string, TreeEntry>();
	let totalBytes = 0;
	const visit = (relativePath: string, depth: number): void => {
		if (entries.size >= MAX_TREE_ENTRIES) throw new Error(`Managed tree exceeds ${MAX_TREE_ENTRIES} entries.`);
		if (depth > MAX_TREE_DEPTH) throw new Error(`Managed tree exceeds depth ${MAX_TREE_DEPTH}.`);
		const target = relativePath ? path.join(normalizedRoot, relativePath) : normalizedRoot;
		const identity = hostWatchedPathIdentity(target);
		if (!identity || identity === "absent")
			throw new Error(`Managed tree entry is unreadable: ${relativePath || "."}`);
		if (identity.startsWith("dir:")) {
			entries.set(relativePath, { relativePath, kind: "directory", identity });
			const children = readdirSync(target).sort();
			if (hostWatchedPathIdentity(target) !== identity)
				throw new Error(`Managed directory changed during publication scan: ${relativePath || "."}`);
			if (depth === MAX_TREE_DEPTH && children.length > 0)
				throw new Error(`Managed tree exceeds depth ${MAX_TREE_DEPTH}.`);
			for (const child of children) visit(relativePath ? path.join(relativePath, child) : child, depth + 1);
			return;
		}
		if (identity.startsWith("file:")) {
			const stat = lstatSync(target, { bigint: true });
			if (stat.size > BigInt(MAX_TREE_BYTES) || totalBytes + Number(stat.size) > MAX_TREE_BYTES)
				throw new Error(`Managed tree exceeds ${MAX_TREE_BYTES} bytes.`);
			const size = Number(stat.size);
			totalBytes += size;
			const digest = contentDigest(target, size);
			if (hostWatchedPathIdentity(target) !== identity)
				throw new Error(`Managed file changed during publication scan: ${relativePath}`);
			entries.set(relativePath, { relativePath, kind: "file", identity, digest, size });
			return;
		}
		if (identity.startsWith("link:")) {
			const linkTarget = readlinkSync(target);
			if (hostWatchedPathIdentity(target) !== identity)
				throw new Error(`Managed link changed during publication scan: ${relativePath}`);
			if (
				path.isAbsolute(linkTarget) ||
				!pathContains(normalizedRoot, path.resolve(path.dirname(target), linkTarget))
			)
				throw new Error(`Managed tree contains an escaping link: ${relativePath}`);
			const linkType = resolveContainedLinkType(normalizedRoot, target, linkTarget);
			entries.set(relativePath, { relativePath, kind: "symlink", identity, linkTarget, linkType });
			return;
		}
		throw new Error(`Managed tree contains an unsupported entry: ${relativePath || "."}`);
	};
	visit("", 0);
	return { root: normalizedRoot, entries };
}

function resolveContainedLinkType(root: string, linkPath: string, linkTarget: string): "dir" | "file" | undefined {
	let target = path.resolve(path.dirname(linkPath), linkTarget);
	for (let depth = 0; depth <= MAX_TREE_DEPTH; depth++) {
		if (!pathContains(root, target)) return undefined;
		try {
			const stat = lstatSync(target);
			if (!stat.isSymbolicLink()) return stat.isDirectory() ? "dir" : stat.isFile() ? "file" : undefined;
			const next = readlinkSync(target);
			if (path.isAbsolute(next)) return undefined;
			target = path.resolve(path.dirname(target), next);
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function childrenOf(directory: string): Map<string, string> {
	const children = new Map<string, string>();
	for (const name of readdirSync(directory).sort()) {
		const identity = hostWatchedPathIdentity(path.join(directory, name));
		if (!identity) throw new Error(`Managed tool sibling is unreadable: ${path.join(directory, name)}`);
		children.set(name, identity);
	}
	return children;
}

function expectedChildren(snapshot: TreeSnapshot, directory: string): Set<string> {
	const prefix = directory ? `${directory}${path.sep}` : "";
	const children = new Set<string>();
	for (const entryPath of snapshot.entries.keys()) {
		if (entryPath === directory || !entryPath.startsWith(prefix)) continue;
		const remainder = entryPath.slice(prefix.length);
		if (remainder && !remainder.includes(path.sep)) children.add(remainder);
	}
	return children;
}

function targetPath(root: string, relativePath: string): string {
	const target = path.resolve(root, relativePath);
	if (!pathContains(path.resolve(root), target))
		throw new Error(`Managed tree path escapes its root: ${relativePath}`);
	return target;
}

function assertExpectedTree(before: TreeSnapshot, staged: TreeSnapshot, after: TreeSnapshot): void {
	const expectedPaths = new Set([...before.entries.keys(), ...staged.entries.keys()]);
	if (after.entries.size !== expectedPaths.size)
		throw new Error("Published managed tree entry set changed concurrently.");
	for (const relativePath of expectedPaths) {
		if (!after.entries.has(relativePath))
			throw new Error(`Published managed tree entry disappeared: ${relativePath}`);
		const newEntry = staged.entries.get(relativePath);
		const oldEntry = before.entries.get(relativePath);
		const actual = after.entries.get(relativePath)!;
		if (newEntry?.kind === "file") {
			if (actual.kind !== "file" || actual.digest !== newEntry.digest)
				throw new Error(`Published managed file differs from its staged bytes: ${relativePath}`);
		} else if (newEntry?.kind === "symlink") {
			if (
				actual.kind !== "symlink" ||
				actual.linkTarget !== newEntry.linkTarget ||
				actual.linkType !== newEntry.linkType
			)
				throw new Error(`Published managed link differs from its staged target: ${relativePath}`);
		} else if (newEntry?.kind === "directory") {
			if (actual.kind !== "directory") throw new Error(`Published managed directory changed type: ${relativePath}`);
		} else if (!oldEntry || actual.identity !== oldEntry.identity) {
			throw new Error(`Unstaged managed entry changed during publication: ${relativePath}`);
		}
	}
	for (const entry of staged.entries.values()) {
		if (entry.kind !== "directory") continue;
		const expected = new Set([
			...expectedChildren(before, entry.relativePath),
			...expectedChildren(staged, entry.relativePath),
		]);
		const actual = expectedChildren(after, entry.relativePath);
		if (actual.size !== expected.size || [...expected].some((name) => !actual.has(name)))
			throw new Error(`Published directory child set changed concurrently: ${entry.relativePath || "."}`);
	}
}

/** Merge one fully staged package into the managed target and attribute only validated entry transitions. */
export function publishHostTree(
	sourceRoot: string,
	targetRoot: string,
	journal: string,
	publicationRoot: string = path.dirname(sourceRoot),
): HostTreePublication {
	return withPublicationLock(publicationRoot, targetRoot, "tree", (target, backupPrefix) =>
		publishHostTreeUnlocked(path.resolve(sourceRoot), target, backupPrefix, journal),
	);
}

function publishHostTreeUnlocked(
	source: string,
	target: string,
	backupPrefix: string,
	journal: string,
): HostTreePublication {
	const parent = path.dirname(target);
	const sourceTree = scanTree(source);
	const parentBefore = hostWatchedPathIdentity(parent);
	if (!parentBefore) throw new Error("Managed tools directory is unreadable.");
	if (parentBefore === "absent") mkdirSync(parent, { recursive: true });
	else if (!parentBefore.startsWith("dir:")) throw new Error("Managed tools path is not a directory.");
	const siblingBefore = parentBefore === "absent" ? new Map<string, string>() : childrenOf(parent);
	let beforeTree: TreeSnapshot;
	const targetIdentity = hostWatchedPathIdentity(target);
	if (!targetIdentity) throw new Error("Existing managed FFF directory is unreadable.");
	if (targetIdentity === "absent") beforeTree = { root: target, entries: new Map() };
	else {
		if (!targetIdentity.startsWith("dir:")) throw new Error("Existing managed FFF path is not a directory.");
		beforeTree = scanTree(target);
	}
	for (const [relativePath, staged] of sourceTree.entries) {
		const existing = beforeTree.entries.get(relativePath);
		if (existing && existing.kind !== staged.kind)
			throw new Error(`Managed FFF entry has an incompatible existing type: ${relativePath || "."}`);
	}
	if (new Set([...beforeTree.entries.keys(), ...sourceTree.entries.keys()]).size > MAX_TREE_ENTRIES)
		throw new Error(`Published managed tree exceeds ${MAX_TREE_ENTRIES} entries.`);
	let backupRoot: string | undefined;
	const changes = new Map<string, { before: string; after: string }>();
	const directoryBefore = new Map<string, string>();
	const backups: TreeBackup[] = [];
	const addedFiles: Array<{ target: string; movedIdentity: string; expected: TreeEntry }> = [];
	const addedDirectories: string[] = [];
	try {
		backupRoot = mkdtempSync(backupPrefix);
		for (const entry of sourceTree.entries.values()) {
			if (entry.kind !== "directory") continue;
			const destination = targetPath(target, entry.relativePath);
			const before = hostWatchedPathIdentity(destination);
			if (!before) throw new Error(`Managed destination is unreadable: ${entry.relativePath || "."}`);
			directoryBefore.set(destination, before);
			if (before === "absent") {
				mkdirSync(destination);
				addedDirectories.push(destination);
			} else if (!before.startsWith("dir:"))
				throw new Error(`Managed destination is not a directory: ${entry.relativePath}`);
		}
		for (const entry of sourceTree.entries.values()) {
			if (entry.kind === "directory" || entry.relativePath === "") continue;
			const from = targetPath(source, entry.relativePath);
			const destination = targetPath(target, entry.relativePath);
			const before = hostWatchedPathIdentity(destination);
			const existing = beforeTree.entries.get(entry.relativePath);
			if (!before) throw new Error(`Managed destination is unreadable: ${entry.relativePath}`);
			let backupEntry: TreeBackup | undefined;
			if (before !== "absent") {
				if (!existing || existing.kind !== entry.kind)
					throw new Error(`Managed destination changed before backup: ${entry.relativePath}`);
				if (entry.kind === "file" ? existing.digest === entry.digest : existing.linkTarget === entry.linkTarget)
					continue;
				if (hostWatchedPathIdentity(destination) !== before)
					throw new Error(
						`Managed destination changed before preserving its current entry: ${entry.relativePath}`,
					);
				const backup = targetPath(backupRoot, entry.relativePath);
				mkdirSync(path.dirname(backup), { recursive: true });
				const movedIdentity = movedObjectIdentity(destination);
				if (!movedIdentity) throw new Error(`Managed destination identity is unreadable: ${entry.relativePath}`);
				renameSync(destination, backup);
				backupEntry = { target: destination, backup };
				backups.push(backupEntry);
				if (!matchesPublishedEntry(backup, existing, movedIdentity))
					throw new Error(
						`Managed ${entry.kind === "symlink" ? "link" : "file"} changed during backup: ${entry.relativePath}`,
					);
				backupEntry.backupIdentity = hostWatchedPathIdentity(backup);
			}
			let installed: string | undefined;
			try {
				if (entry.kind === "file") {
					installed = linkStagedFile(from, destination);
				} else {
					if (process.platform === "win32" && !entry.linkType)
						throw new Error(`Managed link target kind is unresolved on Windows: ${entry.relativePath}`);
					symlinkSync(entry.linkTarget!, destination, entry.linkType);
					installed = movedObjectIdentity(destination);
					if (!installed) throw new Error(`Published managed identity is unreadable: ${entry.relativePath}`);
				}
				if (backupEntry) {
					backupEntry.installedMovedIdentity = installed;
					backupEntry.expectedInstalled = entry;
				} else {
					addedFiles.push({ target: destination, movedIdentity: installed, expected: entry });
				}
				unlinkSync(from);
			} catch (error) {
				if (
					backupEntry?.backupIdentity !== undefined &&
					hostWatchedPathIdentity(destination) === "absent" &&
					hostWatchedPathIdentity(backupEntry.backup) === backupEntry.backupIdentity
				) {
					renameSync(backupEntry.backup, destination);
					backups.pop();
				}
				throw error;
			}
			const after = hostWatchedPathIdentity(destination);
			if (!after) throw new Error(`Published managed entry is unreadable: ${entry.relativePath}`);
			if (!matchesPublishedEntry(destination, entry, installed))
				throw new Error(`Published managed entry changed during installation: ${entry.relativePath}`);
			changes.set(destination, { before, after });
		}
		const afterTree = scanTree(target);
		assertExpectedTree(beforeTree, sourceTree, afterTree);
		for (const [name, identity] of siblingBefore) {
			if (name === path.basename(target)) continue;
			if (hostWatchedPathIdentity(path.join(parent, name)) !== identity)
				throw new Error(`Managed tool sibling changed during FFF publication: ${name}`);
		}
		const actualSiblingNames = readdirSync(parent).sort();
		const expectedSiblingNames = [...new Set([...siblingBefore.keys(), path.basename(target)])].sort();
		if (actualSiblingNames.join("\0") !== expectedSiblingNames.join("\0"))
			throw new Error("Managed tools directory entries changed during FFF publication.");

		for (const [directory, before] of directoryBefore) {
			const after = hostWatchedPathIdentity(directory);
			if (!after) throw new Error(`Managed directory is unreadable after publication: ${directory}`);
			if (before !== after) changes.set(directory, { before, after });
		}
		const parentAfter = hostWatchedPathIdentity(parent);
		if (!parentAfter) throw new Error("Managed tools directory is unreadable after publication.");
		if (parentBefore !== parentAfter) changes.set(parent, { before: parentBefore, after: parentAfter });
		for (const entry of sourceTree.entries.values()) {
			if (entry.kind !== "directory") continue;
			const directory = targetPath(target, entry.relativePath);
			const before = beforeTree.entries.get(entry.relativePath)?.identity ?? "absent";
			const after = afterTree.entries.get(entry.relativePath)?.identity;
			if (!after) throw new Error(`Published directory is missing: ${entry.relativePath || "."}`);
			if (before !== after) changes.set(directory, { before, after });
		}
		const attributed =
			changes.size === 0 ||
			recordHostPathTransitionBatch(
				[...changes].map(([entryPath, transition]) => ({ path: entryPath, ...transition })),
				journal,
			);
		if (!attributed)
			throw new Error("Managed tree publication could not be recorded as one complete host transition.");
		try {
			rmSync(source, { recursive: true, force: true });
			rmSync(backupRoot, { recursive: true, force: true });
		} catch {
			// Published bytes and their transition batch are final; leftovers remain in host-owned storage.
		}
		return { status: "published", attributed };
	} catch (error) {
		for (const added of addedFiles.reverse()) {
			try {
				if (matchesPublishedEntry(added.target, added.expected, added.movedIdentity))
					rmSync(added.target, { force: true });
			} catch {
				// A failed rollback remains observable to the protected-path watch.
			}
		}
		let retainedBackup = false;
		for (const {
			target: destination,
			backup,
			backupIdentity,
			installedMovedIdentity,
			expectedInstalled,
		} of backups.reverse()) {
			try {
				const current = hostWatchedPathIdentity(destination);
				const previous = hostWatchedPathIdentity(backup);
				if (backupIdentity === undefined || previous !== backupIdentity) {
					retainedBackup = true;
					continue;
				}
				if (
					current !== "absent" &&
					(!installedMovedIdentity ||
						!expectedInstalled ||
						!matchesPublishedEntry(destination, expectedInstalled, installedMovedIdentity))
				) {
					retainedBackup = true;
					continue;
				}
				if (current !== "absent") rmSync(destination, { force: true });
				if (hostWatchedPathIdentity(backup) !== "absent") renameSync(backup, destination);
			} catch {
				// Preserve the only old generation if restoring it failed.
				retainedBackup = true;
			}
		}
		for (const directory of addedDirectories.reverse()) {
			try {
				rmdirSync(directory);
			} catch {
				// Non-empty directories are retained; any partial publication remains visible.
			}
		}
		if (backupRoot && !retainedBackup) {
			try {
				rmSync(backupRoot, { recursive: true, force: true });
			} catch {
				// Staging and backup storage are host-owned, unwatched storage.
			}
		}
		const reason = error instanceof Error ? error.message : String(error);
		return {
			status: "failed",
			reason: retainedBackup ? `${reason} Previous generation retained at ${backupRoot}.` : reason,
		};
	}
}
