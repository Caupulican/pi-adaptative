/** Publishes and verifies private Windows state shared by concurrent Pi sessions. */
import { lstatSync, mkdirSync, rmdirSync, type Stats } from "node:fs";
import { withFileLockSync } from "./atomic-file.ts";
import { assertWindowsCurrentUserOnly, restrictWindowsToCurrentUser } from "./windows-user-acl.ts";

// Avoid a process launch for every access to unchanged state. Secret reads bypass this cache.
const checkedPaths = new Map<string, string>();
const MAX_CHECKED_PATHS = 256;

function stamp(info: Stats): string {
	return `${info.dev}:${info.ino}:${info.birthtimeMs}:${info.ctimeMs}:${info.mtimeMs}:${info.size}`;
}

function remember(path: string, info: Stats): void {
	checkedPaths.delete(path);
	checkedPaths.set(path, stamp(info));
	if (checkedPaths.size > MAX_CHECKED_PATHS) checkedPaths.delete(checkedPaths.keys().next().value!);
}

export function assertPrivateWindowsPath(path: string, directory: boolean, refresh = false): void {
	const info = lstatSync(path);
	if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile()))
		throw new Error(`Private state requires a regular ${directory ? "directory" : "file"}.`);
	if (!refresh && checkedPaths.get(path) === stamp(info)) return;
	assertWindowsCurrentUserOnly(path);
	if (!refresh) remember(path, info);
}

/** All first observers take the same lock through ACL setup. Never change access on an existing directory. */
export function ensurePrivateWindowsDirectory(path: string): void {
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (info?.isDirectory() && checkedPaths.get(path) === stamp(info)) return;
	withFileLockSync(path, () => {
		if (lstatSync(path, { throwIfNoEntry: false })) {
			assertPrivateWindowsPath(path, true);
			return;
		}
		mkdirSync(path);
		try {
			restrictWindowsToCurrentUser(path, true);
			remember(path, lstatSync(path));
		} catch (error) {
			try {
				rmdirSync(path);
			} catch {
				// Never delete contents from a directory that changed during setup.
			}
			throw error;
		}
	});
}
