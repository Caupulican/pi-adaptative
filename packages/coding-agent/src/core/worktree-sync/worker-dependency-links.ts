/** Links only ignored dependencies backed by a demonstrably read-only mount. */

import { constants, lstatSync, readlinkSync, rmdirSync, unlinkSync } from "node:fs";
import {
	lstat,
	mkdir,
	open,
	opendir,
	readdir,
	readFile,
	readlink,
	realpath,
	stat,
	symlink,
	unlink,
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { ignoreMissing, writeFileAtomic } from "../util/atomic-file.ts";
import type { LaneRegistration } from "./codes.ts";
import type { WorktreeSyncEngineDeps } from "./git-engine.ts";
import {
	dependencyEntryIdentity,
	unlinkWorkerDependencySnapshot,
	type WorkerDependencySnapshot,
} from "./worker-dependency-snapshot.ts";

export const INSTALLED_DEPENDENCY_DIRECTORIES: readonly string[] = ["node_modules", ".venv", "venv"];

function covers(root: string, path: string): boolean {
	return root === path || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

// Check the lexical walk as well as realpath, so a link cannot reach a writable outside path and re-enter the mount.
function staysInsideDependencyRoot(root: string, path: string, target: string): boolean {
	const absolute = isAbsolute(target);
	if (absolute && !covers(root, target)) return false;
	let cursor = absolute ? root : dirname(path);
	for (const part of (absolute ? target.slice(root.length) : target).split(sep)) {
		cursor = resolve(cursor, part);
		if (!covers(root, cursor)) return false;
	}
	return true;
}

async function linuxMountRows() {
	return (await readFile("/proc/self/mountinfo", "utf8"))
		.trimEnd()
		.split("\n")
		.map((line, order) => {
			const [mount = "", superblock = ""] = line.split(" - ", 2);
			const fields = mount.split(" ");
			return {
				order,
				target: (fields[4] ?? "").replace(/\\([0-7]{3})/gu, (_, octal: string) =>
					String.fromCharCode(Number.parseInt(octal, 8)),
				),
				readonly: fields[5]?.split(",").includes("ro") || superblock.split(" ")[2]?.split(",").includes("ro"),
			};
		})
		.filter(({ target }) => target.startsWith("/"));
}

export async function readOnlyDependencies(
	root: string,
	names: readonly string[],
	signal?: AbortSignal,
): Promise<boolean> {
	// shortcut: require kernel mount evidence on Linux; add another platform's equivalent before allowing its links.
	if (process.platform !== "linux") return false;
	try {
		const mountRows = await linuxMountRows();
		// A later overmount hides both the earlier mount at its target and its older descendants.
		const mounts = mountRows
			.filter(({ order, target }) => !mountRows.some((cover) => cover.order > order && covers(cover.target, target)))
			.sort((a, b) => b.target.length - a.target.length || b.order - a.order);
		const physicalIsReadOnly = (path: string) => mounts.find(({ target }) => covers(target, path))?.readonly === true;
		let entries = 0;
		for (const name of names) {
			const source = join(root, name);
			if (!(await lstat(source)).isDirectory()) return false;
			const physical = await realpath(source);
			if (
				!physicalIsReadOnly(physical) ||
				mounts.some(({ target, readonly }) => covers(physical, target) && !readonly)
			)
				return false;
			const pending = [physical];
			while (pending.length) {
				for await (const entry of await opendir(pending.pop()!)) {
					signal?.throwIfAborted();
					// shortcut: fail closed on very large trees; use a dedicated read-only dependency mount with bounded contents.
					if (++entries > 100_000) return false;
					const path = join(entry.parentPath, entry.name);
					if (entry.isDirectory()) pending.push(path);
					else if (entry.isSymbolicLink()) {
						if (!staysInsideDependencyRoot(physical, path, await readlink(path))) return false;
						const target = await realpath(path);
						if (!covers(physical, target) || !physicalIsReadOnly(target)) return false;
					}
				}
			}
		}
		return true;
	} catch {
		signal?.throwIfAborted();
		return false;
	}
}

export async function linkWorkerDependencies(
	deps: WorktreeSyncEngineDeps,
	source: string,
	destination: string,
	names: readonly string[],
	receiptFile: string,
): Promise<void> {
	if (!names.length) return;
	const worktreeIdentity = await fileIdentity(destination);
	if (!worktreeIdentity) throw new Error("Worker worktree is missing or replaced");
	const directories: DependencyDirectory[] = [];
	try {
		for (const name of names) {
			const gitOptions = { cwd: destination, signal: deps.signal, timeout: 15_000, maxBuffer: 16 * 1024 };
			const path = join(destination, name);
			// Exclusive creation keeps rollback from touching entries owned by the checkout or another caller.
			await mkdir(path);
			const directory: DependencyDirectory = { name, identity: await fileIdentity(path), links: [] };
			directories.push(directory);
			const ignored = await deps.exec("git", ["check-ignore", "--quiet", "--", `${name}/`], gitOptions);
			if (ignored.code !== 0) throw new Error(`${name} is not ignored in the lane checkout`);
			for await (const entry of await opendir(join(source, name))) {
				deps.signal?.throwIfAborted();
				const target = join(entry.parentPath, entry.name);
				const link = join(path, entry.name);
				await symlink(target, link, (await stat(target)).isDirectory() ? "dir" : "file");
				directory.links.push({ name: entry.name, identity: await fileIdentity(link, "link"), target });
			}
			const status = await deps.exec("git", ["status", "--porcelain", "--", name], gitOptions);
			if (status.code !== 0 || status.stdout.trim()) throw new Error(`${name} is visible in lane Git status`);
		}
		await writeFileAtomic(receiptFile, JSON.stringify({ worktreeIdentity, directories }));
	} catch (error) {
		if (directories.length) {
			try {
				await removeRecordedDirectories(destination, worktreeIdentity, directories);
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], "Worker dependency linking and rollback failed");
			}
		}
		throw error;
	}
}

