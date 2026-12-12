import { type Static, Type } from "typebox";
import type { SearchOutputDetails } from "../../context/tool-output-packer.ts";

export const grepSchema = Type.Object({
	pattern: Type.String(),
	path: Type.Optional(Type.String({ description: "Directory or file (default: current directory)" })),
	glob: Type.Optional(Type.String({ description: "File glob filter, e.g. '*.ts'" })),
	ignoreCase: Type.Optional(Type.Boolean()),
	literal: Type.Optional(Type.Boolean({ description: "Match pattern literally, not as a regex" })),
	context: Type.Optional(Type.Number({ description: "Lines before and after each match" })),
	limit: Type.Optional(Type.Number()),
});

export type GrepToolInput = Static<typeof grepSchema>;

export interface GrepToolDetails extends SearchOutputDetails {
	matchLimitReached?: number;
	linesTruncated?: boolean;
}

/**
 * Pluggable operations for the grep tool.
 * Override these to delegate search to remote systems (for example SSH).
 */
export interface GrepOperations {
	/** Check if path is a directory. Throws if path does not exist. */
	isDirectory: (absolutePath: string) => Promise<boolean> | boolean;
	/** Read file contents for context lines */
	readFile: (absolutePath: string) => Promise<string> | string;
}
