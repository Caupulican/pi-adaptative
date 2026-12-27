/** Bound scratch-admin-dir commit, atomic ref publication, and locked real-index sync. */
import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	renameSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sanitizeDeliveryErrorText } from "../../kernel/delivery-intent.ts";
import { readBoundedFileSync } from "../../kernel/storage/bounded-file.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { redactKnownSecrets } from "../security/secret-text.ts";
import { execCommand, withoutInheritedGitLocation } from "../util/exec.ts";

const LOCAL_GIT_TIMEOUT_MS = 30_000;
const RECONCILE_TIMEOUT_MS = 5_000;
const POST_COMMIT_TIMEOUT_MS = 10_000;
const GIT_OUTPUT_MAX_BYTES = 1_048_576;
const REPO_CONFIG_MAX_BYTES = 262_144;
const WORKTREE_CONFIG_MAX_BYTES = 65_536;
const HEAD_FILE_MAX_BYTES = 4096;
const COPY_CHUNK_BYTES = 64 * 1024;
const PER_WORKTREE_HEAD_REF_RE = /^refs\/(?:worktree|bisect|rewritten)\//u;
const SCRATCH_HOOK_NAMES = ["pre-commit", "prepare-commit-msg", "commit-msg"] as const;

export class CommitIndexSyncError extends Error {
	readonly sha: string;
	readonly indexRepairPending = true as const;
	constructor(sha: string, cause: unknown) {
		super(`commit_index_sync_failed:${sha}`);
		this.name = "CommitIndexSyncError";
		this.sha = sha;
		this.cause = cause;
	}
}

export class CommitPublicationIndeterminateError extends Error {
	readonly sha: string;
	readonly publicationIndeterminate = true as const;
	readonly reconciliationCause?: unknown;
	constructor(sha: string, cause: unknown, reconciliationCause?: unknown) {
		super(`commit_publication_indeterminate:${sha}`);
		this.name = "CommitPublicationIndeterminateError";
		this.sha = sha;
		this.cause = cause;
		this.reconciliationCause = reconciliationCause;
	}
}

export interface BoundCommitGitResult {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly truncated: boolean;
	readonly stdoutTruncated: boolean;
	readonly stderrTruncated: boolean;
	readonly killed: boolean;
	readonly errorMessage?: string;
}

export interface BoundCommitGitRunOptions {
	readonly signal?: AbortSignal;
	readonly env?: NodeJS.ProcessEnv;
	readonly stdin?: string;
}

export interface BoundCommitGitOps {
	readonly exec: (
		repoRoot: string,
		args: readonly string[],
		options?: BoundCommitGitRunOptions,
	) => Promise<BoundCommitGitResult>;
	readonly throwIfAbnormal: (result: BoundCommitGitResult) => void;
	readonly rawOutput: (
		repoRoot: string,
		args: readonly string[],
		options?: BoundCommitGitRunOptions,
	) => Promise<string>;
	readonly output: (repoRoot: string, args: readonly string[], options?: BoundCommitGitRunOptions) => Promise<string>;
	readonly text: (repoRoot: string, args: readonly string[], options?: BoundCommitGitRunOptions) => Promise<string>;
	readonly assertQueryCode: (
		repoRoot: string,
		args: readonly string[],
		presentError: string,
		signal?: AbortSignal,
	) => Promise<void>;
	readonly readHeadSymbolicRef: (repoRoot: string, signal?: AbortSignal) => Promise<string | undefined>;
}

export interface WriteBoundCommitInput {
	readonly deliveryRoot: string;
	readonly resolvedGitDir: string;
	readonly commonDir: string;
	readonly directory: string;
	readonly tempIndex: string;
	readonly approvedParent: string;
	readonly approvedTreeOid: string;
	readonly paths: readonly string[];
	readonly expectedIndexState: string;
	readonly headRefBefore: string | undefined;
	readonly message: string;
	readonly signal?: AbortSignal;
	readonly assertAuthority?: () => void;
	readonly assertReadyToWrite: (signal?: AbortSignal, beforeWrite?: () => void, assertAuthority?: () => void) => void;
	readonly candidateChanged: (reason: string) => Error;
	readonly git: BoundCommitGitOps;
}

