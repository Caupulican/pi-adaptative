#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { repoRoot as root, runMain } from "./lib/cli-flags.mjs";
import { parseSingleModelFlag, prepareAcceptanceDirs, runPiAcceptanceTurn } from "./lib/live-acceptance-rpc.mjs";
import { acquireScriptWorkRun, removeScriptWorkRun } from "./lib/work-directory.mjs";
import {
	DEFAULT_ACCEPTANCE_MODEL,
	waitForOllamaModel,
	defaultAcceptanceOllamaStore,
	startLowImpactAcceptanceOllama,
	writeSingleOllamaConfig,
} from "./lib/ollama-acceptance-runtime.mjs";

const TIMEOUT_MS = Number(process.env.PI_ACCEPT_COLD_TIMEOUT_MS ?? 900_000);

function usage() {
	console.log(`Usage: node scripts/accept-local-cold-start-live.mjs [--model <ollama/model>] [--store <ollama-models-dir>] [--keep-session]\n\nStarts a fresh isolated low-impact Ollama serve on a random loopback port, unloads the requested model, then runs one real read-tool turn through pi RPC. The turn fails if a stream stall appears.\n\nDefault model: ${DEFAULT_ACCEPTANCE_MODEL}\nDefault store: PI_ACCEPT_OLLAMA_MODELS, else the pi-owned store when it contains the model, else ~/.ollama/models`);
}

function parseArgs(argv) {
	let explicitStoreDir;
	let keepSession = false;
	const modelRef = parseSingleModelFlag(argv, usage, DEFAULT_ACCEPTANCE_MODEL, (arg, index, args) => {
		if (arg === "--store" && args[index + 1]) {
			explicitStoreDir = args[++index];
			return index;
		}
		if (arg === "--keep-session") {
			keepSession = true;
			return index;
		}
		return undefined;
	});
	if (!modelRef.startsWith("ollama/")) throw new Error("Cold-start acceptance currently requires an ollama/<model> ref");
	const model = modelRef.slice("ollama/".length);
	return { modelRef, model, storeDir: explicitStoreDir ?? defaultAcceptanceOllamaStore(model), keepSession };
}

async function unloadModel(baseUrl, model) {
	await fetch(`${baseUrl}/api/generate`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ model, prompt: "", stream: false, keep_alive: 0, options: { num_predict: 0 } }),
		signal: AbortSignal.timeout(60_000),
	}).catch(() => undefined);
}

function eventText(event) {
	return JSON.stringify(event);
}

function isToolReadSuccess(event, marker) {
	if (event.type === "tool_execution_end" && event.toolName === "read" && !event.isError) {
		return eventText(event).includes(marker);
	}
	if (event.type === "message_end" && event.message?.role === "toolResult" && event.message.toolName === "read") {
		return !event.message.isError && eventText(event).includes(marker);
	}
	return false;
}

async function runPiTurn({ agentDir, sessionDir, model, markerPath, marker }) {
	const events = await runPiAcceptanceTurn(
		{ root, provider: "ollama", model, agentDir, sessionDir, timeoutMs: TIMEOUT_MS },
		{
			id: "cold-turn",
			message: `Read the file ${markerPath} and tell me exactly what it contains.`,
			description: "cold tool turn",
			earlyEnd: (event) => isToolReadSuccess(event, marker),
		},
	);
	if (events.some((event) => eventText(event).includes("stream stalled"))) throw new Error("Cold-start turn hit a stream stall");
	if (!events.some((event) => isToolReadSuccess(event, marker))) {
		throw new Error("Cold-start turn completed without a successful read tool result");
	}
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const managed = await startLowImpactAcceptanceOllama({
		model: args.model,
		storeDir: args.storeDir,
	});
	const baseUrl = managed.baseUrl;
	const workRun = acquireScriptWorkRun("acceptance", "local-cold-start");
	const scratch = workRun.path;
	const markerPath = path.join(scratch, "marker.txt");
	const marker = `cold-ok-${Math.random().toString(36).slice(2, 10)}`;
	try {
		const { agentDir, sessionDir } = await prepareAcceptanceDirs(scratch);
		await waitForOllamaModel(baseUrl, args.model, { attempts: 120, intervalMs: 1_000 });
		await unloadModel(baseUrl, args.model);
		await writeSingleOllamaConfig(agentDir, baseUrl, args.model);
		await writeFile(markerPath, marker, "utf8");
		await runPiTurn({ agentDir, sessionDir, model: args.model, markerPath, marker });
		console.log(`cold-start ok | ${args.modelRef} | store ${args.storeDir} | session ${args.keepSession ? sessionDir : "removed"}`);
	} finally {
		await unloadModel(baseUrl, args.model);
		managed.runtime.stop();
		if (args.keepSession) workRun.release();
		else removeScriptWorkRun(workRun);
	}
}

runMain(main);
