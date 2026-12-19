/** Shared source info module relocated into its owning architectural layer. */

export type SourceScope = "user" | "project" | "temporary";
export type SourceOrigin = "package" | "top-level";

export interface PathMetadata {
	source: string;
	scope: SourceScope;
	origin: SourceOrigin;
	baseDir?: string;
}

export interface SourceInfo extends PathMetadata {
	path: string;
}

export function syntheticSourceName(path: string): string | undefined {
	return path.startsWith("<") && path.endsWith(">") ? path.slice(1, -1).split(":")[0] || "temporary" : undefined;
}

export function createSyntheticSourceInfo(
	path: string,
	options: {
		source: string;
		scope?: SourceScope;
		origin?: SourceOrigin;
		baseDir?: string;
	},
): SourceInfo {
	return {
		path,
		source: options.source,
		scope: options.scope ?? "temporary",
		origin: options.origin ?? "top-level",
		baseDir: options.baseDir,
	};
}
