import "./setup-tool-catalog.ts";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { compileExecutionCharter } from "../src/core/autonomy/execution-charter.ts";
import {
	type BoundCommitGitOps,
	expectedOwnedIndexStateFromTree,
	writeBoundCommit,
} from "../src/core/objective-execution/delivery-bound-commit.ts";
import { compileDeliveryIntent } from "../src/core/objective-execution/delivery-intent.ts";
import {
	acquireOwnedLockSync,
	hasReliableFileIdentity,
	releaseOwnedLockSync,
	replaceLockFromFileSync,
	writeOwnedLockBytesSync,
} from "../src/core/objective-execution/delivery-lock-reflog.ts";
import {
	CandidateChangedBeforeDispatch,
	CommitIndexSyncError,
	createRepoGitDelivery,
} from "../src/core/objective-execution/delivery-proof.ts";
import { execCommand, withoutInheritedGitLocation } from "../src/core/util/exec.ts";
import {
	createIsolatedCommitRepo,
	createNodeFakeGpgHelper,
	withIsolatedGitEnv,
} from "./fixtures/project-rule-composition.ts";

for (const scenario of process.platform === "win32" ? [7, 8, 9] : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
	it(`closes R27 POSIX backslash paths, tag whitespace, ref-tx lifecycle, lock/reflog custody, and cert races (5B-6) case ${scenario + 1}`, async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-r27-delivery-5b6-"));
		try {
			await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
				if (process.platform !== "win32") {
					// #1: POSIX hook path containing literal '\' runs the exact hashed hook, not a '/' sibling.
					if (scenario === 0) {
						const { commitRepo, adapter } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r27-posix-backslash-hooks",
						);
						const backslashHooks = join(dir, "hooks\\literal");
						const slashSiblingHooks = join(dir, "hooks", "literal");
						mkdirSync(backslashHooks, { recursive: true });
						mkdirSync(slashSiblingHooks, { recursive: true });
						const hookMarker = join(commitRepo, ".git", "backslash-hook-marker.txt");
						writeFileSync(
							join(backslashHooks, "pre-commit"),
							`#!/bin/sh\nprintf 'literal' > "${hookMarker}"\nexit 0\n`,
							"utf-8",
						);
						chmodSync(join(backslashHooks, "pre-commit"), 0o755);
						writeFileSync(
							join(slashSiblingHooks, "pre-commit"),
							`#!/bin/sh\nprintf 'sibling' > "${hookMarker}"\nexit 1\n`,
							"utf-8",
						);
						chmodSync(join(slashSiblingHooks, "pre-commit"), 0o755);
						runGit(commitRepo, "config", "--local", "core.hooksPath", backslashHooks);
						const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
						const committed = await adapter.commit({
							paths: ["owned.txt"],
							approvedParent: approved.parent,
							approvedTreeOid: approved.tree,
							approvalBinding: approved.approvalBinding,
						});
						expect(committed?.sha).toBeTruthy();
						expect(readFileSync(hookMarker, "utf-8")).toBe("literal");
					}

					// #1: POSIX commonDir containing literal '\' publishes to the exact repo, not a '/' sibling repo.
					if (scenario === 1) {
						const repo = join(dir, "r27-posix-backslash-commondir");
						const backslashGitDir = join(dir, "git\\real");
						const slashSiblingGitDir = join(dir, "git", "real");
						mkdirSync(repo, { recursive: true });
						runGit(repo, "init", `--separate-git-dir=${backslashGitDir}`);
						configureRepoLocalGit(repo);
						runGit(repo, "checkout", "-B", "main");
						writeFileSync(join(repo, "owned.txt"), "initial\n", "utf-8");
						runGit(repo, "add", "owned.txt");
						runGit(repo, "commit", "-m", "initial");
						const initialHead = runGit(repo, "rev-parse", "HEAD").trim();
						mkdirSync(dirname(slashSiblingGitDir), { recursive: true });
						cpSync(backslashGitDir, slashSiblingGitDir, { recursive: true });
						const adapter = createRepoGitDelivery(repo);
						writeFileSync(join(repo, "owned.txt"), "certified\n", "utf-8");
						const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
						const committed = await adapter.commit({
							paths: ["owned.txt"],
							approvedParent: approved.parent,
							approvedTreeOid: approved.tree,
							approvalBinding: approved.approvalBinding,
						});
						expect(committed?.sha).toBeTruthy();
						expect(runGit(repo, "--git-dir", backslashGitDir, "rev-parse", "refs/heads/main").trim()).toBe(
							committed!.sha,
						);
						expect(runGit(repo, "--git-dir", slashSiblingGitDir, "rev-parse", "refs/heads/main").trim()).toBe(
							initialHead,
						);
					}

					// #3: reference-transaction hook removed or modified during callback -> commit_hooks_changed (no HEAD advance).
					if (scenario === 2) {
						const { commitRepo, initialHead, adapter } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r27-reftx-cb-mutate",
						);
						runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
						const refTx = join(commitRepo, ".git", "hooks", "reference-transaction");
						writeFileSync(refTx, "#!/bin/sh\nexit 0\n", "utf-8");
						chmodSync(refTx, 0o755);
						try {
							const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
							let authCalls = 0;
							const rmErr = await adapter
								.commit({
									paths: ["owned.txt"],
									approvedParent: approved.parent,
									approvedTreeOid: approved.tree,
									approvalBinding: approved.approvalBinding,
									assertAuthority: () => {
										authCalls += 1;
										if (authCalls === 6) rmSync(refTx, { force: true });
									},
								})
								.catch((error: unknown) => error);
							expect(rmErr).toBeInstanceOf(CandidateChangedBeforeDispatch);
							expect((rmErr as Error).message).toBe("commit_hooks_changed");
							expect(authCalls).toBe(6);
							expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);

							writeFileSync(refTx, "#!/bin/sh\nexit 0\n", "utf-8");
							chmodSync(refTx, 0o755);
							authCalls = 0;
							const modErr = await adapter
								.commit({
									paths: ["owned.txt"],
									approvedParent: approved.parent,
									approvedTreeOid: approved.tree,
									approvalBinding: approved.approvalBinding,
									assertAuthority: () => {
										authCalls += 1;
										if (authCalls === 6) {
											writeFileSync(refTx, "#!/bin/sh\n# modified\nexit 0\n", "utf-8");
											chmodSync(refTx, 0o755);
										}
									},
								})
								.catch((error: unknown) => error);
							expect(modErr).toBeInstanceOf(CandidateChangedBeforeDispatch);
							expect((modErr as Error).message).toBe("commit_hooks_changed");
							expect(authCalls).toBe(6);
							expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
						} finally {
							rmSync(refTx, { force: true });
						}
					}

					// #3: attached reference-transaction hook inspects $GIT_INDEX_FILE and sees protected candidate index (owned.txt).
					if (scenario === 3) {
						const { commitRepo, adapter } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r27-attached-reftx-index",
						);
						runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
						const refTx = join(commitRepo, ".git", "hooks", "reference-transaction");
						const idxPathLog = join(commitRepo, ".git", "reftx-index-path.txt");
						const diffLog = join(commitRepo, ".git", "reftx-index-diff.txt");
						writeFileSync(
							refTx,
							[
								"#!/bin/sh",
								'if [ "$1" = "prepared" ]; then',
								`  printf '%s\\n' "$GIT_INDEX_FILE" > "${idxPathLog}"`,
								`  git diff --cached --name-only > "${diffLog}"`,
								"fi",
								"exit 0",
								"",
							].join("\n"),
							"utf-8",
						);
						chmodSync(refTx, 0o755);
						try {
							const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
							const committed = await adapter.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
							});
							expect(committed?.sha).toBeTruthy();
							const observedIndex = readFileSync(idxPathLog, "utf-8").trim();
							expect(observedIndex).toBeTruthy();
							expect(observedIndex).not.toBe(join(commitRepo, ".git", "index"));
							expect(readFileSync(diffLog, "utf-8").trim().split(/\r?\n/u)).toEqual(["owned.txt"]);
						} finally {
							rmSync(refTx, { force: true });
						}
					}

					// #3: detached prepared without --ignore-missing fails when admitted reference-transaction hook is removed between snapshot and dispatch.
					if (scenario === 4) {
						const { commitRepo, initialHead } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r27-detached-reftx-missing",
						);
						runGit(commitRepo, "checkout", "-f", "--detach", initialHead);
						runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
						const resolvedGitDir = realpathSync.native(join(commitRepo, ".git"));
						const deliveryRoot = realpathSync.native(commitRepo);
						const gitDirSt = statSync(resolvedGitDir, { bigint: true });
						const gitDirId = { dev: gitDirSt.dev, ino: gitDirSt.ino };
						const refTx = join(resolvedGitDir, "hooks", "reference-transaction");
						writeFileSync(refTx, "#!/bin/sh\nexit 0\n", "utf-8");
						chmodSync(refTx, 0o755);
						const scratchDir = mkdtempSync(join(dir, "r27-bound-scratch-"));
						const tempIndex = join(scratchDir, "index");
						writeFileSync(join(commitRepo, "owned.txt"), "certified-detached\n", "utf-8");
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
						const expectedIndexState = await expectedOwnedIndexStateFromTree(deliveryRoot, initialHead, [
							"owned.txt",
						]);
						let sawPreparedCall = false;
						let preparedArgs: readonly string[] | undefined;
						let preparedResult: Awaited<ReturnType<BoundCommitGitOps["exec"]>> | undefined;
						const gitExecLocal: BoundCommitGitOps["exec"] = async (cwd, args, options) => {
							const isPreparedCall =
								args.includes("hook") && args.includes("reference-transaction") && args.includes("prepared");
							if (isPreparedCall) {
								sawPreparedCall = true;
								preparedArgs = [...args];
								rmSync(refTx, { force: true });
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
							const result = { ...r, truncated: r.stdoutTruncated || r.stderrTruncated };
							if (isPreparedCall) preparedResult = result;
							return result;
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
						const gitOps: BoundCommitGitOps = {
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
						};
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
							headRefBefore: undefined,
							message: "Detached missing ref-tx",
							assertReadyToWrite: () => {},
							candidateChanged: (reason) => new CandidateChangedBeforeDispatch(reason),
							git: gitOps,
						}).catch((error: unknown) => error);
						expect(err).toBeInstanceOf(Error);
						expect(sawPreparedCall).toBe(true);
						expect(preparedArgs).toBeDefined();
						expect(preparedArgs).not.toContain("--ignore-missing");
						expect(preparedResult).toBeDefined();
						expect(preparedResult!.code).not.toBe(0);
						expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
					}

					// #3: failed detached write/pre-rename check sends aborted exactly once without advancing HEAD.
					if (scenario === 5) {
						const { commitRepo, initialHead } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r27-detached-pre-rename-abort",
						);
						runGit(commitRepo, "checkout", "-f", "--detach", initialHead);
						runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
						const realGitDir = join(commitRepo, ".git");
						const txLog = join(realGitDir, "detached-abort.log");
						const refTx = join(realGitDir, "hooks", "reference-transaction");
						writeFileSync(
							refTx,
							[
								"#!/bin/sh",
								`echo "$1" >> "${txLog}"`,
								'if [ "$1" = "prepared" ]; then',
								`  rm -f "${realGitDir}/HEAD.lock"`,
								"fi",
								"exit 0",
								"",
							].join("\n"),
							"utf-8",
						);
						chmodSync(refTx, 0o755);
						const adapter = createRepoGitDelivery(commitRepo);
						writeFileSync(join(commitRepo, "owned.txt"), "certified-abort\n", "utf-8");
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
							expect(readFileSync(txLog, "utf-8").trim().split(/\r?\n/u)).toEqual(["prepared", "aborted"]);
							expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
						} finally {
							rmSync(refTx, { force: true });
						}
					}

					// Later: detached landed commit with forced index-sync failure still writes worktree HEAD reflog and throws CommitIndexSyncError.
					if (scenario === 6) {
						const { commitRepo, initialHead } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r27-detached-reflog-sync-fail",
						);
						runGit(commitRepo, "config", "--local", "core.logAllRefUpdates", "true");
						runGit(commitRepo, "checkout", "-f", "--detach", initialHead);
						runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
						const lockPath = join(commitRepo, ".git", "index.lock");
						const tamperScript = join(dir, "r27-tamper-lock.mjs");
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
						const adapter = createRepoGitDelivery(commitRepo);
						writeFileSync(join(commitRepo, "owned.txt"), "certified-detached-sync-fail\n", "utf-8");
						const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
						const err = await adapter
							.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
								message: "Detached sync-fail reflog",
							})
							.catch((error: unknown) => error);
						try {
							expect(err).toBeInstanceOf(CommitIndexSyncError);
							const syncErr = err as CommitIndexSyncError;
							expect((syncErr.cause as Error)?.message).toBe("lock_tampered");
							expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(syncErr.sha);
							expect(runGit(commitRepo, "show", ":owned.txt")).toBe("initial\n");
							const headLog = readFileSync(join(commitRepo, ".git", "logs", "HEAD"), "utf-8");
							expect(headLog).toContain(`${approved.parent} ${syncErr.sha} `);
							expect(headLog).toContain("\tcommit: Detached sync-fail reflog");
						} finally {
							rmSync(refTx, { force: true });
							rmSync(lockPath, { force: true });
						}
					}
				}

				// #1: literal tag name "v1\u00a0" preserved end-to-end; whitespace-padded/blank tags rejected; explicit tag_name: "" does not borrow prompt.
				if (scenario === 7) {
					const bare = join(dir, "r27-tag-bare.git");
					runGit(dir, "init", "--bare", bare);
					const { commitRepo, initialHead } = createIsolatedCommitRepo(
						dir,
						runGit,
						configureRepoLocalGit,
						"r27-tag-nbsp",
					);
					runGit(commitRepo, "checkout", "--", "owned.txt");
					runGit(commitRepo, "remote", "add", "origin", bare);
					runGit(commitRepo, "push", "-u", "origin", "main");
					const bareUrl = pathToFileURL(bare).href;
					const nbspTag = "v1\u00a0";

					const nbspIntent = compileDeliveryIntent({
						grantCommit: false,
						grantPush: false,
						grantTag: true,
						grantPublish: false,
						grantGithubRelease: false,
						deployTargets: [],
						git: {
							create_tag: true,
							tag_name: nbspTag,
							tag_push: true,
							push_remote: "origin",
							push_endpoint: bareUrl,
						},
					});
					expect(nbspIntent.git.tag).toMatchObject({ exact: true, name: nbspTag, push: true });
					expect(nbspIntent.unresolved).toEqual([]);

					const nbspCharter = compileExecutionCharter({
						objectiveId: "r27-tag-nbsp",
						initialGrants: { git: { create_tag: true, tag_name: nbspTag } },
					});
					expect(nbspCharter.delivery.git.tag).toMatchObject({ exact: true, name: nbspTag, push: false });

					for (const badTag of [" v1 ", "   "]) {
						const badIntent = compileDeliveryIntent({
							grantCommit: false,
							grantPush: false,
							grantTag: true,
							grantPublish: false,
							grantGithubRelease: false,
							deployTargets: [],
							git: { create_tag: true, tag_name: badTag },
						});
						expect(badIntent.git.tag).toBe(false);
						expect(badIntent.unresolved).toContainEqual({ action: "tag", error: "tag_name_invalid" });
						const badCharter = compileExecutionCharter({
							objectiveId: "r27-tag-bad",
							initialGrants: { git: { create_tag: true, tag_name: badTag } },
						});
						expect(badCharter.delivery.git.tag).toBe(false);
						expect(badCharter.delivery.unresolved).toContainEqual({ action: "tag", error: "tag_name_invalid" });
					}

					const emptyTagCharter = compileExecutionCharter({
						objectiveId: "r27-tag-empty",
						prompt: "create tag v-from-prompt",
						initialGrants: { git: { create_tag: true, tag_name: "" } },
					});
					expect(emptyTagCharter.delivery.git.tag).toBe(false);
					expect(emptyTagCharter.delivery.unresolved).toContainEqual({
						action: "tag",
						error: "tag_name_required",
					});

					const adapter = createRepoGitDelivery(commitRepo);
					await expect(adapter.tag(" v1 ", undefined, initialHead)).rejects.toThrow("tag_name_invalid");
					await expect(adapter.tag("   ", undefined, initialHead)).rejects.toThrow("tag_name_invalid");

					const created = await adapter.tag(nbspTag, undefined, initialHead);
					expect(created).toMatchObject({ tag: nbspTag, targetSha: initialHead });
					const proven = await adapter.proveTag(nbspTag);
					expect(proven).toEqual({ tag: nbspTag, commitSha: initialHead, objectSha: created!.objectSha });
					const pushed = await adapter.pushTag({
						remote: "origin",
						name: nbspTag,
						expectedSha: initialHead,
						expectedObjectSha: created!.objectSha,
						endpoint: bare,
					});
					expect(pushed).toMatchObject({
						remote: "origin",
						tag: nbspTag,
						observedSha: initialHead,
						observedObjectSha: created!.objectSha,
					});
				}

				// #4: releaseOwnedLockSync preserves tampered owned lockfile; hasReliableFileIdentity rejects zero dev or ino.
				if (scenario === 8) {
					expect(hasReliableFileIdentity({ dev: 0n, ino: 1n })).toBe(false);
					expect(hasReliableFileIdentity({ dev: 1n, ino: 0n })).toBe(false);
					expect(hasReliableFileIdentity({ dev: 0n, ino: 0n })).toBe(false);
					expect(hasReliableFileIdentity({ dev: 1n, ino: 2n })).toBe(true);

					const lockPath = join(dir, "r27-tampered.lock");
					const handle = acquireOwnedLockSync(lockPath);
					writeOwnedLockBytesSync(handle, Buffer.from("expected-bytes\n", "utf-8"));
					const fd = openSync(lockPath, "r+");
					try {
						writeSync(fd, Buffer.from("X"), 0, 1, 0);
					} finally {
						closeSync(fd);
					}
					releaseOwnedLockSync(handle);
					expect(handle.owned).toBe(false);
					expect(existsSync(lockPath)).toBe(true);
					expect(readFileSync(lockPath, "utf-8")).toBe("Xxpected-bytes\n");
					rmSync(lockPath, { force: true });
				}

				// #8: concurrent certifyOwnedCandidate cannot revive superseded approval; beforeWrite re-certification revokes in-flight commit.
				if (scenario === 9) {
					const { commitRepo, initialHead, adapter } = createIsolatedCommitRepo(
						dir,
						runGit,
						configureRepoLocalGit,
						"r27-cert-races",
					);
					const firstCert = adapter.certifyOwnedCandidate(["owned.txt"]);
					const secondCert = adapter.certifyOwnedCandidate(["owned.txt"]);
					const firstErr = await firstCert.catch((error: unknown) => error);
					expect(firstErr).toBeInstanceOf(CandidateChangedBeforeDispatch);
					expect((firstErr as Error).message).toBe("certification_superseded");
					const active = await secondCert;

					let reCertPromise: ReturnType<typeof adapter.certifyOwnedCandidate> | undefined;
					const revokedErr = await adapter
						.commit({
							paths: ["owned.txt"],
							approvedParent: active.parent,
							approvedTreeOid: active.tree,
							approvalBinding: active.approvalBinding,
							beforeWrite: () => {
								reCertPromise = adapter.certifyOwnedCandidate(["owned.txt"]);
							},
						})
						.catch((error: unknown) => error);
					expect(revokedErr).toBeInstanceOf(CandidateChangedBeforeDispatch);
					expect((revokedErr as Error).message).toBe("certification_superseded");
					expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
					expect(reCertPromise).toBeDefined();
					const fresh = await reCertPromise!;
					const committed = await adapter.commit({
						paths: ["owned.txt"],
						approvedParent: fresh.parent,
						approvedTreeOid: fresh.tree,
						approvalBinding: fresh.approvalBinding,
					});
					expect(committed?.sha).toBeTruthy();
					expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(committed!.sha);
				}
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
}

