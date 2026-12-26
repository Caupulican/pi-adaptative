import { type AssistantMessage, createEmptyUsage } from "@caupulican/pi-ai";
import { expect, it } from "vitest";
import { CodeModeLedger } from "../src/core/codemode/ledger.ts";
import { SERIAL_CALL_HINT_PREFIX, SerialCallHints } from "../src/core/serial-call-hint.ts";
import type { AgentMessage } from "../src/kernel/index.ts";

function round(name: string, args: Record<string, unknown> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", name, id: "reused", arguments: args }],
		api: "openai-completions",
		provider: "fixture",
		model: "fixture",
		usage: createEmptyUsage(),
		stopReason: "toolUse",
		timestamp: 1,
	};
}

function execution(child = "read", outcome: "ok" | "refused" = "ok", count = 1) {
	const ledger = new CodeModeLedger();
	for (let i = 0; i < count; i++) {
		ledger.recordToolUse(child);
		ledger.recordSettlement(ledger.nextCallNumber(), child, outcome, Date.now());
	}
	return { details: { kind: "codemode_execute", codeMode: ledger.snapshot() } };
}

const execute = [{ name: "execute" }];
const lookup = [{ name: "lookup" }];

it("hints once at two and then six live single-child executions using actual child outcomes", () => {
	const hints = new SerialCallHints();
	const history: AgentMessage[] = [];
	const notes = [];
	for (let index = 0; index < 6; index++) {
		const message = round("execute");
		history.push(message);
		const note = hints.afterSuccess(history, message, execute, execution(index % 2 ? "grep" : "read"));
		if (note) notes.push(note);
		history.push({
			role: "toolResult",
			toolName: "execute",
			toolCallId: "reused",
			content: [],
			isError: false,
			timestamp: 2,
		});
	}
	expect(notes).toEqual([2, 6].map((n) => expect.stringContaining(`${SERIAL_CALL_HINT_PREFIX}${n} rounds`)));
	expect(notes[0]).toContain("Promise.allSettled");
});

it("counts one native lookup request, respects batches, and suggests only an available surface", () => {
	const hints = new SerialCallHints();
	const single = round("lookup", { requests: [{ read: { path: "one" } }] });
	const pair = round("lookup", { requests: [{ read: { path: "one" } }, { read: { path: "two" } }] });
	const read = round("read");
	const parallel = { ...read, content: [...read.content, ...round("grep").content] };
	expect(hints.afterSuccess([read], single, lookup, {})).toContain("one lookup");
	expect(hints.afterSuccess([single], read, [], {})).toContain("one message");
	expect(hints.afterSuccess([read], pair, lookup, {})).toBeUndefined();
	expect(hints.afterSuccess([read, pair], single, lookup, {})).toBeUndefined();
	expect(hints.afterSuccess([read, parallel], single, lookup, {})).toBeUndefined();
});

it("does not infer successful lookups from scripts, failed children, mutations, batches or malformed reports", () => {
	const hints = new SerialCallHints();
	const read = round("read");
	const mutation = execution();
	Object.assign(mutation.details.codeMode, { settledMutations: 1 });
	const opaque = {
		details: {
			get codeMode(): never {
				throw new Error("opaque");
			},
		},
	};
	for (const result of [
		{},
		opaque,
		execution("bash"),
		execution("read", "refused"),
		execution("read", "ok", 2),
		mutation,
	]) {
		const message = round("execute", { code: 'return tools.read({path:"one"})' });
		expect(hints.afterSuccess([read], message, execute, result)).toBeUndefined();
		expect(hints.afterSuccess([message], read, execute, {})).toBeUndefined();
	}
});

it("ends a streak at user input, errors, a replay with a reused ID, or a different gate", () => {
	const hints = new SerialCallHints();
	const first = round("execute");
	const read = round("read");
	hints.afterSuccess([], first, execute, execution());
	expect(hints.afterSuccess([first], read, lookup, {})).toContain("one lookup");
	expect(hints.afterSuccess([{ ...first }], read, lookup, {})).toBeUndefined();
	expect(new SerialCallHints().afterSuccess([first], read, lookup, {})).toBeUndefined();
	const boundaries: AgentMessage[] = [
		{ role: "user", content: "next", timestamp: 3 },
		{ role: "toolResult", toolName: "execute", toolCallId: "reused", content: [], isError: true, timestamp: 3 },
		round("edit"),
	];
	for (const boundary of boundaries) expect(hints.afterSuccess([first, boundary], read, lookup, {})).toBeUndefined();
});
