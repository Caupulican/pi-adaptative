/** `/models` local-model lifecycle and `/fitness` probe/role-assignment flows extracted from interactive-mode. `/models` is a USER-invoked local-model manager (list/add/remove/stop, never a model-invokable tool); the fitness helpers probe a model on the current host and land a shaped role. The server/selector flows share a `LocalModelHost` seam, while `runFitnessAndAssign`/`assignFitnessRole` take narrow host shapes matching their prototype-driven behaviour tests (fitness-probe-gate, fitness-role-assignment), which keep exercising interactive-mode's thin wrappers unchanged. */

import { existsSync, rmSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { getSupportedThinkingLevels } from "@caupulican/pi-ai";
import type { Api, Model } from "@caupulican/pi-ai/types";
import type { Component, Container, TUI } from "@caupulican/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import { interfaceText } from "../../core/language/interface-text.ts";
import { evaluateSurfaceFitness } from "../../core/model-router/fitness-gate.ts";
import { DEFAULT_MODEL_SUGGESTIONS, type ModelSuggestion } from "../../core/models/default-model-suggestions.ts";
import type { FitnessRole } from "../../core/models/fitness-role.ts";
import { FitnessStore } from "../../core/models/fitness-store.ts";
import { toolExecutionFailure } from "../../core/models/fitness-tool-gate.ts";
import type { PrismModelDescriptor } from "../../core/models/llamacpp-runtime.ts";
import {
	HF_TRANSFORMERS_PROVIDER,
	type LocalProviderId,
	OLLAMA_PROVIDER,
	PRISM_LLAMACPP_PROVIDER,
	registerPrismLlamaCppModel,
	registerTransformersModel,
	unregisterLocalModel,
} from "../../core/models/local-registration.ts";
import { formatModelRef } from "../../core/models/model-identity.ts";
import { matchesInstalledLocalModel, normalizeModelSource } from "../../core/models/model-ref.ts";
import type { ModelRegistry } from "../../core/models/model-registry.ts";
import { resolveCliModel } from "../../core/models/model-resolver.ts";
import { NEEDLE_SMOKE_TOOLS, NeedleRuntime } from "../../core/models/needle-runtime.ts";
import { installOllamaModel } from "../../core/models/ollama-model-installation.ts";
import {
	derivePrismLlamaCppNumCtx,
	ensurePrismModelFilesThenServe,
	isPiManagedPrismLlamaCppModel,
	PRISM_LLAMACPP_DESCRIPTORS,
	PRISM_LLAMACPP_SERVE_PORT,
	prismModelFiles,
} from "../../core/models/prism-llamacpp-lifecycle.ts";
import { tryFileSizeBytes } from "../../core/models/runtime-process.ts";
import { isProbeAllFailed } from "../../core/research/model-fitness.ts";
import type {
	ContextCurationSettings,
	ModelFavorite,
	ModelRouterSettings,
	ResolvedModelRouterSettings,
	ScoutSettings,
	SettingsScope,
} from "../../core/settings/settings-schema.ts";
import { getAgentDir } from "../../core/storage/runtime-config.ts";
import type { ToolProbeResult } from "../../core/tool-protocol-controller.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { ThinkingLevel } from "../../kernel/index.ts";
import { modelsForDisplay } from "../../presentation/model-catalog.ts";
import { plainLabel } from "../../presentation/plain-text.ts";
import { FitnessRoleSelectorComponent } from "./components/fitness-role-selector.ts";
import { presentInspectionReport } from "./components/inspection-overlay.ts";
import {
	MODEL_ROUTER_THINKING_INHERIT_VALUE,
	ModelRouterThinkingSelectorComponent,
} from "./components/model-router-thinking-selector.ts";
import { ModelSelectorComponent } from "./components/model-selector.ts";
import { ModelSuggestionSelectorComponent } from "./components/model-suggestion-selector.ts";
import { formatOllamaStore, probeReport, removalDisclosure, reportRefusedRegistration } from "./local-model-notices.ts";
import { presentModelFitnessOutcome } from "./model-fitness-presentation.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface LocalModelCommandsSettingsSource {
	getContextCurationSettings(): { enabled: boolean; model?: string; maxJobsPerTurn: number };
	getModelFavorites(): ModelFavorite[];
	getModelRouterSettings(): ResolvedModelRouterSettings;
	setContextCurationSettings(settings: ContextCurationSettings, scope?: SettingsScope): void;
	setLocalRuntimeEnabled(
		runtime: "ollama" | "llamacpp" | "transformers",
		enabled: boolean,
		scope?: SettingsScope,
	): void;
	setModelRouterSettings(settings: ModelRouterSettings, scope?: SettingsScope): void;
	setScoutSettings(settings: ScoutSettings, scope?: SettingsScope): void;
	toggleModelFavorite(provider: string, modelId: string): void;
}

