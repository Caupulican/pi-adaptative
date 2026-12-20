import type { Api, Model } from "@caupulican/pi-ai";
import { resolveModelThinkingLevel } from "@caupulican/pi-ai/models";
import {
	type CompiledOrchestratorProfile,
	findProfileAgentForRole,
	hasProfileIndependenceConflict,
	resolveProfileProviderPolicy,
} from "../execution/swarm/orchestrator-profile-compiler.ts";
import { sameReviewModel } from "../expert-routing/independence.ts";
import { configuredModelCapabilityProfile, filterToolNamesForCapability } from "../models/model-capability.ts";
import { formatModelBinding, formatModelRef } from "../models/model-identity.ts";
import type { ModelRegistry } from "../models/model-registry.ts";
import { conversationTurnOrigin } from "../orchestration/attempt-agent-identity.ts";
import {
	MAX_ORCHESTRATION_COLLECTION_LENGTH,
	type OrchestrationModelBinding,
	type OrchestrationProfile,
	type ResourcePointer,
	type ReviewScopeSnapshot,
	type WorkerProfileExecutionContract,
	type WorkerRole,
	type WorkerVerifierProviderPolicy,
} from "../orchestration/contracts.ts";
import {
	formatOrchestrationModelRefusals,
	type OrchestrationModelUnusableCause,
	resolveConfiguredOrchestrationModelResolution,
	resolvePinnedOrchestrationModelResolution,
} from "../orchestration/model-binding.ts";
import { loadOwnerProfiles } from "../orchestration/profile-store.ts";
import type { SessionTaskProfileStore } from "../orchestration/session-task-profile-store.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import { type AttemptRuntimeState, attemptModelBinding } from "../orchestration/task-runtime-state.ts";
import type { ProfileRegistry } from "../settings/profile-registry.ts";
import type { ModelCapabilitySettings } from "../settings/settings-schema.ts";
import { isolatedReviewerWarning, selectReviewerSubagentModel } from "./review-loop.ts";
import { verifierBrief } from "./verifier-brief.ts";
import type { WorkerDelegationRequest } from "./worker-delegation-request.ts";
import { catalogWorkerResourcePointers, type WorkerResourceCatalogResourceLoader } from "./worker-resource-catalog.ts";

/** The settings this module reads, declared by the module itself; the composition root passes the SettingsManager. */
export interface WorkerProfileResolverSettingsSource {
	getModelCapabilitySettings(): Required<ModelCapabilitySettings>;
	getProfileRegistry(): ProfileRegistry;
	isProjectTrusted(): boolean;
}

export interface ResolvedWorkerProfile {
	model: Model<Api>;
	modelBinding: OrchestrationModelBinding;
	profile: OrchestrationProfile;
	verifierProviderPolicy?: WorkerVerifierProviderPolicy;
	/** Metadata-only pointers admitted from the profile-linked resource configuration. */
	resourcePointers: readonly ResourcePointer[];
	soul?: string;
	/** The soul of the bot this worker runs as; a worker compiled from this one as its base does not take it. */
	botSoul?: string;
}

export interface ResolvedWorkerProfilePreset {
	profile: OrchestrationProfile;
	/** Metadata-only pointers admitted from the profile-linked resource configuration. */
	resourcePointers: readonly ResourcePointer[];
	soul?: string;
	modelSelectionWarning?: string;
}

type SubjectModel = Pick<OrchestrationModelBinding, "provider" | "modelId">;

function verifierSubjectModels(
	attempts: readonly (AttemptRuntimeState | undefined)[],
	extra: readonly SubjectModel[] = [],
) {
	const seen = new Map<string, SubjectModel>();
	const add = (binding: SubjectModel | undefined) => {
		if (binding) seen.set(formatModelBinding(binding), { provider: binding.provider, modelId: binding.modelId });
	};
	for (const attempt of attempts) if (attempt) add(attemptModelBinding(attempt));
	for (const binding of extra) add(binding);
	return [...seen.values()];
}

export function verifierExcludeLeadModels(
	attempts: Readonly<Record<string, AttemptRuntimeState>>,
	request: Pick<WorkerDelegationRequest, "verificationOfAttemptId" | "reviewOf">,
	admittedAttempt?: AttemptRuntimeState,
): readonly SubjectModel[] {
	return verifierSubjectModels(
		[request.verificationOfAttemptId, request.reviewOf?.attemptId].map((id) => (id ? attempts[id] : undefined)),
		[...(request.reviewOf?.subjectModels ?? []), ...(admittedAttempt?.dispatch.reviewScope?.subjectModels ?? [])],
	);
}

