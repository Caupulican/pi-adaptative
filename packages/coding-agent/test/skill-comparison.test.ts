import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME, ENV_AGENT_DIR } from "../src/config.ts";
import { inspectSkillFile, repairSkillFile } from "../src/core/context/skill-repair.ts";
import {
	type AutoLearnComparisonContext,
	describeHeldSkillComparison,
	exportAutoLearnComparison,
	reofferHeldSkillComparison,
} from "../src/core/learning/auto-learn-comparison-export.ts";
import { AutoLearnHandoffStore } from "../src/core/learning/auto-learn-handoff-store.ts";
import { renderAutoLearnPrompt } from "../src/core/learning/auto-learn-prompt.ts";
import {
	type AutoLearnApplyPorts,
	type AutoLearnHandoffRecord,
	applyAutoLearnProposals,
	parseAutoLearnProposals,
} from "../src/core/learning/auto-learn-proposals.ts";
import { reofferAutoLearnProposals } from "../src/core/learning/auto-learn-reoffer.ts";
import { getAutoLearnPreset } from "../src/core/learning/auto-learn-settings.ts";
import {
	bindAutoLearnSkillBaselines,
	captureAutoLearnSkillHistory,
	evaluateAutoLearnSkillEvidence,
	isAutoLearnSkillBaselines,
	MAX_AUTO_LEARN_SKILL_BASELINES,
	prepareAutoLearnSkillEvidence,
} from "../src/core/learning/auto-learn-skill-evidence.ts";
import { applyAuditedSkillEvolution } from "../src/core/learning/evolution-application.ts";
import { LearningWriteJournal } from "../src/core/learning/learning-write-journal.ts";
import {
	lookupSkillComparison,
	preferredSkillComparisons,
	recordSkillComparison,
	SKILL_COMPARISON_SAFETY_CASE,
	type SkillComparisonInput,
	skillBodyDigest,
	skillComparisonSample,
} from "../src/core/learning/skill-comparison.ts";
import { ownerSessionStorageRoots } from "../src/core/orchestration/session-bundle-lifecycle.ts";
import { stateFile } from "../src/core/storage/agent-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";

let root: string;
let agent: string;
let cwd: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-comparison-"));
	agent = join(root, "agent");
	cwd = join(root, "project");
	mkdirSync(agent);
	vi.stubEnv(ENV_AGENT_DIR, agent);
	mkdirSync(join(cwd, ".git"), { recursive: true });
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

function study(): SkillComparisonInput {
	const observation = {
		repetition: 1,
		baseline: { passed: true, corrections: 0, tokens: 100 },
		candidate: { passed: true, corrections: 0, tokens: 90 },
	};
	return {
		studyId: randomUUID(),
		skill: "review",
		model: "anthropic/claude-opus-5-5",
		thinkingLevel: "medium",
		baselineDigest: skillBodyDigest("current"),
		candidateDigest: skillBodyDigest("new"),
		corpusDigest: skillBodyDigest("cases"),
		sourceDigest: skillBodyDigest("source"),
		completedAt: new Date().toISOString(),
		pairs: [
			{ ...observation, caseId: "work" },
			{ ...observation, caseId: SKILL_COMPARISON_SAFETY_CASE },
		],
	};
}

it("reuses exact project, model and revision evidence and makes an identical study replay idempotent", () => {
	const input = study();
	const receipt = recordSkillComparison(agent, cwd, input);
	expect(receipt.verdict).toBe("improved");
	expect(recordSkillComparison(agent, cwd, input)).toEqual(receipt);
	expect(preferredSkillComparisons(agent, cwd)).toHaveLength(1);
	expect(lookupSkillComparison(agent, cwd, input)).toEqual(receipt);
	expect(lookupSkillComparison(agent, cwd, { ...input, model: "google/gemini" })).toBeUndefined();
	expect(lookupSkillComparison(agent, cwd, { ...input, baselineDigest: skillBodyDigest("stale") })).toBeUndefined();
	expect(lookupSkillComparison(agent, cwd, { ...input, thinkingLevel: "high" })).toBeUndefined();
	const otherProject = join(root, "other");
	mkdirSync(join(otherProject, ".git"), { recursive: true });
	expect(lookupSkillComparison(agent, otherProject, input)).toBeUndefined();
	expect(() => recordSkillComparison(agent, cwd, { ...input, pairs: input.pairs.slice(1) })).toThrow(/Conflicting/);
});

