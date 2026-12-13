/** Places linked leadership turns through the session's managed jobs, fenced by the owning goal's generation. */
import type { LinkedLeaderPort } from "../delegation/leader-controller-ports.ts";
import { linkedTurnRole, placedJobOfLane } from "../orchestration/linked-placement.ts";
import type { FleetMachine } from "./fleet-machines.ts";
import { DEFAULT_JOB_DEADLINE_MS, neverStartedPlacedJobUsage } from "./job-client.ts";
import { MAX_JOB_DEADLINE_MS, parseLeaderTurn } from "./job-protocol.ts";
import { hasSettledLinkedTurnUsage } from "./leader-liabilities.ts";
import type { RemoteJobs } from "./remote-jobs.ts";

export function linkedLeaderPort(jobs: () => RemoteJobs | undefined, now: () => number): LinkedLeaderPort {
	const machine = (remote: RemoteJobs, alias: string): FleetMachine | undefined => {
		const candidate = remote.machines.byName(alias);
		if (candidate?.role !== "joiner" || !candidate.facts?.accepts.jobs || !candidate.facts.accepts.leader)
			return undefined;
		const status = remote.status(candidate.machineId);
		if (!status.linked || status.held) return undefined;
		if (
			!status.online &&
			(candidate.offlineSince === undefined || now() >= candidate.offlineSince + status.offlineHoldMs)
		)
			return undefined;
		return candidate;
	};
	return {
		machine(alias) {
			const remote = jobs();
			if (!remote) return undefined;
			remote.start();
			return machine(remote, alias)?.machineId;
		},
		async place(input) {
			if (!input.isCurrent()) return "stale";
			const remote = jobs();
			if (!remote) return { refused: "Linked leadership is unavailable in this session." };
			remote.start();
			const current = () => machine(remote, input.alias)?.machineId === input.machineId;
			if (!current())
				return { refused: "The appointed machine is unavailable or no longer accepts leadership turns." };
			const leader = parseLeaderTurn({
				objectiveId: input.objectiveId,
				role: input.role,
				...(input.budgetUsd !== undefined ? { budgetUsd: input.budgetUsd } : {}),
			});
			if (!leader) return { refused: "The leadership turn has an invalid goal, role or budget." };
			const deadlineAt = input.deadlineAt === undefined ? undefined : Date.parse(input.deadlineAt);
			const remaining = () =>
				deadlineAt === undefined
					? DEFAULT_JOB_DEADLINE_MS
					: Math.min(MAX_JOB_DEADLINE_MS, Math.floor(deadlineAt - now()));
			if (!Number.isFinite(remaining()) || remaining() < 1)
				return { refused: "The leadership goal's deadline has elapsed or is invalid." };
			const cwd = await remote.projectOn(input.machineId);
			if (!input.isCurrent()) return "stale";
			if (!current()) return { refused: "The appointed machine changed while its checkout was being resolved." };
			if (!Number.isFinite(remaining()) || remaining() < 1)
				return { refused: "The leadership goal's deadline elapsed while preparing its checkout." };
			const prepared = await remote.client.prepareOffer(
				{
					idempotencyKey: input.idempotencyKey,
					instructions: input.instructions,
					writeScope: [],
					receiptOrigin: input.origin,
				},
				{ kind: "remote_machine", machineId: input.machineId },
				{ ...(cwd ? { cwd } : {}), deadlineMs: remaining(), leader },
			);
			if (!input.isCurrent()) return "stale";
			if (!current())
				return { refused: "The appointed machine changed while the leadership turn was being prepared." };
			if (prepared.kind === "refused") return { refused: prepared.reason };
			const deadlineMs = remaining();
			if (!Number.isFinite(deadlineMs) || deadlineMs < 1)
				return { refused: "The leadership goal's deadline elapsed before placement." };
			if (
				prepared.kind === "offer" &&
				remote.status(input.machineId).online &&
				remote.room(input.machineId).slots < 1
			)
				return "busy";
			const committed = remote.client.commitOffer(
				prepared.kind === "offer"
					? { ...prepared, deadlineMs, offer: { ...prepared.offer, deadlineMs } }
					: prepared,
			);
			if (committed.kind === "placed") return "placed";
			if (committed.kind === "runtime_replacing") return "busy";
			return {
				refused:
					committed.kind === "refused"
						? committed.reason
						: "The existing leadership placement has no recoverable managed attempt.",
			};
		},
		stop(machineId, attempts, reason) {
			const remote = jobs();
			const confirmed = new Set<string>();
			const stopped = new Map<string, boolean>();
			let records: ReturnType<RemoteJobs["client"]["list"]> | undefined;
			for (const attempt of attempts) {
				if (linkedTurnRole(attempt.dispatch, machineId) === undefined || !attempt.dispatch.logicalLaneId) continue;
				const job = placedJobOfLane(attempt.dispatch.logicalLaneId, {
					authorizationId: attempt.dispatch.authorizationId,
				});
				if (job?.machineId !== machineId) continue;
				if (hasSettledLinkedTurnUsage(attempt)) {
					confirmed.add(attempt.attemptId);
					continue;
				}
				if (!remote) continue;
				if (!stopped.has(job.jobId)) {
					let durable = remote.client.cancelOn(machineId, job.jobId, reason);
					if (!durable) {
						records ??= remote.client.list();
						const record = records.find((entry) => entry.executorId === machineId && entry.jobId === job.jobId);
						durable =
							record !== undefined &&
							(record.cancel !== undefined ||
								(record.state === "terminal" && record.outcome !== undefined) ||
								neverStartedPlacedJobUsage(record) !== undefined);
					}
					stopped.set(job.jobId, durable);
				}
				if (stopped.get(job.jobId)) confirmed.add(attempt.attemptId);
			}
			return [...confirmed];
		},
	};
}
