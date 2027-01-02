import { getModel } from "@caupulican/pi-ai";
import { OAUTH_NO_EXPIRY, registerOAuthProvider, unregisterOAuthProviders } from "@caupulican/pi-ai/oauth";
import { expect, it, onTestFinished, vi } from "vitest";
import { ANTIGRAVITY_CLIENT_CONFIG } from "../../ai/src/providers/antigravity-client-config.generated.ts";
import { ANTIGRAVITY_CATALOG_VERSION } from "../../ai/src/utils/antigravity.ts";
import { checkProviderAuth, refreshStaleModelCatalogs, runAuthCheck } from "../src/cli/auth-check.ts";
import { isOAuthCredentialUnusableText } from "../src/core/delegation/worker-credential-health.ts";
import { workerModelAllocator } from "../src/core/model-router/candidate-pool.ts";
import { ModelRegistry } from "../src/core/models/model-registry.ts";
import { requestAuthOrThrow } from "../src/core/models/model-registry-contract.ts";
import { resolveCliModel } from "../src/core/models/model-resolver.ts";
import {
	AuthStorage,
	InMemoryAuthStorageBackend,
	OAuthCredentialUnusableError,
} from "../src/core/storage/auth-storage.ts";
import { oauthCredentialStatus } from "../src/core/storage/oauth-credential-status.ts";

function registerCatalogFixture(): string {
	const id = "catalog-fixture";
	registerOAuthProvider(
		{
			id,
			name: "Catalog fixture",
			login: async () => {
				throw new Error("Unexpected login");
			},
			refreshToken: async () => {
				throw new Error("Unexpected refresh");
			},
			getApiKey: (credential) => credential.access,
		},
		id,
	);
	onTestFinished(() => unregisterOAuthProviders(id));
	return id;
}

it("finds a Command Code catalog alias as its canonical model", () => {
	const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
	const canonical = registry.find("command-code", "claude-sonnet-4-6");
	expect(canonical).toBeDefined();
	expect(registry.find("command-code", "claude-sonnet-4-5-20250929")).toEqual(canonical);
	expect(getModel("command-code", "claude-sonnet-4-5-20250929")).toEqual(canonical);
});

it("returns the selected registry result intact and propagates a later refusal", async () => {
	const model = getModel("openai", "gpt-4o");
	if (!model) throw new Error("Expected the bundled model fixture");
	const first = { ok: true as const, model, providerAccountKey: "fixture", requestGuard: vi.fn() };
	const getApiKeyAndHeaders = vi
		.fn()
		.mockResolvedValueOnce(first)
		.mockResolvedValueOnce({ ok: false, error: "unavailable" });
	await expect(requestAuthOrThrow({ getApiKeyAndHeaders }, model)).resolves.toBe(first);
	await expect(requestAuthOrThrow({ getApiKeyAndHeaders }, model)).rejects.toThrow("unavailable");
	expect(getApiKeyAndHeaders.mock.calls).toEqual([[model], [model]]);
});

it.each(["find", "getAll", "getAvailable"] as const)("isolates %s edits from rebuilt catalogs", (exposure) => {
	const storage = AuthStorage.inMemory();
	vi.spyOn(storage, "hasAuth").mockImplementation((provider) => provider === "openai");
	const registry = ModelRegistry.inMemory(storage);
	const model =
		exposure === "find"
			? registry.find("openai", "gpt-4o")
			: registry[exposure]().find((candidate) => candidate.provider === "openai" && candidate.id === "gpt-4o");
	if (!model) throw new Error("Expected the bundled model fixture");
	const baseline = structuredClone(model);
	model.name = "Caller edit";
	model.cost.input = -1;
	model.input.length = 0;

	registry.registerProvider("catalog-isolation-fixture", {});
	expect(registry.find("openai", "gpt-4o")).toEqual(baseline);
	registry.registerProvider("openai", { baseUrl: "https://catalog-isolation.invalid" });
	expect(registry.find("openai", "gpt-4o")).toEqual({
		...baseline,
		baseUrl: "https://catalog-isolation.invalid",
	});
	expect(model.name).toBe("Caller edit");
	expect(model.cost.input).toBe(-1);
	expect(model.input).toEqual([]);
});

