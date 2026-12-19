/** Pure Layer 0 input/details schemas for core file and script tools (`edit`, `find`, `grep`, `python`, `read`). Lifted verbatim from `core/tools/schemas/*` (which re-export them) so `core/extensions/types.ts` never imports L5. */

import { type Static, Type } from "typebox";
import type { TruncationResult } from "../utils/truncate.ts";
import type { OutputReductionDetails } from "./output-reduction-types.ts";
import type { ReadLineWindowDetails } from "./read-line-window.ts";

/** Structural mirror of `core/context/tool-output-packer.ts`'s `SearchOutputDetails`. */
export interface SearchOutputDetails {
	truncation?: TruncationResult;
	/** Set only if the artifact is protected from cleanup. */
	artifactId?: string;
	invalidationCandidate?: boolean;
}

/** Structural mirror of `core/proof/proof-stakes.ts`'s `ScriptStakes`. */
export type ScriptStakes =
	| { readonly status: "read"; readonly operations: readonly string[]; readonly fileWrites: number }
	| { readonly status: "unread"; readonly reason: string };

export const replaceEditSchema = Type.Object(
	{
		oldText: Type.String({ minLength: 1, description: "Exact, unique, minimal text from the original file." }),
		newText: Type.String(),
		range: Type.Optional(
			Type.Object(
				{
					startLine: Type.Integer({ minimum: 1 }),
					endLine: Type.Integer({ minimum: 1 }),
				},
				{ additionalProperties: false, description: "Inclusive lines of oldText as read showed them, when known." },
			),
		),
	},
	{ additionalProperties: false },
);

export const editPathSchema = Type.String({ minLength: 1 });
export const editEncodingSchema = Type.Optional(
	Type.String({
		minLength: 1,
		maxLength: 80,
		description:
			"Source codec override (e.g. cp1252); the harness detects it, so pass only when that detection is wrong.",
	}),
);

export const editSchema = Type.Union([
	Type.Object(
		{
			path: editPathSchema,
			encoding: editEncodingSchema,
			edits: Type.Array(replaceEditSchema, {
				minItems: 1,
			}),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			path: editPathSchema,
			encoding: editEncodingSchema,
			payloadRef: Type.String({ minLength: 1 }),
		},
		{ additionalProperties: false },
	),
]);

export type EditToolInput = Static<typeof editSchema>;

export interface EditToolDetails {
	phase: "edited";
	encodingRecovery?: { codec: "python"; encoding: string; verified: true; source: string };
	contentRef?: string;
	/** Display-oriented diff of the changes made */
	diff?: string;
	/** Standard unified patch of the changes made */
	patch?: string;
	/** Line number of the first change in the new file (for editor navigation) */
	firstChangedLine?: number;
	/** True when execution reused the match plan already validated for the call preview. */
	matchPlanReused?: boolean;
}

export const findSchema = Type.Object({
	pattern: Type.String({ description: "Glob, e.g. '**/*.json' or 'src/**/*.spec.ts'; '.' matches all files." }),
	path: Type.Optional(Type.String({ description: "Directory to search (default: current directory)" })),
	limit: Type.Optional(Type.Number()),
	ignoreCase: Type.Optional(Type.Boolean()),
});

export type FindToolInput = Static<typeof findSchema>;

export interface FindToolDetails extends SearchOutputDetails {
	resultLimitReached?: number;
}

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

export const DEFAULT_PYTHON_TIMEOUT_SECONDS = 30;
export const MAX_PYTHON_TIMEOUT_SECONDS = 300;
export const MAX_PYTHON_OUTPUT_BYTES = 200_000;
export const pythonSchema = Type.Object(
	{
		code: Type.Optional(
			Type.String({
				description: "Python source run on stdin; exactly one of code or scriptPath.",
				maxLength: 200_000,
			}),
		),
		scriptPath: Type.Optional(
			Type.String({
				description: "Script path relative to cwd (a leading @ is ignored in local execution).",
				maxLength: 32_768,
			}),
		),
		args: Type.Optional(
			Type.Array(Type.String({ maxLength: 16_384 }), {
				description: "Arguments passed as argv; no shell interpolation.",
				maxItems: 256,
			}),
		),
		cwd: Type.Optional(
			Type.String({
				description: "Working directory (default: Pi's cwd).",
				maxLength: 32_768,
			}),
		),
		timeoutSeconds: Type.Optional(
			Type.Number({
				description: `Wall-clock timeout in seconds. Default ${DEFAULT_PYTHON_TIMEOUT_SECONDS} (${MAX_PYTHON_TIMEOUT_SECONDS} for a background run), capped at ${MAX_PYTHON_TIMEOUT_SECONDS}; raise only for bounded work.`,
			}),
		),
		background: Type.Optional(
			Type.Boolean({
				description:
					"Start as a session task and return its task id without waiting; the result arrives in the completion wake-up. Runs in its own process (working directory and environment changes do not persist) and waits only for file writes emitted earlier in this message. Use when other work can proceed or to keep the session free while it runs—end the turn and let the completion wake-up resume you—never followed by an immediate tool_task wait; without the tool_task tool it runs in the foreground.",
			}),
		),
		fullOutput: Type.Optional(
			Type.Boolean({
				description:
					"Skip reduction for stdout and stderr. Each stream still uses maxOutputBytes and spills excess output to a managed file.",
			}),
		),
		maxOutputBytes: Type.Optional(
			Type.Number({
				description: `Maximum returned bytes per stream before output spills to a work artifact (limit ${MAX_PYTHON_OUTPUT_BYTES}).`,
			}),
		),
	},
	{ additionalProperties: false },
);

