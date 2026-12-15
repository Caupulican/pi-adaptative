/** A phone selects one generation of a bot's scheduled task. The routine store owns its state and revision. */

import { isAbsolute } from "node:path";
import type { PersistentBotTeamStore } from "../delegation/persistent-bot-team-store.ts";
import { englishText } from "../language/interface-text.ts";
import { routineJobStatusLines } from "../remote/routine-job-results.ts";
import { routineDeliverySummary, routinePromptDelivered } from "../routines/routine-bot-reference.ts";
import {
	isRoutineId,
	MAX_ROUTINE_OCCURRENCES,
	nextRoutineAt,
	type RoutineDefinitionView,
} from "../routines/routine-contract.ts";
import { cleanRedactBound } from "../security/secret-text.ts";
import { isPlainRecord, isSha256Hex } from "../util/value-guards.ts";

export interface OwnerTask {
	readonly bot: string;
	readonly routine: string;
	readonly incarnation: string;
}

export type OwnerTaskAction =
	| { readonly kind: "select"; readonly bot: string; readonly routine: string }
	| { readonly kind: "unselect" | "taskStop" | "taskStatus" }
	| { readonly kind: "steer"; readonly words: string }
	| { readonly kind: "taskHelp" };

export function parseTaskAction(text: string): OwnerTaskAction | undefined {
	const [verb, ...args] = text.trim().split(/\s+/);
	switch (verb?.toLowerCase()) {
		case "select":
			if (args.length === 2 && args.every(isRoutineId)) return { kind: "select", bot: args[0]!, routine: args[1]! };
			return { kind: "taskHelp" };
		case "steer": {
			const words = text.trim().slice(verb.length).trim();
			return words.length > 0 ? { kind: "steer", words } : { kind: "taskHelp" };
		}
		case "unselect":
			return args.length === 0 ? { kind: "unselect" } : { kind: "taskHelp" };
		case "stop":
			return args.length === 1 && args[0]?.toLowerCase() === "task" ? { kind: "taskStop" } : undefined;
		case "task":
			return args.length === 1 && args[0]?.toLowerCase() === "status"
				? { kind: "taskStatus" }
				: { kind: "taskHelp" };
		default:
			return undefined;
	}
}

export function isOwnerTask(value: unknown): value is OwnerTask {
	return (
		isPlainRecord(value) &&
		typeof value.bot === "string" &&
		isRoutineId(value.bot) &&
		typeof value.routine === "string" &&
		isRoutineId(value.routine) &&
		typeof value.incarnation === "string" &&
		value.incarnation.length > 0 &&
		value.incarnation.length <= 200
	);
}

export interface OwnerTaskPort {
	getBotTeamStore(): PersistentBotTeamStore;
	routineAwayReader(): (routine: RoutineDefinitionView) => string;
}

export const OWNER_TASK_HELP =
	"Select a bot's scheduled task with select <bot-id> <routine-id>. Then use status, steer <instructions>, stop task, or unselect.";
export const OWNER_TASK_GONE = "This scheduled task is unavailable for that bot. Select its current task again.";

export function readOwnerTask(store: PersistentBotTeamStore, bot: string, id: string, incarnation?: string) {
	const routine = store.getRoutine(id);
	if (
		routine?.target.kind !== "bot" ||
		routine.target.agentId !== bot ||
		(incarnation !== undefined && routine.incarnationId !== incarnation)
	)
		return undefined;
	const record = store.getBot(bot);
	return record && !record.retired && !record.remote ? routine : undefined;
}

export function taskStatus(port: OwnerTaskPort, task: OwnerTask): string {
	const routine = readOwnerTask(port.getBotTeamStore(), task.bot, task.routine, task.incarnation);
	if (!routine) return OWNER_TASK_GONE;
	const next = nextRoutineAt(routine.schedule, routine.cursor);
	const summary = routineDeliverySummary(routine);
	const when = !routine.enabled
		? "Paused"
		: routine.schedule.kind === "event"
			? "Waiting for an event"
			: next !== undefined
				? `Next scheduled slot ${new Date(next).toISOString()}`
				: "No further slot";
	return [
		`Bot ${task.bot} · task ${task.routine}`,
		when,
		port.routineAwayReader()(routine),
		routine.lastStatus &&
			`Last run ${routinePromptDelivered(routine) ? englishText().botTeam.promptDelivered : routine.lastStatus}`,
		...routineJobStatusLines(port.getBotTeamStore(), routine, englishText().botTeam),
		summary && cleanRedactBound(summary, 500),
	]
		.filter(Boolean)
		.join("\n");
}

/** The retained occurrences of this exact bot and task. The store builds the index once per revision. */
export function ownerTaskOccurrences(store: PersistentBotTeamStore, task: OwnerTask) {
	return (store.namedBotWork().byBotTask.get(task.incarnation) ?? []).filter(
		(run) => run.routineId === task.routine && run.target.kind === "bot" && run.target.agentId === task.bot,
	);
}

