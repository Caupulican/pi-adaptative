import { stripVTControlCharacters } from "node:util";
import type { ToolResultMessage } from "@caupulican/pi-ai";
import type { TUI } from "@caupulican/pi-tui";
import { beforeAll, expect, it, vi } from "vitest";
import { interfaceText } from "../src/core/language/interface-text.ts";
import { stampToolInvocation } from "../src/kernel/tool-invocation-receipt.ts";
import { ActionTranscriptComponent } from "../src/modes/interactive/components/action-transcript.ts";
import { fullConversationText } from "../src/modes/interactive/components/question-conversation.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { settleArchiveTools } from "../src/modes/interactive/history-render-support.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

beforeAll(() => initTheme("dark"));

const question = "Which workspace?";
const questions = [{ id: "workspace", header: "Workspace", question }];

function preview(history = false) {
	const tool = new ToolExecutionComponent(
		"ask_question",
		"call",
		history ? {} : { questions },
		{ deferResultUntilExpanded: history },
		undefined,
		{ requestRender: vi.fn() } as unknown as TUI,
		process.cwd(),
	);
	const actions = new ActionTranscriptComponent([tool]);
	const conversation = () =>
		actions
			.conversationComponents()
			.flatMap((component) => component.render(80))
			.map((row) => stripVTControlCharacters(row).trim())
			.join("\n");
	const transcript = () => {
		actions.setTranscriptExpanded(true);
		return stripVTControlCharacters(actions.render(100).join("\n"));
	};
	const summary = () => stripVTControlCharacters(actions.render(140).join("\n"));
	return { tool, conversation, transcript, summary };
}

function receipt(text: string, details: unknown, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolName: "ask_question",
		toolCallId: "call",
		timestamp: 1,
		content: [{ type: "text", text }],
		details,
		isError,
	};
}

it.each([false, true])(
	"keeps a turn failure in the action transcript without inventing a question (history %s)",
	(history) => {
		const { tool, conversation, transcript } = preview(history);
		expect(conversation()).toBe("");
		tool.executionState.setDisplayNotice("Interrupted while streaming", true);
		expect(conversation()).toBe("");
		expect(transcript()).toContain("Interrupted while streaming");
		expect(conversation()).toBe("");
	},
);

it("does not label archive placeholders as answers and restores genuine replies across page boundaries", () => {
	const { tool, conversation, transcript, summary } = preview(true);
	settleArchiveTools([tool]);
	expect(summary()).toContain(interfaceText().conversation.actionStatus(0, 1, false));
	expect(summary()).not.toContain(interfaceText().conversation.actionStatus(0, 1, true));
	expect(tool.getBackgroundColor()).toBe("workbenchSurface");
	expect(conversation()).toBe("");
	expect(transcript()).toContain(interfaceText().interactive.historyToolResultUnavailable);
	const result = receipt("Workspace A", {
		questions,
		answers: [{ id: "workspace", selected: ["Workspace A"] }],
		cancelled: false,
	});
	tool.updateResult(result);
	tool.executionState.setDisplayNotice("Late failure", true);
	expect(conversation()).toContain(question);
	expect(conversation()).toContain(`${interfaceText().dialogs.question.you}\nWorkspace A`);
	expect(conversation()).toBe(fullConversationText([result]));
});

it("requires the waiting phase for a live prompt and retains a real cancellation as status", () => {
	const { tool, conversation } = preview();
	tool.markExecutionStarted();
	expect(conversation()).toBe("");
	tool.updateResult({ content: [], isError: false, details: { phase: "checking" } }, true);
	expect(conversation()).toBe("");
	tool.updateResult({ content: [], isError: false, details: { phase: "waiting" } }, true);
	expect(conversation()).toContain(interfaceText().dialogs.question.waiting);
	const result = receipt("Cancelled", { questions, answers: [], cancelled: true, reason: "user_cancelled" });
	tool.updateResult(result);
	expect(conversation()).toContain(`${interfaceText().dialogs.question.status}\nCancelled`);
	expect(conversation()).toBe(fullConversationText([result]));
});

it("omits confirmed unstarted attempts from chat and copy without hiding other failed questions", () => {
	const { tool, conversation, summary } = preview();
	const refused = receipt(
		"Refused",
		stampToolInvocation(
			{ questions },
			{
				version: 1,
				execution: "not_started",
				requestId: "request-1",
				postprocessingFailures: [],
			},
		),
		true,
	);
	tool.updateResult(refused);
	expect(summary()).not.toContain(interfaceText().conversation.actionStatus(0, 1, true));
	expect(conversation()).toBe("");
	expect(fullConversationText([refused])).toBe("");
	const failed = receipt("Failure", { questions }, true);
	tool.updateResult(failed);
	expect(conversation()).toContain(`${interfaceText().dialogs.question.status}\nFailure`);
	expect(conversation()).toBe(fullConversationText([failed]));
});

it("counts confirmed actions without hydrating lazy history or claiming a handoff completed", () => {
	const { tool, summary } = preview(true);
	const readDetails = vi.fn(() => ({}));
	const lazy = Object.defineProperty(receipt("Archived", undefined), "details", { get: readDetails });
	tool.updateResult(lazy);
	const text = interfaceText().conversation;
	expect(summary()).not.toContain(text.actionStatus(0, 1, true));
	expect(readDetails).not.toHaveBeenCalled();
	const base = { version: 1, requestId: "request-2", postprocessingFailures: [] } as const;
	tool.updateResult(receipt("Transferred", stampToolInvocation({}, { ...base, execution: "running" })));
	expect(summary()).toContain(text.actionStatus(1, 1, false));
	tool.updateResult(
		receipt("Finished", stampToolInvocation({}, { ...base, execution: "completed", operationStatus: "success" })),
	);
	expect(summary()).toContain(text.actionStatus(0, 1, true));
	expect(tool.getBackgroundColor()).toBe("toolSuccessBg");
});
