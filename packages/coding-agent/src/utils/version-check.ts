import { isOfflineModeEnabled } from "./managed-tool-policy.ts";
import { getPiUserAgent } from "./pi-user-agent.ts";

const LATEST_REDIRECT_URL = "https://github.com/Caupulican/pi-adaptative/releases/latest";
const LATEST_VERSION_URL = "https://api.github.com/repos/Caupulican/pi-adaptative/releases/latest";
const DEFAULT_VERSION_CHECK_TIMEOUT_MS = 10000;

function parseReleaseTagFromUrl(rawUrl: string): string | undefined {
	const match = rawUrl.match(/\/releases\/tag\/([^/?#]+)$/);
	if (!match?.[1]) return undefined;
	try {
		const decoded = decodeURIComponent(match[1]).trim();
		return decoded || undefined;
	} catch {
		return undefined;
	}
}

function normalizeReleaseVersion(tag: string): string {
	return tag.startsWith("v") ? tag.slice(1) : tag;
}

export interface LatestPiRelease {
	version: string;
	packageName?: string;
	note?: string;
}

interface ParsedVersion {
	major: string;
	minor: string;
	patch: string;
	prerelease?: string;
}

function parsePackageVersion(version: string): ParsedVersion | undefined {
	const match = version
		.trim()
		.match(
			/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
		);
	if (!match) {
		return undefined;
	}
	if (match[4]?.split(".").some((part) => /^0\d+$/.test(part))) return undefined;
	return {
		major: match[1],
		minor: match[2],
		patch: match[3],
		prerelease: match[4],
	};
}

/** Decimal identifiers stay exact even when they exceed JavaScript's safe integer range. */
function compareNumericIdentifiers(left: string, right: string): number {
	if (left.length !== right.length) return left.length < right.length ? -1 : 1;
	if (left === right) return 0;
	return left < right ? -1 : 1;
}

/** SemVer prerelease precedence: numeric identifiers compare numerically and rank below alphanumeric ones. */
function comparePrereleaseIdentifiers(left: string, right: string): number {
	const leftParts = left.split(".");
	const rightParts = right.split(".");
	for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index++) {
		const leftPart = leftParts[index];
		const rightPart = rightParts[index];
		if (leftPart === undefined) return -1;
		if (rightPart === undefined) return 1;
		const leftNumeric = /^\d+$/.test(leftPart);
		const rightNumeric = /^\d+$/.test(rightPart);
		if (leftNumeric && rightNumeric) {
			const difference = compareNumericIdentifiers(leftPart, rightPart);
			if (difference !== 0) return difference;
			continue;
		}
		if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
		if (leftPart !== rightPart) return leftPart < rightPart ? -1 : 1;
	}
	return 0;
}

export function comparePackageVersions(leftVersion: string, rightVersion: string): number | undefined {
	const left = parsePackageVersion(leftVersion);
	const right = parsePackageVersion(rightVersion);
	if (!left || !right) {
		return undefined;
	}

	if (left.major !== right.major) return compareNumericIdentifiers(left.major, right.major);
	if (left.minor !== right.minor) return compareNumericIdentifiers(left.minor, right.minor);
	if (left.patch !== right.patch) return compareNumericIdentifiers(left.patch, right.patch);
	if (left.prerelease === right.prerelease) return 0;
	if (!left.prerelease) return 1;
	if (!right.prerelease) return -1;
	return comparePrereleaseIdentifiers(left.prerelease, right.prerelease);
}

export function isNewerPackageVersion(candidateVersion: string, currentVersion: string): boolean {
	const comparison = comparePackageVersions(candidateVersion, currentVersion);
	// An unparsable candidate never proves newer; a string difference alone would retry the installer forever.
	return comparison !== undefined && comparison > 0;
}

export async function getLatestPiRelease(
	currentVersion: string,
	options: { timeoutMs?: number } = {},
): Promise<LatestPiRelease | undefined> {
	if (isOfflineModeEnabled()) return undefined;

	const userAgent = getPiUserAgent(currentVersion);
	const signal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_VERSION_CHECK_TIMEOUT_MS);

	// Prefer the web redirect (0 GitHub API rate-limit quota); fall back to the REST API if unavailable.
	try {
		const redirect = await fetch(LATEST_REDIRECT_URL, {
			method: "HEAD",
			redirect: "manual",
			headers: { "User-Agent": userAgent },
			signal,
		});
		const tag =
			redirect.status >= 300 && redirect.status < 400
				? parseReleaseTagFromUrl(redirect.headers.get("location") ?? "")
				: redirect.ok
					? parseReleaseTagFromUrl(redirect.url)
					: undefined;
		if (tag) return { version: normalizeReleaseVersion(tag) };
	} catch {
		if (signal.aborted) throw signal.reason;
	}

	const token = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
	const response = await fetch(LATEST_VERSION_URL, {
		headers: {
			"User-Agent": userAgent,
			accept: "application/json",
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		},
		signal,
	});
	if (!response.ok) return undefined;

	const data = (await response.json()) as {
		tag_name?: unknown;
		packageName?: unknown;
		version?: unknown;
		body?: unknown;
		note?: unknown;
	};
	const version =
		typeof data.tag_name === "string" && data.tag_name.trim()
			? data.tag_name.trim()
			: typeof data.version === "string" && data.version.trim()
				? data.version.trim()
				: undefined;
	if (!version) {
		return undefined;
	}
	const packageName =
		typeof data.packageName === "string" && data.packageName.trim() ? data.packageName.trim() : undefined;
	const noteValue = typeof data.body === "string" ? data.body : data.note;
	const note = typeof noteValue === "string" && noteValue.trim() ? noteValue.trim() : undefined;
	return {
		version: normalizeReleaseVersion(version),
		packageName,
		...(note ? { note } : {}),
	};
}

export async function checkForNewPiVersion(currentVersion: string): Promise<LatestPiRelease | undefined> {
	if (process.env.PI_SKIP_VERSION_CHECK) return undefined;

	try {
		const latestRelease = await getLatestPiRelease(currentVersion);
		if (latestRelease && isNewerPackageVersion(latestRelease.version, currentVersion)) {
			return latestRelease;
		}
		return undefined;
	} catch {
		return undefined;
	}
}
