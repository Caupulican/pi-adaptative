import "./setup-tool-catalog.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { compileExecutionCharter } from "../src/core/autonomy/execution-charter.ts";
import { GoalLoopController } from "../src/core/goal-loop-controller.ts";
import { goalCompletionKey } from "../src/core/goals/goal-completion-admission.ts";
import { GoalSessionController } from "../src/core/goals/goal-session-controller.ts";
import { createGoalState } from "../src/core/goals/goal-state.ts";
import { appendGoalStateSnapshot } from "../src/core/goals/session-goal-state.ts";
import { ObjectiveExecutionInterruptedError } from "../src/core/objective-execution/current-objective-execution.ts";
import {
	dispatchBoundTagRef,
	TagPublicationIndeterminateError,
} from "../src/core/objective-execution/delivery-bound-commit.ts";
import {
	formatDeliveryRecoveryWarning,
	provePublishReceipt,
	sanitizeDeliveryFailureText,
} from "../src/core/objective-execution/delivery-bundle.ts";
import {
	type DeliveryExecutionInput,
	deliveryCandidateIdentityLost,
	deliveryHasRecordedReceipt,
	executeDelivery,
} from "../src/core/objective-execution/delivery-coordinator.ts";
import {
	type LocalGitDestinationIdentity,
	readPackageIdentity,
	sanitizeDeliveryEndpoint,
	sanitizeDeliveryErrorText,
	sanitizeDeliveryRegistry,
} from "../src/core/objective-execution/delivery-intent.ts";
import {
	CandidateChangedBeforeDispatch,
	CommitIndexSyncError,
	CommitPublicationIndeterminateError,
	candidateTreeDigest,
	createRepoGitDelivery,
	type DeliveryProofObservation,
	type DeliveryProofQuery,
	deliveryGitExecSeam,
	PushProofError,
	provePushReceipt,
	TagPushProofError,
} from "../src/core/objective-execution/delivery-proof.ts";
import { applyLocalCommitCharter } from "../src/core/objective-execution/local-commit-delivery.ts";
import { ObjectiveExecutionController } from "../src/core/objective-execution/objective-execution-controller.ts";
import {
	createRepoReleaseDelivery,
	type TrustedDeployAdapter,
	TrustedDeployAdapterRegistry,
} from "../src/core/objective-execution/release-delivery.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import { goalObjectiveId } from "../src/core/orchestration/work-state-projection.ts";
import { DEFAULT_STEERING_POLICY, SystemOneSteeringPlane } from "../src/core/steering/index.ts";
import { withoutInheritedGitLocation } from "../src/core/util/exec.ts";
import { SYSTEM_TIMER_SOURCE } from "../src/core/util/timer-port.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { certificate } from "./fixtures/steering-certificate.ts";

const upstream = { remote: "origin", ref: "refs/heads/main" };

const isAmbientGitConfigKey = (key: string) =>
	key === "GIT_CONFIG" ||
	key === "GIT_CONFIG_COUNT" ||
	key === "GIT_CONFIG_GLOBAL" ||
	key === "GIT_CONFIG_NOSYSTEM" ||
	key === "GIT_CONFIG_PARAMETERS" ||
	key === "GIT_CONFIG_SYSTEM" ||
	key.startsWith("GIT_CONFIG_KEY_") ||
	key.startsWith("GIT_CONFIG_VALUE_");

let isolatedGitConfigDir = "";
let savedAmbientGitConfig: Record<string, string | undefined> = {};

beforeAll(() => {
	isolatedGitConfigDir = mkdtempSync(join(tmpdir(), "pi-delivery-gitconfig-"));
	const emptyGitConfig = join(isolatedGitConfigDir, "empty.gitconfig");
	writeFileSync(emptyGitConfig, "", "utf8");
	savedAmbientGitConfig = {};
	for (const key of Object.keys(process.env)) {
		if (isAmbientGitConfigKey(key)) {
			savedAmbientGitConfig[key] = process.env[key];
			delete process.env[key];
		}
	}
	process.env.GIT_CONFIG_NOSYSTEM = "1";
	process.env.GIT_CONFIG_GLOBAL = emptyGitConfig;
});

afterAll(() => {
	for (const key of Object.keys(process.env)) {
		if (isAmbientGitConfigKey(key)) delete process.env[key];
	}
	for (const [key, value] of Object.entries(savedAmbientGitConfig)) {
		if (value !== undefined) process.env[key] = value;
	}
	if (isolatedGitConfigDir) rmSync(isolatedGitConfigDir, { recursive: true, force: true });
});

function fixture(commit = true) {
	const charter = compileExecutionCharter({
		objectiveId: "deliver",
		initialGrants: { git: { commit, push: true } },
		admission: { upstream, baselineDirty: false, detached: false },
	});
	const head = commit ? "committed" : "reviewed";
	const local = { head, tree: "tree", parent: "reviewed", attributableResidue: [] };
	const git = {
		commit: vi.fn(async () => ({ sha: head })),
		push: vi.fn(async (): Promise<{ remote: string; ref: string; endpoint?: string }> => upstream),
		tag: vi.fn(async () => ({ tag: "v1", targetSha: head, objectSha: `tag-obj-${head}` })),
		pushTag: vi.fn(
			async (): Promise<{
				remote: string;
				endpoint?: string;
				tag: string;
				observedSha: string;
				observedObjectSha: string;
			}> => ({
				remote: upstream.remote,
				tag: "v1",
				observedSha: head,
				observedObjectSha: `tag-obj-${head}`,
			}),
		),
		proveTag: vi.fn(async () => ({ tag: "v1", commitSha: head, objectSha: `tag-obj-${head}` })),
		proveDelivery: vi.fn(
			async ({ push }: DeliveryProofQuery): Promise<DeliveryProofObservation> => ({
				...local,
				push: push ? { ...upstream, observedSha: head } : undefined,
			}),
		),
	};
	const input: DeliveryExecutionInput = {
		charter,
		git,
		approvedCandidate: { parent: "reviewed", tree: "tree", digest: candidateTreeDigest("tree") },
		candidateRevision: "reviewed",
		candidateUntrackedPaths: [],
		attributedPaths: ["src/main.ts"],
		worktreeClean: !commit,
	};
	return { input, git, local, charter };
}

it("proves a local commit without a remote and suppresses both push paths under a local binding", async () => {
	const { input, git } = fixture();
	const granted = compileExecutionCharter({
		objectiveId: "deliver",
		initialGrants: { git: { commit: true, push: true, tag_name: "v1", tag_push: true } },
		admission: { upstream, baselineDirty: false, detached: false },
	});
	expect(granted.delivery.git.tag).toMatchObject({ push: true });
	const result = await executeDelivery({ ...input, charter: applyLocalCommitCharter(granted) });
	expect(result.commit?.state).toBe("proven");
	expect(result.tag?.state).toBe("proven");
	expect(git.proveDelivery).toHaveBeenCalledExactlyOnceWith({ candidateUntrackedPaths: [] }, undefined);
	expect(git.push).not.toHaveBeenCalled();
	expect(git.pushTag).not.toHaveBeenCalled();
});

it("respects an explicit no-push instruction when the initial grant included a tag push", () => {
	const charter = compileExecutionCharter({
		objectiveId: "tag",
		prompt: "No push",
		initialGrants: { git: { push: true, tag_name: "v1", tag_push: true } },
		admission: { upstream, baselineDirty: false, detached: false },
	});
	expect(charter.delivery.git.push).toBe(false);
	expect(charter.delivery.git.tag).toMatchObject({ push: false });
});

it.each(["rejection", "tree drift", "no observer"])("stops before dependent effects on commit %s", async (failure) => {
	const { input, git, local, charter } = fixture();
	if (failure === "rejection") git.commit.mockRejectedValueOnce(new Error("hook refused"));
	if (failure === "tree drift") git.proveDelivery.mockResolvedValueOnce({ ...local, tree: "other", push: undefined });
	const deploy = vi.fn(async () => ({ id: "unused" }));
	const result = await executeDelivery({
		...input,
		git: failure === "no observer" ? { ...git, proveDelivery: undefined } : git,
		charter: { ...charter, release: { ...charter.release, deploy_targets: ["preview"] } },
		release: { deploy },
	});
	expect(result.commit?.state).toBe("failed");
	expect(deliveryCandidateIdentityLost(result)).toBe(false);
	if (failure === "no observer") expect(git.commit).not.toHaveBeenCalled();
	expect(git.push).not.toHaveBeenCalled();
	expect(deploy).not.toHaveBeenCalled();
});

it.each([true, false])("pins the exact revision and verifies the observed remote (commit %s)", async (commit) => {
	const { input, git, local } = fixture(commit);
	const result = await executeDelivery(input);
	const target = { ...upstream, expectedSha: local.head };
	expect(git.push).toHaveBeenCalledExactlyOnceWith(target, undefined);
	expect(git.proveDelivery).toHaveBeenLastCalledWith({ candidateUntrackedPaths: [], push: target }, undefined);
	expect(result.push).toEqual({ state: "proven", detail: { ...upstream, observedSha: local.head } });
	if (commit) expect(git.proveDelivery.mock.invocationCallOrder[0]).toBeLessThan(git.push.mock.invocationCallOrder[0]);
});

it("keeps a proven local commit when the remote fails and does not retry the whole sequence", async () => {
	const { input, git } = fixture();
	git.push.mockRejectedValueOnce(new Error("stale_candidate"));
	const result = await executeDelivery(input);
	expect(result.commit?.state).toBe("proven");
	expect(result.push).toEqual({ state: "failed", error: "stale_candidate" });
	expect(deliveryCandidateIdentityLost(result)).toBe(false);
});

it("rejects a dirty push before dispatch but permits re-evaluation before any effect", async () => {
	const { input, git } = fixture(false);
	const result = await executeDelivery({ ...input, worktreeClean: false });
	expect(git.push).not.toHaveBeenCalled();
	expect(deliveryCandidateIdentityLost(result)).toBe(true);
});

it("does not certify a remote ref that disagrees with the reviewed revision", async () => {
	const { input, git, local } = fixture(false);
	git.proveDelivery.mockResolvedValueOnce({ ...local, push: { ...upstream, observedSha: "another" } });
	expect((await executeDelivery(input)).push).toEqual({
		state: "failed",
		error: "push_sha_mismatch",
		detail: { ...upstream, expectedSha: local.head, observedSha: "another" },
	});
});

it("refuses a missing pre-review candidate even if the adapter could certify the current tree", async () => {
	const { input, git } = fixture();
	const certifyOwnedCandidate = vi.fn(async () => input.approvedCandidate!);
	const result = await executeDelivery({
		...input,
		approvedCandidate: undefined,
		git: { ...git, certifyOwnedCandidate },
	});
	expect(result.commit).toEqual({ state: "failed", error: "candidate_tree_unavailable" });
	expect(certifyOwnedCandidate).not.toHaveBeenCalled();
	expect(git.commit).not.toHaveBeenCalled();
});

it("holds deployment when the registry matches the adapter but differs from the reviewed artifact", async () => {
	const charter = compileExecutionCharter({
		objectiveId: "publish",
		initialGrants: {
			release: {
				package_publish: true,
				package_name: "example",
				package_version: "1.0.0",
				deploy_targets: ["preview"],
			},
		},
	});
	const deploy = vi.fn(async () => ({ id: "unreachable" }));
	const result = await executeDelivery({
		charter,
		candidateUntrackedPaths: [],
		attributedPaths: [],
		expectedArtifactDigest: "reviewed",
		release: {
			publish: async () => ({ id: "example@1.0.0", integrity: "different" }),
			provePublish: async (publicationId) => ({ publicationId, integrity: "different" }),
			deploy,
			proveDeploy: async (target) => ({ target, deploymentId: "unreachable" }),
		},
	});
	expect(result.publish).toEqual({
		state: "failed",
		error: "publish_integrity_mismatch",
		detail: { publicationId: "example@1.0.0", integrity: "different" },
	});
	expect(deliveryHasRecordedReceipt(result)).toBe(true);
	expect(deploy).not.toHaveBeenCalled();
});

it.each([false, true])(
	"checks admission again after local Git preparation with no upstream (invalidate %s)",
	async (invalidate) => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-delivery-"));
		const git = (...args: string[]) =>
			execFileSync("git", args, {
				cwd,
				encoding: "utf8",
				env: withoutInheritedGitLocation(),
				stdio: ["ignore", "pipe", "pipe"],
			}).trim();
		try {
			git("init", "--quiet");
			git("config", "user.name", "Fixture");
			git("config", "user.email", "fixture@example.invalid");
			writeFileSync(join(cwd, "tracked.txt"), "before\n");
			git("add", "tracked.txt");
			git("commit", "-m", "base");
			const adapter = createRepoGitDelivery(cwd);
			writeFileSync(join(cwd, "tracked.txt"), "after\n");
			const paths = ["tracked.txt"];
			const approved = await adapter.certifyOwnedCandidate(paths);
			const approve = vi.fn();
			if (invalidate)
				approve
					.mockImplementationOnce(() => {})
					.mockImplementation(() => {
						throw new Error("held");
					});
			const result = await executeDelivery({
				charter: compileExecutionCharter({
					objectiveId: "local",
					initialGrants: { git: { commit: true } },
					admission: { upstream: null, baselineDirty: false, detached: false },
				}),
				git: adapter,
				beforeEffect: approve,
				candidateRevision: approved.parent,
				approvedCandidate: approved,
				attributedPaths: paths,
				candidateUntrackedPaths: [],
			});
			expect(approve).toHaveBeenCalledTimes(invalidate ? 2 : 7);
			const head = git("rev-parse", "HEAD");
			if (invalidate) {
				expect(head).toBe(approved.parent);
				expect(result.commit).toEqual({ state: "failed", error: "held" });
			} else {
				expect(head).not.toBe(approved.parent);
				expect(result.commit).toEqual({ state: "proven", detail: { sha: head } });
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
		}
	},
);

it("aborts before git commit when admission fails on call 3 after recheck", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-delivery-"));
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			env: withoutInheritedGitLocation(),
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	try {
		git("init", "--quiet");
		git("config", "user.name", "Fixture");
		git("config", "user.email", "fixture@example.invalid");
		writeFileSync(join(cwd, "tracked.txt"), "before\n");
		git("add", "tracked.txt");
		git("commit", "-m", "base");
		const adapter = createRepoGitDelivery(cwd);
		writeFileSync(join(cwd, "tracked.txt"), "after\n");
		const paths = ["tracked.txt"];
		const approved = await adapter.certifyOwnedCandidate(paths);
		const approve = vi
			.fn()
			.mockImplementationOnce(() => {})
			.mockImplementationOnce(() => {})
			.mockImplementation(() => {
				throw new Error("held-after-recheck");
			});
		const result = await executeDelivery({
			charter: compileExecutionCharter({
				objectiveId: "local-call-3",
				initialGrants: { git: { commit: true } },
				admission: { upstream: null, baselineDirty: false, detached: false },
			}),
			git: adapter,
			beforeEffect: approve,
			candidateRevision: approved.parent,
			approvedCandidate: approved,
			attributedPaths: paths,
			candidateUntrackedPaths: [],
		});
		expect(approve).toHaveBeenCalledTimes(3);
		expect(git("rev-parse", "HEAD")).toBe(approved.parent);
		expect(result.commit).toEqual({ state: "failed", error: "held-after-recheck" });
	} finally {
		rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
	}
});

