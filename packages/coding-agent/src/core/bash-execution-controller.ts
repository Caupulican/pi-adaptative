/**
 * Standalone bash-command execution (the `/bash` path + extension-driven bash).
 *
 * Extracted verbatim from agent-session.ts (god-file decomposition). Owns the bash abort controller
 * and the pending-message queue that defers appending a bash result while the agent is streaming (so
 * tool_use/tool_result ordering is never broken); the deferred messages are flushed by the session on
 * agent turn completion. Persists results through the session log via deps.
 */

import { randomUUID } from "node:crypto";
import { withoutHarnessLaunchEnv } from "../kernel/harness-environment.ts";
import { harnessLog } from "../kernel/harness-log.ts";
import type { Agent, BashExecutionMessage } from "../kernel/index.ts";
import type { SessionManager } from "../kernel/node.ts";
import { SessionAppendCommittedError } from "../kernel/session/session-append-receipt.ts";
import type { BashOperations, BashResult } from "../kernel/tool-contracts/bash-schema.ts";
import { getShellEnv } from "../utils/shell.ts";
import type { ManagedToolResolver } from "../utils/tools-manager.ts";
import { classifyYoloBoundary } from "./autonomy/edge-policy.ts";
import type { SessionCommandEnvironment } from "./autonomy/session-command-environment.ts";
import { executeBashWithOperations } from "./bash-executor.ts";
import type { ResolvedEdgeSettings } from "./settings/settings-schema.ts";
import { readShellSettings, type ShellSettingsSource } from "./settings/tool-runtime-settings.ts";
import {
	buildShellSessionContext,
	createLocalPlatformShellOperations,
	resolveCommandTimeoutSeconds,
} from "./tools/bash.ts";
import { prepareManagedShellEnvironment } from "./tools/managed-shell-preparation.ts";
import { acquireShellSessionLanes } from "./tools/shell-lane-pool.ts";
import { prewarmPowerShell } from "./tools/shell-prewarm.ts";
import { createWindowsShellEngineOperations } from "./tools/windows-shell-engine.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface BashExecutionControllerSettingsSource extends ShellSettingsSource {
	getEdgeSettings(): ResolvedEdgeSettings;
	getExposeSessionEnvironment(): boolean;
}

export interface BashExecutionControllerDeps {
	getAgent(): Agent;
	getSessionManager(): SessionManager;
	getSettingsManager(): BashExecutionControllerSettingsSource;
	/** Whether the agent is currently streaming — defers appending a bash result if so. */
	isStreaming(): boolean;
	/** Per-agent persistent shell session key — user `!` commands share the agent's shell state. */
	getShellSessionKey?(): string;
	shellEnvironment: SessionCommandEnvironment["shellEnvironment"];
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

	private localEnvironment(platform: NodeJS.Platform, cwd?: string): NodeJS.ProcessEnv {
		return this.deps.shellEnvironment(getShellEnv(undefined, platform, buildShellSessionContext(this.deps)), cwd);
	}

	/** Warm only the backend that will run this session's commands. */
	async prewarmShell(platform: NodeJS.Platform = process.platform): Promise<void> {
		if (platform !== "win32" || this.deps.getShellOperations?.()) return;
		try {
			const { shellPath, windowsShellPythonEngine, windowsShellEngineOptions } = readShellSettings(
				this.deps.getSettingsManager(),
			);
			if (windowsShellPythonEngine) {
				await createWindowsShellEngineOperations(this.shellSessionKey, windowsShellEngineOptions).prewarm(
					this.localEnvironment(platform),
				);
			} else if (!shellPath) {
				await prewarmPowerShell(acquireShellSessionLanes(this.shellSessionKey).pool, () => ({
					cwd: this.deps.getSessionManager().getCwd(),
					env: this.localEnvironment(platform),
				}));
			}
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
		try {
			const settings = this.deps.getSettingsManager();
			const { commandPrefix, shellPath, windowsShellPythonEngine, windowsShellEngineOptions } =
				readShellSettings(settings);
			const platform = options?.platform ?? process.platform;
			const shellOperations = options?.operations ?? this.deps.getShellOperations?.();
			const enableGitFilter = !shellOperations && !commandPrefix && !shellPath;
			const cwd = this.deps.getSessionManager().getCwd();
			const edgeSettings = settings.getEdgeSettings?.();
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
					throw new Error(
						boundary.kind === "confirm"
							? `Owner approval required: ${boundary.reason}`
							: `YOLO hardline: ${boundary.reason}`,
					);
				}
			}
			const environment = shellOperations
				? this.deps.shellEnvironment(withoutHarnessLaunchEnv(process.env), cwd)
				: this.localEnvironment(platform, cwd);
			const operations = createLocalPlatformShellOperations(
				{
					shellPath,
					commandPrefix,
					operations: shellOperations,
					sessionKey: this.shellSessionKey,
					pythonEngine: options?.pythonEngine ?? windowsShellPythonEngine,
					engineOptions: windowsShellEngineOptions,
				},
				platform,
			);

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
				sessionKey: this.shellSessionKey,
				platform,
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
