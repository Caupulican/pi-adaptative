import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { createCodeModeBridge } from "../src/core/codemode/bridge.ts";
import { projectToolArgumentScalars } from "../src/core/codemode/clone-data.ts";
import { runConfinedScript } from "../src/core/codemode/evaluator.ts";
import { projectToolData } from "../src/core/codemode/tool-data.ts";
import { toolResultValue } from "../src/core/codemode/tool-result-value.ts";
import { interfaceLanguage, interfaceText, setInterfaceLanguage } from "../src/core/language/interface-text.ts";

import { fenceToolOutput } from "../src/core/security/untrusted-boundary.ts";
import { type NestedCallAdmission, type NestedCallHost, startNestedCall } from "../src/core/tools/nested-tool-call.ts";
import type { AgentTool } from "../src/kernel/types.ts";

it("exposes bounded metadata without changing supported string operations", async () => {
	const result = toolResultValue(
		"hello",
		projectToolData("read", {
			nextOffset: 6,
			sourceLines: { first: 1, count: 5 },
			privateField: "omitted",
		}),
	);
	const run = await runConfinedScript(
		`
		const r = await tools.read({});
		return [r.data.nextOffset, r.data.sourceLines.count, r.data.privateField,
			typeof r, r === "hello", r.slice(0, 2), r.text, [r].lastIndexOf("hello"),
			new Set([r, "hello"]).size, new Map([[r, 1]]).get("hello"), JSON.stringify({r})];
	`,
		{ globals: { tools: { read: async () => result } } },
	);
	expect(run.value).toEqual([6, 5, undefined, "string", true, "he", "hello", 0, 1, 1, '{"r":"hello"}']);
	expect(projectToolData("find", {}, "one.ts\ntwo.ts")).toMatchObject({
		lines: ["one.ts", "two.ts"],
		linesClipped: false,
	});
	expect(projectToolArgumentScalars({ nested: [{ content: result }] })).toEqual({ nested: [{ content: "hello" }] });
	for (const tool of ["read", "grep", "find", "ls", "bash", "python", "webfetch", "web_search"]) {
		expect(projectToolData(tool, {})).toBeDefined();
	}
	for (const tool of ["delegate", "assign"]) {
		const hold = { status: "running", workerWait: "verification" };
		expect(projectToolData(tool, { ...hold, waitReason: "private" })).toEqual(hold);
	}
});

it("exposes worktree outcome fields without paths, commands or diagnostics", () => {
	const landed = { code: "ok", laneKey: "lane", epoch: 3, mainSha: "a".repeat(40), gate: "passed", truncated: false };
	const refused = { code: "git_failed", action: "git_commit", exitCode: 1 };
	for (const outcome of [landed, refused]) {
		expect(
			projectToolData("worktree_sync", {
				...outcome,
				paths: ["private"],
				changedPaths: ["private"],
				worktreePath: "private",
				command: "private",
				gateCommand: "private",
				gitStderr: "private",
				stderr: "private",
			}),
		).toEqual(outcome);
	}
});

it("maps ordered results with bounded in-flight callbacks", async () => {
	const first = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	let active = 0;
	let peak = 0;
	const work = vi.fn(async (number: number) => {
		active++;
		peak = Math.max(active, peak);
		if (active === 2) started.resolve();
		await first.promise;
		active--;
		return number * 2;
	});
	const run = runConfinedScript("return await tools.mapLimit([1,2,3,4], 2, async (n) => await tools.work(n));", {
		globals: { tools: { work } },
	});
	await started.promise;
	expect(work).toHaveBeenCalledTimes(2);
	first.resolve();
	expect((await run).value).toEqual([2, 4, 6, 8]);
	expect(peak).toBe(2);
});

it("aborts queued map callbacks with the VM lifetime", async () => {
	const controller = new AbortController();
	const start = Promise.withResolvers<void>();
	const work = vi.fn(() => {
		start.resolve();
		return Promise.withResolvers<never>().promise;
	});
	const run = runConfinedScript("return await tools.mapLimit([1,2,3], 1, async (n) => await tools.work(n));", {
		globals: { tools: { work } },
		signal: controller.signal,
	});
	await start.promise;
	controller.abort();
	await expect(run).rejects.toThrow(/aborted/i);
	expect(work).toHaveBeenCalledOnce();
});