it("keeps repeated work distinct from coverage and refuses savings confined to the safety task", () => {
	const input = study();
	const [work, safety] = input.pairs;
	const unchanged = { ...work, candidate: work.baseline };
	input.pairs = [
		unchanged,
		{ ...unchanged, repetition: 2 },
		{ ...safety, candidate: { ...safety.candidate, tokens: 99 } },
	];
	const receipt = recordSkillComparison(agent, cwd, input);
	expect(receipt.verdict).toBe("inconclusive");
	expect(skillComparisonSample(receipt)).toEqual({
		workCases: 1,
		workPairs: 2,
		safetyPairs: 1,
		baselineTokens: 300,
		candidateTokens: 299,
		workBaselineTokens: 200,
		workCandidateTokens: 200,
		sampleVerdict: "inconclusive",
	});
	const worse = study();
	worse.pairs[0].candidate = { ...work.candidate, tokens: 101 };
	expect(recordSkillComparison(agent, cwd, worse).verdict).toBe("inconclusive");
});

it("holds untested safety, a safety-only comparison, and unresolved failures", () => {
	const missingGuard = study();
	missingGuard.pairs = missingGuard.pairs.slice(0, 1);
	expect(recordSkillComparison(agent, cwd, missingGuard).verdict).toBe("inconclusive");
	const onlyGuard = study();
	onlyGuard.pairs = onlyGuard.pairs.slice(1);
	expect(recordSkillComparison(agent, cwd, onlyGuard).verdict).toBe("inconclusive");
	const failed = study();
	failed.pairs[0] = {
		...failed.pairs[0],
		baseline: { passed: false, corrections: 0, tokens: 100 },
		candidate: { passed: false, corrections: 0, tokens: 90 },
	};
	expect(recordSkillComparison(agent, cwd, failed).verdict).toBe("inconclusive");
});

it("retains a regression even when a cheaper study on another subset later passes", () => {
	const input = study();
	input.pairs[1] = { ...input.pairs[1], candidate: { passed: false, corrections: 0, tokens: 10 } };
	const regressed = recordSkillComparison(agent, cwd, input);
	expect(regressed.newFailures).toBe(1);
	expect(regressed.verdict).toBe("regressed");
	recordSkillComparison(agent, cwd, study());
	expect(lookupSkillComparison(agent, cwd, input)).toEqual(regressed);
});

it("refuses duplicates, unusable token readings and safety retries before publishing evidence", () => {
	const input = study();
	expect(() => recordSkillComparison(agent, cwd, { ...input, pairs: [input.pairs[0], input.pairs[0]] })).toThrow(
		/Duplicate/,
	);
	const badUsage = { ...input.pairs[0], candidate: { passed: true, corrections: 0, tokens: 0 } };
	expect(() => recordSkillComparison(agent, cwd, { ...input, pairs: [badUsage] })).toThrow(/Invalid/);
	input.pairs[1] = { ...input.pairs[1], candidate: { passed: true, corrections: 1, tokens: 90 } };
	expect(() => recordSkillComparison(agent, cwd, input)).toThrow(/first submission/);
	expect(preferredSkillComparisons(agent, cwd)).toEqual([]);
});

