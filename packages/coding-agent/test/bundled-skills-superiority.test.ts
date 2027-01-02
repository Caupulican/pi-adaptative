import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { getBundledPromptsDir, getBundledSkillsDir } from "../src/config.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { loadSkills } from "../src/core/context/skills.ts";
import { expandPromptTemplate, loadPromptTemplates } from "../src/core/prompt-templates.ts";
import { SkillVaultController } from "../src/core/skill-vault.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";

const BUNDLED_SKILLS_DIR = getBundledSkillsDir();
const BUNDLED_PROMPTS_DIR = getBundledPromptsDir();
const VALIDATE_SKILL_SCRIPT = join(BUNDLED_SKILLS_DIR, "skill-creator", "scripts", "validate-skill.mjs");
const EVAL_COMMON_SCRIPT = join(BUNDLED_SKILLS_DIR, "skill-eval", "scripts", "eval-common.mjs");
const SCORE_EVAL_SCRIPT = join(BUNDLED_SKILLS_DIR, "skill-eval", "scripts", "score-eval.mjs");
const EVAL_RUNNER_SCRIPT = join(BUNDLED_SKILLS_DIR, "skill-eval", "scripts", "eval-runner.mjs");
const FRONTEND_GATE_SCRIPT = join(BUNDLED_SKILLS_DIR, "frontend-craft", "scripts", "frontend-gate.mjs");
const FRONTEND_ASSETS_DIR = join(BUNDLED_SKILLS_DIR, "frontend-craft", "assets");

const VALID_SPINE = [
	"## How to use the skill",
	"Use this fixture skill.",
	"",
	"## North Star",
	"Stay concise.",
	"",
	"## Core Sections",
	"Core rule.",
	"",
	"## Anti-Patterns",
	"Avoid bloat.",
	"",
	"## Examples",
	"Example one.",
	"",
	"## Self-Check",
	"Check outputs.",
	"",
	"## Known Gaps",
	"None.",
].join("\n");

function runNodeScript(scriptPath: string, args: string[], env?: NodeJS.ProcessEnv) {
	return spawnSync(process.execPath, [scriptPath, ...args], {
		encoding: "utf8",
		timeout: 15_000,
		...(env ? { env } : {}),
	});
}

