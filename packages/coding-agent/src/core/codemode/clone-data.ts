/** Copies confined data while projecting annotated strings back to their scalar value. */
import { assertAllowedPropertyKey, createNullObject, isVMClosure, isVMHostFn } from "./builtins-methods.ts";
import { CodeModeLimitError, CodeModeRuntimeError, MAX_ALLOCATIONS } from "./limits.ts";
import { safeRegExp } from "./native-bounds.ts";
import { scriptScalar } from "./tool-result-value.ts";

export function clonePlainData(input: unknown, charge: (count: number) => void): unknown {
	const seen = new WeakMap<object, unknown>();
	const clone = (input: unknown, depth: number): unknown => {
		if (depth > 128) throw new CodeModeLimitError("Data clone depth exceeded");
		charge(1);
		const value = scriptScalar(input);
		if (typeof value === "function" || typeof value === "symbol" || isVMClosure(value) || isVMHostFn(value))
			throw new CodeModeRuntimeError("Functions and symbols cannot be cloned as tool data");
		if (value === null || typeof value !== "object") return value;
		if (seen.has(value)) return seen.get(value);
		if (value instanceof Date) return new Date(value.getTime());
		if (value instanceof RegExp) return safeRegExp(value.source, value.flags);
		if (value instanceof Map) {
			const out = new Map<unknown, unknown>();
			seen.set(value, out);
			for (const [key, item] of value) out.set(clone(key, depth + 1), clone(item, depth + 1));
			return out;
		}
		if (value instanceof Set) {
			const out = new Set<unknown>();
			seen.set(value, out);
			for (const item of value) out.add(clone(item, depth + 1));
			return out;
		}
		const out = Array.isArray(value) ? new Array<unknown>(value.length) : createNullObject();
		if (Array.isArray(value)) charge(value.length);
		seen.set(value, out);
		for (const key of Object.keys(value)) {
			assertAllowedPropertyKey(key);
			const field = Object.getOwnPropertyDescriptor(value, key);
			if (!field || !("value" in field)) throw new CodeModeRuntimeError("Data cannot contain accessors");
			(out as Record<string, unknown>)[key] = clone(field.value, depth + 1);
		}
		return out;
	};
	return clone(input, 0);
}

export function projectToolArgumentScalars(input: Record<string, unknown>): Record<string, unknown> {
	let remaining = MAX_ALLOCATIONS;
	return clonePlainData(input, (count) => {
		remaining -= count;
		if (remaining < 0) throw new CodeModeLimitError("Tool argument graph exceeds its allocation limit");
	}) as Record<string, unknown>;
}
