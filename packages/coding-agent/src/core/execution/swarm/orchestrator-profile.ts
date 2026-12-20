/**
 * Strict TypeBox validation and layered loader for declarative orchestrator profiles (v2).
 *
 * Precedence: global (`~/.pi/agent/profiles/orchestrators/*.json`)
 * > trusted project (`<cwd>/.pi/profiles/orchestrators/*.json`)
 * > bundled (`bundled-resources/profiles/orchestrators/*.json`).
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
	ORCHESTRATOR_PROFILE_V2_SCHEMA_VERSION,
	type OrchestratorProfileScope,
	type OrchestratorProfileV2,
	ORCHESTRATOR_PROFILE_ID_PATTERN as PROFILE_ID_PATTERN,
} from "../../../kernel/swarm-contracts.ts";
import { HMOE_INDEPENDENCE_LEVELS, HMOE_PRESETS, HMOE_TEAM_STRATEGIES } from "../../expert-routing/vocabulary.ts";
import { HARNESS_CAPABILITIES, ORCHESTRATION_THINKING_LEVELS, WORKER_ROLES } from "../../orchestration/contracts.ts";
import {
	MAX_ADVISOR_TIMEOUT_MS,
	MODEL_ROUTER_POOL_PREFERENCES,
	MODEL_ROUTER_SELECTION_MODES,
} from "../../settings/settings-schema.ts";
import { CONFIG_DIR_NAME, getBundledResourcesDir } from "../../storage/runtime-config.ts";
import { readBoundedDirectoryNamesSync, readBoundedTextFileSync } from "../../util/bounded-file.ts";
import { isPlainRecord } from "../../util/value-guards.ts";

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const MAX_PROFILE_FILE_BYTES = 256 * 1024;
const MAX_PROFILE_DIR_ENTRIES = 128;
const MAX_HANDOFFS_LIMIT = 64;

const literalUnion = <T extends readonly string[]>(values: T) => Type.Union(values.map((v) => Type.Literal(v)));
const ThinkingLevelSchema = literalUnion(ORCHESTRATION_THINKING_LEVELS);
const WorkerRoleSchema = literalUnion(WORKER_ROLES);
const CapabilitySchema = literalUnion(HARNESS_CAPABILITIES);
const IdString = Type.String({ minLength: 1, maxLength: 128 });

const ModelCandidateSchema = Type.Object(
	{
		provider: IdString,
		modelId: Type.String({ minLength: 1, maxLength: 512 }),
		thinkingLevel: ThinkingLevelSchema,
	},
	{ additionalProperties: false },
);

const ModelPolicySchema = Type.Object(
	{
		mode: literalUnion(["fixed", "ordered-fallback"] as const),
		candidates: Type.Array(ModelCandidateSchema, { minItems: 1, maxItems: 16 }),
	},
	{ additionalProperties: false },
);

const RiskBudgetSchema = Type.Object(
	{
		maxTokens: Type.Optional(Type.Integer({ minimum: 0 })),
		maxWallClockMs: Type.Optional(Type.Integer({ minimum: 1 })),
		maxCostUsd: Type.Optional(Type.Number({ minimum: 0 })),
		maxAttempts: Type.Optional(Type.Integer({ minimum: 1 })),
		maxToolCalls: Type.Optional(Type.Integer({ minimum: 0 })),
		maxMeteredCostUsd: Type.Optional(Type.Number({ minimum: 0 })),
	},
	{ additionalProperties: false },
);

const ModelRouterOverlaySchema = Type.Object(
	{
		enabled: Type.Optional(Type.Boolean()),
		selectionMode: Type.Optional(literalUnion(MODEL_ROUTER_SELECTION_MODES)),
		poolPreference: Type.Optional(literalUnion(MODEL_ROUTER_POOL_PREFERENCES)),
		cheapModel: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
		mediumModel: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
		expensiveModel: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
		cheapThinking: Type.Optional(ThinkingLevelSchema),
		mediumThinking: Type.Optional(ThinkingLevelSchema),
		expensiveThinking: Type.Optional(ThinkingLevelSchema),
		hmoePreset: Type.Optional(literalUnion(HMOE_PRESETS)),
		hmoeTeamStrategy: Type.Optional(literalUnion(HMOE_TEAM_STRATEGIES)),
		hmoeIndependence: Type.Optional(literalUnion(HMOE_INDEPENDENCE_LEVELS)),
		hmoeWeights: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.Number({ minimum: 0, maximum: 1 }))),
	},
	{ additionalProperties: false },
);

const AdvisorOverlaySchema = Type.Object(
	{
		enabled: Type.Optional(Type.Boolean()),
		model: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
		thinkingLevel: Type.Optional(ThinkingLevelSchema),
		planThinkingLevel: Type.Optional(ThinkingLevelSchema),
		timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_ADVISOR_TIMEOUT_MS })),
	},
	{ additionalProperties: false },
);

const AgentConfigSchema = Type.Object(
	{
		role: WorkerRoleSchema,
		description: Type.String({ minLength: 1, maxLength: 4096 }),
		instructions: Type.Optional(Type.String({ minLength: 1, maxLength: 16 * 1024 })),
		modelPolicy: ModelPolicySchema,
		allowedHandoffs: Type.Array(IdString, { maxItems: 64 }),
		capabilities: Type.Array(CapabilitySchema, { maxItems: 64 }),
		toolNames: Type.Array(IdString, { maxItems: 64 }),
		readOnly: Type.Optional(Type.Boolean()),
		shellReadOnly: Type.Optional(Type.Boolean()),
		requireIndependentProviderFrom: Type.Optional(Type.Array(IdString, { maxItems: 32 })),
		requireIndependentVerification: Type.Optional(Type.Boolean()),
		verificationAgentId: Type.Optional(IdString),
		budget: Type.Optional(RiskBudgetSchema),
		maxConcurrent: Type.Optional(Type.Integer({ minimum: 1, maximum: 64 })),
		leaseTtlMs: Type.Optional(Type.Integer({ minimum: 1 })),
		maxTurns: Type.Optional(Type.Integer({ minimum: 1, maximum: 256 })),
	},
	{ additionalProperties: false },
);

export const OrchestratorProfileV2Schema = Type.Object(
	{
		schemaVersion: Type.Literal(ORCHESTRATOR_PROFILE_V2_SCHEMA_VERSION),
		profileId: IdString,
		name: IdString,
		description: Type.String({ minLength: 1, maxLength: 4096 }),
		entryAgent: IdString,
		maxHandoffs: Type.Integer({ minimum: 0, maximum: MAX_HANDOFFS_LIMIT }),
		maxTurnsPerAgent: Type.Optional(Type.Integer({ minimum: 1, maximum: 256 })),
		warmSpecialistLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: 64 })),
		modelRouter: Type.Optional(ModelRouterOverlaySchema),
		advisor: Type.Optional(AdvisorOverlaySchema),
		agents: Type.Record(IdString, AgentConfigSchema, { minProperties: 1 }),
	},
	{ additionalProperties: false },
);

export class OrchestratorProfileValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OrchestratorProfileValidationError";
	}
}

export interface OrchestratorProfileDiagnostic {
	readonly scope: OrchestratorProfileScope;
	readonly path: string;
	readonly message: string;
}

export interface OrchestratorProfileLoadResult {
	readonly profiles: readonly OrchestratorProfileV2[];
	readonly byId: ReadonlyMap<string, OrchestratorProfileV2>;
	readonly diagnostics: readonly OrchestratorProfileDiagnostic[];
}

export interface LoadOrchestratorProfilesOptions {
	/** Omitted roots are never inferred from the host environment (e.g. in-memory settings). */
	readonly agentDir?: string;
	readonly cwd?: string;
	readonly projectTrusted: boolean;
	readonly bundledDir?: string;
	readonly configDirName?: string;
}

