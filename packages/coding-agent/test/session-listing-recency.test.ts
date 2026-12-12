import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import type { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	countSessionFiles,
	findMostRecentSession,
	listAllSessionFiles,
	listSessionsFromDir,
	newestSessionFileIn,
	SessionFileLinkError,
} from "../src/kernel/session/session-listing.ts";

type OpenInterceptor = (filePath: Parameters<typeof open>[0], handle: Awaited<ReturnType<typeof open>>) => void;

let openInterceptor: OpenInterceptor | undefined;

vi.mock(import("node:fs/promises"), async (importOriginal) => {
	const actual = await importOriginal();
	return {
		...actual,
		open: vi.fn(async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			openInterceptor?.(args[0], handle);
			return handle;
		}),
	};
});

afterEach(() => {
	openInterceptor = undefined;
});

function wrapHandleRead(handle: Awaited<ReturnType<typeof open>>, onRead: () => Promise<void> | void): void {
	const originalRead = handle.read.bind(handle);
	handle.read = (async (...args: unknown[]) => {
		const result = await Reflect.apply(originalRead, handle, args);
		await onRead();
		return result;
	}) as unknown as typeof handle.read;
}

function buildSessionJsonl(id: string, cwd: string, options?: { name?: string; userText?: string }): string {
	const lines = [
		JSON.stringify({
			type: "session",
			version: 3,
			id,
			cwd,
			timestamp: new Date(0).toISOString(),
		}),
	];
	if (options?.name !== undefined) {
		lines.push(
			JSON.stringify({
				type: "session_info",
				id: `info-${id}`,
				parentId: null,
				timestamp: new Date(1).toISOString(),
				name: options.name,
			}),
		);
	}
	if (options?.userText !== undefined) {
		lines.push(
			JSON.stringify({
				type: "message",
				id: `msg-${id}`,
				parentId: null,
				timestamp: new Date(2).toISOString(),
				message: { role: "user", content: [{ type: "text", text: options.userText }], timestamp: 2 },
			}),
		);
	}
	return `${lines.join("\n")}\n`;
}

