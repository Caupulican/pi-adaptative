/** Native interpreter contracts, resource budgets and cancellation at the execution boundary. */
import { getEventListeners } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { boundedJson } from "../src/core/codemode/bounded-json.ts";
import { runConfinedScript } from "../src/core/codemode/evaluator.ts";
import { tokenize } from "../src/core/codemode/lexer.ts";
import { CodeModeLimitError, MAX_SCRIPT_BYTES } from "../src/core/codemode/limits.ts";
import { parseScript } from "../src/core/codemode/parser.ts";

afterEach(() => vi.useRealTimers());

it("lexes comments, template expressions and regexes with source locations", () => {
	const tokens = tokenize(`// ignore\nconst text = \`v=\${/ab/i.test("AB")}\`;`);
	expect(tokens[0]).toMatchObject({ value: "const", line: 2 });
	expect(tokens.some((token) => token.type === "regex")).toBe(true);
	expect(() => parseScript("\nconst x = ;")).toThrow(/line 2/);
});

it.each([
	["'text\n", "string"],
	["/pattern\r", "regular expression"],
	["/pattern\\\n", "regular expression"],
	["/pattern\\", "regular expression"],
])("reports the opening location of an unterminated literal %j", (source, kind) => {
	expect(() => tokenize(`\n  ${source}`)).toThrow(`Unterminated ${kind} literal (line 2:3)`);
});

it("erases TS declarations and annotations and preserves top-level return, destructuring and lexical closures", async () => {
	const result = await runConfinedScript(`
		type Row = { value: number };
		interface Config { base: number }
		const rows: Row[] = [{ value: 3 }, { value: 4 }];
		const [{ value: first }, ...others] = rows;
		function offset(base: number) { return (value: number) => base + value; }
		const apply = offset(first);
		const last = await Promise.resolve(others[0].value);
		console.log("rows", rows.length);
		return apply(last);
	`);
	expect(result.value).toBe(7);
	expect(result.logs).toEqual(["rows 2"]);
	expect(result.steps).toBeGreaterThan(0);
});

it("applies typed defaults to declarations, named expressions and async methods", async () => {
	const result = await runConfinedScript(`
		function pick<T>(n: number = 3): number { return n; }
		const other = function named<T>(n: number = 4): number { return n; };
		const bag = { async run<T>({ a = 5, b: alias = 6 } = {}): Promise<number> { return a + alias; } };
		let x;
		({ x = 7 } = {});
		return [pick(), other(), await bag.run(), x];
	`);
	expect(result.value).toEqual([3, 4, 11, 7]);
	expect(() => parseScript("function () {}")).toThrow("Expected 'id'");
	expect(() => parseScript("function f(...xs, n) {}")).toThrow("Expected ')' but found 'n'");
});

it("preserves labelled exits, per-iteration closures and rest bindings after suspension", async () => {
	const result = await runConfinedScript(`
		const visits = [];
		outer: for (let i = 0; await Promise.resolve(i < 4); i++) {
			if (i === 1) continue;
			visits.push(() => i);
			for (const [n] of [[i]]) { if (n === 2) break outer; }
		}
		let count = 0;
		do { count++; } while (await Promise.resolve(false));
		while (count < 3) { await Promise.resolve(count); count++; }
		function unpack([first,,...rest], ...args) { return [first, rest, args]; }
		try { throw [9, 8, 7]; } catch ([n,,...tail]) {
			return [visits.map(fn => fn()), count, unpack([n, 8, ...tail], 2, 3)];
		}
	`);
	expect(result.value).toEqual([[0, 2], 3, [9, [7], [2, 3]]]);
});

it("evaluates computed update targets once and keeps logical assignment lazy", async () => {
	const result = await runConfinedScript(`
		let calls = 0;
		function key() { calls++; return "x"; }
		const row = { x: 2, y: 8 };
		const old = row[await Promise.resolve(key())]++;
		const next = ++row[key()];
		row[key()] ||= key();
		row[key()] += await Promise.resolve(3);
		const { x, ...rest } = row;
		return [old, next, x, calls, Object.entries(rest)];
	`);
	expect(result.value).toEqual([2, 4, 7, 4, [["y", 8]]]);
});

