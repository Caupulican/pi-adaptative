/**
 * The scalar readers the durable orchestration codecs share: a non-empty string, a finite number and a bounded identifier.
 * Each throws a DurableTaskRuntimeError that names its field, so a corrupt record fails where it is read. They sit apart from
 * the record codecs so a small decoder module can read its fields without importing the codecs, which would form a cycle.
 */

import { boundedRedactedDiagnosticText } from "../security/secret-text.ts";
import { isCanonicalIsoTimestamp, isPositiveSafeInteger } from "../util/value-guards.ts";
import { parseBoundedStringArray } from "./bounded-string-array.ts";
import { MAX_ORCHESTRATION_IDENTIFIER_LENGTH } from "./contracts.ts";
import { DurableTaskRuntimeError } from "./task-runtime-state.ts";

export function string(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0) throw new DurableTaskRuntimeError(`${label} is required.`);
	return value;
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
	const text = string(value, label);
	const match = allowed.find((entry) => entry === text);
	if (match === undefined) throw new DurableTaskRuntimeError(`${label} is invalid.`);
	return match;
}

export function number(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new DurableTaskRuntimeError(`${label} is invalid.`);
	return value;
}

export function positiveSafeInteger(value: unknown, label: string): number {
	const count = number(value, label);
	if (!isPositiveSafeInteger(count)) throw new DurableTaskRuntimeError(`${label} must be a positive safe integer.`);
	return count;
}

export function dispatchIdentifier(
	value: unknown,
	label: string,
	maxLength = MAX_ORCHESTRATION_IDENTIFIER_LENGTH,
): string {
	const identifier = string(value, label);
	if (identifier.length > maxLength) {
		throw new DurableTaskRuntimeError(`${label} exceeds its durable size bound.`);
	}
	return identifier;
}

export function dispatchIdentifierArray(value: unknown, label: string): string[] {
	return parseBoundedStringArray(value, {
		invalidMessage: `${label} must be a bounded identifier array.`,
		duplicateMessage: `${label} contains duplicates.`,
		createError: (message) => new DurableTaskRuntimeError(message),
	});
}

export function cancellationDetail(value: unknown, label: string): string {
	const detail = string(value, label);
	if (boundedRedactedDiagnosticText(detail) !== detail)
		throw new DurableTaskRuntimeError(`${label} must be bounded, redacted diagnostic text.`);
	return detail;
}

export function boolean(value: unknown, label: string): boolean {
	if (typeof value !== "boolean") throw new DurableTaskRuntimeError(`${label} is invalid.`);
	return value;
}

export function stringArray(value: unknown, label: string): string[] {
	if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
		throw new DurableTaskRuntimeError(`${label} must be a string array.`);
	}
	return [...value];
}

export function isoDate(value: unknown, label: string): string {
	const date = dispatchIdentifier(value, label);
	if (!isCanonicalIsoTimestamp(date)) {
		throw new DurableTaskRuntimeError(`${label} is invalid.`);
	}
	return date;
}