export function pausedTaskReply(task: OwnerTask): string {
	return `Paused task ${task.routine} on bot ${task.bot}. Pending dispatches are cancelled.`;
}

/** The immutable address and admission of a command, kept until its bot or routine store settles it. */
export interface OwnerTaskCommand {
	readonly id: string;
	readonly selection: OwnerTask;
	readonly sender: string;
	readonly conversation: string;
	readonly address: string;
	readonly admittedAt: number;
	readonly policyHash: string;
	readonly cwd: string;
	/** Steering a project-bound occurrence keeps its original checkout across retries and channel handovers. */
	readonly projectBound?: true;
	readonly revision: number;
	readonly action: "steer" | "stop";
	occurrenceIds: readonly string[];
	/** The stop captured claims up to its pause; retries reuse this set even after a desktop resumes. */
	stopCaptured?: true;
	refs?: readonly string[];
	readonly words?: string;
	anchor?: string | null;
	state: "pending" | "queued" | "running" | "finished";
	reply?: string;
	settledAt?: number;
	/** The channel obtained a new holder while the bot was waiting for it. */
	resignal?: true;
	stopRequested?: true;
	terminalDraft?: string;
	/** The owner pool reserves the per-turn ceiling until the run settles. */
	spend?: { readonly reserved: number; usd: number };
	/** Exact holder tuple currently executing this command to prevent dual live replay. */
	claimedBy?: {
		readonly sessionId: string;
		readonly pid: number;
		readonly at: number;
		readonly gen?: string;
		readonly claimId?: string;
	};
}

export const MAX_PHONE_TASK_COMMANDS = 32;
export function isTaskCommand(v: unknown): v is OwnerTaskCommand {
	if (!isPlainRecord(v)) return false;
	return (
		isSha256Hex(v.id) &&
		isOwnerTask(v.selection) &&
		typeof v.sender === "string" &&
		typeof v.conversation === "string" &&
		typeof v.address === "string" &&
		typeof v.cwd === "string" &&
		v.cwd.length > 0 &&
		(v.projectBound === undefined || (v.projectBound === true && v.action === "steer" && isAbsolute(v.cwd))) &&
		isSha256Hex(v.policyHash) &&
		Number.isSafeInteger(v.admittedAt) &&
		Number.isSafeInteger(v.revision) &&
		(v.action === "stop" || (v.action === "steer" && typeof v.words === "string")) &&
		["pending", "queued", "running", "finished"].includes(String(v.state)) &&
		Array.isArray(v.occurrenceIds) &&
		v.occurrenceIds.length <= MAX_ROUTINE_OCCURRENCES * (v.action === "stop" ? 2 : 1) &&
		v.occurrenceIds.every((id) => typeof id === "string") &&
		(v.refs === undefined ||
			(Array.isArray(v.refs) &&
				v.refs.length <= MAX_ROUTINE_OCCURRENCES * 2 + MAX_PHONE_TASK_COMMANDS &&
				v.refs.every((ref) => typeof ref === "string"))) &&
		(v.stopCaptured === undefined || (v.stopCaptured === true && v.action === "stop")) &&
		(v.anchor === undefined || v.anchor === null || typeof v.anchor === "string") &&
		(v.resignal === undefined || v.resignal === true) &&
		(v.stopRequested === undefined || v.stopRequested === true) &&
		(v.terminalDraft === undefined ||
			(typeof v.terminalDraft === "string" && /^draft-[a-f0-9]{16}$/.test(v.terminalDraft))) &&
		(v.settledAt === undefined || Number.isSafeInteger(v.settledAt)) &&
		(v.reply === undefined || typeof v.reply === "string") &&
		(v.spend === undefined ||
			(isPlainRecord(v.spend) &&
				typeof v.spend.reserved === "number" &&
				Number.isFinite(v.spend.reserved) &&
				v.spend.reserved >= 0 &&
				typeof v.spend.usd === "number" &&
				Number.isFinite(v.spend.usd) &&
				v.spend.usd >= 0)) &&
		(v.claimedBy === undefined ||
			(isPlainRecord(v.claimedBy) &&
				typeof v.claimedBy.sessionId === "string" &&
				typeof v.claimedBy.pid === "number" &&
				Number.isSafeInteger(v.claimedBy.pid) &&
				v.claimedBy.pid >= 0 &&
				typeof v.claimedBy.at === "number" &&
				Number.isSafeInteger(v.claimedBy.at) &&
				v.claimedBy.at >= 0 &&
				(v.claimedBy.gen === undefined || typeof v.claimedBy.gen === "string") &&
				(v.claimedBy.claimId === undefined || typeof v.claimedBy.claimId === "string")))
	);
}

/** The channel event is one bot turn across every host that recovers its inbox. */
export function phoneCommandRef(id: string): string {
	return `task-${id.slice(0, 32)}`;
}
