import { readSync } from "node:fs";
import { withRegularFileDescriptorSync } from "../storage/bounded-file.ts";
import { isValidSessionId, MAX_SESSION_HEADER_BYTES } from "./session-identity.ts";

const headerDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface SessionHeader {
	type: "session";
	version?: number; // v1 sessions don't have this
	id: string;
	timestamp: string;
	cwd: string;
	parentSession?: string;
}

/**
 * Outcome of reading a session file's first line. `unreadable` carries the I/O error so a caller can
 * tell a file it could not open from a file that is simply not a session (`not_a_header`: empty,
 * longer than the byte bound, malformed JSON, or not a `session` record with a string id).
 */
export type SessionHeaderReadResult =
	| { ok: true; header: SessionHeader }
	| { ok: false; reason: "unreadable"; cause: unknown }
	| { ok: false; reason: "not_a_header" }
	/** A session header whose id is not a valid session id: the file is not adopted, and nothing is derived from the id. */
	| { ok: false; reason: "invalid_session_id"; header: SessionHeader };

/** Read up to `maxBytes` of header plus one byte to distinguish a terminating LF from overflow. */
export function readSessionHeaderResult(
	filePath: string,
	maxBytes: number = MAX_SESSION_HEADER_BYTES,
): SessionHeaderReadResult {
	try {
		return withRegularFileDescriptorSync(filePath, "Session header", (fd) =>
			readSessionHeaderFromDescriptor(fd, maxBytes),
		);
	} catch (cause) {
		return { ok: false, reason: "unreadable", cause };
	}
}

/** Grows a session header read buffer up to `maxBytes + 1` bytes when a short read fills it before LF. */
export function growHeaderBuffer(buffer: Buffer<ArrayBuffer>, length: number, maxBytes: number): Buffer<ArrayBuffer> {
	if (length !== buffer.length) return buffer;
	const full = Buffer.allocUnsafe(maxBytes + 1);
	buffer.copy(full);
	return full;
}

/** Validates and parses raw bytes of a session header line read up to LF (or `maxBytes + 1` bytes). */
export function parseSessionHeaderBytes(buffer: Buffer, length: number, maxBytes: number): SessionHeaderReadResult {
	if (!length || length > maxBytes) return { ok: false, reason: "not_a_header" };
	let header: Record<string, unknown>;
	try {
		header = JSON.parse(headerDecoder.decode(buffer.subarray(0, length))) as Record<string, unknown>;
	} catch {
		return { ok: false, reason: "not_a_header" };
	}
	if (header === null || typeof header !== "object" || header.type !== "session" || typeof header.id !== "string") {
		return { ok: false, reason: "not_a_header" };
	}
	// The header's fields are returned for diagnostics only: its id is not a valid session id, so nothing may use it as a handle.
	if (!isValidSessionId(header.id)) {
		return { ok: false, reason: "invalid_session_id", header: header as unknown as SessionHeader };
	}
	return { ok: true, header: header as unknown as SessionHeader };
}

/** Header identity is validated on the same descriptor as the caller's remaining read. */
export function readSessionHeaderFromDescriptor(fd: number, maxBytes: number): SessionHeaderReadResult {
	// Every append checks identity. Most headers fit in the first read, but a short read is not EOF.
	let buffer = Buffer.allocUnsafe(Math.min(1024, maxBytes + 1));
	let length = 0;
	while (length <= maxBytes) {
		buffer = growHeaderBuffer(buffer, length, maxBytes);
		const count = readSync(fd, buffer, length, buffer.length - length, length);
		if (count === 0) break;
		const lf = buffer.subarray(length, length + count).indexOf(0x0a);
		length += lf < 0 ? count : lf;
		if (lf >= 0) break;
	}
	return parseSessionHeaderBytes(buffer, length, maxBytes);
}
