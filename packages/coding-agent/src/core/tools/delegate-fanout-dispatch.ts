/** Preflights one fanout declaration and dispatches ready members through ordinary worker admission. */

import { renderCommsStateLine } from "../../kernel/comms-records.ts";
import type { ExecutionContext } from "../../kernel/index.ts";
import { domainSha256 } from "../../kernel/utils/sha256.ts";
import type { LaneRecord } from "../autonomy/lane-tracker.ts";
import { preflightWorkerBatch } from "../delegation/worker-batch-conflict-guard.ts";
import {
	parseWorkerDelegationAuthorityRequest,
	type WorkerDelegationRequest,
} from "../delegation/worker-delegation-request.ts";
import {
	type FanoutDeclaration,
	type FanoutPlanMember,
	planFanout,
	WorkerFanoutError,
} from "../delegation/worker-fanout.ts";
import type {
	DelegateCaller,
	DelegateDispatchToolDetails,
	DelegateToolDependencies,
	DelegateToolDetails,
} from "./delegate.ts";
import { resolveDelegateModelInput } from "./delegate-model-reference.ts";
import { WORKTREE_FOLLOW_UP, workerAdmissionText, workerDispatchState } from "./delegate-status-live.ts";
import { createConcurrencyLimiter } from "./search-tool-runtime.ts";

type Scope = { sessionId: string; branchId: string };
type FanoutResult = NonNullable<DelegateDispatchToolDetails["fanout"]>;
type StartScope = { writePaths?: string[]; readOnly?: boolean; model?: { provider: string; modelId: string } };
type Result = { content: { type: "text"; text: string }[]; details: DelegateToolDetails; isError?: true };
type MemberOutcome = { record: LaneRecord } | { skipReason: string };

interface FanoutDispatch {
	deps: DelegateToolDependencies;
	caller: DelegateCaller;
	toolCallId: string;
	input: FanoutDeclaration;
	instructions: string;
	signal?: AbortSignal;
	buildRequest(
		member: FanoutPlanMember & { scope: StartScope },
		dependencies: readonly string[],
		scope?: Scope,
	): WorkerDelegationRequest;
	refuse(reason: string, message?: string, fanout?: FanoutResult): Result;
}

/**
 * `delegate start` with `slices` or `race`: one ordinary start per member under one fan-out group. Every
 * member passes the same admission as any start (grant, fleet caps, verifier headroom, budgets, the
 * queue); the group only adds the declaration up front, a headroom check for all members before the
 * first starts, and attribution afterwards. A member the host refuses is reported, never retried
 * around, and a partition still lists it as a slice with no result.
 */
export async function executeDelegateFanoutStart(args: FanoutDispatch): Promise<Result> {
	const { deps, caller, signal, refuse } = args;
	if (caller.kind !== "session_root")
		return refuse("root_only_action", "delegate slices/race are available only to the session root");
	const start = deps.startWorkerDelegation;
	if (!start) return refuse("fanout_unavailable", "delegate slices/race require asynchronous worker wiring");

	const dispatch = (context?: ExecutionContext) => dispatchFanout(args, start, context);
	return deps.withFanoutExecutionContext ? deps.withFanoutExecutionContext(dispatch, signal) : dispatch();
}