/** The model registry members this module uses, declared by the module itself; the composition root passes the ModelRegistry. */
export interface LocalModelCommandsModelSource {
	find(provider: string, modelId: string): Model<Api> | undefined;
	getAll(): Model<Api>[];
	getAvailable(): Model<Api>[];
	hasConfiguredAuth(model: Model<Api>): boolean;
	refresh(): void;
}

type SelectorFactory = (done: () => void) => { component: Component; focus: Component };

const MODEL_ROUTER_THINKING_FALLBACK_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
];

type ModelRouterThinkingField = "cheapThinking" | "mediumThinking" | "expensiveThinking" | "executorThinking";

/** Narrow seam for persisting a probed model's role — matches the fitness-role test. */
export interface AssignRoleHost {
	readonly settingsManager: LocalModelCommandsSettingsSource;
	showStatus(message: string): void;
}

/** Seam for the fitness probe + role-selector flow — matches the fitness-probe-gate test. */
export interface RunFitnessHost {
	readonly session: Pick<AgentSession, "probeToolCalling" | "runModelFitness"> &
		Partial<Pick<AgentSession, "isStreaming" | "isCompacting" | "isRetrying" | "getForegroundActivity">>;
	readonly modelRegistry?: LocalModelCommandsModelSource;
	readonly settingsManager: LocalModelCommandsSettingsSource;
	readonly chatContainer: Container;
	readonly ui: TUI;
	showStatus(message: string): void;
	showError(message: string): void;
	showSelector(create: SelectorFactory): void;
}

/** Full seam for the `/models` server/selector flows. */
export interface LocalModelHost {
	readonly session: AgentSession;
	readonly modelRegistry: ModelRegistry;
	readonly settingsManager: LocalModelCommandsSettingsSource;
	readonly ui: TUI;
	readonly chatContainer: Container;
	showStatus(message: string): void;
	showError(message: string): void;
	showSelector(create: SelectorFactory): void;
}

function getNeedleRuntime(): NeedleRuntime {
	return new NeedleRuntime({ agentDir: getAgentDir() });
}

/** /models — USER-invoked local model lifecycle (list/add/remove/stop); removal requires explicit confirm. */
export async function handleModelsCommand(host: LocalModelHost, argsText: string): Promise<void> {
	const words = interfaceText().localModels.models;
	const [action = "list", ...rest] = argsText.split(/\s+/).filter(Boolean);
	try {
		if (action === "suggest" || action === "suggestions") return showModelSuggestionSelector(host);
		if (action === "stop") {
			const stopped = host.session.getLocalRuntime().stop();
			let stoppedTransformers = 0;
			for (const model of host.modelRegistry.getAll())
				if (
					model.provider === HF_TRANSFORMERS_PROVIDER &&
					host.session.getTransformersRuntime(model.id, model.baseUrl).stop().stopped
				)
					stoppedTransformers++;
			// Only touch the prism runtime when a pi-managed prism model is registered (never user's own llama-cpp entry).
			const stoppedPrism =
				host.modelRegistry.getAll().some(isPiManagedPrismLlamaCppModel) &&
				host.session.getPrismLlamaCppRuntime().stop().stopped;
			return host.showStatus(
				stopped.stopped || stoppedTransformers > 0 || stoppedPrism
					? words.stopStopped(stoppedTransformers, stoppedPrism)
					: words.stopNone,
			);
		}
		if (action === "import") {
			const imp = host.session.getLocalRuntime().importUserModels();
			return host.showStatus(
				words.imported({
					sourceDir: imp.sourceDir,
					targetDir: imp.targetDir,
					manifests: imp.manifestsImported,
					hardlinked: imp.blobsHardlinked,
					copied: imp.blobsCopied,
					skipped: imp.blobsSkipped + imp.manifestsSkipped,
				}),
			);
		}
		if (action === "needle") {
			if (rest.length === 0) {
				host.showStatus(words.needleUsage);
				host.showStatus(words.needleToolsHint);
				return;
			}
			return await runNeedleQuery(host, rest);
		}
		if (action === "add") {
			const rawRef = rest.join(" ");
			if (!rawRef) {
				host.showStatus(words.addUsage);
				host.showStatus(words.addSuggestHint);
				return;
			}
			return await addModel(host, rawRef);
		}
		if (action === "remove" || action === "unregister" || action === "uninstall" || action === "purge") {
			const [ref, confirm] = rest;
			if (!ref) return host.showStatus(words.removalUsage(action));
			const confirmed = confirm === "confirm";
			const source = normalizeModelSource(ref);
			if (source.type === "transformers" || source.type === "prism-llamacpp")
				return removeManagedModel(
					host,
					source.modelId,
					source.type,
					action === "uninstall" || action === "purge",
					confirmed,
				);
			return source.type === "needle"
				? await removeNeedleModel(host, confirmed)
				: await removeLocalModel(host, ref, confirmed);
		}
		if (action === "uninstall-runtime") {
			if (!rest[0]) return host.showStatus(words.uninstallRuntimeUsage);
			return await uninstallRuntime(host, rest[0], rest[1] === "confirm");
		}
		if (action === "enable" || action === "disable") {
			const runtime = rest[0];
			if (runtime !== "ollama" && runtime !== "llamacpp" && runtime !== "transformers")
				return host.showStatus(words.enableUsage(action));
			host.settingsManager.setLocalRuntimeEnabled(runtime, action === "enable");
			return host.showStatus(words.runtimeEnabled(runtime, action === "enable"));
		}
		await listLocalModels(host);
	} catch (error) {
		host.showError(error instanceof Error ? error.message : String(error));
	}
}

