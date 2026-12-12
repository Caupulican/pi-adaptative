import { isNonNullObject } from "../util/value-guards.ts";
import { MAX_GOAL_OBJECTIVE_LENGTH } from "./goal-state.ts";

export interface ExplicitChatGoal {
	objective: string;
	tokenBudget?: number;
}

export interface ExplicitGoalStartAuthority {
	tokenBudget?: number;
}

/** A pt-BR infinitive: an -ar, -er or -ir verb, or pôr and its compounds (compor, propor, repor). */
const PT_BR_INFINITIVE = "(?:[a-zà-ú]+(?:ar|er|ir)|[a-zà-ú]+p[ôo]r|pôr)";
/** pt-BR articles, determiners, pronouns and prepositions that open a verb's object and are not English words. */
const PT_BR_OBJECT_OPENERS =
	"o|os|uma|umas|uns|de|da|dos|das|em|na|nos|nas|num|numa|com|para|pra|por|pelo|pela|pelos|pelas|que|todo|toda|todos|todas|cada|este|esta|estes|estas|esse|essa|esses|essas|isso|isto|aquele|aquela|aquilo|meu|minha|meus|minhas|nosso|nossa|nossos|nossas|seu|sua|seus|suas";
/** pt-BR object openers that are English words too ("render a page", "save as", "never do"). */
const OPENERS_SHARED_WITH_ENGLISH = "a|as|do|no|um";
/** Every pt-BR object opener: after a phrase whose own words are pt-BR, the language is already told. */
const PT_BR_ALL_OBJECT_OPENERS = `${PT_BR_OBJECT_OPENERS}|${OPENERS_SHARED_WITH_ENGLISH}`;

/**
 * The objective a pt-BR "meta" phrase names, captured to the end of the text: an infinitive and the first word of its
 * object, one of `openers`. pt-BR marks an infinitive with no word as English "to" does, so the verb's form and the pt-BR
 * word after it are what tell a goal ("meta: refatorar o parser", "minha meta é reescrever a fila") from a predicate
 * ("minha meta é melhor") or from English ("meta: render a page", where only pt-BR words outside English may open the
 * object, as nothing before them is pt-BR). A goal worded otherwise is not decided here: System One judges it.
 */
function ptBrObjective(openers: string): string {
	return String.raw`(${PT_BR_INFINITIVE}\s+(?:${openers})(?=[\s,.:;!?]|$).*)$`;
}

const EXPLICIT_GOAL_PATTERNS = [
	/(?:^\s*|[.!?\n]\s*)set\s+(?:this\s+as\s+)?a\s+(?:persistent\s+)?goal\s*(?::|to\s+)\s*(.+)$/is,
	/(?:^\s*|[.!?\n]\s*)my\s+persistent\s+goal\s+is\s+to\s+(.+)$/is,
	/(?:^\s*|[.!?\n]\s*)(?:the|our)\s+(?:persistent\s+)?goal\s+is\s+to\s+(.+)$/is,
	/(?:^\s*|[.!?\n]\s*)treat\s+this\s+as\s+my\s+(?:persistent\s+)?goal\s*:\s*(.+)$/is,
	/(?:^\s*|[.!?\n]\s*)i\s+want\s+this\s+as\s+(?:my\s+)?(?:persistent\s+)?goal\s*:\s*(.+)$/is,
	/(?:^\s*|[.!?\n]\s*)keep\s+working\s+until\s+this\s+is\s+(?:complete|done)\s*:\s*(.+)$/is,
	/(?:^\s*|[.!?\n]\s*)instead of [^.!?\n]+,\s*i want to (.+)$/is,
	/(?:^\s*|[.!?\n]\s*)i want to ((?:refactor|rewrite|rebuild|redesign)\b.+)$/is,
	// The same statements in pt-BR. Where English reads "is to <verb>", the pt-BR form reads "é <infinitive> <object>".
	/(?:^\s*|[.!?\n]\s*)(?:defina|definir|estabele[çc]a)\s+(?:isso\s+como\s+)?uma\s+meta(?:\s+persistente)?\s*:\s*(.+)$/is,
	new RegExp(String.raw`(?:^\s*|[.!?\n]\s*)meta\s*:\s*${ptBrObjective(PT_BR_OBJECT_OPENERS)}`, "is"),
	new RegExp(
		String.raw`(?:^\s*|[.!?\n]\s*)minha\s+meta\s+(?:persistente\s+)?é\s+${ptBrObjective(PT_BR_ALL_OBJECT_OPENERS)}`,
		"is",
	),
	new RegExp(
		String.raw`(?:^\s*|[.!?\n]\s*)(?:a|nossa)\s+meta\s+(?:persistente\s+)?é\s+${ptBrObjective(PT_BR_ALL_OBJECT_OPENERS)}`,
		"is",
	),
	/(?:^\s*|[.!?\n]\s*)trate\s+isso\s+como\s+(?:minha|uma)\s+meta(?:\s+persistente)?\s*:\s*(.+)$/is,
	/(?:^\s*|[.!?\n]\s*)(?:eu\s+)?quero\s+isso\s+como\s+(?:minha\s+|uma\s+)?meta(?:\s+persistente)?\s*:\s*(.+)$/is,
	/(?:^\s*|[.!?\n]\s*)continue\s+trabalhando\s+até\s+(?:isso|isto)\s+(?:estar|ficar)\s+(?:completo|conclu[íi]do|pronto)\s*:\s*(.+)$/is,
	/(?:^\s*|[.!?\n]\s*)em\s+vez\s+de\s+[^.!?\n]+,\s*(?:eu\s+)?quero\s+(.+)$/is,
	/(?:^\s*|[.!?\n]\s*)(?:eu\s+)?quero\s+((?:refatorar|reescrever|reconstruir|redesenhar)\b.+)$/is,
] as const;

