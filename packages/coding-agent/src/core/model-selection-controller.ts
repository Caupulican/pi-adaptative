/**
 * User-facing model + thinking-level selection.
 *
 * Extracted verbatim from agent-session.ts (god-file decomposition). Owns the manual/explicit model
 * switch and cycle paths and the thinking-level set/cycle/clamp — the deliberate human choices, as
 * opposed to the per-turn auto-routing owned by ModelRouterController. It mutates `agent.state.model`
 * / `agent.state.thinkingLevel` through deps and re-derives the capability-scoped tool surface, but the
 * session keeps the `model`/`thinkingLevel` GETTERS so the drive loop's reads are untouched. Model
 * choice is advisory-only: it warns on a bad-fit fitness probe or an oversized local model, never blocks.
 */

import { totalmem } from "node:os";
import { ANTIGRAVITY_EFFORT_ORDER, type Api, type Model } from "@caupulican/pi-ai";
import { clampThinkingLevel, getSupportedThinkingLevels, modelsAreEqual } from "@caupulican/pi-ai/models";
import type { Agent, ThinkingLevel } from "../kernel/index.ts";
import type { SessionManager } from "../kernel/node.ts";
import type { AgentSessionEvent, ModelCycleResult } from "./agent-session-contracts.ts";
import { DEFAULT_THINKING_LEVEL } from "./defaults.ts";
import type { ExtensionRunner } from "./extensions/index.ts";
import { interfaceText } from "./language/interface-text.ts";
import type { ModelCapabilityProfile } from "./model-capability.ts";
import type { ModelRegistry } from "./model-registry.ts";
import { antigravityGeminiEffortFamily } from "./models/antigravity-effort.ts";
import { FitnessStore } from "./models/fitness-store.ts";
import { OLLAMA_PROVIDER } from "./models/local-registration.ts";
import type { OllamaRuntime } from "./models/local-runtime.ts";
import { isLoopbackModelEndpoint } from "./models/model-endpoint.ts";
import { matchesInstalledLocalModel } from "./models/model-ref.ts";
import { isProbeAllFailed } from "./research/model-fitness.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface ModelSelectionControllerSettingsSource {
	getDefaultThinkingLevel(): ThinkingLevel | undefined;
	setDefaultModelAndProvider(provider: string, modelId: string): void;
	setDefaultThinkingLevel(level: ThinkingLevel): void;
}

/** Standard thinking levels (fallback set when the current model is unknown). */
const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high"];

export interface ModelSelectionControllerDeps {
	/**
	 * The session's model access: `pinned`, the session never leaves its model (`pinnedModel`) and a change to another is
	 * refused; `chargeMove`, a chosen move to a metered model is charged on the hosts' metered-move gates.
	 */
	modelAccess?(): { readonly pinned: boolean; chargeMove(model: Model<Api>): void };
	getAgent(): Agent;
	getModel(): Model<Api> | undefined;
	getThinkingLevel(): ThinkingLevel;
	getModelRegistry(): ModelRegistry;
	getSessionManager(): SessionManager;
	getSettingsManager(): ModelSelectionControllerSettingsSource;
	getExtensionRunner(): ExtensionRunner;
	getAgentDir(): string;
	/** Scoped models (--models flag), used by the cycle path. */
	getScopedModels(): Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }>;
	/** The user-requested active tool set, re-applied when the model's capability class changes. */
	getRequestedActiveToolNames(): string[] | undefined;
	getActiveToolNames(): string[];
	setActiveToolsByName(toolNames: string[], assertCurrent?: () => void): void;
	getModelCapabilityProfile(): ModelCapabilityProfile;
	/** Rebuild the base prompt after a live orchestration-level change without altering requested tools. */
	refreshBaseSystemPrompt(): void;
	/** Notify session observers of changes to the selected model and thinking level, and of warnings. */
	emit(event: AgentSessionEvent): void;
	/** Context-window-usage warning check (session-owned, compaction-adjacent). */
	checkContextWindowUsageWarning(): void;
	/** Resolve the Ollama server URL for a model base URL (local-runtime controller). */
	deriveOllamaServerUrl(modelBaseUrl: string): string;
	/** Local Ollama runtime for the given server URL (used for the oversized-model risk check). */
	getLocalRuntime(serverUrl: string): OllamaRuntime;
}

