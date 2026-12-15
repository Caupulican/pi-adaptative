/** Conversation commands for the orchestrator's local groups. Group membership never starts work by itself. */
import { sha256Json } from "../../kernel/utils/sha256.ts";
import { teamIncarnation } from "../delegation/bot-group-room.ts";
import { botIdForDisplayName } from "../delegation/bot-naming.ts";
import type { BotOperatorDispatch } from "../delegation/bot-operator-dispatch.ts";
import type { PersistentBotTeamStore, PersistentTeamRecord } from "../delegation/persistent-bot-team-store.ts";

type Roster = Pick<PersistentBotTeamStore, "listTeams" | "getTeam" | "createTeam" | "readTeamReports" | "reload">;

function teamRef(team: PersistentTeamRecord): string {
	const identity = [team.teamId, teamIncarnation(team), team.memberAgentIds];
	return sha256Json(team.coordinatorAgentId === undefined ? identity : [...identity, team.coordinatorAgentId]);
}

function teamView(team: PersistentTeamRecord) {
	return {
		teamId: team.teamId,
		displayName: team.name,
		members: team.memberAgentIds,
		...(team.coordinatorAgentId === undefined ? {} : { coordinatorAgentId: team.coordinatorAgentId }),
		teamRef: teamRef(team),
	};
}

function resolveTeam(store: Roster, ref: string) {
	store.reload(true);
	const team = store.listTeams().find((row) => teamRef(row) === ref);
	if (!team) throw new Error("Unknown or changed team. Use bot list to see its current membership.");
	return team;
}

export type RootTeamCommands = ReturnType<typeof rootTeamCommands>;

export function rootTeamCommands(
	roster: () => Roster,
	sessionId: () => string,
	send: BotOperatorDispatch["sendOperatorMessageToTeam"],
) {
	return {
		list: () => roster().listTeams().map(teamView),
		read(ref: string, messageId: string) {
			const store = roster();
			return store.readTeamReports(resolveTeam(store, ref), messageId);
		},
		create(displayName: string, members: readonly string[], invocationId: string, coordinatorAgentId?: string) {
			const name = displayName.trim();
			const input = {
				teamId: botIdForDisplayName(name),
				name,
				memberAgentIds: members,
				...(coordinatorAgentId === undefined ? {} : { coordinatorAgentId }),
			};
			const saved = roster().createTeam(input, {
				key: sha256Json(["team-create", sessionId(), invocationId]),
				intent: sha256Json(
					coordinatorAgentId === undefined ? [name, members] : [name, members, coordinatorAgentId],
				),
			});
			return teamView(saved);
		},
		async ask(ref: string, message: string, invocationId: string, signal?: AbortSignal) {
			const store = roster();
			const team = resolveTeam(store, ref);
			const guard = () => {
				signal?.throwIfAborted();
				store.reload(true);
				const current = store.getTeam(team.teamId);
				if (!current || teamRef(current) !== ref) throw new Error("Team membership changed before delivery.");
			};
			const key = sha256Json(["root-team", sessionId(), invocationId]);
			const { deliveries, message: record } = await send(
				team.teamId,
				message,
				"root",
				key,
				teamIncarnation(team),
				guard,
			);
			return {
				teamId: team.teamId,
				messageId: record.messageId,
				deliveries,
				allAccepted: deliveries.length > 0 && deliveries.every((row) => row.outcome !== "failed"),
			};
		},
	};
}