const STANDALONE_GOAL_AUTHORITY_PATTERNS = [
	// After "goal" require end, whitespace, or non-question punctuation — not a hyphen or "?" — so
	// "this is a goal, use it" authorizes while "this is a goal-oriented design" and "this is a goal?" do not.
	/(?:^\s*|\n\s*|[.!?]\s+)(?:this|that)\s+is\s+(?:now\s+)?a\s+(?:persistent\s+)?goal(?=[\s,.:;!]|$)(?![^.!?\n]*\?)/is,
	/(?:^\s*|\n\s*|[.!?]\s+)(?:this|the|that)\s+task\s+is\s+(?:now\s+)?a\s+(?:persistent\s+)?goal(?=[\s,.:;!]|$)(?![^.!?\n]*\?)/is,
	/(?:^\s*|\n\s*|[.!?]\s+)(?:make|treat)\s+this\s+(?:as\s+)?(?:my\s+|a\s+)?(?:persistent\s+)?goal(?=[\s,.:;!]|$)(?![^.!?\n]*\?)/is,
	/(?:^\s*|\n\s*|[.!?]\s+)(?:make|treat)\s+this\s+task\s+(?:as\s+)?(?:my\s+|a\s+)?(?:persistent\s+)?goal(?=[\s,.:;!]|$)(?![^.!?\n]*\?)/is,
	// pt-BR: "isso é uma meta", "esta tarefa é uma meta", "trate isso como (minha) meta", "transforme isso em uma meta".
	/(?:^\s*|\n\s*|[.!?]\s+)(?:isso|isto)\s+(?:agora\s+)?é\s+(?:agora\s+)?uma\s+meta(?:\s+persistente)?(?=[\s,.:;!]|$)(?![^.!?\n]*\?)/is,
	/(?:^\s*|\n\s*|[.!?]\s+)(?:esta|essa|a)\s+tarefa\s+(?:agora\s+)?é\s+(?:agora\s+)?uma\s+meta(?:\s+persistente)?(?=[\s,.:;!]|$)(?![^.!?\n]*\?)/is,
	/(?:^\s*|\n\s*|[.!?]\s+)trate\s+(?:isso|esta\s+tarefa)\s+como\s+(?:minha\s+|uma\s+)?meta(?:\s+persistente)?(?=[\s,.:;!]|$)(?![^.!?\n]*\?)/is,
	/(?:^\s*|\n\s*|[.!?]\s+)transforme\s+(?:isso|esta\s+tarefa)\s+em\s+(?:minha\s+|uma\s+)?meta(?:\s+persistente)?(?=[\s,.:;!]|$)(?![^.!?\n]*\?)/is,
] as const;

