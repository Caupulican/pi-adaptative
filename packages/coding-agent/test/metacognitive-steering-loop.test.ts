/** Exercise the provider, receipt and runaway boundaries together, with and without the advisory. */
import {
	type Api,
	type AssistantMessage,
	AssistantMessageEventStream,
	createEmptyUsage,
	type Model,
} from "@caupulican/pi-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { MetacognitiveSteering } from "../src/core/execution/metacognitive-delivery.ts";
import type { MetacognitiveInterventionRow } from "../src/core/operator-projection/decision-ledger-store.ts";
import {
	METACOGNITIVE_OPERATORS,
	METACOGNITIVE_STEERING_CUSTOM_TYPE,
} from "../src/core/steering/metacognitive-steering.ts";
import { runAgentLoop } from "../src/kernel/agent-loop.ts";
import type { AgentRunawayStopInfo, SettledProviderTurn } from "../src/kernel/loop-config.ts";
import { convertToLlm } from "../src/kernel/messages.ts";
import { toolResultBatchSignature } from "../src/kernel/tool-result-progress.ts";
import type { AgentTool } from "../src/kernel/types.ts";

const model: Model<Api> = {
	id: "steering-loop",
	name: "Steering loop fixture",
	api: "openai-completions",
	provider: "fixture",
	baseUrl: "https://unused.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 100_000,
	maxTokens: 1_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const inspect: AgentTool = {
	name: "inspect",
	label: "Inspect",
	description: "Read the current status.",
	parameters: Type.Object({ target: Type.String() }),
	readOnly: true,
	execute: async () => ({ content: [{ type: "text", text: "Unchanged." }], details: {} }),
};

async function repeatedWork(baselineNoOp: boolean) {
	const decisions: MetacognitiveInterventionRow[] = [];
	const outcomes: string[] = [];
	const settled: SettledProviderTurn[] = [];
	const stops: AgentRunawayStopInfo[] = [];
	const dispatched: string[] = [];
	const projected: boolean[] = [];
	const advised: boolean[] = [];
	const scope = { sessionId: "session", attemptId: "attempt", cwd: "/project" };
	const steering = new MetacognitiveSteering(
		{
			getSessionId: () => scope.sessionId,
			getSettings: () => ({ metacognition: { baselineNoOp } }),
			isDisposed: () => false,
			getLedger: () => ({
				recordMetacognitiveIntervention: (row) => decisions.push(row),
				recordMetacognitiveOutcome: (_session, id) => outcomes.push(id),
			}),
		},
		"root",
		() => scope,
	);
	// Two distinct targets yield two fresh batches, then three known results before the guard stops.
	const targets = ["north", "south", "north", "south", "north"];
	const durable = await runAgentLoop(
		[{ role: "user", content: "Inspect both targets.", timestamp: 1 }],
		{ systemPrompt: "Report current status.", messages: [], tools: [inspect] },
		{
			model,
			convertToLlm,
			maxProviderTurns: 7,
			planContext: async ({ messages, wire }, signal) =>
				steering.plan({ messages, observeSettledTurn: (turn) => settled.push(turn) }, wire, signal),
			onProviderRequestSnapshot: (snapshot) => {
				dispatched.push(snapshot.requestId);
				projected.push(snapshot.requestOnlyCustomTypes?.includes(METACOGNITIVE_STEERING_CUSTOM_TYPE) ?? false);
			},
			onRunawayStop: (info) => stops.push(info),
		},
		() => {},
		undefined,
		(_, context) => {
			const target = targets[advised.length];
			advised.push(
				context.messages.some(
					(row) => row.role === "user" && JSON.stringify(row.content).includes(METACOGNITIVE_OPERATORS.REMODEL),
				),
			);
			const stopReason = target ? "toolUse" : "stop";
			const message: AssistantMessage = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				stopReason,
				usage: { ...createEmptyUsage(), totalTokens: 12 },
				timestamp: advised.length + 1,
				content: target
					? [{ type: "toolCall", id: `inspect-${advised.length}`, name: inspect.name, arguments: { target } }]
					: [{ type: "text", text: "No change." }],
			};
			const events = new AssistantMessageEventStream();
			events.push({ type: "done", reason: stopReason, message });
			return events;
		},
	);
	expect(dispatched).toHaveLength(6);
	expect(new Set(dispatched).size).toBe(6);
	expect(projected).toEqual(advised);
	// The tool-free closing request has no observation, intervention or outcome.
	const ordinary = dispatched.slice(0, -1);
	expect(settled.map((turn) => turn.requestId)).toEqual(ordinary);
	expect(settled.every((turn) => turn.readOnlyTools?.has(inspect.name))).toBe(true);
	expect(decisions.at(-1)?.features.investigativeCalls).toBe(4);
	expect(decisions.at(-1)?.features.explorationRatio).toBeUndefined();
	expect(settled.map((turn) => turn.usedTokens)).toEqual([12, 12, 12, 12, 12]);
	expect(settled.map((turn) => turn.unchangedBatches)).toEqual([0, 0, 1, 2, 3]);
	expect(decisions.map((row) => row.requestId)).toEqual(ordinary);
	expect(outcomes).toEqual(ordinary);
	expect(durable.some((row) => row.role === "custom" && row.customType === METACOGNITIVE_STEERING_CUSTOM_TYPE)).toBe(
		false,
	);
	const results = durable.filter((row) => row.role === "toolResult");
	expect(results).toHaveLength(5);
	for (const result of results) expect(result.content).toEqual([{ type: "text", text: "Unchanged." }]);
	return { decisions, stops, advised, signatures: results.map((result) => toolResultBatchSignature([result])) };
}

