/**
 * Confined AST interpreter executing modern JavaScript safely under strict step, depth, allocation, string, output, and timeout budgets.
 */

import { isPromiseLike } from "../util/value-guards.ts";
import type {
	AssignmentExpression,
	BinaryOperator,
	BlockStatement,
	Expression,
	ObjectExpression,
	Pattern,
	Program,
	SpreadElement,
	Statement,
	UpdateExpression,
	VariableDeclaration,
} from "./ast.ts";
import { createSafeGlobals, createSafeRegExp, formatConsoleLine } from "./builtins.ts";
import {
	assertAllowedPropertyKey,
	callCallableSync,
	createNullObject,
	getMemberProperty,
	invokeBuiltinMethod,
	isCallable,
	isVMFunction,
	isVMHostFn,
	promiseValue,
	scriptValue,
	toPropertyKey,
	type VMClosure,
	writeMemberProperty,
} from "./builtins-methods.ts";
import {
	appendSpread,
	applyBinaryOp,
	CHAIN_SHORT_CIRCUIT,
	chain,
	copyOwnSpread,
	createClosureRecord,
	createEnv,
	declareBinding,
	declarePatternBindings,
	type Env,
	type ExecContext,
	findBinding,
	findFunctionEnv,
	hoistVarStatements,
	type MaybePromise,
	NORMAL,
	raceWithAbort,
	readIdentifier,
	type StmtSignal,
	tick,
	toArrayForDestructuring,
	writeIdentifier,
} from "./evaluator-env.ts";
import { evalForInOfStmt, evalLoopStmt, evalSwitchStmt, evalTryStmt, type LoopEvalOps } from "./evaluator-loops.ts";
import { exceedsUtf8Limit } from "./lexer.ts";
import {
	CodeModeLimitError,
	CodeModeRuntimeError,
	CodeModeSecurityError,
	CodeModeSyntaxError,
	DEFAULT_CODEMODE_TIMEOUT_SECONDS,
	MAX_ALLOCATIONS,
	MAX_CALL_DEPTH,
	MAX_CODEMODE_TIMEOUT_SECONDS,
	MAX_OUTPUT_BYTES,
	MAX_STRING_BYTES,
	MAX_VM_STEPS,
} from "./limits.ts";
import { mapLimitBuiltin } from "./map-limit.ts";
import { scriptNumber, scriptString } from "./native-bounds.ts";
import { parseScript } from "./parser.ts";
import { scriptScalar } from "./tool-result-value.ts";

export interface ConfinedExecutionOptions {
	readonly globals?: Record<string, unknown>;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly hardTimeoutMs?: number;
	readonly maxSteps?: number;
	readonly maxAllocations?: number;
	readonly maxStringBytes?: number;
	readonly maxOutputBytes?: number;
	readonly maxCallDepth?: number;
}

export interface ConfinedExecutionResult {
	readonly value: unknown;
	readonly logs: string[];
	readonly logsTruncated: boolean;
	readonly steps: number;
	readonly durationMs: number;
}

function hoistBlock(stmts: readonly Statement[], blockEnv: Env, ctx: ExecContext): void {
	for (const stmt of stmts) {
		if (stmt.type === "VariableDeclaration" && (stmt.kind === "let" || stmt.kind === "const")) {
			for (const decl of stmt.declarations) declarePatternBindings(decl.id, blockEnv, stmt.kind);
		} else if (stmt.type === "FunctionDeclaration") {
			const fn = makeVMClosure(stmt.id, stmt.params, stmt.body, blockEnv, stmt.async, false, ctx);
			declareBinding(blockEnv, stmt.id, "fn", fn, true);
		}
	}
	hoistVarStatements(stmts, findFunctionEnv(blockEnv));
}

