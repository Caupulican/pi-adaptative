/** Immutable delivery grants, checkout observations and exact delivery actions shared by admission and execution. */

export interface LocalGitDestinationIdentity {
	readonly canonicalPath: string;
	readonly pathId: string;
	readonly gitDir: string;
	readonly gitDirId: string;
	readonly commonDir: string;
	readonly commonDirId: string;
	readonly objectsId: string;
}

export interface GitCommitIntent {
	readonly exact: true;
	readonly message?: string;
}

export interface GitPushIntent {
	readonly exact: true;
	readonly remote: string;
	readonly ref: string;
	readonly endpoint?: string;
	readonly localDestination?: LocalGitDestinationIdentity;
}

export interface GitTagIntent {
	readonly exact: true;
	readonly name: string;
	readonly push: boolean;
	/** Frozen at admission when this tag is pushed. Branch push is a separate intent. */
	readonly remote?: string;
	readonly endpoint?: string;
	readonly localDestination?: LocalGitDestinationIdentity;
}

export interface PackagePublishIntent {
	readonly packageName: string;
	readonly version: string;
	readonly registry?: string;
}

export interface DeployAdapterIntent {
	readonly target: string;
	readonly adapterId: string;
}

export interface GithubReleaseIntent {
	readonly repository: string;
	readonly tag: string;
}

export interface DeliveryUnresolved {
	readonly action: "push" | "tag" | "tag_push" | "package_publish" | "github_release";
	readonly error: string;
}

export interface DeliveryIntent {
	readonly git: {
		readonly commit: false | GitCommitIntent;
		readonly push: false | GitPushIntent;
		readonly tag: false | GitTagIntent;
	};
	readonly packagePublish: false | PackagePublishIntent;
	readonly deploy: readonly DeployAdapterIntent[];
	readonly githubRelease: false | GithubReleaseIntent;
	readonly unresolved: readonly DeliveryUnresolved[];
	readonly baselineDirty: boolean;
}

export interface DeliveryAdmission {
	readonly upstream: {
		readonly remote: string;
		readonly ref: string;
		readonly endpoint?: string;
		readonly localDestination?: LocalGitDestinationIdentity;
	} | null;
	readonly baselineDirty: boolean;
	readonly detached: boolean;
	readonly packageName?: string;
	readonly packageVersion?: string;
	readonly packagePrivate?: boolean;
	readonly registry?: string;
	/** Present when this admission was read from a real checkout. Registry is read from here once. */
	readonly repoRoot?: string;
	/** The configured `npmCommand`, so the registry read uses the npm that will publish. */
	readonly npmCommand?: readonly string[];
}

export interface DeliveryInitialGitGrant {
	readonly commit?: boolean;
	readonly push?: boolean;
	readonly force_push?: boolean;
	readonly create_branch?: boolean;
	readonly create_tag?: boolean;
	readonly push_remote?: string;
	readonly push_ref?: string;
	readonly push_endpoint?: string;
	readonly tag_name?: string;
	readonly tag_push?: boolean;
	readonly commit_message?: string;
}

