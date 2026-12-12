/** Owns session-local runtime processes and model readiness. */
import { totalmem } from "node:os";
import type { Api, AssistantMessage, Model } from "@caupulican/pi-ai";
import type { AgentSessionEvent } from "./agent-session-contracts.ts";
import { type PrismLlamaCppDeps, PrismLlamaCppRuntime } from "./models/llamacpp-runtime.ts";
import { HF_TRANSFORMERS_PROVIDER, OLLAMA_PROVIDER } from "./models/local-registration.ts";
import {
	type LocalRuntimeDeps,
	localRuntimeServerUrl,
	normalizeOllamaBaseUrl,
	OllamaRuntime,
	resolveTransformersBaseUrl,
	TransformersRuntime,
} from "./models/local-runtime.ts";
import { isLoopbackModelEndpoint } from "./models/model-endpoint.ts";
import { formatModelRef } from "./models/model-identity.ts";
import { matchesInstalledLocalModel } from "./models/model-ref.ts";
import {
	ensurePrismModelFilesThenServe,
	isPiManagedPrismLlamaCppModel,
	PRISM_LLAMACPP_DESCRIPTORS,
	PRISM_LLAMACPP_SERVE_PORT,
	probePrismLlamaCppServer,
} from "./models/prism-llamacpp-lifecycle.ts";
import {
	OllamaRuntimeResidencyAdapter,
	type RuntimeEvictionRecord,
	type RuntimeResidencyAdapter,
	RuntimeResidencyArbiter,
	TransformersRuntimeResidencyAdapter,
} from "./models/runtime-arbiter.ts";
import { KeyedSingleFlight } from "./models/runtime-operation-coordinator.ts";

const LOCAL_MODEL_ANTI_THRASH_MS = 5 * 60_000;
const RUNTIME_RECONCILED_REASON = "runtime_reconciled";

interface RuntimeOperation {
	readonly controller: AbortController;
	readonly signal: AbortSignal;
	readonly runtime: OllamaRuntime | TransformersRuntime | PrismLlamaCppRuntime;
}

interface LocalRuntimeReadiness {
	ready: boolean;
	reason: string;
	installGuide?: string[];
}

/** Process ownership can be shared. Admission and confirmation always belong to one exact model. */
function managedTarget(model: Model<Api>) {
	let kind: "ollama" | "transformers" | "llamacpp";
	let serverUrl: string;
	if (model.provider === OLLAMA_PROVIDER || model.provider === HF_TRANSFORMERS_PROVIDER) {
		if (!isLoopbackModelEndpoint(model.baseUrl)) return undefined;
		kind = model.provider === OLLAMA_PROVIDER ? "ollama" : "transformers";
		serverUrl =
			kind === "ollama"
				? normalizeOllamaBaseUrl(model.baseUrl)
				: resolveTransformersBaseUrl(model.id, model.baseUrl);
	} else if (isPiManagedPrismLlamaCppModel(model)) {
		kind = "llamacpp";
		serverUrl = localRuntimeServerUrl(model.baseUrl);
	} else return undefined;
	return { kind, serverUrl, key: `${model.provider}\0${serverUrl}\0${model.id}` };
}

export interface LocalRuntimeControllerDeps {
	/** Root directory OllamaRuntime instances are scoped under — fixed for the session's lifetime. */
	agentDir: string;
	/** Test-injectable seams for OllamaRuntime's own fetch/spawn/exists calls; unset in production. */
	localRuntimeDeps?: LocalRuntimeDeps;
	/** Test-injectable seams for PrismLlamaCppRuntime's own fetch/spawn/exists calls; unset in
	 * production (see {@link getPrismLlamaCppRuntime}). */
	prismLlamaCppDeps?: PrismLlamaCppDeps;
	/** The session's last assistant message, to detect a just-failed local call and drop a stale
	 * "confirmed up" flag. */
	getLastAssistantMessage(): AssistantMessage | undefined;
	/** Emits a warning when a runtime is unavailable. */
	emit(event: AgentSessionEvent): void;
	/** Check whether an operator disabled a given local runtime in settings. */
	isRuntimeDisabled?(runtime: "ollama" | "llamacpp" | "transformers"): boolean;
}

