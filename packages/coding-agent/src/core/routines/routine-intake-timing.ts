/**
 * Host-owned timing of routine intake. The extraction model only fills constrained timing slots; the host reads the
 * owner's own message with a fixed positional grammar (English, Portuguese and Spanish tables) over a closed
 * vocabulary, derives the schedule, its lifetime, its CI outcomes and its zone from the stated words alone, fills the
 * parts the owner left open with fixed defaults it announces, and compiles the executable schedule. Every slot must
 * equal what the words state. A word of the timing excerpt that no construct or filler of a language reads, a timing
 * construct or word of the excerpts' sentences outside both excerpts, and a sentence that only modifies the timing
 * refuse, with a reason the owner is told. The model never chooses an hour, a cron rule, an instant or a zone.
 */
import { StringEnum } from "@caupulican/pi-ai/typebox-helpers";
import { type Static, Type } from "typebox";
import {
	CI_TERMINAL_CONCLUSIONS,
	GITHUB_THREAD_EVENT_KINDS,
	type GithubThreadEventKind,
	githubBranchName,
	githubLogin,
} from "../events/host-event-contract.ts";
import {
	HOST_EVENT_LISTENER_LIMITS,
	type HostEventScopeKey,
	hostEventListenerRefusal,
} from "../events/host-event-kinds.ts";
import { type OwnerWords, ownerShownRegions } from "../learning/owner-evidence-ledger.ts";
import {
	canonicalCalendarTimeZone,
	MAX_CALENDAR_TIME_ZONE_CHARS,
	nextCalendarSlotAfter,
	zoneFormat,
} from "./calendar-schedule.ts";
import {
	ciEventSchema,
	MAX_ROUTINE_INTAKE_TEXT_CHARS,
	parseRoutineScheduleInput,
	type RoutineScheduleInput,
} from "./routine-contract.ts";
import {
	ANCHORS,
	type CiOutcome,
	INTERVAL_UNITS,
	type IntervalUnit,
	LANGUAGES,
	type Language,
	ORDINARY_CITIES,
	PARTS_OF_DAY,
	type PartOfDay,
	ZONE_ABBREVIATIONS,
} from "./routine-intake-vocabulary.ts";

