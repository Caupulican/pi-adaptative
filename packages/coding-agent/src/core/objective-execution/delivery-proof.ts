import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import {
	branchNameFromSymbolicHeadRef,
	isLocalGitEndpoint,
	isValidBranchPushRef,
	isValidPushEndpoint,
	isValidRemoteName,
	type LocalGitDestinationIdentity,
	parseSymbolicHeadRef,
	sanitizeDeliveryErrorText,
	validateExactBranchPushTarget,
	validateExactTagPushTarget,
} from "../../kernel/delivery-intent.ts";
import { resolveAnchoredRealpathSync, resolvePhysicalGitMetadataSync } from "../../kernel/path-scope.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { canonicalizePath, resolvePath } from "../../utils/paths.ts";
import { redactKnownSecrets } from "../security/secret-text.ts";
import { execCommand, GIT_SNAPSHOT_OPTIONS, withoutInheritedGitLocation } from "../util/exec.ts";
import { createProcessScratchDirectory, removeProcessScratchDirectory } from "../util/process-scratch.ts";
import {
	CommitIndexSyncError,
	CommitPublicationIndeterminateError,
	captureOwnedIndexState,
	writeBoundCommit,
} from "./delivery-bound-commit.ts";
import type { CommitReceipt, PublishReceipt, PushReceipt, SideEffectReceipt } from "./delivery-bundle.ts";
import {
	captureRemotePushTargetsSync,
	cloneLocalDestinationIdentity,
	endpointMatchesPinned,
	formatDeliveryReceiptEndpoint,
	hasConfiguredRemoteCollision,
	isPushEndpointFixedPoint,
	localDestinationsMatch,
	parseSingleConfigNullValue,
	parseSinglePushEndpointOutput,
	pushEndpointCandidates,
	type ResolvedPushTarget,
	readHeadSymbolicRefSync,
	resolveLocalGitDestinationSync,
	URL_REWRITE_CONFIG_PATTERN,
	withPinnedGitUrlConfig,
} from "./delivery-intent.ts";

/**
 * Git delivery subprocesses.
 * Hooks run: commit builds the approved tree in a scratch index, commits in a detached temporary
 * `GIT_DIR` bound to `approvedParent` (never `--no-verify` or `commit-tree`), verifies the resulting
 * tree/parent/non-merge and live `HEAD` symbolic ref, atomically advances `HEAD` via CAS `update-ref`,
 * then syncs only owned paths into the real index. Signing follows the repo; this port does not set
 * `gpg.program` or pass `--no-gpg-sign`. `GIT_TERMINAL_PROMPT=0` and `GCM_INTERACTIVE=never` keep
 * subprocesses noninteractive; interactive prompts fail the bounded timeout instead of waiting.
 */

const LOCAL_GIT_TIMEOUT_MS = 30_000;
const NETWORK_GIT_TIMEOUT_MS = 120_000;
const GIT_OUTPUT_MAX_BYTES = 1_048_576;

export { CommitIndexSyncError, CommitPublicationIndeterminateError };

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
	readonly approvalBinding?: string;
}

export interface OwnedCommitRequest {
	readonly message?: string;
	readonly paths: readonly string[];
	readonly approvedParent: string;
	readonly approvedTreeOid: string;
	readonly approvalBinding?: string;
	readonly signal?: AbortSignal;
	readonly beforeWrite?: () => void;
	readonly assertAuthority?: () => void;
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
	readonly stdin?: string;
}

function formatGitError(raw: unknown, rawEndpoints?: readonly string[]): string {
	return (
		redactKnownSecrets(sanitizeDeliveryErrorText(String(raw ?? ""), rawEndpoints))
			.trim()
			.slice(0, 500) || "git failed"
	);
}

