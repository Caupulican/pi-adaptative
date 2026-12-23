import { existsSync, lstatSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import {
	atomicTemporaryOwnerPid,
	readDirectoryNamesIfPresentSync,
	readTextIfPresent,
	withFileLockSync,
} from "../util/atomic-file.ts";
import { isPlainRecord } from "../util/value-guards.ts";

export function safeSegment(value: string): string {
	return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "provider";
}

/** The old sanitized names can alias. Move only a matching record, once, before the new path is used. */
export function providerRecordPath(directory: string, id: string, field: "provider" | "ref" = "provider"): string {
	const path = join(directory, `@${sha256Hex(JSON.stringify(id))}.json`);
	if (existsSync(path)) return path;
	const oldName = field === "provider" ? safeSegment(id) : id.replace(/[^A-Za-z0-9_.-]/g, "_");
	const previous = join(directory, `${oldName}.json`);
	if (!existsSync(previous)) return path;
	withFileLockSync(previous, () => {
		if (existsSync(path) || !lstatSync(previous, { throwIfNoEntry: false })?.isFile()) return;
		// A malformed legacy record cannot be attributed to the caller.
		const record = readProviderAdmissionRecord(previous, "preserve");
		if (isPlainRecord(record) && record[field] === id) renameSync(previous, path);
	});
	return path;
}

/** Provider stores share JSON file discovery. Their readers decide how to handle partial or expired records. */
export function* providerRecordPaths(directory: string): Generator<string> {
	for (const name of readDirectoryNamesIfPresentSync(directory))
		if (name.endsWith(".json")) yield join(directory, name);
}

/**
 * Read one admission record while its caller holds the path or ledger lock.
 * Missing files and malformed JSON have no usable record. Other read failures
 * must propagate: unavailable state cannot establish spare capacity or a cleared cooldown.
 * The caller owns shape, expiry and process-liveness validation.
 */
export function readProviderAdmissionRecord(path: string, malformed: "discard" | "preserve" = "discard"): unknown {
	const content = readTextIfPresent(path);
	if (content === undefined) return undefined;
	try {
		return JSON.parse(content) as unknown;
	} catch {
		if (malformed === "discard") {
			try {
				rmSync(path, { force: true });
			} catch {
				// Best-effort cleanup of a corrupt record.
			}
		}
		return undefined;
	}
}

/** Remove orphaned atomic-write temporary files left behind by dead processes. */
export function pruneOrphanedAtomicTempsSync(
	directory: string,
	isAlive: (pid: number) => boolean,
	ownPid: number,
): void {
	for (const name of readDirectoryNamesIfPresentSync(directory)) {
		const pid = atomicTemporaryOwnerPid(name);
		if (pid === undefined || pid === ownPid || isAlive(pid)) continue;
		try {
			rmSync(join(directory, name), { force: true });
		} catch {
			// Best-effort cleanup of a crashed writer's temporary file.
		}
	}
}
