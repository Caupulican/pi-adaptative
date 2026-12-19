import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, rmSync, type WriteStream } from "node:fs";
import { join, resolve } from "node:path";
import { runSettlesWithin } from "../../kernel/timer-port.ts";
import {
	createScopedPersistedOutputMask,
	getScopedToolStreamsDirectory,
	MaskedOutputStream,
} from "../../kernel/tool-contracts/persisted-output-mask.ts";
import {
	hasShellOnlySyntax,
	isChangeDirectoryInvocation,
	parseShellCommandSequence,
	shellWord,
} from "../../kernel/tool-contracts/shell-command-parser.ts";
import { waitForChildProcessWithTermination } from "../../utils/child-process.ts";
import { createSafeWriteStream, endWriteStream } from "../../utils/safe-write-stream.ts";
import { trackDetachedChild, untrackDetachedChild } from "../../utils/shell.ts";
import { getProcessWorkRun } from "../../utils/work-directory.ts";
import { getAgentDir } from "../storage/runtime-config.ts";
import { acquireShellSessionLanes } from "./shell-lane-pool.ts";
import { createShellOutputDecoder } from "./shell-output-decoder.ts";
import { getOrCreateWindowsShellState, resolveEffectiveCwd } from "./windows-shell-state.ts";

export {
	isComplexShellCommand,
	parseCommandPrefixes,
	tokenizeCommand,
} from "../../kernel/tool-contracts/shell-command-parser.ts";

/**
 * Retention budget for git output held in memory while filtering. Output beyond
 * the budget is spilled to a temp file so a giant `git log -p`/`git diff` cannot
 * exhaust the V8 heap. Override with PI_GIT_FILTER_MAX_RETAINED_BYTES.
 */
const DEFAULT_MAX_RETAINED_GIT_OUTPUT_BYTES = 48 * 1024 * 1024;
const MAX_RETAINED_GIT_STDERR_BYTES = 8 * 1024 * 1024;
const DEFAULT_GIT_FILTER_TIMEOUT_SECONDS = 10 * 60;
const GIT_FILTER_KILL_GRACE_MS = 2_000;
const DEFAULT_GIT_FILTER_SPILL_FLUSH_TIMEOUT_MS = 30_000;

