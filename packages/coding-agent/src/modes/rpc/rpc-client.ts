/**
 * RPC Client for programmatic access to the coding agent.
 *
 * Spawns the agent in RPC mode and provides a typed API for all operations.
 */

import { type ChildProcess, spawn } from "node:child_process";
import type { ImageContent } from "@caupulican/pi-ai";
import type { SessionStats } from "../../core/agent-session.ts";
import type { SelfCompactionInfo, SelfCompactionNowOutcome } from "../../core/compaction/self-compaction-controller.ts";
import type { OwnerTextRange } from "../../core/learning/owner-evidence-ledger.ts";
import type { SessionAutonomyStatus } from "../../core/operator-projection/autonomy-status.ts";
import type { BashResult } from "../../core/tools/schemas/bash.ts";
import type { AgentEvent, AgentMessage, ThinkingLevel } from "../../kernel/index.ts";
import type { CompactionResult } from "../../kernel/node.ts";
import { waitForChildProcessWithTermination } from "../../utils/child-process.ts";
import { attachJsonlLineReader, serializeJsonLine } from "./jsonl.ts";
import type { RpcCommand, RpcResponse, RpcSessionState, RpcSlashCommand } from "./rpc-types.ts";

// ============================================================================
// Types
// ============================================================================

/** Distributive Omit that works with union types */
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

/** RpcCommand without the id field (for internal send) */
type RpcCommandBody = DistributiveOmit<RpcCommand, "id">;

export interface RpcClientOptions {
	/** Path to the CLI entry point (default: searches for dist/cli.js) */
	cliPath?: string;
	/** Working directory for the agent */
	cwd?: string;
	/** Environment variables */
	env?: Record<string, string>;
	/** Provider to use */
	provider?: string;
	/** Model ID to use */
	model?: string;
	/** Additional CLI arguments */
	args?: string[];
}

export interface ModelInfo {
	provider: string;
	id: string;
	contextWindow: number;
	reasoning: boolean;
}

export type RpcEventListener = (event: AgentEvent) => void;

// ============================================================================
// RPC Client
// ============================================================================

export class RpcClient {
	private process: ChildProcess | null = null;
	private stopPromise: Promise<void> | null = null;
	private stopReadingStdout: (() => void) | null = null;
	private eventListeners: RpcEventListener[] = [];
	private readonly pendingTurns = new Set<(error: Error) => void>();
	private pendingRequests: Map<string, { resolve: (response: RpcResponse) => void; reject: (error: Error) => void }> =
		new Map();
	private requestId = 0;
	private stderr = "";
	private exitError: Error | null = null;
	private options: RpcClientOptions;

	constructor(options: RpcClientOptions = {}) {
		this.options = options;
	}