it.each([
	[4, "held-before-scratch-commit"],
	[7, "held-before-update-ref"],
] as const)("aborts when admission fails on call %i (%s)", async (failCall, reason) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-delivery-"));
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			env: withoutInheritedGitLocation(),
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	try {
		git("init", "--quiet");
		git("config", "user.name", "Fixture");
		git("config", "user.email", "fixture@example.invalid");
		writeFileSync(join(cwd, "tracked.txt"), "before\n");
		git("add", "tracked.txt");
		git("commit", "-m", "base");
		const adapter = createRepoGitDelivery(cwd);
		writeFileSync(join(cwd, "tracked.txt"), "after\n");
		const paths = ["tracked.txt"];
		const approved = await adapter.certifyOwnedCandidate(paths);
		let calls = 0;
		const approve = vi.fn(() => {
			calls++;
			if (calls >= failCall) throw new Error(reason);
		});
		const result = await executeDelivery({
			charter: compileExecutionCharter({
				objectiveId: `local-call-${failCall}`,
				initialGrants: { git: { commit: true } },
				admission: { upstream: null, baselineDirty: false, detached: false },
			}),
			git: adapter,
			beforeEffect: approve,
			candidateRevision: approved.parent,
			approvedCandidate: approved,
			attributedPaths: paths,
			candidateUntrackedPaths: [],
		});
		expect(approve).toHaveBeenCalledTimes(failCall);
		expect(git("rev-parse", "HEAD")).toBe(approved.parent);
		expect(result.commit).toEqual({ state: "failed", error: reason });
	} finally {
		rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
	}
});

it("returns an interrupted admission to the goal loop, retaining receipts if delivery already began", async () => {
	const { input, git } = fixture();
	const held = new ObjectiveExecutionInterruptedError("goal_changed");
	const beforeEffect = vi.fn<() => void>(() => {
		throw held;
	});
	await expect(executeDelivery({ ...input, beforeEffect })).rejects.toBe(held);
	expect(git.commit).not.toHaveBeenCalled();
	beforeEffect.mockImplementationOnce(() => undefined);
	const result = await executeDelivery({ ...input, beforeEffect });
	expect(result.commit?.state).toBe("proven");
	expect(result.push).toEqual({ state: "failed", error: held.message });
	expect(git.push).not.toHaveBeenCalled();
	expect(deliveryCandidateIdentityLost(result)).toBe(false);
});

