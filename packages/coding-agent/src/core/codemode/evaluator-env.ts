/**
 * Lexical scope frames, hoisting, binary operator semantics, and execution budget context for CodeMode VM.
 */

import type { BinaryOperator, Pattern, Statement } from "./ast.ts";
import {
	assertAllowedPropertyKey,
	type BuiltinsBudget,
	createNullObject,
	isVMClosure,
	isVMHostFn,
	toPropertyKey,
	VM_CLOSURE_BRAND,
	VM_CLOSURE_CALL,
	VM_CTOR_CLASS,
	type VMClosure,
} from "./builtins.ts";
import { promiseValue } from "./builtins-methods.ts";
import { CodeModeLimitError, CodeModeRuntimeError, CodeModeSecurityError, CodeModeSyntaxError } from "./limits.ts";
import { scriptString } from "./native-bounds.ts";
import { scriptScalar } from "./tool-result-value.ts";

export type MaybePromise<T> = T | PromiseLike<T>;

export interface Binding {
	readonly kind: "const" | "let" | "var" | "fn" | "readonly";
	value: unknown;
	initialized: boolean;
}

export interface Env {
	readonly parent: Env | null;
	readonly bindings: Map<string, Binding>;
	readonly isFunctionScope: boolean;
	thisValue: unknown;
}

export type StmtSignal =
	| { readonly kind: "normal" }
	| { readonly kind: "return"; readonly value: unknown }
	| { readonly kind: "break"; readonly label: string | null }
	| { readonly kind: "continue"; readonly label: string | null };

export const NORMAL: StmtSignal = { kind: "normal" };
export const CHAIN_SHORT_CIRCUIT = Symbol("ChainShortCircuit");

export interface ExecContext extends BuiltinsBudget {
	steps: number;
	readonly maxSteps: number;
	allocations: number;
	readonly maxAllocations: number;
	readonly maxStringBytes: number;
	callDepth: number;
	readonly maxCallDepth: number;
	readonly timeoutMs: number;
	readonly deadlineMs: number;
	readonly logs: string[];
	outputBytes: number;
	readonly maxOutputBytes: number;
	logsTruncated: boolean;
	aborted: boolean;
	abortReason: Error | null;
	abortPromise: Promise<never>;
	readonly signal: AbortSignal;
	rejectAbort: (err: Error) => void;
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
	return (
		(typeof value === "object" || typeof value === "function") &&
		value !== null &&
		typeof (value as { then?: unknown }).then === "function"
	);
}

export function chain<A, B>(value: MaybePromise<A>, fn: (a: A) => MaybePromise<B>): MaybePromise<B> {
	return isPromiseLike(value) ? value.then(fn) : fn(value);
}

export function isUncatchableVmError(err: unknown): boolean {
	return err instanceof CodeModeLimitError || err instanceof CodeModeSecurityError;
}

export function tick(ctx: ExecContext, count = 1): void {
	if (ctx.aborted) {
		throw ctx.abortReason ?? new CodeModeLimitError("Execution aborted");
	}
	ctx.steps += count;
	if (ctx.steps > ctx.maxSteps) {
		throw new CodeModeLimitError(`Script exceeded maximum VM step limit of ${ctx.maxSteps}`);
	}
	if ((count !== 1 || (ctx.steps & 1023) === 0) && Date.now() > ctx.deadlineMs) {
		throw new CodeModeLimitError(`Script execution timed out after ${ctx.timeoutMs}ms`);
	}
}

export function raceWithAbort<T>(promise: PromiseLike<T>, ctx: ExecContext): Promise<T> {
	if (ctx.aborted) {
		return Promise.reject(ctx.abortReason ?? new CodeModeLimitError("Execution aborted"));
	}
	const wrapped = Promise.resolve(promise);
	wrapped.catch(() => {});
	return Promise.race([wrapped, ctx.abortPromise]);
}

export function createEnv(parent: Env | null, isFunctionScope: boolean, thisValue: unknown): Env {
	return { parent, bindings: new Map(), isFunctionScope, thisValue };
}

export function findBinding(env: Env, name: string): Binding | undefined {
	let cur: Env | null = env;
	while (cur !== null) {
		const b = cur.bindings.get(name);
		if (b !== undefined) return b;
		cur = cur.parent;
	}
	return undefined;
}

export function findFunctionEnv(env: Env): Env {
	let cur: Env = env;
	while (!cur.isFunctionScope && cur.parent !== null) cur = cur.parent;
	return cur;
}

