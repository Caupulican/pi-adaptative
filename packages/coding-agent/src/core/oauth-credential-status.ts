/** Local health of stored OAuth material; does not contact the provider. */
import {
	needsOAuthCredentialUpdate,
	OAUTH_NO_EXPIRY,
	type OAuthCredentials,
	type OAuthProviderInterface,
} from "@caupulican/pi-ai/oauth";

const EXPIRING_SOON_MS = 5 * 60_000;

export interface OAuthCredentialStatus {
	status: "valid" | "expired" | "expiring_soon" | "error";
	expiresAt?: string;
	expiresInMs?: number;
	error?: string;
	permanent: boolean;
}

export interface StoredOAuthStatus extends OAuthCredentialStatus {
	/** Set only when the provider can renew this saved credential on demand. */
	refreshable: boolean;
	refreshRefused?: true;
	metadataStale?: true;
}

function hasAccess(credential: OAuthCredentials): boolean {
	return typeof credential.access === "string" && credential.access.trim().length > 0;
}

function hasValidExpiry(expires: number): boolean {
	// ECMAScript TimeClip bounds, without constructing a Date on the model listing path.
	return expires === OAUTH_NO_EXPIRY || (Number.isFinite(expires) && Math.abs(expires) <= 8_640_000_000_000_000);
}

/** A model listing checks each OAuth credential live, without allocating dates or invoking provider hooks. */
export function hasLocalOAuthAccess(credential: OAuthCredentials, refreshable: boolean, now = Date.now()): boolean {
	if (!hasValidExpiry(credential.expires)) return false;
	return credential.expires > now ? hasAccess(credential) : refreshable;
}

export function oauthCredentialStatus(
	credential: OAuthCredentials,
	now = Date.now(),
	refreshable = false,
): OAuthCredentialStatus {
	const permanent = credential.expires === OAUTH_NO_EXPIRY;
	// A provider may deliberately clear expired access while retaining the renewable grant.
	if (!hasAccess(credential) && !(refreshable && credential.expires <= now)) {
		return { status: "error", error: "Missing OAuth access credential", permanent };
	}
	if (permanent) return { status: "valid", permanent };
	if (!hasValidExpiry(credential.expires)) {
		return { status: "error", error: "Invalid OAuth credential expiry", permanent };
	}
	const expiresAt = new Date(credential.expires).toISOString();
	const expiresInMs = credential.expires - now;
	return {
		status: expiresInMs <= 0 ? "expired" : expiresInMs < EXPIRING_SOON_MS ? "expiring_soon" : "valid",
		expiresAt,
		expiresInMs,
		permanent,
	};
}

/** Keep a token's local lifetime separate from a refused rotation or pending provider metadata. */
export function storedOAuthStatus(
	credential: OAuthCredentials,
	provider: OAuthProviderInterface | undefined,
	refreshable: boolean,
	refreshRefused: boolean,
): StoredOAuthStatus {
	const local: StoredOAuthStatus = {
		...oauthCredentialStatus(credential, Date.now(), refreshable),
		refreshable: refreshable && !!provider,
		...(refreshRefused ? { refreshRefused: true } : {}),
	};
	if (local.status === "error") return local;
	if (!provider) return { ...local, status: "error", error: "OAuth provider is unavailable" };
	try {
		if (needsOAuthCredentialUpdate(provider, credential)) local.metadataStale = true;
	} catch {
		return { ...local, status: "error", error: "Invalid provider account metadata" };
	}
	return local;
}
