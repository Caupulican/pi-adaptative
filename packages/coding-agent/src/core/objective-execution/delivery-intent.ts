/**
 * Immutable delivery authority compiled once from the trusted start instruction.
 * Later repo state may validate this intent. It cannot expand or retarget it.
 * Coding verbs (fix, implement, repair, refactor, build) grant nothing here.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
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
	isValidBranchPushRef,
	isValidPushEndpoint,
	isValidRemoteName,
	isValidTagName,
	type PackagePublishIntent,
	validateExactBranchPushTarget,
	validateExactTagPushTarget,
} from "../../kernel/delivery-intent.ts";
import { spawnProcessSync } from "../../utils/child-process.ts";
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
	PackagePublishIntent,
};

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

function gitSync(repoRoot: string, args: readonly string[]) {
	return spawnProcessSync("git", [...args], {
		cwd: repoRoot,
		encoding: "utf8",
		timeout: 15_000,
		maxBuffer: 1_048_576,
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...withoutInheritedGitLocation(), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
	});
}

export function resolveSinglePushEndpointSync(
	repoRoot: string,
	remote: string,
	configuredRemotes?: readonly string[],
): string | undefined {
	if (!isValidRemoteName(remote)) return undefined;
	const urlRes = gitSync(repoRoot, ["remote", "get-url", "--push", "--all", "--", remote]);
	if (urlRes.error || urlRes.status !== 0) return undefined;
	const endpoint = parseSinglePushEndpointOutput(urlRes.stdout);
	if (!endpoint) return undefined;
	let remotes = configuredRemotes;
	if (!remotes) {
		const remotesRes = gitSync(repoRoot, ["remote"]);
		if (remotesRes.error || remotesRes.status !== 0) return undefined;
		remotes = remotesRes.stdout.split(/\r?\n/u).filter((name) => name.length > 0);
	}
	if (hasConfiguredRemoteCollision(endpoint, remotes)) return undefined;
	const cfgRes = gitSync(repoRoot, ["config", "--null", "--get-regexp", URL_REWRITE_CONFIG_PATTERN]);
	if (cfgRes.error || (cfgRes.status !== 0 && cfgRes.status !== 1)) return undefined;
	if (cfgRes.status === 0 && !isPushEndpointFixedPoint(endpoint, cfgRes.stdout)) return undefined;
	return endpoint;
}

export function captureRemotePushEndpointsSync(repoRoot: string): Map<string, string> {
	const endpoints = new Map<string, string>();
	const res = gitSync(repoRoot, ["remote"]);
	if (res.error || res.status !== 0) return endpoints;
	const remotes = res.stdout.split(/\r?\n/u).filter((name) => name.length > 0);
	for (const remote of remotes) {
		const endpoint = resolveSinglePushEndpointSync(repoRoot, remote, remotes);
		if (endpoint) endpoints.set(remote, endpoint);
	}
	return endpoints;
}

/** One admission observation. A failed read is dirty and detached so delivery cannot assume a clean tree. */
export function observeDeliveryAdmission(repoRoot: string, npmCommand?: readonly string[]): DeliveryAdmission {
	const failed: DeliveryAdmission = { upstream: null, baselineDirty: true, detached: true };
	try {
		const branch = gitText(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
		const porcelain = gitText(repoRoot, ["status", "--porcelain", "--untracked-files=all"]);
		const detached = branch === "HEAD";
		let upstream: DeliveryAdmission["upstream"] = null;
		if (!detached) {
			try {
				const remoteRes = gitSync(repoRoot, ["config", "--null", "--get-all", `branch.${branch}.remote`]);
				const mergeRes = gitSync(repoRoot, ["config", "--null", "--get-all", `branch.${branch}.merge`]);
				const remote =
					!remoteRes.error && remoteRes.status === 0 ? parseSingleConfigNullValue(remoteRes.stdout) : undefined;
				const ref =
					!mergeRes.error && mergeRes.status === 0 ? parseSingleConfigNullValue(mergeRes.stdout) : undefined;
				if (remote && ref && isValidRemoteName(remote) && isValidBranchPushRef(ref)) {
					const checkRef = gitSync(repoRoot, ["check-ref-format", ref]);
					const endpoint =
						!checkRef.error && checkRef.status === 0
							? resolveSinglePushEndpointSync(repoRoot, remote)
							: undefined;
					if (endpoint) upstream = { remote, ref, endpoint };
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
	const resolveEndpoint = (remote: string): string | undefined => {
		if (input.git?.push_endpoint !== undefined) return input.git.push_endpoint;
		if (admission?.upstream?.endpoint !== undefined && remote === admission.upstream.remote) {
			return admission.upstream.endpoint;
		}
		return admission?.repoRoot ? resolveSinglePushEndpointSync(admission.repoRoot, remote) : undefined;
	};

	let push: false | GitPushIntent = false;
	if (input.grantPush) {
		const remote = input.git?.push_remote ?? admission?.upstream?.remote;
		const ref = input.git?.push_ref ?? admission?.upstream?.ref;
		const endpoint = remote ? resolveEndpoint(remote) : undefined;
		if (
			!remote ||
			!ref ||
			admission?.detached ||
			(requireEndpoint && !endpoint) ||
			validateExactBranchPushTarget({ remote, ref, endpoint }) !== undefined
		) {
			unresolved.push({ action: "push", error: "push_upstream_unavailable" });
		} else {
			push = { exact: true, remote, ref, ...(endpoint !== undefined ? { endpoint } : {}) };
		}
	}

	const tagName = input.git?.tag_name?.trim();
	const tagPush = input.git?.tag_push === true;
	let tag: false | GitTagIntent = false;
	if (input.grantTag) {
		if (!tagName) unresolved.push({ action: "tag", error: "tag_name_required" });
		else if (!isValidTagName(tagName)) unresolved.push({ action: "tag", error: "tag_name_invalid" });
		else if (tagPush) {
			const remote = input.git?.push_remote ?? admission?.upstream?.remote;
			const endpoint = remote ? resolveEndpoint(remote) : undefined;
			const targetErr = remote
				? validateExactTagPushTarget({ remote, name: tagName, endpoint })
				: "tag_push_upstream_unavailable";
			if (!remote || admission?.detached || (requireEndpoint && !endpoint) || targetErr !== undefined) {
				unresolved.push({ action: "tag_push", error: targetErr ?? "tag_push_upstream_unavailable" });
				tag = { exact: true, name: tagName, push: true };
			} else {
				tag = { exact: true, name: tagName, push: true, remote, ...(endpoint !== undefined ? { endpoint } : {}) };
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
	return execFileSync("git", args, {
		cwd: repoRoot,
		encoding: "utf8",
		timeout: 15_000,
		maxBuffer: 1_048_576,
		// A failure carries git's stderr in the thrown error instead of printing it to the host terminal.
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...withoutInheritedGitLocation(), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
	}).trim();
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
