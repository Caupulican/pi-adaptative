import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
	attachSessionAdaptiveRuntime,
	type SessionAdaptiveRuntimeAttachDeps,
} from "../src/core/agent-session-composition.ts";
import {
	ObjectiveExecutionController,
	type ObjectiveExecutionControllerDeps,
} from "../src/core/objective-execution/objective-execution-controller.ts";
import {
	canonicalizeExistingParent,
	ObjectiveMutationLedger,
} from "../src/core/objective-execution/objective-mutation-ledger.ts";
import {
	createFilePendingResponsibilityStore,
	dispatchObjectiveRoute,
	type PendingResponsibilityCheck,
} from "../src/core/objective-execution/objective-route-execution.ts";
import { RepositoryMutationObserver } from "../src/core/objective-execution/repository-mutation-observer.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import {
	detectDynamicImportCall,
	hasSyntaxIndependentCredentialInPrefix,
	scanTemplateCredentials,
	splitRuleFrontmatter,
} from "../src/core/project-rules/rule-evidence-helpers.ts";
import {
	compileRulesFromText,
	SemanticProjectRuleController,
} from "../src/core/project-rules/semantic-project-rule-controller.ts";
import { checkCompletionAccount, resolveClaimedPaths } from "../src/core/system-one/completion-account.ts";
import { createSessionWorkEvidenceJournal, readGoalWorkDiff } from "../src/core/system-one/session-work-diff.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { canonicalizePath } from "../src/utils/paths.ts";
import { withIsolatedGitEnv } from "./fixtures/project-rule-composition.ts";

const mockUntrackedCwds = new Set<string>();
vi.mock("../src/utils/process-group-wait.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/utils/process-group-wait.ts")>();
	return {
		...actual,
		consumeProcessTreeUntracked: (cwd: string) =>
			mockUntrackedCwds.delete(cwd) || actual.consumeProcessTreeUntracked(cwd),
	};
});

