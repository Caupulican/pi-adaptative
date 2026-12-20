/** Handoff admission and cancellation must settle before a returned patch reaches shared context. */
import {
	type CompiledOrchestratorProfile,
	compileOrchestratorProfile,
	type ExecutionProfileRunOptions,
	type ExecutionRunResult,
	OrchestratorProfileValidationError,
	parseOrchestratorProfileV2,
	runCompiledOrchestratorProfile,
	type SwarmToolResult,
} from "@caupulican/pi-adaptative";
import { describe, expect, it, vi } from "vitest";
import { ExecutionRuntime } from "../src/core/execution/runtime.ts";
import { OrchestrationContextStore } from "../src/core/execution/swarm/context-store.ts";
import { SwarmHandoffLoop, type SwarmRunOptions } from "../src/core/execution/swarm/handoff-loop.ts";
import { SWARM_CONTEXT_MAX_BYTES, type SwarmAgent } from "../src/kernel/swarm-contracts.ts";

const planner: SwarmAgent = {
	id: "planner",
	role: "planner",
	instructions: "Plan",
	allowedHandoffs: ["worker", "missing"],
	modelPolicy: { mode: "fixed", candidates: [{ provider: "mock", modelId: "model", thinkingLevel: "off" }] },
};
const worker: SwarmAgent = { ...planner, id: "worker", role: "implementer", allowedHandoffs: ["planner"] };
const base = { agents: { planner, worker }, entryAgentId: planner.id, input: "Start" };
const tool = { name: "stage", arguments: {} };
const patch = { stage: "updated", previous: null };

describe("swarm handoff admission", () => {
	it.each([
		["handoff_denied", "planner", {}],
		["missing_handoff_target", "missing", {}],
		["max_handoffs", "worker", { maxHandoffs: 0 }],
		["max_total_turns", "worker", { maxTotalTurns: 1 }],
	] as const)("leaves context untouched on %s", async (code, target, limits) => {
		const contextStore = new OrchestrationContextStore({ initial: { previous: "saved" } });
		const before = contextStore.snapshot();
		const onHandoff = vi.fn();
		const result = await new SwarmHandoffLoop().run({
			...base,
			...limits,
			contextStore,
			onHandoff,
			runAgentTurn: async () => ({ toolCalls: [{ name: "handoff", arguments: { target, contextPatch: patch } }] }),
		});
		expect(result.error?.code).toBe(code);
		expect(result.contextSnapshot).toEqual(before);
		expect(contextStore.snapshot()).toEqual(before);
		expect(result.events.map((event) => event.type)).toEqual(["start", "agent_switch", "error"]);
		expect(onHandoff).not.toHaveBeenCalled();
	});

	it("counts earlier visits to a target and preserves only admitted tool patches", async () => {
		const result = await new SwarmHandoffLoop().run({
			...base,
			maxTurnsPerAgent: 1,
			runAgentTurn: async () => ({ toolCalls: [tool] }),
			executeTool: async ({ agent }) => ({
				value: "Transfer",
				handoffTo: agent.allowedHandoffs[0]!,
				contextPatch: { actor: agent.id },
			}),
		});
		expect(result.error?.code).toBe("max_agent_turns");
		expect(result.handoffCount).toBe(1);
		expect(result.contextSnapshot).toMatchObject({ revision: 1, variables: { actor: "planner" } });
		expect(result.handoffs[0]).toMatchObject({ fromAgentId: "planner", toAgentId: "worker", contextRevision: 1 });
	});
});

