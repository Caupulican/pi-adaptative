/** VM-only result metadata with a string scalar for existing scripts and host serialization. */
const results = new WeakMap<object, { text: string; data: Record<string, unknown> }>();

export function toolResultValue(text: string, data: Record<string, unknown> | undefined): unknown {
	if (!data) return text;
	const value: object = Object.freeze(Object.create(null));
	results.set(value, { text, data });
	return value;
}

export function toolResultMetadata(value: unknown) {
	return value !== null && typeof value === "object" ? results.get(value) : undefined;
}

export function scriptScalar(value: unknown): unknown {
	return toolResultMetadata(value)?.text ?? value;
}