interface OwnedLockIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
	size: bigint;
	digest?: string;
}

interface OwnedLockHandle {
	readonly path: string;
	fd: number | undefined;
	readonly id: OwnedLockIdentity;
	owned: boolean;
}

function formatIndexGitError(raw: unknown): string {
	return (
		redactKnownSecrets(sanitizeDeliveryErrorText(String(raw ?? "")))
			.trim()
			.slice(0, 500) || "git failed"
	);
}

export async function captureOwnedIndexState(
	repoRoot: string,
	paths: readonly string[],
	signal?: AbortSignal,
	indexFile?: string,
): Promise<string> {
	if (paths.length === 0) return "";
	signal?.throwIfAborted();
	const result = await execCommand(
		"git",
		["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...paths],
		repoRoot,
		{
			signal,
			timeout: LOCAL_GIT_TIMEOUT_MS,
			maxBuffer: GIT_OUTPUT_MAX_BYTES,
			env: {
				...withoutInheritedGitLocation(),
				GIT_TERMINAL_PROMPT: "0",
				GCM_INTERACTIVE: "never",
				GIT_LITERAL_PATHSPECS: "1",
				...(indexFile !== undefined ? { GIT_INDEX_FILE: indexFile } : {}),
			},
		},
	);
	if (result.killed || result.stdoutTruncated || result.stderrTruncated || result.errorMessage !== undefined) {
		throw new Error(formatIndexGitError(result.stderr || result.errorMessage));
	}
	if (result.code !== 0) {
		throw new Error(formatIndexGitError(result.stderr || result.stdout));
	}
	return result.stdout;
}

function assertRegularIndexFileSync(indexPath: string): void {
	const st = lstatSync(indexPath);
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new Error("index_not_regular_file");
	}
}

function writeAllSync(fd: number, buffer: Buffer, length: number, position?: number): void {
	let offset = 0;
	while (offset < length) {
		const pos = position !== undefined ? position + offset : undefined;
		offset += writeSync(fd, buffer, offset, length - offset, pos);
	}
}

function copyFdToFdSync(srcFd: number, dstFd: number): void {
	const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
	let dstOffset = 0;
	while (true) {
		const n = readSync(srcFd, buf, 0, buf.length, dstOffset);
		if (n === 0) break;
		writeAllSync(dstFd, buf, n, dstOffset);
		dstOffset += n;
	}
}

function sha256FdSync(fd: number): string {
	const hash = createHash("sha256");
	const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
	let offset = 0;
	while (true) {
		const n = readSync(fd, buf, 0, buf.length, offset);
		if (n === 0) break;
		hash.update(buf.subarray(0, n));
		offset += n;
	}
	return hash.digest("hex");
}

function withRegularReadFdSync<T>(srcPath: string, fn: (srcFd: number) => T): T {
	assertRegularIndexFileSync(srcPath);
	const srcFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	const srcFd = openSync(srcPath, srcFlags);
	try {
		if (!fstatSync(srcFd).isFile()) throw new Error("index_not_regular_file");
		return fn(srcFd);
	} finally {
		closeSync(srcFd);
	}
}

function copyRegularFileToPathSync(srcPath: string, dstPath: string): void {
	withRegularReadFdSync(srcPath, (srcFd) => {
		const dstFd = openSync(dstPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
		try {
			copyFdToFdSync(srcFd, dstFd);
		} finally {
			closeSync(dstFd);
		}
	});
}

function matchesLockIdentity(
	st: { isFile(): boolean; isSymbolicLink?(): boolean; dev: bigint; ino: bigint; size: bigint },
	id: OwnedLockIdentity,
	checkSymlink: boolean,
): boolean {
	if (checkSymlink && st.isSymbolicLink?.()) return false;
	return st.isFile() && st.dev === id.dev && st.ino === id.ino && st.size === id.size;
}

function acquireOwnedLockSync(lockPath: string): OwnedLockHandle {
	const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o666);
	try {
		const fst = fstatSync(fd, { bigint: true });
		if (!fst.isFile()) throw new Error("lock_not_regular_file");
		const id: OwnedLockIdentity = {
			dev: fst.dev,
			ino: fst.ino,
			size: fst.size,
			...(fst.ino === 0n ? { digest: sha256Hex(Buffer.alloc(0)) } : {}),
		};
		return { path: lockPath, fd, id, owned: true };
	} catch (error) {
		try {
			closeSync(fd);
		} catch {
			// Ignore close failure on unwind.
		}
		try {
			unlinkSync(lockPath);
		} catch {
			// Ignore unlink failure on unwind.
		}
		throw error;
	}
}

