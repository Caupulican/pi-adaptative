import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, createEmptyUsage, type Model } from "@caupulican/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { PeerReviewController, type PeerReviewDependencies } from "../src/core/expert-routing/peer-review.ts";
import {
	capturePeerReviewContext,
	filterAdditionalVerificationScopes,
	resolvePeerReviewOperationCwd,
} from "../src/core/expert-routing/peer-review-context.ts";
import { peerReportFindingGroups } from "../src/core/expert-routing/peer-review-contract.ts";
import { PeerReviewJournal } from "../src/core/expert-routing/peer-review-journal.ts";
import { TypeSafeEvidenceMaterializer } from "../src/core/review/typesafe-evidence-materializer.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { findCandidateRepository } from "../src/core/system-one/candidate-snapshot.ts";
import { createSessionVerificationHost } from "../src/core/system-one/session-verification-host.ts";
import { VerificationCoordinator } from "../src/core/system-one/verification-coordinator.ts";
import {
	SemanticVerificationObligationTracker,
	VERIFICATION_OBLIGATIONS_CUSTOM_TYPE,
} from "../src/core/system-one/verification-obligations.ts";
import { createSessionVerificationStorage } from "../src/core/system-one/verification-session-storage.ts";
import { createPeerReviewToolDefinition } from "../src/core/tools/peer-review.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

function initGitRepo(dir: string, filename: string, content: string): string {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, filename), content, "utf8");
	execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return realpathSync(dir);
}

