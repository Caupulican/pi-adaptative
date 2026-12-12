import { stripVTControlCharacters } from "node:util";
import { Text } from "@caupulican/pi-tui";
import { beforeAll, expect, it } from "vitest";
import { renderSearchCall, renderSearchResult } from "../src/core/tools/render-utils.ts";
import { truncateHead } from "../src/kernel/utils/truncate.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";
import { theme } from "../src/presentation/theme-model.ts";

beforeAll(() => initTheme("dark"));

it.each([
	[{ resultLimitReached: 4 }, "4 results limit"],
	[{ entryLimitReached: 7 }, "7 entries limit"],
	[{ matchLimitReached: 2, linesTruncated: true }, "2 matches limit, some lines truncated"],
	[
		{ matchLimitReached: 3, truncation: truncateHead("too long", { maxBytes: 5 }), linesTruncated: true },
		"3 matches limit, 5B limit, some lines truncated",
	],
] as const)("keeps search warnings distinct for %o", (details, message) => {
	const context = { lastComponent: new Text(), showImages: false };
	const result = { content: [{ type: "text", text: "sample result" }], details };
	const collapsed = renderSearchResult(result, { expanded: false, isPartial: false }, theme, context);
	expect(collapsed.render(120).map(stripVTControlCharacters).join("")).not.toContain("sample result");
	const expanded = renderSearchResult(result, { expanded: true, isPartial: false }, theme, context);
	expect(expanded).toBe(context.lastComponent);
	const output = expanded.render(120).map(stripVTControlCharacters).join("");
	expect(output).toContain("sample result");
	expect(output).toContain(`[Truncated: ${message}]`);
});

it("keeps grep filters and find limits distinct when reusing a search component", () => {
	const context = { lastComponent: new Text(), cwd: process.cwd() };
	const args = { pattern: "term", glob: "*.ts", limit: 2 };
	const render = (tool: "find" | "grep") =>
		renderSearchCall(tool)(args, theme, context).render(120).map(stripVTControlCharacters).join("").trim();
	expect(render("grep")).toBe("grep /term/ in . (*.ts) limit 2");
	expect(render("find")).toBe("find term in . (limit 2)");
});
