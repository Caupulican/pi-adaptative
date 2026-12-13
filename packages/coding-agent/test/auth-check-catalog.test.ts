import { getModel } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { ANTIGRAVITY_CLIENT_CONFIG } from "../../ai/src/providers/antigravity-client-config.generated.ts";
import { ANTIGRAVITY_CATALOG_VERSION } from "../../ai/src/utils/antigravity.ts";
import { checkProviderAuth, refreshStaleModelCatalogs, runAuthCheck } from "../src/cli/auth-check.ts";
import { AuthStorage, OAuthCredentialUnusableError } from "../src/core/auth-storage.ts";
import { isOAuthCredentialUnusableText } from "../src/core/delegation/worker-credential-health.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { requestAuthOrThrow } from "../src/core/model-registry-contract.ts";
import { workerModelAllocator } from "../src/core/model-router/candidate-pool.ts";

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
	const provider = "catalog-fixture";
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
		"timed-key": oauth(now + 3_600_000),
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
				["timed-key", "valid"],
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
	resolve.mockRejectedValueOnce(new Error("refresh refused"));
	await expect(checkProviderAuth(id, storage)).resolves.toMatchObject({ status: "error", error: "refresh refused" });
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
