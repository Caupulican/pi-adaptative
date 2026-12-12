import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	buildPathAliasLegendDelta,
	collectActiveAliasIds,
	collectUnknownAliasTokensInPathParams,
	emptyPathAliasTable,
	expandParams,
	expandText,
	extendPathAliasTable,
	rewriteText,
} from "../src/core/context/path-alias-table.ts";

const segmentArb = fc.stringMatching(/^[a-zA-Z0-9_-]{4,12}$/);
const fileExtArb = fc.constantFrom("ts", "tsx", "json", "md", "rs");

const eligibleRelPathArb = fc
	.tuple(segmentArb, segmentArb, segmentArb, fileExtArb)
	.filter(([a]) => a !== "p")
	.map(([a, b, c, ext]) => `${a}/${b}/${c}.${ext}`);

const delimiterArb = fc.constantFrom(" ", ", ", ": ", " (", " [", ' "');

describe("prop: path-alias-table idempotence, round-trip, and namespace safety", () => {
	it("rewriting is idempotent and rewrite->expand round-trips eligible relative paths", () => {
		fc.assert(
			fc.property(
				fc.uniqueArray(eligibleRelPathArb, { minLength: 1, maxLength: 6 }),
				delimiterArb,
				(paths, delim) => {
					const cwd = "/workspace/project";
					const text = paths.map((p, idx) => `${idx === 0 ? "" : delim}${p}`).join(" and ");
					const { table } = extendPathAliasTable(emptyPathAliasTable(cwd), [text], { minAliasSaving: 5 });

					const rewrittenOnce = rewriteText(table, text);
					const rewrittenTwice = rewriteText(table, rewrittenOnce);
					expect(rewrittenTwice).toBe(rewrittenOnce);

					const expanded = expandText(table, rewrittenOnce, false);
					expect(expanded).toBe(text);

					const expandedAbs = expandText(table, rewrittenOnce, true);
					for (const entry of table.entries) {
						if (rewrittenOnce.includes(entry.id)) {
							expect(expandedAbs).toContain(`${cwd}/${entry.path}`);
						}
					}
				},
			),
			{ numRuns: 150 },
		);
	});

	it("reserves literal p/ paths, excludes MIME types & git refs, and emits exact legend deltas", () => {
		const literalPPathArb = fc.tuple(segmentArb, segmentArb, fileExtArb).map(([a, b, ext]) => `p/${a}/${b}.${ext}`);
		const nonFileArb = fc.constantFrom(
			"application/vnd.github+json",
			"refs/heads/feature-branch",
			"origin/main...HEAD",
			"storage/id/commands in DESIGN.md",
		);

		fc.assert(
			fc.property(
				fc.uniqueArray(eligibleRelPathArb, { minLength: 1, maxLength: 4 }),
				fc.uniqueArray(literalPPathArb, { minLength: 1, maxLength: 3 }),
				nonFileArb,
				(eligible, literalP, noise) => {
					const cwd = "/workspace/project";
					const rawText = [...eligible, ...literalP, noise].join(" ");
					const { table } = extendPathAliasTable(emptyPathAliasTable(cwd), [rawText], { minAliasSaving: 5 });

					for (const pPath of literalP) {
						expect(table.entries.some((e) => e.path === pPath)).toBe(false);
						expect(table.entries.some((e) => e.id === pPath)).toBe(false);
					}
					expect(table.entries.some((e) => e.path === noise)).toBe(false);

					const rewritten = rewriteText(table, rawText);
					for (const pPath of literalP) {
						expect(rewritten).toContain(pPath);
					}

					const activeIds = collectActiveAliasIds([rewritten]);
					const committed = new Set<string>();
					const delta1 = buildPathAliasLegendDelta(table, activeIds, committed);
					if (delta1) {
						for (const item of delta1.entries) {
							expect(activeIds.has(item.id)).toBe(true);
							committed.add(item.id);
						}
						const delta2 = buildPathAliasLegendDelta(table, activeIds, committed);
						expect(delta2).toBeUndefined();
					}
				},
			),
			{ numRuns: 120 },
		);
	});

	it("uses numbered aliases only after every own suffix clashes and scans nested path fields once in order", () => {
		const path = "long-directory/module-folder/example.ts";
		const { table } = extendPathAliasTable(emptyPathAliasTable("/workspace"), [path], {
			isIdTaken: (id) => ["p/example.ts", "p/module-folder/example.ts", `p/${path}`, `p/2/${path}`].includes(id),
		});
		expect(table.entries).toEqual([{ path, id: `p/3/${path}` }]);
		expect(
			collectUnknownAliasTokensInPathParams(table, {
				path: "p/first.ts",
				nested: { source: [`p/3/${path}`, "p/second.ts", "p/first.ts"], code: "p/ignored.ts" },
				destination: "p/second.ts",
			}),
		).toEqual(["p/first.ts", "p/second.ts"]);
	});

	it("expandParams recursively expands alias tokens in objects and arrays and leaves non-alias strings untouched", () => {
		fc.assert(
			fc.property(eligibleRelPathArb, fc.string({ minLength: 1, maxLength: 20 }), (relPath, note) => {
				const cwd = "/workspace/project";
				const { table } = extendPathAliasTable(emptyPathAliasTable(cwd), [relPath], { minAliasSaving: 1 });
				if (table.entries.length === 0) return;
				const id = table.entries[0]!.id;
				const expanded = expandParams(table, { path: id, nested: [id], untouched: note }, false) as {
					path: string;
					nested: string[];
					untouched: string;
				};
				expect(expanded.path).toBe(relPath);
				expect(expanded.nested[0]).toBe(relPath);
				expect(expanded.untouched).toBe(note);
			}),
			{ numRuns: 80 },
		);
	});
});