export class ModelSelectionController {
	private readonly deps: ModelSelectionControllerDeps;

	constructor(deps: ModelSelectionControllerDeps) {
		this.deps = deps;
	}

	private async _emitModelSelect(
		nextModel: Model<Api>,
		previousModel: Model<Api> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		if (modelsAreEqual(previousModel, nextModel)) return;
		this.deps.emit({ type: "model_select" });
		await this.deps.getExtensionRunner().emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	/**
	 * Set model directly.
	 * Validates that auth is configured, saves to session and settings.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(
		model: Model<Api>,
		options: { persistSettings?: boolean } = {},
		assertCurrent?: () => void,
	): Promise<void> {
		const previousModel = await this.deps.getSessionManager().queueMutation(() => {
			assertCurrent?.();
			const previousModel = this.deps.getModel();
			if (this.deps.modelAccess?.().pinned && previousModel && !modelsAreEqual(previousModel, model))
				throw new Error(
					interfaceText().sessions.model.pinned(
						`${previousModel.provider}/${previousModel.id}`,
						`${model.provider}/${model.id}`,
					),
				);
			if (!this.deps.getModelRegistry().hasConfiguredAuth(model)) {
				throw new Error(`No API key for ${model.provider}/${model.id}`);
			}

			const persistSettings = options.persistSettings ?? true;
			const thinkingLevel = this._getThinkingLevelForModelSwitch();
			this.applyModel(model);
			if (persistSettings) {
				this.deps.getSettingsManager().setDefaultModelAndProvider(model.provider, model.id);
			}

			// Re-clamp thinking level for new model's capabilities
			this.setThinkingLevel(thinkingLevel, { persistSettings });
			this._resyncToolSurfaceForModel(assertCurrent);
			return previousModel;
		});

		await this._emitModelSelect(model, previousModel, "set");
		this.deps.checkContextWindowUsageWarning();
		await this._warnIfManualModelChoiceIsRisky(model);
	}

	/**
	 * The session moves to `model`, the one path every applied move takes: a metered one is charged on the hosts' gates
	 * first (`chargeMove`, which reads what it charges before the model changes and is never refused), then it is set and
	 * recorded on the branch.
	 */
	applyModel(model: Model<Api>): void {
		this.deps.getSessionManager().assertMutationReady();
		this.deps.modelAccess?.().chargeMove(model);
		this.deps.getAgent().state.model = model;
		this.deps.getSessionManager().appendModelChange(model.provider, model.id);
	}

	private _resyncToolSurfaceForModel(assertCurrent?: () => void): void {
		// Re-derive the model-capability tool surface for the new model (restores the full requested
		// set when moving small -> large, reduces it when moving large -> small). Every switch path,
		// including model cycling and RPC commands that delegate to it, must pass through this seam.
		const requestedActiveToolNames = this.deps.getRequestedActiveToolNames();
		if (requestedActiveToolNames) {
			const before = this.deps.getActiveToolNames().join(",");
			this.deps.setActiveToolsByName(requestedActiveToolNames, assertCurrent);
			const capability = this.deps.getModelCapabilityProfile();
			if (capability.class !== "full" && this.deps.getActiveToolNames().join(",") !== before) {
				this.deps.emit({
					type: "warning",
					message: `Small-context model detected (${capability.contextWindow ?? "unknown"} tokens, class '${capability.class}'): active tools reduced to [${this.deps.getActiveToolNames().join(", ")}]; background lanes ${capability.backgroundLanesEnabled ? "enabled" : "disabled"}.`,
				});
			}
		}
	}

	/**
	 * Manual model choice is a deliberate human decision, not an auto-adoption flow — it is
	 * ADVISORY ONLY: warn on evidence the model is a bad fit, but never block and never prompt
	 * (print/RPC modes only ever see plain warning text through the existing `warning` event, the
	 * same channel `_checkContextWindowUsageWarning` above uses). Two independent checks, both
	 * best-effort:
	 *  - a recorded all-lanes-failed fitness probe on THIS host (see `isProbeAllFailed`);
	 *  - for an Ollama-served local model, weights that exceed ~90% of total system memory, which
	 *    is the exact failure the OOM report reproduced (llama-server needs the whole model resident).
	 */
	private async _warnIfManualModelChoiceIsRisky(model: Model<Api>): Promise<void> {
		const canonicalRef = `${model.provider}/${model.id}`;
		try {
			const fitness = FitnessStore.forAgentDir(this.deps.getAgentDir())
				.getForHost()
				.find((entry) => entry.model === canonicalRef);
			if (fitness && isProbeAllFailed(fitness.report)) {
				this.deps.emit({
					type: "warning",
					message: `${canonicalRef} failed its fitness probe on all surfaces on this host (probed ${fitness.at}) — it is likely to fail in production too. Proceeding because you set it manually.`,
				});
			}
		} catch {
			// advisory only; a lookup failure must never block a manual model choice
		}

		if (model.provider !== OLLAMA_PROVIDER || !isLoopbackModelEndpoint(model.baseUrl)) return;
		try {
			const serverUrl = this.deps.deriveOllamaServerUrl(model.baseUrl);
			const installed = await this.deps.getLocalRuntime(serverUrl).list();
			const entry = installed.find((candidate) => matchesInstalledLocalModel(model.id, candidate.name));
			if (!entry) return;
			const memoryBudget = totalmem() * 0.9;
			if (entry.sizeBytes > memoryBudget) {
				const sizeGb = (entry.sizeBytes / 1e9).toFixed(1);
				const totalGb = (totalmem() / 1e9).toFixed(1);
				this.deps.emit({
					type: "warning",
					message: `${canonicalRef} is ~${sizeGb}GB, over 90% of this machine's ${totalGb}GB RAM — llama-server is likely to OOM when it runs. Proceeding because you set it manually.`,
				});
			}
		} catch {
			// advisory only; an unreachable local server must never block a manual model choice
		}
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		assertCurrent?: () => void,
	): Promise<ModelCycleResult | undefined> {
		if (this.deps.getScopedModels().length > 0) {
			return this._cycleScopedModel(direction, assertCurrent);
		}
		return this._cycleAvailableModel(direction, assertCurrent);
	}

	private async _cycleScopedModel(
		direction: "forward" | "backward",
		assertCurrent?: () => void,
	): Promise<ModelCycleResult | undefined> {
		const scopedModels = this.deps
			.getScopedModels()
			.filter((scoped) => this.deps.getModelRegistry().hasConfiguredAuth(scoped.model));
		if (scopedModels.length <= 1) return undefined;

		const { currentModel, nextModel } = await this.deps.getSessionManager().queueMutation(() => {
			assertCurrent?.();
			const currentModel = this.deps.getModel();
			let currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));

			if (currentIndex === -1) currentIndex = 0;
			const len = scopedModels.length;
			const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
			const next = scopedModels[nextIndex];
			const thinkingLevel = this._getThinkingLevelForModelSwitch(next.thinkingLevel);

			this.applyModel(next.model);
			this.deps.getSettingsManager().setDefaultModelAndProvider(next.model.provider, next.model.id);

			// Apply thinking level.
			// - Explicit scoped model thinking level overrides current session level
			// - Undefined scoped model thinking level inherits the current session preference
			// setThinkingLevel clamps to model capabilities.
			this.setThinkingLevel(thinkingLevel);
			this._resyncToolSurfaceForModel(assertCurrent);
			return { currentModel, nextModel: next.model };
		});

