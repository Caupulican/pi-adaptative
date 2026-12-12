import type { TUI } from "@caupulican/pi-tui";
import { expect, it, vi } from "vitest";
import { DEFAULT_MAX_LINES } from "../src/kernel/utils/truncate.ts";
import { BashExecutionComponent } from "../src/modes/interactive/components/bash-execution.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

it("keeps excluded shell styling and line boundaries when a bounded tail continues", () => {
	initTheme("dark");
	const shell = new BashExecutionComponent("example", { requestRender: vi.fn() } as unknown as TUI, true);
	const heading = () => shell.render(90).find((line) => line.includes("$ example"));
	const initial = heading();
	shell.appendOutput("one\r");
	shell.appendOutput("\ntwo");
	const first = shell.getOutput();
	shell.appendOutput(`\n${"tail\n".repeat(DEFAULT_MAX_LINES + 1)}`);
	shell.appendOutput("end");
	shell.setComplete(0, false);
	shell.invalidate();

	expect(initial).toContain("$ example");
	expect(heading()).toBe(initial);
	expect(first).toBe("one\ntwo");
	expect(shell.getOutput()).toBe(`${"tail\n".repeat(DEFAULT_MAX_LINES - 1)}end`);
	expect(
		shell
			.getWorkbenchPreview()
			.render(90)
			.some((line) => line.includes("end")),
	).toBe(true);
});
