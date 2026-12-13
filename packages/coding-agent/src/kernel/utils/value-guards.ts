/**
 * Provides type guards for untrusted values: object and plain records, allowed-key checks, string arrays and numeric bounds.
 */

import { isNonNullObject, isRecord as isRecordObject } from "@caupulican/pi-ai/value-guards";
import { MAX_DATE_EPOCH_MS } from "./bounded-value.ts";

/** Names that occur more than once, listed once each in order of their second occurrence. */
export function duplicateStrings(names: readonly string[]): string[] {
	const seen = new Set<string>();
	const found = new Set<string>();
	for (const name of names) {
		if (seen.has(name)) found.add(name);
		else seen.add(name);
	}
	return [...found];
}

/** Accepts non-null object records while excluding arrays; custom prototypes remain valid (owned by pi-ai). */
export { isNonNullObject, isRecordObject };

/** Objects and functions can both carry properties, including then and tool error fields. */
export function hasProperties(value: unknown): value is Record<string, unknown> {
	return isNonNullObject(value) || typeof value === "function";
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return hasProperties(value) && typeof value.then === "function";
}

/** Accepts only ordinary JSON-style records, including null-prototype dictionaries. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (!isRecordObject(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/** Return the field itself, including an empty name. Only undefined means all keys were allowed. */
export function firstUnknownKey(value: object, allowed: readonly string[] | ReadonlySet<string>): string | undefined {
	return Object.keys(value).find((key) => !("has" in allowed ? allowed.has(key) : allowed.includes(key)));
}

/** Fail closed when an untrusted record contains a field outside its typed contract. */
export function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
	return firstUnknownKey(record, allowed) === undefined;
}

/** Narrow untrusted text against the same vocabulary that defines its type. */
export function isOneOf<const T extends string>(values: readonly T[], value: unknown): value is T {
	const choices: readonly string[] = values;
	return typeof value === "string" && choices.includes(value);
}

/** An array whose every entry is a string. */
export function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

/** Canonical wire and disk spelling of sha256Hex. */
export const SHA256_HEX = /^[a-f0-9]{64}$/;

export function isSha256Hex(value: unknown): value is string {
	return typeof value === "string" && SHA256_HEX.test(value);
}

/** A JSON number that can safely serve as a zero-based count, id or ordinal. */
export function isNonNegativeSafeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isPositiveSafeInteger(value: unknown): value is number {
	return isNonNegativeSafeInteger(value) && value > 0;
}

export function isNonNegativeFinite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Durable timestamps for work scheduled on or after the Unix epoch. */
export function isEpochMillis(value: unknown): value is number {
	return isNonNegativeSafeInteger(value) && value <= MAX_DATE_EPOCH_MS;
}

/** Exact Date.toISOString output, including signed six-digit years. Callers own narrower time windows. */
export function isCanonicalIsoTimestamp(value: unknown): value is string {
	if (typeof value !== "string" || (value.length !== 24 && value.length !== 27)) return false;
	const milliseconds = Date.parse(value);
	return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}
