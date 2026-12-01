/**
 * Recursive-descent parser for the confined JavaScript subset with practical TypeScript annotation tolerance.
 */

import type {
	ArrayPattern,
	AssignmentOperator,
	BinaryOperator,
	BlockStatement,
	CatchClause,
	Expression,
	FunctionDeclaration,
	LogicalOperator,
	ObjectExpression,
	ObjectPattern,
	ObjectPatternProperty,
	ObjectProperty,
	Pattern,
	Program,
	SourceLoc,
	SpreadElement,
	Statement,
	SwitchCase,
	TemplateLiteral,
	UnaryOperator,
	VariableDeclaration,
	VariableDeclarator,
} from "./ast.ts";
import { type Token, tokenize } from "./lexer.ts";
import {
	CodeModeLimitError,
	CodeModeSecurityError,
	CodeModeSyntaxError,
	MAX_AST_NODES,
	MAX_PARSE_DEPTH,
} from "./limits.ts";
import {
	assertAllowedIdentifierName,
	convertExprToPattern,
	convertExprToSimpleTarget,
	isTypeScriptDeclaration,
	isTypeStartToken,
	looksLikeArrowTokens,
	type NodeFactory,
	skipTypeAnnotation,
	skipTypeArgs,
	skipTypeScriptDeclaration,
	type TypeSkipCursor,
} from "./parser-types.ts";

const FORBIDDEN_KEYWORDS = new Set(["import", "export", "with", "debugger"]);

const BINARY_PRECEDENCE: Readonly<Record<string, number>> = {
	"??": 4,
	"||": 5,
	"&&": 6,
	"|": 7,
	"^": 8,
	"&": 9,
	"==": 10,
	"!=": 10,
	"===": 10,
	"!==": 10,
	"<": 11,
	"<=": 11,
	">": 11,
	">=": 11,
	in: 11,
	instanceof: 11,
	"<<": 12,
	">>": 12,
	">>>": 12,
	"+": 13,
	"-": 13,
	"*": 14,
	"/": 14,
	"%": 14,
	"**": 15,
};

const UNARY_OPS = new Set<UnaryOperator>(["!", "~", "+", "-", "typeof", "void", "delete"]);

export function parseScript(source: string): Program {
	const tokens = tokenize(source);
	const parser = new Parser(tokens);
	return parser.parseProgram();
}

class Parser implements TypeSkipCursor, NodeFactory {
	private readonly tokens: readonly Token[];
	private pos = 0;
	private nodeCount = 0;
	private depth = 0;

	constructor(tokens: readonly Token[]) {
		this.tokens = tokens;
	}

	cur(): Token {
		return this.tokens[this.pos] ?? this.tokens[this.tokens.length - 1];
	}

	peek(offset = 1): Token {
		const idx = this.pos + offset;
		return this.tokens[idx] ?? this.tokens[this.tokens.length - 1];
	}

	next(): Token {
		const tok = this.cur();
		if (this.pos < this.tokens.length - 1) this.pos++;
		return tok;
	}

	private loc(tok: Token = this.cur()): SourceLoc {
		return { line: tok.line, column: tok.column };
	}

	node<K extends string, T extends { readonly type: K }>(loc: SourceLoc, fields: T): T & SourceLoc {
		if (++this.nodeCount > MAX_AST_NODES) {
			throw new CodeModeLimitError(`Script exceeds maximum AST node limit of ${MAX_AST_NODES}`);
		}
		return { ...fields, line: loc.line, column: loc.column };
	}

	locNode<T extends object>(loc: SourceLoc, fields: T): T & SourceLoc {
		if (++this.nodeCount > MAX_AST_NODES) {
			throw new CodeModeLimitError(`Script exceeds maximum AST node limit of ${MAX_AST_NODES}`);
		}
		return { ...fields, line: loc.line, column: loc.column };
	}

	enter(): void {
		if (++this.depth > MAX_PARSE_DEPTH) {
			throw new CodeModeLimitError(`Script exceeds maximum parse nesting depth of ${MAX_PARSE_DEPTH}`);
		}
	}

	exit(): void {
		this.depth--;
	}

	match(type: Token["type"], value?: string): boolean {
		const tok = this.cur();
		if (tok.type !== type) return false;
		return value === undefined || tok.value === value;
	}

	eat(type: Token["type"], value?: string): boolean {
		if (!this.match(type, value)) return false;
		this.next();
		return true;
	}