function makeVMClosure(
	name: string | null,
	params: readonly Pattern[],
	body: BlockStatement | Expression,
	closureEnv: Env,
	isAsync: boolean,
	isArrow: boolean,
	ctx: ExecContext,
): VMClosure {
	ctx.trackAlloc(1);
	let closure!: VMClosure;
	const invoke = (thisArg: unknown, args: readonly unknown[]): unknown => {
		if (ctx.aborted) throw ctx.abortReason ?? new CodeModeLimitError("Execution aborted");
		if (ctx.callDepth >= ctx.maxCallDepth) {
			throw new CodeModeLimitError(`Maximum call stack depth of ${ctx.maxCallDepth} exceeded`);
		}
		ctx.callDepth++;
		const run = (): MaybePromise<unknown> => {
			const fnEnv = createEnv(closureEnv, true, isArrow ? closureEnv.thisValue : thisArg);
			if (name !== null && !isArrow && !fnEnv.bindings.has(name)) {
				fnEnv.bindings.set(name, { kind: "readonly", value: closure, initialized: true });
			}
			return chain(bindSequence(params, args, fnEnv, "let", ctx), () => {
				if (body.type === "BlockStatement") {
					hoistBlock(body.body, fnEnv, ctx);
					return chain(evalStatementList(body.body, 0, fnEnv, ctx), (sig) =>
						sig.kind === "return" ? sig.value : undefined,
					);
				}
				return evalExpr(body, fnEnv, ctx);
			});
		};

		try {
			const result = run();
			if (isAsync) {
				const promise = Promise.resolve(result).then(promiseValue);
				void promise.catch(() => {});
				return promise;
			}
			return result;
		} catch (err) {
			if (isAsync) {
				const promise = Promise.reject(err);
				void promise.catch(() => {});
				return promise;
			}
			throw err;
		} finally {
			ctx.callDepth--;
		}
	};

	closure = createClosureRecord(name, params.length, isAsync, invoke);
	return closure;
}

function bindSequence(
	patterns: readonly (Pattern | null)[],
	values: readonly unknown[],
	env: Env,
	mode: "assign" | "const" | "let" | "var",
	ctx: ExecContext,
): MaybePromise<void> {
	let index = 0;
	const step = (): MaybePromise<void> => {
		while (index < patterns.length) {
			const i = index++;
			const pattern = patterns[i];
			if (pattern === null) continue;
			if (pattern.type === "RestElement") {
				ctx.trackAlloc(1 + Math.max(0, values.length - i));
				return bindPattern(pattern.argument, values.slice(i), env, mode, ctx);
			}
			const bound = bindPattern(pattern, i < values.length ? values[i] : undefined, env, mode, ctx);
			if (isPromiseLike(bound)) return bound.then(step);
		}
	};
	return step();
}

function resolvePropName(
	computed: boolean,
	prop: string | Expression,
	env: Env,
	ctx: ExecContext,
): MaybePromise<string> {
	if (computed && typeof prop !== "string") {
		return chain(evalExpr(prop, env, ctx), (val) => toPropertyKey(val, ctx));
	}
	return toPropertyKey(prop, ctx);
}

function bindPattern(
	pattern: Pattern,
	value: unknown,
	env: Env,
	mode: "assign" | "const" | "let" | "var",
	ctx: ExecContext,
): MaybePromise<void> {
	const writeIdent = (name: string, val: unknown): void => {
		if (mode === "assign") {
			writeIdentifier(env, name, val);
			return;
		}
		const targetEnv = mode === "var" ? findFunctionEnv(env) : env;
		const existing = targetEnv.bindings.get(name);
		if (existing && (mode === "let" || mode === "const") && !existing.initialized) {
			existing.value = val;
			existing.initialized = true;
			return;
		}
		declareBinding(targetEnv, name, mode, val, true);
	};

	switch (pattern.type) {
		case "IdentifierPattern":
			writeIdent(pattern.name, value);
			return undefined;
		case "AssignmentPattern":
			return chain(value === undefined ? evalExpr(pattern.right, env, ctx) : value, (resolved) =>
				bindPattern(pattern.left, resolved, env, mode, ctx),
			);
		case "MemberPattern":
			return chain(evalExpr(pattern.object, env, ctx), (obj) =>
				chain(resolvePropName(pattern.computed, pattern.property, env, ctx), (key) => {
					writeMemberProperty(obj, key, value, ctx);
				}),
			);
		case "ArrayPattern": {
			const hasRest = pattern.elements.some((el) => el?.type === "RestElement");
			const items = toArrayForDestructuring(value, hasRest ? -1 : pattern.elements.length, ctx);
			return bindSequence(pattern.elements, items, env, mode, ctx);
		}
		case "ObjectPattern": {
			if (value === null || value === undefined) {
				throw new CodeModeRuntimeError(`Cannot destructure properties of ${value}`);
			}
			const usedKeys = new Set<string>();
			let i = 0;
			const nextProp = (): MaybePromise<void> => {
				while (i < pattern.properties.length) {
					const prop = pattern.properties[i++];
					const r = chain(resolvePropName(prop.computed, prop.key, env, ctx), (key) => {
						usedKeys.add(key);
						return bindPattern(prop.value, getMemberProperty(value, key, ctx), env, mode, ctx);
					});
					if (isPromiseLike(r)) return r.then(nextProp);
				}
				if (pattern.rest) {
					const restObj = createNullObject();
					const source = scriptScalar(value);
					if (typeof source === "string") {
						ctx.trackAlloc(1 + source.length);
						for (let index = 0; index < source.length; index++) {
							const key = String(index);
							if (!usedKeys.has(key)) restObj[key] = source[index];
						}
					} else if (typeof source === "object" && source !== null) {
						copyOwnSpread(source, restObj, ctx, usedKeys);
					} else {
						ctx.trackAlloc(1);
					}
					return bindPattern(pattern.rest, restObj, env, mode, ctx);
				}
				return undefined;
			};
			return nextProp();
		}
		case "RestElement":
			return bindPattern(pattern.argument, value, env, mode, ctx);
	}
}

