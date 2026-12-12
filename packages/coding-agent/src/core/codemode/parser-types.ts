/**
 * TypeScript type-annotation skipping helpers for the confined CodeMode JS parser.
 */

import type {
	AssignmentExpression,
	Expression,
	ObjectPatternProperty,
	ObjectProperty,
	Pattern,
	SourceLoc,
} from "./ast.ts";
import type { Token } from "./lexer.ts";
import { CodeModeSecurityError, CodeModeSyntaxError } from "./limits.ts";

export interface TypeSkipCursor {
	cur(): Token;
	peek(offset?: number): Token;
	next(): Token;
	match(type: Token["type"], value?: string): boolean;
	eat(type: Token["type"], value?: string): boolean;
	expect(type: Token["type"], value?: string): Token;
	enter(): void;
	exit(): void;
	consumeSemicolon(): void;
}

export function isTypeStartToken(tok: Token): boolean {
	return (
		tok.type === "id" ||
		tok.type === "string" ||
		tok.type === "number" ||
		(tok.type === "punc" && (tok.value === "(" || tok.value === "[" || tok.value === "{")) ||
		(tok.type === "kw" &&
			(tok.value === "typeof" ||
				tok.value === "void" ||
				tok.value === "null" ||
				tok.value === "true" ||
				tok.value === "false"))
	);
}

export function skipBalancedTokens(cursor: TypeSkipCursor, open: string, close: string): void {
	cursor.enter();
	try {
		cursor.expect("punc", open);
		let nesting = 1;
		while (nesting > 0) {
			const tok = cursor.cur();
			if (tok.type === "eof") {
				throw new CodeModeSyntaxError(`Unterminated '${open}'`, tok.line, tok.column);
			}
			if (tok.type === "punc" && tok.value === open) nesting++;
			else if (tok.type === "punc" && tok.value === close) nesting--;
			cursor.next();
		}
	} finally {
		cursor.exit();
	}
}

export function skipTypeArgs(cursor: TypeSkipCursor): void {
	if (!cursor.match("op", "<")) return;
	cursor.enter();
	try {
		cursor.next();
		let angleDepth = 1;
		while (angleDepth > 0) {
			const tok = cursor.cur();
			if (tok.type === "eof") {
				throw new CodeModeSyntaxError("Unterminated type parameter list", tok.line, tok.column);
			}
			if (tok.type === "punc" && (tok.value === "(" || tok.value === "[" || tok.value === "{")) {
				const close = tok.value === "(" ? ")" : tok.value === "[" ? "]" : "}";
				skipBalancedTokens(cursor, tok.value, close);
				continue;
			}
			if (tok.type === "op") {
				if (tok.value === "<") angleDepth++;
				else if (tok.value === ">") angleDepth--;
				else if (tok.value === ">>") angleDepth -= 2;
				else if (tok.value === ">>>") angleDepth -= 3;
			}
			cursor.next();
		}
	} finally {
		cursor.exit();
	}
}

function skipPrimaryType(cursor: TypeSkipCursor, stopBeforeBlock: boolean): void {
	while (
		cursor.match("id", "readonly") ||
		cursor.match("id", "keyof") ||
		cursor.match("id", "infer") ||
		cursor.match("kw", "typeof")
	) {
		cursor.next();
	}

	const tok = cursor.cur();
	if (tok.type === "punc" && tok.value === "(") {
		skipBalancedTokens(cursor, "(", ")");
		if (cursor.match("punc", "=>")) {
			cursor.next();
			skipUnionOrIntersection(cursor, stopBeforeBlock);
		}
	} else if (tok.type === "punc" && tok.value === "[") {
		skipBalancedTokens(cursor, "[", "]");
	} else if (tok.type === "punc" && tok.value === "{") {
		skipBalancedTokens(cursor, "{", "}");
	} else if (tok.type === "id" || tok.type === "kw" || tok.type === "string" || tok.type === "number") {
		cursor.next();
		while (cursor.eat("punc", ".")) {
			if (cursor.match("id") || cursor.match("kw")) cursor.next();
		}
		if (cursor.match("op", "<")) skipTypeArgs(cursor);
	} else if (cursor.eat("op", "-")) {
		cursor.expect("number");
	} else {
		throw new CodeModeSyntaxError(
			`Unexpected token '${tok.value || tok.type}' in type annotation`,
			tok.line,
			tok.column,
		);
	}

	while (cursor.match("punc", "[")) {
		skipBalancedTokens(cursor, "[", "]");
	}
	if (stopBeforeBlock && cursor.match("punc", "{")) return;
}

function skipUnionOrIntersection(cursor: TypeSkipCursor, stopBeforeBlock: boolean): void {
	if (cursor.match("op", "|") || cursor.match("op", "&")) cursor.next();
	skipPrimaryType(cursor, stopBeforeBlock);
	while (cursor.match("op", "|") || cursor.match("op", "&")) {
		cursor.next();
		skipPrimaryType(cursor, stopBeforeBlock);
	}
}

export function skipTypeAnnotation(cursor: TypeSkipCursor, stopBeforeBlock: boolean): void {
	cursor.enter();
	try {
		skipUnionOrIntersection(cursor, stopBeforeBlock);
	} finally {
		cursor.exit();
	}
}

export function isTypeScriptDeclaration(cursor: TypeSkipCursor): boolean {
	const tok = cursor.cur();
	if (tok.type !== "id") return false;
	const p1 = cursor.peek(1);
	if (p1.lineTerminatorBefore || p1.type !== "id") return false;
	const p2 = cursor.peek(2);
	if (tok.value === "interface") {
		return (
			(p2.type === "punc" && p2.value === "{") ||
			(p2.type === "op" && p2.value === "<") ||
			(p2.type === "kw" && p2.value === "extends")
		);
	}
	if (tok.value === "type") {
		return (p2.type === "assign" && p2.value === "=") || (p2.type === "op" && p2.value === "<");
	}
	return false;
}

