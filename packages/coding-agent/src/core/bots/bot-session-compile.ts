/**
 * What a bot made from a worker profile runs on as a session of its own: the profile's resolution as a fresh worker of the
 * bot would take it (`WorkerProfileResolver`, the owner's pin for its role, the bot's authority and soul over it, the model
 * rules, the execution plan the lanes build, and the verifier the profile requires), fixed in a worker execution contract.
 * Resolution only: none of a worker run's admission gates applies (whether the main session delegates now, the worker
 * fleet, a parent agent, saved intents, knowledge, write reservations), because no worker run starts.
 */

import type { Api, Model } from "@caupulican/pi-ai";
import {
	bindCompiledToolSurface,
	bindCompiledWorker,
	type WorkerAuthorityResolution,
} from "../delegation/worker-authority-resolver.ts";
import {
	admitWorkerAuthority,
	type WorkerDelegationAuthorityRequest,
	type WorkerDelegationRequest,
} from "../delegation/worker-delegation-request.ts";
import { type WorkerExecutionPlan, workerExecutionContractFromPlans } from "../delegation/worker-execution-policy.ts";
import type { ResolvedWorkerProfile, WorkerProfileResolver } from "../delegation/worker-profile-resolver.ts";
import { selectWorkerResourcePointers } from "../delegation/worker-resource-catalog.ts";
import { materializeWorkerResourceBundle } from "../delegation/worker-resource-materializer.ts";
import type { OrchestrationProfile, WorkerExecutionContract } from "../orchestration/contracts.ts";
import {
	pinnedModelSkipReason,
	type ResolvedWorkerModelPin,
	resolveWorkerModelPin,
	type WorkerModelPinPolicy,
} from "../orchestration/worker-model-pins.ts";
import type { ResolvedWorkerDelegationSettings } from "../settings/settings-schema.ts";

/** What the bot's compile is resolved by: the main session's profile resolver, authority rules, verifier and plan builder. */
export interface BotSessionCompilePorts {
	resolver(): Pick<WorkerProfileResolver, "resolvePreset" | "bindWorkerPolicy">;
	settings(): ResolvedWorkerDelegationSettings;
	modelPinPolicy(): WorkerModelPinPolicy;
	/** The worker authority rules over a bound profile: the bot's model stance and read-only grant, the foreground's ceiling. */
	resolveAuthority(input: {
		authority?: WorkerDelegationAuthorityRequest;
		base?: ResolvedWorkerProfile;
		orchestratorRole?: ResolvedWorkerProfile;
		modelPin?: ResolvedWorkerModelPin["binding"];
	}): WorkerAuthorityResolution;
	isModelAllowed(model: Model<Api>): boolean;
	/** Whether spend on a model is metered, read from its credential (`isMeteredSpend`). */
	isMetered(model: Model<Api>): boolean;
	/** The verifier the profile requires, admitted as a fresh verifier is; none when it requires none. */
	requiredVerifier(
		profile: OrchestrationProfile,
		policy: WorkerModelPinPolicy,
		subjectProvider: string,
	): { ok: true; shipment?: ResolvedWorkerProfile } | { ok: false; skipReason: string };
	/** The execution plan the lanes build for a profile. */
	plan(profile: OrchestrationProfile, settings: ResolvedWorkerDelegationSettings): WorkerExecutionPlan;
	systemPromptMaxChars(model: Model<Api>): number | undefined;
}

/** What a bot made from a profile compiles to for a session of its own; or why it cannot run. */
export type BotSessionCompilation =
	| { readonly ok: false; readonly skipReason: string }
	| {
			readonly ok: true;
			/** The profile as its owner wrote it: the tools it names and whether each answer needs an independent verifier. */
			readonly profile: OrchestrationProfile;
			/** The bot's contract: its worker side is the session, its verifier side checks the session's answers. */
			readonly contract: WorkerExecutionContract;
			/** The resolved worker side's model, as the registry knows it now. */
			readonly model: Model<Api>;
			/** Whether that model's spend is metered now (an API key, not a subscription): the profile's metered ceiling holds it. */
			readonly metered: boolean;
			/** The profile's resources as a worker's system prompt carries them; empty when it has none. */
			readonly resourceSystemPrompt: string;
			/** How the plan holds its scope: its working directory, whether reads are confined, whether it or its shell edits nothing. */
			readonly plan: Pick<
				WorkerExecutionPlan,
				"cwd" | "readConfined" | "readScopeNamed" | "readPaths" | "deniedPaths" | "readOnly" | "shellReadOnly"
			>;
	  };

