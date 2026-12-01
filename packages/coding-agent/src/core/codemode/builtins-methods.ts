/**
 * Prototype-safe property access, callable primitives, RegExp safety checks, and built-in method dispatch for CodeMode VM.
 */

import { utf8ByteLength } from "./lexer.ts";
import { CodeModeLimitError, CodeModeRuntimeError, CodeModeSecurityError } from "./limits.ts";
import {
	BoundedText,
	boundedJoin,
	chargeRegExp,
	safeRegExp,
	scriptNumber,
	scriptString,
	transformBoundedString,
	walkArray,
} from "./native-bounds.ts";

export const BLOCKED_PROPERTY_KEYS = new Set([
	"__proto__",
	"prototype",
	"constructor",
	"__defineGetter__",
	"__defineSetter__",
	"__lookupGetter__",
	"__lookupSetter__",
]);

export const VM_CLOSURE_BRAND = Symbol("CodeModeVMClosure");
export const VM_CLOSURE_CALL = Symbol("CodeModeVMClosureCall");
export const VM_HOST_FN_BRAND = Symbol("CodeModeHostFn");
export const VM_CTOR_CLASS = Symbol("CodeModeCtorClass");

export type NullRecord = Record<string, unknown> & Record<symbol, unknown>;

export interface VMClosure {
	readonly [VM_CLOSURE_BRAND]: true;
	readonly [VM_CLOSURE_CALL]: (thisArg: unknown, args: readonly unknown[]) => unknown;
	readonly name: string | null;
	readonly length: number;
	readonly async: boolean;
}

export interface VMHostFn {
	readonly [VM_HOST_FN_BRAND]: true;
	readonly [VM_CTOR_CLASS]?: abstract new (...args: never[]) => unknown;
	readonly name: string;
	readonly call: (thisArg: unknown, args: readonly unknown[]) => unknown;
	readonly construct?: (args: readonly unknown[]) => unknown;
	readonly props: Record<string, unknown>;
}

export interface BuiltinsBudget {
	readonly maxStringBytes: number;
	trackWork(count: number): void;
	trackAlloc(count?: number): void;
	trackString(text: string): string;
	writeLog(level: string, args: readonly unknown[]): void;
	readonly maxAllocations: number;
}

// A promise returned to script is a value. Only an explicit await suspends evaluation of
// subsequent expressions (including siblings in an array passed to Promise.all).
const scriptPromises = new WeakMap<object, Promise<unknown>>();
export function scriptValue(value: unknown): unknown {
	if (!(value instanceof Promise)) return value;
	const handle: object = Object.freeze(Object.create(null));
	scriptPromises.set(handle, value);
	// Rejections belong to the script's await/catch, never the surrounding Node process.
	void value.catch(() => {});
	return handle;
}

export function promiseValue(value: unknown): unknown {
	return typeof value === "object" && value !== null ? (scriptPromises.get(value) ?? value) : value;
}

export function isVMClosure(value: unknown): value is VMClosure {
	return typeof value === "object" && value !== null && VM_CLOSURE_BRAND in value;
}

export function isVMHostFn(value: unknown): value is VMHostFn {
	return typeof value === "object" && value !== null && VM_HOST_FN_BRAND in value;
}

export function assertAllowedPropertyKey(key: string): string {
	if (BLOCKED_PROPERTY_KEYS.has(key)) {
		throw new CodeModeSecurityError(`Access to blocked property '${key}' is forbidden`);
	}
	return key;
}

export function toPropertyKey(key: unknown, budget: BuiltinsBudget): string {
	return assertAllowedPropertyKey(scriptString(key, budget));
}

export function createNullObject(): NullRecord {
	return Object.create(null) as NullRecord;
}

