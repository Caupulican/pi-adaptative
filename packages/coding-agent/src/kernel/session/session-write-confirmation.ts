/**
 * Confirms, under the original file lock, that an attempted suffix was fully written to a session file by checking file identity, size and suffix SHA-256.
 */
import type { Stats } from "node:fs";
import { currentSynchronousFileLockScope } from "../storage/atomic-file.ts";
import { sha256FileRangeSync, withStableFileDescriptorSync } from "../storage/bounded-file.ts";
import { sha256Hex } from "../utils/sha256.ts";

/** Confirm the whole attempted suffix while its original admitted writer still owns the file lock. */
export function confirmSessionFileWrite(file: string, before: Stats, content: string): Stats {
	if (!currentSynchronousFileLockScope(file))
		throw new Error("Session write confirmation requires the original file lock.");
	const contentBytes = Buffer.byteLength(content);
	const expectedSize = before.size + contentBytes;
	if (!Number.isSafeInteger(expectedSize)) throw new Error("Session write confirmation exceeds safe byte bounds.");
	return withStableFileDescriptorSync(file, "Session write confirmation", (fd, observed) => {
		if (observed.dev !== before.dev || observed.ino !== before.ino || observed.size !== expectedSize)
			throw new Error("Session write confirmation found a different file or incomplete suffix.");
		const actual = sha256FileRangeSync(
			fd,
			before.size,
			contentBytes,
			"Session write confirmation reached an incomplete suffix.",
		);
		if (actual !== sha256Hex(content)) throw new Error("Session write confirmation found different suffix bytes.");
		return observed;
	});
}
