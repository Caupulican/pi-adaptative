import { isDeepStrictEqual } from "node:util";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import { agentBasisTurnOrigin, agentTurnBasis, agentTurnDispatch } from "../orchestration/agent-turn-basis.ts";
import { workerIdForAttempt } from "../orchestration/attempt-agent-identity.ts";
import type {
	AgentBindingContract,
	OrchestrationDispatchRequest,
	ResourcePointer,
	WorkerExecutionContract,
	WorkerProfileExecutionContract,
} from "../orchestration/contracts.ts";
import type { TaskRuntimeProjection } from "../orchestration/task-runtime.ts";
import { NONTERMINAL_WORKER_ATTEMPT_STATUSES } from "../orchestration/task-runtime-state.ts";
import { workerPromptSoul } from "../orchestration/worker-execution-contract.ts";
import type { WorkerLaneIsolation } from "./worker-lane-isolation.ts";
import type { WorkerLifecycle } from "./worker-lifecycle.ts";

/**
 * Normalized description of ONE specialization, derived from the compiled execution contract.
 *
 * Only semantics are compared. Compiler-generated profile ids, contract schema/session provenance
 * and record timestamps are deliberately absent: `adaptiveProfileId` hashes an order-sensitive
 * descriptor, so equal effective authority can carry two different names and two different requests
 * can carry the same name. Sets are canonicalized because tool and path grants are sets; resource
 * pointers keep their order because that order drives prompt materialization and model fallback.
 */
export interface WorkerSpecializationFingerprint {
	role: string;
	provider: string;
	modelId: string;
	thinkingLevel: string;
	/** Fallback candidates in policy order: a different ladder is a different admitted binding. */
	modelPolicy: string;
	cwd: string;
	capabilities: readonly string[];
	toolNames: readonly string[];
	readPaths: readonly string[];
	writePaths: readonly string[];
	deniedPaths: readonly string[];
	/** Effective budget ceiling: reusing a context under a newly tightened budget is not the same work. */
	budget: string;
	/** Process-execution policy admitted for this specialization, when the profile carries one. */
	executionPolicy: string;
	/** Lineage bounds admitted with the profile. */
	delegationLimits: string;
	/** Resolved identity prompt: different prompt identity is a different specialist. */
	soul: string;
	/** Owner-selected resource profile names, in the order the profile declares them. */
	resourceProfileNames: readonly string[];
	/** Mandatory-verification policy, independent of whether a verifier contract is attached. */
	requireIndependentVerification: boolean;
	/** Worktree lane this specialization is bound to, when the dispatcher claimed one. */
	worktreeLaneKey: string;
	/** Ordered: resource order changes the materialized prompt, so it is part of the specialization. */
	resources: readonly string[];
	/**
	 * Physical workspace identity, as the directory backend spells it under one fixed nonce. A
	 * different physical directory is different work even when the path spelling matches.
	 */
	namespaceKey: string;
	/** The verifier this specialization is required to run with, described the same way. */
	verifier?: Omit<WorkerSpecializationFingerprint, "verifier">;
	/** The report offers a routine's `progress` section: a different report contract is different work. Absent otherwise. */
	reportsProgress?: true;
	reportsLeaderActions?: true;
}

function canonicalSet(values: readonly string[]): readonly string[] {
	return [...new Set(values)].sort();
}

function describeResourcePointer(pointer: ResourcePointer): string {
	// Identity AND content reference: a pointer id alone would treat a re-pointed resource as equal.
	// `digest`/`metadata` are explicit contract fields, so a pointer that names the same URI with a
	// different admitted version is a different resource here, exactly as legacy authority narrowing
	// already treats it.
	return JSON.stringify([
		pointer.kind,
		pointer.id,
		pointer.uri,
		pointer.readOnly === true,
		pointer.digest ?? null,
		pointer.metadata ?? null,
	]);
}

/** Stable text for an optional structured policy value; absence and presence must not compare equal. */
function describeOptionalPolicy(value: unknown): string {
	return value === undefined ? "" : JSON.stringify(value);
}

