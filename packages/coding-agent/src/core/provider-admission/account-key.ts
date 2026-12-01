import { createHash } from "node:crypto";
import { getEnvApiKey } from "@caupulican/pi-ai/env-api-keys";
import { getOAuthProvider } from "@caupulican/pi-ai/oauth";
import type { AuthCredential } from "../auth-storage.ts";
import {
	getCachedCommandResult,
	isCommandConfigValue,
	resolveConfigValue,
	resolveConfigValueUncached,
} from "../resolve-config-value.ts";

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

interface UsageAccountBinding {
	readonly accountKey: string;
	/** Present only when a refresh prepared this key, even if resolution failed. */
	readonly apiKey?: string;
}
export interface UsageKeyConfigSource {
	getConfiguredUsageAccount?(provider: string, prepare: boolean): UsageAccountBinding | undefined;
}

/** Commands may rotate their result. Rendering reads the last fingerprint for this exact config generation. */
const commandAccountKeys = new WeakMap<object, { accountKey: string; generation?: symbol }>();
function bindApiKey(provider: string, key: string | undefined, prepare: boolean): UsageAccountBinding {
	const accountKey = providerAccountKey(provider, key ? { type: "api_key", key } : undefined);
	return prepare ? { accountKey, apiKey: key } : { accountKey };
}

export function configuredUsageAccount(
	provider: string,
	config: { readonly apiKey?: string } | undefined,
	prepare: boolean,
): UsageAccountBinding | undefined {
	return config?.apiKey ? bindConfigKey(provider, config, config.apiKey, prepare) : undefined;
}

function bindConfigKey(
	provider: string,
	owner: object,
	value: string,
	prepare: boolean,
	stored = false,
): UsageAccountBinding | undefined {
	if (!isCommandConfigValue(value)) {
		const resolved = resolveConfigValue(value);
		return resolved ? bindApiKey(provider, resolved, prepare) : undefined;
	}
	const cachedResult = () => (stored ? getCachedCommandResult(value) : undefined);
	if (!prepare) {
		const result = cachedResult();
		if (result && result.value === undefined) return undefined;
		const previous = commandAccountKeys.get(owner);
		if (previous && previous.generation === result?.generation) return { accountKey: previous.accountKey };
		const binding = bindApiKey(provider, result?.value, false);
		commandAccountKeys.set(owner, { accountKey: binding.accountKey, generation: result?.generation });
		return binding;
	}
	const resolvedKey = resolveConfigValueUncached(value, { updateCommandCache: stored });
	const key = resolvedKey ?? cachedResult()?.value;
	if (!key) {
		commandAccountKeys.delete(owner);
		return undefined;
	}
	const binding = bindApiKey(provider, key, true);
	commandAccountKeys.set(owner, { accountKey: binding.accountKey, generation: cachedResult()?.generation });
	return binding;
}

function storedBinding(
	auth: AccountKeySource,
	provider: string,
	apiKey: string | undefined,
	prepare: boolean,
): UsageAccountBinding | undefined {
	let credential: AuthCredential | undefined;
	try {
		credential = auth.get(provider);
	} catch {
		// An explicitly supplied request key still identifies its account.
	}
	if (apiKey !== undefined) {
		if (credential?.type === "oauth" && apiKey !== auth.getRuntimeApiKey?.(provider)) {
			try {
				if (getOAuthProvider(provider)?.getApiKey(credential) === apiKey)
					return { accountKey: providerAccountKey(provider, credential) };
			} catch {
				// Malformed OAuth data cannot identify the supplied request key.
			}
		}
		return bindApiKey(provider, apiKey, prepare);
	}
	if (credential?.type === "api_key") return bindConfigKey(provider, credential, credential.key, prepare, true);
	return credential ? { accountKey: providerAccountKey(provider, credential) } : undefined;
}

export function usageAccountBinding(
	auth: AccountKeySource,
	provider: string,
	registry?: UsageKeyConfigSource,
	prepare = false,
): UsageAccountBinding {
	const stored = storedBinding(auth, provider, auth.getRuntimeApiKey?.(provider) || undefined, prepare);
	if (stored) return stored;
	const env = getEnvApiKey(provider);
	return env
		? bindApiKey(provider, env, prepare)
		: (registry?.getConfiguredUsageAccount?.(provider, prepare) ?? { accountKey: provider });
}

export function effectiveAccountKey(auth: AccountKeySource, provider: string, registry?: UsageKeyConfigSource): string {
	return usageAccountBinding(auth, provider, registry).accountKey;
}

export function resolveProviderAccountKey(auth: AccountKeySource, provider: string, apiKey?: string): string {
	return storedBinding(auth, provider, apiKey, false)?.accountKey ?? provider;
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
