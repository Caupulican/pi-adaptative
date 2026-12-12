import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { TaskAutomationState, TaskAutomationStoragePort } from "../src/core/automation/contracts.ts";
import {
	type AuthorTaskAutomationInput,
	TaskAutomationController,
} from "../src/core/automation/task-automation-controller.ts";
import { TaskAutomationRuntimeAdapter } from "../src/core/automation/task-automation-runtime-adapter.ts";
import type { ScriptExecutor } from "../src/core/toolkit/script-runner.ts";
import {
	createRunToolkitScriptToolDefinition,
	type RunToolkitScriptDependencies,
	type ToolkitScriptAuthorizer,
} from "../src/core/tools/run-toolkit-script.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

const spec: AuthorTaskAutomationInput = {
	name: "check",
	description: "Check input",
	path: "check.sh",
	runner: "bash",
	contract: {
		inputs: [],
		outputs: { format: "text", description: "Result", contains: "ok" },
		preconditions: ["Input supplied"],
		effects: ["Print result"],
		failure: ["Invalid input"],
		verifier: {
			args: ["valid"],
			expectedOutput: "ok",
			negativeControls: [{ description: "Bad input", args: ["invalid"], expectedExitCode: 2, expectedError: "bad" }],
		},
	},
};

function setup(storage?: TaskAutomationStoragePort) {
	const cwd = process.cwd();
	const session = SessionManager.inMemory(ownerSessionStorageRoots(cwd), cwd);
	const authorize = vi.fn<ToolkitScriptAuthorizer>(() => ({ authorized: true }));
	const executor = vi.fn<ScriptExecutor>(async (_, argv) => {
		const invalid = argv.includes("invalid");
		return {
			exitCode: invalid ? 2 : 0,
			stdout: invalid ? "" : "ok",
			stderr: invalid ? "bad" : "",
			durationMs: 1,
			timedOut: false,
		};
	});
	const deps = { getCwd: () => cwd, getSessionManager: () => session, authorize, executor };
	const hash = () => "a".repeat(64);
	const controller = new TaskAutomationController({
		...deps,
		storage,
		hash: { computeFileHash: hash, computeContentHash: hash },
	});
	controller.author(spec);
	const adapter = new TaskAutomationRuntimeAdapter(deps);
	vi.spyOn(adapter, "getController").mockReturnValue(controller);
	return { adapter, controller, authorize, executor, cwd, session };
}

it("authorizes both fixtures and the admitted run independently, once each", async () => {
	const { controller, adapter, authorize, executor } = setup();
	expect(await controller.validate(spec.name)).toMatchObject({ success: true });
	const [script] = adapter.getCombinedScripts([]);
	const args = ["production"];
	expect(await adapter.authorizeToolkitScript({ script, args }, authorize)).toEqual({ authorized: true });
	expect(await adapter.executeScript(script, args)).toMatchObject({ exitCode: 0 });
	expect(authorize.mock.calls.map(([request]) => request.args)).toEqual([["valid"], ["invalid"], args]);
	expect(executor.mock.calls.map(([, argv, , timeout]) => [argv, timeout])).toEqual([
		[[spec.path, "valid"], 30_000],
		[[spec.path, "invalid"], 15_000],
		[[spec.path, ...args], 120_000],
	]);
});

it("admits scripts and their verification evidence from a single branch snapshot", async () => {
	const { adapter, controller, session, executor } = setup();
	expect(await controller.validate(spec.name)).toMatchObject({ success: true });
	const latest = vi.spyOn(session, "getLatestCustomEntryOnBranch");
	const [script] = adapter.getCombinedScripts([]);
	expect(latest).toHaveBeenCalledTimes(1);
	controller.author(spec);
	const result = await adapter.executeScript(script, []);
	expect(result.stderr).toContain("generation mismatch");
	expect(executor).toHaveBeenCalledTimes(2);
});

it("uses custom revisions independently of the session manager that supplies identity", async () => {
	let latest: TaskAutomationState | undefined;
	const { controller, session } = setup({
		getLatestSnapshot: () => latest,
		appendSnapshot: (state) => {
			latest = state;
			return String(state.revision);
		},
	});
	const readBranch = vi.spyOn(session, "getLatestCustomEntryOnBranch");
	expect(await controller.validate(spec.name)).toMatchObject({ success: true });
	const saved = controller.getState();
	latest = { ...saved, revision: saved.revision + 1, automations: [] };
	expect(controller.getAutomations()).toEqual([]);
	expect(readBranch).not.toHaveBeenCalled();
});