interface DependencyDirectory {
	name: string;
	identity: string;
	links: { name: string; identity: string; target: string }[];
}

async function fileIdentity(path: string, kind: "link" | "directory" = "directory"): Promise<string> {
	const entry = await lstat(path, { bigint: true }).catch(ignoreMissing);
	return entry && (kind === "link" ? entry.isSymbolicLink() : entry.isDirectory())
		? dependencyEntryIdentity(entry)
		: "";
}

/** The receipt lives in the repo registry, outside the lane checkout. */
export function workerDependencyReceipt(
	lanesDir: string,
	lane: Pick<LaneRegistration, "laneKey" | "createdAt">,
): string {
	const creation = sha256Hex(lane.createdAt).slice(0, 16);
	return join(lanesDir, `${lane.laneKey}-${creation}.dependency-links`);
}

/** Incomplete or unreadable provisioning receipts never admit a worker binding. */
export async function workerDependenciesReady(receiptFile: string): Promise<boolean> {
	try {
		const raw = await readFile(receiptFile, "utf8").catch(ignoreMissing);
		if (raw === undefined) return true;
		const receipt: unknown = JSON.parse(raw);
		if (
			typeof receipt !== "object" ||
			receipt === null ||
			!("worktreeIdentity" in receipt) ||
			typeof receipt.worktreeIdentity !== "string"
		)
			return false;
		return "mode" in receipt
			? receipt.mode === "snapshot" &&
					"complete" in receipt &&
					receipt.complete === true &&
					"entries" in receipt &&
					Array.isArray(receipt.entries)
			: "directories" in receipt && Array.isArray(receipt.directories);
	} catch {
		return false;
	}
}

async function removeRecordedDirectories(
	worktreePath: string,
	worktreeIdentity: string,
	directories: readonly DependencyDirectory[],
): Promise<void> {
	// Linking requires Linux mount evidence. Directory descriptors keep cleanup anchored even if a lane path is renamed.
	const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
	await using worktree = await open(worktreePath, flags);
	if (dependencyEntryIdentity(await worktree.stat({ bigint: true })) !== worktreeIdentity) {
		throw new Error("Worker worktree was replaced");
	}
	for (const directory of directories) {
		if (!INSTALLED_DEPENDENCY_DIRECTORIES.includes(directory.name) || !directory.identity) {
			throw new Error("Invalid worker dependency receipt");
		}
		const path = join(`/proc/self/fd/${worktree.fd}`, directory.name);
		await using opened = await open(path, flags).catch(ignoreMissing);
		if (!opened) continue;
		if (dependencyEntryIdentity(await opened.stat({ bigint: true })) !== directory.identity) {
			throw new Error(`Worker dependency directory was replaced: ${directory.name}`);
		}
		const anchor = `/proc/self/fd/${opened.fd}`;
		const links = new Map(directory.links.map((link) => [link.name, link]));
		const entries = await readdir(anchor);
		const ownedLinkAt = (name: string) => {
			const link = links.get(name);
			const child = join(anchor, name);
			const entry = lstatSync(child, { bigint: true });
			if (
				!entry.isSymbolicLink() ||
				dependencyEntryIdentity(entry) !== link?.identity ||
				readlinkSync(child) !== link.target
			) {
				throw new Error(`Worker dependency directory contains an unowned entry: ${directory.name}/${name}`);
			}
			return child;
		};
		// Check the whole layout first, then revalidate immediately before each nonrecursive deletion.
		for (const name of entries) ownedLinkAt(name);
		for (const name of entries) unlinkSync(ownedLinkAt(name));
		if (dependencyEntryIdentity(lstatSync(path, { bigint: true })) !== directory.identity) {
			throw new Error(`Worker dependency directory was replaced: ${directory.name}`);
		}
		rmdirSync(path);
	}
}

/** Remove only recorded dependency entries, preserving the checkout when no ownership receipt exists. */
export async function unlinkWorkerDependencies(worktreePath: string, receiptFile: string): Promise<void> {
	const raw = await readFile(receiptFile, "utf8").catch(ignoreMissing);
	if (raw === undefined) return;
	const receipt = JSON.parse(raw) as
		| WorkerDependencySnapshot
		| {
				mode?: undefined;
				worktreeIdentity: string;
				directories: DependencyDirectory[];
		  };
	if (receipt.mode === "snapshot") {
		const root = await realpath(worktreePath);
		const mounts = await linuxMountRows();
		if (!mounts.length || mounts.some(({ target }) => covers(root, target)))
			throw new Error("Cannot release a dependency snapshot with unknown or nested mounts");
		await unlinkWorkerDependencySnapshot(worktreePath, receipt);
	} else await removeRecordedDirectories(worktreePath, receipt.worktreeIdentity, receipt.directories);
	await unlink(receiptFile);
}
