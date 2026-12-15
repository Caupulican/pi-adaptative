/** Owner evidence for write access or standing leadership on a newly created root bot. */
import { isShownSpan, type OwnerEvidenceLedger, type OwnerEvidenceRecord } from "../learning/owner-evidence-ledger.ts";
import { botIdForDisplayName } from "./bot-naming.ts";

export interface ElevatedBotCreation {
	readonly agentId?: string;
	readonly displayName?: string;
	readonly canWrite?: boolean;
	readonly leader?: boolean;
	readonly forLeader?: string;
}

type OwnerEvidence = Pick<OwnerEvidenceLedger, "currentTurnSources" | "findSource">;

// shortcut: only direct single-bot directives are admitted; upgrade when a grounded intent decision can preserve authority.
const CREATE =
	/^\s*(?:(?:please|por favor)\s*[, ]\s*)?(?:(?:can|could|would)\s+you\s+|pode\s+|poderia\s+|quero\s+(?:que\s+voc[eê]\s+)?|i\s+want\s+(?:you\s+to\s+)?)?(?:create|make|add|crie|criar|cria|adicione|adicionar|fa[cç]a)\b/iu;
const BOT = /(?<![\p{L}\p{N}_])(?:bot|bots|rob[oô]|rob[oô]s)(?![\p{L}\p{N}_])/giu;
const WRITE =
	/\b(?:with\s+(?:file\s+)?write\s+(?:access|permission)|(?:that|which|who)\s+(?:can|may)\s+(?:write|edit|modify)\s+(?:the\s+)?(?:files?|code|repository|repo)|(?:with\s+)?permission\s+to\s+(?:write|edit|modify)\s+(?:files?|code|the\s+repository)|com\s+(?:acesso|permiss[aã]o)\s+(?:de|para)\s+(?:escrita|escrever|editar|alterar)(?:\s+(?:arquivos?|c[oó]digo|reposit[oó]rio))?|(?:que\s+)?pode\s+(?:escrever|editar|alterar)\s+(?:arquivos?|c[oó]digo|o\s+reposit[oó]rio))\b/iu;
const LEADER =
	/\b(?:standing\s+leader\s+bot|leader\s+bot|bot\s+l[ií]der|(?:as|como)\s+(?:a\s+|um\s+|uma\s+)?(?:standing\s+)?l(?:eader|[ií]der)|(?:that\s+is|que\s+seja|para\s+ser)\s+(?:a\s+|um\s+|uma\s+)?l(?:eader|[ií]der))\b/iu;

