import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
