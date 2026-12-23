/**
 * Delivery of custom and user messages into the session coordinator: a message is steered into a running turn,
 * queued for the next turn, run as a turn of its own, or appended to the transcript, decided under the runtime
 * admission lease. Owner-facing session notices are steered through the same path. The coordinator supplies its
 * owners through one ports object.
 */

import type { ImageContent, TextContent } from "@caupulican/pi-ai";
import type { Agent } from "../kernel/agent.ts";
import type { CustomMessage } from "../kernel/messages.ts";
import { SessionAppendCommittedError } from "../kernel/session/session-append-receipt.ts";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import type { SessionWorkerState } from "../kernel/session-work-state.ts";
import type { AgentMessage } from "../kernel/types.ts";
import type { AgentSessionEvent, PromptOptions } from "./agent-session-contracts.ts";
import type { SendUserMessageOptions } from "./extensions/index.ts";
import type { ForegroundLifecycleAdapter } from "./foreground-lifecycle-adapter.ts";
import type { ForegroundRecoveryController, ForegroundSubmissionLease } from "./foreground-recovery-controller.ts";
import type { SessionRuntimeAdmissionController } from "./session-runtime-admission-controller.ts";
import type { RuntimeWorkLease } from "./util/runtime-generation-admission.ts";

/** Stages queued `nextTurn` messages for a submission and returns a rollback callback for unpersisted messages. */
export function stageNextTurnMessages(
	deps: {
		readonly pendingNextTurnMessages: CustomMessage[];
		readonly sessionManager: Pick<SessionManager, "getMessageEntryId">;
		readonly agent: { readonly state: { messages: AgentMessage[] } };
	},
	messages: AgentMessage[],
): { commit(): void; rollbackUnpersisted(): void } {
	const taken = deps.pendingNextTurnMessages.slice(0);
	messages.push(...taken);
	let spliced = false;
	return {
		commit() {
			deps.pendingNextTurnMessages.splice(0, taken.length);
			spliced = true;
		},
		rollbackUnpersisted() {
			if (!spliced || taken.length === 0) return;
			const unpersisted = taken.filter((msg) => deps.sessionManager.getMessageEntryId(msg) === undefined);
			if (unpersisted.length === 0) return;
			const unpersistedSet = new Set<AgentMessage>(unpersisted);
			if (deps.agent.state.messages.some((msg) => unpersistedSet.has(msg))) {
				deps.agent.state.messages = deps.agent.state.messages.filter((msg) => !unpersistedSet.has(msg));
			}
			deps.pendingNextTurnMessages.unshift(...unpersisted);
		},
	};
}

export interface AgentSessionMessageDeliveryPorts {
	runtimeAdmission(): SessionRuntimeAdmissionController;
	foregroundRecovery(): ForegroundRecoveryController;
	foregroundLifecycle(): ForegroundLifecycleAdapter;
	queueSessionMutation(commit: () => void): Promise<void>;
	agent(): Agent;
	pendingNextTurnMessages(): CustomMessage[];
	getSessionWorkState(): Pick<SessionWorkerState, "phase" | "foregroundBusy" | "hasRunningTool">;
	sendCustomMessage(
		message: Pick<CustomMessage, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void>;
	emit(event: AgentSessionEvent): void;
	promptWithRuntimeLease(
		text: string,
		options: PromptOptions | undefined,
		runtimeLease: RuntimeWorkLease | undefined,
	): Promise<void>;
}

export class AgentSessionMessageDelivery {
	private readonly ports: AgentSessionMessageDeliveryPorts;

	constructor(ports: AgentSessionMessageDeliveryPorts) {
		this.ports = ports;
	}

	async deliverCustomMessageWithLease<T>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" } | undefined,
		runtimeLease?: RuntimeWorkLease,
		assertCurrent?: () => void,
	): Promise<void> {
		return this.ports
			.runtimeAdmission()
			.run(
				"custom-message",
				message.customType,
				(reader) => this.admitCustomMessage(message, options, reader),
				undefined,
				runtimeLease,
				assertCurrent,
			);
	}

