/**
 * The completion account: what only the model that did the work can say, with evidence.
 *
 * Whether a change stays inside the objective, which assumptions it rested on, which paths it could
 * break and whether the cause of a defect was removed are questions of reasoning, and System One does
 * not reason. The model that made the change states each, citing the evidence it stands on; System
 * One decides a stated claim against that evidence (confirmed, contradicted, or neither), and code
 * decides everything else: that every changed path is accounted for, that every cited id exists and
 * that every claim rests on at least one piece of verified evidence.
 *
 * The questions stay fixed and catalogued (the model never authors one); the account is only state.
 */

import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { domainSha256 } from "../../kernel/utils/sha256.ts";
import { decideByAuthority } from "./authority-line.ts";
import { DEFAULT_SYSTEM_ONE_CONFIG, type SystemOneConfig } from "./config.ts";
import { ModelEvaluationBudgetError } from "./model-evaluation-batches.ts";
import type { CompletionRejectionDetail } from "./policy.ts";
import { type AddedSuppression, addedSuppressions, decodeGitCQuoted, parseDiffGitHeader } from "./suppression-scan.ts";
import type { ExecutionState, Observation } from "./types.ts";
import { unsettledQuestionId, verdictAt } from "./unsettled-ladder.ts";

export { decodeGitCQuoted, parseDiffGitHeader };
export const COMPLETION_ACCOUNT_LIMITS = {
	changes: 50,
	pathsPerChange: 50,
	claims: 20,
	/** Targets of one change that System One reads it against. */
	servesJudged: 4,
	evidenceIdsPerClaim: 8,
	textChars: 600,
	pathChars: 400,
	/** Evidence ids listed back to the model when it must cite some. */
	listedEvidenceIds: 30,
} as const;
const evidenceIds = Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
	minItems: 1,
	maxItems: COMPLETION_ACCOUNT_LIMITS.evidenceIdsPerClaim,
	description: "Ids of the goal evidence (or harness verification runs) the claim stands on, from `get`.",
});
const changePath = Type.String({ minLength: 1, maxLength: COMPLETION_ACCOUNT_LIMITS.pathChars });
export const completionAccountSchema = Type.Object(
	{
		changes: Type.Array(
			Type.Object(
				{
					path: Type.Union(
						[
							changePath,
							Type.Array(changePath, {
								minItems: 1,
								maxItems: COMPLETION_ACCOUNT_LIMITS.pathsPerChange,
								uniqueItems: true,
							}),
						],
						{
							description:
								"One changed file, or explicit changed paths sharing the same reason, requirements, and evidence. Every file is reviewed separately; no directories or globs.",
						},
					),
					reason: Type.String({
						minLength: 1,
						maxLength: COMPLETION_ACCOUNT_LIMITS.textChars,
						description: "What the change does, in one sentence a reader of its diff can check.",
					}),
					evidenceIds: Type.Optional(
						Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
							maxItems: COMPLETION_ACCOUNT_LIMITS.evidenceIdsPerClaim,
							description:
								"Evidence ids (from `get`) that show the change does what it serves, when its diff alone does not.",
						}),
					),
					serves: Type.Array(Type.String({ minLength: 1, maxLength: COMPLETION_ACCOUNT_LIMITS.pathChars }), {
						minItems: 1,
						maxItems: COMPLETION_ACCOUNT_LIMITS.servesJudged,
						description:
							"The requirement ids (from `get`) this change serves, or the path of another changed file it is a dependency of.",
					}),
				},
				{ additionalProperties: false },
			),
			{
				maxItems: COMPLETION_ACCOUNT_LIMITS.changes,
				description:
					"Every file the goal changed: what the change does and which requirement it serves. Group explicit paths with identical reasons to account for larger changes.",
			},
		),
		assumptions: Type.Array(
			Type.Object(
				{
					claim: Type.String({ minLength: 1, maxLength: COMPLETION_ACCOUNT_LIMITS.textChars }),
					evidenceIds,
				},
				{ additionalProperties: false },
			),
			{
				maxItems: COMPLETION_ACCOUNT_LIMITS.claims,
				description:
					"Each assumption the change relied on, with the evidence that establishes it. Empty when none.",
			},
		),
		regressions: Type.Array(
			Type.Object(
				{
					path: Type.String({ minLength: 1, maxLength: COMPLETION_ACCOUNT_LIMITS.textChars }),
					evidenceIds,
				},
				{ additionalProperties: false },
			),
			{
				maxItems: COMPLETION_ACCOUNT_LIMITS.claims,
				description:
					"Each behavior at risk, with evidence of its outcome. For interacting parts, name the sequence and combined result. Empty when none.",
			},
		),
		cause: Type.Optional(
			Type.Object(
				{
					claim: Type.String({ minLength: 1, maxLength: COMPLETION_ACCOUNT_LIMITS.textChars }),
					evidenceIds,
					paths: Type.Optional(
						Type.Array(Type.String({ minLength: 1, maxLength: COMPLETION_ACCOUNT_LIMITS.pathChars }), {
							minItems: 1,
							maxItems: COMPLETION_ACCOUNT_LIMITS.changes,
							description:
								"Changed paths whose complete diffs establish this cause. Other paths still receive independent scope review. Omit to include every changed path; never shorten production code to fit a review budget.",
						}),
					),
				},
				{ additionalProperties: false },
			),
		),
	},
	{
		additionalProperties: false,
		description:
			"complete: your account of a goal that changed the repository. Needed so completion rests on your reasoning and your evidence, not on a guess about the diff. Cause is required for a bug fix: the defect's cause and how the change removes it.",
	},
);
type CompletionAccountInput = Static<typeof completionAccountSchema>;
type CompletionAccountChange = Omit<CompletionAccountInput["changes"][number], "path"> & { path: string };
export type CompletionAccount = Omit<CompletionAccountInput, "changes"> & { changes: CompletionAccountChange[] };
/**
 * What the goal tools advertise: a short shape only, because every request carries the tool schemas and the full
 * schema weighed about 700 tokens on each. The account is checked against {@link completionAccountSchema} when it
 * is used, and a malformed one is refused with every location that is wrong and {@link COMPLETION_ACCOUNT_SHAPE}.
 */
