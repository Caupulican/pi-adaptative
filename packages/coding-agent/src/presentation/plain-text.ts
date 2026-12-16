/**
 * The owner's words for what the host records under technical names. A record type (`background_tool_task`) or a
 * model-facing payload is never shown as it is stored: the stored form stays the source for the model and the transcript,
 * and the words the owner reads come from the catalogue at the moment the line is drawn.
 */

import { stripVTControlCharacters } from "node:util";
import { truncateToWidth } from "@caupulican/pi-tui";
import { FANOUT_GROUP_ID_PATTERN, isFanoutMemberId } from "../core/delegation/worker-fanout-header.ts";
import { isGeneratedWorkerLaneId } from "../core/delegation/worker-lane-id.ts";
import { interfaceText } from "../core/language/interface-text.ts";

/** Words that stay upper case when a stored name is spelled out. */
const ACRONYMS = new Set(["icm", "okf", "usd", "ci", "id", "api", "url", "mcp", "ui", "tui", "cpu", "gpu", "pid"]);

/**
 * A stored name spelled out with no catalogue behind it: the separators become spaces and a known acronym keeps its
 * capitals. A text a model reads is built with this one, so no interface word can reach it.
 */
export function plainName(id: string): string {
	const spaced = id
		.replace(/^pi[_-]/, "")
		.replace(/[_-]+/g, " ")
		.trim()
		.split(" ")
		.map((word) => (ACRONYMS.has(word.toLowerCase()) ? word.toUpperCase() : word))
		.join(" ");
	return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Compact work title, never a routing key, model payload or fan-out's shared instructions. */
export function workerTitle(label: string | undefined): string {
	const text = stripVTControlCharacters(label ?? "")
		.replace(/\s+/g, " ")
		.trim();
	const tag = /^\[([^/\]]+)\/([^\]]+)\](?: |$)/.exec(text);
	if (tag && FANOUT_GROUP_ID_PATTERN.test(tag[1]!) && isFanoutMemberId(tag[2]!)) return plainName(tag[2]!);
	if (
		!text ||
		isGeneratedWorkerLaneId(text) ||
		/^(?:mailbox|native)-turn-[a-f0-9]{64}$/.test(text) ||
		isModelFacingText(text)
	)
		return interfaceText().agentsOverlay.unnamedTask;
	return truncateToWidth(text, 44, "…");
}

/** A readable name for a record type: a known one by its phrase, any other spelled out as stored. */
export function plainLabel(id: string): string {
	const labels: Readonly<Record<string, string>> = interfaceText().labels.record;
	return labels[id] ?? plainName(id);
}

const MODEL_FACING_MARKERS = [
	"[harness]",
	"[team-bot-message]",
	"[bot:",
	"<untrusted_content",
	"REPORT REVIEW",
	'"MUST"',
];

/** Whether a message body is a payload written for the model (a marker, or a whole JSON document), not prose for the owner. */
export function isModelFacingText(text: string): boolean {
	if (MODEL_FACING_MARKERS.some((marker) => text.includes(marker))) return true;
	const trimmed = text.trim();
	if (!/^[[{]/.test(trimmed)) return false;
	try {
		JSON.parse(trimmed);
		return true;
	} catch {
		return false;
	}
}