const ABBREVIATION_BOUNDARY_RE =
	/(?:^|\s|\()(?:[a-z]\.(?:[a-z]\.)+|e\.g\.|i\.e\.|p\.s\.|etc\.|vs\.|cf\.|fig\.|ex\.|obs\.|approx\.|mr\.|mrs\.|ms\.|dr\.|prof\.|sr\.|sra\.|st\.|no\.|vol\.|pp\.)$/i;

function isInsideQuotes(text: string, index: number): boolean {
	let inDouble = false;
	let inSingle = false;
	let smartDoubleDepth = 0;
	let guillemetDepth = 0;
	for (let i = 0; i < index; i += 1) {
		const ch = text[i]!;
		if (ch === "\\" && i + 1 < index) {
			i += 1;
			continue;
		}
		if (ch === "\n" && text[i + 1] === "\n") {
			inDouble = false;
			inSingle = false;
			smartDoubleDepth = 0;
			guillemetDepth = 0;
			continue;
		}
		if (ch === '"' && !inSingle) inDouble = !inDouble;
		else if (ch === "'" && !inDouble) {
			const prev = i > 0 ? text[i - 1]! : "";
			const next = i + 1 < text.length ? text[i + 1]! : "";
			if (!inSingle && !/[A-Za-zÀ-ú0-9]/.test(prev)) inSingle = true;
			else if (inSingle && !/[A-Za-zÀ-ú0-9]/.test(next)) inSingle = false;
		} else if (ch === "“") smartDoubleDepth += 1;
		else if (ch === "”" && smartDoubleDepth > 0) smartDoubleDepth -= 1;
		else if (ch === "«") guillemetDepth += 1;
		else if (ch === "»" && guillemetDepth > 0) guillemetDepth -= 1;
	}
	return inDouble || inSingle || smartDoubleDepth > 0 || guillemetDepth > 0;
}

function matchStandaloneGoalAuthority(text: string): { index: number; end: number } | undefined {
	for (const pattern of STANDALONE_GOAL_AUTHORITY_PATTERNS) {
		const globalPattern = new RegExp(pattern.source, `${pattern.flags}g`);
		for (const match of text.matchAll(globalPattern)) {
			const matchIndex = match.index ?? 0;
			if (text[matchIndex] === "." && ABBREVIATION_BOUNDARY_RE.test(text.slice(0, matchIndex + 1))) {
				continue;
			}
			const end = matchIndex + match[0].length;
			if (isInsideQuotes(text, end)) continue;
			return { index: matchIndex, end };
		}
	}
	return undefined;
}

const STANDALONE_GOAL_FILLER =
	/^(?:use it|please|now|ok|okay|thanks|go|do it|por favor|agora|obrigad[oa]|vai|pode ir|fa[çc]a isso)(?:[.!?])?$/i;

const STANDALONE_GOAL_PROCESS_PHRASES = [
	/\bby the way\b/gi,
	/\bi(?:'m| am) handing (?:(?:this|it) )?over(?: to you)?\b/gi,
	/\bhand(?:ing)? (?:(?:this|it) )?over(?: to you)?\b/gi,
	/\buse max(?:imum)? \d+ sub[-\s]?agents?\b/gi,
	/\byou are (?:the )?(?:orchestrator|reviewer|team lead)(?:(?:\s+and|\s*,)\s*(?:also\s+)?(?:the\s+)?(?:orchestrator|reviewer|team lead))*\b/gi,
	/\bhelp you deliver\b/gi,
	/\b(?:orchestrator|reviewer|team lead)\b/gi,
] as const;

/** Raised when text unambiguously states a token-budget directive but the amount cannot be resolved
 * to an exact positive integer. Callers must let this propagate as a loud, explicit failure instead
 * of falling back to an unbounded goal. */
export class GoalTokenBudgetParseError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GoalTokenBudgetParseError";
	}
}

const TOKEN_UNIT_MULTIPLIERS: Record<string, number> = {
	k: 1_000,
	thousand: 1_000,
	m: 1_000_000,
	million: 1_000_000,
};

/**
 * Resolve a matched numeral into a plain integer, disambiguating a thousands separator from a
 * decimal point. Comma is never a decimal point in this grammar, so any comma-grouped digits
 * (e.g. "5,000") are treated as a separator. A dot is genuinely ambiguous ("1.5" vs "1.000.000"),
 * so it is only treated as a separator when the exactly-3-digit group repeats (e.g. "1.000.000");
 * a single dot group falls back to a literal decimal (e.g. "1.5", or "1.000" read as 1).
 */
