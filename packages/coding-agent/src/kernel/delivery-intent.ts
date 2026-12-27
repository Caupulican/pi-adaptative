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
const SCP_USERINFO_RE = /(^|[\s'"`<>([={,;]|::)[^\s:@/\\'"`<>]+:[^\s@/\\'"`<>]+@([^\s:/\\'"`<>]+:[^\s'"`<>]+)/g;
const URL_LIST_SPLIT_RE =
	/([,;)}\]])(?=[[({]*(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|\/\/|[^\s:@/\\'"`<>[\](),;{}]+:[^\s@/\\'"`<>]+@[^\s:/\\'"`<>]+:))/g;
const REGISTRY_FORBIDDEN_CHAR_RE = /[\s\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

export function sanitizeDeliveryRegistry(registry: string): string {
	const trimmed = registry.trim();
	if (!trimmed || REGISTRY_FORBIDDEN_CHAR_RE.test(trimmed)) return "";
	const isHttp = /^https?:\/\/[^/?#\\]/i.test(trimmed);
	const isSchemeRel = !isHttp && /^\/\/[^/?#\\]/.test(trimmed);
	if (!isHttp && !isSchemeRel) return "";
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

function sanitizeSchemeUrl(endpoint: string): string {
	const hadTrailingSlash = /\/$/.test(endpoint.replace(/[?#].*$/, ""));
	let cleaned = endpoint;
	try {
		const url = new URL(endpoint);
		url.username = "";
		url.password = "";
		url.search = "";
		url.hash = "";
		cleaned = url.toString();
	} catch {
		cleaned = endpoint;
	}
	cleaned = cleaned.replace(/[?#].*$/, "").replace(SCHEME_USERINFO_RE, "$1");
	const schemeEnd = cleaned.indexOf("://");
	const authorityEnd = schemeEnd >= 0 ? cleaned.indexOf("/", schemeEnd + 3) : -1;
	if (authorityEnd >= 0) {
		const tail = cleaned.slice(authorityEnd);
		if (/:\/\//.test(tail) || /\/\/[^\s/@]*@/.test(tail))
			cleaned = `${cleaned.slice(0, authorityEnd)}${sanitizeErrorFragment(tail)}`;
	}
	return !hadTrailingSlash && cleaned.endsWith("/") ? cleaned.slice(0, -1) : cleaned;
}

function sanitizeErrorFragment(fragment: string): string {
	return fragment
		.replace(SCHEME_URL_TOKEN_RE, sanitizeSchemeUrlToken)
		.replace(SCHEME_REL_SENSITIVE_TOKEN_RE, (_full, prefix: string, token: string) => {
			const [core, trailing] = stripTrailingDelimiters(token);
			const clean = sanitizeDeliveryRegistry(core);
			return `${prefix}${clean || "[REDACTED]"}${trailing}`;
		})
		.replace(SCP_USERINFO_RE, "$1$2");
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

function sanitizeSchemeUrlToken(token: string): string {
	const [core, trailing] = stripTrailingDelimiters(token);
	return `${sanitizeSchemeUrl(core)}${trailing}`;
}

export function sanitizeDeliveryEndpoint(endpoint: string): string {
	if (SCHEME_URL_PREFIX_RE.test(endpoint)) return sanitizeSchemeUrl(endpoint);
	if (isLocalGitEndpoint(endpoint)) return endpoint;
	const helperIdx = remoteHelperSplit(endpoint);
	if (helperIdx > 0) {
		const helper = endpoint.slice(0, helperIdx);
		const rhs = endpoint.slice(helperIdx + 2);
		return `${helper}::${sanitizeErrorFragment(sanitizeDeliveryEndpoint(rhs))}`;
	}
	return endpoint.replace(/[?#].*$/, "").replace(/^[^@/?#\s]+@/, "");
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
	return out
		.split(URL_LIST_SPLIT_RE)
		.map((part, idx) => (idx % 2 === 0 ? sanitizeErrorFragment(part) : part))
		.join("");
}