export function callCallableSync(fn: unknown, thisArg: unknown, args: readonly unknown[]): unknown {
	let result: unknown;
	if (isVMClosure(fn)) result = fn[VM_CLOSURE_CALL](thisArg, args);
	else if (isVMHostFn(fn)) result = fn.call(thisArg, args);
	else if (typeof fn === "function") result = Reflect.apply(fn, thisArg, args as unknown[]);
	else throw new CodeModeRuntimeError("Value is not callable");
	// Prevent discarded async callback/executor rejections from reaching Node's unhandledRejection handler.
	if (result instanceof Promise) void result.catch(() => {});
	return result;
}

export function makeHostFn(
	name: string,
	call: (thisArg: unknown, args: readonly unknown[]) => unknown,
	options?: {
		construct?: (args: readonly unknown[]) => unknown;
		ctorClass?: abstract new (...args: never[]) => unknown;
		props?: Record<string, unknown>;
	},
): VMHostFn {
	const obj = createNullObject();
	obj[VM_HOST_FN_BRAND] = true;
	if (options?.ctorClass) obj[VM_CTOR_CLASS] = options.ctorClass;
	const props = createNullObject();
	if (options?.props) {
		for (const [k, v] of Object.entries(options.props)) props[k] = v;
	}
	Object.defineProperties(obj, {
		name: { value: name },
		call: { value: call },
		construct: { value: options?.construct },
		props: { value: Object.freeze(props) },
	});
	return Object.freeze(obj) as unknown as VMHostFn;
}

const ARRAY_METHODS = new Set(
	"push pop shift unshift at includes indexOf lastIndexOf join slice splice concat flat reverse toReversed toSpliced with fill keys values entries toString map flatMap filter forEach find findIndex findLast findLastIndex some every reduce reduceRight sort toSorted".split(
		" ",
	),
);

const STRING_METHODS = new Set(
	"at charAt charCodeAt codePointAt concat includes indexOf lastIndexOf startsWith endsWith slice substring trim trimStart trimEnd toLowerCase toUpperCase toLocaleLowerCase toLocaleUpperCase localeCompare normalize padStart padEnd repeat split match matchAll search replace replaceAll toString valueOf".split(
		" ",
	),
);

const COLLECTION_METHODS = new Set(
	"get set has delete clear add keys values entries forEach getAll append sort toString toJSON".split(" "),
);

const DATE_METHODS = new Set(
	"getTime getFullYear getMonth getDate getDay getHours getMinutes getSeconds getMilliseconds getUTCFullYear getUTCMonth getUTCDate getUTCDay getUTCHours getUTCMinutes getUTCSeconds getUTCMilliseconds getTimezoneOffset toISOString toDateString toTimeString toJSON toString valueOf".split(
		" ",
	),
);

function mapFilterArray(
	arr: unknown[],
	method: "map" | "flatMap" | "filter",
	args: readonly unknown[],
	budget: BuiltinsBudget,
): unknown[] {
	const cb = args[0];
	const thisArg = args[1];
	const length = arr.length;
	budget.trackAlloc(1 + length);
	if (method === "map") {
		const out = new Array<unknown>(arr.length);
		for (let i = 0; i < length; i++) {
			if (i in arr) out[i] = callCallableSync(cb, thisArg, [arr[i], i, arr]);
		}
		return out;
	}
	const out: unknown[] = [];
	for (let i = 0; i < length; i++) {
		if (!(i in arr)) continue;
		const res = callCallableSync(cb, thisArg, [arr[i], i, arr]);
		if (method === "flatMap") {
			if (Array.isArray(res)) {
				budget.trackAlloc(res.length);
				for (let j = 0; j < res.length; j++) if (Object.hasOwn(res, j)) out.push(res[j]);
			} else out.push(res);
		} else if (res) {
			out.push(arr[i]);
		}
	}
	return out;
}

