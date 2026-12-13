import { appendFileSync, existsSync, mkdtempSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	appendOwnerFollowUp,
	appendUnsettledWorkerFollowUps,
	readOwnerFollowUps,
} from "../src/core/system-one/owner-question-routing.ts";
import { sha256Hex } from "../src/kernel/utils/sha256.ts";

vi.mock("node:fs", async (load) => {
	const fs = await load<typeof import("node:fs")>();
	return { ...fs, appendFileSync: vi.fn(fs.appendFileSync), readSync: vi.fn(fs.readSync) };
});

let root: string;
let file: string;
const entry = {
	question: "Which account?",
	reason: "The owner chooses.",
	request: "Complete the task.",
	at: "2026-12-13",
};

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-owner-follow-up-"));
	file = join(root, "follow-ups.md");
	vi.mocked(readSync).mockClear();
	vi.mocked(appendFileSync).mockClear();
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

it("deduplicates an old question beyond the visible history without rewriting the document", () => {
	appendOwnerFollowUp(file, entry);
	const content = readFileSync(file, "utf8") + "unrelated history\n".repeat(30_000);
	writeFileSync(file, content);
	expect(readOwnerFollowUps(file)).toEqual([]);
	expect(appendOwnerFollowUp(file, { ...entry, request: "A later task.", reason: "Changed reason" })).toBe(file);
	expect(readFileSync(file, "utf8")).toBe(content);
});

it("finds a multiline question across read chunks and preserves split UTF-8 characters", () => {
	const question = "ç🦜終\n".repeat(18_000);
	const content = `${"x".repeat(65_521)}**Question:** ${question}\n\n**Why it needs you:** Private choice\n`;
	writeFileSync(file, content);
	appendOwnerFollowUp(file, { ...entry, question });
	expect(readFileSync(file, "utf8")).toBe(content);
	const reads: unknown[][] = vi.mocked(readSync).mock.calls;
	expect(reads.length).toBeGreaterThan(1);
	expect(reads.every((call) => Number(call[3]) <= 64 * 1024)).toBe(true);
});

it("groups by the last complete request marker even across chunks and an incomplete trailing marker", () => {
	const marker = `<!-- request:${sha256Hex(entry.request).slice(0, 16)} -->`;
	const content = `${"x".repeat(65_529)}${marker}\nold note\n<!-- request:0123`;
	writeFileSync(file, content);
	appendOwnerFollowUp(file, entry);
	const result = readFileSync(file, "utf8");
	expect(result).toBe(`${content}\n**Question:** ${entry.question}\n\n**Why it needs you:** ${entry.reason}\n`);
});

it("keeps the existing UTF-8 replacement semantics for owner-edited invalid bytes", () => {
	const content = Buffer.concat([Buffer.from("**Question:** "), Buffer.from([0xff]), Buffer.from("choice\n")]);
	writeFileSync(file, content);
	appendOwnerFollowUp(file, { ...entry, question: "\uFFFDchoice" });
	expect(readFileSync(file)).toEqual(content);
});

it("respects owner edits and detects only the exact question spelling", () => {
	appendOwnerFollowUp(file, entry);
	const content = readFileSync(file, "utf8").replace(entry.question, "Which accounts?");
	writeFileSync(file, content);
	appendOwnerFollowUp(file, entry);
	expect(readOwnerFollowUps(file).map((item) => item.question)).toEqual(["Which accounts?", entry.question]);
	const after = readFileSync(file, "utf8");
	appendOwnerFollowUp(file, entry);
	expect(readFileSync(file, "utf8")).toBe(after);
});

it("appends a new request heading after a different request and leaves existing bytes intact", () => {
	appendOwnerFollowUp(file, entry);
	const original = readFileSync(file, "utf8");
	appendOwnerFollowUp(file, { ...entry, question: "Which region?", request: "A different task.", at: "later" });
	const content = readFileSync(file, "utf8");
	expect(content.startsWith(original)).toBe(true);
	expect(content).toContain("## Request (later)");
	expect(readOwnerFollowUps(file).map((item) => item.question)).toEqual([entry.question, "Which region?"]);
});

