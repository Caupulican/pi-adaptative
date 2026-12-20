import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ContextEngine, PrefixCustodyGate } from "../src/core/context-engine/index.ts";
import { CoworkReviewState } from "../src/core/cowork/review-state.ts";
import { AdvisoryPolicyEngine, DeterministicPolicyGate, type PolicyRequest } from "../src/core/policy-engine/index.ts";

describe("DeterministicPolicyGate cowork completion gate", () => {
	const repoRoot = resolve("/tmp/policy-cowork-repo");
	const completionRequest: PolicyRequest = {
		action: "completion",
		subject: "finish-task",
		repoRoot,
		cwd: repoRoot,
	};

	it("blocks completion when CoworkReviewStatePort reports active blocks even if AdvisoryPolicyEngine returns allow score 1.0", async () => {
		const coworkState = new CoworkReviewState();
		const hashes = new Map<string, string>([[`${repoRoot}::src/feature.ts`, "diff-hash-1"]]);
		coworkState.applyVerdict({
			verdict: "block",
			repoRoot,
			file: "src/feature.ts",
			diffHash: "diff-hash-1",
			reason: "Owner rejected change",
			at: 100,
		});

		const gate = new DeterministicPolicyGate({
			coworkGate: {
				coworkState,
				getCurrentDiffHash: (root, file) => hashes.get(`${resolve(root)}::${file}`),
			},
		});
		const advisoryEngine = new AdvisoryPolicyEngine({
			evaluator: {
				source: "mock-jev",
				evaluate: async () => ({ score: 1.0, confidence: 1.0, summary: "allow" }),
			},
		});

		const advisory = await advisoryEngine.evaluate(completionRequest);
		expect(advisory).toMatchObject({
			lane: "advisory",
			status: "ok",
			source: "mock-jev",
			score: 1,
			confidence: 1,
			summary: "allow",
		});

		const blocked = gate.check(completionRequest, advisory);
		expect(blocked.allowed).toBe(false);
		expect(blocked.advisory).toEqual(advisory);
		expect(blocked.deterministic).toMatchObject({
			lane: "deterministic",
			decision: "deny",
			ruleId: "cowork.completion_blocked",
			blockedRecords: [
				expect.objectContaining({
					repoRoot,
					file: "src/feature.ts",
					diffHash: "diff-hash-1",
					reason: "Owner rejected change",
				}),
			],
		});

		// Non-completion actions are not blocked by the completion-only cowork gate.
		const toolDecision = gate.check({ action: "tool_call", subject: "read", repoRoot }, advisory);
		expect(toolDecision.allowed).toBe(true);
		expect(toolDecision.deterministic).toEqual({ lane: "deterministic", decision: "allow" });

		// Once accepted, completion passes.
		coworkState.applyVerdict({
			verdict: "accept",
			repoRoot,
			file: "src/feature.ts",
			diffHash: "diff-hash-1",
			at: 101,
		});
		const cleared = gate.check(completionRequest, advisory);
		expect(cleared.allowed).toBe(true);
		expect(cleared.deterministic).toEqual({ lane: "deterministic", decision: "allow" });
	});

	it("keeps advisory errors failed_open without bypassing deterministic denials", async () => {
		const coworkState = new CoworkReviewState();
		coworkState.applyVerdict({
			verdict: "block",
			repoRoot,
			file: "src/locked.ts",
			diffHash: "h1",
			reason: "Hold",
			at: 1,
		});
		const gate = new DeterministicPolicyGate({
			coworkGate: {
				coworkState,
				getCurrentDiffHash: () => "h1",
			},
		});
		const advisoryEngine = new AdvisoryPolicyEngine({
			evaluator: {
				source: "throwing-jev",
				evaluate: async () => {
					throw new Error("boom");
				},
			},
		});
		const advisory = await advisoryEngine.evaluate(completionRequest);
		expect(advisory).toMatchObject({
			lane: "advisory",
			status: "failed_open",
			source: "throwing-jev",
			warning: "boom",
		});
		expect(gate.check(completionRequest, advisory).allowed).toBe(false);
	});

	it("blocks completion while coworkGate.isHeld() or coworkState hold is active", () => {
		const coworkState = new CoworkReviewState();
		let held = true;
		const explicitHoldGate = new DeterministicPolicyGate({
			coworkGate: {
				coworkState,
				getCurrentDiffHash: () => undefined,
				isHeld: () => held,
				getHoldReason: () => "Owner inspecting",
			},
		});
		const paused = explicitHoldGate.check(completionRequest);
		expect(paused.allowed).toBe(false);
		expect(paused.deterministic).toMatchObject({
			lane: "deterministic",
			decision: "deny",
			ruleId: "cowork.paused",
		});

		held = false;
		expect(explicitHoldGate.check(completionRequest).allowed).toBe(true);

		const stateHoldGate = new DeterministicPolicyGate({
			coworkGate: {
				coworkState,
				getCurrentDiffHash: () => undefined,
			},
		});
		coworkState.applyVerdict({ verdict: "pause", repoRoot, reason: "Hold edits", at: 20 });
		expect(stateHoldGate.check(completionRequest).allowed).toBe(false);
		coworkState.applyVerdict({ verdict: "resume", repoRoot, at: 21 });
		expect(stateHoldGate.check(completionRequest).allowed).toBe(true);
	});

	it("counts only new owner rejections on dispatch, independently for each submission", () => {
		const state = new CoworkReviewState();
		let currentHash: string | undefined;
		const gate = new DeterministicPolicyGate({
			coworkGate: { coworkState: state, getCurrentDiffHash: () => currentHash },
		});
		const lease = {};
		state.applyVerdict({ verdict: "block", repoRoot, file: "one.ts", at: 10 });
		expect(gate.checkCompletion(completionRequest)?.notice).toBeUndefined();
		expect(gate.checkCompletion(completionRequest, lease)?.notice).toContain("one.ts");
		currentHash = "baseline";
		expect(gate.checkCompletion(completionRequest, lease)?.notice).toBeUndefined();
		state.applyVerdict({ verdict: "block", repoRoot, file: "two.ts", at: 11 });
		const added = gate.checkCompletion(completionRequest, lease);
		expect(added?.notice).toContain("two.ts");
		expect(added?.notice).not.toContain("one.ts");
		state.applyVerdict({ verdict: "accept", repoRoot, file: "two.ts", at: 12 });
		expect(gate.checkCompletion(completionRequest, lease)?.notice).toBeUndefined();
		expect(gate.checkCompletion(completionRequest, {})?.notice).toContain("one.ts");
		state.applyVerdict({ verdict: "pause", repoRoot, at: 13 });
		expect(gate.checkCompletion(completionRequest, {})?.notice).toBeUndefined();
		state.applyVerdict({ verdict: "resume", repoRoot, at: 14 });
		currentHash = "revised";
		expect(gate.checkCompletion(completionRequest, lease)).toBeUndefined();
	});

	it("denies completion without a corrective prompt when the saved review cannot be verified", () => {
		const state = new CoworkReviewState({
			load: () => {
				throw new Error("unreadable storage");
			},
			save: () => {},
		});
		const gate = new DeterministicPolicyGate({
			coworkGate: { coworkState: state, getCurrentDiffHash: () => undefined },
		});
		expect(gate.check(completionRequest).allowed).toBe(false);
		const hold = gate.checkCompletion(completionRequest, {});
		expect(hold?.ruleId).toBe("cowork.unavailable");
		expect(hold?.notice).toBeUndefined();
		expect(gate.check({ ...completionRequest, action: "tool_call" }).allowed).toBe(true);
	});
});

