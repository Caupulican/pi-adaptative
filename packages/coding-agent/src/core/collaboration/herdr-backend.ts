import { isAbsolute } from "node:path";
import { Value } from "typebox/value";
import { utf8PrefixByBytes } from "../../kernel/utils/bounded-value.ts";
import { type BoundedCommandRunner, runBoundedCommand } from "../../utils/child-process.ts";
import {
	COLLABORATION_PANE_NOT_FOUND,
	type CollaborationAgent,
	type CollaborationAgentStatus,
	type CollaborationBackend,
	CollaborationBackendError,
	type CollaborationEvent,
	type CollaborationLocation,
	type CollaborationPane,
	type CollaborationPrompt,
	type CollaborationQuestionAnswer,
	type CollaborationRead,
	type CollaborationStart,
	type CollaborationWorkspace,
	samePaneLocation,
	samePaneOccupant,
} from "./backend.ts";
import {
	connectHerdrChannel,
	type HerdrEventChannel,
	isHerdrSocketPath,
	subscribeHerdrPaneEvents,
} from "./herdr-channel.ts";
import {
	parseHerdrAgentReply as agentReply,
	HERDR_SESSION_PATTERN,
	HERDR_STOPPED_STATES,
	herdrHandle as handle,
	herdrServerError,
	isHerdrOccupantChange,
	isHerdrStopped,
	malformedHerdrResponse as malformed,
	parseHerdrPane as pane,
	parseHerdrAgent,
	herdrRecord as record,
	herdrSequence as sequence,
	herdrTarget as target,
} from "./herdr-codec.ts";
import { herdrCommand } from "./herdr-command.ts";
import { launchHerdrCommand } from "./herdr-custom-launch.ts";
import { herdrPaneOwnership } from "./herdr-pane-ownership.ts";

const HERDR_KEY = /^[a-zA-Z0-9+_-]{1,32}$/;

function matchesNavigationPane(reply: unknown, expected: CollaborationPane, requireFocus = false): boolean {
	const result = record(reply);
	if (result.type !== "pane_info") return malformed();
	return samePaneLocation(pane(result.pane), expected) && (!requireFocus || record(result.pane).focused === true);
}

async function inspectNavigationPane(
	channel: HerdrEventChannel,
	expected: CollaborationPane,
	requireFocus = false,
): Promise<boolean> {
	return matchesNavigationPane(
		await channel.request("pane.get", { pane_id: target(expected.paneId) }),
		expected,
		requireFocus,
	);
}

function matchesAgentTarget(agent: CollaborationAgent, value: string): boolean {
	return agent.paneId === value || agent.name === value;
}

function validTurnTimeout(ms: number): boolean {
	return Number.isSafeInteger(ms) && ms >= 1 && ms <= 86400000;
}

function locationArgs(input: CollaborationLocation): string[] {
	if (!isAbsolute(input.cwd) || input.cwd.includes("\0"))
		throw new CollaborationBackendError(
			"invalid_cwd",
			"Collaboration requires an absolute working directory.",
			"not-submitted",
		);
	const args = ["--cwd", input.cwd, "--no-focus"];
	const entries = Object.entries(input.env ?? {});
	if (entries.length > 64) throw new Error("Collaboration environment exceeds 64 entries.");
	for (const [key, value] of entries) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value.includes("\0") || value.length > 16384)
			throw new Error("Invalid collaboration environment.");
		args.push("--env", `${key}=${value}`);
	}
	return args;
}

export interface HerdrBackendOptions {
	executable: string;
	session?: string;
	configPath?: string;
	run?: BoundedCommandRunner;
	socketPath?: string;
	shared?: boolean;
	connect?: (path: string, signal: AbortSignal) => Promise<HerdrEventChannel>;
}

