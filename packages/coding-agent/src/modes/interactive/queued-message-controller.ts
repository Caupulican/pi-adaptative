/**
 * Queued owner input for the interactive mode: steering and follow-up messages waiting on a running turn, messages held
 * for after compaction, the pending-queue display, send-now, and restore-to-editor. The mode builds the QueuedMessageHost port.
 */
import type { Container, EditorComponent, Keybinding, TUI } from "@caupulican/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { AgentSessionRuntime, SessionRetirementPhase } from "../../core/agent-session-runtime.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import { joinOwnerWords, type OwnerWords } from "../../core/learning/owner-evidence-ledger.ts";
import type { SessionImageStore } from "../../core/storage/session-image-store.ts";
import { defineMachine } from "../../kernel/machine-spec.ts";
import type { OwnerInputEnd } from "../../kernel/owner-input-ledger.ts";
import { parseSlashCommand } from "../../kernel/slash-commands.ts";
import * as clipboardInput from "../../presentation/clipboard-input.ts";
import type { BotTeamChatController } from "./bot-team-chat-controller.ts";
import * as compactionQueue from "./compaction-queue.ts";
import type { ActivityLaneComponent } from "./components/activity-lane.ts";
import type { BashExecutionComponent } from "./components/bash-execution.ts";
import { editorWords, recalledMessage } from "./components/custom-editor.ts";

export interface QueuedMessageHost {
	readonly session: AgentSession;
	readonly runtimeHost: AgentSessionRuntime;
	readonly botTeamChat: Pick<BotTeamChatController, "isRootDraftActive" | "hasPendingAddressedInput">;
	readonly ui: TUI;
	readonly editor: EditorComponent;
	readonly chatContainer: Container;
	readonly pendingMessagesContainer: Container;
	readonly activityLane: ActivityLaneComponent | undefined;
	readonly extensionRunner: AgentSessionRuntime["extensionRunner"];
	readonly clipboardQueue: clipboardInput.ClipboardQueueState;
	readonly clipboardImageStore: SessionImageStore | undefined;
	pendingBashComponents: BashExecutionComponent[];
	compactionQueuedMessages: compactionQueue.CompactionQueuedMessage[];
	showStatus(message: string): void;
	showError(message: string): void;
	refreshAutonomyFooterStatus(): void;
	getAppKeyDisplay(action: Keybinding): string;
}

/** Empty submit can address the queue during these phases. Compaction still owns its refusal message. */
export function isQueueTurnActive(
	session: Pick<AgentSession, "isStreaming" | "isRetrying">,
	foregroundBusy: boolean,
): boolean {
	return foregroundBusy || session.isStreaming || session.isRetrying;
}

const transferStates = [
	"interrupting",
	"waitingForIdle",
	"submitting",
	"dispatched",
	"uncertain",
	"withdrawn",
	"held",
	"draft",
	"restoring",
	"restored",
	"retiring",
	"retired",
] as const;
type TransferState = (typeof transferStates)[number];
type TransferEvent =
	| "interrupted"
	| "idle"
	| "dispatched"
	| "uncertain"
	| "withdrawn"
	| "held"
	| "undelivered"
	| "restore"
	| "restored"
	| "restoreFailed"
	| "retirementCancelled"
	| "retire";

/** Dispatch transfers custody to the prompt. Only its ledger can subsequently establish delivery. */
export const SEND_NOW_MACHINE = defineMachine<TransferState, TransferEvent>({
	name: "send-now",
	states: transferStates,
	initial: "interrupting",
	transitions: {
		interrupting: { interrupted: "waitingForIdle", undelivered: "draft", retire: "retiring" },
		waitingForIdle: { idle: "submitting", undelivered: "draft", retire: "retiring" },
		submitting: {
			dispatched: "dispatched",
			uncertain: "uncertain",
			withdrawn: "withdrawn",
			held: "held",
			undelivered: "draft",
		},
		draft: { restore: "restoring", retire: "retiring" },
		restoring: { restored: "restored", restoreFailed: "draft" },
		dispatched: {},
		uncertain: {},
		withdrawn: {},
		held: {},
		restored: {},
		retiring: { retire: "retired", retirementCancelled: "draft" },
		retired: {},
	},
});

