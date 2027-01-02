import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { packSearchOutput } from "../src/core/context/tool-output-packer.ts";
import { fffDisplayPath, fffGlobPattern, fffSearchQuery } from "../src/core/tools/fff-search-backend.ts";
import { createFindTool } from "../src/core/tools/find.ts";
import { createGrepTool } from "../src/core/tools/grep.ts";
import { runManagedSearchTool } from "../src/core/tools/managed-search-tool.ts";
import { createReadOperationFactory } from "../src/core/util/read-operation-context.ts";
import { sha256Hex } from "../src/kernel/utils/sha256.ts";

vi.mock(import("../src/core/context/tool-output-packer.ts"), async (load) => {
	const actual = await load();
	return { ...actual, packSearchOutput: vi.fn(actual.packSearchOutput) };
});
vi.mock(import("../src/core/tools/managed-search-tool.ts"), async (load) => ({
	...(await load()),
	runManagedSearchTool: vi.fn(),
}));

afterEach(() => vi.resetAllMocks());

it("shares bare filename expansion between find and grep", () => {
	expect(fffGlobPattern("*.ts")).toBe("**/*.ts");
	expect(fffGlobPattern("src/*.ts")).toBe("src/*.ts");
	expect(fffGlobPattern("**/*.ts")).toBe("**/*.ts");
});

it("uses the same FFF scope for query and display while keeping a file request exact", () => {
	expect(fffSearchQuery("abc", "src")).toBe("src/ abc");
	expect(fffSearchQuery("abc", "src", true, "*.ts")).toBe("src/ **/*.ts abc");
	expect(fffSearchQuery("abc", "src/a.ts", false)).toBe("src/a.ts abc");
	expect(fffDisplayPath("src\\a.ts", "src")).toBe("a.ts");
	expect(fffDisplayPath("src2/a.ts", "src")).toBeUndefined();
	expect(fffDisplayPath("src/a.ts", "src/a.ts", false)).toBe("a.ts");
	expect(fffDisplayPath("src/a.ts/other", "src/a.ts", false)).toBeUndefined();
});

it("cancels grep while its context reader is pending and never publishes a late result", async () => {
	const cwd = process.cwd();
	const path = join(cwd, "source");
	const started = Promise.withResolvers<void>();
	const pending = Promise.withResolvers<string>();
	vi.mocked(runManagedSearchTool).mockImplementationOnce(async (_tool, _args, onLine) => {
		onLine(
			JSON.stringify({ type: "match", data: { path: { text: path }, line_number: 1, lines: { text: "hit\n" } } }),
			vi.fn(),
		);
		return { code: 0, stderr: "" };
	});
	const tool = createGrepTool(cwd, {
		fff: false,
		operations: {
			isDirectory: () => true,
			readFile: () => {
				started.resolve();
				return pending.promise;
			},
		},
	});
	const abort = new AbortController();
	const running = tool.execute("cancel", { pattern: "hit", context: 1 }, abort.signal);
	await started.promise;
	abort.abort();
	await expect(running).rejects.toThrow("Operation aborted");
	pending.resolve("hit\ncontext");
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(packSearchOutput).not.toHaveBeenCalled();
});

it("keeps context indicators and file grouping after collecting grep matches", async () => {
	const cwd = process.cwd();
	const readFile = vi.fn(() => "before\r\nhit\r\nafter");
	vi.mocked(runManagedSearchTool).mockImplementationOnce(async (_tool, _args, onLine) => {
		onLine(JSON.stringify({ type: "match", data: { path: { text: join(cwd, "source") }, line_number: 2 } }), vi.fn());
		return { code: 0, stderr: "" };
	});
	const tool = createGrepTool(cwd, { operations: { isDirectory: () => true, readFile } });
	const result = await tool.execute("context", { pattern: "hit", context: 1 });
	expect(packSearchOutput).toHaveBeenCalledOnce();
	expect(result.content[0]).toMatchObject({ text: "source:\n  1- before\n  2: hit\n  3- after" });
	expect(readFile).toHaveBeenCalledOnce();
});

it("detaches a cancelled find from a late glob failure", async () => {
	const pending = Promise.withResolvers<string[]>();
	const started = Promise.withResolvers<void>();
	const tool = createFindTool(process.cwd(), {
		operations: {
			exists: () => true,
			glob: () => {
				started.resolve();
				return pending.promise;
			},
		},
	});
	const abort = new AbortController();
	const running = tool.execute("cancel", { pattern: "*.ts" }, abort.signal);
	await started.promise;
	abort.abort();
	await expect(running).rejects.toThrow("Operation aborted");
	pending.reject(new Error("late backend failure"));
});

it("groups relative and absolute custom glob results under the requested search root", async () => {
	const tool = createFindTool(process.cwd(), {
		operations: { exists: () => true, glob: (_pattern, root) => ["sub/a.ts", join(root, "sub", "b.ts")] },
	});
	const result = await tool.execute("paths", { pattern: "*.ts", path: "nested" });
	expect(result.content[0]).toMatchObject({ text: "sub/\n  a.ts\n  b.ts\n\n[Summary - Extensions: .ts: 2]" });
});

it("preserves the find error contract when a custom backend rejects a string", async () => {
	const tool = createFindTool(process.cwd(), {
		operations: { exists: () => true, glob: () => Promise.reject("backend failed") },
	});
	await expect(tool.execute("error", { pattern: "*.ts" })).rejects.toEqual(new Error("backend failed"));
});

function boundedFindTool(cwd: string, observe = vi.fn()) {
	return createFindTool(cwd, {
		readOperation: createReadOperationFactory({
			signal: new AbortController().signal,
			isCurrent: () => true,
			observe,
			authorizePath: async () => {},
			authorizeSubtree: async () => {},
		}),
	});
}

it("inherits ignore layers in order when a search root uses another drive-letter case", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-bounded-find-"));
	try {
		const root = join(cwd, "..notes", "nested");
		mkdirSync(root, { recursive: true });
		writeFileSync(join(cwd, ".gitignore"), "*.ts\n");
		writeFileSync(join(cwd, "..notes", ".ignore"), "!kept.ts\n");
		writeFileSync(join(root, "kept.ts"), "");
		writeFileSync(join(root, "hidden.ts"), "");
		const path = root.replace(/^[A-Za-z]:/u, (drive) =>
			drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase(),
		);
		const result = await boundedFindTool(cwd).execute("nested", { pattern: "*.ts", path });
		const block = result.content[0];
		if (block.type !== "text") throw new Error("Expected text");
		expect(block.text).toContain("kept.ts");
		expect(block.text).not.toContain("hidden.ts");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

it("publishes one receipt for the exact bounded find result, including the partial notice", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-bounded-find-"));
	try {
		writeFileSync(join(cwd, "source.ts"), "");
		const observe = vi.fn();
		const tool = boundedFindTool(cwd, observe);
		const result = await tool.execute("partial", { pattern: "*.ts", limit: 1 });
		const block = result.content[0];
		if (block.type !== "text") throw new Error("Expected text");
		expect(block.text).toContain("[Partial search: work or result limit reached]");
		expect(observe).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				toolName: "find",
				coverage: "partial",
				resultDigest: sha256Hex(block.text),
			}),
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
