import { fauxAssistantMessage, fauxText, fauxToolCall } from "@caupulican/pi-ai";
import { expect, it } from "vitest";
import { FlowTrace } from "../src/core/operator-projection/flow-trace.ts";
import { semanticEvaluationRows, storedReasons } from "../src/core/operator-projection/semantic-evaluation-row.ts";

it("records a prompt at arrival and a non-tool reply at completion, using observation time", () => {
	let now = 100;
	const flow = new FlowTrace({ now: () => now });
	const prompt = { role: "user" as const, content: "first\nline", timestamp: 1 };
	const reply = fauxAssistantMessage([fauxText("a"), fauxText("b")], { timestamp: 2 });
	const tool = fauxAssistantMessage([fauxText("not the reply"), fauxToolCall("read", {})]);
	for (const message of [prompt, tool, reply]) {
		flow.observe({ type: "message_start", message });
		now++;
		flow.observe({ type: "message_end", message });
	}
	expect(flow.snapshot()).toMatchObject([
		{ actor: "owner", kind: "prompt", to: "root", label: "first line", startedAt: 100, endedAt: 100 },
		{ actor: "root", kind: "reply", to: "owner", label: "a b", startedAt: 103, endedAt: 103 },
	]);
});

it("keeps valid reason strings while distinguishing absent evidence from an empty list", () => {
	const row = { evaluation_id: "e", program_id: "p", label: "check", started_at: 0, cwd: "fixture", verdict: "ok" };
	const stored = semanticEvaluationRows(
		[
			{ ...row, reasons: "bad" },
			{ ...row, reasons: "[]" },
		],
		"session",
	);
	expect(stored[0]).toMatchObject({ verdict: "ok" });
	expect(stored[0]).not.toHaveProperty("reasons");
	expect(stored[1]?.reasons).toEqual([]);
	expect(storedReasons('["a",1,null,"b"]')).toEqual(["a", "b"]);
});