async function ensureLocalServer(host: LocalModelHost): Promise<boolean> {
	const words = interfaceText().localModels.models;
	const runtime = host.session.getLocalRuntime();
	const status = await runtime.detect();
	if (status.serverUp) {
		if (status.managedByPi && status.activeStore?.kind === "pi-owned") return true;
		host.showStatus(words.serverAlreadyRunning(status.serverUrl));
		return false;
	}
	if (!status.binaryPath) {
		for (const line of runtime.installGuide()) host.showStatus(line);
		return false;
	}
	host.showStatus(words.startingServer(String(status.binarySource), String(status.ownedModelsDir)));
	const started = await runtime.start();
	if (!started.started) {
		harnessLog.debug("ui", "the local server did not start", { reason: started.reason });
		host.showStatus(words.startFailed(plainLabel(String(started.reason))));
		return false;
	}
	return true;
}

async function listLocalModels(host: LocalModelHost): Promise<void> {
	const words = interfaceText().localModels.models;
	const runtime = host.session.getLocalRuntime();
	const status = await runtime.detect();
	if (status.serverModelsError) throw new Error(status.serverModelsError);
	const models = modelsForDisplay(status.serverModels, (model) => model.name);
	const ollamaLines = status.serverUp
		? [
				words.listHeader(
					formatOllamaStore(status.activeStore),
					status.ownedModelsDir,
					status.ownedStore.modelCount,
				),
				...(models.length === 0 ? [words.listNone] : []),
			]
		: [
				words.listHeaderDown,
				...(status.binaryPath
					? [words.listServerDown(String(status.binarySource))]
					: runtime.installGuide().map((line) => `  ${line}`)),
			];
	const fitness = FitnessStore.forAgentDir(getAgentDir()).getForHost();
	const probeFor = (model: Pick<Model<Api>, "provider" | "id">) => {
		const ref = formatModelRef(model);
		const report = fitness.find((entry) => entry.model === ref);
		return report ? words.probed(probeReport(report)) : words.unprobed(ref);
	};
	const transformersModels = host.modelRegistry
		.getAll()
		.filter((model) => model.provider === HF_TRANSFORMERS_PROVIDER);
	const transformersLines = await Promise.all(
		modelsForDisplay(transformersModels, (model) => model.id).map(async (model) => {
			const runtime = host.session.getTransformersRuntime(model.id, model.baseUrl);
			const runtimeStatus = await runtime.detect();
			const readiness = runtimeStatus.serverUp
				? words.readinessRunning
				: runtimeStatus.runtimeInstalled
					? words.readinessInstalled
					: words.readinessMissing;
			return words.transformersRow(model.id, readiness, runtimeStatus.cacheDir, probeFor(model));
		}),
	);
	const lines = [
		...ollamaLines,
		...models.map((model) => {
			const gb = (model.sizeBytes / 1e9).toFixed(2);
			return words.ollamaRow(model.name, gb, probeFor({ provider: OLLAMA_PROVIDER, id: model.name }));
		}),
		...(transformersLines.length > 0 ? [words.transformersHeader, ...transformersLines] : []),
		words.listCommands,
	];
	presentInspectionReport(host.session, host.ui, "/models", lines.join("\n"), (body) => host.showStatus(body));
}

async function addLocalModel(host: LocalModelHost, pullRef: string, preselectRole?: FitnessRole): Promise<void> {
	const words = interfaceText().localModels.models;
	if (!(await ensureLocalServer(host))) return;
	host.showStatus(words.pulling(pullRef));
	let lastShown = 0;
	const result = await installOllamaModel({
		runtime: host.session.getLocalRuntime(),
		agentDir: getAgentDir(),
		sourceRef: pullRef,
		onProgress: (progress) => {
			const now = Date.now();
			if (now - lastShown > 2000) {
				lastShown = now;
				host.showStatus(words.progress(pullRef, String(progress)));
			}
		},
	});
	if (!result.ok) {
		harnessLog.debug("ui", "a local model install failed", { stage: result.stage, reason: result.reason });
		host.showStatus(words.installFailed(plainLabel(result.stage), result.reason));
		return;
	}
	host.modelRegistry.refresh();
	host.showStatus(words.registeredAs(pullRef, result.modelRef));
	await runFitnessAndAssign(host, result.modelRef, preselectRole);
}

