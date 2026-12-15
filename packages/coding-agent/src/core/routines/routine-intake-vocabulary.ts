/** Closed language vocabularies and lexical types for the routine intake timing grammar. */
import {
	type CiTerminalConclusion,
	GITHUB_THREAD_EVENT_KINDS,
	type GithubThreadEventKind,
} from "../events/host-event-contract.ts";

export const PARTS_OF_DAY = ["morning", "noon", "afternoon", "evening", "night"] as const;
export type PartOfDay = (typeof PARTS_OF_DAY)[number];
export const INTERVAL_UNITS = ["minute", "hour", "day", "week"] as const;
export type IntervalUnit = (typeof INTERVAL_UNITS)[number];

// ---------------------------------------------------------------------------------------------------------------
// Language tables (accents removed, lowercase): the closed vocabulary. Each construct is read with one language's
// table only; digits, clock forms, am/pm, zones and zone abbreviations are shared.

export type CiOutcome = Exclude<CiTerminalConclusion, "startup_failure"> | "finish";

export interface Language {
	readonly numbers: ReadonlyMap<string, number>;
	readonly conjunctions: readonly string[];
	readonly weekdays: ReadonlyMap<string, readonly [day: number, plural: boolean]>;
	readonly weekdaySuffixes: readonly string[];
	readonly dayGroups: readonly (readonly [string, readonly [days: readonly number[], plural: boolean]])[];
	readonly rangeFrom: readonly string[];
	readonly rangeTo: readonly string[];
	readonly listJoin: readonly string[];
	readonly dayMarkers: readonly string[];
	readonly parts: readonly (readonly [string, readonly [PartOfDay, plural: boolean]])[];
	readonly partCadence: readonly (readonly [string, PartOfDay])[];
	readonly todayParts: readonly (readonly [string, PartOfDay])[];
	/** Words between a number and a part of the day that make the number an hour ("9 in the morning"). */
	readonly partSuffixes: readonly string[];
	readonly allWeek: readonly string[];
	readonly daily: readonly string[];
	readonly weekly: readonly string[];
	readonly monthly: readonly string[];
	readonly intervalMarkers: readonly string[];
	/** Interval units; null marks a unit the host cannot schedule, which refuses. */
	readonly units: ReadonlyMap<string, IntervalUnit | null>;
	/** Interval fractions after a marker, in minutes ("half an hour"). */
	readonly fractions: readonly (readonly [string, number])[];
	/** Intervals without a marker, in minutes ("hourly"). */
	readonly bareIntervals: readonly (readonly [string, number])[];
	/** "de N em N <unit>": the step interval's two words. */
	readonly step?: readonly [from: string, by: string];
	readonly monthDayMarkers: readonly string[];
	/** Whether a month-day marker takes a plain number ("todo dia 15"), not only an ordinal ("every 15th"). */
	readonly bareMonthDay: boolean;
	readonly ordinalSuffixes: readonly string[];
	readonly first: readonly string[];
	readonly dayWords: readonly string[];
	readonly ofWords: readonly string[];
	readonly theWords: readonly string[];
	readonly months: ReadonlyMap<string, number>;
	readonly today: readonly string[];
	readonly tomorrow: readonly string[];
	/** Markers that make any number an hour ("at", "às", "a las"). */
	readonly clockMarkers: readonly string[];
	/** Markers that are also ordinary words (Portuguese "a", Spanish "la"): an hour needs more words after the number. */
	readonly weakClockMarkers: readonly string[];
	/** Words that make a plain number a clock without a marker ("o'clock"). */
	readonly clockSuffixes: readonly string[];
	/** Hour words after a marked number ("às 9 horas"). */
	readonly hourWords: readonly string[];
	readonly namedClocks: readonly (readonly [string, readonly [hour: number, noon: boolean]])[];
	readonly minuteJoin: readonly string[];
	readonly namedMinutes: readonly (readonly [string, number])[];
	readonly clockMinus: readonly string[];
	readonly refusalWords: readonly string[];
	readonly everyOther: readonly string[];
	/** Working hours: no fixed hour the host can schedule. */
	readonly businessHours: readonly string[];
	/** Meals, ends of day, meetings and the sun: events, not hours. */
	readonly eventWords: readonly string[];
	readonly whileWords: readonly string[];
	readonly negations: readonly string[];
	/** Openers of a time window ("between", "from", "das"); "to"-words and "and"-words close it. */
	readonly windowFrom: readonly string[];
	readonly windowTo: readonly string[];
	readonly windowAnd: readonly string[];
	/** Openers of a duration before a unit ("for", "durante"). */
	readonly durations: readonly string[];
	/** Openers that are a duration only with a count or an upcoming-word ("in 10 minutes", "nos próximos dias"). */
	readonly countedDurations: readonly string[];
	readonly upcoming: readonly string[];
	/** Openers of a stated start ("starting", "a partir de"). */
	readonly starts: readonly string[];
	/** Before a weekday: an ordinal or relative week ("first Monday", "next Friday"), which refuses. */
	readonly ordinals: readonly string[];
	readonly nth: readonly string[];
	readonly nthNouns: readonly string[];
	readonly last: readonly string[];
	readonly until: readonly string[];
	readonly bounds: readonly string[];
	readonly within: readonly string[];
	readonly times: readonly string[];
	readonly fractionWords: readonly string[];
	readonly pastTo: readonly string[];
	readonly connectors: readonly string[];
	readonly eventStanding: readonly string[];
	readonly eventNext: readonly string[];
	/** Bare words that make a CI watch one-time ("when", "quando", "cuando"). */
	readonly nextWords: readonly string[];
	/** Conditions that state no lifetime ("if", "se", "si"). */
	readonly ifWords: readonly string[];
	/** Words a CI watch's excerpt may hold around its subject and outcome ("is", "the", "der", "se"). */
	readonly eventFillers: readonly string[];
	/** Closed fillers a timing excerpt may hold around its constructs. */
	readonly fillers: readonly string[];
	readonly zoneBefore: readonly string[];
	readonly zoneAfter: readonly string[];
	/** Zone names without a city the runtime knows ("Pacific time"), which refuse. */
	readonly zoneWords: readonly string[];
	/** Timing words beyond the number, weekday, unit, month and date tables. */
	readonly anchors: readonly string[];
	/** Weekday and month abbreviations: never read, always timing. */
	readonly abbreviations: readonly string[];
	readonly ciSubjects: readonly string[];
	readonly outcomes: Readonly<Record<CiOutcome, readonly string[]>>;
	/** A GitHub watch's thread words ("pr", "pull request", "issue"). */
	readonly githubSubjects: readonly string[];
	/** Occurrence words and the kind each names; the longest phrase wins ("review comment" before "review"). */
	readonly githubKinds: readonly (readonly [string, GithubThreadEventKind])[];
	/** The owner's own pull requests ("my pr"): those the signed-in login opened. */
	readonly githubOwn: readonly string[];
	/** Words right before a typed branch name. */
	readonly githubBranchWords: readonly string[];
	/** Words a GitHub watch's excerpt may hold around its subject and occurrence ("someone", "new", "posted"). */
	readonly githubFillers: readonly string[];
}