describe("ContextEngine + PrefixCustodyGate", () => {
	const lane = "anthropic:claude:sonnet";

	it("rejects stale PrefixEpoch and lane mismatches", () => {
		const gate = new PrefixCustodyGate();
		const engine = new ContextEngine({ laneFingerprint: lane, initialEpoch: 0, warm: false, gate });
		const staleEpoch = engine.epoch;

		const compact = engine.applyMutation({
			kind: "compact",
			expectedEpoch: staleEpoch,
			explicit: true,
			reason: "manual compact",
		});
		expect(compact).toMatchObject({
			allowed: true,
			advancesEpoch: true,
			nextEpoch: { epoch: 1, laneFingerprint: lane },
		});
		expect(engine.epoch).toEqual({ epoch: 1, laneFingerprint: lane });

		const staleDecision = engine.applyMutation({
			kind: "append",
			expectedEpoch: staleEpoch,
			addedMessages: 1,
			reason: "late append",
		});
		expect(staleDecision).toMatchObject({
			allowed: false,
			code: "stale_epoch",
			deferToColdMoment: false,
		});
		expect(engine.epoch).toEqual({ epoch: 1, laneFingerprint: lane });

		const wrongLane = engine.applyMutation({
			kind: "append",
			expectedEpoch: { epoch: 1, laneFingerprint: "openai:gpt:other" },
			addedMessages: 1,
		});
		expect(wrongLane).toMatchObject({
			allowed: false,
			code: "lane_mismatch",
			deferToColdMoment: false,
		});
	});

	it("rejects warm cold_skill_swap with deferToColdMoment and drains deferred mutations at cold moment", () => {
		const gate = new PrefixCustodyGate();
		const engine = new ContextEngine({ laneFingerprint: lane, initialEpoch: 0, warm: true, gate });

		const directReject = engine.applyMutation({
			kind: "cold_skill_swap",
			expectedEpoch: engine.epoch,
			atColdBoundary: false,
			reason: "swap active skill set",
		});
		expect(directReject).toMatchObject({
			allowed: false,
			code: "warm_skill_swap",
			deferToColdMoment: true,
		});
		expect(engine.currentPrefix.warm).toBe(true);
		expect(engine.epoch.epoch).toBe(0);

		// Commit and accept a turn carrying a warm cold_skill_swap: it defers instead of rewriting warm bytes.
		engine.beginTurn("turn-warm-swap");
		engine.commitTurn([
			{
				kind: "cold_skill_swap",
				expectedEpoch: engine.epoch,
				atColdBoundary: false,
				reason: "deferred skill refresh",
			},
		]);
		expect(engine.pendingColdCount()).toBe(0);
		engine.acceptTurn();
		expect(engine.pendingColdCount()).toBe(1);
		expect(engine.currentPrefix.warm).toBe(true);
		expect(engine.epoch.epoch).toBe(0);

		// Draining at the cold boundary marks the prefix cold, applies the deferred swap, and advances epoch once.
		const drained = engine.drainColdMoment("cache_ttl_expired");
		expect(drained).toEqual(["cold_skill_swap"]);
		expect(engine.pendingColdCount()).toBe(0);
		expect(engine.currentPrefix.warm).toBe(false);
		expect(engine.epoch).toEqual({ epoch: 1, laneFingerprint: lane });

		// Subsequent drains are no-ops.
		expect(engine.drainColdMoment("already_cold")).toEqual([]);
		expect(engine.epoch.epoch).toBe(1);
	});
});