function resolveArrayMethod(arr: unknown[], method: string, args: readonly unknown[], budget: BuiltinsBudget): unknown {
	switch (method) {
		case "push":
			budget.trackAlloc(args.length);
			return arr.push(...args);
		case "pop":
			return arr.pop();
		case "shift":
			return arr.shift();
		case "unshift":
			budget.trackAlloc(args.length);
			return arr.unshift(...args);
		case "at":
			return arr.at(scriptNumber(args[0] ?? 0, budget));
		case "includes":
			return arr.includes(args[0], args[1] !== undefined ? scriptNumber(args[1], budget) : undefined);
		case "indexOf":
			return arr.indexOf(args[0], args[1] !== undefined ? scriptNumber(args[1], budget) : undefined);
		case "lastIndexOf":
			return args.length > 1 ? arr.lastIndexOf(args[0], scriptNumber(args[1], budget)) : arr.lastIndexOf(args[0]);
		case "join":
			return boundedJoin(arr, args[0] === undefined ? "," : scriptString(args[0], budget), budget);
		case "slice":
			budget.trackAlloc(arr.length + 1);
			return arr.slice(
				args[0] !== undefined ? scriptNumber(args[0], budget) : undefined,
				args[1] !== undefined ? scriptNumber(args[1], budget) : undefined,
			);
		case "splice":
			budget.trackAlloc(arr.length + args.length + 1);
			if (args.length === 0) return [];
			return args.length === 1
				? arr.splice(scriptNumber(args[0], budget))
				: arr.splice(scriptNumber(args[0], budget), scriptNumber(args[1], budget), ...args.slice(2));
		case "concat":
			budget.trackAlloc(
				args.reduce<number>((size, value) => size + (Array.isArray(value) ? value.length : 1), arr.length + 1),
			);
			return arr.concat(...args);
		case "flat": {
			budget.trackAlloc(1);
			const out: unknown[] = [];
			walkArray(arr, args[0] === undefined ? 1 : Math.trunc(scriptNumber(args[0], budget)), budget, (value) => {
				budget.trackAlloc(1);
				out.push(value);
			});
			return out;
		}
		case "reverse":
			return arr.reverse();
		case "toReversed":
			budget.trackAlloc(arr.length + 1);
			return arr.toReversed();
		case "toSpliced":
			budget.trackAlloc(arr.length + args.length + 1);
			return args.length <= 1
				? arr.toSpliced(scriptNumber(args[0] ?? 0, budget))
				: arr.toSpliced(scriptNumber(args[0], budget), scriptNumber(args[1], budget), ...args.slice(2));
		case "with":
			budget.trackAlloc(arr.length + 1);
			return arr.with(scriptNumber(args[0], budget), args[1]);
		case "fill":
			budget.trackWork(arr.length);
			return arr.fill(
				args[0],
				args[1] !== undefined ? scriptNumber(args[1], budget) : undefined,
				args[2] !== undefined ? scriptNumber(args[2], budget) : undefined,
			);
		case "keys":
			return arr.keys();
		case "values":
			return arr.values();
		case "entries":
			return arr.entries();
		case "toString":
			return boundedJoin(arr, ",", budget);
		case "map":
		case "flatMap":
		case "filter":
			return mapFilterArray(arr, method, args, budget);
		case "forEach": {
			const cb = args[0];
			const thisArg = args[1];
			for (let i = 0; i < arr.length; i++) {
				if (i in arr) callCallableSync(cb, thisArg, [arr[i], i, arr]);
			}
			return undefined;
		}
		case "find":
		case "findIndex":
		case "some":
		case "every": {
			const cb = args[0];
			const thisArg = args[1];
			for (let i = 0; i < arr.length; i++) {
				if (!(i in arr)) continue;
				const matched = Boolean(callCallableSync(cb, thisArg, [arr[i], i, arr]));
				if (method === "every" && !matched) return false;
				if (method !== "every" && matched) {
					return method === "find" ? arr[i] : method === "findIndex" ? i : true;
				}
			}
			return method === "every" ? true : method === "findIndex" ? -1 : method === "some" ? false : undefined;
		}
		case "findLast":
		case "findLastIndex": {
			const cb = args[0];
			const thisArg = args[1];
			for (let i = arr.length - 1; i >= 0; i--) {
				if (i in arr && callCallableSync(cb, thisArg, [arr[i], i, arr])) {
					return method === "findLast" ? arr[i] : i;
				}
			}
			return method === "findLastIndex" ? -1 : undefined;
		}
		case "reduce":
		case "reduceRight": {
			const cb = args[0];
			const hasInit = args.length >= 2;
			const forward = method === "reduce";
			let acc: unknown = hasInit ? args[1] : undefined;
			let started = hasInit;
			for (let idx = forward ? 0 : arr.length - 1; forward ? idx < arr.length : idx >= 0; idx += forward ? 1 : -1) {
				if (!(idx in arr)) continue;
				if (!started) {
					acc = arr[idx];
					started = true;
				} else {
					acc = callCallableSync(cb, undefined, [acc, arr[idx], idx, arr]);
				}
			}
			if (!started) throw new CodeModeRuntimeError("Reduce of empty array with no initial value");
			return acc;
		}
		case "sort":
		case "toSorted": {
			const cmp = args[0];
			let target = arr;
			if (method === "toSorted") {
				budget.trackAlloc(arr.length + 1);
				target = arr.slice();
			}
			if (cmp === undefined)
				return target.sort((a, b) => {
					budget.trackWork(1);
					const left = scriptString(a, budget),
						right = scriptString(b, budget);
					return left < right ? -1 : left > right ? 1 : 0;
				});
			return target.sort((a, b) => scriptNumber(callCallableSync(cmp, undefined, [a, b]), budget));
		}
	}
	return undefined;
}