const MINUTE_MS = 60_000;
export const MIN_INTAKE_INTERVAL_MS = 15 * MINUTE_MS;
const DAY_MS = 86_400_000;
/** Start window of a slot whose hour the host chose: a run that cannot start within it is skipped, not run late. */
export const INTAKE_DEFAULT_LATENESS_MS = 30 * MINUTE_MS;
/** A one-time request must lie at least this far ahead when it is compiled, and at most a year ahead. */
const MIN_ONCE_LEAD_MS = MINUTE_MS;
const MAX_ONCE_LEAD_MS = 366 * DAY_MS;
/** A refusal reason quotes at most this many characters of the owner's words at a time. */
const MAX_QUOTED_CHARS = 60;
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
/** Fixed hours for a named part of the day; the notice states which one was used. */
const PART_OF_DAY_HOUR: Readonly<Record<PartOfDay, number>> = {
	morning: 9,
	noon: 12,
	afternoon: 15,
	evening: 18,
	night: 21,
};
/** The hour of a recurring or one-time request that names no time and no part of the day. */
const DEFAULT_HOUR = 9;
const INTERVAL_UNIT_MS: Readonly<Record<IntervalUnit, number>> = {
	minute: MINUTE_MS,
	hour: 60 * MINUTE_MS,
	day: DAY_MS,
	week: 7 * DAY_MS,
};
const timeField = Type.Optional(
	Type.String({
		pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$",
		description: "HH:MM on a 24-hour clock, only when the owner stated the time of day.",
	}),
);
const partOfDayField = Type.Optional(
	StringEnum(PARTS_OF_DAY, {
		description: "Only when the owner named a part of the day and no time.",
	}),
);
const timeZoneField = Type.Optional(
	Type.String({
		minLength: 1,
		maxLength: MAX_CALENDAR_TIME_ZONE_CHARS,
		description: "IANA zone, only when the quoted timing words name a zone or a city for the time.",
	}),
);
/** The constrained timing slots the extraction model may fill; never a cron rule or an instant. */
export const intakeTimingSchema = Type.Union([
	Type.Object(
		{
			kind: Type.Literal("interval"),
			every: Type.Integer({ minimum: 1, maximum: 10_000 }),
			unit: StringEnum(INTERVAL_UNITS),
			window: Type.Optional(
				Type.Object(
					{
						start: Type.String({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" }),
						end: Type.String({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" }),
					},
					{ additionalProperties: false },
				),
			),
			timeZone: timeZoneField,
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("daily"),
			time: timeField,
			partOfDay: partOfDayField,
			days: Type.Optional(
				Type.Array(StringEnum(WEEKDAYS), {
					minItems: 1,
					maxItems: 7,
					uniqueItems: true,
					description:
						"Only the days the owner named. Leave it out when no day was named: daily wording and a recurring part of the day run on all seven days.",
				}),
			),
			timeZone: timeZoneField,
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("monthly"),
			day: Type.Integer({ minimum: 1, maximum: 31 }),
			time: timeField,
			partOfDay: partOfDayField,
			timeZone: timeZoneField,
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("once"),
			date: Type.String({
				pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$",
				description: "YYYY-MM-DD in the owner's zone, from the message's sentAt.",
			}),
			time: timeField,
			partOfDay: partOfDayField,
			timeZone: timeZoneField,
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("event"),
			conclusions: Type.With(ciEventSchema.properties.conclusions, {
				description:
					"Every outcome the owner named; finishing or ending names all of them. Leave it out when the owner named only failure.",
			}),
			workflowPath: Type.With(ciEventSchema.properties.workflowPath, {
				description:
					"Only when the owner named a workflow file (such as ci.yml): .github/workflows/ followed by that file name. Leave it out otherwise.",
			}),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("github"),
			kinds: Type.Array(StringEnum(GITHUB_THREAD_EVENT_KINDS), {
				minItems: 1,
				maxItems: GITHUB_THREAD_EVENT_KINDS.length,
				uniqueItems: true,
				description:
					"Every GitHub occurrence the owner named: a comment, a review comment (on a line of code), a submitted review, a review requested from the signed-in login, an assignment to it, a merge or a close.",
			}),
			pullRequest: Type.Optional(
				Type.Integer({ minimum: 1, description: "Only when the owner wrote the number (#12, PR 12)." }),
			),
			branch: Type.Optional(
				Type.String({
					minLength: 1,
					maxLength: 255,
					description: "Only when the owner wrote a branch name right after the word branch.",
				}),
			),
			ownPullRequests: Type.Optional(
				Type.Literal(true, { description: "Only when the owner said their own pull requests (my PR)." }),
			),
			authors: Type.Optional(
				Type.Array(Type.String({ minLength: 1, maxLength: 44 }), {
					minItems: 1,
					maxItems: HOST_EVENT_LISTENER_LIMITS.maxAuthors,
					uniqueItems: true,
					description: "Only logins the owner wrote after @, without the @.",
				}),
			),
		},
		{ additionalProperties: false },
	),
]);
export type IntakeTiming = Static<typeof intakeTimingSchema>;
/** How long the owner wants a request to keep running, as the extraction model read it; omitted means standing. */
export const INTAKE_LIFETIMES = ["until_condition", "next_time_only"] as const;
export type IntakeLifetime = (typeof INTAKE_LIFETIMES)[number];
/** The end the host gives a conditional or one-time watch that names none, stated to the owner. */
export const INTAKE_WATCH_LIFETIME_MS = 14 * DAY_MS;
/** A compiled intake schedule: what runs, how the owner reads it, and which parts the host chose. */
export interface CompiledIntakeTiming {
	readonly schedule: RoutineScheduleInput;
	/** Plain cadence in the routine's own zone, never a cron rule or a UTC instant. */
	readonly cadence: string;
	/** Parts the owner left open that the host filled with its fixed defaults, in plain words. */
	readonly defaults: readonly string[];
	/** For a request meant only until something happens: the end the owner stated, in their own words. */
	readonly endCondition?: string;
}
/**
 * Why the host did not compile a request, for the owner's notice: it names the owner's words the host could not place
 * or schedule, each quote whitespace-collapsed, without NUL and cut to a few words.
 */
export interface IntakeTimingRefusal {
	readonly refused: string;
}
/** Original offsets of a grounded excerpt, end exclusive. */
export interface IntakeTextSpan {
	readonly start: number;
	readonly end: number;
}
export interface IntakeTimingContext {
	/**
	 * The owner's complete original message with its pasted ranges: the host reads the timing from its stated words,
	 * never from the excerpt alone.
	 */
	readonly owner: OwnerWords;
	/** Where the grounded timing excerpt lies in the owner's text. */
	readonly when: IntakeTextSpan;
	/** Where the grounded instruction excerpt lies in the owner's text. */
	readonly instruction: IntakeTextSpan;
	/** When the owner sent the message: relative dates are read from it. */
	readonly sentAt: number;
	readonly now: number;
	readonly hostTimeZone: string;
	/**
	 * The workflow paths this session's CI source watches, as its attempts carry them. Absent when no reader reaches
	 * intake: then a request naming a workflow file is refused.
	 */
	readonly workflowPaths?: readonly string[];
}
/**
 * Compiles the slots when the owner's stated words, read by the host grammar, yield exactly the schedule, lifetime, CI
 * outcomes and zone the slots describe; otherwise the refusal the owner is told, and the request is dropped before any
 * judgment. Every language whose tables read the whole timing excerpt must compile the same schedule.
 */
export function compileIntakeTiming(
	timing: IntakeTiming,
	context: IntakeTimingContext,
	lifetime?: IntakeLifetime,
): CompiledIntakeTiming | IntakeTimingRefusal {
	const when = context.owner.text.slice(context.when.start, context.when.end);
	const tokens = tokenize(context.owner);
	const span = excerptSpan(tokens, context.when);
	if (!span) return { refused: placeReason(when) };
	let agreed: CompiledIntakeTiming | undefined;
	let closest: Unread | undefined;
	for (const language of LANGUAGES) {
		const result = compileIn({ language, tokens, span, timing, context, lasts: lifetime, when });
		if ("unread" in result) {
			if (!closest || result.unread.length < closest.unread.length) closest = result;
			continue;
		}
		if ("refused" in result) return result;
		if (agreed && JSON.stringify(agreed) !== JSON.stringify(result))
			return { refused: `the host reads ${quoted(when)} in more than one way` };
		agreed = result;
	}
	if (agreed) return agreed;
	if (closest?.refused !== undefined) return { refused: exactReason(closest.refused) };
	return { refused: placeReason(tokenWords(context.owner.text, closest?.unread ?? [])) };
}
/**
 * Whether the owner's stated (not shown) words carry timing the host grammar can compile: a construct of any of its
 * languages that a schedule derives from, a CI subject together with an outcome word, or a GitHub subject together with
 * an occurrence word. Every compile derives from
 * such a construct or such words of the same parse, so a message for which it is false can never compile a request
 * and buys no extraction.
 */
export function statesIntakeTiming(owner: OwnerWords): boolean {
	const tokens = tokenize(owner);
	const everywhere = { first: 0, last: tokens.length };
	return LANGUAGES.some(
		(language) =>
			parseTokens(tokens, language).some(
				(construct) => SCHEDULE_TYPES.has(construct.type) || (construct.type === "part" && construct.recurring),
			) ||
			readsCi(language, tokens, everywhere) ||
			readsGithub(language, owner.text, tokens, everywhere),
	);
}

/** An enclosed task is usable only when a windowed interval leaves actual work words in it. */
export function enclosedIntakeInstructionHasWork(owner: OwnerWords, instruction: IntakeTextSpan): boolean {
	const tokens = tokenize(owner);
	const span = excerptSpan(tokens, instruction);
	if (!span) return false;
	return LANGUAGES.some((language) => {
		const constructs = parseTokens(tokens, language);
		if (!constructs.some((item) => item.type === "interval") || !constructs.some((item) => item.type === "window"))
			return false;
		const covered = new Uint8Array(tokens.length);
		for (const item of constructs) covered.fill(1, item.start, item.end);
		for (let index = span.first; index < span.last; ) {
			if (covered[index]) {
				index++;
				continue;
			}
			const filler = freePhrase(tokens, index, span.last, language.fillers, covered);
			if (filler === undefined) return true;
			index = filler;
		}
		return false;
	});
}
// ---------------------------------------------------------------------------------------------------------------
// Reading one language
interface Reading {
	readonly language: Language;
	readonly tokens: readonly Token[];
	readonly span: TokenSpan;
	readonly timing: IntakeTiming;
	readonly context: IntakeTimingContext;
	readonly lasts: IntakeLifetime | undefined;
	/** The timing excerpt as the owner wrote it. */
	readonly when: string;
}
/** How long a request runs, as its words state it. */
type Lifetime = "standing" | "until" | "next" | "once";
/** The timing excerpt's tokens a language leaves unread, with the words of a refusal construct it read there. */
interface Unread {
	readonly unread: readonly Token[];
	readonly refused?: string;
}
/** An until-construct of the excerpts' sentences and the end of the words it states. */
interface StatedUntil {
	readonly construct: Construct;
	readonly end: number;
}
/**
 * One language's compile, or the timing excerpt's words its tables leave unread. The excerpt reads only when each of
 * its tokens is a construct, a filler, the stated end after an until-word, instruction words, or, for a CI watch, a CI
 * subject, outcome, lifetime word or watch filler. Then every construct of the sentences of both excerpts must lie in
 * the timing excerpt or, as one that only describes the work, in the instruction; every timing word there must lie in
 * an excerpt; and another sentence made only of timing and fillers ("At 9pm.", "Except Fridays.") refuses.
 */
function compileIn(reading: Reading): CompiledIntakeTiming | IntakeTimingRefusal | Unread {
	const { language, tokens, span, timing, context } = reading;
	const text = context.owner.text;
	const watch = timing.kind === "event" ? "ci" : timing.kind === "github" ? "github" : undefined;
	// A pull request number, branch name or login a GitHub watch names is that name, never timing.
	const github = watch === "github" ? githubMentions(language, text, tokens) : undefined;
	const constructs = parseTokens(tokens, language).filter(
		(construct) => !github?.named.subarray(construct.start, construct.end).includes(1),
	);
	// Overlapping owner excerpts may include work words; a table that cannot read the cadence is not a competing reading.
	if (
		timing.kind === "interval" &&
		!constructs.some((construct) => construct.type === "interval" || construct.type === "weekly")
	)
		return { unread: [tokens[span.first]!] };
	const instruction = excerptSpan(tokens, context.instruction);
	const sentences = new Set<number>();
	for (const excerpt of [span, instruction])
		if (excerpt)
			for (let index = excerpt.first; index < excerpt.last; index++) sentences.add(tokens[index]!.sentence);
	const within = (index: number, excerpt: TokenSpan | undefined) =>
		excerpt !== undefined && index >= excerpt.first && index < excerpt.last;
	const holds = (construct: Construct, excerpt: TokenSpan | undefined) =>
		excerpt !== undefined && construct.start >= excerpt.first && construct.end <= excerpt.last;
	const covered = new Uint8Array(tokens.length);
	for (const construct of constructs) covered.fill(1, construct.start, construct.end);
	const untils: StatedUntil[] = [];
	const tail = new Uint8Array(tokens.length);
	for (const construct of constructs) {
		if (construct.type !== "until" || !sentences.has(tokens[construct.start]!.sentence)) continue;
		const end = untilEnd(tokens, construct, context.instruction.start);
		tail.fill(1, construct.end, end);
		untils.push({ construct, end });
	}
	// A workflow file a CI watch's timing excerpt names before any until-word is read as that name, never as timing.
	const workflows =
		watch === "ci"
			? workflowMentions(text, tokens).filter(
					(mention) => mention.first >= span.first && mention.last <= span.last && !tail[mention.first],
				)
			: [];
	const mentions = (github?.mentions ?? []).filter(
		(mention) => mention.first >= span.first && mention.last <= span.last && !tail[mention.first],
	);
	const named = new Uint8Array(tokens.length);
	for (const mention of [...workflows, ...mentions]) named.fill(1, mention.first, mention.last);
	const vocabulary = watch === undefined ? language.fillers : watchVocabulary(language, watch);
	const unread: Token[] = [];
	for (let index = span.first; index < span.last; ) {
		if (covered[index] || tail[index] || named[index] || within(index, instruction)) {
			index++;
			continue;
		}
		const end = freePhrase(tokens, index, span.last, vocabulary, covered);
		if (end === undefined) unread.push(tokens[index]!);
		index = end ?? index + 1;
	}
	if (unread.length > 0) {
		// "twice a day": the wording this language cannot schedule names the reason better than the word it left unread.
		const refused = constructs.find((construct) => construct.type === "refusal" && holds(construct, span));
		return { unread, ...(refused ? { refused: constructWords(text, tokens, refused) } : {}) };
	}
	const stated: Construct[] = [];
	let refusal: Construct | undefined;
	let misplaced: Construct | undefined;
	for (const construct of constructs) {
		if (construct.type === "until" || !sentences.has(tokens[construct.start]!.sentence)) continue;
		// The stated end is words the host keeps, never timing it reads: a construct after an until-word refuses.
		const own = !tail[construct.start] && holds(construct, span);
		if (own && construct.type !== "refusal") stated.push(construct);
		else if (own || !holds(construct, instruction) || !describesWork(construct)) {
			if (construct.type === "refusal") refusal ??= construct;
			else misplaced ??= construct;
		}
	}
	if (refusal) return { refused: exactReason(constructWords(text, tokens, refusal)) };
	if (misplaced) return { refused: placeReason(constructWords(text, tokens, misplaced)) };
	const watchWords = watch === undefined ? undefined : watchWordsOf(language, watch);
	const stray: Token[] = [];
	for (const [index, token] of tokens.entries())
		if (
			sentences.has(token.sentence) &&
			!covered[index] &&
			!tail[index] &&
			!within(index, span) &&
			!within(index, instruction) &&
			!github?.named[index] &&
			(isAnchor(token) || watchWords?.has(token.text) === true)
		)
			stray.push(token);
	if (stray.length > 0) return { refused: placeReason(tokenWords(text, stray)) };
	const modifier = modifierSentence(language, tokens, constructs, covered, sentences, watch);
	if (modifier) return { refused: placeReason(spanText(text, tokens, modifier)) };
	if (untils.length > 1) return { refused: exactReason(reading.when) };
	if (timing.kind === "event") return compileEvent(reading, timing, stated, untils[0], workflows);
	if (timing.kind === "github") {
		if (github?.invalid) return { refused: github.invalid };
		return compileGithub(reading, timing, stated, untils[0], mentions);
	}
	return compileCalendar(reading, timing, stated, untils[0]);
}
/** A workflow file the owner named ("ci.yml", "release-please.yaml"): its tokens, end exclusive, and its name. */
interface WorkflowMention {
	readonly first: number;
	readonly last: number;
	/** The file name as written, lowercase. */
	readonly name: string;
}
/**
 * Workflow file names in the owner's stated words: a `yml`/`yaml` token after a period, with the letters and digits
 * joined to it by nothing, `-`, `_` or `.` before it, and nothing joined after it.
 */
function workflowMentions(text: string, tokens: readonly Token[]): WorkflowMention[] {
	const joined = (left: Token, right: Token) =>
		left.run === right.run && /^[-_.]?$/u.test(text.slice(left.end, right.start));
	const mentions: WorkflowMention[] = [];
	for (let index = 1; index < tokens.length; index++) {
		const token = tokens[index]!;
		if ((token.text !== "yml" && token.text !== "yaml") || text.slice(tokens[index - 1]!.end, token.start) !== ".")
			continue;
		if (!joined(tokens[index - 1]!, token)) continue;
		const following = tokens[index + 1];
		if (following && joined(token, following)) continue;
		let first = index - 1;
		while (first > 0 && joined(tokens[first - 1]!, tokens[first]!)) first--;
		mentions.push({ first, last: index + 1, name: text.slice(tokens[first]!.start, token.end).toLowerCase() });
	}
	return mentions;
}
/** A pull request number, branch name or login a GitHub watch's owner typed: its tokens, end exclusive. */
interface GithubMention {
	readonly kind: "pullRequest" | "branch" | "author";
	readonly first: number;
	readonly last: number;
	/** The number's digits, the branch name as written, or the login lowercased. */
	readonly value: string;
}
/** Words right before a number that make it a pull request's ("PR 12", "pull request 12"). */
const PULL_REQUEST_WORDS: readonly string[] = ["pr", "pull request"];
/**
 * The names a GitHub watch's owner typed, read from the original text: `#12`, or a number right after a pull request
 * word; a `@login` (letters, digits and inner hyphens); and a branch name right after a branch word, its parts joined
 * by nothing or one of `-_./` (a period ends the sentence, so a dotted name refuses). `named` marks their tokens;
 * `invalid` is the refusal for a typed login or branch GitHub would not accept.
 */
function githubMentions(
	language: Language,
	text: string,
	tokens: readonly Token[],
): { readonly mentions: readonly GithubMention[]; readonly named: Uint8Array; readonly invalid?: string } {
	const mentions: GithubMention[] = [];
	const named = new Uint8Array(tokens.length);
	let invalid: string | undefined;
	const extend = (first: number, joins: RegExp) => {
		let last = first + 1;
		while (
			last < tokens.length &&
			tokens[last]!.run === tokens[first]!.run &&
			joins.test(text.slice(tokens[last - 1]!.end, tokens[last]!.start))
		)
			last++;
		return last;
	};
	const add = (kind: GithubMention["kind"], first: number, last: number, value: string) => {
		mentions.push({ kind, first, last, value });
		named.fill(1, first, last);
	};
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index]!;
		const before = text.charAt(token.start - 1);
		const spaced = /\s/u.test(before);
		const words = (count: number) =>
			tokens
				.slice(Math.max(0, index - count), index)
				.map((entry) => entry.text)
				.join(" ");
		const afterWord = (phrases: readonly string[]) =>
			phrases.some((phrase) => {
				const count = phrase.split(" ").length;
				return index >= count && tokens[index - count]!.run === token.run && words(count) === phrase;
			});
		if (token.kind === "number" && (before === "#" || (spaced && afterWord(PULL_REQUEST_WORDS)))) {
			if (token.text.length <= 9 && Number(token.text) >= 1) add("pullRequest", index, index + 1, token.text);
			else invalid ??= `${quoted(token.text)} is not a pull request number`;
		} else if (before === "@" && (token.kind === "word" || token.kind === "number")) {
			const last = extend(index, /^-$/u);
			const login = text.slice(token.start, tokens[last - 1]!.end);
			try {
				add("author", index, last, githubLogin(login).toLowerCase());
			} catch {
				invalid ??= `${quoted(`@${login}`)} is not a GitHub login`;
			}
			index = last - 1;
		} else if (spaced && afterWord(language.githubBranchWords)) {
			const last = extend(index, /^[-_./]?$/u);
			const branch = text.slice(token.start, tokens[last - 1]!.end);
			try {
				add("branch", index, last, githubBranchName(branch));
			} catch {
				invalid ??= `${quoted(branch)} is not a branch name the host can watch`;
			}
			index = last - 1;
		}
	}
	return { mentions, named, ...(invalid ? { invalid } : {}) };
}
/** The longest listed phrase at `index` ending by `end`, with its value. */
function longestEntry<T>(
	tokens: readonly Token[],
	index: number,
	end: number,
	entries: readonly (readonly [string, T])[],
): readonly [number, T] | undefined {
	let best: readonly [number, T] | undefined;
	for (const [phrase, value] of entries) {
		const parts = phrase.split(" ");
		if (index + parts.length > end || (best !== undefined && index + parts.length <= best[0])) continue;
		if (parts.every((part, offset) => tokens[index + offset]!.text === part)) best = [index + parts.length, value];
	}
	return best;
}
/** A workflow path's file name. */
function workflowFile(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1);
}
/**
 * The workflow path a CI watch's timing excerpt derives: none when it names no workflow file, else the one watched
 * workflow whose file name it names. Refused when it names more than one, when no reader of the watched workflows
 * reaches intake, or when the name is not exactly one watched workflow's.
 */
function watchedWorkflow(
	mentions: readonly WorkflowMention[],
	watched: readonly string[] | undefined,
): { readonly path?: string } | IntakeTimingRefusal {
	const names = new Set(mentions.map((mention) => mention.name));
	if (names.size === 0) return {};
	if (names.size > 1)
		return { refused: `${[...names].map(quoted).join(" and ")} name more than one workflow; a CI watch follows one` };
	const name = [...names][0]!;
	if (watched === undefined)
		return { refused: `the host cannot check workflow names here, so it cannot watch ${quoted(name)}` };
	const files = [...new Set(watched.map(workflowFile))];
	const matches = watched.filter((path) => workflowFile(path).toLowerCase() === name);
	if (matches.length === 1) return { path: matches[0]! };
	if (matches.length > 1)
		return { refused: `${quoted(name)} names more than one watched workflow, so the host cannot tell which` };
	return {
		refused:
			files.length === 0
				? `the host has not yet seen a CI attempt of the workflow this session watches, so it cannot check ${quoted(name)}`
				: `the host watches ${files.map(quoted).join(", ")} for this session, not ${quoted(name)}`,
	};
}
/** Constructs inside the instruction that describe the work rather than schedule it ("summarize last week's PRs"). */
function describesWork(construct: Construct): boolean {
	switch (construct.type) {
		case "date":
		case "todayPart":
		case "refusal":
			return true;
		case "zone":
			return !construct.marked;
		case "part":
		case "days":
			return !construct.recurring;
		default:
			return false;
	}
}
/**
 * The end of the words an until-construct states: the rest of its run, cut where an instruction excerpt that begins
 * after it starts.
 */
function untilEnd(tokens: readonly Token[], until: Construct, instructionStart: number): number {
	const first = tokens[until.start]!;
	const cut = instructionStart > first.start ? instructionStart : Number.POSITIVE_INFINITY;
	let end = until.end;
	while (end < tokens.length && tokens[end]!.run === first.run && tokens[end]!.end <= cut) end++;
	return end;
}
/**
 * Another sentence of the message holding timing and nothing but fillers besides ("At 9pm.", "Not on Fridays.", "Also
 * when it passes."): it modifies a request whose excerpts leave it out.
 */
function modifierSentence(
	language: Language,
	tokens: readonly Token[],
	constructs: readonly Construct[],
	covered: Uint8Array,
	excerpts: ReadonlySet<number>,
	watch: "ci" | "github" | undefined,
): TokenSpan | undefined {
	const timed = new Set(constructs.map((construct) => tokens[construct.start]!.sentence));
	if (watch) for (const token of tokens) if (watchWordsOf(language, watch).has(token.text)) timed.add(token.sentence);
	const vocabulary = watch === undefined ? language.fillers : watchVocabulary(language, watch);
	for (const sentence of timed) {
		if (excerpts.has(sentence)) continue;
		const first = tokens.findIndex((token) => token.sentence === sentence);
		let last = first;
		while (last < tokens.length && tokens[last]!.sentence === sentence) last++;
		let index = first;
		while (index < last) {
			const end = covered[index] ? index + 1 : freePhrase(tokens, index, last, vocabulary, covered);
			if (end === undefined) break;
			index = end;
		}
		if (index === last) return { first, last };
	}
	return undefined;
}
function compileEvent(
	reading: Reading,
	timing: Extract<IntakeTiming, { kind: "event" }>,
	stated: readonly Construct[],
	until: StatedUntil | undefined,
	workflows: readonly WorkflowMention[],
): CompiledIntakeTiming | IntakeTimingRefusal {
	const { language, tokens, when } = reading;
	// A CI watch has no clock, day or zone: any other construct of its excerpt means the owner asked for something else.
	if (stated.some((construct) => construct.type !== "event")) return { refused: exactReason(when) };
	// The workflow is the host's reading of a named file against what it watches; the model's slot must equal it.
	const workflow = watchedWorkflow(workflows, reading.context.workflowPaths);
	if ("refused" in workflow) return workflow;
	if (timing.workflowPath !== workflow.path) return { refused: differsReason(when) };
	const head = watchHead(reading, until);
	if (!readsCi(language, tokens, head)) return { refused: `${quoted(when)} names no CI result the host watches` };
	const lifetime = watchLifetime(reading, stated, until, head);
	if (typeof lifetime !== "string") return lifetime;
	const named = new Set<CiOutcome>();
	for (const outcome of Object.keys(language.outcomes) as CiOutcome[])
		if (language.outcomes[outcome].some((phrase) => spanHas(tokens, head, phrase))) named.add(outcome);
	const conclusions = CI_TERMINAL_CONCLUSIONS.filter(
		(conclusion) => named.has("finish") || (conclusion !== "startup_failure" && named.has(conclusion)),
	);
	const failureOnly = conclusions.length === 1 && conclusions[0] === "failure";
	if (
		(timing.conclusions === undefined ? !failureOnly : !sameMembers(timing.conclusions, conclusions)) ||
		!lifetimeMatches(lifetime, reading.lasts)
	)
		return { refused: differsReason(when) };
	const ending =
		conclusions.length === CI_TERMINAL_CONCLUSIONS.length ? "finishes" : `ends in ${conclusions.join(" or ")}`;
	const subject = `a CI attempt${workflow.path === undefined ? "" : ` of ${workflowFile(workflow.path)}`} of the checked-out revision ${ending}`;
	return withLifetime(
		reading,
		lifetime,
		until,
		{
			kind: "event",
			source: "ci",
			...(timing.conclusions === undefined ? {} : { conclusions: [...conclusions] }),
			...(workflow.path === undefined ? {} : { workflowPath: workflow.path }),
		},
		lifetime === "next" ? `once, the next time ${subject}, then it is removed` : `every time ${subject}`,
		[],
	);
}
/** A watch's words before an until-word: its subject and lifetime words; the words after it are the stated end. */
function watchHead(reading: Reading, until: StatedUntil | undefined): TokenSpan {
	const { span } = reading;
	const untilAt = until?.construct.start ?? span.last;
	return { first: span.first, last: untilAt > span.first && untilAt < span.last ? untilAt : span.last };
}
/** Every time, the next time only (a bare "when" too) or until a stated end: exactly one, as the words state it. */
function watchLifetime(
	reading: Reading,
	stated: readonly Construct[],
	until: StatedUntil | undefined,
	head: TokenSpan,
): Lifetime | IntakeTimingRefusal {
	const { language, tokens, when } = reading;
	let standing = false;
	let next = language.nextWords.some((word) => spanHas(tokens, head, word));
	for (const construct of stated)
		if (construct.type === "event") {
			if (construct.lifetime === "standing") standing = true;
			else next = true;
		}
	if (!standing && !next) return { refused: `${quoted(when)} does not say whether every time or only the next time` };
	if (next && (standing || until)) return { refused: exactReason(when) };
	return until ? "until" : standing ? "standing" : "next";
}

/** How the owner reads each GitHub kind in a cadence. */
const GITHUB_KIND_NAMES: Readonly<Record<GithubThreadEventKind, string>> = {
	"pull-request-comment": "a pull request comment",
	"review-comment": "a review comment",
	"review-submitted": "a submitted review",
	"review-requested": "a review requested from the signed-in GitHub login",
	"issue-assigned": "an assignment to the signed-in GitHub login",
	"pull-request-merged": "a merge",
	"pull-request-closed": "a close without merge",
};

/**
 * A GitHub watch: its kinds from the occurrence words of its excerpt, its pull request, branch and authors only from
 * what the owner typed (`#12`, `PR 12`, `branch name`, `@login`), and "my PR" as the signed-in login's own pull
 * requests. A kind that fires on every thread must be narrowed: unnarrowed it refuses with the listener rule's reason.
 */
function compileGithub(
	reading: Reading,
	timing: Extract<IntakeTiming, { kind: "github" }>,
	stated: readonly Construct[],
	until: StatedUntil | undefined,
	mentions: readonly GithubMention[],
): CompiledIntakeTiming | IntakeTimingRefusal {
	const { language, tokens, when } = reading;
	if (stated.some((construct) => construct.type !== "event")) return { refused: exactReason(when) };
	const head = watchHead(reading, until);
	if (readsCi(language, tokens, head))
		return { refused: `${quoted(when)} names both a CI result and a GitHub occurrence; a watch follows one` };
	// What the cost gate reads, so every compiled GitHub watch is one the gate let through.
	if (!readsGithub(language, reading.context.owner.text, tokens, head))
		return { refused: `${quoted(when)} names no GitHub pull request or issue occurrence the host watches` };
	const kinds = new Set<GithubThreadEventKind>();
	for (let index = head.first; index < head.last; index++) {
		// A typed name ("branch fix-merge") is never an occurrence word.
		if (mentions.some((mention) => index >= mention.first && index < mention.last)) continue;
		const hit = longestEntry(tokens, index, head.last, language.githubKinds);
		if (hit) {
			kinds.add(hit[1]);
			index = hit[0] - 1;
		}
	}
	const kindList = GITHUB_THREAD_EVENT_KINDS.filter((kind) => kinds.has(kind));
	if (kindList.length === 0) return { refused: `${quoted(when)} names no GitHub occurrence the host watches` };
	const lifetime = watchLifetime(reading, stated, until, head);
	if (typeof lifetime !== "string") return lifetime;
	const of = (kind: GithubMention["kind"]) => [
		...new Set(mentions.filter((mention) => mention.kind === kind).map((mention) => mention.value)),
	];
	const [pullRequests, branches, authors] = [of("pullRequest"), of("branch"), of("author").sort()];
	if (pullRequests.length > 1 || branches.length > 1)
		return { refused: `${quoted(when)} names more than one pull request or branch; a GitHub watch follows one` };
	if (authors.length > HOST_EVENT_LISTENER_LIMITS.maxAuthors)
		return { refused: `${quoted(when)} names more than ${HOST_EVENT_LISTENER_LIMITS.maxAuthors} GitHub logins` };
	const pullRequest = pullRequests[0] === undefined ? undefined : Number(pullRequests[0]);
	const branch = branches[0];
	const own = language.githubOwn.some((phrase) => spanHas(tokens, head, phrase));
	const scopes = new Set<HostEventScopeKey>([
		...(pullRequest === undefined ? [] : (["pullRequest"] as const)),
		...(branch === undefined ? [] : (["branch"] as const)),
		...(own ? (["ownPullRequests"] as const) : []),
		...(authors.length ? (["authors"] as const) : []),
	]);
	const refusal = hostEventListenerRefusal("github", kindList, scopes);
	if (refusal) return { refused: `${quoted(when)} ${refusal}` };
	if (
		!sameMembers(timing.kinds, kindList) ||
		timing.pullRequest !== pullRequest ||
		timing.branch !== branch ||
		(timing.ownPullRequests === true) !== own ||
		!sameMembers(
			(timing.authors ?? []).map((login) => login.toLowerCase()),
			authors,
		) ||
		!lifetimeMatches(lifetime, reading.lasts)
	)
		return { refused: differsReason(when) };
	const names = kindList.map((kind) => GITHUB_KIND_NAMES[kind]);
	const where = [
		pullRequest === undefined ? undefined : `on pull request #${pullRequest}`,
		branch === undefined ? undefined : `on the pull request of branch ${branch}`,
		own ? "on a pull request the signed-in GitHub login opened" : undefined,
		authors.length ? `by ${authors.map((login) => `@${login}`).join(", ")}` : undefined,
	].filter((part) => part !== undefined);
	const subject = `GitHub shows ${names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0]}${where.length ? ` ${where.join(" ")}` : ""} in this checkout's repository`;
	return withLifetime(
		reading,
		lifetime,
		until,
		{
			kind: "event",
			source: "github",
			kinds: kindList,
			...(pullRequest === undefined ? {} : { pullRequest }),
			...(branch === undefined ? {} : { branch }),
			...(own ? { ownPullRequests: true as const } : {}),
			...(authors.length ? { authors } : {}),
		},
		lifetime === "next" ? `once, the next time ${subject}, then it is removed` : `every time ${subject}`,
		own
			? [
					`reads the owner's own pull requests as the 50 most recently updated ones the signed-in GitHub login opened, among the repository's 100 most recently updated`,
				]
			: [],
	);
}

function compileCalendar(
	reading: Reading,
	timing: Exclude<IntakeTiming, { kind: "event" | "github" }>,
	stated: readonly Construct[],
	until: StatedUntil | undefined,
): CompiledIntakeTiming | IntakeTimingRefusal {
	const { tokens, context, when } = reading;
	const differs = { refused: differsReason(when) };
	const zones = stated.filter((construct) => construct.type === "zone");
	const derived = derive(stated.filter((construct) => construct.type !== "zone"));
	if (!derived || (derived.kind === "once" && until)) return { refused: exactReason(when) };
	const lifetime: Lifetime = derived.kind === "once" ? "once" : until ? "until" : "standing";
	if (derived.kind !== timing.kind || !lifetimeMatches(lifetime, reading.lasts)) return differs;
	if (derived.kind === "interval" || timing.kind === "interval") {
		if (derived.kind !== "interval" || timing.kind !== "interval") return differs;
		const intervalMs = derived.every * INTERVAL_UNIT_MS[derived.unit];
		if (timing.every * INTERVAL_UNIT_MS[timing.unit] !== intervalMs) return differs;
		if (derived.window) {
			const { from, to } = derived.window;
			if (!from.exact || !to.exact || !timing.window || intervalMs % MINUTE_MS !== 0) return differs;
			const start = `${pad(from.hour)}:${pad(from.minute)}`;
			const end = `${pad(to.hour)}:${pad(to.minute)}`;
			if (start === end || timing.window.start !== start || timing.window.end !== end) return differs;
			const zone = intakeZone(timing.timeZone, zones, context.hostTimeZone, when);
			if (typeof zone !== "string") return zone;
			const everyMinutes = intervalMs / MINUTE_MS;
			if (until || intervalMs < MIN_INTAKE_INTERVAL_MS || everyMinutes > 1440) return { refused: exactReason(when) };
			return withLifetime(
				reading,
				lifetime,
				until,
				{ kind: "calendar", dailyWindow: { start, end, everyMinutes }, timeZone: zone, wakeSession: true },
				`every ${everyMinutes} minutes from ${start} to ${end} (${zone}, end exclusive)`,
				[],
			);
		}
		if (timing.window || timing.timeZone || zones.length > 0) return { refused: exactReason(when) };
		return withLifetime(
			reading,
			lifetime,
			until,
			{ kind: "interval", intervalMs },
			derived.every === 1 ? `every ${derived.unit}` : `every ${derived.every} ${derived.unit}s`,
			[],
		);
	}
	const zone = intakeZone(timing.timeZone, zones, context.hostTimeZone, when);
	if (typeof zone !== "string") return zone;
	const clock = resolveClock(derived, tokens, context.owner.text);
	if (!clock) return { refused: exactReason(when) };
	if (
		(timing.time !== undefined && !clock.readings.includes(timing.time)) ||
		(timing.partOfDay !== undefined &&
			timing.partOfDay !== derived.part &&
			!(timing.partOfDay === "noon" && derived.clock?.noon))
	)
		return differs;
	const at = `${pad(clock.hour)}:${pad(clock.minute)}`;
	const window = clock.defaults.length > 0 ? { maxLatenessMs: INTAKE_DEFAULT_LATENESS_MS } : {};
	if (derived.kind === "monthly") {
		if (timing.kind !== "monthly" || timing.day !== derived.day) return differs;
		return withLifetime(
			reading,
			lifetime,
			until,
			{ kind: "calendar", cron: `${clock.minute} ${clock.hour} ${derived.day} * *`, timeZone: zone, ...window },
			`on day ${derived.day} of every month at ${at} (${zone})${SHORT_MONTHS[derived.day] ?? ""}`,
			clock.defaults,
		);
	}
	if (derived.kind === "daily") {
		const days = timing.kind === "daily" ? intakeDays(derived.days, timing.days) : undefined;
		if (!days) return differs;
		return withLifetime(
			reading,
			lifetime,
			until,
			{ kind: "calendar", cron: `${clock.minute} ${clock.hour} * * ${days.field}`, timeZone: zone, ...window },
			`${days.label} at ${at} (${zone})`,
			clock.defaults,
		);
	}
	if (timing.kind !== "once") return differs;
	const none = { refused: `${quoted(when)} names no time between now and a year ahead` };
	const date = onceDate(derived.date, localDate(context.sentAt, zone));
	if (!date) return none;
	if (isoDate(date) !== timing.date) return differs;
	const instant = nextCalendarSlotAfter(
		{ cron: `${clock.minute} ${clock.hour} ${date.day} ${date.month} *`, timeZone: zone },
		context.now,
	);
	if (
		instant === undefined ||
		!sameDate(localDate(instant, zone), date) ||
		instant < context.now + MIN_ONCE_LEAD_MS ||
		instant > context.now + MAX_ONCE_LEAD_MS
	)
		return none;
	return compiled(
		{
			kind: "once",
			at: instant,
			...(clock.defaults.length > 0 ? { notAfter: instant + INTAKE_DEFAULT_LATENESS_MS } : {}),
		},
		`once on ${timing.date} at ${at} (${zone})`,
		clock.defaults,
		when,
	);
}

/**
 * Cron has no last-day rule, so a day the month may lack is compiled as stated and the months without a run are said
 * in the cadence; "the last day of the month" refuses.
 */
const SHORT_MONTHS: Readonly<Record<number, string>> = {
	29: ", with no run in February outside leap years",
	30: ", with no run in February",
	31: ", with no run in February, April, June, September and November",
};

/**
 * A request meant only until something happens gets the owner's words for that end and a 14-day bound; a one-time CI
 * watch stops after its run or after 14 days. The host cannot watch an end stated in words: the routine keeps them and
 * tells each run.
 */
function withLifetime(
	reading: Reading,
	lifetime: Lifetime,
	until: StatedUntil | undefined,
	schedule: Exclude<RoutineScheduleInput, { kind: "once" }>,
	cadence: string,
	defaults: readonly string[],
): CompiledIntakeTiming | IntakeTimingRefusal {
	const { context, tokens, when } = reading;
	if (lifetime === "standing" || lifetime === "once") return compiled(schedule, cadence, defaults, when);
	const expiresAt = context.now + INTAKE_WATCH_LIFETIME_MS;
	const zone = (schedule.kind === "calendar" ? schedule.timeZone : undefined) ?? context.hostTimeZone;
	const end = `${localStamp(expiresAt, zone)} (${zone})`;
	if (lifetime === "next")
		return schedule.kind !== "event"
			? { refused: exactReason(when) }
			: compiled(
					{ ...schedule, stopAfterFirstRun: true, expiresAt },
					cadence,
					[
						...defaults,
						`stops watching on ${end}, 14 days after the request, if that has not happened, as no end was stated`,
					],
					when,
				);
	if (!until || until.end === until.construct.end) return { refused: exactReason(when) };
	const endCondition = context.owner.text.slice(tokens[until.construct.start]!.start, tokens[until.end - 1]!.end);
	if (endCondition.length > MAX_ROUTINE_INTAKE_TEXT_CHARS) return { refused: LENGTH_REASON };
	const watch = compiled(
		{ ...schedule, expiresAt },
		`${cadence}, for at most 14 days`,
		[
			...defaults,
			`ends on ${end} at the latest, 14 days after the request, since the host cannot watch the end the owner stated; each run is told that end, and the routine ends once a run reports it reached`,
		],
		when,
	);
	return "refused" in watch ? watch : { ...watch, endCondition };
}

/** A standing request omits `lasts`; a one-time calendar request may also say next_time_only. */
function lifetimeMatches(lifetime: Lifetime, lasts: IntakeLifetime | undefined): boolean {
	switch (lifetime) {
		case "standing":
			return lasts === undefined;
		case "until":
			return lasts === "until_condition";
		case "next":
			return lasts === "next_time_only";
		case "once":
			return lasts !== "until_condition";
	}
}

function compiled(
	schedule: RoutineScheduleInput,
	cadence: string,
	defaults: readonly string[],
	when: string,
): CompiledIntakeTiming | IntakeTimingRefusal {
	// The retained request bounds every description.
	if ([cadence, ...defaults].some((text) => text.length > MAX_ROUTINE_INTAKE_TEXT_CHARS))
		return { refused: LENGTH_REASON };
	try {
		return { schedule: parseRoutineScheduleInput(schedule), cadence, defaults };
	} catch {
		return { refused: exactReason(when) };
	}
}

function sameMembers(left: readonly string[], right: readonly string[]): boolean {
	return new Set(left).size === right.length && left.every((item) => right.includes(item));
}

// ---------------------------------------------------------------------------------------------------------------
// Refusal reasons: the owner's notice reads "Could not schedule what reads as a request: <reason> - <instruction>".

const LENGTH_REASON = "its schedule cannot be described within the kept length";

/** The owner's words, whitespace-collapsed, without NUL and cut to {@link MAX_QUOTED_CHARS}, in quotes. */
function quoted(words: string): string {
	const plain = words.replace(/\0/gu, "").replace(/\s+/gu, " ").trim();
	return `"${plain.length <= MAX_QUOTED_CHARS ? plain : `${plain.slice(0, MAX_QUOTED_CHARS - 1).trimEnd()}…`}"`;
}

function placeReason(words: string): string {
	return `the host cannot place ${quoted(words)} in a schedule`;
}

function exactReason(words: string): string {
	return `the host cannot schedule ${quoted(words)} exactly`;
}

function differsReason(when: string): string {
	return `the host reads ${quoted(when)} differently from the proposed timing`;
}

function tokenWords(text: string, tokens: readonly Token[]): string {
	return tokens.map((token) => text.slice(token.start, token.end)).join(" ");
}

function spanText(text: string, tokens: readonly Token[], span: TokenSpan): string {
	return text.slice(tokens[span.first]!.start, tokens[span.last - 1]!.end);
}

function constructWords(text: string, tokens: readonly Token[], construct: Construct): string {
	return spanText(text, tokens, { first: construct.start, last: construct.end });
}

// ---------------------------------------------------------------------------------------------------------------
// Tokens

type TokenKind = "word" | "number" | "clock" | "hclock" | "decimal" | "foreign";

interface Token {
	readonly kind: TokenKind;
	/** Folded text: accents removed and lowercase; `a.m` and `p.m` read as `am` and `pm`. */
	readonly text: string;
	/** Original offsets, end exclusive. */
	readonly start: number;
	readonly end: number;
	/** Trimmed stated text between the previous token and this one. */
	readonly gap: string;
	/** A construct never crosses a run: a sentence end or a shown region ends one. */
	readonly run: number;
	readonly sentence: number;
	/** The original word starts with a capital letter. */
	readonly capital: boolean;
	/** The original word is two or more capital letters ("EST"). */
	readonly upper: boolean;
}

/** Token indices, end exclusive. */
interface TokenSpan {
	readonly first: number;
	readonly last: number;
}

/**
 * `9:30` clock, `9h`/`9h30` clock (an interval after an interval marker), decimals, ASCII digit runs, other digit runs
 * (never read, always timing), `a.m`/`p.m` (ending at the `m`: the period after it is the meridiem's), and letter
 * runs. Digits and letters split ("9am" is "9" "am").
 */
const TOKEN_PATTERN =
	/(\d{1,2}:\d{2})(?!\d)|(\d{1,2}h(?:\d{2})?)(?![\p{L}\p{N}])|(\d+(?:[.,]\d+)+)|(\d+)|(\p{Nd}+)|([ap])\.m\b|(\p{L}+)/gu;
const TOKEN_KINDS: readonly (TokenKind | undefined)[] = [
	undefined,
	"clock",
	"hclock",
	"decimal",
	"number",
	"foreign",
	"word",
	"word",
];
const SENTENCE_END = /[.!?;\n]/u;

/** Folds per code point (NFD, marks removed, lowercase) and keeps each folded character's original offsets. */
function fold(text: string, shown?: Uint8Array): { text: string; starts: number[]; ends: number[] } {
	let folded = "";
	const starts: number[] = [];
	const ends: number[] = [];
	for (let index = 0; index < text.length; ) {
		const char = String.fromCodePoint(text.codePointAt(index)!);
		const piece = shown?.[index] ? " " : char.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
		for (let position = 0; position < piece.length; position++) {
			starts.push(index);
			ends.push(index + char.length);
		}
		folded += piece;
		index += char.length;
	}
	return { text: folded, starts, ends };
}

/** The owner's stated words as tokens; shown text (pasted, quoted, code) is removed and ends a run. */
function tokenize(owner: OwnerWords): Token[] {
	const text = owner.text;
	const shown = new Uint8Array(text.length);
	for (const region of ownerShownRegions(owner)) shown.fill(1, region.start, region.end);
	const folded = fold(text, shown);
	const tokens: Token[] = [];
	let run = 0;
	let sentence = 0;
	let previousEnd = 0;
	let previousFolded = 0;
	let meridiem = false;
	for (const match of folded.text.matchAll(TOKEN_PATTERN)) {
		const at = match.index ?? 0;
		const start = folded.starts[at]!;
		const end = folded.ends[at + match[0].length - 1]!;
		const between = folded.text.slice(previousFolded, at);
		// "p.m.": the period right after a dotted meridiem is its own, not a sentence end.
		const gap = meridiem && between.startsWith(".") ? between.slice(1) : between;
		if (tokens.length > 0) {
			const ended = SENTENCE_END.test(gap);
			if (ended) sentence++;
			if (ended || shown.subarray(previousEnd, start).includes(1)) run++;
		}
		const kind = TOKEN_KINDS[match.findIndex((group, index) => index > 0 && group !== undefined)] ?? "word";
		const original = text.slice(start, end);
		tokens.push({
			kind,
			text: match[6] ? `${match[6]}m` : match[0],
			start,
			end,
			gap: gap.trim(),
			run,
			sentence,
			capital: /^\p{Lu}/u.test(original),
			upper: kind === "word" && original.length >= 2 && /^\p{Lu}+$/u.test(original),
		});
		meridiem = match[6] !== undefined;
		previousEnd = end;
		previousFolded = at + match[0].length;
	}
	return tokens;
}

function foldedWords(text: string): string[] {
	return [...fold(text).text.matchAll(TOKEN_PATTERN)].map((match) => (match[6] ? `${match[6]}m` : match[0]));
}

/** The tokens wholly inside the excerpt; an excerpt edge that cuts a token ("9 hours" inside "19 hours") refuses. */
function excerptSpan(tokens: readonly Token[], excerpt: IntakeTextSpan): TokenSpan | undefined {
	let first = -1;
	let last = -1;
	for (const [index, token] of tokens.entries()) {
		if (
			(token.start < excerpt.start && token.end > excerpt.start) ||
			(token.start < excerpt.end && token.end > excerpt.end)
		)
			return undefined;
		if (token.start >= excerpt.start && token.end <= excerpt.end) {
			if (first < 0) first = index;
			last = index + 1;
		}
	}
	return first < 0 ? undefined : { first, last };
}

function spanHas(tokens: readonly Token[], span: TokenSpan, phrase: string): boolean {
	const parts = phrase.split(" ");
	for (let index = span.first; index + parts.length <= span.last; index++)
		if (parts.every((part, offset) => tokens[index + offset]!.text === part)) return true;
	return false;
}

/** The end of the longest listed phrase at `index` whose tokens lie before `end` and in no construct. */
function freePhrase(
	tokens: readonly Token[],
	index: number,
	end: number,
	phrases: readonly string[],
	covered: Uint8Array,
): number | undefined {
	let best: number | undefined;
	for (const phrase of phrases) {
		const parts = phrase.split(" ");
		if (index + parts.length > end) continue;
		if (parts.every((part, offset) => !covered[index + offset] && tokens[index + offset]!.text === part))
			best = Math.max(best ?? 0, index + parts.length);
	}
	return best;
}

/** A CI subject and an outcome word of one language, within the span. */
function readsCi(language: Language, tokens: readonly Token[], span: TokenSpan): boolean {
	return (
		language.ciSubjects.some((subject) => spanHas(tokens, span, subject)) &&
		Object.values(language.outcomes).some((phrases) => phrases.some((phrase) => spanHas(tokens, span, phrase)))
	);
}

const eventVocabularies = new Map<Language, readonly string[]>();
const githubVocabularies = new Map<Language, readonly string[]>();

/**
 * Watch fillers, subjects, outcomes or occurrences, and lifetime words outside constructs and typed names.
 * Each source keeps its own vocabulary, so a CI excerpt cannot borrow GitHub words or vice versa.
 */
function watchVocabulary(language: Language, watch: "ci" | "github"): readonly string[] {
	const cache = watch === "ci" ? eventVocabularies : githubVocabularies;
	let vocabulary = cache.get(language);
	if (!vocabulary) {
		vocabulary = [
			...language.fillers,
			...language.eventFillers,
			...(watch === "ci"
				? [...language.ciSubjects, ...Object.values(language.outcomes).flat()]
				: [
						...language.githubFillers,
						...language.githubSubjects,
						...language.githubKinds.map(([phrase]) => phrase),
						...language.githubOwn,
						...language.githubBranchWords,
					]),
			...language.nextWords,
			...language.ifWords,
		];
		cache.set(language, vocabulary);
	}
	return vocabulary;
}

const githubWordSets = new Map<Language, ReadonlySet<string>>();
const eventWordSets = new Map<Language, ReadonlySet<string>>();

/** The single words that carry a watch of either source, for stray and modifier sentences. */
function watchWordsOf(language: Language, watch: "ci" | "github"): ReadonlySet<string> {
	const cache = watch === "ci" ? eventWordSets : githubWordSets;
	let words = cache.get(language);
	if (!words) {
		words = new Set(
			[
				...(watch === "ci"
					? [...language.ciSubjects, ...Object.values(language.outcomes).flat()]
					: [...language.githubSubjects, ...language.githubKinds.map(([phrase]) => phrase)]),
				...language.nextWords,
			].filter((phrase) => !phrase.includes(" ")),
		);
		cache.set(language, words);
	}
	return words;
}

/**
 * A GitHub subject (a pull request or issue word, a typed `#12` or `@login`) together with an occurrence word of one language,
 * within the span: a lone common word ("merged", "review") never buys an extraction.
 */
function readsGithub(language: Language, text: string, tokens: readonly Token[], span: TokenSpan): boolean {
	const subject =
		language.githubSubjects.some((phrase) => spanHas(tokens, span, phrase)) ||
		tokens
			.slice(span.first, span.last)
			.some(
				(token) =>
					(token.kind === "number" && text.charAt(token.start - 1) === "#") ||
					text.charAt(token.start - 1) === "@",
			);
	return subject && language.githubKinds.some(([phrase]) => spanHas(tokens, span, phrase));
}

// ---------------------------------------------------------------------------------------------------------------
// Constructs

type DateRef =
	| { readonly kind: "today" }
	| { readonly kind: "tomorrow" }
	| { readonly kind: "weekday"; readonly day: number }
	| { readonly kind: "day"; readonly day: number; readonly month?: number };

interface ClockValue {
	readonly type: "clock";
	readonly hour: number;
	readonly minute: number;
	/** The meridiem is known: am/pm, a 24-hour form, a leading zero, or noon/midnight words. */
	readonly exact: boolean;
	readonly noon: boolean;
	/** `8h`: exact on the 24-hour clock alone, yet read through a stated part of the day ("8h da noite"). */
	readonly hForm: boolean;
	/** First token of the stated time itself, after any marker such as "at". */
	readonly core: number;
}

type ConstructValue =
	| { readonly type: "refusal" }
	/** `marked`: named as a zone ("UTC", "Lisbon time", "hora de Lisboa"), not a bare city. */
	| { readonly type: "zone"; readonly zone: string; readonly marked: boolean }
	| { readonly type: "event"; readonly lifetime: "standing" | "next" }
	/** An until-word with words after it: those words are the stated end. */
	| { readonly type: "until" }
	| { readonly type: "allWeek" }
	| { readonly type: "monthDay"; readonly day: number }
	| { readonly type: "days"; readonly days: readonly number[]; readonly recurring: boolean }
	| { readonly type: "partCadence"; readonly part: PartOfDay }
	| { readonly type: "daily" }
	| { readonly type: "weekly" }
	| { readonly type: "monthly" }
	| { readonly type: "interval"; readonly every: number; readonly unit: IntervalUnit }
	| { readonly type: "window"; readonly from: ClockValue; readonly to: ClockValue }
	| { readonly type: "todayPart"; readonly part: PartOfDay }
	| { readonly type: "part"; readonly part: PartOfDay; readonly recurring: boolean }
	| ClockValue
	| { readonly type: "date"; readonly date: DateRef };

/** A recognized construct over token indices `[start, end)`. */
type Construct = ConstructValue & { readonly start: number; readonly end: number };

type Hit = readonly [end: number, value: ConstructValue];
type ConstructReader = (reader: TokenReader, index: number) => Hit | undefined;

const REFUSAL: ConstructValue = { type: "refusal" };

/** Construct types that state a schedule on their own or with others; each successful compile derives from one. */
const SCHEDULE_TYPES: ReadonlySet<ConstructValue["type"]> = new Set([
	"interval",
	"weekly",
	"daily",
	"allWeek",
	"partCadence",
	"monthDay",
	"days",
	"clock",
	"todayPart",
	"date",
]);

/** Reads one run of tokens with one language's tables. */
class TokenReader {
	readonly tokens: readonly Token[];
	readonly end: number;
	readonly language: Language;

	constructor(tokens: readonly Token[], end: number, language: Language) {
		this.tokens = tokens;
		this.end = end;
		this.language = language;
	}

	token(index: number): Token | undefined {
		return index < this.end ? this.tokens[index] : undefined;
	}

	word(index: number): string | undefined {
		const token = this.token(index);
		return token?.kind === "word" ? token.text : undefined;
	}

	/** End of the longest listed phrase starting at `index`. */
	phrase(index: number, phrases: readonly string[]): number | undefined {
		let best: number | undefined;
		for (const phrase of phrases) {
			const parts = phrase.split(" ");
			if (parts.every((part, offset) => this.token(index + offset)?.text === part))
				best = Math.max(best ?? 0, index + parts.length);
		}
		return best;
	}

	/** The longest listed phrase starting at `index`, with its value. */
	entry<T>(index: number, entries: readonly (readonly [string, T])[]): readonly [number, T] | undefined {
		return longestEntry(this.tokens, index, this.end, entries);
	}

	/** Skips up to two listed connector words. */
	skip(index: number, words: readonly string[]): number {
		let at = index;
		while (at < index + 2 && words.includes(this.word(at) ?? "")) at++;
		return at;
	}

	/** Skips up to two listed phrases. */
	skipPhrases(index: number, phrases: readonly string[]): number {
		let at = index;
		for (let step = 0; step < 2; step++) {
			const end = this.phrase(at, phrases);
			if (end === undefined) break;
			at = end;
		}
		return at;
	}

	/** Digits, or this language's number words, with a tens word joined to a unit word ("twenty five", "vinte e um"). */
	number(index: number): readonly [number, number] | undefined {
		const token = this.token(index);
		if (token?.kind === "number") return token.text.length <= 5 ? [index + 1, Number(token.text)] : undefined;
		const value = token?.kind === "word" ? this.language.numbers.get(token.text) : undefined;
		if (value === undefined) return undefined;
		if (value >= 20 && value % 10 === 0) {
			const next = this.language.conjunctions.includes(this.word(index + 1) ?? "") ? index + 2 : index + 1;
			const unit = this.language.numbers.get(this.word(next) ?? "");
			if (unit !== undefined && unit >= 1 && unit <= 9) return [next + 1, value + unit];
		}
		return [index + 1, value];
	}

	/** A day number written as an ordinal: "15th", "1º". */
	ordinalDay(index: number): readonly [number, number] | undefined {
		const token = this.token(index);
		const suffix = this.token(index + 1);
		if (
			token?.kind !== "number" ||
			!suffix ||
			suffix.gap !== "" ||
			!this.language.ordinalSuffixes.includes(suffix.text)
		)
			return undefined;
		const day = Number(token.text);
		return day >= 1 && day <= 31 ? [index + 2, day] : undefined;
	}
}

function parseTokens(tokens: readonly Token[], language: Language): Construct[] {
	const constructs: Construct[] = [];
	for (let runStart = 0; runStart < tokens.length; ) {
		let runEnd = runStart;
		while (runEnd < tokens.length && tokens[runEnd]!.run === tokens[runStart]!.run) runEnd++;
		const reader = new TokenReader(tokens, runEnd, language);
		for (let index = runStart; index < runEnd; ) {
			const hit = readConstruct(reader, index, CONSTRUCT_READERS);
			if (!hit) {
				index++;
				continue;
			}
			constructs.push({ ...hit[1], start: index, end: hit[0] });
			index = hit[0];
		}
		runStart = runEnd;
	}
	return constructs;
}

function readConstruct(reader: TokenReader, index: number, readers: readonly ConstructReader[]): Hit | undefined {
	for (const read of readers) {
		const hit = read(reader, index);
		if (hit) return hit;
	}
	return undefined;
}

function phraseReader(pick: (language: Language) => readonly string[], value: ConstructValue): ConstructReader {
	return (reader, index) => {
		const end = reader.phrase(index, pick(reader.language));
		return end === undefined ? undefined : [end, value];
	};
}

function intervalOf(minutes: number): ConstructValue {
	return minutes % 60 === 0
		? { type: "interval", every: minutes / 60, unit: "hour" }
		: { type: "interval", every: minutes, unit: "minute" };
}

/**
 * UTC/GMT, "<city> time", "hora de <city>", or a bare city: the zone must then be the model's. A city that is also an
 * ordinary word ("Christmas", "Lima") counts only capitalized and marked as a zone. A UTC offset, a zone abbreviation
 * ("EST") and a zone name the runtime has no city for ("Pacific time", "horário de Brasília") refuse.
 */
function readZone(reader: TokenReader, index: number): Hit | undefined {
	const token = reader.token(index);
	const word = reader.word(index);
	if (!token || word === undefined) return undefined;
	if (word === "utc" || word === "gmt") {
		const offset = reader.token(index + 1);
		if (offset && offset.kind !== "word" && /^[+\-−±]$/u.test(offset.gap)) return [index + 2, REFUSAL];
		return [index + 1, { type: "zone", zone: canonicalCalendarTimeZone(word.toUpperCase()), marked: true }];
	}
	if (token.upper && ZONE_ABBREVIATIONS.has(word)) return [index + 1, REFUSAL];
	const language = reader.language;
	const before = reader.phrase(index, language.zoneBefore);
	if (before !== undefined) {
		const at = reader.skip(before, language.connectors);
		const city = readCity(reader, at);
		if (city && (!city.ordinary || reader.token(at)?.capital))
			return [city.end, { type: "zone", zone: city.zone, marked: true }];
		return reader.word(at) !== undefined && reader.token(at)?.capital ? [at + 1, REFUSAL] : undefined;
	}
	const city = readCity(reader, index);
	if (city) {
		const after = reader.phrase(city.end, language.zoneAfter);
		if (after !== undefined && (!city.ordinary || token.capital))
			return [after, { type: "zone", zone: city.zone, marked: true }];
		if (!city.ordinary) return [city.end, { type: "zone", zone: city.zone, marked: false }];
	}
	const after = language.zoneWords.includes(word) ? reader.phrase(index + 1, language.zoneAfter) : undefined;
	return after === undefined ? undefined : [after, REFUSAL];
}

let cityZoneTable: ReadonlyMap<string, string> | undefined;

function cityZones(): ReadonlyMap<string, string> {
	if (!cityZoneTable) {
		const table = new Map<string, string>();
		for (const zone of Intl.supportedValuesOf("timeZone")) {
			if (zone.startsWith("Etc/")) continue;
			const name = foldedWords(zone.split("/").at(-1)!.replace(/_/gu, " ")).join(" ");
			if (name.length > 0 && !table.has(name)) table.set(name, canonicalCalendarTimeZone(zone));
		}
		cityZoneTable = table;
	}
	return cityZoneTable;
}

function readCity(
	reader: TokenReader,
	index: number,
): { readonly end: number; readonly zone: string; readonly ordinary: boolean } | undefined {
	for (let length = 4; length >= 1; length--) {
		const words: string[] = [];
		for (let offset = 0; offset < length; offset++) words.push(reader.word(index + offset) ?? "\0");
		const name = words.join(" ");
		const zone = cityZones().get(name);
		if (zone !== undefined) return { end: index + length, zone, ordinary: ORDINARY_CITIES.has(name) };
	}
	return undefined;
}

/** Portuguese "de 2 em 2 horas": an interval when both numbers agree, else a refusal. */
function readStepInterval(reader: TokenReader, index: number): Hit | undefined {
	const language = reader.language;
	if (!language.step || reader.word(index) !== language.step[0]) return undefined;
	const first = reader.number(index + 1);
	if (!first || reader.word(first[0]) !== language.step[1]) return undefined;
	const second = reader.number(first[0] + 1);
	if (!second) return undefined;
	const unit = language.units.get(reader.word(second[0]) ?? "");
	if (unit === undefined) return [second[0], REFUSAL];
	const every = first[1];
	return [
		second[0] + 1,
		unit === null || every !== second[1] || every < 1 || every > 10_000 ? REFUSAL : { type: "interval", every, unit },
	];
}

/** "every time", "whenever" (standing) or "the next time" (one-time) before a CI condition. */
function readEvent(reader: TokenReader, index: number): Hit | undefined {
	const standing = reader.phrase(index, reader.language.eventStanding);
	const next = reader.phrase(index, reader.language.eventNext);
	if (next !== undefined && (standing === undefined || next > standing))
		return [next, { type: "event", lifetime: "next" }];
	return standing === undefined ? undefined : [standing, { type: "event", lifetime: "standing" }];
}

const listedRefusals = new Map<Language, readonly string[]>();

/** Listed wordings the host cannot schedule exactly: exceptions, rare cadences, working hours, meal and day events. */
function readListedRefusal(reader: TokenReader, index: number): Hit | undefined {
	const language = reader.language;
	let phrases = listedRefusals.get(language);
	if (!phrases) {
		phrases = [
			...language.refusalWords,
			...language.everyOther,
			...language.businessHours,
			...language.eventWords,
			...language.whileWords,
		];
		listedRefusals.set(language, phrases);
	}
	const end = reader.phrase(index, phrases);
	return end === undefined ? undefined : [end, REFUSAL];
}

/** A window or range of times: "between 9 and 5", "from 9 to 17", "9-17", "9am to 5pm", "das 9 às 18". */
function readWindow(reader: TokenReader, index: number): Hit | undefined {
	const language = reader.language;
	const markers = [...language.connectors, ...language.clockMarkers, ...language.weakClockMarkers];
	const from = reader.phrase(index, language.windowFrom);
	const firstAt = from === undefined ? index : reader.skipPhrases(from, markers);
	const first = readClock(reader, firstAt);
	if (first?.[1].type !== "clock") return undefined;
	const dash = /^[-–—]$/u.test(reader.token(first[0])?.gap ?? "");
	const connector = dash
		? first[0]
		: reader.phrase(first[0], from === undefined ? language.windowTo : [...language.windowTo, ...language.windowAnd]);
	if (connector === undefined) return from === undefined ? undefined : [first[0], REFUSAL];
	const second = readClock(reader, reader.skipPhrases(connector, markers));
	if (second?.[1].type !== "clock") return [connector, REFUSAL];
	return [second[0], { type: "window", from: first[1], to: second[1] }];
}

/**
 * A duration or relative start: "for 2 weeks", "during the next hour", "in 10 minutes", "daqui a 5 minutos", "en los
 * próximos 3 días". A weak opener ("in", "nos", "en") needs a count or an upcoming-word before its unit.
 */
function readDuration(reader: TokenReader, index: number): Hit | undefined {
	const language = reader.language;
	const strong = reader.phrase(index, language.durations);
	const start = strong ?? reader.phrase(index, language.countedDurations);
	if (start === undefined) return undefined;
	let at = start;
	let upcoming = false;
	for (let step = 0; step < 4; step++) {
		const word = reader.word(at) ?? "";
		if (language.upcoming.includes(word)) upcoming = true;
		else if (!language.fillers.includes(word)) break;
		at++;
	}
	const count = reader.number(at);
	const unitAt = count ? count[0] : at;
	if (!language.units.has(reader.word(unitAt) ?? "")) return undefined;
	return strong !== undefined || count || upcoming ? [unitAt + 1, REFUSAL] : undefined;
}

/** A stated start: "starting Monday", "a partir de amanhã", "a partir del 5". */
function readStart(reader: TokenReader, index: number): Hit | undefined {
	const language = reader.language;
	const start = reader.phrase(index, language.starts);
	if (start === undefined) return undefined;
	const at = reader.skip(start, language.connectors);
	const timing = readConstruct(reader, at, TIMING_READERS);
	if (timing) return [timing[0], REFUSAL];
	const token = reader.token(at);
	const word = reader.word(at) ?? "";
	return token && (token.kind !== "word" || language.months.has(word) || language.ordinals.includes(word))
		? [at + 1, REFUSAL]
		: undefined;
}

/** A negation directly before timing, up to two fillers apart: "not on Fridays", "nunca à noite". */
function readNegation(reader: TokenReader, index: number): Hit | undefined {
	const language = reader.language;
	let at = reader.phrase(index, language.negations);
	for (let step = 0; at !== undefined && step <= 2; step++) {
		const hit = readConstruct(reader, at, NEGATED_READERS);
		if (hit) return [hit[0], REFUSAL];
		at = reader.phrase(at, language.fillers);
	}
	return undefined;
}

/** "5/11", "5/11/2026": the day and month order is not stated. */
function readNumericDate(reader: TokenReader, index: number): Hit | undefined {
	if (reader.token(index)?.kind !== "number") return undefined;
	const second = reader.token(index + 1);
	if (second?.kind !== "number" || second.gap !== "/") return undefined;
	const third = reader.token(index + 2);
	return [third?.kind === "number" && third.gap === "/" ? index + 3 : index + 2, REFUSAL];
}

/** Wordings the host cannot compile faithfully; each refuses wherever the excerpts' sentences hold it. */
function readRefusal(reader: TokenReader, index: number): Hit | undefined {
	const language = reader.language;
	const marker = reader.phrase(index, language.intervalMarkers);
	const marked = marker === undefined ? undefined : reader.token(marker);
	if (
		marker !== undefined &&
		(marked?.kind === "clock" ||
			(marked?.kind === "hclock" && !marked.text.endsWith("h")) ||
			(marked?.kind === "number" && (reader.word(marker + 1) === "am" || reader.word(marker + 1) === "pm")))
	)
		return [marker + 1, REFUSAL];
	const word = reader.word(index) ?? "";
	if (language.ordinals.includes(word)) {
		const day = readDayItem(reader, index + 1);
		if (day) return [day === "refuse" ? index + 2 : day.end, REFUSAL];
		// "this week", "next month": a relative period, never a schedule. "the first day" is a date.
		const unit = reader.word(index + 1) ?? "";
		if (language.units.has(unit) && !language.dayWords.includes(unit)) return [index + 2, REFUSAL];
	}
	if (language.nth.includes(word) && language.nthNouns.includes(reader.word(index + 1) ?? ""))
		return [index + 2, REFUSAL];
	if (language.last.includes(word)) {
		const after = reader.phrase(index + 1, language.dayWords) ?? readDayItem(reader, index + 1);
		if (after !== undefined && after !== "refuse") return [typeof after === "number" ? after : after.end, REFUSAL];
	}
	if (language.until.includes(word) || language.bounds.includes(word) || language.within.includes(word)) {
		const at = reader.skip(index + 1, language.connectors);
		const month = language.months.has(reader.word(at) ?? "") ? at + 1 : undefined;
		const timing = language.within.includes(word)
			? undefined
			: (readConstruct(reader, at, TIMING_READERS)?.[0] ?? readListedRefusal(reader, at)?.[0]);
		if (month !== undefined || timing !== undefined) return [Math.max(month ?? 0, timing ?? 0), REFUSAL];
	}
	const count = reader.number(index);
	if (count && language.times.includes(reader.word(count[0]) ?? "")) return [count[0] + 1, REFUSAL];
	const before = language.fractionWords.includes(word) ? index + 1 : count?.[0];
	if (before !== undefined && language.pastTo.includes(reader.word(before) ?? "")) {
		const after = reader.number(reader.skip(before + 1, language.connectors));
		if (after) return [after[0], REFUSAL];
	}
	return undefined;
}

/** An until-word with words after it; an until-word before timing ("until Friday") is a refusal instead. */
function readUntil(reader: TokenReader, index: number): Hit | undefined {
	const end = reader.phrase(index, reader.language.until);
	return end !== undefined && reader.token(end) ? [end, { type: "until" }] : undefined;
}

const readAllWeek = phraseReader((language) => language.allWeek, { type: "allWeek" });
const readDaily = phraseReader((language) => language.daily, { type: "daily" });
const readWeekly = phraseReader((language) => language.weekly, { type: "weekly" });
const readMonthly = phraseReader((language) => language.monthly, { type: "monthly" });

/** "every 15th", "todo dia 15", "cada día 15": a day of every month; "todo dia 9 da manhã" is an hour instead. */
function readMonthDay(reader: TokenReader, index: number): Hit | undefined {
	const language = reader.language;
	const marker = reader.phrase(index, language.monthDayMarkers);
	if (marker === undefined) return undefined;
	const ordinal = reader.ordinalDay(marker);
	if (ordinal) return [ordinal[0], { type: "monthDay", day: ordinal[1] }];
	if (!language.bareMonthDay) return undefined;
	const number = reader.number(marker);
	if (number) {
		if (reader.phrase(number[0], language.hourWords) !== undefined || partFollows(reader, number[0]))
			return undefined;
		return number[1] >= 1 && number[1] <= 31 ? [number[0], { type: "monthDay", day: number[1] }] : undefined;
	}
	const first = reader.phrase(marker, language.first);
	return first === undefined ? undefined : [first, { type: "monthDay", day: 1 }];
}

function readMarkedDays(reader: TokenReader, index: number): Hit | undefined {
	const marker = reader.phrase(index, reader.language.dayMarkers);
	const days = marker === undefined ? undefined : readDayList(reader, marker);
	if (!days || marker === undefined) return undefined;
	return days === "refuse" ? [marker + 1, REFUSAL] : [days.end, { type: "days", days: days.days, recurring: true }];
}

function readDays(reader: TokenReader, index: number): Hit | undefined {
	const days = readDayList(reader, index);
	if (!days) return undefined;
	return days === "refuse"
		? [index + 1, REFUSAL]
		: [days.end, { type: "days", days: days.days, recurring: days.recurring }];
}

interface DayItem {
	readonly end: number;
	readonly days: readonly number[];
	/** Plural names, plural groups and ranges recur on their own; a single name needs a recurrence marker. */
	readonly recurring: boolean;
}

/** Day items joined by "and", "e", "y", commas or ampersands. */
function readDayList(reader: TokenReader, index: number): DayItem | "refuse" | undefined {
	const first = readDayItem(reader, index);
	if (!first || first === "refuse") return first;
	const days = new Set(first.days);
	let recurring = first.recurring;
	let end = first.end;
	for (;;) {
		const next = reader.token(end);
		if (!next) break;
		const joined = reader.language.listJoin.includes(next.text);
		if (!joined && !/^[,&/]$/u.test(next.gap)) break;
		const item = readDayItem(reader, joined ? end + 1 : end);
		if (item === "refuse") return item;
		if (!item) break;
		for (const day of item.days) days.add(day);
		recurring ||= item.recurring;
		end = item.end;
	}
	return { end, days: [...days].sort((left, right) => left - right), recurring };
}

function readDayItem(reader: TokenReader, index: number): DayItem | "refuse" | undefined {
	const language = reader.language;
	const group = reader.entry(index, language.dayGroups);
	if (group) return { end: group[0], days: group[1][0], recurring: group[1][1] };
	const from = reader.phrase(index, language.rangeFrom);
	const start = readWeekday(reader, from ?? index);
	if (!start || start === "refuse") return from === undefined ? start : undefined;
	const to =
		reader.phrase(start.end, language.rangeTo) ??
		(/^[-–—]$/u.test(reader.token(start.end)?.gap ?? "") ? start.end : undefined);
	const stop = to === undefined ? undefined : readWeekday(reader, to);
	if (stop === "refuse") return stop;
	if (stop) {
		const days: number[] = [];
		for (let day = start.day; ; day = (day + 1) % 7) {
			days.push(day);
			if (day === stop.day) break;
		}
		return { end: stop.end, days, recurring: true };
	}
	return from === undefined ? { end: start.end, days: [start.day], recurring: start.plural } : undefined;
}

function readWeekday(
	reader: TokenReader,
	index: number,
): { readonly end: number; readonly day: number; readonly plural: boolean } | "refuse" | undefined {
	const language = reader.language;
	const word = reader.word(index) ?? "";
	const entry = language.weekdays.get(word);
	if (!entry) return undefined;
	let end = index + 1;
	let plural = entry[1];
	const suffix = reader.word(end);
	if (suffix !== undefined && language.weekdaySuffixes.includes(suffix)) {
		end++;
		plural ||= suffix.endsWith("s");
	}
	// Portuguese "segunda vez", "quinta semana": an ordinal, not a weekday.
	if (language.nth.includes(word) && language.nthNouns.includes(reader.word(end) ?? "")) return "refuse";
	return { end, day: entry[0], plural };
}

const readPartCadence: ConstructReader = (reader, index) => {
	const hit = reader.entry(index, reader.language.partCadence);
	return hit && [hit[0], { type: "partCadence", part: hit[1] }];
};

function readInterval(reader: TokenReader, index: number): Hit | undefined {
	const language = reader.language;
	const marker = reader.phrase(index, language.intervalMarkers);
	if (marker === undefined) return undefined;
	const fraction = reader.entry(marker, language.fractions);
	if (fraction) return [fraction[0], intervalOf(fraction[1])];
	const token = reader.token(marker);
	if (token?.kind === "hclock" && token.text.endsWith("h")) {
		const hours = Number(token.text.slice(0, -1));
		return [marker + 1, hours >= 1 ? { type: "interval", every: hours, unit: "hour" } : REFUSAL];
	}
	const count = reader.number(marker);
	const at = count ? count[0] : marker;
	const word = reader.word(at);
	if (word === undefined || !language.units.has(word)) return undefined;
	const unit = language.units.get(word);
	const every = count ? count[1] : 1;
	if (!unit || every < 1 || every > 10_000) return [at + 1, REFUSAL];
	return [at + 1, { type: "interval", every, unit }];
}

const readBareInterval: ConstructReader = (reader, index) => {
	const hit = reader.entry(index, reader.language.bareIntervals);
	return hit && [hit[0], intervalOf(hit[1])];
};

const readTodayPart: ConstructReader = (reader, index) => {
	const hit = reader.entry(index, reader.language.todayParts);
	return hit && [hit[0], { type: "todayPart", part: hit[1] }];
};

function readPart(reader: TokenReader, index: number): Hit | undefined {
	const hit = reader.entry(index, reader.language.parts);
	return hit && [hit[0], { type: "part", part: hit[1][0], recurring: hit[1][1] }];
}

/** A part of the day right after a number: "9 in the morning", "8 da noite", "9 de la mañana", "9 tonight". */
function partFollows(reader: TokenReader, index: number): boolean {
	if (readTodayPart(reader, index)) return true;
	return reader.language.partSuffixes.some((suffix) => {
		const at = reader.phrase(index, [suffix]);
		return at !== undefined && readPart(reader, at) !== undefined;
	});
}

function namedClock(reader: TokenReader, named: readonly [number, readonly [number, boolean]], core: number): Hit {
	const minutes = reader.entry(named[0], reader.language.namedMinutes);
	const minute = minutes?.[1] ?? 0;
	return [
		minutes?.[0] ?? named[0],
		{ type: "clock", hour: named[1][0], minute, exact: true, noon: named[1][1] && minute === 0, hForm: false, core },
	];
}

/**
 * A stated clock: `9:30`, `9h` and the noon and midnight words ("12 noon", "meio-dia e meia") stand alone. A plain
 * number needs a strong marker ("at", "às", "a las"), a meridiem, "o'clock" or a following part of the day; after a
 * weak marker (Portuguese "a", Spanish "la"/"las") it also takes an hour word or minutes. A decimal ("9.30") needs a
 * strong marker or a meridiem. Hours past 23, minutes past 59, another number before a named time and Spanish
 * "menos" refuse.
 */
function readClock(reader: TokenReader, index: number): Hit | undefined {
	const language = reader.language;
	const strong = reader.phrase(index, language.clockMarkers);
	const weak = strong === undefined ? reader.phrase(index, language.weakClockMarkers) : undefined;
	const marked = strong ?? weak;
	const core = marked ?? index;
	const token = reader.token(core);
	if (!token) return undefined;
	const twelve = token.kind === "number" ? reader.entry(core + 1, language.namedClocks) : undefined;
	if (twelve) return Number(token.text) === 12 ? namedClock(reader, twelve, core) : [twelve[0], REFUSAL];
	const named = reader.entry(core, language.namedClocks);
	if (named) return namedClock(reader, named, core);
	let hour: number;
	let minute = 0;
	let end = core + 1;
	let exact = false;
	let hForm = false;
	let plain = false;
	let decimal = false;
	let confirmed = false;
	if (token.kind === "clock" || token.kind === "hclock") {
		const [hours = "", minutes = ""] = token.text.split(/[:h]/u);
		hour = Number(hours);
		minute = minutes === "" ? 0 : Number(minutes);
		exact = token.kind === "hclock" || hours.startsWith("0");
		hForm = token.kind === "hclock" && !hours.startsWith("0") && hour >= 1 && hour <= 12;
	} else if (token.kind === "decimal") {
		const parts = /^(\d{1,2})[.,](\d{2})$/u.exec(token.text);
		if (!parts) return undefined;
		hour = Number(parts[1]);
		minute = Number(parts[2]);
		exact = parts[1]!.startsWith("0");
		decimal = true;
	} else {
		const count = reader.number(core);
		if (!count) return undefined;
		[end, hour] = count;
		plain = true;
		exact = token.kind === "number" && token.text.length === 2 && token.text.startsWith("0");
		const namedMinute = reader.entry(end, language.namedMinutes);
		const joined = language.minuteJoin.includes(reader.word(end) ?? "") ? reader.number(end + 1) : undefined;
		if (namedMinute) [end, minute] = namedMinute;
		else if (joined) [end, minute] = joined;
		confirmed = namedMinute !== undefined || joined !== undefined;
		const hours = reader.phrase(end, language.hourWords);
		if (hours !== undefined && marked !== undefined) {
			end = hours;
			confirmed = true;
		}
	}
	const suffix = reader.phrase(end, language.clockSuffixes);
	if (suffix !== undefined) end = suffix;
	const meridiem = reader.word(end);
	const stated = meridiem === "am" || meridiem === "pm";
	if (stated) end++;
	if (decimal && strong === undefined && !stated) return undefined;
	if (
		plain &&
		strong === undefined &&
		!stated &&
		suffix === undefined &&
		!partFollows(reader, end) &&
		!(weak !== undefined && confirmed)
	)
		return undefined;
	if (language.clockMinus.includes(reader.word(end) ?? ""))
		return [end + 2 <= reader.end ? end + 2 : end + 1, REFUSAL];
	if (minute > 59) return [end, REFUSAL];
	if (stated) {
		if (hour < 1 || hour > 12) return [end, REFUSAL];
		return [
			end,
			{
				type: "clock",
				hour: (hour % 12) + (meridiem === "pm" ? 12 : 0),
				minute,
				exact: true,
				noon: false,
				hForm: false,
				core,
			},
		];
	}
	if (hour > 23) return [end, REFUSAL];
	exact ||= hour === 0 || hour >= 13;
	return [end, { type: "clock", hour, minute, exact, noon: false, hForm, core }];
}

/** today, tomorrow, a day of the month with or without its month. */
function readDate(reader: TokenReader, index: number): Hit | undefined {
	const language = reader.language;
	const today = reader.phrase(index, language.today);
	if (today !== undefined) return [today, { type: "date", date: { kind: "today" } }];
	const tomorrow = reader.phrase(index, language.tomorrow);
	if (tomorrow !== undefined) return [tomorrow, { type: "date", date: { kind: "tomorrow" } }];
	const day = readDayNumber(reader, index);
	if (day) {
		const month = readMonthAfter(reader, day[0]);
		return dateHit(month?.[0] ?? day[0], day[1], month?.[1]);
	}
	const month = language.months.get(reader.word(index) ?? "");
	if (month === undefined) return undefined;
	const at = reader.skip(index + 1, language.connectors);
	const number = reader.ordinalDay(at) ?? reader.number(at);
	return number && dateHit(number[0], number[1], month);
}

function readDayNumber(reader: TokenReader, index: number): readonly [number, number] | undefined {
	const language = reader.language;
	const firstAt = (at: number) => {
		const end = reader.phrase(at, language.first);
		return end === undefined ? undefined : ([end, 1] as const);
	};
	const dayWord = reader.phrase(index, language.dayWords);
	if (dayWord !== undefined) return reader.number(dayWord) ?? firstAt(dayWord);
	const first = firstAt(index);
	if (first) {
		const dayAfter = reader.phrase(first[0], language.dayWords);
		if (dayAfter !== undefined) return [dayAfter, 1];
		return language.ofWords.includes(reader.word(first[0]) ?? "") ? first : undefined;
	}
	const the = reader.phrase(index, language.theWords);
	if (the !== undefined) return reader.ordinalDay(the) ?? reader.number(the) ?? firstAt(the);
	const ordinal = reader.ordinalDay(index);
	if (ordinal) return ordinal;
	const number = reader.number(index);
	return number && readMonthAfter(reader, number[0]) ? number : undefined;
}

function readMonthAfter(reader: TokenReader, index: number): readonly [number, number] | undefined {
	const at = reader.skip(index, reader.language.ofWords);
	const month = reader.language.months.get(reader.word(at) ?? "");
	return month === undefined ? undefined : [at + 1, month];
}

function dateHit(end: number, day: number, month: number | undefined): Hit | undefined {
	if (day < 1 || day > 31) return undefined;
	if (month !== undefined && day > new Date(Date.UTC(2024, month, 0)).getUTCDate()) return [end, REFUSAL];
	return [end, { type: "date", date: month === undefined ? { kind: "day", day } : { kind: "day", day, month } }];
}

/** Every reader that yields timing, in the order tried at each position. */
const TIMING_READERS: readonly ConstructReader[] = [
	readAllWeek,
	readMonthDay,
	readMarkedDays,
	readPartCadence,
	readDaily,
	readWeekly,
	readMonthly,
	readInterval,
	readBareInterval,
	readDays,
	readTodayPart,
	readPart,
	readClock,
	readDate,
];
/** What a negation refuses when it stands right before it. */
const NEGATED_READERS: readonly ConstructReader[] = [readEvent, readListedRefusal, ...TIMING_READERS];
const CONSTRUCT_READERS: readonly ConstructReader[] = [
	readZone,
	readStepInterval,
	readEvent,
	readListedRefusal,
	readWindow,
	readDuration,
	readStart,
	readNegation,
	readNumericDate,
	readRefusal,
	readUntil,
	...TIMING_READERS,
];

// ---------------------------------------------------------------------------------------------------------------
// Derivation

interface Timed {
	readonly clock?: ClockValue & { readonly end: number };
	readonly part?: PartOfDay;
}

type Derived =
	| {
			readonly kind: "interval";
			readonly every: number;
			readonly unit: IntervalUnit;
			readonly window?: Extract<Construct, { type: "window" }>;
	  }
	| (Timed & { readonly kind: "monthly"; readonly day: number })
	| (Timed & { readonly kind: "daily"; readonly days: readonly number[] })
	| (Timed & { readonly kind: "once"; readonly date: DateRef });

const EVERY_DAY: readonly number[] = [0, 1, 2, 3, 4, 5, 6];

/**
 * The schedule the excerpt's constructs state, each slot from exactly one construct; any conflict refuses. Daily
 * wording, a recurring part of the day and the whole week run on all seven days; named recurring days narrow daily
 * wording to them.
 */
function derive(constructs: readonly Construct[]): Derived | undefined {
	let interval: Extract<Construct, { type: "interval" }> | undefined;
	let window: Extract<Construct, { type: "window" }> | undefined;
	let clock: Extract<Construct, { type: "clock" }> | undefined;
	let part: PartOfDay | undefined;
	let days: Extract<Construct, { type: "days" }> | undefined;
	let date: DateRef | undefined;
	let monthDay: number | undefined;
	let daily = false;
	let allWeek = false;
	let weekly = false;
	let monthly = false;
	let recurring = false;
	for (const construct of constructs) {
		switch (construct.type) {
			case "refusal":
			case "event":
			case "zone":
			case "until":
				return undefined;
			case "interval":
				if (interval) return undefined;
				interval = construct;
				break;
			case "window":
				if (window) return undefined;
				window = construct;
				break;
			case "clock":
				if (clock) return undefined;
				clock = construct;
				break;
			case "part":
			case "partCadence":
			case "todayPart":
				if (part !== undefined && part !== construct.part) return undefined;
				part = construct.part;
				recurring ||= construct.type === "partCadence" || (construct.type === "part" && construct.recurring);
				if (construct.type === "todayPart") {
					if (date) return undefined;
					date = { kind: "today" };
				}
				break;
			case "days":
				if (days) return undefined;
				days = construct;
				break;
			case "date":
				if (date) return undefined;
				date = construct.date;
				break;
			case "monthDay":
				if (monthDay !== undefined) return undefined;
				monthDay = construct.day;
				break;
			case "daily":
				daily = true;
				break;
			case "allWeek":
				allWeek = true;
				break;
			case "weekly":
				weekly = true;
				break;
			case "monthly":
				monthly = true;
				break;
		}
	}
	const timed: Timed = { ...(clock ? { clock } : {}), ...(part === undefined ? {} : { part }) };
	if (interval)
		return constructs.length === (window ? 2 : 1)
			? { kind: "interval", every: interval.every, unit: interval.unit, ...(window ? { window } : {}) }
			: undefined;
	if (window) return undefined;
	if (monthly || monthDay !== undefined) {
		if (days || daily || allWeek || weekly || recurring) return undefined;
		if (monthDay !== undefined) return date ? undefined : { ...timed, kind: "monthly", day: monthDay };
		return date?.kind === "day" && date.month === undefined
			? { ...timed, kind: "monthly", day: date.day }
			: undefined;
	}
	if (daily || allWeek || recurring || days?.recurring || (weekly && days)) {
		if (date || (weekly && !days) || (allWeek && days) || (days && !days.recurring && !weekly)) return undefined;
		return { ...timed, kind: "daily", days: days?.days ?? EVERY_DAY };
	}
	if (weekly) return constructs.length === 1 ? { kind: "interval", every: 1, unit: "week" } : undefined;
	if (days)
		return date || days.days.length !== 1
			? undefined
			: { ...timed, kind: "once", date: { kind: "weekday", day: days.days[0]! } };
	if (date) return { ...timed, kind: "once", date };
	return clock ? { ...timed, kind: "once", date: { kind: "today" } } : undefined;
}

interface ResolvedClock {
	readonly hour: number;
	readonly minute: number;
	/** The `HH:MM` values a model `time` slot may carry for this clock; empty when no clock was stated. */
	readonly readings: readonly string[];
	readonly defaults: readonly string[];
}

/**
 * The hour: an exact clock as stated (a part of the day that contradicts it refuses); an hour without am or pm, or an
 * `8h` hour with a part of the day, read through the stated part, else on a 24-hour clock with the choice announced
 * (an `8h` hour alone is already 24-hour); a part of the day alone at its fixed hour; nothing at 09:00, announced.
 */
function resolveClock(
	derived: Exclude<Derived, { kind: "interval" }>,
	tokens: readonly Token[],
	text: string,
): ResolvedClock | undefined {
	const { clock, part } = derived;
	const stamp = (hour: number, minute: number) => `${pad(hour)}:${pad(minute)}`;
	if (clock) {
		const { hour, minute } = clock;
		if (clock.exact && !(clock.hForm && part !== undefined)) {
			if (part !== undefined && !partHolds(part, hour)) return undefined;
			return { hour, minute, readings: [stamp(hour, minute)], defaults: [] };
		}
		if (part !== undefined) {
			const read = partReading(part, hour);
			return read === undefined ? undefined : { hour: read, minute, readings: [stamp(read, minute)], defaults: [] };
		}
		const words = text.slice(tokens[clock.core]!.start, tokens[clock.end - 1]!.end);
		return {
			hour,
			minute,
			readings: [stamp(hour, minute), stamp(hour === 12 ? 0 : hour + 12, minute)],
			defaults: [`${stamp(hour, minute)} for "${words}", as no am or pm was stated`],
		};
	}
	if (part !== undefined) {
		const hour = PART_OF_DAY_HOUR[part];
		return { hour, minute: 0, readings: [], defaults: [`${pad(hour)}:00 for "${part}"`] };
	}
	return { hour: DEFAULT_HOUR, minute: 0, readings: [], defaults: [`${pad(DEFAULT_HOUR)}:00, as no time was stated`] };
}

/** An hour from 1 to 12 read through a stated part of the day; undefined when the pair does not name one hour. */
function partReading(part: PartOfDay, hour: number): number | undefined {
	switch (part) {
		case "morning":
			return hour === 12 ? undefined : hour;
		case "afternoon":
			return hour === 12 ? 12 : hour <= 6 ? hour + 12 : undefined;
		case "evening":
			return hour >= 4 && hour <= 11 ? hour + 12 : undefined;
		case "night":
			return hour >= 6 && hour <= 11 ? hour + 12 : hour <= 5 ? hour : undefined;
		case "noon":
			return undefined;
	}
}

function partHolds(part: PartOfDay, hour: number): boolean {
	switch (part) {
		case "morning":
			return hour < 12;
		case "noon":
			return hour >= 11 && hour <= 13;
		case "afternoon":
			return hour >= 12 && hour <= 18;
		case "evening":
			return hour >= 16;
		case "night":
			return hour >= 18 || hour <= 5;
	}
}

/** The cron day-of-week field of a daily request: the stated days, which the model's days must match when given. */
function intakeDays(
	stated: readonly number[],
	model: readonly (typeof WEEKDAYS)[number][] | undefined,
): { field: string; label: string } | undefined {
	const indices = model?.map((day) => WEEKDAYS.indexOf(day)).sort((left, right) => left - right);
	const key = stated.join(",");
	if (indices !== undefined && indices.join(",") !== key) return undefined;
	if (key === "0,1,2,3,4,5,6") return { field: "*", label: "every day" };
	if (key === "1,2,3,4,5") return { field: "1-5", label: "weekdays" };
	if (key === "0,6") return { field: "0,6", label: "weekends" };
	return { field: key, label: `every ${stated.map((day) => WEEKDAY_NAMES[day]).join(", ")}` };
}

/**
 * The routine's zone: the zone the excerpt states ("UTC", "Lisbon time", a city) must be exactly the model's, and the
 * model names none when the excerpt states none; then it is the host's zone.
 */
function intakeZone(
	stated: string | undefined,
	zones: readonly Construct[],
	hostZone: string,
	when: string,
): string | IntakeTimingRefusal {
	const named = new Set(zones.flatMap((construct) => (construct.type === "zone" ? [construct.zone] : [])));
	if (named.size > 1) return { refused: exactReason(when) };
	const [word] = named;
	if (stated === undefined) return word === undefined ? hostZone : { refused: differsReason(when) };
	let zone: string;
	try {
		zone = canonicalCalendarTimeZone(stated);
	} catch {
		return { refused: `the host cannot use the time zone of ${quoted(when)}` };
	}
	return zone === word ? zone : { refused: differsReason(when) };
}

// ---------------------------------------------------------------------------------------------------------------
// Dates

interface CalendarDate {
	readonly year: number;
	readonly month: number;
	readonly day: number;
}

/**
 * The date of a one-time request, read from the day the owner sent it: today, tomorrow, the next named weekday one to
 * six days ahead (the sent weekday itself is ambiguous and refuses), the next day of that number within 31 days, or a
 * day of a named month this year or, once passed, next year.
 */
function onceDate(ref: DateRef, sent: CalendarDate): CalendarDate | undefined {
	switch (ref.kind) {
		case "today":
			return sent;
		case "tomorrow":
			return shiftDate(sent, 1);
		case "weekday": {
			const ahead = (ref.day - new Date(Date.UTC(sent.year, sent.month - 1, sent.day)).getUTCDay() + 7) % 7;
			return ahead === 0 ? undefined : shiftDate(sent, ahead);
		}
		case "day": {
			if (ref.month === undefined) {
				for (let ahead = 0; ahead <= 31; ahead++) {
					const date = shiftDate(sent, ahead);
					if (date.day === ref.day) return date;
				}
				return undefined;
			}
			const thisYear = validDate(sent.year, ref.month, ref.day);
			if (thisYear && isoDate(thisYear) >= isoDate(sent)) return thisYear;
			return validDate(sent.year + 1, ref.month, ref.day);
		}
	}
}

function shiftDate(date: CalendarDate, days: number): CalendarDate {
	const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
	return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

function validDate(year: number, month: number, day: number): CalendarDate | undefined {
	const check = new Date(Date.UTC(year, month - 1, day));
	return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day
		? { year, month, day }
		: undefined;
}

function isoDate(date: CalendarDate): string {
	return `${String(date.year).padStart(4, "0")}-${pad(date.month)}-${pad(date.day)}`;
}

/** `YYYY-MM-DD HH:MM` on a 24-hour clock in the zone. */
function localStamp(instant: number, zone: string): string {
	const { year, month, day, hour, minute } = localDate(instant, zone);
	return `${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}`;
}

function localDate(instant: number, zone: string): CalendarDate & { hour: number; minute: number } {
	const parts = zoneFormat(zone).formatToParts(instant);
	const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value);
	return { year: part("year"), month: part("month"), day: part("day"), hour: part("hour"), minute: part("minute") };
}

function sameDate(left: CalendarDate, right: CalendarDate): boolean {
	return left.year === right.year && left.month === right.month && left.day === right.day;
}

function pad(value: number): string {
	return String(value).padStart(2, "0");
}

/** Digits, clock forms and other digits always carry timing; words do when any table lists them as timing words. */
function isAnchor(token: Token): boolean {
	return token.kind !== "word" || ANCHORS.has(token.text);
}
