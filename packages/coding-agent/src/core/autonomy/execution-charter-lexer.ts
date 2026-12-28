/** Context-aware, linear-time shell-command lexer and flag tables for ExecutionCharter parsing. */
import { gitNames } from "../../kernel/tool-contracts/read-only-shell-commands.ts";

export interface FlagSpec {
	readonly bare: RegExp;
	readonly inline: RegExp;
}

export type PushSlot = "remote" | "ref" | "name";
export type LexKind = "command" | "posix" | "win" | "push" | "tag" | "commit" | "bad" | "global";

export interface LexMode {
	readonly kind: LexKind;
	readonly open: boolean;
	readonly exe: boolean;
	readonly flags: FlagSpec;
	readonly argBoundaries: ReadonlySet<string>;
	readonly refusalItemRe: RegExp;
}

export interface LexCtx {
	readonly optVal: boolean;
	readonly prevFlag: string;
	readonly slot: PushSlot;
	readonly tokPrefix: string;
	readonly dash: boolean;
}

export interface ShellToken {
	readonly gapStart: number;
	readonly start: number;
	readonly end: number;
	readonly gap: string;
	readonly raw: string;
}

export interface GitCommandMatch {
	readonly index: number;
	readonly end: number;
	readonly cmdLen: number;
	readonly optEnd: number;
	readonly verb: string | undefined;
	readonly exe: boolean;
	readonly unclear: boolean;
}

export const EMPTY_CTX: LexCtx = { optVal: false, prevFlag: "", slot: "remote", tokPrefix: "", dash: false };

function makeFlagSpec(short: string, long: string, opt = "", optLong = ""): FlagSpec {
	const prefix = `-[^-${short}${opt}=\\s]*`;
	const names = optLong ? `${long}|${optLong}` : long;
	return {
		bare: new RegExp(`^(?:${prefix}[${short}]|--(?:${long}))$`, ""),
		inline: new RegExp(`^--(?:${names})=|^${prefix}[${short}${opt}].`, ""),
	};
}

export const PUSH_VALUES = "push-option|repo|receive-pack|exec";
export const PUSH_REPO = /^--repo(?:=|$)/i;
export const pushFlags = makeFlagSpec("o", PUSH_VALUES, "", "signed|force-with-lease|recurse-submodules");
export const tagFlags = makeFlagSpec("mFu", "message|file|local-user|cleanup|trailer|points-at|sort|format");
const COMMIT_VALUES =
	"message|file|reuse-message|reedit-message|fixup|squash|author|date|template|cleanup|trailer|pathspec-from-file";
export const commitFlags = makeFlagSpec("mFcCt", COMMIT_VALUES, "Su", "gpg-sign|untracked-files");
const GIT_LONG_VAL_OPT_NAMES = "git-dir|work-tree|namespace|exec-path|super-prefix|config-env|attr-source";
export const globalFlags = makeFlagSpec("cC", GIT_LONG_VAL_OPT_NAMES);
const mixedLong = `${PUSH_VALUES}|message|file|local-user|cleanup|trailer|points-at|sort|format|${COMMIT_VALUES}|${GIT_LONG_VAL_OPT_NAMES}`;
export const mixedFlags = makeFlagSpec(
	"omFcCt",
	mixedLong,
	"Su",
	"signed|force-with-lease|recurse-submodules|gpg-sign|untracked-files",
);
const globalScanFlags = makeFlagSpec(
	"omFcCtu",
	mixedLong,
	"S",
	"signed|force-with-lease|recurse-submodules|gpg-sign|untracked-files",
);
const GIT_LONG_OPT_RE =
	/^--(?:version|help|(?:exec|html|man|info)-path|paginate|no-(?:pager|replace-objects|lazy-fetch|optional-locks|advice)|bare|(?:literal|glob|noglob|icase)-pathspecs)$/i;
export const T_SWITCH =
	/^(?:--(?:force|delete|set-upstream|no-tags|(?:no-)?(?:verify|thin|progress|atomic|follow-tags|force-if-includes|signed|force-with-lease|recurse-submodules|prune)|quiet|verbose|dry-run|porcelain|ipv[46])|-[qvfnu46d]+)$/i;