async function addTransformersModel(host: LocalModelHost, modelId: string, preselectRole?: FitnessRole): Promise<void> {
	const words = interfaceText().localModels.models;
	const runtime = host.session.getTransformersRuntime(modelId);
	let status = await runtime.detect();
	if (!status.runtimeInstalled) {
		host.showStatus(words.installingTransformers(modelId, String(status.venvDir)));
		const installed = await runtime.installManaged((p) => host.showStatus(words.progress("transformers", p)));
		if (!installed.ok) return void host.showStatus(words.transformersInstallFailed(String(installed.error)));
		status = await runtime.detect();
	}
	if (!status.runtimeInstalled) return void host.showStatus(words.transformersUnavailable(String(status.venvDir)));
	const downloaded = await runtime.downloadModel((p) => host.showStatus(words.progress(modelId, String(p))));
	if (!downloaded.ok) return void host.showStatus(words.downloadFailed(String(downloaded.error)));
	const started = await runtime.start();
	if (!started.started && started.reason !== "already_running") {
		harnessLog.debug("ui", "the Transformers sidecar did not start", { reason: started.reason });
		return void host.showStatus(words.sidecarStartFailed(plainLabel(String(started.reason))));
	}
	const registration = registerTransformersModel({ agentDir: getAgentDir(), modelId, baseUrl: runtime.baseUrl });
	if (!registration.ok) return void reportRefusedRegistration(host, registration, words.notAutoRegistered);
	host.modelRegistry.refresh();
	host.showStatus(words.registeredAs(modelId, `${HF_TRANSFORMERS_PROVIDER}/${modelId}`));
	await runFitnessAndAssign(host, `${HF_TRANSFORMERS_PROVIDER}/${modelId}`, preselectRole);
}

/** Zero-setup pipeline for a curated prism llama.cpp model: install runtime, ensure GGUFs, serve, register, probe. */
async function addPrismLlamaCppModel(
	host: LocalModelHost,
	descriptor: PrismModelDescriptor,
	preselectRole?: FitnessRole,
): Promise<void> {
	const words = interfaceText().localModels.models;
	const runtime = host.session.getPrismLlamaCppRuntime();
	const modelId = descriptor.repo;

	let status = await runtime.detect();
	if (!status.runtimeInstalled) {
		host.showStatus(words.installingPrism(descriptor.displayName, runtime.runtimeDir()));
		const installed = await runtime.installManaged((p) =>
			host.showStatus(words.progress("prism-llamacpp", String(p))),
		);
		if (!installed.ok) return void host.showStatus(words.prismInstallFailed(String(installed.error)));
		status = await runtime.detect();
	}
	if (!status.runtimeInstalled) return void host.showStatus(words.prismUnavailable(runtime.runtimeDir()));
	const numCtx = derivePrismLlamaCppNumCtx(totalmem());
	const served = await ensurePrismModelFilesThenServe(
		runtime,
		descriptor,
		{ port: PRISM_LLAMACPP_SERVE_PORT, numCtx },
		(message) => host.showStatus(message),
	);
	if (!served.ok) {
		const label =
			served.stage === "model-download"
				? words.downloadFailedLabel
				: served.stage === "mmproj-download"
					? words.visionDownloadFailed
					: words.llamaServerStartFailed;
		return void host.showStatus(`${label}: ${served.error}`);
	}
	const registration = registerPrismLlamaCppModel({
		agentDir: getAgentDir(),
		modelId,
		baseUrl: served.baseUrl,
		contextWindow: numCtx,
		servedContextWindow: numCtx,
	});
	if (!registration.ok) return void reportRefusedRegistration(host, registration, words.servedNotRegistered);
	host.modelRegistry.refresh();
	host.showStatus(words.registeredAs(descriptor.displayName, `${PRISM_LLAMACPP_PROVIDER}/${modelId}`));
	await runFitnessAndAssign(host, `${PRISM_LLAMACPP_PROVIDER}/${modelId}`, preselectRole);
}