export function declareBinding(
	env: Env,
	name: string,
	kind: Binding["kind"],
	value: unknown,
	initialized: boolean,
): void {
	const existing = env.bindings.get(name);
	if (existing) {
		if (existing.kind === "readonly") {
			throw new CodeModeSecurityError(`Cannot redeclare read-only global '${name}'`);
		}
		if (kind === "var" && existing.kind === "var") {
			if (initialized) {
				existing.value = value;
				existing.initialized = true;
			}
			return;
		}
		if (kind === "fn" && (existing.kind === "fn" || existing.kind === "var")) {
			existing.value = value;
			existing.initialized = true;
			return;
		}
		throw new CodeModeSyntaxError(`Identifier '${name}' has already been declared`);
	}
	env.bindings.set(name, { kind, value, initialized });
}

export function readIdentifier(env: Env, name: string): unknown {
	const b = findBinding(env, name);
	if (!b) throw new CodeModeRuntimeError(`${name} is not defined`);
	if (!b.initialized) throw new CodeModeRuntimeError(`Cannot access '${name}' before initialization`);
	return b.value;
}

export function writeIdentifier(env: Env, name: string, value: unknown): void {
	const b = findBinding(env, name);
	if (!b) throw new CodeModeRuntimeError(`Assignment to undeclared variable '${name}'`);
	if (!b.initialized) throw new CodeModeRuntimeError(`Cannot access '${name}' before initialization`);
	if (b.kind === "const" || b.kind === "readonly") {
		throw new CodeModeRuntimeError(`Assignment to constant variable '${name}'`);
	}
	b.value = value;
}

export function collectPatternNames(pattern: Pattern, out: string[]): void {
	switch (pattern.type) {
		case "IdentifierPattern":
			out.push(pattern.name);
			return;
		case "AssignmentPattern":
			collectPatternNames(pattern.left, out);
			return;
		case "RestElement":
			collectPatternNames(pattern.argument, out);
			return;
		case "ArrayPattern":
			for (const el of pattern.elements) {
				if (el) collectPatternNames(el, out);
			}
			return;
		case "ObjectPattern":
			for (const prop of pattern.properties) collectPatternNames(prop.value, out);
			if (pattern.rest) collectPatternNames(pattern.rest, out);
			return;
		case "MemberPattern":
			return;
	}
}

export function hoistVarStatements(stmts: readonly Statement[], fnEnv: Env): void {
	const walk = (stmt: Statement): void => {
		switch (stmt.type) {
			case "VariableDeclaration":
				if (stmt.kind === "var") {
					for (const decl of stmt.declarations) {
						const names: string[] = [];
						collectPatternNames(decl.id, names);
						for (const name of names) declareBinding(fnEnv, name, "var", undefined, true);
					}
				}
				break;
			case "BlockStatement":
				for (const s of stmt.body) walk(s);
				break;
			case "IfStatement":
				walk(stmt.consequent);
				if (stmt.alternate) walk(stmt.alternate);
				break;
			case "WhileStatement":
			case "DoWhileStatement":
			case "LabeledStatement":
				walk(stmt.body);
				break;
			case "ForStatement":
				if (stmt.init?.type === "VariableDeclaration" && stmt.init.kind === "var") walk(stmt.init);
				walk(stmt.body);
				break;
			case "ForInOfStatement":
				if (stmt.left.type === "VariableDeclaration" && stmt.left.kind === "var") walk(stmt.left);
				walk(stmt.body);
				break;
			case "SwitchStatement":
				for (const c of stmt.cases) {
					for (const s of c.consequent) walk(s);
				}
				break;
			case "TryStatement":
				walk(stmt.block);
				if (stmt.handler) walk(stmt.handler.body);
				if (stmt.finalizer) walk(stmt.finalizer);
				break;
		}
	};
	for (const stmt of stmts) walk(stmt);
}

export function toArrayForDestructuring(value: unknown, neededMin: number, budget: BuiltinsBudget): unknown[] {
	value = scriptScalar(value);
	if (Array.isArray(value)) return value;
	if (value === null || value === undefined) {
		throw new CodeModeRuntimeError(`Cannot destructure ${value} as iterable`);
	}
	const iterFn = (value as Record<symbol, unknown>)[Symbol.iterator];
	if (typeof iterFn !== "function") throw new CodeModeRuntimeError("Value is not iterable");
	const iter = (iterFn as () => Iterator<unknown>).call(value);
	const out: unknown[] = [];
	while (true) {
		const next = iter.next();
		if (next.done) break;
		budget.trackAlloc(1);
		out.push(next.value);
		if (neededMin >= 0 && out.length >= neededMin) break;
	}
	return out;
}