	/**
	 * Start the RPC agent process.
	 */
	async start(): Promise<void> {
		if (this.process) {
			throw new Error("Client already started");
		}

		this.exitError = null;
		this.stderr = "";

		const cliPath = this.options.cliPath ?? "dist/cli.js";
		const args = ["--mode", "rpc"];

		if (this.options.provider) {
			args.push("--provider", this.options.provider);
		}
		if (this.options.model) {
			args.push("--model", this.options.model);
		}
		if (this.options.args) {
			args.push(...this.options.args);
		}

		const childProcess = spawn("node", [cliPath, ...args], {
			cwd: this.options.cwd,
			detached: process.platform !== "win32",
			env: { ...process.env, ...this.options.env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.process = childProcess;

		// Collect stderr for debugging
		childProcess.stderr?.on("data", (data) => {
			if (this.process !== childProcess) return;
			this.stderr = `${this.stderr}${data.toString()}`.slice(-1024 * 1024);
			process.stderr.write(data);
		});

		childProcess.once("exit", (code, signal) => {
			if (this.process !== childProcess) return;
			const error = this.createProcessExitError(code, signal);
			this.exitError = error;
			this.rejectPendingRequests(error);
		});
		childProcess.once("error", (error) => {
			if (this.process !== childProcess) return;
			const processError = new Error(`Agent process error: ${error.message}. Stderr: ${this.stderr}`);
			this.exitError = processError;
			this.rejectPendingRequests(processError);
		});
		childProcess.stdin?.on("error", (error) => {
			if (this.process !== childProcess) return;
			const stdinError =
				this.exitError ?? new Error(`Agent process stdin error: ${error.message}. Stderr: ${this.stderr}`);
			this.exitError = stdinError;
			this.rejectPendingRequests(stdinError);
		});

		// Set up strict JSONL reader for stdout.
		this.stopReadingStdout = attachJsonlLineReader(childProcess.stdout!, (line) => {
			if (this.process !== childProcess || this.stopPromise) return;
			this.handleLine(line);
		});

		// Yield once so immediate spawn/exit errors are delivered before returning.
		await new Promise<void>((resolve) => setImmediate(resolve));

		if (this.process !== childProcess || this.stopPromise) throw new Error("RPC client stopped");
		if (this.exitError) throw this.exitError;
		if (childProcess.exitCode !== null) {
			const error = this.createProcessExitError(childProcess.exitCode, childProcess.signalCode);
			this.exitError = error;
			throw error;
		}
	}

	/**
	 * Stop the RPC agent process.
	 */
	async stop(): Promise<void> {
		if (this.stopPromise) return this.stopPromise;
		const childProcess = this.process;
		if (!childProcess) return;

		this.stopReadingStdout?.();
		this.stopReadingStdout = null;
		this.exitError = new Error("RPC client stopped");
		this.rejectPendingRequests(this.exitError);
		this.stopPromise = (async () => {
			try {
				await waitForChildProcessWithTermination(childProcess, {
					signal: AbortSignal.abort(),
					killGraceMs: 1_000,
				});
			} finally {
				if (this.process === childProcess) {
					this.process = null;
					this.exitError = null;
				}
				this.stopPromise = null;
			}
		})();
		return this.stopPromise;
	}

	/**
	 * Subscribe to agent events.
	 */
	onEvent(listener: RpcEventListener): () => void {
		this.eventListeners.push(listener);
		return () => {
			const index = this.eventListeners.indexOf(listener);
			if (index !== -1) {
				this.eventListeners.splice(index, 1);
			}
		};
	}

	/**
	 * Get collected stderr output (useful for debugging).
	 */
	getStderr(): string {
		return this.stderr;
	}

	// =========================================================================
	// Command Methods
	// =========================================================================

	/**
	 * Send a prompt to the agent.
	 * Resolves once the prompt is accepted; use onEvent() to receive streaming events.
	 * Use waitForIdle() to wait for completion.
	 * @throws Error when the prompt was not accepted, including an input that ended without delivery.
	 */
	async prompt(message: string, images?: ImageContent[]): Promise<void> {
		this.requireSuccess(await this.send({ type: "prompt", message, images }));
	}

	/**
	 * Queue a steering message to interrupt the agent mid-run.
	 * @throws Error when the message ended without delivery (withdrawn, held, cancelled or refused).
	 */
	async steer(message: string, images?: ImageContent[]): Promise<void> {
		this.requireSuccess(await this.send({ type: "steer", message, images }));
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * @throws Error when the message ended without delivery (withdrawn, held, cancelled or refused).
	 */
	async followUp(message: string, images?: ImageContent[]): Promise<void> {
		this.requireSuccess(await this.send({ type: "follow_up", message, images }));
	}

	/**
	 * Clear all queued steering, follow-up, and command messages, returning what was dropped so a
	 * client can restore them into an editor if desired. Unlike `abort()`, this does not interrupt
	 * an in-flight run -- see docs/rpc.md for the clear-then-abort pattern.
	 */
	async clearQueue(): Promise<{ steering: string[]; followUp: string[]; commands: string[] }> {
		const response = await this.send({ type: "clear_queue" });
		return this.getData<{ steering: string[]; followUp: string[]; commands: string[] }>(response);
	}

	/**
	 * Abort current operation.
	 */
	async abort(): Promise<void> {
		await this.send({ type: "abort" });
	}

	/**
	 * Start a new session, optionally with parent tracking.
	 * @param parentSession - Optional parent session path for lineage tracking
	 * @returns Object with `cancelled: true` if an extension cancelled the new session
	 */
	async newSession(parentSession?: string): Promise<{ cancelled: boolean }> {
		const response = await this.send({ type: "new_session", parentSession });
		return this.getData(response);
	}

	/**
	 * Get current session state.
	 */
	async getState(): Promise<RpcSessionState> {
		const response = await this.send({ type: "get_state" });
		return this.getData(response);
	}

	/**
	 * Set model by provider and ID.
	 */
	async setModel(provider: string, modelId: string): Promise<{ provider: string; id: string }> {
		const response = await this.send({ type: "set_model", provider, modelId });
		return this.getData(response);
	}

	/**
	 * Cycle to next model.
	 */
	async cycleModel(): Promise<{
		model: { provider: string; id: string };
		thinkingLevel: ThinkingLevel;
		isScoped: boolean;
	} | null> {
		const response = await this.send({ type: "cycle_model" });
		return this.getData(response);
	}

	/**
	 * Get list of available models.
	 */
	async getAvailableModels(): Promise<ModelInfo[]> {
		const response = await this.send({ type: "get_available_models" });
		return this.getData<{ models: ModelInfo[] }>(response).models;
	}

	/**
	 * Set thinking level.
	 */
	async setThinkingLevel(level: ThinkingLevel): Promise<void> {
		await this.send({ type: "set_thinking_level", level });
	}

	/**
	 * Cycle thinking level.
	 */
	async cycleThinkingLevel(): Promise<{ level: ThinkingLevel } | null> {
		const response = await this.send({ type: "cycle_thinking_level" });
		return this.getData(response);
	}

	/**
	 * Get available thinking levels for the current model.
	 */
	async getAvailableThinkingLevels(): Promise<{ levels: ThinkingLevel[] }> {
		const response = await this.send({ type: "get_available_thinking_levels" });
		return this.getData(response);
	}

	/**
	 * Set steering mode.
	 */
	async setSteeringMode(mode: "all" | "one-at-a-time"): Promise<void> {
		await this.send({ type: "set_steering_mode", mode });
	}

	/**
	 * Set follow-up mode.
	 */
	async setFollowUpMode(mode: "all" | "one-at-a-time"): Promise<void> {
		await this.send({ type: "set_follow_up_mode", mode });
	}

	/**
	 * Compact session context.
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		const response = await this.send({ type: "compact", customInstructions });
		return this.getData(response);
	}

	async getSelfCompaction(): Promise<SelfCompactionInfo> {
		const response = await this.send({ type: "get_self_compaction" });
		return this.getData(response);
	}

	async selfCompactNow(): Promise<SelfCompactionNowOutcome> {
		const response = await this.send({ type: "self_compact_now" });
		return this.getData(response);
	}

	/**
	 * Set auto-compaction enabled/disabled.
	 */
	async setAutoCompaction(enabled: boolean): Promise<void> {
		await this.send({ type: "set_auto_compaction", enabled });
	}

	/**
	 * Set auto-retry enabled/disabled.
	 */
	async setAutoRetry(enabled: boolean): Promise<void> {
		await this.send({ type: "set_auto_retry", enabled });
	}

	/**
	 * Abort in-progress retry.
	 */
	async abortRetry(): Promise<void> {
		await this.send({ type: "abort_retry" });
	}

	/**
	 * Execute a bash command.
	 */
	async bash(command: string): Promise<BashResult> {
		const response = await this.send({ type: "bash", command });
		return this.getData(response);
	}

	/**
	 * Abort running bash command.
	 */
	async abortBash(): Promise<void> {
		await this.send({ type: "abort_bash" });
	}

	/**
	 * Get session statistics.
	 */
	async getSessionStats(): Promise<SessionStats> {
		const response = await this.send({ type: "get_session_stats" });
		return this.getData(response);
	}

	/**
	 * Get the read-only snapshot of the session's automatic work.
	 */
	async getAutonomyStatus(): Promise<SessionAutonomyStatus> {
		const response = await this.send({ type: "get_autonomy_status" });
		return this.getData<{ status: SessionAutonomyStatus }>(response).status;
	}

	/**
	 * Export session to HTML.
	 */
	async exportHtml(outputPath?: string): Promise<{ path: string }> {
		const response = await this.send({ type: "export_html", outputPath });
		return this.getData(response);
	}

	/**
	 * Switch to a different session file.
	 * @returns Object with `cancelled: true` if an extension cancelled the switch
	 */
	async switchSession(sessionPath: string): Promise<{ cancelled: boolean }> {
		const response = await this.send({ type: "switch_session", sessionPath });
		return this.getData(response);
	}

	/**
	 * Fork from a specific message.
	 * @returns Object with `text` (the message text), `pasted` (ranges of it the owner pasted, when recorded) and
	 * `cancelled` (if extension cancelled)
	 */
	async fork(entryId: string): Promise<{ text: string; pasted?: readonly OwnerTextRange[]; cancelled: boolean }> {
		const response = await this.send({ type: "fork", entryId });
		return this.getData(response);
	}

	/**
	 * Clone the current active branch into a new session.
	 * @returns Object with `cancelled: true` if an extension cancelled the clone
	 */
	async clone(): Promise<{ cancelled: boolean }> {
		const response = await this.send({ type: "clone" });
		return this.getData(response);
	}

	/**
	 * Get messages available for forking.
	 */
	async getForkMessages(): Promise<Array<{ entryId: string; text: string }>> {
		const response = await this.send({ type: "get_fork_messages" });
		return this.getData<{ messages: Array<{ entryId: string; text: string }> }>(response).messages;
	}

	/**
	 * Get text of last assistant message.
	 */
	async getLastAssistantText(): Promise<string | null> {
		const response = await this.send({ type: "get_last_assistant_text" });
		return this.getData<{ text: string | null }>(response).text;
	}

	/**
	 * Set the session display name.
	 */
	async setSessionName(name: string): Promise<void> {
		await this.send({ type: "set_session_name", name });
	}

	/**
	 * Get all messages in the session.
	 */
	async getMessages(): Promise<AgentMessage[]> {
		const response = await this.send({ type: "get_messages" });
		return this.getData<{ messages: AgentMessage[] }>(response).messages;
	}

	/**
	 * Get available commands (extension commands, prompt templates, skills).
	 */
	async getCommands(): Promise<RpcSlashCommand[]> {
		const response = await this.send({ type: "get_commands" });
		return this.getData<{ commands: RpcSlashCommand[] }>(response).commands;
	}

	// =========================================================================
	// Helpers
	// =========================================================================

	/** Subscribe before sending, and release the collector even if the prompt is refused. */
	private async untilAgentEnd<T extends AgentEvent[] | undefined>(
		events: T,
		timeout: number,
		send?: () => Promise<void>,
	): Promise<T> {
		if (this.exitError) throw this.exitError;
		const end = Promise.withResolvers<void>();
		this.pendingTurns.add(end.reject);
		const timer = setTimeout(() => {
			const action = events ? "collecting events" : "waiting for agent to become idle";
			end.reject(new Error(`Timeout ${action}. Stderr: ${this.stderr}`));
		}, timeout);
		const unsubscribe = this.onEvent((event) => {
			events?.push(event);
			if (event.type === "agent_end") {
				unsubscribe();
				end.resolve();
			}
		});
		try {
			await Promise.all([end.promise, send?.()]);
			return events;
		} finally {
			clearTimeout(timer);
			unsubscribe();
			this.pendingTurns.delete(end.reject);
		}
	}

	waitForIdle(timeout = 60000): Promise<void> {
		return this.untilAgentEnd(undefined, timeout);
	}

	collectEvents(timeout = 60000): Promise<AgentEvent[]> {
		return this.untilAgentEnd([], timeout);
	}

	promptAndWait(message: string, images?: ImageContent[], timeout = 60000): Promise<AgentEvent[]> {
		return this.untilAgentEnd([], timeout, () => this.prompt(message, images));
	}

	// =========================================================================
	// Internal
	// =========================================================================

	private handleLine(line: string): void {
		try {
			const data = JSON.parse(line);

			// Late and unaddressed responses stay on the response channel.
			if (data.type === "response") {
				const pending = this.pendingRequests.get(data.id);
				if (pending) {
					this.pendingRequests.delete(data.id);
					pending.resolve(data as RpcResponse);
				}
				return;
			}

			// Otherwise it's an event
			for (const listener of [...this.eventListeners]) {
				try {
					listener(data as AgentEvent);
				} catch {
					// Application observers cannot suppress sibling wait/collection subscribers.
				}
			}
		} catch {
			// Ignore non-JSON lines
		}
	}

	private createProcessExitError(code: number | null, signal: NodeJS.Signals | null): Error {
		return new Error(`Agent process exited (code=${code} signal=${signal}). Stderr: ${this.stderr}`);
	}

	private rejectPendingRequests(error: Error): void {
		for (const pending of this.pendingRequests.values()) {
			pending.reject(error);
		}
		this.pendingRequests.clear();
		for (const reject of this.pendingTurns) reject(error);
	}

	private async send(command: RpcCommandBody): Promise<RpcResponse> {
		const childProcess = this.process;
		const stdin = childProcess?.stdin;
		if (!childProcess || !stdin) {
			throw new Error("Client not started");
		}
		if (this.exitError) {
			throw this.exitError;
		}
		if (childProcess.exitCode !== null) {
			const error = this.createProcessExitError(childProcess.exitCode, childProcess.signalCode);
			this.exitError = error;
			throw error;
		}
		if (stdin.destroyed || !stdin.writable) {
			const error = new Error(`Agent process stdin is not writable. Stderr: ${this.stderr}`);
			this.exitError = error;
			throw error;
		}

		const id = `req_${++this.requestId}`;
		const fullCommand = { ...command, id } as RpcCommand;

		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => {
				this.pendingRequests.delete(id);
				reject(new Error(`Timeout waiting for response to ${command.type}. Stderr: ${this.stderr}`));
			}, 30000);

			this.pendingRequests.set(id, {
				resolve: (response) => {
					clearTimeout(timeout);
					resolve(response);
				},
				reject: (error) => {
					clearTimeout(timeout);
					reject(error);
				},
			});

			try {
				stdin.write(serializeJsonLine(fullCommand));
			} catch (error: unknown) {
				const writeError = error instanceof Error ? error : new Error(String(error));
				const pending = this.pendingRequests.get(id);
				this.pendingRequests.delete(id);
				pending?.reject(writeError);
			}
		});
	}

	private requireSuccess(response: RpcResponse): void {
		if (!response.success) throw new Error((response as Extract<RpcResponse, { success: false }>).error);
	}

	private getData<T>(response: RpcResponse): T {
		this.requireSuccess(response);
		// Type assertion: we trust response.data matches T based on the command sent.
		// This is safe because each public method specifies the correct T for its command.
		const successResponse = response as Extract<RpcResponse, { success: true; data: unknown }>;
		return successResponse.data as T;
	}
}