it("steers one provider request without moving the identical-result stop or changing a tool result", async () => {
	const control = await repeatedWork(true);
	const active = await repeatedWork(false);
	expect(control.advised).toEqual([false, false, false, false, false, false]);
	expect(active.advised).toEqual([false, false, false, false, true, false]);
	expect(control.decisions.at(-1)).toMatchObject({ suppressionReason: "baseline_no_op", deliveryState: "suppressed" });
	expect(active.decisions.at(-1)).toMatchObject({
		evidenceRevision: 4,
		deliveryState: "accepted",
		selectedOperators: control.decisions.at(-1)?.selectedOperators,
	});
	expect(active.stops).toMatchObject([{ reason: "stagnant_tool_cycle", repeats: 3 }]);
	expect(active.stops).toEqual(control.stops);
	expect(new Set(active.signatures).size).toBe(1);
	expect(active.signatures).toEqual(control.signatures);
});

it("releases an observed request when a successful stream fails the loop's protocol check", async () => {
	const events: string[] = [];
	const messages = await runAgentLoop(
		[{ role: "user", content: "Inspect the target.", timestamp: 1 }],
		{ systemPrompt: "Report the result.", messages: [], tools: [inspect] },
		{
			model,
			convertToLlm,
			planContext: async ({ messages }) => ({
				messages,
				acceptProviderHistory: () => events.push("accepted"),
				rejectProviderHistory: () => events.push("rejected"),
				observeSettledTurn: () => events.push("settled"),
			}),
		},
		() => {},
		undefined,
		() => {
			const stream = new AssistantMessageEventStream();
			stream.push({
				type: "done",
				reason: "stop",
				message: {
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					stopReason: "stop",
					usage: createEmptyUsage(),
					timestamp: 2,
					content: [{ type: "text", text: 'to=functions.inspect code\n{"target":"north"}' }],
				},
			});
			return stream;
		},
	);
	expect(messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
	expect(events).toEqual(["rejected"]);
});

it("keeps unverified writes through eight subsequent reads and prices the next advisory from settled usage", async () => {
	const rows: MetacognitiveInterventionRow[] = [];
	const steering = new MetacognitiveSteering(
		{
			getSessionId: () => "session",
			getSettings: () => ({}),
			isDisposed: () => false,
			getLedger: () => ({
				recordMetacognitiveIntervention: (row) => rows.push(row),
				recordMetacognitiveOutcome: () => {},
			}),
		},
		"root",
		() => ({ sessionId: "session", attemptId: "work", cwd: "/project" }),
	);
	const parameters = Type.Object({ path: Type.String() });
	const tools = [
		{ ...inspect, name: "read", parameters },
		{ ...inspect, name: "write", readOnly: false, parameters },
	];
	const calls = [
		{ name: "read", path: "overview" },
		...["first", "second", "third"].map((path) => ({ name: "write", path })),
		...["north", "east", "south", "west", "south", "above", "below", "center"].map((path) => ({
			name: "read",
			path,
		})),
	];
	let turn = 0;
	const projected: boolean[] = [];
	await runAgentLoop(
		[{ role: "user", content: "Make the changes and review the surrounding files.", timestamp: 1 }],
		{ systemPrompt: "Report the result.", messages: [], tools },
		{
			model,
			convertToLlm,
			maxProviderTurns: calls.length + 3,
			planContext: async ({ messages, wire }, signal) => steering.plan({ messages }, wire, signal),
			onProviderRequestSnapshot: (snapshot) => {
				projected.push(snapshot.requestOnlyCustomTypes?.includes(METACOGNITIVE_STEERING_CUSTOM_TYPE) ?? false);
			},
		},
		() => {},
		undefined,
		() => {
			const call = calls[turn++];
			const input = 350 + 40 * turn;
			const reason = call ? "toolUse" : "stop";
			const stream = new AssistantMessageEventStream();
			stream.push({
				type: "done",
				reason,
				message: {
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					stopReason: reason,
					usage: { ...createEmptyUsage(), input, output: 12, totalTokens: input + 12 },
					timestamp: turn + 1,
					content: call
						? [{ type: "toolCall", id: `step-${turn}`, name: call.name, arguments: { path: call.path } }]
						: [{ type: "text", text: "The changes still need verification." }],
				},
			});
			return stream;
		},
	);
	expect(rows).toHaveLength(calls.length + 1);
	expect(rows[0]?.tokenMeasurement).toBe("estimated");
	expect(rows[1]?.tokenMeasurement).toBe("calibrated");
	expect(rows[1]?.features.explorationRatio).toBeUndefined();
	expect(rows[4]?.selectedOperators).toContain("VERIFY");
	// The six retained calls are all reads, including one unchanged repeat of the same target.
	const final = rows.at(-1)!;
	expect(final).toMatchObject({
		deliveryState: "accepted",
		tokenMeasurement: "calibrated",
		selectedOperators: ["VERIFY"],
		features: { unverifiedChanges: 3, explorationRatio: 1, informationGain: 5 / 6, progressing: true },
	});
	expect(final.tokenOverhead).toBeGreaterThan(0);
	expect(final.tokenOverhead).toBeLessThanOrEqual(60);
	expect(projected.at(-1)).toBe(true);
});