export class LocalRuntimeController {
	/** Lazy, cached by baseUrl so foreground and background callers share one instance per server. */
	private readonly _runtimes = new Map<string, OllamaRuntime>();
	/** Lazy, cached by model+baseUrl so inference and `/models` share one sidecar handle per HF model. */
	private readonly _transformersRuntimes = new Map<string, TransformersRuntime>();
	/** Lazy, cached (not baseUrl-keyed like the two above — pi's prism install is a single managed
	 * instance under agentDir, never an externally-configured server) so `/models add`, `/models
	 * stop`, `/models remove`, and the readiness gate below all share the SAME instance and can
	 * reliably reattach to a process this session started (`stop()`/`isRunning()` rely on in-memory
	 * child-process state). */
	private _prismLlamaCppRuntime: PrismLlamaCppRuntime | undefined;
	/** All live runtime adapters participate in one session-wide residency view. */
	private readonly _residencyAdapters = new Map<string, RuntimeResidencyAdapter>();
	private readonly _recentEvictions: RuntimeEvictionRecord[] = [];
	/** In-flight or admitted models. A stop invalidates every admission for that process. */
	private readonly _operations = new Map<string, RuntimeOperation>();
	/** Exact provider/server/model readiness shares detection, residency, download, and publication. */
	private readonly _readiness = new KeyedSingleFlight<LocalRuntimeReadiness>();

	private readonly deps: LocalRuntimeControllerDeps;

	constructor(deps: LocalRuntimeControllerDeps) {
		this.deps = deps;
	}

	/** Readiness checks and host commands share one managed process per server. */
	getLocalRuntime(baseUrl?: string): OllamaRuntime {
		const key = normalizeOllamaBaseUrl(baseUrl);
		let runtime = this._runtimes.get(key);
		if (!runtime) {
			runtime = new OllamaRuntime({ agentDir: this.deps.agentDir, baseUrl, deps: this.deps.localRuntimeDeps });
			this._runtimes.set(key, runtime);
		}
		return runtime;
	}

	getTransformersRuntime(modelId: string, baseUrl?: string): TransformersRuntime {
		const resolvedBaseUrl = resolveTransformersBaseUrl(modelId, baseUrl);
		const key = this._transformersRuntimeKey(modelId, resolvedBaseUrl);
		let runtime = this._transformersRuntimes.get(key);
		if (!runtime) {
			runtime = new TransformersRuntime({
				agentDir: this.deps.agentDir,
				modelId,
				baseUrl,
				deps: this.deps.localRuntimeDeps,
			});
			this._transformersRuntimes.set(key, runtime);
		}
		return runtime;
	}

	/**
	 * Shared {@link PrismLlamaCppRuntime} for pi's own managed prism install — lazily created, cached
	 * for the controller's lifetime so `/models` (add/stop/remove) and the readiness gate below
	 * always see and can stop the SAME pi-managed process.
	 */
	getPrismLlamaCppRuntime(): PrismLlamaCppRuntime {
		if (!this._prismLlamaCppRuntime) {
			this._prismLlamaCppRuntime = new PrismLlamaCppRuntime({
				agentDir: this.deps.agentDir,
				deps: this.deps.prismLlamaCppDeps,
			});
		}
		return this._prismLlamaCppRuntime;
	}

	private reconciledReadiness(): { ready: false; reason: string } {
		return { ready: false, reason: RUNTIME_RECONCILED_REASON };
	}