export const TAG_REFSPEC_RE = /^(?:[^:]*:)?\+?refs\/tags\/[^:]*$/i;
export const GIT_VERBS = ["push", "commit", "branch"];
const GIT_VERB_RE = /^(?:pull|tag|push|commit|branch)$/i;
const GIT_SUBS_SRC = `${gitNames.builtins} ${gitNames.network}`.replaceAll(" ", "|");
const GIT_SUBS_RE = new RegExp(`^(?:${GIT_SUBS_SRC})(?![\\w-])`, "i");
export const GIT_SUB_AFTER = new RegExp(`^(?:[ \\t]+(?:${GIT_SUBS_SRC})(?![\\w-])|$)`, "i");
const SHORT_PUSH_VAL_PREFIX_RE = /^-[qvfnu46d]*o$/i;
const SHORT_OPT_QUOTE_PREFIX_RE = /^-[a-z46]*[cmoFuSt]$/i;
const GLOBAL_INLINE_FLAG_RE = /^(?:-c|--[\w-]+=)/i;
const WIN_ROOT_RE = /^(?:[a-z]:[\\/]|\\\\|\.{1,2}\\)/i;
const WIN_Q_ROOT_RE = /^(?:[\w.-]+=)?(?:[a-z]:[\\/]|\\\\|\.{1,2}\\)/i;
const WINDOWS_PATH_RE = /^(?:[\w.-]+=)?(?:["'`]?(?:[a-z]:[\\/]|\\\\|\.{1,2}\\(?=[\w.\\]))|[\w.-]*\\(?=[\w.]))/i;
export const WINDOWS_ARG_RE =
	/^(?:[\w.-]+=|-(?:[qvfnu46d]*o|[aefinopqsvz]*[mFcCtSu]))?(?![a-z]:\/\/)(?:[a-z]:[\\/]|\\\\)/i;
const QUOTE_END_RE = /(?:[.!?]*(?:[\s,;&()[\]{}|]|$)|[.:/](?:do|don'?t|never|no|without)[\s(])/iy;
const OPEN_QUOTE_STOP_RE = /[\r\n,;&]|[^\S\r\n](?:and|or|but|do|don'?t|never|no|without)\b/i;
const LIT_NEG_RE = /\b(?:do[^\S\r\n]+not|don'?t|never|no|without|not(?=[^\S\r\n]+full[^\S\r\n]*authorization\b))\b/i;
const LIT_NEG_G_RE = /\b(?:do[^\S\r\n]+not|don'?t|never|no|without|not(?=[^\S\r\n]+full[^\S\r\n]*authorization\b))\b/gi;
const PADDED_PATH_RE = /^[ \t][^"\r\n]*\\"(?:[.!?]*(?:[\s,;&()[\]{}|]|$)|[.:/](?:do|don'?t|never|no|without)[\s(])/i;
const PULL_ARG_RE = /^(?:[ \t]+(?:--?[\w-]+|[\w.-]+\/|(?:origin|upstream)\b))/i;
const GIT_ANCHOR_RE =
	/\b(?:git\.exe|git|pull)\b|"(?:[^"\s,;&|\\/]*[\\/](?:[^"\r\n,;&|]*[\\/])?)?git(?:\.exe)?"|(?<!\w)'(?:[^'\s,;&|\\/]*[\\/](?:[^'\r\n,;&|]*[\\/])?)?git(?:\.exe)?'/gi;
const GIT_ANCHOR_AT_RE =
	/(?:(?:(?!-)[^\s,;&|"'`]*[\\/])?)(git\.exe|git|"(?:[^"\s,;&|\\/]*[\\/](?:[^"\r\n,;&|]*[\\/])?)?git(?:\.exe)?"|'(?:[^'\s,;&|\\/]*[\\/](?:[^'\r\n,;&|]*[\\/])?)?git(?:\.exe)?'|pull)/iy;

export const normFlag = (a: string) =>
	a.replace(/"([^"]*)"|'([^']*)'|`([^`]*)`/g, "$1$2$3").replace(/^--.*/, (f) => f.toLowerCase());
export const isEmptyQuoteSuffix = (tok: string) => /(?:""|''|``)$/.test(tok);
export const hasPosixEsc = (mode: LexMode) =>
	!mode.exe &&
	(mode.kind === "push" || mode.kind === "tag" || (!mode.open && mode.kind !== "command" && mode.kind !== "win"));
export const hasWinDq = (mode: LexMode) =>
	mode.exe || mode.open || mode.kind === "push" || mode.kind === "tag" || mode.kind === "global";

export function stripOuterQuotes(raw: string, posixEscape: boolean): string {
	let out = "";
	for (let i = 0; i < raw.length; i++) {
		const c = raw[i]!;
		if (c === "\\") {
			if (i + 1 < raw.length && (posixEscape || raw[i + 1] === "\\" || raw[i + 1] === '"')) i++;
			continue;
		}
		if (c === '"') {
			const close = findPosixDqClose(raw, i);
			if (close >= 0) {
				i = close;
				continue;
			}
			const winClose = !posixEscape ? findWinDqClose(raw, i) : -1;
			if (winClose >= 0 && raw[winClose - 1] === "\\") {
				i = winClose;
				continue;
			}
		} else if ((c === "'" || c === "`") && !(c === "'" && isDontApostrophe(raw, i))) {
			const close = findSimpleQuoteClose(raw, i);
			if (close >= 0) {
				i = close - 1;
				continue;
			}
		}
		out += c;
	}
	return out;
}

export function pushSlot(slot: PushSlot, word: string, flag = word.startsWith("-")): PushSlot {
	if (flag) return slot === "remote" && PUSH_REPO.test(word) ? "ref" : slot;
	return slot === "ref" && /^tag$/i.test(word) ? "name" : "ref";
}

export function needsValue(
	flags: FlagSpec,
	rawNorm: string,
	text: string,
	pos: number,
	userArgRe: RegExp,
	isMixed: boolean,
): boolean {
	if (flags.bare.test(rawNorm)) return true;
	if (!isMixed) return false;
	if (/^-[qvfnu46d]*o$/.test(rawNorm)) return true;
	if (!/^-[asf]*u$/.test(rawNorm)) return false;
	userArgRe.lastIndex = pos;
	return !!userArgRe.exec(text);
}

const isClauseSep = (c: string) => c === "," || c === ";" || c === "&" || c === "|";
const skipWs = (text: string, pos: number, end: number, all = false) => {
	while (pos < end && (all ? /\s/.test(text[pos]!) : text[pos] === " " || text[pos] === "\t")) pos++;
	return pos;
};

let lineCache = { text: "", start: -1, end: -1 };
function findLineEnd(text: string, pos: number): number {
	if (lineCache.text === text && pos >= lineCache.start && pos <= lineCache.end) return lineCache.end;
	let i = pos;
	while (i < text.length && text[i] !== "\r" && text[i] !== "\n") i++;
	lineCache = { text, start: pos, end: i };
	return i;
}

function isQuoteEnd(text: string, pos: number): boolean {
	if (pos >= text.length || text[pos] === "\r" || text[pos] === "\n") return true;
	QUOTE_END_RE.lastIndex = pos;
	return !!QUOTE_END_RE.exec(text);
}

function isDontApostrophe(text: string, pos: number): boolean {
	return (
		pos >= 4 &&
		text[pos] === "'" &&
		/^'t(?!\w)/i.test(text.slice(pos, pos + 3)) &&
		text.slice(pos - 3, pos).toLowerCase() === "don" &&
		/[.:/,([{\s]/.test(text[pos - 4]!)
	);
}

function isArgQuoteStart(text: string, qPos: number): boolean {
	if (qPos <= 0) return false;
	if (/[\s=]/.test(text[qPos - 1]!)) return true;
	let start = qPos;
	while (start > 0 && !/[\s,;&|]/.test(text[start - 1]!)) start--;
	return SHORT_OPT_QUOTE_PREFIX_RE.test(normFlag(text.slice(start, qPos)));
}

function findPosixDqClose(text: string, qPos: number): number {
	for (let i = qPos + 1; i < text.length; i++) {
		const c = text[i]!;
		if (c === "\r" || c === "\n") return -1;
		if (c === "\\") {
			if (i + 1 < text.length && text[i + 1] !== "\r" && text[i + 1] !== "\n") i++;
			continue;
		}
		if (c === '"') return i;
	}
	return -1;
}

function findWinDqClose(text: string, qPos: number): number {
	for (let i = qPos + 1; i < text.length; i++) {
		const c = text[i]!;
		if (c === "\r" || c === "\n") return -1;
		if (c === '"') return i;
	}
	return -1;
}

function findSimpleQuoteClose(text: string, qPos: number): number {
	const q = text[qPos]!;
	for (let i = qPos + 1; i < text.length; i++) {
		const c = text[i]!;
		if (c === "\r" || c === "\n") return -1;
		if (c === q) return i + 1;
	}
	return -1;
}

function findOpenQuoteEnd(text: string, qPos: number): number {
	const lineEnd = findLineEnd(text, qPos + 1);
	const m = OPEN_QUOTE_STOP_RE.exec(text.slice(qPos + 1, lineEnd));
	return m ? qPos + 1 + m.index : lineEnd;
}

/** Scans one whitespace/separator-delimited word with balanced quotes; returns -1 on any unclosed quote. */
function scanBalancedWord(text: string, start: number, lineEnd: number): number {
	let i = start;
	while (i < lineEnd && !/[\s,;&|]/.test(text[i]!)) {
		const c = text[i]!;
		if (c === '"') {
			const close = findPosixDqClose(text, i);
			if (close < 0) return -1;
			i = close + 1;
		} else if ((c === "'" || c === "`") && !(c === "'" && isDontApostrophe(text, i))) {
			const close = findSimpleQuoteClose(text, i);
			if (close < 0) return -1;
			i = close;
		} else {
			i++;
		}
	}
	return i;
}

function findBalancedLiteralEnd(
	text: string,
	qPos: number,
	open: boolean,
	refusalItemRe: RegExp,
	requireEnd = true,
): number {
	const q = text[qPos]!;
	if ((q !== "'" && q !== "`") || (q === "'" && isDontApostrophe(text, qPos))) return -1;
	const close = findSimpleQuoteClose(text, qPos);
	if (close < 0 || open) return close;
	if (requireEnd && !isQuoteEnd(text, close)) return -1;
	const body = text.slice(qPos + 1, close - 1);
	let inDq = false;
	let dqStart = 0;
	for (let i = 0; i < body.length; i++) {
		const c = body[i]!;
		if (c === "\\") {
			if (i + 1 >= body.length || body[i + 1] === q || body[i + 1] === "\r" || body[i + 1] === "\n") return -1;
			i++;
			continue;
		}
		if (c !== '"') continue;
		if (!inDq) {
			inDq = true;
			dqStart = i + 1;
			continue;
		}
		const inner = body.slice(dqStart, i);
		if (/[;,;&|]/.test(inner)) return -1;
		LIT_NEG_G_RE.lastIndex = 0;
		for (let neg = LIT_NEG_G_RE.exec(inner); neg; neg = LIT_NEG_G_RE.exec(inner)) {
			const rest = body.slice(dqStart + neg.index + neg[0].length);
			const gap = /^(?:[^\S\r\n]|\()+/.exec(rest);
			if (gap && refusalItemRe.test(rest.slice(gap[0].length))) return -1;
		}
		inDq = false;
	}
	if (!inDq) return close;
	const tail = body.slice(dqStart);
	if (/[,;&|]/.test(tail) || LIT_NEG_RE.test(tail)) return -1;
	return /["'`]/.test(text.slice(close, findLineEnd(text, close))) ? -1 : close;
}

function isInlineFlagPrefix(prefix: string, flags: FlagSpec, allowGlobal: boolean): boolean {
	if (!prefix) return false;
	const norm = normFlag(prefix);
	return (
		flags.bare.test(norm) ||
		flags.inline.test(norm) ||
		/^core\.worktree=$/i.test(norm) ||
		(allowGlobal &&
			(globalFlags.bare.test(norm) ||
				globalFlags.inline.test(norm) ||
				GLOBAL_INLINE_FLAG_RE.test(norm) ||
				SHORT_OPT_QUOTE_PREFIX_RE.test(norm)))
	);
}

function isFlagBeforeQuote(text: string, qPos: number, flags: FlagSpec, allowGlobal = false): boolean {
	let end = qPos;
	while (end > 0 && /[^\S\r\n]/.test(text[end - 1]!)) end--;
	let start = end;
	if (end === qPos) {
		while (start > 0 && !/\s/.test(text[start - 1]!)) start--;
		return isInlineFlagPrefix(text.slice(start, qPos), flags, allowGlobal);
	}
	while (start > 0 && !/[\s,;&|]/.test(text[start - 1]!)) start--;
	const norm = normFlag(text.slice(start, end));
	return (
		flags.bare.test(norm) ||
		flags.inline.test(norm) ||
		/^core\.worktree=/i.test(norm) ||
		(allowGlobal && (globalFlags.bare.test(norm) || globalFlags.inline.test(norm) || /^--[\w-]+$/i.test(norm)))
	);
}

function isFlagInsideQuote(
	text: string,
	qPos: number,
	winClose: number,
	flags: FlagSpec,
	allowGlobal: boolean,
): boolean {
	const norm = normFlag(text.slice(qPos + 1, winClose));
	return (
		flags.inline.test(norm) ||
		/^core\.worktree=/i.test(norm) ||
		(allowGlobal && (globalFlags.inline.test(norm) || GLOBAL_INLINE_FLAG_RE.test(norm)))
	);
}

let pqMemo = { text: "", flags: pushFlags, allowGlobal: false, map: new Map<number, boolean>() };
function isPosixQuoteBalanced(text: string, posixClose: number, flags: FlagSpec, allowGlobal: boolean): boolean {
	if (!isQuoteEnd(text, posixClose + 1)) return false;
	if (!isArgQuoteStart(text, posixClose)) return true;
	if (pqMemo.text !== text || pqMemo.flags !== flags || pqMemo.allowGlobal !== allowGlobal) {
		pqMemo = { text, flags, allowGlobal, map: new Map() };
	}
	const cached = pqMemo.map.get(posixClose);
	if (cached !== undefined) return cached;
	const lineEnd = findLineEnd(text, posixClose + 1);
	const visited: number[] = [posixClose];
	let [lastSep, prevDq, ok] = [-1, posixClose, true];
	for (let i = posixClose + 1; i < lineEnd; i++) {
		const c = text[i]!;
		if ((c === "'" || c === "`") && !(c === "'" && isDontApostrophe(text, i))) {
			const end = findSimpleQuoteClose(text, i);
			if (end > 0) {
				i = end - 1;
				continue;
			}
		}
		if (isClauseSep(c)) {
			lastSep = i;
			continue;
		}
		if (c !== '"') continue;
		if (lastSep >= 0 && isArgQuoteStart(text, i) && findWinDqClose(text, i) < 0) {
			const prevWinC = findWinDqClose(text, prevDq);
			ok = !(
				isFlagBeforeQuote(text, prevDq, flags, allowGlobal) ||
				(prevWinC > prevDq && isFlagInsideQuote(text, prevDq, prevWinC, flags, allowGlobal))
			);
			break;
		}
		if (!isArgQuoteStart(text, i)) {
			ok = false;
			break;
		}
		const winC = findWinDqClose(text, i);
		if (winC < 0) {
			ok = false;
			break;
		}
		const close = WIN_Q_ROOT_RE.test(text.slice(i + 1, winC)) ? winC : findPosixDqClose(text, i);
		if (close < 0) {
			ok = false;
			break;
		}
		if (/[,;&|]/.test(text.slice(i + 1, close)) && isArgQuoteStart(text, close) && findWinDqClose(text, close) < 0) {
			ok = false;
			break;
		}
		const sub = pqMemo.map.get(close);
		if (sub !== undefined) {
			ok = sub;
			break;
		}
		if (isQuoteEnd(text, close + 1) && isArgQuoteStart(text, close) && lastSep < 0) visited.push(close);
		[prevDq, lastSep, i] = [close, -1, close];
	}
	for (const v of visited) pqMemo.map.set(v, ok);
	return ok;
}

function isWinSplitAt(
	text: string,
	qPos: number,
	winClose: number,
	posixClose: number,
	mode: LexMode,
	ctx: LexCtx,
): boolean {
	if (winClose < 0) return false;
	if (WIN_Q_ROOT_RE.test(text.slice(qPos + 1, winClose))) return true;
	const allowGlobal = mode.kind === "global";
	const introducedByFlag =
		(ctx.optVal && ctx.tokPrefix === "") ||
		(ctx.tokPrefix === "" && isFlagBeforeQuote(text, qPos, mode.flags, allowGlobal)) ||
		isInlineFlagPrefix(ctx.tokPrefix, mode.flags, allowGlobal) ||
		(ctx.tokPrefix === "" && isFlagInsideQuote(text, qPos, winClose, mode.flags, allowGlobal));
	return introducedByFlag && (posixClose < 0 || !isPosixQuoteBalanced(text, posixClose, mode.flags, allowGlobal));
}

function matchWinNextValue(text: string, qPos: number, mode: LexMode, ctx: LexCtx): number {
	if (text[qPos] !== '"' || !isArgQuoteStart(text, qPos)) return -1;
	const posixClose = findPosixDqClose(text, qPos);
	if (posixClose < 0) return -1;
	const winClose = findWinDqClose(text, qPos);
	if (winClose !== posixClose && isWinSplitAt(text, qPos, winClose, posixClose, mode, ctx)) return -1;
	return isQuoteEnd(text, posixClose + 1) ? posixClose + 1 : -1;
}

function canCloseWinOpen(text: string, afterClose: number, mode: LexMode): boolean {
	const lineEnd = findLineEnd(text, afterClose);
	let [i, crossedBoundary, prevValFlag, prevFlag] = [afterClose, false, false, ""];
	while (i < lineEnd) {
		const j = skipWs(text, i, lineEnd, true);
		const hadWs = j > i;
		if (j >= lineEnd || isClauseSep(text[j]!)) return true;
		if (i === afterClose && !hadWs) return false;
		let end = j;
		let earlySplit = false;
		if (text[j] === '"' && isArgQuoteStart(text, j)) {
			const winClose = findWinDqClose(text, j);
			const posixClose = findPosixDqClose(text, j);
			const ctx: LexCtx = { ...EMPTY_CTX, optVal: prevValFlag, prevFlag, slot: "ref" };
			if (
				!crossedBoundary &&
				winClose >= 0 &&
				winClose !== posixClose &&
				isWinSplitAt(text, j, winClose, posixClose, mode, ctx)
			) {
				return true;
			}
			const nextEnd = matchWinNextValue(text, j, mode, ctx);
			if (nextEnd >= 0) {
				const raw = text.slice(j, nextEnd);
				const norm = normFlag(raw);
				const isBareVal = hadWs && !prevValFlag && mode.flags.bare.test(norm);
				[prevValFlag, prevFlag, i] = [isBareVal && !isEmptyQuoteSuffix(raw), isBareVal ? norm : "", nextEnd];
				continue;
			}
			// Only fall through for genuine composite tokens like `"-q"o`, `""origin`, `"fi"le` (no inner separators).
			if (
				posixClose < 0 ||
				posixClose + 1 >= lineEnd ||
				/[\s,;&|]/.test(text[posixClose + 1]!) ||
				/[\s,;&|]/.test(text.slice(j + 1, posixClose))
			) {
				return false;
			}
		}
		while (end < lineEnd && !/[\s,;&|]/.test(text[end]!)) {
			const ch = text[end]!;
			if (ch === '"') {
				const winClose = findWinDqClose(text, end);
				const posixClose = findPosixDqClose(text, end);
				const dqCtx: LexCtx = {
					...EMPTY_CTX,
					optVal: end === j && prevValFlag,
					prevFlag: end === j ? prevFlag : "",
					slot: "ref",
					tokPrefix: text.slice(j, end),
				};
				if (
					!crossedBoundary &&
					hadWs &&
					winClose >= 0 &&
					winClose !== posixClose &&
					isWinSplitAt(text, end, winClose, posixClose, mode, dqCtx)
				) {
					earlySplit = true;
					break;
				}
				if (posixClose < 0) return false;
				end = posixClose + 1;
			} else if ((ch === "'" || ch === "`") && !(ch === "'" && isDontApostrophe(text, end))) {
				const close = findSimpleQuoteClose(text, end);
				if (close < 0) return false;
				end = close;
			} else {
				end++;
			}
		}
		if (earlySplit) return true;
		const raw = text.slice(j, end);
		const norm = normFlag(raw);
		if (
			!prevValFlag &&
			((mode.argBoundaries.has(raw.toLowerCase()) && end < lineEnd && /\s/.test(text[end]!)) || /^[[({]/.test(raw))
		) {
			crossedBoundary = true;
		}
		const isBareVal = hadWs && !prevValFlag && mode.flags.bare.test(norm);
		[prevValFlag, prevFlag, i] = [isBareVal && !isEmptyQuoteSuffix(raw), isBareVal ? norm : "", end];
	}
	return true;
}

function isSafeStrictToken(text: string, start: number, end: number, mode: LexMode): boolean {
	if (start >= end || /^[[({]/.test(text[start]!)) return false;
	for (let i = start; i < end; i++) {
		const c = text[i]!;
		if (c === '"') {
			const dqCtx: LexCtx = { ...EMPTY_CTX, slot: "ref", tokPrefix: text.slice(start, i) };
			if (isArgQuoteStart(text, i)) {
				const nextEnd = matchWinNextValue(text, i, mode, dqCtx);
				if (nextEnd < 0 || nextEnd > end) return false;
				i = nextEnd - 1;
			} else {
				const posixClose = findPosixDqClose(text, i);
				const winClose = findWinDqClose(text, i);
				if (posixClose < 0 || posixClose >= end) return false;
				if (winClose !== posixClose && isWinSplitAt(text, i, winClose, posixClose, mode, dqCtx)) return false;
				i = posixClose;
			}
		} else if ((c === "'" || c === "`") && !(c === "'" && isDontApostrophe(text, i))) {
			const close = findSimpleQuoteClose(text, i);
			if (close < 0 || close > end) return false;
			const litEnd = findBalancedLiteralEnd(text, i, false, mode.refusalItemRe, i === start && close === end);
			if (litEnd < 0) return false;
			i = close - 1;
		} else if ("([{}])".includes(c)) {
			return false;
		}
	}
	return true;
}

function skipPushTagOrOptRun(text: string, pos: number, lineEnd: number, mode: LexMode): number {
	let i = pos;
	for (;;) {
		const j = skipWs(text, i, lineEnd, true);
		if (j === i || j >= lineEnd) return i;
		const tokEnd = scanBalancedWord(text, j, lineEnd);
		if (tokEnd <= j || !isSafeStrictToken(text, j, tokEnd, mode)) return i;
		const tok = text.slice(j, tokEnd);
		const norm = normFlag(tok);
		if (T_SWITCH.test(norm) || norm === "--tags" || TAG_REFSPEC_RE.test(norm)) {
			i = tokEnd;
			continue;
		}
		if (/^tag$/i.test(norm)) {
			const k = skipWs(text, tokEnd, lineEnd, true);
			const nameEnd = k > tokEnd && k < lineEnd ? scanBalancedWord(text, k, lineEnd) : -1;
			if (nameEnd > k && isSafeStrictToken(text, k, nameEnd, mode)) {
				const nameNorm = normFlag(text.slice(k, nameEnd));
				if (!nameNorm.startsWith("-") && !mode.argBoundaries.has(nameNorm.toLowerCase())) {
					i = nameEnd;
					continue;
				}
			}
			return i;
		}
		if (pushFlags.bare.test(norm) && !PUSH_REPO.test(norm)) {
			const k = skipWs(text, tokEnd, lineEnd, true);
			if (k === tokEnd || k >= lineEnd) return i;
			const valEnd = scanBalancedWord(text, k, lineEnd);
			if (valEnd <= k || !isSafeStrictToken(text, k, valEnd, mode)) return i;
			i = valEnd;
			continue;
		}
		if (pushFlags.inline.test(norm) && !PUSH_REPO.test(norm)) {
			i = tokEnd;
			continue;
		}
		return i;
	}
}

const isNonRepoPushBareFlag = (norm: string) => !PUSH_REPO.test(norm) && pushFlags.bare.test(norm);
const isNonRepoPushInlinePrefix = (normPre: string) =>
	!PUSH_REPO.test(normPre) &&
	(SHORT_PUSH_VAL_PREFIX_RE.test(normPre) || /^--(?:push-option|receive-pack|exec)=$/i.test(normPre));

function matchesNextWinSplit(text: string, pos: number, lineEnd: number, mode: LexMode, isPush: boolean): boolean {
	const flags = isPush ? pushFlags : mode.flags;
	let i = pos;
	for (;;) {
		const j = skipWs(text, i, lineEnd, true);
		if (j === i || j >= lineEnd) return false;
		let k = j;
		while (k < lineEnd && !/[\s,;&|]/.test(text[k]!)) {
			const c = text[k]!;
			if (c === '"') {
				const tokBefore = text.slice(j, k);
				const normPre = normFlag(tokBefore);
				const attachedOk = isPush
					? isNonRepoPushInlinePrefix(normPre)
					: flags.bare.test(normPre) || (flags.inline.test(normPre) && normPre.endsWith("="));
				if (attachedOk) {
					const winClose = findWinDqClose(text, k);
					const posixClose = findPosixDqClose(text, k);
					const dqCtx: LexCtx = { ...EMPTY_CTX, slot: "ref", tokPrefix: tokBefore };
					return (
						winClose >= 0 && winClose !== posixClose && isWinSplitAt(text, k, winClose, posixClose, mode, dqCtx)
					);
				}
				const close = findPosixDqClose(text, k);
				if (close < 0) return false;
				k = close + 1;
			} else if (c === "'" || c === "`") {
				const close = findSimpleQuoteClose(text, k);
				if (close < 0) return false;
				k = close;
			} else {
				k++;
			}
		}
		const normFlagTok = normFlag(text.slice(j, k));
		if (!(isPush ? isNonRepoPushBareFlag(normFlagTok) : flags.bare.test(normFlagTok))) return false;
		const v = skipWs(text, k, lineEnd, true);
		if (v === k || v >= lineEnd || text[v] !== '"') return false;
		const winClose = findWinDqClose(text, v);
		if (winClose < 0) return false;
		const posixClose = findPosixDqClose(text, v);
		const valCtx: LexCtx = { ...EMPTY_CTX, optVal: true, prevFlag: normFlagTok, slot: "ref" };
		if (winClose !== posixClose && isWinSplitAt(text, v, winClose, posixClose, mode, valCtx)) return true;
		const nextEnd = matchWinNextValue(text, v, mode, valCtx);
		if (nextEnd < 0) return false;
		i = nextEnd;
	}
}

function isStrictClauseBalanced(
	text: string,
	start: number,
	lineEnd: number,
	mode: LexMode,
	checkGlobalSep: boolean,
): boolean {
	let [i, afterSep] = [start, false];
	while (i < lineEnd) {
		const c = text[i]!;
		if (isClauseSep(c)) {
			[afterSep, i] = [true, i + 1];
			continue;
		}
		if (afterSep) {
			if (c === "\\") {
				if (i + 1 >= lineEnd) return false;
				i += 2;
				continue;
			}
			if (c === '"') {
				const nextEnd = matchWinNextValue(text, i, mode, EMPTY_CTX);
				if (nextEnd >= 0) {
					[i, afterSep] = [nextEnd, false];
					continue;
				}
				if (!checkGlobalSep || !isArgQuoteStart(text, i)) return false;
				let k = i + 1;
				while (k < lineEnd && (text[k] === "\\" || !/[\s"'`,;&|]/.test(text[k]!))) {
					k += text[k] === "\\" && k + 1 < lineEnd ? 2 : 1;
				}
				const ws = skipWs(text, k, lineEnd);
				if (ws > k && ws < lineEnd && (text[ws] === "-" || GIT_SUBS_RE.test(text.slice(ws)))) return false;
				return findWinDqClose(text, i) < 0;
			}
			i++;
			continue;
		}
		if ((c === "'" || c === "`") && !(c === "'" && isDontApostrophe(text, i))) {
			const argStart = isArgQuoteStart(text, i);
			if (argStart || findSimpleQuoteClose(text, i) >= 0) {
				const litEnd = findBalancedLiteralEnd(text, i, false, mode.refusalItemRe, argStart);
				if (litEnd < 0) return false;
				i = litEnd;
				continue;
			}
		}
		if (c === '"') {
			const nextEnd = matchWinNextValue(text, i, mode, EMPTY_CTX);
			if (nextEnd >= 0) {
				i = nextEnd;
				continue;
			}
			if (isArgQuoteStart(text, i)) {
				const posixClose = findPosixDqClose(text, i);
				const winClose = findWinDqClose(text, i);
				if (
					posixClose >= 0 &&
					!(winClose !== posixClose && isWinSplitAt(text, i, winClose, posixClose, mode, EMPTY_CTX)) &&
					posixClose + 1 < lineEnd &&
					!/[\s,;&|]/.test(text[posixClose + 1]!)
				) {
					i = posixClose + 1;
					continue;
				}
			}
			return false;
		}
		i++;
	}
	return true;
}

function canCloseWinStrict(text: string, qPos: number, winClose: number, mode: LexMode, ctx: LexCtx): boolean {
	const lineEnd = findLineEnd(text, winClose + 1);
	if (!ctx.dash) {
		if (mode.kind === "push") {
			const normPre = normFlag(ctx.tokPrefix);
			const normWin = normFlag(ctx.tokPrefix + text.slice(qPos, winClose + 1));
			const isRepoOpt = ctx.optVal
				? PUSH_REPO.test(ctx.prevFlag)
				: PUSH_REPO.test(normPre) || PUSH_REPO.test(normWin);
			const isRemote =
				isRepoOpt || (!ctx.optVal && ctx.slot === "remote" && !normPre && WIN_ROOT_RE.test(text.slice(qPos + 1)));
			const afterRun = isRemote ? skipPushTagOrOptRun(text, winClose + 1, lineEnd, mode) : winClose + 1;
			if (matchesNextWinSplit(text, afterRun, lineEnd, mode, true)) return true;
		} else if (mode.kind === "tag" || mode.kind === "commit") {
			const normPre = normFlag(ctx.tokPrefix);
			const isFlagVal =
				ctx.optVal || mode.flags.bare.test(normPre) || (mode.flags.inline.test(normPre) && normPre.endsWith("="));
			if (isFlagVal && matchesNextWinSplit(text, winClose + 1, lineEnd, mode, false)) return true;
		}
	}
	return isStrictClauseBalanced(text, winClose + 1, lineEnd, mode, false);
}

export function matchWinDq(text: string, qPos: number, mode: LexMode, ctx: LexCtx): number {
	const posixClose = findPosixDqClose(text, qPos);
	const winClose = findWinDqClose(text, qPos);
	if (winClose < 0) return -1;
	if (winClose === posixClose) return winClose + 1;
	if (hasWinDq(mode)) {
		const split = mode.open
			? isWinSplitAt(text, qPos, winClose, posixClose, mode, ctx) && canCloseWinOpen(text, winClose + 1, mode)
			: WIN_Q_ROOT_RE.test(text.slice(qPos + 1, winClose)) && canCloseWinStrict(text, qPos, winClose, mode, ctx);
		if (split) return winClose + 1;
	}
	if (posixClose >= 0) return posixClose + 1;
	return isQuoteEnd(text, winClose + 1) ? winClose + 1 : -1;
}

export function nextShellArg(text: string, pos: number, mode: LexMode, ctx: LexCtx = EMPTY_CTX): ShellToken | null {
	let start = pos;
	while (start < text.length && /[\s,;&]/.test(text[start]!)) start++;
	if (start === pos || start >= text.length) return null;
	const gap = text.slice(pos, start);
	if (/^don't(?!\w)/i.test(text.slice(start, start + 6))) {
		return { gapStart: pos, start, end: start + 5, gap, raw: text.slice(start, start + 5) };
	}
	const posixEsc = hasPosixEsc(mode);
	let i = start;
	if (posixEsc && WINDOWS_ARG_RE.test(text.slice(start))) {
		while (i < text.length && !/[\s,;&"'`]/.test(text[i]!)) i++;
	}
	while (i < text.length) {
		const c = text[i]!;
		if (c === '"') {
			const dqEnd = matchWinDq(text, i, mode, i === start ? ctx : { ...ctx, tokPrefix: text.slice(start, i) });
			if (dqEnd >= 0) {
				i = dqEnd;
				if (!mode.open && /^(?:do[^\S\r\n]+not|don'?t|never|no|without)[\s(]/i.test(text.slice(i))) break;
				continue;
			}
			i = findOpenQuoteEnd(text, i);
			break;
		}
		if (c === "'" || c === "`") {
			if (c === "'" && isDontApostrophe(text, i)) {
				i++;
				continue;
			}
			const qEnd = findSimpleQuoteClose(text, i);
			if (qEnd >= 0) {
				i = qEnd;
				continue;
			}
			i = findOpenQuoteEnd(text, i);
			break;
		}
		if (c === "\\") {
			if (posixEsc) {
				if (i + 1 < text.length && text[i + 1] !== "\r" && text[i + 1] !== "\n") {
					i += 2;
					continue;
				}
				break;
			}
			i += i + 1 < text.length && (text[i + 1] === "\\" || text[i + 1] === '"') ? 2 : 1;
			continue;
		}
		if ((c === "," && /[<>=!~]/.test(text[i + 1] ?? "")) || (c === "&" && /^[\w.-]+=/.test(text.slice(i + 1)))) {
			i++;
			continue;
		}
		if (/[\s,;&]/.test(c)) break;
		i++;
	}
	return i === start ? null : { gapStart: pos, start, end: i, gap, raw: text.slice(start, i) };
}

function scanBsTail(text: string, quotePos: number, lineEnd: number): number {
	const bsClose = findWinDqClose(text, quotePos);
	if (bsClose <= quotePos || text[bsClose - 1] !== "\\") return -1;
	let k = bsClose + 1;
	while (k < lineEnd && !/[\s"'`,;&|]/.test(text[k]!)) {
		k += text[k] === "\\" && k + 1 < lineEnd ? 2 : 1;
	}
	return k;
}

function matchAttachedGlobalChain(text: string, pos: number, lineEnd: number, exe: boolean, mode: LexMode): number {
	const core = /^core\.worktree=/i.exec(text.slice(pos, lineEnd))?.[0] ?? "";
	const qPos = pos + core.length;
	if (qPos >= lineEnd || text[qPos] !== '"') return -1;
	const winClose = findWinDqClose(text, qPos);
	if (winClose < 0 || text[winClose - 1] !== "\\") return -1;
	const hasRoot = WIN_Q_ROOT_RE.test(text.slice(qPos + 1, winClose));
	if (exe && !hasRoot) return -1;
	let i = skipWs(text, winClose + 1, lineEnd);
	const verb = i > winClose + 1 ? /^[a-z]+/i.exec(text.slice(i, lineEnd))?.[0] : undefined;
	if (!verb || !GIT_VERB_RE.test(verb) || /[\w-]/.test(text[i + verb.length] ?? "")) return -1;
	i += verb.length;
	for (;;) {
		while (i < lineEnd && text[i] !== '"') i += text[i] === "\\" && i + 1 < lineEnd ? 2 : 1;
		if (i >= lineEnd || PADDED_PATH_RE.test(text.slice(i + 1, lineEnd))) break;
		const nextEnd = matchWinNextValue(text, i, mode, EMPTY_CTX);
		if (nextEnd < 0) break;
		i = nextEnd;
	}
	if (i >= lineEnd || text[i] !== '"') return -1;
	if (hasRoot) {
		const tailEnd = scanBsTail(text, i, lineEnd);
		if (tailEnd < 0) return -1;
		const j = skipWs(text, tailEnd, lineEnd);
		const after = text.slice(j, lineEnd);
		return j > tailEnd && (/^-[cp]|^--/i.test(after) || GIT_SUBS_RE.test(after)) ? tailEnd : -1;
	}
	let j = i + 1;
	if (j < lineEnd && (/[ \t]/.test(text[j]!) || WIN_Q_ROOT_RE.test(text.slice(j, lineEnd)))) {
		const tailEnd = scanBsTail(text, i, lineEnd);
		return tailEnd >= 0 && (tailEnd >= lineEnd || /[\s,;&|]/.test(text[tailEnd]!)) ? tailEnd : -1;
	}
	while (j < lineEnd && !/[\s"'`,;&|]/.test(text[j]!)) {
		if (text[j] === "\\") {
			if (j + 1 >= lineEnd) break;
			j += 2;
		} else j++;
	}
	return j > i + 1 && (j >= lineEnd || /[\s,;&|]/.test(text[j]!)) ? j : -1;
}

function canCloseGlobalNextSplit(text: string, afterClose: number, lineEnd: number, mode: LexMode): boolean {
	// Match subcommand/value flags (including inline `\"` like `-m"bar\"`) followed by a WIN_SPLIT.
	let i = afterClose;
	for (;;) {
		const j = skipWs(text, i, lineEnd, true);
		if (j === i || j >= lineEnd) return false;
		if (text[j] === '"') {
			const winClose = findWinDqClose(text, j);
			const posixClose = findPosixDqClose(text, j);
			return (
				winClose >= 0 && winClose !== posixClose && isWinSplitAt(text, j, winClose, posixClose, mode, EMPTY_CTX)
			);
		}
		if (text[j] === "-") {
			let k = j;
			while (k < lineEnd && !/[\s,;&|]/.test(text[k]!)) {
				const ch = text[k]!;
				if (ch === '"') {
					const winClose = findWinDqClose(text, k);
					const posixClose = findPosixDqClose(text, k);
					const dqCtx: LexCtx = { ...EMPTY_CTX, tokPrefix: text.slice(j, k) };
					if (
						winClose >= 0 &&
						winClose !== posixClose &&
						isWinSplitAt(text, k, winClose, posixClose, mode, dqCtx)
					) {
						return true;
					}
					if (posixClose < 0) return false;
					k = posixClose + 1;
				} else if (ch === "'" || ch === "`") {
					const close = findSimpleQuoteClose(text, k);
					if (close < 0) return false;
					k = close;
				} else {
					k++;
				}
			}
			const norm = normFlag(text.slice(j, k));
			if (globalScanFlags.bare.test(norm) || pushFlags.bare.test(norm)) {
				const v = skipWs(text, k, lineEnd, true);
				if (v === k || v >= lineEnd) return false;
				if (text[v] === '"') {
					const winClose = findWinDqClose(text, v);
					const posixClose = findPosixDqClose(text, v);
					const dqCtx: LexCtx = { ...EMPTY_CTX, optVal: true, prevFlag: norm };
					if (
						winClose >= 0 &&
						winClose !== posixClose &&
						isWinSplitAt(text, v, winClose, posixClose, mode, dqCtx)
					) {
						return true;
					}
					const nextEnd = matchWinNextValue(text, v, mode, dqCtx);
					if (nextEnd < 0) return false;
					i = nextEnd;
					continue;
				}
				const valEnd = scanBalancedWord(text, v, lineEnd);
				if (valEnd <= v) return false;
				i = valEnd;
				continue;
			}
			if (globalScanFlags.inline.test(norm) || pushFlags.inline.test(norm)) {
				i = k;
				continue;
			}
			return false;
		}
		const tokEnd = scanBalancedWord(text, j, lineEnd);
		if (tokEnd <= j) return false;
		if (GIT_VERB_RE.test(normFlag(text.slice(j, tokEnd)))) {
			i = tokEnd;
			continue;
		}
		return false;
	}
}

function isNextGlobalToken(text: string, pos: number, lineEnd: number): boolean {
	const rest = text.slice(pos, lineEnd);
	if (/^-c(?:[\w.-]+=|(?="))|^-[a-z](?=[ \t]|$)|^--[\w-]+(?=[= \t]|$)/i.test(rest)) return true;
	const verb = /^[a-z]+/i.exec(rest)?.[0];
	return !!verb && GIT_VERB_RE.test(verb) && !/[\w-]/.test(rest[verb.length] ?? "");
}

function matchGlobalValue(text: string, pos: number, open: boolean, exe: boolean, mode: LexMode): number {
	const lineEnd = findLineEnd(text, pos);
	if (!open) {
		const attachedEnd = matchAttachedGlobalChain(text, pos, lineEnd, exe, mode);
		if (attachedEnd >= 0) return attachedEnd;
	}
	const core = /^core\.worktree=/i.exec(text.slice(pos, lineEnd))?.[0] ?? "";
	const qPos = pos + core.length;
	if (qPos < lineEnd && text[qPos] === '"') {
		const winClose = findWinDqClose(text, qPos);
		if (winClose > qPos && text[winClose - 1] === "\\") {
			const ws = skipWs(text, winClose + 1, lineEnd);
			if (ws > winClose + 1 && isNextGlobalToken(text, ws, lineEnd)) {
				const inner = text.slice(qPos + 1, winClose);
				const okRoot =
					WIN_Q_ROOT_RE.test(inner) ||
					((/^core\.worktree=/i.test(inner) || !/^[\w.-]+=/.test(inner)) && !inner.includes("/"));
				const okClause = open
					? canCloseWinOpen(text, winClose + 1, mode)
					: (WIN_Q_ROOT_RE.test(inner) && canCloseGlobalNextSplit(text, winClose + 1, lineEnd, mode)) ||
						isStrictClauseBalanced(text, winClose + 1, lineEnd, mode, true);
				if (okRoot && okClause) return winClose + 1;
			}
		}
	}
	const isWinVal = exe || WINDOWS_PATH_RE.test(text.slice(pos, lineEnd));
	let i = pos;
	while (i < lineEnd) {
		const c = text[i]!;
		if (c === '"') {
			const dqCtx: LexCtx = { ...EMPTY_CTX, optVal: true, prevFlag: "-c", tokPrefix: text.slice(pos, i) };
			const dqEnd = matchWinDq(text, i, { ...mode, exe: isWinVal }, dqCtx);
			if (dqEnd < 0) return Math.max(i, findOpenQuoteEnd(text, i));
			i = dqEnd;
		} else if (c === "'" || c === "`") {
			if (c === "'" && isDontApostrophe(text, i)) i++;
			else {
				const qEnd = findSimpleQuoteClose(text, i);
				if (qEnd < 0) return findOpenQuoteEnd(text, i);
				i = qEnd;
			}
		} else if (c === "\\") {
			if (!isWinVal) {
				if (i + 1 < lineEnd) i += 2;
				else break;
			} else {
				i += i + 1 < lineEnd && (text[i + 1] === "\\" || text[i + 1] === '"') ? 2 : 1;
			}
		} else if (/[\s;&|]/.test(c)) break;
		else i++;
	}
	return i;
}

function hasUnclearPathPush(span: string, afterEnd: string): boolean {
	const m = /\\"[ \t]+push\b/i.exec(span);
	if (!m) return false;
	const after = span.slice(m.index + m[0].length);
	for (let i = 0; i < after.length; i++) {
		if (after[i] !== '"' || !isArgQuoteStart(after, i)) continue;
		const winClose = findWinDqClose(after, i);
		if (winClose < 0) {
			// Global value may have stopped on the opening quote of `" build\"` / `" publish\"`.
			const tailWin = i === after.length - 1 ? findWinDqClose(afterEnd, 0) : -1;
			if (tailWin > 0) {
				const tailInner = afterEnd.slice(1, tailWin);
				if (
					(WIN_Q_ROOT_RE.test(tailInner) || isFlagBeforeQuote(after, i, mixedFlags, true)) &&
					tailInner.endsWith("\\")
				) {
					return true;
				}
				if (PADDED_PATH_RE.test(afterEnd.slice(1))) return true;
			}
			continue;
		}
		const inner = after.slice(i + 1, winClose);
		if ((WIN_Q_ROOT_RE.test(inner) || isFlagBeforeQuote(after, i, mixedFlags, true)) && inner.endsWith("\\")) {
			return true;
		}
		if (PADDED_PATH_RE.test(after.slice(i + 1))) return true;
	}
	return false;
}

function tryMatchGitAt(
	text: string,
	index: number,
	anchorEnd: number,
	rawAnchor: string,
	open: boolean,
	argBoundaries: ReadonlySet<string>,
	refusalItemRe: RegExp,
): GitCommandMatch {
	if (rawAnchor.toLowerCase() === "pull" && rawAnchor[0] !== '"' && rawAnchor[0] !== "'") {
		const verb = PULL_ARG_RE.test(text.slice(anchorEnd)) ? "pull" : undefined;
		return { index, end: anchorEnd, cmdLen: 0, optEnd: anchorEnd, verb, exe: false, unclear: false };
	}
	const [cmdLen, exe] = [anchorEnd - index, /\.exe["']?$/i.test(rawAnchor)];
	const globalMode: LexMode = { kind: "global", open, exe, flags: globalScanFlags, argBoundaries, refusalItemRe };
	let cur = anchorEnd;
	const lineEnd = findLineEnd(text, cur);
	for (;;) {
		const ws = skipWs(text, cur, lineEnd);
		if (ws === cur || ws >= lineEnd) break;
		const rest = text.slice(ws, lineEnd);
		const valOpt =
			/^--(?:git-dir|work-tree|namespace|exec-path|super-prefix|config-env|attr-source)(?:=|[ \t]+)|^-c[ \t]*/i.exec(
				rest,
			);
		if (valOpt) {
			const valEnd = matchGlobalValue(text, ws + valOpt[0].length, open, exe, globalMode);
			if (valEnd <= ws + valOpt[0].length) break;
			cur = valEnd;
			continue;
		}
		const shortSwitch = /^-[pvh](?=[ \t]|$)/i.exec(rest);
		if (shortSwitch) {
			cur = ws + shortSwitch[0].length;
			continue;
		}
		const longSwitch = /^--[\w-]+(?=[ \t]|$)/.exec(rest);
		if (longSwitch && GIT_LONG_OPT_RE.test(longSwitch[0])) {
			cur = ws + longSwitch[0].length;
			continue;
		}
		break;
	}
	const optEnd = cur;
	const afterOpts = text.slice(optEnd, lineEnd);
	const negPrefix =
		(optEnd >= 4 &&
			/[.:/,([{]/.test(text[optEnd - 4] ?? "") &&
			text.slice(optEnd - 3, optEnd).toLowerCase() === "don" &&
			/^'t(?=[ \t])/i.exec(afterOpts)?.[0]) ||
		(optEnd >= 3 &&
			/[.:/,([{]/.test(text[optEnd - 3] ?? "") &&
			text.slice(optEnd - 2, optEnd).toLowerCase() === "do" &&
			/^[ \t]+not(?=[ \t])/i.exec(afterOpts)?.[0]) ||
		"";
	const verbMatch = /^[ \t]+(pull|tag|push|commit|branch)(?![\w-])/i.exec(afterOpts.slice(negPrefix.length));
	const verb = verbMatch?.[1]?.toLowerCase();
	const optEndWithNeg = verbMatch ? optEnd + negPrefix.length : optEnd;
	const end = verbMatch ? optEndWithNeg + verbMatch[0].length : optEnd;
	return {
		index,
		end,
		cmdLen,
		optEnd: optEndWithNeg,
		verb,
		exe,
		unclear: hasUnclearPathPush(text.slice(index, end), text.slice(end - 1, lineEnd)),
	};
}

export function findGitCommands(
	text: string,
	open: boolean,
	argBoundaries: ReadonlySet<string>,
	refusalItemRe: RegExp,
): GitCommandMatch[] {
	const out: GitCommandMatch[] = [];
	GIT_ANCHOR_RE.lastIndex = 0;
	for (let m = GIT_ANCHOR_RE.exec(text); m; m = GIT_ANCHOR_RE.exec(text)) {
		const raw = m[0];
		const anchorEnd = m.index + raw.length;
		if (raw.toLowerCase() === "pull" && !PULL_ARG_RE.test(text.slice(anchorEnd))) continue;
		const hit = tryMatchGitAt(text, m.index, anchorEnd, raw, open, argBoundaries, refusalItemRe);
		out.push(hit);
		if (hit.end > GIT_ANCHOR_RE.lastIndex) GIT_ANCHOR_RE.lastIndex = hit.end;
	}
	return out;
}

export function matchGitCommandAt(
	text: string,
	start: number,
	open: boolean,
	argBoundaries: ReadonlySet<string>,
	refusalItemRe: RegExp,
	isGitPathPrefix: (p: string) => boolean,
	after?: RegExp,
): boolean {
	GIT_ANCHOR_AT_RE.lastIndex = start;
	const m = GIT_ANCHOR_AT_RE.exec(text);
	if (!m) return false;
	const cmdStart = m.index + m[0].length - m[1]!.length;
	const prefix = text.slice(m.index, cmdStart);
	if (prefix && !isGitPathPrefix(prefix)) return false;
	if (m[1]!.toLowerCase() === "pull") return PULL_ARG_RE.test(text.slice(m.index + m[0].length));
	const hit = tryMatchGitAt(text, cmdStart, m.index + m[0].length, m[1]!, open, argBoundaries, refusalItemRe);
	return !!hit.verb || !!after?.test(text.slice(hit.end));
}