function assertNoForbiddenKeys(record: Record<string, unknown>, label: string): void {
	for (const key of Object.keys(record)) {
		if (FORBIDDEN_KEYS.has(key)) {
			throw new OrchestratorProfileValidationError(`${label} contains forbidden key '${key}'.`);
		}
	}
}

function fail(message: string): never {
	throw new OrchestratorProfileValidationError(message);
}

/** Validate an untrusted object into a strict `OrchestratorProfileV2` or throw a descriptive error. */
export function parseOrchestratorProfileV2(
	raw: unknown,
	origin?: { readonly scope?: OrchestratorProfileScope; readonly sourcePath?: string },
): OrchestratorProfileV2 {
	if (!isPlainRecord(raw)) fail("Orchestrator profile must be a JSON object.");
	assertNoForbiddenKeys(raw, "Orchestrator profile");
	if (!Value.Check(OrchestratorProfileV2Schema, raw)) {
		const first = [...Value.Errors(OrchestratorProfileV2Schema, raw)][0];
		fail(
			`Invalid orchestrator profile at ${first?.instancePath || "/"}: ${first?.message ?? "schema validation failed"}`,
		);
	}

	const profile = structuredClone(raw) as unknown as OrchestratorProfileV2;
	if (!PROFILE_ID_PATTERN.test(profile.profileId)) {
		fail(`Orchestrator profileId '${profile.profileId}' must match ${PROFILE_ID_PATTERN.source}.`);
	}
	if (profile.modelRouter?.hmoeWeights) {
		assertNoForbiddenKeys(profile.modelRouter.hmoeWeights as Record<string, unknown>, "modelRouter.hmoeWeights");
		for (const [key, value] of Object.entries(profile.modelRouter.hmoeWeights)) {
			if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
				fail(`modelRouter.hmoeWeights.${key} must be a finite ratio in [0, 1].`);
			}
		}
	}
	if (profile.advisor?.model !== undefined && !profile.advisor.model.includes("/")) {
		fail(`Orchestrator profile '${profile.profileId}' advisor.model must be a provider/model reference.`);
	}

	assertNoForbiddenKeys(
		profile.agents as Record<string, unknown>,
		`Orchestrator profile '${profile.profileId}'.agents`,
	);
	const agentIds = new Set(Object.keys(profile.agents));
	if (!agentIds.has(profile.entryAgent)) {
		fail(`Orchestrator profile '${profile.profileId}' entryAgent '${profile.entryAgent}' is not defined in agents.`);
	}

	for (const [agentId, agent] of Object.entries(profile.agents)) {
		if (!PROFILE_ID_PATTERN.test(agentId)) fail(`Profile '${profile.profileId}' agent id '${agentId}' is invalid.`);
		if (agent.modelPolicy.mode === "fixed" && agent.modelPolicy.candidates.length !== 1) {
			fail(`Fixed agent '${agentId}' in '${profile.profileId}' must specify exactly one model candidate.`);
		}
		const seenModels = new Set<string>();
		for (const candidate of agent.modelPolicy.candidates) {
			const key = `${candidate.provider}/${candidate.modelId}`;
			if (seenModels.has(key))
				fail(`Agent '${agentId}' in '${profile.profileId}' lists duplicate candidate '${key}'.`);
			seenModels.add(key);
		}
		for (const target of agent.allowedHandoffs) {
			if (!agentIds.has(target)) {
				fail(`Agent '${agentId}' in '${profile.profileId}' allows handoff to unknown agent '${target}'.`);
			}
		}
		for (const peer of agent.requireIndependentProviderFrom ?? []) {
			if (peer === agentId) fail(`Agent '${agentId}' cannot require provider independence from itself.`);
			if (!agentIds.has(peer)) fail(`Agent '${agentId}' references unknown independence target '${peer}'.`);
		}
		if (agent.requireIndependentVerification) {
			if (agent.role === "verifier") fail(`Verifier '${agentId}' cannot require another verifier.`);
			if (!agent.verificationAgentId || profile.agents[agent.verificationAgentId]?.role !== "verifier")
				fail(`Agent '${agentId}' requires a verificationAgentId naming a verifier.`);
		} else if (agent.verificationAgentId !== undefined) {
			fail(`Agent '${agentId}' cannot declare verificationAgentId without requiring verification.`);
		}
		if (
			agent.budget?.maxWallClockMs !== undefined &&
			agent.leaseTtlMs !== undefined &&
			agent.leaseTtlMs < agent.budget.maxWallClockMs
		) {
			fail(`Agent '${agentId}' leaseTtlMs must be >= budget.maxWallClockMs.`);
		}
	}

	return {
		...profile,
		...(origin?.scope ? { sourceScope: origin.scope } : {}),
		...(origin?.sourcePath ? { sourcePath: origin.sourcePath } : {}),
	};
}