it("checks the current manifest again before preparing a previously admitted package", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-package-identity-"));
	try {
		const file = join(root, "package.json");
		const admitted = { name: "example", version: "1.0.0" };
		writeFileSync(file, JSON.stringify(admitted));
		expect(readPackageIdentity(root)).toEqual({ ...admitted, privatePackage: false });
		const release = createRepoReleaseDelivery(root, {
			packageIntent: { packageName: admitted.name, version: admitted.version, registry: "https://registry.invalid" },
			npmCommand: ["unused-fixture-command"],
		});
		for (const changed of [{ ...admitted, private: true }, { ...admitted, version: "2.0.0" }, [], null]) {
			writeFileSync(file, JSON.stringify(changed));
			await expect(release!.preparePublish!()).rejects.toThrow("package_identity_mismatch");
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("rejects refs/tags/release as a branch push target and enforces endpoint parity across push, proof, and pushTag", async () => {
	const goodEndpoint = "https://good.example/repo.git";
	const evilEndpoint = "https://evil.example/repo.git";
	const pinnedUpstream = { ...upstream, endpoint: goodEndpoint };

	for (const input of [
		{
			initialGrants: { git: { push: true, push_remote: "origin", push_ref: "refs/tags/release" } },
			admission: { upstream: pinnedUpstream, baselineDirty: false, detached: false },
		},
		{
			initialGrants: { git: { push: true } },
			admission: {
				upstream: { remote: "origin", ref: "refs/tags/release", endpoint: goodEndpoint },
				baselineDirty: false,
				detached: false,
			},
		},
	]) {
		const charter = compileExecutionCharter({ objectiveId: "r20-bad-branch-ref", ...input });
		expect(charter.delivery.git.push).toBe(false);
		expect(charter.delivery.unresolved).toContainEqual({ action: "push", error: "push_upstream_unavailable" });
	}

	const { input, git, local } = fixture(false);
	const pushCharter = compileExecutionCharter({
		objectiveId: "r20-endpoint-push",
		initialGrants: { git: { push: true } },
		admission: { upstream: pinnedUpstream, baselineDirty: false, detached: false },
	});
	git.push.mockResolvedValueOnce({ ...upstream, endpoint: evilEndpoint });
	expect((await executeDelivery({ ...input, charter: pushCharter })).push).toEqual({
		state: "failed",
		error: "push_upstream_drift",
		detail: { ...upstream, endpoint: evilEndpoint, expectedSha: local.head, observedSha: "" },
	});
	expect(git.proveDelivery).not.toHaveBeenCalled();

	git.push.mockResolvedValueOnce(pinnedUpstream);
	git.proveDelivery.mockResolvedValueOnce({
		...local,
		push: { ...upstream, endpoint: evilEndpoint, observedSha: local.head },
	});
	expect((await executeDelivery({ ...input, charter: pushCharter })).push).toEqual({
		state: "failed",
		error: "push_remote_mismatch",
		detail: { ...upstream, endpoint: evilEndpoint, expectedSha: local.head, observedSha: local.head },
	});

	git.push.mockResolvedValueOnce(pinnedUpstream);
	git.proveDelivery.mockResolvedValueOnce({
		...local,
		push: { ...pinnedUpstream, observedSha: local.head },
	});
	expect((await executeDelivery({ ...input, charter: pushCharter })).push).toEqual({
		state: "proven",
		detail: { ...pinnedUpstream, observedSha: local.head },
	});

	const tagCharter = compileExecutionCharter({
		objectiveId: "r20-endpoint-tag",
		initialGrants: { git: { tag_name: "v1", tag_push: true } },
		admission: { upstream: pinnedUpstream, baselineDirty: false, detached: false },
	});
	git.pushTag.mockResolvedValueOnce({
		remote: upstream.remote,
		endpoint: evilEndpoint,
		tag: "v1",
		observedSha: local.head,
		observedObjectSha: `tag-obj-${local.head}`,
	});
	expect((await executeDelivery({ ...input, charter: tagCharter })).tag_push).toEqual({
		state: "failed",
		error: "tag_push_upstream_drift",
		detail: {
			remote: upstream.remote,
			endpoint: evilEndpoint,
			tag: "v1",
			expectedSha: local.head,
			expectedObjectSha: `tag-obj-${local.head}`,
			observedSha: local.head,
			observedObjectSha: `tag-obj-${local.head}`,
		},
	});

	git.pushTag.mockResolvedValueOnce({
		remote: upstream.remote,
		endpoint: goodEndpoint,
		tag: "v1",
		observedSha: local.head,
		observedObjectSha: `tag-obj-${local.head}`,
	});
	expect((await executeDelivery({ ...input, charter: tagCharter })).tag_push).toEqual({
		state: "proven",
		detail: {
			remote: upstream.remote,
			endpoint: goodEndpoint,
			tag: "v1",
			observedSha: local.head,
			observedObjectSha: `tag-obj-${local.head}`,
		},
	});
});

it("strips credential-bearing push URLs from receipts and errors and forwards localDestination (R21 #1/#2)", async () => {
	const authUrl = (user: string, secret: string, host: string, tail = "") =>
		["https://", user, ":", secret, "@", host, tail].join("");
	const fakePat = ["ghp", "1".repeat(36)].join("_");
	const cases = [
		{
			raw: authUrl("alice", fakePat, "github.com/org/repo.git", "?token=secret#frag"),
			clean: "https://github.com/org/repo.git",
		},
		{
			raw: authUrl("alice", "plainpass", "git.corp/org/repo.git"),
			clean: "https://git.corp/org/repo.git",
		},
	] as const;
	for (const { raw, clean } of cases) {
		const { input, git, local } = fixture(false);
		const pinnedUpstream = { ...upstream, endpoint: raw };
		const pushCharter = compileExecutionCharter({
			objectiveId: "r21-redact-push",
			initialGrants: { git: { push: true } },
			admission: { upstream: pinnedUpstream, baselineDirty: false, detached: false },
		});
		git.push.mockResolvedValueOnce(pinnedUpstream);
		git.proveDelivery.mockResolvedValueOnce({
			...local,
			push: { ...pinnedUpstream, observedSha: local.head },
		});
		expect((await executeDelivery({ ...input, charter: pushCharter })).push).toEqual({
			state: "proven",
			detail: { ...upstream, endpoint: clean, observedSha: local.head },
		});

		git.push.mockRejectedValueOnce(new Error(`fatal: unable to access '${raw}': denied`));
		expect((await executeDelivery({ ...input, charter: pushCharter })).push).toEqual({
			state: "failed",
			error: `fatal: unable to access '${clean}': denied`,
		});

		const tagCharter = compileExecutionCharter({
			objectiveId: "r21-redact-tag-push",
			initialGrants: { git: { tag_name: "v1", tag_push: true } },
			admission: { upstream: pinnedUpstream, baselineDirty: false, detached: false },
		});
		git.pushTag.mockResolvedValueOnce({
			remote: upstream.remote,
			endpoint: raw,
			tag: "v1",
			observedSha: local.head,
			observedObjectSha: `tag-obj-${local.head}`,
		});
		expect((await executeDelivery({ ...input, charter: tagCharter })).tag_push).toEqual({
			state: "proven",
			detail: {
				remote: upstream.remote,
				endpoint: clean,
				tag: "v1",
				observedSha: local.head,
				observedObjectSha: `tag-obj-${local.head}`,
			},
		});

		git.pushTag.mockRejectedValueOnce(new Error(`fatal: push to ${raw} failed`));
		expect((await executeDelivery({ ...input, charter: tagCharter })).tag_push).toEqual({
			state: "failed",
			error: `fatal: push to ${clean} failed`,
		});
	}

	const localDestination: LocalGitDestinationIdentity = {
		canonicalPath: "/tmp/bare-a.git",
		pathId: "1:10",
		gitDir: "/tmp/bare-a.git",
		gitDirId: "1:10",
		commonDir: "/tmp/bare-a.git",
		commonDirId: "1:10",
		objectsId: "1:11",
	};
	const { input, git, local } = fixture(false);
	const localUpstream = { ...upstream, endpoint: "/tmp/bare-link", localDestination };
	const localCharter = compileExecutionCharter({
		objectiveId: "r21-local-destination",
		initialGrants: { git: { push: true, tag_name: "v1", tag_push: true } },
		admission: { upstream: localUpstream, baselineDirty: false, detached: false },
	});
	git.pushTag.mockResolvedValueOnce({
		remote: upstream.remote,
		endpoint: localUpstream.endpoint,
		tag: "v1",
		observedSha: local.head,
		observedObjectSha: `tag-obj-${local.head}`,
	});
	git.push.mockResolvedValueOnce(localUpstream);
	git.proveDelivery.mockResolvedValueOnce({
		...local,
		push: { ...localUpstream, observedSha: local.head },
	});
	const result = await executeDelivery({ ...input, charter: localCharter });
	expect(result.tag_push?.state).toBe("proven");
	expect(result.push?.state).toBe("proven");
	const expectedBranchTarget = { ...localUpstream, expectedSha: local.head };
	expect(git.push).toHaveBeenCalledExactlyOnceWith(expectedBranchTarget, undefined);
	expect(git.proveDelivery).toHaveBeenLastCalledWith(
		{ candidateUntrackedPaths: [], push: expectedBranchTarget },
		undefined,
	);
	expect(git.pushTag).toHaveBeenCalledExactlyOnceWith(
		{
			remote: upstream.remote,
			name: "v1",
			expectedSha: local.head,
			expectedObjectSha: `tag-obj-${local.head}`,
			endpoint: localUpstream.endpoint,
			localDestination,
		},
		undefined,
	);
});

it("does not echo pushed.endpoint into proveDelivery query.push when frozen.endpoint is undefined", async () => {
	const goodEndpoint = "https://good.example/repo.git";
	const evilEndpoint = "https://evil.example/repo.git";
	const { input, git, local } = fixture(false);
	expect(input.charter?.delivery.git.push).toEqual({ exact: true, remote: upstream.remote, ref: upstream.ref });
	const expectedTarget = { ...upstream, expectedSha: local.head };

	git.push.mockResolvedValueOnce({ ...upstream, endpoint: goodEndpoint });
	git.proveDelivery.mockResolvedValueOnce({
		...local,
		push: { ...upstream, endpoint: evilEndpoint, observedSha: local.head },
	});
	expect((await executeDelivery(input)).push).toEqual({
		state: "failed",
		error: "push_remote_mismatch",
		detail: { ...upstream, endpoint: evilEndpoint, expectedSha: local.head, observedSha: local.head },
	});
	expect(git.proveDelivery).toHaveBeenLastCalledWith({ candidateUntrackedPaths: [], push: expectedTarget }, undefined);
	expect("endpoint" in (git.proveDelivery.mock.calls[0]?.[0]?.push ?? {})).toBe(false);

	expect(
		provePushReceipt(
			{ ...expectedTarget, endpoint: goodEndpoint },
			{ ...local, push: { ...upstream, endpoint: evilEndpoint, observedSha: local.head } },
		),
	).toEqual({
		state: "failed",
		error: "push_remote_mismatch",
		detail: { ...upstream, endpoint: evilEndpoint, expectedSha: local.head, observedSha: local.head },
	});

	git.push.mockResolvedValueOnce({ ...upstream, endpoint: goodEndpoint });
	git.proveDelivery.mockResolvedValueOnce({
		...local,
		push: { ...upstream, endpoint: goodEndpoint, observedSha: local.head },
	});
	expect((await executeDelivery(input)).push).toEqual({
		state: "proven",
		detail: { ...upstream, endpoint: goodEndpoint, observedSha: local.head },
	});
	expect(git.proveDelivery).toHaveBeenLastCalledWith({ candidateUntrackedPaths: [], push: expectedTarget }, undefined);
	expect("endpoint" in (git.proveDelivery.mock.calls[1]?.[0]?.push ?? {})).toBe(false);
});

it("reports CommitIndexSyncError with indexRepairPending and does not mark candidate identity lost", async () => {
	const { input, git } = fixture();
	const sha = "a".repeat(40);
	git.commit.mockRejectedValueOnce(new CommitIndexSyncError(sha, new Error("rename EPERM")));
	const result = await executeDelivery(input);
	expect(result.commit).toEqual({
		state: "failed",
		error: `commit_index_sync_failed:${sha}`,
		detail: { sha, indexRepairPending: true },
	});
	expect(deliveryCandidateIdentityLost(result)).toBe(false);
	expect(git.proveDelivery).not.toHaveBeenCalled();
	expect(git.push).not.toHaveBeenCalled();
});

it("forwards approvalBinding from certified candidate into git.commit (R25 #1)", async () => {
	const { input, git } = fixture();
	const binding = "r25-approval-binding-01";
	const resultWithBinding = await executeDelivery({
		...input,
		approvedCandidate: { ...input.approvedCandidate!, approvalBinding: binding },
	});
	expect(resultWithBinding.commit?.state).toBe("proven");
	expect(git.commit).toHaveBeenCalledWith(expect.objectContaining({ approvalBinding: binding }));

	git.commit.mockClear();
	const resultWithoutBinding = await executeDelivery(input);
	expect(resultWithoutBinding.commit?.state).toBe("proven");
	const callArgs = git.commit.mock.calls[0] as unknown as [Record<string, unknown>] | undefined;
	expect("approvalBinding" in (callArgs?.[0] ?? {})).toBe(false);
});

it("reports CommitPublicationIndeterminateError without losing candidate identity (R25 #4)", async () => {
	const { input, git } = fixture();
	const sha = "b".repeat(40);
	git.commit.mockRejectedValueOnce(new CommitPublicationIndeterminateError(sha, new Error("update-ref timeout")));
	const result = await executeDelivery(input);
	expect(result.commit).toEqual({
		state: "failed",
		error: `commit_publication_indeterminate:${sha}`,
		detail: { sha, publicationIndeterminate: true },
	});
	expect(result.commit?.state === "failed" ? result.commit.candidateChangedBeforeDispatch : undefined).toBeUndefined();
	expect(deliveryCandidateIdentityLost(result)).toBe(false);
	expect(git.proveDelivery).not.toHaveBeenCalled();
	expect(git.push).not.toHaveBeenCalled();
});

it.each([
	["ObjectiveExecutionInterruptedError", new ObjectiveExecutionInterruptedError("goal_changed")],
	["CandidateChangedBeforeDispatch", new CandidateChangedBeforeDispatch("head_moved_post_commit")],
] as const)("preserves landed sha when proveDelivery throws %s after commit (R25 #4)", async (_label, proveError) => {
	const { input, git } = fixture();
	const sha = "c".repeat(40);
	git.commit.mockResolvedValueOnce({ sha });
	git.proveDelivery.mockRejectedValueOnce(proveError);
	const result = await executeDelivery(input);
	expect(result.commit).toEqual({
		state: "failed",
		error: proveError.message,
		detail: { sha },
	});
	expect(result.commit?.state === "failed" ? result.commit.candidateChangedBeforeDispatch : undefined).toBeUndefined();
	expect(deliveryCandidateIdentityLost(result)).toBe(false);
	expect(git.push).not.toHaveBeenCalled();
});

it.each(["sha", "indexRepairPending", "publicationIndeterminate"] as const)(
	"retains delivery recovery receipt in ObjectiveExecutionController when signal aborts (%s) (R26 #4)",
	async (shape) => {
		const ac = new AbortController();
		const at = "2026-01-01T00:00:00Z";
		const sha = "d".repeat(40);
		const runtime = emptyProjection();
		runtime.objectives = {
			work: {
				objective: {
					schemaVersion: 1,
					objectiveId: "work",
					title: "Deliver",
					description: "Deliver",
					status: "active",
					constraints: [],
					riskBudget: {},
					acceptanceCriteria: [],
					createdAt: at,
					updatedAt: at,
				},
				taskIds: [],
				evidence: [],
			},
		};
		const commitTerminalCompletion = vi.fn(async () => {});
		const approvedCandidate = { parent: "reviewed", tree: "tree", digest: candidateTreeDigest("tree") };
		const gitExecutor = {
			certifyOwnedCandidate: vi.fn(async () => approvedCandidate),
			commit: vi.fn(async () => {
				ac.abort(new Error("aborted_mid_delivery"));
				if (shape === "indexRepairPending") throw new CommitIndexSyncError(sha, new Error("rename EPERM"));
				if (shape === "publicationIndeterminate")
					throw new CommitPublicationIndeterminateError(sha, new Error("update-ref killed"));
				return { sha };
			}),
			proveDelivery: vi.fn(async () => {
				throw new Error("aborted_after_commit");
			}),
		};
		const controller = new ObjectiveExecutionController({
			runtime: { reconcileObjective: async () => runtime, getEvidenceRevision: () => 1 },
			completionProfile: "mechanical",
			executionCharter: compileExecutionCharter({
				objectiveId: "work",
				initialGrants: { git: { commit: true } },
				admission: { upstream: null, baselineDirty: false, detached: false },
			}),
			gitExecutor,
			systemOne: { commitTerminalCompletion },
		});
		vi.spyOn(controller, "evaluateRouteOnce").mockResolvedValue({
			schema_version: "1.0",
			cycle_id: "c-r26",
			objective_id: "work",
			route: "completion_candidate",
			reason_codes: [],
		});
		const result = await controller.runCycles("work", 1, ac.signal);
		expect(result).toMatchObject({
			status: "unrecoverable",
			reasonCodes: ["delivery_interrupted"],
		});
		expect(commitTerminalCompletion).not.toHaveBeenCalled();
		const receipt = controller.getDeliveryRecoveryReceipt("work");
		expect(receipt?.commit?.state).toBe("failed");
		if (shape === "indexRepairPending") {
			expect(receipt?.commit).toEqual({
				state: "failed",
				error: `commit_index_sync_failed:${sha}`,
				detail: { sha, indexRepairPending: true },
			});
		} else if (shape === "publicationIndeterminate") {
			expect(receipt?.commit).toEqual({
				state: "failed",
				error: `commit_publication_indeterminate:${sha}`,
				detail: { sha, publicationIndeterminate: true },
			});
		} else {
			expect(receipt?.commit).toEqual({
				state: "failed",
				error: "aborted_after_commit",
				detail: { sha },
			});
		}
	},
);

it("preserves post-push failure receipt when proveDelivery throws after git.push (R26 #4)", async () => {
	const { input, git } = fixture(false);
	const proveError = new ObjectiveExecutionInterruptedError("goal_changed");
	git.push.mockResolvedValueOnce({ ...upstream, endpoint: "https://good.example/repo.git" });
	git.proveDelivery.mockRejectedValueOnce(proveError);
	const result = await executeDelivery(input);
	expect(result.push).toEqual({
		state: "failed",
		error: proveError.message,
		detail: {
			...upstream,
			endpoint: "https://good.example/repo.git",
			expectedSha: input.candidateRevision,
			observedSha: "",
		},
	});
	expect(deliveryCandidateIdentityLost(result)).toBe(false);
});

it("GoalSessionController surfaces deliveryRecoveryReceipt and warning on interrupted/replaced goal without completing replacement (R27 #5)", async () => {
	const at = "2026-11-26T00:00:00.000Z";
	const sha = "a".repeat(40);
	const cwd = process.cwd();
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(cwd), cwd);
	const original = createGoalState({ goalId: "g-orig", userGoal: "Deliver original", now: at });
	const replacement = createGoalState({ goalId: "g-repl", userGoal: "Replacement goal", now: at });
	let current = original;
	appendGoalStateSnapshot(manager, original);
	const objId = goalObjectiveId(original.goalId);
	const base = emptyProjection();
	const runtime = {
		...base,
		objectives: {
			[objId]: {
				objective: {
					schemaVersion: 1 as const,
					objectiveId: objId,
					title: "Deliver",
					description: "Deliver",
					status: "active" as const,
					constraints: [],
					riskBudget: {},
					acceptanceCriteria: [],
					createdAt: at,
					updatedAt: at,
				},
				taskIds: [],
				evidence: [],
			},
		},
	};
	const emitWarning = vi.fn();
	const commitTerminalCompletion = vi.fn(async () => {});
	const approvedCandidate = { parent: "reviewed", tree: "tree", digest: candidateTreeDigest("tree") };
	const objController = new ObjectiveExecutionController({
		runtime: { reconcileObjective: async () => runtime, getEvidenceRevision: () => 1 },
		completionProfile: "mechanical",
		executionCharter: compileExecutionCharter({
			objectiveId: objId,
			initialGrants: { git: { commit: true } },
			admission: { upstream: null, baselineDirty: false, detached: false },
		}),
		gitExecutor: {
			certifyOwnedCandidate: vi.fn(async () => approvedCandidate),
			commit: vi.fn(async () => {
				current = replacement;
				appendGoalStateSnapshot(manager, replacement, original);
				return { sha };
			}),
			proveDelivery: vi.fn(async () => {
				throw new Error("aborted_after_commit");
			}),
		},
		systemOne: { commitTerminalCompletion },
	});
	vi.spyOn(objController, "evaluateRouteOnce").mockResolvedValue({
		schema_version: "1.0",
		cycle_id: "c-r27",
		objective_id: objId,
		route: "completion_candidate",
		reason_codes: [],
	});
	const goalController = new GoalSessionController({
		getSessionManager: () => manager,
		getObjectiveExecutionController: () => objController,
		getExecutionLoopMode: () => "objective_primary",
		timers: SYSTEM_TIMER_SOURCE,
		getModel: () => undefined,
		runtimeFacts: () => ({}),
		waitForObjectiveWorkers: async () => undefined,
		getOwnerEvidence: () => {
			throw new Error("Unexpected owner evidence access");
		},
		synchronizeGoalState: (next) => {
			current = next;
		},
		scheduleGoalAutoContinueFromIdle: vi.fn(),
		prompt: async () => {},
		getForegroundSubmissionEpoch: () => 1,
		emitWarning,
	});
	const result = await goalController.continueOnce({ maxStallTurns: 3 });
	expect(emitWarning).toHaveBeenCalledTimes(1);
	expect(emitWarning.mock.calls[0]?.[0]).toContain("g-orig");
	expect(result.deliveryRecoveryGoalId).toBe("g-orig");
	expect(result.deliveryRecoveryReceipt?.commit).toEqual({
		state: "failed",
		error: "aborted_after_commit",
		detail: { sha },
	});
	expect(goalController.getDeliveryRecoveryReceipt("g-orig")).toEqual(result.deliveryRecoveryReceipt);
	expect(goalController.takeDeliveryRecoveryReceipt("g-orig")).toEqual(result.deliveryRecoveryReceipt);
	expect(goalController.getDeliveryRecoveryReceipt("g-orig")).toBeUndefined();
	expect(current.goalId).toBe("g-repl");
	expect(current.status).toBe("active");
	expect(commitTerminalCompletion).not.toHaveBeenCalled();
	expect(objController.getDeliveryRecoveryReceipt(objId)).toBeUndefined();
});

it("preserves tag detail and blocks retry when proveTag aborts after git.tag (R27 #5)", async () => {
	const { git } = fixture(false);
	const targetSha = "b".repeat(40);
	const objectSha = "c".repeat(40);
	const proveError = new ObjectiveExecutionInterruptedError("goal_changed");
	const charter = compileExecutionCharter({
		objectiveId: "tag-only",
		initialGrants: { git: { create_tag: true, tag_name: "v1.0.0" } },
		admission: { upstream: null, baselineDirty: false, detached: false },
	});
	git.tag.mockResolvedValueOnce({ tag: "v1.0.0", targetSha, objectSha });
	git.proveTag.mockRejectedValueOnce(proveError);
	const result = await executeDelivery({
		charter,
		git,
		candidateRevision: targetSha,
		candidateUntrackedPaths: [],
		attributedPaths: [],
		worktreeClean: true,
	});
	expect(result.tag).toEqual({
		state: "failed",
		error: proveError.message,
		detail: { tag: "v1.0.0", targetSha, objectSha },
	});
	expect(deliveryHasRecordedReceipt(result)).toBe(true);
	expect(deliveryCandidateIdentityLost(result)).toBe(false);
});

it("reconciles abnormal tag update-ref and maps indeterminate failure to publicationIndeterminate receipt (R28 #9)", async () => {
	const sha = "a".repeat(40);
	const objectSha = "b".repeat(40);
	const throwIfAbnormal = (r: { killed: boolean; truncated: boolean; errorMessage?: string }) => {
		if (r.killed || r.truncated || r.errorMessage) throw new Error(r.errorMessage || "killed");
	};
	const landedGit = {
		throwIfAbnormal,
		exec: vi.fn(async (_root: string, args: readonly string[]) => {
			if (args[0] === "update-ref")
				return {
					code: -1,
					stdout: "",
					stderr: "killed",
					truncated: false,
					stdoutTruncated: false,
					stderrTruncated: false,
					killed: true,
				};
			if (args[0] === "symbolic-ref")
				return {
					code: 1,
					stdout: "",
					stderr: "",
					truncated: false,
					stdoutTruncated: false,
					stderrTruncated: false,
					killed: false,
				};
			return {
				code: 0,
				stdout: `${objectSha}\n`,
				stderr: "",
				truncated: false,
				stdoutTruncated: false,
				stderrTruncated: false,
				killed: false,
			};
		}),
	};
	await expect(
		dispatchBoundTagRef({
			deliveryRoot: "/repo",
			tagName: "v1.0.0",
			ref: "refs/tags/v1.0.0",
			sha,
			objectSha,
			commitSha: sha,
			git: landedGit,
		}),
	).resolves.toEqual({ tag: "v1.0.0", targetSha: sha, objectSha });

	const absentGit = {
		throwIfAbnormal,
		exec: vi.fn(async (_root: string, args: readonly string[]) =>
			args[0] === "update-ref"
				? {
						code: -1,
						stdout: "",
						stderr: "killed",
						truncated: false,
						stdoutTruncated: false,
						stderrTruncated: false,
						killed: true,
					}
				: {
						code: 1,
						stdout: "",
						stderr: "",
						truncated: false,
						stdoutTruncated: false,
						stderrTruncated: false,
						killed: false,
					},
		),
	};
	await expect(
		dispatchBoundTagRef({
			deliveryRoot: "/repo",
			tagName: "v1.0.0",
			ref: "refs/tags/v1.0.0",
			sha,
			objectSha,
			commitSha: sha,
			git: absentGit,
		}),
	).rejects.toBeInstanceOf(TagPublicationIndeterminateError);

	const { git } = fixture(false);
	git.tag.mockRejectedValueOnce(new TagPublicationIndeterminateError("v1.0.0", sha, objectSha, new Error("killed")));
	const res = await executeDelivery({
		charter: compileExecutionCharter({
			objectiveId: "tag-indet",
			initialGrants: { git: { create_tag: true, tag_name: "v1.0.0" } },
			admission: { upstream: null, baselineDirty: false, detached: false },
		}),
		git,
		candidateRevision: sha,
		candidateUntrackedPaths: [],
		attributedPaths: [],
		worktreeClean: true,
	});
	expect(res.tag).toEqual({
		state: "failed",
		error: "tag_publication_indeterminate:v1.0.0",
		detail: { tag: "v1.0.0", targetSha: sha, objectSha, publicationIndeterminate: true },
	});
	expect(deliveryHasRecordedReceipt(res)).toBe(true);
	expect(deliveryCandidateIdentityLost(res)).toBe(false);
});

it("preserves publish and deploy IDs on proof failure and blocks retry (R28 #9)", async () => {
	const pubRes = await executeDelivery({
		charter: compileExecutionCharter({
			objectiveId: "pub-proof-fail",
			initialGrants: {
				release: { package_publish: true, package_name: "pkg", package_version: "1.2.3" },
			},
		}),
		candidateUntrackedPaths: [],
		attributedPaths: [],
		release: {
			publish: async () => ({
				id: "pkg@1.2.3",
				packageName: "pkg",
				version: "1.2.3",
				registry: "https://registry.invalid",
				integrity: "sha512-abc",
			}),
			provePublish: async () => {
				throw new Error("registry_timeout");
			},
		},
	});
	expect(pubRes.publish).toEqual({
		state: "failed",
		error: "registry_timeout",
		detail: {
			publicationId: "pkg@1.2.3",
			packageName: "pkg",
			version: "1.2.3",
			registry: "https://registry.invalid",
			integrity: "sha512-abc",
		},
	});
	expect(deliveryHasRecordedReceipt(pubRes)).toBe(true);
	expect(deliveryCandidateIdentityLost(pubRes)).toBe(false);

	const depRes = await executeDelivery({
		charter: compileExecutionCharter({
			objectiveId: "dep-proof-fail",
			initialGrants: { release: { deploy_targets: ["prod"] } },
		}),
		candidateUntrackedPaths: [],
		attributedPaths: [],
		release: {
			deploy: async () => ({ id: "dep-42" }),
			proveDeploy: async () => {
				throw new Error("deploy_probe_timeout");
			},
		},
	});
	expect(depRes.deploy).toEqual([
		{ state: "failed", error: "deploy_probe_timeout", detail: { target: "prod", deploymentId: "dep-42" } },
	]);
	expect(deliveryHasRecordedReceipt(depRes)).toBe(true);
	expect(deliveryCandidateIdentityLost(depRes)).toBe(false);
});

it.each(["replaced", "session_disposed"] as const)(
	"GoalLoopController returns deliveryRecoveryReceipt and deliveryRecoveryGoalId on %s (R28 #9)",
	async (mode) => {
		const at = "2026-11-26T00:00:00.000Z";
		const orig = createGoalState({ goalId: "g-orig", userGoal: "Original", now: at });
		const repl = createGoalState({ goalId: "g-repl", userGoal: "Replacement", now: at });
		let current = orig;
		const receipt = { commit: { state: "failed" as const, error: "aborted", detail: { sha: "e".repeat(40) } } };
		const snap = (goalState: typeof orig) => ({
			goalState,
			continuation: {
				action: "continue" as const,
				reasonCode: "goal_active" as const,
				message: "",
				openRequirementIds: [],
				blockedRequirementIds: [],
			},
			hasInFlightWork: false,
		});
		const loop = new GoalLoopController({
			getGoalRuntimeSnapshot: () => snap(current) as never,
			prompt: async () => undefined,
			recordGoalContinuationFailure: () => {},
			markGoalBudgetLimited: () => {},
		});
		const result = await loop.continueGoalLoop({ maxTurns: 2, maxStallTurns: 3 }, async (before) => {
			if (mode === "replaced") current = repl;
			return {
				submitted: false,
				snapshot: before,
				deliveryRecoveryReceipt: receipt,
				deliveryRecoveryGoalId: "g-orig",
				...(mode === "session_disposed" ? { stopReason: "session_disposed" as const } : {}),
			};
		});
		expect(result.deliveryRecoveryReceipt).toEqual(receipt);
		expect(result.deliveryRecoveryGoalId).toBe("g-orig");
		expect(result.stopReason).toBe(mode === "session_disposed" ? "session_disposed" : "continuation_not_allowed");
	},
);

it("formatDeliveryRecoveryWarning includes structured recovery identifiers (R28 #9)", () => {
	const sha = "a".repeat(40);
	const objectSha = "b".repeat(40);
	const warning = formatDeliveryRecoveryWarning("g-struct", {
		commit: {
			state: "failed",
			error: "sync_fail",
			detail: { sha, indexRepairPending: true, publicationIndeterminate: true },
		},
		tag: {
			state: "failed",
			error: "tag_indet",
			detail: { tag: "v1.2.3", targetSha: sha, objectSha, publicationIndeterminate: true },
		},
		tag_push: {
			state: "proven",
			detail: {
				remote: "origin",
				endpoint: "https://example.invalid/repo.git",
				tag: "v1.2.3",
				observedSha: sha,
				observedObjectSha: objectSha,
			},
		},
		push: {
			state: "proven",
			detail: {
				remote: "origin",
				ref: "refs/heads/main",
				endpoint: "https://example.invalid/repo.git",
				observedSha: sha,
			},
		},
		publish: {
			state: "failed",
			error: "proof_fail",
			detail: {
				publicationId: "pkg@1.2.3",
				packageName: "pkg",
				version: "1.2.3",
				registry: "https://registry.invalid",
				integrity: "sha512-xyz",
			},
		},
		github_release: { state: "succeeded", detail: { repository: "org/repo", tag: "v1.2.3" } },
		deploy: [{ state: "failed", error: "probe_fail", detail: { target: "prod", deploymentId: "dep-9" } }],
	});
	for (const token of [
		`sha=${sha}`,
		"indexRepairPending=true",
		"publicationIndeterminate=true",
		"tag=v1.2.3",
		`objectSha=${objectSha}`,
		`targetSha=${sha}`,
		"remote=origin",
		"ref=refs/heads/main",
		"endpoint=https://example.invalid/repo.git",
		`observedSha=${sha}`,
		`observedObjectSha=${objectSha}`,
		"publicationId=pkg@1.2.3",
		"packageName=pkg",
		"version=1.2.3",
		"registry=https://registry.invalid",
		"integrity=sha512-xyz",
		"repository=org/repo",
		"deploymentId=dep-9",
	]) {
		expect(warning).toContain(token);
	}
});

it("redacts private registry URLs, strips query/control chars, and preserves bare origins (R28 #3)", async () => {
	const rawReg = ["https://", "u", ":", "p", "@reg.invalid?tok=secret#frag"].join("");
	const cleanReg = "https://reg.invalid";
	const rawRelReg = ["//", "u", ":", "p", "@reg.invalid/pkg?tok=secret#frag"].join("");
	const cleanRelReg = "//reg.invalid/pkg";
	const rawBadReg = `not-a-registry\u2028bad\u2029x\u0085y\u200bz`;
	const rawErr = `npm publish --registry ${rawReg} --alt=${rawRelReg}\nline2\u2028line3\u2029line4\u0085\u200b\t${"x".repeat(260)}`;
	const warning = formatDeliveryRecoveryWarning("g-r29\nwarn\u2028x", {
		publish: {
			state: "failed",
			error: rawErr,
			detail: { publicationId: "pkg@1.0.0", registry: rawReg },
		},
		push: {
			state: "failed",
			error: "push_sha_mismatch",
			detail: {
				remote: "origin",
				ref: "refs/heads/main",
				endpoint: "/tmp/local\nrepo.git",
				expectedSha: "1".repeat(40),
				observedSha: "2".repeat(40),
			},
		},
	});
	expect(warning).not.toContain("\n");
	expect(warning).not.toContain("\u2028");
	expect(warning).not.toContain("\u2029");
	expect(warning).not.toContain("\u0085");
	expect(warning).not.toContain("\u200b");
	expect(warning).not.toContain("tok=secret");
	expect(warning).not.toContain(["u", ":", "p", "@"].join(""));
	expect(warning).toContain(`registry=${cleanReg}`);
	expect(warning).toContain(`--alt=${cleanRelReg}`);
	expect(warning).toContain("endpoint=/tmp/local repo.git");
	expect(warning).toContain(`expectedSha=${"1".repeat(40)}`);
	expect(warning).toContain(`observedSha=${"2".repeat(40)}`);

	const proven = provePublishReceipt({
		reportedId: "pkg@1.0.0",
		reportedMetadata: { registry: rawReg },
		observation: { publicationId: "pkg@1.0.0", registry: rawReg },
	});
	expect(proven).toEqual({
		state: "proven",
		detail: { publicationId: "pkg@1.0.0", registry: cleanReg },
	});
	const provenRel = provePublishReceipt({
		reportedId: "pkg@1.0.0",
		reportedMetadata: { registry: rawRelReg },
		observation: { publicationId: "pkg@1.0.0", registry: rawRelReg },
	});
	expect(provenRel).toEqual({
		state: "proven",
		detail: { publicationId: "pkg@1.0.0", registry: cleanRelReg },
	});
	const provenBad = provePublishReceipt({
		reportedId: "pkg@1.0.0",
		reportedMetadata: { registry: rawBadReg },
		observation: { publicationId: "pkg@1.0.0", registry: rawBadReg },
	});
	expect(provenBad).toEqual({ state: "proven", detail: { publicationId: "pkg@1.0.0" } });
	expect("registry" in provenBad.detail!).toBe(false);
	const failed = provePublishReceipt({
		reportedId: "pkg@1.0.0",
		error: "proof_failed",
		reportedMetadata: { registry: rawReg },
	});
	expect(failed).toEqual({
		state: "failed",
		error: "proof_failed",
		detail: { publicationId: "pkg@1.0.0", registry: cleanReg },
	});

	const root = mkdtempSync(join(tmpdir(), "pi-r29-reg-"));
	try {
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "r29-pkg", version: "1.0.0" }));
		const fakeNpm = join(root, "fake-npm.mjs");
		writeFileSync(
			fakeNpm,
			[
				'import { writeFileSync } from "node:fs";',
				'import { join } from "node:path";',
				"const args = process.argv.slice(2);",
				'if (args[0] === "pack") {',
				'  const dest = args[args.indexOf("--pack-destination") + 1];',
				'  writeFileSync(join(dest, "r29-pkg-1.0.0.tgz"), "tar");',
				'  process.stdout.write(JSON.stringify([{ filename: "r29-pkg-1.0.0.tgz" }]));',
				"} else {",
				'  process.stderr.write("err " + args.join(" "));',
				"  process.exit(1);",
				"}",
			].join("\n"),
		);
		const rel = createRepoReleaseDelivery(root, {
			packageIntent: { packageName: "r29-pkg", version: "1.0.0", registry: rawReg },
			npmCommand: [process.execPath, fakeNpm],
		});
		const prepared = await rel!.preparePublish!();
		expect(prepared.registry).toBe(cleanReg);
		let message = "";
		try {
			await rel!.publish!();
		} catch (e) {
			message = e instanceof Error ? e.message : String(e);
		}
		expect(message).not.toBe("");
		expect(message).not.toContain("tok=secret");
		expect(message).not.toContain(["u", ":", "p", "@"].join(""));
		expect(message).toContain(cleanReg);

		const badRel = createRepoReleaseDelivery(root, {
			packageIntent: { packageName: "r29-pkg", version: "1.0.0", registry: rawBadReg },
			npmCommand: [process.execPath, fakeNpm],
		});
		const badPrepared = await badRel!.preparePublish!();
		expect("registry" in badPrepared).toBe(false);
		let badMsg = "";
		try {
			await badRel!.publish!();
		} catch (e) {
			badMsg = e instanceof Error ? e.message : String(e);
		}
		expect(badMsg).toContain("[REDACTED]");
		expect(badMsg).not.toContain("not-a-registry");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("sanitizes custom releaseExecutor.preparePublish() before JEV-028 in ObjectiveExecutionController (R30 #5)", async () => {
	const discard = vi.fn(() => {
		throw new Error("discard_cleanup_boom");
	});
	const rawRelReg = ["//", "u", ":", "p", "@reg.invalid/pkg?tok=secret#frag"].join("");
	const cleanRelReg = "//reg.invalid/pkg";
	const runtime = emptyProjection();
	runtime.objectives = {
		"r30-j28": {
			objective: {
				schemaVersion: 1,
				objectiveId: "r30-j28",
				title: "Publish",
				description: "Publish package",
				status: "active",
				constraints: [],
				riskBudget: {},
				acceptanceCriteria: [],
				createdAt: "2026-01-01T00:00:00Z",
				updatedAt: "2026-01-01T00:00:00Z",
			},
			taskIds: [],
			evidence: [],
		},
	};
	const steeringPlane = new SystemOneSteeringPlane({
		policy: { ...DEFAULT_STEERING_POLICY, mode: "system_one_optional" },
	});
	vi.spyOn(steeringPlane, "requireCertificates").mockResolvedValue([]);
	const requireCert = vi.spyOn(steeringPlane, "requireCertificate").mockImplementation(async (id) => ({
		...certificate(id),
		objective_id: "r30-j28",
		checkpoint_id: id,
		evidence_revision: 3,
		semantic_outcome: id === "JEV-028" ? "fail" : "pass",
		directive: id === "JEV-024" ? "completion_candidate" : "other",
		failed_semantic_predicates: id === "JEV-028" ? ["blocked"] : [],
	}));
	const controller = new ObjectiveExecutionController({
		runtime: { reconcileObjective: async () => runtime, getEvidenceRevision: () => 3 },
		steeringPlane,
		releaseExecutor: {
			preparePublish: async () => ({
				discard,
				id: "r30-pkg@1.0.0",
				packageName: "r30\u2028pkg\u200b",
				version: "1.0.0\u0085",
				registry: rawRelReg,
				integrity: "sha512-abc",
				shasum: "0".repeat(40),
			}),
		},
		executionCharter: compileExecutionCharter({
			objectiveId: "r30-j28",
			initialGrants: {
				release: {
					package_publish: true,
					package_name: "r30-pkg",
					package_version: "1.0.0",
					package_registry: rawRelReg,
				},
			},
		}),
	});
	vi.spyOn(controller, "evaluateRouteOnce").mockResolvedValue({
		schema_version: "1.0",
		cycle_id: "c1",
		objective_id: "r30-j28",
		route: "completion_candidate",
		reason_codes: [],
	});
	await controller.runCycles("r30-j28", 1, new AbortController().signal);
	expect(discard).toHaveBeenCalledOnce();
	const j28Call = requireCert.mock.calls.find(([id]) => id === "JEV-028");
	expect(j28Call).toBeDefined();
	const payload = j28Call![1] as { packageArtifact?: Record<string, unknown> };
	expect(payload.packageArtifact).toEqual({
		packageName: "r30 pkg",
		version: "1.0.0",
		registry: cleanRelReg,
		integrity: "sha512-abc",
	});
});

it("sanitizes bracket/query-only scheme-relative URLs, caps >500 chars, preserves uncut >200-char SRI, and rejects blank integrity (R31 #4)", async () => {
	const bracketCredUrl = ["[//", "u", ":", "p", "@reg.invalid/pkg]"].join("");
	const queryOnlyUrl = ["//", "reg.invalid/pkg?token=secret#frag"].join("");
	const makeRuntime = (id: string) => {
		const rt = emptyProjection();
		rt.objectives = {
			[id]: {
				objective: {
					schemaVersion: 1,
					objectiveId: id,
					title: "Publish",
					description: "Publish package",
					status: "active",
					constraints: [],
					riskBudget: {},
					acceptanceCriteria: [],
					createdAt: "2026-01-01T00:00:00Z",
					updatedAt: "2026-01-01T00:00:00Z",
				},
				taskIds: [],
				evidence: [],
			},
		};
		return rt;
	};
	const makeController = (
		id: string,
		releaseExecutor: NonNullable<ConstructorParameters<typeof ObjectiveExecutionController>[0]["releaseExecutor"]>,
		j28Pass: boolean,
	) => {
		const sp = new SystemOneSteeringPlane({
			policy: { ...DEFAULT_STEERING_POLICY, mode: "system_one_optional" },
		});
		vi.spyOn(sp, "requireCertificates").mockResolvedValue([]);
		const requireCert = vi.spyOn(sp, "requireCertificate").mockImplementation(async (certId) => ({
			...certificate(certId),
			objective_id: id,
			checkpoint_id: certId,
			evidence_revision: 3,
			semantic_outcome: certId === "JEV-028" && !j28Pass ? "fail" : "pass",
			directive: certId === "JEV-024" ? "completion_candidate" : "other",
			failed_semantic_predicates: certId === "JEV-028" && !j28Pass ? ["blocked"] : [],
		}));
		const controller = new ObjectiveExecutionController({
			runtime: { reconcileObjective: async () => makeRuntime(id), getEvidenceRevision: () => 3 },
			steeringPlane: sp,
			releaseExecutor,
			executionCharter: compileExecutionCharter({
				objectiveId: id,
				initialGrants: {
					release: {
						package_publish: true,
						package_name: "r31-pkg",
						package_version: "1.0.0",
						package_registry: "https://reg.invalid/pkg",
					},
				},
			}),
		});
		vi.spyOn(controller, "evaluateRouteOnce").mockResolvedValue({
			schema_version: "1.0",
			cycle_id: "c1",
			objective_id: id,
			route: "completion_candidate",
			reason_codes: [],
		});
		return { controller, requireCert };
	};

	const errCase = makeController(
		"r31-err",
		{
			preparePublish: async () => {
				throw new Error(`boom ${bracketCredUrl}\u2028${queryOnlyUrl}\u2029${"x".repeat(600)}`);
			},
		},
		false,
	);
	const errRes = await errCase.controller.runCycles("r31-err", 1, new AbortController().signal);
	expect(errRes!.status).toBe("unrecoverable");
	const errMsg = errRes!.reasonCodes[0]!;
	expect(errMsg.length).toBeLessThanOrEqual(500);
	expect(errMsg).not.toContain(["u", ":", "p", "@"].join(""));
	expect(errMsg).not.toContain("token=secret");
	expect(errMsg).not.toContain("#frag");
	expect(errMsg).not.toContain("\u2028");
	expect(errMsg).not.toContain("\u2029");
	expect(errMsg).toContain("[//reg.invalid/pkg]");
	expect(errMsg).toContain("//reg.invalid/pkg");
	expect(errCase.requireCert.mock.calls.find(([id]) => id === "JEV-028")).toBeUndefined();

	const blankCase = makeController(
		"r31-blank",
		{
			preparePublish: async () => ({
				id: "r31-pkg@1.0.0",
				packageName: "r31-pkg",
				version: "1.0.0",
				registry: "https://reg.invalid/pkg",
				integrity: "   \t  ",
				shasum: "0".repeat(40),
			}),
		},
		true,
	);
	const blankRes = await blankCase.controller.runCycles("r31-blank", 1, new AbortController().signal);
	expect(blankRes!.status).toBe("unrecoverable");
	expect(blankRes!.reasonCodes).toEqual(["package_integrity_unavailable"]);
	expect(blankCase.requireCert.mock.calls.find(([id]) => id === "JEV-028")).toBeUndefined();

	const longSri = `sha512-${"a".repeat(88)} sha512-${"b".repeat(88)} sha256-${"c".repeat(44)}`;
	expect(longSri.length).toBeGreaterThan(200);
	const discard = vi.fn(async () => {
		throw new Error("async discard failed after publish");
	});
	const sriCase = makeController(
		"r31-sri",
		{
			preparePublish: async () => ({
				discard,
				id: "r31-pkg@1.0.0",
				packageName: "r31-pkg",
				version: "1.0.0",
				registry: "https://reg.invalid/pkg",
				integrity: longSri,
				shasum: "0".repeat(40),
			}),
			publish: async () => ({ id: "r31-pkg@1.0.0", integrity: longSri }),
			provePublish: async (publicationId) => ({
				publicationId,
				packageName: "r31-pkg",
				version: "1.0.0",
				registry: "https://reg.invalid/pkg",
				integrity: longSri,
			}),
		},
		true,
	);
	const sriRes = await sriCase.controller.runCycles("r31-sri", 1, new AbortController().signal);
	expect(discard).toHaveBeenCalledOnce();
	expect(sriRes!.status).toBe("complete");
	const j28Payload = sriCase.requireCert.mock.calls.find(([id]) => id === "JEV-028")![1] as {
		packageArtifact?: { integrity?: string };
	};
	expect(j28Payload.packageArtifact?.integrity?.length).toBe(200);
	const j27Payload = sriCase.requireCert.mock.calls.find(([id]) => id === "JEV-027")![1] as {
		side_effects?: { publish?: { detail?: { integrity?: string } } };
	};
	expect(j27Payload.side_effects?.publish?.detail?.integrity?.length).toBe(200);
	expect(sriRes!.deliveryBundle!.side_effects?.publish).toEqual({
		state: "proven",
		detail: {
			publicationId: "r31-pkg@1.0.0",
			packageName: "r31-pkg",
			version: "1.0.0",
			registry: "https://reg.invalid/pkg",
			integrity: longSri,
		},
	});

	const adjA = ["//", "u", ":", "p", "@one.invalid/pkg"].join("");
	const adjB = ["//", "v", ":", "q", "@two.invalid/pkg"].join("");
	const adjHttpA = ["https://", "u", ":", "p", "@a.invalid/x"].join("");
	const adjHttpB = ["https://", "v", ":", "q", "@b.invalid/y"].join("");
	const sanitizedList = sanitizeDeliveryErrorText(`${adjA},${adjB};${adjHttpA},${adjHttpB}`);
	expect(sanitizedList).not.toContain(["u", ":", "p", "@"].join(""));
	expect(sanitizedList).not.toContain(["v", ":", "q", "@"].join(""));
	expect(sanitizedList).toContain("//one.invalid/pkg,//two.invalid/pkg;https://a.invalid/x,https://b.invalid/y");
	expect(sanitizeDeliveryRegistry(`${adjA},${adjB}`)).toBe("");
	expect(sanitizeDeliveryRegistry(["https://", "reg.invalid/@scope/pkg"].join(""))).toBe(
		"https://reg.invalid/@scope/pkg",
	);

	const punctRel = ["//", "user", ":", "alpha,beta:gamma", "@reg.invalid:8443/pkg"].join("");
	const punctHttp = ["https://", "user", ":", "alpha,beta:gamma", "@reg.invalid:8443/pkg"].join("");
	const punctScp = ["user", ":", "alpha,beta:gamma", "@host:repo"].join("");
	const ambigList = [["//", "user", ":", "alpha"].join(""), ["//", "v", ":", "q", "@two.invalid/pkg"].join("")].join(
		",",
	);
	expect(sanitizeDeliveryErrorText(punctRel)).toBe("//reg.invalid:8443/pkg");
	expect(sanitizeDeliveryErrorText(punctHttp)).toBe("https://reg.invalid:8443/pkg");
	expect(sanitizeDeliveryErrorText(punctScp)).toBe("host:repo");
	const ambigSanitized = sanitizeDeliveryErrorText(ambigList);
	expect(ambigSanitized).toBe("[REDACTED]");
	expect(ambigSanitized).not.toContain("user:alpha");
	expect(ambigSanitized).not.toContain(["v", ":", "q", "@"].join(""));

	const customCred = ["https://", "u", ":", "p", "@env.invalid/app?tok=1"].join("");
	const rawDecoratedId = `r32-pkg@1.0.0\u2028\u200b${customCred}`;
	const projCase = makeController(
		"r32-j27-proj",
		{
			publish: async () => ({ id: rawDecoratedId, integrity: "sha512-ok" }),
			provePublish: async (publicationId) => ({
				publicationId,
				packageName: "r32\u2029pkg",
				version: "1.0.0",
				registry: "https://reg.invalid/pkg",
				integrity: "sha512-ok",
			}),
		},
		true,
	);
	const projRes = await projCase.controller.runCycles("r32-j27-proj", 1, new AbortController().signal);
	expect(projRes!.status).toBe("complete");
	const projJ27 = projCase.requireCert.mock.calls.find(([id]) => id === "JEV-027")![1] as {
		side_effects?: { publish?: { detail?: { publicationId?: string; packageName?: string } } };
	};
	expect(projJ27.side_effects?.publish?.detail?.publicationId).toBe("r32-pkg@1.0.0 https://env.invalid/app");
	expect(projJ27.side_effects?.publish?.detail?.packageName).toBe("r32 pkg");
	expect(projRes!.deliveryBundle!.side_effects?.publish).toEqual({
		state: "proven",
		detail: {
			publicationId: rawDecoratedId,
			packageName: "r32\u2029pkg",
			version: "1.0.0",
			registry: "https://reg.invalid/pkg",
			integrity: "sha512-ok",
		},
	});
	const mismatchPublish = provePublishReceipt({
		reportedId: "r32-pkg@1.0.0",
		expectedIntegrity: "sha512-ok",
		observation: {
			publicationId: rawDecoratedId,
			packageName: "r32-pkg",
			version: "1.0.0",
			registry: "https://reg.invalid/pkg",
			integrity: "sha512-ok",
		},
	});
	expect(mismatchPublish.state).toBe("failed");
	expect(mismatchPublish.state === "failed" ? mismatchPublish.error : "").toBe("publish_id_mismatch");

	let prepIntegrityReads = 0;
	const getterPrepCase = makeController(
		"r33-getter-prep",
		{
			preparePublish: async () => ({
				id: "r33-pkg@1.0.0",
				packageName: "r33-pkg",
				version: "1.0.0",
				registry: "https://reg.invalid/pkg",
				get integrity() {
					return ++prepIntegrityReads === 1 ? "sha512-reviewed" : "sha512-swapped";
				},
				shasum: "0".repeat(40),
			}),
			publish: async () => ({ id: "r33-pkg@1.0.0", integrity: "sha512-reviewed" }),
			provePublish: async (publicationId) => ({
				publicationId,
				packageName: "r33-pkg",
				version: "1.0.0",
				registry: "https://reg.invalid/pkg",
				integrity: "sha512-swapped",
			}),
		},
		true,
	);
	const getterPrepRes = await getterPrepCase.controller.runCycles("r33-getter-prep", 1, new AbortController().signal);
	expect(prepIntegrityReads).toBe(1);
	const getterJ28 = getterPrepCase.requireCert.mock.calls.find(([id]) => id === "JEV-028")![1] as {
		packageArtifact?: { integrity?: string };
	};
	expect(getterJ28.packageArtifact?.integrity).toBe("sha512-reviewed");
	expect(getterPrepRes!.status).not.toBe("complete");
	expect(getterPrepRes!.deliveryBundle?.side_effects?.publish?.state).toBe("failed");
	expect(
		getterPrepRes!.deliveryBundle?.side_effects?.publish?.state === "failed"
			? getterPrepRes!.deliveryBundle.side_effects.publish.error
			: "",
	).toBe("publish_integrity_mismatch");

	let pubIdReads = 0;
	let pubIntegrityReads = 0;
	let obsIdReads = 0;
	let obsIntegrityReads = 0;
	const getterExecRes = await executeDelivery({
		charter: compileExecutionCharter({
			objectiveId: "r33-getter-exec",
			initialGrants: {
				release: {
					package_publish: true,
					package_name: "r33-pkg",
					package_version: "1.0.0",
					package_registry: "https://reg.invalid/pkg",
				},
			},
		}),
		release: {
			publish: async () => ({
				get id() {
					return ++pubIdReads === 1 ? "r33-pkg@1.0.0" : "r33-pkg@9.9.9";
				},
				get integrity() {
					return ++pubIntegrityReads === 1 ? "sha512-ok" : "sha512-bad";
				},
			}),
			provePublish: async () => ({
				get publicationId() {
					return ++obsIdReads === 1 ? "r33-pkg@1.0.0" : "r33-pkg@9.9.9";
				},
				get integrity() {
					return ++obsIntegrityReads === 1 ? "sha512-ok" : "sha512-bad";
				},
			}),
		},
		candidateUntrackedPaths: [],
		attributedPaths: [],
	});
	expect(pubIdReads).toBe(1);
	expect(pubIntegrityReads).toBe(1);
	expect(obsIdReads).toBe(1);
	expect(obsIntegrityReads).toBe(1);
	expect(getterExecRes.publish).toEqual({
		state: "proven",
		detail: { publicationId: "r33-pkg@1.0.0", integrity: "sha512-ok" },
	});

	const blankReported = await executeDelivery({
		charter: compileExecutionCharter({
			objectiveId: "r32-blank-reported",
			initialGrants: {
				release: {
					package_publish: true,
					package_name: "r32-pkg",
					package_version: "1.0.0",
					package_registry: "https://reg.invalid/pkg",
				},
			},
		}),
		release: {
			publish: async () => ({ id: "r32-pkg@1.0.0", integrity: "   " }),
			provePublish: async (publicationId) => ({ publicationId, integrity: "sha512-ok" }),
		},
		candidateUntrackedPaths: [],
		attributedPaths: [],
	});
	expect(blankReported.publish?.state).toBe("failed");
	expect(blankReported.publish?.state === "failed" ? blankReported.publish.error : "").toBe(
		"publish_integrity_mismatch",
	);

	const directBlank = await executeDelivery({
		charter: compileExecutionCharter({
			objectiveId: "r31-direct-blank",
			initialGrants: {
				release: {
					package_publish: true,
					package_name: "r31-pkg",
					package_version: "1.0.0",
					package_registry: "https://reg.invalid/pkg",
				},
			},
		}),
		release: {
			publish: async () => ({ id: "r31-pkg@1.0.0", integrity: "sha512-ok" }),
			provePublish: async (publicationId) => ({ publicationId, integrity: "sha512-ok" }),
		},
		candidateUntrackedPaths: [],
		attributedPaths: [],
		expectedArtifactDigest: "   ",
	});
	expect(directBlank.publish?.state).toBe("failed");
	expect(directBlank.publish?.state === "failed" ? directBlank.publish.error : "").toBe("publish_integrity_mismatch");
});

it("preserves sanitized target and expected vs observed IDs for push mismatch and TagPushProofError (R28 #9)", async () => {
	const rawEndpoint = ["https://", "u", ":", "p", "@git.invalid/org/repo.git?tok=1"].join("");
	const cleanEndpoint = "https://git.invalid/org/repo.git";
	const { input, git, local } = fixture(false);
	const expectedSha = local.head;
	const wrongSha = "d".repeat(40);
	const expectedObj = `tag-obj-${expectedSha}`;
	const wrongObj = "e".repeat(40);
	const tagCharter = compileExecutionCharter({
		objectiveId: "r29-tag-proof-err",
		initialGrants: { git: { tag_name: "v1", tag_push: true } },
		admission: {
			upstream: { ...upstream, endpoint: rawEndpoint },
			baselineDirty: false,
			detached: false,
		},
	});
	git.pushTag.mockRejectedValueOnce(
		new TagPushProofError("tag_push_object_mismatch", {
			remote: upstream.remote,
			endpoint: rawEndpoint,
			tag: "v1",
			expectedSha,
			expectedObjectSha: expectedObj,
			observedSha: wrongSha,
			observedObjectSha: wrongObj,
		}),
	);
	const res = await executeDelivery({ ...input, charter: tagCharter });
	expect(res.tag_push).toEqual({
		state: "failed",
		error: "tag_push_object_mismatch",
		detail: {
			remote: upstream.remote,
			endpoint: cleanEndpoint,
			tag: "v1",
			expectedSha,
			expectedObjectSha: expectedObj,
			observedSha: wrongSha,
			observedObjectSha: wrongObj,
		},
	});
});

it("GoalSessionController preserves recovery receipt when settleObjectiveTerminal refuses completion (R28 #9)", async () => {
	const at = "2026-11-26T00:00:00.000Z";
	const sha = "c".repeat(40);
	const cwd = process.cwd();
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(cwd), cwd);
	const orig = createGoalState({ goalId: "g-refuse", userGoal: "Deliver", now: at });
	let current = orig;
	appendGoalStateSnapshot(manager, orig);
	const objId = goalObjectiveId(orig.goalId);
	const receipt = { commit: { state: "proven" as const, detail: { sha } } };
	const objController = new ObjectiveExecutionController({
		runtime: { reconcileObjective: async () => emptyProjection(), getEvidenceRevision: () => 1 },
		completionProfile: "mechanical",
		executionCharter: compileExecutionCharter({ objectiveId: objId }),
	});
	vi.spyOn(objController, "runCycles").mockResolvedValue({
		status: "complete",
		goalCompletionKey: "stale-key",
		reasonCodes: ["completion_passed"],
		cycleCount: 1,
		deliveryBundle: {
			schema_version: "2.0",
			objective_id: objId,
			terminal_status: "complete",
			source_revision: sha,
			acceptance: {},
			verification: [],
			artifacts: [],
			limitations: [],
			side_effects: receipt,
		},
	});
	const emitWarning = vi.fn();
	const goalController = new GoalSessionController({
		getSessionManager: () => manager,
		getObjectiveExecutionController: () => objController,
		getExecutionLoopMode: () => "objective_primary",
		timers: SYSTEM_TIMER_SOURCE,
		getModel: () => undefined,
		runtimeFacts: () => ({}),
		waitForObjectiveWorkers: async () => undefined,
		getOwnerEvidence: () => {
			throw new Error("Unexpected owner evidence access");
		},
		synchronizeGoalState: (next) => {
			current = next;
		},
		scheduleGoalAutoContinueFromIdle: vi.fn(),
		prompt: async () => {},
		getForegroundSubmissionEpoch: () => 1,
		emitWarning,
	});
	const result = await goalController.continueOnce({ maxStallTurns: 3 });
	expect(current.status).toBe("active");
	expect(emitWarning).toHaveBeenCalledTimes(1);
	expect(result.deliveryRecoveryGoalId).toBe("g-refuse");
	expect(result.deliveryRecoveryReceipt).toEqual(receipt);
});

it("GoalSessionController emits zero recovery warning on ordinary successful settlement with receipts (R30 #9)", async () => {
	const at = "2026-11-26T00:00:00.000Z";
	const sha = "a".repeat(40);
	const cwd = process.cwd();
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(cwd), cwd);
	const orig = createGoalState({ goalId: "g-ok", userGoal: "Deliver", now: at });
	let current = orig;
	appendGoalStateSnapshot(manager, orig);
	const objId = goalObjectiveId(orig.goalId);
	const receipt = { commit: { state: "proven" as const, detail: { sha } } };
	const objController = new ObjectiveExecutionController({
		runtime: { reconcileObjective: async () => emptyProjection(), getEvidenceRevision: () => 1 },
		completionProfile: "mechanical",
		executionCharter: compileExecutionCharter({ objectiveId: objId }),
	});
	vi.spyOn(objController, "runCycles").mockResolvedValue({
		status: "complete",
		goalCompletionKey: goalCompletionKey(orig),
		reasonCodes: ["completion_passed"],
		cycleCount: 1,
		deliveryBundle: {
			schema_version: "2.0",
			objective_id: objId,
			terminal_status: "complete",
			source_revision: sha,
			acceptance: {},
			verification: [],
			artifacts: [],
			limitations: [],
			side_effects: receipt,
		},
	});
	const emitWarning = vi.fn();
	const goalController = new GoalSessionController({
		getSessionManager: () => manager,
		getObjectiveExecutionController: () => objController,
		getExecutionLoopMode: () => "objective_primary",
		timers: SYSTEM_TIMER_SOURCE,
		getModel: () => undefined,
		runtimeFacts: () => ({}),
		waitForObjectiveWorkers: async () => undefined,
		completionSources: () => ({ requireVerifiedEvidenceForCompletion: () => false }),
		getOwnerEvidence: () => {
			throw new Error("Unexpected owner evidence access");
		},
		synchronizeGoalState: (next) => {
			current = next;
		},
		scheduleGoalAutoContinueFromIdle: vi.fn(),
		prompt: async () => {},
		getForegroundSubmissionEpoch: () => 1,
		emitWarning,
	});
	const result = await goalController.continueOnce({ maxStallTurns: 3 });
	expect(current.status).toBe("completed");
	expect(emitWarning).not.toHaveBeenCalled();
	expect(result.deliveryRecoveryReceipt).toBeUndefined();
});

