import path from "node:path";
import {
	MAX_ORCHESTRATION_COLLECTION_LENGTH,
	MAX_ORCHESTRATION_IDENTIFIER_LENGTH,
	MAX_WORKER_AUTHORITY_PATH_LENGTH,
} from "./contracts.ts";

export interface BoundedStringArrayOptions {
	maxEntries?: number;
	maxLength?: number;
	trim?: boolean;
	invalidMessage: string;
	duplicateMessage: string;
	createError(message: string): Error;
}

/** Mandatory parser for unique string collections crossing the orchestration trust boundary. */
export function parseBoundedStringArray(value: unknown, options: BoundedStringArrayOptions): string[] {
	const maxEntries = options.maxEntries ?? MAX_ORCHESTRATION_COLLECTION_LENGTH;
	const maxLength = options.maxLength ?? MAX_ORCHESTRATION_IDENTIFIER_LENGTH;
	if (!Array.isArray(value) || value.length > maxEntries) throw options.createError(options.invalidMessage);
	const strings: string[] = [];
	for (let i = 0; i < value.length; i++) {
		const entry = value[i];
		if (typeof entry !== "string") throw options.createError(options.invalidMessage);
		const text = options.trim ? entry.trim() : entry;
		if (!text || text.length > maxLength) throw options.createError(options.invalidMessage);
		strings.push(text);
	}
	if (new Set(strings).size !== strings.length) throw options.createError(options.duplicateMessage);
	return strings;
}

/** Stored authority paths can originate on either host platform. */
export function isWorkerAuthorityPath(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length <= MAX_WORKER_AUTHORITY_PATH_LENGTH &&
		!!value.trim() &&
		(path.isAbsolute(value) || path.win32.isAbsolute(value))
	);
}