function evalExpressionList(
	items: readonly (Expression | SpreadElement | null)[],
	env: Env,
	ctx: ExecContext,
	preserveHoles: boolean,
): MaybePromise<unknown[]> {
	const out: unknown[] = [];
	const append = (value: unknown, spread: boolean) => {
		if (spread) appendSpread(value, out, ctx);
		else out.push(value);
	};
	let i = 0;
	const next = (): MaybePromise<unknown[]> => {
		while (i < items.length) {
			const item = items[i++];
			if (item === null) {
				if (preserveHoles) out.length = out.length + 1;
				continue;
			}
			const spread = item.type === "SpreadElement";
			const val = evalExpr(spread ? item.argument : item, env, ctx);
			if (isPromiseLike(val))
				return val.then((v) => {
					append(v, spread);
					return next();
				});
			append(val, spread);
		}
		return out;
	};
	return next();
}

function evalObjectLiteral(expr: ObjectExpression, env: Env, ctx: ExecContext): MaybePromise<Record<string, unknown>> {
	ctx.trackAlloc(1);
	const out = createNullObject();
	let i = 0;
	const next = (): MaybePromise<Record<string, unknown>> => {
		while (i < expr.properties.length) {
			const prop = expr.properties[i++];
			if (prop.type === "SpreadElement") {
				const spreadRes = evalExpr(prop.argument, env, ctx);
				if (isPromiseLike(spreadRes)) {
					return spreadRes.then((src) => {
						copyOwnSpread(src, out, ctx);
						return next();
					});
				}
				copyOwnSpread(spreadRes, out, ctx);
				continue;
			}
			if ((prop as { coverDefault?: Expression }).coverDefault !== undefined) {
				throw new CodeModeSyntaxError("Invalid shorthand property initializer", prop.line, prop.column);
			}
			const r = chain(resolvePropName(prop.computed, prop.key, env, ctx), (key) =>
				chain(evalExpr(prop.value, env, ctx), (val) => {
					out[key] = val;
				}),
			);
			if (isPromiseLike(r)) return r.then(next);
		}
		return out;
	};
	return next();
}

