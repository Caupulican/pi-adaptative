import type { OpenEditFileInspection } from "../file-mutation-intent.ts";

export {
	type EditToolDetails,
	type EditToolInput,
	editEncodingSchema,
	editPathSchema,
	editSchema,
	replaceEditSchema,
} from "../../../kernel/tool-contracts/schema-contracts.ts";

/**
 * Pluggable operations for the edit tool.
 * Override these to delegate file editing to remote systems (for example SSH).
 */
export interface EditOperations {
	/** Read file contents for non-mutating previews. */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Open one stable resource for the execution read, write, and identity checks. */
	openFile: (absolutePath: string) => Promise<OpenEditFile>;
}

export interface OpenEditFile {
	readFile: () => Promise<Buffer>;
	writeFile: (content: string | Buffer) => Promise<void>;
	inspect: () => Promise<OpenEditFileInspection>;
	close: () => Promise<void>;
}
