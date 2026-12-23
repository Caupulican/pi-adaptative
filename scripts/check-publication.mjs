#!/usr/bin/env node
/** Reject credential material before staging is committed or outgoing objects are sent, including intermediate commits. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { hasCredentialLiteral } from "../packages/coding-agent/src/core/security/secret-text.ts";

function git(args, input) {
	return execFileSync("git", ["--no-replace-objects", ...args], {
		input, encoding: "latin1", stdio: ["pipe", "pipe", "ignore"], maxBuffer: 112 * 1024 * 1024,
	});
}

function check(text) {
	if (hasCredentialLiteral(text)) throw new Error("credential");
}

function hasObject(sha) {
	return git(["cat-file", "--batch-check=%(objectname)"], sha + "\n").trim() === sha;
}

function staged() {
	const changes = git(["diff", "--cached", "--raw", "-z", "--no-abbrev", "--no-renames", "--diff-filter=ACMT"]);
	check(changes);
	const ids = [];
	const fields = changes.split("\0");
	for (let i = 0; i < fields.length - 1; i += 2) {
		const [, mode, , id] = fields[i].split(" ");
		if (mode !== "160000") ids.push(id);
	}
	return ids;
}

const oid = /^(?:[\da-f]{40}|[\da-f]{64})$/;
function outgoing(destination) {
	const refs = readFileSync(0, "utf8");
	check(refs);
	const revisions = [];
	for (const line of refs.trim().split("\n").filter(Boolean)) {
		const [, next, remoteRef, prior] = line.split(" ");
		if (!oid.test(next) || !oid.test(prior)) throw new Error("invalid ref");
		if (/^0+$/.test(next)) continue;
		revisions.push(next);
		if (!/^0+$/.test(prior)) {
			if (!hasObject(prior)) {
				const error = new Error("unfetched_prior");
				error.remoteRef = remoteRef;
				error.prior = prior;
				throw error;
			}
			revisions.push("^" + prior);
		}
	}
	if (!revisions.length) return [];
	// New branches have no prior tip. Only the destination can attest which history it already has.
	if (!revisions.some(ref => ref.startsWith("^")) && destination) {
		const head = git(["ls-remote", "--", destination, "HEAD"]).split("\t")[0];
		// A shallow/narrow checkout can lack that advertised tip. Then scan its local ancestry instead.
		if (oid.test(head) && hasObject(head)) revisions.push("^" + head);
	}
	return git(["rev-list", "--objects", "--no-object-names", "--stdin"], revisions.join("\n") + "\n")
		.trim().split("\n").filter(Boolean);
}

function scan(ids) {
	if (!ids.length) return;
	// Keep each object whole. A token may span an arbitrary number of pipe reads.
	const sizes = git(["cat-file", "--batch-check=%(objectsize)"], ids.join("\n") + "\n").trim().split("\n");
	if (sizes.length !== ids.length) throw new Error("incomplete inventory");
	let start = 0, bytes = 0;
	for (const [index, size] of sizes.entries()) {
		if (!/^\d+$/.test(size)) throw new Error("missing object");
		bytes += Number(size);
		if (bytes < 8 * 1024 * 1024 && index + 1 < ids.length) continue;
		const objects = git(["cat-file", "--batch"], ids.slice(start, index + 1).join("\n") + "\n");
		if (/^[a-f0-9]{40,64} missing$/m.test(objects)) throw new Error("missing object");
		check(objects);
		start = index + 1;
		bytes = 0;
	}
}

try {
	const ids = process.argv[2] === "--push" ? outgoing(process.argv[3]) : staged();
	scan(ids);
	console.log("Publication check passed for " + ids.length + " Git objects.");
} catch (error) {
	console.error(error.message === "credential"
		? "Blocked possible credential material. Keep credentials in a private store and remove them from every outgoing commit."
		: error.message === "unfetched_prior"
			? `Publication check could not diff against ${error.remoteRef} (${error.prior.slice(0, 12)}) because that remote commit is not in your local repository. Run 'git fetch' and rebase/merge before pushing. Nothing was sent.`
			: "Publication check could not read all Git objects. Nothing was sent.");
	process.exitCode = 1;
}
