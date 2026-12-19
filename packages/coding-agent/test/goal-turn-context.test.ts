import { type Api, AssistantMessageEventStream, type Context, createEmptyUsage, type Model } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { applyContextGc } from "../src/core/context/context-gc.ts";
import { ACTIVE_GOAL_CONTEXT_CUSTOM_TYPE, type GoalTurnContext } from "../src/core/goals/compact-goal-context.ts";
import { createGoalState, type GoalState } from "../src/core/goals/goal-state.ts";
import { ProviderRequestContextController } from "../src/core/provider-request-context-controller.ts";
import { convertToLlm, createCompactionSummaryMessage } from "../src/kernel/messages.ts";
import { startPlannedAgentProviderRequestWithId } from "../src/kernel/provider-request-planner.ts";
import {
	GOAL_CONTINUATION_EVENT,
	GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE,
} from "../src/kernel/session/parent-input-custom-types.ts";
import { createToolFailureContextMemory } from "../src/kernel/tool-failure-memory.ts";
import { adaptHostTransients, reconcileTransientRecords } from "../src/kernel/transient-records.ts";
import type { AgentMessage } from "../src/kernel/types.ts";

function fixture(initial: AgentMessage[] = []) {
	let goal: GoalState | undefined = createGoalState({
		goalId: "g1",
		userGoal: "Finish the work",
		now: "2026-01-01T00:00:00Z",
	});
	let turn: GoalTurnContext | undefined;
	const history = [...initial];
	const controller = new ProviderRequestContextController({
		getGoalState: () => goal,
		getGoalTurnContext: () => turn,
		applyContextGc: (messages) => applyContextGc(messages, { enabled: false }),
		applyPathAliases: (messages) => ({ messages }),
	});
	return {
		history,
		setGoal: (next: GoalState | undefined) => {
			goal = next;
		},
		setTurn: (next: GoalTurnContext | undefined) => {
			turn = next;
		},
		async plan(frozen = history.length) {
			const plan = await controller.plan(history, frozen);
			const { slots } = adaptHostTransients(plan.transientMessages ?? []);
			const records = reconcileTransientRecords(history, slots, plan.messages).records;
			const goalRecords = records.filter(
				(message) => message.role === "custom" && message.customType === ACTIVE_GOAL_CONTEXT_CUSTOM_TYPE,
			);
			const wire = convertToLlm([...plan.messages, ...records]);
			const text = wire.flatMap((message) =>
				typeof message.content === "string"
					? [message.content]
					: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
			);
			return {
				plan,
				goalRecords,
				text,
				goalText: text.findLast(
					(value) => value.startsWith("ACTIVE GOAL — HOST-OWNED") || value.startsWith("No goal is active."),
				),
			};
		},
	};
}

const timeout: GoalTurnContext = {
	goalId: "g1",
	decision: {
		action: "continue",
		reasonCode: "worker_wait_timeout",
		message: "wait expired",
		goalId: "g1",
		openRequirementIds: ["req<1>"],
		blockedRequirementIds: [],
		satisfiedRequirementIds: [],
		timedOutRequirementIds: ["req<1>"],
	},
};

it("projects only the admitted action, keeps a frozen trigger, and retires it on owner steering", async () => {
	const oldTrigger: AgentMessage = {
		role: "custom",
		customType: GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE,
		content: "System One route: retrieve. Change nothing this turn.",
		display: false,
		timestamp: 1,
	};
	const f = fixture([oldTrigger]);
	f.setTurn(timeout);
	const direct = await f.plan();
	expect(direct.plan.messages[0]).toBe(oldTrigger);
	expect(direct.goalRecords).toHaveLength(1);
	const directText = direct.goalText!;
	expect(directText).toContain("The worker wait expired.");
	expect(directText).toContain('"timedOutWorkerRequirements":["req\\u003c1\\u003e"]');
	expect(directText).not.toContain("req<1>");
	f.history.push(...direct.goalRecords);
	expect((await f.plan()).goalRecords).toHaveLength(0);

	const stale = await f.plan();
	f.setTurn({
		goalId: "g1",
		route: {
			schema_version: "1.0",
			cycle_id: "c2",
			objective_id: "o1",
			route: "implement",
			reason_codes: ["implementation_required"],
			target_requirement_ids: ["req<1>"],
		},
	});
	expect(stale.plan.isCurrent?.()).toBe(false);
	const routed = await f.plan();
	expect(routed.goalRecords).toHaveLength(1);
	const routeText = routed.goalText!;
	expect(routeText).toContain("System One route: implement");
	expect(routeText).toContain('Target requirements: "req\\u003c1\\u003e"');
	expect(routeText).toContain("Earlier goal routes and continuation instructions are historical.");
	expect(routeText).not.toContain("The worker wait expired.");
	f.history.push(...routed.goalRecords);
	f.history.push({ role: "user", content: "Please inspect only.", timestamp: 2 });
	f.setTurn(undefined);
	const steer = await f.plan();
	expect(steer.plan.messages[0]).toBe(oldTrigger);
	expect(steer.goalText).toContain("Follow the current request or wake within its scope.");
	expect(steer.goalText).not.toContain("System One route: implement");
	f.history.push(...steer.goalRecords);
	f.setTurn({ ...timeout, goalId: "another-goal" });
	expect((await f.plan()).goalRecords).toHaveLength(0);
});