export function completionAccountInputSchema(description: string) {
	return Type.Object({}, { additionalProperties: true, description });
}
/** The locations a malformed account is refused with, at most; the rest are counted. */
export const MAX_ACCOUNT_ERRORS = 12;
/** The account's compact shape and a minimal valid account, sent back with a malformed one. */
export const COMPLETION_ACCOUNT_SHAPE =
	'account {changes:[{path:string|string[], reason, serves:[requirementId|changedPath], evidenceIds?:[id]}], assumptions:[{claim, evidenceIds:[id]}], regressions:[{path, evidenceIds:[id]}], cause?:{claim, evidenceIds:[id], paths?:[changedPath]}}; no other keys; minimal {"changes":[],"assumptions":[],"regressions":[]}';
/**
 * The account, or every location where it departs from its schema: one entry per JSON path (a union such as `path`
 * reports one mistake under several branches), at most {@link MAX_ACCOUNT_ERRORS} of them, and how many there were.
 */
export function parseCompletionAccount(
	value: unknown,
): { readonly account: CompletionAccount } | { readonly errors: readonly string[]; readonly total: number } {
	if (Value.Check(completionAccountSchema, value))
		return {
			account: {
				...value,
				changes: value.changes.flatMap((entry) =>
					(typeof entry.path === "string" ? [entry.path] : entry.path).map((path) => ({ ...entry, path })),
				),
			},
		};
	const byPath = new Map<string, string>();
	for (const error of Value.Errors(completionAccountSchema, value)) {
		const path = error.instancePath || "account";
		if (!byPath.has(path)) byPath.set(path, `${path}: ${error.message}`);
	}
	const errors = [...byPath.values()];
	if (errors.length === 0) return { errors: ["account: does not match its shape"], total: 1 };
	return { errors: errors.slice(0, MAX_ACCOUNT_ERRORS), total: errors.length };
}
export type AccountTopic = "scope" | "assumption" | "regression" | "cause" | "mask";
/** One stated claim and the evidence System One reads it against. */
export interface AccountClaim {
	readonly topic: AccountTopic;
	/** Short name the refusal quotes. */
	readonly label: string;
	readonly statement: string;
	readonly evidence: string;
	/** Same claim over the same evidence: how many times it has already been left unsettled. */
	readonly fingerprint: string;
}
/** What the account is checked against: the host's own record of the work. */
export interface AccountContext {
	readonly objective: string;
	readonly acceptance: readonly { readonly id: string; readonly text: string }[];
	readonly changedPaths: readonly string[];
	readonly patch: string;
	/** Characters omitted from the captured work patch; its final file section may be partial. */
	readonly patchOmittedChars?: number;
	/** Suppressions the whole work adds, scanned past the patch bound; read from `patch` when absent. */
	readonly suppressions?: readonly AddedSuppression[];
	readonly state: Pick<ExecutionState, "observations" | "verification">;
}