function describeProfileContract(
	contract: WorkerProfileExecutionContract,
	selectedResourcePointerIds: readonly string[] | undefined,
	namespaceKey: string,
	worktreeLaneKey?: string,
): Omit<WorkerSpecializationFingerprint, "verifier"> {
	const selected = new Set(selectedResourcePointerIds ?? contract.resourcePointers.map((pointer) => pointer.id));
	return {
		role: contract.profile.role,
		provider: contract.modelBinding.provider,
		modelId: contract.modelBinding.modelId,
		thinkingLevel: contract.modelBinding.thinkingLevel ?? "off",
		modelPolicy: describeOptionalPolicy(contract.profile.modelPolicy),
		cwd: contract.authority.cwd ?? "",
		capabilities: canonicalSet(contract.authority.capabilities),
		toolNames: canonicalSet(contract.authority.toolNames),
		readPaths: canonicalSet(contract.authority.readPaths),
		writePaths: canonicalSet(contract.authority.writePaths),
		deniedPaths: canonicalSet(contract.authority.deniedPaths),
		budget: describeOptionalPolicy(contract.authority.budget),
		executionPolicy: describeOptionalPolicy(contract.profile.executionPolicy),
		delegationLimits: describeOptionalPolicy(contract.profile.delegationLimits),
		soul: workerPromptSoul(contract) ?? "",
		resourceProfileNames: [...contract.profile.resourceProfileNames],
		requireIndependentVerification: contract.profile.requireIndependentVerification === true,
		worktreeLaneKey: worktreeLaneKey ?? "",
		resources: contract.resourcePointers.filter((pointer) => selected.has(pointer.id)).map(describeResourcePointer),
		namespaceKey,
		...(contract.profile.reportsProgress === true ? { reportsProgress: true as const } : {}),
		...(contract.profile.reportsLeaderActions === true ? { reportsLeaderActions: true as const } : {}),
	};
}

/** The physical workspace root one compiled profile contract executes in. */
export function workerContractWorkspaceRoot(contract: WorkerProfileExecutionContract): string | undefined {
	return contract.executionContext?.attachment.root ?? contract.authority.cwd;
}

/** Describe the specialization one compiled contract materializes, for comparison only. */
export function describeWorkerSpecialization(
	contract: WorkerExecutionContract,
	selectedResourcePointerIds: readonly string[] | undefined,
	namespaceKeyOf: (root: string | undefined) => string,
	worktreeLaneKey?: string,
): WorkerSpecializationFingerprint {
	return {
		...describeProfileContract(
			contract.worker,
			selectedResourcePointerIds,
			namespaceKeyOf(workerContractWorkspaceRoot(contract.worker)),
			worktreeLaneKey,
		),
		...(contract.verifier
			? {
					verifier: describeProfileContract(
						contract.verifier,
						undefined,
						namespaceKeyOf(workerContractWorkspaceRoot(contract.verifier)),
						worktreeLaneKey,
					),
				}
			: {}),
	};
}

/**
 * Every physical workspace root the decision below will compare: the candidate's own and each
 * in-process specialist's. Resolving them is I/O, so the caller does it once, before deciding.
 */
export function workerSpecializationWorkspaceRoots(
	snapshot: Pick<TaskRuntimeProjection, "agents" | "attempts" | "objectives" | "tasks">,
): string[] {
	const roots = new Set<string>();
	for (const agent of Object.values(snapshot.agents)) {
		if (agent.status !== "registered") continue;
		const dispatch = agentTurnDispatch(snapshot, agent.agentId);
		const contract = dispatch?.executionContract;
		if (!contract || dispatch?.executionKind === "managed-process") continue;
		const root = workerContractWorkspaceRoot(contract.worker);
		if (root) roots.add(root);
	}
	return [...roots];
}

/**
 * A worker moved into its own worktree lane runs in the lane's directory, never the caller's, so the replay of
 * the command that created it differs from the fresh admission in exactly the directory-derived fields (cwd,
 * write scope, workspace identity). Those take the admitted values; every other field must still match.
 */
export function withAdmittedLaneDirectory(
	isolation: WorkerLaneIsolation | undefined,
	admitted: WorkerSpecializationFingerprint,
	candidate: WorkerSpecializationFingerprint,
): WorkerSpecializationFingerprint {
	if (!isolation?.isLaneDirectory(admitted.cwd)) return candidate;
	// The caller's own directory becomes the lane in the candidate's write scope; any other granted write root
	// stays, so a request with a different grant is never taken for the same specialization.
	const inLane = <T extends Omit<WorkerSpecializationFingerprint, "verifier">>(side: T, lane: T): T => ({
		...side,
		cwd: lane.cwd,
		namespaceKey: lane.namespaceKey,
		writePaths: [...new Set(side.writePaths.map((entry) => (entry === side.cwd ? lane.cwd : entry)))].sort(),
	});
	return {
		...inLane(candidate, admitted),
		...(candidate.verifier && admitted.verifier ? { verifier: inLane(candidate.verifier, admitted.verifier) } : {}),
	};
}

export function sameWorkerSpecialization(
	left: WorkerSpecializationFingerprint,
	right: WorkerSpecializationFingerprint,
): boolean {
	return isDeepStrictEqual(left, right);
}

/**
 * Which specialists live in their own worktree lane, and the repository each lane (and the candidate's own
 * directory) belongs to. A specialist counts only when its lane's registration is bound to that same
 * specialist, so a lane is never matched through another worker. Resolved before the decision because it reads git.
 */