interface RootTransfer {
	readonly session: AgentSession;
	readonly sessionId: string;
	readonly sessionFile: string | undefined;
	readonly messages: ReturnType<AgentSession["takeQueuedMessages"]>;
	state: TransferState;
}

function advanceTransfer(input: RootTransfer, event: TransferEvent): boolean {
	const next = SEND_NOW_MACHINE.next(input.state, event);
	if (!next) return false;
	input.state = next;
	return true;
}

export class QueuedMessageController {
	private readonly host: QueuedMessageHost;
	/** Only input between the queue and prompt, or waiting for its original Root editor. */
	private readonly pendingRoot = new Set<RootTransfer>();

	constructor(host: QueuedMessageHost) {
		this.host = host;
	}

	handleDequeue(): void {
		const restored = this.restoreQueuedMessagesToEditor();
		if (restored === 0) {
			this.host.showStatus(
				this.hasQueuedMessages()
					? interfaceText().queue.messagesStayQueued
					: interfaceText().queue.nothingToRestore,
			);
		} else {
			this.host.showStatus(interfaceText().queue.restored(restored));
		}
	}

	/**
	 * Get all queued messages (read-only): the session's queue, which holds the messages queued for after compaction too
	 * (kept there from the moment they are queued).
	 */
	getAllQueuedMessages(): { steering: string[]; followUp: string[]; commands: string[] } {
		return {
			steering: [...this.host.session.getSteeringMessages()],
			followUp: [...this.host.session.getFollowUpMessages()],
			commands: [...this.host.session.getQueuedExtensionCommands()],
		};
	}

	private restoreInputImages(inputs: readonly clipboardInput.UserInputSubmission[]): OwnerWords[] {
		return clipboardInput.restoreClipboardImages(
			clipboardInput.bindClipboardQueue(this.host.clipboardQueue, {
				clipboardImageStore: this.host.clipboardImageStore,
			}),
			inputs,
		);
	}

	/** Steering and follow-up messages waiting on the running turn; queued extension commands do not count. */
	hasQueuedMessages(): boolean {
		return this.host.session.getSteeringMessages().length + this.host.session.getFollowUpMessages().length > 0;
	}

	private ownsSession(input: RootTransfer): boolean {
		const session = this.host.session;
		return (
			session === input.session && session.sessionId === input.sessionId && session.sessionFile === input.sessionFile
		);
	}

	/** A failed admission keeps this session live, so return any unaccepted remainder to its owner. */
	prepareSessionRetirement(phase: SessionRetirementPhase): void {
		if (phase === "admission" && this.host.botTeamChat.hasPendingAddressedInput())
			throw new Error(interfaceText().chat.rootSendPending);
		try {
			this.holdPendingRootInput();
		} catch (error) {
			if (phase === "admission" && this.host.botTeamChat.isRootDraftActive()) this.restoreOwnedDraft();
			throw error;
		}
	}

	/** The runtime calls this while the retiring session can still record held input for resume. */
	holdPendingRootInput(): void {
		const errors: unknown[] = [];
		for (const input of this.pendingRoot) {
			if (!this.ownsSession(input)) continue;
			if (input.state !== "retiring" && !advanceTransfer(input, "retire")) continue;
			transfer: for (const kind of ["steering", "followUp"] as const) {
				const messages = input.messages[kind];
				while (messages.length) {
					const entry = messages[0]!;
					let kept = false;
					const transferred = () => {
						if (kept) return;
						kept = true;
						messages.shift();
					};
					try {
						input.session.keepQueuedInput(
							kind === "steering" ? "steer" : "followUp",
							entry.text,
							entry.images,
							undefined,
							entry.pasted,
							transferred,
						);
						transferred();
					} catch (error) {
						errors.push(error);
						if (!kept) break transfer;
					}
				}
			}
			if (!input.messages.steering.length && !input.messages.followUp.length) {
				advanceTransfer(input, "retire");
				this.pendingRoot.delete(input);
			}
		}
		if (errors.length) throw new AggregateError(errors, "Queued input transfer needs attention.");
	}

