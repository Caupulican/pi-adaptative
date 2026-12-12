/**
 * A thrown value as text, never throwing: a value whose own conversion throws (no usable `toString`) is named by its object tag, and
 * one whose tag also throws (a throwing `Symbol.toStringTag`) by its type.
 */
export function plainText(value: unknown): string {
	try {
		return String(value);
	} catch {
		try {
			return Object.prototype.toString.call(value);
		} catch {
			return `[${typeof value}]`;
		}
	}
}

/** One failure's own text without its causes, never throwing: an Error's message, else the value's plain text. */
export function causeHeadline(cause: unknown): string {
	try {
		return cause instanceof Error ? plainText(cause.message) : plainText(cause);
	} catch {
		return plainText(cause);
	}
}
