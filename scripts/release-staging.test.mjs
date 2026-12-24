import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	collectChangedPaths,
	computeReleaseAllowlist,
	decisiveRun,
	mainCiGateDecision,
	matchesReleaseCandidateSubject,
	parsePorcelainPath,
	partitionReleaseChanges,
	pickWorkflowConclusion,
	prepareAdoptedChangelog,
	stripEmptyUnreleasedSection,
} from "./release-staging.mjs";
import { evaluateRules, evaluateTagRules, releaseNotes } from "./release-steward-rules.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

test("unstaged porcelain keeps the leading space so the path is not sliced", () => {
	assert.equal(parsePorcelainPath(" M package-lock.json"), "package-lock.json");
	assert.equal(parsePorcelainPath(" M packages/agent/CHANGELOG.md"), "packages/agent/CHANGELOG.md");
});

test("staged porcelain still parses the path after the XY prefix", () => {
	assert.equal(parsePorcelainPath("M  package-lock.json"), "package-lock.json");
	assert.equal(parsePorcelainPath("A  packages/agent/package.json"), "packages/agent/package.json");
});

test("collectChangedPaths does not trim the porcelain prefix", () => {
	const paths = collectChangedPaths(" M package-lock.json\n M packages/agent/CHANGELOG.md\n");
	assert.deepEqual(paths, ["package-lock.json", "packages/agent/CHANGELOG.md"]);
});

test("lockstep workspace package files are on the release allowlist", () => {
	const allowlist = computeReleaseAllowlist(repoRoot);
	const expected = [
		"package-lock.json",
		"packages/ai/CHANGELOG.md",
		"packages/coding-agent/examples/extensions/custom-provider-anthropic/package-lock.json",
		"packages/coding-agent/examples/extensions/custom-provider-anthropic/package.json",
		"packages/coding-agent/examples/extensions/custom-provider-gitlab-duo/package.json",
		"packages/coding-agent/examples/extensions/sandbox/package-lock.json",
		"packages/coding-agent/examples/extensions/sandbox/package.json",
		"packages/coding-agent/examples/extensions/with-deps/package-lock.json",
		"packages/coding-agent/examples/extensions/with-deps/package.json",
	];
	for (const path of expected) assert.ok(allowlist.has(path), path);
	for (const path of allowlist) {
		assert.equal(path.includes("\\"), false, path);
	}
});

test("release provenance delegates metadata paths to the release-staging owner", () => {
	const workflow = readFileSync(join(repoRoot, ".github", "workflows", "build-binaries.yml"), "utf8");
	assert.match(workflow, /node scripts\/release-ci-proof\.mjs "\$release_sha" "\$GITHUB_REPOSITORY"/);
	assert.match(workflow, /verify-release-metadata-diff\.mjs "\$parent" "\$release_sha"/);
	assert.doesNotMatch(workflow, /mapfile -d '' changed_paths/);

	const releasePaths = [
		"package-lock.json",
		"packages/ai/CHANGELOG.md",
		"packages/ai/package.json",
		"packages/coding-agent/CHANGELOG.md",
		"packages/coding-agent/examples/extensions/custom-provider-anthropic/package-lock.json",
		"packages/coding-agent/examples/extensions/custom-provider-anthropic/package.json",
		"packages/coding-agent/examples/extensions/custom-provider-gitlab-duo/package.json",
		"packages/coding-agent/examples/extensions/sandbox/package-lock.json",
		"packages/coding-agent/examples/extensions/sandbox/package.json",
		"packages/coding-agent/examples/extensions/with-deps/package-lock.json",
		"packages/coding-agent/examples/extensions/with-deps/package.json",
		"packages/coding-agent/package.json",
		"packages/tui/CHANGELOG.md",
		"packages/tui/package.json",
	];
	const releaseStatus = releasePaths.map((path) => ` M ${path}`).join("\n");
	assert.deepEqual(partitionReleaseChanges(releaseStatus, repoRoot).unexpected, []);
	assert.deepEqual(partitionReleaseChanges(`${releaseStatus}\n M install.ps1`, repoRoot).unexpected, ["install.ps1"]);
});

