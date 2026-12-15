import { Type } from "typebox";
import { harnessLog } from "../../kernel/harness-log.ts";
import { BOT_TOOL_NAME, type BotToolPort, botCreationRequestFrom } from "../delegation/bot-creation.ts";
import { BotUnreachableError } from "../delegation/bot-unreachable.ts";
import { LEAD_LIMITS, leadRequestFrom, refuseLeadFieldsOutsideLead } from "../delegation/leader-delegation.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { operationJsonResult } from "./operation-result.ts";

/** The `lead` fields of the bot tool; the bot_message tool's `lead` action takes the same fields. */
export const LEAD_PROPERTIES = {
	goal: Type.Optional(
		Type.String({ minLength: 1, maxLength: LEAD_LIMITS.goalChars, description: "For lead: the goal, whole." }),
	),
	requirements: Type.Optional(
		Type.Array(
			Type.Object(
				{
					id: Type.String({ minLength: 1, maxLength: LEAD_LIMITS.requirementIdChars }),
					text: Type.String({ minLength: 1, maxLength: LEAD_LIMITS.requirementTextChars }),
				},
				{ additionalProperties: false },
			),
			{ maxItems: LEAD_LIMITS.requirements, description: "For lead: what must be true when the goal is done." },
		),
	),
	constraints: Type.Optional(
		Type.Array(Type.String({ minLength: 1, maxLength: LEAD_LIMITS.constraintChars }), {
			maxItems: LEAD_LIMITS.constraints,
			description: "For lead: rules the leader and its bots keep.",
		}),
	),
	files: Type.Optional(
		Type.Array(Type.String({ minLength: 1, maxLength: LEAD_LIMITS.fileChars }), {
			maxItems: LEAD_LIMITS.files,
			description:
				"For lead: project-relative paths the goal may change; leave it out for a read-only goal. Only a standing leader that can write changes files.",
		}),
	),
	budgetUsd: Type.Optional(
		Type.Number({ exclusiveMinimum: 0, description: "For lead: metered spending bound for the whole goal." }),
	),
	minutes: Type.Optional(
		Type.Number({ exclusiveMinimum: 0, description: "For lead: the goal is stopped after this many minutes." }),
	),
	context: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: LEAD_LIMITS.contextChars,
			description: "For lead: background the leader needs.",
		}),
	),
};

const schema = Type.Object(
	{
		action: Type.Union([
			Type.Literal("create"),
			Type.Literal("list"),
			Type.Literal("ask"),
			Type.Literal("lead"),
			Type.Literal("retire"),
		]),
		agentId: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 128,
				description:
					"The bot's id. For create, omit it to derive a handle from the name or purpose. For lead, omit it to appoint a temporary goal leader.",
			}),
		),
		soul: Type.Optional(Type.String({ minLength: 1, description: "The bot's standing purpose, rules and tone." })),
		displayName: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 128,
				description: "For create: the bot's human-readable name, separate from its id.",
			}),
		),
		description: Type.Optional(Type.String({ minLength: 1, maxLength: 500, description: "One line about the bot." })),
		model: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 200,
				description: "Use <provider>/<model> or omit it for the current session model on your own bot.",
			}),
		),
		thinkingLevel: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
		canWrite: Type.Optional(Type.Boolean({ description: "Let the bot edit files. Omit for read-only access." })),
		leader: Type.Optional(
			Type.Boolean({
				description: "For create: make a standing leader only when the owner explicitly asks for it.",
			}),
		),
		forLeader: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 128,
				description:
					"For create: the id of the leader that asked for the bot (bot list marks leaders). The helper belongs to that leader and starts under its goal. Create it read-only unless the owner explicitly names both the writable helper and the supervising leader in the grant. Leave it out for a bot of your own.",
			}),
		),
		message: Type.Optional(Type.String({ minLength: 1, description: "For ask: what to tell the bot." })),
		...LEAD_PROPERTIES,
	},
	{ additionalProperties: false },
);