export function verifierSameModelWarning(
	attempts: Readonly<Record<string, AttemptRuntimeState>>,
	request: Pick<WorkerDelegationRequest, "verificationOfTaskId" | "verificationOfAttemptId" | "reviewOf">,
	admittedBinding: SubjectModel,
	admittedAttempt?: AttemptRuntimeState,
): string | undefined {
	if (request.verificationOfTaskId === undefined && request.reviewOf === undefined) return undefined;
	const excluded = verifierExcludeLeadModels(attempts, request, admittedAttempt);
	return excluded.some((item) => sameReviewModel(item.modelId, admittedBinding.modelId))
		? isolatedReviewerWarning(formatModelBinding(admittedBinding))
		: undefined;
}

export function reviewScopeFromRequest(reviewOf: WorkerDelegationRequest["reviewOf"]): ReviewScopeSnapshot | undefined {
	if (!reviewOf) return undefined;
	const subjectTaskIds = [...new Set(reviewOf.reviewedSubjectTaskIds ?? [reviewOf.taskId])];
	const reviewedFiles = [...new Set(reviewOf.reviewedFiles ?? [])];
	return {
		subjectTaskIds,
		reviewedFiles,
		...(reviewOf.subjectModels?.length ? { subjectModels: reviewOf.subjectModels } : {}),
	};
}

export function resolvedReviewOf(
	reviewOf: WorkerDelegationRequest["reviewOf"],
	reviewScope: ReviewScopeSnapshot | undefined,
): WorkerDelegationRequest["reviewOf"] {
	if (!reviewOf) return undefined;
	if (!reviewScope) return reviewOf;
	return {
		...reviewOf,
		...(reviewScope.subjectTaskIds.length > 0 && !reviewOf.reviewedSubjectTaskIds
			? { reviewedSubjectTaskIds: reviewScope.subjectTaskIds }
			: {}),
		...(reviewOf.reviewedFiles === undefined ? { reviewedFiles: reviewScope.reviewedFiles } : {}),
		...(reviewScope.subjectModels?.length && !reviewOf.subjectModels
			? { subjectModels: reviewScope.subjectModels }
			: {}),
	};
}

/**
 * The skip-reason prefix of a plan verify step whose verifier cannot be set up. The plan executor reads it to hold the
 * step with words instead of parking it.
 */
export const PLAN_VERIFIER_UNAVAILABLE = "independent_verifier_unavailable";

/**
 * The read-only verifier form of a preset: the verifier role, no configured verifier, no dispatch, and the derived id
 * `<id>~verifier`, which the profile store never holds. Its write scope is empty, so it edits nothing.
 */
function readOnlyVerifierPreset(preset: ResolvedWorkerProfilePreset): ResolvedWorkerProfilePreset {
	const { verificationProfileId: _configured, ...profile } = preset.profile;
	return {
		profile: {
			...profile,
			profileId: `${profile.profileId}~verifier`,
			role: "verifier",
			readOnly: true,
			writePaths: [],
			dispatchProfileIds: [],
			requireIndependentVerification: false,
		},
		resourcePointers: preset.resourcePointers,
		...(preset.soul ? { soul: preset.soul } : {}),
	};
}

export interface WorkerProfileResolverOptions {
	agentDir: string;
	cwd: string;
	getSettingsManager(): WorkerProfileResolverSettingsSource;
	getResourceLoader(): WorkerResourceCatalogResourceLoader;
	getModelRegistry(): Pick<ModelRegistry, "find" | "getAvailable" | "hasConfiguredAuth" | "isModelInProviderScope">;
	getCompiledOrchestratorProfile?(): CompiledOrchestratorProfile | undefined;
	isModelAllowed?(model: Model<Api>): boolean;
	isModelLimited?(model: Model<Api>): boolean;
	modelUnusableCause(model: Model<Api>): OrchestrationModelUnusableCause | undefined;
	getTaskProfileStore(): SessionTaskProfileStore;
	onDiagnostic(message: string): void;
}

