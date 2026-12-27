import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { compileExecutionCharter } from "../src/core/autonomy/execution-charter.ts";
import { GoalSessionController } from "../src/core/goals/goal-session-controller.ts";
import { createGoalState } from "../src/core/goals/goal-state.ts";
import { appendGoalStateSnapshot } from "../src/core/goals/session-goal-state.ts";
import { ObjectiveExecutionInterruptedError } from "../src/core/objective-execution/current-objective-execution.ts";
import {
	type DeliveryExecutionInput,
	deliveryCandidateIdentityLost,
	deliveryHasRecordedReceipt,
	executeDelivery,
} from "../src/core/objective-execution/delivery-coordinator.ts";
import {
	type LocalGitDestinationIdentity,
	readPackageIdentity,
} from "../src/core/objective-execution/delivery-intent.ts";
import {
	CandidateChangedBeforeDispatch,
	CommitIndexSyncError,
	CommitPublicationIndeterminateError,
	candidateTreeDigest,
	createRepoGitDelivery,
	type DeliveryProofObservation,
	type DeliveryProofQuery,
	provePushReceipt,
} from "../src/core/objective-execution/delivery-proof.ts";
import { applyLocalCommitCharter } from "../src/core/objective-execution/local-commit-delivery.ts";
import { ObjectiveExecutionController } from "../src/core/objective-execution/objective-execution-controller.ts";
import { createRepoReleaseDelivery } from "../src/core/objective-execution/release-delivery.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import { goalObjectiveId } from "../src/core/orchestration/work-state-projection.ts";
import { withoutInheritedGitLocation } from "../src/core/util/exec.ts";
import { SYSTEM_TIMER_SOURCE } from "../src/core/util/timer-port.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

const upstream = { remote: "origin", ref: "refs/heads/main" };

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
	expect((await executeDelivery(input)).push).toEqual({ state: "failed", error: "push_sha_mismatch" });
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
	expect(result.publish).toEqual({ state: "failed", error: "publish_integrity_mismatch" });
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
			expect(approve).toHaveBeenCalledTimes(invalidate ? 2 : 4);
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

it("aborts before update-ref when admission fails on call 4 after bound commit", async () => {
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
			.mockImplementationOnce(() => {})
			.mockImplementation(() => {
				throw new Error("held-before-update-ref");
			});
		const result = await executeDelivery({
			charter: compileExecutionCharter({
				objectiveId: "local-call-4",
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
		expect(approve).toHaveBeenCalledTimes(4);
		expect(git("rev-parse", "HEAD")).toBe(approved.parent);
		expect(result.commit).toEqual({ state: "failed", error: "held-before-update-ref" });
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
	});
	expect(git.proveDelivery).toHaveBeenLastCalledWith({ candidateUntrackedPaths: [], push: expectedTarget }, undefined);
	expect("endpoint" in (git.proveDelivery.mock.calls[0]?.[0]?.push ?? {})).toBe(false);

	expect(
		provePushReceipt(
			{ ...expectedTarget, endpoint: goodEndpoint },
			{ ...local, push: { ...upstream, endpoint: evilEndpoint, observedSha: local.head } },
		),
	).toEqual({ state: "failed", error: "push_remote_mismatch" });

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
	expect(result.deliveryRecoveryReceipt?.commit).toEqual({
		state: "failed",
		error: "aborted_after_commit",
		detail: { sha },
	});
	expect(current.goalId).toBe("g-repl");
	expect(current.status).toBe("active");
	expect(commitTerminalCompletion).not.toHaveBeenCalled();
	expect(objController.getDeliveryRecoveryReceipt(objId)).toBeUndefined();
});

it("preserves tag detail and blocks retry when proveTag aborts after git.tag (R27 #5)", async () => {
	const { git } = fixture(false);
	const targetSha = "b".repeat(40);
	const objectSha = "c".repeat(40);
	const charter = compileExecutionCharter({
		objectiveId: "tag-only",
		initialGrants: { git: { create_tag: true, tag_name: "v1.0.0" } },
		admission: { upstream: null, baselineDirty: false, detached: false },
	});
	git.tag.mockResolvedValueOnce({ tag: "v1.0.0", targetSha, objectSha });
	git.proveTag.mockRejectedValueOnce(new ObjectiveExecutionInterruptedError("goal_changed"));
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
		error: "goal_changed",
		detail: { tag: "v1.0.0", targetSha, objectSha },
	});
	expect(deliveryHasRecordedReceipt(result)).toBe(true);
	expect(deliveryCandidateIdentityLost(result)).toBe(false);
});
