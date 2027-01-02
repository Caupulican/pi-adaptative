import "./setup-tool-catalog.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEmptyUsage, getModel } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { workerLearningResult } from "../src/core/delegation/worker-outcome-learning.ts";
import { initiativeScope } from "../src/core/models/initiative.ts";
import { InitiativeEdits } from "../src/core/models/initiative-proof.ts";
import { OutcomeLedgerStore } from "../src/core/models/outcome-ledger-store.ts";
import {
	ORDINARY_INITIATIVE_RESERVATION,
	ORDINARY_WORK_CONTINUATION_TYPE,
} from "../src/core/orchestration/ordinary-work-policy.ts";
import type { OrdinaryWorkRecord } from "../src/core/orchestration/ordinary-work-store.ts";
import { OrdinaryInitiative } from "../src/core/ordinary-initiative.ts";
import type { OrdinaryWorkEvidence } from "../src/core/ordinary-work-controller.ts";
import { DEFAULT_WORKER_OUTCOME_SETTINGS } from "../src/core/settings/worker-outcome-settings.ts";
import { collectClaimReceipts, RevisionEvidence } from "../src/core/system-one/claim-delivery.ts";
import { sessionToolApplicability } from "../src/core/tool-applicability-gate.ts";
import { stampToolInvocation } from "../src/kernel/tool-invocation-receipt.ts";
import { stampTurnOrigin } from "../src/kernel/turn-origin-stamp.ts";
import type { AgentMessage } from "../src/kernel/types.ts";
import type { Outcome } from "../src/kernel/worker-outcome-contract.ts";

const now = Date.parse("2026-12-01T12:00:00Z");
const policy = DEFAULT_WORKER_OUTCOME_SETTINGS.learning;
const key = {
	scope: initiativeScope(["worker-1", "repo"]),
	modelRef: "provider/model",
	toolSurface: "read+write",
	taskClass: "implementer:w:1",
};
const temporary = () => mkdtempSync(join(tmpdir(), "pi-initiative-"));