it.each([
	["branch", "accepted"],
	["branch", "ls-remote-fail"],
	["branch", "nonzero-old-sha"],
	["tag", "accepted"],
	["tag", "ls-remote-fail"],
	["tag", "nonzero-empty-tag"],
] as const)(
	"reconciles %s push abort/disconnect with sanitized endpoint and expected IDs (%s) (R30 #9)",
	async (kind, remoteOutcome) => {
		const rawEndpoint = ["https://", "u", ":", "p", "@git.invalid/org/repo.git?tok=secret"].join("");
		const cleanEndpoint = "https://git.invalid/org/repo.git";
		const oldSha = "1".repeat(40);
		const isNormalNonzero = remoteOutcome === "nonzero-old-sha" || remoteOutcome === "nonzero-empty-tag";
		const cwd = mkdtempSync(join(tmpdir(), "pi-r30-push-"));
		const realExec = deliveryGitExecSeam.execCommand;
		try {
			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd,
					encoding: "utf8",
					env: withoutInheritedGitLocation(),
					stdio: ["ignore", "pipe", "pipe"],
				}).trim();
			git("init", "--quiet");
			git("config", "user.name", "Fixture");
			git("config", "user.email", "fixture@example.invalid");
			writeFileSync(join(cwd, "file.txt"), "hello\n");
			git("add", "file.txt");
			git("commit", "-m", "base");
			const head = git("rev-parse", "HEAD");
			const branchRef = git("symbolic-ref", "HEAD");
			const branch = branchRef.replace("refs/heads/", "");
			git("remote", "add", "origin", rawEndpoint);
			git("config", `branch.${branch}.remote`, "origin");
			git("config", `branch.${branch}.merge`, branchRef);
			git("tag", "-a", "-m", "v1", "v1", head);
			const tagObj = git("show-ref", "--verify", "--hash", "refs/tags/v1");
			const adapter = createRepoGitDelivery(cwd);
			const ac = new AbortController();
			vi.spyOn(deliveryGitExecSeam, "execCommand").mockImplementation(async (cmd, args, runCwd, opts) => {
				if (cmd === "git" && args[0] === "push") {
					if (!isNormalNonzero) ac.abort(new Error("socket_disconnect"));
					return {
						stdout: "",
						stderr: `${isNormalNonzero ? "remote error" : "aborted"} ${rawEndpoint}`,
						code: isNormalNonzero ? 128 : 1,
						killed: !isNormalNonzero,
						stdoutTruncated: false,
						stderrTruncated: false,
					};
				}
				if (cmd === "git" && args[0] === "ls-remote") {
					expect(opts?.signal?.aborted).toBe(false);
					if (remoteOutcome === "ls-remote-fail") {
						return {
							stdout: "",
							stderr: `timeout ${rawEndpoint}`,
							code: 128,
							killed: true,
							stdoutTruncated: false,
							stderrTruncated: false,
						};
					}
					if (remoteOutcome === "nonzero-old-sha") {
						return {
							stdout: `${oldSha}\t${branchRef}\n`,
							stderr: "",
							code: 0,
							killed: false,
							stdoutTruncated: false,
							stderrTruncated: false,
						};
					}
					if (remoteOutcome === "nonzero-empty-tag") {
						return {
							stdout: "",
							stderr: "",
							code: 0,
							killed: false,
							stdoutTruncated: false,
							stderrTruncated: false,
						};
					}
					return {
						stdout:
							kind === "branch"
								? `${head}\t${branchRef}\n`
								: `${tagObj}\trefs/tags/v1\n${head}\trefs/tags/v1^{}\n`,
						stderr: "",
						code: 0,
						killed: false,
						stdoutTruncated: false,
						stderrTruncated: false,
					};
				}
				return realExec(cmd, args, runCwd, opts);
			});
			if (kind === "branch") {
				const err = await adapter
					.push({ remote: "origin", ref: branchRef, endpoint: rawEndpoint, expectedSha: head }, ac.signal)
					.catch((e: unknown) => e);
				expect(err).toBeInstanceOf(PushProofError);
				const proofErr = err as PushProofError;
				expect(proofErr.endpoint).toBe(cleanEndpoint);
				expect(proofErr.expectedSha).toBe(head);
				if (remoteOutcome === "accepted") {
					expect(proofErr.observedSha).toBe(head);
					expect(proofErr.publicationIndeterminate).toBeUndefined();
				} else {
					expect(proofErr.publicationIndeterminate).toBe(true);
					if (remoteOutcome === "nonzero-old-sha") {
						expect(proofErr.observedSha).toBe(oldSha);
						const execRes = await executeDelivery({
							charter: compileExecutionCharter({
								objectiveId: "r31-indet-branch",
								initialGrants: { git: { push: true } },
								admission: {
									upstream: { remote: "origin", ref: branchRef, endpoint: rawEndpoint },
									baselineDirty: false,
									detached: false,
								},
							}),
							git: {
								push: async () => {
									throw proofErr;
								},
								proveDelivery: async () => ({
									head,
									parent: "",
									tree: "",
									attributableResidue: [],
								}),
							},
							candidateUntrackedPaths: [],
							attributedPaths: [],
							candidateRevision: head,
							worktreeClean: true,
						});
						expect(deliveryHasRecordedReceipt(execRes)).toBe(true);
						const warn = formatDeliveryRecoveryWarning("r31-indet-branch", execRes);
						expect(warn).toContain("publicationIndeterminate=true");
						expect(warn).toContain(cleanEndpoint);
					}
				}
			} else {
				const err = await adapter
					.pushTag(
						{
							remote: "origin",
							name: "v1",
							endpoint: rawEndpoint,
							expectedSha: head,
							expectedObjectSha: tagObj,
						},
						ac.signal,
					)
					.catch((e: unknown) => e);
				expect(err).toBeInstanceOf(TagPushProofError);
				const proofErr = err as TagPushProofError;
				expect(proofErr.endpoint).toBe(cleanEndpoint);
				expect(proofErr.expectedSha).toBe(head);
				expect(proofErr.expectedObjectSha).toBe(tagObj);
				if (remoteOutcome === "accepted") {
					expect(proofErr.observedSha).toBe(head);
					expect(proofErr.observedObjectSha).toBe(tagObj);
					expect(proofErr.publicationIndeterminate).toBeUndefined();
				} else {
					expect(proofErr.publicationIndeterminate).toBe(true);
					if (remoteOutcome === "nonzero-empty-tag") {
						expect(proofErr.observedSha).toBe("");
						const execRes = await executeDelivery({
							charter: compileExecutionCharter({
								objectiveId: "r31-indet-tag",
								initialGrants: { git: { tag_name: "v1", tag_push: true } },
								admission: {
									upstream: { remote: "origin", ref: branchRef, endpoint: rawEndpoint },
									baselineDirty: false,
									detached: false,
								},
							}),
							git: {
								tag: async () => ({ tag: "v1", targetSha: head, objectSha: tagObj }),
								proveTag: async () => ({ tag: "v1", commitSha: head, objectSha: tagObj }),
								pushTag: async () => {
									throw proofErr;
								},
							},
							candidateUntrackedPaths: [],
							attributedPaths: [],
							candidateRevision: head,
							worktreeClean: true,
						});
						expect(deliveryHasRecordedReceipt(execRes)).toBe(true);
						const warn = formatDeliveryRecoveryWarning("r31-indet-tag", execRes);
						expect(warn).toContain("publicationIndeterminate=true");
						expect(warn).toContain(cleanEndpoint);
					}
				}
			}
		} finally {
			vi.restoreAllMocks();
			rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
		}
	},
);