/** Check both the requested preset and the final profile, which can inherit a different role. */
export function workerProfileRoleRefusal(profile: OrchestrationProfile, verifierSubject: boolean): string | undefined {
	if (verifierSubject === (profile.role === "verifier")) return undefined;
	return verifierSubject ? "verification_profile_role_mismatch" : "verifier_profile_requires_runtime_dispatch";
}

export class WorkerProfileResolver {
	private readonly options: WorkerProfileResolverOptions;
	private readonly warnedDiagnostics = new Set<string>();

	constructor(options: WorkerProfileResolverOptions) {
		this.options = options;
	}

	catalog(): Array<{ profileId: string; role: string; description: string }> {
		return Array.from(this.loadProfiles().values(), (profile) => ({
			profileId: profile.profileId,
			role: profile.role,
			description: profile.description,
		}));
	}

	resolve(
		request: WorkerDelegationRequest,
		defaultProfileId: string | undefined,
	): { ok: true; resolved: ResolvedWorkerProfile } | { ok: false; reason: string } {
		const preset = this.resolvePreset(request, defaultProfileId);
		return preset.ok ? this.bindPreset(preset.resolved) : preset;
	}

	resolvePreset(
		request: WorkerDelegationRequest,
		defaultProfileId: string | undefined,
	): { ok: true; resolved: ResolvedWorkerProfilePreset } | { ok: false; reason: string } {
		const requestedProfileId = request.profileId?.trim();
		// Profiles are routing presets, not authority cages. Any loaded preset may be selected; the
		// execution controller independently intersects its materialized plan with inherited authority.
		const profileId = requestedProfileId || defaultProfileId;
		// A plan review's derived verifier exists only on its request: it is never stored, so it is not looked up.
		const derived = request.verifierPreset && request.reviewOf ? request.verifierPreset : undefined;
		const verifierSubject = request.verificationOfTaskId !== undefined || request.reviewOf !== undefined;
		return this.presetWithRoles(profileId, verifierSubject, derived);
	}

	/**
	 * The preset a profile id names (or a derived verifier given in its place), with the role rules a request of its kind must meet.
	 * A request's own resolution and a plan verify step's fallback to the default profile both pass through here.
	 */
	private presetWithRoles(
		profileId: string | undefined,
		verifierSubject: boolean,
		derived?: ResolvedWorkerProfilePreset,
	): { ok: true; resolved: ResolvedWorkerProfilePreset } | { ok: false; reason: string } {
		if (!profileId) return { ok: false, reason: "orchestration_profile_required" };
		const selected = derived ? { ok: true as const, resolved: derived } : this.resolveProfilePresetId(profileId);
		if (!selected.ok) return selected;
		const reason = workerProfileRoleRefusal(selected.resolved.profile, verifierSubject);
		return reason ? { ok: false, reason } : selected;
	}

	resolveVerifier(
		workerProfile: OrchestrationProfile,
		pin?: OrchestrationModelBinding,
		subjectProvider?: string,
	): { ok: true; resolved: ResolvedWorkerProfile } | { ok: false; reason: string } {
		const active = this.options.getCompiledOrchestratorProfile?.();
		const verifierId =
			active &&
			Object.keys(active.roleProfiles).find(
				(id) => active.roleProfiles[id]!.profileId === workerProfile.verificationProfileId,
			);
		const peerProviders = subjectProvider ? [subjectProvider] : [];
		if (active && verifierId && workerProfile.requireIndependentVerification) {
			const profile = active.roleProfiles[verifierId]!;
			if (profile.role !== "verifier") return { ok: false, reason: "verification_profile_role_mismatch" };
			return this.bindRolePreset(active, { profile, resourcePointers: [] }, pin, peerProviders, verifierId);
		}
		const preset = this.resolveVerifierPreset(workerProfile);
		if (!preset.ok) return preset;
		return active
			? this.bindRolePreset(active, preset.resolved, pin, peerProviders)
			: this.bindPreset(preset.resolved, pin);
	}

	/** Bots and workers share a role's routing and review requirements while keeping their own grant. */
	bindWorkerPolicy(
		preset: ResolvedWorkerProfilePreset | undefined,
		role: WorkerRole,
		pin?: OrchestrationModelBinding,
		peerProviders?: readonly string[],
		leaderRuntime?: boolean,
	):
		| { ok: true; base?: ResolvedWorkerProfile; orchestratorRole?: ResolvedWorkerProfile }
		| { ok: false; reason: string } {
		const active = this.bindOrchestratorRole(role, pin, peerProviders, leaderRuntime);
		if (active && !active.ok) return active;
		const base = preset && this.bindPreset(preset, pin ?? active?.resolved.modelBinding);
		if (base && !base.ok) return base;
		return { ok: true, base: base?.resolved, orchestratorRole: active?.resolved };
	}

