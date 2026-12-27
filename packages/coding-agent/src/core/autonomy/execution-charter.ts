/**
 * Execution Charter & Zero-Human Authority Model.
 * Implements ZERO_HUMAN_AUTHORITY_MODEL.md, EXECUTION_CHARTER.md, and ZH-001 through ZH-012.
 *
 * Core invariant: Operator participates at task START ONLY — ZERO human during execution.
 * Immutable ExecutionCharter is compiled once at objective admission from trusted start sources.
 * Actions authorized by the charter execute automatically after runtime gates; denied actions
 * produce an AuthorityBlockRecord and trigger alternative route search without mid-run prompts.
 */

import {
	type DeliveryAdmission,
	type DeliveryInitialGitGrant,
	type DeliveryInitialReleaseGrant,
	type DeliveryIntent,
	isValidTagName,
} from "../../kernel/delivery-intent.ts";
import { getL2bRuntimePort } from "../../kernel/l2b-runtime-ports.ts";
import type { ProposedAction } from "./authority-envelope.ts";

export const EXECUTION_CHARTER_SCHEMA_VERSION = "1.0" as const;

export interface ExecutionCharterGitPolicy {
	commit: boolean;
	push: boolean;
	force_push: boolean;
	create_branch: boolean;
	create_tag: boolean;
}

export interface ExecutionCharterReleasePolicy {
	package_publish: boolean;
	github_release: boolean;
	deploy_targets: readonly string[];
}
/**
 * External-acquisition authority. Closed-world: a grant absent from the owner's trusted start
 * instruction is `false`, and the gate denies rather than assuming the permission exists.
 */
export interface ExecutionCharterAcquisitionPolicy {
	shell_execution: boolean;
	network_downloads: boolean;
	package_installs: boolean;
}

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

export interface CharterAcquisitionGrant {
	readonly shell_execution?: boolean;
	readonly network_downloads?: boolean;
	readonly package_installs?: boolean;
	readonly allowShellExecution?: boolean;
	readonly allowNetworkDownloads?: boolean;
	readonly allowPackageInstalls?: boolean;
}
/**
 * Resolves effective acquisition policy by combining the compiled start charter with any explicit
 * live owner grant recorded during execution.
 */
export function resolveCharterAcquisitionPolicy(
	charter: ExecutionCharter,
	granted?: CharterAcquisitionGrant,
): ExecutionCharterAcquisitionPolicy {
	return {
		shell_execution:
			charter.acquisition.shell_execution ||
			granted?.shell_execution === true ||
			granted?.allowShellExecution === true,
		network_downloads:
			charter.acquisition.network_downloads ||
			granted?.network_downloads === true ||
			granted?.allowNetworkDownloads === true,
		package_installs:
			charter.acquisition.package_installs ||
			granted?.package_installs === true ||
			granted?.allowPackageInstalls === true,
	};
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
const QUOTED_VALUE_SRC = "(?:\"[^\"\\r\\n]*\"|'[^'\\r\\n]*'|`[^`\\r\\n]*`)";
const ARG_PART_SRC = `(?:${QUOTED_VALUE_SRC}|[^\\s,;&"'\`])`;
const OPEN_QUOTE_SRC = "[\"'`][^\\r\\n,;&]*?(?=$|[\\r\\n,;&]|[ \\t](?:and|or|but|do|don'?t|never|no|without)\\b)";
const QUOTED_DEST_SRC = `${QUOTED_VALUE_SRC}(?:(?=[.!?:)\\]}]*(?:[\\s,;&/]|$))|${ARG_PART_SRC}*(?:${OPEN_QUOTE_SRC})?)|${OPEN_QUOTE_SRC}`;
const TAG_TOKEN_SRC = `(${QUOTED_DEST_SRC}|[^ \\t\\r\\n,;&]+[,;]?)`;
const TAG_JOIN_SRC = "and/or|and|or|&";
const TAG_AND_PUSH_SRC = `tag(?:ging)?\\s+(${TAG_JOIN_SRC})\\s+push(?:ing)?`;
const COMPOUND_TAG_VERB_SRC = `(?:creat(?:e|ing)(?:\\s*,\\s*|\\s+(?:${TAG_JOIN_SRC})\\s+))?tag(?:ging)?\\s+(?:${TAG_JOIN_SRC})\\s+push(?:ing)?`;
const SIMPLE_TAG_VERB_SRC = `(?:create(?:\\s+(?:${TAG_JOIN_SRC})\\s+push)?|creating(?:\\s+(?:${TAG_JOIN_SRC})\\s+pushing)?|push|pushing)`;
const TAG_DIRECTIVE_RE = new RegExp(
	`\\b(?:(${COMPOUND_TAG_VERB_SRC})(?:${TAG_TOKEN_SEP_SRC}${TAG_MOD_SRC}tag${TAG_TOKEN_SEP_SRC}${TAG_TOKEN_SRC}|(?!${TAG_TOKEN_SEP_SRC}(?:${TAG_MOD_SRC})?tags?(?:\\s|$))${TAG_TOKEN_SEP_SRC}${TAG_TOKEN_SRC})|(?:(${SIMPLE_TAG_VERB_SRC})[^\\S\\r\\n]+)?(?:${TAG_MOD_SRC})tag${TAG_TOKEN_SEP_SRC}${TAG_TOKEN_SRC})`,
	"gi",
);
const TAG_NOUN_SRC = `${TAG_MOD_SRC}tags?\\b`;
const TAG_JOIN_RE = new RegExp(`\\s(${TAG_JOIN_SRC})\\s`, "i");
const UNNAMED_TAG_PUSH_RE = new RegExp(
	`\\b(?:(?:create|creating)\\s+(?:${TAG_JOIN_SRC})\\s+)?push(?:ing)?[^\\S\\r\\n]+${TAG_NOUN_SRC}`,
	"gi",
);
// Each marker is a single token outside both the Git ref and deploy target alphabets.
const TAG_ACTION_PLACEHOLDER = "\u0000";
const PULL_ACTION_PLACEHOLDER = "\u0001";
const DEPLOY_TARGET_WORD_SRC = "(?!(?:when|after|if|only|and|or|to)(?![a-z0-9_-]))[a-z0-9_-]+";
const DEPLOY_TARGET_RE = new RegExp(`\\bdeploy(?:ing)?\\s+(?:to\\s+)?(${DEPLOY_TARGET_WORD_SRC})\\b`, "gi");
const ARTICLES = new Set(["the", "a", "an", "this", "that", "new"]);
const DEST_VERBS = new Set(
	"commit committing push pushing tag tagging deploy deploying publish publishing release releasing create creating build building".split(
		" ",
	),
);
const DEST_BOUNDARIES = new Set([
	...TAG_JOIN_SRC.split("|"),
	"/",
	..."nor to onto when after before if only unless until while then but yet please never no not without do don't dont".split(
		" ",
	),
]);
const DEST_STOP_WORDS = new Set([...DEST_BOUNDARIES, ...DEST_VERBS]);
const SHELL_ACTIONS = "run|execute|build|test|compile|script";
const SHELL_ACTION_RE = new RegExp(`\\b(?:${SHELL_ACTIONS})\\b`, "i");
const ACQUIRE_VERBS = "install|download|fetch|curl|wget";
const ACQUIRE_ACTION_RE = new RegExp(`^(?:${ACQUIRE_VERBS}|pull|${PULL_ACTION_PLACEHOLDER})$`);
const PULL_ASSET_SRC = "pull\\s+(?:(?:the|an?)\\s+)?(?:image|binary|archive)";
const NETWORK_ACTION_RE = new RegExp(`\\b(?:download|fetch|curl|wget|${PULL_ASSET_SRC})\\b`, "i");
const DEPENDENCY_SRC = "(?:add\\s+(?:a\\s+)?|set\\s*up\\s+)dependenc(?:y|ies)";
const FULL_AUTH_SRC = "full\\s*authorization";
const AUTHORITY_ITEM_RE = new RegExp(`(?:${DEPENDENCY_SRC}|(?:(?:grant|give)\\s+)?${FULL_AUTH_SRC})\\b`, "iy");
const ACTION_STARTS = new Set([
	...DEST_VERBS,
	TAG_ACTION_PLACEHOLDER,
	PULL_ACTION_PLACEHOLDER,
	...`npm|pip|package|github|branch|${SHELL_ACTIONS}|${ACQUIRE_VERBS}|pull`.split("|"),
]);
const NEXT_DEST_RE = new RegExp(`(\\s+)(${QUOTED_DEST_SRC}|[^\\s,;&()/][^\\s,;&]*)`, "iy");
const startsAction = (word: string) =>
	ACTION_STARTS.has(word) || /^(?:grant|give|full(?:authorization)?|add|set(?:up)?)$/.test(word);
const startsLineAction = (word: string) => word === "git" || startsAction(word.replace(/[.!?:)\]}]+$/, ""));
const DEPLOY_STOP_WORDS = new Set(["when", "after", "if", "only", "and", "or", "to"]);
const COMMIT_OBJECTS = new Set(["changes", "code", "file", "files", "it", "this", "anything"]);
const PUBLISH_OBJECTS = new Set(["package", "it", "this"]);
const DEST_TOKEN_RE = /^[a-z0-9][a-z0-9_/-]*(?:[.:][a-z0-9_/-]+)*$/;
const DEPLOY_TOKEN_RE = /^[a-z0-9_-]+$/;
type NegToken = Readonly<{ start: number; end: number; lower: string }>;
// Keep possible negators visible to matchNegItem. Only the destination reader rejoins ref components.
const NEG_TOK_RE = /don't(?!\w)|\w[\w-]*(?:[.:](?!(?:do\s+not|don'?t|never|no|without)\s)[\w-]+)*|\S/gi;
const tokenizeNegText = (text: string): NegToken[] =>
	Array.from(text.matchAll(NEG_TOK_RE), (m) => ({
		start: m.index,
		end: m.index + m[0].length,
		lower: m[0].toLowerCase(),
	}));