it("shares stable provider checks only within a listing while enforcing model scope, headers and kind", () => {
	const storage = AuthStorage.inMemory();
	const hasAuth = vi.spyOn(storage, "hasAuth").mockReturnValue(false);
	const registry = ModelRegistry.inMemory(storage);
	const header = registry.find("openai", "gpt-4.1")!;
	const sibling = registry.find("openai", "gpt-4o")!;
	const judge = registry.find("openai", "gpt-4o-mini")!;
	header.headers = { Authorization: "Bearer fixture" };
	judge.kind = "judge";
	registry.setProviderModelScope("openai", [header.id, sibling.id, judge.id]);
	const offered = () =>
		new Set(registry.getAvailable().filter((m) => m.provider === "openai" || m.provider === "llama-cpp"));
	const checks = () => hasAuth.mock.calls.filter(([provider]) => provider === "openai").length;

	expect(offered()).toEqual(new Set([header, registry.find("llama-cpp", "local")]));
	expect(checks()).toBe(1);
	expect(hasAuth).not.toHaveBeenCalledWith("llama-cpp");
	registry.setProviderModelScope("llama-cpp", []);
	expect(offered()).toEqual(new Set([header]));
	hasAuth.mockImplementation((provider) => provider === "openai");
	expect(offered()).toEqual(new Set([header, sibling]));
	expect(checks()).toBe(3);

	hasAuth.mockReturnValue(false);
	registry.setProviderModelScope("openai", []);
	const authenticated = registry.getAuthenticatedProviders();
	expect(authenticated).toContain("openai");
	expect(authenticated).not.toContain("llama-cpp");
	expect(checks()).toBe(4);
});

it.each(["resolver", "OAuth", "credential change"] as const)("rechecks a live %s during a listing", (source) => {
	// A stored OAuth login is usable only while its adapter is registered.
	const provider = source === "OAuth" ? registerCatalogFixture() : "catalog-fixture";
	const storage = AuthStorage.inMemory();
	if (source === "resolver") storage.setFallbackResolver(vi.fn().mockReturnValueOnce("fixture"));
	if (source === "OAuth")
		storage.set(provider, { type: "oauth", refresh: "", access: "fixture", expires: Number.MAX_SAFE_INTEGER });
	if (source === "credential change") storage.setRuntimeApiKey(provider, "fixture");
	const registry = ModelRegistry.inMemory(storage);
	for (const id of ["gpt-4.1", "gpt-4o"]) registry.find("openai", id)!.provider = provider;
	const check = storage.hasAuth.bind(storage);
	vi.spyOn(storage, "hasAuth").mockImplementation((name) => {
		if (name !== provider) return false;
		const configured = check(name);
		const credential = storage.get(name);
		if (credential?.type === "oauth") credential.expires = 0;
		if (source === "credential change") storage.removeRuntimeApiKey(name);
		return configured;
	});
	expect(registry.getAvailable().filter((m) => m.provider === provider)).toHaveLength(1);
});

it("allows the session model without resolving the worker pool and reads the live pool for other models", () => {
	const session = getModel("openai", "gpt-4o")!;
	const alternate = { ...session, id: "alternate" };
	const models = [alternate];
	const getPool = vi.fn(() => ({ customized: false, source: "favorites" as const, models }));
	const allowed = workerModelAllocator({ getSessionModel: () => session, isRouterEnabled: () => true, getPool });
	expect(allowed({ ...session })).toBe(true);
	expect(getPool).not.toHaveBeenCalled();
	const other = { ...session, provider: "other" };
	expect(allowed(other)).toBe(false);
	expect(allowed(alternate)).toBe(true);
	models.length = 0;
	expect(allowed(other)).toBe(true);
	const restricted = workerModelAllocator({
		getSessionModel: () => session,
		isRouterEnabled: () => true,
		getPool: () => ({ customized: true, source: "models_selector", models }),
	});
	expect(restricted(other)).toBe(false);
	expect(restricted(session)).toBe(true);
});

