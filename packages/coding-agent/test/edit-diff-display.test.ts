import { stripVTControlCharacters } from "node:util";
import { expect, it } from "vitest";
import { generateDiffString } from "../src/core/tools/edit-diff.ts";
import { renderDiff } from "../src/presentation/diff.ts";
import { initTheme } from "../src/presentation/theme/theme.ts";

it("keeps both line counters across elision and renders identical visible rows with and without syntax colors", () => {
	initTheme("dark");
	const before = "a\nb\nold\nc\nd\ne\nold2\nf\ng\n";
	const after = "a\nb\nnew\nextra\nc\nd\ne\nnew2\nf\ng\n";
	const { diff, firstChangedLine } = generateDiffString(before, after, 1);
	expect(firstChangedLine).toBe(3);
	expect(diff.split("\n")).toEqual([
		"    ...",
		"  2 b",
		"- 3 old",
		"+ 3 new",
		"+ 4 extra",
		"  4 c",
		"    ...",
		"  6 e",
		"- 7 old2",
		"+ 8 new2",
		"  8 f",
		"    ...",
	]);
	expect(stripVTControlCharacters(renderDiff(diff))).toBe(diff);
	expect(stripVTControlCharacters(renderDiff(diff, { highlightContent: (text) => text }))).toBe(diff);
	expect(generateDiffString(before, before)).toEqual({ diff: "", firstChangedLine: undefined });
});