	/** Select the active role's model without replacing an inherited worker grant. An owner pin stays fixed. */
	bindOrchestratorRole(
		role: WorkerRole,
		pin?: OrchestrationModelBinding,
		peerProviders?: readonly string[],
		leaderRuntime?: boolean,
	): { ok: true; resolved: ResolvedWorkerProfile } | { ok: false; reason: string } | undefined {
		const active = this.options.getCompiledOrchestratorProfile?.();
		if (!active) return undefined;
		const selection = findProfileAgentForRole(active, role, undefined, leaderRuntime);
		if (!selection) return undefined;
		const { profile } = selection;
		return this.bindRolePreset(active, { profile, resourcePointers: [] }, pin, peerProviders, selection.agentId);
	}

	private bindRolePreset(
		active: CompiledOrchestratorProfile,
		preset: ResolvedWorkerProfilePreset,
		pin: OrchestrationModelBinding | undefined,
		peerProviders: readonly string[] | undefined,
		agentId?: string,
	) {
		const eligible = this.eligibleRoleProfile(active, preset.profile, peerProviders, pin, agentId);
		if (!eligible.ok) return eligible;
		const bound = this.bindPreset({ ...preset, profile: eligible.profile }, pin);
		if (bound.ok && eligible.verifierProviderPolicy)
			bound.resolved.verifierProviderPolicy = eligible.verifierProviderPolicy;
		return bound;
	}

	private eligibleRoleProfile(
		active: CompiledOrchestratorProfile | undefined,
		profile: OrchestrationProfile,
		peerProviders: readonly string[] | undefined,
		pin?: OrchestrationModelBinding,
		agentId?: string,
		admitted?: WorkerVerifierProviderPolicy,
	):
		| { ok: true; profile: OrchestrationProfile; verifierProviderPolicy?: WorkerVerifierProviderPolicy }
		| { ok: false; reason: string } {
		const verifierProviderPolicy =
			profile.role === "verifier"
				? resolveProfileProviderPolicy(active, profile.role, agentId, admitted)
				: undefined;
		// Only a preview omits the subject list. A real verification must establish who did the work.
		if (verifierProviderPolicy?.requireIndependentProvider && peerProviders?.length === 0)
			return { ok: false, reason: "independent_verifier_subject_provider_unknown" };
		const independent = (binding: OrchestrationModelBinding) =>
			!peerProviders ||
			!hasProfileIndependenceConflict(
				active,
				profile.role,
				binding.provider,
				peerProviders,
				agentId,
				verifierProviderPolicy,
			);
		const eligible = (pin ? [pin] : profile.modelPolicy.candidates).filter(independent);
		if (!eligible.length) return { ok: false, reason: "provider_collision" };
		const registry = this.options.getModelRegistry();
		const candidates = eligible.filter((binding) => {
			const model = registry.find(binding.provider, binding.modelId);
			return !model || this.options.isModelAllowed?.(model) !== false;
		});
		if (!candidates.length) return { ok: false, reason: "worker_model_disallowed" };
		return {
			ok: true,
			profile: { ...profile, modelPolicy: { ...profile.modelPolicy, candidates } },
			verifierProviderPolicy,
		};
	}

	resolveVerifierPreset(
		workerProfile: OrchestrationProfile,
	): { ok: true; resolved: ResolvedWorkerProfilePreset } | { ok: false; reason: string } {
		if (!workerProfile.requireIndependentVerification || !workerProfile.verificationProfileId) {
			return { ok: false, reason: "independent_verifier_not_configured" };
		}
		return this.presetWithRoles(workerProfile.verificationProfileId, true);
	}

