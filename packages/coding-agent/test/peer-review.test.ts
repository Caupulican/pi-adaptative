import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	AssistantMessageEventStream,
	createEmptyUsage,
	getModel,
	type Model,
} from "@caupulican/pi-ai";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { IsolatedCompletionOptions, IsolatedCompletionResult } from "../src/core/agent-session-contracts.ts";
import { searchCodeModeCatalog } from "../src/core/codemode/catalog.ts";
import { advisorBadge, codeModePrompt } from "../src/core/codemode/wiring.ts";
import { settledReviewFailures } from "../src/core/delegation/review-loop.ts";
import { PeerReviewController, type PeerReviewDependencies } from "../src/core/expert-routing/peer-review.ts";
import { capturePeerReviewContext, createPeerReviewRuntime } from "../src/core/expert-routing/peer-review-context.ts";
import {
	peerFindingReason,
	peerReportId,
	peerReportObligationGroups,
} from "../src/core/expert-routing/peer-review-contract.ts";
import { PeerReviewJournal, scopedReviewId } from "../src/core/expert-routing/peer-review-journal.ts";
import { recoveredAssessment } from "../src/core/expert-routing/peer-review-session.ts";
import { PeerSessionStore } from "../src/core/expert-routing/peer-session-store.ts";
import { setInterfaceLanguage } from "../src/core/language/interface-text.ts";
import { resolveRouterCandidatePool } from "../src/core/model-router/candidate-pool.ts";
import { findExactModelReferenceMatch, resolveCliModel } from "../src/core/models/model-resolver.ts";
import { ReflectionController } from "../src/core/reflection-controller.ts";
import { RuntimeBuilder } from "../src/core/runtime-builder.ts";
import type { CredentialExposureBoundary } from "../src/core/secrets/credential-exposure-guard.ts";
import { wrapToolWithCredentialExposureGuard } from "../src/core/secrets/credential-exposure-guard.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { VerificationCoordinator } from "../src/core/system-one/verification-coordinator.ts";
import type { SemanticVerificationSnapshot } from "../src/core/system-one/verification-obligations.ts";
import { createPeerReviewToolDefinition } from "../src/core/tools/peer-review.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";
import { Agent } from "../src/kernel/agent.ts";
import {
	captureSessionAppendIdentity,
	SessionAppendCommittedError,
} from "../src/kernel/session/session-append-receipt.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { BUILTIN_SLASH_COMMANDS } from "../src/kernel/slash-commands.ts";
import { stampToolInvocation } from "../src/kernel/tool-invocation-receipt.ts";
import { sha256Json } from "../src/kernel/utils/sha256.ts";
import { AdvisorSettingsSubmenu } from "../src/modes/interactive/components/advisor-settings-submenu.ts";
import { modelPickerOptions } from "../src/modes/interactive/model-picker-options.ts";
import {
	handlePeerCommand,
	type PeerCommandHost,
	reportLiveConfiguration,
} from "../src/modes/interactive/peer-command.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

const lead: Model<Api> = {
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
const peer = { ...lead, id: "reviewer", name: "Reviewer" };
const peerRef = `${peer.provider}/${peer.id}`;
const request = {
	stage: "plan" as const,
	objective: "Return durable state.",
	artifact: "persist(record)",
	evidence: "persist(record)",
};
const report = {
	verdict: "findings",
	summary: "Unexpected } in output",
	findings: [{ summary: "Persistence matters", evidence: "persist(record)", requiredCheck: "Reload the record" }],
	limitations: [],
};
const memorySession = () => SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));

function reviewHarness(raw = JSON.stringify(report), manager = memorySession()) {
	const journal = new PeerReviewJournal(() => manager);
	const settings = SettingsManager.inMemory({ advisor: { model: peerRef, thinkingLevel: "high" } });
	const assertCurrent = vi.fn(async () => {});
	const captureContext = vi.fn(async () => ({
		scope: {
			sessionId: manager.getSessionId(),
			contractDigest: "contract",
			candidateId: "candidate",
			candidateKind: "snapshot" as const,
			semanticEnabled: false,
		},
		operationCwd: "work",
		objective: request.objective,
		assertCurrent,
	}));
	const completion = { text: raw, usage: createEmptyUsage(), stopReason: "stop" as const, messages: [] };
	const runCompletion = vi.fn(
		async (_options: IsolatedCompletionOptions): Promise<IsolatedCompletionResult> => completion,
	);
	const verification = new VerificationCoordinator(verificationHost().host, vi.fn());
	vi.spyOn(verification, "requireReport");
	vi.spyOn(verification, "releaseReport");
	const deps: PeerReviewDependencies = {
		getLead: () => ({ model: lead, thinkingLevel: "low" }),
		getModels: () => [lead, peer],
		getAdvisorSettings: () => ({ ...settings.getAdvisorSettings(), revision: settings.getAdvisorSettingsRevision() }),
		subscribeAdvisorSettings: (fn) => settings.subscribeChanges(fn),
		hasAuth: () => true,
		isExhausted: () => false,
		getJudge: () => undefined,
		runCompletion,
		runtime: {
			sessions: new PeerSessionStore(() => manager),
			isRoot: () => true,
			isSystemOneEnabled: () => false,
			getVerification: () => verification,
			journal,
			hasBranchEntry: (id) => manager.getBranch().some((entry) => entry.id === id),
			captureContext,
		},
	};
	return {
		controller: new PeerReviewController(deps),
		manager,
		deps,
		verification,
		settings,
		journal,
		assertCurrent,
		captureContext,
		runCompletion,
		completion,
	};
}

function guardedPeer(controller: PeerReviewController) {
	const tool = wrapToolDefinition(createPeerReviewToolDefinition(controller));
	return wrapToolWithCredentialExposureGuard(tool, process.cwd(), undefined, "mock", true);
}

function consultationHarness(options: { peerModel?: Model<Api>; enabled?: boolean; root?: boolean } = {}) {
	const { manager, settings, deps, controller, runCompletion } = reviewHarness(
		JSON.stringify({
			verdict: "no_findings",
			summary: "No concrete issue found in this excerpt.",
			findings: [],
			limitations: [],
		}),
	);
	const secret = "fixture-consult-secret-only";
	const openingEntryId = manager.appendMessage({
		role: "user",
		content: `Refactor the parser safely. Synthetic credential: ${secret}`,
		timestamp: 1,
	});
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "I am checking how the parser handles empty input." }],
		provider: lead.provider,
		model: lead.id,
		api: lead.api,
		stopReason: "stop",
		usage: createEmptyUsage(),
		timestamp: 2,
	});
	const peerModel = options.peerModel;
	settings.clearAdvisorSettings("global");
	settings.setAdvisorSettings({
		enabled: options.enabled ?? true,
		...(peerModel ? { model: `${peerModel.provider}/${peerModel.id}` } : {}),
	});
	deps.getModels = () => [lead, peerModel ?? peer];
	const redactSensitiveText = vi.fn((text: string) => text.replaceAll(secret, "[redacted fixture]"));
	const getSensitiveValues = vi.fn(() => [secret]);
	const credentialBoundary: CredentialExposureBoundary = { redactSensitiveText, getSensitiveValues };
	deps.runtime = createPeerReviewRuntime({
		getSessionManager: () => manager,
		getGoal: () => undefined,
		getCwd: () => process.cwd(),
		isCurrent: () => options.root ?? true,
		isSystemOneEnabled: () => false,
		getVerification: () => undefined,
		getOrdinaryOpeningEntryId: () => openingEntryId,
		credentialBoundary,
	});
	return { controller, deps, credentialBoundary, runCompletion };
}

function verificationHost() {
	let stored: SemanticVerificationSnapshot | undefined;
	const getCandidate = () => ({ id: "candidate", scope: "work", kind: "repository" as const });
	const host = {
		getReceiverId: () => "receiver",
		getCandidate,
		getCandidateScope: () => getCandidate().scope,
		captureCandidate: async () => getCandidate(),
		captureFence: () => () => true,
		storage: {
			getBranchKey: () => "branch",
			readRecords: () => stored,
			appendRecord: (_key: string, value: SemanticVerificationSnapshot) => {
				stored = structuredClone(value);
			},
		},
	};
	return { host, read: () => stored };
}

beforeAll(() => {
	setInterfaceLanguage("en");
	initTheme("dark");
});

