/**
 * Confined global environment, JSON/clone sanitization, and console formatting for CodeMode VM.
 */

import { boundedJson } from "./bounded-json.ts";
import {
	assertAllowedPropertyKey,
	BLOCKED_PROPERTY_KEYS,
	type BuiltinsBudget,
	callCallableSync,
	createNullObject,
	getMemberProperty,
	invokeBuiltinMethod,
	isVMClosure,
	isVMHostFn,
	makeHostFn,
	promiseValue,
	toPropertyKey,
	VM_CLOSURE_BRAND,
	VM_CLOSURE_CALL,
	VM_CTOR_CLASS,
	type VMClosure,
	type VMHostFn,
	writeMemberProperty,
} from "./builtins-methods.ts";
import { exceedsUtf8Limit } from "./lexer.ts";
import {
	CodeModeLimitError,
	CodeModeRuntimeError,
	ToolCancelledError,
	ToolError,
	type ToolErrorKind,
	ToolFailedError,
	ToolLimitError,
	ToolRefusedError,
} from "./limits.ts";
import { BoundedText, safeRegExp, scriptNumber, scriptString } from "./native-bounds.ts";

export {
	assertAllowedPropertyKey,
	BLOCKED_PROPERTY_KEYS,
	type BuiltinsBudget,
	callCallableSync,
	createNullObject,
	getMemberProperty,
	invokeBuiltinMethod,
	isVMClosure,
	isVMHostFn,
	toPropertyKey,
	VM_CLOSURE_BRAND,
	VM_CLOSURE_CALL,
	VM_CTOR_CLASS,
	type VMClosure,
	type VMHostFn,
};

export function createSafeRegExp(pattern: string, flags: string, budget: BuiltinsBudget): RegExp {
	budget.trackAlloc(1);
	return safeRegExp(pattern, flags);
}

function sanitizeJsonValue(value: unknown, budget: BuiltinsBudget, depth = 0): unknown {
	if (value === null || typeof value !== "object") return value;
	if (depth > 256) throw new CodeModeLimitError("JSON nesting depth exceeded");
	budget.trackAlloc(Array.isArray(value) ? value.length + 1 : 1);
	if (Array.isArray(value)) {
		const out = new Array<unknown>(value.length);
		for (let i = 0; i < value.length; i++) out[i] = sanitizeJsonValue(value[i], budget, depth + 1);
		return out;
	}
	const out = createNullObject();
	for (const key of Object.keys(value)) {
		assertAllowedPropertyKey(key);
		out[key] = sanitizeJsonValue((value as Record<string, unknown>)[key], budget, depth + 1);
	}
	return out;
}

function clonePlainData(value: unknown, budget: BuiltinsBudget, seen: WeakMap<object, unknown>): unknown {
	if (value === null || typeof value !== "object") return value;
	if (isVMClosure(value) || isVMHostFn(value)) {
		throw new CodeModeRuntimeError("Functions cannot be cloned by structuredClone");
	}
	const existing = seen.get(value);
	if (existing !== undefined) return existing;

	budget.trackAlloc(1);
	if (value instanceof Date) return new Date(value.getTime());
	if (value instanceof RegExp) return safeRegExp(value.source, value.flags);
	if (value instanceof Map) {
		const m = new Map<unknown, unknown>();
		seen.set(value, m);
		for (const [k, v] of value.entries()) m.set(clonePlainData(k, budget, seen), clonePlainData(v, budget, seen));
		return m;
	}
	if (value instanceof Set) {
		const s = new Set<unknown>();
		seen.set(value, s);
		for (const item of value.values()) s.add(clonePlainData(item, budget, seen));
		return s;
	}
	if (Array.isArray(value)) {
		const arr: unknown[] = new Array(value.length);
		seen.set(value, arr);
		for (let i = 0; i < value.length; i++) arr[i] = clonePlainData(value[i], budget, seen);
		return arr;
	}
	const obj = createNullObject();
	seen.set(value, obj);
	for (const key of Object.keys(value)) {
		assertAllowedPropertyKey(key);
		obj[key] = clonePlainData((value as Record<string, unknown>)[key], budget, seen);
	}
	return obj;
}