it("R33 #2 redacts multi-comma SCP credentials through error and failure projection without leaking prefixes", () => {
	const scp = (u: string, p: string, h: string) => [u, ":", p, "@", h].join("");
	const cases = [
		["https://one.invalid/pkg,", scp("user", "alpha,beta:gamma", "host:repo")].join(""),
		["//one.invalid/pkg,", scp("user", "alpha,beta:gamma", "host:repo")].join(""),
		scp("user", "alpha,beta,gamma:delta", "host:repo"),
		["port:80,", scp("user", "alpha,beta:gamma", "host:repo")].join(""),
	];
	for (const raw of cases) {
		const msg = ["push failed ", raw].join("");
		const cleaned = sanitizeDeliveryErrorText(msg);
		const projected = sanitizeDeliveryFailureText(new Error(msg));
		for (const out of [cleaned, projected]) {
			expect(out).not.toContain("alpha");
			expect(out).not.toContain("beta");
			expect(out).not.toContain("gamma");
			expect(out).not.toContain("delta");
			expect(out).toContain("host:repo");
		}
	}
	const schemeOut = sanitizeDeliveryEndpoint(cases[0]!);
	expect(schemeOut).toBe("https://one.invalid/pkg,host:repo");
	expect(schemeOut).not.toContain("alpha");
});

