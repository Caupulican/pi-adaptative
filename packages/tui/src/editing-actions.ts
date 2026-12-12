import { getKeybindings } from "./keybindings.ts";
import { getGraphemeSegmenter } from "./utils.ts";
import { findWordBackward, findWordForward, type WordNavigationOptions } from "./word-navigation.ts";

export const DELETE_CHARACTER_BACKWARD = Symbol("deleteCharacterBackward");
export const DELETE_CHARACTER_FORWARD = Symbol("deleteCharacterForward");
export const KILL = Symbol("kill");
export type KillDirection = "backward" | "forward";
export type KillUnit = "word" | "line";

export function adjacentGrapheme(
	line: string,
	column: number,
	direction: -1 | 1,
	segment?: (text: string) => Iterable<Intl.SegmentData>,
): string | undefined {
	const text = direction === 1 ? line.slice(column) : line.slice(0, column);
	let adjacent: string | undefined;
	for (const grapheme of segment ? segment(text) : getGraphemeSegmenter().segment(text)) {
		adjacent = grapheme.segment;
		if (direction === 1) break;
	}
	return adjacent;
}

export function killBoundary(
	text: string,
	cursor: number,
	direction: KillDirection,
	unit: KillUnit,
	options?: WordNavigationOptions,
): number {
	if (unit === "line") return direction === "backward" ? 0 : text.length;
	return direction === "backward" ? findWordBackward(text, cursor, options) : findWordForward(text, cursor, options);
}

export const YANK = Symbol("yank");
export const YANK_POP = Symbol("yankPop");

export interface EditingActionTarget {
	[DELETE_CHARACTER_BACKWARD](): void;
	[DELETE_CHARACTER_FORWARD](): void;
	[KILL](direction: KillDirection, unit: KillUnit): void;
	[YANK](): void;
	[YANK_POP](): void;
}

/** Resolve and execute the shared configurable deletion and kill-ring intents. */
export function dispatchEditingInput(data: string, target: EditingActionTarget): boolean {
	const keybindings = getKeybindings();
	if (keybindings.matches(data, "tui.editor.deleteToLineEnd")) {
		target[KILL]("forward", "line");
	} else if (keybindings.matches(data, "tui.editor.deleteToLineStart")) {
		target[KILL]("backward", "line");
	} else if (keybindings.matches(data, "tui.editor.deleteWordBackward")) {
		target[KILL]("backward", "word");
	} else if (keybindings.matches(data, "tui.editor.deleteWordForward")) {
		target[KILL]("forward", "word");
	} else if (keybindings.matches(data, "tui.editor.deleteCharBackward")) {
		target[DELETE_CHARACTER_BACKWARD]();
	} else if (keybindings.matches(data, "tui.editor.deleteCharForward")) {
		target[DELETE_CHARACTER_FORWARD]();
	} else if (keybindings.matches(data, "tui.editor.yank")) {
		target[YANK]();
	} else if (keybindings.matches(data, "tui.editor.yankPop")) {
		target[YANK_POP]();
	} else {
		return false;
	}
	return true;
}
