/** Shorten repeated native task material only in the retained, visible worker request. */
import { countHistoryWork, inheritHistoryWork } from "@caupulican/pi-ai/history-work";
import {
	appendProjectedRows,
	createVersionedMessageHistory,
	type MessageHistoryVersion,
	messageHistoryVersion,
	messageSourceOf,
	projectHistoryMessage,
	withMessageSource,
} from "../../kernel/message-revision.ts";
import { PrefixFoldByFirstItem } from "../../kernel/prefix-fold.ts";
import { turnOriginStampOf } from "../../kernel/turn-origin-stamp.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { workerControlOf } from "../../kernel/worker-control-stamp.ts";
import { WORKER_TASK_CONTEXT_PREFIX } from "./worker-transcript-projection.ts";

interface VisibleTasks {
	context?: { parent: string; text: string };
	dispatch?: { id: string; words: string };
	changes?: Map<number, AgentMessage>;
	output?: { rows: AgentMessage[]; version: MessageHistoryVersion };
}

const SAME_CONTEXT = "\nUse the same task context as above.";
const SAME_TASK = "Task above.";

function projectRow(state: VisibleTasks, row: AgentMessage, index: number): void {
	// Only the very next row can be the dispatch's own mailbox delivery.
	const dispatch = state.dispatch;
	state.dispatch = undefined;
	if (row.role !== "user") {
		if (row.role === "compactionSummary" || row.role === "branchSummary") state.context = undefined;
		return;
	}
	const source = messageSourceOf(row);
	const control = workerControlOf(source);
	const previous = state.context;
	if (control?.k === "task") state.context = undefined;
	const text = row.content;
	if (
		!control?.body ||
		typeof text !== "string" ||
		source.role !== "user" ||
		source.content !== text ||
		control.body.to > text.length ||
		control.externalEvidence ||
		turnOriginStampOf(source)?.thirdParty
	)
		return;
	const { from, to } = control.body;
	let content: string;
	if (control.nativeTask) {
		const { dispatchId, parentSessionId, contextFrom } = control.nativeTask;
		if (contextFrom !== text.length && !text.startsWith(WORKER_TASK_CONTEXT_PREFIX, contextFrom)) return;
		if (dispatchId) state.dispatch = { id: dispatchId, words: text.slice(from, to) };
		const context = text.slice(contextFrom);
		if (context.length <= SAME_CONTEXT.length) return;
		if (previous?.parent !== parentSessionId || previous.text !== context) {
			state.context = { parent: parentSessionId, text: context };
			return;
		}
		state.context = previous;
		// The original task, write grant, report contract and earlier-session warning stay verbatim.
		content = text.slice(0, contextFrom) + SAME_CONTEXT;
	} else {
		if (
			control.k !== "follow_up" ||
			control.from ||
			control.th ||
			control.to ||
			control.reply ||
			dispatch?.id !== control.id ||
			from === 0 ||
			to !== text.length ||
			to - from <= SAME_TASK.length ||
			dispatch.words !== text.slice(from, to)
		)
			return;
		content = text.slice(0, from) + SAME_TASK;
	}
	state.changes ??= new Map();
	state.changes.set(index, projectHistoryMessage(row, withMessageSource(row, { ...row, content })));
}

const visibleTasks = new PrefixFoldByFirstItem<AgentMessage, VisibleTasks>(() => ({}), projectRow);

/** Keep source cardinality for prefix accounting. A lost or rewritten anchor starts a fresh fold. */
export function projectWorkerTaskMessages(messages: AgentMessage[]): AgentMessage[] {
	const version = messageHistoryVersion(messages);
	const state: VisibleTasks = version ? visibleTasks.fold(messages) : {};
	if (!version) {
		countHistoryWork(messages, "oldRowsRead", messages.length);
		for (let index = 0; index < messages.length; index++) projectRow(state, messages[index]!, index);
	}
	const changes = state.changes;
	if (!changes) return messages;
	const previous = state.output;
	let rows: AgentMessage[];
	if (previous && previous.version === messageHistoryVersion(previous.rows)) {
		rows = appendProjectedRows(messages, previous.rows, (index) => changes.get(index) ?? messages[index]!);
	} else {
		const prefix = changes.keys().next().value!;
		rows = version ? createVersionedMessageHistory(messages, { version, prefix }) : messages.slice();
		countHistoryWork(messages, "copiedRows", rows.length);
		inheritHistoryWork(messages, rows);
		for (const [index, row] of changes) rows[index] = row;
	}
	const outputVersion = version && messageHistoryVersion(rows);
	if (outputVersion) state.output = { rows, version: outputVersion };
	return rows;
}