const list = (phrases: string): readonly string[] => phrases.split("|");

function kindTable(
	entries: Readonly<Record<GithubThreadEventKind, string>>,
): readonly (readonly [string, GithubThreadEventKind])[] {
	return GITHUB_THREAD_EVENT_KINDS.flatMap((kind) => list(entries[kind]).map((phrase) => [phrase, kind] as const));
}
const WORKWEEK = [1, 2, 3, 4, 5] as const;
const WEEKEND = [0, 6] as const;

/** Zone abbreviations a zone name could stand for in several ways; written in capitals, each refuses. */
export const ZONE_ABBREVIATIONS: ReadonlySet<string> = new Set(
	list(
		"est|edt|cst|cdt|mst|mdt|pst|pdt|et|ct|mt|pt|akst|akdt|hst|cet|cest|eet|eest|wet|west|bst|ist|jst|kst|aest|aedt|acst|acdt|awst|nzst|nzdt|brt|brst|art|clt|clst|cot|pet|msk|sgt|hkt|pht|wib|ict",
	),
);

/** Zone cities whose names are also ordinary words or names: a zone only when capitalized and marked as one. */
export const ORDINARY_CITIES: ReadonlySet<string> = new Set(
	list(
		"christmas|easter|wake|midway|center|resolute|oral|nome|lima|fortaleza|bahia|boa vista|phoenix|regina|stanley|casey|davis|palmer|troll|darwin|sydney|adelaide|sofia|santiago|jersey|guernsey|canary|madeira|reunion|cayenne|chihuahua|salta|cordoba|asuncion|antigua|cocos|lagos|anchorage|whitehorse|buenos aires|la paz|la rioja|el salvador|costa rica|puerto rico|santo domingo|los angeles|san juan|san luis|casablanca|recife|campo grande|porto velho|rio branco|porto novo|punta arenas|belem|grand turk|glace bay|goose bay|swift current|rankin inlet|cambridge bay|coral harbour|tell city|new salem|broken hill|lord howe|lower princes|beulah|creston|knox|marengo|monticello|vevay|winamac|petersburg|vincennes|chita|kirov|samara|mendoza|merida|norfolk|dawson|wallis|bermuda|bougainville|monaco|malta|truk",
	),
);

function weekdayTable(...days: readonly string[]): ReadonlyMap<string, readonly [number, boolean]> {
	const table = new Map<string, readonly [number, boolean]>();
	for (const [day, names] of days.entries()) {
		const [singular = "", plural = ""] = names.split(" ");
		for (const name of list(singular)) table.set(name, [day, false]);
		if (plural) for (const name of list(plural)) table.set(name, [day, true]);
	}
	return table;
}

function groupTable(
	workweek: string,
	workweekPlural: string,
	weekend: string,
	weekendPlural: string,
): readonly (readonly [string, readonly [readonly number[], boolean]])[] {
	return [
		...list(workweek).map((phrase) => [phrase, [WORKWEEK, false]] as const),
		...list(workweekPlural).map((phrase) => [phrase, [WORKWEEK, true]] as const),
		...list(weekend).map((phrase) => [phrase, [WEEKEND, false]] as const),
		...list(weekendPlural).map((phrase) => [phrase, [WEEKEND, true]] as const),
	];
}

function partTable(entries: Readonly<Partial<Record<PartOfDay, string>>>, plural: boolean) {
	return Object.entries(entries).flatMap(([part, phrases]) =>
		list(phrases ?? "").map((phrase) => [phrase, [part as PartOfDay, plural]] as const),
	);
}

function partList(entries: Readonly<Partial<Record<PartOfDay, string>>>): readonly (readonly [string, PartOfDay])[] {
	return Object.entries(entries).flatMap(([part, phrases]) =>
		list(phrases ?? "").map((phrase) => [phrase, part as PartOfDay] as const),
	);
}

