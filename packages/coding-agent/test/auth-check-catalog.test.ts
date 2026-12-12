import { getModel } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { ANTIGRAVITY_CLIENT_CONFIG } from "../../ai/src/providers/antigravity-client-config.generated.ts";
import { ANTIGRAVITY_CATALOG_VERSION } from "../../ai/src/utils/antigravity.ts";
import { checkProviderAuth, refreshStaleModelCatalogs } from "../src/cli/auth-check.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { requestAuthOrThrow } from "../src/core/model-registry-contract.ts";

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

it.each(["find", "getAll"] as const)("isolates %s model edits from catalog recomputation", (exposure) => {
	const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
	const model =
		exposure === "find"
			? registry.find("openai", "gpt-4o")
			: registry.getAll().find((candidate) => candidate.provider === "openai" && candidate.id === "gpt-4o");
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

it("refreshes stale catalog metadata on explicit auth check even while the token is valid", async () => {
	const id = "google-antigravity";
	const credential = {
		type: "oauth" as const,
		refresh: "fixture",
		access: "active-fixture",
		expires: Date.now() + 3600000,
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
	resolve.mockImplementationOnce(async () => {
		storage.set(id, {
			...credential,
			catalogVersion: ANTIGRAVITY_CATALOG_VERSION,
			clientVersion: ANTIGRAVITY_CLIENT_CONFIG.version,
		});
		return credential.access;
	});
	expect(await checkProviderAuth(id, storage, {})).toMatchObject({ status: "valid", tokenRefreshed: false });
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
