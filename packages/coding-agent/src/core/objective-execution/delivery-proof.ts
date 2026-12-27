import { execFile, execFileSync } from "node:child_process";
import { lstatSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import {
	isLocalGitEndpoint,
	isValidBranchPushRef,
	isValidPushEndpoint,
	isValidRemoteName,
	type LocalGitDestinationIdentity,
	sanitizeDeliveryErrorText,
	validateExactBranchPushTarget,
	validateExactTagPushTarget,
} from "../../kernel/delivery-intent.ts";
import { findRepositoryGitDirectory } from "../../kernel/path-scope.ts";
import { readBoundedRegularTextSync } from "../../kernel/storage/bounded-file.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { canonicalizePath, resolvePath } from "../../utils/paths.ts";
import { redactKnownSecrets } from "../security/secret-text.ts";
import { execCommand, GIT_SNAPSHOT_OPTIONS, withoutInheritedGitLocation } from "../util/exec.ts";
import { createProcessScratchDirectory, removeProcessScratchDirectory } from "../util/process-scratch.ts";
import type { CommitReceipt, PublishReceipt, PushReceipt, SideEffectReceipt } from "./delivery-bundle.ts";
import {
	captureRemotePushTargetsSync,
	endpointMatchesPinned,
	formatDeliveryReceiptEndpoint,
	hasConfiguredRemoteCollision,
	isPushEndpointFixedPoint,
	localDestinationsMatch,
	parseSingleConfigNullValue,
	parseSinglePushEndpointOutput,
	pushEndpointCandidates,
	type ResolvedPushTarget,
	resolveAnchoredRealpathSync,
	resolveLocalGitDestinationSync,
	URL_REWRITE_CONFIG_PATTERN,
	withPinnedGitUrlConfig,
} from "./delivery-intent.ts";

/**
 * Git delivery subprocesses.
 * Hooks run: commit uses `git commit -- <paths>`, never `--no-verify` and never `commit-tree`.
 * Signing follows the repo. This port does not set `gpg.program` and does not pass `--no-gpg-sign`.
 * Interactive signing or a credential prompt fails the bounded timeout instead of waiting.
 * `GIT_TERMINAL_PROMPT=0` and `GCM_INTERACTIVE=never` keep the subprocess noninteractive.
 * The receipt checks the tree and parent after commit. A mismatch stops delivery. The ref may
 * already belong to another writer, so the adapter never rewinds it.
 */

const LOCAL_GIT_TIMEOUT_MS = 30_000;
const NETWORK_GIT_TIMEOUT_MS = 120_000;
const GIT_OUTPUT_MAX_BYTES = 1_048_576;

/** Only a check made before a Git write can authorize reconsidering the candidate. */
export class CandidateChangedBeforeDispatch extends Error {}

export interface BranchPushTarget {
	readonly remote: string;
	readonly ref: string;
	readonly expectedSha: string;
	readonly endpoint?: string;
	readonly localDestination?: LocalGitDestinationIdentity;
}

export interface DeliveryProofQuery {
	readonly candidateUntrackedPaths: readonly string[];
	/** Only an attempted push needs a remote observation. */
	readonly push?: BranchPushTarget;
}

export interface DeliveryProofObservation {
	readonly head: string;
	readonly parent: string;
	readonly tree: string;
	readonly push?: PushReceipt;
	/** Residue still in the worktree that belongs to the approved candidate. */
	readonly attributableResidue: readonly string[];
}

export interface ApprovedCandidateTree {
	readonly parent: string;
	readonly tree: string;
	readonly digest: string;
}

export interface OwnedCommitRequest {
	readonly message?: string;
	readonly paths: readonly string[];
	readonly approvedParent: string;
	readonly approvedTreeOid: string;
	readonly signal?: AbortSignal;
	readonly beforeWrite?: () => void;
}

export const candidateTreeDigest: (treeOid: string) => string = sha256Hex;

export function proveCommitReceipt(
	approved: ApprovedCandidateTree,
	sha: string,
	observation: DeliveryProofObservation,
): SideEffectReceipt<CommitReceipt> {
	if (!approved.tree || !approved.parent || !approved.digest)
		return { state: "failed", error: "candidate_tree_unavailable" };
	if (observation.tree !== approved.tree) return { state: "failed", error: "candidate_tree_mismatch" };
	if (observation.parent !== approved.parent) return { state: "failed", error: "commit_parent_mismatch" };
	if (approved.digest !== candidateTreeDigest(observation.tree))
		return { state: "failed", error: "candidate_digest_mismatch" };
	if (observation.head !== sha) return { state: "failed", error: "commit_sha_not_head" };
	if (observation.attributableResidue.length) return { state: "failed", error: "candidate_residue_remains" };
	return { state: "proven", detail: { sha } };
}

export function provePushReceipt(
	target: BranchPushTarget,
	observation: DeliveryProofObservation,
): SideEffectReceipt<PushReceipt> {
	if (!isValidBranchPushRef(target.ref)) return { state: "failed", error: "push_upstream_unavailable" };
	const remote = observation.push;
	if (!remote || remote.remote !== target.remote) return { state: "failed", error: "push_remote_mismatch" };
	if (target.endpoint !== undefined && !endpointMatchesPinned(remote.endpoint, target.endpoint))
		return { state: "failed", error: "push_remote_mismatch" };
	if (remote.ref !== target.ref || remote.observedSha !== target.expectedSha)
		return { state: "failed", error: "push_sha_mismatch" };
	const detail: PushReceipt =
		remote.endpoint !== undefined ? { ...remote, endpoint: formatDeliveryReceiptEndpoint(remote.endpoint) } : remote;
	// A remote update already happened. Drift here cannot be retried as an undispatched candidate.
	if (observation.head !== target.expectedSha || observation.attributableResidue.length)
		return { state: "failed", error: "checkout_changed_after_push", detail };
	return { state: "proven", detail };
}

export interface TagProofObservation {
	readonly tag: string;
	readonly commitSha: string;
	readonly objectSha: string;
}

export interface PublishProofObservation {
	readonly publicationId: string;
	readonly packageName?: string;
	readonly version?: string;
	readonly registry?: string;
	readonly integrity?: string;
	readonly shasum?: string;
}

export interface DeployProofObservation {
	readonly target: string;
	readonly deploymentId: string;
	readonly deployedRevision?: string;
	readonly artifactDigest?: string;
}

export function proveTagReceipt(input: {
	readonly reportedTag?: string;
	readonly tagError?: string;
	readonly expectedTargetSha?: string;
	readonly expectedObjectSha?: string;
	readonly observation?: TagProofObservation;
}): SideEffectReceipt<{ tag: string; targetSha: string; objectSha: string }> {
	if (input.tagError) return { state: "failed", error: input.tagError };
	if (!input.reportedTag) return { state: "failed", error: "Missing tag" };
	if (!input.expectedTargetSha) return { state: "failed", error: "tag_target_unspecified" };
	if (!input.observation) return { state: "failed", error: "tag_proof_unavailable" };
	if (input.observation.tag !== input.reportedTag) return { state: "failed", error: "tag_name_mismatch" };
	if (
		!input.expectedObjectSha ||
		!input.observation.objectSha ||
		input.observation.objectSha !== input.expectedObjectSha
	) {
		return { state: "failed", error: "tag_object_mismatch" };
	}
	if (!input.observation.commitSha || input.observation.commitSha !== input.expectedTargetSha) {
		return { state: "failed", error: "tag_commit_mismatch" };
	}
	return {
		state: "proven",
		detail: {
			tag: input.observation.tag,
			targetSha: input.observation.commitSha,
			objectSha: input.observation.objectSha,
		},
	};
}

export function provePublishReceipt(input: {
	readonly reportedId?: string;
	readonly error?: string;
	readonly expectedIntegrity?: string;
	readonly observation?: PublishProofObservation;
}): SideEffectReceipt<PublishReceipt> {
	if (input.error) return { state: "failed", error: input.error };
	if (!input.reportedId) return { state: "failed", error: "Missing id" };
	if (!input.observation) return { state: "failed", error: "publish_proof_unavailable" };
	if (input.observation.publicationId !== input.reportedId) {
		return { state: "failed", error: "publish_id_mismatch" };
	}
	if (
		(input.expectedIntegrity && input.observation.integrity !== input.expectedIntegrity) ||
		(input.expectedIntegrity && !input.observation.integrity)
	) {
		return { state: "failed", error: "publish_integrity_mismatch" };
	}
	return {
		state: "proven",
		detail: {
			publicationId: input.observation.publicationId,
			...(input.observation.packageName ? { packageName: input.observation.packageName } : {}),
			...(input.observation.version ? { version: input.observation.version } : {}),
			...(input.observation.registry ? { registry: input.observation.registry } : {}),
			...(input.observation.integrity ? { integrity: input.observation.integrity } : {}),
		},
	};
}

export function proveDeployReceipt(input: {
	readonly target: string;
	readonly reportedId?: string;
	readonly error?: string;
	readonly expectedRevision?: string;
	readonly expectedArtifactDigest?: string;
	readonly observation?: DeployProofObservation;
}): SideEffectReceipt<{ target: string; deploymentId?: string }> {
	if (input.error) return { state: "failed", error: input.error, detail: { target: input.target } };
	if (!input.reportedId) return { state: "failed", error: "Missing id", detail: { target: input.target } };
	if (!input.observation)
		return { state: "failed", error: "deploy_proof_unavailable", detail: { target: input.target } };
	if (input.observation.target !== input.target || input.observation.deploymentId !== input.reportedId) {
		return { state: "failed", error: "deploy_id_mismatch", detail: { target: input.target } };
	}
	if (
		input.observation.deployedRevision !== undefined &&
		input.expectedRevision !== undefined &&
		input.observation.deployedRevision !== input.expectedRevision
	) {
		return { state: "failed", error: "deploy_revision_mismatch", detail: { target: input.target } };
	}
	if (
		input.observation.artifactDigest !== undefined &&
		input.expectedArtifactDigest !== undefined &&
		input.observation.artifactDigest !== input.expectedArtifactDigest
	) {
		return { state: "failed", error: "deploy_artifact_mismatch", detail: { target: input.target } };
	}
	return {
		state: "proven",
		detail: { target: input.observation.target, deploymentId: input.observation.deploymentId },
	};
}

interface GitRunOptions {
	readonly signal?: AbortSignal;
	readonly network?: boolean;
	readonly env?: NodeJS.ProcessEnv;
	readonly redactEndpoints?: readonly string[];
}

function formatGitError(raw: unknown, rawEndpoints?: readonly string[]): string {
	return (
		redactKnownSecrets(sanitizeDeliveryErrorText(String(raw ?? ""), rawEndpoints))
			.trim()
			.slice(0, 500) || "git failed"
	);
}

function gitOutput(repoRoot: string, args: readonly string[], options?: GitRunOptions): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			"git",
			[...args],
			{
				cwd: repoRoot,
				encoding: "utf8",
				maxBuffer: GIT_OUTPUT_MAX_BYTES,
				timeout: options?.network ? NETWORK_GIT_TIMEOUT_MS : LOCAL_GIT_TIMEOUT_MS,
				signal: options?.signal,
				env: {
					...withoutInheritedGitLocation(),
					GIT_TERMINAL_PROMPT: "0",
					GCM_INTERACTIVE: "never",
					...options?.env,
				},
			},
			(error, stdout, stderr) => {
				if (error) {
					reject(new Error(formatGitError(stderr || error.message, options?.redactEndpoints)));
					return;
				}
				resolve(String(stdout).replace(/\n$/, ""));
			},
		);
	});
}

