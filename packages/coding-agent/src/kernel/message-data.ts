/**
 * Detach ordinary message containers without invoking accessors. History admits only frozen data.
 * Extension hooks retain property descriptors and opaque handles such as callbacks and instances.
 */
export function snapshotMessageData<T>(mode: "history" | "extension", value: T): T {
	const copies = new WeakMap<object, object>();
	const strict = mode === "history";
	const copy = (item: unknown): unknown => {
		if (strict && typeof item === "function") throw new TypeError("Function in history message");
		if (item === null || typeof item !== "object") return item;
		const previous = copies.get(item);
		if (previous) return previous;
		const prototype: object | null = Object.getPrototypeOf(item);
		const array = Array.isArray(item);
		if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
			if (strict) throw new TypeError("Non-data history message");
			return item;
		}
		const result: object = array ? [] : Object.create(prototype);
		copies.set(item, result);
		for (const key of Reflect.ownKeys(item)) {
			const descriptor = Object.getOwnPropertyDescriptor(item, key);
			if (strict && (!descriptor || !("value" in descriptor))) throw new TypeError("Accessor in history message");
			if (!descriptor) continue;
			if ("value" in descriptor) descriptor.value = copy(descriptor.value);
			Object.defineProperty(result, key, descriptor);
		}
		return strict ? Object.freeze(result) : result;
	};
	return copy(value) as T;
}
