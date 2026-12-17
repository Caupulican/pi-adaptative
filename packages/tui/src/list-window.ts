import type { KeybindingsManager } from "./keybindings.ts";

export interface CenteredVisibleRange {
	startIndex: number;
	endIndex: number;
}

/** Single steps follow the selector's edge policy. A page jump always stops at the nearest end. */
export function listNavigationIndex(
	data: string,
	selected: number,
	count: number,
	pageRows: number,
	keys: KeybindingsManager,
	edges: "wrap" | "clamp" = "wrap",
	viKeys = false,
): number | undefined {
	const up = keys.matches(data, "tui.select.up") || (viKeys && data === "k");
	const down = !up && (keys.matches(data, "tui.select.down") || (viKeys && data === "j"));
	const index = Math.max(0, Math.min(selected, count - 1));
	if (up || down) {
		const next = index + (up ? -1 : 1);
		if (count > 0 && edges === "wrap") return (next + count) % count;
		return Math.max(0, Math.min(next, count - 1));
	}
	const step = Math.max(1, Math.floor(pageRows));
	if (keys.matches(data, "tui.select.pageUp")) return Math.max(0, index - step);
	if (keys.matches(data, "tui.select.pageDown")) return Math.max(0, Math.min(count - 1, index + step));
	return undefined;
}

/** Keep the whole position readable, dropping the gutter and parentheses first on narrow screens. */
export function listPositionText(range: CenteredVisibleRange, index: number, count: number, width = Infinity): string {
	if (range.startIndex === 0 && range.endIndex >= count) return "";
	const position = `${index + 1}/${count}`;
	if (position.length + 4 <= width) return `  (${position})`;
	if (position.length + 2 <= width) return `(${position})`;
	return position.length <= width ? position : "";
}

/** Centered window over a list. Empty count or maxVisible yields an empty range. */
export function getCenteredVisibleRange(
	selectedIndex: number,
	itemCount: number,
	maxVisible: number,
): CenteredVisibleRange {
	const boundedCount = Math.max(0, itemCount);
	const boundedVisible = Math.max(0, maxVisible);
	if (boundedCount === 0 || boundedVisible === 0) return { startIndex: 0, endIndex: 0 };

	const boundedIndex = Math.max(0, Math.min(selectedIndex, boundedCount - 1));
	const startIndex = Math.max(
		0,
		Math.min(boundedIndex - Math.floor(boundedVisible / 2), boundedCount - boundedVisible),
	);
	return {
		startIndex,
		endIndex: Math.min(startIndex + boundedVisible, boundedCount),
	};
}
