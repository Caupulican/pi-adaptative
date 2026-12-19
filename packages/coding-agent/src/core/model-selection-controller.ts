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
import { antigravityGeminiEffortFamily } from "./models/antigravity-effort.ts";
import { FitnessStore } from "./models/fitness-store.ts";
import { OLLAMA_PROVIDER } from "./models/local-registration.ts";
import type { OllamaRuntime } from "./models/local-runtime.ts";
import type { ModelCapabilityProfile } from "./models/model-capability.ts";
import { isLoopbackModelEndpoint } from "./models/model-endpoint.ts";
import { formatModelRef } from "./models/model-identity.ts";
import { matchesInstalledLocalModel } from "./models/model-ref.ts";
import type { ModelRegistry } from "./models/model-registry.ts";
import type { ScopedModel } from "./models/model-resolver.ts";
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
	getScopedModels(): ScopedModel[] | undefined;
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
	/** Local Ollama runtime for the model endpoint (used for the oversized-model risk check). */
	getLocalRuntime(modelBaseUrl: string): OllamaRuntime;
}

export interface ModelSelectionOptions {
	persistSettings?: boolean;
	/** A pending interactive choice may be superseded before its queued mutation starts. */
	isCurrent?: () => boolean;
}

export class ModelSelectionController {
	private readonly deps: ModelSelectionControllerDeps;

	constructor(deps: ModelSelectionControllerDeps) {
		this.deps = deps;
	}

	private async _emitModelSelect(
		nextModel: Model<Api>,
		previousModel: Model<Api> | undefined,
		source: "set" | "cycle",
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
	async setModel(model: Model<Api>, options: ModelSelectionOptions = {}, assertCurrent?: () => void): Promise<void> {
		await this._selectModel("set", () => ({ model }), assertCurrent, options);
	}

	/** Choose against the model at commit time, then notify observers outside the mutation queue. */
	private async _selectModel(
		source: "set" | "cycle",
		choose: (current: Model<Api> | undefined) => ScopedModel | undefined,
		assertCurrent?: () => void,
		options: ModelSelectionOptions = {},
	): Promise<Model<Api> | undefined> {
		const selection = await this.deps.getSessionManager().queueMutation(() => {
			assertCurrent?.();
			if (options.isCurrent?.() === false) throw new Error("Model selection was superseded");
			const previousModel = this.deps.getModel();
			const chosen = choose(previousModel);
			if (!chosen) return undefined;
			const { thinkingLevel: explicitLevel } = chosen;
			const model =
				source === "set" ? this.deps.getModelRegistry().resolveSelectionModel(chosen.model) : chosen.model;
			if (!model) throw new Error(`Model ${formatModelRef(chosen.model)} is no longer available`);
			if (this.deps.modelAccess?.().pinned && previousModel && !modelsAreEqual(previousModel, model)) {
				throw new Error(
					interfaceText().sessions.model.pinned(formatModelRef(previousModel), formatModelRef(model)),
				);
			}
			// Cycling already filtered the scoped list or obtained the registry's authenticated catalog.
			if (source === "set" && !this.deps.getModelRegistry().hasConfiguredAuth(model)) {
				throw new Error(`No API key for ${formatModelRef(model)}`);
			}

			const persistSettings = options.persistSettings ?? true;
			const thinkingLevel = this._getThinkingLevelForModelSwitch(explicitLevel);
			this.applyModel(model);
			if (persistSettings) this.deps.getSettingsManager().setDefaultModelAndProvider(model.provider, model.id);
			this.setThinkingLevel(thinkingLevel, { persistSettings });
			this._resyncToolSurfaceForModel(assertCurrent);
			return { previousModel, model };
		});

		if (!selection) return undefined;
		const { previousModel, model } = selection;
		await this._emitModelSelect(model, previousModel, source);
		this.deps.checkContextWindowUsageWarning();
		await this._warnIfManualModelChoiceIsRisky(model);
		return model;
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
		const canonicalRef = formatModelRef(model);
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
			const installed = await this.deps.getLocalRuntime(model.baseUrl).list();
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
	 * @returns The new model info, or undefined if no alternative is available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		assertCurrent?: () => void,
	): Promise<ModelCycleResult | undefined> {
		let isScoped = false;
		const model = await this._selectModel(
			"cycle",
			(current) => {
				const scoped = this.deps.getScopedModels();
				const registry = this.deps.getModelRegistry();
				isScoped = scoped !== undefined;
				const models = scoped?.map((entry) => entry.model) ?? registry.getAvailable();
				// Locate the current slot before filtering. Even a retired slot anchors the saved cycle order.
				let index = models.findIndex((candidate) => modelsAreEqual(candidate, current));
				const offset = direction === "forward" ? 1 : -1;
				if (index < 0 && offset < 0) index = 0;
				for (let visited = 0; visited < models.length; visited++) {
					index = (index + offset + models.length) % models.length;
					const candidate = models[index];
					if (modelsAreEqual(candidate, current)) continue;
					if (!scoped) return { model: candidate };
					const model = registry.resolveSelectionModel(candidate);
					if (model && registry.hasConfiguredAuth(model)) return { ...scoped[index], model };
				}
				return undefined;
			},
			assertCurrent,
		);
		return model ? { model, thinkingLevel: this.deps.getThinkingLevel(), isScoped } : undefined;
	}

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves to session and settings only if the level actually changes.
	 */
	setThinkingLevel(level: ThinkingLevel, options: { persistSettings?: boolean } = {}): void {
		const model = this.deps.getModel();
		const effectiveLevel = model ? clampThinkingLevel(model, level) : THINKING_LEVELS.includes(level) ? level : "off";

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
			const candidates = scoped?.map((entry) => entry.model) ?? registry.getAvailable();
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
}
