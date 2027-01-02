import "./setup-tool-catalog.ts";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { compileExecutionCharter } from "../src/core/autonomy/execution-charter.ts";
import {
	deliveryCandidateIdentityLost,
	executeDelivery,
} from "../src/core/objective-execution/delivery-coordinator.ts";
import {
	formatDeliveryReceiptEndpoint,
	observeDeliveryAdmission,
	resolveLocalGitDestinationSync,
	sanitizeDeliveryEndpoint,
	sanitizeDeliveryErrorText,
} from "../src/core/objective-execution/delivery-intent.ts";
import {
	CandidateChangedBeforeDispatch,
	createRepoGitDelivery,
	provePushReceipt,
	proveTagReceipt,
} from "../src/core/objective-execution/delivery-proof.ts";
import {
	createIsolatedCommitRepo,
	createNodeFakeGpgHelper,
	FAKE_PGP_BEGIN,
	FAKE_PGP_END,
	initR20DeliveryDriftFixture,
	withIsolatedGitEnv,
} from "./fixtures/project-rule-composition.ts";

function initDeliveryTagFixture(
	dir: string,
	runGit: (cwd: string, ...args: string[]) => string,
	configureRepoLocalGit: (cwd: string) => void,
) {
	const mainRepo = join(dir, "main-repo");
	const bareRemote = join(dir, "tag-remote.git");
	const tagRepo = join(dir, "tag-repo");
	mkdirSync(mainRepo, { recursive: true });
	runGit(mainRepo, "init");
	configureRepoLocalGit(mainRepo);
	writeFileSync(join(mainRepo, "owned.txt"), "base\n", "utf-8");
	runGit(mainRepo, "add", ".");
	runGit(mainRepo, "commit", "-m", "initial");
	mkdirSync(bareRemote, { recursive: true });
	runGit(bareRemote, "init", "--bare");
	configureRepoLocalGit(bareRemote);
	cpSync(mainRepo, tagRepo, { recursive: true });
	runGit(tagRepo, "remote", "add", "origin", bareRemote);
	const tagSha = runGit(tagRepo, "rev-parse", "HEAD").trim();
	const tagDelivery = createRepoGitDelivery(tagRepo);
	return { mainRepo, bareRemote, tagRepo, tagSha, tagDelivery };
}

