/**
 * Immutable delivery authority compiled once from the trusted start instruction.
 * Later repo state may validate this intent. It cannot expand or retarget it.
 * Coding verbs (fix, implement, repair, refactor, build) grant nothing here.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	branchNameFromSymbolicHeadRef,
	type DeliveryAdmission,
	type DeliveryInitialGitGrant,
	type DeliveryInitialReleaseGrant,
	type DeliveryIntent,
	type DeliveryUnresolved,
	type DeployAdapterIntent,
	type GitCommitIntent,
	type GithubReleaseIntent,
	type GitPushIntent,
	type GitTagIntent,
	isLocalGitEndpoint,
	isValidBranchPushRef,
	isValidPushEndpoint,
	isValidRemoteName,
	isValidTagName,
	type LocalGitDestinationIdentity,
	type PackagePublishIntent,
	parseSymbolicHeadRef,
	sanitizeDeliveryEndpoint,
	sanitizeDeliveryErrorText,
	sanitizeDeliveryRegistry,
	validateExactBranchPushTarget,
	validateExactTagPushTarget,
} from "../../kernel/delivery-intent.ts";
import {
	anchorPathWithoutCollapsingDotDot,
	resolveAnchoredRealpathSync,
	resolvePhysicalGitDirAtRootSync,
	resolvePhysicalGitMetadataSync,
} from "../../kernel/path-scope.ts";
import { spawnProcessSync } from "../../utils/child-process.ts";
import { redactKnownSecrets } from "../security/secret-text.ts";
import { withoutInheritedGitLocation } from "../util/exec.ts";
import { isRecordObject } from "../util/value-guards.ts";
import { npmExec } from "./npm-exec.ts";

export type {
	DeliveryAdmission,
	DeliveryInitialGitGrant,
	DeliveryInitialReleaseGrant,
	DeliveryIntent,
	DeliveryUnresolved,
	DeployAdapterIntent,
	GitCommitIntent,
	GithubReleaseIntent,
	GitPushIntent,
	GitTagIntent,
	LocalGitDestinationIdentity,
	PackagePublishIntent,
};
export {
	anchorPathWithoutCollapsingDotDot,
	branchNameFromSymbolicHeadRef,
	isLocalGitEndpoint,
	parseSymbolicHeadRef,
	resolveAnchoredRealpathSync,
	sanitizeDeliveryEndpoint,
	sanitizeDeliveryErrorText,
	sanitizeDeliveryRegistry,
};

export interface ResolvedPushTarget {
	readonly endpoint: string;
	readonly localDestination?: LocalGitDestinationIdentity;
}

export function formatDeliveryReceiptEndpoint(endpoint: string): string {
	const sanitized = sanitizeDeliveryEndpoint(endpoint);
	return isLocalGitEndpoint(endpoint) ? sanitized : redactKnownSecrets(sanitized);
}

export function formatDeliveryReceiptRegistry(registry: string): string {
	const clean = sanitizeDeliveryRegistry(registry);
	return clean ? redactKnownSecrets(clean) : "";
}

// Compare an outward reported receipt endpoint against a raw pinned target only; never authorize or substitute request targets.
export function endpointMatchesPinned(reported: string | undefined, pinned: string): boolean {
	return reported !== undefined && (reported === pinned || reported === formatDeliveryReceiptEndpoint(pinned));
}

export function cloneLocalDestinationIdentity(value: unknown): LocalGitDestinationIdentity | undefined {
	if (!isRecordObject(value)) return undefined;
	const canonicalPath = value.canonicalPath;
	const pathId = value.pathId;
	const gitDir = value.gitDir;
	const gitDirId = value.gitDirId;
	const commonDir = value.commonDir;
	const commonDirId = value.commonDirId;
	const objectsId = value.objectsId;
	if (
		typeof canonicalPath !== "string" ||
		!canonicalPath ||
		typeof pathId !== "string" ||
		!pathId ||
		typeof gitDir !== "string" ||
		!gitDir ||
		typeof gitDirId !== "string" ||
		!gitDirId ||
		typeof commonDir !== "string" ||
		!commonDir ||
		typeof commonDirId !== "string" ||
		!commonDirId ||
		typeof objectsId !== "string" ||
		!objectsId
	) {
		return undefined;
	}
	return Object.freeze({ canonicalPath, pathId, gitDir, gitDirId, commonDir, commonDirId, objectsId });
}

export function localDestinationsMatch(
	a: LocalGitDestinationIdentity | undefined,
	b: LocalGitDestinationIdentity | undefined,
): boolean {
	return (
		a !== undefined &&
		b !== undefined &&
		a.canonicalPath === b.canonicalPath &&
		a.pathId === b.pathId &&
		a.gitDir === b.gitDir &&
		a.gitDirId === b.gitDirId &&
		a.commonDir === b.commonDir &&
		a.commonDirId === b.commonDirId &&
		a.objectsId === b.objectsId
	);
}

function statFsId(path: string): { id: string; isDir: boolean; isFile: boolean } | undefined {
	try {
		const st = statSync(path, { bigint: true });
		return { id: `${st.dev}:${st.ino}`, isDir: st.isDirectory(), isFile: st.isFile() };
	} catch {
		return undefined;
	}
}

function fileUrlToRawPath(endpoint: string, platform: NodeJS.Platform = process.platform): string | undefined {
	try {
		const url = new URL(endpoint);
		if (url.search || url.hash || url.username || url.password) return undefined;
		const parsed = fileURLToPath(url);
		const afterScheme = endpoint.slice("file://".length);
		const slashIdx = afterScheme.indexOf("/");
		if (slashIdx < 0) return parsed;
		const host = afterScheme.slice(0, slashIdx);
		const rawPathname = afterScheme.slice(slashIdx);
		if (!/(?:^|[/\\])(?:\.\.|%2e%2e|%2e\.|\.%2e)(?:$|[/\\])/i.test(rawPathname)) return parsed;
		const decoded = decodeURIComponent(rawPathname);
		if (decoded.includes("\0")) return undefined;
		if (platform === "win32") {
			if (host && host.toLowerCase() !== "localhost") {
				return `\\\\${host}${decoded.replaceAll("/", "\\")}`;
			}
			const stripped = /^\/[a-zA-Z]:[\\/]/.test(decoded) ? decoded.slice(1) : decoded;
			return stripped.replaceAll("/", "\\");
		}
		return decoded;
	} catch {
		return undefined;
	}
}

export function resolveLocalGitDestinationSync(
	repoRoot: string,
	endpoint: string,
): LocalGitDestinationIdentity | undefined {
	if (!endpoint || endpoint.includes("\0") || !isLocalGitEndpoint(endpoint)) return undefined;
	try {
		let rawPath: string;
		if (/^file:\/\//i.test(endpoint)) {
			const parsed = fileUrlToRawPath(endpoint);
			if (!parsed) return undefined;
			rawPath = parsed;
		} else if (endpoint === "~") {
			rawPath = homedir();
		} else if (endpoint.startsWith("~/") || (process.platform === "win32" && endpoint.startsWith("~\\"))) {
			const home = homedir();
			const trimmedHome =
				home.endsWith("/") || (process.platform === "win32" && home.endsWith("\\"))
					? home
					: `${home}${process.platform === "win32" ? "\\" : "/"}`;
			rawPath = `${trimmedHome}${endpoint.slice(2)}`;
		} else {
			const anchored = anchorPathWithoutCollapsingDotDot(realpathSync.native(repoRoot), endpoint);
			if (!anchored) return undefined;
			rawPath = anchored;
		}
		let canonicalPath: string;
		try {
			canonicalPath = realpathSync.native(rawPath);
		} catch (error) {
			if (
				(error as NodeJS.ErrnoException)?.code !== "ENOENT" ||
				rawPath.endsWith(".git") ||
				rawPath.endsWith("/") ||
				(process.platform === "win32" && rawPath.endsWith("\\"))
			) {
				return undefined;
			}
			canonicalPath = realpathSync.native(`${rawPath}.git`);
		}
		const pathInfo = statFsId(canonicalPath);
		if (!pathInfo?.isDir) return undefined;

		const resolvedGit = resolvePhysicalGitDirAtRootSync(canonicalPath, true);
		if (!resolvedGit) return undefined;
		const { gitDir, commonDir } = resolvedGit;
		const gitDirInfo = statFsId(gitDir);
		if (!gitDirInfo?.isDir) return undefined;
		const commonDirInfo = statFsId(commonDir);
		if (!commonDirInfo?.isDir) return undefined;
		if (!statFsId(join(gitDir, "HEAD"))?.isFile) return undefined;
		const objectsInfo = statFsId(join(commonDir, "objects"));
		if (!objectsInfo?.isDir) return undefined;

		return Object.freeze({
			canonicalPath,
			pathId: pathInfo.id,
			gitDir,
			gitDirId: gitDirInfo.id,
			commonDir,
			commonDirId: commonDirInfo.id,
			objectsId: objectsInfo.id,
		});
	} catch {
		return undefined;
	}
}

export function withPinnedGitUrlConfig(baseEnv: NodeJS.ProcessEnv | undefined, endpoint: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...baseEnv };
	const rawCount = env.GIT_CONFIG_COUNT;
	const parsed = rawCount !== undefined && /^\d+$/.test(rawCount) ? Number.parseInt(rawCount, 10) : 0;
	const count = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
	env[`GIT_CONFIG_KEY_${count}`] = `url.${endpoint}.pushInsteadOf`;
	env[`GIT_CONFIG_VALUE_${count}`] = endpoint;
	env[`GIT_CONFIG_KEY_${count + 1}`] = `url.${endpoint}.insteadOf`;
	env[`GIT_CONFIG_VALUE_${count + 1}`] = endpoint;
	env.GIT_CONFIG_COUNT = String(count + 2);
	return env;
}

export function pushEndpointCandidates(
	endpoint: string,
	extra?: string,
	platform: NodeJS.Platform = process.platform,
): string[] {
	const seen = new Set<string>();
	const add = (value: string | undefined) => {
		if (!value) return;
		seen.add(value);
		if (platform === "win32") seen.add(value.replaceAll("\\", "/"));
	};
	add(endpoint);
	add(extra);
	return [...seen];
}

export const URL_REWRITE_CONFIG_PATTERN = "^url\\..*\\.(insteadof|pushinsteadof)$";
const URL_REWRITE_KEY_RE = /^url\.(.*)\.(insteadof|pushinsteadof)$/i;

export function parseSingleConfigNullValue(stdout: string): string | undefined {
	const first = stdout.indexOf("\0");
	if (first < 0 || first !== stdout.length - 1) return undefined;
	const value = stdout.slice(0, first);
	return value.length > 0 ? value : undefined;
}

export function parseSinglePushEndpointOutput(stdout: string): string | undefined {
	const lines = stdout.replace(/\r?\n$/u, "").split(/\r?\n/u);
	return lines.length === 1 && isValidPushEndpoint(lines[0]!) ? lines[0] : undefined;
}

export function hasConfiguredRemoteCollision(
	endpoint: string,
	configuredRemotes: readonly string[],
	platform: NodeJS.Platform = process.platform,
): boolean {
	const caseFold = (platform === "win32" || platform === "darwin") && !/[/\\:]/.test(endpoint);
	const needle = caseFold ? endpoint.toLowerCase() : endpoint;
	return configuredRemotes.some((r) => r.length > 0 && (r === endpoint || (caseFold && r.toLowerCase() === needle)));
}

export function isPushEndpointFixedPoint(endpoint: string, configNullStdout: string): boolean {
	const rules = { insteadof: { maxLen: -1, rewrites: false }, pushinsteadof: { maxLen: -1, rewrites: false } };
	for (const entry of configNullStdout.split("\0")) {
		if (!entry) continue;
		const nl = entry.indexOf("\n");
		if (nl <= 0) return false;
		const match = URL_REWRITE_KEY_RE.exec(entry.slice(0, nl));
		if (!match) continue;
		const prefix = entry.slice(nl + 1);
		if (!prefix || !endpoint.startsWith(prefix)) continue;
		const state = rules[match[2]!.toLowerCase() as "insteadof" | "pushinsteadof"];
		const rewrites = `${match[1]!}${endpoint.slice(prefix.length)}` !== endpoint;
		if (prefix.length > state.maxLen) {
			state.maxLen = prefix.length;
			state.rewrites = rewrites;
		} else if (prefix.length === state.maxLen && rewrites) {
			state.rewrites = true;
		}
	}
	return !rules.insteadof.rewrites && !rules.pushinsteadof.rewrites;
}

const SAFE_GIT_READ_ARGS = ["--no-pager", "-c", "core.fsmonitor=false"] as const;
export const deliveryIntentGitSyncSeam = { spawnProcessSync };

function gitReadOpts(repoRoot: string) {
	return {
		cwd: repoRoot,
		encoding: "utf8" as const,
		timeout: 15_000,
		maxBuffer: 1_048_576,
		// A failure carries git's stderr in the thrown error instead of printing it to the host terminal.
		stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
		env: { ...withoutInheritedGitLocation(), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
	};
}

function gitSync(repoRoot: string, args: readonly string[]) {
	return deliveryIntentGitSyncSeam.spawnProcessSync("git", [...SAFE_GIT_READ_ARGS, ...args], gitReadOpts(repoRoot));
}

export function isDirectPushEndpointSafeSync(
	repoRoot: string,
	endpoint: string,
	dispatchTarget?: string,
	configuredRemotes?: readonly string[],
): boolean {
	const candidates = pushEndpointCandidates(endpoint, dispatchTarget);
	if (candidates.some((candidate) => !isValidPushEndpoint(candidate))) return false;
	let remotes = configuredRemotes;
	if (!remotes) {
		const remotesRes = gitSync(repoRoot, ["remote"]);
		if (remotesRes.error || remotesRes.status !== 0) return false;
		remotes = remotesRes.stdout.split(/\r?\n/u).filter((name) => name.length > 0);
	}
	if (candidates.some((candidate) => hasConfiguredRemoteCollision(candidate, remotes))) return false;
	const cfgRes = gitSync(repoRoot, ["config", "--null", "--get-regexp", URL_REWRITE_CONFIG_PATTERN]);
	if (cfgRes.error || (cfgRes.status !== 0 && cfgRes.status !== 1)) return false;
	return cfgRes.status !== 0 || candidates.every((candidate) => isPushEndpointFixedPoint(candidate, cfgRes.stdout));
}

export function assertPinnedLocalDestinationSync(
	repoRoot: string,
	pinnedEndpoint: string,
	pinnedLocal: LocalGitDestinationIdentity | undefined,
	driftError: string,
): void {
	if (!isLocalGitEndpoint(pinnedEndpoint) && !pinnedLocal) return;
	if (!pinnedLocal) throw new Error(driftError);
	const check = (ep: string) => localDestinationsMatch(resolveLocalGitDestinationSync(repoRoot, ep), pinnedLocal);
	if (!check(pinnedEndpoint) || (pinnedLocal.canonicalPath !== pinnedEndpoint && !check(pinnedLocal.canonicalPath)))
		throw new Error(driftError);
}

export function resolveLiveSinglePushEndpointSync(
	repoRoot: string,
	remote: string,
	driftError: string,
	dispatchTarget?: string,
): string {
	if (!isValidRemoteName(remote)) throw new Error(driftError);
	const urlRes = gitSync(repoRoot, ["remote", "get-url", "--push", "--all", "--", remote]);
	if (urlRes.error || urlRes.status !== 0) throw new Error(driftError);
	const endpoint = parseSinglePushEndpointOutput(urlRes.stdout);
	if (!endpoint || !isDirectPushEndpointSafeSync(repoRoot, endpoint, dispatchTarget)) throw new Error(driftError);
	return endpoint;
}

export function verifyBranchPushDispatchSync(input: {
	readonly repoRoot: string;
	readonly remote: string;
	readonly ref: string;
	readonly expectedSha: string;
	readonly pinned: {
		readonly endpoint: string;
		readonly local?: LocalGitDestinationIdentity;
		readonly dispatch: string;
	};
	readonly candidateChanged: (reason: string) => Error;
}): void {
	const { repoRoot, remote, ref, expectedSha, pinned, candidateChanged } = input;
	const statusRes = gitSync(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
	if (statusRes.error || statusRes.status !== 0) throw new Error("push_upstream_drift");
	if (statusRes.stdout.length > 0) throw candidateChanged("commit_required_for_dirty_candidate");
	const revRes = gitSync(repoRoot, ["rev-parse", "HEAD"]);
	if (revRes.error || revRes.status !== 0) throw new Error("push_upstream_drift");
	if (revRes.stdout.trim() !== expectedSha) throw candidateChanged("stale_candidate");
	const head = readHeadSymbolicRefSync(repoRoot);
	if (!head.ok) throw new Error("push_upstream_drift");
	if (!head.branch) throw new Error("Detached HEAD cannot be pushed");
	const remoteRes = gitSync(repoRoot, ["config", "--null", "--get-all", `branch.${head.branch}.remote`]);
	const mergeRes = gitSync(repoRoot, ["config", "--null", "--get-all", `branch.${head.branch}.merge`]);
	if (remoteRes.error || mergeRes.error) throw new Error("push_upstream_drift");
	if (remoteRes.status === 1 || mergeRes.status === 1) throw new Error(`Branch ${head.branch} has no upstream`);
	const liveRemote = remoteRes.status === 0 ? parseSingleConfigNullValue(remoteRes.stdout) : undefined;
	const liveRef = mergeRes.status === 0 ? parseSingleConfigNullValue(mergeRes.stdout) : undefined;
	if (
		!liveRemote ||
		!liveRef ||
		liveRemote !== remote ||
		liveRef !== ref ||
		!isValidRemoteName(liveRemote) ||
		!isValidBranchPushRef(liveRef)
	)
		throw new Error("push_upstream_drift");
	const checkRef = gitSync(repoRoot, ["check-ref-format", liveRef]);
	if (checkRef.error || checkRef.status !== 0) throw new Error("push_upstream_drift");
	if (
		resolveLiveSinglePushEndpointSync(repoRoot, liveRemote, "push_upstream_drift", pinned.dispatch) !==
		pinned.endpoint
	)
		throw new Error("push_upstream_drift");
	assertPinnedLocalDestinationSync(repoRoot, pinned.endpoint, pinned.local, "push_upstream_drift");
}

export function verifyTagPushDispatchSync(input: {
	readonly repoRoot: string;
	readonly remote: string;
	readonly ref: string;
	readonly expectedSha: string;
	readonly expectedObjectSha: string;
	readonly pinned: {
		readonly endpoint: string;
		readonly local?: LocalGitDestinationIdentity;
		readonly dispatch: string;
	};
	readonly candidateChanged: (reason: string) => Error;
}): void {
	const { repoRoot, remote, ref, expectedSha, expectedObjectSha, pinned, candidateChanged } = input;
	if (
		resolveLiveSinglePushEndpointSync(repoRoot, remote, "tag_push_upstream_drift", pinned.dispatch) !==
		pinned.endpoint
	)
		throw new Error("tag_push_upstream_drift");
	assertPinnedLocalDestinationSync(repoRoot, pinned.endpoint, pinned.local, "tag_push_upstream_drift");
	const symRes = gitSync(repoRoot, ["symbolic-ref", "-q", ref]);
	if (symRes.error || (symRes.status !== 0 && symRes.status !== 1)) throw new Error("tag_push_upstream_drift");
	if (symRes.status === 0) throw new Error("tag_ref_symbolic");
	const objRes = gitSync(repoRoot, ["show-ref", "--verify", "--hash", "--", ref]);
	if (objRes.error || objRes.status !== 0) throw new Error("tag_push_upstream_drift");
	const objectSha = objRes.stdout.trim();
	if (objectSha !== expectedObjectSha) throw candidateChanged("tag_object_mismatch");
	const peelRes = gitSync(repoRoot, ["rev-parse", `${objectSha}^{}`]);
	if (peelRes.error || peelRes.status !== 0) throw new Error("tag_push_upstream_drift");
	if (peelRes.stdout.trim() !== expectedSha) throw candidateChanged("tag_commit_mismatch");
}

export function resolveSinglePushTargetSync(
	repoRoot: string,
	remote: string,
	configuredRemotes?: readonly string[],
): ResolvedPushTarget | undefined {
	if (!isValidRemoteName(remote)) return undefined;
	const urlRes = gitSync(repoRoot, ["remote", "get-url", "--push", "--all", "--", remote]);
	if (urlRes.error || urlRes.status !== 0) return undefined;
	const endpoint = parseSinglePushEndpointOutput(urlRes.stdout);
	if (!endpoint) return undefined;
	let localDestination: LocalGitDestinationIdentity | undefined;
	if (isLocalGitEndpoint(endpoint)) {
		localDestination = resolveLocalGitDestinationSync(repoRoot, endpoint);
		if (!localDestination) return undefined;
	}
	if (!isDirectPushEndpointSafeSync(repoRoot, endpoint, localDestination?.canonicalPath, configuredRemotes))
		return undefined;
	return { endpoint, ...(localDestination ? { localDestination } : {}) };
}

export function resolveSinglePushEndpointSync(
	repoRoot: string,
	remote: string,
	configuredRemotes?: readonly string[],
): string | undefined {
	return resolveSinglePushTargetSync(repoRoot, remote, configuredRemotes)?.endpoint;
}

export function captureRemotePushTargetsSync(repoRoot: string): Map<string, ResolvedPushTarget> {
	const targets = new Map<string, ResolvedPushTarget>();
	const res = gitSync(repoRoot, ["remote"]);
	if (res.error || res.status !== 0) return targets;
	const remotes = res.stdout.split(/\r?\n/u).filter((name) => name.length > 0);
	for (const remote of remotes) {
		const target = resolveSinglePushTargetSync(repoRoot, remote, remotes);
		if (target) targets.set(remote, target);
	}
	return targets;
}

export function captureRemotePushEndpointsSync(repoRoot: string): Map<string, string> {
	const endpoints = new Map<string, string>();
	for (const [remote, target] of captureRemotePushTargetsSync(repoRoot)) endpoints.set(remote, target.endpoint);
	return endpoints;
}

export function readHeadSymbolicRefSync(
	repoRoot: string,
): { ok: true; headRef?: string; branch?: string } | { ok: false } {
	const res = gitSync(repoRoot, ["symbolic-ref", "-q", "HEAD"]);
	if (res.error) return { ok: false };
	if (res.status === 0) {
		const headRef = parseSymbolicHeadRef(res.stdout);
		const branch = branchNameFromSymbolicHeadRef(headRef);
		return {
			ok: true,
			...(headRef !== undefined ? { headRef } : {}),
			...(branch !== undefined ? { branch } : {}),
		};
	}
	if (res.status === 1) return { ok: true };
	return { ok: false };
}

/** One admission observation. A failed read is dirty and detached so delivery cannot assume a clean tree. */
export function observeDeliveryAdmission(repoRoot: string, npmCommand?: readonly string[]): DeliveryAdmission {
	const failed: DeliveryAdmission = { upstream: null, baselineDirty: true, detached: true };
	try {
		if (resolvePhysicalGitMetadataSync(repoRoot).status !== "valid") return failed;
		const head = readHeadSymbolicRefSync(repoRoot);
		if (!head.ok) return failed;
		const branch = head.branch;
		const porcelain = gitText(repoRoot, ["status", "--porcelain", "--untracked-files=all"]);
		const detached = branch === undefined;
		let upstream: DeliveryAdmission["upstream"] = null;
		if (branch !== undefined) {
			try {
				const remoteRes = gitSync(repoRoot, ["config", "--null", "--get-all", `branch.${branch}.remote`]);
				const mergeRes = gitSync(repoRoot, ["config", "--null", "--get-all", `branch.${branch}.merge`]);
				const remote =
					!remoteRes.error && remoteRes.status === 0 ? parseSingleConfigNullValue(remoteRes.stdout) : undefined;
				const ref =
					!mergeRes.error && mergeRes.status === 0 ? parseSingleConfigNullValue(mergeRes.stdout) : undefined;
				if (remote && ref && isValidRemoteName(remote) && isValidBranchPushRef(ref)) {
					const checkRef = gitSync(repoRoot, ["check-ref-format", ref]);
					const target =
						!checkRef.error && checkRef.status === 0 ? resolveSinglePushTargetSync(repoRoot, remote) : undefined;
					if (target) {
						upstream = {
							remote,
							ref,
							endpoint: target.endpoint,
							...(target.localDestination ? { localDestination: target.localDestination } : {}),
						};
					}
				}
			} catch {
				upstream = null;
			}
		}
		const manifest = readPackageIdentity(repoRoot);
		return {
			upstream,
			baselineDirty: porcelain.length > 0,
			detached,
			packageName: manifest?.name,
			packageVersion: manifest?.version,
			packagePrivate: manifest?.privatePackage,
			repoRoot,
			...(npmCommand ? { npmCommand } : {}),
		};
	} catch {
		return failed;
	}
}

