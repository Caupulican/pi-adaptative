import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { readJsonIfExists } from "./live-acceptance-rpc.mjs";

export const DEFAULT_ACCEPTANCE_MODEL = "ollama/qwen3:1.7b";

export function acceptanceAgentDir() {
	return process.env.PI_CODING_AGENT_DIR || process.env.PI_ADAPTATIVE_CODING_AGENT_DIR || path.join(homedir(), ".pi", "agent");
}

function manifestPathFor(storeDir, model) {
	const [name, tag = "latest"] = model.split(":");
	if (name.startsWith("hf.co/")) return path.join(storeDir, "manifests", ...name.split("/"), tag);
	return path.join(storeDir, "manifests", "registry.ollama.ai", "library", name, tag);
}

export function defaultAcceptanceOllamaStore(model, agentDir = acceptanceAgentDir()) {
	if (process.env.PI_ACCEPT_OLLAMA_MODELS) return process.env.PI_ACCEPT_OLLAMA_MODELS;
	const owned = path.join(agentDir, "models", "ollama");
	if (existsSync(manifestPathFor(owned, model))) return owned;
	return path.join(homedir(), ".ollama", "models");
}

async function freePort() {
	return await new Promise((resolve, reject) => {
		const server = createServer();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			server.close(() => {
				if (address && typeof address === "object") resolve(address.port);
				else reject(new Error("Could not allocate a loopback port"));
			});
		});
	});
}

export async function startLowImpactAcceptanceOllama({ model, storeDir, agentDir = acceptanceAgentDir() }) {
	const selectedStore = storeDir ?? defaultAcceptanceOllamaStore(model, agentDir);
	if (!existsSync(selectedStore)) throw new Error(`Ollama model store does not exist: ${selectedStore}`);
	const { OllamaRuntime } = await import("../../packages/coding-agent/src/core/models/local-runtime.ts");
	const port = await freePort();
	const baseUrl = `http://127.0.0.1:${port}`;
	const runtime = new OllamaRuntime({ agentDir, baseUrl, profileMode: "low-impact" });
	const started = await runtime.startWithModelsStore(selectedStore);
	if (!started.started) {
		runtime.stop();
		throw new Error(`Could not start isolated low-impact Ollama: ${started.reason}`);
	}
	return { runtime, baseUrl, storeDir: selectedStore };
}

/** A listening server is ready for a turn only once its model list contains the requested model. */
export async function waitForOllamaModel(baseUrl, model, { attempts = 20, intervalMs = 500 } = {}) {
	let failure;
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, intervalMs));
		try {
			const response = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(2_000) });
			if (!response.ok) throw new Error(`Ollama model listing at ${baseUrl} returned HTTP ${response.status}`);
			const data = await response.json();
			const names = data.models.map((entry) => entry.name).filter(Boolean);
			if (names.includes(model)) return;
			failure = new Error(`${model} is not present in ${baseUrl}; installed models: ${names.join(", ") || "(none)"}`);
		} catch (error) {
			failure = error;
		}
	}
	throw failure ?? new Error(`No readiness attempts for ${model} at ${baseUrl}`);
}

export function scratchTextModel(id, contextWindow, maxTokens = 2048, name = id) {
	return {
		id,
		name,
		contextWindow,
		maxTokens,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

/** Only replace the Ollama provider in the isolated scratch configuration. */
export function writeSingleOllamaConfig(agentDir, baseUrl, model) {
	return writeScratchAgentConfig(agentDir, (providers) => {
		providers.ollama = {
			baseUrl: `${baseUrl}/v1`,
			api: "openai-completions",
			apiKey: "ollama",
			// Pi requires 8192 to expose read. The runtime's serving context stays independent.
			models: [scratchTextModel(model, 8_192)],
		};
		return { ensureOllamaAuth: true };
	});
}

/** Start from a fresh copy of the owner's models for every scratch run. */
export async function writeScratchAgentConfig(agentDir, configure) {
	const source = path.join(homedir(), ".pi", "agent");
	const modelsConfig = await readJsonIfExists(path.join(source, "models.json"));
	if (configure) modelsConfig.providers ??= {};
	const { ensureOllamaAuth = false, settings = {} } = (await configure?.(modelsConfig.providers)) ?? {};
	await writeFile(path.join(agentDir, "models.json"), JSON.stringify(modelsConfig, null, 2), "utf8");
	const auth = await readJsonIfExists(path.join(source, "auth.json"));
	if (ensureOllamaAuth) auth.ollama ??= { type: "api_key", key: "ollama" };
	await writeFile(path.join(agentDir, "auth.json"), JSON.stringify(auth, null, 2), "utf8");
	await writeFile(path.join(agentDir, "settings.json"), JSON.stringify(settings, null, 2), "utf8");
}