export interface AccountOptions {
	readonly repositoryOutcome: boolean;
	readonly isBugFix: boolean;
}
function normalizePath(path: string): string {
	const native = process.platform === "win32" ? path.replaceAll("\\", "/") : path;
	return native.replace(/^\.\//, "").replace(/\/+$/, "");
}
/** Resolve one file identity; a shared suffix must never stand for several files. */
function resolvePath(path: string, candidates: readonly string[]): string | undefined {
	const normalized = normalizePath(path);
	const exact = candidates.filter((candidate) => normalizePath(candidate) === normalized);
	if (exact.length > 0) return exact.length === 1 ? exact[0] : undefined;
	const suffix = candidates.filter((candidate) => {
		const other = normalizePath(candidate);
		return normalized.endsWith(`/${other}`) || other.endsWith(`/${normalized}`);
	});
	return suffix.length === 1 ? suffix[0] : undefined;
}
/** Keep observed repository identities; normalize an older recorded alias only when it is unique. */
export function completionChangedPaths(observed: readonly string[], recorded: readonly string[]): string[] {
	const paths = [...new Set(observed)];
	return [...new Set([...paths, ...recorded.map((path) => resolvePath(path, paths) ?? path)])];
}
/** The paths named by a patch's `diff --git` headers, preserving any repository qualification. */
export function patchPaths(patch: string): string[] {
	const paths: string[] = [];
	for (const line of patch.split("\n")) {
		if (!line.startsWith("diff --git ")) continue;
		const parsed = parseDiffGitHeader(line);
		if (!parsed) continue;
		const chosen = parsed.to || parsed.from;
		if (chosen.length > 0) paths.push(chosen);
	}
	return paths;
}
/** One changed file's complete part of the captured patch. */
export function diffForPath(patch: string, path: string, omittedChars = 0): string | undefined {
	const sections = patch.split(/^(?=diff --git )/m);
	const sectionHeaderPath = (candidate: string): string | undefined => {
		const end = candidate.indexOf("\n");
		const firstLine = end === -1 ? candidate : candidate.slice(0, end);
		return parseDiffGitHeader(firstLine)?.to;
	};
	const paths = sections.flatMap((candidate) => {
		const headerPath = sectionHeaderPath(candidate);
		return headerPath !== undefined ? [headerPath] : [];
	});
	const resolved = resolvePath(path, paths);
	if (resolved === undefined) return undefined;
	const section = sections.find((candidate) => sectionHeaderPath(candidate) === resolved);
	if (section === undefined) return undefined;
	return omittedChars > 0 && section === sections.at(-1) ? undefined : section;
}
const MAX_CLAIM_PATCH_SLICE_CHARS = 16_000;
/**
 * Splits a single file's diff along hunk/line boundaries only when its serialized size would exceed
 * a single evaluation batch request, preserving every character of the diff across source-backed claims.
 */
function chunkFileDiffForBudget(fileDiff: string, maxChars = MAX_CLAIM_PATCH_SLICE_CHARS): readonly string[] {
	if (fileDiff.length <= maxChars) return [fileDiff];
	const lines = fileDiff.split("\n");
	const headerLines: string[] = [];
	let index = 0;
	while (index < lines.length && !lines[index]!.startsWith("@@ ")) {
		headerLines.push(lines[index]!);
		index++;
	}
	const header = headerLines.join("\n");
	const bodyLines = lines.slice(index);
	const chunks: string[] = [];
	let current: string[] = [];
	let currentLen = header.length;
	for (const line of bodyLines) {
		if (current.length > 0 && currentLen + line.length + 1 > maxChars) {
			chunks.push(header ? `${header}\n${current.join("\n")}` : current.join("\n"));
			current = [];
			currentLen = header.length;
		}
		current.push(line);
		currentLen += line.length + 1;
	}
	if (current.length > 0) {
		chunks.push(header ? `${header}\n${current.join("\n")}` : current.join("\n"));
	}
	return chunks.length > 0 ? chunks : [fileDiff];
}
interface ResolvedEvidence {
	readonly id: string;
	readonly text: string;
	readonly verified: boolean;
}
function observationEvidence(observation: Observation, topic?: AccountTopic): ResolvedEvidence {
	const verified =
		observation.source.trust === "authoritative" &&
		observation.freshness === "fresh" &&
		observation.status === "observed";
	return {
		id: observation.id,
		text:
			topic === "regression" && !verified
				? "[unverified observation]"
				: `${verified ? "[verified]" : "[unverified summary]"} ${observation.text} (${observation.source.locator})`,
		verified,
	};
}
function resolveEvidence(
	id: string,
	state: AccountContext["state"],
	topic?: AccountTopic,
): ResolvedEvidence | undefined {
	const run = state.verification.find((item) => item.id === id);
	if (run) {
		// A check's exit status alone loses the observed sequence. Only its own receipts describe that run.
		const lines = [`[harness verification ${run.status}] ${run.command ?? run.kind}`];
		if (topic === "regression" && run.observation_ids?.length) {
			for (const linkedId of new Set(run.observation_ids)) {
				const item = state.observations.find((candidate) => candidate.id === linkedId);
				if (!item) continue;
				const receipt = observationEvidence(item, topic);
				// Host checks receive a new observation id on rerun. The same result must replay the same judgment.
				if (receipt.verified) lines.push(receipt.text);
			}
		}
		return {
			id,
			text: lines.join("\n"),
			verified: run.status === "passed",
		};
	}
	const observation =
		state.observations.find((item) => item.id === id) ?? state.observations.find((item) => item.id === `OBS-${id}`);
	return observation ? { ...observationEvidence(observation, topic), id } : undefined;
}
const REGRESSION_PROOF =
	"Cite fresh evidence of the behavior. Where parts interact, show the sequence and combined outcome in one workflow. Separate component successes leave the interaction unverified.";
function citedEvidenceIds(state: AccountContext["state"]): string[] {
	return [
		...state.observations.map((observation) => observation.id.replace(/^OBS-/, "")),
		...state.verification.map((run) => run.id),
	].slice(0, COMPLETION_ACCOUNT_LIMITS.listedEvidenceIds);
}
const PATH_CHAR = /[A-Za-z0-9_./\\-]/;
const QUOTED_RELATIVE_PATH = /"((?:\.\.?\/)+[^"\r\n]+)"|'((?:\.\.?\/)+[^'\r\n]+)'|`((?:\.\.?\/)+[^`\r\n]+)`/g;
const UNQUOTED_RELATIVE_PREFIX = /(?:\.\.?\/)+/g;
const UNQUOTED_PATH_TOKEN = /[^\s"'`<>()[\]{},;:]+/y;
const HORIZONTAL_WS = /[^\S\r\n\u2028\u2029]+/y;
const TRAILING_SENTENCE_PUNCT = /[.,;:!?]+$/;
const HAS_FILE_EXTENSION = /\.[A-Za-z][A-Za-z0-9]{0,9}$/;
const clauseWords = (list: string, include: Iterable<string> = []) => new Set([...include, ...list.split(" ")]);
const CLAUSE_PREDICATE_VERBS = clauseWords(
	"is are was were has have had does do did suppresses silences ignores disables bypasses exempts skips uses adds keeps kept mentions",
);
const SUPPRESSION_VERBS = clauseWords(
	"suppress suppressed silence silenced ignore ignored disable disabled bypass bypassed exempt exempted skipped use add keep mention",
	CLAUSE_PREDICATE_VERBS,
);
const CLAUSE_CONJUNCTIONS = clauseWords(
	"and or nor but yet so while whereas although though because since unless until when whenever where wherever if then before after however therefore thus hence instead otherwise meanwhile",
);
const CLAUSE_DISCOURSE_ADVERBS = clauseWords("however therefore thus hence instead otherwise meanwhile though then");
const NON_CLAUSE_END_WORDS = clauseWords(
	"vs via with from for in on at to by of as not no that which into onto a an the",
);
const CLAUSE_SUBJECT_MODIFIERS = clauseWords(
	"will would can could may might must shall should only also still already intentionally explicitly deliberately safely directly",
);
const RELATIVE_STOP_WORDS = new Set([...SUPPRESSION_VERBS, ...CLAUSE_CONJUNCTIONS, ...NON_CLAUSE_END_WORDS]);
const RELATIVE_SEGMENT = /^(?:\.\.?|[A-Za-z0-9_.-]+)$/;
function normalizeRelativeMention(mention: string, byNormalized: ReadonlyMap<string, string[]>): string | null {
	if (/(?:^|\/)\.\.(?:\/|$)/.test(mention)) return null;
	const stripped = mention.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
	return byNormalized.has(stripped) ? stripped : null;
}
function relativePrefixStart(text: string, idx: number): number | undefined {
	if (idx <= 0 || text[idx - 1] !== "/") return undefined;
	let pos = idx;
	let sawRelative = false;
	while (pos > 0 && text[pos - 1] === "/") {
		let segStart = pos - 1;
		while (segStart > 0 && text[segStart - 1] !== "/" && PATH_CHAR.test(text[segStart - 1]!)) {
			segStart--;
		}
		const segment = text.slice(segStart, pos - 1);
		if (!segment || !RELATIVE_SEGMENT.test(segment)) break;
		if (segment === "." || segment === "..") sawRelative = true;
		pos = segStart;
	}
	if (!sawRelative) return undefined;
	if (pos > 0 && PATH_CHAR.test(text[pos - 1]!)) return undefined;
	return pos;
}
interface BoundedSpan {
	start: number;
	end: number;
	relativePrefixed: boolean;
	relativePrefixStart?: number;
}
function boundedOccurrences(text: string, token: string): BoundedSpan[] {
	if (!token) return [];
	const spans: BoundedSpan[] = [];
	let from = 0;
	while (from <= text.length - token.length) {
		const idx = text.indexOf(token, from);
		if (idx === -1) break;
		const after = idx + token.length >= text.length ? "" : text[idx + token.length]!;
		if (!after || !PATH_CHAR.test(after)) {
			const relStart = relativePrefixStart(text, idx);
			if (relStart !== undefined) {
				spans.push({
					start: relStart,
					end: idx + token.length,
					relativePrefixed: true,
					relativePrefixStart: relStart,
				});
			} else {
				let start = idx;
				while (start >= 2 && text[start - 2] === "." && text[start - 1] === "/") {
					start -= 2;
				}
				const before = start === 0 ? "" : text[start - 1]!;
				if (!before || !PATH_CHAR.test(before)) {
					spans.push({ start, end: idx + token.length, relativePrefixed: start < idx });
				}
			}
		}
		from = idx + 1;
	}
	return spans;
}
/** Resolve all bounded path mentions in `claim` once, letting the longest matching span consume its interval. */
export function resolveClaimedPaths(claim: string, allPaths: readonly string[]): Set<string> {
	const target = process.platform === "win32" ? claim.replaceAll("\\", "/") : claim;
	const byNormalized = new Map<string, string[]>();
	for (const original of allPaths) {
		const norm = normalizePath(original);
		const list = byNormalized.get(norm);
		if (list) list.push(original);
		else byNormalized.set(norm, [original]);
	}
	const normalizedAll = [...byNormalized.keys()];
	const suffixOwners = new Map<string, string | null>();
	for (const normalized of normalizedAll) {
		const segments = normalized.split("/");
		for (let i = 0; i < segments.length; i++) {
			const suffix = segments.slice(i).join("/");
			if (!suffix || (!suffix.includes("/") && RELATIVE_STOP_WORDS.has(suffix.toLowerCase()))) continue;
			const existing = suffixOwners.get(suffix);
			if (existing === undefined) suffixOwners.set(suffix, normalized);
			else if (existing !== normalized) suffixOwners.set(suffix, null);
		}
	}
	const matchAt = (re: RegExp, pos: number): RegExpExecArray | null => {
		re.lastIndex = pos;
		return re.exec(target);
	};
	const readTok = (from: number) => {
		const ws = matchAt(HORIZONTAL_WS, from);
		const start = ws ? from + ws[0].length : -1;
		const m = start >= 0 ? matchAt(UNQUOTED_PATH_TOKEN, start) : null;
		const raw = m?.[0] ?? "";
		const t = raw.replace(TRAILING_SENTENCE_PUNCT, "");
		if (!t) return null;
		const [end, tokEnd, lower, p] = [start + raw.length, start + t.length, t.toLowerCase(), t.length < raw.length];
		return [end, tokEnd, t, lower, p, raw.startsWith("./") || raw.startsWith("../")] as const;
	};
	type Tok = NonNullable<ReturnType<typeof readTok>>;
	const isPath = (k: Tok) => k[5] || HAS_FILE_EXTENSION.test(k[2]) || k[2].includes("/") || suffixOwners.has(k[2]);
	const atP = (k: Tok) => k[4] || /^[,;:]/.test(target[k[0]] ?? "");
	const pathClauseHead = (afterPos: number): boolean | number => {
		const f = readTok(afterPos);
		if (!f) return false;
		let [pos, punct, multi] = [f[0], atP(f), false];
		if (!punct) {
			for (let len = 2, cur = f[0], parts = [f[2]]; len <= 6; len++) {
				const k = readTok(cur);
				if (!k) break;
				parts.push(k[2]);
				if (suffixOwners.has(parts.join(" "))) [pos, punct, multi] = [k[0], atP(k), true];
				if (atP(k)) break;
				cur = k[0];
			}
		}
		if (!multi && !isPath(f)) {
			const n = f[3] === "the" || f[3] === "a" || f[3] === "an" ? readTok(f[0]) : null;
			if (!n || !isPath(n)) return false;
			[pos, punct] = [n[0], atP(n)];
		}
		if (punct) return true;
		for (let sawMod = false; ; ) {
			const k = readTok(pos);
			if (!k) return false;
			if (CLAUSE_PREDICATE_VERBS.has(k[3])) return true;
			if (SUPPRESSION_VERBS.has(k[3])) return k[0];
			if ((k[3] === "and" || k[3] === "or") && !sawMod) {
				const n = readTok(k[0]);
				if (!n || !isPath(n)) return false;
				if (atP(n)) return true;
				pos = n[0];
			} else if (!sawMod && CLAUSE_SUBJECT_MODIFIERS.has(k[3])) [sawMod, pos] = [true, k[0]];
			else return false;
		}
	};
	const skipCommaAside = (pos: number): number | undefined => {
		const ws = matchAt(HORIZONTAL_WS, pos);
		const cur = ws ? pos + ws[0].length : pos;
		if (target[cur] !== ",") return undefined;
		for (let p = cur + 1, count = 0; count < 12; count++) {
			const k = readTok(p);
			if (
				!k ||
				k[4] ||
				isPath(k) ||
				CLAUSE_PREDICATE_VERBS.has(k[3]) ||
				(CLAUSE_CONJUNCTIONS.has(k[3]) && !CLAUSE_DISCOURSE_ADVERBS.has(k[3]))
			)
				return undefined;
			if (target[k[0]] === ",") {
				let a = k[0] + 1;
				for (let n = readTok(a); n && CLAUSE_SUBJECT_MODIFIERS.has(n[3]); n = readTok(a)) {
					if (atP(n) || isPath(n)) return undefined;
					a = n[0];
				}
				const pred = readTok(a);
				return pred && CLAUSE_PREDICATE_VERBS.has(pred[3]) ? a : undefined;
			}
			if (/^[;:]/.test(target[k[0]] ?? "")) return undefined;
			p = k[0];
		}
		return undefined;
	};
	const hasLaterPred = (from: number): boolean => {
		for (let pos = from, saw = false, sawPost = true, lastNonEnd = false; ; ) {
			const k = readTok(pos);
			if (!k) return false;
			if (CLAUSE_PREDICATE_VERBS.has(k[3])) return saw;
			if (atP(k)) {
				const next = !k[4] ? skipCommaAside(k[0]) : undefined;
				if (next === undefined) return false;
				[saw, sawPost, lastNonEnd, pos] = [saw || isPath(k), true, NON_CLAUSE_END_WORDS.has(k[3]), next];
				continue;
			}
			if (CLAUSE_CONJUNCTIONS.has(k[3])) {
				if (sawPost && !lastNonEnd) {
					const head = pathClauseHead(k[1]);
					if (head === true) return false;
					if (typeof head === "number") {
						[pos, saw, sawPost, lastNonEnd] = [head, false, true, false];
						continue;
					}
				}
				[sawPost, lastNonEnd, pos] = [false, false, k[0]];
				continue;
			}
			[saw, sawPost, lastNonEnd, pos] = [saw || isPath(k), true, NON_CLAUSE_END_WORDS.has(k[3]), k[0]];
		}
	};
	const startsPathLedClause = (afterPos: number): boolean => {
		const head = pathClauseHead(afterPos);
		return typeof head === "number" ? !hasLaterPred(head) : head;
	};
	const findExtEndBeforeSuppressionVerb = (start: number, cursor: number, reqPred = false): number | undefined => {
		let [pos, prevEx, provEx, sawPost, lastNonEnd] = [cursor, false, false, false, false];
		let [prevEnd, provEnd]: [number | undefined, number | undefined] = [undefined, undefined];
		for (let k = readTok(pos); k && !k[5]; k = readTok(pos)) {
			const isPred = CLAUSE_PREDICATE_VERBS.has(k[3]);
			if (
				SUPPRESSION_VERBS.has(k[3]) &&
				prevEnd !== undefined &&
				(!reqPred || prevEx || isPred) &&
				(!provEx || prevEx || isPred)
			) {
				[provEnd, provEx] = [prevEnd, prevEx];
			}
			if (isPred) return provEnd;
			if (CLAUSE_CONJUNCTIONS.has(k[3])) {
				if (k[4] || (sawPost && !lastNonEnd && startsPathLedClause(k[1]))) return provEnd;
				[prevEnd, prevEx, pos] = [undefined, false, k[0]];
				continue;
			}
			const next = atP(k) && !k[4] ? skipCommaAside(k[0]) : undefined;
			if (atP(k) && next === undefined) return provEnd;
			const exact = normalizeRelativeMention(target.slice(start, k[1]), byNormalized) !== null;
			const known = exact || HAS_FILE_EXTENSION.test(k[2]) || suffixOwners.has(k[2]);
			[prevEnd, prevEx] = [known ? k[1] : undefined, exact];
			[sawPost, lastNonEnd, pos] = [true, NON_CLAUSE_END_WORDS.has(k[3]), next ?? k[0]];
		}
		return provEnd;
	};
	const candidates: Array<{ start: number; end: number; normalized: string | null }> = [];
	const quotedSpans: Array<{ start: number; end: number }> = [];
	for (const match of target.matchAll(QUOTED_RELATIVE_PATH)) {
		const inner = match[1] ?? match[2] ?? match[3] ?? "";
		const start = match.index! + 1;
		const end = start + inner.length;
		quotedSpans.push({ start, end });
		candidates.push({
			start,
			end,
			normalized: normalizeRelativeMention(inner, byNormalized),
		});
	}
	let minUnquotedStart = 0;
	for (const match of target.matchAll(UNQUOTED_RELATIVE_PREFIX)) {
		const start = match.index!;
		if (start < minUnquotedStart) continue;
		if (quotedSpans.some((span) => start >= span.start && start < span.end)) continue;
		if (start > 0 && PATH_CHAR.test(target[start - 1]!)) continue;
		const initialMatch = matchAt(UNQUOTED_PATH_TOKEN, start);
		if (!initialMatch) continue;
		const initialRaw = initialMatch[0];
		const initialTrimmed = initialRaw.replace(TRAILING_SENTENCE_PUNCT, "");
		if (!initialTrimmed) continue;
		let end = start + initialTrimmed.length;
		if (initialTrimmed.length === initialRaw.length && !initialTrimmed.endsWith("/")) {
			let cursor = start + initialRaw.length;
			let pendingEnd: number | undefined;
			let sawVerb = false;
			let sawNonVerbAfterVerb = false;
			let sawExt = HAS_FILE_EXTENSION.test(initialTrimmed);
			const lookaheadAfter = (fromPos: number) => {
				const prefix = target.slice(start, end);
				const last = (prefix.split(/[^\S\r\n\u2028\u2029]+/).at(-1) ?? "").replace(/^(?:\.\.?\/)+|\/+$/g, "");
				if (normalizeRelativeMention(prefix, byNormalized) !== null) return;
				const req = last.length > 0 && (HAS_FILE_EXTENSION.test(last) || suffixOwners.has(last));
				end = findExtEndBeforeSuppressionVerb(start, fromPos, req) ?? end;
			};
			for (let k = readTok(cursor); k && !k[5]; k = readTok(cursor)) {
				if (RELATIVE_STOP_WORDS.has(k[3])) {
					if (SUPPRESSION_VERBS.has(k[3])) {
						if (pendingEnd !== undefined && (!sawVerb || sawNonVerbAfterVerb)) end = pendingEnd;
						if (!k[4]) {
							if (CLAUSE_PREDICATE_VERBS.has(k[3])) {
								lookaheadAfter(k[0]);
								break;
							}
							[sawVerb, sawNonVerbAfterVerb, cursor] = [true, false, k[0]];
							continue;
						}
					} else if (CLAUSE_CONJUNCTIONS.has(k[3]) && !k[4] && !startsPathLedClause(k[0])) lookaheadAfter(k[0]);
					break;
				}
				if (HAS_FILE_EXTENSION.test(k[2]) && !sawVerb && !sawExt) [end, sawExt] = [k[1], true];
				else if (sawVerb) sawNonVerbAfterVerb = true;
				if (k[4]) break;
				const next = atP(k) ? skipCommaAside(k[0]) : undefined;
				if (atP(k) && next === undefined) break;
				[pendingEnd, cursor] = [k[1], next ?? k[0]];
			}
		}
		candidates.push({
			start,
			end,
			normalized: normalizeRelativeMention(target.slice(start, end), byNormalized),
		});
		minUnquotedStart = end;
	}
	for (const [suffix, owner] of suffixOwners) {
		const resolvedOwner = byNormalized.has(suffix) ? suffix : owner;
		for (const span of boundedOccurrences(target, suffix)) {
			candidates.push({
				start: span.start,
				end: span.end,
				normalized:
					span.relativePrefixStart !== undefined
						? normalizeRelativeMention(target.slice(span.start, span.end), byNormalized)
						: span.relativePrefixed
							? byNormalized.has(suffix)
								? suffix
								: null
							: resolvedOwner,
			});
		}
	}
	candidates.sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start);
	const covered: Array<{ start: number; end: number }> = [];
	const claimed = new Set<string>();
	for (const candidate of candidates) {
		if (covered.some((span) => candidate.start < span.end && span.start < candidate.end)) continue;
		covered.push({ start: candidate.start, end: candidate.end });
		if (candidate.normalized === null) continue;
		for (const original of byNormalized.get(candidate.normalized) ?? []) {
			claimed.add(original);
		}
	}
	return claimed;
}
export const COMPLETION_ACCOUNT_GUIDANCE = `Complete repository work with \`account\`: { changes: [{ path, reason, serves: [requirement id or supported file], evidenceIds? }], assumptions: [{ claim, evidenceIds }], regressions: [{ path, evidenceIds }], cause: { claim, evidenceIds, paths? } for a bug fix }. Cover every changed file. path accepts a string or up to ${COMPLETION_ACCOUNT_LIMITS.pathsPerChange} explicit paths sharing reason, serves and evidenceIds. No directories, globs or ambiguous suffixes. For interacting parts, name the sequence and combined outcome in regressions.path and cite evidence showing them together. Use ids from \`get\`. cause.paths selects complete diffs. Never shrink production code to fit review limits.`;
function fingerprintOf(statement: string, evidence: string): string {
	return domainSha256(statement, evidence).slice(0, 16);
}
/**
 * Everything code can decide about an account, and the claims left for System One. A failure here is
 * one specific thing the model can fix; nothing is guessed about the diff.
 */