export function compileDeliveryIntent(input: {
	readonly grantCommit: boolean;
	readonly grantPush: boolean;
	readonly grantTag: boolean;
	readonly grantPublish: boolean;
	readonly grantGithubRelease: boolean;
	readonly deployTargets: readonly string[];
	readonly git?: DeliveryInitialGitGrant;
	readonly release?: DeliveryInitialReleaseGrant;
	readonly admission?: DeliveryAdmission;
}): DeliveryIntent {
	const unresolved: DeliveryUnresolved[] = [];
	const admission = input.admission;
	const baselineDirty = admission?.baselineDirty === true;

	const commit: false | GitCommitIntent = input.grantCommit
		? { exact: true, ...(input.git?.commit_message ? { message: input.git.commit_message } : {}) }
		: false;

	const requireEndpoint =
		input.git?.push_endpoint !== undefined ||
		admission?.upstream?.endpoint !== undefined ||
		admission?.repoRoot !== undefined;
	const resolveTarget = (remote: string): ResolvedPushTarget | undefined => {
		if (input.git?.push_endpoint !== undefined) {
			const endpoint = input.git.push_endpoint;
			if (isLocalGitEndpoint(endpoint) && admission?.repoRoot) {
				const localDestination = resolveLocalGitDestinationSync(admission.repoRoot, endpoint);
				if (!localDestination) return undefined;
				return { endpoint, localDestination };
			}
			return { endpoint };
		}
		if (admission?.upstream?.endpoint !== undefined && remote === admission.upstream.remote) {
			const endpoint = admission.upstream.endpoint;
			if (admission.upstream.localDestination !== undefined) {
				const localDestination = cloneLocalDestinationIdentity(admission.upstream.localDestination);
				if (!localDestination) return undefined;
				return { endpoint, localDestination };
			}
			if (isLocalGitEndpoint(endpoint) && admission.repoRoot) {
				const localDestination = resolveLocalGitDestinationSync(admission.repoRoot, endpoint);
				if (!localDestination) return undefined;
				return { endpoint, localDestination };
			}
			return { endpoint };
		}
		return admission?.repoRoot ? resolveSinglePushTargetSync(admission.repoRoot, remote) : undefined;
	};

	let push: false | GitPushIntent = false;
	if (input.grantPush) {
		const remote = input.git?.push_remote ?? admission?.upstream?.remote;
		const ref = input.git?.push_ref ?? admission?.upstream?.ref;
		const target = remote ? resolveTarget(remote) : undefined;
		const endpoint = target?.endpoint;
		if (
			!remote ||
			!ref ||
			admission?.detached ||
			(requireEndpoint && !endpoint) ||
			validateExactBranchPushTarget({ remote, ref, endpoint }) !== undefined
		) {
			unresolved.push({ action: "push", error: "push_upstream_unavailable" });
		} else {
			push = {
				exact: true,
				remote,
				ref,
				...(endpoint !== undefined ? { endpoint } : {}),
				...(target?.localDestination ? { localDestination: target.localDestination } : {}),
			};
		}
	}

	const tagName = input.git?.tag_name;
	const tagPush = input.git?.tag_push === true;
	let tag: false | GitTagIntent = false;
	if (input.grantTag) {
		if (!tagName) unresolved.push({ action: "tag", error: "tag_name_required" });
		else if (!isValidTagName(tagName)) unresolved.push({ action: "tag", error: "tag_name_invalid" });
		else if (tagPush) {
			const remote = input.git?.push_remote ?? admission?.upstream?.remote;
			const target = remote ? resolveTarget(remote) : undefined;
			const endpoint = target?.endpoint;
			const targetErr = remote
				? validateExactTagPushTarget({ remote, name: tagName, endpoint })
				: "tag_push_upstream_unavailable";
			if (!remote || admission?.detached || (requireEndpoint && !endpoint) || targetErr !== undefined) {
				unresolved.push({ action: "tag_push", error: targetErr ?? "tag_push_upstream_unavailable" });
				tag = { exact: true, name: tagName, push: true };
			} else {
				tag = {
					exact: true,
					name: tagName,
					push: true,
					remote,
					...(endpoint !== undefined ? { endpoint } : {}),
					...(target?.localDestination ? { localDestination: target.localDestination } : {}),
				};
			}
		} else tag = { exact: true, name: tagName, push: false };
	}

	let packagePublish: false | PackagePublishIntent = false;
	if (input.grantPublish) {
		const packageName =
			input.release?.package_name ?? (admission?.packagePrivate ? undefined : admission?.packageName);
		const version =
			input.release?.package_version ?? (admission?.packagePrivate ? undefined : admission?.packageVersion);
		if (!packageName || !version) {
			unresolved.push({ action: "package_publish", error: "package_identity_unavailable" });
		} else {
			const registry =
				input.release?.package_registry ??
				admission?.registry ??
				(admission?.repoRoot ? readDefaultNpmRegistry(admission.repoRoot, admission.npmCommand) : undefined);
			if (admission?.repoRoot && !registry) {
				unresolved.push({ action: "package_publish", error: "package_registry_unavailable" });
			} else packagePublish = { packageName, version, ...(registry ? { registry } : {}) };
		}
	}

	const adapters = input.release?.deploy_adapters ?? [];
	const deploy: DeployAdapterIntent[] = [];
	for (const target of input.deployTargets) {
		const adapter = adapters.find((entry) => entry.target === target && entry.adapterId.length > 0);
		if (adapter) deploy.push({ target, adapterId: adapter.adapterId });
	}

	let githubRelease: false | GithubReleaseIntent = false;
	if (input.grantGithubRelease) {
		const repository = input.release?.github_repository?.trim();
		const githubTag = input.release?.github_tag?.trim();
		if (repository && githubTag) githubRelease = { repository, tag: githubTag };
		unresolved.push({ action: "github_release", error: "github_release_unsupported" });
	}

	return {
		git: { commit, push, tag },
		packagePublish,
		deploy,
		githubRelease,
		unresolved,
		baselineDirty,
	};
}

