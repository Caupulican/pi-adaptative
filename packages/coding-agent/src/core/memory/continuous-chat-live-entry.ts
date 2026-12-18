/** Canonical branch evidence for provider history and live chat arrivals. */
import {
	PARENT_INPUT_WAKE_CUSTOM_TYPE,
	type ParentInputWake,
	PROACTIVE_ANGLE_CUSTOM_TYPE,
	parentInputOf,
	parentWakeOf,
} from "../../kernel/session/parent-input-ledger.ts";
import type { SessionEntry } from "../../kernel/session/session-entries.ts";
import type { AgentMessage } from "../../kernel/types.ts";

type ReadLiveEntry = (message: AgentMessage) => SessionEntry | undefined;

/** Only an unchanged branch message can vouch for a delivered custom row. */
export function readLiveCustomEntry(message: Extract<AgentMessage, { role: "custom" }>, readEntry?: ReadLiveEntry) {
	const entry = readEntry?.(message);
	return entry?.type === "custom_message" &&
		entry.customType === message.customType &&
		entry.content === message.content &&
		entry.details === message.details
		? entry
		: undefined;
}

/** Both messages must still be the canonical pair on this session's durable branch. */
export function readLiveProactiveWake(
	opening: AgentMessage | undefined,
	manifest: AgentMessage | undefined,
	sessionId: string,
	readEntry: ReadLiveEntry,
): ParentInputWake | undefined {
	if (
		opening?.role !== "custom" ||
		opening.customType !== PROACTIVE_ANGLE_CUSTOM_TYPE ||
		manifest?.role !== "custom" ||
		manifest.customType !== PARENT_INPUT_WAKE_CUSTOM_TYPE
	)
		return undefined;
	const first = readLiveCustomEntry(opening, readEntry);
	const second = readLiveCustomEntry(manifest, readEntry);
	if (!first || first.display !== opening.display || !second || second.display !== manifest.display) return undefined;
	const input = parentInputOf(first);
	const wake = parentWakeOf(second);
	const selected = wake?.inputs[0];
	if (
		!input ||
		input.metadata.origin.sessionId !== sessionId ||
		input.metadata.mode !== "turn" ||
		!wake ||
		wake.scope ||
		wake.inputs.length !== 1 ||
		selected?.entryId !== input.entryId ||
		selected.deliveryId !== input.metadata.deliveryId ||
		selected.payloadDigest !== input.metadata.payloadDigest
	)
		return undefined;
	return wake;
}