it("distinguishes computed bindings from literal keys and rejects computed shorthand at the key", () => {
	expect(() => parseScript("const {[a,b]: v} = row")).not.toThrow();
	expect(() => parseScript("({[a,b]: 1})")).toThrow("Expected ']' but found ','");
	expect(() => parseScript("const {[x]} = row")).toThrow("Expected ':' after computed destructuring key (line 1:8)");
	expect(() => parseScript("({[x]})")).toThrow("Expected ':' after computed property name (line 1:3)");
});

it("keeps update locations, validates both targets and stops postfix parsing at newlines", () => {
	expect(parseScript("  ++n;\n  n!--;\nx\n++y;").body).toMatchObject([
		{ expression: { prefix: true, operator: "++", line: 1, column: 3, argument: { column: 5 } } },
		{ expression: { prefix: false, operator: "--", line: 2, column: 3 } },
		{ expression: { type: "Identifier", name: "x" } },
		{ expression: { prefix: true, line: 4, column: 1 } },
	]);
	expect(() => parseScript("++1;")).toThrow("Invalid left-hand side in assignment (line 1:3)");
	expect(() => parseScript("1++;")).toThrow("Invalid left-hand side in assignment (line 1:1)");
});

it.each(["Promise.all([start(1), start(2), start(3)])", "Promise.all([1, 2, 3].map(async n => await start(n)))"])(
	"launches all independent calls before awaiting %s",
	async (expression) => {
		const release = Promise.withResolvers<void>();
		const allStarted = Promise.withResolvers<void>();
		const started: number[] = [];
		const result = runConfinedScript(`return await ${expression};`, {
			globals: {
				start: (n: number) => {
					started.push(n);
					if (started.length === 3) allStarted.resolve();
					return release.promise.then(() => n * 2);
				},
			},
			timeoutMs: 1_000,
		});
		try {
			await Promise.race([allStarted.promise, result]);
			expect(started).toEqual([1, 2, 3]);
		} finally {
			release.resolve();
		}
		expect((await result).value).toEqual([2, 4, 6]);
	},
);

it.each(["__proto__", "constructor", "prototype"])("rejects restricted property %s", async (key) => {
	await expect(runConfinedScript(`return ({})[${JSON.stringify(key)}];`)).rejects.toThrow(/forbidden|blocked/i);
});

it.each(["eval", "Function", "import"])("rejects the unavailable language operation %s", async (name) => {
	await expect(runConfinedScript(`${name}("0");`)).rejects.toThrow(/forbidden|not allowed|unsupported|not defined/i);
});

it("enforces parse, step, depth, allocation and UTF-8 string limits", async () => {
	await expect(runConfinedScript(" ".repeat(MAX_SCRIPT_BYTES + 1))).rejects.toThrow(CodeModeLimitError);
	await expect(runConfinedScript("while (true) {}", { maxSteps: 25 })).rejects.toThrow(/step limit/);
	await expect(runConfinedScript("function r() { return r(); } return r();", { maxCallDepth: 4 })).rejects.toThrow(
		/call stack depth/,
	);
	await expect(runConfinedScript("const x = [[], [], []];", { maxAllocations: 2 })).rejects.toThrow(
		/allocation limit/,
	);
	await expect(runConfinedScript('return "ééé";', { maxStringBytes: 5 })).rejects.toThrow(/maximum size/);
});

it("truncates logs under the output budget while preserving the final value", async () => {
	const result = await runConfinedScript('console.log("é"); console.log("again"); return 17;', { maxOutputBytes: 3 });
	expect(result).toMatchObject({ value: 17, logs: ["é"], logsTruncated: true });
});

