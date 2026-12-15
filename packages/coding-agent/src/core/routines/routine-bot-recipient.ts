/** A clock request must name one complete bot, including any spaces and accents in its display name. */

import { botNameKey } from "../delegation/bot-naming.ts";
import { isShownSpan, type OwnerWords } from "../learning/owner-evidence-ledger.ts";
import { RoutineIntakeRefusal } from "./routine-contract.ts";

const DIRECT =
	/^\s*(?:(?:please|can you|could you|would you|por favor|pode|poderia)[,\s]+)*(?:ask|have|tell|assign|schedule|let|instruct|pe[cç]a|pedir|mande|agende|instrua)\s+(?:(?:the|ao|à|o|a)\s+)?/iu;
const REFERENCE = /\b(?:bot|rob[oô]|team|group|equipe|grupo)(?=\s+)|@[\p{L}\p{N}_.-]+/giu;
const EMBEDDED_ASSIGNMENT =
	/(?:^|\s)(?:ask|have|tell|assign|schedule|let|instruct|pe[cç]a|pedir|mande|agende|instrua)\s+(?:(?:the|ao|à|o|a)\s+)?$/iu;
const HANDLE = /^(@[a-z0-9][\w.-]{0,127})(?=\s|,|$)/iu;
const QUOTED = /^(?:"([^"\n]+)"|“([^”\n]+)”|'([^'\n]+)')(?=\s|,|$)/u;

function unclear(kind: "bot" | "team"): never {
	throw new Error(`The schedule needs one clear ${kind} recipient. Use an explicit name and task.`);
}

/** A quoted name can label a direct request. A quoted request or a pasted label cannot confer authority. */
export function routineNamedRecipient(source: OwnerWords): { kind: "bot" | "team"; name: string } | undefined {
	const { text } = source;
	const marker = [...text.matchAll(REFERENCE)].find(
		(hit) => !isShownSpan(source, hit.index, hit.index + hit[0].length),
	);
	if (!marker) return undefined;
	const kind = /^(?:team|group|equipe|grupo)$/iu.test(marker[0]) ? "team" : "bot";
	const direct = DIRECT.exec(text);
	if (!direct || isShownSpan(source, 0, direct[0].length)) {
		// A group mentioned as the object of a check is ordinary task text, not an implied recipient. A direct
		// address or an embedded assignment remains ambiguous and must not silently become a session routine.
		for (const hit of text.matchAll(REFERENCE)) {
			if (isShownSpan(source, hit.index, hit.index + hit[0].length)) continue;
			const before = text.slice(0, hit.index);
			if (EMBEDDED_ASSIGNMENT.test(before) || /(?:^|[,;:])\s*$/u.test(before))
				throw new Error(`The named ${kind} is embedded in the task. Its schedule recipient is unclear.`);
		}
		return undefined;
	}
	const before = text.slice(direct[0].length, marker.index).trim();
	const handle = marker[0].startsWith("@");
	let end = marker.index + marker[0].length;
	let name: string;
	if (before) {
		// "Have the Mara Vale bot check..." has an explicit end to the name.
		if (handle || /[^\p{L}\p{M}\p{N} ._-]/u.test(before)) unclear(kind);
		name = before;
	} else {
		const start = handle ? marker.index : end + /^\s*/u.exec(text.slice(end))![0].length;
		const rest = text.slice(start);
		// An unquoted display name must be delimited. A first word is never a safe fallback.
		const subject =
			HANDLE.exec(rest) ??
			QUOTED.exec(rest) ??
			/^([\p{L}\p{M}\p{N}_.-][\p{L}\p{M}\p{N} ._-]{0,127}?)(?=\s+(?:to|para|que)\s+)/iu.exec(rest);
		if (!subject) unclear(kind);
		name = (subject[1] ?? subject[2] ?? subject[3])!.trim();
		if (!handle && !HANDLE.test(name) && !QUOTED.test(rest) && [...name.matchAll(REFERENCE)].length > 0)
			unclear(kind);
		end = start + subject[0].length;
	}
	if (
		!name ||
		name.replace(/^@/u, "").length > 128 ||
		source.pasted?.some((range) => range.start < end && range.end > 0)
	)
		unclear(kind);
	for (const extra of text.slice(end).matchAll(REFERENCE)) {
		const at = end + extra.index;
		if (!isShownSpan(source, at, at + extra[0].length)) unclear(kind);
	}
	return { kind, name };
}

/** A direct assignment inside a saved task can accidentally re-send the task to its own team. */
export function routineTeamTaskRecipient(text: string): string | undefined {
	if (!DIRECT.test(text)) return undefined;
	const recipient = routineNamedRecipient({ text });
	return recipient?.kind === "team" ? recipient.name : undefined;
}

/** A literal @handle can never select another bot that happens to use it as a display name. */
export function scheduledBotId(
	name: string,
	roster: readonly { agentId: string; displayName: string; retired?: boolean }[],
): string {
	const handle = name.startsWith("@") ? name.slice(1) : undefined;
	const key = botNameKey(name);
	const found = roster.filter((bot) =>
		handle !== undefined
			? bot.agentId === handle
			: botNameKey(bot.agentId) === key || botNameKey(bot.displayName) === key,
	);
	if (found.length !== 1 || found[0]!.retired)
		throw new RoutineIntakeRefusal("admission", "The named bot is missing, retired, or ambiguous.");
	return found[0]!.agentId;
}

/** Team names and IDs are matched completely; an explicit handle names an ID only. */
export function scheduledTeamId(name: string, teams: readonly { teamId: string; name: string }[]): string {
	const handle = name.startsWith("@") ? name.slice(1) : undefined;
	const key = botNameKey(name);
	const found = teams.filter((team) =>
		handle !== undefined ? team.teamId === handle : botNameKey(team.teamId) === key || botNameKey(team.name) === key,
	);
	if (found.length !== 1) throw new RoutineIntakeRefusal("admission", "The named team is missing or ambiguous.");
	return found[0]!.teamId;
}
