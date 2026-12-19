import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { GOAL_STATE_CUSTOM_TYPE } from "../src/core/goals/session-goal-state.ts";
import { completionFailuresToRepairWork } from "../src/core/objective-execution/objective-repair-work.ts";
import type { ObjectiveRoute } from "../src/core/objective-execution/objective-route.ts";
import { repairTaskId } from "../src/core/objective-execution/session-objective-runtime.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { type CreateAgentSessionResult, createAgentSession } from "../src/core/sdk.ts";
import { SettingsManager } from "../src/core/settings/settings-manager.ts";
import { AuthStorage } from "../src/core/storage/auth-storage.ts";
import { emptyCanonicalHydration } from "../src/core/system-one/canonical-truth.ts";
import { accountRequestDirective } from "../src/core/system-one/control-directive.ts";
import { SemanticVerificationObligationTracker } from "../src/core/system-one/verification-obligations.ts";
import { createSessionVerificationStorage } from "../src/core/system-one/verification-session-storage.ts";
import { handleVerificationCommand } from "../src/modes/interactive/verification-commands.ts";

async function withOfflineAdaptiveSession(
	run: (created: CreateAgentSessionResult, settingsManager: SettingsManager) => Promise<void>,
	tools?: string[],
) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-retained-findings-"));
	const agentDir = join(cwd, "agent");
	const settingsManager = SettingsManager.inMemory({
		systemOne: { enabled: true, provider: "typesafe" },
		modelRouter: { enabled: false },
		proactivity: { enabled: false },
		autoLearn: { enabled: false },
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		installMissingPackages: false,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	const systemOneFetch = vi.fn(async () => {
		throw new Error("Finding management must stay offline");
	});
	vi.stubEnv("PI_SYSTEM_ONE_DISABLED", undefined);
	try {
		await resourceLoader.reload();
		const created = await createAgentSession({
			tools,
			cwd,
			agentDir,
			settingsManager,
			resourceLoader,
			model: getModel("openai", "gpt-4.1"),
			authStorage: AuthStorage.inMemory({
				openai: { type: "api_key", key: "synthetic-model-fixture" },
				typesafe: { type: "api_key", key: "synthetic-system-one-fixture" },
			}),
			systemOneFetch,
		});
		try {
			await run(created, settingsManager);
			expect(systemOneFetch).not.toHaveBeenCalled();
		} finally {
			await created.session.disposeAndWait();
		}
	} finally {
		vi.unstubAllEnvs();
		rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
}

it("lets the owner waive retained findings after disabling System One without evaluating or claiming proof", async () => {
	await withOfflineAdaptiveSession(async ({ session, sessionManager }, settingsManager) => {
		const controller = session.systemOneController;
		if (!controller) throw new Error("Expected an enabled System One controller");
		const evaluate = vi.spyOn(controller.adapter, "evaluate");
		controller.verification.require("review", ["Check layout", "Check focus"]);
		const [first, second] = session.listVerificationFindings();
		settingsManager.setSystemOneSettings({ enabled: false });
		expect(session.systemOneController).toBeUndefined();
		expect(session.getSemanticVerificationObligations()).toEqual([]);
		const host = {
			listVerificationFindings: () => session.listVerificationFindings(),
			waiveVerificationFindings: session.waiveVerificationFindings.bind(session),
			showText: vi.fn(),
			showError: vi.fn(),
			showStatus: vi.fn(),
		};
		await handleVerificationCommand(host, "/verification list");
		expect(host.showText).toHaveBeenCalledWith(expect.stringContaining(first.id));
		await handleVerificationCommand(host, `/verification waive ${first.id}`);
		expect(host.showError).toHaveBeenCalledOnce();
		expect(session.listVerificationFindings()).toEqual([first, second]);
		await handleVerificationCommand(host, `/verification waive ${first.id} Reviewed manually`);
		expect(session.listVerificationFindings()).toEqual([second]);
		const journal = new SemanticVerificationObligationTracker(createSessionVerificationStorage(() => sessionManager));
		expect(journal.peek(first.id)?.resolution).toMatchObject({ disposition: "waived", note: "Reviewed manually" });
		expect(journal.status().receipts).toEqual([]);
		await handleVerificationCommand(host, "/verification waive all Accepted remaining risk");
		expect(journal.status().obligations).toEqual([]);
		expect(evaluate).not.toHaveBeenCalled();
	});
});

it("delivers an SDK repair to a session subscriber once, before worker startup", async () => {
	await withOfflineAdaptiveSession(
		async ({ session }) => {
			const lanes = session.backgroundLanes;
			// Exercise the installed SDK adapter without dispatching a model judgment.
			const adapter = session.objectiveExecutionController?.["deps"].runtime;
			if (!adapter?.ensureRepairTasks) throw new Error("Expected the SDK objective runtime");
			const { objectiveId } = lanes.taskRuntime.createObjective({ title: "Review", description: "Check handoff" });
			const repairs = completionFailuresToRepairWork([{ gate_id: "receipt" }], objectiveId);
			const onCommit = vi.fn();
			const stop = session.subscribeOrchestrationStore(onCommit);
			try {
				await adapter.ensureRepairTasks(objectiveId, repairs);
				await adapter.ensureRepairTasks(objectiveId, repairs);
				expect(onCommit).toHaveBeenCalledTimes(1);
				const projection = await adapter.reconcileObjective(objectiveId);
				expect(projection).toBe(lanes.getTaskRuntimeSnapshot());
				expect(projection.tasks[repairTaskId(repairs[0])]?.task.objectiveId).toBe(objectiveId);
				expect(lanes.getWorkerResourceSnapshot()).toBeUndefined();
			} finally {
				stop();
			}
		},
		["read"],
	);
});

it("skips idle objective stages and rechecks the branch before each stage", async () => {
	await withOfflineAdaptiveSession(async ({ session, sessionManager }) => {
		const controller = session.systemOneController!;
		expect(controller.needsTurnValidation()).toBe(false);
		const route = vi.spyOn(session.objectiveExecutionController!, "getLastRoute");
		route.mockReturnValueOnce({ objective_id: "pending" } as ObjectiveRoute);
		expect(controller.needsTurnValidation()).toBe(true);
		expect(controller.needsTurnValidation()).toBe(false);
		vi.spyOn(controller.store, "hasLiveObjective").mockReturnValueOnce(true);
		expect(controller.needsTurnValidation()).toBe(true);
		// A malformed journal still needs canonical validation, never an idle shortcut.
		sessionManager.appendCustomEntry(GOAL_STATE_CUSTOM_TYPE, {});
		expect(controller.needsTurnValidation()).toBe(true);
		controller.setTruthSource(() => undefined);
		expect(controller.needsTurnValidation()).toBe(true);
	});
});

it("refreshes each stage once and reserves pending directive reuse for the objective loop", async () => {
	await withOfflineAdaptiveSession(async ({ session }) => {
		const c = session.systemOneController!;
		const truth = vi.fn(() => undefined);
		c.setTruthSource(truth);
		const live = vi.spyOn(c.store, "hasLiveObjective").mockReturnValue(false);
		const projection = vi.spyOn(c.projector, "postflight").mockImplementation(() => {
			throw new Error("turn reached projection");
		});
		const evaluate = vi.spyOn(c.adapter, "evaluate");
		await c.validatePreflight("idle");
		await c.validatePostflight("idle", "turn");
		live.mockReturnValue(true);
		c.noteControlDirective(accountRequestDirective(["work completed"]));
		await c.validatePostflight("owner", "objective");
		expect(projection).not.toHaveBeenCalled();
		await expect(c.validatePostflight("owner", "turn")).rejects.toThrow("turn reached projection");
		expect(truth).toHaveBeenCalledTimes(4);
		expect(evaluate).not.toHaveBeenCalled();
	});
});

it("consumes one sealed root postflight only for the same route, branch and material evidence", async () => {
	await withOfflineAdaptiveSession(async ({ session }) => {
		const c = session.systemOneController!;
		const route: ObjectiveRoute = {
			schema_version: "1.0",
			cycle_id: "cycle",
			objective_id: "work",
			route: "implement",
			reason_codes: [],
		};
		let revision = "head";
		let branch = 0;
		c.setTruthSource(() => ({ ...emptyCanonicalHydration(revision), request: "Ship the change" }));
		c.setStageExecutionScopeSource(() => {
			const captured = branch;
			return () => (captured === branch ? undefined : "goal_replaced");
		});
		const response = {
			model: c.config.model.production,
			latency_ms: 1,
			answers: {
				next_status: { choice: "continue", confidence: 0.98, probabilities: { continue: 0.98, verify: 0.02 } },
			},
		};
		const judge = vi.spyOn(c.adapter, "evaluate").mockResolvedValue(response);
		const turn = () => c.validatePostflight(route.route, "turn", route);
		const objective = (current = route) => c.validatePostflight(current.route, "objective", current);
		await turn();
		await objective();
		expect(judge).toHaveBeenCalledTimes(1);
		await objective();
		expect(judge).toHaveBeenCalledTimes(2);
		await turn();
		await objective({ ...route });
		expect(judge).toHaveBeenCalledTimes(4);
		await turn();
		revision = "next";
		await objective();
		expect(judge).toHaveBeenCalledTimes(6);
		c.store.recordToolCall({ tool: "read", args: { path: "one" }, impact: "read_only", call_id: "first" });
		c.store.recordToolCall({ tool: "read", args: { path: "two" }, impact: "read_only", call_id: "second" });
		await turn();
		c.store.recordToolTerminal({ call_id: "first", succeeded: false });
		await objective();
		expect(judge).toHaveBeenCalledTimes(8);
		await turn();
		branch++;
		await objective();
		expect(judge).toHaveBeenCalledTimes(10);
		judge.mockResolvedValueOnce({ ...response, answers: {} });
		await turn();
		await objective();
		expect(judge).toHaveBeenCalledTimes(12);
		judge.mockRejectedValueOnce(new Error("interrupted review"));
		await expect(turn()).rejects.toThrow("interrupted review");
		await objective();
		expect(judge).toHaveBeenCalledTimes(14);
	});
});