function isOwnedLockPathSync(lockPath: string, id: OwnedLockIdentity, openFd?: number): boolean {
	if (openFd !== undefined) {
		try {
			const fst = fstatSync(openFd, { bigint: true });
			if (fst.nlink <= 0n || !matchesLockIdentity(fst, id, false)) return false;
			if (id.ino === 0n && sha256FdSync(openFd) !== id.digest) return false;
		} catch {
			return false;
		}
	}
	try {
		const lst = lstatSync(lockPath, { bigint: true });
		if (!matchesLockIdentity(lst, id, true)) return false;
		if (id.ino === 0n && withRegularReadFdSync(lockPath, (fd) => sha256FdSync(fd)) !== id.digest) return false;
		return true;
	} catch {
		return false;
	}
}

function refreshOwnedLockIdentitySync(handle: OwnedLockHandle): void {
	if (handle.fd === undefined) return;
	const fst = fstatSync(handle.fd, { bigint: true });
	handle.id.size = fst.size;
	if (handle.id.ino === 0n) handle.id.digest = sha256FdSync(handle.fd);
}

function replaceLockFromFileSync(srcPath: string, handle: OwnedLockHandle): void {
	if (!handle.owned || handle.fd === undefined) throw new Error("lock_not_owned");
	const dstFd = handle.fd;
	withRegularReadFdSync(srcPath, (srcFd) => {
		ftruncateSync(dstFd, 0);
		copyFdToFdSync(srcFd, dstFd);
		fsyncSync(dstFd);
	});
	refreshOwnedLockIdentitySync(handle);
}

function writeOwnedLockBytesSync(handle: OwnedLockHandle, data: Buffer): void {
	if (!handle.owned || handle.fd === undefined) throw new Error("lock_not_owned");
	ftruncateSync(handle.fd, 0);
	writeAllSync(handle.fd, data, data.length, 0);
	fsyncSync(handle.fd);
	refreshOwnedLockIdentitySync(handle);
}

function closeHandleFdSync(handle: OwnedLockHandle): void {
	if (handle.fd === undefined) return;
	const fd = handle.fd;
	handle.fd = undefined;
	closeSync(fd);
}

function installOwnedLockSync(handle: OwnedLockHandle, targetPath: string): void {
	if (!handle.owned) throw new Error("lock_lost");
	if (!isOwnedLockPathSync(handle.path, handle.id, handle.fd)) {
		handle.owned = false;
		throw new Error("lock_lost");
	}
	if (process.platform === "win32") {
		closeHandleFdSync(handle);
		if (!isOwnedLockPathSync(handle.path, handle.id)) {
			handle.owned = false;
			throw new Error("lock_lost");
		}
		renameSync(handle.path, targetPath);
		handle.owned = false;
		return;
	}
	renameSync(handle.path, targetPath);
	handle.owned = false;
	try {
		closeHandleFdSync(handle);
	} catch {
		// Rename already committed; failing to close the descriptor cannot undo the install.
	}
}

function releaseOwnedLockSync(handle: OwnedLockHandle): void {
	if (!handle.owned) {
		try {
			closeHandleFdSync(handle);
		} catch {
			// Ignore close failure while unwinding.
		}
		return;
	}
	try {
		if (process.platform === "win32") {
			try {
				closeHandleFdSync(handle);
			} catch {
				// Proceed to path verification so our own lockfile is not leaked unnecessarily.
			}
			if (isOwnedLockPathSync(handle.path, handle.id)) unlinkSync(handle.path);
		} else if (isOwnedLockPathSync(handle.path, handle.id, handle.fd)) {
			unlinkSync(handle.path);
		}
	} catch {
		// Ignore cleanup failure; callers already receive the primary error (or CommitIndexSyncError).
	} finally {
		handle.owned = false;
		try {
			closeHandleFdSync(handle);
		} catch {
			// Ignore close failure while unwinding.
		}
	}
}