export type PythonToolInput = Static<typeof pythonSchema>;

export interface PythonToolDetails {
	mode: "code" | "script";
	cwd: string;
	uvPath: string;
	pythonPath: string;
	scriptPath?: string;
	args: string[];
	exitCode: number | null;
	signal: string | null;
	timedOut: boolean;
	stdoutTruncation?: TruncationResult;
	stderrTruncation?: TruncationResult;
	/** Present when the corresponding stream sent a reduction, including false for a complete reduced display. */
	stdoutReducedDisplayTruncated?: boolean;
	stderrReducedDisplayTruncated?: boolean;
	stdoutOutputPath?: string;
	stderrOutputPath?: string;
	stdoutOutputError?: string;
	stderrOutputError?: string;
	outputReduction?: OutputReductionDetails;
	stderrReduction?: OutputReductionDetails;
	/** For `scriptPath`: the stakes the host read from the script before it ran (the scan, or why it was not read). */
	scriptStakes?: ScriptStakes;
}

export const readSchema = Type.Object({
	path: Type.String(),
	encoding: Type.Optional(
		Type.String({
			description: "Source codec override; the harness detects it, so pass only when that detection is wrong.",
		}),
	),
	offset: Type.Optional(Type.Number({ description: "1-indexed start line" })),
	column: Type.Optional(
		Type.Integer({
			minimum: 1,
			description: "Read a character window of one line from this 1-based UTF-16 position (with offset).",
		}),
	),
	limit: Type.Optional(Type.Number()),
	lineNumbers: Type.Optional(Type.Boolean()),
	tail: Type.Optional(Type.Number({ description: "Lines to read from the end" })),
	mode: Type.Optional(
		Type.Literal("outline", {
			description:
				"Return `line: declaration` rows (functions, classes, types, methods, headings) instead of text; supports TypeScript/JavaScript, Python, Rust, Go, C#, PowerShell, shell, Markdown.",
		}),
	),
	filter: Type.Optional(
		Type.Union([Type.Literal("none"), Type.Literal("minimal"), Type.Literal("aggressive")], {
			description: "Safe text filtering level",
		}),
	),
});

export type ReadToolInput = Static<typeof readSchema>;

export interface ReadToolDetails {
	lineWindow?: ReadLineWindowDetails;
	nextOffset?: number;
	/** Consecutive source lines at the start of the returned text, before any footer. */
	sourceLines?: { first: number; count: number };
	/** The informational footer after a fully satisfied explicit range, in UTF-16 units. */
	completeRangeFooter?: { start: number; end: number };
	truncated?: true;
	truncation?: TruncationResult;
	/** Present for `mode: "outline"`. */
	outline?: { language: string; entries: number; totalLines: number; headFallback: boolean };
	/** Present when the path was a directory and a bounded listing was returned instead of bytes. */
	directory?: { entries: number; shown: number };
	/** Present when `offset` starts past the end of the file. */
	pastEndOfFile?: { offset: number; totalLines?: number };
	/** Present when the charset came from metadata, settings, or codec detection instead of the call. */
	encoding?: { name: string; source: string };
}

export function buildPastEndOfFileResult(
	offset: number,
	totalLines?: number,
): { content: { type: "text"; text: string }[]; details: ReadToolDetails } {
	const rangeNote =
		totalLines !== undefined
			? `offset ${offset} is beyond end of file (${totalLines} lines total)`
			: `offset ${offset} is beyond end of file`;
	return {
		content: [{ type: "text", text: `[EOF: ${rangeNote}.]` }],
		details: { pastEndOfFile: { offset, ...(totalLines !== undefined ? { totalLines } : {}) } },
	};
}