it("clears inactive goal instructions once, including when only a summary remains", async () => {
	const active = createGoalState({ goalId: "g1", userGoal: "Finish the work", now: "2026-01-01T00:00:00Z" });
	for (const state of [
		{ ...active, status: "paused" as const },
		{ ...active, status: "completed" as const },
		{ ...active, status: "cancelled" as const },
		undefined,
	]) {
		const f = fixture();
		f.setTurn(timeout);
		f.history.push(...(await f.plan()).goalRecords);
		f.setGoal(state);
		const cleared = await f.plan();
		expect(cleared.goalRecords).toHaveLength(1);
		expect(cleared.goalText).toContain("No goal is active.");
		f.history.push(...cleared.goalRecords);
		expect((await f.plan()).goalRecords).toHaveLength(0);
	}
	const f = fixture([createCompactionSummaryMessage("Earlier goal action", 10, "2026-01-01T00:00:00Z")]);
	f.setGoal(undefined);
	const cleared = await f.plan();
	expect(cleared.goalRecords).toHaveLength(1);
	expect(cleared.goalText).toContain("No goal is active.");
	f.history.push(...cleared.goalRecords);
	expect((await f.plan()).goalRecords).toHaveLength(0);
});

it("keeps continuation events neutral across accepted requests and advancing source prefix marks", async () => {
	const goal = createGoalState({ goalId: "g1", userGoal: "Finish the work", now: "2026-01-01T00:00:00Z" });
	const controller = new ProviderRequestContextController({
		getGoalState: () => goal,
		getGoalTurnContext: () => timeout,
		applyContextGc: (messages) => applyContextGc(messages, { enabled: false }),
		applyPathAliases: (messages) => ({ messages }),
	});
	const oldTrigger: AgentMessage = {
		role: "custom",
		customType: GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE,
		content: "System One route: retrieve. Change nothing this turn.",
		display: false,
		timestamp: 2,
	};
	const oldLegacy: AgentMessage = {
		role: "user",
		timestamp: 3,
		content: [
			{
				type: "text",
				text: "Goal continuation context\n=========================\n\nAction: continue\nReason: historic instruction",
			},
		],
	};
	const source = {
		systemPrompt: "Follow the owner.",
		messages: [{ role: "user" as const, content: "Work on the goal.", timestamp: 1 }, oldTrigger, oldLegacy],
		tools: [],
	};
	const prefixState = {
		sentPrefixCount: 0,
		sanitizerSentPrefixCount: 0,
		sanitizerMemory: createToolFailureContextMemory(),
	};
	const model: Model<Api> = {
		id: "fixture",
		name: "fixture",
		provider: "fixture",
		api: "openai-responses",
		baseUrl: "https://unused.invalid",
		input: ["text"],
		reasoning: false,
		contextWindow: 100_000,
		maxTokens: 1000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const config = {
		model,
		convertToLlm,
		providerRequestPrefixState: prefixState,
		planContext: (
			{ messages, sentPrefixCount }: { messages: AgentMessage[]; sentPrefixCount: number },
			signal?: AbortSignal,
		) => controller.plan(messages, sentPrefixCount, signal),
	};
	const send = async (): Promise<Context> => {
		let sent: Context | undefined;
		const request = await startPlannedAgentProviderRequestWithId(source, config, undefined, (_, context) => {
			sent = context;
			const stream = new AssistantMessageEventStream();
			stream.push({
				type: "done",
				reason: "stop",
				message: {
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					content: [{ type: "text", text: "Done." }],
					stopReason: "stop",
					timestamp: 4,
					usage: createEmptyUsage(),
				},
			});
			return stream;
		});
		await request.stream.result();
		expect(sent).toBeDefined();
		return sent!;
	};
	const first = await send();
	const firstSource = [...source.messages];
	expect(prefixState.sentPrefixCount).toBe(firstSource.length);
	const nextTrigger: AgentMessage = {
		role: "custom",
		customType: GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE,
		content: "Continue active goal.",
		display: false,
		timestamp: 5,
	};
	source.messages.push(nextTrigger);
	const second = await send();
	for (const request of [first, second]) {
		const text = JSON.stringify(request.messages);
		expect(text).not.toContain("Change nothing this turn");
		expect(text).not.toContain("historic instruction");
		expect(text).not.toContain("Goal continuation context");
	}
	expect(
		first.messages.filter(
			(row) => row.role === "user" && JSON.stringify(row.content).includes(GOAL_CONTINUATION_EVENT),
		),
	).toHaveLength(1);
	expect(
		second.messages.filter(
			(row) => row.role === "user" && JSON.stringify(row.content).includes(GOAL_CONTINUATION_EVENT),
		),
	).toHaveLength(2);
	expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);
	expect(second.messages.at(-1)).toMatchObject({
		role: "user",
		content: [{ type: "text", text: GOAL_CONTINUATION_EVENT }],
	});
	expect(source.messages.slice(0, firstSource.length)).toEqual(firstSource);
	expect(source.messages[1]).toBe(oldTrigger);
	expect(source.messages[2]).toBe(oldLegacy);
});