it("keeps permanent keys and later providers in the report after an invalid expiry, including on replay", async () => {
	const now = Date.UTC(2026, 11, 13);
	const oauth = (expires: number) => ({ type: "oauth" as const, refresh: "", access: "fixture", expires });
	const fixtures = {
		"bad-date": oauth(Number.MAX_SAFE_INTEGER - 1),
		"command-code": oauth(Number.MAX_SAFE_INTEGER),
		openrouter: oauth(Number.MAX_SAFE_INTEGER),
		xai: oauth(now + 3_600_000),
	};
	const storage = AuthStorage.inMemory(fixtures);
	const registry = ModelRegistry.inMemory(storage);
	const refresh = vi.spyOn(storage, "getOAuthApiKey");
	const clock = vi.spyOn(Date, "now").mockReturnValue(now);
	const print = vi.spyOn(console, "log").mockImplementation(() => {});
	try {
		for (let pass = 0; pass < 2; pass++) {
			const report = await runAuthCheck(["--no-refresh", "--json"], storage, registry);
			expect(report.success).toBe(false);
			const rows = report.providers.filter((row) => Object.hasOwn(fixtures, row.provider));
			expect(rows.map((row) => [row.provider, row.status])).toEqual([
				["bad-date", "error"],
				["command-code", "valid"],
				["openrouter", "valid"],
				["xai", "valid"],
			]);
			for (const row of rows.slice(0, 3)) {
				expect(row).not.toHaveProperty("expiresAt");
				expect(row).not.toHaveProperty("expiresInMs");
			}
			expect(rows[3]).toMatchObject({ expiresAt: "2026-12-13T01:00:00.000Z", expiresInMs: 3_600_000 });
		}
		expect(refresh).not.toHaveBeenCalled();
	} finally {
		print.mockRestore();
		clock.mockRestore();
	}
});

it.each([0, -Number.MAX_SAFE_INTEGER])("keeps worker login recovery recognizable for expiry %s", (expiry) => {
	const error = new OAuthCredentialUnusableError("xai", expiry, "refused");
	expect(error.message).toContain("(refused). Run /login xai");
	expect(isOAuthCredentialUnusableText(error.message)).toBe(true);
	expect(isOAuthCredentialUnusableText("request timed out")).toBe(false);
});

it("refreshes stale catalog metadata on explicit auth check even while the token is valid", async () => {
	const id = "google-antigravity";
	const credential = {
		type: "oauth" as const,
		refresh: "fixture",
		access: "active-fixture",
		expires: Number.MAX_SAFE_INTEGER,
	};
	const storage = AuthStorage.inMemory({ [id]: credential });
	const resolve = vi.spyOn(storage, "getOAuthApiKey").mockResolvedValue(credential.access);
	expect(await checkProviderAuth(id, storage, { noRefresh: true })).toMatchObject({
		status: "valid",
		metadataStale: true,
		tokenRefreshed: false,
	});
	expect(resolve).not.toHaveBeenCalled();
	expect(await checkProviderAuth(id, storage, {})).toMatchObject({ status: "error", tokenRefreshed: false });
	expect(resolve).toHaveBeenCalledOnce();
	resolve.mockRejectedValueOnce(new Error("")).mockRejectedValueOnce(new Error(""));
	await expect(checkProviderAuth(id, storage)).resolves.toMatchObject({
		status: "error",
		error: "OAuth credential refresh failed",
	});
	const warn = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		await refreshStaleModelCatalogs(storage);
		expect(warn).toHaveBeenCalledWith(`Could not refresh the ${id} model catalog. Using cached models.`);
	} finally {
		warn.mockRestore();
	}
	storage.set(id, { ...credential, expires: -Number.MAX_SAFE_INTEGER });
	await expect(checkProviderAuth(id, storage)).resolves.toMatchObject({
		status: "error",
		error: "Invalid OAuth credential expiry",
	});
	storage.set(id, { ...credential, expires: 0 });
	resolve.mockRejectedValueOnce(new Error("refresh refused with private details"));
	await expect(checkProviderAuth(id, storage)).resolves.toMatchObject({
		status: "error",
		error: "OAuth credential refresh failed",
	});
	for (const [expires, refreshed] of [
		[Number.MAX_SAFE_INTEGER, false],
		[Date.now() + 3_600_000, true],
	] as const) {
		storage.set(id, credential);
		resolve.mockClear().mockImplementationOnce(async () => {
			storage.set(id, {
				...credential,
				expires,
				catalogVersion: ANTIGRAVITY_CATALOG_VERSION,
				clientVersion: ANTIGRAVITY_CLIENT_CONFIG.version,
			});
			return credential.access;
		});
		const updated = await checkProviderAuth(id, storage);
		const replay = await checkProviderAuth(id, storage);
		expect(updated.tokenRefreshed).toBe(refreshed);
		expect(replay.tokenRefreshed).toBe(false);
		expect(resolve).toHaveBeenCalledOnce();
		for (const report of [updated, replay]) {
			expect(report.status).toBe("valid");
			if (expires === Number.MAX_SAFE_INTEGER) {
				expect(report).not.toHaveProperty("expiresAt");
				expect(report).not.toHaveProperty("expiresInMs");
			} else {
				expect(report.expiresAt).toBe(new Date(expires).toISOString());
				expect(report.expiresInMs).toEqual(expect.any(Number));
			}
		}
	}
});