it("R33 #9 checks identity first and preserves receipts when publish or deploy getters throw", async () => {
	const pubCharter = compileExecutionCharter({
		objectiveId: "r33-publish-getter",
		initialGrants: { release: { package_publish: true, package_name: "demo-pkg", package_version: "1.0.0" } },
	});
	const throwingPubRes = await executeDelivery({
		charter: pubCharter,
		candidateUntrackedPaths: [],
		attributedPaths: [],
		release: {
			publish: async () =>
				({
					id: "pub-1",
					packageName: "demo-pkg",
					get registry(): string {
						throw new Error("reg_getter_boom");
					},
				}) as { id: string; packageName?: string; registry?: string },
			provePublish: async (publicationId) => ({ publicationId }),
		},
	});
	expect(throwingPubRes.publish).toMatchObject({
		state: "failed",
		error: "reg_getter_boom",
		detail: { publicationId: "pub-1", packageName: "demo-pkg" },
	});

	let mismatchGetterHit = false;
	const mismatchReceipt = provePublishReceipt({
		reportedId: "pub-1",
		reportedMetadata: { packageName: "demo-pkg" },
		observation: {
			publicationId: "pub-other",
			get registry(): string {
				mismatchGetterHit = true;
				throw new Error("should_not_run");
			},
		},
	});
	expect(mismatchGetterHit).toBe(false);
	expect(mismatchReceipt).toMatchObject({
		state: "failed",
		error: "publish_id_mismatch",
		detail: { publicationId: "pub-1", packageName: "demo-pkg" },
	});

	const matchingObsRes = await executeDelivery({
		charter: pubCharter,
		candidateUntrackedPaths: [],
		attributedPaths: [],
		release: {
			publish: async () => ({ id: "pub-2", packageName: "demo-pkg" }),
			provePublish: async (publicationId) => ({
				publicationId,
				get registry(): string {
					throw new Error("obs_reg_boom");
				},
			}),
		},
	});
	expect(matchingObsRes.publish).toMatchObject({
		state: "failed",
		error: "obs_reg_boom",
		detail: { publicationId: "pub-2", packageName: "demo-pkg" },
	});

	const deployCharter = compileExecutionCharter({
		objectiveId: "r33-deploy-getter",
		initialGrants: { release: { deploy_targets: ["staging", "prod"] } },
	});
	const deployRes = await executeDelivery({
		charter: deployCharter,
		candidateUntrackedPaths: [],
		attributedPaths: [],
		release: {
			deploy: async (target) => {
				if (target === "staging") return { id: "dep-1" };
				return {
					get id(): string {
						throw new Error("dep_id_boom");
					},
				} as { id: string };
			},
			proveDeploy: async (target) => ({ target, deploymentId: "dep-1" }),
		},
	});
	expect(deployRes.deploy).toEqual([
		{ state: "proven", detail: { target: "staging", deploymentId: "dep-1" } },
		{ state: "failed", error: "dep_id_boom", detail: { target: "prod" } },
	]);
});

