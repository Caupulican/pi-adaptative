/**
 * Fuzzy matching utilities.
 * Matches if all query characters appear in order (not necessarily consecutive).
 * Lower score = better match.
 */

export interface FuzzyMatch {
	matches: boolean;
	score: number;
}

const ASCII_WORD_BOUNDARY = new Uint8Array(128);
for (const code of [
	0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x2d /* - */, 0x5f /* _ */, 0x2e /* . */, 0x2f /* / */, 0x3a /* : */,
]) {
	ASCII_WORD_BOUNDARY[code] = 1;
}
const UNICODE_WHITESPACE_REGEX = /\s/;
const ALPHA_NUMERIC_SWAP_REGEX = /^(?<letters>[a-z]+)(?<digits>[0-9]+)$/;
const NUMERIC_ALPHA_SWAP_REGEX = /^(?<digits>[0-9]+)(?<letters>[a-z]+)$/;

function isWordBoundaryChar(text: string, index: number): boolean {
	if (index === 0) return true;
	const code = text.charCodeAt(index - 1);
	if (code < 128) return ASCII_WORD_BOUNDARY[code] === 1;
	return UNICODE_WHITESPACE_REGEX.test(text[index - 1]!);
}

function getSwappedQuery(queryLower: string): string {
	const alphaNumericMatch = ALPHA_NUMERIC_SWAP_REGEX.exec(queryLower);
	if (alphaNumericMatch) {
		return `${alphaNumericMatch.groups?.digits ?? ""}${alphaNumericMatch.groups?.letters ?? ""}`;
	}
	const numericAlphaMatch = NUMERIC_ALPHA_SWAP_REGEX.exec(queryLower);
	if (numericAlphaMatch) {
		return `${numericAlphaMatch.groups?.letters ?? ""}${numericAlphaMatch.groups?.digits ?? ""}`;
	}
	return "";
}

function matchLowerQuery(normalizedQuery: string, textLower: string): FuzzyMatch {
	if (normalizedQuery.length === 0) {
		return { matches: true, score: 0 };
	}

	if (normalizedQuery.length > textLower.length) {
		return { matches: false, score: 0 };
	}

	let queryIndex = 0;
	let score = 0;
	let lastMatchIndex = -1;
	let consecutiveMatches = 0;

	for (let i = 0; i < textLower.length && queryIndex < normalizedQuery.length; i++) {
		if (textLower[i] === normalizedQuery[queryIndex]) {
			// Reward consecutive matches
			if (lastMatchIndex === i - 1) {
				consecutiveMatches++;
				score -= consecutiveMatches * 5;
			} else {
				consecutiveMatches = 0;
				// Penalize gaps
				if (lastMatchIndex >= 0) {
					score += (i - lastMatchIndex - 1) * 2;
				}
			}

			// Reward word boundary matches
			if (isWordBoundaryChar(textLower, i)) {
				score -= 10;
			}

			// Slight penalty for later matches
			score += i * 0.1;

			lastMatchIndex = i;
			queryIndex++;
		}
	}

	if (queryIndex < normalizedQuery.length) {
		return { matches: false, score: 0 };
	}

	if (normalizedQuery === textLower) {
		score -= 100;
	}

	return { matches: true, score };
}

function matchPrepared(queryLower: string, swappedQuery: string, textLower: string): FuzzyMatch {
	const primaryMatch = matchLowerQuery(queryLower, textLower);
	if (primaryMatch.matches || !swappedQuery) {
		return primaryMatch;
	}

	const swappedMatch = matchLowerQuery(swappedQuery, textLower);
	if (!swappedMatch.matches) {
		return primaryMatch;
	}

	return { matches: true, score: swappedMatch.score + 5 };
}

export function fuzzyMatch(query: string, text: string): FuzzyMatch {
	const queryLower = query.toLowerCase();
	const textLower = text.toLowerCase();
	return matchPrepared(queryLower, getSwappedQuery(queryLower), textLower);
}

/**
 * Filter and sort items by fuzzy match quality, optionally prioritizing a caller's order before score.
 * Supports space-separated tokens: all tokens must match.
 */
export function fuzzyFilter<T>(
	items: T[],
	query: string,
	getText: (item: T) => string,
	compare?: (a: T, b: T) => number,
): T[] {
	const trimmed = query.trim();
	if (!trimmed) {
		return compare ? items.toSorted(compare) : items;
	}

	const rawTokens = trimmed.split(/\s+/);
	const tokens: Array<{ lower: string; swapped: string }> = [];
	for (const token of rawTokens) {
		if (token.length > 0) {
			const lower = token.toLowerCase();
			tokens.push({ lower, swapped: getSwappedQuery(lower) });
		}
	}

	const results: { item: T; totalScore: number }[] = [];

	for (const item of items) {
		const textLower = getText(item).toLowerCase();
		let totalScore = 0;
		let allMatch = true;

		for (const token of tokens) {
			const match = matchPrepared(token.lower, token.swapped, textLower);
			if (match.matches) {
				totalScore += match.score;
			} else {
				allMatch = false;
				break;
			}
		}

		if (allMatch) {
			results.push({ item, totalScore });
		}
	}

	results.sort((a, b) => compare?.(a.item, b.item) || a.totalScore - b.totalScore);
	return results.map((r) => r.item);
}
