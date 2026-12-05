/**
 * Standalone bash-command execution (the `/bash` path + extension-driven bash).
 *
 * Extracted verbatim from agent-session.ts (god-file decomposition). Owns the bash abort controller
 * and the pending-message queue that defers appending a bash result while the agent is streaming (so
 * tool_use/tool_result ordering is never broken); the deferred messages are flushed by the session on
 * agent turn completion. Persists results through the session log via deps.
 */

import { randomUUID } from "node:crypto";
import { harnessLog } from "../kernel/harness-log.ts";
import type { Agent, BashExecutionMessage } from "../kernel/index.ts";
import type { SessionManager } from "../kernel/node.ts";
import { SessionAppendCommittedError } from "../kernel/session/session-append-receipt.ts";
import { getShellEnv } from "../utils/shell.ts";
import type { ManagedToolResolver } from "../utils/tools-manager.ts";
import { classifyYoloBoundary } from "./autonomy/edge-policy.ts";
import { executeBashWithOperations } from "./bash-executor.ts";
import { withoutHarnessLaunchEnv } from "./harness-environment.ts";
import type { ResolvedEdgeSettings, ResolvedWindowsShellSettings } from "./settings/settings-schema.ts";
import {
	buildShellSessionContext,
	createLocalPlatformShellOperations,
	resolveCommandTimeoutSeconds,
} from "./tools/bash.ts";
import { prepareManagedShellEnvironment } from "./tools/managed-shell-preparation.ts";
import type { BashOperations, BashResult } from "./tools/schemas/bash.ts";
import { createWindowsShellEngineOperations } from "./tools/windows-shell-engine.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface BashExecutionControllerSettingsSource {
	getEdgeSettings(): ResolvedEdgeSettings;
	getExposeSessionEnvironment(): boolean;
	getShellCommandPrefix(): string | undefined;
	getShellPath(): string | undefined;
	getWindowsShellSettings(): ResolvedWindowsShellSettings;
}

export interface BashExecutionControllerDeps {
	getAgent(): Agent;
	getSessionManager(): SessionManager;
	getSettingsManager(): BashExecutionControllerSettingsSource;
	/** Whether the agent is currently streaming — defers appending a bash result if so. */
	isStreaming(): boolean;
	/** Per-agent persistent shell session key — user `!` commands share the agent's shell state. */
	getShellSessionKey?(): string;
	/** Owner-authorized credential environment resolved for the current project. */
	getEnvironment?(cwd: string): NodeJS.ProcessEnv;
	/** The host's configured shell backend, shared with model-facing tools and worker lanes. */
	getShellOperations?(): BashOperations | undefined;
	/** Exact-value redaction applied before owner shell results enter model/session history. */
	redactSensitiveText?(text: string): string;
}

export interface BashExecutionOptions {
	excludeFromContext?: boolean;
	operations?: BashOperations;
	/** Injectable target platform for tests and embedded runtimes. */
	platform?: NodeJS.Platform;
	/** Wall-clock timeout in seconds; non-positive values use the bounded default. */
	timeout?: number;
	/** Route complex/state-mutating Bash constructs to the Python engine on Windows. Default: true. */
	pythonEngine?: boolean;
	/** Injectable managed-tool resolver for local shell preparation. */
	managedToolResolver?: ManagedToolResolver;
}

export class BashExecutionController {
	private _bashAbortControllers = new Set<AbortController>();
	private _pendingBashMessages: BashExecutionMessage[] = [];
	private readonly shellSessionKey: string;

	private readonly deps: BashExecutionControllerDeps;

	constructor(deps: BashExecutionControllerDeps) {
		this.deps = deps;
		this.shellSessionKey = deps.getShellSessionKey?.() ?? `bash-controller:${randomUUID()}`;
	}

