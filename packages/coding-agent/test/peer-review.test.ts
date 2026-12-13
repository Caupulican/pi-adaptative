import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	AssistantMessageEventStream,
	createEmptyUsage,
	type Model,
} from "@caupulican/pi-ai";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { searchCodeModeCatalog } from "../src/core/codemode/catalog.ts";
import { advisorBadge } from "../src/core/codemode/wiring.ts";
import { PeerReviewController, type PeerReviewDependencies } from "../src/core/expert-routing/peer-review.ts";
import { capturePeerReviewContext } from "../src/core/expert-routing/peer-review-context.ts";
import {
	peerFindingReason,
	peerReportFindingGroups,
	peerReportId,
} from "../src/core/expert-routing/peer-review-contract.ts";
import { PeerReviewJournal } from "../src/core/expert-routing/peer-review-journal.ts";
import { setInterfaceLanguage } from "../src/core/language/interface-text.ts";
import { findExactModelReferenceMatch, resolveCliModel } from "../src/core/model-resolver.ts";
import { resolveRouterCandidatePool } from "../src/core/model-router/candidate-pool.ts";
import { ReflectionController } from "../src/core/reflection-controller.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { BUILTIN_SLASH_COMMANDS } from "../src/core/slash-commands.ts";
import { VerificationCoordinator } from "../src/core/system-one/verification-coordinator.ts";
import type { SemanticVerificationSnapshot } from "../src/core/system-one/verification-obligations.ts";
import { createPeerReviewToolDefinition } from "../src/core/tools/peer-review.ts";
import { Agent } from "../src/kernel/agent.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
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

