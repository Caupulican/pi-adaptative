import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	applyEditMatchPlan,
	detectLineEnding,
	normalizeToLF,
	planEditsToNormalizedContent,
	restoreLineEndings,
} from "../src/core/tools/edit-diff.ts";
import { formatOutputReductionNotice, reduceToolOutput } from "../src/core/tools/output-reduction.ts";
import {
	MAX_COMPOUND_DEPTH,
	parseShellCompound,
	tokenizeShellCommand,
} from "../src/core/tools/shell-command-parser.ts";

describe("prop: output-reduction, shell-command-parser, and edit-diff invariants", () => {
	it("reduceToolOutput preserves byte reduction invariants, determinism, and valid notice formatting", () => {
		const cmdArb = fc.constantFrom("rg foo src/", "git status", "cargo check", "tsc --noEmit", "echo hi", "ls -la");
		const lineArb = fc.oneof(
			fc.constant("src/core/alpha.ts:12: const x = 1;"),
			fc.constant("\x1b[32msrc/core/beta.ts:45: return true;\x1b[0m"),
			fc.constant("warning: unused variable `tmp`"),
			fc.constant("   "),
			fc.stringMatching(/^[a-zA-Z0-9_./: -]{5,60}$/),
		);

		fc.assert(
			fc.property(
				cmdArb,
				fc.array(lineArb, { minLength: 1, maxLength: 60 }),
				fc.constantFrom<"standard" | "compact">("standard", "compact"),
				(command, lines, level) => {
					const rawText = `${lines.join("\n")}\n`;
					const req = { tool: "bash", command, text: rawText, exitCode: 0, level };
					const first = reduceToolOutput(req);
					const second = reduceToolOutput(req);
					expect(second).toEqual(first);
					if (!first) return;

					const d = first.details;
					expect(d.outputBytes).toBeLessThanOrEqual(d.inputBytes);
					const saved = d.inputBytes - d.outputBytes;
					expect(d.persistRaw).toBe(saved >= 512 && (d.omittedLines > 0 || d.kind !== "generic"));
					const notice = formatOutputReductionNotice(d);
					expect(notice === undefined || typeof notice === "string").toBe(true);
				},
			),
			{ numRuns: 120 },
		);
	});

	it("shell-command-parser is total on arbitrary shell token strings and enforces MAX_COMPOUND_DEPTH", () => {
		const chunkArb = fc.constantFrom(
			"echo",
			"hi",
			" | ",
			" && ",
			" ; ",
			" > ",
			" out.txt",
			" 'quoted' ",
			' "dbl" ',
			"{ ",
			"; }",
			"(",
			")",
			"if true; then ",
			"fi",
			"\n",
		);

		fc.assert(
			fc.property(fc.array(chunkArb, { minLength: 1, maxLength: 30 }), (chunks) => {
				const cmd = chunks.join("");
				const tokens = tokenizeShellCommand(cmd, "posix", { compound: true });
				if (!tokens) return;
				const parsed = parseShellCompound(tokens);
				expect(Array.isArray(parsed) || typeof parsed === "string").toBe(true);
			}),
			{ numRuns: 150 },
		);

		fc.assert(
			fc.property(fc.integer({ min: 1, max: MAX_COMPOUND_DEPTH + 6 }), (depth) => {
				const nested = `${"{ ".repeat(depth)}echo ok${"; }".repeat(depth)}`;
				const tokens = tokenizeShellCommand(nested, "posix", { compound: true });
				expect(tokens).not.toBeNull();
				if (!tokens) return;
				const parsed = parseShellCompound(tokens);
				if (depth > MAX_COMPOUND_DEPTH) {
					expect(typeof parsed).toBe("string");
				} else {
					expect(Array.isArray(parsed)).toBe(true);
				}
			}),
			{ numRuns: 30 },
		);
	});

	it("edit-diff preserves line endings and replaces unique non-overlapping targets cleanly", () => {
		fc.assert(
			fc.property(
				fc.uniqueArray(fc.stringMatching(/^[a-z0-9]{6,14}$/), { minLength: 4, maxLength: 10 }),
				fc.constantFrom<"\n" | "\r\n">("\n", "\r\n"),
				fc.integer({ min: 0, max: 3 }),
				(lines, eol, editIdxRaw) => {
					const raw = lines.join(eol);
					expect(detectLineEnding(raw)).toBe(eol);
					const normalized = normalizeToLF(raw);
					expect(restoreLineEndings(normalized, eol)).toBe(raw);

					const targetIdx = editIdxRaw % lines.length;
					const oldText = lines[targetIdx]!;
					const newText = `${oldText}_edited`;
					const plan = planEditsToNormalizedContent(normalized, [{ oldText, newText }], "test.ts");
					const applied = applyEditMatchPlan(normalized, plan, "test.ts");
					const expectedLines = lines.map((l, i) => (i === targetIdx ? newText : l));
					expect(restoreLineEndings(applied.newContent, eol)).toBe(expectedLines.join(eol));
				},
			),
			{ numRuns: 120 },
		);
	});
});
