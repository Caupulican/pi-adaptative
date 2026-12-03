/**
 * Hard limits, runtime budgets, and structured error hierarchy for confined CodeMode script execution.
 */

export const MAX_SCRIPT_BYTES = 256 * 1024;
export const MAX_AST_NODES = 15_000;
export const MAX_PARSE_DEPTH = 96;
export const MAX_VM_STEPS = 1_500_000;
export const MAX_CALL_DEPTH = 128;
export const MAX_ALLOCATIONS = 150_000;
export const MAX_STRING_BYTES = 8 * 1024 * 1024;
export const MAX_OUTPUT_BYTES = 64 * 1024;

export const DEFAULT_CODEMODE_TIMEOUT_SECONDS = 120;
export const MAX_CODEMODE_TIMEOUT_SECONDS = 300;
export const DEFAULT_CODEMODE_MAX_CALLS = 150;
export const MAX_CODEMODE_CALLS = 500;
export const MAX_CODEMODE_CONCURRENT_CALLS = 32;
export const MAX_CODEMODE_CONCURRENT_PROCESS_CALLS = 8;
export const MAX_CODEMODE_CONCURRENT_DISPATCH_CALLS = 8;
export const MAX_CODEMODE_CONCURRENT_SEARCH_CALLS = 16;
export const MAX_CODEMODE_CONCURRENT_ADMISSIONS = MAX_CODEMODE_CONCURRENT_CALLS * 2;
export const MAX_CODEMODE_TOOL_RESULT_BYTES = 512 * 1024;
export const MAX_CODEMODE_IMAGES = 4;
export const MAX_CODEMODE_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_CODEMODE_TRACE_LINES = 24;
export const MAX_CODEMODE_TRACE_REASON_CHARS = 160;

export class CodeModeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CodeModeError";
	}
}

export class CodeModeSyntaxError extends CodeModeError {
	readonly line?: number;
	readonly column?: number;

	constructor(message: string, line?: number, column?: number) {
		const suffix = line !== undefined ? ` (line ${line}${column !== undefined ? `:${column}` : ""})` : "";
		super(`${message}${suffix}`);
		this.name = "CodeModeSyntaxError";
		this.line = line;
		this.column = column;
	}
}

export class CodeModeRuntimeError extends CodeModeError {
	constructor(message: string) {
		super(message);
		this.name = "CodeModeRuntimeError";
	}
}

export class CodeModeLimitError extends CodeModeError {
	constructor(message: string) {
		super(message);
		this.name = "CodeModeLimitError";
	}
}

export class CodeModeSecurityError extends CodeModeError {
	constructor(message: string) {
		super(message);
		this.name = "CodeModeSecurityError";
	}
}

export type ToolErrorKind = "refused" | "error" | "limit" | "cancelled";

export class ToolError extends CodeModeError {
	readonly tool: string;
	readonly kind: ToolErrorKind;

	constructor(tool: string, kind: ToolErrorKind, message: string) {
		super(`${tool}: ${message}`);
		this.name = "ToolError";
		this.tool = tool;
		this.kind = kind;
	}
}

export class ToolRefusedError extends ToolError {
	constructor(tool: string, message: string) {
		super(tool, "refused", message);
		this.name = "ToolRefusedError";
	}
}

export class ToolFailedError extends ToolError {
	constructor(tool: string, message: string) {
		super(tool, "error", message);
		this.name = "ToolFailedError";
	}
}

export class ToolLimitError extends ToolError {
	constructor(tool: string, message: string) {
		super(tool, "limit", message);
		this.name = "ToolLimitError";
	}
}

export class ToolCancelledError extends ToolError {
	constructor(tool: string, message: string) {
		super(tool, "cancelled", message);
		this.name = "ToolCancelledError";
	}
}
