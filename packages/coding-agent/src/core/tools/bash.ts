import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import { Container, Text, truncateToWidth } from "@caupulican/pi-tui";
import { spawn } from "child_process";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { Agent } from "../../kernel/index.ts";
import type { SessionManager } from "../../kernel/node.ts";
import { createSilenceWatchdog } from "../../kernel/reliability/index.ts";
import type { BashSpawnContext, BashSpawnHook } from "../../kernel/tool-catalog-port.ts";
import { type AgentTool, AgentToolExecutionError } from "../../kernel/types.ts";
import type { ExecutionPathFlavor } from "../../kernel/utils/paths.ts";
import { sha256Base64Url } from "../../kernel/utils/sha256.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize } from "../../kernel/utils/truncate.ts";
import { keyHint } from "../../presentation/keybinding-hints.ts";
import { theme } from "../../presentation/theme-model.ts";
import { truncateToVisualLines } from "../../presentation/visual-truncate.ts";
import { createPowerShellHostEnvironment, POWERSHELL_7_GUARD } from "../../utils/powershell-session-protocol.ts";
import { waitForOwnedProcessTreeWithTermination } from "../../utils/process-group-wait.ts";
import {
	createShellCompletionMarkerFilter,
	getPlatformShellToolName,
	getShellConfig,
	getShellEnv,
	missingWorkingDirectoryMessage,
	type PlatformShellToolName,
	type ShellSessionContext,
	trackDetachedChild,
	untrackDetachedChild,
} from "../../utils/shell.ts";
import type { ManagedToolResolver } from "../../utils/tools-manager.ts";
import type { ToolDefinition, ToolRenderResultOptions } from "../extensions/types.ts";
import type { SettingsManager } from "../settings/settings-manager.ts";
import { classifyCommandFamily, isAdHocInterpreterProbe } from "../util/command-family.ts";
import { releaseExclusiveHold, withExclusiveMutationBarrier } from "../util/file-mutation-queue.ts";
import { classifyShellVerificationCommand } from "../util/shell-test-command.ts";
import { TestVerificationOutput } from "../util/test-verification-output.ts";
import { bashBackgroundArguments } from "./bash-background.ts";
import { createBashRouteServer } from "./bash-route-serve.ts";
import {
	type FileFailureRecoveryAuthority,
	selectFileFailureRecoveryAuthority,
	WORKSPACE_MUTATED_RECOVERY_TARGET_KIND,
	workspaceRecoveryTarget,
} from "./file-failure-recovery.ts";
import { prepareFilteredGit } from "./git-filter.ts";
import { prepareFilteredGitDisplay } from "./git-filter-display.ts";
import { prepareManagedShellEnvironment } from "./managed-shell-preparation.ts";
import { OutputAccumulator } from "./output-accumulator.ts";
import { loadToolOutputReducers, outputReductionEnabled } from "./output-reducers.ts";
import {
	createReductionProjector,
	formatOutputReductionNotice,
	type OutputReductionToolOptions,
	resolveOutputReductionLevel,
} from "./output-reduction.ts";
import { traceToolCalls } from "./read.ts";
import { getTextOutput, invalidArgText, str } from "./render-utils.ts";
import {
	type BashExitDetails,
	type BashOperations,
	type BashToolDetails,
	type BashToolInput,
	bashSchema,
	DEFAULT_COMMAND_TIMEOUT_SECONDS,
	MAX_COMMAND_TIMEOUT_SECONDS,
} from "./schemas/bash.ts";
import {
	assessShellSearchScope,
	BROAD_SEARCH_OUTPUT_ROUTE,
	formatBashExitAnnotations,
	formatBroadSearchOutput,
} from "./search-command-guard.ts";
import { routeShellContract, type ShellContractRoute } from "./shell-contract-router.ts";
import { acquireShellSessionLanes } from "./shell-lane-pool.ts";
import {
	boundShellOutputProjection,
	createShellOutputProjector,
	type ShellOutputProjection,
	type ShellOutputProjectorLike,
	settleShellOutputProjection,
	shellOutputProjectionDetails,
	shellOutputProjectionPreview,
	shellOutputProjectionRequiresRaw,
} from "./shell-output-projection.ts";
import { prewarmPowerShell, type ShellPrewarmScheduler, scheduleShellPrewarm } from "./shell-prewarm.ts";
import { acquirePersistentShellSession, buildBashOneShotWire } from "./shell-session.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import {
	createWindowsShellEngineOperations,
	type WindowsShellEngineOptions,
	WindowsShellEngineUnavailableError,
} from "./windows-shell-engine.ts";
import {
	getOrCreateWindowsShellState,
	mergeEffectiveEnv,
	previewEffectiveCwd,
	resolveEffectiveCwd,
} from "./windows-shell-state.ts";

/** Low-level silence bound retained for direct shell-operation consumers. Agent tool calls always pass a wall-clock bound. */
const DEFAULT_COMMAND_SILENCE_MS = 600_000;
const MIN_COMMAND_TIMEOUT_SECONDS = 0.1;
let commandSilenceMsOverride: number | undefined;
let commandTimeoutMsOverride: number | undefined;

/** The command's wall-clock bound. The default bounds a call the agent waits on; a background run blocks nothing, so without an explicit timeout it gets the ceiling instead: long builds and suites finish, and nothing runs unbounded. */
export function resolveCommandTimeoutSeconds(timeout: number | undefined, background = false): number {
	if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) {
		if (background) return MAX_COMMAND_TIMEOUT_SECONDS;
		return (commandTimeoutMsOverride ?? DEFAULT_COMMAND_TIMEOUT_SECONDS * 1000) / 1000;
	}
	return Math.max(MIN_COMMAND_TIMEOUT_SECONDS, Math.min(timeout, MAX_COMMAND_TIMEOUT_SECONDS));
}

