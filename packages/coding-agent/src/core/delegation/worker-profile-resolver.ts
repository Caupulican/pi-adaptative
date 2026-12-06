import type { Api, Model } from "@caupulican/pi-ai";
import { resolveModelThinkingLevel } from "@caupulican/pi-ai/models";
import { deriveModelCapabilityProfile, filterToolNamesForCapability } from "../model-capability.ts";
import type { ModelRegistry } from "../model-registry.ts";
import { conversationTurnOrigin } from "../orchestration/attempt-agent-identity.ts";
import {
	MAX_ORCHESTRATION_COLLECTION_LENGTH,
	type OrchestrationModelBinding,
	type OrchestrationProfile,
	type ResourcePointer,
	type ReviewScopeSnapshot,
	type WorkerProfileExecutionContract,
} from "../orchestration/contracts.ts";
import {
	formatOrchestrationModelRefusals,
	type OrchestrationModelUnusableCause,
	resolveConfiguredOrchestrationModelResolution,
	resolvePinnedOrchestrationModelResolution,
} from "../orchestration/model-binding.ts";
import { OrchestrationProfileStore } from "../orchestration/profile-store.ts";
import type { SessionTaskProfileStore } from "../orchestration/session-task-profile-store.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import { type AttemptRuntimeState, attemptModelBinding } from "../orchestration/task-runtime-state.ts";
import type { ProfileRegistry } from "../profile-registry.ts";
import type { ModelCapabilitySettings } from "../settings/settings-schema.ts";
import { selectReviewerSubagentModel } from "./review-loop.ts";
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

export function verifierExcludeLeadModels(
	attempts: Readonly<Record<string, AttemptRuntimeState>>,
	request: Pick<WorkerDelegationRequest, "verificationOfAttemptId" | "reviewOf">,
	admittedAttempt?: AttemptRuntimeState,
): ReadonlyArray<{ readonly provider: string; readonly modelId: string }> {
	const seen = new Map<string, { readonly provider: string; readonly modelId: string }>();
	const add = (binding: { readonly provider: string; readonly modelId: string } | undefined) => {
		if (!binding) return;
		seen.set(`${binding.provider}/${binding.modelId}`, { provider: binding.provider, modelId: binding.modelId });
	};
	for (const attemptId of [request.verificationOfAttemptId, request.reviewOf?.attemptId]) {
		const attempt = attemptId ? attempts[attemptId] : undefined;
		if (attempt) add(attemptModelBinding(attempt));
	}
	for (const model of request.reviewOf?.subjectModels ?? []) add(model);
	for (const model of admittedAttempt?.dispatch.reviewScope?.subjectModels ?? []) add(model);
	return [...seen.values()];
}

export function verifierSameModelWarning(
	attempts: Readonly<Record<string, AttemptRuntimeState>>,
	request: Pick<WorkerDelegationRequest, "verificationOfTaskId" | "verificationOfAttemptId" | "reviewOf">,
	admittedBinding: Pick<OrchestrationModelBinding, "provider" | "modelId">,
	admittedAttempt?: AttemptRuntimeState,
): string | undefined {
	if (request.verificationOfTaskId === undefined && request.reviewOf === undefined) return undefined;
	const excluded = verifierExcludeLeadModels(attempts, request, admittedAttempt);
	if (
		!excluded.some((item) => item.provider === admittedBinding.provider && item.modelId === admittedBinding.modelId)
	) {
		return undefined;
	}
	return `No second distinct model is available; falling back to an isolated subagent on ${admittedBinding.provider}/${admittedBinding.modelId}.`;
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
	getModelRegistry(): ModelRegistry;
	modelUnusableCause(model: Model<Api>): OrchestrationModelUnusableCause | undefined;
	getTaskProfileStore(): SessionTaskProfileStore;
	onDiagnostic(message: string): void;
}

interface LoadedWorkerProfiles {
	profiles: OrchestrationProfile[];
	registry: ReadonlyMap<string, OrchestrationProfile>;
}

export class WorkerProfileResolver {
	private readonly options: WorkerProfileResolverOptions;
	private readonly warnedDiagnostics = new Set<string>();

	constructor(options: WorkerProfileResolverOptions) {
		this.options = options;
	}

