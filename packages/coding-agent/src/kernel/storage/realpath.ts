/** Resolve local paths through the last existing ancestor, including dangling links. */
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isMissingFileError } from "./atomic-file.ts";

const MAX_SYMLINK_HOPS = 32;

/** Native Windows resolution also expands existing short names and preserves disk spelling. */
export function safeRealpathSync(targetPath: string, options: { readonly native?: boolean } = {}): string {
	const realpath = options.native ? realpathSync.native : realpathSync;
	const tail: string[] = [];
	let current = resolve(targetPath);
	let hops = 0;
	for (;;) {
		try {
			const existing = realpath(current);
			return tail.length ? join(existing, ...tail.reverse()) : existing;
		} catch (error) {
			if (!isMissingFileError(error)) throw error;
			const parent = dirname(current);
			if (parent === current) throw error;
			const entry = lstatSync(current, { throwIfNoEntry: false });
			if (entry) {
				if (!entry.isSymbolicLink()) throw error;
				if (++hops > MAX_SYMLINK_HOPS)
					throw new Error(`safeRealpathSync: exceeded ${MAX_SYMLINK_HOPS} symlink hops resolving "${targetPath}"`);
				const target = readlinkSync(current);
				current = resolve(realpath(parent), target);
			} else {
				tail.push(basename(current));
				current = parent;
			}
		}
	}
}