it("makes a newly advertised model selectable on upgrade without refreshing a current cache again", async () => {
	const id = "google-antigravity";
	const model = "gemini-4-neon-high";
	const old = {
		type: "oauth" as const,
		refresh: "fixture",
		access: "fixture",
		expires: Date.now() + 3600000,
		catalogVersion: 5,
		modelCatalog: {},
	};
	const storage = AuthStorage.inMemory({ [id]: old });
	const observed = vi.fn();
	storage.onDidChange(() => observed(registry.find(id, model)?.defaultThinkingLevel));
	const registry = ModelRegistry.inMemory(storage);
	const resolve = vi.spyOn(storage, "getOAuthApiKey").mockImplementationOnce(async () => {
		storage.set(id, {
			...old,
			catalogVersion: ANTIGRAVITY_CATALOG_VERSION,
			clientVersion: ANTIGRAVITY_CLIENT_CONFIG.version,
			modelCatalog: {
				[model]: { maxTokens: 1048576, maxOutputTokens: 262144, supportsThinking: true, thinkingLevel: 3 },
			},
		});
		return old.access;
	});
	await refreshStaleModelCatalogs(storage);
	expect(observed).toHaveBeenCalledWith("high");
	expect(ModelRegistry.inMemory(storage).find(id, model)?.defaultThinkingLevel).toBe("high");
	await refreshStaleModelCatalogs(storage);
	expect(resolve).toHaveBeenCalledOnce();
});

it("freezes the Antigravity project with the token and keeps account identity stable across rotation", async () => {
	const id = "google-antigravity";
	const modelId = "gemini-session";
	const credential = {
		type: "oauth" as const,
		refresh: "stable-refresh",
		access: "first-access",
		expires: Date.now() + 3600000,
		projectId: "stable-project",
		catalogVersion: ANTIGRAVITY_CATALOG_VERSION,
		clientVersion: ANTIGRAVITY_CLIENT_CONFIG.version,
		modelCatalog: { [modelId]: { maxTokens: 32000, maxOutputTokens: 1024 } },
	};
	const storage = AuthStorage.inMemory({ [id]: credential });
	let registry = ModelRegistry.inMemory(storage);
	const firstModel = registry.find(id, modelId)!;
	await expect(registry.getApiKeyAndHeaders(firstModel)).resolves.toMatchObject({
		ok: true,
		apiKey: "first-access",
		providerRequestContext: { projectId: "stable-project" },
		providerAccountKey: `${id}#stable-project`,
	});

	storage.set(id, { ...credential, access: "rotated-access" });
	registry = ModelRegistry.inMemory(storage);
	const rotatedModel = registry.find(id, modelId)!;
	await expect(registry.getApiKeyAndHeaders(rotatedModel)).resolves.toMatchObject({
		ok: true,
		apiKey: "rotated-access",
		providerRequestContext: { projectId: "stable-project" },
		providerAccountKey: `${id}#stable-project`,
	});
});

