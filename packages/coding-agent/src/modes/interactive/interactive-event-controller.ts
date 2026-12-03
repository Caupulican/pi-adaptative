import type { AssistantMessage } from "@caupulican/pi-ai";
import { isFirstTokenEvent } from "@caupulican/pi-ai/event-stream";
import { type Container, type Loader, type MarkdownTheme, Spacer, Text, type TUI } from "@caupulican/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { AgentSessionEvent } from "../../core/agent-session-contracts.ts";
import { expandArgumentsForDisplay, StreamingPathAliasDisplay } from "../../core/context/path-alias-display.ts";
import type { FooterDataProvider } from "../../core/footer-data-provider.ts";
import { englishText, interfaceText } from "../../core/language/interface-text.ts";
import { latestAssistantCommentaryLabel } from "../../core/message-phase.ts";
import type { ProviderAdmissionWaitEvent } from "../../core/provider-admission/gate.ts";
import { isRecordObject } from "../../core/util/value-guards.ts";
import type { WaitEndReport } from "../../core/util/wait.ts";
import { getToolCallRepairInfo } from "../../kernel/agent-loop.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import { type AgentMessage, retainedToolInvocation, type ToolCallRepairInfo } from "../../kernel/index.ts";
import type { SessionManager } from "../../kernel/node.ts";
import { keyText } from "../../presentation/keybinding-hints.ts";
import { theme } from "../../presentation/theme-model.ts";
import { abortedTurnText } from "./aborted-turn.ts";
import type { ActiveToolCallRegistry } from "./components/active-tool-call-registry.ts";
import {
	type ActivityLaneComponent,
	type ActivityLaneKind,
	BACKGROUND_TOOL_ACTIVITY_ID_PREFIX,
	backgroundToolActivityId,
	RUNTIME_TURN_ACTIVITY_ID,
} from "./components/activity-lane.ts";
import { AssistantMessageComponent } from "./components/assistant-message.ts";
import { CountdownTimer } from "./components/countdown-timer.ts";
import type { CustomEditor } from "./components/custom-editor.ts";
import type { FooterComponent } from "./components/footer.ts";
import type { MarkdownTransformFn } from "./components/markdown-transform.ts";
import { type ReplyBylineTracker, replyByline, replyModelRef } from "./components/reply-byline.ts";
import type { ToolExecutionState } from "./components/tool-execution.ts";
import { createRunningWorkbenchToolPreview } from "./components/workbench-tool-preview.ts";
import { type MisalignmentBlock, misalignmentBlock } from "./misalignment-continuation.ts";
import type { RuntimeStatusController } from "./runtime-status-controller.ts";
import type { WorkbenchController } from "./workbench-controller.ts";

/** A provider admission wait's end as the activity lane shows it. */
interface AdmissionWaitEndLine {
	readonly label: string;
	readonly status: "failure" | "neutral";
}

/**
 * How a provider admission wait's end reads in the activity lane, from its typed end: a wait that was refused,
 * cancelled or let through only by its spent budget never reads as admitted.
 */
function admissionWaitEnd(event: ProviderAdmissionWaitEvent): AdmissionWaitEndLine {
	const labels = interfaceText().interactive;
	const after = labels.waitedFor(Math.ceil((event.waitedMs ?? 0) / 1000));
	const end: WaitEndReport = event.end ?? { kind: "satisfied", by: "provider_admission" };
	switch (end.kind) {
		case "satisfied":
			return { label: labels.admitted(event.provider, after), status: "neutral" };
		case "timed_out":
			// At its budget a capacity wait goes anyway and an emergency stop refuses; a reset wait reads the limit again.
			if (event.reason === "capacity")
				return { label: labels.admittedAtBudget(event.provider, after), status: "neutral" };
			if (event.reason === "emergency_stop")
				return { label: labels.refusedEmergencyStop(event.provider, after), status: "failure" };
			return { label: labels.waitBudgetSpent(event.provider, after), status: "neutral" };
		case "aborted":
			return { label: labels.waitCancelled(event.provider, after), status: "neutral" };
		case "unavailable":
			return { label: labels.notAdmitted(event.provider, after, end.cause), status: "failure" };
		case "steered":
			return { label: labels.waitInterrupted(event.provider, after), status: "neutral" };
		case "disposed":
			return { label: labels.waitClosed(event.provider, after), status: "neutral" };
	}
}

/** The compaction fallback cause as the owner reads it; the raw cause stays in the harness log. */
function compactionFallbackCauseText(cause: string): string {
	harnessLog.debug("ui", "a compaction used its fallback checkpoint", { cause });
	return interfaceText().notices.compactionFallbackCause(cause.replace(/^fallback:/, ""));
}

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface InteractiveEventControllerSettingsSource {
	getShowTerminalProgress(): boolean;
}

