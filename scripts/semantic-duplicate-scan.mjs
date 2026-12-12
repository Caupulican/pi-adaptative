#!/usr/bin/env node
/**
 * Semantic duplicate scan: System One review of ranked and structural JS/TS candidates.
 * The System One counterpart of the jscpd clone gate: it finds logic that does the same job written differently,
 * which token-level clone detection cannot see. Needs a TypeSafe key (TYPESAFE_API_KEY or
 * ~/.config/typesafe/.env) and network, so it is a report, not part of `npm run check`.
 *
 * usage: node --conditions=pi-source scripts/semantic-duplicate-scan.mjs [--out <report.md>]
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	SYSTEM_ONE_SCAN_CONCURRENCY,
	SemanticUnitIndex,
	scanSemanticDuplicates,
} from "../packages/coding-agent/src/core/system-one/code-duplicates.ts";
import { scanImplementations } from "./implementation-clones.mjs";
import { discoverCloneCandidates } from "./production-clone-gate.mjs";
import { SYSTEM_ONE_LIVE_MODEL, liveSystemOneController, repositoryRoot } from "./system-one-live.mjs";

const outIndex = process.argv.indexOf("--out");
const out = outIndex > 0 ? resolve(process.argv[outIndex + 1]) : undefined;
const started = Date.now();
const candidates = discoverCloneCandidates(repositoryRoot);
const analysis = scanImplementations(repositoryRoot, candidates, { retainSource: true });
const index = new SemanticUnitIndex(repositoryRoot, "**/*", async () => analysis.paths, analysis.locate);
await index.refresh();
if (index.allUnits().length !== analysis.report.units)
	throw new Error("Incomplete semantic index. Recheck the source manifest.");
const controller = liveSystemOneController("semantic-duplicate-scan");
const scan = await scanSemanticDuplicates({ index, controller, additionalPairs: analysis.additionalPairs });
const seconds = ((Date.now() - started) / 1000).toFixed(1);
const where = (unit) => `${unit.path}:${unit.line}:${unit.column} ${unit.name}`;
const section = (band, title) => [
	"",
	`## ${title}`,
	...scan.verdicts
		.filter((v) => v.band === band)
		.map(
			(v) =>
				`- ${Number.isFinite(v.probability) ? v.probability.toFixed(2) : "unjudged"} ${where(v.unit)} <-> ${where(v.candidate)}`,
		),
];
const counts = (band) => scan.verdicts.filter((v) => v.band === band).length;
const report = [
	"# Semantic duplicate scan",
	"",
	`${analysis.report.parsed} JS/TS files, ${scan.units} units, ${scan.pairs} candidate pairs for ${SYSTEM_ONE_LIVE_MODEL} in ${scan.requests} requests (${SYSTEM_ONE_SCAN_CONCURRENCY} concurrent), ${seconds} s; failed requests: ${scan.failedRequests}.`,
	`Same job (hard_pass): ${counts("hard_pass")}. Provisional (soft_pass): ${counts("soft_pass")}. Unsettled: ${counts("ambiguous")}. Missing: ${counts("missing")}. Oversized: ${counts("oversized")}.`,
	...section("hard_pass", "Same job, written differently"),
	...section("soft_pass", "Provisional"),
	...section("ambiguous", "Unsettled"),
	...section("missing", "Missing judgments"),
	...section("oversized", "Complete pair exceeds the request budget"),
].join("\n");
if (out) writeFileSync(out, `${report}\n`);
console.log(out ? report.split("\n").slice(0, 4).join("\n") : report);
// A clean judgment requires a decisive negative for every proposed pair.
process.exitCode = scan.failedRequests || counts("hard_fail") !== scan.pairs ? 1 : 0;