export async function removeLocalModel(host: LocalModelHost, ref: string, confirmed: boolean): Promise<void> {
	const words = interfaceText().localModels.models;
	const runtime = host.session.getLocalRuntime();
	const status = await runtime.detect();
	if (!status.serverUp) {
		host.showStatus(words.localServerDown);
		return;
	}
	const models = await runtime.list();
	const target = models.find((model) => matchesInstalledLocalModel(ref, model.name));
	if (!target) {
		host.showStatus(words.notInstalled(ref, models.map((model) => model.name).join(", ") || words.noneInstalled));
		return;
	}
	if (!confirmed) {
		// EXPLICIT USER ACTION ONLY: full disclosure, then require the confirm token.
		const gb = (target.sizeBytes / 1e9).toFixed(2);
		host.showStatus(
			removalDisclosure(
				[
					words.removalTitle(ref),
					words.removalWeights(gb, status.managedByPi ? status.ownedModelsDir : words.systemStorage),
					words.removalRegistration(`ollama/${ref}`),
					words.removalFitness,
				],
				`/models remove ${ref} confirm`,
			),
		);
		return;
	}
	const removed = await runtime.remove(ref);
	if (!removed.ok) {
		host.showStatus(words.removeFailed(String(removed.error)));
		return;
	}
	performRegistrationDrop(host, ref, OLLAMA_PROVIDER, words.removed(ref));
}

function performRegistrationDrop(
	host: LocalModelHost,
	modelId: string,
	provider: LocalProviderId,
	successMessage: string,
) {
	const words = interfaceText().localModels.models;
	const agentDir = getAgentDir();
	const registration = unregisterLocalModel({ agentDir, providerId: provider, modelId });
	if (!registration.ok) {
		host.showStatus(
			provider === OLLAMA_PROVIDER
				? words.weightsRemovedRegistrationFailed(modelId, String(registration.reason))
				: words.removeFailed(String(registration.reason)),
		);
		return;
	}
	FitnessStore.forAgentDir(agentDir).remove(`${provider}/${modelId}`);
	host.modelRegistry.refresh();
	host.showStatus(successMessage);
}

/** Removing a registration keeps weights. Only a confirmed uninstall may delete the disclosed files. */
function removeManagedModel(
	host: LocalModelHost,
	modelId: string,
	kind: "transformers" | "prism-llamacpp",
	uninstall: boolean,
	confirmed: boolean,
): void {
	const words = interfaceText().localModels.models;
	const prism = kind === "prism-llamacpp";
	const provider = prism ? PRISM_LLAMACPP_PROVIDER : HF_TRANSFORMERS_PROVIDER;
	const runtime = prism
		? host.session.getPrismLlamaCppRuntime()
		: host.session.getTransformersRuntime(modelId, host.modelRegistry.find(provider, modelId)?.baseUrl);
	const dir = "cacheDir" in runtime ? runtime.cacheDir : runtime.modelsDir();
	const paths: string[] = [];
	if (uninstall) {
		if ("modelPath" in runtime) {
			const descriptor = PRISM_LLAMACPP_DESCRIPTORS[modelId];
			if (!descriptor) {
				host.showStatus(words.descriptorMissing(modelId));
				return;
			}
			for (const file of prismModelFiles(descriptor)) paths.push(runtime.modelPath(descriptor.repo, file));
		} else {
			const name = `models--${modelId.replace(/\//g, "--")}`;
			const cached = [join(dir, "hub", name), join(dir, name)].find((path) => existsSync(path));
			if (cached) paths.push(cached);
		}
	}
	const gb = (paths.reduce((total, path) => total + (tryFileSizeBytes(path) ?? 0), 0) / 1e9).toFixed(2);
	if (!confirmed) {
		const lines = [
			uninstall ? words.uninstallTitle(modelId) : words.removalTitle(modelId),
			words.removalRegistration(`${provider}/${modelId}`),
			words.removalFitness,
		];
		if (uninstall) {
			if (prism) lines.push(words.ggufAt(gb, dir), words.prismUninstallServerNote);
			else lines.push(paths[0] ? words.weightsAt(gb, paths[0]) : words.noWeights(dir), words.stoppedSidecarNote);
		} else {
			lines.push(
				prism
					? `${words.ggufRemain(dir)} ${words.prismServerNote(PRISM_LLAMACPP_SERVE_PORT)}`
					: `${words.stoppedSidecarNote} ${words.weightsRemain(dir)}`,
			);
		}
		host.showStatus(
			removalDisclosure(lines, `/models ${uninstall ? "uninstall" : "remove"} hf.co/${modelId} confirm`),
		);
		return;
	}
	const { stopped } = runtime.stop();
	try {
		if ("retireDownloads" in runtime) runtime.retireDownloads(paths);
		for (const path of paths) rmSync(path, { recursive: !prism, force: true });
	} catch (error) {
		host.showStatus(words.deleteWeightsFailed(error instanceof Error ? error.message : String(error)));
		return;
	}
	const message = uninstall
		? prism
			? words.prismUninstalled(modelId, gb, stopped)
			: words.uninstalled(modelId, gb)
		: prism
			? words.prismDropped(modelId, dir, stopped, PRISM_LLAMACPP_SERVE_PORT)
			: words.droppedWeightsRemain(modelId, dir);
	performRegistrationDrop(host, modelId, provider, message);
}

