/** Includes arrays and class instances when a caller only needs an object with readable properties. */
export function isNonNullObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** Accepts non-null object records while excluding arrays; custom prototypes remain valid. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return isNonNullObject(value) && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return isRecord(value) ? value : undefined;
}

export function trimmedString(value: unknown): string | undefined {
	return typeof value === "string" ? value.trim() || undefined : undefined;
}

/** Ordered, shallow equality. Message and tool objects compare by reference. */
export function sameElements<T>(left: readonly T[], right: readonly T[]): boolean {
	return left.length === right.length && left.every((item, index) => item === right[index]);
}
