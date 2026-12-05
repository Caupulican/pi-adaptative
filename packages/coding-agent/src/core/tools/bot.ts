import { Type } from "typebox";
import { harnessLog } from "../../kernel/harness-log.ts";
import { BOT_TOOL_NAME, type BotToolPort, botCreationRequestFrom } from "../delegation/bot-creation.ts";
import { BotUnreachableError } from "../delegation/bot-unreachable.ts";
import { LEAD_LIMITS, leadRequestFrom, refuseLeadFieldsOutsideLead } from "../delegation/leader-delegation.ts";
import type { ToolDefinition } from "../extensions/types.ts";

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
					"The bot's id. For create, leave it out to have the harness name the bot from its purpose. For lead, the leader to use; leave it out to appoint a goal leader. For retire, the bot to retire.",
			}),
		),
		soul: Type.Optional(
			Type.String({ minLength: 1, description: "The bot's standing instructions: its purpose, rules and tone." }),
		),
		description: Type.Optional(Type.String({ minLength: 1, maxLength: 500, description: "One line about the bot." })),
		model: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 200,
				description: "<provider>/<model>; the default worker model when omitted.",
			}),
		),
		thinkingLevel: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
		canWrite: Type.Optional(Type.Boolean({ description: "Let the bot edit files; read-only when omitted." })),
		forLeader: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 128,
				description:
					"For create: the id of the leader that asked for the bot (bot list marks leaders). The new bot is that leader's own: its record names the leader as creator, it writes only when the leader can, and the leader's message to it starts it under the leader's goal. Leave it out for a bot of your own.",
			}),
		),
		message: Type.Optional(Type.String({ minLength: 1, description: "For ask: what to tell the bot." })),
		...LEAD_PROPERTIES,
	},
	{ additionalProperties: false },
);

const CREATE_FIELDS = ["soul", "description", "model", "thinkingLevel", "canWrite", "forLeader"] as const;

/** The orchestrator's tool for persistent bots on the fly, and for handing a whole goal to a leader. */
export function createBotToolDefinition(port: BotToolPort): ToolDefinition<typeof schema> {
	return {
		name: BOT_TOOL_NAME,
		label: "Bots",
		description:
			"Create an idle persistent bot on the fly for a purpose (action create: agentId, soul, optional model; read-only unless canWrite; forLeader makes it a leader's own bot; follow with ask to send its first task), list the bots (action list), message a bot (action ask: agentId, message; its answer arrives as an event), retire a bot (action retire: agentId; as the owner's /bot retire does, its workers and session end and it stays retired; a bot that leads an open goal or still works is refused), or hand a whole goal to a leader (action lead: goal, optional requirements, constraints, files, budgetUsd, minutes, context, and agentId of a leader; without agentId a goal leader is appointed for this goal). A leader splits the goal among the bots it owns and you hear back once, with one outcome, when the goal ends, or earlier only when it needs your answer (answer with ask). Only the owner makes a standing leader. Only you create bots: a leader asks you for a bot of its own with a question (create it with forLeader naming that leader, then tell the leader its id with ask), and every other bot asks its leader or you.",
		promptSnippet: "Create, list, message or retire bots, or hand a goal to a leader",
		parameters: schema,
		async execute(_toolCallId, input, signal) {
			if (signal?.aborted) throw signal.reason;
			refuseLeadFieldsOutsideLead(input);
			if (input.action === "lead") {
				const createFields = CREATE_FIELDS.filter((field) => input[field] !== undefined);
				if (createFields.length > 0 || input.message !== undefined)
					throw new Error(
						`Lead accepts goal, requirements, constraints, files, budgetUsd, minutes, context and agentId; not ${[...createFields, ...(input.message !== undefined ? ["message"] : [])].join(", ")}.`,
					);
				const result = port.lead(leadRequestFrom(input));
				return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
			}
			if (input.action === "ask") {
				if (!input.agentId || !input.message) throw new Error("Ask requires agentId and message.");
				harnessLog.info("bots", "the orchestrator asked a bot", {
					agentId: input.agentId,
					chars: input.message.length,
				});
				await port.ask(input.agentId, input.message).catch((error: unknown) => {
					// An ask that reached no bot names the orchestrator's next step: it makes bots, but a retired one keeps its id.
					if (error instanceof BotUnreachableError)
						throw new Error(
							error.state === "missing"
								? `${error.message} Create it with bot create, or find the bot you mean with bot list.`
								: `${error.message} It was not asked; bot list shows the bots you can ask.`,
						);
					throw error;
				});
				const sent = { sent: true, agentId: input.agentId };
				return { content: [{ type: "text", text: JSON.stringify(sent) }], details: sent };
			}
			if (input.action === "retire") {
				const extra = CREATE_FIELDS.filter((field) => input[field] !== undefined);
				if (!input.agentId || extra.length > 0 || input.message !== undefined)
					throw new Error("Retire requires agentId, and accepts nothing else.");
				const result = port.retire(input.agentId);
				if (!result.retired) throw new Error(result.detail);
				const retired = { retired: true, agentId: input.agentId, detail: result.detail };
				return { content: [{ type: "text", text: JSON.stringify(retired) }], details: retired };
			}
			if (input.action === "list") {
				if (input.agentId || input.soul || input.model || input.canWrite !== undefined || input.forLeader)
					throw new Error("List accepts only action.");
				const bots = port.list();
				return { content: [{ type: "text", text: JSON.stringify({ bots }) }], details: { bots } };
			}
			if (input.message !== undefined)
				throw new Error(
					"Create only creates an idle bot and does not accept message; call bot ask after create to send its first task (or bot lead for a goal).",
				);
			const created = port.create(botCreationRequestFrom(input), input.forLeader);
			return { content: [{ type: "text", text: JSON.stringify(created) }], details: created };
		},
	};
}
