/** Bound scratch-admin-dir commit, atomic ref publication, and locked real-index sync. */
import {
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
import { join, resolve } from "node:path";
import { sanitizeDeliveryErrorText } from "../../kernel/delivery-intent.ts";
import { readBoundedFileSync } from "../../kernel/storage/bounded-file.ts";
import { redactKnownSecrets } from "../security/secret-text.ts";
import { execCommand, withoutInheritedGitLocation } from "../util/exec.ts";

const LOCAL_GIT_TIMEOUT_MS = 30_000;
const GIT_OUTPUT_MAX_BYTES = 1_048_576;
const WORKTREE_CONFIG_MAX_BYTES = 65_536;
const COPY_CHUNK_BYTES = 64 * 1024;
const SYMREF_VERIFY_UNSUPPORTED_RE = /unknown.*symref-verify|invalid command.*symref-verify/iu;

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

function writeAllSync(fd: number, buffer: Buffer, length: number): void {
	let offset = 0;
	while (offset < length) {
		offset += writeSync(fd, buffer, offset, length - offset);
	}
}

function copyFdToFdSync(srcFd: number, dstFd: number): void {
	const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
	while (true) {
		const n = readSync(srcFd, buf, 0, buf.length, null);
		if (n === 0) break;
		writeAllSync(dstFd, buf, n);
	}
}

function withRegularReadFdSync(srcPath: string, fn: (srcFd: number) => void): void {
	assertRegularIndexFileSync(srcPath);
	const srcFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	const srcFd = openSync(srcPath, srcFlags);
	try {
		if (!fstatSync(srcFd).isFile()) throw new Error("index_not_regular_file");
		fn(srcFd);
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

function replaceFdContentsFromFileSync(srcPath: string, dstFd: number): void {
	withRegularReadFdSync(srcPath, (srcFd) => {
		ftruncateSync(dstFd, 0);
		copyFdToFdSync(srcFd, dstFd);
		fsyncSync(dstFd);
	});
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

async function publishBoundHeadRef(input: {
	readonly deliveryRoot: string;
	readonly headRefBefore: string | undefined;
	readonly sha: string;
	readonly approvedParent: string;
	readonly subject: string;
	readonly signal?: AbortSignal;
	readonly git: BoundCommitGitOps;
	readonly candidateChanged: (reason: string) => Error;
}): Promise<void> {
	const { deliveryRoot, headRefBefore, sha, approvedParent, subject, signal, git, candidateChanged } = input;
	const reflogMessage = `commit: ${subject}`;
	const stdin =
		headRefBefore !== undefined
			? `start\0symref-verify HEAD\0${headRefBefore}\0update ${headRefBefore}\0${sha}\0${approvedParent}\0prepare\0commit\0`
			: `start\0verify HEAD\0${approvedParent}\0update HEAD\0${sha}\0${approvedParent}\0prepare\0commit\0`;
	const cas = await git.exec(deliveryRoot, ["update-ref", "--no-deref", "-m", reflogMessage, "--stdin", "-z"], {
		signal,
		stdin,
	});
	git.throwIfAbnormal(cas);
	if (cas.code === 0) return;
	if (!SYMREF_VERIFY_UNSUPPORTED_RE.test(cas.stderr)) {
		throw candidateChanged("commit_parent_mismatch");
	}
	if ((await git.readHeadSymbolicRef(deliveryRoot, signal)) !== headRefBefore) {
		throw candidateChanged("commit_parent_mismatch");
	}
	const fallback = await git.exec(
		deliveryRoot,
		["update-ref", "--no-deref", "-m", reflogMessage, headRefBefore ?? "HEAD", sha, approvedParent],
		{ signal },
	);
	git.throwIfAbnormal(fallback);
	if (fallback.code !== 0) {
		throw candidateChanged("commit_parent_mismatch");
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
	const tmpGitDir = join(directory, "gitdir");
	mkdirSync(tmpGitDir);
	writeFileSync(join(tmpGitDir, "HEAD"), `${approvedParent}\n`, "utf8");
	writeFileSync(join(tmpGitDir, "commondir"), `${commonDir.replaceAll("\\", "/")}\n`, "utf8");
	const wtConfig = join(resolvedGitDir, "config.worktree");
	if (lstatSync(wtConfig, { throwIfNoEntry: false }) !== undefined) {
		try {
			const wtBytes = readBoundedFileSync(wtConfig, WORKTREE_CONFIG_MAX_BYTES, "config.worktree");
			writeFileSync(join(tmpGitDir, "config.worktree"), wtBytes);
		} catch (error) {
			throw new Error("worktree_config_unsafe", { cause: error });
		}
	}
	const realCfg = await git.rawOutput(deliveryRoot, ["-c", "core.bare=false", "config", "--list", "--null"], {
		signal,
	});
	const scratchCfg = await git.rawOutput(deliveryRoot, ["-c", "core.bare=false", "config", "--list", "--null"], {
		signal,
		env: { GIT_DIR: tmpGitDir, GIT_WORK_TREE: deliveryRoot },
	});
	if (realCfg !== scratchCfg) {
		throw new Error("commit_config_mismatch");
	}
	// shortcut: hooks see detached HEAD in tmpGitDir and update-ref assumes files ref storage; revisit for branch-aware hooks or reftable.
	await git.text(deliveryRoot, ["-c", "core.bare=false", "commit", "-m", message], {
		signal,
		env: { GIT_DIR: tmpGitDir, GIT_WORK_TREE: deliveryRoot, GIT_INDEX_FILE: tempIndex },
	});
	const sha = await git.text(deliveryRoot, ["--git-dir", tmpGitDir, "rev-parse", "HEAD"], { signal });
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
	if (preState !== expectedIndexState) {
		throw candidateChanged("index_changed_before_commit");
	}
	const indexLockPath = `${realIndexPath}.lock`;
	let lockFd: number | undefined;
	try {
		lockFd = openSync(indexLockPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o666);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
			throw candidateChanged("index_locked");
		}
		throw error;
	}
	let lockOwned = true;
	let refPublished = false;
	try {
		const stagedIndex = join(directory, "real-index-staged");
		copyRegularFileToPathSync(realIndexPath, stagedIndex);
		const lockedState = await captureOwnedIndexState(deliveryRoot, paths, signal, stagedIndex);
		if (lockedState !== expectedIndexState) {
			throw candidateChanged("index_changed_before_commit");
		}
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
		replaceFdContentsFromFileSync(stagedIndex, lockFd);
		closeSync(lockFd);
		lockFd = undefined;
		assertReadyToWrite(signal, undefined, assertAuthority);
		const subject = message.split(/\r?\n/u, 1)[0]!.slice(0, 200);
		await publishBoundHeadRef({
			deliveryRoot,
			headRefBefore,
			sha,
			approvedParent,
			subject,
			signal,
			git,
			candidateChanged,
		});
		refPublished = true;
		try {
			renameSync(indexLockPath, realIndexPath);
			lockOwned = false;
		} catch (error) {
			if (refPublished) throw new CommitIndexSyncError(sha, error);
			throw error;
		}
		return sha;
	} finally {
		if (lockFd !== undefined) {
			try {
				closeSync(lockFd);
			} catch {
				// Ignore close failure while unwinding so lockfile cleanup still runs.
			}
		}
		if (lockOwned) {
			try {
				unlinkSync(indexLockPath);
			} catch {
				// Ignore cleanup failure; callers already receive the primary error (or CommitIndexSyncError).
			}
		}
	}
}
