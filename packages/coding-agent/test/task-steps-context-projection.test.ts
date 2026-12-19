import { expect, it } from "vitest";
import { applyContextGc } from "../src/core/context/context-gc.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { ProviderRequestContextController } from "../src/core/provider-request-context-controller.ts";
import { appendTaskStepsStateSnapshot, captureSessionTaskStepsContext } from "../src/core/tasks/session-task-state.ts";
import {
	addTaskStep,
	createTaskStepsState,
	formatTaskStepsContext,
	setTaskSteps,
	TASK_STEPS_CONTEXT_CLEARED,
	updateTaskStep,
} from "../src/core/tasks/task-state.ts";
import { createCompactionSummaryMessage } from "../src/kernel/messages.ts";
import { TASK_STEPS_CONTEXT_CUSTOM_TYPE } from "../src/kernel/session/parent-input-custom-types.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { adaptHostTransients, reconcileTransientRecords } from "../src/kernel/transient-records.ts";
import type { AgentMessage } from "../src/kernel/types.ts";

it("reconciles live task steps once, updates after a tool, and clears the last open step", async () => {
	let state = addTaskStep(createTaskStepsState("a"), { content: "Inspect the owner" }, "b");
	const session = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	appendTaskStepsStateSnapshot(session, state);
	const controller = new ProviderRequestContextController({
		previewTaskStepsContext: () => captureSessionTaskStepsContext(session),
		applyContextGc: (messages) => applyContextGc(messages, { enabled: false }),
		applyPathAliases: (messages) => ({ messages }),
	});
	const history: AgentMessage[] = [{ role: "user", content: "Continue", timestamp: 1 }];
	const next = async () => {
		const plan = await controller.plan(history, history.length);
		const { slots } = adaptHostTransients(plan.transientMessages ?? []);
		const records = reconcileTransientRecords(history, slots, plan.messages).records;
		return {
			plan,
			records: records.filter((row) => row.role === "custom" && row.customType === TASK_STEPS_CONTEXT_CUSTOM_TYPE),
		};
	};
	const first = await next();
	expect(first.records).toHaveLength(1);
	history.push(...first.records);
	expect((await next()).records).toHaveLength(0);
	const stale = await next();
	state = updateTaskStep(state, "step-1", { status: "in_progress" }, "c");
	appendTaskStepsStateSnapshot(session, state);
	expect(stale.plan.isCurrent?.()).toBe(false);
	const changed = await next();
	expect(changed.records).toHaveLength(1);
	expect(changed.records[0]).toMatchObject({ content: expect.stringContaining("[in_progress]") });
	history.push(...changed.records);
	state = updateTaskStep(state, "step-1", { status: "completed" }, "d");
	appendTaskStepsStateSnapshot(session, state);
	const cleared = await next();
	expect(cleared.records).toHaveLength(1);
	expect(cleared.records[0]).toMatchObject({ content: expect.stringContaining(TASK_STEPS_CONTEXT_CLEARED) });
	history.push(...cleared.records);
	expect((await next()).records).toHaveLength(0);
	state = addTaskStep(createTaskStepsState("e"), { content: "Other branch" }, "f");
	appendTaskStepsStateSnapshot(session, state);
	expect((await next()).records[0]).toMatchObject({ content: expect.stringContaining("Other branch") });
});

it("reports bounded escaped checklist status without assigning the next step", () => {
	const state = setTaskSteps(
		createTaskStepsState("a"),
		[
			{ content: `<label> ${"x".repeat(500)}`, owner: "owner <other>", evidence: ["private evidence text"] },
			...Array.from({ length: 12 }, (_, index) => ({ content: `Pending ${index}` })),
			{ content: "Late active", status: "in_progress" },
		],
		"b",
	);
	const context = formatTaskStepsContext(state)!;
	expect(context).toContain("\\u003clabel\\u003e");
	expect(context).toContain('owner="owner \\u003cother\\u003e"');
	expect(context).toContain("evidenceCount=1");
	expect(context).not.toContain("private evidence text");
	expect(context).not.toContain("x".repeat(500));
	expect(context).toContain("Late active");
	expect(context).toContain("omitted=2");
	expect(context).toContain("When the current assignment permits checklist updates");
	expect(context).toContain("Defer checklist changes on read-only turns.");
	expect(context).not.toContain("FIRST:");
	expect(context).not.toContain("Start first:");
});

it("clears checklist guidance that may have survived only in a compaction summary", async () => {
	const controller = new ProviderRequestContextController({
		previewTaskStepsContext: () => ({ content: undefined, isCurrent: () => true }),
		applyContextGc: (messages) => applyContextGc(messages, { enabled: false }),
		applyPathAliases: (messages) => ({ messages }),
	});
	const history: AgentMessage[] = [createCompactionSummaryMessage("Earlier checklist", 10, "2026-01-01T00:00:00Z")];
	const plan = await controller.plan(history, history.length);
	const { slots } = adaptHostTransients(plan.transientMessages ?? []);
	const records = reconcileTransientRecords(history, slots, plan.messages).records;
	expect(records).toContainEqual(
		expect.objectContaining({
			customType: TASK_STEPS_CONTEXT_CUSTOM_TYPE,
			content: expect.stringContaining(TASK_STEPS_CONTEXT_CLEARED),
		}),
	);
});

it("invalidates a captured checklist when the active branch changes to a different snapshot with the same revision", () => {
	const session = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const anchor = session.appendCustomEntry("anchor", {});
	const first = addTaskStep(createTaskStepsState("a"), { content: "First branch" }, "b");
	const second = addTaskStep(createTaskStepsState("a"), { content: "Second branch" }, "c");
	expect(first.revision).toBe(second.revision);
	appendTaskStepsStateSnapshot(session, first);
	const captured = captureSessionTaskStepsContext(session);
	expect(captured.content).toContain("First branch");
	expect(captured.isCurrent()).toBe(true);
	session.branch(anchor);
	appendTaskStepsStateSnapshot(session, second);
	expect(captured.isCurrent()).toBe(false);
	const replacement = captureSessionTaskStepsContext(session);
	expect(replacement.content).toContain("Second branch");
	expect(replacement.isCurrent()).toBe(true);
});

it("invalidates a request on navigation even when both branches share the checklist head", () => {
	const session = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	appendTaskStepsStateSnapshot(session, addTaskStep(createTaskStepsState("a"), { content: "Shared" }, "b"));
	const anchor = session.appendCustomEntry("shared", {});
	const captured = captureSessionTaskStepsContext(session);
	session.appendCustomEntry("newer", {});
	expect(captured.isCurrent()).toBe(true);
	session.branch(anchor);
	expect(captured.isCurrent()).toBe(false);
});
