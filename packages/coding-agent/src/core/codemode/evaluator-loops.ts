/**
 * Loop, switch, and try/catch/finally statement evaluators for the CodeMode VM interpreter.
 */

import { isPromiseLike } from "../util/value-guards.ts";
import type {
	BlockStatement,
	DoWhileStatement,
	Expression,
	ForInOfStatement,
	ForStatement,
	Pattern,
	Statement,
	SwitchStatement,
	TryStatement,
	VariableDeclaration,
	WhileStatement,
} from "./ast.ts";
import { BLOCKED_PROPERTY_KEYS } from "./builtins-methods.ts";
import {
	chain,
	copyLoopBindings,
	createEnv,
	declarePatternBindings,
	type Env,
	type ExecContext,
	isUncatchableVmError,
	type MaybePromise,
	NORMAL,
	raceWithAbort,
	type StmtSignal,
	tick,
} from "./evaluator-env.ts";
import { CodeModeRuntimeError } from "./limits.ts";
import { scriptScalar } from "./tool-result-value.ts";

export interface LoopEvalOps {
	evalExpr(expr: Expression, env: Env, ctx: ExecContext): MaybePromise<unknown>;
	evalStmt(stmt: Statement, env: Env, ctx: ExecContext, activeLabel?: string | null): MaybePromise<StmtSignal>;
	evalStatementList(
		stmts: readonly Statement[],
		startIndex: number,
		env: Env,
		ctx: ExecContext,
	): MaybePromise<StmtSignal>;
	evalBlockStmt(block: BlockStatement, parentEnv: Env, ctx: ExecContext): MaybePromise<StmtSignal>;
	evalVarDecl(decl: VariableDeclaration, env: Env, ctx: ExecContext): MaybePromise<void>;
	bindPattern(
		pattern: Pattern,
		value: unknown,
		env: Env,
		mode: "assign" | "const" | "let" | "var",
		ctx: ExecContext,
	): MaybePromise<void>;
	hoistBlock(stmts: readonly Statement[], blockEnv: Env, ctx: ExecContext): void;
}

function loopExit(sig: StmtSignal, activeLabel: string | null): StmtSignal | null {
	if (sig.kind === "return") return sig;
	if (sig.kind === "break") return sig.label === null || sig.label === activeLabel ? NORMAL : sig;
	if (sig.kind === "continue" && sig.label !== null && sig.label !== activeLabel) return sig;
	return null;
}

export function evalLoopStmt(
	stmt: ForStatement | WhileStatement | DoWhileStatement,
	env: Env,
	ctx: ExecContext,
	activeLabel: string | null,
	ops: LoopEvalOps,
): MaybePromise<StmtSignal> {
	let iterEnv = stmt.type === "ForStatement" ? createEnv(env, false, env.thisValue) : env;
	let skipTest = stmt.type === "DoWhileStatement";
	let loopNames: string[] | undefined;
	let initStep: MaybePromise<unknown>;
	if (stmt.type === "ForStatement" && stmt.init) {
		const init = stmt.init;
		if (init.type === "VariableDeclaration") {
			if (init.kind === "var") ops.hoistBlock([init], iterEnv, ctx);
			else {
				loopNames = [];
				for (const d of init.declarations) declarePatternBindings(d.id, iterEnv, init.kind, loopNames);
			}
			initStep = ops.evalVarDecl(init, iterEnv, ctx);
		} else {
			initStep = ops.evalExpr(init, iterEnv, ctx);
		}
	}

	const advance = (): MaybePromise<unknown> => {
		if (loopNames?.length) iterEnv = copyLoopBindings(iterEnv, loopNames);
		if (stmt.type === "ForStatement" && stmt.update) return ops.evalExpr(stmt.update, iterEnv, ctx);
	};
	const afterBody = (sig: StmtSignal): MaybePromise<StmtSignal> =>
		loopExit(sig, activeLabel) ?? chain(advance(), runIter);

	const runIter = (): MaybePromise<StmtSignal> => {
		while (true) {
			tick(ctx);
			const test = !skipTest && stmt.test ? ops.evalExpr(stmt.test, iterEnv, ctx) : true;
			skipTest = false;
			if (isPromiseLike(test)) {
				return test.then((cond) =>
					scriptScalar(cond) ? chain(ops.evalStmt(stmt.body, iterEnv, ctx), afterBody) : NORMAL,
				);
			}
			if (!scriptScalar(test)) return NORMAL;
			const body = ops.evalStmt(stmt.body, iterEnv, ctx);
			if (isPromiseLike(body)) return body.then(afterBody);
			const exit = loopExit(body, activeLabel);
			if (exit) return exit;
			const update = advance();
			if (isPromiseLike(update)) return update.then(runIter);
		}
	};

	return chain(initStep, runIter);
}