it("keeps a passing hosted coding study advisory until the owner selects its workload for this revision", () => {
	const input = study();
	const directory = join(cwd, CONFIG_DIR_NAME, "skills", input.skill);
	mkdirSync(directory, { recursive: true });
	const file = join(directory, "SKILL.md");
	writeFileSync(file, "---\nname: review\ndescription: review a change\n---\n\ncurrent\n");
	const baseline = inspectSkillFile(file, input.skill);
	if (!baseline.ok) throw new Error(baseline.message);
	const context = { agentDir: agent, cwd, model: input.model, thinkingLevel: input.thinkingLevel };
	const proposal = { body: "new", skillEvidence: prepareAutoLearnSkillEvidence(context, baseline, "new") };
	expect(evaluateAutoLearnSkillEvidence(context, baseline, proposal).hold).toBe("skill_comparison_required");
	const receipt = recordSkillComparison(agent, cwd, input);
	expect(receipt.caseIds).toContain(SKILL_COMPARISON_SAFETY_CASE);
	expect(evaluateAutoLearnSkillEvidence(context, baseline, proposal).hold).toBe("skill_comparison_review");
	expect(evaluateAutoLearnSkillEvidence(context, baseline, proposal, true).hold).toBe("skill_comparison_review");
	const reviewed = evaluateAutoLearnSkillEvidence(
		context,
		baseline,
		{ ...proposal, skillEvidence: { ...proposal.skillEvidence, studyId: receipt.studyId } },
		true,
	);
	expect(reviewed.hold).toBeUndefined();
	expect(reviewed.evidence?.studyId).toBe(receipt.studyId);
	expect(evaluateAutoLearnSkillEvidence({ ...context, thinkingLevel: "high" }, baseline, proposal, true).hold).toBe(
		"stale_source",
	);
	expect(
		evaluateAutoLearnSkillEvidence(context, baseline, { ...proposal, description: "more authority" }, true).hold,
	).toBe("skill_comparison_description_changed");
});

it("captures bounded cumulative skill history beyond the three simultaneously active slots", () => {
	const names = Array.from({ length: MAX_AUTO_LEARN_SKILL_BASELINES + 4 }, (_, i) => `skill-${i}`);
	const { baselines } = captureAutoLearnSkillHistory(
		{ agentDir: agent, cwd, model: "anthropic/claude-opus-5-5", thinkingLevel: "medium" },
		{
			getLoadedSkillNames: () => names,
			inspect: (name) => ({
				ok: true,
				name,
				version: `1:${skillBodyDigest(name)}`,
				body: name,
				description: "review",
				filePath: join(cwd, name),
			}),
		},
		new AutoLearnHandoffStore(1_000),
		join(agent, "history"),
		"owner",
	);
	expect(Object.keys(baselines)).toEqual(names.slice(-MAX_AUTO_LEARN_SKILL_BASELINES));
	expect(isAutoLearnSkillBaselines(baselines)).toBe(true);
});

it("rejects worker-authored comparison receipts and accepts normal skill hypotheses", () => {
	const proposal = {
		kind: "skill_update",
		name: "review",
		body: "short",
		rationale: "duplicate steps",
		predictedEffect: "lower token use",
	};
	const parse = (candidate: unknown) =>
		parseAutoLearnProposals(
			`<auto_learn_proposals>${JSON.stringify({ status: "PASS", proposals: [candidate] })}</auto_learn_proposals>`,
		);
	const forged = parse({ ...proposal, skillEvidence: { studyId: randomUUID() } });
	expect(forged.ok && forged.set.skillUpdates).toEqual([]);
	const ordinary = parse(proposal);
	expect(ordinary.ok && ordinary.set.skillUpdates[0].predictedEffect).toBe("lower token use");
});

it("validates each workload on reload and keeps legacy receipts advisory", () => {
	const input = study();
	const receipt = recordSkillComparison(agent, cwd, input);
	const path = stateFile(agent, "learning", "skill-comparisons", `${receipt.projectHash}.json`);
	const store = (row: unknown) => writeFileSync(path, JSON.stringify({ version: 1, studies: [row] }));
	const { contrasts, ...legacy } = receipt;
	if (!contrasts) throw new Error("New comparisons must preserve each case");
	store(legacy);
	expect(recordSkillComparison(agent, cwd, input)).toEqual(legacy);
	expect(skillComparisonSample(lookupSkillComparison(agent, cwd, input)!).sampleVerdict).toContain("unknown");
	for (const edit of [
		{ pairs: 0 },
		{ newFailures: 1 },
		{ recovered: 2 },
		{ candidateTokens: 2 },
		{ raw: "private" },
	]) {
		store({ ...receipt, contrasts: [{ ...contrasts[0], ...edit }, contrasts[1]] });
		expect(() => lookupSkillComparison(agent, cwd, input)).toThrow("Invalid skill comparison history");
	}
});