function escapePattern(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function namedBot(source: OwnerEvidenceRecord, nameValue: string): RegExpExecArray | undefined {
	// A model cannot absorb a qualification into an unquoted multi-word name.
	const parts = nameValue.split(/[\s._-]+/u).map(escapePattern);
	const name = parts.join("[\\s._-]+");
	const subject = `(?:"${name}"|“${name}”|'${name}'|\\x60${name}\\x60|${parts.join("[._-]+")})`;
	return (
		new RegExp(
			`\\b(?:bot|rob[oô])\\s+(?:l[ií]der\\s+)?(?:(?:named|called|chamado|chamada|de nome)\\s+)?${subject}(?![\\p{L}\\p{N}_-])`,
			"iu",
		).exec(source.text) ?? undefined
	);
}

function stated(source: OwnerEvidenceRecord, match: RegExpExecArray | null): boolean {
	return !!match && !isShownSpan(source, match.index, match.index + match[0].length);
}

function admits(source: OwnerEvidenceRecord, request: ElevatedBotCreation, sessionId: string): boolean {
	if (source.sessionId !== sessionId || source.chars !== source.text.length || source.text.length > 32_000)
		return false;
	if (source.pasted?.length) return false;
	const text = source.text;
	if (
		[request.agentId, request.displayName, request.forLeader].some(
			(name) => name !== undefined && (!name.trim() || name.length > 128),
		)
	)
		return false;
	const create = CREATE.exec(text);
	if (!stated(source, create) || /[;\n]/u.test(text)) return false;
	if (
		/\.\s+\p{L}/u.test(text) ||
		(text.includes("?") &&
			(!/^\s*(?:(?:please|por favor)\s*[, ]\s*)?(?:(?:can|could|would)\s+you|pode|poderia)\b/iu.test(text) ||
				text.indexOf("?") !== text.trimEnd().length - 1))
	)
		return false;
	const bots = [...text.matchAll(BOT)];
	if (bots.length !== 1 || !stated(source, bots[0] ?? null)) return false;
	if (
		!/^\s+(?:(?:a|an|the|new|me|um|uma|o|novo|nova|leader|standing|l[ií]der)\s+)*$/iu.test(
			text.slice(create!.index + create![0].length, bots[0]!.index),
		)
	)
		return false;
	const display = request.displayName ? namedBot(source, request.displayName) : undefined;
	if (request.displayName && !display) return false;
	const id = request.agentId ? namedBot(source, request.agentId) : undefined;
	if (request.agentId && !id && (!display || botIdForDisplayName(request.displayName!) !== request.agentId))
		return false;
	if (id && display && (id.index !== display.index || id[0].length !== display[0].length)) return false;
	const named = display ?? id;
	if (
		!named &&
		/^\s+(?:(?:named|called|chamado|chamada|nomeado|nomeada)\b|["'`]|(?!(?:with|that|which|who|as|to|for|com|que|como|para|leader|l[ií]der)\b)[\p{L}\p{N}_-]+)/iu.test(
			text.slice(bots[0]!.index + bots[0]![0].length),
		)
	)
		return false;
	const subjectEnd = named ? named.index + named[0].length : bots[0]!.index + bots[0]![0].length;
	const write = request.canWrite ? WRITE.exec(text) : undefined;
	const leader = request.leader ? LEADER.exec(text) : undefined;
	if (request.canWrite && (!stated(source, write ?? null) || write!.index < bots[0]!.index)) return false;
	if (request.leader && !stated(source, leader ?? null)) return false;
	const grants = [write, leader].filter((grant): grant is RegExpExecArray => grant !== undefined);
	let cursor = subjectEnd;
	for (const grant of grants.sort((a, b) => a.index - b.index)) {
		// "leader bot" and "bot líder" express the role as part of the subject itself.
		if (
			grant === leader &&
			grant.index <= bots[0]!.index &&
			grant.index + grant[0].length >= bots[0]!.index + bots[0]![0].length
		) {
			cursor = Math.max(cursor, grant.index + grant[0].length);
			continue;
		}
		if (grant.index < cursor || !/^\s*(?:,?\s*(?:and|e)\s+)?$/iu.test(text.slice(cursor, grant.index))) return false;
		cursor = grant.index + grant[0].length;
	}
	// A writable helper needs its own grant naming the actual supervising leader. A leader's
	// question can request read-only help but cannot grant standing access to future direct chats.
	if (request.forLeader !== undefined) {
		const owner = /^\s+(?:for\s+(?:the\s+)?leader|para\s+(?:o\s+|a\s+)?l[ií]der)\s+@?([\p{L}\p{N}_.-]+)/iu.exec(
			text.slice(cursor),
		);
		if (
			!owner ||
			owner[1]!.replace(/\.$/u, "") !== request.forLeader ||
			isShownSpan(source, cursor, cursor + owner[0].length)
		)
			return false;
		cursor += owner[0].length;
	}
	const rest = text
		.slice(cursor)
		.trim()
		.replace(/[.!?]$/u, "")
		.trimEnd();
	if (!rest || /^(?:for|with the role|com a fun[cç][aã]o|para)\s+(?:"[^"\n]+"|“[^”\n]+”)$/iu.test(rest)) return true;
	// Consume a complete short role. Conditions and scope qualifiers cannot trail a grant.
	const role =
		/^(?:to\s+(?:review|inspect|summarize|analy[sz]e|check)|(?:para|e)\s+(?:revisar|analisar|verificar|resumir))\s+([\p{L}\p{N}_-]+(?:\s+[\p{L}\p{N}_-]+){0,3})$/iu.exec(
			rest,
		);
	if (!role) return false;
	const object = role[1]!;
	if (!/\s/u.test(object)) return true;
	return (
		!/(?:^|\s)(?:if|when|after|before|only|unless|once|until|without|pending|not|no|except|but|se|quando|ap[oó]s|antes|depois|s[oó]|apenas|somente|exceto|at[eé]|sem|n[aã]o|mas)\s/iu.test(
			object,
		) &&
		/\s(?:reports?|logs?|limits?|documents?|files?|changes?|requests?|issues?|code|data|relat[oó]rios?|limites?|documentos?|arquivos?|altera[cç][oõ]es|c[oó]digo|dados)$/iu.test(
			object,
		)
	);
}

/** Validate before admission and again inside the store's create lock; never use a past turn as a grant. */
export function ownerBotCreationGuard(
	ledger: OwnerEvidence,
	request: ElevatedBotCreation,
	parentSessionId: string,
): (() => void) | undefined {
	if (!request.canWrite && !request.leader) return undefined;
	const sourceId = ledger.currentTurnSources().at(-1);
	const source = sourceId ? ledger.findSource(sourceId) : undefined;
	const elevation = {
		agentId: request.agentId,
		displayName: request.displayName,
		canWrite: request.canWrite,
		leader: request.leader,
		forLeader: request.forLeader,
	};
	if (!source || !admits(source, elevation, parentSessionId))
		throw new Error(
			"Write access and standing leadership require an explicit current owner request for this bot. Ask for one direct sentence naming the bot and the grant. Quote multi-word names and longer role descriptions. For a writable helper, include the leader's handle.",
		);
	const { sourceId: admittedSourceId, digest, text } = source;
	return () => {
		const current = ledger.findSource(admittedSourceId);
		if (
			ledger.currentTurnSources().at(-1) !== admittedSourceId ||
			!current ||
			current.digest !== digest ||
			current.text !== text ||
			!admits(current, elevation, parentSessionId)
		)
			throw new Error("The owner request for this bot changed before creation.");
	};
}
