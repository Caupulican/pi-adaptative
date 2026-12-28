/** Execution Charter & Zero-Human Authority Model (ZH-001–ZH-012): compiled once at start, never prompts mid-run. */
import {
	type DeliveryAdmission,
	type DeliveryInitialGitGrant,
	type DeliveryInitialReleaseGrant,
	type DeliveryIntent,
	isValidTagName,
} from "../../kernel/delivery-intent.ts";
import { getL2bRuntimePort } from "../../kernel/l2b-runtime-ports.ts";
import type { ProposedAction } from "./authority-envelope.ts";
import {
	commitFlags,
	findGitCommands,
	GIT_SUB_AFTER,
	GIT_VERBS,
	hasPosixEsc,
	hasWinDq,
	isEmptyQuoteSuffix,
	type LexCtx,
	type LexKind,
	type LexMode,
	matchGitCommandAt,
	matchWinDq,
	mixedFlags,
	needsValue,
	nextShellArg,
	normFlag,
	PUSH_REPO,
	type PushSlot,
	pushFlags,
	pushSlot,
	stripOuterQuotes,
	T_SWITCH,
	TAG_REFSPEC_RE,
	tagFlags,
	WINDOWS_ARG_RE,
} from "./execution-charter-lexer.ts";
export const EXECUTION_CHARTER_SCHEMA_VERSION = "1.0" as const;
const GIT_KEYS = ["commit", "push", "force_push", "create_branch", "create_tag"] as const;
export interface ExecutionCharterGitPolicy extends Record<(typeof GIT_KEYS)[number], boolean> {}
export interface ExecutionCharterReleasePolicy {
	package_publish: boolean;
	github_release: boolean;
	deploy_targets: readonly string[];
}
const ACQUISITION_KEYS = ["shell_execution", "network_downloads", "package_installs"] as const;
/** External-acquisition authority. Closed-world: absent grants are `false`, and the gate denies. */
export interface ExecutionCharterAcquisitionPolicy extends Record<(typeof ACQUISITION_KEYS)[number], boolean> {}
export interface ExecutionCharter {
	readonly schema_version: "1.0";
	readonly objective_id: string;
	readonly interaction_mode: "start_only";
	readonly source_message_ids?: readonly string[];
	readonly repository_scopes?: readonly string[];
	readonly git: ExecutionCharterGitPolicy;
	readonly release: ExecutionCharterReleasePolicy;
	readonly acquisition: ExecutionCharterAcquisitionPolicy;
	/** Exact high-impact delivery authority. Frozen at this compilation. */
	readonly delivery: DeliveryIntent;
	readonly secret_scopes?: readonly string[];
	readonly max_cost_usd?: number | null;
	readonly notification?: "terminal_only" | "status_on_request";
}
export interface CharterAcquisitionGrant extends Readonly<Partial<ExecutionCharterAcquisitionPolicy>> {
	readonly allowShellExecution?: boolean;
	readonly allowNetworkDownloads?: boolean;
	readonly allowPackageInstalls?: boolean;
}
/** Combines compiled start-charter acquisition policy with any explicit live owner grant. */
export function resolveCharterAcquisitionPolicy({ acquisition: a }: ExecutionCharter, g?: CharterAcquisitionGrant) {
	return {
		shell_execution: a.shell_execution || g?.shell_execution === true || g?.allowShellExecution === true,
		network_downloads: a.network_downloads || g?.network_downloads === true || g?.allowNetworkDownloads === true,
		package_installs: a.package_installs || g?.package_installs === true || g?.allowPackageInstalls === true,
	} satisfies ExecutionCharterAcquisitionPolicy;
}
export interface AuthorityBlockRecord {
	readonly schema_version: "1.0";
	readonly objective_id: string;
	readonly task_id?: string | null;
	readonly action: string;
	readonly missing_authority: string;
	readonly alternatives_attempted: readonly string[];
	readonly created_at: string;
}
export type AuthorityDecision =
	| { readonly outcome: "allow"; readonly grantRef: string }
	| { readonly outcome: "deny"; readonly reason: string; readonly missingAuthority: string };
