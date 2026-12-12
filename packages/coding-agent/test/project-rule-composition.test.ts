import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import {
	attachSessionAdaptiveRuntime,
	createSessionProjectRules,
	type SessionAdaptiveRuntimeAttachDeps,
	type SessionProjectRulesWiringDeps,
} from "../src/core/agent-session-composition.ts";
import {
	ObjectiveExecutionController,
	type ObjectiveExecutionControllerDeps,
} from "../src/core/objective-execution/objective-execution-controller.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import { SessionProjectRules } from "../src/core/project-rules/session-project-rules.ts";
import { SystemOneDisabledError } from "../src/core/system-one/access.ts";
import type { TerminalCompletionOptions } from "../src/core/system-one/completion-proof.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

function objectiveLoop(
	rules: SessionProjectRules,
	noteControlDirective: () => void,
	route: "completion_candidate" | "deterministic_test" | "retrieve",
) {
	const runtime = emptyProjection();
	const now = "2026-11-26T12:00:00.000Z";
	runtime.objectives = {
		o: {
			objective: {
				schemaVersion: 1,
				objectiveId: "o",
				title: "Review",
				description: "Review",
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
	const controller = new ObjectiveExecutionController({
		runtime: { reconcileObjective: async () => runtime },
		rootExecutor: { execute: async () => {} },
		systemOne: { noteControlDirective },
		projectRules: rules,
	});
	vi.spyOn(controller, "evaluateRouteOnce").mockResolvedValue({
		schema_version: "1.0",
		cycle_id: "c",
		objective_id: "o",
		route,
		reason_codes: [],
	});
	return controller;
}

it("keeps distinct rules with the same slug and delivers each phase to its own verification owner", async () => {
	const noteControlDirective = vi.fn();
	const emit = vi.fn();
	const prefix = "Before accepting the project work verify the ";
	const text = ["mutation", "task_postflight", "completion"]
		.flatMap((phase) =>
			["first", "second", "first"].map((item) => `- ${prefix}${item} <!-- system-one: phase=${phase} -->`),
		)
		.join("\n");
	const evaluate = vi.fn(async (_program: unknown, state: { rules: { id: string }[] }) => ({
		answers: Object.fromEntries(state.rules.map(({ id }) => [`violate::${id}`, { noul: 1 }])),
	}));
	const rules = createSessionProjectRules({
		cwd: ".",
		resourceLoader: { getAgentsFiles: () => ({ agentsFiles: [{ path: "AGENTS.md", content: text }] }) },
		ownerRules: { list: () => [] },
		systemOne: {
			configured: true,
			semanticDecisionEngine: () => ({ evaluate }),
		} as unknown as SessionProjectRulesWiringDeps["systemOne"],
		sessionManager: { appendCustomEntry: vi.fn() },
		emit,
		getSystemOneController: () => ({ noteControlDirective }),
		getOperatorProjection: () => {
			throw new Error("verification must not queue a repair");
		},
	});
	expect(new Set(rules.getRules().map((rule) => rule.rule_id)).size).toBe(6);
	const input = { objectiveId: "o", changedFiles: [] };
	expect(await rules.acceptMutation({ ...input, toolName: "edit", patch: "patch" }, "written")).toMatchObject({
		blocked: true,
	});
	expect(noteControlDirective).toHaveBeenCalledTimes(1);
	for (const route of ["deterministic_test", "retrieve", "completion_candidate"] as const) {
		noteControlDirective.mockClear();
		await objectiveLoop(rules, noteControlDirective, route).runCycles("o", 1);
		expect(noteControlDirective).toHaveBeenCalledTimes(1);
		expect(noteControlDirective).toHaveBeenCalledWith(
			expect.objectContaining({
				reasonCodes: expect.arrayContaining([expect.stringContaining("first"), expect.stringContaining("second")]),
			}),
		);
	}
	expect(evaluate).toHaveBeenCalledTimes(4);
	expect(emit).toHaveBeenCalledTimes(4);
	expect(rules.getQueuedRepairWork()).toEqual([]);
});

it("does not publish findings when a rule evaluation resolves after cancellation", async () => {
	const abort = new AbortController();
	const emitViolation = vi.fn();
	const rules = new SessionProjectRules({
		cwd: ".",
		getTrustedRuleSources: () => [
			{ path: "AGENTS.md", content: "- Require proof <!-- system-one: phase=completion -->" },
		],
		getOwnerRulePolicies: () => [],
		isSystemOneConfigured: () => true,
		getDecisionEngine: () => ({
			evaluate: async () => {
				abort.abort(new Error("session replaced"));
				return {};
			},
		}),
		recordRepairWork: vi.fn(),
		emitViolation,
	});
	const note = vi.fn();
	await expect(objectiveLoop(rules, note, "completion_candidate").runCycles("o", 1, abort.signal)).rejects.toThrow(
		"session replaced",
	);
	expect(note).not.toHaveBeenCalled();
	expect(emitViolation).not.toHaveBeenCalled();
	expect(rules.getQueuedRepairWork()).toEqual([]);
});

it("binds the live System One controller and rechecks delayed transactions at directory admission", async () => {
	const deps: ObjectiveExecutionControllerDeps = { runtime: { reconcileObjective: async () => emptyProjection() } };
	const objectiveController = new ObjectiveExecutionController(deps);
	objectiveController.bindSessionExecutors(Object.freeze({ mode: "objective_primary" as const }));
	objectiveController.bindSessionExecutors({ mode: "objective_shadow" });
	expect(objectiveController.getMode()).toBe("objective_shadow");
	const controller = {
		peekControlDirective: vi.fn(),
		executeCompletionTransaction: vi.fn(),
		commitTerminalCompletion: vi.fn(),
	};
	let enabled = false;
	attachSessionAdaptiveRuntime(
		{
			cwd: tmpdir(),
			sessionManager: SessionManager.inMemory(ownerSessionStorageRoots(tmpdir())),
			setObjectiveExecutionController: vi.fn(),
			goals: { objectiveRootExecutor: vi.fn() },
			getExecutionCharter: vi.fn(),
			settingsManager: { getNpmCommand: vi.fn() },
			getExecutionLoopMode: vi.fn(),
			getSystemOneController: () => (enabled ? controller : undefined),
			runtimeBuilder: {
				withTaskDirectoryContext: async (run: () => unknown) => {
					await Promise.resolve();
					return run();
				},
			},
		} as unknown as SessionAdaptiveRuntimeAttachDeps,
		{ objectiveController },
	);
	expect(deps.systemOne).toBeUndefined();
	enabled = true;
	const bound = deps.systemOne;
	if (!bound?.executeCompletionTransaction || !bound.commitTerminalCompletion) throw new Error("missing live port");
	bound.peekControlDirective?.();
	const judgment = bound.executeCompletionTransaction(false);
	const proof = { objectiveId: "o", candidateDigest: "fixture" };
	const commit = bound.commitTerminalCompletion(proof);
	enabled = false;
	expect(deps.systemOne).toBeUndefined();
	await expect(judgment).rejects.toBeInstanceOf(SystemOneDisabledError);
	await expect(commit).rejects.toBeInstanceOf(SystemOneDisabledError);
	expect(controller.executeCompletionTransaction).not.toHaveBeenCalled();
	expect(controller.commitTerminalCompletion).not.toHaveBeenCalled();
	enabled = true;
	deps.systemOne?.peekControlDirective?.();
	expect(controller.peekControlDirective).toHaveBeenCalledTimes(2);

	const assertCurrent = vi.fn();
	const storeProof = vi.fn();
	controller.commitTerminalCompletion.mockImplementationOnce(
		async (_proof: unknown, options: TerminalCompletionOptions) => {
			options.assertCurrent?.();
			await Promise.resolve();
			enabled = false;
			options.assertCurrent?.();
			storeProof();
		},
	);
	await expect(bound.commitTerminalCompletion(proof, { assertCurrent })).rejects.toBeInstanceOf(
		SystemOneDisabledError,
	);
	expect(assertCurrent).toHaveBeenCalledOnce();
	expect(storeProof).not.toHaveBeenCalled();
});