describe("swarm cancellation", () => {
	it("discards an agent response that resolves after cancellation", async () => {
		const controller = new AbortController();
		const result = await new SwarmHandoffLoop().run({
			...base,
			signal: controller.signal,
			runAgentTurn: async () => {
				controller.abort();
				return { text: "Late answer" };
			},
		});
		expect(result).toMatchObject({ aborted: true, finalText: "", error: { code: "aborted" } });
		expect(result.events.map((event) => event.type)).toEqual(["start", "agent_switch", "error"]);
	});

	it("settles without waiting for a stalled tool and ignores its late transfer", async () => {
		const controller = new AbortController();
		const contextStore = new OrchestrationContextStore();
		const started = Promise.withResolvers<void>();
		const response = Promise.withResolvers<SwarmToolResult>();
		const executeTool = vi.fn<NonNullable<SwarmRunOptions["executeTool"]>>(() => {
			started.resolve();
			return response.promise;
		});
		const pending = new SwarmHandoffLoop().run({
			...base,
			contextStore,
			signal: controller.signal,
			runAgentTurn: async () => ({ toolCalls: [tool, tool] }),
			executeTool,
		});
		await started.promise;
		controller.abort();
		const result = await pending;
		response.resolve({ value: "Late transfer", handoffTo: "worker", contextPatch: patch });
		await response.promise;
		expect(result).toMatchObject({ aborted: true, handoffCount: 0, error: { code: "aborted" } });
		expect(contextStore.getRevision()).toBe(0);
		expect(executeTool).toHaveBeenCalledTimes(1);
	});

	it("retains an admitted transfer if cancellation arrives during publication and does not start its target", async () => {
		const controller = new AbortController();
		const runAgentTurn = vi.fn(async () => ({
			toolCalls: [{ name: "transfer_to_worker", arguments: { contextPatch: patch } }],
		}));
		const result = await new SwarmHandoffLoop().run({
			...base,
			signal: controller.signal,
			runAgentTurn,
			onHandoff: () => controller.abort(),
		});
		expect(result).toMatchObject({ aborted: true, handoffCount: 1, finalAgentId: "worker" });
		expect(result.contextSnapshot).toMatchObject({ revision: 1, variables: { stage: "updated" } });
		expect(result.events.map((event) => event.type)).toEqual([
			"start",
			"agent_switch",
			"context_patch",
			"tool_result",
			"handoff",
			"error",
		]);
		expect(runAgentTurn).toHaveBeenCalledTimes(1);
	});

	it("does not launch a second tool after the stream consumer cancels", async () => {
		const controller = new AbortController();
		const executeTool = vi.fn(async () => ({ value: "ok" }));
		const stream = new SwarmHandoffLoop().runAndStream({
			...base,
			signal: controller.signal,
			executeTool,
			runAgentTurn: async () => ({ toolCalls: [tool, tool] }),
		});
		for await (const event of stream) {
			if (event.type === "tool_result") controller.abort();
		}
		expect(executeTool).toHaveBeenCalledTimes(1);
	});
});

describe("host-controlled profile SDK", () => {
	const raw = {
		schemaVersion: 2,
		profileId: "bounded",
		name: "Bounded",
		description: "Planning",
		entryAgent: planner.id,
		maxHandoffs: 1,
		maxTurnsPerAgent: 2,
		agents: {
			planner: {
				role: planner.role,
				modelPolicy: planner.modelPolicy,
				description: "Plan",
				capabilities: [],
				toolNames: [tool.name],
				allowedHandoffs: [worker.id],
				maxTurns: 3,
			},
			worker: {
				role: worker.role,
				modelPolicy: worker.modelPolicy,
				description: "Act",
				allowedHandoffs: worker.allowedHandoffs,
				capabilities: [],
				toolNames: [],
			},
		},
	};
	const profile: CompiledOrchestratorProfile = compileOrchestratorProfile(parseOrchestratorProfileV2(raw));

	it("transfers shared context with only the host's turn callback", async () => {
		const result = await runCompiledOrchestratorProfile({
			profile,
			input: "Start",
			runAgentTurn: async ({ agent, messages, contextVariables }) =>
				agent.id === planner.id
					? {
							toolCalls: [
								{
									name: "handoff",
									arguments: { target: worker.id, contextPatch: { topic: messages[0]!.content } },
								},
							],
						}
					: { text: String(contextVariables.topic) },
		});
		expect(result.error).toBeUndefined();
		expect(result).toMatchObject({ finalText: "Start", finalAgentId: worker.id, handoffCount: 1 });
		expect(result.contextSnapshot.variables).toEqual({ topic: "Start" });
	});

	it("validates the profile and leaves declared tools unexecuted without a host executor", async () => {
		expect(() => parseOrchestratorProfileV2({ ...raw, entryAgent: "missing" })).toThrow(
			OrchestratorProfileValidationError,
		);
		const options: ExecutionProfileRunOptions = {
			profile,
			input: "Start",
			runAgentTurn: async ({ messages }) =>
				messages.at(-1)?.role === "tool" ? { text: "Stopped" } : { toolCalls: [tool] },
		};
		const result: ExecutionRunResult = await runCompiledOrchestratorProfile(options);
		expect(result.events).toContainEqual(expect.objectContaining({ type: "error", code: "unknown_tool" }));
		expect(result.events.some((event) => event.type === "tool_result")).toBe(false);
		expect(result.finalText).toBe("Stopped");
	});

	it.each([
		[undefined, 3],
		[10, 3],
		[1, 1],
	] as const)("only narrows the explicit agent budget with a call limit of %s", async (maxTurnsPerAgent, budget) => {
		const runAgentTurn = vi.fn(async () => ({ toolCalls: [tool] }));
		const result = await runCompiledOrchestratorProfile({
			profile,
			input: "Start",
			maxTurnsPerAgent,
			runAgentTurn,
			executeTool: async () => ({ value: "continue" }),
		});
		expect(result.error?.code).toBe("max_agent_turns");
		expect(runAgentTurn).toHaveBeenCalledTimes(budget);
		expect(profile.swarmAgents.planner?.maxTurns).toBe(3);
	});

	it("rejects a return handoff when the caller requested more transfers than the profile permits", async () => {
		const result = await runCompiledOrchestratorProfile({
			profile,
			input: "Start",
			maxHandoffs: 3,
			runAgentTurn: async ({ agent }) => ({
				toolCalls: [
					{ name: "handoff", arguments: { target: agent.allowedHandoffs[0]!, contextPatch: { from: agent.id } } },
				],
			}),
		});
		expect(result.error?.code).toBe("max_handoffs");
		expect(result.handoffCount).toBe(1);
		expect(result.contextSnapshot.variables).toEqual({ from: planner.id });
	});
});

