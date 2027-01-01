import { fchmodSync, promises as fs, readSync, symlinkSync, writeSync } from "node:fs";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WorkerLaneIsolation } from "../src/core/delegation/worker-lane-isolation.ts";
import {
	createDefaultWorktreeSyncExec,
	releaseLane,
	runGit,
	type WorktreeSyncEngineDeps,
} from "../src/core/worktree-sync/git-engine.ts";
import { unlinkWorkerDependencies } from "../src/core/worktree-sync/worker-dependency-links.ts";
import { snapshotWorkerDependencies } from "../src/core/worktree-sync/worker-dependency-snapshot.ts";
import { bindWorkerLaneByPath, discardUnusedWorkerLane } from "../src/core/worktree-sync/worker-lane.ts";

vi.mock("node:fs/promises", async (load) => {
	const original = await load<typeof import("node:fs/promises")>();
	return { ...original, copyFile: vi.fn(original.copyFile) };
});

vi.mock("node:fs", async (load) => {
	const original = await load<typeof import("node:fs")>();
	return {
		...original,
		fchmodSync: vi.fn(original.fchmodSync),
		readSync: vi.fn(original.readSync),
		symlinkSync: vi.fn(original.symlinkSync),
		writeSync: vi.fn(original.writeSync),
	};
});

type BufferIo = (
	fd: number,
	buffer: NodeJS.ArrayBufferView,
	offset?: number | null,
	length?: number | null,
	position?: number | null,
) => number;
const asWriteSync = (fn: BufferIo) => fn as unknown as typeof writeSync;
const asReadSync = (fn: BufferIo) => fn as unknown as typeof readSync;

const largeFile = "x".repeat(64 * 1024 + 1);

