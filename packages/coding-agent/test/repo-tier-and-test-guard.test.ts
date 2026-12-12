import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { collectEdgeGrants } from "../src/core/autonomy/edge-policy.ts";
import { findRepositoryGitPaths } from "../src/core/autonomy/path-scope.ts";
import {
	classifyTier1BoundaryOperations,
	enforceRepoTierBoundary,
	readGitRemoteUrls,
	resolveRepoTier,
} from "../src/core/autonomy/repo-tier-policy.ts";
import {
	classifyTestExecutionCommand,
	enforceLocalTestOnDemand,
	ownerTurnRequestsLocalTests,
} from "../src/core/autonomy/test-execution-guard.ts";
import { FooterDataProvider } from "../src/core/footer-data-provider.ts";
import { normalizeOwnerRule } from "../src/core/project-rules/durable-owner-rules.ts";
import { resolveEdgeSettings } from "../src/core/settings/autonomy-edge-settings.ts";
import { findDirectoryProfileRoot } from "../src/core/settings/settings-rules.ts";

describe("repo-tier two-tier approval policy", () => {
	it("shares linked worktree discovery while keeping malformed scope boundaries local", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-linked-repo-"));
		const main = join(root, "main");
		const common = join(main, ".git");
		const admin = join(common, "worktrees", "lane");
		const lane = join(root, "lane");
		const cwd = join(lane, "src");
		try {
			mkdirSync(admin, { recursive: true });
			mkdirSync(cwd, { recursive: true });
			writeFileSync(join(lane, ".git"), "gitdir: ../main/.git/worktrees/lane\n");
			writeFileSync(join(admin, "commondir"), "../..\n");
			writeFileSync(join(admin, "config"), '[remote "origin"]\nurl = local\n');
			writeFileSync(join(common, "config"), '[remote "origin"]\nurl = local\n[remote "other"]\nurl = common\n');
			expect(findRepositoryGitPaths(cwd)).toEqual({ root: lane, gitDirs: [admin, common], commonDir: common });
			expect(findDirectoryProfileRoot(cwd)).toBe(main);
			expect(readGitRemoteUrls(cwd)).toEqual(["local", "common"]);
			const footer = new FooterDataProvider(cwd, { watchGit: false });
			try {
				expect(footer.getGitHeadRef()).toBeNull();
				writeFileSync(join(admin, "HEAD"), "ref: refs/heads/work\n");
				footer.setCwd(lane);
				expect(footer.getGitHeadRef()).toBe("work");
				writeFileSync(join(cwd, ".git"), "broken\n");
				footer.setCwd(cwd);
				expect(footer.getGitHeadRef()).toBeNull();
				expect(findRepositoryGitPaths(cwd)).toEqual({ root: cwd, gitDirs: [] });
				expect(readGitRemoteUrls(cwd)).toEqual(["local", "common"]);
			} finally {
				footer.dispose();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	it("resolves precedence overrides > client > shared > personal > defaultTier from repo-tiers.json", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-repo-tiers-"));
		try {
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const personalRoot = join(root, "personal");
			const personalRepo = join(personalRoot, "app");
			const siteOverride = join(personalRoot, "public-site");
			const clientOverride = join(personalRoot, "client-qa");
			const clientRepo = join(root, "work", "acme-app");
			const unknownRepo = join(root, "other", "public-fork");
			for (const dir of [personalRepo, siteOverride, clientOverride, clientRepo, unknownRepo]) {
				mkdirSync(join(dir, ".git"), { recursive: true });
			}
			writeFileSync(
				join(clientRepo, ".git", "config"),
				'[remote "origin"]\n\turl = git@work.example.com:acme/app.git\n',
			);
			writeFileSync(
				join(personalRepo, ".git", "config"),
				'[remote "origin"]\n\turl = git@personal.example.com:alice/app.git\n',
			);
			writeFileSync(
				join(agentDir, "repo-tiers.json"),
				JSON.stringify({
					schemaVersion: 1,
					defaultTier: "shared",
					precedence: ["overrides", "client", "shared", "personal", "defaultTier"],
					rules: [
						{ tier: "client", matchPaths: [join(root, "work/**")], matchRemotes: ["git@work.example.com:*"] },
						{
							tier: "personal",
							matchPaths: [join(personalRoot, "**")],
							matchRemotes: ["git@personal.example.com:alice/*"],
						},
					],
					overrides: [
						{ path: siteOverride, tier: "shared" },
						{ path: clientOverride, tier: "client" },
					],
				}),
			);

			expect(resolveRepoTier({ cwd: personalRepo, agentDir })).toBe("personal");
			expect(resolveRepoTier({ cwd: siteOverride, agentDir })).toBe("shared");
			expect(resolveRepoTier({ cwd: clientOverride, agentDir })).toBe("client");
			expect(resolveRepoTier({ cwd: clientRepo, agentDir })).toBe("client");
			expect(resolveRepoTier({ cwd: unknownRepo, agentDir })).toBe("shared");
			expect(resolveRepoTier({ cwd: personalRepo, agentDir, explicitTier: "client" })).toBe("client");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns undefined when neither repo-tiers.json nor explicit setting exists", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-no-repo-tiers-"));
		try {
			expect(resolveRepoTier({ cwd: root, agentDir: join(root, "empty-agent") })).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps universal Tier 1 gated on personal repos while allowing ordinary Tier 2 work", () => {
		const scopeCwd = join(homedir(), "projects/demo");
		expect(
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command: "git push origin main" },
				cwd: scopeCwd,
				scopeCwd,
				repoTier: "personal",
			}),
		).toEqual([]);
		expect(
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command: "git push --force origin main" },
				cwd: scopeCwd,
				scopeCwd,
				repoTier: "personal",
			}),
		).toHaveLength(1);
		expect(
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command: "git tag v1.0.0 && npm publish" },
				cwd: scopeCwd,
				scopeCwd,
				repoTier: "personal",
			}),
		).toHaveLength(2);
		expect(
			classifyTier1BoundaryOperations({
				toolName: "write",
				args: { path: ".env.production", content: "SECRET=1" },
				cwd: scopeCwd,
				scopeCwd,
				repoTier: "personal",
			}),
		).toHaveLength(1);
	});

	it("hard-gates pushes, PR writes, and discards on client and shared repos even in yolo", () => {
		const scopeCwd = "/tmp/acme-app";
		for (const command of ["git push origin main", "gh pr create --fill", "git reset --hard HEAD"]) {
			expect(
				classifyTier1BoundaryOperations({
					toolName: "bash",
					args: { command },
					cwd: scopeCwd,
					scopeCwd,
					repoTier: "client",
				}),
			).toHaveLength(1);
		}
		const blocked = enforceRepoTierBoundary(
			{
				getRepoTier: () => "client",
				getCwd: () => scopeCwd,
			},
			"bash",
			{ command: "git push origin main" },
			scopeCwd,
			() => [],
		);
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("Tier 1 gate (client repo)");
	});

	it("resolves directory-profile edge.repoTier before global without trusting repo settings", () => {
		const resolved = resolveEdgeSettings({ edge: { mode: "yolo" } }, null, [
			{ repoTier: "client" },
			{ repoTier: "personal" },
		]);
		expect(resolved.repoTier).toBe("client");
	});
});