/** What the event controller needs from the interactive host; the streaming reply and retry/compaction escape state it owns itself. */
export interface InteractiveEventPort {
	readonly hasHumanAudience: boolean;
	readonly ui: TUI;
	readonly footer: FooterComponent;
	readonly footerDataProvider: FooterDataProvider;
	readonly defaultEditor: CustomEditor;
	readonly statusContainer: Container;
	readonly chatContainer: Container;
	readonly activityLane: ActivityLaneComponent | undefined;
	/** Owns the working loader (`loadingAnimation`) and the working-visibility state this controller reads and drives. */
	readonly runtimeStatus: RuntimeStatusController;
	readonly replyBylines: ReplyBylineTracker;
	/** The display name of a `provider/model` ref, as the status line shows it. */
	findModelName(modelRef: string): string | undefined;
	readonly activeToolCalls: ActiveToolCallRegistry;
	getSession(): AgentSession;
	getSessionManager(): SessionManager;
	getSettings(): InteractiveEventControllerSettingsSource;
	getWorkbench(): WorkbenchController | undefined;
	isInitialized(): boolean;
	isThinkingHidden(): boolean;
	init(): Promise<void>;
	clearActiveToolCalls(options?: { keepPendingResults?: boolean }): void;
	updatePendingMessagesDisplay(): void;
	updateTerminalTitle(): void;
	refreshActivityLane(): void;
	updateEditorBorderColor(): void;
	showError(message: string): void;
	addMessageToChat(message: AgentMessage): void;
	/** Take back the transcript echo of an owner message that was never delivered (see `user_message_withdrawn`). */
	removeUserMessageFromChat(message: AgentMessage): void;
	/** Release echo associations whose exact owner message is now present in the durable session. */
	reconcileUserMessageEchoes(): void;
	getMarkdownThemeWithSettings(): MarkdownTheme;
	transformMarkdownForDisplay: MarkdownTransformFn;
	trimLiveTuiHistory(): void;
	rememberAssistantCheckpoint(component: AssistantMessageComponent, message: AssistantMessage): void;
	attachToolExecutionComponent(
		toolName: string,
		toolCallId: string,
		args: unknown,
		repair?: ToolCallRepairInfo,
	): ToolExecutionState;
	toolActivityKind(toolName: string): ActivityLaneKind;
	toolActivityLabel(toolName: string): string;
	toolActivityTerminalStatus(isError: boolean, details: unknown): "success" | "failure" | "neutral";
	isNativeReflectionEnabled(): boolean;
	maybeRunNativeReflection(messages: AgentMessage[]): void;
	maybeStartAutoLearn(): boolean;
	maybeStartAutonomyReview(messages: AgentMessage[]): boolean;
	/** A Codex misalignment block with an explanation and a steer: the owner may continue past it. */
	offerMisalignmentContinuation(block: MisalignmentBlock): void;
	checkShutdownRequested(): Promise<void>;
	/**
	 * Rebuild the visible chat from session context. When `checkpointWhenDeferred` is set and TUI
	 * history has not been loaded, render the provider context (the checkpoint) instead of the
	 * hidden-history placeholder or the pre-compaction turns.
	 */
	rebuildChatFromMessages(options?: { checkpointWhenDeferred?: boolean }): Promise<boolean>;
	flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void>;
}

const STREAMING_UI_UPDATE_INTERVAL_MS = 32;
const TOOL_PROGRESS_INTERVAL_MS = 16;
const LANE_REFRESH_TOOLS: ReadonlySet<string> = new Set(["task_steps", "goal", "delegate", "assign", "plan", "peer"]);

type ToolProgress = Extract<AgentSessionEvent, { type: "tool_execution_update" }>;

/**
 * Single owner for AgentSessionEvent -> terminal UI state transitions. Owns the streaming reply being
 * drawn (component, message, throttle clock and timer) and the escape handlers it swaps in during retry
 * and compaction; only this class writes them.
 */
export class InteractiveEventController {
	private readonly port: InteractiveEventPort;
	private streamingComponent: AssistantMessageComponent | undefined;
	private streamingMessage: AssistantMessage | undefined;
	private streamingUiUpdateTimer: ReturnType<typeof setTimeout> | undefined;
	private lastStreamingUiUpdateAt = 0;
	private readonly streamingAliases = new StreamingPathAliasDisplay();
	private readonly toolProgress = new Map<string, { component: ToolExecutionState; event: ToolProgress }>();
	private toolProgressTimer?: ReturnType<typeof setTimeout>;
	private retryEscapeHandler: (() => void) | undefined;
	private retryCountdown: CountdownTimer | undefined;
	private autoCompactionEscapeHandler: (() => void) | undefined;

