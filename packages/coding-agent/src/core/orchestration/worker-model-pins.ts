import { isPlainRecord } from "../util/value-guards.ts";
import {
	MAX_ORCHESTRATION_MODEL_ID_LENGTH,
	MAX_ORCHESTRATION_MODEL_PROVIDER_LENGTH,
	ORCHESTRATION_THINKING_LEVELS,
	type OrchestrationModelBinding,
	WORKER_ROLES,
	type WorkerRole,
} from "./contracts.ts";

export type WorkerModelPinSource = "global" | "project" | "directoryProfile";

/** The entry that chose a resolved pin: the leader pin, a role entry, or the default standing in for a missing role entry. */
export type WorkerModelPinTier = "leader" | "role" | "default";

export interface WorkerModelPinsSettings {
	default?: OrchestrationModelBinding;
	/** The model and thinking level of every leader runtime (a bot with `leader: true`). Role and default pins never select it. */
	leader?: OrchestrationModelBinding;
	roles?: Partial<Record<WorkerRole, OrchestrationModelBinding>>;
}

export interface ResolvedWorkerModelPin {
	binding: OrchestrationModelBinding;
	source: WorkerModelPinSource;
	tier: WorkerModelPinTier;
}

/** The facts of one start that select its pin. A `WorkerDelegationRequest` satisfies it. */
export interface WorkerModelPinStart {
	/** The start is a leader bot's runtime; the leader pin, when set, selects its model. */
	readonly leaderRuntime?: boolean;
	/** The explicit `authority.model` is the bot record's own; the default pin steps aside for it. */
	readonly modelFromBotRecord?: boolean;
	readonly authority?: { readonly model?: unknown };
}

export type WorkerModelPinPolicy =
	| { status: "absent" }
	| { status: "invalid"; diagnostics: readonly string[] }
	| {
			status: "active";
			/** The leader runtime pin; absent when no layer sets `leader`. */
			leader?: ResolvedWorkerModelPin;
			byRole: Readonly<Partial<Record<WorkerRole, ResolvedWorkerModelPin>>>;
			/**
			 * Non-blocking configuration observations (e.g. role entries with no `default`, which
			 * leaves every unlisted role unpinned and admits any caller-requested model for it).
			 * Never gates admission — see resolveWorkerModelPin and the delegation-time
			 * `modelPinBypass` diagnostic in worker-delegation-controller.ts.
			 */
			diagnostics?: readonly string[];
	  };

export interface WorkerModelPinPolicyLayers {
	global?: unknown;
	project?: unknown;
	directoryProfile?: unknown;
}

interface NormalizedPinLayer {
	settings: WorkerModelPinsSettings;
	source: WorkerModelPinSource;
}

interface ParsedPinLayer {
	present: boolean;
	settings?: WorkerModelPinsSettings;
	diagnostics: string[];
}

const POLICY_KEYS = new Set(["default", "leader", "roles"]);
const BINDING_KEYS = new Set(["provider", "modelId", "thinkingLevel"]);
const WORKER_ROLE_SET: ReadonlySet<string> = new Set(WORKER_ROLES);
const THINKING_LEVEL_SET: ReadonlySet<string> = new Set(ORCHESTRATION_THINKING_LEVELS);

function cloneBinding(binding: OrchestrationModelBinding): OrchestrationModelBinding {
	return { ...binding };
}

function bindingDiagnostic(scope: WorkerModelPinSource, path: string, expectation: string): string {
	return `workerDelegation.modelPins.${path} in ${scope} settings must ${expectation}`;
}

function parseBinding(
	value: unknown,
	scope: WorkerModelPinSource,
	path: string,
	diagnostics: string[],
): OrchestrationModelBinding | undefined {
	if (!isPlainRecord(value)) {
		diagnostics.push(bindingDiagnostic(scope, path, "be an object"));
		return undefined;
	}
	const unknownKeys = Object.keys(value).filter((key) => !BINDING_KEYS.has(key));
	if (unknownKeys.length > 0) {
		diagnostics.push(bindingDiagnostic(scope, path, `contain only provider, modelId, and thinkingLevel`));
		return undefined;
	}
	const provider = typeof value.provider === "string" ? value.provider.trim() : "";
	if (!provider || provider.length > MAX_ORCHESTRATION_MODEL_PROVIDER_LENGTH) {
		diagnostics.push(
			bindingDiagnostic(
				scope,
				`${path}.provider`,
				`be a nonempty string of at most ${MAX_ORCHESTRATION_MODEL_PROVIDER_LENGTH} characters`,
			),
		);
	}
	const modelId = typeof value.modelId === "string" ? value.modelId.trim() : "";
	if (!modelId || modelId.length > MAX_ORCHESTRATION_MODEL_ID_LENGTH) {
		diagnostics.push(
			bindingDiagnostic(
				scope,
				`${path}.modelId`,
				`be a nonempty string of at most ${MAX_ORCHESTRATION_MODEL_ID_LENGTH} characters`,
			),
		);
	}
	const thinkingLevel = value.thinkingLevel;
	if (typeof thinkingLevel !== "string" || !THINKING_LEVEL_SET.has(thinkingLevel)) {
		diagnostics.push(
			bindingDiagnostic(scope, `${path}.thinkingLevel`, `be one of ${ORCHESTRATION_THINKING_LEVELS.join(", ")}`),
		);
	}
	if (!provider || !modelId || typeof thinkingLevel !== "string" || !THINKING_LEVEL_SET.has(thinkingLevel)) {
		return undefined;
	}
	return {
		provider,
		modelId,
		thinkingLevel: thinkingLevel as OrchestrationModelBinding["thinkingLevel"],
	};
}