	expect(type: Token["type"], value?: string): Token {
		const tok = this.cur();
		if (tok.type !== type || (value !== undefined && tok.value !== value)) {
			const expected = value ?? type;
			throw new CodeModeSyntaxError(
				`Expected '${expected}' but found '${tok.value || tok.type}'`,
				tok.line,
				tok.column,
			);
		}
		return this.next();
	}

	private assertAllowedIdentifier(name: string, loc: SourceLoc): string {
		return assertAllowedIdentifierName(name, loc);
	}

	consumeSemicolon(): void {
		if (this.eat("punc", ";")) return;
		const tok = this.cur();
		if (tok.type === "eof" || (tok.type === "punc" && tok.value === "}") || tok.lineTerminatorBefore) {
			return;
		}
		throw new CodeModeSyntaxError(`Expected ';' before '${tok.value || tok.type}'`, tok.line, tok.column);
	}

	parseProgram(): Program {
		const start = this.loc();
		const body: Statement[] = [];
		while (!this.match("eof")) {
			body.push(this.parseStatement());
		}
		return this.node(start, { type: "Program", body });
	}

	private parseStatement(): Statement {
		this.enter();
		try {
			const tok = this.cur();
			if (tok.type === "kw" && FORBIDDEN_KEYWORDS.has(tok.value)) {
				throw new CodeModeSecurityError(`Forbidden statement '${tok.value}' (line ${tok.line}:${tok.column})`);
			}
			if (isTypeScriptDeclaration(this)) {
				skipTypeScriptDeclaration(this);
				return this.node(tok, { type: "EmptyStatement" });
			}
			if (tok.type === "punc" && tok.value === ";") {
				this.next();
				return this.node(tok, { type: "EmptyStatement" });
			}
			if (tok.type === "punc" && tok.value === "{") {
				return this.parseBlock();
			}
			if (tok.type === "kw") {
				switch (tok.value) {
					case "const":
					case "let":
					case "var":
						return this.parseVariableDeclaration(false);
					case "function":
						return this.parseFunctionDeclaration(false);
					case "if":
						return this.parseIf();
					case "while":
						return this.parseWhile();
					case "do":
						return this.parseDoWhile();
					case "for":
						return this.parseFor();
					case "switch":
						return this.parseSwitch();
					case "return":
						return this.parseReturn();
					case "break":
					case "continue":
						return this.parseBreakOrContinue(tok.value);
					case "try":
						return this.parseTry();
					case "throw":
						return this.parseThrow();
					case "class":
						throw new CodeModeSyntaxError("Class declarations are not supported", tok.line, tok.column);
				}
			}
			if (
				tok.type === "id" &&
				tok.value === "async" &&
				!this.peek(1).lineTerminatorBefore &&
				this.peek(1).type === "kw" &&
				this.peek(1).value === "function"
			) {
				this.next();
				return this.parseFunctionDeclaration(true);
			}
			if (tok.type === "id" && this.peek(1).type === "punc" && this.peek(1).value === ":") {
				const label = this.next().value;
				this.next();
				return this.node(tok, { type: "LabeledStatement", label, body: this.parseStatement() });
			}
			const expr = this.parseExpression(true);
			this.consumeSemicolon();
			return this.node(tok, { type: "ExpressionStatement", expression: expr });
		} finally {
			this.exit();
		}
	}

	private parseBlock(): BlockStatement {
		const start = this.expect("punc", "{");
		const body: Statement[] = [];
		while (!this.match("punc", "}")) {
			if (this.match("eof")) {
				throw new CodeModeSyntaxError("Unexpected end of input in block", start.line, start.column);
			}
			body.push(this.parseStatement());
		}
		this.next();
		return this.node(start, { type: "BlockStatement", body });
	}

	private parseVariableDeclaration(inForHeader: boolean): VariableDeclaration {
		const start = this.next();
		const kind = start.value as "const" | "let" | "var";
		const declarations: VariableDeclarator[] = [];
		do {
			const dLoc = this.loc();
			const id = this.parseBindingPattern();
			if (this.eat("punc", ":")) skipTypeAnnotation(this, false);
			let init: Expression | null = null;
			if (this.eat("assign", "=")) {
				init = this.parseAssignment(!inForHeader);
			} else if (kind === "const" && !inForHeader) {
				throw new CodeModeSyntaxError("Missing initializer in const declaration", dLoc.line, dLoc.column);
			}
			declarations.push(this.node(dLoc, { type: "VariableDeclarator", id, init }));
		} while (this.eat("punc", ","));
		if (!inForHeader) this.consumeSemicolon();
		return this.node(start, { type: "VariableDeclaration", kind, declarations });
	}