it("R34 #2 redacts ? and # inside SCP/userinfo passwords and unseparated tails linearly", () => {
	const scp = (u: string, p: string, h: string) => [u, ":", p, "@", h].join("");
	const scheme = (proto: string, u: string, p: string, h: string) => [proto, u, ":", p, "@", h].join("");
	const sepCases = [
		["https://one.invalid/pkg,", scp("user", "alpha?beta:gamma", "host:repo")].join(""),
		["https://one.invalid/pkg,", scp("user", "alpha#beta:gamma", "host:repo")].join(""),
		["//one.invalid/pkg,", scp("user", "alpha?beta:gamma", "host:repo")].join(""),
		["//one.invalid/pkg,", scp("user", "alpha#beta:gamma", "host:repo")].join(""),
		scp("user", "alpha?beta:gamma", "host:repo"),
		scp("user", "alpha#beta:gamma", "host:repo"),
	];
	for (const raw of sepCases) {
		const msg = ["push failed ", raw].join("");
		for (const out of [
			sanitizeDeliveryEndpoint(raw),
			sanitizeDeliveryErrorText(msg, [raw]),
			sanitizeDeliveryErrorText(msg),
		]) {
			expect(out).not.toContain("alpha");
			expect(out).not.toContain("beta");
			expect(out).not.toContain("gamma");
			expect(out).toContain("host:repo");
		}
	}
	const unsepCases = [
		["https://one.invalid/pkg?", scp("user", "alpha?beta:gamma", "host:repo")].join(""),
		["https://one.invalid/pkg#", scp("user", "alpha#beta:gamma", "host:repo")].join(""),
		scheme("https://", "u", "alpha?beta:gamma", "one.invalid/pkg"),
		scheme("https://", "u", "1234?beta:gamma", "one.invalid/pkg"),
	];
	for (const raw of unsepCases) {
		const msg = ["push failed ", raw].join("");
		for (const out of [
			sanitizeDeliveryEndpoint(raw),
			sanitizeDeliveryErrorText(msg, [raw]),
			sanitizeDeliveryErrorText(msg),
		]) {
			expect(out).not.toContain("alpha");
			expect(out).not.toContain("beta");
			expect(out).not.toContain("gamma");
			expect(out).toContain("[REDACTED]");
		}
	}
	const longPairs = Array.from({ length: 500 }, (_, i) => `k${i}:v${i}`).join(",");
	const longRaw = [longPairs, ",", scp("user", "alpha,beta:gamma", "host:repo")].join("");
	const longOut = sanitizeDeliveryErrorText(["push failed ", longRaw].join(""));
	expect(longOut).not.toContain("alpha");
	expect(longOut).not.toContain("beta");
	expect(longOut).not.toContain("gamma");
	expect(longOut).toContain("host:repo");
	expect(
		sanitizeDeliveryRegistry(["https://one.invalid/pkg?", scp("user", "alpha?beta:gamma", "host:repo")].join("")),
	).toBe("");
	expect(sanitizeDeliveryRegistry(scheme("https://", "u", "1234?beta:gamma", "one.invalid/pkg"))).toBe("");
});

it("R34 #9 captures release and git methods once before dispatch, preserves receiver this, and fails cleanly on throwing getters", async () => {
	const onceOrThrow = <T>(fn: T, err: string) => {
		let reads = 0;
		return () => {
			if (++reads > 1) throw new Error(err);
			return fn;
		};
	};
	const relCharter = compileExecutionCharter({
		objectiveId: "r34-release-method-getters",
		initialGrants: {
			release: {
				package_publish: true,
				package_name: "demo-pkg",
				package_version: "1.0.0",
				deploy_targets: ["staging", "prod"],
			},
		},
	});
	const pubRead = onceOrThrow(async function (this: unknown) {
		expect((this as { label: string }).label).toBe("rel-ctx");
		return { id: "pub-r34", packageName: "demo-pkg", version: "1.0.0" };
	}, "publish_read2_boom");
	const provePubRead = onceOrThrow(async function (this: unknown, publicationId: string) {
		expect((this as { label: string }).label).toBe("rel-ctx");
		return { publicationId, packageName: "demo-pkg", version: "1.0.0" };
	}, "provePublish_read2_boom");
	const deployRead = onceOrThrow(async function (this: unknown, target: string) {
		expect((this as { label: string }).label).toBe("rel-ctx");
		return { id: `dep-${target}` };
	}, "deploy_read2_boom");
	const proveDeployRead = onceOrThrow(async function (this: unknown, target: string) {
		expect((this as { label: string }).label).toBe("rel-ctx");
		return { target, deploymentId: `dep-${target}` };
	}, "proveDeploy_read2_boom");
	const relObj = {
		label: "rel-ctx",
		get publish() {
			return pubRead();
		},
		get provePublish() {
			return provePubRead();
		},
		get deploy() {
			return deployRead();
		},
		get proveDeploy() {
			return proveDeployRead();
		},
	};
	const relRes = await executeDelivery({
		charter: relCharter,
		candidateUntrackedPaths: [],
		attributedPaths: [],
		release: relObj,
	});
	expect(relRes.publish).toMatchObject({ state: "proven", detail: { publicationId: "pub-r34" } });
	expect(relRes.deploy).toEqual([
		{ state: "proven", detail: { target: "staging", deploymentId: "dep-staging" } },
		{ state: "proven", detail: { target: "prod", deploymentId: "dep-prod" } },
	]);

	const gitCharter = compileExecutionCharter({
		objectiveId: "r34-git-method-getters",
		initialGrants: { git: { commit: true, push: true, tag_name: "v1", tag_push: true } },
		admission: { upstream, baselineDirty: false, detached: false },
	});
	const head = "committed-r34";
	const proveDeliveryRead = onceOrThrow(async function (this: unknown, { push }: DeliveryProofQuery) {
		expect((this as { label: string }).label).toBe("git-ctx");
		return {
			head,
			tree: "tree",
			parent: "reviewed",
			attributableResidue: [],
			push: push ? { ...upstream, observedSha: head } : undefined,
		};
	}, "proveDelivery_read2_boom");
	const proveTagRead = onceOrThrow(async function (this: unknown, tag: string) {
		expect((this as { label: string }).label).toBe("git-ctx");
		return { tag, commitSha: head, objectSha: `obj-${head}` };
	}, "proveTag_read2_boom");
	const pushTagRead = onceOrThrow(async function (this: unknown) {
		expect((this as { label: string }).label).toBe("git-ctx");
		return { remote: upstream.remote, tag: "v1", observedSha: head, observedObjectSha: `obj-${head}` };
	}, "pushTag_read2_boom");
	const gitObj = {
		label: "git-ctx",
		commit: async () => ({ sha: head }),
		push: async () => upstream,
		tag: async () => ({ tag: "v1", targetSha: head, objectSha: `obj-${head}` }),
		get proveDelivery() {
			return proveDeliveryRead();
		},
		get proveTag() {
			return proveTagRead();
		},
		get pushTag() {
			return pushTagRead();
		},
	};
	const gitRes = await executeDelivery({
		charter: gitCharter,
		git: gitObj,
		approvedCandidate: { parent: "reviewed", tree: "tree", digest: candidateTreeDigest("tree") },
		candidateRevision: "reviewed",
		candidateUntrackedPaths: [],
		attributedPaths: ["src/main.ts"],
		worktreeClean: false,
	});
	expect(gitRes.commit?.state).toBe("proven");
	expect(gitRes.tag?.state).toBe("proven");
	expect(gitRes.tag_push?.state).toBe("proven");
	expect(gitRes.push?.state).toBe("proven");

	const failPushTagRes = await executeDelivery({
		charter: gitCharter,
		git: {
			commit: async () => ({ sha: head }),
			push: async () => upstream,
			tag: async () => ({ tag: "v1", targetSha: head, objectSha: `obj-${head}` }),
			proveDelivery: async ({ push }: DeliveryProofQuery) => ({
				head,
				tree: "tree",
				parent: "reviewed",
				attributableResidue: [],
				push: push ? { ...upstream, observedSha: head } : undefined,
			}),
			proveTag: async (tag: string) => ({ tag, commitSha: head, objectSha: `obj-${head}` }),
			get pushTag(): never {
				throw new Error("push_tag_getter_boom");
			},
		},
		approvedCandidate: { parent: "reviewed", tree: "tree", digest: candidateTreeDigest("tree") },
		candidateRevision: "reviewed",
		candidateUntrackedPaths: [],
		attributedPaths: ["src/main.ts"],
		worktreeClean: false,
	});
	expect(failPushTagRes.commit).toMatchObject({ state: "proven", detail: { sha: head } });
	expect(failPushTagRes.tag).toMatchObject({ state: "proven", detail: { tag: "v1", objectSha: `obj-${head}` } });
	expect(failPushTagRes.tag_push).toEqual({ state: "failed", error: "push_tag_getter_boom" });
});

it("R35 #1 handles slash conjunctions, article-named destinations, and slash-ref destinations in negation scopes", () => {
	const compile = (prompt: string) =>
		compileExecutionCharter({
			objectiveId: "r35-neg",
			prompt,
			initialGrants: {
				git: { commit: true, push: true, create_tag: true },
				release: { deploy_targets: ["staging", "prod"] },
			},
		});
	for (const prompt of ["do not commit/push", "do not commit / push", "do not commit/push/deploy to staging"]) {
		const c = compile(prompt);
		expect(c.git.commit).toBe(false);
		expect(c.git.push).toBe(false);
	}
	const slashedDeploy = compile("do not commit/push/deploy");
	expect(slashedDeploy.release.deploy_targets).toEqual([]);
	const brokenDot = compile("do not commit./push");
	expect(brokenDot.git.commit).toBe(false);
	expect(brokenDot.git.push).toBe(true);
	for (const prompt of [
		"do not push to new or deploy to staging",
		"do not push to new/v1 or deploy to staging",
		"do not push origin/main or deploy to staging",
		"do not push to origin/release or deploy to staging",
		"do not push to release/v1 or deploy to staging",
		"do not push release/v1 or deploy to staging",
		"do not push to the release/v1 or deploy to staging",
		"do not push to origin release/v1 or deploy to staging",
		"do not push origin release/v1 or deploy to staging",
	]) {
		const c = compile(prompt);
		expect(c.git.push).toBe(false);
		expect(c.release.deploy_targets).toEqual(["prod"]);
	}
});

it("R35 #2 redacts scheme-relative query/hash creds, multi-@ SCP runs, comma-list https:// URLs, and deep nesting while preserving ports", () => {
	const scp = (u: string, p: string, h: string) => [u, ":", p, "@", h].join("");
	const scheme = (proto: string, u: string, p: string, h: string) => [proto, u, ":", p, "@", h].join("");

	const relQ = ["//one.invalid/pkg?", scp("user", "alpha?beta:gamma", "host:repo")].join("");
	const relH = ["//one.invalid/pkg#", scp("user", "alpha#beta:gamma", "host:repo")].join("");
	for (const raw of [relQ, relH]) {
		const msg = ["push failed ", raw].join("");
		expect(sanitizeDeliveryEndpoint(raw)).toBe("//one.invalid/pkg[REDACTED]");
		expect(sanitizeDeliveryErrorText(msg, [raw])).toBe("push failed //one.invalid/pkg[REDACTED]");
		expect(sanitizeDeliveryErrorText(msg)).toBe("push failed [REDACTED]");
		expect(sanitizeDeliveryRegistry(raw)).toBe("");
		for (const out of [
			sanitizeDeliveryEndpoint(raw),
			sanitizeDeliveryErrorText(msg, [raw]),
			sanitizeDeliveryErrorText(msg),
		]) {
			expect(out).not.toContain("alpha");
			expect(out).not.toContain("beta");
			expect(out).not.toContain("gamma");
		}
	}

	const multiAtScp = scp("user", "alpha@beta:gamma", "host:repo");
	const multiAtMsg = ["push failed ", multiAtScp].join("");
	expect(sanitizeDeliveryEndpoint(multiAtScp)).toBe("host:repo");
	expect(sanitizeDeliveryErrorText(multiAtMsg, [multiAtScp])).toBe("push failed host:repo");
	expect(sanitizeDeliveryErrorText(multiAtMsg)).toBe("push failed host:repo");
	expect(sanitizeDeliveryRegistry(multiAtScp)).toBe("");

	const multiAtDangling = scp("user", "alpha@beta:gamma", "host");
	const danglingMsg = ["push failed ", multiAtDangling].join("");
	expect(sanitizeDeliveryEndpoint(multiAtDangling)).toBe("[REDACTED]");
	expect(sanitizeDeliveryErrorText(danglingMsg, [multiAtDangling])).toBe("push failed [REDACTED]");
	expect(sanitizeDeliveryErrorText(danglingMsg)).toBe("push failed [REDACTED]");
	expect(sanitizeDeliveryRegistry(multiAtDangling)).toBe("");

	const relPort = scheme("//", "user", "alpha,beta:gamma", "reg.invalid:8443/pkg");
	const relPortMsg = ["push failed ", relPort].join("");
	expect(sanitizeDeliveryEndpoint(relPort)).toBe("//reg.invalid:8443/pkg");
	expect(sanitizeDeliveryErrorText(relPortMsg, [relPort])).toBe("push failed //reg.invalid:8443/pkg");
	expect(sanitizeDeliveryErrorText(relPortMsg)).toBe("push failed //reg.invalid:8443/pkg");
	expect(sanitizeDeliveryRegistry(relPort)).toBe("//reg.invalid:8443/pkg");

	const longPairs = Array.from({ length: 500 }, (_, i) => `k${i}:v${i}`).join(",");
	const longSchemeRaw = ["https://", longPairs, ",", scp("user", "alpha,beta:gamma", "host:repo")].join("");
	const longSchemeMsg = ["push failed ", longSchemeRaw].join("");
	expect(sanitizeDeliveryEndpoint(longSchemeRaw)).toBe("[REDACTED]");
	expect(sanitizeDeliveryErrorText(longSchemeMsg, [longSchemeRaw])).toBe("push failed [REDACTED]");
	expect(sanitizeDeliveryErrorText(longSchemeMsg)).toBe("push failed [REDACTED]");
	expect(sanitizeDeliveryRegistry(longSchemeRaw)).toBe("");
	const longSchemeValid = ["https://", longPairs, ",", scp("user", "alpha,beta:gamma", "host.invalid:8443/repo")].join(
		"",
	);
	const longValidMsg = ["push failed ", longSchemeValid].join("");
	expect(sanitizeDeliveryEndpoint(longSchemeValid)).toBe("https://host.invalid:8443/repo");
	expect(sanitizeDeliveryErrorText(longValidMsg, [longSchemeValid])).toBe(
		"push failed https://host.invalid:8443/repo",
	);
	expect(sanitizeDeliveryErrorText(longValidMsg)).toBe("push failed https://host.invalid:8443/repo");

	const deepNested = ["https://one.invalid/".repeat(12), scp("user", "alpha?beta:gamma", "host:repo")].join("");
	const deepMsg = ["push failed ", deepNested].join("");
	for (const out of [
		sanitizeDeliveryEndpoint(deepNested),
		sanitizeDeliveryErrorText(deepMsg, [deepNested]),
		sanitizeDeliveryErrorText(deepMsg),
	]) {
		expect(out).not.toContain("alpha");
		expect(out).not.toContain("beta");
		expect(out).not.toContain("gamma");
		expect(out).toContain("[REDACTED]");
	}
	expect(sanitizeDeliveryRegistry(deepNested)).toBe("");

	const deepPure = ["https://one.invalid/".repeat(12), scp("user", "alpha:beta", "host:repo")].join("");
	const deepPureMsg = ["push failed ", deepPure].join("");
	for (const out of [
		sanitizeDeliveryEndpoint(deepPure),
		sanitizeDeliveryErrorText(deepPureMsg, [deepPure]),
		sanitizeDeliveryErrorText(deepPureMsg),
	]) {
		expect(out).not.toContain("alpha");
		expect(out).not.toContain("beta");
		expect(out).toContain("[REDACTED]");
	}
	expect(sanitizeDeliveryRegistry(deepPure)).toBe("");
});

