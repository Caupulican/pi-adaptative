import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { getBundledExtensionsDir, getBundledSkillsDir } from "../src/config.ts";
import { applyContextGc } from "../src/core/context/context-gc.ts";
import { loadSkills, loadSkillsFromDir, SkillFrontmatterCache } from "../src/core/context/skills.ts";
import { createWorkerSkillAccess } from "../src/core/delegation/worker-skill-access.ts";
import {
	ACTIVE_SKILL_RECORD_KIND_PREFIX,
	DISCOVERED_SKILL_RECORD_KIND_PREFIX,
	ProviderRequestContextController,
} from "../src/core/provider-request-context-controller.ts";
import { SkillDiscovery } from "../src/core/skill-header-discovery.ts";
import { SkillVaultController } from "../src/core/skill-vault.ts";
import type { SemanticDecisionEngine } from "../src/kernel/decision/engine.ts";
import {
	certainBooleanResult,
	createDecisionEvaluation,
	type DecisionEvaluation,
} from "../src/kernel/decision/evaluation.ts";
import { createSyntheticSourceInfo } from "../src/kernel/source-info.ts";
import { adaptHostTransients, reconcileTransientRecords } from "../src/kernel/transient-records.ts";

function writeSkill(root: string, name: string, description: string, extra = ""): void {
	const dir = join(root, name);
	mkdirSync(dir);
	writeFileSync(
		join(dir, "SKILL.md"),
		`---\nname: ${name}\ndescription: ${description}\n${extra}---\n\nPRIVATE BODY ${name}\n`,
	);
}

function fakeEngine(evaluate: SemanticDecisionEngine["evaluate"]): SemanticDecisionEngine {
	return {
		id: "fixture",
		model: "fixture",
		evaluate,
		capabilities: () => ({
			boolean: true,
			choice: true,
			score: false,
			set: false,
			fullDistributions: true,
			parallelIndependentDecisions: true,
			confidenceProvenance: "native_calibrated",
		}),
	};
}

it("discovers team formation in English and Portuguese without routing ordinary bot work", async () => {
	const skills = loadSkillsFromDir({ dir: getBundledSkillsDir(), source: "user" }).skills;
	expect(skills.some((skill) => skill.name === "design-bot-team")).toBe(true);
	const positive = [
		"build my first team of AI agents",
		"Build my first full team of AI agents, from zero.",
		"Crie minha primeira equipe completa de agentes de IA.",
		"build a persistent team of AI agents",
		"montar minha equipe de bots",
		"help me set up my first bot team",
		"build me a bot team.",
		"criar minha equipe de agentes de IA",
		"crie uma equipe de bots",
		"monte minha equipe de bots",
		"I need a team of bots.",
		"quero uma equipe de bots",
		"do not build a bot team; build a bot team.",
	];
	const negative = [
		"create a bot for my team",
		"send a message to my bot team",
		"create a task for my bot team",
		"set up a meeting for my bot team",
		"schedule my bot team",
		"delegate this coding task to agents",
		"criar um bot para minha equipe",
		"enviar uma mensagem para minha equipe de bots",
		"agendar uma reunião da equipe de bots",
		"do not build my bot team",
		"não crie uma equipe de bots",
	];
	for (const query of [...positive, ...negative]) {
		const vault = new SkillVaultController({ getSkills: () => skills });
		const expected = positive.includes(query);
		if (expected) expect((await vault.search(query)).candidates[0]?.name).toBe("design-bot-team");
		expect(
			(await vault.discoverForTurnPrompt(query)).headers.some((header) => header.name === "design-bot-team"),
		).toBe(expected);
	}
	const vault = new SkillVaultController({ getSkills: () => skills });
	expect(await vault.search("design-bot-team")).toMatchObject({
		ranking: "exact",
		candidates: [{ name: "design-bot-team" }],
	});
	expect(vault.exclude("design-bot-team", "Owner preference").ok).toBe(true);
	expect((await vault.search(positive[0]!)).candidates.some((candidate) => candidate.name === "design-bot-team")).toBe(
		false,
	);
	expect(
		(await vault.discoverForTurnPrompt(positive[0]!)).headers.some((header) => header.name === "design-bot-team"),
	).toBe(false);
	const unavailable = new SkillVaultController({
		getSkills: () => skills.filter((skill) => skill.name !== "design-bot-team"),
	});
	expect(
		(await unavailable.search(positive[0]!)).candidates.some((candidate) => candidate.name === "design-bot-team"),
	).toBe(false);
	const evaluate = vi.fn<SemanticDecisionEngine["evaluate"]>();
	const fixture = fakeEngine(evaluate);
	const engine = { ...fixture, capabilities: () => ({ ...fixture.capabilities(), choice: true }) };
	const withSystemOne = new SkillVaultController({ getSkills: () => skills, getSemanticEngine: () => engine });
	expect(await withSystemOne.search(positive[0]!)).toMatchObject({
		ranking: "intent",
		candidates: [{ name: "design-bot-team" }],
	});
	expect(evaluate).not.toHaveBeenCalled();
});

it("separates local pi-chat peers from bot groups and task workers across turns", async () => {
	const core = loadSkillsFromDir({ dir: getBundledSkillsDir(), source: "user" });
	const chat = loadSkillsFromDir({ dir: join(getBundledExtensionsDir(), "pi-chat", "skills"), source: "user" });
	expect(chat.diagnostics).toEqual([]);
	const skills = [...core.skills, ...chat.skills];
	const vault = new SkillVaultController({ getSkills: () => skills });
	const suggestions = async (query: string) =>
		(await vault.discoverForTurnPrompt(query)).headers.map(({ name }) => name);
	expect(await suggestions("List my pi-chat peers")).toEqual(["pi-chat"]);
	expect(await suggestions("Build my first full team of AI agents")).toEqual(["design-bot-team"]);
	expect(await suggestions("Ask the support team about today's queue")).toEqual([]);
	expect(await suggestions("Check the worker mailbox for replies")).toEqual([]);
	expect(await suggestions("Liste os pares do pi-chat")).toEqual(["pi-chat"]);
	expect(await vault.createWorkerDiscovery().discoverTopK("list pi-chat peers")).toEqual([]);
	expect(vault.read("pi-chat", "model", true).ok).toBe(false);
});