const isDeployTarget = (tok: NegToken) => DEPLOY_TOKEN_RE.test(tok.lower) && !DEPLOY_STOP_WORDS.has(tok.lower);
const continuesDest = (t: readonly NegToken[], i: number): boolean =>
	i + 2 < t.length &&
	/^[/:.]$/.test(t[i + 1]!.lower) &&
	t[i + 1]!.start === t[i]!.end &&
	t[i + 2]!.start === t[i + 1]!.end &&
	DEST_TOKEN_RE.test(t[i + 2]!.lower);
const isAndOrAt = (t: readonly NegToken[], i: number): boolean =>
	t[i]!.lower === "and" && t[i + 1]?.lower === "/" && continuesDest(t, i) && t[i + 2]!.lower === "or";
function readDestEnd(tokens: readonly NegToken[], idx: number): number {
	if (idx >= tokens.length || !DEST_TOKEN_RE.test(tokens[idx]!.lower)) return -1;
	let end = idx + 1;
	while (continuesDest(tokens, end - 1)) end += 2;
	return (end === idx + 1 && DEST_STOP_WORDS.has(tokens[idx]!.lower)) || (end === idx + 3 && isAndOrAt(tokens, idx))
		? -1
		: end;
}
function readOptArticleDestEnd(tokens: readonly NegToken[], idx: number): number {
	if (idx < tokens.length && ARTICLES.has(tokens[idx]!.lower) && !continuesDest(tokens, idx)) {
		const next = readDestEnd(tokens, idx + 1);
		if (next > 0) return next;
	}
	return readDestEnd(tokens, idx);
}
function readToDest(tokens: readonly NegToken[], i: number): number {
	if (tokens[i]?.lower !== "to" && tokens[i]?.lower !== "onto") return i;
	const end = readOptArticleDestEnd(tokens, i + 1);
	return end < 0 ? i : Math.max(end, readDestEnd(tokens, end));
}
function matchOptArticleBefore(tokens: readonly NegToken[], j: number, pred: (tok: NegToken) => boolean): number {
	const word = tokens[j];
	if (!word) return -1;
	const next = tokens[j + 1];
	if (ARTICLES.has(word.lower) && next && pred(next)) return j + 1;
	return pred(word) ? j : -1;
}
const DQ_FALLBACK_SRC = /"(?:(?:\\[^\r\n]|[^"\\\r\n])*"|[^"\r\n]*\\"(?=[\s;&|]|$))/.source;
const SHELL_QUOTE_SRC = `(?:${DQ_FALLBACK_SRC}|'[^'\\r\\n]*'|\`[^\`\\r\\n]*\`)`;
const ESC_BS_SRC = '\\\\(?:[\\\\"]|(?![\\\\"]))';
const COMMAND_ARG_RE = new RegExp(
	`([\\s,;&]+)(don't\\b|(?:${SHELL_QUOTE_SRC}|${ESC_BS_SRC}|[^\\s,;&"'\`\\\\]|,(?=[<>=!~])|&(?=[\\w.-]+=))+(?:${OPEN_QUOTE_SRC})?|${OPEN_QUOTE_SRC})`,
	"iy",
);
// Prefer Windows separators for git.exe and Windows paths. Else a backslash can escape a space.
const WIN_Q_ROOT = "(?:[\\w.-]+=)?(?:[a-z]:[\\\\/]|\\\\\\\\|\\.{1,2}\\\\)";
const WINDOWS_PATH_SRC = `(?:[\\w.-]+=)?["'\`]${WIN_Q_ROOT}|(?:[\\w.-]+=)?(?:[a-z]:[\\\\/]|\\\\\\\\|[\\w.-]*\\\\(?=[\\w.]))`;
const WINDOWS_VALUE_SRC = `(?:"${WIN_Q_ROOT}[^"\\r\\n]*"|"(?!${WIN_Q_ROOT})${DQ_FALLBACK_SRC.slice(1)}|'[^'\\r\\n]*'|\`[^\`\\r\\n]*\`|${ESC_BS_SRC}|[^\\s;&|"'\`\\\\])+`;
const SHELL_VALUE_SRC = `(?:\\\\[^\\r\\n]|${SHELL_QUOTE_SRC}|[^\\s;&|"'\\\\\`])+`;
const GIT_VALUE_SRC = `(?:(?=${WINDOWS_PATH_SRC})${WINDOWS_VALUE_SRC}|(?!${WINDOWS_PATH_SRC})${SHELL_VALUE_SRC})`;
const GIT_LONG_VAL_OPT = "(?:git-dir|work-tree|namespace|exec-path|super-prefix|config-env|attr-source)";
const GIT_VERBS = ["push", "commit", "branch"];
const GIT_VERB_SRC = `pull|${GIT_VERBS.join("|")}`;
const DIRECT_PUSH_TAG_RE = new RegExp(`^[ \\t]+${TAG_NOUN_SRC}(?=$|[\\s,;&)\\]}]|\\.(?=[\\s,;&)\\]}]|$))`, "i");
function gitPrefix(executable: string, value: string): string {
	const qCmd = (q: '"' | "'") =>
		`${q === "'" ? "(?<!\\w)" : ""}${q}(?:[^${q}\\s,;&|\\\\/]*[\\\\/](?:[^${q}\\r\\n,;&|]*[\\\\/])?)?${executable}${q}`;
	const command = `(?:\\b${executable}|${qCmd('"')}|${qCmd("'")})`;
	// A later quoted option or ref must not turn a path's final backslash into an escaped quote.
	const path = `(?:core\\.worktree=)?"(?:core\\.worktree=(?!/)|(?![\\w.-]+=|/))[^"\\r\\n]*\\\\"(?=[ \\t]+(?:-c|-(?!c)[a-z](?=[ \\t]|$)|--[\\w-]+|(?:${GIT_VERB_SRC})(?![\\w-])))`;
	value = `(?:${path}|${value})`;
	const option = `(?:-c[ \\t]*${value}|-(?!c)[a-z]|--${GIT_LONG_VAL_OPT}(?:=|[ \\t]+)${value}|--(?!${GIT_LONG_VAL_OPT}(?:[= \\t]|$))[\\w-]+(?:=${value})?)`;
	return `${command}(?:[ \\t]+${option})*`;
}
const GIT_COMMAND_RE = new RegExp(
	`(?:${gitPrefix("git\\.exe", WINDOWS_VALUE_SRC)}|${gitPrefix("git", GIT_VALUE_SRC)})(?:[ \\t]+(${GIT_VERB_SRC})(?![\\w-]))?|\\b(pull)(?=[ \\t]+(?:--?[\\w-]+|[\\w.-]+/|(?:origin|upstream)\\b))`,
	"gi",
);
function commandArgsEnd(text: string, end: number, singleLine = false): number {
	const depth = [0, 0, 0];
	for (COMMAND_ARG_RE.lastIndex = end; ; COMMAND_ARG_RE.lastIndex = end) {
		const m = COMMAND_ARG_RE.exec(text);
		if (!m) return end;
		const [gap, raw] = [m[1]!, m[2]!];
		const arg = raw.toLowerCase();
		if (/[\r\n]/.test(gap) && (singleLine || (!depth.some(Boolean) && startsLineAction(arg)))) return end;
		if (!depth.some(Boolean) && (/[,;&]/.test(gap) || (DEST_BOUNDARIES.has(arg) && !/^(?:on)?to$/.test(arg))))
			return end;
		if (singleLine && /^[[({]/.test(arg)) return end;
		end = COMMAND_ARG_RE.lastIndex;
		let [q, openAt] = ["", -1];
		for (let k = 0; k < raw.length; k++) {
			const c = raw[k]!;
			if (c === "\\" && (q === '"' || (!q && (raw[k + 1] === '"' || raw[k + 1] === "\\")))) k++;
			else if (q) q = c === q ? "" : q;
			else if (`"'\``.includes(c)) q = c;
			else if ("([{".includes(c)) {
				const pos = end - raw.length + k;
				if (/^\s*(?:do|don'?t|never|no|without)\s/i.test(text.slice(pos + 1))) return pos;
				if (!depth.some(Boolean)) openAt = pos;
				depth["([{".indexOf(c)]!++;
			} else if (")]}".includes(c) && --depth[")]}".indexOf(c)]! < 0) return end - raw.length + k;
		}
		if (singleLine && depth.some(Boolean)) return openAt;
		// Keep an attached refusal visible without exposing the preceding ref as a grant.
		const cut = singleLine && !q ? attachedRefusalLen(text, arg, end) : 0;
		if (cut) return end - cut;
		if (!q && !depth.some(Boolean) && /[.!?]$/.test(arg) && !/^\.{1,2}$/.test(arg)) return end - 1;
	}
}
function attachedRefusalLen(text: string, arg: string, end: number): number {
	const m = /[.:/](do|don'?t|never|no|without)$/.exec(arg);
	const after = m ? text.slice(end) : "";
	if (!m || !/^\s+\S/.test(after) || (m[1] === "do" && !/^\s+not\s/i.test(after))) return 0;
	const win = text.slice(end - m[0].length + 1, end - m[0].length + 97);
	const toks = tokenizeNegText(win);
	const itemEnd = matchNegItem(win, toks, m[1] === "do" ? 2 : 1);
	if (itemEnd < 0) return 0;
	const t = toks[itemEnd];
	const bad = t?.lower === "/" && t.start === toks[itemEnd - 1]!.end && matchNegItem(win, toks, itemEnd + 1) < 0;
	return bad ? 0 : m[0].length;
}
const PUSH_ARG_RE = new RegExp(`${SHELL_QUOTE_SRC}|[^\\s]+`, "g");
const TAG_REFSPEC_RE = /^(?:[^:]*:)?\+?refs\/tags\/[^:]*$/i;
function isTagOnlyPushArgs(rawArgs: string): boolean {
	const pos: string[] = [];
	let [hasTag, hasRemote, skip, dash] = [false, false, false, false];
	for (const [raw] of rawArgs.matchAll(PUSH_ARG_RE)) {
		if (skip) skip = false;
		else if (!dash && raw === "--") dash = true;
		else if (!dash && raw.startsWith("-")) {
			hasTag ||= /^--tags$/i.test(raw);
			hasRemote ||= /^--repo(?:=|$)/i.test(raw);
			skip = /^(?:-o|--(?:push-option|repo|receive-pack|exec|signed|force-with-lease))$/i.test(raw);
		} else pos.push(/^["'`].*["'`]$/.test(raw) && raw[0] === raw.at(-1) ? raw.slice(1, -1) : raw);
	}
	let i = !hasRemote && pos.length > 0 && pos[0]!.toLowerCase() !== "tag" && !TAG_REFSPEC_RE.test(pos[0]!) ? 1 : 0;
	for (; i < pos.length; i++) {
		if (pos[i]!.toLowerCase() === "tag" && i + 1 < pos.length) [hasTag, i] = [true, i + 1];
		else if (TAG_REFSPEC_RE.test(pos[i]!)) hasTag = true;
		else return false;
	}
	return hasTag;
}
const isActionSeg = (s: string) => startsAction(s.toLowerCase()) || /^(?:tags|branches|branching)$/i.test(s);
function isGitPathPrefix(p: string): boolean {
	if (/^(?:[a-z]:|\.{1,2}|~)[\\/]|^\\\\|^\/[^/]+\//i.test(p)) return true;
	return p.length > 1 && !p.startsWith("/") && !p.includes(":");
}
function normalizeGitCommands(text: string): string {
	let [out, cur] = ["", 0];
	for (const m of text.matchAll(GIT_COMMAND_RE)) {
		if (m.index < cur || !(m[1] || m[2])) continue;
		// Keep a single list item so neither Git options nor refspecs can be interpreted as actions.
		let start = m.index;
		if (m[1] && !/["']/.test(m[0][0]!) && /[\\/]/.test(text[start - 1] ?? "")) {
			while (start > cur && !/[\s,;&|"'`()[\]{}]/.test(text[start - 1]!)) start--;
			// A slash immediately after the preceding verb is a join, not an absolute path.
			if (start === cur && cur && text[start] === "/") start++;
			for (const part of text.slice(start, m.index).split("/")) {
				if (!isActionSeg(part)) break;
				start += part.length + 1;
			}
			if (!isGitPathPrefix(text.slice(start, m.index))) start = m.index;
		}
		const verb = (m[1] ?? m[2])!.toLowerCase();
		const end = m.index + m[0].length;
		out += text.slice(cur, start) + (verb === "pull" ? PULL_ACTION_PLACEHOLDER : `git ${verb}`);
		cur = verb === "push" && DIRECT_PUSH_TAG_RE.test(text.slice(end)) ? end : commandArgsEnd(text, end, true);
		// A remote-qualified tag refspec alone grants neither branch push nor local tag creation.
		if (verb === "push" && isTagOnlyPushArgs(text.slice(end, cur))) out += " tags";
		if (/^[[({]/.test(text[cur] ?? "")) out += " ";
	}
	return out + text.slice(cur);
}
function matchNegItem(text: string, tokens: readonly NegToken[], i: number): number {
	const len = tokens.length;
	if (i >= len) return -1;
	const first = tokens[i]!.lower;
	if (first === TAG_ACTION_PLACEHOLDER) return readToDest(tokens, i + 1);
	const git = first === "git" && i + 1 < len && tokens[i + 1]!.lower !== "git";
	if (git && !GIT_VERBS.includes(tokens[i + 1]!.lower)) return matchNegItem(text, tokens, i + 1);
	const isCreate = first === "create" || first === "creating";
	const isPush = first === "push" || first === "pushing";
	let k = isCreate || isPush ? i + 1 : i;
	if (k < len && ARTICLES.has(tokens[k]!.lower)) k++;
	if (tokens[k]?.lower === "git") k++;
	if (k < len && /^tags?$/.test(tokens[k]!.lower) && (!isPush || !continuesDest(tokens, k)))
		return readToDest(tokens, k + 1);
	if (isPush) {
		const toEnd = readToDest(tokens, i + 1);
		if (toEnd > i + 1) return toEnd;
		const destEnd = readOptArticleDestEnd(tokens, i + 1);
		if (destEnd < 0) return i + 1;
		return Math.max(destEnd, readToDest(tokens, destEnd), readDestEnd(tokens, destEnd));
	}
	if (first === "commit" || first === "committing") {
		const objIdx = matchOptArticleBefore(tokens, i + 1, (t) => COMMIT_OBJECTS.has(t.lower));
		return readToDest(tokens, objIdx >= 0 ? objIdx + 1 : i + 1);
	}
	if (first === "deploy" || first === "deploying") {
		const n = i + 1;
		if (n < len) {
			if (tokens[n]!.lower === "to") return n + 1 < len && isDeployTarget(tokens[n + 1]!) ? n + 2 : n;
			if (isDeployTarget(tokens[n]!)) return n + 1;
		}
		return n;
	}
	const pk = git || (/^(?:npm|package|pip)$/.test(first) && i + 1 < len) ? i + 1 : i;
	const verb = tokens[pk]!.lower;
	if (verb === "publish" || verb === "publishing") {
		const objIdx = matchOptArticleBefore(tokens, pk + 1, (t) => PUBLISH_OBJECTS.has(t.lower));
		return readToDest(tokens, objIdx >= 0 ? objIdx + 1 : pk + 1);
	}
	AUTHORITY_ITEM_RE.lastIndex = tokens[i]!.start;
	const phraseEnd = AUTHORITY_ITEM_RE.test(text) ? AUTHORITY_ITEM_RE.lastIndex : 0;
	const command = git || SHELL_ACTION_RE.test(verb) || ACQUIRE_ACTION_RE.test(verb);
	if (command || phraseEnd || (first === "npm" && verb === "i")) {
		const end = commandArgsEnd(text, phraseEnd || tokens[pk]!.end);
		let next = pk + 1;
		while (next < len && tokens[next]!.start < end) next++;
		return next;
	}
	let rk = isCreate ? i + 1 : i;
	if (rk < len && ARTICLES.has(tokens[rk]!.lower)) rk++;
	const bk = rk;
	if (tokens[rk]?.lower === "github") rk++;
	if (tokens[rk]?.lower === "release" || tokens[rk]?.lower === "releasing") return rk + 1;
	if (bk < len && /^branch(?:es|ing)?$/.test(tokens[bk]!.lower)) return bk + 1;
	return ACTION_STARTS.has(first) ? i + 1 : -1;
}
function collectNegatedSpans(text: string): { bodyStart: number; end: number; body: string }[] {
	const tokens = tokenizeNegText(text);
	const spans: { bodyStart: number; end: number; body: string }[] = [];
	const deadCommas = new Set<number>();
	const len = tokens.length;
	for (let i = 0; i < len; ) {
		const w = tokens[i]!.lower;
		const itemStart =
			w === "do" && tokens[i + 1]?.lower === "not"
				? i + 2
				: w === "don't" || w === "dont" || w === "never" || w === "no" || w === "without"
					? i + 1
					: -1;
		const item1End = itemStart >= 0 ? matchNegItem(text, tokens, itemStart) : -1;
		if (item1End < 0) {
			i++;
			continue;
		}
		const bodyStart = tokens[itemStart]!.start;
		let confirmedEnd = tokens[item1End - 1]!.end;
		let [cursor, confirmedCursor] = [item1End, item1End];
		const pendingCommas: number[] = [];
		while (cursor < len) {
			const sep = tokens[cursor]!.lower;
			const c = sep === "," || sep === ";" ? cursor + 1 : cursor;
			if (c >= len) break;
			const nextLow = tokens[c]!.lower;
			const joined = nextLow === "and" || nextLow === "or" || nextLow === "&" || nextLow === "/";
			if (!joined && (sep !== "," || deadCommas.has(cursor))) break;
			const nextIdx = !joined ? c : isAndOrAt(tokens, c) ? c + 3 : c + 1;
			const nextEnd = matchNegItem(text, tokens, nextIdx);
			if (nextEnd < 0) break;
			if (joined) {
				[confirmedEnd, confirmedCursor] = [tokens[nextEnd - 1]!.end, nextEnd];
				pendingCommas.length = 0;
			} else pendingCommas.push(cursor);
			cursor = nextEnd;
		}
		for (const idx of pendingCommas) deadCommas.add(idx);
		spans.push({ bodyStart, end: confirmedEnd, body: text.slice(bodyStart, confirmedEnd) });
		// A second destination can consume the verb in "origin:never run tests". Revisit its prefix.
		let last = confirmedCursor - 1;
		while (last >= itemStart + 2 && continuesDest(tokens, last - 2)) last -= 2;
		i = Math.max(itemStart, last - 1);
	}
	return spans;
}
function denyInSpans(spans: readonly { body: string }[], verbPattern: string): boolean {
	const re = new RegExp(`\\b${verbPattern}\\b`, "i");
	return spans.some((s) => re.test(s.body));
}
function normalizePromptTagToken(
	rawToken: string,
	hasOpenParen: boolean,
): { readonly token: string; readonly quoted: boolean; readonly invalid: boolean; readonly trailingLength: number } {
	const isQuote = (c: string | undefined) => c === '"' || c === "'" || c === "`";
	let token = rawToken;
	let trailingLength = 0;
	if (
		/[;,]$/.test(token) ||
		(token.endsWith(".") && !token.endsWith("..")) ||
		(token.endsWith(")") && !token.includes("(") && hasOpenParen)
	) {
		token = token.slice(0, -1);
		trailingLength = 1;
	}
	const f = token[0];
	const l = token[token.length - 1];
	if (token.length >= 2 && isQuote(f) && l === f && token.indexOf(f, 1) === token.length - 1) {
		const unwrapped = token.slice(1, -1);
		return { token: unwrapped, quoted: true, invalid: unwrapped.length === 0, trailingLength };
	}
	if (isQuote(f) || isQuote(l)) return { token, quoted: false, invalid: true, trailingLength };
	return { token, quoted: false, invalid: token.length === 0 || !isValidTagName(token), trailingLength };
}
/**
 * Compiles trusted natural language instructions and initial policy into an immutable ExecutionCharter.
 * Strictly ignores untrusted content (worker outputs, repository text, web content) from expanding authority.
 */
export function compileExecutionCharter(input: CompileExecutionCharterInput): ExecutionCharter {
	const rawPrompt = normalizeGitCommands(input.prompt ?? "");

	// Pass 1: collect non-stopword tag directive spans without swallowing trailing punctuation or negation prefixes.
	const directives: {
		verb: string;
		parsed: ReturnType<typeof normalizePromptTagToken>;
		start: number;
		end: number;
	}[] = [];
	const distinctTagTokens = new Set<string>();
	const promptPushTagTokens = new Set<string>();
	let [hasPromptTagDirective, anyTagInvalid, denyTagCreate, denyTagPush] = [false, false, false, false];
	let [parenDepth, parenCursor, cursor] = [0, 0, 0];
	let negScopePrompt = "";
	TAG_DIRECTIVE_RE.lastIndex = 0;
	for (let match = TAG_DIRECTIVE_RE.exec(rawPrompt); match !== null; match = TAG_DIRECTIVE_RE.exec(rawPrompt)) {
		const verb = (match[1] ?? match[4] ?? "").toLowerCase();
		const rawToken = (match[2] ?? match[3] ?? match[5])!;
		for (; parenCursor < match.index; parenCursor++) {
			if (rawPrompt[parenCursor] === "(") parenDepth++;
			else if (rawPrompt[parenCursor] === ")" && parenDepth > 0) parenDepth--;
		}
		const parsed = normalizePromptTagToken(rawToken, parenDepth > 0);
		const bare = parsed.quoted ? "" : parsed.token.toLowerCase();
		const nounless = Boolean(match[3]);
		if (DEST_BOUNDARIES.has(bare) || (!nounless && ARTICLES.has(bare))) continue;
		let end = TAG_DIRECTIVE_RE.lastIndex - parsed.trailingLength;
		let nextAction = false;
		let ambiguous =
			rawToken.includes(PULL_ACTION_PLACEHOLDER) || DEST_VERBS.has(bare) || (nounless && /\bor\b/.test(verb));
		if (nounless && (ARTICLES.has(bare) || /\S\s+\S/.test(bare))) ambiguous = true;
		const barePull = !parsed.quoted && parsed.token === PULL_ACTION_PLACEHOLDER;
		if (nounless && !parsed.trailingLength && !barePull) {
			NEXT_DEST_RE.lastIndex = end;
			const next = NEXT_DEST_RE.exec(rawPrompt);
			if (next) {
				const ref = normalizePromptTagToken(next[2]!, parenDepth > 0);
				const low = ref.token.toLowerCase();
				nextAction = !ref.quoted && /[\r\n]/.test(next[1]!) && startsLineAction(low);
				if (!nextAction && (ref.quoted || !DEST_BOUNDARIES.has(low))) {
					ambiguous = true;
					end = NEXT_DEST_RE.lastIndex - ref.trailingLength;
				}
			}
		}
		if (ambiguous) {
			negScopePrompt += rawPrompt.slice(cursor, TAG_DIRECTIVE_RE.lastIndex - rawToken.length);
			if (barePull) negScopePrompt += ` and ${PULL_ACTION_PLACEHOLDER}`;
		} else {
			const conj = TAG_JOIN_RE.exec(verb)?.[1];
			negScopePrompt += rawPrompt.slice(cursor, match.index);
			const start = negScopePrompt.length;
			if (conj) negScopePrompt += `${TAG_ACTION_PLACEHOLDER} ${conj} `;
			negScopePrompt += TAG_ACTION_PLACEHOLDER;
			directives.push({ verb, parsed, start, end: negScopePrompt.length });
		}
		// A new action line continues a negated list without becoming a second destination.
		if (nextAction) negScopePrompt += " and ";
		TAG_DIRECTIVE_RE.lastIndex = cursor = end;
	}
	negScopePrompt += rawPrompt.slice(cursor);

	// Pass 2: compute maximal negated-list spans on the original-length text (avoiding length-changing lowercasing).
	const negSpans = collectNegatedSpans(negScopePrompt);
	let tagSpanIdx = 0;
	for (const d of directives) {
		while (tagSpanIdx < negSpans.length && negSpans[tagSpanIdx]!.end < d.end) tagSpanIdx++;
		const span = negSpans[tagSpanIdx];
		const isPush = d.verb.includes("push");
		if (span && d.start >= span.bodyStart && d.end <= span.end) {
			if (isPush) denyTagPush = true;
			if (!d.verb || d.verb.includes("creat") || d.verb.includes("tag")) denyTagCreate = true;
			continue;
		}
		if (/\bor\b/i.test(d.verb)) continue;
		hasPromptTagDirective = true;
		if (isPush) promptPushTagTokens.add(d.parsed.token);
		if (d.parsed.invalid) anyTagInvalid = true;
		distinctTagTokens.add(d.parsed.token);
	}
	const branchPushPrompt = negScopePrompt
		.replace(UNNAMED_TAG_PUSH_RE, TAG_ACTION_PLACEHOLDER)
		.replace(new RegExp(`\\b${TAG_AND_PUSH_SRC}\\b`, "gi"), `${TAG_ACTION_PLACEHOLDER} $1 ${TAG_ACTION_PLACEHOLDER}`);
	const branchNegSpans = collectNegatedSpans(branchPushPrompt);

	// Check explicit denials on maximal negated spans; strip unnamed tag pushes before testing tag creation.
	const denyCommit = denyInSpans(negSpans, "commit(?:ting)?");
	const denyPublish = denyInSpans(negSpans, "publish(?:ing)?");
	const denyGithubRelease = denyInSpans(negSpans, "(?:github\\s+)?releas(?:e|ing)");
	const denyCreateBranch = denyInSpans(negSpans, "branch(?:es|ing)?");
	const tagCreateRe = new RegExp(`\\b(?:(?:create|creating)\\s+)?${TAG_NOUN_SRC}`, "i");
	denyTagCreate ||=
		denyInSpans(negSpans, `(?:create|creating)\\s+(?:${TAG_JOIN_SRC})\\s+push(?:ing)?\\s+${TAG_NOUN_SRC}`) ||
		negSpans.some((s) => tagCreateRe.test(s.body.replace(UNNAMED_TAG_PUSH_RE, TAG_ACTION_PLACEHOLDER)));
	denyTagPush ||= denyInSpans(negSpans, `push(?:ing)?\\s+${TAG_NOUN_SRC}`) || denyInSpans(negSpans, TAG_AND_PUSH_SRC);
	// A tag/v1 destination can deny a branch push even though an ambiguous tag push cannot grant one.
	const denyPush =
		denyInSpans(branchNegSpans, "push(?:ing)?") ||
		denyInSpans(negSpans, `push(?:ing)?\\s+${TAG_NOUN_SRC}/[a-z0-9][\\w-]*`) ||
		denyInSpans(negSpans, TAG_AND_PUSH_SRC);

	// Check authorizations. Work verbs do not grant commit: fix, implement, repair, refactor, build.
	const grantPush = !denyPush && (/\bpush\b/i.test(branchPushPrompt) || Boolean(input.initialGrants?.git?.push));
	const grantCommit = !denyCommit && (/\bcommit\b/i.test(negScopePrompt) || Boolean(input.initialGrants?.git?.commit));
	const grantPublish =
		!denyPublish && (/\bpublish\b/i.test(negScopePrompt) || Boolean(input.initialGrants?.release?.package_publish));
	const grantGithubRelease =
		!denyGithubRelease &&
		(/\b(github\s+release|create\s+release|tag\s+and\s+release)\b/i.test(negScopePrompt) ||
			Boolean(input.initialGrants?.release?.github_release));
	const structuredTagName = input.initialGrants?.git?.tag_name;
	const structuredTagPush = input.initialGrants?.git?.tag_push;
	let tagConflict = false;
	let explicitTagName: string | undefined;
	if (structuredTagName !== undefined) {
		if (structuredTagName.length === 0) {
			explicitTagName = undefined;
		} else if (
			hasPromptTagDirective &&
			(anyTagInvalid || distinctTagTokens.size !== 1 || !distinctTagTokens.has(structuredTagName))
		) {
			tagConflict = true;
			explicitTagName = anyTagInvalid ? "~invalid" : undefined;
		} else {
			explicitTagName = structuredTagName;
		}
	} else if (hasPromptTagDirective) {
		if (anyTagInvalid) explicitTagName = "~invalid";
		else if (distinctTagTokens.size === 1) explicitTagName = distinctTagTokens.values().next().value;
	}
	const promptPushesResolvedTag =
		!anyTagInvalid &&
		explicitTagName !== undefined &&
		distinctTagTokens.size === 1 &&
		promptPushTagTokens.size === 1 &&
		promptPushTagTokens.has(explicitTagName);
	const grantTagPush =
		!denyPush &&
		!denyTagPush &&
		!denyTagCreate &&
		!tagConflict &&
		(structuredTagPush === false ? false : structuredTagPush === true || promptPushesResolvedTag);
	const grantCreateTag =
		!denyTagCreate &&
		(Boolean(explicitTagName) ||
			tagConflict ||
			(structuredTagName === undefined && hasPromptTagDirective) ||
			Boolean(input.initialGrants?.git?.create_tag));
	const grantCreateBranch =
		!denyCreateBranch && (/\bbranch\b/i.test(negScopePrompt) || Boolean(input.initialGrants?.git?.create_branch));
	const grantForcePush = Boolean(input.initialGrants?.git?.force_push); // force push is never granted from bare prompt text

	// External acquisition: granted only by trusted start text or an explicit initial grant.
	const denyAcquisition =
		denyInSpans(negSpans, `(?:${ACQUIRE_VERBS}|${PULL_ASSET_SRC}|npm\\s+i|${DEPENDENCY_SRC})`) ||
		/\b(?:do\s+not|don'?t|never|no)\s+(?:install|download|fetch)/i.test(rawPrompt);
	const grantFullAuthorization =
		!denyInSpans(negSpans, FULL_AUTH_SRC) &&
		!/\b(?:do\s+not|don'?t|never|no|not|without)\s+full\s*authorization\b/i.test(rawPrompt) &&
		/\bfull\s*authorization\b/i.test(negScopePrompt);
	const grantPackageInstalls =
		!denyAcquisition &&
		(grantFullAuthorization ||
			new RegExp(`\\b(?:install|npm\\s+i|${DEPENDENCY_SRC})\\b`, "i").test(negScopePrompt) ||
			Boolean(input.initialGrants?.acquisition?.package_installs));
	const grantNetworkDownloads =
		!denyAcquisition &&
		(grantFullAuthorization ||
			NETWORK_ACTION_RE.test(negScopePrompt) ||
			grantPackageInstalls ||
			Boolean(input.initialGrants?.acquisition?.network_downloads));
	const grantShellExecution =
		!negSpans.some((s) => SHELL_ACTION_RE.test(s.body)) &&
		(grantFullAuthorization ||
			SHELL_ACTION_RE.test(negScopePrompt) ||
			Boolean(input.initialGrants?.acquisition?.shell_execution));

	// Detect deploy targets and remove any explicitly negated targets.
	const deployTargets = new Set<string>(input.initialGrants?.release?.deploy_targets ?? []);
	const deniedDeployTargets = new Set<string>();
	const denyAllDeploy = negSpans.some((s) => /\bdeploy(?:ing)?\b/i.test(s.body.replace(DEPLOY_TARGET_RE, "")));
	let deploySpanIdx = 0;
	DEPLOY_TARGET_RE.lastIndex = 0;
	for (let m = DEPLOY_TARGET_RE.exec(negScopePrompt); m !== null; m = DEPLOY_TARGET_RE.exec(negScopePrompt)) {
		const target = m[1]!.toLowerCase();
		const mEnd = m.index + m[0].length;
		while (deploySpanIdx < negSpans.length && negSpans[deploySpanIdx]!.end < mEnd) deploySpanIdx++;
		const span = negSpans[deploySpanIdx];
		if (span !== undefined && m.index >= span.bodyStart && mEnd <= span.end) {
			deniedDeployTargets.add(target);
		} else {
			deployTargets.add(target);
		}
	}
	if (denyAllDeploy) {
		deployTargets.clear();
	} else {
		for (const existing of [...deployTargets]) {
			if (deniedDeployTargets.has(existing.toLowerCase())) deployTargets.delete(existing);
		}
	}
	const delivery = getL2bRuntimePort().compileDeliveryIntent({
		grantCommit,
		grantPush,
		grantTag: grantCreateTag,
		grantPublish,
		grantGithubRelease,
		deployTargets: Array.from(deployTargets),
		git: {
			...input.initialGrants?.git,
			tag_name: explicitTagName,
			tag_push: grantTagPush,
		},
		release: input.initialGrants?.release,
		admission: input.admission,
	});
	return {
		schema_version: "1.0",
		objective_id: input.objectiveId,
		interaction_mode: "start_only",
		source_message_ids: input.sourceMessageIds ? [...input.sourceMessageIds] : undefined,
		repository_scopes: input.repositoryScopes ? [...input.repositoryScopes] : undefined,
		git: {
			commit: grantCommit,
			push: grantPush,
			force_push: grantForcePush,
			create_branch: grantCreateBranch,
			create_tag: grantCreateTag,
		},
		release: {
			package_publish: grantPublish,
			github_release: grantGithubRelease,
			deploy_targets: Array.from(deployTargets),
		},
		acquisition: {
			shell_execution: grantShellExecution,
			network_downloads: grantNetworkDownloads,
			package_installs: grantPackageInstalls,
		},
		delivery,
		secret_scopes: input.secretScopes ? [...input.secretScopes] : undefined,
		max_cost_usd: input.maxCostUsd ?? null,
		notification: input.notification ?? "terminal_only",
	};
}
const acquisitionDenials = {
	package_installs: "Package installs are not authorized in the execution charter",
	network_downloads: "Network downloads are not authorized in the execution charter",
	shell_execution: "External shell execution is not authorized in the execution charter",
};
const deny = (reason: string, missingAuthority: string) => ({ outcome: "deny" as const, reason, missingAuthority });
function missingAcquisition(key: keyof ExecutionCharterAcquisitionPolicy): AuthorityDecision {
	return deny(acquisitionDenials[key], `acquisition:${key}`);
}
function acquisitionDecision(
	charter: ExecutionCharterAcquisitionPolicy,
	effective: ExecutionCharterAcquisitionPolicy,
	key: keyof ExecutionCharterAcquisitionPolicy,
	networkRequested = false,
): AuthorityDecision {
	if (!effective[key]) return missingAcquisition(key);
	if (networkRequested && !effective.network_downloads) return missingAcquisition("network_downloads");
	return {
		outcome: "allow",
		grantRef: `${charter[key] && (!networkRequested || charter.network_downloads) ? "charter" : "grant"}:acquisition.${key}`,
	};
}
function gitDecision(git: ExecutionCharterGitPolicy, key: keyof ExecutionCharterGitPolicy): AuthorityDecision {
	if (git[key]) return { outcome: "allow", grantRef: `charter:git.${key}` };
	return deny(
		`Git ${key === "force_push" ? "force push" : key} is not authorized in the execution charter`,
		`git:${key}`,
	);
}
/**
 * Mechanically evaluates an action against the compiled ExecutionCharter (and optional live owner
 * grants recorded mid-session). Returns allow or deny. Never returns an interactive approval prompt.
 */
export function evaluateCharterAuthority(
	charter: ExecutionCharter,
	action: ProposedAction,
	grantedAuthority?: CharterAcquisitionGrant,
): AuthorityDecision {
	// Destructive check
	if (action.destructiveRequested || action.kind === "destructive" || action.kind.startsWith("destructive:")) {
		return deny("Destructive actions are not authorized in the execution charter", "system:destructive");
	}

	// Force-push check, deliberately ABOVE the plain push check: a force push rewrites published
	// history, so a `git.push` grant never authorizes it and an ungranted force push is denied even
	// when pushing is allowed.
	if (action.forcePushRequested || action.kind === "force_push" || action.kind === "git_force_push") {
		return gitDecision(charter.git, "force_push");
	}

	if (action.pushRequested || /^(?:git_)?push$/.test(action.kind)) return gitDecision(charter.git, "push");
	if (action.kind === "commit" || action.kind === "git_commit") return gitDecision(charter.git, "commit");
	if (action.kind === "create_tag" || action.kind === "git_tag") return gitDecision(charter.git, "create_tag");
	if (action.kind === "create_branch" || action.kind === "git_branch")
		return gitDecision(charter.git, "create_branch");

	// Package publish check
	if (action.publishRequested || action.kind === "publish" || action.kind === "package_publish") {
		if (!charter.release.package_publish)
			return deny("Package publish is not authorized in the execution charter", "release:package_publish");
		return { outcome: "allow", grantRef: "charter:release.package_publish" };
	}

	// Deploy check (PH-103: exact deploy target)
	if (action.deployRequested || action.kind === "deploy" || action.kind.startsWith("deploy")) {
		if (charter.release.deploy_targets.length === 0)
			return deny("Deployment is not authorized in the execution charter (no deploy targets)", "release:deploy");
		if (action.deployTarget && !charter.release.deploy_targets.includes(action.deployTarget)) {
			return deny(
				`Deployment target '${action.deployTarget}' is not authorized in the execution charter`,
				`release:deploy:${action.deployTarget}`,
			);
		}
		return { outcome: "allow", grantRef: "charter:release.deploy" };
	}

	// Cost budget check
	if (action.costIncurred && charter.max_cost_usd != null && action.costIncurred > charter.max_cost_usd) {
		return deny(
			`Action cost ($${action.costIncurred}) exceeds charter max cost ($${charter.max_cost_usd})`,
			"budget:cost_ceiling",
		);
	}

	// External acquisition check: combine compiled charter grants with live mid-session owner grants
	// so explicit mid-session authorization (e.g., package.install) is not blocked by stale start_only state.
	const acquisition = resolveCharterAcquisitionPolicy(charter, grantedAuthority);
	const acq = (k: keyof ExecutionCharterAcquisitionPolicy, net = false) =>
		acquisitionDecision(charter.acquisition, acquisition, k, net);
	if (/^(?:external[_:])?package_install$/.test(action.kind)) return acq("package_installs", action.networkRequested);
	if (/^(?:external[_:])?network_download$/.test(action.kind)) return acq("network_downloads");
	if (action.kind === "external_acquisition" || action.kind === "external:acquisition") {
		if (!acquisition.package_installs) return missingAcquisition("package_installs");
		if (!acquisition.network_downloads) return missingAcquisition("network_downloads");
		return {
			outcome: "allow",
			grantRef:
				charter.acquisition.package_installs && charter.acquisition.network_downloads
					? "charter:acquisition"
					: "grant:acquisition",
		};
	}
	if (/^(?:external[_:])?shell_execution$/.test(action.kind)) return acq("shell_execution", action.networkRequested);

	// PH-104: Closed-world impact: unknown git/release/external/destructive action classes default DENY
	if (/^(?:git|release|external|destructive|publish|deploy)/.test(action.kind)) {
		return deny(
			`Action kind '${action.kind}' is an unauthorized high-impact git/release/external/destructive action`,
			`action:${action.kind}`,
		);
	}

	if (action.networkRequested) return acquisitionDecision(charter.acquisition, acquisition, "network_downloads");
	// Default permit for standard internal autonomous operations
	return { outcome: "allow", grantRef: `charter:standard:${action.kind}` };
}
/**
 * Durable ledger for authority block records (ZH-009).
 */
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
		this.blocks.push(record);
		return record;
	}
	getBlocks(objectiveId?: string): readonly AuthorityBlockRecord[] {
		return objectiveId ? this.blocks.filter((b) => b.objective_id === objectiveId) : this.blocks;
	}
}
