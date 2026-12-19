import { stripVTControlCharacters } from "node:util";
import { type AssistantMessage, createEmptyUsage } from "@caupulican/pi-ai";
import { getAmbiguousWidthMode, setAmbiguousWidthMode, visibleWidth } from "@caupulican/pi-tui";
import { beforeAll, expect, it } from "vitest";
import { latestAssistantText } from "../src/core/context/message-text.ts";
import { englishText, interfaceText } from "../src/core/language/interface-text.ts";
import { isSavedProactiveDecline } from "../src/kernel/message-phase.ts";
import { withMessageSource } from "../src/kernel/message-revision.ts";
import { NO_ADDITIONAL_ANGLE_MARKER } from "../src/kernel/session/parent-input-custom-types.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { ConversationWindow } from "../src/modes/interactive/components/conversation-window.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import {
	conversationMessagesForCopy,
	type InteractiveLayoutPort,
} from "../src/modes/interactive/interactive-layout.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

beforeAll(() => initTheme("dark"));

const tool = { type: "toolCall", id: "call", name: "read", arguments: {} } as const;
const partial = { type: "text", text: "Partial answer" } as const;
const thinking = { type: "thinking", thinking: "Private reasoning" } as const;

function reply(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "openai",
		model: "fixture",
		usage: createEmptyUsage(),
		stopReason,
		timestamp: 1,
	};
}

it("aligns input and reply text with a single gap, preserving the inline prompt marks", () => {
	const user = new UserMessageComponent("A **question**");
	const response = new AssistantMessageComponent(reply([partial], "stop"));
	const inline = user.renderRows(24);
	expect(inline.length).toBe(1);
	for (const mark of ["A", "B", "C"]) expect(inline.at(0)).toContain(`\x1b]133;${mark}\x07`);

	const viewport = new ConversationWindow(() => [user, response]);
	const rows = viewport.render(24, 3).map((line) => stripVTControlCharacters(line).trimEnd());
	expect(rows).toEqual(["▎A question", "", " Partial answer"]);
});

it("keeps wrapped input within its cells and yields the inset on a two-cell screen", () => {
	const user = new UserMessageComponent("ab cd");
	const viewport = new ConversationWindow(() => [user]);
	const lines = viewport.render(5, 2);
	expect(lines.map(visibleWidth)).toEqual([5, 5]);
	expect(lines.map((line) => stripVTControlCharacters(line).trimEnd())).toEqual(["▎ab", " cd"]);
	viewport.select({ row: 0, column: 1 }, true);
	viewport.select({ row: 1, column: 3 }, false);
	expect(viewport.selectionText()).toBe("ab\n cd");
	viewport.latest();
	const tiny = viewport.render(2, 8);
	expect(tiny.every((line) => visibleWidth(line) <= 2)).toBe(true);
	expect(tiny.map(stripVTControlCharacters).join("")).not.toContain("▎");
});

it("keeps the prompt mark in one cell on terminals that render ambiguous glyphs wide", () => {
	const previous = getAmbiguousWidthMode();
	try {
		setAmbiguousWidthMode(true);
		const user = new UserMessageComponent("hello");
		const viewport = new ConversationWindow(() => [user]);
		const [line] = viewport.render(7, 1);
		expect(visibleWidth(line!)).toBe(7);
		expect(stripVTControlCharacters(line!)).toContain("hello");
	} finally {
		setAmbiguousWidthMode(previous);
	}
});

it("keeps partial prose and the localized retry count when an in-flight tool turn is aborted", () => {
	const response = new AssistantMessageComponent(undefined, true, undefined, { isStreaming: true });
	response.updateContent(reply([thinking, tool], "toolUse"));
	expect(response.render(80)).toEqual([]);
	expect(response.hasVisibleOutput()).toBe(false);
	response.setStreaming(false);
	const end = {
		...reply([thinking, partial, tool], "aborted"),
		errorMessage: englishText().conversation.abortedAfterRetries(2),
	};
	response.updateContent(end);
	const read = () => response.render(80).map((line) => stripVTControlCharacters(line).trim());
	const visible = ["", partial.text, interfaceText().conversation.abortedAfterRetries(2)];
	expect(read()).toEqual(visible);
	expect(response.hasVisibleOutput()).toBe(true);
	response.setHideThinkingBlock(false);
	expect(read()).toContain(thinking.thinking);
	response.setHideThinkingBlock(true);
	response.updateContent(end);
	expect(read()).toEqual(visible);
});