function resolveStringMethod(str: string, method: string, args: readonly unknown[], budget: BuiltinsBudget): unknown {
	switch (method) {
		case "at":
			return str.at(scriptNumber(args[0] ?? 0, budget));
		case "charAt":
			return str.charAt(scriptNumber(args[0] ?? 0, budget));
		case "charCodeAt":
			return str.charCodeAt(scriptNumber(args[0] ?? 0, budget));
		case "codePointAt":
			return str.codePointAt(scriptNumber(args[0] ?? 0, budget));
		case "concat": {
			const out = new BoundedText(budget.maxStringBytes);
			out.append(str);
			for (const arg of args) out.append(scriptString(arg, budget));
			return out.finish();
		}
		case "includes":
			return str.includes(
				scriptString(args[0], budget),
				args[1] !== undefined ? scriptNumber(args[1], budget) : undefined,
			);
		case "indexOf":
			return str.indexOf(
				scriptString(args[0], budget),
				args[1] !== undefined ? scriptNumber(args[1], budget) : undefined,
			);
		case "lastIndexOf":
			return args.length > 1
				? str.lastIndexOf(scriptString(args[0], budget), scriptNumber(args[1], budget))
				: str.lastIndexOf(scriptString(args[0], budget));
		case "startsWith":
			return str.startsWith(
				scriptString(args[0], budget),
				args[1] !== undefined ? scriptNumber(args[1], budget) : undefined,
			);
		case "endsWith":
			return str.endsWith(
				scriptString(args[0], budget),
				args[1] !== undefined ? scriptNumber(args[1], budget) : undefined,
			);
		case "slice":
			return str.slice(
				args[0] !== undefined ? scriptNumber(args[0], budget) : undefined,
				args[1] !== undefined ? scriptNumber(args[1], budget) : undefined,
			);
		case "substring":
			return str.substring(
				scriptNumber(args[0] ?? 0, budget),
				args[1] !== undefined ? scriptNumber(args[1], budget) : undefined,
			);
		case "trim":
			return str.trim();
		case "trimStart":
			return str.trimStart();
		case "trimEnd":
			return str.trimEnd();
		case "toLowerCase":
			return transformBoundedString(str, budget, (chunk) => chunk.toLowerCase());
		case "toUpperCase":
			return transformBoundedString(str, budget, (chunk) => chunk.toUpperCase());
		case "toLocaleLowerCase":
			return transformBoundedString(str, budget, (chunk) => chunk.toLocaleLowerCase());
		case "toLocaleUpperCase":
			return transformBoundedString(str, budget, (chunk) => chunk.toLocaleUpperCase());
		case "localeCompare":
			return str.localeCompare(scriptString(args[0], budget));
		case "normalize": {
			const form = args[0] !== undefined ? scriptString(args[0], budget) : undefined;
			return transformBoundedString(str, budget, (chunk) => chunk.normalize(form));
		}
		case "padStart":
		case "padEnd": {
			const targetLen = scriptNumber(args[0] ?? 0, budget);
			if (targetLen > budget.maxStringBytes) throw new CodeModeLimitError("String size limit exceeded");
			const pad = args[1] !== undefined ? scriptString(args[1], budget) : undefined;
			return budget.trackString(method === "padStart" ? str.padStart(targetLen, pad) : str.padEnd(targetLen, pad));
		}
		case "repeat": {
			const count = scriptNumber(args[0] ?? 0, budget);
			if (!Number.isFinite(count) || count < 0) throw new CodeModeRuntimeError("Invalid count value");
			if (utf8ByteLength(str) * count > budget.maxStringBytes)
				throw new CodeModeLimitError("String size limit exceeded");
			return budget.trackString(str.repeat(count));
		}
		case "split": {
			const delimiter = args[0] as string | RegExp | undefined;
			if (delimiter instanceof RegExp) chargeRegExp(delimiter, str, budget);
			budget.trackWork(str.length + 1);
			const limit = args[1] === undefined ? Infinity : scriptNumber(args[1], budget) >>> 0;
			const parts =
				delimiter === undefined
					? limit
						? [str]
						: []
					: str.split(delimiter, Math.min(limit, budget.maxAllocations + 1));
			budget.trackAlloc(parts.length + 1);
			return parts;
		}
		case "match":
		case "matchAll":
		case "search": {
			const rx =
				args[0] instanceof RegExp
					? args[0]
					: safeRegExp(scriptString(args[0] ?? "", budget), method === "matchAll" ? "g" : "");
			chargeRegExp(rx, str, budget);
			if (method === "search") return str.search(rx);
			if (method === "matchAll") return str.matchAll(rx);
			const matches = str.match(rx);
			if (matches) budget.trackAlloc(matches.length + 1);
			return matches;
		}
		case "replace":
		case "replaceAll": {
			const search = args[0] instanceof RegExp ? args[0] : scriptString(args[0], budget);
			if (search instanceof RegExp) chargeRegExp(search, str, budget);
			budget.trackWork(str.length + 1);
			const replacer = args[1];
			const out = new BoundedText(budget.maxStringBytes);
			let from = 0;
			const replace = (match: string, offset: number) => {
				out.append(str.slice(from, offset));
				from = offset + match.length;
				if (isVMClosure(replacer) || isVMHostFn(replacer) || typeof replacer === "function") {
					out.append(scriptString(callCallableSync(replacer, undefined, [match, offset, str]), budget));
				} else {
					const template = scriptString(replacer, budget);
					budget.trackWork(template.length + 1);
					let at = 0;
					for (const part of template.matchAll(/\$([$&`'])/g)) {
						out.append(template.slice(at, part.index));
						out.append(
							part[1] === "$"
								? "$"
								: part[1] === "&"
									? match
									: part[1] === "`"
										? str.slice(0, offset)
										: str.slice(from),
						);
						at = part.index + 2;
					}
					out.append(template.slice(at));
				}
				return "";
			};
			if (method === "replace") str.replace(search, replace);
			else str.replaceAll(search, replace);
			out.append(str.slice(from));
			return out.finish();
		}
		case "toString":
		case "valueOf":
			return str;
	}
	return undefined;
}

function applyNativeMethod(
	target: object,
	prop: string,
	args: readonly unknown[],
): { handled: true; value: unknown } | { handled: false } {
	const fn = (target as Record<string, unknown>)[prop];
	if (typeof fn === "function") {
		return { handled: true, value: Reflect.apply(fn, target, args as unknown[]) };
	}
	return { handled: false };
}

export function invokeBuiltinMethod(
	target: unknown,
	prop: string,
	args: readonly unknown[],
	budget: BuiltinsBudget,
): { handled: true; value: unknown } | { handled: false } {
	assertAllowedPropertyKey(prop);
	target = promiseValue(target);

	if (Array.isArray(target) && ARRAY_METHODS.has(prop)) {
		return { handled: true, value: resolveArrayMethod(target, prop, args, budget) };
	}
	if (typeof target === "string" && STRING_METHODS.has(prop)) {
		return { handled: true, value: resolveStringMethod(target, prop, args, budget) };
	}
	if (typeof target === "number") {
		if (
			prop === "toFixed" ||
			prop === "toPrecision" ||
			prop === "toExponential" ||
			prop === "toString" ||
			prop === "valueOf"
		) {
			const val = Reflect.apply(Number.prototype[prop] as (...a: unknown[]) => unknown, target, args as unknown[]);
			return { handled: true, value: typeof val === "string" ? budget.trackString(val) : val };
		}
	}
	if (typeof target === "boolean" && (prop === "toString" || prop === "valueOf")) {
		return { handled: true, value: prop === "toString" ? String(target) : target };
	}
	if (target instanceof RegExp && (prop === "test" || prop === "exec" || prop === "toString")) {
		if (prop === "toString") return { handled: true, value: target.toString() };
		const input = scriptString(args[0] ?? "", budget);
		chargeRegExp(target, input, budget);
		return { handled: true, value: prop === "test" ? target.test(input) : target.exec(input) };
	}
	if (
		(target instanceof Map || target instanceof Set || target instanceof URLSearchParams) &&
		COLLECTION_METHODS.has(prop)
	) {
		if (
			(target instanceof Map && prop === "set" && !target.has(args[0])) ||
			(target instanceof Set && prop === "add" && !target.has(args[0])) ||
			(target instanceof URLSearchParams && (prop === "append" || prop === "set"))
		)
			budget.trackAlloc(1);
		if (prop === "forEach") {
			const cb = args[0];
			const thisArg = args[1];
			target.forEach((v: unknown, k: unknown) => {
				budget.trackWork(1);
				callCallableSync(cb, thisArg, [v, k, target]);
			});
			return { handled: true, value: undefined };
		}
		return applyNativeMethod(target, prop, args);
	}
	if (target instanceof URL && (prop === "toString" || prop === "toJSON")) {
		return { handled: true, value: target.toString() };
	}
	if (target instanceof Date && DATE_METHODS.has(prop)) {
		return applyNativeMethod(target, prop, args);
	}
	if (
		target instanceof Promise ||
		(typeof target === "object" && target !== null && typeof (target as PromiseLike<unknown>).then === "function")
	) {
		if (prop === "then" || prop === "catch" || prop === "finally") {
			const fn = (target as Record<string, unknown>)[prop];
			if (typeof fn === "function") {
				const wrapped = args.map((a) =>
					isVMClosure(a) || isVMHostFn(a)
						? (...cbArgs: unknown[]) => promiseValue(callCallableSync(a, undefined, cbArgs))
						: a,
				);
				return { handled: true, value: Reflect.apply(fn, target, wrapped) };
			}
		}
	}
	if (target instanceof Error && prop === "toString") {
		return { handled: true, value: `${target.name}: ${target.message}` };
	}
	return { handled: false };
}

export function getMemberProperty(target: unknown, prop: string, budget: BuiltinsBudget): unknown {
	assertAllowedPropertyKey(prop);
	if (target === null || target === undefined) {
		throw new CodeModeRuntimeError(`Cannot read properties of ${target} (reading '${prop}')`);
	}
	if (isVMHostFn(target)) {
		return Object.hasOwn(target.props, prop) ? target.props[prop] : undefined;
	}
	if (isVMClosure(target)) {
		if (prop === "name") return target.name ?? "";
		if (prop === "length") return target.length;
		return undefined;
	}
	if (Array.isArray(target)) {
		if (prop === "length") return target.length;
		if (ARRAY_METHODS.has(prop)) {
			return makeHostFn(prop, (_this, args) => resolveArrayMethod(target, prop, args, budget));
		}
		return Object.hasOwn(target, prop) ? (target as unknown as Record<string, unknown>)[prop] : undefined;
	}
	if (typeof target === "string") {
		if (prop === "length") return target.length;
		if (STRING_METHODS.has(prop)) {
			return makeHostFn(prop, (_this, args) => resolveStringMethod(target, prop, args, budget));
		}
		const idx = Number(prop);
		return Number.isInteger(idx) && idx >= 0 && idx < target.length && String(idx) === prop ? target[idx] : undefined;
	}
	if (typeof target === "number" || typeof target === "boolean") {
		const res = invokeBuiltinMethod(target, prop, [], budget);
		if (!res.handled) return undefined;
		return makeHostFn(prop, (_this, args) => {
			const invoked = invokeBuiltinMethod(target, prop, args, budget);
			return invoked.handled ? invoked.value : undefined;
		});
	}
	if (
		target instanceof Map ||
		target instanceof Set ||
		target instanceof Date ||
		target instanceof RegExp ||
		target instanceof URL ||
		target instanceof URLSearchParams ||
		target instanceof Error
	) {
		if (target instanceof Error && prop === "stack") return undefined;
		const val = Reflect.get(target, prop, target);
		if (typeof val === "function") {
			return makeHostFn(prop, (_this, args) => {
				const res = invokeBuiltinMethod(target, prop, args, budget);
				if (!res.handled) throw new CodeModeRuntimeError(`Method ${prop} is unavailable`);
				return res.value;
			});
		}
		return val;
	}
	if (typeof target === "object") {
		const proto = Object.getPrototypeOf(target);
		if (proto === null || proto === Object.prototype) {
			return Object.hasOwn(target, prop) ? (target as Record<string, unknown>)[prop] : undefined;
		}
		if (prop === "next" && typeof (target as Iterator<unknown>).next === "function" && Symbol.iterator in target) {
			const iterator = target as unknown as Iterator<unknown>;
			return makeHostFn(prop, () => iterator.next());
		}
		return undefined;
	}
	return undefined;
}

export function writeMemberProperty(target: unknown, key: string, value: unknown, budget: BuiltinsBudget): void {
	assertAllowedPropertyKey(key);
	if (target === null || target === undefined) {
		throw new CodeModeRuntimeError(`Cannot set properties of ${target} (setting '${key}')`);
	}
	if (typeof target !== "object") {
		throw new CodeModeRuntimeError(`Cannot create property '${key}' on primitive`);
	}
	if (isVMClosure(target) || isVMHostFn(target)) {
		throw new CodeModeSecurityError("Cannot mutate properties on VM function objects");
	}
	if (target instanceof RegExp) {
		if (key !== "lastIndex") throw new CodeModeSecurityError("Only RegExp.lastIndex is writable");
		value = scriptNumber(value, budget);
	}
	const proto = Object.getPrototypeOf(target);
	if (proto !== null && proto !== Object.prototype && !Array.isArray(target) && !(target instanceof RegExp)) {
		throw new CodeModeSecurityError(`Cannot mutate property '${key}' on protected host object`);
	}
	if (Array.isArray(target)) {
		const index = Number(key);
		const length =
			key === "length"
				? scriptNumber(value, budget)
				: String(index) === key && Number.isInteger(index) && index >= 0 && index < 0xffff_ffff
					? index + 1
					: 0;
		if (length > target.length) budget.trackAlloc(length - target.length);
		if (key === "length") value = length;
	}
	(target as Record<string, unknown>)[key] = value;
}
