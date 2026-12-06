/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `pi -p "prompt"` - text output
 * - `pi --mode json "prompt"` - JSON event stream
 */

import type { AssistantMessage, ImageContent } from "@caupulican/pi-ai";
import type { AgentSessionRuntime } from "../core/agent-session-runtime.ts";
import { expandMessageForDisplay } from "../core/context/path-alias-display.ts";
import { disposeHttpDispatcher } from "../core/http-dispatcher.ts";
import { setInterfaceLanguage } from "../core/language/interface-text.ts";
import { flushRawStdout, writeRawStdout } from "../core/output-guard.ts";
import { describeCause, neutralizeControls } from "../core/terminal-warnings.ts";
import { projectSessionEventForJson } from "./json-event-projection.ts";
import { decidePrintOutcome, selectReplyMessage } from "./print-outcome.ts";
import { registerTerminationSignalHandlers } from "./termination-signals.ts";

/**
 * Sentinel prefix for the cumulative-usage line emitted to stderr in text print mode under
 * `--print-usage`. A spawner (subagent extension, auto-learn runner) greps stderr for this prefix
 * and `JSON.parse`s the remainder ({@link Usage}) to roll the child's cost up via
 * `pi.reportSpawnedUsage`. See the Cost Aggregation design.
 */
export const PRINT_USAGE_LINE_PREFIX = "__PI_USAGE__";

/**
 * Options for print mode.
 */
export interface PrintModeOptions {
	/** Output mode: "text" for final response only, "json" for all events */
	mode: "text" | "json";
	/** Array of additional prompts to send after initialMessage */
	messages?: string[];
	/** First message to send (may contain @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
	/**
	 * Emit the session's cumulative usage at exit so a spawner can roll this child's cost up.
	 * - text mode: one `__PI_USAGE__<json>` line to stderr (keeps stdout = the answer).
	 * - json mode: a terminal `{type:"result", usage, outcome}` event is always emitted regardless of this flag.
	 */
	printUsage?: boolean;
	/** Pass prompts verbatim without slash-command or prompt-template expansion. */
	literalPrompt?: boolean;
}

/**
 * Run in print (single-shot) mode.
 * Sends prompts to the agent and outputs the result.
 */
