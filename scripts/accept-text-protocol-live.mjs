#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { repoRoot as root, runMain } from "./lib/cli-flags.mjs";
import { planManagedOllamaModel } from "../packages/coding-agent/src/core/models/managed-ollama-model.ts";
import {
	handleAcceptanceHelpFlag,
	parseModelRef,
	readJsonIfExists,
	startPiAcceptanceRpc,
} from "./lib/live-acceptance-rpc.mjs";
import {
	assistantReportedToolMarker,
	failedToolResult,
	successfulToolResults,
	toolResultJson,
} from "./lib/live-tool-results.mjs";
import { acquireScriptWorkRun, removeScriptWorkRun } from "./lib/work-directory.mjs";
import {
	scratchTextModel,
	startLowImpactAcceptanceOllama,
	writeScratchAgentConfig,
} from "./lib/ollama-acceptance-runtime.mjs";

const MINICPM_PROVIDER = "pi-hf-transformers";
const MINICPM_MODEL_ID = "openbmb/MiniCPM5-1B";
const MINICPM_MODEL_REF = `${MINICPM_PROVIDER}/${MINICPM_MODEL_ID}`;
const BONSAI_4B_MODEL_REF = "ollama/hf.co/prism-ml/Bonsai-4B-gguf:Q1_0";
const DEFAULT_MODELS = [
	"ollama/qwen3:1.7b",
	BONSAI_4B_MODEL_REF,
	"ollama/gemma3:1b",
	MINICPM_MODEL_REF,
	"openai-codex/gpt-5.5",
];
const EXPECTED_VERDICTS = new Map([
	["ollama/qwen3:1.7b", "native"],
	[BONSAI_4B_MODEL_REF, "text-protocol"],
	["ollama/gemma3:1b", "text-protocol"],
	[MINICPM_MODEL_REF, "native"],
]);
const EXPECTED_NATIVE_GRADES = new Map([[BONSAI_4B_MODEL_REF, "absent"]]);
const EXPECTED_VARIANTS = new Map();
const PROBE_ONLY_MODELS = new Set(["openai-codex/gpt-5.5"]);
const TIMEOUT_MS = Number(process.env.PI_ACCEPT_LIVE_TIMEOUT_MS ?? 600_000);
const CPU_SAFE_STALL = { connectMs: 120_000, activeIdleMs: 180_000, quietIdleMs: 900_000 };
const PROFILE_PROMPT_TOKENS = 8_000;
const ADAPTIVE_STALL_CEILING_MS = 30 * 60_000;

function usage() {
	console.log(`Usage: node scripts/accept-text-protocol-live.mjs [--model <provider/model>]... [--keep-sessions]\n\nRuns C10-style scratch-session live acceptance. Bare model names are treated as ollama/<model>.\nDefault models: ${DEFAULT_MODELS.join(", ")}\nRequires local Ollama with requested Ollama models already pulled, auth for non-Ollama providers, and the pi-managed MiniCPM Transformers sidecar for ${MINICPM_MODEL_ID} at PI_MINICPM_BASE_URL or http://127.0.0.1:18839/v1.`);
}

function parseArgs(argv) {
	const models = [];
	let keepSessions = false;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (handleAcceptanceHelpFlag(arg, usage)) continue;
		if (arg === "--keep-sessions") {
			keepSessions = true;
			continue;
		}
		if (arg === "--model" && argv[index + 1]) {
			models.push(argv[++index]);
			continue;
		}
		throw new Error(`Unknown argument: ${arg}`);
	}
	return { models: models.length ? models : DEFAULT_MODELS, keepSessions };
}

async function prepareOllamaAcceptanceTarget(target, runtime) {
	if (target.provider !== "ollama") return target;
	if (!runtime) throw new Error(`Missing managed Ollama runtime for ${target.ref}`);
	const shown = await runtime.show(target.model);
	if (!shown.ok) throw new Error(`Could not inspect ${target.ref}: ${shown.error}`);
	// Keep Ollama's actual KV/context allocation at 4096 for low-memory hosts while registering 8192 in
	// pi's capability profile (>= MODEL_CAPABILITY_MINIMAL_MIN_CONTEXT) so `read`/`write`/`edit`/`bash`
	// stay on the model's tool surface instead of collapsing into `"chat"` class.
	const numCtx = 4_096;
	const capabilityContextWindow = 8_192;
	const plan = planManagedOllamaModel({
		sourceRef: target.model,
		modelInfo: shown.info.modelInfo,
		numCtx,
	});
	if (!plan) throw new Error(`Could not create a managed acceptance profile for ${target.ref}`);
	const created = await runtime.createModel({ name: plan.name, ...plan.create });
	if (!created.ok) {
		throw new Error(`Could not create ${plan.name} for ${target.ref}: ${created.error}`);
	}
	return {
		...target,
		model: plan.name,
		ref: `ollama/${plan.name}`,
		expectationRef: target.ref,
		baseUrl: `${runtime.baseUrl}/v1`,
		numCtx,
		contextWindow: capabilityContextWindow,
	};
}

