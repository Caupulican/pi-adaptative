/** Model-facing routine commands, validated arguments and result views. */
import { StringEnum } from "@caupulican/pi-ai";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { MAX_PROGRESS_LINE_CHARS } from "../delegation/worker-report-progress.ts";
import { defineTool, type ToolDefinition } from "../extensions/types.ts";
import {
	type KnowledgeGrantReference,
	knowledgeGrantReferencesSchema,
	parseKnowledgeGrantReferences,
} from "../memory/knowledge-grant.ts";
import { MAX_ORCHESTRATION_IDENTIFIER_LENGTH } from "../orchestration/contracts.ts";
import {
	operationFailureReason,
	operationTextResult,
	operationJsonResult as result,
} from "../tools/operation-result.ts";
import type { RoutineAwayReadiness } from "./routine-away-readiness.ts";
import {
	parseRoutineAuthoringInput,
	type RoutineAuthoringInput,
	type RoutineScheduleInput,
	routineAuthoringSchema,
} from "./routine-contract.ts";
import { ROUTINE_TOOL_NAME } from "./routine-tool-names.ts";
import { isWatchSchedule } from "./routine-watch-arming.ts";
import { WATCH_CONDITION_SHAPES } from "./watch-contract.ts";

const ROUTINE_LIST_PAGE_SIZE = 20;

import type { NamedBotReceipt } from "../bots/bot-schedule-outcome.ts";

export interface RoutineToolInput extends RoutineAuthoringInput {
	readonly profileId?: string;
	readonly knowledge?: readonly KnowledgeGrantReference[];
}

export interface RoutineToolSummary {
	readonly routineId: string;
	readonly mode: "session_prompt" | "watch" | "worker" | "bot";
	readonly targetBot?: string;
	readonly botTurn?: NamedBotReceipt;
	readonly revision: number;
	readonly unattended: RoutineAwayReadiness;
	readonly enabled: boolean;
	readonly schedule: RoutineScheduleInput;
	/** A watch routine's condition in the owner's words ('watching notes.txt for changes'); absent for other schedules. */
	readonly scheduleText?: string;
	readonly nextRunAt?: number;
	/** A `readyBy` schedule's earliest start of `nextRunAt`'s run, while no earlier run of the routine is unfinished. */
	readonly startsFrom?: number;
	/** The slot the last claimed run belongs to; ahead of the clock while a run that started early runs. */
	readonly lastRunAt?: number;
	readonly lastStatus?: string;
	/** Why this runtime cannot place the routine's slots; it has no `nextRunAt` while set. */
	readonly unschedulable?: string;
	/** The host paused it after this many failed runs in a row; it stays paused until the owner resumes it. */
	readonly pausedAfterFailures?: number;
	/** A run reported the end the owner stated as met: it runs no more and is removed once its results are delivered. */
	readonly endReportedMet?: true;
}

/** A retired routine as `get` and `list` show it: what it was and how it ended; it has no revision and cannot be changed. */
export interface RoutineToolRetired {
	readonly routineId: string;
	readonly mode: "session_prompt" | "watch" | "worker";
	readonly retired: true;
	/**
	 * `spent` (its one run was delivered), `condition` (its stated end was met), `expired` (its end time passed), `deleted`, or
	 * `origin-lost` (the point of the session it was saved at can never be reached again, so no run could report).
	 */
	readonly reason: string;
	readonly retiredAt: number;
	readonly schedule: RoutineScheduleInput;
	readonly scheduleText?: string;
	readonly prompt: string;
	readonly lastStatus?: string;
	readonly lastRunAt?: number;
	/** The first words of the last result, inside an untrusted-content boundary. */
	readonly lastSummary?: string;
}

/** The compact line `list` gives a retired routine; `get` has the rest. */
export type RoutineToolRetiredSummary = Pick<
	RoutineToolRetired,
	"routineId" | "mode" | "retired" | "reason" | "retiredAt" | "lastStatus"
>;