	/**
	 * The verifier a plan verify step runs as: the read-only verifier form of the subject's admitted profile. A subject with no local
	 * contract (it ran on a linked machine or in a managed lane) gets the form of the profile a plan step runs under by default, the
	 * default-profile path of `resolvePreset`. A configured verifier may be write-capable, so it is never used for a plan step.
	 */
	resolvePlanVerifierPresetForAttempt(
		attempt: AttemptRuntimeState | undefined,
		defaultProfileId: string | undefined,
		subjectAttempts?: readonly (AttemptRuntimeState | undefined)[],
	): { ok: true; resolved: ResolvedWorkerProfilePreset } | { ok: false; reason: string } {
		const contract = attempt?.dispatch.executionContract?.worker;
		const leadBinding = attempt && attemptModelBinding(attempt);
		const subjectModels = verifierSubjectModels([attempt, ...(subjectAttempts ?? [])]);
		return this.resolvePlanVerifierPreset(
			contract && leadBinding ? { ...contract, modelBinding: leadBinding } : contract,
			defaultProfileId,
			subjectModels,
		);
	}

	resolvePlanVerifierPreset(
		subject: WorkerProfileExecutionContract | undefined,
		defaultProfileId: string | undefined,
		subjectModels?: readonly SubjectModel[],
	): { ok: true; resolved: ResolvedWorkerProfilePreset } | { ok: false; reason: string } {
		if (subject) {
			const basePreset = readOnlyVerifierPreset({
				profile: subject.profile,
				resourcePointers: subject.resourcePointers,
				...(subject.soul ? { soul: subject.soul } : {}),
			});
			const subjectBinding = subject.modelBinding ?? basePreset.profile.modelPolicy.candidates[0];
			if (!subjectBinding) return { ok: true, resolved: basePreset };
			const registry = this.options.getModelRegistry();
			const availableModels = registry
				.getAvailable()
				.filter(
					(model) =>
						(typeof registry.isModelInProviderScope === "function"
							? registry.isModelInProviderScope(model)
							: true) && this.options.modelUnusableCause(model) === undefined,
				);
			const availableByRef = new Map(availableModels.map((model) => [formatModelRef(model), model]));
			const lead = { provider: subjectBinding.provider, id: subjectBinding.modelId };
			const excluded = [
				lead,
				...(subjectModels ?? []).map((item) => ({ provider: item.provider, id: item.modelId })),
			];
			const policy = basePreset.profile.modelPolicy;
			const configured = policy.candidates.flatMap(
				(candidate) => availableByRef.get(formatModelBinding(candidate)) ?? [],
			);
			const preferred = selectReviewerSubagentModel(lead, configured, undefined, excluded);
			const choice =
				preferred.mode === "distinct_subagent" || policy.mode === "fixed"
					? preferred
					: selectReviewerSubagentModel(lead, availableModels, undefined, excluded);
			const ordered: OrchestrationModelBinding[] = [];
			const fallback: OrchestrationModelBinding[] = [];
			const preserveOrder = policy.mode === "fixed" && choice.mode !== "distinct_subagent";
			const subjectIds = new Set(excluded.map((item) => item.id));
			let selected: OrchestrationModelBinding | undefined;
			for (const candidate of policy.candidates) {
				if (choice.mode === "distinct_subagent" && formatModelBinding(candidate) === choice.modelRef)
					selected ??= candidate;
				else if (!preserveOrder && subjectIds.has(candidate.modelId)) fallback.push(candidate);
				else ordered.push(candidate);
			}
			ordered.push(...fallback);
			if (choice.mode === "distinct_subagent") {
				const chosen = availableByRef.get(choice.modelRef);
				if (!chosen) return { ok: true, resolved: basePreset };
				if (!ordered.length) ordered.push(subjectBinding);
				ordered.unshift({
					provider: chosen.provider,
					modelId: chosen.id,
					thinkingLevel: resolveModelThinkingLevel(
						chosen,
						selected?.thinkingLevel ?? subjectBinding.thinkingLevel,
					),
				});
			}
			return {
				ok: true,
				resolved: {
					...basePreset,
					profile: {
						...basePreset.profile,
						modelPolicy: { ...policy, candidates: ordered.slice(0, MAX_ORCHESTRATION_COLLECTION_LENGTH) },
					},
					...(choice.mode === "distinct_subagent" ? {} : { modelSelectionWarning: choice.warning }),
				},
			};
		}
		const base = this.presetWithRoles(defaultProfileId, false);
		if (!base.ok) return { ok: false, reason: `${PLAN_VERIFIER_UNAVAILABLE}:${base.reason}` };
		return { ok: true, resolved: readOnlyVerifierPreset(base.resolved) };
	}

