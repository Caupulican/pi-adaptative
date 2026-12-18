import { type AssistantMessage, createEmptyUsage } from "@caupulican/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import {
	InteractiveEventController,
	type InteractiveEventPort,
} from "../src/modes/interactive/interactive-event-controller.ts";

function reply(text: string, hidden = false): AssistantMessage {
	return {
		role: "assistant",
		api: "openai-responses",
		provider: "fixture",
		model: "fixture",
		content: hidden ? [{ type: "thinking", thinking: text }] : [{ type: "text", text }],
		usage: createEmptyUsage(),
		stopReason: "stop",
		timestamp: 1,
	};
}

function stream(proactiveNudge = false) {
	vi.useFakeTimers();
	const component = { proactiveNudge, updateContent: vi.fn(), setStreaming: vi.fn(), setHideThinkingBlock: vi.fn() };
	const tool = { updateResult: vi.fn(), updateArgs: vi.fn(), setArgsComplete: vi.fn() };
	const footer = { invalidate: vi.fn() };
	const runtimeStatus = { updateRuntimeStatus: vi.fn() };
	const activityLane = { markFirstToken: vi.fn(), update: vi.fn() };
	const ui = { requestRender: vi.fn() };
	const aliases = vi.fn(() => ({ entries: [] }));
	const hidden = vi.fn(() => false);
	const events = new InteractiveEventController({
		footer,
		runtimeStatus,
		activityLane,
		ui,
		isInitialized: () => true,
		isThinkingHidden: hidden,
		createStreamingReply: () => component,
		chatContainer: { children: [component], addChild: vi.fn() },
		getSession: () => ({ peekPathAliasTable: aliases }),
		getWorkbench: () => undefined,
		activeToolCalls: {
			hasActive: () => true,
			getActive: () => tool,
			recordAssistant: vi.fn(),
			activeEntries: () => [],
		},
		rememberAssistantCheckpoint: vi.fn(),
	} as unknown as InteractiveEventPort);
	const delta = (message: AssistantMessage, type: "thinking_delta" | "text_delta" = "text_delta") =>
		events.handle({
			type: "message_update",
			message,
			assistantMessageEvent: { type, partial: message, contentIndex: 0, delta: "x" },
		});
	return { events, delta, component, tool, footer, aliases, runtimeStatus, activityLane, ui, hidden };
}

afterEach(() => {
	vi.useRealTimers();
});

it("coalesces a burst into one paint, flushing a pending paint at tool and final boundaries", async () => {
	const { events, delta, component, aliases, runtimeStatus, footer } = stream();
	await events.handle({ type: "message_start", message: reply("") });
	const latest = reply("ab");
	await delta(reply("a"));
	await delta(latest);
	expect(events.getStreamingMessage()).toBe(latest);
	expect(component.updateContent).toHaveBeenCalledTimes(1);
	vi.advanceTimersByTime(32);
	expect(component.updateContent).toHaveBeenLastCalledWith(latest);
	expect(aliases).toHaveBeenCalledTimes(2);
	expect(runtimeStatus.updateRuntimeStatus).toHaveBeenCalledTimes(2);
	await delta(reply("abc"));
	const tool = reply("abc");
	tool.content.push({ type: "toolCall", name: "read", id: "r", arguments: {} });
	await events.handle({
		type: "message_update",
		message: tool,
		assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, partial: tool },
	});
	expect(component.updateContent).toHaveBeenLastCalledWith(tool);
	expect(footer.invalidate).toHaveBeenCalledTimes(1);
	await delta(reply("last delta"));
	const end = reply("final");
	await events.handle({ type: "message_end", message: end });
	vi.advanceTimersByTime(100);
	expect(component.setStreaming).toHaveBeenCalledWith(false);
	expect(component.updateContent).toHaveBeenCalledTimes(4);
	expect(component.updateContent).toHaveBeenLastCalledWith(end);
	expect(events.getStreamingMessage()).toBeUndefined();
	expect(footer.invalidate).toHaveBeenCalledTimes(2);
});

it("only records visible progress once a nudge produces a finding", async () => {
	const { events, delta, activityLane } = stream(true);
	await events.handle({ type: "message_start", message: reply("") });
	await delta(reply("no_add"));
	expect(activityLane.markFirstToken).toHaveBeenLastCalledWith("runtime:turn", "hidden");
	await delta(reply("no_add is a missing symbol"));
	expect(activityLane.markFirstToken).toHaveBeenLastCalledWith("runtime:turn", "visible");
	events.dispose();
});

it("records hidden activity without repeated rendering and reveals the latest partial on demand", async () => {
	const { events, delta, component, hidden, activityLane, runtimeStatus, aliases } = stream();
	hidden.mockReturnValue(true);
	await events.handle({ type: "message_start", message: reply("") });
	await delta(reply("a", true), "thinking_delta");
	vi.advanceTimersByTime(50);
	const latest = reply("complete thought", true);
	await delta(latest, "thinking_delta");
	vi.advanceTimersByTime(50);
	expect(activityLane.markFirstToken).toHaveBeenCalledWith("runtime:turn", "hidden");
	expect(aliases).toHaveBeenCalledTimes(1);
	expect(runtimeStatus.updateRuntimeStatus).toHaveBeenCalledTimes(2);
	hidden.mockReturnValue(false);
	events.refreshThinkingVisibility(false);
	expect(component.updateContent).toHaveBeenLastCalledWith(latest);
	await delta(reply("visible"));
	expect(activityLane.markFirstToken).toHaveBeenLastCalledWith("runtime:turn", "visible");
	events.dispose();
});

it("paints only the last tool update and cancels paints on replacement and teardown", async () => {
	const { events, delta, component, tool, footer, ui } = stream();
	const progress = (text: string) =>
		events.handle({
			type: "tool_execution_update",
			toolCallId: "t",
			toolName: "read",
			args: {},
			partialResult: { content: [{ type: "text", text }] },
		});
	await progress("one");
	await progress("two");
	vi.advanceTimersByTime(16);
	expect(tool.updateResult).toHaveBeenCalledTimes(1);
	expect(tool.updateResult.mock.calls[0]?.[0].content[0].text).toBe("two");
	expect(footer.invalidate).not.toHaveBeenCalled();
	await events.handle({ type: "message_start", message: reply("") });
	await delta(reply("superseded"));
	await events.handle({ type: "message_start", message: reply("replacement") });
	await delta(reply("pending"));
	await progress("cancelled");
	events.dispose();
	ui.requestRender.mockClear();
	vi.advanceTimersByTime(100);
	expect(ui.requestRender).not.toHaveBeenCalled();
	expect(component.updateContent).toHaveBeenCalledTimes(2);
	expect(tool.updateResult).toHaveBeenCalledTimes(1);
	expect(events.getStreamingComponent()).toBeUndefined();
	expect(vi.getTimerCount()).toBe(0);
});
