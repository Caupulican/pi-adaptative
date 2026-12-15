/** Resolve or stop jobs for an exact bot schedule occurrence through their authoritative placer records. */

import type { PersistentBotTeamStore } from "../delegation/persistent-bot-team-store.ts";
import { interfaceText } from "../language/interface-text.ts";
import type { RoutineDefinitionView, RoutineOccurrence } from "../routines/routine-contract.ts";
import { cleanRedactBound } from "../security/secret-text.ts";
import { endPlacedRecord } from "./job-client.ts";
import { splitRecordName } from "./job-record-name.ts";
import { endingOfCancel, JobStore, jobsDir } from "./job-store.ts";
import { recentRoutineJobNames, stopRoutineJobScope } from "./routine-job-index.ts";
import { routineJobScope } from "./routine-job-origin.ts";

export function readRoutineBotJobResults(
	agentDir: string,
	occurrence: Pick<RoutineOccurrence, "target" | "occurrenceId">,
) {
	if (occurrence.target.kind !== "bot") return [];
	const scope = routineJobScope(occurrence.target.agentId, occurrence.occurrenceId);
	const store = new JobStore(agentDir);
	return recentRoutineJobNames(jobsDir(agentDir), scope).flatMap((name) => {
		const job = store.out.read(name);
		if (job?.routineScope !== scope) return [];
		return [
			{
				jobId: job.jobId,
				machine: cleanRedactBound(job.executorName, 64),
				state: job.state,
				status: job.outcome?.status ?? job.refusal ?? job.ending,
				summary: job.outcome ? cleanRedactBound(job.outcome.summary, 240) : undefined,
			},
		];
	});
}

/** Both devices resolve the latest retained occurrence of this exact incarnation using recorded job scopes. */
export function routineJobStatusLines(
	store: PersistentBotTeamStore,
	routine: RoutineDefinitionView,
	words = interfaceText().botTeam,
): string[] {
	if (routine.target.kind !== "bot" || routine.lastRunAt === undefined) return [];
	const { occurrenceId, turn } = store.botScheduleStatus(routine);
	const lines = turn ? [words.scheduledBotTurn(turn)] : [];
	if (occurrenceId)
		for (const job of readRoutineBotJobResults(store.getAgentDir(), { target: routine.target, occurrenceId }))
			lines.push(
				`${job.machine} · ${job.jobId} · ${job.status ?? job.state}${job.summary ? ` · ${job.summary}` : ""}`,
			);
	return lines;
}

export function stopRoutineBotJobs(agentDir: string, bot: string, occurrenceIds: readonly string[]): number {
	const store = new JobStore(agentDir);
	let ended = 0;
	for (const id of occurrenceIds) {
		const scope = routineJobScope(bot, id);
		stopRoutineJobScope(jobsDir(agentDir), scope, (name) => {
			const job = splitRecordName(name);
			if (job && endPlacedRecord(agentDir, store, job.machineId, job.jobId, endingOfCancel("owner"), "owner", scope))
				ended++;
		});
	}
	return ended;
}