async function uninstallRuntime(host: LocalModelHost, runtimeName: string, confirmed: boolean): Promise<void> {
	const words = interfaceText().localModels.models;
	if (runtimeName === "prism" || runtimeName === "llamacpp" || runtimeName === "prism-llamacpp") {
		const runtime = host.session.getPrismLlamaCppRuntime();
		const runtimeDir = runtime.runtimeDir();
		if (!existsSync(runtimeDir)) {
			host.showStatus(words.runtimeNotInstalled(runtimeDir));
			return;
		}
		if (!confirmed) {
			host.showStatus(
				removalDisclosure(
					[words.runtimeUninstallTitle, words.runtimeUninstallBinaries(runtimeDir)],
					"/models uninstall-runtime prism confirm",
				),
			);
			return;
		}
		runtime.stop();
		try {
			rmSync(runtimeDir, { recursive: true, force: true });
			host.showStatus(words.runtimeDeleted(runtimeDir));
		} catch (e) {
			host.showStatus(words.runtimeDeleteFailed(e instanceof Error ? e.message : String(e)));
		}
		return;
	}
	host.showStatus(words.unknownRuntime(runtimeName));
}

/** Zero-setup pipeline for needle (26M function-call bench; no registration or /fitness probe). */
async function addNeedleModel(host: LocalModelHost): Promise<void> {
	const words = interfaceText().localModels.models;
	const runtime = getNeedleRuntime();

	let status = await runtime.detect();
	if (!status.installed) {
		host.showStatus(words.installingNeedle(runtime.runtimeDir()));
		const installed = await runtime.installManaged((progress) =>
			host.showStatus(words.progress("needle", String(progress))),
		);
		if (!installed.ok) {
			host.showStatus(words.needleInstallFailed(String(installed.error)));
			return;
		}
		status = await runtime.detect();
	}
	if (!status.installed) {
		host.showStatus(words.needleUnavailable(runtime.runtimeDir()));
		return;
	}

	const downloaded = await runtime.downloadWeights((progress) => host.showStatus(words.indented(String(progress))));
	if (!downloaded.ok) {
		host.showStatus(words.needleWeightsFailed(String(downloaded.error)));
		return;
	}

	host.showStatus(words.needleSmokeRunning);
	const smoke = await runtime.smokeTest();
	if (!smoke.ok || !smoke.call) {
		host.showStatus(words.needleSmokeFailed(smoke.error ?? words.needleSmokeNoCall));
		return;
	}
	host.showStatus(
		words.needleVerified({
			called: smoke.call.name,
			argumentsJson: JSON.stringify(smoke.call.arguments),
			latencyMs: smoke.latencyMs,
		}),
	);
}

/** Delete pi's needle runtime and checkpoint directories (no models.json entry or server process). */
async function removeNeedleModel(host: LocalModelHost, confirmed: boolean): Promise<void> {
	const words = interfaceText().localModels.models;
	const runtime = getNeedleRuntime();
	const runtimeDir = runtime.runtimeDir();
	const modelsDir = runtime.modelsDir();
	if (!confirmed) {
		host.showStatus(
			removalDisclosure(
				[
					words.needleRemovalTitle,
					words.needleRuntimeLine(runtimeDir),
					words.needleCheckpointLine(runtime.checkpointPath()),
					words.needleNoRegistration,
				],
				"/models remove hf.co/Cactus-Compute/needle confirm",
			),
		);
		return;
	}
	if (existsSync(runtimeDir)) rmSync(runtimeDir, { recursive: true, force: true });
	if (existsSync(modelsDir)) rmSync(modelsDir, { recursive: true, force: true });
	host.showStatus(words.needleRemoved(runtimeDir, modelsDir));
}