describe("independent peer review", () => {
	it("attributes only fresh paid findings through the credential guard and ignores replayed or copied streaks", async () => {
		const { controller, completion } = reviewHarness();
		const tool = guardedPeer(controller);
		const review = async (toolCallId: string, input = request) => {
			const result = await tool.execute(toolCallId, { action: "review", review: input });
			return {
				role: "toolResult" as const,
				toolName: "peer",
				toolCallId,
				content: result.content,
				details: stampToolInvocation(result.details, {
					version: 1,
					requestId: "request",
					execution: "completed",
					operationStatus: "success",
					postprocessingFailures: [],
				}),
				usage: result.usage,
				isError: result.isError ?? false,
				timestamp: 1,
			};
		};
		const first = await review("first");
		expect(first.usage).toEqual(completion.usage);
		expect(settledReviewFailures(structuredClone(first))).toBeUndefined();
		expect(settledReviewFailures({ ...first, toolCallId: "other" })).toBeUndefined();
		expect(settledReviewFailures({ ...first, details: { ...first.details, reviewId: "other" } })).toBeUndefined();
		expect(settledReviewFailures({ ...first, isError: true })).toBeUndefined();
		const replay = await review("first");
		expect(replay.details).toMatchObject({ replayed: true });
		expect(settledReviewFailures(replay)).toBeUndefined();
		expect(settledReviewFailures({ ...replay, usage: first.usage })).toBeUndefined();
		const second = await review("second", { ...request, artifact: "persist(record); flush()" });
		expect(settledReviewFailures({ ...first, details: { ...first.details, reviewLoop: { failedRounds: 99 } } })).toBe(
			1,
		);
		expect(settledReviewFailures(first)).toBeUndefined();
		expect(settledReviewFailures(second)).toBe(2);
		const insufficient = await review("insufficient", { ...request, artifact: "flush()", evidence: "flush()" });
		expect(insufficient.details).toMatchObject({
			review: { verdict: "insufficient_evidence" },
			reviewLoop: { failedRounds: 2 },
		});
		expect(settledReviewFailures(insufficient)).toBeUndefined();
	});

	it("expands an empty favorites pool only for peer selection, and admits a pinned peer outside the lead scope", () => {
		const registry = { getAvailable: () => [lead, peer] };
		const opts = {
			favorites: [],
			includeAllAuthenticatedWhenNoFavorites: true,
			bypassScopedModelsForSelectedAdvisor: true,
		};
		expect(resolveRouterCandidatePool(undefined, registry, { favorites: [] }).models).toEqual([]);
		expect(resolveRouterCandidatePool(undefined, registry, opts).models).toEqual([lead, peer]);
		const scope = { source: "cli_models" as const, models: [lead] };
		expect(
			resolveRouterCandidatePool(scope, registry, { favorites: [], selectedAdvisorRef: peerRef }).models,
		).toEqual([]);
		expect(resolveRouterCandidatePool(scope, registry, opts).models).toEqual([lead]);
		expect(resolveRouterCandidatePool(scope, registry, { ...opts, selectedAdvisorRef: peerRef }).models).toEqual([
			lead,
			peer,
		]);
	});

	it("admits only the selected hidden peer and keeps automatic pools public", () => {
		const hidden = { ...peer, provider: "command-code", id: "example/a", catalogHidden: true as const };
		const sibling = { ...hidden, id: "example/b" };
		const registry = {
			getAvailable: (options?: { includeHidden?: boolean }) =>
				options?.includeHidden ? [lead, hidden, sibling] : [lead],
		};
		const opts = { favorites: [], includeAllAuthenticatedWhenNoFavorites: true };
		const selected = { ...opts, selectedAdvisorRef: "command-code/example/a" };
		expect(resolveRouterCandidatePool(undefined, registry, opts).models).toEqual([lead]);
		expect(resolveRouterCandidatePool(undefined, registry, selected).models).toEqual([lead, hidden]);
		const scope = { source: "cli_models" as const, models: [lead] };
		expect(resolveRouterCandidatePool(scope, registry, selected).models).toEqual([lead]);
		expect(
			resolveRouterCandidatePool(scope, registry, { ...selected, bypassScopedModelsForSelectedAdvisor: true })
				.models,
		).toEqual([lead, hidden]);
	});

	it("keeps auth, quota and enablement gates while accepting the same model in a separate session", () => {
		const { controller, deps, settings } = reviewHarness();
		expect(controller.options().peers.map((p) => p.ref)).toEqual([peerRef]);
		deps.hasAuth = () => false;
		expect(controller.options()).toMatchObject({ peers: [], reason: expect.stringContaining(peerRef) });
		deps.hasAuth = () => true;
		deps.isExhausted = () => true;
		expect(controller.options().peers).toEqual([]);
		deps.isExhausted = () => false;
		settings.setAdvisorSettings({ model: `${lead.provider}/${lead.id}` });
		expect(controller.options().peers).toMatchObject([{ ref: "fixture/lead", strongerThinkingLevels: [] }]);
		settings.setAdvisorSettings({ enabled: false });
		expect(controller.options().reason).toMatch(/disabled/i);
	});

	it("lets both sessions use Persistent while retaining only the reviewer's history and cache identity", async () => {
		const { controller, deps, settings, runCompletion, completion, manager } = reviewHarness();
		const model = getModel("openai-codex", "gpt-6.3-astra")!;
		const ref = `${model.provider}/${model.id}`;
		deps.getLead = () => ({ model, thinkingLevel: "persistent" });
		deps.getModels = () => [model];
		settings.setAdvisorSettings({ model: ref, thinkingLevel: "persistent" });
		manager.appendMessage({ role: "user", content: "Foreground-only note.", timestamp: 1 });
		expect(controller.options().peers).toEqual([{ ref, thinkingLevels: ["persistent"], strongerThinkingLevels: [] }]);
		expect(await controller.review({ ...request, selection: "stronger" })).toMatchObject({
			status: "unavailable",
			reason: expect.stringContaining("distinct model"),
		});
		const first = await controller.review(request);
		if (first.status !== "reviewed") throw new Error(first.status === "unavailable" ? first.reason : first.status);
		const { id } = first.reviewerSession;
		expect(first.reviewerSession).toMatchObject({ consultation: 1, persistent: false, historyTurns: 0 });
		expect(id).not.toBe(manager.getSessionId());
		const start = runCompletion.mock.calls[0]![0];
		expect(start).toMatchObject({
			model,
			thinkingLevel: "persistent",
			history: [],
			cacheRetention: "short",
			conversationId: `peer:${id}`,
			promptCacheKey: expect.stringMatching(/^peer:/),
			maxTokens: 8192,
			maxRetries: 0,
		});
		expect(start.tools).toBeUndefined();
		expect(start.systemPrompt).toContain("independent critical reviewer");
		expect(start.systemPrompt).not.toContain("round 1");
		expect(JSON.stringify(start.messages)).not.toContain("Foreground-only");
		completion.usage.cacheRead = 345;
		const next = await new PeerReviewController(deps).review({
			...request,
			artifact: "flush(record)",
			evidence: "flush(record)",
			newlyModifiedFiles: ["storage.ts"],
		});
		expect(next).toMatchObject({
			status: "reviewed",
			reviewerSession: { id, consultation: 2, historyTurns: 1, cacheReadTokens: 345 },
			review: { verdict: "insufficient_evidence", findings: [] },
			droppedFindings: [{ quotedEvidence: "persist(record)" }],
		});
		expect(runCompletion).toHaveBeenCalledTimes(2);
		const follow = runCompletion.mock.calls[1]![0];
		expect(follow).toMatchObject({
			systemPrompt: start.systemPrompt,
			conversationId: start.conversationId,
			promptCacheKey: start.promptCacheKey,
			history: [start.messages[0], { role: "assistant", content: [{ type: "text", text: completion.text }] }],
		});
		expect(JSON.stringify(follow.messages)).toContain("round 2");
		expect(JSON.stringify(follow.messages)).not.toContain("persist(record)");
		expect(JSON.stringify(follow.history)).not.toContain("Foreground-only");
		expect(controller.status().reviews.at(-1)).not.toHaveProperty("sessionBinding");
		const showStatus = vi.fn();
		await handlePeerCommand(
			{
				settingsManager: settings,
				session: { model, thinkingLevel: "persistent", getPeerReviewController: () => controller },
				showStatus,
			} as unknown as PeerCommandHost,
			"/peer status",
		);
		expect(showStatus).toHaveBeenCalledWith(
			expect.stringContaining("consultation #2, 1 prior exchange, 345 cache-read tokens"),
		);
		expect(showStatus).toHaveBeenCalledWith(expect.stringContaining(`Consult uses ${ref} (persistent)`));
	});

	it("surfaces an interrupted attempt in peer status without counting it as a delivery report", async () => {
		const { controller, settings, journal, captureContext, runCompletion } = reviewHarness();
		const { scope } = await captureContext();
		const receipt = {
			key: "interrupted-review",
			stage: "delivery" as const,
			outcome: "pending" as const,
			scope,
			peer: peerRef,
			summary: "",
			findings: [],
			limitations: [],
		};
		journal.record(receipt);
		const showStatus = vi.fn();
		const host = {
			settingsManager: settings,
			session: { model: lead, thinkingLevel: "low", getPeerReviewController: () => controller },
			showStatus,
		} as unknown as PeerCommandHost;
		expect(controller.status().pendingReviewIds).toEqual([]);
		await handlePeerCommand(host, "/peer status");
		expect(showStatus.mock.calls[0]?.[0]).toContain("1 pending peer attempt has no saved report");
		expect(showStatus.mock.calls[0]?.[0]).toContain(receipt.key);
		journal.record({ ...receipt, attemptDisposition: "inspected", settled: true });
		await handlePeerCommand(host, "/peer status");
		expect(showStatus.mock.calls[1]?.[0]).not.toContain(receipt.key);
		expect(runCompletion).not.toHaveBeenCalled();
	});

	it("keeps a timed-out attempt unresolved until it is inspected, even on explicit retry", async () => {
		const { controller, deps, journal, assertCurrent, runCompletion } = reviewHarness();
		const delivery = { ...request, stage: "delivery" as const };
		runCompletion.mockImplementationOnce(async () => {
			assertCurrent.mockRejectedValueOnce(new Error("Owner stopped awaiting the peer."));
			throw new Error("Timeout without a saved report.");
		});
		const { reviewId } = await controller.review(delivery);
		const original = journal.read()[0]!;
		expect(reviewId).toBe(original.key);
		expect(original.outcome).toBe("pending");
		const reopened = new PeerReviewController(deps);
		expect(reopened.status()).toMatchObject({
			reviews: [{ reviewId, attemptState: "unresolved", nextAction: expect.stringContaining("dispose_attempt") }],
			pendingReviewIds: [],
			capacity: { active: 0, retained: 0 },
		});
		expect(await reopened.review({ ...delivery, recover: true })).toMatchObject({
			status: "unavailable",
			reviewId,
			reason: expect.stringContaining("dispose_attempt"),
		});
		expect(await reopened.recoverResult(original.key, "Check storage.")).toMatchObject({
			status: "unavailable",
			reason: expect.stringContaining("No saved report"),
		});
		expect(journal.read()).toEqual([original]);
		expect(runCompletion).toHaveBeenCalledOnce();
		await reopened.disposeAttempt(original.key, "Checked the inactive attempt and found no saved result.");
		expect(reopened.status().reviews[0]?.attemptState).toBe("disposed");
		expect((await reopened.review(delivery)).status).toBe("unavailable");
		expect(runCompletion).toHaveBeenCalledOnce();
		expect(await reopened.review({ ...delivery, recover: true })).toMatchObject({ status: "reviewed", reviewId });
		expect(journal.read()[0]?.sessionBinding?.attempt).not.toBe(original.sessionBinding?.attempt);
		expect(reopened.status().reviews[0]?.attemptState).toBe("report_saved");
		expect(runCompletion).toHaveBeenCalledTimes(2);
	});

	it("settles the exact committed report even if its session notification failed", async () => {
		const { controller, journal, manager, runCompletion, completion } = reviewHarness();
		const append = manager.appendCustomEntry.bind(manager);
		runCompletion.mockImplementationOnce(async () => {
			vi.spyOn(manager, "appendCustomEntry").mockImplementationOnce((type, data) => {
				const entry = manager.getEntry(append(type, data))!;
				const identity = captureSessionAppendIdentity(manager.getSessionId(), undefined, [entry]);
				throw new SessionAppendCommittedError(
					{ ...identity, durability: "memory" },
					new Error("projection failed"),
				);
			});
			return completion;
		});
		const reviewed = await controller.review(request);
		expect(reviewed).toMatchObject({ status: "reviewed", review: report });
		expect(journal.read()).toMatchObject([{ outcome: "reviewed" }]);
		expect(controller.status()).toMatchObject({
			reviews: [{ attemptState: "report_saved" }],
			capacity: { active: 0, retained: 0 },
		});
		expect(controller.status().retainedReviews).toBeUndefined();
		expect(await controller.review(request)).toMatchObject({ status: "reviewed", replayed: true });
		expect(runCompletion).toHaveBeenCalledOnce();
	});

	it("holds exclusive recovery custody until the branch check finishes", async () => {
		const { controller, journal, runCompletion, completion, assertCurrent } = reviewHarness();
		runCompletion.mockImplementationOnce(async () => {
			vi.spyOn(journal, "record").mockImplementationOnce(() => {
				throw new Error("journal unavailable");
			});
			return completion;
		});
		const id = (await controller.review(request)).reviewId!;
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		assertCurrent.mockImplementationOnce(async () => {
			started.resolve();
			await finish.promise;
		});
		const recovering = controller.recoverResult(id, "Storage restored.");
		await started.promise;
		try {
			expect(controller.status()).toMatchObject({
				reviews: [{ attemptState: "recovering" }],
				capacity: { active: 1, retained: 0 },
			});
			expect(await controller.recoverResult(id, "Second recovery.")).toMatchObject({
				status: "unavailable",
				reason: expect.stringContaining("active"),
			});
			await expect(controller.disposeAttempt(id, "Cannot dispose.")).rejects.toThrow(/active/);
		} finally {
			finish.resolve();
		}
		expect(await recovering).toMatchObject({ status: "reviewed", review: report });
		expect(controller.status().capacity).toMatchObject({ active: 0, retained: 0 });
		expect(runCompletion).toHaveBeenCalledOnce();
	});

	it("rechecks the attempt before replaying a cached answer after an asynchronous guard", async () => {
		const { controller, journal, assertCurrent, runCompletion } = reviewHarness();
		const { reviewId } = await controller.review(request);
		const prior = journal.read()[0]!;
		assertCurrent
			.mockImplementationOnce(async () => {})
			.mockImplementationOnce(async () => {
				journal.record({
					...prior,
					sessionBinding: { ...prior.sessionBinding!, attempt: "11111111-1111-4111-8111-111111111111" },
				});
			});
		expect(await controller.review(request)).toMatchObject({
			status: "unavailable",
			reviewId,
			reason: expect.stringContaining("changed"),
		});
		expect(runCompletion).toHaveBeenCalledOnce();
	});

	it("does not publish a late result against a newer attempt with the same review key", async () => {
		const { controller, journal, completion, runCompletion, manager } = reviewHarness();
		let originalEntry = "";
		const newer = "11111111-1111-4111-8111-111111111111";
		runCompletion.mockImplementationOnce(async () => {
			originalEntry = manager.getLeafId()!;
			const receipt = journal.read()[0]!;
			journal.record({ ...receipt, sessionBinding: { ...receipt.sessionBinding!, attempt: newer } });
			return completion;
		});
		const late = await controller.review(request);
		expect(late).toMatchObject({
			status: "unavailable",
			retainedReview: report,
			reason: expect.stringContaining("changed"),
		});
		expect(journal.read()[0]).toMatchObject({ outcome: "pending", sessionBinding: { attempt: newer } });
		expect(controller.status().reviews[0]?.attemptState).toBe("unresolved");
		expect(controller.status().retainedReviews).toBeUndefined();
		manager.branch(originalEntry);
		expect(controller.status()).toMatchObject({
			reviews: [{ attemptState: "retained" }],
			retainedReviews: [{ reviewId: late.reviewId, review: report }],
		});
		await controller.recoverResult(late.reviewId!, "Return to the originating attempt.");
		expect(journal.read()[0]).toMatchObject({ outcome: "reviewed", staleReason: expect.stringContaining("changed") });
		expect(controller.status().capacity).toMatchObject({ active: 0, retained: 0 });
		expect(runCompletion).toHaveBeenCalledOnce();
	});

	it("keeps the reviewer across lead sessions without transferring the lead's journal or obligations", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-shared-reviewer-"));
		try {
			const roots = ownerSessionStorageRoots(root);
			const first = reviewHarness(undefined, SessionManager.create(root, roots));
			first.deps.runtime!.isSystemOneEnabled = () => true;
			const paid = await first.controller.review({ ...request, stage: "delivery" });
			if (paid.status !== "reviewed") throw new Error(paid.status === "unavailable" ? paid.reason : paid.status);
			const second = reviewHarness(undefined, SessionManager.create(root, roots));
			second.deps.runtime!.isSystemOneEnabled = () => true;
			expect(second.controller.status().reviews).toEqual([]);
			expect(second.verification.status().obligations).toEqual([]);
			const fresh = await second.controller.review(request);
			expect(fresh).toMatchObject({
				status: "reviewed",
				reviewerSession: { id: paid.reviewerSession.id, persistent: true, consultation: 2, historyTurns: 1 },
			});
			expect(fresh.reviewId).not.toBe(paid.reviewId);
			expect(first.controller.status().pendingReviewIds).toEqual([paid.reviewId]);
			expect(second.controller.status().pendingReviewIds).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("restores a paid delivery after restart without retrying, disposing, or validating the historical report", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-peer-publication-"));
		try {
			const roots = ownerSessionStorageRoots(root);
			const original = reviewHarness(undefined, SessionManager.create(root, roots));
			original.deps.runtime!.isSystemOneEnabled = () => true;
			original.runCompletion.mockImplementationOnce(async () => {
				vi.spyOn(original.journal, "record").mockImplementationOnce(() => {
					throw new Error("journal unavailable");
				});
				return original.completion;
			});
			const delivery = { ...request, stage: "delivery" as const };
			const failed = await original.controller.review(delivery);
			expect(failed).toMatchObject({ status: "unavailable", retainedReview: report });
			const reviewId = failed.reviewId!;
			const restored = reviewHarness(undefined, SessionManager.open(original.manager.getSessionFile()!, roots));
			const pendingEntry = restored.manager.getLeafId()!;
			restored.deps.runtime!.isSystemOneEnabled = () => true;
			const { controller, verification, journal } = restored;
			expect(controller.status()).toMatchObject({
				pendingReviewIds: [reviewId],
				retainedReviews: [{ reviewId, review: report }],
			});
			expect(await controller.review({ ...delivery, recover: true })).toMatchObject({
				status: "unavailable",
				reason: expect.stringContaining("recover_result"),
			});
			await expect(controller.disposeAttempt(reviewId, "Clean up")).rejects.toThrow(/retained review/);
			restored.settings.setAdvisorSettings({ enabled: false });
			expect(await controller.recoverResult(reviewId, "Resume publication.")).toMatchObject({
				status: "review_recovered",
				reviewId,
				review: report,
				validation: "peer_review_only",
			});
			expect(journal.read()).toMatchObject([
				{ verificationRecorded: true, staleReason: expect.stringContaining("Historical") },
			]);
			expect(verification.status().obligations).toHaveLength(1);
			expect(await controller.recoverResult(reviewId, "Repeated")).toMatchObject({ status: "unavailable" });
			await controller.acknowledge(reviewId, "The first branch checked the recorded change.");
			expect(verification.status().obligations).toHaveLength(0);
			restored.manager.branch(pendingEntry);
			restored.manager.appendCustomEntry("sibling", {});
			const sibling = reviewHarness(undefined, SessionManager.open(restored.manager.getSessionFile()!, roots));
			sibling.deps.runtime!.isSystemOneEnabled = () => true;
			expect(sibling.controller.status()).toMatchObject({
				pendingReviewIds: [reviewId],
				retainedReviews: [{ reviewId, review: report }],
			});
			await expect(sibling.controller.disposeAttempt(reviewId, "Inspect on this branch")).rejects.toThrow(
				/retained review/,
			);
			expect(await sibling.controller.recoverResult(reviewId, "Recover inherited attempt")).toMatchObject({
				status: "review_recovered",
				reviewId,
				review: report,
				validation: "peer_review_only",
			});
			expect(sibling.journal.read()[0]?.acknowledgement).toBeUndefined();
			expect(sibling.verification.status().obligations).toHaveLength(1);
			sibling.manager.branch(null);
			expect(sibling.controller.status().retainedReviews).toBeUndefined();
			expect(await sibling.controller.recoverResult(reviewId, "No pending ancestor")).toMatchObject({
				status: "unavailable",
			});
			expect(sibling.runCompletion).not.toHaveBeenCalled();
			expect(original.runCompletion).toHaveBeenCalledOnce();
			expect(restored.runCompletion).not.toHaveBeenCalled();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps strict peer identity separate from CLI disambiguation and preserves slashes in model IDs", () => {
		const alias = { ...lead, provider: "other" };
		const nested = { ...lead, id: "other/lead" };
		const models = [lead, alias, nested];
		expect(findExactModelReferenceMatch("lead", models)).toBeUndefined();
		expect(findExactModelReferenceMatch("other/lead", models)).toBe(alias);
		expect(findExactModelReferenceMatch(" FIXTURE / other/lead ", models)).toBe(nested);
		const registry = {
			getAll: () => models,
			getAvailable: () => [alias],
			find: vi.fn(),
			hasConfiguredAuth: () => true,
		};
		for (const cliModel of ["lead", " lead "])
			expect(resolveCliModel({ cliModel, modelRegistry: registry }).model).toBe(alias);
		const settings = SettingsManager.inMemory({ modelFavorites: [{ provider: " fixture ", modelId: " lead " }] });
		expect(settings.getModelFavorites(["fixture/lead", "fixture/other/lead"])).toEqual([
			{ provider: "fixture", modelId: "lead" },
			{ provider: "fixture", modelId: "other/lead" },
		]);
		expect(settings.getModelFavorites()).toHaveLength(1);
		expect(() => settings.getModelFavorites(["missing-provider"])).toThrow(/Invalid model favorite reference/);
	});

	it("resolves Command Code aliases only within an explicitly selected provider", () => {
		const canonical = { ...lead, provider: "command-code", id: "canonical", catalogAliases: ["legacy/model"] };
		const models = [canonical, lead];
		const registry = {
			getAll: () => models,
			getAvailable: () => models,
			find: vi.fn(),
			hasConfiguredAuth: () => true,
		};
		for (const options of [
			{ cliProvider: "command-code", cliModel: "legacy/model" },
			{ cliModel: "command-code/legacy/model" },
			{ cliProvider: "command-code", cliModel: "command-code/legacy/model" },
		]) {
			const result = resolveCliModel({ ...options, modelRegistry: registry });
			expect(result.model).toBe(canonical);
			expect(result.warning).toContain("canonical");
		}
		expect(resolveCliModel({ cliModel: "command-code/legacy/model:high", modelRegistry: registry })).toMatchObject({
			model: canonical,
			thinkingLevel: "high",
		});
		expect(resolveCliModel({ cliModel: "legacy/model", modelRegistry: registry }).model).not.toBe(canonical);
		const exact = { ...lead, provider: "command-code", id: "legacy/model" };
		const exactRegistry = { ...registry, getAll: () => [canonical, exact] };
		expect(
			resolveCliModel({ cliProvider: "command-code", cliModel: "legacy/model", modelRegistry: exactRegistry }).model,
		).toBe(exact);
		const other = { ...lead, provider: "fixture", id: "other" };
		const otherRegistry = { ...registry, getAll: () => [canonical, other] };
		expect(
			resolveCliModel({ cliProvider: "fixture", cliModel: "legacy/model", modelRegistry: otherRegistry }).model?.id,
		).toBe("legacy/model");
	});

	it("allows a matching model ID through another provider without claiming greater strength", () => {
		const { controller, deps, settings } = reviewHarness();
		const alias = { ...lead, provider: "other" };
		const pin = "other/lead";
		settings.setAdvisorSettings({ model: pin });
		deps.getModels = () => [lead, alias, peer];
		expect(controller.options()).toMatchObject({
			peers: [{ ref: pin, strongerThinkingLevels: [] }],
			consultation: { reason: expect.stringContaining("Automatic context cannot cross") },
		});

		const registry = {
			refresh: vi.fn(),
			getAvailable: () => [lead, alias, peer],
			getProviderDisplayName: (provider: string) => provider,
			hasConfiguredAuth: () => true,
			isUsingSubscription: () => true,
			getProviderAuthStatus: () => ({ configured: true, source: "stored", oauth: { status: "valid" } }),
		} as unknown as Parameters<typeof modelPickerOptions>[0];
		const { items } = modelPickerOptions(registry, lead, settings.getAdvisorSettings());
		expect(items.find((item) => item.value === pin)?.description).toContain(
			"(same model ID as lead · separate reviewer conversation)",
		);
		expect(items.find((item) => item.value === "fixture/lead")?.description).toContain(
			"(lead model · separate reviewer conversation)",
		);
		expect(modelPickerOptions(registry, lead).items[0].value).toBe("fixture/lead");
	});

	it.each(["fenced", "prose"])(
		"accepts %s JSON and prunes extra properties while grounding quoted evidence",
		async (style) => {
			const json = JSON.stringify({
				...report,
				extra: 42,
				findings: [{ ...report.findings[0], commentary: "ignore" }],
			});
			const { controller, captureContext, runCompletion } = reviewHarness(
				style === "fenced" ? ["```json", json, "```"].join("\n") : `Report follows: ${json}\nEnd`,
			);
			const result = await controller.review(request);
			expect(result).toMatchObject({ status: "reviewed", review: report, validation: "peer_review_only" });
			if (result.status === "reviewed") expect(result.review).toEqual(report);
			expect(captureContext).toHaveBeenCalledWith(undefined, { skipDeliveryFingerprint: true });
			expect(runCompletion).toHaveBeenCalledWith(
				expect.objectContaining({ laneKind: "peer-review", thinkingLevel: "high", model: peer }),
			);
			const replay = await controller.review(request);
			expect(replay.replayed).toBe(true);
			expect(runCompletion).toHaveBeenCalledTimes(1);
		},
	);

	it("grounds single and multi-part quotations only in verbatim artifact or evidence text", async () => {
		const finding = report.findings[0]!;
		const quotes = ["persist(...rows)", 'return "ok"'];
		const objective = "Compare return values.";
		const { controller, journal, runCompletion } = reviewHarness(
			JSON.stringify({
				...report,
				findings: [
					{ ...finding, evidence: quotes },
					{ ...finding, summary: "Extra token", evidence: [quotes[0], "no"] },
					{ ...finding, summary: "Punctuation changed", evidence: [quotes[0], "return ok"] },
					{ ...finding, summary: "Single punctuation change", evidence: "return ok" },
					{ ...finding, summary: "Only in objective", evidence: [objective] },
					{ ...finding, summary: "Single objective", evidence: objective },
					{ ...finding, summary: "Root objective", evidence: request.objective },
					{ ...finding, summary: "Missing suffix", evidence: "receivedBatch() … no" },
				],
			}),
		);
		const result = await controller.review({
			...request,
			stage: "delivery",
			objective,
			artifact: "persist(...rows);",
			evidence: 'receivedBatch(); if (saved) return "ok";',
		});
		if (result.status !== "reviewed")
			throw new Error(result.status === "unavailable" ? result.reason : result.status);
		expect(result.review.verdict).toBe("findings");
		expect(result.review.findings).toEqual([{ ...finding, evidence: quotes.join(" … ") }]);
		expect(result.droppedFindings).toHaveLength(7);
		expect(result.review.limitations).toHaveLength(7);
		expect(journal.read()[0]?.findings).toEqual(result.review.findings);
		expect(runCompletion.mock.calls[0]![0].systemPrompt).toContain("array of exact strings");
		expect(runCompletion).toHaveBeenCalledOnce();
	});

	it("recovers an interrupted paid report under its original citation policy without retrying", async () => {
		const { controller, deps, journal, runCompletion, completion } = reviewHarness();
		runCompletion.mockImplementationOnce(async () => {
			vi.spyOn(journal, "record").mockImplementationOnce(() => {
				throw new Error("journal unavailable");
			});
			return completion;
		});
		const failed = await controller.review({
			...request,
			objective: report.findings[0]!.evidence,
			artifact: "flush(record)",
			evidence: "flush(record)",
		});
		expect(failed).toMatchObject({ status: "unavailable", retainedReview: { verdict: "insufficient_evidence" } });
		const saved = deps.runtime!.sessions.recover(journal.read()[0]!.sessionBinding!, failed.reviewId!)!;
		expect(recoveredAssessment(saved).report.verdict).toBe("insufficient_evidence");
		const snapshot = JSON.parse(saved.turn.request);
		delete snapshot.citationPolicy;
		saved.turn.request = JSON.stringify(snapshot);
		expect(recoveredAssessment(saved).report).toEqual(report);
		saved.turn.request = JSON.stringify({ ...snapshot, citationPolicy: "unknown" });
		expect(() => recoveredAssessment(saved)).toThrow("Unknown peer review citation policy");
		expect(runCompletion).toHaveBeenCalledOnce();
	});

	it("checks the original snapshot on recovery and keeps a failed multi-part citation inconclusive", async () => {
		const { controller, deps, runCompletion, completion, journal } = reviewHarness();
		await controller.review(request);
		runCompletion.mockImplementationOnce(async () => {
			vi.spyOn(journal, "record").mockImplementationOnce(() => {
				throw new Error("journal unavailable");
			});
			return {
				...completion,
				text: JSON.stringify({
					...report,
					findings: [{ ...report.findings[0], evidence: ["flush(record)", "persist(record)"] }],
				}),
			};
		});
		const failed = await controller.review({
			...request,
			stage: "delivery",
			artifact: "flush(record)",
			evidence: "flush(record)",
		});
		const unverified = {
			verdict: "insufficient_evidence",
			findings: [],
			limitations: [expect.stringContaining("quote absent")],
		};
		expect(failed).toMatchObject({ status: "unavailable", retainedReview: unverified });
		const reopened = new PeerReviewController(deps);
		expect(await reopened.recoverResult(failed.reviewId!, "Restored storage.")).toMatchObject({
			status: "review_recovered",
			review: unverified,
			leadMustResolve: true,
		});
		expect(runCompletion).toHaveBeenCalledTimes(2);
	});

	it("keeps plan findings advisory and registers delivery evidence only after the paid report is durable", async () => {
		const { controller, deps, journal, verification } = reviewHarness();
		deps.runtime!.isSystemOneEnabled = () => true;
		expect(await controller.review(request)).toMatchObject({ status: "reviewed", leadMustResolve: false });
		expect(verification.requireReport).not.toHaveBeenCalled();
		const result = await controller.review({ ...request, stage: "delivery" });
		expect(result).toMatchObject({ status: "reviewed", leadMustResolve: true });
		expect(verification.requireReport).toHaveBeenCalledWith(
			peerReportId(result.reviewId!),
			peerReportObligationGroups(report.findings, [], "delivery", result.reviewId!),
			"work",
		);
		expect(journal.read().find((r) => r.key === result.reviewId)).toMatchObject({
			outcome: "reviewed",
			verificationRecorded: true,
		});
	});

	it("admits delivery after a full journal of critical plan consultations without treating advice as an obligation", async () => {
		const { controller, deps, captureContext, journal, runCompletion, completion } = reviewHarness();
		const target = { objectiveId: "goal", sourceRevision: "revision" };
		deps.runtime!.captureContext = async () => {
			const context = await captureContext();
			return { ...context, scope: { ...context.scope, ...target } };
		};
		const plan = await controller.review(request);
		const first = journal.read()[0]!;
		for (let i = 1; i < 32; i++) journal.record({ ...first, key: `plan-${i}` });
		runCompletion.mockResolvedValueOnce({
			...completion,
			text: JSON.stringify({ ...report, verdict: "no_findings", summary: "Change examined.", findings: [] }),
		});
		const delivery = await controller.review({ ...request, stage: "delivery" });
		expect(delivery).toMatchObject({ status: "reviewed", leadMustResolve: false });
		expect(journal.read()).toHaveLength(32);
		expect(journal.read().some((item) => item.key === plan.reviewId)).toBe(false);
		expect(await controller.reviewCompletion(target)).toMatchObject({ passed: true });
		expect(runCompletion).toHaveBeenCalledTimes(2);
	});

	it("returns the owning report instead of stacking delivery findings, including after reload and candidate changes", async () => {
		const { controller, deps, runCompletion, captureContext, verification, journal } = reviewHarness(
			JSON.stringify({ ...report, limitations: ["Historical evidence is incomplete."] }),
		);
		const delivery = { ...request, stage: "delivery" as const };
		deps.runtime!.isSystemOneEnabled = () => true;
		deps.runtime!.getOrdinaryOpeningEntryId = () => "request-a";
		const first = await controller.review(delivery);
		const reviewId = first.reviewId!;
		expect(first.status).toBe("reviewed");
		expect(journal.read()[0]).toMatchObject({ openingEntryId: "request-a", operationCwd: "work" });
		expect(await controller.review(delivery)).toMatchObject({ reviewId, replayed: true });
		expect(verification.status().obligations.map((item) => item.source)).toEqual([
			"peer_review",
			"peer_review_evidence",
		]);
		const reloaded = new PeerReviewController(deps);
		expect(reloaded.pendingForOpening("request-a")).toEqual([reviewId]);
		expect(reloaded.pendingForOpening("request-b")).toEqual([]);
		deps.runtime!.getOrdinaryOpeningEntryId = () => "request-b";
		deps.runtime!.captureContext = async () => {
			const context = await captureContext();
			return { ...context, scope: { ...context.scope, candidateId: "changed" } };
		};
		const next = { ...delivery, artifact: "persist(record) after change" };
		expect(await reloaded.review(next)).toMatchObject({
			status: "unavailable",
			reviewId,
			reason: expect.stringMatching(/peer resolve.*acknowledge/),
		});
		expect(runCompletion).toHaveBeenCalledTimes(1);
		expect(journal.read()).toHaveLength(1);
		expect(await reloaded.review(request)).toMatchObject({ status: "reviewed" });
		const ids = verification.status().obligations.map((item) => item.id);
		vi.spyOn(verification, "acknowledgePeerFindings").mockImplementationOnce(() => {
			throw new Error("write failed");
		});
		const note = "Checked persistence and retained the stated historical limitation.";
		await expect(reloaded.acknowledge(reviewId, note)).rejects.toThrow("write failed");
		expect(reloaded.status()).toMatchObject({ pendingReviewIds: [reviewId] });
		expect(reloaded.status().reviews.find((item) => item.reviewId === reviewId)?.settled).toBe(false);
		expect(await reloaded.review(next)).toMatchObject({ status: "unavailable", reviewId });
		expect(await reloaded.acknowledge(reviewId, note)).toMatchObject({
			validation: "root_decision_only",
			closedObligationIds: ids,
		});
		expect(reloaded.pendingForOpening("request-a")).toEqual([]);
		expect(await reloaded.review(next)).toMatchObject({ status: "reviewed" });
		expect(reloaded.pendingForOpening("request-b")).toHaveLength(1);
		expect(runCompletion).toHaveBeenCalledTimes(3);
	});

	it("keeps identical candidates in different checkouts independent when the task directory switches", async () => {
		const { controller, deps, captureContext, runCompletion } = reviewHarness();
		const delivery = { ...request, stage: "delivery" as const };
		let checkout = "work";
		deps.runtime!.captureContext = async () => ({ ...(await captureContext()), operationCwd: checkout });
		const first = await controller.review(delivery);
		checkout = "other";
		const second = await controller.review(delivery);
		expect(second.status).toBe("reviewed");
		expect(second.reviewId).not.toBe(first.reviewId);
		checkout = "work";
		expect(await controller.review(delivery)).toMatchObject({ reviewId: first.reviewId, replayed: true });
		expect(runCompletion).toHaveBeenCalledTimes(2);
	});

	it("requires a lead decision before stacking delivery findings even with System One off", async () => {
		const { controller, deps, runCompletion, verification } = reviewHarness();
		deps.runtime!.getOrdinaryOpeningEntryId = () => "opening";
		const first = await controller.review({ ...request, stage: "delivery" });
		const next = { ...request, stage: "delivery" as const, evidence: "persist(record) after the change" };
		const reopened = new PeerReviewController(deps);
		expect(reopened.canDisposition).toBe(true);
		expect(reopened.pendingForOpening("opening")).toEqual([first.reviewId]);
		expect(await reopened.review(next)).toMatchObject({
			status: "unavailable",
			reviewId: first.reviewId,
			reason: expect.stringContaining("acknowledge"),
		});
		expect(runCompletion).toHaveBeenCalledOnce();
		expect(await reopened.review(request)).toMatchObject({ status: "reviewed" });
		expect(
			await reopened.acknowledge(first.reviewId!, "Checked the write order and retained the missing reload check."),
		).toMatchObject({ validation: "root_decision_only" });
		expect(reopened.pendingForOpening("opening")).toEqual([]);
		expect(await controller.review({ ...request, stage: "delivery" })).toMatchObject({
			status: "reviewed",
			replayed: true,
			leadMustResolve: false,
		});
		expect(await reopened.review(next)).toMatchObject({ status: "reviewed" });
		expect(verification.requireReport).not.toHaveBeenCalled();
	});

	it("keeps unreadable recovery data visible and blocks disposal or repeat payment", async () => {
		const { controller, deps, journal, runCompletion, completion } = reviewHarness();
		runCompletion.mockImplementationOnce(async () => {
			vi.spyOn(journal, "record").mockImplementationOnce(() => {
				throw new Error("journal unavailable");
			});
			return completion;
		});
		const delivery = { ...request, stage: "delivery" as const };
		const reviewId = (await controller.review(delivery)).reviewId!;
		const reopened = new PeerReviewController(deps);
		const failure = vi.spyOn(deps.runtime!.sessions, "recover").mockImplementation(() => {
			throw new Error("read failed");
		});
		expect(reopened.status()).toMatchObject({
			pendingReviewIds: [reviewId],
			reviews: [{ reviewId, attemptState: "unreadable" }],
			recoveryErrors: [{ reviewId, reason: expect.stringContaining("Repair") }],
		});
		await expect(reopened.disposeAttempt(reviewId, "Tried to read")).rejects.toThrow(/Repair/);
		expect(await reopened.review({ ...delivery, recover: true })).toMatchObject({ status: "unavailable", reviewId });
		expect(await reopened.recoverResult(reviewId, "Storage failed")).toMatchObject({ status: "unavailable" });
		failure.mockRestore();
		expect(await reopened.recoverResult(reviewId, "Readable again")).toMatchObject({ status: "review_recovered" });
		expect(runCompletion).toHaveBeenCalledOnce();
	});

	it("keeps a short prior conclusion when the earlier evidence no longer fits the reviewer's history budget", async () => {
		const { controller, runCompletion, deps } = reviewHarness();
		const large = { ...peer, contextWindow: 128_000 };
		deps.getModels = () => [large];
		const wideEvidence = 'line\t"quoted"\n'.repeat(3400);
		const first = await controller.review({
			...request,
			artifact: "persist(record)".repeat(1400),
			evidence: wideEvidence,
		});
		expect(first.status).toBe("reviewed");
		const next = await controller.review(request);
		expect(next).toMatchObject({ status: "reviewed", reviewerSession: { historyTurns: 1 } });
		const follow = runCompletion.mock.calls[1]![0];
		expect(follow.history).toHaveLength(2);
		expect(JSON.stringify(follow.history)).toContain("Original evidence omitted");
		expect(JSON.stringify(follow.history)).toContain(report.summary);
		expect(JSON.stringify(follow.history)).not.toContain("quoted");
		expect(JSON.stringify(follow.messages)).toContain(request.evidence);
	});

	it("keeps delivery limits actionable through the guarded peer tool even after a clean verdict", async () => {
		const { controller, deps, verification, runCompletion } = reviewHarness(
			JSON.stringify({
				verdict: "no_findings",
				findings: [],
				summary: "No contradictions.",
				limitations: ["No runtime coverage."],
			}),
		);
		deps.runtime!.isSystemOneEnabled = () => true;
		deps.runtime!.getOrdinaryOpeningEntryId = () => "opening";
		const tool = guardedPeer(controller);
		const first = await tool.execute("delivery", { action: "review", review: { ...request, stage: "delivery" } });
		const [reviewId] = controller.pendingForOpening("opening");
		expect(reviewId).toMatch(/^[0-9a-f]{64}$/);
		expect(first.details).toMatchObject({ reviewId, nextAction: expect.stringMatching(/peer resolve.*acknowledge/) });
		const list = await tool.execute("obligations", { action: "obligations" });
		expect(list.details).toMatchObject({ obligations: [{ reviewId, source: "peer_review_evidence" }] });
		expect(await controller.review({ ...request, stage: "delivery", evidence: "narrower scope" })).toMatchObject({
			status: "unavailable",
			reviewId,
		});
		const decision = await tool.execute("decision", {
			action: "acknowledge",
			acknowledgement: { reviewId, evidence: "I inspected the source and limited delivery to static observations." },
		});
		expect(decision.details).toMatchObject({ status: "acknowledged", validation: "root_decision_only", reviewId });
		expect(verification.status().obligations).toHaveLength(0);
		expect(runCompletion).toHaveBeenCalledOnce();
	});

	it("coalesces identical live reviews and declines a competing delivery until its checkout is free", async () => {
		const { controller, deps, completion, runCompletion } = reviewHarness();
		deps.runtime!.isSystemOneEnabled = () => true;
		const subscribe = deps.subscribeAdvisorSettings;
		let reserved: string | undefined;
		deps.subscribeAdvisorSettings = (listener) => {
			reserved = controller.status().reviews[0]?.attemptState;
			return subscribe(listener);
		};
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<typeof completion>();
		runCompletion.mockImplementationOnce(() => {
			started.resolve();
			return finish.promise;
		});
		const delivery = { ...request, stage: "delivery" as const };
		const first = controller.review(delivery);
		await started.promise;
		expect(reserved).toBe("reserved");
		const active = controller.status();
		expect(active).toMatchObject({
			reviews: [{ attemptState: "running" }],
			capacity: { active: 1, retained: 0 },
			pendingReviewIds: [],
		});
		await expect(controller.disposeAttempt(active.reviews[0]!.reviewId, "Still running")).rejects.toThrow(/active/);
		const same = controller.review(delivery);
		try {
			expect(await controller.review({ ...delivery, objective: "Different question" })).toMatchObject({
				status: "unavailable",
				reason: expect.stringContaining("pending"),
			});
		} finally {
			finish.resolve(completion);
		}
		const reviewed = await first;
		expect(await same).toMatchObject({ reviewId: reviewed.reviewId, replayed: true });
		expect(runCompletion).toHaveBeenCalledTimes(1);
	});

	it("shares a single paid review across reordered fields and explicit defaults but admits new material", async () => {
		const { controller, deps, runCompletion } = reviewHarness();
		const alternate = {
			peer: peerRef,
			thinkingLevel: "high" as const,
			selection: "independent" as const,
			...request,
			newlyModifiedFiles: [],
		};
		const [first, second] = await Promise.all([controller.review(alternate), controller.review(request)]);
		expect(first.status).toBe("reviewed");
		expect(second).toMatchObject({ status: "reviewed", reviewId: first.reviewId });
		expect([first.replayed, second.replayed]).toContain(true);
		const reopened = new PeerReviewController(deps);
		expect(await reopened.review(alternate)).toMatchObject({ replayed: true, reviewId: first.reviewId });
		expect(runCompletion).toHaveBeenCalledOnce();
		expect((await reopened.review({ ...request, evidence: "persist(record); flush();" })).status).toBe("reviewed");
		expect(runCompletion).toHaveBeenCalledTimes(2);
	});

	it("finds a legacy journal key for a retry in its original field order", async () => {
		const { controller, deps, journal, captureContext, runCompletion } = reviewHarness();
		const prior = { peer: peerRef, ...request, selection: "independent" as const, thinkingLevel: "high" as const };
		const { scope, operationCwd } = await captureContext();
		const id = sha256Json({
			content: prior,
			scope,
			lead: deps.getLead(),
			advisor: { model: peerRef, thinkingLevel: "high" },
		});
		const key = scopedReviewId([], id, operationCwd, true);
		journal.record({
			key,
			operationCwd,
			scope,
			peer: peerRef,
			stage: "plan",
			outcome: "unavailable",
			summary: "Provider unavailable.",
			findings: [],
			limitations: [],
		});
		expect(await controller.review(prior)).toMatchObject({ status: "unavailable", replayed: true, reviewId: key });
		expect(runCompletion).not.toHaveBeenCalled();
	});

	it("does not transfer an admission across ordinary openings while capturing a candidate", async () => {
		const { controller, deps, journal, runCompletion, assertCurrent } = reviewHarness();
		let opening = "request-a";
		deps.runtime!.getOrdinaryOpeningEntryId = () => opening;
		assertCurrent.mockImplementationOnce(async () => {
			opening = "request-b";
		});
		await expect(controller.review({ ...request, stage: "delivery" })).resolves.toMatchObject({
			status: "unavailable",
			reason: expect.stringContaining("owning request changed"),
		});
		expect(journal.read()).toEqual([]);
		expect(runCompletion).not.toHaveBeenCalled();
	});

	it("reclaims proven-closed journal slots and protects reports still open in the receiving lane", async () => {
		const { controller, deps, journal, verification } = reviewHarness();
		deps.runtime!.isSystemOneEnabled = () => true;
		const delivery = { ...request, stage: "delivery" as const };
		const first = await controller.review(delivery);
		const receipt = journal.read()[0]!;
		const active = verification.openPeerReports();
		for (let i = 1; i < 32; i++) journal.record({ ...receipt, key: `registered-${i}` });
		const pending = { ...receipt, key: "new", outcome: "pending" as const, verificationRecorded: false };
		expect(() => journal.record(pending)).toThrow("capacity");
		journal.record(pending, new Set(), active);
		expect(journal.read()).toHaveLength(32);
		expect(journal.read().map((item) => item.key)).toContain(first.reviewId);
		expect(journal.read().map((item) => item.key)).not.toContain("registered-1");
	});

	it("recovers a saved registration failure after reload and resolves it without a second peer call", async () => {
		const { controller, deps, runCompletion, journal, settings } = reviewHarness();
		const { host } = verificationHost();
		const judge = vi.fn(async () => ({
			id: "confirmed",
			answers: {
				verification_resolution_valid: { noul: 0.99 },
				reproduction_addresses_finding: { choice: "addresses", probabilities: { addresses: 0.99 } },
				reproduction_refutes_finding: { choice: "refutes", probabilities: { refutes: 0.99 } },
			},
		}));
		let verification = new VerificationCoordinator(host, judge);
		vi.spyOn(verification, "requireReport").mockImplementationOnce(() => {
			throw new Error("storage full");
		});
		deps.runtime!.getVerification = () => verification;
		deps.runtime!.getOrdinaryOpeningEntryId = () => "request";
		deps.runtime!.isSystemOneEnabled = () => true;
		const delivery = { ...request, stage: "delivery" as const };
		const paid = await controller.review(delivery);
		expect(paid).toMatchObject({
			status: "reviewed",
			verificationWarning: expect.stringContaining("recover_result"),
		});
		const reviewId = paid.reviewId!;
		verification = new VerificationCoordinator(host, judge);
		const restored = new PeerReviewController(deps);
		expect(restored.status()).toMatchObject({
			pendingReviewIds: [reviewId],
			reviews: [
				{ reviewId, attemptState: "registration_pending", nextAction: expect.stringContaining("recover_result") },
			],
		});
		const showStatus = vi.fn();
		await handlePeerCommand(
			{
				settingsManager: settings,
				session: { model: lead, thinkingLevel: "low", getPeerReviewController: () => restored },
				showStatus,
			} as unknown as PeerCommandHost,
			"/peer status",
		);
		expect(showStatus).toHaveBeenCalledWith(
			expect.stringContaining(`retry verification registration for ${reviewId}`),
		);
		expect(showStatus.mock.calls[0]?.[0]).not.toContain("no saved report");
		expect(await restored.review({ ...delivery, objective: "Try another report" })).toMatchObject({
			status: "unavailable",
			reviewId,
			reason: expect.stringContaining("recover_result"),
		});
		expect(verification.status().obligations).toHaveLength(0);
		const recovery = { action: "recover_result", attempt: { reviewId, reason: "Storage restored." } };
		const tool = guardedPeer(restored);
		expect((await tool.execute("recover", recovery)).details).toMatchObject({
			status: "verification_registered",
			validation: "peer_review_only",
			reviewId,
		});
		expect(journal.read()[0]).toMatchObject({ verificationRecorded: true, recoveryNote: "Storage restored." });
		expect(restored.status()).toMatchObject({
			reviews: [{ attemptState: "registered" }],
			pendingReviewIds: [reviewId],
		});
		expect((await tool.execute("again", recovery)).isError).toBe(true);
		const obligations = verification.status().obligations;
		expect(obligations).toHaveLength(1);
		expect(obligations[0]?.scope).toBe("work");
		await verification.executeOperation(
			{ tool: "read", args: { path: "persistence.ts" }, cwd: "work" },
			async () => ({
				content: [{ type: "text", text: "persist(record) writes the record before returning." }],
				details: {},
			}),
		);
		const receiptId = verification.status().receipts.at(-1)!.id;
		expect(
			await verification.resolve({
				id: obligations[0]!.id,
				disposition: "rejected",
				evidence: [{ receiptId, role: "reproduction" }],
			}),
		).toMatchObject({ status: "resolved" });
		expect(restored.pendingForOpening("request")).toEqual([]);
		expect(runCompletion).toHaveBeenCalledOnce();
	});

	it("protects a saved registration across goal changes and capacity pressure until its checkout recovers", async () => {
		const { controller, deps, journal, captureContext, runCompletion, verification } = reviewHarness();
		deps.runtime!.isSystemOneEnabled = () => true;
		vi.mocked(verification.requireReport).mockImplementationOnce(() => {
			throw new Error("storage full");
		});
		const delivery = { ...request, stage: "delivery" as const };
		const paid = await controller.review(delivery);
		const receipt = journal.read()[0]!;
		expect(receipt.verificationRecorded).toBe(false);
		for (let i = 1; i < 32; i++)
			journal.record({ ...receipt, key: `closed-${i}`, verificationRecorded: true, settled: true });

		let checkout = "work";
		deps.runtime!.captureContext = async () => {
			const context = await captureContext();
			return { ...context, operationCwd: checkout, scope: { ...context.scope, objectiveId: "later-goal" } };
		};
		const reloaded = new PeerReviewController(deps);
		expect(await reloaded.review(delivery)).toMatchObject({
			status: "unavailable",
			reviewId: paid.reviewId,
			reason: expect.stringContaining("recover_result"),
		});
		expect(await reloaded.review(request)).toMatchObject({ status: "reviewed" });
		expect(journal.read()).toHaveLength(32);
		expect(journal.read()[0]).toEqual(receipt);
		checkout = "other";
		expect(await reloaded.recoverResult(receipt.key, "Wrong checkout")).toMatchObject({ status: "unavailable" });
		expect(verification.status().obligations).toEqual([]);
		checkout = "work";
		expect(await reloaded.recoverResult(receipt.key, "Storage restored.")).toMatchObject({
			status: "verification_registered",
		});
		await expect(reloaded.acknowledge(receipt.key, "Later goal")).rejects.toThrow("objective");
		expect(verification.openPeerReports().get(receipt.key)).toBe("work");
		expect(await reloaded.review(delivery)).toMatchObject({
			status: "unavailable",
			reason: expect.stringContaining("another objective"),
		});
		expect(runCompletion).toHaveBeenCalledTimes(2);
	});

	it("preserves findings when a later goal takes over the same checkout or a tool policy withdraws access", async () => {
		const { controller, deps, captureContext, runCompletion } = reviewHarness();
		let objectiveId = "goal-a";
		let allowed = true;
		deps.runtime!.isRoot = () => allowed;
		deps.runtime!.isSystemOneEnabled = () => true;
		deps.runtime!.getOrdinaryOpeningEntryId = () => "request";
		deps.runtime!.captureContext = async () => {
			const context = await captureContext();
			return { ...context, scope: { ...context.scope, objectiveId } };
		};
		const delivery = { ...request, stage: "delivery" as const };
		const first = await controller.review(delivery);
		objectiveId = "goal-b";
		expect(await controller.review(delivery)).toMatchObject({
			status: "unavailable",
			reviewId: first.reviewId,
			reason: expect.stringContaining("another objective"),
		});
		await expect(controller.acknowledge(first.reviewId!, "Wrong goal")).rejects.toThrow("objective");
		expect(runCompletion).toHaveBeenCalledOnce();
		const builder: RuntimeBuilder = Object.assign(Object.create(RuntimeBuilder.prototype), {
			_peerReviewController: controller,
			getPeerReviewController: () => (allowed ? controller : undefined),
			deps: { getActiveToolNames: () => ["peer"] },
		});
		expect(builder.peerFollowUp("request")).toEqual({ reviewIds: [first.reviewId], available: true });
		allowed = false;
		expect(builder.peerFollowUp("request")).toEqual({ reviewIds: [first.reviewId], available: false });
		expect(builder.peerFollowUp("other")).toBeUndefined();
	});

	it("retries verification after a receipt write failure before releasing the report marker", async () => {
		const { controller, deps, journal, captureContext, runCompletion, verification } = reviewHarness();
		const target = { objectiveId: "root", sourceRevision: "revision" };
		deps.runtime!.isSystemOneEnabled = () => true;
		deps.runtime!.captureContext = async () => {
			const context = await captureContext();
			return { ...context, scope: { ...context.scope, ...target, semanticEnabled: true } };
		};
		vi.mocked(verification.requireReport)
			.mockImplementation(() => {})
			.mockImplementationOnce(() => {
				vi.spyOn(journal, "record").mockImplementationOnce(() => {
					throw new Error("receipt unavailable");
				});
			});
		const result = await controller.review({ ...request, stage: "delivery" });
		expect(result).toMatchObject({
			status: "reviewed",
			verificationWarning: expect.stringContaining("receipt unavailable"),
		});
		expect(journal.read()[0]?.verificationRecorded).toBe(false);
		expect(verification.releaseReport).not.toHaveBeenCalled();
		await expect(controller.reviewCompletion(target)).resolves.toMatchObject({ passed: true });
		expect(verification.requireReport).toHaveBeenCalledTimes(2);
		expect(journal.read()[0]).toMatchObject({ verificationRecorded: true, settled: true });
		expect(verification.releaseReport).toHaveBeenCalledWith(peerReportId(result.reviewId!));
		vi.mocked(journal.record).mockClear();
		await expect(controller.reviewCompletion(target)).resolves.toMatchObject({ passed: true });
		expect(journal.record).not.toHaveBeenCalled();
		expect(verification.requireReport).toHaveBeenCalledTimes(2);
		expect(verification.releaseReport).toHaveBeenCalledTimes(1);
		expect(runCompletion).toHaveBeenCalledTimes(1);
	});

	it("refuses an acknowledgement that raced a newer disposition on the same branch", async () => {
		const { controller, journal, assertCurrent, verification } = reviewHarness();
		const review = await controller.review(request);
		assertCurrent.mockImplementationOnce(async () => {
			journal.record({ ...journal.read()[0]!, acknowledgement: "newer evidence", settled: true });
		});
		await expect(controller.acknowledge(review.reviewId!, "older evidence")).rejects.toThrow(
			/changed during acknowledgement/,
		);
		expect(journal.read()[0]?.acknowledgement).toBe("newer evidence");
		expect(verification.releaseReport).not.toHaveBeenCalled();
	});

	it("keeps the peer tool discoverable and its guarded review ID usable for acknowledgement after reload", async () => {
		const { controller, deps, journal } = reviewHarness();
		const result = await guardedPeer(controller).execute("review", { action: "review", review: request });
		const stored = journal.read()[0]!;
		expect(result).toMatchObject({
			isError: false,
			details: { reviewId: stored.key },
			content: [{ text: expect.stringContaining(`"reviewId":"${stored.key}"`) }],
		});
		const tool = guardedPeer(new PeerReviewController(deps));
		expect(tool.neverDefer).toBe(true);
		const status = await tool.execute("status", { action: "status" });
		const block = status.content[0];
		if (block?.type !== "text") throw new Error("Peer status must include a text receipt.");
		const receipt = JSON.parse(block.text).reviews[0];
		expect(receipt).toMatchObject({ reviewId: stored.key, scope: { sessionId: "<mocked:sessionId>" } });
		expect(receipt).not.toHaveProperty("key");
		expect(status.details).toMatchObject({ reviews: [receipt] });
		const ack = (reviewId: string, evidence: string) =>
			tool.execute("ack", { action: "acknowledge", acknowledgement: { reviewId, evidence } });
		expect(await ack(receipt.reviewId, " ")).toMatchObject({ isError: true });
		expect(await ack("all", "invalid report")).toMatchObject({ isError: true });
		expect(await ack(receipt.reviewId, " Verified the stored record. ")).toMatchObject({
			isError: false,
			details: { status: "acknowledged", validation: "root_decision_only", reviewId: stored.key },
		});
		expect(journal.read()[0]?.acknowledgement).toBe("Verified the stored record.");
	});

	it("rejects contradictory evidence or a malformed report without publishing it as reviewed", async () => {
		for (const text of ["missing report", JSON.stringify({ ...report, verdict: "no_findings" })]) {
			const { controller, journal } = reviewHarness(text);
			const failed = await controller.review(request);
			expect(failed).toMatchObject({ status: "unavailable" });
			expect(journal.read().at(-1)?.outcome).toBe("unavailable");
			const disposed = await guardedPeer(controller).execute("dispose", {
				action: "dispose_attempt",
				attempt: { reviewId: failed.reviewId, reason: "The response contained no valid report." },
			});
			expect(disposed.details).toMatchObject({
				status: "attempt_disposed",
				validation: "no_review_validation",
				reviewId: journal.read()[0]!.key,
			});
		}
	});

	it("retains a paid result if its fence changes and recovers it without a second completion", async () => {
		const { controller, runCompletion, completion, assertCurrent, journal } = reviewHarness();
		runCompletion.mockImplementationOnce(async () => {
			assertCurrent.mockRejectedValueOnce(new Error("Candidate changed"));
			return completion;
		});
		const refused = await controller.review(request);
		expect(refused).toMatchObject({ status: "unavailable", retainedReview: report });
		expect(controller.status().capacity.retained).toBe(1);
		const tool = guardedPeer(controller);
		const status = await tool.execute("status", { action: "status" });
		expect(status.details).toMatchObject({ retainedReviews: [{ reviewId: refused.reviewId }] });
		const recovered = await tool.execute("recover", {
			action: "recover_result",
			attempt: {
				reviewId: refused.reviewId,
				reason: "Reviewed candidate drift before recovering the paid receipt.",
			},
		});
		expect(recovered.details).toMatchObject({
			status: "unavailable",
			reviewId: refused.reviewId,
			reason: expect.stringMatching(/historical advice/),
			retainedReview: report,
		});
		expect(controller.status().capacity.retained).toBe(0);
		expect(runCompletion).toHaveBeenCalledTimes(1);
		expect(journal.read()[0]?.staleReason).toMatch(/changed/i);
		await expect(controller.acknowledge("all", "investigated evidence")).rejects.toThrow(/matches/);
		await expect(controller.acknowledge(refused.reviewId!, "  ")).rejects.toThrow(/evidence/);
	});

	it("skips repository discovery for plan capture while retaining branch freshness fences", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-peer-discovery-"));
		const manager = memorySession();
		let active = true;
		const owner = {
			getSessionManager: () => manager,
			getCwd: () => join(directory, "missing"),
			getGoal: () => undefined,
			isCurrent: () => active,
			isSystemOneEnabled: () => false,
		};
		try {
			const context = await capturePeerReviewContext(owner, undefined, { skipDeliveryFingerprint: true });
			await context.assertCurrent();
			await expect(capturePeerReviewContext(owner)).rejects.toThrow(/discovery failed/);
			active = false;
			await expect(context.assertCurrent()).rejects.toThrow(/stale/);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("closes exactly the receiving review's registered obligations after reloading the durable record", () => {
		const { host, read } = verificationHost();
		const coordinator = () => new VerificationCoordinator(host, vi.fn());
		const v = coordinator();
		const group = [{ source: "peer_review", reasons: ["A shared reason containing alpha"] }];
		for (const key of ["alpha", "beta"]) {
			v.requireReport(peerReportId(key), group);
			v.releaseReport(peerReportId(key));
		}
		v.require("completion", ["alpha"]);
		expect(coordinator().acknowledgePeerFindings("all", "does not identify a report")).toHaveLength(0);
		expect(
			coordinator().acknowledgePeerFindings("alpha", "Checked its evidence:\nverified durable reload"),
		).toHaveLength(1);
		expect(
			read()
				?.obligations.filter((item) => item.status === "active")
				.map((item) => item.source)
				.sort(),
		).toEqual(["completion", "peer_review"]);
	});

	it("names missing proof and stops same-candidate retry advice across a reload without settling the report", async () => {
		const { host } = verificationHost();
		const judge = vi.fn(async () => ({
			id: "denied",
			answers: {
				verification_resolution_valid: { noul: 0.2 },
				reproduction_addresses_finding: { choice: "addresses", probabilities: { addresses: 0.99 } },
				reproduction_refutes_finding: { choice: "does_not_refute", probabilities: { does_not_refute: 0.99 } },
			},
		}));
		let verification = new VerificationCoordinator(host, judge);
		const { controller, deps, journal } = reviewHarness();
		deps.runtime!.isSystemOneEnabled = () => true;
		deps.runtime!.getVerification = () => verification;
		const review = await controller.review({ ...request, stage: "delivery" });
		const tool = createPeerReviewToolDefinition(controller);
		const discovery = searchCodeModeCatalog([tool], { detail: "full" }).matches[0]!;
		expect(discovery.summary).toContain("one checkout");
		expect(discovery.parameters).toMatchObject({
			properties: { acknowledgement: { description: expect.stringContaining("root_decision_only") } },
		});
		const context = {} as Parameters<typeof tool.execute>[4];
		const id = verification.status().obligations[0]!.id;
		const check = async (path: string) => {
			await verification.executeOperation({ tool: "read", args: { path }, cwd: "work" }, async () => ({
				content: [{ type: "text", text: "persist(record)" }],
				details: {},
			}));
			return verification.status().receipts.at(-1)!.id;
		};
		const resolve = (receiptId: string) =>
			tool.execute(
				"resolve",
				{
					action: "resolve",
					resolution: { id, disposition: "rejected", evidence: [{ receiptId, role: "reproduction" }] },
				},
				undefined,
				undefined,
				context,
			);
		expect(await tool.execute("list", { action: "obligations" }, undefined, undefined, context)).toMatchObject({
			details: { obligations: [{ id, reviewId: review.reviewId }] },
		});
		const first = await check("write.ts");
		expect(await resolve(first)).toMatchObject({
			isError: true,
			content: [
				{
					text: expect.stringMatching(
						/reproduction_refutes_finding.*materially different.*acknowledge.*root_decision_only/,
					),
				},
			],
			details: { remediation: { finding: { reviewId: review.reviewId } } },
		});
		verification = new VerificationCoordinator(host, judge);
		expect(await resolve(first)).toMatchObject({ details: { reason: "evidence_already_judged" } });
		expect(judge).toHaveBeenCalledTimes(1);
		expect(await resolve(await check("reload.ts"))).toMatchObject({
			isError: true,
			content: [{ text: expect.stringMatching(/Stop retrying.*acknowledge.*root_decision_only/) }],
		});
		expect(judge).toHaveBeenCalledTimes(2);
		expect(verification.status().obligations).toHaveLength(1);
		expect(journal.read()[0]?.acknowledgement).toBeUndefined();
		expect(
			await tool.execute(
				"ack",
				{
					action: "acknowledge",
					acknowledgement: {
						reviewId: review.reviewId!,
						evidence: "Inspected both paths. Reload remains unverified.",
					},
				},
				undefined,
				undefined,
				context,
			),
		).toMatchObject({
			isError: false,
			details: { validation: "root_decision_only", closedObligationIds: [id] },
		});
	});

	it("discards a queued resolution if the branch changed before its first lookup", async () => {
		const { host } = verificationHost();
		let branch = 1;
		host.captureFence = () => {
			const start = branch;
			return () => branch === start;
		};
		const lookup = vi.spyOn(host, "captureCandidate");
		const judge = vi.fn();
		const verification = new VerificationCoordinator(host, judge);
		const pending = verification.resolve({ id: "old", disposition: "rejected", evidence: [] });
		branch++;
		await expect(pending).resolves.toMatchObject({
			status: "unresolved",
			reason: expect.stringContaining("branch changed"),
		});
		expect(lookup).not.toHaveBeenCalled();
		expect(judge).not.toHaveBeenCalled();
	});

	it("recovers ownership for historical reportId-less peer obligations and rejects ambiguous matches before ack", () => {
		let stored: SemanticVerificationSnapshot = {
			version: 1,
			branchKey: "branch",
			sequence: 1,
			evidenceRevision: 1,
			obligations: [
				{
					id: "legacy-1",
					source: "peer_review",
					reason: peerFindingReason(report.findings[0]!),
					receiverId: "receiver",
					candidateKind: "repository",
					candidateId: "cand-1",
					scope: "work",
					sequence: 1,
					status: "active",
				},
			],
			receipts: [],
			judgedTokens: [],
		};
		const getCandidate = (cwd = "work") => ({ id: "repaired", scope: cwd, kind: "repository" as const });
		const coordinator = new VerificationCoordinator(
			{
				getReceiverId: () => "receiver",
				getCandidate,
				getCandidateScope: (cwd) => getCandidate(cwd).scope,
				captureCandidate: async () => getCandidate(),
				captureFence: () => () => true,
				storage: {
					getBranchKey: () => "branch",
					readRecords: () => stored,
					appendRecord: (_k, value) => {
						stored = structuredClone(value);
					},
				},
			},
			vi.fn(),
		);
		const entry = { source: "peer_review", reason: peerFindingReason(report.findings[0]!) };
		const owner = { reportId: peerReportId("r1"), entries: [entry], operationCwd: "work" };
		const other = { ...owner, reportId: peerReportId("r2") };
		expect(() => coordinator.adoptLegacyPeerReportIds([owner, other])).toThrow(/ambiguous/i);
		expect(() => coordinator.adoptLegacyPeerReportIds([owner, { ...other, operationCwd: undefined }])).toThrow(
			/checkout/i,
		);
		expect(stored.obligations[0]?.reportId).toBeUndefined();
		expect(coordinator.adoptLegacyPeerReportIds([owner, { ...other, operationCwd: "other" }])).toBe(1);
		const groups = [{ source: entry.source, reasons: [entry.reason] }];
		coordinator.requireReport(owner.reportId, groups, "work");
		coordinator.requireReport(owner.reportId, groups, "work");
		expect(() => coordinator.requireReport(owner.reportId, groups, "other")).toThrow(/checkout/i);
		expect(stored.obligations).toMatchObject([{ id: "legacy-1", candidateId: "cand-1", reportId: owner.reportId }]);
		coordinator.requireReport(other.reportId, groups, "other");
		expect(coordinator.acknowledgePeerFindings("r1", "Verified evidence after legacy recovery.")).toHaveLength(1);
		expect(stored.obligations[0]?.status).toBe("resolved");
		expect(coordinator.openPeerReports().get("r2")).toBe("other");
	});

	it("skips preamble JSON objects to extract a single contract-valid peer report and rejects duplicates", async () => {
		const json = JSON.stringify(report);
		const withPreamble = await reviewHarness(`Notes: {}\n${json}`).controller.review(request);
		expect(withPreamble).toMatchObject({ status: "reviewed", review: report });

		const manyOpenBraces = await reviewHarness(`${"{".repeat(20_000)}\n${json}`).controller.review(request);
		expect(manyOpenBraces).toMatchObject({ status: "reviewed", review: report });

		const duplicate = await reviewHarness(
			`${JSON.stringify({ verdict: "no_findings", summary: "ok", findings: [], limitations: [] })}\n${json}`,
		).controller.review(request);
		expect(duplicate).toMatchObject({ status: "unavailable" });
	});
});

describe("advisor controls", () => {
	it("clears durable scope overrides, increments the revision even beneath a higher scope and honors explicit auto", async () => {
		const settings = SettingsManager.inMemory({ advisor: { model: peerRef, thinkingLevel: "high" } });
		settings.setAdvisorSettings({ enabled: true, model: undefined, thinkingLevel: undefined }, "project");
		expect(settings.getAdvisorSettings().model).toBeUndefined();
		settings.setAdvisorSettings({ enabled: false }, "directoryProfile");
		const before = settings.getAdvisorSettingsRevision();
		settings.clearAdvisorSettings("project");
		expect(settings.getAdvisorSettingsRevision()).toBe(before + 1);
		expect(settings.getAdvisorSettingsForScope("project")).toEqual({});
		settings.clearAdvisorSettings("directoryProfile");
		await settings.flush();
		expect(settings.sibling().getAdvisorSettings()).toEqual({ enabled: true, model: peerRef, thinkingLevel: "high" });
	});

	it("routes /peer and /advisor through the same scoped settings and reports the scope cleared", async () => {
		const { controller, settings } = reviewHarness();
		const host = {
			settingsManager: settings,
			session: { getPeerReviewController: () => controller },
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			showError: vi.fn(),
		};
		expect(BUILTIN_SLASH_COMMANDS.map((item) => item.name)).toEqual(expect.arrayContaining(["peer", "advisor"]));
		for (const command of ["/peer project off", "/advisor project auto", "/advisor clear project"]) {
			await handlePeerCommand(host as unknown as PeerCommandHost, command);
			if (command.endsWith("off")) expect(settings.getAdvisorSettings().enabled).toBe(false);
			else if (command.endsWith("auto")) expect(settings.getAdvisorSettings().model).toBeUndefined();
		}
		expect(host.showStatus).toHaveBeenLastCalledWith(expect.stringMatching(/Cleared.*project/i));
		expect(settings.getAdvisorSettings().model).toBe(peerRef);
	});

	it("warns when a saved advisor selection has no eligible peer even without a controller reason", () => {
		const { controller, settings } = reviewHarness();
		vi.spyOn(controller, "options").mockReturnValue({ ...controller.options(), peers: [], reason: undefined });
		const showStatus = vi.fn();
		const showWarning = vi.fn();
		const effective = reportLiveConfiguration(
			{
				session: { getPeerReviewController: () => controller } as unknown as PeerCommandHost["session"],
				settingsManager: settings,
				showStatus,
				showWarning,
			},
			"global",
		);
		expect(effective).toEqual(settings.getAdvisorSettings());
		expect(showWarning).toHaveBeenCalledWith(expect.stringContaining("No eligible peer models"));
		expect(showStatus).not.toHaveBeenCalled();
	});

	it("reads the scope selected in the advisor submenu before updating its fields", () => {
		const readScopeSettings = vi.fn(() => ({ enabled: false, model: "fixture/project" }));
		const onChange = vi.fn((settings) => settings);
		const menu = new AdvisorSettingsSubmenu(
			{ enabled: true, model: peerRef },
			[],
			() => ["off"],
			onChange,
			vi.fn(),
			"global",
			{ readScopeSettings },
		);
		menu.handleInput("\r");
		expect(readScopeSettings).toHaveBeenCalledWith("project");
		expect(menu.render(96).join("\n")).toContain("fixture/project");
		menu.handleInput("\x1b[B");
		menu.handleInput("\r");
		expect(onChange).toHaveBeenCalledWith({ enabled: true, model: "fixture/project" }, "project");
	});

	it("keeps global edit buffer isolated when a higher-precedence project override differs", () => {
		const store: Record<string, { enabled?: boolean; model?: string }> = {
			global: { enabled: true, model: "fixture/global-model" },
			project: { enabled: true, model: "fixture/project-override" },
		};
		const readScopeSettings = (scope: string) => ({ ...(store[scope] ?? {}) });
		const onChange = vi.fn((next: { enabled?: boolean; model?: string }, scope: string) => {
			store[scope] = { ...next };
			return { ...store.project };
		});
		const menu = new AdvisorSettingsSubmenu(
			readScopeSettings("global"),
			[],
			() => ["low", "high"],
			onChange,
			vi.fn(),
			"global",
			{ readScopeSettings },
		);
		menu.handleInput("\x1b[B");
		menu.handleInput("\r");
		expect(store.global.model).toBe("fixture/global-model");
		expect(onChange).toHaveBeenCalledWith({ enabled: false, model: "fixture/global-model" }, "global");
	});

	it("shows a neutral peer badge for configured models, including the current lead identity", () => {
		expect(advisorBadge({ enabled: true })).toBeUndefined();
		expect(advisorBadge({ enabled: false, model: peerRef })).toBeUndefined();
		expect(advisorBadge({ model: peerRef })).toEqual({ value: "peer", tone: "muted" });
		expect(advisorBadge({ model: "other/lead" })).toEqual({ value: "peer", tone: "muted" });
	});

	it("reports a same-model peer selection as an isolated reviewer conversation", () => {
		const { controller, settings } = reviewHarness();
		settings.setAdvisorSettings({ model: "fixture/lead" });
		vi.spyOn(controller, "options").mockReturnValue({
			...controller.options(),
			peers: [{ ref: "fixture/lead", thinkingLevels: ["low"], strongerThinkingLevels: [] }],
		});
		const host = {
			session: {
				model: lead,
				modelRegistry: { hasConfiguredAuth: () => true },
				getPeerReviewController: () => controller,
				getProviderLoadView: () => ({ limits: [] }),
			},
			settingsManager: settings,
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			showError: vi.fn(),
		};
		reportLiveConfiguration(host as unknown as PeerCommandHost, "global", lead);
		expect(host.showWarning).not.toHaveBeenCalled();
		expect(host.showStatus).toHaveBeenCalledWith(
			expect.stringContaining("same model in a separate reviewer conversation"),
		);
	});
});

describe("peer consult tool", () => {
	it("shows how to submit plan evidence in tool discovery and both prompts before charging for advice", () => {
		const { controller, runCompletion } = consultationHarness();
		const tool = createPeerReviewToolDefinition(controller);
		const { summary } = searchCodeModeCatalog([tool], { query: "peer" }).matches[0]!;
		expect(summary).toMatch(/stage "plan".*artifact.*verbatim.*caller.*evidence/);
		for (const names of [["peer"], ["search", "execute", "peer"]]) {
			const prompt = codeModePrompt(names, []);
			expect(prompt).toContain(summary);
			expect(prompt).toContain("Consult omits source and tool output");
		}
		expect(runCompletion).not.toHaveBeenCalled();
	});

	it("directs missing source evidence to an explicit review without an automatic follow-up", async () => {
		const { controller, runCompletion } = consultationHarness();
		const limitation = "Need the caller. ".repeat(50);
		runCompletion.mockResolvedValueOnce({
			text: JSON.stringify({
				verdict: "insufficient_evidence",
				summary: "Missing source.",
				findings: [],
				limitations: [limitation],
			}),
			stopReason: "stop",
			messages: [],
			usage: createEmptyUsage(),
		});
		const consult = {
			status: "reviewed",
			leadMustResolve: false,
			nextAction: expect.stringContaining("use peer review"),
		};
		expect(await controller.consult()).toMatchObject(consult);
		expect(await controller.consult()).toMatchObject({ ...consult, replayed: true });
		const receipt = await guardedPeer(controller).execute("bounded-consult", { action: "consult" });
		expect(receipt.details).toMatchObject({ ...consult, review: { verdict: "insufficient_evidence" } });
		const block = receipt.content[0];
		if (block?.type !== "text") throw new Error("Missing consultation receipt");
		const prefix = block.text.slice(0, 320);
		expect(prefix).toContain("Insufficient evidence");
		expect(prefix).toMatch(/use peer review.*artifact.*caller.*evidence/);
		expect(JSON.parse(block.text).review.limitations[0].trim()).toEqual(limitation.trim());
		expect(runCompletion).toHaveBeenCalledOnce();
	});

	it("captures the active root excerpt without a packet, keeps it advisory, and replays in the same reviewer", async () => {
		for (const pinned of [false, true]) {
			const { controller, credentialBoundary, runCompletion } = consultationHarness({
				...(pinned ? { peerModel: peer } : {}),
			});
			const tool = guardedPeer(controller);
			const first = await tool.execute(`consult-${pinned}`, { action: "consult" });
			expect(first.details).toMatchObject({
				status: "reviewed",
				stage: "plan",
				validation: "peer_review_only",
				leadMustResolve: false,
				review: { verdict: "no_findings" },
			});
			expect(controller.status().pendingReviewIds).toEqual([]);
			expect(controller.status().reviews).toHaveLength(1);

			const firstRequest = runCompletion.mock.calls[0]![0];
			expect(firstRequest.model).toEqual(pinned ? peer : lead);
			expect(firstRequest.tools).toBeUndefined();
			expect(firstRequest.history).toEqual([]);
			const firstText = JSON.stringify(firstRequest.messages);
			expect(firstText).toContain("Owner input: Refactor the parser safely.");
			expect(firstText).toContain("Lead: I am checking how the parser handles empty input.");
			expect(firstText).not.toContain("fixture-consult-secret-only");
			expect(credentialBoundary.getSensitiveValues).toHaveBeenCalled();
			expect(credentialBoundary.redactSensitiveText).toHaveBeenCalled();

			const reviewerId = (first.details as { reviewerSession: { id: string } }).reviewerSession.id;
			const replay = await tool.execute(`consult-replay-${pinned}`, { action: "consult" });
			expect(replay.details).toMatchObject({ replayed: true, reviewerSession: { id: reviewerId } });
			expect(runCompletion).toHaveBeenCalledTimes(1);

			const focused = await tool.execute(`consult-question-${pinned}`, {
				action: "consult",
				question: "Challenge the empty-input handling.",
			});
			expect(focused.details).toMatchObject({
				status: "reviewed",
				reviewerSession: { id: reviewerId, consultation: 2 },
			});
			expect(JSON.stringify(runCompletion.mock.calls[1]![0].messages)).toContain(
				"Challenge the empty-input handling.",
			);
			expect(controller.status().pendingReviewIds).toEqual([]);
			const formal = await controller.review({ ...request, peer: pinned ? peerRef : "fixture/lead" });
			expect(formal).toMatchObject({ status: "reviewed", reviewerSession: { id: reviewerId, consultation: 3 } });
			expect(runCompletion.mock.calls[2]![0].history).toHaveLength(4);
		}
	});

	it("blocks malformed questions, unscoped lead fallback and model drift before charging", async () => {
		const { controller, deps, credentialBoundary, runCompletion } = consultationHarness();
		for (const question of ["", "   ", "x".repeat(2_001)]) {
			expect(await controller.consult({ question })).toMatchObject({ status: "unavailable" });
		}
		const available = deps.getModels;
		deps.getModels = vi.fn(() => [peer]);
		expect(await controller.consult()).toMatchObject({ status: "unavailable" });
		expect(deps.getModels).toHaveBeenCalledWith(undefined);
		expect(credentialBoundary.getSensitiveValues).not.toHaveBeenCalled();
		deps.getModels = available;
		credentialBoundary.getSensitiveValues = () => {
			deps.getLead = () => ({ model: lead, thinkingLevel: "high" });
			return [];
		};
		expect(await controller.consult()).toMatchObject({
			status: "unavailable",
			reason: expect.stringContaining("changed"),
		});
		expect(controller.status().reviews).toHaveLength(0);
		expect(runCompletion).not.toHaveBeenCalled();
	});

	it("retries an unavailable consult only on explicit recovery and never rerolls a completed answer", async () => {
		const { controller, runCompletion } = consultationHarness();
		runCompletion.mockRejectedValueOnce(new Error("provider unavailable"));
		expect(await controller.consult()).toMatchObject({ status: "unavailable" });
		expect(await controller.consult()).toMatchObject({ status: "unavailable", replayed: true });
		expect(runCompletion).toHaveBeenCalledOnce();
		expect(await controller.consult({ recover: true })).toMatchObject({ status: "reviewed" });
		expect(await controller.consult({ recover: true })).toMatchObject({ status: "reviewed", replayed: true });
		expect(runCompletion).toHaveBeenCalledTimes(2);
	});

	it("refuses disabled, non-root and cross-provider, API or endpoint consults before redaction or completion", async () => {
		const incompatible: Model<Api>[] = [
			{ ...peer, provider: "other-provider" },
			{ ...peer, api: "openai-responses" as Api },
			{ ...peer, baseUrl: "https://other.invalid" },
		];
		for (const options of [{ enabled: false }, { root: false }]) {
			const { controller, credentialBoundary, runCompletion } = consultationHarness(options);
			const result = await guardedPeer(controller).execute("blocked-consult", { action: "consult" });
			expect(result.details).toMatchObject({ status: "unavailable" });
			expect(runCompletion).not.toHaveBeenCalled();
			expect(credentialBoundary.getSensitiveValues).not.toHaveBeenCalled();
			expect(credentialBoundary.redactSensitiveText).not.toHaveBeenCalled();
		}

		for (const peerModel of incompatible) {
			const { controller, credentialBoundary, runCompletion } = consultationHarness({ peerModel });
			const result = await guardedPeer(controller).execute("cross-boundary-consult", { action: "consult" });
			expect(result.details).toMatchObject({
				status: "unavailable",
				reason: expect.stringContaining("Automatic context cannot cross"),
			});
			expect(runCompletion).not.toHaveBeenCalled();
			expect(credentialBoundary.getSensitiveValues).not.toHaveBeenCalled();
			expect(credentialBoundary.redactSensitiveText).not.toHaveBeenCalled();
		}
	});

	it("rejects mixed formal-review and consult-only arguments without rerouting", async () => {
		const { controller, credentialBoundary, runCompletion } = consultationHarness();
		const tool = guardedPeer(controller);
		const invalidCalls = [
			tool.execute("mixed-consult", {
				action: "consult",
				review: { ...request, stage: "delivery", selection: "stronger" },
			}),
			tool.execute("mixed-review", { action: "review", review: request, question: "Use this as a consult." }),
			tool.execute("question-on-status", { action: "status", question: "Not a consult action." }),
			tool.execute("recover-on-options", { action: "options", recover: true }),
		];
		const results = await Promise.all(invalidCalls);
		for (const result of results) expect(result.details).toMatchObject({ status: "unavailable" });
		expect(runCompletion).not.toHaveBeenCalled();
		expect(credentialBoundary.getSensitiveValues).not.toHaveBeenCalled();
		expect(credentialBoundary.redactSensitiveText).not.toHaveBeenCalled();
	});
});

it("isolates the peer's input before callbacks and sends its requested reasoning independently of foreground policy", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-peer-reasoning-"));
	const foreground = vi.fn(() => "low" as const);
	const requests: unknown[] = [];
	const manager = memorySession();
	const agent = new Agent({
		initialState: { model: lead },
		resolveRequestReasoning: foreground,
		streamFn: (model, context, options) => {
			requests.push({ reasoning: options?.reasoning, messages: context.messages });
			const stream = new AssistantMessageEventStream();
			const message: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "review" }],
				model: model.id,
				api: model.api,
				provider: model.provider,
				usage: createEmptyUsage(),
				timestamp: 1,
				stopReason: "stop",
			};
			stream.push({ type: "done", reason: "stop", message });
			stream.end(message);
			return stream;
		},
	});
	const settings = SettingsManager.inMemory({ memorySystem: "icm" });
	const controller = new ReflectionController({
		isDisposed: () => true,
		getAgentDir: () => root,
		getReflectionSignal: () => new AbortController().signal,
		getAgent: () => agent,
		getSessionManager: () => manager,
		getSettingsManager: () => settings,
		ensureModelReady: async () => {},
		isRawStreamSimple: () => false,
		resolveTextToolCallProtocol: () => undefined,
	} as unknown as ConstructorParameters<typeof ReflectionController>[0]);
	try {
		const earlier = { role: "user" as const, content: "Earlier context.", timestamp: 0 };
		const history = [earlier];
		const prompt = { role: "user" as const, content: "Review me.", timestamp: 1 };
		const result = await controller.runIsolatedCompletion({
			laneKind: "peer-review",
			cacheRetention: "none",
			model: peer,
			thinkingLevel: "high",
			systemPrompt: "Review supplied text.",
			history,
			messages: [prompt],
			onMessage: () => {
				history.length = 0;
			},
		});
		expect(result.text).toBe("review");
		expect(requests).toEqual([{ reasoning: "high", messages: [earlier, prompt] }]);
		expect(foreground).not.toHaveBeenCalled();
	} finally {
		controller.dispose();
		rmSync(root, { recursive: true, force: true });
	}
});