	/**
	 * Start the session's Windows shell engine before anything asks it to run a command. Every
	 * Windows bash call runs on the engine, so without this the first command of a session pays its
	 * Python coordinator start. Silent and platform-gated: off Windows, with the engine disabled, or
	 * before settings exist there is nothing to warm, and a real failure is raised by the first
	 * command, which retries the whole resolution and reports the actionable runtime error.
	 */
	async prewarmShell(platform: NodeJS.Platform = process.platform): Promise<void> {
		if (this.deps.getShellOperations?.()) return;
		if (platform !== "win32") return;
		try {
			const windowsShell = this.deps.getSettingsManager().getWindowsShellSettings();
			if (!windowsShell.pythonEngine) return;
			await createWindowsShellEngineOperations(this.shellSessionKey, {
				gnuToolsDir: windowsShell.gnuToolsDir,
			}).prewarm();
		} catch {
			// The first command retries and surfaces the complete failure.
		}
	}

	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: BashExecutionOptions,
	): Promise<BashResult> {
		const abortController = new AbortController();
		this._bashAbortControllers.add(abortController);

		const commandPrefix = this.deps.getSettingsManager().getShellCommandPrefix();
		const shellPath = this.deps.getSettingsManager().getShellPath();
		const windowsShell = this.deps.getSettingsManager().getWindowsShellSettings();
		const platform = options?.platform ?? process.platform;
		const shellOperations = options?.operations ?? this.deps.getShellOperations?.();
		const enableGitFilter = !shellOperations && !commandPrefix && !shellPath;
		const cwd = this.deps.getSessionManager().getCwd();
		const edgeSettings = this.deps.getSettingsManager().getEdgeSettings?.();
		if (edgeSettings?.mode === "yolo") {
			const boundary = classifyYoloBoundary({
				toolName: "bash",
				args: { command },
				cwd,
				scopeCwd: cwd,
				denyCommands: edgeSettings.deny,
			});
			if (boundary) {
				harnessLog.warn("edge", "a shell command was stopped at the yolo boundary", { kind: boundary.kind });
				this._bashAbortControllers.delete(abortController);
				throw new Error(
					boundary.kind === "confirm"
						? `Owner approval required: ${boundary.reason}`
						: `YOLO hardline: ${boundary.reason}`,
				);
			}
		}
		const inheritedEnvironment: NodeJS.ProcessEnv = withoutHarnessLaunchEnv({
			...process.env,
			...this.deps.getEnvironment?.(cwd),
		});
		const environment: NodeJS.ProcessEnv =
			shellOperations === undefined
				? getShellEnv(inheritedEnvironment, platform, buildShellSessionContext(this.deps))
				: inheritedEnvironment;
		delete environment.BW_SESSION;
		const operations = createLocalPlatformShellOperations(
			{
				shellPath,
				commandPrefix,
				operations: shellOperations,
				sessionKey: this.shellSessionKey,
				pythonEngine: options?.pythonEngine ?? windowsShell.pythonEngine,
				engineOptions: { gnuToolsDir: windowsShell.gnuToolsDir },
			},
			platform,
		);

		try {
			const preparedEnvironment =
				shellOperations === undefined
					? await prepareManagedShellEnvironment(command, environment, options?.managedToolResolver)
					: environment;
			const result = await executeBashWithOperations(command, cwd, operations, {
				onChunk,
				signal: abortController.signal,
				enableGitFilter,
				timeout: resolveCommandTimeoutSeconds(options?.timeout),
				environment: preparedEnvironment,
				windowsCompatibleEncoding: platform === "win32",
			});

			this.recordBashResult(command, result, options);
			return result;
		} finally {
			this._bashAbortControllers.delete(abortController);
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		const safeCommand = this.deps.redactSensitiveText?.(command) ?? command;
		const safeOutput = this.deps.redactSensitiveText?.(result.output) ?? result.output;
		const outputWasRedacted = safeOutput !== result.output;
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command: safeCommand,
			output: safeOutput,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			...(outputWasRedacted ? {} : { fullOutputPath: result.fullOutputPath }),
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// One publication path for immediate and deferred results. Streaming keeps tool-use/result ordering intact;
		// a refused canonical append keeps the unpublished result queued for storage recovery.
		this._pendingBashMessages.push(bashMessage);
		if (!this.deps.isStreaming()) this.flushPendingBashMessages();
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		for (const controller of this._bashAbortControllers) {
			controller.abort();
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortControllers.size > 0;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		let published = 0;
		try {
			for (const bashMessage of this._pendingBashMessages) {
				// Canonical publication may refuse an uncertain write. Do not publish that result into agent state first.
				try {
					this.deps.getSessionManager().appendMessage(bashMessage);
				} catch (error) {
					if (error instanceof SessionAppendCommittedError) {
						this.deps.getAgent().appendMessage(bashMessage);
						published++;
					}
					throw error;
				}
				this.deps.getAgent().appendMessage(bashMessage);
				published++;
			}
		} finally {
			// A later refusal must neither replay earlier successes nor discard the failed suffix.
			this._pendingBashMessages.splice(0, published);
		}
	}
}
