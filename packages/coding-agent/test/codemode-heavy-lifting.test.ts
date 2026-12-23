import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { projectToolArgumentScalars } from "../src/core/codemode/clone-data.ts";
import { runConfinedScript } from "../src/core/codemode/evaluator.ts";
import { projectToolData } from "../src/core/codemode/tool-data.ts";
import { toolResultValue } from "../src/core/codemode/tool-result-value.ts";
import { interfaceLanguage, interfaceText, setInterfaceLanguage } from "../src/core/language/interface-text.ts";

import { fenceToolOutput } from "../src/core/security/untrusted-boundary.ts";
import { type NestedCallHost, startNestedCall } from "../src/core/tools/nested-tool-call.ts";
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
	for (const tool of [
		"read",
		"grep",
		"find",
		"ls",
		"bash",
		"python",
		"webfetch",
		"web_search",
		"delegate",
		"assign",
	]) {
		expect(projectToolData(tool, {})).toBeDefined();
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
		const host: NestedCallHost = {
			resolveTool: () => tool,
			admit: async () => ({
				kind: "admitted",
				start() {},
				finish: async (result, isError) => ({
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
				}),
				abandon() {},
				consume() {},
			}),
		};
		const started = await startNestedCall(host, "fixture-parent", "fixture-call", tool.name, {}, undefined);
		return "settled" in started ? started.settled : await started.run();
	}
	expect(await run()).toMatchObject({ data: { url: "https://fixture.example/" } });
	for (const rewrite of ["replace", "append"] as const) expect((await run(rewrite)).data).not.toHaveProperty("url");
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