function monthTable(...months: readonly string[]): ReadonlyMap<string, number> {
	return new Map(months.flatMap((names, index) => list(names).map((name) => [name, index + 1] as const)));
}

function unitTable(units: Readonly<Record<IntervalUnit | "refuse", string>>): ReadonlyMap<string, IntervalUnit | null> {
	return new Map(
		Object.entries(units).flatMap(([unit, words]) =>
			list(words).map((word) => [word, unit === "refuse" ? null : (unit as IntervalUnit)] as const),
		),
	);
}

const ENGLISH: Language = {
	numbers: new Map(
		Object.entries({
			one: 1,
			two: 2,
			three: 3,
			four: 4,
			five: 5,
			six: 6,
			seven: 7,
			eight: 8,
			nine: 9,
			ten: 10,
			eleven: 11,
			twelve: 12,
			thirteen: 13,
			fourteen: 14,
			fifteen: 15,
			sixteen: 16,
			seventeen: 17,
			eighteen: 18,
			nineteen: 19,
			twenty: 20,
			thirty: 30,
			forty: 40,
			fifty: 50,
			sixty: 60,
		}),
	),
	conjunctions: list("and"),
	weekdays: weekdayTable(
		"sunday sundays",
		"monday mondays",
		"tuesday tuesdays",
		"wednesday wednesdays",
		"thursday thursdays",
		"friday fridays",
		"saturday saturdays",
	),
	weekdaySuffixes: [],
	dayGroups: groupTable(
		"weekday|workday|work day|working day|business day",
		"weekdays|workdays|work days|working days|business days",
		"weekend",
		"weekends",
	),
	rangeFrom: list("from"),
	rangeTo: list("to|through|thru"),
	listJoin: list("and"),
	dayMarkers: list("every|each"),
	parts: [
		...partTable({ morning: "morning", afternoon: "afternoon", evening: "evening", night: "night" }, false),
		...partTable(
			{ morning: "mornings", afternoon: "afternoons", evening: "evenings", night: "nights|nightly" },
			true,
		),
	],
	partCadence: partList({
		morning: "every morning|each morning",
		afternoon: "every afternoon|each afternoon",
		evening: "every evening|each evening",
		night: "every night|each night",
	}),
	todayParts: partList({
		morning: "this morning",
		afternoon: "this afternoon",
		evening: "this evening",
		night: "tonight",
	}),
	partSuffixes: list("in the|at"),
	allWeek: list(
		"every single day|including weekends|including the weekend|7 days a week|seven days a week|all week|every day of the week|each day of the week",
	),
	daily: list("every day|each day|daily|everyday|once a day|once per day|once daily"),
	weekly: list("every week|each week|weekly|once a week|once per week"),
	monthly: list(
		"of every month|of each month|of the month|every month|each month|monthly|once a month|once per month",
	),
	intervalMarkers: list("every|each"),
	units: unitTable({
		minute: "minute|minutes|min|mins",
		hour: "hour|hours|hr|hrs",
		day: "day|days",
		week: "week|weeks",
		refuse: "second|seconds|sec|secs|month|months|year|years",
	}),
	fractions: [
		["half hour", 30],
		["half an hour", 30],
		["quarter hour", 15],
		["quarter of an hour", 15],
	],
	bareIntervals: [
		["hourly", 60],
		["half hourly", 30],
		["once an hour", 60],
		["once per hour", 60],
	],
	monthDayMarkers: list("every|each"),
	bareMonthDay: false,
	ordinalSuffixes: list("st|nd|rd|th"),
	first: list("first"),
	dayWords: list("day"),
	ofWords: list("of"),
	// "the 2" is ordinary English ("the 2 open PRs"); an English day number needs an ordinal suffix or "day".
	theWords: [],
	months: monthTable(
		"january",
		"february",
		"march",
		"april",
		"may",
		"june",
		"july",
		"august",
		"september",
		"october",
		"november",
		"december",
	),
	today: list("today"),
	tomorrow: list("tomorrow"),
	clockMarkers: list("at"),
	weakClockMarkers: [],
	clockSuffixes: list("o clock"),
	hourWords: [],
	namedClocks: [
		["noon", [12, true]],
		["midday", [12, true]],
		["midnight", [0, false]],
	],
	minuteJoin: [],
	namedMinutes: [],
	clockMinus: [],
	refusalWords: list(
		"except|excluding|twice|thrice|yearly|annually|quarterly|biweekly|fortnightly|bimonthly|semiannually|semimonthly|day after tomorrow",
	),
	everyOther: list("every other|each other"),
	businessHours: list("business hours|working hours|work hours|office hours|opening hours|core hours|after hours"),
	eventWords: list(
		"lunch|lunchtime|lunch time|lunch break|breakfast|brunch|dinner|supper|eod|eob|cob|end of day|end of the day|end of business|close of business|end of the month|end of month|end of the week|end of week|start of the week|start of the month|beginning of the week|beginning of the month|standup|stand up|sunrise|sunset|dawn|dusk|bedtime",
	),
	whileWords: list("while|whilst|as long as|so long as"),
	negations: list("not|never|no|don t|dont|do not|doesn t|does not|won t|without"),
	windowFrom: list("between|from"),
	windowTo: list("to|through|thru|till|until"),
	windowAnd: list("and"),
	durations: list("for|during|over|within|throughout"),
	countedDurations: list("in"),
	upcoming: list("next|following|coming|few|couple|rest"),
	starts: list("starting|beginning|effective|as of|commencing|starting from|beginning from|starting on|beginning on"),
	ordinals: list("first|second|third|fourth|fifth|last|next|this|coming|following"),
	nth: list("first|second|third|fourth|fifth"),
	nthNouns: list("week|month"),
	last: list("last"),
	until: list("until|till|til"),
	bounds: list("before|after|by"),
	within: list("in|during|throughout"),
	times: list("times"),
	fractionWords: list("half|quarter"),
	pastTo: list("past|to"),
	connectors: list("the|of|on"),
	eventStanding: list("every time|each time|whenever|any time|anytime|every single time"),
	eventNext: list("next time|the next time"),
	nextWords: list("when|once|as soon as"),
	ifWords: list("if|in case"),
	eventFillers: list(
		"is|are|was|were|be|gets|get|got|goes|go|went|turns|turn|turned|has|have|had|comes|come|back|run|runs|running|attempt|attempts|any|my|our|its|it|ever|again|whether|either|for|status|result|results",
	),
	fillers: list("a|an|the|at|on|in|of|and|or|please|pls|also|too|then|but|though|only|just|me|us|sharp"),
	zoneBefore: [],
	zoneAfter: list("time|timezone|time zone|standard time|daylight time"),
	zoneWords: list(
		"pacific|eastern|central|mountain|atlantic|alaska|alaskan|hawaii|hawaiian|arizona|brasilia|brazil|brazilian|british|european|india|indian|china|chinese|japan|japanese|korea|korean|australian|israel|greenwich|universal|zulu|coordinated|standard|daylight|summer|winter",
	),
	anchors: list(
		"every|each|daily|everyday|hourly|weekly|monthly|nightly|tonight|noon|midday|midnight|lunchtime|am|pm|clock|past|half|quarter|other|first|second|third|fourth|fifth|last|next|except|excluding|twice|thrice|yearly|annually|quarterly|biweekly|fortnightly|weekday|weekdays|weekend|weekends|workday|workdays|business|working|morning|mornings|afternoon|afternoons|evening|evenings|night|nights|utc|gmt",
	),
	abbreviations: list("mon|tue|tues|wed|weds|thu|thur|thurs|fri|jan|feb|apr|jun|jul|aug|sep|sept|oct|nov"),
	ciSubjects: list("ci|build|builds|pipeline|pipelines|workflow|workflows|job|jobs|checks|actions|test|tests"),
	outcomes: {
		failure: list("fail|fails|failed|failing|failure|failures|break|breaks|broke|broken|red"),
		success: list("pass|passes|passed|passing|succeed|succeeds|succeeded|success|successful|successfully|green"),
		cancelled: list("cancel|cancels|cancelled|canceled|cancelling|canceling|cancellation"),
		timed_out: list("time out|timed out|times out|timeout|timeouts|expire|expires|expired"),
		skipped: list("skip|skips|skipped"),
		neutral: list("neutral"),
		action_required: list("action required|requires action|needs action"),
		stale: list("stale"),
		finish: list(
			"finish|finishes|finished|finishing|complete|completes|completed|completing|end|ends|ended|done|conclude|concludes|concluded",
		),
	},
	githubSubjects: list("pr|prs|pull request|pull requests|issue|issues|thread|threads|github"),
	githubKinds: kindTable({
		"pull-request-comment": "comment|comments|commented|commenting|reply|replies|replied",
		"review-comment":
			"review comment|review comments|inline comment|inline comments|code comment|code comments|line comment|line comments",
		"review-submitted":
			"review|reviews|reviewed|reviewing|approve|approves|approved|approval|request changes|requests changes|requested changes|changes requested",
		"review-requested":
			"review request|review requests|review requested|requests a review|requested a review|requests my review|requested my review|asks for a review|asked for a review|asks for my review|asked for my review|my review is requested|requests review|requested review|asks me to review|asked me to review",
		"issue-assigned": "assign|assigns|assigned|assignment|gets assigned",
		"pull-request-merged": "merge|merges|merged|merging|gets merged",
		"pull-request-closed": "close|closes|closed|closing|gets closed",
	}),
	githubOwn: list("my pr|my prs|my pull request|my pull requests"),
	githubBranchWords: list("branch"),
	githubFillers: list(
		"someone|somebody|anyone|anybody|new|by|to|with|from|there|post|posts|posted|leave|leaves|left|add|adds|added|write|writes|wrote|written",
	),
};