	/** Restore images only once the editor belongs to Root. The displayed bot/team clipboard never owns them. */
	restorePendingRootDraft(): void {
		if (!this.host.botTeamChat.isRootDraftActive()) return;
		if (this.host.runtimeHost.isReplacing) {
			this.holdPendingRootInput();
			return;
		}
		this.restoreOwnedDraft();
	}

	private restoreOwnedDraft(): void {
		const ready = [...this.pendingRoot].filter((input) => {
			if (!this.ownsSession(input)) return false;
			if (input.state === "retiring") advanceTransfer(input, "retirementCancelled");
			return advanceTransfer(input, "restore");
		});
		if (!ready.length) return;
		const entries = ready.flatMap(({ messages }) => [...messages.steering, ...messages.followUp]);
		const previousClipboard = { ...this.host.clipboardQueue };
		let restored = false;
		const committed = () => {
			restored = true;
			for (const input of ready) {
				advanceTransfer(input, "restored");
				this.pendingRoot.delete(input);
			}
		};
		try {
			this.restoreEntriesToEditor(this.restoreInputImages(entries), undefined, [], committed);
		} catch (error) {
			if (restored) throw error;
			if (this.ownsSession(ready[0]) && this.host.botTeamChat.isRootDraftActive())
				Object.assign(this.host.clipboardQueue, previousClipboard);
			for (const input of ready) advanceTransfer(input, "restoreFailed");
			throw error;
		}
	}

	/**
	 * Interrupt the running turn and submit everything queued as one root prompt, images included,
	 * steering first, then follow-ups, each in queue order. Extension commands stay queued.
	 */
	async sendQueuedMessagesNow(): Promise<void> {
		const { session, runtimeHost } = this.host;
		const words = interfaceText().queue;
		if (session.isCompacting || runtimeHost.isReplacing) {
			this.host.showStatus(session.isCompacting ? words.compactionInProgress : words.sessionChanging);
			return;
		}
		const input: RootTransfer = {
			session,
			sessionId: session.sessionId,
			sessionFile: session.sessionFile,
			messages: session.takeQueuedMessages(),
			state: SEND_NOW_MACHINE.initial,
		};
		this.host.compactionQueuedMessages = [];
		const entries = [...input.messages.steering, ...input.messages.followUp];
		if (entries.length === 0) return;
		this.pendingRoot.add(input);
		const current = () =>
			this.ownsSession(input) && !runtimeHost.isReplacing && input.state !== "retired" && input.state !== "retiring";
		const onEnded = ({ state }: OwnerInputEnd) => {
			// A refusal or cancellation can return to the draft once the prompt has finished unwinding.
			if (state === "withdrawn" || state === "held") advanceTransfer(input, state);
		};
		const restoreUndelivered = () => {
			if (!this.ownsSession(input)) {
				this.pendingRoot.delete(input);
				return false;
			}
			if (!advanceTransfer(input, "undelivered")) return false;
			this.pendingRoot.add(input);
			if (runtimeHost.isReplacing) this.holdPendingRootInput();
			else this.restorePendingRootDraft();
			return input.state === "restored";
		};
		try {
			this.updatePendingMessagesDisplay();
			const { text, pasted } = joinOwnerWords(entries, "\n\n");
			const images = entries.flatMap((entry) => entry.images ?? []);
			this.host.activityLane?.announce(words.interrupting(entries.length), "neutral");
			if (!current()) throw new Error(words.sessionChanging);
			await session.abort("send now", { ordinaryWork: "transfer" });
			if (!current() || !advanceTransfer(input, "interrupted")) throw new Error(words.sessionChanging);
			// Wait for the old foreground tail without ever following the host into a new session.
			await session.waitForForegroundIdle();
			if (!current() || !advanceTransfer(input, "idle")) throw new Error(words.sessionChanging);
			// From here the submission ledger decides delivery, uncertainty and whether a closing session held it.
			this.pendingRoot.delete(input);
			await session.prompt(text, {
				streamingBehavior: "steer",
				images: images.length ? images : undefined,
				pasted,
				processSlashCommands: false,
				// The combined prompt is the displayed queue. Never pass later messages as arguments to its first word.
				expandPromptTemplates: false,
				withdrawUndispatchedEcho: true,
				preflightResult: (_accepted, ended) => {
					if (ended) onEnded(ended);
				},
				onDispatched: () => advanceTransfer(input, "dispatched"),
				onUncertain: () => advanceTransfer(input, "uncertain"),
				onEnded,
			});
			restoreUndelivered();
			if (input.state === "restored") this.host.showStatus(words.restored(entries.length));
			else if (input.state === "draft") this.host.showStatus(words.waitingForRoot);
			else if (
				!current() &&
				input.state !== "dispatched" &&
				input.state !== "uncertain" &&
				input.state !== "withdrawn"
			)
				this.host.showStatus(words.checkOriginalSession);
		} catch (error) {
			const restored = restoreUndelivered();
			if (!current()) this.host.showError(words.checkOriginalSession);
			else if (input.state === "draft") this.host.showError(words.waitingForRoot);
			else if (!this.host.botTeamChat.isRootDraftActive()) this.host.showError(words.checkOriginalSession);
			else {
				const detail = error instanceof Error ? error.message : String(error);
				this.host.showError(
					restored
						? words.sendNowFailed(
								detail,
								entries.some((entry) => entry.images?.length),
							)
						: detail,
				);
			}
		} finally {
			if (this.ownsSession(input)) {
				this.host.refreshAutonomyFooterStatus();
				this.updatePendingMessagesDisplay();
				this.host.ui.requestRender();
			}
		}
	}