export function evalForInOfStmt(
	stmt: ForInOfStatement,
	env: Env,
	ctx: ExecContext,
	activeLabel: string | null,
	ops: LoopEvalOps,
): MaybePromise<StmtSignal> {
	return chain(ops.evalExpr(stmt.right, env, ctx), (rhs) => {
		rhs = scriptScalar(rhs);
		if (stmt.kind === "in") {
			const keys: string[] = [];
			if (rhs !== null && rhs !== undefined && typeof rhs === "object") {
				for (const k in rhs) {
					if (!BLOCKED_PROPERTY_KEYS.has(k)) keys.push(k);
				}
			}
			return iterateValues(stmt, keys[Symbol.iterator](), false, env, ctx, activeLabel, ops);
		}
		if (rhs === null || rhs === undefined) throw new CodeModeRuntimeError(`Cannot iterate over ${rhs}`);
		if (stmt.await) {
			const asyncIterFn = (rhs as Record<symbol, unknown>)[Symbol.asyncIterator];
			if (typeof asyncIterFn === "function") {
				return iterateValues(
					stmt,
					(asyncIterFn as () => AsyncIterator<unknown>).call(rhs),
					true,
					env,
					ctx,
					activeLabel,
					ops,
				);
			}
		}
		const iterFn = (rhs as Record<symbol, unknown>)[Symbol.iterator];
		if (typeof iterFn !== "function") throw new CodeModeRuntimeError("Right-hand side of for-of is not iterable");
		return iterateValues(stmt, (iterFn as () => Iterator<unknown>).call(rhs), stmt.await, env, ctx, activeLabel, ops);
	});
}

function iterateValues(
	stmt: ForInOfStatement,
	iterator: Iterator<unknown> | AsyncIterator<unknown>,
	isAwait: boolean,
	env: Env,
	ctx: ExecContext,
	activeLabel: string | null,
	ops: LoopEvalOps,
): MaybePromise<StmtSignal> {
	const bindItem = (val: unknown, iterEnv: Env): MaybePromise<void> => {
		if (stmt.left.type === "VariableDeclaration") {
			const decl = stmt.left;
			const pat = decl.declarations[0].id;
			if (decl.kind !== "var") declarePatternBindings(pat, iterEnv, decl.kind);
			return ops.bindPattern(pat, val, iterEnv, decl.kind, ctx);
		}
		return ops.bindPattern(stmt.left, val, iterEnv, "assign", ctx);
	};

	const afterBody = (sig: StmtSignal): MaybePromise<StmtSignal> => loopExit(sig, activeLabel) ?? step();
	const resumeBody = (iterEnv: Env) => chain(ops.evalStmt(stmt.body, iterEnv, ctx), afterBody);
	const runOneAsync = (val: unknown): MaybePromise<StmtSignal> => {
		const iterEnv = createEnv(env, false, env.thisValue);
		return chain(bindItem(val, iterEnv), () => resumeBody(iterEnv));
	};

	const step = (): MaybePromise<StmtSignal> => {
		while (true) {
			tick(ctx);
			const nextRes = iterator.next();
			if (isPromiseLike(nextRes) || isAwait) {
				return raceWithAbort(Promise.resolve(nextRes), ctx).then((stepResult) => {
					if (stepResult.done) return NORMAL;
					const valRes = isAwait ? raceWithAbort(Promise.resolve(stepResult.value), ctx) : stepResult.value;
					return chain(valRes, runOneAsync);
				});
			}
			if (nextRes.done) return NORMAL;
			const iterEnv = createEnv(env, false, env.thisValue);
			const bound = bindItem(nextRes.value, iterEnv);
			if (isPromiseLike(bound)) return bound.then(() => resumeBody(iterEnv));
			const sig = ops.evalStmt(stmt.body, iterEnv, ctx);
			if (isPromiseLike(sig)) return sig.then(afterBody);
			const exit = loopExit(sig, activeLabel);
			if (exit) return exit;
		}
	};
	return step();
}

