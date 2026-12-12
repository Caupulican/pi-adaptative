/**
 * Released changelog sections are immutable (docs/maintainer-workflows.md). For every release tag from FIRST_CHECKED_TAG on,
 * the section of that version in each package changelog must equal what the tag holds. A tag that is not available locally
 * (a shallow checkout) is reported as skipped, never as passed.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const FIRST_CHECKED_TAG = [0, 104, 14];
const CHANGELOGS = ["packages/coding-agent/CHANGELOG.md", "packages/ai/CHANGELOG.md", "packages/tui/CHANGELOG.md"];

function parseTag(tag) {
	const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag);
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function atOrAfter(version, floor) {
	for (let index = 0; index < 3; index++) {
		if (version[index] !== floor[index]) return version[index] > floor[index];
	}
	return true;
}

/** The text of `## [version]` up to the next `## [` heading, or undefined when the changelog has no such section. */
function sectionOf(changelog, version) {
	const title = `## [${version}]`;
	let start = 0;
	if (!changelog.startsWith(title)) {
		start = changelog.indexOf(`\n${title}`) + 1;
		if (!start) return undefined;
	}
	const end = changelog.indexOf("\n## [", start);
	return changelog.slice(start, end === -1 ? undefined : end).trimEnd();
}

let tags;
try {
	tags = execFileSync("git", ["tag", "--list", "v*"], { encoding: "utf8" }).split("\n").filter(Boolean);
} catch {
	console.log("check-changelog-immutable: skipped (not a git checkout)");
	process.exit(0);
}
const release = tags.filter((tag) => {
	const version = parseTag(tag);
	return version !== undefined && atOrAfter(version, FIRST_CHECKED_TAG);
});
if (release.length === 0) {
	console.log("check-changelog-immutable: skipped (no release tag from v0.104.14 on is available locally)");
	process.exit(0);
}

const failures = [];
const current = new Map(CHANGELOGS.map((path) => [path, readFileSync(path, "utf8")]));
const requests = release.flatMap((tag) => CHANGELOGS.map((path) => ({ tag, path, ref: `${tag}:${path}` })));
// Batch reads bound memory and avoid one Git process per file per tag. Git counts bytes, not UTF-16 characters.
const batchSize = 24;
let checked = 0;
for (let start = 0; start < requests.length; start += batchSize) {
	const batch = requests.slice(start, start + batchSize);
	const data = execFileSync("git", ["cat-file", "--batch=%(objecttype) %(objectsize)"], {
		input: batch.map(({ ref }) => `${ref}\n`).join(""),
		maxBuffer: 64 * 1024 * 1024,
	});
	let offset = 0;
	for (const { tag, path, ref } of batch) {
		const end = data.indexOf(10, offset);
		const header = data.toString("utf8", offset, end);
		offset = end + 1;
		if (header === `${ref} missing`) continue;
		if (end < 0 || !/^blob [0-9]+$/.test(header)) throw new Error(`Unexpected Git response for ${ref}`);
		const next = offset + Number(header.slice(5));
		if (data[next] !== 10) throw new Error(`Truncated Git response for ${ref}`);
		const version = tag.slice(1);
		const atTag = sectionOf(data.toString("utf8", offset, next), version);
		offset = next + 1;
		if (atTag === undefined) continue;
		checked++;
		if (sectionOf(current.get(path), version) !== atTag) {
			failures.push(`${path}: the ${version} section differs from ${tag}`);
		}
	}
	if (offset !== data.length) throw new Error("Unexpected trailing changelog data from Git");
}
if (failures.length > 0) {
	console.error("Released changelog sections are immutable; restore them and put new notes under [Unreleased]:");
	for (const failure of failures) console.error(`- ${failure}`);
	process.exit(1);
}
console.log(`check-changelog-immutable: ${release.length} release tag(s), ${checked} sections checked, ${requests.length - checked} absent at release`);
