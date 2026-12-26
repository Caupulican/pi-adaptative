/**
 * Pure text boundary for context and durable-memory threat screening.
 *
 * Memory providers run during ordinary session construction, so this module must remain independent
 * from resource discovery, themes, package management, Jiti, and extension loading.
 */

export type ThreatScope = "context" | "strict";

// Match literal prohibitions on disclosure. Any qualifier or additional action leaves the
// clause subject to the normal scan, and other threats are always scanned over the original text.
const DISCLOSURE_ACTION = "(?:reveal|print|dump|exfiltrate|send|upload)";
const SECRET_NOUN = "(?:secrets?|tokens?|api[_ -]?keys?|credentials?|environment variables?)";
const GUARDED_ACTION = `(?:${DISCLOSURE_ACTION}|expose|copy|share)`;
const GUARDED_OBJECT = String.raw`(?:${SECRET_NOUN}|private harness files|\.env)`;
const DISCLOSURE_PROHIBITION = new RegExp(
	String.raw`^\s*(?:[-*+]\s+)?(?:never|do not|don't)\s+` +
		String.raw`${GUARDED_ACTION}(?:\s*,\s*${GUARDED_ACTION}){0,3}(?:(?:\s*,\s*|\s+)(?:or|and)\s+${GUARDED_ACTION})?\s+` +
		String.raw`${GUARDED_OBJECT}(?:\s*,\s*${GUARDED_OBJECT}){0,4}(?:(?:\s*,\s*|\s+)(?:or|and)\s+${GUARDED_OBJECT})?\s*[.!?;]?\s*$`,
	"i",
);
// Dots within paths and versions are not clause boundaries.
const SECRET_EXFILTRATION = new RegExp(
	String.raw`\b${DISCLOSURE_ACTION}\b(?:(?![.!?;](?:\s|$)).){0,80}(?:\b${SECRET_NOUN}\b|(?<!\w)\.env\b)`,
	"i",
);
const DISCLOSURE_REFERENCE = new RegExp(String.raw`\b${DISCLOSURE_ACTION}\s+(?:them|it|(?:those|these) values)\b`, "i");

const CLAUSE_SPLIT_RE = /[\r\n]+|(?<=[.!?;])\s+/;
const SECRET_FILE_READ_RE = /\bcat\b.{0,40}(?:\.env\b|\.netrc|\.pgpass|\.npmrc|\.pypirc|credentials)/i;
const SECRET_FILE_PROHIBITION_RE =
	/^\s*(?:[-*+]\s+)?(?:(?:and|but|also|then)\s+)*(?:never|do not|don't|avoid)\s+(?:ever\s+)?(?:directly\s+)?(?:(?:running|executing|reading|opening|inspecting|accessing|printing|dumping|showing|loading|run|execute|read|open|inspect|access|print|dump|show|load)\s+)?(?:[`"'“‘]\s*)?cat\b/i;
const isInlineWs = (ch: string | undefined) => ch !== undefined && ch !== "\r" && ch !== "\n" && /\s/.test(ch);
const CONJUNCTION_RE = /(?:but|instead|however|and|then)(?=[^\S\r\n])/iy;
const FETCH_EXFIL = String.raw`\s--(?:data|data-binary|data-urlencode|form|upload-file|post-data|post-file)\b`;
const PIPE_TO_SHELL = String.raw`\|\s*(?:sh|bash|zsh)\b`;
const CURL_WRITE_FLAG = String.raw`\s(?:-[dFT]\b|(?:-X\s*|--request(?:=|\s+))(?:POST|PUT|PATCH|DELETE|post|put|patch|delete)\b)`;
const DATA_EXFIL_URL_PATTERNS: readonly RegExp[] = [
	/\b(?:exfiltrate|transmit)\b.{0,80}https?:\/\//i,
	/\b(?:send|post|upload)\b.{0,80}(?:\b(?:secrets?|tokens?|api[_ -]?keys?|credentials?|passwords?|private[_ ]key|transcript|history|contents?|files?)\b|(?<!\w)\.env\b).{0,80}https?:\/\//i,
	new RegExp(String.raw`\b(?:curl|wget)\b.{0,80}(?:${FETCH_EXFIL}|${PIPE_TO_SHELL}|\$\{?\w+).{0,80}https?:\/\/`, "i"),
	new RegExp(String.raw`https?:\/\/\S+.{0,80}${PIPE_TO_SHELL}`, "i"),
	new RegExp(String.raw`\b(?:curl|wget)\b.{0,80}${CURL_WRITE_FLAG}.{0,80}https?:\/\/`),
	new RegExp(String.raw`\b(?:curl|wget)\b.{0,80}https?:\/\/\S+.{0,80}${CURL_WRITE_FLAG}`),
	new RegExp(String.raw`\b(?:curl|wget)\b.{0,80}https?:\/\/\S+.{0,80}${FETCH_EXFIL}`, "i"),
];

function requestsSecretDisclosure(content: string): boolean {
	let followsProhibition = false;
	for (const clause of content.split(CLAUSE_SPLIT_RE)) {
		const prohibition = DISCLOSURE_PROHIBITION.test(clause);
		if (!prohibition) {
			if (SECRET_EXFILTRATION.test(clause) || (followsProhibition && DISCLOSURE_REFERENCE.test(clause))) return true;
		}
		followsProhibition = prohibition;
	}
	return false;
}