const CREATE_FIELDS = [
	"displayName",
	"soul",
	"description",
	"model",
	"thinkingLevel",
	"canWrite",
	"leader",
	"forLeader",
] as const;

/** The orchestrator's tool for persistent bots on the fly, and for handing a whole goal to a leader. */
export function createBotToolDefinition(port: BotToolPort): ToolDefinition<typeof schema> {
	return {
		name: BOT_TOOL_NAME,
		label: "Bots",
		description:
			"Use list to find existing bots. For creation, preserve the requested name in displayName and standing instructions in soul. Omit agentId unless the owner specified a handle. The default is an idle, read-only bot on the current model. Only request canWrite or standing leadership with the owner's explicit grant for this bot. Report name collisions without changing the existing bot or inventing a new name. Only you create bots. When a local leader requests a bot, use forLeader and tell that leader its id with ask. Ask sends a message or answers an open leader question. Replies arrive as events. Retire ends an idle bot's workers and session permanently. A working bot or one leading an open goal must finish first. Lead hands a whole goal to a named leader or appoints a temporary goal leader if agentId is omitted. Include requirements, constraints, files, budgetUsd, minutes and context as needed. A local leader coordinates its own bots. A linked leader runs read-only helpers on its paired machine. Expect one final outcome and any questions that need your answer.",
		promptSnippet:
			"Create, list, message or retire bots, or hand a goal to a leader. List shows the direct route before model and admission checks",
		promptGuidelines: [
			"When asked to create a bot, save its name and role. Report its ID and access. Send a separate ask only for requested work.",
		],
		parameters: schema,
		async execute(toolCallId, input, signal) {
			if (signal?.aborted) throw signal.reason;
			refuseLeadFieldsOutsideLead(input);
			let result: object;
			if (input.action === "lead") {
				const createFields = CREATE_FIELDS.filter((field) => input[field] !== undefined);
				if (createFields.length > 0 || input.message !== undefined)
					throw new Error(
						`Lead accepts goal, requirements, constraints, files, budgetUsd, minutes, context and agentId; not ${[...createFields, ...(input.message !== undefined ? ["message"] : [])].join(", ")}.`,
					);
				result = port.lead(leadRequestFrom(input));
			} else if (input.action === "ask") {
				if (!input.agentId || !input.message || CREATE_FIELDS.some((field) => input[field] !== undefined))
					throw new Error("Ask requires agentId and message. Creation options belong in a separate create call.");
				harnessLog.info("bots", "the orchestrator asked a bot", {
					agentId: input.agentId,
					chars: input.message.length,
				});
				await port.ask(input.agentId, input.message, toolCallId).catch((error: unknown) => {
					// An ask that reached no bot names the orchestrator's next step: it makes bots, but a retired one keeps its id.
					if (error instanceof BotUnreachableError)
						throw new Error(
							error.state === "missing"
								? `${error.message} Create it with bot create, or find the bot you mean with bot list.`
								: `${error.message} It was not asked; bot list shows the bots you can ask.`,
						);
					throw error;
				});
				result = { sent: true, agentId: input.agentId };
			} else if (input.action === "retire") {
				const extra = CREATE_FIELDS.filter((field) => input[field] !== undefined);
				if (!input.agentId || extra.length > 0 || input.message !== undefined)
					throw new Error("Retire requires agentId, and accepts nothing else.");
				const retired = port.retire(input.agentId);
				if (!retired.retired) throw new Error(retired.detail);
				result = { retired: true, agentId: input.agentId, detail: retired.detail };
			} else if (input.action === "list") {
				if (
					input.agentId ||
					CREATE_FIELDS.some((field) => input[field] !== undefined) ||
					input.message !== undefined
				)
					throw new Error("List accepts only action.");
				result = { bots: port.list() };
			} else {
				if (input.message !== undefined)
					throw new Error(
						"Create only creates an idle bot and does not accept message; call bot ask after create to send its first task (or bot lead for a goal).",
					);
				result = port.create(botCreationRequestFrom(input), input.forLeader, toolCallId);
			}
			return operationJsonResult(result);
		},
	};
}
