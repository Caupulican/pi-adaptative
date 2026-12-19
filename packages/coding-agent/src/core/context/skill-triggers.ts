/** Literal workflow phrases shared by skill discovery, catalog loading and bundled resource checks. */
const MAX_SKILL_TRIGGERS = 16;
const MAX_SKILL_TRIGGER_LENGTH = 80;

export function parseSkillTriggers(value: unknown): { triggers?: string[]; error?: string } {
	if (value === undefined) return {};
	if (!Array.isArray(value) || value.length > MAX_SKILL_TRIGGERS) {
		return { triggers: [], error: `triggers must be an array of at most ${MAX_SKILL_TRIGGERS} phrases` };
	}
	const triggers: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") return { triggers: [], error: "triggers must contain only strings" };
		const phrase = entry.trim();
		const words = triggerWords(phrase);
		if (
			phrase.length < 2 ||
			phrase.length > MAX_SKILL_TRIGGER_LENGTH ||
			!/^[\p{L}\p{N} \t'’-]+$/u.test(phrase) ||
			words.length > 8 ||
			words.length === 0
		) {
			return { triggers: [], error: "triggers must be short literal phrases of at most 8 words" };
		}
		triggers.push(phrase);
	}
	return { triggers: [...new Set(triggers)] };
}

export function triggerWords(phrase: string): string[] {
	return (
		phrase
			.normalize("NFKC")
			.toLowerCase()
			.match(/[\p{L}\p{N}]+/gu) ?? []
	);
}