it("arbitrates literal opt-in triggers while leaving unconfigured skills and explicit search available", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-skill-triggers-"));
	try {
		writeSkill(
			root,
			"evidence-gated-tdd",
			"TDD, ordinary implementation and add tests.",
			'triggers: ["tdd", "add tests", "use desenvolvimento orientado a testes"]\n',
		);
		writeSkill(root, "workflow-a", "Cache deployment guidance.", 'triggers: ["deploy cache"]\n');
		writeSkill(root, "workflow-b", "Cache deployment guide.", 'triggers: ["deploy cache"]\n');
		writeSkill(root, "disabled-auto", "Cache deployment disabled.", "triggers: []\n");
		writeSkill(root, "legacy-a", "Cache deployment checks.");
		writeSkill(root, "legacy-b", "Cache deployment rollback.");
		writeSkill(root, "invalid", "Cache deployment invalid.", 'triggers: ["cache.*"]\n');
		writeSkill(root, "explain-diagram", "Draw diagrams.", "triggers: []\n");
		writeSkill(root, "drawing-workflow", "Diagram making.", 'triggers: ["draw a diagram"]\n');
		const { skills, diagnostics } = loadSkillsFromDir({ dir: root, source: "user" });
		expect(skills.find((skill) => skill.name === "invalid")?.triggers).toEqual([]);
		expect(diagnostics.some((entry) => entry.message.includes("triggers"))).toBe(true);
		const makeDiscovery = () =>
			new SkillDiscovery({
				getEligibleSkills: () => skills,
				matchesWorkPaths: () => false,
				workPathsRevision: () => 0,
				now: Date.now,
			});
		const names = async (query: string) => (await makeDiscovery().discoverTopK(query)).map((entry) => entry.name);
		const ongoing = makeDiscovery();
		await ongoing.discoverTopK("please deploy cache");
		const beforeSwitch = ongoing.previewSkillHeaders().map((header) => header.name);
		expect(beforeSwitch.some((name) => name.startsWith("workflow-"))).toBe(true);
		await ongoing.discoverTopK("draw a diagram");
		const afterSwitch = ongoing.previewSkillHeaders().map((header) => header.name);
		expect(afterSwitch).toEqual(expect.arrayContaining(["legacy-a", "legacy-b", "explain-diagram"]));
		expect(afterSwitch.some((name) => name.startsWith("workflow-"))).toBe(false);
		const reused = new SkillVaultController({ getSkills: () => skills });
		const headers = async (prompt: string) =>
			(await reused.discoverForTurnPrompt(prompt)).headers.map(({ name }) => name);
		expect(await headers("use TDD")).toContain("evidence-gated-tdd");
		expect(await headers("do not use TDD")).not.toContain("evidence-gated-tdd");
		expect(await headers("draw a diagram")).toContain("explain-diagram");
		expect(await headers("review these ordinary changes")).not.toContain("explain-diagram");
		const selected = await names("please deploy cache");
		expect(selected.filter((name) => name.startsWith("workflow-"))).toHaveLength(1);
		expect(selected).toEqual(expect.arrayContaining(["legacy-a", "legacy-b"]));
		expect(selected).not.toContain("disabled-auto");
		expect(await names("add tests for ordinary implementation")).not.toContain("evidence-gated-tdd");
		expect(await names("do not use TDD")).not.toContain("evidence-gated-tdd");
		expect(await names("please use TDD.")).toContain("evidence-gated-tdd");
		expect(await names("use desenvolvimento orientado a testes")).toContain("evidence-gated-tdd");
		expect(await names("não use desenvolvimento orientado a testes")).not.toContain("evidence-gated-tdd");
		expect(await names("not TDD")).not.toContain("evidence-gated-tdd");
		expect(await names("don't—use TDD")).not.toContain("evidence-gated-tdd");
		expect(await names("do not use TDD for docs; use TDD for implementation")).toContain("evidence-gated-tdd");
		expect(await names("do not deploy cache")).not.toContain("workflow-a");
		expect(await names("do not deploy cache")).not.toContain("workflow-b");
		expect(await names("draw a diagram")).toContain("explain-diagram");
		expect(await names("draw a diagram")).not.toContain("drawing-workflow");
		expect(await names("do not draw a diagram")).not.toContain("explain-diagram");
		expect(await names("do not draw a diagram")).not.toContain("drawing-workflow");
		expect(await names("do not draw a diagram for the first part; draw a diagram for the second")).toContain(
			"explain-diagram",
		);
		const vault = new SkillVaultController({ getSkills: () => skills });
		expect(await vault.search("disabled-auto")).toMatchObject({
			ranking: "exact",
			candidates: [{ name: "disabled-auto" }],
		});
		expect(vault.load("disabled-auto", "model").ok).toBe(true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("ranks eligible external semantic candidates before applying the candidate cap", async () => {
	const path = "/skills/external/SKILL.md";
	const external = {
		name: "external",
		description: "Specialist guidance.",
		filePath: path,
		baseDir: "/skills/external",
		sourceInfo: createSyntheticSourceInfo(path, { source: "fixture" }),
		disableModelInvocation: false,
	};
	const configured = Array.from({ length: 201 }, (_, index) => ({
		...external,
		name: `configured-${index}`,
		description: "orphan",
		triggers: [],
	}));
	const evaluate = vi.fn<SemanticDecisionEngine["evaluate"]>(async (program) =>
		createDecisionEvaluation({
			programId: program.id,
			programVersion: program.version,
			engineId: "fixture",
			model: "fixture",
			confidenceProvenance: "native_calibrated",
			results: {
				has_match: certainBooleanResult(true, "required_true", {
					value: 1,
					provenance: "native_calibrated",
					isCalibrated: true,
				}),
			},
		}),
	);
	const fixture = fakeEngine(evaluate);
	const engine = { ...fixture, capabilities: () => ({ ...fixture.capabilities(), choice: true }) };
	const discovery = new SkillDiscovery({
		getEligibleSkills: () => [...configured, external],
		getSemanticEngine: () => engine,
		matchesWorkPaths: () => false,
		workPathsRevision: () => 0,
		now: Date.now,
	});
	expect(await discovery.discoverTopK("orphan")).toMatchObject([{ name: "external" }]);
	expect(evaluate).toHaveBeenCalledOnce();
});

it("searches the current catalog semantically before reading roots for a paraphrase", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-skill-paraphrase-"));
	try {
		writeSkill(root, "chart-review", "Guidance for reviewing charts.");
		const { skills } = loadSkillsFromDir({ dir: root, source: "user" });
		const refreshSkills = vi.fn();
		const evaluate = vi.fn<SemanticDecisionEngine["evaluate"]>(async (program, state) =>
			createDecisionEvaluation({
				programId: program.id,
				programVersion: program.version,
				engineId: "fixture",
				model: "fixture",
				confidenceProvenance: "native_calibrated",
				results: {
					has_match: certainBooleanResult(
						(state as { query: string }).query !== "inspect choreography" || refreshSkills.mock.calls.length > 0,
						"required_true",
						{
							value: 1,
							provenance: "native_calibrated",
							isCalibrated: true,
						},
					),
				},
			}),
		);
		const engine = fakeEngine(evaluate);
		const vault = new SkillVaultController({
			getSkills: () => skills,
			refreshSkills,
			getSemanticEngine: () => engine,
		});
		expect(await vault.search("assess the plot")).toMatchObject({
			ranking: "semantic",
			candidates: [{ name: "chart-review" }],
		});
		expect(await vault.search("assess the plot")).toMatchObject({ semantic: "reused" });
		expect(evaluate).toHaveBeenCalledOnce();
		expect(refreshSkills).not.toHaveBeenCalled();

		const original = vault.previewSkillHeaders()[0]!;
		skills[0]!.description = "Updated guidance for reviewing charts and graphs.";
		const refreshed = vault.previewSkillHeaders()[0]!;
		expect(refreshed.section).toContain(skills[0]!.description);
		expect(refreshed.discovery?.order).toBe(original.discovery?.order);
		expect(refreshed.discovery?.sourceId).not.toBe(original.discovery?.sourceId);
		expect(await vault.search("assess the plot")).toMatchObject({
			candidates: [{ description: skills[0]!.description }],
		});
		expect(evaluate).toHaveBeenCalledTimes(2);
		expect(refreshSkills).not.toHaveBeenCalled();

		writeSkill(root, "animation-review", "Guidance for assessing animated transitions.");
		refreshSkills.mockImplementationOnce(() => {
			const added = loadSkillsFromDir({ dir: root, source: "user" }).skills.find(
				(skill) => skill.name === "animation-review",
			);
			skills.splice(0, skills.length, added!);
		});
		expect(await vault.search("inspect choreography")).toMatchObject({
			ranking: "semantic",
			candidates: [{ name: "animation-review" }],
		});
		expect(refreshSkills).toHaveBeenCalledOnce();
		expect(evaluate).toHaveBeenCalledTimes(4);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("reuses frontmatter by file version and still rediscovers changes under current admission", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-skill-frontmatter-"));
	try {
		writeSkill(root, "original-skill", "Original guidance.");
		const path = join(root, "original-skill", "SKILL.md");
		const cache = new SkillFrontmatterCache();
		let allowOriginal = true;
		const load = () =>
			loadSkills({
				cwd: root,
				agentDir: root,
				skillPaths: [root],
				includeDefaults: false,
				frontmatterCache: cache,
				isPathAllowed: (file) => allowOriginal || file !== path,
			});
		const original = cache.read(path);
		expect(load().skills).toMatchObject([{ name: "original-skill" }]);
		expect(cache.read(path)).toBe(original);

		writeFileSync(path, "---\nname: original-skill\ndescription: Revised guidance after editing the file.\n---\n");
		writeSkill(root, "new-skill", "New guidance.");
		expect(load().skills).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: "original-skill",
					description: "Revised guidance after editing the file.",
				}),
				expect.objectContaining({ name: "new-skill" }),
			]),
		);
		expect(cache.read(path)).not.toBe(original);
		allowOriginal = false;
		expect(load().skills).toMatchObject([{ name: "new-skill" }]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it.each([false, true])("appends only superseded workflow records on the wire (warm turn %s)", async (warm) => {
	const skills = loadSkillsFromDir({ dir: getBundledSkillsDir(), source: "user" }).skills;
	const vault = new SkillVaultController({ getSkills: () => skills, isWarmTurn: () => warm });
	const planner = new ProviderRequestContextController({
		skillVault: vault,
		applyContextGc: (messages) => applyContextGc(messages, { enabled: false }),
		applyPathAliases: (messages) => ({ messages }),
	});
	const first = "long-run-discipline";
	const team = "design-bot-team";
	expect(vault.loadMany([first, team], "model").ok).toBe(true);
	const plan = await planner.plan([], 0);
	const initial = adaptHostTransients(plan.transientMessages ?? []).slots;
	const { records } = reconcileTransientRecords([], initial, []);
	expect(plan.prepareCommit?.()).toBe(true);
	plan.commit?.();
	expect(records.map((row) => row.role === "custom" && row.customType)).toEqual([
		ACTIVE_SKILL_RECORD_KIND_PREFIX + first,
		ACTIVE_SKILL_RECORD_KIND_PREFIX + team,
	]);
	for (const answer of ["I do support, two hours per week.", "Go ahead with this team."]) {
		await vault.discoverForTurnPrompt(answer);
		expect(vault.previewSkillSections().map(({ name }) => name)).toEqual([first, team]);
	}
	const load = vault.load(team, "model");
	if (warm) {
		expect(load).toMatchObject({ ok: true, deferred: true });
		expect(vault.previewSkillSections().map(({ name }) => name)).toEqual([first, team]);
		expect(vault.drainDeferredAtColdMoment()).toEqual(["cold_skill_swap"]);
	} else expect(load).toMatchObject({ ok: true, evicted: [first] });
	const narrowed = await planner.plan(records, records.length);
	const slots = adaptHostTransients(narrowed.transientMessages ?? []).slots;
	const delta = reconcileTransientRecords(records, slots, records).records;
	expect(delta.map((row) => row.role === "custom" && row.customType)).toEqual([
		ACTIVE_SKILL_RECORD_KIND_PREFIX + first,
	]);
	expect(slots).toContainEqual(
		expect.objectContaining({ kind: ACTIVE_SKILL_RECORD_KIND_PREFIX + first, content: undefined }),
	);
	const unload = vault.unload(team);
	if (warm) {
		expect(unload).toMatchObject({ deferred: true, unloaded: [] });
		expect(vault.drainDeferredAtColdMoment()).toEqual(["cold_skill_swap"]);
	}
	const history = [...records, ...delta];
	const withdrawn = await planner.plan(history, history.length);
	const cleared = adaptHostTransients(withdrawn.transientMessages ?? []).slots;
	expect(cleared).toContainEqual(
		expect.objectContaining({ kind: ACTIVE_SKILL_RECORD_KIND_PREFIX + team, content: undefined }),
	);
});

it("reuses the request projection and its records while checking the file at dispatch", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-skill-projection-"));
	try {
		writeSkill(root, "chart-review", "Guidance for reviewing charts.");
		const { skills } = loadSkillsFromDir({ dir: root, source: "user" });
		const onSkillUsed = vi.fn();
		const vault = new SkillVaultController({ getSkills: () => skills, onSkillUsed });
		await vault.search("chart-review");
		expect(vault.load("chart-review", "model")).toMatchObject({ ok: true });
		const projection = vault.captureRequestContext();
		const planner = new ProviderRequestContextController({
			skillVault: vault,
			applyContextGc: (messages) => applyContextGc(messages, { enabled: false }),
			applyPathAliases: (messages) => ({ messages }),
		});
		const first = await planner.plan([], 0);
		const second = await planner.plan([], 0);
		const bodyOf = (messages: NonNullable<typeof first.transientMessages>) =>
			messages.find((row) => row.role === "custom" && row.customType.startsWith(ACTIVE_SKILL_RECORD_KIND_PREFIX));
		const body = bodyOf(first.transientMessages ?? []);
		expect(body).toBeDefined();
		expect(bodyOf(second.transientMessages ?? [])).toBe(body);
		expect(onSkillUsed).not.toHaveBeenCalled();
		expect(first.prepareCommit?.()).toBe(true);
		first.commit?.();
		expect(vault.captureRequestContext()).toBe(projection);
		expect(onSkillUsed).toHaveBeenCalledOnce();

		writeFileSync(
			skills[0]!.filePath,
			"---\nname: chart-review\ndescription: Guidance for reviewing charts.\n---\nDifferent body.\n",
		);
		expect(second.isDispatchCurrent?.()).toBe(false);
		expect(vault.captureRequestContext().sections).toMatchObject([
			{ name: "chart-review", section: expect.stringContaining("Different body.") },
		]);
		rmSync(skills[0]!.filePath, { force: true });
		expect(vault.captureRequestContext().sections).toEqual([]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it.each(["disabled", "failed", "unresponsive", "cancelled"] as const)(
	"keeps local discovery usable when semantic ranking is %s",
	async (mode) => {
		const root = mkdtempSync(join(tmpdir(), "pi-offline-skill-"));
		vi.useFakeTimers();
		try {
			writeSkill(root, "chart-review", "Guidance for reviewing charts.");
			writeSkill(root, "release-notes", "Guidance for preparing releases.");
			const { skills } = loadSkillsFromDir({ dir: root, source: "user" });
			const pending = Promise.withResolvers<DecisionEvaluation>();
			const evaluate = vi.fn<SemanticDecisionEngine["evaluate"]>(() =>
				mode === "failed" ? Promise.reject(new Error("Semantic engine unavailable")) : pending.promise,
			);
			const engine = mode === "disabled" ? undefined : fakeEngine(evaluate);
			const vault = new SkillVaultController({
				getSkills: () => skills,
				getSemanticEngine: () => engine,
				now: Date.now,
			});
			const caller = new AbortController();
			const search = vault.search("reviewing charts", { signal: caller.signal });

			if (mode === "cancelled") {
				const reason = new Error("Caller cancelled");
				caller.abort(reason);
				await expect(search).rejects.toBe(reason);
				expect(vault.previewSkillHeaders()).toEqual([]);
				return;
			}
			if (mode === "unresponsive") await vi.advanceTimersByTimeAsync(3_000);
			expect(await search).toMatchObject({ candidates: [{ name: "chart-review" }], ranking: "lexical" });
			expect(await vault.search("preparing releases")).toMatchObject({
				candidates: [{ name: "release-notes" }],
				ranking: "lexical",
			});
			expect(evaluate).toHaveBeenCalledTimes(mode === "disabled" ? 0 : 1);
			const headers = vault.previewSkillHeaders();
			expect(headers).toMatchObject([
				{ name: "chart-review", recordId: "skill-chart-review" },
				{ name: "release-notes", recordId: "skill-release-notes" },
			]);
			await vault.search("chart-review");
			expect(vault.previewSkillHeaders()).toEqual(headers);
			expect(vault.previewSkillSections()).toEqual([]);
			expect(vault.load("chart-review", "model")).toMatchObject({ ok: true });
		} finally {
			vi.useRealTimers();
			rmSync(root, { recursive: true, force: true });
		}
	},
);

it("asks for an eligible header, makes it sticky, and loads its body only on demand", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-discovered-skill-"));
	try {
		writeSkill(root, "catalog-a", "Guidance for exporting spreadsheets.");
		writeSkill(root, "catalog-b", "Guidance for comparing two charts.");
		writeSkill(root, "owner-only", "Owner-only chart comparison.", "disable-model-invocation: true\n");
		let inventory = loadSkillsFromDir({ dir: root, source: "user" }).skills;
		const confidence = { value: 1, provenance: "native_calibrated", isCalibrated: true } as const;
		const evaluate = vi.fn<SemanticDecisionEngine["evaluate"]>(async (program, state) => {
			expect(state).toEqual({
				query: "compare charts",
				candidates: {
					s0: { name: "catalog-b", description: "Guidance for comparing two charts." },
					s1: { name: "catalog-a", description: "Guidance for exporting spreadsheets." },
				},
			});
			return createDecisionEvaluation({
				programId: program.id,
				programVersion: program.version,
				engineId: "fixture",
				model: "fixture",
				confidenceProvenance: "native_calibrated",
				results: {
					has_match: certainBooleanResult(true, "required_true", confidence),
					best_match: { kind: "choice", selected: "s0", distribution: { s0: 1, s1: 0 }, margin: 1, confidence },
				},
			});
		});
		const engine = fakeEngine(evaluate);
		let provider = "typesafe";
		const vault = new SkillVaultController({
			getSkills: () => inventory,
			getSemanticEngine: () => engine,
			getSemanticProvider: () => provider,
		});

		expect(vault.previewSkillHeaders()).toEqual([]);
		expect(await vault.search("compare charts")).toEqual({
			candidates: [{ name: "catalog-b", description: "Guidance for comparing two charts." }],
			ranking: "semantic",
		});
		expect(evaluate).toHaveBeenCalledOnce();
		const headers = vault.previewSkillHeaders();
		expect(headers).toMatchObject([{ name: "catalog-b", recordId: "skill-catalog-b" }]);
		expect(headers[0]?.section).not.toContain("PRIVATE BODY");
		expect(vault.previewSkillSections()).toEqual([]);
		await vault.search("catalog-b");
		expect(await vault.search("compare charts")).toMatchObject({ ranking: "semantic", semantic: "reused" });
		expect(vault.previewSkillHeaders()).toEqual(headers);
		expect(evaluate).toHaveBeenCalledOnce();
		provider = "openrouter";
		expect(await vault.search("compare charts")).toMatchObject({ ranking: "semantic" });
		expect(evaluate).toHaveBeenCalledTimes(2);
		expect(vault.previewSkillHeaders()).toEqual(headers);
		expect(vault.load("catalog-b", "model")).toMatchObject({ ok: true });
		expect(vault.previewSkillSections()[0]?.section).toContain("PRIVATE BODY catalog-b");

		inventory = inventory.filter((skill) => skill.name !== "catalog-b");
		expect(vault.previewSkillHeaders()).toEqual([]);
		expect(vault.previewSkillSections()).toEqual([]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("abstains from partial-word and tied keyword matches", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-skill-keywords-"));
	try {
		writeSkill(root, "article-writing", "Guidance for drafting long-form stories.");
		writeSkill(root, "chart-review", "Guidance for reviewing visuals.");
		writeSkill(root, "chart-authoring", "Guidance for creating visuals.");
		const { skills } = loadSkillsFromDir({ dir: root, source: "user" });
		const vault = new SkillVaultController({ getSkills: () => skills });
		expect((await vault.search("art")).candidates).toEqual([]);
		expect(await vault.search("chart")).toMatchObject({ candidates: [], ambiguous: true });
		expect(vault.previewSkillHeaders()).toEqual([]);
		expect(await vault.search("authoring charts")).toMatchObject({ candidates: [{ name: "chart-authoring" }] });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

function pendingSkillMatch() {
	const pending = Promise.withResolvers<DecisionEvaluation>();
	const evaluate = vi.fn<SemanticDecisionEngine["evaluate"]>(() => pending.promise);
	const engine = fakeEngine(evaluate);
	const resolveMatch = () => {
		const [program] = evaluate.mock.calls[0]!;
		pending.resolve(
			createDecisionEvaluation({
				programId: program.id,
				programVersion: program.version,
				engineId: engine.id,
				model: engine.model,
				confidenceProvenance: "native_calibrated",
				results: {
					has_match: certainBooleanResult(true, "required_true", {
						value: 1,
						provenance: "native_calibrated",
						isCalibrated: true,
					}),
				},
			}),
		);
	};
	return { engine, evaluate, resolveMatch };
}

it.each(["current", "description", "location", "provider", "engine", "paths", "reset", "abort"])(
	"commits a delayed automatic skill match only to its original ranking context (%s)",
	async (change) => {
		const filePath = "/skills/chart-review/SKILL.md";
		const skill = {
			name: "chart-review",
			description: "Guidance for reviewing charts.",
			filePath,
			baseDir: "/skills/chart-review",
			sourceInfo: createSyntheticSourceInfo(filePath, { source: "fixture" }),
			disableModelInvocation: false,
		};
		const match = pendingSkillMatch();
		let engine = match.engine;
		let provider = "typesafe";
		let revision = 0;
		let resetOnRead = false;
		const refreshSkills = vi.fn();
		const discovery: SkillDiscovery = new SkillDiscovery({
			getEligibleSkills: () => {
				if (resetOnRead) {
					resetOnRead = false;
					discovery.clear();
				}
				return [skill];
			},
			refreshSkills,
			getSemanticEngine: () => engine,
			getSemanticProvider: () => provider,
			matchesWorkPaths: () => false,
			workPathsRevision: () => revision,
			now: Date.now,
		});
		const caller = new AbortController();
		const pending = discovery.discoverTopK("assess the plot", { signal: caller.signal });
		expect(match.evaluate).toHaveBeenCalledOnce();
		expect(refreshSkills).toHaveBeenCalledOnce();
		if (change === "description") skill.description = "Guidance for comparing bar charts.";
		if (change === "location") skill.filePath = "/replacement/chart-review/SKILL.md";
		if (change === "provider") provider = "openrouter";
		if (change === "engine") engine = fakeEngine(match.evaluate);
		if (change === "paths") revision++;
		if (change === "reset") resetOnRead = true;
		if (change === "abort") caller.abort(new Error("Cancelled"));
		match.resolveMatch();

		if (change === "abort") await expect(pending).rejects.toBe(caller.signal.reason);
		else expect(await pending).toMatchObject(change === "current" ? [{ name: skill.name }] : []);
		expect(discovery.previewSkillHeaders().map((header) => header.name)).toEqual(
			change === "current" ? [skill.name] : [],
		);
		if (change === "current") {
			expect(await discovery.discoverTopK("reviewing charts")).toMatchObject([{ name: skill.name }]);
			expect(refreshSkills).toHaveBeenCalledOnce();
		}
		expect(match.evaluate).toHaveBeenCalledOnce();
	},
);

it("restores a returning session's headers without accepting another session's pending search", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-skill-resume-"));
	try {
		writeSkill(root, "chart-review", "Guidance for reviewing charts.");
		const { skills } = loadSkillsFromDir({ dir: root, source: "user" });
		const { engine, evaluate, resolveMatch } = pendingSkillMatch();
		let session = "original";
		const vault = new SkillVaultController({
			getSkills: () => skills,
			getSessionManager: () => ({ getSessionId: () => session, getEntryCount: () => 0, getEntriesSince: () => [] }),
			getSemanticEngine: () => engine,
		});
		const planner = new ProviderRequestContextController({
			skillVault: vault,
			applyContextGc: (messages) => applyContextGc(messages, { enabled: false }),
			applyPathAliases: (messages) => ({ messages }),
		});
		await vault.search("chart-review");
		const first = await planner.plan([], 0);
		const { records } = reconcileTransientRecords([], adaptHostTransients(first.transientMessages ?? []).slots, []);
		expect(records).toHaveLength(1);
		session = "other";
		await planner.plan([], 0);
		expect(vault.previewSkillHeaders()).toEqual([]);
		const pending = vault.search("assess the plot");
		expect(evaluate).toHaveBeenCalledOnce();
		session = "original";
		const resumed = await planner.plan(records, records.length);
		resolveMatch();
		expect((await pending).candidates).toEqual([]);
		expect(vault.previewSkillHeaders()).toMatchObject([{ name: "chart-review" }]);
		const replay = adaptHostTransients(resumed.transientMessages ?? []).slots;
		expect(reconcileTransientRecords(records, replay, records).records).toEqual([]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("shares an identical in-flight judgment without letting one caller cancel the other", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-shared-skill-search-"));
	try {
		writeSkill(root, "chart-review", "Guidance for reviewing charts.");
		const { skills } = loadSkillsFromDir({ dir: root, source: "user" });
		const { engine, evaluate, resolveMatch } = pendingSkillMatch();
		const vault = new SkillVaultController({ getSkills: () => skills, getSemanticEngine: () => engine });
		const abort = new AbortController();
		const first = vault.search("reviewing charts", { signal: abort.signal });
		const second = vault.search("reviewing charts");
		const reason = new Error("Stop this wait");
		abort.abort(reason);
		await expect(first).rejects.toBe(reason);
		expect(evaluate).toHaveBeenCalledOnce();
		const [, , options] = evaluate.mock.calls[0]!;
		expect(options?.signal?.aborted).toBe(false);
		resolveMatch();
		expect(await second).toMatchObject({ ranking: "semantic", candidates: [{ name: "chart-review" }] });
		expect(vault.previewSkillHeaders()).toMatchObject([{ name: "chart-review" }]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("keeps stable record identities for a bounded set of headers and keeps worker selections separate", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-skill-header-slots-"));
	try {
		for (let i = 0; i < 9; i++) writeSkill(root, `skill-${i}`, "Specialist guidance.");
		writeSkill(root, "effectful", "External workflow guidance.", "effects: [network]\n");
		const { skills } = loadSkillsFromDir({ dir: root, source: "user" });
		const vault = new SkillVaultController({ getSkills: () => skills });
		const worker = createWorkerSkillAccess(vault).getSkillReadBroker();
		expect((await worker.search("effectful")).candidates).toEqual([]);
		expect(worker.read("effectful")).toMatchObject({ ok: false, reason: "not_found" });
		await worker.search("skill-0");
		expect(worker.headers?.previewSkillHeaders()).toMatchObject([{ name: "skill-0" }]);
		expect(vault.previewSkillHeaders()).toEqual([]);

		for (let i = 0; i < 9; i++) await vault.search(`skill-${i}`);
		const headers = vault.previewSkillHeaders();
		expect(headers).toHaveLength(8);
		expect(headers.map(({ recordId }) => recordId)).toEqual(
			Array.from({ length: 8 }, (_, index) => `skill-skill-${index + 1}`),
		);
		expect(worker.headers?.previewSkillHeaders()).toMatchObject([{ name: "skill-0" }]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("retains the accepted header across worker attempts without appending a duplicate", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-worker-skill-retry-"));
	try {
		writeSkill(root, "worker-guide", "Guidance for worker tasks.");
		let inventory = loadSkillsFromDir({ dir: root, source: "user" }).skills;
		const vault = new SkillVaultController({ getSkills: () => inventory });
		const access = createWorkerSkillAccess(vault);
		const newAttempt = () => {
			const worker = access.getSkillReadBroker("worker-1");
			const planner = new ProviderRequestContextController({
				skillDiscovery: worker.headers,
				applyContextGc: (messages) => applyContextGc(messages, { enabled: false }),
				applyPathAliases: (messages) => ({ messages }),
			});
			return { worker, planner };
		};

		const first = newAttempt();
		const cold = await first.planner.plan([], 0);
		await first.worker.search("worker-guide");
		expect(cold.isDispatchCurrent?.()).toBe(false);
		const plan = await first.planner.plan([], 0);
		const { slots } = adaptHostTransients(plan.transientMessages ?? []);
		const { records } = reconcileTransientRecords([], slots, []);
		expect(records).toMatchObject([{ customType: `${DISCOVERED_SKILL_RECORD_KIND_PREFIX}skill-worker-guide` }]);

		const next = newAttempt();
		const nextPlan = await next.planner.plan(records, records.length);
		expect(next.worker.headers?.previewSkillHeaders()).toEqual(first.worker.headers?.previewSkillHeaders());
		const repeated = adaptHostTransients(nextPlan.transientMessages ?? []).slots;
		expect(reconcileTransientRecords(records, repeated, records).records).toEqual([]);

		inventory = inventory.map((skill) => ({ ...skill, filePath: join(root, "replacement", "SKILL.md") }));
		const stale = newAttempt();
		const stalePlan = await stale.planner.plan(records, records.length);
		expect(stale.worker.headers?.previewSkillHeaders()).toEqual([]);
		const clears = adaptHostTransients(stalePlan.transientMessages ?? []).slots;
		expect(clears).toMatchObject([
			{ kind: `${DISCOVERED_SKILL_RECORD_KIND_PREFIX}skill-worker-guide`, content: undefined },
		]);

		await next.worker.search("worker-guide");
		const replacement = await next.planner.plan(records, records.length);
		const replacementSlots = adaptHostTransients(replacement.transientMessages ?? []).slots;
		const replacementRecords = reconcileTransientRecords(records, replacementSlots, records).records;
		expect(replacementRecords).toHaveLength(1);
		const active = newAttempt();
		const history = [...records, ...replacementRecords];
		await active.planner.plan(history, history.length);
		expect(active.worker.headers?.previewSkillHeaders()).toEqual(next.worker.headers?.previewSkillHeaders());
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("automatically discovers up to top-3 distinct skill headers once per user turn and sanctions the cache change", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-auto-skill-discovery-"));
	try {
		const distinctSkills: ReadonlyArray<readonly [string, string]> = [
			[
				"deploy-check-pipeline",
				"Verify deploy release pipeline stages, provenance attestations, and artifact digests.",
			],
			[
				"deploy-check-containers",
				"Inspect deploy release container images, SBOM manifests, and registry signatures.",
			],
			[
				"deploy-check-databases",
				"Validate deploy release schema migrations, lock timeouts, and PITR backup snapshots.",
			],
			[
				"deploy-check-networks",
				"Audit deploy release ingress certificates, weighted DNS records, and readiness probes.",
			],
			[
				"deploy-check-rollback",
				"Automate deploy release traffic draining, Helm chart rollbacks, and alert silences.",
			],
		];
		for (const [name, description] of distinctSkills) {
			writeSkill(root, name, description);
		}
		writeSkill(root, "unrelated-skill", "Manage local calendar reminders.");
		const inventory = loadSkillsFromDir({ dir: root, source: "user" }).skills;
		const vault = new SkillVaultController({ getSkills: () => inventory });
		const updates: Array<{ reason: string; modelScope?: string }> = [];
		const planner = new ProviderRequestContextController({
			skillVault: vault,
			discoverTurnSkillHeaders: (prompt, signal) => vault.discoverForTurnPrompt(prompt, { signal }),
			onSkillHeadersUpdated: (reason, modelScope) => updates.push({ reason, modelScope }),
			applyContextGc: (messages) => applyContextGc(messages, { enabled: false }),
			applyPathAliases: (messages) => ({ messages }),
		});

		const userTurn = [{ role: "user" as const, content: "deploy release pipeline stages", timestamp: 100 }];
		const plan = await planner.plan(userTurn, 0, undefined, {}, "anthropic/claude-sonnet-4-5");
		const headers = vault.previewSkillHeaders();
		expect(headers).toHaveLength(3);
		expect(headers.every((header) => header.name.startsWith("deploy-check-"))).toBe(true);
		expect(updates).toEqual([
			{ reason: "turn-start automatic skill discovery", modelScope: "anthropic/claude-sonnet-4-5" },
		]);
		expect(
			plan.transientMessages?.some(
				(message) =>
					message.role === "custom" && message.customType.startsWith(DISCOVERED_SKILL_RECORD_KIND_PREFIX),
			),
		).toBe(true);

		// Mid-turn tool results on the same user turn must not trigger re-discovery or extra header sanctions.
		const midTurn = [
			...userTurn,
			{
				role: "assistant" as const,
				content: [{ type: "text" as const, text: "checking" }],
				api: "anthropic-messages" as const,
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse" as const,
				timestamp: 101,
			},
			{
				role: "toolResult" as const,
				toolCallId: "t1",
				toolName: "bash",
				content: [{ type: "text" as const, text: "ok" }],
				isError: false,
				timestamp: 102,
			},
		];
		await planner.plan(midTurn, 1, undefined, {}, "anthropic/claude-sonnet-4-5");
		expect(updates).toHaveLength(1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("skips automatic ranking on bare chat, throttles actionable refreshes, and arms outage cooldown", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-skill-cooldown-"));
	try {
		writeSkill(root, "deploy-helper", "Continue deployment rollouts after the OK signal.");
		const { skills } = loadSkillsFromDir({ dir: root, source: "user" });
		let nowMs = 1_000;
		const refreshSkills = vi.fn();
		const evaluate = vi.fn<SemanticDecisionEngine["evaluate"]>(async () => {
			throw new Error("outage");
		});
		const engine = fakeEngine(evaluate);
		const discovery = new SkillDiscovery({
			getEligibleSkills: () => skills,
			refreshSkills,
			getSemanticEngine: () => engine,
			matchesWorkPaths: () => false,
			workPathsRevision: () => 0,
			now: () => nowMs,
		});
		for (const ack of ["ok", "thanks", "sim", "continue", "lgtm", "hello!", "sounds good", "thank you"]) {
			expect(await discovery.discoverTopK(ack)).toEqual([]);
		}
		expect(evaluate).not.toHaveBeenCalled();
		expect(refreshSkills).not.toHaveBeenCalled();
		expect(discovery.previewSkillHeaders()).toEqual([]);

		await discovery.discoverTopK("inspect the cluster topology");
		expect(evaluate).toHaveBeenCalledTimes(1);
		expect(refreshSkills).toHaveBeenCalledTimes(1);
		nowMs += 1_000;
		await discovery.discoverTopK("review another unrelated topic");
		expect(evaluate).toHaveBeenCalledTimes(1);
		expect(refreshSkills).toHaveBeenCalledTimes(1);
		nowMs += 31_000;
		await discovery.discoverTopK("review another unrelated topic");
		expect(evaluate).toHaveBeenCalledTimes(2);
		expect(refreshSkills).toHaveBeenCalledTimes(2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("ranks skills with weighted BM25-style IDF, camelCase/snake_case splitting, safe morphology, and example suppression", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-skill-bm25f-"));
	try {
		writeSkill(root, "article-writing", "Guidance for drafting long-form stories.");
		writeSkill(root, "payment-webhooks", "Handle Stripe payment webhook retries and signature validation.");
		writeSkill(root, "webhook-core", "Generic webhook dispatch helper.");
		writeSkill(root, "webhook-logs", "Webhook delivery logs and audit helper.");
		writeSkill(root, "debug-traces", "Inspect runtime debug traces and stack frames.");
		writeSkill(root, "release-cutover", "Coordinate production release cutover windows.");
		writeSkill(root, "cluster-rollouts", "Manage cluster rollouts safely.");
		writeSkill(root, "policy-guard", "Enforce security policy compliance rules.");
		writeSkill(root, "cache-workflow", "Cache deployment helper.", 'triggers: ["deploy cache"]\n');
		const { skills } = loadSkillsFromDir({ dir: root, source: "user" });
		const vault = new SkillVaultController({ getSkills: () => skills });

		// camelCase and snake_case splitting, without cache collision against lowercase unsplit form
		expect((await vault.search("paymentWebhook")).candidates[0]?.name).toBe("payment-webhooks");
		expect((await vault.search("paymentwebhook")).candidates).toEqual([]);
		expect((await vault.search("payment_webhooks")).candidates[0]?.name).toBe("payment-webhooks");

		// IDF ranks rare domain term ("stripe") above common term ("webhook")
		expect((await vault.search("webhook stripe")).candidates[0]?.name).toBe("payment-webhooks");

		// Safe morphological stem fallback (no cross-stem false match like "police" -> "policy")
		expect((await vault.search("debugging")).candidates[0]?.name).toBe("debug-traces");
		expect((await vault.search("releases")).candidates[0]?.name).toBe("release-cutover");
		expect((await vault.search("rollout")).candidates[0]?.name).toBe("cluster-rollouts");
		expect((await vault.search("police")).candidates).toEqual([]);
		expect((await vault.search("art")).candidates).toEqual([]);

		// Example mentions (including quoted/backticked) suppress opt-in triggers
		const makeDiscovery = () =>
			new SkillDiscovery({
				getEligibleSkills: () => skills,
				matchesWorkPaths: () => false,
				workPathsRevision: () => 0,
				now: Date.now,
			});
		for (const prompt of [
			"e.g. deploy cache",
			"e.g. `deploy cache`",
			"for example, deploy cache",
			"for example, 'deploy cache'",
			"for example, try 'deploy cache'",
			"por exemplo, deploy cache",
		]) {
			const headers = await makeDiscovery().discoverTopK(prompt);
			expect(headers.some((h) => h.name === "cache-workflow")).toBe(false);
		}
		expect(
			(await makeDiscovery().discoverTopK("e.g. `foo`; please deploy cache")).some(
				(h) => h.name === "cache-workflow",
			),
		).toBe(true);
		expect((await makeDiscovery().discoverTopK("please deploy cache")).some((h) => h.name === "cache-workflow")).toBe(
			true,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
