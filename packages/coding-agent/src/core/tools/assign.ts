import { Type } from "typebox";
import {
	MAX_TASK_DONE_CHARS,
	MAX_TASK_GOAL_CHARS,
	MAX_TASK_NOTE_CHARS,
	MAX_TASK_OUT_OF_SCOPE,
	renderCommsErrView,
} from "../../kernel/comms-records.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import { ASSIGN_TOOL_NAME, WORKER_BRIEF_GUIDANCE } from "../../kernel/tool-contracts/assign-tool-name.ts";
import type { AgentToolResult } from "../../kernel/types.ts";
import { markNativeParallelDispatch } from "../codemode/receipt.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { MAX_WORKER_BRIEF_CHARS } from "../orchestration/worker-brief-attachment.ts";
import { assignBatchContext } from "./assign-batch-context.ts";
import {
	type DelegateErrRecord,
	type DelegateRemedy,
	delegateInlineLimitGuidance,
	renderDelegateRemedyLines,
} from "./delegate-rejections.ts";

const schema = Type.Object(
	{
		task: Type.String({
			minLength: 1,
			maxLength: MAX_WORKER_BRIEF_CHARS,
			description: WORKER_BRIEF_GUIDANCE,
		}),
		context: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: MAX_TASK_NOTE_CHARS,
				description:
					"The relevant facts from the owner's request that the worker cannot read in its files. Include exact mappings, expected values and exceptions needed for this slice.",
			}),
		),
		files: Type.Optional(
			Type.Array(Type.String({ minLength: 1 }), {
				maxItems: 64,
				description:
					"Files or folders inside the worker's execution workspace that the worker may change. Leave out for read-only work (search, review, answer).",
			}),
		),
		deep: Type.Optional(
			Type.Boolean({ description: "A hard problem that needs more thinking. Leave out for ordinary work." }),
		),
		doneWhen: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: MAX_TASK_DONE_CHARS,
				description: "What makes the task done, in one line. The result's proof sheet repeats it.",
			}),
		),
		outOfScope: Type.Optional(
			Type.Array(Type.String({ minLength: 1 }), {
				maxItems: MAX_TASK_OUT_OF_SCOPE,
				description: "What the worker must not touch or decide, one line each.",
			}),
		),
	},
	{ additionalProperties: false },
);

/** The `delegate start` field each assign field becomes; a refusal of one is reported on the assign field. */
const ASSIGN_FIELD_OF: Readonly<Record<string, string>> = {
	instructions: "task",
	goal: "task",
	note: "context",
	doneWhen: "doneWhen",
	outOfScope: "outOfScope",
	writePaths: "files",
	readOnly: "files",
	thinkingLevel: "deep",
};

const ASSIGN_SCHEMA_FRAGMENT = `${ASSIGN_TOOL_NAME} required: task; optional: context, files, deep, doneWhen, outOfScope; minimal call {"task":"<task>"}`;

/** The task's goal line: its C1 and DEL control characters removed (they cannot sit in a brief's one line), trimmed. */
function goalLineOf(task: string): string {
	return task.replace(/[\u007f-\u009f]/gu, "").trim();
}

/** A task that is one clean line inside the goal budget travels as a structured brief; any other task is free text. */
function isBriefGoal(goal: string): boolean {
	return goal.length > 0 && goal.length <= MAX_TASK_GOAL_CHARS && !/[\r\n\u0000-\u001f]/.test(goal);
}

function assignField(field: string): string {
	return ASSIGN_FIELD_OF[field] ?? field;
}

/** A delegate remedy restated on assign's own fields; a patch member assign has no field for is left out. */
function assignRemedy(remedy: DelegateRemedy): DelegateRemedy {
	const patch = remedy.patch
		? Object.fromEntries(
				Object.entries(remedy.patch)
					.filter(([field]) => field in ASSIGN_FIELD_OF)
					.map(([field, value]) => [assignField(field), value]),
			)
		: undefined;
	return {
		kind: remedy.kind,
		field: assignField(remedy.field),
		...(patch && Object.keys(patch).length > 0 ? { patch } : {}),
	};
}

/**
 * An input refusal of the `delegate start` an assign call became, restated for assign: its field, hint value,
 * remedies and schema fragment name assign's fields, so the repair the model reads is one it can send to assign.
 */
