/**
 * Confined AST interpreter executing modern JavaScript safely under strict step, depth, allocation, string, output, and timeout budgets.
 */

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
	VariableDeclaration,
} from "./ast.ts";
import {
	assertAllowedPropertyKey,
	createNullObject,
	createSafeGlobals,
	createSafeRegExp,
	formatConsoleLine,
	getMemberProperty,
	invokeBuiltinMethod,
	isVMClosure,
	isVMHostFn,
	toPropertyKey,
	type VMClosure,
} from "./builtins.ts";
import { callCallableSync, promiseValue, scriptValue, writeMemberProperty } from "./builtins-methods.ts";
import {
	appendSpread,
	applyBinaryOp,
	CHAIN_SHORT_CIRCUIT,
	chain,
	collectPatternNames,
	copyOwnSpread,
	createClosureRecord,
	createEnv,
	declareBinding,
	type Env,
	type ExecContext,
	findBinding,
	findFunctionEnv,
	hoistVarStatements,
	isPromiseLike,
	type MaybePromise,
	NORMAL,
	raceWithAbort,
	readIdentifier,
	type StmtSignal,
	tick,
	toArrayForDestructuring,
	writeIdentifier,
} from "./evaluator-env.ts";
import {
	evalForInOfStmt,
	evalForStmt,
	evalSwitchStmt,
	evalTryStmt,
	evalWhileStmt,
	type LoopEvalOps,
} from "./evaluator-loops.ts";
import { exceedsUtf8Limit, utf8ByteLength } from "./lexer.ts";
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
			for (const decl of stmt.declarations) {
				const names: string[] = [];
				collectPatternNames(decl.id, names);
				for (const name of names) declareBinding(blockEnv, name, stmt.kind, undefined, false);
			}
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
			return chain(bindFunctionParams(params, args, fnEnv, ctx), () => {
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

function bindFunctionParams(
	params: readonly Pattern[],
	args: readonly unknown[],
	fnEnv: Env,
	ctx: ExecContext,
): MaybePromise<void> {
	let idx = 0;
	const step = (): MaybePromise<void> => {
		while (idx < params.length) {
			const param = params[idx];
			if (param.type === "RestElement") {
				ctx.trackAlloc(1 + Math.max(0, args.length - idx));
				const rest = args.slice(idx);
				idx = params.length;
				return bindPattern(param.argument, rest, fnEnv, "let", ctx);
			}
			const argVal = idx < args.length ? args[idx] : undefined;
			idx++;
			const res = bindPattern(param, argVal, fnEnv, "let", ctx);
			if (isPromiseLike(res)) return res.then(step);
		}
		return undefined;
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
		if (mode === "var" && existing && existing.kind === "var") {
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
			let i = 0;
			const nextEl = (): MaybePromise<void> => {
				while (i < pattern.elements.length) {
					const el = pattern.elements[i];
					if (el === null) {
						i++;
						continue;
					}
					if (el.type === "RestElement") {
						ctx.trackAlloc(1 + Math.max(0, items.length - i));
						const restArr = items.slice(i);
						i = pattern.elements.length;
						return bindPattern(el.argument, restArr, env, mode, ctx);
					}
					const elemVal = items[i++];
					const r = bindPattern(el, elemVal, env, mode, ctx);
					if (isPromiseLike(r)) return r.then(nextEl);
				}
				return undefined;
			};
			return nextEl();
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
						const keys = Object.keys(source);
						ctx.trackAlloc(1 + keys.length);
						for (const k of keys) {
							assertAllowedPropertyKey(k);
							if (!usedKeys.has(k)) restObj[k] = (source as Record<string, unknown>)[k];
						}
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
	let i = 0;
	const next = (): MaybePromise<unknown[]> => {
		while (i < items.length) {
			const item = items[i++];
			if (item === null) {
				if (preserveHoles) out.length = out.length + 1;
				continue;
			}
			if (item.type === "SpreadElement") {
				const spreadVal = evalExpr(item.argument, env, ctx);
				if (isPromiseLike(spreadVal)) {
					return spreadVal.then((resolved) => {
						appendSpread(resolved, out, ctx);
						return next();
					});
				}
				appendSpread(spreadVal, out, ctx);
				continue;
			}
			const val = evalExpr(item, env, ctx);
			if (isPromiseLike(val)) {
				return val.then((resolved) => {
					out.push(resolved);
					return next();
				});
			}
			out.push(val);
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

function evalAssignment(expr: AssignmentExpression, env: Env, ctx: ExecContext): MaybePromise<unknown> {
	const op = expr.operator;
	if (op === "=") {
		return chain(evalExpr(expr.right, env, ctx), (rhs) =>
			chain(bindPattern(expr.left, rhs, env, "assign", ctx), () => rhs),
		);
	}
	const applyAssign = (current: unknown, write: (nextVal: unknown) => void): MaybePromise<unknown> => {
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
	if (expr.left.type === "IdentifierPattern") {
		const name = expr.left.name;
		return applyAssign(readIdentifier(env, name), (v) => writeIdentifier(env, name, v));
	}
	if (expr.left.type === "MemberPattern") {
		const target = expr.left;
		return chain(evalExpr(target.object, env, ctx), (obj) =>
			chain(resolvePropName(target.computed, target.property, env, ctx), (key) =>
				applyAssign(getMemberProperty(obj, key, ctx), (v) => writeMemberProperty(obj, key, v, ctx)),
			),
		);
	}
	throw new CodeModeSyntaxError("Invalid left-hand side in assignment", expr.line, expr.column);
}

function evalUpdate(
	operator: "++" | "--",
	argument: Expression,
	prefix: boolean,
	env: Env,
	ctx: ExecContext,
): MaybePromise<number> {
	const delta = operator === "++" ? 1 : -1;
	if (argument.type === "Identifier") {
		const prev = scriptNumber(readIdentifier(env, argument.name), ctx);
		const next = prev + delta;
		writeIdentifier(env, argument.name, next);
		return prefix ? next : prev;
	}
	if (argument.type === "MemberExpression" && !argument.optional) {
		return chain(evalExpr(argument.object, env, ctx), (obj) =>
			chain(resolvePropName(argument.computed, argument.property, env, ctx), (key) => {
				const prev = scriptNumber(getMemberProperty(obj, key, ctx), ctx);
				const next = prev + delta;
				writeMemberProperty(obj, key, next, ctx);
				return prefix ? next : prev;
			}),
		);
	}
	throw new CodeModeSyntaxError("Invalid left-hand side in update expression", argument.line, argument.column);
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
					if (isVMClosure(val) || isVMHostFn(val) || typeof val === "function") return "function";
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
						if (isVMClosure(obj) || isVMHostFn(obj)) return false;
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
		case "UpdateExpression":
			return evalUpdate(expr.operator, expr.argument, expr.prefix, env, ctx);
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
	let i = 0;
	const next = (): MaybePromise<string> => {
		while (i < expressions.length) {
			const val = evalExpr(expressions[i], env, ctx);
			if (isPromiseLike(val)) {
				return val.then((resolved) => {
					out += scriptString(resolved, ctx) + (quasis[++i] ?? "");
					ctx.trackString(out);
					return next();
				});
			}
			out += scriptString(val, ctx) + (quasis[++i] ?? "");
			ctx.trackString(out);
		}
		return ctx.trackString(out);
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
			return evalWhileStmt(stmt.test, stmt.body, true, env, ctx, activeLabel, LOOP_EVAL_OPS);
		case "DoWhileStatement":
			return evalWhileStmt(stmt.test, stmt.body, false, env, ctx, activeLabel, LOOP_EVAL_OPS);
		case "ForStatement":
			return evalForStmt(stmt, env, ctx, activeLabel, LOOP_EVAL_OPS);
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
	const timeoutMs = Math.max(1, Math.min(rawTimeoutMs, MAX_CODEMODE_TIMEOUT_SECONDS * 1000));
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
			this.outputBytes += separatorBytes + utf8ByteLength(line);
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