it("classifies local OAuth material without asserting remote validity", () => {
	const credential = { access: "fixture", refresh: "", expires: 1_000_000 };
	expect(oauthCredentialStatus(credential, 700_000)).toMatchObject({ status: "valid", permanent: false });
	expect(oauthCredentialStatus(credential, 700_001)).toMatchObject({ status: "expiring_soon" });
	expect(oauthCredentialStatus(credential, 1_000_000)).toMatchObject({ status: "expired" });
	expect(oauthCredentialStatus({ ...credential, expires: Number.MAX_SAFE_INTEGER })).toEqual({
		status: "valid",
		permanent: true,
	});
	expect(oauthCredentialStatus({ ...credential, access: "  " }).status).toBe("error");
	expect(oauthCredentialStatus({ ...credential, expires: NaN }).status).toBe("error");
	expect(oauthCredentialStatus({ ...credential, expires: Number.MAX_SAFE_INTEGER - 1 }).status).toBe("error");
});

it("reports current state after logout or replacement races a refresh", async () => {
	const id = registerCatalogFixture();
	const old = { type: "oauth" as const, access: "old", refresh: "old", expires: 0 };
	const storage = AuthStorage.inMemory({ [id]: old });
	vi.spyOn(storage, "getOAuthApiKey")
		.mockImplementationOnce(async () => {
			storage.remove(id);
			throw new Error("secret must not escape");
		})
		.mockImplementationOnce(async () => {
			storage.set(id, { type: "api_key", key: "new" });
			return undefined;
		})
		.mockImplementationOnce(async () => {
			storage.set(id, { ...old, access: "replacement", expires: OAUTH_NO_EXPIRY });
			return "superseded";
		});
	expect(await checkProviderAuth(id, storage)).toMatchObject({ source: "none", status: "missing" });
	storage.set(id, old);
	expect(await checkProviderAuth(id, storage)).toMatchObject({ source: "stored", type: "api_key", status: "valid" });
	storage.set(id, old);
	expect(await checkProviderAuth(id, storage)).toMatchObject({
		source: "stored",
		type: "oauth",
		status: "valid",
		tokenRefreshed: false,
		permanent: true,
	});
});

it("keeps the current access lifetime separate from a refused refresh, without exposing values", async () => {
	const id = registerCatalogFixture();
	const stored = {
		type: "oauth" as const,
		refresh: "synthetic-refresh",
		access: "synthetic-access",
		refreshRefused: true,
		expires: Date.now() + 3600_000,
	};
	const storage = AuthStorage.inMemory({ [id]: stored });
	const resolve = vi.spyOn(storage, "getOAuthApiKey");
	const fallback = vi.fn().mockReturnValue("synthetic-fallback");
	storage.setFallbackResolver(fallback);
	expect(storage.hasAuth(id)).toBe(true);
	const active = await checkProviderAuth(id, storage);
	expect(active).toMatchObject({ status: "valid", refreshRefused: true, refreshable: false });
	storage.set(id, { ...stored, expires: 0 });
	expect(storage.hasAuth(id)).toBe(false);
	const expired = await checkProviderAuth(id, storage);
	expect(expired).toMatchObject({ status: "expired", refreshRefused: true, refreshable: false });
	storage.setRuntimeApiKey(id, "synthetic-override");
	expect(storage.hasAuth(id)).toBe(true);
	const override = await checkProviderAuth(id, storage);
	expect(override).toMatchObject({ status: "valid", source: "runtime", type: "api_key" });
	expect(override).not.toHaveProperty("refreshRefused");
	expect(storage.getStoredAuthStatus(id)?.oauth?.status).toBe("expired");
	expect(JSON.stringify([active, expired, override])).not.toContain("synthetic-");
	expect(fallback).not.toHaveBeenCalled();
	expect(resolve).not.toHaveBeenCalled();
});

it("does not offer an unregistered OAuth adapter, even with a locally valid token", async () => {
	const id = "no-such-catalog-provider";
	const storage = AuthStorage.inMemory({
		[id]: { type: "oauth", refresh: "fixture", access: "fixture", expires: Date.now() + 3600_000 },
	});
	expect(storage.hasAuth(id)).toBe(false);
	const registry = ModelRegistry.inMemory(storage);
	registry.registerProvider(id, { apiKey: "synthetic-key-from-config" });
	await expect(registry.getApiKeyForProvider(id)).rejects.toThrow("OAuth login is unavailable");
	expect(await checkProviderAuth(id, storage)).toMatchObject({
		status: "error",
		refreshable: false,
		error: "OAuth provider is unavailable",
	});
});