function createLocalShellOperations(
	shellName: PlatformShellToolName,
	options?: { shellPath?: string; sessionKey?: string },
): BashOperations {
	// Session key selects the persistent backend; custom shellPath keeps per-command spawning.
	const sessionKey = options?.sessionKey;
	// Single spawn path shared by standalone backends and detached calls on session-keyed backends.
	const execOnce: BashOperations["exec"] = async (command, cwd, { onData, signal, timeout, env }) => {
		const { shell, args } = getShellConfig(options?.shellPath, shellName);
		try {
			await fsAccess(cwd, constants.F_OK);
		} catch {
			throw new Error(missingWorkingDirectoryMessage(cwd, shellName));
		}
		if (signal?.aborted) throw new Error("aborted");

		const shellEnvironment = env ?? getShellEnv();
		const token =
			shellName !== "powershell" && process.platform !== "win32" ? randomBytes(8).toString("hex") : undefined;
		const filter = token ? createShellCompletionMarkerFilter(token, onData) : undefined;
		const hostedCommand =
			shellName === "powershell" ? `${POWERSHELL_7_GUARD}${command}` : buildBashOneShotWire(command, token);
		const child = spawn(shell, [...args, hostedCommand], {
			cwd,
			detached: process.platform !== "win32",
			env: shellName === "powershell" ? createPowerShellHostEnvironment(shellEnvironment) : shellEnvironment,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		trackDetachedChild(child);
		const terminationController = new AbortController();
		const onAbort = () => terminationController.abort();
		let silenceKilled = false;
		const silenceMs = commandSilenceMsOverride ?? DEFAULT_COMMAND_SILENCE_MS;
		const silenceWatchdog =
			(timeout === undefined || timeout <= 0) && silenceMs > 0
				? createSilenceWatchdog({
						silenceMs,
						onSilence: () => {
							silenceKilled = true;
							terminationController.abort();
						},
					})
				: undefined;
		const forward = (sink: (data: Buffer) => void) => (data: Buffer) => {
			silenceWatchdog?.touch();
			sink(data);
		};

		try {
			child.stdout?.on("data", forward(onData));
			child.stderr?.on("data", forward(filter ? filter.push : onData));
			if (signal) {
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
			}
			const terminal = await waitForOwnedProcessTreeWithTermination(child, cwd, {
				signal: terminationController.signal,
				timeoutMs: timeout !== undefined && timeout > 0 ? timeout * 1000 : undefined,
				killGraceMs: 2_000,
			});
			if (signal?.aborted) throw new Error("aborted");
			if (terminal.reason === "timeout") throw new Error(`timeout:${timeout}`);
			if (silenceKilled) throw new Error(`silence:${silenceMs / 1000}`);
			const completionVerified = filter?.isCompleted(terminal.code) ? true : undefined;
			return { exitCode: terminal.code, signal: child.signalCode, initialCwd: cwd, completionVerified };
		} finally {
			filter?.flush();
			silenceWatchdog?.disarm();
			untrackDetachedChild(child);
			if (signal) signal.removeEventListener("abort", onAbort);
		}
	};
	if (sessionKey !== undefined && !options?.shellPath) {
		// POSIX bash owns its cwd via the lane pool; PowerShell cwd belongs to WindowsShellState.
		const poolOwnsCwd = shellName === "bash";
		return {
			exec: async (command, cwd, execOptions) => {
				const { onData, signal, timeout, env, forceCwd, detached } = execOptions;
				const lanes = acquireShellSessionLanes(sessionKey);
				// Detached commands never take a lane and carry the session's exports.
				if (detached === true) return execOnce(lanes.withExports(command), cwd, execOptions);
				try {
					await fsAccess(cwd, constants.F_OK);
				} catch {
					throw new Error(missingWorkingDirectoryMessage(cwd, shellName));
				}
				if (signal?.aborted) throw new Error("aborted");
				// Start each command where the pool currently stands unless forceCwd is set.
				const laneCwd = poolOwnsCwd && forceCwd !== true ? (lanes.currentCwd ?? cwd) : cwd;
				const silenceMs = commandSilenceMsOverride ?? DEFAULT_COMMAND_SILENCE_MS;
				const hasWallClock = timeout !== undefined && timeout > 0;
				const laneKey = await lanes.pool.acquire(signal);
				try {
					lanes.pool.assertLeased(laneKey);
					const result = await acquirePersistentShellSession(laneKey, shellName).exec(command, laneCwd, {
						onData,
						signal,
						env,
						forceCwd,
						timeoutSeconds: hasWallClock ? timeout : undefined,
						silenceMs: !hasWallClock && silenceMs > 0 ? silenceMs : undefined,
						// Apply exports from other lanes and record any changed by this command.
						exportLedger: lanes.exports,
					});
					// Last completion wins for the shared pool cwd.
					if (poolOwnsCwd && result.cwd) lanes.currentCwd = result.cwd;
					return result;
				} finally {
					lanes.pool.release(laneKey);
				}
			},
		};
	}
	return { exec: execOnce };
}

/** Create bash operations using pi's built-in local shell execution backend. This is useful for extensions that intercept user_bash and still want pi's standard local shell behavior while wrapping or rewriting commands. */
export function createLocalBashOperations(options?: { shellPath?: string; sessionKey?: string }): BashOperations {
	return createLocalShellOperations("bash", options);
}

/** Create PowerShell operations using pi's built-in local execution backend. */
export function createLocalPowerShellOperations(options?: { shellPath?: string; sessionKey?: string }): BashOperations {
	return createLocalShellOperations("powershell", options);
}

/** Create the platform shell backend; on runtime outage falls back to the PowerShell floor when expressible. */
function floorRouteAfterEngineOutage(
	command: string,
	platform: NodeJS.Platform,
	error: unknown,
): Extract<ShellContractRoute, { kind: "powershell" }> {
	if (!(error instanceof WindowsShellEngineUnavailableError)) throw error;
	const floor = routeShellContract(command, platform, { pythonEngine: false });
	if (floor.kind !== "powershell") {
		const refusal = floor.kind === "unsupported" ? floor.error : `The floor does not route ${floor.kind} commands.`;
		throw new Error(`${error.message} This command needs the engine: ${refusal}`);
	}
	return floor;
}

export function createLocalPlatformShellOperations(
	options: {
		shellPath?: string;
		commandPrefix?: string;
		/** A caller-owned backend (an extension's `user_bash` operations, a remote executor). On Windows it receives the simple-command floor contract and the local engine never runs: the engine executes on this machine, which is exactly what a custom backend replaces. */
		operations?: BashOperations;
		/** Test/embedding hook: the PowerShell-tier backend used beside the engine (engine stays on). */
		floorOperations?: BashOperations;
		sessionKey?: string;
		/** Route complex/state-mutating Bash constructs and portable builtins to the Python engine on Windows. Default: true. */
		pythonEngine?: boolean;
		/** Test/embedding hook: overrides the engine tier's runtime/spawn/state resolution. */
		engineOptions?: WindowsShellEngineOptions;
	} = {},
	platform: NodeJS.Platform = process.platform,
): BashOperations {
	const operations =
		options.operations ??
		options.floorOperations ??
		createLocalShellOperations(getPlatformShellToolName(platform), {
			shellPath: options.shellPath,
			sessionKey: options.sessionKey,
		});
	const pythonEngineEnabled = options.pythonEngine !== false && options.operations === undefined;
	// Fallback tenant key for standalone callers; agent sessions always pass a stable key.
	const engineSessionKey = options.sessionKey ?? `platform-shell-operations:${randomUUID()}`;
	const engineOperations =
		platform === "win32" && pythonEngineEnabled
			? createWindowsShellEngineOperations(engineSessionKey, options.engineOptions)
			: undefined;
	return {
		async exec(command, cwd, execOptions) {
			let resolvedCommand = command;
			let resolvedCwd = cwd;
			let resolvedExecOptions = execOptions;
			if (platform === "win32") {
				let route = routeShellContract(command, platform, { pythonEngine: pythonEngineEnabled });
				if (route.kind === "unsupported") throw new Error(route.error);
				// Floor reads the same WindowsShellState so engine cd/export persist across tiers.
				const state = getOrCreateWindowsShellState(engineSessionKey);
				resolvedCwd = previewEffectiveCwd(state, cwd, execOptions.forceCwd);
				resolvedExecOptions = { ...execOptions, env: mergeEffectiveEnv(state, execOptions.env ?? getShellEnv()) };
				if (route.kind === "python-engine") {
					try {
						if (!engineOperations) throw new Error("Windows shell engine is not configured");
						// Pass raw host cwd so the engine resolves its own cd transition once.
						const engineCommand = options.commandPrefix
							? `${options.commandPrefix}\n${route.command}`
							: route.command;
						return await engineOperations.exec(
							engineCommand,
							execOptions.detached === true ? resolvedCwd : cwd,
							execOptions,
						);
					} catch (error) {
						route = floorRouteAfterEngineOutage(command, platform, error);
					}
				}
				if (route.kind === "powershell") {
					resolvedCommand = route.command;
					if (execOptions.detached !== true) resolvedCwd = resolveEffectiveCwd(state, cwd, execOptions.forceCwd);
				}
			}
			if (options.commandPrefix) resolvedCommand = `${options.commandPrefix}\n${resolvedCommand}`;
			return operations.exec(resolvedCommand, resolvedCwd, resolvedExecOptions);
		},
	};
}

export type { BashSpawnContext, BashSpawnHook };

export interface ShellSessionContextDeps {
	getAgent(): Agent;
	getSessionManager(): Pick<SessionManager, "getSessionId" | "getSessionFile">;
	getSettingsManager(): Pick<SettingsManager, "getExposeSessionEnvironment">;
}

/** Build the live shell session identity (P2k) from the running session: sessionId/file, the CURRENT provider/model/thinkingLevel (read fresh, not snapshotted, so a mid-session /model or /thinking change is reflected on the very next command), and whether the setting allows exposing any of it at all. */
export function buildShellSessionContext(deps: ShellSessionContextDeps): ShellSessionContext {
	const state = deps.getAgent().state;
	return {
		sessionId: deps.getSessionManager().getSessionId(),
		sessionFile: deps.getSessionManager().getSessionFile(),
		provider: state.model.provider,
		model: state.model.id,
		thinkingLevel: state.thinkingLevel,
		exposeSessionEnvironment: deps.getSettingsManager().getExposeSessionEnvironment(),
	};
}

/** Single-quote one argument for the Bash-like contract (the only quoting every tier accepts). */
function shellQuoteArgument(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

/** The last non-empty line a probe printed, trimmed of the line ending the shell added. Undefined when the probe printed nothing at all: a missing answer must stay missing, never be guessed. */
function lastPrintedLine(output: string): string | undefined {
	const lines = output.split(/\r?\n/).filter((line) => line.trim().length > 0);
	return lines.length > 0 ? lines[lines.length - 1].trim() : undefined;
}

export function resolveSpawnContext(
	command: string,
	cwd: string,
	spawnHook?: BashSpawnHook,
	getShellSessionContext?: () => ShellSessionContext,
): BashSpawnContext {
	// Delete-first (getShellEnv) runs before the spawn hook so nested pi never inherits parent identity.
	const baseContext: BashSpawnContext = {
		command,
		cwd,
		env: { ...getShellEnv(undefined, undefined, getShellSessionContext?.()) },
	};
	return spawnHook ? spawnHook(baseContext) : baseContext;
}

export interface BashToolOptions {
	/** Backend path syntax; defaults to the selected platform contract, never inferred from a path. */
	pathFlavor?: ExecutionPathFlavor;
	/** Platform used to choose the default backend and contract router. Defaults to process.platform. */
	platform?: NodeJS.Platform;
	/** Custom operations for command execution (a caller-owned backend). Default: local platform shell. On Windows a custom backend receives the simple-command floor contract and the local engine never runs, since the engine executes on this machine. */
	operations?: BashOperations;
	/** Shared backend identity for exact cross-tool recovery with custom operations. */
	failureRecoveryAuthority?: FileFailureRecoveryAuthority;
	/** Command prefix prepended to every command (for example shell setup commands) */
	commandPrefix?: string;
	/** Optional explicit shell path from settings */
	shellPath?: string;
	/** Hook to adjust command, cwd, or env before execution */
	spawnHook?: BashSpawnHook;
	/** Live shell session identity (P2k), read fresh on every command. Build with `buildShellSessionContext`. Omit to keep PI_SESSION_ID/FILE/PROVIDER/MODEL/REASONING_LEVEL absent entirely (the delete-first step in getShellEnv still applies either way). */
	getShellSessionContext?: () => ShellSessionContext;
	/** Stable key for this agent's persistent shell session. The host passes its per-agent key so the session survives runtime reloads and user `!` commands share it; separately created tool instances (subagents) auto-generate their own key and stay isolated. */
	sessionKey?: string;
	/** Session identity for the shared group lock and the emission-order announcements (see file-mutation-queue.ts). This is deliberately NOT `sessionKey`: a task-directory invocation rebinds `sessionKey` to its own shell lane, while the lock and the announcements it is ordered against belong to the AGENT SESSION. Omitted keeps the process-wide default scope. */
	mutationScope?: string;
	/** Session owner within a shared worktree scope; remains stable when a task rebinds `sessionKey`. */
	mutationAnnouncer?: string;
	/** Host-owned task pin. Each invocation starts in cwd; command-local cd remains available. */
	forceCwd?: boolean;
	/** Route complex/state-mutating Bash constructs and portable builtins to the Python engine on Windows. Default: true. */
	windowsShellPythonEngine?: boolean;
	/** Test/embedding hook: overrides the engine tier's runtime/spawn/state resolution. */
	windowsShellEngineOptions?: WindowsShellEngineOptions;
	/** Start the native Windows PowerShell session during runtime initialization. Default: false. */
	prewarmWindowsShell?: boolean;
	/** Schedule the best-effort Windows engine warm-up; defaults to the host event loop. */
	scheduleWarmup?: ShellPrewarmScheduler;
	/** Test/embedding hook: override the managed directory used for complete command output. */
	outputDirectory?: string;
	/** The saved output is reachable only through this shell (a worker's scratch directory, outside its read tool's grant), so the broad-search notice names shell readers instead of read offsets. */
	outputReadableByShellOnly?: boolean;
	/** Injectable managed-tool resolver for local shell preparation. */
	managedToolResolver?: ManagedToolResolver;
	/** Output reduction switches (settings `toolOutput`); reduction is on at the standard level by default. */
	outputReduction?: OutputReductionToolOptions;
}

/** The exit status every shell result's details carry; a missing signal or bound is stated, not omitted. */
function exitDetails(exitCode: number | null, signal: string | null = null, timedOut = false): BashExitDetails {
	return { exitCode, signal, timedOut };
}

const BASH_PREVIEW_LINES = 5;
const BASH_PREVIEW_BYTES = 8 * 1024;
const BASH_UPDATE_THROTTLE_MS = 100;
const BROAD_SEARCH_MAX_PERSISTED_BYTES = 8 * 1024 * 1024;

type BashResultRenderState = {
	cachedWidth: number | undefined;
	cachedLines: string[] | undefined;
	cachedSkipped: number | undefined;
};

class BashResultRenderComponent extends Container {
	state: BashResultRenderState = {
		cachedWidth: undefined,
		cachedLines: undefined,
		cachedSkipped: undefined,
	};
}

function formatBashCall(
	args: { command?: string; timeout?: number } | undefined,
	shellName: PlatformShellToolName,
): string {
	const command = str(args?.command);
	const timeout = args?.timeout as number | undefined;
	const timeoutSuffix = timeout ? theme.fg("muted", ` (timeout ${timeout}s)`) : "";
	const commandDisplay = command === null ? invalidArgText(theme) : command ? command : theme.fg("toolOutput", "...");
	const prompt = shellName === "powershell" ? "PS>" : "$";
	return theme.fg("toolTitle", theme.bold(`${prompt} ${commandDisplay}`)) + timeoutSuffix;
}

function rebuildBashResultRenderComponent(
	component: BashResultRenderComponent,
	result: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		details?: BashToolDetails;
	},
	options: ToolRenderResultOptions,
	showImages: boolean,
): void {
	const state = component.state;
	component.clear();

	const renderPreview = !options.expanded ? result.details?.preview : undefined;
	let output = (renderPreview ? renderPreview.content : getTextOutput(result as any, showImages)).trim();
	const truncation = result.details?.displayTruncated === undefined ? result.details?.truncation : undefined;
	const fullOutputPath = result.details?.fullOutputPath;
	const fullOutputError = result.details?.fullOutputError;
	if (!options.isPartial && truncation?.truncated && fullOutputPath && output.endsWith("]")) {
		const footerStart = output.lastIndexOf("\n\n[");
		if (footerStart !== -1 && output.slice(footerStart).includes(fullOutputPath)) {
			output = output.slice(0, footerStart).trimEnd();
		}
	}

	if (output) {
		if (options.expanded) {
			const styledOutput = output
				.split("\n")
				.map((line) => theme.fg("toolOutput", line))
				.join("\n");
			component.addChild(new Text(`\n${styledOutput}`, 0, 0));
		} else {
			component.addChild({
				render: (width: number) => {
					if (state.cachedLines === undefined || state.cachedWidth !== width) {
						const preview = truncateToVisualLines(output, BASH_PREVIEW_LINES, width);
						state.cachedLines = preview.visualLines.map((line) => theme.fg("toolOutput", line));
						state.cachedSkipped = (result.details?.preview?.skippedLines ?? 0) + preview.skippedCount;
						state.cachedWidth = width;
					}
					if (state.cachedSkipped && state.cachedSkipped > 0) {
						const hint =
							theme.fg("muted", `... (${state.cachedSkipped} earlier lines,`) +
							` ${keyHint("app.tools.expand", "to expand")})`;
						return ["", truncateToWidth(hint, width, "..."), ...(state.cachedLines ?? [])];
					}
					return ["", ...(state.cachedLines ?? [])];
				},
				invalidate: () => {
					state.cachedWidth = undefined;
					state.cachedLines = undefined;
					state.cachedSkipped = undefined;
				},
			});
		}
	}

	if (truncation?.truncated || fullOutputPath || fullOutputError) {
		const warnings: string[] = [];
		if (fullOutputPath) {
			warnings.push(`Full output: ${fullOutputPath}`);
		} else if (fullOutputError) {
			warnings.push(`Full output unavailable: ${fullOutputError}`);
		}
		if (truncation?.truncated) {
			if (truncation.content.includes("...[middle omitted:")) {
				warnings.push(`Truncated: head+tail preview of ${truncation.totalLines} lines`);
			} else if (truncation.truncatedBy === "lines") {
				warnings.push(`Truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines`);
			} else {
				warnings.push(
					`Truncated: ${truncation.outputLines} lines shown (${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit)`,
				);
			}
		}
		component.addChild(new Text(`\n${theme.fg("warning", `[${warnings.join(". ")}]`)}`, 0, 0));
	}
}

function createShellToolDefinition(
	cwd: string,
	backendShell: PlatformShellToolName,
	contractPlatform: NodeJS.Platform,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined> {
	const toolName = "bash";
	const sessionKey = options?.sessionKey ?? `bash-tool:${randomUUID()}`;
	const mutationScope = options?.mutationScope;
	// Only the host-supplied announcer identifies announced calls; standalone keys stay unowned.
	const mutationAnnouncer = options?.mutationAnnouncer;
	const ops =
		options?.operations ??
		(backendShell === "powershell"
			? createLocalPowerShellOperations({ shellPath: options?.shellPath, sessionKey })
			: createLocalBashOperations({ shellPath: options?.shellPath, sessionKey }));
	const failureRecoveryAuthority = selectFileFailureRecoveryAuthority(
		options?.operations !== undefined,
		options?.failureRecoveryAuthority,
	);
	const commandPrefix = options?.commandPrefix;
	const spawnHook = options?.spawnHook;
	// Family filters require the real backend and no commandPrefix; env/cwd hooks keep them enabled.
	const familyFiltersAllowed = options?.operations === undefined && !commandPrefix;
	// Output reduction runs unless disabled (settings or PI_TOOL_FILTER_DISABLED=1).
	const reductionEnabled = outputReductionEnabled(options?.outputReduction);
	const reductionLevel = () => resolveOutputReductionLevel(options?.outputReduction?.level);
	const reductionOptions = reductionEnabled ? loadToolOutputReducers(cwd, options?.outputReduction) : undefined;
	// Pool cwd tracks where the POSIX shell stands so filtered runs execute there.
	const sessionLanes = acquireShellSessionLanes(sessionKey);
	const routeServer = createBashRouteServer(cwd);
	const routesWindowsContract = contractPlatform === "win32";
	const pathFlavor = options?.pathFlavor ?? (routesWindowsContract ? "win32" : "posix");
	const pythonEngineEnabled = options?.windowsShellPythonEngine !== false && options?.operations === undefined;
	const engineOperations =
		routesWindowsContract && pythonEngineEnabled
			? createWindowsShellEngineOperations(sessionKey, options?.windowsShellEngineOptions)
			: undefined;
	if (options?.prewarmWindowsShell && process.platform === "win32" && routesWindowsContract && !options.operations) {
		const context = () => resolveSpawnContext("", cwd, spawnHook, options.getShellSessionContext);
		if (engineOperations) {
			scheduleShellPrewarm(options.scheduleWarmup, () => engineOperations.prewarm(context().env));
		} else if (backendShell === "powershell" && !options.shellPath) {
			scheduleShellPrewarm(options.scheduleWarmup, () => prewarmPowerShell(sessionLanes.pool, context));
		}
	}
	const contractDescription = options?.forceCwd
		? "Run a command in a persistent shell with a host-pinned working directory: each invocation starts in the pinned directory, and cd inside a command still works. Commands issued together run concurrently on a pool of shells; the working directory is shared across the pool, exported variables persist only within the lane that set them, so prefix later commands explicitly."
		: routesWindowsContract
			? "Run Pi's Bash-like command contract in a persistent per-agent shell session that starts at the project working directory. Every command runs through a bundled shell engine that implements the supported Bash grammar (loops, conditionals, functions, pipelines, redirection, expansion, chaining, cd/export/unset) and runs the real GNU coreutils/findutils/grep/sed/awk from Git for Windows when present; unsupported constructs (job control, process substitution, and similar) fail closed by name. Write ordinary Linux bash (GNU flags, loops, functions, pipes), never PowerShell, and never ask the owner to choose a shell; use literal paths and verify targets before recursive rm/cp/mv. Commands issued together run concurrently on a pool of shells; the working directory is shared across the pool, exported variables persist only within the lane that set them, so prefix later commands explicitly."
			: "Run a Bash command in a persistent per-agent shell session that starts at the project working directory; a timed-out or aborted command resets the session. Commands issued together run concurrently on a pool of shells; the working directory is shared across the pool, exported variables persist only within the lane that set them, so prefix later commands explicitly.";
	return {
		name: toolName,
		label: toolName,
		description: `${contractDescription} Optional timeout is in seconds (default ${DEFAULT_COMMAND_TIMEOUT_SECONDS}, max ${MAX_COMMAND_TIMEOUT_SECONDS}), not milliseconds. Returns stdout and stderr as a head+tail preview within ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB; recognized test runners and large search, compiler and JSON output are reduced to a bounded projection.`,
		promptSnippet: "Run shell commands",
		neverDefer: true,
		parameters: bashSchema,
		backgroundArguments: bashBackgroundArguments,
		failureRecovery: {
			getTimeoutMs: (params) => resolveCommandTimeoutSeconds(params.timeout, params.background === true) * 1000,
			getFailureTargets: (params, failure) =>
				failureRecoveryAuthority &&
				/^exit_-?[1-9]\d*$/.test(failure.failureCode) &&
				!isAdHocInterpreterProbe(typeof params.command === "string" ? params.command : "")
					? [workspaceRecoveryTarget(failureRecoveryAuthority, WORKSPACE_MUTATED_RECOVERY_TARGET_KIND, cwd)]
					: [],
		},
		async execute(
			toolCallId,
			{ command, timeout, broadSearch, fullOutput, repairOf, background }: BashToolInput,
			signal?: AbortSignal,
			onUpdate?,
			_ctx?,
		) {
			if (command.includes("\0")) throw new Error("Shell command cannot contain NUL bytes.");
			const searchScope = assessShellSearchScope(command, cwd);
			// Route broad scans to a managed file instead of refusing them.
			const routeBroadSearchOutput = searchScope.kind === "broad";
			const autoRoutedReason =
				searchScope.kind === "broad" && broadSearch !== BROAD_SEARCH_OUTPUT_ROUTE ? searchScope.reason : undefined;
			// Output-only stage: test projector for recognized runners, else generic reduction pipeline.
			let outputProjector: ShellOutputProjectorLike | undefined =
				routeBroadSearchOutput || fullOutput === true || !reductionEnabled
					? undefined
					: (createShellOutputProjector(command) ??
						createReductionProjector(toolName, command, reductionLevel(), reductionOptions));
			const output = new OutputAccumulator({
				tempFilePrefix: `pi-${toolName}`,
				tempDirectory: options?.outputDirectory,
				persistAllOutput: routeBroadSearchOutput,
				maxPersistedBytes: routeBroadSearchOutput ? BROAD_SEARCH_MAX_PERSISTED_BYTES : undefined,
				windowsCompatibleEncoding: routesWindowsContract,
			});
			const verificationRunners = classifyShellVerificationCommand(command, { cwd, flavor: pathFlavor })?.runners;
			const verificationOutput = verificationRunners ? new TestVerificationOutput(verificationRunners) : undefined;
			let updateTimer: NodeJS.Timeout | undefined;
			let updateDirty = false;
			let lastUpdateAt = 0;

			const emitOutputUpdate = () => {
				if (!onUpdate || !updateDirty) return;
				updateDirty = false;
				lastUpdateAt = Date.now();
				const snapshot = output.previewSnapshot(BASH_PREVIEW_LINES, BASH_PREVIEW_BYTES, {
					persistIfFullTruncated: true,
				});
				if (routeBroadSearchOutput) {
					const notice = snapshot.fullOutputPath
						? `Broad search running. Output is being routed to ${snapshot.fullOutputPath}`
						: "Broad search running. Output is being routed to a managed file";
					onUpdate({
						content: [{ type: "text", text: notice }],
						details: {
							fullOutputPath: snapshot.fullOutputPath,
							fullOutputError: snapshot.fullOutputError,
							persistedOutputTruncated: snapshot.persistedOutputTruncated,
							persistedOutputBytes: snapshot.persistedOutputBytes,
						},
					});
					return;
				}
				const preview = {
					content: snapshot.content.replace(/\r/g, ""),
					skippedLines: Math.max(0, snapshot.truncation.totalLines - snapshot.truncation.outputLines),
				};
				onUpdate({
					content: [{ type: "text", text: preview.content || "" }],
					details: {
						truncation: snapshot.truncation.truncated ? snapshot.truncation : undefined,
						fullOutputPath: snapshot.fullOutputPath,
						fullOutputError: snapshot.fullOutputError,
						preview,
					},
				});
			};

			const clearUpdateTimer = () => {
				if (updateTimer) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
				}
			};

			const scheduleOutputUpdate = () => {
				if (!onUpdate) return;
				updateDirty = true;
				const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
				if (delay <= 0) {
					clearUpdateTimer();
					emitOutputUpdate();
					return;
				}
				updateTimer ??= setTimeout(() => {
					updateTimer = undefined;
					emitOutputUpdate();
				}, delay);
			};

			if (onUpdate) {
				onUpdate({ content: [], details: undefined });
			}

			const handleData = (data: Buffer) => {
				output.append(data);
				verificationOutput?.append(data);
				if (outputProjector) {
					try {
						outputProjector.append(data);
					} catch {
						// Projection is opportunistic. Raw output remains authoritative.
						outputProjector = undefined;
					}
				}
				scheduleOutputUpdate();
			};

			const finishOutput = (persistAlways = false) =>
				output.publishSnapshot(persistAlways, () => {
					clearUpdateTimer();
					emitOutputUpdate();
				});

			const finishProjection = (exitCode: number | null): ShellOutputProjection | undefined => {
				if (!outputProjector) return undefined;
				try {
					return outputProjector.finish(exitCode);
				} catch {
					outputProjector = undefined;
					return undefined;
				}
			};

			const formatOutput = (
				snapshot: Awaited<ReturnType<typeof finishOutput>>,
				emptyText = "(no output)",
				projection?: ShellOutputProjection,
				isNonZeroFailure = false,
			) => {
				const truncation = snapshot.truncation;
				if (routeBroadSearchOutput) {
					const inspectNotice =
						snapshot.fullOutputPath && options?.outputReadableByShellOnly
							? `Inspect it in this shell (sed -n '1,200p' ${shellQuoteArgument(snapshot.fullOutputPath)}, head or grep on that file) or run a narrower search.`
							: "Inspect it with bounded read offsets or a narrower search.";
					return formatBroadSearchOutput({
						content: snapshot.content,
						emptyText,
						truncation,
						fullOutputPath: snapshot.fullOutputPath,
						fullOutputError: snapshot.fullOutputError,
						persistedOutputTruncated: snapshot.persistedOutputTruncated,
						persistedOutputBytes: snapshot.persistedOutputBytes,
						maxPersistedLabel: formatSize(BROAD_SEARCH_MAX_PERSISTED_BYTES),
						autoRoutedReason,
						inspectNotice,
						isNonZeroFailure,
					});
				}
				let text = (projection?.content ?? snapshot.content).replace(/\r/g, "") || emptyText;
				let details: BashToolDetails | undefined;
				const preview = projection
					? shellOutputProjectionPreview(projection, {
							maxLines: BASH_PREVIEW_LINES,
							maxBytes: BASH_PREVIEW_BYTES,
						})
					: output.preview(BASH_PREVIEW_LINES, BASH_PREVIEW_BYTES);
				const fullOutputNotice = snapshot.fullOutputPath
					? `Full output: ${snapshot.fullOutputPath}`
					: snapshot.fullOutputError
						? `Full output unavailable: ${snapshot.fullOutputError}`
						: "Full output unavailable";
				if (truncation.truncated || preview.skippedLines > 0 || projection) {
					details = { preview };
				}
				if (snapshot.fullOutputPath || snapshot.fullOutputError) {
					details = {
						...(details ?? {}),
						fullOutputPath: snapshot.fullOutputPath,
						fullOutputError: snapshot.fullOutputError,
					};
				}
				if (truncation.truncated) {
					details = {
						...(details ?? {}),
						truncation,
						fullOutputPath: snapshot.fullOutputPath,
						fullOutputError: snapshot.fullOutputError,
					};
					if (!projection) {
						const endLine = truncation.totalLines;
						if (truncation.lastLinePartial) {
							const lastLineSize = formatSize(output.getLastLineBytes());
							text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${endLine} (line is ${lastLineSize}). ${fullOutputNotice}]`;
						} else if (truncation.content.includes("...[middle omitted:")) {
							const limitNote =
								truncation.truncatedBy === "bytes" ? ` (${formatSize(DEFAULT_MAX_BYTES)} limit)` : "";
							text += `\n\n[Showing head+tail preview of ${truncation.totalLines} lines${limitNote}. ${fullOutputNotice}]`;
						} else if (truncation.truncatedBy === "lines") {
							const startLine = truncation.totalLines - truncation.outputLines + 1;
							text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. ${fullOutputNotice}]`;
						} else {
							const startLine = truncation.totalLines - truncation.outputLines + 1;
							text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). ${fullOutputNotice}]`;
						}
					}
				}
				if (projection) {
					details = {
						...details,
						outputProjection: shellOutputProjectionDetails(projection),
						displayTruncated: projection.displayTruncated,
					};
					if (projection.displayTruncated) text += "\n\n[Reduced preview truncated; inspect the full raw output.]";
					if (projection.reduction) {
						details.outputReduction = projection.reduction;
						const notice = formatOutputReductionNotice(projection.reduction);
						if (notice) text += `\n\n${notice}`;
					} else {
						const passingNotice =
							projection.collapsedPassingLines > 0
								? ` ${projection.collapsedPassingLines} passing/progress lines collapsed.`
								: "";
						text += `\n\n[Test output filtered: retained ${projection.inputLines - projection.omittedLines} of ${projection.inputLines} lines.${passingNotice} ${fullOutputNotice}]`;
					}
				}
				return { text, details };
			};

			const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;
			// Non-zero exit is the command's observation (operation_outcome), not a tool failure.
			const createExitError = (
				text: string,
				exitCode: number,
				effectiveCwd: string,
				exit: BashExitDetails = exitDetails(exitCode),
				outputSignature = output.getOutputSignature(),
			) => {
				const annotations = formatBashExitAnnotations(
					command,
					exitCode,
					text,
					classifyCommandFamily(command).family === "diagnostics",
				);
				return new AgentToolExecutionError(
					appendStatus(`${text}${annotations}`, `Command exited with code ${exitCode}\ncwd: ${effectiveCwd}`),
					`exit_${exitCode}`,
					outputSignature,
					"operation_outcome",
					exit,
				);
			};
			const effectiveTimeoutSeconds = resolveCommandTimeoutSeconds(timeout, background === true);

			// Shared execution path for the main command and filtered-git cd replay.
			const runInSession = async (
				source: string,
				onData: (data: Buffer) => void,
				execution?: { detached?: boolean; floorCommand?: string },
			) => {
				const detached = execution?.detached === true;
				let backendCommand = source;
				let engineRoute = false;
				let effectiveCwd = cwd;
				if (!routesWindowsContract && detached && !options?.forceCwd) {
					// Detached commands start at the session cwd instead of the project root.
					effectiveCwd = sessionLanes.currentCwd ?? cwd;
				}
				if (routesWindowsContract) {
					const route = routeShellContract(source, contractPlatform, { pythonEngine: pythonEngineEnabled });
					// Tool-authored floorCommand skips model-Bash translation when the router refuses.
					engineRoute = route.kind === "python-engine";
					if (route.kind === "unsupported") {
						if (execution?.floorCommand === undefined) throw new Error(route.error);
						backendCommand = execution.floorCommand;
					} else if (engineRoute) {
						backendCommand = route.command;
					} else {
						backendCommand = execution?.floorCommand ?? route.command;
					}
					// Floor reads the same WindowsShellState so engine cd/export persist across tiers.
					effectiveCwd = previewEffectiveCwd(getOrCreateWindowsShellState(sessionKey), cwd, options?.forceCwd);
				}
				const prepareSpawn = async (backend: string) => {
					// Prepend operator commandPrefix in the target tier's grammar.
					const resolvedCommand = commandPrefix ? `${commandPrefix}\n${backend}` : backend;
					const spawnContext = resolveSpawnContext(
						resolvedCommand,
						effectiveCwd,
						spawnHook,
						options?.getShellSessionContext,
					);
					if (routesWindowsContract) {
						spawnContext.env = mergeEffectiveEnv(getOrCreateWindowsShellState(sessionKey), spawnContext.env);
					}
					if (options?.operations === undefined) {
						spawnContext.env = await prepareManagedShellEnvironment(
							spawnContext.command,
							spawnContext.env,
							options?.managedToolResolver,
						);
					}
					return { resolvedCommand, spawnContext };
				};
				let prepared = await prepareSpawn(backendCommand);
				const execute = (engine: boolean, target: typeof prepared) => {
					if (routesWindowsContract && !engine && !detached) {
						resolveEffectiveCwd(getOrCreateWindowsShellState(sessionKey), cwd, options?.forceCwd);
					}
					// Detached engine starts from previewed state cwd; explicit hook cwd overrides.
					const requestedCwd =
						engine && !detached && target.spawnContext.cwd === effectiveCwd ? cwd : target.spawnContext.cwd;
					return (engine && engineOperations ? engineOperations : ops).exec(
						target.spawnContext.command,
						requestedCwd,
						{
							onData,
							signal,
							timeout: effectiveTimeoutSeconds,
							env: target.spawnContext.env,
							forceCwd: options?.forceCwd,
							detached,
						},
					);
				};
				const runCommand = async () => {
					if (!engineRoute) return execute(false, prepared);
					try {
						return await execute(true, prepared);
					} catch (error) {
						// On engine outage, run tool-authored floorCommand or re-route model text.
						let floorCommand: string;
						if (execution?.floorCommand === undefined) {
							floorCommand = floorRouteAfterEngineOutage(source, contractPlatform, error).command;
						} else {
							if (!(error instanceof WindowsShellEngineUnavailableError)) throw error;
							floorCommand = execution.floorCommand;
						}
						engineRoute = false;
						prepared = await prepareSpawn(floorCommand);
						return execute(false, prepared);
					}
				};
				// Coarse exclusive barrier; background calls release immediately on start via holdId.
				const result = await withExclusiveMutationBarrier(
					async () => {
						if (background === true) releaseExclusiveHold(toolCallId, mutationScope, mutationAnnouncer);
						return runCommand();
					},
					{
						signal,
						holdId: toolCallId,
						...(mutationScope !== undefined ? { scope: mutationScope } : {}),
						...(mutationAnnouncer !== undefined ? { announcer: mutationAnnouncer } : {}),
					},
				);
				const { resolvedCommand, spawnContext } = prepared;
				// Record caller-supplied backend cwd (detached commands never move the session).
				if (options?.operations !== undefined && !routesWindowsContract && !detached && result.cwd) {
					sessionLanes.currentCwd = result.cwd;
				}
				return {
					exitCode: result.exitCode,
					signal: result.signal ?? null,
					cwd: result.cwd,
					spawnCwd: spawnContext.cwd,
					// Stateful adapters report admission cwd explicitly; never guess an unavailable report.
					initialCwd: "initialCwd" in result ? result.initialCwd : spawnContext.cwd,
					verificationCommand: spawnContext.command === resolvedCommand && !commandPrefix ? source : undefined,
				};
			};
			try {
				// Classify on the resolved spawn context: a hook may adjust env or cwd (filters stay on,
				// the filtered run receives that env) or rewrite the command (filters off for this call).
				const filterContext = familyFiltersAllowed
					? resolveSpawnContext(command, cwd, spawnHook, options?.getShellSessionContext)
					: undefined;
				// Plain reads/listings route to the read tool on local POSIX foreground calls.
				if (
					filterContext &&
					filterContext.command === command &&
					background !== true &&
					!routesWindowsContract &&
					pathFlavor === "posix"
				) {
					const routedText = await routeServer({
						command,
						shellCwd: options?.forceCwd ? filterContext.cwd : (sessionLanes.currentCwd ?? filterContext.cwd),
						toolCallId,
						signal,
						mutationScope,
						mutationAnnouncer,
					});
					if (routedText !== undefined) {
						return { content: [{ type: "text", text: routedText }], details: exitDetails(0) };
					}
				}
				if (fullOutput !== true && filterContext && filterContext.command === command) {
					const git = prepareFilteredGit(command, filterContext.cwd, {
						sessionKey: options?.forceCwd ? undefined : sessionKey,
						platform: contractPlatform,
						hostCwd: cwd,
						signal,
						timeout: effectiveTimeoutSeconds,
						environment: filterContext.env,
						outputDirectory: options?.outputDirectory,
					});
					if (git) {
						let gitCwd = git.directory;
						if (git.cd) {
							const cdCommand = git.cd.command;
							const cdChunks: Buffer[] = [];
							const collectCd = (data: Buffer) => cdChunks.push(data);
							const failedCd = async (exitCode: number | null, reportedCwd: string) => {
								for (const chunk of cdChunks) output.append(chunk);
								const snapshot = await finishOutput();
								const { text: cdText } = formatOutput(snapshot, "");
								return createExitError(cdText, exitCode ?? 1, reportedCwd, exitDetails(exitCode));
							};
							if (background === true) {
								// Detached probe reports directory without moving session; PowerShell floor uses its own syntax.
								const probe = await runInSession(`${cdCommand} && pwd`, collectCd, {
									detached: true,
									floorCommand: `Set-Location -LiteralPath '${git.cd.path.replaceAll("'", "''")}'; (Get-Location).Path`,
								});
								const printed = lastPrintedLine(Buffer.concat(cdChunks).toString("utf-8"));
								if (probe.exitCode !== 0) throw await failedCd(probe.exitCode, probe.spawnCwd);
								if (printed === undefined) {
									throw new Error(`The shell reported no working directory for '${cdCommand}'.`);
								}
								gitCwd = printed;
							} else {
								// Foreground cd moves the session even when Git later fails.
								const moved = await runInSession(cdCommand, collectCd);
								const movedCwd = moved.cwd ?? moved.spawnCwd;
								if (moved.exitCode !== 0) throw await failedCd(moved.exitCode, movedCwd);
								gitCwd = movedCwd;
							}
						}
						const res = await git.run(gitCwd);
						const { raw, partial, toolText, fullOutputPath, fullOutputError } = await prepareFilteredGitDisplay(
							res,
							res.exitCode === 0 ? git.tailStage : undefined,
							output,
						);
						if (res.exitCode !== 0) {
							const text = raw ? formatOutput(raw).text : toolText;
							// Spilled queries keep the raw-output signature without writing a second recovery file.
							const retainedSignature = raw ? undefined : sha256Base64Url(res.rawOut);
							throw createExitError(text, res.exitCode, gitCwd, exitDetails(res.exitCode), retainedSignature);
						}
						return {
							content: [{ type: "text", text: toolText }],
							details: {
								...(raw?.truncation.truncated ? { truncation: raw.truncation } : {}),
								...(fullOutputPath ? { fullOutputPath } : {}),
								...(fullOutputError ? { fullOutputError } : {}),
								displayTruncated: partial,
								...exitDetails(res.exitCode),
							},
						};
					}
				}
				let runResult: Awaited<ReturnType<typeof runInSession>>;
				try {
					runResult = await runInSession(command, handleData, { detached: background === true });
				} catch (err) {
					const snapshot = await finishOutput();
					const { text } = formatOutput(snapshot, "");
					if (err instanceof Error && err.message === "aborted") {
						throw new Error(appendStatus(text, "Command aborted"));
					}
					if (err instanceof Error && err.message.startsWith("timeout:")) {
						// Timeout is the operation's own outcome, like a non-zero exit.
						const timeoutSecs = err.message.split(":")[1];
						harnessLog.warn("tools", "a shell command timed out", { timeoutSeconds: timeoutSecs });
						throw new AgentToolExecutionError(
							appendStatus(text, `Command timed out after ${timeoutSecs} seconds`),
							"timeout",
							output.getOutputSignature(),
							"operation_outcome",
							exitDetails(null, null, true),
						);
					}
					if (err instanceof Error && err.message.startsWith("silence:")) {
						const secs = err.message.split(":")[1];
						harnessLog.warn("tools", "a shell command was stopped for silence", { silenceSeconds: secs });
						throw new Error(
							appendStatus(
								text,
								`Command killed after ${secs}s of silence (no output). If the command is legitimately quiet for long stretches, re-run it with an explicit timeout.`,
							),
						);
					}
					throw err;
				}
				const { exitCode, signal: exitSignal, cwd: sessionCwd, initialCwd, verificationCommand } = runResult;

				const candidateProjection = boundShellOutputProjection(finishProjection(exitCode));
				const snapshot = await finishOutput(shellOutputProjectionRequiresRaw(candidateProjection));
				const projection = settleShellOutputProjection(candidateProjection, snapshot);
				const reportedCwd = sessionCwd ?? runResult.spawnCwd;
				const verification =
					initialCwd === undefined || verificationCommand === undefined
						? undefined
						: classifyShellVerificationCommand(verificationCommand, {
								cwd: initialCwd,
								workspaceRoot: cwd,
								flavor: pathFlavor,
							});
				// Reported location must agree with the canonical cwd (CDPATH can redirect simple cd).
				const actualVerificationCwd = routesWindowsContract ? reportedCwd : sessionCwd;
				const verificationContextMatches =
					verification?.cwd === undefined ||
					actualVerificationCwd === undefined ||
					verification.cwd === actualVerificationCwd;
				const runnerOutcome =
					verification && verificationContextMatches && verificationOutput
						? verificationOutput.finish(exitCode)
						: undefined;
				const isNonZeroFailure = exitCode !== 0 && exitCode !== null;
				const { text: outputText, details } = formatOutput(snapshot, "(no output)", projection, isNonZeroFailure);
				// Backends without a final directory report fall back to their own invocation cwd.
				if (snapshot.truncation.truncated) {
					harnessLog.warn("tools", "shell output was truncated", {
						totalBytes: snapshot.truncation.totalBytes,
						outputBytes: snapshot.truncation.outputBytes,
						totalLines: snapshot.truncation.totalLines,
						outputLines: snapshot.truncation.outputLines,
						limitedBy: snapshot.truncation.truncatedBy,
					});
				}
				const verificationDetails: BashToolDetails | undefined =
					verification && verificationContextMatches
						? {
								...details,
								piVerification: {
									version: 1,
									id: verification.id,
									...(runnerOutcome !== undefined && verificationOutput
										? {
												outcome: exitCode === null ? "unconfirmed" : verificationOutput.executionOutcome,
												evidence: verificationOutput.evidence,
											}
										: {}),
									...(verification.repairGroup !== undefined ? { repairGroup: verification.repairGroup } : {}),
									...(repairOf !== undefined ? { repairOf } : {}),
									// Display identity for the operator and the model; the id stays the identity.
									command: verification.display,
									...(verification.cwd !== undefined ? { cwd: verification.cwd } : {}),
									status:
										exitCode === 0 && (runnerOutcome === undefined || runnerOutcome === "passed")
											? "passed"
											: "failed",
								},
							}
						: details;
				if (exitCode === null) {
					return {
						content: [
							{
								type: "text",
								text: appendStatus(outputText, `Command terminated without an exit code\ncwd: ${reportedCwd}`),
							},
						],
						details: { ...verificationDetails, ...exitDetails(null, exitSignal) },
						isError: true,
						errorKind: "tool_failure",
					};
				}
				if (exitCode === 0 && runnerOutcome !== undefined && runnerOutcome !== "passed") {
					return {
						content: [
							{
								type: "text",
								text: appendStatus(
									outputText,
									`Verification is ${runnerOutcome}: exit zero did not confirm completed passing tests. Inspect the runner output and rerun the intended tests.`,
								),
							},
						],
						details: { ...verificationDetails, ...exitDetails(exitCode, exitSignal) },
						isError: true,
						errorKind: "operation_outcome",
					};
				}
				if (exitCode !== 0 && exitCode !== null) {
					if (verification) {
						return {
							content: [
								{
									type: "text",
									text: appendStatus(outputText, `Command exited with code ${exitCode}\ncwd: ${reportedCwd}`),
								},
							],
							details: { ...verificationDetails, ...exitDetails(exitCode, exitSignal) },
							isError: true,
							errorKind: "operation_outcome",
						};
					}
					throw createExitError(outputText, exitCode, reportedCwd, exitDetails(exitCode, exitSignal));
				}
				return {
					content: [{ type: "text", text: outputText }],
					details: { ...verificationDetails, ...exitDetails(exitCode, exitSignal) },
				};
			} finally {
				clearUpdateTimer();
				await output.closeTempFile();
			}
		},
		renderCall(args, _theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			text.setText(formatBashCall(args, toolName));
			return text;
		},
		renderResult(result, options, _theme, context) {
			const component =
				(context.lastComponent as BashResultRenderComponent | undefined) ?? new BashResultRenderComponent();
			rebuildBashResultRenderComponent(component, result as any, options, context.showImages);
			component.invalidate();
			return component;
		},
	};
}

export function createBashToolDefinition(
	cwd: string,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined> {
	const platform = options?.platform ?? process.platform;
	return traceToolCalls(createShellToolDefinition(cwd, getPlatformShellToolName(platform), platform, options));
}

export function createBashTool(cwd: string, options?: BashToolOptions): AgentTool<typeof bashSchema> {
	return wrapToolDefinition(createBashToolDefinition(cwd, options));
}