	private async admit(
		model: Model<Api>,
		runtime: OllamaRuntime | TransformersRuntime,
		bytes: number,
		signal: AbortSignal,
	): Promise<string | undefined> {
		const adapterId =
			runtime instanceof OllamaRuntime ? `ollama:${runtime.baseUrl}` : `transformers:${model.id}:${runtime.baseUrl}`;
		if (!this._residencyAdapters.has(adapterId)) {
			// A stopped listener must not participate in another model's residency check.
			runtime.lifetime.addEventListener("abort", () => this._residencyAdapters.delete(adapterId), { once: true });
			this._residencyAdapters.set(
				adapterId,
				runtime instanceof OllamaRuntime
					? new OllamaRuntimeResidencyAdapter(adapterId, runtime)
					: new TransformersRuntimeResidencyAdapter(adapterId, runtime, model.id, bytes),
			);
		}
		const arbiter = new RuntimeResidencyArbiter({
			budgetBytes: Math.floor(totalmem() * 0.85),
			adapters: [...this._residencyAdapters.values()],
		});
		try {
			const nowMs = Date.now();
			const plan = await arbiter.ensureResident(
				adapterId,
				{
					model: model.id,
					bytes,
					role: "active",
					priority: 100,
					nowMs,
					antiThrashWindowMs: LOCAL_MODEL_ANTI_THRASH_MS,
					pinActiveModel: model.id,
					recentEvictions: this._recentEvictions,
					// Cold model loads can take minutes. The adaptive stream owns that wait; admission
					// must not front-run it with an empty generation.
					loadModel: false,
				},
				signal,
			);
			if (plan.status !== "fits") return `residency_refused:${plan.reason}`;
			this.recordEvictions(plan.evict, model.id, nowMs, adapterId);
			return undefined;
		} catch (error) {
			return `residency_error:${error instanceof Error ? error.message : String(error)}`;
		}
	}

	private recordEvictions(
		evicted: readonly { adapterId: string; model: string }[],
		loaded: string,
		atMs: number,
		loadedAdapterId: string,
	): void {
		for (const resident of evicted) {
			this._recentEvictions.push({
				evicted: resident.model,
				loaded,
				atMs,
				evictedAdapterId: resident.adapterId,
				loadedAdapterId,
			});
		}
		const cutoff = atMs - LOCAL_MODEL_ANTI_THRASH_MS;
		while (this._recentEvictions[0]?.atMs < cutoff) this._recentEvictions.shift();
	}

	/** Isolated lanes report the reason and any available installation guidance. */
	async ensureIsolatedModelReady(model: Model<Api>): Promise<void> {
		const readiness = await this.ensureLocalModelReady(model);
		if (readiness.ready) return;
		const guide = readiness.installGuide?.length ? `\n${readiness.installGuide.join("\n")}` : "";
		throw new Error(
			`Managed local model ${formatModelRef(model)} is unavailable for isolated execution (${readiness.reason}).${guide}`,
		);
	}

	/** Report installation guidance for the selected foreground model. */
	async ensureForegroundModelReady(model: Model<Api>): Promise<void> {
		const readiness = await this.ensureLocalModelReady(model);
		if (readiness.ready) return;
		const detail = readiness.installGuide?.join("\n") ?? readiness.reason;
		throw new Error(`Managed local model ${formatModelRef(model)} is unavailable: ${detail}`);
	}

	ensureLocalModelReady(model: Model<Api>): Promise<LocalRuntimeReadiness> {
		const target = managedTarget(model);
		if (!target) return Promise.resolve({ ready: true, reason: "remote_external_server" });
		const { kind, key, serverUrl } = target;
		if (this.deps.isRuntimeDisabled?.(kind)) {
			const label = kind === "llamacpp" ? "llama.cpp / prism" : kind;
			return Promise.resolve({
				ready: false,
				reason: `runtime disabled: ${label} is disabled by operator settings`,
			});
		}
		if (this._operations.get(key)?.signal.aborted) this._readiness.retire(key);
		return this._readiness.run(key, async () => {
			const previous = this._operations.get(key);
			if (previous && !previous.signal.aborted && kind !== "llamacpp") {
				const last = this.deps.getLastAssistantMessage();
				if (last?.stopReason !== "error" || last.provider !== model.provider || last.model !== model.id) {
					return { ready: true, reason: "confirmed_up_cached" };
				}
			}
			const runtime =
				kind === "ollama"
					? this.getLocalRuntime(model.baseUrl)
					: kind === "transformers"
						? this.getTransformersRuntime(model.id, model.baseUrl)
						: this.getPrismLlamaCppRuntime();
			const controller = new AbortController();
			const signal = AbortSignal.any([controller.signal, runtime.lifetime]);
			const operation = { controller, signal, runtime };
			this._operations.set(key, operation);
			let confirmed = false;
			try {
				const result =
					runtime instanceof PrismLlamaCppRuntime
						? await this.ensurePrismLlamaCppModelReady(model, runtime, serverUrl, signal)
						: await this.prepareRuntime(model, runtime, signal, key);
				if (controller.signal.aborted || (result.ready && signal.aborted)) return this.reconciledReadiness();
				confirmed = result.ready && kind !== "llamacpp";
				return result;
			} finally {
				if (!confirmed && this._operations.get(key) === operation) this._operations.delete(key);
			}
		});
	}