/** Complete authored values for read-before-edit, without compiled authority or parent identity. */
export interface RoutineToolView extends RoutineToolSummary {
	readonly prompt: string;
	/**
	 * Only on the save that armed this watch: the use of the owner's approval its check was admitted on could not be
	 * recorded and the save could not be undone, so the watch runs with that approval unrecorded. What to report.
	 */
	readonly approvalUnrecorded?: string;
	/** The last finished run's worker summary, inside an untrusted-content boundary. */
	readonly lastSummary?: string;
	/** Where the task stood after the last run, in plain words, inside an untrusted-content boundary. */
	readonly progress?: string;
	/**
	 * The latest run settled because the point of this session it was addressed to can never be reached: how (`undelivered`:
	 * its result was settled instead of waiting; `unstarted`: it was cancelled before it started, since the routine's own
	 * saved origin is lost), why (`session-file-gone`: the session file it was addressed to is gone; `origin-entry-absent`:
	 * the entry it was anchored at is missing from the session file) and when; present while the routine journal holds it.
	 */
	readonly lastOriginLoss?: {
		readonly run: "undelivered" | "unstarted";
		readonly loss: "session-file-gone" | "origin-entry-absent";
		readonly settledAt: number;
	};
	readonly profileId?: string;
	readonly knowledge: readonly KnowledgeGrantReference[];
}

/** The owning session supplies scope, admission, persistence and occurrence deduplication. */
export interface RoutineToolPort {
	list(
		after: string | undefined,
		limit: number,
		signal?: AbortSignal,
	): Promise<{
		routines: readonly RoutineToolSummary[];
		retired?: readonly RoutineToolRetiredSummary[];
		next?: string;
	}>;
	get(routineId: string, signal?: AbortSignal): Promise<RoutineToolView | RoutineToolRetired | undefined>;
	/** `invocationId` is this tool call's id: a watched command or page is admitted as a sub-call of it. */
	create(input: RoutineToolInput, invocationId: string, signal?: AbortSignal): Promise<RoutineToolView>;
	update(
		input: RoutineToolInput,
		expectedRevision: number,
		invocationId: string,
		signal?: AbortSignal,
	): Promise<RoutineToolView>;
	setEnabled(
		routineId: string,
		expectedRevision: number,
		enabled: boolean,
		signal?: AbortSignal,
	): Promise<RoutineToolView>;
	delete(routineId: string, expectedRevision: number, signal?: AbortSignal): Promise<void>;
	/** Queue a manual occurrence through the durable owner; invocationId is a host replay key. */
	run(
		routineId: string,
		expectedRevision: number,
		invocationId: string,
		signal?: AbortSignal,
	): Promise<{ occurrenceId: string; status?: "scheduled" }>;
	/** Sets the owner's note on where the task stands, which every later run reads; the owner's turn only. */
	note(routineId: string, text: string, signal?: AbortSignal): Promise<RoutineToolView>;
	/** Forgets where the task stood, so the next run starts fresh; the owner's turn only. */
	resetProgress(routineId: string, signal?: AbortSignal): Promise<RoutineToolView>;
}

const authoringFields = {
	...routineAuthoringSchema.properties,
	profileId: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: MAX_ORCHESTRATION_IDENTIFIER_LENGTH,
			description: "The worker profile for a worker routine. Session prompts and watches take none.",
		}),
	),
	knowledge: Type.Optional(
		knowledgeGrantReferencesSchema(
			"Exact current knowledge references for worker routine runs only. Session prompts and watches take none.",
		),
	),
};
const noteText = Type.String({ minLength: 1, maxLength: MAX_PROGRESS_LINE_CHARS });
const revisionFields = {
	routineId: routineAuthoringSchema.properties.routineId,
	expectedRevision: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
};
const commandSchema = Type.Union([
	Type.Object(
		{ action: Type.Literal("list"), after: Type.Optional(routineAuthoringSchema.properties.routineId) },
		{ additionalProperties: false },
	),
	Type.Object(
		{ action: Type.Literal("get"), routineId: routineAuthoringSchema.properties.routineId },
		{ additionalProperties: false },
	),
	Type.Object({ action: Type.Literal("create"), ...authoringFields }, { additionalProperties: false }),
	Type.Object(
		{ action: Type.Literal("update"), ...authoringFields, expectedRevision: revisionFields.expectedRevision },
		{ additionalProperties: false },
	),
	Type.Object(
		{ action: StringEnum(["pause", "resume", "delete", "run"] as const), ...revisionFields },
		{ additionalProperties: false },
	),
	Type.Object(
		{ action: Type.Literal("note"), routineId: revisionFields.routineId, text: noteText },
		{ additionalProperties: false },
	),
	Type.Object(
		{ action: Type.Literal("reset_progress"), routineId: revisionFields.routineId },
		{ additionalProperties: false },
	),
]);

/** Capability facts relax only for a complete command the tool itself would admit. */
export function isValidRoutineCommand(value: unknown): boolean {
	return Value.Check(commandSchema, value);
}

