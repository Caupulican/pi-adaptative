/**
 * Local-runtime (Ollama) lifecycle controller.
 *
 * Extracted verbatim from agent-session.ts (god-file decomposition). Owns the cached, per-server
 * {@link OllamaRuntime} instances, the "confirmed up this session" flag, and the router's readiness
 * gate for a turn routed to a local (`ollama`) model — including the #31 install-on-consent flow and
 * the #27 graceful tier-escalation fallback. Takes narrow deps (agent dir, a last-assistant-message
 * accessor, the session's UI context/event emitter, and the router's own tier resolver) rather than
 * the whole AgentSession.
 */

import { totalmem } from "node:os";
import type { Api, AssistantMessage, Model } from "@caupulican/pi-ai";
import type { AgentSessionEvent } from "./agent-session-contracts.ts";
import type { RouteDecision } from "./autonomy/contracts.ts";
import type { ExtensionUIContext } from "./extensions/index.ts";
import { type PrismLlamaCppDeps, PrismLlamaCppRuntime } from "./models/llamacpp-runtime.ts";
import { HF_TRANSFORMERS_PROVIDER, OLLAMA_PROVIDER } from "./models/local-registration.ts";
import {
	type LocalRuntimeDeps,
	OllamaRuntime,
	resolveTransformersBaseUrl,
	TransformersRuntime,
} from "./models/local-runtime.ts";
import { isLoopbackModelEndpoint } from "./models/model-endpoint.ts";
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

/** User-facing router tiers in ascending order — "learning" is never selected for a user turn, so
 * it has no place in the escalation ladder (#27's ensureRouteModelReady walks this forward only). */
const MODEL_ROUTER_TIER_ORDER: readonly ("cheap" | "medium" | "expensive")[] = ["cheap", "medium", "expensive"];

/** How long the #31 "install ollama now?" confirm waits before auto-dismissing (same as a "No") —
 * long enough to read and decide, short enough that an unattended session doesn't hang a turn on it. */
const OLLAMA_INSTALL_CONFIRM_TIMEOUT_MS = 30_000;
const LOCAL_MODEL_ANTI_THRASH_MS = 5 * 60_000;
const RUNTIME_RECONCILED_REASON = "runtime_reconciled";

interface RuntimeOperationFence {
	readonly key: string;
	readonly controller: AbortController;
}

interface RuntimeReadinessOperation {
	readonly confirmedKey: string;
	readonly fence: RuntimeOperationFence;
}

interface LocalRuntimeReadiness {
	ready: boolean;
	reason: string;
	installGuide?: string[];
}

interface LocalRuntimeInstallReadiness extends LocalRuntimeReadiness {
	installAttemptError?: string;
}

function parseWrongOllamaStoreReason(
	reason: string,
): { activePath: string; modelCount: number; ownedPath: string } | undefined {
	if (!reason.startsWith("wrong_store:")) return undefined;
	const parts = reason.slice("wrong_store:".length).split(":");
	if (parts.length < 3) return undefined;
	const [activePath, countText, ...ownedPathParts] = parts;
	const modelCount = Number(countText);
	return {
		activePath,
		modelCount: Number.isFinite(modelCount) ? modelCount : 0,
		ownedPath: ownedPathParts.join(":"),
	};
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
	/** The session's live interactive UI context, if any — undefined in headless/RPC/print modes. */
	getUIContext(): ExtensionUIContext | undefined;
	/** Emits a session event (only ever `warning` / `routing_start` / `routing_end` from this controller). */
	emit(event: AgentSessionEvent): void;
	/** Resolves the model configured for a router tier, respecting configured auth — owned by the
	 * router itself, not this controller. */
	resolveConfiguredTierModel(tier: "medium" | "expensive"): Model<Api> | undefined;
	/** `${provider}/${id}` label for a model, for warning/confirm text. */
	formatModel(model: Model<Api>): string;
	/** Check whether an operator disabled a given local runtime in settings. */
	isRuntimeDisabled?(runtime: "ollama" | "llamacpp" | "transformers"): boolean;
}

export class LocalRuntimeController {
	/** Lazy, cached by baseUrl so the router path and any other caller share one instance per server. */
	private readonly _runtimes = new Map<string, OllamaRuntime>();
	/** Lazy, cached by model+baseUrl so the router and `/models` share one sidecar handle per HF model. */
	private readonly _transformersRuntimes = new Map<string, TransformersRuntime>();
	/** Lazy, cached (not baseUrl-keyed like the two above — pi's prism install is a single managed
	 * instance under agentDir, never an externally-configured server) so `/models add`, `/models
	 * stop`, `/models remove`, and the readiness gate below all share the SAME instance and can
	 * reliably reattach to a process this session started (`stop()`/`isRunning()` rely on in-memory
	 * child-process state). */
	private _prismLlamaCppRuntime: PrismLlamaCppRuntime | undefined;
	/** Server URLs confirmed reachable THIS session — skips the health-check round trip on every
	 * local-routed turn once warm. Keyed the same way as _runtimes. */
	private readonly _confirmedUp = new Set<string>();
	/** All live runtime adapters participate in one session-wide residency view. */
	private readonly _residencyAdapters = new Map<string, RuntimeResidencyAdapter>();
	private readonly _recentEvictions: RuntimeEvictionRecord[] = [];
	/** Exact-model readiness generations. Reconcile aborts only removed models; retained work keeps its fence. */
	private readonly _runtimeOperationFences = new Map<string, AbortController>();
	/** Exact provider/server/model readiness shares detection, residency, download, and publication. */
	private readonly _readiness = new KeyedSingleFlight<LocalRuntimeReadiness>();