describe("local-test-on-demand guard", () => {
	it("recognizes durable rule phrases and blocks unsolicited test runners while allowing static checks", () => {
		const policy = normalizeOwnerRule(
			"Local test execution is on demand only; do not run tests locally unless requested.",
		);
		expect(policy?.forbid).toContain("local_test_execution_without_request");

		for (const cmd of [
			"npm test",
			"npx vitest run",
			"npm run check:harness-journeys",
			"cargo test",
			"cargo bench",
			"sh scripts/check-probe.sh",
			"pytest -q",
			"node --test a.test.mjs",
		]) {
			expect(classifyTestExecutionCommand("bash", { command: cmd })?.matched).toBe(true);
		}
		for (const safeCmd of [
			"npm run check:static",
			"npm run build",
			"npx tsc --noEmit",
			"biome check .",
			"cargo check",
		]) {
			expect(classifyTestExecutionCommand("bash", { command: safeCmd })).toBeUndefined();
		}

		expect(ownerTurnRequestsLocalTests("Implement the feature cleanly.")).toBe(false);
		expect(ownerTurnRequestsLocalTests("Do not run tests locally unless asked.")).toBe(false);
		expect(ownerTurnRequestsLocalTests("Please run vitest on repo-tier-policy now.")).toBe(true);

		const blocked = enforceLocalTestOnDemand({
			toolName: "bash",
			args: { command: "npx vitest run test/foo.test.ts" },
			ownerRules: policy ? [policy] : [],
			ownerTurnText: "Refactor the helper and build.",
		});
		expect(blocked?.block).toBe(true);

		const allowed = enforceLocalTestOnDemand({
			toolName: "bash",
			args: { command: "npx vitest run test/foo.test.ts" },
			ownerRules: policy ? [policy] : [],
			ownerTurnText: "Please run tests locally for the helper.",
		});
		expect(allowed).toBeUndefined();
	});

	it("follows non-test package script names and npm pre-hooks", () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-script-policy-"));
		try {
			writeFileSync(
				join(cwd, "package.json"),
				JSON.stringify({
					scripts: { build: "tsc", prebuild: "npm run verify", verify: "node --test smoke.mjs" },
				}),
			);
			expect(classifyTestExecutionCommand("bash", { command: "npm run build" }, cwd)?.runner).toContain(
				"node --test",
			);
			expect(
				classifyTestExecutionCommand("bash", { command: "npm run build --ignore-scripts" }, cwd),
			).toBeUndefined();
		} finally {
			rmSync(cwd, { force: true, recursive: true });
		}
	});
});

describe("repo-tier base-directory rules and owner grants", () => {
	it("a trailing /** rule also covers its base directory", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-repo-tier-base-"));
		try {
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const workspace = join(root, "mine");
			mkdirSync(workspace, { recursive: true });
			writeFileSync(
				join(agentDir, "repo-tiers.json"),
				JSON.stringify({
					schemaVersion: 1,
					defaultTier: "shared",
					precedence: ["overrides", "client", "shared", "personal", "defaultTier"],
					rules: [{ tier: "personal", matchPaths: [join(workspace, "**")] }],
					overrides: [],
				}),
			);
			expect(resolveRepoTier({ cwd: workspace, agentDir, remotes: [] })).toBe("personal");
			expect(resolveRepoTier({ cwd: join(workspace, "app"), agentDir, remotes: [] })).toBe("personal");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("an existing owner grant clears the Tier 1 boundary", () => {
		const cwd = process.cwd();
		const result = enforceRepoTierBoundary(
			{
				getRepoTier: () => "shared",
				getCwd: () => cwd,
			},
			"bash",
			{ command: "git push origin main" },
			cwd,
			() => collectEdgeGrants([], ["git.publish"]),
		);
		expect(result).toBeUndefined();
	});
});