function gitText(repoRoot: string, args: readonly string[], options?: GitRunOptions): Promise<string> {
	return gitOutput(repoRoot, args, options).then((text) => text.trim());
}

async function gitExec(
	repoRoot: string,
	args: readonly string[],
	options?: GitRunOptions,
): Promise<{
	code: number;
	stdout: string;
	stderr: string;
	killed: boolean;
	truncated: boolean;
	errorMessage?: string;
}> {
	const result = await execCommand("git", [...args], repoRoot, {
		signal: options?.signal,
		timeout: options?.network ? NETWORK_GIT_TIMEOUT_MS : LOCAL_GIT_TIMEOUT_MS,
		maxBuffer: GIT_OUTPUT_MAX_BYTES,
		env: {
			...withoutInheritedGitLocation(),
			GIT_TERMINAL_PROMPT: "0",
			GCM_INTERACTIVE: "never",
			...options?.env,
		},
	});
	return {
		code: result.code,
		stdout: result.stdout,
		stderr: result.stderr,
		killed: result.killed,
		truncated: result.stdoutTruncated || result.stderrTruncated,
		errorMessage: result.errorMessage,
	};
}

function throwIfGitResultAbnormal(
	result: Awaited<ReturnType<typeof gitExec>>,
	redactEndpoints?: readonly string[],
): void {
	if (result.killed || result.truncated || result.errorMessage !== undefined) {
		throw new Error(formatGitError(result.stderr || result.errorMessage, redactEndpoints));
	}
}