const PORTUGUESE: Language = {
	numbers: new Map(
		Object.entries({
			um: 1,
			uma: 1,
			dois: 2,
			duas: 2,
			tres: 3,
			quatro: 4,
			cinco: 5,
			seis: 6,
			sete: 7,
			oito: 8,
			nove: 9,
			dez: 10,
			onze: 11,
			doze: 12,
			treze: 13,
			catorze: 14,
			quatorze: 14,
			quinze: 15,
			dezesseis: 16,
			dezasseis: 16,
			dezessete: 17,
			dezassete: 17,
			dezoito: 18,
			dezenove: 19,
			dezanove: 19,
			vinte: 20,
			trinta: 30,
			quarenta: 40,
			cinquenta: 50,
			sessenta: 60,
		}),
	),
	conjunctions: list("e"),
	weekdays: weekdayTable(
		"domingo domingos",
		"segunda segundas",
		"terca tercas",
		"quarta quartas",
		"quinta quintas",
		"sexta sextas",
		"sabado sabados",
	),
	weekdaySuffixes: list("feira|feiras"),
	dayGroups: groupTable(
		"dia util|dia de semana",
		"dias uteis|dias de semana",
		"fim de semana|final de semana",
		"fins de semana|finais de semana",
	),
	rangeFrom: list("de|da|desde"),
	rangeTo: list("a|ate"),
	listJoin: list("e"),
	dayMarkers: list("todas as|todos os|toda|todo|a cada|cada"),
	parts: [
		...partTable(
			{ morning: "manha", afternoon: "tarde", evening: "fim de tarde|fim da tarde", night: "noite" },
			false,
		),
		...partTable({ morning: "manhas", afternoon: "tardes", night: "noites" }, true),
	],
	partCadence: partList({
		morning: "toda manha|todas as manhas|cada manha|a cada manha",
		afternoon: "toda tarde|todas as tardes|cada tarde|a cada tarde",
		evening: "todo fim de tarde|todo fim da tarde",
		night: "toda noite|todas as noites|cada noite|a cada noite",
	}),
	todayParts: partList({
		morning: "esta manha|hoje de manha|hoje pela manha",
		afternoon: "esta tarde|hoje a tarde|hoje de tarde",
		night: "esta noite|hoje a noite|hoje de noite",
	}),
	partSuffixes: list("da|de|pela|a"),
	allWeek: list(
		"todo santo dia|7 dias por semana|sete dias por semana|7 dias na semana|sete dias na semana|toda a semana|a semana toda|a semana inteira|inclusive fins de semana|inclusive nos fins de semana|incluindo fins de semana|incluindo os fins de semana|inclusive fim de semana|incluindo o fim de semana|todos os dias da semana|todo dia da semana|cada dia da semana",
	),
	daily: list("todo dia|todos os dias|a cada dia|cada dia|diariamente|diario|diaria|uma vez por dia|uma vez ao dia"),
	weekly: list("toda semana|todas as semanas|a cada semana|cada semana|semanal|semanalmente|uma vez por semana"),
	monthly: list(
		"de cada mes|de todo mes|de todos os meses|do mes|todo mes|todos os meses|a cada mes|cada mes|mensal|mensalmente|uma vez por mes",
	),
	intervalMarkers: list("a cada|cada"),
	units: unitTable({
		minute: "minuto|minutos|min",
		hour: "hora|horas",
		day: "dia|dias",
		week: "semana|semanas",
		refuse: "segundo|segundos|mes|meses|ano|anos",
	}),
	fractions: [
		["meia hora", 30],
		["quarto de hora", 15],
		["um quarto de hora", 15],
	],
	bareIntervals: [
		["de hora em hora", 60],
		["de meia em meia hora", 30],
	],
	step: ["de", "em"],
	monthDayMarkers: list("todo dia|todos os dias"),
	bareMonthDay: true,
	ordinalSuffixes: list("º|ª"),
	first: list("primeiro"),
	dayWords: list("dia"),
	ofWords: list("de"),
	theWords: [],
	months: monthTable(
		"janeiro",
		"fevereiro",
		"marco",
		"abril",
		"maio",
		"junho",
		"julho",
		"agosto",
		"setembro",
		"outubro",
		"novembro",
		"dezembro",
	),
	today: list("hoje"),
	tomorrow: list("amanha"),
	clockMarkers: list("as|pelas|ao"),
	weakClockMarkers: list("a"),
	clockSuffixes: [],
	hourWords: list("horas|hora|h"),
	namedClocks: [
		["meio dia", [12, true]],
		["meia noite", [0, false]],
	],
	minuteJoin: list("e"),
	namedMinutes: [
		["e meia", 30],
		["e um quarto", 15],
		["e quarto", 15],
	],
	clockMinus: [],
	refusalWords: list(
		"exceto|excluindo|salvo|menos|anual|anualmente|quinzenal|quinzenalmente|bimestral|trimestral|semestral|depois de amanha",
	),
	everyOther: list("dia sim dia nao|dia sim e dia nao|semana sim semana nao"),
	businessHours: list(
		"horario comercial|horario de trabalho|horario de expediente|horario de servico|horario util|horas uteis|expediente",
	),
	eventWords: list(
		"almoco|hora do almoco|cafe da manha|jantar|janta|fim do dia|final do dia|fim do expediente|final do expediente|fim do mes|final do mes|inicio do mes|comeco do mes|fim da semana|final da semana|inicio da semana|reuniao|nascer do sol|por do sol|amanhecer|anoitecer",
	),
	whileWords: list("enquanto|contanto que"),
	negations: list("nao|nunca|nem|jamais|sem"),
	windowFrom: list("entre|de|da|das|desde"),
	windowTo: list("a|as|ate"),
	windowAnd: list("e"),
	durations: list("durante|por|daqui a|dentro de|ao longo de"),
	countedDurations: list("em|nos|nas|pelos|pelas"),
	upcoming: list("proximos|proximas|seguintes"),
	starts: list("a partir de|a partir do|a partir da|a partir das|a partir dos|comecando|iniciando"),
	ordinals: list(
		"primeira|primeiro|terceira|ultima|ultimo|proxima|proximo|esta|este|nesta|neste|essa|esse|nessa|nesse",
	),
	nth: list("primeira|primeiro|segunda|segundo|terceira|terceiro|quarta|quarto|quinta|quinto|sexta|ultima|ultimo"),
	nthNouns: list("semana|vez|parte|quinzena|hora|mes"),
	last: list("ultimo|ultima"),
	until: list("ate"),
	bounds: list("antes|depois"),
	within: list("em|durante"),
	times: list("vezes"),
	fractionWords: [],
	pastTo: list("para"),
	connectors: list("o|a|os|as|de|da|do|das|dos|ao|aos|no|na|nos|nas|pela|pelas"),
	eventStanding: list(
		"toda vez|toda vez que|sempre que|cada vez|cada vez que|todas as vezes|todas as vezes que|qualquer vez que",
	),
	eventNext: list(
		"proxima vez|proxima vez que|a proxima vez|a proxima vez que|na proxima vez|na proxima vez que|da proxima vez|da proxima vez que",
	),
	nextWords: list("quando|assim que|logo que"),
	ifWords: list("se|caso"),
	eventFillers: list(
		"der|derem|fica|ficar|ficou|ficarem|estiver|estiverem|esta|estao|for|forem|seja|meu|minha|nosso|nossa|algum|alguma|que|execucao|execucoes|rodada|resultado|rodar|rodarem|voltar|novamente|de novo",
	),
	fillers: list(
		"o|a|os|as|de|da|do|das|dos|em|no|na|nos|nas|e|ou|ao|aos|pela|pelo|pelas|pelos|por favor|favor|tambem|me|so|somente|apenas|entao|mas",
	),
	zoneBefore: list("hora|horario|fuso|fuso horario|hora oficial"),
	zoneAfter: [],
	zoneWords: [],
	anchors: list(
		"todo|toda|todos|todas|cada|diariamente|diario|diaria|semanal|semanalmente|mensal|mensalmente|anual|anualmente|quinzenal|quinzenalmente|bimestral|trimestral|semestral|meio|meia|quarto|util|uteis|fim|fins|final|finais|exceto|excluindo|salvo|menos|vez|vezes|primeiro|primeira|ultimo|ultima|proximo|proxima|feira|feiras|manha|manhas|tarde|tardes|noite|noites|utc|gmt",
	),
	abbreviations: list("seg|qua|qui|sab|jan|fev|abr|mai|jun|jul|dez"),
	ciSubjects: list("ci|build|builds|pipeline|pipelines|workflow|workflows|job|jobs|teste|testes|checks|actions"),
	outcomes: {
		failure: list(
			"falha|falhas|falhar|falhou|falharem|falhando|falho|falhe|falhem|der erro|deu erro|der falha|derem erro|quebra|quebrar|quebrou|quebrado|quebrada|vermelho|vermelha",
		),
		success: list("passa|passar|passou|passarem|passando|passe|passem|sucesso|aprovado|aprovada|aprovar|verde"),
		cancelled: list("cancelado|cancelada|cancelar|cancelou|cancele|cancelamento"),
		timed_out: list("expira|expirar|expirou|tempo esgotado|timeout"),
		skipped: list("pulado|pulada|pular|pulou|ignorado|ignorada"),
		neutral: list("neutro|neutra"),
		action_required: list("requer acao|exige acao|acao necessaria"),
		stale: [],
		finish: list(
			"termina|terminar|terminou|terminarem|termine|terminem|conclui|concluir|concluiu|conclua|acaba|acabar|acabou|acabe|acabem|finaliza|finalizar|finalizou|finalize",
		),
	},
	githubSubjects: list("pr|prs|pull request|pull requests|issue|issues|github"),
	githubKinds: kindTable({
		"pull-request-comment":
			"comentar|comentarem|comentou|comenta|comente|comentem|comentario|comentarios|responder|responderem|respondeu|resposta|respostas",
		"review-comment":
			"comentario de revisao|comentarios de revisao|comentario de review|comentarios de review|comentario no codigo|comentarios no codigo|comentario de codigo|comentarios de codigo|comentario inline|comentarios inline",
		"review-submitted":
			"revisar|revisarem|revisou|revise|revisem|revisao|revisoes|review|reviews|aprovar|aprovarem|aprovou|aprove|aprovem|aprovado|aprovada|aprovacao|pedir mudancas|pedirem mudancas|pediu mudancas|pedir alteracoes|pedirem alteracoes|pediu alteracoes",
		"review-requested":
			"pedido de revisao|pedidos de revisao|pedir revisao|pedirem revisao|pediu revisao|pedir minha revisao|pedirem minha revisao|pediu minha revisao|solicitar revisao|solicitarem revisao|solicitou revisao|solicitar minha revisao|solicitou minha revisao|pedido de review|pedir review|pediu review",
		"issue-assigned":
			"atribuir|atribuirem|atribuiu|atribuido|atribuida|atribuicao|designar|designarem|designou|designado|designada",
		"pull-request-merged":
			"merge|mergear|mergearem|mergeou|mergeado|mergeada|integrar|integrarem|integrou|integrado|integrada",
		"pull-request-closed": "fechar|fecharem|fechou|fechado|fechada|encerrar|encerrarem|encerrou|encerrado|encerrada",
	}),
	githubOwn: list(
		"meu pr|meus prs|minha pr|minhas prs|meu pull request|meus pull requests|minha pull request|minhas pull requests",
	),
	githubBranchWords: list("branch|ramo"),
	githubFillers: list(
		"alguem|novo|nova|novos|novas|por|para|com|um|uma|houver|tiver|mim|postar|postarem|postou|postado|deixar|deixarem|deixou|escrever|escreverem|escreveu|adicionar|adicionarem|adicionou",
	),
};

