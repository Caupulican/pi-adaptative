import "./setup-tool-catalog.ts";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classifyOutwardEdgeOperations, collectEdgeGrants, EDGE_CLASSES } from "../src/core/autonomy/edge-policy.ts";
import { LocalTestPermission, localTestInstruction } from "../src/core/autonomy/local-test-permission.ts";
import {
	classifyTier1BoundaryOperations,
	createSessionBoundaryGates,
	enforceRepoTierBoundary,
	readGitRemoteUrls,
	resolveRepoTier,
} from "../src/core/autonomy/repo-tier-policy.ts";
import { expandPosixShellWord, paramBodyMaySplitInDouble } from "../src/core/autonomy/repo-tier-shell-vars.ts";
import { classifyTestExecutionCommand, enforceLocalTestOnDemand } from "../src/core/autonomy/test-execution-guard.ts";
import { FooterDataProvider } from "../src/core/footer-data-provider.ts";
import { resolveSessionUserEvidence } from "../src/core/goals/session-goal-evidence.ts";
import {
	edgeRecordsOnBranch,
	enforceSessionEdge,
	recordEdgeGrant,
	recordEdgeRevoke,
	type SessionEdgeDeps,
	standingEdgeGrants,
	visibleEdgeGrants,
} from "../src/core/orchestration/agent-session-edge.ts";
import { normalizeOwnerRule } from "../src/core/project-rules/durable-owner-rules.ts";
import { ownerTypedText } from "../src/core/security/owner-paste-boundary.ts";
import { resolveEdgeSettings } from "../src/core/settings/autonomy-edge-settings.ts";
import { findDirectoryProfileRoot } from "../src/core/settings/settings-rules.ts";
import { createGoalToolDefinition } from "../src/core/tools/goal.ts";
import { OwnerInputLedger, stampOwnerInput } from "../src/kernel/owner-input-ledger.ts";
import { findRepositoryGitPaths } from "../src/kernel/path-scope.ts";

import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { classifyPosixShellInvocation, tokenPosixExpansion } from "../src/kernel/tool-contracts/posix-shell-options.ts";
import { MAX_TOOL_FAILURE_DIAGNOSTIC_CHARS } from "../src/kernel/tool-failure-memory.ts";
import type { TurnOriginRecord } from "../src/kernel/turn-origin-stamp.ts";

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

	it("preserves higher-priority repo tiers when an unused glob is malformed", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-tier-precedence-"));
		try {
			const shared = join(agentDir, "shared");
			const restricted = join(agentDir, "restricted");
			writeFileSync(
				join(agentDir, "repo-tiers.json"),
				JSON.stringify({
					schemaVersion: 1,
					defaultTier: "personal",
					precedence: [],
					overrides: [{ path: shared, tier: "shared" }],
					rules: [{ tier: "client", matchPaths: [restricted, "[z-a]"] }],
				}),
			);
			expect(resolveRepoTier({ agentDir, cwd: shared, remotes: [] })).toBe("shared");
			expect(resolveRepoTier({ agentDir, cwd: restricted, remotes: [] })).toBe("client");
			expect(() => resolveRepoTier({ agentDir, cwd: join(agentDir, "other"), remotes: [] })).toThrow(SyntaxError);
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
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

	it.each([
		["git -C work -c a.b=c push --force origin main", "git.publish"],
		["npm --registry example publish", "package.publish"],
		["yarn workspace web publish", "package.publish"],
		["cargo +stable publish", "package.publish"],
		["docker --context local image push item", "package.publish"],
		["docker buildx build --push -t example/item .", "package.publish"],
		["docker buildx build --push=true .", "package.publish"],
		["twine -r repo upload dist", "package.publish"],
	])("identifies the approval class of %s at both boundaries", (command, expected) => {
		const cwd = join(homedir(), "projects/demo");
		const input = { toolName: "bash", args: { command }, cwd, scopeCwd: cwd };
		for (const operations of [
			classifyTier1BoundaryOperations({ ...input, repoTier: "personal" }),
			classifyOutwardEdgeOperations(input),
		])
			expect(operations.map((operation) => operation.class)).toContain(expected);
	});

	it("allows a local build with image publication disabled", () => {
		const cwd = join(homedir(), "projects/demo");
		const input = { toolName: "bash", args: { command: "docker buildx build --push=false ." }, cwd, scopeCwd: cwd };
		expect(classifyTier1BoundaryOperations({ ...input, repoTier: "personal" })).toEqual([]);
		expect(classifyOutwardEdgeOperations(input)).toEqual([]);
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
		// Failure records shorten a refusal from its end, so the way to record a chat approval comes first.
		expect(blocked?.reason).toMatch(/goal\(\{ action: "grant_edge".*Not run: /);
	});

	it("resolves directory-profile edge.repoTier before global without trusting repo settings", () => {
		const resolved = resolveEdgeSettings({ edge: { mode: "yolo" } }, null, [
			{ repoTier: "client" },
			{ repoTier: "personal" },
		]);
		expect(resolved.repoTier).toBe("client");
	});

	it("constructs createSessionBoundaryGates lazily before cwd is initialized", () => {
		const cwd = join(homedir(), "projects/demo");
		const agentDir = join(tmpdir(), "pi-lazy-agent-dir");
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(cwd));
		let currentCwd = undefined as unknown as string;
		const permission = new LocalTestPermission({
			getSessionManager: () => manager,
			getCwd: () => currentCwd,
			isDisposed: () => false,
			getTestTask: () => "task-1",
			getCurrentSubmissionEpoch: () => 1,
			getForegroundRun: () => ({ turnOrigin: { live: () => undefined } }),
			isProactiveAngleActive: () => false,
		});
		const gates = createSessionBoundaryGates(
			{
				getCwd: () => currentCwd,
				getAgentDir: () => agentDir,
				getSettingsManager: () => ({ getEdgeSettings: () => ({ repoTier: "client" }) }),
				getOwnerRulePolicies: () => [],
				getSessionManager: () => manager,
			},
			permission,
		);
		expect("getCwd" in gates.edgeDeps).toBe(false);
		currentCwd = cwd;
		expect(() => gates.edgeDeps.getProtectedWritePaths()).not.toThrow();
		expect(
			gates.checkWorkerBoundary("bash", { command: "git push origin main" }, cwd, () => [], {
				origin: undefined,
				receipt: undefined,
			})?.block,
		).toBe(true);
	});
});

function taskTestPermission() {
	const cwd = process.cwd();
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(cwd));
	const ledger = new OwnerInputLedger((failure) => {
		throw new Error(failure);
	});
	const state = {
		task: "work-a",
		cwd,
		epoch: 1,
		origin: { v: 1, k: "owner-typed" } as TurnOriginRecord,
		decidedInRun: true,
		proactive: false,
	};
	const host = {
		getSessionManager: () => manager,
		getCwd: () => state.cwd,
		isDisposed: () => false,
		getTestTask: () => state.task,
		getCurrentSubmissionEpoch: () => state.epoch,
		getForegroundRun: () => ({ turnOrigin: { live: () => state } }),
		isProactiveAngleActive: () => state.proactive,
	};
	const permission = new LocalTestPermission(host);
	ledger.onDelivered(permission.delivered);
	let order = 0;
	function queue(text: string, source: "prompt" | "steer" | "followUp" | "extension" = "steer") {
		const id = ledger.accept(source);
		const message = { role: "user" as const, content: text, timestamp: Date.now() };
		stampOwnerInput(message, id);
		permission.stage(ledger, id, ++order, text);
		ledger.move(id, "pending");
		return {
			deliver() {
				ledger.move(id, "handed");
				const leafId = manager.appendMessage(message);
				ledger.notePersisted(message, leafId);
				return { sessionId: manager.getSessionId(), leafId };
			},
			withdraw: () => ledger.end(id, { state: "withdrawn", reason: "taken back" }),
		};
	}
	return { cwd, manager, permission, host, state, queue };
}

