import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Git porcelain and allowlist keys are POSIX paths on every host. */
function posixJoin(...parts) {
	return parts
		.filter((part) => part.length > 0)
		.join("/")
		.replace(/\\/g, "/");
}

/**
 * Git porcelain is a fixed 3-character prefix (`XY `). X or Y may themselves be
 * a space (unstaged-only is ` M path`). Never trim the line before slicing.
 */
export function parsePorcelainPath(line) {
	if (line.length < 4) return "";
	const path = line.slice(3);
	const arrowIndex = path.indexOf(" -> ");
	const finalPath = arrowIndex === -1 ? path : path.slice(arrowIndex + 4);
	return finalPath.replace(/^"/, "").replace(/"$/, "");
}

export function collectChangedPaths(statusOutput) {
	return (statusOutput || "")
		.split(/\r?\n/)
		.filter((line) => line.length >= 4)
		.map(parsePorcelainPath)
		.filter(Boolean);
}

function packageSubdirectories(repoRoot, parent) {
	const path = join(repoRoot, parent);
	if (!existsSync(path)) return [];
	return readdirSync(path, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => posixJoin(parent, entry.name));
}

export function getChangelogs(repoRoot = ".") {
	return packageSubdirectories(repoRoot, "packages")
		.map((dir) => posixJoin(dir, "CHANGELOG.md"))
		.filter((path) => existsSync(join(repoRoot, path)))
		.sort();
}

function workspacePackageRelDirs(repoRoot) {
	const rootPkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8"));
	const dirs = [];
	for (const pattern of rootPkg.workspaces ?? []) {
		if (pattern.endsWith("/*")) {
			dirs.push(...packageSubdirectories(repoRoot, pattern.slice(0, -2)));
			continue;
		}
		if (existsSync(join(repoRoot, pattern))) dirs.push(pattern);
	}
	return dirs;
}

/** Git-relative paths a lockstep version bump + changelog rewrite may stage. */
export function computeReleaseAllowlist(repoRoot = ".") {
	const allowlist = new Set(["package.json", "package-lock.json"]);

	for (const dir of workspacePackageRelDirs(repoRoot)) {
		if (existsSync(join(repoRoot, dir, "package.json"))) allowlist.add(posixJoin(dir, "package.json"));
		if (existsSync(join(repoRoot, dir, "package-lock.json"))) allowlist.add(posixJoin(dir, "package-lock.json"));
	}

	for (const path of getChangelogs(repoRoot)) allowlist.add(path);

	const aiSrcDir = join(repoRoot, "packages", "ai", "src");
	if (existsSync(aiSrcDir)) {
		for (const file of readdirSync(aiSrcDir)) {
			if (file.endsWith(".generated.ts")) allowlist.add(posixJoin("packages", "ai", "src", file));
		}
	}

	return allowlist;
}

export function partitionReleasePaths(changedPaths, repoRoot = ".") {
	const allowlist = computeReleaseAllowlist(repoRoot);
	return {
		allowed: changedPaths.filter((path) => allowlist.has(path)),
		unexpected: changedPaths.filter((path) => !allowlist.has(path)),
	};
}

/**
 * The run that decides for one commit, from its runs newest first. A cancelled duplicate decides nothing while
 * another run exists, and an older success never hides a newer failure.
 */
export function decisiveRun(runs) {
	return runs.find((run) => run.status !== "completed" || run.conclusion !== "cancelled") ?? runs[0];
}

/** The state of a SHA's decisive run; `runs` is newest first, as `gh run list` returns it. */
export function pickWorkflowConclusion(runs, sha) {
	const run = decisiveRun(runs.filter((entry) => entry.headSha === sha));
	if (!run) return { state: "missing" };
	if (run.status !== "completed") return { state: "pending", status: run.status };
	return { state: "completed", conclusion: run.conclusion };
}

/**
 * The release gate's verdict on main's own CI for the exact commit a release would start from.
 * Main CI runs the build/check matrix, the provider regressions and the harness journeys. A release built
 * on a red main ships known failures into the tag's repeated quality gate.
 */
export function mainCiGateDecision(runs, sha) {
	const picked = pickWorkflowConclusion(runs, sha);
	if (picked.state === "completed" && picked.conclusion === "success") return { verdict: "green" };
	if (picked.state === "pending") return { verdict: "wait", status: picked.status };
	if (picked.state === "missing") return { verdict: "missing" };
	return { verdict: "red", conclusion: picked.conclusion };
}

