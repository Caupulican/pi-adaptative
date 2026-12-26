/** Ranks eligible skill headers and owns the bounded set retained by a conversation. */

import type { SemanticDecisionEngine, SemanticEvaluationScope } from "../kernel/decision/engine.ts";
import { transientRecordDigest } from "../kernel/transient-record-decision.ts";
import type { TransientRecordPayload } from "../kernel/transient-records.ts";
import { isGreetingText } from "../kernel/turn-origin.ts";
import { sha256Json } from "../kernel/utils/sha256.ts";
import { triggerWords } from "./context/skill-triggers.ts";
import type { Skill } from "./context/skills.ts";
import type { AccountingOrigin } from "./cost/accounting-evidence.ts";
import {
	SKILL_RANKING_TIMEOUT_MS,
	type SkillRankingSource,
	SkillSemanticRanking,
	sameSkillRankingSource,
	TURN_SKILL_RANKING_TIMEOUT_MS,
} from "./skill-semantic-ranking.ts";
import { DISCOVERED_SKILL_RECORD_KIND, discoveredSkillDigest } from "./util/skill-header-record.ts";

export const EMPTY_SKILL_PROMPT_SECTIONS: readonly SkillPromptSection[] = Object.freeze([]);

const MAX_SEARCH_DESCRIPTION_CHARS = 240;
const MAX_SKILL_SEARCH_QUERY_CHARS = 500;
const MAX_SEMANTIC_SKILL_CANDIDATES = 48;
const TURN_REFRESH_THROTTLE_MS = 30_000;
const BARE_ACK_RE = /^(?:ok|yes|no|thanks|continue|proceed|done|lgtm|sure|go|yep|nope|sim|nao|não|obrigado)[.!?\s]*$/iu;
const SHORT_NON_ACTION_CHAT_RE =
	/^(?:hi|hello|hey|yo|sup|oi|ol[aá]|bom\s+dia|boa\s+tarde|boa\s+noite|good\s+(?:morning|afternoon|evening|night)|how\s+are\s+you|tudo\s+bem|thanks?|thank\s+you|obrigad[oa]|valeu|cool|nice|great|awesome|perfect|sweet|got\s+it|understood|makes\s+sense|fair|agreed|sounds\s+good|lol|haha|hehe|hmm+|huh|oh|ah|wow|bye|goodbye|tchau|see\s+you|cheers|ping|pong|ok|okay|k|kk+|yep|yeah|yup|nope|nah|sure|fine|alright|sim|n[aã]o|blz|beleza)[.!?,;\s]*$/iu;

function isNonActionSkillChat(query: string): boolean {
	return BARE_ACK_RE.test(query) || isGreetingText(query) || SHORT_NON_ACTION_CHAT_RE.test(query);
}
export const MAX_DISCOVERED_SKILL_HEADERS = 8;
export const DEFAULT_AUTO_DISCOVERED_SKILL_HEADERS = 3;
export const NEAR_DUPLICATE_SKILL_OVERLAP = 0.7;

function skillOverlapTokens(skill: Pick<Skill, "name" | "description">): Set<string> {
	const result = new Set<string>();
	for (const token of searchTerms(`${skill.name} ${skill.description}`))
		if (token.length >= 2 || /[^\u0000-\u007f]/.test(token)) result.add(token);
	return result;
}
/** Jaccard token overlap over a skill's name and description for near-duplicate suppression. */
export function skillTokenOverlap(
	left: Pick<Skill, "name" | "description">,
	right: Pick<Skill, "name" | "description">,
): number {
	const l = skillOverlapTokens(left);
	const r = skillOverlapTokens(right);
	if (l.size === 0 || r.size === 0) return 0;
	let shared = 0;
	for (const token of l) if (r.has(token)) shared++;
	return shared / (l.size + r.size - shared);
}
const PATH_MATCH_SCORE = 10;
const COMMON_QUERY_WORDS = new Set(
	"a an and are as at be by can could for from how i in into is it me of on or please should that the this to we what when where which who will with would you".split(
		" ",
	),
);

export interface SkillHeader {
	readonly name: string;
	readonly description: string;
}

export interface SkillSearchResult {
	readonly candidates: readonly SkillHeader[];
	readonly ranking?: "exact" | "format" | "intent" | "semantic" | "lexical";
	readonly semantic?: "reused" | "uncertain" | "unavailable";
	readonly ambiguous?: true;
}

export interface SkillPromptSection {
	readonly name: string;
	readonly section: string;
	readonly recordId?: string;
	readonly discovery?: { readonly sourceId: string; readonly order: number; readonly digest: string };
}

export interface SkillDiscoveryOptions {
	readonly signal?: AbortSignal;
	readonly evaluationScope?: SemanticEvaluationScope;
}