type Bound =
	| { ok: true; written: OrchestrationProfile; shipment: ResolvedWorkerProfile }
	| { ok: false; skipReason: string };

/** The bot's profile, bound to the owner's pin for its role and held to the bot's authority. */
function bindProfile(
	ports: BotSessionCompilePorts,
	request: WorkerDelegationRequest & { readonly profileId: string },
	policy: WorkerModelPinPolicy,
): Bound {
	const parsed = admitWorkerAuthority(request.authority);
	if (!parsed.ok) return parsed;
	const { authority } = parsed;
	const preset = ports.resolver().resolvePreset(request, undefined);
	if (!preset.ok) return { ok: false, skipReason: preset.reason };
	const role = authority?.role ?? preset.resolved.profile.role;
	const pin = resolveWorkerModelPin(policy, role, request);
	const bound = ports
		.resolver()
		.bindWorkerPolicy(preset.resolved, role, pin?.binding, undefined, request.leaderRuntime);
	if (!bound.ok) return { ok: false, skipReason: pinnedModelSkipReason(pin, role, bound.reason) };
	const held = ports.resolveAuthority({
		...(authority ? { authority } : {}),
		base: bound.base,
		orchestratorRole: bound.orchestratorRole,
		...(pin ? { modelPin: pin.binding } : {}),
	});
	if (!held.ok) return { ok: false, skipReason: pinnedModelSkipReason(pin, role, held.reason) };
	if (!ports.isModelAllowed(held.shipment.model)) return { ok: false, skipReason: "worker_model_disallowed" };
	return { ok: true, written: preset.resolved.profile, shipment: held.shipment };
}

export function compileBotSessionContract(
	ports: BotSessionCompilePorts,
	request: WorkerDelegationRequest & { readonly profileId: string },
): BotSessionCompilation {
	const policy = ports.modelPinPolicy();
	if (policy.status === "invalid") return { ok: false, skipReason: "worker_model_pins_invalid" };
	const bound = bindProfile(ports, request, policy);
	if (!bound.ok) return bound;
	const settings = ports.settings();
	const verifier = ports.requiredVerifier(bound.shipment.profile, policy, bound.shipment.model.provider);
	if (!verifier.ok) return verifier;
	if (verifier.shipment && !ports.isModelAllowed(verifier.shipment.model))
		return { ok: false, skipReason: "independent_verifier_unavailable:worker_model_disallowed" };
	const plan = ports.plan(bound.shipment.profile, settings);
	const verifierPlan = verifier.shipment && ports.plan(verifier.shipment.profile, settings);
	const compiledVerifier =
		verifier.shipment && verifierPlan
			? { shipment: bindCompiledToolSurface(verifier.shipment, verifierPlan), plan: verifierPlan }
			: undefined;
	const compiled = bindCompiledWorker(
		bindCompiledToolSurface(bound.shipment, plan),
		compiledVerifier?.shipment,
		request.botSoul,
		request.botSoul === undefined ? undefined : ports.systemPromptMaxChars(bound.shipment.model),
	);
	if (!compiled.ok) return compiled;
	const { shipment } = compiled;
	const resources = selectWorkerResourcePointers(shipment.resourcePointers);
	if (!resources.ok) return { ok: false, skipReason: resources.reason };
	const materialized = materializeWorkerResourceBundle(resources.pointers);
	if (!materialized.ok) return { ok: false, skipReason: `worker_resource_materialization_${materialized.code}` };
	const contract = workerExecutionContractFromPlans(shipment, plan, compiledVerifier);
	return {
		ok: true,
		profile: bound.written,
		contract,
		model: shipment.model,
		metered: ports.isMetered(shipment.model),
		resourceSystemPrompt: materialized.systemPrompt,
		plan: {
			cwd: plan.cwd,
			readConfined: plan.readConfined,
			readScopeNamed: plan.readScopeNamed,
			readPaths: plan.readPaths,
			deniedPaths: plan.deniedPaths,
			readOnly: plan.readOnly,
			shellReadOnly: plan.shellReadOnly,
		},
	};
}
