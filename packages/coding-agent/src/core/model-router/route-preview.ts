import type { RouteSelectionSource } from "../../kernel/autonomy-contracts.ts";
import { interfaceText } from "../language/interface-text.ts";
import type { ModelRouterPoolPreference, ModelRouterSelectionMode } from "../settings/settings-schema.ts";
import { formatRouterPoolSourceLabel, type RouterPoolSource } from "./candidate-pool.ts";
import type { ModelRouterIntent } from "./intent-classifier.ts";

interface RouteRecommendation {
	readonly ownerChatModel: string | null;
	readonly risk: string;
	readonly reasonCode: string;
	readonly poolPreference: ModelRouterPoolPreference;
	readonly chosenModel?: string;
	readonly selection?: RouteSelectionSource;
	readonly fitness?: string;
	/** Why no model resolves, when none does. */
	readonly skipReason?: string;
}

/** Deterministic preview without any provider call or change to the session model or sticky routing status. */
export interface RoutePreview extends RouteRecommendation {
	readonly intent: ModelRouterIntent;
	readonly baselineTier: string;
	readonly selectionMode: ModelRouterSelectionMode;
	/** The operator's pin for the baseline tier, when that tier is not auto-selected. */
	readonly manualPin?: string;
	/** The configured pin is excluded by live router eligibility. */
	readonly manualPinOutsidePool?: boolean;
	readonly pool: { readonly customized: boolean; readonly count: number; readonly source: RouterPoolSource };
	readonly subscriptionCandidates: number;
	readonly eligibleCandidates: number;
	/** Candidate lines (auto tiers only), bounded for display. */
	readonly candidates: readonly string[];
}

/** Live preview with the routing judge and H-MoE. */
export interface LiveRoutePreview extends RouteRecommendation {
	readonly tier: string;
	readonly reasons: readonly string[];
}

export function formatRouteSelectionSource(selection: RouteSelectionSource | undefined): string {
	const words = interfaceText().localModels.routerSetup.preview;
	switch (selection) {
		case "hmoe":
			return "router/H-MoE";
		case "system_one":
			return "router/System One";
		case "auto":
			return "router";
		case "manual":
			return words.sourceManualPin;
		default:
			return words.none;
	}
}

export function formatRoutePreview(preview: RoutePreview | LiveRoutePreview): string {
	const words = interfaceText().localModels.routerSetup.preview;
	const live = "tier" in preview;
	const lines = [words.ownerChatModel(preview.ownerChatModel ?? words.none)];
	if (live) lines.push(words.chosenTier(preview.tier));
	else lines.push(words.intent(preview.intent), words.baselineTier(preview.baselineTier));
	lines.push(words.risk(preview.risk), words.reason(preview.reasonCode));
	if (!live) {
		lines.push(
			words.selectionMode(preview.selectionMode.toUpperCase()),
			words.manualPin(preview.manualPin ?? words.none),
			preview.pool.customized
				? words.poolSelected(preview.pool.count, formatRouterPoolSourceLabel(preview.pool.source))
				: words.poolFavorites(preview.pool.count),
			words.poolPreference(preview.poolPreference),
			words.subscriptionCandidates(preview.subscriptionCandidates),
			words.eligibleCandidates(preview.eligibleCandidates),
		);
	}
	lines.push(
		words.taskRecommendation(preview.chosenModel ?? words.none),
		words.source(formatRouteSelectionSource(preview.selection)),
	);
	if (live) lines.push(words.preference(preview.poolPreference));
	else if (preview.manualPinOutsidePool) lines.push(words.excludedPin);
	if (preview.fitness) lines.push(words.fitness(preview.fitness));
	if (preview.skipReason) lines.push(words.skipReason(preview.skipReason));
	const details = live ? preview.reasons : preview.candidates;
	if (details.length > 0) {
		lines.push(live ? words.reasons : words.candidates);
		for (const detail of details) lines.push(`- ${detail}`);
	}
	lines.push(live ? words.live : words.deterministic);
	return lines.join("\n");
}