it("rechecks work state at dispatch and marks a return brief seen only after a usable response", async () => {
	let goal: GoalState | undefined = createGoalState({ goalId: "g1", userGoal: "Work", now: "2026-01-01T00:00:00Z" });
	let turn: GoalTurnContext | undefined = timeout;
	let stepsCurrent = true;
	const markShown = vi.fn();
	const controller = new ProviderRequestContextController({
		getGoalState: () => goal,
		getGoalTurnContext: () => turn,
		previewTaskStepsContext: () => ({ content: "current task steps", isCurrent: () => stepsCurrent }),
		previewReturnBrief: async () => ({ content: "return brief", isCurrent: () => true, commit: markShown }),
		applyContextGc: (messages) => applyContextGc(messages, { enabled: false }),
		applyPathAliases: (messages) => ({ messages }),
	});
	const history: AgentMessage[] = [{ role: "user", content: "Continue", timestamp: 1 }];
	const plan = await controller.plan(history, history.length);
	expect(plan.prepareCommit?.()).toBe(true);
	plan.commit?.();
	expect(markShown).not.toHaveBeenCalled();
	expect(plan.isDispatchCurrent?.()).toBe(true);
	stepsCurrent = false;
	expect(plan.isDispatchCurrent?.()).toBe(false);
	stepsCurrent = true;
	turn = undefined;
	expect(plan.isDispatchCurrent?.()).toBe(false);
	turn = timeout;
	goal = undefined;
	expect(plan.isDispatchCurrent?.()).toBe(false);
	plan.acceptProviderHistory?.();
	expect(markShown).toHaveBeenCalledOnce();
});

it("refuses a stale work projection after snapshot without dispatching or marking the brief seen", async () => {
	let current = true;
	const markShown = vi.fn();
	const controller = new ProviderRequestContextController({
		previewTaskStepsContext: () => ({ content: "task steps", isCurrent: () => current }),
		previewReturnBrief: async () => ({ content: "return brief", isCurrent: () => true, commit: markShown }),
		applyContextGc: (messages) => applyContextGc(messages, { enabled: false }),
		applyPathAliases: (messages) => ({ messages }),
	});
	const model: Model<Api> = {
		id: "fixture",
		name: "fixture",
		provider: "fixture",
		api: "openai-responses",
		baseUrl: "https://unused.invalid",
		input: ["text"],
		reasoning: false,
		contextWindow: 100_000,
		maxTokens: 1000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const stream = vi.fn(() => {
		throw new Error("unexpected dispatch");
	});
	const request = await startPlannedAgentProviderRequestWithId(
		{ systemPrompt: "Follow the owner.", messages: [{ role: "user", content: "Work", timestamp: 1 }], tools: [] },
		{
			model,
			convertToLlm,
			planContext: ({ messages, sentPrefixCount }, signal) => controller.plan(messages, sentPrefixCount, signal),
			onProviderRequestSnapshot: () => {
				current = false;
			},
		},
		undefined,
		stream,
	);
	expect((await request.stream.result()).stopReason).toBe("error");
	expect(stream).not.toHaveBeenCalled();
	expect(markShown).not.toHaveBeenCalled();
});
