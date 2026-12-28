import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { scanImplementations } from "./implementation-clones.mjs";
import {
	CLONE_EXCLUSIONS,
	CLONE_CROSS_FORMATS,
	CLONE_FORMATS,
	CLONE_LIMITS,
	CLONE_SCANNER_IGNORES,
	CLONE_SOURCE_ROOTS,
	discoverCloneCandidates,
	evaluateImplementationCloneRatchet,
	validateCloneReport,
	validateCoverageSummary,
} from "./production-clone-gate.mjs";
import { JSCPD_REPORT_MAX_AGE_MS, pruneTemporaryJscpdReports } from "./jscpd-report-retention.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
const productionCandidates = discoverCloneCandidates(repositoryRoot);

function scanFixture(context, files, crossFormats) {
	const root = mkdtempSync(join(tmpdir(), "pi-clone-tokenization-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const source = join(root, "source");
	const output = join(root, "report");
	mkdirSync(source);
	for (const [name, content] of Object.entries(files)) writeFileSync(join(source, name), content);
	const args = [
		join(repositoryRoot, "node_modules/jscpd/run-jscpd.js"),
		source,
		"--config",
		join(repositoryRoot, ".jscpd.json"),
		"--output",
		output,
		"--no-colors",
		"--no-tips",
	];
	if (crossFormats) args.push("--cross-formats", CLONE_CROSS_FORMATS);
	const result = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", timeout: 10_000 });
	assert.ifError(result.error);
	assert.equal(result.signal, null);
	const report = JSON.parse(readFileSync(join(output, "jscpd-report.json"), "utf8"));
	assert.equal(result.status, report.duplicates.length > 0 ? 1 : 0, `${result.stdout}${result.stderr}`);
	return report;
}

test("cross-format type erasure never invents clones between unrelated exported declarations", (context) => {
	// jscpd 5.0.16 through 5.1.2 leave orphaned `export` tokens after erasing
	// interfaces. This behavioral gate keeps the latest working release (5.0.15)
	// until an upgrade fixes the tokenizer; scanner sensitivity stays unchanged.
	const files = {};
	for (const label of ["alpha", "omega"]) {
		files[`${label}.ts`] = Array.from({ length: 70 }, (_, index) =>
			`export interface ${label}Shape${index} {\n  ${label}Field${index}: ${index % 2 === 0 ? "string" : "number"};\n}\n`,
		).join("\n");
	}
	const raw = scanFixture(context, files, false);
	assert.equal(raw.statistics.total.sources, 2);
	assert.equal(raw.duplicates.length, 0, "unrelated type declarations are the negative control");
	const cross = scanFixture(context, files, true);
	assert.equal(cross.duplicates.length, 0, "erased exports must not become phantom runtime clones");
});

test("cross-format scans detect real JavaScript and typed TypeScript runtime clones", (context) => {
	const source = `export function compute(items) {
	const result = [];
	for (const item of items) {
		const weight = item * 7 + 3;
		if (weight > 10) {
			result.push(weight);
		} else {
			result.push(weight + 6);
		}
	}
	return result.sort((a, b) => a - b);
}
`;
	const files = {
		"original.js": source,
		"copy.ts": source.replace("items)", "items: number[]): number[]"),
	};
	assert.equal(scanFixture(context, files, false).duplicates.length, 0, "separate format pools cannot match");
	const cross = scanFixture(context, files, true);
	assert.equal(cross.statistics.total.sources, 2);
	assert.equal(cross.duplicates.length, 1);
	assert.ok(cross.duplicates[0].tokens >= CLONE_LIMITS.minTokens);
	assert.ok(cross.duplicates[0].lines >= CLONE_LIMITS.minLines);
});

test("native TypeScript scans retain real type-only clones", (context) => {
	const source = `export interface SharedContract {\n${Array.from({ length: 20 }, (_, index) => `  field${index}: string | number;`).join("\n")}\n}\n`;
	const files = { "original.ts": source, "copy.ts": source };
	const raw = scanFixture(context, files, false);
	assert.equal(raw.statistics.total.sources, 2);
	assert.equal(raw.duplicates.length, 1);
	assert.ok(raw.duplicates[0].tokens >= CLONE_LIMITS.minTokens);
	assert.equal(scanFixture(context, files, true).duplicates.length, 0, "type declarations have no runtime token sequence");
});

test("a native function copied between source and header stays visible", (context) => {
	const body = readFileSync(join(repositoryRoot, "packages/tui/native/node-addon.h"), "utf8");
	const report = scanFixture(context, { "source.c": body, "shared.h": body }, true);
	assert.equal(report.statistics.total.sources, 2);
	assert.ok(report.duplicates.some(({ firstFile, secondFile }) => firstFile.name !== secondFile.name));
});

test("production clone scope covers every owned runtime language without broad exclusions", () => {
	const paths = new Set(productionCandidates.map((candidate) => candidate.path));

	assert.deepEqual(CLONE_SOURCE_ROOTS, [
		"packages/ai/src",
		"packages/ai/scripts",
		"packages/coding-agent/src",
		"packages/coding-agent/scripts",
		"packages/tui/src",
		"packages/tui/native",
		"scripts",
	]);
	assert.ok(paths.has("packages/coding-agent/src/core/agent-session.ts"));
	assert.ok(paths.has("packages/ai/scripts/generate-models.ts"));
	assert.ok(paths.has("packages/coding-agent/scripts/postinstall-python-runtime.mjs"));
	assert.ok(paths.has("packages/tui/native/node-addon.h"));
	assert.ok(paths.has("packages/tui/native/win32/src/win32-console-mode.c"));
	assert.ok(paths.has("packages/tui/native/darwin/src/darwin-modifiers.c"));
	assert.ok(paths.has("packages/coding-agent/src/bundled-resources/runtimes/pi-shell-engine/main.py"));
	assert.ok(paths.has("packages/coding-agent/src/core/export-html/template.css"));
	assert.ok(paths.has("packages/coding-agent/src/core/export-html/template.html"));
	assert.ok(paths.has("scripts/collect-pi-incident.ps1"));
	assert.ok(paths.has("scripts/build-binaries.sh"));
	for (const owner of ["pattern-policy.cjs", "digest-policy.cjs", "definitions.mjs"])
		assert.ok(paths.has(`scripts/dependency-forks/${owner}`), "owned hardening code must remain scanned");
	assert.ok(paths.has("scripts/lib/dependency-fork-builder.mjs"));
	assert.ok(
		productionCandidates.length > 600,
		`expected the production scope to contain more than 600 files, found ${productionCandidates.length}`,
	);

	for (const excludedPath of CLONE_EXCLUSIONS.keys()) {
		assert.equal(paths.has(excludedPath), false, `${excludedPath} must be excluded by exact path`);
	}
});

test("production clone limits retain at least 2x headroom above the largest candidate", () => {
	const largestBytes = Math.max(...productionCandidates.map((candidate) => candidate.bytes));
	const largestLines = Math.max(...productionCandidates.map((candidate) => candidate.lines));

	assert.ok(CLONE_LIMITS.maxBytes >= largestBytes * 2, `${CLONE_LIMITS.maxBytes} bytes does not cover ${largestBytes} with 2x headroom`);
	assert.ok(CLONE_LIMITS.maxLines >= largestLines * 2, `${CLONE_LIMITS.maxLines} lines does not cover ${largestLines} with 2x headroom`);
});

test("candidate discovery includes supported source files and excludes non-production files", (context) => {
	const fixtureRoot = mkdtempSync(join(tmpdir(), "pi-clone-scope-"));
	context.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
	mkdirSync(join(fixtureRoot, "source"), { recursive: true });
	writeFileSync(join(fixtureRoot, "source", "owned.ts"), "export const owned = true;\n");
	writeFileSync(join(fixtureRoot, "source", "owned.d.mts"), "export declare const ownedModule: true;\n");
	writeFileSync(join(fixtureRoot, "source", "owned.cts"), "export const ownedCommonJs = true;\n");
	writeFileSync(join(fixtureRoot, "source", "runtime.py"), "owned = True\n");
	writeFileSync(join(fixtureRoot, "source", "owned.test.ts"), "test-only source\n");
	writeFileSync(join(fixtureRoot, "source", "notes.md"), "not executable source\n");

	const candidates = discoverCloneCandidates(fixtureRoot, {
		exclusions: new Map(),
		sourceRoots: ["source"],
	});

	assert.ok(candidates.every(({ sha256 }) => /^[a-f0-9]{64}$/.test(sha256)));
	writeFileSync(join(fixtureRoot, "source", "owned.ts"), "export const owned = false;\n");
	assert.throws(() => scanImplementations(fixtureRoot, candidates), /Source changed since discovery/);
	assert.deepEqual(
		candidates.map((candidate) => candidate.path),
		["source/owned.cts", "source/owned.d.mts", "source/owned.ts", "source/runtime.py"],
	);
});

test("report validation has a positive control and rejects omissions or clones", () => {
	const cleanReport = {
		duplicates: [],
		statistics: { total: { clones: 0, sources: 3 } },
	};
	assert.doesNotThrow(() => validateCloneReport(cleanReport, 3));
	assert.throws(() => validateCloneReport({}), /missing its duplicates array/);
	assert.throws(() => validateCloneReport(cleanReport, 4), /analyzed 3 of 4 candidate files/);
	assert.throws(
		() =>
			validateCloneReport(
				{
					duplicates: [
						{
							firstFile: { name: "a.ts", start: 1 },
							lines: 5,
							secondFile: { name: "b.ts", start: 1 },
						},
					],
					statistics: { total: { clones: 1, sources: 4 } },
				},
				4,
			),
		/1 production textual clone candidate/,
	);
	assert.equal(
		validateCoverageSummary(
			"Duplications detection: Found 2 exact clones with 10(1%) duplicated lines in 3 (2 formats) files.",
			3,
		),
		3,
	);
	assert.throws(() => validateCoverageSummary("in 2 (2 formats) files.", 3), /analyzed 2 of 3 eligible candidate files/);
	assert.throws(() => validateCoverageSummary("scanner stopped", 3), /did not emit its analyzed-file summary/);
});

test("jscpd configuration and root check keep the zero-clone gate enforceable", () => {
	const config = JSON.parse(readFileSync(join(repositoryRoot, ".jscpd.json"), "utf8"));
	const packageJson = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8"));
	const packageLock = JSON.parse(readFileSync(join(repositoryRoot, "package-lock.json"), "utf8"));
	const runtimePackage = JSON.parse(readFileSync(join(repositoryRoot, "packages/coding-agent/package.json"), "utf8"));
	const scannerVersion = runtimePackage.dependencies.jscpd;

	assert.deepEqual(config, {
		absolute: true,
		format: CLONE_FORMATS,
		ignore: CLONE_SCANNER_IGNORES,
		maxLines: CLONE_LIMITS.maxLines,
		maxSize: "2mb",
		minLines: CLONE_LIMITS.minLines,
		minTokens: CLONE_LIMITS.minTokens,
		mode: "strict",
		reporters: ["json"],
		threshold: 0,
	});
	assert.equal(CLONE_CROSS_FORMATS, "javascript,jsx,typescript,tsx;c,c-header,cpp");
	assert.equal(packageJson.scripts["check:clone-config"], "node --test scripts/check-production-clones.test.mjs");
	assert.equal(packageJson.scripts["check:clones"], "node scripts/check-production-clones.mjs");
	assert.match(scannerVersion, /^5\.\d+\.\d+$/);
	assert.equal(packageJson.devDependencies.jscpd, scannerVersion);
	assert.equal(packageLock.packages[""].devDependencies.jscpd, scannerVersion);
	assert.equal(packageLock.packages["node_modules/jscpd"].version, scannerVersion);
	assert.equal(packageLock.packages["node_modules/jscpd"].optionalDependencies["jscpd-windows-x64-msvc"], scannerVersion);
	assert.deepEqual(packageLock.packages["node_modules/jscpd-windows-x64-msvc"].os, ["win32"]);
	assert.deepEqual(packageLock.packages["node_modules/jscpd-windows-x64-msvc"].cpu, ["x64"]);
	assert.equal(packageJson.scripts.check, "npm run check:static");
	assert.match(
		packageJson.scripts["check:static"],
		/(?:^|&&\s*)node scripts\/check-production-clones\.mjs(?:\s*&&|$)/,
	);
	assert.doesNotMatch(packageJson.scripts["check:static"], /\b(?:node\b[^&]*--test|vitest)\b/);
});

test("temporary jscpd evidence retention removes stale and excess reports without touching active or explicit paths", (context) => {
	assert.equal(JSCPD_REPORT_MAX_AGE_MS, 24 * 60 * 60 * 1000);
	const root = mkdtempSync(join(tmpdir(), "pi-jscpd-retention-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const nowMs = Date.parse("2026-08-20T12:00:00.000Z");
	const createReport = (name, ageMs) => {
		const directory = join(root, name);
		mkdirSync(directory);
		writeFileSync(join(directory, "jscpd-report.json"), "{}\n");
		const modified = new Date(nowMs - ageMs);
		utimesSync(join(directory, "jscpd-report.json"), modified, modified);
		utimesSync(directory, modified, modified);
		return directory;
	};
	const day = 24 * 60 * 60 * 1000;
	const hour = 60 * 60 * 1000;
	const expired = createReport("pi-jscpd-AAAAAA", 2 * day);
	const excess = createReport("pi-jscpd-BBBBBB", 20 * hour);
	const retained = [
		createReport("pi-jscpd-CCCCCC", 16 * hour),
		createReport("pi-jscpd-DDDDDD", 12 * hour),
		createReport("pi-jscpd-EEEEEE", 8 * hour),
	];
	const active = createReport("pi-jscpd-FFFFFF", 10 * 60 * 1000);
	const explicit = createReport("pi-jscpd-GGGGGG", 3 * day);
	const unrelated = createReport("pi-jscpd-not-owned", 30 * day);

	const result = pruneTemporaryJscpdReports({
		root,
		nowMs,
		maxRetained: 3,
		activeGraceMs: 60 * 60 * 1000,
		protectedDirectories: [explicit],
	});

	assert.deepEqual(result.removedDirectories.sort(), [excess, expired].sort());
	for (const directory of [...retained, active, explicit, unrelated]) assert.equal(existsSync(directory), true);
	assert.equal(existsSync(expired), false);
	assert.equal(existsSync(excess), false);
	const checkScript = readFileSync(join(repositoryRoot, "scripts/check-production-clones.mjs"), "utf8");
	assert.match(checkScript, /pruneTemporaryJscpdReports/);
});

test("temporary jscpd evidence retention enforces a total byte budget", (context) => {
	const root = mkdtempSync(join(tmpdir(), "pi-jscpd-retention-bytes-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const nowMs = Date.parse("2026-08-20T12:00:00.000Z");
	const createReport = (name, ageMs) => {
		const directory = join(root, name);
		mkdirSync(directory);
		writeFileSync(join(directory, "jscpd-report.json"), "12345678");
		const modified = new Date(nowMs - ageMs);
		utimesSync(join(directory, "jscpd-report.json"), modified, modified);
		utimesSync(directory, modified, modified);
		return directory;
	};
	const newest = createReport("pi-jscpd-HHHHHH", 2 * 60 * 60 * 1000);
	const older = createReport("pi-jscpd-IIIIII", 3 * 60 * 60 * 1000);

	const result = pruneTemporaryJscpdReports({
		root,
		nowMs,
		maxAgeMs: 7 * 24 * 60 * 60 * 1000,
		maxRetained: 10,
		maxRetainedBytes: 10,
		activeGraceMs: 60 * 60 * 1000,
	});

	assert.equal(existsSync(newest), true);
	assert.equal(existsSync(older), false);
	assert.deepEqual(result.removedDirectories, [older]);
});

test("incremental line decoding has one package-level implementation owner", () => {
	const canonicalPath = join(repositoryRoot, "packages/ai/src/utils/streaming-lines.ts");
	assert.equal(existsSync(canonicalPath), true);
	assert.equal(existsSync(join(repositoryRoot, "packages/coding-agent/src/kernel/utils/streaming-lines.ts")), false);
	assert.equal(existsSync(join(repositoryRoot, "packages/coding-agent/src/utils/streaming-lines.ts")), false);

	const publicApi = readFileSync(join(repositoryRoot, "packages/ai/src/index.ts"), "utf8");
	assert.match(publicApi, /export \* from "\.\/utils\/streaming-lines\.ts"/);
	for (const consumer of [
		"packages/coding-agent/src/kernel/session/session-file-reading.ts",
		"packages/coding-agent/src/core/tools/read.ts",
		"packages/coding-agent/src/core/models/local-runtime.ts",
		"packages/coding-agent/src/modes/rpc/jsonl.ts",
	]) {
		assert.match(
			readFileSync(join(repositoryRoot, consumer), "utf8"),
			/from "@caupulican\/pi-ai(?:\/streaming-lines)?"/,
			consumer,
		);
	}
	assert.match(
		readFileSync(join(repositoryRoot, "packages/coding-agent/src/kernel/proxy.ts"), "utf8"),
		/from "@caupulican\/pi-ai\/streaming-lines"/,
	);
});

test("Google providers share one streaming and payload implementation owner", () => {
	const sharedPath = join(repositoryRoot, "packages/ai/src/providers/google-streaming.ts");
	assert.equal(existsSync(sharedPath), true);

	const shared = readFileSync(sharedPath, "utf8");
	assert.match(shared, /export function streamGoogleGenAi/);
	assert.match(shared, /export function buildGoogleGenerateContentParameters/);
	assert.match(shared, /for await \(const chunk of googleStream\)/);

	const google = readFileSync(join(repositoryRoot, "packages/ai/src/providers/google.ts"), "utf8");
	const vertex = readFileSync(join(repositoryRoot, "packages/ai/src/providers/google-vertex.ts"), "utf8");
	for (const provider of [google, vertex]) {
		assert.match(provider, /from "\.\/google-streaming\.ts"/);
		assert.match(provider, /streamGoogleGenAi\(/);
		assert.doesNotMatch(provider, /for await \(const chunk of googleStream\)/);
		assert.doesNotMatch(provider, /function buildParams\(/);
	}

	assert.match(google, /function createClient\(/);
	assert.match(vertex, /function createClientWithApiKey\(/);
	assert.match(vertex, /function resolveProject\(/);
	assert.match(vertex, /function resolveLocation\(/);
});

test("offline review detects renamed bodies, preserves scope and compares every member", (context) => {
	const root = mkdtempSync(join(tmpdir(), "pi-renamed-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const files = {
		"core.ts": `export function total(input: {value: number}[]) {
			const normalized = input.map(({value: input = 0}) => input * 2);
			if (!normalized.length) throw new Error("No elements");
			return normalized.reduce((a, b) => a + b, 0);
		}`,
		"ui.js": `const summarize = (values) => {
			const scaled = values.map(({value: n = 0}) => n * 2);
			if (!scaled.length) throw new Error("Empty collection");
			return scaled.reduce((subtotal, next) => subtotal + next, 0);
		}`,
		"host.cts": `class Host { compute(list: {value: number}[]) {
			const items = list.map(({value: item = 0}) => item * 2);
			if (!items.length) throw new Error("No items here");
			return items.reduce((prior, current) => prior + current, 0);
		} }`,
	};
	files["opposite.js"] = files["ui.js"].replace("!scaled.length", "scaled.length");
	for (const [path, code] of Object.entries(files)) writeFileSync(join(root, path), code);
	const candidates = Object.keys(files).map(path => ({path}));
	const {report, additionalPairs, locate} = scanImplementations(root, candidates, {retainSource: true});
	const group = report.findings.find(f => f.kind === "implementation" && f.sites.some(s => s.name === "total"));
	assert.deepEqual(group.sites.map(s => s.name), ["total", "summarize", "compute"]);
	assert.equal(additionalPairs.length, 3);
	assert.equal(JSON.stringify(report).includes("Empty collection"), false);
	assert.throws(() => locate("ui.js", "changed"), /Source changed/);
});

test("a repeated workflow survives aliases and different control flow across layers", (context) => {
	const root = mkdtempSync(join(tmpdir(), "pi-workflow-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const files = {
		"store.mjs": 'import { commit as finish } from "./api.js"; export function save(x) { validate(x); finish(x); publish(x); }',
		"panel.tsx": `class Panel { async submit(value: unknown) {
			/* ${"padding".repeat(700)} */
			if (!this.validate(value)) return;
			await this.commit(value);
			return this.publish(value);
		} }`,
		"form.ts": 'function persist(x: unknown) { (validate as Function)(x); bus["commit"](x); publish!(x); }',
		"dynamic.js": 'function dynamic(x, commit) { validate(x); bus[commit](x); publish(x); }',
		"reversed.js": 'function reversed(x) { publish(x); commit(x); validate(x); }',
		"adapter.js": 'const delegate = x => save(x);',
		"fake.ts": 'const text = "validate(x); commit(x); publish(x);";',
		"other.py": 'def unrelated(): pass',
	};
	for (const [path, code] of Object.entries(files)) writeFileSync(join(root, path), code);
	const candidates = Object.keys(files).map(path => ({path}));
	const {report, additionalPairs} = scanImplementations(root, candidates, {retainSource: true});
	assert.equal(report.parsed, 7);
	assert.ok(report.findings.every(f => f.sites.every(s => s.name !== "reversed")));
	assert.deepEqual(report.textualOnly, ["other.py"]);
	const workflow = report.findings.find(f => f.kind === "workflow");
	assert.deepEqual(workflow.sequences, [["validate", "commit", "publish"]]);
	assert.deepEqual(workflow.sites.map(s => s.name), ["save", "submit", "persist"]);
	assert.equal(additionalPairs[0].candidate.code.endsWith("}"), true);
	assert.ok(additionalPairs[0].candidate.code.length > 4000);
	writeFileSync(join(root, "fake.ts"), "function broken(");
	assert.throws(() => scanImplementations(root, candidates), /Cannot analyze fake.ts/);
});

test("review recognizes short composite keys across expression and statement forms", (context) => {
	const root = mkdtempSync(join(tmpdir(), "pi-key-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const files = {
		"router.ts": 'function modelKey(model: Model) { return `${model.provider}/${model.id}`; }',
		"menu.js": 'const value = row => `${row.provider}/${row.id}`;',
		"worker.ts": 'class Worker { key(item: Model) { return `${item.provider}/${item.id}` as const; } }',
		"cache.js": 'const scoped = x => `${x.provider}:${x.id}`;',
		"inverted.js": 'const inverted = x => `${x.id}/${x.provider}`;',
	};
	for (const [path, code] of Object.entries(files)) writeFileSync(join(root, path), code);
	const { report } = scanImplementations(root, Object.keys(files).map(path => ({ path })));
	assert.deepEqual(report.findings.map(group => group.sites.map(site => site.name)), [["modelKey", "value", "key"]]);
});

test("qualified steps keep one receiver across guards, writes, and shadowed names", (context) => {
	const root = mkdtempSync(join(tmpdir(), "pi-receiver-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, "owners.ts"), `
		function inline(x) { return new Date(Date.parse(x)).toISOString(); }
		function checked(s) { const t = Date.parse(s); if (!Number.isFinite(t)) return; const d = new Date(t); return d.toISOString(); }
		function shadow(Date, x) { Date.parse(x); return new Date(x).toISOString(); }
		function first(x) { const a = new Date(x); a.getTime(); a.toISOString(); }
		function second(y) { const b = new Date(y); if (b.getTime()) return b.toISOString(); }
		function split(x,y) { const a = new Date(x); const b = new Date(y); a.getTime(); b.toISOString(); }
		function nested(x,y) { let a = new Date(x); const later = () => { a = y; }; a.getTime(); a.toISOString(); }
		function destructure(x,y) { let a = new Date(x); ({ a } = y); a.getTime(); a.toISOString(); }
		function loop(x,y) { let a = new Date(x); for (a of y) { a.getTime(); a.toISOString(); } }
		function replaced(x,y) { let a = new Date(x); a = y; a.getTime(); a.toISOString(); }
	`);
	const { report } = scanImplementations(root, [{ path: "owners.ts" }]);
	const owners = steps => report.findings.find(f => f.sequences.some(s => s.join("/") === steps))?.sites.map(s => s.name);
	assert.deepEqual(owners("Date.parse/new Date/Date#toISOString"), ["inline", "checked"]);
	assert.deepEqual(owners("new Date/Date#getTime/Date#toISOString"), ["first", "second", "nested"]);
});

test("overlapping families retain their evidence while each pair counts once", (context) => {
	const root = mkdtempSync(join(tmpdir(), "pi-pairs-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, "overlap.js"), `
		function one() { validate(); commit(); publish(); close(); }
		function two() { validate(); commit(); publish(); close(); }
		function three() { validate(); commit(); publish(); }
	`);
	const { report, additionalPairs } = scanImplementations(root, [{ path: "overlap.js" }], { retainSource: true });
	assert.equal(report.findings.length, 2);
	assert.deepEqual(additionalPairs.map(p => [p.unit.name, p.candidate.name]).sort(), [["one","three"], ["one","two"], ["two","three"]]);
});

test("repeated factory payloads retain each exit and cross-layer aliases without inflating the function index", (context) => {
	const root = mkdtempSync(join(tmpdir(), "pi-factory-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const branch = `import { deliver as send } from "./api.js";
		function finish(mode, id, revision, proof, items) {
			if (mode === 1) return send({id, revision, proof, items, role: "first"});
			if (mode === 2) return send({revision, id, items, proof, refs: [mode]});
			if (mode === 3) return send({id, revision, proof, items, refs: []});
			if (mode === 4) return send({id, revision, proof, items, flags: {mode}});
			if (mode === 5) return send({id, revision, proof, items, message: "different wording"});
			return send({id, revision, proof, items});
		}
		function shadow(send, id, revision, proof, items) { return send({id, revision, proof, items}); }
		function dynamic(id, revision, proof, items, other) {
			send({id, revision, proof, items, ...other});
			send({id, revision, proof, items, [other]: false});
			send({id, revision, proof, other});
		}`;
	writeFileSync(join(root, "branch.js"), branch);
	writeFileSync(join(root, "adapter.js"), `import { deliver } from "./api.js";
		export const adapt = (a,b,c,d) => deliver({proof: c, revision: b, items: d, id: a});`);
	const { report, additionalPairs, locate } = scanImplementations(root, [{path:"branch.js"},{path:"adapter.js"}], {retainSource:true});
	const match = report.findings.find(f => f.sequences.some(s => s[0] === "call deliver"));
	assert.equal(match.crossFile, true);
	assert.deepEqual(match.sites.map(s => s.name), ["adapt", ...Array(6).fill("finish")]);
	assert.equal(new Set(match.sites.map(s => s.path + ":" + s.line)).size, 7);
	assert.equal(report.units, 4);
	assert.equal(locate("branch.js", branch).length, 3);
	assert.equal(additionalPairs.length, 21);
	assert.ok(additionalPairs.some(({candidate}) => candidate.code.includes("different wording")));
	assert.equal(JSON.stringify(report).includes("different wording"), false);
});

test("module record copies survive renaming and type wrappers without changing the function index", (context) => {
	const root = mkdtempSync(join(tmpdir(), "pi-records-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const record = `{ name: "lookup", description: "Look up a place",
		parameters: { city: { type: "string", description: "City name", required: true } } }`;
	const copy = record.replace("Look up a place", "Find a location");
	const list = JSON.stringify(Array.from({ length: 32 }, (_, i) => i));
	const core = `export const tools: Tool[] = [${record}], schema = ${record};
		const numbers = ${list}, small = { a: 1 };
		function local() { const embedded = [${record}]; return embedded; }`;
	const ui = `const defaults = [${copy}] as const satisfies readonly Tool[];
		const fallback = ${copy} as const, values = ${list}, tiny = { a: 1 };
		const different = [${copy.replace("required: true", "required: false")}];
		let mutable = [${copy}];`;
	writeFileSync(join(root, "core.ts"), core);
	writeFileSync(join(root, "ui.ts"), ui);
	const { report, additionalPairs, locate } = scanImplementations(
		root, [{ path: "core.ts" }, { path: "ui.ts" }], { retainSource: true },
	);
	assert.deepEqual(report.findings.map(f => f.sites.map(s => s.name)), [["tools", "defaults"], ["schema", "fallback"]]);
	assert.equal(report.units, 1);
	assert.deepEqual(locate("core.ts", core).map(s => s.name), ["local"]);
	assert.equal(additionalPairs.length, 2);
	assert.ok(additionalPairs.every(pair => pair.candidate.code.includes("Find a location")));
	assert.doesNotMatch(JSON.stringify(report), /Look up a place|Find a location|City name/);
});

test("one compound rule survives reversed polarity and order without mixing bindings or exposing literals", (context) => {
	const root = mkdtempSync(join(tmpdir(), "pi-rules-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, "a.ts"), [
		'function inside(x) { return x !== "sentinel" && !x.startsWith(`..${sep}`) && !isAbsolute(x); }',
		'function split(x,y) { return x !== "sentinel" && !x.startsWith(`..${sep}`) && !isAbsolute(y); }',
		'function shadow(x) { return x === "sentinel" || x.startsWith(`..${sep}`) || list.some(x => isAbsolute(x)); }',
		'function other(x) { return x === "other" || isAbsolute(x) || x.startsWith(`..${sep}`); }',
		'function label(x) { return !x.startsWith("double-dot") && !isAbsolute(x); }',
		'function repeated(x) { return x === "sentinel" || x.startsWith("x") || x.startsWith("y"); }',
	].join("\n"));
	writeFileSync(join(root, "b.js"), 'const outside = y => api.isAbsolute(y) || "sentinel" === y || y.startsWith(`..${api.sep}`); const rejected = z => isAbsolute(z) || z.startsWith("double-dot");');
	const { report } = scanImplementations(root, [{path:"a.ts"}, {path:"b.js"}]);
	const matches = report.findings.filter(f => f.sequences.some(s => s[0] === "compound guard"));
	assert.deepEqual(matches.map(f => f.sites.map(s => s.name)), [["inside", "outside"], ["label", "rejected"]]);
	assert.doesNotMatch(JSON.stringify(report), /sentinel|double-dot/);
});

test("short object guards group renamed and reordered checks on one binding and distinguish arrays", (context) => {
	const root = mkdtempSync(join(tmpdir(), "pi-object-guards-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, "a.ts"), [
		'function record(x: unknown) { return x !== null && typeof x === "object" && !Array.isArray(x); }',
		'function object(x: unknown) { return typeof x === "object" && x !== null; }',
		'function split(x,y) { return x !== null && typeof y === "object"; }',
	].join("\n"));
	writeFileSync(join(root, "b.js"), [
		'function entry(y) { if (!Boolean(y) || Array.isArray(y) || "object" !== typeof y) return; use(y); }',
		'const field = z => !!z && typeof z === "object";',
	].join("\n"));
	const { report } = scanImplementations(root, [{path:"a.ts"}, {path:"b.js"}]);
	const matches = report.findings.filter(f => f.sequences.some(s => s[0] === "object guard"));
	assert.deepEqual(matches.map(f => f.sites.map(s => s.name)), [["record", "entry"], ["object", "field"]]);
});

test("repeated branch exits retain independent ranges and module work leaves the function index intact", (context) => {
	const root = mkdtempSync(join(tmpdir(), "pi-workflow-regions-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const source = [
		"function route(primary) {",
		"  if (primary) { claim(primary); persist(primary); return announce(primary); }",
		"  else { claim(fallback); persist(fallback); return announce(fallback); }",
		"}",
		"class Boot { static { lookup(); resolveConfig(); boot(); } }",
		"class Setup { static source = lookup(); static config = resolveConfig(); static ready = boot(); }",
		"class Instance { field = lookup(); config = resolveConfig(); ready = boot(); }",
	].join("\n");
	writeFileSync(join(root, "logic.ts"), source);
	writeFileSync(join(root, "run.mjs"), "lookup(); resolveConfig(); boot();");
	const { report, additionalPairs, locate } = scanImplementations(root, [{path:"logic.ts"}, {path:"run.mjs"}], { retainSource: true });
	assert.equal(report.units, 1);
	assert.equal(locate("logic.ts", source).length, 1);
	const branches = report.findings.find(f => f.sequences.some(sequence => sequence[0] === "branch"));
	assert.deepEqual(branches.sites.map(site => site.line), [2, 3]);
	assert.ok(additionalPairs.some(({unit, candidate}) => unit.code.includes("claim(primary)") && candidate.code.includes("claim(fallback)")));
	assert.ok(report.findings.some(f => f.sites.map(site => site.name).join() === "<static>,<static>,<instance>,<module>"));
});

test("module, functions and their class initializers own distinct calls even with overlapping spans", (context) => {
	const root = mkdtempSync(join(tmpdir(), "pi-workflow-owners-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const calls = "openStore(); restoreState(); launch();";
	writeFileSync(join(root, "boot.js"), [
		"openStore();",
		`function first() { ${calls} class A { static { ${calls} } } }`,
		`function second() { class B { static { ${calls} } } }`,
		"restoreState(); launch();",
	].join("\n"));
	const { report } = scanImplementations(root, [{ path: "boot.js" }]);
	const flow = report.findings.find(f => f.sequences.some(s => s.join() === "openStore,restoreState,launch"));
	assert.deepEqual(flow.sites.map(s => s.name), ["<module>", "first", "<static>", "<static>"]);
});

test("rank formulas match when only the length factor moves, preserving noncommutative operations", (context) => {
	const root = mkdtempSync(join(tmpdir(), "pi-rank-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, "stats.ts"), [
		"function rank(list, q) { if (!list.length) return NaN; const sorted = [...list].sort((a,b) => a-b); return sorted[Math.floor(q * sorted.length)]; }",
		"function percentile(samples, p) { if (!samples.length) return NaN; const values = [...samples].sort((x,y) => x-y); return values[Math.floor(values.length * p)]; }",
		"function divisor(list, q) { if (!list.length) return NaN; const sorted = [...list].sort((a,b) => a-b); return sorted[Math.floor(q / sorted.length)]; }",
	].join("\n"));
	const { report } = scanImplementations(root, [{path:"stats.ts"}]);
	assert.deepEqual(report.findings.filter(f => f.kind === "implementation").map(f => f.sites.map(s => s.name)), [["rank","percentile"]]);
});

test("short type-dependent projections preserve the constructor and fallback", (context) => {
	const root = mkdtempSync(join(tmpdir(), "pi-conditional-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, "cause.ts"), [
		"const brief = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);",
		"function label(err) { return err instanceof Error ? err.message : String(err); }",
		"const other = err => err instanceof TypeError ? err.message : String(err);",
		"const custom = err => err instanceof Error ? err.message : describe(err);",
	].join("\n"));
	const { report } = scanImplementations(root, [{ path: "cause.ts" }]);
	assert.deepEqual(report.findings.map(f => f.sites.map(s => s.name)), [["brief", "label"]]);
});

test("evaluateImplementationCloneRatchet ignores workflow findings, fails on growth, and shrinks downward only", () => {
	const findings = [
		{ kind: "implementation", crossFile: true, sites: [{ path: "a.ts" }, { path: "b.ts" }] },
		{ kind: "implementation", crossFile: false, sites: [{ path: "a.ts" }, { path: "a.ts" }, { path: "a.ts" }] },
		{ kind: "workflow", crossFile: true, sites: [{ path: "c.ts" }, { path: "d.ts" }] },
	];
	const exact = evaluateImplementationCloneRatchet(findings, {
		maxImplementationFamilies: 2,
		maxCrossFileImplementationFamilies: 1,
		maxImplementationSites: 5,
	});
	assert.equal(exact.families, 2);
	assert.equal(exact.crossFileFamilies, 1);
	assert.equal(exact.sites, 5);
	assert.deepEqual(exact.failures, []);
	assert.deepEqual(exact.shrunk, []);

	const grown = evaluateImplementationCloneRatchet(findings, {
		maxImplementationFamilies: 1,
		maxCrossFileImplementationFamilies: 0,
		maxImplementationSites: 4,
	});
	assert.equal(grown.failures.length, 3);
	assert.deepEqual(grown.nextRatchet, {
		maxImplementationFamilies: 1,
		maxCrossFileImplementationFamilies: 0,
		maxImplementationSites: 4,
	});

	const shrunk = evaluateImplementationCloneRatchet(findings, {
		maxImplementationFamilies: 4,
		maxCrossFileImplementationFamilies: 3,
		maxImplementationSites: 9,
	});
	assert.deepEqual(shrunk.failures, []);
	assert.equal(shrunk.shrunk.length, 3);
	assert.deepEqual(shrunk.nextRatchet, {
		maxImplementationFamilies: 2,
		maxCrossFileImplementationFamilies: 1,
		maxImplementationSites: 5,
	});
});

test("implementation clone ratchet file and check script keep the structural ceiling enforceable", () => {
	const ratchet = JSON.parse(readFileSync(join(repositoryRoot, "scripts/implementation-clone-ratchet.json"), "utf8"));
	for (const key of ["maxImplementationFamilies", "maxCrossFileImplementationFamilies", "maxImplementationSites"]) {
		assert.equal(Number.isInteger(ratchet[key]) && ratchet[key] >= 0, true, `${key} must be a non-negative integer`);
	}
	assert.ok(ratchet.maxCrossFileImplementationFamilies <= ratchet.maxImplementationFamilies);
	const checkScript = readFileSync(join(repositoryRoot, "scripts/check-production-clones.mjs"), "utf8");
	assert.match(checkScript, /evaluateImplementationCloneRatchet/);
	assert.match(checkScript, /implementation-clone-ratchet\.json/);
});
