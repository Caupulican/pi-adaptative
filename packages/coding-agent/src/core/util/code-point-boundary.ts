/** Clamp a UTF-16 offset and move it off the middle of a surrogate pair. */
export function codePointBoundary(text: string, index: number, direction: -1 | 1 = -1): number {
	if (index <= 0 || index >= text.length) return Math.max(0, Math.min(text.length, index));
	return text.codePointAt(index - 1)! > 0xffff ? index + direction : index;
}