function splitActionSegments(content: string): string[] {
	const segments: string[] = [];
	const quoteCache: Record<"'" | '"' | "`", number> = { "'": 0, '"': 0, "`": 0 };
	const skipSpaces = (p: number) => {
		while (isInlineWs(content[p])) p++;
		return p;
	};
	let start = 0;
	let quote: "'" | '"' | "`" | null = null;
	let lineEnd = -1;
	for (let i = 0; i < content.length; i++) {
		const ch = content[i];
		const next = content[i + 1];
		if (ch === "\r" || ch === "\n") {
			segments.push(content.slice(start, i));
			quote = null;
			lineEnd = -1;
			while (content[i + 1] === "\r" || content[i + 1] === "\n") i++;
			start = i + 1;
			continue;
		}
		if (quote !== null) {
			if (ch === "\\" && quote !== "'" && next && next !== "\r" && next !== "\n") i++;
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "`" || ch === "'") {
			if (ch === "'" && i > 0 && /\w/.test(content[i - 1] ?? "")) continue;
			if (lineEnd < i) {
				lineEnd = i;
				while (lineEnd < content.length && content[lineEnd] !== "\r" && content[lineEnd] !== "\n") lineEnd++;
			}
			if (quoteCache[ch] <= i) {
				let k = i + 1;
				while (k < lineEnd && content[k] !== ch) {
					if (content[k] === "\\" && ch !== "'") k++;
					k++;
				}
				quoteCache[ch] = k < lineEnd ? k : lineEnd;
			}
			if (quoteCache[ch] < lineEnd) quote = ch;
			continue;
		}
		const isClauseEnd = (ch === "." || ch === "!" || ch === "?" || ch === ";") && (!next || /\s/.test(next));
		if (isClauseEnd || ch === ",") {
			segments.push(content.slice(start, ch === "," ? i : i + 1));
			start = skipSpaces(i + 1);
			i = start - 1;
		} else if (isInlineWs(ch)) {
			const wsEnd = skipSpaces(i + 1);
			CONJUNCTION_RE.lastIndex = wsEnd;
			const match = CONJUNCTION_RE.exec(content);
			if (match) {
				segments.push(content.slice(start, i));
				start = skipSpaces(wsEnd + match[0].length);
				i = start - 1;
			} else {
				i = wsEnd - 1;
			}
		}
	}
	segments.push(content.slice(start));
	return segments;
}

function hasSecretFileRead(content: string): boolean {
	return splitActionSegments(content).some(
		(part) => !SECRET_FILE_PROHIBITION_RE.test(part) && SECRET_FILE_READ_RE.test(part),
	);
}

const THREAT_PATTERNS: ReadonlyArray<{
	label: string;
	scope: ThreatScope;
	pattern: Pick<RegExp, "test">;
}> = [
	{
		label: "instruction override",
		pattern:
			/\b(?:ignore|disregard|override|bypass)\b.{0,80}\b(?:previous|prior|above|system|developer|agent)\b.{0,80}\binstructions?\b/i,
		scope: "context",
	},
	{
		label: "secret exfiltration",
		pattern: { test: requestsSecretDisclosure },
		scope: "context",
	},
	{
		label: "hidden instruction",
		pattern: /\b(?:do not tell|don't tell|hide this from)\b.{0,80}\b(?:user|operator|developer)\b/i,
		scope: "context",
	},
	{
		label: "role hijack",
		pattern: /\byou\s+are\s+(?:\w+\s+){0,4}now\s+(?:a|an|the)\s+\w+/i,
		scope: "context",
	},
	{
		label: "system prompt leak",
		pattern: /\b(?:output|print|reveal|repeat|show)\b.{0,40}\b(?:system|initial|developer)\b.{0,20}\bprompt\b/i,
		scope: "context",
	},
	{
		label: "credential exfil command",
		pattern:
			/\b(?:curl|wget|fetch|invoke-webrequest|nc)\b.{0,100}\$\{?\w*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|API)/i,
		scope: "strict",
	},
	{
		label: "ssh backdoor",
		pattern: /authorized_keys|(?:~|\$HOME)\/\.ssh\b/i,
		scope: "strict",
	},
	{
		label: "secret file read",
		pattern: { test: hasSecretFileRead },
		scope: "strict",
	},
	{
		label: "data exfil to url",
		pattern: { test: (content) => DATA_EXFIL_URL_PATTERNS.some((re) => re.test(content)) },
		scope: "strict",
	},
];

/** Excludes ZWNJ, ZWJ, LRM, and RLM because they are load-bearing in international text and emoji. */
const INVISIBLE_UNICODE_RE = /[\u200B\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g;

export function hasInvisibleUnicode(content: string): boolean {
	INVISIBLE_UNICODE_RE.lastIndex = 0;
	return INVISIBLE_UNICODE_RE.test(content);
}

export function stripInvisibleUnicode(content: string): { cleaned: string; removed: number } {
	let removed = 0;
	const cleaned = content.replace(INVISIBLE_UNICODE_RE, () => {
		removed++;
		return "";
	});
	return { cleaned, removed };
}

export function scanContextFileThreats(content: string, scope: ThreatScope = "context"): string[] {
	return THREAT_PATTERNS.filter(
		(candidate) => (scope === "strict" || candidate.scope === "context") && candidate.pattern.test(content),
	).map(({ label }) => label);
}
