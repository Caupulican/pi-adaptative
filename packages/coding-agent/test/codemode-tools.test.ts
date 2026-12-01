/** Discovery, admitted execution, receipts and cache projection through the native Code Mode surface. */
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { searchCodeModeCatalog } from "../src/core/codemode/catalog.ts";
import { MAX_OUTPUT_BYTES } from "../src/core/codemode/limits.ts";
import { CacheCustody } from "../src/core/context/cache-custody.ts";
import type { PathAliasTable } from "../src/core/context/path-alias-table.ts";
import { wrapToolWithPathAliasExpansion } from "../src/core/context/path-alias-tool-wrap.ts";
import {
	compareRequestPrefix,
	exactToolsFingerprint,
	toolsFingerprint,
} from "../src/core/request-snapshot-fingerprints.ts";
import { createCodeModeExecuteTool, createCodeModeSearchTool } from "../src/core/tools/codemode.ts";
import { createEditTool } from "../src/core/tools/edit.ts";
import { FileMutationIntentController } from "../src/core/tools/file-mutation-intent.ts";
import { withFileMutationQueue } from "../src/core/tools/file-mutation-queue.ts";
import { createGrepTool } from "../src/core/tools/grep.ts";
import type { NestedCallHost } from "../src/core/tools/nested-tool-call.ts";
import { createReadTool } from "../src/core/tools/read.ts";
import { createWriteTool } from "../src/core/tools/write.ts";
import { projectToolsForProvider } from "../src/kernel/provider-tool-projection.ts";
import type { AgentTool } from "../src/kernel/types.ts";

const argumentsSchema = Type.Object({ path: Type.String() });
function fixtureTool(
	name: string,
	body: (path: string, signal?: AbortSignal) => string | Promise<string>,
): AgentTool<typeof argumentsSchema> {
	return {
		name,
		label: name,
		description: `Fixture tool ${name}`,
		parameters: argumentsSchema,
		execute: async (_id, args, signal) => ({
			content: [{ type: "text", text: await body(args.path, signal) }],
			details: {},
		}),
	};
}

function surface(tools: AgentTool[], admit?: NestedCallHost["admit"]) {
	const host: NestedCallHost = {
		resolveTool: (name) => tools.find((tool) => tool.name === name),
		admit:
			admit ??
			(async (_parent, call) =>
				call.args.path === "blocked"
					? { kind: "refused", reason: "path denied" }
					: {
							kind: "admitted",
							start() {},
							finish: async (result, isError) => ({ ...result, isError }),
							abandon() {},
							consume() {},
						}),
	};
	return {
		execute: createCodeModeExecuteTool({ getTools: () => tools, getHost: () => host }),
		search: createCodeModeSearchTool(() => tools),
	};
}

it("discovers exact TS signatures and detached full schemas by query, category and namespace", async () => {
	const names = ["read", "edit", "mcp_github__issue", "notes.get"];
	const tools = names.map((name) => fixtureTool(name, (path) => path));
	const { search, execute } = surface(tools);
	const response = await search.execute("search", {
		query: "issue",
		category: "mcp",
		namespace: "mcp_github",
		detail: "full",
	});
	const text = response.content[0];
	expect(text).toMatchObject({ type: "text", text: expect.stringContaining("tools.mcp_github.issue") });
	expect(text).toMatchObject({ text: expect.stringContaining('"properties"') });
	const entries = searchCodeModeCatalog(tools, { detail: "full", category: "files" }).matches;
	expect(entries.map((x) => x.name).sort()).toEqual(["edit", "read"]);
	expect(entries[0]!.parameters).toEqual(argumentsSchema);
	expect(entries[0]!.parameters).not.toBe(argumentsSchema);
	const result = await execute.execute("execute", {
		code: `return await Promise.all([
		tools.mcp_github.issue({path:"one"}), tools["notes.get"]({path:"two"})
	]);`,
	});
	expect(result.details.codeMode?.byTool).toEqual({ mcp_github__issue: 1, "notes.get": 1 });
	expect(JSON.parse(result.details.valuePreview!)).toEqual(["one", "two"]);
});