/** `/models needle <query> [tools-json]`: trailing compact JSON token overrides default smoke-test tools. */
async function runNeedleQuery(host: LocalModelHost, args: string[]): Promise<void> {
	const words = interfaceText().localModels.models;
	if (args.length === 0) {
		host.showStatus(words.needleUsage);
		return;
	}

	const runtime = getNeedleRuntime();
	const status = await runtime.detect();
	if (!status.installed) return void host.showStatus(words.needleNotInstalled);
	if (!status.checkpointPresent) return void host.showStatus(words.needleCheckpointMissing);
	let tools: unknown = NEEDLE_SMOKE_TOOLS;
	let toolsJsonParsed = false;
	const last = args[args.length - 1];
	if (last && (last.startsWith("[") || last.startsWith("{"))) {
		try {
			tools = JSON.parse(last);
			toolsJsonParsed = true;
		} catch {
			// Not valid JSON — treat the whole thing as the query, keep the default tools.
		}
	}
	const query = (toolsJsonParsed ? args.slice(0, -1) : args).join(" ");
	if (!query.trim()) return void host.showStatus(words.needleUsage);
	host.showStatus(words.needleRunning(query));
	const startedAt = Date.now();
	const result = await runtime.runFunctionCall({ query, tools });
	const latencyMs = Date.now() - startedAt;
	if (!result.ok) return void host.showStatus(words.needleCallFailed(latencyMs, result.error, result.rawOutput));
	host.showStatus(words.needleCall(latencyMs, result.call.name, JSON.stringify(result.call.arguments)));
}

async function addModel(host: LocalModelHost, ref: string, suggestion?: ModelSuggestion): Promise<void> {
	const words = interfaceText().localModels.models;
	const source = normalizeModelSource(ref);
	const role = suggestion?.assignRole;
	switch (source.type) {
		case "local":
			return addLocalModel(host, source.pullRef, role);
		case "needle":
			return addNeedleModel(host);
		case "transformers":
			return addTransformersModel(host, source.modelId, role);
		case "prism-llamacpp": {
			const descriptor = PRISM_LLAMACPP_DESCRIPTORS[source.modelId];
			if (descriptor) return addPrismLlamaCppModel(host, descriptor, role);
			return host.showStatus(
				suggestion
					? words.suggestionUnknownPrism(suggestion.name, source.modelId)
					: words.descriptorMissing(source.modelId),
			);
		}
		case "rejected":
		case "api": {
			const detail = source.type === "rejected" ? source.reason : source.ref;
			host.showStatus(
				suggestion
					? words.suggestionNotInstallable(suggestion.name, detail)
					: source.type === "rejected"
						? words.notAdded(detail)
						: words.apiModel(detail),
			);
		}
	}
}

/** Pick a validated suggestion → install it → probe on this host → land its shaped role. */
export function showModelSuggestionSelector(host: LocalModelHost): void {
	host.showSelector((done) => {
		const selector = new ModelSuggestionSelectorComponent(
			modelsForDisplay(DEFAULT_MODEL_SUGGESTIONS, (suggestion) => suggestion.pullRef),
			async (suggestion) => {
				done();
				await addModel(host, suggestion.pullRef, suggestion);
			},
			() => {
				done();
				host.ui.requestRender();
			},
		);
		return { component: selector, focus: selector };
	});
}

export function showFitnessModelSelector(host: LocalModelHost): void {
	host.showSelector((done) => {
		const selector = new ModelSelectorComponent(
			host.ui,
			host.session.model,
			host.settingsManager,
			host.modelRegistry,
			host.session.scopedModels,
			async (model) => {
				done();
				await runFitnessAndAssign(host, `${model.provider}/${model.id}`);
			},
			() => {
				done();
				host.ui.requestRender();
			},
		);
		return { component: selector, focus: selector };
	});
}

function getModelThinkingLevels(
	modelRegistry: LocalModelCommandsModelSource | undefined,
	modelRef: string,
): ThinkingLevel[] {
	const model = modelRegistry && resolveCliModel({ cliModel: modelRef, modelRegistry }).model;
	return model ? getSupportedThinkingLevels(model) : [...MODEL_ROUTER_THINKING_FALLBACK_LEVELS];
}

const ROUTER_THINKING_FIELDS: Partial<Record<FitnessRole, ModelRouterThinkingField>> = {
	"router-cheap": "cheapThinking",
	"router-medium": "mediumThinking",
	"router-expensive": "expensiveThinking",
	executor: "executorThinking",
};

function promptForModelRouterThinking(host: RunFitnessHost, modelRef: string, role: FitnessRole): void {
	const thinkingField = ROUTER_THINKING_FIELDS[role];
	if (!thinkingField) return;
	const availableLevels = getModelThinkingLevels(host.modelRegistry, modelRef);
	const settings = host.settingsManager.getModelRouterSettings();
	const configuredThinking = settings[thinkingField];
	const currentThinking =
		configuredThinking && availableLevels.includes(configuredThinking)
			? configuredThinking
			: MODEL_ROUTER_THINKING_INHERIT_VALUE;

	host.showSelector((done) => {
		const selector = new ModelRouterThinkingSelectorComponent(
			currentThinking,
			availableLevels,
			(level) => {
				done();
				host.settingsManager.setModelRouterSettings({
					...settings,
					[thinkingField]: level === MODEL_ROUTER_THINKING_INHERIT_VALUE ? undefined : level,
				});
			},
			() => {
				done();
				host.ui.requestRender();
			},
		);
		return { component: selector, focus: selector };
	});
}