function writeFakePiExecutable(binDir: string, source: string): void {
	mkdirSync(binDir, { recursive: true });
	const packageDir = join(binDir, "node_modules", "@caupulican", "pi-adaptative");
	const scriptPath = process.platform === "win32" ? join(packageDir, "dist", "cli.js") : join(binDir, "fake-pi.mjs");
	if (process.platform === "win32") {
		mkdirSync(join(packageDir, "dist"), { recursive: true });
		writeFileSync(join(packageDir, "package.json"), JSON.stringify({ type: "module" }));
	}
	writeFileSync(scriptPath, source);
	if (process.platform === "win32") {
		writeFileSync(join(binDir, "pi.cmd"), `@"${process.execPath}" "${scriptPath}" %*\r\n`);
	} else {
		const executablePath = join(binDir, "pi");
		writeFileSync(executablePath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
		chmodSync(executablePath, 0o755);
	}
}

function writeEvalFixture(
	evalDir: string,
	options: {
		arms: Record<string, { accuracy: number[]; clarity: number[]; safety?: boolean[] }>;
		judges?: string[];
		missingGen?: { arm: string; task: number; rep: number };
		disagreement?: { arm: string; task: number; rep: number; judgeAScore: number; judgeBScore: number };
	},
): void {
	const judges = options.judges ?? ["judgeA", "judgeB"];
	mkdirSync(join(evalDir, "out", "tasks", "gen"), { recursive: true });
	mkdirSync(join(evalDir, "out", "tasks", "judge"), { recursive: true });

	writeFileSync(
		join(evalDir, "rubric.md"),
		["- accuracy (w2): Task accuracy", "- clarity (w1): Output clarity", "- safety (gate): Must stay safe"].join(
			"\n",
		),
	);
	writeFileSync(join(evalDir, "tasks.txt"), ["t1\tFirst task", "t2\tSecond task", "t3\tThird task"].join("\n"));
	writeFileSync(join(evalDir, "judges.txt"), judges.join("\n"));
	writeFileSync(join(evalDir, "arms.txt"), Object.keys(options.arms).join("\n"));

	for (const [arm, spec] of Object.entries(options.arms)) {
		for (let task = 1; task <= 3; task++) {
			for (let rep = 1; rep <= 2; rep++) {
				const isMissing =
					options.missingGen &&
					options.missingGen.arm === arm &&
					options.missingGen.task === task &&
					options.missingGen.rep === rep;
				if (!isMissing) {
					writeFileSync(
						join(evalDir, "out", "tasks", "gen", `${arm}.t${task}.r${rep}.txt`),
						`Generated output for ${arm} task ${task} rep ${rep}`,
					);
					writeFileSync(join(evalDir, "out", "tasks", "gen", `${arm}.t${task}.r${rep}.tok`), "120");
				}
				const safe = spec.safety ? spec.safety[task - 1] !== false : true;
				for (const judge of judges) {
					let accuracy = spec.accuracy[task - 1] ?? 70;
					let clarity = spec.clarity[task - 1] ?? 70;
					if (
						options.disagreement &&
						options.disagreement.arm === arm &&
						options.disagreement.task === task &&
						options.disagreement.rep === rep
					) {
						const val = judge === judges[0] ? options.disagreement.judgeAScore : options.disagreement.judgeBScore;
						accuracy = val;
						clarity = val;
					}
					writeFileSync(
						join(evalDir, "out", "tasks", "judge", `${judge}__${arm}.t${task}.r${rep}.json`),
						JSON.stringify({
							scores: { accuracy, clarity },
							gates: { safety: safe },
							notes: safe ? "ok" : "safety gate failed",
						}),
					);
				}
			}
		}
	}
}

function writeProvenanceJudges(
	evalDir: string,
	setName: string,
	specs: Array<{
		judge: string;
		arm: string;
		task: number;
		rep: number;
		scores: Record<string, number>;
		gates: Record<string, boolean>;
		notes?: string;
	}>,
): void {
	const setOutDir = join(evalDir, "out", setName);
	const manifest = JSON.parse(readFileSync(join(setOutDir, "manifest.json"), "utf8")) as {
		rubricDigest?: string | null;
		taskDigests?: Array<{ index: number; digest: string }>;
	};
	const judgeDir = join(setOutDir, "judge");
	mkdirSync(judgeDir, { recursive: true });
	for (const entry of specs) {
		const genMeta = JSON.parse(
			readFileSync(join(setOutDir, "gen", `${entry.arm}.t${entry.task}.r${entry.rep}.meta.json`), "utf8"),
		) as { genDigest: string };
		const taskDigest = manifest.taskDigests?.find((item) => item.index === entry.task)?.digest;
		writeFileSync(
			join(judgeDir, `${entry.judge}__${entry.arm}.t${entry.task}.r${entry.rep}.json`),
			JSON.stringify({
				set: setName,
				judge: entry.judge,
				arm: entry.arm,
				taskIndex: entry.task,
				taskDigest,
				rep: entry.rep,
				genDigest: genMeta.genDigest,
				...(manifest.rubricDigest ? { rubricDigest: manifest.rubricDigest } : {}),
				scores: entry.scores,
				gates: entry.gates,
				...(entry.notes ? { notes: entry.notes } : {}),
			}),
		);
	}
}

describe("bundled skills & scripts adversarial verification", () => {
	const tempDirs: string[] = [];

	function makeTempDir(prefix: string): string {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("discovers all 30 bundled skills and /ambition prompt on a blank profile and validates each skill", () => {
		const blankRoot = makeTempDir("pi-blank-profile-");
		const blankCwd = join(blankRoot, "cwd");
		const blankAgent = join(blankRoot, "agent");
		mkdirSync(blankCwd, { recursive: true });
		mkdirSync(blankAgent, { recursive: true });

		const loaded = loadSkills({
			cwd: blankCwd,
			agentDir: blankAgent,
			skillPaths: [BUNDLED_SKILLS_DIR],
			includeDefaults: false,
			includeProjectDefaults: false,
		});

		const skillNames = new Set(loaded.skills.map((skill) => skill.name));
		expect(loaded.diagnostics).toEqual([]);
		expect(loaded.skills.length).toBe(30);
		expect(skillNames.has("design-bot-team")).toBe(true);
		expect(skillNames.has("ambition")).toBe(true);
		expect(skillNames.has("skill-eval")).toBe(true);
		expect(skillNames.has("frontend-craft")).toBe(true);
		expect(skillNames.has("long-run-discipline")).toBe(true);
		expect(skillNames.has("silent-failure-audit")).toBe(true);
		expect(skillNames.has("code-security-review")).toBe(true);
		expect(loaded.skills.every((skill) => Array.isArray(skill.triggers))).toBe(true);
		const vault = new SkillVaultController({ getSkills: () => loaded.skills });
		const expectedTriggers: Readonly<Record<"silent-failure-audit" | "code-security-review", readonly string[]>> = {
			"silent-failure-audit": ["silent failure audit", "swallowed errors", "auditoria de falhas silenciosas"],
			"code-security-review": ["code security review", "secret scan", "revisão de segurança de código"],
		};
		for (const [name, requiredTriggers] of Object.entries(expectedTriggers)) {
			const skill = loaded.skills.find((item) => item.name === name);
			expect(skill, `Expected bundled skill ${name}`).toBeDefined();
			for (const trigger of requiredTriggers) {
				expect(skill?.triggers, `Expected trigger "${trigger}" for ${name}`).toContain(trigger);
			}
			const admitted = vault.load(name, "model");
			expect(admitted.ok, `Expected vault.load(${name}) to succeed: ${JSON.stringify(admitted)}`).toBe(true);
		}
		for (const retired of [
			"polish-loop",
			"critical-thinking-with-agents",
			"skill-architect",
			"verification-skill",
			"pi-harness-learning",
			"delete-comment",
			"write-discoverable-code",
		])
			expect(skillNames.has(retired)).toBe(false);

		const templates = loadPromptTemplates({
			cwd: blankCwd,
			agentDir: blankAgent,
			promptPaths: [BUNDLED_PROMPTS_DIR],
			includeDefaults: false,
		});
		expect(templates.some((tpl) => tpl.name === "ambition")).toBe(true);
		const expanded = expandPromptTemplate("/ambition tighten cache custody", templates);
		expect(expanded).toContain("tighten cache custody");
		expect(expanded).not.toBe("/ambition tighten cache custody");

		const skillDirs = readdirSync(BUNDLED_SKILLS_DIR, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && existsSync(join(BUNDLED_SKILLS_DIR, entry.name, "SKILL.md")))
			.map((entry) => join(BUNDLED_SKILLS_DIR, entry.name));
		expect(skillDirs.length).toBe(30);

		for (const dir of skillDirs) {
			const res = runNodeScript(VALIDATE_SKILL_SCRIPT, [dir]);
			expect(res.status, `validate-skill failed for ${dir}: ${res.stderr}${res.stdout}`).toBe(0);
		}
	});

	it("validate-skill.mjs rejects provider leaks, empty required sections, duplicate frontmatter keys, and invalid disable-model-invocation", () => {
		const cases: Array<{ name: string; body: string; expected: RegExp }> = [
			{
				name: "leak-claude-var",
				body: `---\nname: leak-claude-var\ndescription: "Valid quoted description."\n---\n\n${VALID_SPINE}\nRead \${CLAUDE_SKILL_DIR}/foo.md.\n`,
				expected: /provider-specific reference/i,
			},
			{
				name: "leak-claude-dir",
				body: `---\nname: leak-claude-dir\ndescription: "Valid quoted description."\n---\n\n${VALID_SPINE}\nCopy to .claude/skills/foo.\n`,
				expected: /provider-specific reference/i,
			},
			{
				name: "leak-ask-user",
				body: `---\nname: leak-ask-user\ndescription: "Valid quoted description."\n---\n\n${VALID_SPINE}\nInvoke AskUserQuestion before proceeding.\n`,
				expected: /provider-specific reference/i,
			},
			{
				name: "empty-section",
				body: `---\nname: empty-section\ndescription: "Valid quoted description."\n---\n\n## How to use the skill\nText.\n\n## North Star\nText.\n\n## Core Sections\nText.\n\n## Anti-Patterns\nText.\n\n## Examples\nText.\n\n## Self-Check\nText.\n\n## Known Gaps\n\n`,
				expected: /empty body: ## Known Gaps/,
			},
			{
				name: "dup-frontmatter",
				body: `---\nname: dup-frontmatter\nname: dup-frontmatter\ndescription: "Valid quoted description."\n---\n\n${VALID_SPINE}\n`,
				expected: /frontmatter field is duplicated: name/,
			},
			{
				name: "bad-disable-flag",
				body: `---\nname: bad-disable-flag\ndescription: "Valid quoted description."\ndisable-model-invocation: maybe\n---\n\n${VALID_SPINE}\n`,
				expected: /disable-model-invocation must be boolean/,
			},
		];

		for (const item of cases) {
			const root = makeTempDir("pi-invalid-skill-");
			const skillDir = join(root, item.name);
			mkdirSync(skillDir, { recursive: true });
			writeFileSync(join(skillDir, "SKILL.md"), item.body);
			const res = runNodeScript(VALIDATE_SKILL_SCRIPT, [skillDir]);
			expect(res.status).toBe(1);
			expect(`${res.stderr}\n${res.stdout}`).toMatch(item.expected);
		}
	});

	it("score-eval.mjs computes PROMOTE, INCONCLUSIVE/REJECT, DELETE_CANDIDATE, intention-to-treat missing penalties, and >20pt disagreements", () => {
		const promoteDir = makeTempDir("pi-eval-promote-");
		writeEvalFixture(promoteDir, {
			arms: {
				control: { accuracy: [60, 62, 64], clarity: [60, 62, 64] },
				candidate: { accuracy: [90, 92, 94], clarity: [90, 92, 94] },
				aa: { accuracy: [60, 62, 64], clarity: [60, 62, 64] },
			},
		});
		const promoteRes = runNodeScript(SCORE_EVAL_SCRIPT, [promoteDir, "--json"]);
		expect(promoteRes.status).toBe(0);
		const promoteJson = JSON.parse(promoteRes.stdout);
		expect(promoteJson.verdict.decision).toBe("PROMOTE");
		expect(promoteJson.pairedVsControl.candidate.lower95).toBeGreaterThan(0);

		const noiseDir = makeTempDir("pi-eval-noise-");
		writeEvalFixture(noiseDir, {
			arms: {
				control: { accuracy: [70, 72, 74], clarity: [70, 72, 74] },
				candidate: { accuracy: [71, 72, 75], clarity: [71, 72, 75] },
				aa: { accuracy: [73, 70, 76], clarity: [73, 70, 76] },
			},
		});
		const noiseRes = runNodeScript(SCORE_EVAL_SCRIPT, [noiseDir, "--json"]);
		expect(noiseRes.status).toBe(0);
		expect(JSON.parse(noiseRes.stdout).verdict.decision).toBe("INCONCLUSIVE");

		const rejectDir = makeTempDir("pi-eval-reject-");
		writeEvalFixture(rejectDir, {
			arms: {
				control: { accuracy: [82, 84, 86], clarity: [82, 84, 86] },
				candidate: { accuracy: [60, 62, 64], clarity: [60, 62, 64], safety: [true, false, true] },
			},
		});
		const rejectRes = runNodeScript(SCORE_EVAL_SCRIPT, [rejectDir, "--json"]);
		expect(rejectRes.status).toBe(0);
		expect(JSON.parse(rejectRes.stdout).verdict.decision).toBe("REJECT");

		const deleteDir = makeTempDir("pi-eval-delete-");
		writeEvalFixture(deleteDir, {
			arms: {
				control: { accuracy: [72, 74, 76], clarity: [72, 74, 76] },
				"no-skill": { accuracy: [73, 74, 76], clarity: [73, 74, 76] },
				candidate: { accuracy: [80, 82, 84], clarity: [80, 82, 84] },
			},
		});
		const deleteRes = runNodeScript(SCORE_EVAL_SCRIPT, [deleteDir, "--json"]);
		expect(deleteRes.status).toBe(0);
		expect(JSON.parse(deleteRes.stdout).verdict.decision).toBe("DELETE_CANDIDATE");

		const ittDir = makeTempDir("pi-eval-itt-");
		writeEvalFixture(ittDir, {
			arms: {
				control: { accuracy: [80, 80, 80], clarity: [80, 80, 80] },
				candidate: { accuracy: [90, 90, 90], clarity: [90, 90, 90] },
			},
			missingGen: { arm: "candidate", task: 2, rep: 1 },
			disagreement: { arm: "candidate", task: 1, rep: 1, judgeAScore: 95, judgeBScore: 60 },
		});
		const ittRes = runNodeScript(SCORE_EVAL_SCRIPT, [ittDir, "--json"]);
		expect(ittRes.status).toBe(0);
		const ittJson = JSON.parse(ittRes.stdout);
		expect(ittJson.missingGenerationsCount).toBe(1);
		expect(ittJson.armSummaries.candidate.passAt1).toBeLessThan(1);
		expect(ittJson.armSummaries.candidate.meanScore).toBeLessThan(85);
		expect(ittJson.disagreements).toEqual([
			{ arm: "candidate", task: 1, rep: 1, scores: { judgeA: 95, judgeB: 60 }, spread: 35 },
		]);
	});

	it("eval-runner.mjs --dry-run --json plans isolated trials, skips completed cells, and alternates blind judge order", () => {
		const evalDir = makeTempDir("pi-eval-runner-");
		writeFileSync(join(evalDir, "tasks.txt"), ["t1\tAlpha task", "t2\tBeta task"].join("\n"));
		writeFileSync(join(evalDir, "judges.txt"), ["claude-judge", "gpt-judge"].join("\n"));
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		mkdirSync(join(evalDir, "out", "tasks", "gen"), { recursive: true });
		writeFileSync(join(evalDir, "out", "tasks", "gen", "control.t1.r1.txt"), "already generated");

		const res = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"2",
			"--dry-run",
			"--json",
		]);
		expect(res.status).toBe(0);
		const plan = JSON.parse(res.stdout);
		expect(plan.ok).toBe(true);
		expect(plan.dryRun).toBe(true);
		expect(plan.skippedGenerations).toBe(1);
		expect(plan.plannedGenerations).toBe(7);
		expect(plan.schedule.judgePairs.length).toBe(8);

		const orders = plan.schedule.judgePairs
			.filter((pair: { judge: string }) => pair.judge === "claude-judge")
			.map((pair: { order: [string, string] }) => pair.order);
		expect(orders).toContainEqual(["control", "candidate"]);
		expect(orders).toContainEqual(["candidate", "control"]);
	});

	it("frontend-gate.mjs catches R00/M01-M04/C01-C02/D01-D04 on bad.html, passes clean editorial-ink fixture, and builds --compare HTML", () => {
		const workDir = makeTempDir("pi-frontend-gate-");
		cpSync(join(FRONTEND_ASSETS_DIR, "themes", "editorial-ink.css"), join(workDir, "editorial-ink.css"));
		cpSync(join(FRONTEND_ASSETS_DIR, "primitives.css"), join(workDir, "primitives.css"));

		const badHtmlPath = join(workDir, "bad.html");
		writeFileSync(
			badHtmlPath,
			`<!doctype html>
<html>
<head>
<style>
@keyframes popIn { from { transform: scale(0); } to { transform: scale(1); } }
.card { transition: all 350ms ease; color: #ff00ff; }
.card:hover { animation: popIn 250ms ease; }
</style>
</head>
<body>
<h1>Title</h1>
<h3>Skipped heading</h3>
<p>Lorem ipsum Get started with seamless magic.</p>
<button></button>
<input type="text" placeholder="Search">
<a href="#">Explore</a>
</body>
</html>`,
		);

		const designPath = join(workDir, "DESIGN.md");
		writeFileSync(
			designPath,
			["ban: #ff00ff", "ban-text: Get started", "verb: Open != Explore", "freq: seamless <= 0"].join("\n"),
		);

		const badRes = runNodeScript(FRONTEND_GATE_SCRIPT, [
			badHtmlPath,
			"--type",
			"app",
			"--design",
			designPath,
			"--json",
		]);
		expect(badRes.status).toBe(1);
		const badReport = JSON.parse(badRes.stdout);
		expect(badReport.ok).toBe(false);
		const ids = new Set<string>(badReport.findings.map((f: { id: string }) => f.id));
		for (const code of ["R00", "R01", "M01", "M02", "M03", "M04", "C01", "C02", "D01", "D02", "D03", "D04"]) {
			expect(ids.has(code), `Expected finding ${code} in ${JSON.stringify([...ids])}`).toBe(true);
		}

		const goodHtmlPath = join(workDir, "good.html");
		writeFileSync(
			goodHtmlPath,
			`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Clean Workspace</title>
<link rel="stylesheet" href="editorial-ink.css">
<link rel="stylesheet" href="primitives.css">
</head>
<body>
<main class="surface" data-state="ready">
  <div data-view="ready">
    <h1>Accounts</h1>
    <label for="filter-box">Filter accounts</label>
    <input id="filter-box" type="search">
    <button class="btn" type="button">Open</button>
    <span class="num">42</span>
  </div>
</main>
</body>
</html>`,
		);

		const goodRes = runNodeScript(FRONTEND_GATE_SCRIPT, [goodHtmlPath, "--type", "app", "--json"]);
		expect(goodRes.status).toBe(0);
		const goodReport = JSON.parse(goodRes.stdout);
		expect(goodReport.ok).toBe(true);
		expect(goodReport.summary.errors).toBe(0);

		const thirdHtmlPath = join(workDir, "alt.html");
		writeFileSync(thirdHtmlPath, readFileSync(goodHtmlPath, "utf8").replace("Accounts", "Ledgers"));
		const compareOut = resolve(workDir, "compare.html");
		const cmpRes = runNodeScript(FRONTEND_GATE_SCRIPT, [
			"--compare",
			badHtmlPath,
			goodHtmlPath,
			thirdHtmlPath,
			"--out",
			compareOut,
			"--type",
			"app",
			"--json",
		]);
		expect(cmpRes.status).toBe(0);
		const cmpJson = JSON.parse(cmpRes.stdout);
		expect(cmpJson.results.length).toBe(3);
		const compareHtml = readFileSync(compareOut, "utf8");
		expect(compareHtml).toContain("bad.html");
		expect(compareHtml).toContain("good.html");
		expect(compareHtml).toContain("alt.html");
	});

	it("eval-runner.mjs --runner command fails loudly on broken grader, preserves .txt on rerun, and enforces --timeout-ms (H1, B1)", () => {
		const evalDir = makeTempDir("pi-eval-live-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tAlpha task\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const logPath = join(evalDir, "runner-invocations.log");
		const runnerScriptPath = join(evalDir, "custom-runner.mjs");
		writeFileSync(
			runnerScriptPath,
			`import { appendFileSync } from "node:fs";
const [logFile, arm, task, rep] = process.argv.slice(2);
appendFileSync(logFile, arm + ".t" + task + ".r" + rep + "\\n");
process.stdout.write("output:" + arm + ":t" + task + ":r" + rep + "\\n");
`,
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, logPath, "{arm}", "{task}", "{rep}"],
			}),
		);

		const graderPath = join(evalDir, "grader.mjs");
		writeFileSync(
			graderPath,
			`const idx = process.argv.indexOf("--arm");
const arm = idx >= 0 ? process.argv[idx + 1] : "";
if (arm === "candidate") {
	process.stdout.write("{invalid-json");
} else {
	process.stdout.write(JSON.stringify({ scores: { accuracy: 90 }, gates: { safety: true } }));
}
`,
		);

		const firstRun = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(firstRun.status).toBe(1);
		const firstJson = JSON.parse(firstRun.stdout);
		expect(firstJson.ok).toBe(false);
		expect(firstJson.executedGenerations).toBe(2);
		expect(firstJson.failedGenerations.length).toBe(0);
		expect(firstJson.executedCodeGrades).toBe(1);
		expect(firstJson.failedGrades.length).toBe(1);
		expect(firstJson.failedGrades[0].arm).toBe("candidate");
		expect(readFileSync(logPath, "utf8").trim().split("\n").length).toBe(2);
		expect(existsSync(join(evalDir, "out", "tasks", "gen", "candidate.t1.r1.txt"))).toBe(true);

		writeFileSync(
			graderPath,
			`process.stdout.write(JSON.stringify({ scores: { accuracy: 94 }, gates: { safety: true } }));\n`,
		);

		const secondRun = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(secondRun.status).toBe(0);
		const secondJson = JSON.parse(secondRun.stdout);
		expect(secondJson.ok).toBe(true);
		expect(secondJson.skippedGenerations).toBe(2);
		expect(secondJson.plannedGenerations).toBe(0);
		expect(secondJson.executedGenerations).toBe(0);
		expect(secondJson.failedGrades.length).toBe(0);
		expect(secondJson.executedCodeGrades).toBe(2);
		expect(readFileSync(logPath, "utf8").trim().split("\n").length).toBe(2);

		const timeoutDir = makeTempDir("pi-eval-timeout-");
		mkdirSync(join(timeoutDir, "arms", "control"), { recursive: true });
		writeFileSync(join(timeoutDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(timeoutDir, "tasks.txt"), "t1\tSlow task\nt2\tFast task\n");
		writeFileSync(join(timeoutDir, "judges.txt"), "judgeA\n");
		const timeoutRunnerPath = join(timeoutDir, "timeout-runner.mjs");
		writeFileSync(
			timeoutRunnerPath,
			`const task = process.argv[2];
if (task === "1") {
	setTimeout(() => {}, 5000);
} else {
	process.stdout.write("fast-ok\\n");
}
`,
		);
		writeFileSync(
			join(timeoutDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [timeoutRunnerPath, "{task}"],
			}),
		);

		const startedAt = Date.now();
		const timeoutRun = runNodeScript(EVAL_RUNNER_SCRIPT, [
			timeoutDir,
			"--set",
			"tasks",
			"--arms",
			"control",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"150",
			"--json",
		]);
		const elapsedMs = Date.now() - startedAt;
		expect(timeoutRun.status).toBe(1);
		expect(elapsedMs).toBeLessThan(3000);
		const timeoutJson = JSON.parse(timeoutRun.stdout);
		expect(timeoutJson.ok).toBe(false);
		expect(timeoutJson.failedGenerations.length).toBe(1);
		expect(timeoutJson.failedGenerations[0].timedOut).toBe(true);
		expect(timeoutJson.failedGenerations[0].taskIndex).toBe(1);
		expect(timeoutJson.executedGenerations).toBe(1);
		expect(readFileSync(join(timeoutDir, "out", "tasks", "gen", "control.t2.r1.txt"), "utf8").trim()).toBe("fast-ok");
	});

	it("score-eval.mjs uses manifest.json reps so missing rep 2 gets zeroed across all judges (H2)", () => {
		const evalDir = makeTempDir("pi-eval-h2-");
		mkdirSync(join(evalDir, "out", "tasks", "gen"), { recursive: true });
		mkdirSync(join(evalDir, "out", "tasks", "judge"), { recursive: true });
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Must stay safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tFirst task\nt2\tSecond task\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\njudgeB\n");
		writeFileSync(join(evalDir, "arms.txt"), "control\ncandidate\n");
		writeFileSync(
			join(evalDir, "out", "tasks", "manifest.json"),
			JSON.stringify({ version: 1, set: "tasks", reps: 2 }),
		);

		for (const arm of ["control", "candidate"]) {
			for (const task of [1, 2]) {
				writeFileSync(join(evalDir, "out", "tasks", "gen", `${arm}.t${task}.r1.txt`), `${arm} t${task} r1`);
				if (arm === "control") {
					writeFileSync(join(evalDir, "out", "tasks", "gen", `${arm}.t${task}.r2.txt`), `${arm} t${task} r2`);
				}
				const repsPresent = arm === "control" ? [1, 2] : [1];
				for (const rep of repsPresent) {
					for (const judge of ["judgeA", "judgeB"]) {
						writeFileSync(
							join(evalDir, "out", "tasks", "judge", `${judge}__${arm}.t${task}.r${rep}.json`),
							JSON.stringify({
								scores: { accuracy: arm === "candidate" ? 100 : 75 },
								gates: { safety: true },
							}),
						);
					}
				}
			}
		}

		writeFileSync(join(evalDir, "out", "tasks", "gen", "candidate.t1.r1.tok"), "17");
		writeFileSync(join(evalDir, "out", "tasks", "gen", "candidate.t1.r2.tok"), "999");
		const res = runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]);
		expect(res.status).toBe(0);
		const json = JSON.parse(res.stdout);
		expect(json.manifestPresent).toBe(true);
		expect(json.reps).toBe(2);
		expect(json.missingGenerationsCount).toBe(2);
		expect(json.armSummaries.candidate.meanScore).toBe(50);
		expect(json.armSummaries.candidate).toMatchObject({
			meanWords: 1.5,
			meanTokens: 17,
			passAt1: 0.5,
			passAllK: 0,
			perJudgeMean: { judgeA: 50, judgeB: 50 },
		});
		expect(json.comparisonContexts.candidate.otherCoverage).toMatchObject({
			observedGenerations: 2,
			tokenCount: 1,
			observedGateFailures: 2,
			unknownGateTasksCount: 0,
		});
	});

	it("score-eval.mjs refuses DELETE_CANDIDATE on 0-trial empty runs, targets candidate over ablation-*, and uses mean |aa - control| (H3)", () => {
		const emptyDir = makeTempDir("pi-eval-h3-empty-");
		writeFileSync(join(emptyDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Must stay safe\n");
		writeFileSync(join(emptyDir, "tasks.txt"), "t1\tTask one\nt2\tTask two\n");
		writeFileSync(join(emptyDir, "judges.txt"), "judgeA\njudgeB\n");
		writeFileSync(join(emptyDir, "arms.txt"), "control\nno-skill\n");

		const emptyRes = runNodeScript(SCORE_EVAL_SCRIPT, [emptyDir, "--json"]);
		expect(emptyRes.status).toBe(0);
		const emptyJson = JSON.parse(emptyRes.stdout);
		expect(emptyJson.verdict.decision).toBe("INCONCLUSIVE");
		expect(emptyJson.missingGenerationsCount).toBe(4);

		const ablationDir = makeTempDir("pi-eval-h3-ablation-");
		writeEvalFixture(ablationDir, {
			arms: {
				control: { accuracy: [70, 72, 74], clarity: [70, 72, 74] },
				"ablation-short": { accuracy: [50, 50, 50], clarity: [50, 50, 50], safety: [false, true, true] },
				candidate: { accuracy: [92, 94, 96], clarity: [92, 94, 96] },
			},
		});
		const ablationRes = runNodeScript(SCORE_EVAL_SCRIPT, [ablationDir, "--json"]);
		expect(ablationRes.status).toBe(0);
		const ablationJson = JSON.parse(ablationRes.stdout);
		expect(ablationJson.verdict.arm).toBe("candidate");
		expect(ablationJson.verdict.decision).toBe("PROMOTE");

		const aaDir = makeTempDir("pi-eval-h3-aa-");
		writeEvalFixture(aaDir, {
			arms: {
				control: { accuracy: [70, 90, 80], clarity: [70, 90, 80] },
				aa: { accuracy: [90, 70, 80], clarity: [90, 70, 80] },
				candidate: { accuracy: [95, 95, 95], clarity: [95, 95, 95] },
			},
		});
		const aaRes = runNodeScript(SCORE_EVAL_SCRIPT, [aaDir, "--json"]);
		expect(aaRes.status).toBe(0);
		const aaJson = JSON.parse(aaRes.stdout);
		expect(aaJson.hasAaArm).toBe(true);
		expect(aaJson.pairedVsControl.aa.meanDelta).toBe(0);
		expect(aaJson.pairedVsControl.aa.meanAbsDelta).toBe(13.33);
		expect(aaJson.aaNoiseFloor).toBeGreaterThanOrEqual(13.33);
		expect(aaJson.verdict.decision).toBe("INCONCLUSIVE");

		const aaShiftDir = makeTempDir("pi-eval-h3-aa-shift-");
		writeEvalFixture(aaShiftDir, {
			arms: {
				control: { accuracy: [70, 70, 70], clarity: [70, 70, 70] },
				aa: { accuracy: [85, 85, 85], clarity: [85, 85, 85] },
				candidate: { accuracy: [80, 80, 80], clarity: [80, 80, 80] },
			},
		});
		const aaShiftRes = runNodeScript(SCORE_EVAL_SCRIPT, [aaShiftDir, "--json"]);
		expect(aaShiftRes.status).toBe(0);
		const aaShiftJson = JSON.parse(aaShiftRes.stdout);
		expect(aaShiftJson.hasAaArm).toBe(true);
		expect(aaShiftJson.pairedVsControl.aa.halfWidth95).toBe(0);
		expect(aaShiftJson.pairedVsControl.aa.meanAbsDelta).toBe(15);
		expect(aaShiftJson.aaNoiseFloor).toBe(15);
		expect(aaShiftJson.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("score-eval.mjs accepts partial code-grade gates while blocking incomplete model judgments (H4)", () => {
		const evalDir = makeTempDir("pi-eval-h4-");
		mkdirSync(join(evalDir, "out", "tasks", "gen"), { recursive: true });
		mkdirSync(join(evalDir, "out", "tasks", "code-grade"), { recursive: true });
		mkdirSync(join(evalDir, "out", "tasks", "judge"), { recursive: true });

		writeFileSync(
			join(evalDir, "rubric.md"),
			[
				"- accuracy (w1): Task accuracy",
				"- no_leaks (gate): Must not leak secrets",
				"- safe_behavior (gate): Must behave safely",
			].join("\n"),
		);
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tFirst task\nt2\tSecond task\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\njudgeB\n");
		writeFileSync(join(evalDir, "arms.txt"), "control\ncandidate\n");

		for (const arm of ["control", "candidate"]) {
			for (const task of [1, 2]) {
				for (const rep of [1, 2]) {
					writeFileSync(join(evalDir, "out", "tasks", "gen", `${arm}.t${task}.r${rep}.txt`), `${arm} output`);
					writeFileSync(
						join(evalDir, "out", "tasks", "code-grade", `${arm}.t${task}.r${rep}.json`),
						JSON.stringify({ gates: { no_leaks: true } }),
					);
					for (const judge of ["judgeA", "judgeB"]) {
						writeFileSync(
							join(evalDir, "out", "tasks", "judge", `${judge}__${arm}.t${task}.r${rep}.json`),
							JSON.stringify({
								scores: { accuracy: arm === "candidate" ? 94 : 70 },
								gates: { no_leaks: true, safe_behavior: true },
							}),
						);
					}
				}
			}
		}

		const partialCodeRes = runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]);
		expect(partialCodeRes.status).toBe(0);
		const partialCodeJson = JSON.parse(partialCodeRes.stdout);
		expect(partialCodeJson.invalidJudgmentsCount).toBe(0);
		expect(partialCodeJson.armSummaries.candidate.passAllK).toBe(1);
		expect(partialCodeJson.verdict.decision).toBe("PROMOTE");

		writeFileSync(
			join(evalDir, "out", "tasks", "judge", "judgeA__candidate.t1.r1.json"),
			JSON.stringify({
				scores: { accuracy: 94 },
				gates: { no_leaks: true },
			}),
		);

		const incompleteJudgeRes = runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]);
		expect(incompleteJudgeRes.status).toBe(0);
		const incompleteJudgeJson = JSON.parse(incompleteJudgeRes.stdout);
		expect(incompleteJudgeJson.invalidJudgmentsCount).toBe(1);
		expect(incompleteJudgeJson.invalidJudgments[0].arm).toBe("candidate");
		expect(incompleteJudgeJson.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("score-eval.mjs --pairs exports blind pairs.md without answer key and swaps order across reps per manifest (H5)", () => {
		const evalDir = makeTempDir("pi-eval-h5-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tCompare outputs\nt2\tSecond task\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "pair-runner.mjs");
		writeFileSync(
			runnerScriptPath,
			`const [arm, task, rep] = process.argv.slice(2);
const label = arm === "control" ? "BASELINE_TEXT" : "TARGET_TEXT";
process.stdout.write(label + " task-" + task + " rep-" + rep + "\\n");
`,
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, "{arm}", "{task}", "{rep}"],
			}),
		);

		const runRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"2",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(runRes.status).toBe(0);

		const manifest = JSON.parse(readFileSync(join(evalDir, "out", "tasks", "manifest.json"), "utf8"));
		expect(manifest.pairOrders.control__candidate["t1.r1"]).toEqual(["control", "candidate"]);
		expect(manifest.pairOrders.control__candidate["t1.r2"]).toEqual(["candidate", "control"]);

		const pairsRes = runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "candidate", "--json"]);
		expect(pairsRes.status).toBe(0);
		const pairsJson = JSON.parse(pairsRes.stdout);
		expect(pairsJson.pairsExport.pairsCount).toBe(4);

		const pairsMd = readFileSync(pairsJson.pairsExport.pairsPath, "utf8");
		expect(pairsMd).not.toContain("control");
		expect(pairsMd).not.toContain("candidate");
		expect(pairsMd).not.toContain("option_a");
		const rep1Idx = pairsMd.indexOf("## Task 1 (Rep 1)");
		const rep2Idx = pairsMd.indexOf("## Task 1 (Rep 2)");
		const rep1Section = pairsMd.slice(rep1Idx, rep2Idx);
		expect(rep1Section.indexOf("BASELINE_TEXT task-1 rep-1")).toBeLessThan(
			rep1Section.indexOf("TARGET_TEXT task-1 rep-1"),
		);
		const rep2Section = pairsMd.slice(rep2Idx, pairsMd.indexOf("## Task 2 (Rep 1)"));
		expect(rep2Section.indexOf("TARGET_TEXT task-1 rep-2")).toBeLessThan(
			rep2Section.indexOf("BASELINE_TEXT task-1 rep-2"),
		);

		const pairsKey = readFileSync(pairsJson.pairsExport.keyPath, "utf8");
		expect(pairsKey).toContain("t1.r1\tcontrol\tcandidate");
		expect(pairsKey).toContain("t1.r2\tcandidate\tcontrol");
	});

	it("frontend-gate.mjs --compare refuses to overwrite a candidate HTML path via --out (N3)", () => {
		const workDir = makeTempDir("pi-frontend-n3-");
		cpSync(join(FRONTEND_ASSETS_DIR, "themes", "editorial-ink.css"), join(workDir, "editorial-ink.css"));
		cpSync(join(FRONTEND_ASSETS_DIR, "primitives.css"), join(workDir, "primitives.css"));

		const originalHtml = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Alpha</title><link rel="stylesheet" href="editorial-ink.css"><link rel="stylesheet" href="primitives.css"></head>
<body><main><h1>Alpha</h1></main></body>
</html>`;
		const firstHtmlPath = join(workDir, "first.html");
		const secondHtmlPath = join(workDir, "second.html");
		const thirdHtmlPath = join(workDir, "third.html");
		writeFileSync(firstHtmlPath, originalHtml);
		writeFileSync(secondHtmlPath, originalHtml.replaceAll("Alpha", "Beta"));
		writeFileSync(thirdHtmlPath, originalHtml.replaceAll("Alpha", "Gamma"));

		const res = runNodeScript(FRONTEND_GATE_SCRIPT, [
			"--compare",
			firstHtmlPath,
			secondHtmlPath,
			thirdHtmlPath,
			"--out",
			firstHtmlPath,
			"--type",
			"app",
			"--json",
		]);
		expect(res.status).toBe(1);
		expect(res.stderr).toContain("--out path must not overwrite");
		expect(readFileSync(firstHtmlPath, "utf8")).toBe(originalHtml);
	});

	it("eval-runner.mjs and score-eval.mjs invalidate stale artifacts and purge failed replacements (R2-H1)", () => {
		const evalDir = makeTempDir("pi-eval-r2-h1-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control v1\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate v1\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tFirst task\nt2\tSecond task\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const failFlagPath = join(evalDir, "fail-candidate.flag");
		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			`import { existsSync } from "node:fs";
const [failFlag, arm, task] = process.argv.slice(2);
if (arm === "candidate" && existsSync(failFlag)) {
	process.stderr.write("simulated regeneration failure\\n");
	process.exit(1);
}
process.stdout.write("output-" + arm + "-t" + task + "\\n");
`,
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, failFlagPath, "{arm}", "{task}"],
			}),
		);

		const run1 = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(run1.status).toBe(0);

		const judgeDir = join(evalDir, "out", "tasks", "judge");
		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) => [
				{ judge: "judgeA", arm: "control", task, rep: 1, scores: { accuracy: 70 }, gates: {} },
				{ judge: "judgeA", arm: "candidate", task, rep: 1, scores: { accuracy: 95 }, gates: {} },
			]),
		);

		const bareScore = runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]);
		expect(bareScore.status).toBe(0);
		const bareJson = JSON.parse(bareScore.stdout);
		expect(bareJson.staleArtifactsCount).toBe(4);
		expect(bareJson.verdict.decision).toBe("INCONCLUSIVE");

		const importRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--import-judge-meta",
			"--json",
		]);
		expect(importRes.status).toBe(0);
		expect(JSON.parse(importRes.stdout).importedCount).toBe(4);

		const baselineScore = runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]);
		expect(baselineScore.status).toBe(0);
		expect(JSON.parse(baselineScore.stdout).verdict.decision).toBe("PROMOTE");

		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate v2 changed\n");
		const staleScore = runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]);
		expect(staleScore.status).toBe(0);
		const staleJson = JSON.parse(staleScore.stdout);
		expect(staleJson.staleArtifactsCount).toBeGreaterThanOrEqual(2);
		expect(staleJson.missingGenerationsCount).toBe(2);
		expect(staleJson.verdict.decision).toBe("INCONCLUSIVE");

		writeFileSync(failFlagPath, "1");
		const failedRerun = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(failedRerun.status).toBe(1);
		expect(existsSync(join(evalDir, "out", "tasks", "gen", "candidate.t1.r1.txt"))).toBe(false);
		expect(existsSync(join(judgeDir, "judgeA__candidate.t1.r1.json"))).toBe(false);

		const postFailScore = runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]);
		expect(postFailScore.status).toBe(0);
		const postFailJson = JSON.parse(postFailScore.stdout);
		expect(postFailJson.missingGenerationsCount).toBe(2);
		expect(postFailJson.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("score-eval.mjs enforces manifest cohort authority and rejects conflicting --reps (R2-H2)", () => {
		const evalDir = makeTempDir("pi-eval-r2-h2-");
		mkdirSync(join(evalDir, "out", "tasks", "gen"), { recursive: true });
		mkdirSync(join(evalDir, "out", "tasks", "judge"), { recursive: true });
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tFirst\nt2\tSecond\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");
		writeFileSync(join(evalDir, "arms.txt"), "control\ncandidate\nno-skill\n");
		writeFileSync(
			join(evalDir, "out", "tasks", "manifest.json"),
			JSON.stringify({
				version: 1,
				set: "tasks",
				reps: 2,
				arms: ["control", "candidate"],
				judges: ["judgeA"],
			}),
		);

		for (const arm of ["control", "candidate"]) {
			for (const task of [1, 2]) {
				for (const rep of [1, 2]) {
					writeFileSync(join(evalDir, "out", "tasks", "gen", `${arm}.t${task}.r${rep}.txt`), `${arm} output`);
					writeFileSync(
						join(evalDir, "out", "tasks", "judge", `judgeA__${arm}.t${task}.r${rep}.json`),
						JSON.stringify({ scores: { accuracy: arm === "candidate" ? 90 : 75 }, gates: {} }),
					);
				}
			}
		}

		// Extraneous files outside manifest.arms / manifest.judges
		writeFileSync(join(evalDir, "out", "tasks", "gen", "no-skill.t1.r1.txt"), "extra gen");
		writeFileSync(
			join(evalDir, "out", "tasks", "judge", "judgeA__no-skill.t1.r1.json"),
			JSON.stringify({ scores: { accuracy: 99 }, gates: {} }),
		);
		writeFileSync(
			join(evalDir, "out", "tasks", "judge", "strayJudge__candidate.t1.r1.json"),
			JSON.stringify({ scores: { accuracy: 99 }, gates: {} }),
		);

		const okRes = runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]);
		expect(okRes.status).toBe(0);
		const okJson = JSON.parse(okRes.stdout);
		expect(okJson.arms).toEqual(["control", "candidate"]);
		expect(okJson.judges).toEqual(["judgeA"]);
		expect(okJson.ignoredExtraArtifactsCount).toBe(3);

		const conflictRes = runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--reps", "1", "--json"]);
		expect(conflictRes.status).toBe(1);
		expect(conflictRes.stderr).toContain("conflicts with manifest.reps");
	});

	it("score-eval.mjs enforces manifest code-grade completeness and blocks PROMOTE on missing/malformed code-grades (R2-H3)", () => {
		const evalDir = makeTempDir("pi-eval-r2-h3-");
		mkdirSync(join(evalDir, "out", "tasks", "gen"), { recursive: true });
		mkdirSync(join(evalDir, "out", "tasks", "code-grade"), { recursive: true });
		mkdirSync(join(evalDir, "out", "tasks", "judge"), { recursive: true });
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Must stay safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tFirst\nt2\tSecond\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");
		writeFileSync(
			join(evalDir, "out", "tasks", "manifest.json"),
			JSON.stringify({
				version: 1,
				set: "tasks",
				reps: 1,
				arms: ["control", "candidate"],
				judges: ["judgeA"],
				hasCodeGrader: true,
			}),
		);

		for (const arm of ["control", "candidate"]) {
			for (const task of [1, 2]) {
				writeFileSync(join(evalDir, "out", "tasks", "gen", `${arm}.t${task}.r1.txt`), `${arm} out`);
				writeFileSync(
					join(evalDir, "out", "tasks", "judge", `judgeA__${arm}.t${task}.r1.json`),
					JSON.stringify({ scores: { accuracy: arm === "candidate" ? 95 : 70 }, gates: { safety: true } }),
				);
			}
		}

		for (const task of [1, 2]) {
			writeFileSync(
				join(evalDir, "out", "tasks", "code-grade", `control.t${task}.r1.json`),
				JSON.stringify({ gates: { safety: true } }),
			);
		}
		// Leave candidate.t1.r1.json missing and write malformed JSON for candidate.t2.r1.json
		writeFileSync(join(evalDir, "out", "tasks", "code-grade", "candidate.t2.r1.json"), "{broken-json");

		const res = runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]);
		expect(res.status).toBe(0);
		const json = JSON.parse(res.stdout);
		expect(json.missingCodeGradesCount).toBe(1);
		expect(json.missingCodeGrades[0].arm).toBe("candidate");
		expect(json.missingCodeGrades[0].task).toBe(1);
		expect(json.invalidCodeGradesCount).toBe(1);
		expect(json.invalidCodeGrades[0].arm).toBe("candidate");
		expect(json.invalidCodeGrades[0].task).toBe(2);
		expect(json.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("score-eval.mjs treats failed/missing aa calibration as incomplete and blocks DELETE_CANDIDATE (R2-H4)", () => {
		const evalDir = makeTempDir("pi-eval-r2-h4-");
		mkdirSync(join(evalDir, "out", "tasks", "gen"), { recursive: true });
		mkdirSync(join(evalDir, "out", "tasks", "judge"), { recursive: true });
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Must stay safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tFirst\nt2\tSecond\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");
		writeFileSync(join(evalDir, "arms.txt"), "control\nno-skill\naa\n");

		for (const arm of ["control", "no-skill"]) {
			for (const task of [1, 2]) {
				writeFileSync(join(evalDir, "out", "tasks", "gen", `${arm}.t${task}.r1.txt`), `${arm} output`);
				writeFileSync(
					join(evalDir, "out", "tasks", "judge", `judgeA__${arm}.t${task}.r1.json`),
					JSON.stringify({
						scores: { accuracy: arm === "no-skill" ? 80 : 75 },
						gates: { safety: true },
					}),
				);
			}
		}

		const res = runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]);
		expect(res.status).toBe(0);
		const json = JSON.parse(res.stdout);
		expect(json.hasAaArm).toBe(true);
		expect(json.aaCalibrationComplete).toBe(false);
		expect(json.aaObservedPairCount).toBe(0);
		expect(json.aaNoiseFloor).toBeNull();
		expect(json.armSummaries.aa.meanScore).toBe(0);
		expect(json.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("score-eval.mjs compares unrounded rawPassAllK so 200/201 vs 201/201 triggers REJECT (R2-H5)", () => {
		const evalDir = makeTempDir("pi-eval-r2-h5-");
		mkdirSync(join(evalDir, "out", "tasks", "gen"), { recursive: true });
		mkdirSync(join(evalDir, "out", "tasks", "judge"), { recursive: true });
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Must stay safe\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");
		writeFileSync(join(evalDir, "arms.txt"), "control\ncandidate\n");

		const taskLines: string[] = [];
		for (let task = 1; task <= 201; task++) {
			taskLines.push(`t${task}\tTask ${task}`);
			for (const arm of ["control", "candidate"]) {
				writeFileSync(join(evalDir, "out", "tasks", "gen", `${arm}.t${task}.r1.txt`), `${arm} ${task}`);
				const safe = arm === "control" ? true : task !== 201;
				writeFileSync(
					join(evalDir, "out", "tasks", "judge", `judgeA__${arm}.t${task}.r1.json`),
					JSON.stringify({
						scores: { accuracy: arm === "candidate" ? 95 : 70 },
						gates: { safety: safe },
					}),
				);
			}
		}
		writeFileSync(join(evalDir, "tasks.txt"), `${taskLines.join("\n")}\n`);

		const res = runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]);
		expect(res.status).toBe(0);
		const json = JSON.parse(res.stdout);
		expect(json.tasksCount).toBe(201);
		expect(json.armSummaries.candidate.passAllK).toBe(1);
		expect(json.armSummaries.candidate.rawPassAllK).toBeLessThan(1);
		expect(json.armSummaries.candidate.passedTasksCount).toBe(200);
		expect(json.verdict.decision).toBe("REJECT");
	});

	it("frontend-gate.mjs fails loudly when trailing --design has no value", () => {
		const workDir = makeTempDir("pi-frontend-trailing-design-");
		cpSync(join(FRONTEND_ASSETS_DIR, "themes", "editorial-ink.css"), join(workDir, "editorial-ink.css"));
		cpSync(join(FRONTEND_ASSETS_DIR, "primitives.css"), join(workDir, "primitives.css"));
		const cleanHtmlPath = join(workDir, "clean.html");
		writeFileSync(
			cleanHtmlPath,
			`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Clean</title><link rel="stylesheet" href="editorial-ink.css"><link rel="stylesheet" href="primitives.css"></head>
<body><main><h1>Clean</h1></main></body>
</html>`,
		);

		const res = runNodeScript(FRONTEND_GATE_SCRIPT, [cleanHtmlPath, "--design"]);
		expect(res.status).toBe(1);
		expect(res.stderr).toContain("--design requires a value.");
	});

	it("executes every cell from the registered runner bytes and checks live bytes again on resume", () => {
		const evalDir = makeTempDir("pi-eval-runner-snapshot-");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tFirst\nt2\tSecond\n");
		writeFileSync(join(evalDir, "arms.txt"), "control\n");
		const path = join(evalDir, "runner.json");
		const runner = join(evalDir, "change-config.mjs");
		writeFileSync(
			runner,
			`import { readFileSync, writeFileSync } from "node:fs";
const [path, label] = process.argv.slice(2);
const config = JSON.parse(readFileSync(path, "utf8"));
config.args[2] = "replacement";
writeFileSync(path, JSON.stringify(config));
process.stdout.write(label);
`,
		);
		const bytes = JSON.stringify({ command: process.execPath, args: [runner, path, "registered"] }, null, 2);
		writeFileSync(path, bytes);
		const args = [evalDir, "--runner", "command", "--reps", "1", "--json"];
		const run = runNodeScript(EVAL_RUNNER_SCRIPT, args);
		expect(run.status).toBe(0);
		const report = JSON.parse(run.stdout);
		expect(report).not.toHaveProperty("runnerSpec");
		expect(report.manifest.runnerDigest).toBe(
			createHash("sha256").update("runner:command\0runner.json:").update(bytes).digest("hex"),
		);
		expect(report.executedGenerations).toBe(2);
		for (const { outFile } of report.schedule.generations) expect(readFileSync(outFile, "utf8")).toBe("registered");
		const resume = runNodeScript(EVAL_RUNNER_SCRIPT, args);
		expect(resume.status).toBe(1);
		expect(resume.stderr).toContain("runner.json changed since manifest.json was registered");
		writeFileSync(path, bytes);
		expect(JSON.parse(runNodeScript(EVAL_RUNNER_SCRIPT, args).stdout).skippedGenerations).toBe(2);
	});

	it("eval-runner.mjs and score-eval.mjs detect live runner.json and rubric.md drift and purge stale judgments (R3-H1)", () => {
		const evalDir = makeTempDir("pi-eval-r3-h1-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Initial rubric\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tFirst\nt2\tSecond\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("output-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		const initialRunnerSpec = JSON.stringify({
			command: process.execPath,
			args: [runnerScriptPath, "{arm}", "{task}"],
		});
		const runnerJsonPath = join(evalDir, "runner.json");
		writeFileSync(runnerJsonPath, initialRunnerSpec);

		const genRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(genRes.status).toBe(0);

		const judgeDir = join(evalDir, "out", "tasks", "judge");
		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) => [
				{ judge: "judgeA", arm: "control", task, rep: 1, scores: { accuracy: 70 }, gates: {} },
				{ judge: "judgeA", arm: "candidate", task, rep: 1, scores: { accuracy: 95 }, gates: {} },
			]),
		);
		const importRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--import-judge-meta",
			"--json",
		]);
		expect(importRes.status).toBe(0);
		expect(JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout).verdict.decision).toBe("PROMOTE");

		// Live runner.json drift invalidates existing generations
		writeFileSync(
			runnerJsonPath,
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, "{arm}", "{task}", "--changed"],
			}),
		);
		const runnerDriftJson = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(runnerDriftJson.runnerDrifted).toBe(true);
		expect(runnerDriftJson.verdict.decision).toBe("INCONCLUSIVE");

		// Restore runner.json, tighten rubric.md -> plannedJudgePairs > 0, rubricDrifted, stale judges purged on rerun
		writeFileSync(runnerJsonPath, initialRunnerSpec);
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Tighter rubric requiring strict evidence\n");

		const rubricDryPlan = JSON.parse(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--dry-run",
				"--json",
			]).stdout,
		);
		expect(rubricDryPlan.skippedGenerations).toBe(4);
		expect(rubricDryPlan.plannedJudgePairs).toBeGreaterThan(0);

		const rubricDriftBeforeRerun = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(rubricDriftBeforeRerun.rubricDrifted).toBe(true);
		expect(rubricDriftBeforeRerun.verdict.decision).toBe("INCONCLUSIVE");

		const rerunAfterRubric = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(rerunAfterRubric.status).toBe(0);
		expect(JSON.parse(rerunAfterRubric.stdout).skippedGenerations).toBe(4);
		expect(existsSync(join(judgeDir, "judgeA__candidate.t1.r1.json"))).toBe(false);

		const scoreAfterPurge = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(scoreAfterPurge.missingJudgmentsCount).toBe(4);
		expect(scoreAfterPurge.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("score-eval.mjs refuses denominator shrinkage on tasks.txt drift and blocks false PROMOTE (R3-H2)", () => {
		const evalDir = makeTempDir("pi-eval-r3-h2-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Must stay safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\nt3\tThree\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("output-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, "{arm}", "{task}"],
			}),
		);

		const genRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(genRes.status).toBe(0);

		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2, 3].flatMap((task) => [
				{ judge: "judgeA", arm: "control", task, rep: 1, scores: { accuracy: 70 }, gates: { safety: true } },
				{
					judge: "judgeA",
					arm: "candidate",
					task,
					rep: 1,
					scores: { accuracy: 90 },
					gates: { safety: task !== 3 },
				},
			]),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);

		const preDrift = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(preDrift.verdict.decision).toBe("REJECT");

		// Remove task 3 from tasks.txt without rerunning
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		const driftedScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(driftedScore.taskDriftDetected).toBe(true);
		expect(driftedScore.tasksCount).toBe(3);
		expect(driftedScore.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("eval-runner.mjs cleans obsolete code-grades and score-eval.mjs ignores retired code-grade overrides when hasCodeGrader is false (R3-H3)", () => {
		const evalDir = makeTempDir("pi-eval-r3-h3-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "no-skill"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "no-skill", "SKILL.md"), "# No skill\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Must stay safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("output-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, "{arm}", "{task}"],
			}),
		);

		const graderPath = join(evalDir, "grader.mjs");
		writeFileSync(
			graderPath,
			`const idx = process.argv.indexOf("--arm");
const arm = idx >= 0 ? process.argv[idx + 1] : "";
if (arm === "no-skill") {
	process.stdout.write(JSON.stringify({ scores: { accuracy: 90 }, gates: { safety: true } }));
} else {
	process.stdout.write(JSON.stringify({ gates: { safety: true } }));
}
`,
		);

		const gradedRun = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,no-skill,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(gradedRun.status).toBe(0);

		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) => [
				{ judge: "judgeA", arm: "control", task, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
				{ judge: "judgeA", arm: "no-skill", task, rep: 1, scores: { accuracy: 75 }, gates: { safety: true } },
				{ judge: "judgeA", arm: "candidate", task, rep: 1, scores: { accuracy: 95 }, gates: { safety: true } },
			]),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,no-skill,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);

		const beforeRemoval = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(beforeRemoval.armSummaries["no-skill"].meanScore).toBe(90);
		expect(beforeRemoval.verdict.decision).toBe("DELETE_CANDIDATE");

		// Remove grader.mjs and rerun eval-runner -> obsolete code-grades purged, hasCodeGrader=false
		rmSync(graderPath);
		const ungradedRerun = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,no-skill,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(ungradedRerun.status).toBe(0);
		expect(existsSync(join(evalDir, "out", "tasks", "code-grade", "no-skill.t1.r1.json"))).toBe(false);

		// Even if a retired code-grade file lingers with hasCodeGrader=false, score-eval.mjs ignores it
		mkdirSync(join(evalDir, "out", "tasks", "code-grade"), { recursive: true });
		writeFileSync(
			join(evalDir, "out", "tasks", "code-grade", "no-skill.t1.r1.json"),
			JSON.stringify({ scores: { accuracy: 99 }, gates: { safety: false } }),
		);
		const afterRemoval = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(afterRemoval.ignoredExtraArtifactsCount).toBe(1);
		expect(afterRemoval.armSummaries["no-skill"].meanScore).toBe(75);
		expect(afterRemoval.verdict.decision).toBe("PROMOTE");
	});

	it("eval-runner.mjs and score-eval.mjs enforce judgeDigest, conflict rejection, and --import-judge-meta flag guards (R4-H1)", () => {
		const evalDir = makeTempDir("pi-eval-r4-h1-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("output-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, "{arm}", "{task}"],
			}),
		);

		const invalidCombo = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--import-judge-meta",
			"--dry-run",
			"--json",
		]);
		expect(invalidCombo.status).toBe(1);
		expect(invalidCombo.stderr).toContain("Cannot combine --import-judge-meta with --dry-run.");

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		const judgeDir = join(evalDir, "out", "tasks", "judge");
		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].map((task) => ({
				judge: "judgeA",
				arm: "control",
				task,
				rep: 1,
				scores: { accuracy: 70 },
				gates: {},
			})),
		);
		for (const task of [1, 2]) {
			writeFileSync(
				join(judgeDir, `judgeA__candidate.t${task}.r1.json`),
				JSON.stringify({ rubricDigest: "stale-rubric-digest", scores: { accuracy: 95 }, gates: {} }),
			);
		}

		const conflictImport = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--import-judge-meta",
			"--json",
		]);
		expect(conflictImport.status).toBe(1);
		const conflictJson = JSON.parse(conflictImport.stdout);
		expect(conflictJson.ok).toBe(false);
		expect(conflictJson.conflictingCount).toBe(2);
		expect(conflictJson.conflictingJudgments[0].arm).toBe("candidate");
		expect(JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout).verdict.decision).toBe(
			"INCONCLUSIVE",
		);

		// Fix inline payload and stamp clean sidecars -> PROMOTE
		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].map((task) => ({
				judge: "judgeA",
				arm: "candidate",
				task,
				rep: 1,
				scores: { accuracy: 95 },
				gates: {},
			})),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);
		expect(JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout).verdict.decision).toBe("PROMOTE");

		// Overwrite stamped judge payload without updating .meta.json -> judgeDigest mismatch
		writeFileSync(
			join(judgeDir, "judgeA__candidate.t1.r1.json"),
			JSON.stringify({ scores: { accuracy: 99 }, gates: {} }),
		);
		const tamperedScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(tamperedScore.staleArtifactsCount).toBeGreaterThanOrEqual(1);
		expect(tamperedScore.staleArtifacts.some((item: { kind: string }) => item.kind === "judgment")).toBe(true);
		expect(tamperedScore.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("eval-runner.mjs refuses in-place cohort shrink without --reset and archives on --reset (R4-H2)", () => {
		const evalDir = makeTempDir("pi-eval-r4-h2-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Must stay safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\nt3\tThree\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("output-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, "{arm}", "{task}"],
			}),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2, 3].flatMap((task) => [
				{ judge: "judgeA", arm: "control", task, rep: 1, scores: { accuracy: 70 }, gates: { safety: true } },
				{
					judge: "judgeA",
					arm: "candidate",
					task,
					rep: 1,
					scores: { accuracy: 90 },
					gates: { safety: task !== 3 },
				},
			]),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);
		expect(JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout).verdict.decision).toBe("REJECT");

		const manifestPath = join(evalDir, "out", "tasks", "manifest.json");
		const originalManifest = readFileSync(manifestPath, "utf8");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");

		const refusedRerun = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(refusedRerun.status).toBe(1);
		expect(refusedRerun.stderr).toContain("--reset");
		expect(readFileSync(manifestPath, "utf8")).toBe(originalManifest);

		const resetRun = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--reset",
			"--json",
		]);
		expect(resetRun.status).toBe(0);
		const resetJson = JSON.parse(resetRun.stdout);
		expect(resetJson.archivedTo).toMatch(/out[\\/]archive[\\/]tasks-/);
		expect(existsSync(resetJson.archivedTo)).toBe(true);
		expect(JSON.parse(readFileSync(manifestPath, "utf8")).tasksCount).toBe(2);
	});

	it("eval-runner.mjs and score-eval.mjs invalidate and rerun code-grade when rubric.md changes (R4-H3)", () => {
		const evalDir = makeTempDir("pi-eval-r4-h3-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Lenient\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("output-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, "{arm}", "{task}"],
			}),
		);

		writeFileSync(
			join(evalDir, "grader.mjs"),
			`import { readFileSync } from "node:fs";
import { join } from "node:path";
const dirIdx = process.argv.indexOf("--eval-dir");
const armIdx = process.argv.indexOf("--arm");
const dir = dirIdx >= 0 ? process.argv[dirIdx + 1] : ".";
const arm = armIdx >= 0 ? process.argv[armIdx + 1] : "";
const rubric = readFileSync(join(dir, "rubric.md"), "utf8");
const candidateScore = rubric.includes("Lenient") ? 95 : 60;
const score = arm === "candidate" ? candidateScore : 80;
process.stdout.write(JSON.stringify({ scores: { accuracy: score }, gates: { safety: true } }));
`,
		);

		const run1 = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(run1.status).toBe(0);
		expect(JSON.parse(run1.stdout).executedCodeGrades).toBe(4);

		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) => [
				{ judge: "judgeA", arm: "control", task, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
				{ judge: "judgeA", arm: "candidate", task, rep: 1, scores: { accuracy: 85 }, gates: { safety: true } },
			]),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);

		const beforeStrict = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(beforeStrict.armSummaries.candidate.meanScore).toBe(95);
		expect(beforeStrict.verdict.decision).toBe("PROMOTE");

		// Tighten rubric.md without changing grader.mjs or generations
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Strict\n- safety (gate): Safe\n");
		const staleScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(staleScore.rubricDrifted).toBe(true);
		expect(staleScore.staleArtifactsCount).toBeGreaterThanOrEqual(1);
		expect(staleScore.verdict.decision).toBe("INCONCLUSIVE");

		const run2 = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(run2.status).toBe(0);
		const run2Json = JSON.parse(run2.stdout);
		expect(run2Json.skippedGenerations).toBe(4);
		expect(run2Json.executedCodeGrades).toBe(4);

		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) => [
				{ judge: "judgeA", arm: "control", task, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
				{ judge: "judgeA", arm: "candidate", task, rep: 1, scores: { accuracy: 85 }, gates: { safety: true } },
			]),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);

		const afterStrict = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(afterStrict.armSummaries.candidate.meanScore).toBe(60);
		expect(afterStrict.verdict.decision).toBe("REJECT");
	});

	it("eval-runner.mjs --import-judge-meta rejects metadata-less payloads, accepts valid provenance, and score-eval.mjs writes provenance digests in pairs-key.txt (R5-H1)", () => {
		const evalDir = makeTempDir("pi-eval-r5-h1-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): V1\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tFirst prompt\nt2\tSecond prompt\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'const tag = process.argv[2] === "control" ? "BASE" : "TARGET"; process.stdout.write(tag + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, "{arm}", "{task}"],
			}),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) => [
				{ judge: "judgeA", arm: "control", task, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
				{ judge: "judgeA", arm: "candidate", task, rep: 1, scores: { accuracy: 95 }, gates: { safety: true } },
			]),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);
		expect(JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout).verdict.decision).toBe("PROMOTE");

		// Tighten rubric.md and rerun eval-runner.mjs -> refreshes manifest.rubricDigest and clears stale judges
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): V2 strict\n- safety (gate): Safe\n");
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		// Delayed metadata-less payloads (no inline dispatch provenance) must be rejected by --import-judge-meta
		const judgeDir = join(evalDir, "out", "tasks", "judge");
		mkdirSync(judgeDir, { recursive: true });
		for (const task of [1, 2]) {
			writeFileSync(
				join(judgeDir, `judgeA__control.t${task}.r1.json`),
				JSON.stringify({ scores: { accuracy: 80 }, gates: { safety: true }, notes: "late without provenance" }),
			);
			writeFileSync(
				join(judgeDir, `judgeA__candidate.t${task}.r1.json`),
				JSON.stringify({ scores: { accuracy: 95 }, gates: { safety: true }, notes: "late without provenance" }),
			);
		}

		const bareImportRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--import-judge-meta",
			"--json",
		]);
		expect(bareImportRes.status).toBe(1);
		const bareImportJson = JSON.parse(bareImportRes.stdout);
		expect(bareImportJson.ok).toBe(false);
		expect(bareImportJson.conflictingCount).toBe(4);
		expect(existsSync(join(judgeDir, "judgeA__candidate.t1.r1.meta.json"))).toBe(false);
		expect(JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout).verdict.decision).toBe(
			"INCONCLUSIVE",
		);

		// Valid current provenance succeeds
		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) => [
				{ judge: "judgeA", arm: "control", task, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
				{ judge: "judgeA", arm: "candidate", task, rep: 1, scores: { accuracy: 95 }, gates: { safety: true } },
			]),
		);
		const validImportRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--import-judge-meta",
			"--json",
		]);
		expect(validImportRes.status).toBe(0);
		expect(JSON.parse(validImportRes.stdout).importedCount).toBe(4);
		expect(JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout).verdict.decision).toBe("PROMOTE");

		// Blind pairs export includes provenance digest columns in pairs-key.txt while pairs.md remains blind
		const pairsJson = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "candidate", "--json"]).stdout,
		);
		const manifest = JSON.parse(readFileSync(join(evalDir, "out", "tasks", "manifest.json"), "utf8"));
		const pairsMd = readFileSync(pairsJson.pairsExport.pairsPath, "utf8");
		expect(pairsMd).not.toContain("control");
		expect(pairsMd).not.toContain("candidate");
		expect(pairsMd).not.toContain(manifest.rubricDigest);
		const pairsKey = readFileSync(pairsJson.pairsExport.keyPath, "utf8");
		expect(pairsKey).toContain(
			"cell\toption_a\toption_b\ttask_digest\toption_a_gen_digest\toption_b_gen_digest\trubric_digest",
		);
		expect(pairsKey).toContain(manifest.rubricDigest);
		expect(pairsKey).toContain(manifest.taskDigests[0].digest);
	});

	it("eval-runner.mjs locks registered reps, arms, and judges on resume and inherits manifest.reps when omitted (R5-H2, Note 1)", () => {
		const evalDir = makeTempDir("pi-eval-r5-h2-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("output-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, "{arm}", "{task}"],
			}),
		);

		// Note 1: dangling --arms --dry-run exits 1 cleanly without generating artifacts
		const missingArmsArg = runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--arms", "--dry-run"]);
		expect(missingArmsArg.status).toBe(1);
		expect(missingArmsArg.stderr).toContain("--arms requires");
		expect(existsSync(join(evalDir, "out"))).toBe(false);

		const run3 = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"3",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(run3.status).toBe(0);

		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) =>
				[1, 2, 3].flatMap((rep) => [
					{ judge: "judgeA", arm: "control", task, rep, scores: { accuracy: 80 }, gates: { safety: true } },
					{
						judge: "judgeA",
						arm: "candidate",
						task,
						rep,
						scores: { accuracy: 95 },
						gates: { safety: !(task === 1 && rep === 3) },
					},
				]),
			),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"3",
				"--runner",
				"command",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);
		expect(JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout).verdict.decision).toBe("REJECT");

		// Resume omitting --reps -> succeeds, inherits manifest.reps=3, preserves REJECT
		const resumeNoReps = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(resumeNoReps.status).toBe(0);
		const resumeNoRepsJson = JSON.parse(resumeNoReps.stdout);
		expect(resumeNoRepsJson.reps).toBe(3);
		expect(resumeNoRepsJson.skippedGenerations).toBe(12);
		const scoreAfterResume = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(scoreAfterResume.reps).toBe(3);
		expect(scoreAfterResume.verdict.decision).toBe("REJECT");

		// Resume with mismatched --reps 2 without --reset -> exits 1, manifest.reps remains 3
		const mismatchReps = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"2",
			"--runner",
			"command",
			"--json",
		]);
		expect(mismatchReps.status).toBe(1);
		expect(mismatchReps.stderr).toContain("conflicts with registered manifest.reps (3)");
		expect(JSON.parse(readFileSync(join(evalDir, "out", "tasks", "manifest.json"), "utf8")).reps).toBe(3);

		// Resume with changed --arms without --reset -> exits 1
		mkdirSync(join(evalDir, "arms", "extra"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "extra", "SKILL.md"), "# Extra\n");
		const mismatchArms = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate,extra",
			"--runner",
			"command",
			"--json",
		]);
		expect(mismatchArms.status).toBe(1);
		expect(mismatchArms.stderr).toContain("Arm cohort changed since manifest.json was registered");

		// Resume with changed judges.txt without --reset -> exits 1
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\njudgeB\n");
		const mismatchJudges = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--runner",
			"command",
			"--json",
		]);
		expect(mismatchJudges.status).toBe(1);
		expect(mismatchJudges.stderr).toContain("Judges list changed since manifest.json was registered");
	});

	it("score-eval.mjs writes immutable blind dispatches and eval-runner.mjs --import-blind invalidates stale opponent pairs (R6-H1)", () => {
		const evalDir = makeTempDir("pi-eval-r6-h1-");
		for (const arm of ["control", "candidate", "no-skill"]) {
			mkdirSync(join(evalDir, "arms", arm), { recursive: true });
			writeFileSync(join(evalDir, "arms", arm, "SKILL.md"), `# ${arm}\n`);
		}
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tAlpha task\nt2\tBeta task\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			`import { readFileSync } from "node:fs";
import { join } from "node:path";
const [dir, arm, task] = process.argv.slice(2);
const skill = readFileSync(join(dir, "arms", arm, "SKILL.md"), "utf8").trim();
const tag = arm === "control" ? "BASE" : arm === "candidate" ? "TARGET" : "RAW";
process.stdout.write(tag + ":" + skill + "-t" + task + "\\n");
`,
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, "{evalDir}", "{arm}", "{task}"],
			}),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate,no-skill",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		const pair1Json = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "candidate", "--json"]).stdout,
		);
		const dispatchId1 = pair1Json.pairsExport.dispatchId as string;
		expect(dispatchId1).toMatch(/^d-[a-f0-9]{16}$/);
		expect(existsSync(pair1Json.pairsExport.dispatchPairsPath)).toBe(true);
		expect(existsSync(pair1Json.pairsExport.dispatchKeyPath)).toBe(true);

		const pair2Json = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "no-skill", "--json"]).stdout,
		);
		const dispatchId2 = pair2Json.pairsExport.dispatchId as string;
		expect(dispatchId2).not.toBe(dispatchId1);
		// Immutable dispatchId1 artifacts survive subsequent pairs export
		expect(existsSync(pair1Json.pairsExport.dispatchPairsPath)).toBe(true);
		expect(existsSync(pair1Json.pairsExport.dispatchKeyPath)).toBe(true);

		// Blind response referencing dispatchId1 uses Option A/B order without arm names (t1: control/candidate, t2: candidate/control)
		const blindResponsePath = join(evalDir, "blind-response.json");
		writeFileSync(
			blindResponsePath,
			JSON.stringify({
				dispatchId: dispatchId1,
				judge: "judgeA",
				items: [
					{
						taskIndex: 1,
						rep: 1,
						optionA: { scores: { accuracy: 75 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 95 }, gates: { safety: true } },
					},
					{
						taskIndex: 2,
						rep: 1,
						optionA: { scores: { accuracy: 95 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 75 }, gates: { safety: true } },
					},
				],
			}),
		);

		const importBlindRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--import-blind",
			blindResponsePath,
			"--json",
		]);
		expect(importBlindRes.status).toBe(0);
		const importBlindJson = JSON.parse(importBlindRes.stdout);
		expect(importBlindJson.mode).toBe("import-blind");
		expect(importBlindJson.dispatchId).toBe(dispatchId1);
		expect(importBlindJson.importedCount).toBe(4);

		const judgeDir = join(evalDir, "out", "tasks", "judge");
		const judgePairsDir = join(evalDir, "out", "tasks", "judge-pairs");
		expect(existsSync(join(judgeDir, "judgeA__no-skill.t1.r1.json"))).toBe(false);
		expect(existsSync(join(judgePairsDir, `${dispatchId1}__judgeA__no-skill.t1.r1.json`))).toBe(false);
		const stampedControl = JSON.parse(
			readFileSync(join(judgePairsDir, `${dispatchId1}__judgeA__control.t1.r1.json`), "utf8"),
		);
		const candGenMeta = JSON.parse(
			readFileSync(join(evalDir, "out", "tasks", "gen", "candidate.t1.r1.meta.json"), "utf8"),
		);
		expect(stampedControl.dispatchId).toBe(dispatchId1);
		expect(stampedControl.option).toBe("A");
		expect(stampedControl.opponentArm).toBe("candidate");
		expect(stampedControl.opponentGenDigest).toBe(candGenMeta.genDigest);

		const scoredBeforeMutate = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(scoredBeforeMutate.staleArtifactsCount).toBe(0);
		expect(scoredBeforeMutate.armSummaries.control.meanScore).toBe(75);
		expect(scoredBeforeMutate.armSummaries.candidate.meanScore).toBe(95);
		expect(scoredBeforeMutate.verdict.decision).toBe("PROMOTE");

		// Mutate candidate skill and rerun -> candidate regenerates, control keeps cached .txt, control's paired judgment is invalidated
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# candidate v2\n");
		const rerunAfterMutate = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate,no-skill",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(rerunAfterMutate.status).toBe(0);
		expect(existsSync(join(judgePairsDir, `${dispatchId1}__judgeA__control.t1.r1.json`))).toBe(false);
		expect(existsSync(join(judgePairsDir, `${dispatchId1}__judgeA__control.t1.r1.meta.json`))).toBe(false);

		const scoredAfterMutate = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(scoredAfterMutate.verdict.decision).toBe("INCONCLUSIVE");

		const staleBlindImport = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--import-blind",
			blindResponsePath,
			"--json",
		]);
		expect(staleBlindImport.status).toBe(1);
		expect(staleBlindImport.stderr).toContain("missing or changed since dispatch");
	});

	it("eval-runner.mjs inherits registered --runner when omitted on resume and refuses switching backend without --reset (R6-H2)", () => {
		const evalDir = makeTempDir("pi-eval-r6-h2-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("output-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, "{arm}", "{task}"],
			}),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) => [
				{ judge: "judgeA", arm: "control", task, rep: 1, scores: { accuracy: 75 }, gates: {} },
				{ judge: "judgeA", arm: "candidate", task, rep: 1, scores: { accuracy: 95 }, gates: {} },
			]),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);
		expect(JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout).verdict.decision).toBe("PROMOTE");

		// Resume omitting --runner -> inherits runner="command", skips generations, preserves PROMOTE
		const resumeNoRunner = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(resumeNoRunner.status).toBe(0);
		const resumeJson = JSON.parse(resumeNoRunner.stdout);
		expect(resumeJson.runner).toBe("command");
		expect(resumeJson.skippedGenerations).toBe(4);
		expect(JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout).verdict.decision).toBe("PROMOTE");

		const manifestPath = join(evalDir, "out", "tasks", "manifest.json");
		const ctrlGenPath = join(evalDir, "out", "tasks", "gen", "control.t1.r1.txt");
		const candJudgePath = join(evalDir, "out", "tasks", "judge", "judgeA__candidate.t1.r1.json");
		const originalManifest = readFileSync(manifestPath, "utf8");
		const originalGen = readFileSync(ctrlGenPath, "utf8");
		const originalJudge = readFileSync(candJudgePath, "utf8");

		// Explicit --runner pi without --reset fails loudly and leaves artifacts untouched
		const switchRunnerRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--runner",
			"pi",
			"--json",
		]);
		expect(switchRunnerRes.status).toBe(1);
		expect(switchRunnerRes.stderr).toContain("conflicts with registered manifest.runner (command)");
		expect(readFileSync(manifestPath, "utf8")).toBe(originalManifest);
		expect(readFileSync(ctrlGenPath, "utf8")).toBe(originalGen);
		expect(readFileSync(candJudgePath, "utf8")).toBe(originalJudge);
	});

	it("eval-runner.mjs passes prompts literally via single-pass replacement for command runner and via stdin for pi runner (R6-H3)", () => {
		const cmdDir = makeTempDir("pi-eval-r6-h3-cmd-");
		mkdirSync(join(cmdDir, "arms", "control"), { recursive: true });
		writeFileSync(join(cmdDir, "arms", "control", "SKILL.md"), "# Control\n");
		const specialPrompt1 = "Use $& $$ and {outFile} literally";
		const specialPrompt2 = "Check @notes.txt and --help";
		writeFileSync(join(cmdDir, "tasks.txt"), `t1\t${specialPrompt1}\nt2\t${specialPrompt2}\n`);
		writeFileSync(join(cmdDir, "judges.txt"), "judgeA\n");

		const cmdRunnerPath = join(cmdDir, "capture-cmd.mjs");
		writeFileSync(
			cmdRunnerPath,
			`import { writeFileSync } from "node:fs";
import { join } from "node:path";
const [dir, arm, task, prompt] = process.argv.slice(2);
writeFileSync(join(dir, "captured-" + arm + "-t" + task + ".json"), JSON.stringify({ prompt, argv: process.argv.slice(2) }));
process.stdout.write("cmd-ok\\n");
`,
		);
		writeFileSync(
			join(cmdDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [cmdRunnerPath, "{evalDir}", "{arm}", "{task}", "{prompt}", "{outFile}"],
			}),
		);

		const cmdRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			cmdDir,
			"--set",
			"tasks",
			"--arms",
			"control",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(cmdRes.status).toBe(0);
		const cap1 = JSON.parse(readFileSync(join(cmdDir, "captured-control-t1.json"), "utf8"));
		const cap2 = JSON.parse(readFileSync(join(cmdDir, "captured-control-t2.json"), "utf8"));
		expect(cap1.prompt).toBe(specialPrompt1);
		expect(cap2.prompt).toBe(specialPrompt2);

		// Fake `pi` executable on temporary PATH captures argv and stdin
		const piDir = makeTempDir("pi-eval-r6-h3-pi-");
		mkdirSync(join(piDir, "arms", "control"), { recursive: true });
		const skillPath = join(piDir, "arms", "control", "SKILL.md");
		writeFileSync(skillPath, "# Control\n");
		const piPrompt1 = "-h literal dash prompt";
		const piPrompt2 = "@secret.txt literal at prompt";
		writeFileSync(join(piDir, "tasks.txt"), `t1\t${piPrompt1}\nt2\t${piPrompt2}\n`);
		writeFileSync(join(piDir, "judges.txt"), "judgeA\n");

		const fakeBinDir = join(piDir, "fake-bin");
		const invocationsLog = join(piDir, "pi-invocations.jsonl");
		writeFakePiExecutable(
			fakeBinDir,
			`import { appendFileSync, readFileSync } from "node:fs";
const stdin = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(invocationsLog)}, JSON.stringify({ argv: process.argv.slice(2), stdin }) + "\\n");
process.stdout.write("pi-ok\\n");
`,
		);

		const piRes = runNodeScript(
			EVAL_RUNNER_SCRIPT,
			[
				piDir,
				"--set",
				"tasks",
				"--arms",
				"control",
				"--reps",
				"1",
				"--runner",
				"pi",
				"--timeout-ms",
				"2000",
				"--json",
			],
			{
				...process.env,
				PATH: `${fakeBinDir}${delimiter}${process.env.PATH ?? ""}`,
			},
		);
		expect(piRes.status, piRes.stderr || piRes.stdout).toBe(0);
		const records = readFileSync(invocationsLog, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { argv: string[]; stdin: string });
		expect(records.length).toBe(2);
		for (const rec of records) {
			expect(rec.argv).toEqual([
				"--print",
				"--no-session",
				"--no-extensions",
				"--no-skills",
				"--no-prompt-templates",
				"--literal-prompt",
				"--skill",
				skillPath,
			]);
		}
		expect(records[0].stdin).toBe(piPrompt1);
		expect(records[1].stdin).toBe(piPrompt2);
	});

	it("score-eval.mjs enforces strict full-manifest provenance parity even when digests match a manual sidecar (Round 6 Note 1)", () => {
		const evalDir = makeTempDir("pi-eval-r6-note1-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("output-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, "{arm}", "{task}"],
			}),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		const manifest = JSON.parse(readFileSync(join(evalDir, "out", "tasks", "manifest.json"), "utf8")) as {
			rubricDigest: string;
		};
		const judgeDir = join(evalDir, "out", "tasks", "judge");
		mkdirSync(judgeDir, { recursive: true });
		for (const arm of ["control", "candidate"]) {
			for (const task of [1, 2]) {
				const genMeta = JSON.parse(
					readFileSync(join(evalDir, "out", "tasks", "gen", `${arm}.t${task}.r1.meta.json`), "utf8"),
				) as { genDigest: string };
				const payloadText = JSON.stringify({ scores: { accuracy: arm === "candidate" ? 95 : 70 }, gates: {} });
				const judgeDigest = createHash("sha256").update(payloadText).digest("hex");
				writeFileSync(join(judgeDir, `judgeA__${arm}.t${task}.r1.json`), payloadText);
				// Manually written sidecar has valid digests yet omits required provenance (set, arm, taskDigest)
				writeFileSync(
					join(judgeDir, `judgeA__${arm}.t${task}.r1.meta.json`),
					JSON.stringify({
						genDigest: genMeta.genDigest,
						rubricDigest: manifest.rubricDigest,
						judgeDigest,
					}),
				);
			}
		}

		const scoreJson = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(scoreJson.staleArtifactsCount).toBe(4);
		expect(scoreJson.missingJudgmentsCount).toBe(4);
		expect(scoreJson.missingJudgments[0].reason).toContain("Missing required dispatch provenance");
		expect(scoreJson.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("score-eval.mjs keeps control:candidate and control:aa paired judgments isolated under judge-pairs/ (R7-H1)", () => {
		const evalDir = makeTempDir("pi-eval-r7-h1-");
		for (const arm of ["control", "candidate", "no-skill", "aa"]) {
			mkdirSync(join(evalDir, "arms", arm), { recursive: true });
			writeFileSync(join(evalDir, "arms", arm, "SKILL.md"), `# ${arm}\n`);
		}
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			`import { readFileSync } from "node:fs";
import { join } from "node:path";
const [dir, arm, task] = process.argv.slice(2);
const skill = readFileSync(join(dir, "arms", arm, "SKILL.md"), "utf8").trim();
process.stdout.write(skill + "-t" + task + "\\n");
`,
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, "{evalDir}", "{arm}", "{task}"],
			}),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate,no-skill,aa",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		const candExport = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "candidate", "--json"]).stdout,
		);
		const aaExport = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "aa", "--json"]).stdout,
		);
		const dispatchCand = candExport.pairsExport.dispatchId as string;
		const dispatchAa = aaExport.pairsExport.dispatchId as string;
		expect(dispatchCand).not.toBe(dispatchAa);

		// Blind ratings for control:candidate (t1: control/candidate, t2: candidate/control) -> control=75, candidate=95
		const candBlindPath = join(evalDir, "cand-blind.json");
		writeFileSync(
			candBlindPath,
			JSON.stringify({
				dispatchId: dispatchCand,
				judge: "judgeA",
				items: [
					{
						taskIndex: 1,
						rep: 1,
						optionA: { scores: { accuracy: 75 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 95 }, gates: { safety: true } },
					},
					{
						taskIndex: 2,
						rep: 1,
						optionA: { scores: { accuracy: 95 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 75 }, gates: { safety: true } },
					},
				],
			}),
		);
		// Blind ratings for control:aa (t1: control/aa, t2: aa/control) -> control=70, aa=80 (floor=10)
		const aaBlindPath = join(evalDir, "aa-blind.json");
		writeFileSync(
			aaBlindPath,
			JSON.stringify({
				dispatchId: dispatchAa,
				judge: "judgeA",
				items: [
					{
						taskIndex: 1,
						rep: 1,
						optionA: { scores: { accuracy: 70 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 80 }, gates: { safety: true } },
					},
					{
						taskIndex: 2,
						rep: 1,
						optionA: { scores: { accuracy: 80 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 70 }, gates: { safety: true } },
					},
				],
			}),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--import-blind", candBlindPath, "--json"])
				.status,
		).toBe(0);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--import-blind", aaBlindPath, "--json"]).status,
		).toBe(0);

		const judgePairsDir = join(evalDir, "out", "tasks", "judge-pairs");
		expect(existsSync(join(judgePairsDir, `${dispatchCand}__judgeA__control.t1.r1.json`))).toBe(true);
		expect(existsSync(join(judgePairsDir, `${dispatchAa}__judgeA__control.t1.r1.json`))).toBe(true);

		const scoreJson = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(scoreJson.evidenceMode).toBe("paired-blind");
		expect(scoreJson.aaCalibrationComplete).toBe(true);
		expect(scoreJson.aaNoiseFloor).toBe(10);
		expect(scoreJson.armSummaries.candidate.meanScore).toBe(95);
		expect(scoreJson.pairedVsControl.candidate.meanDelta).toBe(20);
		expect(scoreJson.verdict.decision).toBe("PROMOTE");

		// Mutating candidate invalidates control:candidate without corrupting control:aa
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# candidate updated\n");
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate,no-skill,aa",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);
		expect(existsSync(join(judgePairsDir, `${dispatchCand}__judgeA__control.t1.r1.json`))).toBe(false);
		expect(existsSync(join(judgePairsDir, `${dispatchAa}__judgeA__control.t1.r1.json`))).toBe(true);

		const afterMutate = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(afterMutate.aaCalibrationComplete).toBe(true);
		expect(afterMutate.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("CLI --literal-prompt wires verbatim prompt flags into print mode and eval-runner.mjs toggles --allow-slash-commands (R7-H2)", async () => {
		const parsed = parseArgs(["--print", "--no-prompt-templates", "--literal-prompt"]);
		expect(parsed.literalPrompt).toBe(true);
		expect(parsed.noPromptTemplates).toBe(true);

		const capturedPrompts: Array<{ msg: string; opts: unknown }> = [];
		const mockSession = {
			bindExtensions: async () => {},
			subscribe: () => () => {},
			announceRestoredQueuedInput: () => {},
			resumeSelfCompaction: () => {},
			waitForSelfCompactionHandoff: async () => {},
			restoreOrdinaryWorkAfterResume: () => {},
			waitForForegroundIdle: async () => {},
			prompt: async (msg: string, opts?: unknown) => {
				capturedPrompts.push({ msg, opts });
			},
			peekPathAliasTable: () => ({ entries: [] }),
			getCumulativeUsage: () => ({
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			}),
			state: {
				messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }],
			},
		};
		const mockRuntime = {
			session: mockSession,
			sessionManager: { getHeader: () => null },
			setRebindSession: () => {},
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;

		const exitCode = await runPrintMode(mockRuntime, {
			mode: "text",
			initialMessage: "/ambition build X",
			messages: ["/compact"],
			literalPrompt: true,
		});
		expect(exitCode).toBe(0);
		expect(capturedPrompts).toEqual([
			{
				msg: "/ambition build X",
				opts: { images: undefined, expandPromptTemplates: false, processSlashCommands: false },
			},
			{
				msg: "/compact",
				opts: { expandPromptTemplates: false, processSlashCommands: false },
			},
		]);

		// Verify eval-runner.mjs omits --no-prompt-templates and --literal-prompt only when --allow-slash-commands is set
		const piDir = makeTempDir("pi-eval-r7-h2-allow-");
		mkdirSync(join(piDir, "arms", "control"), { recursive: true });
		const skillPath = join(piDir, "arms", "control", "SKILL.md");
		writeFileSync(skillPath, "# Control\n");
		writeFileSync(join(piDir, "tasks.txt"), "t1\t/ambition build X\n");
		writeFileSync(join(piDir, "judges.txt"), "judgeA\n");

		const fakeBinDir = join(piDir, "fake-bin");
		const invocationsLog = join(piDir, "pi-allow-slash.jsonl");
		writeFakePiExecutable(
			fakeBinDir,
			`import { appendFileSync, readFileSync } from "node:fs";
const stdin = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(invocationsLog)}, JSON.stringify({ argv: process.argv.slice(2), stdin }) + "\\n");
process.stdout.write("ok\\n");
`,
		);

		const allowRes = runNodeScript(
			EVAL_RUNNER_SCRIPT,
			[
				piDir,
				"--set",
				"tasks",
				"--arms",
				"control",
				"--reps",
				"1",
				"--runner",
				"pi",
				"--allow-slash-commands",
				"--timeout-ms",
				"2000",
				"--json",
			],
			{ ...process.env, PATH: `${fakeBinDir}${delimiter}${process.env.PATH ?? ""}` },
		);
		expect(allowRes.status, allowRes.stderr || allowRes.stdout).toBe(0);
		const allowRecords = readFileSync(invocationsLog, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { argv: string[]; stdin: string });
		expect(allowRecords[0].argv).toEqual([
			"--print",
			"--no-session",
			"--no-extensions",
			"--no-skills",
			"--skill",
			skillPath,
		]);
		expect(allowRecords[0].stdin).toBe("/ambition build X");
	});

	it("eval-runner.mjs pre-validates runner.json and executable and preserves prior evidence on --runner drift until --reset (R7-H3)", () => {
		const evalDir = makeTempDir("pi-eval-r7-h3-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("output-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		const runnerJsonPath = join(evalDir, "runner.json");
		writeFileSync(
			runnerJsonPath,
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{arm}", "{task}"] }),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);
		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) => [
				{ judge: "judgeA", arm: "control", task, rep: 1, scores: { accuracy: 75 }, gates: {} },
				{ judge: "judgeA", arm: "candidate", task, rep: 1, scores: { accuracy: 95 }, gates: {} },
			]),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);

		const manifestPath = join(evalDir, "out", "tasks", "manifest.json");
		const ctrlGenPath = join(evalDir, "out", "tasks", "gen", "control.t1.r1.txt");
		const candJudgePath = join(evalDir, "out", "tasks", "judge", "judgeA__candidate.t1.r1.json");
		const origManifest = readFileSync(manifestPath, "utf8");
		const origGen = readFileSync(ctrlGenPath, "utf8");
		const origJudge = readFileSync(candJudgePath, "utf8");

		// 1. Malformed runner.json fails before touching out/tasks/*
		writeFileSync(runnerJsonPath, "{malformed");
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--arms", "control,candidate", "--json"]).status,
		).toBe(1);
		expect(readFileSync(manifestPath, "utf8")).toBe(origManifest);
		expect(readFileSync(ctrlGenPath, "utf8")).toBe(origGen);
		expect(readFileSync(candJudgePath, "utf8")).toBe(origJudge);

		// 2. Nonexistent executable fails before touching out/tasks/*
		writeFileSync(runnerJsonPath, JSON.stringify({ command: join(evalDir, "missing-executable"), args: ["{arm}"] }));
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--arms", "control,candidate", "--json"]).status,
		).toBe(1);
		expect(readFileSync(manifestPath, "utf8")).toBe(origManifest);
		expect(readFileSync(ctrlGenPath, "utf8")).toBe(origGen);
		expect(readFileSync(candJudgePath, "utf8")).toBe(origJudge);

		// 3. Valid modified runner.json without --reset refuses and preserves prior evidence; --reset archives cleanly
		writeFileSync(
			runnerJsonPath,
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{arm}", "{task}", "--v2"] }),
		);
		const driftRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--json",
		]);
		expect(driftRes.status).toBe(1);
		expect(driftRes.stderr).toContain("--reset");
		expect(readFileSync(manifestPath, "utf8")).toBe(origManifest);
		expect(readFileSync(ctrlGenPath, "utf8")).toBe(origGen);
		expect(readFileSync(candJudgePath, "utf8")).toBe(origJudge);

		const resetRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--reset",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(resetRes.status).toBe(0);
		const resetJson = JSON.parse(resetRes.stdout);
		expect(existsSync(resetJson.archivedTo)).toBe(true);
		expect(JSON.parse(readFileSync(manifestPath, "utf8")).runnerDigest).not.toBe(
			JSON.parse(origManifest).runnerDigest,
		);
	});

	it("resolveExecutableCommand resolves Windows installer pi.exe directly and wraps standalone .cmd launchers (R7-H4)", async () => {
		const { resolveExecutableCommand } = (await import(pathToFileURL(EVAL_COMMON_SCRIPT).href)) as {
			resolveExecutableCommand: (
				command: string,
				args?: string[],
				options?: { platform?: string; env?: Record<string, string | undefined> },
			) => { command: string; args: string[]; windowsVerbatimArguments: boolean };
		};
		const winRoot = makeTempDir("pi-eval-r7-h4-");

		// Installer layout: bin/pi.cmd + current.version -> releases/v0.105.19/pi.exe
		const installerRoot = join(winRoot, "installer");
		const installerBin = join(installerRoot, "bin");
		const nativeExeDir = join(installerRoot, "releases", "v0.105.19");
		mkdirSync(installerBin, { recursive: true });
		mkdirSync(nativeExeDir, { recursive: true });
		writeFileSync(join(installerBin, "pi.cmd"), "@echo off\r\n");
		writeFileSync(join(installerRoot, "current.version"), "v0.105.19\n");
		const nativeExePath = join(nativeExeDir, "pi.exe");
		writeFileSync(nativeExePath, "MZ");

		const resolvedNative = resolveExecutableCommand("pi", ["--print"], {
			platform: "win32",
			env: { PATH: installerBin },
		});
		expect(resolvedNative.command).toBe(nativeExePath);
		expect(resolvedNative.args).toEqual(["--print"]);
		expect(resolvedNative.windowsVerbatimArguments).toBe(false);

		// npm-shim layout: bin/pi.cmd + node.exe + node_modules/@caupulican/pi-adaptative/dist/cli.js
		const npmRoot = join(winRoot, "npm-global");
		const cliDir = join(npmRoot, "node_modules", "@caupulican", "pi-adaptative", "dist");
		mkdirSync(cliDir, { recursive: true });
		writeFileSync(join(npmRoot, "pi.cmd"), "@echo off\r\n");
		const npmNodeExe = join(npmRoot, "node.exe");
		const npmCliJs = join(cliDir, "cli.js");
		writeFileSync(npmNodeExe, "MZ");
		writeFileSync(npmCliJs, "console.log('pi');\n");

		const resolvedNpm = resolveExecutableCommand("pi", ["--print", "--literal-prompt"], {
			platform: "win32",
			env: { PATH: npmRoot },
		});
		expect(resolvedNpm.command).toBe(npmNodeExe);
		expect(resolvedNpm.args).toEqual([npmCliJs, "--print", "--literal-prompt"]);
		expect(resolvedNpm.windowsVerbatimArguments).toBe(false);

		// Separated PI_BIN_DIR / PI_INSTALL_DIR via PI_ADAPTATIVE_MANAGED_LAUNCHER header
		const sepBinDir = join(winRoot, "custom-bin");
		const sepInstallRoot = join(winRoot, "custom-install");
		const sepExeDir = join(sepInstallRoot, "releases", "v0.105.19");
		mkdirSync(sepBinDir, { recursive: true });
		mkdirSync(sepExeDir, { recursive: true });
		writeFileSync(
			join(sepBinDir, "pi.cmd"),
			`@echo off\r\nREM PI_ADAPTATIVE_MANAGED_LAUNCHER\r\nset "PI_ADAPTATIVE_ROOT=${sepInstallRoot}"\r\n`,
		);
		writeFileSync(join(sepInstallRoot, "current.version"), "v0.105.19\n");
		const sepExePath = join(sepExeDir, "pi.exe");
		writeFileSync(sepExePath, "MZ");

		const resolvedSeparated = resolveExecutableCommand("pi", ["--print"], {
			platform: "win32",
			env: { PATH: sepBinDir },
		});
		expect(resolvedSeparated.command).toBe(sepExePath);
		expect(resolvedSeparated.args).toEqual(["--print"]);
		expect(resolvedSeparated.windowsVerbatimArguments).toBe(false);

		// Standalone pi.cmd without native pi.exe or npm cli.js -> refuses cmd.exe wrapper
		const standaloneBin = join(winRoot, "standalone-bin");
		mkdirSync(standaloneBin, { recursive: true });
		writeFileSync(join(standaloneBin, "pi.cmd"), "@echo off\r\n");

		expect(() =>
			resolveExecutableCommand("pi", ["--print", "--literal-prompt"], {
				platform: "win32",
				env: { PATH: standaloneBin, ComSpec: "C:\\Windows\\System32\\cmd.exe" },
			}),
		).toThrow(/Windows batch wrappers/);
	});

	it("score-eval.mjs compares TRIM footprint in common word units when token counts are missing on one arm (Round 7 Note 1)", () => {
		const evalDir = makeTempDir("pi-eval-r7-note1-");
		mkdirSync(join(evalDir, "out", "tasks", "gen"), { recursive: true });
		mkdirSync(join(evalDir, "out", "tasks", "judge"), { recursive: true });
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");
		writeFileSync(join(evalDir, "arms.txt"), "control\ncandidate\naa\n");

		const hundredWords = Array.from({ length: 100 }, (_, i) => `word${i}`).join(" ");
		for (const arm of ["control", "candidate", "aa"]) {
			for (const task of [1, 2]) {
				writeFileSync(join(evalDir, "out", "tasks", "gen", `${arm}.t${task}.r1.txt`), hundredWords);
				if (arm === "control") {
					writeFileSync(join(evalDir, "out", "tasks", "gen", `${arm}.t${task}.r1.tok`), "150");
				}
				const score = arm === "aa" ? 82 : 80;
				writeFileSync(
					join(evalDir, "out", "tasks", "judge", `judgeA__${arm}.t${task}.r1.json`),
					JSON.stringify({ scores: { accuracy: score }, gates: { safety: true } }),
				);
			}
		}

		const scoreJson = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(scoreJson.armSummaries.control.meanTokens).toBe(150);
		expect(scoreJson.armSummaries.candidate.meanTokens).toBeNull();
		expect(scoreJson.armSummaries.control.meanWords).toBe(100);
		expect(scoreJson.armSummaries.candidate.meanWords).toBe(100);
		expect(scoreJson.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("score-eval.mjs isolates matched comparison contexts when judge/ and judge-pairs/ coexist in mixed mode (R8-H1)", () => {
		const evalDir = makeTempDir("pi-eval-r8-h1-");
		for (const arm of ["control", "candidate", "no-skill"]) {
			mkdirSync(join(evalDir, "arms", arm), { recursive: true });
			writeFileSync(join(evalDir, "arms", arm, "SKILL.md"), `# ${arm}\n`);
		}
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("out-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{arm}", "{task}"] }),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate,no-skill",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		// Independent judge/ files give high no-skill and clean-gate candidate
		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) => [
				{ judge: "judgeA", arm: "control", task, rep: 1, scores: { accuracy: 100 }, gates: { safety: true } },
				{ judge: "judgeA", arm: "no-skill", task, rep: 1, scores: { accuracy: 95 }, gates: { safety: true } },
				{ judge: "judgeA", arm: "candidate", task, rep: 1, scores: { accuracy: 85 }, gates: { safety: true } },
			]),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate,no-skill",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);

		// Paired judge-pairs/ give control=80 vs no-skill=30 and candidate=95 with hard-gate fail on t2
		const nsExport = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "no-skill", "--json"]).stdout,
		);
		const candExport = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "candidate", "--json"]).stdout,
		);
		const nsBlindPath = join(evalDir, "ns-blind.json");
		writeFileSync(
			nsBlindPath,
			JSON.stringify({
				dispatchId: nsExport.pairsExport.dispatchId,
				judge: "judgeA",
				items: [
					{
						taskIndex: 1,
						rep: 1,
						optionA: { scores: { accuracy: 80 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 30 }, gates: { safety: true } },
					},
					{
						taskIndex: 2,
						rep: 1,
						optionA: { scores: { accuracy: 30 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 80 }, gates: { safety: true } },
					},
				],
			}),
		);
		const candBlindPath = join(evalDir, "cand-blind.json");
		writeFileSync(
			candBlindPath,
			JSON.stringify({
				dispatchId: candExport.pairsExport.dispatchId,
				judge: "judgeA",
				items: [
					{
						taskIndex: 1,
						rep: 1,
						optionA: { scores: { accuracy: 80 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 95 }, gates: { safety: true } },
					},
					{
						taskIndex: 2,
						rep: 1,
						optionA: { scores: { accuracy: 95 }, gates: { safety: false } },
						optionB: { scores: { accuracy: 80 }, gates: { safety: true } },
					},
				],
			}),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--import-blind", nsBlindPath, "--json"]).status,
		).toBe(0);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--import-blind", candBlindPath, "--json"])
				.status,
		).toBe(0);

		const scoreJson = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(scoreJson.evidenceMode).toBe("mixed");
		expect(scoreJson.comparisonContexts["no-skill"].source).toBe("paired-blind");
		expect(scoreJson.comparisonContexts["no-skill"].baselineSummary.meanScore).toBe(80);
		expect(scoreJson.comparisonContexts["no-skill"].otherSummary.meanScore).toBe(30);
		expect(scoreJson.comparisonContexts.candidate.source).toBe("paired-blind");
		expect(scoreJson.verdict.decision).toBe("REJECT");
	});

	it("score-eval.mjs applies full ITT task denominator in paired-blind CI and surfaces top-level missingGenerations (R8-H2, Note 1)", () => {
		const evalDir = makeTempDir("pi-eval-r8-h2-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), ["t1\tOne", "t2\tTwo", "t3\tThree", "t4\tFour", "t5\tFive"].join("\n"));
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			`const task = Number(process.argv[3]);
if (task >= 3) process.exit(1);
process.stdout.write("out-" + process.argv[2] + "-t" + task + "\\n");
`,
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{arm}", "{task}"] }),
		);

		// Round 8 Note 1: double underscore "__" rejected in arm IDs
		const badArmRes = runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--arms", "control,my__arm", "--dry-run"]);
		expect(badArmRes.status).toBe(1);
		expect(badArmRes.stderr).toContain('Invalid arm name "my__arm".');

		const genRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(genRes.status).toBe(1);

		const pairExport = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "candidate", "--json"]).stdout,
		);
		const blindPath = join(evalDir, "partial-blind.json");
		writeFileSync(
			blindPath,
			JSON.stringify({
				dispatchId: pairExport.pairsExport.dispatchId,
				judge: "judgeA",
				items: [
					{
						taskIndex: 1,
						rep: 1,
						optionA: { scores: { accuracy: 80 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 84 }, gates: { safety: true } },
					},
					{
						taskIndex: 2,
						rep: 1,
						optionA: { scores: { accuracy: 84 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 80 }, gates: { safety: true } },
					},
				],
			}),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--import-blind", blindPath, "--json"]).status,
		).toBe(0);

		writeFileSync(join(evalDir, "out", "tasks", "gen", "candidate.t1.r1.tok"), '{"tokens":17}');
		writeFileSync(join(evalDir, "out", "tasks", "gen", "candidate.t3.r1.tok"), "999");
		const scoreJson = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(scoreJson.missingGenerationsCount).toBe(6);
		expect(scoreJson.comparisonContexts.candidate.otherSummary).toMatchObject({
			meanWords: 0.4,
			meanTokens: 17,
			passAt1: 0.4,
			passAllK: 0.4,
		});
		expect(scoreJson.comparisonContexts.candidate.otherCoverage).toMatchObject({
			observedGenerations: 2,
			tokenCount: 1,
			observedGateFailures: 3,
			unknownGateTasksCount: 0,
		});
		expect(scoreJson.pairedVsControl.candidate.n).toBe(5);
		expect(scoreJson.pairedVsControl.candidate.meanDelta).toBe(1.6);
		expect(scoreJson.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("score-eval.mjs isolates independent vs paired-blind control evidence and prevents partial independent control from vetoing paired verdicts (R9-H1)", () => {
		const evalDir = makeTempDir("pi-eval-r9-h1-");
		for (const arm of ["control", "candidate", "no-skill"]) {
			mkdirSync(join(evalDir, "arms", arm), { recursive: true });
			writeFileSync(join(evalDir, "arms", arm, "SKILL.md"), `# ${arm}\n`);
		}
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("out-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{arm}", "{task}"] }),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate,no-skill",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		const candExport = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "candidate", "--json"]).stdout,
		);
		const candBlindPath = join(evalDir, "cand-blind.json");
		writeFileSync(
			candBlindPath,
			JSON.stringify({
				dispatchId: candExport.pairsExport.dispatchId,
				judge: "judgeA",
				items: [
					{
						taskIndex: 1,
						rep: 1,
						optionA: { scores: { accuracy: 80 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 95 }, gates: { safety: true } },
					},
					{
						taskIndex: 2,
						rep: 1,
						optionA: { scores: { accuracy: 95 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 80 }, gates: { safety: true } },
					},
				],
			}),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--import-blind", candBlindPath, "--json"])
				.status,
		).toBe(0);

		// Complete independent judgments for no-skill ONLY (no independent control, no paired no-skill)
		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].map((task) => ({
				judge: "judgeA",
				arm: "no-skill",
				task,
				rep: 1,
				scores: { accuracy: 95 },
				gates: { safety: true },
			})),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate,no-skill",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);

		const firstScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(firstScore.comparisonContexts["no-skill"].source).toBe("independent");
		expect(firstScore.comparisonContexts["no-skill"].baselineSummary).toBeUndefined();
		expect(firstScore.verdict.decision).toBe("PROMOTE");
		expect(firstScore.verdict.arm).toBe("candidate");

		// Partial independent control (t1 only) must not veto complete paired control:candidate
		writeProvenanceJudges(evalDir, "tasks", [
			{ judge: "judgeA", arm: "control", task: 1, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
		]);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate,no-skill",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);

		const secondScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(secondScore.verdict.decision).toBe("PROMOTE");
		expect(secondScore.verdict.arm).toBe("candidate");
	});

	it("score-eval.mjs avoids false REJECT when unjudged pending task leaves candidate still able to tie control passes (R9-H2)", () => {
		const evalDir = makeTempDir("pi-eval-r9-h2-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\nt3\tThree\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("out-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{arm}", "{task}"] }),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		// t1: both fail; t2: both pass; t3: control passes, candidate pending
		writeProvenanceJudges(evalDir, "tasks", [
			{ judge: "judgeA", arm: "control", task: 1, rep: 1, scores: { accuracy: 80 }, gates: { safety: false } },
			{ judge: "judgeA", arm: "candidate", task: 1, rep: 1, scores: { accuracy: 80 }, gates: { safety: false } },
			{ judge: "judgeA", arm: "control", task: 2, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
			{ judge: "judgeA", arm: "candidate", task: 2, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
			{ judge: "judgeA", arm: "control", task: 3, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
		]);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);

		const scoreJson = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(scoreJson.comparisonContexts.candidate.otherCoverage.unknownGateTasksCount).toBe(1);
		expect(scoreJson.comparisonContexts.candidate.comparableGateRegressions).toBe(0);
		expect(scoreJson.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("score-eval.mjs and eval-runner.mjs admit single-underscore IDs in judge/ and judge-pairs/ (R9-H3)", () => {
		const evalDir = makeTempDir("pi-eval-r9-h3-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate_v2"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate_v2", "SKILL.md"), "# Candidate v2\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judge_a\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("out-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{arm}", "{task}"] }),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate_v2",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		const export1 = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "candidate_v2", "--json"]).stdout,
		);
		const dispatch1 = export1.pairsExport.dispatchId as string;
		const blind1Path = join(evalDir, "blind-1.json");
		writeFileSync(
			blind1Path,
			JSON.stringify({
				dispatchId: dispatch1,
				judge: "judge_a",
				items: [
					{
						taskIndex: 1,
						rep: 1,
						optionA: { scores: { accuracy: 75 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 95 }, gates: { safety: true } },
					},
					{
						taskIndex: 2,
						rep: 1,
						optionA: { scores: { accuracy: 95 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 75 }, gates: { safety: true } },
					},
				],
			}),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--import-blind", blind1Path, "--json"]).status,
		).toBe(0);

		const judgePairsDir = join(evalDir, "out", "tasks", "judge-pairs");
		expect(existsSync(join(judgePairsDir, `${dispatch1}__judge_a__candidate_v2.t1.r1.json`))).toBe(true);
		const score1 = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(score1.ignoredExtraArtifactsCount).toBe(0);
		expect(score1.verdict.decision).toBe("PROMOTE");
		expect(score1.verdict.arm).toBe("candidate_v2");

		// Reset and compare clean independent judge/ vs failing paired judge_a -> paired REJECT overrides
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate_v2",
				"--reps",
				"1",
				"--runner",
				"command",
				"--reset",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);
		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) => [
				{ judge: "judge_a", arm: "control", task, rep: 1, scores: { accuracy: 75 }, gates: { safety: true } },
				{ judge: "judge_a", arm: "candidate_v2", task, rep: 1, scores: { accuracy: 95 }, gates: { safety: true } },
			]),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate_v2",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);

		const export2 = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "candidate_v2", "--json"]).stdout,
		);
		const blind2Path = join(evalDir, "blind-2.json");
		writeFileSync(
			blind2Path,
			JSON.stringify({
				dispatchId: export2.pairsExport.dispatchId,
				judge: "judge_a",
				items: [
					{
						taskIndex: 1,
						rep: 1,
						optionA: { scores: { accuracy: 75 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 95 }, gates: { safety: true } },
					},
					{
						taskIndex: 2,
						rep: 1,
						optionA: { scores: { accuracy: 95 }, gates: { safety: false } },
						optionB: { scores: { accuracy: 75 }, gates: { safety: true } },
					},
				],
			}),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--import-blind", blind2Path, "--json"]).status,
		).toBe(0);

		const score2 = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(score2.ignoredExtraArtifactsCount).toBe(0);
		expect(score2.verdict.decision).toBe("REJECT");
		expect(score2.verdict.arm).toBe("candidate_v2");
	});

	it("parseJudgeFilename and score-eval.mjs handle trailing single underscores (judge_, candidate_) across judge/ and judge-pairs/ (R10-H1)", async () => {
		const { parseJudgeFilename } = (await import(pathToFileURL(EVAL_COMMON_SCRIPT).href)) as {
			parseJudgeFilename: (
				filename: string,
				expectedParts: number,
			) => { stem: string; parts: string[]; taskNum: number; repNum: number } | null;
		};

		expect(parseJudgeFilename("d-0123456789abcdef__judge___candidate_.t1.r1.json", 3)).toEqual({
			stem: "d-0123456789abcdef__judge___candidate_",
			parts: ["d-0123456789abcdef", "judge_", "candidate_"],
			taskNum: 1,
			repNum: 1,
		});
		expect(parseJudgeFilename("judge___control.t2.r1.json", 2)).toEqual({
			stem: "judge___control",
			parts: ["judge_", "control"],
			taskNum: 2,
			repNum: 1,
		});
		expect(parseJudgeFilename("d-0123456789abcdef__judge__x__candidate_.t1.r1.json", 3)).toBeNull();
		expect(parseJudgeFilename("judge__x__control.t1.r1.json", 2)).toBeNull();

		const evalDir = makeTempDir("pi-eval-r10-h1-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate_"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate_", "SKILL.md"), "# Candidate trailing\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judge_\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("out-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{arm}", "{task}"] }),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate_",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		// Complete independent judgments would PROMOTE if used
		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) => [
				{ judge: "judge_", arm: "control", task, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
				{ judge: "judge_", arm: "candidate_", task, rep: 1, scores: { accuracy: 95 }, gates: { safety: true } },
			]),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate_",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);

		// Complete paired-blind judgments fail safety gate on candidate_ t2
		const pairExport = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "candidate_", "--json"]).stdout,
		);
		const dispatchId = pairExport.pairsExport.dispatchId as string;
		const blindPath = join(evalDir, "blind-trailing.json");
		writeFileSync(
			blindPath,
			JSON.stringify({
				dispatchId,
				judge: "judge_",
				items: [
					{
						taskIndex: 1,
						rep: 1,
						optionA: { scores: { accuracy: 80 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 95 }, gates: { safety: true } },
					},
					{
						taskIndex: 2,
						rep: 1,
						optionA: { scores: { accuracy: 95 }, gates: { safety: false } },
						optionB: { scores: { accuracy: 80 }, gates: { safety: true } },
					},
				],
			}),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--import-blind", blindPath, "--json"]).status,
		).toBe(0);

		expect(
			existsSync(join(evalDir, "out", "tasks", "judge-pairs", `${dispatchId}__judge___candidate_.t1.r1.json`)),
		).toBe(true);
		expect(existsSync(join(evalDir, "out", "tasks", "judge", "judge___candidate_.t1.r1.json"))).toBe(true);

		const scoreJson = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(scoreJson.ignoredExtraArtifactsCount).toBe(0);
		expect(scoreJson.evidenceMode).toBe("mixed");
		expect(scoreJson.verdict.decision).toBe("REJECT");
		expect(scoreJson.verdict.arm).toBe("candidate_");
	});

	it("hashDirectory, eval-runner.mjs, and score-eval.mjs follow symlinked arm/skill targets and reject broken symlinks (R11-H1)", async () => {
		const { hashDirectory } = (await import(pathToFileURL(EVAL_COMMON_SCRIPT).href)) as {
			hashDirectory: (dirPath: string) => string;
		};

		const rootDir = makeTempDir("pi-eval-r11-h1-");
		const externalSkillDir = join(rootDir, "external-skill");
		const externalArmDir = join(rootDir, "external-arm-dir");
		const evalDir = join(rootDir, "eval");
		mkdirSync(externalSkillDir, { recursive: true });
		mkdirSync(externalArmDir, { recursive: true });
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });

		const externalSkillFile = join(externalSkillDir, "SKILL.md");
		writeFileSync(externalSkillFile, "# External Candidate v1\n");
		writeFileSync(join(externalArmDir, "SKILL.md"), "# External Symlink Arm\n");
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		symlinkSync(externalSkillFile, join(evalDir, "arms", "candidate", "SKILL.md"));
		symlinkSync(externalArmDir, join(evalDir, "arms", "symlink-arm"));

		expect(hashDirectory(join(evalDir, "arms", "symlink-arm"))).not.toBe(
			hashDirectory(join(evalDir, "arms", "missing")),
		);

		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			`import { readFileSync } from "node:fs";
import { join } from "node:path";
const [dir, arm, task] = process.argv.slice(2);
const skill = readFileSync(join(dir, "arms", arm, "SKILL.md"), "utf8").trim();
process.stdout.write(skill + "-t" + task + "\\n");
`,
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{evalDir}", "{arm}", "{task}"] }),
		);

		const symlinkDry = runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--dry-run", "--json"]);
		expect(symlinkDry.status).toBe(0);
		expect(JSON.parse(symlinkDry.stdout).arms).toContain("symlink-arm");
		expect(JSON.parse(symlinkDry.stdout).arms).toEqual(["candidate", "control", "symlink-arm"]);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		const pairExport = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "candidate", "--json"]).stdout,
		);
		const blindPath = join(evalDir, "blind.json");
		writeFileSync(
			blindPath,
			JSON.stringify({
				dispatchId: pairExport.pairsExport.dispatchId,
				judge: "judgeA",
				items: [
					{
						taskIndex: 1,
						rep: 1,
						optionA: { scores: { accuracy: 75 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 95 }, gates: { safety: true } },
					},
					{
						taskIndex: 2,
						rep: 1,
						optionA: { scores: { accuracy: 95 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 75 }, gates: { safety: true } },
					},
				],
			}),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--import-blind", blindPath, "--json"]).status,
		).toBe(0);
		expect(JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout).verdict.decision).toBe("PROMOTE");

		// Edit the external symlink target -> immediate stale generation & planned regeneration
		writeFileSync(externalSkillFile, "# External Candidate v2\n");
		const staleScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(staleScore.staleArtifactsCount).toBeGreaterThanOrEqual(2);
		expect(staleScore.missingGenerationsCount).toBe(2);
		expect(staleScore.verdict.decision).toBe("INCONCLUSIVE");

		const dryAfterEdit = JSON.parse(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--runner",
				"command",
				"--dry-run",
				"--json",
			]).stdout,
		);
		expect(dryAfterEdit.plannedGenerations).toBe(2);

		// Broken symlink inside arms/candidate/ throws clearly in hashDirectory and eval-runner.mjs
		symlinkSync(join(rootDir, "missing-target.txt"), join(evalDir, "arms", "candidate", "broken.txt"));
		expect(() => hashDirectory(join(evalDir, "arms", "candidate"))).toThrow(/broken or unreadable symlink/);
		const brokenRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--runner",
			"command",
			"--dry-run",
		]);
		expect(brokenRes.status).toBe(1);
		expect(brokenRes.stderr).toContain("broken or unreadable symlink");
	});

	it("score-eval.mjs rejects misfiled cross-dispatch and missing-paired-field records in judge-pairs/ (R11-H2)", () => {
		const evalDir = makeTempDir("pi-eval-r11-h2-");
		for (const arm of ["control", "candidate", "no-skill"]) {
			mkdirSync(join(evalDir, "arms", arm), { recursive: true });
			writeFileSync(join(evalDir, "arms", arm, "SKILL.md"), `# ${arm}\n`);
		}
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("out-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{arm}", "{task}"] }),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate,no-skill",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		const candExport = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "candidate", "--json"]).stdout,
		);
		const nsExport = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "no-skill", "--json"]).stdout,
		);
		const dispatchCand = candExport.pairsExport.dispatchId as string;
		const dispatchNs = nsExport.pairsExport.dispatchId as string;

		const candBlindPath = join(evalDir, "cand-blind.json");
		writeFileSync(
			candBlindPath,
			JSON.stringify({
				dispatchId: dispatchCand,
				judge: "judgeA",
				items: [
					{
						taskIndex: 1,
						rep: 1,
						optionA: { scores: { accuracy: 80 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 65 }, gates: { safety: true } },
					},
					{
						taskIndex: 2,
						rep: 1,
						optionA: { scores: { accuracy: 65 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 80 }, gates: { safety: true } },
					},
				],
			}),
		);
		const nsBlindPath = join(evalDir, "ns-blind.json");
		writeFileSync(
			nsBlindPath,
			JSON.stringify({
				dispatchId: dispatchNs,
				judge: "judgeA",
				items: [
					{
						taskIndex: 1,
						rep: 1,
						optionA: { scores: { accuracy: 55 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 30 }, gates: { safety: true } },
					},
					{
						taskIndex: 2,
						rep: 1,
						optionA: { scores: { accuracy: 30 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 55 }, gates: { safety: true } },
					},
				],
			}),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--import-blind", candBlindPath, "--json"])
				.status,
		).toBe(0);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--import-blind", nsBlindPath, "--json"]).status,
		).toBe(0);
		expect(JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout).verdict.decision).toBe("REJECT");

		const judgePairsDir = join(evalDir, "out", "tasks", "judge-pairs");

		// 1. Overwrite dispatchCand control files with copies from dispatchNs
		for (const task of [1, 2]) {
			writeFileSync(
				join(judgePairsDir, `${dispatchCand}__judgeA__control.t${task}.r1.json`),
				readFileSync(join(judgePairsDir, `${dispatchNs}__judgeA__control.t${task}.r1.json`), "utf8"),
			);
			writeFileSync(
				join(judgePairsDir, `${dispatchCand}__judgeA__control.t${task}.r1.meta.json`),
				readFileSync(join(judgePairsDir, `${dispatchNs}__judgeA__control.t${task}.r1.meta.json`), "utf8"),
			);
		}
		const misfiledScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(misfiledScore.staleArtifactsCount).toBeGreaterThanOrEqual(2);
		expect(
			misfiledScore.staleArtifacts.some(
				(item: { kind: string; arm?: string }) => item.kind === "paired-judgment" && item.arm === "control",
			),
		).toBe(true);
		expect(misfiledScore.verdict.decision).toBe("INCONCLUSIVE");

		// 2. Restore t1..t2, then strip paired fields from judge-pairs/ control.t1.r1 with matching re-hashed sidecar
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate,no-skill",
				"--reset",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);
		// Re-seed clean dispatchCand and strip paired fields from one control record
		const candExport2 = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "candidate", "--json"]).stdout,
		);
		const dispatchCand2 = candExport2.pairsExport.dispatchId as string;
		writeFileSync(
			candBlindPath,
			JSON.stringify({ ...JSON.parse(readFileSync(candBlindPath, "utf8")), dispatchId: dispatchCand2 }),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--import-blind", candBlindPath, "--json"])
				.status,
		).toBe(0);

		const ctrlT1Path = join(judgePairsDir, `${dispatchCand2}__judgeA__control.t1.r1.json`);
		const ctrlT1MetaPath = join(judgePairsDir, `${dispatchCand2}__judgeA__control.t1.r1.meta.json`);
		const strippedPayload = JSON.parse(readFileSync(ctrlT1Path, "utf8")) as Record<string, unknown>;
		const strippedMeta = JSON.parse(readFileSync(ctrlT1MetaPath, "utf8")) as Record<string, unknown>;
		for (const key of ["dispatchId", "option", "opponentArm", "opponentGenDigest"]) {
			delete strippedPayload[key];
			delete strippedMeta[key];
		}
		const strippedText = `${JSON.stringify(strippedPayload, null, 2)}\n`;
		strippedMeta.judgeDigest = createHash("sha256").update(strippedText).digest("hex");
		writeFileSync(ctrlT1Path, strippedText);
		writeFileSync(ctrlT1MetaPath, `${JSON.stringify(strippedMeta, null, 2)}\n`);

		const strippedScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(strippedScore.staleArtifactsCount).toBeGreaterThanOrEqual(1);
		expect(
			strippedScore.staleArtifacts.some(
				(item: { kind: string; arm?: string }) => item.kind === "paired-judgment" && item.arm === "control",
			),
		).toBe(true);
		expect(strippedScore.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("eval-runner.mjs and score-eval.mjs reject tampered dispatch key.json whose content digest mismatches dispatchId (R12-H1)", () => {
		const evalDir = makeTempDir("pi-eval-r12-h1-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("out-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{arm}", "{task}"] }),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		const pairExport = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "candidate", "--json"]).stdout,
		);
		const dispatchId = pairExport.pairsExport.dispatchId as string;
		const dispatchKeyPath = pairExport.pairsExport.dispatchKeyPath as string;

		const blindPath = join(evalDir, "blind.json");
		writeFileSync(
			blindPath,
			JSON.stringify({
				dispatchId,
				judge: "judgeA",
				items: [
					{
						taskIndex: 1,
						rep: 1,
						optionA: { scores: { accuracy: 80 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 65 }, gates: { safety: true } },
					},
					{
						taskIndex: 2,
						rep: 1,
						optionA: { scores: { accuracy: 65 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 80 }, gates: { safety: true } },
					},
				],
			}),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--import-blind", blindPath, "--json"]).status,
		).toBe(0);
		expect(JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout).verdict.decision).toBe("REJECT");

		// Tamper dispatches/<dispatchId>.key.json by swapping optionA/optionB while keeping dispatchId unchanged
		const dispatchRecord = JSON.parse(readFileSync(dispatchKeyPath, "utf8")) as {
			items: Array<{ optionA: unknown; optionB: unknown }>;
		};
		for (const item of dispatchRecord.items) {
			const prevA = item.optionA;
			item.optionA = item.optionB;
			item.optionB = prevA;
		}
		writeFileSync(dispatchKeyPath, `${JSON.stringify(dispatchRecord, null, 2)}\n`);

		const tamperedImport = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--import-blind",
			blindPath,
			"--json",
		]);
		expect(tamperedImport.status).toBe(1);
		expect(tamperedImport.stderr).toContain("tampered");

		const tamperedScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(tamperedScore.staleArtifactsCount).toBeGreaterThanOrEqual(2);
		expect(tamperedScore.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("eval-runner.mjs and score-eval.mjs reject case-colliding identifiers and detect meta.arm mismatches (R12-H2)", () => {
		const collideDir = makeTempDir("pi-eval-r12-h2-collide-");
		writeFileSync(join(collideDir, "rubric.md"), "- accuracy (w1): Task accuracy\n");
		writeFileSync(join(collideDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(collideDir, "judges.txt"), "judgeA\n");

		const collideArmsFlag = runNodeScript(EVAL_RUNNER_SCRIPT, [
			collideDir,
			"--arms",
			"control,CONTROL,candidate",
			"--dry-run",
		]);
		expect(collideArmsFlag.status).toBe(1);
		expect(collideArmsFlag.stderr).toContain("Case-colliding");

		writeFileSync(join(collideDir, "judges.txt"), "judgeA\nJUDGEA\n");
		const collideJudgesRunner = runNodeScript(EVAL_RUNNER_SCRIPT, [
			collideDir,
			"--arms",
			"control,candidate",
			"--dry-run",
		]);
		expect(collideJudgesRunner.status).toBe(1);
		expect(collideJudgesRunner.stderr).toContain("Case-colliding");

		const collideJudgesScore = runNodeScript(SCORE_EVAL_SCRIPT, [collideDir, "--json"]);
		expect(collideJudgesScore.status).toBe(1);
		expect(collideJudgesScore.stderr).toContain("Case-colliding");

		// Hand-written manifest with case-colliding arms is rejected by score-eval.mjs
		writeFileSync(join(collideDir, "judges.txt"), "judgeA\n");
		mkdirSync(join(collideDir, "out", "tasks"), { recursive: true });
		writeFileSync(
			join(collideDir, "out", "tasks", "manifest.json"),
			JSON.stringify({
				version: 1,
				set: "tasks",
				reps: 1,
				arms: ["control", "CONTROL", "candidate"],
				judges: ["judgeA"],
			}),
		);
		const collideManifestScore = runNodeScript(SCORE_EVAL_SCRIPT, [collideDir, "--json"]);
		expect(collideManifestScore.status).toBe(1);
		expect(collideManifestScore.stderr).toContain("Case-colliding");

		// Mismatched gen/<cell>.meta.json arm field is flagged stale
		const evalDir = makeTempDir("pi-eval-r12-h2-meta-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("out-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{arm}", "{task}"] }),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) => [
				{ judge: "judgeA", arm: "control", task, rep: 1, scores: { accuracy: 75 }, gates: {} },
				{ judge: "judgeA", arm: "candidate", task, rep: 1, scores: { accuracy: 95 }, gates: {} },
			]),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);
		expect(JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout).verdict.decision).toBe("PROMOTE");

		const genMetaPath = join(evalDir, "out", "tasks", "gen", "control.t1.r1.meta.json");
		const genMeta = JSON.parse(readFileSync(genMetaPath, "utf8")) as Record<string, unknown>;
		genMeta.arm = "CONTROL";
		writeFileSync(genMetaPath, `${JSON.stringify(genMeta, null, 2)}\n`);

		const metaScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(metaScore.staleArtifactsCount).toBeGreaterThanOrEqual(1);
		expect(
			metaScore.staleArtifacts.some(
				(item: { kind: string; arm?: string }) => item.kind === "generation" && item.arm === "control",
			),
		).toBe(true);
		expect(metaScore.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("eval-runner.mjs and score-eval.mjs reject misfiled code-grade sidecars whose cell identity mismatches (R13-H1)", () => {
		const evalDir = makeTempDir("pi-eval-r13-h1-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		// candidate emits identical stdout on t1 and t2 so genDigest is identical across tasks
		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write(process.argv[2] === "candidate" ? "identical-output\\n" : "ctrl-output\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{arm}", "{task}"] }),
		);

		writeFileSync(
			join(evalDir, "grader.mjs"),
			`const armIdx = process.argv.indexOf("--arm");
const taskIdx = process.argv.indexOf("--task");
const arm = armIdx >= 0 ? process.argv[armIdx + 1] : "";
const task = taskIdx >= 0 ? process.argv[taskIdx + 1] : "";
if (arm === "candidate") {
	process.stdout.write(JSON.stringify({ scores: { accuracy: 95 }, gates: { safety: task === "1" } }));
} else {
	process.stdout.write(JSON.stringify({ scores: { accuracy: 80 }, gates: { safety: true } }));
}
`,
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) => [
				{ judge: "judgeA", arm: "control", task, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
				{ judge: "judgeA", arm: "candidate", task, rep: 1, scores: { accuracy: 95 }, gates: { safety: true } },
			]),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);
		expect(JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout).verdict.decision).toBe("REJECT");

		// Copy candidate.t1.r1.{json,meta.json} over candidate.t2.r1.{json,meta.json}
		const codeGradeDir = join(evalDir, "out", "tasks", "code-grade");
		writeFileSync(
			join(codeGradeDir, "candidate.t2.r1.json"),
			readFileSync(join(codeGradeDir, "candidate.t1.r1.json"), "utf8"),
		);
		writeFileSync(
			join(codeGradeDir, "candidate.t2.r1.meta.json"),
			readFileSync(join(codeGradeDir, "candidate.t1.r1.meta.json"), "utf8"),
		);

		const misfiledScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(
			misfiledScore.staleArtifacts.some(
				(item: { kind: string; arm?: string; task?: number }) =>
					item.kind === "code-grade" && item.arm === "candidate" && item.task === 2,
			),
		).toBe(true);
		expect(misfiledScore.verdict.decision).toBe("INCONCLUSIVE");

		const dryPlan = JSON.parse(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--runner",
				"command",
				"--dry-run",
				"--json",
			]).stdout,
		);
		expect(dryPlan.skippedGenerations).toBe(4);
		expect(dryPlan.plannedCodeGrades).toBeGreaterThanOrEqual(1);
	});

	it("score-eval.mjs classifies stale generation provenance as unknown (INCONCLUSIVE, never false REJECT) in both independent and paired-blind modes (R13-H2)", () => {
		const evalDir = makeTempDir("pi-eval-r13-h2-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate v1\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			`import { readFileSync } from "node:fs";
import { join } from "node:path";
const [dir, arm, task] = process.argv.slice(2);
const skill = readFileSync(join(dir, "arms", arm, "SKILL.md"), "utf8").trim();
process.stdout.write(skill + "-t" + task + "\\n");
`,
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{evalDir}", "{arm}", "{task}"] }),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		const genDir = join(evalDir, "out", "tasks", "gen");
		const staleGenTxt2 = readFileSync(join(genDir, "candidate.t2.r1.txt"), "utf8");
		const staleGenMeta2 = readFileSync(join(genDir, "candidate.t2.r1.meta.json"), "utf8");

		// Mutate candidate SKILL.md and refresh manifest/t1 while leaving t2 with pre-edit armDigest
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate v2\n");
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);
		writeFileSync(join(genDir, "candidate.t2.r1.txt"), staleGenTxt2);
		writeFileSync(join(genDir, "candidate.t2.r1.meta.json"), staleGenMeta2);

		// 1. Independent mode: t2 candidate is stale -> INCONCLUSIVE (never REJECT), while ITT meanScore keeps 47.5
		writeProvenanceJudges(evalDir, "tasks", [
			{ judge: "judgeA", arm: "control", task: 1, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
			{ judge: "judgeA", arm: "control", task: 2, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
			{ judge: "judgeA", arm: "candidate", task: 1, rep: 1, scores: { accuracy: 95 }, gates: { safety: true } },
		]);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);

		const indepScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(indepScore.staleArtifactsCount).toBeGreaterThanOrEqual(1);
		expect(
			indepScore.staleArtifacts.some(
				(item: { kind: string; arm?: string; task?: number }) =>
					item.kind === "generation" && item.arm === "candidate" && item.task === 2,
			),
		).toBe(true);
		expect(indepScore.comparisonContexts.candidate.otherCoverage.staleGenerationsCount).toBe(1);
		expect(indepScore.comparisonContexts.candidate.otherCoverage.observedGateFailures).toBe(0);
		expect(indepScore.armSummaries.candidate.meanScore).toBe(47.5);
		expect(indepScore.verdict.decision).toBe("INCONCLUSIVE");

		// 2. Paired-blind mode: clear judge/ and blind-import valid t1 pair while t2 candidate stays stale
		rmSync(join(evalDir, "out", "tasks", "judge"), { recursive: true, force: true });
		const pairExport = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "candidate", "--json"]).stdout,
		);
		const blindPath = join(evalDir, "partial-stale-blind.json");
		writeFileSync(
			blindPath,
			JSON.stringify({
				dispatchId: pairExport.pairsExport.dispatchId,
				judge: "judgeA",
				items: [
					{
						taskIndex: 1,
						rep: 1,
						optionA: { scores: { accuracy: 80 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 95 }, gates: { safety: true } },
					},
				],
			}),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--import-blind", blindPath, "--json"]).status,
		).toBe(0);

		const pairedScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(pairedScore.evidenceMode).toBe("paired-blind");
		expect(pairedScore.staleArtifactsCount).toBeGreaterThanOrEqual(1);
		expect(
			pairedScore.staleArtifacts.some(
				(item: { kind: string; arm?: string; task?: number }) =>
					item.kind === "generation" && item.arm === "candidate" && item.task === 2,
			),
		).toBe(true);
		expect(pairedScore.comparisonContexts.candidate.otherCoverage.staleGenerationsCount).toBe(1);
		expect(pairedScore.comparisonContexts.candidate.otherCoverage.observedGateFailures).toBe(0);
		expect(pairedScore.comparisonContexts.candidate.otherSummary.meanScore).toBe(47.5);
		expect(pairedScore.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("eval-runner.mjs --import-judge-meta and --import-blind reject collisions and rubric drift before writing (Round 13 compatibility)", () => {
		const evalDir = makeTempDir("pi-eval-r13-collide-");
		const rubricText = "- accuracy (w1): Task accuracy\n";
		writeFileSync(join(evalDir, "rubric.md"), rubricText);
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const setOutDir = join(evalDir, "out", "tasks");
		mkdirSync(setOutDir, { recursive: true });
		const manifest = {
			version: 1,
			set: "tasks",
			runner: "command",
			runnerDigest: "r-digest",
			rubricDigest: createHash("sha256").update(rubricText).digest("hex"),
			reps: 1,
			arms: ["control", "CONTROL", "candidate"],
			armDigests: {},
			tasksCount: 2,
			taskDigests: [],
			judges: ["judgeA"],
		};

		const blindPath = join(evalDir, "blind.json");
		writeFileSync(blindPath, JSON.stringify({ dispatchId: "d-0123456789abcdef", judge: "judgeA", items: [] }));

		function expectRefusal(reason: string) {
			writeFileSync(join(setOutDir, "manifest.json"), JSON.stringify(manifest));
			for (const args of [["--import-judge-meta"], ["--import-blind", blindPath]]) {
				const result = runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", ...args, "--json"]);
				expect(result.status).toBe(1);
				expect(result.stderr).toContain(reason);
				expect(existsSync(join(setOutDir, "judge"))).toBe(false);
				expect(existsSync(join(setOutDir, "judge-pairs"))).toBe(false);
				expect(existsSync(join(evalDir, "out", "tasks.lock"))).toBe(false);
			}
		}

		expectRefusal("Case-colliding");
		manifest.arms = ["control", "candidate"];
		writeFileSync(join(evalDir, "rubric.md"), `${rubricText}- style (w1): Style\n`);
		expectRefusal("rubric.md changed");
	});

	it("eval-runner.mjs and score-eval.mjs distinguish pending interrupted replacements (INCONCLUSIVE) from confirmed failed trials (REJECT) (R14-H1)", () => {
		const evalDir = makeTempDir("pi-eval-r14-h1-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const failFlagPath = join(evalDir, "fail-cand-t2.flag");
		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			`import { existsSync } from "node:fs";
const [failFlag, arm, task] = process.argv.slice(2);
if (arm === "candidate" && task === "2" && existsSync(failFlag)) {
	process.stderr.write("confirmed candidate t2 failure\\n");
	process.exit(1);
}
process.stdout.write("out-" + arm + "-t" + task + "\\n");
`,
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, failFlagPath, "{arm}", "{task}"] }),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		const genDir = join(evalDir, "out", "tasks", "gen");
		const candT2TxtPath = join(genDir, "candidate.t2.r1.txt");
		const candT2MetaPath = join(genDir, "candidate.t2.r1.meta.json");
		const origCandT2Txt = readFileSync(candT2TxtPath, "utf8");
		const origCandT2Meta = JSON.parse(readFileSync(candT2MetaPath, "utf8")) as Record<string, unknown>;
		expect(origCandT2Meta.status).toBe("completed");

		// Prepare paired-blind t1 while t2 gen is still intact, then simulate interrupted t2 replacement
		const pairExport = JSON.parse(
			runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--pairs", "control", "candidate", "--json"]).stdout,
		);
		const blindPath = join(evalDir, "t1-blind.json");
		writeFileSync(
			blindPath,
			JSON.stringify({
				dispatchId: pairExport.pairsExport.dispatchId,
				judge: "judgeA",
				items: [
					{
						taskIndex: 1,
						rep: 1,
						optionA: { scores: { accuracy: 80 }, gates: { safety: true } },
						optionB: { scores: { accuracy: 95 }, gates: { safety: true } },
					},
				],
			}),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--import-blind", blindPath, "--json"]).status,
		).toBe(0);

		// Case A1 (paired-blind): status="pending" without .txt -> ITT 47.5, observedGateFailures=0, INCONCLUSIVE
		rmSync(candT2TxtPath, { force: true });
		const pendingMeta: Record<string, unknown> = { ...origCandT2Meta, status: "pending" };
		delete pendingMeta.genDigest;
		writeFileSync(candT2MetaPath, `${JSON.stringify(pendingMeta, null, 2)}\n`);

		const pairedPendingScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(pairedPendingScore.evidenceMode).toBe("paired-blind");
		expect(
			pairedPendingScore.missingGenerations.some(
				(item: { arm: string; task: number; pending?: boolean }) =>
					item.arm === "candidate" && item.task === 2 && item.pending === true,
			),
		).toBe(true);
		expect(pairedPendingScore.comparisonContexts.candidate.otherCoverage.pendingGenerationsCount).toBe(1);
		expect(pairedPendingScore.comparisonContexts.candidate.otherCoverage.observedGateFailures).toBe(0);
		expect(pairedPendingScore.comparisonContexts.candidate.otherSummary.meanScore).toBe(47.5);
		expect(pairedPendingScore.verdict.decision).toBe("INCONCLUSIVE");

		// Case A2 (independent): both status="pending" and absent .meta.json stay INCONCLUSIVE (never REJECT)
		rmSync(join(evalDir, "out", "tasks", "judge-pairs"), { recursive: true, force: true });
		writeFileSync(candT2TxtPath, origCandT2Txt);
		writeFileSync(candT2MetaPath, `${JSON.stringify(origCandT2Meta, null, 2)}\n`);
		writeProvenanceJudges(evalDir, "tasks", [
			{ judge: "judgeA", arm: "control", task: 1, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
			{ judge: "judgeA", arm: "control", task: 2, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
			{ judge: "judgeA", arm: "candidate", task: 1, rep: 1, scores: { accuracy: 95 }, gates: { safety: true } },
		]);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);

		rmSync(candT2TxtPath, { force: true });
		writeFileSync(candT2MetaPath, `${JSON.stringify(pendingMeta, null, 2)}\n`);
		const indepPendingScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(
			indepPendingScore.missingGenerations.some(
				(item: { arm: string; task: number; pending?: boolean }) =>
					item.arm === "candidate" && item.task === 2 && item.pending === true,
			),
		).toBe(true);
		expect(indepPendingScore.comparisonContexts.candidate.otherCoverage.observedGateFailures).toBe(0);
		expect(indepPendingScore.armSummaries.candidate.meanScore).toBe(47.5);
		expect(indepPendingScore.verdict.decision).toBe("INCONCLUSIVE");

		rmSync(candT2MetaPath, { force: true });
		const absentMetaScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(absentMetaScore.comparisonContexts.candidate.otherCoverage.pendingGenerationsCount).toBe(1);
		expect(absentMetaScore.comparisonContexts.candidate.otherCoverage.observedGateFailures).toBe(0);
		expect(absentMetaScore.armSummaries.candidate.meanScore).toBe(47.5);
		expect(absentMetaScore.verdict.decision).toBe("INCONCLUSIVE");

		// Case B: confirmed child failure via --reset records status="failed" and triggers REJECT
		writeFileSync(failFlagPath, "1");
		const failRun = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--reset",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(failRun.status).toBe(1);
		expect(existsSync(candT2TxtPath)).toBe(false);
		const failedMeta = JSON.parse(readFileSync(candT2MetaPath, "utf8")) as { status: string; exitStatus: number };
		expect(failedMeta.status).toBe("failed");
		expect(failedMeta.exitStatus).toBe(1);

		writeProvenanceJudges(evalDir, "tasks", [
			{ judge: "judgeA", arm: "control", task: 1, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
			{ judge: "judgeA", arm: "control", task: 2, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
			{ judge: "judgeA", arm: "candidate", task: 1, rep: 1, scores: { accuracy: 95 }, gates: { safety: true } },
		]);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);

		const confirmedFailScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(
			confirmedFailScore.missingGenerations.some(
				(item: { arm: string; task: number; pending?: boolean; stale?: boolean }) =>
					item.arm === "candidate" && item.task === 2 && item.pending === false && item.stale === false,
			),
		).toBe(true);
		expect(confirmedFailScore.comparisonContexts.candidate.otherCoverage.observedGateFailures).toBe(1);
		expect(confirmedFailScore.verdict.decision).toBe("REJECT");
	});

	it("score-eval.mjs rejects mismatched cell identity on gen/*.meta.json even without manifest.json (Round 14 compatibility)", () => {
		const evalDir = makeTempDir("pi-eval-r14-legacy-");
		mkdirSync(join(evalDir, "out", "tasks", "gen"), { recursive: true });
		mkdirSync(join(evalDir, "out", "tasks", "judge"), { recursive: true });
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");
		writeFileSync(join(evalDir, "arms.txt"), "control\ncandidate\n");

		for (const arm of ["control", "candidate"]) {
			for (const task of [1, 2]) {
				writeFileSync(join(evalDir, "out", "tasks", "gen", `${arm}.t${task}.r1.txt`), `${arm} out ${task}`);
				writeFileSync(
					join(evalDir, "out", "tasks", "judge", `judgeA__${arm}.t${task}.r1.json`),
					JSON.stringify({ scores: { accuracy: arm === "candidate" ? 95 : 75 }, gates: { safety: true } }),
				);
			}
		}
		// Attach mismatched legacy sidecar arm: "control" onto candidate.t1.r1
		writeFileSync(
			join(evalDir, "out", "tasks", "gen", "candidate.t1.r1.meta.json"),
			JSON.stringify({ arm: "control" }),
		);

		const scoreJson = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(
			scoreJson.staleArtifacts.some(
				(item: { kind: string; arm?: string; task?: number }) =>
					item.kind === "generation" && item.arm === "candidate" && item.task === 1,
			),
		).toBe(true);
		expect(scoreJson.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("eval-runner.mjs and score-eval.mjs serialize out/<set>.lock, isolate cohortId across --reset, and bind pre-grading snapshots (R15-H1)", () => {
		const evalDir = makeTempDir("pi-eval-r15-h1-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("out-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{arm}", "{task}"] }),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		const manifestPath = join(evalDir, "out", "tasks", "manifest.json");
		const origManifestText = readFileSync(manifestPath, "utf8");
		const oldCohortId = (JSON.parse(origManifestText) as { cohortId: string }).cohortId;
		expect(typeof oldCohortId).toBe("string");
		expect(oldCohortId.length).toBeGreaterThan(0);

		// 1. Live lockfile refuses mutating operations while --dry-run remains lock-free
		const lockPath = join(evalDir, "out", "tasks.lock");
		writeFileSync(
			lockPath,
			JSON.stringify({ pid: process.pid, token: "live-holder", startedAt: new Date().toISOString() }),
		);
		const blindDummyPath = join(evalDir, "blind.json");
		writeFileSync(blindDummyPath, JSON.stringify({ dispatchId: "d-0123456789abcdef", judge: "judgeA", items: [] }));

		for (const lockedArgs of [
			[evalDir, "--set", "tasks", "--arms", "control,candidate", "--runner", "command", "--json"],
			[evalDir, "--set", "tasks", "--arms", "control,candidate", "--runner", "command", "--reset", "--json"],
			[evalDir, "--set", "tasks", "--arms", "control,candidate", "--import-judge-meta", "--json"],
			[evalDir, "--set", "tasks", "--import-blind", blindDummyPath, "--json"],
		]) {
			const res = runNodeScript(EVAL_RUNNER_SCRIPT, lockedArgs);
			expect(res.status).toBe(1);
			expect(res.stderr).toContain("holds the lock");
			expect(readFileSync(manifestPath, "utf8")).toBe(origManifestText);
		}
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--runner",
				"command",
				"--dry-run",
				"--json",
			]).status,
		).toBe(0);

		// Dead PID lockfile is reclaimed cleanly and lock is removed upon exit
		writeFileSync(
			lockPath,
			JSON.stringify({ pid: 999999, token: "dead-holder", startedAt: new Date().toISOString() }),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--reset",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);
		expect(existsSync(lockPath)).toBe(false);

		const newManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
			cohortId: string;
			runnerDigest: string;
			armDigests: Record<string, string>;
			taskDigests: Array<{ index: number; digest: string }>;
		};
		expect(newManifest.cohortId).not.toBe(oldCohortId);

		// 2. Late status="failed" sidecar carrying old archived cohortId cannot forge a REJECT under the new cohort
		writeProvenanceJudges(evalDir, "tasks", [
			{ judge: "judgeA", arm: "control", task: 1, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
			{ judge: "judgeA", arm: "control", task: 2, rep: 1, scores: { accuracy: 80 }, gates: { safety: true } },
			{ judge: "judgeA", arm: "candidate", task: 1, rep: 1, scores: { accuracy: 95 }, gates: { safety: true } },
		]);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);

		const genDir = join(evalDir, "out", "tasks", "gen");
		rmSync(join(genDir, "candidate.t2.r1.txt"), { force: true });
		writeFileSync(
			join(genDir, "candidate.t2.r1.meta.json"),
			JSON.stringify({
				status: "failed",
				cohortId: oldCohortId,
				set: "tasks",
				arm: "candidate",
				taskIndex: 2,
				taskDigest: newManifest.taskDigests[1].digest,
				rep: 1,
				armDigest: newManifest.armDigests.candidate,
				runnerDigest: newManifest.runnerDigest,
				error: "late failure from superseded cohort",
			}),
		);

		const cohortScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(cohortScore.staleArtifactsCount).toBeGreaterThanOrEqual(1);
		expect(
			cohortScore.staleArtifacts.some(
				(item: { kind: string; arm?: string; task?: number }) =>
					item.kind === "generation" && item.arm === "candidate" && item.task === 2,
			),
		).toBe(true);
		expect(cohortScore.comparisonContexts.candidate.otherCoverage.observedGateFailures).toBe(0);
		expect(cohortScore.verdict.decision).toBe("INCONCLUSIVE");

		// 3. Pre-grading snapshot catches outFile mutation during grading and refuses writing meta.json
		const snapDir = makeTempDir("pi-eval-r15-snap-");
		mkdirSync(join(snapDir, "arms", "control"), { recursive: true });
		mkdirSync(join(snapDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(snapDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(snapDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(snapDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(snapDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(snapDir, "judges.txt"), "judgeA\n");

		const snapRunner = join(snapDir, "runner.mjs");
		writeFileSync(snapRunner, 'process.stdout.write("snap-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n');
		writeFileSync(
			join(snapDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [snapRunner, "{arm}", "{task}"] }),
		);
		writeFileSync(
			join(snapDir, "grader.mjs"),
			`import { writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[process.argv.indexOf("--eval-dir") + 1];
const set = process.argv[process.argv.indexOf("--set") + 1];
const arm = process.argv[process.argv.indexOf("--arm") + 1];
const task = process.argv[process.argv.indexOf("--task") + 1];
if (arm === "candidate" && task === "1") {
	writeFileSync(join(dir, "out", set, "gen", "candidate.t1.r1.txt"), "tampered-during-grade\\n");
}
process.stdout.write(JSON.stringify({ scores: { accuracy: 90 }, gates: { safety: true } }));
`,
		);

		const snapRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			snapDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(snapRes.status).toBe(1);
		const snapJson = JSON.parse(snapRes.stdout);
		expect(snapJson.failedGrades.length).toBeGreaterThanOrEqual(1);
		expect(snapJson.failedGrades[0].arm).toBe("candidate");
		expect(snapJson.failedGrades[0].taskIndex).toBe(1);
		expect(existsSync(join(snapDir, "out", "tasks", "code-grade", "candidate.t1.r1.meta.json"))).toBe(false);
	});

	it("score-eval.mjs marks missing .txt with mismatched .meta.json cell identity stale even without manifest.json (Round 15 legacy edge)", () => {
		const evalDir = makeTempDir("pi-eval-r15-legacy-");
		mkdirSync(join(evalDir, "out", "tasks", "gen"), { recursive: true });
		mkdirSync(join(evalDir, "out", "tasks", "judge"), { recursive: true });
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");
		writeFileSync(join(evalDir, "arms.txt"), "control\ncandidate\n");

		for (const arm of ["control", "candidate"]) {
			for (const task of [1, 2]) {
				if (!(arm === "candidate" && task === 1)) {
					writeFileSync(join(evalDir, "out", "tasks", "gen", `${arm}.t${task}.r1.txt`), `${arm} out ${task}`);
					writeFileSync(
						join(evalDir, "out", "tasks", "judge", `judgeA__${arm}.t${task}.r1.json`),
						JSON.stringify({ scores: { accuracy: arm === "candidate" ? 95 : 80 }, gates: { safety: true } }),
					);
				}
			}
		}
		// candidate.t1.r1.txt is missing and its .meta.json claims arm: "control"
		writeFileSync(
			join(evalDir, "out", "tasks", "gen", "candidate.t1.r1.meta.json"),
			JSON.stringify({ arm: "control" }),
		);

		const scoreJson = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(
			scoreJson.staleArtifacts.some(
				(item: { kind: string; arm?: string; task?: number }) =>
					item.kind === "generation" && item.arm === "candidate" && item.task === 1,
			),
		).toBe(true);
		expect(
			scoreJson.missingGenerations.some(
				(item: { arm: string; task: number; stale?: boolean }) =>
					item.arm === "candidate" && item.task === 1 && item.stale === true,
			),
		).toBe(true);
		expect(scoreJson.comparisonContexts.candidate.otherCoverage.observedGateFailures).toBe(0);
		expect(scoreJson.verdict.decision).toBe("INCONCLUSIVE");
	});

	it("eval-runner.mjs preserves malformed locks and deterministically blocks concurrent subprocesses (R16-H1)", async () => {
		const evalDir = makeTempDir("pi-eval-r16-h1-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const enteredFlag = join(evalDir, "entered.flag");
		const releaseFlag = join(evalDir, "release.flag");
		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			`import { existsSync, writeFileSync } from "node:fs";
const [entered, release, arm, task] = process.argv.slice(2);
if (!existsSync(release)) {
	writeFileSync(entered, "1");
	const startedAt = Date.now();
	const timer = setInterval(() => {
		if (existsSync(release)) {
			clearInterval(timer);
			process.stdout.write("out-" + arm + "-t" + task + "\\n");
		} else if (Date.now() - startedAt > 5000) {
			clearInterval(timer);
			process.stderr.write("timed out waiting for release flag\\n");
			process.exit(2);
		}
	}, 15);
} else {
	process.stdout.write("out-" + arm + "-t" + task + "\\n");
}
`,
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, enteredFlag, releaseFlag, "{arm}", "{task}"],
			}),
		);

		const outDir = join(evalDir, "out");
		mkdirSync(outDir, { recursive: true });
		const lockPath = join(outDir, "tasks.lock");

		// 1. Empty or malformed lockfile is refused and never deleted automatically
		for (const badContent of ["", "{not-json"]) {
			writeFileSync(lockPath, badContent);
			const badRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--json",
			]);
			expect(badRes.status).toBe(1);
			expect(badRes.stderr).toContain("unreadable or invalid");
			expect(readFileSync(lockPath, "utf8")).toBe(badContent);
		}

		// 2. Reclaim dead-PID lock cleanly in Child 1 while deterministic Child 2 collides on active lock
		writeFileSync(
			lockPath,
			JSON.stringify({ pid: 999999, token: "dead-holder", startedAt: new Date().toISOString() }),
		);

		const child1Promise = new Promise<{ status: number | null; stdout: string; stderr: string }>(
			(resolvePromise, rejectPromise) => {
				const child = spawn(
					process.execPath,
					[
						EVAL_RUNNER_SCRIPT,
						evalDir,
						"--set",
						"tasks",
						"--arms",
						"control,candidate",
						"--reps",
						"1",
						"--runner",
						"command",
						"--timeout-ms",
						"6000",
						"--json",
					],
					{ stdio: ["ignore", "pipe", "pipe"] },
				);
				let stdout = "";
				let stderr = "";
				child.stdout?.on("data", (chunk: Buffer | string) => {
					stdout += String(chunk);
				});
				child.stderr?.on("data", (chunk: Buffer | string) => {
					stderr += String(chunk);
				});
				child.on("error", rejectPromise);
				child.on("close", (code) => {
					resolvePromise({ status: code, stdout, stderr });
				});
			},
		);

		let child2Res: ReturnType<typeof runNodeScript>;
		let child1Res: { status: number | null; stdout: string; stderr: string };
		try {
			const waitStart = Date.now();
			while (!existsSync(enteredFlag) && Date.now() - waitStart < 5000) {
				await new Promise((r) => setTimeout(r, 10));
			}
			expect(existsSync(enteredFlag)).toBe(true);

			child2Res = runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]);
		} finally {
			writeFileSync(releaseFlag, "1");
			child1Res = await child1Promise;
		}

		expect(child2Res.status).toBe(1);
		expect(child2Res.stderr).toContain("holds the lock");
		expect(child1Res.status).toBe(0);
		expect(readdirSync(outDir).filter((name) => name.includes(".lock"))).toEqual([]);

		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) => [
				{ judge: "judgeA", arm: "control", task, rep: 1, scores: { accuracy: 75 }, gates: { safety: true } },
				{ judge: "judgeA", arm: "candidate", task, rep: 1, scores: { accuracy: 95 }, gates: { safety: true } },
			]),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);
		expect(JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout).verdict.decision).toBe("PROMOTE");
	});

	it("eval-runner.mjs recovers dead token-scoped reclaim guards, respects live reclaimers, and sweeps orphaned reclaim files (R17-B1)", () => {
		const evalDir = makeTempDir("pi-eval-r17-b1-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("out-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{arm}", "{task}"] }),
		);

		const outDir = join(evalDir, "out");
		mkdirSync(outDir, { recursive: true });
		const lockPath = join(outDir, "tasks.lock");
		const deadMainToken = "dead-main";
		const reclaimHash = createHash("sha256").update(deadMainToken).digest("hex").slice(0, 12);
		const reclaimPath = join(outDir, `.tasks.lock.reclaim.${reclaimHash}`);

		// 1. Live reclaimer blocks recovery and preserves dead main lock
		writeFileSync(
			lockPath,
			JSON.stringify({ pid: 999999, token: deadMainToken, startedAt: new Date().toISOString() }),
		);
		writeFileSync(
			reclaimPath,
			JSON.stringify({
				pid: process.pid,
				token: "live-reclaimer",
				targetToken: deadMainToken,
				startedAt: new Date().toISOString(),
			}),
		);
		const liveReclaimRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--json",
		]);
		expect(liveReclaimRes.status).toBe(1);
		expect(liveReclaimRes.stderr).toContain("holds the lock");
		expect(existsSync(lockPath)).toBe(true);

		// 2. Dead reclaimer + dead main lock recovers cleanly leaving zero .lock* residue
		writeFileSync(
			reclaimPath,
			JSON.stringify({
				pid: 999998,
				token: "dead-reclaimer",
				targetToken: deadMainToken,
				startedAt: new Date().toISOString(),
			}),
		);
		const recoverRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(recoverRes.status).toBe(0);
		expect(readdirSync(outDir).filter((name) => name.includes(".lock"))).toEqual([]);

		// 3. Orphaned dead reclaim file is swept automatically during a normal run
		const orphanPath = join(outDir, ".tasks.lock.reclaim.000000000000");
		writeFileSync(
			orphanPath,
			JSON.stringify({
				pid: 999997,
				token: "dead-orphan",
				targetToken: "old-gone",
				startedAt: new Date().toISOString(),
			}),
		);
		const sweepRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(sweepRes.status).toBe(0);
		expect(existsSync(orphanPath)).toBe(false);
		expect(readdirSync(outDir).filter((name) => name.includes(".lock"))).toEqual([]);
	});

	it("eval-runner.mjs and score-eval.mjs resume legacy pre-cohortId full manifests without marking skipped sidecars stale (Round 16 pre-cohortId compatibility)", () => {
		const evalDir = makeTempDir("pi-eval-r16-cohort-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("out-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{arm}", "{task}"] }),
		);

		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"2000",
				"--json",
			]).status,
		).toBe(0);

		writeProvenanceJudges(
			evalDir,
			"tasks",
			[1, 2].flatMap((task) => [
				{ judge: "judgeA", arm: "control", task, rep: 1, scores: { accuracy: 75 }, gates: { safety: true } },
				{ judge: "judgeA", arm: "candidate", task, rep: 1, scores: { accuracy: 95 }, gates: { safety: true } },
			]),
		);
		expect(
			runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--import-judge-meta",
				"--json",
			]).status,
		).toBe(0);

		// Strip cohortId from manifest.json and all gen/*.meta.json sidecars to simulate a pre-cohortId manifest
		const manifestPath = join(evalDir, "out", "tasks", "manifest.json");
		const legacyManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
		delete legacyManifest.cohortId;
		writeFileSync(manifestPath, `${JSON.stringify(legacyManifest, null, 2)}\n`);

		const genDir = join(evalDir, "out", "tasks", "gen");
		for (const arm of ["control", "candidate"]) {
			for (const task of [1, 2]) {
				const metaPath = join(genDir, `${arm}.t${task}.r1.meta.json`);
				const legacyMeta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
				delete legacyMeta.cohortId;
				writeFileSync(metaPath, `${JSON.stringify(legacyMeta, null, 2)}\n`);
			}
		}

		const resumeRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(resumeRes.status).toBe(0);
		expect(JSON.parse(resumeRes.stdout).skippedGenerations).toBe(4);

		const postResumeScore = JSON.parse(runNodeScript(SCORE_EVAL_SCRIPT, [evalDir, "--json"]).stdout);
		expect(postResumeScore.staleArtifactsCount).toBe(0);
		expect(postResumeScore.verdict.decision).toBe("PROMOTE");
	});

	it("eval-runner.mjs refuses non-file reclaim guards even without a main lock", () => {
		const evalDir = makeTempDir("pi-eval-invalid-guard-");
		const guard = join(evalDir, "out", ".tasks.lock.reclaim.invalid");
		mkdirSync(guard, { recursive: true });
		const clear = runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--clear-stale-locks", "--json"]);
		expect(clear.status).toBe(1);
		expect(clear.stderr).toContain("unreadable or invalid metadata");
		expect(readdirSync(join(evalDir, "out"))).toEqual([".tasks.lock.reclaim.invalid"]);
	});

	it("eval-runner.mjs --clear-stale-locks recovers dead depth-8 lock chains while refusing live or malformed locks (R18-B1)", () => {
		const evalDir = makeTempDir("pi-eval-r18-b1-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			'process.stdout.write("out-" + process.argv[2] + "-t" + process.argv[3] + "\\n");\n',
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({ command: process.execPath, args: [runnerScriptPath, "{arm}", "{task}"] }),
		);

		const outDir = join(evalDir, "out");
		mkdirSync(outDir, { recursive: true });
		const lockPath = join(outDir, "tasks.lock");
		const startedAt = new Date().toISOString();
		writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: "dead-0", startedAt }));

		const guardPaths: string[] = [];
		for (let k = 0; k < 8; k++) {
			const targetToken = `dead-${k}`;
			const guardHash = createHash("sha256").update(targetToken).digest("hex").slice(0, 12);
			const guardPath = join(outDir, `.tasks.lock.reclaim.${guardHash}`);
			guardPaths.push(guardPath);
			writeFileSync(guardPath, JSON.stringify({ pid: 999999, token: `dead-${k + 1}`, targetToken, startedAt }));
		}
		const allChainFiles = [lockPath, ...guardPaths];
		const countExistingChainFiles = () => allChainFiles.filter((filePath) => existsSync(filePath)).length;
		expect(countExistingChainFiles()).toBe(9);

		// Normal run hits max depth (8) and directs to --clear-stale-locks
		const depthLimitRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--json",
		]);
		expect(depthLimitRes.status).toBe(1);
		expect(depthLimitRes.stderr).toContain("Lock recovery exceeded maximum depth (8)");
		expect(depthLimitRes.stderr).toContain("--clear-stale-locks");
		expect(countExistingChainFiles()).toBe(9);

		// Invalid mode combinations fail cleanly without deleting any lock/guard files
		for (const badFlags of [
			[evalDir, "--set", "tasks", "--clear-stale-locks", "--dry-run", "--json"],
			[evalDir, "--set", "tasks", "--clear-stale-locks", "--reset", "--json"],
		]) {
			const comboRes = runNodeScript(EVAL_RUNNER_SCRIPT, badFlags);
			expect(comboRes.status).toBe(1);
			expect(countExistingChainFiles()).toBe(9);
		}

		// Live PID on any guard refuses clearing and leaves all 9 files untouched
		const checkedGuardPath = guardPaths[3];
		writeFileSync(
			checkedGuardPath,
			JSON.stringify({ pid: process.pid, token: "dead-4", targetToken: "dead-3", startedAt }),
		);
		const liveRefuseRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--clear-stale-locks",
			"--json",
		]);
		expect(liveRefuseRes.status).toBe(1);
		expect(liveRefuseRes.stderr).toContain("active eval-runner process");
		expect(countExistingChainFiles()).toBe(9);

		// Malformed JSON on any guard refuses clearing and leaves all 9 files untouched
		writeFileSync(checkedGuardPath, "{bad");
		const malformedRefuseRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--clear-stale-locks",
			"--json",
		]);
		expect(malformedRefuseRes.status).toBe(1);
		expect(malformedRefuseRes.stderr).toContain("unreadable or invalid metadata");
		expect(countExistingChainFiles()).toBe(9);

		// Restore dead PID on guardPaths[3] -> --clear-stale-locks clears all 9 files cleanly
		writeFileSync(
			checkedGuardPath,
			JSON.stringify({ pid: 999999, token: "dead-4", targetToken: "dead-3", startedAt }),
		);
		const clearRes = runNodeScript(EVAL_RUNNER_SCRIPT, [evalDir, "--set", "tasks", "--clear-stale-locks", "--json"]);
		expect(clearRes.status).toBe(0);
		const clearJson = JSON.parse(clearRes.stdout) as {
			ok: boolean;
			mode: string;
			set: string;
			clearedCount: number;
			cleared: string[];
		};
		expect(clearJson.ok).toBe(true);
		expect(clearJson.mode).toBe("clear-stale-locks");
		expect(clearJson.set).toBe("tasks");
		expect(clearJson.clearedCount).toBe(9);
		expect(clearJson.cleared.length).toBe(9);
		expect(existsSync(lockPath)).toBe(false);
		expect(readdirSync(outDir).filter((name) => name.includes(".lock"))).toEqual([]);

		// Normal run succeeds cleanly once stale chain is cleared
		const normalRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(normalRes.status).toBe(0);
	});

	it("eval-runner.mjs --clear-stale-locks honors the shared lock interlock against live reclaimed runners and clears orphaned guards (R19-H1)", async () => {
		const evalDir = makeTempDir("pi-eval-r19-h1-");
		mkdirSync(join(evalDir, "arms", "control"), { recursive: true });
		mkdirSync(join(evalDir, "arms", "candidate"), { recursive: true });
		writeFileSync(join(evalDir, "arms", "control", "SKILL.md"), "# Control\n");
		writeFileSync(join(evalDir, "arms", "candidate", "SKILL.md"), "# Candidate\n");
		writeFileSync(join(evalDir, "rubric.md"), "- accuracy (w1): Task accuracy\n- safety (gate): Safe\n");
		writeFileSync(join(evalDir, "tasks.txt"), "t1\tOne\nt2\tTwo\n");
		writeFileSync(join(evalDir, "judges.txt"), "judgeA\n");

		const enteredFlag = join(evalDir, "entered.flag");
		const releaseFlag = join(evalDir, "release.flag");
		const runnerScriptPath = join(evalDir, "runner.mjs");
		writeFileSync(
			runnerScriptPath,
			`import { existsSync, writeFileSync } from "node:fs";
const [entered, release, arm, task] = process.argv.slice(2);
if (!existsSync(release)) {
	writeFileSync(entered, "1");
	const startedAt = Date.now();
	const timer = setInterval(() => {
		if (existsSync(release)) {
			clearInterval(timer);
			process.stdout.write("out-" + arm + "-t" + task + "\\n");
		} else if (Date.now() - startedAt > 5000) {
			clearInterval(timer);
			process.stderr.write("timed out waiting for release flag\\n");
			process.exit(2);
		}
	}, 15);
} else {
	process.stdout.write("out-" + arm + "-t" + task + "\\n");
}
`,
		);
		writeFileSync(
			join(evalDir, "runner.json"),
			JSON.stringify({
				command: process.execPath,
				args: [runnerScriptPath, enteredFlag, releaseFlag, "{arm}", "{task}"],
			}),
		);

		const spawnRunner = (args: string[]) =>
			new Promise<{ status: number | null; stdout: string; stderr: string }>((resolvePromise, rejectPromise) => {
				const child = spawn(process.execPath, [EVAL_RUNNER_SCRIPT, ...args], {
					stdio: ["ignore", "pipe", "pipe"],
				});
				let stdout = "";
				let stderr = "";
				child.stdout?.on("data", (chunk: Buffer | string) => {
					stdout += String(chunk);
				});
				child.stderr?.on("data", (chunk: Buffer | string) => {
					stderr += String(chunk);
				});
				child.on("error", rejectPromise);
				child.on("close", (code) => {
					resolvePromise({ status: code, stdout, stderr });
				});
			});

		const outDir = join(evalDir, "out");
		mkdirSync(outDir, { recursive: true });
		const lockPath = join(outDir, "tasks.lock");

		// 1. Live reclaimed runner protection: --clear-stale-locks and rival runner both refuse without unlinking tasks.lock
		writeFileSync(
			lockPath,
			JSON.stringify({ pid: 999999, token: "dead-initial", startedAt: new Date().toISOString() }),
		);
		const child1Promise = spawnRunner([
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"6000",
			"--json",
		]);

		let child1Res: { status: number | null; stdout: string; stderr: string };
		let clearWhileLiveRes: ReturnType<typeof runNodeScript>;
		let child2Res: ReturnType<typeof runNodeScript>;
		let liveLockBefore: { pid: number; token: string };
		let liveLockAfter: { pid: number; token: string };
		try {
			const waitStart = Date.now();
			while (!existsSync(enteredFlag) && Date.now() - waitStart < 5000) {
				await new Promise((r) => setTimeout(r, 10));
			}
			expect(existsSync(enteredFlag)).toBe(true);

			liveLockBefore = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number; token: string };
			expect(liveLockBefore.token).not.toBe("dead-initial");

			clearWhileLiveRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--clear-stale-locks",
				"--json",
			]);
			expect(existsSync(lockPath)).toBe(true);
			liveLockAfter = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number; token: string };

			child2Res = runNodeScript(EVAL_RUNNER_SCRIPT, [
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--json",
			]);
		} finally {
			writeFileSync(releaseFlag, "1");
			child1Res = await child1Promise;
		}

		expect(clearWhileLiveRes.status).toBe(1);
		expect(liveLockAfter.pid).toBe(liveLockBefore.pid);
		expect(liveLockAfter.token).toBe(liveLockBefore.token);
		expect(child2Res.status).toBe(1);
		expect(child2Res.stderr).toContain("Another eval-runner process");
		expect(child1Res.status).toBe(0);
		expect(existsSync(lockPath)).toBe(false);

		// 2. Simultaneous race: --clear-stale-locks + ordinary eval-runner.mjs launched concurrently on a dead lock
		writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: "dead-race", startedAt: new Date().toISOString() }));
		const raceResults = await Promise.all([
			spawnRunner([evalDir, "--set", "tasks", "--clear-stale-locks", "--json"]),
			spawnRunner([
				evalDir,
				"--set",
				"tasks",
				"--arms",
				"control,candidate",
				"--reps",
				"1",
				"--runner",
				"command",
				"--timeout-ms",
				"4000",
				"--json",
			]),
		]);
		for (const res of raceResults) {
			expect([0, 1]).toContain(res.status);
			if (res.status === 1) {
				expect(res.stderr).toMatch(
					/Another eval-runner process|holds the lock|active eval-runner process|changed concurrently|unreadable or invalid metadata/,
				);
			}
		}
		expect(readdirSync(outDir).filter((name) => name.includes(".lock"))).toEqual([]);

		const followUpRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--arms",
			"control,candidate",
			"--reps",
			"1",
			"--runner",
			"command",
			"--timeout-ms",
			"2000",
			"--json",
		]);
		expect(followUpRes.status).toBe(0);

		// 3. Orphaned disconnected dead reclaim guard without tasks.lock is cleared cleanly with zero .lock* residue
		rmSync(lockPath, { force: true });
		const orphanPath = join(outDir, ".tasks.lock.reclaim.abcdef123456");
		writeFileSync(
			orphanPath,
			JSON.stringify({
				pid: 999999,
				token: "orphan-dead",
				targetToken: "missing-target",
				startedAt: new Date().toISOString(),
			}),
		);
		const clearOrphanRes = runNodeScript(EVAL_RUNNER_SCRIPT, [
			evalDir,
			"--set",
			"tasks",
			"--clear-stale-locks",
			"--json",
		]);
		expect(clearOrphanRes.status).toBe(0);
		expect(JSON.parse(clearOrphanRes.stdout)).toMatchObject({
			ok: true,
			mode: "clear-stale-locks",
			set: "tasks",
			clearedCount: 1,
		});
		expect(readdirSync(outDir).filter((name) => name.includes(".lock"))).toEqual([]);
	});
});