it("runs parallel reads and serialized file mutations, streams progress, and records only successful admitted paths", async () => {
	const dir = await mkdtemp(join(tmpdir(), "codemode-files-"));
	const intentController = new FileMutationIntentController();
	try {
		await writeFile(join(dir, "source"), "version one\n");
		const tools = [
			createReadTool(dir),
			createGrepTool(dir, { fff: false }),
			createEditTool(dir, { intentController }),
			createWriteTool(dir, { intentController }),
		];
		const { execute } = surface(tools);
		const progress = vi.fn();
		const result = await execute.execute(
			"batch",
			{
				code: `
			const [text, match] = await Promise.all([tools.read({path:"source"}), tools.grep({path:"source", pattern:"version"})]);
			console.log(text, match);
			await Promise.all([tools.write({path:"copy", content:"initial"}), tools.edit({path:"copy", edits:[{oldText:"initial", newText:"updated"}]})]);
			await tools.edit({path:"source", edits:[{oldText:"version one", newText:"version two"}]});
			try { await tools.write({path:"blocked",content:"denied"}); } catch (e) { console.log(e.kind); }
			try { await tools.edit({path:"missing", edits:[{oldText:"absent", newText:"X"}]}); } catch (e) { console.log(e.kind); }
			return "done";
		`,
			},
			undefined,
			progress,
		);
		expect(await readFile(join(dir, "copy"), "utf8")).toBe("updated");
		expect(await readFile(join(dir, "source"), "utf8")).toBe("version two\n");
		expect((await readdir(dir)).sort()).toEqual(["copy", "source"]);
		expect(result.details.logs?.[0]).toContain("version one");
		expect(result.details.codeMode).toMatchObject({
			calls: 7,
			changedPaths: ["copy", "source"],
			outcomes: { ok: 5, refused: 1, error: 1 },
		});
		expect(progress).toHaveBeenCalled();
		expect(progress.mock.calls[0][0].details.kind).toBe("codemode_execute");
	} finally {
		await intentController.dispose();
		await rm(dir, { recursive: true, force: true });
	}
});

it("delivers catchable refusal, execution and budget errors and blocks recursive dispatch", async () => {
	const body = vi.fn(() => {
		throw new Error("body failed");
	});
	const { execute } = surface([fixtureTool("read", body)]);
	const result = await execute.execute("typed", {
		maxCalls: 3,
		code: `
		const kinds = [];
		try { await tools.execute({code:"return 1;"}); } catch (e) { kinds.push(e instanceof ToolRefused); }
		try { await tools.read({path:"blocked"}); } catch (e) { kinds.push(e instanceof ToolRefused); }
		try { await tools.read({path:"fails"}); } catch (e) { kinds.push(e instanceof ToolFailed); }
		try { await tools.read({path:"over budget"}); } catch (e) { kinds.push(e instanceof ToolLimit); }
		return kinds;
	`,
	});
	expect(body).toHaveBeenCalledTimes(1);
	expect(JSON.parse(result.details.valuePreview!)).toEqual([true, true, true, true]);
	expect(result.details.codeMode?.outcomes).toEqual({ ok: 0, refused: 2, error: 1, limit: 1, cancelled: 0 });
});

it("cleans up nested waits after abort and retains a settled write on a later script exception", async () => {
	const started = Promise.withResolvers<void>();
	const ended = vi.fn();
	const wait = fixtureTool(
		"wait",
		(_path, signal) =>
			new Promise((_resolve, reject) => {
				signal!.addEventListener(
					"abort",
					() => {
						ended();
						reject(signal!.reason);
					},
					{ once: true },
				);
				started.resolve();
			}),
	);
	const { execute } = surface([wait, fixtureTool("write", () => "written")]);
	const controller = new AbortController();
	const pending = execute.execute("abort", { code: 'return await tools.wait({path:"file"});' }, controller.signal);
	const rejected = expect(pending).rejects.toThrow(/aborted|cancel/i);
	await started.promise;
	controller.abort();
	await rejected;
	expect(ended).toHaveBeenCalledOnce();
	await expect(
		execute.execute("failed", { code: 'await tools.write({path:"file"});throw new Error("later");' }),
	).rejects.toMatchObject({
		receipt: { codeMode: { changedPaths: ["file"] } },
	});
});

it("keeps both ordered wire schemas stable across changes to the logical tools and CacheCustody classifies an append", () => {
	const a = fixtureTool("a", () => "a");
	const b = fixtureTool("b", () => "b");
	const { search, execute } = surface([a]);
	const project = (tools: AgentTool[]) => {
		const wire = projectToolsForProvider(tools);
		expect(wire.map((tool) => tool.name)).toEqual(["search", "execute"]);
		return {
			system: "system",
			reasoning: "low",
			messages: [],
			exactMessages: [],
			tools: toolsFingerprint(wire),
			exactTools: exactToolsFingerprint(wire),
		};
	};
	const custody = new CacheCustody();
	const first = project([a, execute, search]);
	expect(custody.classify({ lane: "test" })).toEqual({ classification: "first" });
	const second = project([search, b, execute]);
	const divergence = compareRequestPrefix(first, second, []);
	expect(divergence.prefixIntact).toBe(true);
	expect(custody.classify({ lane: "test", ...divergence })).toEqual({ classification: "append" });
	const hybrid = createCodeModeExecuteTool({ getTools: () => [a, b], pureSurface: false });
	expect(projectToolsForProvider([a, hybrid, search]).map((tool) => tool.name)).toEqual(["a", "execute", "search"]);
});

