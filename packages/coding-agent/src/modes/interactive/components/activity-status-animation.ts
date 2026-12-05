import { interfaceText } from "../../../core/language/interface-text.ts";
import type { Theme } from "../../../presentation/theme-model.ts";

export type ActivityStatusMode = "working" | "thinking" | "workers" | "worker-wait";

/** A small activity pulse, never a percentage or a claim about completion. */
const PULSE_FRAMES = ["·", "•", "●", "•"];
export const ACTIVITY_FRAME_MS = 120;
const SHIMMER_MAX_MS = 3_900;

/**
 * The short labels for the animated subject of the unified status row.
 */
export function activityStatusPhrase(mode: ActivityStatusMode): string {
	const activity = interfaceText().frame.activity;
	switch (mode) {
		case "thinking":
			return activity.thinking;
		case "workers":
			return activity.subagentsWorking;
		case "worker-wait":
			return activity.awaitingSubagents;
		case "working":
			return activity.working;
	}
}

export function activityStatusPulse(elapsedMs: number, animate: boolean): string {
	return animate
		? PULSE_FRAMES[Math.floor(Math.max(0, elapsedMs) / (ACTIVITY_FRAME_MS * 2)) % PULSE_FRAMES.length]
		: "●";
}

/** A narrow accent glides across built-in ASCII copy; clocks and custom text stay still. */
export function renderActivityStatusText(theme: Theme, text: string, elapsedMs: number, animate: boolean): string {
	const safeElapsed = Math.max(0, elapsedMs);
	if (!animate || safeElapsed >= SHIMMER_MAX_MS) return theme.fg("muted", text);
	const position = Math.floor(safeElapsed / ACTIVITY_FRAME_MS) % (text.length + 24);
	if (position >= text.length) return theme.fg("muted", text);
	return (
		theme.fg("muted", text.slice(0, position)) +
		theme.fg("accent", text.slice(position, position + 2)) +
		theme.fg("muted", text.slice(position + 2))
	);
}