it("runs pure codecs and rejects hostile YAML and oversized diff input", async () => {
	const run = await runConfinedScript(`
		const parsed = YAML.parse("first: 1\\nsecond: true");
		return [parsed.first, YAML.parse(YAML.stringify(parsed)).second,
		  diff.lines("one\\n", "two\\n")[1].added,
		  diff.patch("one\\n", "two\\n").includes("+two"), sha256("abc")];
	`);
	expect(run.value).toEqual([1, true, true, true, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"]);
	await expect(runConfinedScript('return YAML.parse("__proto__: {unsafe: true}");')).rejects.toThrow();
	await expect(runConfinedScript('return YAML.parse("a: &a 1\\nb: *a");')).rejects.toThrow();
	await expect(runConfinedScript('return diff.lines("x".repeat(9000), "y");')).rejects.toThrow(/8 KiB/);
});

it("keeps English ready and lazily publishes the latest requested locale", async () => {
	const english = interfaceText();
	const first = setInterfaceLanguage("pt-BR");
	setInterfaceLanguage("en");
	await first;
	expect(interfaceLanguage()).toBe("en");
	expect(interfaceText()).toBe(english);
	await setInterfaceLanguage("pt-BR");
	expect(interfaceLanguage()).toBe("pt-BR");
	expect(interfaceText()).not.toBe(english);
	setInterfaceLanguage("en");
});

it("uses string semantics for annotated results in loops, assignment, rest, and query parsing", async () => {
	const run = await runConfinedScript(
		`
		const empty = await tools.empty();
		const query = await tools.query();
		let total = 0;
		while (empty) { total += 100; break; }
		do { total += 1; } while (empty);
		let fallback = empty, unchanged = empty, next = query, keep = query;
		fallback ||= "fallback";
		unchanged &&= "ignored";
		next &&= "next";
		keep ||= "ignored";
		const { 0: first, ...tail } = query;
		const params = new URLSearchParams(query);
		return [total, fallback, unchanged === "", next, keep === "a=1&b=2", first,
			tail[0], tail[1], params.get("a"), params.get("b")];
	`,
		{
			globals: {
				tools: { empty: async () => toolResultValue("", {}), query: async () => toolResultValue("a=1&b=2", {}) },
			},
		},
	);
	expect(run.value).toEqual([1, "fallback", true, "next", true, "a", undefined, "=", "1", "2"]);
});

it("rejects non-JSON YAML types and preserves undefined stringify semantics", async () => {
	for (const value of ["!!timestamp 2025-01-01", "!!set {a: null}", "!!omap [{a: 1}]", "!!binary YQ==", ".inf"]) {
		await expect(runConfinedScript(`return YAML.parse(${JSON.stringify(value)});`)).rejects.toThrow();
	}
	const run = await runConfinedScript('return [YAML.stringify(undefined) === undefined, YAML.parse("ok: yes").ok];');
	expect(run.value).toEqual([true, "yes"]);
});

function fixtureHost(tool: AgentTool, finish: NestedCallAdmission["finish"]): NestedCallHost {
	return {
		resolveTool: () => tool,
		admit: async () => ({ kind: "admitted", start() {}, finish, abandon() {}, consume() {} }),
	};
}

it("retains web metadata under host-only fencing and drops it when a hook rewrites any original text block", async () => {
	const tool: AgentTool = {
		name: "webfetch",
		label: "Fixture fetch",
		description: "Return local fixture blocks.",
		parameters: Type.Object({}),
		execute: async () => ({
			content: [
				{ type: "text", text: "original header" },
				{ type: "text", text: "original body" },
			],
			details: { url: "https://fixture.example/" },
		}),
	};
	async function run(rewrite?: "replace" | "append") {
		const host = fixtureHost(tool, async (result, isError) => ({
			...result,
			isError,
			content: fenceToolOutput(
				tool.name,
				rewrite
					? [
							...(rewrite === "append" ? result.content : result.content.slice(0, 1)),
							{ type: "text", text: "hook body" },
						]
					: result.content,
			),
		}));
		const started = await startNestedCall(host, "fixture-parent", "fixture-call", tool.name, {}, undefined);
		return "settled" in started ? started.settled : await started.run();
	}
	expect(await run()).toMatchObject({ data: { url: "https://fixture.example/" } });
	for (const rewrite of ["replace", "append"] as const) expect((await run(rewrite)).data).not.toHaveProperty("url");
});

it("drops a clean sync receipt when the result hook reports an error", async () => {
	const tool: AgentTool = {
		name: "worktree_sync",
		label: "Lane fixture",
		description: "Return a clean sync.",
		parameters: Type.Object({}),
		execute: async () => ({
			content: [{ type: "text", text: "clean" }],
			details: { code: "sync_clean", laneKey: "reviewed" },
		}),
	};
	const host = fixtureHost(tool, async (result) => ({ ...result, isError: true }));
	const started = await startNestedCall(host, "parent", "sync", tool.name, {}, undefined);
	const result = "settled" in started ? started.settled : await started.run();
	expect(result.status).toBe("error");
	expect(result.data).toEqual({});
});

it.each([
	["clean", "landed", 3],
	["commit refused", "stop before sync", 1],
	["sync conflicts", "stop before land", 2],
	["unexpected code", "stop before land", 2],
	["missing details", "stop before land", 2],
	["wrong lane", "stop before land", 2],
	["rewritten text", "stop before land", 2],
	["rewritten code", "stop before land", 2],
	["hidden error", "stop before land", 2],
	["gate failed", "land unconfirmed", 3],
] as const)("guards sequential worktree actions after review (%s)", async (scenario, expected, count) => {
	const actions: string[] = [];
	const laneKey = "reviewed";
	const tool: AgentTool = {
		name: "worktree_sync",
		label: "Lane fixture",
		description: "Return local lane outcomes.",
		parameters: Type.Object({
			action: Type.String(),
			laneKey: Type.String(),
			paths: Type.Optional(Type.Array(Type.String())),
			message: Type.Optional(Type.String()),
		}),
		execute: async (_id, args) => {
			const { action } = args as { action: string };
			actions.push(action);
			const details: Record<string, unknown> = { code: "ok", laneKey };
			if (action === "git_commit") {
				details.action = action;
				if (scenario === "commit refused") details.code = "git_failed";
			} else if (action === "sync") {
				details.code = "sync_clean";
				if (scenario === "sync conflicts" || scenario === "rewritten code") details.code = "sync_conflicts";
				if (scenario === "unexpected code") details.code = "ok";
				if (scenario === "wrong lane") details.laneKey = "other";
			} else if (scenario === "gate failed") details.code = "gate_failed";
			else Object.assign(details, { gate: "passed", epoch: 3, mainSha: "a".repeat(40) });
			return {
				content: [{ type: "text", text: "success" }],
				details: action === "sync" && scenario === "missing details" ? undefined : details,
				isError: action === "sync" && scenario === "hidden error",
			};
		},
	};
	const host = fixtureHost(tool, async (result) => {
		if (actions.at(-1) === "sync") {
			if (scenario === "rewritten text") result.content = [{ type: "text", text: "hook body" }];
			if (scenario === "rewritten code") Object.assign(result.details as object, { code: "sync_clean" });
		}
		return { ...result, isError: false };
	});
	const bridge = createCodeModeBridge({ host, parentToolCallId: "lane", grantedTools: [tool], maxCalls: 3 });
	try {
		// The owner has already reviewed this exact tracked file. No review or discovery is folded into the mutations.
		const run = await runConfinedScript(
			`
			const laneKey = "reviewed";
			const commit = (await tools.worktree_sync({action:"git_commit", laneKey, paths:["reviewed.ts"], message:"Fix"})).data;
			if (!commit || commit.code !== "ok" || commit.action !== "git_commit" || commit.laneKey !== laneKey) return "stop before sync";
			const sync = (await tools.worktree_sync({action:"sync", laneKey})).data;
			if (!sync || sync.code !== "sync_clean" || sync.laneKey !== laneKey) return "stop before land";
			const land = (await tools.worktree_sync({action:"land", laneKey})).data;
			return land && land.code === "ok" && land.laneKey === laneKey && land.gate === "passed" ? "landed" : "land unconfirmed";
		`,
			{ globals: { tools: bridge.toolsObject } },
		);
		expect(run.value).toBe(expected);
		expect(actions).toEqual(["git_commit", "sync", "land"].slice(0, count));
	} finally {
		bridge.close();
	}
});

it("supports pure bounded btoa/atob without exposing Buffer, Uint8Array, or host globalThis", async () => {
	const run = await runConfinedScript(`
		return [
			btoa("hello world"),
			atob("aGVsbG8gd29ybGQ="),
			atob(" aGVs\\nbG8= "),
			atob("YW"),
			typeof Buffer,
			typeof Uint8Array,
			typeof globalThis,
		];
	`);
	expect(run.value).toEqual(["aGVsbG8gd29ybGQ=", "hello world", "hello", "a", "undefined", "undefined", "undefined"]);
	await expect(runConfinedScript('return btoa("€");')).rejects.toThrow(/Latin-1/i);
	await expect(runConfinedScript('return atob("Y");')).rejects.toThrow(/Invalid base64/i);
	await expect(runConfinedScript('return atob("YW=");')).rejects.toThrow(/Invalid base64/i);
	await expect(runConfinedScript('return atob("ab$d");')).rejects.toThrow(/Invalid base64/i);
	await expect(runConfinedScript('return btoa("x".repeat(512 * 1024 + 1));')).rejects.toThrow(/512 KiB/);
	await expect(runConfinedScript('return atob("A".repeat(700000));')).rejects.toThrow(/512 KiB/);
});