	constructor(port: InteractiveEventPort) {
		this.port = port;
	}

	getStreamingComponent(): AssistantMessageComponent | undefined {
		return this.streamingComponent;
	}

	getStreamingMessage(): AssistantMessage | undefined {
		return this.streamingMessage;
	}

	/** Forgets the streaming reply when the transcript it was drawn into is replaced. */
	discardStreaming(): void {
		this.clearPendingStreamingUiUpdate();
		this.streamingAliases.clear();
		this.streamingComponent = undefined;
		this.streamingMessage = undefined;
	}

	discardToolProgress(): void {
		clearTimeout(this.toolProgressTimer);
		this.toolProgressTimer = undefined;
		this.toolProgress.clear();
	}

	private queueToolProgress(component: ToolExecutionState, event: ToolProgress): void {
		this.toolProgress.set(event.toolCallId, { component, event });
		if (this.toolProgressTimer) return;
		this.toolProgressTimer = setTimeout(() => {
			this.toolProgressTimer = undefined;
			const updates = [...this.toolProgress];
			this.toolProgress.clear();
			const workbench = this.port.getWorkbench();
			let changed = false;
			for (const [id, { component, event }] of updates) {
				if (this.port.activeToolCalls.getActive(id) !== component) continue;
				const partialResult = { ...event.partialResult, isError: false };
				component.updateResult(partialResult, true, event);
				workbench?.trackRunning(
					id,
					createRunningWorkbenchToolPreview(event.toolName, event.args, partialResult, workbench.attribution()),
				);
				changed = true;
			}
			if (changed) this.port.ui.requestRender();
		}, TOOL_PROGRESS_INTERVAL_MS);
	}

	private takeToolProgress(id: string, component: ToolExecutionState | undefined): ToolProgress | undefined {
		const pending = this.toolProgress.get(id);
		this.toolProgress.delete(id);
		return pending && pending.component === component ? pending.event : undefined;
	}

	/** The working loader belongs to RuntimeStatusController; this is the controller's view of it. */
	private get loadingAnimation(): Loader | undefined {
		return this.port.runtimeStatus.loadingAnimation;
	}

	private set loadingAnimation(value: Loader | undefined) {
		this.port.runtimeStatus.loadingAnimation = value;
	}

	private clearRetryControls(): void {
		if (this.retryEscapeHandler) {
			this.port.defaultEditor.onEscape = this.retryEscapeHandler;
			this.retryEscapeHandler = undefined;
		}
		if (this.retryCountdown) {
			this.retryCountdown.dispose();
			this.retryCountdown = undefined;
		}
	}

	private updateCommentaryActivity(message: AssistantMessage): void {
		const label = latestAssistantCommentaryLabel(message);
		if (label) this.port.activityLane?.update("runtime:turn", label);
	}

	private clearPendingStreamingUiUpdate(): void {
		if (!this.streamingUiUpdateTimer) return;
		clearTimeout(this.streamingUiUpdateTimer);
		this.streamingUiUpdateTimer = undefined;
	}

	/**
	 * @param argumentsComplete whether the tool call's arguments have finished streaming. Alias
	 * expansion walks the whole argument payload. Partial values can end mid-token, so expand
	 * the arguments only when the assistant message ends.
	 */
	private attachStreamingToolActions(message: AssistantMessage, argumentsComplete: boolean): void {
		for (const content of message.content) {
			if (content.type !== "toolCall") continue;
			const repair = getToolCallRepairInfo(content);
			const args = argumentsComplete
				? expandArgumentsForDisplay(this.port.getSession().peekPathAliasTable(), content.arguments)
				: content.arguments;
			if (!this.port.activeToolCalls.hasActive(content.id)) {
				this.port.attachToolExecutionComponent(content.name, content.id, args, repair);
			} else {
				const component = this.port.activeToolCalls.getActive(content.id);
				if (component) {
					component.updateArgs(args, repair);
				}
			}
		}
	}