/** Resolve the bundled orchestrator presets directory (standalone binary, `src/`, or `dist/`). */
export function getBundledOrchestratorProfilesDir(): string {
	const resourceDir = join(getBundledResourcesDir(), "profiles", "orchestrators");
	if (existsSync(resourceDir)) return resourceDir;
	return resolve(dirname(fileURLToPath(import.meta.url)), "../../../bundled-resources/profiles/orchestrators");
}

function loadProfilesFromDirectory(
	directory: string,
	scope: OrchestratorProfileScope,
	diagnostics: OrchestratorProfileDiagnostic[],
): OrchestratorProfileV2[] {
	if (!existsSync(directory)) return [];
	let entries: string[];
	try {
		entries = readBoundedDirectoryNamesSync(directory, MAX_PROFILE_DIR_ENTRIES, "Orchestrator profiles directory")
			.filter((entry) => entry.endsWith(".json"))
			.sort((left, right) => left.localeCompare(right));
	} catch (error) {
		diagnostics.push({ scope, path: directory, message: error instanceof Error ? error.message : String(error) });
		return [];
	}
	const found = new Map<string, OrchestratorProfileV2>();
	for (const entry of entries) {
		const sourcePath = join(directory, entry);
		try {
			const content = readBoundedTextFileSync(sourcePath, MAX_PROFILE_FILE_BYTES, "Orchestrator profile");
			const profile = parseOrchestratorProfileV2(JSON.parse(content), { scope, sourcePath });
			if (found.has(profile.profileId)) {
				fail(`Duplicate orchestrator profile '${profile.profileId}' in ${scope} scope.`);
			}
			found.set(profile.profileId, profile);
		} catch (error) {
			diagnostics.push({ scope, path: sourcePath, message: error instanceof Error ? error.message : String(error) });
		}
	}
	return [...found.values()];
}

