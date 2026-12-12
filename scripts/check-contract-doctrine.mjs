#!/usr/bin/env node
/**
 * Contract tests may only change alongside the doctrine that they pin.
 *
 * `contracts.json` lists the test files that pin the invariants in `docs/doctrine.md`. When a
 * commit changes one of them without changing the doctrine file, this check fails: a superseded
 * rule is superseded in words first, so the record of why an invariant moved survives the test
 * that moved with it. Runs in the pre-commit `check` chain against the staged tree; with
 * `--range <base>..<head>` it checks a commit range instead (CI).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";

const rangeIndex = process.argv.indexOf("--range");
const range = rangeIndex >= 0 ? process.argv[rangeIndex + 1] : undefined;
// A two-ended diff reads its destination commit. A single revision compares with the working tree.
// The pre-commit hook reads only the index, including when the same paths have unstaged edits.
const target = range?.includes("..") ? range.split(/\.{2,3}/u).at(-1) || "HEAD" : undefined;
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
let manifest;
let changed;
let files;
try {
	changed = git("diff", "--no-renames", "--name-only", "-z", range ?? "--cached", "--").split("\0").filter(Boolean);
	if (range && !target) {
		manifest = JSON.parse(readFileSync("contracts.json", "utf8"));
	} else {
		manifest = JSON.parse(git("show", (target ?? "") + ":contracts.json"));
		const paths = target ? git("ls-tree", "-r", "-z", "--name-only", target) : git("ls-files", "-z", "--cached");
		files = new Set(paths.split("\0"));
	}
} catch (error) {
	console.error("check-contract-doctrine: cannot read the checked tree", error instanceof Error ? error.message : String(error));
	process.exit(2);
}
const registered = [...manifest.contracts, ...(manifest.composition ?? [])];
const contracts = new Set(registered);
const doctrine = manifest.doctrine;
if (contracts.size !== registered.length) {
	const duplicates = [...new Set(registered.filter((file, index) => registered.indexOf(file) !== index))];
	console.error(`check-contract-doctrine: duplicate contract registrations:\n  ${duplicates.join("\n  ")}`);
	process.exit(1);
}

// Removing a registration also changes the invariant coverage, even if the test file is untouched.
const touchedContracts = changed.filter((file) => contracts.has(file) || file === "contracts.json");
const missingContracts = registered.filter((file) => files ? !files.has(file) : !statSync(file, { throwIfNoEntry: false })?.isFile());
if (missingContracts.length > 0) {
	console.error(`check-contract-doctrine: contracts.json lists files that do not exist:\n  ${missingContracts.join("\n  ")}`);
	process.exit(1);
}
if (touchedContracts.length > 0 && !changed.includes(doctrine)) {
	console.error(
		[
			"check-contract-doctrine: a contract test or its registration changed without a doctrine change.",
			`  changed contracts: ${touchedContracts.join(", ")}`,
			`  ${doctrine} must change in the same commit: state which invariant moved and why,`,
		].join("\n"),
	);
	process.exit(1);
}
console.log(
	touchedContracts.length > 0
		? `check-contract-doctrine: ${touchedContracts.length} contract file(s) changed with ${doctrine}.`
		: "check-contract-doctrine: no contract file changed.",
);