	bindPreset(
		preset: ResolvedWorkerProfilePreset,
		modelPin?: OrchestrationModelBinding,
	): { ok: true; resolved: ResolvedWorkerProfile } | { ok: false; reason: string } {
		const result = this.bindModel(preset, modelPin);
		if (result.ok && modelPin)
			result.resolved.profile.modelPolicy = { mode: "fixed", candidates: [result.resolved.modelBinding] };
		return result;
	}

	private bindModel(
		preset: ResolvedWorkerProfilePreset,
		pin?: OrchestrationModelBinding,
		skipModelRefs?: ReadonlySet<string>,
		runHold?: (model: Model<Api>) => OrchestrationModelUnusableCause | undefined,
		selection = preset.profile,
	): { ok: true; resolved: ResolvedWorkerProfile } | { ok: false; reason: string } {
		const unusable = (model: Model<Api>) =>
			runHold?.(model) ??
			this.options.modelUnusableCause(model) ??
			(!pin && selection.modelPolicy.mode === "ordered-fallback" && this.options.isModelLimited?.(model)
				? ("model_quota_exhausted" as const)
				: undefined);
		// Only selection sees a shortened queue. The admitted profile keeps its full policy for later attempts.
		if (!pin && skipModelRefs?.size && selection.modelPolicy.mode === "ordered-fallback") {
			const { candidates } = selection.modelPolicy;
			const remaining = candidates.filter((binding) => !skipModelRefs.has(formatModelBinding(binding)));
			if (!remaining.length && candidates.length)
				return {
					ok: false,
					reason: "orchestration_profile_model_unavailable:every candidate was judged unfit for this task",
				};
			selection = { ...selection, modelPolicy: { ...selection.modelPolicy, candidates: remaining } };
		}
		const registry = this.options.getModelRegistry();
		const outcome = pin
			? resolvePinnedOrchestrationModelResolution(pin, registry, unusable)
			: resolveConfiguredOrchestrationModelResolution(selection, registry, unusable);
		if (!outcome.ok) {
			const family = pin ? "orchestration_model_unavailable" : "orchestration_profile_model_unavailable";
			return { ok: false, reason: `${family}:${formatOrchestrationModelRefusals(outcome.refusals)}` };
		}
		return {
			ok: true,
			resolved: {
				model: outcome.resolved.model,
				modelBinding: outcome.resolved.binding,
				profile: structuredClone(preset.profile),
				resourcePointers: structuredClone(preset.resourcePointers),
				...(preset.soul ? { soul: preset.soul } : {}),
			},
		};
	}

	resolveContract(
		contract: WorkerProfileExecutionContract,
		skipModelRefs?: ReadonlySet<string>,
		/** Why a model is held off for the attempt's run (`ParentExecutionPolicy.runModelHold`); read before the host's cause. */
		runHold?: (model: Model<Api>) => OrchestrationModelUnusableCause | undefined,
		peerProviders: readonly string[] = [],
	): { ok: true; resolved: ResolvedWorkerProfile } | { ok: false; reason: string } {
		// Admission already fixed this contract. Live host controls may revoke execution, but mutable
		// profile files cannot retroactively redefine the model, resources, or authority snapshot.
		const pin = contract.profile.modelPolicy.mode === "ordered-fallback" ? undefined : contract.modelBinding;
		const active = contract.profile.role === "verifier" ? this.options.getCompiledOrchestratorProfile?.() : undefined;
		const eligible =
			active || contract.verifierProviderPolicy
				? this.eligibleRoleProfile(
						active,
						contract.profile,
						peerProviders,
						pin,
						undefined,
						contract.verifierProviderPolicy,
					)
				: undefined;
		if (eligible && !eligible.ok) return eligible;
		const result = this.bindModel(contract, pin, skipModelRefs, runHold, eligible?.profile);
		if (!result.ok) return result;
		if (eligible?.verifierProviderPolicy)
			result.resolved.verifierProviderPolicy = { ...eligible.verifierProviderPolicy };
		const { profile, model } = result.resolved;
		profile.toolNames = filterToolNamesForCapability(
			profile.toolNames,
			configuredModelCapabilityProfile(model, this.options.getSettingsManager()),
			model,
		);
		if (contract.botSoul) result.resolved.botSoul = contract.botSoul;
		return result;
	}

