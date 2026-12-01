/**
 * Strongly-typed AST node definitions for the confined JavaScript subset executed by CodeMode.
 */

export interface SourceLoc {
	readonly line: number;
	readonly column: number;
}

export type BinaryOperator =
	| "+"
	| "-"
	| "*"
	| "/"
	| "%"
	| "**"
	| "<<"
	| ">>"
	| ">>>"
	| "<"
	| "<="
	| ">"
	| ">="
	| "in"
	| "instanceof"
	| "=="
	| "!="
	| "==="
	| "!=="
	| "&"
	| "^"
	| "|";

export type LogicalOperator = "&&" | "||" | "??";

export type AssignmentOperator =
	| "="
	| "+="
	| "-="
	| "*="
	| "/="
	| "%="
	| "**="
	| "<<="
	| ">>="
	| ">>>="
	| "&="
	| "^="
	| "|="
	| "&&="
	| "||="
	| "??=";

export type UnaryOperator = "!" | "~" | "+" | "-" | "typeof" | "void" | "delete";

export interface Program extends SourceLoc {
	readonly type: "Program";
	readonly body: readonly Statement[];
}

export type Statement =
	| BlockStatement
	| VariableDeclaration
	| FunctionDeclaration
	| ExpressionStatement
	| ReturnStatement
	| IfStatement
	| WhileStatement
	| DoWhileStatement
	| ForStatement
	| ForInOfStatement
	| SwitchStatement
	| LabeledStatement
	| BreakStatement
	| ContinueStatement
	| TryStatement
	| ThrowStatement
	| EmptyStatement;

export interface BlockStatement extends SourceLoc {
	readonly type: "BlockStatement";
	readonly body: readonly Statement[];
}

export interface VariableDeclaration extends SourceLoc {
	readonly type: "VariableDeclaration";
	readonly kind: "const" | "let" | "var";
	readonly declarations: readonly VariableDeclarator[];
}

export interface VariableDeclarator extends SourceLoc {
	readonly type: "VariableDeclarator";
	readonly id: Pattern;
	readonly init: Expression | null;
}

export interface FunctionDeclaration extends SourceLoc {
	readonly type: "FunctionDeclaration";
	readonly id: string;
	readonly params: readonly Pattern[];
	readonly body: BlockStatement;
	readonly async: boolean;
}

export interface ExpressionStatement extends SourceLoc {
	readonly type: "ExpressionStatement";
	readonly expression: Expression;
}

export interface ReturnStatement extends SourceLoc {
	readonly type: "ReturnStatement";
	readonly argument: Expression | null;
}

export interface IfStatement extends SourceLoc {
	readonly type: "IfStatement";
	readonly test: Expression;
	readonly consequent: Statement;
	readonly alternate: Statement | null;
}

export interface WhileStatement extends SourceLoc {
	readonly type: "WhileStatement";
	readonly test: Expression;
	readonly body: Statement;
}

export interface DoWhileStatement extends SourceLoc {
	readonly type: "DoWhileStatement";
	readonly body: Statement;
	readonly test: Expression;
}

export interface ForStatement extends SourceLoc {
	readonly type: "ForStatement";
	readonly init: VariableDeclaration | Expression | null;
	readonly test: Expression | null;
	readonly update: Expression | null;
	readonly body: Statement;
}

export interface ForInOfStatement extends SourceLoc {
	readonly type: "ForInOfStatement";
	readonly kind: "in" | "of";
	readonly await: boolean;
	readonly left: VariableDeclaration | Pattern;
	readonly right: Expression;
	readonly body: Statement;
}

export interface SwitchStatement extends SourceLoc {
	readonly type: "SwitchStatement";
	readonly discriminant: Expression;
	readonly cases: readonly SwitchCase[];
}

export interface SwitchCase extends SourceLoc {
	readonly type: "SwitchCase";
	readonly test: Expression | null;
	readonly consequent: readonly Statement[];
}

export interface LabeledStatement extends SourceLoc {
	readonly type: "LabeledStatement";
	readonly label: string;
	readonly body: Statement;
}

export interface BreakStatement extends SourceLoc {
	readonly type: "BreakStatement";
	readonly label: string | null;
}

export interface ContinueStatement extends SourceLoc {
	readonly type: "ContinueStatement";
	readonly label: string | null;
}

export interface TryStatement extends SourceLoc {
	readonly type: "TryStatement";
	readonly block: BlockStatement;
	readonly handler: CatchClause | null;
	readonly finalizer: BlockStatement | null;
}

export interface CatchClause extends SourceLoc {
	readonly type: "CatchClause";
	readonly param: Pattern | null;
	readonly body: BlockStatement;
}

export interface ThrowStatement extends SourceLoc {
	readonly type: "ThrowStatement";
	readonly argument: Expression;
}

export interface EmptyStatement extends SourceLoc {
	readonly type: "EmptyStatement";
}

export type Pattern =
	| IdentifierPattern
	| AssignmentPattern
	| RestElement
	| ArrayPattern
	| ObjectPattern
	| MemberPattern;

export interface IdentifierPattern extends SourceLoc {
	readonly type: "IdentifierPattern";
	readonly name: string;
}

export interface AssignmentPattern extends SourceLoc {
	readonly type: "AssignmentPattern";
	readonly left: Pattern;
	readonly right: Expression;
}

export interface RestElement extends SourceLoc {
	readonly type: "RestElement";
	readonly argument: Pattern;
}