	private parseFunctionDeclaration(isAsync: boolean): FunctionDeclaration {
		const start = this.expect("kw", "function");
		const idTok = this.expect("id");
		const id = this.assertAllowedIdentifier(idTok.value, idTok);
		if (this.match("op", "<")) skipTypeArgs(this);
		const params = this.parseParamList();
		if (this.eat("punc", ":")) skipTypeAnnotation(this, true);
		const body = this.parseBlock();
		return this.node(start, { type: "FunctionDeclaration", id, params, body, async: isAsync });
	}

	private parseParamList(): Pattern[] {
		this.expect("punc", "(");
		const params: Pattern[] = [];
		while (!this.match("punc", ")")) {
			const pLoc = this.loc();
			if (this.eat("punc", "...")) {
				const arg = this.parseBindingPattern();
				if (this.eat("punc", ":")) skipTypeAnnotation(this, false);
				params.push(this.node(pLoc, { type: "RestElement", argument: arg }));
				this.eat("punc", ",");
				break;
			}
			let pat = this.parseBindingPattern();
			this.eat("punc", "?");
			if (this.eat("punc", ":")) skipTypeAnnotation(this, false);
			if (this.eat("assign", "=")) {
				pat = this.node(pLoc, { type: "AssignmentPattern", left: pat, right: this.parseAssignment(true) });
			}
			params.push(pat);
			if (!this.eat("punc", ",")) break;
		}
		this.expect("punc", ")");
		return params;
	}

	private parseBindingPattern(): Pattern {
		this.enter();
		try {
			const tok = this.cur();
			if (tok.type === "id") {
				this.next();
				return this.node(tok, { type: "IdentifierPattern", name: this.assertAllowedIdentifier(tok.value, tok) });
			}
			if (tok.type === "punc" && tok.value === "[") return this.parseArrayPattern();
			if (tok.type === "punc" && tok.value === "{") return this.parseObjectPattern();
			throw new CodeModeSyntaxError(
				`Expected binding pattern, found '${tok.value || tok.type}'`,
				tok.line,
				tok.column,
			);
		} finally {
			this.exit();
		}
	}

	private parseBracketList<T>(
		parseRest: (loc: SourceLoc) => T,
		parseItem: () => T,
		stopOnRest: boolean,
	): (T | null)[] {
		const items: (T | null)[] = [];
		while (!this.match("punc", "]")) {
			if (this.eat("punc", ",")) {
				items.push(null);
				continue;
			}
			const eLoc = this.loc();
			if (this.eat("punc", "...")) {
				items.push(parseRest(eLoc));
				if (stopOnRest) {
					this.eat("punc", ",");
					break;
				}
			} else {
				items.push(parseItem());
			}
			if (!this.eat("punc", ",")) break;
		}
		this.expect("punc", "]");
		return items;
	}

	private parsePatternElementWithDefault(): Pattern {
		const loc = this.loc();
		const pat = this.parseBindingPattern();
		return this.eat("assign", "=")
			? this.node(loc, { type: "AssignmentPattern", left: pat, right: this.parseAssignment(true) })
			: pat;
	}

	private parseArrayPattern(): ArrayPattern {
		const start = this.expect("punc", "[");
		const elements = this.parseBracketList<Pattern>(
			(eLoc) => this.node(eLoc, { type: "RestElement", argument: this.parseBindingPattern() }),
			() => this.parsePatternElementWithDefault(),
			true,
		);
		return this.node(start, { type: "ArrayPattern", elements });
	}

	private readPropertyKey(
		allowComputedExpr: boolean,
		context: string,
	): { key: string | Expression; computed: boolean } {
		if (this.eat("punc", "[")) {
			const key = allowComputedExpr ? this.parseAssignment(true) : this.parseExpression(true);
			this.expect("punc", "]");
			return { key, computed: true };
		}
		const kTok = this.cur();
		if (kTok.type === "id" || kTok.type === "kw" || kTok.type === "string" || kTok.type === "number") {
			this.next();
			return { key: kTok.value, computed: false };
		}
		throw new CodeModeSyntaxError(`Expected property key in ${context}`, kTok.line, kTok.column);
	}