async function gitRawOutput(repoRoot: string, args: readonly string[], options?: GitRunOptions): Promise<string> {
	const result = await gitExec(repoRoot, args, options);
	throwIfGitResultAbnormal(result, options?.redactEndpoints);
	if (result.code !== 0) throw new Error(formatGitError(result.stderr, options?.redactEndpoints));
	return result.stdout;
}

async function assertTagRefQueryAbsent(
	repoRoot: string,
	args: readonly string[],
	presentError: string,
	signal?: AbortSignal,
): Promise<void> {
	const result = await gitExec(repoRoot, args, { signal });
	throwIfGitResultAbnormal(result);
	if (result.code === 0) throw new Error(presentError);
	if (result.code !== 1) throw new Error(formatGitError(result.stderr));
}

async function assertDirectTagRef(repoRoot: string, ref: string, signal?: AbortSignal): Promise<void> {
	await assertTagRefQueryAbsent(repoRoot, ["symbolic-ref", "-q", ref], "tag_ref_symbolic", signal);
}

async function assertDirectTagRefAbsent(repoRoot: string, ref: string, signal?: AbortSignal): Promise<void> {
	await assertDirectTagRef(repoRoot, ref, signal);
	await assertTagRefQueryAbsent(
		repoRoot,
		["show-ref", "--verify", "--quiet", "--", ref],
		"tag_already_exists",
		signal,
	);
}

async function readDirectTagRef(
	repoRoot: string,
	ref: string,
	signal?: AbortSignal,
): Promise<{ objectSha: string; commitSha: string }> {
	await assertDirectTagRef(repoRoot, ref, signal);
	const objectSha = await gitText(repoRoot, ["show-ref", "--verify", "--hash", "--", ref], { signal });
	if (!/^[0-9a-f]{40,64}$/iu.test(objectSha)) throw new Error("tag_object_invalid");
	const commitSha = await gitText(repoRoot, ["rev-parse", `${objectSha}^{}`], { signal });
	return { objectSha, commitSha };
}

async function shouldSignAnnotatedTag(repoRoot: string, signal?: AbortSignal): Promise<boolean> {
	const gpgSign = await gitText(repoRoot, ["config", "--type=bool", "--default=false", "--get", "tag.gpgSign"], {
		signal,
	});
	const forceSignAnnotated = await gitText(
		repoRoot,
		["config", "--type=bool", "--default=false", "--get", "tag.forceSignAnnotated"],
		{ signal },
	);
	return gpgSign === "true" || forceSignAnnotated === "true";
}

function parseGitConfigNullPairs(raw: string): string[] {
	const args: string[] = [];
	for (const entry of raw.split("\0")) {
		if (!entry) continue;
		const nl = entry.indexOf("\n");
		if (nl <= 0) continue;
		const key = entry.slice(0, nl);
		const value = entry.slice(nl + 1);
		args.push("-c", `${key}=${value}`);
	}
	return args;
}