	private applyStreamingMessageUpdate(message: AssistantMessage, phase: "boundary" | "progress" | "end"): void {
		this.streamingMessage = message;
		this.port.runtimeStatus.updateRuntimeStatus(message);
		if (!this.streamingComponent) return;

		const now = performance.now();
		const elapsed = now - this.lastStreamingUiUpdateAt;
		const shouldUpdateNow = phase !== "progress" || elapsed >= STREAMING_UI_UPDATE_INTERVAL_MS;
		const argumentsComplete = phase === "end";
		const update = () => {
			if (!this.streamingComponent || !this.streamingMessage) return;
			const displayMessage = this.streamingAliases.expand(
				this.port.getSession().peekPathAliasTable(),
				this.streamingMessage,
			);
			this.streamingComponent.updateContent(displayMessage);
			this.attachStreamingToolActions(displayMessage, argumentsComplete);
			this.lastStreamingUiUpdateAt = performance.now();
			this.port.ui.requestRender();
		};

		if (shouldUpdateNow) {
			this.clearPendingStreamingUiUpdate();
			update();
			return;
		}

		if (this.streamingUiUpdateTimer) return;
		this.streamingUiUpdateTimer = setTimeout(
			() => {
				this.streamingUiUpdateTimer = undefined;
				if (this.port.isInitialized()) update();
			},
			Math.max(0, STREAMING_UI_UPDATE_INTERVAL_MS - elapsed),
		);
	}

