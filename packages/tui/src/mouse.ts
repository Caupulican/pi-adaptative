/**
 * Mouse sequence decoding for ANSI / xterm SGR 1006 mode.
 */

export type MouseButton = "left" | "middle" | "right" | "wheelUp" | "wheelDown" | "none";
export type MouseAction = "down" | "up" | "drag" | "scroll";

export interface TerminalMouseEvent {
	readonly action: MouseAction;
	readonly button: MouseButton;
	readonly column: number; // 0-based
	readonly row: number; // 0-based
	readonly rawButton: number;
}

function decodeMouseButton(code: number): MouseButton {
	return code === 0 ? "left" : code === 1 ? "middle" : code === 2 ? "right" : "none";
}

const SGR_MOUSE_REGEX = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;

/**
 * Check if the given input string begins with or is an xterm SGR mouse sequence.
 */
export function isMouseSequence(data: string): boolean {
	return data.startsWith("\x1b[<");
}

/**
 * Parse an xterm SGR mouse sequence (`\x1b[<button;col;row;[Mm]`).
 * Returns 0-based coordinates and normalized action/button types.
 */
export function parseMouseSequence(data: string): TerminalMouseEvent | undefined {
	const match = SGR_MOUSE_REGEX.exec(data);
	if (!match) return undefined;

	const rawButton = Number(match[1]);
	const baseButton = rawButton & ~28;
	const column = Number(match[2]) - 1;
	const row = Number(match[3]) - 1;
	const isRelease = match[4] === "m";

	if (baseButton === 64) {
		return { action: "scroll", button: "wheelUp", column, row, rawButton };
	}
	if (baseButton === 65) {
		return { action: "scroll", button: "wheelDown", column, row, rawButton };
	}
	if (isRelease) return { action: "up", button: decodeMouseButton(baseButton & 3), column, row, rawButton };
	if ((baseButton & 32) !== 0) {
		return { action: "drag", button: decodeMouseButton(baseButton & 3), column, row, rawButton };
	}
	return { action: "down", button: decodeMouseButton(baseButton), column, row, rawButton };
}