test("partitionReleaseChanges accepts a typical unstaged version-bump tree", () => {
	const status = [
		" M package-lock.json",
		" M packages/ai/CHANGELOG.md",
		" M packages/ai/package.json",
		" M packages/coding-agent/examples/extensions/sandbox/package.json",
	].join("\n");
	const { allowed, unexpected } = partitionReleaseChanges(status, repoRoot);
	assert.equal(unexpected.length, 0);
	assert.equal(allowed.length, 4);
});

test("pickWorkflowConclusion prefers success over a cancelled run on the same SHA", () => {
	const sha = "abc";
	assert.deepEqual(
		pickWorkflowConclusion(
			[
				{ headSha: sha, status: "completed", conclusion: "cancelled" },
				{ headSha: sha, status: "completed", conclusion: "success" },
			],
			sha,
		),
		{ state: "completed", conclusion: "success" },
	);
	assert.deepEqual(
		pickWorkflowConclusion([{ headSha: sha, status: "in_progress", conclusion: null }], sha),
		{ state: "pending", status: "in_progress" },
	);
});

test("an older success or a cancelled duplicate never hides the newest concluded run", () => {
	const sha = "abc";
	const run = (conclusion) => ({ headSha: sha, status: "completed", conclusion });
	assert.deepEqual(mainCiGateDecision([run("cancelled"), run("failure"), run("success")], sha), {
		verdict: "red",
		conclusion: "failure",
	});
	// A retry on the same commit replaces the failure before it.
	assert.deepEqual(mainCiGateDecision([run("success"), run("failure")], sha), { verdict: "green" });
	assert.equal(decisiveRun([run("cancelled")]).conclusion, "cancelled");
	assert.equal(decisiveRun([]), undefined);
});

test("release candidate subjects include an explicit repair without matching unrelated commits", () => {
	assert.equal(matchesReleaseCandidateSubject("Release v0.93.6", "0.93.6"), true);
	assert.equal(matchesReleaseCandidateSubject("Repair release v0.93.6", "0.93.6"), true);
	assert.equal(matchesReleaseCandidateSubject("Add [Unreleased] section for next cycle", "0.93.6"), false);
	assert.equal(matchesReleaseCandidateSubject("Repair release v0.93.7", "0.93.6"), false);
});