it("R35 #7 reads deploy and observe fields once in createRepoReleaseDelivery directly and via executeDelivery", async () => {
	const makeSingleRead = <T>(first: T, mode: "throw" | "mutate", second: T, err: string) => {
		let reads = 0;
		return {
			get count() {
				return reads;
			},
			read(): T {
				reads++;
				if (reads === 1) return first;
				if (mode === "throw") throw new Error(err);
				return second;
			},
		};
	};
	for (const mode of ["throw", "mutate"] as const) {
		const idG = makeSingleRead("dep-1", mode, "dep-2", "id_read2_boom");
		const depIdG = makeSingleRead("dep-1", mode, "dep-2", "depId_read2_boom");
		const revG = makeSingleRead("rev-1", mode, "rev-2", "rev_read2_boom");
		const digG = makeSingleRead("sha256:abc", mode, "sha256:def", "digest_read2_boom");
		const adapter = {
			id: `r35-${mode}`,
			targets: ["staging"],
			async deploy() {
				return {
					get id() {
						return idG.read();
					},
				};
			},
			async observe() {
				return {
					get deploymentId() {
						return depIdG.read();
					},
					get deployedRevision() {
						return revG.read();
					},
					get artifactDigest() {
						return digG.read();
					},
				};
			},
		};
		const rel = createRepoReleaseDelivery(tmpdir(), { adapters: [adapter] })!;
		expect(await rel.deploy!("staging")).toEqual({ id: "dep-1" });
		expect(await rel.proveDeploy!("staging")).toEqual({
			target: "staging",
			deploymentId: "dep-1",
			deployedRevision: "rev-1",
			artifactDigest: "sha256:abc",
		});
		expect([idG.count, depIdG.count, revG.count, digG.count]).toEqual([1, 1, 1, 1]);

		const idG2 = makeSingleRead("dep-x1", mode, "dep-x2", "id_read2_exec_boom");
		const depIdG2 = makeSingleRead("dep-x1", mode, "dep-x2", "depId_read2_exec_boom");
		const revG2 = makeSingleRead("rev-x1", mode, "rev-x2", "rev_read2_exec_boom");
		const digG2 = makeSingleRead("sha256:111", mode, "sha256:222", "digest_read2_exec_boom");
		const execAdapter = {
			id: `r35-exec-${mode}`,
			targets: ["staging"],
			async deploy() {
				return {
					get id() {
						return idG2.read();
					},
				};
			},
			async observe() {
				return {
					get deploymentId() {
						return depIdG2.read();
					},
					get deployedRevision() {
						return revG2.read();
					},
					get artifactDigest() {
						return digG2.read();
					},
				};
			},
		};
		const execRel = createRepoReleaseDelivery(tmpdir(), { adapters: [execAdapter] })!;
		const res = await executeDelivery({
			charter: compileExecutionCharter({
				objectiveId: `r35-exec-${mode}`,
				initialGrants: { release: { deploy_targets: ["staging"] } },
			}),
			candidateUntrackedPaths: [],
			attributedPaths: [],
			release: execRel,
			expectedDeployRevision: "rev-x1",
			expectedArtifactDigest: "sha256:111",
		});
		expect(res.deploy).toEqual([
			{
				state: "proven",
				detail: {
					target: "staging",
					deploymentId: "dep-x1",
				},
			},
		]);
		expect([idG2.count, depIdG2.count, revG2.count, digG2.count]).toEqual([1, 1, 1, 1]);
	}
});

it("R37 redacts whole SCP spans across query, fragment, commas and nested schemes", () => {
	const scp = (password: string, host = "host:repo", user = "user") => [user, ":", password, "@", host].join("");
	const nested = ["https://", "u", ":1234?", "beta:gamma", "@two.invalid/repo"].join("");
	const tails = [
		scp("alpha?beta:gamma"),
		scp("alpha#beta:gamma"),
		scp("alpha?gamma"),
		scp("alpha,beta?gamma"),
		scp("alpha,beta:gamma"),
		nested,
	];
	for (const repeat of [1, 2, 12]) {
		for (const prefix of ["https://one.invalid/", "//one.invalid/"]) {
			for (const tail of tails) {
				const raw = [prefix.repeat(repeat), tail].join("");
				const msg = ["push failed ", raw].join("");
				for (const output of [
					sanitizeDeliveryEndpoint(raw),
					sanitizeDeliveryErrorText(msg, [raw]),
					sanitizeDeliveryErrorText(msg),
					sanitizeDeliveryRegistry(raw),
				]) {
					for (const secret of ["alpha", "beta", "gamma", "1234"]) expect(output).not.toContain(secret);
				}
			}
		}
	}
	const embedded = scp("alpha::beta");
	expect(sanitizeDeliveryEndpoint(embedded)).toBe("host:repo");
	expect(sanitizeDeliveryErrorText(embedded, [embedded])).toBe("host:repo");
	expect(sanitizeDeliveryEndpoint(`helper::${embedded}`)).toBe("helper::host:repo");
	const ipv6 = scp("alpha", "[::1]:repo");
	expect(sanitizeDeliveryErrorText(ipv6)).toBe("[::1]:repo");
	expect(sanitizeDeliveryEndpoint(ipv6)).toBe("[::1]:repo");
	for (const zoneHost of ["[fe80::1%eth0]:repo", "[fe80::1%25eth0]:repo", "[fe80::1%25eth~0]:repo"]) {
		const zoned = scp("alpha", zoneHost);
		expect(sanitizeDeliveryErrorText(`push failed ${zoned}`)).toBe(`push failed ${zoneHost}`);
		expect(sanitizeDeliveryEndpoint(zoned)).toBe(zoneHost);
		expect(sanitizeDeliveryEndpoint(scp("alpha", zoneHost, "u"))).toBe(zoneHost);
	}
	const multi = scp("alpha@beta:gamma,delta:epsilon");
	for (const out of [
		sanitizeDeliveryEndpoint(multi),
		sanitizeDeliveryErrorText(multi, [multi]),
		sanitizeDeliveryErrorText(multi),
		sanitizeDeliveryRegistry(multi),
	]) {
		for (const secret of ["alpha", "beta", "gamma", "delta", "epsilon"]) expect(out).not.toContain(secret);
	}
	for (const prefix of ["https://one.invalid/pkg,", "//one.invalid/pkg,"]) {
		for (const password of ["alpha,beta:gamma", "alpha?beta:gamma"]) {
			const raw = prefix + scp(password);
			expect(sanitizeDeliveryErrorText(raw)).toBe(`${prefix}host:repo`);
			expect(sanitizeDeliveryEndpoint(raw)).toBe(`${prefix}host:repo`);
			expect(sanitizeDeliveryErrorText(raw, [raw])).toBe(`${prefix}host:repo`);
		}
	}
	const queryAuth = ["https://", "u", ":1234?", "beta,gamma:delta", "@host:repo"].join("");
	for (const out of [sanitizeDeliveryEndpoint(queryAuth), sanitizeDeliveryErrorText(queryAuth)]) {
		for (const secret of ["1234", "beta", "gamma", "delta"]) expect(out).not.toContain(secret);
	}
});

it("R37 scans repeated closing-bracket username candidates with bounded work", () => {
	const prefixText = `${"a".repeat(40_000)} 7.-`;
	const url = ["https://", "u", ":", "p", "@host.invalid/repo"].join("");
	expect(sanitizeDeliveryErrorText(prefixText + url)).toBe(`${prefixText}https://host.invalid/repo`);
	for (const prefix of ["https://", ""]) {
		const raw = [prefix, "a]".repeat(4000), "a", ":", "v", "@host:repo"].join("");
		const start = Date.now();
		for (const out of [
			sanitizeDeliveryEndpoint(raw),
			sanitizeDeliveryErrorText(raw, [raw]),
			sanitizeDeliveryErrorText(raw),
		]) {
			expect(out).not.toContain("a:v");
			expect(out).not.toContain("@");
		}
		expect(Date.now() - start).toBeLessThan(1000);
	}
});

it("R37 binds deployment and single-use proof to the selected adapter registration", async () => {
	const calls = new Map<string, [number, number]>();
	const adapter = (id: string, revision = "revision"): TrustedDeployAdapter => {
		const counts: [number, number] = [0, 0];
		calls.set(id, counts);
		return {
			id,
			targets: ["staging"],
			async deploy() {
				counts[0]++;
				return { id: "deployment" };
			},
			async observe() {
				counts[1]++;
				return { deploymentId: "deployment", deployedRevision: revision };
			},
		};
	};
	const a = adapter("A"),
		b = adapter("B");
	const mutable = [adapter("static")];
	const staticRelease = createRepoReleaseDelivery(tmpdir(), { adapters: mutable })!;
	const ambiguous = createRepoReleaseDelivery(tmpdir(), { adapters: [a, { ...a }] })!;
	await expect(ambiguous.deploy!("staging", "A")).rejects.toThrow("deploy_adapter_unavailable");
	expect(calls.get("A")).toEqual([0, 0]);
	mutable.push(b);
	await staticRelease.deploy!("staging");
	expect(await staticRelease.proveDeploy!("staging")).toMatchObject({ deploymentId: "deployment" });
	const registry = new TrustedDeployAdapterRegistry();
	registry.register(a);
	registry.register(b);
	const release = createRepoReleaseDelivery(tmpdir(), { adapters: registry })!;
	const charter = (adapterId?: string) =>
		compileExecutionCharter({
			objectiveId: "r37-bind",
			initialGrants: {
				release: {
					deploy_targets: ["staging"],
					...(adapterId === undefined ? {} : { deploy_adapters: [{ target: "staging", adapterId }] }),
				},
			},
		});
	const deliver = (adapterId?: string) =>
		executeDelivery({ charter: charter(adapterId), candidateUntrackedPaths: [], attributedPaths: [], release });
	expect((await deliver("B")).deploy).toEqual([
		{ state: "proven", detail: { target: "staging", deploymentId: "deployment" } },
	]);
	expect(calls.get("A")).toEqual([0, 0]);
	expect(calls.get("B")).toEqual([1, 1]);
	for (const id of ["C", undefined])
		expect((await deliver(id)).deploy).toMatchObject([{ state: "failed", error: "deploy_adapter_unavailable" }]);
	await expect(release.proveDeploy!("staging", "B")).rejects.toThrow("deploy_proof_unavailable");
	await release.deploy!("staging", "B");
	await expect(release.proveDeploy!("staging", "A")).rejects.toThrow("deploy_binding_invalid");
	await expect(release.proveDeploy!("staging", "B")).rejects.toThrow("deploy_proof_unavailable");
	await release.deploy!("staging", "B");
	const replacement = adapter("B");
	registry.register(replacement);
	await expect(release.proveDeploy!("staging", "B")).rejects.toThrow("deploy_binding_invalid");
	expect(calls.get("B")).toEqual([0, 0]);
	registry.register(adapter("B", ""));
	const emptyRevision = await executeDelivery({
		charter: charter("B"),
		candidateUntrackedPaths: [],
		attributedPaths: [],
		release,
		expectedDeployRevision: "revision",
	});
	expect(emptyRevision.deploy).toMatchObject([{ state: "failed", error: "deploy_revision_mismatch" }]);
});

it("R37 stale concurrent deployments cannot consume a newer binding", async () => {
	let finish: ((value: { id: string }) => void) | undefined;
	let first = true;
	const release = createRepoReleaseDelivery(tmpdir(), {
		adapters: [
			{
				id: "B",
				targets: ["staging"],
				deploy: async () => {
					if (!first) return { id: "new" };
					first = false;
					return new Promise<{ id: string }>((resolve) => {
						finish = resolve;
					});
				},
				observe: async () => ({ deploymentId: "new" }),
			},
		],
	})!;
	const old = release.deploy!("staging", "B");
	await release.deploy!("staging", "B");
	const rejected = expect(old).rejects.toThrow("deploy_binding_invalid");
	finish!({ id: "old" });
	await rejected;
	expect(await release.proveDeploy!("staging", "B")).toEqual({ target: "staging", deploymentId: "new" });
});

it("R37 releases package staging directories after pack or publish while retaining proof metadata", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-r37-package-"));
	try {
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "r37-fixture", version: "1.0.0" }));
		const fakeNpm = join(root, "fake-npm.mjs"),
			marker = join(root, "packed-dir");
		writeFileSync(
			fakeNpm,
			[
				'import { createHash } from "node:crypto";',
				'import { readFileSync, writeFileSync } from "node:fs";',
				'import { join } from "node:path";',
				'const args = process.argv.slice(2), mode = readFileSync("mode", "utf8");',
				'if (args[0] === "pack") {',
				'  const dir = args[args.indexOf("--pack-destination") + 1];',
				'  writeFileSync("packed-dir", dir);',
				'  if (mode === "pack-fail") process.exit(1);',
				'  writeFileSync(join(dir, "fixture.tgz"), "artifact");',
				'  process.stdout.write(JSON.stringify([{ filename: "fixture.tgz" }]));',
				'} else if (args[0] === "publish" && mode === "publish-fail") process.exit(1);',
				'else if (args[0] === "view") process.stdout.write(JSON.stringify({ shasum: createHash("sha1").update("artifact").digest("hex"), integrity: "sha512-" + createHash("sha512").update("artifact").digest("base64") }));',
			].join("\n"),
		);
		for (const mode of ["success", "pack-fail", "publish-fail", "discard"]) {
			writeFileSync(join(root, "mode"), mode);
			const release = createRepoReleaseDelivery(root, {
				packageIntent: { packageName: "r37-fixture", version: "1.0.0", registry: "https://registry.invalid" },
				npmCommand: [process.execPath, fakeNpm],
			})!;
			if (mode === "pack-fail") await expect(release.preparePublish!()).rejects.toThrow();
			else {
				const prepared = await release.preparePublish!();
				expect(existsSync(readFileSync(marker, "utf8"))).toBe(true);
				if (mode === "discard") {
					const original = readFileSync(marker, "utf8");
					prepared.discard!();
					expect(existsSync(original)).toBe(false);
					const retry = await release.preparePublish!();
					prepared.discard!();
					expect(existsSync(readFileSync(marker, "utf8"))).toBe(true);
					retry.discard!();
				} else if (mode === "publish-fail") await expect(release.publish!()).rejects.toThrow();
				else {
					await expect(release.preparePublish!()).rejects.toThrow("package_preparation_in_progress");
					const publishing = release.publish!();
					prepared.discard!();
					expect(existsSync(readFileSync(marker, "utf8"))).toBe(true);
					await expect(release.publish!()).rejects.toThrow("package_preparation_in_progress");
					expect(await publishing).toMatchObject({ id: prepared.id });
					prepared.discard!();
					await expect(release.publish!()).rejects.toThrow("package_artifact_unavailable");
					expect(await release.provePublish!(prepared.id)).toMatchObject({
						publicationId: prepared.id,
						integrity: prepared.integrity,
					});
				}
			}
			expect(existsSync(readFileSync(marker, "utf8"))).toBe(false);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