	private parseObjectPattern(): ObjectPattern {
		const start = this.expect("punc", "{");
		const properties: ObjectPatternProperty[] = [];
		let rest: Pattern | null = null;
		while (!this.match("punc", "}")) {
			const pLoc = this.loc();
			if (this.eat("punc", "...")) {
				rest = this.parseBindingPattern();
				this.eat("punc", ",");
				break;
			}
			const { key, computed } = this.readPropertyKey(false, "destructuring");
			let value: Pattern;
			if (this.eat("punc", ":")) {
				value = this.parsePatternElementWithDefault();
			} else {
				if (typeof key !== "string" || computed) {
					throw new CodeModeSyntaxError("Expected ':' after computed destructuring key", pLoc.line, pLoc.column);
				}
				const idPat = this.node(pLoc, { type: "IdentifierPattern", name: this.assertAllowedIdentifier(key, pLoc) });
				value = this.eat("assign", "=")
					? this.node(pLoc, { type: "AssignmentPattern", left: idPat, right: this.parseAssignment(true) })
					: idPat;
			}
			properties.push(this.locNode(pLoc, { key, computed, value }));
			if (!this.eat("punc", ",")) break;
		}
		this.expect("punc", "}");
		return this.node(start, { type: "ObjectPattern", properties, rest });
	}

	private parseIf(): Statement {
		const start = this.expect("kw", "if");
		this.expect("punc", "(");
		const test = this.parseExpression(true);
		this.expect("punc", ")");
		const consequent = this.parseStatement();
		const alternate = this.eat("kw", "else") ? this.parseStatement() : null;
		return this.node(start, { type: "IfStatement", test, consequent, alternate });
	}

	private parseWhile(): Statement {
		const start = this.expect("kw", "while");
		this.expect("punc", "(");
		const test = this.parseExpression(true);
		this.expect("punc", ")");
		return this.node(start, { type: "WhileStatement", test, body: this.parseStatement() });
	}

	private parseDoWhile(): Statement {
		const start = this.expect("kw", "do");
		const body = this.parseStatement();
		this.expect("kw", "while");
		this.expect("punc", "(");
		const test = this.parseExpression(true);
		this.expect("punc", ")");
		this.eat("punc", ";");
		return this.node(start, { type: "DoWhileStatement", body, test });
	}

	private parseFor(): Statement {
		const start = this.expect("kw", "for");
		const isAwait = this.eat("kw", "await");
		this.expect("punc", "(");

		let init: VariableDeclaration | Expression | null = null;
		if (!this.match("punc", ";")) {
			if (this.match("kw", "const") || this.match("kw", "let") || this.match("kw", "var")) {
				init = this.parseVariableDeclaration(true);
			} else {
				init = this.parseExpression(false);
			}
		}

		if (this.match("kw", "in") || this.match("id", "of")) {
			const kind = this.next().value as "in" | "of";
			if (isAwait && kind !== "of") {
				throw new CodeModeSyntaxError("'for await' is only valid with 'of'", start.line, start.column);
			}
			if (!init) throw new CodeModeSyntaxError(`Missing left-hand side in for-${kind}`, start.line, start.column);
			let left: VariableDeclaration | Pattern;
			if (init.type === "VariableDeclaration") {
				if (init.declarations.length !== 1 || init.declarations[0].init !== null) {
					throw new CodeModeSyntaxError(`Invalid variable declaration in for-${kind}`, start.line, start.column);
				}
				left = init;
			} else {
				left = this.exprToPattern(init);
			}
			const right = kind === "of" ? this.parseAssignment(true) : this.parseExpression(true);
			this.expect("punc", ")");
			return this.node(start, {
				type: "ForInOfStatement",
				kind,
				await: isAwait,
				left,
				right,
				body: this.parseStatement(),
			});
		}

		if (isAwait) throw new CodeModeSyntaxError("'for await' requires 'of'", start.line, start.column);
		this.expect("punc", ";");
		const test = this.match("punc", ";") ? null : this.parseExpression(true);
		this.expect("punc", ";");
		const update = this.match("punc", ")") ? null : this.parseExpression(true);
		this.expect("punc", ")");
		return this.node(start, { type: "ForStatement", init, test, update, body: this.parseStatement() });
	}

