/**
 * RPC mode: Headless operation with JSON stdin/stdout protocol.
 *
 * Used for embedding the agent in other applications.
 * Receives commands as JSON on stdin, outputs events and responses as JSON on stdout.
 *
 * Protocol:
 * - Commands: JSON objects with `type` field, optional `id` for correlation
 * - Responses: JSON objects with `type: "response"`, `command`, `success`, and optional `data`/`error`
 * - Events: AgentSessionEvent objects streamed as they occur
 * - Extension UI: Extension UI requests are emitted, client responds with extension_ui_response
 */

import * as crypto from "node:crypto";
import type { Readable } from "node:stream";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import type {
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	WorkingIndicatorOptions,
} from "../../core/extensions/index.ts";
import { disposeHttpDispatcher } from "../../core/http-dispatcher.ts";
import type { HumanInputPresentationResult } from "../../core/human-input.ts";
import { setInterfaceLanguage } from "../../core/language/interface-text.ts";
import {
	flushRawStdout,
	setRawStdoutFailureHandler,
	takeOverStdout,
	waitForRawStdoutBackpressure,
	writeRawStdout,
} from "../../core/output-guard.ts";
import type { OwnerInputEnd } from "../../core/owner-input-ledger.ts";
import { describeCause, neutralizeControls, type TerminalWarnings } from "../../core/terminal-warnings.ts";
import { strictCanonicalJson } from "../../kernel/utils/strict-canonical-json.ts";
import { type Theme, theme } from "../../presentation/theme-model.ts";
import { projectSessionEventForJson } from "../json-event-projection.ts";
import { registerTerminationSignalHandlers, type TerminationSignalHandler } from "../termination-signals.ts";
import { attachJsonlLineReader, serializeJsonLine } from "./jsonl.ts";
import type {
	RpcCommand,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcResponse,
	RpcSessionState,
	RpcSlashCommand,
} from "./rpc-types.ts";
import { decodeRpcCommand, decodeRpcExtensionUIResponse } from "./rpc-types.ts";

// Re-export types for consumers
export type {
	RpcCommand,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcResponse,
	RpcSessionState,
} from "./rpc-types.ts";

/** How long a SIGTERM shutdown waits for the output flush before it exits regardless (a client that stopped reading). */
const SIGTERM_FLUSH_MS = 1_000;

type RpcInputCommand = Extract<RpcCommand, { type: "prompt" | "steer" | "follow_up" }>;

function isRpcInputCommand(command: RpcCommand): command is RpcInputCommand {
	return command.type === "prompt" || command.type === "steer" || command.type === "follow_up";
}

/** The process effects the RPC host reaches. The defaults are the process itself; a harness supplies its own. */
export interface RpcModeIo {
	readonly stdin: Readable;
	readonly environment: NodeJS.ProcessEnv;
	takeOverStdout(): void;
	writeStdout(text: string): void;
	flushStdout(): Promise<void>;
	waitForStdoutBackpressure(): Promise<void>;
	stderr(text: string): void;
	exit(code: number): void;
	onTerminationSignal(handler: TerminationSignalHandler): () => void;
	/** Told when the output stream fails (a client that went away); returns the unregistration. */
	onOutputFailure(handler: (error: unknown) => void): () => void;
}

/** The runtime members the RPC host uses; a real `AgentSessionRuntime` satisfies it. */
export type RpcRuntimeHost = Pick<
	AgentSessionRuntime,
	| "session"
	| "isReplacing"
	| "services"
	| "sessionManager"
	| "extensionRunner"
	| "setRebindSession"
	| "newSession"
	| "fork"
	| "switchSession"
	| "dispose"
>;

function processRpcIo(): RpcModeIo {
	return {
		stdin: process.stdin,
		environment: process.env,
		takeOverStdout,
		writeStdout: writeRawStdout,
		flushStdout: flushRawStdout,
		waitForStdoutBackpressure: waitForRawStdoutBackpressure,
		stderr: (text) => {
			process.stderr.write(text);
		},
		exit: (code) => process.exit(code),
		onTerminationSignal: (handler) => registerTerminationSignalHandlers(handler),
		onOutputFailure: (handler) => setRawStdoutFailureHandler(handler),
	};
}

/**
 * Run in RPC mode.
 * Listens for JSON commands on stdin, outputs events and responses on stdout.
 */
