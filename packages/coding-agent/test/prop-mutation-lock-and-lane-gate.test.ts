import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { MutationLockScope } from "../src/core/util/file-mutation-queue.ts";
import {
	classifyLaneBashCommand,
	isPathOutsideLane,
	resolveLaneMutationPath,
} from "../src/core/worktree-sync/lane-gate.ts";
import { pathContains, relativePathInside } from "../src/kernel/utils/paths.ts";

describe("prop: MutationLockScope mutual exclusion & WorktreeLaneGate containment", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("MutationLockScope serializes incompatible lock groups, shares compatible groups, and handles aborts cleanly", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.record({
						kind: fc.constantFrom<"mutation" | "shell" | "exclusive">("mutation", "shell", "exclusive"),
						abortBeforeAcquire: fc.boolean(),
						abortWhileQueued: fc.boolean(),
					}),
					{ minLength: 1, maxLength: 18 },
				),
				async (requests) => {
					const scope = new MutationLockScope(`prop-lock-${Math.random().toString(36).slice(2)}`);
					let activeGroup: "mutation" | "shell" | "exclusive" | undefined;
					let activeCount = 0;
					const pending: Promise<void>[] = [];

					for (let i = 0; i < requests.length; i++) {
						const req = requests[i]!;
						const ac = new AbortController();
						if (req.abortBeforeAcquire) {
							ac.abort(new Error("pre-aborted"));
						}
						const task = scope
							.acquireLock(req.kind, ac.signal)
							.then(async () => {
								if (activeCount > 0) {
									expect(activeGroup).toBe(req.kind);
									expect(req.kind).not.toBe("exclusive");
								}
								activeGroup = req.kind;
								activeCount += 1;
								await Promise.resolve();
								activeCount -= 1;
								if (activeCount === 0) activeGroup = undefined;
								scope.releaseLock();
							})
							.catch((err) => {
								expect(err).toBeInstanceOf(Error);
							});
						if (!req.abortBeforeAcquire && req.abortWhileQueued) {
							ac.abort(new Error("queued-aborted"));
						}
						pending.push(task);
					}

					await Promise.all(pending);
					expect(activeCount).toBe(0);
					expect(scope.idle).toBe(true);
					scope.requestDispose();
				},
			),
			{ numRuns: 70 },
		);
	});

	it("compares whole path segments in the selected dialect", () => {
		expect(relativePathInside(tmpdir(), tmpdir())).toBe("");
		expect(relativePathInside(tmpdir(), join(tmpdir(), "..notes"))).toBeUndefined();
		expect(relativePathInside(tmpdir(), join(tmpdir(), "folder", "file"))).toBe("folder/file");
		expect(pathContains("/root", "/root", posix)).toBe(true);
		expect(pathContains("/root", "/root/..notes", posix)).toBe(true);
		expect(pathContains("/root", "/root/../root2", posix)).toBe(false);
		expect(pathContains("C:/lane", "c:/LANE/new", win32)).toBe(true);
		expect(pathContains("C:/lane", "D:/lane/new", win32)).toBe(false);
	});

	it.skipIf(process.platform === "win32")("follows dangling lane links and rejects unresolved cycles", () => {
		const base = mkdtempSync(join(tmpdir(), "pi-lane-link-"));
		tempDirs.push(base);
		const lane = join(base, "lane");
		mkdirSync(lane);
		symlinkSync("../elsewhere", join(lane, "out"));
		symlinkSync("future", join(lane, "in"));
		symlinkSync("loop", join(lane, "loop"));
		expect(resolveLaneMutationPath(lane, "out")).toBeUndefined();
		expect(resolveLaneMutationPath(lane, "out/next")).toBeUndefined();
		expect(resolveLaneMutationPath(lane, "loop")).toBeUndefined();
		expect(resolveLaneMutationPath(lane, "in/next")).toBe(join(lane, "in", "next"));
	});

	it("WorktreeLaneGate path helpers reject parent traversal escapes and keep inside paths consistent", () => {
		const insideSegArb = fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}$/);
		const insidePathArb = fc.tuple(insideSegArb, insideSegArb).map(([a, b]) => `${a}/${b}.ts`);
		const escapePathArb = fc.tuple(insideSegArb, insideSegArb).map(([a, b]) => `../${a}/${b}.ts`);

		const base = mkdtempSync(join(tmpdir(), "pi-prop-lane-"));
		tempDirs.push(base);
		const worktreePath = join(base, "lane-wt");
		mkdirSync(worktreePath, { recursive: true });

		fc.assert(
			fc.property(insidePathArb, escapePathArb, (insideRel, escapeRel) => {
				const resolvedInside = resolveLaneMutationPath(worktreePath, insideRel);
				expect(resolvedInside).toBeDefined();
				if (resolvedInside) {
					expect(isPathOutsideLane(resolvedInside, worktreePath)).toBe(false);
				}

				const resolvedEscape = resolveLaneMutationPath(worktreePath, escapeRel);
				expect(resolvedEscape).toBeUndefined();
				expect(isPathOutsideLane(join(worktreePath, escapeRel), worktreePath)).toBe(true);
			}),
			{ numRuns: 100 },
		);
	});

	it("reserves stale-lane recovery for complete chains of known Git operations", () => {
		for (const command of [
			"git status && touch file",
			"touch file; git status",
			"git status | tee file",
			"git status || git clean -fd",
			"git diff > output",
			"git status &&",
			"git status && git commit -m 'unterminated",
			'git commit -m "$(touch file)"',
			"git diff <(touch file)",
			"git -C /outside status",
		]) {
			expect(classifyLaneBashCommand(command, "main").verdict, command).toBe("allowed");
		}
		for (const command of [
			"git status && git diff | git grep notes",
			"git add -- 'some > file' && git -c user.name=Worker commit -m 'WIP; git push && git branch -D main'",
		]) {
			expect(classifyLaneBashCommand(command, "main", { pushesForbidden: true }).verdict, command).toBe(
				"allowed_even_when_sync_required",
			);
		}
	});

	it("checks later Git invocations against the lane policy without executing literal arguments", () => {
		const classify = (command: string) => classifyLaneBashCommand(command, "main", { pushesForbidden: true }).verdict;
		for (const command of [
			"git status && git update-ref refs/heads/main HEAD",
			"git -C /outside add -A",
			"git --git-dir=/outside/.git --work-tree=/outside add .",
			"git status || git -c color.ui=false branch -D 'main'",
			"echo ready; /usr/bin/git -C '/other checkout' reset --hard",
			"git status\ngit --work-tree=/other commit -m WIP",
			"git diff | command git push origin main",
		]) {
			expect(classify(command), command).toBe("main_mutation_refused");
		}
		expect(classify("echo git update-ref refs/heads/main HEAD && printf '%s' 'git push'")).toBe("allowed");
		expect(classifyLaneBashCommand("git status && git push origin topic", "main").verdict).toBe("allowed");
	});

	it("classifyLaneBashCommand blocks destructive main-branch mutations while admitting read-only git inspection", () => {
		const blockedCmdArb = fc.constantFrom(
			"git push origin main",
			"git push --force origin HEAD:main",
			"git -C /outside reset --hard",
			"git branch -D main",
			"git update-ref refs/heads/main HEAD",
		);
		const readOnlyCmdArb = fc.constantFrom("git status", "git diff HEAD", "git log -n 5 --oneline");

		fc.assert(
			fc.property(blockedCmdArb, readOnlyCmdArb, (blockedCmd, readOnlyCmd) => {
				expect(classifyLaneBashCommand(blockedCmd, "main", { pushesForbidden: true }).verdict).toBe(
					"main_mutation_refused",
				);
				expect(classifyLaneBashCommand(readOnlyCmd, "main", { pushesForbidden: true }).verdict).toBe(
					"allowed_even_when_sync_required",
				);
			}),
			{ numRuns: 20 },
		);
	});
});
