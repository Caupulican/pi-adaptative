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
	realpathSync,
	renameSync,
	type Stats,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { sanitizeDeliveryErrorText } from "../../kernel/delivery-intent.ts";
import { readBoundedFileSync } from "../../kernel/storage/bounded-file.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { redactKnownSecrets } from "../security/secret-text.ts";
import { execCommand, withoutInheritedGitLocation } from "../util/exec.ts";
import { createProcessScratchDirectory, removeProcessScratchDirectory } from "../util/process-scratch.ts";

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
const EMPTY_SHA256 = sha256Hex(Buffer.alloc(0));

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
	expectedSize: bigint;
	expectedDigest: string;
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

function normalizeIndexEntries(raw: string): string {
	return raw.split("\0").filter(Boolean).sort().join("\0");
}

function parseLsTreeEntries(raw: string): { mode: string; oid: string; path: string }[] {
	const out: { mode: string; oid: string; path: string }[] = [];
	for (const entry of raw.split("\0")) {
		if (!entry) continue;
		const tab = entry.indexOf("\t");
		if (tab <= 0) throw new Error("index_sync_tree_invalid");
		const parts = entry.slice(0, tab).split(" ");
		if (parts.length !== 3 || !parts[0] || !parts[2]) throw new Error("index_sync_tree_invalid");
		out.push({ mode: parts[0], oid: parts[2], path: entry.slice(tab + 1) });
	}
	return out;
}

async function execIndexGit(
	repoRoot: string,
	args: readonly string[],
	signal?: AbortSignal,
	indexFile?: string,
): Promise<string> {
	signal?.throwIfAborted();
	const result = await execCommand("git", [...args], repoRoot, {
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
	});
	if (result.killed || result.stdoutTruncated || result.stderrTruncated || result.errorMessage !== undefined) {
		throw new Error(formatIndexGitError(result.stderr || result.errorMessage));
	}
	if (result.code !== 0) throw new Error(formatIndexGitError(result.stderr || result.stdout));
	return result.stdout;
}