function normalizeTokenNumeral(raw: string): number | undefined {
	// The caller's capture regex allows "," "_" "." to continue a numeral (they can be internal
	// separators), so it greedily swallows a trailing one that is NOT followed by more digits — e.g.
	// the sentence-ending "." after a dot-grouped "1.000.000." A separator is only ever meaningful
	// between digits, so a trailing one is always incidental punctuation; drop it before classifying.
	const compact = raw.replace(/_/g, "").replace(/[,.]+$/, "");
	if (/^[0-9]+$/.test(compact)) return Number(compact);
	if (/^[0-9]{1,3}(,[0-9]{3})+\.[0-9]+$/.test(compact)) return Number(compact.replace(/,/g, ""));
	if (/^[0-9]{1,3}(,[0-9]{3})+$/.test(compact)) return Number(compact.replace(/,/g, ""));
	if (/^[0-9]{1,3}(\.[0-9]{3}){2,}$/.test(compact)) return Number(compact.replace(/\./g, ""));
	if (/^[0-9]+\.[0-9]+$/.test(compact)) return Number(compact);
	return undefined;
}

function parsePositiveTokenCount(raw: string, unit: string | undefined): number | undefined {
	const value = normalizeTokenNumeral(raw);
	if (value === undefined) return undefined;
	const multiplier = unit ? (TOKEN_UNIT_MULTIPLIERS[unit.toLowerCase()] ?? 1) : 1;
	const tokens = value * multiplier;
	return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}

const TOKEN_BUDGET_PATTERNS = [
	/\btoken\s+budget\s*(?:of|is|:|=)?\s*([0-9][0-9,_.]*)(?:\s*(thousand|million|k|m)\b)?/i,
	/\b([0-9][0-9,_.]*)(?:\s*(thousand|million|k|m)\b)?\s*(?:token|tokens)\s+budget\b/i,
	/\bbudget\s*(?:of|is|:|=)?\s*([0-9][0-9,_.]*)(?:\s*(thousand|million|k|m)\b)?\s*(?:token|tokens)\b/i,
] as const;

/**
 * Scan `text` for one explicit token-budget directive. When `trailingOnly` is set, a match only
 * counts if it runs to the end of `text` (ignoring closing punctuation/whitespace) — used to scan
 * inside a captured goal objective, where a budget-shaped phrase embedded mid-sentence usually
 * describes the task's subject matter (e.g. a constant being edited in code), not the agent's own
 * execution ceiling, whereas a trailing clause ("... with a 40k token budget.") is a real directive.
 */
function scanTokenBudget(text: string, options: { trailingOnly: boolean }): number | undefined {
	for (const pattern of TOKEN_BUDGET_PATTERNS) {
		const match = pattern.exec(text);
		if (!match) continue;
		if (options.trailingOnly) {
			const tail = text.slice(match.index + match[0].length);
			if (!/^[.!?]?\s*$/.test(tail)) continue;
		}
		const tokens = parsePositiveTokenCount(match[1], match[2]);
		if (tokens === undefined) {
			throw new GoalTokenBudgetParseError(
				`Token budget phrase "${match[0].trim()}" could not be parsed into an exact token ceiling.`,
			);
		}
		return tokens;
	}
	return undefined;
}

/**
 * Parse an explicit token-budget directive from `text`. When `objective` locates a captured goal
 * objective within `text`, a budget-shaped phrase found INSIDE it only counts when it is the
 * trailing clause of the objective; text outside the objective (the prefix/suffix around it) is
 * scanned without that restriction. This keeps a genuine directive ("... with a 40k token budget.")
 * working while refusing to adopt a number that is merely part of the task's own subject matter
 * ("raise the model token budget of 4096 ... to 8192").
 */
export function parseRequestedTokenBudget(
	text: string,
	objective?: { start: number; end: number },
): number | undefined {
	if (!objective) return scanTokenBudget(text, { trailingOnly: false });
	const outside = `${text.slice(0, objective.start)} ${text.slice(objective.end)}`;
	const outsideBudget = scanTokenBudget(outside, { trailingOnly: false });
	if (outsideBudget !== undefined) return outsideBudget;
	return scanTokenBudget(text.slice(objective.start, objective.end), { trailingOnly: true });
}

