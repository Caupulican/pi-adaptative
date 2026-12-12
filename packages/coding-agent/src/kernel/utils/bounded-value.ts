/** One primitive for required, trimmed durable text fields shared across control-plane stores. */
export function requireBoundedTrimmedText(value: string, maximum: number, label: string): string {
	if (!Number.isSafeInteger(maximum) || maximum < 1) {
		throw new TypeError("A bounded text maximum must be a positive safe integer.");
	}
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > maximum) {
		throw new TypeError(`${label} must be between 1 and ${maximum} characters.`);
	}
	return trimmed;
}

const encoder = new TextEncoder();

/**
 * A bounded prefix, cut only between code points. On a cut, wire text round-trips through UTF-8.
 * A transcript needs the original UTF-16 units for paging. Worker displays omit a dangling high surrogate.
 */
export function utf8PrefixByBytes(
	value: string,
	maximumBytes: number,
	form: "wire" | "source" | "display" = "wire",
): string {
	if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) {
		if (form === "source") throw new RangeError("Byte limit must be a non-negative safe integer.");
		throw new TypeError("A UTF-8 prefix maximum must be a non-negative safe integer.");
	}
	if (value.length <= maximumBytes && Buffer.byteLength(value) <= maximumBytes) return value;
	if (maximumBytes === 0) return "";
	const bytes = Buffer.allocUnsafe(maximumBytes);
	const { read, written } = encoder.encodeInto(value, bytes);
	if (form === "wire") return bytes.subarray(0, written).toString("utf8");
	const prefix = value.slice(0, read);
	return form === "display" ? prefix.replace(/[\uD800-\uDBFF]$/u, "") : prefix;
}

export function clampPositiveInteger(
	value: number | undefined,
	fallback: number,
	minimum: number,
	maximum: number,
): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
	return Math.max(minimum, Math.min(maximum, Math.trunc(value)));
}

/** The largest epoch millisecond a JavaScript Date can represent. */
export const MAX_DATE_EPOCH_MS = 8_640_000_000_000_000;