describe("PeerReviewJournal v2 deltas", () => {
	const makeReceipt = (
		sessionId: string,
		key: string,
		overrides: Partial<import("../src/core/expert-routing/peer-review-journal.ts").PeerReviewReceipt> = {},
	): import("../src/core/expert-routing/peer-review-journal.ts").PeerReviewReceipt => ({
		key,
		scope: {
			sessionId,
			objectiveId: "obj-1",
			contractDigest: "contract",
			semanticEnabled: false,
			candidateId: "cand-1",
			candidateKind: "snapshot",
		},
		stage: "delivery",
		outcome: "reviewed",
		verdict: "no_findings",
		peer: peerRef,
		summary: `summary-${key}`,
		limitations: [],
		findings: [],
		...overrides,
	});

	it("emits v2 deltas preserving chronology on in-place update vs moveToEnd, evicts at capacity, and rolls over at depth 63->64", () => {
		const manager = memorySession();
		const sessionId = manager.getSessionId();
		const journal = new PeerReviewJournal(() => manager);
		const latestEntry = () => manager.getLatestCustomEntryOnBranch("pi_root_peer_reviews")!;

		// First write is a v1 checkpoint.
		journal.record(makeReceipt(sessionId, "k1"));
		expect(latestEntry().data).toMatchObject({ version: 1, sessionId });

		// Second write is a v2 delta (depth 1).
		journal.record(makeReceipt(sessionId, "k2"));
		expect(latestEntry().data).toMatchObject({ version: 2, sessionId, depth: 1 });
		expect((latestEntry().data as Record<string, unknown>).moveToEnd).toBeUndefined();
		expect((latestEntry().data as Record<string, unknown>).evictedKey).toBeUndefined();

		// In-place reviewed -> reviewed omits moveToEnd and keeps k1 before k2.
		journal.record(makeReceipt(sessionId, "k1", { acknowledgement: "ack", settled: true }));
		expect(latestEntry().data).toMatchObject({ version: 2, depth: 2 });
		expect((latestEntry().data as Record<string, unknown>).moveToEnd).toBeUndefined();
		expect(journal.read().map((item) => item.key)).toEqual(["k1", "k2"]);
		expect(new PeerReviewJournal(() => manager).read().map((item) => item.key)).toEqual(["k1", "k2"]);

		// Transition reviewed -> pending sets moveToEnd: true and moves k1 to tail.
		journal.record(makeReceipt(sessionId, "k1", { outcome: "pending", verdict: undefined }));
		expect(latestEntry().data).toMatchObject({ version: 2, depth: 3, moveToEnd: true });
		expect(journal.read().map((item) => item.key)).toEqual(["k2", "k1"]);
		expect(new PeerReviewJournal(() => manager).read().map((item) => item.key)).toEqual(["k2", "k1"]);

		// Fill to capacity (32 items) then add item 33 to trigger eviction with evictedKey.
		for (let i = 3; i <= 32; i++) {
			journal.record(makeReceipt(sessionId, `k${i}`));
		}
		expect(journal.read()).toHaveLength(32);
		journal.record(makeReceipt(sessionId, "k33"));
		expect(latestEntry().data).toMatchObject({ version: 2, depth: 34, evictedKey: "k2" });
		expect(journal.read()).toHaveLength(32);
		expect(journal.read().some((item) => item.key === "k2")).toBe(false);
		expect(journal.read().at(-1)?.key).toBe("k33");

		// Advance to depth 63, then verify next write (64th delta step) rolls over to a v1 checkpoint.
		for (let i = 34; i <= 62; i++) {
			journal.record(makeReceipt(sessionId, `k${i}`));
		}
		expect(latestEntry().data).toMatchObject({ version: 2, depth: 63 });
		journal.record(makeReceipt(sessionId, "k63"));
		expect(latestEntry().data).toMatchObject({ version: 1, sessionId });
		expect(new PeerReviewJournal(() => manager).read()).toHaveLength(32);
		journal.record(makeReceipt(sessionId, "k64"));
		expect(latestEntry().data).toMatchObject({ version: 2, depth: 1 });
	});

	it("recovers sibling publishedAttempt from v2 deltas and resets to v1 checkpoint on forked lineage", () => {
		const manager = memorySession();
		const sessionId = manager.getSessionId();
		const journal = new PeerReviewJournal(() => manager);
		const binding = { partition: "a".repeat(64), attempt: "11111111-1111-4111-8111-111111111111" };
		const reviewerSession = {
			id: "22222222-2222-4222-8222-222222222222",
			persistent: true,
			consultation: 1,
			historyTurns: 1,
			cacheReadTokens: 0,
		};
		const pending = makeReceipt(sessionId, "shared-key", {
			outcome: "pending",
			verdict: undefined,
			sessionBinding: binding,
		});
		const pendingEntryId = journal.record(pending);
		const paid = makeReceipt(sessionId, "shared-key", {
			outcome: "reviewed",
			verdict: "no_findings",
			summary: "clean review",
			sessionBinding: binding,
			reviewerSession,
		});
		journal.record(paid);
		expect(manager.getLatestCustomEntryOnBranch("pi_root_peer_reviews")?.data).toMatchObject({ version: 2 });

		// Branch back to the pending entry: sibling's v2 delta supplies publishedAttempt in O(1).
		manager.branch(pendingEntryId);
		expect(journal.read()[0]?.outcome).toBe("pending");
		expect(journal.publishedAttempt(pending)).toEqual({
			session: reviewerSession,
			report: { verdict: "no_findings", summary: "clean review", findings: [], limitations: [] },
		});

		// Forked lineage returns [] and writes a fresh v1 checkpoint.
		const child = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
		const childId = child.getSessionId();
		const ancestorEntry = manager.getLatestCustomEntryOnBranch("pi_root_peer_reviews")!;
		child.appendCustomEntry("pi_root_peer_reviews", ancestorEntry.data);
		const lineageSpy = vi.spyOn(child, "getSessionLineageIds").mockReturnValue([childId, sessionId]);
		const forkedJournal = new PeerReviewJournal(() => child);
		expect(forkedJournal.read()).toEqual([]);
		forkedJournal.record(makeReceipt(childId, "child-k1"));
		expect(child.getLatestCustomEntryOnBranch("pi_root_peer_reviews")?.data).toMatchObject({
			version: 1,
			sessionId: childId,
		});

		// Foreign session throws.
		const foreign = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
		foreign.appendCustomEntry("pi_root_peer_reviews", ancestorEntry.data);
		expect(() => new PeerReviewJournal(() => foreign).read()).toThrow(/belongs to another session/);
		lineageSpy.mockRestore();
	});

	it("fails closed on malformed v2 delta chains", () => {
		const buildBad = (mutate: (manager: SessionManager, sessionId: string, baseId: string) => void) => {
			const manager = memorySession();
			const sessionId = manager.getSessionId();
			const baseId = manager.appendCustomEntry("pi_root_peer_reviews", {
				version: 1,
				sessionId,
				reviews: [makeReceipt(sessionId, "k1")],
			});
			mutate(manager, sessionId, baseId);
			return () => new PeerReviewJournal(() => manager).read();
		};

		// Missing evictedKey in base reviews
		expect(
			buildBad((manager, sessionId, baseId) => {
				manager.appendCustomEntry("pi_root_peer_reviews", {
					version: 2,
					sessionId,
					baseEntryId: baseId,
					depth: 1,
					review: makeReceipt(sessionId, "k2"),
					evictedKey: "does-not-exist",
				});
			}),
		).toThrow("Root peer review journal is malformed.");

		// Non-consecutive depth
		expect(
			buildBad((manager, sessionId, baseId) => {
				manager.appendCustomEntry("pi_root_peer_reviews", {
					version: 2,
					sessionId,
					baseEntryId: baseId,
					depth: 2,
					review: makeReceipt(sessionId, "k2"),
				});
			}),
		).toThrow("Root peer review journal is malformed.");

		// Broken baseEntryId
		expect(
			buildBad((manager, sessionId) => {
				manager.appendCustomEntry("pi_root_peer_reviews", {
					version: 2,
					sessionId,
					baseEntryId: "wrong-id",
					depth: 1,
					review: makeReceipt(sessionId, "k2"),
				});
			}),
		).toThrow("Root peer review journal is malformed.");

		// moveToEnd on non-existing key
		expect(
			buildBad((manager, sessionId, baseId) => {
				manager.appendCustomEntry("pi_root_peer_reviews", {
					version: 2,
					sessionId,
					baseEntryId: baseId,
					depth: 1,
					review: makeReceipt(sessionId, "k-new"),
					moveToEnd: true,
				});
			}),
		).toThrow("Root peer review journal is malformed.");

		// v2 delta with null parentId
		const orphan = memorySession();
		const orphanSessionId = orphan.getSessionId();
		orphan.appendCustomEntry("pi_root_peer_reviews", {
			version: 2,
			sessionId: orphanSessionId,
			baseEntryId: "missing-parent",
			depth: 1,
			review: makeReceipt(orphanSessionId, "k1"),
		});
		expect(() => new PeerReviewJournal(() => orphan).read()).toThrow("Root peer review journal is malformed.");
	});
});