function evalAssignment(
	expr: AssignmentExpression | UpdateExpression,
	env: Env,
	ctx: ExecContext,
): MaybePromise<unknown> {
	const op = expr.operator;
	if (expr.type === "AssignmentExpression" && op === "=") {
		return chain(evalExpr(expr.right, env, ctx), (rhs) =>
			chain(bindPattern(expr.left, rhs, env, "assign", ctx), () => rhs),
		);
	}
	const applyAssign = (current: unknown, write: (nextVal: unknown) => void): MaybePromise<unknown> => {
		if (expr.type === "UpdateExpression") {
			const prev = scriptNumber(current, ctx);
			const next = prev + (op === "++" ? 1 : -1);
			write(next);
			return expr.prefix ? next : prev;
		}
		if (op === "&&=" && !scriptScalar(current)) return current;
		if (op === "||=" && scriptScalar(current)) return current;
		if (op === "??=" && current !== null && current !== undefined) return current;
		return chain(evalExpr(expr.right, env, ctx), (rhs) => {
			const nextVal =
				op === "&&=" || op === "||=" || op === "??="
					? rhs
					: applyBinaryOp(op.slice(0, -1) as BinaryOperator, current, rhs, ctx);
			write(nextVal);
			return nextVal;
		});
	};
	const target = expr.type === "UpdateExpression" ? expr.argument : expr.left;
	if (target.type === "IdentifierPattern" || target.type === "Identifier") {
		const name = target.name;
		return applyAssign(readIdentifier(env, name), (v) => writeIdentifier(env, name, v));
	}
	if (target.type === "MemberPattern" || (target.type === "MemberExpression" && !target.optional)) {
		return chain(evalExpr(target.object, env, ctx), (obj) =>
			chain(resolvePropName(target.computed, target.property, env, ctx), (key) =>
				applyAssign(getMemberProperty(obj, key, ctx), (v) => writeMemberProperty(obj, key, v, ctx)),
			),
		);
	}
	if (expr.type === "UpdateExpression") {
		throw new CodeModeSyntaxError("Invalid left-hand side in update expression", target.line, target.column);
	}
	throw new CodeModeSyntaxError("Invalid left-hand side in assignment", expr.line, expr.column);
}

function evalChainNode(expr: Expression, env: Env, ctx: ExecContext): MaybePromise<unknown> {
	if (expr.type === "MemberExpression") {
		return chain(evalChainNode(expr.object, env, ctx), (obj) => {
			if (obj === CHAIN_SHORT_CIRCUIT) return CHAIN_SHORT_CIRCUIT;
			if (expr.optional && (obj === null || obj === undefined)) return CHAIN_SHORT_CIRCUIT;
			return chain(resolvePropName(expr.computed, expr.property, env, ctx), (key) =>
				getMemberProperty(obj, key, ctx),
			);
		});
	}
	if (expr.type === "CallExpression") {
		return evalCallNode(expr.callee, expr.arguments, expr.optional, true, env, ctx);
	}
	return evalExpr(expr, env, ctx);
}

function invokeCallableValue(callee: unknown, thisArg: unknown, args: readonly unknown[]): unknown {
	return scriptValue(callCallableSync(callee, thisArg, args));
}

function evalCallNode(
	calleeExpr: Expression,
	argNodes: readonly (Expression | SpreadElement)[],
	optionalCall: boolean,
	inChain: boolean,
	env: Env,
	ctx: ExecContext,
): MaybePromise<unknown> {
	if (calleeExpr.type === "MemberExpression") {
		const objRes = inChain ? evalChainNode(calleeExpr.object, env, ctx) : evalExpr(calleeExpr.object, env, ctx);
		return chain(objRes, (obj) => {
			if (obj === CHAIN_SHORT_CIRCUIT) return CHAIN_SHORT_CIRCUIT;
			if (calleeExpr.optional && (obj === null || obj === undefined)) return CHAIN_SHORT_CIRCUIT;
			return chain(resolvePropName(calleeExpr.computed, calleeExpr.property, env, ctx), (prop) =>
				chain(evalExpressionList(argNodes, env, ctx, false), (args) => {
					const builtin = invokeBuiltinMethod(obj, prop, args, ctx);
					if (builtin.handled) return scriptValue(builtin.value);
					const fn = getMemberProperty(obj, prop, ctx);
					if (optionalCall && (fn === null || fn === undefined)) return CHAIN_SHORT_CIRCUIT;
					return invokeCallableValue(fn, obj, args);
				}),
			);
		});
	}
	const calleeRes = inChain ? evalChainNode(calleeExpr, env, ctx) : evalExpr(calleeExpr, env, ctx);
	return chain(calleeRes, (fn) => {
		if (fn === CHAIN_SHORT_CIRCUIT) return CHAIN_SHORT_CIRCUIT;
		if (optionalCall && (fn === null || fn === undefined)) return CHAIN_SHORT_CIRCUIT;
		return chain(evalExpressionList(argNodes, env, ctx, false), (args) => invokeCallableValue(fn, undefined, args));
	});
}