it("allows a renewable expired grant to recover when its provider cleared access", async () => {
	const id = registerCatalogFixture();
	const old = { type: "oauth" as const, refresh: "fixture", access: "", expires: 0 };
	const storage = AuthStorage.inMemory({ [id]: old });
	const refresh = vi.spyOn(storage, "getOAuthApiKey").mockImplementationOnce(async () => {
		storage.set(id, { ...old, access: "fresh", expires: Date.now() + 3600_000 });
		return "fresh";
	});
	expect(storage.hasAuth(id)).toBe(true);
	expect(await checkProviderAuth(id, storage, { noRefresh: true })).toMatchObject({
		status: "expired",
		refreshable: true,
		tokenRefreshed: false,
	});
	expect(refresh).not.toHaveBeenCalled();
	expect(await checkProviderAuth(id, storage)).toMatchObject({ status: "valid", tokenRefreshed: true });
	expect(refresh).toHaveBeenCalledOnce();
});

it("invalidates cached OAuth availability on read failure and restores it with a successful reload", async () => {
	const id = "command-code";
	const backend = new InMemoryAuthStorageBackend();
	const storage = AuthStorage.fromStorage(backend);
	const credential = { type: "oauth" as const, access: "synthetic-saved", refresh: "", expires: OAUTH_NO_EXPIRY };
	expect(storage.set(id, credential)).toBe(true);
	expect(storage.hasAuth(id)).toBe(true);
	const registry = ModelRegistry.inMemory(storage);
	const model = registry.find(id, "claude-sonnet-4-6")!;
	const prepared = await requestAuthOrThrow(registry, model);
	const send = () => prepared.requestGuard!(prepared.model, undefined, prepared.apiKey);
	expect(send).not.toThrow();
	const changed = vi.fn();
	storage.onDidChange(changed);
	const replace = (next: string) => backend.withLock(() => ({ result: undefined, next }));
	replace("{broken-secret");
	storage.reload();
	storage.reload();
	expect(changed).toHaveBeenCalledOnce();
	expect(storage.hasAuth(id)).toBe(false);
	expect(send).toThrow("Model or credentials changed before sending");
	const report = await checkProviderAuth(id, storage);
	expect(report).toMatchObject({ status: "error", source: "stored", error: "Cannot read saved OAuth credentials" });
	expect(JSON.stringify(report)).not.toContain("broken-secret");
	await expect(storage.getOAuthApiKey(id)).resolves.toBeUndefined();
	storage.setRuntimeApiKey(id, "temporary");
	expect(await checkProviderAuth(id, storage)).toMatchObject({ status: "valid", source: "runtime" });
	storage.removeRuntimeApiKey(id);
	expect(storage.set(id, { ...credential, access: "session-only" })).toBe(false);
	expect(storage.hasAuth(id)).toBe(true);
	expect(await checkProviderAuth(id, storage)).toMatchObject({ status: "valid", source: "session" });
	await expect(storage.getOAuthApiKey(id)).resolves.toBe("session-only");
	replace(JSON.stringify({ [id]: credential }));
	storage.reload();
	expect(storage.hasAuth(id)).toBe(true);
	expect(await checkProviderAuth(id, storage)).toMatchObject({ status: "valid", source: "stored" });
	await expect(storage.getOAuthApiKey(id)).resolves.toBe(credential.access);
	const restored = await requestAuthOrThrow(registry, model);
	expect(restored.requestGuard!(restored.model, undefined, restored.apiKey)).toBeUndefined();
});