export function formatConsoleLine(args: readonly unknown[], byteLimit: number): string | undefined {
	const out = new BoundedText(byteLimit);
	const seen = new Set<object>();
	const write = (value: unknown, depth: number) => {
		if (typeof value === "string") {
			if (value.length > byteLimit) throw new CodeModeLimitError("Console output limit exceeded");
			out.append(depth ? JSON.stringify(value) : value);
		} else if (isVMClosure(value) || isVMHostFn(value) || typeof value === "function")
			out.append(`[Function${value.name ? `: ${value.name}` : ""}]`);
		else if (value === null || typeof value !== "object") out.append(String(value));
		else if (value instanceof Date) out.append(Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString());
		else if (value instanceof RegExp || value instanceof Error) out.append(value.toString());
		else if (seen.has(value)) out.append("[Circular]");
		else if (depth >= 4) out.append(Array.isArray(value) ? "[Array]" : "[Object]");
		else {
			seen.add(value);
			const array = Array.isArray(value);
			const map = value instanceof Map;
			const set = value instanceof Set;
			out.append(array ? "[" : map || set ? `${map ? "Map" : "Set"}(${value.size}) {` : "{");
			const entries = array || map || set ? value.entries() : Object.entries(value);
			let count = 0;
			for (const [key, item] of entries) {
				if (count) out.append(", ");
				if (++count > 50) {
					out.append("...");
					break;
				}
				if (map) {
					write(key, depth + 1);
					out.append(" => ");
				} else if (!array && !set) {
					out.append(String(key));
					out.append(": ");
				}
				write(item, depth + 1);
			}
			out.append(array ? "]" : "}");
			seen.delete(value);
		}
	};
	try {
		for (const [index, arg] of args.entries()) {
			if (index) out.append(" ");
			write(arg, 0);
		}
		return out.finish();
	} catch (error) {
		if (error instanceof CodeModeLimitError) return undefined;
		throw error;
	}
}

function inspectOwnKeys(obj: unknown): string[] {
	if (obj === null || obj === undefined) {
		throw new CodeModeRuntimeError("Cannot convert undefined or null to object");
	}
	if (typeof obj !== "object") return [];
	const keys = Object.keys(obj);
	for (const k of keys) assertAllowedPropertyKey(k);
	return keys;
}

function readDateArgs(
	args: readonly unknown[],
	budget: BuiltinsBudget,
): [number, number, number, number, number, number, number] {
	return [
		scriptNumber(args[0], budget),
		scriptNumber(args[1] ?? 0, budget),
		args[2] !== undefined ? scriptNumber(args[2], budget) : 1,
		args[3] !== undefined ? scriptNumber(args[3], budget) : 0,
		args[4] !== undefined ? scriptNumber(args[4], budget) : 0,
		args[5] !== undefined ? scriptNumber(args[5], budget) : 0,
		args[6] !== undefined ? scriptNumber(args[6], budget) : 0,
	];
}

function createPromiseFromExecutor(args: readonly unknown[], budget?: BuiltinsBudget): Promise<unknown> {
	if (budget) budget.trackAlloc(1);
	const executor = args[0];
	return new Promise((resolve, reject) => {
		callCallableSync(executor, undefined, [
			makeHostFn("resolve", (_rt, rArgs) => resolve(promiseValue(rArgs[0]))),
			makeHostFn("reject", (_rt, rArgs) => reject(rArgs[0])),
		]);
	});
}