function maxRetainedGitOutputBytes(): number {
	const raw = process.env.PI_GIT_FILTER_MAX_RETAINED_BYTES;
	if (raw !== undefined) {
		const parsed = Number.parseInt(raw, 10);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return DEFAULT_MAX_RETAINED_GIT_OUTPUT_BYTES;
}

export interface FilterResult {
	output: string;
	exitCode: number;
	rawOut: string;
	rawBytes?: Buffer;
	/** Set when git output exceeded the in-memory retention budget; the file holds the full output. */
	fullOutputPath?: string;
}

interface GitQueryResult {
	stdout: string;
	stderr: string;
	status: number | null;
	/** Full raw output (stderr then stdout). Absent when output overflowed to disk. */
	rawBytes?: Buffer;
	/** Set when stdout exceeded the retention budget and was spilled to a temp file. */
	overflow?: { fullOutputPath: string; totalBytes: number };
}

interface GitFilterOptions {
	signal?: AbortSignal;
	timeout?: number;
	environment?: NodeJS.ProcessEnv;
	/** Test seam and safety bound for terminal spill settlement. */
	spillFlushTimeoutMs?: number;
	/** Where an overflow spill is written (the bash tool's output directory); the scoped tool-streams directory or process work run otherwise. */
	outputDirectory?: string;
}

export function unicodeTruncate(str: string, maxLength: number): string {
	const chars = Array.from(str);
	if (chars.length <= maxLength) return str;
	return `${chars.slice(0, maxLength).join("")}...`;
}

function rawText(res: GitQueryResult, combine = false): string {
	if (combine) return `${res.stderr}${res.stderr && res.stdout ? "\n" : ""}${res.stdout}`;
	return res.stderr || res.stdout;
}

/** Keep the selected command text separate from recovery metadata so head and tail operate on Git output. */
function resultFromQuery(
	res: GitQueryResult,
	output?: string,
	exitCode = res.status ?? 0,
	rawOut = rawText(res),
): FilterResult {
	return {
		output: output ?? rawOut,
		exitCode,
		rawOut,
		rawBytes: res.rawBytes,
		...(res.overflow ? { fullOutputPath: res.overflow.fullOutputPath } : {}),
	};
}

function queryFailure(res: GitQueryResult, rawOut = rawText(res), output = rawOut): FilterResult {
	return resultFromQuery(res, output, res.status ?? 1, rawOut);
}

function firstNonblankLine(text: string): string | undefined {
	return text
		.split("\n")
		.find((line) => line.trim().length > 0)
		?.trim();
}

export async function runGitQuery(
	cwd: string,
	globalOptions: string[],
	args: string[],
	options?: GitFilterOptions,
): Promise<GitQueryResult> {
	if (options?.signal?.aborted) throw new Error("aborted");

	const child = spawn("git", [...globalOptions, ...args], {
		cwd,
		detached: process.platform !== "win32",
		env: { ...(options?.environment ?? process.env), LC_ALL: "C" },
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	trackDetachedChild(child);

	const stdoutChunks: Buffer[] = [];
	const stderrChunks: Buffer[] = [];
	const maxRetainedBytes = maxRetainedGitOutputBytes();
	let retainedStdoutBytes = 0;
	let totalStdoutBytes = 0;
	let retainedStderrBytes = 0;
	let overflowPath: string | undefined;
	let overflowStream: WriteStream | undefined;
	let overflowStreamEnded = false;
	let overflowPublished = false;
	let overflowWriteError: Error | undefined;
	let overflowBackpressured = false;
	const releaseOverflowBackpressure = (): void => {
		if (!overflowBackpressured) return;
		overflowBackpressured = false;
		child.stdout?.resume();
	};
	const recordOverflowWriteError = (error: Error): void => {
		overflowWriteError ??= error;
		overflowStream?.off("drain", releaseOverflowBackpressure);
		releaseOverflowBackpressure();
	};
	// Inside a persisted-output mask scope (the credential guard's) the spill file receives the masked text.
	const scopedMask = createScopedPersistedOutputMask();
	const scopedOutputDirectory = options?.outputDirectory ?? getScopedToolStreamsDirectory();
	const maskedOverflow = scopedMask
		? { decoder: createShellOutputDecoder(), stream: new MaskedOutputStream(scopedMask) }
		: undefined;
	const writeOverflowChunk = (chunk: Buffer | string): void => {
		if (!maskedOverflow) {
			writeOverflowData(chunk);
			return;
		}
		// A text chunk follows the bytes before it: release the decoder's held bytes first.
		const text =
			typeof chunk === "string"
				? `${maskedOverflow.decoder.decode()}${chunk}`
				: maskedOverflow.decoder.decode(chunk, { stream: true });
		const masked = maskedOverflow.stream.write(text);
		if (masked.length > 0) writeOverflowData(masked);
	};
	const writeOverflowData = (chunk: Buffer | string): void => {
		const stream = overflowStream;
		if (!stream || overflowWriteError !== undefined || stream.destroyed) return;
		let accepted: boolean;
		try {
			accepted = stream.write(chunk);
		} catch (error) {
			recordOverflowWriteError(error instanceof Error ? error : new Error(String(error)));
			return;
		}
		if (!accepted && overflowWriteError === undefined && !stream.destroyed && !overflowBackpressured) {
			overflowBackpressured = true;
			child.stdout?.pause();
			stream.once("drain", releaseOverflowBackpressure);
		}
	};
	const endOverflowStream = async (): Promise<void> => {
		const stream = overflowStream;
		if (!stream || overflowStreamEnded) return;
		if (maskedOverflow) {
			const tail = maskedOverflow.stream.write(maskedOverflow.decoder.decode()) + maskedOverflow.stream.end();
			if (tail.length > 0) writeOverflowData(tail);
		}
		const timeoutMs = Math.max(0, options?.spillFlushTimeoutMs ?? DEFAULT_GIT_FILTER_SPILL_FLUSH_TIMEOUT_MS);
		const flushed = endWriteStream(stream);
		if (await runSettlesWithin(flushed, timeoutMs)) await flushed;
		else {
			overflowWriteError ??= new Error(`spill flush timed out after ${timeoutMs}ms`);
			stream.destroy();
			await endWriteStream(stream);
		}
		overflowStreamEnded = true;
	};
	const timeoutSeconds =
		options?.timeout && options.timeout > 0 ? options.timeout : DEFAULT_GIT_FILTER_TIMEOUT_SECONDS;

	try {
		child.stdout?.on("data", (chunk: Buffer) => {
			totalStdoutBytes += chunk.length;
			if (overflowStream) {
				writeOverflowChunk(chunk);
				return;
			}
			stdoutChunks.push(chunk);
			retainedStdoutBytes += chunk.length;
			if (retainedStdoutBytes > maxRetainedBytes) {
				overflowPath = join(
					scopedOutputDirectory ?? getProcessWorkRun(getAgentDir(), "outputs", "git").path,
					`pi-git-${randomBytes(8).toString("hex")}.log`,
				);
				overflowStream = createSafeWriteStream(overflowPath, recordOverflowWriteError);
				writeOverflowChunk(Buffer.concat(stdoutChunks));
			}
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderrChunks.push(chunk);
			retainedStderrBytes += chunk.length;
			while (retainedStderrBytes > MAX_RETAINED_GIT_STDERR_BYTES && stderrChunks.length > 1) {
				retainedStderrBytes -= stderrChunks.shift()?.length ?? 0;
			}
		});
		const terminal = await waitForChildProcessWithTermination(child, {
			signal: options?.signal,
			timeoutMs: timeoutSeconds * 1000,
			killGraceMs: GIT_FILTER_KILL_GRACE_MS,
		});
		if (terminal.reason === "aborted") throw new Error("aborted");
		if (terminal.reason === "timeout") throw new Error(`timeout:${timeoutSeconds}`);
		const status = terminal.code;
		const stdoutBuffer = Buffer.concat(stdoutChunks);
		const stderrBuffer = Buffer.concat(stderrChunks);
		if (overflowStream !== undefined && overflowPath !== undefined) {
			if (stderrBuffer.length > 0 && overflowWriteError === undefined && !overflowStream.writableEnded) {
				writeOverflowChunk("\n--- stderr ---\n");
				writeOverflowChunk(stderrBuffer);
			}
			await endOverflowStream();
			if (overflowWriteError !== undefined) {
				// Spill failed (e.g. disk full): disclose the loss instead of pointing
				// consumers at a broken artifact, and keep the retained head usable.
				return {
					stdout: stdoutBuffer.toString("utf-8"),
					stderr: `${stderrBuffer.toString("utf-8")}\n[git output overflow spill failed: ${overflowWriteError.message}; output beyond the retained head was lost]`,
					status,
				};
			}
			overflowPublished = true;
			return {
				stdout: stdoutBuffer.toString("utf-8"),
				stderr: stderrBuffer.toString("utf-8"),
				status,
				overflow: { fullOutputPath: overflowPath, totalBytes: totalStdoutBytes },
			};
		}
		return {
			stdout: stdoutBuffer.toString("utf-8"),
			stderr: stderrBuffer.toString("utf-8"),
			status,
			rawBytes: Buffer.concat([stderrBuffer, stdoutBuffer]),
		};
	} finally {
		untrackDetachedChild(child);
		overflowStream?.off("drain", releaseOverflowBackpressure);
		releaseOverflowBackpressure();
		try {
			await endOverflowStream();
		} finally {
			if (overflowPath !== undefined && !overflowPublished) {
				try {
					rmSync(overflowPath, { force: true });
				} catch {
					// Managed work-run retention remains the fallback for an OS-level removal failure.
				}
			}
		}
	}
}

export type GitTailStage = { kind: "head" | "tail"; lines: number } | { kind: "cat" };

export type GitCommandClassification =
	| { eligible: false }
	| {
			eligible: true;
			subcommand: string;
			globalOptions: string[];
			subcommandArgs: string[];
			localEnv: Record<string, string>;
			/** `cd <path> &&` before the git invocation: replayed into the shell session before the filtered run. */
			cwdPrefix?: string;
			/** A final `| head -N`, `| tail -N` or `| cat` stage, applied to the filtered output. */
			tailStage?: GitTailStage;
	  };

const INELIGIBLE: GitCommandClassification = { eligible: false };

/** `head -N`, `head -n N`, `tail -N`, `tail -n N`, or a bare `cat`: stages that only bound or pass output. */
function parseGitTailStage(args: string[]): GitTailStage | undefined {
	const name = args[0];
	if (name === "cat" && args.length === 1) return { kind: "cat" };
	if (name !== "head" && name !== "tail") return undefined;
	let lines: number | undefined;
	if (args.length === 2) {
		const match = args[1].match(/^-n?(\d+)$/u);
		if (match) lines = Number.parseInt(match[1], 10);
	} else if (args.length === 3 && args[1] === "-n" && /^\d+$/u.test(args[2])) {
		lines = Number.parseInt(args[2], 10);
	} else if (args.length === 1) {
		lines = 10;
	}
	if (lines === undefined || lines <= 0) return undefined;
	return { kind: name, lines };
}

/** Apply a classified tail stage to filtered text the way the shell would to raw text. */
export function applyGitTailStage(output: string, stage: GitTailStage | undefined): string {
	if (!stage || stage.kind === "cat") return output;
	const trailingNewline = output.endsWith("\n");
	const lines = (trailingNewline ? output.slice(0, -1) : output).split("\n");
	const kept = stage.kind === "head" ? lines.slice(0, stage.lines) : lines.slice(-stage.lines);
	if (kept.length === lines.length) return output;
	return `${kept.join("\n")}${trailingNewline || kept.length > 0 ? "\n" : ""}`;
}

/**
 * Decide whether a bash command is a git invocation the filter can run directly. Accepted shapes:
 * `[cd <path> &&] [ENV=…] git [global options] <subcommand> [args] [| head -N | tail -N | cat]`.
 * Anything the shell would interpret (expansions, globs, redirects, other pipelines or chains) is
 * left to the shell so the filtered run can never diverge from what the model asked for.
 */
export function classifyGitCommand(command: string, parentEnv?: NodeJS.ProcessEnv): GitCommandClassification {
	if (hasShellOnlySyntax(command)) return INELIGIBLE;
	const sequence = parseShellCommandSequence(command);
	if (!sequence) return INELIGIBLE;
	let stage = 0;
	let cwdPrefix: string | undefined;
	if (isChangeDirectoryInvocation(sequence.invocations[0] ?? [])) {
		if (sequence.connectors[0] !== "&&") return INELIGIBLE;
		cwdPrefix = sequence.invocations[0][1];
		stage = 1;
	}
	const core = sequence.invocations[stage];
	if (!core || core.length === 0) return INELIGIBLE;
	let tailStage: GitTailStage | undefined;
	const connector = sequence.connectors[stage];
	if (connector !== undefined) {
		if (connector !== "|" || sequence.connectors.length !== stage + 1) return INELIGIBLE;
		tailStage = parseGitTailStage(sequence.invocations[stage + 1] ?? []);
		if (!tailStage) return INELIGIBLE;
	}
	const envVars: Record<string, string> = {};
	let index = 0;
	const envPattern = /^([a-zA-Z_][a-zA-Z0-9_]*)=(.*)$/u;
	while (index < core.length) {
		const match = core[index].match(envPattern);
		if (!match) break;
		envVars[match[1]] = match[2];
		index++;
	}
	const coreCommandTokens = core.slice(index);
	if (coreCommandTokens.length === 0) return INELIGIBLE;
	const toolFilterDisabled =
		process.env.PI_TOOL_FILTER_DISABLED === "1" ||
		parentEnv?.PI_TOOL_FILTER_DISABLED === "1" ||
		envVars.PI_TOOL_FILTER_DISABLED === "1";
	const gitFilterDisabled =
		process.env.PI_GIT_FILTER_DISABLED === "1" ||
		parentEnv?.PI_GIT_FILTER_DISABLED === "1" ||
		envVars.PI_GIT_FILTER_DISABLED === "1";
	if (toolFilterDisabled || gitFilterDisabled) return INELIGIBLE;
	const envKeys = Object.keys(envVars).filter(
		(key) => key !== "PI_TOOL_FILTER_DISABLED" && key !== "PI_GIT_FILTER_DISABLED",
	);
	if (envKeys.length > 0) return INELIGIBLE;
	const cmdName = coreCommandTokens[0];
	if (cmdName !== "git") return INELIGIBLE;
	let idx = 1;
	const globalOptions: string[] = [];
	while (idx < coreCommandTokens.length) {
		const token = coreCommandTokens[idx];
		if (token === "-C" || token === "-c" || token === "--git-dir" || token === "--work-tree") {
			if (idx + 1 >= coreCommandTokens.length) return INELIGIBLE;
			globalOptions.push(token, coreCommandTokens[idx + 1]);
			idx += 2;
		} else if (token.startsWith("--git-dir=") || token.startsWith("--work-tree=")) {
			globalOptions.push(token);
			idx++;
		} else if (
			token === "--no-pager" ||
			token === "--no-optional-locks" ||
			token === "--bare" ||
			token === "--literal-pathspecs"
		) {
			globalOptions.push(token);
			idx++;
		} else {
			break;
		}
	}
	if (idx === coreCommandTokens.length) return INELIGIBLE;
	const subcommand = coreCommandTokens[idx];
	const subcommandArgs = coreCommandTokens.slice(idx + 1);
	if (!gitHandler(subcommand, subcommandArgs)) return INELIGIBLE;
	return {
		eligible: true,
		subcommand,
		globalOptions,
		subcommandArgs,
		localEnv: envVars,
		...(cwdPrefix !== undefined ? { cwdPrefix } : {}),
		...(tailStage !== undefined ? { tailStage } : {}),
	};
}

/** Decide eligibility before a prefix can move the shell. Only the shell can report where a cd landed. */
export function prepareFilteredGit(
	command: string,
	cwd: string,
	options: GitFilterOptions & { sessionKey?: string; platform?: NodeJS.Platform; hostCwd?: string },
) {
	const git = classifyGitCommand(command, options.environment);
	if (!git.eligible) return undefined;
	const { subcommand, globalOptions, subcommandArgs, cwdPrefix, tailStage } = git;
	const { sessionKey, platform = process.platform } = options;
	const directory =
		sessionKey === undefined
			? cwd
			: platform === "win32"
				? resolveEffectiveCwd(getOrCreateWindowsShellState(sessionKey), options.hostCwd ?? cwd)
				: (acquireShellSessionLanes(sessionKey).currentCwd ?? cwd);
	return {
		directory,
		cd: cwdPrefix === undefined ? undefined : { command: `cd ${shellWord(cwdPrefix)}`, path: cwdPrefix },
		tailStage,
		run: (where: string) => executeFilteredGit(where, subcommand, globalOptions, subcommandArgs, options),
	};
}

export function detectGitState(gitDir: string): string[] {
	const states: string[] = [];
	if (!gitDir) return states;
	if (existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"))) {
		states.push("rebase in progress");
	}
	if (existsSync(join(gitDir, "MERGE_HEAD"))) states.push("merge in progress");
	if (existsSync(join(gitDir, "CHERRY_PICK_HEAD"))) states.push("cherry-pick in progress");
	if (existsSync(join(gitDir, "REVERT_HEAD"))) states.push("revert in progress");
	if (existsSync(join(gitDir, "BISECT_LOG"))) states.push("bisect in progress");
	if (existsSync(join(gitDir, "applying"))) states.push("am in progress");
	return states;
}

type GitHandler = (
	cwd: string,
	globalOptions: string[],
	args: string[],
	options?: GitFilterOptions,
) => Promise<FilterResult>;

const handleStatus: GitHandler = async (cwd, globalOptions, args, options) => {
	const isSimple =
		args.length === 0 || args.every((arg) => arg === "-s" || arg === "--short" || arg === "-b" || arg === "--branch");

	if (!isSimple) {
		const res = await runGitQuery(cwd, globalOptions, ["status", ...args], options);
		if (res.status !== 0) return queryFailure(res);
		const cleanedLines = res.stdout
			.split("\n")
			.map((line) => line.trimEnd())
			.filter((line) => line.length > 0 && !line.trim().startsWith("(use "));
		const output = cleanedLines.join("\n");
		return resultFromQuery(res, output || "success", 0);
	}

	const res = await runGitQuery(cwd, globalOptions, ["status", "--porcelain=v1", "-b"], options);
	let rawOut = rawText(res);
	if (res.status !== 0) {
		if (rawOut.includes("not a git repository")) rawOut = "fatal: not a git repository";
		return queryFailure(res, rawOut, rawOut.trim());
	}

	const lines = res.stdout.split("\n").filter((line) => line.trim().length > 0);
	let branchLine = "";
	const fileLines: string[] = [];
	for (const line of lines) {
		if (line.startsWith("##")) {
			branchLine = line;
		} else {
			fileLines.push(line);
		}
	}

	let statePrefix = "";
	const gitDirRes = await runGitQuery(cwd, globalOptions, ["rev-parse", "--git-dir"], options);
	if (gitDirRes.status === 0) {
		const gitDir = resolve(cwd, gitDirRes.stdout.trim());
		const states = detectGitState(gitDir);
		if (states.length > 0) statePrefix = `[${states.join(", ")}]\n`;
	}

	if (branchLine.includes("HEAD (no branch)")) {
		const headHashRes = await runGitQuery(cwd, globalOptions, ["rev-parse", "--short", "HEAD"], options);
		const hash = headHashRes.status === 0 ? headHashRes.stdout.trim() : "unknown";
		branchLine = `## HEAD (detached at ${hash})`;
	}

	if (fileLines.length === 0) {
		return resultFromQuery(res, `${statePrefix}${branchLine}\nnothing to commit, working tree clean`, 0);
	}
	return resultFromQuery(res, `${statePrefix}${branchLine}\n${fileLines.join("\n")}`, 0);
};

const STAT_FLAGS = new Set([
	"--stat",
	"--numstat",
	"--shortstat",
	"--summary",
	"--name-only",
	"--name-status",
	"--check",
]);

function isPrettyFormat(arg: string): boolean {
	return arg.startsWith("--pretty") || arg.startsWith("--format") || arg === "--oneline";
}

const COMMIT_METADATA = /^(?:Author|Date|Merge):/u;

function shortCommit(line: string): string {
	return line.replace(/^commit ([0-9a-f]{7})[0-9a-f]+/, "commit $1");
}

const handleLog: GitHandler = async (cwd, globalOptions, args, options) => {
	const hasLimit = args.some(
		(arg) => /^-n\d+$/.test(arg) || arg === "-n" || /^-?\d+$/.test(arg) || arg.startsWith("--max-count"),
	);
	const hasPretty = args.some(isPrettyFormat);

	const logArgs = hasLimit ? ["log", ...args] : ["log", "-n", "10", "--no-merges", ...args];
	const res = await runGitQuery(cwd, globalOptions, logArgs, options);
	if (hasPretty) return resultFromQuery(res);
	if (res.status !== 0) return queryFailure(res);

	const commits = res.stdout.split(/(?=^commit [0-9a-f]{7,40})/m).filter((commit) => commit.trim().length > 0);
	const compactedCommits: string[] = [];
	const trailerPrefixes = [
		"Signed-off-by:",
		"Co-authored-by:",
		"Reported-by:",
		"Reviewed-by:",
		"Tested-by:",
		"Suggested-by:",
		"CC:",
	];

	for (const commit of commits) {
		const lines = commit.split("\n");
		const commitLine = lines[0];
		if (!commitLine) continue;
		const bodyLines: string[] = [];
		for (let i = 1; i < lines.length; i++) {
			const line = lines[i];
			const trimmed = line.trim();
			if (!trimmed) continue;
			if (COMMIT_METADATA.test(line)) continue;
			if (trailerPrefixes.some((prefix) => trimmed.startsWith(prefix))) continue;
			bodyLines.push(line);
		}
		const displayBody = bodyLines.slice(0, 3).map((line) => unicodeTruncate(line, 160));
		const omitted = bodyLines.length - displayBody.length;
		if (omitted > 0) displayBody.push(`    ... (${omitted} lines omitted)`);
		compactedCommits.push(`${shortCommit(commitLine)}\n${displayBody.join("\n")}`);
	}

	return resultFromQuery(res, compactedCommits.join("\n\n"), 0);
};

export function compactDiff(diffOutput: string, maxLines = 150): { compacted: string; truncated: boolean } {
	const lines = diffOutput.split("\n");
	const output: string[] = [];
	let linesCount = 0;
	let truncated = false;
	let contextBuffer: string[] = [];
	let trailingContextRemaining = 0;

	for (const line of lines) {
		if (linesCount >= maxLines) {
			truncated = true;
			break;
		}
		if (
			line.startsWith("diff --git") ||
			line.startsWith("--- ") ||
			line.startsWith("+++ ") ||
			line.startsWith("index ")
		) {
			contextBuffer = [];
			trailingContextRemaining = 0;
			output.push(line);
			linesCount++;
			continue;
		}
		if (line.startsWith("@@ ")) {
			contextBuffer = [];
			trailingContextRemaining = 0;
			output.push(line);
			linesCount++;
			continue;
		}
		if (line.startsWith("+") || line.startsWith("-")) {
			for (const ctx of contextBuffer) {
				if (linesCount >= maxLines) {
					truncated = true;
					break;
				}
				output.push(ctx);
				linesCount++;
			}
			contextBuffer = [];
			if (truncated) break;
			output.push(line);
			linesCount++;
			trailingContextRemaining = 3;
			continue;
		}
		if (line.startsWith(" ")) {
			if (trailingContextRemaining > 0) {
				output.push(line);
				linesCount++;
				trailingContextRemaining--;
			} else {
				contextBuffer.push(line);
				if (contextBuffer.length > 3) contextBuffer.shift();
			}
		} else {
			output.push(line);
			linesCount++;
		}
	}

	return { compacted: output.join("\n"), truncated };
}

const handleDiff: GitHandler = async (cwd, globalOptions, args, options) => {
	const cleanArgs = [...args];
	const noCompactIndex = cleanArgs.indexOf("--no-compact");
	const optOut = noCompactIndex !== -1;
	if (optOut) cleanArgs.splice(noCompactIndex, 1);

	const isStatOnly = cleanArgs.some((arg) => STAT_FLAGS.has(arg));
	if (optOut || isStatOnly) {
		const res = await runGitQuery(cwd, globalOptions, ["diff", ...cleanArgs], options);
		return resultFromQuery(res);
	}

	const hasDoubleDash = cleanArgs.includes("--");
	if (!hasDoubleDash) {
		const pathIdx = cleanArgs.findIndex((arg) => {
			if (arg.startsWith("-")) return false;
			if (!(arg.includes("/") || arg.includes(".") || existsSync(join(cwd, arg)))) return false;
			return existsSync(resolve(cwd, arg));
		});
		if (pathIdx !== -1) cleanArgs.splice(pathIdx, 0, "--");
	}

	const statRes = await runGitQuery(cwd, globalOptions, ["diff", "--stat", ...cleanArgs], options);
	if (statRes.status !== 0) return queryFailure(statRes);
	const diffRes = await runGitQuery(cwd, globalOptions, ["diff", ...cleanArgs], options);
	if (diffRes.status !== 0) return queryFailure(diffRes);

	const { compacted, truncated } = compactDiff(diffRes.stdout);
	let output = `${statRes.stdout.trimEnd()}\n\n${compacted}`.trim();
	if (truncated) output += "\n\n[Diff truncated. Re-run with: git diff --no-compact]";
	return resultFromQuery(diffRes, output, 0, diffRes.stdout);
};

const handleShow: GitHandler = async (cwd, globalOptions, args, options) => {
	const hasStatOnly = args.some((arg) => STAT_FLAGS.has(arg));
	const hasPretty = args.some(isPrettyFormat);
	const hasBlob = args.some((arg) => !arg.startsWith("-") && arg.includes(":"));
	const showRes = await runGitQuery(cwd, globalOptions, ["show", ...args], options);
	if (hasStatOnly || hasPretty || hasBlob) return resultFromQuery(showRes);
	if (showRes.status !== 0) return queryFailure(showRes);

	const lines = showRes.stdout.split("\n");
	const diffStart = lines.findIndex((line) => line.startsWith("diff --git"));
	const headerLines = diffStart === -1 ? lines : lines.slice(0, diffStart);
	const diffLines = diffStart === -1 ? [] : lines.slice(diffStart);
	const shortSummary = headerLines
		.filter((line) => line.trim() && !COMMIT_METADATA.test(line))
		.slice(0, 4)
		.map((line) => unicodeTruncate(shortCommit(line), 160));
	const { compacted, truncated } = compactDiff(diffLines.join("\n"));
	let output = shortSummary.join("\n");
	if (compacted.trim()) output += `\n\n${compacted}`;
	if (truncated) output += "\n\n[Diff truncated.]";
	return resultFromQuery(showRes, output.trim(), 0);
};

const handleAdd: GitHandler = async (cwd, globalOptions, args, options) => {
	const passthrough = args.length === 0;
	const addRes = await runGitQuery(cwd, globalOptions, ["add", ...args], options);
	if (passthrough) return resultFromQuery(addRes, rawText(addRes, true).trim());
	const rawOut = rawText(addRes);
	if (addRes.status !== 0) return queryFailure(addRes, rawOut);
	const statRes = await runGitQuery(cwd, globalOptions, ["diff", "--cached", "--stat"], options);
	if (statRes.status === 0 && statRes.stdout.trim().length > 0) {
		return resultFromQuery(statRes, `Staged changes:\n${statRes.stdout.trim()}`, 0);
	}
	return resultFromQuery(addRes, rawOut.trim() || "Successfully staged.", 0, rawOut);
};

async function runCombinedQuery(
	cwd: string,
	globalOptions: string[],
	argv: string[],
	options: GitFilterOptions | undefined,
	summarize: (rawOut: string, stdout: string) => string,
): Promise<FilterResult> {
	const res = await runGitQuery(cwd, globalOptions, argv, options);
	const rawOut = rawText(res, true);
	if (res.status !== 0) return queryFailure(res, rawOut);
	return resultFromQuery(res, summarize(rawOut, res.stdout), 0, rawOut);
}

const handleCommit: GitHandler = (cwd, globalOptions, args, options) => {
	return runCombinedQuery(cwd, globalOptions, ["commit", ...args], options, (rawOut) => {
		if (rawOut.includes("nothing to commit") || rawOut.includes("working tree clean"))
			return "nothing to commit, working tree clean";
		return firstNonblankLine(rawOut) || "Committed successfully.";
	});
};

const handlePush: GitHandler = async (cwd, globalOptions, args, options) => {
	const res = await runGitQuery(cwd, globalOptions, ["push", ...args], options);
	const rawOut = rawText(res, true);
	const outputLines = rawOut
		.split("\n")
		.map((line) => line.trimEnd())
		.filter((line) => {
			const trimmed = line.trim();
			if (!trimmed) return false;
			return !["Writing objects:", "Counting objects:", "Delta compression", "Compressing objects:", "Total "].some(
				(prefix) => trimmed.startsWith(prefix),
			);
		});
	if (res.status !== 0) return queryFailure(res, rawOut, outputLines.join("\n"));
	if (outputLines.some((line) => line.includes("Everything up-to-date"))) {
		return resultFromQuery(res, "Everything up-to-date.", 0, rawOut);
	}
	// Git's report as git words it, without its progress lines: the remote's messages, the destination and every ref the
	// push updated, so a push of several refs names them all and the host reads what it pushed from them (`pushedRefs`).
	const output = outputLines.length > 0 ? outputLines.join("\n") : "Push successful.";
	return resultFromQuery(res, output, 0, rawOut);
};

function summarizePull(rawOut: string): string {
	if (rawOut.includes("Already up to date.")) return "Already up to date.";
	const lines = rawOut.split("\n");
	const summary = lines.filter(
		(line) => line.includes("Fast-forward") || line.includes("file changed") || line.includes("files changed"),
	);
	return summary.join("\n") || "Pull successful.";
}

function summarizeFetch(rawOut: string): string {
	const refs = rawOut
		.split("\n")
		.filter((line) => line.includes("[new branch]") || line.includes("[new tag]") || line.includes("->"));
	return refs.length ? `Fetched:\n${refs.map((line) => line.trim()).join("\n")}` : "Fetch successful (no new refs).";
}

const handleBranch: GitHandler = async (cwd, globalOptions, args, options) => {
	if (args.includes("--show-current")) {
		const res = await runGitQuery(cwd, globalOptions, ["branch", "--show-current"], options);
		return resultFromQuery(res, res.stdout.trim());
	}
	const isWrite = args.some(
		(arg) =>
			arg === "-d" || arg === "-D" || arg === "-m" || arg === "-M" || (!arg.startsWith("-") && args.length === 1),
	);
	const query = isWrite ? ["branch", ...args] : ["branch", "--no-color", ...args];
	const res = await runGitQuery(cwd, globalOptions, query, options);
	const rawOut = rawText(res);
	if (res.status !== 0) return queryFailure(res, rawOut);
	if (isWrite) return resultFromQuery(res, rawOut.trim() || "Branch updated successfully.", 0, rawOut);
	const lines = res.stdout.split("\n").filter((line) => line.trim().length > 0);
	const remoteBranches = lines.filter((line) => line.includes("remotes/"));
	const localBranches = lines.filter((line) => !line.includes("remotes/"));
	const remoteDisplay = remoteBranches.slice(0, 5);
	const omitted = remoteBranches.length - remoteDisplay.length;
	if (omitted > 0) remoteDisplay.push(`  remotes/... (${omitted} more remote branches)`);
	return resultFromQuery(res, [...localBranches, ...remoteDisplay].join("\n"), 0, rawOut);
};

const handleStash: GitHandler = async (cwd, globalOptions, args, options) => {
	const sub = args[0] || "push";
	const res = await runGitQuery(cwd, globalOptions, ["stash", ...args], options);
	const rawOut = rawText(res);
	if (res.status !== 0) return queryFailure(res, rawOut);
	if (sub === "list") return resultFromQuery(res, res.stdout.trim() || "No stashes found.", 0, rawOut);
	if (sub === "show") {
		const { compacted, truncated } = compactDiff(res.stdout);
		return resultFromQuery(res, `${compacted.trim()}${truncated ? "\n\n[Diff truncated.]" : ""}`, 0, rawOut);
	}
	if (res.stdout.includes("No local changes to save"))
		return resultFromQuery(res, "No local changes to save.", 0, rawOut);
	return resultFromQuery(res, firstNonblankLine(res.stdout) || "Stash successful.", 0, rawOut);
};

const handleWorktree: GitHandler = (cwd, globalOptions, args, options) => {
	const list = (args[0] || "list") === "list";
	const argv = list ? ["worktree", "list"] : ["worktree", ...args];
	return runCombinedQuery(cwd, globalOptions, argv, options, (rawOut, stdout) => {
		if (!list) return rawOut.trim();
		const home = process.env.HOME || "";
		return stdout
			.split("\n")
			.map((line) => (home && line.startsWith(home) ? `~${line.slice(home.length)}` : line))
			.join("\n")
			.trim();
	});
};

function combinedCommand(command: string, summarize: (rawOut: string) => string): [string, GitHandler] {
	const handler: GitHandler = (cwd, globalOptions, args, options) =>
		runCombinedQuery(cwd, globalOptions, [command, ...args], options, summarize);
	return [command, handler];
}

const GIT_HANDLERS = new Map<string, GitHandler>([
	["status", handleStatus],
	["log", handleLog],
	["diff", handleDiff],
	["show", handleShow],
	["add", handleAdd],
	["push", handlePush],
	combinedCommand("pull", summarizePull),
	["branch", handleBranch],
	combinedCommand("fetch", summarizeFetch),
	["stash", handleStash],
	["worktree", handleWorktree],
]);

function gitHandler(subcommand: string, args: string[]): GitHandler | undefined {
	if (subcommand === "commit") {
		for (const arg of args) {
			if (arg === "--") break;
			if (arg === "-m" || arg === "-F" || /^--(?:message|file)(?:=|$)/u.test(arg)) return handleCommit;
		}
		return undefined;
	}
	return GIT_HANDLERS.get(subcommand);
}

export async function executeFilteredGit(
	cwd: string,
	subcommand: string,
	globalOptions: string[],
	subcommandArgs: string[],
	options?: GitFilterOptions,
): Promise<FilterResult> {
	const handler = gitHandler(subcommand, subcommandArgs);
	return handler ? handler(cwd, globalOptions, subcommandArgs, options) : { output: "", exitCode: -100, rawOut: "" };
}