// The command schema owns action fields, provider declarations and repair diagnostics together.
const actionSchemas = new Map(
	commandSchema.anyOf.flatMap((schema) => {
		const action = schema.properties.action as { const?: string; enum?: readonly string[] };
		return (action.enum ?? [action.const!]).map((name) => [name, schema] as const);
	}),
);
// Providers require an object root; action-specific required fields remain enforced by commandSchema.
const parameters = Type.Object(
	{
		action: StringEnum([...actionSchemas.keys()]),
		...Object.fromEntries(
			commandSchema.anyOf.flatMap(({ properties }) =>
				Object.entries(properties)
					.filter(([name]) => name !== "action")
					.map(([name, schema]) => [name, Type.Optional(schema)]),
			),
		),
	},
	{ additionalProperties: false },
);

/**
 * What is wrong with a routine call, by field name: the action's required fields that are absent and the supplied fields
 * it does not take. The private command schema decides validity; this only names what it found, so a model that left
 * out `routineId` is told so instead of being sent to guess.
 */
function describeRoutineActionProblem(params: unknown): string {
	const generic = "Routine action has missing, invalid or forbidden fields";
	if (typeof params !== "object" || params === null) return generic;
	const given = params as Record<string, unknown>;
	const schema = typeof given.action === "string" ? actionSchemas.get(given.action) : undefined;
	if (!schema) return `${generic}: action must be one of ${[...actionSchemas.keys()].join(", ")}`;
	const present = (key: string) => given[key] !== undefined;
	const missing = (schema.required ?? []).filter((key) => !present(key));
	const allowed = new Set(Object.keys(schema.properties));
	const forbidden = Object.keys(given).filter((key) => given[key] !== undefined && !allowed.has(key));
	const parts = [
		...(missing.length > 0 ? [`${given.action} needs ${missing.join(", ")}`] : []),
		...(forbidden.length > 0 ? [`${given.action} does not take ${forbidden.join(", ")}`] : []),
	];
	return parts.length > 0
		? `${generic}: ${parts.join("; ")}`
		: `${generic}: a supplied value is not valid for its field`;
}

/** The authored routine fields as a caller holds them before validation. */
export interface RoutineToolFields {
	readonly routineId: unknown;
	readonly prompt: unknown;
	readonly schedule: unknown;
	readonly profileId?: string;
	readonly knowledge?: unknown;
}

/**
 * The one validation of authored routine fields, shared by the model tool and host callers. A watch runs no worker, so a
 * worker profile or knowledge named for one is refused rather than dropped unsaid.
 */
export function parseRoutineToolInput(value: RoutineToolFields): RoutineToolInput {
	const authored = parseRoutineAuthoringInput({
		routineId: value.routineId,
		prompt: value.prompt,
		schedule: value.schedule,
	});
	const knowledge = parseKnowledgeGrantReferences(value.knowledge ?? []);
	if (isWatchSchedule(authored.schedule)) {
		const named = [
			...(value.profileId === undefined ? [] : ["profileId"]),
			...(knowledge.length > 0 ? ["knowledge"] : []),
		];
		if (named.length > 0)
			throw new Error(
				`A watch runs no worker, so it takes no ${named.join(" or ")}: save it without ${named.join(" or ")}.`,
			);
	}
	return { ...authored, ...(value.profileId === undefined ? {} : { profileId: value.profileId }), knowledge };
}

