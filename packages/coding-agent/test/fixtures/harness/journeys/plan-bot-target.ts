import type { AgentSession } from "../../../../src/core/agent-session.ts";
import {
	ORCHESTRATION_SCHEMA_VERSION,
	type OrchestrationProfile,
} from "../../../../src/core/orchestration/contracts.ts";
import { OrchestrationProfileStore } from "../../../../src/core/orchestration/profile-store.ts";
import { HARNESS_PROVIDER } from "../scripted-provider.ts";
import { HARNESS_PROJECT_CWD, type HarnessWorld } from "../session-fixture.ts";

export const PLAN_BOT_ID = "limit-survey-reader";
export const PLAN_BOT_PROFILE = "plan-survey-profile";
export const PLAN_BOT_SOUL = "Read the limits module precisely and report only the requested facts.";
export const PLAN_PROFILE_SOUL = "Use the scoped root plan profile and its fixed worker model.";
export const PLAN_BOT_MEMORY = "Survey memory marker. the limits reader keeps this scoped excerpt.";

export const PLAN_PROFILE_SETTINGS = {
	resourceProfiles: { [PLAN_BOT_PROFILE]: { resources: {}, soul: PLAN_PROFILE_SOUL } },
};

/** The two directors see the same valid saved bot. Only the root can lend it to a plan. */
export function installPlanBot(world: HarnessWorld, session: AgentSession): OrchestrationProfile {
	const profile: OrchestrationProfile = {
		schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
		profileId: PLAN_BOT_PROFILE,
		description: "Write-capable local bot profile narrowed by a no-files root plan step.",
		role: "implementer",
		modelPolicy: {
			mode: "fixed",
			candidates: [{ provider: HARNESS_PROVIDER, modelId: "worker-b", thinkingLevel: "off" }],
		},
		capabilityCeiling: ["filesystem.read", "filesystem.write"],
		toolNames: ["read", "write", "edit"],
		resourceProfileNames: [PLAN_BOT_PROFILE],
		dispatchProfileIds: [],
		budget: { maxTokens: 40_000 },
		maxConcurrent: 1,
		leaseTtlMs: 60_000,
		requireIndependentVerification: false,
		createdAt: "2026-12-01T00:00:00.000Z",
		updatedAt: "2026-12-01T00:00:00.000Z",
	};
	new OrchestrationProfileStore({ agentDir: world.agentDir, cwd: HARNESS_PROJECT_CWD, projectTrusted: false }).save(
		profile,
		"global",
	);
	session.upsertPersistentBot({
		agentId: PLAN_BOT_ID,
		displayName: PLAN_BOT_ID,
		provider: HARNESS_PROVIDER,
		modelId: "worker-b",
		profileId: PLAN_BOT_PROFILE,
		canWrite: true,
		soul: PLAN_BOT_SOUL,
		createdBy: "owner",
	});
	session.getBotTeamStore().recordBotTurnOutcome({ agentId: PLAN_BOT_ID, summary: PLAN_BOT_MEMORY });
	return profile;
}