function evalExpr(expr: Expression, env: Env, ctx: ExecContext): MaybePromise<unknown> {
	tick(ctx);
	switch (expr.type) {
		case "Literal":
			return typeof expr.value === "string" ? ctx.trackString(expr.value) : expr.value;
		case "RegExpLiteral":
			return createSafeRegExp(expr.pattern, expr.flags, ctx);
		case "Identifier":
			return readIdentifier(env, expr.name);
		case "ThisExpression":
			return env.thisValue;
		case "FunctionExpression":
			return makeVMClosure(expr.id, expr.params, expr.body, env, expr.async, false, ctx);
		case "ArrowFunctionExpression":
			return makeVMClosure(null, expr.params, expr.body, env, expr.async, true, ctx);
		case "ArrayExpression":
			ctx.trackAlloc(1 + expr.elements.length);
			return evalExpressionList(expr.elements, env, ctx, true);
		case "ObjectExpression":
			return evalObjectLiteral(expr, env, ctx);
		case "TemplateLiteral":
			return evalTemplateLiteral(expr.quasis, expr.expressions, env, ctx);
		case "TaggedTemplateExpression":
			return chain(evalExpr(expr.tag, env, ctx), (tagFn) => {
				ctx.trackAlloc(1);
				const stringsArr = [...expr.quasi.quasis] as string[] & { raw: readonly string[] };
				stringsArr.raw = [...expr.quasi.rawQuasis];
				return chain(evalExpressionList(expr.quasi.expressions, env, ctx, false), (vals) =>
					invokeCallableValue(tagFn, undefined, [stringsArr, ...vals]),
				);
			});
		case "UnaryExpression": {
			if (expr.operator === "typeof") {
				if (expr.argument.type === "Identifier" && !findBinding(env, expr.argument.name)) return "undefined";
				return chain(evalExpr(expr.argument, env, ctx), (val) => {
					val = scriptScalar(val);
					if (val === null) return "object";
					if (isCallable(val)) return "function";
					return typeof val;
				});
			}
			if (expr.operator === "delete") {
				if (expr.argument.type !== "MemberExpression") return true;
				const target = expr.argument;
				return chain(evalExpr(target.object, env, ctx), (obj) =>
					chain(resolvePropName(target.computed, target.property, env, ctx), (key) => {
						obj = scriptScalar(obj);
						if (obj === null || typeof obj !== "object") return true;
						if (isVMFunction(obj)) return false;
						return delete (obj as Record<string, unknown>)[key];
					}),
				);
			}
			return chain(evalExpr(expr.argument, env, ctx), (val) => {
				switch (expr.operator) {
					case "!":
						return !scriptScalar(val);
					case "~":
						return ~scriptNumber(val, ctx);
					case "+":
						return scriptNumber(val, ctx);
					case "-":
						return -scriptNumber(val, ctx);
					case "void":
						return undefined;
				}
			});
		}
		case "AwaitExpression":
			return chain(evalExpr(expr.argument, env, ctx), (val) =>
				raceWithAbort(Promise.resolve(promiseValue(val)), ctx),
			);
		case "BinaryExpression":
			return chain(evalExpr(expr.left, env, ctx), (left) =>
				chain(evalExpr(expr.right, env, ctx), (right) => applyBinaryOp(expr.operator, left, right, ctx)),
			);
		case "LogicalExpression":
			return chain(evalExpr(expr.left, env, ctx), (left) => {
				if (expr.operator === "&&") return scriptScalar(left) ? evalExpr(expr.right, env, ctx) : left;
				if (expr.operator === "||") return scriptScalar(left) ? left : evalExpr(expr.right, env, ctx);
				return left !== null && left !== undefined ? left : evalExpr(expr.right, env, ctx);
			});
		case "ConditionalExpression":
			return chain(evalExpr(expr.test, env, ctx), (cond) =>
				scriptScalar(cond) ? evalExpr(expr.consequent, env, ctx) : evalExpr(expr.alternate, env, ctx),
			);
		case "UpdateExpression":
		case "AssignmentExpression":
			return evalAssignment(expr, env, ctx);
		case "SequenceExpression": {
			let i = 0;
			let last: unknown;
			const next = (): MaybePromise<unknown> => {
				while (i < expr.expressions.length) {
					const val = evalExpr(expr.expressions[i++], env, ctx);
					if (isPromiseLike(val)) {
						return val.then((resolved) => {
							last = resolved;
							return next();
						});
					}
					last = val;
				}
				return last;
			};
			return next();
		}
		case "MemberExpression":
			return chain(evalExpr(expr.object, env, ctx), (obj) =>
				chain(resolvePropName(expr.computed, expr.property, env, ctx), (key) => getMemberProperty(obj, key, ctx)),
			);
		case "CallExpression":
			return evalCallNode(expr.callee, expr.arguments, false, false, env, ctx);
		case "ChainExpression":
			return chain(evalChainNode(expr.expression, env, ctx), (res) =>
				res === CHAIN_SHORT_CIRCUIT ? undefined : res,
			);
		case "NewExpression":
			return chain(evalExpr(expr.callee, env, ctx), (ctor) =>
				chain(evalExpressionList(expr.arguments, env, ctx, false), (args) => {
					if (isVMHostFn(ctor)) {
						if (!ctor.construct) throw new CodeModeRuntimeError(`${ctor.name} is not a constructor`);
						return scriptValue(ctor.construct(args));
					}
					throw new CodeModeRuntimeError("Value is not a constructor");
				}),
			);
	}
}