function reviewHarness(raw = JSON.stringify(report)) {
	const manager = memorySession();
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
		objective: request.objective,
		assertCurrent,
	}));
	const completion = { text: raw, usage: createEmptyUsage(), stopReason: "stop" as const, messages: [] };
	const runCompletion = vi.fn(async () => completion);
	const deps: PeerReviewDependencies = {
		getLead: () => ({ model: lead, thinkingLevel: "low" }),
		getModels: () => [lead, peer],
		getAdvisorSettings: () => ({ ...settings.getAdvisorSettings(), revision: settings.getAdvisorSettingsRevision() }),
		subscribeAdvisorSettings: (fn) => settings.subscribeChanges(fn),
		hasAuth: () => true,
		isExhausted: () => false,
		getJudge: () => undefined,
		runCompletion,
		requestVerification: vi.fn(),
		releaseVerification: vi.fn(),
		reconcileVerification: vi.fn(),
		runtime: {
			isRoot: () => true,
			isSystemOneEnabled: () => false,
			openVerificationCount: () => 0,
			journal,
			hasBranchEntry: (id) => manager.getBranch().some((entry) => entry.id === id),
			captureContext,
		},
	};
	return {
		controller: new PeerReviewController(deps),
		deps,
		settings,
		journal,
		assertCurrent,
		captureContext,
		runCompletion,
		completion,
	};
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

	it("explains unavailable pinned peers when disabled, unauthenticated, exhausted, or identical to the lead", () => {
		const { controller, deps, settings } = reviewHarness();
		expect(controller.options().peers.map((p) => p.ref)).toEqual([peerRef]);
		deps.hasAuth = () => false;
		expect(controller.options()).toMatchObject({ peers: [], reason: expect.stringContaining(peerRef) });
		deps.hasAuth = () => true;
		deps.isExhausted = () => true;
		expect(controller.options().peers).toEqual([]);
		deps.isExhausted = () => false;
		settings.setAdvisorSettings({ model: `${lead.provider}/${lead.id}` });
		expect(controller.options().peers).toEqual([]);
		settings.setAdvisorSettings({ enabled: false });
		expect(controller.options().reason).toMatch(/disabled/i);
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

	it("labels only the exact lead while excluding its ID through any provider", () => {
		const { controller, deps, settings } = reviewHarness();
		const alias = { ...lead, provider: "other" };
		const pin = "other/lead";
		settings.setAdvisorSettings({ model: pin });
		deps.getModels = () => [lead, alias, peer];
		expect(controller.options().peers).toEqual([]);

		const registry = {
			refresh: vi.fn(),
			getAvailable: () => [lead, alias, peer],
			getProviderDisplayName: (provider: string) => provider,
			hasConfiguredAuth: () => true,
			isUsingSubscription: () => true,
			authStorage: { get: () => ({ type: "oauth" }) },
		} as unknown as Parameters<typeof modelPickerOptions>[0];
		const { items } = modelPickerOptions(registry, lead, settings.getAdvisorSettings());
		expect(items.map((item) => item.value)).toEqual([peerRef, pin, "fixture/lead"]);
		expect(items[1].description).toContain("(same model ID as lead)");
		expect(items[2].description).toContain("(current lead)");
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

	it("keeps plan findings advisory and registers delivery evidence only after the paid report is durable", async () => {
		const { controller, deps, journal } = reviewHarness();
		deps.runtime!.isSystemOneEnabled = () => true;
		await controller.review(request);
		expect(deps.requestVerification).not.toHaveBeenCalled();
		const result = await controller.review({ ...request, stage: "delivery" });
		expect(result.status).toBe("reviewed");
		expect(deps.requestVerification).toHaveBeenCalledWith(peerReportId(result.reviewKey!), report.findings, []);
		expect(journal.read().find((r) => r.key === result.reviewKey)).toMatchObject({
			outcome: "reviewed",
			verificationRecorded: true,
		});
	});

	it("retries verification after a receipt write failure before releasing the report marker", async () => {
		const { controller, deps, journal, captureContext, runCompletion } = reviewHarness();
		const target = { objectiveId: "root", sourceRevision: "revision" };
		deps.runtime!.isSystemOneEnabled = () => true;
		deps.runtime!.captureContext = async () => {
			const context = await captureContext();
			return { ...context, scope: { ...context.scope, ...target, semanticEnabled: true } };
		};
		vi.mocked(deps.requestVerification).mockImplementationOnce(() => {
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
		expect(deps.releaseVerification).not.toHaveBeenCalled();
		await expect(controller.reviewCompletion(target)).resolves.toMatchObject({ passed: true });
		expect(deps.requestVerification).toHaveBeenCalledTimes(2);
		expect(journal.read()[0]).toMatchObject({ verificationRecorded: true, settled: true });
		expect(deps.releaseVerification).toHaveBeenCalledWith(peerReportId(result.reviewKey!));
		vi.mocked(journal.record).mockClear();
		await expect(controller.reviewCompletion(target)).resolves.toMatchObject({ passed: true });
		expect(journal.record).not.toHaveBeenCalled();
		expect(deps.requestVerification).toHaveBeenCalledTimes(2);
		expect(deps.releaseVerification).toHaveBeenCalledTimes(1);
		expect(runCompletion).toHaveBeenCalledTimes(1);
	});

	it("refuses an acknowledgement that raced a newer disposition on the same branch", async () => {
		const { controller, deps, journal, assertCurrent } = reviewHarness();
		const review = await controller.review(request);
		assertCurrent.mockImplementationOnce(async () => {
			journal.record({ ...journal.read()[0]!, acknowledgement: "newer evidence", settled: true });
		});
		await expect(controller.acknowledge(review.reviewKey!, "older evidence")).rejects.toThrow(
			/changed during acknowledgement/,
		);
		expect(journal.read()[0]?.acknowledgement).toBe("newer evidence");
		expect(deps.releaseVerification).not.toHaveBeenCalled();
	});

	it("keeps the peer tool discoverable and accepts a disposition only for a real report with evidence", async () => {
		const { controller, journal } = reviewHarness();
		const tool = createPeerReviewToolDefinition(controller);
		expect(tool.neverDefer).toBe(true);
		const result = await controller.review(request);
		const ack = (key: string, evidence: string) =>
			tool.execute(
				"ack",
				{ action: "acknowledge", acknowledgement: { reviewKey: key, evidence } },
				undefined,
				undefined,
				{} as Parameters<typeof tool.execute>[4],
			);
		expect(await ack(result.reviewKey!, " ")).toMatchObject({ isError: true });
		expect(await ack("all", "invalid report")).toMatchObject({ isError: true });
		expect(await ack(result.reviewKey!, " Verified the stored record. ")).toMatchObject({
			isError: false,
			details: { status: "acknowledged", validation: "root_decision_only" },
		});
		expect(journal.read()[0]?.acknowledgement).toBe("Verified the stored record.");
	});

	it("rejects contradictory evidence or a malformed report without publishing it as reviewed", async () => {
		for (const text of ["missing report", JSON.stringify({ ...report, verdict: "no_findings" })]) {
			const { controller, journal } = reviewHarness(text);
			expect(await controller.review(request)).toMatchObject({ status: "unavailable" });
			expect(journal.read().at(-1)?.outcome).toBe("unavailable");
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
		const recovered = await controller.recoverResult(
			refused.reviewKey!,
			"Reviewed candidate drift before recovering the paid receipt.",
		);
		expect(recovered).toMatchObject({
			status: "unavailable",
			reason: expect.stringMatching(/historical advice/),
			retainedReview: report,
		});
		expect(controller.status().capacity.retained).toBe(0);
		expect(runCompletion).toHaveBeenCalledTimes(1);
		expect(journal.read()[0]?.staleReason).toMatch(/changed/i);
		await expect(controller.acknowledge("all", "investigated evidence")).rejects.toThrow(/matches/);
		await expect(controller.acknowledge(refused.reviewKey!, "  ")).rejects.toThrow(/evidence/);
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
		deps.requestVerification = (key, findings, gaps) =>
			verification.requireReport(key, peerReportFindingGroups(findings, gaps));
		deps.releaseVerification = (key) => verification.releaseReport(key);
		const review = await controller.review({ ...request, stage: "delivery" });
		const tool = createPeerReviewToolDefinition(controller, () => verification);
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
		const first = await check("write.ts");
		expect(await resolve(first)).toMatchObject({
			isError: true,
			content: [{ text: expect.stringMatching(/reproduction_refutes_finding.*materially different/) }],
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
						reviewKey: review.reviewKey!,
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
		const getCandidate = () => ({ id: "cand-1", scope: "work", kind: "repository" as const });
		const coordinator = new VerificationCoordinator(
			{
				getReceiverId: () => "receiver",
				getCandidate,
				getCandidateScope: () => getCandidate().scope,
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
		expect(() =>
			coordinator.adoptLegacyPeerReportIds([
				{ reportId: peerReportId("r1"), entries: [entry] },
				{ reportId: peerReportId("r2"), entries: [entry] },
			]),
		).toThrow(/ambiguous/i);
		expect(stored.obligations[0]?.reportId).toBeUndefined();
		expect(coordinator.adoptLegacyPeerReportIds([{ reportId: peerReportId("r1"), entries: [entry] }])).toBe(1);
		expect(coordinator.acknowledgePeerFindings("r1", "Verified evidence after legacy recovery.")).toHaveLength(1);
		expect(stored.obligations[0]?.status).toBe("resolved");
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

	it("shows a peer badge only for a configured model, warning for an ineligible lead identity across providers", () => {
		expect(advisorBadge({ enabled: true }, lead)).toBeUndefined();
		expect(advisorBadge({ enabled: false, model: peerRef }, lead)).toBeUndefined();
		expect(advisorBadge({ model: peerRef }, lead)).toEqual({ value: "peer", tone: "muted" });
		expect(advisorBadge({ model: "other/lead" }, lead)).toEqual({ value: "peer", tone: "warning" });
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
