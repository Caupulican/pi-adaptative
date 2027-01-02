import "./setup-tool-catalog.ts";
import {
	closeSync,
	existsSync,
	linkSync,
	mkdtempSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { compileExecutionCharter, evaluateCharterAuthority } from "../src/core/autonomy/execution-charter.ts";
import { executeDelivery } from "../src/core/objective-execution/delivery-coordinator.ts";
import {
	acquireOwnedLockSync,
	installOwnedLockSync,
	lockReflogReadSeam,
	releaseOwnedLockSync,
	writeOwnedLockBytesSync,
} from "../src/core/objective-execution/delivery-lock-reflog.ts";
import { candidateTreeDigest } from "../src/core/objective-execution/delivery-proof.ts";
import {
	ObjectiveExecutionController,
	type ObjectiveExecutionControllerDeps,
} from "../src/core/objective-execution/objective-execution-controller.ts";
import {
	collectMatchingSettledAttempts,
	createFilePendingResponsibilityStore,
	dispatchObjectiveRoute,
	evaluateObligationSettlement,
	flushPendingResponsibilityObligations,
	isDurablyCancelledBeforeStart,
	PENDING_RESPONSIBILITY_MAX_BYTES,
	type PendingResponsibilityCheck,
	reconcileObligationIdentity,
	runPostMutationGuard,
} from "../src/core/objective-execution/objective-route-execution.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import { SessionProjectRules } from "../src/core/project-rules/session-project-rules.ts";

it("preserves Git grant references, denial keys and force-push precedence", () => {
	const allowed = compileExecutionCharter({
		objectiveId: "r45-git-grants",
		initialGrants: { git: { push: true, commit: true, create_tag: true, create_branch: true } },
	});
	const denied = compileExecutionCharter({ objectiveId: "r45-no-grants" });
	for (const [kind, key] of [
		["git_push", "push"],
		["git_commit", "commit"],
		["git_tag", "create_tag"],
		["git_branch", "create_branch"],
	] as const) {
		expect(evaluateCharterAuthority(allowed, { kind })).toEqual({ outcome: "allow", grantRef: `charter:git.${key}` });
		expect(evaluateCharterAuthority(denied, { kind })).toEqual({
			outcome: "deny",
			reason: `Git ${key} is not authorized in the execution charter`,
			missingAuthority: `git:${key}`,
		});
	}
	expect(evaluateCharterAuthority(allowed, { kind: "push", forcePushRequested: true })).toMatchObject({
		outcome: "deny",
		reason: "Git force push is not authorized in the execution charter",
		missingAuthority: "git:force_push",
	});
	expect(
		evaluateCharterAuthority(
			compileExecutionCharter({
				objectiveId: "r47-force-push",
				initialGrants: { git: { force_push: true } },
			}),
			{ kind: "git_force_push" },
		),
	).toEqual({ outcome: "allow", grantRef: "charter:git.force_push" });
	expect(evaluateCharterAuthority(denied, { kind: "package_install" })).toMatchObject({
		outcome: "deny",
		missingAuthority: "acquisition:package_installs",
	});
	expect(evaluateCharterAuthority(denied, { kind: "external:package_install" }, { package_installs: true })).toEqual({
		outcome: "allow",
		grantRef: "grant:acquisition.package_installs",
	});
	expect(
		evaluateCharterAuthority(denied, { kind: "package_install", networkRequested: true }, { package_installs: true }),
	).toMatchObject({ outcome: "deny", missingAuthority: "acquisition:network_downloads" });
	expect(evaluateCharterAuthority(denied, { kind: "external_network_download" }, { network_downloads: true })).toEqual(
		{ outcome: "allow", grantRef: "grant:acquisition.network_downloads" },
	);
	expect(evaluateCharterAuthority(denied, { kind: "external:shell_execution" }, { shell_execution: true })).toEqual({
		outcome: "allow",
		grantRef: "grant:acquisition.shell_execution",
	});
	expect(evaluateCharterAuthority(denied, { kind: "external:custom" })).toMatchObject({
		outcome: "deny",
		missingAuthority: "action:external:custom",
	});
});

it("requires the action's own authority alongside requested network access", () => {
	const charter = compileExecutionCharter({ objectiveId: "r47-network" });
	const network = { allowNetworkDownloads: true };
	for (const [kind, missingAuthority] of [
		["external:custom", "action:external:custom"],
		["git_unknown", "action:git_unknown"],
		["external_acquisition", "acquisition:package_installs"],
		["external:package_install", "acquisition:package_installs"],
		["external:shell_execution", "acquisition:shell_execution"],
	] as const) {
		expect(evaluateCharterAuthority(charter, { kind, networkRequested: true }, network)).toMatchObject({
			outcome: "deny",
			missingAuthority,
		});
	}
	const shell = { kind: "external_shell_execution", networkRequested: true };
	expect(evaluateCharterAuthority(charter, shell, { shell_execution: true })).toMatchObject({
		outcome: "deny",
		missingAuthority: "acquisition:network_downloads",
	});
	expect(evaluateCharterAuthority(charter, shell, { ...network, shell_execution: true })).toEqual({
		outcome: "allow",
		grantRef: "grant:acquisition.shell_execution",
	});
	expect(
		evaluateCharterAuthority(
			charter,
			{ kind: "external:acquisition", networkRequested: true },
			{ ...network, package_installs: true },
		),
	).toEqual({ outcome: "allow", grantRef: "grant:acquisition" });
	expect(evaluateCharterAuthority(charter, { kind: "read", networkRequested: true }, network)).toEqual({
		outcome: "allow",
		grantRef: "grant:acquisition.network_downloads",
	});
	const charterWithShell = compileExecutionCharter({
		objectiveId: "r47-network-mixed",
		initialGrants: { acquisition: { shell_execution: true } },
	});
	expect(evaluateCharterAuthority(charterWithShell, shell, network)).toEqual({
		outcome: "allow",
		grantRef: "grant:acquisition.shell_execution",
	});
});

it("requires a recognized action kind even when publication is authorized", () => {
	const charter = compileExecutionCharter({
		objectiveId: "r62-publish-effect",
		initialGrants: { release: { package_publish: true } },
	});
	for (const kind of ["git_unknown", "external:custom", "release_custom", "deploy_destroy", "publish_custom"]) {
		expect(evaluateCharterAuthority(charter, { kind, publishRequested: true })).toMatchObject({
			outcome: "deny",
			missingAuthority: `action:${kind}`,
		});
	}
	for (const kind of ["publish", "package_publish", "read"]) {
		expect(evaluateCharterAuthority(charter, { kind, publishRequested: true })).toEqual({
			outcome: "allow",
			grantRef: "charter:release.package_publish",
		});
	}
});

it("checks each requested effect, the declared action and its cost ceiling", () => {
	const charter = compileExecutionCharter({
		objectiveId: "r48-multiple-effects",
		maxCostUsd: 1,
		initialGrants: { git: { push: true }, release: { deploy_targets: ["staging"] } },
	});
	for (const [action, missingAuthority] of [
		[{ kind: "external:shell_execution", pushRequested: true }, "acquisition:shell_execution"],
		[{ kind: "external:custom", deployRequested: true }, "action:external:custom"],
		[{ kind: "git_commit", pushRequested: true }, "git:commit"],
		[{ kind: "git_push", publishRequested: true }, "release:package_publish"],
		[{ kind: "push", deployRequested: true, deployTarget: "production" }, "release:deploy:production"],
		[{ kind: "push", networkRequested: true }, "acquisition:network_downloads"],
		[{ kind: "push", costIncurred: 2 }, "budget:cost_ceiling"],
		[{ kind: "deploy_destroy" }, "action:deploy_destroy"],
		[{ kind: "deploy:production" }, "release:deploy:production"],
		[{ kind: "deploy:staging", deployTarget: "production" }, "release:deploy:production"],
	] as const) {
		expect(evaluateCharterAuthority(charter, action)).toMatchObject({ outcome: "deny", missingAuthority });
	}
	expect(evaluateCharterAuthority(charter, { kind: "deploy:staging" })).toEqual({
		outcome: "allow",
		grantRef: "charter:release.deploy",
	});
	expect(
		evaluateCharterAuthority(charter, {
			kind: "git_push",
			deployRequested: true,
			deployTarget: "staging",
			costIncurred: 1,
		}),
	).toEqual({
		outcome: "allow",
		grantRef: "charter:git.push",
	});
	expect(
		evaluateCharterAuthority(
			charter,
			{ kind: "external:shell_execution", pushRequested: true },
			{ shell_execution: true },
		),
	).toEqual({
		outcome: "allow",
		grantRef: "grant:acquisition.shell_execution",
	});
});

it("closes R29/R30/R31 tag directives, partial-write lock, and lock read/overwrite custody (5B-8a)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r29-delivery-5b8a-"));
	try {
		// #1: prompt tag directive masking, NBSP separator, and mixed structured/prompt tag handling with an admitted upstream.
		{
			const admission = {
				upstream: { remote: "origin", ref: "refs/heads/main" },
				baselineDirty: false,
				detached: false,
			};
			const tagNamedPush = compileExecutionCharter({
				objectiveId: "r29-tag-named-push",
				prompt: "create tag release/push",
				admission,
			});
			expect(tagNamedPush.git.push).toBe(false);
			expect(tagNamedPush.delivery.git.push).toBe(false);
			expect(tagNamedPush.delivery.git.tag).toMatchObject({ exact: true, name: "release/push", push: false });

			// Each reading sees a branch push in a different command. Neither command authorizes it.
			const directory = 'git -C "C:\\repo\\" push; publish " status';
			const tagsOnly = 'git.exe push -o "C:\\work\\" refs/tags/v1; note "unfinished words';
			for (const prompt of [
				`${directory}\n${tagsOnly}`,
				`${tagsOnly}\r\n${directory}`,
				`${directory}; ${tagsOnly}`,
				`${directory}\n${tagsOnly}\n`.repeat(64),
			]) {
				const mixed = compileExecutionCharter({ objectiveId: "r55-mixed-commands", prompt, admission });
				expect(mixed.git.push).toBe(false);
				expect(mixed.delivery.git.push).toBe(false);
				expect(mixed.release.package_publish).toBe(false);
				const allowed = compileExecutionCharter({
					objectiveId: "r55-shared-push",
					prompt: `${prompt}\ngit push origin main`,
					admission,
				});
				expect(allowed.delivery.git.push).toMatchObject({ exact: true, remote: "origin", ref: "refs/heads/main" });
			}
			// Only the text outside both tag destinations can authorize another action.
			const firstTag = 'create tag "v1\\"/commit"';
			const secondTag = 'create tag "v2\\"suffix" commit "x';
			for (const prompt of [firstTag, secondTag, `${firstTag}\n${secondTag}`, `${secondTag}\r\n${firstTag}`]) {
				const input = { objectiveId: "r62-shared-tag", prompt, admission };
				expect(compileExecutionCharter(input).git.commit).toBe(false);
				expect(compileExecutionCharter({ ...input, prompt: `${prompt}\ncommit` }).git.commit).toBe(true);
			}
			const splitTag = compileExecutionCharter({
				objectiveId: "r55-conflicting-tag",
				prompt: 'git.exe tag -m "C:\\work\\" v1; note "unfinished v2',
				admission,
			});
			expect(splitTag.delivery.git.tag).toBe(false);
			expect(splitTag.delivery.unresolved).toContainEqual({ action: "tag", error: "tag_name_required" });
			const keepTag = compileExecutionCharter({
				objectiveId: "r55-denied-tag-push",
				prompt: 'create and push tag v1.\ndo not git.exe -C "C:\\repo\\" push origin main; note:"check status',
				admission,
			});
			expect(keepTag.delivery.git.tag).toMatchObject({ exact: true, name: "v1", push: false });
			expect(keepTag.delivery.git.push).toBe(false);
			const scoped = compileExecutionCharter({
				objectiveId: "r55-intersection",
				prompt:
					'do not git commit -m "C:\\work\\" or deploy to staging or install or run tests or create a github release; note:"unfinished words',
				initialGrants: {
					release: { deploy_targets: ["staging", "production"], github_release: true },
					acquisition: { network_downloads: true, package_installs: true, shell_execution: true },
				},
			});
			expect(scoped.release).toMatchObject({ deploy_targets: ["production"], github_release: false });
			expect(scoped.acquisition).toEqual({
				network_downloads: false,
				package_installs: false,
				shell_execution: false,
			});
			expect(
				compileExecutionCharter({
					objectiveId: "r55-opt-not-deploy",
					prompt: "git push -o not deploy to staging",
				}).release.deploy_targets,
			).toEqual([]);
			expect(
				compileExecutionCharter({
					objectiveId: "r55-opt-not-fullauth",
					prompt: "full authorization, git push -o not full authorization",
				}).acquisition.shell_execution,
			).toBe(false);

			const quotedJoin = compileExecutionCharter({
				objectiveId: "r38-quoted-join",
				prompt: 'create tag "and/or"',
				admission,
			});
			expect(quotedJoin.delivery.git.tag).toMatchObject({ exact: true, name: "and/or", push: false });
			for (const name of ["to-v1", "onto.v1", "to/release"]) {
				const named = compileExecutionCharter({
					objectiveId: "r49-tag-prefix",
					prompt: `git push tag ${name} to origin`,
					admission,
				});
				expect(named.delivery.git.tag).toMatchObject({ exact: true, name, push: true });
				expect(named.git.push).toBe(false);
			}
			for (const command of ["/usr/bin/git", "git.exe", 'git -C "working directory"']) {
				const denied = compileExecutionCharter({
					objectiveId: "r49-qualified-tag-refusal",
					prompt: `tag v1, git pull origin foo:never ${command} tag v1`,
					admission,
				});
				expect(denied.git.create_tag).toBe(false);
			}
			expect(
				compileExecutionCharter({
					objectiveId: "r49-direct-slash-join",
					prompt: 'commit, but do not git push tag "v1"/commit',
				}).git.commit,
			).toBe(false);
			const taggedWithMsg = compileExecutionCharter({
				objectiveId: "r50-git-tag-flags",
				prompt: 'git tag -a v1 -m "publish and deploy to staging"',
				admission,
			});
			expect(taggedWithMsg.delivery.git.tag).toMatchObject({ exact: true, name: "v1", push: false });
			expect(taggedWithMsg.git.push).toBe(false);
			expect(taggedWithMsg.release).toMatchObject({ package_publish: false, deploy_targets: [] });
			for (const prompt of [
				"git tag -f v1 HEAD",
				"git tag -mhello v1",
				'git tag -am"build" v1',
				'git tag -m "" v1',
				'git tag -am "" v1 HEAD',
				'git tag -F "" v1',
				'git tag v1 -m ""',
				"(git tag v1 -m !)",
				"(git tag v1 -F ...)",
				"git tag -m done! v1",
				'git tag -m "done"! v1',
				'git tag -m"done"? v1',
				"git tag -m! v1",
				'git tag -m? -m "publish" v1',
				'git tag v1 --message=""',
				'git tag -m "C:\\work\\" -m \'a"b\' v1',
				'git tag --message="" v1',
				`git tag -m"''" v1 v2`,
				`git tag -m'""' v1 v2`,
				'git tag -m "C:\\work\\" and publish" v1',
				'git tag -m "C:\\work\\" -am"publish" v1',
				'git tag -m "C:\\work\\" -am" padded " -m "extra" v1',
				'git tag -m "C:\\work\\" -u"signer key" v1',
				'git tag -m "C:\\work\\"\u00a0-u"signer key" v1',
				'git tag -m "C:\\work\\" -F notes\u00a0v1',
				'git tag -m "C:\\work\\"\u00a0-m "D:\\notes\\" v1',
				'git tag -m "C:\\work\\" -m\u00a0"D:\\notes\\" v1',
				'git tag -m "C:\\work\\"\u00a0-m"D:\\notes\\" v1',
				'git tag -m "C:\\work\\" -m "D:\\notes\\" and publish" v1',
				"git tag -F notes v1",
				"git tag -m release\\ notes v1",
				"git tag --trailer Build=42 v1",
				"git tag v1 refs/heads/publish",
			]) {
				const tagged = compileExecutionCharter({ objectiveId: "r50-tag-option-values", prompt, admission });
				expect(tagged.delivery.git.tag).toMatchObject({ exact: true, name: "v1", push: false });
				expect(tagged.release.package_publish).toBe(false);
			}
			// Shell quote removal leaves -m"" as -m, so the next word supplies the message.
			for (const [prompt, name] of [
				['git tag -m"" v1 v2', "v2"],
				['git tag -am"" v1 HEAD', "HEAD"],
				["git tag -m'' message v2", "v2"],
				['git tag -F"" notes v2', "v2"],
			] as const) {
				const tagged = compileExecutionCharter({ objectiveId: "r51-tag-option-arity", prompt, admission });
				expect(tagged.delivery.git.tag).toMatchObject({ exact: true, name, push: false });
			}
			for (const prompt of ['git tag -m"" v1', 'git tag -F"" v1']) {
				const missing = compileExecutionCharter({ objectiveId: "r51-tag-missing-name", prompt, admission });
				expect(missing.git.create_tag).toBe(false);
				expect(missing.delivery.git.tag).toBe(false);
			}
			for (const prompt of [
				'git tag v1 -m""',
				"git tag v1 -F",
				"git tag v1 --message",
				"git tag v1 -u",
				"git tag v1 -F.",
				"git tag v1 --message.",
				"git tag v1 -u.",
				'git tag v1 -m"".',
				"git tag v1 -F...",
				"git tag v1 -F?!",
				"git tag v1 -F...   ",
				"git tag v1 -F. and commit",
				'git tag v1 -m"". Commit',
				"git tag v1 -F. Commit",
				"git tag v1 -m. Push",
				"git tag v1 -u. Run tests",
				"git tag v1 -F. git.exe commit",
				'git tag v1 -m"". Thanks',
				"git tag v1 -F. git.exe status",
				"git tag v1 -F. Thanks",
				"git tag v1 -m. Thanks",
				"git tag v1 -u. Thanks",
			]) {
				const missing = compileExecutionCharter({ objectiveId: "r56-tag-missing-value", prompt, admission });
				expect(missing.git.create_tag).toBe(false);
				expect(missing.delivery.git.tag).toBe(false);
				const denied = compileExecutionCharter({
					objectiveId: "r56-tag-missing-refusal",
					prompt: `create tag v1, but do not ${prompt}`,
					admission,
				});
				expect(denied.git.create_tag).toBe(false);
			}
			for (const prompt of [
				"(git tag v1 -F)",
				"(git tag v1 --message)",
				'(git tag v1 -m"")',
				"(git tag v1 -F.)",
				'(git tag v1 -m""?!)',
				"(git tag v1 --delete...)",
				'git tag v1 --delete.("note',
				'git tag v1 -F.("unfinished',
				'git tag v1 --verify.("note',
				'git tag v1 --list.("note',
				'git tag v1 --message.("note',
				'git tag v1 -m"".("note',
				"git tag v1 --verify.(never commit)",
				"git tag v1 -F.:never commit",
				"git tag v1 -F:never commit",
				"git tag v1 -F(never commit)",
				"git tag v1 -m :never commit",
				"git tag v1 --delete.",
				"(git tag v1 --delete)",
				"git tag v1 --delete...",
				"git tag v1 --verify.",
				"git tag v1 --list.",
				"git tag v1 --delete:never commit",
				"git tag v1 --delete(never commit)",
				"git tag v1 -m done! --delete",
				"git tag v1 --message=done! --verify",
				"git tag v1 -mdone! --list",
			]) {
				const blocked = compileExecutionCharter({ objectiveId: "r56-tag-trimmed-flag", prompt, admission });
				expect(blocked.git.create_tag).toBe(false);
				expect(blocked.delivery.git.tag).toBe(false);
				expect(blocked.git.commit).toBe(false);
			}
			for (const prompt of [
				"create tag v1 (do not git tag v1 -F)",
				"create tag v1 (do not git tag v1 --message)",
				'create tag v1 (do not git tag v1 -m"")',
				"create tag v1, but do not (git tag v1 -F)",
				"create tag v1, but do not (git tag v1 --message)",
				'create tag v1, but do not (git tag v1 -m"")',
				"create tag v1, but do not (git commit or (git tag v1))",
				"create tag v1, but do not (git commit, git tag v1).",
				"create tag v1, but do not (git commit, (git tag v1))",
				"create tag v1, but do not (git commit, git tag v1.)",
				"create tag v1, but do not (git commit, git tag v1 -F.)",
				"create tag v1, but do not (git commit, (git tag v1).)",
				"create tag v1(rc), but do not (git commit, git tag v1(rc))",
				"do not (git commit, push tag v1(rc))",
				"do not (git commit, push tag v1)!",
				"do not (git commit, push tag v1)?!",
				"do not (git commit, push tag v1(rc))/publish",
				"do not (git commit, push tag v1)/not-an-action",
				"do not (git commit, push tag v1)/git status",
				"create tag v1, but do not (git commit, create tag v1)/not-an-action",
				"[do not (git commit, push tag v1)]",
				"{do not (git commit, push tag v1)}",
				'"do not (git commit, push tag v1)"',
				"\"do not (git commit, push tag 'v1')\"",
				'do not (git commit, push tag "v1)/publish")',
			]) {
				const denied = compileExecutionCharter({ objectiveId: "r56-tag-paren-refusal", prompt, admission });
				expect(denied.git.create_tag).toBe(false);
				expect(denied.delivery.git.tag).toBe(false);
			}
			const deniedTagPush = compileExecutionCharter({
				objectiveId: "r58-tag-paren-push-deny",
				prompt: "push tag v1, but do not (git commit, push tag v1).",
				admission,
			});
			expect(deniedTagPush.git.commit).toBe(false);
			expect(deniedTagPush.delivery.git.tag).toMatchObject({ exact: true, name: "v1", push: false });
			for (const prompt of [
				"create tag v1, but do not (git commit, git tag v1); push",
				"create tag v1, but do not (git commit, git tag v1), push",
				"create tag v1, but do not (git commit, create tag v1): push",
				"create tag v1, but do not (git commit, create tag v1):push",
				"create tag v1, but do not (git commit, git tag v1): push",
			]) {
				const res = compileExecutionCharter({ objectiveId: "r58-tag-paren-push", prompt, admission });
				expect(res.git.create_tag).toBe(false);
				expect(res.delivery.git.tag).toBe(false);
				expect(res.git.push).toBe(true);
			}
			expect(
				compileExecutionCharter({
					objectiveId: "r59-tag-paren-colon-push",
					prompt: "push tag v1, but do not (git commit, push tag v1): deploy to staging",
					admission,
				}),
			).toMatchObject({
				git: { commit: false },
				delivery: { git: { tag: { exact: true, name: "v1", push: false } } },
				release: { deploy_targets: ["staging"] },
			});
			expect(
				compileExecutionCharter({ objectiveId: "r58-tag-double-paren", prompt: "((create tag v1))", admission })
					.delivery.git.tag,
			).toMatchObject({ exact: true, name: "v1", push: false });
			for (const [prompt, name, branchPush = false] of [
				["(create tag v1(rc))", "v1(rc)"],
				["(create tag v1(a)/b)", "v1(a)/b"],
				['(create tag "v1)/publish")', "v1)/publish"],
				["(create tag 'v1)/push')", "v1)/push"],
				['(create tag "v1)")', "v1)"],
				["((create tag v1(rc(1)))).", "v1(rc(1))"],
				["(create tag v1(rc))?!", "v1(rc)"],
				["(create tag v1): push", "v1", true],
				["create tag v1!", "v1!"],
				[`${"(".repeat(512)}create tag v1(rc)${")".repeat(512)}`, "v1(rc)"],
			] as const) {
				const tagged = compileExecutionCharter({ objectiveId: "r58-tag-parentheses", prompt, admission });
				expect(tagged.delivery.git.tag).toMatchObject({ exact: true, name, push: false });
				expect(tagged.git.push).toBe(branchPush);
				expect(tagged.release.package_publish).toBe(false);
			}
			for (const prompt of [
				'git tag v1 -m "C:\\work\\" -m and --delete "D:\\other\\"',
				'git tag v1 -m "C:\\work\\" --sort and -F "D:\\other\\"',
			]) {
				const inactive = compileExecutionCharter({ objectiveId: "r58-tag-opt-flag", prompt, admission });
				expect(inactive.git.create_tag).toBe(false);
				expect(inactive.delivery.git.tag).toBe(false);
			}
			expect(
				compileExecutionCharter({
					objectiveId: "r58-tag-two-path-conflict",
					prompt: 'git tag -m "C:\\work\\" v1 -m "D:\\other\\" v2',
					admission,
				}).delivery.git.tag,
			).toBe(false);
			expect(
				compileExecutionCharter({
					objectiveId: "r58-tag-two-path-ok",
					prompt: 'git tag -m "C:\\work\\" -m "D:\\other\\" v1',
					admission,
				}).delivery.git.tag,
			).toMatchObject({ exact: true, name: "v1", push: false });
			expect(
				compileExecutionCharter({ objectiveId: "r56-tag-msg-punct", prompt: 'git tag v1 -m"foo".', admission })
					.delivery.git.tag,
			).toMatchObject({ exact: true, name: "v1", push: false });
			const twoPathTag = compileExecutionCharter({
				objectiveId: "r56-tag-two-paths",
				prompt: 'git tag -m "C:\\work\\" and publish -m "D:\\other\\" v1',
				admission,
			});
			expect(twoPathTag.delivery.git.tag).toMatchObject({ exact: true, name: "v1", push: false });
			expect(twoPathTag.release.package_publish).toBe(false);
			for (const prompt of [
				'git push -o "C:\\work\\" and deploy to prod -o "D:\\other\\" origin refs/tags/v1',
				'git tag --sort and --format "deploy to prod"',
			]) {
				const noDeploy = compileExecutionCharter({ objectiveId: "r56-no-deploy", prompt, admission });
				expect(noDeploy.git.push).toBe(false);
				expect(noDeploy.git.create_tag).toBe(false);
				expect(noDeploy.release.deploy_targets).toEqual([]);
			}
			for (const prompt of [
				'git push "C:\\repo\\" refs/tags/v1 -o \'foo"bar\'',
				'git.exe push "C:\\repo\\" refs/tags/v1 -o \'foo"bar\'',
				'git push "C:\\repo\\" refs/tags/v1 -o `foo"bar`',
				'git push --repo="C:\\repo\\" refs/tags/v1 --push-option=\'foo"bar\'',
				'git.exe push "C:\\repo\\" refs/tags/no-release -o "D:\\other\\"',
				'git push "C:\\repo\\" refs/tags/and -o "D:\\other\\"',
				'git.exe push "C:\\repo\\" refs/tags/v1 -o and -o "D:\\other\\"',
				'git push "C:\\repo\\" refs/tags/v1 --push-option or -o "D:\\other\\"',
				'git.exe push "C:\\repo\\" refs/tags/v1 -o "build\\"',
				'git.exe push "C:\\repo\\" refs/tags/v1 -o "build\\" -o "ok"',
				'git push "C:\\repo\\" refs/tags/v1 -qo"build\\"',
				'git.exe push "C:\\repo\\" refs/tags/v1 -o "build\\" -o " ok"',
				'git push "C:\\repo\\" refs/tags/v1 -o "build\\" -o " ok"',
				'git.exe push "C:\\repo\\" refs/tags/v1 --push-option="build\\" -o " ok"',
				'git push -o "C:\\work\\" skip -o "D:\\other\\" origin refs/tags/v1',
				'git push -o "C:\\work\\" --all -o "D:\\other\\" origin refs/tags/v1',
				'git push -o "C:\\work\\" --no-tags -o "D:\\other\\" origin refs/tags/v1',
				'git push -o "C:\\work\\" skip -o "build\\" origin refs/tags/v1',
				'git push -o "C:\\work\\" -o -o and deploy to prod -o "D:\\other\\" origin refs/tags/v1',
				'git push origin refs/tags/v1 -o "build\\" -o " ok"',
				'git push origin refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git.exe push "C:\\repo\\" refs/tags/v1 -o "build\\" -o " ok\\"',
				'git push "C:\\repo\\" refs/tags/v1 --push-option="build\\" -o " ok\\"',
				'git push "C:\\repo\\" refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git.exe push "C:\\repo\\" refs/tags/v1 -o "build\\" and deploy to prod -o " ok"',
				'git push -q "C:\\repo\\" refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push --repo="C:\\repo\\" refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push --repo "C:\\repo\\" refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push -o! -o "publish" origin refs/tags/v1',
				"git push -o skip! origin refs/tags/v1",
				"git push -oskip! origin refs/tags/v1",
				"git push --push-option=skip! origin refs/tags/v1",
				'git push -o "foo"! origin refs/tags/v1',
				'git push "C:\\repo\\" v1:refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git.exe push "C:\\repo\\" v1:refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" v1:refs/tags/v1 -o "build\\" and push -o " ok"',
				'git push "C:\\repo\\" v1:refs/tags/v1 -o "build\\" and deploy to prod -o " ok"',
				'git push "C:\\repo\\" tag v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" "refs/tags/v1" -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" refs/tags/v1 refs/tags/v2 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" --tags -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" tag "v1" -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" "tag" "v1" -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" "--tags" -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" `refs/tags/v1` -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" --force refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" refs/tags/v1 -q -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" -q "v1:refs/tags/v1" --force -o "build\\" and publish -o " ok"',
				`git push "C:\\repo\\" ${'"refs/tags/v1" '.repeat(128)}-o "build\\" and publish -o " ok"`,
				'git push "C:\\repo\\" --set-upstream refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" --no-verify refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" --ipv4 refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" --force-with-lease=main refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" -d refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" refs/tags/v1 -o skip -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" refs/tags/v1 --push-option=skip -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" refs/tags/v1 -oskip -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" --tags -o "ok" refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" --set-upstream refs/tags/v1 -o "build\\" and push -o " ok"',
				'git push "C:\\repo\\" refs/tags/v1 -o skip -o "build\\" and deploy to prod -o " ok"',
				'git push "C:\\repo\\" --delete refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" --recurse-submodules=on-demand refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" "--force" refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" -o"skip" refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" --push-option="skip" refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" -o "skip" refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" --force-with-lease="main" refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" -q -o `skip` refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" refs/tags/v1 -o \'skip\' -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" refs/tags/v1 -o `skip` -o "build\\" and publish -o " ok"',
				`git push "C:\\repo\\" refs/tags/v1 ${"-ofoo ".repeat(128)}; note " unfinished`,
				`git push "C:\\repo\\" refs/tags/v1 ${"--push-option=x:refs/tags/v1 ".repeat(128)}; note " unfinished`,
				'git push "C:\\repo\\" refs/tags/v1 -o and -o "build\\" and push -o " ok"',
				'git push "C:\\repo\\" refs/tags/v1 -o and -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" refs/tags/v1 --push-option or -o "build\\" and deploy to prod -o " ok"',
				'git push "C:\\repo\\" refs/tags/v1 -o never -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" "--push-option=skip" refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" "--push-option=foo bar" refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" "-o" "skip" refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" "-oskip" refs/tags/v1 -o "build\\" and publish -o " ok"',
				`git push "C:\\repo\\" refs/tags/v1 ${'"--force" '.repeat(128)}; note " unfinished`,
				`git push "C:\\repo\\" refs/tags/v1 ${'"--push-option=x:refs/tags/v1" '.repeat(128)}; note " unfinished`,
				'git push "C:\\repo\\" "--push-option=don\'t" refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" "--push-option=C:\\temp" refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" "-oC:\\temp" refs/tags/v1 -o "build\\" and publish -o " ok"',
				'git push "C:\\repo\\" "-odon\'t" refs/tags/v1 -o "build\\" and publish -o " ok"',
				"git push -o foo. publish refs/tags/v1",
				'git push -o "foo". publish --force +refs/tags/v1',
				'git push -o "foo"! publish -- refs/tags/v1',
				'git push -o "foo"! publish "--push-option=don\'t" tag v1',
				'git push -o "foo"! publish "--push-option=C:\\temp" refs/tags/v1',
				'git push origin -o "foo"! "--push-option=don\'t" refs/tags/v1',
				'git push origin -o "foo"! "--push-option=C:\\temp" refs/tags/v1',
				'git push -o "foo"! publish \'-osay"hello"\' refs/tags/v1',
				`git push origin ${"-ofoo! ".repeat(128)}refs/tags/v1`,
				`git push origin ${'-o foo! "--force" '.repeat(128)}refs/tags/v1`,
				'git push -o "foo"! "C:\\repo\\" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" tag v1',
				'git push -o "foo"! "C:\\repo\\" -o "publish" refs/tags/v1',
				'git push -o "foo"! publish -o "C:\\temp\\" refs/tags/v1',
				'git push -o "foo"! publish "--push-option=C:\\temp\\" refs/tags/v1',
				`git push -o "foo"! publish ${'-o "a\\\\" '.repeat(128)}refs/tags/v1`,
				'git push -o "foo". publish --tags',
				"git push -o foo. publish --tags",
				'git push -o "foo". publish --force --tags',
				'git push -o "foo"! publish "--" refs/tags/v1',
				'git push origin -o "foo"! "--" refs/tags/v1',
				'git push origin refs/tags/v1 -o "foo". - Thanks',
				'git push origin refs/tags/v1 -o "foo". -- Thanks',
				'git push -o "foo"! publish -o "say \\"hello\\" now" refs/tags/v1',
				'git push -o "foo"! publish "--push-option=say \\"hello\\" now" refs/tags/v1',
				'git push -o "foo"! publish \'-osay"no thanks"\' refs/tags/v1',
				'git push -o "foo"! publish -o "C:\\temp\\" -o "say \\"hello\\" now" refs/tags/v1',
				'git push -o "foo"! publish -o "C:\\temp\\"hello\\" now" refs/tags/v1',
				'git push -o "foo"! publish "--push-option=C:\\temp\\"hello\\" now" refs/tags/v1',
				'git push "C:\\repo\\" \'-osay"no thanks"\' refs/tags/v1 -o "build\\" and publish -o " ok"',
				`git push origin refs/tags/v1 -o "foo"! ${'"a\\"a\\"a"'.repeat(64)} invalid`,
				'git push -o "foo"! publish -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! publish --push-option="build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "C:\\temp\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "C:\\temp\\" -o "publish" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "say \\"hello\\" now " -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" --push-option="say \\"hello\\" now " -o " ok" refs/tags/v1',
				`git push "C:\\repo\\" '-oa" no ${"(".repeat(128)}x #"' refs/tags/v1`,
				"git push origin refs/tags/v1 -o skip! /usr/bin/git difftool",
				"git push origin refs/tags/v1 -o skip! git.exe mergetool",
				'git push -o "foo"! "C:\\repo\\" -o "a \\" b " -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "say \\" hello \\" now " -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" --push-option="a \\" publish " -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o ",x" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o " ok " -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "C:\\temp\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -q -o " ok" refs/tags/v1',
				'git push -o "foo"! publish -o skip\\ ci refs/tags/v1',
				'git push -o "foo"! publish --push-option=skip\\ ci refs/tags/v1',
				'git push -o "foo"! publish -o say\\"hello\\" refs/tags/v1',
				'git push -o "foo"! my\\ repo refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -- refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" tag v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" --tags',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" -q now" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" -q now " -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "a \\" -o b" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "a \\" -o b " -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "a \\" -- " -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o skip\\ ci refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o skip\\ publish refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" --push-option=skip\\ publish refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o say\\"publish\\" refs/tags/v1',
				'git push -o "foo"! C:\\repo\\ -o skip\\ publish refs/tags/v1',
				'git push -o "foo"! C:\\repo\\ -o C:\\temp\\ refs/tags/v1',
				'git push -o "foo"! C:\\repo\\ -oC:\\temp\\ refs/tags/v1',
				'git push -o "foo"! publish -qoC:\\temp\\ refs/tags/v1',
				'git push -o "foo"! C:\\repo(rc)\\ refs/tags/v1',
				'git.exe push -o "foo"! C:\\repo(rc)\\ -o C:\\temp\\ refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" --tags " -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" refs/tags/v2 " -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "build\\" -o " ok " refs/tags/v1; note " unfinished',
				'git push -o "foo"! "C:\\repo\\" -o "publish" -o "build\\" -o " ok " refs/tags/v1; note " unfinished',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o " ok " refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o " ok " refs/tags/v1; note " unfinished',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o ",x" -o " ok " refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" --tags " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" refs/tags/v2 " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" tag v2 " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o ",x " refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "x;y " --tags',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "x;y " \'--tags\'',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "x;y " \'tag\' v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "x|y " -q tag v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" --tags now " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" refs/tags/v2 now " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" tag v2 now " -o "build\\" -o " ok" refs/tags/v1',
				"git push origin -ohttp://example.com\\ note refs/tags/v1",
				"git push origin -qohttps://example.com\\ publish refs/tags/v1",
				"git push origin -oftp://example.com\\ note refs/tags/v1",
				'git push -o "foo"! "C:\\repo\\" -o "publish" -o "build\\" -o " ok " refs/tags/v1; note " unfinished refs/tags/v2',
				'git push -o "foo"! "C:\\repo\\" -o "publish" -o "build\\" -o " ok " refs/tags/v1; note " unfinished --tags',
				'git push -o "foo"! "C:\\repo\\" -o "publish" -o "build\\" -o " ok " refs/tags/v1; note " unfinished tag v2',
				'git push -o "foo"! "C:\\repo\\" -o "publish" -o "build\\" -o " ok " refs/tags/v1; note " refs/tags/v2',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o " ok " refs/tags/v1; note " refs/tags/v2',
				'git push "C:\\repo\\" -o "publish" -o "build\\" -o " ok " -o "x;y " refs/tags/v1',
				'git push "C:\\repo\\" -o "build\\" -o " ok " -o "x; publish " refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "publish" -o "build\\" -o " ok " -o "x;y " refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "x;y " -o bar refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "x;y " -o skip\\ ci refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "x\\"y; z " refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" --tags -o " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" refs/tags/v2 --push-option " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" --tags tag " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" --tags -o " -o " ok" -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" --tags -o " -o " build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" refs/tags/v2 --push-option " -o " ok" -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" --tags tag " -o " ok" -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" --tags -o " -o " -q" -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" --tags -o " -o " --tags " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -o " -o " refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -o " -o " -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -o " -o " -q -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -o " -o " --force -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -o " x=" -o"x" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -o " -o " --push-option="x" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" --tags -o " -o " -o " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" --tags -o " -o " -o " -o " build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -o " -o " "-q" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -o " -o " --force "-q" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -o " ok" -o"x" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "publish" -o "build\\" -o " ok " refs/tags/v1; x\\" note " unfinished',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o " ok " refs/tags/v1; x\\" note " unfinished',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "x; y\\"z " refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "publish" -o "build\\" -o " x=" refs/tags/v1; note " refs/tags/v2',
				'git push -o "foo"! "C:\\repo\\" -o "publish" -o "build\\" -o " x --push-option=" refs/tags/v1; note " refs/tags/v2',
				'git push -o "foo"! "C:\\repo\\" -o "publish" -o "build\\" -o " x -o " refs/tags/v1; note " refs/tags/v2',
				'git push -o "foo"! "C:\\repo\\" -o "publish" -o "build\\" -o " -q x --push-option=" refs/tags/v1; note " refs/tags/v2',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " refs/tags/v2 -o "x;y " refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o skip\\ ci -q -o "x;y " refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -q --push-option="x; y\\"z " refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "publish" -o "build\\" -o " -o " refs/tags/v1; note " refs/tags/v2',
				'git push -o "foo"! "C:\\repo\\" -o "publish" -o "build\\" -o " -q -o " refs/tags/v1; note " refs/tags/v2',
				'git push -o "foo"! "C:\\repo\\" -o "publish" -o "build\\" -o " --force --push-option=" refs/tags/v1; note " refs/tags/v2',
				'git push -o "foo"! "C:\\repo\\" -o "publish" -o "build\\" -o " --all -o " refs/tags/v1; note " refs/tags/v2',
				'git push "C:\\repo\\" -o "publish" -o "build\\" -o " --all -o " refs/tags/v1; note " refs/tags/v2',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " "-o" skip -o "x;y " refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " "--push-option" skip -o "x;y " refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -o " -o " -o " ok" "refs/tags/v1"',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -o " -o " -o " ok" "tag" v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -o " -o " "refs/tags/v1"',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -o " -o " "--tags"',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -o " -o " -q "refs/tags/v1"',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "build\\" -o " -o " "-o ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" --tags -o " -o " -o " -o " -q" -o "build\\" -o " ok" refs/tags/v1',
				'git push "C:\\repo\\" -o "build\\" -o " ok " -o "x;y " -q tag v1',
				'git push "C:\\repo\\" -o "skip ci" -o "build\\" -o " ok " -o "x;y " --force tag v1',
				'git push "C:\\repo\\" -o "skip ci" -o "build\\" -o " ok " -o "x;y " --quiet tag v1',
				'git push "C:\\repo\\" -o "skip ci" -o "build\\" -o " ok " -o "x;y " --force-with-lease=main tag v1',
				'git push "C:\\repo\\" -o "skip ci" -o "build\\" -o " ok " -o "x;y " -o skip tag v1',
				'git push "C:\\repo\\" -o "skip ci" -o "build\\" -o " ok " -o "x;y " -o skip\\ ci tag v1',
				'git push "C:\\repo\\" -o "skip ci" -o "build\\" -o " ok " -o "x;y " --push-option=skip tag v1',
				'git push -o "foo"! /tmp/"my repo" refs/tags/v1',
				'git push -o "foo"! "my repo"/origin refs/tags/v1',
				'git push -o "foo"! my" repo" refs/tags/v1',
				'git push -o "foo"! publish -o foo(rc) refs/tags/v1',
				'git.exe push -o "foo"! publish -o foo(rc) refs/tags/v1',
				'git push -o "foo"! publish refs/tags/v1 -o "publish".',
				'git push -o "foo"! -- origin refs/tags/v1',
				'git push -o "foo"! -- -repo/path refs/tags/v1',
				'git push -o "foo"! publish refs/tags/"v1"',
				'git push -o "foo"! publish tag v"1"',
				'(git push -o "foo"! publish --tags)',
				`git push -o "foo"! origin ${"-o skip ".repeat(4096)}refs/tags/v1`,
				'git push -o "build\\" -o " ok " --force-with-lease=" x; publish " origin tag v1',
				'git push "C:\\repo\\" -o "skip ci" -o "build\\" -o " ok " --force-with-lease="x;y " tag v1',
				'git push "C:\\repo\\" -o "skip ci" -o "build\\" -o " ok " --signed="x;y " tag v1',
				'git push "C:\\repo\\" -o "skip ci" -o "build\\" -o " ok " --recurse-submodules="x;y " tag v1',
				'git push "C:\\repo\\" -o "skip ci" -o "build\\" -o " ok " "-ox;y " tag v1',
				'git push "C:\\repo\\" -o "skip ci" -o "build\\" -o " ok " "--push-option=x;y " tag v1',
				'git push -o "build\\" -o " ok " "-o x; publish " origin tag v1',
				'git push -o "build\\" -o "x; publish " origin refs/tags/v1',
				'git push -o "build\\" -o " ok " -o " x; publish " \'-o skip\' origin tag v1',
				'git push "C:\\repo\\" -o "skip ci" -o "build\\" -o " ok " -o "x;y " \'--force-with-lease=main\' tag v1',
				'git push -o "build\\" -o " ok " -o " x; publish " -o C:\\foo\\ origin tag v1',
				'git push "C:\\repo\\"\u00a0--tags\u00a0-o\u00a0"D:\\opt\\"',
				'git push "C:\\repo\\"\u00a0tag\u00a0v1\u00a0-o\u00a0"D:\\opt\\"',
				'git push -o "foo"!\u00a0origin refs/tags/v1',
				'git push -o "foo"! origin\u00a0refs/tags/v1',
				'git push -o "foo"! origin tag\u2003v1',
				'git push -o "build\\" -o " ok " -o " x; publish " -o a\'b\' origin tag v1',
				'git push -o "build\\" -o " ok " -o " x; publish " --no-tags refs/tags/v1',
				'git push -o "foo"! origin -o"" refs/tags/v1',
				'git push -o "foo"! publish -o"" refs/tags/v1',
				"git push -o \"foo\"! publish -o'' --tags",
				'git push -o "foo"! publish -o`` tag v1',
				'git push -o "foo"! origin -o. refs/tags/v1',
				'git push -o "foo"! publish -o! refs/tags/v1',
				'git push -o "foo"! publish -o. --tags',
				'git push -o "foo"! publish -qo! refs/tags/v1',
				'((git push -o "foo"! publish --tags))',
				'(git push -o "foo"! publish --tags.)',
				'git push -o "foo"! publish --tags(do not commit)',
				'git push -o "foo"! publish refs/tags/v1:do not commit',
				'git push -o "foo"! publish --no-tags refs/tags/v1',
				'git push -o "foo"! publish --no-tags --tags',
				'git push -o "foo"! publish --no-prune refs/tags/v1',
				'git push "C:\\repo\\" -o "skip ci" -o "build\\" -o " ok " -o "x;y " --no-tags tag v1',
				'git push -o "foo"! publish tag ""',
				'git push -o "foo"! publish tag "" refs/tags/v1',
				'git push -o "foo". publish tag v1 --tags',
				'git push -o "foo". publish tag v1 refs/tags/v2',
				'git push -o "foo"! publish tag -q v1',
				'git push -o "foo". publish tag --tags v1',
				'git push --tags -o "C:\\work\\" --no-tags -o "D:\\other\\" origin',
				'git push --tags "-o" "C:\\work\\" --no-tags -o "D:\\other\\" origin',
				'git.exe push --tags "--push-option" "C:\\work\\" --no-tags -o "D:\\other\\" origin',
				'git push --tags \'-qo\' "C:\\work\\" --no-tags -o "D:\\other\\" origin',
				'git push --tags `--push-option` "C:\\work\\" --no-tags -o "D:\\other\\" origin',
				'git push -o "foo". publish tag --tags -o "skip"! v1',
				'git push -o "foo"! publish tag -o "skip"! v1',
				'git push origin tag -o "skip"! v1',
				'git push -o "foo"! publish tag refs/tags/v1',
				'git push -o "foo". publish tag refs/tags/v1 refs/tags/v2',
				`git push -o "foo"! origin ${'-o "skip"! '.repeat(2000)}refs/tags/v1`,
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" --tags --force " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" refs/tags/v2 -q " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" --tags refs/tags/v2 " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" tag v2 --force " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" -o foo --tags " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" -o x -q " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" -o \'ok\' " -o "build\\" -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o "say \\" --tags; foo " -o "build\\" -o " ok" refs/tags/v1',
				"git push origin -os://example.com\\ publish refs/tags/v1",
				"git push origin --push-option=s://example.com\\ publish refs/tags/v1",
				"git push origin -o s://example.com\\ publish refs/tags/v1",
				'git push -o "foo"! "C:\\repo\\" -o "build\\" -o " ok " -o " ok" refs/tags/v1',
				'git push -o "foo"! "C:\\repo\\" -o "a \\" publish " -o " ok" refs/tags/v1; note " unfinished',
				'git push "-o" "build\\" -o "x; publish " origin refs/tags/v1',
				'git push -"o" "build\\" -o "x; publish " origin refs/tags/v1',
				'git push "-q"o "build\\" -o "x; publish " origin refs/tags/v1',
				'git push "--push-option=build\\" -o "x; publish " origin refs/tags/v1',
				'git push -o "build\\" -"o" " x; publish " origin refs/tags/v1',
				'git push -o "build\\" --"push-option" " x; publish " origin refs/tags/v1',
				'git push --tags "--push-option=C:\\work\\" --no-tags -o "D:\\other\\" origin',
				'git push --tags "-o=C:\\work\\" --no-tags -o "D:\\other\\" origin',
				'git push --tags "--receive-pack=C:\\work\\" --no-tags -o "D:\\other\\" origin',
				'git push --tags "--exec=C:\\work\\" --no-tags -o "D:\\other\\" origin',
				'git push --tags "--force-with-lease=C:\\work\\" --no-tags -o "D:\\other\\" origin',
				'git push --tags -"o" "C:\\work\\" --no-tags -o "D:\\other\\" origin',
				'git push --tags --"push-option" "C:\\work\\" --no-tags -o "D:\\other\\" origin',
				'git push --tags "-q"o "C:\\work\\" --no-tags -o "D:\\other\\" origin',
				'git push --tags \'\'-o "C:\\work\\" --no-tags -o "D:\\other\\" origin',
				'git push --tags -o --repo="C:\\work\\" --no-tags -o "D:\\other\\" origin',
				'git push --tags -o--repo="C:\\work\\" --no-tags -o "D:\\other\\" origin',
				'git push --tags -o "C:\\work\\" -f "D:\\other\\" origin',
				'git push --tags -o "C:\\work\\" -u "D:\\other\\" origin',
				'git push --tags -o "C:\\work\\" -m "D:\\other\\" origin',
				'git push --tags -o "C:\\work\\" --repo "D:\\other\\" origin',
				'git push --tags -o "C:\\work\\" --push-option= "D:\\other\\" origin',
				'git push --tags -o "C:\\work\\" "D:\\other\\" origin',
				'git push --tags "C:\\repo\\" "D:\\other\\"',
			]) {
				const onlyTag = compileExecutionCharter({ objectiveId: "r56-quoted-value", prompt, admission });
				expect(onlyTag.git.push).toBe(false);
				expect(onlyTag.delivery.git.push).toBe(false);
				expect(onlyTag.release.package_publish).toBe(false);
				expect(onlyTag.release.deploy_targets).toEqual([]);
			}
			for (const [prompt, expected] of [
				[
					'git push origin refs/tags/v1 -o "foo". Run tests',
					{ git: { push: false }, delivery: { git: { push: false } }, acquisition: { shell_execution: true } },
				],
				[
					'git push origin refs/tags/v1 -o "foo". Commit',
					{ git: { push: false, commit: true }, delivery: { git: { push: false } } },
				],
				[
					'git push origin refs/tags/v1 -o"foo". Commit',
					{ git: { push: false, commit: true }, delivery: { git: { push: false } } },
				],
				[
					'git push origin refs/tags/v1 --push-option="foo". Commit',
					{ git: { push: false, commit: true }, delivery: { git: { push: false } } },
				],
				[
					"git push origin refs/tags/v1 -o skip. Commit",
					{ git: { push: false, commit: true }, delivery: { git: { push: false } } },
				],
				[
					'git push origin refs/tags/v1 -o "foo". git.exe commit',
					{ git: { push: false, commit: true }, delivery: { git: { push: false } } },
				],
				[
					'git push origin refs/tags/v1 -o "foo". /usr/bin/git commit',
					{ git: { push: false, commit: true }, delivery: { git: { push: false } } },
				],
				[
					'git push origin refs/tags/v1 -o "foo". "git" commit',
					{ git: { push: false, commit: true }, delivery: { git: { push: false } } },
				],
				["git push origin refs/tags/v1 -u. Thanks", { git: { push: false }, delivery: { git: { push: false } } }],
				[
					"git push -o skip! publish refs/tags/v1",
					{ git: { push: false }, release: { package_publish: false }, delivery: { git: { push: false } } },
				],
				[
					"git push origin -o skip! tag v1",
					{ git: { push: false, create_tag: false }, delivery: { git: { push: false, tag: false } } },
				],
				[
					"git push -o skip! publish tag v1",
					{
						git: { push: false, create_tag: false },
						release: { package_publish: false },
						delivery: { git: { push: false, tag: false } },
					},
				],
				[
					'git push origin refs/tags/v1 -o "foo". Create tag v2',
					{
						git: { push: false, create_tag: true },
						delivery: { git: { push: false, tag: { exact: true, name: "v2", push: false } } },
					},
				],
				[
					"git push --repo=origin refs/tags/v1 -o skip. Create tag v2",
					{
						git: { push: false, create_tag: true },
						delivery: { git: { push: false, tag: { exact: true, name: "v2", push: false } } },
					},
				],
				[
					"git push origin refs/tags/v1 -o skip. Push tag v2",
					{
						git: { push: false },
						delivery: { git: { push: false, tag: { exact: true, name: "v2", push: true } } },
					},
				],
				[
					'git push -o "foo"! origin --force refs/tags/v1',
					{ git: { push: false, create_tag: false }, delivery: { git: { push: false, tag: false } } },
				],
				[
					'git push -o "foo"! "/tmp/my repo" refs/tags/v1',
					{ git: { push: false, create_tag: false }, delivery: { git: { push: false, tag: false } } },
				],
				[
					'git push -o "foo"! origin -o "skip" tag v1',
					{ git: { push: false, create_tag: false }, delivery: { git: { push: false, tag: false } } },
				],
				[
					"git push -o skip! git refs/tags/v1",
					{ git: { push: false, create_tag: false }, delivery: { git: { push: false, tag: false } } },
				],
				[
					'git push -o "foo"! publish --force tag v1',
					{
						git: { push: false, create_tag: false },
						delivery: { git: { push: false, tag: false } },
						release: { package_publish: false },
					},
				],
				[
					"do not (git commit, push tag v1)(never publish)",
					{
						git: { commit: false, create_tag: false },
						delivery: { git: { tag: false } },
						release: { package_publish: false },
					},
				],
				[
					'git push -o "foo"! publish -o and refs/tags/v1',
					{
						git: { push: false, create_tag: false },
						delivery: { git: { push: false, tag: false } },
						release: { package_publish: false },
					},
				],
				[
					'git push -o "foo"! origin -o never tag v1',
					{ git: { push: false, create_tag: false }, delivery: { git: { push: false, tag: false } } },
				],
				[
					'git push origin -o "foo"! "--force" refs/tags/v1',
					{ git: { push: false, create_tag: false }, delivery: { git: { push: false, tag: false } } },
				],
				[
					'git push origin -o "foo"! "-o" "bar" refs/tags/v1',
					{ git: { push: false, create_tag: false }, delivery: { git: { push: false, tag: false } } },
				],
				[
					'git push -o "foo"! "--force" origin refs/tags/v1',
					{ git: { push: false, create_tag: false }, delivery: { git: { push: false, tag: false } } },
				],
				[
					'git push -o "foo"! "--force" publish tag v1',
					{
						git: { push: false, create_tag: false },
						delivery: { git: { push: false, tag: false } },
						release: { package_publish: false },
					},
				],
				[
					'git push -o "foo"! -q -o "skip" origin --force refs/tags/v1',
					{ git: { push: false, create_tag: false }, delivery: { git: { push: false, tag: false } } },
				],
				[
					'git commit -m "done"! file.txt -m "publish"',
					{ git: { commit: true, push: false }, release: { package_publish: false, deploy_targets: [] } },
				],
				[
					'git commit -m"done"! src/app.ts -m "push"',
					{ git: { commit: true, push: false }, delivery: { git: { push: false } } },
				],
				[
					'git commit --message="done"! README.md -m "deploy to prod"',
					{ git: { commit: true }, release: { deploy_targets: [] } },
				],
				[
					'git commit -m "done"! test -m "push"',
					{ git: { commit: true, push: false }, acquisition: { shell_execution: false } },
				],
				[
					'git commit -m "done"! publish --message="deploy to prod"',
					{ git: { commit: true }, release: { package_publish: false, deploy_targets: [] } },
				],
				[
					'git commit -m "done". file.txt -m "publish"',
					{ git: { commit: true }, release: { package_publish: false } },
				],
				['git commit -m "done"! Now push', { git: { commit: true, push: true } }],
				['git commit -m "done"! now -m "push"', { git: { commit: true, push: false } }],
				['git commit -m "done"! Push', { git: { commit: true, push: true } }],
				['git commit -m "done". Publish', { git: { commit: true }, release: { package_publish: true } }],
				[
					'commit, but do not git tag "C:\\work\\"/commit',
					{ git: { commit: false, create_tag: false }, delivery: { git: { tag: false } } },
				],
				[
					'commit, but do not git push tag "C:\\work\\"/commit',
					{
						git: { commit: false, create_tag: false, push: false },
						delivery: { git: { tag: false, push: false } },
					},
				],
				[
					'push, create tag v1, but do not (git commit, create tag "v1\\")/never push',
					{
						git: { commit: false, create_tag: false, push: false },
						delivery: { git: { tag: false, push: false } },
					},
				],
				[
					'create tag v1, but do not (git commit, create tag "v1\\"): push',
					{
						git: { commit: false, create_tag: false, push: false },
						delivery: { git: { tag: false, push: false } },
					},
				],
				[
					'do not (git commit, push tag "v1\\")/publish',
					{
						git: { commit: false, create_tag: false },
						delivery: { git: { tag: false } },
						release: { package_publish: false },
					},
				],
				[
					'push, git push "C:\\repo\\" \'-o"; do not push #\' refs/tags/v1 -o "build\\" -o " ok"',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					'deploy to prod, git push "C:\\repo\\" \'-o"; do not deploy to prod #\' refs/tags/v1 -o "build\\" -o " ok"',
					{ git: { push: false }, release: { deploy_targets: [] } },
				],
				[
					'push, git push "C:\\repo\\" \'a"; do not push #\' refs/tags/v1',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					'push, git push "C:\\repo\\" \'a" do not push #\' refs/tags/v1',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					'git push -o "foo". commit --tags',
					{ git: { push: false, commit: false }, delivery: { git: { push: false } } },
				],
				[
					'git tag -m "done"! publish -m "deploy to prod"',
					{
						git: { create_tag: false },
						delivery: { git: { tag: false } },
						release: { package_publish: false, deploy_targets: [] },
					},
				],
				[
					'git tag -m "done". v1 -m "publish"',
					{
						delivery: { git: { tag: { exact: true, name: "v1", push: false } } },
						release: { package_publish: false },
					},
				],
				[
					'git commit -m "done"! publish "-m" "deploy to prod"',
					{ git: { commit: true }, release: { package_publish: false, deploy_targets: [] } },
				],
				[
					'git commit -m "done". file.txt "-m" "publish"',
					{ git: { commit: true }, release: { package_publish: false } },
				],
				[
					'git commit -m "done"! publish --MESSAGE "deploy to prod"',
					{ git: { commit: true }, release: { package_publish: false, deploy_targets: [] } },
				],
				[
					'git commit -m "done". "my file.txt" -m "publish"',
					{ git: { commit: true }, release: { package_publish: false } },
				],
				[
					'git commit -m "done"! publish --amend -m "deploy to prod"',
					{ git: { commit: true }, release: { package_publish: false, deploy_targets: [] } },
				],
				[
					'git commit -m "done". a.txt b.txt -m "publish"',
					{ git: { commit: true }, release: { package_publish: false } },
				],
				[
					'git push origin refs/tags/v1 -o "foo". Tag v2',
					{
						git: { push: false, create_tag: true },
						delivery: { git: { push: false, tag: { exact: true, name: "v2", push: false } } },
					},
				],
				[
					"git push origin refs/tags/v1 -o skip. Tag v2",
					{
						git: { push: false, create_tag: true },
						delivery: { git: { push: false, tag: { exact: true, name: "v2", push: false } } },
					},
				],
				[
					'git push -o "foo". Create tag v2',
					{
						git: { push: true, create_tag: true },
						delivery: { git: { tag: { exact: true, name: "v2", push: false } } },
					},
				],
				[
					'git push -o "foo". Push tag v2',
					{ git: { push: true }, delivery: { git: { tag: { exact: true, name: "v2", push: true } } } },
				],
				[
					"git push -o foo. origin refs/tags/v1",
					{ git: { push: false, create_tag: false }, delivery: { git: { push: false, tag: false } } },
				],
				[
					'git push origin -o "foo". refs/tags/v1',
					{ git: { push: false, create_tag: false }, delivery: { git: { push: false, tag: false } } },
				],
				[
					'git push origin refs/tags/v1 -o "foo". Thanks',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					'git push origin refs/tags/v1 -o"foo". Thanks',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					'git push origin refs/tags/v1 --push-option="foo". Thanks',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					'git push origin refs/tags/v1 -o "foo". Check CI',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					'git push origin refs/tags/v1 -o "foo". git.exe status',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					'git push origin refs/tags/v1 -o "foo". /usr/bin/git status',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					'git push origin refs/tags/v1 -o "foo". "git" status',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					"git push origin refs/tags/v1 -o skip. Thanks",
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					"git push origin refs/tags/v1 -o skip. git.exe status",
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					"push, create tag v1, but do not (git commit, create tag v1)/never push",
					{ git: { create_tag: false, push: false }, delivery: { git: { tag: false, push: false } } },
				],
				[
					"do not (git commit, push tag v1)/publish",
					{ git: { commit: false, create_tag: false }, release: { package_publish: false } },
				],
				[
					"do not (git commit, push tag v1)/git push",
					{
						git: { commit: false, create_tag: false, push: false },
						delivery: { git: { push: false, tag: false } },
					},
				],
				[
					'git commit -m "done". "a)b.txt" -m "publish"',
					{ git: { commit: true }, release: { package_publish: false } },
				],
				['git commit -m "done". "a|b.txt" -m "push"', { git: { commit: true, push: false } }],
				['git commit -m "done". -- publish', { git: { commit: true }, release: { package_publish: false } }],
				['git commit -m "done". "--" push', { git: { commit: true, push: false } }],
				[
					'git commit -m "done". Run tests --reporter=verbose',
					{ git: { commit: true }, acquisition: { shell_execution: true } },
				],
				['git commit -m "done". Push to origin --force-with-lease=main', { git: { commit: true, push: true } }],
				[
					'git commit -m "done". Run npm test -- --runInBand',
					{ git: { commit: true }, acquisition: { shell_execution: true } },
				],
				[
					'git tag -m "done". "a)b" -m "publish"',
					{
						delivery: { git: { tag: { exact: true, name: "a)b", push: false } } },
						release: { package_publish: false },
					},
				],
				[
					'push, git push "C:\\repo\\" \'a" do not push #"\' refs/tags/v1',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					'push, git push "C:\\repo\\" \'a"; do not push #"\' refs/tags/v1',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					'deploy to prod, git push "C:\\repo\\" \'-o"; do not deploy to prod #"\' refs/tags/v1',
					{ release: { deploy_targets: [] } },
				],
				["create tag \"v1\\\"a' , 'b push", { git: { push: true } }],
				["create tag \"v1\\\"a' and x 'b push", { git: { push: true } }],
				[
					'tag and push origin "v1\\"suffix" commit "x\ncreate tag v2',
					{ git: { commit: false }, delivery: { git: { tag: { exact: true, name: "v2", push: false } } } },
				],
				[
					'create tag v1, git push "C:\\repo\\" \'a" no tags #"\' refs/tags/v1',
					{ git: { create_tag: false }, delivery: { git: { tag: false } } },
				],
				[
					'create tag v1, git push "C:\\repo\\" \'a" no new tag #"\' refs/tags/v1',
					{ git: { create_tag: false }, delivery: { git: { tag: false } } },
				],
				[
					'create release, git push "C:\\repo\\" \'a" no new release #"\' refs/tags/v1',
					{ release: { github_release: false } },
				],
				[
					'create branch, git push "C:\\repo\\" \'a" no branches #"\' refs/tags/v1',
					{ git: { create_branch: false } },
				],
				[
					'full authorization, git push "C:\\repo\\" \'a" not full authorization #"\' refs/tags/v1',
					{ acquisition: { shell_execution: false, package_installs: false, network_downloads: false } },
				],
				[
					'push, git push "C:\\repo\\" \'a" do not /usr/bin/git push #"\' refs/tags/v1',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					'push, git push "C:\\repo\\" \'a" do not C:\\git.exe push #"\' refs/tags/v1',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					'git commit -m "done". file.txt --gpg-sign="publish"',
					{ git: { commit: true }, release: { package_publish: false } },
				],
				[
					'git commit -m "done". file.txt --gpg-sign="deploy to prod"',
					{ git: { commit: true }, release: { deploy_targets: [] } },
				],
				[
					'git commit -m "done". "git" -m "publish"',
					{ git: { commit: true }, release: { package_publish: false } },
				],
				['git commit -m "done". git -m "publish"', { git: { commit: true }, release: { package_publish: false } }],
				['git commit -m "done". git --message push', { git: { commit: true, push: false } }],
				['git commit -m "done". "git" --message push', { git: { commit: true, push: false } }],
				['git commit -m "done". git --file push', { git: { commit: true, push: false } }],
				['git commit -m "done". git --message=release push', { git: { commit: true, push: false } }],
				['git commit -m "done". "git" --file=notes push', { git: { commit: true, push: false } }],
				['git commit -m "done". git --gpg-sign=key push', { git: { commit: true, push: false } }],
				["git --message=publish", { release: { package_publish: false } }],
				["git --amend push", { git: { push: false }, delivery: { git: { push: false } } }],
				["do not git --amend push", { git: { push: false } }],
				["push, do not git --amend push", { git: { push: false } }],
				["push, do not git.exe --amend push origin main", { git: { push: false } }],
				["git --force commit", { git: { commit: false } }],
				["commit, do not git --force commit", { git: { commit: false } }],
				["git --amend branch", { git: { create_branch: false } }],
				["git --amend tag v1", { git: { create_tag: false }, delivery: { git: { tag: false } } }],
				[
					"create tag v1, but do not git --amend tag v1",
					{ git: { create_tag: false }, delivery: { git: { tag: false } } },
				],
				["create branch, do not git --amend branch", { git: { create_branch: false } }],
				["git --amend --message=publish", { release: { package_publish: false } }],
				["git --message=publish push", { git: { push: false }, release: { package_publish: false } }],
				["git --amend. Push", { git: { push: true } }],
				["git --amend push and commit", { git: { push: false, commit: true } }],
				["git --bare push origin main", { git: { push: true } }],
				[
					"push, git commit -FC:\\temp\\ do not push",
					{ git: { commit: true, push: false }, delivery: { git: { push: false } } },
				],
				[
					"push, git commit -mC:\\temp\\ never push",
					{ git: { commit: true, push: false }, delivery: { git: { push: false } } },
				],
				["push, git tag -FC:\\temp\\ never push", { git: { push: false }, delivery: { git: { push: false } } }],
				[
					"git tag -mC:\\temp\\ v1",
					{ git: { create_tag: true }, delivery: { git: { tag: { exact: true, name: "v1", push: false } } } },
				],
				['git -m "publish"', { release: { package_publish: false } }],
				["git -a push", { git: { push: false }, delivery: { git: { push: false } } }],
				["do not git -a push", { git: { push: false } }],
				["push, do not git -a push", { git: { push: false } }],
				["git -pa push", { git: { push: false } }],
				["git -vcommit", { git: { commit: false } }],
				["git -f commit", { git: { commit: false } }],
				["git -a tag v1", { git: { create_tag: false }, delivery: { git: { tag: false } } }],
				[
					"create tag v1, but do not git -a tag v1",
					{ git: { create_tag: false }, delivery: { git: { tag: false } } },
				],
				["create branch, do not git -a branch", { git: { create_branch: false } }],
				["git -a. Push", { git: { push: true } }],
				['push, do not git --message "hello" push', { git: { push: false } }],
				['push, do not git --amend --message "hello" push', { git: { push: false } }],
				["commit, do not git --file notes commit", { git: { commit: false } }],
				['commit, do not git -m "done" commit', { git: { commit: false } }],
				[
					'create tag v1, do not git --message "release" tag v1',
					{ git: { create_tag: false }, delivery: { git: { tag: false } } },
				],
				['create branch, do not git --message "feat" branch', { git: { create_branch: false } }],
				['commit, do not (git --message "hello" push, commit)', { git: { commit: false } }],
				['push, do not git --message "push" commit', { git: { push: true, commit: false } }],
				["git -4 push", { git: { push: false }, delivery: { git: { push: false } } }],
				["git -6 push", { git: { push: false } }],
				["push, do not git -4 push", { git: { push: false } }],
				["git -6. Push", { git: { push: true } }],
				["push, do not git --message and push", { git: { push: false } }],
				['git -m "done"! -m "publish"', { release: { package_publish: false } }],
				["push, do not git -m done! -m reason push", { git: { push: false } }],
				['push, do not git -m"hello" push', { git: { push: false } }],
				['commit, do not git -o"team" commit', { git: { commit: false } }],
				['push, do not git -m"push" commit', { git: { push: true, commit: false } }],
				["push, do not git --amend --git-dir repo push", { git: { push: false } }],
				["commit, do not git -a --work-tree repo commit", { git: { commit: false } }],
				["push, git -a --message do not push", { git: { push: false } }],
				["push, git commit -omC:\\temp\\ never push", { git: { commit: true, push: false } }],
				[
					"git tag -mhttp://example.com\\ note v1",
					{ git: { create_tag: true }, delivery: { git: { tag: { exact: true, name: "v1", push: false } } } },
				],
				[
					"git tag -amC:\\temp\\ v1",
					{ git: { create_tag: true }, delivery: { git: { tag: { exact: true, name: "v1", push: false } } } },
				],
				[
					"git tag -Ffoo://example.com\\ note v1",
					{ git: { create_tag: true }, delivery: { git: { tag: { exact: true, name: "v1", push: false } } } },
				],
				["push, do not git -u push", { git: { push: false } }],
				["push, do not git -uo skip push", { git: { push: false } }],
				['push, do not git -quo "team" push', { git: { push: false }, delivery: { git: { push: false } } }],
				[
					"create tag v1, but do not git -u alice tag v1",
					{ git: { create_tag: false }, delivery: { git: { tag: false } } },
				],
				[
					'create tag v1, but do not git -u "commit signer" tag v1',
					{ git: { create_tag: false }, delivery: { git: { tag: false } } },
				],
				[
					"create tag v1, do not git -u push-bot tag v1",
					{ git: { create_tag: false }, delivery: { git: { tag: false } } },
				],
				[
					"create tag v1, do not git -u no-reply@example.org tag v1",
					{ git: { create_tag: false }, delivery: { git: { tag: false } } },
				],
				['push, do not git -u "push"', { git: { push: false } }],
				[
					"create tag v1, but do not git --local-user alice tag v1",
					{ git: { create_tag: false }, delivery: { git: { tag: false } } },
				],
				[
					'create tag v1, do not git -au "signing user" -m "note" tag v1',
					{ git: { create_tag: false }, delivery: { git: { tag: false } } },
				],
				["git -u and push", { git: { push: true } }],
				[
					"create tag v1, do not git -u push[bot] tag v1",
					{ git: { create_tag: false }, delivery: { git: { tag: false } } },
				],
				[
					"create tag v1, do not git -u no[bot] tag v1",
					{ git: { create_tag: false }, delivery: { git: { tag: false } } },
				],
				[
					"create tag v1, do not git -u push(bot) tag v1",
					{ git: { create_tag: false }, delivery: { git: { tag: false } } },
				],
				["push, do not (git -u push)", { git: { push: false } }],
				['commit, do not git -u "no" commit', { git: { commit: false } }],
				['push, do not git -u "never" push', { git: { push: false } }],
				[
					'create tag v1, but do not git -u "and" tag v1',
					{ git: { create_tag: false }, delivery: { git: { tag: false } } },
				],
				[
					'create tag v1, but do not git -u "never" tag v1',
					{ git: { create_tag: false }, delivery: { git: { tag: false } } },
				],
				['push, do not git -u "do not" push', { git: { push: false } }],
				['git -u "and" and push', { git: { push: true } }],
				["push, do not git --amend -u push", { git: { push: false } }],
				["commit, do not git -u commit", { git: { commit: false } }],
				['push, do not git -u -m "x" push', { git: { push: false } }],
				["commit, do not (git -u push, commit)", { git: { commit: false } }],
				["git -6. Push -o skip", { git: { push: true } }],
				["git -a. Push -o skip", { git: { push: true } }],
				['git --amend. Commit -m "ok"', { git: { commit: true } }],
				["git --amend. Run tests -o report.json", { acquisition: { shell_execution: true } }],
				["git --amend. Deploy to prod --format json", { release: { deploy_targets: ["prod"] } }],
				['git -6. Now commit -m "ok"', { git: { commit: true } }],
				["git -6. Also push -o skip", { git: { push: true } }],
				[
					'git commit -m "done". Tag v1 -m "release"',
					{
						git: { commit: true, create_tag: true },
						delivery: { git: { tag: { exact: true, name: "v1", push: false } } },
					},
				],
				[
					'git commit -m "done". Also tag v1 -m "release"',
					{
						git: { commit: true, create_tag: true },
						delivery: { git: { tag: { exact: true, name: "v1", push: false } } },
					},
				],
				['git -m "done". file.txt -m "publish"', { release: { package_publish: false } }],
				[
					'git commit -m "done". README.md test src/app.ts -m "publish"',
					{ git: { commit: true }, acquisition: { shell_execution: false }, release: { package_publish: false } },
				],
				[
					'git -m "done". src/app.ts push -m "deploy to prod"',
					{ git: { push: false }, release: { deploy_targets: [] } },
				],
				["git --amend. Run src/app.ts -o report.json", { acquisition: { shell_execution: true } }],
				['git commit -m "done". README.md. Push to git --force-with-lease', { git: { commit: true, push: true } }],
				['git commit -m "done". README.md: Push to git --force-with-lease', { git: { commit: true, push: true } }],
				[
					'git commit -m "done". README.md: Tag v1 -m "release"',
					{
						git: { commit: true, create_tag: true },
						delivery: { git: { tag: { exact: true, name: "v1", push: false } } },
					},
				],
				["git --amend. a/b: Push -o skip", { git: { push: true } }],
				[
					'git push -o "foo". Publish -o "say \\" --tags "',
					{ git: { push: true }, release: { package_publish: true } },
				],
				[
					'git push -o "foo"! publish refs/tags/v1 and commit',
					{
						git: { push: false, commit: true },
						delivery: { git: { push: false } },
						release: { package_publish: false },
					},
				],
				[
					'git push -o "foo"! origin refs/tags/v1. Commit',
					{
						git: { push: false, commit: true },
						delivery: { git: { push: false } },
						release: { package_publish: false },
					},
				],
				[
					'git push -o "foo"! publish "refs/tags/v1". Commit',
					{
						git: { push: false, commit: true },
						delivery: { git: { push: false } },
						release: { package_publish: false },
					},
				],
				[
					'git push -o "foo"! publish --tags. Commit',
					{
						git: { push: false, commit: true },
						delivery: { git: { push: false } },
						release: { package_publish: false },
					},
				],
				[
					'git push -o "foo"! origin -o and tag v1 then commit',
					{
						git: { push: false, commit: true },
						delivery: { git: { push: false } },
						release: { package_publish: false },
					},
				],
				[
					'git push -o "foo"! publish refs/tags/v1 main',
					{ git: { push: true }, release: { package_publish: false } },
				],
				[
					'git push -o "foo"! "C:\\repo\\" refs/tags/v1 and run tests',
					{ git: { push: false }, delivery: { git: { push: false } }, acquisition: { shell_execution: true } },
				],
				[
					'git push -o "foo". Publish -o "say \\" --tags; still inside"',
					{ git: { push: true }, release: { package_publish: true } },
				],
				[
					'git push -o "foo". Publish -o "say \\" --tags and more "',
					{ git: { push: true }, release: { package_publish: true } },
				],
				['git push -o "foo"! origin -- --tags', { git: { push: true } }],
				['git push -o "foo". Publish -o refs/tags/v1', { git: { push: true }, release: { package_publish: true } }],
				[
					'git push -o "foo". Publish. refs/tags/v1 and commit',
					{ git: { push: true, commit: true }, release: { package_publish: true } },
				],
				[
					'git push -o "build\\" -o "x; publish " origin main',
					{ git: { push: true }, release: { package_publish: false } },
				],
				[
					'git push -o "foo"! publish -o"" refs/tags/v1 and commit',
					{
						git: { push: false, commit: true },
						delivery: { git: { push: false } },
						release: { package_publish: false },
					},
				],
				[
					'git push -o "foo". Publish --force. refs/tags/v1',
					{ git: { push: true }, release: { package_publish: true } },
				],
				[
					'git push -o "foo". Publish --repo. foo refs/tags/v1',
					{ git: { push: true }, release: { package_publish: true } },
				],
				[
					'git push -o "foo". Publish --tags.. Commit',
					{ git: { push: true, commit: true }, release: { package_publish: true } },
				],
				[
					'(git push -o "foo"! publish refs/tags/v1): commit',
					{
						git: { push: false, commit: true },
						delivery: { git: { push: false } },
						release: { package_publish: false },
					},
				],
				[
					'(git push -o "foo"! publish --tags): commit',
					{
						git: { push: false, commit: true },
						delivery: { git: { push: false } },
						release: { package_publish: false },
					},
				],
				[
					'git push -o "foo"! Tag v1',
					{
						git: { push: true, create_tag: true },
						delivery: { git: { tag: { exact: true, name: "v1", push: false } } },
					},
				],
				[
					'git push -o "foo"! Tag v1 and publish',
					{
						git: { push: true, create_tag: true },
						release: { package_publish: true },
						delivery: { git: { tag: { exact: true, name: "v1", push: false } } },
					},
				],
				['(git push -o "foo". Publish) refs/tags/v1', { git: { push: true }, release: { package_publish: true } }],
				[
					'(git push -o "foo". Publish -o bar) refs/tags/v1',
					{ git: { push: true }, release: { package_publish: true } },
				],
				[
					'(git push -o "foo". Publish --push-option=x) --tags',
					{ git: { push: true }, release: { package_publish: true } },
				],
				[
					'git push -o "foo". Publish -o (foo) refs/tags/v1',
					{ git: { push: true }, release: { package_publish: true } },
				],
				[
					'git push -o "foo". Publish(note refs/tags/v1',
					{ git: { push: true }, release: { package_publish: true } },
				],
				[
					'git push -o "foo"! publish -o never tag v1',
					{
						git: { push: false, create_tag: false },
						delivery: { git: { push: false, tag: false } },
						release: { package_publish: false },
					},
				],
				[
					'git push -o "foo"! Publish:never tag v1',
					{ git: { push: true, create_tag: false }, release: { package_publish: true } },
				],
				[
					'(git push -o "foo"! publish tag ) commit',
					{ git: { push: true, commit: true }, release: { package_publish: true } },
				],
				[
					'git push -o "foo"! publish -o "say". Tag v1',
					{
						git: { push: true, create_tag: true },
						release: { package_publish: true },
						delivery: { git: { tag: { exact: true, name: "v1", push: false } } },
					},
				],
				['git push -o "foo". Publish tag --tags', { git: { push: true }, release: { package_publish: true } }],
				[
					'git push --repo="origin"! tag v1',
					{ git: { push: false, create_tag: false }, delivery: { git: { push: false, tag: false } } },
				],
				[
					'git push --repo "origin"! tag v1',
					{ git: { push: false, create_tag: false }, delivery: { git: { push: false, tag: false } } },
				],
				[
					'git.exe push "--repo=origin"! tag v1 and commit',
					{
						git: { push: false, create_tag: false, commit: true },
						delivery: { git: { push: false, tag: false } },
					},
				],
				[
					"git push -o --repo=origin! Tag v1",
					{
						git: { push: true, create_tag: true },
						delivery: { git: { tag: { exact: true, name: "v1", push: false } } },
					},
				],
				[
					'git push origin -o "foo". Tag refs/tags/v1 and publish',
					{
						git: { push: true, create_tag: true },
						release: { package_publish: true },
						delivery: { git: { tag: { exact: true, name: "refs/tags/v1", push: false } } },
					},
				],
				[
					'git push origin refs/tags/v1 -o "foo". Tag refs/tags/v2',
					{
						git: { push: false, create_tag: true },
						delivery: { git: { push: false, tag: { exact: true, name: "refs/tags/v2", push: false } } },
					},
				],
				[
					'git push --tags "--repo" "C:\\repo\\" --no-tags -o "D:\\other\\"',
					{ git: { push: true, create_tag: false } },
				],
				[
					'git push -o "foo". publish tag --tags -o "skip". Commit',
					{ git: { push: true, commit: true }, release: { package_publish: true } },
				],
				[
					'git push -o "foo"! publish tag --tags -o "skip". Tag v1',
					{
						git: { push: true, create_tag: true },
						release: { package_publish: true },
						delivery: { git: { tag: false } },
					},
				],
				[
					'git push -o "foo"! publish tag --tags -o "skip". Publish',
					{ git: { push: true }, release: { package_publish: true } },
				],
				[
					'git push -o "foo"! publish tag -o "skip"! git commit',
					{ git: { push: true, commit: true }, release: { package_publish: true } },
				],
				[
					'git push -o "foo". publish tag --tags -o "skip"! git commit',
					{ git: { push: true, commit: true }, release: { package_publish: true } },
				],
				[
					'git push -o "foo"! publish tag -o "skip"! git tag v1',
					{
						git: { push: true, create_tag: true },
						release: { package_publish: true },
						delivery: { git: { tag: false } },
					},
				],
				[
					'git commit "-m" "build\\" -m "x; publish "',
					{ git: { commit: true }, release: { package_publish: false } },
				],
				[
					'git commit -m "build\\" -m " x; publish "',
					{ git: { commit: true }, release: { package_publish: false } },
				],
				['git tag "-m" "build\\" -m "x; push " v1', { git: { create_tag: false, push: false } }],
				['git tag -m "build\\" -m " x; push " v1', { git: { create_tag: true, push: false } }],
				[
					'git push --tags "-f" "C:\\repo\\" --no-tags -o "D:\\other\\"',
					{ git: { push: true, create_tag: false } },
				],
				[
					'git push --tags "-u" "C:\\repo\\" --no-tags -o "D:\\other\\"',
					{ git: { push: true, create_tag: false } },
				],
				[
					'git push --tags "-o=from" "C:\\repo\\" --no-tags -o "D:\\other\\"',
					{ git: { push: true, create_tag: false } },
				],
				[
					'git push --tags "--repo" "C:\\repo\\" --no-tags \'-o\' "D:\\other\\"',
					{ git: { push: true, create_tag: false } },
				],
				[
					'git push --tags "--repo" "C:\\repo\\" --no-tags `-o` "D:\\other\\"',
					{ git: { push: true, create_tag: false } },
				],
				[
					'git push --tags "--repo" "C:\\repo\\" --no-tags --receive-pack "D:\\other\\"',
					{ git: { push: true, create_tag: false } },
				],
				[
					'git push --tags "--repo" "C:\\repo\\" --no-tags --exec "D:\\other\\"',
					{ git: { push: true, create_tag: false } },
				],
				[
					'git push --tags --"repo"="C:\\repo\\" --no-tags -"o" "D:\\other\\"',
					{ git: { push: true, create_tag: false } },
				],
				[
					'git push --tags "--repo" "C:\\repo\\" --no-tags "-o" "D:\\other\\"',
					{ git: { push: true, create_tag: false } },
				],
				[
					'git push --tags "--repo" "C:\\repo\\" --no-tags "--push-option" "D:\\other\\"',
					{ git: { push: true, create_tag: false } },
				],
				[
					'git tag -F "C:\\work\\" -m "D:\\notes\\" and publish" v1',
					{
						delivery: { git: { tag: { exact: true, name: "v1", push: false } } },
						release: { package_publish: false },
					},
				],
				[
					'git tag -u "C:\\work\\" -m "D:\\notes\\" and publish" v1',
					{
						delivery: { git: { tag: { exact: true, name: "v1", push: false } } },
						release: { package_publish: false },
					},
				],
				["git push origin main\ngit -C foo\\\ndon't push", { git: { push: false } }],
				['git -C "C:\\repo\\" push -o "C:\\foo\\"x status', { git: { push: false } }],
				['git push origin main; git -C "C:\\repo\\" push x".don\'t push" status', { git: { push: false } }],
				['git commit -m ok; don\'t git -C "foo\\" commit -m "bar\\"', { git: { commit: false } }],
				['git commit -m ok; don\'t git -C "C:\\repo\\" commit -m"bar\\"', { git: { commit: false } }],
				['git tag v1; don\'t git -C "foo\\" tag -u "bar\\" v1', { git: { create_tag: false } }],
				["git push origin main; don't git -C .\\dir\\ push", { git: { push: false } }],
				['git push origin main; git commit -m "" foo\\ don\'t push', { git: { push: false } }],
				['git commit -m "C:\\foo\\" and push origin "main"', { git: { push: false } }],
				['git push origin -o"" -o "foo\\" main -o "bar\\" refs/tags/v1', { git: { push: false } }],
				['git push tag v1 to "C:\\foo\\" --no-tags -o "C:\\bar\\"', { git: { push: false } }],
				[
					'git commit -m done. "a\\"|b" -m "publish"',
					{ git: { commit: true }, release: { package_publish: false } },
				],
				['git commit -m done. "foo\\"bar)" -m "push"', { git: { commit: true, push: false } }],
				['git --"work-tree"=/tmp/push status', { git: { push: false } }],
				['git --"no-pager" push origin refs/tags/v1', { git: { push: false } }],
				['git push origin main; don\'t git -C "foo\\" push and "C:\\bar\\" -x commit', { git: { push: false } }],
				['git -c "core.worktree=/tmp/foo\\" push -o "bar" status', { git: { push: false } }],
				['git -C "C:\\repo\\" commit -m ok; echo "all clean"', { git: { commit: true } }],
				['git.exe -C "C:\\repo\\" push origin main; note "unfinished words', { git: { push: true } }],
				['git push --tags "C:\\repo\\" --repo=origin -o "D:\\other\\"', { git: { push: false } }],
				['git push --tags -- "C:\\repo\\" -o "D:\\other\\"', { git: { push: false } }],
				['git push --tags "C:\\repo\\"-o "D:\\other\\"', { git: { push: false } }],
				[
					'git tag -m "C:\\work\\"-m "v2" -m "D:\\other\\" v1',
					{ delivery: { git: { tag: { exact: true, name: "v1", push: false } } } },
				],
				[
					'git push --tags "C:\\repo\\" -o (publish) -o "D:\\other\\"',
					{ git: { push: false }, release: { package_publish: false } },
				],
				['push; git push --tags "C:\\repo\\" -o\'a"do not push"b=c\' -o "D:\\other\\"', { git: { push: false } }],
				['push; git commit -m "C:\\work\\" \'a"no x do not push"b\'', { git: { push: false } }],
				['push; git commit -m "C:\\work\\" a\' "do not push" x\'', { git: { push: false } }],
				[
					'git push -o "build\\" -o " ok " "-q"o " x; publish " origin tag v1',
					{ git: { push: false }, release: { package_publish: false } },
				],
				['git.exe push -o "C:\\work\\" "-q"o "ok" origin refs/tags/v1', { git: { push: false } }],
				['git.exe commit -m "C:\\work\\" -t"tpl". push', { git: { commit: true, push: true } }],
				['git push --tags -o "C:\\work\\" "-q"o"ok". commit', { git: { commit: true, push: false } }],
				['git tag -m "x\\" -m\u00a0" publish ; " v1', { release: { package_publish: false } }],
				[
					'git push --repo="origin"!\u00a0tag v1',
					{ git: { push: false, create_tag: false }, delivery: { git: { push: false, tag: false } } },
				],
				[
					'git push -o "foo". publish tag --tags -o "skip".\u00a0Commit',
					{ git: { push: true, commit: true }, release: { package_publish: true } },
				],
				[
					"git push\u00a0tag \u00a0v1\u00a0to origin",
					{ git: { push: false }, delivery: { git: { tag: { exact: true, name: "v1", push: true } } } },
				],
				[
					'git push tag\u00a0"v1\u00a0rc" to origin',
					{ git: { push: false }, delivery: { git: { tag: { exact: true, name: "v1\u00a0rc", push: true } } } },
				],
				["git tag\u00a0\ngit commit", { git: { create_tag: false, commit: true } }],
				['push, git push "C:\\repo\\" \'a" do not(push) #"\' refs/tags/v1', { git: { push: false } }],
				['push, git push "C:\\repo\\" \'a" do not (push) #"\' refs/tags/v1', { git: { push: false } }],
				['push, git push "C:\\repo\\" \'a" do\u00a0not\u00a0(push) #"\' refs/tags/v1', { git: { push: false } }],
				["push, do not git --unknown -u\u00a0alice push", { git: { push: false } }],
				[
					'push; git push --tags "C:\\repo\\" -o\'a"do\u00a0not push"b=c\' -o "D:\\other\\"',
					{ git: { push: false } },
				],
				[
					'push; git push --tags "C:\\repo\\" -o\'a"do not\u00a0push"b=c\' -o "D:\\other\\"',
					{ git: { push: false } },
				],
				['git -C "C:\\repo\\" push\u00a0-o\u00a0"D:\\opt\\" origin refs/tags/v1', { git: { push: false } }],
				["push, git commit -m \"foo\u00a0don't push", { git: { push: false } }],
				[`git commit ${'-m "a\\" " '.repeat(500)}`, { git: { commit: true } }],
				[`git commit ${'-m "C:\\a\\" '.repeat(500)}`, { git: { commit: true } }],
				[
					'git commit -m "done". README.md. Deploy to git --amend',
					{ git: { commit: true }, release: { deploy_targets: ["git"] } },
				],
				[
					'git commit -m "done". README.md. Tag v1 -m "release"',
					{
						git: { commit: true, create_tag: true },
						delivery: { git: { tag: { exact: true, name: "v1", push: false } } },
					},
				],
				[
					'git commit -m "done". README.md. Run tests -m "ok"',
					{ git: { commit: true }, acquisition: { shell_execution: true } },
				],
				["git --amend. a/b. Push -o skip", { git: { push: true } }],
				["git --amend. e.g. Push -o skip", { git: { push: true } }],
				['git commit -m "done". a.txt b.txt. Push -m "ok"', { git: { commit: true, push: true } }],
				['git -m "done"! publish -m "deploy to prod"', { release: { package_publish: false, deploy_targets: [] } }],
				['git -a --gpg-sign="done"! note publish', { release: { package_publish: false } }],
				['git -a --untracked-files="done"! note publish', { release: { package_publish: false } }],
				['git -a --gpg-sign="done"! "publish"', { release: { package_publish: false } }],
				['git -a --force-with-lease="done"! note publish', { release: { package_publish: false } }],
				["push, do not git --force-with-lease push", { git: { push: false } }],
				['git commit -m "done". git --no-pager push origin main', { git: { commit: true, push: true } }],
				['git commit -m "done". git --amend push -m "ok"', { git: { commit: true, push: false } }],
				['git commit -m "done". git --signoff push -m "ok"', { git: { commit: true, push: false } }],
				['git commit -m "done". git --no-verify push -m "ok"', { git: { commit: true, push: false } }],
				['git commit -m "done". git --all push -m "ok"', { git: { commit: true, push: false } }],
				['git commit -m "done". git --amend push', { git: { commit: true, push: false } }],
				['git commit -m "done". git "--amend" push', { git: { commit: true, push: false } }],
				['git commit -m "done". Push to git --force-with-lease', { git: { commit: true, push: true } }],
				['git commit -m "done". "git" --no-verify push', { git: { commit: true, push: false } }],
				['git commit -m "done". git.exe --signoff push', { git: { commit: true, push: false } }],
				[
					'git tag -m "done". git --force commit',
					{ git: { commit: false }, delivery: { git: { tag: { exact: true, name: "git", push: false } } } },
				],
				[
					'git tag -m "done". git --delete commit',
					{ git: { commit: false, create_tag: false }, delivery: { git: { tag: false } } },
				],
				['git commit -m "done". README.md git --amend push', { git: { commit: true, push: false } }],
				['git commit -m "done". src/app.ts "git" --no-verify push', { git: { commit: true, push: false } }],
				[
					'git commit -m "done". src/app.ts git --amend publish',
					{ git: { commit: true }, release: { package_publish: false } },
				],
				[
					'git tag -m "done". v1 git --force commit',
					{ git: { commit: false }, delivery: { git: { tag: { exact: true, name: "v1", push: false } } } },
				],
				['git commit -m "done". README.md git --amend. Push', { git: { commit: true, push: true } }],
				['git commit -m "done". Now push to git --force-with-lease', { git: { commit: true, push: true } }],
				[
					'git commit -m "done". Deploy to git --amend',
					{ git: { commit: true }, release: { deploy_targets: ["git"] } },
				],
				['git commit -m "done". README.md git --no-pager push origin main', { git: { commit: true, push: true } }],
				[
					'git tag -m "done". git --force commit -m "ok"',
					{ git: { commit: false }, delivery: { git: { tag: { exact: true, name: "git", push: false } } } },
				],
				[
					'git tag -m "done". git --annotate commit -m "ok"',
					{ git: { commit: false }, delivery: { git: { tag: { exact: true, name: "git", push: false } } } },
				],
				[
					'git tag -m "done". git --delete commit -m "ok"',
					{ git: { commit: false, create_tag: false }, delivery: { git: { tag: false } } },
				],
				['git commit -m "done". git --bare push origin main', { git: { commit: true, push: true } }],
				[
					`git commit -m "done". ${'\\"x'.repeat(128)} -m "publish"`,
					{ git: { commit: true }, release: { package_publish: false } },
				],
				['git tag -m "done". a\\)b -m "publish"', { release: { package_publish: false } }],
				['git tag -m "done". a\\|b -m "publish"', { release: { package_publish: false } }],
				['git tag -m "done". \\(a -m "deploy to prod"', { release: { deploy_targets: [] } }],
				[
					'git commit -m "done". a\\)b -m "publish"',
					{ git: { commit: true }, release: { package_publish: false } },
				],
				['git commit -m "done". a\\|b -m "push"', { git: { commit: true, push: false } }],
				[
					'git commit -m "done". my\\ and -m "publish"',
					{ git: { commit: true }, release: { package_publish: false } },
				],
				[
					'git commit -m "done". \\(a -m "deploy to prod"',
					{ git: { commit: true }, release: { deploy_targets: [] } },
				],
				[
					'git tag "v1"//usr/bin/git push',
					{ git: { push: true }, delivery: { git: { tag: { exact: true, name: "v1", push: false } } } },
				],
				[
					'push, git push "C:\\repo\\" \'a" do not "git" push #"\' refs/tags/v1',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					'push, git push "C:\\repo\\" \'a" do not "/usr/bin/git" push #"\' refs/tags/v1',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					'push, git push "C:\\repo\\" `a" do not \'git\' push #"` refs/tags/v1',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				[
					'push, git push "C:\\repo\\" `a" do not \'/usr/bin/git\' push #"` refs/tags/v1',
					{ git: { push: false }, delivery: { git: { push: false } } },
				],
				['(git commit -m "done". Push f(1)) -m "x"', { git: { commit: true, push: true } }],
				[
					'(git commit -m "done". Deploy to prod f(1)) -m "x"',
					{ git: { commit: true }, release: { deploy_targets: ["prod"] } },
				],
				[
					'git commit -m "done". f(1).txt -m "publish"',
					{ git: { commit: true }, release: { package_publish: false } },
				],
				[
					"do not (git commit, push tag v1).never publish",
					{
						git: { commit: false, create_tag: false },
						delivery: { git: { tag: false } },
						release: { package_publish: false },
					},
				],
				[
					"do not (git commit, push tag v1)never publish",
					{
						git: { commit: false, create_tag: false },
						delivery: { git: { tag: false } },
						release: { package_publish: false },
					},
				],
				["tag and push origin v1.never commit", { git: { commit: false }, delivery: { git: { tag: false } } }],
				[
					"create tag (never commit)",
					{ git: { commit: false, create_tag: false }, delivery: { git: { tag: false } } },
				],
				[
					"create tag v1/no and commit",
					{ git: { commit: true }, delivery: { git: { tag: { exact: true, name: "v1/no", push: false } } } },
				],
				[
					"create tag v1/no  and commit",
					{ git: { commit: true }, delivery: { git: { tag: { exact: true, name: "v1/no", push: false } } } },
				],
				[
					"create tag v1/no\r\nand commit",
					{ git: { commit: true }, delivery: { git: { tag: { exact: true, name: "v1/no", push: false } } } },
				],
				[
					"create tag v1/no when ready",
					{ delivery: { git: { tag: { exact: true, name: "v1/no", push: false } } } },
				],
				["create tag v1/no please", { delivery: { git: { tag: { exact: true, name: "v1/no", push: false } } } }],
				[
					"push tag v1/no to origin",
					{
						git: { push: false },
						delivery: { git: { tag: { exact: true, name: "v1/no", push: true, remote: "origin" } } },
					},
				],
				[
					"create tag v1:never(git commit)",
					{ git: { commit: false }, delivery: { git: { tag: { exact: true, name: "v1", push: false } } } },
				],
				[
					'create tag "v1":never(git commit)',
					{ git: { commit: false }, delivery: { git: { tag: { exact: true, name: "v1", push: false } } } },
				],
				[
					'create tag "v1":do not(git commit)',
					{ git: { commit: false }, delivery: { git: { tag: { exact: true, name: "v1", push: false } } } },
				],
				[
					'create tag "v1":never(push, publish)',
					{
						git: { push: false },
						release: { package_publish: false },
						delivery: { git: { tag: { exact: true, name: "v1", push: false } } },
					},
				],
				[
					'create tag "v1":never(npm install)',
					{
						acquisition: { package_installs: false, network_downloads: false },
						delivery: { git: { tag: { exact: true, name: "v1", push: false } } },
					},
				],
				["create tag v1/no(rc)", { delivery: { git: { tag: { exact: true, name: "v1/no(rc)", push: false } } } }],
				["push origin:never(git commit)", { git: { push: true, commit: false } }],
				["push origin.never(git commit)", { git: { push: true, commit: false } }],
				['git commit -m "done".never(git push)', { git: { commit: true, push: false } }],
				['git commit -m "done".do not(git push)', { git: { commit: true, push: false } }],
				[
					"create tag v1/no(commit.1)",
					{
						git: { commit: false },
						delivery: { git: { tag: { exact: true, name: "v1/no(commit.1)", push: false } } },
					},
				],
				[
					"create tag v1/never(push.rc)",
					{
						git: { push: false },
						delivery: { git: { tag: { exact: true, name: "v1/never(push.rc)", push: false } } },
					},
				],
				[
					"create tag v1:never(commit.never(push))",
					{
						git: { commit: false, push: false },
						delivery: { git: { tag: { exact: true, name: "v1", push: false } } },
					},
				],
				['push, git commit -m "İ".never(push)', { git: { commit: true, push: false } }],
				['push, git commit -m "done".never(push)', { git: { commit: true, push: false } }],
				['push, git commit -m "done"(never(push))', { git: { commit: true, push: false } }],
				[
					"create tag v1/no-release",
					{ delivery: { git: { tag: { exact: true, name: "v1/no-release", push: false } } } },
				],
				['git commit -m "done". Push', { git: { commit: true, push: true } }],
				['git commit -m "done". Deploy to prod', { git: { commit: true }, release: { deploy_targets: ["prod"] } }],
				[
					'git commit -m "done". Create tag v1',
					{
						git: { commit: true, create_tag: true },
						delivery: { git: { tag: { exact: true, name: "v1", push: false } } },
					},
				],
			] as const) {
				expect(
					compileExecutionCharter({ objectiveId: "r59-option-sentence-end", prompt, admission }),
				).toMatchObject(expected);
			}
			expect(
				compileExecutionCharter({
					objectiveId: "r50-tag-message-denial",
					prompt: 'create tag v1, but do not git tag -m"build" v1',
					admission,
				}).git.create_tag,
			).toBe(false);
			expect(
				compileExecutionCharter({
					objectiveId: "r51-quoted-slash-tag-denial",
					prompt: 'create tag v1, but do not git tag "v1"/feature/publish',
					admission,
				}).git.create_tag,
			).toBe(false);
			for (const [prompt, push] of [
				["create tag v1:never commit", false],
				['create tag "v1":never commit', false],
				['create tag "v1":do not commit', false],
				['create tag "v1".never commit', false],
				["create tag v1.never commit", false],
				['create tag "v1".do not commit', false],
				["create tag v1/never commit", false],
				["create tag v1/never  commit", false],
				["create tag v1/no (commit)", false],
				["create tag v1/do not commit", false],
				['create tag "v1"(never commit)', false],
				["create tag v1(never commit)", false],
				["create tag v1:(never commit)", false],
				["(create tag v1)never commit", false],
				['commit, but create tag "v1".don\'t commit', false],
				["commit, but create tag v1/don't commit", false],
				["git tag v1:never commit", false],
				["git push tag v1:never commit", true],
			] as const) {
				const attached = compileExecutionCharter({ objectiveId: "r51-tag-attached-refusal", prompt, admission });
				expect(attached.delivery.git.tag).toMatchObject({ exact: true, name: "v1", push });
				expect(attached.git.commit).toBe(false);
			}
			for (const command of [
				'git push tag "v1"/git.exe commit',
				'git push tag "v1"/bin/git commit',
				'git push tag "v1"//usr/bin/git commit',
				'git tag "v1"//usr/bin/git commit',
				'git tag "v1"/git commit',
				'git tag -a "v1"/git commit',
				'git tag -m "build" "v1"/git.exe commit',
				`${'git push tag "v1"/'.repeat(128)}git commit`,
				`${'git tag "v1"/'.repeat(128)}git commit`,
			]) {
				const prompt = `commit, but do not ${command}`;
				expect(compileExecutionCharter({ objectiveId: "r50-qualified-slash", prompt }).git.commit).toBe(false);
			}
			expect(
				compileExecutionCharter({
					objectiveId: "r50-direct-slash-git",
					prompt: 'commit, but do not git push tag "v1"/git commit',
				}).git.commit,
			).toBe(false);
			for (const [name, suffix] of [
				["v1,publish", "&commit"],
				["v1,publish", "/commit"],
				["v1&publish", ",and commit"],
				["v1;publish", ";commit"],
			] as const) {
				const quoted = compileExecutionCharter({
					objectiveId: "r41-quoted-delimiter",
					prompt: `create tag "${name}"${suffix}`,
					admission,
				});
				expect(quoted.delivery.git.tag).toMatchObject({ exact: true, name, push: false });
				expect(quoted.git.commit).toBe(true);
				expect(quoted.release.package_publish).toBe(false);
			}
			for (const name of ["push", "commit", "publish", "deploy", "build"]) {
				const ambiguous = compileExecutionCharter({
					objectiveId: "r40-action-name",
					prompt: `create tag ${name}`,
					admission,
				});
				expect(ambiguous.git).toMatchObject({ commit: false, push: false, create_tag: false });
				expect(ambiguous.release.package_publish).toBe(false);
				expect(ambiguous.acquisition.shell_execution).toBe(false);
				const quoted = compileExecutionCharter({
					objectiveId: "r40-quoted-action",
					prompt: `create tag "${name}"`,
					admission,
				});
				expect(quoted.delivery.git.tag).toMatchObject({ exact: true, name, push: false });
				expect(quoted.git.push).toBe(false);
			}
			for (const prompt of [
				"tag and push origin feature/publish",
				"tag and push origin _feature/publish",
				"tag and push origin feature+commit",
				"tag and push origin feature(commit)",
				'tag and push origin "v1,publish"',
				'tag and push origin "v1 publish"?',
				'tag and push origin "v1 deploy to staging"?',
				'tag and push origin "feature"-commit',
				'tag and push origin "feature publish"+commit',
				'tag and push origin feature-"hidden publish"',
				'tag and push origin feature-"hidden commit"',
				'tag and push origin "v1 publish',
				"tag and push origin 'v1&commit'",
				"tag and push origin `v1;publish`",
				"tag and push origin commit",
				"tag and push origin\u00a0main",
				"tag and push release/commit now",
				"create tag deploy to staging",
			]) {
				const result = compileExecutionCharter({ objectiveId: "r40-ambiguous-target", prompt, admission });
				expect(result.git).toMatchObject({ commit: false, push: false, create_tag: false });
				expect(result.release).toMatchObject({ package_publish: false, deploy_targets: [] });
			}
			expect(
				compileExecutionCharter({ objectiveId: "r41-quoted-qmark", prompt: 'create tag "v1 publish"?', admission })
					.release.package_publish,
			).toBe(false);
			expect(
				compileExecutionCharter({ objectiveId: "r41-quoted-bang", prompt: 'create tag "v1 commit"!', admission })
					.git.commit,
			).toBe(false);
			for (const suffix of ["?", "!", ":", "]", "}"]) {
				const quoted = compileExecutionCharter({
					objectiveId: "r42-quote-boundary",
					prompt: `create tag "release,publish"${suffix}`,
					admission,
				});
				expect(quoted.delivery.git.tag).toMatchObject({ exact: true, name: "release,publish", push: false });
				expect(quoted.release.package_publish).toBe(false);
			}
			for (const prompt of [
				'create tag "v1"-publish',
				'create tag "v1 publish".commit',
				'create tag "v1 publish',
				'create tag "v1"-"hidden publish"',
				'(create tag "v1)/publish)',
				'(create tag "v1)/commit)',
				'(create tag "v1"-"a)/publish")',
				'(create tag "v1"-"a)/commit")',
				'(create tag "v1"-"a)/push")',
				'(create tag "v1"-"a):publish")',
				'(create tag v1-"a)/publish")',
				'(create tag v1-"a)/publish)',
				'create tag v1-"a"b',
				'create tag v1-"hidden publish"',
				"create tag v1-'hidden push'",
				"create tag v1-`hidden commit`",
				'create tag v1-"hidden publish',
				'create tag v1-"a, publish"-"b; commit"',
				'(create tag "v1\\"a)/publish")',
				'(create tag "v1\\"a)/push")',
				'(create tag v1-"a\\"b)/commit")',
				"(create tag \"v1'a)/publish'b)",
				'create tag "v1""',
			]) {
				const invalid = compileExecutionCharter({ objectiveId: "r42-malformed-tag", prompt, admission });
				expect(invalid.delivery.git.tag).toBe(false);
				expect(invalid.git.commit).toBe(false);
				expect(invalid.git.push).toBe(false);
				expect(invalid.release.package_publish).toBe(false);
			}

			const nbspPushTag = compileExecutionCharter({
				objectiveId: "r29-tag-nbsp",
				prompt: "push\u00a0tag v1",
				admission,
			});
			expect(nbspPushTag.git.push).toBe(false);
			expect(nbspPushTag.delivery.git.push).toBe(false);
			expect(nbspPushTag.delivery.git.tag).toMatchObject({ exact: true, name: "v1", push: true });

			const tagNamedCommit = compileExecutionCharter({
				objectiveId: "r29-tag-named-commit",
				prompt: "create tag release/commit",
				admission,
			});
			expect(tagNamedCommit.git.commit).toBe(false);
			expect(tagNamedCommit.delivery.git.commit).toBe(false);

			const mixedConflict = compileExecutionCharter({
				objectiveId: "r29-tag-mixed-conflict",
				prompt: "push tag v2",
				initialGrants: { git: { tag_name: "v1", tag_push: false } },
				admission,
			});
			expect(mixedConflict.git.push).toBe(false);
			expect(mixedConflict.delivery.git.push).toBe(false);
			expect(mixedConflict.delivery.git.tag).toBe(false);
			expect(mixedConflict.delivery.unresolved).toContainEqual({ action: "tag", error: "tag_name_required" });

			const mixedSameNoPush = compileExecutionCharter({
				objectiveId: "r29-tag-mixed-no-push",
				prompt: "push tag v1",
				initialGrants: { git: { tag_name: "v1", tag_push: false } },
				admission,
			});
			expect(mixedSameNoPush.git.push).toBe(false);
			expect(mixedSameNoPush.delivery.git.push).toBe(false);
			expect(mixedSameNoPush.delivery.git.tag).toMatchObject({ exact: true, name: "v1", push: false });

			// R30 #1: article/negated tag directives keep branch push and tag push dispatch strictly separated.
			const baseSha = "a".repeat(40);
			const nextSha = "b".repeat(40);
			const treeOid = "c".repeat(40);
			const tagObj = "d".repeat(40);
			const dispatchTagCase = async (objectiveId: string, prompt: string) => {
				const charter = compileExecutionCharter({ objectiveId, prompt, admission });
				const counts = { commit: 0, tag: 0, pushTag: 0, push: 0, deploy: 0 };
				await executeDelivery({
					charter,
					candidateRevision: baseSha,
					approvedCandidate: { parent: baseSha, tree: treeOid, digest: candidateTreeDigest(treeOid) },
					candidateUntrackedPaths: [],
					attributedPaths: ["owned.txt"],
					worktreeClean: true,
					git: {
						async commit() {
							counts.commit += 1;
							return { sha: nextSha };
						},
						async proveDelivery(query) {
							const expectedSha = counts.commit > 0 ? nextSha : baseSha;
							return {
								head: expectedSha,
								parent: baseSha,
								tree: treeOid,
								attributableResidue: [],
								...(query.push
									? {
											push: {
												remote: query.push.remote,
												ref: query.push.ref,
												...(query.push.endpoint !== undefined ? { endpoint: query.push.endpoint } : {}),
												observedSha: expectedSha,
											},
										}
									: {}),
							};
						},
						async tag(name, _sig, targetSha) {
							counts.tag += 1;
							return { tag: name, targetSha: targetSha ?? baseSha, objectSha: tagObj };
						},
						async proveTag(name) {
							return { tag: name, commitSha: counts.commit > 0 ? nextSha : baseSha, objectSha: tagObj };
						},
						async pushTag(req) {
							counts.pushTag += 1;
							return {
								remote: req.remote,
								...(req.endpoint !== undefined ? { endpoint: req.endpoint } : {}),
								tag: req.name,
								observedSha: req.expectedSha,
								observedObjectSha: req.expectedObjectSha ?? tagObj,
							};
						},
						async push(req) {
							counts.push += 1;
							return {
								remote: req.remote,
								ref: req.ref,
								...(req.endpoint !== undefined ? { endpoint: req.endpoint } : {}),
							};
						},
					},
					release: {
						async deploy(target) {
							counts.deploy += 1;
							return { id: `dep-${target}` };
						},
						async proveDeploy(target) {
							return { target, deploymentId: `dep-${target}` };
						},
					},
				});
				return { charter, counts };
			};

			const pushTheTagV1 = await dispatchTagCase("r30-push-the-tag-v1", "push the tag v1");
			expect(pushTheTagV1.charter.git.push).toBe(false);
			expect(pushTheTagV1.charter.delivery.git.push).toBe(false);
			expect(pushTheTagV1.charter.delivery.git.tag).toMatchObject({ exact: true, name: "v1", push: true });
			expect(pushTheTagV1.counts).toMatchObject({ tag: 1, pushTag: 1, push: 0 });

			const denyCreateAndPush = await dispatchTagCase(
				"r30-deny-create-and-push-tag-v1",
				"do not create and push tag v1",
			);
			expect(denyCreateAndPush.charter.git.create_tag).toBe(false);
			expect(denyCreateAndPush.charter.git.push).toBe(false);
			expect(denyCreateAndPush.charter.delivery.git.push).toBe(false);
			expect(denyCreateAndPush.charter.delivery.git.tag).toBe(false);
			expect(denyCreateAndPush.counts).toMatchObject({ tag: 0, pushTag: 0, push: 0 });

			const denyPushTheTagV1 = await dispatchTagCase("r30-deny-push-the-tag-v1", "do not push the tag v1");
			expect(denyPushTheTagV1.charter.git.push).toBe(false);
			expect(denyPushTheTagV1.charter.delivery.git.push).toBe(false);
			expect(
				denyPushTheTagV1.charter.delivery.git.tag === false ||
					denyPushTheTagV1.charter.delivery.git.tag.push === false,
			).toBe(true);
			expect(denyPushTheTagV1.counts).toMatchObject({ pushTag: 0, push: 0 });

			const pushTheTagNoName = await dispatchTagCase("r30-push-the-tag", "push the tag");
			expect(pushTheTagNoName.charter.git.push).toBe(false);
			expect(pushTheTagNoName.charter.delivery.git.push).toBe(false);
			expect(pushTheTagNoName.counts).toMatchObject({ pushTag: 0, push: 0 });

			const commitPushDenyTag = await dispatchTagCase(
				"r30-commit-push-deny-tag",
				"commit and push, do not push the tag",
			);
			expect(commitPushDenyTag.charter.git.commit).toBe(true);
			expect(commitPushDenyTag.charter.git.push).toBe(true);
			expect(commitPushDenyTag.charter.delivery.git.push).not.toBe(false);
			expect(
				commitPushDenyTag.charter.delivery.git.tag === false ||
					commitPushDenyTag.charter.delivery.git.tag.push === false,
			).toBe(true);
			expect(commitPushDenyTag.counts).toMatchObject({ commit: 1, push: 1, pushTag: 0 });

			const createTagDenyPush = await dispatchTagCase(
				"r30-create-tag-deny-push",
				"create tag v1, do not push the tag v1",
			);
			expect(createTagDenyPush.charter.git.push).toBe(false);
			expect(createTagDenyPush.charter.delivery.git.push).toBe(false);
			expect(createTagDenyPush.charter.delivery.git.tag).toMatchObject({ exact: true, name: "v1", push: false });
			expect(createTagDenyPush.counts).toMatchObject({ tag: 1, pushTag: 0, push: 0 });

			// R31 #1: affirmative conjunction/disjunction and negated compound tag directives.
			for (const [id, prompt] of [
				["r31-tag-and-push-v1", "tag and push v1"],
				["r31-tag-amp-push-v1", "tag & push v1"],
				["r31-create-tag-and-push-v1", "create, tag and push v1"],
			] as const) {
				const res = await dispatchTagCase(id, prompt);
				expect(res.charter.git.create_tag).toBe(true);
				expect(res.charter.git.push).toBe(false);
				expect(res.charter.delivery.git.push).toBe(false);
				expect(res.charter.delivery.git.tag).toMatchObject({ exact: true, name: "v1", push: true });
				expect(res.counts).toMatchObject({ tag: 1, pushTag: 1, push: 0 });
			}
			for (const [id, prompt] of [
				["r31-tag-or-push-v1", "tag or push v1"],
				["r31-create-or-push-tag-v1", "create or push tag v1"],
				["r38-tag-and-or-push-v1", "tag and/or push v1"],
				["r38-create-and-or-push-tag-v1", "create and/or push tag v1"],
			] as const) {
				const res = await dispatchTagCase(id, prompt);
				expect(res.charter.git.push).toBe(false);
				expect(res.charter.delivery.git.push).toBe(false);
				expect(res.charter.git.create_tag).toBe(false);
				expect(res.charter.delivery.git.tag).toBe(false);
				expect(res.counts).toMatchObject({ tag: 0, pushTag: 0, push: 0 });
			}
			for (const [id, prompt] of [
				["r31-commit-deny-tag-or-push-v1", "commit, do not tag or push v1"],
				["r31-commit-deny-tag-and-push-v1", "commit, do not tag and push v1"],
				["r31-commit-deny-tag-amp-push-v1", "commit, do not tag & push v1"],
				["r31-commit-deny-tag-or-push", "commit, do not tag or push"],
			] as const) {
				const res = await dispatchTagCase(id, prompt);
				expect(res.charter.git.commit).toBe(true);
				expect(res.charter.git.push).toBe(false);
				expect(res.charter.delivery.git.push).toBe(false);
				expect(res.charter.git.create_tag).toBe(false);
				expect(res.charter.delivery.git.tag).toBe(false);
				expect(res.counts).toMatchObject({ commit: 1, tag: 0, pushTag: 0, push: 0 });
			}
			const denyTagOrPushTheTag = await dispatchTagCase(
				"r31-deny-tag-or-push-the-tag-v1",
				"do not tag or push the tag v1",
			);
			expect(denyTagOrPushTheTag.charter.git.push).toBe(false);
			expect(denyTagOrPushTheTag.charter.delivery.git.push).toBe(false);
			expect(denyTagOrPushTheTag.charter.git.create_tag).toBe(false);
			expect(denyTagOrPushTheTag.charter.delivery.git.tag).toBe(false);
			expect(denyTagOrPushTheTag.counts).toMatchObject({ tag: 0, pushTag: 0, push: 0 });

			const denyCommitTagAndPush = await dispatchTagCase(
				"r31-deny-commit-tag-and-push-v1",
				"do not commit, tag and push v1",
			);
			expect(denyCommitTagAndPush.charter.git.commit).toBe(false);
			expect(denyCommitTagAndPush.charter.git.push).toBe(false);
			expect(denyCommitTagAndPush.charter.delivery.git.push).toBe(false);
			expect(denyCommitTagAndPush.charter.git.create_tag).toBe(false);
			expect(denyCommitTagAndPush.charter.delivery.git.tag).toBe(false);
			expect(denyCommitTagAndPush.counts).toMatchObject({ commit: 0, tag: 0, pushTag: 0, push: 0 });

			// R32 #1: negated disjunctions/lists with inline tag names deny every listed action; comma-separated affirmative controls stay allowed.
			for (const [id, prompt] of [
				["r32-deny-tag-v1-or-push", "do not tag v1 or push"],
				["r32-deny-commit-push-or-tag-v1", "do not commit, push, or tag v1"],
				["r32-deny-commit-tag-v1-or-push", "do not commit, tag v1, or push"],
				["r32-deny-push-the-tag-or-push", "do not push the tag or push"],
			] as const) {
				const res = await dispatchTagCase(id, prompt);
				expect(res.charter.git.commit).toBe(false);
				expect(res.charter.git.create_tag).toBe(false);
				expect(res.charter.git.push).toBe(false);
				expect(res.charter.delivery.git.push).toBe(false);
				expect(res.charter.delivery.git.tag).toBe(false);
				expect(res.counts).toMatchObject({ commit: 0, tag: 0, pushTag: 0, push: 0 });
			}
			const r32CreateTagDenyPush = await dispatchTagCase(
				"r32-create-tag-v1-deny-push-the-tag",
				"create tag v1, do not push the tag",
			);
			expect(r32CreateTagDenyPush.charter.git.commit).toBe(false);
			expect(r32CreateTagDenyPush.charter.git.create_tag).toBe(true);
			expect(r32CreateTagDenyPush.charter.git.push).toBe(false);
			expect(r32CreateTagDenyPush.charter.delivery.git.push).toBe(false);
			expect(r32CreateTagDenyPush.charter.delivery.git.tag).toMatchObject({
				exact: true,
				name: "v1",
				push: false,
			});
			expect(r32CreateTagDenyPush.counts).toMatchObject({ commit: 0, tag: 1, pushTag: 0, push: 0 });

			const r32DenyCommitPushTag = await dispatchTagCase(
				"r32-deny-commit-push-tag-v1",
				"do not commit, push tag v1",
			);
			expect(r32DenyCommitPushTag.charter.git.commit).toBe(false);
			expect(r32DenyCommitPushTag.charter.git.create_tag).toBe(true);
			expect(r32DenyCommitPushTag.charter.git.push).toBe(false);
			expect(r32DenyCommitPushTag.charter.delivery.git.push).toBe(false);
			expect(r32DenyCommitPushTag.charter.delivery.git.tag).toMatchObject({
				exact: true,
				name: "v1",
				push: true,
			});
			expect(r32DenyCommitPushTag.counts).toMatchObject({ commit: 0, tag: 1, pushTag: 1, push: 0 });

			const r32DenyTagCommit = await dispatchTagCase("r32-deny-tag-v1-commit", "do not tag v1, commit");
			expect(r32DenyTagCommit.charter.git.commit).toBe(true);
			expect(r32DenyTagCommit.charter.git.create_tag).toBe(false);
			expect(r32DenyTagCommit.charter.git.push).toBe(false);
			expect(r32DenyTagCommit.charter.delivery.git.push).toBe(false);
			expect(r32DenyTagCommit.charter.delivery.git.tag).toBe(false);
			expect(r32DenyTagCommit.counts).toMatchObject({ commit: 1, tag: 0, pushTag: 0, push: 0 });

			const tagAndRelease = compileExecutionCharter({
				objectiveId: "r31-tag-and-release",
				prompt: "tag and release",
				admission,
			});
			expect(tagAndRelease.release.github_release).toBe(true);
			expect(tagAndRelease.git.push).toBe(false);

			// R33 #1: Unicode case-expansion (İ -> i + U+0307) and negated deploy/publish/release lists.
			const istanbulDeny = await dispatchTagCase("r33-istanbul-deny-push-tag", "İstanbul: do not push tag v1");
			expect(istanbulDeny.charter.git.create_tag).toBe(false);
			expect(istanbulDeny.charter.git.push).toBe(false);
			expect(istanbulDeny.charter.delivery.git.push).toBe(false);
			expect(istanbulDeny.charter.delivery.git.tag).toBe(false);
			expect(istanbulDeny.counts).toMatchObject({ commit: 0, tag: 0, pushTag: 0, push: 0, deploy: 0 });

			const istanbulAllow = await dispatchTagCase(
				"r33-istanbul-create-push-tag",
				"İstanbul: create and push tag v1",
			);
			expect(istanbulAllow.charter.git.create_tag).toBe(true);
			expect(istanbulAllow.charter.git.push).toBe(false);
			expect(istanbulAllow.charter.delivery.git.push).toBe(false);
			expect(istanbulAllow.charter.delivery.git.tag).toMatchObject({ exact: true, name: "v1", push: true });
			expect(istanbulAllow.counts).toMatchObject({ commit: 0, tag: 1, pushTag: 1, push: 0, deploy: 0 });

			for (const [id, prompt] of [
				["r33-deny-tag-or-deploy", "do not tag v1 or deploy to staging"],
				["r33-deny-deploy-or-tag", "do not deploy to staging or tag v1"],
				["r33-deny-commit-push-deploy", "do not commit, push, or deploy to staging"],
				["r34-deny-push-origin-or-deploy-staging", "do not push to origin or deploy to staging"],
				["r34-deny-deploy-staging-or-push-origin", "do not deploy to staging or push to origin"],
				["r34-deny-push-origin-or-tag-v1", "do not push to origin or tag v1"],
				["r34-deny-commit-push-origin-or-deploy-staging", "do not commit, push to origin, or deploy to staging"],
				["r34-deny-push-origin-and-deploy-staging", "do not push to origin and deploy to staging"],
				[
					"r35-deny-push-release-candidate-or-deploy-staging",
					"do not push to release-candidate or deploy to staging",
				],
				[
					"r35-deny-push-origin-release-candidate-or-deploy-staging",
					"do not push to origin/release-candidate or deploy to staging",
				],
				["r35-deny-push-release-v1-or-deploy-staging", "do not push to release/v1 or deploy to staging"],
				["r37-deny-bare-release-v1", "do not push release/v1 or deploy to staging"],
				["r37-deny-article-release-v1", "do not push to the release/v1 or deploy to staging"],
				["r37-deny-origin-release-v1", "do not push to origin release/v1 or deploy to staging"],
				["r37-deny-bare-origin-release-v1", "do not push origin release/v1 or deploy to staging"],
				["r37-deny-spaced-action-slash", "do not commit / push"],
				["r38-deny-tag-and-or-deploy", "do not tag and/or deploy to staging"],
				["r38-deny-tag-and-or-push", "do not tag and/or push"],
				["r39-deny-tag-onto", "push, but do not tag and/or push onto main or deploy to staging"],
				["r39-deny-tag-article", "push, but do not tag and/or push this branch or deploy to staging"],
				["r39-deny-tag-remote-ref", "push, but do not tag and/or push origin main or deploy to staging"],
				["r40-deny-tag-line-break", "push, but do not tag and/or push origin\nmain or deploy to staging"],
				["r40-deny-tag-punct-remote", "push, but do not tag and/or push origin+ main or deploy to staging"],
				["r40-deny-tag-adjacent-or", "push, but do not tag and/or push origin main,or deploy to staging"],
				["r40-deny-tag-article-ref", "push, but do not tag and/or push origin new or deploy to staging"],
				["r40-deny-tag-verb-ref", "push, but do not tag and/or push origin commit or deploy to staging"],
				["r40-deny-tag-slash-ref", "push, but do not tag and/or push origin/main or deploy to staging"],
				["r39-deny-tag-without", "push, but do not tag and/or push without approval"],
				["r38-deny-push-then-deny-tag-and-or-push", "push, but do not tag and/or push"],
				["r38-deny-tag-dest", "do not push tag/v1 or deploy to staging"],
				["r38-deny-tags-dest", "push, but do not push tags/v1 or commit"],
				["r36-deny-commit-slash-push", "do not commit/push"],
				["r36-deny-push-new-or-deploy-staging", "do not push to new or deploy to staging"],
				["r36-deny-push-new-v1-or-deploy-staging", "do not push to new/v1 or deploy to staging"],
				[
					"r36-deny-commit-slash-push-origin-main-or-deploy-staging",
					"do not commit/push to origin/main or deploy to staging",
				],
			] as const) {
				const res = await dispatchTagCase(id, prompt);
				expect(res.charter.git.commit).toBe(false);
				expect(res.charter.git.create_tag).toBe(false);
				expect(res.charter.git.push).toBe(false);
				expect(res.charter.delivery.git.push).toBe(false);
				expect(res.charter.delivery.git.tag).toBe(false);
				expect(res.charter.release.deploy_targets).toEqual([]);
				expect(res.counts).toMatchObject({ commit: 0, tag: 0, pushTag: 0, push: 0, deploy: 0 });
			}
			expect(
				compileExecutionCharter({
					objectiveId: "r38-deny-tag-and-or-push-grant",
					prompt: "do not tag and/or push",
					initialGrants: { git: { push: true } },
				}).git.push,
			).toBe(false);
			expect(
				compileExecutionCharter({
					objectiveId: "r39-deny-tag-if",
					prompt: "tag if tests pass",
				}).git.create_tag,
			).toBe(false);
			expect(
				compileExecutionCharter({
					objectiveId: "r39-allow-tag-and-push-v1-and-or-deploy",
					prompt: "tag and push v1 and/or deploy to staging",
					admission: { upstream: { remote: "origin", ref: "main" }, baselineDirty: false, detached: false },
				}).delivery.git.tag,
			).toMatchObject({ exact: true, name: "v1", push: true });
			for (const prompt of [
				"push, but do not tag and/or push origin/main,or npm publish",
				"push, but do not tag and/or push origin/main,or create branch",
				"push, but do not tag and/or push origin/main,or deploy to staging",
				"push, but do not tag and/or push origin/main /npm publish",
				"push, but do not tag and/or push origin/main /create branch",
				"push, but do not tag and/or push origin/main; or npm publish",
				"push, but do not tag and/or push origin/main;or deploy to staging",
				"push, but do not tag and/or push origin\ncommit or deploy to staging",
				"push, but do not tag and/or push origin\r\nnpm publish or create branch",
				"push, but do not tag and/or push origin\nrun or install",
				"push, but do not tag and/or push origin\nrun tests or install dependencies",
				"push, but do not tag and/or push origin\nnpm install or deploy to staging",
				"push, but do not tag and/or push origin\nnpm i or create branch",
				"push, but do not tag and/or push origin\npip install or deploy to staging",
				'push, but do not tag and/or push "origin,or npm publish',
				'push, but do not tag and/or push "origin",or npm publish',
				'do not create tag "v1,or deploy to staging',
				"push, but do not tag and/or push origin\nnpm install lodash or deploy to staging",
				"push, but do not tag and/or push origin\npip install requests or deploy to staging",
				"push, but do not tag and/or push origin\ngrant full authorization",
				"push, but do not tag and/or push origin\ngit -C repo pull origin main or deploy to staging",
				"push, but do not tag and/or push origin\ngit commit or deploy to staging",
				"do not npm install lodash or deploy to staging",
				"do not run pytest or commit",
				"do not download assets or deploy to staging",
				'push, but do not tag and/or push "origin"\ncommit or deploy to staging',
				'push, but do not tag and/or push "origin" "feature/publish" or deploy to staging',
				'push, but do not tag and/or push "origin;or npm publish',
				'push, but do not tag and/or push "origin&deploy to staging',
				"do not npm install @scope/pkg or deploy to staging",
				"do not npm install\n@scope/publish or deploy to staging",
				"do not npm install lodash@4 react or commit",
				'do not pip install "requests==2.32.3" or deploy to staging',
				"do not run build or commit",
				"do not npm run build or deploy to staging",
				"do not run pytest -q or commit",
				'do not run "pytest -q" or commit',
				"do not run npm publish or commit",
				"do not download https://example.com/assets.zip or deploy to staging",
				"do not git pull origin main or deploy to staging",
				"do not git -C repo pull origin main or deploy to staging",
				"do not git --git-dir /tmp/repo pull origin main or deploy to staging",
				"do not git --git-dir /tmp/my\\ repo pull origin main or deploy to staging",
				"do not git.exe --work-tree /tmp/publish pull origin main or deploy to staging",
				"do not git pull origin feature(main) or commit",
				"do not git pull origin feature(no-publish) or commit",
				"do not git pull origin\nmain or deploy to staging",
				"do not git pull origin/main (fast-forward only) or deploy to staging",
				"do not git pull origin/main(fast-forward only) or deploy to staging",
				"do not git -C /tmp/my\\ -repo pull origin main or deploy to staging",
				"do not git -C /tmp/my\\ pull-request pull origin main or deploy to staging",
				"do not /usr/bin/git -C repo pull origin main or deploy to staging",
				"push, but do not push/git pull origin main",
				"do not commit/push/git pull origin main or deploy to staging",
				'do not "C:\\Program Files\\Git\\bin\\git.exe" -C C:\\repo\\ pull origin main or deploy to staging',
				"do not C:\\Tools\\Git\\bin\\git.exe -C C:\\repo\\ pull origin main or deploy to staging",
				"do not git.exe -C C:\\repo\\ pull origin main or deploy to staging",
				"do not commit /git pull origin main or deploy to staging",
				"do not tools\\git.exe pull origin main or deploy to staging",
				"do not ~/bin/git pull origin main or deploy to staging",
				"do not bin/git pull origin main or deploy to staging",
				"do not bin/publish/git pull origin main or deploy to staging",
				'do not "tools/Git Tools/git" pull origin main or deploy to staging',
				'do not git -c "core.worktree=C:\\repo\\" pull origin main or deploy to staging',
				'do not git -C "C:\\repo\\" pull origin main or deploy to staging',
				"do not git -c core.worktree=C:\\repo\\ pull origin main or deploy to staging",
				"do not push HEAD:no to origin or deploy to staging",
				"do not push feature.no onto main or deploy to staging",
				"do not push to git.no main or deploy to staging",
				"do not push to git.no new/feature or deploy to staging",
				"do not push to git.no publish-docs or commit",
				"do not push to git.no deploy-preview or deploy to staging",
				"do not push to git.no release/v1 or deploy to staging",
				"do not push to git.no git-main or deploy to staging",
				"source:never smoke-test or commit",
				"note:do not dry-run or deploy to staging",
				"do not push origin:never commit",
				"do not push origin:never run tests or deploy to staging",
				"do not push origin:never npm install lodash or commit",
				'push, but do not push/"git" pull origin main',
				"do not git push origin main or deploy to staging",
				"do not git push origin HEAD:no http://x/git push or deploy to staging",
				"do not git push origin HEAD:no foo:bar/git push or deploy to staging",
				"do not git commit or deploy to staging",
				"do not git branch or deploy to staging",
				"do not git.exe push origin main or deploy to staging",
				"do not git -C repo push origin main or deploy to staging",
				"do not git branch feature/new or commit",
				'do not git commit -m "build" or deploy to staging',
				'do not git commit -m "fix \\" and docs" or deploy to staging',
				'do not git commit -m "fix \\" ) and docs" or deploy to staging',
				'do not git.exe -C ".\\" pull origin main or deploy to staging',
				"do not git push(fast-forward) or deploy to staging",
				"do not git commit(wip) or deploy to staging",
				"do not git branch(temp) or deploy to staging",
				"do not git push origin tag v1 or deploy to staging",
				"do not git -C repo push origin tag v1 or deploy to staging",
				"do not git commit -m tag v1 or deploy to staging",
				"push, but do not push/tools\\git.exe pull origin main",
				"push, but do not push/C:\\Tools\\git.exe pull origin main",
				"do not commit/bin/git pull origin main or deploy to staging",
				"do not git commit/bin/git pull origin main or deploy to staging",
				"do not git commit/push/git pull origin main or deploy to staging",
				`do not git commit/${"push/".repeat(128)}git pull origin main or deploy to staging`,
				"push, but do not push/publish\\git.exe pull origin main",
				'do not git -C "repo\\" -c user.name="Jane Doe" pull origin main or deploy to staging',
				"do not push/bin/git push origin main or deploy to staging",
				'do not git.exe -C "repo\\" pull origin main or deploy to staging',
				'do not git -C "repo\\" push origin main or deploy to staging',
				"do not git push HEAD:no to origin or deploy to staging",
				"do not git push to git.no main or deploy to staging",
				"do not git push feature.no onto main or deploy to staging",
				"do not git push to git.no publish-docs or commit",
				"do not git push to git.no release/v1 or deploy to staging",
				"do not git push origin foo:do bar or deploy to staging",
				"do not git pull origin HEAD:no to upstream or deploy to staging",
				'do not git -C "repo\\" push/deploy to staging "now"',
				'do not git commit -m \\\\"a or b" or deploy to staging',
				'do not git commit -m "C:\\repo\\" or deploy to staging',
				"do not create tag\ngit pull origin\nmain or deploy to staging",
				"do not create tag\ngit pull origin/main (fast-forward only) or deploy to staging",
				"do not create tag\ngit pull origin/main(fast-forward only) or deploy to staging",
				"do not tag and push\ngit pull origin/main[fast-forward only] or commit",
				"do not create tag\ngit pull origin/main,or deploy to staging",
				'do not git -C "repo path" pull origin main or commit',
				"do not git pull origin tag v1 or deploy to staging",
				"do not download https://example.com/file?a=1&b=2 or deploy to staging",
				"do not pip install requests>=2,<3 or commit",
				"do not pip install . or deploy to staging",
				"do not download assets to /tmp or deploy to staging",
				"do not install pkg to /opt or deploy to staging",
				"do not run (pytest -q) or commit",
				"do not run (pytest and lint) or commit",
				"do not run (pytest and\nbuild -q) or commit",
				"do not run [pytest, lint] or deploy to staging",
				'do not run "pytest or deploy to staging',
				'do not run "foo)" or commit',
				"do not commit or add a dependency",
				"do not set up dependencies or deploy to staging",
				"do not add a dependency or commit",
				"do not run tests or set up dependencies",
				"without set up dependencies",
				'do not run "add a dependency"',
				'do not run "full authorization"',
				"do not grant full authorization",
				"do not give\nfull authorization or commit",
				"do not git.exe push C:\\repos\\upstream\\ or deploy to staging",
				"do not git.exe push repo\\ or deploy to staging",
				"do not git tag -a v1 or deploy to staging",
				'do not git tag v1 -m "fix" or deploy to staging',
				'do not git tag -l "publish" or deploy to staging',
				'do not git tag "v1"/feature/publish or deploy to staging',
				'do not git tag "v1"/git/feature/publish or deploy to staging',
				'do not git push -o"" origin main --tags or deploy to staging',
				'do not git.exe -C "C:\\repo\\" -c user.name="a\\"b" push origin main or deploy to staging',
				'push, but do not git -C "repo\\" push "C:\\remote\\" main or deploy to staging',
				'push, but do not git -C "repo\\" push "C:\\my remote\\" main or deploy to staging',
				'deploy to staging, but do not git.exe -C "C:\\repo\\" push origin main or deploy to staging; note " unfinished',
				'deploy to staging, git -C "repo\\" push "C:\\remote\\":do not deploy to staging',
				'deploy to staging, git -C "repo\\" push "C:\\remote\\"(do not deploy to staging)',
				`deploy to staging, git -C "repo\\" push "C:\\my remote\\":don't deploy to staging`,
				'deploy to staging, but do not git.exe -C "C:/repo/sub\\" push origin main or deploy to staging; note " unfinished',
				'push, but do not git -C "repo\\" push "C:\\my remote\\" commit/publish or deploy to staging',
				'deploy to staging, but do not git.exe -C "C:\\repo\\" push origin main or deploy to staging; note "see log',
				'deploy to staging, but do not git -C "C:\\repo\\" push origin main or deploy to staging; note "see log',
				'deploy to staging, but do not git -C "a\\" push origin main or deploy to staging; note "see log',
				'publish, but do not git.exe -C "C:\\repo\\" push origin main or publish; note "check status',
				'deploy to staging, but do not git.exe commit -m "C:\\work\\" or deploy to staging; note "unfinished words',
				'deploy to staging, but do not git commit -m "C:\\work\\" or deploy to staging; note "unfinished words',
				'deploy to staging, but do not git branch "C:\\work\\" or deploy to staging; note:"unfinished words',
				'deploy to staging, but do not git.exe -C "C:\\repo\\" push origin main or deploy to staging; note ("check status")',
				'deploy to staging\ndo not git commit -m "C:\\work\\" or deploy to staging "now"',
				'deploy to staging\ndo not git branch "C:\\work\\" or deploy to staging "now"',
				'deploy to staging, but do not git push -o"" or deploy to staging',
				'publish, but do not git push -o"" or publish',
				'deploy to staging, but do not git tag -m"" or deploy to staging',
				'deploy to staging, but do not git commit -m"" or deploy to staging',
			]) {
				const denied = compileExecutionCharter({ objectiveId: "r40-sep-bypass", prompt });
				expect(denied.git).toMatchObject({ commit: false, push: false, create_tag: false, create_branch: false });
				expect(denied.release).toMatchObject({ package_publish: false, deploy_targets: [] });
				expect(denied.acquisition).toMatchObject({
					shell_execution: false,
					package_installs: false,
					network_downloads: false,
				});
			}
			expect(
				compileExecutionCharter({
					objectiveId: "r41-no-downloads",
					prompt: "full authorization, but no downloads",
				}).acquisition.network_downloads,
			).toBe(false);
			expect(
				compileExecutionCharter({
					objectiveId: "r41-do-not-pull-git",
					prompt: "full authorization, do not pull",
				}).acquisition,
			).toMatchObject({ network_downloads: true, package_installs: true });
			expect(
				compileExecutionCharter({
					objectiveId: "r41-do-not-pull-image",
					prompt: "full authorization, do not pull the image",
				}).acquisition,
			).toMatchObject({ network_downloads: false, package_installs: false });
			for (const target of ["an image", "a binary", "an archive"]) {
				const denied = compileExecutionCharter({
					objectiveId: "r42-asset-pull",
					prompt: `full authorization, do not pull ${target}`,
				});
				expect(denied.acquisition).toMatchObject({ package_installs: false, network_downloads: false });
			}
			const gitPull = compileExecutionCharter({
				objectiveId: "r42-git-pull",
				prompt: "full authorization, do not pull origin/download or deploy to staging",
			});
			expect(gitPull.acquisition).toMatchObject({ package_installs: true, network_downloads: true });
			expect(gitPull.release.deploy_targets).toEqual([]);
			const twoPartPull = compileExecutionCharter({
				objectiveId: "r42-git-pull-remote-and-ref",
				prompt: "full authorization, do not git pull origin download or deploy to staging",
			});
			expect(twoPartPull.acquisition).toMatchObject({ package_installs: true, network_downloads: true });
			expect(twoPartPull.release.deploy_targets).toEqual([]);
			for (const prompt of [
				"git pull origin publish",
				"git pull --rebase origin publish",
				"pull origin publish",
				"git -C repo pull origin publish",
				"git -C publish pull origin main",
				'git -C "repo path" -c user.name=publish pull origin main',
				"git --git-dir /tmp/publish pull origin main",
				"git --work-tree /tmp/publish --no-pager pull origin main",
				"git --git-dir=/tmp/publish pull origin main",
				"git --git-dir=/tmp/publish,repo pull origin main",
				"git --work-tree /tmp/my\\ publish pull origin main",
				'git --work-tree "/tmp/\\" publish" pull origin main',
				"git -C my\\ publish pull origin main",
				"git pull origin feature(publish)",
				"git pull origin feature(no-publish)",
				"git pull origin feature\\(publish\\)",
				"git pull origin feature{publish}",
				"git -C C:\\work\\publish\\ pull origin main",
				"git -C C:\\work\\publish\\ --no-pager pull origin main",
				"git.exe -C .\\ pull origin publish",
				"git.exe -C repo\\ pull origin publish",
				"git -C .\\ publish pull origin main",
				"git -C \\\\host\\publish\\ pull origin main",
				"git -C /tmp/my\\ -publish pull origin main",
				"git -C /tmp/my\\ pull-request/publish pull origin main",
				'git -C "C:\\work\\publish\\" pull origin main',
				'git -C "\\\\host\\publish\\" pull origin main',
				"git -c core.worktree=C:\\work\\publish\\ pull origin main",
				'git -c core.worktree="C:\\work\\publish\\" pull origin main',
				'git.exe -c user.name="a\\" publish" pull origin main',
				'git.exe -C "C:\\work\\publish\\" -c user.name="a\\" publish" pull origin main',
				'"./git" pull origin publish',
				'"tools\\git.exe" pull origin publish',
				"bin/publish/git pull origin main",
				'"tools/Git Tools/git" pull origin publish',
				'git -c "core.worktree=C:\\work\\publish\\" pull origin main',
				'git.exe -c "core.worktree=C:\\work\\publish\\" pull origin main',
				'git.exe -C ".\\work\\publish\\" pull origin main',
				'git -c "core.worktree=\\\\host\\publish\\" pull origin main',
				'git -C "publish\\" pull origin main',
				'git.exe -C "publish\\" pull origin main',
				'git -C "my repo\\publish\\" pull origin main',
				'git -C "publish\\" -c user.name="Jane Doe" pull origin main',
				'git.exe -C "publish\\" pull origin "main"',
				'git -c core.worktree="publish\\" pull origin "main"',
				"publish\\git.exe pull origin main",
				'git -c user.name="a\\b\\" publish" pull origin main',
				'git.exe -c user.name="a\\b\\" publish" pull origin main',
				'git.exe -c x=\\\\"a publish" pull origin main',
				"git pull git.no publish-docs",
				'git --work-tree "/tmp/\\" -publish" pull origin main',
				'git -C "a\\" -publish" pull origin main',
				'git -C "a\\" --publish" pull origin main',
				'git -C "a\\" --publish foo" pull origin main',
				'git -C "a\\" -c x=publish" pull origin main',
				'git -C "a\\" -cx=publish" pull origin main',
				'git.exe -C "publish\\" -c"user.name=Jane Doe" pull origin main',
				'git -C "publish\\" -C"sub dir" pull origin main',
			]) {
				const result = compileExecutionCharter({ objectiveId: "r42-pull-ref", prompt: `${prompt} and commit` });
				expect(result.release.package_publish).toBe(false);
				expect(result.git.commit).toBe(true);
			}
			for (const prompt of [
				"push, git pull origin/main don't push",
				"push, git pull origin/main(do not push)",
				"push, git pull origin/main( do not push )",
				"push, git pull origin/main[don't push]",
				"push, git pull origin/main foo(bar; do not push",
				"push, git pull origin/main foo(bar; do not push)",
				"push, git pull origin/main ref{1; never push}",
				"push, git pull origin/main foo(bar:do not push)",
				"push, git pull origin/main foo(bar/do not push)",
				"push, git pull origin/main foo(bar:don't push)",
				"push, git pull origin/main foo(bar:do\nnot push)",
				"push, git pull origin/main foo(bar.do\u00a0not push)",
				"push, create tag\ngit pull origin/main(foo:do not push)",
				"push, 'don't push and /usr/bin/git' pull origin main",
				"push; don't push feature/git' pull origin main",
				'push, "do not push; /usr/bin/git" pull origin main',
				'push, "do not push /usr/bin/git" pull origin main',
				"push, git pull origin/main foo(bar:no git push)",
				"push, git pull origin/main foo(bar:do not git pull origin main or push)",
				"push, but do not git push origin main --tags",
				"push, but do not git push origin main refs/tags/v1",
				"push, but do not git push origin main tag v1",
				'push, but do not git push -o "skip tag" origin main',
				"push, but do not git push origin main --delete refs/tags/v1",
				"push, but do not git push --repo origin main --tags",
				"push, but do not git push tag/v1",
				"push, git push origin/main foo:do not push",
				"push, git push origin/main foo:never push/commit",
				"push, git push origin foo:never git pull origin main or push",
				`push, git pull origin foo:never${" ".repeat(100)}push`,
				`push, git pull origin foo:do${" ".repeat(100)}not push`,
				"push, git pull origin foo:never git -C repo push",
				"push, git pull origin foo:never git.exe push",
				'push, git pull origin foo:do not git -C "my working directory" -c x=y --no-pager push',
				"push, git pull origin foo:never /usr/bin/git push",
				"push, git pull origin foo:don't push",
				"push, but do not git push --force-with-lease origin main --tags",
				"push, but do not git push --signed origin main refs/tags/v1",
				'push, but do not git push "--repo=origin" main --tags',
				"push, but do not git push tags main",
				"push, but do not git push git\ntag v1",
				"push, git pull origin a:don't:never push",
				"push, git pull origin a:don't(never push)",
				"push, git pull origin İ:don't push",
				"push, git pull origin İ:DON'T:never push",
				"push, but do not git push --all --tags",
				"push, but do not git push origin --all --tags",
				"push, but do not git push --branches --tags",
				"push, but do not git push --mirror --tags",
				"push, but do not git push tag v1 main",
				"push, but do not git push tag v1 origin/main",
				"push, but do not git push tags --all",
				"push, but do not git push tag --all",
				"push, but do not git push tag --branches",
				'push, but do not git push tag "--mirror"',
				"push, git push origin foo\\'bar:never push",
				"push, git push origin foo\\'bar(do not push)",
				"push, git push origin foo\\`bar:never push",
				"push, git.exe push C:\\repos\\upstream\\ do not push",
				"push, git push C:\\repos\\upstream\\ do not push",
				"push, but do not git.exe push repo\\ main --tags",
				"push, git push C:\\ do not push",
				"push, git push C:\\repo\\(never push)",
				"push, but do not git push tag --no-tags main",
				"push, but do not git push tag --force main",
				"push, but do not git push tag -u main",
				"push, but do not git push tag -o skip main",
				'push, but do not git push tag "v1"/main --all',
				"push, but do not git push tag --no-tags",
				"push, but do not git push tags --no-tags",
				"push, but do not git push tags --tags --no-tags",
				"push, git -C repo(do not push)",
				'push, git -C "repo"(do not push)',
				"push, git -C repo:do not push",
				"push, git -C repo:never push",
				"push, git -C repo:don't push",
				"push, git -C repo,do not push",
				"push, git -C repo(never push)",
				"push, git -C repo,never push",
				"push, git -C repo:no push",
				"push, git -C repo:without push",
				"push, but do not git -C repo:do push",
				"push, git tag v1:do not push",
				"push, git tag:do not push",
				"push, git tag -a:never push",
				"push, git tag v1:don't push",
				"push, git tag -a v1:never push",
				"push, git tag v1 refs/heads/foo:never push",
				"push, git push tag v1:do not push",
				"push, git -C repo:don't push and don't commit",
				"push, git -C repo:don't push 'origin'",
				"push, git.exe -C repo:don't push 'origin'",
				"push, git -C repo(don't push) and don't commit",
				'push, but do not git push -o"" origin main --tags',
				'push, but do not git push -qo"" origin main --tags',
				'push, but do not git push -o"" origin main refs/tags/v1',
				`push, but do not git push -o"''" origin main --tags`,
				`push, but do not git push -qo'""' origin main --tags`,
				'push, but do not git.exe push --tags "C:\\repo\\" main -o "foo"',
				'push, but do not git push --tags "C:\\repo\\" main -o "foo"',
				'push, but do not git.exe push --tags "C:\\repo\\" main -o "foo".',
				'push, but do not git push --tags "C:\\repo\\" main -qo"foo"!',
				'push, but do not git.exe push --tags "C:\\repo\\" main -o "foo"...',
				'push, but do not git push --tags "C:\\repo\\" main; note "unfinished',
				'push, but do not git push --tags "C:\\repo\\" main; note " unfinished',
				'push, but do not git -C "repo\\" push "C:\\remote\\" main',
				'push, but do not git -C "repo\\" push "C:\\my remote\\" main',
				'push, git -C "repo\\" push -o "C:\\work\\":never push',
				'push, but do not git push --force-with-lease=main --tags "C:\\repo\\" main; note " ',
				'push, but do not git push -o skip --tags "C:\\repo\\" main; note " ',
				'push, but do not git push --push-option "skip ci" --tags "C:\\repo\\" main; note " unfinished',
				'push, but do not git.exe -C "C:/repo/sub\\" push origin main; note " unfinished',
				'push, but do not git.exe -C "C:\\repo\\" push origin main; note "unfinished words',
				`push, git -C "repo\\" push "C:\\my remote\\":don't push.`,
				'push, but do not git.exe -C "C:\\repo\\" push origin main; note "check status',
				'push, but do not git.exe -C "C:\\repo\\" push origin main; note " status',
				'push, but do not git.exe -C "C:\\repo\\" push origin main;" status',
				'push, git pull origin/main:do not git.exe -C "C:\\repo\\" push origin main; note "check status',
				'push, but do not git push -o"" "C:\\repo\\" main; note " unfinished',
				'push, but do not git push -o "C:\\work\\" refs/tags/v1; note "unfinished words',
				'push, but do not git.exe -C "C:\\repo\\" push origin main; note:"check status',
				'push, but do not git.exe -C "C:\\repo\\" push origin main; note {"check":"status"}',
				'push, but do not git -C "C:\\repo\\" push origin main; note ("check status")',
				"push, git push -o never push",
				"push, git push --push-option do not push",
				'push\ndo not git commit -m "C:\\work\\" or push "now"',
				"push, git tag -m do not push",
				"push, git commit -m do not push",
				"push, but do not git commit -S1234567F or push",
				"push, but do not git commit -aS1234567C or push",
				"push, git commit -m never push",
				'push, git commit -m "C:\\work\\" -m never push; note "unfinished',
				"push, git tag -m no push",
				`push, git commit -m DO${" ".repeat(128)}NOT push`,
			]) {
				expect(compileExecutionCharter({ objectiveId: "r43-pull-denial", prompt }).git.push).toBe(false);
			}
			expect(
				compileExecutionCharter({
					objectiveId: "r44-pull-mid-bracket-neg",
					prompt: "commit, git pull origin/main foo(bar:never commit)",
				}).git.commit,
			).toBe(false);
			const refspecNo = compileExecutionCharter({
				objectiveId: "r44-refspec-no-deploy",
				prompt: "do not push origin HEAD:no-deploy or deploy to staging",
			});
			expect(refspecNo.git.push).toBe(false);
			expect(refspecNo.release.deploy_targets).toEqual([]);
			for (const ref of ["HEAD:no", "HEAD:never", "HEAD:no/release", "feature.no", "HEAD:without"]) {
				for (const prompt of [
					`do not push origin ${ref} or deploy to staging`,
					`do not push ${ref} to origin or deploy to staging`,
				]) {
					const charter = compileExecutionCharter({ objectiveId: "r45-refspec-ending", prompt });
					expect(charter.git.push).toBe(false);
					expect(charter.release.deploy_targets).toEqual([]);
				}
			}
			expect(
				compileExecutionCharter({ objectiveId: "r45-escaped-space", prompt: "git -C my\\ pull push" }).git.push,
			).toBe(true);
			expect(
				compileExecutionCharter({
					objectiveId: "r46-repeated-escaped-quotes",
					prompt: `${'git.exe -c x=\\"word '.repeat(128)}status and commit`,
				}).git.commit,
			).toBe(true);
			expect(
				compileExecutionCharter({
					objectiveId: "r47-unconfirmed-comma-deploy",
					prompt: "do not commit, git push origin:never deploy to staging",
				}),
			).toMatchObject({ git: { commit: false, push: true }, release: { deploy_targets: [] } });
			expect(
				compileExecutionCharter({
					objectiveId: "r47-unconfirmed-comma-push",
					prompt: "push, do not commit, git push origin:never push",
				}).git,
			).toMatchObject({ commit: false, push: false });
			expect(
				compileExecutionCharter({
					objectiveId: "r47-unconfirmed-comma-branch",
					prompt: "do not commit, push origin:never branch, push main",
				}).git,
			).toMatchObject({ commit: false, create_branch: false });
			expect(
				compileExecutionCharter({
					objectiveId: "r47-unconfirmed-comma-paren",
					prompt: "do not commit, git push origin(foo:never deploy to staging, build, and publish)",
				}),
			).toMatchObject({
				git: { commit: false },
				release: { deploy_targets: [], package_publish: false },
				acquisition: { shell_execution: false },
			});
			expect(
				compileExecutionCharter({
					objectiveId: "r47-unconfirmed-comma-linear",
					prompt: `do not commit${", git push origin:never push".repeat(128)}`,
				}).git,
			).toMatchObject({ commit: false, push: false });
			expect(
				compileExecutionCharter({ objectiveId: "r47-nl-git-commit-push", prompt: "do not git commit\ngit push" })
					.git,
			).toMatchObject({ commit: false, push: true });
			expect(
				compileExecutionCharter({ objectiveId: "r47-nl-git-push-commit", prompt: "do not git push\ngit commit" })
					.git,
			).toMatchObject({ push: false, commit: true });
			expect(
				compileExecutionCharter({
					objectiveId: "r47-nl-git-branch-commit",
					prompt: "do not git branch feature/x\ngit commit",
				}).git,
			).toMatchObject({ create_branch: false, commit: true });
			expect(
				compileExecutionCharter({ objectiveId: "r47-nl-run-git-push", prompt: "do not run tests\ngit push" }),
			).toMatchObject({ acquisition: { shell_execution: false }, git: { push: true } });
			for (const [prompt, expected] of [
				[
					"do not git commit, (git push, publish)",
					{ git: { commit: false, push: true }, release: { package_publish: true } },
				],
				[
					"do not (git commit), (git push, publish)",
					{ git: { commit: false, push: true }, release: { package_publish: true } },
				],
				[
					"do not git commit, (git push or publish)",
					{ git: { commit: false, push: true }, release: { package_publish: true } },
				],
				[
					"do not (git commit), (git push or publish)",
					{ git: { commit: false, push: true }, release: { package_publish: true } },
				],
				[
					"do not git commit, git push, (deploy to staging, publish)",
					{ git: { commit: false, push: true }, release: { package_publish: true, deploy_targets: ["staging"] } },
				],
				[
					"do not (git commit, (git push or publish))",
					{ git: { commit: false, push: false }, release: { package_publish: false } },
				],
				[
					"do not ((git commit, git push), publish)",
					{ git: { commit: false, push: false }, release: { package_publish: false } },
				],
				["publish, do not (git commit, publish.)", { git: { commit: false }, release: { package_publish: false } }],
				['git commit -m ... -m "deploy to prod"', { git: { commit: true }, release: { deploy_targets: [] } }],
			] as const) {
				expect(compileExecutionCharter({ objectiveId: "r58-grouped-and-punct", prompt })).toMatchObject(expected);
			}
			for (const [prompt, git] of [
				["do not run tests\ncreate tag v1.", { create_tag: true }],
				["do not (git commit) or publish", { commit: false }],
				["do not (git commit or git push) or publish", { commit: false, push: false }],
				["do not (git commit, git push)", { commit: false, push: false }],
				["do not (git commit, git push, publish)", { commit: false, push: false }],
				["do not (git commit), git push", { commit: false, push: true }],
				["do not (git commit, (git push or publish))", { commit: false, push: false }],
				["do not ((git commit, git push), publish)", { commit: false, push: false }],
				["do not (git commit; git push)", { commit: false, push: false }],
				["do not git commit; git push", { commit: false, push: true }],
				["push, do not (git commit, git push.)", { commit: false, push: false }],
				["push, do not (git commit, git push?!)", { commit: false, push: false }],
				["push, do not (git commit, (git push).)", { commit: false, push: false }],
				["do not (git commit; ((git push)?!).) or publish", { commit: false, push: false }],
				["do not git commit, (git push.)", { commit: false, push: true }],
				["push, do not (git commit. push)", { commit: false, push: true }],
				["(do not git commit) and push", { commit: false, push: true }],
				["push, git commit -m never (git -C repo push origin main)", { push: false }],
				[`git commit -m ${"!".repeat(4096)}x -m "publish"`, { commit: true }],
				["do not git commit\npush.", { commit: false, push: true }],
				["push, but do not git push\ngit tag v1", { push: false, create_tag: true }],
				["git branch feature/commit", { create_branch: true, commit: false }],
				["git commit -m tag v1", { commit: true, create_tag: false }],
				["git push origin tag v1", { push: false, create_tag: false }],
				["git push origin v1:refs/tags/v1", { push: false, create_tag: false }],
				["git push origin +refs/tags/v1", { push: false, create_tag: false }],
				['git push origin "refs/tags/v1"', { push: false, create_tag: false }],
				["git push origin '+refs/tags/v1'", { push: false, create_tag: false }],
				["git push origin publish:no", { push: true }],
				["git push publish:never commit", { push: true, commit: false }],
				['git -c "user.name=a\\" push now" pull origin main', { push: false }],
				["git push origin feature/publish", { push: true }],
				['git commit -m "publish and install dependencies"', { commit: true }],
				["do not git commit\npush).", { commit: false, push: true }],
				[`do not git commit\npush${"!".repeat(128)}`, { commit: false, push: true }],
				[`do not git commit\n${"!".repeat(128)}x and push`, { commit: false, push: false }],
				[`git push origin foo:never${" ".repeat(85)}commit-msg`, { push: true, commit: false }],
				['git push --push-option="skip tag" origin refs/tags/v1', { push: false, create_tag: false }],
				['git push -qo "skip tag" origin refs/tags/v1', { push: false, create_tag: false }],
				['git push origin "--tags"', { push: false, create_tag: false }],
				["git push origin --tags --no-tags", { push: true, create_tag: false }],
				["git push tags feature/publish", { push: true, create_tag: false }],
				["git push tag v1 --push-option=publish", { push: false, create_tag: true }],
				['git -C "./tmp/\\" push now" pull origin main', { push: false }],
				['git -c core.worktree="../tmp/\\" push now" pull origin main', { push: false }],
				['git -C "a\\" -commit" pull origin main', { commit: false }],
				['git -C "a\\" push now" pull origin main', { push: false }],
				['git -c core.worktree="a\\" push now" pull origin main', { push: false }],
				['git -C "a\\" push now " pull origin main', { push: false }],
				['git -C "a\\" push key=" pull origin "main"', { push: false }],
				["git push tag publish to origin", { push: false, create_tag: false }],
				["git push the git tag publish", { push: false, create_tag: false }],
				["git push tag --push-option=publish", { push: false, create_tag: false }],
				["git push -o skip\\ ci origin refs/tags/v1", { push: false, create_tag: false }],
				["git push -o skip\\ and origin refs/tags/v1", { push: false, create_tag: false }],
				["git pull origin a:don't. commit", { commit: true }],
				["git push tags to origin", { push: false, create_tag: false }],
				["git push the tag to origin", { push: false, create_tag: false }],
				["git push tag publish", { push: false, create_tag: false }],
				['git push --PUSH-OPTION "skip" origin refs/tags/v1', { push: false, create_tag: false }],
				[`git pull git ${"--a=x:no --b=/git ".repeat(128)}status and commit`, { commit: true }],
				["git push git.no publish-docs", { push: true }],
				["git push origin HEAD:no commit-msg", { push: true, commit: false }],
				["git push tag/publish", { push: true }],
				["git push tag-publish", { push: true }],
				["git push tag:publish", { push: true }],
				["git push tag.commit", { push: true, commit: false }],
				["git push tags/install", { push: true }],
				["git push origin refs/tags/v1:refs/heads/main", { push: true, create_tag: false }],
				['git --work-tree "/tmp/\\" push now" pull origin main', { push: false }],
				['git -c core.worktree="/tmp/\\" push now" pull origin main', { push: false }],
				['git -c "core.worktree=/tmp/\\" push now" pull origin main', { push: false }],
				["git.exe push C:\\repos\\upstream\\ and commit", { push: true, commit: true }],
				["git.exe push repo\\ and commit", { push: true, commit: true }],
				["git.exe push repo\\ refs/tags/v1", { push: false, create_tag: false }],
				["git push --repo=C:\\repo\\ and commit", { push: true, commit: true }],
				['git.exe push "C:\\repo\\" refs/tags/v1 -o "foo"', { push: false, create_tag: false }],
				['git push "C:\\repo\\" refs/tags/v1 -o "foo"', { push: false, create_tag: false }],
				['git.exe -C "C:\\work\\publish\\" -c user.name="a\\"b" pull origin main and commit', { commit: true }],
				['git.exe push "C:\\repo\\" refs/tags/v1 -o "a\\"b"', { push: false, create_tag: false }],
				['git push "C:\\repo\\" refs/tags/v1 -o "a\\"b"', { push: false, create_tag: false }],
				['git push "C:\\repo\\" refs/tags/v1 -qo"foo"', { push: false, create_tag: false }],
				['git.exe push "C:\\repo\\" refs/tags/v1 -qo"foo"', { push: false, create_tag: false }],
				['git.exe push "C:\\repo\\" refs/tags/v1 -o "  " -o "bar"', { push: false, create_tag: false }],
				['git push "C:\\repo\\" refs/tags/v1 -o "  " -o "bar"', { push: false, create_tag: false }],
				['git.exe push "C:\\repo\\" refs/tags/v1 -o " foo " -o "bar"', { push: false }],
				[`git.exe push "C:\\repo\\" refs/tags/v1 -o " foo " -o '{"ci":"skip"}'`, { push: false }],
				[`git push "C:\\repo\\" refs/tags/v1 -o '{"ci":"skip"}'`, { push: false }],
				['git push "C:\\repo\\" refs/tags/v1 -qo" foo " -o "bar"', { push: false }],
				['git push "C:\\repo\\" refs/tags/v1 --push-option=" foo " -o "bar"', { push: false }],
				['git.exe push "C:\\repo\\" refs/tags/v1 -4o"foo"', { push: false }],
				['git push "C:\\repo\\" refs/tags/v1 -6qo"foo"', { push: false }],
				['git.exe push "C:\\repo\\" "refs/tags/v1".', { push: false }],
				['git push "C:\\repo\\" "refs/tags/v1"?', { push: false }],
				['git push "C:\\repo\\" "refs/tags/v1":never commit', { push: false, commit: false }],
				['git.exe push "C:\\repo\\" refs/tags/v1 -o "C:\\x\\", commit', { push: false, commit: true }],
				['git push "C:\\repo\\" refs/tags/v1 -o "C:\\x\\", commit', { push: false, commit: true }],
				['git.exe push "C:\\repo\\" refs/tags/v1 -o "C:\\x\\".', { push: false }],
				['(git.exe push "C:\\repo\\" refs/tags/v1 -o "C:\\x\\")', { push: false }],
				['git.exe push "C:\\repo\\" refs/tags/v1 -o "foo"...', { push: false }],
				['git push "C:\\repo\\" refs/tags/v1 -o "C:\\x\\"?!', { push: false }],
				['git.exe push "C:\\repo\\" refs/tags/v1; note "unfinished', { push: false }],
				['git.exe push "C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				['git push "C:\\repo\\" "refs/tags/v1"; note " unfinished', { push: false }],
				['git push --repo="C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				['git push -q --force --repo="C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				['git push -o "C:\\work\\" and publish; note " origin refs/tags/v1', { push: false }],
				['git push -o meta--repo="C:\\work\\" and publish; note " origin refs/tags/v1', { push: false }],
				['git push -o --repo="C:\\work\\" and publish; note " origin refs/tags/v1', { push: false }],
				['git push --push-option --repo="C:\\work\\" and publish; note " origin refs/tags/v1', { push: false }],
				['git push "C:\\repo\\" refs/tags/v1; echo "done"|more', { push: false }],
				['git.exe push "C:\\repo\\" refs/tags/v1; git -C "C:\\work\\" publish" pull origin main', { push: false }],
				['git push "C:\\repo\\" refs/tags/v1 -o "C:\\work\\"test"', { push: false }],
				['git.exe push "C:\\repo\\" refs/tags/v1 -o "C:\\work\\" and publish"', { push: false }],
				[`git push "C:\\repo\\" refs/tags/v1 -qo'{"ci":"skip"}'`, { push: false }],
				[`git.exe push "C:\\repo\\" refs/tags/v1${' -o "C:\\x\\"'.repeat(128)}`, { push: false }],
				[`git${' -C "C:\\work\\"'.repeat(128)} pull origin main and commit`, { push: false, commit: true }],
				[`git${' -C "repo\\"'.repeat(128)} push origin main`, { push: true }],
				['git push -o"" origin main --tags', { push: false, create_tag: false }],
				['git push -qo"" origin main refs/tags/v1', { push: false, create_tag: false }],
				['git push -o "" origin main --tags', { push: true, create_tag: false }],
				['git push --push-option="" origin main --tags', { push: true, create_tag: false }],
				['git push -o "C:\\work\\" and publish" origin refs/tags/v1', { push: false, create_tag: false }],
				["git push -o a\\(publish origin refs/tags/v1", { push: false, create_tag: false }],
				['git push tag "v1"/feature/publish', { create_tag: false }],
				["git push tags --no-tags", { push: true, create_tag: false }],
				['git -C "a\\" push key="foo pull origin "main"', { push: false }],
				['git -C "a\\" push obj-c"foo pull origin "main"', { push: false }],
				[`git -C "a\\" push ${"m".repeat(256)}" pull origin main`, { push: false }],
				['git -C "publish\\" -c user.name=" push" pull origin main and commit', { push: false, commit: true }],
				['git -C "repo\\" -c user.name=" push " pull origin "main"', { push: false }],
				['git.exe -C "repo\\" -c user.name=" push " pull origin "main"', { push: false }],
				['git -C "a\\" push now " status "file"', { push: false }],
				['git -C "a\\" push now " status " file"', { push: false }],
				['git -C "a\\" push -o " status " file"', { push: false }],
				['git -C "a\\" push -mu" -c user.name=" Jane Doe" pull origin main', { push: false }],
				['git -C "a\\" push -mu" -c user.name=" Jane Doe " pull origin " main"', { push: false }],
				['git -C "a\\" push -o " status " foo " " bar"', { push: false }],
				['git -C "a\\" push now " status " file " " bar"', { push: false }],
				['git -C "a\\" push now " -c x=" y " -c z=" w" pull origin main', { push: false }],
				[`git -C "a\\" push owner's" pull origin 'main'`, { push: false }],
				[`git -C "a\\" push it's" -c user.name='Jane' pull origin main`, { push: false }],
				['git -C "a\\" push; publish" pull origin main', { push: false }],
				['git -C "a\\" push, publish" pull origin main', { push: false }],
				['git -C "a\\" push; publish " pull origin main', { push: false }],
				['git -C "a\\" push; publish" -c user.name=" Jane Doe" pull origin main', { push: false }],
				['git -C "a\\" push; publish " -c user.name=" Jane Doe " pull origin " main"', { push: false }],
				['git -C "a\\" push, publish=" pull origin main', { push: false }],
				['git -C "a\\" push; publish"x status', { push: false }],
				['git -C "a\\" push; x\\"y"z pull origin main', { push: false }],
				['git -C "a\\" push -o "C:\\work\\" pull origin main', { push: false }],
				['git -C "a\\" push -o "C:\\work\\" status', { push: false }],
				['git -C "a\\" push -o "C:\\work\\" -c x=y pull origin main', { push: false }],
				['git -C "C:\\repo\\" push "D:\\remote\\" main', { push: true }],
				['git -C "repo\\" push "C:\\remote\\" feature/publish', { push: false }],
				['git -C "repo\\" push origin main -o "keep publish private"', { push: true }],
				[
					'commit, do not git -C "a\\" push -o "C:\\work\\" pull origin main or commit',
					{ push: false, commit: false },
				],
				['git -C "a\\" push -o " status " foo \\" inner" " bar"', { push: false }],
				['git -C "a\\" -c x=y push; publish"x pull origin main', { push: false }],
				['git -C "a\\" -c x=y; publish"x pull origin main', { push: false }],
				['git.exe -C "a\\" push; publish"x status', { push: false }],
				['git.exe -C "a\\" push; x\\"y"z pull origin main', { push: false }],
				['git -C "a\\" push -o "C:\\my publish\\" pull origin main', { push: false }],
				['commit, git -C "repo\\" push -o "C:\\work\\":never commit', { push: false, commit: false }],
				['commit, git -C "repo\\" push "C:\\my remote\\":never commit', { push: false, commit: false }],
				['publish, git -C "repo\\" push "C:\\remote\\":never publish', { push: false }],
				['git.exe push --push-option=skip "C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				['git push --force-with-lease=main "C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				['git.exe -C "C:\\work\\publish\\" pull origin main; note " unfinished and commit', { commit: true }],
				['git.exe -C "C:/work/publish\\" pull origin main; note " unfinished and commit', { commit: true }],
				['git -C "C:\\repo\\" push; publish" pull origin main', { push: false }],
				['git.exe -C "C:\\repo\\" push, publish" pull origin main', { push: false }],
				['git -C "C:\\repo\\" push; publish " pull origin main', { push: false }],
				['git -C "C:\\repo\\" push; publish " status', { push: false }],
				['git.exe -C "C:\\repo\\" push; publish "x status', { push: false }],
				['git -C "C:\\repo\\" push; publish "x\\ y status', { push: false }],
				['git -C "C:\\repo\\" push; publish " rev-parse HEAD', { push: false }],
				['git -C "C:\\repo\\" push; publish " fetch origin main', { push: false }],
				['git.exe -C "a\\" push; publish "x status', { push: false }],
				['git -C "a\\" -c x=y push; publish "x pull origin main', { push: false }],
				['git -C "repo\\" push "C:\\my remote\\" commit/publish', { push: false, commit: false }],
				['git -C "repo\\" push "C:\\my remote\\" branch.publish', { push: false, create_branch: false }],
				['git -C "repo\\" push "C:\\my remote\\" tag:publish', { push: false, create_tag: false }],
				[`commit, git -C "repo\\" push "C:\\my remote\\":don't commit`, { push: false, commit: false }],
				[`publish, git -C "repo\\" push -o "C:\\work\\":don't publish`, { push: false }],
				['git -C "repo\\" push origin main -o "C:\\work\\"', { push: false }],
				['git push -o skip "C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				['git.exe push -qo "skip ci" "C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				['git push --push-option skip "C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				['git push --push-option="skip ci" "C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				['git push --force-with-lease="main" "C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				['git push -- "C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				['git push -o skip --repo "C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				['git push --receive-pack "helper" --repo="C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				['git push -o skip "C:\\repo\\" main; note " unfinished', { push: true }],
				[
					'git.exe -C "C:\\work\\publish\\" pull origin main; note "needs help and commit',
					{ push: false, commit: true },
				],
				['git.exe push -o "C:\\work\\" refs/tags/v1; note "unfinished words', { push: false }],
				['git push -o "C:\\work\\" refs/tags/v1; note "unfinished words', { push: false }],
				['git.exe push "C:\\repo\\" refs/tags/v1 -o "C:\\x\\"; note "unfinished words', { push: false }],
				['git push "C:\\repo\\" refs/tags/v1 -o "C:\\x\\"; note "unfinished words', { push: false }],
				['git.exe push -o "C:\\work\\" refs/tags/v1; note " unfinished', { push: false }],
				['git push -o"" "C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				['git.exe push -o"" "C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				['git push -o"" "C:\\repo\\" main; note " unfinished', { push: true }],
				['git push -o"" "C:\\work\\" and publish; note " origin refs/tags/v1', { push: false }],
				['git push -o "C:\\work\\" and publish; note "x origin refs/tags/v1', { push: false }],
				['git.exe push -o "C:\\work\\" main; note "unfinished words', { push: true }],
				['commit, but do not git.exe -C "C:\\repo\\" commit -m "fix"; note "see log', { commit: false }],
				['commit, but do not git pull "C:\\repo\\" or commit; note "unfinished words', { commit: false }],
				['git push -o "C:\\work\\" refs/tags/v1; note:"unfinished words', { push: false }],
				['git push -o skip "C:\\work\\" and publish; note " refs/tags/v1', { push: false }],
				['git push --repo="C:\\work\\" and publish; note " refs/tags/v1', { push: false }],
				['git push origin refs/tags/v1 -o "C:\\work\\" and publish; note "x', { push: false }],
				['git.exe push origin refs/tags/v1 --push-option="C:\\work\\" and publish; note "x', { push: false }],
				['git push -o and "C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				['git push --push-option or "C:\\repo\\" refs/tags/v1; note " unfinished', { push: false }],
				["git push -o and origin main", { push: true }],
				["git push -o never publish", { push: false }],
				['git commit -m "C:\\work\\" -m " and publish"', { commit: true, push: false }],
				['git commit -m "C:\\work\\" -m " and push"', { commit: true, push: false }],
				['git branch "C:\\work\\" " and publish"', { create_branch: true, push: false }],
				['git pull "C:\\work\\" " and push"', { push: false }],
				['commit\ndo not git pull "C:\\work\\" or commit "now"', { commit: false }],
				["git push -o \"C:\\work\\\" and publish 'x\" -o 'y' origin refs/tags/v1", { push: false }],
				['git push -o "C:\\work\\" and publish `x" -o `y` origin refs/tags/v1', { push: false }],
				["git -C \"a\\\" push 'x\" -c user.name='y' pull origin main", { push: false }],
				["git push -o not publish", { push: true }],
				["git push -o do publish", { push: true }],
				["git push --push-option not commit", { push: true, commit: false }],
				["git push -o do install", { push: true }],
				['git tag -m and -m "publish" v1', { create_tag: true }],
				['git tag -m or -m "push" v1', { create_tag: true, push: false }],
				['git tag -m and -l "publish"', { create_tag: false }],
				['git commit -m and -m "publish"', { commit: true, push: false }],
				['git commit -m or -m "push"', { commit: true, push: false }],
				['git commit -m never -m "publish"', { commit: true, push: false }],
				['git push origin refs/tags/v1 -o "C:\\work\\" and publish \'a"b\\\'', { push: false }],
				['git push -o "C:\\work\\" and publish \'a\\"b" -o \' y \' origin refs/tags/v1', { push: false }],
				['git tag -m no -l "publish"', { create_tag: false }],
				['git push -o without origin refs/tags/v1 -o "publish"', { push: false }],
				['git commit -am and -m "publish"', { commit: true }],
				[`git push origin ${"refs/tags/v1 ".repeat(512)}-o skip`, { push: false }],
				['git -C "a\\" push "x\\" status', { push: false }],
				['git -C "a\\" push "x\\" pull origin main', { push: false }],
				['git push -o "C:\\work\\" and publish "x\\" origin refs/tags/v1', { push: false }],
				['git -C "C:\\repo\\" push; echo "C:\\x\\" pull origin main', { push: false }],
				['git push -o "C:\\work\\" and publish; echo "C:\\x\\" origin refs/tags/v1', { push: false }],
				['git push -o "C:\\work\\" and publish "C:\\x\\" origin refs/tags/v1', { push: false }],
				['git push -o "C:\\work\\" and publish -o "D:\\other\\" origin refs/tags/v1', { push: false }],
				['git push -o "C:\\work\\" and publish -o "ok" -o "D:\\other\\" origin refs/tags/v1', { push: false }],
				['git -C "C:\\repo\\" push -o "ok" -o "D:\\other\\" pull origin main', { push: false }],
				['git.exe -C "C:\\repo\\" push -o "ok" -o "D:\\other\\" pull origin main', { push: false }],
				['git -C "C:\\repo\\" push -o "a b" -o "D:\\other\\" pull origin main', { push: false }],
				['git -C "a\\" push -o "ok" -o "x\\" pull origin main', { push: false }],
				['git.exe -C "C:\\repo\\" push -o "ok" "D:\\remote\\" main', { push: true }],
				['git.exe -C "C:\\repo\\" push -o "a\\"b" -o "D:\\other\\" pull origin main', { push: false }],
				['git.exe -C "C:\\repo\\" push -o "a\\" b" -o "D:\\other\\" pull origin main', { push: false }],
				[`git.exe -C "C:\\repo\\" push ${'-o "ok" '.repeat(32)}-o "D:\\other\\" pull origin main`, { push: false }],
				['git.exe -C "C:\\repo\\" push "D:\\remote\\" main; '.repeat(128), { push: true }],
				// In the POSIX reading the apparent push is inside the -C value, even with -o.
				['git -C " repo\\" push -o " build\\" origin main; '.repeat(128), { push: false }],
				['git -C " repo\\" push " x\\" origin main; '.repeat(128), { push: false }],
				['git -C " repo\\" push " build\\" origin main; '.repeat(128), { push: false }],
				['git -C " repo\\" push " publish\\" origin main; '.repeat(128), { push: false }],
				['git -C " repo" push -o " build" origin main; '.repeat(128), { push: true }],
				['git.exe -C "C:\\repo\\" push -o "ok " a\\" -o "D:\\other\\" pull origin main', { push: false }],
				['git commit -m "publish"! -m "push"', { commit: true, push: false }],
				['git commit -m done. -m "publish"', { commit: true }],
				['git -C "C:\\repo\\" push -o "build\\" pull origin main', { push: false }],
				['git.exe -C "C:\\repo\\" push -o "build\\" pull origin main', { push: false }],
				['git -C "C:\\repo\\" push -o "ok" -o "build\\" pull origin main', { push: false }],
				['git -C "C:\\repo\\" push -o "my build\\" pull origin main', { push: false }],
				['git -C "C:\\repo\\" push -o "D:\\other\\" -P pull origin main', { push: false }],
				['git -C "C:\\repo\\" push -o "D:\\other\\" -p status', { push: false }],
				['git commit -m ! -m "publish"', { commit: true }],
				['git commit -m done! -m "publish"', { commit: true }],
				['git commit -mdone! -m "publish"', { commit: true }],
				['git commit -m! -m "publish"', { commit: true }],
				['git commit -m... -m "push"', { commit: true, push: false }],
				['git commit --message=done! -m "push"', { commit: true, push: false }],
				['git commit -m ? -m "push"', { commit: true, push: false }],
				['git push -o ! -o "publish" origin refs/tags/v1', { push: false }],
				['git tag -m ! -m "publish" v1', { create_tag: true }],
				['git -C "C:\\repo\\" push -o "D:\\other\\" pull origin main', { push: false }],
				['git.exe -C "C:\\repo\\" push -o "D:\\other\\" pull origin main', { push: false }],
				['git.exe -C "C:\\repo\\" push "D:\\remote\\" -u main', { push: true }],
				['git tag --format and -l "publish"', { create_tag: false }],
				['git tag --points-at and --format "push"', { create_tag: false, push: false }],
				[
					'git.exe push origin main -o "C:\\work\\"(do not commit); note "unfinished',
					{ push: true, commit: false },
				],
				['git.exe push origin main -o "C:\\work\\":never commit; note "unfinished', { push: true, commit: false }],
				['git.exe commit -m "C:\\work\\":never push; note "unfinished', { commit: true, push: false }],
				["git -C /tmp/repo,publish status and commit", { commit: true }],
				["git -C and -C publish status", { push: false }],
				['git -C repo:never commit -m "publish"', { commit: false }],
				["git -C repo:never push origin publish", { push: false }],
				["git -C repo:don't push origin publish", { push: false }],
				["git.exe -C repo:don't commit -m 'publish'", { commit: false }],
				['git -C repo:do not commit -m "publish"', { commit: false }],
				['git -C "a\\" push key=" log --grep="fix"', { push: false }],
				['git tag -a v1 -m "publish and deploy to staging"', { create_tag: true }],
				['git tag -l "publish"', { create_tag: false }],
				["git tag -d v1", { create_tag: false }],
				["git tag -n1 v1", { create_tag: false }],
				["git tag --DELETE v1", { create_tag: false }],
				["git tag\ngit commit", { create_tag: false, commit: true }],
				["git tag --contains=HEAD v1", { create_tag: false }],
				["git tag --points-at HEAD v1", { create_tag: false }],
				[`${"git tag v1 ".repeat(128)}and commit`, { create_tag: true, commit: true }],
				['git tag -am "delete" v1', { create_tag: true }],
				["git tag -a publish", { create_tag: false }],
				['git tag "v1"/feature/publish', { create_tag: false }],
				['git tag -a "v1"/feature/publish', { create_tag: false }],
				['git tag "v1"/git/feature/publish', { create_tag: false }],
				['git push tag "v1"/git/feature/publish', { create_tag: false }],
				["git tag:never commit", { create_tag: false, commit: false }],
				["git tag v1:never commit", { create_tag: true, commit: false }],
				["git push tag v1:never commit", { create_tag: true, commit: false }],
				["push, git -C repo:don't push and don't commit", { push: false, commit: false }],
				["push, git -C repo(don't push) and don't commit", { push: false, commit: false }],
				['git -C "publish" status and commit', { commit: true }],
				['"tools/Git Tools/git" -C "a\\" push now " status', { push: false }],
				["use git --no-pager to push", { push: true }],
				[`${"git -C x ".repeat(128)}status and commit`, { commit: true }],
			] as const) {
				expect(compileExecutionCharter({ objectiveId: "r47-argument-scope", prompt })).toMatchObject({
					git,
					release: { package_publish: false },
					acquisition: { shell_execution: false, package_installs: false },
				});
			}
			for (const prompt of [
				"push, but do not git push tags to origin",
				"push, but do not git push the tags to origin",
			]) {
				expect(compileExecutionCharter({ objectiveId: "r48-tag-only-push", prompt }).git.push).toBe(true);
			}
			expect(
				compileExecutionCharter({
					objectiveId: "r44-pull-backslash-redos",
					prompt: `git -C ${"\\".repeat(64)} status and commit`,
				}).git.commit,
			).toBe(true);
			expect(
				compileExecutionCharter({
					objectiveId: "r43-pull-mid-bracket",
					prompt: "commit, git pull origin/main ref[1; never commit]",
				}).git.commit,
			).toBe(false);
			for (const prompt of [
				"git pull origin/main\nthe binary is ready",
				"pull origin/main\nthe image is local",
				"git pull origin/main\narchive the logs",
			]) {
				expect(
					compileExecutionCharter({ objectiveId: "r43-pull-asset-isolation", prompt }).acquisition
						.network_downloads,
				).toBe(false);
			}
			expect(
				compileExecutionCharter({
					objectiveId: "r43-pull-asset-full-auth",
					prompt: "full authorization, do not git pull origin/main\nthe image is fine",
				}).acquisition,
			).toMatchObject({ package_installs: true, network_downloads: true });
			expect(
				compileExecutionCharter({ objectiveId: "r43-pull-tag", prompt: "git pull origin tag v1", admission }).git
					.create_tag,
			).toBe(false);
			for (const prompt of [
				"create tag\ngit pull origin main",
				"tag and push\ngit pull origin/main",
				"deploy to\ngit pull",
				'create tag "publish git pull"',
				'create tag "commit git pull"',
			]) {
				const charter = compileExecutionCharter({ objectiveId: "r44-pull-target", prompt, admission });
				expect(charter.git).toMatchObject({ create_tag: false, push: false, commit: false });
				expect(charter.delivery.git.tag).toBe(false);
				expect(charter.release).toMatchObject({ package_publish: false, deploy_targets: [] });
			}
			const explicitMarkerName = compileExecutionCharter({
				objectiveId: "r44-explicit-marker-name",
				prompt: "create tag __pi_pull_action__ and deploy to __pi_tag_action__",
				admission,
			});
			expect(explicitMarkerName.delivery.git.tag).toMatchObject({ exact: true, name: "__pi_pull_action__" });
			expect(explicitMarkerName.release.deploy_targets).toEqual(["__pi_tag_action__"]);
			const tagAfterDeploy = compileExecutionCharter({
				objectiveId: "r44-tag-target",
				prompt: "deploy to\ncreate tag v1",
				admission,
			});
			expect(tagAfterDeploy.delivery.git.tag).toMatchObject({ exact: true, name: "v1" });
			expect(tagAfterDeploy.release.deploy_targets).toEqual([]);
			expect(
				compileExecutionCharter({
					objectiveId: "r43-non-pull-options",
					prompt: `git ${"-C ".repeat(64)}status and commit`,
				}).git.commit,
			).toBe(true);
			expect(
				compileExecutionCharter({
					objectiveId: "r43-non-pull-long-options",
					prompt: `git ${"--git-dir ".repeat(64)}status and commit`,
				}).git.commit,
			).toBe(true);
			for (const [prompt, check] of [
				[
					"push, git pull origin/main (do not push)",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.git.push).toBe(false),
				],
				[
					"commit, git pull origin/main\n(do not commit)",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.git.commit).toBe(false),
				],
				[
					"deploy to staging, git pull origin/main (do not deploy to staging)",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.release.deploy_targets).toEqual([]),
				],
				[
					"publish, git pull origin/main (never publish)",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.release.package_publish).toBe(false),
				],
				[
					"push, git pull origin/main [don't push]",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.git.push).toBe(false),
				],
				[
					"full authorization, do not pull origin download or deploy to staging",
					(c: ReturnType<typeof compileExecutionCharter>) => {
						expect(c.acquisition).toMatchObject({ package_installs: true, network_downloads: true });
						expect(c.release.deploy_targets).toEqual([]);
					},
				],
				[
					"git pull\nfull authorization",
					(c: ReturnType<typeof compileExecutionCharter>) =>
						expect(c.acquisition).toMatchObject({
							package_installs: true,
							network_downloads: true,
							shell_execution: true,
						}),
				],
				[
					"git pull\nadd a dependency",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.acquisition.package_installs).toBe(true),
				],
				[
					"git pull\nset up dependencies",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.acquisition.package_installs).toBe(true),
				],
				[
					"do not set up dependencies",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.acquisition.package_installs).toBe(false),
				],
				[
					"open a pull request and commit",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.git.commit).toBe(true),
				],
			] as const) {
				check(compileExecutionCharter({ objectiveId: "r42-pull-boundary", prompt }));
			}
			expect(
				compileExecutionCharter({
					objectiveId: "r42-pull-newline-tag",
					prompt: "do not git pull\ncreate tag v1",
					admission,
				}).delivery.git.tag,
			).toMatchObject({ exact: true, name: "v1", push: false });
			for (const prompt of ["full authorization, do not run tests", "do not run pytest -q"]) {
				const denied = compileExecutionCharter({
					objectiveId: "r42-shell-denial",
					prompt,
					initialGrants: { acquisition: { shell_execution: true } },
				});
				expect(denied.acquisition.shell_execution).toBe(false);
			}
			for (const prompt of [
				"do not run pytest -q; commit",
				"do not install @scope/pkg, but commit",
				"do not run tests. Commit",
				'do not run "pytest". Commit',
				"(do not run pytest) and commit",
				"do not pull origin/main. Commit",
			]) {
				expect(compileExecutionCharter({ objectiveId: "r42-independent-command", prompt }).git.commit).toBe(true);
			}
			const independent = compileExecutionCharter({
				objectiveId: "r41-semicolon",
				prompt: "do not tag and/or push origin/main; commit and deploy to staging",
			});
			expect(independent.git.commit).toBe(true);
			expect(independent.release.deploy_targets).toEqual(["staging"]);
			for (const [prompt, check] of [
				[
					"tag and push v1\nadd a dependency",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.acquisition.package_installs).toBe(true),
				],
				[
					"tag and push v1\nset up dependencies",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.acquisition.package_installs).toBe(true),
				],
				[
					"tag and push v1\ngive full authorization",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.acquisition.shell_execution).toBe(true),
				],
				[
					"tag and push v1\nfull authorization",
					(c: ReturnType<typeof compileExecutionCharter>) =>
						expect(c.acquisition).toMatchObject({
							package_installs: true,
							network_downloads: true,
							shell_execution: true,
						}),
				],
				[
					"tag and push v1\nrun tests",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.acquisition.shell_execution).toBe(true),
				],
				[
					"tag and push v1\ninstall dependencies",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.acquisition.package_installs).toBe(true),
				],
				[
					"tag and push v1\ncommit",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.git.commit).toBe(true),
				],
				[
					"tag and push v1\ngit commit",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.git.commit).toBe(true),
				],
				[
					"tag and push v1\ndeploy to staging",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.release.deploy_targets).toEqual(["staging"]),
				],
				[
					"tag and push v1\nnpm publish",
					(c: ReturnType<typeof compileExecutionCharter>) => expect(c.release.package_publish).toBe(true),
				],
			] as const) {
				const allowed = compileExecutionCharter({
					objectiveId: "r40-multiline-allow",
					prompt,
					admission: { upstream: { remote: "origin", ref: "main" }, baselineDirty: false, detached: false },
				});
				expect(allowed.delivery.git.tag).toMatchObject({ exact: true, name: "v1", push: true });
				check(allowed);
			}

			// R35 #1: long comma-separated negated push list without a conjunction completes without catastrophic backtracking.
			const longNegatedPushPrompt = `do not ${Array.from({ length: 30 }, () => "push the branch").join(", ")}`;
			const longStartMs = Date.now();
			const longRes = await dispatchTagCase("r35-long-comma-negated-push", longNegatedPushPrompt);
			expect(Date.now() - longStartMs).toBeLessThan(1_000);
			expect(longRes.charter.git.commit).toBe(false);
			expect(longRes.charter.git.create_tag).toBe(false);
			expect(longRes.charter.git.push).toBe(false);
			expect(longRes.charter.delivery.git.push).toBe(false);
			expect(longRes.charter.delivery.git.tag).toBe(false);
			expect(longRes.charter.release.deploy_targets).toEqual([]);
			expect(longRes.counts).toMatchObject({ commit: 0, tag: 0, pushTag: 0, push: 0, deploy: 0 });

			// R36 #1: repeated independent denials complete in linear time without backtracking.
			const repeatedDenialsPrompt = Array.from(
				{ length: 300 },
				() => "(do not tag v1), do not push to release/v1 or deploy to staging",
			).join(", ");
			const repeatedStartMs = Date.now();
			const repeatedRes = await dispatchTagCase("r36-repeated-independent-denials", repeatedDenialsPrompt);
			expect(Date.now() - repeatedStartMs).toBeLessThan(1_000);
			expect(repeatedRes.charter.git.commit).toBe(false);
			expect(repeatedRes.charter.git.create_tag).toBe(false);
			expect(repeatedRes.charter.git.push).toBe(false);
			expect(repeatedRes.charter.delivery.git.push).toBe(false);
			expect(repeatedRes.charter.delivery.git.tag).toBe(false);
			expect(repeatedRes.charter.release.deploy_targets).toEqual([]);
			expect(repeatedRes.counts).toMatchObject({ commit: 0, tag: 0, pushTag: 0, push: 0, deploy: 0 });

			for (const [id, prompt] of [
				["r33-deny-prod-allow-staging", "do not deploy to prod, deploy to staging"],
				["r33-allow-staging-deny-tag", "deploy to staging, do not tag v1"],
			] as const) {
				const res = await dispatchTagCase(id, prompt);
				expect(res.charter.git.commit).toBe(false);
				expect(res.charter.git.create_tag).toBe(false);
				expect(res.charter.git.push).toBe(false);
				expect(res.charter.delivery.git.push).toBe(false);
				expect(res.charter.delivery.git.tag).toBe(false);
				expect(res.charter.release.deploy_targets).toEqual(["staging"]);
				expect(res.counts).toMatchObject({ commit: 0, tag: 0, pushTag: 0, push: 0, deploy: 1 });
			}

			const denyTagOrNpmPublish = await dispatchTagCase(
				"r33-deny-tag-or-npm-publish",
				"do not tag v1 or npm publish",
			);
			expect(denyTagOrNpmPublish.charter.git.create_tag).toBe(false);
			expect(denyTagOrNpmPublish.charter.git.push).toBe(false);
			expect(denyTagOrNpmPublish.charter.delivery.git.push).toBe(false);
			expect(denyTagOrNpmPublish.charter.delivery.git.tag).toBe(false);
			expect(denyTagOrNpmPublish.charter.release.package_publish).toBe(false);
			expect(denyTagOrNpmPublish.charter.release.deploy_targets).toEqual([]);
			expect(denyTagOrNpmPublish.counts).toMatchObject({ commit: 0, tag: 0, pushTag: 0, push: 0, deploy: 0 });

			for (const [id, prompt] of [
				["r33-deny-tag-and-release", "do not tag and release"],
				["r33-deny-create-release", "do not create release"],
			] as const) {
				const res = await dispatchTagCase(id, prompt);
				expect(res.charter.git.create_tag).toBe(false);
				expect(res.charter.git.push).toBe(false);
				expect(res.charter.delivery.git.push).toBe(false);
				expect(res.charter.delivery.git.tag).toBe(false);
				expect(res.charter.release.github_release).toBe(false);
				expect(res.charter.release.deploy_targets).toEqual([]);
				expect(res.counts).toMatchObject({ commit: 0, tag: 0, pushTag: 0, push: 0, deploy: 0 });
			}
		}

		// #5: write failure after truncation with concurrent external overwrite preserves uncertain bytes on releaseOwnedLockSync.
		{
			const lockPath = join(dir, "r29-partial-overwrite.lock");
			const handle = acquireOwnedLockSync(lockPath);
			writeOwnedLockBytesSync(handle, Buffer.from("initial-lock\n", "utf-8"));
			const payload = Buffer.from("partial\n", "utf-8");
			Object.defineProperty(payload, "subarray", {
				value: () => {
					const fd = openSync(lockPath, "r+");
					try {
						writeSync(fd, Buffer.from("external-concurrent\n", "utf-8"), 0, 20, 0);
					} finally {
						closeSync(fd);
					}
					throw new Error("simulated_write_error");
				},
			});
			expect(() => writeOwnedLockBytesSync(handle, payload)).toThrow("simulated_write_error");
			releaseOwnedLockSync(handle);
			expect(handle.owned).toBe(false);
			expect(existsSync(lockPath)).toBe(true);
			expect(readFileSync(lockPath, "utf-8")).toBe("external-concurrent\n");
			rmSync(lockPath, { force: true });
		}

		// R32 #10: fsyncSync failure after our write advances mtime still releases our owned lock; external overwrite preserves external bytes.
		{
			const mtimeLockPath = join(dir, "r32-fsync-mtime-bump.lock");
			const mtimeHandle = acquireOwnedLockSync(mtimeLockPath);
			writeOwnedLockBytesSync(mtimeHandle, Buffer.from("initial-lock\n", "utf-8"));
			const mtimeSpy = vi.spyOn(lockReflogReadSeam, "fsyncSync").mockImplementation(() => {
				const bumped = new Date(statSync(mtimeLockPath).mtimeMs + 2000);
				utimesSync(mtimeLockPath, bumped, bumped);
				throw new Error("simulated_fsync_error");
			});
			try {
				expect(() => writeOwnedLockBytesSync(mtimeHandle, Buffer.from("updated-lock\n", "utf-8"))).toThrow(
					"simulated_fsync_error",
				);
				releaseOwnedLockSync(mtimeHandle);
				expect(mtimeHandle.owned).toBe(false);
				expect(existsSync(mtimeLockPath)).toBe(false);
			} finally {
				mtimeSpy.mockRestore();
				releaseOwnedLockSync(mtimeHandle);
				rmSync(mtimeLockPath, { force: true });
			}

			const extLockPath = join(dir, "r32-fsync-external-overwrite.lock");
			const extHandle = acquireOwnedLockSync(extLockPath);
			const externalBytes = Buffer.from("external-fsync-write\n", "utf-8");
			writeOwnedLockBytesSync(extHandle, Buffer.from("initial-lock\n", "utf-8"));
			const extSpy = vi.spyOn(lockReflogReadSeam, "fsyncSync").mockImplementation(() => {
				const fd = openSync(extLockPath, "r+");
				try {
					writeSync(fd, externalBytes, 0, externalBytes.length, 0);
				} finally {
					closeSync(fd);
				}
				throw new Error("simulated_fsync_error");
			});
			try {
				expect(() => writeOwnedLockBytesSync(extHandle, Buffer.from("updated-lock\n", "utf-8"))).toThrow(
					"simulated_fsync_error",
				);
				releaseOwnedLockSync(extHandle);
				expect(extHandle.owned).toBe(false);
				expect(existsSync(extLockPath)).toBe(true);
				expect(readFileSync(extLockPath, "utf-8")).toBe("external-fsync-write\n");
			} finally {
				extSpy.mockRestore();
				releaseOwnedLockSync(extHandle);
				rmSync(extLockPath, { force: true });
			}
		}

		// R30 #8: replacement or extra hardlink injected during the last lockReflogReadSeam.readSync hash pass rejects and preserves replacement file.
		if (process.platform !== "win32") {
			for (const op of ["install", "release"] as const) {
				for (const mode of ["replace", "hardlink"] as const) {
					const lockPath = join(dir, `r30-readsync-${op}-${mode}.lock`);
					const targetPath = join(dir, `r30-readsync-${op}-${mode}.target`);
					const replacementPath = join(dir, `r30-readsync-${op}-${mode}.replacement`);
					const hardlinkPath = join(dir, `r30-readsync-${op}-${mode}.hardlink`);
					const handle = acquireOwnedLockSync(lockPath);
					writeOwnedLockBytesSync(handle, Buffer.from("owned-bytes\n", "utf-8"));
					const origReadSync = lockReflogReadSeam.readSync as unknown as (...args: unknown[]) => number;
					let injected = false;
					const spy = vi.spyOn(lockReflogReadSeam, "readSync").mockImplementation((...args: unknown[]) => {
						const fd = args[0] as number;
						const n = origReadSync(...args);
						if (!injected && n === 0 && fd !== handle.fd) {
							injected = true;
							if (mode === "replace") {
								writeFileSync(replacementPath, "replacement\n", "utf-8");
								renameSync(replacementPath, lockPath);
							} else {
								linkSync(lockPath, hardlinkPath);
							}
						}
						return n;
					});
					try {
						if (op === "install") {
							const err = (() => {
								try {
									installOwnedLockSync(handle, targetPath);
									return undefined;
								} catch (error) {
									return error;
								}
							})();
							expect(injected).toBe(true);
							expect(err).toBeInstanceOf(Error);
							expect(["lock_lost", "lock_tampered"]).toContain((err as Error).message);
							expect(existsSync(targetPath)).toBe(false);
						} else {
							releaseOwnedLockSync(handle);
							expect(injected).toBe(true);
							expect(handle.owned).toBe(false);
						}
						expect(existsSync(lockPath)).toBe(true);
						expect(readFileSync(lockPath, "utf-8")).toBe(mode === "replace" ? "replacement\n" : "owned-bytes\n");
						if (mode === "hardlink") expect(existsSync(hardlinkPath)).toBe(true);
					} finally {
						spy.mockRestore();
						releaseOwnedLockSync(handle);
						rmSync(lockPath, { force: true });
						rmSync(targetPath, { force: true });
						rmSync(replacementPath, { force: true });
						rmSync(hardlinkPath, { force: true });
					}
				}
			}
		}

		// R31 #7: same-inode, same-size EOF in-place overwrite via lockReflogReadSeam.readSync rejects with lock_tampered and preserves overwritten bytes.
		for (const op of ["install", "release"] as const) {
			const lockPath = join(dir, `r31-inplace-overwrite-${op}.lock`);
			const targetPath = join(dir, `r31-inplace-overwrite-${op}.target`);
			const handle = acquireOwnedLockSync(lockPath);
			const initialBytes = Buffer.from("owned-bytes\n", "utf-8");
			const overwrittenBytes = Buffer.from("tampr-bytes\n", "utf-8");
			writeOwnedLockBytesSync(handle, initialBytes);
			await new Promise((resolve) => setTimeout(resolve, 25));
			const origReadSync = lockReflogReadSeam.readSync as unknown as (...args: unknown[]) => number;
			let injected = false;
			const spy = vi.spyOn(lockReflogReadSeam, "readSync").mockImplementation((...args: unknown[]) => {
				const fd = args[0] as number;
				const n = origReadSync(...args);
				if (!injected && n === 0 && fd !== handle.fd) {
					injected = true;
					const overwriteFd = openSync(lockPath, "r+");
					try {
						writeSync(overwriteFd, overwrittenBytes, 0, overwrittenBytes.length, 0);
					} finally {
						closeSync(overwriteFd);
					}
				}
				return n;
			});
			try {
				if (op === "install") {
					const err = (() => {
						try {
							installOwnedLockSync(handle, targetPath);
							return undefined;
						} catch (error) {
							return error;
						}
					})();
					expect(injected).toBe(true);
					expect(err).toBeInstanceOf(Error);
					expect((err as Error).message).toBe("lock_tampered");
					expect(existsSync(targetPath)).toBe(false);
				} else {
					releaseOwnedLockSync(handle);
					expect(injected).toBe(true);
					expect(handle.owned).toBe(false);
				}
				expect(existsSync(lockPath)).toBe(true);
				expect(readFileSync(lockPath, "utf-8")).toBe("tampr-bytes\n");
			} finally {
				spy.mockRestore();
				releaseOwnedLockSync(handle);
				rmSync(lockPath, { force: true });
				rmSync(targetPath, { force: true });
			}
		}

		// R30 #8: replacement or hardlink during installOwnedLockSync's onBeforeRename throws lock_lost / lock_tampered and preserves replacement.
		for (const mode of ["replace", "hardlink"] as const) {
			const lockPath = join(dir, `r30-before-rename-${mode}.lock`);
			const targetPath = join(dir, `r30-before-rename-${mode}.target`);
			const replacementPath = join(dir, `r30-before-rename-${mode}.replacement`);
			const hardlinkPath = join(dir, `r30-before-rename-${mode}.hardlink`);
			const handle = acquireOwnedLockSync(lockPath);
			writeOwnedLockBytesSync(handle, Buffer.from("owned-bytes\n", "utf-8"));
			try {
				const err = (() => {
					try {
						installOwnedLockSync(handle, targetPath, () => {
							if (mode === "replace") {
								writeFileSync(replacementPath, "replacement\n", "utf-8");
								renameSync(replacementPath, lockPath);
							} else {
								linkSync(lockPath, hardlinkPath);
							}
						});
						return undefined;
					} catch (error) {
						return error;
					}
				})();
				expect(err).toBeInstanceOf(Error);
				expect(["lock_lost", "lock_tampered"]).toContain((err as Error).message);
				expect(existsSync(targetPath)).toBe(false);
				expect(existsSync(lockPath)).toBe(true);
				expect(readFileSync(lockPath, "utf-8")).toBe(mode === "replace" ? "replacement\n" : "owned-bytes\n");
				if (mode === "hardlink") expect(existsSync(hardlinkPath)).toBe(true);
			} finally {
				releaseOwnedLockSync(handle);
				rmSync(lockPath, { force: true });
				rmSync(targetPath, { force: true });
				rmSync(replacementPath, { force: true });
				rmSync(hardlinkPath, { force: true });
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

function makeActiveObjectiveProjection(objectiveId: string, title: string, now = "2026-11-26T12:00:00.000Z") {
	const proj = emptyProjection();
	proj.objectives = {
		[objectiveId]: {
			objective: {
				schemaVersion: 1,
				objectiveId,
				title,
				description: title,
				status: "active",
				constraints: [],
				acceptanceCriteria: [],
				riskBudget: {},
				createdAt: now,
				updatedAt: now,
			},
			taskIds: [],
			evidence: [],
		},
	};
	return proj;
}

it("closes R13-B same-task retry isolation, pre-dispatch persistence, corrupt/oversized store blocking, and postflight artifact drift retry", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r13b-"));
	try {
		const now = "2026-11-26T12:00:00.000Z";
		const makeProj = (objectiveId: string) => makeActiveObjectiveProjection(objectiveId, "R13-B", now);

		// 1. Same-task retry isolation: prior terminal attempt in preAttemptIds must NOT satisfy the retry obligation.
		const retryProj = makeProj("o-retry-iso");
		retryProj.attempts = {
			"att-prev": {
				attemptId: "att-prev",
				taskId: "durable-retry-task",
				status: "completed",
				result: { objectiveId: "o-retry-iso", artifacts: [] },
			} as unknown as (typeof retryProj.attempts)[string],
		};
		const retryObligation: PendingResponsibilityCheck = {
			obligationId: "o-retry-iso:c-retry:worker",
			objectiveId: "o-retry-iso",
			taskId: "o-retry-iso-implement-2",
			durableTaskId: "durable-retry-task",
			cycleId: "c-retry",
			executor: "worker",
			responsibility: { statement: "Retry impl", targetLocation: "src/retry.ts" },
			preAttemptIds: new Set(["att-prev"]),
			pendingStart: true,
		};
		expect(collectMatchingSettledAttempts(retryProj, retryObligation)).toEqual([]);
		const retryPostMutation = vi.fn(async () => ({ unintentionalDuplicate: false }));
		const retryMap = new Map([[retryObligation.obligationId, retryObligation]]);
		const retryFlushed = await flushPendingResponsibilityObligations(
			{
				deps: {
					runtime: { reconcileObjective: async () => retryProj },
					responsibilityController: {
						preImplementation: vi.fn(async () => {}),
						postMutation: retryPostMutation,
					} as unknown as NonNullable<ObjectiveExecutionControllerDeps["responsibilityController"]>,
				},
				pendingResponsibilityChecks: retryMap,
			},
			"o-retry-iso",
			retryProj,
		);
		expect(retryFlushed).toEqual({ unresolvedCount: 1 });
		expect(retryPostMutation).not.toHaveBeenCalled();
		expect(retryMap.has(retryObligation.obligationId)).toBe(true);

		// 2. Pre-dispatch persistence: obligation is saved before dispatcher runs and survives dispatcher rejection.
		const preStoreFile = join(dir, "pre-dispatch-obligations.json");
		const preStore = createFilePendingResponsibilityStore(preStoreFile);
		const preMap = new Map<string, PendingResponsibilityCheck>();
		const preProj = makeProj("o-pre");
		let observedInsideDispatcher: ReturnType<typeof preStore.load> | undefined;
		await expect(
			dispatchObjectiveRoute(
				{
					deps: {
						runtime: { reconcileObjective: async () => preProj },
						chooseExecutor: () => "worker",
						workerDispatcher: {
							dispatch: async () => {
								observedInsideDispatcher = preStore.load();
								throw new Error("dispatch_exploded");
							},
							continueWorker: async () => ({ started: false, reason: "unused" }),
							dispatchEscalated: async () => ({ started: false, reason: "unused" }),
						},
						responsibilityController: {
							preImplementation: vi.fn(async () => {}),
							postMutation: vi.fn(async () => ({ unintentionalDuplicate: false })),
						} as unknown as NonNullable<ObjectiveExecutionControllerDeps["responsibilityController"]>,
					},
					cycle: 1,
					pendingResponsibilityChecks: preMap,
					persistPendingResponsibilityChecks: () => preStore.save([...preMap.values()]),
					assertCurrent: () => {},
					noteExecutor: async () => {},
					noteBinding: () => {},
					refuse: async (reasonCodes) => ({ status: "unrecoverable", reasonCodes, cycleCount: 1 }),
				},
				"o-pre",
				{
					schema_version: "1.0",
					cycle_id: "c-pre",
					objective_id: "o-pre",
					route: "implement",
					reason_codes: [],
				},
				preProj,
				false,
			),
		).rejects.toThrow("dispatch_exploded");
		expect(observedInsideDispatcher).toMatchObject({
			ok: true,
			entries: [expect.objectContaining({ obligationId: "o-pre:c-pre:worker", pendingStart: true })],
		});
		expect(preStore.load()).toMatchObject({
			ok: true,
			entries: [expect.objectContaining({ obligationId: "o-pre:c-pre:worker", pendingStart: true })],
		});

		// 3. Corrupt/oversized obligation store returns { ok: false, reason }, rejects overflow on save, and blocks completion/implement.
		const missingStore = createFilePendingResponsibilityStore(join(dir, "does-not-exist.json"));
		expect(missingStore.load()).toEqual({ ok: true, entries: [] });

		const corruptFile = join(dir, "corrupt-obligations.json");
		const corruptStore = createFilePendingResponsibilityStore(corruptFile);
		writeFileSync(corruptFile, "{invalid json", "utf-8");
		expect(corruptStore.load()).toEqual({ ok: false, reason: "pending_responsibility_store_invalid_json" });
		writeFileSync(corruptFile, "{}", "utf-8");
		expect(corruptStore.load()).toEqual({ ok: false, reason: "pending_responsibility_store_not_array" });
		writeFileSync(corruptFile, "[{}]", "utf-8");
		expect(corruptStore.load()).toEqual({ ok: false, reason: "pending_responsibility_store_malformed_entry" });
		writeFileSync(corruptFile, "x".repeat(PENDING_RESPONSIBILITY_MAX_BYTES + 1), "utf-8");
		expect(corruptStore.load()).toMatchObject({ ok: false, reason: expect.any(String) });

		expect(() =>
			preStore.save([
				{
					...retryObligation,
					responsibility: {
						statement: "x".repeat(PENDING_RESPONSIBILITY_MAX_BYTES + 1),
						targetLocation: "src/a.ts",
					},
				},
			]),
		).toThrow("pending_responsibility_store_overflow");

		const unreadableProj = makeProj("o-unreadable");
		const unreadableController = new ObjectiveExecutionController({
			runtime: { reconcileObjective: async () => unreadableProj },
			chooseExecutor: () => "worker",
			responsibilityObligations: corruptStore,
		});
		const evalUnreadable = vi.spyOn(unreadableController, "evaluateRouteOnce").mockResolvedValue({
			schema_version: "1.0",
			cycle_id: "c-u1",
			objective_id: "o-unreadable",
			route: "completion_candidate",
			reason_codes: [],
		});
		expect(await unreadableController.runCycles("o-unreadable", 1)).toMatchObject({
			status: "incomplete",
			reasonCodes: ["pending_responsibility_guard_unreadable"],
		});
		evalUnreadable.mockResolvedValue({
			schema_version: "1.0",
			cycle_id: "c-u2",
			objective_id: "o-unreadable",
			route: "implement",
			reason_codes: [],
		});
		expect(await unreadableController.runCycles("o-unreadable", 1)).toMatchObject({
			status: "unrecoverable",
			reasonCodes: ["pending_responsibility_guard_unreadable"],
		});

		// 4. Postflight drift retry: artifact metadata change triggers retry and never passes zero/empty placeholder.
		const pfProj = makeProj("o-pf-drift");
		const pfEvidence = [
			{
				evidenceId: "ev-pf",
				artifactIds: ["a-pf"],
				kind: "test" as const,
				summary: "stable summary",
				trusted: true,
				createdAt: now,
			},
		];
		const pfSnaps = [
			{
				snapshot: pfProj,
				artifacts: [{ artifactId: "a-pf", path: "src/a.ts", kind: "file" }],
				evidence: pfEvidence,
			},
			{
				snapshot: pfProj,
				artifacts: [{ artifactId: "a-pf", path: "src/a.ts", kind: "report" }],
				evidence: pfEvidence,
			},
			{
				snapshot: pfProj,
				artifacts: [{ artifactId: "a-pf", path: "src/a.ts", kind: "report" }],
				evidence: pfEvidence,
			},
		];
		let pfIdx = 0;
		const pfRules = new SessionProjectRules({
			cwd: dir,
			getTrustedRuleSources: () => [{ path: "AGENTS.md", content: "## Postflight\n- Never use inline import" }],
			getOwnerRulePolicies: () => [],
			isSystemOneConfigured: () => false,
			getDecisionEngine: () => undefined,
			recordRepairWork: vi.fn(),
		});
		const pfSpy = vi.spyOn(pfRules, "validateTaskPostflight");
		const pfController = new ObjectiveExecutionController({
			repoRoot: dir,
			runtime: {
				reconcileObjective: async () => pfProj,
				getCanonicalEvidenceSnapshot: () => pfSnaps[Math.min(pfIdx++, pfSnaps.length - 1)]!,
				ensureRepairTasks: async () => {},
			},
			evidence: { getEvidenceRevision: async () => 5 },
			rootExecutor: { execute: async () => {} },
			observedMutationPaths: () => [],
			projectRules: pfRules,
		});
		vi.spyOn(pfController, "evaluateRouteOnce").mockResolvedValue({
			schema_version: "1.0",
			cycle_id: "c-pf",
			objective_id: "o-pf-drift",
			route: "retrieve",
			reason_codes: [],
		});
		await pfController.runCycles("o-pf-drift", 1);
		expect(pfSpy).toHaveBeenCalledTimes(1);
		const pfState = pfSpy.mock.calls[0]?.[0]?.boundedDiffEvidence as {
			evidenceRevision: number;
			artifacts: { kind: string }[];
		};
		expect(pfState.evidenceRevision).toBe(5);
		expect(pfState.artifacts[0]?.kind).toBe("report");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("closes R14-D FC-041 duplicate ID, expired result-less attempt, and missing checker contracts", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r14d-fc041-"));
	try {
		const makeProj = (objectiveId: string) => makeActiveObjectiveProjection(objectiveId, "R14-D");

		// 1. Duplicate obligation IDs in store are rejected at load() and block completion.
		const dupFile = join(dir, "dup-obligations.json");
		const baseEntry = {
			obligationId: "o-dup:c-1:worker",
			objectiveId: "o-dup",
			taskId: "o-dup-implement-1",
			cycleId: "c-1",
			executor: "worker",
			responsibility: { statement: "Dup check", targetLocation: "src/dup.ts" },
			preAttemptIds: [],
			pendingStart: false,
		};
		writeFileSync(
			dupFile,
			JSON.stringify([
				{ ...baseEntry, attemptId: "att-1" },
				{ ...baseEntry, attemptId: "att-2" },
			]),
			"utf-8",
		);
		const dupStore = createFilePendingResponsibilityStore(dupFile);
		expect(dupStore.load()).toEqual({ ok: false, reason: "pending_responsibility_store_duplicate_id" });
		const dupController = new ObjectiveExecutionController({
			runtime: { reconcileObjective: async () => makeProj("o-dup") },
			responsibilityObligations: dupStore,
		});
		vi.spyOn(dupController, "evaluateRouteOnce").mockResolvedValue({
			schema_version: "1.0",
			cycle_id: "c-done",
			objective_id: "o-dup",
			route: "completion_candidate",
			reason_codes: [],
		});
		expect(await dupController.runCycles("o-dup", 1)).toMatchObject({
			status: "incomplete",
			reasonCodes: ["pending_responsibility_guard_unreadable"],
		});

		// 2. Result-less expired attempt keeps obligation alive while successor runs, moving attemptId to supersededAttemptIds.
		const expStore = createFilePendingResponsibilityStore(join(dir, "expired-obligations.json"));
		const expOrigin = { objectiveId: "o-exp", cycleId: "c-exp", executor: "worker" };
		const expProj = makeProj("o-exp");
		expProj.attempts = {
			"att-exp-1": {
				attemptId: "att-exp-1",
				taskId: "durable-exp-task",
				status: "expired",
				checkpointIds: [],
				dispatch: { objectiveRouteOrigin: expOrigin },
			} as unknown as (typeof expProj.attempts)[string],
			"att-exp-2": {
				attemptId: "att-exp-2",
				taskId: "durable-exp-task",
				status: "running",
				dispatch: { objectiveRouteOrigin: expOrigin },
			} as unknown as (typeof expProj.attempts)[string],
		};
		const expObligation: PendingResponsibilityCheck = {
			obligationId: "o-exp:c-exp:worker",
			objectiveId: "o-exp",
			taskId: "o-exp-implement-1",
			durableTaskId: "durable-exp-task",
			attemptId: "att-exp-1",
			cycleId: "c-exp",
			executor: "worker",
			responsibility: { statement: "Expired retry", targetLocation: "src/exp.ts" },
			preAttemptIds: new Set(),
			pendingStart: false,
		};
		const expMap = new Map([[expObligation.obligationId, expObligation]]);
		const expPostMutation = vi.fn(async () => ({ unintentionalDuplicate: false }));
		const expPorts = {
			deps: {
				runtime: { reconcileObjective: async () => expProj },
				responsibilityController: {
					preImplementation: vi.fn(async () => {}),
					postMutation: expPostMutation,
				} as unknown as NonNullable<ObjectiveExecutionControllerDeps["responsibilityController"]>,
			},
			pendingResponsibilityChecks: expMap,
			persistPendingResponsibilityChecks: () => expStore.save([...expMap.values()]),
		};
		expect(await flushPendingResponsibilityObligations(expPorts, "o-exp", expProj)).toEqual({ unresolvedCount: 1 });
		expect(expPostMutation).not.toHaveBeenCalled();
		const migrated = expMap.get(expObligation.obligationId);
		expect(migrated?.attemptId).toBeUndefined();
		expect(migrated?.preAttemptIds.has("att-exp-1")).toBe(false);
		expect(migrated?.supersededAttemptIds?.has("att-exp-1")).toBe(true);
		const reloaded = expStore.load();
		expect(reloaded.ok).toBe(true);
		expect(reloaded.ok ? reloaded.entries[0]?.attemptId : "bad").toBeUndefined();
		expect(reloaded.ok ? reloaded.entries[0]?.preAttemptIds.has("att-exp-1") : true).toBe(false);
		expect(reloaded.ok ? reloaded.entries[0]?.supersededAttemptIds?.has("att-exp-1") : false).toBe(true);

		// Once successor completes with a result, the migrated obligation runs postMutation and clears.
		expProj.attempts = {
			...expProj.attempts,
			"att-exp-2": {
				attemptId: "att-exp-2",
				taskId: "durable-exp-task",
				status: "completed",
				dispatch: { objectiveRouteOrigin: expOrigin },
				result: { objectiveId: "o-exp", artifacts: [] },
			} as unknown as (typeof expProj.attempts)[string],
		};
		expect(await flushPendingResponsibilityObligations(expPorts, "o-exp", expProj)).toEqual({ unresolvedCount: 0 });
		expect(expPostMutation).toHaveBeenCalledTimes(1);
		expect(expMap.has(expObligation.obligationId)).toBe(false);

		// 3. Missing responsibilityController increments unresolvedCount and throws explicit unavailable error.
		const noCheckProj = makeProj("o-nocheck");
		const settledAttempt = {
			attemptId: "att-nc",
			taskId: "o-nocheck-implement-1",
			status: "completed",
			result: { objectiveId: "o-nocheck", artifacts: [] },
		} as unknown as (typeof noCheckProj.attempts)[string];
		noCheckProj.attempts = { "att-nc": settledAttempt };
		const noCheckObligation: PendingResponsibilityCheck = {
			obligationId: "o-nocheck:c-nc:worker",
			objectiveId: "o-nocheck",
			taskId: "o-nocheck-implement-1",
			cycleId: "c-nc",
			executor: "worker",
			responsibility: { statement: "Needs checker", targetLocation: "src/nc.ts" },
			preAttemptIds: new Set(),
			pendingStart: false,
		};
		const noCheckMap = new Map([[noCheckObligation.obligationId, noCheckObligation]]);
		const noCheckFlush = await flushPendingResponsibilityObligations(
			{
				deps: { runtime: { reconcileObjective: async () => noCheckProj } },
				pendingResponsibilityChecks: noCheckMap,
			},
			"o-nocheck",
			noCheckProj,
		);
		expect(noCheckFlush).toEqual({ unresolvedCount: 1 });
		expect(noCheckMap.has(noCheckObligation.obligationId)).toBe(true);
		await expect(
			runPostMutationGuard(
				{ deps: { runtime: { reconcileObjective: async () => noCheckProj } } },
				{
					objectiveId: "o-nocheck",
					taskId: noCheckObligation.taskId,
					responsibility: noCheckObligation.responsibility,
					attempts: [settledAttempt],
				},
			),
		).rejects.toThrow("pending_responsibility_checker_unavailable");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("closes R14-D postflight sustained drift incomplete return and artifact snapshot fingerprinting", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r14d-drift-"));
	try {
		const proj = makeActiveObjectiveProjection("o-pf-sustained", "Sustained drift");
		let callCount = 0;
		const pfRules = new SessionProjectRules({
			cwd: dir,
			getTrustedRuleSources: () => [{ path: "AGENTS.md", content: "## Postflight\n- Never use inline import" }],
			getOwnerRulePolicies: () => [],
			isSystemOneConfigured: () => false,
			getDecisionEngine: () => undefined,
			recordRepairWork: vi.fn(),
		});
		const pfSpy = vi.spyOn(pfRules, "validateTaskPostflight");
		const controller = new ObjectiveExecutionController({
			repoRoot: dir,
			runtime: {
				reconcileObjective: async () => proj,
				getCanonicalEvidenceSnapshot: () => ({
					snapshot: proj,
					artifacts: [{ artifactId: `a-${callCount++}`, path: "src/a.ts", kind: "file" }],
					evidence: [],
				}),
				ensureRepairTasks: async () => {},
			},
			evidence: { getEvidenceRevision: async () => 9 },
			rootExecutor: { execute: async () => {} },
			observedMutationPaths: () => [],
			projectRules: pfRules,
		});
		const evalSpy = vi.spyOn(controller, "evaluateRouteOnce").mockResolvedValue({
			schema_version: "1.0",
			cycle_id: "c-sustained",
			objective_id: "o-pf-sustained",
			route: "retrieve",
			reason_codes: [],
		});
		const result = await controller.runCycles("o-pf-sustained", 2);
		expect(result).toMatchObject({ status: "incomplete", reasonCodes: ["postflight_evidence_drift"] });
		expect(pfSpy).not.toHaveBeenCalled();
		expect(evalSpy).toHaveBeenCalledTimes(1);

		// R15-D #10: public runToDelivery preserves incomplete status and postflight_evidence_drift failed gate.
		const deliveryBundle = await controller.runToDelivery("o-pf-sustained");
		expect(deliveryBundle).toMatchObject({
			terminal_status: "incomplete",
			failed_gates: expect.arrayContaining(["postflight_evidence_drift"]),
		});

		// _snapshotFingerprint must distinguish artifactId, hash (digest), and sizeBytes changes.
		const fp = (
			controller as unknown as {
				_snapshotFingerprint: (
					id: string,
					snap: typeof proj,
					evidence: readonly unknown[],
					artifacts: readonly {
						artifactId?: string;
						path: string;
						kind?: string;
						hash?: string;
						digest?: string;
						sizeBytes?: number;
						unresolved?: true;
					}[],
				) => string;
			}
		)._snapshotFingerprint;
		const baseFp = fp.call(
			controller,
			"o-pf-sustained",
			proj,
			[],
			[{ artifactId: "a-1", path: "src/a.ts", kind: "file", hash: "sha256:aaa", sizeBytes: 10 }],
		);
		expect(
			fp.call(
				controller,
				"o-pf-sustained",
				proj,
				[],
				[{ artifactId: "a-2", path: "src/a.ts", kind: "file", hash: "sha256:aaa", sizeBytes: 10 }],
			),
		).not.toBe(baseFp);
		expect(
			fp.call(
				controller,
				"o-pf-sustained",
				proj,
				[],
				[{ artifactId: "a-1", path: "src/a.ts", kind: "file", hash: "sha256:bbb", sizeBytes: 10 }],
			),
		).not.toBe(baseFp);
		expect(
			fp.call(
				controller,
				"o-pf-sustained",
				proj,
				[],
				[{ artifactId: "a-1", path: "src/a.ts", kind: "file", hash: "sha256:aaa", sizeBytes: 20 }],
			),
		).not.toBe(baseFp);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("closes R15-D partial-task settlement and never-started cancellation contracts", async () => {
	// #4: partial attempt on a blocked task must not retire obligation; successor completion reviews both a.ts and b.ts.
	const partialOrigin = { objectiveId: "o-part", cycleId: "c-part", executor: "worker" };
	const partialProj = makeActiveObjectiveProjection("o-part", "Partial settlement");
	partialProj.tasks = {
		"durable-part-task": {
			task: { status: "blocked" },
			attemptIds: ["att-part-1"],
		} as unknown as (typeof partialProj.tasks)[string],
	};
	partialProj.attempts = {
		"att-part-1": {
			attemptId: "att-part-1",
			taskId: "durable-part-task",
			status: "partial",
			dispatch: { objectiveRouteOrigin: partialOrigin },
			result: { objectiveId: "o-part", artifacts: [{ kind: "file", uri: "a.ts" }] },
		} as unknown as (typeof partialProj.attempts)[string],
	};
	const partialObligation: PendingResponsibilityCheck = {
		obligationId: "o-part:c-part:worker",
		objectiveId: "o-part",
		taskId: "o-part-implement-1",
		durableTaskId: "durable-part-task",
		attemptId: "att-part-1",
		cycleId: "c-part",
		executor: "worker",
		responsibility: { statement: "Partial work", targetLocation: "src/part.ts" },
		preAttemptIds: new Set(),
		pendingStart: false,
	};
	const partialMap = new Map([[partialObligation.obligationId, partialObligation]]);
	const partialPostMutation = vi.fn(async (_input: { mutatedFile: string }) => ({ unintentionalDuplicate: false }));
	const partialPorts = {
		deps: {
			runtime: { reconcileObjective: async () => partialProj },
			responsibilityController: {
				preImplementation: vi.fn(async () => {}),
				postMutation: partialPostMutation,
			} as unknown as NonNullable<ObjectiveExecutionControllerDeps["responsibilityController"]>,
		},
		pendingResponsibilityChecks: partialMap,
	};
	expect(await flushPendingResponsibilityObligations(partialPorts, "o-part", partialProj)).toEqual({
		unresolvedCount: 1,
	});
	expect(partialPostMutation).not.toHaveBeenCalled();
	expect(partialMap.has(partialObligation.obligationId)).toBe(true);

	partialProj.tasks = {
		...partialProj.tasks,
		"durable-part-task": {
			task: { status: "completed" },
			attemptIds: ["att-part-1", "att-part-2"],
		} as unknown as (typeof partialProj.tasks)[string],
	};
	partialProj.attempts = {
		...partialProj.attempts,
		"att-part-2": {
			attemptId: "att-part-2",
			taskId: "durable-part-task",
			status: "completed",
			dispatch: { objectiveRouteOrigin: partialOrigin },
			result: { objectiveId: "o-part", artifacts: [{ kind: "file", uri: "b.ts" }] },
		} as unknown as (typeof partialProj.attempts)[string],
	};
	expect(await flushPendingResponsibilityObligations(partialPorts, "o-part", partialProj)).toEqual({
		unresolvedCount: 0,
	});
	expect(partialPostMutation.mock.calls.map(([input]) => input.mutatedFile).sort()).toEqual(["a.ts", "b.ts"]);
	expect(partialMap.has(partialObligation.obligationId)).toBe(false);

	// #5: unleased never-started cancelled attempt retires cleanly; started cancelled attempt stays unresolved.
	const cancelOrigin = { objectiveId: "o-cancel", cycleId: "c-cancel", executor: "worker" };
	for (const [executionStartedAt, expectedCancelled, expectedUnresolved] of [
		[undefined, true, 0],
		["2026-11-26T12:00:01.000Z", false, 1],
	] as const) {
		const proj = makeActiveObjectiveProjection("o-cancel", "Cancelled before start");
		proj.tasks = {
			"durable-cancel-task": {
				task: { status: "cancelled" },
				attemptIds: ["att-cancel"],
			} as unknown as (typeof proj.tasks)[string],
		};
		proj.attempts = {
			"att-cancel": {
				attemptId: "att-cancel",
				taskId: "durable-cancel-task",
				status: "cancelled",
				checkpointIds: [],
				dispatch: { objectiveRouteOrigin: cancelOrigin },
				...(executionStartedAt ? { executionStartedAt } : {}),
			} as unknown as (typeof proj.attempts)[string],
		};
		const obligation: PendingResponsibilityCheck = {
			obligationId: "o-cancel:c-cancel:worker",
			objectiveId: "o-cancel",
			taskId: "o-cancel-implement-1",
			durableTaskId: "durable-cancel-task",
			attemptId: "att-cancel",
			cycleId: "c-cancel",
			executor: "worker",
			responsibility: { statement: "Cancelled work", targetLocation: "src/cancel.ts" },
			preAttemptIds: new Set(),
			pendingStart: true,
		};
		expect(isDurablyCancelledBeforeStart(proj, obligation)).toBe(expectedCancelled);
		const map = new Map([[obligation.obligationId, obligation]]);
		const postMutation = vi.fn(async () => ({ unintentionalDuplicate: false }));
		expect(
			await flushPendingResponsibilityObligations(
				{
					deps: {
						runtime: { reconcileObjective: async () => proj },
						responsibilityController: {
							preImplementation: vi.fn(async () => {}),
							postMutation,
						} as unknown as NonNullable<ObjectiveExecutionControllerDeps["responsibilityController"]>,
					},
					pendingResponsibilityChecks: map,
				},
				"o-cancel",
				proj,
			),
		).toEqual({ unresolvedCount: expectedUnresolved });
		expect(postMutation).not.toHaveBeenCalled();
		expect(map.has(obligation.obligationId)).toBe(!expectedCancelled);
	}
});

it("closes R16-D pre-admission recovery, failed-attempt widening, and mixed partial/started-cancel contracts", async () => {
	const makeFlushFixture = (
		objectiveId: string,
		cycleId: string,
		taskStatus: string,
		attemptIds: string[],
		attempts: Record<string, Record<string, unknown>>,
		extra: Partial<PendingResponsibilityCheck> = {},
	) => {
		const proj = makeActiveObjectiveProjection(objectiveId, objectiveId);
		const durableTaskId = `durable-${cycleId}-task`;
		proj.tasks = {
			[durableTaskId]: { task: { status: taskStatus }, attemptIds } as unknown as (typeof proj.tasks)[string],
		};
		proj.attempts = attempts as unknown as typeof proj.attempts;
		const obligation: PendingResponsibilityCheck = {
			obligationId: `${objectiveId}:${cycleId}:worker`,
			objectiveId,
			taskId: `${objectiveId}-implement-1`,
			cycleId,
			executor: "worker",
			responsibility: { statement: objectiveId, targetLocation: `src/${cycleId}.ts` },
			preAttemptIds: new Set(),
			pendingStart: false,
			...extra,
		};
		const map = new Map([[obligation.obligationId, obligation]]);
		const postMutation = vi.fn(async (_input: { mutatedFile: string }) => ({ unintentionalDuplicate: false }));
		const ports = {
			deps: {
				runtime: { reconcileObjective: async () => proj },
				responsibilityController: {
					preImplementation: vi.fn(async () => {}),
					postMutation,
				} as unknown as NonNullable<ObjectiveExecutionControllerDeps["responsibilityController"]>,
			},
			pendingResponsibilityChecks: map,
		};
		return { proj, durableTaskId, obligation, map, postMutation, ports };
	};
	const originOf = (objectiveId: string, cycleId: string) => ({ objectiveId, cycleId, executor: "worker" });

	// #5a: pre-admission obligation (synthetic taskId, no durableTaskId/attemptId) recovers unique durableTaskId and waits on blocked task.
	const preadmOrigin = originOf("o-preadm", "c-preadm");
	const preadm = makeFlushFixture(
		"o-preadm",
		"c-preadm",
		"blocked",
		["att-preadm-1"],
		{
			"att-preadm-1": {
				attemptId: "att-preadm-1",
				taskId: "durable-c-preadm-task",
				status: "partial",
				dispatch: { objectiveRouteOrigin: preadmOrigin },
				result: { objectiveId: "o-preadm", artifacts: [{ kind: "file", uri: "p1.ts" }] },
			},
		},
		{ pendingStart: true },
	);
	expect(await flushPendingResponsibilityObligations(preadm.ports, "o-preadm", preadm.proj)).toEqual({
		unresolvedCount: 1,
	});
	expect(preadm.postMutation).not.toHaveBeenCalled();
	expect(preadm.map.has(preadm.obligation.obligationId)).toBe(true);

	preadm.proj.tasks = {
		...preadm.proj.tasks,
		[preadm.durableTaskId]: {
			task: { status: "completed" },
			attemptIds: ["att-preadm-1", "att-preadm-2"],
		} as unknown as (typeof preadm.proj.tasks)[string],
	};
	preadm.proj.attempts = {
		...preadm.proj.attempts,
		"att-preadm-2": {
			attemptId: "att-preadm-2",
			taskId: preadm.durableTaskId,
			status: "completed",
			dispatch: { objectiveRouteOrigin: preadmOrigin },
			result: { objectiveId: "o-preadm", artifacts: [{ kind: "file", uri: "p2.ts" }] },
		} as unknown as (typeof preadm.proj.attempts)[string],
	};
	expect(await flushPendingResponsibilityObligations(preadm.ports, "o-preadm", preadm.proj)).toEqual({
		unresolvedCount: 0,
	});
	expect(preadm.postMutation.mock.calls.map(([input]) => input.mutatedFile).sort()).toEqual(["p1.ts", "p2.ts"]);
	expect(preadm.map.has(preadm.obligation.obligationId)).toBe(false);

	// #5b: pinned failed attempt widens to include its same-task rerun successor.
	const failOrigin = originOf("o-fail", "c-fail");
	const fail = makeFlushFixture(
		"o-fail",
		"c-fail",
		"completed",
		["att-fail-1", "att-fail-2"],
		{
			"att-fail-1": {
				attemptId: "att-fail-1",
				taskId: "durable-c-fail-task",
				status: "failed",
				dispatch: { objectiveRouteOrigin: failOrigin },
				result: { objectiveId: "o-fail", artifacts: [{ kind: "file", uri: "f1.ts" }] },
			},
			"att-fail-2": {
				attemptId: "att-fail-2",
				taskId: "durable-c-fail-task",
				status: "completed",
				dispatch: { objectiveRouteOrigin: failOrigin },
				result: { objectiveId: "o-fail", artifacts: [{ kind: "file", uri: "f2.ts" }] },
			},
		},
		{ durableTaskId: "durable-c-fail-task", attemptId: "att-fail-1" },
	);
	expect(await flushPendingResponsibilityObligations(fail.ports, "o-fail", fail.proj)).toEqual({
		unresolvedCount: 0,
	});
	expect(fail.postMutation.mock.calls.map(([input]) => input.mutatedFile).sort()).toEqual(["f1.ts", "f2.ts"]);
	expect(fail.map.has(fail.obligation.obligationId)).toBe(false);

	// #6: terminal task with partial result + started result-less cancelled successor stays unresolved.
	const mixedOrigin = originOf("o-mixed", "c-mixed");
	const mixed = makeFlushFixture(
		"o-mixed",
		"c-mixed",
		"cancelled",
		["att-1", "att-2"],
		{
			"att-1": {
				attemptId: "att-1",
				taskId: "durable-c-mixed-task",
				status: "partial",
				dispatch: { objectiveRouteOrigin: mixedOrigin },
				result: { objectiveId: "o-mixed", artifacts: [{ kind: "file", uri: "m1.ts" }] },
			},
			"att-2": {
				attemptId: "att-2",
				taskId: "durable-c-mixed-task",
				status: "cancelled",
				checkpointIds: [],
				dispatch: { objectiveRouteOrigin: mixedOrigin },
				executionStartedAt: "2026-11-26T12:00:05.000Z",
			},
		},
		{ durableTaskId: "durable-c-mixed-task" },
	);
	expect(await flushPendingResponsibilityObligations(mixed.ports, "o-mixed", mixed.proj)).toEqual({
		unresolvedCount: 1,
	});
	expect(mixed.postMutation).not.toHaveBeenCalled();
	expect(mixed.map.has(mixed.obligation.obligationId)).toBe(true);

	// R17-D #6: started expiry followed by queued pre-lease cancellation preserves execution evidence.
	const expDir = mkdtempSync(join(tmpdir(), "pi-r17d-exp-"));
	try {
		const expStore = createFilePendingResponsibilityStore(join(expDir, "obligations.json"));
		const expCancelOrigin = originOf("o-exp-cancel", "c-exp-cancel");
		const expCancel = makeFlushFixture(
			"o-exp-cancel",
			"c-exp-cancel",
			"cancelled",
			["att-exp-start-1", "att-exp-cancel-2"],
			{
				"att-exp-start-1": {
					attemptId: "att-exp-start-1",
					taskId: "durable-c-exp-cancel-task",
					status: "expired",
					firstStartedAt: "2026-11-26T12:00:01.000Z",
					executionStartedAt: "2026-11-26T12:00:02.000Z",
					lease: {
						ownerId: "w1",
						leasedAt: "2026-11-26T12:00:01.000Z",
						expiresAt: "2026-11-26T12:05:00.000Z",
					},
					checkpointIds: [],
					dispatch: { objectiveRouteOrigin: expCancelOrigin },
				},
				"att-exp-cancel-2": {
					attemptId: "att-exp-cancel-2",
					taskId: "durable-c-exp-cancel-task",
					status: "cancelled",
					checkpointIds: [],
					dispatch: { objectiveRouteOrigin: expCancelOrigin },
				},
			},
			{ durableTaskId: "durable-c-exp-cancel-task", attemptId: "att-exp-start-1" },
		);
		const reconciledExp = reconcileObligationIdentity(expCancel.proj, expCancel.obligation);
		expect(reconciledExp.ambiguous).toBe(false);
		expect(reconciledExp.obligation.preAttemptIds.has("att-exp-start-1")).toBe(false);
		expect(reconciledExp.obligation.supersededAttemptIds?.has("att-exp-start-1")).toBe(true);
		expect(reconciledExp.obligation.executionObserved).toBe(true);
		expect(evaluateObligationSettlement(expCancel.proj, expCancel.obligation).kind).toBe("pending");

		// Store round-trip preserves supersededAttemptIds and executionObserved.
		expStore.save([reconciledExp.obligation]);
		const reloadedExp = expStore.load();
		expect(reloadedExp.ok).toBe(true);
		const reloadedObligation = reloadedExp.ok ? reloadedExp.entries[0] : undefined;
		expect(reloadedObligation?.supersededAttemptIds?.has("att-exp-start-1")).toBe(true);
		expect(reloadedObligation?.executionObserved).toBe(true);

		// Missing/pruned superseded attempt still fails closed as pending.
		const prunedProj = makeActiveObjectiveProjection("o-exp-cancel", "o-exp-cancel");
		prunedProj.tasks = {
			"durable-c-exp-cancel-task": {
				task: { status: "cancelled" },
				attemptIds: ["att-exp-cancel-2"],
			} as unknown as (typeof prunedProj.tasks)[string],
		};
		prunedProj.attempts = {
			"att-exp-cancel-2": {
				attemptId: "att-exp-cancel-2",
				taskId: "durable-c-exp-cancel-task",
				status: "cancelled",
				checkpointIds: [],
				dispatch: { objectiveRouteOrigin: expCancelOrigin },
			} as unknown as (typeof prunedProj.attempts)[string],
		};
		expect(reloadedObligation).toBeDefined();
		expect(evaluateObligationSettlement(prunedProj, reloadedObligation!).kind).toBe("pending");
		const { executionObserved: _dropObserved, ...withoutObserved } = reloadedObligation!;
		expect(evaluateObligationSettlement(prunedProj, withoutObserved).kind).toBe("pending");

		// Once a recovery attempt completes with a reviewable result for the objective, settlement becomes review.
		expCancel.proj.tasks = {
			...expCancel.proj.tasks,
			"durable-c-exp-cancel-task": {
				task: { status: "completed" },
				attemptIds: ["att-exp-start-1", "att-exp-cancel-2", "att-exp-recover-3"],
			} as unknown as (typeof expCancel.proj.tasks)[string],
		};
		expCancel.proj.attempts = {
			...expCancel.proj.attempts,
			"att-exp-recover-3": {
				attemptId: "att-exp-recover-3",
				taskId: "durable-c-exp-cancel-task",
				status: "completed",
				checkpointIds: [],
				dispatch: { objectiveRouteOrigin: expCancelOrigin },
				result: { objectiveId: "o-exp-cancel", artifacts: [{ kind: "file", uri: "exp.ts" }] },
			} as unknown as (typeof expCancel.proj.attempts)[string],
		};
		expect(evaluateObligationSettlement(expCancel.proj, reloadedObligation!).kind).toBe("review");

		// R18-D #4a: earlier partial A + started expiry B + queued cancel C stays pending until recovery D completes; later expiry E stays pending.
		const seqOrigin = originOf("o-exp-seq", "c-exp-seq");
		const seq = makeFlushFixture(
			"o-exp-seq",
			"c-exp-seq",
			"cancelled",
			["a", "b", "c"],
			{
				a: {
					attemptId: "a",
					taskId: "durable-c-exp-seq-task",
					status: "partial",
					checkpointIds: [],
					dispatch: { objectiveRouteOrigin: seqOrigin },
					result: { objectiveId: "o-exp-seq", artifacts: [{ kind: "file", uri: "a.ts" }] },
				},
				b: {
					attemptId: "b",
					taskId: "durable-c-exp-seq-task",
					status: "expired",
					executionStartedAt: "2026-11-26T12:00:02.000Z",
					checkpointIds: [],
					dispatch: { objectiveRouteOrigin: seqOrigin },
				},
				c: {
					attemptId: "c",
					taskId: "durable-c-exp-seq-task",
					status: "cancelled",
					checkpointIds: [],
					dispatch: { objectiveRouteOrigin: seqOrigin },
				},
			},
			{ durableTaskId: "durable-c-exp-seq-task", attemptId: "b" },
		);
		expect(evaluateObligationSettlement(seq.proj, seq.obligation).kind).toBe("pending");
		expect(await flushPendingResponsibilityObligations(seq.ports, "o-exp-seq", seq.proj)).toEqual({
			unresolvedCount: 1,
		});
		expect(seq.postMutation).not.toHaveBeenCalled();

		seq.proj.tasks = {
			...seq.proj.tasks,
			[seq.durableTaskId]: {
				task: { status: "completed" },
				attemptIds: ["a", "b", "c", "d"],
			} as unknown as (typeof seq.proj.tasks)[string],
		};
		seq.proj.attempts = {
			...seq.proj.attempts,
			d: {
				attemptId: "d",
				taskId: seq.durableTaskId,
				status: "completed",
				checkpointIds: [],
				dispatch: { objectiveRouteOrigin: seqOrigin },
				result: { objectiveId: "o-exp-seq", artifacts: [{ kind: "file", uri: "d.ts" }] },
			} as unknown as (typeof seq.proj.attempts)[string],
		};
		expect(await flushPendingResponsibilityObligations(seq.ports, "o-exp-seq", seq.proj)).toEqual({
			unresolvedCount: 0,
		});
		expect(seq.postMutation.mock.calls.map(([input]) => input.mutatedFile).sort()).toEqual(["a.ts", "d.ts"]);

		const laterExpOrigin = originOf("o-exp-later", "c-exp-later");
		const laterExp = makeFlushFixture(
			"o-exp-later",
			"c-exp-later",
			"completed",
			["a", "b", "d", "e", "f"],
			{
				a: {
					attemptId: "a",
					taskId: "durable-c-exp-later-task",
					status: "partial",
					checkpointIds: [],
					dispatch: { objectiveRouteOrigin: laterExpOrigin },
					result: { objectiveId: "o-exp-later", artifacts: [{ kind: "file", uri: "a.ts" }] },
				},
				b: {
					attemptId: "b",
					taskId: "durable-c-exp-later-task",
					status: "expired",
					executionStartedAt: "2026-11-26T12:00:02.000Z",
					checkpointIds: [],
					dispatch: { objectiveRouteOrigin: laterExpOrigin },
				},
				d: {
					attemptId: "d",
					taskId: "durable-c-exp-later-task",
					status: "completed",
					checkpointIds: [],
					dispatch: { objectiveRouteOrigin: laterExpOrigin },
					result: { objectiveId: "o-exp-later", artifacts: [{ kind: "file", uri: "d.ts" }] },
				},
				e: {
					attemptId: "e",
					taskId: "durable-c-exp-later-task",
					status: "expired",
					executionStartedAt: "2026-11-26T12:00:10.000Z",
					checkpointIds: [],
					dispatch: { objectiveRouteOrigin: laterExpOrigin },
				},
				f: {
					attemptId: "f",
					taskId: "durable-c-exp-later-task",
					status: "cancelled",
					checkpointIds: [],
					dispatch: { objectiveRouteOrigin: laterExpOrigin },
				},
			},
			{ durableTaskId: "durable-c-exp-later-task" },
		);
		expect(evaluateObligationSettlement(laterExp.proj, laterExp.obligation).kind).toBe("pending");
		expect(await flushPendingResponsibilityObligations(laterExp.ports, "o-exp-later", laterExp.proj)).toEqual({
			unresolvedCount: 1,
		});
		expect(laterExp.postMutation).not.toHaveBeenCalled();

		// R19-D Later (#4): absent task row with reordered attempts ({ b: startedExpiry, a: earlierPartial }) stays pending.
		const reorderedOrigin = originOf("o-exp-reordered", "c-exp-reordered");
		const reorderedExp = makeFlushFixture(
			"o-exp-reordered",
			"c-exp-reordered",
			"completed",
			["b", "a"],
			{
				b: {
					attemptId: "b",
					taskId: "durable-c-exp-reordered-task",
					status: "expired",
					executionStartedAt: "2026-11-26T12:00:02.000Z",
					checkpointIds: [],
					dispatch: { objectiveRouteOrigin: reorderedOrigin },
				},
				a: {
					attemptId: "a",
					taskId: "durable-c-exp-reordered-task",
					status: "partial",
					checkpointIds: [],
					dispatch: { objectiveRouteOrigin: reorderedOrigin },
					result: { objectiveId: "o-exp-reordered", artifacts: [{ kind: "file", uri: "a.ts" }] },
				},
			},
			{ durableTaskId: "durable-c-exp-reordered-task" },
		);
		reorderedExp.proj.tasks = {};
		expect(evaluateObligationSettlement(reorderedExp.proj, reorderedExp.obligation).kind).toBe("pending");
		expect(
			await flushPendingResponsibilityObligations(reorderedExp.ports, "o-exp-reordered", reorderedExp.proj),
		).toEqual({ unresolvedCount: 1 });
		expect(reorderedExp.postMutation).not.toHaveBeenCalled();

		// R18-D #4b: Round 16 legacy store upgrade migration (identifiable vs ambiguous entries).
		const makeLegacyEntry = (
			obligationId: string,
			objectiveId: string,
			cycleId: string,
			preAttemptIds: string[],
			durableTaskId?: string,
		) => ({
			obligationId,
			objectiveId,
			taskId: `${objectiveId}-implement-1`,
			...(durableTaskId !== undefined ? { durableTaskId } : {}),
			cycleId,
			executor: "worker",
			responsibility: { statement: objectiveId, targetLocation: `src/${cycleId}.ts` },
			preAttemptIds,
			pendingStart: false,
		});
		const legacyStorePath = join(expDir, "legacy-r16.json");
		const siblingEntry = makeLegacyEntry("o-sib:c-sib:worker", "o-sib", "c-sib", []);
		writeFileSync(
			legacyStorePath,
			JSON.stringify([
				makeLegacyEntry("o-leg-origin:c-leg-origin:worker", "o-leg-origin", "c-leg-origin", ["leg-orig-exp-1"]),
				makeLegacyEntry(
					"o-leg-task:c-leg-task:worker",
					"o-leg-task",
					"c-leg-task",
					["leg-task-exp-1"],
					"durable-leg-task",
				),
				makeLegacyEntry("o-amb-missing:c-amb-missing:worker", "o-amb-missing", "c-amb-missing", ["missing-exp"]),
				makeLegacyEntry("o-amb-two:c-amb-two:worker", "o-amb-two", "c-amb-two", ["two-exp-1", "two-exp-2"]),
				makeLegacyEntry("o-amb-noorig:c-amb-noorig:worker", "o-amb-noorig", "c-amb-noorig", ["noorig-exp-1"]),
				siblingEntry,
			]),
			"utf-8",
		);
		const legacyStore = createFilePendingResponsibilityStore(legacyStorePath);
		const legacyLoaded = legacyStore.load();
		expect(legacyLoaded.ok).toBe(true);
		const legacyById = new Map((legacyLoaded.ok ? legacyLoaded.entries : []).map((e) => [e.obligationId, e]));

		// Identifiable by origin + task: migrates out of preAttemptIds into supersededAttemptIds with executionObserved.
		const legOrigin = originOf("o-leg-origin", "c-leg-origin");
		const legOriginProj = makeActiveObjectiveProjection("o-leg-origin", "o-leg-origin");
		legOriginProj.tasks = {
			"durable-leg-origin": {
				task: { status: "cancelled", objectiveId: "o-leg-origin" },
				attemptIds: ["leg-orig-exp-1", "leg-orig-cancel-2"],
			} as unknown as (typeof legOriginProj.tasks)[string],
		};
		legOriginProj.attempts = {
			"leg-orig-exp-1": {
				attemptId: "leg-orig-exp-1",
				taskId: "durable-leg-origin",
				status: "expired",
				executionStartedAt: "2026-11-26T12:00:02.000Z",
				checkpointIds: [],
				dispatch: { objectiveRouteOrigin: legOrigin },
			} as unknown as (typeof legOriginProj.attempts)[string],
			"leg-orig-cancel-2": {
				attemptId: "leg-orig-cancel-2",
				taskId: "durable-leg-origin",
				status: "cancelled",
				checkpointIds: [],
				dispatch: { objectiveRouteOrigin: legOrigin },
			} as unknown as (typeof legOriginProj.attempts)[string],
		};
		const recLegOrigin = reconcileObligationIdentity(
			legOriginProj,
			legacyById.get("o-leg-origin:c-leg-origin:worker")!,
		);
		expect(recLegOrigin.ambiguous).toBe(false);
		expect(recLegOrigin.obligation.durableTaskId).toBe("durable-leg-origin");
		expect(recLegOrigin.obligation.preAttemptIds.has("leg-orig-exp-1")).toBe(false);
		expect(recLegOrigin.obligation.supersededAttemptIds?.has("leg-orig-exp-1")).toBe(true);
		expect(recLegOrigin.obligation.executionObserved).toBe(true);
		expect(evaluateObligationSettlement(legOriginProj, recLegOrigin.obligation).kind).toBe("pending");
		legOriginProj.tasks = {
			...legOriginProj.tasks,
			"durable-leg-origin": {
				task: { status: "completed", objectiveId: "o-leg-origin" },
				attemptIds: ["leg-orig-exp-1", "leg-orig-cancel-2", "leg-orig-recover-3"],
			} as unknown as (typeof legOriginProj.tasks)[string],
		};
		legOriginProj.attempts = {
			...legOriginProj.attempts,
			"leg-orig-recover-3": {
				attemptId: "leg-orig-recover-3",
				taskId: "durable-leg-origin",
				status: "completed",
				checkpointIds: [],
				dispatch: { objectiveRouteOrigin: legOrigin },
				result: { objectiveId: "o-leg-origin", artifacts: [{ kind: "file", uri: "leg-orig.ts" }] },
			} as unknown as (typeof legOriginProj.attempts)[string],
		};
		expect(evaluateObligationSettlement(legOriginProj, recLegOrigin.obligation).kind).toBe("review");

		// Identifiable by durableTaskId without objectiveRouteOrigin.
		const legTaskProj = makeActiveObjectiveProjection("o-leg-task", "o-leg-task");
		legTaskProj.tasks = {
			"durable-leg-task": {
				task: { status: "cancelled", objectiveId: "o-leg-task" },
				attemptIds: ["leg-task-exp-1", "leg-task-cancel-2"],
			} as unknown as (typeof legTaskProj.tasks)[string],
		};
		legTaskProj.attempts = {
			"leg-task-exp-1": {
				attemptId: "leg-task-exp-1",
				taskId: "durable-leg-task",
				status: "expired",
				executionStartedAt: "2026-11-26T12:00:02.000Z",
				checkpointIds: [],
			} as unknown as (typeof legTaskProj.attempts)[string],
			"leg-task-cancel-2": {
				attemptId: "leg-task-cancel-2",
				taskId: "durable-leg-task",
				status: "cancelled",
				checkpointIds: [],
			} as unknown as (typeof legTaskProj.attempts)[string],
		};
		const recLegTask = reconcileObligationIdentity(legTaskProj, legacyById.get("o-leg-task:c-leg-task:worker")!);
		expect(recLegTask.ambiguous).toBe(false);
		expect(recLegTask.obligation.preAttemptIds.has("leg-task-exp-1")).toBe(false);
		expect(recLegTask.obligation.supersededAttemptIds?.has("leg-task-exp-1")).toBe(true);
		expect(recLegTask.obligation.executionObserved).toBe(true);
		expect(evaluateObligationSettlement(legTaskProj, recLegTask.obligation).kind).toBe("pending");
		legTaskProj.tasks = {
			...legTaskProj.tasks,
			"durable-leg-task": {
				task: { status: "completed", objectiveId: "o-leg-task" },
				attemptIds: ["leg-task-exp-1", "leg-task-cancel-2", "leg-task-recover-3"],
			} as unknown as (typeof legTaskProj.tasks)[string],
		};
		legTaskProj.attempts = {
			...legTaskProj.attempts,
			"leg-task-recover-3": {
				attemptId: "leg-task-recover-3",
				taskId: "durable-leg-task",
				status: "completed",
				checkpointIds: [],
				result: { objectiveId: "o-leg-task", artifacts: [{ kind: "file", uri: "leg-task.ts" }] },
			} as unknown as (typeof legTaskProj.attempts)[string],
		};
		expect(evaluateObligationSettlement(legTaskProj, recLegTask.obligation).kind).toBe("review");

		// Ambiguous legacy cases stay pending and preserve omitted supersededAttemptIds across sibling save()/load().
		const ambMissingProj = makeActiveObjectiveProjection("o-amb-missing", "o-amb-missing");
		const ambMissing = reconcileObligationIdentity(
			ambMissingProj,
			legacyById.get("o-amb-missing:c-amb-missing:worker")!,
		);
		expect(ambMissing.ambiguous).toBe(true);
		expect(ambMissing.obligation.supersededAttemptIds).toBeUndefined();
		expect(evaluateObligationSettlement(ambMissingProj, ambMissing.obligation).kind).toBe("pending");

		const ambTwoOrigin = originOf("o-amb-two", "c-amb-two");
		const ambTwoProj = makeActiveObjectiveProjection("o-amb-two", "o-amb-two");
		ambTwoProj.attempts = {
			"two-exp-1": {
				attemptId: "two-exp-1",
				taskId: "durable-two-a",
				status: "expired",
				executionStartedAt: "2026-11-26T12:00:02.000Z",
				checkpointIds: [],
				dispatch: { objectiveRouteOrigin: ambTwoOrigin },
			} as unknown as (typeof ambTwoProj.attempts)[string],
			"two-exp-2": {
				attemptId: "two-exp-2",
				taskId: "durable-two-b",
				status: "expired",
				executionStartedAt: "2026-11-26T12:00:03.000Z",
				checkpointIds: [],
				dispatch: { objectiveRouteOrigin: ambTwoOrigin },
			} as unknown as (typeof ambTwoProj.attempts)[string],
		};
		const ambTwo = reconcileObligationIdentity(ambTwoProj, legacyById.get("o-amb-two:c-amb-two:worker")!);
		expect(ambTwo.ambiguous).toBe(true);
		expect(ambTwo.obligation.supersededAttemptIds).toBeUndefined();
		expect(evaluateObligationSettlement(ambTwoProj, ambTwo.obligation).kind).toBe("pending");

		const ambNoOrigProj = makeActiveObjectiveProjection("o-amb-noorig", "o-amb-noorig");
		ambNoOrigProj.tasks = {
			"durable-other-task": {
				task: { status: "cancelled", objectiveId: "o-amb-noorig" },
				attemptIds: ["noorig-exp-1"],
			} as unknown as (typeof ambNoOrigProj.tasks)[string],
		};
		ambNoOrigProj.attempts = {
			"noorig-exp-1": {
				attemptId: "noorig-exp-1",
				taskId: "durable-other-task",
				status: "expired",
				executionStartedAt: "2026-11-26T12:00:02.000Z",
				checkpointIds: [],
			} as unknown as (typeof ambNoOrigProj.attempts)[string],
		};
		const ambNoOrig = reconcileObligationIdentity(ambNoOrigProj, legacyById.get("o-amb-noorig:c-amb-noorig:worker")!);
		expect(ambNoOrig.ambiguous).toBe(true);
		expect(ambNoOrig.obligation.supersededAttemptIds).toBeUndefined();
		expect(evaluateObligationSettlement(ambNoOrigProj, ambNoOrig.obligation).kind).toBe("pending");

		const savedSibling = legacyById.get("o-sib:c-sib:worker")!;
		legacyStore.save([
			ambMissing.obligation,
			ambTwo.obligation,
			ambNoOrig.obligation,
			{ ...savedSibling, pendingStart: true },
		]);
		const reloadedLegacyRaw = JSON.parse(readFileSync(legacyStorePath, "utf-8")) as Array<Record<string, unknown>>;
		for (const id of [
			"o-amb-missing:c-amb-missing:worker",
			"o-amb-two:c-amb-two:worker",
			"o-amb-noorig:c-amb-noorig:worker",
		]) {
			const row = reloadedLegacyRaw.find((entry) => entry.obligationId === id);
			expect(row).toBeDefined();
			expect("supersededAttemptIds" in row!).toBe(false);
		}
		const reloadedLegacy = legacyStore.load();
		expect(reloadedLegacy.ok).toBe(true);
		if (reloadedLegacy.ok) {
			for (const id of [
				"o-amb-missing:c-amb-missing:worker",
				"o-amb-two:c-amb-two:worker",
				"o-amb-noorig:c-amb-noorig:worker",
			]) {
				const entry = reloadedLegacy.entries.find((item) => item.obligationId === id);
				expect(entry?.supersededAttemptIds).toBeUndefined();
			}
			expect(reloadedLegacy.entries.find((item) => item.obligationId === "o-sib:c-sib:worker")?.pendingStart).toBe(
				true,
			);
		}
	} finally {
		rmSync(expDir, { recursive: true, force: true });
	}
});