const SPANISH: Language = {
	numbers: new Map(
		Object.entries({
			un: 1,
			uno: 1,
			una: 1,
			dos: 2,
			tres: 3,
			cuatro: 4,
			cinco: 5,
			seis: 6,
			siete: 7,
			ocho: 8,
			nueve: 9,
			diez: 10,
			once: 11,
			doce: 12,
			trece: 13,
			catorce: 14,
			quince: 15,
			dieciseis: 16,
			diecisiete: 17,
			dieciocho: 18,
			diecinueve: 19,
			veinte: 20,
			veintiuno: 21,
			veintidos: 22,
			veintitres: 23,
			veinticuatro: 24,
			veinticinco: 25,
			veintiseis: 26,
			veintisiete: 27,
			veintiocho: 28,
			veintinueve: 29,
			treinta: 30,
			cuarenta: 40,
			cincuenta: 50,
			sesenta: 60,
		}),
	),
	conjunctions: list("y"),
	weekdays: weekdayTable("domingo domingos", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado sabados"),
	weekdaySuffixes: [],
	dayGroups: groupTable(
		"dia laborable|dia habil",
		"dias laborables|dias habiles|entre semana",
		"fin de semana",
		"fines de semana",
	),
	rangeFrom: list("de|del|desde"),
	rangeTo: list("a|al|hasta"),
	listJoin: list("y|e"),
	dayMarkers: list("todos los|todas las|cada|los"),
	parts: [
		...partTable({ morning: "la manana", afternoon: "tarde", night: "noche" }, false),
		...partTable({ morning: "mananas", afternoon: "tardes", night: "noches" }, true),
	],
	partCadence: partList({
		morning: "cada manana|todas las mananas",
		afternoon: "cada tarde|todas las tardes",
		night: "cada noche|todas las noches",
	}),
	todayParts: partList({ morning: "esta manana", afternoon: "esta tarde", night: "esta noche" }),
	partSuffixes: list("de|de la|por|por la"),
	allWeek: list(
		"toda la semana|7 dias a la semana|siete dias a la semana|incluidos los fines de semana|incluidos fines de semana|incluyendo los fines de semana|incluyendo fines de semana|todos los dias de la semana|cada dia de la semana",
	),
	daily: list("todos los dias|cada dia|diariamente|a diario|diario|diaria|una vez al dia|una vez por dia"),
	weekly: list("cada semana|todas las semanas|semanal|semanalmente|una vez por semana|una vez a la semana"),
	monthly: list("de cada mes|del mes|cada mes|todos los meses|mensual|mensualmente|una vez al mes|una vez por mes"),
	intervalMarkers: list("cada"),
	units: unitTable({
		minute: "minuto|minutos|min",
		hour: "hora|horas",
		day: "dia|dias",
		week: "semana|semanas",
		refuse: "segundo|segundos|mes|meses|ano|anos",
	}),
	fractions: [
		["media hora", 30],
		["cuarto de hora", 15],
		["un cuarto de hora", 15],
	],
	bareIntervals: [],
	monthDayMarkers: list("cada dia|todos los dias"),
	bareMonthDay: true,
	ordinalSuffixes: list("º|ª"),
	first: list("primero|primer"),
	dayWords: list("dia"),
	ofWords: list("de|del"),
	theWords: list("el"),
	months: monthTable(
		"enero",
		"febrero",
		"marzo",
		"abril",
		"mayo",
		"junio",
		"julio",
		"agosto",
		"septiembre|setiembre",
		"octubre",
		"noviembre",
		"diciembre",
	),
	today: list("hoy"),
	tomorrow: list("manana"),
	clockMarkers: list("a las|a la"),
	weakClockMarkers: list("las|la"),
	clockSuffixes: list("en punto"),
	hourWords: list("horas|hora|h"),
	namedClocks: [
		["mediodia", [12, true]],
		["medianoche", [0, false]],
	],
	minuteJoin: list("y"),
	namedMinutes: [
		["y media", 30],
		["y cuarto", 15],
	],
	clockMinus: list("menos"),
	refusalWords: list(
		"excepto|salvo|excluyendo|menos|anual|anualmente|quincenal|quincenalmente|bimestral|trimestral|semestral|pasado manana",
	),
	everyOther: list("dia por medio|dia si dia no|dia si y dia no"),
	businessHours: list(
		"horario laboral|horario de oficina|horario comercial|horario de trabajo|horas de oficina|horas laborales|horas habiles|jornada laboral",
	),
	eventWords: list(
		"almuerzo|hora del almuerzo|hora de comer|comida|comer|desayuno|cena|fin del dia|final del dia|fin de la jornada|final de la jornada|fin de mes|fin del mes|final del mes|inicio del mes|principio de mes|reunion|amanecer|atardecer|anochecer",
	),
	whileWords: list("mientras|mientras que"),
	negations: list("no|nunca|jamas|ni|sin"),
	windowFrom: list("entre|de|del|desde"),
	windowTo: list("a|al|hasta|a las"),
	windowAnd: list("y"),
	durations: list("durante|por|dentro de|a lo largo de"),
	countedDurations: list("en|los|las"),
	upcoming: list("proximos|proximas|siguientes"),
	starts: list("a partir de|a partir del|empezando|comenzando|iniciando"),
	ordinals: list("primer|primero|primera|segundo|tercer|ultimo|ultima|proximo|proxima|este|esta"),
	nth: list("primera|segunda|tercera|cuarta|quinta|ultima|primer|segundo|tercer|cuarto|quinto|ultimo"),
	nthNouns: list("semana|mes"),
	last: list("ultimo|ultima"),
	until: list("hasta"),
	bounds: list("antes|despues"),
	within: list("en|durante"),
	times: list("veces"),
	fractionWords: [],
	pastTo: [],
	connectors: list("el|la|los|las|de|del|al|a"),
	eventStanding: list("cada vez|cada vez que|siempre que|todas las veces|todas las veces que"),
	eventNext: list("proxima vez|proxima vez que|la proxima vez|la proxima vez que"),
	nextWords: list("cuando|en cuanto|apenas|tan pronto como"),
	ifWords: list("si|en caso de que"),
	eventFillers: list(
		"se|este|esten|quede|queda|quedan|ponga|pone|ponen|mi|mis|nuestro|nuestra|algun|alguna|que|ejecucion|ejecuciones|resultado|sea|esta|estan|vuelva|de nuevo|otra vez",
	),
	fillers: list("el|la|los|las|de|del|a|al|en|y|e|o|u|por|por favor|favor|tambien|me|solo|solamente|pero|entonces"),
	zoneBefore: list("hora|horario|huso horario|hora oficial"),
	zoneAfter: [],
	zoneWords: [],
	anchors: list(
		"todos|todas|cada|diario|diaria|diariamente|semanal|semanalmente|mensual|mensualmente|anual|anualmente|quincenal|quincenalmente|bimestral|trimestral|semestral|mediodia|medianoche|media|cuarto|laborables|laborable|habiles|habil|fin|fines|excepto|salvo|excluyendo|menos|vez|veces|primer|primero|primera|ultimo|ultima|proximo|proxima|manana|mananas|tarde|tardes|noche|noches|utc|gmt",
	),
	abbreviations: list("lun|mie|jue|vie|ene|abr|dic"),
	ciSubjects: list(
		"ci|build|builds|pipeline|pipelines|workflow|workflows|job|jobs|prueba|pruebas|test|tests|checks|actions",
	),
	outcomes: {
		failure: list(
			"falla|fallas|fallar|fallo|fallan|falle|fallen|fallido|fallida|fallando|rompe|romper|rompio|rompa|rompan|roto|rota|rojo|roja",
		),
		success: list("pasa|pasar|paso|pasan|pase|pasen|exito|exitoso|exitosa|verde"),
		cancelled: list("cancelado|cancelada|cancelar|cancelo|cancele|cancelen"),
		timed_out: list("expira|expirar|expiro|tiempo agotado|timeout"),
		skipped: list("omitido|omitida|saltado|saltada"),
		neutral: list("neutro|neutra"),
		action_required: list("requiere accion|accion requerida"),
		stale: [],
		finish: list(
			"termina|terminar|termino|terminen|termine|concluye|concluir|concluyo|concluya|acaba|acabar|acabo|acabe|acaben|finaliza|finalizar|finalizo|finalice",
		),
	},
	githubSubjects: list("pr|prs|pull request|pull requests|issue|issues|github"),
	githubKinds: kindTable({
		"pull-request-comment":
			"comentar|comenten|comente|comento|comenta|comentario|comentarios|responder|respondan|responda|respondio|respuesta|respuestas",
		"review-comment":
			"comentario de revision|comentarios de revision|comentario de review|comentarios de review|comentario en el codigo|comentarios en el codigo|comentario de codigo|comentarios de codigo|comentario inline|comentarios inline",
		"review-submitted":
			"revisar|revisen|revise|reviso|revision|revisiones|review|reviews|aprobar|aprueben|apruebe|aprobo|aprobado|aprobada|aprobacion|pedir cambios|pidan cambios|pida cambios|pidio cambios",
		"review-requested":
			"solicitud de revision|solicitudes de revision|pedir revision|pidan revision|pida revision|pidio revision|pedir mi revision|pidan mi revision|pida mi revision|pidio mi revision|solicitar revision|soliciten revision|solicite revision|solicito revision|solicitar mi revision|soliciten mi revision|solicito mi revision",
		"issue-assigned": "asignar|asignen|asigne|asigno|asignado|asignada|asignacion",
		"pull-request-merged":
			"merge|mergear|mergeen|mergee|mergeo|mergeado|mergeada|fusionar|fusionen|fusione|fusiono|fusionado|fusionada",
		"pull-request-closed": "cerrar|cierren|cierre|cerro|cerrado|cerrada",
	}),
	githubOwn: list("mi pr|mis pr|mis prs|mi pull request|mis pull requests"),
	githubBranchWords: list("rama|branch"),
	githubFillers: list(
		"alguien|nuevo|nueva|nuevos|nuevas|para|con|un|una|haya|hay|publicar|publiquen|publique|publico|publicado|dejar|dejen|deje|dejo|escribir|escriban|escriba|escribio|agregar|agreguen|agregue|agrego",
	),
};

export const LANGUAGES: readonly Language[] = [ENGLISH, PORTUGUESE, SPANISH];

/**
 * Words that collide with ordinary words of another table (articles, "once", "dos", "may", "marco") are read only
 * inside a construct and never demand one.
 */
const NOT_ANCHORS = new Set(["a", "an", "um", "uma", "un", "una", "once", "dos", "doce", "may", "marco"]);
export const ANCHORS: ReadonlySet<string> = new Set(
	LANGUAGES.flatMap((language) => [
		...language.numbers.keys(),
		...language.weekdays.keys(),
		...language.units.keys(),
		...language.months.keys(),
		...language.today,
		...language.tomorrow,
		...language.anchors,
		...language.abbreviations,
	]).filter((word) => !NOT_ANCHORS.has(word)),
);
