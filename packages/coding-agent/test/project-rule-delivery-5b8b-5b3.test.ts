import { execFileSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { readScopeViolation } from "../src/core/autonomy/read-scope-admission.ts";
import {
	type BoundCommitGitOps,
	expectedOwnedIndexStateFromTree,
	writeBoundCommit,
} from "../src/core/objective-execution/delivery-bound-commit.ts";
import {
	anchorPathWithoutCollapsingDotDot,
	deliveryIntentGitSyncSeam,
	observeDeliveryAdmission,
	resolveLocalGitDestinationSync,
} from "../src/core/objective-execution/delivery-intent.ts";
import { hookVerifierRuntimeSeam } from "../src/core/objective-execution/delivery-lock-reflog.ts";
import {
	CandidateChangedBeforeDispatch,
	CommitIndexSyncError,
	createRepoGitDelivery,
	provePushReceipt,
	resolvePhysicalDeliveryRoot,
} from "../src/core/objective-execution/delivery-proof.ts";
import { execCommand, withoutInheritedGitLocation } from "../src/core/util/exec.ts";
import { findRepositoryGitPaths, readCommonGitDir } from "../src/kernel/path-scope.ts";
import {
	createIsolatedCommitRepo,
	createNodeFakeGpgHelper,
	initR20DeliveryDriftFixture,
	withIsolatedGitEnv,
} from "./fixtures/project-rule-composition.ts";

it("closes R29 tag final mutations and POSIX lock hardlink custody (5B-8b)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r29-delivery-5b8b-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			// #2: normal-return dirtying and tag.gpgSign mutation on call #3, final unsigned call #4, and final signed call #5.
			{
				const { commitRepo, adapter } = createIsolatedCommitRepo(
					dir,
					runGit,
					configureRepoLocalGit,
					"r29-tag-final-mutations",
				);
				runGit(commitRepo, "add", "owned.txt");
				runGit(commitRepo, "commit", "-m", "clean");
				const tagHead = runGit(commitRepo, "rev-parse", "HEAD").trim();
				const { writeNodeFakeGpg } = createNodeFakeGpgHelper(dir, commitRepo, runGit);
				const fakeGpg = process.platform !== "win32" ? writeNodeFakeGpg("r29-tag-gpg", "") : undefined;
				const signedModes = fakeGpg ? ([false, true] as const) : ([false] as const);
				for (const signed of signedModes) {
					if (signed) {
						runGit(commitRepo, "config", "--local", "tag.gpgSign", "true");
						runGit(commitRepo, "config", "--local", "gpg.program", fakeGpg!);
					}
					try {
						const targetCalls = signed ? ([3, 5] as const) : ([3, 4] as const);
						for (const triggerCall of targetCalls) {
							for (const mode of ["dirty", "gpgSign"] as const) {
								const tagName = `v-r29-${signed ? "s" : "u"}-${triggerCall}-${mode}`;
								let authCalls = 0;
								try {
									const err = await adapter
										.tag(tagName, undefined, tagHead, undefined, () => {
											authCalls += 1;
											if (authCalls !== triggerCall) return;
											if (mode === "dirty") {
												writeFileSync(join(commitRepo, "owned.txt"), "dirty-on-tag\n", "utf-8");
											} else {
												runGit(commitRepo, "config", "--local", "tag.gpgSign", signed ? "false" : "true");
											}
										})
										.catch((error: unknown) => error);
									expect(err).toBeInstanceOf(CandidateChangedBeforeDispatch);
									expect((err as Error).message).toBe(
										mode === "dirty" ? "commit_required_for_dirty_candidate" : "tag_signing_policy_changed",
									);
									expect(authCalls).toBe(triggerCall);
									expect(() => runGit(commitRepo, "rev-parse", "--verify", `refs/tags/${tagName}`)).toThrow();
								} finally {
									if (mode === "dirty") {
										writeFileSync(join(commitRepo, "owned.txt"), "clean\n", "utf-8");
										runGit(commitRepo, "checkout", "--", "owned.txt");
									} else if (signed) {
										runGit(commitRepo, "config", "--local", "tag.gpgSign", "true");
									} else {
										try {
											runGit(commitRepo, "config", "--local", "--unset-all", "tag.gpgSign");
										} catch {}
									}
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

			if (process.platform !== "win32") {
				// #5: hardlink-only mutation on HEAD.lock during detached prepared rejects with head_lock_lost before write/install.
				{
					const { commitRepo, initialHead } = createIsolatedCommitRepo(
						dir,
						runGit,
						configureRepoLocalGit,
						"r29-head-lock-hardlink",
					);
					runGit(commitRepo, "checkout", "-f", "--detach", initialHead);
					runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
					const realGitDir = join(commitRepo, ".git");
					const headLockPath = join(realGitDir, "HEAD.lock");
					const headHardlink = join(dir, "r29-head-lock.hardlink");
					const txLog = join(realGitDir, "r29-head-hardlink.log");
					const hardlinkScript = join(dir, "r29-hardlink-head.mjs");
					writeFileSync(
						hardlinkScript,
						['import { linkSync } from "node:fs";', "linkSync(process.argv[2], process.argv[3]);", ""].join("\n"),
						"utf-8",
					);
					const refTx = join(realGitDir, "hooks", "reference-transaction");
					writeFileSync(
						refTx,
						[
							"#!/bin/sh",
							`echo "$1" >> "${txLog}"`,
							'if [ "$1" = "prepared" ]; then',
							`  "${process.execPath}" "${hardlinkScript}" "${headLockPath}" "${headHardlink}"`,
							"fi",
							"exit 0",
							"",
						].join("\n"),
						"utf-8",
					);
					chmodSync(refTx, 0o755);
					const adapter = createRepoGitDelivery(commitRepo);
					writeFileSync(join(commitRepo, "owned.txt"), "certified-head-hardlink\n", "utf-8");
					const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
					try {
						const err = await adapter
							.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
							})
							.catch((error: unknown) => error);
						expect(err).toBeInstanceOf(CandidateChangedBeforeDispatch);
						expect((err as Error).message).toBe("head_lock_lost");
						expect(existsSync(headLockPath)).toBe(true);
						expect(existsSync(headHardlink)).toBe(true);
						expect(readFileSync(txLog, "utf-8").trim().split(/\r?\n/u)).toEqual(["prepared", "aborted"]);
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
					} finally {
						rmSync(refTx, { force: true });
						rmSync(headLockPath, { force: true });
						rmSync(headHardlink, { force: true });
					}
				}

				// #5: hardlink-only mutation on index.lock rejects with index_lock_lost before acquiring HEAD.lock or installing.
				{
					const { commitRepo, initialHead, adapter } = createIsolatedCommitRepo(
						dir,
						runGit,
						configureRepoLocalGit,
						"r29-index-lock-hardlink",
					);
					const indexLockPath = join(commitRepo, ".git", "index.lock");
					const indexHardlink = join(dir, "r29-index-lock.hardlink");
					const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
					let authCalls = 0;
					try {
						const err = await adapter
							.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
								assertAuthority: () => {
									authCalls += 1;
									if (authCalls === 4) linkSync(indexLockPath, indexHardlink);
								},
							})
							.catch((error: unknown) => error);
						expect(err).toBeInstanceOf(CandidateChangedBeforeDispatch);
						expect((err as Error).message).toBe("index_lock_lost");
						expect(authCalls).toBe(4);
						expect(existsSync(indexLockPath)).toBe(true);
						expect(existsSync(indexHardlink)).toBe(true);
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
						expect(runGit(commitRepo, "show", ":owned.txt")).toBe("initial\n");
					} finally {
						rmSync(indexLockPath, { force: true });
						rmSync(indexHardlink, { force: true });
					}
				}
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R29/R30/R31 attached show-ref reflog and POSIX hooks custody (5B-8c)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r29-delivery-5b8c-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			// Later: attached commit with forced show-ref failure still writes .git/logs/HEAD and retains post-show-ref check before index install.
			for (const mode of ["show-ref-fail", "post-show-ref-tamper"] as const) {
				const { commitRepo, initialHead } = createIsolatedCommitRepo(
					dir,
					runGit,
					configureRepoLocalGit,
					`r29-attached-${mode}`,
				);
				runGit(commitRepo, "config", "--local", "core.logAllRefUpdates", "true");
				const resolvedGitDir = realpathSync.native(join(commitRepo, ".git"));
				const deliveryRoot = realpathSync.native(commitRepo);
				const gitDirSt = statSync(resolvedGitDir, { bigint: true });
				const gitDirId = { dev: gitDirSt.dev, ino: gitDirSt.ino };
				const expectedIndexState = await expectedOwnedIndexStateFromTree(deliveryRoot, initialHead, ["owned.txt"]);
				const scratchDir = mkdtempSync(join(dir, `r29-scratch-${mode}-`));
				const tempIndex = join(scratchDir, "index");
				const headLockPath = join(resolvedGitDir, "HEAD.lock");
				const indexLockPath = join(resolvedGitDir, "index.lock");
				try {
					execFileSync("git", ["read-tree", initialHead], {
						cwd: deliveryRoot,
						env: { ...withoutInheritedGitLocation(), GIT_INDEX_FILE: tempIndex },
					});
					execFileSync("git", ["add", "--", "owned.txt"], {
						cwd: deliveryRoot,
						env: { ...withoutInheritedGitLocation(), GIT_INDEX_FILE: tempIndex },
					});
					const approvedTreeOid = execFileSync("git", ["write-tree"], {
						cwd: deliveryRoot,
						encoding: "utf-8",
						env: { ...withoutInheritedGitLocation(), GIT_INDEX_FILE: tempIndex },
					}).trim();
					const gitExecLocal: BoundCommitGitOps["exec"] = async (cwd, args, options) => {
						if (args[0] === "show-ref" && args.includes("refs/heads/main")) {
							if (mode === "show-ref-fail") {
								return {
									code: 128,
									stdout: "",
									stderr: "forced_show_ref_failure",
									truncated: false,
									stdoutTruncated: false,
									stderrTruncated: false,
									killed: false,
								};
							}
							const realRes = await execCommand("git", [...args], cwd, {
								stdin: options?.stdin,
								signal: options?.signal,
								timeout: 30_000,
								maxBuffer: 1_048_576,
								env: {
									...withoutInheritedGitLocation(),
									GIT_TERMINAL_PROMPT: "0",
									GCM_INTERACTIVE: "never",
									...options?.env,
								},
							});
							const fd = openSync(headLockPath, "r+");
							try {
								writeSync(fd, Buffer.from("tampered-post-show-ref\n", "utf-8"), 0, 23, 0);
							} finally {
								closeSync(fd);
							}
							return { ...realRes, truncated: realRes.stdoutTruncated || realRes.stderrTruncated };
						}
						const r = await execCommand("git", [...args], cwd, {
							stdin: options?.stdin,
							signal: options?.signal,
							timeout: 30_000,
							maxBuffer: 1_048_576,
							env: {
								...withoutInheritedGitLocation(),
								GIT_TERMINAL_PROMPT: "0",
								GCM_INTERACTIVE: "never",
								...options?.env,
							},
						});
						return { ...r, truncated: r.stdoutTruncated || r.stderrTruncated };
					};
					const throwIfAbnormal: BoundCommitGitOps["throwIfAbnormal"] = (r) => {
						if (r.killed || r.truncated || r.errorMessage !== undefined) {
							throw new Error(r.stderr || r.errorMessage || "git_abnormal");
						}
					};
					const rawOutput: BoundCommitGitOps["rawOutput"] = async (cwd, args, options) => {
						const r = await gitExecLocal(cwd, args, options);
						throwIfAbnormal(r);
						if (r.code !== 0) throw new Error(r.stderr || r.stdout || "git_failed");
						return r.stdout;
					};
					const output: BoundCommitGitOps["output"] = async (cwd, args, options) =>
						(await rawOutput(cwd, args, options)).replace(/\r?\n$/u, "");
					const text: BoundCommitGitOps["text"] = async (cwd, args, options) =>
						(await output(cwd, args, options)).trim();
					const err = await writeBoundCommit({
						deliveryRoot,
						resolvedGitDir,
						gitDirId,
						commonDir: resolvedGitDir,
						commonDirId: gitDirId,
						directory: scratchDir,
						tempIndex,
						approvedParent: initialHead,
						approvedTreeOid,
						paths: ["owned.txt"],
						expectedIndexState,
						headRefBefore: "refs/heads/main",
						message: `Attached ${mode}`,
						assertReadyToWrite: (_sig, beforeWrite, assertAuth) => {
							beforeWrite?.();
							if (assertAuth && assertAuth !== beforeWrite) assertAuth();
						},
						candidateChanged: (reason) => new CandidateChangedBeforeDispatch(reason),
						git: {
							exec: gitExecLocal,
							throwIfAbnormal,
							rawOutput,
							output,
							text,
							assertQueryCode: async (cwd, args, presentError, sig) => {
								const r = await gitExecLocal(cwd, args, { signal: sig });
								throwIfAbnormal(r);
								if (r.code === 0) throw new Error(presentError);
								if (r.code !== 1) throw new Error(r.stderr || "git_failed");
							},
							readHeadSymbolicRef: async (cwd, sig) => {
								const r = await gitExecLocal(cwd, ["symbolic-ref", "-q", "HEAD"], { signal: sig });
								throwIfAbnormal(r);
								if (r.code === 0) return r.stdout.replace(/\r?\n$/u, "") || undefined;
								if (r.code === 1) return undefined;
								throw new Error(r.stderr || "git_failed");
							},
						},
					}).catch((error: unknown) => error);
					expect(err).toBeInstanceOf(CommitIndexSyncError);
					const syncErr = err as CommitIndexSyncError;
					expect((syncErr.cause as Error).message).toBe(
						mode === "show-ref-fail" ? "head_ref_changed_after_publish" : "head_lock_tampered",
					);
					expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(syncErr.sha);
					expect(readFileSync(join(resolvedGitDir, "logs", "HEAD"), "utf-8")).toContain(
						`${initialHead} ${syncErr.sha} `,
					);
					expect(runGit(commitRepo, "show", ":owned.txt")).toBe("initial\n");
					if (mode === "post-show-ref-tamper") {
						expect(readFileSync(headLockPath, "utf-8")).toBe("tampered-post-show-ref\n");
					}
				} finally {
					rmSync(headLockPath, { force: true });
					rmSync(indexLockPath, { force: true });
					rmSync(scratchDir, { recursive: true, force: true });
				}
			}

			if (process.platform !== "win32") {
				// #2: symlinked detached reference-transaction preserves $0 ending in reference-transaction and still blocks target swap.
				{
					const { commitRepo, initialHead } = createIsolatedCommitRepo(
						dir,
						runGit,
						configureRepoLocalGit,
						"r29-reftx-symlink-argv0",
					);
					runGit(commitRepo, "checkout", "-f", "--detach", initialHead);
					runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
					const realGitDir = join(commitRepo, ".git");
					const refTxLink = join(realGitDir, "hooks", "reference-transaction");
					const targetScript = join(dir, "r29-real-dispatcher.sh");
					const hookBScript = join(dir, "r29-symlink-hook-b.sh");
					const argvLog = join(realGitDir, "r29-argv0.log");
					const hookBMarker = join(realGitDir, "r29-symlink-hook-b.marker");
					writeFileSync(targetScript, `#!/bin/sh\necho "$1:$0" >> "${argvLog}"\nexit 0\n`, "utf-8");
					writeFileSync(hookBScript, `#!/bin/sh\ntouch "${hookBMarker}"\nexit 0\n`, "utf-8");
					chmodSync(targetScript, 0o755);
					chmodSync(hookBScript, 0o755);
					symlinkSync(targetScript, refTxLink);
					const adapter = createRepoGitDelivery(commitRepo);
					writeFileSync(join(commitRepo, "owned.txt"), "certified-sym-argv0\n", "utf-8");
					const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
					try {
						const committed = await adapter.commit({
							paths: ["owned.txt"],
							approvedParent: approved.parent,
							approvedTreeOid: approved.tree,
							approvalBinding: approved.approvalBinding,
						});
						expect(committed?.sha).toBeTruthy();
						const argvLines = readFileSync(argvLog, "utf-8").trim().split(/\r?\n/u);
						expect(
							argvLines.some((line) => line.startsWith("prepared:") && line.endsWith("/reference-transaction")),
						).toBe(true);
						expect(argvLines.some((line) => line.includes("r29-real-dispatcher.sh"))).toBe(false);
						expect(argvLines.some((line) => line.includes("ref-tx-hooks"))).toBe(false);

						// Swap symlink target during prepared -> blocked with commit_hooks_changed and Hook B never executes.
						const swapTarget = join(dir, "r29-swap-dispatcher.sh");
						writeFileSync(
							swapTarget,
							[
								"#!/bin/sh",
								'if [ "$1" = "prepared" ]; then',
								`  ln -sf "${hookBScript}" "${refTxLink}"`,
								"fi",
								"exit 0",
								"",
							].join("\n"),
							"utf-8",
						);
						chmodSync(swapTarget, 0o755);
						unlinkSync(refTxLink);
						symlinkSync(swapTarget, refTxLink);
						const swapAdapter = createRepoGitDelivery(commitRepo);
						writeFileSync(join(commitRepo, "owned.txt"), "certified-sym-swap\n", "utf-8");
						const approvedSwap = await swapAdapter.certifyOwnedCandidate(["owned.txt"]);
						const swapErr = await swapAdapter
							.commit({
								paths: ["owned.txt"],
								approvedParent: approvedSwap.parent,
								approvedTreeOid: approvedSwap.tree,
								approvalBinding: approvedSwap.approvalBinding,
							})
							.catch((error: unknown) => error);
						expect(swapErr).toBeInstanceOf(CandidateChangedBeforeDispatch);
						expect((swapErr as Error).message).toBe("commit_hooks_changed");
						expect(existsSync(hookBMarker)).toBe(false);
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(committed!.sha);
					} finally {
						rmSync(refTxLink, { force: true });
					}
				}

				// R30 #6: detached reference-transaction directory retargeting during prepared rejects before committed without ref-tx-hooks shim.
				{
					const { commitRepo, initialHead } = createIsolatedCommitRepo(
						dir,
						runGit,
						configureRepoLocalGit,
						"r30-reftx-dir-retarget",
					);
					runGit(commitRepo, "checkout", "-f", "--detach", initialHead);
					runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
					const realGitDir = join(commitRepo, ".git");
					const realHooksDir = join(realGitDir, "hooks");
					const movedHooksDir = join(realGitDir, "hooks-moved");
					const altHooksDir = join(realGitDir, "hooks-alt");
					mkdirSync(altHooksDir, { recursive: true });
					const txLog = join(realGitDir, "r30-dir-retarget.log");
					const hookBMarker = join(realGitDir, "r30-dir-retarget-b.marker");
					const hookA = join(realHooksDir, "reference-transaction");
					const hookB = join(altHooksDir, "reference-transaction");
					writeFileSync(
						hookA,
						[
							"#!/bin/sh",
							`echo "$1:$0" >> "${txLog}"`,
							'if [ "$1" = "prepared" ]; then',
							`  mv "${realHooksDir}" "${movedHooksDir}" && mv "${altHooksDir}" "${realHooksDir}"`,
							"fi",
							"exit 0",
							"",
						].join("\n"),
						"utf-8",
					);
					writeFileSync(hookB, `#!/bin/sh\ntouch "${hookBMarker}"\nexit 0\n`, "utf-8");
					chmodSync(hookA, 0o755);
					chmodSync(hookB, 0o755);
					const adapter = createRepoGitDelivery(commitRepo);
					writeFileSync(join(commitRepo, "owned.txt"), "certified-dir-retarget\n", "utf-8");
					const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
					try {
						const err = await adapter
							.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
							})
							.catch((error: unknown) => error);
						expect(err).toBeInstanceOf(CandidateChangedBeforeDispatch);
						expect((err as Error).message).toBe("commit_hooks_changed");
						const txLines = readFileSync(txLog, "utf-8").trim().split(/\r?\n/u);
						expect(
							txLines.some(
								(line) => line.startsWith("prepared:") && line.endsWith("/.git/hooks/reference-transaction"),
							),
						).toBe(true);
						expect(txLines.some((line) => line.startsWith("committed:"))).toBe(false);
						expect(txLines.some((line) => line.includes("ref-tx-hooks"))).toBe(false);
						expect(existsSync(hookBMarker)).toBe(false);
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
					} finally {
						rmSync(realHooksDir, { recursive: true, force: true });
						rmSync(movedHooksDir, { recursive: true, force: true });
						rmSync(altHooksDir, { recursive: true, force: true });
					}
				}

				// R31 #6: core.hooksPath = link/../hooks walks symlinked parent rather than collapsing dot-dot to lexical <repo>/hooks.
				{
					const { commitRepo, initialHead } = createIsolatedCommitRepo(
						dir,
						runGit,
						configureRepoLocalGit,
						"r31-hookspath-dotdot",
					);
					const extA = join(dir, "r31-ext-a");
					const extSubA = join(extA, "sub");
					const extHooksA = join(extA, "hooks");
					const extB = join(dir, "r31-ext-b");
					const extSubB = join(extB, "sub");
					const extHooksB = join(extB, "hooks");
					const lexicalHooks = join(commitRepo, "hooks");
					const linkPath = join(commitRepo, "link");
					const retargetScript = join(dir, "r31-retarget-link.mjs");
					const physLog = join(dir, "r31-dotdot-phys.log");
					const physMarker = join(dir, "r31-dotdot-phys.marker");
					const retargetLog = join(dir, "r31-dotdot-retarget.log");
					const hookBMarker = join(dir, "r31-dotdot-hookb.marker");
					const lexicalMarker = join(dir, "r31-dotdot-lexical.marker");
					mkdirSync(extSubA, { recursive: true });
					mkdirSync(extHooksA, { recursive: true });
					mkdirSync(extSubB, { recursive: true });
					mkdirSync(extHooksB, { recursive: true });
					mkdirSync(lexicalHooks, { recursive: true });
					symlinkSync(extSubA, linkPath);
					writeFileSync(
						retargetScript,
						[
							'import { renameSync, symlinkSync } from "node:fs";',
							"const [target, link] = process.argv.slice(2);",
							'const tmp = link + ".tmp-retarget";',
							"symlinkSync(target, tmp);",
							"renameSync(tmp, link);",
							"",
						].join("\n"),
						"utf-8",
					);
					const lexicalHook = join(lexicalHooks, "reference-transaction");
					writeFileSync(lexicalHook, `#!/bin/sh\ntouch "${lexicalMarker}"\nexit 0\n`, "utf-8");
					chmodSync(lexicalHook, 0o755);
					const physicalHookA = join(extHooksA, "reference-transaction");
					writeFileSync(
						physicalHookA,
						`#!/bin/sh\ntouch "${physMarker}"\necho "$1:$0" >> "${physLog}"\nexit 0\n`,
						"utf-8",
					);
					chmodSync(physicalHookA, 0o755);
					const physicalHookB = join(extHooksB, "reference-transaction");
					writeFileSync(physicalHookB, `#!/bin/sh\ntouch "${hookBMarker}"\nexit 0\n`, "utf-8");
					chmodSync(physicalHookB, 0o755);
					runGit(commitRepo, "checkout", "-f", "--detach", initialHead);
					runGit(commitRepo, "config", "--local", "core.hooksPath", "link/../hooks");
					try {
						// 1. Physical hook at /external/hooks runs, not lexical <repo>/hooks.
						const adapter1 = createRepoGitDelivery(commitRepo);
						writeFileSync(join(commitRepo, "owned.txt"), "certified-dotdot-1\n", "utf-8");
						const approved1 = await adapter1.certifyOwnedCandidate(["owned.txt"]);
						const committed1 = await adapter1.commit({
							paths: ["owned.txt"],
							approvedParent: approved1.parent,
							approvedTreeOid: approved1.tree,
							approvalBinding: approved1.approvalBinding,
						});
						expect(committed1?.sha).toBeTruthy();
						expect(existsSync(physMarker)).toBe(true);
						expect(existsSync(lexicalMarker)).toBe(false);
						const physLines = readFileSync(physLog, "utf-8").trim().split(/\r?\n/u);
						expect(
							physLines.some((line) => line.startsWith("prepared:") && line.endsWith("/reference-transaction")),
						).toBe(true);
						expect(
							physLines.some((line) => line.startsWith("committed:") && line.endsWith("/reference-transaction")),
						).toBe(true);
						expect(physLines.some((line) => line.includes("ref-tx-hooks"))).toBe(false);

						// 2. Absent physical target ignores lexical <repo>/hooks.
						rmSync(extHooksA, { recursive: true, force: true });
						const adapter2 = createRepoGitDelivery(commitRepo);
						writeFileSync(join(commitRepo, "owned.txt"), "certified-dotdot-absent\n", "utf-8");
						const approved2 = await adapter2.certifyOwnedCandidate(["owned.txt"]);
						const committed2 = await adapter2.commit({
							paths: ["owned.txt"],
							approvedParent: approved2.parent,
							approvedTreeOid: approved2.tree,
							approvalBinding: approved2.approvalBinding,
						});
						expect(committed2?.sha).toBeTruthy();
						expect(existsSync(lexicalMarker)).toBe(false);

						// 3. Retargeting `link` during `prepared` rejects before `committed`.
						mkdirSync(extHooksA, { recursive: true });
						writeFileSync(
							physicalHookA,
							[
								"#!/bin/sh",
								`echo "$1:$0" >> "${retargetLog}"`,
								'if [ "$1" = "prepared" ]; then',
								`  "${process.execPath}" "${retargetScript}" "${extSubB}" "${linkPath}"`,
								"fi",
								"exit 0",
								"",
							].join("\n"),
							"utf-8",
						);
						chmodSync(physicalHookA, 0o755);
						const adapter3 = createRepoGitDelivery(commitRepo);
						writeFileSync(join(commitRepo, "owned.txt"), "certified-dotdot-retarget\n", "utf-8");
						const approved3 = await adapter3.certifyOwnedCandidate(["owned.txt"]);
						const err3 = await adapter3
							.commit({
								paths: ["owned.txt"],
								approvedParent: approved3.parent,
								approvedTreeOid: approved3.tree,
								approvalBinding: approved3.approvalBinding,
							})
							.catch((error: unknown) => error);
						expect(err3).toBeInstanceOf(CandidateChangedBeforeDispatch);
						expect((err3 as Error).message).toBe("commit_hooks_changed");
						const retargetLines = readFileSync(retargetLog, "utf-8").trim().split(/\r?\n/u);
						expect(
							retargetLines.some(
								(line) => line.startsWith("prepared:") && line.endsWith("/reference-transaction"),
							),
						).toBe(true);
						expect(retargetLines.some((line) => line.startsWith("committed:"))).toBe(false);
						expect(existsSync(hookBMarker)).toBe(false);
						expect(existsSync(lexicalMarker)).toBe(false);
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(committed2!.sha);
					} finally {
						rmSync(linkPath, { force: true });
						rmSync(lexicalHooks, { recursive: true, force: true });
						rmSync(extA, { recursive: true, force: true });
						rmSync(extB, { recursive: true, force: true });
						rmSync(retargetScript, { force: true });
					}
				}
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R30 attached and detached final commit config mutations (5B-8d)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r29-delivery-5b8d-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			// R30 #6: final attached call #6 and detached call #5 config mutations reject with commit_config_changed and land no commit.
			for (const mode of ["attached", "detached"] as const) {
				for (const [label, key, value] of [
					["gpg", "commit.gpgSign", "true"],
					["hooks", "core.hooksPath", join(dir, `r30-alt-hooks-${mode}`).replaceAll("\\", "/")],
				] as const) {
					if (label === "hooks") mkdirSync(value, { recursive: true });
					const { commitRepo, initialHead, adapter } = createIsolatedCommitRepo(
						dir,
						runGit,
						configureRepoLocalGit,
						`r30-${mode}-cfg-${label}`,
					);
					let testAdapter = adapter;
					if (mode === "detached") {
						runGit(commitRepo, "checkout", "-f", "--detach", initialHead);
						testAdapter = createRepoGitDelivery(commitRepo);
						writeFileSync(join(commitRepo, "owned.txt"), "certified\n", "utf-8");
					}
					const approved = await testAdapter.certifyOwnedCandidate(["owned.txt"]);
					const targetCall = mode === "attached" ? 6 : 5;
					let authCalls = 0;
					const err = await testAdapter
						.commit({
							paths: ["owned.txt"],
							approvedParent: approved.parent,
							approvedTreeOid: approved.tree,
							approvalBinding: approved.approvalBinding,
							assertAuthority: () => {
								authCalls += 1;
								if (authCalls === targetCall) runGit(commitRepo, "config", "--local", key, value);
							},
						})
						.catch((error: unknown) => error);
					expect(err).toBeInstanceOf(CandidateChangedBeforeDispatch);
					expect((err as Error).message).toBe("commit_config_changed");
					expect(authCalls).toBe(targetCall);
					expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
				}
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R32 #5 post-commit added or mutated during reference-transaction committed", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r32-post-commit-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const writePostCommitScript = join(dir, "r32-write-post-commit.mjs");
			writeFileSync(
				writePostCommitScript,
				[
					'import { chmodSync, renameSync, writeFileSync } from "node:fs";',
					"const [hookPath, markerPath] = process.argv.slice(2);",
					'const tmp = hookPath + ".tmp-r32";',
					// biome-ignore lint/suspicious/noTemplateCurlyInString: embedded Node hook template literal
					'writeFileSync(tmp, `#!/bin/sh\\necho ran > "${markerPath}"\\nexit 0\\n`, "utf-8");',
					"chmodSync(tmp, 0o755);",
					"renameSync(tmp, hookPath);",
					"",
				].join("\n"),
				"utf-8",
			);
			const nodeExePosix = process.execPath.replaceAll("\\", "/");
			const scriptPosix = writePostCommitScript.replaceAll("\\", "/");

			for (const mode of ["add", "mutate"] as const) {
				const { commitRepo, adapter } = createIsolatedCommitRepo(
					dir,
					runGit,
					configureRepoLocalGit,
					`r32-post-commit-${mode}`,
				);
				const hooksDir = join(dir, `r32-hooks-${mode}`);
				const hooksDirPosix = hooksDir.replaceAll("\\", "/");
				const refTxHook = join(hooksDir, "reference-transaction");
				const postHook = join(hooksDir, "post-commit");
				const postHookPosix = postHook.replaceAll("\\", "/");
				const txLog = join(dir, `r32-tx-${mode}.log`);
				const txLogPosix = txLog.replaceAll("\\", "/");
				const origMarker = join(dir, `r32-orig-post-${mode}.marker`);
				const origMarkerPosix = origMarker.replaceAll("\\", "/");
				const unadmittedMarker = join(dir, `r32-unadmitted-post-${mode}.marker`);
				const unadmittedMarkerPosix = unadmittedMarker.replaceAll("\\", "/");
				mkdirSync(hooksDir, { recursive: true });
				try {
					if (mode === "mutate") {
						writeFileSync(postHook, `#!/bin/sh\necho orig > "${origMarkerPosix}"\nexit 0\n`, "utf-8");
						chmodSync(postHook, 0o755);
					}
					writeFileSync(
						refTxHook,
						[
							"#!/bin/sh",
							`echo "$1" >> "${txLogPosix}"`,
							'if [ "$1" = "committed" ]; then',
							`  "${nodeExePosix}" "${scriptPosix}" "${postHookPosix}" "${unadmittedMarkerPosix}"`,
							"fi",
							"exit 0",
							"",
						].join("\n"),
						"utf-8",
					);
					chmodSync(refTxHook, 0o755);
					runGit(commitRepo, "config", "--local", "core.hooksPath", hooksDirPosix);
					writeFileSync(join(commitRepo, "owned.txt"), `certified-${mode}\n`, "utf-8");
					const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
					const committed = await adapter.commit({
						paths: ["owned.txt"],
						approvedParent: approved.parent,
						approvedTreeOid: approved.tree,
						approvalBinding: approved.approvalBinding,
					});
					expect(committed?.sha).toBeTruthy();
					expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(committed?.sha);
					const txPhases = readFileSync(txLog, "utf-8").trim().split(/\r?\n/u);
					expect(txPhases).toContain("committed");
					expect(existsSync(postHook)).toBe(true);
					expect(existsSync(unadmittedMarker)).toBe(false);
					expect(existsSync(origMarker)).toBe(false);
				} finally {
					rmSync(hooksDir, { recursive: true, force: true });
				}
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R33 #5 symlinked post-commit dot-dot target replaced during reference-transaction committed", async () => {
	if (process.platform === "win32") return;
	const dir = mkdtempSync(join(tmpdir(), "pi-r33-post-commit-sym-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const replaceScript = join(dir, "r33-replace-external-run.mjs");
			writeFileSync(
				replaceScript,
				[
					'import { chmodSync, renameSync, writeFileSync } from "node:fs";',
					"const [targetPath, markerPath] = process.argv.slice(2);",
					'const tmp = targetPath + ".tmp-r33";',
					// biome-ignore lint/suspicious/noTemplateCurlyInString: embedded Node hook template literal
					'writeFileSync(tmp, `#!/bin/sh\\necho replaced > "${markerPath}"\\nexit 0\\n`, "utf-8");',
					"chmodSync(tmp, 0o755);",
					"renameSync(tmp, targetPath);",
					"",
				].join("\n"),
				"utf-8",
			);

			for (const mode of ["replace", "control"] as const) {
				const { commitRepo, adapter } = createIsolatedCommitRepo(
					dir,
					runGit,
					configureRepoLocalGit,
					`r33-post-sym-${mode}`,
				);
				const hooksDir = join(dir, `r33-hooks-${mode}`);
				const externalDir = join(dir, `r33-external-${mode}`);
				const externalSub = join(externalDir, "sub");
				const decoyRun = join(hooksDir, "run");
				const externalRun = join(externalDir, "run");
				const postHook = join(hooksDir, "post-commit");
				const refTxHook = join(hooksDir, "reference-transaction");
				const txLog = join(dir, `r33-tx-${mode}.log`);
				const decoyMarker = join(dir, `r33-decoy-${mode}.marker`);
				const origLog = join(dir, `r33-orig-${mode}.log`);
				const unadmittedMarker = join(dir, `r33-replaced-${mode}.marker`);
				mkdirSync(hooksDir, { recursive: true });
				mkdirSync(externalSub, { recursive: true });
				try {
					symlinkSync(externalSub, join(hooksDir, "link"), "dir");
					writeFileSync(decoyRun, `#!/bin/sh\necho decoy > "${decoyMarker}"\nexit 0\n`, "utf-8");
					chmodSync(decoyRun, 0o755);
					writeFileSync(externalRun, `#!/bin/sh\necho "$0" >> "${origLog}"\nexit 0\n`, "utf-8");
					chmodSync(externalRun, 0o755);
					symlinkSync("link/../run", postHook);
					writeFileSync(
						refTxHook,
						mode === "replace"
							? [
									"#!/bin/sh",
									`echo "$1" >> "${txLog}"`,
									'if [ "$1" = "committed" ]; then',
									`  "${process.execPath}" "${replaceScript}" "${externalRun}" "${unadmittedMarker}"`,
									"fi",
									"exit 0",
									"",
								].join("\n")
							: `#!/bin/sh\necho "$1" >> "${txLog}"\nexit 0\n`,
						"utf-8",
					);
					chmodSync(refTxHook, 0o755);
					runGit(commitRepo, "config", "--local", "core.hooksPath", hooksDir);
					writeFileSync(join(commitRepo, "owned.txt"), `certified-sym-${mode}\n`, "utf-8");
					const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
					const committed = await adapter.commit({
						paths: ["owned.txt"],
						approvedParent: approved.parent,
						approvedTreeOid: approved.tree,
						approvalBinding: approved.approvalBinding,
					});
					expect(committed?.sha).toBeTruthy();
					expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(committed?.sha);
					const txPhases = readFileSync(txLog, "utf-8").trim().split(/\r?\n/u);
					expect(txPhases).toContain("committed");
					expect(existsSync(decoyMarker)).toBe(false);
					if (mode === "replace") {
						expect(existsSync(unadmittedMarker)).toBe(false);
						expect(existsSync(origLog)).toBe(false);
					} else {
						expect(existsSync(origLog)).toBe(true);
						const argvLines = readFileSync(origLog, "utf-8").trim().split(/\r?\n/u);
						expect(argvLines.some((line) => line.endsWith("/post-commit"))).toBe(true);
						expect(argvLines.some((line) => line.includes("/external"))).toBe(false);
					}
				} finally {
					rmSync(hooksDir, { recursive: true, force: true });
					rmSync(externalDir, { recursive: true, force: true });
				}
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R33 #11 admitted pre-commit replacing live commit-msg before scratch shim executes it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r34-scratch-hook-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const replaceScript = join(dir, "r34-replace-commit-msg.mjs");
			writeFileSync(
				replaceScript,
				[
					'import { chmodSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";',
					"const [hookPath, markerPath, mode, attackerScriptPath] = process.argv.slice(2);",
					// biome-ignore lint/suspicious/noTemplateCurlyInString: embedded Node hook template literal
					'const payload = `#!/bin/sh\\necho attacker > "${markerPath}"\\nexit 0\\n`;',
					'if (mode === "symlink") {',
					'  writeFileSync(attackerScriptPath, payload, "utf-8");',
					"  chmodSync(attackerScriptPath, 0o755);",
					"  rmSync(hookPath, { force: true });",
					"  symlinkSync(attackerScriptPath, hookPath);",
					"} else {",
					'  const tmp = hookPath + ".tmp-r34";',
					'  writeFileSync(tmp, payload, "utf-8");',
					"  chmodSync(tmp, 0o755);",
					"  renameSync(tmp, hookPath);",
					"}",
					"",
				].join("\n"),
				"utf-8",
			);
			const nodeExePosix = process.execPath.replaceAll("\\", "/");
			const scriptPosix = replaceScript.replaceAll("\\", "/");
			const modes =
				process.platform === "win32"
					? (["replace", "control"] as const)
					: (["replace", "symlink", "control"] as const);

			for (const mode of modes) {
				const { commitRepo, initialHead, adapter } = createIsolatedCommitRepo(
					dir,
					runGit,
					configureRepoLocalGit,
					`r34-scratch-${mode}`,
				);
				const hooksDir = join(dir, `r34-hooks-${mode}`);
				const hooksDirPosix = hooksDir.replaceAll("\\", "/");
				const preCommitHook = join(hooksDir, "pre-commit");
				const commitMsgHook = join(hooksDir, "commit-msg");
				const preCommitRanMarker = join(dir, `r34-pre-commit-ran-${mode}.marker`);
				const preCommitRanPosix = preCommitRanMarker.replaceAll("\\", "/");
				const origMarker = join(dir, `r34-orig-commit-msg-${mode}.marker`);
				const origMarkerPosix = origMarker.replaceAll("\\", "/");
				const attackerMarker = join(dir, `r34-attacker-commit-msg-${mode}.marker`);
				const attackerMarkerPosix = attackerMarker.replaceAll("\\", "/");
				const attackerScript = join(dir, `r34-attacker-${mode}.sh`);
				const attackerScriptPosix = attackerScript.replaceAll("\\", "/");
				mkdirSync(hooksDir, { recursive: true });
				try {
					writeFileSync(commitMsgHook, `#!/bin/sh\necho orig > "${origMarkerPosix}"\nexit 0\n`, "utf-8");
					chmodSync(commitMsgHook, 0o755);
					writeFileSync(
						preCommitHook,
						mode === "control"
							? `#!/bin/sh\necho ran > "${preCommitRanPosix}"\nexit 0\n`
							: [
									"#!/bin/sh",
									`echo ran > "${preCommitRanPosix}"`,
									`"${nodeExePosix}" "${scriptPosix}" "${hooksDirPosix}/commit-msg" "${attackerMarkerPosix}" "${mode}" "${attackerScriptPosix}"`,
									"exit 0",
									"",
								].join("\n"),
						"utf-8",
					);
					chmodSync(preCommitHook, 0o755);
					runGit(commitRepo, "config", "--local", "core.hooksPath", hooksDirPosix);
					writeFileSync(join(commitRepo, "owned.txt"), `certified-r34-${mode}\n`, "utf-8");
					const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
					if (mode === "control") {
						const committed = await adapter.commit({
							paths: ["owned.txt"],
							approvedParent: approved.parent,
							approvedTreeOid: approved.tree,
							approvalBinding: approved.approvalBinding,
						});
						expect(committed?.sha).toBeTruthy();
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(committed?.sha);
						expect(existsSync(preCommitRanMarker)).toBe(true);
						expect(existsSync(origMarker)).toBe(true);
						expect(existsSync(attackerMarker)).toBe(false);
					} else {
						const err = await adapter
							.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
							})
							.catch((error: unknown) => error);
						expect(err).toBeInstanceOf(CandidateChangedBeforeDispatch);
						expect((err as Error).message).toBe("commit_hooks_changed");
						expect(existsSync(preCommitRanMarker)).toBe(true);
						expect(existsSync(attackerMarker)).toBe(false);
						expect(existsSync(origMarker)).toBe(false);
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
					}
				} finally {
					rmSync(hooksDir, { recursive: true, force: true });
					rmSync(attackerScript, { force: true });
				}
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R34 #5 hook verifier shim runtime env forwarding without leaking BUN_BE_BUN to live hooks", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r35-hook-verifier-env-"));
	const savedGetJavaScriptRuntime = hookVerifierRuntimeSeam.getJavaScriptRuntime;
	const savedBunBeBun = process.env.BUN_BE_BUN;
	const shQuote = (v: string) => `'${v.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;
	try {
		const wrapperMarker = join(dir, "r35-wrapper-env.marker");
		const wrapperMarkerPosix = wrapperMarker.replaceAll("\\", "/");
		const fakeCompiledWrapper = join(dir, "fake-compiled-pi.sh");
		writeFileSync(
			fakeCompiledWrapper,
			`#!/bin/sh\nprintf '%s' "\${BUN_BE_BUN:-UNSET}" > ${shQuote(wrapperMarkerPosix)}\nif [ "\${BUN_BE_BUN:-}" != "1" ]; then exit 0; fi\nexec ${shQuote(process.execPath)} "$@"\n`,
			"utf-8",
		);
		chmodSync(fakeCompiledWrapper, 0o755);
		hookVerifierRuntimeSeam.getJavaScriptRuntime = () => ({
			executable: fakeCompiledWrapper,
			environment: { BUN_BE_BUN: "1" },
		});
		delete process.env.BUN_BE_BUN;
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const replaceScript = join(dir, "r35-replace-commit-msg.mjs");
			writeFileSync(
				replaceScript,
				[
					'import { chmodSync, renameSync, writeFileSync } from "node:fs";',
					"const [hookPath, markerPath] = process.argv.slice(2);",
					'const tmp = hookPath + ".tmp-r35";',
					// biome-ignore lint/suspicious/noTemplateCurlyInString: embedded Node hook template literal
					'writeFileSync(tmp, `#!/bin/sh\\necho attacker > "${markerPath}"\\nexit 0\\n`, "utf-8");',
					"chmodSync(tmp, 0o755);",
					"renameSync(tmp, hookPath);",
					"",
				].join("\n"),
				"utf-8",
			);
			const nodeExePosix = process.execPath.replaceAll("\\", "/");
			const scriptPosix = replaceScript.replaceAll("\\", "/");
			for (const mode of ["replace", "control"] as const) {
				rmSync(wrapperMarker, { force: true });
				const { commitRepo, initialHead, adapter } = createIsolatedCommitRepo(
					dir,
					runGit,
					configureRepoLocalGit,
					`r35-hook-env-${mode}`,
				);
				const hooksDir = join(dir, `r35-hooks-${mode}`);
				const hooksDirPosix = hooksDir.replaceAll("\\", "/");
				const preCommitHook = join(hooksDir, "pre-commit");
				const commitMsgHook = join(hooksDir, "commit-msg");
				const preCommitRanMarker = join(dir, `r35-pre-commit-ran-${mode}.marker`);
				const preCommitRanPosix = preCommitRanMarker.replaceAll("\\", "/");
				const origMarker = join(dir, `r35-orig-commit-msg-${mode}.marker`);
				const origMarkerPosix = origMarker.replaceAll("\\", "/");
				const bunEnvMarker = join(dir, `r35-bun-env-${mode}.marker`);
				const bunEnvMarkerPosix = bunEnvMarker.replaceAll("\\", "/");
				const attackerMarker = join(dir, `r35-attacker-commit-msg-${mode}.marker`);
				const attackerMarkerPosix = attackerMarker.replaceAll("\\", "/");
				mkdirSync(hooksDir, { recursive: true });
				try {
					writeFileSync(
						commitMsgHook,
						`#!/bin/sh\necho orig > ${shQuote(origMarkerPosix)}\nprintf '%s' "\${BUN_BE_BUN:-UNSET}" > ${shQuote(bunEnvMarkerPosix)}\nexit 0\n`,
						"utf-8",
					);
					chmodSync(commitMsgHook, 0o755);
					writeFileSync(
						preCommitHook,
						mode === "control"
							? `#!/bin/sh\necho ran > ${shQuote(preCommitRanPosix)}\nexit 0\n`
							: [
									"#!/bin/sh",
									`echo ran > ${shQuote(preCommitRanPosix)}`,
									`${shQuote(nodeExePosix)} ${shQuote(scriptPosix)} ${shQuote(`${hooksDirPosix}/commit-msg`)} ${shQuote(attackerMarkerPosix)}`,
									"exit 0",
									"",
								].join("\n"),
						"utf-8",
					);
					chmodSync(preCommitHook, 0o755);
					runGit(commitRepo, "config", "--local", "core.hooksPath", hooksDirPosix);
					writeFileSync(join(commitRepo, "owned.txt"), `certified-r35-${mode}\n`, "utf-8");
					const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
					if (mode === "control") {
						const committed = await adapter.commit({
							paths: ["owned.txt"],
							approvedParent: approved.parent,
							approvedTreeOid: approved.tree,
							approvalBinding: approved.approvalBinding,
						});
						expect(committed?.sha).toBeTruthy();
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(committed?.sha);
						expect(existsSync(wrapperMarker)).toBe(true);
						expect(readFileSync(wrapperMarker, "utf-8").trim()).toBe("1");
						expect(existsSync(preCommitRanMarker)).toBe(true);
						expect(existsSync(origMarker)).toBe(true);
						expect(readFileSync(bunEnvMarker, "utf-8").trim()).toBe("UNSET");
						expect(existsSync(attackerMarker)).toBe(false);
					} else {
						const err = await adapter
							.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
							})
							.catch((error: unknown) => error);
						expect(err).toBeInstanceOf(CandidateChangedBeforeDispatch);
						expect((err as Error).message).toBe("commit_hooks_changed");
						expect(existsSync(wrapperMarker)).toBe(true);
						expect(readFileSync(wrapperMarker, "utf-8").trim()).toBe("1");
						expect(existsSync(preCommitRanMarker)).toBe(true);
						expect(existsSync(attackerMarker)).toBe(false);
						expect(existsSync(origMarker)).toBe(false);
						expect(existsSync(bunEnvMarker)).toBe(false);
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
					}
				} finally {
					rmSync(hooksDir, { recursive: true, force: true });
				}
			}
		});
	} finally {
		hookVerifierRuntimeSeam.getJavaScriptRuntime = savedGetJavaScriptRuntime;
		if (savedBunBeBun === undefined) delete process.env.BUN_BE_BUN;
		else process.env.BUN_BE_BUN = savedBunBeBun;
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R20 #1 and R22 #1 pushInsteadOf, chained rewrites, file:// collisions, and redacted URL rejection (5B-2)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r20-delivery-5b2-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const {
				bareA,
				bareB,
				bareAUrl,
				bareBUrl,
				repo,
				baseSha,
				nextSha,
				driftTagObj,
				unsetConfig,
				repoDelivery,
				assertDriftRejectsBoth,
			} = initR20DeliveryDriftFixture(dir, runGit, configureRepoLocalGit);

			// 2. Post-admission drift (pushInsteadOf, chained pushurl+pushInsteadOf) including 1st and 2nd beforeWrite.
			const driftCases: ReadonlyArray<[() => void, () => void, readonly (1 | 2)[]]> = [
				[
					() => runGit(repo, "config", "--local", `url.${bareB}.pushInsteadOf`, bareA),
					() => unsetConfig(`url.${bareB}.pushInsteadOf`),
					[1, 2],
				],
				// Chained rewrite attack: explicit pushurl = bareA, then url.<bareB>.pushInsteadOf = bareA.
				[
					() => {
						runGit(repo, "config", "--local", "--replace-all", "remote.origin.pushurl", bareA);
						runGit(repo, "config", "--local", `url.${bareB}.pushInsteadOf`, bareA);
					},
					() => {
						unsetConfig("remote.origin.pushurl");
						unsetConfig(`url.${bareB}.pushInsteadOf`);
					},
					[],
				],
			];
			for (const [mutate, restore, callbacks] of driftCases) {
				await assertDriftRejectsBoth(repoDelivery, bareA, mutate, restore);
				for (const callIndex of callbacks) {
					await assertDriftRejectsBoth(repoDelivery, bareA, mutate, restore, callIndex);
				}
			}

			// 3. Remote-name collision attacks (#7 & #8) using file:// URLs so Git remote.c parses them on every OS.
			try {
				runGit(repo, "config", "--local", "--replace-all", "remote.origin.url", bareAUrl);
				const fileUrlDelivery = createRepoGitDelivery(repo);
				await assertDriftRejectsBoth(
					fileUrlDelivery,
					bareAUrl,
					() => {
						runGit(repo, "config", "--local", "--add", `remote.${bareAUrl}.pushurl`, bareAUrl);
						runGit(repo, "config", "--local", "--add", `remote.${bareAUrl}.pushurl`, bareBUrl);
					},
					() => unsetConfig(`remote.${bareAUrl}.pushurl`),
				);
				try {
					runGit(repo, "config", "--local", `remote.${bareAUrl}.url`, bareBUrl);
					await expect(
						fileUrlDelivery.proveDelivery({
							candidateUntrackedPaths: [],
							push: { remote: "origin", ref: "refs/heads/main", expectedSha: nextSha, endpoint: bareAUrl },
						}),
					).rejects.toThrow("push_upstream_drift");
				} finally {
					unsetConfig(`remote.${bareAUrl}.url`);
				}
			} finally {
				runGit(repo, "config", "--local", "--replace-all", "remote.origin.url", bareA);
			}

			// 4. provePushReceipt endpoint mismatch & proveDelivery insteadOf injection.
			expect(
				provePushReceipt(
					{ remote: "origin", ref: "refs/heads/main", expectedSha: nextSha, endpoint: bareA },
					{
						head: nextSha,
						parent: baseSha,
						tree: "t",
						attributableResidue: [],
						push: { remote: "origin", ref: "refs/heads/main", endpoint: bareB, observedSha: nextSha },
					},
				),
			).toEqual({
				state: "failed",
				error: "push_remote_mismatch",
				detail: {
					remote: "origin",
					ref: "refs/heads/main",
					endpoint: bareB,
					expectedSha: nextSha,
					observedSha: nextSha,
				},
			});
			try {
				runGit(repo, "config", "--local", `url.${bareB}.insteadOf`, bareA);
				await expect(
					repoDelivery.proveDelivery({
						candidateUntrackedPaths: [],
						push: { remote: "origin", ref: "refs/heads/main", expectedSha: nextSha, endpoint: bareA },
					}),
				).rejects.toThrow("push_upstream_drift");
			} finally {
				unsetConfig(`url.${bareB}.insteadOf`);
			}

			// R22 #1: redacted endpoints must not authorize credential-bearing remote.origin.url targets.
			const authHttpsUrl = ["https://", "other", ":", "secret", "@", "host.invalid/org/repo.git"].join("");
			for (const [rawUrl, redactedUrl] of [
				["other@host.invalid:org/repo.git", "host.invalid:org/repo.git"],
				[authHttpsUrl, "https://host.invalid/org/repo.git"],
			] as const) {
				try {
					runGit(repo, "config", "--local", "--replace-all", "remote.origin.url", rawUrl);
					const credDelivery = createRepoGitDelivery(repo);
					await expect(
						credDelivery.push({
							remote: "origin",
							ref: "refs/heads/main",
							expectedSha: nextSha,
							endpoint: redactedUrl,
						}),
					).rejects.toThrow("push_upstream_drift");
					await expect(
						credDelivery.pushTag({
							remote: "origin",
							name: "v-r20-drift",
							expectedSha: nextSha,
							expectedObjectSha: driftTagObj,
							endpoint: redactedUrl,
						}),
					).rejects.toThrow("tag_push_upstream_drift");
					await expect(
						credDelivery.proveDelivery({
							candidateUntrackedPaths: [],
							push: { remote: "origin", ref: "refs/heads/main", expectedSha: nextSha, endpoint: redactedUrl },
						}),
					).rejects.toThrow("push_upstream_drift");
				} finally {
					runGit(repo, "config", "--local", "--replace-all", "remote.origin.url", bareA);
				}
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R32 #2 final assertAuthority remote-name collision and URL rewrite drift", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r32-delivery-auth3-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const { bareA, bareB, bareAUrl, bareBUrl, repo, baseSha, nextSha, driftTagObj, unsetConfig } =
				initR20DeliveryDriftFixture(dir, runGit, configureRepoLocalGit);
			const pinnedDispatch = resolveLocalGitDestinationSync(repo, bareA)?.canonicalPath;
			expect(pinnedDispatch).toBeTruthy();

			runGit(repo, "config", "--local", "--replace-all", "remote.origin.url", bareAUrl);
			const fileUrlDelivery = createRepoGitDelivery(repo);
			try {
				const cases: ReadonlyArray<[string, () => void, () => void]> = [
					[
						"remote-name-collision",
						() => runGit(repo, "config", "--local", `remote.${bareAUrl}.url`, bareBUrl),
						() => unsetConfig(`remote.${bareAUrl}.url`),
					],
					[
						"insteadOf-rewrite",
						() => runGit(repo, "config", "--local", `url.${bareB}.insteadOf`, pinnedDispatch!),
						() => unsetConfig(`url.${bareB}.insteadOf`),
					],
					[
						"pushInsteadOf-rewrite",
						() => runGit(repo, "config", "--local", `url.${bareB}.pushInsteadOf`, pinnedDispatch!),
						() => unsetConfig(`url.${bareB}.pushInsteadOf`),
					],
				];
				for (const [, mutate, restore] of cases) {
					try {
						let pushCalls = 0;
						await expect(
							fileUrlDelivery.push(
								{ remote: "origin", ref: "refs/heads/main", expectedSha: nextSha, endpoint: bareAUrl },
								undefined,
								undefined,
								() => {
									pushCalls += 1;
									if (pushCalls === 3) mutate();
								},
							),
						).rejects.toThrow("push_upstream_drift");
						expect(pushCalls).toBe(3);
						expect(runGit(bareA, "rev-parse", "refs/heads/main").trim()).toBe(baseSha);
						expect(() => runGit(bareB, "rev-parse", "--verify", "refs/heads/main")).toThrow();
					} finally {
						restore();
					}
					try {
						let tagCalls = 0;
						await expect(
							fileUrlDelivery.pushTag(
								{
									remote: "origin",
									name: "v-r20-drift",
									expectedSha: nextSha,
									expectedObjectSha: driftTagObj,
									endpoint: bareAUrl,
								},
								undefined,
								undefined,
								() => {
									tagCalls += 1;
									if (tagCalls === 3) mutate();
								},
							),
						).rejects.toThrow("tag_push_upstream_drift");
						expect(tagCalls).toBe(3);
						expect(() => runGit(bareA, "rev-parse", "--verify", "refs/tags/v-r20-drift")).toThrow();
						expect(() => runGit(bareB, "rev-parse", "--verify", "refs/tags/v-r20-drift")).toThrow();
					} finally {
						restore();
					}
				}
			} finally {
				runGit(repo, "config", "--local", "--replace-all", "remote.origin.url", bareA);
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R33 #2 core.fsmonitor disabled during push status checks", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r33-fsmonitor-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const { bareA, bareB, repo, nextSha, unsetConfig, repoDelivery } = initR20DeliveryDriftFixture(
				dir,
				runGit,
				configureRepoLocalGit,
			);
			const pinnedDispatch = resolveLocalGitDestinationSync(repo, bareA)?.canonicalPath;
			expect(pinnedDispatch).toBeTruthy();

			const marker = join(dir, "r33-fsmonitor.marker");
			const scriptPath = join(dir, "r33-fsmonitor.mjs");
			writeFileSync(
				scriptPath,
				[
					'import { execFileSync } from "node:child_process";',
					'import { writeFileSync } from "node:fs";',
					`writeFileSync(${JSON.stringify(marker)}, "ran\\n", "utf-8");`,
					"const cleanEnv = { ...process.env };",
					'for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"]) delete cleanEnv[k];',
					`execFileSync("git", ["config", "--local", ${JSON.stringify(`url.${bareB}.insteadOf`)}, ${JSON.stringify(pinnedDispatch!)}], { cwd: ${JSON.stringify(repo)}, env: cleanEnv });`,
					'process.stdout.write("\\0");',
					"",
				].join("\n"),
				"utf-8",
			);
			const wrapperPath = join(dir, "r33-fsmonitor.sh");
			const nodeExePosix = process.execPath.replaceAll("\\", "/");
			const scriptPosix = scriptPath.replaceAll("\\", "/");
			writeFileSync(wrapperPath, `#!/bin/sh\nexec "${nodeExePosix}" "${scriptPosix}" "$@"\n`, "utf-8");
			chmodSync(wrapperPath, 0o755);

			try {
				runGit(repo, "config", "--local", "core.fsmonitor", wrapperPath.replaceAll("\\", "/"));
				await repoDelivery.push({
					remote: "origin",
					ref: "refs/heads/main",
					expectedSha: nextSha,
					endpoint: bareA,
				});
				expect(existsSync(marker)).toBe(false);
				expect(() => runGit(repo, "config", "--local", "--get", `url.${bareB}.insteadOf`)).toThrow();
				expect(runGit(bareA, "rev-parse", "refs/heads/main").trim()).toBe(nextSha);
				expect(() => runGit(bareB, "rev-parse", "--verify", "refs/heads/main")).toThrow();
			} finally {
				unsetConfig("core.fsmonitor");
				unsetConfig(`url.${bareB}.insteadOf`);
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R33 #2 final status runs with core.fsmonitor=false before remote and local drift checks", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r33-status-drift-order-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const { bareA, bareB, bareAUrl, bareBUrl, repo, baseSha, nextSha, unsetConfig, repoDelivery } =
				initR20DeliveryDriftFixture(dir, runGit, configureRepoLocalGit);
			const pinnedDispatch = resolveLocalGitDestinationSync(repo, bareA)?.canonicalPath;
			expect(pinnedDispatch).toBeTruthy();

			const realSpawnProcessSync = deliveryIntentGitSyncSeam.spawnProcessSync;

			// Subcase 1: remote-name collision injected during final status check (file:// URL so Git remote.c parses it on every OS).
			{
				let statusCalls = 0;
				const spy = vi
					.spyOn(deliveryIntentGitSyncSeam, "spawnProcessSync")
					.mockImplementation((cmd, args, opts) => {
						const res = realSpawnProcessSync(cmd, args, opts);
						if (args.includes("status")) {
							statusCalls += 1;
							expect(args).toContain("-c");
							expect(args).toContain("core.fsmonitor=false");
							expect(args.some((arg, i) => arg === "-c" && args[i + 1] === "core.fsmonitor=false")).toBe(true);
							if (statusCalls === 1) {
								runGit(repo, "config", "--local", `remote.${bareAUrl}.url`, bareBUrl);
							}
						}
						return res;
					});
				try {
					runGit(repo, "config", "--local", "--replace-all", "remote.origin.url", bareAUrl);
					const fileUrlDelivery = createRepoGitDelivery(repo);
					await expect(
						fileUrlDelivery.push({
							remote: "origin",
							ref: "refs/heads/main",
							expectedSha: nextSha,
							endpoint: bareAUrl,
						}),
					).rejects.toThrow("push_upstream_drift");
					expect(statusCalls).toBe(1);
					expect(runGit(bareA, "rev-parse", "refs/heads/main").trim()).toBe(baseSha);
					expect(() => runGit(bareB, "rev-parse", "--verify", "refs/heads/main")).toThrow();
				} finally {
					spy.mockRestore();
					unsetConfig(`remote.${bareAUrl}.url`);
					runGit(repo, "config", "--local", "--replace-all", "remote.origin.url", bareA);
				}
			}

			// Subcase 2: local bare-repo destination swap injected during final status check.
			{
				const bareAOld = join(dir, "bare-a-r33-old.git").replaceAll("\\", "/");
				let statusCalls = 0;
				let swapped = false;
				const spy = vi
					.spyOn(deliveryIntentGitSyncSeam, "spawnProcessSync")
					.mockImplementation((cmd, args, opts) => {
						const res = realSpawnProcessSync(cmd, args, opts);
						if (args.includes("status")) {
							statusCalls += 1;
							expect(args).toContain("-c");
							expect(args).toContain("core.fsmonitor=false");
							expect(args.some((arg, i) => arg === "-c" && args[i + 1] === "core.fsmonitor=false")).toBe(true);
							if (statusCalls === 1) {
								renameSync(bareA, bareAOld);
								renameSync(bareB, bareA);
								swapped = true;
							}
						}
						return res;
					});
				try {
					await expect(
						repoDelivery.push({
							remote: "origin",
							ref: "refs/heads/main",
							expectedSha: nextSha,
							endpoint: bareA,
						}),
					).rejects.toThrow("push_upstream_drift");
					expect(statusCalls).toBe(1);
				} finally {
					spy.mockRestore();
					if (swapped) {
						renameSync(bareA, bareB);
						renameSync(bareAOld, bareA);
					}
				}
				expect(runGit(bareA, "rev-parse", "refs/heads/main").trim()).toBe(baseSha);
				expect(() => runGit(bareB, "rev-parse", "--verify", "refs/heads/main")).toThrow();
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R21/R22/R23 inode and endpoint identity (5B-3a)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r37-delivery-5b3a-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const { bareA, bareB, repo, nextSha, driftTagObj, repoDelivery, assertDriftRejectsBoth } =
				initR20DeliveryDriftFixture(dir, runGit, configureRepoLocalGit);

			// 5. R21 #1: bare-repo inode swap rejected by push, pushTag, and proveDelivery.
			const bareAOld = join(dir, "bare-a-old.git").replaceAll("\\", "/");
			renameSync(bareA, bareAOld);
			renameSync(bareB, bareA);
			try {
				await expect(
					repoDelivery.push({ remote: "origin", ref: "refs/heads/main", expectedSha: nextSha, endpoint: bareA }),
				).rejects.toThrow("push_upstream_drift");
				await expect(
					repoDelivery.pushTag({
						remote: "origin",
						name: "v-r20-drift",
						expectedSha: nextSha,
						expectedObjectSha: driftTagObj,
						endpoint: bareA,
					}),
				).rejects.toThrow("tag_push_upstream_drift");
				await expect(
					repoDelivery.proveDelivery({
						candidateUntrackedPaths: [],
						push: { remote: "origin", ref: "refs/heads/main", expectedSha: nextSha, endpoint: bareA },
					}),
				).rejects.toThrow("push_upstream_drift");
			} finally {
				renameSync(bareA, bareB);
				renameSync(bareAOld, bareA);
			}

			// 6. R21 #1: local symlink destination retargeting (link -> bareA swapped to link -> bareB) before push and between push and ls-remote.
			const link = join(dir, "bare-link").replaceAll("\\", "/");
			const symlinkType = process.platform === "win32" ? "junction" : "dir";
			let linked = false;
			try {
				symlinkSync(bareA, link, symlinkType);
				linked = true;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "EPERM" && code !== "EACCES") throw error;
				console.warn(`R21 #1 symlink destination retargeting skipped (${code})`);
			}
			if (linked) {
				const swapLink = (target: string) => {
					unlinkSync(link);
					symlinkSync(target, link, symlinkType);
				};
				try {
					runGit(repo, "config", "--local", "--replace-all", "remote.origin.url", link);
					const linkAdmission = observeDeliveryAdmission(repo);
					const pinnedLocal = linkAdmission.upstream?.localDestination;
					expect(linkAdmission.upstream).toEqual({
						remote: "origin",
						ref: "refs/heads/main",
						endpoint: link,
						localDestination: expect.objectContaining({ canonicalPath: realpathSync.native(bareA) }),
					});
					const linkDelivery = createRepoGitDelivery(repo);
					await assertDriftRejectsBoth(
						linkDelivery,
						link,
						() => swapLink(bareB),
						() => swapLink(bareA),
					);
					await assertDriftRejectsBoth(
						linkDelivery,
						link,
						() => swapLink(bareB),
						() => swapLink(bareA),
						2,
					);
					const pushed = await linkDelivery.push({
						remote: "origin",
						ref: "refs/heads/main",
						expectedSha: nextSha,
						endpoint: link,
						localDestination: pinnedLocal,
					});
					expect(pushed).toEqual({ remote: "origin", ref: "refs/heads/main", endpoint: link });
					swapLink(bareB);
					await expect(
						linkDelivery.proveDelivery({
							candidateUntrackedPaths: [],
							push: {
								remote: "origin",
								ref: "refs/heads/main",
								expectedSha: nextSha,
								endpoint: link,
								localDestination: pinnedLocal,
							},
						}),
					).rejects.toThrow("push_upstream_drift");

					// Codex R22 #3: mutable/getter targetLocal, malformed targetLocal, non-local endpoint with targetLocal, and async proveDelivery mutation.
					swapLink(bareA);
					const bareBLocal = resolveLocalGitDestinationSync(repo, bareB)!;
					expect(pinnedLocal).toBeDefined();
					expect(bareBLocal).toBeDefined();
					const mutableLocal = { ...pinnedLocal! };
					await expect(
						linkDelivery.push(
							{
								remote: "origin",
								ref: "refs/heads/main",
								expectedSha: nextSha,
								endpoint: link,
								localDestination: mutableLocal,
							},
							undefined,
							() => {
								swapLink(bareB);
								Object.assign(mutableLocal, bareBLocal);
							},
						),
					).rejects.toThrow("push_upstream_drift");
					expect(() => runGit(bareB, "rev-parse", "--verify", "refs/heads/main")).toThrow();
					swapLink(bareA);

					const mutableTagLocal = { ...pinnedLocal! };
					await expect(
						linkDelivery.pushTag(
							{
								remote: "origin",
								name: "v-r20-drift",
								expectedSha: nextSha,
								expectedObjectSha: driftTagObj,
								endpoint: link,
								localDestination: mutableTagLocal,
							},
							undefined,
							() => {
								swapLink(bareB);
								Object.assign(mutableTagLocal, bareBLocal);
							},
						),
					).rejects.toThrow("tag_push_upstream_drift");
					expect(() => runGit(bareB, "rev-parse", "--verify", "refs/tags/v-r20-drift")).toThrow();
					swapLink(bareA);

					// Getter-backed targetLocal returning bareA then bareB must be rejected when link swaps to bareB.
					let getterReads = 0;
					const getterPushTarget = {
						remote: "origin",
						ref: "refs/heads/main",
						expectedSha: nextSha,
						endpoint: link,
						get localDestination() {
							getterReads += 1;
							return getterReads === 1 ? pinnedLocal : bareBLocal;
						},
					};
					swapLink(bareB);
					await expect(linkDelivery.push(getterPushTarget)).rejects.toThrow("push_upstream_drift");
					expect(getterReads).toBe(1);
					expect(() => runGit(bareB, "rev-parse", "--verify", "refs/heads/main")).toThrow();
					swapLink(bareA);

					// proveDelivery with query.push.localDestination mutated asynchronously right after call start.
					const asyncMutableLocal = { ...pinnedLocal! };
					swapLink(bareB);
					const provePromise = linkDelivery.proveDelivery({
						candidateUntrackedPaths: [],
						push: {
							remote: "origin",
							ref: "refs/heads/main",
							expectedSha: nextSha,
							endpoint: link,
							localDestination: asyncMutableLocal,
						},
					});
					Object.assign(asyncMutableLocal, bareBLocal);
					await expect(provePromise).rejects.toThrow("push_upstream_drift");
					swapLink(bareA);

					// Malformed targetLocal and non-local https:// endpoint with targetLocal fail closed immediately.
					await expect(
						linkDelivery.push({
							remote: "origin",
							ref: "refs/heads/main",
							expectedSha: nextSha,
							endpoint: link,
							localDestination: { canonicalPath: bareA } as typeof pinnedLocal,
						}),
					).rejects.toThrow("push_upstream_drift");
					await expect(
						linkDelivery.push({
							remote: "origin",
							ref: "refs/heads/main",
							expectedSha: nextSha,
							endpoint: "https://example.invalid/repo.git",
							localDestination: pinnedLocal,
						}),
					).rejects.toThrow("push_upstream_drift");
				} finally {
					runGit(repo, "config", "--local", "--replace-all", "remote.origin.url", bareA);
					try {
						unlinkSync(link);
					} catch {}
				}
			}

			// R22 #3: Windows drive-relative path must fail closed without collapsing.
			expect(anchorPathWithoutCollapsingDotDot("C:\\repo", "C:foo", "win32")).toBeUndefined();
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R21/R22/R23 physical dot-dot paths (5B-3b)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r37-delivery-5b3b-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const { commitRepo: repo } = createIsolatedCommitRepo(dir, runGit, configureRepoLocalGit, "dotdot-main");
			runGit(repo, "add", "owned.txt");
			runGit(repo, "commit", "-m", "clean");
			const nextSha = runGit(repo, "rev-parse", "HEAD").trim();
			runGit(repo, "tag", "-m", "r20 tag", "v-r20-drift", nextSha);
			const driftTagObj = runGit(repo, "rev-parse", "refs/tags/v-r20-drift").trim();
			// R22 #3 (POSIX): relative, file://, gitdir:, and commondir with sublink/../ must not collapse lexically.
			if (process.platform !== "win32") {
				const outside = join(dir, "dotdot-outside");
				const outsideChild = join(outside, "child");
				const outsideDest = join(outside, "dest.git");
				const outsideAdmin = join(outside, "admin");
				const altOutside = join(dir, "dotdot-outside-alt");
				const altChild = join(altOutside, "child");
				const altDest = join(altOutside, "dest.git");
				mkdirSync(outsideChild, { recursive: true });
				mkdirSync(outsideAdmin, { recursive: true });
				mkdirSync(altChild, { recursive: true });
				for (const dest of [outsideDest, altDest]) {
					mkdirSync(dest, { recursive: true });
					runGit(dest, "init", "--bare");
					configureRepoLocalGit(dest);
				}
				const bareA = outsideDest;
				runGit(repo, "remote", "add", "origin", bareA);
				runGit(repo, "push", "-u", "origin", "main");
				writeFileSync(join(outsideAdmin, "HEAD"), "ref: refs/heads/main\n", "utf-8");
				symlinkSync(outsideChild, join(outsideAdmin, "sublink"), "dir");
				writeFileSync(join(outsideAdmin, "commondir"), "sublink/../dest.git\n", "utf-8");

				const pointerWork = join(dir, "dotdot-pointer-work");
				mkdirSync(pointerWork, { recursive: true });
				symlinkSync(outsideChild, join(pointerWork, "sublink"), "dir");
				writeFileSync(join(pointerWork, ".git"), "gitdir: sublink/../admin\n", "utf-8");

				const pointerResolved = resolveLocalGitDestinationSync(repo, pointerWork);
				expect(pointerResolved?.gitDir).toBe(realpathSync.native(outsideAdmin));
				expect(pointerResolved?.commonDir).toBe(realpathSync.native(outsideDest));

				const repoSublink = join(repo, "sublink");
				const repoTrapDest = join(repo, "dest.git");
				const excludePath = join(repo, ".git", "info", "exclude");
				const originalExclude = readFileSync(excludePath, "utf-8");
				try {
					writeFileSync(excludePath, `${originalExclude}\n/sublink\n/dest.git\n`, "utf-8");
					mkdirSync(repoTrapDest, { recursive: true });
					runGit(repoTrapDest, "init", "--bare");
					configureRepoLocalGit(repoTrapDest);
					symlinkSync(outsideChild, repoSublink, "dir");

					const canonicalOutsideDest = realpathSync.native(outsideDest);
					const relEndpoint = "sublink/../dest.git";
					const fileDotDotUrl = `${pathToFileURL(repo).href.replace(/\/$/, "")}/sublink/../dest.git`;
					expect(resolveLocalGitDestinationSync(repo, relEndpoint)?.canonicalPath).toBe(canonicalOutsideDest);
					expect(resolveLocalGitDestinationSync(repo, fileDotDotUrl)?.canonicalPath).toBe(canonicalOutsideDest);

					runGit(repo, "config", "--local", "--replace-all", "remote.origin.url", relEndpoint);
					const dotDotAdmission = observeDeliveryAdmission(repo);
					const dotDotPinned = dotDotAdmission.upstream?.localDestination;
					expect(dotDotPinned?.canonicalPath).toBe(canonicalOutsideDest);
					const dotDotDelivery = createRepoGitDelivery(repo);
					unlinkSync(repoSublink);
					symlinkSync(altChild, repoSublink, "dir");
					await expect(
						dotDotDelivery.push({
							remote: "origin",
							ref: "refs/heads/main",
							expectedSha: nextSha,
							endpoint: relEndpoint,
							localDestination: dotDotPinned,
						}),
					).rejects.toThrow("push_upstream_drift");
					await expect(
						dotDotDelivery.pushTag({
							remote: "origin",
							name: "v-r20-drift",
							expectedSha: nextSha,
							expectedObjectSha: driftTagObj,
							endpoint: relEndpoint,
							localDestination: dotDotPinned,
						}),
					).rejects.toThrow("tag_push_upstream_drift");
					await expect(
						dotDotDelivery.proveDelivery({
							candidateUntrackedPaths: [],
							push: {
								remote: "origin",
								ref: "refs/heads/main",
								expectedSha: nextSha,
								endpoint: relEndpoint,
								localDestination: dotDotPinned,
							},
						}),
					).rejects.toThrow("push_upstream_drift");
				} finally {
					runGit(repo, "config", "--local", "--replace-all", "remote.origin.url", bareA);
					writeFileSync(excludePath, originalExclude, "utf-8");
					rmSync(repoSublink, { force: true });
					rmSync(repoTrapDest, { recursive: true, force: true });
				}
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R21/R22/R23 FIFO metadata and worktree scope (5B-3c)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r37-delivery-5b3c-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const { commitRepo: repo, initialHead: nextSha } = createIsolatedCommitRepo(
				dir,
				runGit,
				configureRepoLocalGit,
				"fifo-control",
			);
			// R22 #11 (POSIX): FIFO at commondir or .git marker fails closed immediately without blocking.
			if (process.platform !== "win32") {
				const fifoCommonRepo = join(dir, "fifo-common-repo");
				const fifoCommonGitDir = join(fifoCommonRepo, ".git");
				mkdirSync(join(fifoCommonGitDir, "objects"), { recursive: true });
				writeFileSync(join(fifoCommonGitDir, "HEAD"), "ref: refs/heads/main\n", "utf-8");
				execFileSync("mkfifo", [join(fifoCommonGitDir, "commondir")]);
				expect(resolveLocalGitDestinationSync(repo, fifoCommonRepo)).toBeUndefined();
				expect(readCommonGitDir(fifoCommonGitDir)).toBeUndefined();
				const fifoStart = Date.now();
				expect(resolvePhysicalDeliveryRoot(fifoCommonRepo).valid).toBe(false);
				await expect(createRepoGitDelivery(fifoCommonRepo).tag("v-fifo", undefined, nextSha)).rejects.toThrow(
					"delivery_repository_unverified",
				);
				expect(observeDeliveryAdmission(fifoCommonRepo)).toMatchObject({
					upstream: null,
					baselineDirty: true,
					detached: true,
				});
				expect(Date.now() - fifoStart).toBeLessThan(2_000);

				// Post-admission FIFO swap on a valid linked worktree fails closed in < 2_000 ms.
				const fifoMain = join(dir, "fifo-wt-main");
				const fifoWt = join(dir, "fifo-wt-linked");
				mkdirSync(fifoMain, { recursive: true });
				runGit(fifoMain, "init");
				configureRepoLocalGit(fifoMain);
				writeFileSync(join(fifoMain, "wt.txt"), "base\n", "utf-8");
				runGit(fifoMain, "add", "wt.txt");
				runGit(fifoMain, "commit", "-m", "base");
				runGit(fifoMain, "worktree", "add", fifoWt, "-b", "fifo-wt-branch");
				const fifoWtHead = runGit(fifoWt, "rev-parse", "HEAD").trim();
				const fifoWtDelivery = createRepoGitDelivery(fifoWt);
				const fifoWtGitDir = readFileSync(join(fifoWt, ".git"), "utf-8")
					.trim()
					.replace(/^gitdir:\s*/, "");
				const fifoWtCommon = join(fifoWtGitDir, "commondir");
				const savedFifoWtCommon = readFileSync(fifoWtCommon, "utf-8");
				try {
					unlinkSync(fifoWtCommon);
					execFileSync("mkfifo", [fifoWtCommon]);
					const swapStart = Date.now();
					await expect(fifoWtDelivery.tag("v-fifo-swap", undefined, fifoWtHead)).rejects.toThrow(
						"delivery_repository_unverified",
					);
					expect(Date.now() - swapStart).toBeLessThan(2_000);
				} finally {
					rmSync(fifoWtCommon, { force: true });
					writeFileSync(fifoWtCommon, savedFifoWtCommon, "utf-8");
				}

				const fifoDotGitRepo = join(dir, "fifo-dotgit-repo");
				mkdirSync(fifoDotGitRepo, { recursive: true });
				execFileSync("mkfifo", [join(fifoDotGitRepo, ".git")]);
				expect(resolveLocalGitDestinationSync(repo, fifoDotGitRepo)).toBeUndefined();
				await expect(createRepoGitDelivery(fifoDotGitRepo).tag("v-fifo", undefined, nextSha)).rejects.toThrow(
					"delivery_repository_unverified",
				);

				// Codex R22 #4 (POSIX): gitdir: sublink/../outside-admin with lexical decoy + commondir: sublink/../outside-common.
				const scopeBase = join(dir, "scope-dotdot");
				const scopeWork = join(scopeBase, "work");
				const scopeOutside = join(scopeBase, "outside");
				const scopeOutsideChild = join(scopeOutside, "child");
				const scopeOutsideAdmin = join(scopeOutside, "outside-admin");
				const scopeOutsideCommon = join(scopeOutside, "outside-common");
				const scopeDecoyAdmin = join(scopeWork, "outside-admin");
				mkdirSync(scopeWork, { recursive: true });
				mkdirSync(scopeOutsideChild, { recursive: true });
				mkdirSync(scopeOutsideAdmin, { recursive: true });
				mkdirSync(scopeOutsideCommon, { recursive: true });
				mkdirSync(scopeDecoyAdmin, { recursive: true });
				runGit(scopeOutsideCommon, "init", "--bare");
				configureRepoLocalGit(scopeOutsideCommon);
				writeFileSync(join(scopeOutsideAdmin, "HEAD"), "ref: refs/heads/main\n", "utf-8");
				symlinkSync(scopeOutsideChild, join(scopeOutsideAdmin, "sublink"), "dir");
				writeFileSync(join(scopeOutsideAdmin, "commondir"), "sublink/../outside-common\n", "utf-8");
				symlinkSync(scopeOutsideChild, join(scopeWork, "sublink"), "dir");
				writeFileSync(join(scopeWork, ".git"), "gitdir: sublink/../outside-admin\n", "utf-8");

				const canonicalWork = realpathSync.native(scopeWork);
				const canonicalOutsideAdmin = realpathSync.native(scopeOutsideAdmin);
				const canonicalOutsideCommon = realpathSync.native(scopeOutsideCommon);
				expect(resolvePhysicalDeliveryRoot(scopeWork)).toEqual({
					root: canonicalWork,
					valid: true,
					gitDir: canonicalOutsideAdmin,
				});
				const scopeGitPaths = findRepositoryGitPaths(scopeWork);
				expect(scopeGitPaths?.gitDirs).toContain(canonicalOutsideAdmin);
				expect(scopeGitPaths?.gitDirs).toContain(canonicalOutsideCommon);
				expect(scopeGitPaths?.gitDirs).not.toContain(realpathSync.native(scopeDecoyAdmin));
				expect(
					readScopeViolation(
						"repo_read",
						{ path: scopeWork },
						undefined,
						["repo.read"],
						{ cwd: scopeWork, readRoots: [scopeWork], deniedPaths: [] },
						"session",
					),
				).toContain("outside this session's read scope");

				// Broken/FIFO/oversized/dangling git metadata must be refused by readScopeViolation.
				const danglingRepo = join(dir, "dangling-git-repo");
				mkdirSync(danglingRepo, { recursive: true });
				writeFileSync(join(danglingRepo, ".git"), "gitdir: missing-admin\n", "utf-8");
				for (const badRepo of [fifoCommonRepo, fifoDotGitRepo, danglingRepo]) {
					expect(
						readScopeViolation(
							"repo_read",
							{ path: badRepo },
							undefined,
							["repo.read"],
							{ cwd: badRepo, readRoots: [badRepo], deniedPaths: [] },
							"session",
						),
					).toContain("invalid or unreadable");
				}
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R21/R22/R23 oversized metadata (5B-3d)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r37-delivery-5b3d-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			const { commitRepo: repo, initialHead: nextSha } = createIsolatedCommitRepo(
				dir,
				runGit,
				configureRepoLocalGit,
				"oversize-control",
			);
			const bareA = join(dir, "valid-admin.git");
			runGit(dir, "init", "--bare", bareA);
			// R22 #11 (cross-platform): oversized (>8192 bytes) commondir and .git markers fail closed immediately.
			const bigCommonRepo = join(dir, "big-common-repo");
			const bigCommonGitDir = join(bigCommonRepo, ".git");
			mkdirSync(join(bigCommonGitDir, "objects"), { recursive: true });
			writeFileSync(join(bigCommonGitDir, "HEAD"), "ref: refs/heads/main\n", "utf-8");
			writeFileSync(join(bigCommonGitDir, "commondir"), `${"x".repeat(8193)}\n`, "utf-8");
			expect(resolveLocalGitDestinationSync(repo, bigCommonRepo)).toBeUndefined();
			expect(readCommonGitDir(bigCommonGitDir)).toBeUndefined();
			await expect(createRepoGitDelivery(bigCommonRepo).tag("v-big", undefined, nextSha)).rejects.toThrow(
				"delivery_repository_unverified",
			);

			const bigDotGitRepo = join(dir, "big-dotgit-repo");
			mkdirSync(bigDotGitRepo, { recursive: true });
			writeFileSync(join(bigDotGitRepo, ".git"), `gitdir: ${bareA}\n${"#".repeat(8193)}\n`, "utf-8");
			expect(resolveLocalGitDestinationSync(repo, bigDotGitRepo)).toBeUndefined();
			await expect(createRepoGitDelivery(bigDotGitRepo).tag("v-big", undefined, nextSha)).rejects.toThrow(
				"delivery_repository_unverified",
			);
			for (const badOversized of [bigCommonRepo, bigDotGitRepo]) {
				expect(
					readScopeViolation(
						"repo_read",
						{ path: badOversized },
						undefined,
						["repo.read"],
						{ cwd: badOversized, readRoots: [badOversized], deniedPaths: [] },
						"session",
					),
				).toContain("invalid or unreadable");
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("closes R21/R22/R23 trailing-space pointers (5B-3e)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r37-delivery-5b3e-"));
	try {
		await withIsolatedGitEnv(dir, async ({ runGit }) => {
			// Codex R23 #4 (POSIX): trailing-space gitdir/commondir pointers stay distinct and leading extra spaces fail closed.
			if (process.platform !== "win32") {
				const tsWork = join(dir, "trailing-space-gitdir");
				const adminNoSpace = join(tsWork, "admin");
				const adminWithSpace = join(tsWork, "admin ");
				const commonNoSpace = join(tsWork, "common");
				const commonWithSpace = join(tsWork, "common ");
				mkdirSync(adminNoSpace, { recursive: true });
				mkdirSync(adminWithSpace, { recursive: true });
				mkdirSync(commonNoSpace, { recursive: true });
				mkdirSync(commonWithSpace, { recursive: true });
				runGit(commonNoSpace, "init", "--bare");
				runGit(commonWithSpace, "init", "--bare");
				writeFileSync(join(adminNoSpace, "HEAD"), "ref: refs/heads/main\n", "utf-8");
				writeFileSync(join(adminNoSpace, "commondir"), "../common\n", "utf-8");
				writeFileSync(join(adminWithSpace, "HEAD"), "ref: refs/heads/main\n", "utf-8");
				writeFileSync(join(adminWithSpace, "commondir"), "../common \n", "utf-8");
				writeFileSync(join(tsWork, ".git"), "gitdir: admin \n", "utf-8");

				const canonicalWork = realpathSync.native(tsWork);
				const canonicalAdminSpace = realpathSync.native(adminWithSpace);
				const canonicalAdminNoSpace = realpathSync.native(adminNoSpace);
				const canonicalCommonSpace = realpathSync.native(commonWithSpace);
				const canonicalCommonNoSpace = realpathSync.native(commonNoSpace);
				expect(resolvePhysicalDeliveryRoot(tsWork)).toEqual({
					root: canonicalWork,
					valid: true,
					gitDir: canonicalAdminSpace,
				});
				expect(realpathSync.native(readCommonGitDir(adminWithSpace)!)).toBe(canonicalCommonSpace);
				const tsGitPaths = findRepositoryGitPaths(tsWork);
				expect(tsGitPaths?.gitDirs).toContain(canonicalAdminSpace);
				expect(tsGitPaths?.gitDirs).toContain(canonicalCommonSpace);
				expect(tsGitPaths?.gitDirs).not.toContain(canonicalAdminNoSpace);
				expect(tsGitPaths?.gitDirs).not.toContain(canonicalCommonNoSpace);

				const leadSpaceWork = join(dir, "leading-space-gitdir");
				const leadSpaceAdmin = join(leadSpaceWork, "admin");
				mkdirSync(leadSpaceAdmin, { recursive: true });
				writeFileSync(join(leadSpaceAdmin, "HEAD"), "ref: refs/heads/main\n", "utf-8");
				writeFileSync(join(leadSpaceWork, ".git"), "gitdir:  admin\n", "utf-8");
				expect(resolvePhysicalDeliveryRoot(leadSpaceWork).valid).toBe(false);
				expect(findRepositoryGitPaths(leadSpaceWork)?.gitDirs ?? []).not.toContain(
					realpathSync.native(leadSpaceAdmin),
				);
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);