export async function runPrintMode(runtimeHost: AgentSessionRuntime, options: PrintModeOptions): Promise<number> {
	const { mode, messages = [], initialMessage, initialImages, printUsage, literalPrompt = false } = options;
	const promptFlags = literalPrompt ? { expandPromptTemplates: false, processSlashCommands: false } : {};
	// This mode draws no interface: its text is English, whatever language a screen before it was drawn in.
	setInterfaceLanguage("en");
	let exitCode = 0;
	let session = runtimeHost.session;
	let unsubscribe: (() => void) | undefined;
	let disposal: Promise<void> | undefined;
	const cleanupFailures: unknown[] = [];

	const disposeRuntime = (): Promise<void> => {
		disposal ??= (async () => {
			const failures: unknown[] = [];
			for (const dispose of [
				() => unsubscribe?.(),
				() => runtimeHost.dispose(),
				() => disposeHttpDispatcher(),
				flushRawStdout,
			]) {
				try {
					await dispose();
				} catch (error) {
					failures.push(error);
				}
			}
			if (failures.length === 1) throw failures[0];
			if (failures.length > 1) throw new AggregateError(failures, "Print runtime, HTTP and output shutdown failed");
		})();
		return disposal;
	};

	const cleanupSignalHandlers = registerTerminationSignalHandlers((exitCode) => {
		void disposeRuntime().then(
			() => process.exit(exitCode),
			(error: unknown) => {
				console.error(neutralizeControls(`Print shutdown failed: ${describeCause(error)}`));
				process.exit(exitCode === 0 ? 1 : exitCode);
			},
		);
	});

	runtimeHost.setRebindSession(async () => {
		await rebindSession();
	});

	const rebindSession = async (): Promise<void> => {
		session = runtimeHost.session;
		await session.bindExtensions({
			mode: "print",
			commandContextActions: {
				waitForIdle: () => session.agent.waitForIdle(),
				newSession: async (newSessionOptions) => runtimeHost.newSession(newSessionOptions),
				fork: async (entryId, forkOptions) => {
					const result = await runtimeHost.fork(entryId, forkOptions);
					return { cancelled: result.cancelled };
				},
				navigateTree: async (targetId, navigateOptions) => {
					const result = await session.navigateTree(targetId, {
						summarize: navigateOptions?.summarize,
						customInstructions: navigateOptions?.customInstructions,
						replaceInstructions: navigateOptions?.replaceInstructions,
						label: navigateOptions?.label,
					});
					return { cancelled: result.cancelled };
				},
				switchSession: async (sessionPath, switchOptions) => {
					return runtimeHost.switchSession(sessionPath, switchOptions);
				},
				reload: async () => {
					await session.reload();
				},
			},
			onError: (err) => {
				console.error(`Extension error (${err.extensionPath}): ${err.error}`);
			},
		});

		unsubscribe?.();
		unsubscribe = session.subscribe(
			(event) => {
				if (mode === "json") {
					writeRawStdout(`${JSON.stringify(projectSessionEventForJson(event))}\n`);
				} else if (event.type === "warning") {
					const shown = neutralizeControls(event.message);
					console.warn(event.severity === "info" ? shown : `Warning: ${shown}`);
				}
			},
			{ publishesMessageEdits: true },
		);
		session.announceRestoredQueuedInput();
		session.resumeSelfCompaction();
	};

	try {
		if (mode === "json") {
			const header = runtimeHost.sessionManager.getHeader();
			if (header) {
				writeRawStdout(`${JSON.stringify(header)}\n`);
			}
		}

		await rebindSession();
		await session.waitForSelfCompactionHandoff();
		if (!initialMessage && messages.length === 0) {
			session.restoreOrdinaryWorkAfterResume();
			await session.waitForForegroundIdle();
		}

		if (initialMessage) {
			await session.prompt(initialMessage, { images: initialImages, ...promptFlags });
			await session.waitForSelfCompactionHandoff();
		}

		for (const [index, message] of messages.entries()) {
			// A prompt resolves when its run ends, but work the run left behind (System One checking the
			// answer, an armed continuation) still holds the session; the next message waits for it.
			if (initialMessage || index > 0) await session.waitForForegroundIdle();
			await session.prompt(message, literalPrompt ? promptFlags : undefined);
			await session.waitForSelfCompactionHandoff();
		}

		const lastMessage = selectReplyMessage(session.state.messages);
		const outcome = decidePrintOutcome(lastMessage);
		if (outcome.outcome === "failed") exitCode = 1;

		if (mode === "text") {
			if (lastMessage?.role === "bashExecution") {
				writeRawStdout(`${lastMessage.output}\n`);
			} else if (lastMessage?.role === "assistant") {
				const assistantMsg = lastMessage as AssistantMessage;
				// A reply cut off at the output limit still prints the text it has.
				if (outcome.outcome === "completed" || assistantMsg.stopReason === "length") {
					// Aliases are a wire-format token optimization; the operator reads real paths.
					const shown = expandMessageForDisplay(session.peekPathAliasTable(), assistantMsg) as AssistantMessage;
					for (const content of shown.content) {
						if (content.type === "text") {
							writeRawStdout(`${content.text}\n`);
						}
					}
				}
			}
			if (outcome.outcome === "failed" && lastMessage?.role === "assistant") console.error(outcome.error);
		}

		// Emit cumulative session usage so a spawner can roll this child's cost into its own
		// footer (Cost Aggregation). json: a terminal authoritative `result` event; text: an
		// opt-in (`--print-usage`) sentinel line on stderr, leaving stdout = the answer.
		const cumulativeUsage = session.getCumulativeUsage();
		if (mode === "json") {
			writeRawStdout(`${JSON.stringify({ type: "result", usage: cumulativeUsage, ...outcome })}\n`);
		} else if (printUsage) {
			process.stderr.write(`${PRINT_USAGE_LINE_PREFIX}${JSON.stringify(cumulativeUsage)}\n`);
		}
	} catch (error: unknown) {
		console.error(error instanceof Error ? error.message : String(error));
		exitCode = 1;
	} finally {
		for (const cleanup of [cleanupSignalHandlers, disposeRuntime]) {
			try {
				await cleanup();
			} catch (error) {
				cleanupFailures.push(error);
			}
		}
	}
	if (cleanupFailures.length === 1) throw cleanupFailures[0];
	if (cleanupFailures.length > 1) throw new AggregateError(cleanupFailures, "Print shutdown and output flush failed");
	return exitCode;
}