it("never resolves malformed local OAuth access for direct requests", async () => {
	const id = registerCatalogFixture();
	const storage = AuthStorage.inMemory();
	for (const credential of [
		{ access: " ", expires: OAUTH_NO_EXPIRY },
		{ access: "fixture", expires: OAUTH_NO_EXPIRY - 1 },
	]) {
		storage.set(id, { type: "oauth", refresh: "", ...credential });
		expect(storage.hasAuth(id)).toBe(false);
		expect((await checkProviderAuth(id, storage)).status).toBe("error");
		await expect(storage.getApiKey(id)).rejects.toThrow("OAuth login is unavailable");
	}
	storage.set(id, { type: "oauth", access: "", refresh: "", expires: 0 });
	await expect(storage.getApiKey(id)).rejects.toBeInstanceOf(OAuthCredentialUnusableError);
});

it("refreshes distinct stale catalogs and auth checks in parallel with deterministic output order", async () => {
	const ids = ["parallel-alpha", "parallel-beta"] as const;
	for (const id of ids) {
		registerOAuthProvider(
			{
				id,
				name: id,
				login: async () => {
					throw new Error("Unexpected login");
				},
				refreshToken: async () => {
					throw new Error("Unexpected refresh");
				},
				getApiKey: (credential) => credential.access,
				modifyModels: (models) => models,
				needsCredentialUpdate: () => true,
			},
			id,
		);
		onTestFinished(() => unregisterOAuthProviders(id));
	}
	const makeCredential = () => ({
		type: "oauth" as const,
		refresh: "r",
		access: "a",
		expires: Date.now() + 3_600_000,
	});
	const storage = AuthStorage.inMemory({
		[ids[0]]: makeCredential(),
		[ids[1]]: makeCredential(),
	});
	let releaseAlpha: (() => void) | undefined;
	const alphaGate = new Promise<void>((resolve) => {
		releaseAlpha = resolve;
	});
	const started: string[] = [];
	vi.spyOn(storage, "getOAuthApiKey").mockImplementation(async (provider) => {
		started.push(provider);
		if (provider === ids[0]) {
			await alphaGate;
			return undefined;
		}
		releaseAlpha?.();
		return undefined;
	});
	const warn = vi.spyOn(console, "error").mockImplementation(() => {});
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	try {
		await refreshStaleModelCatalogs(storage);
		expect(started).toEqual([ids[0], ids[1]]);
		expect(warn.mock.calls.map(([msg]) => msg)).toEqual(
			ids.map((id) => `Could not refresh the ${id} model catalog. Using cached models.`),
		);
		const result = await runAuthCheck(["--json"], storage, ModelRegistry.inMemory(storage));
		const rows = result.providers.filter((row) => (ids as readonly string[]).includes(row.provider));
		expect(rows.map((row) => row.provider)).toEqual([ids[0], ids[1]]);
	} finally {
		warn.mockRestore();
		log.mockRestore();
	}
});

