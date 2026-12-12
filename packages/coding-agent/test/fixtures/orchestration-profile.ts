import { ORCHESTRATION_SCHEMA_VERSION, type OrchestrationProfile } from "../../src/core/orchestration/contracts.ts";

/** One read-only worker pinned to a single model. */
export function readerProfile(profileId: string, modelId: string, budgetTokens = 400_000): OrchestrationProfile {
	return {
		schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
		profileId,
		description: `Read-only worker (${profileId}).`,
		role: "explorer",
		modelPolicy: {
			mode: "fixed",
			candidates: [{ provider: "harness-script", modelId, thinkingLevel: "off" }],
		},
		capabilityCeiling: ["filesystem.read"],
		readOnly: true,
		toolNames: ["read"],
		resourceProfileNames: [],
		dispatchProfileIds: [],
		budget: { maxTokens: budgetTokens },
		maxConcurrent: 1,
		leaseTtlMs: 60_000,
		requireIndependentVerification: false,
		createdAt: "2026-10-08T00:00:00.000Z",
		updatedAt: "2026-10-08T00:00:00.000Z",
	};
}
