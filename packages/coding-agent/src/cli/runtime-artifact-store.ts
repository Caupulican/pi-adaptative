import {
	type BigIntStats,
	chmodSync,
	constants,
	linkSync,
	lstatSync,
	mkdirSync,
	realpathSync,
	symlinkSync,
} from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { PiSelfLaunchTarget } from "../core/process-matrix/resume-launcher.ts";
import { normalizeSelfLaunchTarget } from "../core/process-matrix/self-launch-target.ts";
import { readBoundedDirectoryNamesSync } from "../core/util/bounded-file.ts";
import { pathErrorCode } from "../core/util/filesystem-errors.ts";
import { isRelativeContained, pathContains } from "../kernel/utils/paths.ts";
import { sha256Hex } from "../kernel/utils/sha256.ts";

export interface RuntimeOrigin {
	root: string;
	entries: readonly string[];
	target: PiSelfLaunchTarget;
}

export const MAX_RUNTIME_ARTIFACT_ENTRIES = 100_000;

/** A file whose version keeps changing while it is copied is retried this many times before capture fails. */
export const RUNTIME_FILE_CAPTURE_ATTEMPTS = 3;

/** A pool entry younger than this is never pruned: a concurrent capture may be about to link it. */
const POOL_PRUNE_GRACE_MS = 10 * 60_000;

