import { mkdirSync, mkdtempSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type LoggedMachineMessage,
	MachineChatLog,
	machineMessageReplyId,
} from "../src/core/remote/machine-chat-log.ts";

vi.mock("node:fs", async (load) => {
	const fs = await load<typeof import("node:fs")>();
	return { ...fs, readSync: vi.fn(fs.readSync) };
});

let root: string;
let file: string;
let log: MachineChatLog;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-machine-chat-"));
	const directory = join(root, "remote", "chats");
	mkdirSync(directory, { recursive: true });
	file = join(directory, "edge.jsonl");
	log = new MachineChatLog(root);
	vi.mocked(readSync).mockClear();
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function entry(index: number, text = `reply ${index}`): LoggedMachineMessage {
	return { at: index, from: index % 2 ? "hub" : "machine", text, id: `job-${index}`, recordId: `record-${index}` };
}

function encoded(messages: LoggedMachineMessage[]): string {
	return messages.map((message) => `${JSON.stringify(message)}\n`).join("");
}

it("keeps the last 200 valid messages beyond the receive byte limit without changing stored history", () => {
	const messages = Array.from({ length: 215 }, (_, index) => entry(index, `${index}: ${"x".repeat(8_000)}`));
	const content = messages.map((message) => `${JSON.stringify(message)}\ninvalid\n{}\n`).join("");
	writeFileSync(file, content);
	expect(log.read("edge")).toEqual(messages.slice(-200));
	const recent = log.readRecent("edge");
	expect(recent.length).toBeGreaterThan(0);
	expect(recent.length).toBeLessThan(200);
	expect(recent).toEqual(messages.slice(-recent.length));
	expect(readFileSync(file, "utf8")).toBe(content);
});

it("stops reading older history once the newest 200 valid messages are found", () => {
	const prefix = `${"unrelated old record".repeat(100_000)}\n`;
	const messages = Array.from({ length: 200 }, (_, index) => entry(index));
	writeFileSync(file, prefix + encoded(messages));
	expect(log.read("edge")).toEqual(messages);
	const reads: unknown[][] = vi.mocked(readSync).mock.calls;
	expect(reads).toHaveLength(1);
	expect(reads[0]![3]).toBeLessThanOrEqual(64 * 1024);
	expect(reads[0]![4]).toBeGreaterThan(prefix.length - 64 * 1024);
});

it("reconstructs UTF-8 and escaped JSON across chunks and skips large invalid records", () => {
	const messages = [entry(1, '🦜\n\\"'.repeat(20_000)), entry(2, "ç終".repeat(30_000)), entry(3)];
	writeFileSync(file, `${JSON.stringify(messages[0])}\n${"invalid".repeat(30_000)}\n${encoded(messages.slice(1))}`);
	expect(log.read("edge")).toEqual(messages);
	expect(log.readRecent("edge")).toEqual(messages);
});

it("preserves legacy final JSON for display while receiving only newline-committed messages", () => {
	const first = entry(1);
	const pending = entry(2);
	writeFileSync(file, encoded([first]) + JSON.stringify(pending));
	expect(log.read("edge")).toEqual([first, pending]);
	expect(log.readRecent("edge")).toEqual([first]);
	expect(() => log.latestMachineReply("edge")).toThrow(/incomplete record/);
});

it("keeps append identities and newest-reply validation independent of permissive transcript recovery", () => {
	expect(log.read("edge")).toEqual([]);
	expect(log.readRecent("edge")).toEqual([]);
	const reply = entry(2);
	log.append("edge", reply);
	expect(log.read("edge")).toEqual([reply]);
	expect(log.readRecent("edge")).toEqual([reply]);
	expect(machineMessageReplyId(log.latestMachineReply("edge")!)).toBe("remote:record-2");
	writeFileSync(file, `${encoded([reply])}invalid\n`);
	expect(log.read("edge")).toEqual([reply]);
	expect(log.readRecent("edge")).toEqual([reply]);
	expect(() => log.latestMachineReply("edge")).toThrow(/invalid newer record/);
});