	private restoreEntriesToEditor(
		entries: readonly OwnerWords[],
		currentText?: string,
		commands: readonly string[] = [],
		onRestored?: () => void,
	): void {
		const editor = this.host.editor;
		const current = currentText === undefined ? editorWords(editor) : { text: currentText };
		const back = joinOwnerWords(
			[...entries, ...commands.map((text) => ({ text })), current].filter((part) => part.text.trim()),
			"\n\n",
		);
		const restored = entries.length ? recalledMessage(back) : back;
		const before = editorWords(editor);
		try {
			editor.setText(restored.text, restored.pasted);
		} catch (error) {
			// Editor notification runs after mutation. Changed contents already own the restored input.
			const after = editorWords(editor);
			if (after.text !== before.text || JSON.stringify(after.pasted) !== JSON.stringify(before.pasted))
				onRestored?.();
			throw error;
		}
		onRestored?.();
	}

	updatePendingMessagesDisplay(): void {
		this.host.pendingMessagesContainer.clear();
		for (const component of this.host.pendingBashComponents) this.host.pendingMessagesContainer.addChild(component);
		const { steering: steeringMessages, followUp: followUpMessages, commands } = this.getAllQueuedMessages();
		const steeringCount = steeringMessages.length;
		const followUpCount = followUpMessages.length;
		const commandCount = commands.length;
		const total = steeringCount + followUpCount + commandCount;
		if (total > 0) {
			const words = interfaceText().queue;
			const count = words.queued(total);
			const details = [
				count,
				steeringCount > 0
					? words.steering(steeringCount, this.host.session.steeringMode === "one-at-a-time")
					: undefined,
				followUpCount > 0 ? words.followUp(followUpCount) : undefined,
				commandCount > 0 ? words.commands(commandCount) : undefined,
			];
			this.host.activityLane?.wait({
				id: "queue:messages",
				kind: "queue",
				chatScope: "root",
				label: details.filter(Boolean).join(" · "),
				// A draft, a remap or a compaction transition can change the keys without changing the queue.
				queueControls: (foregroundBusy) => {
					const { session, editor } = this.host;
					const submit =
						steeringCount + followUpCount > 0 &&
						!session.isCompacting &&
						!this.host.runtimeHost.isReplacing &&
						isQueueTurnActive(session, foregroundBusy) &&
						!editor.getText().trim()
							? this.host.getAppKeyDisplay("tui.input.submit")
							: "";
					const edit = this.host.getAppKeyDisplay("app.message.dequeue");
					return { count, send: submit && words.sendNow(submit), edit: edit && words.editHint(edit) };
				},
			});
		} else {
			this.host.activityLane?.remove("queue:messages");
		}
	}