function formatAlternateObjectsDir(objectsDir: string): string {
	const entry =
		objectsDir.includes(delimiter) || objectsDir.startsWith('"')
			? `"${objectsDir.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
			: objectsDir;
	return process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES
		? `${entry}${delimiter}${process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES}`
		: entry;
}

async function prepareSignedTagObject(
	deliveryRoot: string,
	tagName: string,
	sha: string,
	signal?: AbortSignal,
): Promise<{ objectSha: string; rawTag: string }> {
	const tmpDir = createProcessScratchDirectory("pi-signed-tag-");
	try {
		const objectFormat = await gitText(deliveryRoot, ["rev-parse", "--show-object-format"], { signal });
		const objectsDir = resolve(
			deliveryRoot,
			await gitText(deliveryRoot, ["rev-parse", "--git-path", "objects"], { signal }),
		);
		const cfgResult = await gitExec(
			deliveryRoot,
			["config", "--null", "--get-regexp", "^(user|committer|gpg|tag|i18n)\\."],
			{
				signal,
			},
		);
		throwIfGitResultAbnormal(cfgResult);
		if (cfgResult.code !== 0 && cfgResult.code !== 1) throw new Error(formatGitError(cfgResult.stderr));
		const configArgs = cfgResult.code === 0 ? parseGitConfigNullPairs(cfgResult.stdout) : [];
		await gitText(deliveryRoot, ["init", "--bare", `--object-format=${objectFormat}`, tmpDir], { signal });
		const env: NodeJS.ProcessEnv = {
			GIT_ALTERNATE_OBJECT_DIRECTORIES: formatAlternateObjectsDir(objectsDir),
		};
		await gitText(
			deliveryRoot,
			[`--git-dir=${tmpDir}`, ...configArgs, "tag", "-s", "-m", tagName, "--", tagName, sha],
			{
				signal,
				env,
			},
		);
		const signedObjSha = await gitText(
			deliveryRoot,
			["--git-dir", tmpDir, "show-ref", "--verify", "--hash", "--", `refs/tags/${tagName}`],
			{
				signal,
				env,
			},
		);
		const rawTag = await gitRawOutput(deliveryRoot, ["--git-dir", tmpDir, "cat-file", "tag", signedObjSha], {
			signal,
			env,
		});
		return { objectSha: signedObjSha, rawTag };
	} finally {
		removeProcessScratchDirectory(tmpDir);
	}
}

async function gitTextWithInput(
	repoRoot: string,
	args: readonly string[],
	stdin: string,
	options?: GitRunOptions,
): Promise<string> {
	const result = await execCommand("git", [...args], repoRoot, {
		stdin,
		signal: options?.signal,
		timeout: options?.network ? NETWORK_GIT_TIMEOUT_MS : LOCAL_GIT_TIMEOUT_MS,
		maxBuffer: GIT_OUTPUT_MAX_BYTES,
		env: {
			...withoutInheritedGitLocation(),
			GIT_TERMINAL_PROMPT: "0",
			GCM_INTERACTIVE: "never",
			...options?.env,
		},
	});
	if (result.code !== 0 || result.killed || result.stdoutTruncated || result.stderrTruncated) {
		throw new Error(formatGitError(result.stderr || result.errorMessage, options?.redactEndpoints));
	}
	return result.stdout.replace(/\n$/, "").trim();
}

export function parsePorcelainZ(text: string): string[] {
	const parts = text.split("\0");
	const paths: string[] = [];
	for (let index = 0; index < parts.length; index++) {
		const entry = parts[index] ?? "";
		if (entry.length < 4) continue;
		const status = entry.slice(0, 2);
		const path = entry.slice(3);
		const renamed = status.includes("R") || status.includes("C");
		if (renamed) {
			if (path) paths.push(path);
			const destination = parts[index + 1];
			if (destination) {
				paths.push(destination);
				index++;
			}
		} else if (path) {
			paths.push(path);
		}
	}
	return paths;
}

function attributableResidue(porcelain: string, candidateUntrackedPaths: readonly string[]): string[] {
	const untracked = new Set(candidateUntrackedPaths);
	const residue: string[] = [];
	for (const line of porcelain.split("\n")) {
		if (!line) continue;
		const path = line.slice(3).trim();
		if (!path) continue;
		if (line.startsWith("??")) {
			if (untracked.has(path)) residue.push(path);
		} else {
			residue.push(path);
		}
	}
	return residue;
}

const HEX_SHA_RE = /^[0-9a-f]{40,64}$/iu;

async function assertDirectPushEndpointSafe(
	repoRoot: string,
	endpoint: string,
	driftError: string,
	signal?: AbortSignal,
	dispatchTarget?: string,
): Promise<void> {
	const candidates = pushEndpointCandidates(endpoint, dispatchTarget);
	if (candidates.some((c) => !isValidPushEndpoint(c))) throw new Error(driftError);
	const remotesRaw = await gitRawOutput(repoRoot, ["remote"], { signal, redactEndpoints: candidates });
	const remotes = remotesRaw.split(/\r?\n/u).filter((name) => name.length > 0);
	if (candidates.some((c) => hasConfiguredRemoteCollision(c, remotes))) throw new Error(driftError);
	const cfg = await gitExec(repoRoot, ["config", "--null", "--get-regexp", URL_REWRITE_CONFIG_PATTERN], {
		signal,
		redactEndpoints: candidates,
	});
	throwIfGitResultAbnormal(cfg, candidates);
	if (cfg.code !== 0 && cfg.code !== 1) throw new Error(driftError);
	if (cfg.code === 0 && candidates.some((c) => !isPushEndpointFixedPoint(c, cfg.stdout))) throw new Error(driftError);
}

async function resolveLiveSinglePushEndpoint(
	repoRoot: string,
	remote: string,
	driftError: string,
	signal?: AbortSignal,
	dispatchTarget?: string,
): Promise<string> {
	if (!isValidRemoteName(remote)) throw new Error(driftError);
	const urlRes = await gitExec(repoRoot, ["remote", "get-url", "--push", "--all", "--", remote], { signal });
	throwIfGitResultAbnormal(urlRes);
	if (urlRes.code !== 0) throw new Error(driftError);
	const endpoint = parseSinglePushEndpointOutput(urlRes.stdout);
	if (!endpoint) throw new Error(driftError);
	await assertDirectPushEndpointSafe(repoRoot, endpoint, driftError, signal, dispatchTarget);
	return endpoint;
}

/** The branch's own upstream. No remote name or ref is assumed. */
async function trackedUpstream(
	repoRoot: string,
	signal?: AbortSignal,
	dispatchTarget?: string,
): Promise<{ remote: string; ref: string; endpoint: string }> {
	const branch = await gitText(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"], { signal });
	if (branch === "HEAD") throw new Error("Detached HEAD cannot be pushed");
	const remoteRes = await gitExec(repoRoot, ["config", "--null", "--get-all", `branch.${branch}.remote`], { signal });
	const mergeRes = await gitExec(repoRoot, ["config", "--null", "--get-all", `branch.${branch}.merge`], { signal });
	throwIfGitResultAbnormal(remoteRes);
	throwIfGitResultAbnormal(mergeRes);
	if (remoteRes.code === 1 || mergeRes.code === 1) throw new Error(`Branch ${branch} has no upstream`);
	const remote = remoteRes.code === 0 ? parseSingleConfigNullValue(remoteRes.stdout) : undefined;
	const ref = mergeRes.code === 0 ? parseSingleConfigNullValue(mergeRes.stdout) : undefined;
	if (!remote || !ref || !isValidRemoteName(remote) || !isValidBranchPushRef(ref))
		throw new Error("push_upstream_drift");
	const checkRef = await gitExec(repoRoot, ["check-ref-format", ref], { signal });
	throwIfGitResultAbnormal(checkRef);
	if (checkRef.code !== 0) throw new Error("push_upstream_drift");
	const endpoint = await resolveLiveSinglePushEndpoint(
		repoRoot,
		remote,
		"push_upstream_drift",
		signal,
		dispatchTarget,
	);
	return { remote, ref, endpoint };
}

async function porcelainPaths(repoRoot: string, signal?: AbortSignal): Promise<string[]> {
	const text = await gitOutput(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { signal });
	return parsePorcelainZ(text);
}

async function treeForPaths(repoRoot: string, paths: readonly string[], signal?: AbortSignal): Promise<string> {
	const directory = createProcessScratchDirectory("pi-delivery-index-");
	const index = join(directory, "index");
	try {
		const snapshot = (...args: string[]) =>
			gitText(repoRoot, [...GIT_SNAPSHOT_OPTIONS, ...args], {
				signal,
				env: { GIT_INDEX_FILE: index, GIT_LITERAL_PATHSPECS: "1" },
			});
		await snapshot("read-tree", "HEAD");
		if (paths.length > 0) await snapshot("--literal-pathspecs", "add", "--", ...paths);
		const tree = await snapshot("write-tree");
		const diffOut = await gitOutput(
			repoRoot,
			["diff-tree", "--no-ext-diff", "--no-textconv", "--no-renames", "-r", "--name-only", "-z", "HEAD", tree],
			{ signal },
		);
		const owned = new Set(paths);
		for (const changed of diffOut.split("\0")) {
			if (changed && !owned.has(changed)) throw new Error("delivery_unsafe_unowned_changes");
		}
		return tree;
	} finally {
		removeProcessScratchDirectory(directory);
	}
}

interface AdmissionBaseline {
	/** False when the baseline could not be read. Nothing can be attributed without it. */
	readonly readable: boolean;
	readonly paths: readonly string[];
	readonly head: string;
}

function captureBaseline(repoRoot: string): AdmissionBaseline {
	try {
		const head = execFileText(repoRoot, ["rev-parse", "HEAD"]);
		const porcelain = execFileText(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
		return { readable: true, paths: parsePorcelainZ(porcelain), head };
	} catch {
		return { readable: false, paths: [], head: "" };
	}
}

function execFileText(repoRoot: string, args: readonly string[]): string {
	return execFileSync("git", args, {
		cwd: repoRoot,
		encoding: "utf8",
		timeout: LOCAL_GIT_TIMEOUT_MS,
		maxBuffer: GIT_OUTPUT_MAX_BYTES,
		// A failure carries git's stderr in the thrown error instead of printing it to the host terminal.
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...withoutInheritedGitLocation(), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
	}).replace(/\n$/, "");
}

function parseRemoteRefSha(listed: string, exactRef: string): string | undefined {
	let found: string | undefined;
	for (const line of listed.split(/\r?\n/u)) {
		const cols = line.split("\t");
		if (cols.length !== 2 || cols[1] !== exactRef) continue;
		if (!HEX_SHA_RE.test(cols[0]!) || found !== undefined) return undefined;
		found = cols[0];
	}
	return found;
}

function parseRemoteTagShas(listed: string, name: string): { objectSha: string; commitSha: string } {
	const ref = `refs/tags/${name}`;
	const exact = parseRemoteRefSha(listed, ref) ?? "";
	const peeled = parseRemoteRefSha(listed, `${ref}^{}`);
	return { objectSha: exact, commitSha: peeled ?? exact };
}

export interface DeliveryGitExecutor {
	commit?(request: OwnedCommitRequest): Promise<{ sha: string } | undefined>;
	push?(
		target: BranchPushTarget,
		signal?: AbortSignal,
		beforeWrite?: () => void,
	): Promise<{ ref: string; remote?: string; endpoint?: string } | undefined>;
	tag?(
		name: string,
		signal: AbortSignal | undefined,
		targetSha: string,
		beforeWrite?: () => void,
	): Promise<{ tag: string; targetSha?: string; objectSha: string } | undefined>;
	pushTag?(
		request: {
			readonly remote: string;
			readonly name: string;
			readonly expectedSha: string;
			readonly expectedObjectSha?: string;
			readonly endpoint?: string;
			readonly localDestination?: LocalGitDestinationIdentity;
		},
		signal?: AbortSignal,
		beforeWrite?: () => void,
	): Promise<
		{ remote: string; endpoint?: string; tag: string; observedSha: string; observedObjectSha: string } | undefined
	>;
	proveDelivery?(query: DeliveryProofQuery, signal?: AbortSignal): Promise<DeliveryProofObservation>;
	proveTag?(tag: string, signal?: AbortSignal): Promise<TagProofObservation>;
	certifyOwnedCandidate?(paths: readonly string[], signal?: AbortSignal): Promise<ApprovedCandidateTree>;
}

/**
 * Resolve the physical Git checkout root and verify that the nearest `.git` marker agrees with
 * `git rev-parse --show-toplevel`. Fails closed (`valid: false`) on missing, unreadable, malformed,
 * or mismatched repository boundaries.
 */
export function resolvePhysicalDeliveryRoot(repoRoot: string): {
	readonly root: string;
	readonly valid: boolean;
	readonly gitDir?: string;
} {
	const physical = canonicalizePath(resolvePath(repoRoot));
	let marker: ReturnType<typeof findRepositoryGitDirectory>;
	try {
		// shortcut: findRepositoryGitDirectory only exposes "boundary" | "readable" (no "strict" policy in kernel/path-scope.ts).
		marker = findRepositoryGitDirectory(physical, "boundary");
	} catch {
		return { root: physical, valid: false };
	}
	if (!marker?.gitDir) return { root: physical, valid: false };
	let toplevel: string;
	try {
		toplevel = execFileText(physical, ["rev-parse", "--show-toplevel"]);
	} catch {
		return { root: physical, valid: false };
	}
	const canonicalizedToplevel = canonicalizePath(resolvePath(toplevel));
	if (canonicalizePath(resolvePath(marker.root)) !== canonicalizedToplevel) {
		return { root: physical, valid: false };
	}
	return { root: canonicalizedToplevel, valid: true, gitDir: canonicalizePath(resolvePath(marker.gitDir)) };
}

interface FilesystemIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
}

function statDirIdentity(path: string): FilesystemIdentity | undefined {
	try {
		const st = statSync(path, { bigint: true });
		return st.isDirectory() ? { dev: st.dev, ino: st.ino } : undefined;
	} catch {
		return undefined;
	}
}

function lstatMarkerIdentity(path: string): FilesystemIdentity | undefined {
	try {
		const st = lstatSync(path, { bigint: true });
		return st.isDirectory() || st.isFile() ? { dev: st.dev, ino: st.ino } : undefined;
	} catch {
		return undefined;
	}
}

function sameIdentity(a: FilesystemIdentity | undefined, b: FilesystemIdentity | undefined): boolean {
	return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

function resolveCommonGitDir(gitDir: string): { commonDir: string; pointerFile?: string } | undefined {
	const pointerFile = join(gitDir, "commondir");
	let pointerExists = false;
	try {
		pointerExists = lstatSync(pointerFile, { throwIfNoEntry: false }) !== undefined;
	} catch {
		return undefined;
	}
	if (pointerExists) {
		const rawCommon = readBoundedRegularTextSync(pointerFile, 8192)?.trim();
		if (!rawCommon) return undefined;
		const commonDir = resolveAnchoredRealpathSync(gitDir, rawCommon);
		if (!commonDir || !statDirIdentity(commonDir)) return undefined;
		return { commonDir, pointerFile };
	}
	return statDirIdentity(gitDir) ? { commonDir: gitDir } : undefined;
}

/** Only the adapter reaches Git. A local receipt never needs a configured remote. */
export function createRepoGitDelivery(repoRoot: string): Required<DeliveryGitExecutor> {
	const resolved = resolvePhysicalDeliveryRoot(repoRoot);
	const deliveryRoot = resolved.root;
	const rootIdentity = resolved.valid ? statDirIdentity(deliveryRoot) : undefined;
	const gitDirIdentity = resolved.valid && resolved.gitDir ? statDirIdentity(resolved.gitDir) : undefined;
	const gitMarkerIdentity = resolved.valid ? lstatMarkerIdentity(join(deliveryRoot, ".git")) : undefined;
	const common = resolved.valid && resolved.gitDir ? resolveCommonGitDir(resolved.gitDir) : undefined;
	const commonDirIdentity = common ? statDirIdentity(common.commonDir) : undefined;
	const hasCommonDirPointer = Boolean(common?.pointerFile);
	const commonDirPointerIdentity = common?.pointerFile ? lstatMarkerIdentity(common.pointerFile) : undefined;
	const identityValid =
		resolved.valid &&
		resolved.gitDir !== undefined &&
		rootIdentity !== undefined &&
		gitDirIdentity !== undefined &&
		gitMarkerIdentity !== undefined &&
		common !== undefined &&
		commonDirIdentity !== undefined &&
		(!hasCommonDirPointer || commonDirPointerIdentity !== undefined);
	const baseline: AdmissionBaseline = identityValid
		? captureBaseline(deliveryRoot)
		: { readable: false, paths: [], head: "" };
	const baselinePaths = new Set(baseline.paths);
	const admittedRemoteTargets = identityValid
		? captureRemotePushTargetsSync(deliveryRoot)
		: new Map<string, ResolvedPushTarget>();

	function resolvePinnedTarget(
		remote: string,
		targetEndpoint: string | undefined,
		targetLocal: LocalGitDestinationIdentity | undefined,
		missingError: string,
		driftError: string,
	): { endpoint: string; local?: LocalGitDestinationIdentity; dispatch: string } {
		const admitted = admittedRemoteTargets.get(remote);
		if (admitted !== undefined && targetEndpoint !== undefined && targetEndpoint !== admitted.endpoint) {
			throw new Error(driftError);
		}
		const matchesAdmitted = admitted !== undefined;
		const endpoint = targetEndpoint ?? admitted?.endpoint;
		if (!endpoint || !isValidPushEndpoint(endpoint)) throw new Error(missingError);
		if (
			matchesAdmitted &&
			targetLocal &&
			admitted.localDestination &&
			!localDestinationsMatch(targetLocal, admitted.localDestination)
		) {
			throw new Error(driftError);
		}
		const local = targetLocal ?? (matchesAdmitted ? admitted.localDestination : undefined);
		return { endpoint, local, dispatch: local?.canonicalPath ?? endpoint };
	}

	function assertPinnedLocalDestination(
		pinnedEndpoint: string,
		pinnedLocal: LocalGitDestinationIdentity | undefined,
		driftError: string,
	): void {
		if (!isLocalGitEndpoint(pinnedEndpoint) && !pinnedLocal) return;
		if (!pinnedLocal) throw new Error(driftError);
		if (!localDestinationsMatch(resolveLocalGitDestinationSync(deliveryRoot, pinnedEndpoint), pinnedLocal)) {
			throw new Error(driftError);
		}
		if (
			pinnedLocal.canonicalPath !== pinnedEndpoint &&
			!localDestinationsMatch(resolveLocalGitDestinationSync(deliveryRoot, pinnedLocal.canonicalPath), pinnedLocal)
		) {
			throw new Error(driftError);
		}
	}

	function pinnedNetworkOptions(dispatch: string, pinnedEndpoint: string, signal?: AbortSignal): GitRunOptions {
		return {
			signal,
			network: true,
			env: withPinnedGitUrlConfig(withoutInheritedGitLocation(), dispatch),
			redactEndpoints: [pinnedEndpoint, dispatch],
		};
	}

	function assertVerifiedWorktree(): void {
		if (!identityValid || !resolved.gitDir || !common) throw new Error("delivery_repository_unverified");
		const live = resolvePhysicalDeliveryRoot(repoRoot);
		if (!live.valid || live.root !== deliveryRoot || live.gitDir !== resolved.gitDir) {
			throw new Error("delivery_repository_unverified");
		}
		const liveCommon = resolveCommonGitDir(live.gitDir);
		if (
			!sameIdentity(statDirIdentity(live.root), rootIdentity) ||
			!sameIdentity(statDirIdentity(live.gitDir), gitDirIdentity) ||
			!sameIdentity(lstatMarkerIdentity(join(live.root, ".git")), gitMarkerIdentity) ||
			!liveCommon ||
			liveCommon.commonDir !== common.commonDir ||
			!sameIdentity(statDirIdentity(liveCommon.commonDir), commonDirIdentity) ||
			Boolean(liveCommon.pointerFile) !== hasCommonDirPointer ||
			(hasCommonDirPointer && !sameIdentity(lstatMarkerIdentity(liveCommon.pointerFile!), commonDirPointerIdentity))
		) {
			throw new Error("delivery_repository_unverified");
		}
	}

	function assertReadyToWrite(signal?: AbortSignal, beforeWrite?: () => void): void {
		signal?.throwIfAborted();
		beforeWrite?.();
		assertVerifiedWorktree();
	}

	async function requireCleanHead(expectedSha: string, signal?: AbortSignal): Promise<void> {
		if ((await porcelainPaths(deliveryRoot, signal)).length)
			throw new CandidateChangedBeforeDispatch("commit_required_for_dirty_candidate");
		const head = await gitText(deliveryRoot, ["rev-parse", "HEAD"], { signal });
		if (head !== expectedSha) throw new CandidateChangedBeforeDispatch("stale_candidate");
	}

	async function certifyOwnedCandidate(
		paths: readonly string[],
		signal?: AbortSignal,
	): Promise<ApprovedCandidateTree> {
		assertVerifiedWorktree();
		if (paths.length === 0 || !baseline.readable) throw new Error("delivery_unsafe_unowned_changes");
		const current = await porcelainPaths(deliveryRoot, signal);
		const owned = new Set(paths);
		// The property is per path, not per tree: nothing this objective did not produce may enter the
		// commit. A path that was already dirty when delivery opened was produced by someone else --
		// another session, or the operator -- so it is excluded from the candidate tree and from the
		// pathspec commit, and it is not a reason to refuse. A path that appeared *during* the
		// objective and is not owned is unattributable, and that still stops delivery.
		for (const path of current) {
			if (owned.has(path) || baselinePaths.has(path)) continue;
			throw new Error("delivery_unsafe_unowned_changes");
		}
		for (const path of paths) {
			if (baselinePaths.has(path) || !current.includes(path)) throw new Error("delivery_unsafe_unowned_changes");
		}
		const parent = await gitText(deliveryRoot, ["rev-parse", "HEAD"], { signal });
		if (parent !== baseline.head && baseline.head) {
			// The approved parent is the admission HEAD. A moved HEAD is not this objective's commit.
			throw new CandidateChangedBeforeDispatch("commit_parent_mismatch");
		}
		const tree = await treeForPaths(deliveryRoot, paths, signal);
		return { parent, tree, digest: candidateTreeDigest(tree) };
	}

	return {
		certifyOwnedCandidate,
		async commit(request) {
			assertVerifiedWorktree();
			const signal = request.signal;
			const paths = Object.freeze([...request.paths]);
			const approvedParent = request.approvedParent;
			const approvedTreeOid = request.approvedTreeOid;
			const message = request.message?.trim() || "Complete objective";
			if (!approvedParent || !approvedTreeOid) throw new Error("candidate_tree_unavailable");
			const certified = await certifyOwnedCandidate(paths, signal);
			if (certified.parent !== approvedParent) throw new CandidateChangedBeforeDispatch("commit_parent_mismatch");
			if (certified.tree !== approvedTreeOid) throw new CandidateChangedBeforeDispatch("candidate_tree_mismatch");
			assertReadyToWrite(signal, request.beforeWrite);
			const rechecked = await certifyOwnedCandidate(paths, signal);
			if (rechecked.parent !== approvedParent) throw new CandidateChangedBeforeDispatch("commit_parent_mismatch");
			if (rechecked.tree !== approvedTreeOid) throw new CandidateChangedBeforeDispatch("candidate_tree_mismatch");
			assertReadyToWrite(signal, request.beforeWrite);
			// Path-based `git commit` still re-reads the working tree after this JS check returns (not kernel-atomic).
			await gitText(deliveryRoot, ["--literal-pathspecs", "commit", "-m", message, "--", ...paths], {
				signal,
				env: { GIT_LITERAL_PATHSPECS: "1" },
			});
			const sha = await gitText(deliveryRoot, ["rev-parse", "HEAD"], { signal });
			return { sha };
		},
		async push(target, signal, beforeWrite) {
			assertVerifiedWorktree();
			const remote = typeof target?.remote === "string" ? target.remote : "";
			const ref = typeof target?.ref === "string" ? target.ref : "";
			const expectedSha = typeof target?.expectedSha === "string" ? target.expectedSha : "";
			const targetEndpoint =
				target?.endpoint === undefined ? undefined : typeof target.endpoint === "string" ? target.endpoint : "";
			const targetErr = validateExactBranchPushTarget({ remote, ref, endpoint: targetEndpoint });
			if (targetErr) throw new Error(targetErr);
			const pinned = resolvePinnedTarget(
				remote,
				targetEndpoint,
				target?.localDestination,
				"push_upstream_unavailable",
				"push_upstream_drift",
			);
			const verifyPushTarget = async () => {
				const live = await trackedUpstream(deliveryRoot, signal, pinned.dispatch);
				if (live.remote !== remote || live.ref !== ref || live.endpoint !== pinned.endpoint) {
					throw new Error("push_upstream_drift");
				}
				assertPinnedLocalDestination(pinned.endpoint, pinned.local, "push_upstream_drift");
				await requireCleanHead(expectedSha, signal);
			};
			await verifyPushTarget();
			assertReadyToWrite(signal, beforeWrite);
			await verifyPushTarget();
			assertReadyToWrite(signal, beforeWrite);
			await verifyPushTarget();
			assertReadyToWrite(signal, beforeWrite);
			assertPinnedLocalDestination(pinned.endpoint, pinned.local, "push_upstream_drift");
			await gitText(
				deliveryRoot,
				["push", "--no-follow-tags", "--", pinned.dispatch, `${expectedSha}:${ref}`],
				pinnedNetworkOptions(pinned.dispatch, pinned.endpoint, signal),
			);
			return { remote, ref, endpoint: formatDeliveryReceiptEndpoint(pinned.endpoint) };
		},
		async tag(name, signal, targetSha, beforeWrite) {
			assertVerifiedWorktree();
			const tagName = typeof name === "string" ? name : "";
			const sha = typeof targetSha === "string" ? targetSha : "";
			if (!tagName.trim()) throw new Error("tag_name_required");
			if (/[\r\n\0]/.test(tagName)) throw new Error("tag_name_invalid");
			const ref = `refs/tags/${tagName}`;
			try {
				await gitText(deliveryRoot, ["check-ref-format", ref], { signal });
			} catch {
				throw new Error("tag_name_invalid");
			}
			await requireCleanHead(sha, signal);
			await assertDirectTagRefAbsent(deliveryRoot, ref, signal);
			assertReadyToWrite(signal, beforeWrite);
			await requireCleanHead(sha, signal);
			await assertDirectTagRefAbsent(deliveryRoot, ref, signal);
			const mustSign = await shouldSignAnnotatedTag(deliveryRoot, signal);
			let objectSha: string;
			if (mustSign) {
				const prepared = await prepareSignedTagObject(deliveryRoot, tagName, sha, signal);
				assertReadyToWrite(signal, beforeWrite);
				objectSha = await gitTextWithInput(deliveryRoot, ["mktag"], prepared.rawTag, { signal });
				if (objectSha !== prepared.objectSha) throw new Error("tag_object_invalid");
			} else {
				const ident = await gitText(deliveryRoot, ["var", "GIT_COMMITTER_IDENT"], { signal });
				objectSha = await gitTextWithInput(
					deliveryRoot,
					["mktag"],
					`object ${sha}\ntype commit\ntag ${tagName}\ntagger ${ident}\n\n${tagName}\n`,
					{ signal },
				);
			}
			if (!/^[0-9a-f]{40,64}$/iu.test(objectSha)) throw new Error("tag_object_invalid");
			const commitSha = await gitText(deliveryRoot, ["rev-parse", `${objectSha}^{}`], { signal });
			if (commitSha !== sha) throw new Error("tag_commit_mismatch");
			assertReadyToWrite(signal, beforeWrite);
			await requireCleanHead(sha, signal);
			await assertDirectTagRefAbsent(deliveryRoot, ref, signal);
			assertReadyToWrite(signal, beforeWrite);
			await gitText(deliveryRoot, ["update-ref", "--no-deref", ref, objectSha, "0".repeat(objectSha.length)], {
				signal,
			});
			return { tag: tagName, targetSha: commitSha, objectSha };
		},
		async pushTag(request, signal, beforeWrite) {
			assertVerifiedWorktree();
			const name = typeof request?.name === "string" ? request.name.trim() : "";
			const remote = typeof request?.remote === "string" ? request.remote : "";
			const expectedSha = typeof request?.expectedSha === "string" ? request.expectedSha : "";
			const expectedObject =
				typeof request?.expectedObjectSha === "string" ? request.expectedObjectSha.trim() || undefined : undefined;
			const targetEndpoint =
				request?.endpoint === undefined ? undefined : typeof request.endpoint === "string" ? request.endpoint : "";
			if (!name) throw new Error("tag_name_required");
			const targetErr = validateExactTagPushTarget({ remote, name, endpoint: targetEndpoint });
			if (targetErr) throw new Error(targetErr);
			const pinned = resolvePinnedTarget(
				remote,
				targetEndpoint,
				request?.localDestination,
				"tag_push_upstream_unavailable",
				"tag_push_upstream_drift",
			);
			const ref = `refs/tags/${name}`;
			const verifyTagEndpoint = async () => {
				const liveEndpoint = await resolveLiveSinglePushEndpoint(
					deliveryRoot,
					remote,
					"tag_push_upstream_drift",
					signal,
					pinned.dispatch,
				);
				if (liveEndpoint !== pinned.endpoint) throw new Error("tag_push_upstream_drift");
				assertPinnedLocalDestination(pinned.endpoint, pinned.local, "tag_push_upstream_drift");
			};
			await verifyTagEndpoint();
			const { objectSha: object, commitSha: commit } = await readDirectTagRef(deliveryRoot, ref, signal);
			if (expectedObject && object !== expectedObject) throw new Error("tag_object_mismatch");
			if (commit !== expectedSha) throw new Error("tag_commit_mismatch");
			assertReadyToWrite(signal, beforeWrite);
			await verifyTagEndpoint();
			const { objectSha: objectNow, commitSha: commitNow } = await readDirectTagRef(deliveryRoot, ref, signal);
			if (objectNow !== (expectedObject ?? object)) throw new CandidateChangedBeforeDispatch("tag_object_mismatch");
			if (commitNow !== expectedSha) throw new CandidateChangedBeforeDispatch("tag_commit_mismatch");
			assertReadyToWrite(signal, beforeWrite);
			await verifyTagEndpoint();
			const { objectSha: objectFinal, commitSha: commitFinal } = await readDirectTagRef(deliveryRoot, ref, signal);
			if (objectFinal !== objectNow) throw new CandidateChangedBeforeDispatch("tag_object_mismatch");
			if (commitFinal !== expectedSha) throw new CandidateChangedBeforeDispatch("tag_commit_mismatch");
			assertReadyToWrite(signal, beforeWrite);
			assertPinnedLocalDestination(pinned.endpoint, pinned.local, "tag_push_upstream_drift");
			const netOpts = pinnedNetworkOptions(pinned.dispatch, pinned.endpoint, signal);
			await gitText(
				deliveryRoot,
				["push", "--no-follow-tags", "--", pinned.dispatch, `${objectFinal}:${ref}`],
				netOpts,
			);
			await assertDirectPushEndpointSafe(
				deliveryRoot,
				pinned.endpoint,
				"tag_push_upstream_drift",
				signal,
				pinned.dispatch,
			);
			assertPinnedLocalDestination(pinned.endpoint, pinned.local, "tag_push_upstream_drift");
			const listed = await gitText(deliveryRoot, ["ls-remote", "--", pinned.dispatch, ref, `${ref}^{}`], netOpts);
			const { objectSha: observedObjectSha, commitSha: observedSha } = parseRemoteTagShas(listed, name);
			if (!observedObjectSha || observedObjectSha !== objectFinal) throw new Error("tag_push_object_mismatch");
			if (!observedSha || observedSha !== expectedSha) throw new Error("tag_push_sha_mismatch");
			return {
				remote,
				endpoint: formatDeliveryReceiptEndpoint(pinned.endpoint),
				tag: name,
				observedSha,
				observedObjectSha,
			};
		},
		async proveDelivery(query, signal) {
			assertVerifiedWorktree();
			const pushTarget = query.push
				? {
						remote: typeof query.push.remote === "string" ? query.push.remote : "",
						ref: typeof query.push.ref === "string" ? query.push.ref : "",
						endpoint:
							query.push.endpoint === undefined
								? undefined
								: typeof query.push.endpoint === "string"
									? query.push.endpoint
									: "",
						localDestination: query.push.localDestination,
					}
				: undefined;
			const candidateUntrackedPaths = [...query.candidateUntrackedPaths];
			const head = await gitText(deliveryRoot, ["rev-parse", "HEAD"], { signal });
			const tree = await gitText(deliveryRoot, ["rev-parse", `${head}^{tree}`], { signal });
			let parent = "";
			try {
				parent = await gitText(deliveryRoot, ["rev-parse", `${head}^`], { signal });
			} catch {
				parent = "";
			}
			let push: PushReceipt | undefined;
			if (pushTarget) {
				const targetErr = validateExactBranchPushTarget(pushTarget);
				if (targetErr) throw new Error(targetErr);
				const { remote, ref } = pushTarget;
				const pinned = resolvePinnedTarget(
					remote,
					pushTarget.endpoint,
					pushTarget.localDestination,
					"push_upstream_unavailable",
					"push_upstream_drift",
				);
				await assertDirectPushEndpointSafe(
					deliveryRoot,
					pinned.endpoint,
					"push_upstream_drift",
					signal,
					pinned.dispatch,
				);
				assertPinnedLocalDestination(pinned.endpoint, pinned.local, "push_upstream_drift");
				const listed = await gitText(
					deliveryRoot,
					["ls-remote", "--", pinned.dispatch, ref],
					pinnedNetworkOptions(pinned.dispatch, pinned.endpoint, signal),
				);
				const observedSha = parseRemoteRefSha(listed, ref);
				if (!observedSha) throw new Error(`Remote ${remote} has no observed SHA for ${ref}`);
				push = { remote, ref, endpoint: formatDeliveryReceiptEndpoint(pinned.endpoint), observedSha };
			}
			const porcelain = await gitOutput(deliveryRoot, ["status", "--porcelain", "--untracked-files=all"], {
				signal,
			});
			return {
				head,
				parent,
				tree,
				push,
				attributableResidue: attributableResidue(porcelain, candidateUntrackedPaths),
			};
		},
		async proveTag(tag, signal) {
			assertVerifiedWorktree();
			const ref = `refs/tags/${tag}`;
			const { objectSha, commitSha } = await readDirectTagRef(deliveryRoot, ref, signal);
			return { tag, commitSha, objectSha };
		},
	};
}