it.each(["return", "throw", "timeout", "abort"])("releases the deadline and abort listener on %s", async (end) => {
	vi.useFakeTimers();
	const controller = new AbortController();
	const source =
		end === "return"
			? "return 1;"
			: end === "throw"
				? 'throw new Error("fixture");'
				: "return await new Promise(() => {});";
	const run = runConfinedScript(source, { signal: controller.signal, timeoutMs: 100 });
	if (end === "return") expect((await run).value).toBe(1);
	else {
		const rejected = expect(run).rejects.toThrow(
			end === "throw" ? /fixture/ : end === "timeout" ? /timed out/ : /aborted/,
		);
		if (end === "abort") controller.abort();
		if (end === "timeout") await vi.advanceTimersByTimeAsync(100);
		await rejected;
	}
	expect(vi.getTimerCount()).toBe(0);
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

it("runs finally exactly once when sync or async catch and finally blocks throw", async () => {
	const result = await runConfinedScript(`
		const events = [];
		try { try { events.push("try"); } catch { events.push("unexpected"); } finally { events.push("finally"); throw "end"; } } catch(e) { events.push(e); }
		try { try { await Promise.reject("rejected"); } catch { throw "caught"; } finally { events.push("cleanup"); } } catch(e) { events.push(e); }
		return events;
	`);
	expect(result.value).toEqual(["try", "finally", "end", "cleanup", "caught"]);
});

it("charges array-like input and array growth against the same allocation budget", async () => {
	for (const code of [
		"return Array.from({length: 6});",
		"const rows=[]; rows.length=6;",
		"const rows=[1,2,3]; return rows.concat(rows);",
	]) {
		await expect(runConfinedScript(code, { maxAllocations: 5 })).rejects.toThrow(/allocation limit/);
	}
});

it("snapshots matchAll cursors and advances empty Unicode matches across both engines", async () => {
	const result = await runConfinedScript(`
		return [/x*/gu, /(?:x|y)*/gu].map(rx => {
			const matches = "😀".matchAll(rx);
			rx.lastIndex = 2;
			return [[...matches].map(m => m.index), rx.lastIndex, "😀".replace(rx, "-"), rx.lastIndex];
		});
	`);
	expect(result.value).toEqual([
		[[0, 2], 2, "-😀-", 0],
		[[0, 2], 2, "-😀-", 0],
	]);
});

it("matches full JS regex groups, alternations, quantifiers and replacements safely without ReDoS", async () => {
	const result = await runConfinedScript(`
		const src = [
			'import { foo } from "./foo.ts";',
			'export async function handleRequest(id: string) {}',
			'export function helper() {}',
		].join("\\r\\n");
		const lines = src.split(/\\r?\\n/);
		const imports = [...src.matchAll(/^import\\s+.*from\\s+["']([^"']+)["']/gm)].map(m => m[1]);
		const fns = [...src.matchAll(/export\\s+(?:async\\s+)?function\\s+(?<fn>\\w+)/g)].map(m => m.groups.fn);
		const replaced = "alpha-12 beta-34".replaceAll(/(?<word>[a-z]+)-(?<num>\\d{2})/g, "$<num>:$1");
		const cbReplaced = "a=1,b=2".replace(/([a-z])=(\\d)/g, (m, k, v) => k.toUpperCase() + ":" + v);
		const lazy = "<a>1</a><a>2</a>".match(/<.*?>/g);
		const alt = "red green blue".match(/red|blue/g);
		const splitCap = "a,b;c".split(/([,;])/);
		return { lineCount: lines.length, imports, fns, replaced, cbReplaced, lazy, alt, splitCap };
	`);
	expect(result.value).toEqual({
		lineCount: 3,
		imports: ["./foo.ts"],
		fns: ["handleRequest", "helper"],
		replaced: "12:alpha 34:beta",
		cbReplaced: "A:1,B:2",
		lazy: ["<a>", "</a>", "<a>", "</a>"],
		alt: ["red", "blue"],
		splitCap: ["a", ",", "b", ";", "c"],
	});

	// Multi-hundred-KB source scan succeeds well within MAX_VM_STEPS.
	const bigSrc = `${Array.from({ length: 1200 }, (_, i) => `export function fn${i}() { return ${i}; }`).join("\n")}\n`;
	const bigRes = await runConfinedScript(
		`return input.match(/export\\s+(?:async\\s+)?function\\s+(\\w+)/g)?.length ?? 0;`,
		{ globals: { input: bigSrc } },
	);
	expect(bigSrc.length).toBeGreaterThan(45_000);
	expect(bigRes.value).toBe(1200);

	// Stateful exec / test / lastIndex across global and sticky flags plus Codex edge cases.
	const execRes = await runConfinedScript(`
		const rx = /(a|aa)+b/;
		const g = /(a+)+/g;
		const hits = [];
		let m;
		while ((m = g.exec("aa-a")) !== null) hits.push([m[0], m.index, g.lastIndex]);
		const cleared = "ab".replace(/(?:(?<x>a)|b)+/, "[$1:$<x>]");
		const folded = /(?:[É]x)+/i.test("éx");
		const stickySplit = "xababz".split(/(?:ab)+/y);
		const stickyMatch = (() => {
			const s = /ab/y;
			s.lastIndex = 2;
			return ["xxab".match(s)?.[0], s.lastIndex];
		})();
		const unterminatedNamed = "x".replace(/(?<g>x)/, "$<".repeat(50));
		let eagerMatchAllErr = false;
		try { "abc".matchAll(/a/); } catch { eagerMatchAllErr = true; }
		return {
			matched: rx.test("aaab"),
			hits,
			cleared,
			folded,
			stickySplit,
			stickyMatch,
			unterminatedLen: unterminatedNamed.length,
			eagerMatchAllErr,
		};
	`);
	expect(execRes.value).toEqual({
		matched: true,
		hits: [
			["aa", 0, 2],
			["a", 3, 4],
		],
		cleared: "[:]",
		folded: true,
		stickySplit: ["x", "z"],
		stickyMatch: ["ab", 4],
		unterminatedLen: 100,
		eagerMatchAllErr: true,
	});

	// ReDoS adversarial patterns run in linear time via PikeVM without hanging (deterministic step budget check).
	for (const pattern of ["(a+)+$", "(\\w+\\s?)+b", "(a|aa)+b", "^(a*)*$"]) {
		const adversarial = `${"a".repeat(2000)}!`;
		const res = await runConfinedScript(
			`return new RegExp(${JSON.stringify(pattern)}).test(${JSON.stringify(adversarial)});`,
		);
		expect(res.value).toBe(false);
		expect(res.steps).toBeLessThan(50_000);
	}

	await expect(runConfinedScript('return /cat/.test("catalogue");', { maxSteps: 25 })).rejects.toThrow(/step limit/);
	await expect(runConfinedScript('return new RegExp("(a)\\\\1");')).rejects.toThrow(/backreference|unsupported/i);
	await expect(runConfinedScript('return new RegExp("(?=a+)");')).rejects.toThrow(
		/quantified lookaround|unsupported/i,
	);
	await expect(runConfinedScript('return new RegExp("a{50000}");')).rejects.toThrow(/limit exceeded/i);
});

it("flattens repeated references in order, bounds visits, and rejects cyclic traversal", async () => {
	const result = await runConfinedScript(
		'const names=["a",,"b"];const rows=[names,names];return [rows.flat(),rows.join("|")];',
	);
	expect(result.value).toEqual([["a", "b", "a", "b"], "a,,b|a,,b"]);
	await expect(
		runConfinedScript("const row=[1,2]; return [row,row,row].flat();", { maxAllocations: 11 }),
	).rejects.toThrow(/allocation limit/);
	await expect(runConfinedScript("const row=[]; row.push(row); return row.flat(Infinity);")).rejects.toThrow(
		/cyclic/i,
	);
});

it("checks UTF-8 string growth during joins, replacement and template evaluation", async () => {
	for (const code of [
		'return ["é","é","é"].join("");',
		'return "abc".replaceAll("", "é");',
		"return `ééé`;",
		`return \`é\${"é"}é\`;`,
		`return \`é\${await "é"}é\`;`,
	]) {
		await expect(runConfinedScript(code, { maxStringBytes: 5 })).rejects.toThrow(/maximum size/);
	}
});

it("serializes shared JSON subtrees under traversal and byte limits with standard formatting", async () => {
	const code = "const row={ok:true};const rows=[row,row];return JSON.stringify(rows,null,2);";
	const shared = { ok: true };
	expect(() => boundedJson([shared, shared], { maxBytes: 100, maxNodes: 4 })).toThrow(/traversal limit/);
	expect((await runConfinedScript(code)).value).toBe(JSON.stringify([{ ok: true }, { ok: true }], null, 2));
	await expect(runConfinedScript(code, { maxStringBytes: 18 })).rejects.toThrow(/maximum size/);
});

it("observes async VM callback rejections in forEach and Promise executors without unhandledRejection", async () => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	try {
		const res = await runConfinedScript(`
			[1, 2].forEach(async () => { throw new Error("foreach-boom"); });
			new Promise(async () => { throw new Error("executor-boom"); });
			return "ok";
		`);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(res.value).toBe("ok");
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

it("charges allocation budget for collection copies, spread, and rest destructuring", async () => {
	await expect(
		runConfinedScript('const big={}; for (let i=0;i<60;i++) big["k"+i]=i; return Object.entries(big);', {
			maxAllocations: 80,
		}),
	).rejects.toThrow(/allocation limit/i);
	await expect(
		runConfinedScript(
			'const big={}; for (let i=0;i<60;i++) big["k"+i]=i; const copy={...big}; return Object.keys(copy).length;',
			{ maxAllocations: 80 },
		),
	).rejects.toThrow(/allocation limit/i);
	await expect(
		runConfinedScript("const arr=Array.from({length:60},(_,i)=>i); const [head,...tail]=arr; return tail.length;", {
			maxAllocations: 80,
		}),
	).rejects.toThrow(/allocation limit/i);
});

it("bounds unary numeric coercion and custom sort comparators on nested shared-descendant arrays", async () => {
	await expect(
		runConfinedScript("let x=[1,2]; for (let i=0;i<16;i++) x=[x,x]; return +x;", { maxSteps: 500 }),
	).rejects.toThrow(/step limit/i);
	await expect(
		runConfinedScript("let x=[1,2]; for (let i=0;i<16;i++) x=[x,x]; return [[1],[2]].sort(() => x).length;", {
			maxSteps: 500,
		}),
	).rejects.toThrow(/step limit/i);
});

it("bounds expanding Unicode case folding and normalization under maxStringBytes", async () => {
	await expect(runConfinedScript('return "ß".repeat(400).toUpperCase();', { maxStringBytes: 600 })).rejects.toThrow(
		/String size limit exceeded|maximum size/i,
	);
	await expect(
		runConfinedScript('return "\\u00e9".repeat(400).normalize("NFD");', { maxStringBytes: 900 }),
	).rejects.toThrow(/String size limit exceeded|maximum size/i);
});

it("enforces MAX_PARSE_DEPTH on long unary and right-associative exponentiation chains", async () => {
	const unary = `${"- ".repeat(120)}1`;
	const power = `${Array.from({ length: 120 }, () => "2").join("**")}`;
	await expect(runConfinedScript(`return ${unary};`)).rejects.toThrow(/nesting depth/i);
	await expect(runConfinedScript(`return ${power};`)).rejects.toThrow(/nesting depth/i);
});

it("bounds Date(x) and URLSearchParams({k:x}) coercion and requires new for Promise()", async () => {
	await expect(
		runConfinedScript("let x=[1,2]; for (let i=0;i<16;i++) x=[x,x]; return new Date(x);", { maxSteps: 500 }),
	).rejects.toThrow(/step limit/i);
	await expect(
		runConfinedScript("let x=[1,2]; for (let i=0;i<16;i++) x=[x,x]; return new URLSearchParams({k:x}).toString();", {
			maxSteps: 500,
		}),
	).rejects.toThrow(/step limit/i);
	await expect(runConfinedScript("return Promise(() => {});")).rejects.toThrow(/requires 'new'/i);
});
