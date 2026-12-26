import { expect, it } from "vitest";
import { CodeModeLedger } from "../src/core/codemode/ledger.ts";
import { formatCodeModeReport } from "../src/core/codemode/receipt.ts";
import { createCodeModeExecuteTool } from "../src/core/tools/codemode.ts";

it("keeps the original call numbers and times for a read batch that finishes out of order", () => {
	const ledger = new CodeModeLedger();
	const first = ledger.nextCallNumber();
	const second = ledger.nextCallNumber();
	ledger.recordToolUse("read");
	ledger.recordToolUse("read");
	ledger.recordSettlement(second, "read", "ok", Date.now());
	ledger.recordSettlement(first, "read", "ok", Date.now());
	const report = ledger.snapshot();
	const text = formatCodeModeReport(report, true);
	expect(text).toContain("2 calls (2 read): 2 ok");
	expect(text.split("\n")[1]).toBe(`Call times (ms) #2=${report.trace[0]!.ms} #1=${report.trace[1]!.ms}`);
	expect(formatCodeModeReport(report)).toContain("#2 read ok");
	expect(formatCodeModeReport({ ...report, readOnly: false }, true)).toContain("#2 read ok");
	ledger.recordToolUse("read");
	ledger.recordSettlement(ledger.nextCallNumber(), "read", "refused", Date.now(), "blocked");
	expect(formatCodeModeReport(ledger.snapshot(), true)).toMatch(/#3 read refused \d+ ms: blocked/);
});

it("renders a large echoed return once with both receipts and no artificial truncation", async () => {
	const execute = createCodeModeExecuteTool({ getTools: () => [] });
	const value = "a".repeat(40_000);
	const result = await execute.execute("echo", { code: 'const x = "a".repeat(40000); console.log(x); return x;' });
	expect(result.content[0]).toMatchObject({ text: expect.stringMatching(/^a{40000}\n\n\[execute:/) });
	expect(result.details.logs).toEqual([value]);
	expect(result.details.valuePreview).toContain("aaa");
});

it("preserves distinct log and return output, including repeated log lines", async () => {
	const execute = createCodeModeExecuteTool({ getTools: () => [] });
	const result = await execute.execute("logs", { code: 'console.log("a"); console.log("a"); return "b";' });
	expect(result.content[0]).toMatchObject({ text: expect.stringContaining("a\na\n\nb\n\n[execute:") });
});