async function dispatchFanout(
	args: FanoutDispatch,
	start: DelegateToolDependencies["startWorkerDelegation"],
	executionContext?: ExecutionContext,
): Promise<Result> {
	const { deps, input, signal, refuse } = args;
	const replayScope = deps.resolveMessageReplayScope?.();
	const groupId = `fo-${domainSha256("pi-delegate-fanout-v1", replayScope?.sessionId ?? "", args.toolCallId).slice(
		0,
		8,
	)}`;
	try {
		const plan = planFanout({ groupId, instructions: args.instructions, declaration: input });
		const prepared = plan.members.map((member) => {
			const slice = member.slice;
			const resolved = resolveDelegateModelInput({ model: slice?.model }, deps.resolveWorkerModelReference);
			if (!resolved.ok)
				throw new WorkerFanoutError(resolved.skipReason, `Slice '${member.memberId}': ${resolved.message}`);
			const scope: StartScope = {
				...(slice?.files ? { writePaths: [...slice.files] } : {}),
				...(slice?.readOnly !== undefined ? { readOnly: slice.readOnly } : {}),
				...(resolved.input.model ? { model: resolved.input.model } : {}),
			};
			const request = args.buildRequest({ ...member, scope }, [], replayScope);
			if (request.authority) {
				try {
					request.authority = parseWorkerDelegationAuthorityRequest(request.authority);
				} catch (error) {
					throw new WorkerFanoutError(
						"worker_authority_invalid",
						`Slice '${member.memberId}': ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			if (executionContext) request.executionContext = executionContext;
			return { ...member, request };
		});
		preflightWorkerBatch(
			deps.getDispatchCwd?.() ?? process.cwd(),
			prepared.map(({ request, ...member }) => ({
				...member,
				authority: request.authority,
				executionCwd: request.executionContext?.cwd,
			})),
		);
		const headroom = deps.checkFanoutRoom?.(
			prepared.map(({ request, dependsOn }) => ({ request, dependencyGated: !!dependsOn?.length })),
		);
		if (headroom) return refuse(headroom);

		const pool = createConcurrencyLimiter(Math.min(8, prepared.length));
		const byId = new Map(prepared.map((member) => [member.memberId, member]));
		const admitted = new Map<string, LaneRecord>();
		const work = new Map<string, Promise<MemberOutcome>>();
		const admit = (member: (typeof prepared)[number]): Promise<MemberOutcome> => {
			const pending = work.get(member.memberId);
			if (pending) return pending;
			const launch = async (): Promise<MemberOutcome> => {
				const required = member.dependsOn ?? [];
				const preceding = await Promise.all(required.map((id) => admit(byId.get(id)!)));
				const dependencies: string[] = [];
				for (const [index, outcome] of preceding.entries()) {
					if ("skipReason" in outcome) return { skipReason: `dependency_not_started:${required[index]}` };
					dependencies.push(outcome.record.laneId);
				}
				return pool(async () => {
					signal?.throwIfAborted();
					const base = member.request;
					const request: WorkerDelegationRequest = {
						...base,
						...(dependencies.length && base.taskContext
							? {
									taskContext: {
										...base.taskContext,
										dependsOnTaskIds: [...new Set([...base.taskContext.dependsOnTaskIds, ...dependencies])],
									},
								}
							: {}),
						// A member is deliberately a separate context beside its siblings and any compatible specialist.
						parallelWork: {
							independentOf: plan.declared.flatMap((id) => {
								const lane = admitted.get(id);
								return lane ? [lane.agentId ?? lane.laneId] : [];
							}),
							justification: `fan-out ${groupId} member ${member.memberId}`,
						},
					};
					try {
						const outcome = await start(request, signal);
						if (outcome.started) {
							admitted.set(member.memberId, outcome.record);
							return { record: outcome.record };
						}
						return { skipReason: outcome.skipReason };
					} catch (error) {
						if (signal?.aborted) throw error;
						return { skipReason: (error instanceof Error ? error.message : String(error)).slice(0, 200) };
					}
				}, signal);
			};
			const started = launch();
			work.set(member.memberId, started);
			return started;
		};
		const settled = await Promise.allSettled(prepared.map(admit));
		signal?.throwIfAborted();
		const members = settled.map((result, index) => {
			const memberId = prepared[index]!.memberId;
			if (result.status === "rejected") return { memberId, skipReason: "worker_start_failed" };
			const outcome = result.value;
			if ("skipReason" in outcome) return { memberId, skipReason: outcome.skipReason };
			return {
				memberId,
				laneId: outcome.record.laneId,
				agentId: outcome.record.agentId ?? outcome.record.laneId,
				...workerDispatchState(outcome.record),
			};
		});
		const fanout = { groupId, kind: plan.kind, members };
		const first = plan.declared.flatMap((id) => admitted.get(id) ?? [])[0];
		if (!first) return refuse(members[0]?.skipReason ?? "not_started", undefined, fanout);
		const receipts = members.flatMap((member) =>
			"laneId" in member
				? [
						{
							memberId: member.memberId,
							laneId: member.laneId,
							agentId: member.agentId,
							...workerAdmissionText(admitted.get(member.memberId)),
						},
					]
				: [],
		);
		const queued = receipts.some(({ status }) => status === "queued");
		const noun = plan.kind === "partition" ? "slices" : "candidates";
		const refused = members.filter(({ skipReason }) => skipReason !== undefined);
		const body = [
			`fan-out ${groupId} (${plan.kind}, ${members.length} ${noun}): ${admitted.size} admitted`,
			...receipts.map(
				({ memberId, laneId, agentId, status, worktree }) =>
					`- ${memberId}: lane ${laneId} agent ${agentId} (${status}${worktree ? "; worktree" : ""})`,
			),
			...(receipts.some(({ worktree }) => worktree) ? [WORKTREE_FOLLOW_UP] : []),
			...refused.map(({ memberId, skipReason }) => `- ${memberId}: NOT STARTED (${skipReason})`),
			...(refused.length > 0 && plan.kind === "partition"
				? [
						"No worker covers the slices that did not start: the group reports each as a coverage gap. Start them separately if the work is still needed.",
					]
				: []),
			plan.kind === "partition"
				? "Coverage: delegate status lists the group and every terminal handoff carries its line; a slice with no accepted result is a finding, never a block on other work."
				: "Race: the first accepted result wins and the host cancels the other candidates; each terminal handoff carries the outcome.",
			...(queued ? [renderCommsStateLine(["QUEUED"])] : []),
		];
		return {
			content: [{ type: "text", text: body.join("\n") }],
			details: {
				started: true,
				action: "start",
				laneId: first.laneId,
				...workerDispatchState(first),
				agentIds: members.flatMap((member) => ("agentId" in member ? [member.agentId] : [])),
				h: queued ? ["QUEUED"] : [],
				fanout,
			},
		};
	} catch (error) {
		if (error instanceof WorkerFanoutError) return refuse(error.skipReason, error.message);
		throw error;
	}
}
