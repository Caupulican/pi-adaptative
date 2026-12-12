/**
 * Strict canonical JSON: the one encoder behind identity, signature and dedupe keys built from JSON data. Object keys are
 * sorted at every depth and array order is kept, so equal data always encodes to equal text. A value that is not JSON
 * data (an undefined member, a Map, Set, Date or class instance, a sparse array, a symbol key, a non-finite number, a
 * function, a bigint, a cycle) throws a TypeError naming its path, because a lenient encoder would give two different
 * values one identity. A caller whose values carry undefined members strips them first with withoutUndefinedMembers.
 */
import { isPlainRecord } from "./value-guards.ts";

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function childPath(path: string, key: string): string {
	return IDENTIFIER.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function refuse(path: string, reason: string): never {
	throw new TypeError(`strict canonical JSON cannot encode ${path}: ${reason}`);
}

/** One search can see the same root property order millions of times. Keep only the last layout, never the data. */
class CanonicalRecordLayout {
	private order: string[] = [];
	private fields: { key: string; path: string; prefix: string }[] = [];

	sorted(keys: string[]) {
		if (keys.length !== this.order.length || keys.some((key, index) => key !== this.order[index])) {
			this.order = keys;
			this.fields = keys
				.toSorted()
				.map((key) => ({ key, path: childPath("$", key), prefix: `${JSON.stringify(key)}:` }));
		}
		return this.fields;
	}
}

function encodeAt(value: unknown, path: string, ancestors: Set<object>, layout?: CanonicalRecordLayout): string {
	switch (typeof value) {
		case "string":
			return JSON.stringify(value);
		case "boolean":
			return value ? "true" : "false";
		case "number":
			if (!Number.isFinite(value)) refuse(path, `${value} is not JSON data`);
			return String(value);
		case "undefined":
			return refuse(path, "undefined is not JSON data; strip undefined members before encoding");
		case "object":
			break;
		default:
			return refuse(path, `a ${typeof value} is not JSON data`);
	}
	if (value === null) return "null";
	const object = value as object;
	if (ancestors.has(object)) refuse(path, "the value contains itself");
	ancestors.add(object);
	try {
		return Array.isArray(object)
			? encodeArray(object, path, ancestors)
			: encodeObject(object, path, ancestors, layout);
	} finally {
		ancestors.delete(object);
	}
}

function encodeArray(array: readonly unknown[], path: string, ancestors: Set<object>): string {
	const items: string[] = [];
	for (let index = 0; index < array.length; index++) {
		if (!(index in array)) refuse(`${path}[${index}]`, "a sparse array has a hole");
		items.push(encodeAt(array[index], `${path}[${index}]`, ancestors));
	}
	return `[${items.join(",")}]`;
}

function encodeObject(object: object, path: string, ancestors: Set<object>, layout?: CanonicalRecordLayout): string {
	if (!isPlainRecord(object)) refuse(path, "it is not a plain object (a class instance, Map, Set, Date or similar)");
	const record: Record<string, unknown> = object;
	if (Object.getOwnPropertySymbols(record).length > 0) refuse(path, "it has a symbol key");
	const keys = Object.keys(record);
	if (Object.getOwnPropertyNames(record).length !== keys.length) refuse(path, "it has a non-enumerable property");
	const fields = layout?.sorted(keys);
	if (!fields) keys.sort();
	let text = "{";
	for (let index = 0; index < keys.length; index++) {
		const field = fields?.[index];
		const key = field?.key ?? keys[index];
		if (index) text += ",";
		text += field?.prefix ?? `${JSON.stringify(key)}:`;
		text += encodeAt(record[key], field?.path ?? childPath(path, key), ancestors);
	}
	return `${text}}`;
}

/** The canonical JSON of JSON data. Anything else throws a TypeError naming the path of the first value that is not. */
export function strictCanonicalJson(value: unknown): string {
	return encodeAt(value, "$", new Set());
}

/** Reuse only the field layout for a sequence of encodings, scoped to this caller. */
export function createCanonicalJsonEncoder(): (value: unknown) => string {
	const layout = new CanonicalRecordLayout();
	return (value) => encodeAt(value, "$", new Set(), layout);
}

/**
 * A value the encoder refuses (a cycle, a symbol key, a non-enumerable property) is returned unchanged, so
 * strictCanonicalJson still refuses it with its path; a copy that dropped those would hide the refusal.
 */
function stripAt(value: unknown, ancestors: Set<object>): unknown {
	if (typeof value !== "object" || value === null || ancestors.has(value)) return value;
	if (!Array.isArray(value)) {
		if (!isPlainRecord(value)) return value;
		if (Object.getOwnPropertySymbols(value).length > 0) return value;
		if (Object.getOwnPropertyNames(value).length !== Object.keys(value).length) return value;
	}
	ancestors.add(value);
	try {
		if (Array.isArray(value)) return value.map((item) => stripAt(item, ancestors));
		return Object.fromEntries(
			Object.entries(value)
				.filter(([, member]) => member !== undefined)
				.map(([key, member]) => [key, stripAt(member, ancestors)]),
		);
	} finally {
		ancestors.delete(value);
	}
}

/**
 * The value with every undefined object member removed at every depth, which is how JSON reads an undefined member.
 * Only plain objects are rebuilt; any other value passes through, so strictCanonicalJson still judges it.
 */
export function withoutUndefinedMembers(value: unknown): unknown {
	return stripAt(value, new Set());
}
