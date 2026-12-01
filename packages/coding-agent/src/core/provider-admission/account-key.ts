import { createHash } from "node:crypto";
import { getOAuthProvider } from "@caupulican/pi-ai/oauth";
import type { AuthCredential } from "../auth-storage.ts";
import { resolveConfigValue } from "../resolve-config-value.ts";

/**
 * The identity a machine-wide provider limit or in-flight count is keyed on: the provider id plus
 * the credential it is reached with (`<provider>#<identity>`), or the bare provider id when no
 * credential is configured. Two accounts on one provider are two budgets; keying on the provider
 * alone made them share a limit one of them never hit.
 *
 * The identity is never a secret: an OAuth account or user id when the credential carries one,
 * otherwise the `sub` claim of the access token, otherwise a short digest of the credential material.
 */

export interface ProviderAccountKey {
	key: string;
	provider: string;
	account?: string;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function credentialIdentity(credential: AuthCredential | undefined): string | undefined {
	if (!credential) return undefined;
	if (credential.type === "oauth") {
		return (
			nonEmptyString(credential.accountId) ??
			nonEmptyString(credential.userId) ??
			jwtSubject(credential.access) ??
			digest(credential.refresh || credential.access)
		);
	}
	return credential.key ? digest(credential.key) : undefined;
}

function jwtSubject(token: string | undefined): string | undefined {
	if (!token) return undefined;
	const parts = token.split(".");
	if (parts.length < 2) return undefined;
	try {
		const payload = JSON.parse(
			Buffer.from(parts[1]!.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf-8"),
		) as {
			sub?: unknown;
		};
		return nonEmptyString(payload.sub);
	} catch {
		return undefined;
	}
}

function digest(material: string | undefined): string | undefined {
	if (!material) return undefined;
	return createHash("sha256").update(material).digest("hex").slice(0, 12);
}

export function providerAccountKey(provider: string, credential: AuthCredential | undefined): string {
	let providerIdentity: string | undefined;
	if (credential?.type === "oauth") {
		try {
			providerIdentity = nonEmptyString(getOAuthProvider(provider)?.getAccountId?.(credential));
		} catch {
			providerIdentity = undefined;
		}
	}
	const identity = providerIdentity ?? credentialIdentity(credential);
	return identity ? `${provider}#${identity}` : provider;
}

interface AccountKeySource {
	get(provider: string): AuthCredential | undefined;
	getRuntimeApiKey?(provider: string): string | undefined;
}

export function effectiveAccountKey(auth: AccountKeySource, provider: string): string {
	return resolveProviderAccountKey(auth, provider, auth.getRuntimeApiKey?.(provider) || undefined);
}

export function resolveProviderAccountKey(auth: AccountKeySource, provider: string, apiKey?: string): string {
	if (apiKey && apiKey === auth.getRuntimeApiKey?.(provider))
		return providerAccountKey(provider, { type: "api_key", key: apiKey });
	let credential: AuthCredential | undefined;
	try {
		credential = auth.get(provider);
	} catch {
		credential = undefined;
	}
	if (apiKey !== undefined) {
		let credentialApiKey: string | undefined;
		try {
			credentialApiKey =
				credential?.type === "oauth"
					? getOAuthProvider(provider)?.getApiKey(credential)
					: credential?.type === "api_key"
						? resolveConfigValue(credential.key)
						: undefined;
		} catch {
			credentialApiKey = undefined;
		}
		if (credentialApiKey !== apiKey) return providerAccountKey(provider, { type: "api_key", key: apiKey });
	}
	return providerAccountKey(provider, credential);
}

/** Keep an in-flight OAuth recovery inside the credential scope admitted for the request. */
export function fenceRecoveredProviderApiKey(
	auth: { get(provider: string): AuthCredential | undefined },
	provider: string,
	recoveredApiKey: string | undefined,
	expectedAccountKey: string | undefined,
): string | undefined {
	if (!recoveredApiKey || !expectedAccountKey) return recoveredApiKey;
	return resolveProviderAccountKey(auth, provider, recoveredApiKey) === expectedAccountKey
		? recoveredApiKey
		: undefined;
}

export function splitProviderAccountKey(key: string): ProviderAccountKey {
	const at = key.indexOf("#");
	if (at <= 0) return { key, provider: key };
	return { key, provider: key.slice(0, at), account: key.slice(at + 1) };
}

/** `provider (account 9dcc3287…)` for operator output; the bare provider when unkeyed. */
export function describeProviderAccountKey(key: string): string {
	const parts = splitProviderAccountKey(key);
	if (!parts.account) return parts.provider;
	const short = parts.account.length > 12 ? `${parts.account.slice(0, 8)}…` : parts.account;
	return `${parts.provider} (account ${short})`;
}
