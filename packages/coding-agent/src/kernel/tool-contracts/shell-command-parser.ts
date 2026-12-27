/** Pure POSIX/PowerShell command tokenizer and structural AST parser. */
export type ShellTokenKind = "arg" | "operator" | "pipe" | "redirect";
/** Text the shell runs or evaluates while it expands a word: `$(...)`, backticks, `<(...)`, `$((...))`, `${...}`. */
export interface ShellExpansion {
	readonly kind: "command" | "process" | "arithmetic" | "parameter";
	/** What is inside the delimiters. */
	readonly body: string;
	/** True when the expansion appeared inside double quotes (suppresses single-quote & process-sub rules). */
	readonly quoted?: true;
}
/** A PowerShell script block, subexpression, parenthesized pipeline, array or hashtable written inside a word. */
export interface ShellGroup {
	readonly kind: "block" | "subexpression" | "group" | "array" | "hashtable";
	/** What is inside the delimiters. */
	readonly body: string;
}
export interface ShellToken {
	kind: ShellTokenKind;
	value: string;
	/** POSIX expansions written outside single quotes, in order; their text stays in `value`. */
	expansions?: ShellExpansion[];
	/** PowerShell groups written in the word (also `$(...)` inside a double-quoted string), in order. */
	groups?: ShellGroup[];
	/** The word starts with a quoted string: a string literal, never a command name to PowerShell. */
	literal?: boolean;
	/** On POSIX: the word holds a quote or an escape, so the shell never reads it as a reserved word. */
	quoted?: boolean;
	/** With `compound` on POSIX: the word contains `$'...'` or `$"..."`. */
	dollarQuoted?: true;
	/** With `compound` on POSIX: raw source slice of the argument token. */
	raw?: string;
}
interface TokenizeOptions {
	operators: boolean;
	dialect: ShellCommandDialect;
	/**
	 * POSIX only: an unquoted `(` or `)` outside an expansion is its own operator token (`((` when two are adjacent), and
	 * `;;`, `;&`, `;;&` are one operator each, so a caller can read subshells, function definitions and `case` items.
	 */
	compound?: boolean;
}
export type ShellCommandDialect = "posix" | "powershell";
/**
 * One word as POSIX shell text: bare when it is made only of letters, digits and `_ @ % + = : , . / -`, otherwise single-quoted
 * with each embedded single quote closed, escaped and reopened. Every word a host writes into a command line goes through it.
 */
export function shellWord(word: string): string {
	return /^[A-Za-z0-9_@%+=:,./-]+$/u.test(word) ? word : `'${word.replace(/'/gu, "'\\''")}'`;
}
/**
 * How many directories a command line may leave its shell in before a gate that follows `cd` stops tracking them.
 * One bound for the read-only line and the credential guard, so both judge the same command lines.
 */
export const MAX_TRACKED_DIRECTORIES = 64;
function defaultShellCommandDialect(): ShellCommandDialect {
	// Pi exposes Bash-like source on every platform. Native PowerShell callers opt in explicitly.
	return "posix";
}
export function hasWindowsPathPrefix(value: string): boolean {
	return /^[A-Za-z]:/u.test(value) || value.startsWith("\\\\");
}
/** Characters that end an unquoted word. */
const WORD_END_RE = /[\s|&;<>()]/u;
/**
 * The index of the delimiter that closes a construct whose body starts at `start`, or -1 when it never closes.
 * Quotes and escapes inside are honoured, so a `)` inside a string does not close it.
 */
function closingIndex(
	input: string,
	start: number,
	open: string,
	close: string,
	dialect: ShellCommandDialect,
	allowComments = false,
): number {
	let [depth, quote, dollarSingle, dollar] = [1, undefined as "'" | '"' | undefined, false, false];
	const escapeChar = dialect === "powershell" ? "`" : "\\";
	for (let index = start; index < input.length; index++) {
		const char = input[index]!;
		if (char === escapeChar && (quote !== "'" || dollarSingle)) {
			[dollar, index] = [false, index + 1];
		} else if (quote) {
			if (char === quote) [quote, dollarSingle] = [undefined, false];
		} else if (allowComments && dialect === "posix" && char === "#") {
			if (index === start || /[\s;&|<>()]/u.test(input[index - 1]!))
				while (index + 1 < input.length && input[index + 1] !== "\n") index++;
			dollar = false;
		} else if (char === "'" || char === '"') {
			[quote, dollarSingle, dollar] = [char, dialect === "posix" && char === "'" && dollar, false];
		} else {
			dollar = char === "$";
			if (char === open && open !== close) depth++;
			else if (char === close && --depth === 0) return index;
		}
	}
	return -1;
}
/** Where a POSIX backtick substitution opened at `start` closes, or -1. */
function closingBacktick(input: string, start: number): number {
	for (let index = start; index < input.length; index++) {
		if (input[index] === "\\") index++;
		else if (input[index] === "`") return index;
	}
	return -1;
}
interface WordConstruct {
	/** Index of the construct's last character. */
	readonly end: number;
	readonly expansion?: ShellExpansion;
	readonly group?: ShellGroup;
}
function nextPosixCharIndex(input: string, start: number, dialect: ShellCommandDialect): number {
	let index = start;
	if (dialect === "posix") {
		while (input[index] === "\\" && input[index + 1] === "\n") index += 2;
	}
	return index;
}
/**
 * The expansion or group that starts at `index`: undefined when none does, null when it never closes. POSIX: `$(`,
 * `$((`, `${`, `$[` and backticks (also inside double quotes), `<(` and `>(` outside them. PowerShell: `$(` (also inside
 * double quotes), `${name}`, and outside quotes `@(`, `@{`, `(` and `{`.
 */