export function createRoutineToolDefinition(getPort: () => RoutineToolPort | undefined): ToolDefinition {
	return defineTool({
		name: ROUTINE_TOOL_NAME,
		label: "Routine",
		description: [
			"Manage owner-requested scheduled prompts for this main session. create, update, resume, run, note and reset_progress require a turn the owner spoke in. Use watch for your own waits in any turn.",
			"For a new session check, copy the owner's exact task words into prompt, including timing if it splits the task. Match the owner's actual cadence. Use intervalMs 1800000 for every 30 minutes around the clock. For 8am to 6pm only, use calendar dailyWindow with start 08:00, end 18:00 and everyMinutes 30. The end is exclusive. Leave the zone local unless specified. Session checks are at least 15 minutes apart.",
			"create needs routineId, prompt and schedule. A plain recurring interval or calendar schedule queues the prompt in this same session when due, including all day if no daily window is specified. Calendar schedules accept five-field cron or dailyWindow with start, end and everyMinutes, in an IANA time zone; the zone defaults to the host zone on create and the saved zone on update. Missed slots coalesce. once.notAfter and calendar maxLatenessMs bound late starts.",
			"For interval or cron schedules, set wakeSession false, specify a worker profile or knowledge, or use readyBy to run a scheduled worker instead. Session prompts take no worker preferences or readyBy; explicit wakeSession true requests a session prompt. For a named bot requested by the owner, the host derives the target from their words; preserve those exact words and use its clock schedule. For a bot, delivered means the prompt was accepted. The separate botTurn reports available answer evidence, which cannot prove the task succeeded.",
			"For a result ready by a slot, set readyBy true on an interval, once or calendar schedule. Runs may start before their slot by readyLeadMs or a lead derived from measured runs, while still belonging to that slot. No early start overlaps an unfinished earlier run. get and list show startsFrom.",
			"An event schedule with kind 'event' and source 'ci' runs per new matching CI attempt and appends facts as data. stopAfterFirstRun limits it to the next match. source 'github' with kinds runs per batch of matching pull request or issue occurrences in this checkout's repository, at most 25 per run, oldest first, with third-party text fenced. Kinds covering every thread need pullRequest, branch, ownPullRequests (opened by the signed-in login) or authors (occurrence authors).",
			"expiresAt ends an interval, calendar or event schedule. No new slot or attempt is admitted at or after it. Admitted work finishes and is delivered before removal and one owner notice. A later expiresAt extends it.",
			`An event schedule with source 'watch' and condition waits through host checks with no model calls, only while this session is open. Conditions are ${WATCH_CONDITION_SHAPES}.`,
			"Use watch conditions for file, process, port, command or page changes. A condition fires once per rise after its initial baseline. No worker runs, so profileId and knowledge are refused. Its event, saved prompt and routine id wake this session directly. Write prompt as your plan for that wake. A one-shot watch reaching expiresAt wakes you with its last observation. Arm it and keep working or talk to the owner. Never poll or look for logs.",
			"For other conditions, a scheduled worker prompt can check and report ownerUpdate none when unchanged. That result waits for the owner's next turn. Failures and other results start a parent turn.",
			"list pages metadata. get returns the full prompt, worker preferences and progress from the last run. Routines that finish, meet their end condition, expire, are deleted or lose their origin remain readable as retired records, with the latest listed after live ones.",
			"Call get before updating. update replaces all authored fields, so preserve unchanged prompt, schedule, profileId and knowledge. update, pause, resume, delete and run need its exact revision. run queues one durable manual clock or event occurrence without changing the schedule. Watches cannot run manually.",
			"Worker runs read prior progress. note sets the owner's line for later worker runs and reset_progress clears it. Neither needs a revision or changes the routine. Unreachable results settle instead of waiting. If the routine's saved origin is lost, unstarted runs are cancelled. get reports lastOriginLoss as undelivered or unstarted when the session file is gone or its anchored entry is absent.",
			"Selected knowledge needs exact current records. Omission grants none. External recipients are unsupported.",
		].join(" "),
		parameters,
		executionMode: "sequential",
		async execute(invocationId, input, signal) {
			const params: unknown = input;
			try {
				signal?.throwIfAborted();
				if (!Value.Check(commandSchema, params)) throw new Error(describeRoutineActionProblem(params));
				const port = getPort();
				if (!port) throw new Error("Routine management is unavailable in this session.");
				switch (params.action) {
					case "list":
						return result(await port.list(params.after, ROUTINE_LIST_PAGE_SIZE, signal));
					case "get": {
						const routine = await port.get(params.routineId, signal);
						if (!routine) throw new Error("Routine is absent from this session.");
						return result({ routine });
					}
					case "create":
					case "update": {
						const input = parseRoutineToolInput(params);
						return result({
							routine:
								params.action === "create"
									? await port.create(input, invocationId, signal)
									: await port.update(input, params.expectedRevision, invocationId, signal),
						});
					}
					case "pause":
					case "resume":
						return result({
							routine: await port.setEnabled(
								params.routineId,
								params.expectedRevision,
								params.action === "resume",
								signal,
							),
						});
					case "delete":
						await port.delete(params.routineId, params.expectedRevision, signal);
						return result({ routineId: params.routineId, deleted: true });
					case "run":
						return result(await port.run(params.routineId, params.expectedRevision, invocationId, signal));
					case "note":
						return result({ routine: await port.note(params.routineId, params.text, signal) });
					case "reset_progress":
						return result({ routine: await port.resetProgress(params.routineId, signal) });
				}
			} catch (error) {
				const diagnostic = operationFailureReason(error);
				const reason = /[.!?]$/u.test(diagnostic) ? diagnostic : `${diagnostic}.`;
				return operationTextResult(`Routine operation failed: ${reason} Read current state before retrying.`, true);
			}
		},
	}) as ToolDefinition;
}
