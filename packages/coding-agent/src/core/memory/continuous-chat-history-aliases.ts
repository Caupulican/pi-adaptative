/** Path legend facts and inert control records that may outlive one continuous-chat turn. */

import { COMMS_RECORD_VERSION } from "../../kernel/comms-records.ts";
import { readPathAliasLegendRecord } from "../../kernel/context-contracts.ts";
import {
	type PathAliasLegendEntry,
	renderPathAliasLegend,
	renderPathAliasLegendFrame,
} from "../../kernel/path-alias-legend.ts";
import { GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE } from "../../kernel/session/parent-input-custom-types.ts";
import {
	TOOL_FAILURE_LEDGER_CLEARED_TEXT,
	TOOL_FAILURE_LEDGER_TRANSIENT_KIND,
} from "../../kernel/tool-failure-memory.ts";
import {
	isTransientPointerRecord,
	isTransientRecordPacked,
	readTransientRecordPayload,
	TRANSIENT_RECORD_SUPERSEDING_NOTE,
} from "../../kernel/transient-records.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import {
	VERIFICATION_OBLIGATION_TRANSIENT_KIND,
	VERIFICATION_OBLIGATIONS_CLEARED_TEXT,
} from "../../kernel/verification-obligations.ts";
import { PATH_ALIAS_LEGEND_CUSTOM_TYPE } from "../context/path-alias-table.ts";
import { replayableSkillRecord } from "../util/skill-header-record.ts";
import { isPlainRecord } from "../util/value-guards.ts";

export type ReplayableControlState = "active" | "cleared";

const CONTROL_CLEARED_TEXTS = new Map<string, string>([
	[TOOL_FAILURE_LEDGER_TRANSIENT_KIND, TOOL_FAILURE_LEDGER_CLEARED_TEXT],
	[VERIFICATION_OBLIGATION_TRANSIENT_KIND, VERIFICATION_OBLIGATIONS_CLEARED_TEXT],
]);

export function classifyReplayableControl(
	message: Extract<AgentMessage, { role: "custom" }>,
): ReplayableControlState | undefined {
	const cleared = CONTROL_CLEARED_TEXTS.get(message.customType);
	if (cleared === undefined) return undefined;
	const d = message.details;
	if (
		isPlainRecord(d) &&
		(d.thirdParty === true || (isPlainRecord(d.originalDetails) && d.originalDetails.thirdParty === true))
	)
		return undefined;
	if (isTransientRecordPacked(d)) return undefined;
	if (
		isPlainRecord(d) &&
		d.superseding === true &&
		readTransientRecordPayload(d) === undefined &&
		message.content === cleared + TRANSIENT_RECORD_SUPERSEDING_NOTE
	)
		return "cleared";
	if (
		isPlainRecord(d) &&
		d.superseding === true &&
		typeof message.content === "string" &&
		message.content.endsWith(TRANSIENT_RECORD_SUPERSEDING_NOTE)
	)
		return "active";
	if (isTransientPointerRecord(message)) return "active";
	return undefined;
}

export function replayableAliasLegend(
	message: AgentMessage,
	frame: boolean,
): readonly PathAliasLegendEntry[] | undefined {
	if (message.role !== "custom" || message.customType !== PATH_ALIAS_LEGEND_CUSTOM_TYPE) return undefined;
	const record = readPathAliasLegendRecord(readTransientRecordPayload(message.details));
	if (!record || !isPlainRecord(message.details) || message.details.cumulative !== true) return undefined;
	if (frame ? record.paused !== undefined || record.resumed !== undefined : record.paused === undefined)
		return undefined;
	const expected = frame ? renderPathAliasLegendFrame(record.entries) : renderPathAliasLegend(record);
	return message.content === expected ? record.entries : undefined;
}

const RETAINED_HOST_CONTEXT_TYPES = new Set([
	"active_goal_context",
	"task_steps_context",
	"task_automation_context",
	"owner_return_brief",
	"self_compaction_guidance",
	"context_visibility_projection",
	"routine-completion",
	GOAL_CONTINUATION_TRIGGER_CUSTOM_TYPE,
]);

function isRetainedHostContext(message: Extract<AgentMessage, { role: "custom" }>): boolean {
	if (!RETAINED_HOST_CONTEXT_TYPES.has(message.customType)) return false;
	const d = message.details;
	return !(
		isPlainRecord(d) &&
		(d.thirdParty === true || (isPlainRecord(d.originalDetails) && d.originalDetails.thirdParty === true))
	);
}

/** Current activity cues and ordinary one-shot transients start a fresh window. */
export function replayableBodyAliases(
	messages: readonly AgentMessage[],
	transient: boolean,
	retainTerminalReceipt?: (message: AgentMessage) => boolean,
): PathAliasLegendEntry[] | undefined {
	const entries: PathAliasLegendEntry[] = [];
	for (const message of messages) {
		if (message.role === "custom") {
			if (
				classifyReplayableControl(message) !== undefined ||
				replayableSkillRecord(message) !== undefined ||
				isRetainedHostContext(message)
			)
				continue;
			const aliases = replayableAliasLegend(message, false);
			if (aliases) {
				for (const alias of aliases) entries.push(alias);
				continue;
			}
			if (retainTerminalReceipt?.(message)) continue;
		}
		if (transient || (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult"))
			return undefined;
	}
	return entries;
}

/** Union only mappings whose exact path spelling never changed. */
export function mergeRetainedAliases(
	earlier: readonly PathAliasLegendEntry[],
	next: readonly PathAliasLegendEntry[],
): Map<string, string> | undefined {
	const entries = new Map(earlier.map(({ id, path }) => [id, path]));
	for (const { id, path } of next) {
		const existing = entries.get(id);
		if (existing !== undefined && existing !== path) return undefined;
		entries.set(id, path);
	}
	return entries;
}

export function renderRetainedAliasAdditions(entries: readonly PathAliasLegendEntry[]): string {
	return renderPathAliasLegend({ v: COMMS_RECORD_VERSION, k: "path_alias_legend", paused: false, entries });
}
