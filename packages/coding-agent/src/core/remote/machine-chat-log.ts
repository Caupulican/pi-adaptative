/**
 * One joined machine's chat as the hub keeps it on disk: the words sent to it and the words it answered, each with the
 * link message id (an answer carries the id of the message it answers). It owns the file format only; who is told of an
 * answer is the placer lane's business (`job-client.ts`), not the log's.
 */

import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readSync } from "node:fs";
import { join } from "node:path";
import {
	BoundedReadError,
	FileSnapshotChangedError,
	readFileTailSync,
	withStableFileDescriptorSync,
} from "../../kernel/storage/bounded-file.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import { MAX_MESSAGE_CHARS } from "./protocol.ts";

const MAX_LOGGED = 200;
const MAX_RECENT_BYTES = 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

export interface LoggedMachineMessage {
	readonly at: number;
	readonly from: "hub" | "machine";
	readonly text: string;
	readonly id?: string;
	readonly recordId?: string;
}

/** Stable reply identity for a logged remote chat entry so previews and rendered rows match by record ID. */
export function machineMessageReplyId(entry: LoggedMachineMessage): string {
	if (entry.recordId) return `remote:${entry.recordId}`;
	return `remote:hash:${sha256Json([entry.at, entry.id ?? "", entry.text])}`;
}

function parseMessage(line: string): LoggedMachineMessage | undefined {
	try {
		const value: unknown = JSON.parse(line);
		if (
			!isPlainRecord(value) ||
			typeof value.at !== "number" ||
			(value.from !== "hub" && value.from !== "machine") ||
			typeof value.text !== "string"
		)
			return undefined;
		return {
			at: value.at,
			from: value.from,
			text: value.text,
			...(typeof value.id === "string" ? { id: value.id } : {}),
			...(typeof value.recordId === "string" ? { recordId: value.recordId } : {}),
		};
	} catch {
		return undefined;
	}
}

/** Scan backward until the requested messages are found, retaining only one candidate record at a time. */
function recentMessages(path: string, maxBytes?: number): LoggedMachineMessage[] {
	if (!existsSync(path)) return [];
	return withStableFileDescriptorSync(path, "Machine chat log", (fileDescriptor, before) => {
		if (!Number.isSafeInteger(before.size) || before.size < 0)
			throw new BoundedReadError("Machine chat log has an invalid size.", "limit");
		const firstByte = maxBytes === undefined ? 0 : Math.max(0, before.size - maxBytes);
		const recent: LoggedMachineMessage[] = [];
		let position = before.size;
		let lineEnd = position;
		// Receive deduplication admits only newline-committed records. Display also accepts
		// a valid legacy final JSON value without a newline, as the original reader did.
		let skipLine = maxBytes !== undefined;
		function readAt(buffer: Buffer, offset: number): void {
			for (let read = 0; read < buffer.length; ) {
				const count = readSync(
					fileDescriptor,
					buffer,
					read,
					Math.min(READ_CHUNK_BYTES, buffer.length - read),
					offset + read,
				);
				if (!count) throw new FileSnapshotChangedError("Machine chat log ended while it was being read.");
				read += count;
			}
		}
		function admitLine(start: number, chunk: Buffer): void {
			if (skipLine) {
				skipLine = false;
				return;
			}
			if (start === lineEnd) return;
			let content: Buffer;
			if (lineEnd <= position + chunk.length) content = chunk.subarray(start - position, lineEnd - position);
			else {
				// A legacy record can exceed one chunk. Its allocation is proportional to
				// that record, while older history remains on disk.
				content = Buffer.allocUnsafe(lineEnd - start);
				readAt(content, start);
			}
			const entry = parseMessage(content.toString("utf8"));
			if (entry) recent.push(entry);
		}
		while (position > firstByte && recent.length < MAX_LOGGED) {
			const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, position - firstByte));
			position -= chunk.length;
			readAt(chunk, position);
			for (let index = chunk.length - 1; index >= 0; index--) {
				if (chunk[index] !== 10) continue;
				admitLine(position + index + 1, chunk);
				lineEnd = position + index;
				if (recent.length === MAX_LOGGED) return recent.reverse();
			}
			if (position === 0) admitLine(0, chunk);
		}
		return recent.reverse();
	});
}

export class MachineChatLog {
	private readonly dir: string;

	constructor(agentDir: string) {
		this.dir = join(agentDir, "remote", "chats");
	}

	append(machine: string, entry: LoggedMachineMessage): void {
		mkdirSync(this.dir, { recursive: true });
		const stored = entry.recordId ? entry : { ...entry, recordId: randomUUID() };
		appendFileSync(this.path(machine), `${JSON.stringify(stored)}\n`, { mode: 0o600 });
	}

	read(machine: string): LoggedMachineMessage[] {
		return recentMessages(this.path(machine));
	}

	/** Complete recent records for the hot receive path, bounded by both bytes and row count. */
	readRecent(machine: string): LoggedMachineMessage[] {
		return recentMessages(this.path(machine), MAX_RECENT_BYTES);
	}

	/** A stable, bounded suffix; an incomplete or invalid newer record cannot project an older answer. */
	latestMachineReply(machine: string): LoggedMachineMessage | undefined {
		const path = this.path(machine);
		if (!existsSync(path)) return undefined;
		const { content, truncated } = readFileTailSync(path, MAX_MESSAGE_CHARS * 6 + 4096, "Machine chat log");
		if (content.length === 0) return undefined;
		if (content[content.length - 1] !== 10) throw new Error("Machine chat log ends with an incomplete record.");
		let start = 0;
		if (truncated) {
			const newline = content.indexOf(10);
			if (newline < 0) throw new Error("Machine chat log has no complete bounded record.");
			start = newline + 1;
		}
		const lines = content
			.subarray(start, content.length - 1)
			.toString("utf8")
			.split("\n");
		for (let i = lines.length - 1; i >= 0; i--) {
			const message = parseMessage(lines[i]);
			if (!message) throw new Error("Machine chat log contains an invalid newer record.");
			if (message.from === "machine") return message;
		}
		if (truncated) throw new Error("Machine chat log's latest reply is outside the bounded tail.");
		return undefined;
	}

	private path(machine: string): string {
		return join(this.dir, `${machine}.jsonl`);
	}
}