	async handle(event: AgentSessionEvent): Promise<void> {
		if (!this.port.isInitialized()) await this.port.init();
		this.port.footer.invalidate();
		const text = interfaceText();
		const notices = text.notices;

		switch (event.type) {
			case "routing_start":
				if (
					!this.port.getSession().isStreaming &&
					!this.loadingAnimation &&
					this.port.runtimeStatus.isWorkingVisible
				) {
					if (this.port.runtimeStatus.indicatorOptions) {
						this.loadingAnimation = this.port.runtimeStatus.createWorkingLoader();
						this.port.statusContainer.addChild(this.loadingAnimation);
					} else {
						this.port.activityLane?.start({
							id: "runtime:routing",
							kind: "runtime",
							label: interfaceText().interactive.routing,
						});
					}
					this.port.ui.requestRender();
				}
				break;

			case "routing_end":
				this.port.activityLane?.remove("runtime:routing");
				if (
					!this.port.getSession().isStreaming &&
					this.loadingAnimation &&
					!this.port.getSession().getSessionWorkState().foregroundBusy
				)
					this.port.runtimeStatus.stopWorkingLoader();
				this.port.ui.requestRender();
				break;

			case "agent_start": {
				const activity = this.port.getSession().getSessionWorkState();
				if (activity.foregroundBusy && activity.epoch !== undefined) {
					this.port.getWorkbench()?.beginCycle(this.port.getSessionManager().getCwd(), activity.epoch);
				}
				this.port.activityLane?.syncForegroundActivity({ ...activity, sessionId: activity.sessionId ?? "unknown" });
				this.port.activityLane?.update(RUNTIME_TURN_ACTIVITY_ID, this.port.runtimeStatus.getWorkingLoaderMessage());
				this.port.clearActiveToolCalls();
				this.port.getWorkbench()?.clearRunning();
				if (this.port.getSettings().getShowTerminalProgress()) this.port.ui.terminal.setProgress(true);
				this.clearRetryControls();
				this.port.activityLane?.remove("runtime:retry");
				if (this.port.runtimeStatus.isWorkingVisible) {
					if (this.port.runtimeStatus.indicatorOptions) {
						if (!this.loadingAnimation) {
							this.loadingAnimation = this.port.runtimeStatus.createWorkingLoader();
							this.port.statusContainer.addChild(this.loadingAnimation);
						}
					}
				}
				this.port.ui.requestRender();
				break;
			}

			case "queue_update":
				this.port.updatePendingMessagesDisplay();
				this.port.ui.requestRender();
				break;

			case "user_message_withdrawn":
				this.port.removeUserMessageFromChat(event.message);
				this.port.ui.requestRender();
				break;

			case "usage_updated":
				this.port.footer.invalidate();
				this.port.ui.requestRender();
				break;

			case "session_info_changed":
				this.port.updateTerminalTitle();
				this.port.refreshActivityLane();
				this.port.footer.invalidate();
				this.port.ui.requestRender();
				break;

			case "thinking_level_changed":
				this.port.footer.invalidate();
				this.port.updateEditorBorderColor();
				break;

			case "warning":
				if (event.scope === "all") {
					this.port.showError(event.message);
					this.port.activityLane?.announce(event.message, event.severity === "info" ? "neutral" : "warning", {
						chatScope: "global",
					});
				} else {
					this.port.activityLane?.announce(event.message, event.severity === "info" ? "neutral" : "warning", {
						chatScope: "root",
					});
				}
				break;

			case "delegate_workers":
				this.port.footerDataProvider.setExtensionStatus("delegate", undefined);
				this.port.refreshActivityLane();
				this.port.footer.invalidate();
				break;

			case "goal_state_changed":
				this.port.refreshActivityLane();
				this.port.ui.requestRender();
				break;

			case "background_tools":
				for (const task of event.tasks) {
					if (task.toolCallId) this.port.activityLane?.remove(`tool:${task.toolCallId}`);
				}
				this.port.activityLane?.reconcileByPrefix(
					BACKGROUND_TOOL_ACTIVITY_ID_PREFIX,
					event.tasks.map((task) => ({
						id: backgroundToolActivityId(task.taskId),
						toolCallId: task.toolCallId,
						kind: "tool" as const,
						label: task.description.trim() || this.port.toolActivityLabel(task.toolName),
						tag: this.port.toolActivityLabel(task.toolName),
						...(task.startedAt ? { originAt: task.startedAt } : {}),
						...(typeof task.elapsedBeforeHandoffMs === "number"
							? { elapsedBeforeMs: task.elapsedBeforeHandoffMs }
							: {}),
					})),
				);
				this.port.getWorkbench()?.refreshExecution();
				this.port.ui.requestRender();
				break;

			case "message_start":
				if (event.message.role === "custom") {
					this.port.getWorkbench()?.recordBackground(event.message);
					this.port.addMessageToChat(event.message);
					this.port.ui.requestRender();
				} else if (event.message.role === "user") {
					this.port.addMessageToChat(event.message);
					this.port.updatePendingMessagesDisplay();
					this.port.ui.requestRender();
				} else if (event.message.role === "bashExecution") {
					// A run the harness made for the owner (an exact toolkit hit) shows like a `!` command.
					this.port.addMessageToChat(event.message);
					this.port.ui.requestRender();
				} else if (event.message.role === "assistant") {
					this.clearPendingStreamingUiUpdate();
					this.streamingAliases.clear();
					const modelRef = replyModelRef(event.message);
					const byline = this.port.replyBylines.shouldShow(modelRef)
						? replyByline(
								modelRef,
								this.port.getSession().getForegroundRouteSnapshot(),
								this.port.findModelName(modelRef),
							)
						: undefined;
					this.streamingComponent = new AssistantMessageComponent(
						undefined,
						this.port.isThinkingHidden(),
						this.port.getMarkdownThemeWithSettings(),
						{
							isStreaming: true,
							showCommentary: this.port.hasHumanAudience,
							transformMarkdown: this.port.transformMarkdownForDisplay,
							...(byline ? { byline } : {}),
						},
					);
					this.streamingMessage = event.message;
					this.port.chatContainer.addChild(this.streamingComponent);
					this.updateCommentaryActivity(this.streamingMessage);
					this.applyStreamingMessageUpdate(this.streamingMessage, "boundary");
				}
				break;

			case "message_update":
				if (event.message.role !== "assistant") break;
				// Provider activity and visible output are separate clocks: hidden thinking proves the
				// provider answered, but must not claim that the operator has received readable output.
				if (isFirstTokenEvent(event.assistantMessageEvent)) {
					const visibility =
						event.assistantMessageEvent.type === "thinking_delta" && this.port.isThinkingHidden()
							? "hidden"
							: "visible";
					this.port.activityLane?.markFirstToken(RUNTIME_TURN_ACTIVITY_ID, visibility);
				}
				if (this.streamingComponent) {
					this.updateCommentaryActivity(event.message);
					const type = event.assistantMessageEvent.type;
					this.applyStreamingMessageUpdate(
						event.message,
						type === "toolcall_start" || type === "toolcall_end" ? "boundary" : "progress",
					);
				}
				break;

			case "message_end":
				if (event.message.role === "user") {
					// Session persistence occurs after listener delivery. Reconcile in the next microtask so a
					// buffered/failed route keeps its withdrawal handle while a durable message releases it.
					queueMicrotask(() => this.port.reconcileUserMessageEchoes());
					break;
				}
				if (this.streamingComponent && event.message.role === "assistant") {
					const streamingComponent = this.streamingComponent;
					this.streamingMessage = event.message;
					this.updateCommentaryActivity(this.streamingMessage);
					let errorMessage: string | undefined;
					if (this.streamingMessage.stopReason === "aborted") {
						// The transcript keeps this text in English, because a model reads it; the screen words it.
						errorMessage = abortedTurnText(this.port.getSession().retryAttempt, englishText().conversation);
						this.streamingMessage.errorMessage = errorMessage;
					}
					// Mark final before flushing the update so the Markdown transforms see
					// isStreaming:false, matching the message's now-complete state.
					streamingComponent.setStreaming(false);
					this.applyStreamingMessageUpdate(this.streamingMessage, "end");
					this.port.activeToolCalls.recordAssistant(event.message);
					this.port.rememberAssistantCheckpoint(streamingComponent, event.message);
					if (this.streamingMessage.stopReason === "aborted" || this.streamingMessage.stopReason === "error") {
						errorMessage ??= this.streamingMessage.errorMessage || interfaceText().notices.errorWord;
						for (const [id, component] of this.port.activeToolCalls.activeEntries()) {
							component.updateResult(
								{ content: [{ type: "text", text: errorMessage }], isError: true },
								false,
								this.takeToolProgress(id, component),
							);
						}
						this.port.clearActiveToolCalls({ keepPendingResults: true });
					} else {
						for (const [, component] of this.port.activeToolCalls.activeEntries()) component.setArgsComplete();
					}
					this.discardStreaming();
					this.port.footer.invalidate();
				}
				if (
					event.message.role === "assistant" &&
					(event.message.stopReason === "aborted" || event.message.stopReason === "error")
				) {
					this.port.getWorkbench()?.clearRunning();
				}
				this.port.ui.requestRender();
				break;

			case "tool_execution_start": {
				const workbench = this.port.getWorkbench();
				workbench?.beforeTool(event.toolName, this.port.getSessionManager().getCwd(), event.toolCallId);
				workbench?.trackRunning(
					event.toolCallId,
					createRunningWorkbenchToolPreview(event.toolName, event.args, undefined, workbench.attribution()),
				);
				this.port.runtimeStatus.updateRuntimeStatus();
				this.port.activityLane?.start({
					id: `tool:${event.toolCallId}`,
					kind: this.port.toolActivityKind(event.toolName),
					label: this.port.toolActivityLabel(event.toolName),
					tag: event.toolName,
					...(event.toolName === "delegate" &&
					isRecordObject(event.args) &&
					(event.args.action === "wait" || event.args.action === "wait_many")
						? { phase: "worker-wait" as const }
						: {}),
				});
				let component = this.port.activeToolCalls.getActive(event.toolCallId);
				if (!component) {
					component = this.port.attachToolExecutionComponent(
						event.toolName,
						event.toolCallId,
						event.args,
						event.repair,
					);
				} else {
					component.updateArgs(event.args, event.repair);
				}
				if (component) {
					component.markExecutionStarted(event.repair);
				}
				this.port.ui.requestRender();
				break;
			}

			case "tool_execution_update": {
				const component = this.port.activeToolCalls.getActive(event.toolCallId);
				if (component) this.queueToolProgress(component, event);
				break;
			}

			case "tool_execution_end": {
				const toolActivityId = `tool:${event.toolCallId}`;
				const handedOff = retainedToolInvocation(event.result.details)?.execution === "running";
				if (this.port.activityLane) {
					const toolKind = this.port.toolActivityKind(event.toolName);
					const terminalStatus = this.port.toolActivityTerminalStatus(event.isError, event.result.details);
					if (!handedOff && (toolKind === "tool" || terminalStatus !== "success")) {
						this.port.activityLane.finish(toolActivityId, terminalStatus, {
							id: toolActivityId,
							kind: toolKind,
							label: this.port.toolActivityLabel(event.toolName),
						});
					} else {
						this.port.activityLane.remove(toolActivityId);
					}
				}
				const component = this.port.activeToolCalls.getActive(event.toolCallId);
				const progress = this.takeToolProgress(event.toolCallId, component);
				if (component) {
					component.updateResult({ ...event.result, isError: event.isError }, false, progress);
					this.port.activeToolCalls.finish(event.toolCallId, this.port.getSessionManager().isPersisted());
					this.port.ui.requestRender();
				}
				// A verification receipt changes what the inspector's Checks block shows; refresh it too.
				const details = event.result.details;
				const carriesVerification =
					!!details && typeof details === "object" && "piVerification" in (details as Record<string, unknown>);
				const codeModeTools =
					event.toolName === "execute" &&
					isRecordObject(details) &&
					isRecordObject(details.codeMode) &&
					Array.isArray(details.codeMode.tools)
						? details.codeMode.tools
						: [];
				if (
					LANE_REFRESH_TOOLS.has(event.toolName) ||
					codeModeTools.some((tool) => typeof tool === "string" && LANE_REFRESH_TOOLS.has(tool)) ||
					carriesVerification
				) {
					this.port.refreshActivityLane();
				}
				const workbench = this.port.getWorkbench();
				workbench?.record(component?.getWorkbenchPreview(workbench.attribution(), workbench.workingDirectory()), {
					toolCallId: event.toolCallId,
					isError: event.isError,
					details: event.result.details,
				});
				void workbench?.afterTool(event.toolName, event.result.details, event.toolCallId);
				break;
			}

			case "agent_end": {
				if (!event.willRetry) this.port.getWorkbench()?.complete();
				// The run's receipts are all in the transcript now; the inspector (plan, team, checks) follows them.
				this.port.refreshActivityLane();
				if (this.port.isNativeReflectionEnabled()) this.port.maybeRunNativeReflection(event.messages);
				else if (!this.port.maybeStartAutoLearn()) this.port.maybeStartAutonomyReview(event.messages);
				if (this.port.getSettings().getShowTerminalProgress()) this.port.ui.terminal.setProgress(false);
				if (!event.willRetry) {
					const finalAssistant = event.messages.findLast(
						(message): message is AssistantMessage => message.role === "assistant",
					);
					const failed = finalAssistant?.stopReason === "error" || finalAssistant?.stopReason === "aborted";
					const words = text.interactive;
					this.port.activityLane?.setForegroundOutcome(
						failed ? "failure" : "success",
						failed ? words.turnFailed : words.turnDone,
					);
					const block = misalignmentBlock(finalAssistant);
					if (block) this.port.offerMisalignmentContinuation(block);
				}
				if (this.loadingAnimation && !this.port.getSession().getSessionWorkState().foregroundBusy) {
					this.loadingAnimation.stop();
					this.loadingAnimation = undefined;
					this.port.statusContainer.clear();
				}
				if (this.streamingComponent) {
					this.port.chatContainer.removeChild(this.streamingComponent);
					this.discardStreaming();
				}
				this.port.clearActiveToolCalls({ keepPendingResults: true });
				this.port.getWorkbench()?.clearRunning();
				this.port.trimLiveTuiHistory();
				this.port.activityLane?.removeByPrefix("tool:");
				await this.port.checkShutdownRequested();
				this.port.ui.requestRender();
				break;
			}

			case "compaction_start": {
				if (this.port.getSettings().getShowTerminalProgress()) this.port.ui.terminal.setProgress(true);
				this.autoCompactionEscapeHandler = this.port.defaultEditor.onEscape;
				this.port.defaultEditor.onEscape = () => this.port.getSession().abortCompaction();
				if (!this.loadingAnimation) this.port.runtimeStatus.stopWorkingLoader();
				const cancelHint = interfaceText().notices.toCancel(keyText("app.interrupt"));
				const label =
					event.reason === "manual"
						? notices.compactingContext(cancelHint)
						: notices.autoCompacting(event.reason === "overflow", cancelHint);
				if (
					!this.loadingAnimation &&
					this.port.runtimeStatus.isWorkingVisible &&
					this.port.runtimeStatus.indicatorOptions
				) {
					this.loadingAnimation = this.port.runtimeStatus.createWorkingLoader();
					this.port.statusContainer.addChild(this.loadingAnimation);
				}
				this.port.activityLane?.start({ id: "runtime:compaction", kind: "runtime", label });
				this.loadingAnimation?.setMessage(label);
				this.port.ui.requestRender();
				break;
			}

			case "compaction_end": {
				if (this.port.getSettings().getShowTerminalProgress()) this.port.ui.terminal.setProgress(false);
				if (this.autoCompactionEscapeHandler) {
					this.port.defaultEditor.onEscape = this.autoCompactionEscapeHandler;
					this.autoCompactionEscapeHandler = undefined;
				}
				if (event.aborted) {
					this.port.activityLane?.finish("runtime:compaction", "neutral", {
						id: "runtime:compaction",
						kind: "runtime",
						label: notices.compactionCancelled,
					});
					if (event.reason === "manual") this.port.showError(notices.compactionCancelled);
				} else if (event.result) {
					const fallback = event.result.deterministic;
					const fallbackText = fallback ? compactionFallbackCauseText(fallback.cause) : undefined;
					this.port.activityLane?.finish("runtime:compaction", fallback ? "neutral" : "success", {
						id: "runtime:compaction",
						kind: "runtime",
						label: fallbackText ? notices.contextCompactedWithFallback(fallbackText) : notices.contextCompacted,
					});
					if (fallbackText) this.port.showError(notices.compactionFallbackLost(fallbackText));
					await this.port.rebuildChatFromMessages({ checkpointWhenDeferred: true });
					this.port.footer.invalidate();
				} else if (event.errorMessage) {
					this.port.activityLane?.finish("runtime:compaction", "failure", {
						id: "runtime:compaction",
						kind: "runtime",
						label: notices.compactionFailed,
					});
					if (event.reason === "manual") this.port.showError(event.errorMessage);
					else {
						this.port.chatContainer.addChild(new Spacer(1));
						this.port.chatContainer.addChild(new Text(theme.fg("error", event.errorMessage), 1, 0));
					}
				} else if (event.skipReason) {
					this.port.activityLane?.finish("runtime:compaction", "neutral", {
						id: "runtime:compaction",
						kind: "runtime",
						label: notices.compactionSkipped(event.skipReason),
					});
				}
				void this.port.flushCompactionQueue({ willRetry: event.willRetry });
				if (this.loadingAnimation) {
					if (this.port.getSession().getSessionWorkState().foregroundBusy)
						this.loadingAnimation.setMessage(this.port.runtimeStatus.getWorkingLoaderMessage());
					else this.port.runtimeStatus.stopWorkingLoader();
				}
				this.port.ui.requestRender();
				break;
			}

			case "auto_retry_start": {
				this.retryEscapeHandler = this.port.defaultEditor.onEscape;
				this.port.defaultEditor.onEscape = () => this.port.getSession().abortRetry();
				this.retryCountdown?.dispose();
				const retryMessage = (seconds: number) =>
					interfaceText().notices.retryCountdown(
						event.attempt,
						event.maxAttempts,
						seconds,
						keyText("app.interrupt"),
					);
				this.port.activityLane?.wait({
					id: "runtime:retry",
					kind: "runtime",
					label: retryMessage(Math.ceil(event.delayMs / 1000)),
				});
				this.loadingAnimation?.setMessage(retryMessage(Math.ceil(event.delayMs / 1000)));
				this.retryCountdown = new CountdownTimer(
					event.delayMs,
					this.port.ui,
					(seconds) => {
						const label = retryMessage(seconds);
						this.port.activityLane?.update("runtime:retry", label);
						this.loadingAnimation?.setMessage(label);
					},
					() => {
						this.retryCountdown = undefined;
					},
				);
				this.port.ui.requestRender();
				break;
			}

			case "provider_admission_wait": {
				const id = `runtime:admission:${event.lane}:${event.provider}${event.account ? `#${event.account}` : ""}`;
				if (event.phase === "start") {
					if (event.account)
						harnessLog.debug("ui", "a provider admission wait is on a keyed account", {
							provider: event.provider,
							account: event.account,
						});
					const where = event.provider;
					const labels = interfaceText().interactive;
					const resetsIn =
						event.expectedMs !== undefined ? labels.waitResetsIn(Math.ceil(event.expectedMs / 1000)) : "";
					const why =
						event.reason === "provider_limit"
							? labels.waitRateLimited(resetsIn)
							: event.reason === "model_quota"
								? labels.waitOutOfQuota(resetsIn)
								: event.reason === "emergency_stop"
									? labels.emergencyStopEngaged
									: labels.waitInFlightLimit;
					const label = labels.requestWaiting(event.lane, where, why);
					this.port.activityLane?.wait({ id, kind: "runtime", scope: event.lane, label });
					if (event.lane === "foreground") this.loadingAnimation?.setMessage(label);
				} else {
					const ended = admissionWaitEnd(event);
					this.port.activityLane?.finish(id, ended.status, { id, kind: "runtime", label: ended.label });
					if (event.lane === "foreground")
						this.loadingAnimation?.setMessage(this.port.runtimeStatus.getWorkingLoaderMessage());
				}
				this.port.ui.requestRender();
				break;
			}
			case "continuous_chat_prefix_wait": {
				const id = "runtime:memory-summaries";
				const label = interfaceText().interactive.memorySummariesWaiting(event.built, event.needed, event.failed);
				if (event.phase === "start") {
					this.port.activityLane?.wait({ id, kind: "runtime", scope: "foreground", label });
					this.loadingAnimation?.setMessage(label);
				} else if (event.phase === "progress") {
					this.port.activityLane?.update(id, label);
					this.loadingAnimation?.setMessage(label);
				} else {
					this.port.activityLane?.remove(id);
					this.loadingAnimation?.setMessage(this.port.runtimeStatus.getWorkingLoaderMessage());
				}
				this.port.ui.requestRender();
				break;
			}
			case "auto_retry_end":
				this.clearRetryControls();
				this.loadingAnimation?.setMessage(this.port.runtimeStatus.getWorkingLoaderMessage());
				this.port.activityLane?.finish("runtime:retry", event.success ? "success" : "failure", {
					id: "runtime:retry",
					kind: "runtime",
					label: event.success ? text.interactive.retryResumed : text.interactive.retryFailedRow,
				});
				if (!event.success) {
					this.port.showError(
						text.notices.retryFailed(event.attempt, event.finalError || text.notices.unknownError),
					);
				}
				this.port.ui.requestRender();
				break;
		}
	}
}