it("earns initiative only in the proven scope, decays, and never replays a contradicted pass at the cap", () => {
	const dir = temporary();
	try {
		const open = () =>
			new OutcomeLedgerStore(join(dir, "outcomes.json"), {
				readOnly: false,
				fingerprint: () => ({ id: "fixture", cpu: "fixture", cores: 2, totalMemGb: 8 }),
			});
		const ledger = open();
		const observe = (id: number, result: "verified" | "corrected" = "verified") =>
			ledger.observe(
				{
					...key,
					sessionId: "s",
					attemptId: String(id),
					prior: { alpha: 1, beta: 1 },
					coverage: result === "verified" ? 1 : 0,
					initiative: { at: now + id, scope: key.scope, result, voluntary: false },
				},
				policy,
				now + 10,
			);
		expect(ledger.initiative(key, "required", policy, now).action).toBe("assist");
		for (const [id, action] of ["investigate", "investigate", "prepare", "prepare", "own"].entries()) {
			expect(observe(id)).toBe(true);
			expect(observe(id)).toBe(false);
			expect(open().initiative(key, "optional", policy, now + 10).action).toBe(action);
		}
		expect(observe(5)).toBe(false);
		expect(
			ledger.initiative({ ...key, scope: initiativeScope(["worker-2", "repo"]) }, "optional", policy, now + 10)
				.level,
		).toBe(0);
		expect(ledger.initiative(key, "busy", policy, now + 10).action).toBe("observe");
		expect(ledger.initiative(key, "optional", policy, now + 100 * 86400000).level).toBe(0);
		expect(observe(1, "corrected")).toBe(true);
		expect(observe(1)).toBe(false);
		expect(open().initiative(key, "optional", policy, now + 11)).toMatchObject({ level: 0, reason: "corrected" });
		expect(observe(6, "corrected")).toBe(true);
		expect(open().initiative(key, "optional", policy, now + 11).failures).toBe(2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("withholds full credit for a worker's claim alone or a failure that covers every requirement", () => {
	const outcome = {
		v: 1,
		outcomeId: "outcome-t-1",
		scope: "lane",
		nodeId: "t",
		objectiveId: "objective",
		generation: 1,
		status: "succeeded",
		blocker: "none",
		attribution: "none",
		sourceCodes: [],
		coverage: { required: [], covered: [], uncovered: [] },
		assurance: "unverified",
		artifacts: [],
		changedFiles: [],
		cost: { usd: 0, metered: false, inputTokens: 0, outputTokens: 0 },
		durationMs: 0,
		attempts: [],
		nextAction: { kind: "accept" },
		ladder: { rung: 0, exit: "accepted" },
		recordedAt: new Date(now).toISOString(),
	} satisfies Outcome;
	expect(workerLearningResult(outcome, { checked: true, corrected: false })).toBeUndefined();
	expect(workerLearningResult({ ...outcome, assurance: "host_verified" })).toBeUndefined();
	expect(workerLearningResult({ ...outcome, assurance: "host_verified" }, { checked: true, corrected: false })).toBe(
		"verified",
	);
	expect(workerLearningResult({ ...outcome, assurance: "independently_verified" })).toBe("verified");
	expect(
		workerLearningResult({
			...outcome,
			status: "failed",
			blocker: "verification_failed",
			attribution: "model",
			coverage: { required: ["r"], covered: [{ id: "r", by: "requirement_check" }], uncovered: [] },
		}),
	).toBe("corrected");
});

const model = getModel("xai", "grok-4.7-build-fast")!;
function operation(
	id: string,
	name: string,
	args: Record<string, unknown>,
	details: Record<string, unknown> = {},
): AgentMessage[] {
	return [
		{
			role: "assistant",
			provider: model.provider,
			model: model.id,
			api: model.api,
			content: [{ type: "toolCall", id, name, arguments: args }],
			usage: createEmptyUsage(),
			stopReason: "toolUse",
			timestamp: now,
		},
		{
			role: "toolResult",
			toolName: name,
			toolCallId: id,
			content: [],
			timestamp: now,
			isError: false,
			details: stampToolInvocation(details, {
				version: 1,
				requestId: id,
				execution: "completed",
				operationStatus: "success",
				postprocessingFailures: [],
			}),
		},
	];
}
const edit = (path: string) => operation(path, "edit", { path, oldText: "before", newText: "after" });
const check = () =>
	operation(
		"check",
		"bash",
		{ command: "tsc --noEmit" },
		{ piVerification: { version: 1, id: "proof", status: "passed", outcome: "executed", evidence: "command" } },
	);

it("ties verification to a subsequent request, invalidating pre-edit, sibling and replayed checks", () => {
	const proof = new RevisionEvidence();
	collectClaimReceipts([...edit("a"), ...check(), ...edit("b"), ...check()], [], proof);
	expect(proof.files).toEqual(["a", "b"]);
	expect(proof.verified).toBe(false);
	proof.beginRequest();
	proof.change("c");
	proof.check(true);
	expect(proof.verified).toBe(false);
	proof.beginRequest();
	proof.codeMode(
		{
			kind: "codemode_execute",
			codeMode: {
				verifiedChecks: true,
				calls: 1,
				outcomes: { ok: 1, error: 0, refused: 0, limit: 0, cancelled: 0 },
				tools: ["bash"],
			},
		},
		true,
	);
	expect(proof.verified).toBe(true);
	proof.codeMode({ kind: "codemode_execute", codeMode: { unsettledAfterAbort: 1, outcomes: {} } }, false);
	expect(proof.verified).toBe(false);
});

it("treats contradictory outer and nested mutation signals as changes, not successful checks", () => {
	const check = {
		verifiedChecks: true,
		readOnly: true,
		calls: 1,
		tools: ["bash"],
		outcomes: { ok: 1, error: 0, refused: 0, limit: 0, cancelled: 0 },
	};
	for (const details of [
		{ settledMutations: 1, codeMode: check },
		{ settledMutations: 0, codeMode: { ...check, settledMutations: 1 } },
		{ codeMode: { ...check, changedPaths: ["a"] } },
		{ codeMode: { ...check, tools: ["edit"], settledMutations: 0 } },
	]) {
		const revision = new RevisionEvidence();
		revision.beginRequest();
		revision.change("a");
		revision.beginRequest();
		revision.check(true);
		revision.codeMode({ kind: "codemode_execute", ...details }, true);
		expect(revision.verified).toBe(false);
	}
});

it("does not promote a verification racing an opaque operation, in either settlement order", () => {
	for (const checkFirst of [true, false]) {
		const revision = new RevisionEvidence();
		revision.beginRequest();
		revision.change("a");
		revision.beginRequest();
		if (checkFirst) revision.check(true);
		revision.invalidate();
		if (!checkFirst) revision.check(true);
		expect(revision.verified).toBe(false);
		revision.beginRequest();
		revision.check(true);
		expect(revision.verified).toBe(true);
	}
});

it("ties native repairs to the last confirmed file revision, never a duplicate or historical match", () => {
	const history = new InitiativeEdits();
	const replace = [{ oldText: "after" }];
	history.record("a", [{ newText: "after" }], "before", "after");
	expect(() => history.assertCurrent("a", replace, "after")).not.toThrow();
	expect(() => history.assertCurrent("a", replace, "other after")).toThrow();
	history.record("a", [{ newText: "after" }], "before after", "after after");
	expect(() => history.assertCurrent("a", replace, "after after")).toThrow();
	history.record("a", [{ newText: "removed" }], "after after", "removed after");
	expect(() => history.assertCurrent("a", replace, "removed after")).toThrow();
	expect(() => history.assertCurrent("a", replace, "after")).toThrow();
});

it("rechecks the exact ordinary lease, actor, tools, subscription and edit anchor before optional work", () => {
	const dir = temporary();
	try {
		let subscribed = true;
		const tools = ["edit", "read"];
		const root = new OrdinaryInitiative({
			getAgentDir: () => dir,
			getCwd: () => dir,
			getModel: () => model,
			getActiveToolNames: () => [...tools],
			getEnvelope: () => undefined,
			getModelRegistry: () => ({ isUsingSubscription: () => subscribed }),
			busy: () => false,
			getSettingsManager: () => ({
				getWorkerOutcomeSettings: () => DEFAULT_WORKER_OUTCOME_SETTINGS,
				getProactivitySettings: () => ({
					enabled: true,
					activeWork: { enabled: true, maxAnglesPerWorkEpoch: 1, maxAnglesPerSession: 3 },
				}),
			}),
			manifests: () => ({ noteRootInitiative: vi.fn() }),
		} as unknown as ConstructorParameters<typeof OrdinaryInitiative>[0]);
		const opening: AgentMessage = { role: "user", content: "Repair both files", timestamp: now };
		stampTurnOrigin(opening, { v: 1, k: "owner-typed" });
		const record: OrdinaryWorkRecord = {
			sessionId: "s",
			openingEntryId: "request",
			frontierEntryId: "request",
			status: "active",
			continuationCount: 0,
			generation: 1,
			revision: 1,
			leaseId: "lease",
			openedAt: now,
			updatedAt: now,
		};
		const evidence = {
			opening,
			ownerInputs: [{}],
			messages: [opening, ...edit("a"), ...edit("b"), ...check()],
			entries: [],
			record,
		} as unknown as OrdinaryWorkEvidence;
		for (let i = 0; i < 5; i++) {
			const input = { ...record, openingEntryId: `earlier-${i}` };
			const result = root.assess({ ...evidence, record: input }, "optional", now + i, () => [])!;
			result.learn({ ...input, status: "fulfilled", updatedAt: now + i });
		}
		root.editsFor(record)?.record("a", [{ newText: "after" }], "before", "after");
		const assessment = root.assess(evidence, "optional", now + 10, () => [])!;
		expect(assessment.decision.action).toBe("own");
		const held = { ...record, revision: 2, reason: ORDINARY_INITIATIVE_RESERVATION };
		root.start(held, assessment);
		root.admit(held, model);
		const replace = { path: "a", oldText: "after", newText: "corrected" };
		expect(root.checkTool(held, "edit", replace, true)).toBeUndefined();
		expect(root.checkTool(held, "edit", { ...replace, oldText: "other" }, true)).toMatchObject({ block: true });
		expect(root.checkTool(held, "edit", replace, false)).toMatchObject({ block: true });
		expect(root.checkTool(held, "bash", {}, true)).toMatchObject({ block: true });
		expect(root.current({ ...held, revision: 3 })).toBe(false);
		expect(root.current({ ...held, leaseId: "replacement" })).toBe(false);
		subscribed = false;
		expect(root.current(held)).toBe(false);
		subscribed = true;
		tools.push("write");
		expect(root.current(held)).toBe(false);
		tools.pop();
		root.admit(held, model);
		expect(root.answerOnly).toBe(true);
		root.admit(held, model);
		expect(root.checkTool(held, "read", {}, true)).toMatchObject({ block: true });
		expect(() => root.admit(held, model)).toThrow();
		root.end();
		expect(() => root.admit(held, model)).toThrow();
		let current: OrdinaryWorkRecord = held;
		const gate = sessionToolApplicability({
			getSource: () => ({ source: "builtin" }),
			angleActive: () => false,
			work: { initiative: root, current: () => current },
		} as unknown as Parameters<typeof sessionToolApplicability>[0]);
		const review = (reserved: OrdinaryWorkRecord): AgentMessage => ({
			role: "custom",
			customType: ORDINARY_WORK_CONTINUATION_TYPE,
			content: "Review",
			display: false,
			details: { ...reserved, initiative: true },
			timestamp: now,
		});
		expect(gate("bash", {})).toMatchObject({ block: true });
		expect(gate("read", {}, review(held))).toMatchObject({ block: true });
		current = record;
		expect(gate("bash", {}, review(held))).toMatchObject({ block: true });
		expect(gate("bash", {}, opening)).toBeUndefined();
		current = { ...held, generation: 2, revision: 3 };
		root.start(current, assessment);
		root.admit(current, model);
		expect(gate("read", {}, review(held))).toMatchObject({ block: true });
		expect(gate("read", {}, review(current))).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