	private async admitCustomMessage<T>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" } | undefined,
		runtimeLease: RuntimeWorkLease,
	): Promise<void> {
		if (!options?.triggerTurn || options.deliverAs === "nextTurn") {
			return this.deliverCustomMessage(message, options, undefined, runtimeLease);
		}
		const submissionLease = this.ports.foregroundRecovery().tryAcquireSubmission(runtimeLease);
		if (!submissionLease) {
			return this.deliverCustomMessage(message, options);
		}
		try {
			await this.deliverCustomMessage(message, options, submissionLease);
		} finally {
			this.ports.foregroundRecovery().releaseSubmission(submissionLease);
		}
	}

	async deliverCustomMessage<T>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" } | undefined,
		submissionLease?: ForegroundSubmissionLease,
		runtimeLease?: RuntimeWorkLease,
	): Promise<void> {
		const appMessage = {
			role: "custom" as const,
			customType: message.customType,
			content: message.content,
			display: message.display,
			details: message.details,
			timestamp: Date.now(),
		} satisfies CustomMessage<T>;
		if (options?.deliverAs === "nextTurn") {
			this.ports.pendingNextTurnMessages().push(appMessage);
		} else if (options?.triggerTurn) {
			if (this.shouldQueueTurnForLiveConsumer(submissionLease))
				this.queueCustomMessage(appMessage, options.deliverAs);
			else await this.ports.foregroundRecovery().runAgentPrompt(appMessage, submissionLease);
		} else {
			const deliverAs = options?.deliverAs;
			await this.ports.queueSessionMutation(() => {
				runtimeLease?.assertCurrent();
				const foreground = this.ports.foregroundRecovery();
				// A deferred reload notice must not reserve the foreground while waiting for an earlier write.
				// Commit, project and release its short lease in one step before another prompt can claim it.
				const acquired = runtimeLease && foreground.tryAcquireSubmission(runtimeLease);
				try {
					if (this.shouldQueueForForeground(submissionLease ?? acquired)) {
						this.queueCustomMessage(appMessage, deliverAs);
						return;
					}
					let committedError: SessionAppendCommittedError | undefined;
					try {
						this.ports.foregroundLifecycle().appendCustomMessage(appMessage);
					} catch (error) {
						if (!(error instanceof SessionAppendCommittedError)) throw error;
						committedError = error;
					}
					this.ports.agent().appendMessage(appMessage);
					this.ports.emit({ type: "message_start", message: appMessage });
					this.ports.emit({ type: "message_end", message: appMessage });
					if (committedError) throw committedError;
				} finally {
					if (acquired) foreground.releaseSubmission(acquired);
				}
			});
		}
	}

	private shouldQueueTurnForLiveConsumer(submissionLease?: ForegroundSubmissionLease): boolean {
		const foreground = this.ports.foregroundRecovery();
		return foreground.hasLiveConsumer && !foreground.ownsSubmission(submissionLease);
	}

	private shouldQueueForForeground(submissionLease?: ForegroundSubmissionLease): boolean {
		const state = this.ports.getSessionWorkState();
		// Even a fresh submission lease cannot insert a message between a detached tool call and its result.
		if (state.hasRunningTool) return true;
		return (
			state.phase !== "continuation_armed" &&
			state.foregroundBusy &&
			!this.ports.foregroundRecovery().ownsSubmission(submissionLease)
		);
	}

	private queueCustomMessage(message: CustomMessage, deliverAs?: "steer" | "followUp"): void {
		if (deliverAs === "followUp") this.ports.agent().followUp(message);
		else this.ports.agent().steer(message);
	}

	async deliverUserMessageWithLease(
		content: string | (TextContent | ImageContent)[],
		options: SendUserMessageOptions | undefined,
		runtimeLease?: RuntimeWorkLease,
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		// Skip skill/template expansion by default. Extensions that intentionally
		// want slash commands to execute (for example self-maintenance reloads)
		// can opt in with processSlashCommands.
		// The sender hears exactly one acceptance verdict: the prompt's own preflight verdict, or a
		// refusal when the submission ended (returned or threw) without reaching one.
		let verdictGiven = false;
		const giveVerdict = (accepted: boolean): void => {
			if (verdictGiven) return;
			verdictGiven = true;
			options?.onAccepted?.(accepted);
		};
		try {
			await this.ports.promptWithRuntimeLease(
				text,
				{
					expandPromptTemplates: false,
					processSlashCommands: options?.processSlashCommands ?? false,
					streamingBehavior: options?.deliverAs,
					images,
					source: "extension",
					...(options?.origin ? { origin: options.origin } : {}),
					preflightResult: giveVerdict,
				},
				runtimeLease,
			);
		} finally {
			giveVerdict(false);
		}
	}

	/**
	 * Post a displayed custom notice into this session's transcript without waking the model (`triggerTurn: false`).
	 */
	postSessionNotice(customType: string, text: string, parentWriteId?: string): Promise<boolean> {
		return this.deliverSessionNotice(customType, text, { triggerTurn: false }, parentWriteId);
	}

	/**
	 * Steer a displayed custom notice to this session's model (may trigger a turn); a delivery failure is a visible
	 * warning. An imported notice carries its `parentWriteId` in `details`, its exactly-once marker.
	 */
	steerSessionNotice(customType: string, text: string, parentWriteId?: string): Promise<boolean> {
		return this.deliverSessionNotice(customType, text, { triggerTurn: true, deliverAs: "steer" }, parentWriteId);
	}

	private deliverSessionNotice(
		customType: string,
		text: string,
		options: { triggerTurn: boolean; deliverAs?: "steer" },
		parentWriteId?: string,
	): Promise<boolean> {
		return this.ports
			.sendCustomMessage(
				{ customType, content: text, display: true, ...(parentWriteId ? { details: { parentWriteId } } : {}) },
				options,
			)
			.then(
				() => true,
				(error: unknown) => {
					this.ports.emit({
						type: "warning",
						message: `${customType}: failed to notify session: ${error instanceof Error ? error.message : String(error)}`,
					});
					return false;
				},
			);
	}
}