function buildOwnedIndexInfo(treeOut: string, paths: readonly string[], oidLength: number): string {
	const present = new Set<string>();
	const updateEntries: string[] = [];
	for (const entry of treeOut.split("\0")) {
		if (!entry) continue;
		const tab = entry.indexOf("\t");
		if (tab <= 0) throw new Error("index_sync_tree_invalid");
		const meta = entry.slice(0, tab);
		const entryPath = entry.slice(tab + 1);
		const parts = meta.split(" ");
		if (parts.length !== 3 || !parts[0] || !parts[2]) throw new Error("index_sync_tree_invalid");
		present.add(entryPath);
		updateEntries.push(`${parts[0]} ${parts[2]}\t${entryPath}\0`);
	}
	const zeroOid = "0".repeat(oidLength);
	const deleteEntries: string[] = [];
	for (const path of paths) {
		if (!present.has(path)) deleteEntries.push(`0 ${zeroOid}\t${path}\0`);
	}
	return [...deleteEntries, ...updateEntries].join("");
}

function isSafeLocalRef(ref: string): boolean {
	if (!ref.startsWith("refs/") || ref.includes("..") || ref.includes("\\") || ref.includes("\0")) return false;
	if (ref.endsWith("/") || ref.includes("//")) return false;
	return !PER_WORKTREE_HEAD_REF_RE.test(ref);
}

function assertSupportedRefStorage(configNullStdout: string): void {
	for (const entry of configNullStdout.split("\0")) {
		if (!entry) continue;
		const nl = entry.indexOf("\n");
		const key = (nl >= 0 ? entry.slice(0, nl) : entry).toLowerCase();
		if (key !== "extensions.refstorage") continue;
		const value = nl >= 0 ? entry.slice(nl + 1).toLowerCase() : "";
		if (value !== "files") throw new Error("unsupported_ref_storage");
	}
}

function isExecutableHookFileSync(hookPath: string): boolean {
	const st = lstatSync(hookPath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) return false;
	return process.platform === "win32" || (st.mode & 0o111) !== 0;
}

function readHeadLineSync(headPath: string): string {
	return readBoundedFileSync(headPath, HEAD_FILE_MAX_BYTES, "HEAD")
		.toString("utf8")
		.replace(/\r?\n$/u, "");
}

type HeadReconciliation =
	| { readonly status: "published_exact" }
	| { readonly status: "published_superseded" }
	| { readonly status: "not_published" }
	| { readonly status: "indeterminate"; readonly cause: unknown };

async function reconcileBoundHeadRef(input: {
	readonly deliveryRoot: string;
	readonly headRefBefore: string;
	readonly sha: string;
	readonly approvedParent: string;
	readonly git: BoundCommitGitOps;
}): Promise<HeadReconciliation> {
	const { deliveryRoot, headRefBefore, sha, approvedParent, git } = input;
	const reconcileSignal = AbortSignal.timeout(RECONCILE_TIMEOUT_MS);
	try {
		const observed = await git.exec(deliveryRoot, ["show-ref", "--verify", "--hash", "--", headRefBefore], {
			signal: reconcileSignal,
		});
		git.throwIfAbnormal(observed);
		if (observed.code !== 0) {
			return { status: "indeterminate", cause: new Error(formatIndexGitError(observed.stderr || observed.stdout)) };
		}
		const observedSha = observed.stdout.trim();
		if (observedSha === sha) return { status: "published_exact" };
		if (observedSha === approvedParent) return { status: "not_published" };
		const anc = await git.exec(deliveryRoot, ["merge-base", "--is-ancestor", sha, observedSha], {
			signal: reconcileSignal,
		});
		git.throwIfAbnormal(anc);
		if (anc.code === 0) return { status: "published_superseded" };
		if (anc.code === 1) return { status: "not_published" };
		return { status: "indeterminate", cause: new Error(formatIndexGitError(anc.stderr || anc.stdout)) };
	} catch (error) {
		return { status: "indeterminate", cause: error };
	}
}

