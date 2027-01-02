import "./setup-tool-catalog.ts";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	AgentsMdStewardshipStore,
	applyApprovedAgentsMdProposal,
	buildBatchedAgentsMdProposal,
	DEFAULT_AGENTS_MD_BUDGET_POLICY,
	detectCodeSupersededSections,
	detectOverrideDecayPrunes,
	recordAgentsMdRuleOverride,
	rejectAgentsMdProposal,
	reviewAgentsMdStewardship,
	routeStewardshipLesson,
} from "../src/core/learning/agents-md-stewardship.ts";
import { applyAutoLearnProposals, parseAutoLearnProposals } from "../src/core/learning/auto-learn-proposals.ts";
import { normalizeOwnerRule } from "../src/core/project-rules/durable-owner-rules.ts";
import { resolveLearningPolicySettings } from "../src/core/settings/autonomy-edge-settings.ts";

describe("AGENTS.md stewardship (generic, proposal-only)", () => {
	it("routes recurring lessons to the lowest authoritative layer first", () => {
		expect(
			routeStewardshipLesson({
				ruleKey: "one-off",
				summary: "One-off note",
				recurringSessions: 1,
				recurringRepos: 1,
			}).layer,
		).toBe("none");

		expect(
			routeStewardshipLesson({
				ruleKey: "check-guard",
				summary: "Always reject null bytes on config writes",
				deterministicInvariant: true,
				recurringSessions: 3,
				recurringRepos: 2,
			}).layer,
		).toBe("code_guard");

		expect(
			routeStewardshipLesson({
				ruleKey: "release-workflow",
				summary: "Follow the release preflight workflow steps",
				repeatableWorkflow: true,
				recurringSessions: 2,
				recurringRepos: 2,
			}).layer,
		).toBe("skill");

		expect(
			routeStewardshipLesson({
				ruleKey: "project-convention",
				summary: "Keep widgets sorted by id in this repository",
				singleRepoOnly: true,
				scope: "project",
				recurringSessions: 2,
				recurringRepos: 1,
			}).layer,
		).toBe("project_agents_md");

		expect(
			routeStewardshipLesson({
				ruleKey: "concise-replies",
				summary: "Keep engineering status updates concise",
				scope: "global",
				recurringSessions: 2,
				recurringRepos: 2,
			}).layer,
		).toBe("global_agents_md");
	});

	it("detects code-superseded prose and override-decay prunes dynamically", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-agents-steward-triggers-"));
		try {
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			writeFileSync(
				join(agentDir, "repo-tiers.json"),
				JSON.stringify({
					schemaVersion: 1,
					defaultTier: "shared",
					precedence: ["defaultTier"],
					rules: [],
					overrides: [],
				}),
			);
			const content = [
				"# Standing Rules",
				"",
				"Follow the two-tier approval policy in repo-tiers.json: Tier 1 always gates, Tier 2 auto-executes in personal repos.",
				"",
				"Always use camelCase naming for helper modules across workspaces.",
				"",
				"Local test execution is on demand only; do not run tests locally unless explicitly requested.",
			].join("\n");

			const externalRule = normalizeOwnerRule(
				"Local test execution is on demand only; do not run tests locally unless requested.",
			);
			const superseded = detectCodeSupersededSections({
				content,
				agentDir,
				ownerRules: externalRule ? [externalRule] : [],
			});
			expect(superseded.map((item) => item.ruleKey)).toEqual([
				"superseded-repo-tier-policy",
				"superseded-local-test-guard-1",
			]);

			const nowMs = Date.now();
			for (let i = 0; i < 3; i++) {
				recordAgentsMdRuleOverride({
					agentDir,
					cwd: join(root, "repo-a"),
					ruleKey: "camelcase naming helper modules",
					reason: "rule_conflict",
					nowMs: nowMs + i * 1_000,
				});
			}
			const store = new AgentsMdStewardshipStore(agentDir);
			const decayed = detectOverrideDecayPrunes({
				content,
				overrides: store.read().overrides,
				threshold: 3,
				windowDays: 30,
				nowMs: nowMs + 5_000,
			});
			expect(decayed).toHaveLength(1);
			expect(decayed[0]!.evidenceCount).toBe(3);
			expect(decayed[0]!.trigger).toBe("override_decay_prune");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("enforces 1-in 1-out line and byte budgets, rejection cooldowns, and symlink-safe atomic writes", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-agents-steward-symlink-"));
		try {
			const dotfilesDir = join(root, "dotfiles");
			const agentDir = join(root, "agent");
			mkdirSync(dotfilesDir, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			const backingFile = join(dotfilesDir, "AGENTS.md");
			const symlinkPath = join(agentDir, "AGENTS.md");
			const initialContent = `${[
				"# Agent Preferences",
				"",
				"Step 1 checklist for manual deploy workflow:",
				"First check config.",
				"Then run build.",
				"",
				"Prefer concise technical prose.",
			].join("\n")}\n`;
			writeFileSync(backingFile, initialContent);
			symlinkSync(backingFile, symlinkPath);

			// Tight budget triggers 1-in, 1-out trim of the 3-line workflow block when adding a recurring rule.
			const built = buildBatchedAgentsMdProposal({
				agentDir,
				targetPath: symlinkPath,
				scope: "global",
				currentContent: initialContent,
				additions: [
					{
						ruleKey: "avoid-unsolicited-banners",
						summary: "Avoid unnecessary summary banners",
						content: "- Avoid unnecessary summary banners.",
						scope: "global",
						recurringSessions: 2,
						recurringRepos: 2,
					},
				],
				budget: {
					...DEFAULT_AGENTS_MD_BUDGET_POLICY,
					maxLines: 6,
					maxBytes: 256,
				},
			});
			expect(built.proposal).toBeDefined();
			expect(built.proposal!.afterStats.lines).toBeLessThanOrEqual(6);
			expect(built.proposal!.items.some((item) => item.trigger === "budget_trim")).toBe(true);
			expect(built.proposal!.unifiedDiff).toContain("--- a/AGENTS.md");
			expect(built.proposal!.unifiedDiff).toContain("+++ b/AGENTS.md");

			const review = reviewAgentsMdStewardship({
				agentDir,
				learningPolicy: { agentsMdMaxLines: 6, agentsMdMaxBytes: 256 },
				additions: [
					{
						ruleKey: "avoid-unsolicited-banners",
						summary: "Avoid unnecessary summary banners",
						content: "- Avoid unnecessary summary banners.",
						scope: "global",
						recurringSessions: 2,
						recurringRepos: 2,
					},
				],
			});
			expect(review.proposal).toBeDefined();
			const proposalId = review.proposal!.id;

			// Unapproved apply must refuse without touching the symlink or backing file.
			expect(applyApprovedAgentsMdProposal({ agentDir, proposalId, approvedByOwner: false }).ok).toBe(false);
			expect(readFileSync(backingFile, "utf8")).toBe(initialContent);

			// Approved apply must keep symlinkPath as a symlink while updating backingFile cleanly.
			const applied = applyApprovedAgentsMdProposal({ agentDir, proposalId, approvedByOwner: true });
			expect(applied.ok).toBe(true);
			expect(applied.preservedSymlink).toBe(true);
			expect(lstatSync(symlinkPath).isSymbolicLink()).toBe(true);
			expect(readFileSync(backingFile, "utf8")).toContain("Avoid unnecessary summary banners");

			// Rejection suppression prevents re-nagging for the rejected ruleKey.
			const second = reviewAgentsMdStewardship({
				agentDir,
				additions: [
					{
						ruleKey: "never-re-nag-rule",
						summary: "Rejected rule must enter cooldown",
						content: "- Rejected rule must enter cooldown.",
						scope: "global",
						recurringSessions: 2,
						recurringRepos: 2,
					},
				],
			});
			expect(second.proposal).toBeDefined();
			const rejected = rejectAgentsMdProposal({ agentDir, proposalId: second.proposal!.id, cooldownDays: 30 });
			expect(rejected.ok).toBe(true);
			const repeat = reviewAgentsMdStewardship({
				agentDir,
				additions: [
					{
						ruleKey: "never-re-nag-rule",
						summary: "Rejected rule must enter cooldown",
						content: "- Rejected rule must enter cooldown.",
						scope: "global",
						recurringSessions: 3,
						recurringRepos: 2,
					},
				],
			});
			expect(repeat.proposal).toBeUndefined();
			expect(repeat.heldAdditions.some((h) => h.reason === "suppressed_by_owner_rejection_cooldown")).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps AutoLearn agents_md entries strictly proposal-only even in full autonomy", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-agents-autolearn-"));
		try {
			const agentDir = join(root, "agent");
			const repoDir = join(root, "repo");
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(repoDir, { recursive: true });
			const agentsPath = join(agentDir, "AGENTS.md");
			const original = "# Global Agent Rules\n\nPrefer crisp factual summaries.\n";
			writeFileSync(agentsPath, original);

			const parsed = parseAutoLearnProposals(
				`<auto_learn_proposals>${JSON.stringify({
					status: "PASS",
					rationale: "Recurring lessons across sessions",
					proposals: [
						{
							kind: "agents_md",
							ruleKey: "no-trailing-fluff",
							summary: "Omit celebratory filler after fixes",
							scope: "global",
							content: "- Omit celebratory filler after fixes.",
							recurringSessions: 2,
							recurringRepos: 2,
						},
						{
							kind: "agents_md",
							ruleKey: "encode-guard-in-ts",
							summary: "Enforce invariant in validator",
							deterministicInvariant: true,
							recurringSessions: 2,
							recurringRepos: 2,
						},
					],
				})}</auto_learn_proposals>`,
			);
			expect(parsed.ok).toBe(true);
			if (!parsed.ok) return;

			const entries = await applyAutoLearnProposals(parsed.set, "run-1", {
				context: () => undefined,
				settingsManager: {
					getAutonomySettings: () => ({ mode: "full" }),
					getAutoLearnSettings: () => ({ enabled: true }),
					getGlobalSettings: () => ({}),
					setAutoLearnSettings: () => undefined,
				},
				skillVault: {
					inspect: () => ({ ok: false, reason: "not_found", message: "missing" }),
					repairSkill: () => ({ ok: false, reason: "not_found", message: "missing" }),
					getLoadedSkillNames: () => [],
				},
				applyWrites: async () => ({ applied: true, entries: [] }),
				agentsMdStewardship: {
					agentDir,
					cwd: repoDir,
					getLearningPolicy: () => resolveLearningPolicySettings({}),
					getExplicitRepoTier: () => undefined,
				},
			});

			expect(readFileSync(agentsPath, "utf8")).toBe(original);
			expect(entries.some((e) => e.reasonCode === "routed_to_lower_layer" && e.outcome === "forwarded")).toBe(true);
			const proposed = entries.find((e) => e.reasonCode === "agents_md_owner_confirmation_required");
			expect(proposed?.outcome).toBe("proposed");
			expect(proposed?.detail).toContain("```diff");
			expect(proposed?.detail).toContain("/learn apply");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