/** Load orchestrator profiles with precedence: global > trusted project > bundled. */
export function loadOrchestratorProfiles(options: LoadOrchestratorProfilesOptions): OrchestratorProfileLoadResult {
	const diagnostics: OrchestratorProfileDiagnostic[] = [];
	const configDirName = options.configDirName ?? CONFIG_DIR_NAME;
	const bundledDir = options.bundledDir ?? getBundledOrchestratorProfilesDir();
	const projectDir = options.cwd && join(resolve(options.cwd), configDirName, "profiles", "orchestrators");
	const globalDir = options.agentDir && join(resolve(options.agentDir), "profiles", "orchestrators");

	const byId = new Map<string, OrchestratorProfileV2>();
	for (const p of loadProfilesFromDirectory(bundledDir, "bundled", diagnostics)) byId.set(p.profileId, p);
	if (projectDir && options.projectTrusted) {
		for (const p of loadProfilesFromDirectory(projectDir, "project", diagnostics)) byId.set(p.profileId, p);
	} else if (projectDir && existsSync(projectDir)) {
		diagnostics.push({
			scope: "project",
			path: projectDir,
			message: "Project orchestrator profiles were skipped because the project is untrusted.",
		});
	}
	if (globalDir) {
		for (const p of loadProfilesFromDirectory(globalDir, "global", diagnostics)) byId.set(p.profileId, p);
	}

	const profiles = [...byId.values()].sort((left, right) => left.profileId.localeCompare(right.profileId));
	return { profiles, byId, diagnostics };
}
