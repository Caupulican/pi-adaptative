/** Enforce a release hold and extract changelog entries from the exact revision being released. */
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseTag, releaseNotes } from "./release-steward-rules.mjs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
const HOLD = "RELEASE_BLOCKERS.md";

/** Check both local work in progress and the exact tree even if the working file was removed. */
export function releaseHeldAt(revision) {
	if (!/^[a-f0-9]{40}$/u.test(revision) && !parseTag(revision)) throw new Error("Expected a release commit or tag.");
	return Boolean(lstatSync(HOLD, { throwIfNoEntry: false }) || git("ls-tree", "--name-only", revision, "--", HOLD));
}

export class ReleaseHoldError extends Error {
	constructor(held, cause) {
		super(held ? `Release held by ${HOLD}. Resolve every item before releasing.` : `Could not check ${HOLD}.`, { cause });
		this.held = held;
	}
}

export function assertReleaseOpen(revision) {
	let held;
	try {
		held = releaseHeldAt(revision);
	} catch (error) {
		throw new ReleaseHoldError(undefined, error);
	}
	if (held) throw new ReleaseHoldError(true);
}

export function releaseNotesAt(revision, version) {
	assertReleaseOpen(revision);
	const paths = git("ls-tree", "-rz", "--name-only", revision, "--", "packages")
		.split("\0")
		.filter((path) => /^packages\/[^/]+\/CHANGELOG\.md$/u.test(path));
	return releaseNotes(paths.map((path) => ({ path, content: git("show", `${revision}:${path}`) })), version);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const tag = process.argv[2];
	if (!parseTag(tag)) throw new Error("Expected a vX.Y.Z tag.");
	const sha = git("rev-parse", "HEAD").trim();
	if (git("rev-parse", `${tag}^{commit}`).trim() !== sha) throw new Error(`Checkout does not match ${tag}.`);
	// A fresh hold on main also stops publication of a candidate prepared earlier.
	assertReleaseOpen(git("rev-parse", "refs/remotes/origin/main").trim());
	console.log(releaseNotesAt(sha, tag.slice(1)));
}