export async function runRpcMode(
	runtimeHost: RpcRuntimeHost,
	terminalWarnings: TerminalWarnings,
	io: RpcModeIo = processRpcIo(),
): Promise<never> {
	io.takeOverStdout();
	io.environment.PI_CODING_AGENT = "true";
	// This mode draws no interface: its text is English, whatever language a screen before it was drawn in.
	setInterfaceLanguage("en");
	io.environment.AI_AGENT = "pi";
	let session = runtimeHost.session;
	let unsubscribe: (() => void) | undefined;
	let unsubscribeBackpressure: (() => void) | undefined;

	const output = (obj: RpcResponse | RpcExtensionUIRequest | object) => {
		io.writeStdout(serializeJsonLine(obj));
	};
	// Closing warnings go to the client as the warning events it already receives, while the stream is open (until shutdown releases them).
	terminalWarnings.attach((warnings) => {
		for (const message of warnings) output(projectSessionEventForJson({ type: "warning", message }));
	});

	const success = <T extends RpcCommand["type"]>(
		id: string | undefined,
		command: T,
		data?: object | null,
	): RpcResponse => {
		if (data === undefined) {
			return { id, type: "response", command, success: true } as RpcResponse;
		}
		return { id, type: "response", command, success: true, data } as RpcResponse;
	};

	const error = (id: string | undefined, command: string, message: string): RpcResponse => {
		return { id, type: "response", command, success: false, error: message };
	};

	// A submitted input the session ended without delivering it: the typed error its submitter receives.
	const inputEnded = (id: string | undefined, command: string, ended: OwnerInputEnd): RpcResponse => ({
		id,
		type: "response",
		command,
		success: false,
		error: ended.state === "refused" ? ended.reason : `The input was ${ended.state} (${ended.reason}).`,
		inputEnd: ended,
	});

	// Pending extension UI requests waiting for response
	const pendingExtensionRequests = new Map<
		string,
		{ resolve: (value: RpcExtensionUIResponse) => void; reject: (error: Error) => void }
	>();
	const activePromptRuns = new Set<Promise<void>>();
	let sessionGeneration = 0;
	const commandReceipts = new Map<string, { response: Promise<RpcResponse | undefined>; settled: boolean }>();
	const waitingInputs = new Map<RpcInputCommand, (response: RpcResponse) => void>();
	const cancelWaitingInputs = (cleared?: { steering: string[]; followUp: string[] }): void => {
		for (const [command, respond] of waitingInputs) {
			// An undispatched root prompt is not yet a steering or follow-up message.
			if (cleared && command.type === "prompt") continue;
			waitingInputs.delete(command);
			if (cleared) (command.type === "steer" ? cleared.steering : cleared.followUp).push(command.message);
			respond(
				inputEnded(command.id, command.type, {
					state: cleared ? "withdrawn" : "cancelled",
					reason: cleared ? "cleared" : "rpc abort",
				}),
			);
		}
	};
	let mutationTail: Promise<void> = Promise.resolve();
	let pendingReplacementBatch = 0;
	const sessionReplacementCommands = new Set<RpcCommand["type"]>(["new_session", "switch_session", "fork", "clone"]);
	const concurrentCommands = new Set<RpcCommand["type"]>([
		"abort",
		"abort_bash",
		"abort_retry",
		"clear_queue",
		"get_state",
		"get_available_models",
		"get_available_thinking_levels",
		"get_commands",
		"get_messages",
		"get_session_stats",
		"get_last_assistant_text",
		"get_fork_messages",
		"get_self_compaction",
		"get_autonomy_status",
		"get_tool_repair_health",
	]);

	// Shutdown request flag
	let shutdownRequested = false;
	let shuttingDown = false;

	/** Helper for dialog methods with signal/timeout support */
	function createDialogPromise<T>(
		opts: ExtensionUIDialogOptions | undefined,
		defaultValue: T,
		request: Record<string, unknown>,
		parseResponse: (response: RpcExtensionUIResponse) => T,
	): Promise<T> {
		if (opts?.signal?.aborted) return Promise.resolve(defaultValue);

		const id = crypto.randomUUID();
		return new Promise((resolve, reject) => {
			let timeoutId: ReturnType<typeof setTimeout> | undefined;

			const cleanup = () => {
				if (timeoutId) clearTimeout(timeoutId);
				opts?.signal?.removeEventListener("abort", onAbort);
				pendingExtensionRequests.delete(id);
			};

			const onAbort = () => {
				cleanup();
				resolve(defaultValue);
			};
			opts?.signal?.addEventListener("abort", onAbort, { once: true });

			if (opts?.timeout) {
				timeoutId = setTimeout(() => {
					cleanup();
					resolve(defaultValue);
				}, opts.timeout);
			}

			pendingExtensionRequests.set(id, {
				resolve: (response: RpcExtensionUIResponse) => {
					try {
						const parsed = parseResponse(response);
						cleanup();
						resolve(parsed);
					} catch (parseError: unknown) {
						cleanup();
						reject(parseError instanceof Error ? parseError : new Error(String(parseError)));
					}
				},
				reject: (dialogError: Error) => {
					cleanup();
					reject(dialogError);
				},
			});
			output({ type: "extension_ui_request", id, ...request } as RpcExtensionUIRequest);
		});
	}

	/**
	 * Create an extension UI context that uses the RPC protocol.
	 */
	const createExtensionUIContext = (): ExtensionUIContext => ({
		askQuestions: (request, opts) =>
			createDialogPromise<HumanInputPresentationResult>(
				opts,
				{ answers: [], cancelled: true, reason: "interrupted" as const, imageContents: [] },
				{ method: "questions", request },
				(response) => {
					if ("cancelled" in response && response.cancelled) {
						return { answers: [], cancelled: true, reason: "user_cancelled" as const, imageContents: [] };
					}
					if ("answers" in response) {
						return {
							answers: response.answers,
							cancelled: false,
							imageContents: response.images ?? [],
						};
					}
					return { answers: [], cancelled: true, reason: "user_cancelled" as const, imageContents: [] };
				},
			),

		select: (title, options, opts) =>
			createDialogPromise(opts, undefined, { method: "select", title, options, timeout: opts?.timeout }, (r) =>
				"cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined,
			),

		confirm: (title, message, opts) =>
			createDialogPromise(opts, false, { method: "confirm", title, message, timeout: opts?.timeout }, (r) =>
				"cancelled" in r && r.cancelled ? false : "confirmed" in r ? r.confirmed : false,
			),

		input: (title, placeholder, opts) =>
			createDialogPromise(opts, undefined, { method: "input", title, placeholder, timeout: opts?.timeout }, (r) =>
				"cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined,
			),

		notify(message: string, type?: "info" | "warning" | "error"): void {
			// Fire and forget - no response needed
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "notify",
				message,
				notifyType: type,
			} as RpcExtensionUIRequest);
		},

		onTerminalInput(): () => void {
			// Raw terminal input not supported in RPC mode
			return () => {};
		},

		setStatus(key: string, text: string | undefined): void {
			// Fire and forget - no response needed
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "setStatus",
				statusKey: key,
				statusText: text,
			} as RpcExtensionUIRequest);
		},

		setWorkingMessage(_message?: string): void {
			// Working message not supported in RPC mode - requires TUI loader access
		},

		setWorkingVisible(_visible: boolean): void {
			// Working visibility not supported in RPC mode - requires TUI loader access
		},

		setWorkingIndicator(_options?: WorkingIndicatorOptions): void {
			// Working indicator customization not supported in RPC mode - requires TUI loader access
		},

		setHiddenThinkingLabel(_label?: string): void {
			// Hidden thinking label not supported in RPC mode - requires TUI message rendering access
		},

		setWidget(key: string, content: unknown, options?: ExtensionWidgetOptions): void {
			// Only support string arrays in RPC mode - factory functions are ignored
			if (content === undefined || Array.isArray(content)) {
				output({
					type: "extension_ui_request",
					id: crypto.randomUUID(),
					method: "setWidget",
					widgetKey: key,
					widgetLines: content as string[] | undefined,
					widgetPlacement: options?.placement,
				} as RpcExtensionUIRequest);
			}
			// Component factories are not supported in RPC mode - would need TUI access
		},

		setFooter(_factory: unknown): void {
			// Custom footer not supported in RPC mode - requires TUI access
		},

		setHeader(_factory: unknown): void {
			// Custom header not supported in RPC mode - requires TUI access
		},

		setTitle(title: string): void {
			// Fire and forget - host can implement terminal title control
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "setTitle",
				title,
			} as RpcExtensionUIRequest);
		},

		async custom() {
			// Custom UI not supported in RPC mode
			return undefined as never;
		},

		pasteToEditor(text: string): void {
			// Paste handling not supported in RPC mode - falls back to setEditorText
			this.setEditorText(text);
		},

		setEditorText(text: string): void {
			// Fire and forget - host can implement editor control
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "set_editor_text",
				text,
			} as RpcExtensionUIRequest);
		},

		getEditorText(): string {
			// Synchronous method can't wait for RPC response
			// Host should track editor state locally if needed
			return "";
		},

		async editor(title: string, prefill?: string): Promise<string | undefined> {
			const id = crypto.randomUUID();
			return new Promise((resolve, reject) => {
				pendingExtensionRequests.set(id, {
					resolve: (response: RpcExtensionUIResponse) => {
						pendingExtensionRequests.delete(id);
						if ("cancelled" in response && response.cancelled) {
							resolve(undefined);
						} else if ("value" in response) {
							resolve(response.value);
						} else {
							resolve(undefined);
						}
					},
					reject: (editorError: Error) => {
						pendingExtensionRequests.delete(id);
						reject(editorError);
					},
				});
				output({ type: "extension_ui_request", id, method: "editor", title, prefill } as RpcExtensionUIRequest);
			});
		},

		addAutocompleteProvider(): void {
			// Autocomplete provider composition is not supported in RPC mode
		},

		setEditorComponent(): void {
			// Custom editor components not supported in RPC mode
		},

		getEditorComponent() {
			// Custom editor components not supported in RPC mode
			return undefined;
		},

		get theme() {
			return theme;
		},

		getAllThemes() {
			return [];
		},

		getTheme(_name: string) {
			return undefined;
		},

		setTheme(_theme: string | Theme) {
			// Theme switching not supported in RPC mode
			return { success: false, error: "Theme switching not supported in RPC mode" };
		},

		getToolsExpanded() {
			// Tool expansion not supported in RPC mode - no TUI
			return false;
		},

		setToolsExpanded(_expanded: boolean) {
			// Tool expansion not supported in RPC mode - no TUI
		},
	});

	runtimeHost.setRebindSession(async () => {
		await rebindSession();
		await session.resumePendingHumanInput();
		session.resumeSelfCompaction();
	});

	const rebindSession = async (): Promise<void> => {
		sessionGeneration++;
		commandReceipts.clear();
		session = runtimeHost.session;
		await session.bindExtensions({
			uiContext: createExtensionUIContext(),
			mode: "rpc",
			commandContextActions: {
				waitForIdle: () => session.agent.waitForIdle(),
				newSession: async (options) => runtimeHost.newSession(options),
				fork: async (entryId, forkOptions) => {
					const result = await runtimeHost.fork(entryId, forkOptions);
					return { cancelled: result.cancelled };
				},
				navigateTree: async (targetId, options) => {
					const result = await session.navigateTree(targetId, {
						summarize: options?.summarize,
						customInstructions: options?.customInstructions,
						replaceInstructions: options?.replaceInstructions,
						label: options?.label,
					});
					return { cancelled: result.cancelled };
				},
				switchSession: async (sessionPath, options) => {
					return runtimeHost.switchSession(sessionPath, options);
				},
				reload: async () => {
					await session.reload();
				},
			},
			shutdownHandler: () => {
				shutdownRequested = true;
			},
			onError: (err) => {
				output({ type: "extension_error", extensionPath: err.extensionPath, event: err.event, error: err.error });
			},
		});

		unsubscribe?.();
		unsubscribeBackpressure?.();
		unsubscribe = session.subscribe(
			(event) => {
				output(projectSessionEventForJson(event));
			},
			{ publishesMessageEdits: true },
		);
		unsubscribeBackpressure = session.agent.subscribe(
			async () => {
				await io.waitForStdoutBackpressure();
			},
			{ publishesMessageEdits: true },
		);
		session.announceRestoredQueuedInput();
		session.restoreOrdinaryWorkAfterResume();
	};

	await rebindSession();
	const cleanupSignalHandlers = io.onTerminationSignal((exitCode, signal) => {
		void shutdown(exitCode, signal);
	});
	// A client that went away: the host shuts down in order (dispose, closing warnings to stderr) and exits 1, instead of the output
	// guard ending the process before the dispose and with the warnings lost.
	let outputFailed = false;
	const unregisterOutputFailure = io.onOutputFailure(() => {
		if (shuttingDown) {
			// A further failure while the shutdown runs (every queued write inherits the failed tail): the owner stays registered
			// through the dispose and flush, so the output guard never ends the process mid-dispose. It is marked and re-routed;
			// the cleanup already running is not restarted.
			outputFailed = true;
			terminalWarnings.release();
			return;
		}
		outputFailed = true;
		// The stream is gone: warnings from here on go to the terminal's own sink (stderr), not to the dead stream.
		terminalWarnings.release();
		void shutdown(1);
	});

	// Handle a single command
	const handleCommand = async (command: RpcCommand): Promise<RpcResponse | undefined> => {
		const id = command.id;
		if (runtimeHost.isReplacing) {
			return error(id, command.type, "Session replacement is in progress; retry this command after it completes.");
		}

		switch (command.type) {
			// =================================================================
			// Prompting
			// =================================================================

			case "prompt": {
				// The receipt settles at admission, while the prompt run remains tracked through completion.
				const receipt = Promise.withResolvers<RpcResponse>();
				const respond = receipt.resolve;
				const promptRun = session.prompt(command.message, {
					images: command.images,
					streamingBehavior: command.streamingBehavior,
					source: "rpc",
					preflightResult: (accepted, ended) =>
						respond(
							accepted
								? success(id, "prompt")
								: ended
									? inputEnded(id, "prompt", ended)
									: error(id, "prompt", "The prompt was not accepted."),
						),
				});
				activePromptRuns.add(promptRun);
				void promptRun
					.then(
						() => respond(error(id, "prompt", "The prompt was not accepted.")),
						(e: unknown) => respond(error(id, "prompt", e instanceof Error ? e.message : String(e))),
					)
					.finally(() => {
						activePromptRuns.delete(promptRun);
					});
				return receipt.promise;
			}

			case "steer": {
				const { ended } = await session.steer(command.message, command.images);
				return ended ? inputEnded(id, "steer", ended) : success(id, "steer");
			}

			case "follow_up": {
				const { ended } = await session.followUp(command.message, command.images);
				return ended ? inputEnded(id, "follow_up", ended) : success(id, "follow_up");
			}

			case "clear_queue": {
				const cleared = session.clearQueue();
				cancelWaitingInputs(cleared);
				return success(id, "clear_queue", cleared);
			}

			case "abort": {
				cancelWaitingInputs();
				await session.abort("rpc abort");
				return success(id, "abort");
			}

			case "new_session": {
				if (activePromptRuns.size > 0) {
					return error(id, "new_session", "Cannot replace the session while a prompt is in progress.");
				}
				const options = command.parentSession ? { parentSession: command.parentSession } : undefined;
				const result = await runtimeHost.newSession(options);
				return success(id, "new_session", result);
			}

			// =================================================================
			// State
			// =================================================================

			case "get_state": {
				const state: RpcSessionState = {
					model: session.model,
					thinkingLevel: session.thinkingLevel,
					isStreaming: session.isStreaming,
					isCompacting: session.isCompacting,
					steeringMode: session.steeringMode,
					followUpMode: session.followUpMode,
					sessionFile: session.sessionFile,
					sessionId: session.sessionId,
					sessionName: session.sessionName,
					autoCompactionEnabled: session.autoCompactionEnabled,
					messageCount: session.messages.length,
					pendingMessageCount: session.pendingMessageCount,
				};
				return success(id, "get_state", state);
			}

			// =================================================================
			// Model
			// =================================================================

			case "set_model": {
				const models = await runtimeHost.services.modelRegistry.getAvailable();
				const model = models.find((m) => m.provider === command.provider && m.id === command.modelId);
				if (!model) {
					return error(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
				}
				await session.setModel(model);
				return success(id, "set_model", model);
			}

			case "cycle_model": {
				const result = await session.cycleModel();
				if (!result) {
					return success(id, "cycle_model", null);
				}
				return success(id, "cycle_model", result);
			}

			case "get_available_models": {
				const models = await runtimeHost.services.modelRegistry.getAvailable();
				return success(id, "get_available_models", { models });
			}

			// =================================================================
			// Thinking
			// =================================================================

			case "set_thinking_level": {
				session.setThinkingLevel(command.level);
				return success(id, "set_thinking_level");
			}

			case "cycle_thinking_level": {
				const level = await session.cycleThinkingLevel();
				if (!level) {
					return success(id, "cycle_thinking_level", null);
				}
				return success(id, "cycle_thinking_level", { level });
			}

			case "get_available_thinking_levels": {
				const levels = session.getAvailableThinkingLevels();
				return success(id, "get_available_thinking_levels", { levels });
			}

			// =================================================================
			// Queue Modes
			// =================================================================

			case "set_steering_mode": {
				session.setSteeringMode(command.mode);
				return success(id, "set_steering_mode");
			}

			case "set_follow_up_mode": {
				session.setFollowUpMode(command.mode);
				return success(id, "set_follow_up_mode");
			}

			// =================================================================
			// Compaction
			// =================================================================

			case "compact": {
				const result = await session.compact(command.customInstructions);
				return success(id, "compact", result);
			}

			case "set_auto_compaction": {
				session.setAutoCompactionEnabled(command.enabled);
				return success(id, "set_auto_compaction");
			}

			case "get_self_compaction": {
				return success(id, "get_self_compaction", session.getSelfCompactionInfo());
			}

			case "self_compact_now": {
				return success(id, "self_compact_now", await session.selfCompactNow());
			}

			// =================================================================
			// Retry
			// =================================================================

			case "set_auto_retry": {
				session.setAutoRetryEnabled(command.enabled);
				return success(id, "set_auto_retry");
			}

			case "abort_retry": {
				session.abortRetry();
				return success(id, "abort_retry");
			}

			// =================================================================
			// Bash
			// =================================================================

			case "bash": {
				const result = await session.executeBash(command.command, undefined, {
					excludeFromContext: command.excludeFromContext,
				});
				return success(id, "bash", result);
			}

			case "abort_bash": {
				session.abortBash();
				return success(id, "abort_bash");
			}

			// =================================================================
			// Session
			// =================================================================

			case "get_session_stats": {
				const stats = session.getSessionStats();
				return success(id, "get_session_stats", stats);
			}

			case "get_autonomy_status": {
				return success(id, "get_autonomy_status", { status: await session.autonomyStatus() });
			}

			case "get_tool_repair_health": {
				return success(id, "get_tool_repair_health", { report: session.formatToolRepairHealthReport() });
			}

			case "tool_probe": {
				return success(id, "tool_probe", await session.probeToolCalling(command.model));
			}

			case "remove_tool_repair_rule": {
				return success(id, "remove_tool_repair_rule", {
					removed: session.removeToolRepairRule(command.model, command.mode),
				});
			}

			case "reset_tool_protocol": {
				return success(id, "reset_tool_protocol", {
					removed: session.resetToolProtocolCalibration(command.model),
				});
			}

			case "export_html": {
				const path = await session.exportToHtml(command.outputPath);
				return success(id, "export_html", { path });
			}

			case "switch_session": {
				if (activePromptRuns.size > 0) {
					return error(id, "switch_session", "Cannot replace the session while a prompt is in progress.");
				}
				const result = await runtimeHost.switchSession(command.sessionPath);
				return success(id, "switch_session", result);
			}

			case "fork": {
				if (activePromptRuns.size > 0) {
					return error(id, "fork", "Cannot replace the session while a prompt is in progress.");
				}
				const result = await runtimeHost.fork(command.entryId);
				return success(id, "fork", {
					text: result.selectedText,
					...(result.pasted ? { pasted: result.pasted } : {}),
					cancelled: result.cancelled,
				});
			}

			case "clone": {
				if (activePromptRuns.size > 0) {
					return error(id, "clone", "Cannot replace the session while a prompt is in progress.");
				}
				const leafId = runtimeHost.sessionManager.getLeafId();
				if (!leafId) {
					return error(id, "clone", "Cannot clone session: no current entry selected");
				}
				const result = await runtimeHost.fork(leafId, { position: "at" });
				return success(id, "clone", { cancelled: result.cancelled });
			}

			case "get_fork_messages": {
				const messages = session.getUserMessagesForForking();
				return success(id, "get_fork_messages", { messages });
			}

			case "get_last_assistant_text": {
				const text = session.getLastAssistantText();
				return success(id, "get_last_assistant_text", { text });
			}

			case "set_session_name": {
				const name = command.name.trim();
				if (!name) {
					return error(id, "set_session_name", "Session name cannot be empty");
				}
				session.setSessionName(name);
				return success(id, "set_session_name");
			}

			// =================================================================
			// Messages
			// =================================================================

			case "get_messages": {
				return success(id, "get_messages", { messages: session.messages });
			}

			// =================================================================
			// Commands (available for invocation via prompt)
			// =================================================================

			case "get_commands": {
				const commands: RpcSlashCommand[] = [];

				for (const command of runtimeHost.extensionRunner.getRegisteredCommands()) {
					commands.push({
						name: command.invocationName,
						description: command.description,
						source: "extension",
						sourceInfo: command.sourceInfo,
					});
				}

				for (const template of session.promptTemplates) {
					commands.push({
						name: template.name,
						description: template.description,
						source: "prompt",
						sourceInfo: template.sourceInfo,
					});
				}

				for (const skill of session.resourceLoader.getActiveSkills()) {
					commands.push({
						name: `skill:${skill.name}`,
						description: skill.description,
						source: "skill",
						sourceInfo: skill.sourceInfo,
					});
				}

				return success(id, "get_commands", { commands });
			}

			default: {
				const unknownCommand = command as { type: string };
				return error(undefined, unknownCommand.type, `Unknown command: ${unknownCommand.type}`);
			}
		}
	};

	const executeCommand = async (command: RpcCommand): Promise<RpcResponse | undefined> => {
		if (shuttingDown || shutdownRequested) return error(command.id, command.type, "RPC host is shutting down.");
		try {
			return await handleCommand(command);
		} catch (commandError: unknown) {
			return error(
				command.id,
				command.type,
				commandError instanceof Error ? commandError.message : String(commandError),
			);
		}
	};

	const withCommandReceipt = (
		command: RpcCommand,
		dispatch: () => Promise<RpcResponse | undefined>,
	): Promise<RpcResponse | undefined> => {
		const { id, ...payload } = command;
		if (id === undefined) return dispatch();
		const key = crypto
			.createHash("sha256")
			.update(strictCanonicalJson([sessionGeneration, id, payload]))
			.digest("hex");
		const existing = commandReceipts.get(key);
		if (existing) {
			commandReceipts.delete(key);
			commandReceipts.set(key, existing);
			return existing.response;
		}
		if (commandReceipts.size >= 1024) {
			let evictable: string | undefined;
			for (const [key, receipt] of commandReceipts) {
				if (!receipt.settled) continue;
				evictable = key;
				break;
			}
			if (evictable === undefined) {
				return Promise.resolve(
					error(id, command.type, "Too many pending RPC command receipts; retry after a command settles."),
				);
			}
			commandReceipts.delete(evictable);
		}
		const response = dispatch();
		const receipt = { response, settled: false };
		commandReceipts.set(key, receipt);
		const forget = () => {
			if (commandReceipts.get(key) === receipt) commandReceipts.delete(key);
		};
		void response.then((result) => {
			if (result?.success) receipt.settled = true;
			else forget();
		}, forget);
		return response;
	};

	const dispatchCommand = (command: RpcCommand): Promise<RpcResponse | undefined> => {
		// Reads and repeatable controls use their IDs only to correlate responses.
		if (concurrentCommands.has(command.type)) return executeCommand(command);
		const replacing = sessionReplacementCommands.has(command.type);
		// Pipelined commands behind a replacement belong to whichever session that operation leaves active.
		const afterReplacement = pendingReplacementBatch > 0;
		const deferReceipt = replacing || afterReplacement;
		const generation = sessionGeneration;
		const enqueue = (): Promise<RpcResponse | undefined> => {
			const pending = Promise.withResolvers<RpcResponse | undefined>();
			const cancellable = isRpcInputCommand(command);
			if (cancellable) waitingInputs.set(command, pending.resolve);
			if (deferReceipt) pendingReplacementBatch++;
			mutationTail = mutationTail.then(async () => {
				try {
					// A control can resolve an input's receipt early without advancing the mutation tail.
					if (cancellable && !waitingInputs.delete(command)) return;
					if (afterReplacement && !replacing) {
						pending.resolve(await withCommandReceipt(command, () => executeCommand(command)));
					} else if (!replacing && generation !== sessionGeneration) {
						pending.resolve(
							error(command.id, command.type, "The session changed before dispatch; retry the command."),
						);
					} else {
						pending.resolve(await executeCommand(command));
					}
				} catch (commandError: unknown) {
					pending.reject(commandError);
				} finally {
					if (deferReceipt) pendingReplacementBatch--;
				}
			});
			return pending.promise;
		};
		return deferReceipt ? enqueue() : withCommandReceipt(command, enqueue);
	};

	/**
	 * Check if shutdown was requested and perform shutdown if so.
	 * Called after handling each command when waiting for the next command.
	 */
	let detachInput = () => {};

	async function shutdown(exitCode = 0, signal?: NodeJS.Signals): Promise<void> {
		if (shuttingDown) {
			// A shutdown is already running. The input ending while the dispose is still running (the client closed its pipe after the
			// signal) must not cut that shutdown short. (A second termination signal never reaches here: the host's signal listeners are
			// removed when the shutdown starts, so the process handles it by default.)
			return;
		}
		shuttingDown = true;
		for (const pending of pendingExtensionRequests.values()) {
			pending.reject(new Error("RPC host shut down before the extension UI request completed."));
		}
		pendingExtensionRequests.clear();
		cleanupSignalHandlers();
		unsubscribe?.();
		unsubscribeBackpressure?.();
		// Every step runs and every cause is kept: a failed dispose and a failed flush are both reported, and the held warnings are
		// always released at the end.
		const failures: unknown[] = [];
		try {
			await runtimeHost.dispose();
		} catch (disposeError: unknown) {
			failures.push(disposeError);
		}
		try {
			await disposeHttpDispatcher();
		} catch (httpError: unknown) {
			failures.push(httpError);
		}
		try {
			detachInput();
			io.stdin.pause();
			// A client that stopped reading must not hold a SIGTERM exit forever, but the closing warnings the dispose queued still get
			// a short window to reach it; a normal shutdown waits for the flush to finish.
			if (outputFailed) {
				// The output stream is dead: there is nothing to flush to, and the closing warnings go to stderr at the release below.
			} else if (signal === "SIGTERM") {
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([
						io.flushStdout(),
						new Promise<void>((resolve) => {
							timer = setTimeout(resolve, SIGTERM_FLUSH_MS);
						}),
					]);
				} finally {
					clearTimeout(timer);
				}
			} else {
				await io.flushStdout();
			}
		} catch (flushError: unknown) {
			failures.push(flushError);
		} finally {
			// The stream is closed: any warning from here on goes to stderr.
			terminalWarnings.release();
			// The failure owner leaves only now, with the cleanup done: until here a failing queued write is routed, not fatal.
			unregisterOutputFailure();
		}
		if (failures.length > 0) {
			// Every cause is reported, and the process still exits: a throw here would leave an RPC host with its signal handlers already
			// removed and its stdin detached, or crash it with the wrong status.
			const detail = failures.map(describeCause).join("; ");
			io.stderr(`${neutralizeControls(`RPC shutdown failed: ${detail}`)}\n`);
			io.exit(exitCode === 0 ? 1 : exitCode);
			return;
		}
		io.exit(exitCode);
	}

	async function checkShutdownRequested(): Promise<void> {
		if (!shutdownRequested) return;
		await shutdown();
	}

	const handleInputLine = async (line: string) => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (parseError: unknown) {
			output(
				error(
					undefined,
					"parse",
					`Failed to parse command: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
				),
			);
			await io.waitForStdoutBackpressure();
			return;
		}

		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			output(error(undefined, "invalid_command", "Invalid command: expected an object with a string type."));
			await io.waitForStdoutBackpressure();
			return;
		}
		const parsedRecord = parsed as Record<string, unknown>;
		if (typeof parsedRecord.type !== "string") {
			output(error(undefined, "invalid_command", "Invalid command: expected an object with a string type."));
			await io.waitForStdoutBackpressure();
			return;
		}
		if (parsedRecord.id !== undefined && typeof parsedRecord.id !== "string") {
			output(error(undefined, "invalid_command", "Invalid command: id must be a string when provided."));
			await io.waitForStdoutBackpressure();
			return;
		}

		// Handle extension UI responses
		if (parsedRecord.type === "extension_ui_response") {
			const response = decodeRpcExtensionUIResponse(parsedRecord);
			if (!response) {
				output(
					error(
						typeof parsedRecord.id === "string" ? parsedRecord.id : undefined,
						"extension_ui_response",
						"Invalid extension UI response.",
					),
				);
				await io.waitForStdoutBackpressure();
				return;
			}
			const pending = pendingExtensionRequests.get(response.id);
			if (!pending) {
				output(error(response.id, "extension_ui_response", "Unknown or expired extension UI request id."));
				await io.waitForStdoutBackpressure();
				return;
			}
			pending.resolve(response);
			return;
		}

		const command = decodeRpcCommand(parsedRecord);
		if (!command) {
			output(
				error(
					typeof parsedRecord.id === "string" ? parsedRecord.id : undefined,
					parsedRecord.type,
					`Invalid ${parsedRecord.type} command payload.`,
				),
			);
			await io.waitForStdoutBackpressure();
			return;
		}
		const commandId = command.id;
		const commandType = command.type;
		try {
			const response = await dispatchCommand(command);
			if (response) {
				output(response);
				await io.waitForStdoutBackpressure();
			}
			await checkShutdownRequested();
		} catch (commandError: unknown) {
			output(
				error(commandId, commandType, commandError instanceof Error ? commandError.message : String(commandError)),
			);
			await io.waitForStdoutBackpressure();
		}
	};

	const onInputEnd = () => {
		void shutdown();
	};
	io.stdin.on("end", onInputEnd);

	detachInput = (() => {
		const detachJsonl = attachJsonlLineReader(io.stdin, (line) => {
			void handleInputLine(line);
		});
		return () => {
			detachJsonl();
			io.stdin.off("end", onInputEnd);
		};
	})();
	session.resumeSelfCompaction();
	void session.resumePendingHumanInput().catch((resumeError: unknown) => {
		output({
			type: "human_input_resume_error",
			error: resumeError instanceof Error ? resumeError.message : String(resumeError),
		});
	});

	// Keep process alive forever
	return new Promise(() => {});
}