export interface ArrayPattern extends SourceLoc {
	readonly type: "ArrayPattern";
	readonly elements: readonly (Pattern | null)[];
}

export interface ObjectPattern extends SourceLoc {
	readonly type: "ObjectPattern";
	readonly properties: readonly ObjectPatternProperty[];
	readonly rest: Pattern | null;
}

export interface ObjectPatternProperty extends SourceLoc {
	readonly key: string | Expression;
	readonly computed: boolean;
	readonly value: Pattern;
}

export interface MemberPattern extends SourceLoc {
	readonly type: "MemberPattern";
	readonly object: Expression;
	readonly property: string | Expression;
	readonly computed: boolean;
}

export type Expression =
	| Identifier
	| Literal
	| RegExpLiteral
	| ThisExpression
	| TemplateLiteral
	| TaggedTemplateExpression
	| ArrayExpression
	| ObjectExpression
	| FunctionExpression
	| ArrowFunctionExpression
	| UnaryExpression
	| UpdateExpression
	| AwaitExpression
	| BinaryExpression
	| LogicalExpression
	| ConditionalExpression
	| AssignmentExpression
	| SequenceExpression
	| MemberExpression
	| CallExpression
	| NewExpression
	| ChainExpression;

export interface Identifier extends SourceLoc {
	readonly type: "Identifier";
	readonly name: string;
}

export interface Literal extends SourceLoc {
	readonly type: "Literal";
	readonly value: string | number | boolean | null | undefined;
}

export interface RegExpLiteral extends SourceLoc {
	readonly type: "RegExpLiteral";
	readonly pattern: string;
	readonly flags: string;
}

export interface ThisExpression extends SourceLoc {
	readonly type: "ThisExpression";
}

export interface TemplateLiteral extends SourceLoc {
	readonly type: "TemplateLiteral";
	readonly quasis: readonly string[];
	readonly rawQuasis: readonly string[];
	readonly expressions: readonly Expression[];
}

export interface TaggedTemplateExpression extends SourceLoc {
	readonly type: "TaggedTemplateExpression";
	readonly tag: Expression;
	readonly quasi: TemplateLiteral;
}

export interface SpreadElement extends SourceLoc {
	readonly type: "SpreadElement";
	readonly argument: Expression;
}

export interface ArrayExpression extends SourceLoc {
	readonly type: "ArrayExpression";
	readonly elements: readonly (Expression | SpreadElement | null)[];
}

export interface ObjectProperty extends SourceLoc {
	readonly type: "ObjectProperty";
	readonly key: string | Expression;
	readonly computed: boolean;
	readonly value: Expression;
	readonly method: boolean;
}

export interface ObjectExpression extends SourceLoc {
	readonly type: "ObjectExpression";
	readonly properties: readonly (ObjectProperty | SpreadElement)[];
}

export interface FunctionExpression extends SourceLoc {
	readonly type: "FunctionExpression";
	readonly id: string | null;
	readonly params: readonly Pattern[];
	readonly body: BlockStatement;
	readonly async: boolean;
}

export interface ArrowFunctionExpression extends SourceLoc {
	readonly type: "ArrowFunctionExpression";
	readonly params: readonly Pattern[];
	readonly body: BlockStatement | Expression;
	readonly async: boolean;
}

export interface UnaryExpression extends SourceLoc {
	readonly type: "UnaryExpression";
	readonly operator: UnaryOperator;
	readonly argument: Expression;
}

export interface UpdateExpression extends SourceLoc {
	readonly type: "UpdateExpression";
	readonly operator: "++" | "--";
	readonly argument: Expression;
	readonly prefix: boolean;
}

export interface AwaitExpression extends SourceLoc {
	readonly type: "AwaitExpression";
	readonly argument: Expression;
}

export interface BinaryExpression extends SourceLoc {
	readonly type: "BinaryExpression";
	readonly operator: BinaryOperator;
	readonly left: Expression;
	readonly right: Expression;
}

export interface LogicalExpression extends SourceLoc {
	readonly type: "LogicalExpression";
	readonly operator: LogicalOperator;
	readonly left: Expression;
	readonly right: Expression;
}

export interface ConditionalExpression extends SourceLoc {
	readonly type: "ConditionalExpression";
	readonly test: Expression;
	readonly consequent: Expression;
	readonly alternate: Expression;
}

export interface AssignmentExpression extends SourceLoc {
	readonly type: "AssignmentExpression";
	readonly operator: AssignmentOperator;
	readonly left: Pattern;
	readonly right: Expression;
}

export interface SequenceExpression extends SourceLoc {
	readonly type: "SequenceExpression";
	readonly expressions: readonly Expression[];
}

export interface MemberExpression extends SourceLoc {
	readonly type: "MemberExpression";
	readonly object: Expression;
	readonly property: string | Expression;
	readonly computed: boolean;
	readonly optional: boolean;
}

export interface CallExpression extends SourceLoc {
	readonly type: "CallExpression";
	readonly callee: Expression;
	readonly arguments: readonly (Expression | SpreadElement)[];
	readonly optional: boolean;
}

export interface NewExpression extends SourceLoc {
	readonly type: "NewExpression";
	readonly callee: Expression;
	readonly arguments: readonly (Expression | SpreadElement)[];
}

export interface ChainExpression extends SourceLoc {
	readonly type: "ChainExpression";
	readonly expression: Expression;
}
