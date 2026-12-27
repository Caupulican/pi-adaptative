/** Bound scratch-admin-dir commit, atomic ref publication, and locked real-index sync. */
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	realpathSync,
	type Stats,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sanitizeDeliveryErrorText } from "../../kernel/delivery-intent.ts";
import { resolveAnchoredRealpathSync } from "../../kernel/path-scope.ts";
import { readBoundedFileSync } from "../../kernel/storage/bounded-file.ts";
import { spawnProcessSync } from "../../utils/child-process.ts";
import { redactKnownSecrets } from "../security/secret-text.ts";
import { execCommand, withoutInheritedGitLocation } from "../util/exec.ts";
import {
	CommitIndexSyncError,
	CommitPublicationIndeterminateError,
	TagPublicationIndeterminateError,
	type TagPushProofDetail,
	TagPushProofError,
} from "./delivery-bundle.ts";
import {
	acquireOwnedLockSync,
	appendWorktreeHeadReflogSync,
	assertRegularIndexFileSync,
	copyRegularFileToPathSync,
	type FileIdentity,
	hasExpectedLockBytesSync,
	installOwnedLockSync,
	isOwnedLockPathSync,
	matchesDirIdentitySync,
	type OwnedLockHandle,
	prepareWorktreeHeadReflogLine,
	readHeadLineSync,
	releaseOwnedLockSync,
	replaceLockFromFileSync,
	sha256FdSync,
	writeOwnedLockBytesSync,
} from "./delivery-lock-reflog.ts";

const LOCAL_GIT_TIMEOUT_MS = 30_000;
export const RECONCILE_TIMEOUT_MS = 5_000;
const POST_COMMIT_TIMEOUT_MS = 10_000;
const GIT_OUTPUT_MAX_BYTES = 1_048_576;
const REPO_CONFIG_MAX_BYTES = 262_144;
const WORKTREE_CONFIG_MAX_BYTES = 65_536;
const PER_WORKTREE_HEAD_REF_RE = /^refs\/(?:worktree|bisect|rewritten)\//u;
const SCRATCH_HOOK_NAMES = ["pre-commit", "prepare-commit-msg", "commit-msg"] as const;
const BOUND_HOOK_NAMES = [...SCRATCH_HOOK_NAMES, "reference-transaction"] as const;

export {
	CommitIndexSyncError,
	CommitPublicationIndeterminateError,
	TagPublicationIndeterminateError,
	type TagPushProofDetail,
	TagPushProofError,
};

