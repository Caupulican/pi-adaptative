/** Select a foreground wake, construct its manifest and bind the exact batch to a provider request. */

import type { Message } from "@caupulican/pi-ai/types";
import { PROACTIVE_ANGLE_CUSTOM_TYPE, ROUTINE_SESSION_PROMPT_TYPE } from "./parent-input-custom-types.ts";
import {
	assertParentInputVisible,
	type ParentInputWake,
	type ParentWakeInput,
	type ParentWakeRequestWindow,
	type PersistedParentInput,
	parentInputRequestBindingOf,
	parentWakeContent,
	parentWakeMarker,
} from "./parent-input-ledger.ts";
import type { SessionEntry } from "./session-entries.ts";

/** A wake binds only to a request carrying its manifest and every exact saved body. */
export function assertParentWakeVisible(
	wake: ParentInputWake,
	messages: readonly Message[],
	getEntry: (id: string) => SessionEntry | undefined,
): void {
	const contents = wake.inputs.map((input) => {
		const entry = getEntry(input.entryId);
		if (entry?.type !== "custom_message" || typeof entry.content !== "string")
			throw new Error("An exact selected parent input is absent from the actual provider request.");
		return entry.content;
	});
	assertParentInputVisible(messages, parentWakeMarker(wake.wakeId), contents);
}

/** Use a v3 marker for a scheduled check. Detached manifests keep their v1 or v2 content and digest. */
export function parentInputWakeManifest(
	wakeId: string,
	inputs: readonly ParentWakeInput[],
	entry: SessionEntry | undefined,
) {
	const scheduled =
		inputs.length === 1 && entry?.type === "custom_message" && entry.customType === ROUTINE_SESSION_PROMPT_TYPE;
	return {
		details: scheduled
			? { version: 3, wakeId, inputs, detached: true, scope: ROUTINE_SESSION_PROMPT_TYPE }
			: { version: 2, wakeId, inputs, detached: true },
		content: parentWakeContent(wakeId, inputs, scheduled ? ROUTINE_SESSION_PROMPT_TYPE : undefined),
	};
}

/** Retain the accepted manifest and previous exchanges bound to it, leaving earlier history available for recall. */
function parentWakeRequestWindow(branch: readonly SessionEntry[], wake: ParentInputWake): ParentWakeRequestWindow {
	const accepted = new Set<string>([wake.entryId, ...wake.inputs.map((input) => input.entryId)]);
	const start = branch.findIndex((entry) => entry.id === wake.inputs[0]?.entryId);
	if (start < 0) throw new Error("Parent wake request window has no canonical opening.");
	const priorHistory = new Set<string>();
	const bound = new Set<string>();
	for (let index = start; index < branch.length; index++) {
		const entry = branch[index]!;
		if (
			(entry.type === "message" && !(entry.message.role === "bashExecution" && entry.message.excludeFromContext)) ||
			entry.type === "custom_message" ||
			entry.type === "compaction" ||
			(entry.type === "branch_summary" && entry.summary)
		)
			priorHistory.add(entry.id);
		const binding = parentInputRequestBindingOf(entry);
		if (binding?.kind === "wake" && binding.wakeId === wake.wakeId) bound.add(binding.requestId);
	}
	for (let index = start; index < branch.length; index++) {
		const entry = branch[index]!;
		if (
			entry.type === "provider_request_terminal" &&
			bound.has(entry.requestId) &&
			entry.outcome === "completed" &&
			entry.assistantMessageEntryId
		)
			accepted.add(entry.assistantMessageEntryId);
		if (
			entry.type === "foreground_tool_terminal" &&
			bound.has(entry.requestId) &&
			accepted.has(entry.assistantMessageEntryId)
		)
			accepted.add(entry.resultMessageEntryId);
	}
	for (const id of accepted) priorHistory.delete(id);
	return { admitsPriorEntry: (id) => !priorHistory.has(id), hasExcludedHistory: priorHistory.size > 0 };
}

/** Branch and freshness checks accompany the active manifest until its first binding. */
export function activeParentWake(
	wake: ParentInputWake,
	branch: readonly SessionEntry[],
	assertBranch: () => void,
	isBound: (deliveryId: string) => boolean,
	assertBeforeFirstBinding?: () => void,
	withFirstBinding?: (bind: () => void) => void,
) {
	return {
		wakeId: wake.wakeId,
		withFirstBinding,
		assertCurrent: () => {
			assertBranch();
			if (!wake.inputs.some((input) => isBound(input.deliveryId))) assertBeforeFirstBinding?.();
		},
		window: parentWakeRequestWindow(branch, wake),
	};
}

export function selectParentInputBatch(
	inputs: readonly PersistedParentInput[],
	getEntry: (id: string) => SessionEntry | undefined,
	maxInputs: number,
	maxChars: number,
): readonly PersistedParentInput[] {
	const selected: PersistedParentInput[] = [];
	let chars = 0;
	for (const input of inputs) {
		const entry = getEntry(input.entryId);
		if (entry?.type !== "custom_message" || typeof entry.content !== "string")
			throw new Error("Parent input requires canonical text.");
		const singleton =
			entry.customType === PROACTIVE_ANGLE_CUSTOM_TYPE || entry.customType === ROUTINE_SESSION_PROMPT_TYPE;
		if (selected.length > 0 && singleton) break;
		if (selected.length >= maxInputs || chars + entry.content.length > maxChars) break;
		chars += entry.content.length;
		selected.push(input);
		if (singleton) break;
	}
	return selected;
}