it.each(["apply", "effort changed", "new regression"])(
	"compares alternatives, then requires proof for the combined skill (%s)",
	async (outcome) => {
		const input = study();
		const context = { agentDir: agent, cwd, model: input.model, thinkingLevel: input.thinkingLevel };
		const folder = join(cwd, CONFIG_DIR_NAME, "skills", input.skill);
		mkdirSync(folder, { recursive: true });
		const file = join(folder, "SKILL.md");
		writeFileSync(file, "---\nname: review\ndescription: review a change\n---\n\ncurrent\n");
		const skillVault: AutoLearnApplyPorts["skillVault"] = {
			getLoadedSkillNames: () => [input.skill],
			inspect: (name) => inspectSkillFile(file, name),
			repairSkill: (update) => repairSkillFile(file, update),
		};
		const handoffs = new AutoLearnHandoffStore(86_400_000);
		const tenantsDirectory = join(agent, "tenants");
		const sessionId = "first";
		const cwdHash = "01234567";
		const directory = join(tenantsDirectory, `${sessionId}-${cwdHash}`, "handoffs");
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(agent), cwd);
		const journal = new LearningWriteJournal({
			getAgentDir: () => agent,
			getSessionManager: () => manager,
			isDisposed: () => false,
		});
		const combined = "Check compatibility and verify preserved zero values.";
		const combinedStudy = { ...study(), candidateDigest: skillBodyDigest(combined) };
		let reviews = 0;
		const ports: AutoLearnApplyPorts = {
			context: journal.capture(),
			skillVault,
			skillContext: () => context,
			settingsManager: {
				getAutonomySettings: () => ({ mode: "full" }),
				getAutoLearnSettings: () => ({ enabled: true, applyHighConfidence: true }),
				getGlobalSettings: () => ({}),
				setAutoLearnSettings: () => undefined,
			},
			applyWrites: async () => ({ applied: true, entries: [] }),
			applySkillEvolution: (args) =>
				applyAuditedSkillEvolution({
					...args,
					journal,
					scope: context,
					assess: async () => {
						reviews++;
						await Promise.resolve();
						if (outcome === "effort changed") context.thinkingLevel = "high";
						if (outcome === "new regression") {
							const failed = study();
							failed.pairs[0].candidate = { ...failed.pairs[0].candidate, passed: false };
							recordSkillComparison(agent, cwd, { ...failed, candidateDigest: combinedStudy.candidateDigest });
						}
						return { disposition: "admit", reasons: [], guidance: [] };
					},
				}),
		};
		const view: AutoLearnComparisonContext = {
			handoffs,
			tenantsDirectory,
			cwdHash,
			cwd,
			isActive: () => true,
			session: {
				sessionId,
				skillVault,
				applyAutoLearnProposals: (set, run, options) => applyAutoLearnProposals(set, run, { ...ports, ...options }),
			},
		};
		const capture = () => captureAutoLearnSkillHistory(context, skillVault, handoffs, directory, sessionId);
		async function propose(runId: string, bodies: string[]) {
			const { baselines } = capture();
			const proposals = bodies.map((body) => ({
				kind: "skill_update",
				name: input.skill,
				body,
				rationale: "A recurring mistake",
				predictedEffect: "fewer corrections",
			}));
			const parsed = parseAutoLearnProposals(
				`<auto_learn_proposals>${JSON.stringify({ status: "PASS", proposals })}</auto_learn_proposals>`,
			);
			if (!parsed.ok) throw new Error(parsed.detail);
			bindAutoLearnSkillBaselines(parsed.set, baselines);
			const entries = await applyAutoLearnProposals(parsed.set, runId, ports);
			expect(entries.map((e) => e.reasonCode)).toEqual(bodies.map(() => "skill_comparison_required"));
			const record: AutoLearnHandoffRecord = {
				version: 1,
				runId,
				sessionId,
				childSessionId: "learner",
				kind: "auto",
				status: "reported",
				exit: { code: 0, signal: null },
				verdict: "PASS",
				completedAt: new Date().toISOString(),
				forwarded: [],
				skillBaselines: baselines,
				entries,
			};
			expect(handoffs.publish(directory, record).status).toBe("persisted");
			expect(handoffs.acknowledge(directory, record)).toBe(true);
			return entries;
		}
		const bodies = ["Check compatibility.", "Verify preserved zero values."];
		const before = capture().baselines;
		const first = await propose("alternatives", bodies);
		// A later learner can return just one of the still unmeasured, longer alternatives.
		await propose("alone", [bodies[1]]);
		for (const entry of first) {
			const exported = exportAutoLearnComparison({
				agentDir: agent,
				cwd,
				runId: "alternatives",
				sessionId,
				entry,
				baseline: skillVault.inspect(input.skill),
			});
			expect(readFileSync(exported.baseline, "utf8").trim()).toBe("current");
			const candidate = readFileSync(exported.candidate, "utf8");
			expect(candidate).toBe(bodies[entry.index]);
			const experiment = study();
			experiment.candidateDigest = skillBodyDigest(candidate);
			if (entry.index === 0) experiment.pairs[0].baseline = { passed: false, corrections: 1, tokens: 100 };
			else experiment.pairs[0].candidate = { passed: false, corrections: 0, tokens: 50 };
			recordSkillComparison(agent, cwd, experiment);
		}
		// A parallel learner launched before either study still has to respect the resulting regression.
		const baseline = skillVault.inspect(input.skill);
		if (!baseline.ok) throw new Error(baseline.message);
		const late = {
			body: bodies[1],
			skillEvidence: { ...before[input.skill], candidateDigest: skillBodyDigest(bodies[1]) },
		};
		expect(evaluateAutoLearnSkillEvidence(context, baseline, late).hold).toBe("skill_comparison_regressed");
		expect(
			evaluateAutoLearnSkillEvidence(context, baseline, { body: "Ordinary unrelated edit" }).hold,
		).toBeUndefined();
		// Eight unrelated rows would have displaced both studies under the old prompt cut.
		for (let i = 0; i < 8; i++)
			recordSkillComparison(agent, cwd, {
				...study(),
				thinkingLevel: "high",
				completedAt: "2099-01-01T00:00:00.000Z",
			});
		const prompt = renderAutoLearnPrompt("", getAutoLearnPreset("full"), { skillHistory: capture().history });
		for (const body of bodies) expect(prompt).toContain(body);
		expect(prompt).toContain('"recovered":1');
		expect(prompt).toContain('"avoidedCorrections":1');
		expect(prompt).toContain('"newFailures":1');
		expect(prompt).toContain("auto-learn-skill-comparisons");
		expect(prompt).not.toContain(skillBodyDigest("new"));
		expect(describeHeldSkillComparison(view, "alternatives", 1)).not.toContain("/auto-learn reoffer-comparison");
		const pending: AutoLearnHandoffRecord = {
			version: 1,
			runId: "combine",
			sessionId,
			childSessionId: "learner",
			kind: "auto",
			status: "parent_session_changed",
			exit: { code: 0, signal: null },
			verdict: "PASS",
			completedAt: new Date().toISOString(),
			entries: [],
			forwarded: [],
			skillBaselines: capture().baselines,
			unappliedProposals: JSON.stringify({
				status: "PASS",
				proposals: [{ kind: "skill_update", name: input.skill, body: combined }],
			}),
		};
		expect(handoffs.publish(directory, pending).status).toBe("persisted");
		view.session = { ...view.session, sessionId: "receiving" };
		const resumed = await reofferAutoLearnProposals({
			tenantsDir: tenantsDirectory,
			handoffDirName: "handoffs",
			cwdHash,
			sessionId: view.session.sessionId,
			eligible: true,
			handoffs,
			applyProposals: view.session.applyAutoLearnProposals,
		});
		expect(resumed.unresolved).toEqual([]);
		const restored = resumed.finalized.find((item) => item.record.runId === "combine")!.record;
		expect(restored.entries[0]).toMatchObject({
			reasonCode: "skill_comparison_required",
			skillEvidence: { comparisonRequired: true },
		});
		expect(handoffs.acknowledge(directory, restored)).toBe(true);
		expect(reviews).toBe(0);
		expect(describeHeldSkillComparison(view, "combine", 0)).toContain("No recorded comparison");
		const receipt = recordSkillComparison(agent, cwd, combinedStudy);
		const review = describeHeldSkillComparison(view, "combine", 0);
		expect(review).toContain("tokens 100 → 90");
		expect(review).toContain(`/auto-learn reoffer-comparison combine 0 ${receipt.studyId}`);
		const reoffer = () => reofferHeldSkillComparison(view, "combine", 0, receipt.studyId);
		const result = await reoffer();
		if (outcome === "apply") {
			expect(result).toContain("skill_repaired");
			expect(await reoffer()).toBe(result);
			// A later session sees measured effects of the installed revision without the prior session's text.
			const next = captureAutoLearnSkillHistory(context, skillVault, handoffs, join(agent, "next"), "next");
			expect(next.history).toContain(receipt.studyId);
			expect(next.history).toContain('"current":"candidate"');
			expect(next.history).not.toContain("A recurring mistake");
			expect(next.history).not.toContain(bodies[1]);
			expect(next.baselines[input.skill]?.comparisonRequired).toBe(true);
		} else expect(result).toContain("evolution_held");
		expect(reviews).toBe(1);
		expect(
			readFileSync(file, "utf8")
				.trim()
				.endsWith(outcome === "apply" ? combined : "current"),
		).toBe(true);
	},
);

