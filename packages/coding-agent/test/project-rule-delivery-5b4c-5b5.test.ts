import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	CandidateChangedBeforeDispatch,
	CommitIndexSyncError,
	CommitPublicationIndeterminateError,
	createRepoGitDelivery,
} from "../src/core/objective-execution/delivery-proof.ts";
import {
	createIsolatedCommitRepo,
	createNodeFakeGpgHelper,
	withIsolatedGitEnv,
} from "./fixtures/project-rule-composition.ts";

it("closes R25 #3/#4/#8 POSIX post-publish lock swap, reconciliation, hook timing, and signing policy (5B-4c)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r25-delivery-5b4c-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			// POSIX-only hook tests: #3 (post-publish lock swap), #4 (reconciliation), #8 (pre-commit/post-commit + tag signing policy).
			if (process.platform !== "win32") {
				// #3 (post-publish): replacing index.lock in reference-transaction committed phase throws CommitIndexSyncError.
				{
					const { commitRepo, adapter } = createIsolatedCommitRepo(
						dir,
						runGit,
						configureRepoLocalGit,
						"r25-index-lock-post",
					);
					runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
					const lockPath = join(commitRepo, ".git", "index.lock");
					const refTxHook = join(commitRepo, ".git", "hooks", "reference-transaction");
					writeFileSync(
						refTxHook,
						[
							"#!/bin/sh",
							'if [ "$1" = "committed" ]; then',
							`  rm -f "${lockPath}"`,
							`  printf 'replacement-post\\n' > "${lockPath}"`,
							"fi",
							"exit 0",
							"",
						].join("\n"),
						"utf-8",
					);
					chmodSync(refTxHook, 0o755);
					const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
					const err = await adapter
						.commit({
							paths: ["owned.txt"],
							approvedParent: approved.parent,
							approvedTreeOid: approved.tree,
							approvalBinding: approved.approvalBinding,
						})
						.catch((error: unknown) => error);
					try {
						expect(err).toBeInstanceOf(CommitIndexSyncError);
						const syncErr = err as CommitIndexSyncError;
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(syncErr.sha);
						expect(readFileSync(lockPath, "utf-8")).toBe("replacement-post\n");
						expect(runGit(commitRepo, "show", ":owned.txt")).toBe("initial\n");
					} finally {
						rmSync(refTxHook, { force: true });
						rmSync(lockPath, { force: true });
					}
				}

				// #4: aborting while reference-transaction stalls in committed phase after ref move reconciles cleanly.
				{
					const { commitRepo, adapter } = createIsolatedCommitRepo(
						dir,
						runGit,
						configureRepoLocalGit,
						"r25-reconcile-stall",
					);
					runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
					const committedMarker = join(commitRepo, ".git", "ref-tx-committed");
					const refTxHook = join(commitRepo, ".git", "hooks", "reference-transaction");
					writeFileSync(
						refTxHook,
						[
							"#!/bin/sh",
							'if [ "$1" = "committed" ]; then',
							`  touch "${committedMarker}"`,
							"  sleep 2",
							"fi",
							"exit 0",
							"",
						].join("\n"),
						"utf-8",
					);
					chmodSync(refTxHook, 0o755);
					const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
					const ac = new AbortController();
					const watcher = setInterval(() => {
						if (existsSync(committedMarker) && !ac.signal.aborted) {
							try {
								if (runGit(commitRepo, "rev-parse", "refs/heads/main").trim() !== approved.parent) {
									ac.abort(new Error("stalled_after_ref_move"));
								}
							} catch {}
						}
					}, 20);
					try {
						const committed = await adapter.commit({
							paths: ["owned.txt"],
							approvedParent: approved.parent,
							approvedTreeOid: approved.tree,
							approvalBinding: approved.approvalBinding,
							signal: ac.signal,
						});
						expect(committed?.sha).toBeTruthy();
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(committed?.sha);
						expect(runGit(commitRepo, "show", ":owned.txt")).toBe("certified\n");
					} finally {
						clearInterval(watcher);
						rmSync(refTxHook, { force: true });
					}
				}

				// #8: pre-commit sees admitted branch name (main); post-commit runs only after real publish + index sync.
				{
					const { commitRepo, initialHead, adapter } = createIsolatedCommitRepo(
						dir,
						runGit,
						configureRepoLocalGit,
						"r25-hook-timing",
					);
					runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
					const hooksDir = join(commitRepo, ".git", "hooks");
					const preHook = join(hooksDir, "pre-commit");
					const postHook = join(hooksDir, "post-commit");
					const preMarker = join(commitRepo, ".git", "pre-branch.txt");
					const postMarker = join(commitRepo, ".git", "post-head.txt");
					writeFileSync(preHook, `#!/bin/sh\ngit symbolic-ref --short HEAD > "${preMarker}"\nexit 0\n`, "utf-8");
					writeFileSync(postHook, `#!/bin/sh\ngit rev-parse HEAD > "${postMarker}"\nexit 0\n`, "utf-8");
					chmodSync(preHook, 0o755);
					chmodSync(postHook, 0o755);
					const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
					try {
						// Fail post-scratch via assertAuthority call #4 -> pre-commit ran on main, post-commit did not run.
						let authCalls = 0;
						await expect(
							adapter.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
								assertAuthority: () => {
									authCalls += 1;
									if (authCalls === 4) throw new Error("abort_post_scratch");
								},
							}),
						).rejects.toThrow("abort_post_scratch");
						expect(readFileSync(preMarker, "utf-8").trim()).toBe("main");
						expect(existsSync(postMarker)).toBe(false);
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);

						// Succeed -> post-commit runs with real repo HEAD === committed.sha.
						const committed = await adapter.commit({
							paths: ["owned.txt"],
							approvedParent: approved.parent,
							approvedTreeOid: approved.tree,
							approvalBinding: approved.approvalBinding,
						});
						expect(committed?.sha).toBeTruthy();
						expect(readFileSync(postMarker, "utf-8").trim()).toBe(committed?.sha);
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(committed?.sha);
					} finally {
						rmSync(preHook, { force: true });
						rmSync(postHook, { force: true });
					}
				}

				// #8: tag() mutating user.signingKey, gpg.program, gpg.format, or user.name on final assertAuthority rejects (unsigned & signed).
				{
					const { commitRepo, initialHead, adapter } = createIsolatedCommitRepo(
						dir,
						runGit,
						configureRepoLocalGit,
						"r25-tag-policy",
					);
					runGit(commitRepo, "add", "owned.txt");
					runGit(commitRepo, "commit", "-m", "clean");
					const tagHead = runGit(commitRepo, "rev-parse", "HEAD").trim();
					expect(tagHead).not.toBe(initialHead);
					const { writeNodeFakeGpg } = createNodeFakeGpgHelper(dir, commitRepo, runGit);
					const fakeGpg = writeNodeFakeGpg("r25-tag-gpg", "");
					const mutations: ReadonlyArray<[string, string, string]> = [
						["user.signingKey", "key-r25", "signkey"],
						["gpg.program", fakeGpg, "gpgprog"],
						["gpg.format", "ssh", "gpgfmt"],
						["user.name", "Mutated Author", "username"],
					];
					for (const signed of [false, true]) {
						if (signed) {
							runGit(commitRepo, "config", "--local", "tag.gpgSign", "true");
							runGit(commitRepo, "config", "--local", "gpg.program", fakeGpg);
						}
						try {
							const expectedFinalCall = signed ? 4 : 3;
							for (const [key, value, slug] of mutations) {
								const tagName = `v-r25-${signed ? "signed" : "unsigned"}-${slug}`;
								let prev: string | undefined;
								try {
									prev = runGit(commitRepo, "config", "--local", "--get", key).trim();
								} catch {}
								try {
									let authCalls = 0;
									const err = await adapter
										.tag(tagName, undefined, tagHead, undefined, () => {
											authCalls += 1;
											if (authCalls === expectedFinalCall) {
												runGit(
													commitRepo,
													"config",
													"--local",
													key,
													value === fakeGpg && signed ? `${fakeGpg}-alt` : value,
												);
											}
										})
										.catch((error: unknown) => error);
									expect(err).toBeInstanceOf(CandidateChangedBeforeDispatch);
									expect((err as Error).message).toBe("tag_signing_policy_changed");
									expect(authCalls).toBe(expectedFinalCall);
									expect(() => runGit(commitRepo, "rev-parse", "--verify", `refs/tags/${tagName}`)).toThrow();
								} finally {
									if (prev !== undefined) runGit(commitRepo, "config", "--local", key, prev);
									else {
										try {
											runGit(commitRepo, "config", "--local", "--unset-all", key);
										} catch {}
									}
								}
							}
						} finally {
							if (signed) {
								for (const key of ["tag.gpgSign", "gpg.program"]) {
									try {
										runGit(commitRepo, "config", "--local", "--unset-all", key);
									} catch {}
								}
							}
						}
					}
				}
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