export function createSafeGlobals(budget: BuiltinsBudget): Record<string, unknown> {
	const globals = createNullObject();

	const makeLog = (level: string) =>
		makeHostFn(level, (_t, args) => {
			budget.writeLog(level, args);
			return undefined;
		});

	const safeConsole = createNullObject();
	for (const lvl of ["log", "info", "warn", "error", "debug"]) safeConsole[lvl] = makeLog(lvl);
	globals.console = safeConsole;

	const safeJson = createNullObject();
	safeJson.parse = makeHostFn("parse", (_t, args) => {
		const text = scriptString(args[0] ?? "", budget);
		if (exceedsUtf8Limit(text, 8 * 1024 * 1024)) throw new CodeModeLimitError("JSON input exceeds string limit");
		const reviver = args[1];
		budget.trackWork(text.length + 1);
		const sanitized = sanitizeJsonValue(JSON.parse(text), budget);
		if (reviver !== undefined && (isVMClosure(reviver) || isVMHostFn(reviver) || typeof reviver === "function")) {
			const walk = (holder: Record<string, unknown>, key: string): unknown => {
				const val = holder[key];
				if (val !== null && typeof val === "object") {
					for (const k of Object.keys(val)) {
						assertAllowedPropertyKey(k);
						const rev = walk(val as Record<string, unknown>, k);
						if (rev === undefined) delete (val as Record<string, unknown>)[k];
						else (val as Record<string, unknown>)[k] = rev;
					}
				}
				return callCallableSync(reviver, holder, [key, val]);
			};
			const root = createNullObject();
			root[""] = sanitized;
			return walk(root, "");
		}
		return sanitized;
	});
	safeJson.stringify = makeHostFn("stringify", (_t, args) => {
		const replacer = args[1];
		const replace =
			isVMClosure(replacer) || isVMHostFn(replacer) || typeof replacer === "function"
				? (holder: object, key: string, value: unknown) => callCallableSync(replacer, holder, [key, value])
				: undefined;
		const keys = Array.isArray(replacer)
			? [...new Set(replacer.filter((key) => typeof key === "number" || typeof key === "string").map(String))]
			: undefined;
		return boundedJson(args[0], {
			maxBytes: budget.maxStringBytes,
			maxNodes: budget.maxAllocations,
			trackWork: (count) => budget.trackWork(count),
			replace,
			keys,
			space: args[2] as string | number | undefined,
		});
	});
	globals.JSON = safeJson;

	const safeMath = createNullObject();
	for (const key of Object.getOwnPropertyNames(Math)) {
		const val = (Math as unknown as Record<string, unknown>)[key];
		safeMath[key] =
			typeof val === "function"
				? makeHostFn(key, (_t, args) =>
						Reflect.apply(
							val,
							Math,
							args.map((v) => scriptNumber(v, budget)),
						),
					)
				: val;
	}
	globals.Math = safeMath;

	const objectCtor = (args: readonly unknown[]) => {
		if (args[0] === undefined || args[0] === null) {
			budget.trackAlloc(1);
			return createNullObject();
		}
		return args[0];
	};
	globals.Object = makeHostFn("Object", (_t, args) => objectCtor(args), {
		construct: objectCtor,
		props: {
			keys: makeHostFn("keys", (_t, args) => {
				const keys = inspectOwnKeys(args[0]);
				budget.trackAlloc(1 + keys.length);
				return keys;
			}),
			values: makeHostFn("values", (_t, args) => {
				const keys = inspectOwnKeys(args[0]);
				budget.trackAlloc(1 + keys.length);
				const obj = args[0] as Record<string, unknown>;
				return keys.map((k) => obj[k]);
			}),
			entries: makeHostFn("entries", (_t, args) => {
				const keys = inspectOwnKeys(args[0]);
				budget.trackAlloc(1 + keys.length * 2);
				const obj = args[0] as Record<string, unknown>;
				return keys.map((k) => [k, obj[k]]);
			}),
			fromEntries: makeHostFn("fromEntries", (_t, args) => {
				budget.trackAlloc(1);
				const out = createNullObject();
				for (const pair of args[0] as Iterable<[unknown, unknown]>) {
					if (pair === null || typeof pair !== "object") {
						throw new CodeModeRuntimeError("Iterator value is not an entry object");
					}
					budget.trackAlloc(1);
					out[toPropertyKey((pair as [unknown, unknown])[0], budget)] = (pair as [unknown, unknown])[1];
				}
				return out;
			}),
			assign: makeHostFn("assign", (_t, args) => {
				const target = args[0];
				if (target === null || typeof target !== "object") {
					throw new CodeModeRuntimeError("Cannot convert undefined or null to object");
				}
				for (let i = 1; i < args.length; i++) {
					const src = args[i];
					if (src === null || src === undefined) continue;
					const keys = inspectOwnKeys(src);
					budget.trackAlloc(keys.length);
					for (const key of keys) {
						writeMemberProperty(target, key, (src as Record<string, unknown>)[key], budget);
					}
				}
				return target;
			}),
			hasOwn: makeHostFn("hasOwn", (_t, args) => {
				const obj = args[0];
				if (obj === null || obj === undefined) {
					throw new CodeModeRuntimeError("Cannot convert undefined or null to object");
				}
				const key = toPropertyKey(args[1], budget);
				return typeof obj === "object" && Object.hasOwn(obj, key);
			}),
			is: makeHostFn("is", (_t, args) => Object.is(args[0], args[1])),
		},
	});

	const makeArrayCtor = (args: readonly unknown[]): unknown[] => {
		if (args.length === 1 && typeof args[0] === "number") {
			const len = args[0];
			if (!Number.isInteger(len) || len < 0) throw new CodeModeRuntimeError("Invalid array length");
			if (len > budget.maxAllocations) throw new CodeModeLimitError("Allocation limit exceeded");
			budget.trackAlloc(Math.max(1, len));
			return new Array(len);
		}
		budget.trackAlloc(1);
		return [...args];
	};
	globals.Array = makeHostFn("Array", (_t, args) => makeArrayCtor(args), {
		construct: makeArrayCtor,
		ctorClass: Array,
		props: {
			isArray: makeHostFn("isArray", (_t, args) => Array.isArray(args[0])),
			of: makeHostFn("of", (_t, args) => {
				budget.trackAlloc(1);
				return [...args];
			}),
			from: makeHostFn("from", (_t, args) => {
				budget.trackAlloc(1);
				const src = args[0] as Iterable<unknown> | ArrayLike<unknown>;
				const mapFn = args[1];
				const thisArg = args[2];
				if (src != null && typeof (src as Iterable<unknown>)[Symbol.iterator] !== "function") {
					budget.trackAlloc(Math.max(0, Math.trunc(Number((src as ArrayLike<unknown>).length)) || 0));
					return mapFn === undefined
						? Array.from(src)
						: Array.from(src, (v, i) => callCallableSync(mapFn, thisArg, [v, i]));
				}
				return Array.from(src, (v, i) => {
					budget.trackAlloc(1);
					return mapFn === undefined ? v : callCallableSync(mapFn, thisArg, [v, i]);
				});
			}),
		},
	});

	globals.Number = makeHostFn("Number", (_t, args) => (args.length === 0 ? 0 : scriptNumber(args[0], budget)), {
		props: {
			isFinite: makeHostFn("isFinite", (_t, args) => Number.isFinite(args[0])),
			isInteger: makeHostFn("isInteger", (_t, args) => Number.isInteger(args[0])),
			isNaN: makeHostFn("isNaN", (_t, args) => Number.isNaN(args[0])),
			isSafeInteger: makeHostFn("isSafeInteger", (_t, args) => Number.isSafeInteger(args[0])),
			parseFloat: makeHostFn("parseFloat", (_t, args) => Number.parseFloat(scriptString(args[0], budget))),
			parseInt: makeHostFn("parseInt", (_t, args) =>
				Number.parseInt(
					scriptString(args[0], budget),
					args[1] !== undefined ? scriptNumber(args[1], budget) : undefined,
				),
			),
			MAX_SAFE_INTEGER: Number.MAX_SAFE_INTEGER,
			MIN_SAFE_INTEGER: Number.MIN_SAFE_INTEGER,
			MAX_VALUE: Number.MAX_VALUE,
			MIN_VALUE: Number.MIN_VALUE,
			EPSILON: Number.EPSILON,
			NaN: Number.NaN,
			POSITIVE_INFINITY: Number.POSITIVE_INFINITY,
			NEGATIVE_INFINITY: Number.NEGATIVE_INFINITY,
		},
	});

	globals.String = makeHostFn(
		"String",
		(_t, args) => (args.length === 0 ? "" : budget.trackString(scriptString(args[0], budget))),
		{
			props: {
				fromCharCode: makeHostFn("fromCharCode", (_t, args) =>
					budget.trackString(String.fromCharCode(...args.map((v) => scriptNumber(v, budget)))),
				),
				fromCodePoint: makeHostFn("fromCodePoint", (_t, args) =>
					budget.trackString(String.fromCodePoint(...args.map((v) => scriptNumber(v, budget)))),
				),
				raw: makeHostFn("raw", (_t, args) => {
					const raw = (args[0] as { raw?: unknown })?.raw;
					if (!Array.isArray(raw)) throw new CodeModeRuntimeError("String.raw requires an array of raw strings");
					const out = new BoundedText(budget.maxStringBytes);
					for (let i = 0; i < raw.length; i++) {
						budget.trackWork(1);
						out.append(scriptString(raw[i], budget));
						if (i + 1 < raw.length && i + 1 < args.length) out.append(scriptString(args[i + 1], budget));
					}
					return out.finish();
				}),
			},
		},
	);
	globals.Boolean = makeHostFn("Boolean", (_t, args) => Boolean(args[0]));

	const makeRegExp = (args: readonly unknown[]) => {
		const pattern =
			args[0] instanceof RegExp ? args[0].source : args[0] === undefined ? "" : scriptString(args[0], budget);
		const flags =
			args[1] !== undefined ? scriptString(args[1], budget) : args[0] instanceof RegExp ? args[0].flags : "";
		return createSafeRegExp(pattern, flags, budget);
	};
	globals.RegExp = makeHostFn("RegExp", (_t, args) => makeRegExp(args), { construct: makeRegExp, ctorClass: RegExp });

	globals.Map = makeHostFn(
		"Map",
		() => {
			throw new CodeModeRuntimeError("Constructor Map requires 'new'");
		},
		{
			construct: (args) => {
				budget.trackAlloc(1);
				const map = new Map<unknown, unknown>();
				for (const [key, value] of (args[0] ?? []) as Iterable<[unknown, unknown]>) {
					budget.trackAlloc(1);
					map.set(key, value);
				}
				return map;
			},
			ctorClass: Map,
		},
	);

	globals.Set = makeHostFn(
		"Set",
		() => {
			throw new CodeModeRuntimeError("Constructor Set requires 'new'");
		},
		{
			construct: (args) => {
				budget.trackAlloc(1);
				const set = new Set<unknown>();
				for (const value of (args[0] ?? []) as Iterable<unknown>) {
					budget.trackAlloc(1);
					set.add(value);
				}
				return set;
			},
			ctorClass: Set,
		},
	);

	globals.Date = makeHostFn("Date", () => new Date().toString(), {
		construct: (args) => {
			budget.trackAlloc(1);
			if (args.length === 0) return new Date();
			if (args.length === 1) {
				const arg = args[0];
				const coerced =
					typeof arg === "number" || typeof arg === "string" || arg instanceof Date || arg == null
						? arg
						: scriptString(arg, budget);
				return new Date(coerced as string | number | Date);
			}
			return new Date(...readDateArgs(args, budget));
		},
		ctorClass: Date,
		props: {
			now: makeHostFn("now", () => Date.now()),
			parse: makeHostFn("parse", (_t, args) => Date.parse(scriptString(args[0], budget))),
			UTC: makeHostFn("UTC", (_t, args) => Date.UTC(...readDateArgs(args, budget))),
		},
	});

	const promiseList = (value: unknown) =>
		Array.from(value as Iterable<unknown>, (item) => {
			budget.trackAlloc(1);
			return promiseValue(item);
		});
	globals.Promise = makeHostFn(
		"Promise",
		() => {
			throw new CodeModeRuntimeError("Constructor Promise requires 'new'");
		},
		{
			construct: (args) => createPromiseFromExecutor(args, budget),
			ctorClass: Promise,
			props: {
				all: makeHostFn("all", (_t, args) => Promise.all(promiseList(args[0]))),
				allSettled: makeHostFn("allSettled", (_t, args) => Promise.allSettled(promiseList(args[0]))),
				race: makeHostFn("race", (_t, args) => Promise.race(promiseList(args[0]))),
				any: makeHostFn("any", (_t, args) => Promise.any(promiseList(args[0]))),
				resolve: makeHostFn("resolve", (_t, args) => Promise.resolve(promiseValue(args[0]))),
				reject: makeHostFn("reject", (_t, args) => Promise.reject(args[0])),
			},
		},
	);

	globals.URL = makeHostFn(
		"URL",
		() => {
			throw new CodeModeRuntimeError("Constructor URL requires 'new'");
		},
		{
			construct: (args) => {
				budget.trackAlloc(1);
				return args.length > 1
					? new URL(scriptString(args[0], budget), scriptString(args[1], budget))
					: new URL(scriptString(args[0], budget));
			},
			ctorClass: URL,
		},
	);

	globals.URLSearchParams = makeHostFn(
		"URLSearchParams",
		() => {
			throw new CodeModeRuntimeError("Constructor URLSearchParams requires 'new'");
		},
		{
			construct: (args) => {
				budget.trackAlloc(1);
				const input = args[0];
				if (input === undefined) return new URLSearchParams();
				if (typeof input === "string") {
					budget.trackWork(input.length + 1);
					for (let i = 0; i < input.length; i++) if (input[i] === "&") budget.trackAlloc(1);
					return new URLSearchParams(input);
				}
				if (input instanceof URLSearchParams) return new URLSearchParams(input);
				if (Array.isArray(input)) {
					budget.trackAlloc(input.length);
					const pairs: [string, string][] = [];
					for (const pair of input) {
						budget.trackWork(1);
						if (!Array.isArray(pair) || pair.length !== 2) {
							throw new CodeModeRuntimeError("URLSearchParams tuple entries must have length 2");
						}
						budget.trackAlloc(1);
						pairs.push([scriptString(pair[0], budget), scriptString(pair[1], budget)]);
					}
					return new URLSearchParams(pairs);
				}
				if (typeof input === "object" && input !== null) {
					const keys = inspectOwnKeys(input);
					budget.trackAlloc(keys.length);
					const src = input as Record<string, unknown>;
					const entries: [string, string][] = [];
					for (const key of keys) {
						budget.trackWork(1);
						entries.push([key, scriptString(src[key], budget)]);
					}
					return new URLSearchParams(entries);
				}
				return new URLSearchParams(scriptString(input, budget));
			},
			ctorClass: URLSearchParams,
		},
	);

	globals.encodeURIComponent = makeHostFn("encodeURIComponent", (_t, args) =>
		budget.trackString(encodeURIComponent(scriptString(args[0], budget))),
	);
	globals.decodeURIComponent = makeHostFn("decodeURIComponent", (_t, args) =>
		budget.trackString(decodeURIComponent(scriptString(args[0], budget))),
	);
	globals.encodeURI = makeHostFn("encodeURI", (_t, args) =>
		budget.trackString(encodeURI(scriptString(args[0], budget))),
	);
	globals.decodeURI = makeHostFn("decodeURI", (_t, args) =>
		budget.trackString(decodeURI(scriptString(args[0], budget))),
	);
	globals.parseInt = makeHostFn("parseInt", (_t, args) =>
		Number.parseInt(scriptString(args[0], budget), args[1] !== undefined ? scriptNumber(args[1], budget) : undefined),
	);
	globals.parseFloat = makeHostFn("parseFloat", (_t, args) => Number.parseFloat(scriptString(args[0], budget)));
	globals.isNaN = makeHostFn("isNaN", (_t, args) => Number.isNaN(scriptNumber(args[0], budget)));
	globals.isFinite = makeHostFn("isFinite", (_t, args) => Number.isFinite(scriptNumber(args[0], budget)));
	globals.structuredClone = makeHostFn("structuredClone", (_t, args) =>
		clonePlainData(args[0], budget, new WeakMap()),
	);

	const registerCtor = (
		name: string,
		factory: (args: readonly unknown[]) => unknown,
		ctorClass: abstract new (...args: never[]) => unknown,
		alias?: string,
	) => {
		const wrapped = (args: readonly unknown[]) => {
			budget.trackAlloc(1);
			return factory(args);
		};
		const fn = makeHostFn(name, (_t, args) => wrapped(args), { construct: wrapped, ctorClass });
		globals[name] = fn;
		if (alias) globals[alias] = fn;
	};

	for (const [name, Ctor] of [
		["Error", Error],
		["TypeError", TypeError],
		["RangeError", RangeError],
		["SyntaxError", SyntaxError],
	] as const) {
		registerCtor(name, (args) => new Ctor(args[0] === undefined ? "" : scriptString(args[0], budget)), Ctor);
	}

	registerCtor(
		"ToolError",
		(args) =>
			new ToolError(
				scriptString(args[0] ?? "tool", budget),
				(args[1] as ToolErrorKind) ?? "error",
				scriptString(args[2] ?? "", budget),
			),
		ToolError,
	);
	for (const [name, Ctor, alias] of [
		["ToolRefused", ToolRefusedError, "ToolRefusedError"],
		["ToolFailed", ToolFailedError, "ToolFailedError"],
		["ToolLimit", ToolLimitError, "ToolLimitError"],
		["ToolCancelled", ToolCancelledError, "ToolCancelledError"],
	] as const) {
		registerCtor(
			name,
			(args) => new Ctor(scriptString(args[0] ?? "tool", budget), scriptString(args[1] ?? "", budget)),
			Ctor,
			alias,
		);
	}

	globals.undefined = undefined;
	globals.NaN = Number.NaN;
	globals.Infinity = Number.POSITIVE_INFINITY;
	return globals;
}