		return this.finishCycle(nextModel, currentModel, true);
	}

	private async _cycleAvailableModel(
		direction: "forward" | "backward",
		assertCurrent?: () => void,
	): Promise<ModelCycleResult | undefined> {
		const availableModels = await this.deps.getModelRegistry().getAvailable();
		if (availableModels.length <= 1) return undefined;

		const { currentModel, nextModel } = await this.deps.getSessionManager().queueMutation(() => {
			assertCurrent?.();
			const currentModel = this.deps.getModel();
			let currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));

			if (currentIndex === -1) currentIndex = 0;
			const len = availableModels.length;
			const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
			const nextModel = availableModels[nextIndex];

			const thinkingLevel = this._getThinkingLevelForModelSwitch();
			this.applyModel(nextModel);
			this.deps.getSettingsManager().setDefaultModelAndProvider(nextModel.provider, nextModel.id);

			// Re-clamp thinking level for new model's capabilities
			this.setThinkingLevel(thinkingLevel);
			this._resyncToolSurfaceForModel(assertCurrent);
			return { currentModel, nextModel };
		});

		return this.finishCycle(nextModel, currentModel, false);
	}

	private async finishCycle(
		nextModel: Model<Api>,
		currentModel: Model<Api> | undefined,
		isScoped: boolean,
	): Promise<ModelCycleResult> {
		await this._emitModelSelect(nextModel, currentModel, "cycle");
		this.deps.checkContextWindowUsageWarning();
		await this._warnIfManualModelChoiceIsRisky(nextModel);
		return { model: nextModel, thinkingLevel: this.deps.getThinkingLevel(), isScoped };
	}

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves to session and settings only if the level actually changes.
	 */
	setThinkingLevel(level: ThinkingLevel, options: { persistSettings?: boolean } = {}): void {
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.deps.getAgent().state.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;
		if (isChanging) this.deps.getSessionManager().assertMutationReady();
		const persistSettings = options.persistSettings ?? true;

		this.deps.getAgent().state.thinkingLevel = effectiveLevel;

		if (isChanging) {
			this.deps.refreshBaseSystemPrompt();
			this.deps.getSessionManager().appendThinkingLevelChange(effectiveLevel);
			if (persistSettings && (this.supportsThinking() || effectiveLevel !== "off")) {
				this.deps.getSettingsManager().setDefaultThinkingLevel(effectiveLevel);
			}
			this.deps.emit({ type: "thinking_level_changed", level: effectiveLevel });
			void this.deps.getExtensionRunner().emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}
	}

	/** Next user-selectable effort. A fixed Antigravity preset requires a real model switch. */
	nextThinkingSelection(): Model<Api> | ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;
		const model = this.deps.getModel();
		const family = model && antigravityGeminiEffortFamily(model);
		if (family && model) {
			const registry = this.deps.getModelRegistry();
			const scoped = this.deps.getScopedModels();
			const candidates = scoped.length ? scoped.map((entry) => entry.model) : registry.getAvailable();
			const variants = candidates.filter(
				(candidate) => antigravityGeminiEffortFamily(candidate) === family && registry.hasConfiguredAuth(candidate),
			);
			const index = ANTIGRAVITY_EFFORT_ORDER.indexOf(
				model.defaultThinkingLevel as (typeof ANTIGRAVITY_EFFORT_ORDER)[number],
			);
			for (let offset = 1; offset < ANTIGRAVITY_EFFORT_ORDER.length; offset++) {
				const level = ANTIGRAVITY_EFFORT_ORDER[(index + offset) % ANTIGRAVITY_EFFORT_ORDER.length];
				const sibling = variants.find((variant) => variant.defaultThinkingLevel === level);
				if (sibling) return sibling;
			}
		}
		const levels = this.getAvailableThinkingLevels();
		return levels[(levels.indexOf(this.deps.getThinkingLevel()) + 1) % levels.length];
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		const model = this.deps.getModel();
		if (!model) return THINKING_LEVELS;
		return getSupportedThinkingLevels(model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.deps.getModel()?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		if (!this.supportsThinking()) {
			return this.deps.getSettingsManager().getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
		}
		return this.deps.getThinkingLevel();
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		const model = this.deps.getModel();
		return model ? (clampThinkingLevel(model, level) as ThinkingLevel) : "off";
	}
}