describe("shared context replay", () => {
	it("ignores a stale patch after restoration at the same revision", async () => {
		const runtime = new ExecutionRuntime();
		const restored = { revision: 0, variables: { stage: "restored" } };
		const result = await runtime.run({
			...base,
			runAgentTurn: async () => ({ toolCalls: [tool] }),
			executeTool: async () => {
				runtime.restoreContext(restored);
				return { value: "obsolete", contextPatch: patch, handoffTo: worker.id };
			},
		});
		expect(result.error?.code).toBe("context_changed");
		expect(result.handoffCount).toBe(0);
		expect(runtime.snapshotContext()).toEqual(restored);
	});

	it("resumes after the stored patch sequence and rejects replays without changing the store", async () => {
		const runtime = new ExecutionRuntime();
		runtime.restoreContext({ revision: 1, lastActor: "worker", lastSeq: 5, variables: { previous: "saved" } });
		const result = await runtime.run({
			...base,
			runAgentTurn: async ({ contextRevision }) =>
				contextRevision === 1 ? { toolCalls: [tool] } : { text: "done" },
			executeTool: async () => ({ value: "updated", contextPatch: patch }),
		});
		expect(result.contextSnapshot).toEqual({
			revision: 2,
			lastActor: "planner",
			lastSeq: 6,
			variables: { stage: "updated" },
		});
		for (const seq of [5, 6])
			expect(() => runtime.contextStore.applyPatch({ stage: "obsolete" }, "worker", seq)).toThrow(/sequence/);
		expect(runtime.snapshotContext()).toEqual(result.contextSnapshot);
	});

	it("continues transfer sequence numbers even when the handoff carried no patch", async () => {
		const runtime = new ExecutionRuntime();
		const runAgentTurn: SwarmRunOptions["runAgentTurn"] = async ({ agent }) =>
			agent.id === "planner" ? { toolCalls: [{ name: "transfer_to_worker", arguments: {} }] } : { text: "done" };
		const first = await runtime.run({ ...base, runAgentTurn });
		const resumed = new ExecutionRuntime();
		resumed.restoreContext(first.contextSnapshot);
		const second = await resumed.run({ ...base, runAgentTurn });
		expect(first.handoffs[0]?.seq).toBe(1);
		expect(second.handoffs[0]?.seq).toBe(2);
		expect(second.contextSnapshot.revision).toBe(0);
	});

	it("does not publish a patch when its paired transfer would overflow the sequence", async () => {
		const runtime = new ExecutionRuntime();
		const before = { revision: 1, variables: { previous: "saved" }, lastSeq: Number.MAX_SAFE_INTEGER - 1 };
		runtime.restoreContext(before);
		const result = await runtime.run({
			...base,
			runAgentTurn: async () => ({
				toolCalls: [{ name: "transfer_to_worker", arguments: { contextPatch: patch } }],
			}),
		});
		expect(result.error?.code).toBe("context_patch_rejected");
		expect(result.contextSnapshot).toEqual(before);
		expect(result.handoffCount).toBe(0);
	});

	it("rejects sparse arrays that would turn into null entries after JSON replay", () => {
		const store = new OrchestrationContextStore();
		expect(() => store.applyPatch({ gaps: new Array<string>(1) }, "planner", 1)).toThrow(/JSON-serializable/);
		expect(store.getRevision()).toBe(0);
	});

	it("keeps the byte ceiling and refuses revisions that cannot be replayed exactly", () => {
		expect(() => new OrchestrationContextStore({ maxBytes: SWARM_CONTEXT_MAX_BYTES + 1 })).toThrow(/maxBytes/);
		const store = new OrchestrationContextStore();
		const last = { revision: Number.MAX_SAFE_INTEGER, variables: {} };
		store.restore(last);
		expect(() => store.applyPatch(patch, "planner", 1)).toThrow(/revision/);
		expect(store.snapshot()).toEqual(last);
	});
});