	private readonly deps: LocalRuntimeControllerDeps;

	constructor(deps: LocalRuntimeControllerDeps) {
		this.deps = deps;
	}

	/**
	 * Shared {@link OllamaRuntime} for a given server, lazily created and cached by baseUrl so every
	 * caller — the router's readiness gate below and any host UI's own model-lifecycle commands
	 * (e.g. `/models`) — sees and can stop the SAME pi-managed process instead of each tracking its
	 * own untracked child.
	 */
	getLocalRuntime(baseUrl?: string): OllamaRuntime {
		const key = baseUrl ?? "default";
		let runtime = this._runtimes.get(key);
		if (!runtime) {
			runtime = new OllamaRuntime({ agentDir: this.deps.agentDir, baseUrl, deps: this.deps.localRuntimeDeps });
			this._runtimes.set(key, runtime);
		}
		return runtime;
	}

	getTransformersRuntime(modelId: string, baseUrl?: string): TransformersRuntime {
		const resolvedBaseUrl = baseUrl?.replace(/\/$/, "") ?? resolveTransformersBaseUrl(modelId);
		const key = this._transformersRuntimeKey(modelId, resolvedBaseUrl);
		let runtime = this._transformersRuntimes.get(key);
		if (!runtime) {
			runtime = new TransformersRuntime({
				agentDir: this.deps.agentDir,
				modelId,
				baseUrl: resolvedBaseUrl,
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

	/** models.json registers a local model's baseUrl as `<server>/v1` (OpenAI-compat); the runtime's
	 * own health/boot endpoints are on the Ollama-native server root. */
	deriveOllamaServerUrl(modelBaseUrl: string): string {
		return modelBaseUrl.replace(/\/v1\/?$/, "");
	}

	private deriveOpenAICompatServerUrl(modelBaseUrl: string): string {
		return modelBaseUrl.replace(/\/v1\/?$/, "");
	}

	private isManagedLocalProvider(provider: string): boolean {
		return provider === OLLAMA_PROVIDER || provider === HF_TRANSFORMERS_PROVIDER;
	}

	/** Ollama/Transformers (provider-scoped) OR a pi-registered prism llama.cpp model (id-scoped —
	 * see {@link isPiManagedPrismLlamaCppModel}, which never matches a user's own hand-configured
	 * `llama-cpp` entry such as the built-in `llama-cpp/local` catalog model). */
	private isManagedLocalModel(model: Model<Api>): boolean {
		if (this.isManagedLocalProvider(model.provider)) return isLoopbackModelEndpoint(model.baseUrl);
		return isPiManagedPrismLlamaCppModel(model);
	}

	/** Three-way readiness dispatch shared by ensureIsolatedModelReady/ensureForegroundModelReady/
	 * ensureRouteModelReady — one place to add a new managed-local kind instead of tripling a ternary. */
	private async ensureManagedLocalReadiness(model: Model<Api>): Promise<LocalRuntimeReadiness> {
		if (model.provider === OLLAMA_PROVIDER) {
			if (this.deps.isRuntimeDisabled?.("ollama")) {
				return { ready: false, reason: "runtime disabled: ollama is disabled by operator settings" };
			}
			return this.ensureLocalModelReady(model);
		}
		if (model.provider === HF_TRANSFORMERS_PROVIDER) {
			if (this.deps.isRuntimeDisabled?.("transformers")) {
				return { ready: false, reason: "runtime disabled: transformers is disabled by operator settings" };
			}
			return this.ensureTransformersModelReady(model);
		}
		if (this.deps.isRuntimeDisabled?.("llamacpp")) {
			return { ready: false, reason: "runtime disabled: llama.cpp / prism is disabled by operator settings" };
		}
		return this.ensurePrismLlamaCppModelReady(model);
	}

	/** Consent-gated install dispatch, paired with {@link ensureManagedLocalReadiness}. Prism
	 * llama.cpp has no consent step here: unlike Ollama's #31 first-run "install the binary?" and
	 * Transformers' "install the runtime?" prompts (which handle a runtime that was NEVER installed),
	 * a prism model only reaches this gate after a prior `/models add` already installed the runtime
	 * and the curated-menu pick already WAS the consent (same doctrine as the Transformers
	 * precedent) — a later self-heal (re-download a missing file, restart a dead server) is
	 * maintaining an install the user already approved, not a fresh one needing to be asked again. */
	private async maybeInstallManagedLocalOnConsent(
		model: Model<Api>,
		readiness: LocalRuntimeReadiness,
	): Promise<LocalRuntimeInstallReadiness> {
		if (model.provider === OLLAMA_PROVIDER) return this.maybeInstallOllamaOnConsent(model, readiness);
		if (model.provider === HF_TRANSFORMERS_PROVIDER) return this.maybeInstallTransformersOnConsent(model, readiness);
		return readiness;
	}

	/**
	 * ALWAYS scoped to both the server AND the exact model — never bare `serverUrl`. A single Ollama
	 * (or prism) server can host several models, and a serverUrl-only key let the FIRST model
	 * confirmed on a server silently wave through every other model requested on that same server:
	 * the cache hit at {@link ensureLocalModelReady}/{@link ensurePrismLlamaCppModelReady} short-
	 * circuits BEFORE the installed-model check and the residency arbiter run, so a genuinely missing
	 * model surfaced as a raw runtime error instead of `model_missing_on_server`, and residency
	 * bookkeeping silently skipped a model it never actually admitted. Provider is also part of the
	 * identity: adapters may expose the same model id and URL with different lifecycle semantics.
	 */
	private confirmationKey(model: Model<Api>, serverUrl: string): string {
		return `${model.provider}\0${serverUrl}\0${model.id}`;
	}

	private invalidateIfLastCallFailed(model: Model<Api>, serverUrl: string): void {
		const lastAssistant = this.deps.getLastAssistantMessage();
		if (
			lastAssistant?.stopReason === "error" &&
			lastAssistant.provider === model.provider &&
			lastAssistant.model === model.id
		) {
			this._confirmedUp.delete(this.confirmationKey(model, serverUrl));
		}
	}

	private unconfirmedKey(model: Model<Api>, serverUrl: string): string {
		const key = this.confirmationKey(model, serverUrl);
		this.invalidateIfLastCallFailed(model, serverUrl);
		return this._confirmedUp.has(key) ? "" : key;
	}

	private captureRuntimeOperation(model: Model<Api>, serverUrl: string): RuntimeOperationFence {
		const key = this.confirmationKey(model, serverUrl);
		let controller = this._runtimeOperationFences.get(key);
		if (!controller || controller.signal.aborted) {
			controller = new AbortController();
			this._runtimeOperationFences.set(key, controller);
		}
		return { key, controller };
	}

	private beginRuntimeReadiness(model: Model<Api>, serverUrl: string): RuntimeReadinessOperation | undefined {
		const confirmedKey = this.unconfirmedKey(model, serverUrl);
		if (!confirmedKey) return undefined;
		return { confirmedKey, fence: this.captureRuntimeOperation(model, serverUrl) };
	}

	private isRuntimeOperationCurrent(fence: RuntimeOperationFence): boolean {
		return !fence.controller.signal.aborted && this._runtimeOperationFences.get(fence.key) === fence.controller;
	}

	private trackRuntimeOperation(fence: RuntimeOperationFence, ownsRuntime: () => boolean): () => boolean {
		return () => this.isRuntimeOperationCurrent(fence) && ownsRuntime();
	}

	private publishRuntimeReady(confirmedKey: string, isCurrent: () => boolean): boolean {
		if (!isCurrent()) return false;
		this._confirmedUp.add(confirmedKey);
		return true;
	}

	private reconciledReadiness(): { ready: false; reason: string } {
		return { ready: false, reason: RUNTIME_RECONCILED_REASON };
	}

	private refusedResidency(result: { reason?: string }): { ready: false; reason: string } {
		return { ready: false, reason: result.reason ?? "residency_refused" };
	}

	private async confirmManagedRuntimeInstall(
		ui: ExtensionUIContext,
		title: string,
		message: string,
	): Promise<boolean> {
		this.deps.emit({ type: "routing_end" });
		try {
			return await ui.confirm(title, message, { timeout: OLLAMA_INSTALL_CONFIRM_TIMEOUT_MS });
		} finally {
			this.deps.emit({ type: "routing_start" });
		}
	}

	private ollamaResidencyAdapterId(serverUrl: string): string {
		return `ollama:${serverUrl}`;
	}

	private transformersResidencyAdapterId(modelId: string, serverUrl: string): string {
		return `transformers:${modelId}:${serverUrl}`;
	}

	private deleteResidencyAdapter(adapterId: string, adapter: RuntimeResidencyAdapter): void {
		if (this._residencyAdapters.get(adapterId) === adapter) this._residencyAdapters.delete(adapterId);
	}

	private async ensureResidentWithAdapter(
		model: Model<Api>,
		adapterId: string,
		adapter: RuntimeResidencyAdapter,
		bytes: number,
		fence: RuntimeOperationFence,
		ownsRuntime: () => boolean,
	): Promise<{ ok: boolean; reason?: string }> {
		const isCurrent = this.trackRuntimeOperation(fence, ownsRuntime);
		if (!isCurrent()) return { ok: false, reason: RUNTIME_RECONCILED_REASON };
		this._residencyAdapters.set(adapterId, adapter);
		const arbiter = this.createResidencyArbiter();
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
				fence.controller.signal,
			);
			this.recordEvictions(plan.evict, model.id, nowMs, adapterId);
			if (!isCurrent()) {
				this.deleteResidencyAdapter(adapterId, adapter);
				return { ok: false, reason: RUNTIME_RECONCILED_REASON };
			}
			return plan.status === "fits" ? { ok: true } : { ok: false, reason: `residency_refused:${plan.reason}` };
		} catch (error) {
			if (!isCurrent()) {
				this.deleteResidencyAdapter(adapterId, adapter);
				return { ok: false, reason: RUNTIME_RECONCILED_REASON };
			}
			return { ok: false, reason: `residency_error:${error instanceof Error ? error.message : String(error)}` };
		}
	}

	private async ensureOllamaResident(
		model: Model<Api>,
		runtime: OllamaRuntime,
		fence: RuntimeOperationFence,
		knownSizeBytes?: number,
	): Promise<{ ok: boolean; reason?: string }> {
		let bytes = knownSizeBytes ?? 0;
		if (knownSizeBytes === undefined) {
			try {
				const installed = await runtime.list();
				bytes = installed.find((entry) => matchesInstalledLocalModel(model.id, entry.name))?.sizeBytes ?? 0;
			} catch {
				// Residency is best-effort; a list failure falls back to a zero-byte admission request.
			}
		}
		const serverUrl = this.deriveOllamaServerUrl(model.baseUrl);
		const adapterId = this.ollamaResidencyAdapterId(serverUrl);
		return this.ensureResidentWithAdapter(
			model,
			adapterId,
			new OllamaRuntimeResidencyAdapter(adapterId, runtime),
			bytes,
			fence,
			() => this._runtimes.get(serverUrl) === runtime,
		);
	}

	private async ensureTransformersResident(
		model: Model<Api>,
		runtime: TransformersRuntime,
		fence: RuntimeOperationFence,
	): Promise<{ ok: boolean; reason?: string }> {
		const serverUrl = this.deriveOpenAICompatServerUrl(model.baseUrl);
		const adapterId = this.transformersResidencyAdapterId(model.id, serverUrl);
		return this.ensureResidentWithAdapter(
			model,
			adapterId,
			new TransformersRuntimeResidencyAdapter(adapterId, runtime, model.id, 0),
			0,
			fence,
			() => this._transformersRuntimes.get(this._transformersRuntimeKey(model.id, serverUrl)) === runtime,
		);
	}

	private createResidencyArbiter(): RuntimeResidencyArbiter {
		return new RuntimeResidencyArbiter({
			budgetBytes: Math.floor(totalmem() * 0.85),
			adapters: [...this._residencyAdapters.values()],
		});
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

	/**
	 * Readiness gate for every isolated/background completion. Unlike the foreground route gate it
	 * never prompts or changes tiers: lanes either use the configured model or fail visibly.
	 */
	async ensureIsolatedModelReady(model: Model<Api>): Promise<void> {
		if (!this.isManagedLocalModel(model)) return;
		const readiness = await this.ensureManagedLocalReadiness(model);
		if (readiness.ready) return;
		const guide = readiness.installGuide?.length ? `\n${readiness.installGuide.join("\n")}` : "";
		throw new Error(
			`Managed local model ${this.deps.formatModel(model)} is unavailable for isolated execution (${readiness.reason}).${guide}`,
		);
	}

	/**
	 * Readiness gate for a manually selected/default foreground model when no router route owns the
	 * turn. Interactive sessions may offer the same managed-install consent as routed turns; the
	 * selected model is never silently replaced.
	 */
	async ensureForegroundModelReady(model: Model<Api>): Promise<void> {
		if (!this.isManagedLocalModel(model)) return;
		let readiness: LocalRuntimeInstallReadiness = await this.ensureManagedLocalReadiness(model);
		if (!readiness.ready) {
			readiness = await this.maybeInstallManagedLocalOnConsent(model, readiness);
		}
		if (readiness.ready) return;
		const detail = readiness.installAttemptError ?? readiness.installGuide?.join("\n") ?? readiness.reason;
		throw new Error(`Managed local model ${this.deps.formatModel(model)} is unavailable: ${detail}`);
	}

	/**
	 * Ensure a routed managed-local model is actually reachable before the turn calls it. No-op (and
	 * free) for non-local/API models. Caches a "confirmed up this session" flag per server (and per
	 * Transformers model) so steady-state routing pays the health-check round trip once; invalidated
	 * above when a prior local call failed so a dead sidecar gets re-detected instead of trusted.
	 */
	ensureLocalModelReady(model: Model<Api>): Promise<{ ready: boolean; reason: string; installGuide?: string[] }> {
		if (model.provider !== OLLAMA_PROVIDER) {
			return Promise.resolve({ ready: true, reason: "not_local" });
		}
		if (!isLoopbackModelEndpoint(model.baseUrl)) {
			return Promise.resolve({ ready: true, reason: "remote_external_server" });
		}
		const serverUrl = this.deriveOllamaServerUrl(model.baseUrl);
		return this._readiness.run(this.confirmationKey(model, serverUrl), () =>
			this.ensureLocalModelReadyTransaction(model, serverUrl),
		);
	}

	private async ensureLocalModelReadyTransaction(
		model: Model<Api>,
		serverUrl: string,
	): Promise<LocalRuntimeReadiness> {
		const operation = this.beginRuntimeReadiness(model, serverUrl);
		if (!operation) return { ready: true, reason: "confirmed_up_cached" };
		const { confirmedKey, fence } = operation;
		const runtime = this.getLocalRuntime(serverUrl);
		const isCurrent = this.trackRuntimeOperation(fence, () => this._runtimes.get(serverUrl) === runtime);
		const status = await runtime.detect();
		if (!isCurrent()) return this.reconciledReadiness();
		if (status.serverUp) {
			// Server ownership is not a capability boundary. Reuse a configured user/system server
			// when it exposes the requested model; this preserves its accelerator settings and warm
			// cache instead of forcing a slower duplicate Pi-owned process/store.
			const installedEntry = status.serverModels.find((entry) => matchesInstalledLocalModel(model.id, entry.name));
			if (!installedEntry) {
				return {
					ready: false,
					reason: `model_missing_on_server:${model.id}:${status.activeStore?.path ?? "external/unknown"}`,
				};
			}
			const resident = await this.ensureOllamaResident(model, runtime, fence, installedEntry.sizeBytes);
			if (!resident.ok) return this.refusedResidency(resident);
			if (!this.publishRuntimeReady(confirmedKey, isCurrent)) return this.reconciledReadiness();
			return {
				ready: true,
				reason: status.managedByPi ? "already_running_managed" : "already_running_configured_server",
			};
		}
		if (!status.binaryPath) {
			return { ready: false, reason: "binary_missing", installGuide: runtime.installGuide() };
		}
		const started = await runtime.start();
		if (!isCurrent()) {
			if (started.started) runtime.stop();
			return this.reconciledReadiness();
		}
		if (started.started) {
			let installedEntry: { name: string; sizeBytes: number } | undefined;
			try {
				const installed = await runtime.list();
				if (!isCurrent()) {
					runtime.stop();
					return this.reconciledReadiness();
				}
				installedEntry = installed.find((entry) => matchesInstalledLocalModel(model.id, entry.name));
			} catch (error) {
				runtime.stop();
				if (!isCurrent()) return this.reconciledReadiness();
				return {
					ready: false,
					reason: `model_list_failed_after_start:${error instanceof Error ? error.message : String(error)}`,
				};
			}
			if (!installedEntry) {
				runtime.stop();
				return { ready: false, reason: `model_missing_on_started_server:${model.id}` };
			}
			const resident = await this.ensureOllamaResident(model, runtime, fence, installedEntry.sizeBytes);
			if (!resident.ok) {
				runtime.stop();
				return this.refusedResidency(resident);
			}
			if (!this.publishRuntimeReady(confirmedKey, isCurrent)) {
				runtime.stop();
				return this.reconciledReadiness();
			}
		}
		return { ready: started.started, reason: started.reason };
	}

	ensureTransformersModelReady(
		model: Model<Api>,
	): Promise<{ ready: boolean; reason: string; installGuide?: string[] }> {
		if (model.provider !== HF_TRANSFORMERS_PROVIDER) {
			return Promise.resolve({ ready: true, reason: "not_transformers" });
		}
		if (!isLoopbackModelEndpoint(model.baseUrl)) {
			return Promise.resolve({ ready: true, reason: "remote_external_server" });
		}
		const serverUrl = this.deriveOpenAICompatServerUrl(model.baseUrl);
		return this._readiness.run(this.confirmationKey(model, serverUrl), () =>
			this.ensureTransformersModelReadyTransaction(model, serverUrl),
		);
	}

	private async ensureTransformersModelReadyTransaction(
		model: Model<Api>,
		serverUrl: string,
	): Promise<LocalRuntimeReadiness> {
		const operation = this.beginRuntimeReadiness(model, serverUrl);
		if (!operation) return { ready: true, reason: "confirmed_up_cached" };
		const { confirmedKey, fence } = operation;
		const runtime = this.getTransformersRuntime(model.id, serverUrl);
		const runtimeKey = this._transformersRuntimeKey(model.id, serverUrl);
		const isCurrent = this.trackRuntimeOperation(fence, () => this._transformersRuntimes.get(runtimeKey) === runtime);
		const status = await runtime.detect();
		if (!isCurrent()) return this.reconciledReadiness();
		if (status.serverUp) {
			const resident = await this.ensureTransformersResident(model, runtime, fence);
			if (!resident.ok) return this.refusedResidency(resident);
			if (!this.publishRuntimeReady(confirmedKey, isCurrent)) return this.reconciledReadiness();
			return { ready: true, reason: "already_running" };
		}
		if (!status.runtimeInstalled) {
			return { ready: false, reason: "runtime_missing", installGuide: runtime.installGuide() };
		}
		const started = await runtime.start();
		if (!isCurrent()) {
			if (started.started || started.reason === "already_running") runtime.stop();
			return this.reconciledReadiness();
		}
		if (started.started || started.reason === "already_running") {
			const resident = await this.ensureTransformersResident(model, runtime, fence);
			if (!resident.ok) {
				if (resident.reason === RUNTIME_RECONCILED_REASON) runtime.stop();
				return this.refusedResidency(resident);
			}
			if (!this.publishRuntimeReady(confirmedKey, isCurrent)) {
				runtime.stop();
				return this.reconciledReadiness();
			}
			return { ready: true, reason: started.reason };
		}
		return { ready: false, reason: started.reason };
	}

	/**
	 * Readiness gate for a pi-registered prism llama.cpp model (Bonsai-27B) — "usable when needed",
	 * not "served once at install time": healthy at its registered baseUrl -> proceed (no downloads,
	 * no spawn); not healthy -> re-verify BOTH GGUF files exist on disk, re-downloading any missing
	 * one, then serve with the vision projector ALWAYS attached (see
	 * {@link ensurePrismModelFilesThenServe} — the sole path allowed to call `runtime.serve()` for
	 * this model) -> proceed; any stage fails -> the turn fails with that stage's error and
	 * llama-server is never spawned half-configured. No consent dialog here (contrast
	 * maybeInstallOllamaOnConsent/maybeInstallTransformersOnConsent) — see
	 * maybeInstallManagedLocalOnConsent's doc comment for why. Reuses the model's already-registered
	 * `contextWindow` for a re-serve rather than re-deriving from current host RAM, so a restarted
	 * server can never end up with a different served context than the rest of the session (e.g.
	 * compaction) already assumes.
	 */
	private ensurePrismLlamaCppModelReady(
		model: Model<Api>,
	): Promise<{ ready: boolean; reason: string; installGuide?: string[] }> {
		if (!isPiManagedPrismLlamaCppModel(model)) {
			return Promise.resolve({ ready: true, reason: "not_pi_managed_llama_cpp" });
		}
		const serverUrl = this.deriveOpenAICompatServerUrl(model.baseUrl);
		return this._readiness.run(this.confirmationKey(model, serverUrl), () =>
			this.ensurePrismLlamaCppModelReadyTransaction(model, serverUrl),
		);
	}

	private async ensurePrismLlamaCppModelReadyTransaction(
		model: Model<Api>,
		serverUrl: string,
	): Promise<LocalRuntimeReadiness> {
		const fence = this.captureRuntimeOperation(model, serverUrl);
		const runtime = this.getPrismLlamaCppRuntime();
		const isCurrent = this.trackRuntimeOperation(fence, () => this._prismLlamaCppRuntime === runtime);
		const probe = await probePrismLlamaCppServer(serverUrl, model.id, this.deps.prismLlamaCppDeps?.fetchFn);
		if (!isCurrent()) return this.reconciledReadiness();
		if (probe.status === "matching") {
			return { ready: true, reason: "already_running" };
		}
		if (probe.status === "conflict") {
			if (!runtime.isRunning() || !runtime.stop().stopped) {
				return {
					ready: false,
					reason: `server_model_conflict:${probe.servedModelIds.join(",") || "unknown"}`,
				};
			}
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
			{ port: PRISM_LLAMACPP_SERVE_PORT, numCtx: model.contextWindow },
			() => {},
		);
		if (!isCurrent()) {
			runtime.stop();
			return this.reconciledReadiness();
		}
		if (!served.ok) {
			return { ready: false, reason: `${served.stage}:${served.error}` };
		}
		return { ready: true, reason: "started" };
	}

	/**
	 * #31: the ONE case a routed local model's unreadiness can be fixed automatically is a missing
	 * ollama binary — an unreachable server can't be helped by installing, so that reason is left to
	 * the graceful-fallback warning below unchanged. Only offered when there's an interactive UI to
	 * ask through: headless/RPC/print sessions have no UI context and fall straight through, same as
	 * declining or timing out (both resolve confirm() to false). Reverses "pi never runs installers
	 * itself" specifically for this one path — the user is asked first, the download is pi's own
	 * (never curl|sh), and it lands in pi's own runtimes dir (see OllamaRuntime.installManaged).
	 *
	 * Pauses/resumes the routing working-indicator around the confirm dialog itself (re-emitting
	 * routing_end/routing_start — both already idempotent, see interactive-mode.ts's handlers) so an
	 * animated spinner doesn't fight a dialog the user is trying to read and answer; the indicator
	 * comes back for the download/extract that follows a "yes", which is genuine processing feedback.
	 */
	private async maybeInstallOllamaOnConsent(
		model: Model<Api>,
		readiness: LocalRuntimeReadiness,
	): Promise<LocalRuntimeInstallReadiness> {
		const ui = this.deps.getUIContext();
		if (!ui || readiness.ready || readiness.reason !== "binary_missing") return readiness;

		const serverUrl = this.deriveOllamaServerUrl(model.baseUrl);
		const fence = this.captureRuntimeOperation(model, serverUrl);
		const modelLabel = this.deps.formatModel(model);
		const confirmed = await this.confirmManagedRuntimeInstall(
			ui,
			"Install Ollama?",
			`Ollama isn't installed, so the local model "${modelLabel}" can't run. Pi can download and ` +
				"install it now (a large one-time download, possibly over 1 GB depending on your platform) " +
				"into its own runtimes folder — never curl|sh, never touching anything outside pi's own " +
				"directory. Install it now?",
		);
		if (!confirmed) return readiness;
		if (!this.isRuntimeOperationCurrent(fence)) return this.reconciledReadiness();

		const runtime = this.getLocalRuntime(serverUrl);
		const isCurrent = this.trackRuntimeOperation(fence, () => this._runtimes.get(serverUrl) === runtime);
		let installResult: { ok: boolean; error?: string };
		try {
			installResult = await runtime.installManaged((status) => ui.setStatus("ollama-install", status));
		} finally {
			ui.setStatus("ollama-install", undefined);
		}
		if (!isCurrent()) return this.reconciledReadiness();
		if (!installResult.ok) {
			return { ready: false, reason: "install_failed", installAttemptError: installResult.error };
		}
		return this.ensureLocalModelReady(model);
	}

	private async maybeInstallTransformersOnConsent(
		model: Model<Api>,
		readiness: LocalRuntimeReadiness,
	): Promise<LocalRuntimeInstallReadiness> {
		const ui = this.deps.getUIContext();
		if (!ui || readiness.ready || readiness.reason !== "runtime_missing") return readiness;

		const serverUrl = this.deriveOpenAICompatServerUrl(model.baseUrl);
		const fence = this.captureRuntimeOperation(model, serverUrl);
		const modelLabel = this.deps.formatModel(model);
		const confirmed = await this.confirmManagedRuntimeInstall(
			ui,
			"Install Transformers runtime?",
			`The Hugging Face model "${modelLabel}" needs a pi-managed Python venv with Transformers ` +
				"and CPU PyTorch before it can run. Pi will install those packages into its own runtimes " +
				"folder, download the model into a pi-owned Hugging Face cache, and leave system Python, " +
				"your Ollama models, and your user HF cache untouched. Install it now?",
		);
		if (!confirmed) return readiness;
		if (!this.isRuntimeOperationCurrent(fence)) return this.reconciledReadiness();

		const runtime = this.getTransformersRuntime(model.id, serverUrl);
		const runtimeKey = this._transformersRuntimeKey(model.id, serverUrl);
		const isCurrent = this.trackRuntimeOperation(fence, () => this._transformersRuntimes.get(runtimeKey) === runtime);
		let installResult: { ok: boolean; error?: string };
		try {
			installResult = await runtime.installManaged((status) => ui.setStatus("transformers-install", status));
		} finally {
			ui.setStatus("transformers-install", undefined);
		}
		if (!isCurrent()) return this.reconciledReadiness();
		if (!installResult.ok) {
			return { ready: false, reason: "install_failed", installAttemptError: installResult.error };
		}
		let downloadResult: { ok: boolean; error?: string };
		try {
			downloadResult = await runtime.downloadModel((status) => ui.setStatus("transformers-download", status));
		} finally {
			ui.setStatus("transformers-download", undefined);
		}
		if (!isCurrent()) return this.reconciledReadiness();
		if (!downloadResult.ok) {
			return { ready: false, reason: "download_failed", installAttemptError: downloadResult.error };
		}
		return this.ensureTransformersModelReady(model);
	}

	/**
	 * Router-swap gate (#27): a turn routed to a local model (any tier, including an executor-direct
	 * route — both carry tier "cheap") must not dead-end the turn just because ollama isn't up.
	 * Never a SILENT swap: every fallback is announced in a warning that states (i) the local model
	 * was unavailable and WHY — binary missing surfaces the install guide inline; any other reason
	 * gets a "check that ollama is running" hint — and (ii) which tier is now handling the turn, so
	 * the cost shift is never a surprise. Escalates cheap -> medium -> expensive, skipping any
	 * unconfigured intermediate tier, reusing the router's own existing "model unavailable"
	 * resolution (resolveConfiguredTierModel) rather than inventing a new fallback mechanism.
	 * Escalation is bounded: tier strictly increases each hop, so it terminates within two hops.
	 *
	 * Before the warning/escalation below: #31's consent gate gets one shot at fixing a missing
	 * binary interactively (see maybeInstallOllamaOnConsent) — declining, timing out, running
	 * headless, or the install attempt itself failing all fall through here unchanged, just with an
	 * honest reason (an install that failed is worded as a failed install, not re-labeled as if
	 * nothing was ever tried).
	 */
	async ensureRouteModelReady(
		resolved: { decision: RouteDecision; model: Model<Api> } | undefined,
	): Promise<{ decision: RouteDecision; model: Model<Api> } | undefined> {
		let current = resolved;
		while (current && this.isManagedLocalModel(current.model)) {
			let readiness: LocalRuntimeInstallReadiness = await this.ensureManagedLocalReadiness(current.model);
			if (!readiness.ready) {
				readiness = await this.maybeInstallManagedLocalOnConsent(current.model, readiness);
			}
			if (readiness.ready) return current;

			// Walk the remaining tiers in order (never back down to cheap) and take the first one that
			// actually resolves — an unconfigured intermediate tier (e.g. no mediumModel set) must be
			// skipped, not treated as "no fallback available".
			const startIndex = MODEL_ROUTER_TIER_ORDER.indexOf(current.decision.tier as "cheap" | "medium" | "expensive");
			let escalated: { tier: "medium" | "expensive"; model: Model<Api> } | undefined;
			for (let i = startIndex + 1; startIndex !== -1 && i < MODEL_ROUTER_TIER_ORDER.length; i++) {
				const tier = MODEL_ROUTER_TIER_ORDER[i] as "medium" | "expensive";
				const model = this.deps.resolveConfiguredTierModel(tier);
				if (model) {
					escalated = { tier, model };
					break;
				}
			}

			const modelLabel = this.deps.formatModel(current.model);
			const localRuntimeName =
				current.model.provider === OLLAMA_PROVIDER
					? "ollama"
					: current.model.provider === HF_TRANSFORMERS_PROVIDER
						? "Transformers"
						: "prism llama.cpp";
			const wrongStore = parseWrongOllamaStoreReason(readiness.reason);
			const whyText = readiness.installAttemptError
				? `pi tried to install it just now, but the install attempt failed: ${readiness.installAttemptError}`
				: readiness.installGuide
					? [
							current.model.provider === OLLAMA_PROVIDER
								? "the ollama binary is not installed."
								: "the pi-managed Transformers runtime is not installed.",
							...readiness.installGuide,
						].join("\n")
					: wrongStore
						? `an Ollama server is already running with store ${wrongStore.activePath} (${wrongStore.modelCount} model(s)); pi's owned store is ${wrongStore.ownedPath}. Stop the other server or run /models import, then retry.`
						: current.model.provider === OLLAMA_PROVIDER
							? `its ${localRuntimeName} server is not reachable (${readiness.reason}) — check that ollama is running.`
							: `its ${localRuntimeName} server is not reachable (${readiness.reason}) — check that the runtime is running.`;
			const fallbackText = escalated
				? `Falling back to the ${escalated.tier} tier for this turn.`
				: "No other tier is configured — falling back to the session's default model.";
			this.deps.emit({
				type: "warning",
				message: `Local model "${modelLabel}" is unavailable: ${whyText}\n${fallbackText}`,
			});

			if (!escalated) return undefined; // no higher tier resolves — caller falls back to the session default
			current = {
				model: escalated.model,
				decision: {
					...current.decision,
					tier: escalated.tier,
					fallbackFrom: current.decision.tier,
					reasonCode: "local_model_not_ready_fallback",
					reasons: [
						...current.decision.reasons,
						`Local model not ready (${readiness.reason}); escalated to ${escalated.tier}`,
					],
					model: this.deps.formatModel(escalated.model),
				},
			};
		}
		return current;
	}

	/**
	 * Stop every pi-spawned local runtime (Ollama, Transformers, prism llama.cpp) that no longer
	 * backs any model in `eligibleModels` — the caller's post-reload/profile-switch configuration
	 * (typically: the foreground model plus whatever the model router's tiers still resolve to).
	 * Called by the reload path so a local model dropped from the live configuration doesn't leave
	 * its child process running untracked for the rest of the process lifetime.
	 *
	 * Never touches a server this session merely DETECTED (a user/system-run Ollama server, or any
	 * server that was already up when first probed): {@link OllamaRuntime.stop}/
	 * {@link TransformersRuntime.stop}/{@link PrismLlamaCppRuntime.stop} already no-op unless the
	 * instance holds a live pi-spawned child-process handle (see each class's own `stop()`), so
	 * calling `stop()` unconditionally on every cached instance below is safe by construction — it
	 * can never kill a process pi didn't start.
	 *
	 * Never stops a runtime still backing an eligible model. Eligibility is checked at the SAME
	 * granularity each map is keyed at: `_runtimes` is keyed by Ollama serverUrl (one server can host
	 * several models), so it survives as long as ANY eligible model still points at that server;
	 * `_transformersRuntimes` is keyed by (modelId, serverUrl) — one runtime per model, so eligibility
	 * is exact; the prism runtime is a single pi-owned instance that survives while ANY eligible model
	 * is pi-managed prism.
	 *
	 * The `_confirmedUp` cache is pruned separately, in ONE pass over every provider: since
	 * `confirmationKey` is uniformly `${provider}\0${serverUrl}\0${model.id}` across every provider, a single
	 * eligible-keys set built the same way covers all three providers. This also correctly drops a
	 * model's stale confirmation even when its SERVER survives (e.g. two Ollama models on one server,
	 * only one still eligible) — a case the coarser per-server runtime eviction above can't see on
	 * its own.
	 */
	reconcile(eligibleModels: readonly Model<Api>[]): void {
		// Fence removed exact-model operations before any runtime is stopped. A continuation resuming
		// from an earlier await then observes cancellation before it can start, evict, or publish.
		const eligibleConfirmationKeys = new Set(
			eligibleModels
				.filter((model) => this.isManagedLocalModel(model))
				.map((model) => this.confirmationKey(model, this.deriveOllamaServerUrl(model.baseUrl))),
		);
		for (const [key, controller] of this._runtimeOperationFences) {
			if (eligibleConfirmationKeys.has(key)) continue;
			controller.abort(new Error(RUNTIME_RECONCILED_REASON));
			this._readiness.retire(key);
			this._runtimeOperationFences.set(key, new AbortController());
		}

		const eligibleOllamaServers = new Set(
			eligibleModels
				.filter((model) => model.provider === OLLAMA_PROVIDER && isLoopbackModelEndpoint(model.baseUrl))
				.map((model) => this.deriveOllamaServerUrl(model.baseUrl)),
		);
		for (const [serverUrl, runtime] of this._runtimes) {
			if (eligibleOllamaServers.has(serverUrl)) continue;
			this._runtimes.delete(serverUrl);
			this._residencyAdapters.delete(this.ollamaResidencyAdapterId(serverUrl));
			this.stopRuntimeBestEffort(`Ollama runtime ${serverUrl}`, () => runtime.stop());
		}

		const eligibleTransformersRuntimeKeys = new Set(
			eligibleModels
				.filter((model) => model.provider === HF_TRANSFORMERS_PROVIDER && isLoopbackModelEndpoint(model.baseUrl))
				.map((model) => this._transformersRuntimeKey(model.id, this.deriveOllamaServerUrl(model.baseUrl))),
		);
		for (const [runtimeKey, runtime] of this._transformersRuntimes) {
			if (eligibleTransformersRuntimeKeys.has(runtimeKey)) continue;
			this._transformersRuntimes.delete(runtimeKey);
			this._residencyAdapters.delete(this.transformersResidencyAdapterId(runtime.modelId, runtime.baseUrl));
			this.stopRuntimeBestEffort(`Transformers runtime ${runtimeKey.replace("\0", "/")}`, () => runtime.stop());
		}

		if (this._prismLlamaCppRuntime && !eligibleModels.some((model) => isPiManagedPrismLlamaCppModel(model))) {
			const runtime = this._prismLlamaCppRuntime;
			this._prismLlamaCppRuntime = undefined;
			this.stopRuntimeBestEffort("prism llama.cpp runtime", () => runtime.stop());
		}

		// deriveOllamaServerUrl strips a trailing `/v1` regardless of provider (same body as the
		// private deriveOpenAICompatServerUrl it mirrors), so it's safe to reuse here for every
		// managed-local provider's baseUrl when building the confirmationKey-shaped eligible set.
		for (const key of this._confirmedUp) {
			if (!eligibleConfirmationKeys.has(key)) this._confirmedUp.delete(key);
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
