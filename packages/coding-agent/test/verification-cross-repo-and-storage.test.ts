import "./setup-tool-catalog.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, createEmptyUsage, type Model } from "@caupulican/pi-ai";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { PeerReviewController, type PeerReviewDependencies } from "../src/core/expert-routing/peer-review.ts";
import {
	capturePeerReviewContext,
	filterAdditionalVerificationScopes,
	resolvePeerReviewOperationCwd,
} from "../src/core/expert-routing/peer-review-context.ts";
import { PeerReviewJournal } from "../src/core/expert-routing/peer-review-journal.ts";
import { PeerSessionStore } from "../src/core/expert-routing/peer-session-store.ts";
import { TypeSafeEvidenceMaterializer } from "../src/core/review/typesafe-evidence-materializer.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { findCandidateRepository } from "../src/core/system-one/candidate-snapshot.ts";
import {
	createSessionVerificationHost,
	wrapToolWithVerification,
} from "../src/core/system-one/session-verification-host.ts";
import { VerificationCoordinator } from "../src/core/system-one/verification-coordinator.ts";
import {
	captureVerificationArguments,
	normalizeSnapshot,
	SemanticVerificationObligationTracker,
	VERIFICATION_OBLIGATIONS_CUSTOM_TYPE,
} from "../src/core/system-one/verification-obligations.ts";
import { createSessionVerificationStorage } from "../src/core/system-one/verification-session-storage.ts";
import { createPeerReviewToolDefinition } from "../src/core/tools/peer-review.ts";
import { harnessLog } from "../src/kernel/harness-log.ts";
import { SessionMutationBusyError } from "../src/kernel/session/session-append-order.ts";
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
	return realpathSync.native(dir);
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

function operationFixture(manager = SessionManager.inMemory(ownerSessionStorageRoots(tmpdir()))) {
	const scope = join(tmpdir(), "receipt-root");
	const host = createSessionVerificationHost(
		() => manager,
		() => scope,
	);
	const candidate = { scope, kind: "repository" as const, id: "initial" };
	const lookup = vi.spyOn(host, "getCandidate").mockReturnValue(candidate);
	vi.spyOn(host, "getCandidateScope").mockReturnValue(scope);
	const capture = vi.spyOn(host, "captureCandidate").mockResolvedValue(candidate);
	const judge = vi.fn(async () => ({ id: "unused", answers: {} }));
	const coordinator = new VerificationCoordinator(host, judge);
	const operation = { tool: "edit", cwd: scope, args: { path: "input.ts" } };
	const result = { content: [], details: {} };
	return { manager, scope, host, candidate, lookup, capture, judge, coordinator, operation, result };
}

function deferVerificationWrite(host: ReturnType<typeof createSessionVerificationHost>, beforeCommit: () => void) {
	vi.spyOn(host.storage, "appendRecord").mockImplementationOnce(() => {
		throw new SessionMutationBusyError();
	});
	const admit = host.queueMutation!;
	host.queueMutation = (commit) => {
		beforeCommit();
		return admit(commit);
	};
}