export async function laneSpecialistRepositories(
	isolation: WorkerLaneIsolation | undefined,
	lifecycle: Pick<WorkerLifecycle, "getTaskRuntimeSnapshot" | "getAgentTurnDispatch">,
	candidateCwd: string | undefined,
	memo: Map<string, Promise<string | undefined>>,
): Promise<{ candidate: string | undefined; specialists: Map<string, string> }> {
	// Each lane path (and the candidate's directory) is resolved through git at most once per start.
	const once = (key: string, resolve: () => Promise<string | undefined>): Promise<string | undefined> => {
		let pending = memo.get(key);
		if (!pending) {
			pending = resolve();
			memo.set(key, pending);
		}
		return pending;
	};

	const specialists = new Map<string, string>();
	if (!isolation) return { candidate: undefined, specialists };
	for (const agentId of Object.keys(lifecycle.getTaskRuntimeSnapshot().agents)) {
		const cwd = lifecycle.getAgentTurnDispatch(agentId)?.executionContract?.worker.authority.cwd;
		if (!cwd || !isolation.isLaneDirectory(cwd)) continue;
		const repository = await once(`lane\0${agentId}\0${cwd}`, () => isolation.boundLaneRepositoryKey(cwd, agentId));
		if (repository) specialists.set(agentId, repository);
	}
	if (specialists.size === 0) return { candidate: undefined, specialists };

	return {
		candidate: candidateCwd
			? await once(`repo\0${candidateCwd}`, () => isolation.repositoryKey(candidateCwd))
			: undefined,
		specialists,
	};
}

/**
 * What an ordinary native start should do with the specialists this session already has.
 *
 * `reuse` names the most recently used compatible idle specialist. `unavailable` is a bounded
 * answer about compatible specialists that cannot take the work right now -- busy, still cleaning up
 * after a finished task or holding a context that cannot be read. It is never a reason
 * to mint a second copy of the same specialization.
 */
export type WorkerSpecialistReuseDecision =
	| { outcome: "fresh"; releaseAllocation?: () => void }
	| { outcome: "reuse"; agentId: string }
	| { outcome: "unavailable"; skipReason: string };

export interface WorkerSpecialistReuseInput {
	/** An explicit selection narrows matching before ranking. */
	agentId?: string;
	/** Immutable birth context and materialized resources must also match current admission. */
	isInitializationCompatible(agent: AgentBindingContract | undefined, dispatch: OrchestrationDispatchRequest): boolean;
	snapshot: Pick<TaskRuntimeProjection, "agents" | "attempts" | "objectives" | "tasks">;
	candidate: WorkerSpecializationFingerprint;
	/** True while another start in this process is already allocating this exact specialization. */
	freshAllocationInFlight?: boolean;
	/** True while this specialist's own execution has not fully released its resources. */
	isSettled(agentId: string): boolean;
	/**
	 * Why an unsettled specialist whose run ended still holds its resources, when a failed release is the reason:
	 * `retained` is retried by the host, `abandoned` stays until the session ends.
	 */
	releaseHold?(agentId: string): { readonly kind: "retained" | "abandoned"; readonly cause: string } | undefined;
	/** False when the specialist's durable context cannot be read; reuse then fails bounded. */
	isContextReadable(agent: AgentBindingContract): boolean;
	/** Explicit, justified intent to run an independent copy beside the existing specialists. */
	independentParallelIntent?: boolean;
	/** Resolved workspace identity for a root the caller already asked the directory backend about. */
	namespaceKeyOf(root: string | undefined): string;
	/**
	 * Whether a specialist's specialization is the candidate's. Defaults to exact equality; a caller that knows a
	 * specialist lives in a directory derived from the candidate's (its own worktree lane) widens only that
	 * directory comparison, never the rest of the specialization, and never across specialists.
	 */
	matches?(
		specialization: WorkerSpecializationFingerprint,
		candidate: WorkerSpecializationFingerprint,
		specialistId: string,
	): boolean;
}

/**
 * The specialization a turn's dispatch runs, given the origin its conversation carries (`agentBasisTurnOrigin`). A worker
 * that read a third party's words, in its dispatch or in a steer it admitted, is never reused for later work.
 */
function dispatchSpecialization(
	dispatch: OrchestrationDispatchRequest,
	taintOrigin: TurnOriginRecord | undefined,
	namespaceKeyOf: (root: string | undefined) => string,
): WorkerSpecializationFingerprint | undefined {
	const contract = dispatch.executionContract;
	if (!contract || dispatch.executionKind === "managed-process" || taintOrigin?.thirdParty) return undefined;
	return describeWorkerSpecialization(contract, dispatch.resourcePointerIds, namespaceKeyOf, dispatch.worktreeLaneKey);
}