function evalTemplateLiteral(
	quasis: readonly string[],
	expressions: readonly Expression[],
	env: Env,
	ctx: ExecContext,
): MaybePromise<string> {
	let out = quasis[0] ?? "";
	if (!expressions.length) return ctx.trackString(out);
	let i = 0;
	const append = (value: unknown) => {
		out += scriptString(value, ctx) + (quasis[++i] ?? "");
		ctx.trackString(out);
	};
	const next = (): MaybePromise<string> => {
		while (i < expressions.length) {
			const val = evalExpr(expressions[i], env, ctx);
			if (isPromiseLike(val)) {
				return val.then((resolved) => {
					append(resolved);
					return next();
				});
			}
			append(val);
		}
		return out;
	};
	return next();
}

function evalStatementList(
	stmts: readonly Statement[],
	startIndex: number,
	env: Env,
	ctx: ExecContext,
): MaybePromise<StmtSignal> {
	for (let i = startIndex; i < stmts.length; i++) {
		const sig = evalStmt(stmts[i], env, ctx);
		if (isPromiseLike(sig)) {
			return sig.then((resolved) =>
				resolved.kind !== "normal" ? resolved : evalStatementList(stmts, i + 1, env, ctx),
			);
		}
		if (sig.kind !== "normal") return sig;
	}
	return NORMAL;
}

function evalBlockStmt(block: BlockStatement, parentEnv: Env, ctx: ExecContext): MaybePromise<StmtSignal> {
	const blockEnv = createEnv(parentEnv, false, parentEnv.thisValue);
	hoistBlock(block.body, blockEnv, ctx);
	return evalStatementList(block.body, 0, blockEnv, ctx);
}

function evalVarDecl(decl: VariableDeclaration, env: Env, ctx: ExecContext): MaybePromise<void> {
	let i = 0;
	const next = (): MaybePromise<void> => {
		while (i < decl.declarations.length) {
			const d = decl.declarations[i++];
			const initRes = d.init ? evalExpr(d.init, env, ctx) : undefined;
			const r = chain(initRes, (val) => bindPattern(d.id, val, env, decl.kind, ctx));
			if (isPromiseLike(r)) return r.then(next);
		}
		return undefined;
	};
	return next();
}

const LOOP_EVAL_OPS: LoopEvalOps = {
	evalExpr,
	evalStmt,
	evalStatementList,
	evalBlockStmt,
	evalVarDecl,
	bindPattern,
	hoistBlock,
};