function assignRefusal(result: AgentToolResult<unknown>): AgentToolResult<unknown> {
	const details = result.details as { err?: DelegateErrRecord } | undefined;
	const err = details?.err;
	if (!err || (err.s === undefined && err.r === undefined)) return result;
	const restated: DelegateErrRecord = {
		...err,
		...(err.f ? { f: assignField(err.f) } : {}),
		...(err.x ? { x: assignField(err.x) } : {}),
		s: ASSIGN_SCHEMA_FRAGMENT,
		...(err.r ? { r: err.r.map(assignRemedy) } : {}),
	};
	return {
		...result,
		content: [
			{ type: "text", text: [renderCommsErrView(restated), ...renderDelegateRemedyLines(restated)].join("\n") },
		],
		details: { ...details, err: restated },
	};
}

/**
 * The one call that hands work to a worker. Everything else is the harness's: the worker's model comes from the owner's
 * worker profile (a hard task raises only the thinking), its tools and write scope from the files named, its place in the
 * queue from the fleet's room, and its result comes back as an event. It starts the same worker the `delegate` tool's
 * `start` does, with the host's defaults filled in.
 */
export function createAssignToolDefinition(delegate: ToolDefinition): ToolDefinition<typeof schema> {
	return markNativeParallelDispatch<ToolDefinition<typeof schema>>({
		name: ASSIGN_TOOL_NAME,
		label: "Assign",
		description:
			"Hand a task to a worker: assign {task, context?, files?, deep?, doneWhen?, outOfScope?}. Workers receive only this brief. Put the slice's exact requirements from the owner in context when the files do not state them. The harness picks the worker's model (the owner's worker profile), tools, write scope (the files you name) and queue slot, and its result arrives as an event, so carry on with other work. Use deep only for a hard problem. Starting several independent tasks in one turn runs them in parallel. Use delegate only to follow up on, wait for or inspect workers.",
		promptSnippet: `Assign one worker. Use deep for hard problems. ${WORKER_BRIEF_GUIDANCE}`,
		neverDefer: true,
		parameters: schema,
		// As for delegate: the refusal view reaches the model as the failure record's evidence.
		failureRecovery: {
			getFailureEvidence: (_params, failure) => failure.message,
			getValidationCorrection: (args) => {
				const task = (args as { task?: unknown } | undefined)?.task;
				return typeof task === "string" && task.length > MAX_WORKER_BRIEF_CHARS
					? delegateInlineLimitGuidance("instructions")
					: undefined;
			},
		},
		async execute(toolCallId, input, signal, onUpdate, ctx) {
			const batch = assignBatchContext(toolCallId, signal);
			try {
				const files = input.files?.filter((file) => file.trim().length > 0);
				const goal = goalLineOf(input.task);
				harnessLog.info("delegation", "work was assigned", {
					taskChars: input.task.length,
					files: files?.length ?? 0,
					deep: input.deep === true,
				});
				const parallelWork = batch && (await batch.intent());
				signal?.throwIfAborted();
				const result = await delegate.execute(
					toolCallId,
					{
						action: "start",
						// A one-line task is the brief's goal, so the done-when and out-of-scope lines travel as record fields
						// the worker reads and the result's proof sheet repeats; a longer task is folded into plain words.
						...(isBriefGoal(goal) ? { goal } : { instructions: input.task }),
						...(input.context ? { note: input.context } : {}),
						...(input.doneWhen ? { doneWhen: input.doneWhen } : {}),
						...(input.outOfScope && input.outOfScope.length > 0 ? { outOfScope: input.outOfScope } : {}),
						...(files && files.length > 0 ? { writePaths: files } : { readOnly: true }),
						...(input.deep === true ? { thinkingLevel: "high" } : {}),
						...(parallelWork ? { parallelWork } : {}),
					},
					batch?.signal ?? signal,
					onUpdate,
					ctx,
				);
				const details = result.details as
					| { started?: boolean; agentId?: string; agentIds?: string[]; laneId?: string }
					| undefined;
				const agentId = details?.agentId ?? details?.agentIds?.[0] ?? details?.laneId;
				if (details?.started && agentId) batch?.settle(agentId);
				return result.isError ? assignRefusal(result) : result;
			} finally {
				batch?.settle();
			}
		},
	});
}