test("release repair removes only an empty next-cycle section", () => {
	assert.equal(
		stripEmptyUnreleasedSection("## [Unreleased]\n\n## [0.93.6] - 2026-08-18\n\n### Fixed\n"),
		"## [0.93.6] - 2026-08-18\n\n### Fixed\n",
	);
	assert.equal(
		stripEmptyUnreleasedSection("# Changelog\n\n## [Unreleased]\n\n## [0.93.6] - 2026-08-18\n"),
		"# Changelog\n\n## [0.93.6] - 2026-08-18\n",
	);
	assert.throws(
		() => stripEmptyUnreleasedSection("## [Unreleased]\n\n### Fixed\n\n- New work.\n\n## [0.93.6]\n"),
		/contains release notes/,
	);
	assert.throws(() => stripEmptyUnreleasedSection("## [0.93.6]\n"), /has no \"## \[Unreleased\]\" section/);
	assert.throws(
		() => stripEmptyUnreleasedSection("## [0.93.6]\n\n## [Unreleased]\n\n## [0.93.5]\n"),
		/first version section/,
	);
});

test("the release gate needs a green main CI run on the exact commit", () => {
	const sha = "abc";
	assert.deepEqual(mainCiGateDecision([{ headSha: sha, status: "completed", conclusion: "success" }], sha), {
		verdict: "green",
	});
	// A cancelled duplicate does not hide the run that succeeded.
	assert.deepEqual(
		mainCiGateDecision(
			[
				{ headSha: sha, status: "completed", conclusion: "cancelled" },
				{ headSha: sha, status: "completed", conclusion: "success" },
			],
			sha,
		),
		{ verdict: "green" },
	);
	assert.deepEqual(mainCiGateDecision([{ headSha: sha, status: "in_progress", conclusion: "" }], sha), {
		verdict: "wait",
		status: "in_progress",
	});
	assert.deepEqual(mainCiGateDecision([{ headSha: sha, status: "completed", conclusion: "failure" }], sha), {
		verdict: "red",
		conclusion: "failure",
	});
	assert.deepEqual(mainCiGateDecision([{ headSha: sha, status: "completed", conclusion: "cancelled" }], sha), {
		verdict: "red",
		conclusion: "cancelled",
	});
	// Another commit's green run proves nothing about this one.
	assert.deepEqual(mainCiGateDecision([{ headSha: "other", status: "completed", conclusion: "success" }], sha), {
		verdict: "missing",
	});
});

test("prepareAdoptedChangelog folds next-cycle notes into the prepared version without altering older sections", () => {
	const changelog = [
		"# Changelog",
		"",
		"## [Unreleased]",
		"",
		"### Fixed",
		"",
		"- Post-prepare gate fix.",
		"",
		"## [0.93.6] - 2026-08-18",
		"",
		"### Fixed",
		"",
		"- Initial candidate fix.",
		"",
		"## [0.93.5] - 2026-08-10",
		"",
		"### Added",
		"",
		"- Prior release note.",
		"",
	].join("\n");
	assert.equal(
		prepareAdoptedChangelog(changelog, "0.93.6"),
		[
			"# Changelog",
			"",
			"## [0.93.6] - 2026-08-18",
			"",
			"### Fixed",
			"",
			"- Initial candidate fix.",
			"",
			"- Post-prepare gate fix.",
			"",
			"## [0.93.5] - 2026-08-10",
			"",
			"### Added",
			"",
			"- Prior release note.",
			"",
		].join("\n"),
	);
});


test("release notes require a real entry in the target section across all packages", () => {
	const changelog = (pkg, body) => ({
		path: `packages/${pkg}/CHANGELOG.md`,
		content: `## [Unreleased]\n\n## [1.2.3] - 2026-01-01\r\n${body}\r\n## [1.2.2]\n### Fixed\n- Old fix.\n`,
	});
	const empty = changelog("coding-agent", " \n");
	for (const body of [
		"", " ", "x", "### Fixed\n- x", "### Fixed", "### Added\n- ", "### Changed\n<!-- Placeholder -->",
		"### Fixed\n- TBD.", "### Changed\nTODO", "### Added\n- Placeholder", "### Fixed\n- No changes yet.",
	]) {
		assert.throws(() => releaseNotes([empty, changelog("ai", body)], "1.2.3"), /No changelog entries/);
	}
	const ai = changelog("ai", "### Fixed\n- Provider fix.");
	const tui = changelog("tui", "### Changed\n- Shorter prompts.");
	assert.throws(() => releaseNotes([ai], "Unreleased"), /No changelog entries/);
	assert.throws(() => releaseNotes([
		{ ...ai, content: "## [Unreleased]\n### Fixed\n- Ready." },
		{ ...tui, content: "## [1.2.3]" },
	], "Unreleased"), /has no .*Unreleased/);
	assert.equal(releaseNotes([ai, empty], "1.2.3"), "### Fixed\n- Provider fix.");
	assert.equal(releaseNotes([ai, empty, tui], "1.2.3"),
		"## ai\n\n### Fixed\n- Provider fix.\n\n## tui\n\n### Changed\n- Shorter prompts.");
});

test("preparation, promotion and publication validate the actual release notes before writing", () => {
	const release = readFileSync(join(repoRoot, "scripts", "release.mjs"), "utf8");
	const workflow = readFileSync(join(repoRoot, ".github", "workflows", "build-binaries.yml"), "utf8");
	assert.match(release, /releaseNotesAt\(preflightSha, "Unreleased"\);[\s\S]+?bumpOrSetVersion\(RELEASE_TARGET\)/);
	assert.match(release, /releaseNotesAt\(releaseSha, version\);[\s\S]+?requireGreenMainCi\(baseSha\);[\s\S]+?ensureTagPushed\(tag\);/);
	assert.match(workflow, /node scripts\/release-readiness\.mjs "\$\{RELEASE_TAG\}"[\s\S]+?gh release create/);
});

test("release readiness rejects holds in the worktree, the tagged commit, or newer main", (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-release-readiness-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
	// Isolate the fixture from any parent worktree, index, signing config or hooks.
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
	env.GIT_CONFIG_NOSYSTEM = "1";
	env.GIT_CONFIG_GLOBAL = join(cwd, "empty.gitconfig");
	const options = { cwd, env, encoding: "utf8", stdio: "pipe" };
	const git = (...args) => execFileSync("git", args, options);
	const readiness = (tag) =>
		spawnSync(process.execPath, [join(repoRoot, "scripts", "release-readiness.mjs"), tag], options);
	const expectHeld = (tag, source) => {
		const result = readiness(tag);
		assert.equal(result.status, 1, source);
		assert.match(result.stderr, /Release held by RELEASE_BLOCKERS\.md\./, source);
		assert.equal(result.stdout, "", source);
	};

	git("init", "--quiet");
	git("config", "user.name", "Release Fixture");
	git("config", "user.email", "fixture@example.invalid");
	mkdirSync(join(cwd, "packages", "ai"), { recursive: true });
	writeFileSync(
		join(cwd, "packages", "ai", "CHANGELOG.md"),
		"## [1.2.4]\n### Fixed\n- Another fix.\n\n## [1.2.3]\n### Fixed\n- Provider fix.\n",
	);
	git("add", "packages");
	git("commit", "-qm", "Clean release candidate");
	git("tag", "v1.2.3");
	git("update-ref", "refs/remotes/origin/main", "HEAD");
	const open = readiness("v1.2.3");
	assert.equal(open.status, 0, open.stderr);
	assert.equal(open.stdout.trim(), "### Fixed\n- Provider fix.");

	const hold = join(cwd, "RELEASE_BLOCKERS.md");
	writeFileSync(hold, "Unresolved issue.\n");
	expectHeld("v1.2.3", "worktree only");
	// A local hold is decisive before any external commands. Keep gh and CI credentials out of this process.
	const expectStewardHold = (tag, reason) => {
		const result = spawnSync(process.execPath, [join(repoRoot, "scripts", "release-steward.mjs"), "tag", tag], {
			cwd,
			encoding: "utf8",
			env: { PATH: cwd, SystemRoot: process.env.SystemRoot, GITHUB_REPOSITORY: "owner/fixture" },
		});
		assert.equal(result.status, 1, result.stderr);
		assert.deepEqual(JSON.parse(result.stdout), { tag, valid: false, reasons: [reason] });
		assert.match(result.stderr, /release_open \| fail/);
		assert.doesNotMatch(result.stderr, /changelog_section/);
	};
	expectStewardHold("v1.2.3", "RELEASE_BLOCKERS.md lists unresolved items");

	git("add", "RELEASE_BLOCKERS.md");
	git("commit", "-qm", "Hold release");
	git("tag", "v1.2.4");
	rmSync(hold);
	expectHeld("v1.2.4", "tagged hold deleted locally");
	expectStewardHold("v9.9.9", "the release hold could not be checked");

	git("update-ref", "refs/remotes/origin/main", "HEAD");
	git("checkout", "-q", "--detach", "v1.2.3");
	assert.equal(git("status", "--porcelain"), "");
	expectHeld("v1.2.3", "newer origin/main only");
});

test("the steward keeps a release on hold even when its other checks are green", () => {
	const facts = {
		ref: "refs/heads/main", mainTip: "a", sha: "a", inputMode: "live", activeRuns: [],
		tipCi: { status: "completed", conclusion: "success" }, entries: { total: 1 },
		tipSubject: "Fix worker receipts", preparedUntagged: false,
	};
	assert.equal(evaluateRules({ ...facts, held: false }).release, true);
	assert.equal(evaluateRules({ ...facts, held: true }).wouldRelease, false);
	assert.equal(evaluateRules(facts).release, false);
});

test("tag validation distinguishes an unreadable hold from missing release notes", () => {
	const facts = {
		tag: "v1.2.3", packageVersion: "1.2.3", subjectMatches: true,
		onMain: true, section: "### Fixed\n- Provider fix.", alreadyReleased: false,
	};
	assert.equal(evaluateTagRules({ ...facts, held: false }).valid, true);
	assert.match(evaluateTagRules({ ...facts, tag: "invalid" }).reasons[0], /not a vX.Y.Z release tag/);
	assert.deepEqual(evaluateTagRules(facts).reasons, ["the release hold could not be checked"]);
	const missing = evaluateTagRules({ ...facts, held: false, section: undefined });
	assert.equal(missing.valid, false);
	assert.match(missing.reasons.join("\n"), /no readable notes/);
});
