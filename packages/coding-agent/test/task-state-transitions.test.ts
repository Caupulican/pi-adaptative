import { expect, it, vi } from "vitest";
import {
	createTaskDirectoryState,
	resolveTaskDirectoryContext,
	restoreTaskDirectoryState,
	transitionTaskDirectoryState,
} from "../src/core/tasks/task-directory-state.ts";
import {
	addTaskStep,
	createTaskStepsState,
	isTaskStepsState,
	setTaskSteps,
	type TaskStepsState,
	updateTaskStep,
} from "../src/core/tasks/task-state.ts";
import { createTaskStepsToolDefinition } from "../src/core/tools/task-steps.ts";

it("resolves pinned, inherited and unbound directories against the restored selection", () => {
	const home = {
		workspaceId: "home",
		attachmentId: "a",
		flavor: "posix" as const,
		root: "/home",
		caseSensitive: true,
	};
	let state = createTaskDirectoryState(home);
	state = transitionTaskDirectoryState(state, {
		action: "register",
		attachment: { ...home, workspaceId: "other", attachmentId: "b", root: "/other" },
	});
	state = transitionTaskDirectoryState(state, { action: "bind", taskId: "p", pinned: true, path: "src" });
	state = transitionTaskDirectoryState(state, { action: "bind", taskId: "u", pinned: false, path: "src" });
	state = restoreTaskDirectoryState(transitionTaskDirectoryState(state, { action: "select", workspaceId: "other" }));
	expect(resolveTaskDirectoryContext(state, "p", "s")).toMatchObject({
		taskId: "p",
		cwd: "/home/src",
		generation: state.revision,
	});
	expect(resolveTaskDirectoryContext(state, "u", "s").cwd).toBe("/other/src");
	expect(() => resolveTaskDirectoryContext(state, "new", "s")).toThrow(/no directory binding/);
	expect(resolveTaskDirectoryContext(state, "new", "s", true)).toMatchObject({ taskId: "new", cwd: "/other" });
	const invalid = { taskId: "bad", pinned: false, path: "../escape" };
	expect(() => transitionTaskDirectoryState(state, { action: "bind", ...invalid })).toThrow(/escaped/);
	expect(() => restoreTaskDirectoryState({ ...state, bindings: [invalid] })).toThrow(/escaped/);
});

it("checks the combined note bound and keeps replacement and append semantics distinct", () => {
	const initial = createTaskStepsState("a");
	const notes = Array.from({ length: 32 }, (_, index) => String(index));
	const full = addTaskStep(initial, { content: "Work", notes, note: " 31 ", evidence: ["one"] }, "b");
	expect(isTaskStepsState(full)).toBe(true);
	expect(() => addTaskStep(initial, { content: "Work", notes, note: "32" }, "b")).toThrow(/32 entries/);
	expect(() => updateTaskStep(full, "step-1", { note: "32" }, "c")).toThrow(/32 entries/);
	const replaced = setTaskSteps(full, [{ content: " work ", note: "replacement", evidence: ["two"] }], "c");
	const changed = updateTaskStep(replaced, "step-1", { note: "more", evidence: ["two", "three"] }, "d");
	expect(changed.steps[0]).toMatchObject({
		content: "work",
		createdAt: "b",
		updatedAt: "d",
		notes: ["replacement", "more"],
		evidence: ["two", "three"],
	});
	expect(replaced.steps[0]?.notes).toEqual(["replacement"]);
	expect(full.steps[0]?.notes).toEqual(notes);
});

it("authorizes an inherited pipeline run at the tool and clears both ids together", async () => {
	const original = addTaskStep(
		createTaskStepsState("a"),
		{ content: "Work", pipelineRunId: "run", pipelineStageId: "stage" },
		"b",
	);
	const save = vi.fn<(state: TaskStepsState) => void>();
	const tool = createTaskStepsToolDefinition({
		getTaskStepsState: () => original,
		saveTaskStepsState: save,
		getActivePipelineScope: () => ({ runId: "run", stageIds: ["next"] }),
	});
	const update = (fields: object) =>
		tool.execute("call", { action: "update", id: "step-1", ...fields }, undefined, undefined, {} as never);
	await update({ pipelineStageId: "unknown" });
	await update({ clearPipelineLink: true, pipelineStageId: "next" });
	expect(save).not.toHaveBeenCalled();
	await update({ pipelineStageId: "next" });
	expect(save.mock.calls[0]?.[0].steps[0]).toMatchObject({ pipelineRunId: "run", pipelineStageId: "next" });
	await update({ clearPipelineLink: true });
	const cleared = save.mock.calls[1]?.[0].steps[0];
	expect(cleared).not.toHaveProperty("pipelineRunId");
	expect(cleared).not.toHaveProperty("pipelineStageId");
});

it("keeps one active step across replacement, append and update without mutating prior snapshots", () => {
	const active = { status: "in_progress" } as const;
	const first = setTaskSteps(
		createTaskStepsState("a"),
		[
			{ content: "one", ...active },
			{ content: "two", ...active },
		],
		"b",
	);
	const second = addTaskStep(first, { content: "three", ...active }, "c");
	const third = updateTaskStep(second, "step-1", active, "d");
	expect(
		[first, second, third].map((state) =>
			state.steps.filter((step) => step.status === "in_progress").map((step) => step.content),
		),
	).toEqual([["two"], ["three"], ["one"]]);
});