function evalStmt(
	stmt: Statement,
	env: Env,
	ctx: ExecContext,
	activeLabel: string | null = null,
): MaybePromise<StmtSignal> {
	tick(ctx);
	switch (stmt.type) {
		case "EmptyStatement":
		case "FunctionDeclaration":
			return NORMAL;
		case "BlockStatement":
			return evalBlockStmt(stmt, env, ctx);
		case "VariableDeclaration":
			return chain(evalVarDecl(stmt, env, ctx), () => NORMAL);
		case "ExpressionStatement":
			return chain(evalExpr(stmt.expression, env, ctx), () => NORMAL);
		case "ReturnStatement":
			return stmt.argument
				? chain(evalExpr(stmt.argument, env, ctx), (value) => ({ kind: "return", value }))
				: { kind: "return", value: undefined };
		case "BreakStatement":
			return { kind: "break", label: stmt.label };
		case "ContinueStatement":
			return { kind: "continue", label: stmt.label };
		case "ThrowStatement":
			return chain(evalExpr(stmt.argument, env, ctx), (err) => {
				throw err;
			});
		case "IfStatement":
			return chain(evalExpr(stmt.test, env, ctx), (cond) =>
				scriptScalar(cond)
					? evalStmt(stmt.consequent, env, ctx)
					: stmt.alternate
						? evalStmt(stmt.alternate, env, ctx)
						: NORMAL,
			);
		case "WhileStatement":
		case "DoWhileStatement":
		case "ForStatement":
			return evalLoopStmt(stmt, env, ctx, activeLabel, LOOP_EVAL_OPS);
		case "ForInOfStatement":
			return evalForInOfStmt(stmt, env, ctx, activeLabel, LOOP_EVAL_OPS);
		case "SwitchStatement":
			return evalSwitchStmt(stmt, env, ctx, LOOP_EVAL_OPS);
		case "TryStatement":
			return evalTryStmt(stmt, env, ctx, LOOP_EVAL_OPS);
		case "LabeledStatement":
			return chain(evalStmt(stmt.body, env, ctx, stmt.label), (sig) =>
				sig.kind === "break" && sig.label === stmt.label ? NORMAL : sig,
			);
	}
}