export async function captureOwnedIndexState(
	repoRoot: string,
	paths: readonly string[],
	signal?: AbortSignal,
	indexFile?: string,
): Promise<string> {
	if (paths.length === 0) return "";
	const raw = await execIndexGit(
		repoRoot,
		["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...paths],
		signal,
		indexFile,
	);
	return normalizeIndexEntries(raw);
}

export async function expectedOwnedIndexStateFromTree(
	repoRoot: string,
	parent: string,
	paths: readonly string[],
	signal?: AbortSignal,
): Promise<string> {
	if (paths.length === 0) return "";
	const raw = await execIndexGit(
		repoRoot,
		["--literal-pathspecs", "ls-tree", "-r", "-z", parent, "--", ...paths],
		signal,
	);
	return parseLsTreeEntries(raw)
		.map((e) => `${e.mode} ${e.oid} 0\t${e.path}`)
		.sort()
		.join("\0");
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

function copyFdToFdSync(srcFd: number, dstFd: number): { readonly size: bigint; readonly digest: string } {
	const hash = createHash("sha256");
	const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
	let dstOffset = 0;
	while (true) {
		const n = readSync(srcFd, buf, 0, buf.length, dstOffset);
		if (n === 0) break;
		hash.update(buf.subarray(0, n));
		writeAllSync(dstFd, buf, n, dstOffset);
		dstOffset += n;
	}
	return { size: BigInt(dstOffset), digest: hash.digest("hex") };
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

function matchesLockInode(
	st: { isFile(): boolean; isSymbolicLink?(): boolean; dev: bigint; ino: bigint },
	id: OwnedLockIdentity,
	checkSymlink: boolean,
): boolean {
	if (checkSymlink && st.isSymbolicLink?.()) return false;
	return st.isFile() && st.dev === id.dev && st.ino === id.ino;
}

function acquireOwnedLockSync(lockPath: string): OwnedLockHandle {
	let fd: number | undefined = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o666);
	let acquiredId: { dev: bigint; ino: bigint } | undefined;
	try {
		const fst = fstatSync(fd, { bigint: true });
		if (!fst.isFile()) throw new Error("lock_not_regular_file");
		acquiredId = { dev: fst.dev, ino: fst.ino };
		const id: OwnedLockIdentity = {
			dev: fst.dev,
			ino: fst.ino,
			expectedSize: fst.size,
			expectedDigest: EMPTY_SHA256,
		};
		return { path: lockPath, fd, id, owned: true };
	} catch (error) {
		if (fd !== undefined) {
			const toClose = fd;
			fd = undefined;
			try {
				closeSync(toClose);
			} catch {
				// Ignore close failure on unwind.
			}
		}
		if (acquiredId && acquiredId.ino !== 0n) {
			try {
				const lst = lstatSync(lockPath, { bigint: true });
				if (!lst.isSymbolicLink() && lst.isFile() && lst.dev === acquiredId.dev && lst.ino === acquiredId.ino) {
					unlinkSync(lockPath);
				}
			} catch {
				// Ignore unlink failure on unwind.
			}
		}
		throw error;
	}
}

function isOwnedLockPathSync(handle: OwnedLockHandle): boolean {
	if (handle.fd !== undefined) {
		try {
			const fst = fstatSync(handle.fd, { bigint: true });
			if (fst.nlink <= 0n || !fst.isFile()) return false;
			if (handle.id.ino !== 0n && !matchesLockInode(fst, handle.id, false)) return false;
		} catch {
			return false;
		}
	}
	try {
		const lst = lstatSync(handle.path, { bigint: true });
		if (lst.isSymbolicLink() || !lst.isFile()) return false;
		if (handle.id.ino !== 0n && !matchesLockInode(lst, handle.id, true)) return false;
		return true;
	} catch {
		return false;
	}
}

function hasExpectedLockBytesSync(handle: OwnedLockHandle): boolean {
	if (!isOwnedLockPathSync(handle)) return false;
	if (handle.fd !== undefined) {
		try {
			const fst = fstatSync(handle.fd, { bigint: true });
			if (fst.size !== handle.id.expectedSize || sha256FdSync(handle.fd) !== handle.id.expectedDigest) return false;
		} catch {
			return false;
		}
	}
	try {
		const lst = lstatSync(handle.path, { bigint: true });
		if (lst.isSymbolicLink() || !lst.isFile() || lst.size !== handle.id.expectedSize) return false;
		return withRegularReadFdSync(handle.path, (fd) => sha256FdSync(fd) === handle.id.expectedDigest);
	} catch {
		return false;
	}
}

function replaceLockFromFileSync(srcPath: string, handle: OwnedLockHandle): void {
	if (!handle.owned || handle.fd === undefined) throw new Error("lock_not_owned");
	const dstFd = handle.fd;
	const { size, digest } = withRegularReadFdSync(srcPath, (srcFd) => {
		ftruncateSync(dstFd, 0);
		const copied = copyFdToFdSync(srcFd, dstFd);
		fsyncSync(dstFd);
		return copied;
	});
	handle.id.expectedSize = size;
	handle.id.expectedDigest = digest;
}

function writeOwnedLockBytesSync(handle: OwnedLockHandle, data: Buffer): void {
	if (!handle.owned || handle.fd === undefined) throw new Error("lock_not_owned");
	ftruncateSync(handle.fd, 0);
	writeAllSync(handle.fd, data, data.length, 0);
	fsyncSync(handle.fd);
	handle.id.expectedSize = BigInt(data.length);
	handle.id.expectedDigest = sha256Hex(data);
}

function closeHandleFdSync(handle: OwnedLockHandle): void {
	if (handle.fd === undefined) return;
	const fd = handle.fd;
	handle.fd = undefined;
	closeSync(fd);
}

function installOwnedLockSync(handle: OwnedLockHandle, targetPath: string): void {
	if (!handle.owned) throw new Error("lock_lost");
	if (!isOwnedLockPathSync(handle)) {
		handle.owned = false;
		throw new Error("lock_lost");
	}
	if (!hasExpectedLockBytesSync(handle)) throw new Error("lock_tampered");
	if (process.platform === "win32") {
		closeHandleFdSync(handle);
		if (!isOwnedLockPathSync(handle)) {
			handle.owned = false;
			throw new Error("lock_lost");
		}
		if (!hasExpectedLockBytesSync(handle)) throw new Error("lock_tampered");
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
		}
		if (isOwnedLockPathSync(handle)) unlinkSync(handle.path);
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
	for (const entry of parseLsTreeEntries(treeOut)) {
		present.add(entry.path);
		updateEntries.push(`${entry.mode} ${entry.oid}\t${entry.path}\0`);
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

function parseLastConfigValue(configNullStdout: string, targetKey: string): string | undefined {
	const needle = targetKey.toLowerCase();
	let found: string | undefined;
	for (const entry of configNullStdout.split("\0")) {
		if (!entry) continue;
		const nl = entry.indexOf("\n");
		const key = (nl >= 0 ? entry.slice(0, nl) : entry).toLowerCase();
		if (key !== needle) continue;
		found = nl >= 0 ? entry.slice(nl + 1) : "";
	}
	return found;
}

function assertSupportedRefStorage(configNullStdout: string): void {
	const value = parseLastConfigValue(configNullStdout, "extensions.refstorage");
	if (value !== undefined && value.toLowerCase() !== "files") throw new Error("unsupported_ref_storage");
}

function isAbsentFsError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

function statResolvedSync(path: string): Stats | undefined {
	let lst: Stats;
	try {
		lst = lstatSync(path);
	} catch (error) {
		if (isAbsentFsError(error)) return undefined;
		throw new Error("hook_resolution_unsafe", { cause: error });
	}
	if (!lst.isSymbolicLink()) return lst;
	try {
		return statSync(path);
	} catch (error) {
		throw new Error("hook_resolution_unsafe", { cause: error });
	}
}

function resolveActiveHooksDirSync(realHooksDir: string | undefined): string | undefined {
	if (!realHooksDir) return undefined;
	return statResolvedSync(realHooksDir)?.isDirectory() ? realHooksDir : undefined;
}

function inspectExecutableHookSync(
	realHooksDir: string | undefined,
	hookName: string,
): { readonly hookPath: string; readonly mode: number } | undefined {
	const activeDir = resolveActiveHooksDirSync(realHooksDir);
	if (!activeDir) return undefined;
	const hookPath = join(activeDir, hookName);
	const st = statResolvedSync(hookPath);
	if (!st) return undefined;
	if (!st.isFile()) throw new Error("hook_resolution_unsafe");
	return process.platform === "win32" || (st.mode & 0o111) !== 0 ? { hookPath, mode: st.mode } : undefined;
}

function hasExecutableHookSync(realHooksDir: string | undefined, hookName: string): boolean {
	return inspectExecutableHookSync(realHooksDir, hookName) !== undefined;
}

function sha256HookFileSync(hookPath: string): { readonly resolvedPath: string; readonly sha256: string } {
	let fd: number | undefined;
	try {
		const resolvedPath = realpathSync(hookPath);
		fd = openSync(resolvedPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		if (!fstatSync(fd).isFile()) throw new Error("hook_resolution_unsafe");
		return { resolvedPath, sha256: sha256FdSync(fd) };
	} catch (error) {
		if (error instanceof Error && error.message === "hook_resolution_unsafe") throw error;
		throw new Error("hook_resolution_unsafe", { cause: error });
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function captureScratchHooksSnapSync(realHooksDir: string | undefined): string {
	return SCRATCH_HOOK_NAMES.map((hookName) => {
		const info = inspectExecutableHookSync(realHooksDir, hookName);
		if (!info) return `${hookName}:absent`;
		const { resolvedPath, sha256 } = sha256HookFileSync(info.hookPath);
		return `${hookName}:${resolvedPath}:${info.mode}:${sha256}`;
	}).join("\0");
}

function captureCommitEnvSnap(): string {
	const keys = new Set<string>(["GNUPGHOME"]);
	for (const key of Object.keys(process.env)) {
		if (key.startsWith("GIT_AUTHOR_") || key.startsWith("GIT_COMMITTER_") || key.startsWith("GIT_CONFIG_")) {
			keys.add(key);
		}
	}
	return [...keys]
		.sort()
		.map((k) => `${k}\0${process.env[k] ?? "\x01UNSET"}`)
		.join("\0\0");
}

export interface TagSigningPolicy {
	readonly mustSign: boolean;
	readonly configSnapshot: string;
	readonly fullConfigSnapshot: string;
	readonly committerIdentity: string;
	readonly gnupgHome: string;
}

type TagPolicyGitOps = Pick<BoundCommitGitOps, "exec" | "throwIfAbnormal" | "rawOutput" | "output" | "text">;

export async function captureTagSigningPolicy(
	repoRoot: string,
	git: TagPolicyGitOps,
	signal?: AbortSignal,
): Promise<TagSigningPolicy> {
	const opt = { signal };
	const getBool = (key: string) => git.text(repoRoot, ["config", "--type=bool", "--default=false", "--get", key], opt);
	const mustSign = (await getBool("tag.gpgSign")) === "true" || (await getBool("tag.forceSignAnnotated")) === "true";
	const cfg = await git.exec(repoRoot, ["config", "--null", "--get-regexp", "^(user|committer|gpg|tag|i18n)\\."], opt);
	git.throwIfAbnormal(cfg);
	if (cfg.code !== 0 && cfg.code !== 1) throw new Error(formatIndexGitError(cfg.stderr));
	const fullConfigSnapshot = await git.rawOutput(
		repoRoot,
		["-c", "core.bare=false", "config", "--list", "--null"],
		opt,
	);
	const committerIdentity = (await git.output(repoRoot, ["var", "GIT_COMMITTER_IDENT"], opt)).replace(
		/\s+\d+\s+[+-]\d{4}$/u,
		"",
	);
	return {
		mustSign,
		configSnapshot: cfg.code === 0 ? cfg.stdout : "",
		fullConfigSnapshot,
		committerIdentity,
		gnupgHome: process.env.GNUPGHOME ?? "",
	};
}

export async function assertTagSigningPolicyUnchanged(
	repoRoot: string,
	expected: TagSigningPolicy,
	git: TagPolicyGitOps,
	candidateChanged: (reason: string) => Error,
	signal?: AbortSignal,
): Promise<void> {
	const live = await captureTagSigningPolicy(repoRoot, git, signal);
	if (
		live.mustSign !== expected.mustSign ||
		live.configSnapshot !== expected.configSnapshot ||
		live.fullConfigSnapshot !== expected.fullConfigSnapshot ||
		live.committerIdentity !== expected.committerIdentity ||
		live.gnupgHome !== expected.gnupgHome
	) {
		throw candidateChanged("tag_signing_policy_changed");
	}
}

function parseGitConfigNullPairs(raw: string): string[] {
	const args: string[] = [];
	for (const entry of raw.split("\0")) {
		if (!entry) continue;
		const nl = entry.indexOf("\n");
		if (nl < 0) args.push("-c", entry);
		else if (nl > 0) args.push("-c", `${entry.slice(0, nl)}=${entry.slice(nl + 1)}`);
	}
	return args;
}

function formatAlternateObjectsDir(objectsDir: string): string {
	const entry =
		objectsDir.includes(delimiter) || objectsDir.startsWith('"')
			? `"${objectsDir.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
			: objectsDir;
	const existing = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
	return existing ? `${entry}${delimiter}${existing}` : entry;
}

export async function prepareSignedTagObject(
	deliveryRoot: string,
	tagName: string,
	sha: string,
	configSnapshot: string,
	git: Pick<BoundCommitGitOps, "rawOutput" | "output" | "text">,
	signal?: AbortSignal,
): Promise<{ readonly objectSha: string; readonly rawTag: string }> {
	const tmpDir = createProcessScratchDirectory("pi-signed-tag-");
	try {
		const objectFormat = await git.text(deliveryRoot, ["rev-parse", "--show-object-format"], { signal });
		const objectsDir = resolve(
			deliveryRoot,
			await git.output(deliveryRoot, ["rev-parse", "--git-path", "objects"], { signal }),
		);
		const configArgs = configSnapshot ? parseGitConfigNullPairs(configSnapshot) : [];
		await git.text(deliveryRoot, ["init", "--bare", `--object-format=${objectFormat}`, tmpDir], { signal });
		const opts = { signal, env: { GIT_ALTERNATE_OBJECT_DIRECTORIES: formatAlternateObjectsDir(objectsDir) } };
		await git.text(
			deliveryRoot,
			[`--git-dir=${tmpDir}`, ...configArgs, "tag", "-s", "-m", tagName, "--", tagName, sha],
			opts,
		);
		const objectSha = await git.text(
			deliveryRoot,
			["--git-dir", tmpDir, "show-ref", "--verify", "--hash", "--", `refs/tags/${tagName}`],
			opts,
		);
		const rawTag = await git.rawOutput(deliveryRoot, ["--git-dir", tmpDir, "cat-file", "tag", objectSha], opts);
		return { objectSha, rawTag };
	} finally {
		removeProcessScratchDirectory(tmpDir);
	}
}

async function appendWorktreeHeadReflog(input: {
	readonly deliveryRoot: string;
	readonly resolvedGitDir: string;
	readonly realCfg: string;
	readonly approvedParent: string;
	readonly sha: string;
	readonly message: string;
	readonly git: BoundCommitGitOps;
}): Promise<void> {
	const { deliveryRoot, resolvedGitDir, realCfg, approvedParent, sha, message, git } = input;
	const logsDir = join(resolvedGitDir, "logs");
	const headLogPath = join(logsDir, "HEAD");
	const logsSt = lstatSync(logsDir, { throwIfNoEntry: false });
	if (logsSt && (logsSt.isSymbolicLink() || !logsSt.isDirectory())) return;
	const headLogSt = lstatSync(headLogPath, { throwIfNoEntry: false });
	if (headLogSt && (headLogSt.isSymbolicLink() || !headLogSt.isFile())) return;
	const logCfg = parseLastConfigValue(realCfg, "core.logallrefupdates");
	const reflogEnabled = logCfg === undefined || /^(?:true|always|1|yes|on)$/iu.test(logCfg.trim());
	const headLogExists = headLogSt !== undefined && !headLogSt.isSymbolicLink() && headLogSt.isFile();
	if (!reflogEnabled && !headLogExists) return;
	const ident = (
		await git.text(deliveryRoot, ["show", "-s", "--format=%cn <%ce> %cd", "--date=raw", sha], {
			signal: AbortSignal.timeout(RECONCILE_TIMEOUT_MS),
		})
	).replace(/[\t\r\n\0]/gu, " ");
	if (!ident) return;
	const sanitizedSubject = message
		.split(/\r?\n/u, 1)[0]!
		.replace(/[\t\r\n\0]/gu, " ")
		.slice(0, 200);
	if (!logsSt) mkdirSync(logsDir, { mode: 0o777 });
	const recheckLogs = lstatSync(logsDir);
	if (recheckLogs.isSymbolicLink() || !recheckLogs.isDirectory()) return;
	const flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
	const fd = openSync(headLogPath, flags, 0o666);
	try {
		if (!fstatSync(fd).isFile()) return;
		const line = Buffer.from(`${approvedParent} ${sha} ${ident}\tcommit: ${sanitizedSubject}\n`, "utf8");
		writeAllSync(fd, line, line.length);
	} finally {
		closeSync(fd);
	}
}

function readHeadLineSync(headPath: string): string {
	return readBoundedFileSync(headPath, HEAD_FILE_MAX_BYTES, "HEAD")
		.toString("utf8")
		.replace(/\r?\n$/u, "");
}

type HeadReconciliation =
	| { readonly status: "published_exact" }
	| { readonly status: "published_superseded" }
	| { readonly status: "not_published"; readonly headMoved: boolean }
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
		if (observedSha === approvedParent) return { status: "not_published", headMoved: false };
		const anc = await git.exec(deliveryRoot, ["merge-base", "--is-ancestor", sha, observedSha], {
			signal: reconcileSignal,
		});
		git.throwIfAbnormal(anc);
		if (anc.code === 0) return { status: "published_superseded" };
		if (anc.code === 1) return { status: "not_published", headMoved: true };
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
	const initialEnvSnap = captureCommitEnvSnap();
	const scratchHooksDir = join(directory, "hooks");
	mkdirSync(scratchHooksDir);
	const initialScratchHooksSnap = SCRATCH_HOOK_NAMES.map((hookName) => {
		const info = inspectExecutableHookSync(realHooksDir, hookName);
		if (!info) return `${hookName}:absent`;
		const { resolvedPath, sha256 } = sha256HookFileSync(info.hookPath);
		const shimPath = join(scratchHooksDir, hookName);
		const escaped = info.hookPath.replace(/\\/g, "/").replace(/'/g, "'\\''");
		writeFileSync(shimPath, `#!/bin/sh\nexec '${escaped}' "$@"\n`, "utf8");
		if (process.platform !== "win32") chmodSync(shimPath, 0o755);
		return `${hookName}:${resolvedPath}:${info.mode}:${sha256}`;
	}).join("\0");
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
	if (preState !== expectedIndexState) throw new Error("index_staging_conflict");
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
		if (lockedState !== expectedIndexState) throw new Error("index_staging_conflict");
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
		if (!isOwnedLockPathSync(indexLock)) {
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
			if (headRefBefore !== undefined && headText !== `ref: ${headRefBefore}`) {
				throw candidateChanged("commit_parent_mismatch");
			}
			if (headRefBefore === undefined && headText !== approvedParent) {
				throw candidateChanged("commit_parent_mismatch");
			}
			const liveCfg = await git.rawOutput(deliveryRoot, ["-c", "core.bare=false", "config", "--list", "--null"], {
				signal,
			});
			if (liveCfg !== realCfg || captureCommitEnvSnap() !== initialEnvSnap) {
				throw candidateChanged("commit_config_changed");
			}
			if (captureScratchHooksSnapSync(realHooksDir) !== initialScratchHooksSnap) {
				throw candidateChanged("commit_hooks_changed");
			}
			if (!isOwnedLockPathSync(headLock)) {
				headLock.owned = false;
				throw candidateChanged("head_lock_lost");
			}
			const recheckedHeadText = readHeadLineSync(realHeadPath);
			if (
				(headRefBefore !== undefined && recheckedHeadText !== `ref: ${headRefBefore}`) ||
				(headRefBefore === undefined && recheckedHeadText !== approvedParent)
			) {
				throw candidateChanged("commit_parent_mismatch");
			}
			if (!hasExpectedLockBytesSync(indexLock)) {
				if (!isOwnedLockPathSync(indexLock)) indexLock.owned = false;
				throw candidateChanged("index_lock_lost");
			}
			const hasRefTxHook = hasExecutableHookSync(realHooksDir, "reference-transaction");
			if (headRefBefore !== undefined) {
				const tmpPubGitDir = join(directory, "pub-git");
				mkdirSync(tmpPubGitDir);
				writeFileSync(join(tmpPubGitDir, "HEAD"), `ref: ${headRefBefore}\n`, "utf8");
				writeFileSync(join(tmpPubGitDir, "commondir"), `${commonDir.replaceAll("\\", "/")}\n`, "utf8");
				if (wtConfigBytes !== undefined) writeFileSync(join(tmpPubGitDir, "config.worktree"), wtConfigBytes);
				const subject = message.split(/\r?\n/u, 1)[0]!.slice(0, 200);
				let pubAbnormalOrThrown = false;
				let pubError: unknown;
				try {
					const pubRes = await git.exec(
						deliveryRoot,
						[
							...(realHooksDir !== undefined ? ["-c", `core.hooksPath=${realHooksDir}`] : []),
							"update-ref",
							"--no-deref",
							"-m",
							`commit: ${subject}`,
							headRefBefore,
							sha,
							approvedParent,
						],
						{
							signal,
							env: { ...withoutInheritedGitLocation(), GIT_DIR: tmpPubGitDir, GIT_WORK_TREE: deliveryRoot },
						},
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
					if (
						reconciled.status === "indeterminate" ||
						(reconciled.status === "not_published" && pubAbnormalOrThrown)
					) {
						throw new CommitPublicationIndeterminateError(
							sha,
							pubError,
							reconciled.status === "indeterminate" ? reconciled.cause : undefined,
						);
					}
					if (reconciled.status === "not_published") {
						if (reconciled.headMoved) throw candidateChanged("commit_parent_mismatch");
						throw pubError;
					}
				}
			} else {
				const refTxStdin = join(directory, "ref-tx-stdin");
				const runRefTx = (state: "prepared" | "aborted" | "committed", hookSignal: AbortSignal) =>
					git.exec(
						deliveryRoot,
						[
							"-c",
							`core.hooksPath=${realHooksDir}`,
							"hook",
							"run",
							"--ignore-missing",
							`--to-stdin=${refTxStdin}`,
							"reference-transaction",
							"--",
							state,
						],
						{ signal: hookSignal },
					);
				const abortRefTxBestEffort = async () => {
					try {
						await runRefTx("aborted", AbortSignal.timeout(RECONCILE_TIMEOUT_MS));
					} catch {
						// Best-effort abort notification.
					}
				};
				let detachedPrepared = false;
				if (hasRefTxHook && realHooksDir !== undefined) {
					writeFileSync(refTxStdin, `${approvedParent} ${sha} HEAD\n`, "utf8");
					let prepErr: unknown;
					try {
						const prepRes = await runRefTx("prepared", signal ?? AbortSignal.timeout(LOCAL_GIT_TIMEOUT_MS));
						git.throwIfAbnormal(prepRes);
						if (prepRes.code !== 0) prepErr = new Error(formatIndexGitError(prepRes.stderr || prepRes.stdout));
					} catch (error) {
						prepErr = error;
					}
					if (prepErr !== undefined) {
						await abortRefTxBestEffort();
						let mutated = false;
						try {
							mutated = readHeadLineSync(realHeadPath) !== approvedParent;
						} catch {
							// Keep prepErr when HEAD cannot be read.
						}
						if (mutated) throw candidateChanged("commit_parent_mismatch");
						throw prepErr;
					}
					try {
						if (readHeadLineSync(realHeadPath) !== approvedParent)
							throw candidateChanged("commit_parent_mismatch");
					} catch (headErr) {
						await abortRefTxBestEffort();
						throw headErr;
					}
					detachedPrepared = true;
				}
				writeOwnedLockBytesSync(headLock, Buffer.from(`${sha}\n`, "utf8"));
				let detachedCommitted = true;
				try {
					installOwnedLockSync(headLock, realHeadPath);
				} catch (installErr) {
					detachedCommitted = false;
					let observed: string;
					try {
						observed = readHeadLineSync(realHeadPath);
					} catch {
						throw new CommitPublicationIndeterminateError(sha, installErr);
					}
					if (observed === approvedParent) {
						if (detachedPrepared) await abortRefTxBestEffort();
						if (
							installErr instanceof Error &&
							(installErr.message === "lock_lost" || installErr.message === "lock_tampered")
						) {
							throw candidateChanged("head_lock_lost");
						}
						throw installErr;
					}
					if (observed !== sha) throw new CommitPublicationIndeterminateError(sha, installErr);
					detachedCommitted = true;
				}
				if (detachedCommitted && detachedPrepared) {
					try {
						await runRefTx("committed", AbortSignal.timeout(POST_COMMIT_TIMEOUT_MS));
					} catch {
						// HEAD already moved to sha; committed notification is best-effort.
					}
				}
			}
			try {
				if (headRefBefore !== undefined) {
					if (!isOwnedLockPathSync(headLock)) {
						headLock.owned = false;
						throw new Error("head_lock_lost");
					}
					if (readHeadLineSync(realHeadPath) !== `ref: ${headRefBefore}`) {
						throw new Error("head_changed_after_publish");
					}
					const verifyRef = await git.exec(deliveryRoot, ["show-ref", "--verify", "--hash", "--", headRefBefore], {
						signal: AbortSignal.timeout(RECONCILE_TIMEOUT_MS),
					});
					git.throwIfAbnormal(verifyRef);
					if (verifyRef.code !== 0 || verifyRef.stdout.trim() !== sha) {
						throw new Error("head_ref_changed_after_publish");
					}
				} else if (readHeadLineSync(realHeadPath) !== sha) {
					throw new Error("head_changed_after_publish");
				}
				installOwnedLockSync(indexLock, realIndexPath);
			} catch (error) {
				throw new CommitIndexSyncError(sha, error);
			}
			try {
				await appendWorktreeHeadReflog({
					deliveryRoot,
					resolvedGitDir,
					realCfg,
					approvedParent,
					sha,
					message,
					git,
				});
			} catch {
				// Reflog append is best-effort and must not fail an already-landed commit.
			}
		} finally {
			releaseOwnedLockSync(headLock);
		}
	} finally {
		releaseOwnedLockSync(indexLock);
	}
	if (realHooksDir !== undefined && !signal?.aborted) {
		try {
			if (hasExecutableHookSync(realHooksDir, "post-commit")) {
				await git.exec(
					deliveryRoot,
					["-c", `core.hooksPath=${realHooksDir}`, "hook", "run", "--ignore-missing", "post-commit"],
					{ signal: AbortSignal.timeout(POST_COMMIT_TIMEOUT_MS) },
				);
			}
		} catch {
			// Per githooks(5), post-commit cannot affect an already-landed commit.
		}
	}
	return sha;
}