/**
 * The skip reason of a specialist whose run ended but whose failed release still holds it: the kind (`retained` is
 * retried by the host, `abandoned` is not), the specialist, then the bounded cause. The delegate tool parses it back.
 */
export function specialistReleaseSkipReason(kind: "retained" | "abandoned", agentId: string, cause: string): string {
	return `worker_specialist_release_${kind}:${agentId}:${cause}`;
}

/** The same order keeps recent specialists warm and selects only among exact eligible matches. */
export function recentSpecialistFirst(a: AgentBindingContract, b: AgentBindingContract): number {
	return b.updatedAt.localeCompare(a.updatedAt) || (a.agentId < b.agentId ? -1 : a.agentId === b.agentId ? 0 : 1);
}

/**
 * Reuse is mandatory for a compatible, eligible context; it is never inferred from provider, model
 * or project alone. A retired, suspended or resuming binding is out of scope entirely: those
 * contexts are only re-entered by an explicit resume.
 */
export function selectReusableWorkerSpecialist(input: WorkerSpecialistReuseInput): WorkerSpecialistReuseDecision {
	if (input.independentParallelIntent) return { outcome: "fresh" };
	const idle: AgentBindingContract[] = [];
	let first: WorkerSpecializationFingerprint | undefined;
	let distinctContexts = false;
	let busy = input.freshAllocationInFlight ? 1 : 0;
	let unreadable = 0;
	/** Specialists whose run ended but whose resources a failed release still holds. */
	const releaseHeld: { agentId: string; kind: "retained" | "abandoned"; cause: string }[] = [];
	// Specialists are derived from durable work, not only from registered bindings: a dispatched turn
	// that has not reached execution yet owns its specialization already, and duplicating it while it
	// waits would be exactly the duplicate this decision exists to prevent.
	const specialistIds = new Set<string>(Object.keys(input.snapshot.agents));
	for (const attempt of Object.values(input.snapshot.attempts)) {
		const specialistId = workerIdForAttempt(attempt);
		if (specialistId) specialistIds.add(specialistId);
	}
	for (const specialistId of specialistIds) {
		if (input.agentId && specialistId !== input.agentId) continue;
		const agent = input.snapshot.agents[specialistId];
		// Retired, suspended and resuming contexts are re-entered only by an explicit resume.
		if (agent && agent.status !== "registered" && agent.status !== "active") continue;
		const basis = agentTurnBasis(input.snapshot, specialistId);
		if (!basis) continue;
		const specialization = dispatchSpecialization(
			basis.dispatch,
			agentBasisTurnOrigin(input.snapshot, specialistId, basis),
			input.namespaceKeyOf,
		);
		if (!specialization) continue;
		const matches = input.matches ?? sameWorkerSpecialization;
		if (!matches(specialization, input.candidate, specialistId)) continue;
		if (!input.isInitializationCompatible(agent, basis.dispatch)) continue;
		if (agent?.status === "active" || NONTERMINAL_WORKER_ATTEMPT_STATUSES.has(basis.status)) {
			busy += 1;
			continue;
		}
		if (!input.isSettled(specialistId)) {
			const hold = agent ? input.releaseHold?.(specialistId) : undefined;
			if (hold) releaseHeld.push({ agentId: specialistId, ...hold });
			else busy += 1;
			continue;
		}
		// Only a registered binding can take a new turn: an unbound durable lane has no resumable
		// identity to dispatch onto.
		if (!agent) continue;
		if (!input.isContextReadable(agent)) {
			unreadable += 1;
			continue;
		}
		first ??= specialization;
		// A lane alias can match the same repository while still referring to a different checkout.
		if (!sameWorkerSpecialization(first, specialization) || agent.contextOrigin) distinctContexts = true;
		idle.push(agent);
	}
	if (idle.length > 1 && distinctContexts)
		return {
			outcome: "unavailable",
			skipReason: `worker_specialist_choice_required:${idle
				.map((a) => a.agentId)
				.sort()
				.join(",")}`,
		};
	const selected = idle.sort(recentSpecialistFirst)[0];
	if (selected) return { outcome: "reuse", agentId: selected.agentId };
	if (unreadable > 0) return { outcome: "unavailable", skipReason: "worker_specialist_context_unavailable" };
	if (busy > 0) return { outcome: "unavailable", skipReason: "worker_specialist_busy" };
	// Not running and not reusable yet: the refusal names the specialist and the release that holds it, so the
	// caller is never told to wait for a completion event that already happened.
	const held = releaseHeld.sort((left, right) => left.agentId.localeCompare(right.agentId))[0];
	if (held)
		return { outcome: "unavailable", skipReason: specialistReleaseSkipReason(held.kind, held.agentId, held.cause) };
	return { outcome: "fresh" };
}