describe("cross-repo peer verification scope, recovery, and storage compaction", () => {
	it("resolves scope without a snapshot and captures evidence once on each side of the operation", async () => {
		const { scope, host, candidate, lookup, capture, judge, coordinator, result } = operationFixture();
		const other = join(tmpdir(), "receipt-other");
		await coordinator.syncCompletionFindings([], "empty", true);
		expect(lookup).not.toHaveBeenCalled();
		coordinator.requireReport("peer_review:receipt", [{ source: "peer_review", reasons: ["verify the result"] }]);
		const read = vi.spyOn(host.storage, "readRecords");
		const before = coordinator.status();
		expect(before.obligations).toHaveLength(1);
		expect(read).toHaveBeenCalledTimes(1);
		const args = { path: join(other, "input.ts") };
		await coordinator.executeOperation({ tool: "edit", args, cwd: scope, nativeTool: true }, async (input) => {
			expect(capture).toHaveBeenCalledExactlyOnceWith(scope);
			expect(host.getCandidateScope).toHaveBeenCalledExactlyOnceWith(scope);
			input.path = "executor mutation";
			capture.mockResolvedValue({ ...candidate, id: "changed" });
			return result;
		});
		expect(capture).toHaveBeenCalledTimes(2);
		expect(args.path).toBe(join(other, "input.ts"));
		expect(before.receipts).toEqual([]);
		expect(coordinator.status().receipts).toMatchObject([
			{ candidateBefore: "initial", candidateAfter: "changed", args: JSON.stringify(args) },
		]);
		vi.mocked(host.getCandidateScope).mockReturnValue(other);
		expect(await coordinator.executeOperation({ tool: "read", args, cwd: other }, async () => result)).toBe(result);
		expect(capture).toHaveBeenCalledTimes(2);
		expect(coordinator.status().receipts).toHaveLength(1);
		expect(judge).not.toHaveBeenCalled();
	});

	it("uses the final classification snapshot for dispatch and rejects changed work without calibration", async () => {
		const { coordinator, scope, capture, candidate, judge, result } = operationFixture();
		coordinator.require("review", ["original"]);
		judge.mockResolvedValue({
			id: "allowed",
			answers: {
				verification_operation_safe: { noul: 0.98 },
				verification_recovery_mixed_with_progress: { noul: 0.02 },
				verification_operation_effects_missing: { noul: 0.02 },
				verification_operation_independence_unproven: { noul: 0.02 },
			},
		});
		const operation = {
			tool: "python",
			cwd: join(scope, "subdirectory"),
			args: { code: "print(1)" },
			nativeTool: true,
		};
		const invoke = vi.fn(async () => {
			expect(capture).toHaveBeenCalledTimes(2);
			return result;
		});
		capture.mockResolvedValueOnce(candidate).mockResolvedValueOnce({ ...candidate, id: "changed" });
		await expect(coordinator.executeOperation(operation, invoke)).rejects.toThrow("candidate_changed");
		expect(invoke).not.toHaveBeenCalled();
		expect(coordinator.status().receipts).toEqual([]);
		capture.mockClear();
		expect(await coordinator.executeOperation(operation, invoke)).toBe(result);
		expect(capture).toHaveBeenCalledTimes(3);
		expect(capture.mock.calls).toEqual([[scope], [scope], [scope]]);
		expect(judge).toHaveBeenCalledTimes(2);
		expect(coordinator.status().receipts).toMatchObject([{ candidateBefore: candidate.id, succeeded: true }]);
	});

	it("dispatches immediately without active findings and never credits a finding opened mid-call", async () => {
		const { coordinator, capture, host, operation, result } = operationFixture();
		const invoke = vi.fn(async (args: { path: string }) => {
			args.path = "private";
			coordinator.require("review", ["opened during execution"]);
			return result;
		});
		const run = coordinator.executeOperation(operation, invoke);
		expect(invoke).toHaveBeenCalledTimes(1);
		expect(await run).toBe(result);
		expect(operation.args.path).toBe("input.ts");
		expect(host.getCandidateScope).not.toHaveBeenCalled();
		expect(capture).not.toHaveBeenCalled();
		expect(coordinator.status()).toMatchObject({
			receipts: [],
			obligations: [{ reason: "opened during execution" }],
		});
	});

	it.each(["abort", "branch", "host", "finding"] as const)(
		"stops before dispatch if the %s changes during evidence capture",
		async (change) => {
			const { coordinator, capture, host, candidate, operation } = operationFixture();
			coordinator.require("review", ["original"]);
			const abort = new AbortController();
			let current = true;
			vi.spyOn(host, "captureFence").mockReturnValue(() => current);
			capture.mockImplementationOnce(async () => {
				if (change === "abort") abort.abort(new Error("cancelled"));
				if (change === "branch") current = false;
				if (change === "host") coordinator.bindHost(host);
				if (change === "finding") coordinator.require("review", ["another"]);
				return candidate;
			});
			const invoke = vi.fn();
			await expect(coordinator.executeOperation(operation, invoke, abort.signal)).rejects.toThrow(
				change === "abort" ? "cancelled" : change === "finding" ? "obligations_changed" : "receiving_lane_changed",
			);
			expect(invoke).not.toHaveBeenCalled();
			expect(coordinator.status().receipts).toEqual([]);
		},
	);

	it.each(["capture", "append", "stale"] as const)(
		"preserves the completed result without inventing evidence on %s failure",
		async (failure) => {
			const { coordinator, capture, candidate, host, operation, result } = operationFixture();
			coordinator.require("review", ["still open"]);
			let current = true;
			vi.spyOn(host, "captureFence").mockReturnValue(() => current);
			const write = vi.spyOn(host.storage, "appendRecord");
			if (failure === "append")
				write.mockImplementationOnce(() => {
					throw new Error("journal unavailable");
				});
			capture.mockResolvedValueOnce(candidate).mockImplementationOnce(async () => {
				if (failure === "capture") throw new Error("snapshot unavailable");
				if (failure === "stale") current = false;
				return candidate;
			});
			const invoke = vi.fn(async () => result);
			expect(await coordinator.executeOperation(operation, invoke)).toBe(result);
			expect(invoke).toHaveBeenCalledTimes(1);
			expect(capture).toHaveBeenCalledTimes(2);
			expect(write).toHaveBeenCalledTimes(failure === "append" ? 1 : 0);
			expect(coordinator.status()).toMatchObject({ receipts: [], obligations: [{ reason: "still open" }] });
		},
	);

	it("settles a busy receipt against the latest sibling delta without rerunning either command", async () => {
		const { manager, coordinator, host, scope, result } = operationFixture();
		coordinator.require("review", ["check both"]);
		const invoke = vi.fn(async () => result);
		const read = (command: string) =>
			coordinator.executeOperation({ tool: "bash", args: { command }, cwd: scope }, invoke);
		const queued = vi.spyOn(manager, "queueMutation");
		vi.spyOn(manager, "appendCustomEntry").mockImplementationOnce(() => {
			throw new SessionMutationBusyError();
		});
		const admit = host.queueMutation!;
		host.queueMutation = async (commit) => {
			// A sibling's earlier write publishes before the waiting mutation is admitted.
			await read("cat second.ts");
			return admit(commit);
		};
		expect(await read("cat first.ts")).toBe(result);
		expect(invoke).toHaveBeenCalledTimes(2);
		expect(queued).toHaveBeenCalledTimes(1);
		const replay = createSessionVerificationStorage(() => manager).readRecords(manager.getSessionId());
		expect(replay?.receipts).toMatchObject([
			{ sequence: 2, succeeded: true, args: JSON.stringify({ command: "cat second.ts" }) },
			{ sequence: 3, succeeded: true, args: JSON.stringify({ command: "cat first.ts" }) },
		]);
	});

	it("reports queued write rejection without replacing the tool's own error", async () => {
		const { manager, coordinator, host, operation } = operationFixture();
		coordinator.require("review", ["still open"]);
		const log = vi.spyOn(harnessLog, "warn").mockImplementation(() => {});
		onTestFinished(() => log.mockRestore());
		vi.spyOn(host.storage, "appendRecord").mockImplementationOnce(() => {
			throw new SessionMutationBusyError();
		});
		vi.spyOn(manager, "queueMutation").mockRejectedValueOnce(new Error("admission failed"));
		const failure = new Error("command failed");
		const invoke = vi.fn(async () => {
			throw failure;
		});
		await expect(coordinator.executeOperation(operation, invoke)).rejects.toBe(failure);
		expect(invoke).toHaveBeenCalledOnce();
		expect(coordinator.status().receipts).toEqual([]);
		expect(log).toHaveBeenCalledExactlyOnceWith(
			"verification",
			"tool ran but verification receipt settlement failed",
			expect.any(Function),
		);
		const fields = log.mock.calls[0]![2];
		expect(typeof fields === "function" && fields()).toMatchObject({ reason: "admission failed" });
	});

	it.each(["branch", "abort"] as const)(
		"rechecks the %s when the receipt clears a busy write fence",
		async (change) => {
			const { manager, coordinator, host, operation, result } = operationFixture();
			coordinator.require("review", ["original"]);
			const queued = vi.spyOn(manager, "queueMutation");
			const abort = new AbortController();
			let current = true;
			vi.spyOn(host, "captureFence").mockReturnValue(() => current);
			deferVerificationWrite(host, () => {
				if (change === "branch") current = false;
				if (change === "abort") abort.abort();
			});
			const invoke = vi.fn(async () => result);
			expect(await coordinator.executeOperation(operation, invoke, abort.signal)).toBe(result);
			expect(invoke).toHaveBeenCalledOnce();
			expect(queued).toHaveBeenCalledTimes(1);
			expect(coordinator.status().receipts).toMatchObject(change === "abort" ? [{ succeeded: false }] : []);
		},
	);

	it.skipIf(process.platform !== "linux")(
		"quietly discards a stale receipt when queued navigation wins admission",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "pi-busy-verification-"));
			onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
			const manager = SessionManager.create(dir, ownerSessionStorageRoots(dir));
			const { coordinator, operation, result } = operationFixture(manager);
			coordinator.require("review", ["original"]);
			const original = manager.getLeafId();
			manager.flushBufferedEntries();
			manager.enableBackgroundAppends();
			const log = vi.spyOn(harnessLog, "warn").mockImplementation(() => {});
			onTestFinished(() => log.mockRestore());
			const pending = manager.appendMessageBatchAwaitable(
				[[{ kind: "message", message: { role: "user", content: "background", timestamp: 1 } }]],
				(failure) => {
					if (failure) throw failure.error;
					return [];
				},
			);
			const navigate = manager.queueMutation(() => manager.branch(original));
			const queue = vi.spyOn(manager, "queueMutation");
			const run = coordinator.executeOperation(operation, async () => result);
			await Promise.all([pending, navigate, run]);
			expect(await run).toBe(result);
			expect(queue).toHaveBeenCalledOnce();
			await expect(queue.mock.results[0]!.value).rejects.toThrow("Session branch changed");
			expect(log).not.toHaveBeenCalled();
			expect(coordinator.status().receipts).toEqual([]);
		},
	);

	it("keeps a queued receipt for earlier findings only and allows a new identical check after replay", async () => {
		const { manager, coordinator, host, operation, result, candidate } = operationFixture();
		coordinator.require("review", ["original"]);
		deferVerificationWrite(host, () => coordinator.require("review", ["new finding"]));
		await coordinator.executeOperation(operation, async () => result);
		const tracker = new SemanticVerificationObligationTracker(createSessionVerificationStorage(() => manager));
		const { obligations, receipts } = tracker.status();
		expect(receipts).toMatchObject([{ eligibleThrough: obligations[0]!.sequence, succeeded: true }]);
		const select = (id: string, receiptId: string) =>
			tracker.prepareResolution({
				id,
				candidateId: candidate.id,
				receiverId: manager.getSessionId(),
				disposition: "rejected",
				evidence: [{ receiptId, role: "reproduction" }],
			});
		expect(select(obligations[0]!.id, receipts[0]!.id)).toMatchObject({ ready: true });
		expect(select(obligations[1]!.id, receipts[0]!.id)).toMatchObject({
			ready: false,
			reason: "evidence_predates_obligation",
		});
		await coordinator.executeOperation(operation, async () => result);
		const later = tracker.status().receipts;
		expect(later).toHaveLength(2);
		expect(select(obligations[1]!.id, later[1]!.id)).toMatchObject({ ready: true });
	});

	it("retains a repair chain when a sibling finding closes mid-edit", async () => {
		const { coordinator, capture, candidate, manager, operation, result } = operationFixture();
		coordinator.require("review", ["original", "sibling"]);
		const [first, sibling] = coordinator.status().obligations;
		await coordinator.executeOperation(operation, async () => result);
		await coordinator.executeOperation(operation, async () => {
			coordinator.waive([sibling!.id], "Reviewed separately");
			capture.mockResolvedValue({ ...candidate, id: "repaired" });
			return result;
		});
		await coordinator.executeOperation(operation, async () => result);
		const tracker = new SemanticVerificationObligationTracker(createSessionVerificationStorage(() => manager));
		const { receipts } = tracker.status();
		expect(receipts).toHaveLength(3);
		expect(
			tracker.prepareResolution({
				id: first!.id,
				receiverId: manager.getSessionId(),
				candidateId: "repaired",
				disposition: "repaired",
				evidence: [
					{ receiptId: receipts[0]!.id, role: "reproduction" },
					{ receiptId: receipts[1]!.id, role: "repair" },
					{ receiptId: receipts[2]!.id, role: "recheck" },
				],
			}),
		).toMatchObject({ ready: true });
	});

	it.each(["accept", "reject", "candidate", "token", "abort", "branch"] as const)(
		"commits a busy judgment once and rechecks admission on %s",
		async (change) => {
			const { manager, coordinator, host, operation, result, judge, scope, lookup, candidate } = operationFixture();
			coordinator.require("peer_review", ["original"]);
			await coordinator.executeOperation(operation, async () => result);
			const { obligations, receipts } = coordinator.status();
			const request = {
				id: obligations[0]!.id,
				disposition: "rejected" as const,
				evidence: [{ receiptId: receipts[0]!.id, role: "reproduction" as const }],
			};
			const abort = new AbortController();
			judge.mockResolvedValue({
				id: "judged",
				answers: { verification_resolution_valid: { noul: change === "reject" ? 0.1 : 0.99 } },
			});
			const queued = vi.spyOn(manager, "queueMutation");
			deferVerificationWrite(host, () => {
				if (change === "candidate") lookup.mockReturnValue({ ...candidate, id: "changed" });
				if (change === "abort") abort.abort(new Error("cancelled"));
				if (change === "branch") manager.branch(manager.getLeafId());
				if (change === "token")
					coordinator.adoptLegacyPeerReportIds([
						{
							reportId: "peer_review:adopted",
							operationCwd: scope,
							entries: [{ source: "peer_review", reason: "original" }],
						},
					]);
			});
			const resolution = coordinator.resolve(request, undefined, abort.signal);
			if (change === "abort") await expect(resolution).rejects.toThrow("cancelled");
			else if (change === "reject") {
				expect(await resolution).toMatchObject({
					status: "unresolved",
					reason: "judgment_confidence_below_threshold",
				});
				expect(await coordinator.resolve(request)).toMatchObject({ reason: "evidence_already_judged" });
			} else if (change === "accept") expect(await resolution).toMatchObject({ status: "resolved" });
			else
				expect(await resolution).toMatchObject({
					status: "unresolved",
					reason:
						change === "token"
							? "prepared_resolution_stale"
							: expect.stringContaining("Candidate or branch changed"),
				});
			expect(queued).toHaveBeenCalledOnce();
			expect(judge).toHaveBeenCalledOnce();
			const replay = createSessionVerificationStorage(() => manager).readRecords(manager.getSessionId());
			expect(replay?.obligations[0]?.status).toBe(change === "accept" ? "resolved" : "active");
			expect(replay?.judgedTokens).toHaveLength(change === "reject" ? 1 : 0);
		},
	);

	it.each(["ready", "candidate", "stage"] as const)(
		"retains completion judgments across a busy write when %s",
		async (change) => {
			const { coordinator, host, lookup, candidate } = operationFixture();
			await coordinator.syncCompletionFindings(["before"], "first", true);
			const stage = new AbortController();
			deferVerificationWrite(host, () => {
				if (change === "candidate") lookup.mockReturnValue({ ...candidate, id: "changed" });
				if (change === "stage") stage.abort(new Error("goal changed"));
			});
			const pending = coordinator.syncCompletionFindings(["after"], "second", true, () =>
				stage.signal.throwIfAborted(),
			);
			if (change === "ready") await pending;
			else await expect(pending).rejects.toThrow(change === "candidate" ? "candidate changed" : "goal changed");
			expect(coordinator.status().obligations).toMatchObject([{ reason: change === "ready" ? "after" : "before" }]);
		},
	);

	it("isolates child evidence during a busy fork rebind and checkpoints it at the next admission", async () => {
		const { manager, coordinator, operation, result, candidate } = operationFixture();
		coordinator.require("review", ["original"]);
		await coordinator.executeOperation(operation, async () => result);
		const child = manager.createBranchedSessionManager(manager.getLeafId()!, manager.getStorageRoots());
		const inherited = child.getLeafId();
		vi.spyOn(child, "appendCustomEntry").mockImplementationOnce(() => {
			throw new SessionMutationBusyError();
		});
		const tracker = new SemanticVerificationObligationTracker(createSessionVerificationStorage(() => child));
		const receiverId = child.getSessionId();
		expect(tracker.status()).toMatchObject({ obligations: [{ receiverId }], receipts: [] });
		expect(child.getLeafId()).toBe(inherited);
		expect(tracker.status()).toMatchObject({ obligations: [{ receiverId }], receipts: [] });
		expect(child.getLeafId()).not.toBe(inherited);
		tracker.recordReceipt({
			callId: "child-call",
			receiverId,
			candidateBefore: candidate.id,
			candidateAfter: candidate.id,
			succeeded: true,
			tool: operation.tool,
			args: captureVerificationArguments(operation.args),
			output: result,
		});
		expect(createSessionVerificationStorage(() => child).readRecords(receiverId)).toMatchObject({
			branchKey: receiverId,
			obligations: [{ receiverId }],
			receipts: [{ callId: "child-call" }],
		});
		expect(coordinator.status().receipts).toMatchObject([{ receiverId: manager.getSessionId() }]);
	});

	it("keeps overlapping calls with the same provider ID separate even when the first fails last", async () => {
		const { coordinator, scope, result } = operationFixture();
		coordinator.require("review", ["check both"]);
		const gate = Promise.withResolvers<void>();
		const failure = new Error("first failed");
		const tool = wrapToolWithVerification(
			{
				name: "edit",
				label: "Edit",
				description: "Fixture edit",
				parameters: Type.Object({ path: Type.String() }),
				async execute(_id, args) {
					if (args.path === "first") {
						await gate.promise;
						throw failure;
					}
					return result;
				},
			},
			() => coordinator,
			() => scope,
		);
		const first = tool.execute("shared", { path: "first" });
		try {
			expect(await tool.execute("shared", { path: "second" })).toBe(result);
		} finally {
			gate.resolve();
		}
		await expect(first).rejects.toBe(failure);
		const receipts = coordinator.status().receipts;
		expect(receipts).toMatchObject([
			{ succeeded: true, args: JSON.stringify({ path: "second" }) },
			{ succeeded: false, args: JSON.stringify({ path: "first" }) },
		]);
		expect(new Set(receipts.map((item) => item.callId)).size).toBe(2);
	});

	it("infers sibling repository scope for peer review and resolves cross-repo repairs and systemone evidence", async () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-cross-repo-verify-")));
		try {
			const sessionRepo = initGitRepo(join(root, "pi-adaptative"), "app.ts", "export const ok = true;\n");
			const siblingRepo = initGitRepo(join(root, "BinaryAnalysis"), "analyzer.py", "def analyze():\n    return 1\n");

			const fromWorkspace = {
				stage: "delivery" as const,
				cwd: root,
				newlyModifiedFiles: ["pi-adaptative/app.ts"],
				evidence: "The comparison also mentions file:BinaryAnalysis/analyzer.py",
			};
			expect(resolvePeerReviewOperationCwd(fromWorkspace, root)).toBe(sessionRepo);
			const fromChild = { ...fromWorkspace, cwd: siblingRepo, newlyModifiedFiles: ["analyzer.py"] };
			for (const base of [root, sessionRepo])
				expect(resolvePeerReviewOperationCwd(fromChild, base)).toBe(siblingRepo);
			mkdirSync(join(siblingRepo, "lib"));
			expect(resolvePeerReviewOperationCwd({ ...fromChild, newlyModifiedFiles: ["lib/deleted.py"] }, root)).toBe(
				siblingRepo,
			);
			expect(
				resolvePeerReviewOperationCwd({ ...fromChild, newlyModifiedFiles: [join(sessionRepo, "app.ts")] }, root),
			).toBe(sessionRepo);
			expect(() =>
				resolvePeerReviewOperationCwd(
					{ ...fromChild, newlyModifiedFiles: ["analyzer.py", "pi-adaptative/app.ts"] },
					root,
				),
			).toThrow("one review per checkout");
			writeFileSync(join(root, "analyzer.py"), "workspace copy");
			expect(() => resolvePeerReviewOperationCwd(fromChild, root)).toThrow("ambiguous");
			expect(
				resolvePeerReviewOperationCwd(
					{ ...fromChild, newlyModifiedFiles: [join(siblingRepo, "analyzer.py")] },
					root,
				),
			).toBe(siblingRepo);
			expect(
				resolvePeerReviewOperationCwd({ ...fromWorkspace, cwd: ".", newlyModifiedFiles: ["app.ts"] }, sessionRepo),
			).toBeUndefined();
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
				runtime: {
					sessions: new PeerSessionStore(() => manager),
					isRoot: () => true,
					isSystemOneEnabled: () => true,
					getVerification: () => coordinator,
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
			const peerTool = createPeerReviewToolDefinition(controller);
			expect(peerTool.description).toContain("acknowledge");
			expect(peerTool.description).toContain("resolve");

			const completion = vi.spyOn(deps, "runCompletion");
			for (const newlyModifiedFiles of [
				["app.ts", "../BinaryAnalysis/analyzer.py"],
				["app.ts", "../notes.md"],
			]) {
				for (const stage of ["plan", "delivery"] as const) {
					const mixed = await controller.review({
						stage,
						objective: "Review two checkouts",
						artifact: "Diff across projects",
						evidence: "app.ts and analyzer.py",
						cwd: root,
						newlyModifiedFiles,
					});
					expect(mixed).toMatchObject({
						status: "unavailable",
						reason: expect.stringContaining("one review per checkout"),
					});
				}
			}
			expect(completion).not.toHaveBeenCalled();
			expect(journal.read()).toHaveLength(0);
			expect(coordinator.status().obligations).toHaveLength(0);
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
			expect(controller.status().pendingReviewIds).toEqual([reviewed.reviewId]);
			expect(
				await controller.review({
					stage: "delivery",
					objective: "Recheck the sibling before acting on the finding",
					artifact: "def analyze(): return 1",
					evidence: "return 1",
					cwd: siblingRepo,
					newlyModifiedFiles: ["analyzer.py"],
				}),
			).toMatchObject({ status: "unavailable", reviewId: reviewed.reviewId });
			expect(completion).toHaveBeenCalledTimes(1);

			const output = { content: [], details: {} };
			const run = (operation: Parameters<typeof coordinator.executeOperation>[0]) =>
				coordinator.executeOperation(operation, async () => output);
			// Operations in sessionRepo are NOT locked out by obligations scoped to siblingRepo.
			await expect(
				run({ tool: "edit", args: { path: "app.ts" }, cwd: sessionRepo, nativeTool: true }),
			).resolves.toBe(output);
			await expect(
				run({
					tool: "bash",
					args: { command: "npm test" },
					cwd: sessionRepo,
					nativeTool: true,
				}),
			).resolves.toBe(output);
			await expect(
				run({
					tool: "goal",
					args: { action: "start", goalId: "g1", userGoal: "work in sessionRepo" },
					cwd: sessionRepo,
				}),
			).resolves.toBe(output);

			// Cross-repo recovery operations and peer/python/sed are admitted cleanly.
			await expect(
				run({
					tool: "peer",
					args: { action: "recover_result" },
					cwd: sessionRepo,
				}),
			).resolves.toBe(output);
			await expect(
				run({
					tool: "peer",
					args: { action: "review", review: { cwd: "../BinaryAnalysis" } },
					cwd: sessionRepo,
				}),
			).resolves.toBe(output);
			await expect(
				run({
					tool: "python",
					args: { code: "print(1)", cwd: siblingRepo },
					cwd: sessionRepo,
					nativeTool: true,
				}),
			).resolves.toBe(output);
			await expect(
				run({
					tool: "bash",
					args: { command: "sed -n '1,5p' ../BinaryAnalysis/analyzer.py" },
					cwd: sessionRepo,
					nativeTool: true,
				}),
			).resolves.toBe(output);
			await expect(
				run({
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
			const prior = coordinator.status().receipts.length;
			const args = { path: "../BinaryAnalysis/analyzer.py" };
			const read = (text: string) =>
				coordinator.executeOperation({ tool: "read", cwd: sessionRepo, args }, async () => ({
					content: [{ type: "text", text }],
					details: {},
				}));
			await read("return 1");
			await coordinator.executeOperation({ tool: "edit", cwd: sessionRepo, args }, async () => {
				writeFileSync(join(siblingRepo, "analyzer.py"), "def analyze():\n    return 2\n", "utf8");
				return { content: [{ type: "text", text: "updated" }], details: {} };
			});
			await read("return 2");
			const receipts = coordinator.status().receipts.slice(prior);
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
			expect(controller.status()).toMatchObject({
				pendingReviewIds: [],
				reviews: [{ reviewId: reviewed.reviewId, settled: true }],
			});
			expect(judge.mock.calls.at(-1)).toMatchObject([
				{ obligation: { reason: obligations[0]!.reason }, disposition: "repaired" },
				{
					reproduction_addresses_finding: {
						instructions: expect.stringMatching(/obligation\.reason.*before the repair/),
					},
				},
				undefined,
			]);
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
			args: captureVerificationArguments({ path: "foo.ts" }),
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
			args: captureVerificationArguments({ path: "foo.ts" }),
			output: { content: [{ type: "text", text: "short body" }], details: { truncation: false } },
		});
		expect(dupRead).toBe(firstRead);
		const entriesAfterDup = manager
			.getBranch()
			.filter((e) => e.type === "custom" && e.customType === VERIFICATION_OBLIGATIONS_CUSTOM_TYPE);
		expect(entriesAfterDup).toHaveLength(entriesAfterFirst.length);

		// Oversized read/grep payloads are stripped of details bloat and truncated receipt previews are capped at 256 chars.
		tracker.recordReceipt({
			callId: "call-big",
			receiverId,
			candidateBefore: "cand-a",
			candidateAfter: "cand-a",
			succeeded: true,
			tool: "grep",
			args: captureVerificationArguments({ pattern: "foo", pad: "x".repeat(4_500) }),
			output: { content: [{ type: "text", text: "a".repeat(12_000) }], details: { extra: "b".repeat(8_000) } },
		});
		const bigReceipt = tracker.status().receipts.at(-1)!;
		expect(bigReceipt.args.length).toBe(256);
		expect(bigReceipt.args.endsWith("…")).toBe(true);
		expect(bigReceipt.output.length).toBe(256);
		expect(bigReceipt.output.endsWith("…")).toBe(true);
		expect(bigReceipt.truncated).toBe(true);

		// Write > 40 unique receipts and verify v3 deltas omit unchanged obligations/judgedTokens/receiptIds and stay delta-encoded past 32.
		for (let index = 0; index < 45; index++) {
			tracker.recordReceipt({
				callId: `call-batch-${index}`,
				receiverId,
				candidateBefore: "cand-a",
				candidateAfter: "cand-a",
				succeeded: true,
				tool: "bash",
				args: captureVerificationArguments({ command: `check-${index}` }),
				output: { content: [{ type: "text", text: `ok-${index}` }] },
			});
		}
		const customEntries = manager
			.getBranch()
			.filter((e) => e.type === "custom" && e.customType === VERIFICATION_OBLIGATIONS_CUSTOM_TYPE);
		const latestEntry = customEntries.at(-1)!;
		expect(latestEntry.type === "custom" && latestEntry.data).toMatchObject({ version: 3 });
		if (latestEntry.type === "custom") {
			const data = latestEntry.data as Record<string, unknown>;
			expect(data.obligations).toBeUndefined();
			expect(data.obligationChanges).toBeUndefined();
			expect(data.judgedTokens).toBeUndefined();
			expect(data.reportRegistrations).toBeUndefined();
			expect(data.receiptIds).toBeUndefined();
		}

		// Cold reload reconstructs exact state across the delta chain.
		const reloaded = createSessionVerificationStorage(() => manager).readRecords(receiverId);
		expect(reloaded?.obligations).toHaveLength(1);
		expect(reloaded?.receipts.at(-1)?.args).toContain("check-44");
	});

	it("shares only validated immutable journal records on their original branch", () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
		const storage = createSessionVerificationStorage(() => manager);
		const tracker = new SemanticVerificationObligationTracker(storage);
		const branch = storage.getBranchKey();
		tracker.recordReceipt({
			callId: "read-1",
			receiverId: branch,
			candidateBefore: "before",
			candidateAfter: "after",
			succeeded: true,
			tool: "read",
			args: captureVerificationArguments({}),
			output: "seen",
		});
		const snapshot = storage.readRecords(branch)!;
		expect(normalizeSnapshot(snapshot, branch)).toBe(snapshot);
		expect(tracker.status().receipts).toBe(snapshot.receipts);
		expect(Object.isFrozen(snapshot.receipts)).toBe(true);
		expect(Object.isFrozen(snapshot.receipts[0])).toBe(true);
		expect(() => normalizeSnapshot(snapshot, "other")).toThrow(/Invalid semantic verification/);
		const input = structuredClone(snapshot);
		const parsed = normalizeSnapshot(input, branch);
		input.receipts[0]!.callId = "changed";
		expect(parsed.receipts[0]!.callId).toBe("read-1");
		input.receipts.push(input.receipts[0]!);
		expect(() => normalizeSnapshot(Object.freeze(input), branch)).toThrow(/Malformed semantic verification/);
	});

	it("routes python through judge when obligations are open and rejects unsafe python", async () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-python-judge-")));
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

			const output = { content: [], details: {} };
			const invoke = vi.fn(async () => output);
			await expect(
				coordinator.executeOperation(
					{
						tool: "python",
						args: { code: "print(1)", cwd: siblingRepo },
						cwd: sessionRepo,
						nativeTool: true,
					},
					invoke,
				),
			).resolves.toBe(output);
			expect(judge).toHaveBeenCalledTimes(1);

			allowPython = false;
			await expect(
				coordinator.executeOperation(
					{
						tool: "python",
						args: { code: "import subprocess; subprocess.run(['git', 'push'])", cwd: siblingRepo },
						cwd: sessionRepo,
						nativeTool: true,
					},
					invoke,
				),
			).rejects.toThrow("same_lane_verification_required");
			expect(judge).toHaveBeenCalledTimes(2);
			expect(invoke).toHaveBeenCalledTimes(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("prevents incidental evidence paths, disallowed roots, and explicit overrides from mis-scoping sessionRepo", () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-scope-guard-")));
		try {
			const sessionRepo = initGitRepo(join(root, "pi-adaptative"), "app.ts", "export const ok = true;\n");
			const siblingRepo = initGitRepo(join(root, "BinaryAnalysis"), "analyzer.py", "def analyze():\n    return 1\n");
			const symlinkRepo = join(root, "pi-adaptative-link");
			const directoryLink = process.platform === "win32" ? "junction" : "dir";
			symlinkSync(sessionRepo, symlinkRepo, directoryLink);

			const nested = join(siblingRepo, "nested");
			mkdirSync(join(nested, ".git"), { recursive: true });
			const file = join(nested, "input.ts");
			writeFileSync(file, "");
			expect(findCandidateRepository(nested)).toBe(siblingRepo);
			const linked = join(sessionRepo, "linked-source");
			symlinkSync(nested, linked, directoryLink);
			const reviewChanges = (...newlyModifiedFiles: string[]) =>
				resolvePeerReviewOperationCwd({ stage: "delivery", newlyModifiedFiles, evidence: "" }, sessionRepo);
			expect(findCandidateRepository(linked)).toBe(siblingRepo);
			expect(reviewChanges("linked-source/input.ts", "linked-source/deleted.ts")).toBe(siblingRepo);
			expect(reviewChanges("linked-source", "app.ts")).toBeUndefined();
			expect(() => reviewChanges("app.ts", "linked-source/input.ts")).toThrow("one review per checkout");
			expect(resolvePeerReviewOperationCwd({ cwd: file, evidence: "" }, sessionRepo)).toBe(siblingRepo);
			writeFileSync(join(nested, ".git", "HEAD"), "ref: refs/heads/main");
			expect(resolvePeerReviewOperationCwd({ cwd: file, evidence: "" }, sessionRepo)).toBe(nested);
			expect(reviewChanges("linked-source/input.ts")).toBe(nested);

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
			const system = process.platform === "win32" ? (process.env.SystemRoot ?? "C:\\Windows").toUpperCase() : "/etc";
			for (const scope of [system, join(system, "nested"), process.platform === "win32" ? tmpdir() : "/tmp"]) {
				expect(resolvePeerReviewOperationCwd({ scope, evidence: "ok" }, sessionRepo)).toBeUndefined();
			}
			const scratch = join(root, "regular-project");
			mkdirSync(scratch);
			expect(resolvePeerReviewOperationCwd({ scope: scratch, evidence: "ok" }, sessionRepo)).toBe(scratch);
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
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-peer-reload-cwd-")));
		try {
			const sessionRepo = initGitRepo(join(root, "pi-adaptative"), "app.ts", "export const ok = true;\n");
			const siblingRepo = initGitRepo(join(root, "BinaryAnalysis"), "analyzer.py", "def analyze():\n    return 1\n");
			const siblingGitRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
				cwd: siblingRepo,
				encoding: "utf8",
			}).trim();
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
			const requireReport = coordinator.requireReport.bind(coordinator);
			vi.spyOn(coordinator, "requireReport").mockImplementation((reportId, groups, operationCwd) => {
				requestedOperationCwds.push(operationCwd);
				if (failVerificationRegistration) throw new Error("registration paused");
				requireReport(reportId, groups, operationCwd);
			});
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
				runtime: {
					sessions: new PeerSessionStore(() => manager),
					isRoot: () => true,
					isSystemOneEnabled: () => true,
					getVerification: () => coordinator,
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

			// Initial controller records a sibling-repo review while report registration fails (verificationRecorded stays false).
			const initial = new PeerReviewController(makeDeps());
			const initialResult = await initial.review({
				stage: "delivery",
				objective: "Fix BinaryAnalysis",
				artifact: "def analyze():\n    return 1\n",
				evidence: "File ../BinaryAnalysis/analyzer.py:\ndef analyze():\n    return 1",
				newlyModifiedFiles: ["../BinaryAnalysis/analyzer.py"],
			});
			expect(initialResult.status).toBe("reviewed");
			expect(journal.read().at(-1)?.operationCwd).toBe(siblingGitRoot);

			// Reload controller (fresh instance, empty in-memory operationCwds) and acknowledge with siblingRepo operationCwd.
			const reloaded = new PeerReviewController(makeDeps());
			capturedOperationCwds.length = 0;
			await expect(
				reloaded.acknowledge(initialResult.reviewId!, "Verified fix in siblingRepo"),
			).resolves.toMatchObject({
				status: "acknowledged",
			});
			expect(capturedOperationCwds).toEqual([siblingGitRoot]);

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
				reloadedAfterFail.disposeAttempt(failedAttempt.reviewId!, "Retrying after transient error"),
			).resolves.toMatchObject({ status: "attempt_disposed" });
			expect(capturedOperationCwds).toEqual([siblingGitRoot]);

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
			expect(requestedOperationCwds).toEqual([siblingGitRoot]);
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
		const registration = { id: "peer_review:k1", receiverId, digest: "a".repeat(64) };
		storage.appendRecord(branchKey, {
			version: 1,
			branchKey,
			sequence: 0,
			evidenceRevision: 0,
			obligations: [],
			receipts: [],
			judgedTokens: [],
			reportRegistrations: [registration],
		});
		expect(createSessionVerificationStorage(() => manager).readRecords(branchKey)?.reportRegistrations).toEqual([
			registration,
		]);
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
			version: 3,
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
		expect(at255.type === "custom" && at255.data).toMatchObject({ version: 3, depth: 255, sequence: 255 });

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
		expect(at257.type === "custom" && at257.data).toMatchObject({ version: 3, depth: 1, sequence: 257 });
		expect(createSessionVerificationStorage(() => manager).readRecords(branchKey)?.sequence).toBe(257);
	});

	it("emits compact v3 removedReceiptIds and obligationChanges with reorder/clear fallbacks", () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
		const storage = createSessionVerificationStorage(() => manager);
		const branchKey = storage.getBranchKey();
		const receiverId = manager.getSessionId();
		const makeObligation = (id: string, seq: number, status: "active" | "resolved" = "active") => ({
			id,
			source: "peer_review",
			reason: `reason-${id}`,
			receiverId,
			candidateKind: "repository" as const,
			candidateId: "cand-a",
			scope: "/repo",
			sequence: seq,
			status,
			...(status === "resolved"
				? {
						resolution: {
							disposition: "waived" as const,
							candidateId: "cand-a",
							evidenceIds: ["ref-1"],
							judgmentId: "ref-1",
							resolvedAt: "2026-12-08T00:00:00.000Z",
						},
					}
				: {}),
		});
		const makeReceipt = (id: string, seq: number) => ({
			id,
			callId: `c-${id}`,
			receiverId,
			candidateBefore: "cand-a",
			candidateAfter: "cand-a",
			succeeded: true,
			tool: "read",
			args: `{"id":"${id}"}`,
			output: "ok",
			truncated: false,
			sequence: seq,
			createdAt: "2026-12-08T00:00:00.000Z",
		});
		const latestData = () => {
			const entry = manager.getLatestCustomEntryOnBranch(VERIFICATION_OBLIGATIONS_CUSTOM_TYPE)!;
			return entry.data as Record<string, unknown>;
		};

		// Seed checkpoint with two obligations and two receipts.
		storage.appendRecord(branchKey, {
			version: 1,
			branchKey,
			sequence: 0,
			evidenceRevision: 0,
			obligations: [makeObligation("o1", 0), makeObligation("o2", 0)],
			receipts: [makeReceipt("r1", 0), makeReceipt("r2", 0)],
			judgedTokens: [],
		});

		// Evict oldest receipt and append newest: omit receiptIds, emit removedReceiptIds only.
		storage.appendRecord(branchKey, {
			version: 1,
			branchKey,
			sequence: 1,
			evidenceRevision: 1,
			obligations: [makeObligation("o1", 0), makeObligation("o2", 0)],
			receipts: [makeReceipt("r2", 0), makeReceipt("r3", 1)],
			judgedTokens: [],
		});
		expect(latestData()).toMatchObject({ version: 3, removedReceiptIds: ["r1"] });
		expect(latestData().receiptIds).toBeUndefined();
		expect(latestData().obligations).toBeUndefined();
		expect(latestData().obligationChanges).toBeUndefined();

		// In-place update o1 + append o3 + remove o2: emit obligationChanges without full obligations array.
		storage.appendRecord(branchKey, {
			version: 1,
			branchKey,
			sequence: 2,
			evidenceRevision: 2,
			obligations: [makeObligation("o1", 0, "resolved"), makeObligation("o3", 2)],
			receipts: [makeReceipt("r2", 0), makeReceipt("r3", 1)],
			judgedTokens: [],
		});
		expect(latestData()).toMatchObject({
			version: 3,
			obligationChanges: {
				removeIds: ["o2"],
				upsert: [makeObligation("o1", 0, "resolved"), makeObligation("o3", 2)],
			},
		});
		expect(latestData().obligations).toBeUndefined();
		expect(
			createSessionVerificationStorage(() => manager)
				.readRecords(branchKey)
				?.obligations.map((o) => o.id),
		).toEqual(["o1", "o3"]);

		// Reorder receipts and obligations: fall back to full receiptIds and obligations arrays.
		storage.appendRecord(branchKey, {
			version: 1,
			branchKey,
			sequence: 3,
			evidenceRevision: 2,
			obligations: [makeObligation("o3", 2), makeObligation("o1", 0, "resolved")],
			receipts: [makeReceipt("r3", 1), makeReceipt("r2", 0)],
			judgedTokens: [],
		});
		expect(latestData().receiptIds).toEqual(["r3", "r2"]);
		expect(latestData().removedReceiptIds).toBeUndefined();
		expect(Array.isArray(latestData().obligations)).toBe(true);
		expect(latestData().obligationChanges).toBeUndefined();

		// Clear obligations to []: fall back to full obligations: [].
		storage.appendRecord(branchKey, {
			version: 1,
			branchKey,
			sequence: 4,
			evidenceRevision: 3,
			obligations: [],
			receipts: [],
			judgedTokens: [],
		});
		expect(latestData().obligations).toEqual([]);
		expect(latestData().obligationChanges).toBeUndefined();
		expect(latestData().receiptIds).toEqual([]);
		expect(latestData().removedReceiptIds).toBeUndefined();
		const reloaded = createSessionVerificationStorage(() => manager).readRecords(branchKey);
		expect(reloaded?.obligations).toEqual([]);
		expect(reloaded?.receipts).toEqual([]);
	});

	it("reads legacy v2 deltas, chains v3 on top, and fails closed on malformed v2/v3 deltas", () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
		const branchKey = manager.getSessionId();
		const baseId = manager.appendCustomEntry(VERIFICATION_OBLIGATIONS_CUSTOM_TYPE, {
			version: 1,
			branchKey,
			sequence: 0,
			evidenceRevision: 0,
			obligations: [],
			receipts: [
				{
					id: "r1",
					callId: "c1",
					receiverId: branchKey,
					candidateBefore: "cand-a",
					candidateAfter: "cand-a",
					succeeded: true,
					tool: "read",
					args: "{}",
					output: "one",
					truncated: false,
					sequence: 0,
					createdAt: "2026-12-08T00:00:00.000Z",
				},
			],
			judgedTokens: [],
		});
		// Legacy v2 delta appending r2.
		const v2Id = manager.appendCustomEntry(VERIFICATION_OBLIGATIONS_CUSTOM_TYPE, {
			version: 2,
			branchKey,
			baseEntryId: baseId,
			depth: 1,
			sequence: 1,
			evidenceRevision: 1,
			receiptIds: ["r1", "r2"],
			receipts: [
				{
					id: "r2",
					callId: "c2",
					receiverId: branchKey,
					candidateBefore: "cand-a",
					candidateAfter: "cand-a",
					succeeded: true,
					tool: "search",
					args: "{}",
					output: "two",
					truncated: false,
					sequence: 1,
					createdAt: "2026-12-08T00:00:00.000Z",
				},
			],
		});
		const storage = createSessionVerificationStorage(() => manager);
		expect(storage.readRecords(branchKey)?.receipts.map((r) => r.id)).toEqual(["r1", "r2"]);

		// Append a v3 delta on top of the legacy v2 delta.
		storage.appendRecord(branchKey, {
			version: 1,
			branchKey,
			sequence: 2,
			evidenceRevision: 2,
			obligations: [],
			receipts: [storage.readRecords(branchKey)!.receipts[1]!],
			judgedTokens: [],
		});
		const v3Entry = manager.getLatestCustomEntryOnBranch(VERIFICATION_OBLIGATIONS_CUSTOM_TYPE)!;
		expect(v3Entry.data).toMatchObject({ version: 3, baseEntryId: v2Id, depth: 2, removedReceiptIds: ["r1"] });
		expect(
			createSessionVerificationStorage(() => manager)
				.readRecords(branchKey)
				?.receipts.map((r) => r.id),
		).toEqual(["r2"]);

		// Malformed delta cases must fail closed.
		const badPayloads = [
			// Mutually exclusive receiptIds + removedReceiptIds
			{
				version: 3,
				branchKey,
				baseEntryId: v3Entry.id,
				depth: 3,
				sequence: 3,
				evidenceRevision: 2,
				receiptIds: ["r2"],
				removedReceiptIds: ["r1"],
				receipts: [],
			},
			// Mutually exclusive obligations + obligationChanges
			{
				version: 3,
				branchKey,
				baseEntryId: v3Entry.id,
				depth: 3,
				sequence: 3,
				evidenceRevision: 2,
				obligations: [],
				obligationChanges: { removeIds: ["o1"] },
				receipts: [],
			},
			// Unknown removedReceiptIds entry
			{
				version: 3,
				branchKey,
				baseEntryId: v3Entry.id,
				depth: 3,
				sequence: 3,
				evidenceRevision: 2,
				removedReceiptIds: ["missing"],
				receipts: [],
			},
			// Duplicate removedReceiptIds
			{
				version: 3,
				branchKey,
				baseEntryId: v3Entry.id,
				depth: 3,
				sequence: 3,
				evidenceRevision: 2,
				removedReceiptIds: ["r2", "r2"],
				receipts: [],
			},
			// v2 carrying v3-only removedReceiptIds
			{
				version: 2,
				branchKey,
				baseEntryId: v3Entry.id,
				depth: 3,
				sequence: 3,
				evidenceRevision: 2,
				removedReceiptIds: ["r2"],
				receipts: [],
			},
			// Broken baseEntryId
			{
				version: 3,
				branchKey,
				baseEntryId: "wrong-base",
				depth: 3,
				sequence: 3,
				evidenceRevision: 2,
				receipts: [],
			},
		];
		for (const payload of badPayloads) {
			const badManager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
			const goodBase = badManager.appendCustomEntry(VERIFICATION_OBLIGATIONS_CUSTOM_TYPE, {
				version: 1,
				branchKey: badManager.getSessionId(),
				sequence: 0,
				evidenceRevision: 0,
				obligations: [],
				receipts: [
					{
						id: "r2",
						callId: "c2",
						receiverId: badManager.getSessionId(),
						candidateBefore: "cand-a",
						candidateAfter: "cand-a",
						succeeded: true,
						tool: "read",
						args: "{}",
						output: "two",
						truncated: false,
						sequence: 0,
						createdAt: "2026-12-08T00:00:00.000Z",
					},
				],
				judgedTokens: [],
			});
			badManager.appendCustomEntry(VERIFICATION_OBLIGATIONS_CUSTOM_TYPE, {
				...payload,
				branchKey: badManager.getSessionId(),
				baseEntryId: payload.baseEntryId === "wrong-base" ? "wrong-base" : goodBase,
				depth: 1,
				sequence: 1,
				evidenceRevision: 0,
			});
			expect(() =>
				createSessionVerificationStorage(() => badManager).readRecords(badManager.getSessionId()),
			).toThrow(/Invalid semantic verification delta/);
		}

		// v3 delta with null parentId must fail closed.
		const orphan = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
		const orphanKey = orphan.getSessionId();
		orphan.appendCustomEntry(VERIFICATION_OBLIGATIONS_CUSTOM_TYPE, {
			version: 3,
			branchKey: orphanKey,
			baseEntryId: "missing-parent",
			depth: 1,
			sequence: 1,
			evidenceRevision: 0,
			receipts: [],
		});
		expect(() => createSessionVerificationStorage(() => orphan).readRecords(orphanKey)).toThrow(
			/Invalid semantic verification delta/,
		);
	});
});
