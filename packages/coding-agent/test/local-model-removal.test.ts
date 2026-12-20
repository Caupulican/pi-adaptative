import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { interfaceText } from "../src/core/language/interface-text.ts";
import { FitnessStore } from "../src/core/models/fitness-store.ts";
import { BONSAI_27B, PrismLlamaCppRuntime } from "../src/core/models/llamacpp-runtime.ts";
import * as registration from "../src/core/models/local-registration.ts";
import {
	handleModelsCommand,
	type LocalModelHost,
	removeLocalModel,
} from "../src/modes/interactive/local-model-commands.ts";

vi.mock(import("../src/core/models/local-registration.ts"), async (importOriginal) => {
	const original = await importOriginal();
	return { ...original, unregisterLocalModel: vi.fn(original.unregisterLocalModel) };
});

it("lists installed generations newest first without treating parameter sizes as versions", async () => {
	const fitness = vi
		.spyOn(FitnessStore, "forAgentDir")
		.mockReturnValue({ getForHost: () => [] } as unknown as FitnessStore);
	try {
		const serverModels = ["qwen3-1.7B", "qwen2.5-72B", "qwen3.8:27b"].map((name) => ({ name, sizeBytes: 1e9 }));
		const showStatus = vi.fn<(message: string) => void>();
		const host = {
			session: {
				getLocalRuntime: () => ({
					detect: async () => ({ serverUp: true, serverModels, ownedStore: { modelCount: 3 } }),
				}),
				getTransformersRuntime: (id: string) => ({ detect: async () => ({ cacheDir: `/cache/${id}` }) }),
			},
			modelRegistry: {
				getAll: () => ["lfm2.5", "lfm3"].map((id) => ({ provider: registration.HF_TRANSFORMERS_PROVIDER, id })),
			},
			showStatus,
			showError: vi.fn(),
		} as unknown as LocalModelHost;
		await handleModelsCommand(host, "list");
		expect(host.showError).not.toHaveBeenCalled();
		const lines = showStatus.mock.calls.flatMap(([line]) => String(line).split("\n"));
		expect(lines.filter((line) => line.includes("qwen"))).toEqual([
			expect.stringContaining("qwen3.8:27b"),
			expect.stringContaining("qwen3-1.7B"),
			expect.stringContaining("qwen2.5-72B"),
		]);
		expect(lines.find((line) => line.includes("lfm"))).toContain("/cache/lfm3");
	} finally {
		fitness.mockRestore();
	}
});

it("removes empty Pi providers while retaining shared llama.cpp settings", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-unregister-"));
	try {
		const file = join(agentDir, "models.json");
		const providers = [
			registration.OLLAMA_PROVIDER,
			registration.HF_TRANSFORMERS_PROVIDER,
			registration.PRISM_LLAMACPP_PROVIDER,
		] as const;
		writeFileSync(
			file,
			JSON.stringify({
				providers: Object.fromEntries(
					providers.map((id) => [id, { baseUrl: "custom", models: [{ id: "sample" }] }]),
				),
			}),
		);
		for (const providerId of providers) {
			expect(registration.unregisterLocalModel({ agentDir, providerId, modelId: "sample" }).ok).toBe(true);
		}
		expect(JSON.parse(readFileSync(file, "utf8")).providers).toEqual({
			"llama-cpp": { baseUrl: "custom", models: [] },
		});
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

it("discloses deleted weights and retains fitness when registration refuses the edit", async () => {
	const unregister = vi
		.mocked(registration.unregisterLocalModel)
		.mockReset()
		.mockReturnValue({ ok: false, reason: "refused", modelsJsonPath: "fixture" });
	const fitness = vi.spyOn(FitnessStore, "forAgentDir").mockImplementation(() => {
		throw new Error("unexpected fitness access");
	});
	try {
		const remove = vi.fn(async () => ({ ok: true }));
		const showStatus = vi.fn();
		const refresh = vi.fn();
		const host = {
			session: {
				getLocalRuntime: () => ({
					detect: async () => ({ serverUp: true }),
					list: async () => [{ name: "sample", sizeBytes: 1 }],
					remove,
				}),
			},
			modelRegistry: { refresh },
			showStatus,
		} as unknown as LocalModelHost;
		await removeLocalModel(host, "sample", false);
		expect(remove).not.toHaveBeenCalled();
		expect(unregister).not.toHaveBeenCalled();
		await removeLocalModel(host, "sample", true);
		expect(remove).toHaveBeenCalledExactlyOnceWith("sample");
		expect(unregister).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ providerId: "ollama", modelId: "sample" }),
		);
		expect(fitness).not.toHaveBeenCalled();
		expect(refresh).not.toHaveBeenCalled();
		expect(showStatus).toHaveBeenLastCalledWith(
			interfaceText().localModels.models.weightsRemovedRegistrationFailed("sample", "refused"),
		);
	} finally {
		unregister.mockRestore();
		fitness.mockRestore();
	}
});

it("only a confirmed Prism uninstall deletes the two repository-scoped downloads", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-prism-removal-"));
	const response = Promise.withResolvers<Response>();
	const runtime = new PrismLlamaCppRuntime({ agentDir, deps: { fetchFn: async () => response.promise } });
	const unregister = vi
		.mocked(registration.unregisterLocalModel)
		.mockReset()
		.mockReturnValue({ ok: false, reason: "refused", modelsJsonPath: "fixture" });
	const showStatus = vi.fn();
	const host = {
		session: { getPrismLlamaCppRuntime: () => runtime },
		showStatus,
		showError: vi.fn(),
	} as unknown as LocalModelHost;
	try {
		const { repo, file, mmprojFile } = BONSAI_27B;
		if (!mmprojFile) throw new Error("Expected projector fixture");
		const dir = join(runtime.modelsDir(), repo);
		mkdirSync(dir, { recursive: true });
		const unrelated = join(runtime.modelsDir(), file);
		const files = [join(dir, file), join(dir, mmprojFile)];
		for (const path of [...files, unrelated]) writeFileSync(path, "fixture");
		const ref = `hf.co/${repo}`;
		await handleModelsCommand(host, `uninstall ${ref}`);
		expect(unregister).not.toHaveBeenCalled();
		await handleModelsCommand(host, `remove ${ref} confirm`);
		expect(files.every((path) => existsSync(path))).toBe(true);
		expect(unregister).toHaveBeenCalledTimes(1);
		rmSync(files[0]);
		const download = runtime.downloadModel({ repo, file });
		await handleModelsCommand(host, `uninstall ${ref} confirm`);
		response.resolve(new Response("late weights"));
		await expect(download).resolves.toMatchObject({ ok: false, error: "download_cancelled" });
		expect(files.some((path) => existsSync(path))).toBe(false);
		expect(existsSync(unrelated)).toBe(true);
		expect(unregister).toHaveBeenCalledTimes(2);
		expect(host.showError).not.toHaveBeenCalled();
	} finally {
		unregister.mockRestore();
		rmSync(agentDir, { recursive: true, force: true });
	}
});