	private parseSwitch(): Statement {
		const start = this.expect("kw", "switch");
		this.expect("punc", "(");
		const discriminant = this.parseExpression(true);
		this.expect("punc", ")");
		this.expect("punc", "{");
		const cases: SwitchCase[] = [];
		while (!this.match("punc", "}")) {
			const cLoc = this.loc();
			let test: Expression | null = null;
			if (this.eat("kw", "case")) {
				test = this.parseExpression(true);
				this.expect("punc", ":");
			} else if (this.eat("kw", "default")) {
				this.expect("punc", ":");
			} else {
				throw new CodeModeSyntaxError("Expected 'case' or 'default' inside switch", cLoc.line, cLoc.column);
			}
			const consequent: Statement[] = [];
			while (
				!this.match("kw", "case") &&
				!this.match("kw", "default") &&
				!this.match("punc", "}") &&
				!this.match("eof")
			) {
				consequent.push(this.parseStatement());
			}
			cases.push(this.node(cLoc, { type: "SwitchCase", test, consequent }));
		}
		this.expect("punc", "}");
		return this.node(start, { type: "SwitchStatement", discriminant, cases });
	}

	private parseReturn(): Statement {
		const start = this.expect("kw", "return");
		let argument: Expression | null = null;
		const next = this.cur();
		if (
			next.type !== "eof" &&
			!(next.type === "punc" && (next.value === ";" || next.value === "}")) &&
			!next.lineTerminatorBefore
		) {
			argument = this.parseExpression(true);
		}
		this.consumeSemicolon();
		return this.node(start, { type: "ReturnStatement", argument });
	}

	private parseBreakOrContinue(kind: "break" | "continue"): Statement {
		const start = this.next();
		const label = this.match("id") && !this.cur().lineTerminatorBefore ? this.next().value : null;
		this.consumeSemicolon();
		return kind === "break"
			? this.node(start, { type: "BreakStatement", label })
			: this.node(start, { type: "ContinueStatement", label });
	}

	private parseTry(): Statement {
		const start = this.expect("kw", "try");
		const block = this.parseBlock();
		let handler: CatchClause | null = null;
		if (this.eat("kw", "catch")) {
			const cLoc = this.loc();
			let param: Pattern | null = null;
			if (this.eat("punc", "(")) {
				param = this.parseBindingPattern();
				if (this.eat("punc", ":")) skipTypeAnnotation(this, false);
				this.expect("punc", ")");
			}
			handler = this.node(cLoc, { type: "CatchClause", param, body: this.parseBlock() });
		}
		const finalizer = this.eat("kw", "finally") ? this.parseBlock() : null;
		if (!handler && !finalizer) {
			throw new CodeModeSyntaxError("Missing catch or finally after try", start.line, start.column);
		}
		return this.node(start, { type: "TryStatement", block, handler, finalizer });
	}

	private parseThrow(): Statement {
		const start = this.expect("kw", "throw");
		if (this.cur().lineTerminatorBefore) {
			throw new CodeModeSyntaxError("Illegal newline after throw", start.line, start.column);
		}
		const argument = this.parseExpression(true);
		this.consumeSemicolon();
		return this.node(start, { type: "ThrowStatement", argument });
	}

	private parseExpression(allowIn: boolean): Expression {
		const first = this.parseAssignment(allowIn);
		if (!this.match("punc", ",")) return first;
		const expressions: Expression[] = [first];
		while (this.eat("punc", ",")) expressions.push(this.parseAssignment(allowIn));
		return this.node(first, { type: "SequenceExpression", expressions });
	}

	private looksLikeArrow(): boolean {
		return looksLikeArrowTokens(this.tokens, this.pos);
	}

	private parseArrowFunction(): Expression {
		const start = this.loc();
		const isAsync = this.eat("id", "async");
		let params: Pattern[];
		if (this.match("id")) {
			const tok = this.next();
			params = [this.node(tok, { type: "IdentifierPattern", name: this.assertAllowedIdentifier(tok.value, tok) })];
		} else {
			params = this.parseParamList();
			if (this.eat("punc", ":")) skipTypeAnnotation(this, false);
		}
		const arrow = this.expect("punc", "=>");
		if (arrow.lineTerminatorBefore) {
			throw new CodeModeSyntaxError("Illegal newline before '=>'", arrow.line, arrow.column);
		}
		const body = this.match("punc", "{") ? this.parseBlock() : this.parseAssignment(true);
		return this.node(start, { type: "ArrowFunctionExpression", params, body, async: isAsync });
	}

	private parseAssignment(allowIn: boolean): Expression {
		this.enter();
		try {
			if (this.looksLikeArrow()) return this.parseArrowFunction();
			const left = this.parseConditional(allowIn);
			if (this.match("assign")) {
				const op = this.next().value as AssignmentOperator;
				const pattern = op === "=" ? this.exprToPattern(left) : this.exprToSimpleTarget(left);
				const right = this.parseAssignment(allowIn);
				return this.node(left, { type: "AssignmentExpression", operator: op, left: pattern, right });
			}
			return left;
		} finally {
			this.exit();
		}
	}