it("keeps a changed custom scope invalid until its storage read succeeds, then polls each revision once", () => {
	const { controller: source, cwd } = setup();
	const snapshot = source.getState();
	let branch = "first";
	const getLatestSnapshot = vi.fn(() => snapshot);
	const controller = new TaskAutomationController({
		context: { getCwd: () => cwd, getBranchId: () => branch },
		storage: { getLatestSnapshot, appendSnapshot: () => "unused" },
	});
	branch = "other";
	getLatestSnapshot.mockImplementationOnce(() => {
		throw new Error("unavailable");
	});
	expect(() => controller.getState()).toThrow("unavailable");
	getLatestSnapshot.mockReturnValueOnce({ ...snapshot, automations: [] });
	expect(controller.getAutomations()).toEqual([]);
	getLatestSnapshot.mockReturnValueOnce({ ...snapshot, revision: 2 });
	expect(controller.getState()).toMatchObject({ revision: 2, automations: [{ name: spec.name }] });
	expect(getLatestSnapshot).toHaveBeenCalledTimes(4);
});

it("executes the exact frozen registry snapshot and preserves host denial separately from an absent grant", async () => {
	const script = {
		name: spec.name,
		description: spec.description,
		runner: spec.runner,
		path: spec.path,
		danger: true,
	};
	const args = ["original"];
	const execute = vi.fn<RunToolkitScriptDependencies["execute"]>(async () => ({
		exitCode: 0,
		stdout: "ok",
		stderr: "",
		durationMs: 1,
		timedOut: false,
	}));
	const run = (authorize?: ToolkitScriptAuthorizer) =>
		createRunToolkitScriptToolDefinition({ getScripts: () => [script], execute, authorize }).execute(
			"call",
			{ script: script.name, args },
			undefined,
			undefined,
			undefined as never,
		);
	expect((await run()).details).toMatchObject({ outcome: "confirmation_required" });
	await expect(run(() => ({ authorized: false, reason: "denied", correction: "change input" }))).rejects.toMatchObject(
		{
			name: "AgentToolPolicyDeniedError",
			message: "denied",
			correction: "change input",
		},
	);
	expect(execute).not.toHaveBeenCalled();
	const authorize = vi.fn<ToolkitScriptAuthorizer>(() => ({ authorized: true }));
	const pending = run(authorize);
	script.path = "other.sh";
	args[0] = "different";
	await pending;
	const [request] = authorize.mock.calls[0]!;
	expect(Object.isFrozen(request.script) && Object.isFrozen(request.args)).toBe(true);
	expect(request.script.path).toBe(spec.path);
	expect(request.args).toEqual(["original"]);
	expect(execute.mock.calls[0]![0]).toBe(request.script);
	expect(execute.mock.calls[0]![1]).toBe(request.args);
});

it("applies a negative-control refusal to validation without executing the control", async () => {
	const { controller, authorize, executor } = setup();
	authorize.mockReturnValueOnce({ authorized: true }).mockReturnValueOnce({
		authorized: false,
		reason: "fixture denied",
		correction: "revise input",
	});
	expect(await controller.validate(spec.name)).toMatchObject({
		success: false,
		reason: "fixture denied revise input",
	});
	expect(executor).toHaveBeenCalledTimes(1);
	expect(controller.getAutomation(spec.name)).toMatchObject({ state: "failed", activeToken: undefined });
});

it("rejects reauthoring between host approval and the caller claiming the operation", async () => {
	const { controller, executor } = setup();
	const pending = controller.validate(spec.name);
	queueMicrotask(() => controller.author(spec));
	expect(await pending).toMatchObject({
		success: false,
		reason: expect.stringContaining("modified during authorization"),
	});
	expect(controller.getAutomation(spec.name)).toMatchObject({ generation: 2, state: "building" });
	expect(executor).not.toHaveBeenCalled();
});

it("gates unstamped names and paths while resolving direct invocations from their execution directory", async () => {
	const { adapter, authorize, cwd } = setup();
	for (const script of [
		{ ...spec, name: "CHECK", path: "other.sh" },
		{ ...spec, name: "alias", path: "./check.sh" },
	]) {
		expect(await adapter.authorizeToolkitScript({ script, args: [] }, authorize)).toMatchObject({
			authorized: false,
		});
	}
	expect(authorize).not.toHaveBeenCalled();
	const subdir = join(cwd, "subdir");
	expect(adapter.checkDirectScriptExecution("bash ../check.sh", subdir)?.block).toBe(true);
	expect(adapter.checkDirectProcessExecution("bash", ["../check.sh"], subdir)?.block).toBe(true);
	expect(adapter.checkDirectProcessExecution("bash", ["check.sh"], subdir)).toBeUndefined();
});
