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
const SCHEME_URL_TOKEN_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s'"`<>]+/g;
const SCHEME_REL_SENSITIVE_TOKEN_RE =
	/(^|[^\w/:\\])(\/\/(?:[^\s/?#'"`<>\\@]+@[^\s'"`<>]+|[^\s/?#'"`<>\\]+(?:\/[^\s?#'"`<>]*)?[?#][^\s'"`<>]*))/g;
const SCHEME_USERINFO_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/?#]*@/;
const SCP_HOST_STOP_RE = /[\s:@/\\'"`<>[\](),;{}]/;
const SCP_PASS_STOP_RE = /[\s/\\'"`<>]/;
const SCP_USER_FIRST_STOP_RE = /[\s:@/\\'"`<>([={,;\]})]/;
const SCP_USER_REST_STOP_RE = /[\s:@/\\'"`<>,;]/;
const SCP_BOUNDARY_CHAR_RE = /[\s'"`<>([={,;?#]/;
const REGISTRY_FORBIDDEN_CHAR_RE = /[\s\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const SIMPLE_HOST_PORT_RE = /^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?$/;
const LIST_SEP_CHAR_RE = /[,;)}\]]/;
const TOKEN_SCHEME_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?<=^|[^\w/:\\])\/\//g;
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
	while (j < text.length && !SCP_HOST_STOP_RE.test(text[j]!)) j++;
	return j > atIdx + 1 && j < text.length && text[j] === ":" ? j + 1 : -1;
}

function advanceScpUserColon(
	text: string,
	scanFrom: number,
	limit: number,
	runStart: number,
): { scanFrom: number; savedStart: number; savedColon: number } {
	let i = scanFrom;
	while (i < limit) {
		const atBoundary =
			i === runStart ||
			SCP_BOUNDARY_CHAR_RE.test(text[i - 1]!) ||
			(i >= 2 && text[i - 2] === ":" && text[i - 1] === ":");
		if (atBoundary && !SCP_USER_FIRST_STOP_RE.test(text[i]!)) {
			let p = i + 1;
			while (p < limit && !SCP_USER_REST_STOP_RE.test(text[p]!)) p++;
			if (p < limit && text[p] === ":") return { scanFrom: p + 1, savedStart: i, savedColon: p };
			if (p < limit && (text[p] === "," || text[p] === ";" || text[p] === "@")) {
				i = p + 1;
				continue;
			}
			if (p === limit) return { scanFrom: i, savedStart: -1, savedColon: -1 };
		}
		i++;
	}
	return { scanFrom: limit, savedStart: -1, savedColon: -1 };
}

function scanScpLinear(seg: string, detectOnly: boolean): string | boolean {
	let at = seg.indexOf("@");
	if (at < 0) return detectOnly ? false : seg;
	let out = "",
		emitted = 0,
		runStart = 0,
		runCheckedEnd = 0,
		lastRunStart = -1,
		scanFrom = 0,
		savedStart = -1,
		savedColon = -1;
	while (at >= 0) {
		if (findScpHostEnd(seg, at) > 0) {
			for (let k = Math.max(runStart, runCheckedEnd); k < at; k++) {
				if (SCP_PASS_STOP_RE.test(seg[k]!)) runStart = k + 1;
			}
			runCheckedEnd = at;
			if (runStart !== lastRunStart) {
				lastRunStart = runStart;
				scanFrom = runStart;
				savedStart = -1;
				savedColon = -1;
			}
			if (savedColon < 0) ({ scanFrom, savedStart, savedColon } = advanceScpUserColon(seg, scanFrom, at, runStart));
			if (savedStart >= 0 && savedColon >= 0 && savedColon < at - 1) {
				if (detectOnly) return true;
				let lastAt = at,
					hasDanglingAt = false,
					runEnd = seg.length;
				for (let k = at + 1; k < seg.length; k++) {
					const ch = seg[k]!;
					if (SCP_PASS_STOP_RE.test(ch)) {
						runEnd = k;
						break;
					}
					if (ch === "@") {
						if (findScpHostEnd(seg, k) > 0) {
							lastAt = k;
							hasDanglingAt = false;
						} else hasDanglingAt = true;
					}
				}
				if (hasDanglingAt) {
					out += `${seg.slice(emitted, savedStart)}[REDACTED]`;
					emitted = runEnd;
				} else {
					out += seg.slice(emitted, savedStart);
					emitted = lastAt + 1;
				}
				runStart = runCheckedEnd = emitted;
				lastRunStart = savedStart = savedColon = -1;
				at = seg.indexOf("@", emitted);
				continue;
			}
		}
		at = seg.indexOf("@", at + 1);
	}
	return detectOnly ? false : emitted === 0 ? seg : `${out}${seg.slice(emitted)}`;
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
		if (/(?:\/\/|[^/])@/.test(url.pathname) || /[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url.pathname)) return "";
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
	if (
		endpoint.startsWith("/") ||
		endpoint.startsWith("./") ||
		endpoint.startsWith("../") ||
		endpoint.startsWith("\\")
	) {
		return -1;
	}
	const doubleColon = endpoint.indexOf("::");
	if (doubleColon <= 0) return -1;
	const firstSlash = endpoint.search(/[/\\]/);
	return firstSlash < 0 || doubleColon < firstSlash ? doubleColon : -1;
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
	const qhIdx = rawTail.search(/[?#]/);
	if (qhIdx < 0) return sanitizeUrlListText(rawTail, depth + 1);
	const sepBefore = rawTail.slice(0, qhIdx).search(/[\s,;)}\]]/);
	if (sepBefore >= 0) {
		return `${sanitizeUrlListText(rawTail.slice(0, sepBefore), depth + 1)}${rawTail[sepBefore]}${sanitizeUrlListText(rawTail.slice(sepBefore + 1), depth + 1)}`;
	}
	const before = rawTail.slice(0, qhIdx);
	const after = rawTail.slice(qhIdx);
	if (hasEmbeddedCred(after)) {
		const cleanBefore = hasEmbeddedCred(before) ? sanitizeUrlListText(before, depth + 1) : before;
		return `${cleanBefore}[REDACTED]`;
	}
	return hasEmbeddedCred(before) ? sanitizeUrlListText(before, depth + 1) : before;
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
	if (!parsedOk && !SCHEME_USERINFO_RE.test(noQueryHash)) {
		if (!isValidRawHostPort(rawAuth)) return "[REDACTED]";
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
	// Pre-collect valid SCP `@` positions and chunk boundaries once (O(N)).
	const scpAts: number[] = [];
	const scpHostEnds: number[] = [];
	for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
		const hostEnd = findScpHostEnd(text, at);
		if (hostEnd > 0) {
			scpAts.push(at);
			scpHostEnds.push(hostEnd);
		}
	}
	const skipOpen = (pos: number) => {
		let p = pos;
		while (p < len && (text[p] === "[" || text[p] === "(" || text[p] === "{")) p++;
		return p;
	};
	// Precompute last valid SCP `@` per non-SCP_PASS_STOP_RE chunk (O(N)).
	const chunkLastScpAt = new Int32Array(len).fill(-1);
	if (scpAts.length > 0) {
		for (let aIdx = 0, cStart = 0; cStart < len && aIdx < scpAts.length; ) {
			while (cStart < len && SCP_PASS_STOP_RE.test(text[cStart]!)) cStart++;
			let cEnd = cStart;
			while (cEnd < len && !SCP_PASS_STOP_RE.test(text[cEnd]!)) cEnd++;
			let lastAt = -1;
			while (aIdx < scpAts.length && scpAts[aIdx]! < cEnd) {
				if (scpAts[aIdx]! >= cStart) lastAt = scpAts[aIdx]!;
				aIdx++;
			}
			if (lastAt >= 0) chunkLastScpAt.fill(lastAt, cStart, lastAt);
			cStart = cEnd + 1;
		}
	}
	const startsWithScpAt = (afterSep: number): boolean => {
		const p0 = skipOpen(afterSep);
		if (p0 >= len) return false;
		const lastAt = chunkLastScpAt[p0]!;
		if (lastAt < 0 || SCP_USER_FIRST_STOP_RE.test(text[p0]!)) return false;
		let p = p0 + 1;
		while (p < lastAt && !SCP_USER_REST_STOP_RE.test(text[p]!)) p++;
		return p < lastAt - 1 && text[p] === ":";
	};
	// Monotonic O(N) run state for complete/incomplete SCP checks before separators.
	let result = "",
		segStart = 0,
		tokenStart = 0,
		schemePtr = 0,
		runStart = 0,
		runScanIdx = 0;
	let scpScanFrom = 0,
		scpSavedStart = -1,
		scpSavedColon = -1,
		scpPtr = 0,
		lastCompleteEnd = -1,
		authScanIdx = 0,
		authHasDelim = false,
		authHasAt = false;
	let lastTokenScheme: { start: number; authStart: number } | undefined;
	const resetScheme = (next?: { start: number; authStart: number }) => {
		lastTokenScheme = next;
		authScanIdx = next ? next.authStart : 0;
		authHasDelim = authHasAt = false;
	};
	const advanceRun = (to: number) => {
		const prevRun = runStart;
		for (let k = runScanIdx; k < to; k++) {
			if (SCP_PASS_STOP_RE.test(text[k]!)) runStart = k + 1;
		}
		runScanIdx = to;
		if (runStart !== prevRun) {
			scpScanFrom = runStart;
			scpSavedStart = -1;
			scpSavedColon = -1;
		}
		if (scpSavedColon < 0 && runStart < to) {
			({
				scanFrom: scpScanFrom,
				savedStart: scpSavedStart,
				savedColon: scpSavedColon,
			} = advanceScpUserColon(text, scpScanFrom, to, runStart));
		}
		while (scpPtr < scpAts.length && scpAts[scpPtr]! < runStart) scpPtr++;
		while (scpPtr < scpAts.length && scpHostEnds[scpPtr]! <= to) {
			if (scpSavedStart >= 0 && scpSavedColon >= 0 && scpSavedColon < scpAts[scpPtr]! - 1)
				lastCompleteEnd = scpHostEnds[scpPtr]!;
			scpPtr++;
		}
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
		while (schemePtr < schemes.length && schemes[schemePtr]!.start < i) resetScheme(schemes[schemePtr++]!);
		const afterOpen = skipOpen(i + 1);
		const nextIsScheme = schemePtr < schemes.length && schemes[schemePtr]!.start === afterOpen;
		const nextIsScp = startsWithScpAt(i + 1);
		if (!nextIsScheme && !nextIsScp) continue;
		let shouldSplit = false;
		if (lastTokenScheme && lastTokenScheme.start >= tokenStart) {
			for (; authScanIdx < i; authScanIdx++) {
				const aCh = text[authScanIdx]!;
				if (aCh === "/" || aCh === "?" || aCh === "#") authHasDelim = true;
				else if (aCh === "@") authHasAt = true;
			}
			if (authHasDelim) shouldSplit = true;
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
		else if (nextIsScp) {
			advanceRun(i);
			const complete = lastCompleteEnd > runStart && lastCompleteEnd <= i;
			const incomplete = scpSavedStart >= 0 && scpSavedColon >= 0 && scpSavedColon < i - 1;
			shouldSplit = complete || !incomplete;
		}
		if (shouldSplit) {
			result += `${sanitizeErrorFragment(text.slice(segStart, i), depth)}${ch}`;
			segStart = tokenStart = runStart = runScanIdx = scpScanFrom = i + 1;
			scpSavedStart = scpSavedColon = lastCompleteEnd = -1;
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