	private exprToSimpleTarget(expr: Expression): Pattern {
		return convertExprToSimpleTarget(expr, this);
	}

	private exprToPattern(expr: Expression): Pattern {
		return convertExprToPattern(expr, this);
	}

	private parseConditional(allowIn: boolean): Expression {
		const test = this.parseBinary(1, allowIn);
		if (!this.eat("punc", "?")) return test;
		const consequent = this.parseAssignment(true);
		this.expect("punc", ":");
		return this.node(test, {
			type: "ConditionalExpression",
			test,
			consequent,
			alternate: this.parseAssignment(allowIn),
		});
	}

	private parseBinary(minPrec: number, allowIn: boolean): Expression {
		let left = this.parseUnary();
		while (true) {
			const tok = this.cur();
			if (
				tok.type === "id" &&
				(tok.value === "as" || tok.value === "satisfies") &&
				!tok.lineTerminatorBefore &&
				isTypeStartToken(this.peek(1))
			) {
				this.next();
				skipTypeAnnotation(this, false);
				continue;
			}
			const op =
				tok.type === "op" || (tok.type === "kw" && (tok.value === "in" || tok.value === "instanceof"))
					? tok.value
					: "";
			if (!op || (!allowIn && op === "in")) break;
			const prec = BINARY_PRECEDENCE[op];
			if (prec === undefined || prec < minPrec) break;
			this.next();
			let right: Expression;
			if (op === "**") {
				this.enter();
				try {
					right = this.parseBinary(prec, allowIn);
				} finally {
					this.exit();
				}
			} else {
				right = this.parseBinary(prec + 1, allowIn);
			}
			left =
				op === "&&" || op === "||" || op === "??"
					? this.node(left, { type: "LogicalExpression", operator: op as LogicalOperator, left, right })
					: this.node(left, { type: "BinaryExpression", operator: op as BinaryOperator, left, right });
		}
		return left;
	}

	private parseUnary(): Expression {
		const tok = this.cur();
		const parseNestedUnary = (): Expression => {
			this.enter();
			try {
				return this.parseUnary();
			} finally {
				this.exit();
			}
		};
		if (tok.type === "op" && (tok.value === "++" || tok.value === "--")) {
			this.next();
			const arg = parseNestedUnary();
			this.exprToSimpleTarget(arg);
			return this.node(tok, {
				type: "UpdateExpression",
				operator: tok.value as "++" | "--",
				argument: arg,
				prefix: true,
			});
		}
		if (tok.type === "kw" && tok.value === "await") {
			this.next();
			return this.node(tok, { type: "AwaitExpression", argument: parseNestedUnary() });
		}
		if ((tok.type === "op" || tok.type === "kw") && UNARY_OPS.has(tok.value as UnaryOperator)) {
			this.next();
			return this.node(tok, {
				type: "UnaryExpression",
				operator: tok.value as UnaryOperator,
				argument: parseNestedUnary(),
			});
		}
		return this.parsePostfix();
	}

	private parsePostfix(): Expression {
		let expr = this.parseMemberOrCall(true);
		while (true) {
			const tok = this.cur();
			if (tok.type === "op" && (tok.value === "++" || tok.value === "--") && !tok.lineTerminatorBefore) {
				this.next();
				this.exprToSimpleTarget(expr);
				expr = this.node(expr, {
					type: "UpdateExpression",
					operator: tok.value as "++" | "--",
					argument: expr,
					prefix: false,
				});
				continue;
			}
			if (tok.type === "op" && tok.value === "!" && !tok.lineTerminatorBefore) {
				this.next();
				continue;
			}
			break;
		}
		return expr;
	}

