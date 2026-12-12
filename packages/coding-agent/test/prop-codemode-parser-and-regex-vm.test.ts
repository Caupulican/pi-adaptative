import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { runConfinedScript } from "../src/core/codemode/evaluator.ts";
import { resolveMutationKey, WILDCARD_MUTATION_KEY } from "../src/core/codemode/mutation-key.ts";
import { parseScript } from "../src/core/codemode/parser.ts";
import { parseRegExp } from "../src/core/codemode/regex-parser.ts";
import { compilePikeProgram, execPikeVM } from "../src/core/codemode/regex-vm.ts";

describe("prop: codemode parser totality, Pike regex VM bounds, and mutation key canonicalization", () => {
	it("distinguishes named captures and both signs and directions of lookaround", () => {
		expect(parseRegExp("(?<word>a)", "").groupNames.word).toBe(1);
		for (const [marker, direction, positive] of [
			["=", "ahead", true],
			["!", "ahead", false],
			["<=", "behind", true],
			["<!", "behind", false],
		] as const) {
			expect(parseRegExp(`(?${marker}a)`, "").ast).toMatchObject({ kind: "lookaround", direction, positive });
			expect(() => parseRegExp(`(?${marker}a`, "")).toThrow(`Unterminated look${direction}`);
			expect(() => parseRegExp(`(?${marker}a+)`, "")).toThrow("Quantified lookarounds");
		}
	});

	it("Pike regex VM terminates strictly within budget on nested-quantifier adversarial inputs", () => {
		const adversarialPatternArb = fc.constantFrom(
			"(a+)+b",
			"(a|a?)*b",
			"([a-z]+)+!",
			"(x+x+)+y",
			"^((a+)?)+$",
			"(foo|foobar)*baz",
		);

		fc.assert(
			fc.property(
				adversarialPatternArb,
				fc.integer({ min: 0, max: 120 }),
				fc.constantFrom("", "b", "!", "y", "baz", "Z"),
				(pattern, repeatCount, tail) => {
					const parsed = parseRegExp(pattern, "");
					const compiled = compilePikeProgram(parsed);
					const input = `${"a".repeat(repeatCount)}${tail}`;
					let work = 0;
					const budget = {
						trackWork(units: number) {
							work += units;
							if (work > 50_000) throw new Error("RegExp work budget exceeded");
						},
					};
					try {
						const match = execPikeVM(compiled, input, 0, budget);
						expect(match === null || Array.isArray(match)).toBe(true);
					} catch (err) {
						expect(err).toBeInstanceOf(Error);
					}
					expect(work).toBeLessThanOrEqual(50_016);
				},
			),
			{ numRuns: 100 },
		);
	});

	it("parseScript is total (returns AST or throws syntax/limit error) on arbitrary token fragments", () => {
		const tokenFragArb = fc.constantFrom(
			"const ",
			"let ",
			"x",
			"y",
			" = ",
			" + ",
			"(",
			")",
			"{",
			"}",
			"[",
			"]",
			";",
			",",
			"=>",
			"for",
			"while",
			"if",
			"else",
			"return",
			'"str"',
			"123",
			".",
			"!",
		);

		fc.assert(
			fc.property(fc.array(tokenFragArb, { minLength: 1, maxLength: 25 }), (parts) => {
				const source = parts.join("");
				try {
					const ast = parseScript(source);
					expect(ast.type).toBe("Program");
				} catch (err) {
					expect(err).toBeInstanceOf(Error);
				}
			}),
			{ numRuns: 150 },
		);
	});

	it("runConfinedScript enforces step/loop budgets cleanly", async () => {
		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 50, max: 500 }), async (maxSteps) => {
				await expect(runConfinedScript("while (true) {}", { maxSteps, timeoutMs: 1000 })).rejects.toThrow();
			}),
			{ numRuns: 20 },
		);
	});

	it("resolveMutationKey is idempotent and canonicalizes relative/dot segments", () => {
		const segArb = fc.stringMatching(/^[a-zA-Z0-9_-]{1,10}$/);
		const rawPathArb = fc
			.tuple(
				segArb,
				segArb,
				fc.constantFrom(
					".",
					"..",
					segArb.filter(() => true),
				),
				segArb,
			)
			.map(([a, b, _c, d]) => `./${a}/${b}/../${d}.ts`);

		fc.assert(
			fc.property(rawPathArb, (rel) => {
				const cwd = "/workspace/repo";
				const once = resolveMutationKey(rel, cwd);
				const twice = resolveMutationKey(once, cwd);
				expect(once).not.toBe(WILDCARD_MUTATION_KEY);
				expect(twice).toBe(once);
				expect(resolveMutationKey("", cwd)).toBe(WILDCARD_MUTATION_KEY);
			}),
			{ numRuns: 100 },
		);
	});
});