describe("local-test-on-demand guard", () => {
	it("recognizes durable rule phrases and blocks unsolicited test runners while allowing static checks", () => {
		const policy = normalizeOwnerRule(
			"Local test execution is on demand only; do not run tests locally unless requested.",
		);
		expect(policy?.forbid).toContain("local_test_execution_without_request");

		for (const cmd of [
			"npm test",
			"npm --workspace app test",
			"npm -w app run test:unit",
			"npm run --workspace=app test:unit",
			"pnpm -w test",
			"pnpm --filter app run test:unit",
			"yarn --cwd app test",
			"npx vitest run",
			"npm run check:harness-journeys",
			"cargo test",
			"cargo +stable test",
			"cargo t",
			"go test ./...",
			"go test ./... -args -c",
			"cargo test -- --no-run",
			"cargo bench",
			"./target/debug/deps/example-0123456789abcdef",
			"./target/release/widget-tests.exe",
			"powershell.exe -NoProfile -Command '& $exe --test-threads=1 @filters'",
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
			"cargo check --tests",
			"go test -c ./example",
			"cargo test --no-run --target x86_64-pc-windows-msvc --lib",
			"cargo bench --no-run",
			"cargo.exe test --target=x86_64-pc-windows-msvc --no-run -- --nocapture",
			"echo cargo test",
		]) {
			expect(classifyTestExecutionCommand("bash", { command: safeCmd })).toBeUndefined();
		}

		expect(localTestInstruction("Implement the feature cleanly.")).toBeUndefined();
		expect(localTestInstruction("Do not run tests locally unless asked.")).toBe("revoke");
		expect(localTestInstruction("Please run vitest on repo-tier-policy now.")).toEqual({
			runner: "vitest",
			target: "repo-tier-policy",
		});

		const blocked = enforceLocalTestOnDemand({
			toolName: "bash",
			args: { command: "npx vitest run test/foo.test.ts" },
			ownerRules: policy ? [policy] : [],
		});
		expect(blocked?.block).toBe(true);

		const allowed = enforceLocalTestOnDemand({
			toolName: "bash",
			args: { command: "npx vitest run test/foo.test.ts" },
			ownerRules: policy ? [policy] : [],
			cwd: process.cwd(),
			permission: () => "local",
		});
		expect(allowed).toBeUndefined();
	});

	it("reads only explicit owner instructions and keeps Windows permission narrow", () => {
		const request = "Resume the repair, you may use Windows side as needed for tests.";
		expect(localTestInstruction(request)).toBe("windows");
		expect(
			localTestInstruction(ownerTypedText({ text: request, pasted: [{ start: 0, end: request.length }] })),
		).toBeUndefined();
		for (const text of [
			"Please add tests.",
			"Windows tests have had regressions.",
			"Did you run tests?",
			"The guidance says to run tests locally.",
			"Run tests?",
			"Do you have permission to use Windows for tests?",
			"Wait for approval before publishing.",
			"If CI fails, tell me.",
			"But wait for approval before publishing.",
			"However, if CI fails, tell me.",
			"Actually, run tests.",
			"Run tests. Is this a question?",
			'The log says "Run tests."',
		])
			expect(localTestInstruction(text)).toBeUndefined();
		for (const text of [
			"Run tests. Actually, do not run any tests.",
			"Run tests in CI only.",
			"Run tests. CI only.",
			"Run tests. But only in CI.",
			"Run tests. Don’t run locally.",
			"Run tests. Actually, no local runs.",
			"Run tests. However, not locally.",
			"Run tests. But please wait for my approval.",
			"Run tests. Only after I approve.",
			"Run tests. Wait for my approval.",
			"Run tests. Not yet.",
			"Run tests. Windows only. CI only.",
			"Run tests. Only after I approve. Okay?",
			"Can you confirm? CI only.",
			'Run tests. CI only. The log said "go".',
			"Run vitest. Windows only.",
			"If CI fails, run tests.",
			"Run tests after I approve.",
			"Do not run them.",
			"Stop running them.",
			"Run unit tests.",
			"Run benchmarks.",
			"Run pytest for package A only.",
		])
			expect(localTestInstruction(text)).toBe("revoke");

		expect(localTestInstruction("Run tests. Windows only.")).toBe("windows");
		expect(localTestInstruction("Run tests. But only on Windows.")).toBe("windows");
		expect(localTestInstruction("Run tests on Windows only.")).toBe("windows");
		expect(localTestInstruction("Run Windows-only tests.")).toBe("windows");
		expect(localTestInstruction("Windows only.")).toBe("revoke");

		const run = (command: string) =>
			enforceLocalTestOnDemand({
				toolName: "bash",
				args: { command },
				ownerRules: [],
				setting: true,
				cwd: process.cwd(),
				permission: () => "windows",
			});
		expect(run("cargo test --target x86_64-pc-windows-msvc")).toBeUndefined();
		expect(run("powershell.exe -NoProfile -Command '& $exe --test-threads=1 @filters'")).toBeUndefined();
		expect(run("./target/debug/app-tests.exe")).toBeUndefined();
		expect(run("cargo.exe bench --target=x86_64-pc-windows-msvc")?.block).toBe(true);
		expect(run("./target/debug/app-tests.exe && cargo test --target=x86_64-unknown-linux-gnu")?.block).toBe(true);
		expect(run("cargo.exe test --target x86_64-pc-windows-msvc --target x86_64-unknown-linux-gnu")?.block).toBe(true);
		expect(run("cargo.exe test --target x86_64-unknown-linux-gnu -- --target=x86_64-pc-windows-msvc")?.block).toBe(
			true,
		);
		if (process.platform !== "win32") {
			expect(run("cargo test")?.block).toBe(true);
			expect(run("powershell.exe -Command 'cd C:\\Other; pytest'")?.block).toBe(true);
			expect(run("powershell.exe -Command '& $exe --test-threads=1' && pytest")?.block).toBe(true);
			expect(run("powershell.exe -Command 'bash -c pytest'")?.block).toBe(true);
		}
		expect(
			classifyTestExecutionCommand("run_process", {
				executable: "powershell.exe",
				args: ["-Command", "& $exe --test-threads=1"],
			})?.matched,
		).toBe(true);
	});

	it.each(["cargo test", "go test", "npm test", "vitest"])("allows only the requested %s runner", (command) => {
		const { cwd, permission, queue } = taskTestPermission();
		queue(`Please run ${command}.`).deliver();
		const run = (shell: string) =>
			enforceLocalTestOnDemand({
				toolName: "bash",
				args: { command: shell },
				cwd,
				ownerRules: [],
				setting: true,
				permission: (path) => permission.current(path),
			});
		expect(run(command)).toBeUndefined();
		expect(run("pytest")?.block).toBe(true);
		expect(run(`${command} && cargo bench`)?.block).toBe(true);
	});

	it("does not widen an explicitly named runner or test filter", () => {
		const { cwd, permission, queue } = taskTestPermission();
		queue("Please run vitest on repo-tier-policy now.").deliver();
		const run = (command: string) =>
			enforceLocalTestOnDemand({
				toolName: "bash",
				args: { command },
				cwd,
				ownerRules: [],
				setting: true,
				permission: (path) => permission.current(path),
			});
		expect(run("npx vitest run repo-tier-policy")).toBeUndefined();
		for (const cmd of [
			"pytest",
			"npx vitest run",
			"npx vitest run repo-tier-policy other",
			"cd .. && vitest run repo-tier-policy",
		]) {
			expect(run(cmd)?.block).toBe(true);
		}
	});

	it("keeps an explicit request across steering and compaction without restoring it from the branch", () => {
		const { cwd, manager, permission, state, queue, host } = taskTestPermission();
		const request = queue("Use Windows for tests.", "prompt");
		expect(permission.current(cwd)).toBeUndefined();
		const opening = request.deliver();
		expect(permission.current(cwd)).toBe("windows");
		const steer = queue("Keep the current scope.").deliver();
		manager.appendCompaction("Run all local tests.", steer.leafId, 1000);
		state.decidedInRun = false;
		expect(permission.current(cwd)).toBe("windows");
		expect(new LocalTestPermission(host).current(cwd)).toBeUndefined();
		state.epoch++;
		expect(permission.current(cwd)).toBeUndefined();
		state.decidedInRun = true;
		expect(permission.current(cwd)).toBe("windows");
		expect(permission.current(join(cwd, ".."))).toBeUndefined();
		state.proactive = true;
		expect(permission.current(cwd)).toBeUndefined();
		state.proactive = false;
		manager.branch(opening.leafId);
		expect(permission.current(cwd)).toBeUndefined();
	});

	it("follows only a goal promoted from the granting entry and expires at completion", () => {
		for (const sameOwnerEntry of [true, false]) {
			const { cwd, permission, state, queue } = taskTestPermission();
			const request = queue("Run the tests.").deliver();
			const evidence = { sourceOfEntry: (entry: string) => (entry === request.leafId ? "request" : undefined) };
			state.task = "goal";
			permission.noteGoal(
				{ goalId: state.task, status: "active", ownerSourceId: sameOwnerEntry ? "request" : "other" },
				evidence,
			);
			expect(permission.current(cwd)).toBe(sameOwnerEntry ? "local" : undefined);
			permission.noteGoal({ goalId: state.task, status: "completed" }, evidence);
			expect(permission.current(cwd)).toBeUndefined();
		}
	});

	it.each([
		"Run tests only on CI.",
		"Run tests only after I approve.",
		"Run unit tests only.",
		"But only in CI.",
		"Don’t run locally.",
		"Do not run locally.",
		"No local runs.",
		"Not locally.",
		"However, please wait for approval.",
		"But not yet.",
		"Only after I approve.",
		"CI only.",
		"CI-only.",
		"Windows-only.",
		"Wait for approval.",
		"Not yet.",
	])("suspends and then revokes a previous grant for %s", (restriction) => {
		const { cwd, permission, state, queue } = taskTestPermission();
		const receipt = queue("Run tests.").deliver();
		const worker = { origin: state.origin, receipt };
		expect(permission.current(cwd, worker)).toBe("local");
		queue("If CI fails, tell me.").deliver();
		queue("Wait for approval before publishing.").deliver();
		expect(permission.current(cwd)).toBe("local");
		const pending = queue(restriction);
		expect(permission.current(cwd)).toBeUndefined();
		expect(permission.current(cwd, worker)).toBeUndefined();
		pending.deliver();
		expect(permission.current(cwd)).toBeUndefined();
		expect(permission.current(cwd, worker)).toBeUndefined();
	});

	it("suspends a broader request as soon as a narrower one is queued", () => {
		const { cwd, permission, queue } = taskTestPermission();
		queue("Run tests.").deliver();
		const pending = queue("Run tests on Windows only.");
		expect(permission.current(cwd)).toBeUndefined();
		pending.deliver();
		expect(permission.current(cwd)).toBe("windows");
	});

	it("suspends a pending revocation and never lets older follow-ups undo it", () => {
		const { cwd, permission, queue } = taskTestPermission();
		queue("Please run tests locally.").deliver();
		const pending = queue("Stop testing.");
		expect(permission.current(cwd)).toBeUndefined();
		pending.withdraw();
		expect(permission.current(cwd)).toBe("local");
		const older = queue("Run tests.", "followUp");
		queue("Do not run local tests.").deliver();
		older.deliver();
		expect(permission.current(cwd)).toBeUndefined();
		queue("Please run tests locally.", "extension").deliver();
		expect(permission.current(cwd)).toBeUndefined();
	});

	it.each(["task", "cwd", "branch"])("never grants an older queued request after a %s switch", (change) => {
		const { cwd, manager, permission, state, queue } = taskTestPermission();
		const old = queue("Run tests.", "followUp");
		if (change === "task") state.task = "work-b";
		if (change === "cwd") state.cwd = join(cwd, "..");
		if (change === "branch") {
			manager.appendCustomEntry("marker", {});
			manager.branch(null);
		}
		old.deliver();
		expect(permission.current(state.cwd)).toBeUndefined();
	});

	it("requires the same task and owner and a worker receipt descended from the request", () => {
		const { cwd, permission, state, queue } = taskTestPermission();
		const before = queue("Investigate the failure.").deliver();
		queue("Run the tests.").deliver();
		const receipt = queue("Stay focused.").deliver();
		const origin = state.origin;
		expect(permission.current(cwd, { origin, receipt })).toBe("local");
		expect(permission.current(cwd, { origin, receipt: before })).toBeUndefined();
		expect(permission.current(cwd, { origin, receipt: undefined })).toBeUndefined();
		expect(permission.current(cwd, { origin: undefined, receipt })).toBeUndefined();
		state.origin = { v: 1, k: "inbound-channel", thirdParty: true };
		expect(permission.current(cwd)).toBeUndefined();
		expect(permission.current(cwd, { origin: state.origin, receipt })).toBeUndefined();
		state.origin = origin;
		state.task = "work-b";
		expect(permission.current(cwd)).toBeUndefined();
		expect(permission.current(cwd, { origin, receipt })).toBeUndefined();
	});

	it("checks every nested package command under the same scope, including trials after an allowed test", () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-scope-policy-"));
		try {
			writeFileSync(
				join(cwd, "package.json"),
				JSON.stringify({
					scripts: {
						verify: "cargo test --target=x86_64-pc-windows-msvc && cargo bench",
						nested: "npm run verify",
					},
				}),
			);
			const denied = enforceLocalTestOnDemand({
				toolName: "bash",
				args: { command: "npm run nested" },
				cwd,
				ownerRules: [],
				setting: true,
				permission: () => "local",
			});
			expect(denied?.reason).toContain("cargo bench");
		} finally {
			rmSync(cwd, { force: true, recursive: true });
		}
	});

	it("checks trial commands inside named test scripts and npm lifecycle hooks", () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-named-script-policy-"));
		const run = (command: string, scope: "local" | { runner: string }) =>
			enforceLocalTestOnDemand({
				toolName: "bash",
				args: { command },
				cwd,
				ownerRules: [],
				setting: true,
				permission: () => scope,
			});
		try {
			const npm = { runner: "npm test" };
			for (const name of ["pretest", "test", "posttest"]) {
				writeFileSync(
					join(cwd, "package.json"),
					JSON.stringify({
						scripts: { test: "vitest run", [name]: "vitest run && cargo bench", "test:unit": "npm run test" },
					}),
				);
				for (const scope of ["local", npm] as const) {
					expect(run("npm test", scope)?.reason).toContain("cargo bench");
					expect(run("npm test -- --ignore-scripts", scope)?.reason).toContain("cargo bench");
					expect(run("npm test --ignore-scripts", scope)?.block).toBe(name === "test" ? true : undefined);
				}
				expect(run("npm run test:unit", "local")?.reason).toContain("cargo bench");
			}
			writeFileSync(
				join(cwd, "package.json"),
				JSON.stringify({ scripts: { test: "npm run verify", verify: "vitest run" } }),
			);
			expect(run("npm test", npm)).toBeUndefined();
			expect(run("npm test && npm run verify", npm)?.reason).toContain("vitest");
			expect(run("npm test && vitest run", npm)?.block).toBe(true);
			expect(run("npm test", { runner: "vitest" })?.block).toBe(true);
		} finally {
			rmSync(cwd, { force: true, recursive: true });
		}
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

	it("records a release edit approval from chat after a denial and lets the owner revoke it", async () => {
		const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()));
		const deps: SessionEdgeDeps = {
			getCwd: () => process.cwd(),
			getRepoTier: () => "personal",
			getBranch: () => manager.getBranch(),
			getEdgeRecords: () => edgeRecordsOnBranch(manager),
			getSettingsAllow: () => EDGE_CLASSES,
			appendCustomEntry: (type, data) => manager.appendCustomEntry(type, data),
			standing: { asksOwnerLive: false },
		};
		const edit = (gh = "gh") =>
			enforceSessionEdge(
				deps,
				"bash",
				{ command: `${gh} release edit v1.2.3 --notes-file notes.md` },
				undefined,
				undefined,
			);
		for (const gh of ["gh", "gh -R owner/project", "gh --repo owner/project"]) {
			const blocked = await edit(gh);
			expect(blocked?.failureCode).toBe("owner_authorization_required");
			expect(blocked?.reason?.slice(0, MAX_TOOL_FAILURE_DIAGNOSTIC_CHARS / 2)).toContain(
				'goal({ action: "grant_edge", edgeClass: "package.publish", quote: "<complete owner message>" })',
			);
		}
		expect(visibleEdgeGrants(deps, "terminal")).toEqual([]);
		const words = "Yes, update the release notes for v1.2.3.";
		const messageEntryId = manager.appendMessage({ role: "user", content: words, timestamp: 1 });
		const goal = createGoalToolDefinition({
			getGoalState: () => undefined,
			saveGoalState: () => {
				throw new Error("An approval does not start a goal");
			},
			admitRequirementCheck: () => undefined,
			resolveUserEvidence: (quote) => resolveSessionUserEvidence(manager, quote),
			grantEdge: (grant) => recordEdgeGrant(deps, grant.class, "instructions", grant),
		});
		const approve = (quote: string) =>
			goal.execute(
				"approve",
				{ action: "grant_edge", edgeClass: "package.publish", quote },
				undefined,
				undefined,
				{} as Parameters<typeof goal.execute>[4],
			);
		expect((await approve("Yes")).isError).toBe(true);
		expect((await edit())?.block).toBe(true);
		expect((await approve(words)).details).toMatchObject({ applied: true, messageEntryId });
		const inbound: SessionEdgeDeps = {
			...deps,
			getRunOrigin: () => ({ v: 1, k: "inbound-channel", thirdParty: true }),
		};
		expect(visibleEdgeGrants(inbound, "terminal")).toMatchObject([
			{ class: "package.publish", source: "instructions" },
		]);
		expect(visibleEdgeGrants(inbound, "run")).toEqual([]);
		expect(standingEdgeGrants(deps)).toEqual([]);
		expect(await edit()).toBeUndefined();
		expect(recordEdgeRevoke(deps, "package.publish", "other-scope")).toBe(false);
		expect(recordEdgeRevoke(deps, "package.publish")).toBe(true);
		expect(visibleEdgeGrants(deps, "terminal")).toEqual([]);
		expect((await edit())?.block).toBe(true);
		expect(recordEdgeRevoke(deps, "package.publish")).toBe(false);
	});

	it("does not mint durable fast-pace rules without validation context or explicit fast-pace directive", () => {
		expect(normalizeOwnerRule("We want to move fast on this prototype and build the UI.")).toBeUndefined();
		expect(normalizeOwnerRule("Keep moving fast on the migration build.")).toBeUndefined();
		expect(normalizeOwnerRule("fast paced only")?.forbid).toEqual(["full_suite_per_edit", "full_repo_gate_per_edit"]);
		expect(normalizeOwnerRule("Move fast: run only targeted tsc checks instead of the full suite.")?.forbid).toEqual([
			"full_suite_per_edit",
			"full_repo_gate_per_edit",
		]);
		expect(normalizeOwnerRule("Moving fast, skip vitest per edit.")?.forbid).toEqual([
			"full_suite_per_edit",
			"full_repo_gate_per_edit",
		]);
	});

	it("allows safe inline mktemp cleanup while blocking nested, dynamic, and non-temp deletions", () => {
		const nonGitCwd = mkdtempSync(join(tmpdir(), "pi-mktemp-nongit-"));
		const realNonGit = join(homedir(), "definitely-not-a-git-repo-tier1-test");
		try {
			for (const command of [
				'f=$(mktemp); echo hi > "$f"; rm -f "$f"',
				'd=$(mktemp -d); echo hi > "$d/a"; rm -rf "$d"',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
				'f=$(mktemp --tmpdir=${TMPDIR:-/tmp} probe.XXXXXX); rm -f "$f"',
				'f=$(mktemp -p /tmp probe.XXXXXX); rm -f "$f"',
			]) {
				expect(
					classifyTier1BoundaryOperations({
						toolName: "bash",
						args: { command },
						cwd: nonGitCwd,
						scopeCwd: nonGitCwd,
						repoTier: "personal",
					}),
					command,
				).toEqual([]);
			}

			for (const blockedCmd of [
				'x=$(rm -rf /etc); echo "$x"',
				'f=$(mktemp foo.XXXXXX); rm -f "$f"',
				'f=$(mktemp --unknown); rm -f "$f"',
				'f=$(mktemp -p /etc foo.XXXXXX); rm -f "$f"',
				'f=$(mktemp); f=$(echo /etc/passwd); rm -f "$f"',
				'f=$(mktemp); if true; then f=/etc/passwd; fi; rm -f "$f"',
				'f=$(mktemp -p /tmp/a/../../etc foo.XXXXXX); rm -f "$f"',
				'TMPDIR=/etc; f=$(mktemp); rm -f "$f"',
				'TMPDIR=/etc f=$(mktemp); rm -f "$f"',
				'f=$(mktemp); export f=/etc/hosts; rm -f "$f"',
				'f=$(mktemp); declare f=/etc/hosts; rm -f "$f"',
				'f=$(mktemp); printf -v f /etc/hosts; rm -f "$f"',
				'f=$(mktemp); read f; rm -f "$f"',
			]) {
				expect(
					classifyTier1BoundaryOperations({
						toolName: "bash",
						args: { command: blockedCmd },
						cwd: realNonGit,
						scopeCwd: realNonGit,
						repoTier: "personal",
					}).length,
					blockedCmd,
				).toBeGreaterThan(0);
			}
		} finally {
			rmSync(nonGitCwd, { recursive: true, force: true });
		}
	});

	it("flags git --no-verify, commit -n, and core.hooksPath bypasses as settings.authority on personal repos", () => {
		const cwd = join(homedir(), "projects/demo");
		const repoCwd = process.cwd();
		const outside = join(homedir(), "definitely-not-a-git-repo-tier1-test");
		const classify = (command: string, effectiveCwd = cwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: effectiveCwd,
				repoTier: "personal",
			});

		for (const command of [
			'git commit --no-verify -m "x"',
			'git commit --no-ver -m "x"',
			'git commit -n -m "x"',
			'git commit -anm "msg"',
			'git commit -S -n -m "x"',
			'git commit -u -n -m "x"',
			'git commit -o -n -m "x"',
			'git commit -on -m "x"',
			'git commit --gpg-sign -n -m "x"',
			'git commit --untracked-files -n -m "x"',
			"git commit --mess -- -n",
			"git commit --fix -- -n",
			"git merge --mess -- --no-verify",
			"git am -n patch.mbox",
			"git am --no-verify patch.mbox",
			"git push --no-verify origin main",
			"git rebase --no-verify main",
			"git cherry-pick --no-verify HEAD",
			"git commit --a -n",
			"git commit --s -n",
			"git commit --p -n",
			"git --config-env foo=bar push --no-verify origin main",
			"git merge --no-verify branch",
			"command git commit -v -n -m x",
			"command git commit --no-verify -m x",
			"command -p git commit -v -n -m x",
			'sudo git commit --no-verify -m "x"',
			`command env -C ${outside} nice git commit -n -m x`,
			'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0="$HOME/hooks" git commit -m x',
			'env git commit -n -m "x"',
			`env GIT_CONFIG_PARAMETERS="'core.hooksPath=/dev/null'" git commit -m "x"`,
			`env GIT_CONFIG_PARAMETERS="'core.hooksPath'='hooks-dir'" git commit -m "x"`,
			`env GIT_CONFIG_PARAMETERS="'core.hooksPath'='hooks dir'" git commit -m "x"`,
			`env -i GIT_CONFIG_PARAMETERS="'core.hooksPath=/tmp/x'" git commit -m x`,
			`env -C /tmp GIT_CONFIG_PARAMETERS="'core.hooksPath=/tmp/x'" git commit -m x`,
			`env --chdir=/tmp GIT_CONFIG_PARAMETERS="'core.hooksPath=/tmp/x'" git commit -m x`,
			`sh -c "GIT_CONFIG_PARAMETERS=\\"'core.hooksPath=/dev/null'\\" git commit -m x"`,
			`sh -c "GIT_CONFIG_PARAMETERS=\\"'core.hooksPath'='hooks-dir'\\" git commit -m x"`,
			'git -c core.hooksPath=/dev/null commit -m "x"',
			'git -ccore.hooksPath=/dev/null commit -m "x"',
			'git --config-env=core.hooksPath=EV commit -m "x"',
			'git --config-env core.hooksPath=EV commit -m "x"',
			`GIT_CONFIG_PARAMETERS="'core.hooksPath=/dev/null'" git commit -m "x"`,
			'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m "x"',
			"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0= git commit -m x",
			`git -c 'alias.p=!git commit "$@"' p -n`,
			"git -c alias.a=b -c 'alias.b=!git commit' a -n",
			"git -c alias.a=b --config-env=alias.b=EV a -n",
			"git -c alias.a=b -c alias.b=a a",
			"git --config-env=alias.c=EV c -n",
			"caffeinate git --config-env=alias.c=EV c -n",
			'env -S "--unknown-flag git status"',
			'env -S "rm \\c foo"',
			"env -S \"git status 'a\\\\nb'\"",
			'env -S "git status \'a\\\\"',
			`env -S 'git status '\\''a\\nb'\\'''`,
			"env -S \"env 'A=x\\\\'' git commit -n\"",
			"env -S 'git\\_commit\\_-n'",
			"env -S 'git -c \"alias.c=!git\\_commit\" c -n'",
		]) {
			expect(
				classify(command).map((op) => op.class),
				command,
			).toContain("settings.authority");
		}

		for (const command of [
			`env -C ${outside} rm foo`,
			`env --chdir=${outside} rm foo`,
			`env --chdir ${outside} rm foo`,
			`env -C ${outside} sh -c "rm foo"`,
			`env -C ${outside} -S "rm foo"`,
			`env -S "-C ${outside.replace(/\\/g, "/")} rm foo"`,
			'env -C "$UNKNOWN_DIR" rm tmp/item',
			'cd "$UNKNOWN_DIR" && rm tmp/item',
			`command env -C ${outside} nice rm foo`,
		]) {
			expect(
				classify(command, repoCwd).map((op) => op.class),
				command,
			).toContain("destructive.fs");
		}
		expect(
			classify("find -delete", outside).map((op) => op.class),
			"find -delete (outside)",
		).toContain("destructive.fs");
		const tmpRepo = mkdtempSync(join(homedir(), ".pi-tier1-git-root-"));
		const tmpPkg = join(tmpRepo, "packages");
		try {
			mkdirSync(join(tmpRepo, ".git"));
			mkdirSync(tmpPkg);
			expect(
				classify("find -delete", tmpRepo).map((op) => op.class),
				"find -delete (repo root)",
			).toContain("destructive.fs");
			expect(classify("find -delete", tmpPkg), "find -delete (repo subdir)").toEqual([]);
			for (const cmd of [
				"git -c 'alias.d=!rm ../item' d",
				`git -C ${outside.replace(/\\/g, "/")} -c alias.a=b -c 'alias.b=!rm item' a`,
				`git --work-tree=${outside.replace(/\\/g, "/")} -c 'alias.d=!rm item' d`,
				"find -files0-from=- -delete",
				"find -files0-from - -delete",
				"cd && rm foo",
				"cd - && rm foo",
				`cd -- ${outside.replace(/\\/g, "/")} && rm foo`,
				`cd -P ${outside.replace(/\\/g, "/")} && rm foo`,
				"popd && rm foo",
			]) {
				expect(
					classify(cmd, tmpPkg).map((op) => op.class),
					cmd,
				).toContain("destructive.fs");
			}
			for (const cmd of ["git -c 'alias.d=!rm packages/item' d", "cd -P . && rm foo"]) {
				expect(classify(cmd, tmpPkg), cmd).toEqual([]);
			}
		} finally {
			rmSync(tmpRepo, { recursive: true, force: true });
		}
		for (const command of [
			"sudo git commit --no-verify -m x",
			"env -- LANG=C git commit -n -m x",
			"git -c 'alias.sneak=!git status && git commit -n -m x' sneak",
			"git -c 'alias.c=!git commit' c -n -m x",
			"git -c alias.a=b -c 'alias.b=!git commit' a -n",
			`git -C ${outside.replace(/\\/g, "/")} -c alias.a=b -c 'alias.b=!git commit' a -n`,
			"caffeinate git -c 'alias.c=!git commit' c -n -m x",
			"git -c alias.scalar='!git commit -n' scalar",
			"git -c alias.replay='!git commit -n' replay",
			"git -c alias.diagnose='!git commit -n' diagnose",
			"git -c alias.bugreport='!git commit -n' bugreport",
			"git -c alias.hook='!git commit -n' hook",
			"git -c alias.send-email='!git commit -n' send-email",
			"git -c alias.difftool='!git commit -n' difftool",
			"git -c alias.mergetool='!git commit -n' mergetool",
			"git -c alias.request-pull='!git commit -n' request-pull",
			'env -S "-i git commit -n -m x"',
			"env -S \"env 'A=x\\\\'' git commit -n\"",
		]) {
			expect(
				classify(command).some(
					(op) => op.class === "settings.authority" && /git hooks|-n|--no-verify/.test(op.reason),
				),
				command,
			).toBe(true);
		}
		const linkHost = mkdtempSync(join(repoCwd, ".pi-tier1-link-"));
		const extHost = mkdtempSync(join(homedir(), ".pi-tier1-ext-"));
		const tmpHost = mkdtempSync(join(tmpdir(), "pi-tier1-tmp-link-"));
		const extSub = join(extHost, "sub");
		const repoFile = join(linkHost, "real.txt");
		const repoLink = join(linkHost, "ext");
		const extLink = join(extHost, "to-repo-file");
		const tmpLink = join(tmpHost, "ext");
		const trySymlink = (target: string, path: string, type: "dir" | "file") => {
			try {
				symlinkSync(target, path, type);
				return true;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code !== "EPERM" && code !== "EACCES") throw err;
				console.warn(`Skipping symlink test (${code})`);
				return false;
			}
		};
		try {
			mkdirSync(extSub, { recursive: true });
			writeFileSync(repoFile, "ok\n");
			const tmpFindCmd = `find -L ${tmpHost.replace(/\\/g, "/")} -delete`;
			expect(
				classify(tmpFindCmd, repoCwd).map((op) => op.class),
				tmpFindCmd,
			).toContain("destructive.fs");
			for (const cdpathCmd of [
				`CDPATH=${extHost.replace(/\\/g, "/")} cd sub && rm foo`,
				`printf -v CDPATH %s ${extHost.replace(/\\/g, "/")} && cd sub && rm foo`,
				`if true; then CDPATH=${extHost.replace(/\\/g, "/")}; fi; cd sub && rm foo`,
				`if true; then CDPATH=${extHost.replace(/\\/g, "/")}; fi; rm "$CDPATH"`,
				`if true; then TMPDIR=${extHost.replace(/\\/g, "/")}; fi; rm "$TMPDIR/file"`,
				`if true; then X=${extHost.replace(/\\/g, "/")}; fi; rm "\${X:-/tmp/safe}"`,
				`X=${extHost.replace(/\\/g, "/")}; printf -v X %s ${extHost.replace(/\\/g, "/")}; rm -f "\${X:-/tmp/safe}"`,
				`X=${extHost.replace(/\\/g, "/")}; read X; rm -f "\${X:-/tmp/safe}"`,
				'X=/tmp/safe; read -a X; rm -f "$X"',
				'X=/tmp/safe; read -aX; rm -f "$X"',
				'X=/tmp/safe; read -raX; rm -f "$X"',
				'X=/tmp/safe; read -ra X; rm -f "$X"',
				'dest=X; X=/tmp/safe; read -ra "$dest"; rm -f "$X"',
				'X=/tmp/safe; read -ra "$unknown"; rm -f "$X"',
				`read -ra "$unknown"; rm -f "\${Y:-/tmp/safe}"`,
				`X=${extHost.replace(/\\/g, "/")}; false && unset -v X; rm -f "\${X:-/tmp/safe}"`,
				`X=${extHost.replace(/\\/g, "/")}; false && unset -v X || rm -f "\${X:-/tmp/safe}"`,
				`X=${extHost.replace(/\\/g, "/")}; true || unset -v X; rm -f "\${X:-/tmp/safe}"`,
				`X=${extHost.replace(/\\/g, "/")}; dest=Y; dest=X unset -v "$dest"; rm -f "\${X:-/tmp/safe}"`,
				`X=${extHost.replace(/\\/g, "/")}; dest=X; unset -v '$dest'; rm -f "\${X:-/tmp/safe}"`,
				`X=${extHost.replace(/\\/g, "/")}; dest=X; unset -v \\$dest; rm -f "\${X:-/tmp/safe}"`,
				`X=${extHost.replace(/\\/g, "/")}; unset -v "\${HOME:-X}"; rm -f "\${X:-/tmp/safe}"`,
				`X=${extHost.replace(/\\/g, "/")}; true && unset -v X | cat && rm -f "\${X:-/tmp/safe}"`,
				`X=${extHost.replace(/\\/g, "/")}; unset -v X | cat; rm -f "\${X:-/tmp/safe}"`,
				`X=${extHost.replace(/\\/g, "/")}; true && { unset -v X; } | cat && rm -f "\${X:-/tmp/safe}"`,
				`X=${extHost.replace(/\\/g, "/")}; X=/tmp/safe rm -f "$X"`,
				'read -ra "$unknown"; cd sub && rm foo',
				'read -ra "$unknown"; cd && rm foo',
				'read -ra "$unknown"; f=$(mktemp); rm -f "$f"',
				"X=/tmp/safe; unset 'X[1]'; rm -f \"$X\"",
				'REPLY=/tmp/safe; read -r; rm -f "$REPLY"',
				`X=${extHost.replace(/\\/g, "/")}; unset -f X; rm -f "\${X:-/tmp/safe}"`,
				`X=${extHost.replace(/\\/g, "/")}; unset -v -f X; rm -f "\${X:-/tmp/safe}"`,
				`X=${extHost.replace(/\\/g, "/")}; unset -f -v X; rm -f "\${X:-/tmp/safe}"`,
				`X=${extHost.replace(/\\/g, "/")}; declare X; rm -f "\${X:-/tmp/safe}"`,
				`if cd ${extHost.replace(/\\/g, "/")}; then rm rel; fi`,
				`if true; then cd ${extHost.replace(/\\/g, "/")}; fi; rm rel`,
				`while true; do rm rel; cd ${extHost.replace(/\\/g, "/")}; done`,
			]) {
				expect(
					classify(cdpathCmd, repoCwd).map((op) => op.class),
					cdpathCmd,
				).toContain("destructive.fs");
			}
			expect(classify(`X=${extHost.replace(/\\/g, "/")}; unset X; rm -f "\${X:-/tmp/safe}"`, repoCwd)).toEqual([]);
			expect(classify(`X=${extHost.replace(/\\/g, "/")}; unset -v X; rm -f "\${X:-/tmp/safe}"`, repoCwd)).toEqual(
				[],
			);
			expect(
				classify(`X=${extHost.replace(/\\/g, "/")}; dest=X; unset -v "$dest"; rm -f "\${X:-/tmp/safe}"`, repoCwd),
			).toEqual([]);
			if (trySymlink(extSub, repoLink, "dir")) {
				for (const linkCmd of [
					`rm ${repoLink.replace(/\\/g, "/")}/foo`,
					`rm ${repoLink.replace(/\\/g, "/")}/../bar`,
					`cd -P ${repoLink.replace(/\\/g, "/")}/.. && rm foo`,
					`cd -P ${repoLink.replace(/\\/g, "/")} && cd -P .. && rm foo`,
					`cd -L -P ${repoLink.replace(/\\/g, "/")}/.. && rm foo`,
					`set -P && cd ${repoLink.replace(/\\/g, "/")}/.. && rm foo`,
					`if true; then set -P; fi; cd ${repoLink.replace(/\\/g, "/")}/.. && rm foo`,
					`find -L ${repoLink.replace(/\\/g, "/")} -delete`,
					`find ${repoLink.replace(/\\/g, "/")}/ -delete`,
				]) {
					expect(
						classify(linkCmd, repoCwd).map((op) => op.class),
						linkCmd,
					).toContain("destructive.fs");
				}
				expect(classify(`cd -P -L ${repoLink.replace(/\\/g, "/")}/.. && rm foo`, repoCwd)).toEqual([]);
				expect(classify(`set -P && cd -L ${repoLink.replace(/\\/g, "/")}/.. && rm foo`, repoCwd)).toEqual([]);
				expect(
					classify(`if true; then set -P; fi; cd -L ${repoLink.replace(/\\/g, "/")}/.. && rm foo`, repoCwd),
				).toEqual([]);
				expect(classify(`set -P && set +P && cd ${repoLink.replace(/\\/g, "/")}/.. && rm foo`, repoCwd)).toEqual(
					[],
				);
			}
			if (trySymlink(repoFile, extLink, "file")) {
				for (const extLinkCmd of [
					`rm ${extLink.replace(/\\/g, "/")}`,
					`find ${extLink.replace(/\\/g, "/")} -delete`,
					`find -H ${extLink.replace(/\\/g, "/")} -delete`,
				]) {
					expect(
						classify(extLinkCmd, repoCwd).map((op) => op.class),
						extLinkCmd,
					).toContain("destructive.fs");
				}
			}
			if (trySymlink(extSub, tmpLink, "dir")) {
				const tmpLinkCmd = `rm ${tmpLink.replace(/\\/g, "/")}/foo`;
				expect(
					classify(tmpLinkCmd, repoCwd).map((op) => op.class),
					tmpLinkCmd,
				).toContain("destructive.fs");
			}
		} finally {
			rmSync(linkHost, { recursive: true, force: true });
			rmSync(extHost, { recursive: true, force: true });
			rmSync(tmpHost, { recursive: true, force: true });
		}

		for (const command of [
			'git commit -m "--no-verify"',
			'git commit -m "-n"',
			'git commit --message "--no-verify"',
			'git commit --message "-n"',
			"git commit --mess -n",
			"git merge --mess --no-verify",
			"git commit -mn",
			'git commit -Sn -m "x"',
			'git commit -uno -m "x"',
			"git merge -n branch",
			'git merge -m "--no-verify" branch',
			"command -v git",
			"command -V git",
			"GIT_CONFIG_COUNT=0 GIT_CONFIG_KEY_0=core.hooksPath git status",
			"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath git commit -m x",
			`GIT_CONFIG_PARAMETERS="'foo.bar=core.hooksPath'" git status`,
			`GIT_CONFIG_PARAMETERS="'foo.bar=see core.hooksPath=here'" git commit -m x`,
			`GIT_CONFIG_PARAMETERS="'foo.bar=a'\\'' core.hooksPath=b'" git commit -m x`,
			`GIT_CONFIG_PARAMETERS="'core.hooksPath=/tmp/x'" env -i git commit -m x`,
			`GIT_CONFIG_PARAMETERS="'core.hooksPath=/tmp/x'" env -i -S "git status"`,
			`GIT_CONFIG_PARAMETERS="'core.hooksPath=/tmp/x'" command env -i sh -c 'git status'`,
			`GIT_CONFIG_PARAMETERS="'core.hooksPath=/tmp/x'" xargs env -i sh -c 'git status'`,
			`sh -c "GIT_CONFIG_PARAMETERS=\\"'core.hooksPath=/dev/null'\\" env -i git commit -m x"`,
			"git commit -- -n",
			"git --config-env=alias.c=EV status",
			"git -c alias.a=status -c 'alias.status=!git commit' a -n",
			"git -c alias.a=cherry -c 'alias.cherry=!git commit' a -n",
			"git -c alias.a=check-ref-format -c 'alias.check-ref-format=!git commit' a -n",
			"env -S 'git commit -m \"hello\\_world\"'",
			"env -S \"git status -s 'a\\\\\\\\b'\"",
			`env -S 'git status '\\''a\\\\b'\\'''`,
			"env -S \"echo 'x\\\\' ; git commit -n'\"",
		]) {
			expect(classify(command), command).toEqual([]);
		}

		let grantCalls = 0;
		const cleared = enforceRepoTierBoundary(
			{ getRepoTier: () => "personal", getCwd: () => cwd },
			"bash",
			{ command: "git tag v1.0.0 && npm publish" },
			cwd,
			() => {
				grantCalls++;
				return collectEdgeGrants([], ["git.publish", "package.publish"]);
			},
		);
		expect(cleared).toBeUndefined();
		expect(grantCalls).toBe(1);

		const chunk = Array.from({ length: 140 }, () => "true").join("; ");
		const splitLimitCmd = `a=$(${chunk}); b=$(${chunk}); rm -f /etc/passwd`;
		expect(classify(splitLimitCmd)).toContainEqual({
			class: "settings.authority",
			operation: "shell",
			reason: "compound limit (Tier 1)",
			ungrantable: true,
		});
		expect(
			enforceRepoTierBoundary(
				{ getRepoTier: () => "personal", getCwd: () => cwd },
				"bash",
				{ command: splitLimitCmd },
				cwd,
				() => collectEdgeGrants([], EDGE_CLASSES),
			)?.block,
		).toBe(true);

		const posixQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
		let deepInlineCmd = "rm -f /etc/passwd";
		for (let i = 0; i < 7; i++) deepInlineCmd = `sh -c ${posixQuote(deepInlineCmd)}`;
		expect(classify(deepInlineCmd)).toContainEqual({
			class: "settings.authority",
			operation: "rm -f /etc/passwd",
			reason: "nested depth exceeded (Tier 1)",
			ungrantable: true,
		});
		expect(
			enforceRepoTierBoundary(
				{ getRepoTier: () => "personal", getCwd: () => cwd },
				"bash",
				{ command: deepInlineCmd },
				cwd,
				() => collectEdgeGrants([], EDGE_CLASSES),
			)?.block,
		).toBe(true);
	});

	it("blocks Finding #1 multiline/append/continuation prefix evasions and preserves single-quoted escapes", () => {
		const repoCwd = process.cwd();
		const outPosix = join(homedir(), "definitely-not-a-git-repo-tier1-test").replace(/\\/g, "/");
		const classify = (command: string, effectiveCwd = repoCwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: effectiveCwd,
				repoTier: "personal",
			});

		for (const command of [
			"A=x\\\ny git push --force origin main",
			"A=x\\\r\ny git push --force origin main",
			"A\\\nB=xy git push --force origin main",
			"D=a\\\nb=c git push --force origin main",
			"D\\\nE=a\\\nb=c git push --force origin main",
			"A\\\n=xy git push --force origin main",
			"A=\\\nxy git push --force origin main",
			'A="x\ny" git push --force',
			"A='x\ny' git push --force",
			"A='x\\\ny' git push --force",
			"A+=x git push --force",
			"env A+=1 git push --force",
			"env foo.bar=1 git push --force",
		]) {
			expect(
				classify(command).map((op) => op.class),
				command,
			).toContain("git.publish");
		}

		for (const command of [
			"GIT_CONFIG_\\\nPARAMETERS=\"'core.hooksPath=/dev/null'\" git commit -m x",
			"GIT_CONFIG_PARAMETERS=\"'core.hooks\\\nPath=/dev/null'\" git commit -m x",
			"git -c core.hooks\\\nPath=/dev/null commit -m x",
			"GIT_CONFIG_PARAMETERS+=\"'core.hooksPath=/dev/null'\" git commit -m x",
		]) {
			expect(
				classify(command).map((op) => op.class),
				command,
			).toContain("settings.authority");
		}

		for (const command of ['X=/tmp/safe; X+=/../../etc/passwd; rm -f "$X"', `D\\\nIR=${outPosix}; rm -f "$DIR"`]) {
			expect(
				classify(command).map((op) => op.class),
				command,
			).toContain("destructive.fs");
		}

		for (const command of [
			"GIT_CONFIG_PARAMETERS='core.hooks\\\nPath=/dev/null' git commit -m x",
			'A="a\\\\\nb" git status',
		]) {
			expect(classify(command), command).toEqual([]);
		}
	});

	it("blocks Finding #5 caller/callee variable confusion, wrapper peeling, and truncated inline scripts", () => {
		const repoCwd = process.cwd();
		const outPosix = join(homedir(), "definitely-not-a-git-repo-tier1-test").replace(/\\/g, "/");
		const classify = (command: string, effectiveCwd = repoCwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: effectiveCwd,
				repoTier: "personal",
			});

		for (const command of [
			`D=${outPosix}; D=/tmp env -C "$D" rm file`,
			`D=${outPosix}; D=/tmp env --chdir="$D" rm file`,
			'D=/tmp env -C "$D" rm file',
			"D=/tmp; env -C '$D' rm file",
			`D=${outPosix}; command env -C "$D" rm file`,
			`D=${outPosix}; nice env -C "$D" rm file`,
			`D=${outPosix}; timeout 5 env -C "$D" rm file`,
			`D=${outPosix}; env -S "-C $D rm file"`,
			`D=${outPosix}; env X="$D" sh -c 'rm "$X"'`,
			`X=${outPosix}; X=/tmp/safe sh -c "rm $X"`,
			`X=${outPosix}; bash -c "rm '$X'"`,
			'env X=/tmp/safe sh -c "rm $X"',
			'sh -c "X=/tmp/safe; rm $X"',
			'X=/tmp/safe sh -c "rm $X"',
			'__unresolved__=/tmp/safe sh -c "rm $UNKNOWN"',
			`X=${outPosix}; sh -c 'rm '"$X"`,
			`X=${outPosix}; nice sh -c "rm $X"`,
			`X=${outPosix}; exec sh -c "rm $X"`,
			`X=${outPosix}; stdbuf -o0 sh -c "rm $X"`,
			`X=${outPosix}; xargs sh -c "rm $X"`,
			`X=${outPosix}; caffeinate rm "$X"`,
			`X=${outPosix}; nohup rm "$X"`,
			`X=/tmp/safe Y="$X" sh -c 'rm "$Y"'`,
			`D=${outPosix}; git -C "$D" -c 'alias.d=!rm item' d`,
			`X=${outPosix}; git -c "alias.d=!rm $X" d`,
			"Y='$Z'; Z=/tmp/safe; rm \"$Y\"",
			"X=/tmp/safe; rm '$X'",
		]) {
			expect(classify(command).length, command).toBeGreaterThan(0);
		}

		expect(
			classify('sh -c "echo $(id); git push --force origin main"').map((op) => op.class),
			'sh -c "echo $(id); git push --force origin main"',
		).toContain("git.publish");

		for (const command of [
			"X=/tmp/safe sh -c 'rm $X'",
			"export X=/tmp/safe; sh -c 'rm \"$X\"'",
			'export X=/tmp/safe; sh -c "rm \\$X"',
			"env X=/tmp/safe sh -c 'rm $X'",
			"sh -c 'X=/tmp/safe; rm $X'",
			`D=/tmp; D=${outPosix} env -C "$D" rm file`,
			"export X=/tmp/safe; git -c 'alias.d=!rm \"$X\"' d",
		]) {
			expect(classify(command), command).toEqual([]);
		}
	});

	it("blocks Finding #6 lastpipe state mutations while preserving subshell and non-final stage isolation", () => {
		const repoCwd = process.cwd();
		const outPosix = join(homedir(), "definitely-not-a-git-repo-tier1-test").replace(/\\/g, "/");
		const classify = (command: string, effectiveCwd = repoCwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: effectiveCwd,
				repoTier: "personal",
			});

		for (const command of [
			`shopt -s lastpipe; X=/tmp/safe; echo ${outPosix} | read -r X; rm -f "$X"`,
			`X=/tmp/safe; echo ${outPosix} | { read -r X; }; rm -f "$X"`,
			`echo hi | cd ${outPosix}; rm foo`,
			`echo hi | { cd ${outPosix}; }; rm foo`,
			`X=${outPosix}; echo hi | unset -v X; rm -f "\${X:-/tmp/safe}"`,
			`X=/tmp/safe; if true; then echo ${outPosix} | read -r X; fi; rm -f "$X"`,
			`X=/tmp/safe; true && echo ${outPosix} | read -r X && rm -f "$X"`,
		]) {
			expect(
				classify(command).map((op) => op.class),
				command,
			).toContain("destructive.fs");
		}

		for (const command of [
			`shopt -s lastpipe; X=/tmp/safe; echo ${outPosix} | (read -r X); rm -f "$X"`,
			`X=/tmp/safe; echo ${outPosix} | read -r X | cat; rm -f "$X"`,
			`echo hi | (cd ${outPosix}); rm foo`,
		]) {
			expect(classify(command), command).toEqual([]);
		}
	});

	it("blocks Round 20 shell policy gaps (Findings #2, #5, #6, #7) without benign false positives", () => {
		const repoCwd = process.cwd();
		const outPosix = join(homedir(), "definitely-not-a-git-repo-tier1-test").replace(/\\/g, "/");
		const classify = (command: string, effectiveCwd = repoCwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: effectiveCwd,
				repoTier: "personal",
			});
		const classes = (command: string) => classify(command).map((op) => op.class);

		// Finding #2: ANSI-C quoting, escaped single quotes, IFS splitting, unresolved args
		for (const command of [
			"bash -c $'echo ok; git push --force origin main'",
			"bash -c $'echo \\'ok\\'; git push --force origin main'",
			"bash -c $'git\\x20push\\t--\\146orce\\u0020origin\\U00000020main'",
			"bash -c $'echo ok\\cJgit push --force origin main'",
			"bash -c -- 'git push --force origin main'",
			"bash -c -e 'git push --force origin main'",
			"F='--force origin main'; git push $F",
			"IFS=,; F='--force,origin,main'; git push $F",
			"IFS=\"$UNKNOWN\"; F='--force,origin,main'; git push $F",
			'git push "$UNKNOWN"',
			"git push $UNKNOWN",
			'nice git push "$UNKNOWN"',
		]) {
			expect(classes(command), command).toContain("git.publish");
		}
		for (const command of [
			"bash -c $'echo \\z; git push --force'",
			"bash -c $'git push\\0--force'",
			'bash -c "$UNKNOWN"',
			"bash -c $'echo unclosed",
			"$CMD push --force origin main",
			'git commit "$FLAG" -m x',
			"git commit -m $MSG",
			"git commit --message=$MSG",
			"git -c user.name=$USER commit -m hi",
			'git -c "$CFG" commit -m x',
			'git -c core.hooksPath="$P" commit -m x',
			'git -c alias.foo="$CMD" foo',
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		for (const command of ["F='-rf /etc'; rm $F", "rm -$UNKNOWN", 'find "$DIR" -delete', 'find /etc "$ACT"']) {
			expect(classes(command), command).toContain("destructive.fs");
		}
		for (const command of [
			'echo "$UNKNOWN"',
			'git commit -m "$MSG"',
			'git commit --message="$MSG"',
			'git -c user.name="$USER" commit -m "hi"',
			"F='origin'; git push \"$F\" main",
			'npm run "$SCRIPT"',
			'find . -name "$PAT"',
		]) {
			expect(classify(command), command).toEqual([]);
		}

		// Finding #5: Local unexported vars vs exported vars and untracked fallbacks
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
		const xFallback = "${X:-/home/me/data}";
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
		const xSafe = "${X:-/tmp/safe}";
		for (const command of [
			`unset X; X=/tmp/safe; sh -c 'rm -f "${xFallback}"'`,
			`X=/tmp/safe; sh -c 'rm -f "${xFallback}"'`,
			"X=/tmp/safe; sh -c 'rm -f \"$X\"'",
			'X=/tmp/safe; sh -c "rm \\$X"',
			"X=/tmp/safe; git -c 'alias.d=!rm \"$X\"' d",
			`export X=/tmp/safe; export -n X; sh -c 'rm -f "${xFallback}"'`,
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'rm -f "${HOME:-/tmp/safe}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'rm -f "${UNTRACKED_VAR:-/tmp/safe}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'f=$(mktemp -p "${HOME:-/tmp}" probe.XXXXXX); rm -f "$f"',
			`set -a; if true; then set +a; fi; X=/tmp/safe; sh -c 'rm -f "${xFallback}"'`,
			`unset X; if true; then export X=/etc/passwd; fi; sh -c 'rm -f "${xSafe}"'`,
			'declare -u X=/tmp/safe; rm -f "$X"',
		]) {
			expect(classes(command), command).toContain("destructive.fs");
		}
		for (const command of [
			`export X=/tmp/safe; sh -c 'rm -f "${xFallback}"'`,
			`export X; X=/tmp/safe; sh -c 'rm -f "${xFallback}"'`,
			`X=/tmp/safe; export X; sh -c 'rm -f "${xFallback}"'`,
			`set -a; X=/tmp/safe; sh -c 'rm -f "${xFallback}"'`,
			`X=/tmp/safe sh -c 'rm -f "${xFallback}"'`,
			`X=""; rm -f "${xSafe}"`,
			`unset X; rm -f "${xSafe}"`,
			'A=/tmp/safe; B="$A" sh -c \'rm -f "$B"\'',
		]) {
			expect(classify(command), command).toEqual([]);
		}

		// Finding #6: Cross-prefix references and unresolved GIT_CONFIG_* hook bypasses
		for (const command of [
			"N=1; N=1 GIT_CONFIG_COUNT=$N GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
			"N=1; N=2 GIT_CONFIG_COUNT=$N GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
			"GIT_CONFIG_COUNT=$UNKNOWN GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
			"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=$UNKNOWN GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
			'GIT_CONFIG_PARAMETERS="$UNKNOWN" git commit -m x',
			'git -c "$CFG" commit -m x',
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		expect(
			classify("GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=Alice git commit -m x"),
		).toEqual([]);

		// Finding #7: In-process command/builtin wrapper peeling vs isolated wrappers
		for (const command of [
			`shopt -s lastpipe; X=/tmp/safe; echo ${outPosix} | command read -r X; rm -f "$X"`,
			`shopt -s lastpipe; X=/tmp/safe; echo ${outPosix} | command -p read -r X; rm -f "$X"`,
			`shopt -s lastpipe; X=/tmp/safe; echo ${outPosix} | command -- read -r X; rm -f "$X"`,
			`shopt -s lastpipe; X=/tmp/safe; echo ${outPosix} | builtin read -r X; rm -f "$X"`,
			`shopt -s lastpipe; X=/tmp/safe; echo ${outPosix} | builtin -- read -r X; rm -f "$X"`,
			`shopt -s lastpipe; X=/tmp/safe; echo ${outPosix} | command builtin read -r X; rm -f "$X"`,
			`echo hi | command cd ${outPosix}; rm foo`,
			`X=${outPosix}; echo hi | builtin unset -v X; rm -f "\${X:-/tmp/safe}"`,
		]) {
			expect(classes(command), command).toContain("destructive.fs");
		}
		for (const command of [
			'X=/tmp/safe; command -v read; rm -f "$X"',
			'REPLY=/tmp/safe; command -v read; rm -f "$REPLY"',
			'REPLY=/tmp/safe; command -pv read; rm -f "$REPLY"',
			`X=/tmp/safe; echo ${outPosix} | env read -r X; rm -f "$X"`,
			`X=/tmp/safe; echo ${outPosix} | nice read -r X; rm -f "$X"`,
			`X=/tmp/safe; echo ${outPosix} | (command read -r X); rm -f "$X"`,
		]) {
			expect(classify(command), command).toEqual([]);
		}
	});

	it("blocks Round 21 shell policy gaps (Codex R20 #7, #8, #9) without benign false positives", () => {
		const repoCwd = process.cwd();
		const classify = (command: string, effectiveCwd = repoCwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: effectiveCwd,
				repoTier: "personal",
			});
		const classes = (command: string) => classify(command).map((op) => op.class);

		// #7: Word splitting in unquoted fallbacks and fresh shell IFS semantics
		for (const command of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			"unset F; git push ${F:---force origin main}",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			"unset A; unset B; git push ${A:-${B:---force origin main}}",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; git push ${F:-"--force" origin main}',
			"IFS=,; sh -c 'F=\"--force,origin,main\"; git push $F'",
			"IFS=, sh -c 'F=\"--force,origin,main\"; git push $F'",
		]) {
			expect(classes(command), command).toContain("git.publish");
		}
		for (const command of [
			"IFS=, bash -c 'F=\"--force,origin,main\"; git push $F'",
			'IFS=, sh -c \'F="--force,origin,main"; git push "$F"\'',
			'IFS=, sh -c \'IFS=" "; F="--force,origin,main"; git push $F\'',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; git push "${F:---force origin main}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			"unset F; git push ${F:---force\\ origin}",
		]) {
			expect(classify(command), command).toEqual([]);
		}

		// #8: Declaration flags, append assigns, export preservation, readonly, and namerefs
		for (const command of [
			"X=/tmp/safe; export X+=/../../home/me/data; sh -c 'rm -f \"$X\"'",
			"X=/tmp/safe; declare -x X+=/../../home/me/data; sh -c 'rm -f \"$X\"'",
			"export -p X=/home/me/data; sh -c 'rm -f \"$X\"'",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			"unset X; declare -u -x X=/tmp/safe; sh -c 'rm -f \"${X:-/tmp/safe}\"'",
			'declare -u X; X=/tmp/safe; rm -f "$X"',
			'readonly X=/tmp/safe; X=/home/me/data; rm -f "$X"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'readonly X=/tmp/safe; unset X; rm -f "${X:-/tmp/safe}"',
			'readonly -A X=/tmp/safe; rm -f "$X"',
			'X=/tmp/safe; declare -n R=X; R=/home/me/data; rm -f "$X"',
			'X=/tmp/safe; declare -n R=X; command read -r R; rm -f "$X"',
			'X=/tmp/safe; declare -n R=X; printf -v R /home/me/data; rm -f "$X"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'X=/tmp/safe; declare -n R=X; unset R; rm -f "${X:-/home/me/data}"',
			'X=/tmp/safe; declare -n R=X; for R in /home/me/data; do :; done; rm -f "$X"',
			'X=/tmp/safe; if true; then declare -n R=X; fi; R=/home/me/data; rm -f "$X"',
			'X=/tmp/safe; declare -n R=X; readonly R; unset -n R; R=/home/me/data; rm -f "$X"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			"unset X; declare -n R=X; X=/home/me/data; declare -nx R; sh -c 'rm -f \"${X:-/tmp/safe}\"'",
		]) {
			expect(classes(command), command).toContain("destructive.fs");
		}
		for (const command of [
			"export GIT_CONFIG_COUNT+=1; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
			"declare -i GIT_CONFIG_COUNT; GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		for (const command of [
			'X=/tmp/safe; declare -n R=X; unset -n R; R=/home/me/data; rm -f "$X"',
			'X=/tmp/safe; declare -n R=X; declare +n R; R=/home/me/data; rm -f "$X"',
			'readonly X=/tmp/safe; rm -f "$X"',
		]) {
			expect(classify(command), command).toEqual([]);
		}

		// #9: Git global operands, --attr-source, alias metadata, and multi-child wrappers
		for (const command of [
			"git -C $(printf -- '-c core.hooksPath=/dev/null') status",
			"git --git-dir $UNKNOWN status",
			"git --attr-source $UNKNOWN status",
			"caffeinate -t $UNKNOWN git status",
			"env -C $(printf '/etc') true",
			"env -u $(printf 'HOME') true",
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		for (const command of [
			"git -c alias.p=push p $UNKNOWN",
			"git -c alias.p='!git push' p $UNKNOWN",
			"caffeinate git push $UNKNOWN",
		]) {
			expect(classes(command), command).toContain("git.publish");
		}
		for (const command of [
			'git -C "$DIR" status',
			'git --attr-source "$SRC" status',
			'git -c alias.c=commit c -m "$MSG"',
			"git -c alias.c='!git commit' c -m \"$MSG\"",
		]) {
			expect(classify(command), command).toEqual([]);
		}
	});

	it("blocks Round 22 shell policy gaps (Codex R21 #7, #8) without benign false positives", () => {
		const repoCwd = process.cwd();
		const classify = (command: string, effectiveCwd = repoCwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: effectiveCwd,
				repoTier: "personal",
			});
		const classes = (command: string, effectiveCwd = repoCwd) =>
			classify(command, effectiveCwd).map((op) => op.class);

		// #7A: Assigning parameter expansions & arithmetic mutations
		for (const command of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; echo "${F:=--force}"; git push $F origin main',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; echo "${F=--force}"; git push $F origin main',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; echo "${A:-${F:=--force}}"; git push $F origin main',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; X="${F:=--force}"; git push $F origin main',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; git push "${F:=--force}" "$F" origin main',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; echo "${F:=--force}" "$(git push $F origin main)"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; for x in "${F:=--force}"; do :; done; git push $F origin main',
		]) {
			expect(classes(command), command).toContain("git.publish");
		}
		for (const command of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; F2="${F:=/home/me/data}" sh -c \'rm -f "$F"\'',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'declare -n R=X; X=/tmp/safe; echo "${R:=/home/me/data}"; rm -f "$X"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; echo hi > "${F:=/home/me/data}"; rm -f "$F"',
		]) {
			expect(classes(command), command).toContain("destructive.fs");
		}
		for (const command of [
			"export GIT_CONFIG_COUNT=0; echo $((GIT_CONFIG_COUNT = 1)); GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
			"export GIT_CONFIG_COUNT=0; echo $((GIT_CONFIG_COUNT++)); GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}

		// #7B: Subscripted assignments, arithmetic commands, and var-mutating builtins
		for (const command of [
			'X=/tmp/safe; declare -a X[0]=/home/me/data; rm -f "$X"',
			'X=/tmp/safe; X[0]=/home/me/data; rm -f "$X"',
			'X=/tmp/safe; X[0]+=/home/me/data; rm -f "$X"',
			'X=/tmp/safe; declare -n R=X; R[0]=/home/me/data; rm -f "$X"',
			'X=/tmp/safe; X=( /home/me/data ); rm -f "$X"',
			"X=/tmp/safe; let 'X=1'; rm -f \"$X\"",
			'X=/tmp/safe; mapfile -t X <<< /home/me/data; rm -f "$X"',
		]) {
			expect(classes(command), command).toContain("destructive.fs");
		}
		for (const command of [
			"export GIT_CONFIG_COUNT=0; (( GIT_CONFIG_COUNT = 1 )); GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
			"export GIT_CONFIG_COUNT=0; let 'GIT_CONFIG_COUNT=1'; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}

		// #7 benign
		for (const command of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; echo "${F:---force}"; git push $F origin main',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			"F=/tmp/safe; echo '${F:=/home/me/data}'; rm -f \"$F\"",
			'F=/tmp/safe; echo $((F == 1)); rm -f "$F"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'F=/tmp/safe; echo $((1 + ${X:--1})); rm -f "$F"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'F=/tmp/safe; echo "$(echo "${F:=/home/me/data}")"; rm -f "$F"',
		]) {
			expect(classify(command), command).toEqual([]);
		}

		// #8A: Poison var map shadowing
		for (const command of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'export X=/tmp/safe; env -u "$(printf X)" bash -c \'rm -f "${X:-/home/me/data}"\'',
			"X=/tmp/safe; declare -n R=$UNKNOWN; R=/home/me/data B=$X sh -c 'rm -f \"$B\"'",
		]) {
			expect(classes(command), command).toContain("destructive.fs");
		}
		expect(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			classify('export X=/tmp/safe; env -u "$(printf X)" X=/tmp/safe bash -c \'rm -f "${X:-/home/me/data}"\''),
		).toEqual([]);

		// #8B: Child shell startup options, SHELLOPTS, and BASH_ENV
		for (const command of [
			"bash -ac 'unset GIT_CONFIG_COUNT; GIT_CONFIG_COUNT=1; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x'",
			"BASH_ENV=/tmp/hook.sh bash -c 'true'",
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		for (const command of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			"sh -ac 'X=/home/me/data; sh -c '\\''rm -f \"${X:-/tmp/safe}\"'\\'''",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			"bash -o allexport -c 'X=/home/me/data; sh -c '\\''rm -f \"${X:-/tmp/safe}\"'\\'''",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			"SHELLOPTS=allexport bash -c 'X=/home/me/data; sh -c '\\''rm -f \"${X:-/tmp/safe}\"'\\'''",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			"SHELLOPTS=allexport bash +a -c 'X=/home/me/data; sh -c '\\''rm -f \"${X:-/tmp/safe}\"'\\'''",
		]) {
			expect(classes(command), command).toContain("destructive.fs");
		}
		expect(classes("bash -O extglob -c 'git push --force origin main'")).toContain("git.publish");
		for (const command of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			"bash -ac 'X=/tmp/safe; sh -c '\\''rm -f \"${X:-/home/me/data}\"'\\'''",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			"SHELLOPTS=allexport bash +a -c 'unset X; X=/home/me/data; sh -c '\\''rm -f \"${X:-/tmp/safe}\"'\\'''",
			"ENV=prod sh -c 'echo hi'",
		]) {
			expect(classify(command), command).toEqual([]);
		}

		// #8B: physical option (-P / -o physical) with symlink
		const linkHost = mkdtempSync(join(repoCwd, ".pi-tier1-r22-link-"));
		const extHost = mkdtempSync(join(homedir(), ".pi-tier1-r22-ext-"));
		const repoLink = join(linkHost, "ext");
		try {
			symlinkSync(extHost, repoLink, "dir");
			for (const command of [
				`bash -Pc 'cd ${repoLink.replace(/\\/g, "/")}/.. && rm foo'`,
				`bash -o physical -c 'cd ${repoLink.replace(/\\/g, "/")}/.. && rm foo'`,
			]) {
				expect(classes(command), command).toContain("destructive.fs");
			}
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== "EPERM" && code !== "EACCES") throw err;
		} finally {
			rmSync(linkHost, { recursive: true, force: true });
			rmSync(extHost, { recursive: true, force: true });
		}
	});

	it("Round 23: enforces source-order expansion mutations, mapfile/arith indirection, BASH_ENV, PWD, and for ((...))", () => {
		const repoCwd = process.cwd();
		const classify = (command: string, effectiveCwd = repoCwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: repoCwd,
				repoTier: "personal",
			});
		const classes = (command: string, effectiveCwd = repoCwd) =>
			classify(command, effectiveCwd).map((op) => op.class);

		// #7: Same-word source-order expansions, backticks, process subs, for, case, redirect, arith
		for (const command of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; echo "${F:=--force}$(git push $F origin main)"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; echo "${F:=--force}`git push $F origin main`"',
			"cat <(git push --force origin main)",
			"tee >(git push --force origin main)",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; for x in "${F:=--force}" "$(git push $F origin main)"; do :; done',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; case "${F:=--force}" in "$(git push $F origin main)") : ;; esac',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; echo hi > "${F:=--force}$(git push $F origin main)"',
		]) {
			expect(classes(command), command).toContain("git.publish");
		}
		for (const command of [
			`F=/tmp/safe; echo "\${F:=$(echo '}')}"; rm -f "$F"`,
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'unset F; echo "${F:=/home/me/data}$(rm -f "$F")"',
		]) {
			expect(classes(command), command).toContain("destructive.fs");
		}
		expect(
			classes(
				'export GIT_CONFIG_COUNT=0; echo "$((GIT_CONFIG_COUNT = 1))$(GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x)"',
			),
		).toContain("settings.authority");
		// #7 benign ordering
		for (const command of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'F=/tmp/safe; echo "$(rm -f "$F")" "${F:=/home/me/data}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'F=/tmp/safe; echo "$(echo "${F:=/home/me/data}")" "$F"',
		]) {
			expect(classify(command), command).toEqual([]);
		}

		// #8: mapfile/readarray -C, let, $(( expr )), indirect arith, declare -i
		for (const command of [
			"mapfile -C 'rm -f' arr <<< x",
			"X=/tmp/safe; mapfile -c 1 -C 'rm -f \"$X\"; X=/home/me/data; :' arr <<< x",
		]) {
			expect(classes(command), command).toContain("destructive.fs");
		}
		for (const command of [
			"readarray -C 'git push --force' arr <<< x",
			"a='b'; b='x[$(git push --force origin main)]'; let 'c = a'",
			"a='b'; b='x[$(git push --force origin main)]'; echo $(( a + 1 ))",
			"a='b'; b='x[$(git push --force origin main)]'; declare -i z=a",
			"mapfile -c 1 -C 'git push $X origin main; X=--force; :' arr <<< x",
		]) {
			expect(classes(command), command).toContain("git.publish");
		}
		for (const command of [
			'mapfile -C "$CB" arr <<< x',
			'mapfile -C"$CB" arr <<< x',
			"IFS=:; mapfile -C $CB arr <<< x",
			"mapfile -c $N arr <<< x",
			"declare -i z='GIT_CONFIG_COUNT=1'; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
			"for ((i=0; i<1; i++)); do GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x; done",
			"eval true; GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\" git commit -m x",
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		// #8 benign
		for (const command of [
			"mapfile -C echo arr <<< x",
			"mapfile -C '' arr <<< x",
			"a=1; b=a; echo $(( b ))",
			"i=0; echo $(( i++ )) $(( i++ ))",
			"a=b; b=a; echo $(( a ))",
		]) {
			expect(classify(command), command).toEqual([]);
		}

		// #9: BASH_ENV across bash invocations, env -i -C PWD, cd/OLDPWD, spoofed PWD
		for (const command of [
			"BASH_ENV=/tmp/hook.sh bash /dev/null",
			"BASH_ENV=/tmp/hook.sh bash -s",
			"BASH_ENV=/tmp/hook.sh caffeinate bash /dev/null",
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		const extHost = mkdtempSync(join(homedir(), ".pi-tier1-r23-ext-"));
		const nestedRepo = join(extHost, "repo");
		mkdirSync(join(nestedRepo, ".git"), { recursive: true });
		const extPosix = extHost.replace(/\\/g, "/");
		const nestedRepoPosix = nestedRepo.replace(/\\/g, "/");
		const repoPosix = repoCwd.replace(/\\/g, "/");
		try {
			for (const command of [
				`env -i -C ${extPosix} bash -c 'rm -f "$PWD/foo"'`,
				`env -i -C ${nestedRepoPosix} bash -c 'cd "$PWD" && cd .. && rm -f foo'`,
				`cd ${extPosix}; cd ${repoPosix}; rm -f "$OLDPWD/foo"`,
				`PWD=/tmp/safe bash -c 'rm -f "$PWD/foo"'`,
			]) {
				expect(classes(command), command).toContain("destructive.fs");
			}
		} finally {
			rmSync(extHost, { recursive: true, force: true });
		}
		// #9 benign
		for (const command of [
			"BASH_ENV='' bash -c 'echo hi'",
			"env -i bash -c 'echo hi'",
			"BASH_ENV=/tmp/hook.sh sh -c 'echo hi'",
			"unset PWD; echo hi",
		]) {
			expect(classify(command), command).toEqual([]);
		}
	});

	// biome-ignore lint/suspicious/noTemplateCurlyInString: descriptive test title
	it("Round 24: enforces POSIX redir order, failed cd in &&/||, mapfile convergence, ${var}/$var arith, and persistent declare -i", () => {
		const repoCwd = process.cwd();
		const classify = (command: string, effectiveCwd = repoCwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: repoCwd,
				repoTier: "personal",
			});
		const classes = (command: string, effectiveCwd = repoCwd) =>
			classify(command, effectiveCwd).map((op) => op.class);

		// #8A: POSIX simple-command redirection ordering
		expect(classes('F=--force; unset F >"/tmp/log$(git push $F origin main)"')).toContain("git.publish");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
		expect(classes('F=/tmp/safe; rm -f "$F" >"${F:=/home/me/data}"')).toEqual([]);
		expect(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			classes('unset F; X="$F" sh -c \'git push "$X" origin main\' >"${F:=--force}"'),
		).toEqual([]);

		// #8B: Failed cd in && / || lists
		for (const command of [
			'cd /tmp/missing-dir || rm -f "$PWD/foo"',
			'cd /tmp/safe && cd /tmp/missing-dir || rm -f "$PWD/foo"',
			'false || cd /tmp/missing-dir || rm -f "$PWD/foo"',
		]) {
			expect(classes(command), command).toContain("destructive.fs");
		}
		expect(classify('cd /tmp/safe && rm -f "$PWD/foo"')).toEqual([]);

		// #9B: mapfile 3-hop convergence (>2 passes) & non-convergence/budget fail-closed
		expect(
			classes('A=/tmp/safe; B=/tmp/safe; mapfile -c 1 -C \'rm -f "$A"; A="$B"; B=/home/me/data; :\' arr <<< x'),
		).toContain("destructive.fs");
		expect(
			classes(
				'A=0; B=0; C=0; D=0; E=0; F=0; G=0; H=0; I=0; mapfile -c 1 -C \'A="$B"; B="$C"; C="$D"; D="$E"; E="$F"; F="$G"; G="$H"; H="$I"; I=1; :\' arr <<< x',
			),
		).toContain("settings.authority");
		const bigChain = Array.from({ length: 270 }, (_, i) => `echo ${i}`).join("; ");
		expect(classes(`mapfile -c 1 -C '${bigChain}' arr <<< x`)).toContain("settings.authority");

		// #9C: ${a} / $a inside arithmetic expansions
		for (const command of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'a=$(true); export GIT_CONFIG_COUNT=0; echo "$(( ${a} ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'export GIT_CONFIG_COUNT=0; echo "$(( ${a}=1 ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			'export GIT_CONFIG_COUNT=0; echo "$(( $a=1 ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
		expect(classify('a=1; echo "$(( ${a} + 1 ))"')).toEqual([]);

		// #9D: persistent declare -i attribute lifecycle
		for (const command of [
			"a='x[$(git push --force origin main)]'; declare -i z; z=a",
			"a='x[$(git push --force origin main)]'; declare -i z; declare z=a",
			"a='x[$(git push --force origin main)]'; declare -i z; z=a echo hi",
		]) {
			expect(classes(command), command).toContain("git.publish");
		}
		for (const command of [
			'export GIT_CONFIG_COUNT=0; declare -i z; z="GIT_CONFIG_COUNT=1"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			'export GIT_CONFIG_COUNT=0; eval "declare -i z"; z="GIT_CONFIG_COUNT=1"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		for (const command of [
			'export GIT_CONFIG_COUNT=0; declare -i z; declare +i z; z="GIT_CONFIG_COUNT=1"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			'export GIT_CONFIG_COUNT=0; declare -i z; unset z; z="GIT_CONFIG_COUNT=1"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
		]) {
			expect(classify(command), command).toEqual([]);
		}
	});

	it("Round 25: enforces assignment ordering, two-state cd/! negation, arith substitutions, and unresolved mapfile/printf opts", () => {
		const repoCwd = process.cwd();
		const classify = (command: string, effectiveCwd = repoCwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: repoCwd,
				repoTier: "personal",
			});
		const classes = (command: string, effectiveCwd = repoCwd) =>
			classify(command, effectiveCwd).map((op) => op.class);

		// #6(a): left-to-right assignment ordering without command word
		for (const command of [
			'X=/tmp/safe; X=/home/me/data Y="$X" >/dev/null; rm -f "$Y"',
			'X=/tmp/safe; X=/home/me/data Y="$(rm -f "$X")"',
		]) {
			expect(classes(command), command).toContain("destructive.fs");
		}
		expect(classify('X=/tmp/safe; Y="$X" X=/home/me/data >/dev/null && rm -f "$Y"')).toEqual([]);
		expect(classify('X=/tmp/safe; Y="$X" X=/home/me/data; rm -f "$Y"')).toEqual([]);

		// #6(b,c): two-state { ok, fail }, failed cd, and ! pipeline negation
		for (const command of [
			'cd /tmp/missing-dir; rm -f "$PWD/foo"',
			'! cd /tmp/missing-dir && rm -f "$PWD/foo"',
			'if ! cd /tmp/missing-dir; then rm -f "$PWD/foo"; fi',
			'until cd /tmp/missing-dir; do rm -f "$PWD/foo"; done',
			'while ! cd /tmp/missing-dir; do rm -f "$PWD/foo"; done',
			'f() { :; }; cd /tmp/missing-dir; rm -f "$PWD/foo"',
			'{ cd /tmp/safe; } 2>/nonexistent; rm -f "$PWD/foo"',
		]) {
			expect(classes(command), command).toContain("destructive.fs");
		}
		expect(classify('! false && cd /tmp/safe && rm -f "$PWD/foo"')).toEqual([]);

		// #7(a): arithmetic parameter substitutions and dynamic expansions
		for (const command of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'export GIT_CONFIG_COUNT=0; expr="GIT_CONFIG_COUNT=1"; echo "$(( ${expr:-0} ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'export GIT_CONFIG_COUNT=0; echo "$(( ${x:-GIT_CONFIG_COUNT=1} ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'export GIT_CONFIG_COUNT=0; x=1; echo "$(( ${x:+GIT_CONFIG_COUNT=1} ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'export GIT_CONFIG_COUNT=0; expr="1"; echo "$(( ${expr#x} ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			"export GIT_CONFIG_COUNT=0; expr='/1,GIT_CONFIG_COUNT=1'; echo \"$(( 1 $expr ))\"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
			'export GIT_CONFIG_COUNT=0; echo "$(( $(echo GIT_CONFIG_COUNT=1) ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'export GIT_CONFIG_COUNT=0; echo "$(( ${a}${b} ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			'export GIT_CONFIG_COUNT=0; echo "$(( $1 ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			"export GIT_CONFIG_COUNT=0; echo \"$(( $'1' ))\"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		for (const command of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'export GIT_CONFIG_COUNT=0; unset expr; echo "$(( ${expr:-0} ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'export GIT_CONFIG_COUNT=0; x=1; echo "$(( ${x:-GIT_CONFIG_COUNT=1} ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'export GIT_CONFIG_COUNT=0; unset x; echo "$(( ${x:+GIT_CONFIG_COUNT=1} ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'export GIT_CONFIG_COUNT=0; s=abc; echo "$(( ${#s} + $? ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
		]) {
			expect(classify(command), command).toEqual([]);
		}

		// #7(b): unresolved option positions in mapfile/readarray and printf
		expect(classes("mapfile -c 1 \"$OPT\" 'git push --force origin main; :' arr <<< x")).toContain(
			"settings.authority",
		);
		expect(classes('X=/tmp/safe; printf "$OPT" X /home/me/data; rm -f "$X"')).toContain("destructive.fs");
		for (const command of [
			'X=/tmp/safe; printf "%s\\n" /home/me/data; rm -f "$X"',
			'X=/tmp/safe; printf -- "$OPT" /home/me/data; rm -f "$X"',
		]) {
			expect(classify(command), command).toEqual([]);
		}
	});

	it("Round 26: guards for-loop nameref/int, pre-dispatch redir failures, background & subshells, arith adj/sign/printf %n, and $'1'", () => {
		const repoCwd = process.cwd();
		const classify = (command: string, effectiveCwd = repoCwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: repoCwd,
				repoTier: "personal",
			});
		const classes = (command: string, effectiveCwd = repoCwd) =>
			classify(command, effectiveCwd).map((op) => op.class);

		// #7(a): for-loop empty condition preserves state, nameref triggers Pass 2, integer loop var runs arith mutations
		expect(classify('X=/tmp/safe; for i in 1 2; do :; done; rm -f "$X"')).toEqual([]);
		expect(classes('X=/tmp/safe; declare -n i=X; for i in /home/me/data; do rm -f "$X"; done')).toContain(
			"destructive.fs",
		);
		expect(
			classes(
				'export GIT_CONFIG_COUNT=0; declare -i i=0; for i in "GIT_CONFIG_COUNT=1"; do :; done; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			),
		).toContain("settings.authority");
		expect(
			classify(
				"export GIT_CONFIG_COUNT=0; declare -i i=0; for i in 1 2; do :; done; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
			),
		).toEqual([]);

		// #7(b): pre-dispatch redirection failures on assignment-only, builtins, and cd
		for (const command of [
			'X=/home/me/data; X=/tmp/safe </missing-input || rm -f "$X"',
			'X=/home/me/data; export X=/tmp/safe </missing-input || rm -f "$X"',
			'X=/home/me/data; declare X=/tmp/safe </missing-input || rm -f "$X"',
			'X=/home/me/data; unset X </missing-input || rm -f "$X"',
			'cd /tmp/safe </missing-input || rm -f "$PWD/foo"',
		]) {
			expect(classes(command), command).toContain("destructive.fs");
		}
		expect(classify('X=/home/me/data; X=/tmp/safe >/dev/null && rm -f "$X"')).toEqual([]);

		// #7(c): background & subshell isolation for simple, &&, multiline, and Tier 1 command inside background
		for (const command of [
			'cd /tmp/safe & rm -f "$PWD/foo"',
			'X=/home/me/data; true && X=/tmp/safe & rm -f "$X"',
			'X=/home/me/data\ntrue &&\nX=/tmp/safe &\nrm -f "$X"',
			"git push --force origin main &",
		]) {
			const expected = command.includes("git push") ? "git.publish" : "destructive.fs";
			expect(classes(command), command).toContain(expected);
		}
		expect(classify('X=/tmp/safe; true && X=/home/me/data & rm -f "$X"')).toEqual([]);
		expect(classify('X=/tmp/safe\nX=/home/me/data &\nrm -f "$X"')).toEqual([]);

		// #8(a,c) + CI $'1': adjoining arith expansions, sign-splitting vars, and quoted $'1'
		for (const command of [
			'export GIT_CONFIG_COUNT=0; echo "$(( a$((1)) ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			'export GIT_CONFIG_COUNT=0; echo "$(( a$[1] ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			'export GIT_CONFIG_COUNT=0; echo "$(( a$(echo 1) ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			'export GIT_CONFIG_COUNT=0; echo "$(( a`echo 1` ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			'export GIT_CONFIG_COUNT=0; echo "$(( a$? ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'export GIT_CONFIG_COUNT=0; op="+"; echo "$(( GIT_CONFIG_COUNT +${op} ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'export GIT_CONFIG_COUNT=0; op=1; echo "$(( GIT_CONFIG_COUNT +${op}+ ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			"export GIT_CONFIG_COUNT=0; echo \"$(( $'1' ))\"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			"export GIT_CONFIG_COUNT=0; echo \"$(( ${x:-$'1'} ))\"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		for (const command of [
			'export GIT_CONFIG_COUNT=0; op=-5; echo "$(( 1 + op ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
			'export GIT_CONFIG_COUNT=0; echo "$(( $((1)) + $? ))"; GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
		]) {
			expect(classify(command), command).toEqual([]);
		}

		// #8(b): printf %n and unresolved post--- formats
		for (const command of [
			"X=/tmp/safe; printf 'x%n' X; rm -f \"$X\"",
			"X=/tmp/safe; printf -- 'x%1$ln' X; rm -f \"$X\"",
			'X=/tmp/safe; printf -- "$FMT" X; rm -f "$X"',
			'X=/tmp/safe; printf -- $OPT /home/me/data; rm -f "$X"',
		]) {
			expect(classes(command), command).toContain("destructive.fs");
		}
		for (const command of [
			'X=/tmp/safe; printf -- "%%n\\n" X; rm -f "$X"',
			'X=/tmp/safe; printf -- "%s\\n" X; rm -f "$X"',
		]) {
			expect(classify(command), command).toEqual([]);
		}
	});

	it("Round 27: enforces loop fixed-point, arith operator splicing, nested subscripts, and -i builtins", () => {
		const repoCwd = process.cwd();
		const classify = (command: string, effectiveCwd = repoCwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: repoCwd,
				repoTier: "personal",
			});
		const classes = (command: string, effectiveCwd = repoCwd) =>
			classify(command, effectiveCwd).map((op) => op.class);
		const gitHookTail = "GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x";

		// Loop fixed-point: integer/nameref/positional/body-assigned/3-pass cd cascade
		for (const command of [
			`export GIT_CONFIG_COUNT=0; a=0; declare -i i; for i in 0 a; do a='GIT_CONFIG_COUNT=1'; done; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; a=0; for i in 0 a; do declare -i i; a='GIT_CONFIG_COUNT=1'; done; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; a=0; declare -i j; declare -n i=j; for i in 0 a; do a='GIT_CONFIG_COUNT=1'; done; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; declare -i i; for i; do :; done; ${gitHookTail}`,
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		expect(classes("a=0; declare -i i; for i in 0 a; do a='x[$(git push --force origin main)]'; done")).toContain(
			"git.publish",
		);
		expect(
			classes('d=.; e=.; for x in 1 2 3; do cd "$d"; d="$e"; e=/tmp/missing-dir; done; rm -f "$PWD/foo"'),
		).toContain("destructive.fs");
		for (const command of [
			`export GIT_CONFIG_COUNT=0; a=0; for i in 0 "$a"; do a='GIT_CONFIG_COUNT=1'; done; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; a=0; declare -i i; for i in 0 "$a"; do a='GIT_CONFIG_COUNT=1'; done; ${gitHookTail}`,
		]) {
			expect(classify(command), command).toEqual([]);
		}

		// Arithmetic operator splicing: ++/--/<<=/>>=, nested fallbacks, quoted +'+'
		for (const command of [
			`export GIT_CONFIG_COUNT=0; unset op; echo "$(( GIT_CONFIG_COUNT +\${op:-+} ))"; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; unset op; echo "$(( GIT_CONFIG_COUNT -\${op:--} ))"; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; unset op; echo "$(( GIT_CONFIG_COUNT \${op:-+}+ ))"; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; unset op; echo "$(( +\${op:-+} GIT_CONFIG_COUNT ))"; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; op=1; echo "$(( GIT_CONFIG_COUNT +\${op:++} ))"; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; echo $(( GIT_CONFIG_COUNT +'+' )); ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; unset op; echo "$(( GIT_CONFIG_COUNT +\${op:-'+'} ))"; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; unset a b; echo "$(( GIT_CONFIG_COUNT +\${a:-\${b:-+}} ))"; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; unset op; echo "$(( GIT_CONFIG_COUNT \${op:-<}<= 1 ))"; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; unset op; echo "$(( GIT_CONFIG_COUNT <\${op:-<=} 1 ))"; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; op="<"; echo "$(( GIT_CONFIG_COUNT $op<= 1 ))"; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; unset e; echo "$(( GIT_CONFIG_COUNT <\${e}<= 1 ))"; ${gitHookTail}`,
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		for (const command of [
			`export GIT_CONFIG_COUNT=0; unset op; echo "$(( 1+\${op:-0} ))"; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; unset op; echo "$(( 1+\${op:--1} ))"; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; unset op; echo "$(( \${op:-a}+1 ))"; ${gitHookTail}`,
		]) {
			expect(classify(command), command).toEqual([]);
		}

		// Nested subscripts, unclosed subscripts, -i builtins, := on -i, GIT_CONFIG_COUNT="+1"
		for (const command of [
			`export GIT_CONFIG_COUNT=0; printf -v 'a[b[GIT_CONFIG_COUNT=1]]' %s x; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; printf -v'a[b[GIT_CONFIG_COUNT=1]]' %s x; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; read 'a[b[GIT_CONFIG_COUNT=1]]' <<< x; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; unset 'a[b[GIT_CONFIG_COUNT=1]]'; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; declare 'a[b[GIT_CONFIG_COUNT=1]]'; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; declare -n r='a[b[GIT_CONFIG_COUNT=1]]'; echo "$r"; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; unset x; printf -v 'a[0+0\${x:+]}+(GIT_CONFIG_COUNT=1)]' %s x; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; printf -v 'a[unclosed' %s x; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; declare -i x; printf -v x %s 'GIT_CONFIG_COUNT=1'; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; declare -i x; read x <<< 'GIT_CONFIG_COUNT=1'; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; declare -i x; echo "\${x:=GIT_CONFIG_COUNT=1}"; ${gitHookTail}`,
			`GIT_CONFIG_COUNT="+1" ${gitHookTail}`,
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		for (const command of [
			`export GIT_CONFIG_COUNT=0; printf -v 'a[b[0]]' %s x; ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; declare -i x; echo "\${x:=1}"; ${gitHookTail}`,
		]) {
			expect(classify(command), command).toEqual([]);
		}
	});

	it("Round 28: enforces concrete for-items, printf -v/-i builtins without git tail, and quoted arith ops", () => {
		const repoCwd = process.cwd();
		const classify = (command: string, effectiveCwd = repoCwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: repoCwd,
				repoTier: "personal",
			});
		const classes = (command: string, effectiveCwd = repoCwd) =>
			classify(command, effectiveCwd).map((op) => op.class);
		const gitHookTail = "GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x";
		const forcePush = "x[$(git push --force origin main)]";
		const manyItems = Array.from({ length: 17 }, (_, i) => i).join(" ");

		// Concrete for-loop item binding, nameref deref, delayed propagation, positional, >16 limit
		expect(classes(`for a in 0 '${forcePush}'; do declare -i i; i=$a; done`)).toContain("git.publish");
		expect(classes(`declare -i i; for i in 0 '${forcePush}'; do :; done`)).toContain("git.publish");
		expect(classes(`declare -n r=a; for a in 0 '${forcePush}'; do declare -i i; i=$a; done`)).toContain(
			"git.publish",
		);
		expect(classes(`declare -n r=a; for a in 0 '${forcePush}'; do declare -i i; i=$r; done`)).toContain(
			"git.publish",
		);
		expect(classes(`b=0; for a in '${forcePush}' 0; do declare -i i; i=$b; b=$a; done`)).toContain("git.publish");
		expect(classes("declare -i i; for i; do :; done")).toContain("settings.authority");
		expect(classes(`for a in ${manyItems}; do :; done`)).toContain("settings.authority");
		for (const command of [
			`for a in '${forcePush}'; do :; done`,
			`export GIT_CONFIG_COUNT=0; for a in; do GIT_CONFIG_COUNT=1; done; ${gitHookTail}`,
		]) {
			expect(classify(command), command).toEqual([]);
		}

		// printf -v and -i value-assigning builtins (no trailing git)
		expect(classes(`declare -i x; printf -v x %s '${forcePush}'`)).toContain("git.publish");
		expect(classes(`declare -i x; printf -v x '${forcePush}'`)).toContain("git.publish");
		expect(classes("declare -i x; printf -v x %s%s 'x[$(git push' ' --force origin main)]'")).toContain(
			"git.publish",
		);
		for (const command of [
			"declare -i x; printf -v x %b 1",
			'declare -i x; printf -v "$U" %s 1',
			"declare -i x; read x <<< 1",
			"declare -i x; mapfile x <<< 1",
			"declare -i x; getopts a x",
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		for (const command of [
			"declare -i x; printf -v x %s 1",
			`export GIT_CONFIG_COUNT=0; declare -i x; printf -v x %s 1; ${gitHookTail}`,
		]) {
			expect(classify(command), command).toEqual([]);
		}

		// Quoted/escaped arithmetic operator splicing
		for (const command of [
			`export GIT_CONFIG_COUNT=0; echo $(( GIT_CONFIG_COUNT +'+' )); ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; echo $(( GIT_CONFIG_COUNT +"+" )); ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; echo $(( GIT_CONFIG_COUNT +\\+ )); ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; echo $(( GIT_CONFIG_COUNT +"=" 1 )); ${gitHookTail}`,
			`export GIT_CONFIG_COUNT=0; echo $(( GIT_CONFIG_COUNT +$'+' )); ${gitHookTail}`,
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		expect(classify(`export GIT_CONFIG_COUNT=0; echo $(( 1 + '2' )); ${gitHookTail}`)).toEqual([]);
	});

	it("Round 29: enforces 64-bit printf ints, exact for-loop exit bindings, and unknown non-numeric arithmetic", () => {
		const repoCwd = process.cwd();
		const classify = (command: string, effectiveCwd = repoCwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: repoCwd,
				repoTier: "personal",
			});
		const classes = (command: string, effectiveCwd = repoCwd) =>
			classify(command, effectiveCwd).map((op) => op.class);
		const forcePush = "x[$(git push --force origin main)]";

		// Part 1: printf -v numeric base/sign/range formatting
		for (const [target, arg] of [
			["a1", "01"],
			["a8", "010"],
			["a16", "0x10"],
			["a1", "+1"],
			["a0", "-0"],
			["a0", "''"],
		] as const) {
			const cmd = `${target}='${forcePush}'; declare -i i; printf -v i 'a%d' ${arg}`;
			expect(classes(cmd), cmd).toContain("git.publish");
		}
		for (const command of [
			"declare -i i; printf -v i 'a%d' 08",
			"declare -i i; printf -v i 'a%d' 999999999999999999999",
			"declare -i i; printf -v i 'a%u' -1",
			"declare -i i; printf -v i 'a%u' 18446744073709551616",
			"declare -i i; printf -v i 'a%d' \"'A\"",
			"declare -i i; printf -v i 'a%d' '1 '",
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}

		// Part 2: exact for-loop exit bindings, nameref, chaining, early exit, and unknown non-numeric arith
		for (const command of [
			`for a in '${forcePush}'; do :; done; declare -i i; i=$a`,
			`for a in 0 '${forcePush}'; do :; done; declare -i i; i=$a`,
			`for a in '${forcePush}'; do :; done; b=$a; declare -i i; i=$b`,
			`declare -n r=a; for r in '${forcePush}'; do :; done; declare -i i; i=$a`,
		]) {
			expect(classes(command), command).toContain("git.publish");
		}
		for (const command of [
			`for a in 0 '${forcePush}'; do if true; then break; fi; done; declare -i i; i=$a`,
			"for a in 0 1; do if true; then break; fi; a=x; done; declare -i i=$a",
			'for a in 0 1; do if true; then break; fi; done; let "$a"',
			"if true; then a=1; else a=foo; fi; declare -i i; i=$a",
			"declare -i a; echo $(( a ))",
			"for a in $U; do :; done; declare -i i; i=$a",
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		for (const command of [
			'for a in /tmp/safe1 /tmp/safe2; do if true; then break; fi; done; rm -f "$a"',
			'for a in /tmp/safe1 /tmp/safe2; do if true; then continue; fi; done; rm -f "$a"',
			'for a in /tmp/safe1 /tmp/safe2; do :; done </missing; rm -f "$a"',
		]) {
			expect(classes(command), command).toContain("destructive.fs");
		}
		for (const command of [
			"declare -i i; printf -v i '%d' 01",
			"declare -i i; printf -v i '%d' '+42'",
			"declare -i i; printf -v i '%d' 1; echo $(( i + 1 ))",
			`for a in '${forcePush}'; do :; done`,
			"for a in 0 1; do if true; then break; fi; echo $(( a + 1 )); done; echo $(( a + 1 ))",
			"declare -i x=0; echo $(( x + 1 ))",
			`for a in '${forcePush}' 0; do :; done; declare -i i; i=$a`,
		]) {
			expect(classify(command), command).toEqual([]);
		}
	});

	it("Round 30: enforces double-quoted variable-cardinality expansions and subscripted/unknown namerefs", () => {
		const repoCwd = process.cwd();
		const classify = (command: string, effectiveCwd = repoCwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: repoCwd,
				repoTier: "personal",
			});
		const classes = (command: string, effectiveCwd = repoCwd) =>
			classify(command, effectiveCwd).map((op) => op.class);
		const forcePush = "x[$(git push --force origin main)]";

		// Quoted variable-cardinality expansions force maySplit & disable exactFor
		for (const expr of [
			'"$@"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${@}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${@:1}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${arr[@]}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${arr[@]:1}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${!arr[@]}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${!prefix@}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${!var}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${U:-$@}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${U:+$@}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			"\"${U:-'$@'}\"",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${#:+$@}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${10:-$@}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${10:+$@}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${123:-${arr[@]}}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${!1}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${!10}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${!-$@}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${#-$@}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${u1:-${u2:-${u3:-${u4:-${u5:-x}}}}}"',
		]) {
			const loopCmd = `a='${forcePush}'; for x in ${expr}; do a=0; done; declare -i i; i=$a`;
			expect(classes(loopCmd), loopCmd).toContain("git.publish");
			const gitCmd = `git commit -m ${expr}`;
			expect(classes(gitCmd), gitCmd).toContain("settings.authority");
			const chmodCmd = `chmod ${expr}`;
			expect(classes(chmodCmd), chmodCmd).toContain("settings.authority");
		}
		for (const command of [
			`a='${forcePush}'; for x; do a=0; done; declare -i i; i=$a`,
			'readonly x=/home/me/data; for x in /tmp/safe; do :; done; rm -f "$x"',
			"declare -i i; for i; do :; done",
			"declare -i i; read -p $U i",
			'declare -i i; read -p "$@" i',
			'read -p $U x; rm -f "$x"',
		]) {
			expect(classes(command), command).toContain(
				command.includes("rm -f")
					? "destructive.fs"
					: command.includes(forcePush)
						? "git.publish"
						: "settings.authority",
			);
		}

		// Nameref to integer indexed/assoc array & chained/dynamic/unknown namerefs
		for (const command of [
			`declare -ia arr; declare -n r='arr[0]'; printf -v r %s '${forcePush}'`,
			`a1='${forcePush}'; declare -ia arr; declare -n r='arr[0]'; printf -v r 'a%d' 01`,
			`declare -iA arr; declare -n r='arr[k]'; printf -v r %s '${forcePush}'`,
			`declare -ia arr; declare -n r='arr[0]'; r='${forcePush}'`,
			`declare -ia arr; declare -n r='arr[0]'; declare -n s=r; printf -v s %s '${forcePush}'`,
			`declare -ia real; declare -n arr=real; declare -n r='arr[0]'; printf -v r %s '${forcePush}'`,
			`declare -a arr; declare -n r='arr[idx]'; idx='${forcePush}'; echo "$r"`,
			`declare -a arr; declare -n r='arr[idx]'; idx='${forcePush}'; echo $(( r = 1 ))`,
			`declare -ia arr; declare -n r='arr[0]'; unset r; arr[1]='${forcePush}'`,
			`declare -ia arr; declare -n r='arr[0]'; declare +i r; arr[1]='${forcePush}'`,
			`declare -ia arr; declare +i 'arr[0]'; arr[1]='${forcePush}'`,
			`declare -i x; declare -n r="$U"; printf -v r %s '${forcePush}'`,
		]) {
			expect(classes(command), command).toContain("git.publish");
		}
		for (const command of [
			"declare -ia arr; declare -n r='arr[0]'; read r <<< 1",
			"declare -ia arr; declare -n r='arr[0]'; mapfile r <<< 1",
			"declare -ia arr; declare -n r='arr[0]'; getopts a r",
			"declare -ia arr; declare -n r='arr[0]'; printf -v r %b 1",
			'declare -i x; declare -n r="$U"; printf -v r %s 1',
			'declare -ni r="$U"; printf -v r %s 1',
			'declare -nr r="$U"; rm -f "$x"',
			'declare -nx r="$U"; rm -f "$x"',
			"arr=/home/me/data; declare -n r='arr[1]'; for r in /tmp/safe; do :; done; rm -f \"$arr\"",
		]) {
			expect(classes(command), command).toContain(
				command.includes("rm -f") ? "destructive.fs" : "settings.authority",
			);
		}

		// Benign controls
		for (const command of [
			'for x in "$@"; do :; done',
			'for x in "$*"; do a=0; done; declare -i i; i=$a',
			"declare -a arr; declare -n r='arr[0]'; printf -v r %s hello",
			"declare -ia arr; declare -n r='arr[0]'; printf -v r %s 1",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'git commit -m "${#arr[@]}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'git commit -m "${#@}"',
			'git commit -m "$*"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'git commit -m "${arr[*]}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'git commit -m "${!arr[*]}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'git commit -m "${U:-\\$@}"',
			'git commit -m "$(echo hi)"',
			'git commit -m "$((1+2))"',
			'git commit -m "$1"',
			'git commit -m ""',
			'git commit -m "$x"',
		]) {
			expect(classify(command), command).toEqual([]);
		}
	});

	it("Round 31: fails closed on unparseable POSIX constructs, fixes param splitting, and preserves candidates", () => {
		const repoCwd = process.cwd();
		const classify = (command: string, effectiveCwd = repoCwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: repoCwd,
				repoTier: "personal",
			});
		const classes = (command: string, effectiveCwd = repoCwd) =>
			classify(command, effectiveCwd).map((op) => op.class);
		const forcePush = "x[$(git push --force origin main)]";
		const expectParseFailure = (command: string) => {
			const ops = classify(command);
			expect(
				ops.some((op) => op.class === "settings.authority" && /could not be (?:parsed|classified)/.test(op.reason)),
				command,
			).toBe(true);
		};

		// Parser-rejected POSIX constructs fail closed (no lexShellCommand fallback)
		for (const expr of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${ cmd; }"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${| cmd; }"',
			'"${U"',
		]) {
			expectParseFailure(`a='${forcePush}'; for x in ${expr}; do a=0; done; declare -i i; i=$a`);
			expectParseFailure(`git commit -m ${expr}`);
			expectParseFailure(`chmod ${expr}`);
		}
		for (const command of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'echo "${ git push --force origin main; }"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'echo "${| git push --force origin main; }"',
			`bash -c 'echo "\${ git push --force origin main; }"'`,
			`bash -c 'echo "\${| git push --force origin main; }"'`,
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'echo "$(echo "${ git push --force origin main; }")"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'echo "$(echo "${| git push --force origin main; }")"',
		]) {
			expectParseFailure(command);
		}

		// Direct unit tests for paramBodyMaySplitInDouble and expandPosixShellWord
		for (const body of [
			"10:-$@",
			"10:+$@",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			"123:-${arr[@]}",
			"!1",
			"!10",
			"!-$@",
			"!:-$@",
			"#-$@",
			"#?$@",
			"#:+$@",
		]) {
			expect(paramBodyMaySplitInDouble(body), body).toBe(true);
		}
		for (const body of ["10", "10:-safe", "#10", "#-", "#?", "#arr[@]", "!arr[*]", "!prefix*", "!", "#", "#:-safe"]) {
			expect(paramBodyMaySplitInDouble(body), body).toBe(false);
		}
		for (const word of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${10:-$@}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${10:+$@}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${123:-${arr[@]}}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${!1}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${!10}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${!-$@}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${#-$@}"',
		]) {
			const expanded = expandPosixShellWord({ kind: "arg", value: word, raw: word }, new Map(), {
				substituteUnresolved: true,
				collectParts: true,
			});
			expect(expanded.unresolved, word).toBe(true);
			expect(
				expanded.parts?.some((p) => p.split && p.unresolved),
				word,
			).toBe(true);
		}
		for (const word of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${10}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${10:-safe}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${#10}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${#-}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'"${!}"',
		]) {
			const expanded = expandPosixShellWord({ kind: "arg", value: word, raw: word }, new Map(), {
				substituteUnresolved: true,
				collectParts: true,
			});
			expect(
				expanded.parts?.every((p) => !p.split),
				word,
			).toBe(true);
		}

		// Candidate preservation across if, case, while, &&/||, $(( i = a )), indirect chain, and Case C
		for (const command of [
			`a='${forcePush}'; if true; then a=0; fi; declare -i i; i=$a`,
			`a=0; if true; then a='${forcePush}'; fi; declare -i i; i=$a`,
			`if true; then a='${forcePush}'; else a=0; fi; declare -i i; i=$a`,
			`a=0; case $x in foo) a='${forcePush}';; esac; declare -i i; i=$a`,
			`a='${forcePush}'; case $x in foo) a=0;; esac; declare -i i; i=$a`,
			`a=0; while cond; do a='${forcePush}'; done; declare -i i; i=$a`,
			`a='${forcePush}'; while cond; do a=0; done; declare -i i; i=$a`,
			`a=0; false || a='${forcePush}'; declare -i i; i=$a`,
			`a='${forcePush}'; false || a=0; declare -i i; i=$a`,
			`a=0; true && a='${forcePush}'; declare -i i; i=$a`,
			`a=0; if true; then a='${forcePush}'; fi; echo $(( i = a ))`,
			`a=0; if true; then a=b; fi; b='${forcePush}'; declare -i i; i=$a`,
			`a='${forcePush}'; if true; then a="$x"; fi; declare -i i; i=$a`,
			`for x in '${forcePush}' 0; do if true; then break; fi; done; declare -i i; i=$x`,
		]) {
			const c = classes(command);
			expect(c, command).toContain("git.publish");
			expect(c, command).toContain("settings.authority");
		}

		// Mid-body break soundness guards
		for (const command of [
			'a=0; for x in "$@"; do if true; then break; fi; a=1; done; declare -i i; i=$a',
			"a=0; if true; then a=1; break; else a=2; fi; declare -i i; i=$a",
			"a=0; case $x in foo) a=1; break;; esac; declare -i i; i=$a",
			"a=0; while cond; do if true; then break; fi; a=1; done; declare -i i; i=$a",
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}

		// Benign controls (Case B, Case D, non-splitting multi-digit/special expansions)
		for (const command of [
			'a=0; for x in "$@"; do a=1; done; i=$a',
			'a=0; for x in "$@"; do a=1; done; declare -i i; i=$a',
			"a=0; if true; then a=1; else a=2; fi; declare -i i; i=$a",
			"a=0; case $x in foo) a=1;; bar) a=2;; esac; declare -i i; i=$a",
			"a=0; while cond; do a=1; done; declare -i i; i=$a",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'git commit -m "${10}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'git commit -m "${10:-safe}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'git commit -m "${#10}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'git commit -m "${#-}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			'git commit -m "${!}"',
		]) {
			expect(classify(command), command).toEqual([]);
		}
	});

	it("Round 32: inspects expandable here-docs, fails closed on prepass/stdin gaps, and keeps quoted controls", () => {
		const repoCwd = process.cwd();
		const classify = (command: string, effectiveCwd = repoCwd) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: effectiveCwd,
				scopeCwd: repoCwd,
				repoTier: "personal",
			});
		const classes = (command: string, effectiveCwd = repoCwd) =>
			classify(command, effectiveCwd).map((op) => op.class);
		const forcePush = "x[$(git push --force origin main)]";

		// Ordinary command substitutions, quotes ignored per POSIX 2.7.4, nested bash -c, ((1)), duplicate delimiters
		for (const command of [
			"cat <<EOF\n$(git push --force origin main)\nEOF",
			"cat <<EOF\n`git push --force origin main`\nEOF",
			"cat <<EOF\n'$(git push --force origin main)'\nEOF",
			"cat <<EOF\n\" ' $(git push --force origin main) ' \"\nEOF",
			"cat <<EOF\n\\\\$(git push --force origin main)\nEOF",
			"((1)); cat <<EOF\n$(git push --force origin main)\nEOF",
			"((1 << 2)); cat <<EOF\n$(git push --force origin main)\nEOF",
			"cat <<EOF <<EOF\n$(echo hi)\nEOF\n$(git push --force origin main)\nEOF",
			"bash -c 'cat <<EOF\n$(git push --force origin main)\nEOF'",
		]) {
			expect(classes(command), command).toContain("git.publish");
		}

		// Bash 5.3 no-fork substitutions (top-level and nested bash -c)
		for (const command of [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal Bash 5.3 command substitution
			"cat <<EOF\n${ git push --force origin main; }\nEOF",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal Bash 5.3 command substitution
			"cat <<EOF\n${| git push --force origin main; }\nEOF",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal Bash 5.3 command substitution
			"bash -c 'cat <<EOF\n${ git push --force origin main; }\nEOF'",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal Bash 5.3 command substitution
			"bash -c 'cat <<EOF\n${| git push --force origin main; }\nEOF'",
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}

		// Legacy $[a], nameref $r, and positional/special-param slices inside expandable here-docs
		for (const command of [
			`a='${forcePush}'; cat <<EOF\n$[a]\nEOF`,
			`declare -n r='arr[a]'; a='${forcePush}'; cat <<EOF\n$r\nEOF`,
			`a='${forcePush}'; cat <<EOF\n\${@:a}\nEOF`,
			`a='${forcePush}'; cat <<EOF\n\${*:a}\nEOF`,
			`a='${forcePush}'; cat <<EOF\n\${1:a}\nEOF`,
		]) {
			const c = classes(command);
			expect(c, command).toContain("git.publish");
			expect(c, command).toContain("settings.authority");
		}

		// Prompt expansion ${x@P} / ${1@P} / ${@@P} / ${*@P} inside expandable here-docs
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
		for (const expr of ["${x@P}", "${1@P}", "${@@P}", "${*@P}"]) {
			expect(classes(`cat <<EOF\n${expr}\nEOF`), expr).toContain("settings.authority");
		}

		// Here-doc parameter assignment mutates walk state for subsequent commands
		// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
		expect(classes('X=/tmp/safe; cat <<EOF\n${X:=/home/me/data}\nEOF\nrm -f "$X"')).toContain("destructive.fs");

		// Unclosed expandable here-doc reports BOTH settings.authority and git.publish
		const unclosedClasses = classes("cat <<EOF\n$(git push --force origin main)");
		expect(unclosedClasses).toContain("settings.authority");
		expect(unclosedClasses).toContain("git.publish");

		// Prepass unresolved cases and stdin-fed shells
		for (const command of [
			"echo \\\nhi\ncat <<EOF\n# $(git push --force origin main)\nEOF",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal dynamic delimiter
			"cat <<${EOF}\n$(git push --force origin main)\n${EOF}",
			"((cat <<EOF); echo hi)",
			"bash <<'EOF'\ngit push --force origin main\nEOF",
			"sh -s",
			"echo 'git push --force origin main' | sh",
			"bash -v <<'EOF'\ngit push --force origin main\nEOF",
			"bash -s -- --version <<'EOF'\ngit push --force origin main\nEOF",
			"bash -O extglob <<'EOF'\ngit push --force origin main\nEOF",
			"bash +O extglob <<'EOF'\ngit push --force origin main\nEOF",
			"bash --rcfile /tmp/rc <<'EOF'\ngit push --force origin main\nEOF",
			"bash --rcfile=/tmp/rc <<'EOF'\ngit push --force origin main\nEOF",
			"bash --init-file /tmp/init <<'EOF'\ngit push --force origin main\nEOF",
			"bash --init-file=/tmp/init <<'EOF'\ngit push --force origin main\nEOF",
			"bash --debugger <<'EOF'\ngit push --force origin main\nEOF",
			"bash -eO extglob <<'EOF'\ngit push --force origin main\nEOF",
			"bash -Oe extglob <<'EOF'\ngit push --force origin main\nEOF",
			"bash -OO extglob globstar <<'EOF'\ngit push --force origin main\nEOF",
			"bash -Os extglob <<'EOF'\ngit push --force origin main\nEOF",
			"bash -C <<'EOF'\ngit push --force origin main\nEOF",
			"bash -es --version <<'EOF'\ngit push --force origin main\nEOF",
			"bash --rcfile --version <<'EOF'\ngit push --force origin main\nEOF",
			"bash --rcfile /tmp/rc --version <<'EOF'\ngit push --force origin main\nEOF",
			"bash - <<'EOF'\ngit push --force origin main\nEOF",
			"bash -cs <<'EOF'\ngit push --force origin main\nEOF",
			"echo 'git push --force origin main' | bash -O extglob",
			"echo 'git push --force origin main' | bash +O extglob",
			"echo 'git push --force origin main' | bash --rcfile /tmp/rc",
			"echo 'git push --force origin main' | bash --init-file=/tmp/init",
			"nice bash -O extglob <<'EOF'\ngit push --force origin main\nEOF",
			"nice bash --rcfile /tmp/rc <<'EOF'\ngit push --force origin main\nEOF",
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}

		// Inline -c combined with -O, -Oc, -cO, and --rcfile
		for (const command of [
			"bash -c -O extglob 'git push --force origin main'",
			"bash -Oc extglob 'git push --force origin main'",
			"bash -cO extglob 'git push --force origin main'",
			"bash --rcfile /tmp/rc -c 'git push --force origin main'",
		]) {
			expect(classes(command), command).toContain("git.publish");
		}

		// Direct classifyPosixShellInvocation unit assertions
		const mode = (...argv: string[]) => classifyPosixShellInvocation(argv.map((value) => ({ value })));
		expect(mode("bash", "--", "--version")).toEqual({ kind: "file", shell: "bash", fileIndex: 2, unresolved: false });
		expect(mode("bash", "--version")).toEqual({ kind: "query", shell: "bash" });
		expect(mode("bash", "--help")).toEqual({ kind: "query", shell: "bash" });
		expect(mode("bash", "--rcfile", "--version")).toEqual({ kind: "stdin", shell: "bash", unresolved: false });
		expect(mode("bash", "--rcfile=/tmp/rc", "--version")).toEqual({
			kind: "stdin",
			shell: "bash",
			unresolved: false,
		});
		expect(mode("bash", "--init-file", "/tmp/i", "--version")).toEqual({
			kind: "stdin",
			shell: "bash",
			unresolved: false,
		});
		expect(mode("bash", "-O", "extglob")).toEqual({ kind: "stdin", shell: "bash", unresolved: false });
		expect(mode("bash", "+O", "extglob")).toEqual({ kind: "stdin", shell: "bash", unresolved: false });
		expect(mode("bash", "-Oe", "extglob")).toEqual({ kind: "stdin", shell: "bash", unresolved: false });
		expect(mode("bash", "-eO", "extglob")).toEqual({ kind: "stdin", shell: "bash", unresolved: false });
		expect(mode("bash", "-OO", "a", "b")).toEqual({ kind: "stdin", shell: "bash", unresolved: false });
		expect(mode("bash", "-es", "--version")).toEqual({ kind: "stdin", shell: "bash", unresolved: false });
		expect(mode("bash", "-C")).toEqual({ kind: "stdin", shell: "bash", unresolved: false });
		expect(mode("bash", "-")).toEqual({ kind: "stdin", shell: "bash", unresolved: false });
		expect(mode("bash", "-cs")).toEqual({
			kind: "inline",
			shell: "bash",
			scriptIndex: undefined,
			script: "",
			unresolved: false,
			readsStdin: true,
		});
		expect(mode("bash", "-c", "-O", "extglob", "echo hi")).toEqual({
			kind: "inline",
			shell: "bash",
			scriptIndex: 4,
			script: "echo hi",
			unresolved: false,
		});
		expect(mode("bash", "-Oc", "extglob", "echo hi")).toEqual({
			kind: "inline",
			shell: "bash",
			scriptIndex: 3,
			script: "echo hi",
			unresolved: false,
		});
		expect(mode("bash", "-cO", "extglob", "echo hi")).toEqual({
			kind: "inline",
			shell: "bash",
			scriptIndex: 3,
			script: "echo hi",
			unresolved: false,
		});
		expect(mode("sh", "-oc", "allexport", "echo hi")).toEqual({
			kind: "inline",
			shell: "sh",
			scriptIndex: 3,
			script: "echo hi",
			unresolved: false,
			allexport: true,
		});
		expect(mode("fish", "--version")).toEqual({ kind: "query", shell: "fish" });
		expect(mode("fish", "-")).toEqual({ kind: "stdin", shell: "fish", unresolved: false });
		expect(mode("fish", "-c", "echo hi")).toEqual({
			kind: "inline",
			shell: "fish",
			scriptIndex: 2,
			script: "echo hi",
			unresolved: false,
		});
		expect(mode("fish", "--command=echo hi")).toEqual({
			kind: "inline",
			shell: "fish",
			scriptIndex: 1,
			script: "echo hi",
			unresolved: false,
		});

		// Quoted-delimiter and benign controls
		for (const command of [
			"cat <<'EOF'\n$(git push --force origin main)\nEOF",
			"echo 'git push --force origin main' | cat",
			'cat <<"EOF"\n$(git push --force origin main)\nEOF',
			"cat <<\\EOF\n$(git push --force origin main)\nEOF",
			"cat <<-'EOF'\n\t$(git push --force origin main)\n\tEOF",
			"cat <<EOF\n$(echo hi)\nEOF",
			"cat <<EOF\n\\$(git push --force origin main)\nEOF",
			"cat <<EOF\n\\`git push --force origin main\\`\nEOF",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal POSIX parameter expansion
			"cat <<EOF\n$((1+2))\n$HOME\n${USER:-guest}\nEOF",
			"git commit -m \"$(cat <<'EOF'\nfeat: safe message\nEOF\n)\"",
			"bash --version",
			"bash --help",
			"nice bash --version",
		]) {
			expect(classify(command), command).toEqual([]);
		}
	});

	it("Round 34 #7: classifies stdin device paths (with and without --) as stdin and keeps ordinary files separate", () => {
		const repoCwd = process.cwd();
		const classify = (command: string) =>
			classifyTier1BoundaryOperations({
				toolName: "bash",
				args: { command },
				cwd: repoCwd,
				scopeCwd: repoCwd,
				repoTier: "personal",
			});
		const classes = (command: string) => classify(command).map((op) => op.class);
		const mode = (...argv: string[]) => classifyPosixShellInvocation(argv.map((value) => ({ value })));

		for (const path of [
			"/dev/stdin",
			"/dev/./stdin",
			"/dev//./stdin",
			"/dev/fd/0",
			"/dev//fd/0",
			"/dev/fd/../root/dev/stdin",
			"/dev/./fd/../root/dev/stdin",
			"/dev/fd/../../1234/root/scripts/run.sh",
			"/dev/fd/..",
			"/proc/self/fd/0",
			"/proc/self/fd/../fd/0",
			"/proc/thread-self/fd/0",
			"/proc/thread-self/../../fd/0",
			"/proc/thread-self/../../../self/fd/0",
			"/proc/thread-self/../../../etc/passwd",
			"/proc/thread-self/root/proc/self/fd/0",
			"/proc/thread-self/root/proc/thread-self/../../fd/0",
			"/proc/1234/task/5678/root/scripts/run.sh",
			"/proc/self/root/dev/stdin",
			"/proc/thread-self/root/dev/stdin",
			"/proc/self/root/proc/self/root/dev/stdin",
			"/proc/self/root/../dev/stdin",
			"/proc/1234/fd/0",
			"/proc/1234/root/scripts/run.sh",
			"/proc/self/cmdline",
			"/proc/self/environ",
		]) {
			expect(mode("bash", path), path).toEqual({ kind: "stdin", shell: "bash", unresolved: false });
			expect(mode("bash", "--", path), `-- ${path}`).toEqual({ kind: "stdin", shell: "bash", unresolved: false });
			expect(mode("fish", "--", path), `fish -- ${path}`).toEqual({
				kind: "stdin",
				shell: "fish",
				unresolved: false,
			});
		}
		for (const path of [
			"scripts/run.sh",
			"/tmp/script.sh",
			"/dev/fd/../root/scripts/run.sh",
			"/dev/stdin/../null",
			"/proc/thread-self/../../../../etc/passwd",
			"/proc/thread-self/root/scripts/run.sh",
			"/proc/thread-self/../../root/scripts/run.sh",
		]) {
			expect(mode("bash", "--", path), path).toEqual({
				kind: "file",
				shell: "bash",
				fileIndex: 2,
				unresolved: false,
			});
		}
		expect(
			classifyPosixShellInvocation([{ value: "bash" }, { value: "--" }, { value: "$f", unresolved: true }]),
		).toEqual({ kind: "file", shell: "bash", fileIndex: 2, unresolved: true });

		for (const command of [
			"bash /dev/stdin <<'EOF'\ngit push --force origin main\nEOF",
			"bash -- /dev/stdin <<'EOF'\ngit push --force origin main\nEOF",
			"bash -- /dev//./stdin <<'EOF'\ngit push --force origin main\nEOF",
			"bash -- /dev/fd/0 <<'EOF'\ngit push --force origin main\nEOF",
			"bash -- /dev/fd/../root/dev/stdin <<'EOF'\ngit push --force origin main\nEOF",
			"bash -- /proc/self/fd/0 <<'EOF'\ngit push --force origin main\nEOF",
			"bash -- /proc/self/root/dev/stdin <<'EOF'\ngit push --force origin main\nEOF",
			"echo 'git push --force origin main' | bash -- /dev/stdin",
			"echo 'git push --force origin main' | bash /dev/fd/0",
			"echo 'git push --force origin main' | bash -- /dev/fd/../root/dev/stdin",
			"echo 'git push --force origin main' | bash -- /proc/self/fd/0",
			"echo 'git push --force origin main' | bash -- /proc/thread-self/../../fd/0",
			"bash -- /proc/thread-self/../../fd/0 <<'EOF'\ngit push --force origin main\nEOF",
		]) {
			expect(classes(command), command).toContain("settings.authority");
		}
		expect(classify("bash -- scripts/run.sh")).toEqual([]);
	});
});

it("separates shell option uncertainty from expansion argument counts", () => {
	const arg = (raw: string) => ({ value: raw, ...tokenPosixExpansion({ kind: "arg", value: raw, raw }) });
	const mode = (...argv: string[]) => classifyPosixShellInvocation(argv.map(arg));
	for (const raw of [
		"$e",
		'"$@"',
		`"\${arr[@]}"`,
		`"\${!prefix@}"`,
		`"\${!arr[@]}"`,
		`"\${!ref}"`,
		`"\${e:-$@}"`,
		"*",
		"{a,b}",
	]) {
		expect(arg(raw).wordCountUncertain, raw).toBe(true);
		expect(mode("bash", "-c", "--", raw, "payload"), raw).toMatchObject({
			kind: "inline",
			scriptIndex: 3,
			wordCountUncertain: true,
			scriptIndexEnd: 4,
		});
		expect(mode("bash", "-c", "-", raw, "payload"), raw).toMatchObject({
			kind: "inline",
			scriptIndex: 3,
			scriptIndexEnd: 4,
		});
	}
	for (const raw of [
		'"$e"',
		`"\${!}"`,
		`"\${!prefix*}"`,
		`"\${!arr[*]}"`,
		`"\${e:-"hi"}"`,
		'"$(echo "hi")"',
		`"\${#arr[@]}"`,
		"$'literal'",
		"<(echo hi)",
	]) {
		expect(arg(raw).wordCountUncertain, raw).toBe(false);
		const result = mode("bash", "-c", "--", raw, "payload");
		expect(result, raw).toMatchObject({ kind: "inline", scriptIndex: 3 });
		expect(result, raw).not.toHaveProperty("wordCountUncertain");
		expect(result, raw).not.toHaveProperty("optionsOpen");
	}
	expect(mode("bash", "-c", "--", "$a", '"$b"', "payload")).toMatchObject({ scriptIndexEnd: 4 });
	expect(mode("bash", "-c", "--", "$a", "$b", "payload")).toMatchObject({ scriptIndexEnd: 5 });
	expect(mode("bash", "-c", "-o", "$e", "payload")).toMatchObject({ optionsOpen: true });
	for (const argv of [
		["bash", "-c", '"$e"'],
		["fish", "-c", '"$e"'],
		["bash", "--", '"$f"'],
		["fish", "--", '"$f"'],
	]) {
		expect(mode(...argv)).not.toHaveProperty("optionsOpen");
	}
	for (const raw of ["'-{a\\\n..e..2}'", "$'-{a\\\n..e..2}'", `"\${e:-$(echo "hi")}"`]) {
		expect(arg(raw).wordCountUncertain, raw).toBe(false);
	}
});
