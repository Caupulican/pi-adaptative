/**
 * Re-exports pure bash schema and result contracts from L0 `kernel/tool-contracts/bash-schema.ts`.
 */
export {
	type BashExitDetails,
	type BashOperations,
	type BashResult,
	type BashToolDetails,
	type BashToolInput,
	bashSchema,
	DEFAULT_COMMAND_TIMEOUT_SECONDS,
	MAX_COMMAND_TIMEOUT_SECONDS,
} from "../../../kernel/tool-contracts/bash-schema.ts";