async function gitExec(repoRoot: string, args: readonly string[], options?: GitRunOptions) {
	options?.signal?.throwIfAborted();
	const result = await execCommand("git", [...args], repoRoot, {
		stdin: options?.stdin,
		signal: options?.signal,
		timeout: options?.network ? NETWORK_GIT_TIMEOUT_MS : LOCAL_GIT_TIMEOUT_MS,
		maxBuffer: GIT_OUTPUT_MAX_BYTES,
		env: { ...withoutInheritedGitLocation(), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", ...options?.env },
	});
	return { ...result, truncated: result.stdoutTruncated || result.stderrTruncated };
}

function throwIfGitResultAbnormal(r: Awaited<ReturnType<typeof gitExec>>, redactEndpoints?: readonly string[]): void {
	if (r.killed || r.truncated || r.errorMessage !== undefined)
		throw new Error(formatGitError(r.stderr || r.errorMessage, redactEndpoints));
}

async function gitRawOutput(repoRoot: string, args: readonly string[], options?: GitRunOptions): Promise<string> {
	const r = await gitExec(repoRoot, args, options);
	throwIfGitResultAbnormal(r, options?.redactEndpoints);
	if (r.code !== 0) throw new Error(formatGitError(r.stderr || r.stdout, options?.redactEndpoints));
	return r.stdout;
}

const gitOutput = async (repoRoot: string, args: readonly string[], options?: GitRunOptions) =>
	(await gitRawOutput(repoRoot, args, options)).replace(/\r?\n$/u, "");

const gitText = (repoRoot: string, args: readonly string[], options?: GitRunOptions) =>
	gitOutput(repoRoot, args, options).then((text) => text.trim());

const gitTextWithInput = (repoRoot: string, args: readonly string[], stdin: string, options?: GitRunOptions) =>
	gitText(repoRoot, args, { ...options, stdin });

async function assertGitQueryCode(
	repoRoot: string,
	args: readonly string[],
	presentError: string,
	signal?: AbortSignal,
): Promise<void> {
	const r = await gitExec(repoRoot, args, { signal });
	throwIfGitResultAbnormal(r);
	if (r.code === 0) throw new Error(presentError);
	if (r.code !== 1) throw new Error(formatGitError(r.stderr));
}

const assertDirectTagRef = (repoRoot: string, ref: string, signal?: AbortSignal) =>
	assertGitQueryCode(repoRoot, ["symbolic-ref", "-q", ref], "tag_ref_symbolic", signal);

async function assertDirectTagRefAbsent(repoRoot: string, ref: string, signal?: AbortSignal): Promise<void> {
	await assertDirectTagRef(repoRoot, ref, signal);
	await assertGitQueryCode(repoRoot, ["show-ref", "--verify", "--quiet", "--", ref], "tag_already_exists", signal);
}

async function readDirectTagRef(repoRoot: string, ref: string, signal?: AbortSignal) {
	await assertDirectTagRef(repoRoot, ref, signal);
	const objectSha = await gitText(repoRoot, ["show-ref", "--verify", "--hash", "--", ref], { signal });
	if (!HEX_SHA_RE.test(objectSha)) throw new Error("tag_object_invalid");
	return { objectSha, commitSha: await gitText(repoRoot, ["rev-parse", `${objectSha}^{}`], { signal }) };
}

async function shouldSignAnnotatedTag(repoRoot: string, signal?: AbortSignal): Promise<boolean> {
	const opt = { signal };
	const getBool = (key: string) => gitText(repoRoot, ["config", "--type=bool", "--default=false", "--get", key], opt);
	return (await getBool("tag.gpgSign")) === "true" || (await getBool("tag.forceSignAnnotated")) === "true";
}

interface TagSigningPolicy {
	readonly mustSign: boolean;
	readonly configSnapshot: string;
	readonly committerIdentity: string;
	readonly gnupgHome: string;
}

async function captureTagSigningPolicy(repoRoot: string, signal?: AbortSignal): Promise<TagSigningPolicy> {
	const mustSign = await shouldSignAnnotatedTag(repoRoot, signal);
	const cfg = await gitExec(repoRoot, ["config", "--null", "--get-regexp", "^(user|committer|gpg|tag|i18n)\\."], {
		signal,
	});
	throwIfGitResultAbnormal(cfg);
	if (cfg.code !== 0 && cfg.code !== 1) throw new Error(formatGitError(cfg.stderr));
	const configSnapshot = cfg.code === 0 ? cfg.stdout : "";
	const committerIdentity = (await gitOutput(repoRoot, ["var", "GIT_COMMITTER_IDENT"], { signal })).replace(
		/\s+\d+\s+[+-]\d{4}$/u,
		"",
	);
	return { mustSign, configSnapshot, committerIdentity, gnupgHome: process.env.GNUPGHOME ?? "" };
}

async function assertTagSigningPolicyUnchanged(
	repoRoot: string,
	expected: TagSigningPolicy,
	signal?: AbortSignal,
): Promise<void> {
	const live = await captureTagSigningPolicy(repoRoot, signal);
	if (
		live.mustSign !== expected.mustSign ||
		live.configSnapshot !== expected.configSnapshot ||
		live.committerIdentity !== expected.committerIdentity ||
		live.gnupgHome !== expected.gnupgHome
	) {
		throw new CandidateChangedBeforeDispatch("tag_signing_policy_changed");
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

async function prepareSignedTagObject(
	deliveryRoot: string,
	tagName: string,
	sha: string,
	configSnapshot: string,
	signal?: AbortSignal,
) {
	const tmpDir = createProcessScratchDirectory("pi-signed-tag-");
	try {
		const objectFormat = await gitText(deliveryRoot, ["rev-parse", "--show-object-format"], { signal });
		const objectsDir = resolve(
			deliveryRoot,
			await gitOutput(deliveryRoot, ["rev-parse", "--git-path", "objects"], { signal }),
		);
		const configArgs = configSnapshot ? parseGitConfigNullPairs(configSnapshot) : [];
		await gitText(deliveryRoot, ["init", "--bare", `--object-format=${objectFormat}`, tmpDir], { signal });
		const env: NodeJS.ProcessEnv = { GIT_ALTERNATE_OBJECT_DIRECTORIES: formatAlternateObjectsDir(objectsDir) };
		const opts = { signal, env };
		await gitText(
			deliveryRoot,
			[`--git-dir=${tmpDir}`, ...configArgs, "tag", "-s", "-m", tagName, "--", tagName, sha],
			opts,
		);
		const objectSha = await gitText(
			deliveryRoot,
			["--git-dir", tmpDir, "show-ref", "--verify", "--hash", "--", `refs/tags/${tagName}`],
			opts,
		);
		const rawTag = await gitRawOutput(deliveryRoot, ["--git-dir", tmpDir, "cat-file", "tag", objectSha], opts);
		return { objectSha, rawTag };
	} finally {
		removeProcessScratchDirectory(tmpDir);
	}
}

export function parsePorcelainZ(text: string): string[] {
	const parts = text.split("\0");
	const paths: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		const entry = parts[i] ?? "";
		if (entry.length < 4) continue;
		const status = entry.slice(0, 2);
		const p = entry.slice(3);
		if (p) paths.push(p);
		if ((status.includes("R") || status.includes("C")) && parts[i + 1]) paths.push(parts[++i]!);
	}
	return paths;
}

function attributableResidue(porcelain: string, candidateUntrackedPaths: readonly string[]): string[] {
	const untracked = new Set(candidateUntrackedPaths);
	const residue: string[] = [];
	for (const line of porcelain.split("\n")) {
		const p = line ? line.slice(3).trim() : "";
		if (p && (!line.startsWith("??") || untracked.has(p))) residue.push(p);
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
	const branch = branchNameFromSymbolicHeadRef(await readHeadSymbolicRef(repoRoot, signal));
	if (!branch) throw new Error("Detached HEAD cannot be pushed");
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

async function buildOwnedTree(
	repoRoot: string,
	parent: string,
	paths: readonly string[],
	signal?: AbortSignal,
): Promise<{ directory: string; index: string; tree: string }> {
	const directory = createProcessScratchDirectory("pi-delivery-index-");
	const index = join(directory, "index");
	try {
		const snapshot = (...args: string[]) =>
			gitText(repoRoot, [...GIT_SNAPSHOT_OPTIONS, ...args], {
				signal,
				env: { GIT_INDEX_FILE: index, GIT_LITERAL_PATHSPECS: "1" },
			});
		await snapshot("read-tree", parent);
		if (paths.length > 0) await snapshot("--literal-pathspecs", "add", "--", ...paths);
		const tree = await snapshot("write-tree");
		const diffOut = await gitOutput(
			repoRoot,
			["diff-tree", "--no-ext-diff", "--no-textconv", "--no-renames", "-r", "--name-only", "-z", parent, tree],
			{ signal },
		);
		const owned = new Set(paths);
		for (const changed of diffOut.split("\0")) {
			if (changed && !owned.has(changed)) throw new Error("delivery_unsafe_unowned_changes");
		}
		return { directory, index, tree };
	} catch (error) {
		removeProcessScratchDirectory(directory);
		throw error;
	}
}

interface AdmissionBaseline {
	/** False when the baseline could not be read. Nothing can be attributed without it. */
	readonly readable: boolean;
	readonly paths: readonly string[];
	readonly head: string;
	readonly headRef?: string;
}

function captureBaseline(repoRoot: string): AdmissionBaseline {
	try {
		const head = execFileText(repoRoot, ["rev-parse", "HEAD"]);
		const sym = readHeadSymbolicRefSync(repoRoot);
		if (!sym.ok) return { readable: false, paths: [], head: "" };
		const porcelain = execFileText(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
		return { readable: true, paths: parsePorcelainZ(porcelain), head, headRef: sym.headRef };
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
	}).replace(/\r?\n$/u, "");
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
		assertAuthority?: () => void,
	): Promise<{ ref: string; remote?: string; endpoint?: string } | undefined>;
	tag?(
		name: string,
		signal: AbortSignal | undefined,
		targetSha: string,
		beforeWrite?: () => void,
		assertAuthority?: () => void,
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
		assertAuthority?: () => void,
	): Promise<
		{ remote: string; endpoint?: string; tag: string; observedSha: string; observedObjectSha: string } | undefined
	>;
	proveDelivery?(query: DeliveryProofQuery, signal?: AbortSignal): Promise<DeliveryProofObservation>;
	proveTag?(tag: string, signal?: AbortSignal): Promise<TagProofObservation>;
	certifyOwnedCandidate?(paths: readonly string[], signal?: AbortSignal): Promise<ApprovedCandidateTree>;
}

interface PhysicalDeliveryIdentity {
	readonly root: string;
	readonly valid: boolean;
	readonly gitDir?: string;
	readonly commonDir?: string;
	readonly commonDirPointerFile?: string;
}

function resolvePhysicalDeliveryIdentity(repoRoot: string): PhysicalDeliveryIdentity {
	const physical = canonicalizePath(resolvePath(repoRoot));
	if (!statDirIdentity(physical)) return { root: physical, valid: false };
	const meta = resolvePhysicalGitMetadataSync(physical);
	if (meta.status !== "valid") return { root: physical, valid: false };
	let raw: string;
	try {
		raw = execFileText(physical, ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"]);
	} catch {
		return { root: physical, valid: false };
	}
	const lines = raw.split(/\r?\n/u);
	if (lines.length !== 3) return { root: physical, valid: false };
	const observedRoot = resolveAnchoredRealpathSync(physical, lines[0]!);
	const observedGitDir = resolveAnchoredRealpathSync(physical, lines[1]!);
	const observedCommonDir = resolveAnchoredRealpathSync(physical, lines[2]!);
	if (observedRoot !== meta.root || observedGitDir !== meta.gitDir || observedCommonDir !== meta.commonDir) {
		return { root: physical, valid: false };
	}
	return {
		root: meta.root,
		valid: true,
		gitDir: meta.gitDir,
		commonDir: meta.commonDir,
		...(meta.commonDirPointerFile ? { commonDirPointerFile: meta.commonDirPointerFile } : {}),
	};
}

/**
 * Resolve the physical Git checkout root and verify that the nearest `.git` marker agrees with
 * `git rev-parse`. Fails closed (`valid: false`) on missing, unreadable, malformed, or mismatched boundaries.
 */
export function resolvePhysicalDeliveryRoot(repoRoot: string): {
	readonly root: string;
	readonly valid: boolean;
	readonly gitDir?: string;
} {
	const resolved = resolvePhysicalDeliveryIdentity(repoRoot);
	if (!resolved.valid) return { root: resolved.root, valid: false };
	return { root: resolved.root, valid: true, ...(resolved.gitDir ? { gitDir: resolved.gitDir } : {}) };
}

interface FilesystemIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
}

function statId(path: string, lstat = false): FilesystemIdentity | undefined {
	try {
		const st = lstat ? lstatSync(path, { bigint: true }) : statSync(path, { bigint: true });
		return st.isDirectory() || (lstat && st.isFile()) ? { dev: st.dev, ino: st.ino } : undefined;
	} catch {
		return undefined;
	}
}
const statDirIdentity = (path: string) => statId(path, false);
const lstatMarkerIdentity = (path: string) => statId(path, true);
const sameIdentity = (a?: FilesystemIdentity, b?: FilesystemIdentity) =>
	a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;

function cloneLocalArg(raw: unknown, driftError: string): LocalGitDestinationIdentity | undefined {
	if (raw === undefined) return undefined;
	const cloned = cloneLocalDestinationIdentity(raw);
	if (!cloned) throw new Error(driftError);
	return cloned;
}

const asStr = (value: unknown) => (typeof value === "string" ? value : "");
const asOptStr = (value: unknown) => (value === undefined ? undefined : asStr(value));

async function readHeadSymbolicRef(repoRoot: string, signal?: AbortSignal): Promise<string | undefined> {
	const r = await gitExec(repoRoot, ["symbolic-ref", "-q", "HEAD"], { signal });
	throwIfGitResultAbnormal(r);
	if (r.code === 0) return parseSymbolicHeadRef(r.stdout);
	if (r.code === 1) return undefined;
	throw new Error(formatGitError(r.stderr));
}

function canonicalizeOwnedPaths(paths: readonly string[]): readonly string[] {
	return Object.freeze([...new Set(paths)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((value, i) => value === b[i]);
}

function captureWorktreeIds(id: PhysicalDeliveryIdentity) {
	if (!id.valid || !id.gitDir || !id.commonDir) return undefined;
	const rootId = statDirIdentity(id.root);
	const gitDirId = statDirIdentity(id.gitDir);
	const markerId = lstatMarkerIdentity(join(id.root, ".git"));
	const commonDirId = statDirIdentity(id.commonDir);
	const pointerId = id.commonDirPointerFile ? lstatMarkerIdentity(id.commonDirPointerFile) : undefined;
	if (!rootId || !gitDirId || !markerId || !commonDirId || (id.commonDirPointerFile && !pointerId)) return undefined;
	return {
		root: id.root,
		gitDir: id.gitDir,
		commonDir: id.commonDir,
		rootId,
		gitDirId,
		markerId,
		commonDirId,
		pointerId,
	};
}

/** Only the adapter reaches Git. A local receipt never needs a configured remote. */
export function createRepoGitDelivery(repoRoot: string): Required<DeliveryGitExecutor> {
	const resolved = resolvePhysicalDeliveryIdentity(repoRoot);
	const deliveryRoot = resolved.root;
	const initialIds = captureWorktreeIds(resolved);
	const commonDir = initialIds?.commonDir;
	const identityValid = initialIds !== undefined;
	const baseline: AdmissionBaseline = identityValid
		? captureBaseline(deliveryRoot)
		: { readable: false, paths: [], head: "" };
	const baselinePaths = new Set(baseline.paths);
	const admittedRemoteTargets = identityValid
		? captureRemotePushTargetsSync(deliveryRoot)
		: new Map<string, ResolvedPushTarget>();
	const certifiedBindings = new Map<
		string,
		{
			readonly parent: string;
			readonly tree: string;
			readonly paths: readonly string[];
			readonly expectedIndexState: string;
		}
	>();
	const boundCommitGit = {
		exec: gitExec,
		throwIfAbnormal: throwIfGitResultAbnormal,
		rawOutput: gitRawOutput,
		output: gitOutput,
		text: gitText,
		assertQueryCode: assertGitQueryCode,
		readHeadSymbolicRef,
	};

	function resolvePinnedTarget(
		remote: string,
		targetEndpoint: string | undefined,
		targetLocal: unknown,
		missingError: string,
		driftError: string,
	): { endpoint: string; local?: LocalGitDestinationIdentity; dispatch: string } {
		const admitted = admittedRemoteTargets.get(remote);
		if (admitted !== undefined && targetEndpoint !== undefined && targetEndpoint !== admitted.endpoint)
			throw new Error(driftError);
		const endpoint = targetEndpoint ?? admitted?.endpoint;
		if (!endpoint || !isValidPushEndpoint(endpoint)) throw new Error(missingError);
		const callerLocal = cloneLocalArg(targetLocal, driftError);
		const admittedLocal = admitted?.localDestination;
		if ((callerLocal || admittedLocal) && !isLocalGitEndpoint(endpoint)) throw new Error(driftError);
		if (callerLocal && admittedLocal && !localDestinationsMatch(callerLocal, admittedLocal))
			throw new Error(driftError);
		const local = admittedLocal ?? callerLocal;
		return { endpoint, local, dispatch: local?.canonicalPath ?? endpoint };
	}

	function assertPinnedLocalDestination(
		pinnedEndpoint: string,
		pinnedLocal: LocalGitDestinationIdentity | undefined,
		driftError: string,
	): void {
		if (!isLocalGitEndpoint(pinnedEndpoint) && !pinnedLocal) return;
		if (!pinnedLocal) throw new Error(driftError);
		const check = (ep: string) =>
			localDestinationsMatch(resolveLocalGitDestinationSync(deliveryRoot, ep), pinnedLocal);
		if (
			!check(pinnedEndpoint) ||
			(pinnedLocal.canonicalPath !== pinnedEndpoint && !check(pinnedLocal.canonicalPath))
		) {
			throw new Error(driftError);
		}
	}

	const pinnedNetworkOptions = (dispatch: string, pinnedEndpoint: string, signal?: AbortSignal): GitRunOptions => ({
		signal,
		network: true,
		env: withPinnedGitUrlConfig(withoutInheritedGitLocation(), dispatch),
		redactEndpoints: [pinnedEndpoint, dispatch],
	});

	function assertVerifiedWorktree(): void {
		if (!initialIds) throw new Error("delivery_repository_unverified");
		const live = captureWorktreeIds(resolvePhysicalDeliveryIdentity(repoRoot));
		if (
			!live ||
			live.root !== initialIds.root ||
			live.gitDir !== initialIds.gitDir ||
			live.commonDir !== initialIds.commonDir ||
			!sameIdentity(live.rootId, initialIds.rootId) ||
			!sameIdentity(live.gitDirId, initialIds.gitDirId) ||
			!sameIdentity(live.markerId, initialIds.markerId) ||
			!sameIdentity(live.commonDirId, initialIds.commonDirId) ||
			Boolean(live.pointerId) !== Boolean(initialIds.pointerId) ||
			(initialIds.pointerId && !sameIdentity(live.pointerId, initialIds.pointerId))
		) {
			throw new Error("delivery_repository_unverified");
		}
	}

	function assertReadyToWrite(signal?: AbortSignal, beforeWrite?: () => void, assertAuthority?: () => void): void {
		signal?.throwIfAborted();
		beforeWrite?.();
		if (assertAuthority && assertAuthority !== beforeWrite) assertAuthority();
		assertVerifiedWorktree();
	}

	async function requireCleanHead(expectedSha: string, signal?: AbortSignal): Promise<void> {
		if ((await porcelainPaths(deliveryRoot, signal)).length)
			throw new CandidateChangedBeforeDispatch("commit_required_for_dirty_candidate");
		const head = await gitText(deliveryRoot, ["rev-parse", "HEAD"], { signal });
		if (head !== expectedSha) throw new CandidateChangedBeforeDispatch("stale_candidate");
	}

	async function assertOwnedPaths(
		paths: readonly string[],
		signal?: AbortSignal,
	): Promise<{ parent: string; headRef: string | undefined }> {
		assertVerifiedWorktree();
		if (paths.length === 0 || !baseline.readable) throw new Error("delivery_unsafe_unowned_changes");
		const current = await porcelainPaths(deliveryRoot, signal);
		const owned = new Set(paths);
		// Only paths produced by this objective may enter the commit; pre-existing baseline dirt is excluded.
		for (const path of current) {
			if (!owned.has(path) && !baselinePaths.has(path)) throw new Error("delivery_unsafe_unowned_changes");
		}
		for (const path of paths) {
			if (baselinePaths.has(path) || !current.includes(path)) throw new Error("delivery_unsafe_unowned_changes");
		}
		const parent = await gitText(deliveryRoot, ["rev-parse", "HEAD"], { signal });
		if (parent !== baseline.head && baseline.head) throw new CandidateChangedBeforeDispatch("commit_parent_mismatch");
		const headRef = await readHeadSymbolicRef(deliveryRoot, signal);
		if (baseline.head && headRef !== baseline.headRef)
			throw new CandidateChangedBeforeDispatch("commit_parent_mismatch");
		return { parent, headRef };
	}

	async function certifyOwnedCandidate(
		rawPaths: readonly string[],
		signal?: AbortSignal,
	): Promise<ApprovedCandidateTree> {
		const paths = canonicalizeOwnedPaths(rawPaths);
		const { parent } = await assertOwnedPaths(paths, signal);
		const expectedIndexState = await captureOwnedIndexState(deliveryRoot, paths, signal);
		const built = await buildOwnedTree(deliveryRoot, parent, paths, signal);
		removeProcessScratchDirectory(built.directory);
		const approvalBinding = randomBytes(16).toString("hex");
		certifiedBindings.set(approvalBinding, { parent, tree: built.tree, paths, expectedIndexState });
		return { parent, tree: built.tree, digest: candidateTreeDigest(built.tree), approvalBinding };
	}

	return {
		certifyOwnedCandidate,
		async commit(request) {
			assertVerifiedWorktree();
			const signal = request.signal;
			const paths = canonicalizeOwnedPaths(request.paths);
			const approvedParent = request.approvedParent;
			const approvedTreeOid = request.approvedTreeOid;
			const message = request.message?.trim() || "Complete objective";
			if (!approvedParent || !approvedTreeOid) throw new Error("candidate_tree_unavailable");
			const approvalBinding = request.approvalBinding;
			const binding = approvalBinding ? certifiedBindings.get(approvalBinding) : undefined;
			if (
				!binding ||
				binding.parent !== approvedParent ||
				binding.tree !== approvedTreeOid ||
				!sameStringList(binding.paths, paths)
			) {
				throw new Error("candidate_approval_binding_missing");
			}
			const prechecked = await assertOwnedPaths(paths, signal);
			if (prechecked.parent !== approvedParent) throw new CandidateChangedBeforeDispatch("commit_parent_mismatch");
			const prebuilt = await buildOwnedTree(deliveryRoot, approvedParent, paths, signal);
			removeProcessScratchDirectory(prebuilt.directory);
			if (prebuilt.tree !== approvedTreeOid) throw new CandidateChangedBeforeDispatch("candidate_tree_mismatch");
			if ((await captureOwnedIndexState(deliveryRoot, binding.paths, signal)) !== binding.expectedIndexState) {
				throw new CandidateChangedBeforeDispatch("index_changed_before_commit");
			}
			assertReadyToWrite(signal, request.beforeWrite, request.assertAuthority);
			const rechecked = await assertOwnedPaths(paths, signal);
			if (rechecked.parent !== approvedParent) throw new CandidateChangedBeforeDispatch("commit_parent_mismatch");
			const built = await buildOwnedTree(deliveryRoot, approvedParent, paths, signal);
			let consumeBinding = false;
			try {
				if (built.tree !== approvedTreeOid) throw new CandidateChangedBeforeDispatch("candidate_tree_mismatch");
				assertReadyToWrite(signal, undefined, request.assertAuthority);
				const sha = await writeBoundCommit({
					deliveryRoot,
					resolvedGitDir: resolved.gitDir!,
					commonDir: commonDir!,
					directory: built.directory,
					tempIndex: built.index,
					approvedParent,
					approvedTreeOid,
					paths,
					expectedIndexState: binding.expectedIndexState,
					headRefBefore: rechecked.headRef,
					message,
					signal,
					assertAuthority: request.assertAuthority,
					assertReadyToWrite,
					candidateChanged: (reason) => new CandidateChangedBeforeDispatch(reason),
					git: boundCommitGit,
				});
				consumeBinding = true;
				return { sha };
			} catch (error) {
				if (error instanceof CommitIndexSyncError || error instanceof CommitPublicationIndeterminateError) {
					consumeBinding = true;
				}
				throw error;
			} finally {
				if (consumeBinding && approvalBinding) certifiedBindings.delete(approvalBinding);
				removeProcessScratchDirectory(built.directory);
			}
		},
		async push(target, signal, beforeWrite, assertAuthority) {
			assertVerifiedWorktree();
			const remote = asStr(target?.remote);
			const ref = asStr(target?.ref);
			const expectedSha = asStr(target?.expectedSha);
			const targetEndpoint = asOptStr(target?.endpoint);
			const callerLocal = cloneLocalArg(target?.localDestination, "push_upstream_drift");
			const targetErr = validateExactBranchPushTarget({ remote, ref, endpoint: targetEndpoint });
			if (targetErr) throw new Error(targetErr);
			const pinned = resolvePinnedTarget(
				remote,
				targetEndpoint,
				callerLocal,
				"push_upstream_unavailable",
				"push_upstream_drift",
			);
			const verifyPushTarget = async () => {
				const live = await trackedUpstream(deliveryRoot, signal, pinned.dispatch);
				if (live.remote !== remote || live.ref !== ref || live.endpoint !== pinned.endpoint)
					throw new Error("push_upstream_drift");
				assertPinnedLocalDestination(pinned.endpoint, pinned.local, "push_upstream_drift");
				await requireCleanHead(expectedSha, signal);
			};
			await verifyPushTarget();
			assertReadyToWrite(signal, beforeWrite, assertAuthority);
			await verifyPushTarget();
			assertReadyToWrite(signal, beforeWrite, assertAuthority);
			await verifyPushTarget();
			assertReadyToWrite(signal, undefined, assertAuthority);
			assertPinnedLocalDestination(pinned.endpoint, pinned.local, "push_upstream_drift");
			await gitText(
				deliveryRoot,
				["push", "--no-follow-tags", "--", pinned.dispatch, `${expectedSha}:${ref}`],
				pinnedNetworkOptions(pinned.dispatch, pinned.endpoint, signal),
			);
			return { remote, ref, endpoint: formatDeliveryReceiptEndpoint(pinned.endpoint) };
		},
		async tag(name, signal, targetSha, beforeWrite, assertAuthority) {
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
			const verifyTagReady = async () => {
				await requireCleanHead(sha, signal);
				await assertDirectTagRefAbsent(deliveryRoot, ref, signal);
			};
			await verifyTagReady();
			assertReadyToWrite(signal, beforeWrite, assertAuthority);
			await verifyTagReady();
			const tagPolicy = await captureTagSigningPolicy(deliveryRoot, signal);
			let objectSha: string;
			if (tagPolicy.mustSign) {
				const prepared = await prepareSignedTagObject(deliveryRoot, tagName, sha, tagPolicy.configSnapshot, signal);
				assertReadyToWrite(signal, beforeWrite, assertAuthority);
				await assertTagSigningPolicyUnchanged(deliveryRoot, tagPolicy, signal);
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
			assertReadyToWrite(signal, beforeWrite, assertAuthority);
			await verifyTagReady();
			await assertTagSigningPolicyUnchanged(deliveryRoot, tagPolicy, signal);
			assertReadyToWrite(signal, undefined, assertAuthority);
			await assertTagSigningPolicyUnchanged(deliveryRoot, tagPolicy, signal);
			await gitText(deliveryRoot, ["update-ref", "--no-deref", ref, objectSha, "0".repeat(objectSha.length)], {
				signal,
			});
			return { tag: tagName, targetSha: commitSha, objectSha };
		},
		async pushTag(request, signal, beforeWrite, assertAuthority) {
			assertVerifiedWorktree();
			const name = asStr(request?.name).trim();
			const remote = asStr(request?.remote);
			const expectedSha = asStr(request?.expectedSha);
			const expectedObject = asStr(request?.expectedObjectSha).trim() || undefined;
			const targetEndpoint = asOptStr(request?.endpoint);
			const callerLocal = cloneLocalArg(request?.localDestination, "tag_push_upstream_drift");
			if (!name) throw new Error("tag_name_required");
			const targetErr = validateExactTagPushTarget({ remote, name, endpoint: targetEndpoint });
			if (targetErr) throw new Error(targetErr);
			const pinned = resolvePinnedTarget(
				remote,
				targetEndpoint,
				callerLocal,
				"tag_push_upstream_unavailable",
				"tag_push_upstream_drift",
			);
			const ref = `refs/tags/${name}`;
			const verifyTagRef = async (expectedObj: string | undefined, beforeDispatch = false) => {
				const liveEndpoint = await resolveLiveSinglePushEndpoint(
					deliveryRoot,
					remote,
					"tag_push_upstream_drift",
					signal,
					pinned.dispatch,
				);
				if (liveEndpoint !== pinned.endpoint) throw new Error("tag_push_upstream_drift");
				assertPinnedLocalDestination(pinned.endpoint, pinned.local, "tag_push_upstream_drift");
				const { objectSha, commitSha } = await readDirectTagRef(deliveryRoot, ref, signal);
				const fail = (msg: string) => (beforeDispatch ? new CandidateChangedBeforeDispatch(msg) : new Error(msg));
				if (expectedObj && objectSha !== expectedObj) throw fail("tag_object_mismatch");
				if (commitSha !== expectedSha) throw fail("tag_commit_mismatch");
				return objectSha;
			};
			const object = await verifyTagRef(expectedObject);
			assertReadyToWrite(signal, beforeWrite, assertAuthority);
			const objectNow = await verifyTagRef(expectedObject ?? object, true);
			assertReadyToWrite(signal, beforeWrite, assertAuthority);
			const objectFinal = await verifyTagRef(objectNow, true);
			assertReadyToWrite(signal, undefined, assertAuthority);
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
						remote: asStr(query.push.remote),
						ref: asStr(query.push.ref),
						endpoint: asOptStr(query.push.endpoint),
						localDestination: cloneLocalArg(query.push.localDestination, "push_upstream_drift"),
					}
				: undefined;
			const candidateUntrackedPaths = [...query.candidateUntrackedPaths];
			const head = await gitText(deliveryRoot, ["rev-parse", "HEAD"], { signal });
			const tree = await gitText(deliveryRoot, ["rev-parse", `${head}^{tree}`], { signal });
			const parent = await gitText(deliveryRoot, ["rev-parse", `${head}^`], { signal }).catch(() => "");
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
