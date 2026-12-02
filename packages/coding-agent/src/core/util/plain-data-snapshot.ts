/**
 * Plain-data snapshot, comparison, materialization, and in-place replacement helpers for isolating
 * tool arguments across extension `tool_call` hooks without triggering getters or proxies.
 */

import { types } from "node:util";
import { isPlainRecord } from "./value-guards.ts";

export const NON_PLAIN = Symbol("non_plain");
const MAX_PLAIN_DATA_DEPTH = 64;
const MAX_PLAIN_DATA_NODES = 100_000;
const MAX_PLAIN_DATA_PRIMITIVES = 1_000_000;
const CANONICAL_ARRAY_INDEX_RE = /^(0|[1-9]\d*)$/;

type PlainPrimitive = string | number | boolean | null | undefined;
export type PlainArraySnapshot = { readonly kind: "array"; readonly items: readonly PlainDataValue[] };
export type PlainObjectSnapshot = { readonly kind: "object"; readonly entries: ReadonlyMap<string, PlainDataValue> };
export type PlainDataValue = PlainPrimitive | PlainArraySnapshot | PlainObjectSnapshot;
export type PlainDataSnapshot = PlainDataValue | typeof NON_PLAIN;

function snapshotOwnDataProperty(
	obj: object,
	key: string,
	seen: Set<object>,
	depth: number,
	budget: { remaining: number; primitivesRemaining?: number },
): PlainDataSnapshot {
	const desc = Object.getOwnPropertyDescriptor(obj, key);
	if (!desc?.enumerable || !("value" in desc)) return NON_PLAIN;
	return snapshotPlainData(desc.value, seen, depth + 1, budget);
}

export function snapshotPlainData(
	value: unknown,
	seen: Set<object> = new Set(),
	depth = 0,
	budget: { remaining: number; primitivesRemaining?: number } = {
		remaining: MAX_PLAIN_DATA_NODES,
		primitivesRemaining: MAX_PLAIN_DATA_PRIMITIVES,
	},
): PlainDataSnapshot {
	if (
		value === null ||
		value === undefined ||
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean"
	) {
		const primitivesLeft = budget.primitivesRemaining ?? MAX_PLAIN_DATA_PRIMITIVES;
		if (primitivesLeft <= 0) return NON_PLAIN;
		budget.primitivesRemaining = primitivesLeft - 1;
		return value;
	}
	if (budget.remaining <= 0) return NON_PLAIN;
	budget.remaining -= 1;

	if (typeof value !== "object") return NON_PLAIN;
	if (depth >= MAX_PLAIN_DATA_DEPTH) return NON_PLAIN;

	const obj = value as object;
	if (types.isProxy(obj) || seen.has(obj)) return NON_PLAIN;
	seen.add(obj);
	try {
		if (Array.isArray(obj)) {
			if (Object.getPrototypeOf(obj) !== Array.prototype) return NON_PLAIN;
			const items = new Array<PlainDataValue>(obj.length);
			let indexCount = 0;
			for (const key of Reflect.ownKeys(obj)) {
				if (typeof key !== "string") return NON_PLAIN;
				if (key === "length") {
					const lenDesc = Object.getOwnPropertyDescriptor(obj, "length");
					if (!lenDesc || !("value" in lenDesc)) return NON_PLAIN;
					continue;
				}
				if (!CANONICAL_ARRAY_INDEX_RE.test(key)) return NON_PLAIN;
				const index = Number(key);
				if (index >= obj.length) return NON_PLAIN;
				const snapped = snapshotOwnDataProperty(obj, key, seen, depth, budget);
				if (snapped === NON_PLAIN) return NON_PLAIN;
				items[index] = snapped;
				indexCount += 1;
			}
			if (indexCount !== obj.length) return NON_PLAIN;
			return { kind: "array", items };
		}

		const proto = Object.getPrototypeOf(obj);
		if (proto !== Object.prototype && proto !== null) return NON_PLAIN;
		const entries = new Map<string, PlainDataValue>();
		for (const key of Reflect.ownKeys(obj)) {
			if (typeof key !== "string") return NON_PLAIN;
			const snapped = snapshotOwnDataProperty(obj, key, seen, depth, budget);
			if (snapped === NON_PLAIN) return NON_PLAIN;
			entries.set(key, snapped);
		}
		return { kind: "object", entries };
	} finally {
		seen.delete(obj);
	}
}

export function isPlainContainer(value: PlainDataValue): value is PlainArraySnapshot | PlainObjectSnapshot {
	return typeof value === "object" && value !== null;
}

export function samePlainData(a: PlainDataSnapshot, b: PlainDataSnapshot): boolean {
	if (a === NON_PLAIN || b === NON_PLAIN) return false;
	if (!isPlainContainer(a) || !isPlainContainer(b)) {
		return !isPlainContainer(a) && !isPlainContainer(b) && Object.is(a, b);
	}
	if (a.kind !== b.kind) return false;
	if (a.kind === "array" && b.kind === "array") {
		if (a.items.length !== b.items.length) return false;
		for (let i = 0; i < a.items.length; i++) {
			if (!samePlainData(a.items[i], b.items[i])) return false;
		}
		return true;
	}
	if (a.kind === "object" && b.kind === "object") {
		if (a.entries.size !== b.entries.size) return false;
		for (const [key, val] of a.entries) {
			if (!b.entries.has(key)) return false;
			if (!samePlainData(val, b.entries.get(key))) return false;
		}
		return true;
	}
	return false;
}

function defineMaterializedProperty(target: object, key: string, value: PlainDataValue): void {
	Object.defineProperty(target, key, {
		value: materializePlainData(value),
		writable: true,
		enumerable: true,
		configurable: true,
	});
}

export function materializePlainData(value: PlainDataValue): unknown {
	if (!isPlainContainer(value)) return value;
	if (value.kind === "array") {
		return value.items.map((item) => materializePlainData(item));
	}
	const obj: Record<string, unknown> = {};
	for (const [key, entryVal] of value.entries) {
		defineMaterializedProperty(obj, key, entryVal);
	}
	return obj;
}

export function replacePlainRecordInPlace(target: unknown, snapshot: PlainObjectSnapshot): boolean {
	if (types.isProxy(target) || !isPlainRecord(target) || !Object.isExtensible(target)) return false;
	const ownKeys = Reflect.ownKeys(target);
	for (const key of ownKeys) {
		if (typeof key !== "string") return false;
		const desc = Object.getOwnPropertyDescriptor(target, key);
		if (!desc?.configurable) return false;
	}
	for (const key of ownKeys) {
		if (typeof key === "string" && !snapshot.entries.has(key)) {
			Reflect.deleteProperty(target, key);
		}
	}
	for (const [key, val] of snapshot.entries) {
		defineMaterializedProperty(target, key, val);
	}
	return true;
}
