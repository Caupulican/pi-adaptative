import { StringEnum } from "@caupulican/pi-ai/typebox-helpers";
import { type Static, Type } from "typebox";

export const HMOE_INDEPENDENCE_LEVELS = [
	"none",
	"fresh_context",
	"distinct_profile",
	"distinct_model",
	"distinct_family",
	"distinct_provider",
] as const;
export const expertIndependenceSchema = StringEnum(HMOE_INDEPENDENCE_LEVELS);
export type ExpertIndependenceLevel = Static<typeof expertIndependenceSchema>;

export const HMOE_PRESETS = [
	"balanced",
	"quality",
	"subscription-first",
	"cost",
	"speed",
	"local-first",
	"custom",
] as const;
export const hmoePresetSchema = StringEnum(HMOE_PRESETS);
export type HmoePreset = Static<typeof hmoePresetSchema>;

export const HMOE_TEAM_STRATEGIES = ["single", "primary_critic", "independent_verifier", "adaptive_team"] as const;
export const hmoeTeamStrategySchema = StringEnum(HMOE_TEAM_STRATEGIES);
export type HmoeTeamStrategy = Static<typeof hmoeTeamStrategySchema>;

export type HmoeIndependence = ExpertIndependenceLevel;

export const HMOE_PREFERENCES = ["prefer_subscription", "prefer_local", "neutral"] as const;
export type HmoePreference = (typeof HMOE_PREFERENCES)[number];

const weight = Type.Optional(Type.Number());
export const hmoeWeightsSchema = Type.Object(
	{
		ability: weight,
		reliability: weight,
		operational: weight,
		capabilityFit: weight,
		reasoningFit: weight,
		contextFit: weight,
		probeFit: weight,
		outcomeFit: weight,
		cost: weight,
		latency: weight,
		availability: weight,
		localResourceFit: weight,
		diversity: weight,
		privacy: weight,
	},
	{ additionalProperties: false },
);
export interface HmoeWeights extends Static<typeof hmoeWeightsSchema> {}