it("reports one turn error for multiple tool calls without repeating their diagnostics in conversation", () => {
	const failed = { ...reply([tool, { ...tool, id: "other" }], "error"), errorMessage: "tool-specific diagnostic" };
	const response = new AssistantMessageComponent(failed);
	const rows = response.render(80).map((line) => stripVTControlCharacters(line).trim());
	expect(rows).toEqual(["", interfaceText().conversation.replyInterrupted]);
	response.updateContent(reply([tool], "toolUse"));
	expect(response.render(80)).toEqual([]);
});

it("withholds only the nudge control reply during streaming, including split text and route chrome", () => {
	const response = new AssistantMessageComponent(undefined, false, undefined, {
		proactiveNudge: true,
		isStreaming: true,
		byline: { text: "Route", routed: true },
	});
	const marker = NO_ADDITIONAL_ANGLE_MARKER;
	const fragment = { type: "text", text: marker.slice(0, 4) } as const;
	const declined = reply([thinking, fragment, { type: "text", text: marker.slice(4) }], "stop");
	response.updateContent(reply([fragment], "stop"));
	expect(response.render(80)).toEqual([]);
	response.updateContent(declined);
	response.setStreaming(false);
	response.updateContent(declined);
	response.invalidate();
	expect(response.render(80)).toEqual([]);
	expect(response.hasVisibleOutput()).toBe(false);
	const ordinary = new AssistantMessageComponent(reply([{ type: "text", text: marker }], "stop"));
	expect(ordinary.render(80).join("")).toContain(marker);
});

it("keeps nudge findings, interrupted text and genuine partial words readable", () => {
	const response = new AssistantMessageComponent(undefined, true, undefined, {
		proactiveNudge: true,
		isStreaming: true,
	});
	const prefix = reply([{ type: "text", text: "no" }], "stop");
	response.updateContent(prefix);
	expect(response.render(80)).toEqual([]);
	response.updateContent(reply([{ type: "text", text: "no remaining retries" }], "stop"));
	expect(response.render(80).join("")).toContain("no remaining retries");
	response.setStreaming(false);
	response.updateContent(prefix);
	expect(response.render(80).join("")).toContain("no");
	response.updateContent({ ...prefix, stopReason: "error", errorMessage: "Connection failed" });
	expect(response.render(80).join("")).toContain("Connection failed");
	response.updateContent(reply([{ type: "text", text: `Found ${NO_ADDITIONAL_ANGLE_MARKER} in a file` }], "stop"));
	expect(response.render(80).join("")).toContain("Found");
});

it("hides a saved decline only with wake evidence and keeps conversation and last-reply copy aligned", () => {
	const marker = NO_ADDITIONAL_ANGLE_MARKER;
	const saved = reply([{ type: "text", text: marker }], "stop");
	const finding = reply([partial], "stop");
	const ordinary = { ...saved, timestamp: 3 };
	const streaming = { ...reply([{ type: "text", text: marker.slice(0, 4) }], "stop"), timestamp: 4 };
	const manager = {
		getMessageEntryId: (message: object) => (message === saved ? "declined" : undefined),
		getProactiveAngleWakeEntryIds: () => new Set(["declined", "finding"]),
		getBranch: () => [
			{ type: "message", id: "typed", message: { role: "user", content: marker, timestamp: 0 } },
			{ type: "message", id: "ordinary", message: ordinary },
			{ type: "message", id: "finding", message: finding },
			{ type: "message", id: "declined", message: saved },
		],
	};
	expect(isSavedProactiveDecline(manager, { ...saved }, "declined")).toBe(true);
	expect(isSavedProactiveDecline(manager, withMessageSource(saved, { ...saved }))).toBe(true);
	expect(isSavedProactiveDecline(manager, { ...saved })).toBe(false);
	expect(isSavedProactiveDecline(manager, { ...saved, stopReason: "aborted" }, "declined")).toBe(false);
	const inspection = reply([tool], "toolUse");
	expect(latestAssistantText([finding, inspection])).toBeUndefined();
	expect(
		latestAssistantText([finding, inspection, saved], (message) => !isSavedProactiveDecline(manager, message)),
	).toBe(partial.text);
	const port = {
		getSession: () => ({
			peekPathAliasTable: () => ({ entries: [] }),
			getSessionWorkState: () => ({ phase: "retrying", isProactiveAngleActive: true }),
		}),
		getSessionManager: () => manager,
		getStreamingMessage: () => streaming,
		getTargetMessagesForCopy: () => undefined,
	} as unknown as InteractiveLayoutPort;
	expect(Array.from(conversationMessagesForCopy(port))).toEqual([
		{ role: "user", content: marker, timestamp: 0 },
		ordinary,
		finding,
	]);
});