for (const scenario of process.platform === "win32" ? [0, 1, 2, 3] : [0, 1, 2, 3, 4, 5, 6, 7, 8]) {
	it(`closes R28 auth revocation, prompt tags, ref-tx swap, lock custody, and detached reflog ordering (5B-7) case ${scenario + 1}`, async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-r28-delivery-5b7-"));
		try {
			await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
				// #2: prompt tag directive validation (exact tag characters, invalid syntax, conflicts, trailing sentence period).
				if (scenario === 0) {
					const plusTag = compileExecutionCharter({
						objectiveId: "r28-tag-plus",
						prompt: "create and push tag v1+build.7",
					});
					expect(plusTag.git.push).toBe(false);
					expect(plusTag.delivery.git.push).toBe(false);
					expect(plusTag.delivery.git.tag).toMatchObject({ exact: true, name: "v1+build.7", push: true });

					for (const prompt of ["create and push tag v1~1", "create tag v1..2", "create tag v1:rc1"]) {
						const bad = compileExecutionCharter({ objectiveId: "r28-tag-invalid", prompt });
						expect(bad.git.push).toBe(false);
						expect(bad.delivery.git.push).toBe(false);
						expect(bad.delivery.git.tag).toBe(false);
						expect(bad.delivery.unresolved).toContainEqual({ action: "tag", error: "tag_name_invalid" });
					}

					const conflict = compileExecutionCharter({
						objectiveId: "r28-tag-conflict",
						prompt: "create tag v1 and push tag v2",
					});
					expect(conflict.git.push).toBe(false);
					expect(conflict.delivery.git.push).toBe(false);
					expect(conflict.delivery.git.tag).toBe(false);
					expect(conflict.delivery.unresolved).toContainEqual({ action: "tag", error: "tag_name_required" });

					const dotted = compileExecutionCharter({
						objectiveId: "r28-tag-dotted",
						prompt: "create tag v1.0.0.",
					});
					expect(dotted.delivery.git.tag).toMatchObject({ exact: true, name: "v1.0.0", push: false });
					expect(dotted.delivery.unresolved).toEqual([]);
				}

				// #1: authority revocation after liveCfg and after pubMetaRaw reads blocks update-ref.
				if (scenario === 1) {
					const { commitRepo, initialHead } = createIsolatedCommitRepo(
						dir,
						runGit,
						configureRepoLocalGit,
						"r28-auth-git-reads",
					);
					const resolvedGitDir = realpathSync.native(join(commitRepo, ".git"));
					const deliveryRoot = realpathSync.native(commitRepo);
					const gitDirSt = statSync(resolvedGitDir, { bigint: true });
					const gitDirId = { dev: gitDirSt.dev, ino: gitDirSt.ino };
					const expectedIndexState = await expectedOwnedIndexStateFromTree(deliveryRoot, initialHead, [
						"owned.txt",
					]);

					const makeBoundGitOps = (onExec: (args: readonly string[]) => void): BoundCommitGitOps => {
						const gitExecLocal: BoundCommitGitOps["exec"] = async (cwd, args, options) => {
							onExec(args);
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
						return {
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
						};
					};

					const prepareScratch = (label: string) => {
						const scratchDir = mkdtempSync(join(dir, `r28-${label}-`));
						const tempIndex = join(scratchDir, "index");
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
						return { scratchDir, tempIndex, approvedTreeOid };
					};

					for (const phase of ["liveCfg", "pubMetaRaw"] as const) {
						const { scratchDir, tempIndex, approvedTreeOid } = prepareScratch(phase);
						let configListCalls = 0;
						let revoked = false;
						let sawUpdateRef = false;
						try {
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
								message: `Revoke after ${phase}`,
								assertAuthority: () => {
									if (revoked) throw new Error(`auth_revoked_after_${phase}`);
								},
								assertReadyToWrite: (_sig, beforeWrite, assertAuth) => {
									beforeWrite?.();
									if (assertAuth && assertAuth !== beforeWrite) assertAuth();
								},
								candidateChanged: (reason) => new CandidateChangedBeforeDispatch(reason),
								git: makeBoundGitOps((args) => {
									if (args.includes("update-ref")) sawUpdateRef = true;
									if (phase === "liveCfg" && args.includes("config") && args.includes("--list")) {
										configListCalls += 1;
										if (configListCalls === 3) revoked = true;
									}
									if (
										phase === "pubMetaRaw" &&
										args.includes("rev-parse") &&
										args.includes("--git-common-dir") &&
										args.includes("--symbolic-full-name")
									) {
										revoked = true;
									}
								}),
							}).catch((error: unknown) => error);
							expect(err).toBeInstanceOf(Error);
							expect((err as Error).message).toBe(`auth_revoked_after_${phase}`);
							expect(sawUpdateRef).toBe(false);
							expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
						} finally {
							rmSync(scratchDir, { recursive: true, force: true });
						}
					}
				}

				// #1: authority revocation after assertTagSigningPolicyUnchanged in tag() (unsigned; signed on POSIX).
				if (scenario === 2) {
					const { commitRepo, initialHead, adapter } = createIsolatedCommitRepo(
						dir,
						runGit,
						configureRepoLocalGit,
						"r28-tag-auth-after-policy",
					);
					runGit(commitRepo, "add", "owned.txt");
					runGit(commitRepo, "commit", "-m", "clean");
					const tagHead = runGit(commitRepo, "rev-parse", "HEAD").trim();
					expect(tagHead).not.toBe(initialHead);

					let authCalls = 0;
					await expect(
						adapter.tag("v-r28-unsigned-auth", undefined, tagHead, undefined, () => {
							authCalls += 1;
							if (authCalls === 4) throw new Error("tag_auth_revoked_after_policy");
						}),
					).rejects.toThrow("tag_auth_revoked_after_policy");
					expect(authCalls).toBe(4);
					expect(() => runGit(commitRepo, "rev-parse", "--verify", "refs/tags/v-r28-unsigned-auth")).toThrow();

					if (process.platform !== "win32") {
						const { writeNodeFakeGpg } = createNodeFakeGpgHelper(dir, commitRepo, runGit);
						const fakeGpg = writeNodeFakeGpg("r28-tag-gpg", "");
						runGit(commitRepo, "config", "--local", "tag.gpgSign", "true");
						runGit(commitRepo, "config", "--local", "gpg.program", fakeGpg);
						try {
							authCalls = 0;
							await expect(
								adapter.tag("v-r28-signed-auth", undefined, tagHead, undefined, () => {
									authCalls += 1;
									if (authCalls === 5) throw new Error("tag_auth_revoked_after_policy");
								}),
							).rejects.toThrow("tag_auth_revoked_after_policy");
							expect(authCalls).toBe(5);
							expect(() => runGit(commitRepo, "rev-parse", "--verify", "refs/tags/v-r28-signed-auth")).toThrow();
						} finally {
							for (const key of ["tag.gpgSign", "gpg.program"]) {
								try {
									runGit(commitRepo, "config", "--local", "--unset-all", key);
								} catch {}
							}
						}
					}
				}

				// #7: same-inode mutation of index.lock + failed replaceLockFromFileSync source open preserves external bytes.
				if (scenario === 3) {
					const lockPath = join(dir, "r28-index.lock");
					const handle = acquireOwnedLockSync(lockPath);
					const fd = openSync(lockPath, "r+");
					try {
						writeSync(fd, Buffer.from("external-bytes\n", "utf-8"));
					} finally {
						closeSync(fd);
					}
					expect(() => replaceLockFromFileSync(join(dir, "r28-missing-src"), handle)).toThrow();
					releaseOwnedLockSync(handle);
					expect(existsSync(lockPath)).toBe(true);
					expect(readFileSync(lockPath, "utf-8")).toBe("external-bytes\n");
					rmSync(lockPath, { force: true });

					if (process.platform !== "win32") {
						const symLockPath = join(dir, "r28-index-sym.lock");
						const symTarget = join(dir, "r28-real-src");
						const symSrc = join(dir, "r28-sym-src");
						writeFileSync(symTarget, "src-bytes\n", "utf-8");
						symlinkSync(symTarget, symSrc);
						const symHandle = acquireOwnedLockSync(symLockPath);
						const symFd = openSync(symLockPath, "r+");
						try {
							writeSync(symFd, Buffer.from("external-sym\n", "utf-8"));
						} finally {
							closeSync(symFd);
						}
						expect(() => replaceLockFromFileSync(symSrc, symHandle)).toThrow();
						releaseOwnedLockSync(symHandle);
						expect(existsSync(symLockPath)).toBe(true);
						expect(readFileSync(symLockPath, "utf-8")).toBe("external-sym\n");
						rmSync(symLockPath, { force: true });
						rmSync(symSrc, { force: true });
						rmSync(symTarget, { force: true });
					}
				}

				if (process.platform !== "win32") {
					// #1: authority revocation pre-scratch & binding superseded during pre-scratch await prevent scratch hooks.
					if (scenario === 4) {
						const { commitRepo, initialHead, adapter } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r28-pre-scratch-guards",
						);
						runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
						const preHook = join(commitRepo, ".git", "hooks", "pre-commit");
						const preMarker = join(commitRepo, ".git", "r28-pre-hook.txt");
						writeFileSync(preHook, `#!/bin/sh\ntouch "${preMarker}"\nexit 0\n`, "utf-8");
						chmodSync(preHook, 0o755);
						try {
							const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
							let authCalls = 0;
							await expect(
								adapter.commit({
									paths: ["owned.txt"],
									approvedParent: approved.parent,
									approvedTreeOid: approved.tree,
									approvalBinding: approved.approvalBinding,
									assertAuthority: () => {
										authCalls += 1;
										if (authCalls === 3) throw new Error("auth_revoked_pre_scratch");
									},
								}),
							).rejects.toThrow("auth_revoked_pre_scratch");
							expect(authCalls).toBe(3);
							expect(existsSync(preMarker)).toBe(false);
							expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);

							let reCertPromise: ReturnType<typeof adapter.certifyOwnedCandidate> | undefined;
							authCalls = 0;
							const supersededErr = await adapter
								.commit({
									paths: ["owned.txt"],
									approvedParent: approved.parent,
									approvedTreeOid: approved.tree,
									approvalBinding: approved.approvalBinding,
									assertAuthority: () => {
										authCalls += 1;
										if (authCalls === 3) reCertPromise = adapter.certifyOwnedCandidate(["owned.txt"]);
									},
								})
								.catch((error: unknown) => error);
							expect(supersededErr).toBeInstanceOf(CandidateChangedBeforeDispatch);
							expect((supersededErr as Error).message).toBe("certification_superseded");
							expect(existsSync(preMarker)).toBe(false);
							expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
							if (reCertPromise) await reCertPromise;
						} finally {
							rmSync(preHook, { force: true });
						}
					}

					// #1: authority revocation during detached prepared sends aborted without advancing HEAD.
					if (scenario === 5) {
						const { commitRepo, initialHead } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r28-detached-prepared-revoke",
						);
						runGit(commitRepo, "checkout", "-f", "--detach", initialHead);
						runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
						const realGitDir = join(commitRepo, ".git");
						const txLog = join(realGitDir, "r28-revoke.log");
						const preparedMarker = join(realGitDir, "r28-prepared.marker");
						const refTx = join(realGitDir, "hooks", "reference-transaction");
						writeFileSync(
							refTx,
							[
								"#!/bin/sh",
								`echo "$1" >> "${txLog}"`,
								`if [ "$1" = "prepared" ]; then touch "${preparedMarker}"; fi`,
								"exit 0",
								"",
							].join("\n"),
							"utf-8",
						);
						chmodSync(refTx, 0o755);
						const adapter = createRepoGitDelivery(commitRepo);
						writeFileSync(join(commitRepo, "owned.txt"), "certified-r28-revoke\n", "utf-8");
						const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
						try {
							await expect(
								adapter.commit({
									paths: ["owned.txt"],
									approvedParent: approved.parent,
									approvedTreeOid: approved.tree,
									approvalBinding: approved.approvalBinding,
									assertAuthority: () => {
										if (existsSync(preparedMarker)) throw new Error("auth_revoked_in_prepared");
									},
								}),
							).rejects.toThrow("auth_revoked_in_prepared");
							expect(readFileSync(txLog, "utf-8").trim().split(/\r?\n/u)).toEqual(["prepared", "aborted"]);
							expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
						} finally {
							rmSync(refTx, { force: true });
						}
					}

					// #3: prepared Hook A replaces reference-transaction with Hook B (exit 0 and exit 1) -> Hook B never runs.
					for (const hookAExit of scenario === 8 ? ([0, 1] as const) : []) {
						const { commitRepo, initialHead } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							`r28-reftx-swap-${hookAExit}`,
						);
						runGit(commitRepo, "checkout", "-f", "--detach", initialHead);
						runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
						const realGitDir = join(commitRepo, ".git");
						const refTx = join(realGitDir, "hooks", "reference-transaction");
						const hookBMarker = join(realGitDir, "r28-hook-b.marker");
						const hookBScript = join(dir, `r28-hook-b-${hookAExit}.sh`);
						writeFileSync(hookBScript, `#!/bin/sh\necho "$1" >> "${hookBMarker}"\nexit 0\n`, "utf-8");
						chmodSync(hookBScript, 0o755);
						writeFileSync(
							refTx,
							[
								"#!/bin/sh",
								'if [ "$1" = "prepared" ]; then',
								`  cp "${hookBScript}" "${refTx}.tmp" && chmod 755 "${refTx}.tmp" && mv -f "${refTx}.tmp" "${refTx}"`,
								...(hookAExit === 1 ? ['  echo "hookA_failed" >&2', "  exit 1"] : ["  exit 0"]),
								"fi",
								"exit 0",
								"",
							].join("\n"),
							"utf-8",
						);
						chmodSync(refTx, 0o755);
						const adapter = createRepoGitDelivery(commitRepo);
						writeFileSync(join(commitRepo, "owned.txt"), `certified-swap-${hookAExit}\n`, "utf-8");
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
							if (hookAExit === 0) {
								expect(err).toBeInstanceOf(CandidateChangedBeforeDispatch);
								expect((err as Error).message).toBe("commit_hooks_changed");
							} else {
								expect(err).toBeInstanceOf(Error);
								expect((err as Error).message).toContain("hookA_failed");
							}
							expect(existsSync(hookBMarker)).toBe(false);
							expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
						} finally {
							rmSync(refTx, { force: true });
						}
					}

					// #7: same-inode mutation of HEAD.lock during detached prepared rejects before writeOwnedLockBytesSync and preserves bytes.
					if (scenario === 6) {
						const { commitRepo, initialHead } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r28-head-lock-tamper-prepared",
						);
						runGit(commitRepo, "checkout", "-f", "--detach", initialHead);
						runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
						const realGitDir = join(commitRepo, ".git");
						const headLockPath = join(realGitDir, "HEAD.lock");
						const txLog = join(realGitDir, "r28-head-lock.log");
						const mutateScript = join(dir, "r28-mutate-head-lock.mjs");
						writeFileSync(
							mutateScript,
							[
								'import { closeSync, openSync, writeSync } from "node:fs";',
								'const fd = openSync(process.argv[2], "r+");',
								'writeSync(fd, Buffer.from("tampered-head-lock\\n", "utf-8"), 0, 19, 0);',
								"closeSync(fd);",
								"",
							].join("\n"),
							"utf-8",
						);
						const refTx = join(realGitDir, "hooks", "reference-transaction");
						writeFileSync(
							refTx,
							[
								"#!/bin/sh",
								`echo "$1" >> "${txLog}"`,
								'if [ "$1" = "prepared" ]; then',
								`  "${process.execPath}" "${mutateScript}" "${headLockPath}"`,
								"fi",
								"exit 0",
								"",
							].join("\n"),
							"utf-8",
						);
						chmodSync(refTx, 0o755);
						const adapter = createRepoGitDelivery(commitRepo);
						writeFileSync(join(commitRepo, "owned.txt"), "certified-head-tamper\n", "utf-8");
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
							expect(readFileSync(headLockPath, "utf-8")).toBe("tampered-head-lock\n");
							expect(readFileSync(txLog, "utf-8").trim().split(/\r?\n/u)).toEqual(["prepared", "aborted"]);
							expect(runGit(commitRepo, "rev-parse", "HEAD").trim()).toBe(initialHead);
						} finally {
							rmSync(refTx, { force: true });
							rmSync(headLockPath, { force: true });
						}
					}

					// Later: detached reference-transaction committed hook sees .git/logs/HEAD already containing the new entry.
					if (scenario === 7) {
						const { commitRepo, initialHead } = createIsolatedCommitRepo(
							dir,
							runGit,
							configureRepoLocalGit,
							"r28-detached-reflog-order",
						);
						runGit(commitRepo, "config", "--local", "core.logAllRefUpdates", "true");
						runGit(commitRepo, "checkout", "-f", "--detach", initialHead);
						runGit(commitRepo, "config", "--local", "--unset-all", "core.hooksPath");
						const realGitDir = join(commitRepo, ".git");
						const headLogPath = join(realGitDir, "logs", "HEAD");
						const snapLogPath = join(realGitDir, "r28-committed-head-log.txt");
						const refTx = join(realGitDir, "hooks", "reference-transaction");
						writeFileSync(
							refTx,
							[
								"#!/bin/sh",
								'if [ "$1" = "committed" ]; then',
								`  cp "${headLogPath}" "${snapLogPath}" 2>/dev/null || true`,
								"fi",
								"exit 0",
								"",
							].join("\n"),
							"utf-8",
						);
						chmodSync(refTx, 0o755);
						const adapter = createRepoGitDelivery(commitRepo);
						writeFileSync(join(commitRepo, "owned.txt"), "certified-reflog-order\n", "utf-8");
						const approved = await adapter.certifyOwnedCandidate(["owned.txt"]);
						try {
							const committed = await adapter.commit({
								paths: ["owned.txt"],
								approvedParent: approved.parent,
								approvedTreeOid: approved.tree,
								approvalBinding: approved.approvalBinding,
								message: "Detached reflog ordering",
							});
							expect(committed?.sha).toBeTruthy();
							expect(existsSync(snapLogPath)).toBe(true);
							expect(readFileSync(snapLogPath, "utf-8")).toContain(`${approved.parent} ${committed!.sha} `);
						} finally {
							rmSync(refTx, { force: true });
						}
					}
				}
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
}