export function checkCompletionAccount(
	account: CompletionAccount | undefined,
	context: AccountContext,
	options: AccountOptions,
): { failures: CompletionRejectionDetail[]; claims: AccountClaim[] } {
	if (!options.repositoryOutcome) return { failures: [], claims: [] };
	if ((context.patchOmittedChars ?? 0) > 0)
		return {
			failures: [
				{
					id: "account_diff_incomplete",
					reason: "The repository diff is incomplete; a preview cannot establish completion.",
					required_next_proof:
						"Recapture complete work evidence against the original baseline. Do not shrink or minify production code to fit review limits.",
				},
			],
			claims: [],
		};
	if (!account) {
		const known = citedEvidenceIds(context.state);
		return {
			failures: [
				{
					id: "account_missing",
					reason:
						"The repository changed and completion has no account of it: why each change is needed, what it assumed, what it could break" +
						(options.isBugFix ? ", and the defect's cause" : "") +
						".",
					required_next_proof: `${COMPLETION_ACCOUNT_GUIDANCE}${known.length ? ` Evidence ids you can cite: ${known.join(", ")}.` : " Record evidence first (add_evidence)."}`,
				},
			],
			claims: [],
		};
	}

	const failures: CompletionRejectionDetail[] = [];
	const claims: AccountClaim[] = [];
	const known = citedEvidenceIds(context.state);
	const changes = account.changes.flatMap((entry) => {
		const path = resolvePath(entry.path, context.changedPaths);
		if (path !== undefined) return [{ ...entry, path }];
		failures.push({
			id: `account_change_unknown:${normalizePath(entry.path)}`,
			reason: `\`${entry.path}\` does not identify one changed file.`,
			required_next_proof: "Name an exact changed path, or a suffix unique among the changed files.",
		});
		return [];
	});

	for (const changed of context.changedPaths) {
		if (!changes.some((entry) => entry.path === changed))
			failures.push({
				id: `account_change_unexplained:${normalizePath(changed)}`,
				reason: `\`${changed}\` changed and the account does not say why.`,
				required_next_proof: `Add { path: "${changed}", reason } to account.changes, or revert the change.`,
			});
	}

	const patchHeader = (path: string) =>
		diffForPath(context.patch, path, context.patchOmittedChars) ??
		"(this file is not in the captured patch, so its content was not captured)";
	for (const entry of changes) {
		// Which requirement a change serves is the model's call; that the requirement exists is code's.
		const unknown = entry.serves.filter((target) => {
			if (context.acceptance.some((criterion) => criterion.id === target)) return false;
			const targetPath = resolvePath(target, context.changedPaths);
			return targetPath === undefined || targetPath === entry.path;
		});
		if (unknown.length > 0)
			failures.push({
				id: `account_serves_unknown:${normalizePath(entry.path)}`,
				reason: `\`${entry.path}\` is said to serve ${unknown.map((target) => `\`${target}\``).join(", ")}, which is neither a requirement nor another changed file.`,
				required_next_proof: `Name a requirement id${context.acceptance.length ? ` (${context.acceptance.map((criterion) => criterion.id).join(", ")})` : ""} or the changed file it supports, or revert the change.`,
			});
		// Resolve once: a bounded patch can omit this file, so every claim can also use verified citations.
		const cited = (entry.evidenceIds ?? []).map((id) => ({ id, found: resolveEvidence(id, context.state) }));
		const unknownCited = cited.filter((item) => !item.found).map((item) => item.id);
		if (unknownCited.length > 0)
			failures.push({
				id: "account_unknown_evidence:scope",
				reason: `\`${entry.path}\`: no evidence has the id ${unknownCited.join(", ")}.`,
				required_next_proof: `Cite ids that exist${known.length ? `: ${known.join(", ")}` : "; record evidence first (add_evidence)"}.`,
			});
		const citedText = cited
			.flatMap((item) => (item.found?.verified ? [`${item.id}: ${item.found.text}`] : []))
			.join("\n");
		const slices = chunkFileDiffForBudget(patchHeader(entry.path));
		for (let sliceIdx = 0; sliceIdx < slices.length; sliceIdx++) {
			const partSuffix = slices.length > 1 ? ` (part ${sliceIdx + 1}/${slices.length})` : "";
			const changeEvidence = [slices[sliceIdx], citedText].filter(Boolean).join("\n");
			const evidence = `Change to ${entry.path}${partSuffix}:\n${changeEvidence}`;
			claims.push({
				topic: "scope",
				label: `change to ${entry.path}${partSuffix}`,
				statement: entry.reason,
				evidence,
				fingerprint: fingerprintOf(entry.reason, evidence),
			});
			// Whether the change serves its named requirement or another changed file uses the same evidence.
			for (const target of entry.serves.slice(0, COMPLETION_ACCOUNT_LIMITS.servesJudged)) {
				const criterion = context.acceptance.find((candidate) => candidate.id === target);
				const targetPath = resolvePath(target, context.changedPaths);
				const targetSlice = chunkFileDiffForBudget(patchHeader(target))[0] ?? "";
				const supported = criterion
					? {
							statement: `This change helps achieve: ${criterion.text}.`,
							evidence: changeEvidence,
						}
					: targetPath !== undefined
						? {
								statement: `This change is a dependency of the change to ${target}.`,
								evidence: `${evidence}\nChange to ${target}:\n${targetSlice}`,
							}
						: undefined;
				if (supported)
					claims.push({
						topic: "scope",
						label: `link of ${entry.path}${partSuffix} to ${target}`,
						...supported,
						fingerprint: fingerprintOf(supported.statement, supported.evidence),
					});
			}
		}
	}

	const cited = (
		topic: AccountTopic,
		label: string,
		statement: string,
		ids: readonly string[],
		extraEvidence = "",
	): AccountClaim | undefined => {
		const resolved = ids.map((id) => ({ id, found: resolveEvidence(id, context.state, topic) }));
		const unknown = resolved.filter((entry) => !entry.found).map((entry) => entry.id);
		if (unknown.length) {
			failures.push({
				id: `account_unknown_evidence:${topic}`,
				reason: `${label}: no evidence has the id ${unknown.join(", ")}.`,
				required_next_proof: `Cite ids that exist${known.length ? `: ${known.join(", ")}` : "; record evidence first (add_evidence)"}.`,
			});
			return undefined;
		}
		const found = resolved.flatMap((entry) => (entry.found ? [entry.found] : []));
		if (!found.some((entry) => entry.verified)) {
			failures.push({
				id: `account_unverified_evidence:${topic}`,
				reason: `${label}: none of the cited evidence is verified (a passing check, a verified tool, test or file result).`,
				required_next_proof:
					topic === "regression"
						? REGRESSION_PROOF
						: "Cite evidence the harness verified, or run the check that shows it.",
			});
			return undefined;
		}
		const evidence = [
			...found.map((entry) => `${entry.id}: ${entry.text}`),
			...(extraEvidence ? [extraEvidence] : []),
		].join("\n");
		const claim: AccountClaim = {
			topic,
			label,
			statement,
			evidence,
			fingerprint: fingerprintOf(statement, evidence),
		};
		claims.push(claim);
		return claim;
	};

	// A suppression hides what a check found. Code decides that each one is accounted for; System One reads the
	// assumption that accounts for it like any other, shown which suppression it answers.
	const suppressions = context.suppressions ?? addedSuppressions(context.patch);
	const allChangedPaths = [...new Set([...context.changedPaths, ...suppressions.map((hit) => hit.path)])];
	const claimedByAssumption = account.assumptions.map((assumption) =>
		resolveClaimedPaths(assumption.claim, allChangedPaths),
	);
	for (const path of new Set(suppressions.map((hit) => hit.path)))
		if (!claimedByAssumption.some((claimed) => claimed.has(path))) {
			const hits = suppressions.filter((hit) => hit.path === path);
			failures.push({
				id: `account_suppression_unaccounted:${normalizePath(path)}`,
				reason: `\`${path}\` adds ${hits.length} lint or type-check suppression${hits.length === 1 ? "" : "s"}, first \`${hits[0]?.text}\`.`,
				required_next_proof: `Fix what the suppression silences and remove it, or add an assumption that names \`${path}\` with evidenceIds showing why the silenced rule does not apply here (skill root-cause-debugging).`,
			});
		}
	account.assumptions.forEach((assumption, index) => {
		const claimed = claimedByAssumption[index]!;
		cited(
			"assumption",
			`assumption "${assumption.claim.slice(0, 80)}"`,
			assumption.claim,
			assumption.evidenceIds,
			suppressions
				.filter((hit) => claimed.has(hit.path))
				.map((hit) => `The change adds the suppression \`${hit.directive}\` to ${hit.path}.`)
				.join("\n"),
		);
	});
	for (const regression of account.regressions)
		cited(
			"regression",
			`regression path "${regression.path.slice(0, 80)}"`,
			`The evidence shows "${regression.path}" in the actual workflow, including the combined outcome and relevant ordering when components interact.`,
			regression.evidenceIds,
		);
	if (options.isBugFix) {
		if (!account.cause)
			failures.push({
				id: "account_cause_missing",
				reason: "A bug fix needs the defect's cause and how the change removes it.",
				required_next_proof: "Add account.cause: { claim, evidenceIds } (skill root-cause-debugging).",
			});
		else {
			const causePaths = account.cause.paths ?? context.changedPaths;
			const unknownPaths = causePaths.filter((path) => resolvePath(path, context.changedPaths) === undefined);
			if (unknownPaths.length > 0) {
				failures.push({
					id: "account_cause_unknown_paths",
					reason: `Cause evidence names unchanged or ambiguous paths: ${unknownPaths.join(", ")}.`,
					required_next_proof:
						"Select changed paths that establish the mechanism, and cite verified evidence for surrounding unchanged code.",
				});
			}
			const cause = cited(
				"cause",
				"the stated cause",
				account.cause.claim,
				account.cause.evidenceIds,
				`The selected mechanism changes (other files receive independent scope review):\n${causePaths
					.map((path) => diffForPath(context.patch, path, context.patchOmittedChars) ?? "")
					.filter((diff) => diff.length > 0)
					.join("\n")}`,
			);
			// A fix that only silences the symptom leaves the stated cause in place. The same cited evidence and diff
			// are read against that second claim, sharing evidence within each bounded System One request.
			if (cause) {
				const statement = `The diff changes the mechanism that the stated cause describes: "${account.cause.claim.slice(0, 300)}".`;
				claims.push({
					topic: "mask",
					label: "removal of the cause (the change is not only a symptom mask)",
					statement,
					evidence: cause.evidence,
					fingerprint: fingerprintOf(statement, cause.evidence),
				});
			}
		}
	}
	return { failures, claims };
}
/** Where the count of unsettled claims is kept, so a resumed session does not start asking again from zero. */
export interface AccountPassStore {
	read(): Readonly<Record<string, number>>;
	write(fingerprint: string, passes: number): void;
}
/** System One's side: the same fixed "does the evidence show it / contradict it" pair the unsettled ladder asks. */
export interface AccountJudge {
	evaluateUnsettledItems(
		checks: readonly { readonly statement: string; readonly evidence: string }[],
		signal?: AbortSignal,
	): Promise<Record<string, unknown>>;
}
interface AccountJudgment {
	refuted: readonly AccountClaim[];
	unsettled: readonly AccountClaim[];
	evidenceFailure?: CompletionRejectionDetail;
}
function probabilityOf(answer: unknown): number | undefined {
	const value = (answer as { noul?: unknown } | undefined)?.noul;
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
/**
 * Every claim is evaluated with its complete evidence. A claim is contradicted only on a decisive reading
 * against it (the same band the unsettled ladder settles on), supported when the evidence is read as showing
 * it and not as contradicting it, and otherwise unsettled: the evidence says nothing clear about it.
 */
export async function judgeAccountClaims(
	judge: AccountJudge,
	claims: readonly AccountClaim[],
	signal?: AbortSignal,
	config: SystemOneConfig = DEFAULT_SYSTEM_ONE_CONFIG,
): Promise<{ refuted: AccountClaim[]; unsettled: AccountClaim[]; evidenceFailure?: CompletionRejectionDetail }> {
	if (claims.length === 0) return { refuted: [], unsettled: [] };
	let answers: Record<string, unknown>;
	try {
		answers = await judge.evaluateUnsettledItems(
			claims.map((claim) => ({ statement: claim.statement, evidence: claim.evidence })),
			signal,
		);
	} catch (error) {
		if (!(error instanceof ModelEvaluationBudgetError)) throw error;
		return {
			refuted: [],
			unsettled: [],
			evidenceFailure: {
				id: "account_evidence_oversized",
				reason: error.message,
				required_next_proof:
					"Use account.cause.paths to select the complete diffs needed for the mechanism, and concise verified evidence for the claim. Split an indivisible large claim into source-backed claims. This is an evidence-budget gap, not an evaluator outage or a reason to minify production code.",
			},
		};
	}
	const refuted: AccountClaim[] = [];
	const unsettled: AccountClaim[] = [];
	claims.forEach((claim, index) => {
		if (verdictAt(answers, index) === "refuted") {
			refuted.push(claim);
			return;
		}
		const shown = probabilityOf(answers[unsettledQuestionId("shows_true", index)]);
		const contradicted = probabilityOf(answers[unsettledQuestionId("shows_false", index)]);
		const supported =
			shown !== undefined &&
			shown >= config.thresholds.completion.claim_supported_min &&
			(contradicted ?? 0) < config.thresholds.completion.claim_supported_min;
		if (!supported) unsettled.push(claim);
	});
	return { refuted, unsettled };
}
/**
 * Unsettled account claims hold the objective transition. Repetition changes recovery guidance, never proof.
 */
export function accountOutcome(
	judged: AccountJudgment,
	passes: Map<string, number>,
): { failures: CompletionRejectionDetail[] } {
	if (judged.evidenceFailure) return { failures: [judged.evidenceFailure] };
	const failures: CompletionRejectionDetail[] = judged.refuted.map((claim) => ({
		id: `account_contradicted:${claim.topic}`,
		reason: `The evidence cited for the ${claim.label} contradicts the claim.`,
		required_next_proof:
			claim.topic === "mask"
				? "Reproduce the defect against the current code, revise the change so it removes the cause rather than silencing the symptom, run the check again, and cite that run."
				: claim.topic === "regression"
					? `Correct the claim or repair the behavior. ${REGRESSION_PROOF}`
					: "Correct the claim, or fix the work it describes.",
	}));
	for (const claim of judged.unsettled) {
		const count = (passes.get(claim.fingerprint) ?? 0) + 1;
		passes.set(claim.fingerprint, count);
		const decision = decideByAuthority("objective_transition", "ambiguous", count - 1);
		failures.push({
			id: `account_unsettled:${claim.topic}`,
			reason: `The evidence cited for the ${claim.label} does not settle the claim.`,
			required_next_proof:
				decision.action === "owner_question"
					? "The claim remains unresolved. Supply fresh verified evidence or correct the claim; repeating the same account cannot complete the objective."
					: claim.topic === "scope"
						? "Add evidenceIds to that change (evidence that shows it does what it serves), or rewrite its reason to say what its diff does."
						: claim.topic === "mask"
							? "Cite a run that reproduces the defect before the change and passes after it, so the cause is shown removed."
							: claim.topic === "regression"
								? REGRESSION_PROOF
								: "Cite evidence that shows it directly, or run the check that does.",
		});
	}
	return { failures };
}