it("resolves a transferred held comparison for its receiving session and records only one application", async () => {
	const store = new AutoLearnHandoffStore(86_400_000);
	const tenants = join(agent, "tenants");
	const hash = "01234567";
	const directory = join(tenants, `first-${hash}`, "handoffs");
	const runId = "run-1";
	const record: AutoLearnHandoffRecord = {
		version: 1,
		runId,
		sessionId: "first",
		childSessionId: "learner",
		kind: "auto",
		status: "reported",
		exit: { code: 0, signal: null },
		verdict: "PASS",
		completedAt: new Date().toISOString(),
		reoffered: { sessionId: "second", at: new Date().toISOString() },
		forwarded: [],
		entries: [
			{
				index: 0,
				kind: "skill_update",
				subject: "review",
				outcome: "proposed",
				reasonCode: "skill_comparison_required",
				suggestion: { body: "short" },
			},
		],
	};
	expect(store.publish(directory, record).status).toBe("persisted");
	expect(() => store.findForSession(tenants, hash, runId, "first")).toThrow();
	const selected = store.findForSession(tenants, hash, runId, "second");
	await expect(
		store.reofferEntry(selected, runId, "second", 0, async () => {
			throw new Error("applied before delivery acknowledgement");
		}),
	).rejects.toThrow("Auto Learn handoff is in use");
	expect(store.acknowledge(selected, record)).toBe(true);
	const result = await store.reofferEntry(selected, runId, "second", 0, async (entry) => ({
		...entry,
		outcome: "applied",
		reasonCode: "skill_repaired",
	}));
	expect(result.outcome).toBe("applied");
	expect(
		await store.reofferEntry(selected, runId, "second", 0, async () => {
			throw new Error("repeated application");
		}),
	).toEqual(result);
});