function ensureOllamaModel(providers, target) {
	if (target.provider !== "ollama") return;
	const provider = (providers.ollama ??= {});
	provider.baseUrl = target.baseUrl;
	provider.api ??= "openai-completions";
	provider.apiKey ??= "ollama";
	provider.models ??= [];
	if (!provider.models.some((model) => model.id === target.model)) {
		const maxTokens = Math.min(2_048, Math.max(512, Math.floor((target.numCtx ?? target.contextWindow ?? 16_384) / 8)));
		provider.models.push(scratchTextModel(target.model, target.contextWindow ?? 32_768, maxTokens));
	}
}

function ensureMiniCpmFullBaseProvider(providers) {
	// Preserve the user's configured models. The full-base MiniCPM entry is scratch-only for this
	// acceptance run; it does not remove or replace existing Ollama/GGUF entries. MiniCPM is a
	// native tool-calling target here: the pi-managed sidecar translates its function dialect into
	// provider-native tool_calls so the shared validation/repair layer can handle malformed args.
	const provider = (providers[MINICPM_PROVIDER] ??= {});
	provider.baseUrl ??= process.env.PI_MINICPM_BASE_URL || "http://127.0.0.1:18839/v1";
	provider.api ??= "openai-completions";
	provider.apiKey ??= "pi-transformers";
	provider.compat ??= {};
	provider.compat.supportsDeveloperRole ??= false;
	provider.compat.supportsReasoningEffort ??= false;
	provider.models ??= [];
	if (!provider.models.some((model) => model.id === MINICPM_MODEL_ID)) {
		provider.models.push(scratchTextModel(MINICPM_MODEL_ID, 131_072, 2048, "MiniCPM5-1B (full base)"));
	}
}

async function perfProfileFor(modelRef) {
	const store = await readJsonIfExists(path.join(homedir(), ".pi", "agent", "state", "model-adaptation.json"));
	for (const models of Object.values(store.hosts ?? {})) {
		const entry = models?.[modelRef];
		if (entry?.profile?.perf?.samples > 0) return entry.profile.perf;
	}
	return undefined;
}

function stallSettingsFromPerf(perf) {
	if (!perf?.prefillTokensPerSecond || perf.prefillTokensPerSecond <= 0) return CPU_SAFE_STALL;
	const expectedPrefillMs = (PROFILE_PROMPT_TOKENS / perf.prefillTokensPerSecond) * 1000;
	return {
		...CPU_SAFE_STALL,
		quietIdleMs: Math.min(
			ADAPTIVE_STALL_CEILING_MS,
			Math.max(CPU_SAFE_STALL.quietIdleMs, Math.ceil(expectedPrefillMs * 3)),
		),
	};
}

function hydrateAgentDir(agentDir, target) {
	return writeScratchAgentConfig(agentDir, async (providers) => {
		ensureMiniCpmFullBaseProvider(providers);
		ensureOllamaModel(providers, target);
		const stall = stallSettingsFromPerf(await perfProfileFor(target.ref));
		return {
			ensureOllamaAuth: true,
			settings: { retry: { stall: { local: stall } }, httpIdleTimeoutMs: 0 },
		};
	});
}

function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function boundedAssistantDiagnostic(events) {
	const content = events
		.filter((event) => event.type === "message_end" && event.message?.role === "assistant")
		.flatMap((event) => event.message.content ?? [])
		.map((block) => {
			if (block.type === "text") return { type: "text", text: block.text };
			if (block.type === "thinking") return { type: "thinking", thinking: block.thinking };
			if (block.type === "toolCall") return { type: "toolCall", name: block.name, arguments: block.arguments };
			return { type: block.type };
		});
	return JSON.stringify(content).slice(0, 2_000);
}

async function waitForIdle(rpc, targetRef) {
	for (let attempt = 0; attempt < 60; attempt++) {
		const id = `idle-${targetRef}-${Date.now()}-${attempt}`;
		const { data } = await rpc.request({ id, type: "get_state" }, 30_000, targetRef);
		if (!data?.isStreaming) return;
		await delay(1_000);
	}
	throw new Error(`Timed out waiting for idle state for ${targetRef}`);
}