it("checks newer headers first while preserving cwd and exclusion filters", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-resume-recency-"));
	try {
		const write = (id: string, seconds: number, cwd = dir) => {
			const path = join(dir, `${id}.jsonl`);
			writeFileSync(path, `${JSON.stringify({ type: "session", id, cwd, timestamp: new Date(0).toISOString() })}\n`);
			utimesSync(path, seconds, seconds);
			return path;
		};
		write("older", 100);
		const wanted = write("eligible", 200);
		write("skip", 300);
		write("foreign", 400, join(dir, "other"));
		write("auto-learn-fixture", 500);
		const damaged = join(dir, "damaged.jsonl");
		writeFileSync(damaged, "incomplete\n");
		utimesSync(damaged, 600, 600);
		expect(findMostRecentSession(dir, dir, (id) => id === "skip")).toBe(wanted);
		expect(newestSessionFileIn(dir, (id) => id === "skip" || id === "foreign", "refuse")?.path).toBe(wanted);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it.skipIf(process.platform === "win32")("only discovers a symlink when the read-only caller opts in", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-resume-link-"));
	try {
		const target = join(dir, "target");
		const alias = join(dir, "alias.jsonl");
		writeFileSync(target, `${JSON.stringify({ type: "session", id: "fixture", cwd: dir })}\n`);
		symlinkSync(target, alias);
		expect(findMostRecentSession(dir)).toBeNull();
		expect(() => newestSessionFileIn(dir, undefined, "refuse")).toThrow(SessionFileLinkError);
		expect(newestSessionFileIn(dir, undefined, "follow")?.path).toBe(alias);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it.skipIf(process.platform === "win32")(
	"lists only regular session files and skips symlinks and FIFOs without blocking",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-list-regular-"));
		try {
			const regular = join(dir, "regular.jsonl");
			writeFileSync(
				regular,
				`${[
					JSON.stringify({
						type: "session",
						version: 3,
						id: "regular",
						cwd: dir,
						timestamp: new Date(0).toISOString(),
					}),
					JSON.stringify({
						type: "message",
						id: "m1",
						parentId: null,
						timestamp: new Date(1).toISOString(),
						message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 },
					}),
				].join("\n")}\n`,
			);

			const target = join(dir, "outside-target.txt");
			writeFileSync(
				target,
				`${JSON.stringify({ type: "session", version: 3, id: "linked", cwd: dir, timestamp: new Date(0).toISOString() })}\n`,
			);
			symlinkSync(target, join(dir, "alias.jsonl"));
			execFileSync("mkfifo", [join(dir, "blocking-pipe.jsonl")]);

			const listed = await listSessionsFromDir(dir);
			expect(listed.map((session) => session.id)).toEqual(["regular"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

it("counts valid long toolResult entries after search text fills while ignoring malformed lines", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-list-malformed-"));
	try {
		const header = JSON.stringify({
			type: "session",
			version: 3,
			id: "sess-valid",
			cwd: dir,
			timestamp: new Date(0).toISOString(),
		});
		const bigUser = JSON.stringify({
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: new Date(1).toISOString(),
			message: { role: "user", content: [{ type: "text", text: "a".repeat(21_000) }], timestamp: 1 },
		});
		const assistant = JSON.stringify({
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: new Date(2).toISOString(),
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 2,
			},
		});
		const validToolResult = JSON.stringify({
			type: "message",
			id: "t1",
			parentId: "a1",
			timestamp: new Date(3).toISOString(),
			message: {
				role: "toolResult",
				toolCallId: "c1",
				toolName: "read",
				content: [{ type: "text", text: "x".repeat(800) }],
				isError: false,
				timestamp: 3,
			},
		});
		const tornToolResult = `{"type":"message","id":"torn","parentId":"a1","message":{"role":"toolResult","content":[{"text":"${"x".repeat(800)}`;

		writeFileSync(join(dir, "valid.jsonl"), `${[header, bigUser, assistant, validToolResult].join("\n")}\n`);
		writeFileSync(
			join(dir, "torn.jsonl"),
			`${[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "sess-torn",
					cwd: dir,
					timestamp: new Date(0).toISOString(),
				}),
				bigUser,
				assistant,
				tornToolResult,
			].join("\n")}\n`,
		);

		const listed = await listSessionsFromDir(dir);
		const byId = new Map(listed.map((info) => [info.id, info]));
		expect(byId.get("sess-valid")?.messageCount).toBe(3);
		expect(byId.get("sess-torn")?.messageCount).toBe(2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("invalidates cached session info on same-size preserved-mtime edits when ctime changes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-list-ctime-"));
	try {
		const file = join(dir, "session.jsonl");
		const preservedSeconds = 100;
		writeFileSync(file, buildSessionJsonl("sess-ctime", dir, { name: "AlphaName", userText: "hello world" }));
		utimesSync(file, preservedSeconds, preservedSeconds);
		const before = statSync(file);

		const initial = await listSessionsFromDir(dir);
		expect(initial[0]?.name).toBe("AlphaName");

		let readCalls = 0;
		openInterceptor = (targetPath, handle) => {
			if (String(targetPath) === file) {
				wrapHandleRead(handle, () => {
					readCalls++;
				});
			}
		};

		const warm = await listSessionsFromDir(dir);
		expect(warm[0]?.name).toBe("AlphaName");
		expect(readCalls).toBe(0);

		await new Promise((resolve) => setTimeout(resolve, 20));
		writeFileSync(file, buildSessionJsonl("sess-ctime", dir, { name: "BravoName", userText: "hello world" }));
		utimesSync(file, preservedSeconds, preservedSeconds);
		const after = statSync(file);
		expect(after.ino).toBe(before.ino);
		expect(after.size).toBe(before.size);
		expect(after.mtimeMs).toBe(before.mtimeMs);
		expect(after.ctimeMs).not.toBe(before.ctimeMs);

		const refreshed = await listSessionsFromDir(dir);
		expect(readCalls).toBe(1);
		expect(refreshed[0]?.name).toBe("BravoName");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("retries concurrent mid-read updates and skips caching unstable reads", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-list-concurrent-"));
	try {
		const preservedSeconds = 100;
		const singleRetryFile = join(dir, "retry.jsonl");
		writeFileSync(singleRetryFile, buildSessionJsonl("sess-retry", dir, { name: "BeforeEdit", userText: "initial" }));
		utimesSync(singleRetryFile, preservedSeconds, preservedSeconds);

		let mutatedOnce = false;
		let retryReadCalls = 0;
		openInterceptor = (targetPath, handle) => {
			if (String(targetPath) === singleRetryFile) {
				wrapHandleRead(handle, () => {
					retryReadCalls++;
					if (!mutatedOnce) {
						mutatedOnce = true;
						writeFileSync(
							singleRetryFile,
							buildSessionJsonl("sess-retry", dir, { name: "AfterEdit", userText: "updated text" }),
						);
						utimesSync(singleRetryFile, preservedSeconds, preservedSeconds);
					}
				});
			}
		};

		const retried = await listSessionsFromDir(dir);
		expect(retried[0]?.name).toBe("AfterEdit");
		expect(retryReadCalls).toBe(2);

		retryReadCalls = 0;
		const cachedAfterRetry = await listSessionsFromDir(dir);
		expect(cachedAfterRetry[0]?.name).toBe("AfterEdit");
		expect(retryReadCalls).toBe(0);

		const unstableDir = mkdtempSync(join(tmpdir(), "pi-list-unstable-"));
		try {
			const unstableFile = join(unstableDir, "unstable.jsonl");
			writeFileSync(
				unstableFile,
				buildSessionJsonl("sess-unstable", unstableDir, { name: "NameV0", userText: "u" }),
			);
			utimesSync(unstableFile, preservedSeconds, preservedSeconds);

			let mutationVersion = 0;
			let unstableReadCalls = 0;
			openInterceptor = (targetPath, handle) => {
				if (String(targetPath) === unstableFile) {
					wrapHandleRead(handle, () => {
						unstableReadCalls++;
						if (mutationVersion < 3) {
							mutationVersion++;
							writeFileSync(
								unstableFile,
								buildSessionJsonl("sess-unstable", unstableDir, {
									name: `NameV${mutationVersion}`,
									userText: "u".repeat(mutationVersion + 1),
								}),
							);
							utimesSync(unstableFile, preservedSeconds, preservedSeconds);
						}
					});
				}
			};

			const unstablePass = await listSessionsFromDir(unstableDir);
			expect(unstablePass[0]?.id).toBe("sess-unstable");
			expect(unstableReadCalls).toBe(3);

			unstableReadCalls = 0;
			const settledPass = await listSessionsFromDir(unstableDir);
			expect(unstableReadCalls).toBe(1);
			expect(settledPass[0]?.name).toBe("NameV3");

			unstableReadCalls = 0;
			const warmSettledPass = await listSessionsFromDir(unstableDir);
			expect(unstableReadCalls).toBe(0);
			expect(warmSettledPass[0]?.name).toBe("NameV3");
		} finally {
			rmSync(unstableDir, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("bounds firstMessage previews and evicts oldest cache entries under the retained-byte ceiling", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-list-budget-"));
	try {
		const preservedSeconds = 100;
		const previewDir = join(root, "preview");
		const oldestDir = join(root, "oldest");
		const fillerDir = join(root, "filler");
		const newestDir = join(root, "newest");
		mkdirSync(previewDir);
		mkdirSync(oldestDir);
		mkdirSync(fillerDir);
		mkdirSync(newestDir);

		writeFileSync(
			join(previewDir, "short.jsonl"),
			buildSessionJsonl("sess-short", previewDir, { userText: "hello" }),
		);
		writeFileSync(
			join(previewDir, "huge.jsonl"),
			buildSessionJsonl("sess-huge", previewDir, { userText: "P".repeat(250_000) }),
		);
		const previewListed = await listSessionsFromDir(previewDir);
		const previewById = new Map(previewListed.map((info) => [info.id, info]));
		expect(previewById.get("sess-short")?.firstMessage).toBe("hello");
		const hugeFirstMessage = previewById.get("sess-huge")?.firstMessage ?? "";
		expect(hugeFirstMessage.length).toBeLessThanOrEqual(2048);
		expect(hugeFirstMessage.startsWith("PPPP")).toBe(true);
		expect(previewById.get("sess-huge")?.allMessagesText.length).toBeLessThanOrEqual(20_000);

		const oldestFile = join(oldestDir, "oldest.jsonl");
		writeFileSync(oldestFile, buildSessionJsonl("sess-oldest", oldestDir, { userText: "O".repeat(20_000) }));
		utimesSync(oldestFile, preservedSeconds, preservedSeconds);
		await listSessionsFromDir(oldestDir);

		for (let i = 0; i < 120; i++) {
			const fillerFile = join(fillerDir, `filler-${i}.jsonl`);
			writeFileSync(fillerFile, buildSessionJsonl(`sess-filler-${i}`, fillerDir, { userText: "F".repeat(20_000) }));
			utimesSync(fillerFile, preservedSeconds, preservedSeconds);
		}
		await listSessionsFromDir(fillerDir);

		const newestFile = join(newestDir, "newest.jsonl");
		writeFileSync(newestFile, buildSessionJsonl("sess-newest", newestDir, { userText: "N".repeat(20_000) }));
		utimesSync(newestFile, preservedSeconds, preservedSeconds);
		await listSessionsFromDir(newestDir);

		let oldestReads = 0;
		let newestReads = 0;
		openInterceptor = (targetPath, handle) => {
			if (String(targetPath) === oldestFile) {
				wrapHandleRead(handle, () => {
					oldestReads++;
				});
			} else if (String(targetPath) === newestFile) {
				wrapHandleRead(handle, () => {
					newestReads++;
				});
			}
		};

		await listSessionsFromDir(newestDir);
		expect(newestReads).toBe(0);

		await listSessionsFromDir(oldestDir);
		expect(oldestReads).toBe(1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("excludes directories named *.jsonl from session file counts and progress totals", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-list-dir-jsonl-"));
	try {
		const projectDir = join(root, "project");
		mkdirSync(projectDir);
		mkdirSync(join(projectDir, "foo.jsonl"));
		writeFileSync(
			join(projectDir, "regular.jsonl"),
			buildSessionJsonl("sess-regular", projectDir, { userText: "hello" }),
		);

		expect(await countSessionFiles(projectDir)).toBe(1);

		const dirProgress: Array<[number, number]> = [];
		const listed = await listSessionsFromDir(projectDir, (loaded, total) => {
			dirProgress.push([loaded, total]);
		});
		expect(listed.map((info) => info.id)).toEqual(["sess-regular"]);
		expect(dirProgress).toEqual([[1, 1]]);

		const allProgress: Array<[number, number]> = [];
		const listedAll = await listAllSessionFiles(root, (loaded, total) => {
			allProgress.push([loaded, total]);
		});
		expect(listedAll.map((info) => info.id)).toEqual(["sess-regular"]);
		expect(allProgress).toEqual([[1, 1]]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("preserves a split UTF-8 character across CRLF records and a final unterminated message", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-list-utf8-"));
	try {
		const source = buildSessionJsonl("split", dir, { userText: "🌐 first" }).trimEnd().replaceAll("\n", "\r\n");
		const start = source.indexOf("🌐");
		const padding = 64 * 1024 - Buffer.byteLength(source.slice(0, start)) - 1;
		const last = JSON.stringify({
			type: "message",
			id: "last",
			parentId: "msg-split",
			timestamp: new Date(3).toISOString(),
			message: { role: "user", content: [{ type: "text", text: "last" }], timestamp: 3 },
		});
		writeFileSync(join(dir, "split.jsonl"), `${source.replace("\r\n", `\r\n${" ".repeat(padding)}`)}\r\n${last}`);
		const [entry] = await listSessionsFromDir(dir);
		expect(entry).toMatchObject({ messageCount: 2, firstMessage: "🌐 first" });
		expect(entry?.allMessagesText).toContain("last");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