it("closes R13-D/R14-D/R15-D/R16-D delivery commondir, beforeWrite, pushTag swap, and tag object proof", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r13d-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const { mainRepo, bareRemote, tagRepo, tagSha, tagDelivery } = initDeliveryTagFixture(
				dir,
				runGit,
				configureRepoLocalGit,
			);
			const otherRepo = join(dir, "other-repo");
			const linkedWt = join(dir, "linked-wt");
			cpSync(mainRepo, otherRepo, { recursive: true });
			runGit(mainRepo, "worktree", "add", linkedWt, "-b", "wt-branch");
			const wtHead = runGit(linkedWt, "rev-parse", "HEAD").trim();
			const wtDelivery = createRepoGitDelivery(linkedWt);
			const wtGitFile = readFileSync(join(linkedWt, ".git"), "utf-8").trim();
			const wtGitDir = wtGitFile.replace(/^gitdir:\s*/, "");
			const commonDirFile = join(wtGitDir, "commondir");
			const originalCommonDir = readFileSync(commonDirFile, "utf-8");
			try {
				writeFileSync(commonDirFile, `${join(otherRepo, ".git")}\n`, "utf-8");
				await expect(wtDelivery.tag("v-repointed", undefined, wtHead)).rejects.toThrow(
					"delivery_repository_unverified",
				);
			} finally {
				writeFileSync(commonDirFile, originalCommonDir, "utf-8");
			}

			const commitRepo = join(dir, "commit-repo");
			cpSync(mainRepo, commitRepo, { recursive: true });
			const commitDelivery = createRepoGitDelivery(commitRepo);
			writeFileSync(join(commitRepo, "owned.txt"), "approved edit\n", "utf-8");
			const certified = await commitDelivery.certifyOwnedCandidate(["owned.txt"]);
			await expect(
				commitDelivery.commit({
					paths: ["owned.txt"],
					approvedParent: certified.parent,
					approvedTreeOid: certified.tree,
					approvalBinding: certified.approvalBinding,
					message: "mutate before write",
					beforeWrite: () => {
						writeFileSync(join(commitRepo, "owned.txt"), "mutated after certify\n", "utf-8");
					},
				}),
			).rejects.toThrow(CandidateChangedBeforeDispatch);

			// pushTag must reject annotated->lightweight and different-annotation swaps pointing at the same commit.
			runGit(tagRepo, "tag", "-m", "annotated original", "v-swap-lw", tagSha);
			await expect(
				tagDelivery.pushTag({ name: "v-swap-lw", remote: "origin", expectedSha: tagSha }, undefined, () => {
					runGit(tagRepo, "tag", "-f", "v-swap-lw", tagSha);
				}),
			).rejects.toThrow(CandidateChangedBeforeDispatch);
			expect(() => runGit(bareRemote, "rev-parse", "--verify", "refs/tags/v-swap-lw")).toThrow();

			runGit(tagRepo, "tag", "-m", "annotated original", "v-swap-ann", tagSha);
			await expect(
				tagDelivery.pushTag({ name: "v-swap-ann", remote: "origin", expectedSha: tagSha }, undefined, () => {
					runGit(tagRepo, "tag", "-f", "-m", "different annotation", "v-swap-ann", tagSha);
				}),
			).rejects.toThrow(CandidateChangedBeforeDispatch);
			expect(() => runGit(bareRemote, "rev-parse", "--verify", "refs/tags/v-swap-ann")).toThrow();

			// R15-D #6: end-to-end executeDelivery tag+push binds objectSha and keeps tag proven when pushTag fails.
			for (const [tagName, replaceTag] of [
				["v-r15-lw", () => runGit(tagRepo, "tag", "-f", "v-r15-lw", tagSha)],
				["v-r15-ann", () => runGit(tagRepo, "tag", "-f", "-m", "re-annotated", "v-r15-ann", tagSha)],
			] as const) {
				let capturedExpectedObjectSha: string | undefined;
				let originalObjectSha: string | undefined;
				const charter = compileExecutionCharter({
					objectiveId: `r15-tag-${tagName}`,
					initialGrants: { git: { tag_name: tagName, tag_push: true } },
					admission: {
						upstream: { remote: "origin", ref: "refs/heads/main" },
						baselineDirty: false,
						detached: false,
					},
				});
				const sideEffects = await executeDelivery({
					charter,
					git: {
						...tagDelivery,
						async pushTag(request, signal, beforeWrite) {
							capturedExpectedObjectSha = (request as { expectedObjectSha?: string }).expectedObjectSha;
							originalObjectSha = runGit(tagRepo, "rev-parse", `refs/tags/${tagName}`).trim();
							replaceTag();
							return tagDelivery.pushTag!(request, signal, beforeWrite);
						},
					},
					candidateRevision: tagSha,
					candidateUntrackedPaths: [],
					attributedPaths: [],
					worktreeClean: true,
				});
				expect(capturedExpectedObjectSha).toBe(originalObjectSha);
				expect(sideEffects.tag?.state).toBe("proven");
				expect(sideEffects.tag_push).toMatchObject({
					state: "failed",
					error: expect.stringContaining("tag_object_mismatch"),
				});
				expect(deliveryCandidateIdentityLost(sideEffects)).toBe(false);
				expect(() => runGit(bareRemote, "rev-parse", "--verify", `refs/tags/${tagName}`)).toThrow();
			}

			// R16-D #7: tag() returns the created annotated object SHA, rejects existing refs, and proveTagReceipt rejects swaps right after tag().
			const createdTag = await tagDelivery.tag!("v-r16-created", undefined, tagSha);
			const createdObj = runGit(tagRepo, "rev-parse", "refs/tags/v-r16-created").trim();
			expect(createdTag).toEqual({ tag: "v-r16-created", targetSha: tagSha, objectSha: createdObj });
			await expect(tagDelivery.tag!("v-r16-created", undefined, tagSha)).rejects.toThrow();
			expect(runGit(tagRepo, "rev-parse", "refs/tags/v-r16-created").trim()).toBe(createdObj);

			for (const [tagName, replaceTag] of [
				["v-r16-imm-lw", (name: string) => runGit(tagRepo, "tag", "-f", name, tagSha)],
				["v-r16-imm-ann", (name: string) => runGit(tagRepo, "tag", "-f", "-m", "re-annotated", name, tagSha)],
			] as const) {
				let capturedObjectSha: string | undefined;
				const charter = compileExecutionCharter({
					objectiveId: `r16-tag-${tagName}`,
					initialGrants: { git: { tag_name: tagName, tag_push: false } },
					admission: {
						upstream: { remote: "origin", ref: "refs/heads/main" },
						baselineDirty: false,
						detached: false,
					},
				});
				const sideEffects = await executeDelivery({
					charter,
					git: {
						...tagDelivery,
						async tag(name, signal, targetSha, beforeWrite) {
							const created = await tagDelivery.tag!(name, signal, targetSha, beforeWrite);
							capturedObjectSha = created?.objectSha;
							replaceTag(tagName);
							return created;
						},
					},
					candidateRevision: tagSha,
					candidateUntrackedPaths: [],
					attributedPaths: [],
					worktreeClean: true,
				});
				expect(capturedObjectSha).toBeTruthy();
				const swappedObj = runGit(tagRepo, "rev-parse", `refs/tags/${tagName}`).trim();
				expect(swappedObj).not.toBe(capturedObjectSha);
				expect(sideEffects.tag).toMatchObject({ state: "failed", error: "tag_object_mismatch" });
				expect(
					proveTagReceipt({
						reportedTag: tagName,
						expectedTargetSha: tagSha,
						expectedObjectSha: capturedObjectSha,
						observation: { tag: tagName, commitSha: tagSha, objectSha: swappedObj },
					}),
				).toMatchObject({ state: "failed", error: "tag_object_mismatch" });
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);

it("closes R17-D symbolic/signed tag guards and R18-D #7 nested refs/tags lookup", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r17d-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const { bareRemote, tagRepo, tagSha, tagDelivery } = initDeliveryTagFixture(
				dir,
				runGit,
				configureRepoLocalGit,
			);

			// R17-D #7: reject dangling symbolic tag refs without dereferencing, and honor tag signing configuration.
			runGit(tagRepo, "symbolic-ref", "refs/tags/v-r17-sym", "refs/heads/r17-sym-target");
			await expect(tagDelivery.tag!("v-r17-sym", undefined, tagSha)).rejects.toThrow("tag_ref_symbolic");
			expect(() => runGit(tagRepo, "rev-parse", "--verify", "refs/heads/r17-sym-target")).toThrow();
			await expect(tagDelivery.proveTag!("v-r17-sym")).rejects.toThrow("tag_ref_symbolic");

			const missingGpgPath = join(dir, "nonexistent-gpg-bin").replaceAll("\\", "/");
			try {
				runGit(tagRepo, "config", "tag.gpgSign", "true");
				runGit(tagRepo, "config", "gpg.program", missingGpgPath);
				await expect(tagDelivery.tag!("v-r17-sign-fail", undefined, tagSha)).rejects.toThrow();
				expect(() => runGit(tagRepo, "rev-parse", "--verify", "refs/tags/v-r17-sign-fail")).toThrow();
			} finally {
				for (const key of ["tag.gpgSign", "gpg.program"]) {
					try {
						runGit(tagRepo, "config", "--unset", key);
					} catch {}
				}
			}

			const fakeGpgPath = join(dir, process.platform === "win32" ? "fake-gpg.cmd" : "fake-gpg.sh");
			if (process.platform === "win32") {
				writeFileSync(
					fakeGpgPath,
					[
						"@echo off",
						">&2 echo [GNUPG:] SIG_CREATED D 1 8 00 0 0",
						`echo ${FAKE_PGP_BEGIN}`,
						"echo.",
						"echo fake",
						`echo ${FAKE_PGP_END}`,
						"",
					].join("\r\n"),
					"utf-8",
				);
			} else {
				writeFileSync(
					fakeGpgPath,
					[
						"#!/bin/sh",
						"cat >/dev/null",
						'echo "[GNUPG:] SIG_CREATED D 1 8 00 0 0" >&2',
						`printf '%s\\n\\nfake\\n%s\\n' '${FAKE_PGP_BEGIN}' '${FAKE_PGP_END}'`,
						"",
					].join("\n"),
					"utf-8",
				);
				chmodSync(fakeGpgPath, 0o755);
			}
			try {
				runGit(tagRepo, "config", "tag.gpgSign", "false");
				runGit(tagRepo, "config", "tag.forceSignAnnotated", "true");
				runGit(tagRepo, "config", "gpg.program", fakeGpgPath.replaceAll("\\", "/"));
				const signed = await tagDelivery.tag!("v-r17-signed", undefined, tagSha);
				expect(signed?.objectSha).toBe(runGit(tagRepo, "rev-parse", "refs/tags/v-r17-signed").trim());
				expect(runGit(tagRepo, "cat-file", "tag", "refs/tags/v-r17-signed")).toContain("PGP SIGNATURE");
			} finally {
				for (const key of ["tag.gpgSign", "tag.forceSignAnnotated", "gpg.program"]) {
					try {
						runGit(tagRepo, "config", "--unset", key);
					} catch {}
				}
			}

			// R18-D #7: nested refs/tags/refs/tags/<name> must not satisfy exact refs/tags/<name> lookups or block creation.
			runGit(tagRepo, "update-ref", "refs/tags/refs/tags/v-r18-nested", tagSha);
			await expect(tagDelivery.proveTag!("v-r18-nested")).rejects.toThrow();
			await expect(
				tagDelivery.pushTag!({ name: "v-r18-nested", remote: "origin", expectedSha: tagSha }),
			).rejects.toThrow();
			const nestedCreated = await tagDelivery.tag!("v-r18-nested", undefined, tagSha);
			expect(nestedCreated?.objectSha).toBe(runGit(tagRepo, "rev-parse", "refs/tags/v-r18-nested").trim());

			runGit(tagRepo, "tag", "-m", "exact tag to move", "v-r18-moved", tagSha);
			const movedObjSha = runGit(tagRepo, "rev-parse", "refs/tags/v-r18-moved").trim();
			runGit(tagRepo, "update-ref", "refs/tags/refs/tags/v-r18-moved", movedObjSha);
			runGit(tagRepo, "update-ref", "-d", "refs/tags/v-r18-moved");
			await expect(tagDelivery.proveTag!("v-r18-moved")).rejects.toThrow();
			await expect(
				tagDelivery.pushTag!({
					name: "v-r18-moved",
					remote: "origin",
					expectedSha: tagSha,
					expectedObjectSha: movedObjSha,
				}),
			).rejects.toThrow();
			expect(() => runGit(bareRemote, "rev-parse", "--verify", "refs/tags/v-r18-moved")).toThrow();
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("closes R18-D #6/Later and R19-D #9 signing-time drift, guard invalidation, committer identity, and untracked files", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r18d-sign-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const { tagRepo, tagSha, tagDelivery } = initDeliveryTagFixture(dir, runGit, configureRepoLocalGit);
			const { writeNodeFakeGpg, clearGitLocationJs, runWithSigner } = createNodeFakeGpgHelper(dir, tagRepo, runGit);

			// #6a: signer dirties checkout (writes + stages file) before returning.
			const dirtyFilePath = join(tagRepo, "r18-dirty-during-sign.txt");
			const dirtyGpg = writeNodeFakeGpg(
				"r18-gpg-dirty",
				[
					clearGitLocationJs,
					`writeFileSync(${JSON.stringify(dirtyFilePath)}, "dirty\\n", "utf-8");`,
					`execFileSync("git", ["add", "r18-dirty-during-sign.txt"], { cwd: ${JSON.stringify(tagRepo)}, env: cleanEnv });`,
				].join("\n"),
			);
			try {
				await runWithSigner(dirtyGpg, async () => {
					await expect(tagDelivery.tag!("v-r18-dirty-sign", undefined, tagSha)).rejects.toThrow(
						CandidateChangedBeforeDispatch,
					);
				});
				expect(() => runGit(tagRepo, "rev-parse", "--verify", "refs/tags/v-r18-dirty-sign")).toThrow();
			} finally {
				try {
					runGit(tagRepo, "reset", "HEAD", "--", "r18-dirty-during-sign.txt");
				} catch {}
				rmSync(dirtyFilePath, { force: true });
			}

			// #6b: signer moves HEAD (clearing GIT_DIR so commit lands on tagRepo, not signing tmpDir).
			const moveHeadFilePath = join(tagRepo, "r18-moved-head.txt");
			const moveHeadGpg = writeNodeFakeGpg(
				"r18-gpg-move-head",
				[
					clearGitLocationJs,
					`writeFileSync(${JSON.stringify(moveHeadFilePath)}, "moved\\n", "utf-8");`,
					`execFileSync("git", ["add", "r18-moved-head.txt"], { cwd: ${JSON.stringify(tagRepo)}, env: cleanEnv });`,
					`execFileSync("git", ["commit", "-m", "move head during sign"], { cwd: ${JSON.stringify(tagRepo)}, env: cleanEnv });`,
				].join("\n"),
			);
			try {
				await runWithSigner(moveHeadGpg, async () => {
					await expect(tagDelivery.tag!("v-r18-head-moved-sign", undefined, tagSha)).rejects.toThrow(
						CandidateChangedBeforeDispatch,
					);
				});
				expect(() => runGit(tagRepo, "rev-parse", "--verify", "refs/tags/v-r18-head-moved-sign")).toThrow();
			} finally {
				runGit(tagRepo, "reset", "--hard", tagSha);
			}

			// #6c: live beforeWrite guard invalidated during signing.
			const guardFlagPath = join(dir, "r18-guard-invalidated.flag");
			const guardGpg = writeNodeFakeGpg(
				"r18-gpg-guard",
				`writeFileSync(${JSON.stringify(guardFlagPath)}, "invalid\\n", "utf-8");`,
			);
			await runWithSigner(guardGpg, async () => {
				await expect(
					tagDelivery.tag!("v-r18-guard-sign", undefined, tagSha, () => {
						let invalidated = false;
						try {
							readFileSync(guardFlagPath, "utf-8");
							invalidated = true;
						} catch {}
						if (invalidated) throw new Error("r18_guard_invalidated");
					}),
				).rejects.toThrow("r18_guard_invalidated");
			});
			expect(() => runGit(tagRepo, "rev-parse", "--verify", "refs/tags/v-r18-guard-sign")).toThrow();

			// Later: committer.name/committer.email take precedence over user.name/user.email for tagger and default -u signing key.
			const argvLogPath = join(dir, "r18-gpg-argv.json");
			const argvGpg = writeNodeFakeGpg(
				"r18-gpg-argv",
				`writeFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)), "utf-8");`,
			);
			const prevUserName = runGit(tagRepo, "config", "--get", "user.name").trim();
			const prevUserEmail = runGit(tagRepo, "config", "--get", "user.email").trim();
			try {
				runGit(tagRepo, "config", "--local", "user.name", "Distinct Author");
				runGit(tagRepo, "config", "--local", "user.email", "author@example.com");
				runGit(tagRepo, "config", "--local", "committer.name", "Committer Identity");
				runGit(tagRepo, "config", "--local", "committer.email", "committer@example.com");
				try {
					runGit(tagRepo, "config", "--local", "--unset", "user.signingKey");
				} catch {}
				await runWithSigner(argvGpg, async () => {
					await tagDelivery.tag!("v-r18-committer-sign", undefined, tagSha);
				});
				expect(runGit(tagRepo, "cat-file", "tag", "refs/tags/v-r18-committer-sign")).toContain(
					"\ntagger Committer Identity <committer@example.com> ",
				);
				const loggedArgv = JSON.parse(readFileSync(argvLogPath, "utf-8")) as string[];
				let signingKey: string | undefined;
				for (let i = 0; i < loggedArgv.length; i += 1) {
					const arg = loggedArgv[i]!;
					if (arg === "--") break;
					if (arg === "--local-user") {
						signingKey = loggedArgv[i + 1];
						i += 1;
					} else if (arg.startsWith("--local-user=")) {
						signingKey = arg.slice("--local-user=".length);
					} else if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
						const shortFlags = arg.slice(1);
						const uIdx = shortFlags.indexOf("u");
						if (uIdx >= 0 && uIdx === shortFlags.length - 1) {
							signingKey = loggedArgv[i + 1];
							i += 1;
						} else if (uIdx >= 0) {
							signingKey = shortFlags.slice(uIdx + 1);
						}
					}
				}
				expect(signingKey).toBe("Committer Identity <committer@example.com>");
			} finally {
				runGit(tagRepo, "config", "--local", "user.name", prevUserName);
				runGit(tagRepo, "config", "--local", "user.email", prevUserEmail);
				for (const key of ["committer.name", "committer.email"]) {
					try {
						runGit(tagRepo, "config", "--unset", key);
					} catch {}
				}
			}

			// R19-D #9: status.showUntrackedFiles=no must not hide an untracked file created during signing.
			const untrackedFilePath = join(tagRepo, "r19-untracked-during-sign.txt");
			const untrackedGpg = writeNodeFakeGpg(
				"r19-gpg-untracked",
				`writeFileSync(${JSON.stringify(untrackedFilePath)}, "untracked\\n", "utf-8");`,
			);
			try {
				runGit(tagRepo, "config", "--local", "status.showUntrackedFiles", "no");
				await runWithSigner(untrackedGpg, async () => {
					await expect(tagDelivery.tag!("v-r19-untracked-sign", undefined, tagSha)).rejects.toThrow(
						CandidateChangedBeforeDispatch,
					);
				});
				expect(() => runGit(tagRepo, "rev-parse", "--verify", "refs/tags/v-r19-untracked-sign")).toThrow();
			} finally {
				try {
					runGit(tagRepo, "config", "--local", "--unset", "status.showUntrackedFiles");
				} catch {}
				rmSync(untrackedFilePath, { force: true });
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("closes R19-D #2 push.followTags suppression and mid-read beforeWrite guard invalidation", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r19d-follow-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const { bareRemote, tagRepo, tagSha, tagDelivery } = initDeliveryTagFixture(
				dir,
				runGit,
				configureRepoLocalGit,
			);
			const prevTagBranch = runGit(tagRepo, "rev-parse", "--abbrev-ref", "HEAD").trim();
			const followBranch = "r19-follow-tags";
			const followFile = join(tagRepo, "r19-follow.txt");
			try {
				runGit(tagRepo, "checkout", "-b", followBranch, tagSha);
				runGit(tagRepo, "push", "-u", "origin", followBranch);
				runGit(tagRepo, "config", "--local", "push.followTags", "true");

				writeFileSync(followFile, "c1\n", "utf-8");
				runGit(tagRepo, "add", "r19-follow.txt");
				runGit(tagRepo, "commit", "-m", "r19 c1");
				const c1Sha = runGit(tagRepo, "rev-parse", "HEAD").trim();
				runGit(tagRepo, "tag", "-m", "unapproved follow tag", "v-r19-unapproved-follow", c1Sha);

				let pushGuardCalls = 0;
				await expect(
					tagDelivery.push(
						{ remote: "origin", ref: `refs/heads/${followBranch}`, expectedSha: c1Sha },
						undefined,
						() => {
							pushGuardCalls += 1;
							if (pushGuardCalls === 2) throw new Error("r19_push_guard_invalidated");
						},
					),
				).rejects.toThrow("r19_push_guard_invalidated");
				expect(pushGuardCalls).toBe(2);
				expect(runGit(bareRemote, "rev-parse", `refs/heads/${followBranch}`).trim()).toBe(tagSha);

				await expect(
					tagDelivery.push({ remote: "origin", ref: `refs/heads/${followBranch}`, expectedSha: c1Sha }),
				).resolves.toEqual({ remote: "origin", ref: `refs/heads/${followBranch}`, endpoint: bareRemote });
				expect(runGit(bareRemote, "rev-parse", `refs/heads/${followBranch}`).trim()).toBe(c1Sha);
				expect(() => runGit(bareRemote, "rev-parse", "--verify", "refs/tags/v-r19-unapproved-follow")).toThrow();

				runGit(tagRepo, "tag", "-m", "ancestor follow tag", "v-r19-ancestor-follow", c1Sha);
				writeFileSync(followFile, "c2\n", "utf-8");
				runGit(tagRepo, "add", "r19-follow.txt");
				runGit(tagRepo, "commit", "-m", "r19 c2");
				const c2Sha = runGit(tagRepo, "rev-parse", "HEAD").trim();
				runGit(tagRepo, "tag", "-m", "approved tag", "v-r19-approved-tag", c2Sha);
				const approvedObjSha = runGit(tagRepo, "rev-parse", "refs/tags/v-r19-approved-tag").trim();

				let pushTagGuardCalls = 0;
				await expect(
					tagDelivery.pushTag!(
						{
							name: "v-r19-approved-tag",
							remote: "origin",
							expectedSha: c2Sha,
							expectedObjectSha: approvedObjSha,
						},
						undefined,
						() => {
							pushTagGuardCalls += 1;
							if (pushTagGuardCalls === 2) throw new Error("r19_push_tag_guard_invalidated");
						},
					),
				).rejects.toThrow("r19_push_tag_guard_invalidated");
				expect(pushTagGuardCalls).toBe(2);
				expect(() => runGit(bareRemote, "rev-parse", "--verify", "refs/tags/v-r19-approved-tag")).toThrow();

				await expect(
					tagDelivery.pushTag!({
						name: "v-r19-approved-tag",
						remote: "origin",
						expectedSha: c2Sha,
						expectedObjectSha: approvedObjSha,
					}),
				).resolves.toEqual({
					remote: "origin",
					endpoint: bareRemote,
					tag: "v-r19-approved-tag",
					observedSha: c2Sha,
					observedObjectSha: approvedObjSha,
				});
				expect(runGit(bareRemote, "rev-parse", "refs/tags/v-r19-approved-tag").trim()).toBe(approvedObjSha);
				expect(() => runGit(bareRemote, "rev-parse", "--verify", "refs/tags/v-r19-ancestor-follow")).toThrow();
			} finally {
				try {
					runGit(tagRepo, "config", "--local", "--unset", "push.followTags");
				} catch {}
				if (prevTagBranch === "HEAD") {
					runGit(tagRepo, "checkout", "--detach", "-f", tagSha);
				} else {
					runGit(tagRepo, "checkout", "-f", prevTagBranch);
				}
				rmSync(followFile, { force: true });
				for (const ref of [
					"refs/tags/v-r19-unapproved-follow",
					"refs/tags/v-r19-ancestor-follow",
					"refs/tags/v-r19-approved-tag",
				]) {
					try {
						runGit(tagRepo, "update-ref", "-d", ref);
					} catch {}
					try {
						runGit(bareRemote, "update-ref", "-d", ref);
					} catch {}
				}
				try {
					runGit(tagRepo, "branch", "-D", followBranch);
				} catch {}
				try {
					runGit(bareRemote, "update-ref", "-d", `refs/heads/${followBranch}`);
				} catch {}
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("closes R20 #1 and R21 #2 branch ref validation, localDestination binding, separate pushurl pinning, and endpoint sanitization (5A)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r20-delivery-5a-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const bareA = join(dir, "bare-a.git").replaceAll("\\", "/");
			const bareB = join(dir, "bare-b.git").replaceAll("\\", "/");
			const bareAUrl = pathToFileURL(bareA).href;
			const repo = join(dir, "repo");
			for (const bare of [bareA, bareB]) {
				mkdirSync(bare, { recursive: true });
				runGit(bare, "init", "--bare");
				configureRepoLocalGit(bare);
			}
			mkdirSync(repo, { recursive: true });
			runGit(repo, "init");
			configureRepoLocalGit(repo);
			runGit(repo, "checkout", "-B", "main");
			writeFileSync(join(repo, "file.txt"), "base\n", "utf-8");
			runGit(repo, "add", ".");
			runGit(repo, "commit", "-m", "base");
			const baseSha = runGit(repo, "rev-parse", "HEAD").trim();
			runGit(repo, "remote", "add", "origin", bareA);
			runGit(repo, "push", "-u", "origin", "main");

			writeFileSync(join(repo, "file.txt"), "next\n", "utf-8");
			runGit(repo, "add", ".");
			runGit(repo, "commit", "-m", "next");
			const nextSha = runGit(repo, "rev-parse", "HEAD").trim();
			const unsetConfig = (key: string) => {
				try {
					runGit(repo, "config", "--local", "--unset-all", key);
				} catch {}
			};

			// 1. branch.main.merge = refs/tags/release rejected at admission, charter, push, and proveDelivery.
			const repoDelivery = createRepoGitDelivery(repo);
			try {
				runGit(repo, "config", "--local", "branch.main.merge", "refs/tags/release");
				const badAdmission = observeDeliveryAdmission(repo);
				expect(badAdmission.upstream).toBeNull();
				const badCharter = compileExecutionCharter({
					objectiveId: "r20-bad-merge",
					initialGrants: { git: { push: true } },
					admission: badAdmission,
				});
				expect(badCharter.delivery.git.push).toBe(false);
				expect(badCharter.delivery.unresolved).toContainEqual({
					action: "push",
					error: "push_upstream_unavailable",
				});
				await expect(
					repoDelivery.push({ remote: "origin", ref: "refs/tags/release", expectedSha: nextSha }),
				).rejects.toThrow("push_upstream_unavailable");
				await expect(
					repoDelivery.proveDelivery({
						candidateUntrackedPaths: [],
						push: { remote: "origin", ref: "refs/tags/release", expectedSha: nextSha },
					}),
				).rejects.toThrow("push_upstream_unavailable");
				expect(() => runGit(bareA, "rev-parse", "--verify", "refs/tags/release")).toThrow();
			} finally {
				runGit(repo, "config", "--local", "branch.main.merge", "refs/heads/main");
			}

			// 2. Explicit invalid/malformed push_ref values rejected across charter, coordinator, receipt, push, and proof.
			const validAdmission = observeDeliveryAdmission(repo);
			expect(validAdmission.upstream).toEqual({
				remote: "origin",
				ref: "refs/heads/main",
				endpoint: bareA,
				localDestination: expect.objectContaining({ canonicalPath: realpathSync.native(bareA) }),
			});
			for (const badRef of [
				"refs/tags/release",
				"refs/heads/",
				"refs/heads/a..b",
				"refs/heads/a:refs/tags/b",
				"refs/heads/foo.lock",
			]) {
				const badCharter = compileExecutionCharter({
					objectiveId: "r20-bad-explicit-ref",
					initialGrants: { git: { push: true, push_remote: "origin", push_ref: badRef } },
					admission: validAdmission,
				});
				expect(badCharter.delivery.git.push).toBe(false);
				expect(badCharter.delivery.unresolved).toContainEqual({
					action: "push",
					error: "push_upstream_unavailable",
				});
				const executed = await executeDelivery({
					charter: badCharter,
					git: repoDelivery,
					candidateRevision: nextSha,
					candidateUntrackedPaths: [],
					attributedPaths: [],
					worktreeClean: true,
				});
				expect(executed.push).toEqual({ state: "failed", error: "push_upstream_unavailable" });
				expect(
					provePushReceipt(
						{ remote: "origin", ref: badRef, expectedSha: nextSha, endpoint: bareA },
						{
							head: nextSha,
							parent: baseSha,
							tree: "t",
							attributableResidue: [],
							push: { remote: "origin", ref: badRef, endpoint: bareA, observedSha: nextSha },
						},
					),
				).toEqual({ state: "failed", error: "push_upstream_unavailable" });
				await expect(repoDelivery.push({ remote: "origin", ref: badRef, expectedSha: nextSha })).rejects.toThrow(
					"push_upstream_unavailable",
				);
				await expect(
					repoDelivery.proveDelivery({
						candidateUntrackedPaths: [],
						push: { remote: "origin", ref: badRef, expectedSha: nextSha },
					}),
				).rejects.toThrow("push_upstream_unavailable");
			}

			// 3. Multi-pushurl and multi-url at admission yield upstream: null and unresolved push/tag_push.
			try {
				runGit(repo, "config", "--local", "--add", "remote.origin.pushurl", bareA);
				runGit(repo, "config", "--local", "--add", "remote.origin.pushurl", bareB);
				const multiAdmission = observeDeliveryAdmission(repo);
				expect(multiAdmission.upstream).toBeNull();
				const multiCharter = compileExecutionCharter({
					objectiveId: "r20-multi-pushurl",
					initialGrants: { git: { push: true, tag_name: "v-r20-multi", tag_push: true } },
					admission: multiAdmission,
				});
				expect(multiCharter.delivery.unresolved).toContainEqual({
					action: "push",
					error: "push_upstream_unavailable",
				});
				expect(multiCharter.delivery.unresolved).toContainEqual({
					action: "tag_push",
					error: "tag_push_upstream_unavailable",
				});
			} finally {
				unsetConfig("remote.origin.pushurl");
			}
			try {
				runGit(repo, "config", "--local", "--add", "remote.origin.url", bareB);
				const multiUrlAdmission = observeDeliveryAdmission(repo);
				expect(multiUrlAdmission.upstream).toBeNull();
				const multiUrlCharter = compileExecutionCharter({
					objectiveId: "r20-multi-url",
					initialGrants: { git: { push: true, tag_name: "v-r20-multi-url", tag_push: true } },
					admission: multiUrlAdmission,
				});
				expect(multiUrlCharter.delivery.unresolved).toContainEqual({
					action: "push",
					error: "push_upstream_unavailable",
				});
				expect(multiUrlCharter.delivery.unresolved).toContainEqual({
					action: "tag_push",
					error: "tag_push_upstream_unavailable",
				});
			} finally {
				runGit(repo, "config", "--local", "--replace-all", "remote.origin.url", bareA);
			}

			// 4. R21 #2: credential-bearing endpoint sanitization and file:// query/hash/userinfo rejection.
			const authUrl = (user: string, secret: string, host: string, tail = "") =>
				["https://", user, ":", secret, "@", host, tail].join("");
			const fakePat = ["ghp", "1".repeat(36)].join("_");
			const tokenUrl = authUrl("alice", fakePat, "github.com/org/repo.git", "?token=secret#frag");
			const plainPassUrl = authUrl("alice", "plainpass", "git.corp/org/repo.git");
			expect(sanitizeDeliveryEndpoint(tokenUrl)).toBe("https://github.com/org/repo.git");
			expect(formatDeliveryReceiptEndpoint(tokenUrl)).toBe("https://github.com/org/repo.git");
			expect(sanitizeDeliveryErrorText(`push failed for ${tokenUrl}`, [tokenUrl])).toBe(
				"push failed for https://github.com/org/repo.git",
			);
			expect(sanitizeDeliveryEndpoint(plainPassUrl)).toBe("https://git.corp/org/repo.git");
			expect(formatDeliveryReceiptEndpoint(plainPassUrl)).toBe("https://git.corp/org/repo.git");
			expect(sanitizeDeliveryErrorText(`push failed for ${plainPassUrl}`, [plainPassUrl])).toBe(
				"push failed for https://git.corp/org/repo.git",
			);
			expect(sanitizeDeliveryErrorText(`push failed for ${plainPassUrl}`)).toBe(
				"push failed for https://git.corp/org/repo.git",
			);
			expect(resolveLocalGitDestinationSync(repo, bareAUrl)).toEqual(
				expect.objectContaining({ canonicalPath: realpathSync.native(bareA) }),
			);
			for (const badFileUrl of [
				`${bareAUrl}?token=secret`,
				`${bareAUrl}#frag`,
				bareAUrl.replace("file://", "file://alice:plainpass@"),
			]) {
				expect(resolveLocalGitDestinationSync(repo, badFileUrl)).toBeUndefined();
				try {
					runGit(repo, "config", "--local", "--replace-all", "remote.origin.url", badFileUrl);
					expect(observeDeliveryAdmission(repo).upstream).toBeNull();
				} finally {
					runGit(repo, "config", "--local", "--replace-all", "remote.origin.url", bareA);
				}
			}

			// 5. Separate remote.origin.url = bareA + remote.origin.pushurl = bareB pins and proves bareB only.
			runGit(repo, "config", "--local", "--replace-all", "remote.origin.pushurl", bareB);
			const sepAdmission = observeDeliveryAdmission(repo);
			expect(sepAdmission.upstream).toEqual({
				remote: "origin",
				ref: "refs/heads/main",
				endpoint: bareB,
				localDestination: expect.objectContaining({ canonicalPath: realpathSync.native(bareB) }),
			});
			const sepCharter = compileExecutionCharter({
				objectiveId: "r20-separate-pushurl",
				initialGrants: { git: { push: true, tag_name: "v-r20-sep", tag_push: true } },
				admission: sepAdmission,
			});
			const sepDelivery = createRepoGitDelivery(repo);
			const sepEffects = await executeDelivery({
				charter: sepCharter,
				git: sepDelivery,
				candidateRevision: nextSha,
				candidateUntrackedPaths: [],
				attributedPaths: [],
				worktreeClean: true,
			});
			const sepTagObj = runGit(repo, "rev-parse", "refs/tags/v-r20-sep").trim();
			expect(sepEffects.push).toEqual({
				state: "proven",
				detail: { remote: "origin", ref: "refs/heads/main", endpoint: bareB, observedSha: nextSha },
			});
			expect(sepEffects.tag_push).toEqual({
				state: "proven",
				detail: {
					remote: "origin",
					endpoint: bareB,
					tag: "v-r20-sep",
					observedSha: nextSha,
					observedObjectSha: sepTagObj,
				},
			});
			expect(runGit(bareB, "rev-parse", "refs/heads/main").trim()).toBe(nextSha);
			expect(runGit(bareB, "rev-parse", "refs/tags/v-r20-sep").trim()).toBe(sepTagObj);
			expect(runGit(bareA, "rev-parse", "refs/heads/main").trim()).toBe(baseSha);
			expect(() => runGit(bareA, "rev-parse", "--verify", "refs/tags/v-r20-sep")).toThrow();
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("closes R20 #1 and R22 #2 branch/pushurl drift and final beforeWrite abort (5B-1a)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r20-delivery-5b1-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const {
				bareA,
				bareB,
				repo,
				baseSha,
				nextSha,
				driftTagObj,
				unsetConfig,
				repoDelivery,
				assertDriftRejectsBoth,
			} = initR20DeliveryDriftFixture(dir, runGit, configureRepoLocalGit);

			// 1. Post-admission mutation of branch.main.merge to refs/tags/release (direct and inside beforeWrite).
			try {
				runGit(repo, "config", "--local", "branch.main.merge", "refs/tags/release");
				await expect(
					repoDelivery.push({ remote: "origin", ref: "refs/heads/main", expectedSha: nextSha, endpoint: bareA }),
				).rejects.toThrow("push_upstream_drift");
			} finally {
				runGit(repo, "config", "--local", "branch.main.merge", "refs/heads/main");
			}
			try {
				let calls = 0;
				await expect(
					repoDelivery.push(
						{ remote: "origin", ref: "refs/heads/main", expectedSha: nextSha, endpoint: bareA },
						undefined,
						() => {
							calls += 1;
							if (calls === 1) runGit(repo, "config", "--local", "branch.main.merge", "refs/tags/release");
						},
					),
				).rejects.toThrow("push_upstream_drift");
				expect(calls).toBe(1);
				expect(runGit(bareA, "rev-parse", "refs/heads/main").trim()).toBe(baseSha);
				expect(() => runGit(bareA, "rev-parse", "--verify", "refs/tags/release")).toThrow();
			} finally {
				runGit(repo, "config", "--local", "branch.main.merge", "refs/heads/main");
			}

			// 2. Post-admission pushurl add/replace drift including 1st and 2nd beforeWrite.
			const driftCases: ReadonlyArray<[() => void, () => void, readonly (1 | 2)[]]> = [
				[
					() => {
						runGit(repo, "config", "--local", "--add", "remote.origin.pushurl", bareA);
						runGit(repo, "config", "--local", "--add", "remote.origin.pushurl", bareB);
					},
					() => unsetConfig("remote.origin.pushurl"),
					[1],
				],
				[
					() => runGit(repo, "config", "--local", "--replace-all", "remote.origin.pushurl", bareB),
					() => unsetConfig("remote.origin.pushurl"),
					[1, 2],
				],
			];
			for (const [mutate, restore, callbacks] of driftCases) {
				await assertDriftRejectsBoth(repoDelivery, bareA, mutate, restore);
				for (const callIndex of callbacks) {
					await assertDriftRejectsBoth(repoDelivery, bareA, mutate, restore, callIndex);
				}
			}

			// R22 #2: beforeWrite runs only twice before final checks; assertAuthority throwing on call #3 aborts before git push.
			let pushBeforeWriteCalls = 0;
			let pushAuthorityCalls = 0;
			await expect(
				repoDelivery.push(
					{ remote: "origin", ref: "refs/heads/main", expectedSha: nextSha, endpoint: bareA },
					undefined,
					() => {
						pushBeforeWriteCalls += 1;
					},
					() => {
						pushAuthorityCalls += 1;
						if (pushAuthorityCalls === 3) throw new Error("held_before_push");
					},
				),
			).rejects.toThrow("held_before_push");
			expect(pushBeforeWriteCalls).toBe(2);
			expect(pushAuthorityCalls).toBe(3);
			expect(runGit(bareA, "rev-parse", "refs/heads/main").trim()).toBe(baseSha);

			let tagBeforeWriteCalls = 0;
			let tagAuthorityCalls = 0;
			await expect(
				repoDelivery.pushTag(
					{
						remote: "origin",
						name: "v-r20-drift",
						expectedSha: nextSha,
						expectedObjectSha: driftTagObj,
						endpoint: bareA,
					},
					undefined,
					() => {
						tagBeforeWriteCalls += 1;
					},
					() => {
						tagAuthorityCalls += 1;
						if (tagAuthorityCalls === 3) throw new Error("held_before_tag_push");
					},
				),
			).rejects.toThrow("held_before_tag_push");
			expect(tagBeforeWriteCalls).toBe(2);
			expect(tagAuthorityCalls).toBe(3);
			expect(() => runGit(bareA, "rev-parse", "--verify", "refs/tags/v-r20-drift")).toThrow();

			// R22 #2: final beforeWrite mutating state and returning normally is still caught before dispatch.
			for (const [mutate, restore] of [
				[
					() => runGit(repo, "config", "--local", "--replace-all", "remote.origin.pushurl", bareB),
					() => unsetConfig("remote.origin.pushurl"),
				],
				[
					() => runGit(repo, "config", "--local", "branch.main.merge", "refs/tags/release"),
					() => runGit(repo, "config", "--local", "branch.main.merge", "refs/heads/main"),
				],
			] as const) {
				try {
					let calls = 0;
					await expect(
						repoDelivery.push(
							{ remote: "origin", ref: "refs/heads/main", expectedSha: nextSha, endpoint: bareA },
							undefined,
							() => {
								calls += 1;
								if (calls === 2) mutate();
							},
						),
					).rejects.toThrow("push_upstream_drift");
					expect(calls).toBe(2);
					expect(runGit(bareA, "rev-parse", "refs/heads/main").trim()).toBe(baseSha);
					expect(() => runGit(bareB, "rev-parse", "--verify", "refs/heads/main")).toThrow();
				} finally {
					restore();
				}
			}

			// pushTag: force-repoint refs/tags/v-r20-drift on call #2 and return normally -> rejected before push.
			try {
				let calls = 0;
				await expect(
					repoDelivery.pushTag(
						{
							remote: "origin",
							name: "v-r20-drift",
							expectedSha: nextSha,
							expectedObjectSha: driftTagObj,
							endpoint: bareA,
						},
						undefined,
						() => {
							calls += 1;
							if (calls === 2) runGit(repo, "tag", "-f", "-m", "repointed", "v-r20-drift", baseSha);
						},
					),
				).rejects.toBeInstanceOf(CandidateChangedBeforeDispatch);
				expect(calls).toBe(2);
				expect(() => runGit(bareA, "rev-parse", "--verify", "refs/tags/v-r20-drift")).toThrow();
				expect(() => runGit(bareB, "rev-parse", "--verify", "refs/tags/v-r20-drift")).toThrow();
			} finally {
				runGit(repo, "update-ref", "--no-deref", "refs/tags/v-r20-drift", driftTagObj);
			}
			// pushTag: mutate remote.origin.pushurl on call #2 and return normally -> rejected with tag_push_upstream_drift.
			try {
				let calls = 0;
				await expect(
					repoDelivery.pushTag(
						{
							remote: "origin",
							name: "v-r20-drift",
							expectedSha: nextSha,
							expectedObjectSha: driftTagObj,
							endpoint: bareA,
						},
						undefined,
						() => {
							calls += 1;
							if (calls === 2)
								runGit(repo, "config", "--local", "--replace-all", "remote.origin.pushurl", bareB);
						},
					),
				).rejects.toThrow("tag_push_upstream_drift");
				expect(calls).toBe(2);
				expect(() => runGit(bareA, "rev-parse", "--verify", "refs/tags/v-r20-drift")).toThrow();
				expect(() => runGit(bareB, "rev-parse", "--verify", "refs/tags/v-r20-drift")).toThrow();
			} finally {
				unsetConfig("remote.origin.pushurl");
			}

			// tag: final beforeWrite dirties worktree and returns normally -> rejected; assertAuthority (5th param) aborts before update-ref.
			const tagDirtyFile = join(repo, "file.txt");
			const originalFileContent = readFileSync(tagDirtyFile, "utf-8");
			try {
				let calls = 0;
				await expect(
					repoDelivery.tag("v-r22-dirty", undefined, nextSha, () => {
						calls += 1;
						if (calls === 2) writeFileSync(tagDirtyFile, "dirty-by-callback\n", "utf-8");
					}),
				).rejects.toBeInstanceOf(CandidateChangedBeforeDispatch);
				expect(calls).toBe(2);
				expect(() => runGit(repo, "rev-parse", "--verify", "refs/tags/v-r22-dirty")).toThrow();
			} finally {
				writeFileSync(tagDirtyFile, originalFileContent, "utf-8");
			}
			let createTagBeforeWriteCalls = 0;
			let createTagAuthorityCalls = 0;
			await expect(
				repoDelivery.tag(
					"v-r22-auth",
					undefined,
					nextSha,
					() => {
						createTagBeforeWriteCalls += 1;
					},
					() => {
						createTagAuthorityCalls += 1;
						if (createTagAuthorityCalls === 3) throw new Error("held_before_tag_update_ref");
					},
				),
			).rejects.toThrow("held_before_tag_update_ref");
			expect(createTagBeforeWriteCalls).toBe(2);
			expect(createTagAuthorityCalls).toBe(3);
			expect(() => runGit(repo, "rev-parse", "--verify", "refs/tags/v-r22-auth")).toThrow();

			// Codex R23 #3: tag() flipping tag.gpgSign=true on final beforeWrite (#2) fails closed and creates no ref.
			try {
				let signFlipCalls = 0;
				const signFlipErr = await repoDelivery
					.tag("v-r23-sign-flip", undefined, nextSha, () => {
						signFlipCalls += 1;
						if (signFlipCalls === 2) runGit(repo, "config", "--local", "tag.gpgSign", "true");
					})
					.catch((error: unknown) => error);
				expect(signFlipErr).toBeInstanceOf(CandidateChangedBeforeDispatch);
				expect((signFlipErr as Error).message).toBe("tag_signing_policy_changed");
				expect(signFlipCalls).toBe(2);
				expect(() => runGit(repo, "rev-parse", "--verify", "refs/tags/v-r23-sign-flip")).toThrow();
			} finally {
				unsetConfig("tag.gpgSign");
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);

it("closes R23/R24 bound commit and authority mutation guards (5B-1b)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r20-delivery-5b1b-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			// commit: callback mutations and real pre-commit hooks.
			const makeCommitRepo = (name: string) => createIsolatedCommitRepo(dir, runGit, configureRepoLocalGit, name);

			// commit: beforeWrite mutates owned.txt on its final (only) call and returns normally -> rejected, HEAD unchanged.
			{
				const { commitRepo, initialHead, adapter } = makeCommitRepo("commit-before-write");
				const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
				let beforeWriteCalls = 0;
				await expect(
					adapter.commit({
						paths: ["owned.txt"],
						approvedParent: approved.parent,
						approvedTreeOid: approved.tree,
						approvalBinding: approved.approvalBinding,
						beforeWrite: () => {
							beforeWriteCalls += 1;
							writeFileSync(join(commitRepo, "owned.txt"), "tampered\n", "utf-8");
						},
					}),
				).rejects.toBeInstanceOf(CandidateChangedBeforeDispatch);
				expect(beforeWriteCalls).toBe(1);
				expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
			}

			// commit: assertAuthority mutates owned.txt right before dispatch (call #2) -> certified tree still committed.
			{
				const { commitRepo, initialHead, adapter } = makeCommitRepo("commit-auth-tamper");
				const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
				let authCalls = 0;
				const committed = await adapter.commit({
					paths: ["owned.txt"],
					approvedParent: approved.parent,
					approvedTreeOid: approved.tree,
					approvalBinding: approved.approvalBinding,
					assertAuthority: () => {
						authCalls += 1;
						if (authCalls === 2) writeFileSync(join(commitRepo, "owned.txt"), "tampered\n", "utf-8");
					},
				});
				expect(committed?.sha).toBeTruthy();
				expect(committed?.sha).not.toBe(initialHead);
				expect(runGit(commitRepo, "show", "HEAD:owned.txt")).toBe("certified\n");
				expect(readFileSync(join(commitRepo, "owned.txt"), "utf-8")).toBe("tampered\n");
				expect(runGit(commitRepo, "diff", "--cached", "--name-only").trim()).toBe("");
				expect(runGit(commitRepo, "diff", "--name-only").trim()).toBe("owned.txt");
			}

			// commit: assertAuthority moves HEAD to another commit (call #6) -> final pre-update-ref check rejects and leaves moved HEAD intact.
			{
				const { commitRepo, adapter } = makeCommitRepo("commit-auth-move-head");
				const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
				runGit(commitRepo, "branch", "side", approved.parent);
				const altGitDir = join(dir, "commit-auth-move-head-alt-git");
				mkdirSync(altGitDir, { recursive: true });
				writeFileSync(join(altGitDir, "HEAD"), "ref: refs/heads/side\n", "utf-8");
				writeFileSync(join(altGitDir, "commondir"), `${join(commitRepo, ".git").replaceAll("\\", "/")}\n`, "utf-8");
				const otherSha = runGit(
					commitRepo,
					"commit-tree",
					`${approved.parent}^{tree}`,
					"-p",
					approved.parent,
					"-m",
					"side",
				).trim();
				let authCalls = 0;
				await expect(
					adapter.commit({
						paths: ["owned.txt"],
						approvedParent: approved.parent,
						approvedTreeOid: approved.tree,
						approvalBinding: approved.approvalBinding,
						assertAuthority: () => {
							authCalls += 1;
							if (authCalls === 6)
								runGit(commitRepo, "--git-dir", altGitDir, "update-ref", "refs/heads/main", otherSha);
						},
					}),
				).rejects.toThrow("commit_parent_mismatch");
				expect(authCalls).toBe(6);
				expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(otherSha);
			}

			// Codex R23 #1 + R25 + R28 + R29: same-parent branch switch via symbolic-ref on assertAuthority call #4 (before HEAD.lock) rejects and leaves both branches at parent.
			{
				const { commitRepo, adapter } = makeCommitRepo("commit-auth-switch-branch");
				const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
				runGit(commitRepo, "branch", "sibling", approved.parent);
				let authCalls = 0;
				const switchErr = await adapter
					.commit({
						paths: ["owned.txt"],
						approvedParent: approved.parent,
						approvedTreeOid: approved.tree,
						approvalBinding: approved.approvalBinding,
						assertAuthority: () => {
							authCalls += 1;
							if (authCalls === 4) runGit(commitRepo, "symbolic-ref", "HEAD", "refs/heads/sibling");
						},
					})
					.catch((error: unknown) => error);
				expect(switchErr).toBeInstanceOf(CandidateChangedBeforeDispatch);
				expect((switchErr as Error).message).toBe("commit_parent_mismatch");
				expect(authCalls).toBe(4);
				expect(runGit(commitRepo, "symbolic-ref", "HEAD").trim()).toBe("refs/heads/sibling");
				expect(runGit(commitRepo, "rev-parse", "refs/heads/main").trim()).toBe(approved.parent);
				expect(runGit(commitRepo, "rev-parse", "refs/heads/sibling").trim()).toBe(approved.parent);
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R23/R24 detached HEAD and index staging conflicts (5B-1d)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r20-delivery-5b1d-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const makeCommitRepo = (name: string) => createIsolatedCommitRepo(dir, runGit, configureRepoLocalGit, name);

			// Codex R23 #1: detached HEAD admission advances detached HEAD without moving main.
			{
				const commitRepo = join(dir, "commit-detached-head");
				mkdirSync(commitRepo, { recursive: true });
				runGit(commitRepo, "init");
				configureRepoLocalGit(commitRepo);
				runGit(commitRepo, "checkout", "-B", "main");
				writeFileSync(join(commitRepo, "owned.txt"), "initial\n", "utf-8");
				runGit(commitRepo, "add", "owned.txt");
				runGit(commitRepo, "commit", "-m", "initial");
				const initialHead = runGit(commitRepo, "rev-parse", "HEAD").trim();
				runGit(commitRepo, "checkout", "--detach", initialHead);
				const adapter = createRepoGitDelivery(commitRepo);
				writeFileSync(join(commitRepo, "owned.txt"), "certified\n", "utf-8");
				const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
				const committed = await adapter.commit({
					paths: ["owned.txt"],
					approvedParent: approved.parent,
					approvedTreeOid: approved.tree,
					approvalBinding: approved.approvalBinding,
				});
				expect(committed?.sha).toBeTruthy();
				expect(committed?.sha).not.toBe(initialHead);
				expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(committed?.sha);
				expect(runGit(commitRepo, "rev-parse", "refs/heads/main").trim()).toBe(initialHead);
				expect(() => runGit(commitRepo, "symbolic-ref", "--quiet", "HEAD")).toThrow();
			}

			// Codex R23 #2: unrelated staged baseline file remains staged after commit() on owned.txt.
			{
				const commitRepo = join(dir, "commit-index-baseline");
				mkdirSync(commitRepo, { recursive: true });
				runGit(commitRepo, "init");
				configureRepoLocalGit(commitRepo);
				runGit(commitRepo, "checkout", "-B", "main");
				writeFileSync(join(commitRepo, "owned.txt"), "initial\n", "utf-8");
				runGit(commitRepo, "add", "owned.txt");
				runGit(commitRepo, "commit", "-m", "initial");
				writeFileSync(join(commitRepo, "baseline.txt"), "baseline-staged\n", "utf-8");
				runGit(commitRepo, "add", "baseline.txt");
				const adapter = createRepoGitDelivery(commitRepo);
				writeFileSync(join(commitRepo, "owned.txt"), "certified\n", "utf-8");
				const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
				const committed = await adapter.commit({
					paths: ["owned.txt"],
					approvedParent: approved.parent,
					approvedTreeOid: approved.tree,
					approvalBinding: approved.approvalBinding,
				});
				expect(committed?.sha).toBeTruthy();
				expect(runGit(commitRepo, "show", "HEAD:owned.txt")).toBe("certified\n");
				expect(runGit(commitRepo, "ls-tree", "--name-only", "HEAD").trim().split("\n")).toEqual(["owned.txt"]);
				expect(runGit(commitRepo, "diff", "--cached", "--name-only").trim()).toBe("baseline.txt");
				expect(runGit(commitRepo, "show", ":baseline.txt")).toBe("baseline-staged\n");
			}

			// Codex R23 #2: concurrent staging of owned.txt on assertAuthority call #2 rejects without clobbering index.
			{
				const { commitRepo, initialHead, adapter } = makeCommitRepo("commit-index-race");
				const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
				let authCalls = 0;
				const indexErr = await adapter
					.commit({
						paths: ["owned.txt"],
						approvedParent: approved.parent,
						approvedTreeOid: approved.tree,
						approvalBinding: approved.approvalBinding,
						assertAuthority: () => {
							authCalls += 1;
							if (authCalls === 2) runGit(commitRepo, "add", "owned.txt");
						},
					})
					.catch((error: unknown) => error);
				expect(indexErr).toBeInstanceOf(Error);
				expect(indexErr).not.toBeInstanceOf(CandidateChangedBeforeDispatch);
				expect((indexErr as Error).message).toBe("index_staging_conflict");
				expect(authCalls).toBe(3);
				expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
				expect(runGit(commitRepo, "show", ":owned.txt")).toBe("certified\n");
				await expect(adapter.certifyOwnedCandidate(["owned.txt"])).rejects.toThrow("index_staging_conflict");
				await expect(
					adapter.commit({
						paths: ["owned.txt"],
						approvedParent: approved.parent,
						approvedTreeOid: approved.tree,
						approvalBinding: approved.approvalBinding,
					}),
				).rejects.toThrow("candidate_approval_binding_missing");
			}

			// Codex R23 #2: pre-existing .git/index.lock rejects with index_locked and preserves the lockfile.
			{
				const { commitRepo, initialHead, adapter } = makeCommitRepo("commit-index-locked");
				const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
				const lockPath = join(commitRepo, ".git", "index.lock");
				writeFileSync(lockPath, "held\n", "utf-8");
				try {
					const lockErr = await adapter
						.commit({
							paths: ["owned.txt"],
							approvedParent: approved.parent,
							approvedTreeOid: approved.tree,
							approvalBinding: approved.approvalBinding,
						})
						.catch((error: unknown) => error);
					expect(lockErr).toBeInstanceOf(CandidateChangedBeforeDispatch);
					expect((lockErr as Error).message).toBe("index_locked");
					expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
					expect(existsSync(lockPath)).toBe(true);
					expect(readFileSync(lockPath, "utf-8")).toBe("held\n");
				} finally {
					rmSync(lockPath, { force: true });
				}
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R23/R24 commit config parity and pre-commit hooks (5B-1c)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r20-delivery-5b1c-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const makeCommitRepo = (name: string) => createIsolatedCommitRepo(dir, runGit, configureRepoLocalGit, name);

			// Codex R23 #3 + R25: config.worktree symlink/oversize, gitdir/relative include parity, and honored includeIf.onbranch:main.
			{
				const { commitRepo, initialHead, adapter } = makeCommitRepo("commit-config-parity");
				const wtConfigPath = join(commitRepo, ".git", "config.worktree");
				const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);

				if (process.platform !== "win32") {
					const wtTarget = join(dir, "wt-cfg-target");
					writeFileSync(wtTarget, "", "utf-8");
					symlinkSync(wtTarget, wtConfigPath);
					try {
						await expect(
							adapter.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
							}),
						).rejects.toThrow("worktree_config_unsafe");
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
					} finally {
						rmSync(wtConfigPath, { force: true });
					}
				}

				writeFileSync(wtConfigPath, "#".repeat(65_537), "utf-8");
				try {
					await expect(
						adapter.commit({
							paths: ["owned.txt"],
							approvedParent: approved.parent,
							approvedTreeOid: approved.tree,
							approvalBinding: approved.approvalBinding,
						}),
					).rejects.toThrow("worktree_config_unsafe");
					expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
				} finally {
					rmSync(wtConfigPath, { force: true });
				}

				const realGitDir = runGit(commitRepo, "rev-parse", "--absolute-git-dir")
					.trim()
					.replaceAll("\\", "/")
					.replace(/\/+$/u, "");
				const gitdirKey =
					process.platform === "win32"
						? `includeIf.gitdir/i:${realGitDir}.path`
						: `includeIf.gitdir:${realGitDir}.path`;
				const gitdirCfg = join(dir, "gitdir.gitconfig");
				writeFileSync(gitdirCfg, "[deliverytest]\n\tmarker = gitdir-scoped\n", "utf-8");
				runGit(commitRepo, "config", "--local", gitdirKey, gitdirCfg);
				try {
					expect(runGit(commitRepo, "config", "--get", "deliverytest.marker").trim()).toBe("gitdir-scoped");
					await expect(
						adapter.commit({
							paths: ["owned.txt"],
							approvedParent: approved.parent,
							approvedTreeOid: approved.tree,
							approvalBinding: approved.approvalBinding,
						}),
					).rejects.toThrow("commit_config_mismatch");
					expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
				} finally {
					try {
						runGit(commitRepo, "config", "--local", "--unset-all", gitdirKey);
					} catch {}
				}

				const relCfgPath = join(commitRepo, ".git", "rel.gitconfig");
				writeFileSync(relCfgPath, "[user]\n\tname = Relative Config\n", "utf-8");
				writeFileSync(wtConfigPath, "[include]\n\tpath = rel.gitconfig\n", "utf-8");
				runGit(commitRepo, "config", "--local", "core.repositoryformatversion", "1");
				runGit(commitRepo, "config", "--local", "extensions.worktreeConfig", "true");
				try {
					await expect(
						adapter.commit({
							paths: ["owned.txt"],
							approvedParent: approved.parent,
							approvedTreeOid: approved.tree,
							approvalBinding: approved.approvalBinding,
						}),
					).rejects.toThrow("commit_config_mismatch");
					expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
				} finally {
					rmSync(wtConfigPath, { force: true });
					rmSync(relCfgPath, { force: true });
					try {
						runGit(commitRepo, "config", "--local", "--unset-all", "extensions.worktreeConfig");
					} catch {}
					runGit(commitRepo, "config", "--local", "core.repositoryformatversion", "0");
				}

				// Scratch HEAD runs on the admitted branch name, so includeIf.onbranch:main IS honored.
				const onBranchCfg = join(dir, "onbranch.gitconfig");
				writeFileSync(onBranchCfg, "[user]\n\tname = Branch Scoped Author\n", "utf-8");
				runGit(commitRepo, "config", "--local", "includeIf.onbranch:main.path", onBranchCfg);
				try {
					const branchCommitted = await adapter.commit({
						paths: ["owned.txt"],
						approvedParent: approved.parent,
						approvedTreeOid: approved.tree,
						approvalBinding: approved.approvalBinding,
					});
					expect(branchCommitted?.sha).toBeTruthy();
					expect(runGit(commitRepo, "show", "-s", "--format=%an", "HEAD").trim()).toBe("Branch Scoped Author");
				} finally {
					try {
						runGit(commitRepo, "config", "--local", "--unset-all", "includeIf.onbranch:main.path");
					} catch {}
				}
			}

			// commit: real pre-commit hook tests (POSIX-only shell hooks).
			if (process.platform !== "win32") {
				const { commitRepo, initialHead, adapter } = makeCommitRepo("commit-hooks");
				runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
				const hooksDir = join(commitRepo, ".git", "hooks");
				const hookPath = join(hooksDir, "pre-commit");
				const markerPath = join(commitRepo, ".git", "hook-ran-exit1");
				const injectedPath = join(commitRepo, "hook-added.txt");
				const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
				try {
					writeFileSync(hookPath, `#!/bin/sh\ntouch "${markerPath}"\nexit 1\n`, "utf-8");
					chmodSync(hookPath, 0o755);
					await expect(
						adapter.commit({
							paths: ["owned.txt"],
							approvedParent: approved.parent,
							approvedTreeOid: approved.tree,
							approvalBinding: approved.approvalBinding,
						}),
					).rejects.toThrow();
					expect(existsSync(markerPath)).toBe(true);
					expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);

					writeFileSync(
						hookPath,
						"#!/bin/sh\nprintf 'injected\\n' > hook-added.txt\ngit add hook-added.txt\n",
						"utf-8",
					);
					chmodSync(hookPath, 0o755);
					try {
						// delivery-bound-commit.ts writeBoundCommit throws Error("candidate_tree_mismatch") (not CandidateChangedBeforeDispatch) before update-ref.
						await expect(
							adapter.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
							}),
						).rejects.toThrow("candidate_tree_mismatch");
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
					} finally {
						rmSync(injectedPath, { force: true });
					}

					const { writeNodeFakeGpg } = createNodeFakeGpgHelper(dir, commitRepo, runGit);
					const fakeGpg = writeNodeFakeGpg("r22-commit-gpg", "");
					writeFileSync(hookPath, "#!/bin/sh\nexit 0\n", "utf-8");
					chmodSync(hookPath, 0o755);
					runGit(commitRepo, "config", "commit.gpgSign", "true");
					runGit(commitRepo, "config", "gpg.program", fakeGpg);
					const signed = await adapter.commit({
						paths: ["owned.txt"],
						approvedParent: approved.parent,
						approvedTreeOid: approved.tree,
						approvalBinding: approved.approvalBinding,
					});
					expect(signed?.sha).toBeTruthy();
					expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(signed?.sha);
					expect(runGit(commitRepo, "show", "HEAD:owned.txt")).toBe("certified\n");
				} finally {
					rmSync(hookPath, { force: true });
					for (const key of ["commit.gpgSign", "gpg.program"]) {
						try {
							runGit(commitRepo, "config", "--unset", key);
						} catch {}
					}
				}
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R25 #1/#2/#3 approvalBinding, detached re-attach, and pre-publish lock ownership (5B-4a)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r25-delivery-5b4a-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			// #1: approvalBinding ties commit() to exact (parent, tree, paths, expectedIndexState); path order is canonical.
			{
				const commitRepo = join(dir, "r25-binding");
				mkdirSync(commitRepo, { recursive: true });
				runGit(commitRepo, "init");
				configureRepoLocalGit(commitRepo);
				runGit(commitRepo, "checkout", "-B", "main");
				writeFileSync(join(commitRepo, "a.txt"), "base-a\n", "utf-8");
				writeFileSync(join(commitRepo, "b.txt"), "base-b\n", "utf-8");
				runGit(commitRepo, "add", "a.txt", "b.txt");
				runGit(commitRepo, "commit", "-m", "initial");
				const adapter = createRepoGitDelivery(commitRepo);
				writeFileSync(join(commitRepo, "a.txt"), "cert-a\n", "utf-8");
				writeFileSync(join(commitRepo, "b.txt"), "cert-b\n", "utf-8");
				const approved = await adapter.certifyOwnedCandidate(["b.txt", "a.txt"]);

				// Missing, mismatched, and altered path-set bindings all reject.
				for (const req of [
					{ paths: ["a.txt", "b.txt"] },
					{ paths: ["a.txt", "b.txt"], approvalBinding: "wrong-binding" },
					{ paths: ["a.txt"], approvalBinding: approved.approvalBinding },
				]) {
					await expect(
						adapter.commit({
							...req,
							approvedParent: approved.parent,
							approvedTreeOid: approved.tree,
						}),
					).rejects.toThrow("candidate_approval_binding_missing");
				}

				// Stage a.txt with different content while restoring working bytes to certified content.
				writeFileSync(join(commitRepo, "a.txt"), "staged-a\n", "utf-8");
				runGit(commitRepo, "add", "a.txt");
				writeFileSync(join(commitRepo, "a.txt"), "cert-a\n", "utf-8");
				const idxErr = await adapter
					.commit({
						paths: ["a.txt", "b.txt"],
						approvedParent: approved.parent,
						approvedTreeOid: approved.tree,
						approvalBinding: approved.approvalBinding,
					})
					.catch((error: unknown) => error);
				expect(idxErr).toBeInstanceOf(Error);
				expect(idxErr).not.toBeInstanceOf(CandidateChangedBeforeDispatch);
				expect((idxErr as Error).message).toBe("index_staging_conflict");
				expect(runGit(commitRepo, "show", ":a.txt")).toBe("staged-a\n");

				// Re-calling certifyOwnedCandidate while staged also throws index_staging_conflict.
				await expect(adapter.certifyOwnedCandidate(["a.txt", "b.txt"])).rejects.toThrow("index_staging_conflict");

				// Restoring index state and re-certifying revokes the prior approvalBinding; committing with the new binding succeeds.
				runGit(commitRepo, "reset", "--", "a.txt");
				const reapproved = await adapter.certifyOwnedCandidate(["b.txt", "a.txt"]);
				await expect(
					adapter.commit({
						paths: ["a.txt", "b.txt"],
						approvedParent: approved.parent,
						approvedTreeOid: approved.tree,
						approvalBinding: approved.approvalBinding,
					}),
				).rejects.toThrow("candidate_approval_binding_missing");
				const ok = await adapter.commit({
					paths: ["a.txt", "b.txt"],
					approvedParent: reapproved.parent,
					approvedTreeOid: reapproved.tree,
					approvalBinding: reapproved.approvalBinding,
				});
				expect(ok?.sha).toBeTruthy();
				expect(runGit(commitRepo, "show", "HEAD:a.txt")).toBe("cert-a\n");
				expect(runGit(commitRepo, "show", "HEAD:b.txt")).toBe("cert-b\n");
			}

			// #2: detached HEAD re-attached to refs/heads/main at approved.parent on assertAuthority call #4 rejects.
			{
				const commitRepo = join(dir, "r25-detach-reattach");
				mkdirSync(commitRepo, { recursive: true });
				runGit(commitRepo, "init");
				configureRepoLocalGit(commitRepo);
				runGit(commitRepo, "checkout", "-B", "main");
				writeFileSync(join(commitRepo, "owned.txt"), "initial\n", "utf-8");
				runGit(commitRepo, "add", "owned.txt");
				runGit(commitRepo, "commit", "-m", "initial");
				const initialHead = runGit(commitRepo, "rev-parse", "HEAD").trim();
				runGit(commitRepo, "checkout", "--detach", initialHead);
				const adapter = createRepoGitDelivery(commitRepo);
				writeFileSync(join(commitRepo, "owned.txt"), "certified\n", "utf-8");
				const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
				let authCalls = 0;
				const err = await adapter
					.commit({
						paths: ["owned.txt"],
						approvedParent: approved.parent,
						approvedTreeOid: approved.tree,
						approvalBinding: approved.approvalBinding,
						assertAuthority: () => {
							authCalls += 1;
							if (authCalls === 4) runGit(commitRepo, "symbolic-ref", "HEAD", "refs/heads/main");
						},
					})
					.catch((error: unknown) => error);
				expect(err).toBeInstanceOf(CandidateChangedBeforeDispatch);
				expect((err as Error).message).toBe("commit_parent_mismatch");
				expect(authCalls).toBe(4);
				expect(runGit(commitRepo, "symbolic-ref", "HEAD").trim()).toBe("refs/heads/main");
				expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(approved.parent);
			}

			// #3 (pre-publish): replacing index.lock on assertAuthority call #4 rejects with index_lock_lost.
			{
				const { commitRepo, initialHead, adapter } = createIsolatedCommitRepo(
					dir,
					runGit,
					configureRepoLocalGit,
					"r25-index-lock-pre",
				);
				const lockPath = join(commitRepo, ".git", "index.lock");
				const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
				let authCalls = 0;
				const err = await adapter
					.commit({
						paths: ["owned.txt"],
						approvedParent: approved.parent,
						approvedTreeOid: approved.tree,
						approvalBinding: approved.approvalBinding,
						assertAuthority: () => {
							authCalls += 1;
							if (authCalls === 4) {
								unlinkSync(lockPath);
								writeFileSync(lockPath, "replacement-pre\n", "utf-8");
							}
						},
					})
					.catch((error: unknown) => error);
				try {
					expect(err).toBeInstanceOf(CandidateChangedBeforeDispatch);
					expect((err as Error).message).toBe("index_lock_lost");
					expect(authCalls).toBe(4);
					expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
					expect(readFileSync(lockPath, "utf-8")).toBe("replacement-pre\n");
				} finally {
					rmSync(lockPath, { force: true });
				}
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R25 #10 NBSP branch upstream resolution and push without drift (5B-4b)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r25-delivery-5b4b-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			// #10: branch ending in trailing U+00A0 resolves upstream and pushes without push_upstream_drift.
			{
				const nbspBranch = "main\u00a0";
				const bare = join(dir, "r25-nbsp-remote.git");
				const repo = join(dir, "r25-nbsp-repo");
				mkdirSync(bare, { recursive: true });
				runGit(bare, "init", "--bare");
				configureRepoLocalGit(bare);
				mkdirSync(repo, { recursive: true });
				runGit(repo, "init");
				configureRepoLocalGit(repo);
				runGit(repo, "checkout", "-B", nbspBranch);
				writeFileSync(join(repo, "file.txt"), "base\n", "utf-8");
				runGit(repo, "add", "file.txt");
				runGit(repo, "commit", "-m", "base");
				runGit(repo, "remote", "add", "origin", bare);
				runGit(repo, "push", "origin", `refs/heads/${nbspBranch}:refs/heads/${nbspBranch}`);
				runGit(repo, "config", "--local", `branch.${nbspBranch}.remote`, "origin");
				runGit(repo, "config", "--local", `branch.${nbspBranch}.merge`, `refs/heads/${nbspBranch}`);
				writeFileSync(join(repo, "file.txt"), "next\n", "utf-8");
				runGit(repo, "add", "file.txt");
				runGit(repo, "commit", "-m", "next");
				const nextSha = runGit(repo, "rev-parse", "HEAD").trim();
				const admission = observeDeliveryAdmission(repo);
				expect(admission.upstream?.remote).toBe("origin");
				expect(admission.upstream?.ref).toBe(`refs/heads/${nbspBranch}`);
				const adapter = createRepoGitDelivery(repo);
				const pushed = await adapter.push({
					remote: "origin",
					ref: `refs/heads/${nbspBranch}`,
					expectedSha: nextSha,
					endpoint: admission.upstream?.endpoint,
					localDestination: admission.upstream?.localDestination,
				});
				expect(pushed?.ref).toBe(`refs/heads/${nbspBranch}`);
				expect(runGit(bare, "rev-parse", `refs/heads/${nbspBranch}`).trim()).toBe(nextSha);

				// End-to-end executeDelivery proves the NBSP branch push without drift.
				const charter = compileExecutionCharter({
					objectiveId: "r25-nbsp",
					initialGrants: { git: { push: true } },
					admission,
				});
				const sideEffects = await executeDelivery({
					charter,
					git: adapter,
					candidateRevision: nextSha,
					candidateUntrackedPaths: [],
					attributedPaths: [],
					worktreeClean: true,
				});
				expect(sideEffects.push).toEqual({
					state: "proven",
					detail: {
						remote: "origin",
						ref: `refs/heads/${nbspBranch}`,
						endpoint: admission.upstream?.endpoint,
						observedSha: nextSha,
					},
				});
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);