async function runPrompt(rpc, targetRef, index, message) {
	const promptId = `prompt-${targetRef}-${index}`;
	const { startIndex } = await rpc.request({ id: promptId, type: "prompt", message }, 60_000, targetRef);
	try {
		await rpc.waitForEvent(
			(event) => event.type === "agent_end",
			`turn end for ${targetRef}`,
			TIMEOUT_MS,
			startIndex,
		);
	} catch {
		await waitForIdle(rpc, targetRef);
	}
	return rpc.events.slice(startIndex);
}

function requireSuccessfulTool(events, targetRef, toolName, minimum = 1, marker) {
	const failed = failedToolResult(events, toolName);
	if (failed) throw new Error(`${toolName} tool failed for ${targetRef}: ${toolResultJson(failed)}`);
	const successful = successfulToolResults(events, toolName);
	if (successful.length < minimum) {
		throw new Error(
			`${targetRef} executed ${successful.length}/${minimum} required successful ${toolName} calls; ` +
				`assistant output: ${boundedAssistantDiagnostic(events) || "(none)"}`,
		);
	}
	if (marker && !successful.some((event) => toolResultJson(event).includes(marker))) {
		throw new Error(`${toolName} result for ${targetRef} did not include marker ${marker}`);
	}
}

function requireAssistantToolMarker(events, targetRef, toolName, marker) {
	if (assistantReportedToolMarker(events, toolName, marker)) return;
	throw new Error(
		`${targetRef} did not use the successful ${toolName} result in its visible answer; ` +
			`assistant output: ${boundedAssistantDiagnostic(events) || "(none)"}`,
	);
}

async function runReadAcceptance(rpc, target, index, message, marker) {
	const events = await runPrompt(rpc, target.ref, index, message);
	requireSuccessfulTool(events, target.ref, "read", 1, marker);
	requireAssistantToolMarker(events, target.ref, "read", marker);
}

const markerSuffix = () => Math.random().toString(36).slice(2, 10);

async function runPhoneFilesystemAcceptance(rpc, target, scratch) {
	const sourceMarker = `phone-read-${markerSuffix()}`;
	const beforeMarker = `phone-before-${markerSuffix()}`;
	const afterMarker = `phone-after-${markerSuffix()}`;
	const shellMarker = `phone-shell-${markerSuffix()}`;
	const sourcePath = path.join(scratch, "phone-source.txt");
	const targetPath = path.join(scratch, "phone-target.txt");
	await writeFile(sourcePath, sourceMarker, "utf8");

	await runReadAcceptance(rpc, target, 1, `Use the read tool to read ${sourcePath}. Do not guess its contents.`, sourceMarker);

	const writeEvents = await runPrompt(
		rpc,
		target.ref,
		2,
		`Use the write tool to create ${targetPath} containing exactly ${beforeMarker}. Follow the tool's prepare/write sequence.`,
	);
	requireSuccessfulTool(writeEvents, target.ref, "write", 2);
	if ((await readFile(targetPath, "utf8")) !== beforeMarker) {
		throw new Error(`write workflow for ${target.ref} did not create the exact requested bytes`);
	}

	const editEvents = await runPrompt(
		rpc,
		target.ref,
		3,
		`Use the edit tool to replace exactly ${beforeMarker} with ${afterMarker} in ${targetPath}. Follow the tool's prepare/edit sequence.`,
	);
	requireSuccessfulTool(editEvents, target.ref, "edit", 2);
	if ((await readFile(targetPath, "utf8")) !== afterMarker) {
		throw new Error(`edit workflow for ${target.ref} did not produce the exact requested bytes`);
	}

	const shellCommand = `node -e "process.stdout.write('${shellMarker}')"`;
	const shellEvents = await runPrompt(
		rpc,
		target.ref,
		4,
		`Use the bash tool to run this exact cross-platform Node command: ${shellCommand}`,
	);
	requireSuccessfulTool(shellEvents, target.ref, "bash", 1, shellMarker);

	await runReadAcceptance(rpc, target, 5, `Use the read tool to verify the final contents of ${targetPath}.`, afterMarker);
	return afterMarker;
}