/** The version of a source file a pool entry was copied from: same inode, size, times and mode. */
function fileVersion(stat: BigIntStats): string {
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}`;
}

/**
 * Copies code and dependencies into immutable rollback generations; never hard-links a mutable source
 * file into one.
 *
 * A capture publishes its verified, read-only copy to the pool. Other captures link that copy into
 * their generations. Concurrent publishers can keep independent copies of the same version. An old
 * pool entry is pruned only when no generation links it.
 */
export class RuntimeArtifactStore {
	private readonly origin: RuntimeOrigin | (() => Promise<RuntimeOrigin>);
	private readonly directory: string;
	private readonly pool: string | undefined;
	private readonly owned = new Map<string, PiSelfLaunchTarget>();
	private captures = 0;
	private pruning: Promise<void> = Promise.resolve();
	private pruneError: unknown;

	constructor(origin: RuntimeOrigin | (() => Promise<RuntimeOrigin>), directory: string, pool?: string) {
		this.origin = origin;
		this.directory = directory;
		this.pool = pool;
	}

	/**
	 * Waits for background pool pruning and reports its first failure. Pruning never delays a launch;
	 * the supervisor settles it when it ends.
	 */
	async settle(): Promise<void> {
		await this.pruning;
		if (this.pruneError !== undefined) throw this.pruneError;
	}

	async capture(): Promise<string> {
		if (this.owned.size + this.captures >= 3) throw new Error("Runtime artifact retention limit reached.");
		this.captures++;
		try {
			return await this.captureGeneration();
		} finally {
			this.captures--;
		}
	}

	private async captureGeneration(): Promise<string> {
		const origin = typeof this.origin === "function" ? await this.origin() : this.origin;
		const root = await realpath(origin.root);
		const args = normalizeSelfLaunchTarget(origin.target, origin.root).argsPrefix;
		const artifact = await mkdtemp(join(this.directory, "generation-"));
		const remap = (argument: string): string => {
			if (argument.startsWith("file:")) return pathToFileURL(remap(fileURLToPath(argument))).href;
			const inline = /^(--(?:import|require|loader|experimental-loader))=(.*)$/.exec(argument);
			if (inline) return `${inline[1]}=${remap(inline[2])}`;
			return isAbsolute(argument) && pathContains(origin.root, argument)
				? join(artifact, relative(origin.root, argument))
				: argument;
		};
		this.owned.set(artifact, {
			executable: pathContains(origin.root, origin.target.executable)
				? remap(origin.target.executable)
				: join(artifact, ".host", basename(origin.target.executable)),
			argsPrefix: args.map(remap),
		});
		let entries = 0;
		let bytes = 0;
		const copies: Array<{ source: string; target: string; stat: BigIntStats }> = [];
		const links: string[] = [];
		const inside = (path: string): string => {
			const child = relative(root, path);
			if (!isRelativeContained(child))
				throw new Error(`Runtime dependency points outside the captured root: ${path}`);
			return child;
		};
		const visit = (source: string, destination: string, depth: number): void => {
			if (basename(dirname(source)) === "node_modules" && [".cache", ".vite"].includes(basename(source))) return;
			if (++entries > MAX_RUNTIME_ARTIFACT_ENTRIES || depth > 64)
				throw new Error("Runtime snapshot entry/depth limit exceeded.");
			const stat = lstatSync(source, { bigint: true });
			if (stat.isSymbolicLink()) {
				// Match fs/promises.realpath's native spelling (Windows 8.3 aliases differ otherwise).
				const resolved = realpathSync.native(source);
				const target = join(artifact, inside(resolved));
				const type = lstatSync(resolved).isDirectory() ? "junction" : "file";
				symlinkSync(
					process.platform === "win32" ? target : relative(dirname(destination), target),
					destination,
					type,
				);
				links.push(destination);
			} else if (stat.isDirectory()) {
				// The origin can be a read-only installed release (0555). A snapshot is privately
				// staged and must still be able to create its descendants, so preserve the source
				// mode while ensuring the owning process can traverse and populate the copy.
				mkdirSync(destination, { recursive: true, mode: Number(stat.mode) | 0o700 });
				for (const child of readBoundedDirectoryNamesSync(
					source,
					Math.max(1, MAX_RUNTIME_ARTIFACT_ENTRIES - entries),
					"Runtime directory",
				))
					visit(join(source, child), join(destination, child), depth + 1);
			} else if (stat.isFile()) {
				bytes += Number(stat.size);
				if (bytes > 1024 * 1024 * 1024) throw new Error("Runtime snapshot exceeds 1 GiB.");
				copies.push({ source, target: destination, stat });
			} else throw new Error(`Unsupported runtime file type: ${source}`);
		};
		try {
			for (const entry of origin.entries) {
				const source = resolve(root, entry);
				const child = inside(source);
				await mkdir(dirname(join(artifact, child)), { recursive: true });
				visit(source, join(artifact, child), 0);
			}
			if (!pathContains(origin.root, origin.target.executable)) {
				await mkdir(join(artifact, ".host"));
				visit(
					await realpath(origin.target.executable),
					join(artifact, ".host", basename(origin.target.executable)),
					0,
				);
			}
			// Fixed-width I/O: no unbounded Promise.all over a dependency tree.
			let index = 0;
			const shards = new Set<string>();
			// A generation can link immutable copies only on the same device.
			const pool = this.pool;
			let created: string | undefined;
			let linkable: string | undefined;
			if (pool) {
				created = await mkdir(pool, { recursive: true });
				const [cache, generation] = await Promise.all([lstat(pool), lstat(artifact)]);
				if (cache.dev === generation.dev) linkable = pool;
			}
			const results = await Promise.allSettled(
				Array.from({ length: 8 }, async () => {
					for (;;) {
						const item = copies[index++];
						if (!item) break;
						await this.materialize(item.source, item.target, item.stat, linkable, shards);
					}
				}),
			);
			for (const result of results) if (result.status === "rejected") throw result.reason;
			for (const link of links) await realpath(link);
			// A pool created for this capture has no old entries to sweep.
			if (pool && !created)
				this.pruning = this.pruning.then(() =>
					this.prunePool(pool).catch((error: unknown) => {
						this.pruneError ??= error;
					}),
				);
			return artifact;
		} catch (error) {
			await this.retire(artifact);
			throw error;
		}
	}

	/**
	 * Places one consistent version of `source` at `target`. A file that changes while it is copied is
	 * copied again: the snapshot needs one version of each file, and an editor saving during a launch is
	 * not a reason to abort it. It fails, naming the file, only when the file never holds still.
	 */
	private async materialize(
		source: string,
		target: string,
		initialStat: BigIntStats,
		pool: string | undefined,
		shards: Set<string>,
	): Promise<void> {
		for (let attempt = 1; attempt <= RUNTIME_FILE_CAPTURE_ATTEMPTS; attempt++) {
			const before = attempt === 1 ? initialStat : await lstat(source, { bigint: true });
			if (!before.isFile()) throw new Error(`Runtime source is no longer a regular file: ${source}`);
			const version = fileVersion(before);
			let pooled: string | undefined;
			if (pool) {
				const key = sha256Hex(version);
				const shard = join(pool, key.slice(0, 2));
				pooled = join(shard, key);
				if (this.linkPooled(pooled, target)) return;
				if (!shards.has(shard)) {
					await mkdir(shard, { recursive: true });
					shards.add(shard);
				}
			}
			await copyFile(source, target, constants.COPYFILE_FICLONE);
			if (version !== fileVersion(lstatSync(source, { bigint: true }))) {
				await rm(target, { force: true });
				continue;
			}
			if (pooled) {
				// Publish only the verified, read-only copy; a concurrent capture may already hold this version.
				chmodSync(target, Number(before.mode) & 0o555);
				try {
					linkSync(target, pooled);
				} catch (error) {
					if (pathErrorCode(error) !== "EEXIST") throw error;
				}
			}
			return;
		}
		throw new Error(
			`Runtime file kept changing during capture (${RUNTIME_FILE_CAPTURE_ATTEMPTS} attempts): ${source}`,
		);
	}

	/** Links a pooled copy into a generation; false when the pool does not hold it. */
	private linkPooled(pooled: string, target: string): boolean {
		try {
			linkSync(pooled, target);
			return true;
		} catch (error) {
			if (pathErrorCode(error) === "ENOENT") return false;
			throw error;
		}
	}

	/** Removes pool entries no live generation links, older than the grace window. */
	private async prunePool(pool: string): Promise<void> {
		const cutoff = Date.now() - POOL_PRUNE_GRACE_MS;
		await mkdir(pool, { recursive: true });
		for (const shard of await readdir(pool)) {
			const shardPath = join(pool, shard);
			for (const name of await readdir(shardPath)) {
				const entry = join(shardPath, name);
				const stat = await lstat(entry).catch((error: unknown) => {
					// Another supervisor can prune the same shared entry after readdir.
					if (pathErrorCode(error) !== "ENOENT") throw error;
				});
				if (stat && stat.nlink <= 1 && stat.mtimeMs < cutoff) await rm(entry, { force: true });
			}
		}
	}

	/** Remap loader paths as well as the CLI; a copied CLI with a live tsx loader is not a snapshot. */
	target(artifact: string): PiSelfLaunchTarget {
		const target = this.owned.get(artifact);
		if (!target) throw new Error("Runtime artifact is not owned by this supervisor.");
		return { executable: target.executable, argsPrefix: [...target.argsPrefix] };
	}

	async retire(artifact: string): Promise<void> {
		if (!this.owned.has(artifact)) throw new Error("Runtime artifact is not owned by this supervisor.");
		await rm(artifact, { recursive: true, force: true });
		this.owned.delete(artifact);
	}
}
