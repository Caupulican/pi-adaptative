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

interface CachedCredentialIdentity {
	readonly type: AuthCredential["type"];
	readonly accountId: unknown;
	readonly userId: unknown;
	readonly access: string | undefined;
	readonly refresh: string | undefined;
	readonly key: string | undefined;
	readonly identity: string | undefined;
}

/** Cache derived identities by credential reference, checking identity fields so in-place mutations miss. */
const credentialIdentityCache = new WeakMap<AuthCredential, CachedCredentialIdentity>();

export function credentialIdentity(credential: AuthCredential | undefined): string | undefined {
	if (!credential) return undefined;
	const type = credential.type;
	const accountId = credential.type === "oauth" ? credential.accountId : undefined;
	const userId = credential.type === "oauth" ? credential.userId : undefined;
	const access = credential.type === "oauth" ? credential.access : undefined;
	const refresh = credential.type === "oauth" ? credential.refresh : undefined;
	const key = credential.type === "oauth" ? undefined : credential.key;
	const cached = credentialIdentityCache.get(credential);
	if (
		cached &&
		cached.type === type &&
		cached.accountId === accountId &&
		cached.userId === userId &&
		cached.access === access &&
		cached.refresh === refresh &&
		cached.key === key
	) {
		return cached.identity;
	}
	const identity =
		credential.type === "oauth"
			? (nonEmptyString(accountId) ?? nonEmptyString(userId) ?? jwtSubject(access) ?? digest(refresh || access))
			: key
				? digest(key)
				: undefined;
	credentialIdentityCache.set(credential, {
		type,
		accountId,
		userId,
		access,
		refresh,
		key,
		identity,
	});
	return identity;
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
const commandAccountKeys = new WeakMap<
	object,
	{ provider: string; value: string; accountKey: string; generation?: symbol }
>();
/** Non-command config keys cache per owner while re-checking the resolved value for env var changes. */
const staticAccountKeys = new WeakMap<object, { provider: string; resolved: string; accountKey: string }>();
function bindApiKey(provider: string, key: string | undefined, prepare: boolean): UsageAccountBinding {
	const accountKey = providerAccountKey(provider, key ? { type: "api_key", key } : undefined);
	return prepare ? { accountKey, apiKey: key } : { accountKey };
}

export function configuredUsageAccount(
	provider: string,
	config: { readonly apiKey?: string } | undefined,
	prepare: boolean,
): UsageAccountBinding | undefined {
	if (!config?.apiKey) {
		if (config) {
			commandAccountKeys.delete(config);
			staticAccountKeys.delete(config);
		}
		return undefined;
	}
	return bindConfigKey(provider, config, config.apiKey, prepare);
}

function bindConfigKey(
	provider: string,
	owner: object,
	value: string,
	prepare: boolean,
	stored = false,
): UsageAccountBinding | undefined {
	if (!isCommandConfigValue(value)) {
		commandAccountKeys.delete(owner);
		const resolved = resolveConfigValue(value);
		if (!resolved) {
			staticAccountKeys.delete(owner);
			return undefined;
		}
		const previous = staticAccountKeys.get(owner);
		if (previous && previous.provider === provider && previous.resolved === resolved) {
			return prepare ? { accountKey: previous.accountKey, apiKey: resolved } : { accountKey: previous.accountKey };
		}
		const binding = bindApiKey(provider, resolved, prepare);
		staticAccountKeys.set(owner, { provider, resolved, accountKey: binding.accountKey });
		return binding;
	}
	staticAccountKeys.delete(owner);
	const cachedResult = () => (stored ? getCachedCommandResult(value) : undefined);
	if (!prepare) {
		const result = cachedResult();
		if (result && result.value === undefined) {
			commandAccountKeys.delete(owner);
			return undefined;
		}
		const previous = commandAccountKeys.get(owner);
		if (
			previous &&
			previous.provider === provider &&
			previous.value === value &&
			previous.generation === result?.generation
		)
			return { accountKey: previous.accountKey };
		const binding = bindApiKey(provider, result?.value, false);
		commandAccountKeys.set(owner, {
			provider,
			value,
			accountKey: binding.accountKey,
			generation: result?.generation,
		});
		return binding;
	}
	const resolvedKey = resolveConfigValueUncached(value, { updateCommandCache: stored });
	const key = resolvedKey ?? cachedResult()?.value;
	if (!key) {
		commandAccountKeys.delete(owner);
		return undefined;
	}
	const binding = bindApiKey(provider, key, true);
	commandAccountKeys.set(owner, {
		provider,
		value,
		accountKey: binding.accountKey,
		generation: cachedResult()?.generation,
	});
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