	restoreQueuedMessagesToEditor(options?: { abort?: boolean; currentText?: string }): number {
		const { steering, followUp, commands } = this.host.session.takeAllQueuedInput();
		this.host.compactionQueuedMessages = [];
		const messages = this.restoreInputImages([...steering, ...followUp]);
		if (options?.abort) {
			void this.host.session.abort("user interrupt").catch((error: unknown) => {
				this.host.showError(
					interfaceText().queue.interruptFailed(error instanceof Error ? error.message : String(error)),
				);
			});
		}
		const count = messages.length + commands.length;
		if (count) this.restoreEntriesToEditor(messages, options?.currentText, commands);
		this.updatePendingMessagesDisplay();
		return count;
	}

	async submitLiveMessage(
		text: string,
		options: Omit<clipboardInput.UserInputSubmission, "text" | "processSlashCommands"> & {
			streamingBehavior: "steer" | "followUp";
			processSlashCommands?: boolean;
		},
		history: OwnerWords = { text, pasted: options.pasted },
		draft: "clear" | "preserve" = "clear",
	): Promise<void> {
		const { streamingBehavior: mode, ...submission } = options;
		const session = this.host.session;
		const compacting = session.isCompacting;
		if (compacting) {
			// Keep it in the session before clearing the draft so it can be taken back or restored after restart.
			const input = session.keepQueuedInput(mode, text, submission.images, undefined, submission.pasted);
			this.host.compactionQueuedMessages.push({ text, mode, ...submission, input });
		}
		this.host.editor.addToHistory?.(history.text, history.pasted);
		// An addressed message belongs to the sending chat. Root may already be editing a separate draft.
		if (draft === "clear") this.host.editor.setText("");
		if (compacting) {
			this.updatePendingMessagesDisplay();
			this.host.showStatus(interfaceText().queue.queuedForAfterCompaction);
			return;
		}
		const refresh = () => {
			this.updatePendingMessagesDisplay();
			this.host.ui.requestRender();
		};
		queueMicrotask(refresh);
		try {
			await session.prompt(text, options);
		} finally {
			this.host.refreshAutonomyFooterStatus();
		}
		refresh();
	}

	isExtensionCommand(text: string): boolean {
		const command = parseSlashCommand(text);
		return command !== undefined && !!this.host.extensionRunner.getCommand(command.name);
	}

	flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void> {
		const host = this.host;
		return compactionQueue.flushCompactionQueue(
			{
				get compactionQueuedMessages() {
					return host.compactionQueuedMessages;
				},
				set compactionQueuedMessages(value) {
					host.compactionQueuedMessages = value;
				},
				session: this.host.session,
				updatePendingMessagesDisplay: () => this.updatePendingMessagesDisplay(),
				showError: (message) => this.host.showError(message),
				refreshAutonomyFooterStatus: () => this.host.refreshAutonomyFooterStatus(),
			},
			options,
		);
	}

	/** Move pending bash components from pending area to chat */
	flushPendingBashComponents(): void {
		for (const component of this.host.pendingBashComponents) {
			this.host.pendingMessagesContainer.removeChild(component);
			this.host.chatContainer.addChild(component);
		}
		this.host.pendingBashComponents = [];
	}
}