function parseLayer(value: unknown, scope: WorkerModelPinSource): ParsedPinLayer {
	if (value === undefined) return { present: false, diagnostics: [] };
	const diagnostics: string[] = [];
	if (!isPlainRecord(value)) {
		return {
			present: true,
			diagnostics: [`workerDelegation.modelPins in ${scope} settings must be an object`],
		};
	}
	const unknownKeys = Object.keys(value).filter((key) => !POLICY_KEYS.has(key));
	if (unknownKeys.length > 0) {
		diagnostics.push(
			`workerDelegation.modelPins in ${scope} settings contains unknown fields: ${unknownKeys.join(", ")}`,
		);
	}
	const settings: WorkerModelPinsSettings = {};
	if (Object.hasOwn(value, "default")) {
		const binding = parseBinding(value.default, scope, "default", diagnostics);
		if (binding) settings.default = binding;
	}
	if (Object.hasOwn(value, "leader")) {
		const binding = parseBinding(value.leader, scope, "leader", diagnostics);
		if (binding) settings.leader = binding;
	}
	if (Object.hasOwn(value, "roles")) {
		if (!isPlainRecord(value.roles)) {
			diagnostics.push(`workerDelegation.modelPins.roles in ${scope} settings must be an object`);
		} else {
			const roles: Partial<Record<WorkerRole, OrchestrationModelBinding>> = {};
			for (const [role, candidate] of Object.entries(value.roles)) {
				if (!WORKER_ROLE_SET.has(role)) {
					diagnostics.push(`workerDelegation.modelPins.roles in ${scope} settings contains unknown role: ${role}`);
					continue;
				}
				const binding = parseBinding(candidate, scope, `roles.${role}`, diagnostics);
				if (binding) roles[role as WorkerRole] = binding;
			}
			settings.roles = roles;
		}
	}
	return { present: true, settings, diagnostics };
}

function leaderPinFromLayer(layer: NormalizedPinLayer | undefined): ResolvedWorkerModelPin | undefined {
	const binding = layer?.settings.leader;
	return layer && binding ? { binding: cloneBinding(binding), source: layer.source, tier: "leader" } : undefined;
}

function pinFromLayer(layer: NormalizedPinLayer | undefined, role: WorkerRole): ResolvedWorkerModelPin | undefined {
	if (!layer) return undefined;
	const roleBinding = layer.settings.roles?.[role];
	const binding = roleBinding ?? layer.settings.default;
	return binding
		? { binding: cloneBinding(binding), source: layer.source, tier: roleBinding ? "role" : "default" }
		: undefined;
}

function pinFromLocalLayers(
	directoryLayer: NormalizedPinLayer | undefined,
	projectLayer: NormalizedPinLayer | undefined,
	role: WorkerRole,
): ResolvedWorkerModelPin | undefined {
	const roleLayer = directoryLayer?.settings.roles?.[role]
		? directoryLayer
		: projectLayer?.settings.roles?.[role]
			? projectLayer
			: undefined;
	const roleBinding = roleLayer?.settings.roles?.[role];
	if (roleLayer && roleBinding) {
		return {
			binding: cloneBinding(roleBinding),
			source: roleLayer.source,
			tier: "role",
		};
	}
	const defaultLayer = directoryLayer?.settings.default
		? directoryLayer
		: projectLayer?.settings.default
			? projectLayer
			: undefined;
	return defaultLayer?.settings.default
		? { binding: cloneBinding(defaultLayer.settings.default), source: defaultLayer.source, tier: "default" }
		: undefined;
}