	private parseMemberOrCall(allowCall: boolean): Expression {
		let expr = this.match("kw", "new") ? this.parseNew() : this.parsePrimary();
		let hasOptional = false;

		while (true) {
			const optional = this.eat("punc", "?.");
			if (optional) {
				if (!allowCall) {
					throw new CodeModeSyntaxError(
						"Optional chaining cannot appear in 'new' expression",
						expr.line,
						expr.column,
					);
				}
				hasOptional = true;
			}
			if ((optional || allowCall) && this.match("punc", "(")) {
				expr = this.node(expr, {
					type: "CallExpression",
					callee: expr,
					arguments: this.parseArguments(),
					optional,
				});
				continue;
			}
			if (this.eat("punc", "[")) {
				const prop = this.parseExpression(true);
				this.expect("punc", "]");
				expr = this.node(expr, {
					type: "MemberExpression",
					object: expr,
					property: prop,
					computed: true,
					optional,
				});
				continue;
			}
			if (optional || this.eat("punc", ".")) {
				const propTok = this.readPropertyName();
				expr = this.node(expr, {
					type: "MemberExpression",
					object: expr,
					property: propTok.value,
					computed: false,
					optional,
				});
				continue;
			}
			if (allowCall && (this.match("templateNoSub") || this.match("templateHead"))) {
				expr = this.node(expr, { type: "TaggedTemplateExpression", tag: expr, quasi: this.parseTemplateLiteral() });
				continue;
			}
			break;
		}
		return hasOptional ? this.node(expr, { type: "ChainExpression", expression: expr }) : expr;
	}

	private parseNew(): Expression {
		const start = this.expect("kw", "new");
		const callee = this.parseMemberOrCall(false);
		const args = this.match("punc", "(") ? this.parseArguments() : [];
		return this.node(start, { type: "NewExpression", callee, arguments: args });
	}

	private readPropertyName(): Token {
		const tok = this.cur();
		if (tok.type === "id" || tok.type === "kw") return this.next();
		throw new CodeModeSyntaxError(`Expected property name, found '${tok.value || tok.type}'`, tok.line, tok.column);
	}

	private parseArguments(): (Expression | SpreadElement)[] {
		this.expect("punc", "(");
		const args: (Expression | SpreadElement)[] = [];
		while (!this.match("punc", ")")) {
			const aLoc = this.loc();
			args.push(
				this.eat("punc", "...")
					? this.node(aLoc, { type: "SpreadElement", argument: this.parseAssignment(true) })
					: this.parseAssignment(true),
			);
			if (!this.eat("punc", ",")) break;
		}
		this.expect("punc", ")");
		return args;
	}

	private parsePrimary(): Expression {
		this.enter();
		try {
			const tok = this.cur();
			if (tok.type === "kw" && FORBIDDEN_KEYWORDS.has(tok.value)) {
				throw new CodeModeSecurityError(`Forbidden construct '${tok.value}' (line ${tok.line}:${tok.column})`);
			}
			if (tok.type === "id") {
				if (
					tok.value === "async" &&
					!this.peek(1).lineTerminatorBefore &&
					this.peek(1).type === "kw" &&
					this.peek(1).value === "function"
				) {
					this.next();
					return this.parseFunctionExpression(true);
				}
				this.next();
				if (tok.value === "undefined") return this.node(tok, { type: "Literal", value: undefined });
				return this.node(tok, { type: "Identifier", name: this.assertAllowedIdentifier(tok.value, tok) });
			}
			if (tok.type === "number") {
				this.next();
				return this.node(tok, { type: "Literal", value: tok.numValue ?? 0 });
			}
			if (tok.type === "string") {
				this.next();
				return this.node(tok, { type: "Literal", value: tok.value });
			}
			if (tok.type === "regex") {
				this.next();
				return this.node(tok, { type: "RegExpLiteral", pattern: tok.value, flags: tok.flags ?? "" });
			}
			if (tok.type === "templateNoSub" || tok.type === "templateHead") return this.parseTemplateLiteral();
			if (tok.type === "kw") {
				switch (tok.value) {
					case "true":
						this.next();
						return this.node(tok, { type: "Literal", value: true });
					case "false":
						this.next();
						return this.node(tok, { type: "Literal", value: false });
					case "null":
						this.next();
						return this.node(tok, { type: "Literal", value: null });
					case "this":
						this.next();
						return this.node(tok, { type: "ThisExpression" });
					case "function":
						return this.parseFunctionExpression(false);
				}
			}
			if (tok.type === "punc") {
				if (tok.value === "(") {
					this.next();
					const expr = this.parseExpression(true);
					this.expect("punc", ")");
					return expr;
				}
				if (tok.value === "[") return this.parseArrayLiteral();
				if (tok.value === "{") return this.parseObjectLiteral();
			}
			throw new CodeModeSyntaxError(`Unexpected token '${tok.value || tok.type}'`, tok.line, tok.column);
		} finally {
			this.exit();
		}
	}

	private parseFunctionExpression(isAsync: boolean): Expression {
		const start = this.expect("kw", "function");
		let id: string | null = null;
		if (this.match("id")) {
			const idTok = this.next();
			id = this.assertAllowedIdentifier(idTok.value, idTok);
		}
		if (this.match("op", "<")) skipTypeArgs(this);
		const params = this.parseParamList();
		if (this.eat("punc", ":")) skipTypeAnnotation(this, true);
		return this.node(start, { type: "FunctionExpression", id, params, body: this.parseBlock(), async: isAsync });
	}