export function evalSwitchStmt(
	stmt: SwitchStatement,
	env: Env,
	ctx: ExecContext,
	ops: LoopEvalOps,
): MaybePromise<StmtSignal> {
	return chain(ops.evalExpr(stmt.discriminant, env, ctx), (disc) => {
		const switchEnv = createEnv(env, false, env.thisValue);
		for (const c of stmt.cases) ops.hoistBlock(c.consequent, switchEnv, ctx);

		let defaultIdx = -1;
		let i = 0;
		const findMatch = (): MaybePromise<number> => {
			while (i < stmt.cases.length) {
				const c = stmt.cases[i];
				if (c.test === null) {
					if (defaultIdx === -1) defaultIdx = i;
					i++;
					continue;
				}
				const idx = i++;
				const tRes = ops.evalExpr(c.test, switchEnv, ctx);
				if (isPromiseLike(tRes))
					return tRes.then((val) => (scriptScalar(val) === scriptScalar(disc) ? idx : findMatch()));
				if (scriptScalar(tRes) === scriptScalar(disc)) return idx;
			}
			return defaultIdx;
		};

		const runFrom = (caseIdx: number): MaybePromise<StmtSignal> => {
			if (caseIdx < 0) return NORMAL;
			let ci = caseIdx;
			const nextCase = (): MaybePromise<StmtSignal> => {
				while (ci < stmt.cases.length) {
					const sig = ops.evalStatementList(stmt.cases[ci++].consequent, 0, switchEnv, ctx);
					if (isPromiseLike(sig)) {
						return sig.then((resolved) => {
							if (resolved.kind === "break" && resolved.label === null) return NORMAL;
							return resolved.kind !== "normal" ? resolved : nextCase();
						});
					}
					if (sig.kind === "break" && sig.label === null) return NORMAL;
					if (sig.kind !== "normal") return sig;
				}
				return NORMAL;
			};
			return nextCase();
		};
		return chain(findMatch(), runFrom);
	});
}

export function evalTryStmt(
	stmt: TryStatement,
	env: Env,
	ctx: ExecContext,
	ops: LoopEvalOps,
): MaybePromise<StmtSignal> {
	const runCatch = (err: unknown): MaybePromise<StmtSignal> => {
		if (isUncatchableVmError(err) || !stmt.handler) throw err;
		const catchEnv = createEnv(env, false, env.thisValue);
		const { param } = stmt.handler;
		if (param) declarePatternBindings(param, catchEnv, "let");
		const bindStep = param ? ops.bindPattern(param, err, catchEnv, "let", ctx) : undefined;
		return chain(bindStep, () => {
			ops.hoistBlock(stmt.handler!.body.body, catchEnv, ctx);
			return ops.evalStatementList(stmt.handler!.body.body, 0, catchEnv, ctx);
		});
	};

	const runFinally = (
		outcome: { ok: true; sig: StmtSignal } | { ok: false; err: unknown },
	): MaybePromise<StmtSignal> => {
		if (!outcome.ok && isUncatchableVmError(outcome.err)) throw outcome.err;
		if (!stmt.finalizer) {
			if (outcome.ok) return outcome.sig;
			throw outcome.err;
		}
		return chain(ops.evalBlockStmt(stmt.finalizer, env, ctx), (finSig) => {
			if (finSig.kind !== "normal") return finSig;
			if (outcome.ok) return outcome.sig;
			throw outcome.err;
		});
	};

	type Outcome = { ok: true; sig: StmtSignal } | { ok: false; err: unknown };
	const settle = (run: () => MaybePromise<StmtSignal>): MaybePromise<Outcome> => {
		const ok = (sig: StmtSignal): Outcome => ({ ok: true, sig });
		const failed = (err: unknown): Outcome => ({ ok: false, err });
		try {
			const result = run();
			return isPromiseLike(result) ? result.then(ok, failed) : ok(result);
		} catch (err) {
			return failed(err);
		}
	};
	return chain(
		settle(() => ops.evalBlockStmt(stmt.block, env, ctx)),
		(tried) =>
			tried.ok
				? runFinally(tried)
				: chain(
						settle(() => runCatch(tried.err)),
						runFinally,
					),
	);
}
