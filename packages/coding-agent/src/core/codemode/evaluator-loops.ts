/**
 * Loop, switch, and try/catch/finally statement evaluators for the CodeMode VM interpreter.
 */

import type {
	BlockStatement,
	Expression,
	ForInOfStatement,
	ForStatement,
	Pattern,
	Statement,
	SwitchStatement,
	TryStatement,
	VariableDeclaration,
} from "./ast.ts";
import { BLOCKED_PROPERTY_KEYS } from "./builtins.ts";
import {
	chain,
	collectPatternNames,
	copyLoopBindings,
	createEnv,
	declareBinding,
	type Env,
	type ExecContext,
	handleLoopSignal,
	isPromiseLike,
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

function exitSyncLoopSignal(sig: StmtSignal, activeLabel: string | null): StmtSignal | null {
	if (sig.kind === "return") return sig;
	if (sig.kind === "break") return sig.label === null || sig.label === activeLabel ? NORMAL : sig;
	if (sig.kind === "continue" && sig.label !== null && sig.label !== activeLabel) return sig;
	return null;
}

export function evalForStmt(
	stmt: ForStatement,
	env: Env,
	ctx: ExecContext,
	activeLabel: string | null,
	ops: LoopEvalOps,
): MaybePromise<StmtSignal> {
	const loopEnv = createEnv(env, false, env.thisValue);
	const letNames: string[] = [];
	let initStep: MaybePromise<unknown>;
	if (stmt.init) {
		if (stmt.init.type === "VariableDeclaration") {
			if (stmt.init.kind === "let" || stmt.init.kind === "const") {
				for (const d of stmt.init.declarations) collectPatternNames(d.id, letNames);
				for (const name of letNames) declareBinding(loopEnv, name, stmt.init.kind, undefined, false);
			} else {
				ops.hoistBlock([stmt.init], loopEnv, ctx);
			}
			initStep = ops.evalVarDecl(stmt.init, loopEnv, ctx);
		} else {
			initStep = ops.evalExpr(stmt.init, loopEnv, ctx);
		}
	}

	const afterBody = (sig: StmtSignal, iterEnv: Env): MaybePromise<StmtSignal> =>
		handleLoopSignal(sig, activeLabel, () => {
			const nextEnv = letNames.length > 0 ? copyLoopBindings(iterEnv, letNames) : iterEnv;
			return stmt.update ? chain(ops.evalExpr(stmt.update, nextEnv, ctx), () => runIter(nextEnv)) : runIter(nextEnv);
		});

	const runIter = (iterEnv: Env): MaybePromise<StmtSignal> => {
		while (true) {
			tick(ctx);
			const testRes = stmt.test ? ops.evalExpr(stmt.test, iterEnv, ctx) : true;
			if (isPromiseLike(testRes)) {
				return testRes.then((cond) =>
					!scriptScalar(cond)
						? NORMAL
						: chain(ops.evalStmt(stmt.body, iterEnv, ctx), (s) => afterBody(s, iterEnv)),
				);
			}
			if (!scriptScalar(testRes)) return NORMAL;
			const bodyRes = ops.evalStmt(stmt.body, iterEnv, ctx);
			if (isPromiseLike(bodyRes)) return bodyRes.then((s) => afterBody(s, iterEnv));
			const exit = exitSyncLoopSignal(bodyRes, activeLabel);
			if (exit) return exit;
			const nextEnv = letNames.length > 0 ? copyLoopBindings(iterEnv, letNames) : iterEnv;
			if (stmt.update) {
				const upd = ops.evalExpr(stmt.update, nextEnv, ctx);
				if (isPromiseLike(upd)) return upd.then(() => runIter(nextEnv));
			}
			iterEnv = nextEnv;
		}
	};

	return chain(initStep, () => runIter(loopEnv));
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
			if (decl.kind === "let" || decl.kind === "const") {
				const names: string[] = [];
				collectPatternNames(pat, names);
				for (const name of names) declareBinding(iterEnv, name, decl.kind, undefined, false);
			}
			return ops.bindPattern(pat, val, iterEnv, decl.kind, ctx);
		}
		return ops.bindPattern(stmt.left, val, iterEnv, "assign", ctx);
	};

	const runOneAsync = (val: unknown): MaybePromise<StmtSignal> => {
		const iterEnv = createEnv(env, false, env.thisValue);
		return chain(bindItem(val, iterEnv), () =>
			chain(ops.evalStmt(stmt.body, iterEnv, ctx), (sig) => handleLoopSignal(sig, activeLabel, step)),
		);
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
			if (isPromiseLike(bound)) {
				return bound.then(() =>
					chain(ops.evalStmt(stmt.body, iterEnv, ctx), (sig) => handleLoopSignal(sig, activeLabel, step)),
				);
			}
			const sig = ops.evalStmt(stmt.body, iterEnv, ctx);
			if (isPromiseLike(sig)) return sig.then((s) => handleLoopSignal(s, activeLabel, step));
			const exit = exitSyncLoopSignal(sig, activeLabel);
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
		const bindStep = stmt.handler.param
			? (() => {
					const names: string[] = [];
					collectPatternNames(stmt.handler.param, names);
					for (const name of names) declareBinding(catchEnv, name, "let", undefined, false);
					return ops.bindPattern(stmt.handler.param, err, catchEnv, "let", ctx);
				})()
			: undefined;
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

export function evalWhileStmt(
	test: Expression,
	body: Statement,
	testFirst: boolean,
	env: Env,
	ctx: ExecContext,
	activeLabel: string | null,
	ops: LoopEvalOps,
): MaybePromise<StmtSignal> {
	let first = true;
	const runBody = (): MaybePromise<StmtSignal> => {
		first = false;
		return chain(ops.evalStmt(body, env, ctx), (sig) => handleLoopSignal(sig, activeLabel, loop));
	};
	const loop = (): MaybePromise<StmtSignal> => {
		while (true) {
			tick(ctx);
			if (testFirst || !first) {
				const tRes = ops.evalExpr(test, env, ctx);
				if (isPromiseLike(tRes)) return tRes.then((cond) => (scriptScalar(cond) ? runBody() : NORMAL));
				if (!scriptScalar(tRes)) return NORMAL;
			}
			first = false;
			const bRes = ops.evalStmt(body, env, ctx);
			if (isPromiseLike(bRes)) return bRes.then((sig) => handleLoopSignal(sig, activeLabel, loop));
			const exit = exitSyncLoopSignal(bRes, activeLabel);
			if (exit) return exit;
		}
	};
	return loop();
}
