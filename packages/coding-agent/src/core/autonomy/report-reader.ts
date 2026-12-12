/** Reads bounded report data for worker claims and their evidence without invoking accessors. */

import { isPlainRecord } from "../util/value-guards.ts";

export function createReportReader(invalid: (message: string) => never) {
	function ownDataRecord(value: unknown, label: string): Record<string, unknown> {
		if (!isPlainRecord(value)) invalid(`${label} must be a plain object.`);
		const descriptors = Object.getOwnPropertyDescriptors(value);
		const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
		for (const [key, descriptor] of Object.entries(descriptors)) {
			if (!("value" in descriptor)) invalid(`${label}.${key} must not be an accessor.`);
			record[key] = descriptor.value;
		}
		return record;
	}

	function requiredBoundedString(value: unknown, label: string, maximumChars: number): string {
		if (typeof value !== "string" || value.length === 0) invalid(`${label} must be a non-empty string.`);
		if (value.length > maximumChars) invalid(`${label} exceeds ${maximumChars} characters.`);
		return value;
	}

	function optionalBoundedString(value: unknown, label: string, maximumChars: number): string | undefined {
		if (value === undefined) return undefined;
		return requiredBoundedString(value, label, maximumChars);
	}

	function boundedArray<T>(
		value: unknown,
		label: string,
		maximumItems: number,
		read: (entry: unknown, at: string) => T,
	): T[] {
		if (!Array.isArray(value)) invalid(`${label} must be an array.`);
		if (value.length > maximumItems) invalid(`${label} exceeds ${maximumItems} entries.`);
		const copied: T[] = [];
		for (let index = 0; index < value.length; index++) {
			const at = `${label}[${index}]`;
			const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
			if (!descriptor || !("value" in descriptor)) invalid(`${at} must be a data value.`);
			copied.push(read(descriptor.value, at));
		}
		return copied;
	}

	function stringArray(value: unknown, label: string, maximumItems: number, maximumChars: number): string[] {
		return boundedArray(value, label, maximumItems, (entry, at) => requiredBoundedString(entry, at, maximumChars));
	}

	function recordArray<T>(
		value: unknown,
		label: string,
		maximumItems: number,
		read: (entry: Record<string, unknown>, at: string) => T,
	): T[] {
		return boundedArray(value, label, maximumItems, (entry, at) => read(ownDataRecord(entry, at), at));
	}

	return { ownDataRecord, requiredBoundedString, optionalBoundedString, boundedArray, stringArray, recordArray };
}