/**
 * Recognize explicit persistence language: the instant path, a code fact that needs no call. Discussion ABOUT goal
 * mechanics returns undefined here. What these phrases do not recognize is not decided by them: a message that asks for
 * an outcome to be pursued until it is reached, in any other wording, is judged by System One (`owner-goal-intent.ts`).
 */
function standaloneGoalRemainder(text: string): string | undefined {
	const match = matchStandaloneGoalAuthority(text);
	if (!match) return undefined;
	return text
		.slice(match.end)
		.replace(/^[\s,.:;!?-]+/, "")
		.replace(/^(?:and|then|so)\s+/i, "")
		.trim();
}

function remainderWithoutBudgetPhrase(remainder: string): string {
	let next = remainder;
	for (const pattern of TOKEN_BUDGET_PATTERNS) {
		next = next.replace(pattern, " ");
	}
	return next
		.replace(/\b(?:with|of|is|a|the|:|=)\b/gi, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function remainderWithoutProcessPhrases(remainder: string): string {
	let next = remainder;
	for (const pattern of STANDALONE_GOAL_PROCESS_PHRASES) {
		next = next.replace(pattern, " ");
	}
	return next
		.replace(/\b(?:with|of|is|a|the|to|and|also|you|i|i'm|:|=)\b/gi, " ")
		.replace(/[.,:;!?]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function isClassificationRemainder(remainder: string): boolean {
	if (!remainder || STANDALONE_GOAL_FILLER.test(remainder)) return true;
	const leftover = remainderWithoutProcessPhrases(remainder);
	if (!leftover || STANDALONE_GOAL_FILLER.test(leftover)) return true;
	try {
		if (parseRequestedTokenBudget(remainder) === undefined) return false;
	} catch {
		return false;
	}
	const afterBudget = remainderWithoutBudgetPhrase(leftover);
	return afterBudget.length === 0 || STANDALONE_GOAL_FILLER.test(afterBudget);
}

const ANAPHORIC_GOAL_REFERENCE = /\b(?:it|this|that|everything|all of it|the above)\b/i;
const CONCRETE_TASK_TARGET =
	/`[^`]+`|https?:\/\/|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|\b[A-Za-z0-9_-]+\.(?:ts|tsx|js|mjs|cjs|json|md|rs|py|go|sql|yml|yaml|toml|css|html)\b/i;
const GENERIC_CONTINUATION_WORDS =
	/\b(?:it|this|that|these|those|everything|anything|something|nothing|all|above|below|same|such|do|does|did|done|make|fix|finish|complete|handle|implement|build|run|check|test|verify|ship|keep|get|work|continue|proceed|deliver|ensure|review|audit|update|apply|resolve|stop|stopping|ask|asking|confirm|confirming|report|reporting|back|without|until|before|after|for|from|on|in|at|by|as|into|with|or|but|if|when|while|then|so|also|still|only|just|now|here|there|very|well|fully|properly|carefully|cleanly|completely|thoroughly|really|please|can|could|would|should|will|must|need|needs|want|sure)\b/gi;

function isAnaphoricGoalRemainder(remainder: string): boolean {
	if (!ANAPHORIC_GOAL_REFERENCE.test(remainder) || CONCRETE_TASK_TARGET.test(remainder)) return false;
	const leftover = remainderWithoutBudgetPhrase(remainderWithoutProcessPhrases(remainder))
		.replace(GENERIC_CONTINUATION_WORDS, " ")
		.replace(/\s+/g, " ")
		.trim();
	return !leftover || leftover.split(" ").length <= 1;
}

function combinePriorWithOwnerNote(prior: string, note: string): string {
	const suffix = `\n\nOwner note: ${note}`;
	const combined = `${prior}${suffix}`;
	if (combined.length <= MAX_GOAL_OBJECTIVE_LENGTH) return combined;
	if (suffix.length < MAX_GOAL_OBJECTIVE_LENGTH) {
		const room = MAX_GOAL_OBJECTIVE_LENGTH - suffix.length;
		return `${prior.slice(0, room).trimEnd()}${suffix}`;
	}
	return combined.slice(0, MAX_GOAL_OBJECTIVE_LENGTH).trimEnd();
}

function userMessageText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(block): block is { type: "text"; text: string } =>
				isNonNullObject(block) &&
				"type" in block &&
				block.type === "text" &&
				"text" in block &&
				typeof block.text === "string",
		)
		.map((block) => block.text)
		.join("")
		.trim();
}

/** Latest owner prompt that is not the current classification phrase itself. */
export function priorUserPromptText(
	messages: readonly { role: string; content?: unknown }[],
	currentText: string,
): string | undefined {
	const current = currentText.trim();
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "user") continue;
		const text = userMessageText(message.content);
		if (!text || text === current) continue;
		return text;
	}
	return undefined;
}

/**
 * Which goal language `text` uses and the objective it names, without reading a token budget (so it never throws): undefined
 * when `text` states no goal; an empty match when it states one with no objective (a standalone phrase with no prior prompt).
 */
function matchExplicitChatGoal(
	text: string,
	priorUserText: string | undefined,
): { readonly objective?: string; readonly objectiveSpan?: { start: number; end: number } } | undefined {
	for (const pattern of EXPLICIT_GOAL_PATTERNS) {
		const match = pattern.exec(text);
		const rawObjective = match?.[1];
		const objective = rawObjective?.trim();
		if (!match || !objective || objective.length > MAX_GOAL_OBJECTIVE_LENGTH) continue;
		// rawObjective is always a suffix of match[0] (every pattern's first group runs to `$`), so its start
		// offset in `text` is match[0]'s length minus its own length.
		const objectiveSpan = {
			start: match.index + (match[0].length - (rawObjective?.length ?? 0)),
			end: match.index + match[0].length,
		};
		return { objective, objectiveSpan };
	}
	const remainder = standaloneGoalRemainder(text);
	if (remainder === undefined) return undefined;
	const inline = remainder && !isClassificationRemainder(remainder) ? remainder : undefined;
	const prior = priorUserText?.trim();
	const hasPrior = Boolean(prior && prior !== text.trim() && prior.length <= MAX_GOAL_OBJECTIVE_LENGTH);
	const objective =
		inline && hasPrior && isAnaphoricGoalRemainder(inline)
			? combinePriorWithOwnerNote(prior!, inline)
			: inline && inline.length <= MAX_GOAL_OBJECTIVE_LENGTH
				? inline
				: hasPrior
					? prior
					: undefined;
	return objective ? { objective } : {};
}

export function parseExplicitChatGoal(text: string, priorUserText?: string): ExplicitChatGoal | undefined {
	const match = matchExplicitChatGoal(text, priorUserText);
	if (!match) return undefined;
	// A budget phrase that cannot be parsed throws even when no objective was found.
	const tokenBudget = parseRequestedTokenBudget(text, match.objectiveSpan);
	if (!match.objective) return undefined;
	return { objective: match.objective, ...(tokenBudget !== undefined ? { tokenBudget } : {}) };
}

/**
 * The explicit chat goal an owner's message starts. Whether it starts one, and its token budget, come only from
 * `authority`, which `parseExplicitGoalStartAuthority` read from the owner's typed words: a pasted "set a goal: ..." starts
 * nothing and a pasted budget sets none. The objective is read from the whole `text`, so a typed "set a goal: implement
 * the spec below" keeps the pasted spec it points at. Without a paste this is `parseExplicitChatGoal(text, priorUserText)`.
 */
export function ownerChatGoal(
	text: string,
	authority: ExplicitGoalStartAuthority | undefined,
	priorUserText: string | undefined,
): ExplicitChatGoal | undefined {
	if (!authority) return undefined;
	const objective = matchExplicitChatGoal(text, priorUserText)?.objective;
	if (!objective) return undefined;
	return { objective, ...(authority.tokenBudget !== undefined ? { tokenBudget: authority.tokenBudget } : {}) };
}

/** Exact owner authority for model-supplied token budgets; ordinary work carries no budget authority. */
export function parseExplicitGoalStartAuthority(text: string): ExplicitGoalStartAuthority | undefined {
	const goal = parseExplicitChatGoal(text);
	if (goal) return goal.tokenBudget === undefined ? {} : { tokenBudget: goal.tokenBudget };
	if (!matchStandaloneGoalAuthority(text)) return undefined;
	const tokenBudget = parseRequestedTokenBudget(text);
	return tokenBudget === undefined ? {} : { tokenBudget };
}