function wordConstructAt(
	input: string,
	index: number,
	dialect: ShellCommandDialect,
	quoted: boolean,
): WordConstruct | null | undefined {
	const char = input[index];
	const second = nextPosixCharIndex(input, index + 1, dialect);
	const next = input[second];
	const closed = (
		end: number,
		bodyStart: number,
		make: (body: string) => Pick<WordConstruct, "expansion" | "group">,
	): WordConstruct | null => (end < 0 ? null : { end, ...make(input.slice(bodyStart, end)) });
	if (dialect === "posix") {
		const exp = (kind: ShellExpansion["kind"]) => (body: string) => ({
			expansion: { kind, body, ...(quoted ? { quoted: true as const } : {}) },
		});
		const span = (s: number, o: string, c: string, k: ShellExpansion["kind"], comments = false) =>
			closed(closingIndex(input, s, o, c, dialect, comments), s, exp(k));
		if (char === "`") return closed(closingBacktick(input, index + 1), index + 1, exp("command"));
		if (char === "$" && next === "(") {
			const kind = input[nextPosixCharIndex(input, second + 1, dialect)] === "(" ? "arithmetic" : "command";
			return span(second + 1, "(", ")", kind, kind === "command");
		}
		if (char === "$" && next === "{") {
			if (/^[ \t\n|]/u.test(input[nextPosixCharIndex(input, second + 1, dialect)] ?? "")) return null;
			return span(second + 1, "{", "}", "parameter");
		}
		if (char === "$" && next === "[") return span(second + 1, "[", "]", "arithmetic");
		if (!quoted && (char === "<" || char === ">") && next === "(") return span(second + 1, "(", ")", "process", true);
		return undefined;
	}
	if (char === "$" && next === "(")
		return closed(closingIndex(input, index + 2, "(", ")", dialect), index + 2, (body) => ({
			group: { kind: "subexpression", body },
		}));
	if (char === "$" && next === "{") {
		const end = input.indexOf("}", index + 2);
		return end < 0 ? null : { end };
	}
	if (quoted) return undefined;
	if (char === "@" && (next === "(" || next === "{")) {
		const close = next === "(" ? ")" : "}";
		const kind = next === "(" ? "array" : "hashtable";
		return closed(closingIndex(input, index + 2, next, close, dialect), index + 2, (body) => ({
			group: { kind, body },
		}));
	}
	if (char === "(" || char === "{") {
		const close = char === "(" ? ")" : "}";
		const kind = char === "(" ? "group" : "block";
		return closed(closingIndex(input, index + 1, char, close, dialect), index + 1, (body) => ({
			group: { kind, body },
		}));
	}
	return undefined;
}
/** Whether a redirect token is followed by its target word; `2>&1` and `>&-` duplicate or close a descriptor instead. */
export function redirectTakesTarget(value: string): boolean {
	return !/&(?:\d+|-)$/u.test(value);
}
function tokenize(input: string, options: TokenizeOptions): ShellToken[] | null {
	if (input.includes("\0")) return null;
	const posix = options.dialect === "posix";
	const tokens: ShellToken[] = [];
	let [current, argumentStarted, quote, escaped, tokenStart] = [
		"",
		false,
		undefined as "'" | '"' | undefined,
		false,
		-1,
	];
	let [expansions, groups] = [[] as ShellExpansion[], [] as ShellGroup[]];
	let [literal, quotedWord, unquotedDollar, dollarQuotedWord, inDollarSingle] = [false, false, false, false, false];
	const compound = posix && options.compound === true;
	const pushArgument = (end = input.length) => {
		if (argumentStarted || current.length > 0) {
			const token: ShellToken = { kind: "arg", value: current };
			if (expansions.length > 0) token.expansions = expansions;
			if (groups.length > 0) token.groups = groups;
			if (literal) token.literal = true;
			if (posix && quotedWord) token.quoted = true;
			if (compound && dollarQuotedWord) token.dollarQuoted = true;
			if (compound && tokenStart >= 0) token.raw = input.slice(tokenStart, end);
			tokens.push(token);
		}
		[current, argumentStarted, expansions, groups, tokenStart] = ["", false, [], [], -1];
		[literal, quotedWord, unquotedDollar, dollarQuotedWord, inDollarSingle] = [false, false, false, false, false];
	};
	/** Copies the construct at `index` into the word: the new index, `index` itself when none starts there, -1 when it never closes. */
	const takeConstruct = (index: number): number => {
		const construct = wordConstructAt(input, index, options.dialect, quote !== undefined);
		if (construct === undefined) return index;
		if (construct === null) return -1;
		current += input.slice(index, construct.end + 1);
		if (construct.expansion) expansions.push(construct.expansion);
		if (construct.group) groups.push(construct.group);
		return construct.end;
	};
	for (let index = 0; index < input.length; index++) {
		const char = input[index]!;
		const next = input[index + 1];
		if (escaped) {
			current += char;
			escaped = false;
			continue;
		}
		// A line continuation: the shell removes the escape and the line break, joining the two lines into one word.
		if (char === (posix ? "\\" : "`") && quote !== "'") {
			if (next === "\n") {
				index++;
				continue;
			}
			if (next === "\r" && input[index + 2] === "\n") {
				index += 2;
				continue;
			}
		}
		if (!posix && char === "`" && quote !== "'") {
			escaped = true;
			continue;
		}
		if (posix && char === "\\" && quote !== "'") {
			if (hasWindowsPathPrefix(current)) {
				current += char;
				continue;
			}
			if (current === "" && next === "\\") {
				if (tokenStart < 0) tokenStart = index;
				current = "\\\\";
				quotedWord = true;
				index++;
				continue;
			}
			if (quote === '"' && next !== undefined && !'"$`\\'.includes(next)) {
				current += char;
				continue;
			}
			if (tokenStart < 0) tokenStart = index;
			escaped = true;
			quotedWord = true;
			unquotedDollar = false;
			continue;
		}
		if (quote) {
			if (char === quote) {
				[quote, inDollarSingle] = [undefined, false];
				continue;
			}
			if (inDollarSingle && char === "\\" && next !== undefined) {
				[current, index] = [current + char + next, index + 1];
				continue;
			}
			if (quote === '"') {
				const end = takeConstruct(index);
				if (end < 0) return null;
				if (end !== index) {
					index = end;
					continue;
				}
			}
			current += char;
			continue;
		}
		if (char === "'" || char === '"') {
			if (tokenStart < 0) tokenStart = index;
			if (posix && unquotedDollar) [dollarQuotedWord, inDollarSingle] = [true, char === "'"];
			unquotedDollar = false;
			if (current === "" && !argumentStarted) literal = true;
			argumentStarted = true;
			quotedWord = true;
			quote = char;
			continue;
		}
		// An unquoted `#` that starts a word comments out the rest of the line; the line break still ends the command.
		if (char === "#" && current === "" && !argumentStarted) {
			unquotedDollar = false;
			while (index + 1 < input.length && input[index + 1] !== "\n" && input[index + 1] !== "\r") index++;
			continue;
		}
		if (!posix && char === "<" && next === "#" && current === "" && !argumentStarted) {
			const end = input.indexOf("#>", index + 2);
			if (end < 0) return null;
			index = end + 1;
			continue;
		}
		const constructEnd = takeConstruct(index);
		if (constructEnd < 0) return null;
		if (constructEnd !== index) {
			if (tokenStart < 0) tokenStart = index;
			unquotedDollar = false;
			index = constructEnd;
			continue;
		}
		const after = (p: number) => nextPosixCharIndex(input, p, posix && quote !== "'" ? "posix" : "powershell");
		if (compound && (char === "(" || char === ")")) {
			pushArgument(index);
			const n1 = after(index + 1);
			const doubled = char === "(" && input[n1] === "(";
			tokens.push({ kind: "operator", value: doubled ? "((" : char });
			if (doubled) index = n1;
			continue;
		}
		if (compound && char === ";") {
			const n1 = after(index + 1);
			if (input[n1] === ";" || input[n1] === "&") {
				pushArgument(index);
				const n2 = after(n1 + 1);
				const doubled = input[n1] === ";" && input[n2] === "&";
				tokens.push({ kind: "operator", value: doubled ? ";;&" : `;${input[n1]}` });
				index = doubled ? n2 : n1;
				continue;
			}
		}
		if (options.operators && posix && char === "&") {
			const n1 = after(index + 1);
			if (input[n1] === ">") {
				pushArgument(index);
				const n2 = after(n1 + 1);
				const append = input[n2] === ">";
				tokens.push({ kind: "redirect", value: append ? "&>>" : "&>" });
				index = append ? n2 : n1;
				continue;
			}
		}
		if (options.operators && (char === "|" || char === "&" || char === ";" || char === "\n" || char === "\r")) {
			pushArgument(index);
			const n1 = after(index + 1);
			if (char === "|" && input[n1] === "&") {
				tokens.push({ kind: "pipe", value: "|&" });
				index = n1;
			} else if ((char === "|" || char === "&") && input[n1] === char) {
				tokens.push({ kind: "operator", value: `${char}${char}` });
				index = n1;
			} else tokens.push({ kind: char === "|" ? "pipe" : "operator", value: char });
			continue;
		}
		if (options.operators && (char === ">" || char === "<")) {
			let fileDescriptor = "";
			if (!argumentStarted && (posix ? /^\d+$/u : /^(?:\d+|\*)$/u).test(current)) {
				fileDescriptor = current;
				[current, expansions, groups, tokenStart] = ["", [], [], -1];
			} else pushArgument(index);
			let value = `${fileDescriptor}${char}`;
			const nextPos = after(index + 1);
			const pairChar = char === "<" ? ">" : "|";
			if (input[nextPos] === char) {
				value += char;
				index = nextPos;
				const afterDouble = posix && char === "<" ? after(index + 1) : -1;
				if (afterDouble >= 0 && (input[afterDouble] === "<" || input[afterDouble] === "-")) {
					value += input[afterDouble]!;
					index = afterDouble;
				}
			} else if (input[nextPos] === pairChar) {
				value += pairChar;
				index = nextPos;
			}
			const afterRedirect = after(index + 1);
			if (input[afterRedirect] === "&" && !/^\d*<</u.test(value)) {
				value += "&";
				index = afterRedirect;
				const dupStart = after(index + 1);
				const descriptor = /^(?:\d+|-)/u.exec(input.slice(dupStart))?.[0];
				const afterDup = descriptor === undefined ? undefined : input[dupStart + descriptor.length];
				if (descriptor !== undefined && (afterDup === undefined || WORD_END_RE.test(afterDup))) {
					value += descriptor;
					index = dupStart + descriptor.length - 1;
				}
			}
			tokens.push({ kind: "redirect", value });
			continue;
		}
		if (/\s/u.test(char)) {
			pushArgument(index);
			continue;
		}
		if (tokenStart < 0) tokenStart = index;
		current += char;
		unquotedDollar = posix && char === "$";
	}
	if (quote || escaped) return null;
	pushArgument(input.length);
	return tokens;
}
/** Tokenize one simple command while preserving the pre-existing quote/escape contract. */
export function tokenizeCommand(
	command: string,
	dialect: ShellCommandDialect = defaultShellCommandDialect(),
): string[] | null {
	return tokenize(command, { operators: false, dialect })?.map((token) => token.value) ?? null;
}
/** Tokenize a shell command and expose quote-aware command boundaries and redirects. */
export function tokenizeShellCommand(
	command: string,
	dialect: ShellCommandDialect = defaultShellCommandDialect(),
	options: { compound?: boolean } = {},
): ShellToken[] | null {
	return tokenize(command, { operators: true, dialect, compound: options.compound });
}
export interface ShellInvocationPrefixResult {
	args: string[];
	prefixes: string[];
	nonExecutingQuery: boolean;
	envExecutable?: string;
}
/** Parse shell environment assignments and supported command/env wrappers from one invocation. */
export function parseShellInvocationPrefixes(args: string[]): ShellInvocationPrefixResult {
	let index = 0;
	let nonExecutingQuery = false;
	let envExecutable: string | undefined;
	while (index < args.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(args[index] ?? "")) index++;
	if (args[index] === "command") {
		index++;
		while (index < args.length && args[index].startsWith("-")) {
			if (args[index] === "-v" || args[index] === "-V") nonExecutingQuery = true;
			index++;
		}
	}
	if (/(?:^|[\\/])env(?:\.(?:exe|cmd|bat))?$/iu.test(args[index] ?? "")) {
		envExecutable = args[index];
		index++;
		while (index < args.length) {
			const arg = args[index];
			if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(arg)) {
				index++;
				continue;
			}
			if (arg === "--") {
				index++;
				break;
			}
			if (arg === "-u" || arg === "--unset" || arg === "-C" || arg === "--chdir") {
				index += 2;
				continue;
			}
			if (arg.startsWith("--unset=") || arg.startsWith("--chdir=") || arg.startsWith("-")) {
				index++;
				continue;
			}
			break;
		}
	}
	return { args: args.slice(index), prefixes: args.slice(0, index), nonExecutingQuery, envExecutable };
}
/** Strip shell environment assignments and the supported command/env wrappers from one invocation. */
export function stripShellInvocationPrefixes(args: string[]): string[] {
	return parseShellInvocationPrefixes(args).args;
}
export interface ParsedCommand {
	envVars: Record<string, string>;
	coreCommandTokens: string[];
}
export function parseCommandPrefixes(
	command: string,
	dialect: ShellCommandDialect = defaultShellCommandDialect(),
): ParsedCommand | null {
	const tokens = tokenizeCommand(command, dialect);
	if (!tokens || tokens.length === 0) return null;
	const envVars: Record<string, string> = {};
	let index = 0;
	const envPattern = /^([a-zA-Z_][a-zA-Z0-9_]*)=(.*)$/u;
	while (index < tokens.length) {
		const match = tokens[index].match(envPattern);
		if (!match) break;
		envVars[match[1]] = match[2];
		index++;
	}
	return { envVars, coreCommandTokens: tokens.slice(index) };
}
export function isComplexShellCommand(command: string): boolean {
	return /[|><&;\n\r$`()*?[\]#]/u.test(command);
}
/**
 * Shell syntax a direct (shell-less) spawn of the same tokens cannot reproduce: expansions,
 * substitutions, globs and comments. Pipes and chains are not listed: a caller that parses the
 * command into a sequence (`parseShellCommandSequence`) decides about those stage by stage.
 */
export function hasShellOnlySyntax(command: string): boolean {
	return /[$`()*?[\]#]/u.test(command);
}
export interface ShellCommandSequence {
	/** One argument vector per simple command, in order. */
	invocations: string[][];
	/** The connector after each invocation (`&&`, `||`, `|`, `;`, newline); one fewer than invocations. */
	connectors: string[];
}
/**
 * Split a command into simple commands and the connectors between them. Redirects and empty stages
 * make the command opaque (undefined): the callers only reason about plain invocation chains.
 */
export interface ParseShellCommandSequenceOptions {
	/**
	 * `reject` (default): any redirection makes the command unparseable, the right answer for code that
	 * would run the stages itself. `drop`: redirections and their targets are removed, the right answer
	 * for code that only reads the output the shell produced (`cargo check 2>&1`, `cmd > log`).
	 */
	redirects?: "reject" | "drop";
}
function splitShellTokenSegments(
	tokens: readonly ShellToken[],
	options?: { rejectRedirects?: boolean; collectConnectors?: boolean },
): { invocations: string[][]; connectors: string[] } | undefined {
	const invocations: string[][] = [];
	const connectors: string[] = [];
	let invocation: string[] = [];
	let dropNextTarget = false;
	for (const token of tokens) {
		if (token.kind === "redirect") {
			if (options?.rejectRedirects) return undefined;
			// `2>&1` names its target inline; `>`, `>>`, `2>`, `<`, `>&file` take the next word as the target.
			dropNextTarget = redirectTakesTarget(token.value);
			continue;
		}
		if (token.kind === "arg" && dropNextTarget) {
			dropNextTarget = false;
			continue;
		}
		dropNextTarget = false;
		if (token.kind === "arg") {
			invocation.push(token.value);
			continue;
		}
		if (invocation.length === 0) {
			if (options?.collectConnectors) return undefined;
			continue;
		}
		invocations.push(invocation);
		if (options?.collectConnectors) connectors.push(token.value);
		invocation = [];
	}
	if (invocation.length === 0) {
		if (options?.collectConnectors) return undefined;
	} else {
		invocations.push(invocation);
	}
	return { invocations, connectors };
}
/**
 * Collect the word vectors of every non-empty command segment in `tokens`, dropping redirect
 * operators and any single target word immediately following a target-taking redirect.
 */
export function collectShellCommandWords(tokens: readonly ShellToken[]): string[][] {
	return splitShellTokenSegments(tokens)?.invocations ?? [];
}
export function parseShellCommandSequence(
	command: string,
	options?: ParseShellCommandSequenceOptions,
): ShellCommandSequence | undefined {
	const tokens = tokenizeShellCommand(command);
	if (!tokens) return undefined;
	return splitShellTokenSegments(tokens, {
		rejectRedirects: options?.redirects !== "drop",
		collectConnectors: true,
	});
}
/** `cd <one path>`: the only stage a filtered run replays into the session before the command. */
export function isChangeDirectoryInvocation(args: string[]): boolean {
	return args[0] === "cd" && args.length === 2 && args[1].length > 0;
}
/** A redirection of a simple or compound command: its operator and, unless it copies or closes a descriptor, its target. */
export interface ShellRedirection {
	readonly operator: string;
	readonly target?: ShellToken;
}
/**
 * One command of a POSIX command line read with its compound structure. `simple`: words and redirections. `group`:
 * `{ ...; }` or a `( ... )` subshell. `if`: every condition and branch list in order. `loop`: `for NAME [in WORDS]`,
 * `while` or `until` (its condition list) and its body. `case`: the word, every pattern and every item's list.
 */
export type ShellCompoundNode = (
	| { readonly kind: "simple"; readonly words: ShellToken[]; readonly redirections: ShellRedirection[] }
	| {
			readonly kind: "group";
			readonly subshell: boolean;
			readonly body: ShellCompoundNode[];
			readonly redirections: ShellRedirection[];
	  }
	| { readonly kind: "if"; readonly lists: ShellCompoundNode[][]; readonly redirections: ShellRedirection[] }
	| {
			readonly kind: "loop";
			readonly variable?: ShellToken;
			readonly words: ShellToken[];
			/** A `for NAME` without `in`: it iterates the positional parameters, not `words`. */
			readonly positional?: true;
			readonly condition: ShellCompoundNode[];
			readonly body: ShellCompoundNode[];
			readonly redirections: ShellRedirection[];
	  }
	| {
			readonly kind: "case";
			readonly word: ShellToken;
			readonly patterns: ShellToken[];
			readonly lists: ShellCompoundNode[][];
			readonly redirections: ShellRedirection[];
	  }
) & {
	/** Set on a command that reads the previous command's output (it follows `|` or `|&`): the two are one pipeline. */
	readonly piped?: true;
	readonly listOp?: "&&" | "||";
	readonly negated?: true;
};
/** How deep compound commands may nest before a reader of the structure stops. */
export const MAX_COMPOUND_DEPTH = 16;
const RESERVED_CLOSERS = new Set(["}", "then", "elif", "else", "fi", "do", "done", "esac"]);
const CASE_ITEM_ENDS = [";;", ";&", ";;&"];
const LIST_SEPARATORS = new Set([";", "&", "&&", "||", "\n", "\r", "|", "|&"]);
/**
 * Reads a POSIX command line tokenized with `compound` into its commands: brace groups, subshells, `if`, `for`,
 * `while`, `until` and `case`. Reserved words count only unquoted and where a command starts, so `echo done` and `'fi'`
 * stay words; a command that follows `|` or `|&` is marked `piped`. A string is why the line cannot be read: a function definition (it stays defined in the shell and runs
 * in place of the program a later command names), an arithmetic command or `for ((...))`, `select`, a here-document
 * (its text is not part of the structure), a construct left open, or nesting deeper than `MAX_COMPOUND_DEPTH`.
 */
export function parseShellCompound(
	tokens: readonly ShellToken[],
	options?: { readonly allowHereDocuments?: boolean },
): ShellCompoundNode[] | string {
	let index = 0;
	const reserved = (token: ShellToken | undefined): string | undefined =>
		token?.kind === "arg" && !token.quoted ? token.value : undefined;
	const isOperator = (token: ShellToken | undefined, values: readonly string[]): boolean =>
		token?.kind === "operator" && values.includes(token.value);
	const skip = (values: readonly string[]) => {
		while (isOperator(tokens[index], values)) index++;
	};
	const redirection = (redirections: ShellRedirection[]): string | undefined => {
		const token = tokens[index]!;
		if (!options?.allowHereDocuments && /^\d*<<-?$/u.test(token.value))
			return "it uses a here-document, whose text the gate does not judge";
		index++;
		if (!redirectTakesTarget(token.value)) {
			redirections.push({ operator: token.value });
			return undefined;
		}
		const target = tokens[index];
		if (target?.kind !== "arg") return "it redirects without naming a file";
		index++;
		redirections.push({ operator: token.value, target });
		return undefined;
	};
	/** Redirections written after a compound command's closing word apply to the whole command. */
	const closed = (
		closer: string,
		make: (redirections: ShellRedirection[]) => ShellCompoundNode,
	): ShellCompoundNode | string => {
		const redirections: ShellRedirection[] = [];
		while (tokens[index]?.kind === "redirect") {
			const refusal = redirection(redirections);
			if (refusal) return refusal;
		}
		if (tokens[index]?.kind === "arg")
			return `it writes ${tokens[index]!.value} after ${closer}, where no word belongs`;
		return make(redirections);
	};
	const expect = (word: string, construct: string): string | undefined => {
		if (reserved(tokens[index]) !== word) return `it has ${construct} without ${word}`;
		index++;
		return undefined;
	};
	const simple = (): ShellCompoundNode | string => {
		const words: ShellToken[] = [];
		const redirections: ShellRedirection[] = [];
		while (index < tokens.length) {
			const token = tokens[index]!;
			if (token.kind === "arg") {
				words.push(token);
				index++;
				continue;
			}
			if (token.kind === "redirect") {
				const refusal = redirection(redirections);
				if (refusal) return refusal;
				continue;
			}
			if (isOperator(token, ["(", "(("])) {
				if (words.length === 1 && token.value === "(" && isOperator(tokens[index + 1], [")"]))
					return `it defines the shell function ${words[0]!.value}, which stays defined in the shell and runs in place of the program a later command names`;
				return `it opens ${token.value} after ${words[0]?.value ?? "a redirection"}, where no command starts`;
			}
			break;
		}
		return { kind: "simple", words, redirections };
	};
	const list = (closers: ReadonlySet<string>, depth: number): ShellCompoundNode[] | string => {
		if (depth > MAX_COMPOUND_DEPTH)
			return `it nests compound commands deeper than the gate judges (${MAX_COMPOUND_DEPTH} levels)`;
		const nodes: ShellCompoundNode[] = [];
		let [piped, listOp, negated, andOrStart] = [false, undefined as "&&" | "||" | undefined, false, 0];
		while (index < tokens.length) {
			const token = tokens[index]!;
			if (token.kind === "operator" || token.kind === "pipe") {
				if (LIST_SEPARATORS.has(token.value)) {
					negated = false;
					if (token.value === "|" || token.value === "|&") [piped, listOp] = [true, undefined];
					else if (token.value === "&&" || token.value === "||") [piped, listOp] = [false, token.value];
					else if (token.value === "\n" || token.value === "\r")
						andOrStart = piped || listOp ? andOrStart : nodes.length;
					else {
						if (token.value === "&" && andOrStart < nodes.length)
							nodes.push({ kind: "group", subshell: true, body: nodes.splice(andOrStart), redirections: [] });
						[piped, listOp, andOrStart] = [false, undefined, nodes.length];
					}
					index++;
					continue;
				}
				if (closers.has(token.value)) return nodes;
			}
			const word = reserved(token);
			if (word !== undefined && closers.has(word)) return nodes;
			if (word === "!") {
				if (!piped) negated = !negated;
				index++;
				continue;
			}
			const node = command(depth);
			if (typeof node === "string") return node;
			if (!node) continue;
			const extra = { ...(piped ? { piped: true as const } : {}), ...(listOp ? { listOp } : {}) };
			nodes.push(
				piped || listOp || negated ? { ...node, ...extra, ...(negated ? { negated: true as const } : {}) } : node,
			);
			[piped, listOp, negated] = [false, undefined, false];
		}
		return closers.size === 0 ? nodes : `it leaves a compound command open (no ${[...closers].join(" or ")})`;
	};
	const command = (depth: number): ShellCompoundNode | string | undefined => {
		const token = tokens[index]!;
		const word = reserved(token);
		if (token.kind === "operator" || word === "{") {
			if (token.value === "((") return "it runs an arithmetic command ((...)), which can assign variables";
			if (token.value !== "(" && word !== "{") return `it has ${token.value} where a command starts`;
			const subshell = token.value === "(";
			const closer = subshell ? ")" : "}";
			index++;
			const body = list(new Set([closer]), depth + 1);
			if (typeof body === "string") return body;
			index++;
			return closed(closer, (redirections) => ({ kind: "group", subshell, body, redirections }));
		}
		switch (word) {
			case "if": {
				index++;
				const lists: ShellCompoundNode[][] = [];
				for (let next = "elif"; next === "elif"; ) {
					const condition = list(new Set(["then"]), depth + 1);
					if (typeof condition === "string") return condition;
					index++;
					const branch = list(new Set(["elif", "else", "fi"]), depth + 1);
					if (typeof branch === "string") return branch;
					lists.push(condition, branch);
					next = reserved(tokens[index++]) ?? "";
					if (next !== "else") continue;
					const otherwise = list(new Set(["fi"]), depth + 1);
					if (typeof otherwise === "string") return otherwise;
					lists.push(otherwise);
					index++;
				}
				return closed("fi", (redirections) => ({ kind: "if", lists, redirections }));
			}
			case "while":
			case "until": {
				index++;
				const condition = list(new Set(["do"]), depth + 1);
				if (typeof condition === "string") return condition;
				index++;
				const body = list(new Set(["done"]), depth + 1);
				if (typeof body === "string") return body;
				index++;
				return closed("done", (redirections) => ({ kind: "loop", words: [], condition, body, redirections }));
			}
			case "for": {
				index++;
				const variable = tokens[index];
				if (isOperator(variable, ["(("]))
					return "it runs an arithmetic for loop (for ((...))), which can assign variables";
				if (variable?.kind !== "arg") return "it has a for loop without a variable name";
				index++;
				skip(["\n", "\r"]);
				const words: ShellToken[] = [];
				const listed = reserved(tokens[index]) === "in";
				if (listed) {
					index++;
					while (tokens[index]?.kind === "arg") words.push(tokens[index++]!);
				}
				skip([";", "\n", "\r"]);
				const missing = expect("do", "a for loop");
				if (missing) return missing;
				const body = list(new Set(["done"]), depth + 1);
				if (typeof body === "string") return body;
				index++;
				return closed("done", (redirections) => ({
					kind: "loop",
					variable,
					words,
					...(listed ? {} : { positional: true as const }),
					condition: [],
					body,
					redirections,
				}));
			}
			case "case": {
				index++;
				const subject = tokens[index];
				if (subject?.kind !== "arg") return "it has a case statement without a word";
				index++;
				skip(["\n", "\r"]);
				const missing = expect("in", "a case statement");
				if (missing) return missing;
				const patterns: ShellToken[] = [];
				const lists: ShellCompoundNode[][] = [];
				for (skip(["\n", "\r"]); reserved(tokens[index]) !== "esac"; skip(["\n", "\r"])) {
					if (isOperator(tokens[index], ["("])) index++;
					for (;;) {
						const pattern = tokens[index];
						if (pattern?.kind !== "arg") return "it has a case item without a pattern";
						patterns.push(pattern);
						index++;
						if (tokens[index]?.kind !== "pipe" || tokens[index]!.value !== "|") break;
						index++;
					}
					if (!isOperator(tokens[index], [")"])) return "it has a case pattern without )";
					index++;
					const items = list(new Set([...CASE_ITEM_ENDS, "esac"]), depth + 1);
					if (typeof items === "string") return items;
					lists.push(items);
					if (isOperator(tokens[index], CASE_ITEM_ENDS)) index++;
				}
				index++;
				return closed("esac", (redirections) => ({ kind: "case", word: subject, patterns, lists, redirections }));
			}
			case "select":
				return "it uses select, which reads its choice from the terminal";
			case "function":
				return "it defines a shell function, which stays defined in the shell and runs in place of the program a later command names";
			default:
				if (word !== undefined && RESERVED_CLOSERS.has(word))
					return `it has ${word} without the command that opens it`;
				return simple();
		}
	};
	return list(new Set(), 0);
}
const WRAPPER_OPTION_SPECS =
	"builtin:|caffeinate:-t -w|chrt:|command:|doas:-u -C|exec:-a|nohup:|setsid:|taskset:|unbuffer:|" +
	"ionice:-c --class -n --classdata -p --pid -P --pgid -u --uid|nice:-n --adjustment|" +
	"stdbuf:-i -o -e --input --output --error|strace:-e -o -p -s -u -E -P -I -b -a -X|" +
	"time:-f --format -o --output|timeout:-s --signal -k --kill-after|" +
	"sudo:-u --user -g --group -C --close-from -D --chdir -R --chroot " +
	"-T --command-timeout -U --other-user -h --host -p --prompt -r --role -t --type";
/** Wrappers that run the rest of their arguments, with the options of theirs that take a value. */
export const RUNNING_WRAPPER_VALUE_OPTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
	WRAPPER_OPTION_SPECS.split("|").map((entry) => {
		const [name, flags] = entry.split(":");
		return [name!, new Set(flags ? flags.split(" ") : [])];
	}),
);
/** Wrappers whose first operand is a setting, not the program (`timeout 5 cmd`, `chrt 10 cmd`, `taskset 0x3 cmd`). */
export const WRAPPERS_WITH_SETTING_OPERAND = new Set(["chrt", "taskset", "timeout"]);
/** Index of the first word after options; `values` take the next word unless the value is attached. */
export function afterWrapperOptions(args: readonly string[], start: number, values: ReadonlySet<string>): number {
	let index = start;
	while (index < args.length) {
		const arg = args[index]!;
		if (arg === "--") return index + 1;
		if (!arg.startsWith("-") || arg === "-") return index;
		index += values.has(arg) ? 2 : 1;
	}
	return index;
}
export interface StrippedPosixHereDocuments {
	readonly text: string;
	readonly unclosed: boolean;
	readonly unquotedWithCommandSubstitution: boolean;
	readonly unresolvedReason?: string;
	readonly hereDocBodies?: readonly (string | null)[];
}
function hasTrailingUnescapedBackslash(line: string): boolean {
	let count = 0;
	for (let i = line.length - 1; i >= 0 && line[i] === "\\"; i--) count++;
	return count % 2 === 1;
}
/**
 * Per POSIX 2.7.4, an unquoted here-document body undergoes backslash-newline line folding before
 * expansion; escaped `\\`, `\$`, and `` \` `` must stay literal so odd/even backslash runs work accurately.
 */