/** The commit subjects that make a commit a version's release candidate: its release, then a repair of it. */
export function releaseCandidateSubjects(version, includeRepairs = true) {
	return includeRepairs ? [`Release v${version}`, `Repair release v${version}`] : [`Release v${version}`];
}

export function matchesReleaseCandidateSubject(subject, version) {
	return releaseCandidateSubjects(version).includes(subject);
}

/** Fold new notes into an already versioned, untagged candidate; older sections stay byte-identical. */
export function prepareAdoptedChangelog(content, version) {
	const headings = [...content.matchAll(/^## \[([^\]\r\n]+)\][^\r\n]*\r?$/gm)];
	if (headings[0]?.[1] === version && headings.filter((heading) => heading[1] === version).length === 1 &&
		!headings.some((heading) => heading[1] === "Unreleased")) return content;
	if (headings[0]?.[1] !== "Unreleased" || headings[1]?.[1] !== version ||
		headings.filter((heading) => heading[1] === version).length !== 1 ||
		headings.filter((heading) => heading[1] === "Unreleased").length !== 1) {
		throw new Error(`Adoption requires Unreleased followed by exactly one [${version}] section.`);
	}
	const next = headings[2]?.index ?? content.length;
	const notes = content.slice(headings[0].index + headings[0][0].length, headings[1].index);
	if (!notes.trim()) return stripEmptyUnreleasedSection(content);
	const parseSections = (body) => {
		const sections = new Map();
		let name;
		for (const line of body.split(/\r?\n/)) {
			const heading = /^### (Breaking Changes|Added|Changed|Fixed|Removed)$/.exec(line);
			if (heading) {
				name = heading[1];
				if (sections.has(name)) throw new Error(`Duplicate changelog subsection: ${name}`);
				sections.set(name, []);
			} else if (name && !line.startsWith("### ")) sections.get(name).push(line);
			else if (line.trim()) throw new Error("Adoption requires standard changelog subsections.");
		}
		return sections;
	};
	const existing = parseSections(content.slice(headings[1].index + headings[1][0].length, next));
	for (const [name, lines] of parseSections(notes)) {
		const previous = existing.get(name) ?? [];
		existing.set(name, [previous.join("\n").trim(), lines.join("\n").trim()].filter(Boolean).join("\n\n").split("\n"));
	}
	const body = [...existing].map(([name, lines]) => `### ${name}\n\n${lines.join("\n").trim()}`).join("\n\n");
	return content.slice(0, headings[0].index) + headings[1][0] + `\n\n${body}\n\n` + content.slice(next);
}

/** Validate every workspace manifest before adopting its existing version. */
export function validateAdoptionVersions(repoRoot, version) {
	const directories = workspacePackageRelDirs(repoRoot).filter((directory) => existsSync(join(repoRoot, directory, "package.json")));
	if (directories.length === 0) throw new Error("No workspace packages found for release adoption.");
	const lock = JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf8"));
	for (const directory of directories) {
		const manifest = JSON.parse(readFileSync(join(repoRoot, directory, "package.json"), "utf8"));
		if (manifest.version !== version || lock.packages?.[directory]?.version !== version)
			throw new Error(`Release adoption requires ${directory} and its lock metadata at ${version}.`);
	}
}

/** Remove the next-cycle marker only when it contains no release notes. */
export function stripEmptyUnreleasedSection(content) {
	const marker = /^## \[Unreleased\][ \t]*\r?$/m.exec(content);
	if (!marker || marker.index === undefined) {
		throw new Error('has no "## [Unreleased]" section');
	}
	const firstVersionHeading = /^## \[[^\r\n]+\][^\r\n]*\r?$/m.exec(content);
	if (!firstVersionHeading || firstVersionHeading.index !== marker.index) {
		throw new Error('does not have "## [Unreleased]" as its first version section');
	}

	const bodyStart = marker.index + marker[0].length;
	const nextHeading = /\r?\n## \[[^\r\n]+\]/.exec(content.slice(bodyStart));
	if (!nextHeading || nextHeading.index === undefined) {
		throw new Error('has no released version section after "## [Unreleased]"');
	}

	const nextHeadingStart = bodyStart + nextHeading.index;
	if (content.slice(bodyStart, nextHeadingStart).trim().length > 0) {
		throw new Error('the "## [Unreleased]" section contains release notes');
	}

	const headingOffset = content.startsWith("\r\n", nextHeadingStart) ? 2 : 1;
	return content.slice(0, marker.index) + content.slice(nextHeadingStart + headingOffset);
}

export function partitionReleaseChanges(statusOutput, repoRoot = ".") {
	return partitionReleasePaths(collectChangedPaths(statusOutput), repoRoot);
}
