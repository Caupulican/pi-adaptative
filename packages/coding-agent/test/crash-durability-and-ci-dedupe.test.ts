import { execFileSync } from "node:child_process";
import {
	existsSync,
	promises as fsPromises,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, rename, unlink } from "fs/promises";
import { describe, expect, it, vi } from "vitest";
import { BotRootHostReader, pruneDeadBotRootHosts, publishBotRootHost } from "../src/core/bots/bot-root-hosts.ts";
import type { HostEventSink, HostEventSourceConnection } from "../src/core/events/host-event-contract.ts";
import { ObjectiveMutationLedger } from "../src/core/objective-execution/objective-mutation-ledger.ts";
import {
	RepositoryMutationObserver,
	type RepositoryWorkEvidenceJournal,
} from "../src/core/objective-execution/repository-mutation-observer.ts";
import { ProviderAdmissionLedger, providerAdmissionDir } from "../src/core/provider-admission/ledger.ts";
import { ProviderLimitStore } from "../src/core/provider-admission/limit-state.ts";
import { pruneOrphanedAtomicTempsSync } from "../src/core/provider-admission/record-storage.ts";
import { botRootHostsDir } from "../src/core/storage/agent-paths.ts";
import { localEditOperations } from "../src/core/tools/edit.ts";
import { FileMutationIdentityError } from "../src/core/tools/file-mutation-intent.ts";
import type { OpenEditFile } from "../src/core/tools/schemas/edit.ts";
import { createCiHostRuntime } from "../src/host/ci/ci-host-event-source.ts";
import type { CiProvider } from "../src/host/ci/ci-provider.ts";
import { resolveCiGitPaths } from "../src/host/ci/ci-status-record.ts";
import { atomicTemporaryOwnerPid, fsyncDirectory } from "../src/kernel/storage/atomic-file.ts";

vi.mock("fs/promises", async (load) => {
	const fs = await load<typeof import("fs/promises")>();
	return { ...fs, open: vi.fn(fs.open), rename: vi.fn(fs.rename), unlink: vi.fn(fs.unlink) };
});

