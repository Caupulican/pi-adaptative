/** Shared canonical module relocated into its owning architectural layer. */

import { sha256Hex } from "./utils/sha256.ts";
import { strictCanonicalJson } from "./utils/strict-canonical-json.ts";

export { strictCanonicalJson, withoutUndefinedMembers } from "./utils/strict-canonical-json.ts";

/**
 * Lenient canonical JSON for display and stored text. It drops undefined members and reads a non-plain value (a Map, a
 * class instance) as its enumerable fields, so two different values can share its text. Identity keys use
 * strictCanonicalDigest.
 */
export function canonicalJson(value: unknown): string {
	if (value === undefined || value === null || typeof value !== "object") {
		return JSON.stringify(value === undefined ? null : value);
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	}
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj)
		.filter((key) => obj[key] !== undefined)
		.sort();
	const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`);
	return `{${entries.join(",")}}`;
}

/**
 * The lenient digest of canonicalJson. Runner reuse and the supervision progress heuristic use it to compare
 * inputs across object key order and omitted fields. Decision states and durable identities use strictCanonicalDigest.
 */
export function canonicalDigest(value: unknown): string {
	return sha256Hex(canonicalJson(value ?? null));
}

/** SHA-256 of the strict canonical JSON: the digest of an identity value made only of JSON data. */
export function strictCanonicalDigest(value: unknown): string {
	return sha256Hex(strictCanonicalJson(value));
}