it("does not append on a failed history read and releases the file lock for the next attempt", () => {
	appendOwnerFollowUp(file, entry);
	const content = readFileSync(file, "utf8");
	const next = { ...entry, question: "Which region?" };
	vi.mocked(readSync).mockImplementationOnce(() => {
		throw Object.assign(new Error("unavailable history"), { code: "EACCES" });
	});
	expect(() => appendOwnerFollowUp(file, next)).toThrow("unavailable history");
	expect(readFileSync(file, "utf8")).toBe(content);
	appendOwnerFollowUp(file, next);
	expect(readOwnerFollowUps(file).map((item) => item.question)).toEqual([entry.question, next.question]);
});

it("scans a long history once and appends only new worker findings in their original order", () => {
	const oldQuestion = "A worker could not settle: existing choice";
	appendOwnerFollowUp(file, { ...entry, question: oldQuestion });
	const original = readFileSync(file, "utf8") + "unrelated history\n".repeat(30_000);
	writeFileSync(file, original);
	vi.mocked(readSync).mockClear();
	vi.mocked(appendFileSync).mockClear();
	expect(
		appendUnsettledWorkerFollowUps(
			file,
			["existing choice", "first new choice", "first new choice", "last choice"],
			entry.request,
			entry.at,
		),
	).toBe(file);
	expect(vi.mocked(readSync).mock.calls).toHaveLength(Math.ceil(Buffer.byteLength(original) / (64 * 1024)));
	expect(appendFileSync).toHaveBeenCalledTimes(1);
	expect(readFileSync(file, "utf8").startsWith(original)).toBe(true);
	expect(readOwnerFollowUps(file).map((item) => item.question)).toEqual([
		"A worker could not settle: first new choice",
		"A worker could not settle: last choice",
	]);
});

it.each([
	{
		initial: "owner note\n<!-- request:0123",
		request: entry.request,
		items: [
			"first\n<!-- request:0000000000000000 -->",
			"ç🦜終\n**Question:** A worker could not settle: embedded",
			"embedded",
			"last",
		],
	},
	{
		initial: "",
		request: "Quoted context\n**Question:** A worker could not settle: quoted\n",
		items: ["first", "quoted", "first", "last"],
	},
	{
		initial: "owner note\n",
		request: entry.request,
		items: ["invalid \ud800", "invalid \ud800", "last"],
	},
])(
	"preserves sequential append bytes for owner-edited and multiline content ($items)",
	({ initial, request, items }) => {
		const sequential = join(root, "sequential.md");
		writeFileSync(file, initial);
		writeFileSync(sequential, initial);
		for (const item of items)
			appendOwnerFollowUp(sequential, {
				question: `A worker could not settle: ${item}`,
				reason: "Neither System One nor a stronger model could settle it from the work's evidence.",
				request,
				at: entry.at,
			});
		vi.mocked(appendFileSync).mockClear();
		appendUnsettledWorkerFollowUps(file, items, request, entry.at);
		expect(readFileSync(file)).toEqual(readFileSync(sequential));
		expect(appendFileSync).toHaveBeenCalledTimes(1);
	},
);

it("keeps an empty worker batch free of filesystem changes", () => {
	const absent = join(root, "absent", "follow-ups.md");
	expect(appendUnsettledWorkerFollowUps(absent, [], entry.request, entry.at)).toBe(absent);
	expect(existsSync(join(root, "absent"))).toBe(false);
	expect(appendFileSync).not.toHaveBeenCalled();
});

it("preserves every existing byte when a worker batch cannot finish reading the history", () => {
	const original = "owner note\n".repeat(10_000);
	writeFileSync(file, original);
	vi.mocked(readSync).mockImplementationOnce(() => {
		throw Object.assign(new Error("unavailable history"), { code: "EACCES" });
	});
	expect(() => appendUnsettledWorkerFollowUps(file, ["first", "second"], entry.request, entry.at)).toThrow(
		"unavailable history",
	);
	expect(readFileSync(file, "utf8")).toBe(original);
	expect(appendFileSync).not.toHaveBeenCalled();
	appendUnsettledWorkerFollowUps(file, ["first", "second"], entry.request, entry.at);
	expect(readOwnerFollowUps(file).map((item) => item.question)).toEqual([
		"A worker could not settle: first",
		"A worker could not settle: second",
	]);
});
