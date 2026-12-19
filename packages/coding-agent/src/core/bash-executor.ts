/**
 * Bash command execution with streaming support and cancellation.
 *
 * This module provides a unified bash execution implementation used by:
 * - AgentSession.executeBash() for interactive and RPC modes
 * - Direct calls from modes that need bash execution
 */

import type { BashOperations, BashResult } from "../kernel/tool-contracts/bash-schema.ts";
import { sanitizeBinaryOutput } from "../kernel/utils/shell-output.ts";
import { stripAnsi } from "../utils/ansi.ts";
import { getProcessWorkRun } from "../utils/work-directory.ts";
import { getAgentDir } from "./storage/runtime-config.ts";
import { prepareFilteredGit } from "./tools/git-filter.ts";
import { prepareFilteredGitDisplay } from "./tools/git-filter-display.ts";
import { OutputAccumulator } from "./tools/output-accumulator.ts";
import { createShellOutputDecoder } from "./tools/shell-output-decoder.ts";

export interface BashExecutorOptions {
	/** Callback for streaming output chunks (already sanitized) */
	onChunk?: (chunk: string) => void;
	/** AbortSignal for cancellation */
	signal?: AbortSignal;
	/** Enable conservative pi-native git output filtering for local default execution paths */
	enableGitFilter?: boolean;
	/** The local shell owns the directory used by filtered Git. */
	sessionKey?: string;
	/** Wall-clock timeout in seconds. Direct interactive/RPC callers provide the same bounded default as the agent tool. */
	timeout?: number;
	/** Explicit process environment for both the filtered Git and shell execution paths. */
	environment?: NodeJS.ProcessEnv;
	/** Select the shell's directory owner and native output encoding. */
	platform?: NodeJS.Platform;
}

function createBashOutputAccumulator(): OutputAccumulator {
	return new OutputAccumulator({
		tempDirectory: getProcessWorkRun(getAgentDir(), "outputs", "bash").path,
		tempFilePrefix: "pi-bash",
	});
}

async function recordFilteredGit(
	git: NonNullable<ReturnType<typeof prepareFilteredGit>>,
	directory: string,
	options?: BashExecutorOptions,
): Promise<BashResult> {
	const res = await git.run(directory);
	const { display, raw, partial, toolText, fullOutputPath } = await prepareFilteredGitDisplay(
		res,
		res.exitCode === 0 ? git.tailStage : undefined,
		createBashOutputAccumulator(),
	);
	// BashExecutionMessage adds the raw file reference when this result enters the next prompt.
	const text = fullOutputPath ? display.content : toolText;
	options?.onChunk?.(text);
	return {
		output: text,
		exitCode: res.exitCode,
		cancelled: options?.signal?.aborted ?? false,
		truncated: partial || raw?.truncation.truncated === true,
		fullOutputPath,
	};
}

/** Direct commands use the session shell. A supplied remote backend receives the original command. */
export async function executeBashWithOperations(
	command: string,
	cwd: string,
	operations: BashOperations,
	options?: BashExecutorOptions,
): Promise<BashResult> {
	const git = options?.enableGitFilter ? prepareFilteredGit(command, cwd, options) : undefined;
	if (git && !git.cd) return recordFilteredGit(git, git.directory, options);
	const output = createBashOutputAccumulator();
	const decoder = createShellOutputDecoder(options?.platform === "win32");
	let acceptingOutput = true;

	const appendDecodedOutput = (decoded: string) => {
		// Sanitize: strip ANSI, replace binary garbage, normalize newlines
		const text = sanitizeBinaryOutput(stripAnsi(decoded)).replace(/\r/g, "");
		if (text.length === 0) return;

		output.append(Buffer.from(text, "utf-8"));

		// A successful cd is internal to the filtered command. Publish its output only if it fails.
		if (!git) options?.onChunk?.(text);
	};
	const onData = (data: Buffer) => {
		if (!acceptingOutput) return;
		appendDecodedOutput(decoder.decode(data, { stream: true }));
	};
	const finishDecoding = () => {
		if (!acceptingOutput) return;
		acceptingOutput = false;
		appendDecodedOutput(decoder.decode());
	};
	const publish = async (exitCode?: number | null): Promise<BashResult> => {
		const snapshot = await output.publishSnapshot();
		if (git && snapshot.content) options?.onChunk?.(snapshot.content);
		const cancelled = options?.signal?.aborted ?? false;
		return {
			output: snapshot.content,
			exitCode: cancelled ? undefined : (exitCode ?? undefined),
			cancelled,
			truncated: snapshot.truncation.truncated,
			fullOutputPath: snapshot.fullOutputPath,
		};
	};

	try {
		const source = git?.cd?.command ?? command;
		const result = await operations.exec(source, cwd, {
			onData,
			signal: options?.signal,
			timeout: options?.timeout,
			env: options?.environment,
		});
		finishDecoding();

		if (!git || result.exitCode !== 0 || options?.signal?.aborted) return await publish(result.exitCode);
		if (!result.cwd) throw new Error(`The shell reported no working directory for '${source}'.`);
		output.finish();
		await output.discardTempFile();
		return recordFilteredGit(git, result.cwd, options);
	} catch (err) {
		finishDecoding();
		if (options?.signal?.aborted) return publish();

		output.finish();
		await output.discardTempFile();

		// The silence watchdog (see tools/bash.ts) throws a raw `silence:<secs>` sentinel.
		// Map it to the same user-facing message the interactive bash tool shows, instead of
		// leaking the sentinel to callers of this path (interactive !cmd, RPC).
		if (err instanceof Error && err.message.startsWith("silence:")) {
			const secs = err.message.split(":")[1];
			throw new Error(
				`Command killed after ${secs}s of silence (no output). If the command is legitimately quiet for long stretches, re-run it with an explicit timeout.`,
			);
		}

		throw err;
	}
}