export async function writeBoundCommit(input: WriteBoundCommitInput): Promise<string> {
	const {
		deliveryRoot,
		resolvedGitDir,
		commonDir,
		directory,
		tempIndex,
		approvedParent,
		approvedTreeOid,
		paths,
		expectedIndexState,
		headRefBefore,
		message,
		signal,
		assertAuthority,
		assertReadyToWrite,
		candidateChanged,
		git,
	} = input;
	if (headRefBefore !== undefined) {
		if (PER_WORKTREE_HEAD_REF_RE.test(headRefBefore)) throw new Error("per_worktree_head_unsupported");
		if (!isSafeLocalRef(headRefBefore)) throw new Error("invalid_head_ref");
	}
	const tmpGitDir = join(directory, "gitdir");
	mkdirSync(join(tmpGitDir, "objects"), { recursive: true });
	mkdirSync(join(tmpGitDir, "refs", "heads"), { recursive: true });
	const commonConfig = join(commonDir, "config");
	if (lstatSync(commonConfig, { throwIfNoEntry: false }) !== undefined) {
		try {
			writeFileSync(join(tmpGitDir, "config"), readBoundedFileSync(commonConfig, REPO_CONFIG_MAX_BYTES, "config"));
		} catch (error) {
			throw new Error("repo_config_unsafe", { cause: error });
		}
	}
	const wtConfig = join(resolvedGitDir, "config.worktree");
	let wtConfigBytes: Buffer | undefined;
	if (lstatSync(wtConfig, { throwIfNoEntry: false }) !== undefined) {
		try {
			wtConfigBytes = readBoundedFileSync(wtConfig, WORKTREE_CONFIG_MAX_BYTES, "config.worktree");
			writeFileSync(join(tmpGitDir, "config.worktree"), wtConfigBytes);
		} catch (error) {
			throw new Error("worktree_config_unsafe", { cause: error });
		}
	}
	if (headRefBefore !== undefined) {
		writeFileSync(join(tmpGitDir, "HEAD"), `ref: ${headRefBefore}\n`, "utf8");
		const tmpRefPath = join(tmpGitDir, ...headRefBefore.split("/"));
		mkdirSync(dirname(tmpRefPath), { recursive: true });
		writeFileSync(tmpRefPath, `${approvedParent}\n`, "utf8");
	} else {
		writeFileSync(join(tmpGitDir, "HEAD"), `${approvedParent}\n`, "utf8");
	}
	const realCfg = await git.rawOutput(deliveryRoot, ["-c", "core.bare=false", "config", "--list", "--null"], {
		signal,
	});
	assertSupportedRefStorage(realCfg);
	const scratchCfg = await git.rawOutput(deliveryRoot, ["-c", "core.bare=false", "config", "--list", "--null"], {
		signal,
		env: { GIT_DIR: tmpGitDir, GIT_WORK_TREE: deliveryRoot },
	});
	if (realCfg !== scratchCfg) throw new Error("commit_config_mismatch");
	const realObjectsDir = resolve(
		deliveryRoot,
		await git.output(deliveryRoot, ["rev-parse", "--git-path", "objects"], { signal }),
	);
	const hooksCfg = await git.exec(deliveryRoot, ["config", "--type=path", "--null", "--get", "core.hooksPath"], {
		signal,
	});
	git.throwIfAbnormal(hooksCfg);
	let realHooksDir: string | undefined;
	if (hooksCfg.code === 0) {
		const configured = hooksCfg.stdout.replace(/\0$/u, "");
		realHooksDir = configured ? resolve(deliveryRoot, configured) : undefined;
	} else if (hooksCfg.code === 1) {
		realHooksDir = join(commonDir, "hooks");
	} else {
		throw new Error(formatIndexGitError(hooksCfg.stderr || hooksCfg.stdout));
	}
	const scratchHooksDir = join(directory, "hooks");
	mkdirSync(scratchHooksDir);
	if (realHooksDir) {
		for (const hookName of SCRATCH_HOOK_NAMES) {
			const hookPath = join(realHooksDir, hookName);
			if (!isExecutableHookFileSync(hookPath)) continue;
			const shimPath = join(scratchHooksDir, hookName);
			const escaped = hookPath.replace(/\\/g, "/").replace(/'/g, "'\\''");
			writeFileSync(shimPath, `#!/bin/sh\nexec '${escaped}' "$@"\n`, "utf8");
			if (process.platform !== "win32") chmodSync(shimPath, 0o755);
		}
	}
	await git.text(
		deliveryRoot,
		["-c", "core.bare=false", "-c", `core.hooksPath=${scratchHooksDir}`, "commit", "-m", message],
		{
			signal,
			env: {
				...withoutInheritedGitLocation(),
				GIT_DIR: tmpGitDir,
				GIT_WORK_TREE: deliveryRoot,
				GIT_INDEX_FILE: tempIndex,
				GIT_OBJECT_DIRECTORY: realObjectsDir,
			},
		},
	);
	const sha = await git.text(deliveryRoot, ["--git-dir", tmpGitDir, "rev-parse", "HEAD"], {
		signal,
		env: { ...withoutInheritedGitLocation(), GIT_OBJECT_DIRECTORY: realObjectsDir },
	});
	if ((await git.text(deliveryRoot, ["rev-parse", `${sha}^{tree}`], { signal })) !== approvedTreeOid) {
		throw new Error("candidate_tree_mismatch");
	}
	if ((await git.text(deliveryRoot, ["rev-parse", `${sha}^`], { signal })) !== approvedParent) {
		throw new Error("commit_parent_mismatch");
	}
	await git.assertQueryCode(
		deliveryRoot,
		["rev-parse", "--verify", "--quiet", `${sha}^2`],
		"commit_parent_mismatch",
		signal,
	);
	if ((await git.readHeadSymbolicRef(deliveryRoot, signal)) !== headRefBefore) {
		throw candidateChanged("commit_parent_mismatch");
	}
	const realIndexPath = resolve(
		deliveryRoot,
		await git.output(deliveryRoot, ["rev-parse", "--git-path", "index"], { signal }),
	);
	assertRegularIndexFileSync(realIndexPath);
	const preState = await captureOwnedIndexState(deliveryRoot, paths, signal);
	if (preState !== expectedIndexState) throw candidateChanged("index_changed_before_commit");
	let indexLock: OwnedLockHandle;
	try {
		indexLock = acquireOwnedLockSync(`${realIndexPath}.lock`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "EEXIST") throw candidateChanged("index_locked");
		throw error;
	}
	try {
		const stagedIndex = join(directory, "real-index-staged");
		copyRegularFileToPathSync(realIndexPath, stagedIndex);
		const lockedState = await captureOwnedIndexState(deliveryRoot, paths, signal, stagedIndex);
		if (lockedState !== expectedIndexState) throw candidateChanged("index_changed_before_commit");
		const treeOut = await git.rawOutput(
			deliveryRoot,
			["--literal-pathspecs", "ls-tree", "-r", "-z", sha, "--", ...paths],
			{ signal, env: { GIT_LITERAL_PATHSPECS: "1" } },
		);
		const indexInfo = buildOwnedIndexInfo(treeOut, paths, approvedParent.length);
		if (indexInfo.length > 0) {
			await git.rawOutput(deliveryRoot, ["update-index", "-z", "--index-info"], {
				signal,
				stdin: indexInfo,
				env: { GIT_INDEX_FILE: stagedIndex, GIT_LITERAL_PATHSPECS: "1" },
			});
		}
		replaceLockFromFileSync(stagedIndex, indexLock);
		assertReadyToWrite(signal, undefined, assertAuthority);
		if (!isOwnedLockPathSync(indexLock.path, indexLock.id, indexLock.fd)) {
			indexLock.owned = false;
			throw candidateChanged("index_lock_lost");
		}
		let headLock: OwnedLockHandle;
		try {
			headLock = acquireOwnedLockSync(join(resolvedGitDir, "HEAD.lock"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "EEXIST") throw candidateChanged("head_locked");
			throw error;
		}
		try {
			const realHeadPath = join(resolvedGitDir, "HEAD");
			const headText = readHeadLineSync(realHeadPath);
			if (headRefBefore !== undefined) {
				if (headText !== `ref: ${headRefBefore}`) throw candidateChanged("commit_parent_mismatch");
				const tmpPubGitDir = join(directory, "pub-git");
				mkdirSync(tmpPubGitDir);
				writeFileSync(join(tmpPubGitDir, "HEAD"), `${approvedParent}\n`, "utf8");
				writeFileSync(join(tmpPubGitDir, "commondir"), `${commonDir.replaceAll("\\", "/")}\n`, "utf8");
				if (wtConfigBytes !== undefined) writeFileSync(join(tmpPubGitDir, "config.worktree"), wtConfigBytes);
				const subject = message.split(/\r?\n/u, 1)[0]!.slice(0, 200);
				let pubAbnormalOrThrown = false;
				let pubError: unknown;
				try {
					const pubRes = await git.exec(
						deliveryRoot,
						["update-ref", "--no-deref", "-m", `commit: ${subject}`, headRefBefore, sha, approvedParent],
						{ signal, env: { ...withoutInheritedGitLocation(), GIT_DIR: tmpPubGitDir } },
					);
					try {
						git.throwIfAbnormal(pubRes);
					} catch (error) {
						pubAbnormalOrThrown = true;
						pubError = error;
					}
					if (!pubAbnormalOrThrown && pubRes.code !== 0) {
						pubError = new Error(formatIndexGitError(pubRes.stderr || pubRes.stdout));
					}
				} catch (error) {
					pubAbnormalOrThrown = true;
					pubError = error;
				}
				if (pubError !== undefined) {
					const reconciled = await reconcileBoundHeadRef({
						deliveryRoot,
						headRefBefore,
						sha,
						approvedParent,
						git,
					});
					if (reconciled.status === "published_superseded") {
						throw new CommitIndexSyncError(sha, new Error("head_advanced_after_publish", { cause: pubError }));
					}
					if (reconciled.status === "indeterminate") {
						throw new CommitPublicationIndeterminateError(sha, pubError, reconciled.cause);
					}
					if (reconciled.status === "not_published") {
						if (pubAbnormalOrThrown) throw pubError;
						throw candidateChanged("commit_parent_mismatch");
					}
				}
			} else {
				if (headText !== approvedParent) throw candidateChanged("commit_parent_mismatch");
				writeOwnedLockBytesSync(headLock, Buffer.from(`${sha}\n`, "utf8"));
				try {
					installOwnedLockSync(headLock, realHeadPath);
				} catch (installErr) {
					let observed: string;
					try {
						observed = readHeadLineSync(realHeadPath);
					} catch {
						throw new CommitPublicationIndeterminateError(sha, installErr);
					}
					if (observed === approvedParent) {
						if (installErr instanceof Error && installErr.message === "lock_lost") {
							throw candidateChanged("head_lock_lost");
						}
						throw installErr;
					}
					if (observed !== sha) throw new CommitPublicationIndeterminateError(sha, installErr);
				}
			}
			try {
				installOwnedLockSync(indexLock, realIndexPath);
			} catch (error) {
				throw new CommitIndexSyncError(sha, error);
			}
		} finally {
			releaseOwnedLockSync(headLock);
		}
	} finally {
		releaseOwnedLockSync(indexLock);
	}
	if (realHooksDir && !signal?.aborted && isExecutableHookFileSync(join(realHooksDir, "post-commit"))) {
		try {
			await git.exec(deliveryRoot, ["hook", "run", "--ignore-missing", "post-commit"], {
				signal: AbortSignal.timeout(POST_COMMIT_TIMEOUT_MS),
			});
		} catch {
			// Per githooks(5), post-commit cannot affect an already-landed commit.
		}
	}
	return sha;
}
