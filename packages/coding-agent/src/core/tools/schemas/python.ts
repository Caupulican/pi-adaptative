import type { ExecutionEnvironment } from "../../../kernel/execution-environment.ts";

export {
	DEFAULT_PYTHON_TIMEOUT_SECONDS,
	MAX_PYTHON_OUTPUT_BYTES,
	MAX_PYTHON_TIMEOUT_SECONDS,
	type PythonToolDetails,
	type PythonToolInput,
	pythonSchema,
} from "../../../kernel/tool-contracts/schema-contracts.ts";

export interface PythonExecutionRequest {
	python: string;
	args: string[];
	cwd: string;
	stdin?: string;
	timeoutMs: number;
	signal?: AbortSignal;
	env: NodeJS.ProcessEnv;
	onStdout: (chunk: Buffer) => void;
	onStderr: (chunk: Buffer) => void;
}

export interface PythonExecutionResult {
	exitCode: number | null;
	reason: "exited" | "aborted" | "timeout";
	signal: string | null;
}

export interface PythonOperations {
	/** Inspect the executing backend, not the operator filesystem. Preserve filesystem error codes. */
	stat(path: string, signal?: AbortSignal): Promise<{ isDirectory(): boolean; isFile(): boolean }>;
	/** Return the backend's complete base environment and its variable-name case policy. */
	getEnvironment(cwd: string, signal?: AbortSignal): Promise<ExecutionEnvironment>;
	/** Read a backend JSON rules document; preserve missing-path errors. Schema validation is shared. */
	readOutputRules(path: string, signal?: AbortSignal): Promise<unknown>;
	/** Drains or detaches output callbacks before settling, including failure and cancellation. */
	exec(request: PythonExecutionRequest): Promise<PythonExecutionResult>;
}
