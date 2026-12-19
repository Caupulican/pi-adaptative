/**
 * Runs a Bitwarden credential CLI command with an injected auth environment under timeout, abort and output-size bounds.
 */
import type { ChildProcess } from "node:child_process";
import { composeExecutionEnvironment } from "../../kernel/execution-environment.ts";
import { spawnProcess, waitForChildProcessWithTermination } from "../../utils/child-process.ts";

const MAX_COMMAND_OUTPUT_BYTES = 4 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 30_000;

export interface CredentialCliCommandRequest {
	executable: string;
	args: string[];
	input?: string;
	authEnvironment: { name: "BWS_ACCESS_TOKEN" | "BW_SESSION"; value: string };
	omitEnvironmentVariables?: readonly string[];
	signal?: AbortSignal;
}

export interface CredentialCliCommandResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	aborted?: boolean;
	timedOut?: boolean;
	outputLimitExceeded?: boolean;
}

function combineAbortSignal(source: AbortSignal | undefined, controller: AbortController): () => void {
	if (!source) return () => {};
	const abort = () => controller.abort();
	if (source.aborted) abort();
	else source.addEventListener("abort", abort, { once: true });
	return () => source.removeEventListener("abort", abort);
}

/** Shared bounded process boundary for Bitwarden provider adapters. */
export async function runCredentialCliCommand(
	request: CredentialCliCommandRequest,
): Promise<CredentialCliCommandResult> {
	const controller = new AbortController();
	const detachAbort = combineAbortSignal(request.signal, controller);
	const output = { stdout: "", stderr: "" };
	let outputLimitExceeded = false;
	let child: ChildProcess;
	try {
		const environment = composeExecutionEnvironment(
			{ variables: process.env, caseSensitive: process.platform !== "win32" },
			[{ [request.authEnvironment.name]: request.authEnvironment.value, NO_COLOR: "1" }],
			request.omitEnvironmentVariables,
		);
		child = spawnProcess(request.executable, request.args, {
			env: environment,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		for (const stream of ["stdout", "stderr"] as const) {
			child[stream]?.on("data", (chunk: Buffer | string) => {
				const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
				if (
					Buffer.byteLength(output[stream], "utf8") + Buffer.byteLength(text, "utf8") <=
					MAX_COMMAND_OUTPUT_BYTES
				) {
					output[stream] += text;
				} else {
					outputLimitExceeded = true;
					controller.abort();
				}
			});
		}
		child.stdin?.end(request.input);
		const terminal = await waitForChildProcessWithTermination(child, {
			signal: controller.signal,
			timeoutMs: COMMAND_TIMEOUT_MS,
			killGraceMs: 2_000,
		});
		return {
			exitCode: terminal.code ?? 1,
			...output,
			...(terminal.reason === "aborted" ? { aborted: true } : {}),
			...(terminal.reason === "timeout" ? { timedOut: true } : {}),
			...(outputLimitExceeded ? { outputLimitExceeded: true } : {}),
		};
	} catch {
		return { exitCode: 1, stdout: "", stderr: "" };
	} finally {
		detachAbort();
		output.stdout = "";
		output.stderr = "";
	}
}