export function unresolvedError(intent: DeliveryIntent, action: DeliveryUnresolved["action"]): string | undefined {
	return intent.unresolved.find((entry) => entry.action === action)?.error;
}

/** One registry read at admission, from the checkout npm would publish. Publish does not read this again. */
function readDefaultNpmRegistry(repoRoot: string, npmCommand?: readonly string[]): string | undefined {
	try {
		const npm = npmExec(npmCommand);
		const result = spawnProcessSync(npm.command, [...npm.args, "config", "get", "registry", "--workspaces=false"], {
			cwd: repoRoot,
			encoding: "utf8",
			timeout: 15_000,
			maxBuffer: 1_048_576,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, NPM_CONFIG_YES: "false", GIT_TERMINAL_PROMPT: "0" },
		});
		if (result.error || result.status !== 0) return undefined;
		const value = result.stdout.trim();
		if (!value || value === "undefined" || value === "null") return undefined;
		return value;
	} catch {
		return undefined;
	}
}

function gitText(repoRoot: string, args: readonly string[]): string {
	return execFileSync("git", [...SAFE_GIT_READ_ARGS, ...args], gitReadOpts(repoRoot)).trim();
}

export function readPackageIdentity(
	repoRoot: string,
): { name?: string; version?: string; privatePackage: boolean } | undefined {
	try {
		const parsed = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as unknown;
		if (!isRecordObject(parsed)) return undefined;
		return {
			name: typeof parsed.name === "string" && parsed.name.length > 0 ? parsed.name : undefined,
			version: typeof parsed.version === "string" && parsed.version.length > 0 ? parsed.version : undefined,
			privatePackage: parsed.private === true,
		};
	} catch {
		return undefined;
	}
}