	private parseTemplateLiteral(): TemplateLiteral {
		const start = this.cur();
		const quasis: string[] = [];
		const rawQuasis: string[] = [];
		const expressions: Expression[] = [];

		if (start.type === "templateNoSub") {
			this.next();
			quasis.push(start.value);
			rawQuasis.push(start.raw ?? start.value);
			return this.node(start, { type: "TemplateLiteral", quasis, rawQuasis, expressions });
		}

		const head = this.expect("templateHead");
		quasis.push(head.value);
		rawQuasis.push(head.raw ?? head.value);
		while (true) {
			expressions.push(this.parseExpression(true));
			if (this.match("templateMiddle")) {
				const mid = this.next();
				quasis.push(mid.value);
				rawQuasis.push(mid.raw ?? mid.value);
			} else if (this.match("templateTail")) {
				const tail = this.next();
				quasis.push(tail.value);
				rawQuasis.push(tail.raw ?? tail.value);
				break;
			} else {
				throw new CodeModeSyntaxError("Unterminated template expression", this.cur().line, this.cur().column);
			}
		}
		return this.node(start, { type: "TemplateLiteral", quasis, rawQuasis, expressions });
	}

	private parseArrayLiteral(): Expression {
		const start = this.expect("punc", "[");
		const elements = this.parseBracketList<Expression | SpreadElement>(
			(eLoc) => this.node(eLoc, { type: "SpreadElement", argument: this.parseAssignment(true) }),
			() => this.parseAssignment(true),
			false,
		);
		return this.node(start, { type: "ArrayExpression", elements });
	}

	private parseObjectLiteral(): ObjectExpression {
		const start = this.expect("punc", "{");
		const properties: (ObjectProperty | SpreadElement)[] = [];
		while (!this.match("punc", "}")) {
			const pLoc = this.loc();
			if (this.eat("punc", "...")) {
				properties.push(this.node(pLoc, { type: "SpreadElement", argument: this.parseAssignment(true) }));
				if (!this.eat("punc", ",")) break;
				continue;
			}
			let isAsyncMethod = false;
			if (this.match("id", "async") && !this.peek(1).lineTerminatorBefore) {
				const p1 = this.peek(1);
				if (
					p1.type === "id" ||
					p1.type === "kw" ||
					p1.type === "string" ||
					p1.type === "number" ||
					(p1.type === "punc" && p1.value === "[")
				) {
					isAsyncMethod = true;
					this.next();
				}
			}
			const { key, computed } = this.readPropertyKey(true, "object literal");
			if (this.match("punc", "(") || (this.match("op", "<") && this.peek(1).type === "id")) {
				if (this.match("op", "<")) skipTypeArgs(this);
				const params = this.parseParamList();
				if (this.eat("punc", ":")) skipTypeAnnotation(this, true);
				const fnExpr = this.node(pLoc, {
					type: "FunctionExpression",
					id: null,
					params,
					body: this.parseBlock(),
					async: isAsyncMethod,
				});
				properties.push(this.node(pLoc, { type: "ObjectProperty", key, computed, value: fnExpr, method: true }));
			} else if (isAsyncMethod) {
				throw new CodeModeSyntaxError("Expected '(' after async method name", pLoc.line, pLoc.column);
			} else if (this.eat("punc", ":")) {
				properties.push(
					this.node(pLoc, {
						type: "ObjectProperty",
						key,
						computed,
						value: this.parseAssignment(true),
						method: false,
					}),
				);
			} else {
				if (typeof key !== "string" || computed) {
					throw new CodeModeSyntaxError("Expected ':' after computed property name", pLoc.line, pLoc.column);
				}
				const idExpr = this.node(pLoc, { type: "Identifier", name: this.assertAllowedIdentifier(key, pLoc) });
				const prop = this.node(pLoc, {
					type: "ObjectProperty",
					key,
					computed: false,
					value: idExpr,
					method: false,
				}) as ObjectProperty & { coverDefault?: Expression };
				if (this.eat("assign", "=")) prop.coverDefault = this.parseAssignment(true);
				properties.push(prop);
			}
			if (!this.eat("punc", ",")) break;
		}
		this.expect("punc", "}");
		return this.node(start, { type: "ObjectExpression", properties });
	}
}