/** Probe a model's fitness, show the report, then offer one-step role assignment. When the model
 * came from a validated suggestion, `preselectRole` lands its shaped role already highlighted. */
export async function runFitnessAndAssign(
	host: RunFitnessHost,
	modelRef: string,
	preselectRole?: FitnessRole,
): Promise<void> {
	const words = interfaceText().localModels.fitness;
	host.showStatus(words.probeRunning(modelRef));
	try {
		const outcome = await host.session.runModelFitness({ model: modelRef });
		if (!presentModelFitnessOutcome(host, outcome)) return;
		// Validate-before-load: zero successes on every probed surface means the model cannot
		// drive any of the harness's subagent contracts on this host — refuse adoption instead
		// of landing a role selector the user might reflexively confirm (this is the reported
		// bug: a 0/3-everywhere model still got set as judge model and saved to Model Router).
		if (isProbeAllFailed(outcome.report)) {
			host.showStatus(words.allSurfacesFailed(outcome.model));
			return;
		}
		let toolProbe: ToolProbeResult | undefined;
		if (preselectRole === undefined || roleRequiresToolExecution(preselectRole)) {
			host.showStatus(words.toolProbeRunning(outcome.model));
			try {
				const toolProbeReport = await host.session.probeToolCalling(outcome.model);
				toolProbe =
					toolProbeReport.results.find((result) => result.model === outcome.model) ??
					(toolProbeReport.results.length === 1 ? toolProbeReport.results[0] : undefined);
			} catch (error) {
				host.showStatus(
					words.toolProbeUnavailable(outcome.model, error instanceof Error ? error.message : String(error)),
				);
			}
		}
		host.showSelector((done) => {
			const selector = new FitnessRoleSelectorComponent(
				outcome.model,
				(role) => {
					done();
					const toolFailure = toolRoleFailure(role, toolProbe);
					if (toolFailure) {
						host.showStatus(words.notAssignedTool(outcome.model, role, toolFailure));
						return;
					}
					if (role === "scout") {
						const verdict = evaluateSurfaceFitness("scout_auto", outcome.report);
						if (!verdict.fit) {
							harnessLog.debug("ui", "a model was not assigned as scout", {
								model: outcome.model,
								reason: verdict.reason,
								lane: verdict.reason === "lane_failed" ? verdict.lane : undefined,
							});
							const reason =
								verdict.reason === "lane_failed" ? words.scoutLaneFailed(verdict.lane) : words.scoutNotProbed;
							host.showStatus(words.scoutRefused(outcome.model, reason));
							return;
						}
					}
					assignFitnessRole(host, outcome.model, role);
					promptForModelRouterThinking(host, outcome.model, role);
				},
				() => {
					done();
					host.ui.requestRender();
				},
				preselectRole,
			);
			return { component: selector, focus: selector };
		});
	} catch (error) {
		host.showError(error instanceof Error ? error.message : String(error));
	}
}

function roleRequiresToolExecution(role: FitnessRole): boolean {
	return (
		role === "executor" ||
		role === "scout" ||
		role === "router-cheap" ||
		role === "router-medium" ||
		role === "router-expensive"
	);
}

function toolRoleFailure(role: FitnessRole, probe: ToolProbeResult | undefined): string | undefined {
	if (!roleRequiresToolExecution(role)) return undefined;
	return toolExecutionFailure(probe);
}

/** Persist a role assignment from the post-probe selector into the matching settings. */
export function assignFitnessRole(host: AssignRoleHost, modelRef: string, role: FitnessRole): void {
	const words = interfaceText().localModels.fitness;
	if (role === "none") return void host.showStatus(words.roleNone(modelRef));
	if (role === "curator") {
		host.settingsManager.setContextCurationSettings({
			...host.settingsManager.getContextCurationSettings(),
			enabled: true,
			model: modelRef,
		});
		return void host.showStatus(words.roleCurator(modelRef));
	}
	if (role === "scout") {
		host.settingsManager.setScoutSettings({ enabled: true, model: modelRef });
		return void host.showStatus(words.roleScout(modelRef));
	}
	const router = host.settingsManager.getModelRouterSettings();
	const field =
		role === "executor"
			? "executorModel"
			: role === "router-cheap"
				? "cheapModel"
				: role === "router-medium"
					? "mediumModel"
					: role === "router-expensive"
						? "expensiveModel"
						: "learningModel";
	host.settingsManager.setModelRouterSettings({ ...router, [field]: modelRef });
	const hint = router.enabled ? "" : words.routerDisabledHint;
	host.showStatus(
		role === "executor"
			? words.roleExecutor(modelRef, hint)
			: words.roleSet(modelRef, role.replace("router-", "router "), hint),
	);
}