	private async prepareRuntime(
		model: Model<Api>,
		runtime: OllamaRuntime | TransformersRuntime,
		signal: AbortSignal,
		key: string,
	): Promise<LocalRuntimeReadiness> {
		const status = await runtime.detect();
		if (signal.aborted) return this.reconciledReadiness();
		let started = false;
		let reason = "already_running";
		if (!status.serverUp) {
			const ollama = "serverModels" in status;
			if (ollama ? !status.binaryPath : !status.runtimeInstalled) {
				return {
					ready: false,
					reason: ollama ? "binary_missing" : "runtime_missing",
					installGuide: runtime.installGuide(),
				};
			}
			const result = await runtime.start();
			started = result.started;
			reason = result.reason;
			// Another caller or a system listener may have won the race after detect().
			if (
				!started &&
				reason !== "already_running" &&
				reason !== "already_running_managed" &&
				reason !== "already_running_system"
			) {
				return { ready: false, reason };
			}
			if (signal.aborted) return this.reconciledReadiness();
		} else if ("serverModels" in status) {
			reason = status.managedByPi ? "already_running_managed" : "already_running_configured_server";
		}

		let bytes = 0;
		let failure: string | undefined;
		if (runtime instanceof OllamaRuntime && "serverModels" in status) {
			if (status.serverModelsError) return { ready: false, reason: `model_list_failed:${status.serverModelsError}` };
			try {
				const installed = status.serverUp ? status.serverModels : await runtime.list(signal);
				const entry = installed.find((item) => matchesInstalledLocalModel(model.id, item.name));
				if (entry) bytes = entry.sizeBytes;
				else
					failure = status.serverUp
						? `model_missing_on_server:${model.id}:${status.activeStore?.path ?? "external/unknown"}`
						: `model_missing_on_started_server:${model.id}`;
			} catch (error) {
				failure = `model_list_failed_after_start:${error instanceof Error ? error.message : String(error)}`;
			}
		}
		if (!failure && !signal.aborted) failure = await this.admit(model, runtime, bytes, signal);
		if (signal.aborted) return this.reconciledReadiness();
		if (!failure) return { ready: true, reason };

		// A single start may serve multiple callers. Only roll back our own unshared Ollama start.
		if (started && runtime instanceof OllamaRuntime) {
			this._operations.delete(key);
			const shared = [...this._operations.values()].some(
				(other) => other.runtime === runtime && !other.signal.aborted,
			);
			if (!shared) runtime.stop();
		}
		return { ready: false, reason: failure };
	}

