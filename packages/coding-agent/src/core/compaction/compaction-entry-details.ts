/**
 * What a compaction entry's details carry beyond the summarizer's own: the verification obligations still open at the
 * cut, and the self-compaction handoff the compaction was run for (`SelfCompactionController.compactionDetails`), by
 * which the handoff's state machine finds its compaction.
 */

import {
	type Api,
	collectToolActivationNames,
	isRecord,
	type Model,
	planToolSchemaDisclosure,
	type Tool,
} from "@caupulican/pi-ai";
import {
	checkpointToolNames,
	projectToolsForProvider,
	toolActivationHistory,
} from "../../kernel/provider-tool-projection.ts";
import { proactiveAngleWakeEntryIds } from "../../kernel/session/parent-input-ledger.ts";
import { checkpointActivationPrefix } from "../../kernel/session/session-context-builder.ts";
import type { CompactionEntry, SessionEntry } from "../../kernel/session/session-entries.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { VerificationObligationTracker } from "../../kernel/verification-obligations.ts";
import { isRecordObject } from "../util/value-guards.ts";
import type { SelfCompactionController } from "./self-compaction-controller.ts";

export function compactionEntryDetails(
	details: unknown,
	messages: readonly AgentMessage[],
	selfCompaction: Pick<SelfCompactionController, "compactionDetails">,
): unknown {
	const snapshot = new VerificationObligationTracker(messages).createSnapshotDetails();
	const handoff = selfCompaction.compactionDetails();
	if (!snapshot && !handoff) return details;
	const base = isRecordObject(details) ? details : {};
	return { ...base, ...snapshot, ...handoff };
}

export interface CompactionToolSurface {
	readonly model: Model<Api> | undefined;
	readonly tools: readonly Tool[];
}

/** Copy only host-derived activation into the checkpoint. Extensions can supply the other detail fields. */
export function compactionToolActivationDetails(
	path: readonly SessionEntry[],
	checkpoint: Pick<
		CompactionEntry,
		| "details"
		| "firstKeptEntryId"
		| "retention"
		| "coveredThroughEntryId"
		| "summarizedGapEntryIds"
		| "scopeStartEntryId"
	>,
	surface?: CompactionToolSurface,
	sessionId?: string,
): unknown {
	const { details } = checkpoint;
	const angleEntryIds = proactiveAngleWakeEntryIds(path, sessionId);
	let excludedMessages: Set<AgentMessage> | undefined;
	if (angleEntryIds.size > 0) {
		excludedMessages = new Set<AgentMessage>();
		for (const entry of path) {
			if (entry.type === "message" && angleEntryIds.has(entry.id)) {
				excludedMessages.add(entry.message);
			}
		}
	}
	const activatedTools = surface?.model
		? checkpointToolNames([
				...collectToolActivationNames(
					planToolSchemaDisclosure(surface.model, projectToolsForProvider(surface.tools)),
					toolActivationHistory(
						checkpointActivationPrefix(path, checkpoint, sessionId),
						excludedMessages ? (message) => excludedMessages.has(message) : undefined,
					),
				),
			])
		: [];
	if (activatedTools.length === 0 && (!isRecord(details) || !Object.hasOwn(details, "activatedTools"))) return details;
	const { activatedTools: _supplied, ...base } = isRecord(details) ? details : {};
	return activatedTools.length === 0 ? base : { ...base, activatedTools };
}