export async function dispatchBoundTagRef(input: {
	readonly deliveryRoot: string;
	readonly tagName: string;
	readonly ref: string;
	readonly sha: string;
	readonly objectSha: string;
	readonly commitSha: string;
	readonly signal?: AbortSignal;
	readonly git: Pick<BoundCommitGitOps, "exec" | "throwIfAbnormal">;
}): Promise<{ readonly tag: string; readonly targetSha: string; readonly objectSha: string }> {
	const { deliveryRoot, tagName, ref, sha, objectSha, commitSha, signal, git } = input;
	let pubAbnormalOrThrown = false;
	let pubError: unknown;
	try {
		const res = await git.exec(deliveryRoot, ["update-ref", "--stdin", "-z"], {
			signal,
			stdin: `verify HEAD\0${sha}\0option no-deref\0create ${ref}\0${objectSha}\0`,
		});
		try {
			git.throwIfAbnormal(res);
		} catch (error) {
			pubAbnormalOrThrown = true;
			pubError = error;
		}
		if (!pubAbnormalOrThrown && res.code !== 0) {
			pubError = new Error(formatIndexGitError(res.stderr || res.stdout));
		}
	} catch (error) {
		pubAbnormalOrThrown = true;
		pubError = error;
	}
	if (pubError !== undefined) {
		const reconcileSignal = AbortSignal.timeout(RECONCILE_TIMEOUT_MS);
		let reconcileCause: unknown;
		try {
			const sym = await git.exec(deliveryRoot, ["symbolic-ref", "-q", ref], { signal: reconcileSignal });
			git.throwIfAbnormal(sym);
			if (sym.code === 1) {
				const observed = await git.exec(deliveryRoot, ["show-ref", "--verify", "--hash", "--", ref], {
					signal: reconcileSignal,
				});
				git.throwIfAbnormal(observed);
				if (observed.code === 0 && observed.stdout.trim() === objectSha) {
					return { tag: tagName, targetSha: commitSha, objectSha };
				}
				if (observed.code !== 0 && observed.code !== 1) {
					reconcileCause = new Error(formatIndexGitError(observed.stderr || observed.stdout));
				}
			} else if (sym.code !== 0) {
				reconcileCause = new Error(formatIndexGitError(sym.stderr || sym.stdout));
			}
		} catch (error) {
			reconcileCause = error;
		}
		if (pubAbnormalOrThrown || reconcileCause !== undefined) {
			throw new TagPublicationIndeterminateError(tagName, commitSha, objectSha, pubError, reconcileCause);
		}
		throw pubError;
	}
	return { tag: tagName, targetSha: commitSha, objectSha };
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
	readonly gitDirId: FileIdentity;
	readonly commonDir: string;
	readonly commonDirId: FileIdentity;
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
	readonly assertApprovalBinding?: () => void;
	readonly beginPublication?: () => void;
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

function sha256HookFileSync(hookPath: string): {
	readonly resolvedPath: string;
	readonly dev: bigint;
	readonly ino: bigint;
	readonly sha256: string;
} {
	let fd: number | undefined;
	try {
		const resolvedPath = realpathSync(hookPath);
		fd = openSync(resolvedPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const fst = fstatSync(fd, { bigint: true });
		if (!fst.isFile()) throw new Error("hook_resolution_unsafe");
		return { resolvedPath, dev: fst.dev, ino: fst.ino, sha256: sha256FdSync(fd) };
	} catch (error) {
		if (error instanceof Error && error.message === "hook_resolution_unsafe") throw error;
		throw new Error("hook_resolution_unsafe", { cause: error });
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function writeHookShimSync(dir: string, hookName: string, targetPath: string): void {
	const shimPath = join(dir, hookName);
	const execTarget = process.platform === "win32" ? targetPath.replace(/\\/g, "/") : targetPath;
	writeFileSync(shimPath, `#!/bin/sh\nexec '${execTarget.replace(/'/g, "'\\''")}' "$@"\n`, "utf8");
	if (process.platform !== "win32") chmodSync(shimPath, 0o755);
}

interface PinnedHooksDirIdentity {
	readonly resolvedPath: string;
	readonly dev: bigint;
	readonly ino: bigint;
}

function captureHooksDirIdentitySync(realHooksDir: string | undefined): PinnedHooksDirIdentity | undefined {
	const activeDir = resolveActiveHooksDirSync(realHooksDir);
	if (!activeDir) return undefined;
	try {
		const resolvedPath = realpathSync(activeDir);
		const st = statSync(resolvedPath, { bigint: true });
		if (!st.isDirectory()) return undefined;
		return { resolvedPath, dev: st.dev, ino: st.ino };
	} catch (error) {
		throw new Error("hook_resolution_unsafe", { cause: error });
	}
}

function captureBoundHooksSnapSync(realHooksDir: string | undefined): string {
	const dirId = captureHooksDirIdentitySync(realHooksDir);
	const dirSnap = dirId ? `dir:${dirId.resolvedPath}:${dirId.dev}:${dirId.ino}` : "dir:absent";
	const hooksSnap = BOUND_HOOK_NAMES.map((hookName) => {
		const info = inspectExecutableHookSync(realHooksDir, hookName);
		if (!info) return `${hookName}:absent`;
		const { resolvedPath, dev, ino, sha256 } = sha256HookFileSync(info.hookPath);
		return `${hookName}:${resolvedPath}:${dev}:${ino}:${info.mode}:${sha256}`;
	}).join("\0");
	return `${dirSnap}\0${hooksSnap}`;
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

function assertTagPolicyMatch(
	live: TagSigningPolicy,
	expected: TagSigningPolicy,
	candidateChanged: (reason: string) => Error,
): void {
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

export async function assertTagSigningPolicyUnchanged(
	repoRoot: string,
	expected: TagSigningPolicy,
	git: TagPolicyGitOps,
	candidateChanged: (reason: string) => Error,
	signal?: AbortSignal,
): Promise<void> {
	assertTagPolicyMatch(await captureTagSigningPolicy(repoRoot, git, signal), expected, candidateChanged);
}

function runLocalGitSync(deliveryRoot: string, args: readonly string[]) {
	const res = spawnProcessSync("git", [...args], {
		cwd: deliveryRoot,
		encoding: "utf8",
		timeout: LOCAL_GIT_TIMEOUT_MS,
		maxBuffer: GIT_OUTPUT_MAX_BYTES,
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...withoutInheritedGitLocation(), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
	});
	if (res.error || res.signal !== null) {
		throw new Error(formatIndexGitError(res.stderr || res.error?.message || `signal ${res.signal}`));
	}
	return res;
}

function assertCommitConfigAndEnvSync(
	deliveryRoot: string,
	realCfg: string,
	initialEnvSnap: string,
	candidateChanged: (reason: string) => Error,
): void {
	if (captureCommitEnvSnap() !== initialEnvSnap) throw candidateChanged("commit_config_changed");
	const cfg = runLocalGitSync(deliveryRoot, ["-c", "core.bare=false", "config", "--list", "--null"]);
	if (cfg.status !== 0) throw new Error(formatIndexGitError(cfg.stderr || cfg.stdout));
	if (cfg.stdout !== realCfg) throw candidateChanged("commit_config_changed");
}

export function verifyTagDispatchSync(input: {
	readonly deliveryRoot: string;
	readonly ref: string;
	readonly sha: string;
	readonly tagPolicy: TagSigningPolicy;
	readonly candidateChanged: (reason: string) => Error;
}): void {
	const { deliveryRoot, ref, sha, tagPolicy, candidateChanged } = input;
	const mustOk = (args: readonly string[]) => {
		const r = runLocalGitSync(deliveryRoot, args);
		if (r.status !== 0) throw new Error(formatIndexGitError(r.stderr || r.stdout));
		return r.stdout;
	};
	if (mustOk(["status", "--porcelain=v1", "-z", "--untracked-files=all"]).length > 0)
		throw candidateChanged("commit_required_for_dirty_candidate");
	if (
		mustOk(["rev-parse", "HEAD"])
			.replace(/\r?\n$/u, "")
			.trim() !== sha
	)
		throw candidateChanged("stale_candidate");
	const sym = runLocalGitSync(deliveryRoot, ["symbolic-ref", "-q", ref]);
	if (sym.status === 0) throw new Error("tag_ref_symbolic");
	if (sym.status !== 1) throw new Error(formatIndexGitError(sym.stderr));
	const exists = runLocalGitSync(deliveryRoot, ["show-ref", "--verify", "--quiet", "--", ref]);
	if (exists.status === 0) throw new Error("tag_already_exists");
	if (exists.status !== 1) throw new Error(formatIndexGitError(exists.stderr));
	const getBool = (k: string) => mustOk(["config", "--type=bool", "--default=false", "--get", k]).trim();
	const mustSign = getBool("tag.gpgSign") === "true" || getBool("tag.forceSignAnnotated") === "true";
	const cfg = runLocalGitSync(deliveryRoot, ["config", "--null", "--get-regexp", "^(user|committer|gpg|tag|i18n)\\."]);
	if (cfg.status !== 0 && cfg.status !== 1) throw new Error(formatIndexGitError(cfg.stderr));
	assertTagPolicyMatch(
		{
			mustSign,
			configSnapshot: cfg.status === 0 ? cfg.stdout : "",
			fullConfigSnapshot: mustOk(["-c", "core.bare=false", "config", "--list", "--null"]),
			committerIdentity: mustOk(["var", "GIT_COMMITTER_IDENT"])
				.replace(/\r?\n$/u, "")
				.replace(/\s+\d+\s+[+-]\d{4}$/u, ""),
			gnupgHome: process.env.GNUPGHOME ?? "",
		},
		tagPolicy,
		candidateChanged,
	);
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
		gitDirId,
		commonDir,
		commonDirId,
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
		assertApprovalBinding,
		beginPublication,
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
	let initialHasRefTxHook = false;
	let admittedRefTx:
		| {
				readonly dirId: PinnedHooksDirIdentity;
				readonly hookPath: string;
				readonly resolvedPath: string;
				readonly mode: number;
				readonly dev: bigint;
				readonly ino: bigint;
				readonly sha256: string;
		  }
		| undefined;
	assertApprovalBinding?.();
	assertReadyToWrite(signal, undefined, assertAuthority);
	assertApprovalBinding?.();
	assertCommitConfigAndEnvSync(deliveryRoot, realCfg, initialEnvSnap, candidateChanged);
	mkdirSync(scratchHooksDir);
	const initialHooksDirId = captureHooksDirIdentitySync(realHooksDir);
	const initialDirSnap = initialHooksDirId
		? `dir:${initialHooksDirId.resolvedPath}:${initialHooksDirId.dev}:${initialHooksDirId.ino}`
		: "dir:absent";
	const initialHooksSnap = [
		initialDirSnap,
		...BOUND_HOOK_NAMES.map((hookName) => {
			const info = inspectExecutableHookSync(realHooksDir, hookName);
			if (!info) return `${hookName}:absent`;
			const { resolvedPath, dev, ino, sha256 } = sha256HookFileSync(info.hookPath);
			if (hookName === "reference-transaction") {
				initialHasRefTxHook = true;
				admittedRefTx = {
					dirId: initialHooksDirId!,
					hookPath: info.hookPath,
					resolvedPath,
					mode: info.mode,
					dev,
					ino,
					sha256,
				};
			} else {
				writeHookShimSync(scratchHooksDir, hookName, info.hookPath);
			}
			return `${hookName}:${resolvedPath}:${dev}:${ino}:${info.mode}:${sha256}`;
		}),
	].join("\0");
	if (captureBoundHooksSnapSync(realHooksDir) !== initialHooksSnap) {
		throw candidateChanged("commit_hooks_changed");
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
	const logCfg = parseLastConfigValue(realCfg, "core.logallrefupdates");
	const reflogEnabled = logCfg === undefined || /^(?:true|always|1|yes|on)$/iu.test(logCfg.trim());
	let preparedReflogLine: Buffer | undefined;
	try {
		preparedReflogLine = await prepareWorktreeHeadReflogLine({
			deliveryRoot,
			approvedParent,
			sha,
			message,
			signal,
			git,
		});
	} catch (error) {
		if (signal?.aborted) throw error;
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
		try {
			replaceLockFromFileSync(stagedIndex, indexLock);
		} catch (error) {
			if (error instanceof Error && (error.message === "lock_lost" || error.message === "lock_tampered")) {
				if (!isOwnedLockPathSync(indexLock)) indexLock.owned = false;
				throw candidateChanged("index_lock_lost");
			}
			throw error;
		}
		assertReadyToWrite(signal, undefined, assertAuthority);
		if (!hasExpectedLockBytesSync(indexLock)) {
			if (!isOwnedLockPathSync(indexLock)) indexLock.owned = false;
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
			let reflogAppended = false;
			const appendReflogOnceSync = () => {
				if (reflogAppended || !preparedReflogLine) return;
				reflogAppended = true;
				try {
					appendWorktreeHeadReflogSync({
						resolvedGitDir,
						gitDirId,
						reflogEnabled,
						line: preparedReflogLine,
					});
				} catch {
					// Reflog append is best-effort and must not fail an already-landed commit.
				}
			};
			const assertHeadAndLocksSync = (expectedHead: string) => {
				assertReadyToWrite(signal, undefined, assertAuthority);
				assertApprovalBinding?.();
				assertCommitConfigAndEnvSync(deliveryRoot, realCfg, initialEnvSnap, candidateChanged);
				if (captureBoundHooksSnapSync(realHooksDir) !== initialHooksSnap) {
					throw candidateChanged("commit_hooks_changed");
				}
				if (!hasExpectedLockBytesSync(headLock)) {
					if (!isOwnedLockPathSync(headLock)) headLock.owned = false;
					throw candidateChanged("head_lock_lost");
				}
				if (!hasExpectedLockBytesSync(indexLock)) {
					if (!isOwnedLockPathSync(indexLock)) indexLock.owned = false;
					throw candidateChanged("index_lock_lost");
				}
				if (readHeadLineSync(realHeadPath) !== expectedHead) {
					throw candidateChanged("commit_parent_mismatch");
				}
			};
			let headRefTransitionConfirmed = false;
			if (headRefBefore !== undefined) {
				assertHeadAndLocksSync(`ref: ${headRefBefore}`);
				if (/[\r\n\0]/.test(commonDir)) throw new Error("delivery_repository_unverified");
				const tmpPubGitDir = join(directory, "pub-git");
				mkdirSync(tmpPubGitDir);
				writeFileSync(join(tmpPubGitDir, "HEAD"), `ref: ${headRefBefore}\n`, "utf8");
				const commondirText = process.platform === "win32" ? commonDir.replaceAll("\\", "/") : commonDir;
				writeFileSync(join(tmpPubGitDir, "commondir"), `${commondirText}\n`, "utf8");
				if (wtConfigBytes !== undefined) writeFileSync(join(tmpPubGitDir, "config.worktree"), wtConfigBytes);
				const pubMetaRaw = await git.output(
					deliveryRoot,
					["rev-parse", "--git-common-dir", "--symbolic-full-name", "HEAD"],
					{
						signal,
						env: { ...withoutInheritedGitLocation(), GIT_DIR: tmpPubGitDir, GIT_WORK_TREE: deliveryRoot },
					},
				);
				const pubMetaLines = pubMetaRaw.split(/\r?\n/u);
				const observedPubCommon =
					pubMetaLines.length === 2 ? resolveAnchoredRealpathSync(deliveryRoot, pubMetaLines[0]!) : undefined;
				if (
					pubMetaLines.length !== 2 ||
					observedPubCommon !== commonDir ||
					!matchesDirIdentitySync(observedPubCommon, commonDirId) ||
					pubMetaLines[1] !== headRefBefore
				) {
					throw new Error("delivery_repository_unverified");
				}
				assertHeadAndLocksSync(`ref: ${headRefBefore}`);
				beginPublication?.();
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
							env: {
								...withoutInheritedGitLocation(),
								GIT_DIR: tmpPubGitDir,
								GIT_WORK_TREE: deliveryRoot,
								GIT_INDEX_FILE: tempIndex,
							},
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
						try {
							if (readHeadLineSync(realHeadPath) === `ref: ${headRefBefore}`) appendReflogOnceSync();
						} catch {
							// Best-effort reflog append must not mask CommitIndexSyncError.
						}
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
				headRefTransitionConfirmed = true;
			} else {
				const verifyAdmittedRefTxSync = () => {
					if (!admittedRefTx || realHooksDir === undefined) return false;
					try {
						const liveDirId = captureHooksDirIdentitySync(realHooksDir);
						if (
							!liveDirId ||
							liveDirId.resolvedPath !== admittedRefTx.dirId.resolvedPath ||
							liveDirId.dev !== admittedRefTx.dirId.dev ||
							liveDirId.ino !== admittedRefTx.dirId.ino
						) {
							return false;
						}
						const info = inspectExecutableHookSync(realHooksDir, "reference-transaction");
						if (!info || info.hookPath !== admittedRefTx.hookPath || info.mode !== admittedRefTx.mode)
							return false;
						const live = sha256HookFileSync(info.hookPath);
						return (
							live.resolvedPath === admittedRefTx.resolvedPath &&
							live.dev === admittedRefTx.dev &&
							live.ino === admittedRefTx.ino &&
							live.sha256 === admittedRefTx.sha256
						);
					} catch {
						return false;
					}
				};
				let detachedPrepared = false;
				const runRefTx = (
					state: "prepared" | "aborted" | "committed",
					hookSignal: AbortSignal,
					ignoreMissing = true,
				) => {
					if (!verifyAdmittedRefTxSync()) {
						if (state === "prepared") throw candidateChanged("commit_hooks_changed");
						return undefined;
					}
					const phaseStdin = join(directory, `ref-tx-stdin-${state}-${randomBytes(8).toString("hex")}`);
					writeFileSync(phaseStdin, `${approvedParent} ${sha} HEAD\n`, { encoding: "utf8", flag: "wx" });
					if (state === "prepared") detachedPrepared = true;
					return git.exec(
						deliveryRoot,
						[
							"-c",
							`core.hooksPath=${realHooksDir!}`,
							"hook",
							"run",
							...(ignoreMissing ? ["--ignore-missing"] : []),
							`--to-stdin=${phaseStdin}`,
							"reference-transaction",
							"--",
							state,
						],
						{ signal: hookSignal, env: { GIT_INDEX_FILE: tempIndex } },
					);
				};
				let abortedRefTx = false;
				const abortRefTxOnce = async () => {
					if (abortedRefTx) return;
					abortedRefTx = true;
					try {
						await runRefTx("aborted", AbortSignal.timeout(RECONCILE_TIMEOUT_MS), true);
					} catch {
						// Best-effort abort notification.
					}
				};
				if (initialHasRefTxHook && realHooksDir !== undefined) {
					assertHeadAndLocksSync(approvedParent);
					let prepErr: unknown;
					try {
						const prepRes = await runRefTx(
							"prepared",
							signal ?? AbortSignal.timeout(LOCAL_GIT_TIMEOUT_MS),
							false,
						);
						if (prepRes) {
							git.throwIfAbnormal(prepRes);
							if (prepRes.code !== 0) prepErr = new Error(formatIndexGitError(prepRes.stderr || prepRes.stdout));
						}
					} catch (error) {
						prepErr = error;
					}
					if (prepErr !== undefined) {
						if (detachedPrepared) await abortRefTxOnce();
						let mutated = false;
						try {
							mutated = readHeadLineSync(realHeadPath) !== approvedParent;
						} catch {
							// Keep prepErr when HEAD cannot be read.
						}
						if (mutated) throw candidateChanged("commit_parent_mismatch");
						throw prepErr;
					}
				}
				let detachedCommitted = false;
				let renameAttempted = false;
				try {
					assertHeadAndLocksSync(approvedParent);
					beginPublication?.();
					writeOwnedLockBytesSync(headLock, Buffer.from(`${sha}\n`, "utf8"));
					installOwnedLockSync(headLock, realHeadPath, () => {
						renameAttempted = true;
					});
					detachedCommitted = true;
				} catch (publishErr) {
					const isPreRenameLockErr =
						publishErr instanceof Error &&
						(publishErr.message === "lock_lost" || publishErr.message === "lock_tampered");
					if (!renameAttempted || isPreRenameLockErr) {
						if (detachedPrepared) await abortRefTxOnce();
						if (isPreRenameLockErr) {
							throw candidateChanged("head_lock_lost");
						}
						throw publishErr;
					}
					let observed: string;
					try {
						observed = readHeadLineSync(realHeadPath);
					} catch (readErr) {
						throw new CommitPublicationIndeterminateError(sha, publishErr, readErr);
					}
					if (observed === approvedParent) {
						if (detachedPrepared) await abortRefTxOnce();
						throw publishErr;
					}
					if (observed === sha) {
						detachedCommitted = true;
					} else {
						throw new CommitPublicationIndeterminateError(sha, publishErr);
					}
				}
				if (detachedCommitted) {
					appendReflogOnceSync();
					if (detachedPrepared) {
						try {
							await runRefTx("committed", AbortSignal.timeout(POST_COMMIT_TIMEOUT_MS), true);
						} catch {
							// HEAD already moved to sha; committed notification is best-effort.
						}
					}
				}
				headRefTransitionConfirmed = detachedCommitted;
			}
			const verifyHeadAttached = () => {
				if (!isOwnedLockPathSync(headLock)) {
					headLock.owned = false;
					throw new Error("head_lock_lost");
				}
				if (!hasExpectedLockBytesSync(headLock)) {
					throw new Error("head_lock_tampered");
				}
				if (readHeadLineSync(realHeadPath) !== `ref: ${headRefBefore}`) {
					throw new Error("head_changed_after_publish");
				}
			};
			if (headRefTransitionConfirmed) {
				let indexSyncError: CommitIndexSyncError | undefined;
				try {
					if (headRefBefore !== undefined) {
						verifyHeadAttached();
						appendReflogOnceSync();
						const verifyRef = await git.exec(
							deliveryRoot,
							["show-ref", "--verify", "--hash", "--", headRefBefore],
							{
								signal: AbortSignal.timeout(RECONCILE_TIMEOUT_MS),
							},
						);
						git.throwIfAbnormal(verifyRef);
						if (verifyRef.code !== 0 || verifyRef.stdout.trim() !== sha) {
							throw new Error("head_ref_changed_after_publish");
						}
						verifyHeadAttached();
					} else if (readHeadLineSync(realHeadPath) !== sha) {
						throw new Error("head_changed_after_publish");
					}
					installOwnedLockSync(indexLock, realIndexPath);
				} catch (error) {
					indexSyncError = new CommitIndexSyncError(sha, error);
				}
				if (indexSyncError) throw indexSyncError;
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
