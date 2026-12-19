import { readSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isPathWithinScope } from "../../kernel/path-scope.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { sha256FileRangeSync, withStableFileDescriptorSync } from "../util/bounded-file.ts";
import type { TaskAutomationHashPort } from "./contracts.ts";

export const MAX_SCRIPT_FILE_BYTES = 2 * 1024 * 1024; // 2 MB

/**
 * Compute SHA-256 hash of a file within the workspace directory.
 * Enforces canonical path containment (rejects sibling paths and escaping symlinks),
 * requires a regular file, and strictly caps file size and read allocation at 2 MB.
 * Returns undefined if the file does not exist, escapes workspace, is not regular, or exceeds the size cap.
 */
export function computeScriptFileHash(scriptPath: string, cwd: string): string | undefined {
	if (!scriptPath || typeof scriptPath !== "string" || !cwd || typeof cwd !== "string") {
		return undefined;
	}

	try {
		const root = realpathSync(resolve(cwd));
		const target = realpathSync(resolve(cwd, scriptPath));
		if (!isPathWithinScope(target, root)) return undefined;
		return withStableFileDescriptorSync(target, "Automation script", (fd, { size }) => {
			if (size > MAX_SCRIPT_FILE_BYTES) return undefined;
			const digest = sha256FileRangeSync(fd, 0, size, "Incomplete automation script");
			// Some virtual regular files report a shorter size than the bytes they expose.
			return readSync(fd, Buffer.allocUnsafe(1), 0, 1, size) === 0 ? digest : undefined;
		});
	} catch {
		return undefined;
	}
}

export const defaultTaskAutomationHashPort: TaskAutomationHashPort = {
	computeFileHash: computeScriptFileHash,
	computeContentHash: sha256Hex,
};