/** All native I/O is isolated here; replacing Herdr does not replace the durable job ledger. */
export class HerdrBackend implements CollaborationBackend {
	readonly id = "herdr";
	readonly session: string;
	readonly shared: boolean;
	private readonly options: HerdrBackendOptions;
	private readonly run: BoundedCommandRunner;
	constructor(options: HerdrBackendOptions) {
		this.shared = Boolean(options.shared);
		if (this.shared) {
			if (!isHerdrSocketPath(options.socketPath))
				throw new Error("A valid socket path is required for a shared Herdr backend.");
			this.session = options.session ?? "";
		} else {
			if (!options.session || !HERDR_SESSION_PATTERN.test(options.session))
				throw new Error("An explicit named Herdr session is required for an isolated backend.");
			this.session = options.session;
		}
		this.options = options;
		this.run = options.run ?? runBoundedCommand;
	}
	private connect(path: string, timeoutMs: number, signal?: AbortSignal): Promise<HerdrEventChannel> {
		const deadline = AbortSignal.timeout(timeoutMs);
		return (this.options.connect ?? connectHerdrChannel)(
			path,
			signal ? AbortSignal.any([deadline, signal]) : deadline,
		);
	}
	private async request(
		args: string[],
		type: string | undefined,
		timeoutMs = 30000,
		signal?: AbortSignal,
	): Promise<Record<string, unknown>> {
		if (signal?.aborted)
			throw new CollaborationBackendError(
				"aborted",
				"Collaboration command cancelled before submission.",
				"not-submitted",
			);
		const sessionArgs = this.session ? ["--session", this.session] : [];
		const env: NodeJS.ProcessEnv = {
			...process.env,
			...(this.options.configPath ? { HERDR_CONFIG_PATH: this.options.configPath } : {}),
		};
		if (this.options.socketPath) {
			env.HERDR_SOCKET_PATH = this.options.socketPath;
		} else {
			delete env.HERDR_SOCKET_PATH;
		}
		const output = await this.run(this.options.executable, [...sessionArgs, ...args], {
			timeoutMs,
			signal,
			env,
		});
		if (output.reason !== "exited")
			throw new CollaborationBackendError(
				output.reason,
				`Herdr control command ${output.reason}; inspect the existing turn before continuing.`,
				output.reason === "not_found" ? "not-submitted" : "unknown",
			);
		// Herdr's void CLI wrappers intentionally suppress the raw API's success envelope.
		if (type === undefined && output.code === 0 && !output.stdout.trim()) return {};
		let decoded: unknown;
		try {
			decoded = JSON.parse(output.code === 0 ? output.stdout : output.stderr);
		} catch {
			return malformed();
		}
		const envelope = record(decoded);
		if (output.code !== 0 || envelope.error) throw herdrServerError(record(envelope.error), "control request");
		const result = record(envelope.result);
		if (type !== undefined && result.type !== type) return malformed();
		return result;
	}
	async createWorkspace(input: CollaborationLocation & { label: string }): Promise<CollaborationWorkspace> {
		if (!input.label || input.label.length > 256 || input.label.includes("\0"))
			throw new Error("Invalid collaboration workspace label.");
		const result = await this.request(
			["workspace", "create", ...locationArgs(input), "--label", input.label],
			"workspace_created",
		);
		const rootPane = pane(result.root_pane);
		if (
			record(result.workspace).workspace_id !== rootPane.workspaceId ||
			record(result.tab).tab_id !== rootPane.tabId
		)
			return malformed();
		return { workspaceId: rootPane.workspaceId, tabId: rootPane.tabId, rootPane };
	}
	async splitPane(
		input: CollaborationLocation & { paneId: string; direction?: "right" | "down" },
	): Promise<CollaborationPane> {
		return pane(
			(
				await this.request(
					[
						"pane",
						"split",
						target(input.paneId),
						"--direction",
						input.direction ?? "right",
						...locationArgs(input),
					],
					"pane_info",
				)
			).pane,
		);
	}
	async startAgent(input: CollaborationStart): Promise<CollaborationAgent> {
		if (!/^[a-z][a-z0-9_-]{0,31}$/.test(input.name) || !/^[a-z][a-z0-9_-]{0,31}$/.test(input.kind))
			throw new Error("Invalid collaboration agent name/kind.");
		const timeoutMs = input.timeoutMs ?? 30000;
		if (
			!Number.isSafeInteger(timeoutMs) ||
			timeoutMs < 1000 ||
			timeoutMs > 300000 ||
			(input.args?.length ?? 0) > 128 ||
			input.args?.some((arg) => arg.includes("\0") || arg.length > 16384)
		)
			throw new Error("Invalid agent launch arguments or timeout.");
		if (input.command !== undefined || input.executable !== undefined) {
			// Native process titles and wrapper names need not equal Herdr's known agent label.
			// Scope its documented foreground-process hint to the command, never the parent shell.
			const command = input.executable
				? herdrCommand(
						input.executable,
						input.args ?? [],
						process.platform,
						process.platform === "win32" ? {} : { HERDR_AGENT: input.kind },
					)
				: input.command;
			if (
				!this.options.socketPath ||
				!command?.trim() ||
				command.length > 16384 ||
				command.includes("\0") ||
				(input.command !== undefined && (input.executable !== undefined || input.args?.length))
			)
				throw new CollaborationBackendError(
					"invalid_command",
					"Custom launch requires a bounded complete command and event-capable session.",
					"not-submitted",
				);
			const connection = await this.connect(this.options.socketPath, timeoutMs);
			try {
				return await launchHerdrCommand(connection, {
					...input,
					paneId: target(input.paneId),
					command,
				});
			} finally {
				connection.close();
			}
		}
		const result = agentReply(
			await this.request(
				[
					"agent",
					"start",
					input.name,
					"--kind",
					input.kind,
					"--pane",
					target(input.paneId),
					"--timeout",
					String(timeoutMs),
					"--",
					...(input.args ?? []),
				],
				"agent_started",
				timeoutMs + 5000,
			),
		);
		if (result.name !== input.name || result.paneId !== input.paneId || result.kind !== input.kind)
			return malformed();
		return result;
	}
	async getAgent(value: string, signal?: AbortSignal): Promise<CollaborationAgent> {
		const result = agentReply(await this.request(["agent", "get", target(value)], "agent_info", 30000, signal));
		if (!matchesAgentTarget(result, value)) return malformed();
		return result;
	}
	async listAgents(): Promise<CollaborationAgent[]> {
		const result = await this.request(["agent", "list"], "agent_list");
		if (!Array.isArray(result.agents) || result.agents.length > 256) return malformed();
		return result.agents.map(parseHerdrAgent);
	}
	async prompt(input: CollaborationPrompt, signal?: AbortSignal): Promise<CollaborationAgent> {
		if (
			!input.text.trim() ||
			Buffer.byteLength(input.text) > 65536 ||
			input.text.includes("\0") ||
			!validTurnTimeout(input.timeoutMs)
		)
			throw new CollaborationBackendError(
				"invalid_prompt",
				"Invalid collaboration prompt or deadline.",
				"not-submitted",
			);
		const before = await this.getAgent(input.target);
		if (
			(input.terminalId && input.terminalId !== before.terminalId) ||
			!before.interactiveReady ||
			before.launchPending ||
			(before.status !== "idle" && before.status !== "done")
		)
			throw new CollaborationBackendError(
				"agent_not_ready",
				"Agent is not an idle, ready, matching pane occupant.",
				"not-submitted",
			);
		if (!this.options.socketPath)
			throw new CollaborationBackendError(
				"event_channel_missing",
				"Prompt submission requires a Herdr socket.",
				"not-submitted",
			);
		// The prompt travels on the socket, never as a process argument other local users can list. The request is
		// the CLI's `--wait --timeout` with its documented default states named, so the wait never rests on a
		// server-side default for an omitted `until`.
		const connection = await this.connect(this.options.socketPath, input.timeoutMs + 5000, signal);
		let prompted: Record<string, unknown>;
		try {
			prompted = record(
				await connection.request("agent.prompt", {
					target: before.paneId,
					text: input.text,
					wait: { timeout_ms: input.timeoutMs, until: HERDR_STOPPED_STATES },
				}),
			);
		} finally {
			connection.close();
		}
		if (prompted.type !== "agent_prompted") return malformed();
		const result = agentReply(prompted);
		if (!samePaneOccupant(result, before))
			throw new CollaborationBackendError(
				"occupant_changed",
				"The collaboration pane occupant changed during the turn.",
			);
		if (!isHerdrStopped(result.status))
			throw new CollaborationBackendError(
				"not_settled",
				"Herdr returned a nonterminal agent state; the turn remains unresolved.",
			);
		return result;
	}
	async answerQuestion(input: CollaborationQuestionAnswer, signal?: AbortSignal): Promise<CollaborationAgent> {
		if (!this.options.socketPath)
			throw new CollaborationBackendError(
				"event_channel_missing",
				"Question answers require an event-capable Herdr session.",
				"not-submitted",
			);
		if (
			!input.terminalId ||
			(!input.text && !input.keys?.length) ||
			(input.text?.length ?? 0) > 16384 ||
			input.text?.includes("\0") ||
			(input.keys?.length ?? 0) > 32 ||
			input.keys?.some((key) => !HERDR_KEY.test(key)) ||
			!validTurnTimeout(input.timeoutMs)
		)
			throw new CollaborationBackendError(
				"invalid_answer",
				"Invalid collaboration question answer.",
				"not-submitted",
			);
		const connection = await this.connect(this.options.socketPath, input.timeoutMs, signal);
		try {
			const requested = target(input.target);
			const before = agentReply(await connection.request("agent.get", { target: requested }));
			if (
				!matchesAgentTarget(before, requested) ||
				before.terminalId !== input.terminalId ||
				before.status !== "blocked"
			)
				throw new CollaborationBackendError(
					"question_changed",
					"The expected blocked agent is no longer present.",
					"not-submitted",
				);
			let submitted = false;
			let terminal = false;
			let observedChange = false;
			const { promise: settled, resolve: resolveSettled, reject: rejectSettled } = Promise.withResolvers<void>();
			// Install the listener before subscription acknowledgement and before the one input write.
			const unsubscribe = connection.onEvent((value) => {
				// The channel validates only that an envelope has a truthy `event`; `data` is unvalidated,
				// so parsing can throw. This callback is dispatched from a socket data handler with no
				// try/catch of its own, so a throw here would become an uncaught host exception. Contain
				// it and settle the wait exactly once instead.
				try {
					const event = record(value);
					if (event.error) {
						terminal = true;
						return rejectSettled(
							new CollaborationBackendError(
								"connection_closed",
								"Question answer wait ended without terminal evidence.",
							),
						);
					}
					const data = record(event.data);
					if (data.pane_id !== before.paneId) return;
					// Occupant termination is evidence whether or not the answer has been written yet: an
					// answer must never be typed into a pane that is already gone.
					if (isHerdrOccupantChange(event.event)) {
						terminal = true;
						return rejectSettled(
							new CollaborationBackendError("occupant_changed", "Question answer agent exited or changed."),
						);
					}
					if (!submitted) return;
					if (event.event !== "pane.agent_status_changed") return;
					observedChange ||= data.agent_status !== "blocked";
					if (observedChange && isHerdrStopped(data.agent_status)) resolveSettled();
				} catch (error) {
					terminal = true;
					rejectSettled(error instanceof Error ? error : new Error("Malformed question answer event."));
				}
			});
			// Rejections before we await the settlement must still be consumed.
			void settled.catch(() => {});
			try {
				await subscribeHerdrPaneEvents(connection, before.paneId);
				const current = agentReply(await connection.request("agent.get", { target: before.paneId }));
				if (
					!samePaneOccupant(current, before) ||
					current.status !== "blocked" ||
					current.stateChangeSequence !== before.stateChangeSequence
				)
					throw new CollaborationBackendError(
						"question_changed",
						"The question changed before answer submission.",
						"not-submitted",
					);
				// A termination seen while the re-read was in flight makes that reply stale however valid
				// it looks. Nothing has been written, so this is a proven non-submission.
				if (terminal)
					throw new CollaborationBackendError(
						"occupant_changed",
						"The question's pane terminated before the answer was submitted.",
						"not-submitted",
					);
				submitted = true;
				await connection.request("pane.send_input", {
					pane_id: before.paneId,
					...(input.text ? { text: input.text } : {}),
					keys: input.keys ? [...input.keys] : ["enter"],
				});
				await settled;
				const after = agentReply(await connection.request("agent.get", { target: before.paneId }));
				// An exit during the final read invalidates a previously settled status.
				if (terminal || !samePaneOccupant(after, before) || !isHerdrStopped(after.status))
					throw new CollaborationBackendError(
						"occupant_changed",
						"Question answer did not settle on the expected agent.",
					);
				return after;
			} finally {
				unsubscribe();
			}
		} finally {
			connection.close();
		}
	}
	async sendKeys(targetValue: string, keys: readonly string[]): Promise<void> {
		if (keys.length === 0) return;
		for (const key of keys) {
			if (!HERDR_KEY.test(key)) throw new Error("Invalid key for send-keys.");
		}
		await this.request(["agent", "send-keys", target(targetValue), ...keys], undefined);
	}
	async readAgent(value: string, lines = 120): Promise<CollaborationRead> {
		if (!Number.isInteger(lines) || lines < 1 || lines > 2000)
			throw new Error("Collaboration read lines must be between 1 and 2000.");
		if (!this.options.socketPath)
			throw new CollaborationBackendError(
				"event_channel_missing",
				"Structured snapshot reads require a Herdr socket.",
				"not-submitted",
			);
		const connection = await this.connect(this.options.socketPath, 10000);
		let result: Record<string, unknown>;
		try {
			const response = record(
				await connection.request("agent.read", {
					target: target(value),
					source: "recent_unwrapped",
					lines,
					format: "text",
					strip_ansi: true,
				}),
			);
			if (response.type !== "pane_read") return malformed();
			result = record(response.read);
		} finally {
			connection.close();
		}
		if (
			!Value.Check(handle, result.pane_id) ||
			!Value.Check(sequence, result.revision) ||
			typeof result.text !== "string" ||
			typeof result.truncated !== "boolean"
		)
			return malformed();
		const text = utf8PrefixByBytes(result.text, 65536);
		return {
			paneId: result.pane_id,
			text,
			truncated: result.truncated || text.length < result.text.length,
			revision: result.revision,
		};
	}
	async getPane(paneId: string): Promise<CollaborationPane> {
		try {
			const result = pane((await this.request(["pane", "get", target(paneId)], "pane_info")).pane);
			return result.paneId === paneId ? result : malformed();
		} catch (error) {
			// Herdr's `pane get` exits nonzero with `{"error":{"code":"pane_not_found"}}` only when its server
			// answered; an unreachable server reports `server_not_running` and stays an ordinary failure.
			if (error instanceof CollaborationBackendError && error.code === "pane_not_found")
				throw new CollaborationBackendError(
					COLLABORATION_PANE_NOT_FOUND,
					`Herdr reports that pane ${paneId} does not exist.`,
				);
			throw error;
		}
	}
	async verifyCallerPane(expected: CollaborationPane, signal?: AbortSignal): Promise<boolean> {
		if (!this.shared || !this.options.socketPath) return false;
		const connection = await this.connect(this.options.socketPath, 10000, signal);
		try {
			return (
				(await inspectNavigationPane(connection, expected)) &&
				(await herdrPaneOwnership(connection, expected.paneId)).status === "owned"
			);
		} finally {
			connection.close();
		}
	}
	async focusPane(expected: CollaborationPane, revalidate: () => void, signal?: AbortSignal): Promise<void> {
		if (!this.options.socketPath)
			throw new CollaborationBackendError(
				"event_channel_missing",
				"Pane navigation requires a Herdr socket.",
				"not-submitted",
			);
		const connection = await this.connect(this.options.socketPath, 10000, signal);
		let submitted = false;
		try {
			if (!(await inspectNavigationPane(connection, expected)))
				throw new CollaborationBackendError(
					"occupant_changed",
					"The selected terminal changed before navigation.",
					"not-submitted",
				);
			signal?.throwIfAborted();
			revalidate();
			// shortcut: focus lacks an atomic terminal precondition; use conditional focus when Herdr supports it.
			// Both observations must match. Navigation sends no input and never replays an uncertain focus.
			submitted = true;
			const result = await connection.request("pane.focus", { pane_id: expected.paneId });
			if (
				!matchesNavigationPane(result, expected, true) ||
				!(await inspectNavigationPane(connection, expected, true))
			)
				throw new CollaborationBackendError(
					"occupant_changed",
					"The terminal or focus changed during navigation. Focus may have moved.",
				);
			revalidate();
		} catch (error) {
			throw new CollaborationBackendError(
				error instanceof CollaborationBackendError ? error.code : "navigation_failed",
				error instanceof Error ? error.message : "Collaboration navigation failed.",
				submitted ? "unknown" : "not-submitted",
			);
		} finally {
			connection.close();
		}
	}
	async closePane(paneId: string): Promise<void> {
		await this.request(["pane", "close", target(paneId)], undefined);
	}
	async closeWorkspace(workspaceId: string): Promise<void> {
		if (this.shared)
			throw new CollaborationBackendError(
				"shared_workspace_protected",
				"Cannot close workspace on a shared Herdr session; the shared session is not owned by this job.",
				"not-submitted",
			);
		await this.request(["workspace", "close", target(workspaceId)], undefined);
	}
	async stopSession(): Promise<void> {
		if (this.shared)
			throw new CollaborationBackendError(
				"shared_session_protected",
				"Cannot stop server on a shared Herdr session; close owned job panes instead.",
				"not-submitted",
			);
		await this.request(["server", "stop"], undefined);
	}
	async subscribeEvents(
		paneId: string,
		listener: (event: CollaborationEvent) => void,
		signal?: AbortSignal,
	): Promise<() => void> {
		if (!this.options.socketPath) return () => {};
		const abortSignal = signal ?? new AbortController().signal;
		const connection = await (this.options.connect ?? connectHerdrChannel)(this.options.socketPath, abortSignal);
		let released = false;
		let unsubscribeEvents: (() => void) | undefined;
		/** Idempotent teardown: the returned unsubscribe and the malformed-event path share it. */
		const release = (): void => {
			if (released) return;
			released = true;
			unsubscribeEvents?.();
			connection.close();
		};
		try {
			unsubscribeEvents = connection.onEvent((value) => {
				// Dispatched from a socket data handler with no try/catch: a parse throw here would be an
				// uncaught host exception. A payload this adapter cannot read also means the subscription
				// can no longer be trusted, so release it and report the terminal event the owning wait
				// already understands -- exactly once, through the same channel as a real closure.
				try {
					const event = record(value);
					if (event.error) {
						listener({ type: "connection_closed" });
						return;
					}
					const data = record(event.data);
					if (data.pane_id && data.pane_id !== paneId) return;
					const eventPane = typeof data.pane_id === "string" ? data.pane_id : undefined;
					if (isHerdrOccupantChange(event.event)) {
						listener({ type: event.event, paneId: eventPane });
					} else if (event.event === "pane.agent_status_changed") {
						listener({
							type: "agent_status_changed",
							paneId: eventPane,
							status:
								typeof data.agent_status === "string"
									? (data.agent_status as CollaborationAgentStatus)
									: undefined,
						});
					}
				} catch {
					release();
					listener({ type: "connection_closed" });
				}
			});
			await subscribeHerdrPaneEvents(connection, paneId);
			return release;
		} catch (error) {
			release();
			throw error;
		}
	}
	async notify(title: string, body: string): Promise<void> {
		if (!title || title.length > 256 || body.length > 2000 || `${title}${body}`.includes("\0"))
			throw new Error("Invalid collaboration notification.");
		await this.request(["notification", "show", title, "--body", body, "--sound", "none"], "notification_show");
	}
	async reportMetadata(
		workspaceId: string,
		tokens: Readonly<Record<string, string | null>>,
		seq: number,
	): Promise<void> {
		if (!Value.Check(sequence, seq) || Object.keys(tokens).length > 32)
			throw new Error("Invalid collaboration metadata sequence or size.");
		const args = [
			"workspace",
			"report-metadata",
			target(workspaceId),
			"--source",
			"pi-collaboration",
			"--seq",
			String(seq),
		];
		for (const [key, value] of Object.entries(tokens)) {
			if (!/^[A-Za-z0-9_-]{1,32}$/.test(key) || (value !== null && (value.length > 256 || value.includes("\0"))))
				throw new Error("Invalid collaboration metadata token.");
			args.push(value === null ? "--clear-token" : "--token", value === null ? key : `${key}=${value}`);
		}
		await this.request(args, undefined);
	}
}