function foldExpandableHereDocBody(bodyLines: readonly string[]): string {
	const raw = bodyLines.join("\n");
	let folded = "";
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		const next = raw[i + 1];
		if (ch === "\\" && next === "\n") i++;
		else if (ch === "\\" && next !== undefined && "\\$`".includes(next)) {
			folded += ch + next;
			i++;
		} else folded += ch;
	}
	return folded;
}
const EXPANDABLE_PARAM_RE =
	/^(?:[ \t\n|]|[#!]*[A-Za-z_]\w*(?:\[|:?=|:(?![-+?=])|@P)|(?:[0-9]+|[@*])(?::(?![-+?=])|@P))/u;
function expandableHereDocHasCommandSubstitution(folded: string): boolean {
	for (let i = 0; i < folded.length; i++) {
		const ch = folded[i]!;
		const next = folded[i + 1];
		if (ch === "\\" && next !== undefined && "\\$`".includes(next)) i++;
		else if (
			ch === "`" ||
			(ch === "$" &&
				(next === "(" ||
					next === "[" ||
					(next === "{" && (folded.indexOf("}", i + 2) < 0 || EXPANDABLE_PARAM_RE.test(folded.slice(i + 2))))))
		)
			return true;
	}
	return false;
}
const MAX_HEREDOC_RESCAN_CHARS = 16_384;
interface PendingHereDoc {
	index: number;
	delimiter: string;
	tabs: boolean;
	quoted: boolean;
	bodyLines: string[];
	logicalLine: string;
	pendingPhysical: string[];
}
/**
 * Strip POSIX here-document body lines using `tokenizeShellCommand` per complete statement so `<<` inside
 * quotes, escapes, comments, here-strings (`<<<`), and arithmetic `((1 << 2))` never registers a here-document,
 * while tracking unclosed bodies and command substitutions inside unquoted here-documents.
 */
export function stripPosixHereDocumentBodies(command: string): StrippedPosixHereDocuments {
	const plain = (text = command, unresolvedReason?: string): StrippedPosixHereDocuments => ({
		text,
		unclosed: false,
		unquotedWithCommandSubstitution: false,
		...(unresolvedReason ? { unresolvedReason } : {}),
	});
	if (command.includes("\0")) return plain(command, "POSIX shell command contains NUL bytes.");
	if (!command.includes("<<") && !command.includes("\\\n")) return plain();
	if (/[^\S \t\n]/u.test(command) && (command.includes("<<") || command.includes("<")))
		return plain(command, "POSIX shell command contains non-standard whitespace alongside a here-document marker.");
	const wholeTokens = tokenizeShellCommand(command, "posix", { compound: true });
	if (wholeTokens && !wholeTokens.some((token) => token.kind === "redirect" && /^\d*<<-?$/u.test(token.value)))
		return plain();
	if (command.includes("\\\n"))
		return plain(
			command,
			"POSIX shell command contains backslash-newline continuations alongside a here-document marker.",
		);
	const kept: string[] = [];
	const pending: PendingHereDoc[] = [];
	const hereDocBodies: (string | null)[] = [];
	let statementLines: string[] = [];
	let rescanChars = 0;
	let unquotedWithCommandSubstitution = false;
	for (const line of command.split("\n")) {
		if (pending.length > 0 && statementLines.length === 0) {
			const open = pending[0]!;
			if (open.quoted) {
				const candidate = open.tabs ? line.replace(/^\t+/u, "") : line;
				if (candidate === open.delimiter) pending.shift();
				else open.bodyLines.push(line);
				continue;
			}
			if (hasTrailingUnescapedBackslash(line)) {
				open.logicalLine += line.slice(0, -1);
				open.pendingPhysical.push(line);
				continue;
			}
			const fullLogical = open.logicalLine + line;
			open.logicalLine = "";
			const candidate = open.tabs ? fullLogical.replace(/^\t+/u, "") : fullLogical;
			if (candidate === open.delimiter) {
				const folded = foldExpandableHereDocBody(open.bodyLines);
				hereDocBodies[open.index] = folded;
				if (expandableHereDocHasCommandSubstitution(folded)) unquotedWithCommandSubstitution = true;
				pending.shift();
			} else {
				open.bodyLines.push(...open.pendingPhysical, line);
				open.pendingPhysical = [];
			}
			continue;
		}
		kept.push(line);
		statementLines.push(line);
		const statementText = statementLines.join("\n");
		if (statementLines.length > 1) {
			rescanChars += statementText.length;
			if (rescanChars > MAX_HEREDOC_RESCAN_CHARS)
				return plain(command, "Shell command exceeded the here-document prepass scan budget.");
		}
		const lineTokens = tokenizeShellCommand(statementText, "posix", { compound: true });
		if (lineTokens === null) continue;
		statementLines = [];
		const arithStack: Array<{ parens: number; sawHereDoc: boolean }> = [];
		for (let j = 0; j < lineTokens.length; j++) {
			const token = lineTokens[j]!;
			if (token.kind === "operator" && token.value === "((") {
				arithStack.push({ parens: 0, sawHereDoc: false });
				continue;
			}
			if (arithStack.length > 0) {
				const top = arithStack[arithStack.length - 1]!;
				if (token.kind === "operator" && token.value === "(") top.parens++;
				else if (token.kind === "operator" && token.value === ")") {
					if (top.parens > 0) top.parens--;
					else if (lineTokens[j + 1]?.kind === "operator" && lineTokens[j + 1]!.value === ")") {
						arithStack.pop();
						j++;
					} else {
						if (top.sawHereDoc)
							return plain(command, "Ambiguous nested subshell containing a here-document marker.");
						arithStack.pop();
					}
				} else if (token.kind === "redirect" && /^\d*<<-?$/u.test(token.value)) top.sawHereDoc = true;
				continue;
			}
			if (token.kind !== "redirect" || !/^\d*<<-?$/u.test(token.value)) continue;
			const target = lineTokens[j + 1];
			if (target?.kind !== "arg" || !target.value || target.expansions?.length || target.dollarQuoted)
				return plain(command, "Here-document delimiter uses unsupported or dynamic shell quoting.");
			if (target.value.includes("\\") || /(?:^|[ \t;&|()])(?:[A-Za-z]:\\|\\\\)/u.test(statementText))
				return plain(command, "Here-document opener contains backslash syntax with ambiguous Bash quoting.");
			const [delimiter, tabs, quoted] = [target.value, token.value.endsWith("-"), target.quoted === true];
			const index = hereDocBodies.length;
			hereDocBodies.push(null);
			pending.push({ index, delimiter, tabs, quoted, bodyLines: [], logicalLine: "", pendingPhysical: [] });
			j++;
		}
		if (arithStack.some((frame) => frame.sawHereDoc))
			return plain(command, "Ambiguous nested subshell containing a here-document marker.");
	}
	for (const open of pending) {
		if (open.quoted) continue;
		const folded = foldExpandableHereDocBody([...open.bodyLines, ...open.pendingPhysical]);
		hereDocBodies[open.index] = folded;
		if (expandableHereDocHasCommandSubstitution(folded)) unquotedWithCommandSubstitution = true;
	}
	return {
		text: kept.join("\n"),
		unclosed: pending.length > 0,
		unquotedWithCommandSubstitution,
		...(hereDocBodies.length > 0 ? { hereDocBodies } : {}),
	};
}
/** The line without the text of its here-documents (`<<EOF` ... `EOF`); the operator and delimiter stay. */
export function withoutHereDocumentText(command: string): string {
	return stripPosixHereDocumentBodies(command).text;
}
export interface NestedExpansionScripts {
	readonly scripts: readonly string[];
	readonly unresolved: readonly string[];
}
function scanBodyForSubstitutions(
	body: string,
	depth: number,
	inDouble: boolean,
	allowProcessSubst: boolean,
	out: { scripts: string[]; unresolved: string[] },
): void {
	let quote: "'" | '"' | undefined;
	for (let i = 0; i < body.length; i++) {
		const ch = body[i]!;
		if (quote === "'") {
			if (ch === "'") quote = undefined;
			continue;
		}
		if (ch === "\\") {
			i++;
			continue;
		}
		if (ch === "'" && !inDouble && quote !== '"') {
			quote = quote === "'" ? undefined : "'";
			continue;
		}
		if (ch === '"') {
			quote = quote === '"' ? undefined : quote ? quote : '"';
			continue;
		}
		const isProcessChar = ch === "<" || ch === ">";
		const allowProcessHere = allowProcessSubst && quote !== '"';
		if (ch !== "`" && ch !== "$" && (!isProcessChar || !allowProcessHere)) continue;
		const quotedHere = isProcessChar && allowProcessHere ? false : inDouble || quote === '"';
		const construct = wordConstructAt(body, i, "posix", quotedHere);
		if (construct === null) {
			out.unresolved.push("Shell expansion contains unterminated nested syntax.");
			return;
		}
		if (construct?.expansion) {
			const nested = extractNestedExpansionScripts([construct.expansion], depth + 1);
			out.scripts.push(...nested.scripts);
			out.unresolved.push(...nested.unresolved);
			i = construct.end;
		}
	}
}
/** Extract nested executable shell scripts and unresolved expansion findings from POSIX word expansions. */
export function extractNestedExpansionScripts(
	expansions: readonly ShellExpansion[] | undefined,
	depth = 0,
): NestedExpansionScripts {
	if (!expansions?.length) return { scripts: [], unresolved: [] };
	if (depth > 8) return { scripts: [], unresolved: ["Shell expansion nesting exceeded inspection limit."] };
	const out = { scripts: [] as string[], unresolved: [] as string[] };
	for (const { kind, body, quoted } of expansions) {
		if (kind === "command" || kind === "process") out.scripts.push(body);
		else if (kind === "parameter" && /^(?:\\\n)*[ \t\n|]/u.test(body))
			out.unresolved.push("Bash brace-command substitution cannot be inspected safely.");
		else if (kind === "parameter" || kind === "arithmetic")
			scanBodyForSubstitutions(body, depth, Boolean(quoted) || kind === "arithmetic", kind === "parameter", out);
	}
	return out;
}
/** The xargs options both readers know: flags, and options that take a value (`-I {}`, `-n 1`). */
export const XARGS_FLAGS = new Set(
	"-0 --null -r --no-run-if-empty -t --verbose -x --exit --show-limits -l -i --replace -e".split(" "),
);
const XARGS_VALUE_OPTION_NAMES =
	"-a --arg-file -d --delimiter -E -e --eof -I -i --replace -L --max-lines -l -n --max-args -P --max-procs -s --max-chars";
export const XARGS_VALUE_OPTIONS = new Set(XARGS_VALUE_OPTION_NAMES.split(" "));
/** Skip known wrapper options and return the first wrapped operand index, or an error string on unknown/malformed options. */
export function skipWrapperOptions(
	args: readonly string[],
	start: number,
	flags: ReadonlySet<string>,
	values: ReadonlySet<string>,
	onValue?: (option: string, value: string) => string | undefined,
): number | string {
	let index = start;
	const wrapper =
		(args[0] ?? "")
			.split(/[\\/]/u)
			.pop()
			?.toLowerCase()
			.replace(/\.(?:exe|cmd|bat)$/u, "") ?? "";
	while (index < args.length) {
		const arg = args[index]!;
		if (arg === "--") return index + 1;
		if (!arg.startsWith("-") || arg === "-") return index;
		if (flags.has(arg)) {
			index++;
			continue;
		}
		const long = /^(--[^=]+)=(.*)$/su.exec(arg);
		const option = long ? long[1]! : arg.startsWith("--") ? arg : arg.slice(0, 2);
		if (!values.has(option)) return `${wrapper} ${arg} is not an option the gate judges`;
		const value = long ? long[2] : !arg.startsWith("--") && arg.length > 2 ? arg.slice(2) : args[++index];
		if (value === undefined) return `${wrapper} ${arg} names no value`;
		const violation = onValue?.(option, value);
		if (violation) return violation;
		index++;
	}
	return index;
}
/** When `args[index]` is `env -S` / `--split-string`, returns the reassembled inner command line. */
export function parseEnvSplitString(args: readonly string[], index: number): string | undefined {
	const split = /^(?:-S|--split-string=?)(.*)$/su.exec(args[index] ?? "");
	if (!split) return undefined;
	const text = split[1] || args[index + 1] || "";
	const tailIndex = split[1] ? index + 1 : index + 2;
	return [text, ...args.slice(tailIndex)].join(" ").trim();
}
