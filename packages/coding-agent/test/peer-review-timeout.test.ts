import { type Api, createEmptyUsage, type Model } from "@caupulican/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { IsolatedCompletionOptions, IsolatedCompletionResult } from "../src/core/agent-session-contracts.ts";
import { PeerReviewController, type PeerReviewDependencies } from "../src/core/expert-routing/peer-review.ts";
import { PeerReviewJournal } from "../src/core/expert-routing/peer-review-journal.ts";
import { PeerSessionStore } from "../src/core/expert-routing/peer-session-store.ts";
import { resolveAdvisorSettings } from "../src/core/settings/model-routing-settings.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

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
const peer: Model<Api> = { ...lead, id: "reviewer", name: "Reviewer" };
const peerRef = `${peer.provider}/${peer.id}`;
const request = {
	stage: "plan" as const,
	objective: "Keep peer calls bounded.",
	artifact: "persist(record)",
	evidence: "persist(record)",
};
const reviewedJson = JSON.stringify({
	verdict: "no_findings",
	summary: "Looks good",
	findings: [],
	limitations: [],
});

function harness(advisor: Record<string, unknown>, runCompletion: PeerReviewDependencies["runCompletion"]) {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
	const journal = new PeerReviewJournal(() => manager);
	const settings = SettingsManager.inMemory({ advisor: advisor as never });
	const deps: PeerReviewDependencies = {
		getLead: () => ({ model: lead, thinkingLevel: "medium" }),
		getModels: () => [lead, peer],
		getAdvisorSettings: () => ({
			...settings.getAdvisorSettings(),
			revision: settings.getAdvisorSettingsRevision(),
		}),
		subscribeAdvisorSettings: (fn) => settings.subscribeChanges(fn),
		hasAuth: () => true,
		isExhausted: () => false,
		getJudge: () => undefined,
		runCompletion,
		runtime: {
			sessions: new PeerSessionStore(() => manager),
			isRoot: () => true,
			isSystemOneEnabled: () => false,
			getVerification: () => undefined,
			getCwd: () => process.cwd(),
			journal,
			hasBranchEntry: (id) => Boolean(manager.getEntry(id)),
			captureContext: async () => ({
				scope: {
					sessionId: manager.getSessionId(),
					contractDigest: "contract",
					candidateId: "candidate",
					candidateKind: "snapshot" as const,
					semanticEnabled: false,
				},
				operationCwd: "work",
				objective: request.objective,
				assertCurrent: async () => {},
			}),
		},
	};
	return new PeerReviewController(deps);
}

describe("peer review timeout, bounded wait, and stage-aware thinking", () => {
	it("validates timeoutMs and planThinkingLevel in resolveAdvisorSettings", () => {
		expect(
			resolveAdvisorSettings({ advisor: { timeoutMs: 45_000, planThinkingLevel: "low" } as never }),
		).toMatchObject({ enabled: true, timeoutMs: 45_000, planThinkingLevel: "low" });
		expect(resolveAdvisorSettings({ advisor: { timeoutMs: 0 } as never }).error).toMatch(/timeoutMs/);
		expect(resolveAdvisorSettings({ advisor: { timeoutMs: 4_000_000 } as never }).error).toMatch(/timeoutMs/);
		expect(resolveAdvisorSettings({ advisor: { planThinkingLevel: "bogus" } as never }).error).toMatch(
			/planThinkingLevel/,
		);
	});

	it("aborts a stuck peer when timeoutMs elapses and reports timeout", async () => {
		const controller = harness({ model: peerRef, thinkingLevel: "high", timeoutMs: 40 }, async (options) => {
			return await new Promise<IsolatedCompletionResult>((_resolve, reject) => {
				options.signal?.addEventListener("abort", () => reject(options.signal?.reason ?? new Error("aborted")), {
					once: true,
				});
			});
		});
		const result = await controller.review(request);
		expect(result.status).toBe("unavailable");
		if (result.status === "unavailable") expect(result.reason).toContain("timed out after 40ms");
	});

	it("returns pending on bounded waitMs without aborting the background run, and repeat call collects it", async () => {
		let finish!: (value: IsolatedCompletionResult) => void;
		const runCompletion = vi.fn(
			async (options: IsolatedCompletionOptions) =>
				await new Promise<IsolatedCompletionResult>((resolve, reject) => {
					options.signal?.addEventListener("abort", () => reject(new Error("should not abort")), { once: true });
					finish = resolve;
				}),
		);
		const controller = harness({ model: peerRef, thinkingLevel: "high", timeoutMs: 5_000 }, runCompletion);
		const first = await controller.review(request, undefined, 25);
		expect(first.status).toBe("pending");
		expect(first.reviewId).toBeTruthy();
		expect(controller.status().capacity.active).toBe(1);
		finish({ text: reviewedJson, usage: createEmptyUsage(), stopReason: "stop", messages: [] });
		const collected = await controller.review(request);
		expect(collected.status).toBe("reviewed");
		expect(runCompletion).toHaveBeenCalledTimes(1);
	});

	it("uses planThinkingLevel for plan/consult while keeping thinkingLevel for delivery", async () => {
		const seen: string[] = [];
		const controller = harness(
			{ model: peerRef, thinkingLevel: "high", planThinkingLevel: "low" },
			async (options) => {
				seen.push(options.thinkingLevel ?? "");
				return { text: reviewedJson, usage: createEmptyUsage(), stopReason: "stop", messages: [] };
			},
		);
		await controller.review({ ...request, stage: "plan" });
		await controller.review({ ...request, stage: "delivery" });
		expect(seen).toEqual(["low", "high"]);
	});
});
