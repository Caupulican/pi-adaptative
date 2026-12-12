import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { isRelativeLabel } from "../../kernel/utils/paths.ts";

/** Prefer packaged JavaScript only for Pi-owned bundled extensions; user extensions keep source-first semantics. */
export function resolveExtensionIndexEntry(directory: string, bundledExtensionsRoot?: string): string | undefined {
	const candidates =
		bundledExtensionsRoot !== undefined && isRelativeLabel(relative(bundledExtensionsRoot, directory))
			? ["index.js", "index.ts"]
			: ["index.ts", "index.js"];
	for (const candidate of candidates) {
		const path = join(directory, candidate);
		if (existsSync(path)) return path;
	}
	return undefined;
}
