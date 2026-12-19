/**
 * Where a System One answer decides: the owner's rule for any acceptance is P >= 0.90 (a yes) or P <= 0.10 (a no), and an
 * evidence-sufficiency answer must reach 0.90 before the judgment it covers counts. No yes/no family carries these cuts,
 * and nothing here has been measured on its own answers, so they stay the rule's own values. A looser threshold needs a
 * written reason at its use; a probability is never rounded up to reach one.
 */

import { isNoulProbability } from "../../kernel/decision/noul.ts";

export const ACCEPT_AT = 0.9;
export const ACCEPT_ABSENCE_AT = 0.1;

/** Only an explicit model probability counts here. A mechanical boolean or fallback value grants no authority. */
export function noulProbability(answer: unknown): number | undefined {
	const noul = (answer as { noul?: unknown } | undefined)?.noul;
	return isNoulProbability(noul) ? noul : undefined;
}

/** Both answers must be present and the evidence sufficient before a yes or no counts. */
export function evidencedAnswer<T extends string>(
	answer: number | undefined,
	sufficient: number | undefined,
	yes: T,
	no: T,
): T | "unasked" | "evidence_insufficient" | "open" {
	if (answer === undefined || sufficient === undefined) return "unasked";
	if (sufficient < ACCEPT_AT) return "evidence_insufficient";
	if (answer >= ACCEPT_AT) return yes;
	return answer <= ACCEPT_ABSENCE_AT ? no : "open";
}