function withTempDir(run: (dir: string) => void | Promise<void>): () => Promise<void> {
	return async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-f-durability-"));
		try {
			await run(dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};
}

function withOpenEdit(run: (opened: OpenEditFile, dir: string, path: string) => Promise<void>): () => Promise<void> {
	return withTempDir(async (dir) => {
		const path = join(dir, "current.txt");
		writeFileSync(path, "original");
		const opened = await localEditOperations.openFile(path);
		try {
			await run(opened, dir, path);
		} finally {
			await opened.close();
		}
	});
}

function initGitRepo(dir: string): void {
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
	writeFileSync(join(dir, "a.txt"), "hello\n");
	execFileSync("git", ["add", "a.txt"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-qm", "init"], { cwd: dir, stdio: "ignore" });
}

describe("F1a atomic-file helpers and edit durability", () => {
	it(
		"parses owner PID from atomic temporary names and fsyncs directories",
		withTempDir(async (dir) => {
			expect(atomicTemporaryOwnerPid("foo.json.4242.01234567-89ab-cdef-0123-456789abcdef.tmp")).toBe(4242);
			expect(atomicTemporaryOwnerPid("foo.json.0.01234567-89ab-cdef-0123-456789abcdef.tmp")).toBeUndefined();
			expect(atomicTemporaryOwnerPid("ordinary.json")).toBeUndefined();
			await expect(fsyncDirectory(dir)).resolves.toBeUndefined();
		}),
	);

	it(
		"atomically replaces regular files",
		withTempDir(async (dir) => {
			const regular = join(dir, "regular.txt");
			writeFileSync(regular, "old\n");
			const originalInode = lstatSync(regular, { bigint: true }).ino;
			const openedRegular = await localEditOperations.openFile(regular);
			try {
				await openedRegular.writeFile("new content\n");
				expect((await openedRegular.readFile()).toString("utf8")).toBe("new content\n");
			} finally {
				await openedRegular.close();
			}
			expect(readFileSync(regular, "utf8")).toBe("new content\n");
			expect(lstatSync(regular, { bigint: true }).ino).not.toBe(originalInode);
		}),
	);

	it("preserves a file symlink after editing through it", async ({ skip }) => {
		await withTempDir(async (dir) => {
			const target = join(dir, "target.txt");
			const link = join(dir, "link.txt");
			writeFileSync(target, "before\n");
			try {
				symlinkSync(target, link);
			} catch (error) {
				const { code, syscall } = error as NodeJS.ErrnoException;
				if (process.platform === "win32" && code === "EPERM" && syscall === "symlink") {
					return skip("Windows denied permission to create a file symlink");
				}
				throw error;
			}
			const openedLink = await localEditOperations.openFile(link);
			try {
				await openedLink.writeFile("after\n");
			} finally {
				await openedLink.close();
			}
			expect(lstatSync(link).isSymbolicLink()).toBe(true);
			expect(readFileSync(target, "utf8")).toBe("after\n");
		})();
	});

	it.runIf(process.platform === "win32")(
		"atomically replaces the target file through a Windows directory junction",
		withTempDir(async (dir) => {
			const target = join(dir, "real");
			const alias = join(dir, "alias");
			mkdirSync(target);
			symlinkSync(target, alias, "junction");
			const file = join(target, "file.txt");
			writeFileSync(file, "before\n");
			const before = lstatSync(file, { bigint: true }).ino;
			const opened = await localEditOperations.openFile(join(alias, "file.txt"));
			try {
				await opened.writeFile("after\n");
			} finally {
				await opened.close();
			}
			expect(lstatSync(alias).isSymbolicLink()).toBe(true);
			expect(lstatSync(file, { bigint: true }).ino).not.toBe(before);
			expect(readFileSync(file, "utf8")).toBe("after\n");
		}),
	);

	it(
		"edits a hardlinked file in place so both links stay on the same inode",
		withTempDir(async (dir) => {
			const first = join(dir, "hard-a.txt");
			const second = join(dir, "hard-b.txt");
			writeFileSync(first, "shared-old\n");
			linkSync(first, second);
			const beforeInode = lstatSync(first, { bigint: true }).ino;
			const openedHard = await localEditOperations.openFile(first);
			try {
				await openedHard.writeFile("shared-new\n");
			} finally {
				await openedHard.close();
			}
			expect(lstatSync(first, { bigint: true }).ino).toBe(beforeInode);
			expect(readFileSync(second, "utf8")).toBe("shared-new\n");
		}),
	);

	it(
		"refuses to overwrite a displaced edit handle or the replacement at its old path",
		withOpenEdit(async (opened, dir, path) => {
			const backup = join(dir, "backup.txt");
			renameSync(path, backup);
			writeFileSync(path, "replacement");
			await expect(opened.writeFile("stale edit")).rejects.toBeInstanceOf(FileMutationIdentityError);
			expect(readFileSync(backup, "utf8")).toBe("original");
			expect(readFileSync(path, "utf8")).toBe("replacement");
		}),
	);

	it(
		"classifies a moved file with no replacement as a stale edit",
		withOpenEdit(async (opened, dir, path) => {
			const backup = join(dir, "backup.txt");
			renameSync(path, backup);
			await expect(opened.writeFile("stale edit")).rejects.toBeInstanceOf(FileMutationIdentityError);
			expect(existsSync(path)).toBe(false);
			expect(readFileSync(backup, "utf8")).toBe("original");
		}),
	);

	it(
		"refuses a parent replaced by a link to the same moved file",
		withTempDir(async (dir) => {
			const parent = join(dir, "parent");
			const moved = join(dir, "moved");
			mkdirSync(parent);
			const path = join(parent, "file.txt");
			writeFileSync(path, "original");
			vi.mocked(open).mockImplementationOnce((...args) => {
				renameSync(parent, moved);
				symlinkSync(moved, parent, "junction");
				return fsPromises.open(...args);
			});
			const opened = await localEditOperations.openFile(path);
			try {
				await expect(opened.writeFile("stale edit")).rejects.toBeInstanceOf(FileMutationIdentityError);
			} finally {
				await opened.close();
			}
			expect(readFileSync(path, "utf8")).toBe("original");
			expect(readdirSync(moved)).toEqual(["file.txt"]);
		}),
	);

	it(
		"never publishes or unlinks a replacement at the staged file's old name",
		withOpenEdit(async (opened, dir, path) => {
			let replaced = "";
			vi.mocked(open).mockImplementationOnce(async (name, flags, mode) => {
				const staged = await fsPromises.open(name, flags, mode);
				replaced = String(name);
				renameSync(replaced, join(dir, "moved.txt"));
				writeFileSync(replaced, "replacement");
				return staged;
			});
			await expect(opened.writeFile("new")).rejects.toBeInstanceOf(FileMutationIdentityError);
			expect(readFileSync(path, "utf8")).toBe("original");
			expect(readFileSync(replaced, "utf8")).toBe("replacement");
		}),
	);

	it.runIf(process.platform === "win32")(
		"rechecks the parent junction on each rename attempt after a sharing collision",
		withTempDir(async (dir) => {
			const parent = join(dir, "parent");
			const moved = join(dir, "moved");
			mkdirSync(parent);
			const path = join(parent, "file.txt");
			writeFileSync(path, "original");
			const opened = await localEditOperations.openFile(path);
			try {
				vi.mocked(rename).mockImplementationOnce(async () => {
					renameSync(parent, moved);
					symlinkSync(moved, parent, "junction");
					throw Object.assign(new Error("sharing collision"), { code: "EBUSY" });
				});
				await expect(opened.writeFile("new")).rejects.toBeInstanceOf(FileMutationIdentityError);
			} finally {
				await opened.close();
			}
			expect(readFileSync(path, "utf8")).toBe("original");
			expect(readdirSync(moved)).toEqual(["file.txt"]);
		}),
	);

	it.runIf(process.platform === "win32")(
		"retries a sharing collision while reopening the committed edit for verification",
		withOpenEdit(async (opened, _dir, path) => {
			vi.mocked(open).mockImplementationOnce(fsPromises.open).mockRejectedValueOnce({ code: "EBUSY" });
			await opened.writeFile("new");
			expect((await opened.readFile()).toString()).toBe("new");
			expect(readFileSync(path, "utf8")).toBe("new");
		}),
	);

	it.runIf(process.platform === "win32")(
		"leaves a replacement intact if the temporary file moves during cleanup backoff",
		withOpenEdit(async (opened, dir, path) => {
			const failure = Object.assign(new Error("rename failed"), { code: "EIO" });
			let replaced = "";
			vi.mocked(rename).mockRejectedValueOnce(failure);
			vi.mocked(unlink).mockImplementationOnce(async (file) => {
				replaced = String(file);
				renameSync(replaced, join(dir, "moved.txt"));
				writeFileSync(replaced, "replacement");
				throw Object.assign(new Error("sharing collision"), { code: "EBUSY" });
			});
			await expect(opened.writeFile("new")).rejects.toBe(failure);
			expect(readFileSync(path, "utf8")).toBe("original");
			expect(readFileSync(replaced, "utf8")).toBe("replacement");
		}),
	);

	it.runIf(process.platform === "win32")(
		"retries temporary-file cleanup without masking a permanent rename failure",
		withOpenEdit(async (opened, dir, path) => {
			const failure = Object.assign(new Error("rename failed"), { code: "EIO" });
			vi.mocked(rename).mockRejectedValueOnce(failure);
			vi.mocked(unlink).mockRejectedValueOnce({ code: "EACCES" });
			await expect(opened.writeFile("new")).rejects.toBe(failure);
			expect(readFileSync(path, "utf8")).toBe("original");
			expect(readdirSync(dir)).toEqual(["current.txt"]);
		}),
	);

	it(
		"preserves a concurrent in-place rewrite of the version read for editing",
		withTempDir(async (dir) => {
			const path = join(dir, "shared.txt");
			writeFileSync(path, "original");
			const opened = await localEditOperations.openFile(path);
			try {
				await opened.readFile();
				writeFileSync(path, "concurrent update");
				await expect(opened.writeFile("stale edit")).rejects.toBeInstanceOf(FileMutationIdentityError);
			} finally {
				await opened.close();
			}
			expect(readFileSync(path, "utf8")).toBe("concurrent update");
		}),
	);
});

describe("F1b/F1c orphaned temp and corrupt record reaping", () => {
	it(
		"prunes dead-PID temp files and corrupt usage/admission records",
		withTempDir((agentDir) => {
			const admissionDir = providerAdmissionDir(agentDir);
			mkdirSync(admissionDir, { recursive: true });
			const deadTemp = join(admissionDir, "hold.json.999999.01234567-89ab-cdef-0123-456789abcdef.tmp");
			const liveTemp = join(admissionDir, "hold.json.1234.01234567-89ab-cdef-0123-456789abcdef.tmp");
			const ownTemp = join(admissionDir, `hold.json.${process.pid}.01234567-89ab-cdef-0123-456789abcdef.tmp`);
			writeFileSync(deadTemp, "partial");
			writeFileSync(liveTemp, "partial");
			writeFileSync(ownTemp, "partial");
			pruneOrphanedAtomicTempsSync(admissionDir, (pid) => pid === 1234, process.pid);
			expect(existsSync(deadTemp)).toBe(false);
			expect(existsSync(liveTemp)).toBe(true);
			expect(existsSync(ownTemp)).toBe(true);

			const ledger = new ProviderAdmissionLedger(agentDir, { isProcessAlive: () => false });
			const corruptHold = join(admissionDir, "corrupt.json");
			writeFileSync(corruptHold, "{not-json");
			ledger.pruneStale();
			expect(existsSync(corruptHold)).toBe(false);

			const limits = new ProviderLimitStore(agentDir);
			const usageDir = join(admissionDir, "usage");
			mkdirSync(usageDir, { recursive: true });
			const corruptUsage = join(usageDir, "bad.json");
			writeFileSync(corruptUsage, "{bad");
			expect(limits.listUsage()).toEqual([]);
			expect(existsSync(corruptUsage)).toBe(false);
		}),
	);

	it(
		"removes corrupt and dead-PID bot root-host files while preserving future versions",
		withTempDir((agentDir) => {
			const dir = botRootHostsDir(agentDir);
			mkdirSync(dir, { recursive: true });
			const corrupt = join(dir, "corrupt.json");
			const future = join(dir, "future.json");
			const deadTemp = join(dir, "dead.json.999999.01234567-89ab-cdef-0123-456789abcdef.tmp");
			writeFileSync(corrupt, "{bad");
			writeFileSync(future, JSON.stringify({ version: 2, futureField: true }));
			writeFileSync(deadTemp, "partial");
			const removeLive = publishBotRootHost(agentDir, agentDir);
			try {
				pruneDeadBotRootHosts(agentDir);
				expect(existsSync(corrupt)).toBe(false);
				expect(existsSync(future)).toBe(true);
				const reader = new BotRootHostReader(agentDir, () => {});
				expect(reader.places().size).toBe(1);
			} finally {
				removeLive();
			}
		}),
	);
});

describe("F2 baseline fence serialization", () => {
	it(
		"holds sibling mutations until the baseline creator finishes its post-capture fence check",
		withTempDir(async (dir) => {
			initGitRepo(dir);
			let ensureCalls = 0;
			const journal: RepositoryWorkEvidenceJournal = {
				isCurrentBranchAnchor: () => true,
				async ensureBaseline() {
					ensureCalls++;
					return {
						repositoryRoot: dir,
						created: ensureCalls === 1,
						branchAnchor: "anchor-1",
						baselineStatus: "captured",
					};
				},
				async recordBaselineDiagnostic() {},
				async openObservation() {},
				async closeObservation() {},
				async recordObservedChange() {},
				async recoverObservations() {},
				getWorkEvidence: () => [],
			};
			const observer = new RepositoryMutationObserver(new ObjectiveMutationLedger());
			observer.setWorkEvidenceJournal(journal);
			await observer.begin({ callId: "c1", objectiveId: "obj-1", cwd: dir, effect: "typed_owned_write" });
			expect(ensureCalls).toBe(1);
		}),
	);
});

describe("F3 CI connectionScope and passive notice suppression", () => {
	it(
		"uses custom connectionScope and suppresses waiting notice without active demand",
		withTempDir(async (dir) => {
			initGitRepo(dir);
			const paths = resolveCiGitPaths(dir);
			const reported: Array<{ source: string; connection: HostEventSourceConnection | undefined }> = [];
			const ended: string[] = [];
			const diagnostics: string[] = [];
			const provider: CiProvider = {
				repository: async () => {
					throw new Error("offline");
				},
				collect: async () => {
					throw new Error("unreachable");
				},
				failedJobs: async () => [],
				waitForRun: async () => {},
			};
			const runtime = await createCiHostRuntime({
				cwd: dir,
				paths,
				provider,
				connectionScope: "ci:demo",
				suppressPassiveNotices: true,
				onDiagnostic: (message) => diagnostics.push(message),
			});
			expect(runtime).toBeDefined();
			const sink: HostEventSink = {
				consumerId: "consumer-1",
				checkpoint: async () => undefined,
				register: async () => {},
				beginCatchUp: async () => {},
				resumeGap: async () => {},
				accept: async () => ({
					consumerId: "consumer-1",
					sourceId: "s",
					sourceEpoch: "1",
					sourceSequence: 1,
					eventId: "e",
					payloadDigest: "0".repeat(64),
					canonicalReceiptId: "r",
				}),
				seal: async () => {},
				retireThrough: async () => {},
				deactivate: async () => {},
				subscribeWritable: () => () => {},
				reportConnection: (source, connection) => reported.push({ source, connection }),
				endConnection: (source) => ended.push(source),
			};
			await runtime!.source.start(sink);
			await new Promise((resolve) => setTimeout(resolve, 100));
			await runtime!.source.stop();
			expect(reported.every((entry) => entry.connection === undefined)).toBe(true);
			expect(ended).toContain("ci:demo");
			expect(diagnostics.some((text) => text.includes("CI repository unavailable"))).toBe(true);
		}),
	);
});
