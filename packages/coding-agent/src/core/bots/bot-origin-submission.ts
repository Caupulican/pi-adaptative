/** Submit bot inbox words under their recorded origin and the matching schedule's cancellation lifetime. */

import { recordedMessageOrigin } from "../../kernel/turn-origin.ts";
import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import type { PromptOptions } from "../orchestration/session-contracts.ts";
import { jobsDir } from "../remote/job-store.ts";
import { submitRoutineScope } from "../remote/routine-job-index.ts";
import { routineJobScopeFromRef, scheduledBotSourceRef } from "../remote/routine-job-origin.ts";
import { namedBotSessionRefusal } from "./bot-execution-policy.ts";
import { BotOwnerError } from "./bot-owner-error.ts";
import { requireOpenBotWindow } from "./bot-schedule-outcome.ts";
import type { BotSessionHostPorts } from "./bot-session-host-ports.ts";
import type { BotSessionEntry } from "./bot-session-load.ts";

export async function submitBotPrompt(
	ports: Pick<BotSessionHostPorts, "agentDir" | "store" | "timers">,
	entry: BotSessionEntry,
	text: string,
	queued: boolean,
	origin: TurnOriginRecord | undefined,
	preflightResult: NonNullable<PromptOptions["preflightResult"]>,
	expiresAt?: number,
	beforeAccept?: () => void,
): Promise<void> {
	// Older hosts queued room posts as mail. They have no isolated room worker to resume here.
	if (origin?.from?.startsWith("group:")) throw new BotOwnerError((t) => t.botTeam.groupMailMoved);
	// A guarded prompt must own its turn. Streaming would lose the deadline in the session queue.
	const beforePromptStart = () => {
		if (expiresAt !== undefined) {
			const store = ports.store();
			store.reload();
			const reason = namedBotSessionRefusal(store.getBot(entry.agentId));
			if (reason) throw new Error(reason);
			requireOpenBotWindow(expiresAt, ports.timers().port("bot-sessions").now());
		}
		beforeAccept?.();
		preflightResult(true);
		return true;
	};
	const submit = (signal?: AbortSignal) =>
		entry.session.prompt(text, {
			expandPromptTemplates: false,
			processSlashCommands: false,
			...(expiresAt === undefined && !beforeAccept
				? { streamingBehavior: queued ? ("followUp" as const) : ("steer" as const), preflightResult }
				: { beforePromptStart }),
			...(origin ? { source: "extension" as const, origin: recordedMessageOrigin(origin) } : {}),
			...(signal ? { signal } : {}),
		});
	const ref = scheduledBotSourceRef(origin);
	if (ref) return submitRoutineScope(jobsDir(ports.agentDir()), routineJobScopeFromRef(entry.agentId, ref), submit);
	return submit();
}
