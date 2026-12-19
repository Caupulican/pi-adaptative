/**
 * The owner's words for what the host records under technical names. A record type (`background_tool_task`) or a
 * model-facing payload is never shown as it is stored: the stored form stays the source for the model and the transcript,
 * and the words the owner reads come from the catalogue at the moment the line is drawn.
 */

import { stripVTControlCharacters } from "node:util";
import { truncateToWidth } from "@caupulican/pi-tui";
import { FANOUT_GROUP_ID_PATTERN, isFanoutMemberId } from "../core/delegation/worker-fanout-header.ts";
import { interfaceText } from "../core/language/interface-text.ts";
import { isGeneratedWorkerLaneId } from "../core/orchestration/worker-lane-id.ts";

import { isModelFacingText, plainName } from "../core/util/plain-text.ts";

export { isModelFacingText, plainName };

const WORKER_TURN_ID = /^(?:mailbox|native)-turn-[a-f0-9]{64}$/;

function visibleWorkerName(value?: string): string | undefined {
	return typeof value === "string" && !WORKER_TURN_ID.test(stripVTControlCharacters(value).trim()) ? value : undefined;
}

/** An expanded delegate row keeps ordinary lane names but omits per-turn routing keys from both title and metadata. */
export function workerPanelIdentity(worker: { label?: string; laneId?: string }) {
	const title = visibleWorkerName(worker.label);
	const lane = visibleWorkerName(worker.laneId);
	return {
		label:
			title ?? lane ?? (worker.laneId || worker.label ? interfaceText().agentsOverlay.unnamedTask : "worker lane"),
		metaId: title ? lane : undefined,
	};
}

/** Compact work title, never a routing key, model payload or fan-out's shared instructions. */
export function workerTitle(label: string | undefined): string {
	const text = stripVTControlCharacters(label ?? "")
		.replace(/\s+/g, " ")
		.trim();
	const tag = /^\[([^/\]]+)\/([^\]]+)\](?: |$)/.exec(text);
	if (tag && FANOUT_GROUP_ID_PATTERN.test(tag[1]!) && isFanoutMemberId(tag[2]!)) return plainName(tag[2]!);
	if (!text || isGeneratedWorkerLaneId(text) || WORKER_TURN_ID.test(text) || isModelFacingText(text))
		return interfaceText().agentsOverlay.unnamedTask;
	return truncateToWidth(text, 44, "…");
}

/** A readable name for a record type: a known one by its phrase, any other spelled out as stored. */
export function plainLabel(id: string): string {
	const labels: Readonly<Record<string, string>> = interfaceText().labels.record;
	return labels[id] ?? plainName(id);
}