const leadModel: Model<Api> = {
	id: "lead",
	name: "Lead",
	api: "openai-completions",
	provider: "fixture",
	baseUrl: "https://unused.invalid",
	input: ["text"],
	reasoning: true,
	contextWindow: 32_000,
	maxTokens: 8_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const peerModel = { ...leadModel, id: "reviewer", name: "Reviewer" };

describe("cross-repo peer verification scope, recovery, and storage compaction", () => {
	it("infers sibling repository scope for peer review and resolves cross-repo repairs and systemone evidence", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-cross-repo-verify-"));
		try {
			const sessionRepo = initGitRepo(join(root, "pi-adaptative"), "app.ts", "export const ok = true;\n");
			const siblingRepo = initGitRepo(join(root, "BinaryAnalysis"), "analyzer.py", "def analyze():\n    return 1\n");

			expect(
				resolvePeerReviewOperationCwd(
					{ cwd: "../BinaryAnalysis", evidence: "def analyze(): return 1" },
					sessionRepo,
				),
			).toBe(siblingRepo);
			expect(
				resolvePeerReviewOperationCwd(
					{
						newlyModifiedFiles: ["../BinaryAnalysis/analyzer.py"],
						evidence: "def analyze(): return 1",
					},
					sessionRepo,
				),
			).toBe(siblingRepo);
			expect(
				resolvePeerReviewOperationCwd(
					{ evidence: "See ../BinaryAnalysis/analyzer.py:1 -> def analyze(): return 1" },
					sessionRepo,
				),
			).toBe(siblingRepo);
			expect(
				resolvePeerReviewOperationCwd(
					{ newlyModifiedFiles: ["app.ts"], evidence: "export const ok = true;" },
					sessionRepo,
				),
			).toBeUndefined();

			const manager = SessionManager.inMemory(ownerSessionStorageRoots(sessionRepo));
			const host = createSessionVerificationHost(
				() => manager,
				() => sessionRepo,
			);
			for (const cwd of ["../BinaryAnalysis", ".."]) {
				expect(await host.captureCandidate(cwd)).toEqual(host.getCandidate(cwd));
			}
			expect(host.getCandidate("..")).toMatchObject({ kind: "outcome", scope: realpathSync(root) });
			const judge = vi.fn(async (_state: Record<string, unknown>, questions: Record<string, unknown>) => {
				if ("verification_operation_safe" in questions) {
					return {
						id: "op-judge",
						answers: {
							verification_operation_safe: { noul: 0.98 },
							verification_recovery_mixed_with_progress: { noul: 0.02 },
							verification_operation_effects_missing: { noul: 0.02 },
							verification_operation_independence_unproven: { noul: 0.02 },
						},
					};
				}
				return {
					id: "res-judge",
					answers: {
						verification_resolution_valid: { noul: 0.99 },
						reproduction_addresses_finding: { choice: "addresses", probabilities: { addresses: 0.99 } },
						repair_addresses_cause: { choice: "addresses_cause", probabilities: { addresses_cause: 0.99 } },
						recheck_covers_required_behavior: {
							choice: "covers_required_behavior",
							probabilities: { covers_required_behavior: 0.99 },
						},
					},
				};
			});
			const coordinator = new VerificationCoordinator(host, judge);
			const settings = SettingsManager.inMemory({
				advisor: { model: `${peerModel.provider}/${peerModel.id}`, thinkingLevel: "high" },
			});
			const journal = new PeerReviewJournal(() => manager);
			const report = {
				verdict: "findings" as const,
				summary: "analyzer.py returns 1 instead of 2",
				findings: [
					{
						summary: "Wrong constant in analyzer.py",
						evidence: "return 1",
						requiredCheck: "Return 2 and verify analyzer.py",
					},
				],
				limitations: [],
			};
			const deps: PeerReviewDependencies = {
				getLead: () => ({ model: leadModel, thinkingLevel: "low" }),
				getModels: () => [leadModel, peerModel],
				getAdvisorSettings: () => ({
					...settings.getAdvisorSettings(),
					revision: settings.getAdvisorSettingsRevision(),
				}),
				subscribeAdvisorSettings: (fn) => settings.subscribeChanges(fn),
				hasAuth: () => true,
				isExhausted: () => false,
				getJudge: () => undefined,
				runCompletion: async () => ({
					text: JSON.stringify(report),
					usage: createEmptyUsage(),
					stopReason: "stop",
					messages: [],
				}),
				requestVerification: (reportId, findings, evidenceGaps, operationCwd) => {
					const groups = peerReportFindingGroups(findings, evidenceGaps);
					if (groups.length > 0) coordinator.requireReport(reportId, groups, operationCwd);
				},
				releaseVerification: (reportId) => coordinator.releaseReport(reportId),
				reconcileVerification: (retained, inconsistent) =>
					coordinator.reconcileReports("peer_review:", retained, inconsistent),
				runtime: {
					isRoot: () => true,
					isSystemOneEnabled: () => true,
					openVerificationCount: () => coordinator.status().obligations.length,
					getCwd: () => sessionRepo,
					journal,
					hasBranchEntry: (id) => manager.getBranch().some((entry) => entry.id === id),
					captureContext: (signal, options) =>
						capturePeerReviewContext(
							{
								getSessionManager: () => manager,
								getGoal: () => undefined,
								getCwd: () => sessionRepo,
								isCurrent: () => true,
								isSystemOneEnabled: () => true,
							},
							signal,
							options,
						),
				},
			};
			const controller = new PeerReviewController(deps);
			const peerTool = createPeerReviewToolDefinition(controller, () => coordinator);
			expect(peerTool.description).toContain("acknowledge");
			expect(peerTool.description).toContain("resolve");

			const reviewed = await controller.review({
				stage: "delivery",
				objective: "Fix BinaryAnalysis analyzer",
				artifact: "def analyze():\n    return 1\n",
				evidence: "File ../BinaryAnalysis/analyzer.py:\ndef analyze():\n    return 1",
				newlyModifiedFiles: ["../BinaryAnalysis/analyzer.py"],
			});
			expect(reviewed.status).toBe("reviewed");

			const obligations = coordinator.status().obligations;
			expect(obligations).toHaveLength(1);
			expect(obligations[0]?.scope).toBe(siblingRepo);

			// Operations in sessionRepo are NOT locked out by obligations scoped to siblingRepo.
			await expect(
				coordinator.checkOperation({ tool: "edit", args: { path: "app.ts" }, cwd: sessionRepo, nativeTool: true }),
			).resolves.toBeUndefined();
			await expect(
				coordinator.checkOperation({
					tool: "bash",
					args: { command: "npm test" },
					cwd: sessionRepo,
					nativeTool: true,
				}),
			).resolves.toBeUndefined();
			await expect(
				coordinator.checkOperation({
					tool: "goal",
					args: { action: "start", goalId: "g1", userGoal: "work in sessionRepo" },
					cwd: sessionRepo,
				}),
			).resolves.toBeUndefined();

			// Cross-repo recovery operations and peer/python/sed are admitted cleanly.
			await expect(
				coordinator.checkOperation({
					tool: "peer",
					args: { action: "recover_result" },
					cwd: sessionRepo,
				}),
			).resolves.toBeUndefined();
			await expect(
				coordinator.checkOperation({
					tool: "peer",
					args: { action: "review", review: { cwd: "../BinaryAnalysis" } },
					cwd: sessionRepo,
				}),
			).resolves.toBeUndefined();
			await expect(
				coordinator.checkOperation({
					tool: "python",
					args: { code: "print(1)", cwd: siblingRepo },
					cwd: sessionRepo,
					nativeTool: true,
				}),
			).resolves.toBeUndefined();
			await expect(
				coordinator.checkOperation({
					tool: "bash",
					args: { command: "sed -n '1,5p' ../BinaryAnalysis/analyzer.py" },
					cwd: sessionRepo,
					nativeTool: true,
				}),
			).resolves.toBeUndefined();
			await expect(
				coordinator.checkOperation({
					tool: "bash",
					args: { command: "git -C ../BinaryAnalysis push" },
					cwd: sessionRepo,
					nativeTool: true,
				}),
			).rejects.toThrow("same_lane_verification_required");

			// Materializer allows siblingRepo files when wired with active obligation scopes.
			const materializer = new TypeSafeEvidenceMaterializer({
				getCwd: () => sessionRepo,
				getAdditionalScopes: () => coordinator.status().obligations.map((item) => item.scope),
			});
			const materialized = await materializer.materialize(["file:../BinaryAnalysis/analyzer.py"]);
			expect(materialized.state.sources[0]?.content).toContain("return 1");
			await expect(materializer.materialize(["file:/etc/passwd"])).rejects.toThrow(/outside the task directory/);

			// Cross-repo reproduction -> repair -> recheck -> resolve succeeds on siblingRepo candidate.
			const reproId = await coordinator.beginCall(undefined, "read", sessionRepo, undefined, {
				path: "../BinaryAnalysis/analyzer.py",
			});
			await coordinator.finishCall({
				callId: reproId,
				tool: "read",
				args: { path: "../BinaryAnalysis/analyzer.py" },
				output: { content: [{ type: "text", text: "return 1" }] },
				succeeded: true,
			});
			const repairCallId = await coordinator.beginCall(undefined, "edit", sessionRepo, undefined, {
				path: "../BinaryAnalysis/analyzer.py",
			});
			writeFileSync(join(siblingRepo, "analyzer.py"), "def analyze():\n    return 2\n", "utf8");
			await coordinator.finishCall({
				callId: repairCallId,
				tool: "edit",
				args: { path: "../BinaryAnalysis/analyzer.py" },
				output: { content: [{ type: "text", text: "updated" }] },
				succeeded: true,
			});
			const recheckCallId = await coordinator.beginCall(undefined, "read", sessionRepo, undefined, {
				path: "../BinaryAnalysis/analyzer.py",
			});
			await coordinator.finishCall({
				callId: recheckCallId,
				tool: "read",
				args: { path: "../BinaryAnalysis/analyzer.py" },
				output: { content: [{ type: "text", text: "return 2" }] },
				succeeded: true,
			});
			const receipts = coordinator.status().receipts;
			expect(receipts).toHaveLength(3);
			expect(receipts[1]!.candidateBefore).not.toBe(receipts[1]!.candidateAfter);
			const resolved = await coordinator.resolve({
				id: obligations[0]!.id,
				disposition: "repaired",
				evidence: [
					{ receiptId: receipts[0]!.id, role: "reproduction" },
					{ receiptId: receipts[1]!.id, role: "repair" },
					{ receiptId: receipts[2]!.id, role: "recheck" },
				],
			});
			expect(resolved).toMatchObject({ status: "resolved", resolved: true });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("omits unchanged snapshot fields in v2 deltas, caps read receipts, and deduplicates no-op reads", () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
		const storage = createSessionVerificationStorage(() => manager);
		let nextId = 1;
		const tracker = new SemanticVerificationObligationTracker(storage, {
			createId: () => `id-${nextId++}`,
			now: () => "2026-12-08T00:00:00.000Z",
		});
		const receiverId = manager.getSessionId();
		tracker.open({
			source: "peer_review",
			reason: "Inspect bounded output and delta storage",
			receiverId,
			candidateKind: "repository",
			candidateId: "cand-a",
			scope: "/repo",
		});

		// Identical no-op read on the same candidate is deduplicated without appending a new entry.
		const firstRead = tracker.recordReceipt({
			callId: "call-1",
			receiverId,
			candidateBefore: "cand-a",
			candidateAfter: "cand-a",
			succeeded: true,
			tool: "read",
			args: { path: "foo.ts" },
			output: { content: [{ type: "text", text: "short body" }], details: { truncation: false } },
		});
		const entriesAfterFirst = manager
			.getBranch()
			.filter((e) => e.type === "custom" && e.customType === VERIFICATION_OBLIGATIONS_CUSTOM_TYPE);
		const dupRead = tracker.recordReceipt({
			callId: "call-2",
			receiverId,
			candidateBefore: "cand-a",
			candidateAfter: "cand-a",
			succeeded: true,
			tool: "read",
			args: { path: "foo.ts" },
			output: { content: [{ type: "text", text: "short body" }], details: { truncation: false } },
		});
		expect(dupRead).toBe(firstRead);
		const entriesAfterDup = manager
			.getBranch()
			.filter((e) => e.type === "custom" && e.customType === VERIFICATION_OBLIGATIONS_CUSTOM_TYPE);
		expect(entriesAfterDup).toHaveLength(entriesAfterFirst.length);

		// Oversized read/grep payloads are stripped of details bloat and capped below 12 KB.
		tracker.recordReceipt({
			callId: "call-big",
			receiverId,
			candidateBefore: "cand-a",
			candidateAfter: "cand-a",
			succeeded: true,
			tool: "grep",
			args: { pattern: "foo" },
			output: { content: [{ type: "text", text: "a".repeat(12_000) }], details: { extra: "b".repeat(8_000) } },
		});
		const bigReceipt = tracker.readReceipts().at(-1)!;
		expect(bigReceipt.output.length).toBeLessThanOrEqual(2_000);
		expect(bigReceipt.truncated).toBe(true);

		// Write > 40 unique receipts and verify v2 deltas omit unchanged obligations/judgedTokens and stay delta-encoded past 32.
		for (let index = 0; index < 45; index++) {
			tracker.recordReceipt({
				callId: `call-batch-${index}`,
				receiverId,
				candidateBefore: "cand-a",
				candidateAfter: "cand-a",
				succeeded: true,
				tool: "bash",
				args: { command: `check-${index}` },
				output: { content: [{ type: "text", text: `ok-${index}` }] },
			});
		}
		const customEntries = manager
			.getBranch()
			.filter((e) => e.type === "custom" && e.customType === VERIFICATION_OBLIGATIONS_CUSTOM_TYPE);
		const latestEntry = customEntries.at(-1)!;
		expect(latestEntry.type === "custom" && latestEntry.data).toMatchObject({ version: 2 });
		if (latestEntry.type === "custom") {
			const data = latestEntry.data as Record<string, unknown>;
			expect(data.obligations).toBeUndefined();
			expect(data.judgedTokens).toBeUndefined();
			expect(data.reportRegistrations).toBeUndefined();
		}

		// Cold reload reconstructs exact state across the delta chain.
		const reloaded = createSessionVerificationStorage(() => manager).readRecords(receiverId);
		expect(reloaded?.obligations).toHaveLength(1);
		expect(reloaded?.receipts.at(-1)?.args).toContain("check-44");
	});

	it("routes python through judge when obligations are open and rejects unsafe python", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-python-judge-"));
		try {
			const sessionRepo = initGitRepo(join(root, "pi-adaptative"), "app.ts", "export const ok = true;\n");
			const siblingRepo = initGitRepo(join(root, "BinaryAnalysis"), "analyzer.py", "def analyze():\n    return 1\n");
			const manager = SessionManager.inMemory(ownerSessionStorageRoots(sessionRepo));
			const host = createSessionVerificationHost(
				() => manager,
				() => sessionRepo,
			);
			let allowPython = true;
			const judge = vi.fn(async () => ({
				id: "op-judge",
				answers: {
					verification_operation_safe: { noul: allowPython ? 0.98 : 0.05 },
					verification_recovery_mixed_with_progress: { noul: 0.02 },
					verification_operation_effects_missing: { noul: 0.02 },
					verification_operation_independence_unproven: { noul: 0.02 },
				},
			}));
			const coordinator = new VerificationCoordinator(host, judge);
			coordinator.requireReport(
				"peer_review:p1",
				[{ source: "peer_review", reasons: ["Fix analyzer.py"] }],
				siblingRepo,
			);

			await expect(
				coordinator.checkOperation({
					tool: "python",
					args: { code: "print(1)", cwd: siblingRepo },
					cwd: sessionRepo,
					nativeTool: true,
				}),
			).resolves.toBeDefined();
			expect(judge).toHaveBeenCalledTimes(1);

			allowPython = false;
			await expect(
				coordinator.checkOperation({
					tool: "python",
					args: { code: "import subprocess; subprocess.run(['git', 'push'])", cwd: siblingRepo },
					cwd: sessionRepo,
					nativeTool: true,
				}),
			).rejects.toThrow("same_lane_verification_required");
			expect(judge).toHaveBeenCalledTimes(2);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("prevents incidental evidence paths, disallowed roots, and explicit overrides from mis-scoping sessionRepo", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-scope-guard-"));
		try {
			const sessionRepo = initGitRepo(join(root, "pi-adaptative"), "app.ts", "export const ok = true;\n");
			const siblingRepo = initGitRepo(join(root, "BinaryAnalysis"), "analyzer.py", "def analyze():\n    return 1\n");
			const symlinkRepo = join(root, "pi-adaptative-link");
			symlinkSync(sessionRepo, symlinkRepo);

			const nested = join(siblingRepo, "nested");
			mkdirSync(join(nested, ".git"), { recursive: true });
			const file = join(nested, "input.ts");
			writeFileSync(file, "");
			expect(findCandidateRepository(nested)).toBe(siblingRepo);
			expect(resolvePeerReviewOperationCwd({ cwd: file, evidence: "" }, sessionRepo)).toBe(siblingRepo);
			writeFileSync(join(nested, ".git", "HEAD"), "ref: refs/heads/main");
			expect(resolvePeerReviewOperationCwd({ cwd: file, evidence: "" }, sessionRepo)).toBe(nested);

			// Incidental external path in evidence (weight 1) must not beat newlyModifiedFiles in sessionRepo (weight 4).
			expect(
				resolvePeerReviewOperationCwd(
					{
						newlyModifiedFiles: ["app.ts"],
						evidence: "See ../BinaryAnalysis/analyzer.py:1 and /etc/hosts",
					},
					sessionRepo,
				),
			).toBeUndefined();

			// Evidence-only non-repo outcome paths (e.g. /etc/hosts or /tmp/...) must not redirect scope.
			expect(
				resolvePeerReviewOperationCwd(
					{ evidence: "Checked /etc/hosts and /tmp/nonexistent-dir/out.log" },
					sessionRepo,
				),
			).toBeUndefined();

			// Explicit "/" and OS system roots are rejected; explicit cwd cannot override newlyModifiedFiles inside sessionRepo.
			expect(resolvePeerReviewOperationCwd({ cwd: "/", evidence: "ok" }, sessionRepo)).toBeUndefined();
			expect(resolvePeerReviewOperationCwd({ scope: "/etc", evidence: "ok" }, sessionRepo)).toBeUndefined();
			expect(
				resolvePeerReviewOperationCwd(
					{ cwd: "../BinaryAnalysis", newlyModifiedFiles: ["app.ts"], evidence: "ok" },
					sessionRepo,
				),
			).toBeUndefined();

			// Symlinked sessionCwd matches realpathed cwd.
			expect(resolvePeerReviewOperationCwd({ cwd: sessionRepo, evidence: "ok" }, symlinkRepo)).toBeUndefined();

			// Materializer additional-scope filter drops "/" and unregistered outcome paths while keeping repo scopes.
			expect(
				filterAdditionalVerificationScopes([
					{ candidateKind: "outcome", scope: "/" },
					{ candidateKind: "outcome", scope: "/tmp/unrelated" },
					{ candidateKind: "repository", scope: siblingRepo },
				]),
			).toEqual([siblingRepo]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("persists operationCwd on PeerReviewReceipt across reload for completion, acknowledge, and disposeAttempt", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-peer-reload-cwd-"));
		try {
			const sessionRepo = initGitRepo(join(root, "pi-adaptative"), "app.ts", "export const ok = true;\n");
			const siblingRepo = initGitRepo(join(root, "BinaryAnalysis"), "analyzer.py", "def analyze():\n    return 1\n");
			const manager = SessionManager.inMemory(ownerSessionStorageRoots(sessionRepo));
			const host = createSessionVerificationHost(
				() => manager,
				() => sessionRepo,
			);
			const coordinator = new VerificationCoordinator(host, async () => ({
				id: "judge",
				answers: { verification_operation_safe: { noul: 0.98 } },
			}));
			const settings = SettingsManager.inMemory({
				advisor: { model: `${peerModel.provider}/${peerModel.id}`, thinkingLevel: "high" },
			});
			const journal = new PeerReviewJournal(() => manager);
			const capturedOperationCwds: Array<string | undefined> = [];
			const requestedOperationCwds: Array<string | undefined> = [];
			let failVerificationRegistration = true;
			let activeReport: {
				verdict: "findings" | "no_findings" | "insufficient_evidence";
				summary: string;
				findings: { summary: string; evidence: string; requiredCheck: string }[];
				limitations: string[];
			} = {
				verdict: "findings",
				summary: "analyzer.py needs a fix",
				findings: [{ summary: "Wrong return", evidence: "return 1", requiredCheck: "Return 2" }],
				limitations: [],
			};
			let stopReason: "stop" | "error" = "stop";
			const makeDeps = (): PeerReviewDependencies => ({
				getLead: () => ({ model: leadModel, thinkingLevel: "low" }),
				getModels: () => [leadModel, peerModel],
				getAdvisorSettings: () => ({
					...settings.getAdvisorSettings(),
					revision: settings.getAdvisorSettingsRevision(),
				}),
				subscribeAdvisorSettings: (fn) => settings.subscribeChanges(fn),
				hasAuth: () => true,
				isExhausted: () => false,
				getJudge: () => undefined,
				runCompletion: async () => ({
					text: JSON.stringify(activeReport),
					usage: createEmptyUsage(),
					stopReason,
					...(stopReason === "error" ? { errorMessage: "transient error" } : {}),
					messages: [],
				}),
				requestVerification: (reportId, findings, evidenceGaps, operationCwd) => {
					requestedOperationCwds.push(operationCwd);
					if (failVerificationRegistration) throw new Error("registration paused");
					const groups = peerReportFindingGroups(findings, evidenceGaps);
					if (groups.length > 0) coordinator.requireReport(reportId, groups, operationCwd);
				},
				releaseVerification: (reportId) => coordinator.releaseReport(reportId),
				reconcileVerification: (retained, inconsistent) =>
					coordinator.reconcileReports("peer_review:", retained, inconsistent),
				runtime: {
					isRoot: () => true,
					isSystemOneEnabled: () => true,
					openVerificationCount: () => coordinator.status().obligations.length,
					getCwd: () => sessionRepo,
					journal,
					hasBranchEntry: (id) => manager.getBranch().some((entry) => entry.id === id),
					captureContext: (signal, options) => {
						capturedOperationCwds.push(options?.operationCwd);
						return capturePeerReviewContext(
							{
								getSessionManager: () => manager,
								getGoal: () => ({
									goalId: "g-sibling",
									userGoal: "Fix sibling",
									status: "active",
									requirements: [],
									evidence: [],
									events: [],
									createdAt: "2026-12-08T00:00:00.000Z",
									updatedAt: "2026-12-08T00:00:00.000Z",
									lastProgressAt: "2026-12-08T00:00:00.000Z",
									stallTurns: 0,
								}),
								getCwd: () => sessionRepo,
								isCurrent: () => true,
								isSystemOneEnabled: () => true,
							},
							signal,
							options,
						);
					},
				},
			});

			// Initial controller records a sibling-repo review while requestVerification fails (verificationRecorded stays false).
			const initial = new PeerReviewController(makeDeps());
			const initialResult = await initial.review({
				stage: "delivery",
				objective: "Fix BinaryAnalysis",
				artifact: "def analyze():\n    return 1\n",
				evidence: "File ../BinaryAnalysis/analyzer.py:\ndef analyze():\n    return 1",
				newlyModifiedFiles: ["../BinaryAnalysis/analyzer.py"],
			});
			expect(initialResult.status).toBe("reviewed");
			expect(journal.read().at(-1)?.operationCwd).toBe(siblingRepo);

			// Reload controller (fresh instance, empty in-memory operationCwds) and acknowledge with siblingRepo operationCwd.
			const reloaded = new PeerReviewController(makeDeps());
			capturedOperationCwds.length = 0;
			await expect(
				reloaded.acknowledge(initialResult.reviewKey!, "Verified fix in siblingRepo"),
			).resolves.toMatchObject({
				status: "acknowledged",
			});
			expect(capturedOperationCwds).toEqual([siblingRepo]);

			// Record an unavailable attempt on siblingRepo, then reload and disposeAttempt: captureContext receives siblingRepo.
			stopReason = "error";
			const failedAttempt = await initial.review({
				stage: "delivery",
				objective: "Retry BinaryAnalysis",
				artifact: "def analyze():\n    return 1\n",
				evidence: "File ../BinaryAnalysis/analyzer.py:\ndef analyze():\n    return 1",
				newlyModifiedFiles: ["../BinaryAnalysis/analyzer.py"],
			});
			expect(failedAttempt.status).toBe("unavailable");
			const reloadedAfterFail = new PeerReviewController(makeDeps());
			capturedOperationCwds.length = 0;
			await expect(
				reloadedAfterFail.disposeAttempt(failedAttempt.reviewKey!, "Retrying after transient error"),
			).resolves.toMatchObject({ status: "attempt_disposed" });
			expect(capturedOperationCwds).toEqual([siblingRepo]);

			// Test reviewCompletion after reload registers unrecorded siblingRepo findings with siblingRepo operationCwd.
			stopReason = "stop";
			activeReport = {
				verdict: "findings",
				summary: "Followup finding",
				findings: [{ summary: "Still needs check", evidence: "return 1", requiredCheck: "Check siblingRepo" }],
				limitations: [],
			};
			const unrecorded = await initial.review({
				stage: "delivery",
				objective: "Second review",
				artifact: "def analyze():\n    return 1\n",
				evidence: "File ../BinaryAnalysis/analyzer.py:\ndef analyze():\n    return 1",
				newlyModifiedFiles: ["../BinaryAnalysis/analyzer.py"],
			});
			expect(unrecorded.status).toBe("reviewed");
			// Also obtain a clean delivery review for sessionRepo so reviewCompletion enters obligation reconciliation.
			activeReport = {
				verdict: "no_findings",
				summary: "Session repo ok",
				findings: [],
				limitations: [],
			};
			const sessionReview = await initial.review({
				stage: "delivery",
				objective: "Verify sessionRepo",
				artifact: "export const ok = true;\n",
				evidence: "app.ts: export const ok = true;",
				newlyModifiedFiles: ["app.ts"],
			});
			expect(sessionReview.status).toBe("reviewed");
			failVerificationRegistration = false;
			requestedOperationCwds.length = 0;
			const reloadedForCompletion = new PeerReviewController(makeDeps());
			const sessionRev = execFileSync("git", ["rev-parse", "HEAD"], { cwd: sessionRepo, encoding: "utf8" }).trim();
			const completion = await reloadedForCompletion.reviewCompletion({
				objectiveId: "g-sibling",
				sourceRevision: sessionRev,
			});
			expect(completion.passed).toBe(false);
			expect(requestedOperationCwds).toEqual([siblingRepo]);
			expect(coordinator.status().obligations.at(-1)?.scope).toBe(siblingRepo);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rolls over v2 delta chain at depth 255->256 to a v1 checkpoint and round-trips explicit [] clearing", () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
		const storage = createSessionVerificationStorage(() => manager);
		const branchKey = storage.getBranchKey();
		const receiverId = manager.getSessionId();
		storage.appendRecord(branchKey, {
			version: 1,
			branchKey,
			sequence: 0,
			evidenceRevision: 0,
			obligations: [],
			receipts: [],
			judgedTokens: [],
			reportRegistrations: [{ id: "peer_review:k1", receiverId, digest: "digest-1" }],
		});
		// Clear reportRegistrations explicitly to [] on sequence 1, verify delta preserves [] across reload.
		storage.appendRecord(branchKey, {
			version: 1,
			branchKey,
			sequence: 1,
			evidenceRevision: 0,
			obligations: [],
			receipts: [],
			judgedTokens: [],
			reportRegistrations: [],
		});
		const entriesAfterClear = manager
			.getBranch()
			.filter((e) => e.type === "custom" && e.customType === VERIFICATION_OBLIGATIONS_CUSTOM_TYPE);
		const clearEntry = entriesAfterClear.at(-1)!;
		expect(clearEntry.type === "custom" && clearEntry.data).toMatchObject({
			version: 2,
			depth: 1,
			reportRegistrations: [],
		});
		expect(createSessionVerificationStorage(() => manager).readRecords(branchKey)?.reportRegistrations).toEqual([]);

		// Advance to depth 255 (sequence 255) then verify sequence 256 rolls over to a v1 checkpoint.
		for (let seq = 2; seq <= 255; seq++) {
			storage.appendRecord(branchKey, {
				version: 1,
				branchKey,
				sequence: seq,
				evidenceRevision: 0,
				obligations: [],
				receipts: [
					{
						id: `r-${seq}`,
						callId: `c-${seq}`,
						receiverId,
						candidateBefore: "cand-a",
						candidateAfter: "cand-a",
						succeeded: true,
						tool: "read",
						args: `{"seq":${seq}}`,
						output: "ok",
						truncated: false,
						sequence: seq,
						createdAt: "2026-12-08T00:00:00.000Z",
					},
				],
				judgedTokens: [],
				reportRegistrations: [],
			});
		}
		const at255 = manager
			.getBranch()
			.filter((e) => e.type === "custom" && e.customType === VERIFICATION_OBLIGATIONS_CUSTOM_TYPE)
			.at(-1)!;
		expect(at255.type === "custom" && at255.data).toMatchObject({ version: 2, depth: 255, sequence: 255 });

		storage.appendRecord(branchKey, {
			version: 1,
			branchKey,
			sequence: 256,
			evidenceRevision: 0,
			obligations: [],
			receipts: [],
			judgedTokens: [],
			reportRegistrations: [],
		});
		const at256 = manager
			.getBranch()
			.filter((e) => e.type === "custom" && e.customType === VERIFICATION_OBLIGATIONS_CUSTOM_TYPE)
			.at(-1)!;
		expect(at256.type === "custom" && at256.data).toMatchObject({ version: 1, sequence: 256 });

		storage.appendRecord(branchKey, {
			version: 1,
			branchKey,
			sequence: 257,
			evidenceRevision: 0,
			obligations: [],
			receipts: [],
			judgedTokens: [],
			reportRegistrations: [],
		});
		const at257 = manager
			.getBranch()
			.filter((e) => e.type === "custom" && e.customType === VERIFICATION_OBLIGATIONS_CUSTOM_TYPE)
			.at(-1)!;
		expect(at257.type === "custom" && at257.data).toMatchObject({ version: 2, depth: 1, sequence: 257 });
		expect(createSessionVerificationStorage(() => manager).readRecords(branchKey)?.sequence).toBe(257);
	});
});