export async function runConfinedScript(
	code: string,
	options?: ConfinedExecutionOptions,
): Promise<ConfinedExecutionResult> {
	const startedAt = Date.now();
	if (options?.signal?.aborted) throw new CodeModeLimitError("Script execution aborted");

	const rawTimeoutMs = options?.timeoutMs ?? DEFAULT_CODEMODE_TIMEOUT_SECONDS * 1000;
	const baseTimeoutMs = Math.max(1, Math.min(rawTimeoutMs, MAX_CODEMODE_TIMEOUT_SECONDS * 1000));
	const timeoutMs = Math.max(
		baseTimeoutMs,
		Math.min(options?.hardTimeoutMs ?? baseTimeoutMs, MAX_CODEMODE_TIMEOUT_SECONDS * 2 * 1000),
	);
	const program: Program = parseScript(code);
	const statements = program.body.filter((statement) => statement.type !== "EmptyStatement");
	const expression =
		statements.length === 1 && statements[0]?.type === "ExpressionStatement" ? statements[0].expression : undefined;
	let stringTemplate = expression?.type === "TemplateLiteral" ? expression : undefined;
	if (
		expression?.type === "TaggedTemplateExpression" &&
		expression.tag.type === "MemberExpression" &&
		expression.tag.object.type === "Identifier" &&
		expression.tag.object.name === "String" &&
		(expression.tag.property === "raw" ||
			(typeof expression.tag.property === "object" &&
				expression.tag.property.type === "Literal" &&
				expression.tag.property.value === "raw"))
	) {
		stringTemplate = expression.quasi;
	}
	if (
		(expression?.type === "Literal" && typeof expression.value === "string") ||
		(stringTemplate && stringTemplate.expressions.length === 0)
	) {
		throw new CodeModeSyntaxError(
			"The entire script is a string literal and would execute no code. Submit JavaScript directly. Use String.raw only inside command arguments, or return the string explicitly.",
			expression?.line,
			expression?.column,
		);
	}

	const { promise: abortPromise, reject: rejectAbort } = Promise.withResolvers<never>();
	const lifetime = new AbortController();
	abortPromise.catch(() => {});

	const ctx: ExecContext = {
		steps: 0,
		maxSteps: options?.maxSteps ?? MAX_VM_STEPS,
		allocations: 0,
		maxAllocations: options?.maxAllocations ?? MAX_ALLOCATIONS,
		maxStringBytes: options?.maxStringBytes ?? MAX_STRING_BYTES,
		callDepth: 0,
		maxCallDepth: options?.maxCallDepth ?? MAX_CALL_DEPTH,
		timeoutMs,
		deadlineMs: startedAt + timeoutMs,
		logs: [],
		outputBytes: 0,
		maxOutputBytes: options?.maxOutputBytes ?? MAX_OUTPUT_BYTES,
		logsTruncated: false,
		aborted: false,
		abortReason: null,
		abortPromise,
		signal: lifetime.signal,
		rejectAbort,
		trackWork(count) {
			tick(this, count);
		},
		trackAlloc(count = 1) {
			this.allocations += count;
			if (this.allocations > this.maxAllocations) {
				throw new CodeModeLimitError(`Script exceeded allocation limit of ${this.maxAllocations}`);
			}
		},
		trackString(text: string) {
			if (exceedsUtf8Limit(text, this.maxStringBytes)) {
				throw new CodeModeLimitError(`String exceeds maximum size of ${this.maxStringBytes} bytes`);
			}
			return text;
		},
		writeLog(_level: string, args: readonly unknown[]) {
			if (this.logsTruncated) return;
			const separatorBytes = this.logs.length ? 1 : 0;
			const line = formatConsoleLine(args, this.maxOutputBytes - this.outputBytes - separatorBytes);
			if (line === undefined || this.outputBytes + separatorBytes > this.maxOutputBytes) {
				this.logsTruncated = true;
				return;
			}
			this.outputBytes += separatorBytes + Buffer.byteLength(line);
			this.logs.push(line);
		},
	};

	const triggerAbort = (err: Error): void => {
		if (ctx.aborted) return;
		ctx.aborted = true;
		ctx.abortReason = err;
		ctx.rejectAbort(err);
		lifetime.abort(err);
	};

	const timeoutId = setTimeout(() => {
		triggerAbort(new CodeModeLimitError(`Script execution timed out after ${timeoutMs}ms`));
	}, timeoutMs);
	const onSignalAbort = () => triggerAbort(new CodeModeLimitError("Script execution aborted"));
	options?.signal?.addEventListener("abort", onSignalAbort, { once: true });

	try {
		const globalEnv = createEnv(null, true, undefined);
		for (const [k, v] of Object.entries(createSafeGlobals(ctx))) {
			globalEnv.bindings.set(k, { kind: "readonly", value: v, initialized: true });
		}
		const programEnv = createEnv(globalEnv, true, undefined);
		if (options?.globals) {
			for (const [k, v] of Object.entries(options.globals)) {
				assertAllowedPropertyKey(k);
				if (k === "eval" || k === "Function") {
					throw new CodeModeSecurityError(`Cannot bind forbidden global '${k}'`);
				}
				const value =
					k === "tools" && v && typeof v === "object"
						? Object.freeze(Object.assign(createNullObject(), v, { mapLimit: mapLimitBuiltin(ctx) }))
						: v;
				programEnv.bindings.set(k, { kind: "readonly", value, initialized: true });
			}
		}

		hoistBlock(program.body, programEnv, ctx);
		const sig = await Promise.race([
			Promise.resolve(evalStatementList(program.body, 0, programEnv, ctx)),
			abortPromise,
		]);
		if (sig.kind === "break" || sig.kind === "continue") {
			throw new CodeModeSyntaxError(`Illegal '${sig.kind}' statement at top level`);
		}
		return {
			value:
				sig.kind === "return"
					? scriptScalar(await raceWithAbort(Promise.resolve(promiseValue(sig.value)), ctx))
					: undefined,
			logs: ctx.logs,
			logsTruncated: ctx.logsTruncated,
			steps: ctx.steps,
			durationMs: Date.now() - startedAt,
		};
	} finally {
		clearTimeout(timeoutId);
		options?.signal?.removeEventListener("abort", onSignalAbort);
		triggerAbort(new CodeModeLimitError("Execution finished"));
	}
}
