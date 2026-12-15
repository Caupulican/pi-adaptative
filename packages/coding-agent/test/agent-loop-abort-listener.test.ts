import { getEventListeners } from "node:events";
import {
	type Api,
	type AssistantMessage,
	AssistantMessageEventStream,
	createEmptyUsage,
	type Model,
} from "@caupulican/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { Agent } from "../src/kernel/agent.ts";
import { type AgentEventSink, runAgentLoop, runAgentLoopContinue } from "../src/kernel/agent-loop.ts";
import type { AgentContext, AgentLoopConfig, StreamFn } from "../src/kernel/loop-config.ts";
import { convertToLlm } from "../src/kernel/messages.ts";
import type { AgentEvent } from "../src/kernel/types.ts";

const model: Model<Api> = {
	id: "abort-listener-fixture",
	name: "Abort listener fixture",
	api: "openai-completions",
	provider: "fixture",
	baseUrl: "https://unused.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 100_000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const prompt = { role: "user" as const, content: "Inspect this project.", timestamp: 1 };
const emptyContext: AgentContext = { systemPrompt: "Follow the owner.", messages: [], tools: [] };
const config: AgentLoopConfig = { model, convertToLlm };

function setupSignal() {
	const controller = new AbortController();
	const unrelated = () => {};
	controller.signal.addEventListener("abort", unrelated);
	const before = getEventListeners(controller.signal, "abort");
	return { signal: controller.signal, before };
}

function assistantReply(): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [{ type: "text", text: "Done." }],
		usage: createEmptyUsage(),
		stopReason: "stop",
		timestamp: 2,
	};
}

function responseStream(): AssistantMessageEventStream {
	const response = assistantReply();
	const stream = new AssistantMessageEventStream();
	stream.push({ type: "start", partial: response });
	stream.push({ type: "done", reason: "stop", message: response });
	return stream;
}

describe("agent-loop outer abort listener lifetime", () => {
	it("removes its listener when provider context planning rejects", async () => {
		const { signal, before } = setupSignal();
		const failure = new Error("planning failed");
		const provider = vi.fn<StreamFn>();
		const failing: AgentLoopConfig = {
			...config,
			planContext: async () => {
				expect(getEventListeners(signal, "abort")).toHaveLength(before.length + 1);
				throw failure;
			},
		};
		await expect(runAgentLoop([prompt], emptyContext, failing, () => {}, signal, provider)).rejects.toBe(failure);
		expect(provider).not.toHaveBeenCalled();
		expect(getEventListeners(signal, "abort")).toEqual(before);
	});

	it("removes its listener when the sink rejects an assistant stream event", async () => {
		const { signal, before } = setupSignal();
		const failure = new Error("event sink failed");
		const sink: AgentEventSink = (event) => {
			if (event.type === "message_start" && event.message.role === "assistant") {
				expect(getEventListeners(signal, "abort")).toHaveLength(before.length + 1);
				throw failure;
			}
		};
		const context: AgentContext = { ...emptyContext, messages: [prompt] };
		await expect(runAgentLoopContinue(context, config, sink, signal, () => responseStream())).rejects.toBe(failure);
		expect(getEventListeners(signal, "abort")).toEqual(before);
	});

	it("removes its listener on normal completion while preserving the caller's listener", async () => {
		const { signal, before } = setupSignal();
		await runAgentLoop(
			[prompt],
			emptyContext,
			config,
			() => {},
			signal,
			() => responseStream(),
		);
		expect(getEventListeners(signal, "abort")).toEqual(before);
	});
});

it("snapshots the current provider hooks and session settings before each run starts", async () => {
	const requests: Array<[string | undefined, number | undefined]> = [];
	const agent = new Agent({
		initialState: { model },
		sessionId: "first",
		requestPreflight: () => ({ maxTokens: 40 }),
		streamFn: (_model, _context, options) => {
			requests.push([options?.sessionId, options?.maxTokens]);
			return responseStream();
		},
	});
	agent.subscribe((event) => {
		if (event.type !== "agent_start") return;
		agent.sessionId = "next";
		agent.requestPreflight = () => ({ maxTokens: 20 });
	});
	await agent.prompt("First.");
	await agent.prompt("Next.");
	expect(requests).toEqual([
		["first", 40],
		["next", 20],
	]);
});

it("keeps awaited listener changes out of the current event dispatch", async () => {
	const agent = new Agent({ initialState: { model }, streamFn: responseStream });
	const delivered: string[] = [];
	const options = { publishesMessageEdits: true } as const;
	const late = (event: AgentEvent) => {
		if (event.type === "message_start") delivered.push(`late:${event.message.role}`);
	};
	let remove = () => {};
	agent.subscribe(async (event) => {
		if (event.type !== "message_start") return;
		delivered.push(`first:${event.message.role}`);
		if (event.message.role !== "user") return;
		await Promise.resolve();
		remove();
		agent.subscribe(late, options);
		agent.subscribe(late, options);
	}, options);
	remove = agent.subscribe((event) => {
		if (event.type === "message_start") delivered.push(`original:${event.message.role}`);
	}, options);
	await agent.prompt(prompt);
	expect(delivered).toEqual(["first:user", "original:user", "first:assistant", "late:assistant"]);
});