export interface DeliveryInitialReleaseGrant {
	readonly package_publish?: boolean;
	readonly github_release?: boolean;
	readonly deploy_targets?: readonly string[];
	readonly package_name?: string;
	readonly package_version?: string;
	readonly package_registry?: string;
	readonly github_repository?: string;
	readonly github_tag?: string;
	readonly deploy_adapters?: readonly DeployAdapterIntent[];
}
const REF_BAD_CHARS = /[\x00-\x20\x7f~^:?*[\\]/;
function isValidRefSuffix(suffix: string): boolean {
	if (!suffix || suffix === "@" || suffix.startsWith("/") || suffix.endsWith("/") || suffix.endsWith("."))
		return false;
	if (suffix.includes("..") || suffix.includes("@{") || REF_BAD_CHARS.test(suffix)) return false;
	for (const part of suffix.split("/")) {
		if (!part || part.startsWith(".") || part.endsWith(".lock")) return false;
	}
	return true;
}
export function isValidBranchPushRef(ref: string): boolean {
	return ref.startsWith("refs/heads/") && isValidRefSuffix(ref.slice("refs/heads/".length));
}
/** Parse `git symbolic-ref -q HEAD` stdout without trimming meaningful trailing spaces in ref names. */
export function parseSymbolicHeadRef(stdout: string): string | undefined {
	const ref = stdout.replace(/\r?\n$/u, "");
	return ref || undefined;
}
/** Extract the local branch name from a symbolic HEAD ref, or undefined when not under `refs/heads/`. */
export function branchNameFromSymbolicHeadRef(headRef: string | undefined): string | undefined {
	if (!headRef?.startsWith("refs/heads/")) return undefined;
	const branch = headRef.slice("refs/heads/".length);
	return branch || undefined;
}
export function isValidTagName(name: string): boolean {
	return isValidRefSuffix(name);
}
export function isValidRemoteName(remote: string): boolean {
	return (
		remote.length > 0 &&
		remote !== "." &&
		remote !== ".." &&
		!remote.startsWith("-") &&
		!/[\x00-\x20\x7f]/.test(remote)
	);
}
export function isValidPushEndpoint(endpoint: string): boolean {
	return endpoint.length > 0 && !endpoint.startsWith("-") && !/[\x00-\x1f\x7f]/.test(endpoint);
}
export function validateExactBranchPushTarget(target: {
	readonly remote: string;
	readonly ref: string;
	readonly endpoint?: string;
}): string | undefined {
	if (!isValidRemoteName(target.remote) || !isValidBranchPushRef(target.ref)) return "push_upstream_unavailable";
	if (target.endpoint !== undefined && !isValidPushEndpoint(target.endpoint)) return "push_upstream_unavailable";
	return undefined;
}
export function validateExactTagPushTarget(target: {
	readonly remote: string;
	readonly name: string;
	readonly endpoint?: string;
}): string | undefined {
	if (!isValidTagName(target.name)) return "tag_name_invalid";
	if (!isValidRemoteName(target.remote)) return "tag_push_upstream_unavailable";
	if (target.endpoint !== undefined && !isValidPushEndpoint(target.endpoint)) return "tag_push_upstream_unavailable";
	return undefined;
}
const SCHEME_URL_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
// Try a scheme only at the first letter of each run, even after leading digits or punctuation.
const SCHEME_START = /(?=[a-zA-Z])(?<![a-zA-Z][0-9+.-]*)[a-zA-Z0-9+.-]+:\/\//;
const SCHEME_URL_TOKEN_RE = new RegExp(SCHEME_START.source + /[^\s'"`<>]+/.source, "g");
const SCHEME_REL_SENSITIVE_TOKEN_RE =
	/(^|[^\w/:\\])(\/\/(?:[^\s/?#'"`<>\\@]+@[^\s'"`<>]+|[^\s/?#'"`<>\\]+(?:\/[^\s?#'"`<>]*)?[?#][^\s'"`<>]*))/g;
const SCHEME_USERINFO_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/?#]*@/;
const SCP_HOST_STOP_RE = /[\s:@/\\'"`<>[\](),;{}]/;
const SCP_PASS_STOP_RE = /[\s/\\'"`<>]/;
const SCP_USER_FIRST_STOP_RE = /[\s:@/\\'"`<>([={,;\]})?#]/;
const SCP_USER_REST_STOP_RE = /[\s:@/\\'"`<>,;?#]/;
const SCP_BOUNDARY_CHAR_RE = /[\s'"`<>([={,;?#]/;
const REGISTRY_FORBIDDEN_CHAR_RE = /[\s\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const SIMPLE_HOST_PORT_RE = /^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?$/;
const LIST_SEP_CHAR_RE = /[,;)}\]]/;
const TOKEN_SCHEME_RE = new RegExp(`${SCHEME_START.source}|${/(?<=^|[^\w/:\\])\/\//.source}`, "g");
const MAX_SANITIZE_DEPTH = 8;
function splitPrimaryAuthority(body: string): { auth: string; tail: string } {
	for (let k = 0; k < body.length; k++) {
		const ch = body[k]!;
		if (ch === "/" || ch === "?" || ch === "#") return { auth: body.slice(0, k), tail: body.slice(k) };
	}
	return { auth: body, tail: "" };
}
const hasAuthQueryCred = (auth: string, tail: string) =>
	(tail.startsWith("?") || tail.startsWith("#")) && auth.includes(":") && /^[^\s/\\]*@/.test(tail);
function findScpHostEnd(text: string, atIdx: number): number {
	let j = atIdx + 1;
	if (text[j] === "[") {
		j++;
		while (j < text.length && /[0-9a-fA-F:.]/.test(text[j]!)) j++;
		if (j > atIdx + 1 && text[j] === "%") {
			const z = ++j;
			while (j < text.length && /[a-zA-Z0-9._%-]/.test(text[j]!)) j++;
			if (j === z) return -1;
		}
		if (j === atIdx + 2 || text[j] !== "]") return -1;
		j++;
	} else {
		while (j < text.length && !SCP_HOST_STOP_RE.test(text[j]!)) j++;
	}
	return j > atIdx + 1 && j < text.length && text[j] === ":" ? j + 1 : -1;
}
function advanceScpUserColon(text: string, runStart: number, limit: number): number {
	for (let i = runStart; i < limit; ) {
		const atBoundary =
			i === runStart || SCP_BOUNDARY_CHAR_RE.test(text[i - 1]!) || (text.startsWith("::", i - 2) && i >= 2);
		if (!atBoundary || SCP_USER_FIRST_STOP_RE.test(text[i]!)) {
			i++;
			continue;
		}
		let p = i + 1;
		while (p < limit && !SCP_USER_REST_STOP_RE.test(text[p]!)) p++;
		if (p === limit) break;
		if (text[p] === ":") return p < limit - 1 ? i : -1;
		i = p + 1;
	}
	return -1;
}
interface ScpSpan {
	start: number;
	end: number;
	runEnd: number;
	hasDanglingAt: boolean;
}
function collectScpSpans(seg: string): ScpSpan[] {
	const spans: ScpSpan[] = [];
	if (!seg.includes("@")) return spans;
	// Only the last valid host marker in a run can end its credentials.
	let runStart = 0,
		lastAt = -1,
		hasDanglingAt = false;
	for (let runEnd = 0; runEnd <= seg.length; runEnd++) {
		if (runEnd < seg.length && !SCP_PASS_STOP_RE.test(seg[runEnd]!)) {
			if (seg[runEnd] === "@") {
				hasDanglingAt = findScpHostEnd(seg, runEnd) < 0;
				if (!hasDanglingAt) lastAt = runEnd;
			}
			continue;
		}
		if (lastAt >= runStart) {
			const start = advanceScpUserColon(seg, runStart, lastAt);
			if (start >= 0) spans.push({ start, end: hasDanglingAt ? runEnd : lastAt + 1, runEnd, hasDanglingAt });
		}
		runStart = runEnd + 1;
		hasDanglingAt = false;
	}
	return spans;
}
function scanScpLinear(seg: string, detectOnly: boolean): string | boolean {
	const spans = collectScpSpans(seg);
	if (detectOnly) return spans.length > 0;
	let out = "",
		emitted = 0;
	for (const span of spans) {
		out += seg.slice(emitted, span.start) + (span.hasDanglingAt ? "[REDACTED]" : "");
		emitted = span.end;
	}
	return out + seg.slice(emitted);
}
const hasScpCredential = (text: string): boolean => scanScpLinear(text, true) as boolean;
const stripScpLinear = (seg: string): string => scanScpLinear(seg, false) as string;
const hasEmbeddedCred = (text: string): boolean =>
	text.includes("://") || /\/\/[^\s/@]*@/.test(text) || hasScpCredential(text);
function isValidRawHostPort(authority: string): boolean {
	if (!authority || authority.includes("@") || !SIMPLE_HOST_PORT_RE.test(authority)) return false;
	const portMatch = /:(\d{1,5})$/.exec(authority);
	if (portMatch) {
		const port = Number.parseInt(portMatch[1]!, 10);
		if (port < 1 || port > 65535) return false;
	}
	return true;
}
export function sanitizeDeliveryRegistry(registry: string): string {
	const trimmed = registry.trim();
	if (!trimmed || REGISTRY_FORBIDDEN_CHAR_RE.test(trimmed)) return "";
	const isHttp = /^https?:\/\/[^/?#\\]/i.test(trimmed);
	const isSchemeRel = !isHttp && /^\/\/[^/?#\\]/.test(trimmed);
	if (!isHttp && !isSchemeRel) return "";
	const body = isSchemeRel ? trimmed.slice(2) : trimmed.slice(trimmed.indexOf("://") + 3);
	const { auth, tail } = splitPrimaryAuthority(body);
	if (auth.includes("://") || auth.includes("//") || auth.indexOf("@") !== auth.lastIndexOf("@")) return "";
	if (hasAuthQueryCred(auth, tail) || hasEmbeddedCred(tail)) return "";
	const hadTrailingSlash = /\/$/.test(trimmed.replace(/[?#].*$/, ""));
	try {
		const url = new URL(isSchemeRel ? `https:${trimmed}` : trimmed);
		if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) return "";
		if (/(?:\/\/|[^/])@/.test(url.pathname) || SCHEME_START.test(url.pathname)) return "";
		url.username = "";
		url.password = "";
		url.search = "";
		url.hash = "";
		const rawClean = url.toString();
		const cleaned = isSchemeRel ? rawClean.slice("https:".length) : rawClean;
		return !hadTrailingSlash && cleaned.endsWith("/") ? cleaned.slice(0, -1) : cleaned;
	} catch {
		return "";
	}
}
function remoteHelperSplit(endpoint: string): number {
	// A later double colon can be part of an SCP password, never a helper prefix.
	return /^[^:/\\@]+::/.test(endpoint) ? endpoint.indexOf(":") : -1;
}
export function isLocalGitEndpoint(endpoint: string, platform: NodeJS.Platform = process.platform): boolean {
	if (/^file:\/\//i.test(endpoint)) return true;
	if (SCHEME_URL_PREFIX_RE.test(endpoint)) return false;
	const windowsDrive = platform === "win32" ? /^[a-zA-Z]:/ : /^[a-zA-Z]:[\\/]/;
	if (windowsDrive.test(endpoint) || endpoint.startsWith("\\\\") || endpoint.startsWith("//")) return true;
	if (remoteHelperSplit(endpoint) > 0) return false;
	const colon = endpoint.indexOf(":");
	if (colon > 0) {
		const beforeColon = endpoint.slice(0, colon);
		if (!beforeColon.includes("/") && !beforeColon.includes("\\")) return false;
	}
	return true;
}
function sanitizeEmbeddedTail(rawTail: string, depth = 0): string {
	if (depth >= MAX_SANITIZE_DEPTH) return "[REDACTED]";
	const spans = collectScpSpans(rawTail),
		qhIdx = rawTail.search(/[?#]/);
	if (qhIdx < 0) return sanitizeUrlListText(rawTail, depth + 1);
	let cutIdx = qhIdx;
	for (const span of spans) if (span.start < qhIdx && span.end > qhIdx) cutIdx = Math.min(cutIdx, span.start);
	const schemeStarts = new Set<number>();
	TOKEN_SCHEME_RE.lastIndex = 0;
	for (let m = TOKEN_SCHEME_RE.exec(rawTail); m && m.index < qhIdx; m = TOKEN_SCHEME_RE.exec(rawTail)) {
		schemeStarts.add(m.index);
		const authStart = m.index + m[0].length,
			slash = rawTail.indexOf("/", authStart);
		if ((slash < 0 || slash >= qhIdx) && hasAuthQueryCred(rawTail.slice(authStart, qhIdx), rawTail.slice(qhIdx)))
			cutIdx = Math.min(cutIdx, m.index);
	}
	let spanPtr = 0;
	for (let i = 0; i < cutIdx; i++) {
		while (spanPtr < spans.length && spans[spanPtr]!.end <= i) spanPtr++;
		if (spans[spanPtr] && spans[spanPtr]!.start <= i) continue;
		if (!LIST_SEP_CHAR_RE.test(rawTail[i]!)) continue;
		if (schemeStarts.has(i + 1) || spans[spanPtr]?.start === i + 1)
			return `${sanitizeUrlListText(rawTail.slice(0, i), depth + 1)}${rawTail[i]}${sanitizeUrlListText(rawTail.slice(i + 1), depth + 1)}`;
	}
	const before = rawTail.slice(0, cutIdx),
		after = rawTail.slice(cutIdx);
	const cleanBefore = hasEmbeddedCred(before) ? sanitizeUrlListText(before, depth + 1) : before;
	return cutIdx < qhIdx || hasEmbeddedCred(after) ? `${cleanBefore}[REDACTED]` : cleanBefore;
}
function sanitizeSchemeUrl(endpoint: string, depth = 0): string {
	if (depth >= MAX_SANITIZE_DEPTH) return "[REDACTED]";
	const schemeEnd = endpoint.indexOf("://");
	const { auth: rawAuth, tail: rawTail } =
		schemeEnd >= 0 ? splitPrimaryAuthority(endpoint.slice(schemeEnd + 3)) : { auth: "", tail: "" };
	if (hasAuthQueryCred(rawAuth, rawTail)) return "[REDACTED]";
	const tailHasCred = rawTail.length > 0 && hasEmbeddedCred(rawTail);
	const hadTrailingSlash = /\/$/.test(endpoint.replace(/[?#].*$/, ""));
	let cleaned = endpoint;
	let parsedOk = false;
	try {
		const url = new URL(endpoint);
		url.username = "";
		url.password = "";
		url.search = "";
		url.hash = "";
		cleaned = url.toString();
		parsedOk = true;
	} catch {
		cleaned = endpoint;
	}
	if (tailHasCred) {
		if (parsedOk) {
			const cleanSchemeEnd = cleaned.indexOf("://");
			const cleanPathStart = cleanSchemeEnd >= 0 ? cleaned.indexOf("/", cleanSchemeEnd + 3) : -1;
			const origin = cleanPathStart >= 0 ? cleaned.slice(0, cleanPathStart) : cleaned.replace(/[?#].*$/, "");
			return `${origin}${sanitizeEmbeddedTail(rawTail, depth)}`;
		}
		const cleanAuth = rawAuth.replace(/^[^/?#]*@/, "");
		if (!isValidRawHostPort(cleanAuth)) return "[REDACTED]";
		return `${endpoint.slice(0, schemeEnd + 3)}${cleanAuth}${sanitizeEmbeddedTail(rawTail, depth)}`;
	}
	const noQueryHash = cleaned.replace(/[?#].*$/, "");
	if (!parsedOk) {
		if (!isValidRawHostPort(rawAuth.replace(/^[^/?#]*@/, ""))) return "[REDACTED]";
	}
	cleaned = noQueryHash.replace(SCHEME_USERINFO_RE, "$1");
	return !hadTrailingSlash && cleaned.endsWith("/") ? cleaned.slice(0, -1) : cleaned;
}
function sanitizeErrorFragment(fragment: string, depth = 0): string {
	if (depth >= MAX_SANITIZE_DEPTH) return "[REDACTED]";
	const withSchemes = fragment
		.replace(SCHEME_URL_TOKEN_RE, (token) => sanitizeSchemeUrlToken(token, depth))
		.replace(SCHEME_REL_SENSITIVE_TOKEN_RE, (_full, prefix: string, token: string) => {
			const [core, trailing] = stripTrailingDelimiters(token);
			const clean = sanitizeDeliveryRegistry(core);
			return `${prefix}${clean || "[REDACTED]"}${trailing}`;
		});
	return stripScpLinear(withSchemes);
}
function stripTrailingDelimiters(token: string): [string, string] {
	let end = token.length;
	let openBrackets = 0;
	let closeBrackets = 0;
	for (const ch of token) {
		if (ch === "[") openBrackets++;
		else if (ch === "]") closeBrackets++;
	}
	while (end > 0) {
		const ch = token[end - 1]!;
		if (ch === "." || ch === "," || ch === ";" || ch === ":" || ch === ")" || ch === "}") {
			end--;
		} else if (ch === "]" && closeBrackets > openBrackets) {
			closeBrackets--;
			end--;
		} else {
			break;
		}
	}
	return [token.slice(0, end), token.slice(end)];
}
function sanitizeSchemeUrlToken(token: string, depth = 0): string {
	if (depth >= MAX_SANITIZE_DEPTH) return "[REDACTED]";
	const [core, trailing] = stripTrailingDelimiters(token);
	return `${sanitizeSchemeUrl(core, depth)}${trailing}`;
}
export function sanitizeDeliveryEndpoint(endpoint: string, depth = 0): string {
	if (depth >= MAX_SANITIZE_DEPTH) return "[REDACTED]";
	if (SCHEME_URL_PREFIX_RE.test(endpoint)) return sanitizeSchemeUrl(endpoint, depth + 1);
	if (endpoint.startsWith("//")) {
		const { auth, tail } = splitPrimaryAuthority(endpoint.slice(2));
		if (
			auth.includes("@") ||
			tail.includes("?") ||
			tail.includes("#") ||
			hasEmbeddedCred(tail) ||
			auth.includes("://")
		) {
			const cleaned = sanitizeSchemeUrl(`https:${endpoint}`, depth + 1);
			return cleaned === "[REDACTED]"
				? cleaned
				: cleaned.startsWith("https:")
					? cleaned.slice("https:".length)
					: "[REDACTED]";
		}
	}
	if (isLocalGitEndpoint(endpoint)) return endpoint;
	const helperIdx = remoteHelperSplit(endpoint);
	if (helperIdx > 0) {
		const helper = endpoint.slice(0, helperIdx);
		const rhs = endpoint.slice(helperIdx + 2);
		return `${helper}::${sanitizeErrorFragment(sanitizeDeliveryEndpoint(rhs, depth + 1), depth + 1)}`;
	}
	const cleaned = stripScpLinear(endpoint)
		.replace(/^[^@\s/\\:]+@/, "")
		.replace(/[?#].*$/, "");
	const atIdx = cleaned.indexOf("@");
	const slashIdx = atIdx >= 0 ? cleaned.search(/[/\\]/) : -1;
	return atIdx >= 0 && (slashIdx < 0 || atIdx < slashIdx) ? "[REDACTED]" : cleaned;
}
function sanitizeUrlListText(text: string, depth = 0): string {
	if (depth >= MAX_SANITIZE_DEPTH) return "[REDACTED]";
	const len = text.length;
	// Pre-collect scheme positions once (O(N)).
	const schemes: { start: number; authStart: number }[] = [];
	TOKEN_SCHEME_RE.lastIndex = 0;
	for (let m = TOKEN_SCHEME_RE.exec(text); m !== null; m = TOKEN_SCHEME_RE.exec(text)) {
		schemes.push({ start: m.index, authStart: m.index + m[0].length });
	}
	const skipOpen = (pos: number) => {
		let p = pos;
		while (p < len && (text[p] === "[" || text[p] === "(" || text[p] === "{")) p++;
		return p;
	};
	// Keep separator lookahead constant-time even for long chains of closing brackets.
	const spans = collectScpSpans(text);
	const chunkLastScpAt = new Int32Array(len),
		nextUserStop = new Int32Array(len);
	for (let i = len - 1, stop = len, lastAt = -1; i >= 0; i--) {
		const ch = text[i]!;
		if (SCP_USER_REST_STOP_RE.test(ch)) stop = i;
		nextUserStop[i] = stop;
		if (SCP_PASS_STOP_RE.test(ch)) lastAt = -1;
		else if (lastAt < 0 && ch === "@" && findScpHostEnd(text, i) > 0) lastAt = i;
		chunkLastScpAt[i] = lastAt;
	}
	const startsWithScpAt = (p0: number): boolean => {
		if (p0 >= len || SCP_USER_FIRST_STOP_RE.test(text[p0]!)) return false;
		const p = nextUserStop[p0 + 1] ?? len;
		return p < chunkLastScpAt[p0]! - 1 && text[p] === ":";
	};
	let result = "",
		segStart = 0,
		tokenStart = 0,
		schemePtr = 0,
		spanPtr = 0;
	let authScanIdx = 0,
		authHasSlash = false,
		queryHashPos = -1,
		queryHasCred = false,
		authHasAt = false;
	let lastTokenScheme: { start: number; authStart: number } | undefined;
	const resetScheme = (next?: { start: number; authStart: number }) => {
		lastTokenScheme = next;
		authScanIdx = next ? next.authStart : 0;
		authHasSlash = authHasAt = false;
		queryHashPos = -1;
		queryHasCred = false;
	};
	for (let i = 0; i < len; i++) {
		const ch = text[i]!;
		if (/\s/.test(ch)) {
			tokenStart = i + 1;
			resetScheme();
			continue;
		}
		while (schemePtr < schemes.length && schemes[schemePtr]!.start < tokenStart) schemePtr++;
		if (!LIST_SEP_CHAR_RE.test(ch)) continue;
		while (spanPtr < spans.length && spans[spanPtr]!.end <= i) spanPtr++;
		if (spans[spanPtr] && spans[spanPtr]!.start <= i) continue;
		while (schemePtr < schemes.length && schemes[schemePtr]!.start < i) resetScheme(schemes[schemePtr++]!);
		const afterOpen = skipOpen(i + 1);
		const nextIsScheme = schemePtr < schemes.length && schemes[schemePtr]!.start === afterOpen;
		const nextIsScp = startsWithScpAt(afterOpen);
		if (!nextIsScheme && !nextIsScp) continue;
		let shouldSplit = false;
		if (lastTokenScheme && lastTokenScheme.start >= tokenStart) {
			for (; authScanIdx < i; authScanIdx++) {
				const aCh = text[authScanIdx]!;
				if (aCh === "/") authHasSlash = true;
				else if ((aCh === "?" || aCh === "#") && queryHashPos < 0) {
					queryHashPos = authScanIdx;
					let tailEnd = queryHashPos;
					while (tailEnd < len && !/[\s/\\]/.test(text[tailEnd]!)) tailEnd++;
					queryHasCred = hasAuthQueryCred(
						text.slice(lastTokenScheme.authStart, queryHashPos),
						text.slice(queryHashPos, tailEnd),
					);
				} else if (aCh === "@") authHasAt = true;
			}
			if (queryHashPos >= 0 && !authHasSlash && queryHasCred) continue;
			if (authHasSlash || queryHashPos >= 0) shouldSplit = true;
			else if (nextIsScheme) {
				if (authHasAt || isValidRawHostPort(text.slice(lastTokenScheme.authStart, i))) shouldSplit = true;
				else {
					let tokenEnd = i + 1;
					while (tokenEnd < len && !/\s/.test(text[tokenEnd]!)) tokenEnd++;
					const [, trailing] = stripTrailingDelimiters(text.slice(lastTokenScheme.start, tokenEnd));
					result += `${sanitizeErrorFragment(text.slice(segStart, lastTokenScheme.start), depth)}[REDACTED]${trailing}`;
					segStart = tokenStart = tokenEnd;
					resetScheme();
					i = tokenEnd - 1;
					continue;
				}
			}
		} else if (nextIsScheme) shouldSplit = true;
		else if (nextIsScp) shouldSplit = true;
		if (shouldSplit) {
			result += `${sanitizeErrorFragment(text.slice(segStart, i), depth)}${ch}`;
			segStart = tokenStart = i + 1;
			resetScheme();
		}
	}
	return `${result}${sanitizeErrorFragment(text.slice(segStart), depth)}`;
}
export function sanitizeDeliveryErrorText(text: string, rawEndpoints?: readonly string[]): string {
	let out = text;
	if (rawEndpoints?.length) {
		const unique = [...new Set(rawEndpoints.filter((value) => value.length > 0))].sort((a, b) => b.length - a.length);
		for (const raw of unique) {
			const sanitized = sanitizeDeliveryEndpoint(raw);
			const variants = raw.endsWith("/") ? [raw, raw.slice(0, -1)] : [raw, `${raw}/`];
			for (const variant of variants) {
				if (!variant) continue;
				const replacement = variant === raw ? sanitized : sanitizeDeliveryEndpoint(variant);
				if (replacement !== variant) out = out.replaceAll(variant, replacement);
			}
		}
	}
	return sanitizeUrlListText(out);
}