export function appendSpread(iterable: unknown, out: unknown[], budget: BuiltinsBudget): void {
	iterable = scriptScalar(iterable);
	if (iterable === null || iterable === undefined) {
		throw new CodeModeRuntimeError(`Cannot spread ${iterable}`);
	}
	if (Array.isArray(iterable)) {
		budget.trackAlloc(iterable.length);
		for (let i = 0; i < iterable.length; i++) out.push(iterable[i]);
		return;
	}
	const iterFn = (iterable as Record<symbol, unknown>)[Symbol.iterator];
	if (typeof iterFn !== "function") throw new CodeModeRuntimeError("Spread value is not iterable");
	for (const item of iterable as Iterable<unknown>) {
		budget.trackAlloc(1);
		out.push(item);
	}
}

export function copyOwnSpread(src: unknown, out: Record<string, unknown>, budget: BuiltinsBudget): void {
	src = scriptScalar(src);
	if (src === null || src === undefined || typeof src !== "object") return;
	const keys = Object.keys(src);
	budget.trackAlloc(keys.length);
	for (const key of keys) {
		assertAllowedPropertyKey(key);
		out[key] = (src as Record<string, unknown>)[key];
	}
}

export function copyLoopBindings(prevEnv: Env, names: readonly string[]): Env {
	const nextEnv = createEnv(prevEnv.parent, false, prevEnv.thisValue);
	for (const name of names) {
		const b = prevEnv.bindings.get(name);
		if (b) nextEnv.bindings.set(name, { kind: b.kind, value: b.value, initialized: b.initialized });
	}
	return nextEnv;
}

export function createClosureRecord(
	name: string | null,
	paramCount: number,
	isAsync: boolean,
	invoke: (thisArg: unknown, args: readonly unknown[]) => unknown,
): VMClosure {
	const closure = createNullObject();
	closure[VM_CLOSURE_BRAND] = true;
	closure[VM_CLOSURE_CALL] = invoke;
	closure.name = name;
	closure.length = paramCount;
	closure.async = isAsync;
	return Object.freeze(closure) as unknown as VMClosure;
}

export function applyBinaryOp(op: BinaryOperator, left: unknown, right: unknown, ctx: ExecContext): unknown {
	left = scriptScalar(left);
	right = scriptScalar(right);
	if (op !== "===" && op !== "!==" && op !== "in" && op !== "instanceof") {
		const bothObjects = left !== null && right !== null && typeof left === "object" && typeof right === "object";
		if (!(bothObjects && (op === "==" || op === "!="))) {
			if (Array.isArray(left)) left = scriptString(left, ctx);
			if (Array.isArray(right)) right = scriptString(right, ctx);
		}
	}
	switch (op) {
		case "+":
			return typeof left === "string" || typeof right === "string"
				? ctx.trackString(scriptString(left, ctx) + scriptString(right, ctx))
				: (left as number) + (right as number);
		case "-":
			return (left as number) - (right as number);
		case "*":
			return (left as number) * (right as number);
		case "/":
			return (left as number) / (right as number);
		case "%":
			return (left as number) % (right as number);
		case "**":
			return (left as number) ** (right as number);
		case "<<":
			return (left as number) << (right as number);
		case ">>":
			return (left as number) >> (right as number);
		case ">>>":
			return (left as number) >>> (right as number);
		case "&":
			return (left as number) & (right as number);
		case "^":
			return (left as number) ^ (right as number);
		case "|":
			return (left as number) | (right as number);
		case "<":
			return (left as number) < (right as number);
		case "<=":
			return (left as number) <= (right as number);
		case ">":
			return (left as number) > (right as number);
		case ">=":
			return (left as number) >= (right as number);
		case "==":
			// biome-ignore lint/suspicious/noDoubleEquals: intentional JS == semantics in VM
			return left == right;
		case "!=":
			// biome-ignore lint/suspicious/noDoubleEquals: intentional JS != semantics in VM
			return left != right;
		case "===":
			return left === right;
		case "!==":
			return left !== right;
		case "in": {
			if (right === null || (typeof right !== "object" && typeof right !== "function")) {
				throw new CodeModeRuntimeError("Cannot use 'in' operator to search in non-object");
			}
			return toPropertyKey(left, ctx) in (right as object);
		}
		case "instanceof": {
			if (isVMHostFn(right)) {
				const Ctor = right[VM_CTOR_CLASS];
				return Ctor ? promiseValue(left) instanceof Ctor : false;
			}
			if (isVMClosure(right)) return false;
			if (typeof right === "function") return left instanceof right;
			throw new CodeModeRuntimeError("Right-hand side of 'instanceof' is not an object");
		}
	}
}

export function handleLoopSignal(
	sig: StmtSignal,
	activeLabel: string | null,
	onContinue: () => MaybePromise<StmtSignal>,
): MaybePromise<StmtSignal> {
	if (sig.kind === "return") return sig;
	if (sig.kind === "break") return sig.label === null || sig.label === activeLabel ? NORMAL : sig;
	if (sig.kind === "continue" && sig.label !== null && sig.label !== activeLabel) return sig;
	return onContinue();
}
