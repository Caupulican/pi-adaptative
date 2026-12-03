/** Links only ignored dependencies backed by a demonstrably read-only mount. */
import { lstat, mkdir, opendir, readFile, readlink, realpath, rmdir, stat, symlink, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { WorktreeSyncEngineDeps } from "./git-engine.ts";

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

export async function readOnlyDependencies(
	root: string,
	names: readonly string[],
	signal?: AbortSignal,
): Promise<boolean> {
	// shortcut: require kernel mount evidence on Linux; add another platform's equivalent before allowing its links.
	if (process.platform !== "linux") return false;
	try {
		const mountRows = (await readFile("/proc/self/mountinfo", "utf8"))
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
): Promise<void> {
	const links: string[] = [];
	const directories: string[] = [];
	try {
		for (const name of names) {
			const gitOptions = { cwd: destination, signal: deps.signal, timeout: 15_000, maxBuffer: 16 * 1024 };
			const path = join(destination, name);
			// Exclusive creation keeps rollback from touching entries owned by the checkout or another caller.
			await mkdir(path);
			directories.push(path);
			const ignored = await deps.exec("git", ["check-ignore", "--quiet", "--", `${name}/`], gitOptions);
			if (ignored.code !== 0) throw new Error(`${name} is not ignored in the lane checkout`);
			for await (const entry of await opendir(join(source, name))) {
				deps.signal?.throwIfAborted();
				const target = join(entry.parentPath, entry.name);
				const link = join(path, entry.name);
				await symlink(target, link, (await stat(target)).isDirectory() ? "dir" : "file");
				links.push(link);
			}
			const status = await deps.exec("git", ["status", "--porcelain", "--", name], gitOptions);
			if (status.code !== 0 || status.stdout.trim()) throw new Error(`${name} is visible in lane Git status`);
		}
	} catch (error) {
		await Promise.allSettled(links.map((path) => unlink(path)));
		await Promise.allSettled(directories.map((path) => rmdir(path)));
		throw error;
	}
}