function compactDescription(description: string): string {
	const normalized = description.replace(/\s+/g, " ").trim();
	if (normalized.length <= MAX_SEARCH_DESCRIPTION_CHARS) return normalized;
	return `${normalized.slice(0, MAX_SEARCH_DESCRIPTION_CHARS - 1)}…`;
}

function searchTerms(value: string): Set<string> {
	const norm = value
		.normalize("NFKC")
		.replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2")
		.replace(/_/g, " ")
		.toLowerCase();
	return new Set((norm.match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !COMMON_QUERY_WORDS.has(word)));
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;
function bm25Idf(total: number, df: number): number {
	return Math.log((total - df + 0.5) / (df + 0.5) + 1);
}
function bm25Field(weight: number, len: number, avg: number): number {
	return weight * ((BM25_K1 + 1) / (1 + BM25_K1 * (1 - BM25_B + (BM25_B * len) / avg)));
}
function isMorphMatch(a: string, b: string): boolean {
	return a.length >= 5 && b.length >= 5 && Math.abs(a.length - b.length) <= 4 && a.slice(0, 5) === b.slice(0, 5);
}
function fieldTermScore(
	term: string,
	field: ReadonlySet<string>,
	weight: number,
	avg: number,
	total: number,
	df: ReadonlyMap<string, number>,
): number {
	if (field.size === 0) return 0;
	if (field.has(term)) return bm25Idf(total, df.get(term) ?? 0) * bm25Field(weight, field.size, avg);
	if (term.length < 5) return 0;
	const qDf = df.get(term) ?? 0;
	for (const candidate of field) {
		if (isMorphMatch(term, candidate))
			return 0.5 * bm25Idf(total, Math.max(qDf, df.get(candidate) ?? 0)) * bm25Field(weight, field.size, avg);
	}
	return 0;
}
function searchScore(entry: CatalogSkill, terms: ReadonlySet<string>, catalog: SkillCatalog): number {
	const total = catalog.entries.length;
	let score = 0;
	for (const term of terms) {
		score += fieldTermScore(term, entry.name, 3.0, catalog.avgName, total, catalog.df);
		score += fieldTermScore(term, entry.triggersTerms, 2.5, catalog.avgTriggers, total, catalog.df);
		score += fieldTermScore(term, entry.description, 2.0, catalog.avgDesc, total, catalog.df);
	}
	return score;
}

interface CatalogSkill {
	readonly skill: Skill;
	readonly header: SkillHeader;
	readonly name: ReadonlySet<string>;
	readonly description: ReadonlySet<string>;
	readonly triggersTerms: ReadonlySet<string>;
	readonly triggers?: readonly string[][];
}
interface RankedSkill {
	readonly entry: CatalogSkill;
	readonly score: number;
}
interface SkillCatalog {
	readonly entries: readonly CatalogSkill[];
	readonly byName: ReadonlyMap<string, CatalogSkill>;
	readonly df: ReadonlyMap<string, number>;
	readonly avgName: number;
	readonly avgTriggers: number;
	readonly avgDesc: number;
	readonly digest: string;
}
function sameSkillLocation(a: Skill, b: Skill): boolean {
	return a.name === b.name && a.filePath === b.filePath && a.baseDir === b.baseDir;
}
function matchesSkillSource(a: Skill, b: Skill): boolean {
	return sameSkillLocation(a, b) && a.description === b.description && sameTriggers(a, b);
}
function sameTriggers(a: Skill, b: Skill): boolean {
	return (
		a.triggers?.length === b.triggers?.length &&
		(a.triggers === undefined || a.triggers.every((t, i) => t === b.triggers?.[i]))
	);
}
function matchesCatalogSkill({ skill }: CatalogSkill, next: Skill): boolean {
	return (
		matchesSkillSource(skill, next) &&
		skill.paths?.length === next.paths?.length &&
		(skill.paths === undefined || skill.paths.every((p, i) => p === next.paths?.[i]))
	);
}
function compileCatalog(skills: readonly Skill[]): SkillCatalog {
	const entries = skills.map(
		(skill): CatalogSkill => ({
			skill: { ...skill, paths: skill.paths?.slice(), triggers: skill.triggers?.slice() },
			header: skillHeader(skill),
			name: searchTerms(skill.name),
			description: searchTerms(skill.description),
			triggersTerms: skill.triggers?.length ? searchTerms(skill.triggers.join(" ")) : new Set(),
			triggers: skill.triggers?.map(triggerWords),
		}),
	);
	const byName = new Map<string, CatalogSkill>();
	const df = new Map<string, number>();
	let nSum = 0;
	let tSum = 0;
	let dSum = 0;
	for (const entry of entries) {
		if (!byName.has(entry.skill.name)) byName.set(entry.skill.name, entry);
		nSum += entry.name.size;
		tSum += entry.triggersTerms.size;
		dSum += entry.description.size;
		for (const term of new Set([...entry.name, ...entry.triggersTerms, ...entry.description]))
			df.set(term, (df.get(term) ?? 0) + 1);
	}
	const count = Math.max(1, entries.length);
	return {
		entries,
		byName,
		df,
		avgName: Math.max(1, nSum / count),
		avgTriggers: Math.max(1, tSum / count),
		avgDesc: Math.max(1, dSum / count),
		digest: transientRecordDigest(
			JSON.stringify(skills.map((s) => [s.name, s.description, s.filePath, s.baseDir, s.paths, s.triggers])),
		),
	};
}

/** Verbs that ask for an artifact to be produced; a format word beside none of them names a topic, not a demand. */
const OUTPUT_VERBS =
	"(?:make|build|create|generate|produce|write|draw|render|design|show|give|visuali[sz]e|present|plot|mostre|mostrar|crie|criar|gere|gerar|fa[cç]a|fazer|desenhe|desenhar)";
/** Words that make a format word the name of a subject (an html parsing bug, a video player) instead of an artifact. */
const SUBJECT_FOLLOWER =
	"(?!\\s+(?:parsing|parser|player|codec|decoder|encoder|driver|stream|streaming|call|buffer|element|tag|api|playback|bug|renderer|rendering|library|loader|loading|handler|error|crash|syntax))";

/** A demand for the artifact `noun` names: a producing verb, then at most four words, then the noun. */
function makeDemand(noun: string): RegExp {
	return new RegExp(
		`(?<![\\p{L}\\p{N}])${OUTPUT_VERBS}(?![\\p{L}\\p{N}])(?:\\s+[\\p{L}\\p{N}'-]+){0,4}?\\s+${noun}(?![\\p{L}\\p{N}])${SUBJECT_FOLLOWER}`,
		"iu",
	);
}

/** A demand that names the format as the output ("as an html page", "in html", "into mermaid"). */
function formatDemand(noun: string): RegExp {
	return new RegExp(
		`(?<![\\p{L}\\p{N}])(?:as|in|into|como|em)(?![\\p{L}\\p{N}])\\s+(?:(?:an?|the|uma?|o|a)\\s+)?${noun}(?![\\p{L}\\p{N}])${SUBJECT_FOLLOWER}`,
		"iu",
	);
}

const FLOW_NOUN =
	"(?:flow\\s*films?|living\\s+diagrams?|animated\\s+(?:diagrams?|flow\\s*charts?|process(?:\\s+diagrams?)?)|fluxogramas?\\s+animados?)";
const DIAGRAM_NOUN =
	"(?:diagrams?|diagramas?|flow\\s*charts?|fluxogramas?|mermaid|svg|sequence\\s+charts?|concept\\s+maps?|architecture|arquitetura|graphs?|grafos?)";
const HTML_ARTIFACT_NOUN =
	"(?:html\\s+(?:pages?|files?|documents?|explainers?|reports?|slides?)|web\\s*pages?|charts?|bar\\s+charts?|line\\s+charts?|plots?|heatmaps?|sankey|timelines?|dashboards?|visual(?:ization)?s?|gr[aá]ficos?|visualiza[cç][aã]o)";
const HTML_FORMAT_NOUN =
	"(?:html(?:\\s+(?:pages?|files?|documents?))?|web\\s*pages?|dashboards?|heatmaps?|sankey|visual(?:ization)?s?|visualiza[cç][aã]o)";
const VIDEO_NOUN = "(?:videos?|screencasts?|v[ií]deos?)";

/** Output-format routes ordered by priority (`explain-flow > explain-html > explain-diagram > explain-video`). */
const OUTPUT_FORMAT_SKILL_ROUTES: ReadonlyArray<{ readonly skill: string; readonly demands: readonly RegExp[] }> = [
	{
		skill: "explain-flow",
		demands: [
			makeDemand(FLOW_NOUN),
			formatDemand(FLOW_NOUN),
			/(?<![\p{L}\p{N}])(?:flow\s*film|living\s+diagram|animated\s+flow\s*chart|fluxograma\s+animado)(?![\p{L}\p{N}])/iu,
		],
	},
	{
		skill: "explain-html",
		demands: [
			makeDemand(HTML_ARTIFACT_NOUN),
			formatDemand(HTML_FORMAT_NOUN),
			new RegExp(
				`(?<![\\p{L}\\p{N}])(?:bar\\s+chart|line\\s+chart|heatmap|sankey|dashboard|mostre\\s+visualmente|gr[aá]fico\\s+interativo)(?![\\p{L}\\p{N}])${SUBJECT_FOLLOWER}`,
				"iu",
			),
		],
	},
	{
		skill: "explain-diagram",
		demands: [
			makeDemand(DIAGRAM_NOUN),
			formatDemand(DIAGRAM_NOUN),
			/(?<![\p{L}\p{N}])(?:draw|desenhe)\s+(?:me\s+|up\s+|out\s+)?(?:an?|the|how|what|this|that|it|uma?|o|a|como|isso)(?![\p{L}\p{N}])/iu,
		],
	},
	{
		skill: "explain-video",
		demands: [
			makeDemand(VIDEO_NOUN),
			formatDemand(VIDEO_NOUN),
			/\b(?:explainer|narrated)\s+(?:videos?|walkthroughs?|explainers?)\b/i,
			/\bscreencasts?\b/i,
			/\b3b1b\b/i,
			/\b(?:as|into|to)\s+(?:an?\s+)?mp4\b/i,
		],
	},
];

function prepareSkillQuery(rawQuery: string) {
	const query = rawQuery.trim().slice(0, MAX_SKILL_SEARCH_QUERY_CHARS);
	const normalizedQuery = query.normalize("NFKC").toLowerCase();
	const explicitFormat = query
		? OUTPUT_FORMAT_SKILL_ROUTES.find((route) =>
				route.demands.some((demand) => positiveMatch(normalizedQuery, demand)),
			)?.skill
		: undefined;
	return { query, normalizedQuery, explicitFormat };
}

const TEAM_DESIGN_SKILL = "design-bot-team";
// shortcut: bounded English/Portuguese team-formation phrases; extend only with observed missed requests.
const TEAM_DESIGN_DEMAND =
	/\b(?:build|create|design|form|organize|set\s+up|need|want|montar|monte|criar|crie|formar|forme|organizar|organize|quero|preciso)\s+(?:(?:me|my|a|an|the|first|new|own|our|full|complete|persistent|permanent|de|uma?|minha|meu|primeir[ao]|nova?|pr[oó]pria|persistente)\s+){0,5}(?:(?:ai|bot|agent)\s+team|(?:team|equipe|time)\s+(?:complet[ao]\s+)?(?:of|de|da)\s+(?:(?:ai|ia)\s+)?(?:agents?|agentes?|bots?|ai|ia)|(?:ai|ia)\s+(?:team|workforce|equipe))(?![\p{L}\p{N}])(?!\s+(?:meeting|message|task|schedule|reuni[aã]o|mensagem|tarefa|agenda)\b)/iu;

function positiveMatch(query: string, pattern: RegExp): boolean {
	const matches = query.matchAll(new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`));
	for (const match of matches) if (!negatedPrefix(query, match.index ?? 0)) return true;
	return false;
}

function negatedPrefix(query: string, index: number): boolean {
	const clause =
		query
			.slice(0, index)
			.split(/[!?;\n]|(?<!\be\.g)(?:\.(?!g\.)|(?<!\be)\.)/iu)
			.pop() ?? "";
	const words = clause.replace(/[^\p{L}\p{N}'’]+/gu, " ");
	return (
		/(?:\b(?:no|not|never|without|dont|não|nao|sem)\b|\bdon['’]t\b)(?:\s+\S+){0,5}\s*$/iu.test(words) ||
		/\b(?:e\.g\.|for\s+example|por\s+exemplo)\s*(?:[:,]\s*)?(?:[\p{L}\p{N}'’]+\s+){0,2}$/iu.test(clause)
	);
}

function matchesTriggers(
	{ skill, triggers }: CatalogSkill,
	query: string,
	words: readonly RegExpMatchArray[],
): boolean {
	if (!triggers?.length) return false;
	if (
		skill.name === "evidence-gated-tdd" &&
		!positiveMatch(
			query,
			/\b(?:tdd|test[- ]driven development|test[- ]first|red[- /]green|desenvolvimento\s+orientado\s+a\s+testes)\b/iu,
		)
	)
		return false;
	return triggers.some((parts) => {
		return words.some((word, index) => {
			if (!parts.every((part, offset) => words[index + offset]?.[0] === part)) return false;
			const start = word.index ?? 0;
			const last = words[index + parts.length - 1];
			const end = (last?.index ?? start) + (last?.[0].length ?? 0);
			return !/[.!?;\n]/u.test(query.slice(start, end)) && !negatedPrefix(query, start);
		});
	});
}

function demandedTeamDesign(query: string): boolean {
	return positiveMatch(query, TEAM_DESIGN_DEMAND);
}

function skillHeader(skill: Skill): SkillHeader {
	return Object.freeze({ name: skill.name, description: compactDescription(skill.description) });
}

function headerSelection(skill: Skill, order: number, id = skillHeaderId(skill.name)): SkillHeaderSelection {
	const header = skillHeader(skill);
	const sourceId = sha256Json([
		skill.filePath,
		skill.baseDir,
		skill.description,
		...(skill.triggers === undefined ? [] : [skill.triggers]),
	]);
	const section = `DISCOVERED SKILL [${id}] ${JSON.stringify(header.name)}\n${header.description}\nUse the skill vault if you need its body.`;
	return {
		skill: { ...skill },
		header,
		section: Object.freeze({
			name: header.name,
			recordId: id,
			section,
			discovery: Object.freeze({ sourceId, order, digest: discoveredSkillDigest(section, sourceId, order) }),
		}),
	};
}
type SkillHeaderSelection = { skill: Skill; header: SkillHeader; section: SkillPromptSection };
const skillHeaderId = (name: string): string => `skill-${name}`;

interface SkillDiscoveryDeps {
	getEligibleSkills(): readonly Skill[];
	refreshSkills?: () => void;
	matchesWorkPaths(skill: Skill): boolean;
	workPathsRevision(): number;
	getSemanticEngine?(): SemanticDecisionEngine | undefined;
	getSemanticProvider?(): string | undefined;
	now(): number;
	getOrigin?(): AccountingOrigin | undefined;
}

/** Selects from the eligible catalog and retains only headers this conversation has discovered. */
export class SkillDiscovery {
	private readonly selected = new Map<string, SkillHeaderSelection>();
	private generation = 0;
	private restored = false;
	private latestOrder = 0;
	private workflowRevision = 0;
	private lastDiscoverRefreshAt = 0;
	private headerProjection: readonly SkillPromptSection[] | undefined;
	private catalog: SkillCatalog | undefined;
	private recentRank?: {
		catalog: SkillCatalog;
		query: string;
		autoUnconfigured: boolean;
		pathsRevision: number;
		ranked: readonly RankedSkill[];
		candidates: readonly SkillHeader[];
	};

	private readonly deps: SkillDiscoveryDeps;
	private readonly semanticRanking: SkillSemanticRanking;

	constructor(deps: SkillDiscoveryDeps) {
		this.deps = deps;
		this.semanticRanking = new SkillSemanticRanking(deps.now);
	}

	clear(): void {
		this.selected.clear();
		this.restored = false;
		this.headerProjection = undefined;
		this.catalog = undefined;
		this.recentRank = undefined;
		this.semanticRanking.clear();
		this.latestOrder = 0;
		this.lastDiscoverRefreshAt = 0;
		this.generation++;
	}

	restoreSkillHeaders(
		readRecord: (
			id: string,
		) => { readonly content: string | undefined; readonly record: TransientRecordPayload | undefined } | undefined,
	): void {
		if (this.restored) return;
		this.restored = true;
		if (this.selected.size > 0) return;
		const eligible = this.deps.getEligibleSkills();
		const restored: (SkillHeaderSelection & { order: number })[] = [];
		const ids = Array.from({ length: MAX_DISCOVERED_SKILL_HEADERS }, (_, index) => String(index + 1));
		const eligibleByName = new Map(eligible.map((skill) => [skill.name, skill]));
		for (const name of eligibleByName.keys()) ids.push(skillHeaderId(name));
		for (const id of ids) {
			const prior = readRecord(id);
			const record = prior?.record as
				| (TransientRecordPayload & { name?: unknown; sourceId?: unknown; order?: unknown })
				| undefined;
			if (
				record?.v !== 1 ||
				record.k !== DISCOVERED_SKILL_RECORD_KIND ||
				typeof record.name !== "string" ||
				typeof record.order !== "number" ||
				!Number.isSafeInteger(record.order) ||
				record.order <= 0
			)
				continue;
			const skill = eligibleByName.get(record.name);
			if (!skill || (id.startsWith("skill-") && id !== skillHeaderId(skill.name))) continue;
			const entry = headerSelection(skill, record.order, id);
			if (entry.section.discovery?.sourceId === record.sourceId && entry.section.section === prior?.content)
				restored.push({ ...entry, order: record.order });
		}
		for (const { order, ...entry } of restored.sort((a, b) => a.order - b.order)) {
			if (entry.skill.triggers !== undefined) this.workflowRevision++;
			this.selectHeader(entry);
			this.latestOrder = order;
		}
	}

	hasSelectedHeaders(): boolean {
		return this.selected.size > 0;
	}

	previewSkillHeaders(
		inventory?: readonly Skill[],
		isEligible?: (skill: Skill) => boolean,
	): readonly SkillPromptSection[] {
		if (this.selected.size === 0) return EMPTY_SKILL_PROMPT_SECTIONS;
		const skills = inventory ?? this.deps.getEligibleSkills();
		const current = new Set<string>();
		for (const skill of skills) {
			const selected = this.selected.get(skill.name);
			if (
				selected &&
				sameSkillLocation(selected.skill, skill) &&
				sameTriggers(selected.skill, skill) &&
				(!isEligible || isEligible(skill))
			) {
				if (selected.skill.description !== skill.description) {
					const order = selected.section.discovery?.order ?? ++this.latestOrder;
					this.selected.set(skill.name, headerSelection(skill, order));
					this.headerProjection = undefined;
				}
				current.add(skill.name);
				if (current.size === this.selected.size) break;
			}
		}
		for (const name of this.selected.keys()) {
			if (current.has(name)) continue;
			this.selected.delete(name);
			this.headerProjection = undefined;
		}
		if (this.selected.size === 0) return EMPTY_SKILL_PROMPT_SECTIONS;
		this.headerProjection ??= Object.freeze([...this.selected.values()].map((entry) => entry.section));
		return this.headerProjection;
	}

	async search(rawQuery: string, options: SkillDiscoveryOptions = {}): Promise<SkillSearchResult> {
		options.signal?.throwIfAborted();
		const { query, normalizedQuery, explicitFormat } = prepareSkillQuery(rawQuery);
		if (!query) return { candidates: [] };
		let eligible = this.deps.getEligibleSkills();
		const generation = this.generation;
		const direct = this.findDirect(eligible, normalizedQuery, explicitFormat);
		if (direct) return this.remember(direct.skill, direct.ranking);
		const terms = searchTerms(query);
		if (terms.size === 0) return { candidates: [] };
		let source = this.semanticSource();

		let prepared = this.prepareSearch(this.captureCatalog(eligible), normalizedQuery, terms);
		let refreshed = false;
		const refresh = (): SkillSearchResult | undefined => {
			if (refreshed || !this.deps.refreshSkills) return undefined;
			refreshed = true;
			this.deps.refreshSkills();
			eligible = this.deps.getEligibleSkills();
			if (generation !== this.generation) return { candidates: [] };
			const direct = this.findDirect(eligible, normalizedQuery, explicitFormat);
			if (direct) return this.remember(direct.skill, direct.ranking);
			prepared = this.prepareSearch(this.captureCatalog(eligible), normalizedQuery, terms);
			source = this.semanticSource();
			return undefined;
		};
		const couldBeExact = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalizedQuery);
		if (!prepared.ranked[0] || (prepared.ranked[0].score <= 0 && (!source || couldBeExact))) {
			const found = refresh();
			if (found) return found;
		}
		if (prepared.ranked.length === 0) return { candidates: [] };
		if (
			!source ||
			(prepared.ranked[0]?.score === 0 && (BARE_ACK_RE.test(normalizedQuery) || isGreetingText(query)))
		) {
			if (!source) this.semanticRanking.clear();
			return this.lexicalResult(prepared.ranked, "unavailable");
		}
		const deadline = this.deps.now() + SKILL_RANKING_TIMEOUT_MS;
		let timeoutMs: number | undefined;
		while (source && prepared.ranked.length > 0) {
			const rankingSource = source;
			const semantic = await this.semanticRanking.rank({
				source: rankingSource,
				query,
				catalogDigest: prepared.catalog.digest,
				candidates: prepared.candidates,
				origin: this.deps.getOrigin?.(),
				evaluationScope: options.evaluationScope,
				signal: options.signal,
				timeoutMs,
			});
			options.signal?.throwIfAborted();
			const current = this.captureCatalog(this.deps.getEligibleSkills());
			if (generation !== this.generation) return { candidates: [] };
			if (!this.isRankingCurrent(rankingSource, prepared, current)) {
				return this.lexicalResult(this.prepareSearch(current, normalizedQuery, terms).ranked, "unavailable");
			}
			const chosen = semantic.kind === "match" ? current.byName.get(semantic.name) : undefined;
			if (chosen) {
				const result = this.remember(chosen.skill, "semantic");
				return semantic.reused ? { ...result, semantic: "reused" } : result;
			}

			if (!prepared.ranked[0]?.score && !refreshed && this.deps.refreshSkills) {
				const found = refresh();
				if (found) return found;
				if (prepared.catalog !== current) {
					timeoutMs = Math.floor(deadline - this.deps.now());
					if (semantic.kind !== "unavailable" && timeoutMs > 0) continue;
					return this.lexicalResult(prepared.ranked, "unavailable");
				}
				if (!sameSkillRankingSource(rankingSource, source))
					return this.lexicalResult(prepared.ranked, "unavailable");
			}
			if (semantic.kind === "uncertain" || semantic.kind === "unavailable") {
				return this.lexicalResult(prepared.ranked, semantic.kind);
			}
			const result: SkillSearchResult = { candidates: [], ranking: "semantic" };
			return semantic.reused ? { ...result, semantic: "reused" } : result;
		}
		return this.lexicalResult(prepared.ranked, "unavailable");
	}

	/** Selects up to top-K eligible skills per turn using deterministic lexical/path scoring with semantic fallback. */
	async discoverTopK(
		rawQuery: string,
		options: SkillDiscoveryOptions & { readonly limit?: number } = {},
	): Promise<readonly SkillHeader[]> {
		options.signal?.throwIfAborted();
		const { query, normalizedQuery, explicitFormat } = prepareSkillQuery(rawQuery);
		if (!query) return [];
		const limit = Math.max(1, Math.min(options.limit ?? MAX_DISCOVERED_SKILL_HEADERS, MAX_DISCOVERED_SKILL_HEADERS));
		let eligible = this.deps.getEligibleSkills();
		const generation = this.generation;
		const previousWorkflow = this.workflowRevision;
		const picked = new Map<string, SkillHeader>();
		const pickedSkills: Skill[] = [];
		const collect = (skill: Skill, ranking: NonNullable<SkillSearchResult["ranking"]>): void => {
			if (picked.has(skill.name) || picked.size >= limit) return;
			const header = this.remember(skill, ranking).candidates[0];
			if (header) {
				picked.set(skill.name, header);
				pickedSkills.push(skill);
			}
		};
		let direct = this.findDirect(eligible, normalizedQuery, explicitFormat);
		if (direct) collect(direct.skill, direct.ranking);
		const terms = searchTerms(query);
		if (terms.size > 0 && picked.size < limit && !isNonActionSkillChat(normalizedQuery)) {
			let prepared = this.prepareSearch(this.captureCatalog(eligible), normalizedQuery, terms);
			const canRefresh =
				this.lastDiscoverRefreshAt === 0 ||
				this.deps.now() - this.lastDiscoverRefreshAt >= TURN_REFRESH_THROTTLE_MS;
			if (!direct && !prepared.ranked[0]?.score && this.deps.refreshSkills && canRefresh) {
				this.lastDiscoverRefreshAt = this.deps.now();
				this.deps.refreshSkills();
				eligible = this.deps.getEligibleSkills();
				if (generation !== this.generation) return [];
				direct = this.findDirect(eligible, normalizedQuery, explicitFormat);
				if (direct) collect(direct.skill, direct.ranking);
				prepared = this.prepareSearch(this.captureCatalog(eligible), normalizedQuery, terms);
			}
			if (!direct) {
				const words = [...normalizedQuery.matchAll(/[\p{L}\p{N}]+/gu)];
				const matched = (entry: CatalogSkill) => matchesTriggers(entry, normalizedQuery, words);
				const workflow =
					prepared.ranked.find(({ entry }) => matched(entry))?.entry ??
					(prepared.ranked.length < prepared.catalog.entries.length
						? prepared.catalog.entries.find(matched)
						: undefined);
				if (workflow) collect(workflow.skill, "intent");
			}
			const legacy = prepared.catalog.entries.some((entry) => entry.skill.triggers !== undefined)
				? this.prepareSearch(prepared.catalog, normalizedQuery, terms, true)
				: prepared;
			for (const entry of legacy.ranked) {
				if (entry.score <= 0 || picked.size >= limit) break;
				const candidateSkill = entry.entry.skill;
				const duplicateSelected = [...this.selected.values()].some(
					(existing) =>
						existing.skill.name !== candidateSkill.name &&
						skillTokenOverlap(existing.skill, candidateSkill) >= NEAR_DUPLICATE_SKILL_OVERLAP,
				);
				if (
					duplicateSelected ||
					pickedSkills.some(
						(existing) => skillTokenOverlap(existing, candidateSkill) >= NEAR_DUPLICATE_SKILL_OVERLAP,
					)
				) {
					continue;
				}
				collect(candidateSkill, "lexical");
			}
			const semanticCandidates = legacy.candidates;
			if (picked.size === 0 && semanticCandidates.length > 0 && (terms.size > 1 || normalizedQuery.length > 3)) {
				const source = this.semanticSource();
				if (source) {
					const semantic = await this.semanticRanking.rank({
						source,
						query,
						catalogDigest: legacy.catalog.digest,
						candidates: semanticCandidates,
						origin: this.deps.getOrigin?.(),
						evaluationScope: options.evaluationScope,
						signal: options.signal,
						timeoutMs: TURN_SKILL_RANKING_TIMEOUT_MS,
						armCooldown: true,
					});
					options.signal?.throwIfAborted();
					if (generation === this.generation && semantic.kind === "match") {
						const current = this.captureCatalog(this.deps.getEligibleSkills());
						if (generation === this.generation && this.isRankingCurrent(source, legacy, current)) {
							const chosen = current.byName.get(semantic.name);
							if (chosen) collect(chosen.skill, "semantic");
						}
					}
				}
			}
		}
		if (generation === this.generation && this.workflowRevision === previousWorkflow) this.clearWorkflowHeader();
		return [...picked.values()];
	}
	private findDirect(
		skills: readonly Skill[],
		query: string,
		explicitFormat: string | undefined,
	): { skill: Skill; ranking: "exact" | "format" | "intent" } | undefined {
		const exact = skills.find((skill) => skill.name.toLowerCase() === query);
		if (exact) return { skill: exact, ranking: "exact" };
		const format = explicitFormat ? skills.find((skill) => skill.name === explicitFormat) : undefined;
		if (format) return { skill: format, ranking: "format" };
		const team = demandedTeamDesign(query) ? skills.find((skill) => skill.name === TEAM_DESIGN_SKILL) : undefined;
		return team ? { skill: team, ranking: "intent" } : undefined;
	}
	private isRankingCurrent(
		source: SkillRankingSource,
		prepared: NonNullable<SkillDiscovery["recentRank"]>,
		current: SkillCatalog,
	): boolean {
		return (
			sameSkillRankingSource(source, this.semanticSource()) &&
			current === prepared.catalog &&
			this.deps.workPathsRevision() === prepared.pathsRevision
		);
	}

	private semanticSource(): SkillRankingSource | undefined {
		const engine = this.deps.getSemanticEngine?.();
		const caps = engine?.capabilities();
		return engine && caps?.choice && caps.boolean
			? { engine, provider: this.deps.getSemanticProvider?.() }
			: undefined;
	}
	private captureCatalog(skills: readonly Skill[]): SkillCatalog {
		const cur = this.catalog;
		if (cur?.entries.length === skills.length && cur.entries.every((e, i) => matchesCatalogSkill(e, skills[i]!)))
			return cur;
		this.recentRank = undefined;
		this.catalog = compileCatalog(skills);
		return this.catalog;
	}

	private prepareSearch(
		catalog: SkillCatalog,
		query: string,
		terms: ReadonlySet<string>,
		autoUnconfigured = false,
	): NonNullable<SkillDiscovery["recentRank"]> {
		const pathsRevision = this.deps.workPathsRevision();
		const recent = this.recentRank;
		if (
			recent?.catalog === catalog &&
			recent.query === query &&
			recent.pathsRevision === pathsRevision &&
			recent.autoUnconfigured === autoUnconfigured
		)
			return recent;
		const ranked = catalog.entries
			.filter((entry) => !autoUnconfigured || entry.skill.triggers === undefined)
			.map((entry) => {
				const score = searchScore(entry, terms, catalog);
				return {
					entry,
					score: score > 0 && this.deps.matchesWorkPaths(entry.skill) ? score + PATH_MATCH_SCORE : score,
				};
			})
			.sort((l, r) => r.score - l.score || l.entry.skill.name.localeCompare(r.entry.skill.name))
			.slice(0, MAX_SEMANTIC_SKILL_CANDIDATES);
		this.recentRank = {
			catalog,
			query,
			autoUnconfigured,
			pathsRevision,
			ranked,
			candidates: ranked.map(({ entry }) => entry.header),
		};
		return this.recentRank;
	}
	private lexicalResult(ranked: readonly RankedSkill[], semantic: "uncertain" | "unavailable"): SkillSearchResult {
		const best = ranked[0];
		if (!best || best.score <= 0) return { candidates: [], ranking: "lexical", semantic };
		if (ranked[1] !== undefined && Math.abs(best.score - ranked[1].score) <= 1e-9)
			return { candidates: [], ranking: "lexical", semantic, ambiguous: true };
		return { ...this.remember(best.entry.skill, "lexical"), semantic };
	}

	private remember(skill: Skill, ranking: NonNullable<SkillSearchResult["ranking"]>): SkillSearchResult {
		if (skill.triggers !== undefined) this.workflowRevision++;
		const existing = this.selected.get(skill.name);
		if (existing && matchesSkillSource(existing.skill, skill)) {
			return { candidates: [existing.header], ranking };
		}
		const entry = headerSelection(skill, ++this.latestOrder);
		this.selectHeader(entry);
		return { candidates: [entry.header], ranking };
	}

	/** Loaded bodies have their own retention policy. */
	private clearWorkflowHeader(): void {
		for (const [name, selection] of this.selected) {
			if (selection.skill.triggers === undefined) continue;
			this.selected.delete(name);
			this.headerProjection = undefined;
		}
	}

	private selectHeader(entry: SkillHeaderSelection): void {
		if (entry.skill.triggers !== undefined) this.clearWorkflowHeader();
		this.selected.delete(entry.header.name);
		this.selected.set(entry.header.name, entry);
		if (this.selected.size > MAX_DISCOVERED_SKILL_HEADERS) {
			const oldest = this.selected.keys().next();
			if (!oldest.done) this.selected.delete(oldest.value);
		}
		this.headerProjection = undefined;
	}
}