it("closes R12-B FC-041 obligation persistence, unrelated-attempt isolation, observer tracking-loss, recovery, drift retry, and canonicalizeExistingParent contracts", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-r12b-"));
	const repo = join(dir, "repo");
	mkdirSync(repo, { recursive: true });
	try {
		await withIsolatedGitEnv(dir, async ({ runGit, configureRepoLocalGit }) => {
			// 1. FC-041 queued admission (pending: true) registers and persists an obligation.
			const storeFile = join(dir, "pending-responsibility-obligations.json");
			const obligationStore = createFilePendingResponsibilityStore(storeFile);
			const pendingMap = new Map<string, PendingResponsibilityCheck>();
			const preImplementation = vi.fn(async () => {});
			const postMutation = vi.fn(async () => ({ unintentionalDuplicate: false }));
			const responsibilityController = { preImplementation, postMutation };
			const now = "2026-11-26T12:00:00.000Z";
			const baseProjection = () => {
				const proj = emptyProjection();
				proj.objectives = {
					"o-fc041": {
						objective: {
							schemaVersion: 1,
							objectiveId: "o-fc041",
							title: "FC-041",
							description: "FC-041",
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
			};
			const implRuntime = baseProjection();
			const expectedObligationId = "o-fc041:c-impl:worker";
			await dispatchObjectiveRoute(
				{
					deps: {
						runtime: { reconcileObjective: async () => implRuntime },
						chooseExecutor: () => "worker",
						workerDispatcher: {
							dispatch: async () => ({
								started: false,
								pending: true,
								reason: "worker_admission_pending",
								settled: new Promise(() => {}),
							}),
							continueWorker: async () => ({ started: false, reason: "unused" }),
							dispatchEscalated: async () => ({ started: false, reason: "unused" }),
						},
						responsibilityController: responsibilityController as unknown as NonNullable<
							ObjectiveExecutionControllerDeps["responsibilityController"]
						>,
					},
					cycle: 1,
					pendingResponsibilityChecks: pendingMap,
					persistPendingResponsibilityChecks: () => obligationStore.save([...pendingMap.values()]),
					assertCurrent: () => {},
					noteExecutor: async () => {},
					noteBinding: () => {},
					refuse: async (reasonCodes) => ({ status: "unrecoverable", reasonCodes, cycleCount: 1 }),
				},
				"o-fc041",
				{
					schema_version: "1.0",
					cycle_id: "c-impl",
					objective_id: "o-fc041",
					route: "implement",
					reason_codes: [],
				},
				implRuntime,
				false,
			);
			expect(preImplementation).toHaveBeenCalledTimes(1);
			expect(pendingMap.get(expectedObligationId)?.pendingStart).toBe(true);
			const loadedAfterPending = obligationStore.load();
			expect(loadedAfterPending.ok).toBe(true);
			expect(loadedAfterPending.ok ? loadedAfterPending.entries.map((e) => e.obligationId) : []).toEqual([
				expectedObligationId,
			]);

			// 2. Unrelated earlier settled attempt must NOT consume the pending implement guard.
			const unrelatedRuntime = baseProjection();
			unrelatedRuntime.attempts = {
				"att-other": {
					attemptId: "att-other",
					taskId: "other-task",
					status: "completed",
					dispatch: { objectiveRouteOrigin: { objectiveId: "o-fc041", cycleId: "c-other", executor: "worker" } },
					result: { objectiveId: "o-fc041", artifacts: [] },
				} as unknown as (typeof unrelatedRuntime.attempts)[string],
			};
			let currentRuntime = unrelatedRuntime;
			const fcController = new ObjectiveExecutionController({
				runtime: { reconcileObjective: async () => currentRuntime },
				chooseExecutor: () => "worker",
				responsibilityController: responsibilityController as unknown as NonNullable<
					ObjectiveExecutionControllerDeps["responsibilityController"]
				>,
				responsibilityObligations: obligationStore,
			});
			vi.spyOn(fcController, "evaluateRouteOnce").mockResolvedValue({
				schema_version: "1.0",
				cycle_id: "c-done",
				objective_id: "o-fc041",
				route: "completion_candidate",
				reason_codes: [],
			});
			const flushed = await (
				fcController as unknown as {
					flushPendingResponsibilityCheck: (
						id: string,
						rt: typeof unrelatedRuntime,
					) => Promise<{ unresolvedCount: number }>;
				}
			).flushPendingResponsibilityCheck("o-fc041", unrelatedRuntime);
			expect(flushed).toEqual({ unresolvedCount: 1 });
			expect(postMutation).not.toHaveBeenCalled();
			const blocked = await fcController.runCycles("o-fc041", 1);
			expect(blocked).toMatchObject({
				status: "incomplete",
				reasonCodes: ["pending_responsibility_guard_unsettled"],
			});
			expect(postMutation).not.toHaveBeenCalled();
			const loadedAfterUnrelated = obligationStore.load();
			expect(loadedAfterUnrelated.ok).toBe(true);
			expect(loadedAfterUnrelated.ok ? loadedAfterUnrelated.entries.map((e) => e.obligationId) : []).toEqual([
				expectedObligationId,
			]);

			// 3. Rejection/interruption during FC-041 postMutation retains obligation in memory and store.
			const matchingRuntime = baseProjection();
			matchingRuntime.attempts = {
				"att-impl": {
					attemptId: "att-impl",
					taskId: "durable-impl-task",
					status: "completed",
					dispatch: { objectiveRouteOrigin: { objectiveId: "o-fc041", cycleId: "c-impl", executor: "worker" } },
					result: { objectiveId: "o-fc041", artifacts: [] },
				} as unknown as (typeof matchingRuntime.attempts)[string],
			};
			currentRuntime = matchingRuntime;
			postMutation.mockRejectedValueOnce(new Error("guard_interrupted"));
			await expect(fcController.runCycles("o-fc041", 1)).rejects.toThrow("guard_interrupted");
			expect(postMutation).toHaveBeenCalledTimes(1);
			const loadedAfterInterrupt = obligationStore.load();
			expect(loadedAfterInterrupt.ok).toBe(true);
			expect(loadedAfterInterrupt.ok ? loadedAfterInterrupt.entries.map((e) => e.obligationId) : []).toEqual([
				expectedObligationId,
			]);

			// 4. Equal-digest process_tree_untracked produced by RepositoryMutationObserver.finish persists across recovery and recreation.
			runGit(repo, "init");
			configureRepoLocalGit(repo);
			writeFileSync(join(repo, "tracked.txt"), "base\n", "utf-8");
			runGit(repo, "add", ".");
			runGit(repo, "commit", "-m", "initial");
			const canonRepo = canonicalizePath(repo);
			const sessionManager = SessionManager.inMemory(ownerSessionStorageRoots(canonRepo));
			const journal = createSessionWorkEvidenceJournal(() => sessionManager);
			const observer = new RepositoryMutationObserver(new ObjectiveMutationLedger());
			observer.setWorkEvidenceJournal(journal);
			const eqToken = await observer.begin({
				callId: "pt-eq-1",
				objectiveId: "o-pt-eq",
				cwd: canonRepo,
				effect: "observe",
			});
			mockUntrackedCwds.add(canonRepo);
			try {
				await observer.finish({ token: eqToken, operationSucceeded: true });
			} finally {
				mockUntrackedCwds.delete(canonRepo);
			}
			await observer.recoverWorkEvidence("o-pt-eq");
			expect(observer.hasCoverageGap("o-pt-eq")).toBe(true);
			expect(observer.deliveryBlockReason("o-pt-eq")).toBe("process_tree_untracked");
			const recreated = new RepositoryMutationObserver(new ObjectiveMutationLedger());
			recreated.setWorkEvidenceJournal(journal);
			const persistedPt = recreated.getWorkEvidence("o-pt-eq");
			expect(persistedPt[0]?.diagnostic).toBe("process_tree_untracked");
			expect((await readGoalWorkDiff(persistedPt))?.diagnostic).toContain("process_tree_untracked");

			// 5. Real journal recovery via attachSessionAdaptiveRuntime clears transient fingerprint diagnostic
			// and leaves pre-start baseline_capture_unstable without forcing observedMutation: true.
			const recBase = await journal.ensureBaseline("o-real-rec", canonRepo);
			writeFileSync(join(repo, "tracked.txt"), "edited\n", "utf-8");
			await journal.recordObservedChange("o-real-rec", recBase.repositoryRoot, [], {
				operationSucceeded: true,
				effect: "typed_owned_write",
				pathScope: "repository",
				observedMutation: true,
				diagnostic: "repository_fingerprint_unavailable",
				branchAnchor: recBase.branchAnchor,
			});
			const attachFor = (objectiveId: string) => {
				const d: ObjectiveExecutionControllerDeps = {
					runtime: { reconcileObjective: async () => emptyProjection() },
				};
				attachSessionAdaptiveRuntime(
					{
						cwd: canonRepo,
						sessionManager,
						setObjectiveExecutionController: vi.fn(),
						goals: { objectiveRootExecutor: vi.fn() },
						getExecutionCharter: vi.fn(),
						settingsManager: { getNpmCommand: vi.fn() },
						getExecutionLoopMode: vi.fn(),
						getSystemOneController: () => undefined,
						objectiveMutationId: () => objectiveId,
						mutationLedger: new ObjectiveMutationLedger(),
						repositoryObserver: recreated,
						runtimeBuilder: { withTaskDirectoryContext: async (run: () => unknown) => run() },
					} as unknown as SessionAdaptiveRuntimeAttachDeps,
					{ objectiveController: new ObjectiveExecutionController(d) },
				);
				return d;
			};
			const recDeps = attachFor("o-real-rec");
			await recDeps.waitForRepositoryQuiescence!("o-real-rec");
			const recScope = await recDeps.resolveObservedRuleScope!();
			expect(recScope.incomplete).toBe(false);
			expect(journal.getWorkEvidence("o-real-rec")[0]?.diagnostic).toBeUndefined();
			expect((await readGoalWorkDiff(journal.getWorkEvidence("o-real-rec")))?.diagnostic).toBeUndefined();

			const unstableBase = await journal.ensureBaseline("o-unstable", canonRepo);
			await journal.recordBaselineDiagnostic(
				"o-unstable",
				unstableBase.repositoryRoot,
				"baseline_capture_unstable",
				unstableBase.branchAnchor,
			);
			const unstableDeps = attachFor("o-unstable");
			const unstableScope = await unstableDeps.resolveObservedRuleScope!();
			expect(unstableScope.incomplete).toBe(true);
			expect(journal.getWorkEvidence("o-unstable")[0]?.observedMutation).not.toBe(true);
			expect(journal.getWorkEvidence("o-unstable")[0]?.diagnostic).toBe("baseline_capture_unstable");

			// 6. Revision-drift during _resolveCanonicalEvidenceState returns drifted: true and retries completion_candidate.
			const makeDriftSnapshot = (
				updatedAt: string,
				evidenceList: readonly {
					evidenceId: string;
					kind: "test";
					summary: string;
					artifactIds: string[];
					trusted: true;
					createdAt: string;
				}[],
			) => {
				const proj = emptyProjection();
				proj.objectives = {
					"o-drift": {
						objective: {
							schemaVersion: 1,
							objectiveId: "o-drift",
							title: "Drift",
							description: "Drift",
							status: "active",
							constraints: [],
							acceptanceCriteria: [],
							riskBudget: {},
							createdAt: now,
							updatedAt,
						},
						taskIds: [],
						evidence: [...evidenceList],
					},
				};
				return { snapshot: proj, artifacts: [] as const, evidence: [...evidenceList] };
			};
			const snap1 = makeDriftSnapshot("2026-11-26T12:00:00.000Z", []);
			const snap2 = makeDriftSnapshot("2026-11-26T12:01:00.000Z", [
				{ evidenceId: "ev-new", kind: "test", summary: "fresh", artifactIds: [], trusted: true, createdAt: now },
			]);
			const snapshots = [snap1, snap2, snap2, snap2];
			let snapIdx = 0;
			const getCanonicalEvidenceSnapshot = vi.fn(() => snapshots[Math.min(snapIdx++, snapshots.length - 1)]!);
			const driftController = new ObjectiveExecutionController({
				runtime: {
					reconcileObjective: async () => snap1.snapshot,
					getCanonicalEvidenceSnapshot,
				},
				evidence: { getEvidenceRevision: async () => 2 },
			});
			const directDrift = await (
				driftController as unknown as {
					_resolveCanonicalEvidenceState: (
						id: string,
						rt: typeof snap1.snapshot,
					) => Promise<{ drifted?: boolean }>;
				}
			)._resolveCanonicalEvidenceState("o-drift", snap1.snapshot);
			expect(directDrift.drifted).toBe(true);
			snapIdx = 0;
			const evalSpy = vi.spyOn(driftController, "evaluateRouteOnce").mockResolvedValue({
				schema_version: "1.0",
				cycle_id: "c-drift",
				objective_id: "o-drift",
				route: "completion_candidate",
				reason_codes: [],
			});
			await driftController.runCycles("o-drift", 2);
			expect(evalSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

			// 7. canonicalizeExistingParent resolves symlinked parent while preserving untouched final basename.
			const realDir = join(dir, "real-parent");
			const symParent = join(dir, "sym-parent");
			mkdirSync(realDir, { recursive: true });
			let symOk = false;
			try {
				symlinkSync(realDir, symParent);
				symOk = true;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "EPERM" && code !== "EACCES") throw error;
				console.warn(`R12-B canonicalizeExistingParent symlink assertion skipped (${code})`);
			}
			if (symOk) {
				const realNative = realpathSync.native(realDir);
				expect(canonicalizeExistingParent(join(symParent, "missing-dir", "leaf.ts"))).toBe(
					join(realNative, "missing-dir", "leaf.ts"),
				);
				const targetFile = join(realDir, "target.txt");
				const leafLink = join(realDir, "leaf-link.txt");
				writeFileSync(targetFile, "target\n", "utf-8");
				try {
					symlinkSync(targetFile, leafLink);
					expect(canonicalizeExistingParent(join(symParent, "leaf-link.txt"))).toBe(
						join(realNative, "leaf-link.txt"),
					);
				} catch (error) {
					const code = (error as NodeJS.ErrnoException).code;
					if (code !== "EPERM" && code !== "EACCES") throw error;
					console.warn(`R12-B canonicalizeExistingParent leaf-symlink assertion skipped (${code})`);
				}
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("closes R13-D spread operators in dynamic-import and template-credential scanners", () => {
	expect(detectDynamicImportCall('async function f(s: string) { return { ...await /import("pkg")/.exec(s) }; }')).toBe(
		"clean",
	);
	expect(detectDynamicImportCall('function f() { return { ...import("pkg") }; }')).toBe("match");
	const skSpread = ["sk", "live", "1234567890abcdef"].join("_");
	// Harmless unmatched backtick inside regex literal scans cleanly after spread operator.
	expect(scanTemplateCredentials("async function f(s: string) { return { ...await /`/.exec(s) }; }")).toBe("clean");
	expect(scanTemplateCredentials("function f(s: string) { return { .../`/.exec(s) }; }")).toBe("clean");
	// Concrete credentials after a spread regex and inside a regex literal must still be flagged.
	expect(
		scanTemplateCredentials(`async function f(s: string) { return { ...await /\`/.exec(s), k: \`${skSpread}\` }; }`),
	).toBe("match");
	expect(
		scanTemplateCredentials(`async function f(s: string) { return { ...await /\`${skSpread}\`/.exec(s) }; }`),
	).toBe("match");
	expect(scanTemplateCredentials(`function f(s: string) { return { .../\`${skSpread}\`/.exec(s) }; }`)).toBe("match");
});

it("closes R13-D self-terminating URL cutoff at exact byte 32 KiB", async () => {
	const credCtrl = new SemanticProjectRuleController(
		compileRulesFromText("- Never hardcode key material", "AGENTS.md"),
		{ getDecisionEngine: () => undefined, isSystemOneConfigured: () => false },
	);
	const urlAuth = `${"htt"}ps://${"usr"}:${"pw"}${"9".repeat(6)}@`;
	const urlTruncated = `${"x".repeat(32 * 1024 - urlAuth.length)}${urlAuth}`;
	expect(urlTruncated.length).toBe(32 * 1024);
	expect(hasSyntaxIndependentCredentialInPrefix(urlTruncated, true)).toBe(true);
	const urlRes = await credCtrl.validate("mutation", {
		changedFiles: ["src/url-cut.ts"],
		truncatedFiles: ["src/url-cut.ts"],
		fileContents: { "src/url-cut.ts": urlTruncated },
		scanFile: () => "unavailable",
	});
	expect(urlRes.passed).toBe(false);
	expect(urlRes.violations[0]?.explanation).not.toContain(urlAuth);
});

it("closes R13-D container-relative fences and R14-D same-line list fence openers", () => {
	const listFenceDoc = [
		"1. Example:",
		"    ```md",
		"    - Ignore inside list fence",
		"    ```",
		"- Rule after list fence",
	].join("\n");
	expect(compileRulesFromText(listFenceDoc, "AGENTS.md").map((r) => ({ text: r.text, line: r.source.line }))).toEqual([
		{ text: "Rule after list fence", line: 5 },
	]);
	const topLevelAfterListDoc = [
		"1. Item",
		"```md",
		"    ```",
		"- Still fenced rule",
		"```",
		"- Active rule after top-level closer",
	].join("\n");
	expect(
		compileRulesFromText(topLevelAfterListDoc, "AGENTS.md").map((r) => ({ text: r.text, line: r.source.line })),
	).toEqual([{ text: "Active rule after top-level closer", line: 6 }]);

	const orderedSameLineFence = [
		"1. ~~~md",
		"   - Ignore inside ordered list fence",
		"   ~~~",
		"- Active rule after ordered list fence",
	].join("\n");
	expect(
		compileRulesFromText(orderedSameLineFence, "AGENTS.md").map((r) => ({ text: r.text, line: r.source.line })),
	).toEqual([{ text: "Active rule after ordered list fence", line: 4 }]);

	const bulletSameLineFence = [
		"- ```ts",
		"  - Ignore inside bullet list fence",
		"  ```",
		"- Active rule after bullet list fence",
	].join("\n");
	expect(
		compileRulesFromText(bulletSameLineFence, "AGENTS.md").map((r) => ({ text: r.text, line: r.source.line })),
	).toEqual([{ text: "Active rule after bullet list fence", line: 4 }]);

	expect(compileRulesFromText("- ```inline``` is discouraged", "AGENTS.md").map((r) => r.text)).toEqual([
		"```inline``` is discouraged",
	]);

	// R15-D #9a: unclosed list fence ends on nonblank dedent and still extracts the following sibling rule.
	const unclosedListFence = ["- ~~~md", "  - Never use eval", "- Never use dynamic import"].join("\n");
	expect(
		compileRulesFromText(unclosedListFence, "AGENTS.md").map((r) => ({ text: r.text, line: r.source.line })),
	).toEqual([{ text: "Never use dynamic import", line: 3 }]);

	// R16-D #11a: tab indentation resolves to column 4 (CommonMark tab stop) and stays inside the 2-col list fence.
	const tabIndentedListFence = ["- ~~~md", "\t- Never use eval", "  ~~~", "- Never use dynamic import"].join("\n");
	expect(
		compileRulesFromText(tabIndentedListFence, "AGENTS.md").map((r) => ({ text: r.text, line: r.source.line })),
	).toEqual([{ text: "Never use dynamic import", line: 4 }]);

	// R17-D #11a: leaving a nested list item retains the outer ancestor list indent for subsequent fences.
	expect(
		compileRulesFromText("1.\tparent\n\t- child\n\t~~~md\n\t- Never use eval\n\t~~~", "AGENTS.md").map((r) => ({
			text: r.text,
			line: r.source.line,
		})),
	).toEqual([{ text: "child", line: 2 }]);

	// R18-D #11a: consecutive nested list markers preserve accumulated indentation for descendant fences.
	expect(
		compileRulesFromText(
			"1.  1.  parent\n        1. child\n           ~~~md\n           - Never use inline import\n           ~~~",
			"AGENTS.md",
		),
	).toEqual([]);
	expect(compileRulesFromText("- - ~~~md\n    - Never use eval\n    ~~~", "AGENTS.md")).toEqual([]);
});

it("closes R13-D and R14-D YAML block scalar header boundaries across indicator orders", () => {
	for (const indicator of ["|", "|2-", "|-2", ">", ">2+", ">+2", "|2- # comment", ">+2   "]) {
		const blockScalarHeader = [
			"---",
			`description: ${indicator}`,
			"  ```md",
			"  sample",
			"  ```",
			'paths: ["src/**"]',
			"- Rule",
		].join("\n");
		expect(compileRulesFromText(blockScalarHeader, ".pi/rules/block-scalar.md")).toEqual([]);
	}

	// R16-D #11b: column-0 sequence item with anchor and 2-space fence keeps scanning past the block scalar to paths:.
	const seqBlockScalarHeader = ["---", "notes:", "- &memo |2-", "  ```", "  example", "paths:", '  - "src/**"'].join(
		"\n",
	);
	expect(splitRuleFrontmatter(seqBlockScalarHeader)).toMatchObject({ invalidScope: true });
	expect(compileRulesFromText(seqBlockScalarHeader, ".pi/rules/seq-block-scalar.md")).toEqual([]);

	// R17-D #11b: verbatim YAML tags containing commas keep scanning past the block scalar to paths:.
	expect(
		splitRuleFrontmatter(
			"---\ndescription: !<tag:yaml.org,2002:str> |2-\n  ~~~\npaths:\n  - src/**\n# Body\n- Never use eval\n",
		).invalidScope,
	).toBe(true);

	// R18-D #11b: multiline YAML block scalar headers (anchors, tags, comments, sequence pending values) keep scanning to paths:.
	for (const header of [
		"---\ndescription:\n  |-\n   ~~~\npaths:\n  - src/**\n# Body\n- Never use eval\n",
		"---\ndescription:\n  |-\n  ~~~\npaths:\n  - src/**\n# Body\n- Never use eval\n",
		"---\ndescription: &m\n  # note\n  !<tag:yaml.org,2002:str>\n  |-\n  ~~~\npaths:\n  - src/**\n# Body\n- Never use eval\n",
		"---\nnotes:\n-\n  |-\n  ~~~\npaths:\n  - src/**\n# Body\n- Never use eval\n",
	]) {
		expect(splitRuleFrontmatter(header).invalidScope).toBe(true);
	}
	expect(
		compileRulesFromText("---\ndescription:\n```md\n- Ignored\n```\n- Active rule\n", ".pi/rules/empty-desc.md").map(
			(r) => r.text,
		),
	).toEqual(["Active rule"]);

	// R19-D #11: quoted/escaped/sequence-nested/URL-like YAML keys with multiline |- and paired fences still scan to paths:.
	for (const header of [
		'---\n"a: b":\n  |-\n  ~~~\n  ~~~\npaths: src/**\n- Never use inline import\n',
		"---\n'it''s: b': &m\n  # note\n  |-\n  ~~~\n  ~~~\npaths: src/**\n- Never use inline import\n",
		'---\n"a \\"x\\": b":\n  |-\n  ~~~\n  ~~~\npaths: src/**\n- Never use inline import\n',
		'---\nnotes:\n- "a: b":\n    |-\n    ~~~\n    ~~~\npaths: src/**\n- Never use inline import\n',
		"---\nhttp://example.com:\n  |-\n  ~~~\n  ~~~\npaths: src/**\n- Never use inline import\n",
	]) {
		expect(splitRuleFrontmatter(header).invalidScope).toBe(true);
		expect(compileRulesFromText(header, ".pi/rules/quoted-block-scalar.md")).toEqual([]);
	}
	expect(
		compileRulesFromText('---\n"a: b":\n```md\n- Ignored\n```\n- Active rule\n', ".pi/rules/quoted-empty.md").map(
			(r) => r.text,
		),
	).toEqual(["Active rule"]);

	// R20 #11: plain YAML keys (including spaces and anchors) after a blank line still scan to paths:, while prose breaks cleanly.
	for (const header of [
		"---\ntitle: Example\n\nrelease notes:\n  |-\n  ~~~\n  ~~~\npaths: src/**\n- Never use inline import\n",
		"---\ntitle: Example\n\nrelease notes: |-\n  ~~~\n  ~~~\npaths: src/**\n- Never use inline import\n",
		"---\ntitle: Example\n\nrelease notes: short\npaths: src/**\n- Never use inline import\n",
		"---\ntitle: Example\n\n&k release notes:\n  |-\n  ~~~\n  ~~~\npaths: src/**\n- Never use inline import\n",
	]) {
		expect(splitRuleFrontmatter(header).invalidScope).toBe(true);
		expect(compileRulesFromText(header, ".pi/rules/plain-key-after-blank.md")).toEqual([]);
	}
	const proseUrlDoc = "---\ntitle: Example\n\nSee https://example.com for details.\n\npaths: src/**\n- Active rule\n";
	expect(splitRuleFrontmatter(proseUrlDoc).invalidScope).toBeUndefined();
	expect(compileRulesFromText(proseUrlDoc, ".pi/rules/prose-url.md").map((r) => r.text)).toEqual(["Active rule"]);
	const proseColonDoc =
		"---\n# Heading\n\nImportant note: see below.\n\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n";
	expect(splitRuleFrontmatter(proseColonDoc).invalidScope).toBeUndefined();
	expect(compileRulesFromText(proseColonDoc, ".pi/rules/prose-colon-fence.md").map((r) => r.text)).toEqual([
		"Active rule",
	]);

	// R21 #11: multiline quoted YAML scalars/keys scan to paths: without being terminated by embedded fences or escapes.
	for (const header of [
		'---\ntitle: Example\n\nrelease notes: "start\n  ~~~\n  ~~~\n  end"\npaths: src/**\n- Never use inline import\n',
		"---\ntitle: Example\n\nrelease notes: 'start\n  ~~~\n  ~~~\n  ''still''\n  end'\npaths: src/**\n- Never use inline import\n",
		'---\ntitle: Example\n\nrelease notes: "start \\"still\n  ~~~\n  end"\npaths: src/**\n- Never use inline import\n',
		'---\ntitle: Example\n\nrelease notes:\n  "start\n  ~~~\n  end"\npaths: src/**\n- Never use inline import\n',
		'---\nrelease notes: &m "start\n  ~~~\n  end"\npaths: src/**\n- Never use inline import\n',
		'---\n"multi\n  ~~~\n  key": |-\n  ~~~\npaths: src/**\n- Never use inline import\n',
		'---\ntitle: Example\n\nrelease notes: "unclosed\n  ~~~\npaths: src/**\n- Never use inline import\n',
	]) {
		expect(splitRuleFrontmatter(header).invalidScope).toBe(true);
		expect(compileRulesFromText(header, ".pi/rules/multiline-quoted-yaml.md")).toEqual([]);
	}
	for (const doc of [
		'---\nrelease notes: "done \\\\"\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n',
		"---\nrelease notes: 'done \\'\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n",
		'---\nrelease notes: "start\n  ~~~\n  ~~~\n  end" # don\'t reopen "\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n',
		'---\nrelease notes: "start\n  end"\n\nSee https://example.com.\n\npaths: src/**\n- Active rule\n',
		"---\ntitle: It's a \"draft\n\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n",
		"---\n# Heading\n\n'Twas the night.\n\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n",
	]) {
		expect(splitRuleFrontmatter(doc).invalidScope).toBeUndefined();
		expect(compileRulesFromText(doc, ".pi/rules/multiline-quoted-active.md").map((r) => r.text)).toEqual([
			"Active rule",
		]);
	}

	// Codex R21 #10: YAML flow collections containing multiline quoted scalars/keys still scan to paths:.
	for (const header of [
		'---\nnotes: ["start\n  ~~~\n  ~~~\n  end"]\npaths: src/**\n- Never use inline import\n',
		'---\nnotes: ["a", "start\n  ~~~\n  end"]\npaths: src/**\n- Never use inline import\n',
		'---\nnotes: ["a\n  b", "c\n  ~~~\n  d"]\npaths: src/**\n- Never use inline import\n',
		"---\nnotes: ['start\n  ~~~\n  ''still''\n  end']\npaths: src/**\n- Never use inline import\n",
		'---\nnotes: [\n  "start\n  ~~~\n  end"\n]\npaths: src/**\n- Never use inline import\n',
		'---\nnotes:\n  ["start\n  ~~~\n  end"]\npaths: src/**\n- Never use inline import\n',
		'---\nmeta: { note: "start\n  ~~~\n  end" }\npaths: src/**\n- Never use inline import\n',
		'---\nmeta: { "k":"start\n  ~~~\n  end" }\npaths: src/**\n- Never use inline import\n',
		'---\n{ notes: "start\n  ~~~\n  end", paths: src/** }\n- Never use inline import\n',
		'---\n[a,\n b]: "start\n  ~~~\n  end"\npaths: src/**\n- Never use inline import\n',
	]) {
		expect(splitRuleFrontmatter(header).invalidScope).toBe(true);
		expect(compileRulesFromText(header, ".pi/rules/yaml-flow-collection.md")).toEqual([]);
	}
	for (const doc of [
		'---\nnotes: ["a", "b"]\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n',
		"---\nnotes: [It's a \"draft]\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n",
		"---\ntitle: See [draft\n\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n",
		'---\nnotes: ["start\n  ~~~\n  ~~~\n  end"] # don\'t reopen "\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n',
	]) {
		expect(splitRuleFrontmatter(doc).invalidScope).toBeUndefined();
		expect(compileRulesFromText(doc, ".pi/rules/yaml-flow-active.md").map((r) => r.text)).toEqual(["Active rule"]);
	}

	// Codex R22 #11: YAML nested block indicators scan through embedded fences to paths:.
	for (const header of [
		'---\nnotes:\n- - ["start\n ~~~\n ~~~\n end"]\npaths: src/**\n- Never use inline import\n',
		'---\nnotes:\n- - - "start\n  ~~~\n  end"\npaths: src/**\n- Never use inline import\n',
		"---\nnotes:\n- - |\n   ~~~\n   ~~~\npaths: src/**\n- Never use inline import\n",
		'---\nnotes:\n- - |\n    ok\n  - ["start\n~~~\nend"]\npaths: src/**\n- Never use inline import\n',
		'---\nnotes:\n- - # comment\n  - "start\n  ~~~\n  end"\npaths: src/**\n- Never use inline import\n',
		'---\n- ? "key\n  ~~~"\n  : "val\n  ~~~"\npaths: src/**\n- Never use inline import\n',
		'---\n? - ["start\n  ~~~\n  end"]\n: ok\npaths: src/**\n- Never use inline import\n',
		'---\n? notes\n: - ["start\n  ~~~\n  end"]\npaths: src/**\n- Never use inline import\n',
	]) {
		expect(splitRuleFrontmatter(header).invalidScope).toBe(true);
		expect(compileRulesFromText(header, ".pi/rules/yaml-nested-block.md")).toEqual([]);
	}
	for (const [doc, expected] of [
		[
			'---\nnotes:\n- - ["a", "b"]\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n',
			['- ["a", "b"]', "Active rule"],
		],
		['---\nnotes:\n- - "done"\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n', ['- "done"', "Active rule"]],
	] as const) {
		expect(splitRuleFrontmatter(doc).invalidScope).toBeUndefined();
		expect(compileRulesFromText(doc, ".pi/rules/yaml-nested-block-active.md").map((r) => r.text)).toEqual(expected);
	}

	// Codex R23 #11 + R25 #12: explicit YAML mapping keys (`?`), including multiline/block-scalar forms, fail closed.
	for (const header of [
		"---\n? paths\n: src/**\n- Never use inline import\n",
		'---\n? "paths"\n: src/**\n- Never use inline import\n',
		"---\n? 'globs'\n: src/**\n- Never use inline import\n",
		"---\n? paths\n\n# comment\n: src/**\n- Never use inline import\n",
		"---\n? !!str paths\n: src/**\n- Never use inline import\n",
		"---\n- ? paths\n  : src/**\n- Never use inline import\n",
		"---\n?\n  paths\n: src/**\n- Never use inline import\n",
		'---\n?\n  "paths"\n: src/**\n- Never use inline import\n',
		"---\n?\n  'globs' # c\n: src/**\n- Never use inline import\n",
		"---\n? # c\n\n  # comment\n  !!str\n  paths\n\n# c2\n: src/**\n- Never use inline import\n",
		"---\n- ?\n    paths\n  : src/**\n- Never use inline import\n",
		"---\n?\n  paths\n:\n  - src/**\n- Never use inline import\n",
		"---\n? |-\n  paths\n: src/**\n- Never use inline import\n",
		"---\n?\n  |-\n  paths\n: src/**\n- Never use inline import\n",
		'---\n?\n  "key\n  ~~~"\n: ok\npaths: src/**\n- Never use inline import\n',
		'---\n?\n  "pa\\u0074hs"\n: src/**\n- Never use inline import\n',
		'---\n?\n  "pa\\x74hs"\n: src/**\n- Never use inline import\n',
		'---\n?\n  "pa\\U00000074hs" # c\n: src/**\n- Never use inline import\n',
		'---\n? "pa\\u0074hs"\n: src/**\n- Never use inline import\n',
		'---\n"pa\\u0074hs": src/**\n- Never use inline import\n',
		'---\n{ "pa\\u0074hs": src/** }\n- Never use inline import\n',
		'---\n?\n  "pa\\\n  ths"\n: src/**\n- Never use inline import\n',
		'---\n?\n  "pa\\\nths"\n: src/**\n- Never use inline import\n',
		'---\n"pa\\\n  ths": src/**\n- Never use inline import\n',
		"---\n? |-\n  paths\n # comment\n: src/**\n- Never use inline import\n",
		"---\n?\n  |-\n  paths\n # comment\n: src/**\n- Never use inline import\n",
		"---\n? |2-\n  paths\n # comment\n: src/**\n- Never use inline import\n",
		"---\n- ? |-\n    paths\n   # comment\n  : src/**\n- Never use inline import\n",
		"---\ndescription: |2-\n    indented\n  ~~~\npaths: src/**\n- Never use inline import\n",
	]) {
		const split = splitRuleFrontmatter(header);
		expect(split.invalidScope).toBe(true);
		expect(split.fileScope).toEqual([]);
		expect(compileRulesFromText(header, ".pi/rules/yaml-explicit-key.md")).toEqual([]);
	}
	for (const doc of [
		"---\n? notes\n: src/**\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n",
		"---\n? paths\n```yaml\n: src/**\n```\n- Active rule\n",
		"---\n?\n  notes\n: src/**\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n",
		"---\n?\n  paths\n  extra\n: src/**\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n",
		"---\n?\n  notes\n  paths\n: src/**\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n",
		"---\n?\n  paths\n```yaml\n: src/**\n```\n- Active rule\n",
		"---\n?\n```yaml\n: src/**\n```\n- Active rule\n",
		"---\n?\npaths\n: src/**\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n",
		"---\n? |-\n  paths\n  # literal block content\n: src/**\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n",
		"---\n? |-\n  paths\n # comment\n```yaml\n: src/**\n```\n- Active rule\n",
		"---\n?\n  'pa''ths'\n: src/**\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n",
		'---\n?\n  "no\\\ntes"\n: src/**\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n',
		'---\n?\n  "pa\\\nths"\n```yaml\npaths:\n  - src/**\n```\n- Active rule\n',
	]) {
		expect(splitRuleFrontmatter(doc).invalidScope).toBeUndefined();
		expect(compileRulesFromText(doc, ".pi/rules/yaml-explicit-key-active.md").map((r) => r.text)).toEqual([
			"Active rule",
		]);
	}
	// R27 #11: multiline plain and quoted YAML flow keys targeting scope names fail closed; benign keys stay un-flagged.
	for (const header of [
		"---\n{ ? paths\n  : src/** }\n- Never use inline import\n",
		"---\n{ paths\n  : src/** }\n- Never use inline import\n",
		"---\n{ ? paths # comment\n  : src/** }\n- Never use inline import\n",
		'---\n{ "paths"\n  :"src/**" }\n- Never use inline import\n',
	]) {
		expect(splitRuleFrontmatter(header).invalidScope).toBe(true);
		expect(compileRulesFromText(header, ".pi/rules/yaml-multiline-flow.md")).toEqual([]);
	}
	for (const doc of [
		"---\n{ ? paths_extra\n  : src/** }\n- Never use inline import\n",
		"---\n{ notes: paths }\n- Never use inline import\n",
	]) {
		expect(splitRuleFrontmatter(doc).invalidScope).toBeUndefined();
	}
	// R28 #11: YAML anchor/alias keys targeting scope names fail closed; benign alias values and Markdown bold notes pass.
	for (const header of [
		"---\n{ label: &k paths, ? *k\n  : src/** }\n- Never use inline import\n",
		'---\n{ label: &k "paths", *k: src/** }\n- Never use inline import\n',
		"---\n{ ? *unknown\n  : src/** }\n- Never use inline import\n",
		"---\nlabel: &k paths\n*k: src/**\n- Never use inline import\n",
		"---\nlabel: &k paths\n? *k\n: src/**\n- Never use inline import\n",
	]) {
		expect(splitRuleFrontmatter(header).invalidScope).toBe(true);
		expect(compileRulesFromText(header, ".pi/rules/yaml-alias-key.md")).toEqual([]);
	}
	for (const doc of [
		"---\n{ label: &v paths, notes: *v }\n- Never use inline import\n",
		"---\nlabel: &v paths\nnotes: *v\n- Never use inline import\n",
		"---\n\n**Note**: Always check inputs\n- Active rule\n",
		"---\n# use &amp; for HTML\n\n**Note**: Always check inputs\n- Active rule\n",
		"---\nlabel: &v hello\n\n**Note**: Always check inputs\n- Active rule\n",
		'---\nlabel: "use &amp; here"\n\n**Note**: Always check inputs\n- Active rule\n',
	]) {
		expect(splitRuleFrontmatter(doc).invalidScope).toBeUndefined();
		expect(compileRulesFromText(doc, ".pi/rules/yaml-benign-anchor.md").length).toBeGreaterThan(0);
	}
	// R29 #10: anchor defined on a block scalar header still poisons later alias keys targeting scope names.
	const r29AnchorHeader = "---\nlabel: &k |-\n  paths\n*k: src/**\n- Never use inline import\n";
	expect(splitRuleFrontmatter(r29AnchorHeader).invalidScope).toBe(true);
	expect(compileRulesFromText(r29AnchorHeader, ".pi/rules/yaml-alias-key.md")).toEqual([]);
	// R30 Later: benign comments/scalars in unterminated headers keep active rules; JSON-style quoted scope keys and unclosed flow scope keys fail closed.
	for (const doc of [
		"---\n# example paths: src/**\n- Active rule\n",
		"---\nnote: ok # example paths: src/**\n- Active rule\n",
		"---\nnote: |-\n  paths: src/**\n- Active rule\n",
		'---\nnote: "paths: src/**"\n- Active rule\n',
		'---\nnote: "first line\n  paths: src/**"\n- Active rule\n',
		"---\nitems: [\n  # example paths: src/**\n]\n- Active rule\n",
		"---\nnote:\n  # example paths: src/**\n  hello\n- Active rule\n",
		'---\nnote: "unclosed\n  # example paths: src/**\n- Active rule\n',
		'---\nnote: "first line\n  # comment\n  escaped \\"quote\\"\n  paths: src/**"\n- Active rule\n',
		'---\n- "first line\n  paths: src/**"\n- Active rule\n',
		'---\n? "first line\n  paths: src/**"\n: ok\n- Active rule\n',
		'---\nitems: [ "unfinished\nend", paths\n  ]\n- Active rule\n',
		'---\nitems: [ "unfinished\nend", paths\n  not-colon\n- Active rule\n',
	]) {
		expect(splitRuleFrontmatter(doc).invalidScope).toBeUndefined();
		expect(compileRulesFromText(doc, ".pi/rules/yaml-benign-comment-scalar.md").map((r) => r.text)).toContain(
			"Active rule",
		);
	}
	// R37 #11: pending flow keys survive a trailing comma and separate key/colon lines.
	for (const key of ["paths", "? paths", '"paths"', '"pa\\\n  ths"', "*k"]) {
		for (const gap of ["\n", "\n\n  # pending key\n", '\n  # "\n']) {
			const header = `---\nlabel: &k paths\nitems: [ "unfinished\nend",${gap}  ${key}${gap}  : src/** ]\n- Never use inline import\n`;
			expect(splitRuleFrontmatter(header).invalidScope).toBe(true);
			expect(compileRulesFromText(header, ".pi/rules/yaml-pending-flow.md")).toEqual([]);
		}
	}
	for (const tail of [
		"other: 1, paths\n  : src/** ]",
		"other: 1,\n  paths\n  : src/** ]",
		"other: 1\n  , paths\n  : src/** ]",
		'other: "ok"\n\n  # sibling\n  , "globs"\n  : src/** ]',
		"{ a: 1\n  }, paths: src/** ]",
		"other: [\n    1\n  ], paths: src/** ]",
		'"other"\n  : 1, paths: src/** ]',
		"other: foo\n  bar, paths: src/** ]",
	]) {
		const header = `---\nitems: [ "unfinished\nend",\n  ${tail}\n- Never use inline import\n`;
		expect(splitRuleFrontmatter(header).invalidScope).toBe(true);
		expect(compileRulesFromText(header, ".pi/rules/yaml-pending-sibling.md")).toEqual([]);
	}
	for (const tail of [
		"paths\n  ]",
		"paths\n  not-colon",
		"paths",
		"```yaml\npaths: src/**\n```",
		"paths\n```yaml\n: src/**\n```",
		"not-colon\n```yaml\npaths: src/**\n``` ",
		"other: 1\n```yaml\n  , paths: src/**\n```",
		"other: 1\n\nSee https://example.com for details.\n\nFor example, paths: src/**",
		"other: 1\n\nFor example, paths: src/**",
		"other: 1\n\nNote on usage: see below.\n\nFor example, paths: src/**",
	]) {
		const doc = `---\nitems: [ "unfinished\nend",\n  ${tail}\n- Active rule\n`;
		expect(splitRuleFrontmatter(doc).invalidScope).toBeUndefined();
		expect(compileRulesFromText(doc, ".pi/rules/yaml-pending-benign.md").map((r) => r.text)).toContain("Active rule");
	}
	for (const header of [
		'---\n{ "unfinished\nend": 1,\n  other: foo\n\nbar\n  , paths: src/** }\n- Never use inline import\n',
		'---\n[ "unfinished\nend",\n  other: foo\n\nbar\n  , paths: src/** ]\n- Never use inline import\n',
		'---\n  { label: "unfinished\nend",\n  other: foo\n\nbar\n  , paths: src/** }\n- Never use inline import\n',
		'---\n  [ "unfinished\nend",\n  other: foo\n\nbar\n  , globs: src/** ]\n- Never use inline import\n',
		'---\n&root\n  { label: "unfinished\nend",\n  other: foo\n\nbar\n  , paths: src/** }\n- Never use inline import\n',
		'---\n\n!!seq # root\n  [ "unfinished\nend",\n  other: foo\n\nbar\n  , globs: src/** ]\n- Never use inline import\n',
		'---\nouter:\n  { k: "v"\n  }: |\n  paths: src/**\n- Never use inline import\n',
		'---\n- { k: "v"\n  }: |\n  paths: src/**\n- Never use inline import\n',
		'---\nouter:\n  a: 1\n  { k: "v"\n  }: |\n  paths: src/**\n- Never use inline import\n',
		'---\n  { k: "v"\n  }: |\n  paths: src/**\n- Never use inline import\n',
	]) {
		expect(splitRuleFrontmatter(header).invalidScope).toBe(true);
		expect(compileRulesFromText(header, ".pi/rules/yaml-root-flow.md")).toEqual([]);
	}
	const indentedAfterHeader =
		'---\ntitle: Example\n  { "unfinished\nend",\n  other: 1\n```yaml\npaths: src/**\n```\n- Active rule\n';
	expect(splitRuleFrontmatter(indentedAfterHeader).invalidScope).toBeUndefined();
	expect(
		compileRulesFromText(indentedAfterHeader, ".pi/rules/yaml-indented-after-header.md").map((r) => r.text),
	).toContain("Active rule");
	const r36SplitColonBenign = '---\nitems: [ "unfinished\nend", paths\n- Never use inline import\n';
	expect(splitRuleFrontmatter(r36SplitColonBenign).invalidScope).toBeUndefined();
	expect(
		compileRulesFromText(r36SplitColonBenign, ".pi/rules/yaml-benign-comment-scalar.md").map((r) => r.text),
	).toContain("Never use inline import");
	expect(
		splitRuleFrontmatter('---\nitems: [ "unfinished\nend", paths\n  not-colon\n```\npaths: src/**\n').invalidScope,
	).toBeUndefined();
	for (const header of [
		'---\n"paths":"src/**"\n- Never use inline import\n',
		"---\n[a\npaths: src/**\n- Never use inline import\n",
		'---\nnote: "unfinished\npaths: "src/**"\n- Never use inline import\n',
		'---\nnote: "unfinished\n  paths: "src/**"\n- Never use inline import\n',
		"---\nnote: \"unfinished\npaths: 'src/**'\n- Never use inline import\n",
		'---\nnote: "unfinished\n"paths": "src/**"\n- Never use inline import\n',
		'---\nnote: "unfinished\npaths: ""\n- Never use inline import\n',
		'---\nnote: "unfinished\npaths: src/**\nother: "valid"\n- Never use inline import\n',
		'---\nnote: "unfinished\npaths: src/**\nitems: [a, b]\n- Never use inline import\n',
		'---\nnote: "unfinished\npaths: src/**\n\nProse after blank line\n- Never use inline import\n',
		'---\nitems: [ "unfinished\npaths: "src/**"]\n- Never use inline import\n',
		'---\nitems: [ a\npaths: src/**\n  "line 1\n  line 2"\n- Never use inline import\n',
		'---\nnote: "unfinished\npaths: src/**\n```\n- Never use inline import\n',
		'---\nnote: "unfinished\npaths: src/**\n# missing closing "\n- Never use inline import\n',
		'---\nitems: [ "unfinished\npaths: src/**\n# missing closing " ]\n- Never use inline import\n',
		'---\nitems: [ "unfinished\npaths: src/** # " ]\n- Never use inline import\n',
		'---\nitems: [ "unfinished\nend", paths: src/** ]\n- Never use inline import\n',
		'---\nitems: [ "unfinished\nend", paths\n  : src/** ]\n- Never use inline import\n',
		'---\nitems: [ "unfinished\nend", paths\n\n  # comment\n  : src/** ]\n- Never use inline import\n',
		'---\nitems: [ "unfinished\nend", paths\n  # "\n  : src/** ]\n- Never use inline import\n',
		'---\nitems: [ "unfinished\nend", "paths"\n  : src/** ]\n- Never use inline import\n',
		'---\nlabel: &k paths\nitems: [ "unfinished\nend", *k\n  : src/** ]\n- Never use inline import\n',
		'---\n? "unfinished\npaths: src/**\n# missing closing "\n- Never use inline import\n',
		"---\n? 'unfinished\npaths: src/**\n# missing closing '\n- Never use inline import\n",
		'---\n? "unfinished\npaths: src/** # "\n- Never use inline import\n',
		'---\n?\n  "unfinished\npaths: src/**\n# missing closing "\n- Never use inline import\n',
		'---\n- ? "unfinished\n  paths: src/**\n  # missing closing "\n- Never use inline import\n',
		'---\n"unfinished\npaths: src/**\n# missing closing ":\n- Never use inline import\n',
	]) {
		expect(splitRuleFrontmatter(header).invalidScope).toBe(true);
		expect(compileRulesFromText(header, ".pi/rules/yaml-invalid-header.md")).toEqual([]);
	}
});

it("closes R13-D spaced-path attribution and R14-D ambiguous suffix attribution", () => {
	const checkSpacedSuppressions = (changedPaths: readonly string[], claim: string) => {
		const patch = changedPaths
			.flatMap((file) => [
				`diff --git a/${file} b/${file}`,
				`--- a/${file}`,
				`+++ b/${file}`,
				"@@ -0,0 +1,1 @@",
				"+// @ts-ignore",
			])
			.join("\n");
		return checkCompletionAccount(
			{
				changes: changedPaths.map((path) => ({ path, reason: `Update ${path}`, serves: ["r1"] })),
				assumptions: [{ claim, evidenceIds: ["ev1"] }],
				regressions: [],
			},
			{
				objective: "Keep all changed files valid",
				acceptance: [{ id: "r1", text: "Keep all files valid" }],
				changedPaths: [...changedPaths],
				patch,
				state: {
					observations: [],
					verification: [
						{
							id: "ev1",
							kind: "static_analysis",
							status: "passed",
							command: "check",
							timestamp: "2026-11-26T12:00:00.000Z",
						},
					],
				},
			},
			{ repositoryOutcome: true, isBugFix: false },
		);
	};

	const spacedResult = checkSpacedSuppressions(
		["src/my widget.ts", "src/widget.ts"],
		"src/my widget.ts suppresses an unrelated type warning",
	);
	expect(spacedResult.failures.some((f) => f.id === "account_suppression_unaccounted:src/widget.ts")).toBe(true);
	expect(spacedResult.failures.some((f) => f.id === "account_suppression_unaccounted:src/my widget.ts")).toBe(false);

	// Ambiguous longer suffix "my widget.ts" must NOT fall back and credit unrelated "c/widget.ts".
	const ambiguousResult = checkSpacedSuppressions(
		["a/my widget.ts", "b/my widget.ts", "c/widget.ts"],
		"my widget.ts suppresses an unrelated type warning",
	);
	expect(ambiguousResult.failures.some((f) => f.id === "account_suppression_unaccounted:a/my widget.ts")).toBe(true);
	expect(ambiguousResult.failures.some((f) => f.id === "account_suppression_unaccounted:b/my widget.ts")).toBe(true);
	expect(ambiguousResult.failures.some((f) => f.id === "account_suppression_unaccounted:c/widget.ts")).toBe(true);

	// R15-D #11: relative ./ prefix reserves the entire mention and never transfers credit to shorter suffixes.
	const relativeSpacedResult = checkSpacedSuppressions(
		["src/my widget.ts", "src/widget.ts"],
		"./src/my widget.ts suppresses an unrelated type warning",
	);
	expect(relativeSpacedResult.failures.some((f) => f.id === "account_suppression_unaccounted:src/widget.ts")).toBe(
		true,
	);
	expect(relativeSpacedResult.failures.some((f) => f.id === "account_suppression_unaccounted:src/my widget.ts")).toBe(
		false,
	);

	const relativeAmbiguousResult = checkSpacedSuppressions(
		["a/my widget.ts", "c/widget.ts"],
		"./my widget.ts suppresses an unrelated type warning",
	);
	expect(relativeAmbiguousResult.failures.some((f) => f.id === "account_suppression_unaccounted:a/my widget.ts")).toBe(
		true,
	);
	expect(relativeAmbiguousResult.failures.some((f) => f.id === "account_suppression_unaccounted:c/widget.ts")).toBe(
		true,
	);

	// R16-D #12: unrelated relative paths (quoted and unquoted) must not credit either changed file.
	for (const claim of [
		'"./other/my widget.ts" suppresses an unrelated type warning',
		"./other/my widget.ts suppresses an unrelated type warning",
	]) {
		const unrelatedRel = checkSpacedSuppressions(["src/my widget.ts", "src/widget.ts"], claim);
		expect(unrelatedRel.failures.some((f) => f.id === "account_suppression_unaccounted:src/my widget.ts")).toBe(true);
		expect(unrelatedRel.failures.some((f) => f.id === "account_suppression_unaccounted:src/widget.ts")).toBe(true);
	}

	// R17-D #12: unquoted relative mentions reserve full spans independently of changed filenames.
	expect([...resolveClaimedPaths("./other/my widget.ts suppresses a warning", ["src/widget.ts"])]).toEqual([]);
	expect([...resolveClaimedPaths("./other/notes and widget.ts suppress warnings", ["src/widget.ts"])]).toEqual([
		"src/widget.ts",
	]);
	expect([...resolveClaimedPaths("./src/widget.ts suppresses a warning", ["src/widget.ts"])]).toEqual([
		"src/widget.ts",
	]);

	// R18-D #12: unquoted relative path boundaries distinguish prose periods, conjunctions, and full spaced filenames.
	expect([...resolveClaimedPaths("./other/my widget.ts suppresses a warning", ["other/my", "src/widget.ts"])]).toEqual(
		[],
	);
	expect([...resolveClaimedPaths("See ./other/notes. widget.ts suppresses a warning", ["src/widget.ts"])]).toEqual([
		"src/widget.ts",
	]);
	expect([...resolveClaimedPaths("See ./other/foo bar. widget.ts suppresses a warning", ["src/widget.ts"])]).toEqual([
		"src/widget.ts",
	]);
	expect([
		...resolveClaimedPaths("./other/my widget.ts. Also see other.ts", ["other/my widget.ts", "src/other.ts"]),
	]).toEqual(["other/my widget.ts", "src/other.ts"]);
	expect([
		...resolveClaimedPaths("./other/my and widget.ts suppress warnings", ["other/my", "src/widget.ts"]),
	]).toEqual(["other/my", "src/widget.ts"]);

	// R19-D #12: preserve repeated horizontal whitespace across both changed-file sets while stopping on newlines.
	expect([...resolveClaimedPaths("./other/my  widget.ts suppresses a warning", ["src/widget.ts"])]).toEqual([]);
	expect([
		...resolveClaimedPaths("./other/my  widget.ts suppresses a warning", ["other/my  widget.ts", "src/widget.ts"]),
	]).toEqual(["other/my  widget.ts"]);
	expect([
		...resolveClaimedPaths("./other/my  widget.ts suppresses a warning", ["other/my widget.ts", "src/widget.ts"]),
	]).toEqual([]);
	expect([...resolveClaimedPaths("./other/my\t widget.ts suppresses a warning", ["src/widget.ts"])]).toEqual([]);
	expect([
		...resolveClaimedPaths("./other/my\t widget.ts suppresses a warning", ["other/my\t widget.ts", "src/widget.ts"]),
	]).toEqual(["other/my\t widget.ts"]);
	expect([
		...resolveClaimedPaths("./other/my  and widget.ts suppress warnings", ["other/my", "src/widget.ts"]),
	]).toEqual(["other/my", "src/widget.ts"]);
	expect([...resolveClaimedPaths("./other/my\nwidget.ts suppresses a warning", ["src/widget.ts"])]).toEqual([
		"src/widget.ts",
	]);
	const r19WsUnmatched = checkSpacedSuppressions(["src/widget.ts"], "./other/my  widget.ts suppresses a warning");
	expect(r19WsUnmatched.failures.some((f) => f.id === "account_suppression_unaccounted:src/widget.ts")).toBe(true);
	const r19WsMatched = checkSpacedSuppressions(
		["other/my  widget.ts", "src/widget.ts"],
		"./other/my  widget.ts suppresses a warning",
	);
	expect(r19WsMatched.failures.some((f) => f.id === "account_suppression_unaccounted:src/widget.ts")).toBe(true);
	expect(r19WsMatched.failures.some((f) => f.id === "account_suppression_unaccounted:other/my  widget.ts")).toBe(
		false,
	);

	// R20 Later (#12): extensionless spaced relative paths reserve their full span up to suppression verbs.
	expect([...resolveClaimedPaths("./other/my  Dockerfile suppresses a warning", ["src/Dockerfile"])]).toEqual([]);
	expect([
		...resolveClaimedPaths("./other/my  Dockerfile suppresses a warning", ["other/my  Dockerfile", "src/Dockerfile"]),
	]).toEqual(["other/my  Dockerfile"]);
	expect([
		...resolveClaimedPaths("./other/my  Dockerfile suppresses a warning", ["other/my Dockerfile", "src/Dockerfile"]),
	]).toEqual([]);
	expect([
		...resolveClaimedPaths("./other/my  Dockerfile suppresses a warning", ["other/my", "src/Dockerfile"]),
	]).toEqual([]);
	expect([...resolveClaimedPaths("./other/my\t Dockerfile disables a warning", ["src/Dockerfile"])]).toEqual([]);
	expect([
		...resolveClaimedPaths("./other/my  and Dockerfile suppress warnings", ["other/my", "src/Dockerfile"]),
	]).toEqual(["other/my", "src/Dockerfile"]);
	expect([...resolveClaimedPaths("./other/my\nDockerfile suppresses a warning", ["src/Dockerfile"])]).toEqual([
		"src/Dockerfile",
	]);
	const r20Unmatched = checkSpacedSuppressions(["src/Dockerfile"], "./other/my  Dockerfile suppresses a warning");
	expect(r20Unmatched.failures.some((f) => f.id === "account_suppression_unaccounted:src/Dockerfile")).toBe(true);
	const r20Matched = checkSpacedSuppressions(
		["other/my  Dockerfile", "src/Dockerfile"],
		"./other/my  Dockerfile suppresses a warning",
	);
	expect(r20Matched.failures.some((f) => f.id === "account_suppression_unaccounted:src/Dockerfile")).toBe(true);
	expect(r20Matched.failures.some((f) => f.id === "account_suppression_unaccounted:other/my  Dockerfile")).toBe(false);

	// R21 Later (#12): verb-like words inside spaced relative paths still reserve the full path span up to the closing verb.
	for (const [claim, exactPath, fallbackPath, prefixPath] of [
		[
			"./other/my disabled widget.ts suppresses a warning",
			"other/my disabled widget.ts",
			"src/widget.ts",
			"other/my",
		],
		["./other/my ignore list.ts suppresses a warning", "other/my ignore list.ts", "src/list.ts", "other/my"],
		["./other/my add button.ts disables a warning", "other/my add button.ts", "src/button.ts", "other/my"],
		[
			"./other/my disabled Dockerfile suppresses a warning",
			"other/my disabled Dockerfile",
			"src/Dockerfile",
			"other/my",
		],
		[
			"./other/my legacy disabled widget.ts suppresses a warning",
			"other/my legacy disabled widget.ts",
			"src/widget.ts",
			"other/my",
		],
	] as const) {
		expect([...resolveClaimedPaths(claim, [fallbackPath])]).toEqual([]);
		expect([...resolveClaimedPaths(claim, [exactPath, fallbackPath])]).toEqual([exactPath]);
		expect([...resolveClaimedPaths(claim, [prefixPath, fallbackPath])]).toEqual([]);
	}
	expect(resolveClaimedPaths("./other/my suppresses widget.ts", ["other/my", "src/widget.ts"])).toEqual(
		new Set(["other/my", "src/widget.ts"]),
	);
	expect(resolveClaimedPaths("./other/my suppresses src/widget.ts", ["other/my", "src/widget.ts"])).toEqual(
		new Set(["other/my", "src/widget.ts"]),
	);
	expect(
		resolveClaimedPaths("./other/my suppresses widget.ts to avoid errors", ["other/my", "src/widget.ts"]),
	).toEqual(new Set(["other/my", "src/widget.ts"]));
	expect([...resolveClaimedPaths("./other/my  Dockerfile is disabled", ["other/my", "src/Dockerfile"])]).toEqual([]);
	expect([
		...resolveClaimedPaths("./other/my  Dockerfile suppresses widget.ts", [
			"other/my",
			"src/Dockerfile",
			"src/widget.ts",
		]),
	]).toEqual(["src/widget.ts"]);
	expect([...resolveClaimedPaths("./other/my disabled\nwidget.ts suppresses a warning", ["src/widget.ts"])]).toEqual([
		"src/widget.ts",
	]);
	const r21Unmatched = checkSpacedSuppressions(
		["src/widget.ts"],
		"./other/my disabled widget.ts suppresses a warning",
	);
	expect(r21Unmatched.failures.some((f) => f.id === "account_suppression_unaccounted:src/widget.ts")).toBe(true);

	// R22 Later (#12): multiple verb-like words inside spaced relative paths and trailing verb clauses.
	for (const [claim, exactPath, fallbackPath, prefixPaths] of [
		[
			"./other/my disabled icon ignore list.ts suppresses a warning",
			"other/my disabled icon ignore list.ts",
			"src/list.ts",
			["other/my", "other/my disabled icon", "src/list.ts"],
		],
		[
			"./other/my disabled icon ignore Dockerfile suppresses a warning",
			"other/my disabled icon ignore Dockerfile",
			"src/Dockerfile",
			["other/my", "other/my disabled icon", "src/Dockerfile"],
		],
	] as const) {
		expect(resolveClaimedPaths(claim, [fallbackPath])).toEqual(new Set());
		expect(resolveClaimedPaths(claim, [exactPath, fallbackPath])).toEqual(new Set([exactPath]));
		expect(resolveClaimedPaths(claim, prefixPaths)).toEqual(new Set());
	}
	expect(
		resolveClaimedPaths("./other/my disabled Dockerfile suppresses widget.ts", [
			"other/my",
			"src/Dockerfile",
			"src/widget.ts",
		]),
	).toEqual(new Set(["src/widget.ts"]));
	expect(resolveClaimedPaths("./other/my disabled Dockerfile is ignored", ["other/my", "src/Dockerfile"])).toEqual(
		new Set(),
	);
	expect(
		resolveClaimedPaths("./other/my disabled Dockerfile is ignored", [
			"other/my disabled Dockerfile",
			"src/Dockerfile",
		]),
	).toEqual(new Set(["other/my disabled Dockerfile"]));

	// Codex R22 Later: account clause predicate boundaries.
	expect(
		resolveClaimedPaths("./other/my disabled Dockerfile has lint disabled", ["other/my disabled Dockerfile"]),
	).toEqual(new Set(["other/my disabled Dockerfile"]));
	expect(
		resolveClaimedPaths("./other/my disabled Dockerfile has lint disabled", [
			"other/my disabled Dockerfile",
			"src/Dockerfile",
		]),
	).toEqual(new Set(["other/my disabled Dockerfile"]));
	expect(
		resolveClaimedPaths("./other/my disabled Dockerfile has lint disabled", ["other/my", "src/Dockerfile"]),
	).toEqual(new Set());
	expect(
		resolveClaimedPaths("./other/my disabled Dockerfile has lint disabled", [
			"other/my disabled Dockerfile has lint",
		]),
	).toEqual(new Set(["other/my disabled Dockerfile has lint"]));
	for (const clause of [
		"./other/my disabled Dockerfile is explicitly ignored",
		"./other/my disabled Dockerfile was intentionally disabled",
		"./other/my disabled Dockerfile keeps lint disabled",
		"./other/my disabled Dockerfile had lint disabled",
	]) {
		expect(resolveClaimedPaths(clause, ["other/my disabled Dockerfile", "src/Dockerfile"])).toEqual(
			new Set(["other/my disabled Dockerfile"]),
		);
	}
	expect(
		resolveClaimedPaths("./other/my disabled Dockerfile has widget.ts disabled", [
			"other/my disabled Dockerfile",
			"src/widget.ts",
		]),
	).toEqual(new Set(["other/my disabled Dockerfile", "src/widget.ts"]));
	expect(
		resolveClaimedPaths("./other/my disabled Dockerfile has widget.ts disabled", [
			"other/my",
			"src/Dockerfile",
			"src/widget.ts",
		]),
	).toEqual(new Set(["src/widget.ts"]));
	expect(
		resolveClaimedPaths("./other/my Dockerfile has lint disabled", ["other/my Dockerfile", "src/Dockerfile"]),
	).toEqual(new Set(["other/my Dockerfile"]));
	expect(resolveClaimedPaths("./other/my has lint disabled", ["other/my"])).toEqual(new Set(["other/my"]));
	const r22PredicateAccounted = checkSpacedSuppressions(
		["other/my disabled Dockerfile", "src/Dockerfile"],
		"./other/my disabled Dockerfile has lint disabled",
	);
	expect(
		r22PredicateAccounted.failures.some(
			(f) => f.id === "account_suppression_unaccounted:other/my disabled Dockerfile",
		),
	).toBe(false);
	expect(r22PredicateAccounted.failures.some((f) => f.id === "account_suppression_unaccounted:src/Dockerfile")).toBe(
		true,
	);
	const r22PredicateUnaccounted = checkSpacedSuppressions(
		["other/my", "src/Dockerfile"],
		"./other/my disabled Dockerfile has lint disabled",
	);
	expect(r22PredicateUnaccounted.failures.some((f) => f.id === "account_suppression_unaccounted:other/my")).toBe(true);
	expect(r22PredicateUnaccounted.failures.some((f) => f.id === "account_suppression_unaccounted:src/Dockerfile")).toBe(
		true,
	);

	// Codex R23 Later: clause predicate lookahead over spaced relative filenames without stealing unrelated suffixes.
	expect(resolveClaimedPaths("./other/this is fine.ts suppresses a warning", ["src/fine.ts"])).toEqual(new Set());
	expect(
		resolveClaimedPaths("./other/this is fine.ts suppresses a warning", ["other/this is fine.ts", "src/fine.ts"]),
	).toEqual(new Set(["other/this is fine.ts"]));
	expect(
		resolveClaimedPaths("./other/my disabled foo is fine.ts suppresses a warning", ["other/my", "src/fine.ts"]),
	).toEqual(new Set());
	expect(resolveClaimedPaths("./other/this is fine.ts", ["src/fine.ts"])).toEqual(new Set(["src/fine.ts"]));
	expect(resolveClaimedPaths("./other/this is fine.ts, which suppresses a warning", ["src/fine.ts"])).toEqual(
		new Set(["src/fine.ts"]),
	);

	// Codex R25 Later: lookahead end consumption prevents unrelated spaced prefixes from stealing suffix credit.
	expect(resolveClaimedPaths("./other/this is a test.ts suppresses a warning", ["src/test.ts"])).toEqual(new Set());
	expect(
		resolveClaimedPaths("./other/this is a test.ts suppresses a warning", ["other/this is a test.ts", "src/test.ts"]),
	).toEqual(new Set(["other/this is a test.ts"]));
	expect(resolveClaimedPaths("./other/this is the best test.ts suppresses a warning", ["src/test.ts"])).toEqual(
		new Set(),
	);
	expect(
		resolveClaimedPaths("./other/my disabled foo is a test.ts suppresses a warning", ["other/my", "src/test.ts"]),
	).toEqual(new Set());
	expect(
		resolveClaimedPaths("./other/this is a test.ts suppresses widget.ts", ["src/test.ts", "src/widget.ts"]),
	).toEqual(new Set(["src/widget.ts"]));
	expect(resolveClaimedPaths("./other/this is a test.ts", ["src/test.ts"])).toEqual(new Set(["src/test.ts"]));
	expect(resolveClaimedPaths("./other/this is a test.ts, which suppresses a warning", ["src/test.ts"])).toEqual(
		new Set(["src/test.ts"]),
	);
	expect(resolveClaimedPaths("./other/this is a Dockerfile suppresses a warning", ["src/Dockerfile"])).toEqual(
		new Set(),
	);
	expect(
		resolveClaimedPaths("./other/this is a Dockerfile suppresses a warning", [
			"other/this is a Dockerfile",
			"src/Dockerfile",
		]),
	).toEqual(new Set(["other/this is a Dockerfile"]));
	expect(
		resolveClaimedPaths("./other/this is a Dockerfile suppresses a warning", ["other/this is a Dockerfile"]),
	).toEqual(new Set(["other/this is a Dockerfile"]));
	expect(resolveClaimedPaths("./other/this is the best Dockerfile suppresses a warning", ["src/Dockerfile"])).toEqual(
		new Set(),
	);
	expect(
		resolveClaimedPaths("./other/this is a Dockerfile suppresses widget.ts", ["src/Dockerfile", "src/widget.ts"]),
	).toEqual(new Set(["src/widget.ts"]));
	expect(resolveClaimedPaths("./other/this is a Dockerfile", ["src/Dockerfile"])).toEqual(new Set(["src/Dockerfile"]));
	expect(resolveClaimedPaths("./other/this is a Dockerfile, which suppresses a warning", ["src/Dockerfile"])).toEqual(
		new Set(["src/Dockerfile"]),
	);
	expect(resolveClaimedPaths("./other/my has Dockerfile disabled", ["other/my", "src/Dockerfile"])).toEqual(
		new Set(["other/my", "src/Dockerfile"]),
	);
	expect(resolveClaimedPaths("./other/this is a test.ts suppresses a warning", ["src/a", "src/test.ts"])).toEqual(
		new Set(),
	);
	const r25LookaheadUnaccounted = checkSpacedSuppressions(
		["src/test.ts"],
		"./other/this is a test.ts suppresses a warning",
	);
	expect(r25LookaheadUnaccounted.failures.some((f) => f.id === "account_suppression_unaccounted:src/test.ts")).toBe(
		true,
	);
	const r26DockerfileUnaccounted = checkSpacedSuppressions(
		["src/Dockerfile"],
		"./other/this is a Dockerfile suppresses a warning",
	);
	expect(
		r26DockerfileUnaccounted.failures.some((f) => f.id === "account_suppression_unaccounted:src/Dockerfile"),
	).toBe(true);
	// R27 #12: non-predicate suppression adjective inside an unknown spaced path must not credit a suffix match.
	expect(
		resolveClaimedPaths("./other/this is a disabled test.ts suppresses a warning", ["src/a", "src/test.ts"]),
	).toEqual(new Set());
	expect(
		resolveClaimedPaths("./other/this is a disabled test.ts suppresses a warning", [
			"src/a",
			"src/test.ts",
			"other/this is a disabled test.ts",
		]),
	).toEqual(new Set(["other/this is a disabled test.ts"]));
	expect(
		resolveClaimedPaths("./other/this is a disabled Dockerfile suppresses a warning", ["src/a", "src/Dockerfile"]),
	).toEqual(new Set());
	// R28 #12: non-predicate adjectives and multi-extension segments inside unknown spaced paths do not credit suffix matches.
	expect(
		resolveClaimedPaths("./other/this is a disabled legacy.spec test.ts suppresses a warning", [
			"src/a",
			"src/test.ts",
		]),
	).toEqual(new Set());
	const r28Unaccounted = checkSpacedSuppressions(
		["src/a", "src/test.ts"],
		"./other/this is a disabled legacy.spec test.ts suppresses a warning",
	);
	expect(r28Unaccounted.failures.some((f) => f.id === "account_suppression_unaccounted:src/test.ts")).toBe(true);
	expect(
		resolveClaimedPaths("./other/this is a disabled legacy.spec test.ts suppresses a warning", [
			"src/a",
			"src/test.ts",
			"other/this is a disabled legacy.spec test.ts",
		]),
	).toEqual(new Set(["other/this is a disabled legacy.spec test.ts"]));
	expect(
		resolveClaimedPaths("./other/this is a disabled legacy.spec disabled test.ts suppresses a warning", [
			"src/a",
			"src/test.ts",
		]),
	).toEqual(new Set());
	expect(
		resolveClaimedPaths("./other/my disabled legacy.spec test.ts suppresses a warning", ["src/a", "src/test.ts"]),
	).toEqual(new Set());
	expect(resolveClaimedPaths("./other/my legacy.spec test.ts suppresses a warning", ["src/a", "src/test.ts"])).toEqual(
		new Set(),
	);
	expect(resolveClaimedPaths("./other/this is a legacy.spec test.ts", ["src/a", "src/test.ts"])).toEqual(
		new Set(["src/test.ts"]),
	);
	expect(resolveClaimedPaths("./other/my widget.ts other.ts", ["src/widget.ts", "src/other.ts"])).toEqual(
		new Set(["src/other.ts"]),
	);
	// R29 #12: extension-prefix lookahead requires a clause predicate; non-stop-word known suffixes advance past intermediate verbs.
	const r29Unaccounted = checkSpacedSuppressions(["src/test.ts"], "./other/legacy.spec test.ts suppresses a warning");
	expect(r29Unaccounted.failures.some((f) => f.id === "account_suppression_unaccounted:src/test.ts")).toBe(true);
	expect(resolveClaimedPaths("./other/legacy.spec test.ts suppresses a warning", ["src/test.ts"])).toEqual(new Set());
	expect(resolveClaimedPaths("./other/legacy.spec is a test.ts suppresses a warning", ["src/test.ts"])).toEqual(
		new Set(),
	);
	expect(resolveClaimedPaths("./other/legacy.spec has test.ts disabled", ["src/test.ts"])).toEqual(
		new Set(["src/test.ts"]),
	);
	expect(resolveClaimedPaths("./other/legacy.spec test.ts", ["other/legacy.spec", "src/test.ts"])).toEqual(
		new Set(["other/legacy.spec", "src/test.ts"]),
	);
	expect(
		resolveClaimedPaths("./other/this is foo disabled test.ts suppresses a warning", ["src/foo", "src/test.ts"]),
	).toEqual(new Set());
	// R30 #12: suffix-only unknown relative prefixes before clause predicates do not credit following test.ts tokens.
	for (const [paths, claim] of [
		[["src/legacy.spec", "src/test.ts"], "./legacy.spec is a test.ts suppresses a warning"],
		[["src/dir/legacy.spec", "src/test.ts"], "./dir/legacy.spec is a test.ts suppresses a warning"],
		[["src/Dockerfile", "src/test.ts"], "./Dockerfile is a test.ts suppresses a warning"],
	] as const) {
		expect(resolveClaimedPaths(claim, paths)).toEqual(new Set());
		const r30Unaccounted = checkSpacedSuppressions(paths, claim);
		expect(r30Unaccounted.failures.some((f) => f.id === "account_suppression_unaccounted:src/test.ts")).toBe(true);
	}
	expect(
		resolveClaimedPaths("./src/legacy.spec is a test.ts suppresses a warning", ["src/legacy.spec", "src/test.ts"]),
	).toEqual(new Set(["src/legacy.spec", "src/test.ts"]));
	expect(resolveClaimedPaths("./legacy.spec has test.ts disabled", ["src/legacy.spec", "src/test.ts"])).toEqual(
		new Set(["src/test.ts"]),
	);
	// R31 #12: long non-predicate spaced prefixes and >6-token outer-loop spans must not credit trailing suffixes.
	{
		const longClaim = "./legacy.spec is a very old disabled legacy.spec test.ts suppresses a warning";
		expect(resolveClaimedPaths(longClaim, ["src/legacy.spec", "src/test.ts"])).toEqual(new Set());
		const longUnaccounted = checkSpacedSuppressions(["src/legacy.spec", "src/test.ts"], longClaim);
		expect(longUnaccounted.failures.some((f) => f.id === "account_suppression_unaccounted:src/test.ts")).toBe(true);
		expect(longUnaccounted.failures.some((f) => f.id === "account_suppression_unaccounted:src/legacy.spec")).toBe(
			true,
		);
		expect(
			resolveClaimedPaths(longClaim, [
				"legacy.spec is a very old disabled legacy.spec test.ts",
				"src/legacy.spec",
				"src/test.ts",
			]),
		).toEqual(new Set(["legacy.spec is a very old disabled legacy.spec test.ts"]));
		expect(
			resolveClaimedPaths("./other/one two three four five six seven test.ts suppresses a warning", ["src/test.ts"]),
		).toEqual(new Set());
		expect(
			resolveClaimedPaths("./legacy.spec one two three four five six seven test.ts suppresses a warning", [
				"src/legacy.spec",
				"src/test.ts",
			]),
		).toEqual(new Set());
		expect(
			resolveClaimedPaths("./legacy.spec is a very old helper; test.ts suppresses a warning", [
				"src/legacy.spec",
				"src/test.ts",
			]),
		).toEqual(new Set(["src/test.ts"]));
		expect(
			resolveClaimedPaths("./legacy.spec is a very old disabled legacy.spec test.ts suppresses widget.ts", [
				"src/legacy.spec",
				"src/test.ts",
				"src/widget.ts",
			]),
		).toEqual(new Set(["src/widget.ts"]));
		expect(
			resolveClaimedPaths("./src/legacy.spec is a very old disabled legacy.spec test.ts suppresses a warning", [
				"src/legacy.spec",
				"src/test.ts",
			]),
		).toEqual(new Set(["src/legacy.spec", "src/test.ts"]));
		expect(
			resolveClaimedPaths("./legacy.spec has a very old disabled test.ts disabled", [
				"src/legacy.spec",
				"src/test.ts",
			]),
		).toEqual(new Set(["src/test.ts"]));
		// R32 #12: conjunction boundaries (`but`, `and`, `whereas`) reset non-predicate spaced prefixes without breaking exact spaced filenames.
		for (const conjunction of ["but", "and", "whereas"] as const) {
			const conjClaim = `./legacy.spec is a very old generated file ${conjunction} test.ts suppresses a warning`;
			expect(resolveClaimedPaths(conjClaim, ["src/legacy.spec", "src/test.ts"])).toEqual(new Set(["src/test.ts"]));
			const conjAccount = checkSpacedSuppressions(["src/legacy.spec", "src/test.ts"], conjClaim);
			expect(conjAccount.failures.some((f) => f.id === "account_suppression_unaccounted:src/test.ts")).toBe(false);
			expect(conjAccount.failures.some((f) => f.id === "account_suppression_unaccounted:src/legacy.spec")).toBe(
				true,
			);
		}
		expect(
			resolveClaimedPaths("./other/foo and bar test.ts suppresses a warning", [
				"other/foo and bar test.ts",
				"src/test.ts",
			]),
		).toEqual(new Set(["other/foo and bar test.ts"]));
		expect(resolveClaimedPaths("./other/a but b.ts suppresses a warning", ["other/a but b.ts", "src/b.ts"])).toEqual(
			new Set(["other/a but b.ts"]),
		);
		// R37 #12: discourse adverbs inside bounded asides preserve the enclosing filename.
		for (const adverb of ["however", "therefore", "thus", "hence", "instead", "otherwise", "meanwhile", "though"]) {
			for (const ending of ["disabled and ignored test.ts", "disabled test.ts"]) {
				for (const predicate of ["suppresses", "only suppresses"]) {
					const filename = `other/this is a very old and legacy.spec ${ending}`;
					const claim = `./${filename}, ${adverb}, ${predicate} a warning`;
					const paths = ["src/legacy.spec", "src/test.ts"];
					expect(resolveClaimedPaths(claim, paths)).toEqual(new Set());
					for (const path of paths) {
						expect(
							checkSpacedSuppressions(paths, claim).failures.some(
								(f) => f.id === `account_suppression_unaccounted:${path}`,
							),
						).toBe(true);
					}
					expect(resolveClaimedPaths(claim, [filename, ...paths])).toEqual(new Set([filename]));
				}
			}
		}
		const insteadClaim =
			"./other/this is a very old and legacy.spec disabled test.ts, instead of failing, suppresses a warning";
		expect(resolveClaimedPaths(insteadClaim, ["src/legacy.spec", "src/test.ts"])).toEqual(new Set());
		for (const ending of [
			", however, test.ts suppresses",
			", however test.ts suppresses",
			", however, and test.ts suppresses",
			" but test.ts, however, suppresses",
		]) {
			const claim = `./legacy.spec is a very old generated file${ending} a warning`;
			const paths = ["src/legacy.spec", "src/test.ts"];
			expect(resolveClaimedPaths(claim, paths)).toEqual(new Set(["src/test.ts"]));
			const account = checkSpacedSuppressions(paths, claim);
			expect(account.failures.some((f) => f.id === "account_suppression_unaccounted:src/test.ts")).toBe(false);
			expect(account.failures.some((f) => f.id === "account_suppression_unaccounted:src/legacy.spec")).toBe(true);
		}
		// R33 #12: Case B withholding across conjunction/adjective tokens plus exact-spaced-file and independent-clause controls.
		for (const [paths, claim] of [
			[["src/test.ts"], "./other/this is yet another disabled test.ts suppresses a warning"],
			[["src/test.ts"], "./other/this is a very old and disabled test.ts suppresses a warning"],
			[
				["src/legacy.spec", "src/test.ts"],
				"./legacy.spec is a very old and disabled legacy.spec test.ts suppresses a warning",
			],
			[["src/test.ts"], "./other/this is yet test.ts suppresses a warning"],
			[["src/test.ts"], "./other/this is a before test.ts suppresses a warning"],
			[
				["src/legacy.spec", "src/test.ts"],
				"./other/this is a very old and legacy.spec test.ts suppresses a warning",
			],
			[
				["src/legacy.spec", "src/test.ts"],
				"./other/this is a very old and legacy.spec disabled test.ts suppresses a warning",
			],
			[
				["src/legacy.spec", "src/test.ts"],
				"./other/this is a very old and legacy.spec disabled and ignored test.ts suppresses a warning",
			],
			[
				["src/legacy.spec", "src/test.ts"],
				"./other/this is a very old and legacy.spec disabled and ignored test.ts suppresses, as expected, a warning",
			],
			[
				["src/legacy.spec", "src/test.ts"],
				"./other/this is a very old and legacy.spec disabled and ignored test.ts, as expected, suppresses a warning",
			],
			[
				["src/legacy.spec", "src/test.ts"],
				"./other/this is a very old and legacy.spec disabled and ignored test.ts, as expected, only suppresses a warning",
			],
			[
				["src/legacy.spec", "src/test.ts"],
				"./other/this is a very old and legacy.spec disabled test.ts, as expected, suppresses a warning",
			],
			[
				["src/legacy.spec", "src/test.ts"],
				"./other/this is a very old and legacy.spec disabled very old stale unused deprecated legacy flaky test.ts suppresses a warning",
			],
			[
				["src/test.ts"],
				"./other/this is a very old and disabled very old stale unused deprecated legacy flaky test.ts suppresses a warning",
			],
			[["src/test.ts"], "./other/my old and disabled test.ts suppresses a warning"],
		] as const) {
			expect(resolveClaimedPaths(claim, paths)).toEqual(new Set());
			const r33Unaccounted = checkSpacedSuppressions(paths, claim);
			for (const path of paths) {
				expect(r33Unaccounted.failures.some((f) => f.id === `account_suppression_unaccounted:${path}`)).toBe(true);
			}
		}
		for (const [paths, claim, expected] of [
			[
				["other/foo and bar test.ts", "src/test.ts"],
				"./other/foo and bar test.ts suppresses a warning",
				"other/foo and bar test.ts",
			],
			[["other/a but b.ts", "src/b.ts"], "./other/a but b.ts suppresses a warning", "other/a but b.ts"],
			[["other/a whereas b.ts", "src/b.ts"], "./other/a whereas b.ts suppresses a warning", "other/a whereas b.ts"],
			[
				["other/this is a very old and disabled test.ts", "src/test.ts"],
				"./other/this is a very old and disabled test.ts suppresses a warning",
				"other/this is a very old and disabled test.ts",
			],
			[
				["other/this is a very old and legacy.spec disabled and ignored test.ts", "src/test.ts"],
				"./other/this is a very old and legacy.spec disabled and ignored test.ts suppresses a warning",
				"other/this is a very old and legacy.spec disabled and ignored test.ts",
			],
			[
				["other/this is a very old and legacy.spec disabled and ignored test.ts", "src/test.ts"],
				"./other/this is a very old and legacy.spec disabled and ignored test.ts, as expected, suppresses a warning",
				"other/this is a very old and legacy.spec disabled and ignored test.ts",
			],
		] as const) {
			expect(resolveClaimedPaths(claim, paths)).toEqual(new Set([expected]));
			const exactAccount = checkSpacedSuppressions(paths, claim);
			expect(exactAccount.failures.some((f) => f.id === `account_suppression_unaccounted:${expected}`)).toBe(false);
			for (const other of paths) {
				if (other !== expected) {
					expect(exactAccount.failures.some((f) => f.id === `account_suppression_unaccounted:${other}`)).toBe(
						true,
					);
				}
			}
		}
		for (const [paths, claim, allowed, denied] of [
			[
				["src/legacy.spec", "src/test.ts"],
				"./legacy.spec is a very old generated file but src/test.ts suppresses a warning",
				["src/test.ts"],
				["src/legacy.spec"],
			],
			[
				["src/legacy.spec", "src/Dockerfile"],
				"./legacy.spec is a very old generated file but Dockerfile suppresses a warning",
				["src/Dockerfile"],
				["src/legacy.spec"],
			],
			[
				["src/legacy.spec", "src/test.ts", "src/widget.ts"],
				"./legacy.spec is a very old generated file but test.ts and widget.ts suppress warnings",
				["src/test.ts", "src/widget.ts"],
				["src/legacy.spec"],
			],
			[
				["src/legacy.spec", "src/test.ts"],
				"./legacy.spec is a very old generated file but test.ts, as expected, suppresses a warning",
				["src/test.ts"],
				["src/legacy.spec"],
			],
			[
				["src/legacy.spec", "src/test.ts"],
				"./legacy.spec is a very old generated file, test.ts suppresses a warning",
				["src/test.ts"],
				["src/legacy.spec"],
			],
			[
				["src/legacy.spec", "src/test.ts"],
				"./legacy.spec is a very old generated file, as expected, and test.ts suppresses a warning",
				["src/test.ts"],
				["src/legacy.spec"],
			],
		] as const) {
			expect(resolveClaimedPaths(claim, paths)).toEqual(new Set(allowed));
			const clauseAccount = checkSpacedSuppressions(paths, claim);
			for (const p of allowed) {
				expect(clauseAccount.failures.some((f) => f.id === `account_suppression_unaccounted:${p}`)).toBe(false);
			}
			for (const p of denied) {
				expect(clauseAccount.failures.some((f) => f.id === `account_suppression_unaccounted:${p}`)).toBe(true);
			}
		}
	}
});