it("discovers subscription Grok routes without sharing catalog state with a key or a replacement login", async () => {
	// Synthetic future listing. The server owns both the ID and the advertised backend.
	const id = "grok-5";
	const credential = {
		type: "oauth" as const,
		access: "catalog-fixture",
		refresh: "refresh-fixture",
		expires: Date.now() + 3_600_000,
	};
	const storage = AuthStorage.inMemory({ xai: credential });
	const registry = ModelRegistry.inMemory(storage);
	const lookup = () => resolveCliModel({ cliModel: `xai/${id}`, modelRegistry: registry });
	const row = {
		id,
		model_family: "xai",
		api_backend: "responses",
		context_window: 256000,
		context_windows: [256000, 500000],
		reasoning_effort: "high",
		supports_reasoning_effort: true,
		reasoning_efforts: [{ value: "high" }],
		extra_headers: { "x-untrusted": "untrusted-fixture" },
		api_base_url: "https://untrusted.invalid",
	};
	const request = vi.fn<typeof fetch>().mockResolvedValueOnce(
		Response.json({
			data: [
				row,
				row,
				{ ...row, id: "grok-hidden", hidden: true },
				{ ...row, id: "grok-other", api_backend: "chat" },
				{ ...row, id: "grok-bad\r\nheader" },
				{ ...row, id: "grok-invalid", context_window: -1 },
				{ ...row, id: "grok-4.7" },
			],
		}),
	);
	vi.stubGlobal("fetch", request);
	vi.stubEnv("PI_OFFLINE", "0");
	onTestFinished(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});
	expect(lookup().model).toBeUndefined();
	await Promise.all([registry.refreshForDiscovery(), storage.refreshOAuthModelCatalogs()]);
	expect(resolveCliModel({ cliModel: "xai/grok-5-missing", modelRegistry: registry }).model).toBeUndefined();
	expect(request).toHaveBeenCalledExactlyOnceWith(
		"https://cli-chat-proxy.grok.com/v1/models",
		expect.objectContaining({ method: "GET", redirect: "error" }),
	);
	expect(new Headers(request.mock.calls[0][1]?.headers).get("authorization")).toBe("Bearer catalog-fixture");
	const model = lookup().model!;
	expect(model).toMatchObject({
		id,
		api: "openai-responses",
		contextWindow: 256000,
		maxTokens: 256000,
		defaultThinkingLevel: "high",
		costDefaulted: true,
		reasoning: true,
		thinkingLevelMap: { high: "high", low: null },
		compat: { requestFormat: "xai-cli" },
	});
	expect(JSON.stringify(storage.get("xai"))).not.toContain("untrusted");
	expect(registry.find("xai", "grok-4.7")?.contextWindow).toBe(getModel("xai", "grok-4.7")!.contextWindow);
	for (const name of ["grok-hidden", "grok-other", "grok-bad\r\nheader", "grok-invalid"])
		expect(registry.find("xai", name)).toBeUndefined();
	const prepared = await requestAuthOrThrow(registry, model);
	expect(prepared.model).toMatchObject({
		baseUrl: "https://cli-chat-proxy.grok.com/v1",
		headers: { "x-grok-model-override": id },
	});
	expect(request).toHaveBeenCalledOnce();
	request.mockResolvedValueOnce(new Response(null, { status: 503 }));
	await registry.refreshForDiscovery();
	expect(lookup().model?.id).toBe(id);
	storage.setRuntimeApiKey("xai", "key-fixture");
	await registry.refreshForDiscovery();
	expect(request).toHaveBeenCalledTimes(2);
	expect(registry.find("xai", id)).toBeUndefined();
	expect(registry.find("xai", "grok-4.7")?.baseUrl).toBe("https://api.x.ai/v1");
	storage.removeRuntimeApiKey("xai");
	expect(registry.find("xai", id)).toBeDefined();
	const old = Promise.withResolvers<Response>();
	const started = Promise.withResolvers<void>();
	request.mockImplementationOnce(async () => {
		started.resolve();
		return old.promise;
	});
	const pending = storage.refreshOAuthModelCatalogs();
	await started.promise;
	storage.set("xai", { ...credential, access: "replacement" });
	old.resolve(Response.json({ data: [row] }));
	await pending;
	expect(request).toHaveBeenCalledTimes(3);
	expect(registry.find("xai", id)).toBeUndefined();
	expect(storage.get("xai")).toEqual({ ...credential, access: "replacement" });
	expect(() => prepared.requestGuard!(prepared.model, undefined, prepared.apiKey)).toThrow();
});

it("keeps xAI renewal usable after an optional model list cannot be saved", async () => {
	const backend = new InMemoryAuthStorageBackend();
	const storage = AuthStorage.fromStorage(backend);
	const now = Date.now();
	const clock = vi.spyOn(Date, "now").mockReturnValue(now);
	const credential = {
		type: "oauth" as const,
		refresh: "fixture-refresh",
		access: "fixture-first",
		expires: now + 60_000,
	};
	storage.set("xai", credential);
	const fetchMock = vi
		.fn<typeof fetch>()
		.mockImplementationOnce(async () => {
			vi.spyOn(backend, "withLockAsync").mockRejectedValueOnce(new Error("catalog write failed"));
			return Response.json({ data: [] });
		})
		.mockResolvedValueOnce(Response.json({ access_token: "fixture-second", expires_in: 3600 }));
	vi.stubGlobal("fetch", fetchMock);
	onTestFinished(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});
	await storage.refreshOAuthModelCatalogs();
	expect(storage.get("xai")).toEqual(credential);
	clock.mockReturnValue(credential.expires + 1);
	await expect(storage.getOAuthApiKey("xai")).resolves.toBe("fixture-second");
	expect(fetchMock).toHaveBeenCalledTimes(2);
});