	catalog(): Array<{ profileId: string; role: string; description: string }> {
		const loaded = this.loadProfiles();
		return loaded.profiles.map((profile) => ({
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
		const role = selected.resolved.profile.role;
		if (verifierSubject && role !== "verifier") {
			return { ok: false, reason: "verification_profile_role_mismatch" };
		}
		if (!verifierSubject && role === "verifier") {
			return { ok: false, reason: "verifier_profile_requires_runtime_dispatch" };
		}
		return selected;
	}

	resolveVerifier(
		workerProfile: OrchestrationProfile,
	): { ok: true; resolved: ResolvedWorkerProfile } | { ok: false; reason: string } {
		const preset = this.resolveVerifierPreset(workerProfile);
		return preset.ok ? this.bindPreset(preset.resolved) : preset;
	}

	resolveVerifierPreset(
		workerProfile: OrchestrationProfile,
	): { ok: true; resolved: ResolvedWorkerProfilePreset } | { ok: false; reason: string } {
		if (!workerProfile.requireIndependentVerification || !workerProfile.verificationProfileId) {
			return { ok: false, reason: "independent_verifier_not_configured" };
		}
		const selected = this.resolveProfilePresetId(workerProfile.verificationProfileId);
		if (!selected.ok) return selected;
		if (selected.resolved.profile.role !== "verifier") {
			return { ok: false, reason: "verification_profile_role_mismatch" };
		}
		return selected;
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
		const leadBinding = attempt ? attemptModelBinding(attempt) : contract?.modelBinding;
		const subjectModels = [
			...new Map(
				[attempt, ...(subjectAttempts ?? [])]
					.map((entry) => (entry ? attemptModelBinding(entry) : undefined))
					.filter((binding): binding is OrchestrationModelBinding => binding !== undefined)
					.map((binding) => [
						`${binding.provider}/${binding.modelId}`,
						{ provider: binding.provider, modelId: binding.modelId },
					]),
			).values(),
		];
		return this.resolvePlanVerifierPreset(
			contract && leadBinding ? { ...contract, modelBinding: leadBinding } : contract,
			defaultProfileId,
			subjectModels,
		);
	}

	resolvePlanVerifierPreset(
		subject: WorkerProfileExecutionContract | undefined,
		defaultProfileId: string | undefined,
		subjectModels?: ReadonlyArray<{ readonly provider: string; readonly modelId: string }>,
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
			const availableByRef = new Map(availableModels.map((model) => [`${model.provider}/${model.id}`, model]));
			const lead = { provider: subjectBinding.provider, id: subjectBinding.modelId };
			const excluded = [
				lead,
				...(subjectModels ?? []).map((item) => ({ provider: item.provider, id: item.modelId })),
			];
			const toCandidate = (model: Model<Api>) => ({ provider: model.provider, id: model.id, available: true });
			const policy = basePreset.profile.modelPolicy;
			const configuredAvailable = policy.candidates.flatMap((candidate) => {
				const model = availableByRef.get(`${candidate.provider}/${candidate.modelId}`);
				return model ? [{ candidate, model }] : [];
			});
			const configuredChoice = selectReviewerSubagentModel(
				lead,
				configuredAvailable.map(({ model }) => toCandidate(model)),
				undefined,
				excluded,
			);
			const choice =
				configuredChoice.mode === "distinct_subagent" || policy.mode === "fixed"
					? configuredChoice
					: selectReviewerSubagentModel(lead, availableModels.map(toCandidate), undefined, excluded);
			const partitionModelCandidates = (candidates: readonly OrchestrationModelBinding[]) => {
				const isSubjectModel = (candidate: Pick<OrchestrationModelBinding, "provider" | "modelId">) =>
					excluded.some((item) => item.provider === candidate.provider && item.id === candidate.modelId);
				return [
					...candidates.filter((candidate) => !isSubjectModel(candidate)),
					...candidates.filter(isSubjectModel),
				];
			};
			if (choice.mode !== "distinct_subagent") {
				const reordered = policy.mode === "fixed" ? policy.candidates : partitionModelCandidates(policy.candidates);
				return {
					ok: true,
					resolved: {
						...basePreset,
						profile: {
							...basePreset.profile,
							modelPolicy: {
								...policy,
								candidates: reordered.slice(0, MAX_ORCHESTRATION_COLLECTION_LENGTH),
							},
						},
						modelSelectionWarning: choice.warning,
					},
				};
			}
			const configuredMatch = configuredAvailable.find(
				({ model }) => `${model.provider}/${model.id}` === choice.modelRef,
			);
			const chosen = configuredMatch?.model ?? availableByRef.get(choice.modelRef);
			if (!chosen) return { ok: true, resolved: basePreset };
			const distinctBinding: OrchestrationModelBinding = {
				provider: chosen.provider,
				modelId: chosen.id,
				thinkingLevel: resolveModelThinkingLevel(
					chosen,
					configuredMatch?.candidate.thinkingLevel ?? subjectBinding.thinkingLevel,
				),
			};
			const fallbackCandidates = policy.candidates.filter(
				(candidate) =>
					!(candidate.provider === distinctBinding.provider && candidate.modelId === distinctBinding.modelId),
			);
			const orderedFallbacks = partitionModelCandidates(fallbackCandidates);
			return {
				ok: true,
				resolved: {
					...basePreset,
					profile: {
						...basePreset.profile,
						modelPolicy: {
							mode: policy.mode,
							candidates: [
								distinctBinding,
								...(orderedFallbacks.length > 0 ? orderedFallbacks : [subjectBinding]),
							].slice(0, MAX_ORCHESTRATION_COLLECTION_LENGTH),
						},
					},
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
		const outcome = modelPin
			? resolvePinnedOrchestrationModelResolution(modelPin, this.options.getModelRegistry(), (model) =>
					this.options.modelUnusableCause(model),
				)
			: resolveConfiguredOrchestrationModelResolution(preset.profile, this.options.getModelRegistry(), (model) =>
					this.options.modelUnusableCause(model),
				);
		if (!outcome.ok) {
			const family = modelPin ? "orchestration_model_unavailable" : "orchestration_profile_model_unavailable";
			return { ok: false, reason: `${family}:${formatOrchestrationModelRefusals(outcome.refusals)}` };
		}
		const resolvedModel = outcome.resolved;
		return {
			ok: true,
			resolved: {
				model: resolvedModel.model,
				modelBinding: resolvedModel.binding,
				profile: modelPin
					? {
							...structuredClone(preset.profile),
							modelPolicy: { mode: "fixed", candidates: [resolvedModel.binding] },
						}
					: structuredClone(preset.profile),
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
	): { ok: true; resolved: ResolvedWorkerProfile } | { ok: false; reason: string } {
		// Admission already fixed this contract. Live host controls may revoke execution, but mutable
		// profile files cannot retroactively redefine the model, resources, or authority snapshot.
		// A routed worker's contract carries its routing order as an ordered-fallback policy: the first
		// candidate not exhausted is where it runs, so a quota failure moves it on retry. A fixed policy
		// runs on the admitted binding or not at all.
		const unusableCause = (model: Model<Api>) => runHold?.(model) ?? this.options.modelUnusableCause(model);
		// A queued route judged unfit on some candidates resolves past them (`skipModelRefs`); the resolved profile keeps
		// the contract's full candidate list, so only the resolution sees the remaining order.
		const candidates = contract.profile.modelPolicy.candidates;
		const remaining = candidates.filter((binding) => !skipModelRefs?.has(`${binding.provider}/${binding.modelId}`));
		if (contract.profile.modelPolicy.mode === "ordered-fallback" && remaining.length === 0 && candidates.length > 0)
			return {
				ok: false,
				reason: "orchestration_profile_model_unavailable:every candidate was judged unfit for this task",
			};
		const outcome =
			contract.profile.modelPolicy.mode === "ordered-fallback"
				? resolveConfiguredOrchestrationModelResolution(
						{ ...contract.profile, modelPolicy: { ...contract.profile.modelPolicy, candidates: remaining } },
						this.options.getModelRegistry(),
						unusableCause,
					)
				: resolvePinnedOrchestrationModelResolution(
						contract.modelBinding,
						this.options.getModelRegistry(),
						unusableCause,
					);
		if (!outcome.ok) {
			// A fixed contract runs on its admitted binding, so it reports the model family the start path reports.
			const family =
				contract.profile.modelPolicy.mode === "ordered-fallback"
					? "orchestration_profile_model_unavailable"
					: "orchestration_model_unavailable";
			return { ok: false, reason: `${family}:${formatOrchestrationModelRefusals(outcome.refusals)}` };
		}
		const resolvedModel = outcome.resolved;
		const profile = structuredClone(contract.profile);
		profile.toolNames = filterToolNamesForCapability(
			profile.toolNames,
			deriveModelCapabilityProfile({
				contextWindow: resolvedModel.model.contextWindow,
				mode: this.options.getSettingsManager().getModelCapabilitySettings().mode,
			}),
			resolvedModel.model,
		);
		return {
			ok: true,
			resolved: {
				model: resolvedModel.model,
				modelBinding: resolvedModel.binding,
				profile,
				resourcePointers: structuredClone(contract.resourcePointers),
				...(contract.soul ? { soul: contract.soul } : {}),
				...(contract.botSoul ? { botSoul: contract.botSoul } : {}),
			},
		};
	}

	private resolveProfilePresetId(
		profileId: string,
		loaded: LoadedWorkerProfiles = this.loadProfiles(),
	): { ok: true; resolved: ResolvedWorkerProfilePreset } | { ok: false; reason: string } {
		const profile = loaded.registry.get(profileId);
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

	private loadProfiles(): LoadedWorkerProfiles {
		const loaded = new OrchestrationProfileStore({
			agentDir: this.options.agentDir,
			cwd: this.options.cwd,
			projectTrusted: this.options.getSettingsManager().isProjectTrusted(),
		}).load();
		for (const diagnostic of loaded.diagnostics) {
			const key = `${diagnostic.path}\0${diagnostic.message}`;
			if (this.warnedDiagnostics.has(key)) continue;
			this.warnedDiagnostics.add(key);
			this.options.onDiagnostic(`Orchestration profile ignored (${diagnostic.path}): ${diagnostic.message}`);
		}
		const taskProfiles = this.options.getTaskProfileStore().load();
		for (const diagnostic of taskProfiles.diagnostics) {
			const key = `session\0${diagnostic}`;
			if (this.warnedDiagnostics.has(key)) continue;
			this.warnedDiagnostics.add(key);
			this.options.onDiagnostic(`Session task profile ignored: ${diagnostic}`);
		}
		const profiles = [...loaded.profiles];
		const registry = new Map(loaded.profiles.map((profile) => [profile.profileId, profile]));
		for (const record of taskProfiles.records) {
			if (registry.has(record.profile.profileId)) continue;
			profiles.push(record.profile);
			registry.set(record.profile.profileId, record.profile);
		}
		return { profiles, registry };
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
