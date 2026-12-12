import { StringEnum } from "@caupulican/pi-ai/typebox-helpers";
import { type Static, Type } from "typebox";

export const expertIndependenceSchema = StringEnum([
	"none",
	"fresh_context",
	"distinct_profile",
	"distinct_model",
	"distinct_family",
	"distinct_provider",
] as const);
export type ExpertIndependenceLevel = Static<typeof expertIndependenceSchema>;

export const hmoePresetSchema = StringEnum([
	"balanced",
	"quality",
	"subscription-first",
	"cost",
	"speed",
	"local-first",
	"custom",
] as const);
export type HmoePreset = Static<typeof hmoePresetSchema>;

export const hmoeTeamStrategySchema = StringEnum([
	"single",
	"primary_critic",
	"independent_verifier",
	"adaptive_team",
] as const);
export type HmoeTeamStrategy = Static<typeof hmoeTeamStrategySchema>;

export type HmoeIndependence = ExpertIndependenceLevel;

export type HmoePreference = "prefer_subscription" | "prefer_local" | "neutral";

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