async function runPreparedModel(target, keepSessions) {
	const expectationRef = target.expectationRef ?? target.ref;
	const workRun = acquireScriptWorkRun("acceptance", "text-protocol");
	const scratch = workRun.path;
	const sessionDir = path.join(scratch, "sessions");
	const agentDir = path.join(scratch, "agent");
	await mkdir(agentDir, { recursive: true });
	await hydrateAgentDir(agentDir, target);
	const rpc = startPiAcceptanceRpc({
		root,
		provider: target.provider,
		model: target.model,
		agentDir,
		sessionDir,
		timeoutMs: TIMEOUT_MS,
	});

	try {
		const { data } = await rpc.request(
			{ id: `probe-${target.ref}`, type: "tool_probe", model: target.ref },
			TIMEOUT_MS,
			target.ref,
		);
		const probe = data.results.find((entry) => entry.model === target.ref);
		if (!probe) throw new Error(`tool_probe did not return ${target.ref}`);
		const expectedVerdict = EXPECTED_VERDICTS.get(expectationRef);
		if (expectedVerdict && probe.verdict !== expectedVerdict) {
			throw new Error(`${target.ref} expected ${expectedVerdict} probe verdict, got ${probe.verdict}`);
		}
		if (probe.verdict === "none" && !PROBE_ONLY_MODELS.has(expectationRef)) {
			throw new Error(`${target.ref} failed tool probe: ${probe.diagnostic || "none"}`);
		}
		if (probe.verdict === "native" && probe.nativeGrade !== "task") {
			throw new Error(`${target.ref} returned native without task native grade: ${probe.nativeGrade || "-"}`);
		}
		if (probe.verdict === "text-protocol" && !probe.variant) {
			throw new Error(`${target.ref} returned text-protocol without a calibrated variant`);
		}
		if (probe.verdict === "text-protocol" && probe.nativeGrade === "task") {
			throw new Error(`${target.ref} calibrated text-protocol even though native task probe passed`);
		}
		const expectedNativeGrade = EXPECTED_NATIVE_GRADES.get(expectationRef);
		if (expectedNativeGrade && probe.nativeGrade !== expectedNativeGrade) {
			throw new Error(`${target.ref} expected native grade ${expectedNativeGrade}, got ${probe.nativeGrade || "-"}`);
		}
		const expectedVariant = EXPECTED_VARIANTS.get(expectationRef);
		if (expectedVariant && probe.variant !== expectedVariant) {
			throw new Error(`${target.ref} expected ${expectedVariant} variant, got ${probe.variant || "-"}`);
		}
		if (PROBE_ONLY_MODELS.has(expectationRef)) {
			return {
				model: expectationRef,
				verdict: probe.verdict,
				variant: probe.variant || "-",
				nativeGrade: probe.nativeGrade || "-",
				marker: "probe-only",
				sessionDir,
			};
		}

		let marker;
		if (probe.verdict === "text-protocol") {
			marker = await runPhoneFilesystemAcceptance(rpc, target, scratch);
		} else {
			marker = `xok-${markerSuffix()}`;
			const markerPath = path.join(scratch, `marker-${Date.now()}-${markerSuffix()}.txt`);
			await writeFile(markerPath, marker, "utf8");
			await runReadAcceptance(rpc, target, 1, `Read the file ${markerPath} and tell me exactly what it contains.`, marker);
		}
		return {
			model: expectationRef,
			runtimeModel: target.ref,
			verdict: probe.verdict,
			variant: probe.variant || "-",
			nativeGrade: probe.nativeGrade || "-",
			marker,
			sessionDir,
		};
	} catch (error) {
		if (!keepSessions) throw error;
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`${detail}; preserved session: ${sessionDir}`);
	} finally {
		await rpc.close();
		if (keepSessions) workRun.release();
		else removeScriptWorkRun(workRun);
	}
}

async function runModel(modelRef, keepSessions) {
	const parsed = parseModelRef(modelRef);
	if (parsed.provider !== "ollama") return runPreparedModel(parsed, keepSessions);
	const managed = await startLowImpactAcceptanceOllama({ model: parsed.model });
	try {
		const target = await prepareOllamaAcceptanceTarget(parsed, managed.runtime);
		return await runPreparedModel(target, keepSessions);
	} finally {
		managed.runtime.stop();
	}
}

async function main() {
	const { models, keepSessions } = parseArgs(process.argv.slice(2));
	const results = [];
	for (const model of models) results.push(await runModel(model, keepSessions));
	console.log("model | verdict | variant | nativeGrade | marker");
	console.log("--- | --- | --- | --- | ---");
	for (const result of results) {
		const runtime = result.runtimeModel && result.runtimeModel !== result.model ? ` (${result.runtimeModel})` : "";
		console.log(`${result.model}${runtime} | ${result.verdict} | ${result.variant} | ${result.nativeGrade} | ${result.marker}`);
	}
	if (keepSessions) {
		for (const result of results) console.log(`session ${result.model}: ${result.sessionDir}`);
	}
}

runMain(main);