it("returns a steer drained after an interrupt during its poll", async () => {
	let releasePoll!: () => void;
	let pollStarted!: () => void;
	const polling = new Promise<void>((resolve) => (pollStarted = resolve));
	const release = new Promise<void>((resolve) => (releasePoll = resolve));
	const steer = { role: "user" as const, content: "Change direction.", timestamp: 3 };
	let requests = 0;
	const agent = new Agent({
		initialState: { model },
		beforeSteeringPoll: async () => {
			pollStarted();
			await release;
		},
		streamFn: () => {
			requests++;
			return responseStream();
		},
	});
	agent.steer(steer);
	const events: AgentEvent[] = [];
	agent.subscribe((event) => {
		events.push(event);
	});
	const run = agent.prompt(prompt);
	await polling;
	agent.abort("interrupted");
	releasePoll();
	await run;
	expect(agent.state.messages).not.toContain(steer);
	expect(agent.hasQueuedMessages()).toBe(true);
	expect(requests).toBe(0);
	expect(events.filter((event) => event.type === "turn_start")).toHaveLength(1);
	expect(events.filter((event) => event.type === "turn_end")).toMatchObject([
		{ message: { stopReason: "aborted", errorMessage: expect.stringContaining("interrupted") }, toolResults: [] },
	]);
	expect(events.at(-1)?.type).toBe("agent_end");
	agent.beforeSteeringPoll = undefined;
	await agent.continue();
	expect(agent.state.messages.filter((message) => message === steer)).toHaveLength(1);
	expect(requests).toBe(1);
});

it.each(["steer", "followUp"] as const)("returns an unstarted %s interrupted during admission", async (kind) => {
	const queued = { role: "user" as const, content: "Next instruction.", timestamp: 3 };
	let requests = 0;
	const agent = new Agent({
		initialState: { model },
		streamFn: () => {
			if (++requests === 1) agent[kind](queued);
			return responseStream();
		},
	});
	agent.admitQueuedInput = async (message) => {
		if (message === queued) {
			await Promise.resolve();
			agent.abort("interrupted");
		}
		return true;
	};
	await agent.prompt(prompt);
	expect(agent.state.messages).not.toContain(queued);
	expect(agent.hasQueuedMessages()).toBe(true);
	expect(requests).toBe(1);
	agent.admitQueuedInput = undefined;
	await agent.continue();
	expect(agent.state.messages.filter((message) => message === queued)).toHaveLength(1);
	expect(requests).toBe(2);
});

it("finishes a started queued message and returns the rest of its interrupted batch", async () => {
	const first = { role: "user" as const, content: "First.", timestamp: 3 };
	const second = { role: "user" as const, content: "Second.", timestamp: 4 };
	const agent = new Agent({ initialState: { model }, steeringMode: "all", streamFn: responseStream });
	agent.steer(first);
	agent.steer(second);
	agent.subscribe((event) => {
		if (event.type === "message_start" && event.message === first) agent.abort("interrupted");
	});
	await agent.continue();
	expect(agent.state.messages).toContain(first);
	expect(agent.state.messages).not.toContain(second);
	expect(agent.hasQueuedMessages()).toBe(true);
	await agent.continue();
	expect(agent.state.messages.filter((message) => message === first)).toHaveLength(1);
	expect(agent.state.messages.filter((message) => message === second)).toHaveLength(1);
});

it.each(["steer", "followUp"] as const)("returns an initial queued %s interrupted at agent start", async (kind) => {
	const queued = { role: "user" as const, content: "Queued instruction.", timestamp: 3 };
	const agent = new Agent({ initialState: { model }, streamFn: responseStream });
	agent[kind](queued);
	const unsubscribe = agent.subscribe((event) => {
		if (event.type === "agent_start") agent.abort("interrupted");
	});
	await agent.continue();
	expect(agent.state.messages).not.toContain(queued);
	expect(agent.hasQueuedMessages()).toBe(true);
	unsubscribe();
	await agent.continue();
	expect(agent.state.messages.filter((message) => message === queued)).toHaveLength(1);
});

it.each([
	{ role: "user" as const, content: "Fresh prompt.", timestamp: 3 },
	{ role: "custom" as const, customType: "wake", content: "Wake.", display: true, timestamp: 4 },
])("starts an unqueued $role prompt interrupted at agent start", async (message) => {
	const agent = new Agent({ initialState: { model }, streamFn: responseStream });
	agent.subscribe((event) => {
		if (event.type === "agent_start") agent.abort("interrupted");
	});
	await agent.prompt(message);
	expect(agent.state.messages.filter((entry) => entry === message)).toHaveLength(1);
});