	/** Prism must probe the actual served model each time and start only after both files verify. */
	private async ensurePrismLlamaCppModelReady(
		model: Model<Api>,
		runtime: PrismLlamaCppRuntime,
		serverUrl: string,
		signal: AbortSignal,
	): Promise<LocalRuntimeReadiness> {
		const probe = await probePrismLlamaCppServer(serverUrl, model.id, this.deps.prismLlamaCppDeps?.fetchFn);
		if (signal.aborted) return this.reconciledReadiness();
		if (probe.status === "matching") {
			return { ready: true, reason: "already_running" };
		}
		// serve() rechecks identity and replaces an owned child only after its files are ready.
		if (probe.status === "conflict" && !runtime.isRunning()) {
			return { ready: false, reason: `server_model_conflict:${probe.servedModelIds.join(",") || "unknown"}` };
		}
		const descriptor = PRISM_LLAMACPP_DESCRIPTORS[model.id];
		if (!descriptor) {
			// Unreachable given the isPiManagedPrismLlamaCppModel check above (same lookup table), but
			// an honest failure beats a silent bad-cast if the two ever drift apart.
			return { ready: false, reason: `no_curated_descriptor:${model.id}` };
		}
		const served = await ensurePrismModelFilesThenServe(
			runtime,
			descriptor,
			{ port: PRISM_LLAMACPP_SERVE_PORT, numCtx: model.contextWindow, signal },
			() => {},
		);
		if (signal.aborted) return this.reconciledReadiness();
		if (!served.ok) {
			return { ready: false, reason: `${served.stage}:${served.error}` };
		}
		return { ready: true, reason: "started" };
	}

	/** Retire removed models before stopping processes. Shared servers live until their last model leaves. */
	reconcile(eligibleModels: readonly Model<Api>[]): void {
		const eligibleKeys = new Set<string>();
		const eligibleOllamaServers = new Set<string>();
		const eligibleTransformersRuntimeKeys = new Set<string>();
		let keepPrism = false;
		for (const model of eligibleModels) {
			const target = managedTarget(model);
			if (!target) continue;
			eligibleKeys.add(target.key);
			if (target.kind === "ollama") eligibleOllamaServers.add(target.serverUrl);
			else if (target.kind === "transformers")
				eligibleTransformersRuntimeKeys.add(this._transformersRuntimeKey(model.id, target.serverUrl));
			else keepPrism = true;
		}
		for (const [key, operation] of this._operations) {
			if (eligibleKeys.has(key)) continue;
			this._operations.delete(key);
			this._readiness.retire(key);
			operation.controller.abort(new Error(RUNTIME_RECONCILED_REASON));
		}

		for (const [serverUrl, runtime] of this._runtimes) {
			if (eligibleOllamaServers.has(serverUrl)) continue;
			this._runtimes.delete(serverUrl);
			this.stopRuntimeBestEffort(`Ollama runtime ${serverUrl}`, () => runtime.stop());
		}

		for (const [runtimeKey, runtime] of this._transformersRuntimes) {
			if (eligibleTransformersRuntimeKeys.has(runtimeKey)) continue;
			this._transformersRuntimes.delete(runtimeKey);
			this.stopRuntimeBestEffort(`Transformers runtime ${runtimeKey.replace("\0", "/")}`, () => runtime.stop());
		}

		if (this._prismLlamaCppRuntime && !keepPrism) {
			const runtime = this._prismLlamaCppRuntime;
			this._prismLlamaCppRuntime = undefined;
			this.stopRuntimeBestEffort("prism llama.cpp runtime", () => runtime.stop());
		}
	}

	/** Full teardown of every pi-spawned local runtime — reconcile against an empty eligible set. */
	dispose(): void {
		this.reconcile([]);
	}

	private stopRuntimeBestEffort(label: string, stop: () => unknown): void {
		try {
			stop();
		} catch (error) {
			try {
				this.deps.emit({
					type: "warning",
					message: `Failed to stop ${label}: ${error instanceof Error ? error.message : String(error)}`,
				});
			} catch {
				// Diagnostics are best-effort and cannot interrupt sibling runtime teardown.
			}
		}
	}

	/** Shared cache-key shape for {@link _transformersRuntimes}, factored out so
	 * {@link getTransformersRuntime} and {@link reconcile} can never drift apart. */
	private _transformersRuntimeKey(modelId: string, resolvedBaseUrl: string): string {
		return `${modelId}\0${resolvedBaseUrl}`;
	}
}