for (const scenario of process.platform === "win32" ? [8, 9] : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
	it(`closes R26 hook symlinks, ref-tx lifecycle, lock byte integrity, indeterminate pub, and HEAD reflog (5B-5) case ${scenario + 1}`, async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-r26-delivery-5b5-"));
		try {
			await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
				if (process.platform !== "win32") {
					// #2: symlinked executable pre-commit hook runs preserving argv[0]; dangling symlink throws hook_resolution_unsafe.
					if (scenario === 0) {
						const { commitRepo, initialHead, adapter } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r26-hook-symlink",
						);
						runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
						const hooksDir = join(commitRepo, ".git", "hooks");
						const realHook = join(dir, "real-pre-commit.sh");
						const hookLink = join(hooksDir, "pre-commit");
						const argv0File = join(commitRepo, ".git", "hook-argv0.txt");
						writeFileSync(realHook, `#!/bin/sh\nprintf '%s' "$0" > "${argv0File}"\nexit 0\n`, "utf-8");
						chmodSync(realHook, 0o755);
						symlinkSync(realHook, hookLink);
						const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
						try {
							const committed = await adapter.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
							});
							expect(committed?.sha).toBeTruthy();
							expect(readFileSync(argv0File, "utf-8")).toBe(hookLink);
							expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(committed?.sha);
						} finally {
							rmSync(hookLink, { force: true });
						}

						const adapter2 = createRepoGitDelivery(commitRepo);
						writeFileSync(join(commitRepo, "owned.txt"), "dangling\n", "utf-8");
						const approved2 = await adapter2.certifyOwnedCandidate(["owned.txt"]);
						const headBeforeDangling = runGit(commitRepo, "rev-parse", "HEAD").trim();
						expect(headBeforeDangling).not.toBe(initialHead);
						symlinkSync(join(dir, "missing-hook-target"), hookLink);
						try {
							await expect(
								adapter2.commit({
									paths: ["owned.txt"],
									approvedParent: approved2.parent,
									approvedTreeOid: approved2.tree,
									approvalBinding: approved2.approvalBinding,
								}),
							).rejects.toThrow("hook_resolution_unsafe");
							expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(headBeforeDangling);
						} finally {
							rmSync(hookLink, { force: true });
						}
					}

					// #2: attached includeIf.onbranch:main selecting core.hooksPath is honored during publication reference-transaction.
					if (scenario === 1) {
						const { commitRepo, adapter } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r26-onbranch-hooks",
						);
						const customHooks = join(dir, "r26-custom-hooks");
						mkdirSync(customHooks, { recursive: true });
						const txLog = join(commitRepo, ".git", "onbranch-reftx.log");
						const refTx = join(customHooks, "reference-transaction");
						writeFileSync(refTx, `#!/bin/sh\necho "$1" >> "${txLog}"\nexit 0\n`, "utf-8");
						chmodSync(refTx, 0o755);
						const onBranchCfg = join(dir, "r26-onbranch-hooks.gitconfig");
						writeFileSync(onBranchCfg, `[core]\n\thooksPath = ${customHooks}\n`, "utf-8");
						runGit(commitRepo, "config", "--local", "includeIf.onbranch:main.path", onBranchCfg);
						const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
						try {
							const committed = await adapter.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
							});
							expect(committed?.sha).toBeTruthy();
							const phases = readFileSync(txLog, "utf-8").trim().split(/\r?\n/u);
							expect(phases).toContain("prepared");
							expect(phases).toContain("committed");
						} finally {
							try {
								runGit(commitRepo, "config", "--local", "--unset-all", "includeIf.onbranch:main.path");
							} catch {}
						}
					}

					// #2: detached reference-transaction (prepared rejection runs aborted without moving HEAD; normal moves HEAD and runs committed).
					if (scenario === 2) {
						const { commitRepo, initialHead } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r26-detached-reftx",
						);
						runGit(commitRepo, "checkout", "-f", "--detach", initialHead);
						runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
						const txLog = join(commitRepo, ".git", "detached-reftx.log");
						const refTx = join(commitRepo, ".git", "hooks", "reference-transaction");
						writeFileSync(
							refTx,
							[
								"#!/bin/sh",
								`echo "$1" >> "${txLog}"`,
								'if [ "$1" = "prepared" ]; then',
								"  exit 1",
								"fi",
								"exit 0",
								"",
							].join("\n"),
							"utf-8",
						);
						chmodSync(refTx, 0o755);
						const adapter = createRepoGitDelivery(commitRepo);
						writeFileSync(join(commitRepo, "owned.txt"), "certified-detached\n", "utf-8");
						const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
						try {
							await expect(
								adapter.commit({
									paths: ["owned.txt"],
									approvedParent: approved.parent,
									approvedTreeOid: approved.tree,
									approvalBinding: approved.approvalBinding,
								}),
							).rejects.toThrow();
							expect(readFileSync(txLog, "utf-8").trim().split(/\r?\n/u)).toEqual(["prepared", "aborted"]);
							expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);

							writeFileSync(txLog, "", "utf-8");
							writeFileSync(refTx, `#!/bin/sh\necho "$1" >> "${txLog}"\nexit 0\n`, "utf-8");
							chmodSync(refTx, 0o755);
							const committed = await adapter.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
							});
							expect(committed?.sha).toBeTruthy();
							expect(readFileSync(txLog, "utf-8").trim().split(/\r?\n/u)).toEqual(["prepared", "committed"]);
							expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(committed?.sha);
						} finally {
							rmSync(refTx, { force: true });
						}
					}

					// #2: final commit callback mutating config or hook rejects with commit_config_changed / commit_hooks_changed.
					if (scenario === 3) {
						const { commitRepo, initialHead, adapter } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r26-final-cb-mutate",
						);
						runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
						const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
						let authCalls = 0;
						const cfgErr = await adapter
							.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
								assertAuthority: () => {
									authCalls += 1;
									if (authCalls === 4) runGit(commitRepo, "config", "--local", "deliverytest.mutated", "yes");
								},
							})
							.catch((error: unknown) => error);
						expect(cfgErr).toBeInstanceOf(CandidateChangedBeforeDispatch);
						expect((cfgErr as Error).message).toBe("commit_config_changed");
						expect(authCalls).toBe(4);
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);

						const hookPath = join(commitRepo, ".git", "hooks", "pre-commit");
						authCalls = 0;
						const hookErr = await adapter
							.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
								assertAuthority: () => {
									authCalls += 1;
									if (authCalls === 6) {
										writeFileSync(hookPath, "#!/bin/sh\nexit 0\n", "utf-8");
										chmodSync(hookPath, 0o755);
									}
								},
							})
							.catch((error: unknown) => error);
						try {
							expect(hookErr).toBeInstanceOf(CandidateChangedBeforeDispatch);
							expect((hookErr as Error).message).toBe("commit_hooks_changed");
							expect(authCalls).toBe(6);
							expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
						} finally {
							rmSync(hookPath, { force: true });
						}
					}

					// #2: tag() final callback dirtying worktree or moving HEAD rejects and creates no tag ref.
					if (scenario === 4) {
						const { commitRepo, initialHead, adapter } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r26-tag-final-cb",
						);
						runGit(commitRepo, "add", "owned.txt");
						runGit(commitRepo, "commit", "-m", "clean");
						const tagHead = runGit(commitRepo, "rev-parse", "HEAD").trim();
						expect(tagHead).not.toBe(initialHead);

						let authCalls = 0;
						const dirtyErr = await adapter
							.tag("v-r26-dirty", undefined, tagHead, undefined, () => {
								authCalls += 1;
								if (authCalls === 3) writeFileSync(join(commitRepo, "owned.txt"), "dirty-late\n", "utf-8");
							})
							.catch((error: unknown) => error);
						expect(dirtyErr).toBeInstanceOf(CandidateChangedBeforeDispatch);
						expect((dirtyErr as Error).message).toBe("commit_required_for_dirty_candidate");
						expect(authCalls).toBe(3);
						expect(() => runGit(commitRepo, "rev-parse", "--verify", "refs/tags/v-r26-dirty")).toThrow();

						runGit(commitRepo, "checkout", "--", "owned.txt");
						authCalls = 0;
						const moveErr = await adapter
							.tag("v-r26-moved", undefined, tagHead, undefined, () => {
								authCalls += 1;
								if (authCalls === 3) runGit(commitRepo, "reset", "--hard", initialHead);
							})
							.catch((error: unknown) => error);
						expect(moveErr).toBeInstanceOf(CandidateChangedBeforeDispatch);
						expect((moveErr as Error).message).toBe("stale_candidate");
						expect(authCalls).toBe(3);
						expect(() => runGit(commitRepo, "rev-parse", "--verify", "refs/tags/v-r26-moved")).toThrow();
					}

					// #3: same-size in-place index.lock tamper during reference-transaction committed throws CommitIndexSyncError(lock_tampered).
					if (scenario === 5) {
						const { commitRepo, adapter } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r26-lock-tamper",
						);
						runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
						const lockPath = join(commitRepo, ".git", "index.lock");
						const tamperScript = join(dir, "r26-tamper-lock.mjs");
						writeFileSync(
							tamperScript,
							[
								'import { closeSync, openSync, readSync, writeSync } from "node:fs";',
								"const p = process.argv[2];",
								'const fd = openSync(p, "r+");',
								"const b = Buffer.alloc(1);",
								"const n = readSync(fd, b, 0, 1, 0);",
								"if (n === 1) { b[0] ^= 0xff; writeSync(fd, b, 0, 1, 0); }",
								"closeSync(fd);",
								"",
							].join("\n"),
							"utf-8",
						);
						const refTx = join(commitRepo, ".git", "hooks", "reference-transaction");
						writeFileSync(
							refTx,
							[
								"#!/bin/sh",
								'if [ "$1" = "committed" ]; then',
								`  "${process.execPath}" "${tamperScript}" "${lockPath}"`,
								"fi",
								"exit 0",
								"",
							].join("\n"),
							"utf-8",
						);
						chmodSync(refTx, 0o755);
						const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
						const err = await adapter
							.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
							})
							.catch((error: unknown) => error);
						try {
							expect(err).toBeInstanceOf(CommitIndexSyncError);
							const syncErr = err as CommitIndexSyncError;
							expect((syncErr.cause as Error)?.message).toBe("lock_tampered");
							expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(syncErr.sha);
							expect(runGit(commitRepo, "show", ":owned.txt")).toBe("initial\n");
						} finally {
							rmSync(refTx, { force: true });
							rmSync(lockPath, { force: true });
						}
					}

					// #3: post-publish HEAD switch during reference-transaction committed throws CommitIndexSyncError without installing index.
					if (scenario === 6) {
						const { commitRepo, adapter } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r26-post-publish-switch",
						);
						runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
						const realGitDir = join(commitRepo, ".git");
						const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
						runGit(commitRepo, "branch", "other", approved.parent);
						const refTx = join(realGitDir, "hooks", "reference-transaction");
						writeFileSync(
							refTx,
							[
								"#!/bin/sh",
								"set -e",
								'if [ "$1" = "committed" ]; then',
								`  printf 'ref: refs/heads/other\\n' > "${realGitDir}/HEAD.tmp" && mv -f "${realGitDir}/HEAD.tmp" "${realGitDir}/HEAD"`,
								"fi",
								"exit 0",
								"",
							].join("\n"),
							"utf-8",
						);
						chmodSync(refTx, 0o755);
						const err = await adapter
							.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
							})
							.catch((error: unknown) => error);
						try {
							expect(err).toBeInstanceOf(CommitIndexSyncError);
							const syncErr = err as CommitIndexSyncError;
							expect((syncErr.cause as Error)?.message).toBe("head_changed_after_publish");
							expect(runGit(commitRepo, "rev-parse", "refs/heads/main").trim()).toBe(syncErr.sha);
							expect(runGit(commitRepo, "symbolic-ref", "HEAD").trim()).toBe("refs/heads/other");
							expect(runGit(commitRepo, "show", ":owned.txt")).toBe("initial\n");
						} finally {
							rmSync(refTx, { force: true });
						}
					}

					// #4: abnormal update-ref aborted during prepared (HEAD still at approvedParent) throws CommitPublicationIndeterminateError.
					if (scenario === 7) {
						const { commitRepo, adapter } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r26-pub-indeterminate",
						);
						runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
						const preparedMarker = join(commitRepo, ".git", "ref-tx-prepared");
						const refTx = join(commitRepo, ".git", "hooks", "reference-transaction");
						writeFileSync(
							refTx,
							[
								"#!/bin/sh",
								'if [ "$1" = "prepared" ]; then',
								`  touch "${preparedMarker}"`,
								"  sleep 5",
								"fi",
								"exit 0",
								"",
							].join("\n"),
							"utf-8",
						);
						chmodSync(refTx, 0o755);
						const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
						const ac = new AbortController();
						const watcher = setInterval(() => {
							if (existsSync(preparedMarker) && !ac.signal.aborted) {
								ac.abort(new Error("aborted_in_prepared"));
							}
						}, 20);
						try {
							const err = await adapter
								.commit({
									paths: ["owned.txt"],
									approvedParent: approved.parent,
									approvedTreeOid: approved.tree,
									approvalBinding: approved.approvalBinding,
									signal: ac.signal,
								})
								.catch((error: unknown) => error);
							expect(err).toBeInstanceOf(CommitPublicationIndeterminateError);
							const indErr = err as CommitPublicationIndeterminateError;
							expect(indErr.sha).toMatch(/^[0-9a-f]{40,64}$/iu);
							expect(runGit(commitRepo, "rev-parse", "refs/heads/main").trim()).toBe(approved.parent);
						} finally {
							clearInterval(watcher);
							rmSync(refTx, { force: true });
						}
					}
				}

				// Later: worktree HEAD reflog (logs/HEAD) records delivered commits on both attached and detached HEAD.
				if (scenario === 8) {
					const { commitRepo, adapter } = createIsolatedCommitRepo(
						dir,
						runGit,
						configureRepoLocalGit,
						"r26-head-reflog-attached",
					);
					runGit(commitRepo, "config", "--local", "core.logAllRefUpdates", "true");
					const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
					const committed = await adapter.commit({
						paths: ["owned.txt"],
						approvedParent: approved.parent,
						approvedTreeOid: approved.tree,
						approvalBinding: approved.approvalBinding,
						message: "Attached delivery reflog",
					});
					expect(committed?.sha).toBeTruthy();
					const headLog = readFileSync(join(commitRepo, ".git", "logs", "HEAD"), "utf-8");
					expect(headLog).toContain(`${approved.parent} ${committed!.sha} `);
					expect(headLog).toContain("\tcommit: Attached delivery reflog");
				}
				if (scenario === 9) {
					const { commitRepo, initialHead } = createIsolatedCommitRepo(
						dir,
						runGit,
						configureRepoLocalGit,
						"r26-head-reflog-detached",
					);
					runGit(commitRepo, "config", "--local", "core.logAllRefUpdates", "true");
					runGit(commitRepo, "checkout", "-f", "--detach", initialHead);
					const adapter = createRepoGitDelivery(commitRepo);
					writeFileSync(join(commitRepo, "owned.txt"), "certified-detached-reflog\n", "utf-8");
					const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
					const committed = await adapter.commit({
						paths: ["owned.txt"],
						approvedParent: approved.parent,
						approvedTreeOid: approved.tree,
						approvalBinding: approved.approvalBinding,
						message: "Detached delivery reflog",
					});
					expect(committed?.sha).toBeTruthy();
					const headLog = readFileSync(join(commitRepo, ".git", "logs", "HEAD"), "utf-8");
					expect(headLog).toContain(`${approved.parent} ${committed!.sha} `);
					expect(headLog).toContain("\tcommit: Detached delivery reflog");
				}
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
}
