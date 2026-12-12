/** Pins the exact standalone executable and release identity used by live harness acceptance. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, openSync, readSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

function regularFile(candidate) {
	const path = realpathSync(candidate);
	return statSync(path).isFile() ? path : undefined;
}

export function resolveLiveExecutable(command) {
	const absolute = isAbsolute(command);
	if (!absolute && (command.includes("/") || command.includes("\\")))
		throw new Error("Pi executable must be absolute or a PATH command");
	for (const directory of absolute ? [""] : (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
		try {
			const path = regularFile(absolute ? command : join(directory, command));
			if (!path) continue;
			accessSync(path, constants.X_OK);
			return path;
		} catch (error) {
			if (absolute || !["ENOENT", "ENOTDIR", "EACCES"].includes(error?.code)) throw error;
		}
	}
	if (absolute) throw new Error("Pi executable is not a file");
	throw new Error(`Pi executable ${command} was not found as an executable on PATH`);
}

function executableDigest(path) {
	const hash = createHash("sha256");
	const file = openSync(path, "r");
	try {
		const buffer = Buffer.allocUnsafe(64 * 1024);
		for (;;) {
			const count = readSync(file, buffer, 0, buffer.length, null);
			if (count === 0) return hash.digest("hex");
			hash.update(buffer.subarray(0, count));
		}
	} finally {
		closeSync(file);
	}
}

export function liveBinaryVersion(path, run = spawnSync) {
	const probe = run(path, ["--version"], { encoding: "utf8", timeout: 30_000 });
	return probe.status === 0 ? (probe.stdout ?? "").split("\n")[0].trim() : "";
}

/** The caller verifies the downloaded archive against its published checksum before pinning its executable. */
export function pinLiveBinary({ binaryPath, releaseTag, releaseCommit, resolveTagCommit, run = spawnSync }) {
	if (!isAbsolute(binaryPath)) throw new Error("Live --binary must be an absolute standalone executable path.");
	if (!/^v\d+\.\d+\.\d+$/.test(releaseTag ?? "") || !/^[a-f0-9]{40}$/i.test(releaseCommit ?? ""))
		throw new Error("Live --binary requires --release-tag vX.Y.Z and its exact --release-commit SHA.");
	const resolvedCommit = resolveTagCommit(releaseTag).trim().toLowerCase();
	if (resolvedCommit !== releaseCommit.toLowerCase())
		throw new Error("Live release commit does not match the resolved version tag.");
	const path = regularFile(binaryPath);
	if (!path) throw new Error("Live --binary must name a regular executable file.");
	const sha256 = executableDigest(path);
	const version = liveBinaryVersion(path, run);
	if (version.replace(/^v/, "") !== releaseTag.slice(1))
		throw new Error("Live executable version does not match the selected release tag.");
	const identity = Object.freeze({ path, sha256, version, releaseTag, releaseCommit: resolvedCommit });
	assertLiveBinaryUnchanged(identity);
	return identity;
}

export function assertLiveBinaryUnchanged(identity) {
	if (executableDigest(identity.path) !== identity.sha256)
		throw new Error("The pinned live executable changed during acceptance.");
}