export function skipTypeScriptDeclaration(cursor: TypeSkipCursor): void {
	const kw = cursor.next();
	cursor.next();
	if (cursor.match("op", "<")) skipTypeArgs(cursor);
	if (kw.value === "interface") {
		if (cursor.eat("kw", "extends")) {
			skipTypeAnnotation(cursor, true);
			while (cursor.eat("punc", ",")) skipTypeAnnotation(cursor, true);
		}
		skipBalancedTokens(cursor, "{", "}");
		return;
	}
	cursor.expect("assign", "=");
	skipTypeAnnotation(cursor, false);
	cursor.consumeSemicolon();
}

const FORBIDDEN_IDENTIFIERS = new Set(["eval", "Function"]);

export function assertAllowedIdentifierName(name: string, loc: SourceLoc): string {
	if (FORBIDDEN_IDENTIFIERS.has(name)) {
		throw new CodeModeSecurityError(`Forbidden identifier '${name}' (line ${loc.line}:${loc.column})`);
	}
	return name;
}

export function looksLikeArrowTokens(tokens: readonly Token[], startPos: number): boolean {
	const t0 = tokens[startPos];
	let idx = startPos;
	if (t0?.type === "id" && t0.value === "async") {
		const t1 = tokens[idx + 1];
		if (!t1 || t1.lineTerminatorBefore) return false;
		idx++;
	}
	const head = tokens[idx];
	if (!head) return false;
	if (head.type === "id") {
		const arrow = tokens[idx + 1];
		return arrow?.type === "punc" && arrow.value === "=>" && !arrow.lineTerminatorBefore;
	}
	if (head.type === "punc" && head.value === "(") {
		let parenDepth = 0;
		while (idx < tokens.length) {
			const t = tokens[idx++];
			if (t.type === "punc" && t.value === "(") parenDepth++;
			else if (t.type === "punc" && t.value === ")" && --parenDepth === 0) break;
		}
		if (parenDepth !== 0) return false;
		const after = tokens[idx];
		if (!after) return false;
		if (after.type === "punc" && after.value === "=>" && !after.lineTerminatorBefore) return true;
		if (after.type === "punc" && after.value === ":") {
			let p = 0;
			let b = 0;
			let a = 0;
			for (let j = idx + 1; j < tokens.length && j < idx + 64; j++) {
				const t = tokens[j];
				if (t.type === "punc") {
					if (t.value === "(") p++;
					else if (t.value === ")") p--;
					else if (t.value === "{") b++;
					else if (t.value === "}") b--;
					else if (t.value === "[") a++;
					else if (t.value === "]") a--;
					else if (t.value === "=>" && p === 0 && b === 0 && a === 0 && !t.lineTerminatorBefore) return true;
					else if ((t.value === ";" || t.value === ",") && p === 0 && b === 0 && a === 0) return false;
				}
			}
		}
	}
	return false;
}

export type NodeFields = { readonly type: string } | Omit<ObjectPatternProperty, keyof SourceLoc>;
export interface NodeFactory {
	node<const T extends NodeFields>(loc: SourceLoc, fields: T): T & SourceLoc;
}

export function convertExprToSimpleTarget(expr: Expression, factory: NodeFactory): Pattern {
	if (expr.type === "Identifier") {
		assertAllowedIdentifierName(expr.name, expr);
		return factory.node(expr, { type: "IdentifierPattern", name: expr.name });
	}
	if (expr.type === "MemberExpression" && !expr.optional) {
		return factory.node(expr, {
			type: "MemberPattern",
			object: expr.object,
			property: expr.property,
			computed: expr.computed,
		});
	}
	throw new CodeModeSyntaxError("Invalid left-hand side in assignment", expr.line, expr.column);
}

export function convertExprToPattern(expr: Expression, factory: NodeFactory): Pattern {
	if (expr.type === "ArrayExpression") {
		const elements: (Pattern | null)[] = [];
		for (const el of expr.elements) {
			if (el === null) {
				elements.push(null);
			} else if (el.type === "SpreadElement") {
				elements.push(
					factory.node(el, { type: "RestElement", argument: convertExprToPattern(el.argument, factory) }),
				);
			} else if (el.type === "AssignmentExpression" && el.operator === "=") {
				const assign = el as AssignmentExpression;
				elements.push(factory.node(assign, { type: "AssignmentPattern", left: assign.left, right: assign.right }));
			} else {
				elements.push(convertExprToPattern(el, factory));
			}
		}
		return factory.node(expr, { type: "ArrayPattern", elements });
	}
	if (expr.type === "ObjectExpression") {
		const properties: ObjectPatternProperty[] = [];
		let rest: Pattern | null = null;
		for (const prop of expr.properties) {
			if (prop.type === "SpreadElement") {
				rest = convertExprToPattern(prop.argument, factory);
				continue;
			}
			const op = prop as ObjectProperty & { coverDefault?: Expression };
			const valuePat = op.coverDefault
				? factory.node(op, {
						type: "AssignmentPattern",
						left: convertExprToPattern(op.value, factory),
						right: op.coverDefault,
					})
				: convertExprToPattern(op.value, factory);
			properties.push(factory.node(op, { key: op.key, computed: op.computed, value: valuePat }));
		}
		return factory.node(expr, { type: "ObjectPattern", properties, rest });
	}
	return convertExprToSimpleTarget(expr, factory);
}