	private resolveProfilePresetId(
		profileId: string,
	): { ok: true; resolved: ResolvedWorkerProfilePreset } | { ok: false; reason: string } {
		const profile = this.loadProfiles().get(profileId);
		if (!profile) return { ok: false, reason: "orchestration_profile_not_found" };
		const linkedProfiles = profile.resourceProfileNames.map((name) =>
			this.options.getSettingsManager().getProfileRegistry().getProfile(name),
		);
		if (linkedProfiles.some((linked) => linked === undefined)) {
			return { ok: false, reason: "orchestration_resource_profile_not_found" };
		}
		const soul = linkedProfiles
			.flatMap((linked) => (linked?.soul ? [linked.soul] : []))
			.join("\n\n")
			.trim();
		const resourcePointers = catalogWorkerResourcePointers({
			cwd: this.options.cwd,
			resourceLoader: this.options.getResourceLoader(),
			resourceProfiles: linkedProfiles.filter(
				(linked): linked is NonNullable<typeof linked> => linked !== undefined,
			),
		});
		return {
			ok: true,
			resolved: {
				profile: structuredClone(profile),
				resourcePointers,
				...(soul ? { soul } : {}),
			},
		};
	}

	private reportOnce(diagnostic: string, path?: string): void {
		const key = `${path ?? "session"}\0${diagnostic}`;
		if (this.warnedDiagnostics.has(key)) return;
		this.warnedDiagnostics.add(key);
		const label = path === undefined ? "Session task profile ignored" : `Orchestration profile ignored (${path})`;
		this.options.onDiagnostic(`${label}: ${diagnostic}`);
	}

	private loadProfiles(): ReadonlyMap<string, OrchestrationProfile> {
		const loaded = loadOwnerProfiles(this.options);
		for (const { path, message } of loaded.diagnostics) this.reportOnce(message, path);
		const taskProfiles = this.options.getTaskProfileStore().load();
		for (const diagnostic of taskProfiles.diagnostics) this.reportOnce(diagnostic);
		const registry = new Map(loaded.profiles.map((profile) => [profile.profileId, profile]));
		for (const record of taskProfiles.records) {
			if (registry.has(record.profile.profileId)) continue;
			registry.set(record.profile.profileId, record.profile);
		}
		return registry;
	}
}

export function buildVerifierRequestForSnapshot(
	snapshot: Pick<TaskRuntimeProjection, "agents" | "tasks" | "attempts">,
	args: {
		subjectTaskId: string;
		subjectAttemptId: string;
		verifierProfileId: string;
		summary: string;
		artifactUris: readonly string[];
	},
): WorkerDelegationRequest {
	const subject = snapshot.attempts[args.subjectAttemptId];
	const receiptOrigin = subject?.dispatch.receiptOrigin;
	// The verifier reads the subject's words and work, so it carries the subject's origin.
	const turnOrigin = subject ? conversationTurnOrigin(snapshot, subject) : undefined;
	return {
		profileId: args.verifierProfileId,
		...(receiptOrigin ? { receiptOrigin } : {}),
		...(turnOrigin ? { turnOrigin } : {}),
		verificationOfTaskId: args.subjectTaskId,
		verificationOfAttemptId: args.subjectAttemptId,
		instructions: verifierBrief([
			{
				taskId: args.subjectTaskId,
				attemptId: args.subjectAttemptId,
				originalTask: subject?.dispatch.instructions,
				summary: args.summary,
				artifacts: args.artifactUris,
			},
		]),
	};
}

/** Attribute the admitted shipment model to the highest-precedence matching constraint. */
export function resolveModelRouteSource(options: {
	readonly pinnedContract: boolean;
	readonly modelPinBinding: { readonly provider: string; readonly modelId: string } | undefined;
	readonly authorityModel: { readonly provider: string; readonly modelId: string } | undefined;
	readonly shipmentModel: Model<Api>;
	readonly hasBasePreset: boolean;
}): "contract" | "model_pin" | "authority" | "profile" | "inherited" {
	if (options.pinnedContract) return "contract";
	if (
		options.modelPinBinding &&
		options.shipmentModel.provider === options.modelPinBinding.provider &&
		options.shipmentModel.id === options.modelPinBinding.modelId
	) {
		return "model_pin";
	}
	if (
		options.authorityModel &&
		options.shipmentModel.provider === options.authorityModel.provider &&
		options.shipmentModel.id === options.authorityModel.modelId
	) {
		return "authority";
	}
	return options.hasBasePreset ? "profile" : "inherited";
}