async function fixture(contents = "original") {
	const root = await mkdtemp(join(tmpdir(), "pi-worker-snapshot-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const source = join(root, "source");
	const lane = join(root, "lane");
	const receipt = join(root, "receipt.json");
	const dependency = join("node_modules", "dep", "index.js");
	await mkdir(join(source, "node_modules", "dep"), { recursive: true });
	await mkdir(lane);
	await writeFile(join(source, dependency), contents);
	const deps: WorktreeSyncEngineDeps = {
		cwd: source,
		worktreesBaseDir: join(root, "worktrees"),
		options: { maxLanes: 1 },
		exec: async () => ({
			code: 0,
			stdout: "",
			stderr: "",
			killed: false,
			stdoutTruncated: false,
			stderrTruncated: false,
		}),
	};
	return { root, source, lane, receipt, dependency, deps };
}

describe.skipIf(process.platform !== "linux")("private worker dependency snapshots", () => {
	it("uses captured bytes for empty and single-chunk files and the kernel copy above that boundary", async () => {
		const { source, lane, receipt, dependency, deps } = await fixture(largeFile);
		const folder = join("node_modules", "dep");
		const bytes = Buffer.alloc(64 * 1024, 0xad);
		await writeFile(join(source, folder, "empty"), "");
		await writeFile(join(source, folder, "binary"), bytes);
		await chmod(join(source, folder, "binary"), 0o755);
		vi.mocked(copyFile).mockClear();
		vi.mocked(writeSync).mockClear();
		await snapshotWorkerDependencies(deps, source, lane, receipt);
		expect(copyFile).toHaveBeenCalledTimes(1);
		expect(writeSync).toHaveBeenCalledTimes(1);
		expect(await readFile(join(lane, dependency), "utf8")).toBe(largeFile);
		expect((await readFile(join(lane, folder, "binary"))).equals(bytes)).toBe(true);
		expect((await lstat(join(lane, folder, "binary"))).mode & 0o777).toBe(0o755);
		expect((await lstat(join(lane, folder, "empty"))).size).toBe(0);
		await unlinkWorkerDependencies(lane, receipt);
	});

	it("retains an altered small file even if the replacement bytes have the expected length", async () => {
		const { source, lane, receipt, dependency, deps } = await fixture();
		const original = await vi.importActual<typeof import("node:fs")>("node:fs");
		let altered = false;
		await vi.mocked(writeSync).withImplementation(
			asWriteSync((fd) => {
				altered = true;
				return original.writeSync(fd, "modified");
			}),
			async () => {
				await expect(snapshotWorkerDependencies(deps, source, lane, receipt)).rejects.toThrow(/rollback failed/);
			},
		);
		expect(altered).toBe(true);
		expect(await readFile(join(lane, dependency), "utf8")).toBe("modified");
		expect(await readFile(join(source, dependency), "utf8")).toBe("original");
		expect(JSON.parse(await readFile(receipt, "utf8")).complete).toBe(false);
	});

	it("completes small-file snapshots across short reads and short writes without losing bytes", async () => {
		const contents = "0123456789abcdef";
		const { source, lane, receipt, dependency, deps } = await fixture(contents);
		const original = await vi.importActual<typeof import("node:fs")>("node:fs");
		let readCalls = 0;
		let writeCalls = 0;
		await vi.mocked(readSync).withImplementation(
			asReadSync((fd, buffer, offset, length, position) => {
				if (original.realpathSync(`/proc/self/fd/${fd}`) === join(source, dependency)) {
					readCalls++;
					return original.readSync(fd, buffer, offset ?? 0, Math.min(length ?? 0, 3), position ?? null);
				}
				return original.readSync(fd, buffer, offset ?? 0, length ?? buffer.byteLength, position ?? null);
			}),
			async () => {
				await vi.mocked(writeSync).withImplementation(
					asWriteSync((fd, buffer, offset, length, position) => {
						if (original.realpathSync(`/proc/self/fd/${fd}`) === join(lane, dependency)) {
							writeCalls++;
							return original.writeSync(fd, buffer, offset ?? 0, Math.min(length ?? 0, 3), position);
						}
						return original.writeSync(fd, buffer, offset ?? 0, length ?? buffer.byteLength, position);
					}),
					async () => {
						await snapshotWorkerDependencies(deps, source, lane, receipt);
					},
				);
			},
		);
		expect(readCalls).toBeGreaterThan(4);
		expect(writeCalls).toBeGreaterThan(4);
		expect(await readFile(join(lane, dependency), "utf8")).toBe(contents);
		await unlinkWorkerDependencies(lane, receipt);
	});

	it.each(["abort", "source-change", "write-error", "write-before"])(
		"rolls back owned small-file copies after %s without retaining the lane dependencies",
		async (failure) => {
			const { source, lane, receipt, dependency, deps } = await fixture();
			const original = await vi.importActual<typeof import("node:fs")>("node:fs");
			const sibling = join("node_modules", "dep", "package.json");
			await writeFile(join(source, sibling), "{}");
			const controller = new AbortController();
			deps.signal = controller.signal;
			let failed = false;
			await vi.mocked(writeSync).withImplementation(
				asWriteSync((fd, buffer, offset, length, position) => {
					const target = original.realpathSync(`/proc/self/fd/${fd}`) === join(lane, dependency);
					if (target && failure === "write-before") {
						failed = true;
						throw new Error("write refused");
					}
					const written = original.writeSync(fd, buffer, offset ?? 0, length ?? buffer.byteLength, position);
					if (!target) return written;
					failed = true;
					if (failure === "abort") controller.abort(new Error("cancel at write completion"));
					else if (failure === "source-change") original.writeFileSync(join(source, dependency), "source changed");
					else if (failure === "write-error") throw new Error("write completion failed");
					return written;
				}),
				async () => {
					await expect(snapshotWorkerDependencies(deps, source, lane, receipt)).rejects.toThrow();
				},
			);
			expect(failed).toBe(true);
			await expect(lstat(join(lane, "node_modules"))).rejects.toMatchObject({ code: "ENOENT" });
			await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await readFile(join(source, dependency), "utf8")).toBe(
				failure === "source-change" ? "source changed" : "original",
			);
			expect(await readFile(join(source, sibling), "utf8")).toBe("{}");
		},
	);

	it("preserves partial output when a small-file write stalls before completion", async () => {
		const { source, lane, receipt, dependency, deps } = await fixture("original");
		const original = await vi.importActual<typeof import("node:fs")>("node:fs");
		let writes = 0;
		await vi.mocked(writeSync).withImplementation(
			asWriteSync((fd, buffer, offset, length, position) => {
				if (original.realpathSync(`/proc/self/fd/${fd}`) !== join(lane, dependency))
					return original.writeSync(fd, buffer, offset ?? 0, length ?? buffer.byteLength, position);
				writes++;
				return writes === 1 ? original.writeSync(fd, buffer, offset ?? 0, 4, position) : 0;
			}),
			async () => {
				await expect(snapshotWorkerDependencies(deps, source, lane, receipt)).rejects.toThrow(/rollback failed/);
			},
		);
		expect(writes).toBe(2);
		expect(await readFile(join(lane, dependency), "utf8")).toBe("orig");
		expect(await readFile(join(source, dependency), "utf8")).toBe("original");
		expect(JSON.parse(await readFile(receipt, "utf8")).complete).toBe(false);
	});

	it.each(["replace", "modify"])("refuses a %s race during a small-file write", async (change) => {
		const { source, lane, receipt, dependency, deps } = await fixture();
		const original = await vi.importActual<typeof import("node:fs")>("node:fs");
		const copied = join(lane, dependency);
		const sibling = join("node_modules", "dep", "package.json");
		await writeFile(join(source, sibling), "{}");
		let raced = false;
		await vi.mocked(writeSync).withImplementation(
			asWriteSync((fd, buffer, offset, length, position) => {
				const written = original.writeSync(fd, buffer, offset ?? 0, length ?? buffer.byteLength, position);
				if (original.realpathSync(`/proc/self/fd/${fd}`) !== copied) return written;
				if (change === "replace") {
					const foreign = join(lane, "replacement");
					original.writeFileSync(foreign, "replaced");
					original.renameSync(foreign, copied);
				} else original.writeFileSync(copied, "modified");
				raced = true;
				return written;
			}),
			async () => {
				await expect(snapshotWorkerDependencies(deps, source, lane, receipt)).rejects.toThrow();
			},
		);
		expect(raced).toBe(true);
		expect(await readFile(copied, "utf8")).toBe(change === "replace" ? "replaced" : "modified");
		expect(await readFile(join(lane, sibling), "utf8")).toBe("{}");
		expect(await readFile(join(source, dependency), "utf8")).toBe("original");
		expect(JSON.parse(await readFile(receipt, "utf8")).complete).toBe(false);
	});

	it("preserves an in-place edit arriving right before final permissions are applied", async () => {
		const { source, lane, receipt, dependency, deps } = await fixture();
		const original = await vi.importActual<typeof import("node:fs")>("node:fs");
		const copied = join(lane, dependency);
		let raced = false;
		await vi.mocked(fchmodSync).withImplementation(
			(fd, mode) => {
				if (original.realpathSync(`/proc/self/fd/${fd}`) === copied) {
					original.writeFileSync(copied, "late in-place edit");
					raced = true;
				}
				original.fchmodSync(fd, mode);
			},
			async () => {
				await expect(snapshotWorkerDependencies(deps, source, lane, receipt)).rejects.toThrow(/rollback failed/);
			},
		);
		expect(raced).toBe(true);
		expect(await readFile(copied, "utf8")).toBe("late in-place edit");
		expect(await readFile(join(source, dependency), "utf8")).toBe("original");
		expect(JSON.parse(await readFile(receipt, "utf8")).complete).toBe(false);
	});

	it("stops immediately without mutating the lane when aborted during a materialization yield", async () => {
		const { source, lane, receipt, dependency, deps } = await fixture();
		const original = await vi.importActual<typeof import("node:fs")>("node:fs");
		await mkdir(join(source, "packages"), { recursive: true });
		await writeFile(join(source, "packages", "target.js"), "target");
		await rm(join(source, dependency));
		for (let i = 1; i <= 14; i++) {
			await symlink(
				"../../packages/target.js",
				join(source, "node_modules", "dep", `link-${String(i).padStart(2, "0")}`),
			);
		}
		const controller = new AbortController();
		deps.signal = controller.signal;
		let calls = 0;
		await vi.mocked(symlinkSync).withImplementation(
			(target, path, type) => {
				calls++;
				if (calls === 1) setImmediate(() => controller.abort(new Error("cancel at yield")));
				original.symlinkSync(target, path, type);
			},
			async () => {
				await expect(snapshotWorkerDependencies(deps, source, lane, receipt)).rejects.toThrow("cancel at yield");
			},
		);
		expect(calls).toBe(13);
		await expect(lstat(join(lane, "node_modules"))).rejects.toMatchObject({ code: "ENOENT" });
		await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it.each(["abort", "source-change", "copy-error", "copy-before"])(
		"rolls back owned copies after %s without retaining the lane dependencies",
		async (failure) => {
			const { source, lane, receipt, dependency, deps } = await fixture(largeFile);
			const sibling = join("node_modules", "dep", "package.json");
			await writeFile(join(source, sibling), "{}");
			const controller = new AbortController();
			deps.signal = controller.signal;
			let failed = false;
			await vi.mocked(copyFile).withImplementation(
				async (from, to, flags) => {
					const target = (await realpath(from)) === join(source, dependency);
					if (target && failure === "copy-before") {
						failed = true;
						throw new Error("copy refused");
					}
					await fs.copyFile(from, to, flags);
					if (!target) return;
					failed = true;
					if (failure === "abort") controller.abort(new Error("cancel at copy completion"));
					else if (failure === "source-change") await writeFile(join(source, dependency), "source changed");
					else if (failure === "copy-error") throw new Error("copy completion failed");
				},
				async () => {
					await expect(snapshotWorkerDependencies(deps, source, lane, receipt)).rejects.toThrow();
				},
			);
			expect(failed).toBe(true);
			await expect(lstat(join(lane, "node_modules"))).rejects.toMatchObject({ code: "ENOENT" });
			await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await readFile(join(source, dependency), "utf8")).toBe(
				failure === "source-change" ? "source changed" : largeFile,
			);
			expect(await readFile(join(source, sibling), "utf8")).toBe("{}");
		},
	);

	it("preserves partial output when a failed copy cannot prove its contents", async () => {
		const { source, lane, receipt, dependency, deps } = await fixture(largeFile);
		await vi.mocked(copyFile).withImplementation(
			async (from, to, flags) => {
				if ((await realpath(from)) !== join(source, dependency)) return fs.copyFile(from, to, flags);
				await writeFile(to, "partial");
				throw new Error("copy interrupted before completion");
			},
			async () => {
				await expect(snapshotWorkerDependencies(deps, source, lane, receipt)).rejects.toThrow(/rollback failed/);
			},
		);
		expect(await readFile(join(lane, dependency), "utf8")).toBe("partial");
		expect(await readFile(join(source, dependency), "utf8")).toBe(largeFile);
		expect(JSON.parse(await readFile(receipt, "utf8")).complete).toBe(false);
	});

	it.each(["replace", "modify"])("refuses a %s race before recording a copied file", async (change) => {
		const { source, lane, receipt, dependency, deps } = await fixture(largeFile);
		const copied = join(lane, dependency);
		const sibling = join("node_modules", "dep", "package.json");
		await writeFile(join(source, sibling), "{}");
		let raced = false;
		await vi.mocked(copyFile).withImplementation(
			async (from, to, flags) => {
				await fs.copyFile(from, to, flags);
				if ((await realpath(from)) !== join(source, dependency)) return;
				if (change === "replace") {
					const foreign = join(lane, "replacement");
					await writeFile(foreign, "replaced");
					await rename(foreign, copied);
				} else await writeFile(copied, "modified");
				raced = true;
			},
			async () => {
				await expect(snapshotWorkerDependencies(deps, source, lane, receipt)).rejects.toThrow();
			},
		);
		expect(raced).toBe(true);
		expect(await readFile(copied, "utf8")).toBe(change === "replace" ? "replaced" : "modified");
		expect(await readFile(join(lane, sibling), "utf8")).toBe("{}");
		expect(await readFile(join(source, dependency), "utf8")).toBe(largeFile);
		expect(JSON.parse(await readFile(receipt, "utf8")).complete).toBe(false);
	});

	it("leaves ignored workspace build output for the lane build", async () => {
		const { source, lane, receipt, deps } = await fixture();
		const output = join("packages", "workspace", "dist", "cli.js");
		await mkdir(join(source, "packages", "workspace", "dist"), { recursive: true });
		await writeFile(join(source, output), "source build");
		await mkdir(join(lane, "packages", "workspace"), { recursive: true });
		await symlink(join(source, output), join(source, "node_modules", "cli"));
		const result = await snapshotWorkerDependencies(deps, source, lane, receipt);
		expect(result.buildRequired).toEqual([output]);
		const cli = join(lane, "node_modules", "cli");
		expect(await readlink(cli)).toBe(join("..", output));
		await expect(lstat(join(lane, output))).rejects.toMatchObject({ code: "ENOENT" });
		await mkdir(join(lane, "packages", "workspace", "dist"));
		await writeFile(join(lane, output), "lane build");
		expect(await readFile(cli, "utf8")).toBe("lane build");
		expect(await readFile(join(source, output), "utf8")).toBe("source build");
	});

	it("rejects workspace links through an external lane ancestor even when the output is missing", async () => {
		const { root, source, lane, receipt, deps } = await fixture();
		const output = join("packages", "workspace", "dist", "cli.js");
		await mkdir(join(source, "packages", "workspace", "dist"), { recursive: true });
		await writeFile(join(source, output), "source build");
		await symlink(join(source, output), join(source, "node_modules", "cli"));
		await mkdir(join(lane, "packages"));
		await symlink(root, join(lane, "packages", "workspace"));
		await expect(snapshotWorkerDependencies(deps, source, lane, receipt)).rejects.toThrow();
		await expect(lstat(join(lane, "node_modules", "cli"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(await realpath(join(lane, "packages", "workspace"))).toBe(root);
	});

	it("provisions only explicit worktrees, rebases workspace and bin links, and releases clean lanes", async () => {
		const { source, dependency, deps } = await fixture();
		deps.exec = createDefaultWorktreeSyncExec();
		const git = async (...args: string[]) => {
			const result = await runGit(deps, source, args);
			expect(result.code, result.stderr).toBe(0);
		};
		await git("init", "-q", "-b", "main");
		await writeFile(join(source, ".gitignore"), "node_modules/\ndist/\n");
		await mkdir(join(source, "packages", "workspace"), { recursive: true });
		await writeFile(join(source, "packages", "workspace", "index.js"), "workspace");
		await git("add", ".gitignore", "packages");
		await git(
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"-c",
			"commit.gpgsign=false",
			"-c",
			"core.hooksPath=/dev/null",
			"commit",
			"-qm",
			"fixture",
		);
		const modules = join(source, "node_modules");
		await mkdir(join(modules, "@scope"));
		await symlink("../../packages/workspace", join(modules, "@scope", "workspace"));
		await mkdir(join(modules, ".bin"));
		await symlink(join(source, dependency), join(modules, ".bin", "example"));
		const output = join("packages", "workspace", "dist", "cli.js");
		await mkdir(join(source, "packages", "workspace", "dist"));
		await writeFile(join(source, output), "source build");
		await symlink(join(source, output), join(modules, ".bin", "workspace"));
		const notifyParent = vi.fn();
		const isolation = new WorkerLaneIsolation({
			engineDeps: () => deps,
			isolateByDefault: () => true,
			notifyParent,
			warn: () => {},
		});
		const fallback = { kind: "shared", reason: "dependencies_installed_in_checkout" };
		await expect(isolation.create(source)).resolves.toMatchObject(fallback);
		deps.options = { ...deps.options, linkDependencies: true };
		await expect(isolation.create(source, "worktree")).resolves.toMatchObject(fallback);
		deps.options = { ...deps.options, linkDependencies: false };
		// A clean refusal releases the reservation, so the single available lane can be retried.
		const realExec = deps.exec;
		let blockedBind: string | undefined;
		let failedLane: string | undefined;
		deps.exec = async (command, args, options) => {
			if (args[0] === "check-ignore" && options.cwd !== source) {
				failedLane = options.cwd;
				blockedBind = (await bindWorkerLaneByPath({ ...deps, exec: realExec }, options.cwd, "early"))?.code;
				return { ...(await realExec(command, args, options)), code: 1 };
			}
			return realExec(command, args, options);
		};
		await expect(isolation.create(source, "worktree")).resolves.toMatchObject({
			kind: "shared",
			reason: "git_error",
		});
		expect(blockedBind).toBe("store_error");
		expect(failedLane).toBeDefined();
		await expect(lstat(failedLane!)).rejects.toMatchObject({ code: "ENOENT" });
		deps.exec = realExec;
		const created = await isolation.create(source, "worktree");
		if (created.kind !== "isolated") throw new Error(created.message);
		expect(created.buildRequired).toEqual([output]);
		expect(notifyParent).not.toHaveBeenCalled();
		const path = created.worktreePath;
		expect(await realpath(join(path, "node_modules", "@scope", "workspace"))).toBe(
			join(path, "packages", "workspace"),
		);
		expect(await realpath(join(path, "node_modules", ".bin", "example"))).toBe(join(path, dependency));
		expect(await readFile(join(path, dependency), "utf8")).toBe("original");
		await expect(discardUnusedWorkerLane(deps, path)).resolves.toMatchObject({ code: "released" });
		await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(join(source, dependency), "utf8")).toBe("original");

		const dirty = await isolation.create(source, "worktree");
		if (dirty.kind !== "isolated") throw new Error(dirty.message);
		const cache = join(dirty.worktreePath, "node_modules", ".cache");
		await writeFile(cache, "tool output");
		const laneKey = dirty.laneKey;
		await expect(isolation.release(dirty.worktreePath, "worker", "attempt")).resolves.toMatchObject({
			kind: "abandoned",
			laneKey,
			cause: expect.stringContaining("yes-discard-lane"),
		});
		expect(await readFile(cache, "utf8")).toBe("tool output");
		await writeFile(join(dirty.worktreePath, dependency), "private change");
		await expect(releaseLane(deps, { laneKey, confirm: "yes" })).resolves.toMatchObject({
			code: "lane_unlanded_work",
		});
		const discard = { laneKey, confirm: "yes-discard-lane" };
		const modulesPath = join(dirty.worktreePath, "node_modules");
		const saved = join(dirty.worktreePath, "node_modules.saved");
		await rename(modulesPath, saved);
		await symlink(modules, modulesPath);
		await expect(releaseLane(deps, discard)).resolves.toMatchObject({
			code: "git_error",
			message: expect.stringContaining("root was replaced"),
		});
		await rm(modulesPath);
		await rename(saved, modulesPath);
		await expect(releaseLane(deps, discard)).resolves.toMatchObject({ code: "released" });
		await expect(lstat(dirty.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(join(source, dependency), "utf8")).toBe("original");
	});

	it("keeps worker writes private and preserves the modified copy on cleanup", async () => {
		const { source, lane, receipt, dependency, deps } = await fixture();
		const sibling = join("node_modules", "dep", "package.json");
		await writeFile(join(source, sibling), "{}");
		await snapshotWorkerDependencies(deps, source, lane, receipt);
		await writeFile(join(lane, dependency), "lane change");
		expect(await readFile(join(source, dependency), "utf8")).toBe("original");
		await expect(unlinkWorkerDependencies(lane, receipt)).rejects.toThrow(/changed/);
		expect(await readFile(join(lane, dependency), "utf8")).toBe("lane change");
		expect(await readFile(join(lane, sibling), "utf8")).toBe("{}");
		expect(JSON.parse(await readFile(receipt, "utf8"))).toMatchObject({ mode: "snapshot", complete: true });
	});

	it("preserves interrupted snapshots with incomplete ownership receipts", async () => {
		const { source, lane, receipt, dependency, deps } = await fixture();
		await snapshotWorkerDependencies(deps, source, lane, receipt);
		const captured = JSON.parse(await readFile(receipt, "utf8"));
		await writeFile(receipt, JSON.stringify({ ...captured, complete: false, entries: [] }));
		await expect(unlinkWorkerDependencies(lane, receipt)).rejects.toThrow(/interrupted/);
		expect(await readFile(join(lane, dependency), "utf8")).toBe("original");
		expect(JSON.parse(await readFile(receipt, "utf8")).complete).toBe(false);
	});

	it("refuses unowned additions before unlinking siblings or following external links", async () => {
		const { source, lane, receipt, dependency, deps } = await fixture();
		await snapshotWorkerDependencies(deps, source, lane, receipt);
		const link = join(lane, "node_modules", "unexpected");
		await symlink(source, link);
		await expect(unlinkWorkerDependencies(lane, receipt)).rejects.toThrow(/unowned/);
		expect(await realpath(link)).toBe(source);
		expect(await readFile(join(lane, dependency), "utf8")).toBe("original");
		expect(await readFile(join(source, dependency), "utf8")).toBe("original");
	});

	it("rejects source links that resolve outside the repository", async () => {
		const { root, source, lane, receipt, deps } = await fixture();
		await symlink(root, join(source, "node_modules", "escape"));
		await expect(snapshotWorkerDependencies(deps, source, lane, receipt)).rejects.toThrow(/outside/);
		await expect(lstat(join(lane, "node_modules"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("preserves a completed file modified during the final Git check and refuses publication", async () => {
		const { source, lane, receipt, dependency, deps } = await fixture();
		const exec = deps.exec;
		deps.exec = async (command, args, options) => {
			if (args[0] === "status") await writeFile(join(lane, dependency), "late edit");
			return exec(command, args, options);
		};
		await expect(snapshotWorkerDependencies(deps, source, lane, receipt)).rejects.toThrow();
		expect(JSON.parse(await readFile(receipt, "utf8")).complete).toBe(false);
		expect(await readFile(join(lane, dependency), "utf8")).toBe("late edit");
	});

	it("rolls back an abort arriving as the final Git check completes", async () => {
		const { source, lane, receipt, dependency, deps } = await fixture();
		const controller = new AbortController();
		deps.signal = controller.signal;
		const exec = deps.exec;
		deps.exec = async (command, args, options) => {
			const result = await exec(command, args, options);
			if (args[0] === "status") {
				expect(await readFile(join(lane, dependency), "utf8")).toBe("original");
				controller.abort(new Error("cancel after copy"));
			}
			return result;
		};
		await expect(snapshotWorkerDependencies(deps, source, lane, receipt)).rejects.toThrow("cancel after copy");
		await expect(lstat(join(lane, "node_modules"))).rejects.toMatchObject({ code: "ENOENT" });
		await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(join(source, dependency), "utf8")).toBe("original");
	});
});

it.skipIf(process.platform !== "linux")(
	"rejects Git metadata and dependency root aliases before writing a snapshot",
	async () => {
		const { source, lane, receipt, deps } = await fixture();
		await mkdir(join(source, ".git"));
		await symlink("../.git", join(source, "node_modules", "metadata"));
		await expect(snapshotWorkerDependencies(deps, source, lane, receipt)).rejects.toThrow(/outside/);
		const alias = join(source, "alias");
		await mkdir(alias);
		await symlink("../node_modules", join(alias, "node_modules"));
		await expect(snapshotWorkerDependencies(deps, alias, lane, receipt)).rejects.toThrow(/real directory/);
		await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
	},
);
