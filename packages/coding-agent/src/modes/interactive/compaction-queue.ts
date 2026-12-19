/**
 * Replay steering and follow-up messages after compaction. The editor already routed commands before queuing, so an
 * extension registered during compaction cannot turn a held message into a command.
 *
 * Each queued message is kept by the session from the moment it is queued (`AgentSession.keepQueuedInput`): held pending
 * input in its durable record, shown and takeable through the session's queue, and restored held after a restart. Its
 * submission sends that kept input (`heldInput`); a message the session never accepted is kept again when it returns.
 */

import type { AgentSession } from "../../core/agent-session.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import type { PendingInputHandle } from "../../core/pending-input-queue-controller.ts";
import type { OwnerInputEnd } from "../../kernel/owner-input-ledger.ts";
import type { UserInputSubmission } from "../../presentation/clipboard-input.ts";

export type CompactionQueuedMessage = Omit<UserInputSubmission, "processSlashCommands"> & {
	processSlashCommands?: boolean;
	mode: "steer" | "followUp";
	/** The session's kept input for this message, replaced when the message is kept again. */
	input: PendingInputHandle;
};

export interface CompactionQueueHost {
	compactionQueuedMessages: CompactionQueuedMessage[];
	readonly session: Pick<AgentSession, "prompt" | "keepQueuedInput">;
	updatePendingMessagesDisplay(): void;
	showError(message: string): void;
	refreshAutonomyFooterStatus(): void;
}

/**
 * Every queued message is submitted the way the editor submits one while work is live: through
 * `prompt()` with its queue mode. `prompt()` queues the message when the session is busy and runs it
 * as its own turn when it is not, so the decision never rests on `isStreaming`, which is false while
 * compaction or a recovery round still owns the foreground.
 */
async function submitQueuedMessage(
	host: CompactionQueueHost,
	message: CompactionQueuedMessage,
	settled: (message: CompactionQueuedMessage, accepted: boolean) => void,
): Promise<void> {
	// The session reports acceptance (queued, or its own turn starting) before the turn it starts ends. An input the session
	// ended itself, visibly (held in its queue, taken back by the owner, or cancelled by an interrupt with its full text
	// shown), is the session's too: returning it here would show it twice. Only a refused input was never the session's.
	const preflightResult = (success: boolean, ended?: OwnerInputEnd) =>
		settled(message, success || (ended !== undefined && ended.state !== "refused"));
	const { text, mode, input, ...submission } = message;
	await host.session.prompt(text, {
		...submission,
		streamingBehavior: mode,
		processSlashCommands: false,
		preflightResult,
		heldInput: input,
	});
}

export async function flushCompactionQueue(
	host: CompactionQueueHost,
	options?: { willRetry?: boolean },
): Promise<void> {
	if (host.compactionQueuedMessages.length === 0) {
		return;
	}

	const queuedMessages = [...host.compactionQueuedMessages];
	host.compactionQueuedMessages = [];
	host.updatePendingMessagesDisplay();

	// Once a submission has failed nothing after it is submitted. What the session accepted stays with the
	// session (queued or running there); only the messages it never accepted return to the queue, in their
	// original order. The session's own queue is never cleared: it holds input that is not this batch's.
	let failed = false;
	const notAccepted = new Set(queuedMessages);
	// Submitted, its verdict not yet given: its kept input is the submission's, so it is kept again only once refused.
	const inFlight = new Set<CompactionQueuedMessage>();
	const keepAgain = (message: CompactionQueuedMessage) => {
		message.input = host.session.keepQueuedInput(
			message.mode,
			message.text,
			message.images,
			message.input,
			message.pasted,
		);
	};
	const submit = (message: CompactionQueuedMessage) => {
		inFlight.add(message);
		return submitQueuedMessage(host, message, settled);
	};
	const settled = (message: CompactionQueuedMessage, accepted: boolean) => {
		inFlight.delete(message);
		const returned = failed && host.compactionQueuedMessages.includes(message);
		if (!accepted) {
			// Refused after the batch failed and its message was returned: the session keeps it again with the rest.
			if (returned) keepAgain(message);
			return;
		}
		notAccepted.delete(message);
		// A submission still in flight when the batch failed can be accepted after its message was returned.
		if (returned) {
			host.compactionQueuedMessages = host.compactionQueuedMessages.filter((candidate) => candidate !== message);
			host.updatePendingMessagesDisplay();
		}
	};
	const restoreQueue = (error: unknown) => {
		failed = true;
		const unsent = queuedMessages.filter((message) => notAccepted.has(message));
		// A second failure (a submission in flight when the first one failed) returns only what is not back already.
		const returned = unsent.filter((message) => !host.compactionQueuedMessages.includes(message));
		for (const message of returned) if (!inFlight.has(message)) keepAgain(message);
		host.compactionQueuedMessages = [...returned, ...host.compactionQueuedMessages];
		host.updatePendingMessagesDisplay();
		const detail = error instanceof Error ? error.message : String(error);
		const words = interfaceText().queue;
		host.showError(
			unsent.length === 0
				? words.compactionFailedAfterAccepted(detail)
				: returned.length === 0
					? words.compactionFailedBackInQueue(detail)
					: words.compactionFailedToSend(returned.length, detail),
		);
	};

	try {
		for (const [index, message] of queuedMessages.entries()) {
			if (failed) return;
			const submission = submit(message);
			if (index === 0 && !options?.willRetry) {
				// The first prompt can start a turn. Let later messages join it before it finishes.
				void submission.catch(restoreQueue).finally(() => host.refreshAutonomyFooterStatus());
			} else {
				await submission;
			}
		}
		host.updatePendingMessagesDisplay();
	} catch (error) {
		restoreQueue(error);
	}
}
