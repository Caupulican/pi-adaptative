import { Type } from "typebox";
import { harnessLog } from "../../kernel/harness-log.ts";
import { BOT_TOOL_NAME, type BotToolPort, botCreationRequestFrom } from "../bots/bot-creation.ts";
import { BotUnreachableError } from "../bots/bot-unreachable.ts";
import { leadRequestFrom, refuseLeadFieldsOutsideLead } from "../delegation/leader-delegation.ts";
import { registerToolSurfaceAdapters } from "../execution/runtime-ports.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { operationJsonResult } from "../util/operation-result.ts";

/** The `lead` fields of the bot tool; the bot_message tool's `lead` action takes the same fields. */
// Both tools validate every lead through leadRequestFrom, including field sizes and numeric bounds.
export const LEAD_PROPERTIES = {
	goal: Type.Optional(Type.String()),
	requirements: Type.Optional(
		Type.Array(Type.Object({ id: Type.String(), text: Type.String() }, { additionalProperties: false })),
	),
	constraints: Type.Optional(Type.Array(Type.String())),
	files: Type.Optional(Type.Array(Type.String())),
	budgetUsd: Type.Optional(Type.Number()),
	minutes: Type.Optional(Type.Number()),
	context: Type.Optional(Type.String()),
};

const schema = Type.Object(
	{
		action: Type.Union([
			Type.Literal("create"),
			Type.Literal("create_team"),
			Type.Literal("ask_team"),
			Type.Literal("read_team"),
			Type.Literal("list"),
			Type.Literal("ask"),
			Type.Literal("lead"),
			Type.Literal("retire"),
		]),
		members: Type.Optional(Type.Array(Type.String({ description: "A saved local bot handle." }))),
		coordinatorAgentId: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 128,
				description: "For create_team: a member chosen as its ordinary coordinator, with no extra privileges.",
			}),
		),
		teamRef: Type.Optional(Type.String()),
		messageId: Type.Optional(Type.String()),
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
			"List returns bots and teams. Use create_team with displayName and members (local bot IDs) to save an idle team. When the agreed design has one contact, set coordinatorAgentId to that member; it gains no extra authority. An unaddressed ask_team or team schedule goes to that coordinator, or broadcasts if none is saved. Start the message with @handle to reach another member. Owner room chat still broadcasts. Use read_team with teamRef and the returned messageId for later room reports. Verify which assignment each report covers. Report failed deliveries separately. Acceptance does not imply an answer. For bot creation, preserve the requested name in displayName and standing instructions in soul. Omit agentId unless the owner specified a handle. The default is an idle, read-only bot on the current model. Only request canWrite or standing leadership with the owner's explicit grant for this bot. Report name collisions without changing the existing bot or inventing a new name. Only you create bots. When a local leader requests a bot, use forLeader and tell that leader its id with ask. Ask sends a message or answers an open leader question. Replies arrive as events. Retire stops an idle bot. Only the owner can reactivate it. Wait for any work or open goal to finish first. Lead hands a whole goal to a named leader or appoints a temporary goal leader if agentId is omitted. Include requirements, constraints, files, budgetUsd, minutes and context as needed. A local leader coordinates its own bots. A linked leader runs read-only helpers on its paired machine. Expect one final outcome and any questions that need your answer.",
		promptSnippet: "Create or ask bots and teams. Lead goals.",
		promptGuidelines: [
			"Create a bot with displayName and soul. Report its ID and access. Only grant writes or leadership on explicit owner request.",
			"For guided setup load design-bot-team. Save bots, then create_team(displayName, members, coordinatorAgentId) when a contact was agreed. New teams are idle.",
			"ask_team(teamRef, message) reaches the coordinator, or all members if none is saved; @handle selects one. read_team(teamRef, messageId) shows reports. Check completion separately.",
		],
		parameters: schema,
		async execute(toolCallId, input, signal) {
			if (signal?.aborted) throw signal.reason;
			refuseLeadFieldsOutsideLead(input);
			let result: object;
			if (input.action !== "create_team" && input.coordinatorAgentId !== undefined)
				throw new Error("coordinatorAgentId belongs to create_team.");
			if (input.action !== "read_team" && input.messageId !== undefined)
				throw new Error("messageId belongs to read_team.");
			if (input.action === "read_team") {
				if (
					!input.teamRef ||
					!input.messageId?.trim() ||
					input.message !== undefined ||
					input.members !== undefined ||
					input.agentId !== undefined ||
					CREATE_FIELDS.some((field) => input[field] !== undefined)
				)
					throw new Error("read_team takes only teamRef and the messageId from ask_team.");
				result = port.teams.read(input.teamRef, input.messageId);
			} else if (input.action === "create_team") {
				if (
					!input.displayName?.trim() ||
					!input.members?.length ||
					input.agentId !== undefined ||
					input.message !== undefined ||
					input.teamRef !== undefined ||
					CREATE_FIELDS.some((field) => field !== "displayName" && input[field] !== undefined)
				)
					throw new Error(
						"create_team takes displayName, members and optional coordinatorAgentId. Use ask_team separately for work.",
					);
				result = port.teams.create(input.displayName, input.members, toolCallId, input.coordinatorAgentId);
			} else if (input.action === "ask_team") {
				if (
					!input.teamRef ||
					!input.message?.trim() ||
					input.agentId !== undefined ||
					input.members !== undefined ||
					CREATE_FIELDS.some((field) => input[field] !== undefined)
				)
					throw new Error("ask_team takes only teamRef from list or create_team and a message.");
				result = await port.teams.ask(input.teamRef, input.message, toolCallId, signal);
			} else if (input.members !== undefined || input.teamRef !== undefined) {
				throw new Error("Team options require create_team, ask_team or read_team.");
			} else if (input.action === "lead") {
				const createFields = CREATE_FIELDS.filter((field) => input[field] !== undefined);
				if (createFields.length > 0 || input.message !== undefined)
					throw new Error(
						`Lead accepts goal, requirements, constraints, files, budgetUsd, minutes, context and agentId; not ${[...createFields, ...(input.message !== undefined ? ["message"] : [])].join(", ")}.`,
					);
				result = port.lead(leadRequestFrom(input), toolCallId);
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
				result = { bots: port.list(), teams: port.teams.list() };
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

registerToolSurfaceAdapters({ createBotToolDefinition });
