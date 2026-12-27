/**
 * Lint and type-check suppressions a change adds. A suppression hides what a check found, so the completion
 * account must answer for each one; the scan reads added lines only, never the words of the file it edits.
 */

/**
 * Comment-form directives that silence a linter or type checker. Anchoring each one on its comment marker keeps
 * source that only names a directive (a pattern, a doc sentence) out of the scan.
 */
const SUPPRESSION_DIRECTIVE =
	/(?:\/\/|\/\*|#|--)\s*(@ts-(?:ignore|expect-error|nocheck)|eslint-disable|biome-ignore|type:\s*ignore|noqa|pylint:\s*disable|nolint)\b|^\s*(#!?\[allow\()/;
const SCRIPT_PATH = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/** Prose files describe a directive; they never apply one. */
const PROSE_PATH = /\.(?:md|mdx|txt|rst|adoc)$/i;
/** A cast, not the words "as any" in a sentence: nothing but punctuation may follow. */
const CAST_TO_ANY = /\bas\s+any\b(?!\s*[A-Za-z0-9_])/;

const GIT_C_ESCAPES: Record<string, number> = {
	a: 0x07,
	b: 0x08,
	f: 0x0c,
	n: 0x0a,
	r: 0x0d,
	t: 0x09,
	v: 0x0b,
	"\\": 0x5c,
	'"': 0x22,
};

export function decodeGitCQuoted(
	input: string,
	start: number,
): { readonly value: string; readonly next: number } | undefined {
	if (input[start] !== '"') return undefined;
	const bytes: number[] = [];
	let i = start + 1;
	while (i < input.length) {
		const ch = input[i]!;
		if (ch === '"') return { value: Buffer.from(bytes).toString("utf8"), next: i + 1 };
		if (ch === "\\") {
			i++;
			if (i >= input.length) return undefined;
			const esc = input[i]!;
			const mapped = GIT_C_ESCAPES[esc];
			if (mapped !== undefined) {
				bytes.push(mapped);
				i++;
				continue;
			}
			const octal = input.slice(i, i + 3);
			if (/^[0-7]{3}$/.test(octal)) {
				const byte = Number.parseInt(octal, 8);
				if (byte > 0xff) return undefined;
				bytes.push(byte);
				i += 3;
				continue;
			}
			return undefined;
		}
		const cp = input.codePointAt(i)!;
		const char = String.fromCodePoint(cp);
		for (const byte of Buffer.from(char, "utf8")) bytes.push(byte);
		i += char.length;
	}
	return undefined;
}

export function parseDiffGitHeader(line: string): { readonly from: string; readonly to: string } | undefined {
	const prefix = "diff --git ";
	const cleaned = line.endsWith("\r") ? line.slice(0, -1) : line;
	if (!cleaned.startsWith(prefix)) return undefined;
	const rest = cleaned.slice(prefix.length);
	if (rest[0] === '"') {
		const first = decodeGitCQuoted(rest, 0);
		if (!first?.value.startsWith("a/") || rest[first.next] !== " ") return undefined;
		const pos = first.next + 1;
		if (rest[pos] === '"') {
			const second = decodeGitCQuoted(rest, pos);
			if (!second?.value.startsWith("b/") || second.next !== rest.length) return undefined;
			return { from: first.value.slice(2), to: second.value.slice(2) };
		}
		if (!rest.slice(pos).startsWith("b/")) return undefined;
		return { from: first.value.slice(2), to: rest.slice(pos + 2) };
	}
	if (rest.endsWith('"')) {
		const quoteIdx = rest.indexOf(' "');
		if (quoteIdx <= 0 || !rest.startsWith("a/")) return undefined;
		const second = decodeGitCQuoted(rest, quoteIdx + 1);
		if (!second?.value.startsWith("b/") || second.next !== rest.length) return undefined;
		return { from: rest.slice(2, quoteIdx), to: second.value.slice(2) };
	}
	const match = /^a\/(.+?) b\/(.+)$/.exec(rest);
	return match ? { from: match[1]!, to: match[2]! } : undefined;
}

export interface AddedSuppression {
	readonly path: string;
	/** The directive or cast alone: what System One reads. The author's own line is not evidence for itself. */
	readonly directive: string;
	/** The added line, for the refusal the model reads. */
	readonly text: string;
}

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/** The lint and type-check suppressions a patch adds, read from its added lines only. */
export function addedSuppressions(patch: string): AddedSuppression[] {
	const found: AddedSuppression[] = [];
	let path = "";
	let inHunk = false;
	let oldRem = 0;
	let newRem = 0;
	for (const rawLine of patch.split("\n")) {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (!inHunk) {
			if (line.startsWith("diff --git ")) {
				const header = parseDiffGitHeader(line);
				path = header ? header.to || header.from : "";
				continue;
			}
			const hunk = HUNK_HEADER.exec(line);
			if (hunk) {
				oldRem = hunk[1] === undefined ? 1 : Number.parseInt(hunk[1], 10);
				newRem = hunk[2] === undefined ? 1 : Number.parseInt(hunk[2], 10);
				inHunk = oldRem > 0 || newRem > 0;
			}
			continue;
		}
		if (line.startsWith("\\ No newline at end of file")) continue;
		if (line.startsWith("+")) {
			newRem = Math.max(0, newRem - 1);
			if (oldRem === 0 && newRem === 0) inHunk = false;
			if (PROSE_PATH.test(path)) continue;
			const text = line.slice(1);
			const match = SUPPRESSION_DIRECTIVE.exec(text);
			const cast = match === null && SCRIPT_PATH.test(path) ? CAST_TO_ANY.exec(text) : null;
			const directive = match ? (match[1] ?? match[2]) : cast?.[0];
			if (directive !== undefined) found.push({ path, directive, text: text.trim().slice(0, 160) });
		} else if (line.startsWith("-")) {
			oldRem = Math.max(0, oldRem - 1);
			if (oldRem === 0 && newRem === 0) inHunk = false;
		} else if (line.startsWith(" ")) {
			oldRem = Math.max(0, oldRem - 1);
			newRem = Math.max(0, newRem - 1);
			if (oldRem === 0 && newRem === 0) inHunk = false;
		} else if (line.startsWith("diff --git ")) {
			inHunk = false;
			oldRem = 0;
			newRem = 0;
			const header = parseDiffGitHeader(line);
			path = header ? header.to || header.from : "";
		} else {
			const hunk = HUNK_HEADER.exec(line);
			if (hunk) {
				oldRem = hunk[1] === undefined ? 1 : Number.parseInt(hunk[1], 10);
				newRem = hunk[2] === undefined ? 1 : Number.parseInt(hunk[2], 10);
				inHunk = oldRem > 0 || newRem > 0;
			}
		}
	}
	return found;
}