/** Compile independently validated settings scopes into one immutable admission policy. */
export function compileWorkerModelPinPolicy(layers: WorkerModelPinPolicyLayers): WorkerModelPinPolicy {
	const global = parseLayer(layers.global, "global");
	const project = parseLayer(layers.project, "project");
	const directoryProfile = parseLayer(layers.directoryProfile, "directoryProfile");
	const diagnostics = [...global.diagnostics, ...project.diagnostics, ...directoryProfile.diagnostics];
	if (diagnostics.length > 0) return { status: "invalid", diagnostics };
	if (!global.present && !project.present && !directoryProfile.present) return { status: "absent" };

	const globalLayer = global.settings ? { settings: global.settings, source: "global" as const } : undefined;
	const projectLayer = project.settings ? { settings: project.settings, source: "project" as const } : undefined;
	const directoryLayer = directoryProfile.settings
		? { settings: directoryProfile.settings, source: "directoryProfile" as const }
		: undefined;
	const byRole: Partial<Record<WorkerRole, ResolvedWorkerModelPin>> = {};
	for (const role of WORKER_ROLES) {
		const pin = pinFromLayer(globalLayer, role) ?? pinFromLocalLayers(directoryLayer, projectLayer, role);
		if (pin) byRole[role] = pin;
	}
	const leader =
		leaderPinFromLayer(globalLayer) ?? leaderPinFromLayer(directoryLayer) ?? leaderPinFromLayer(projectLayer);
	if (Object.keys(byRole).length === 0 && !leader) return { status: "absent" };

	// A roles-only config (no `default` in any layer) leaves every unlisted role unpinned: a caller
	// can delegate with an unlisted role plus an explicit model and admission never sees a pin to
	// enforce. That's not a blocking error (the owner may intend it), but it must be observable.
	// A leader-only config has no role entries, so there is nothing to leave unpinned.
	const hasDefault = Boolean(
		globalLayer?.settings.default ?? projectLayer?.settings.default ?? directoryLayer?.settings.default,
	);
	const unpinnedRoles = WORKER_ROLES.filter((role) => !(role in byRole));
	const policyDiagnostics =
		!hasDefault && Object.keys(byRole).length > 0 && unpinnedRoles.length > 0
			? [
					`workerDelegation.modelPins configures role entries but no default: ${unpinnedRoles.join(", ")} remain unpinned and admit any caller-requested model. Add a default to close the gap.`,
				]
			: [];
	return {
		status: "active",
		...(leader ? { leader } : {}),
		byRole,
		...(policyDiagnostics.length > 0 ? { diagnostics: policyDiagnostics } : {}),
	};
}

function clonePin(pin: ResolvedWorkerModelPin): ResolvedWorkerModelPin {
	return { binding: cloneBinding(pin.binding), source: pin.source, tier: pin.tier };
}

/** An owner pin that cannot run keeps the refusal causes its resolver reported: `...:<role>:<causes>`. */
export function pinnedModelSkipReason(
	pin: ResolvedWorkerModelPin | undefined,
	role: WorkerRole,
	refusal: string,
): string {
	if (!pin || !refusal.startsWith("orchestration_model_unavailable:")) return refusal;
	return `worker_model_pin_unavailable:${pin.tier === "leader" ? "leader" : role}:${refusal.slice(refusal.indexOf(":") + 1)}`;
}

/** The leader runtime pin of an active policy, cloned; undefined when no layer sets `leader`. */
export function resolveLeaderModelPin(policy: WorkerModelPinPolicy): ResolvedWorkerModelPin | undefined {
	return policy.status === "active" && policy.leader ? clonePin(policy.leader) : undefined;
}

/**
 * The pin that fixes one start's model. A leader runtime takes the leader pin when one is set. Otherwise the role's
 * entry applies, or the default when no role entry exists. The default is the fallback for a worker that states no
 * model, so it steps aside for the bot record's own explicit model. Role and leader pins always apply.
 */
export function resolveWorkerModelPin(
	policy: WorkerModelPinPolicy,
	role: WorkerRole,
	start: WorkerModelPinStart = {},
): ResolvedWorkerModelPin | undefined {
	if (policy.status !== "active") return undefined;
	if (start.leaderRuntime === true && policy.leader) return clonePin(policy.leader);
	const pin = policy.byRole[role];
	if (!pin) return undefined;
	const botRecordModel = start.modelFromBotRecord === true && start.authority?.model !== undefined;
	if (pin.tier === "default" && botRecordModel) return undefined;
	return clonePin(pin);
}

/** True when an active policy pins at least one role or the default; a leader-only policy pins no delegate call. */
export function hasRolePins(policy: WorkerModelPinPolicy): boolean {
	return policy.status === "active" && Object.keys(policy.byRole).length > 0;
}

/**
 * True when a start's explicit model runs with no pin enforcing it: a roles-only policy left its role unlisted. A
 * default that steps aside for the bot record is not a bypass, and neither is a leader-only policy's delegate worker.
 */
export function isPinBypass(policy: WorkerModelPinPolicy, role: WorkerRole, start: WorkerModelPinStart): boolean {
	return (
		policy.status === "active" &&
		Object.keys(policy.byRole).length > 0 &&
		start.authority?.model !== undefined &&
		!policy.byRole[role] &&
		resolveWorkerModelPin(policy, role, start) === undefined
	);
}

/**
 * What a bot start states about its model. A profile-backed bot states none. Under a leader pin a leader runtime states
 * none either (the pin is the only model statement). Any other bot sends its record's model, which outranks the default
 * pin; `flags` go on the start request as they are.
 */
export function botStartModelStance(
	policy: WorkerModelPinPolicy,
	bot: { readonly leader?: boolean; readonly profileId?: string },
): { readonly ownModel: boolean; readonly flags: { leaderRuntime?: true; modelFromBotRecord?: true } } {
	const leaderPinned = bot.leader === true && resolveLeaderModelPin(policy) !== undefined;
	const ownModel = !bot.profileId && !leaderPinned;
	return {
		ownModel,
		flags: {
			...(bot.leader === true ? { leaderRuntime: true as const } : {}),
			...(ownModel ? { modelFromBotRecord: true as const } : {}),
		},
	};
}