it("returns the complete JSON schema even when its description exceeds a compact preview", async () => {
	const schema = Type.Object({ path: Type.String({ description: `${"Long description. ".repeat(90)}END` }) });
	const tool = { ...fixtureTool("read", (path) => path), parameters: schema };
	const result = await createCodeModeSearchTool(() => [tool]).execute("schema", { query: "read", detail: "full" });
	expect(result.content[0]).toMatchObject({ text: expect.stringContaining(`schema=${JSON.stringify(schema)}`) });
});

it("applies the parent deadline while draining a started child after a script returns", async () => {
	vi.useFakeTimers();
	try {
		const started = Promise.withResolvers<void>();
		const cancelled = vi.fn();
		const wait = fixtureTool(
			"wait",
			(_path, signal) =>
				new Promise((_resolve, reject) => {
					signal!.addEventListener(
						"abort",
						() => {
							cancelled();
							reject(signal!.reason);
						},
						{ once: true },
					);
					started.resolve();
				}),
		);
		const result = surface([wait]).execute.execute("drain", {
			code: 'tools.wait({path:"f"}); return "queued";',
			timeout: 1,
		});
		const rejection = expect(result).rejects.toMatchObject({ failureCode: "codemode_limit" });
		await started.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await rejection;
		expect(cancelled).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

it("fills the admitted body slots concurrently, then releases the remaining queue", async () => {
	const full = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let active = 0,
		peak = 0,
		calls = 0;
	const tool = fixtureTool("read", async (path) => {
		calls++;
		active++;
		peak = Math.max(peak, active);
		if (active === 8) full.resolve();
		try {
			await released.promise;
			return path;
		} finally {
			active--;
		}
	});
	const run = surface([tool]).execute.execute("parallel", {
		timeout: 2,
		code: `return await Promise.all(Array.from({length:12}, (_, i) => tools.read({path: String(i)})));`,
	});
	try {
		await Promise.race([full.promise, run]);
		expect(calls).toBe(8);
	} finally {
		released.resolve();
	}
	expect((await run).details.codeMode?.outcomes.ok).toBe(12);
	expect(peak).toBe(8);
	expect(active).toBe(0);
});

it("renders a bounded receipt for a returned circular value", async () => {
	const { execute } = surface([]);
	const result = await execute.execute("bounded-return", {
		code: 'const row={name:"sample"};row.alias=row;return row;',
	});
	expect(result.details.valuePreview).toMatch(/not serializable/);
	expect(result.details.codeMode?.calls).toBe(0);
});

it("dispatches exact tool names even when a namespace or normalized member collides", async () => {
	const names = [
		"notes.link-item",
		"notes.link_item",
		"notes",
		"mail.mark-read",
		"mail.mark_read",
		"x.a",
		"x__a",
		"call",
	];
	const tools = names.map((name) => fixtureTool(name, () => name));
	const advertised = searchCodeModeCatalog(tools, { detail: "full" }).matches;
	const script = names.map((name) => {
		const entry = advertised.find((match) => match.name === name)!;
		return name === "call" ? 'tools.call("call", {path:""})' : `${entry.callPath}({path:""})`;
	});
	const result = await surface(tools).execute.execute("collisions", {
		code: `return await Promise.all([${script.join(",")}]);`,
	});
	expect(JSON.parse(result.details.valuePreview!)).toEqual(names);
});

it("keeps host write evidence independent of result hooks changing the child status", async () => {
	const dir = await mkdtemp(join(tmpdir(), "codemode-hook-"));
	try {
		const write = createWriteTool(dir);
		const tool = surface([write], async () => ({
			kind: "admitted",
			start() {},
			finish: async (result) => ({ ...result, isError: true }),
			abandon() {},
			consume() {},
		})).execute;
		await expect(
			tool.execute("hook", { code: 'await tools.write({path:"sample",content:"changed"});' }),
		).rejects.toMatchObject({
			receipt: { codeMode: { changedPaths: ["sample"], settledMutations: 1, outcomes: { ok: 0 } } },
		});
		expect(await readFile(join(dir, "sample"), "utf8")).toBe("changed");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("keeps same-file mutation serialization intact when a queued waiter aborts before entering", async () => {
	const events: string[] = [];
	const releaseA = Promise.withResolvers<void>();
	const startedA = Promise.withResolvers<void>();
	const path = join(tmpdir(), `queue-abort-${Date.now()}.txt`);
	const opA = withFileMutationQueue(path, async () => {
		events.push("A:start");
		startedA.resolve();
		await releaseA.promise;
		events.push("A:end");
	});
	await startedA.promise;
	const abortB = new AbortController();
	const opB = withFileMutationQueue(path, async () => events.push("B:run"), undefined, { signal: abortB.signal });
	const opC = withFileMutationQueue(path, async () => {
		events.push("C:run");
	});
	abortB.abort(new Error("cancel B"));
	await expect(opB).rejects.toThrow(/cancel B/);
	await Promise.resolve();
	expect(events).toEqual(["A:start"]);
	releaseA.resolve();
	await Promise.all([opA, opC]);
	expect(events).toEqual(["A:start", "A:end", "C:run"]);
});

it("forwards policy-finalized images from nested read calls to the outer execute result", async () => {
	const imageTool: AgentTool<typeof argumentsSchema> = {
		name: "read",
		label: "read",
		description: "Read file or image",
		parameters: argumentsSchema,
		execute: async () => ({
			content: [
				{ type: "text", text: "image metadata" },
				{ type: "image", data: "AQID", mimeType: "image/png" },
			],
			details: {},
		}),
	};
	const result = await surface([imageTool]).execute.execute("img", {
		code: 'return await tools.read({path:"pic.png"});',
	});
	expect(result.content).toEqual([
		{
			type: "text",
			text: expect.stringContaining("[1 attached image included in the execute tool result]"),
		},
		{ type: "image", data: "AQID", mimeType: "image/png" },
	]);
	expect(result.content[0]).toMatchObject({ text: expect.not.stringContaining("own call") });
});

it("strictly caps combined execute output bytes on both success and thrown errors", async () => {
	const hugeTool = fixtureTool("read", () => "r");
	const success = await surface([hugeTool]).execute.execute("big-ok", {
		code: 'await tools.read({path:"a"}); return "x".repeat(90000);',
	});
	const okText = success.content[0]?.type === "text" ? success.content[0].text : "";
	expect(Buffer.byteLength(okText, "utf8")).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
	expect(okText).toContain("[execute: 1 call");

	await expect(
		surface([hugeTool]).execute.execute("big-err", {
			code: 'await tools.read({path:"a"}); throw new Error("e".repeat(90000));',
		}),
	).rejects.toSatisfy((err: unknown) => {
		const msg = err instanceof Error ? err.message : String(err);
		return Buffer.byteLength(msg, "utf8") <= MAX_OUTPUT_BYTES && msg.includes("[execute: 1 call");
	});
});

it("classifies nested signal abort as ToolCancelled and retains settled mutation evidence", async () => {
	const dir = await mkdtemp(join(tmpdir(), "codemode-cancel-"));
	try {
		const write = createWriteTool(dir);
		const parentAbort = new AbortController();
		let calls = 0;
		const tool = surface([write], async (_parent, _call) => {
			calls++;
			if (calls === 2) {
				parentAbort.abort(new Error("parent aborted"));
				throw parentAbort.signal.reason;
			}
			return {
				kind: "admitted",
				start() {},
				finish: async (result, isError) => ({ content: result.content, details: result.details, isError }),
				abandon() {},
				consume() {},
			};
		}).execute;
		await expect(
			tool.execute(
				"cancel-after-write",
				{
					code: `
						await tools.write({path:"kept.txt",content:"persisted"});
						try { await tools.write({path:"second.txt",content:"x"}); } catch (e) { return e.name; }
					`,
				},
				parentAbort.signal,
			),
		).rejects.toMatchObject({
			receipt: { codeMode: { changedPaths: ["kept.txt"], settledMutations: 1 } },
		});
		expect(await readFile(join(dir, "kept.txt"), "utf8")).toBe("persisted");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("returns within bounded grace on deadline even if a hung child ignores AbortSignal", async () => {
	vi.useFakeTimers();
	try {
		const stuck = fixtureTool("wait", () => new Promise<string>(() => {}));
		const progress = vi.fn();
		const run = surface([stuck]).execute.execute(
			"hung",
			{
				code: 'tools.wait({path:"f"}); return "done";',
				timeout: 1,
			},
			undefined,
			progress,
		);
		const rejection = expect(run).rejects.toMatchObject({ failureCode: "codemode_limit" });
		await vi.advanceTimersByTimeAsync(1500);
		await rejection;
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

it("freezes CodeModeReport and emits zero unhandledRejections when uncooperative child settles after close", async () => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	const release = Promise.withResolvers<string>();
	const started = Promise.withResolvers<void>();
	const parentAbort = new AbortController();
	const progress = vi.fn();
	const lateWrite = fixtureTool("write", () => {
		started.resolve();
		return release.promise;
	});
	try {
		const { execute } = surface([lateWrite]);
		const pending = execute.execute(
			"uncoop-close",
			{ code: 'return await tools.write({path:"late.txt"});' },
			parentAbort.signal,
			progress,
		);
		await started.promise;
		parentAbort.abort(new Error("parent cancelled"));
		await expect(pending).rejects.toThrow(/aborted|cancel/i);
		const callsBeforeLate = progress.mock.calls.length;
		release.resolve("late-ok");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(progress.mock.calls.length).toBe(callsBeforeLate);
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

it("immediately rejects queued concurrency waiters on abort and abandons reservations without waiting for active slots", async () => {
	const gate = Promise.withResolvers<void>();
	const eightRunning = Promise.withResolvers<void>();
	let started = 0;
	let active = 0;
	let admitted = 0;
	let abandoned = 0;
	const slow = fixtureTool("read", async (path, signal) => {
		started++;
		active++;
		if (active === 8) eightRunning.resolve();
		await Promise.race([
			gate.promise,
			new Promise<void>((_, reject) =>
				signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
			),
		]);
		active--;
		return path;
	});
	const { execute } = surface([slow], async () => {
		admitted++;
		return {
			kind: "admitted",
			start() {},
			finish: async (result, isError) => ({ ...result, isError }),
			abandon() {
				abandoned++;
			},
			consume() {},
		};
	});
	const parentAbort = new AbortController();
	let settledWhileGateOpen = false;
	const run = execute
		.execute(
			"abort-queue",
			{
				code: `
				const calls = Array.from({length: 12}, (_, i) => tools.read({path: "f" + i}));
				return await Promise.all(calls);
			`,
			},
			parentAbort.signal,
		)
		.catch((err) => {
			settledWhileGateOpen = true;
			throw err;
		});
	await eightRunning.promise;
	// Let queued calls 9..12 settle past async admit() into the concurrency limiter queue.
	for (let i = 0; i < 16 && admitted < 12; i++) await Promise.resolve();
	expect(started).toBe(8);
	expect(admitted).toBe(12);
	parentAbort.abort(new Error("stop queue"));
	await expect(run).rejects.toThrow(/aborted|cancel|stop queue/i);
	expect(settledWhileGateOpen).toBe(true);
	expect(abandoned).toBe(admitted - started);
	gate.resolve();
});

it("preserves Windows backslash paths in execute scripts while still expanding nested tool path aliases", async () => {
	const table: PathAliasTable = {
		cwd: "D:\\harness\\project",
		entries: [{ id: "p/codemode-worker-target.ts", path: "src\\features\\nested\\codemode-worker-target.ts" }],
	};
	const seenPaths: string[] = [];
	const wrappedSet = new WeakSet<AgentTool>();
	const rawRead = fixtureTool("read", (path) => {
		seenPaths.push(path);
		return `read:${path}`;
	});
	const wrappedRead = wrapToolWithPathAliasExpansion(
		rawRead,
		() => table,
		wrappedSet,
		() => table.cwd,
	);
	const { execute: rawExecute } = surface([wrappedRead]);
	const wrappedExecute = wrapToolWithPathAliasExpansion(
		rawExecute,
		() => table,
		wrappedSet,
		() => table.cwd,
	);

	expect(wrappedExecute).toBe(rawExecute);
	const res = await wrappedExecute.execute("win-alias", {
		code: 'return await tools.read({ path: "p/codemode-worker-target.ts" });',
	});
	// Must not mangle \f in \features or \n in \nested into JS escape control characters.
	expect(seenPaths).toHaveLength(1);
	expect(seenPaths[0]).not.toMatch(/[\f\n\t\r]/);
	expect(seenPaths[0]).toContain("features");
	expect(seenPaths[0]).toContain("nested");
	expect(seenPaths[0]).toContain("codemode-worker-target.ts");
	expect(JSON.stringify(res)).toContain("codemode-worker-target.ts");

	expect(() => wrappedRead.execute("unminted", { path: "p/does-not-exist.ts" })).toThrow(/Unminted path alias/i);
});