export interface CompileExecutionCharterInput {
	objectiveId: string;
	prompt?: string;
	sourceMessageIds?: readonly string[];
	repositoryScopes?: readonly string[];
	secretScopes?: readonly string[];
	maxCostUsd?: number | null;
	notification?: "terminal_only" | "status_on_request";
	initialGrants?: {
		git?: DeliveryInitialGitGrant;
		release?: DeliveryInitialReleaseGrant;
		acquisition?: Partial<ExecutionCharterAcquisitionPolicy>;
	};
	/** Worktree and package facts read once at admission. Omitted means no repo observation. */
	admission?: DeliveryAdmission;
}
const TAG_MOD_SRC = "(?:(?:the|a|an|this|that|new)\\s+)?(?:git\\s+)?";
const TAG_TOKEN_SEP_SRC = "(?:[ \\t\\r\\n]+|[^\\S \\t\\r\\n]+[ \\t\\r\\n]*)";
const [DQ_BODY, TAG_JOIN_SRC] = [/(?:\\[^\r\n]|[^"\\\r\n])*/.source, "and/or|and|or|&"];
const OPEN_QUOTE_SRC = "[\"'`][^\\r\\n,;&]*?(?=$|[\\r\\n,;&]|[^\\S\\r\\n](?:and|or|but|do|don'?t|never|no|without)\\b)";
const TAG_AND_PUSH_SRC = `tag(?:ging)?\\s+(${TAG_JOIN_SRC})\\s+push(?:ing)?`;
const COMPOUND_TAG_VERB_SRC = `(?:creat(?:e|ing)(?:\\s*,\\s*|\\s+(?:${TAG_JOIN_SRC})\\s+))?tag(?:ging)?\\s+(?:${TAG_JOIN_SRC})\\s+push(?:ing)?`;
const SIMPLE_TAG_VERB_SRC = `(?:create(?:\\s+(?:${TAG_JOIN_SRC})\\s+push)?|creating(?:\\s+(?:${TAG_JOIN_SRC})\\s+pushing)?|push|pushing)`;
const [re, wordSet] = [(s: string, f = "gi") => new RegExp(s, f), (w: string) => new Set(w.split(" "))];
const tagRe = (open = false) => {
	const qv = String.raw`(?:"${open ? /[^"\r\n]*/.source : DQ_BODY}"|'[^'\r\n]*'|\x60[^\x60\r\n]*\x60)`;
	const part = `(?:${qv}|(?!(?:[.:/!?\\])}]?[[({]\\s*|[.:/!?\\])}])(?:do\\s+not|don'?t|never|no|without)[\\s(]+${REFUSAL_ITEM})[^\\s,;&"'\`])`;
	const qd = `${qv}(?:(?=[.!?:)\\]}]*(?:[\\s,;&/]|$))|${part}*(?:${OPEN_QUOTE_SRC})?)|${OPEN_QUOTE_SRC}`;
	const token = (body: string) => `(${qd}|don't(?=\\s|$)|${body}+(?:${OPEN_QUOTE_SRC})?[,;]?)`;
	const tok = token(`(?:${part}|[^\\S \\t\\r\\n])`);
	const dir = `\\b(?:(${COMPOUND_TAG_VERB_SRC})(?:${TAG_TOKEN_SEP_SRC}${TAG_MOD_SRC}tag${TAG_TOKEN_SEP_SRC}${tok}|(?!${TAG_TOKEN_SEP_SRC}(?:${TAG_MOD_SRC})?tags?(?:\\s|$))${TAG_TOKEN_SEP_SRC}${tok})|(?:(${SIMPLE_TAG_VERB_SRC})[^\\S\\r\\n]+)?(?:${TAG_MOD_SRC})tag${TAG_TOKEN_SEP_SRC}${tok})`;
	const push = `^[^\\S\\r\\n]+${TAG_MOD_SRC}(?:tag[^\\S\\r\\n]+(?!(?:on)?to(?:[^\\S\\r\\n]|$)|["'\`]?-)${token(part)}|tags?(?![^\\s,;&)\\]}]))`;
	const [next, quote, qTag] = [re(`(\\s+)(?![\\s()/])${tok}`, "iy"), re(qv, "y"), re(`^${qv}/`, "")];
	return { dir: re(dir), next, quote, qTag, push: re(push, "i") };
};
const [TAG_NOUN_SRC, TAG_JOIN_RE] = [`${TAG_MOD_SRC}tags?\\b`, new RegExp(`\\s(${TAG_JOIN_SRC})\\s`, "i")];
const UNNAMED_TAG_PUSH_SRC = `\\b(?:(?:create|creating)\\s+(?:${TAG_JOIN_SRC})\\s+)?push(?:ing)?[^\\S\\r\\n]+${TAG_NOUN_SRC}`;
// Each marker is a single token outside both the Git ref and deploy target alphabets.
const [TAG_ACTION_PLACEHOLDER, PULL_ACTION_PLACEHOLDER, UNCLEAR_SUFFIX] = ["\u0000", "\u0001", " \u0002"];
const DEPLOY_TARGET_WORD_SRC = "(?!(?:when|after|if|only|and|or|to)(?![a-z0-9_-]))[a-z0-9_-]+";
const DEPLOY_TARGET_RE = re(`\\bdeploy(?:ing)?\\s+(?:to\\s+)?(${DEPLOY_TARGET_WORD_SRC})\\b`);
const [ARTICLES, NEGATORS] = [wordSet("the a an this that new"), wordSet("never no without don't dont")];
const DEST_VERBS = wordSet(
	"commit committing push pushing tag tagging deploy deploying publish publishing release releasing create creating build building",
);
const CLAUSE_BREAKS = "/ nor to onto when after before if only unless until while then but yet please not do";
const DEST_BOUNDARIES = new Set([...TAG_JOIN_SRC.split("|"), ...NEGATORS, ...CLAUSE_BREAKS.split(" ")]);
const ARG_BOUNDARIES = new Set([...DEST_BOUNDARIES].filter((w) => !/^(?:on)?to$/.test(w)));
const DEST_STOP_WORDS = new Set([...DEST_BOUNDARIES, ...DEST_VERBS]);
const [SHELL_ACTIONS, ACQUIRE_VERBS] = ["run|execute|build|test|compile|script", "install|download|fetch|curl|wget"];
const ACQUIRE_ACTION_RE = new RegExp(`^(?:${ACQUIRE_VERBS}|pull|${PULL_ACTION_PLACEHOLDER})$`);
const [SHELL_ACTION_RE, FULL_AUTH_SRC] = [re(`\\b(?:${SHELL_ACTIONS})\\b`, "i"), "full\\s*authorization"];
const PULL_ASSET_SRC = "pull\\s+(?:(?:the|an?)\\s+)?(?:image|binary|archive)";
const NETWORK_ACTION_RE = new RegExp(`\\b(?:download|fetch|curl|wget|${PULL_ASSET_SRC})\\b`, "i");
const DEPENDENCY_SRC = "(?:add\\s+(?:a\\s+)?|set\\s*up\\s+)dependenc(?:y|ies)";
const AUTHORITY_ITEM_RE = new RegExp(`(?:${DEPENDENCY_SRC}|(?:(?:grant|give)\\s+)?${FULL_AUTH_SRC})\\b`, "iy");
const commandWords = `npm|pip|package|github|branch|${SHELL_ACTIONS}|${ACQUIRE_VERBS}|pull`.split("|");
const ACTION_STARTS = new Set([...DEST_VERBS, TAG_ACTION_PLACEHOLDER, PULL_ACTION_PLACEHOLDER, ...commandWords]);
const ACTION_SRC = `(?:${[...ACTION_STARTS].join("|")}|grant|give|full(?:authorization)?|add|set(?:up)?)`;
const WORD_JOIN = /[.:](?!(?:do\s+not|don'?t|never|no|without)[\s(])/.source;
const REFUSAL_ITEM = String.raw`(?![\s(])(?:(?:the|a|an|this|that|new)\s+)?(?:${ACTION_SRC}|tags|branches|branching|releases|(?:[^\s"'\x60]*[\\/])?git(?:\.exe)?|"(?:[^"\r\n]*[\\/])?git(?:\.exe)?"|'(?:[^'\r\n]*[\\/])?git(?:\.exe)?')(?![\w-]|${WORD_JOIN}[\w-])`;
const [ACTION_WORD_RE, TAG_POSIX, TAG_WIN] = [re(`^${ACTION_SRC}$`, ""), tagRe(), tagRe(true)];
function trimPunctuation(word: string, marks: RegExp): string {
	for (let end = word.length; ; end--) if (!end || !marks.test(word[end - 1]!)) return word.slice(0, end);
}
const startsLineAction = (w: string, bareGit = true, s = trimPunctuation(w, /[.!?:)\]}]/)) =>
	(bareGit && s === "git") || ACTION_WORD_RE.test(s);
const [DEPLOY_STOP_WORDS, PUBLISH_OBJECTS] = [wordSet("when after if only and or to"), wordSet("package it this")];
const COMMIT_OBJECTS = new Set(["changes", "code", "file", "files", "it", "this", "anything"]);
const [DEST_TOKEN_RE, DEPLOY_TOKEN_RE] = [/^[a-z0-9][a-z0-9_/-]*(?:[.:][a-z0-9_/-]+)*$/, /^[a-z0-9_-]+$/];
type NegToken = Readonly<{ start: number; end: number; lower: string }>;
// Keep possible negators visible to matchNegItem. Only the destination reader rejoins ref components.
const NEG_TOK_RE = re(String.raw`don't(?!\w)|\w[\w-]*(?:${WORD_JOIN}[\w-]+)*|\S`);
const neg = (m: RegExpExecArray) => ({ start: m.index, end: m.index + m[0].length, lower: m[0].toLowerCase() });
const tokenizeNegText = (t: string): NegToken[] => Array.from(t.matchAll(NEG_TOK_RE), neg);
const isDeployTarget = (tok: NegToken) => DEPLOY_TOKEN_RE.test(tok.lower) && !DEPLOY_STOP_WORDS.has(tok.lower);
function continuesDest(t: readonly NegToken[], i: number) {
	const [a, b, c] = [t[i], t[i + 1], t[i + 2]];
	return !!c && b!.start === a!.end && c.start === b!.end && /^[/:.]$/.test(b!.lower) && DEST_TOKEN_RE.test(c.lower);
}
const isAndOrAt = (t: readonly NegToken[], i: number): boolean =>
	t[i]!.lower === "and" && t[i + 1]?.lower === "/" && continuesDest(t, i) && t[i + 2]!.lower === "or";
function readDestEnd(tokens: readonly NegToken[], idx: number): number {
	if (idx >= tokens.length || !DEST_TOKEN_RE.test(tokens[idx]!.lower)) return -1;
	let end = idx + 1;
	while (continuesDest(tokens, end - 1)) end += 2;
	if (end === idx + 1 && DEST_STOP_WORDS.has(tokens[idx]!.lower)) return -1;
	return end === idx + 3 && isAndOrAt(tokens, idx) ? -1 : end;
}
const readOptArticleDestEnd = (t: readonly NegToken[], i: number, e = readDestEnd(t, i)) =>
	e === i + 1 && ARTICLES.has(t[i]!.lower) ? Math.max(e, readDestEnd(t, i + 1)) : e;
const readToDest = (t: readonly NegToken[], i: number, e = readOptArticleDestEnd(t, i + 1)) =>
	!/^(?:on)?to$/.test(t[i]?.lower ?? "") || e < 0 ? i : Math.max(e, readDestEnd(t, e));
function readObjectDest(t: readonly NegToken[], i: number, objects: ReadonlySet<string>): number {
	const j = ARTICLES.has(t[i]?.lower ?? "") && objects.has(t[i + 1]?.lower ?? "") ? i + 1 : i;
	return readToDest(t, objects.has(t[j]?.lower ?? "") ? j + 1 : i);
}
const matchAt = (re: RegExp, s: string, at: number) => {
	re.lastIndex = at;
	return re.exec(s);
};
const REFUSAL_ITEM_RE = new RegExp(`^${REFUSAL_ITEM}`, "i");
const makeLexMode = (kind: LexKind, open = false, exe = false): LexMode => ({
	kind,
	open,
	exe,
	flags: kind === "push" ? pushFlags : kind === "commit" ? commitFlags : kind === "bad" ? mixedFlags : tagFlags,
	argBoundaries: ARG_BOUNDARIES,
	refusalItemRe: REFUSAL_ITEM_RE,
});
const COMMAND_LEX_MODE = makeLexMode("command");
const [UNNAMED_TAG_PUSH_RE, TAIL_WORDS_RE] = [re(UNNAMED_TAG_PUSH_SRC), /(?:\s+\S+|\(\S*)(?:\s+\S+){0,5}/y];
const GIT_VERB_SRC = "pull|tag|push|commit|branch";
const USER_STOP = `(?:(?:(?:${GIT_VERB_SRC})|"(?:${GIT_VERB_SRC})"|'(?:${GIT_VERB_SRC})'|\`(?:${GIT_VERB_SRC})\`)|${[...ARG_BOUNDARIES].join("|")})`;
const USER_ARG = re(
	String.raw`[^\S\r\n]+(?!["'\x60]?-|${USER_STOP}(?![.!?]*[[({])(?:[.!?]*(?:[\s,;&()[\]{}|]|$)|[.:/](?:do|don'?t|never|no|without)[\s(]))\S`,
	"iy",
);
const [OPT_NEG_RE, NEXT_ARG_RE] = [/(?:do\s+not[\s(]|not\s+full\s*authorization\b)/iy, /([^\S\r\n]+)([^\s,;&|()]+)/y];
const isPosix = (mode: LexMode, raw: string) => hasPosixEsc(mode) && !WINDOWS_ARG_RE.test(raw);
function scanToken(s: string, at: number, raw: string, mode: LexMode, ctx: LexCtx, line = true, depth = [0, 0, 0]) {
	const [end, posix] = [at + raw.length, line && isPosix(mode, raw)];
	let [q, openAt, stopAt] = ["", -1, end];
	for (let k = 0; k < raw.length && stopAt === end; k++) {
		const [c, pos] = [raw[k]!, at + k];
		const dqEnd =
			!q && c === '"' && line && hasWinDq(mode)
				? matchWinDq(s, pos, mode, { ...ctx, tokPrefix: raw.slice(0, k) })
				: -1;
		if (dqEnd > pos) k += dqEnd - pos - 1;
		else if (c === "\\" && (q === '"' || (!q && (posix || raw[k + 1] === '"' || raw[k + 1] === "\\")))) k++;
		else if (q) q = c === q ? "" : q;
		else if (c === "'" && k >= 4 && /^[.:/]don't(?!\w)/i.test(raw.slice(k - 4, k + 3))) continue;
		else if (`"'\``.includes(c)) q = c;
		else if ("([{".includes(c)) {
			const ref = c === "(" && !depth.some(Boolean) ? refusalLen(s, at, pos, mode.open) : 0;
			if (ref || /^\s*(?:do\s+not|don'?t|never|no|without)[\s(]/i.test(s.slice(pos + 1))) stopAt = pos - ref;
			else if (!depth.some(Boolean)) [openAt, depth["([{".indexOf(c)]] = [pos, 1];
			else depth["([{".indexOf(c)]!++;
		} else if (")]}".includes(c) && --depth[")]}".indexOf(c)]! < 0) stopAt = pos;
	}
	if (stopAt === end && line)
		stopAt = depth.some(Boolean) ? openAt : q ? end : end - refusalLen(s, at, end, mode.open);
	return [stopAt, q] as const;
}
// Use this reading's token boundaries; parsePushArgs decides whether any later ref is a branch.
function matchTagTail(text: string, pos: number, slot: PushSlot, mode: LexMode, strong: boolean) {
	let [dash, skip, tagFlag, prevFlag] = [false, false, false, ""];
	for (
		let tokM = nextShellArg(text, pos, mode, { optVal: skip, prevFlag, slot, tokPrefix: "", dash });
		tokM && /^[^\S\r\n]+$/.test(tokM.gap);
		tokM = nextShellArg(text, pos, mode, { optVal: skip, prevFlag, slot, tokPrefix: "", dash })
	) {
		const [raw, at] = [tokM.raw, tokM.start];
		pos = tokM.end;
		const boundary = ARG_BOUNDARIES.has(raw.toLowerCase());
		if ((!skip && (boundary || gitCommandAt(text, at, mode.open))) || /^[[({]/.test(raw)) break;
		const ctx: LexCtx = { optVal: skip, prevFlag, slot, tokPrefix: "", dash };
		const [stopAt, q] = boundary ? [pos, ""] : scanToken(text, at, raw, mode, ctx);
		const [tok, clipped] = [raw.slice(0, stopAt - at), stopAt < pos];
		if (!tok) break;
		const stem = (q && !clipped) || /^\.$|(?<!\.)\.\.$/.test(tok) ? tok : trimPunctuation(tok, /[.!?]/);
		const [rawNorm, word] = [normFlag(tok), normFlag(stem)];
		const flag = !dash && rawNorm.startsWith("-");
		const nextSlot = skip ? slot : pushSlot(slot, rawNorm, flag);
		const val = skip || (!dash && pushFlags.inline.test(rawNorm));
		if (skip) [skip, prevFlag] = [false, ""];
		else if (flag) {
			if (word === "--tags" && slot !== "name") return at;
			if (word === "--tags") tagFlag = true;
			else if (rawNorm === "--") dash = true;
			else if (pushFlags.bare.test(rawNorm)) {
				skip = !(mode.open && isEmptyQuoteSuffix(tok));
				prevFlag = skip ? rawNorm : "";
			} else if (!val && !T_SWITCH.test(rawNorm)) break;
		} else if (slot === "name" && stem) {
			if (tagFlag || !strong) return at;
		} else if (TAG_REFSPEC_RE.test(word)) return at;
		else if (slot === "ref" && nextSlot !== "name") break;
		slot = nextSlot;
		if (clipped || (!val && stem !== tok)) break;
		const next = val && stem !== tok && tok.endsWith(".") && matchAt(NEXT_ARG_RE, text, pos)?.[2];
		if (next && startsLineAction(next.toLowerCase())) [strong, tagFlag] = [true, false];
	}
	return -1;
}
type ReadArgument = "push" | "commit" | "bad" | ((arg: string, start: number) => number | boolean);
function nextFlagAt(text: string, pos: number, mode: LexMode, msg = false) {
	let [depth, action, path] = [[0, 0, 0], false, false];
	for (let m = nextShellArg(text, pos, mode); m && !/[\r\n,;&]/.test(m.gap); m = nextShellArg(text, m.end, mode)) {
		const [raw, at, low] = [m.raw, m.start, m.raw.toLowerCase()];
		const [flag, outer] = [normFlag(raw), stripOuterQuotes(raw, isPosix(mode, raw))];
		if (flag === "--" || ARG_BOUNDARIES.has(low) || /^[[({]|\|/.test(outer)) return -1;
		for (const c of outer)
			if ("([{".includes(c)) depth["([{".indexOf(c)]!++;
			else if (")]}".includes(c) && --depth[")]}".indexOf(c)]! < 0) return -1;
		if (gitCommandAt(text, at, mode.open, GIT_SUB_AFTER)) return -1;
		if (depth.some(Boolean)) continue;
		if (!action && gitCommandAt(text, at, mode.open, /^[ \t]+["'`]?--?[a-z0-9]/i)) return at;
		if ((!action || msg) && (mode.flags.bare.test(flag) || mode.flags.inline.test(flag))) return at;
		if (!path && !action) action = startsLineAction(low, false);
		if (!action) path = !/[.!?:]$/.test(outer) && (path || /[\\/]|\w\.\w/.test(flag));
	}
	return -1;
}
function commandArgsEnd(text: string, end: number, mode?: LexMode, read?: ReadArgument): number {
	const lexMode = mode ?? COMMAND_LEX_MODE;
	const depth = [0, 0, 0];
	const flags = lexMode.flags;
	let [optVal, prevFlag, more, dash] = [false, "", -1, false];
	let slot: PushSlot = "remote";
	for (
		let m = nextShellArg(text, end, lexMode, { optVal, prevFlag, slot, tokPrefix: "", dash });
		m;
		m = nextShellArg(text, end, lexMode, { optVal, prevFlag, slot, tokPrefix: "", dash })
	) {
		const [gap, raw, arg] = [m.gap, m.raw, m.raw.toLowerCase()];
		const [start, atEnd] = [m.start, m.end];
		if (/[\r\n]/.test(gap) && (mode || (!depth.some(Boolean) && startsLineAction(arg)))) return end;
		const [boundary, optNeg] = [ARG_BOUNDARIES.has(arg), matchAt(OPT_NEG_RE, text, start)];
		const split = !optVal || optNeg || (boundary && refusalLen(text, start, atEnd, lexMode.open));
		if (!depth.some(Boolean) && (/[,;&]/.test(gap) || (boundary && split))) return end;
		if (mode && /^[[({]/.test(arg)) return end;
		end = atEnd;
		const ctx: LexCtx = { optVal, prevFlag, slot, tokPrefix: "", dash };
		let [stopAt, q] = scanToken(text, start, raw, lexMode, ctx, !!mode, depth);
		let tok = raw.slice(0, stopAt - start);
		const flag = typeof read === "string" ? normFlag(tok) : "";
		if (read === "push" && !optVal) slot = pushSlot(slot, flag);
		if ((!q || stopAt < end) && (mode || !depth.some(Boolean)) && !/^\.$|(?<!\.)\.\.$/.test(tok)) {
			const [stem, dot] = [trimPunctuation(tok, /[.!?]/), tok.endsWith(".")];
			const nextM = stem !== tok && stopAt === end && matchAt(NEXT_ARG_RE, text, end);
			const [next, after] = [nextM ? nextM[2]!.toLowerCase() : "", read === "push" ? /^(?:[ \t]|$)/ : GIT_SUB_AFTER];
			const option = /^["'`]?--?[a-z0-9]/.test(next) || (read && read !== "push" && normFlag(next) === "--");
			const action = startsLineAction(next) || (next === "now" && read === "commit");
			const pTail = read === "push" && !!nextM && !option;
			if (pTail && end >= more) more = matchTagTail(text, end, slot, lexMode, dot && action);
			const [tagTail, endMark] = [pTail && end < more, /["'`]$/.test(stem) || (dot && !tok.endsWith(".."))];
			const cmd = nextM && gitCommandAt(text, end + nextM[1]!.length, lexMode.open, tagTail ? undefined : after);
			const msg = !!read && read !== "push" && !dot && (optVal || flags.inline.test(normFlag(stem)));
			const ok = tagTail || option || ((!endMark || msg) && !action);
			if (!ok && nextM && read && read !== "push" && end >= more) more = nextFlagAt(text, end, lexMode, msg);
			const cont = !!next && !cmd && !ARG_BOUNDARIES.has(next) && (ok || end < more);
			const val = optVal || (read && flags.inline.test(normFlag(cont ? tok : stem)));
			if (stem !== tok && (!val || (stem && !cont && (!!next || endMark)))) tok = stem;
		}
		stopAt = start + tok.length;
		if (!tok) return stopAt;
		const empty = lexMode.open && isEmptyQuoteSuffix(tok);
		if (typeof read === "string") {
			if (!optVal && flag === "--") [read, dash] = [undefined, true];
			const take = !optVal && !!read && needsValue(flags, flag, text, end, USER_ARG, read === "bad") && !empty;
			prevFlag = take ? flag : "";
			optVal = take;
		} else if (read) {
			const stop = read(tok, start);
			if (typeof stop === "number") return stop;
			prevFlag = stop && !empty ? normFlag(tok) : "";
			optVal = stop && !empty;
		}
		if (stopAt < end) return stopAt;
	}
	return end;
}
function gitCommandAt(text: string, start: number, open = false, after?: RegExp): boolean {
	return matchGitCommandAt(text, start, open, ARG_BOUNDARIES, REFUSAL_ITEM_RE, isGitPathPrefix, after);
}
function refusalLen(text: string, start: number, end: number, open = false): number {
	const m = /(?:^|[.:/])(do|don'?t|never|no|without)$/.exec(text.slice(Math.max(start, end - 8), end).toLowerCase());
	if (!m) return 0;
	// Bound the lookahead by whole words so padding cannot hide a refusal or split a ref.
	const tail = matchAt(TAIL_WORDS_RE, text, end)?.[0];
	if (!tail || (m[1] === "do" && !/^\s+not[\s(]/i.test(tail))) return 0;
	const win = m[1] + tail;
	const [toks, first] = [tokenizeNegText(win), m[1] === "do" ? 2 : 1];
	// A Git command can have arbitrarily many options before the verb.
	let cmd = first;
	while (toks[cmd]?.lower === "(") cmd++;
	if (toks[cmd] && gitCommandAt(text, end - m[1]!.length + toks[cmd]!.start, open)) return m[0].length;
	const k = matchNegItem(win, toks, first);
	if (k < 0) return 0;
	const t = toks[k];
	return t?.lower === "/" && t.start === toks[k - 1]!.end && matchNegItem(win, toks, k + 1) < 0 ? 0 : m[0].length;
}
const TAG_NON_CREATE_RE =
	/^-[^-mFu]*[dDlLvVni]|^--(?:delete|list|verify|(?:no-)?(?:contains|merged|column)|points-at|sort|format|color|ignore-case|omit-empty)(?:=|$)/;
function slashAction(text: string, slash: number, open = false): boolean {
	const word = /^\/([^\s,;&/]*)/.exec(text.slice(slash))?.[1];
	return word !== undefined && (startsLineAction(word.toLowerCase(), false) || gitCommandAt(text, slash + 1, open));
}
function normalizeTagArgs(text: string, end: number, mode: LexMode) {
	const quotedTagRe = (mode.open ? TAG_WIN : TAG_POSIX).qTag;
	let [first, at, skip, dash, inactive] = ["", 0, false, false, false];
	const read: ReadArgument = (arg, start) => {
		const raw = normFlag(arg);
		if (skip) skip = false;
		else if (!dash && raw === "--") dash = true;
		else if (!dash && raw.startsWith("-"))
			[inactive, skip] = [inactive || TAG_NON_CREATE_RE.test(raw), tagFlags.bare.test(raw)];
		else if (!first) {
			[first, at] = [arg, start];
			const head = quotedTagRe.exec(arg);
			if (head && slashAction(text, start + head[0].length - 1, mode.open)) return start + head[0].length - 1;
		}
		return skip;
	};
	const stop = commandArgsEnd(text, end, mode, read);
	const name = skip ? "" : first.slice(0, stop - at);
	const unnamed = quotedTagRe.test(name) || (!name && /^[^\S\r\n]*[\r\n.:/([{]/.test(text.slice(stop)));
	const command = unnamed ? "git tags" : name ? `git tag ${name}` : "git tag";
	return { stop, command: inactive ? PULL_ACTION_PLACEHOLDER : command };
}
function parsePushArgs(rawArgs: string, mode: LexMode, bad = false, openEmpty = mode.open) {
	const [pos, flags] = [[] as string[], bad ? mixedFlags : pushFlags];
	let [hasTag, noTags, hasRemote, hasBranch, skip, dash, unclear] = [false, false, false, false, false, false, false];
	let prevFlag = "";
	for (
		let m = nextShellArg(rawArgs, 0, mode, {
			optVal: skip,
			prevFlag,
			slot: hasRemote || pos.length > 0 ? "ref" : "remote",
			tokPrefix: "",
			dash,
		});
		m;
		m = nextShellArg(rawArgs, m.end, mode, {
			optVal: skip,
			prevFlag,
			slot: hasRemote || pos.length > 0 ? "ref" : "remote",
			tokPrefix: "",
			dash,
		})
	) {
		const [arg, raw] = [m.raw, normFlag(m.raw)];
		if (skip) [skip, prevFlag] = [false, ""];
		else if (!dash && raw === "--") dash = true;
		else if (!dash && raw.startsWith("-")) {
			if (/^--(?:all|branches|mirror)$/i.test(raw)) hasBranch = true;
			else if (/^--(?:no-)?tags$/i.test(raw)) [hasTag, noTags] = [raw.length === 6, raw.length !== 6];
			hasRemote ||= PUSH_REPO.test(raw);
			const [val, empty] = [needsValue(flags, raw, rawArgs, m.end, USER_ARG, bad), isEmptyQuoteSuffix(arg)];
			[unclear, skip] = [unclear || (val && empty), val && !(empty && openEmpty)];
			prevFlag = skip ? raw : "";
		} else pos.push(raw);
	}
	return { pos, hasTag, noTags, hasRemote, hasBranch, missing: skip, ambiguous: unclear };
}
function isTagOnlyPushArgs({ pos, hasRemote, hasBranch, hasTag: tag }: ReturnType<typeof parsePushArgs>): boolean {
	for (let i = !hasRemote && pos.length && !TAG_REFSPEC_RE.test(pos[0]!) ? 1 : 0; !hasBranch && i < pos.length; i++) {
		if (/^tag$/i.test(pos[i]!) && i + 1 < pos.length) [tag, i] = [true, i + 1];
		else if (TAG_REFSPEC_RE.test(pos[i]!)) tag = true;
		else return false;
	}
	return !hasBranch && tag;
}
const isActionSeg = (s: string) => ACTION_WORD_RE.test(s.toLowerCase()) || /^(?:tags|branches|branching)$/i.test(s);
const isGitPathPrefix = (p: string) =>
	/^(?:[a-z]:|\.{1,2}|~)[\\/]|^\\\\|^\/[^/]+\//i.test(p) || (p.length > 1 && !p.startsWith("/") && !p.includes(":"));
const OPT_REF_RE = /[.:/,([{](?:never|no|without|don'?t|do[ \t]+not|do|don)$/i;
type GitSpan = { start: number; end: number; stop: number; word: string };
function normalizeGitCommands(text: string, open = false, spans?: GitSpan[]): string {
	let [normalized, cur] = ["", 0];
	for (const m of findGitCommands(text, open, ARG_BOUNDARIES, REFUSAL_ITEM_RE)) {
		if (m.index < cur) continue;
		const { verb, end, cmdLen, optEnd, exe } = m;
		const bad = !verb && matchAt(/[ \t]+["'`]*-(?:["'`]*-["'`]*[\w-]|["'`]*[a-z0-9])/iy, text, end);
		if (!verb && !bad && cmdLen >= end - m.index) continue;
		// Keep a single list item so neither Git options nor refspecs can be interpreted as actions.
		let start = m.index;
		if (cmdLen && !/["']/.test(text[start]!) && /[\\/]/.test(text[start - 1] ?? "")) {
			while (start > cur && !/[\s,;&|"'`()[\]{}]/.test(text[start - 1]!)) start--;
			// A slash immediately after the preceding verb is a join, not an absolute path.
			if (start === cur && cur && text[start] === "/") start++;
			for (const part of text.slice(start, m.index).split("/"))
				if (isActionSeg(part)) start += part.length + 1;
				else break;
			if (!isGitPathPrefix(text.slice(start, m.index))) start = m.index;
		}
		const argKind: LexKind =
			verb === "push"
				? "push"
				: verb === "tag"
					? "tag"
					: verb === "commit"
						? "commit"
						: bad
							? "bad"
							: exe || open
								? "win"
								: "posix";
		const argMode = makeLexMode(argKind, open, exe);
		const pushMode = makeLexMode("push", open, exe);
		const refusal = OPT_REF_RE.exec(text.slice(m.index + cmdLen, optEnd))?.[0];
		normalized += text.slice(cur, start);
		const emit = (w: string) => {
			spans?.push({ start, end, stop: cur, word: w });
			normalized += w;
		};
		// Ambiguous Windows pushes and unsupported Git options can deny an action but cannot grant it.
		const unclear = m.unclear ? `git push${UNCLEAR_SUFFIX}` : "";
		if (!verb || (unclear && !refusal && /^[./:]\S/.test(text.slice(end, end + 2)))) {
			const tailMode = bad ? argMode : unclear ? pushMode : undefined;
			cur = refusal
				? end - refusal.length
				: tailMode
					? commandArgsEnd(text, optEnd, tailMode, bad ? "bad" : undefined)
					: end;
			const v = bad ? (parsePushArgs(text.slice(end, cur), argMode, true).pos[0]?.toLowerCase() ?? "") : "";
			const bv = v === "tag" ? "git tags" : GIT_VERBS.includes(v) ? `git ${v}${UNCLEAR_SUFFIX}` : "";
			emit(unclear && bv ? `${unclear} and ${bv}` : bv || unclear || "git");
			continue;
		}
		let out = (unclear ? `${unclear} and ` : "") + (refusal && !/don?$/i.test(refusal) ? `${refusal} ` : "");
		// Stop before a slash-joined action instead of scanning its arguments and then rewinding.
		const tag = verb === "tag" ? normalizeTagArgs(text, end, argMode) : undefined;
		const read = verb === "push" || verb === "commit" ? verb : undefined;
		const sl = read === "push" ? ((open ? TAG_WIN : TAG_POSIX).push.exec(text.slice(end))?.[0].length ?? 0) : 0;
		cur =
			tag?.stop ?? (sl && slashAction(text, end + sl, open) ? end + sl : commandArgsEnd(text, end, argMode, read));
		out += tag?.command ?? (verb === "pull" ? PULL_ACTION_PLACEHOLDER : `git ${verb}`);
		if (read === "push") {
			const args = text.slice(end, cur);
			const d = (open ? TAG_WIN : TAG_POSIX).push.exec(args);
			const t = d && args[d[0].length] !== "/" ? parsePushArgs(args.slice(d[0].length), argMode) : undefined;
			const tagDest = !!t && (!t.pos.length || (t.pos.length === 2 && /^(?:on)?to$/i.test(t.pos[0]!)));
			const ok = tagDest && !t.hasBranch && !t.noTags && !t.ambiguous && !t.missing;
			if (ok) out += d?.[1] && !DEST_VERBS.has(d[1].toLowerCase()) ? ` tag ${d[1]}` : " tags";
			else {
				const parsed = parsePushArgs(args, argMode);
				const tags = isTagOnlyPushArgs(parsed);
				// Incomplete values and conflicting readings of -o"" can deny but cannot grant a push.
				const conflict = parsed.ambiguous && tags !== isTagOnlyPushArgs(parsePushArgs(args, argMode, false, true));
				out += parsed.missing || t?.ambiguous || conflict ? UNCLEAR_SUFFIX : tags ? " tags" : "";
			}
		}
		const sep = text.slice(cur, cur + 2);
		if (
			/^[[({]/.test(sep) ||
			(/^[.:/]\S/.test(sep) && !slashAction(text, cur, open)) ||
			(!open && /^(?:do[^\S\r\n]+not|don'?t|never|no|without)[\s(]/i.test(text.slice(cur)))
		) {
			out += " ";
		}
		emit(out);
	}
	return normalized + text.slice(cur);
}
// A grant must come from the same action. Mask the union of conflicting command spans in source order.
function sharedPrompt(text: string, a: GitSpan[], b: GitSpan[], tags = false) {
	let [out, cur, i, j] = ["", 0, 0, 0];
	while (i < a.length || j < b.length) {
		const [x, y] = [a[i], b[j]];
		const start = Math.min(x?.start ?? Infinity, y?.start ?? Infinity);
		const [l, r] = [x?.start === start ? a[i++] : undefined, y?.start === start ? b[j++] : undefined];
		let word = " \u0003 ";
		if (l && r && l.end === r.end) {
			const [lw, rw, tail] = [l.word.trimEnd(), r.word.trimEnd(), l.stop >= r.stop ? l.word : r.word];
			if (lw === rw) word = tail;
			// Preserve a request for the same tag action, leaving conflicting names unresolved.
			else if (!tags && lw.startsWith("git tag ") && rw.startsWith("git tag "))
				word = `${lw}, ${rw}${tail.slice(tail.trimEnd().length)}`;
		}
		if (start >= cur) out += text.slice(cur, start) + word;
		cur = Math.max(cur, l?.stop ?? 0, r?.stop ?? 0);
	}
	const shared = out + text.slice(cur);
	if (tags || !shared.includes('\\"') || !/\btag/i.test(shared)) return shared;
	// Prose tag destinations can also mask different actions in the two readings.
	const masks = (tg: typeof TAG_POSIX) => readPromptTags(shared, tg, true).spans;
	return sharedPrompt(shared, masks(TAG_POSIX), masks(TAG_WIN), true);
}
function matchNegItem(text: string, tokens: readonly NegToken[], i: number, group = { depth: 0 }): number {
	for (; tokens[i]?.lower === "("; i++) group.depth++;
	let end = matchNegAction(text, tokens, i);
	for (let p = end; group.depth && end >= 0; group.depth--, p = end) {
		while (/^[.!?]$/.test(tokens[p]?.lower ?? "")) p++;
		if (tokens[p]?.lower !== ")") break;
		end = p + 1;
	}
	return end;
}
function matchNegAction(text: string, t: readonly NegToken[], i: number): number {
	const [len, first] = [t.length, t[i]?.lower];
	if (first === undefined) return -1;
	if (first === TAG_ACTION_PLACEHOLDER) return readToDest(t, i + 1);
	const git = first === "git" && i + 1 < len && t[i + 1]!.lower !== "git";
	if (git && !GIT_VERBS.includes(t[i + 1]!.lower)) return matchNegAction(text, t, i + 1);
	const isPush = first === "push" || first === "pushing";
	const item = isPush || first === "create" || first === "creating" ? i + 1 : i;
	const bk = item < len && ARTICLES.has(t[item]!.lower) ? item + 1 : item;
	const k = t[bk]?.lower === "git" ? bk + 1 : bk;
	if (k < len && /^tags?$/.test(t[k]!.lower) && (!isPush || !continuesDest(t, k))) return readToDest(t, k + 1);
	if (isPush) {
		const [toEnd, d] = [readToDest(t, i + 1), readOptArticleDestEnd(t, i + 1)];
		return toEnd > i + 1 ? toEnd : d < 0 ? i + 1 : Math.max(d, readToDest(t, d), readDestEnd(t, d));
	}
	if (first === "commit" || first === "committing") return readObjectDest(t, i + 1, COMMIT_OBJECTS);
	if (first === "deploy" || first === "deploying") {
		const n = i + (t[i + 1]?.lower === "to" ? 2 : 1);
		return n < len && isDeployTarget(t[n]!) ? n + 1 : i + 1;
	}
	const pk = git || (/^(?:npm|package|pip)$/.test(first) && i + 1 < len) ? i + 1 : i;
	const verb = t[pk]!.lower;
	if (verb === "publish" || verb === "publishing") return readObjectDest(t, pk + 1, PUBLISH_OBJECTS);
	const phraseEnd = matchAt(AUTHORITY_ITEM_RE, text, t[i]!.start) ? AUTHORITY_ITEM_RE.lastIndex : 0;
	const command = git || SHELL_ACTION_RE.test(verb) || ACQUIRE_ACTION_RE.test(verb);
	if (command || phraseEnd || (first === "npm" && verb === "i")) {
		const end = commandArgsEnd(text, phraseEnd || t[pk]!.end);
		for (let next = pk + 1; ; next++) if (next >= len || t[next]!.start >= end) return next;
	}
	const rk = t[bk]?.lower === "github" ? bk + 1 : bk;
	if (t[rk]?.lower === "release" || t[rk]?.lower === "releasing") return rk + 1;
	if (bk < len && /^branch(?:es|ing)?$/.test(t[bk]!.lower)) return bk + 1;
	return ACTION_STARTS.has(first) ? i + 1 : -1;
}
function collectNegatedSpans(text: string): { bodyStart: number; end: number; body: string }[] {
	const [tokens, deadCommas] = [tokenizeNegText(text), new Set<number>()];
	const spans: { bodyStart: number; end: number; body: string }[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const w = tokens[i]!.lower;
		const itemStart = w === "do" && tokens[i + 1]?.lower === "not" ? i + 2 : NEGATORS.has(w) ? i + 1 : -1;
		if (itemStart < 0) continue;
		const [group, commas] = [{ depth: 0 }, [] as number[]];
		const item1End = matchNegItem(text, tokens, itemStart, group);
		if (item1End < 0) continue;
		let [cursor, ok, minD] = [item1End, item1End, Infinity];
		while (cursor < tokens.length) {
			const sep = tokens[cursor]!.lower;
			const c = sep === "," || sep === ";" ? cursor + 1 : cursor;
			if (c >= tokens.length) break;
			const joined = /^(?:and|or|[&/])$/.test(tokens[c]!.lower);
			if (!joined && ((sep !== "," && !(group.depth && sep === ";")) || deadCommas.has(cursor))) break;
			const depth = group.depth;
			minD = Math.min(minD, depth);
			const nextEnd = matchNegItem(text, tokens, !joined ? c : isAndOrAt(tokens, c) ? c + 3 : c + 1, group);
			if (nextEnd < 0) break;
			if ((joined && depth === minD) || group.depth < minD) [ok, minD, commas.length] = [nextEnd, Infinity, 0];
			else commas.push(cursor);
			cursor = nextEnd;
		}
		for (const idx of commas) deadCommas.add(idx);
		const [bodyStart, end] = [tokens[itemStart]!.start, tokens[ok - 1]!.end];
		spans.push({ bodyStart, end, body: text.slice(bodyStart, end) });
		// A second destination can consume the verb in "origin:never run tests". Revisit its prefix.
		let last = ok - 1;
		while (last >= itemStart + 2 && continuesDest(tokens, last - 2)) last -= 2;
		i = Math.max(itemStart - 1, last - 2);
	}
	return spans;
}
const denyInSpans = (s: { body: string }[], p: string, r = re(`\\b${p}\\b`, "i")) => s.some((x) => r.test(x.body));
function normalizePromptTagToken(rawToken: string, openParens: number, quoteRe = TAG_POSIX.quote) {
	let [end, depth, extra, openQ] = [openParens ? 0 : rawToken.length, 0, 0, false];
	for (; end < rawToken.length; end++) {
		const c = rawToken[end]!;
		if (extra && !openQ && /[:/([\]{}"'`]/.test(c)) break;
		if (!openQ && /["'`]/.test(c))
			[end, openQ, extra] = matchAt(quoteRe, rawToken, end) ? [quoteRe.lastIndex - 1, false, 0] : [end, true, 0];
		else if (c === ")" && !depth) extra++;
		else if (!/[.,;:!?]/.test(c)) [depth, extra] = [depth + (c === "(" ? 1 : c === ")" ? -1 : 0), 0];
	}
	for (let n = Math.min(extra, openParens); n > 0; n--) end = rawToken.lastIndexOf(")", end - 1);
	const token = rawToken.slice(0, end).replace(/(?<!\.)\.[;,]?$|[;,]$/, "");
	const trailingLength = rawToken.length - token.length;
	if (matchAt(quoteRe, token, 0)?.[0] === token)
		return { token: token.slice(1, -1), quoted: true, invalid: token.length === 2, trailingLength };
	return { token, quoted: false, invalid: /["'`]/.test(token) || !isValidTagName(token), trailingLength };
}
function readPromptTags(raw: string, tg: typeof TAG_POSIX, collect = false) {
	const spans: GitSpan[] = [];
	// Pass 1: collect non-stopword tag directive spans without swallowing trailing punctuation or negation prefixes.
	const dirs: { verb: string; parsed: ReturnType<typeof normalizePromptTagToken>; start: number; end: number }[] = [];
	let [pd, pc, cursor, negScope] = [0, 0, 0, ""];
	for (let match = matchAt(tg.dir, raw, 0); match; match = tg.dir.exec(raw)) {
		const [verb, rawToken] = [(match[1] ?? match[4] ?? "").toLowerCase(), (match[2] ?? match[3] ?? match[5])!];
		for (; pc < match.index; pc++) pd += raw[pc] === "(" ? 1 : raw[pc] === ")" && pd ? -1 : 0;
		const parsed = normalizePromptTagToken(rawToken, pd, tg.quote);
		const [bare, nounless] = [parsed.quoted ? "" : parsed.token.toLowerCase(), Boolean(match[3])];
		if (DEST_BOUNDARIES.has(bare) || (!nounless && ARTICLES.has(bare))) continue;
		let [end, nextAction] = [tg.dir.lastIndex - parsed.trailingLength, false];
		let ambiguous = rawToken.includes(PULL_ACTION_PLACEHOLDER) || DEST_VERBS.has(bare);
		if (nounless) ambiguous ||= /\bor\b/.test(verb) || ARTICLES.has(bare) || /\S\s+\S/.test(bare);
		const barePull = !parsed.quoted && parsed.token === PULL_ACTION_PLACEHOLDER;
		const next = nounless && !parsed.trailingLength && !barePull ? matchAt(tg.next, raw, end) : null;
		if (next) {
			const ref = normalizePromptTagToken(next[2]!, pd, tg.quote);
			const low = ref.token.toLowerCase();
			nextAction = !ref.quoted && /[\r\n]/.test(next[1]!) && startsLineAction(low);
			if (!nextAction && (ref.quoted || !DEST_BOUNDARIES.has(low)))
				[ambiguous, end] = [true, tg.next.lastIndex - ref.trailingLength];
		}
		const [start, dest] = [match.index, tg.dir.lastIndex - rawToken.length];
		if (collect) spans.push({ start, end: dest, stop: end, word: raw.slice(start, end) });
		if (ambiguous) negScope += raw.slice(cursor, dest) + (barePull ? ` and ${PULL_ACTION_PLACEHOLDER}` : "");
		else {
			negScope += raw.slice(cursor, start);
			const [conj, offset] = [TAG_JOIN_RE.exec(verb)?.[1], negScope.length];
			negScope += `${conj ? `${TAG_ACTION_PLACEHOLDER} ${conj} ` : ""}${TAG_ACTION_PLACEHOLDER}`;
			dirs.push({ verb, parsed, start: offset, end: negScope.length });
		}
		// A new action line continues a negated list without becoming a second destination.
		if (nextAction) negScope += " and ";
		tg.dir.lastIndex = pc = cursor = end;
	}
	return { spans, directives: dirs, negScopePrompt: negScope + raw.slice(cursor) };
}
function compileCharterGrants(rawPrompt: string, input: CompileExecutionCharterInput, open = false) {
	const { git: ig, release: ir, acquisition: ia } = input.initialGrants ?? {};
	const { directives, negScopePrompt } = readPromptTags(rawPrompt, open ? TAG_WIN : TAG_POSIX);
	const [tags, negSpans] = [new Set<string>(), collectNegatedSpans(negScopePrompt)];
	let [hasTagPush, badTag, denyTagCreate, denyTagPush, tagIdx, depIdx] = [false, false, false, false, 0, 0];
	// Pass 2: compute maximal negated-list spans on the original-length text (avoiding length-changing lowercasing).
	for (const d of directives) {
		while (tagIdx < negSpans.length && negSpans[tagIdx]!.end < d.end) tagIdx++;
		const [span, isPush] = [negSpans[tagIdx], d.verb.includes("push")];
		if (span && d.start >= span.bodyStart && d.end <= span.end)
			[denyTagPush, denyTagCreate] = [denyTagPush || isPush, denyTagCreate || !d.verb || /creat|tag/.test(d.verb)];
		else if (!/\bor\b/i.test(d.verb)) {
			[hasTagPush, badTag] = [hasTagPush || isPush, badTag || d.parsed.invalid];
			tags.add(d.parsed.token);
		}
	}
	const branchPushPrompt = negScopePrompt
		.replace(UNNAMED_TAG_PUSH_RE, TAG_ACTION_PLACEHOLDER)
		.replace(re(`\\b${TAG_AND_PUSH_SRC}\\b`), `${TAG_ACTION_PLACEHOLDER} $1 ${TAG_ACTION_PLACEHOLDER}`);
	const branchNegSpans = collectNegatedSpans(branchPushPrompt);
	// Check explicit denials on maximal negated spans; strip unnamed tag pushes before testing tag creation.
	const denied = (p: string) => denyInSpans(negSpans, p);
	const [denyCommit, denyPublish] = [denied("commit(?:ting)?"), denied("publish(?:ing)?")];
	const [denyGh, denyBranch] = [denied("(?:github\\s+)?releas(?:e|ing)"), denied("branch(?:es|ing)?")];
	const tagCR = new RegExp(`\\b(?:(?:create|creating)\\s+)?${TAG_NOUN_SRC}`, "i");
	denyTagCreate ||= denied(`(?:create|creating)\\s+(?:${TAG_JOIN_SRC})\\s+push(?:ing)?\\s+${TAG_NOUN_SRC}`);
	denyTagCreate ||= negSpans.some((s) => tagCR.test(s.body.replace(UNNAMED_TAG_PUSH_RE, TAG_ACTION_PLACEHOLDER)));
	denyTagPush ||= denied(`push(?:ing)?\\s+${TAG_NOUN_SRC}`) || denied(TAG_AND_PUSH_SRC);
	// A tag/v1 destination can deny a branch push even though an ambiguous tag push cannot grant one.
	let denyPush = denyInSpans(branchNegSpans, "push(?:ing)?");
	denyPush ||= denied(`(?:push(?:ing)?\\s+${TAG_NOUN_SRC}/[a-z0-9][\\w-]*|${TAG_AND_PUSH_SRC})`);
	// Check authorizations. Work verbs do not grant commit: fix, implement, repair, refactor, build.
	const requested = (v: string, t = negScopePrompt) => re(`\\b${v}\\b(?!${UNCLEAR_SUFFIX})`, "i").test(t);
	const push = !denyPush && (requested("push", branchPushPrompt) || !!ig?.push);
	const commit = !denyCommit && (requested("commit") || !!ig?.commit);
	const package_publish = !denyPublish && (/\bpublish\b/i.test(negScopePrompt) || !!ir?.package_publish);
	const ghRel = /\b(github\s+release|create\s+release|tag\s+and\s+release)\b/i;
	const github_release = !denyGh && (ghRel.test(negScopePrompt) || !!ir?.github_release);
	const { tag_name: initialTag, tag_push: initialPush } = ig ?? {};
	const [hasTag, oneTag] = [tags.size > 0, !badTag && tags.size === 1];
	const tagConflict = !!initialTag && hasTag && !(oneTag && tags.has(initialTag));
	let tagName: string | undefined;
	if (initialTag) tagName = tagConflict ? (badTag ? "~invalid" : undefined) : initialTag;
	else if (initialTag === undefined && hasTag) tagName = badTag ? "~invalid" : oneTag ? [...tags][0] : undefined;
	const viaPrompt = initialPush !== false && oneTag && tagName !== undefined && hasTagPush;
	const tagPush = !denyPush && !denyTagPush && !denyTagCreate && !tagConflict && (initialPush === true || viaPrompt);
	const create_tag = !denyTagCreate && ((initialTag === undefined ? hasTag : !!initialTag) || !!ig?.create_tag);
	const create_branch = !denyBranch && (requested("branch") || !!ig?.create_branch);
	// External acquisition: granted only by trusted start text or an explicit initial grant.
	let denyAcq = denied(`(?:${ACQUIRE_VERBS}|${PULL_ASSET_SRC}|npm\\s+i|${DEPENDENCY_SRC})`);
	denyAcq ||= /\b(?:do\s+not|don'?t|never|no)\s+(?:install|download|fetch)/i.test(rawPrompt);
	let fullAuth = !denied(FULL_AUTH_SRC) && /\bfull\s*authorization\b/i.test(negScopePrompt);
	fullAuth &&= !/\b(?:do\s+not|don'?t|never|no|not|without)\s+full\s*authorization\b/i.test(rawPrompt);
	const acqHit = (re: RegExp, extra?: boolean) => !denyAcq && (fullAuth || re.test(negScopePrompt) || !!extra);
	const package_installs = acqHit(re(`\\b(?:install|npm\\s+i|${DEPENDENCY_SRC})\\b`, "i"), ia?.package_installs);
	const network_downloads = acqHit(NETWORK_ACTION_RE, package_installs || ia?.network_downloads);
	const shell = fullAuth || SHELL_ACTION_RE.test(negScopePrompt) || !!ia?.shell_execution;
	const shell_execution = !negSpans.some((s) => SHELL_ACTION_RE.test(s.body)) && shell;
	// Detect deploy targets and remove any explicitly negated targets.
	const [deployTargets, deniedDeployTargets] = [new Set<string>(ir?.deploy_targets ?? []), new Set<string>()];
	for (const m of negScopePrompt.matchAll(DEPLOY_TARGET_RE)) {
		const [target, mEnd] = [m[1]!.toLowerCase(), m.index + m[0].length];
		while (depIdx < negSpans.length && negSpans[depIdx]!.end < mEnd) depIdx++;
		const span = negSpans[depIdx];
		(span && m.index >= span.bodyStart && mEnd <= span.end ? deniedDeployTargets : deployTargets).add(target);
	}
	if (negSpans.some((s) => /\bdeploy(?:ing)?\b/i.test(s.body.replace(DEPLOY_TARGET_RE, "")))) deployTargets.clear();
	else for (const t of [...deployTargets]) if (deniedDeployTargets.has(t.toLowerCase())) deployTargets.delete(t);
	const git = { commit, push, force_push: !!ig?.force_push, create_branch, create_tag };
	const release = { package_publish, github_release, deploy_targets: Array.from(deployTargets) };
	return { git, release, acquisition: { shell_execution, network_downloads, package_installs }, tagName, tagPush };
}
/** Compiles trusted start instructions and initial policy into an immutable ExecutionCharter. */
export function compileExecutionCharter(input: CompileExecutionCharterInput): ExecutionCharter {
	const [prompt, strict, windows]: [string, GitSpan[], GitSpan[]] = [input.prompt ?? "", [], []];
	const dual = prompt.includes('\\"') || /""|''|``/.test(prompt);
	const rawPrompt = normalizeGitCommands(prompt, false, dual ? strict : undefined);
	const g = compileCharterGrants(rawPrompt, input);
	const { git, release, acquisition: acq } = g;
	const readings = dual ? [normalizeGitCommands(prompt, true, windows), sharedPrompt(prompt, strict, windows)] : [];
	for (const [i, reading] of readings.entries()) {
		if (i && reading === rawPrompt) continue;
		const w = compileCharterGrants(reading, input, !i);
		const [same, wt] = [g.tagName === w.tagName, new Set(w.release.deploy_targets)];
		for (const k of GIT_KEYS) git[k] &&= w.git[k];
		for (const k of ACQUISITION_KEYS) acq[k] &&= w.acquisition[k];
		for (const k of ["package_publish", "github_release"] as const) release[k] &&= w.release[k];
		release.deploy_targets = release.deploy_targets.filter((t) => wt.has(t));
		g.tagPush &&= w.tagPush && same;
		if (!same) g.tagName = g.tagName === "~invalid" || w.tagName === "~invalid" ? "~invalid" : undefined;
	}
	return {
		schema_version: "1.0",
		objective_id: input.objectiveId,
		interaction_mode: "start_only",
		source_message_ids: input.sourceMessageIds && [...input.sourceMessageIds],
		repository_scopes: input.repositoryScopes && [...input.repositoryScopes],
		git,
		release,
		acquisition: acq,
		delivery: getL2bRuntimePort().compileDeliveryIntent({
			grantCommit: git.commit,
			grantPush: git.push,
			grantTag: git.create_tag,
			grantPublish: release.package_publish,
			grantGithubRelease: release.github_release,
			deployTargets: release.deploy_targets,
			git: { ...input.initialGrants?.git, tag_name: g.tagName, tag_push: g.tagPush },
			release: input.initialGrants?.release,
			admission: input.admission,
		}),
		secret_scopes: input.secretScopes && [...input.secretScopes],
		max_cost_usd: input.maxCostUsd ?? null,
		notification: input.notification ?? "terminal_only",
	};
}
const acqLabels = {
	package_installs: "Package installs are",
	network_downloads: "Network downloads are",
	shell_execution: "External shell execution is",
};
const deny = (reason: string, missingAuthority: string) => ({ outcome: "deny" as const, reason, missingAuthority });
const unauth = (w: string, m: string, t = "") => deny(`${w} not authorized in the execution charter${t}`, m);
const GIT_KIND = /^(?:git_)?(force_push|push|commit)$|^(?:create|git)_(tag|branch)$/;
const gitPolicyKey = (kind: string, m = GIT_KIND.exec(kind)) =>
	m ? ((m[1] ?? `create_${m[2]}`) as keyof ExecutionCharterGitPolicy) : undefined;
/** Evaluates an action against the ExecutionCharter and optional live owner grants (never prompts). */
export function evaluateCharterAuthority(
	charter: ExecutionCharter,
	action: ProposedAction,
	grantedAuthority?: CharterAcquisitionGrant,
): AuthorityDecision {
	const { kind, deployTarget, costIncurred } = action;
	if (action.destructiveRequested || kind === "destructive" || kind.startsWith("destructive:"))
		return unauth("Destructive actions are", "system:destructive");
	// Requested effects add requirements to the declared kind. Force supersedes plain push.
	const git = gitPolicyKey(kind);
	const reqPush = action.pushRequested || git === "push" ? "push" : undefined;
	const push = action.forcePushRequested || git === "force_push" ? "force_push" : reqPush;
	let grantRef: string | undefined;
	for (const key of [push, git === "push" || git === "force_push" ? undefined : git] as const) {
		if (!key) continue;
		if (!charter.git[key]) return unauth(`Git ${key === "force_push" ? "force push" : key} is`, `git:${key}`);
		grantRef ??= `charter:git.${key}`;
	}
	const publish = kind === "publish" || kind === "package_publish";
	const deploy = kind === "deploy" || /^deploy:.+/.test(kind);
	if (action.publishRequested || publish) {
		if (!charter.release.package_publish) return unauth("Package publish is", "release:package_publish");
		grantRef ??= "charter:release.package_publish";
	}
	if (action.deployRequested || deploy) {
		const targets = charter.release.deploy_targets;
		if (!targets.length) return unauth("Deployment is", "release:deploy", " (no deploy targets)");
		const kindTarget = kind.startsWith("deploy:") ? kind.slice(7) : "";
		const bad = [deployTarget, kindTarget].find((t) => t && !targets.includes(t));
		if (bad) return unauth(`Deployment target '${bad}' is`, `release:deploy:${bad}`);
		grantRef ??= "charter:release.deploy";
	}
	const max = charter.max_cost_usd;
	if (costIncurred && max != null && costIncurred > max)
		return deny(`Action cost ($${costIncurred}) exceeds charter max cost ($${max})`, "budget:cost_ceiling");
	const combined = kind === "external_acquisition" || kind === "external:acquisition";
	const acq = (key: keyof ExecutionCharterAcquisitionPolicy): AuthorityDecision => {
		const effective = resolveCharterAcquisitionPolicy(charter, grantedAuthority);
		const network = combined || action.networkRequested;
		if (!effective[key]) return unauth(acqLabels[key], `acquisition:${key}`);
		if (network && !effective.network_downloads)
			return unauth(acqLabels.network_downloads, "acquisition:network_downloads");
		const src = charter.acquisition[key] && (!network || charter.acquisition.network_downloads) ? "charter" : "grant";
		return { outcome: "allow", grantRef: `${src}:acquisition${combined ? "" : `.${key}`}` };
	};
	if (combined || /^(?:external[_:])?package_install$/.test(kind)) return acq("package_installs");
	if (/^(?:external[_:])?network_download$/.test(kind)) return acq("network_downloads");
	if (/^(?:external[_:])?shell_execution$/.test(kind)) return acq("shell_execution");
	// PH-104: An extra grant never authorizes an unknown high-impact kind.
	const msg = `Action kind '${kind}' is an unauthorized high-impact git/release/external/destructive action`;
	if (!git && !publish && !deploy && /^(?:git|release|external|destructive|publish|deploy)/.test(kind))
		return deny(msg, `action:${kind}`);
	if (action.networkRequested && (!grantRef || !charter.acquisition.network_downloads))
		return acq("network_downloads");
	return { outcome: "allow", grantRef: grantRef ?? `charter:standard:${kind}` };
}
/** Durable ledger for authority block records (ZH-009). */
export class DurableAuthorityBlockLedger {
	private readonly blocks: AuthorityBlockRecord[] = [];
	recordBlock(input: {
		objectiveId: string;
		action: string;
		missingAuthority: string;
		taskId?: string | null;
		alternativesAttempted?: readonly string[];
	}): AuthorityBlockRecord {
		const record: AuthorityBlockRecord = {
			schema_version: "1.0",
			objective_id: input.objectiveId,
			task_id: input.taskId ?? null,
			action: input.action,
			missing_authority: input.missingAuthority,
			alternatives_attempted: input.alternativesAttempted ? [...input.alternativesAttempted] : [],
			created_at: new Date().toISOString(),
		};
		return this.blocks[this.blocks.push(record) - 1]!;
	}
	getBlocks(objectiveId?: string): readonly AuthorityBlockRecord[] {
		return objectiveId ? this.blocks.filter((b) => b.objective_id === objectiveId) : this.blocks;
	}
}
