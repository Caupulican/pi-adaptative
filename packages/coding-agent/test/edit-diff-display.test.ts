import { stripVTControlCharacters } from "node:util";
import * as fc from "fast-check";
import { expect, it } from "vitest";
import {
	applyEditMatchPlanToSource,
	generateDiffString,
	normalizeToLF,
	planEditsToNormalizedContent,
} from "../src/core/tools/edit-diff.ts";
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

it("edit-diff preserves line endings and replaces unique non-overlapping targets cleanly", () => {
	fc.assert(
		fc.property(
			fc.uniqueArray(
				fc.stringMatching(/^[a-z0-9]{6,14}$/).map((id) => `[${id}]`),
				{ minLength: 4, maxLength: 10 },
			),
			fc.constantFrom("\n", "\r\n", "\r"),
			fc.nat(),
			(lines, eol, editIdxRaw) => {
				const raw = lines.join(eol);
				const normalized = normalizeToLF(raw);
				expect(normalized).toBe(lines.join("\n"));

				const targetIdx = editIdxRaw % lines.length;
				const oldText = lines[targetIdx]!;
				const newText = `${oldText}_edited`;
				const plan = planEditsToNormalizedContent(normalized, [{ oldText, newText }], "test.ts");
				const applied = applyEditMatchPlanToSource(raw, plan, "test.ts");
				const expectedLines = lines.map((l, i) => (i === targetIdx ? newText : l));
				expect(applied.baseContent).toBe(normalized);
				expect(applied.newContent).toBe(expectedLines.join("\n"));
				expect(applied.sourceContent).toBe(expectedLines.join(eol));
				const start = raw.indexOf(oldText);
				expect(applied.splices).toEqual([{ start, end: start + oldText.length, replacement: newText }]);
			},
		),
		{ numRuns: 120 },
	);
});
