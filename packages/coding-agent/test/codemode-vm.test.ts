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

it("matches fixed-width and terminal-repeat patterns within the VM work budget", async () => {
	const result = await runConfinedScript(
		`return [ /^[A-Z]+$/.test("ABC"), "a11b22".match(/\\d+/g), "cat".replace(/at/, "[$&]") ];`,
	);
	expect(result.value).toEqual([true, ["11", "22"], "c[at]"]);
	await expect(runConfinedScript('return /cat/.test("catalogue");', { maxSteps: 25 })).rejects.toThrow(/step limit/);
	for (const pattern of ["(cat)", "red|blue", "(?=red)", "a{2}"]) {
		await expect(runConfinedScript(`return new RegExp(${JSON.stringify(pattern)});`)).rejects.toThrow(/unsupported/i);
	}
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

it("checks string growth during joins and replacement, including UTF-8", async () => {
	for (const code of ['return ["é","é","é"].join("");', 'return "abc".replaceAll("", "é");']) {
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
