/**
 * Pure text helpers shared between L1–L4 runtime modules and L5 presentation without upward edges.
 * Lifted verbatim from `presentation/plain-text.ts` (which re-exports them).
 */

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
