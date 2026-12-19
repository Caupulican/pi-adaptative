/** Bounded shared-room evidence for an assignment. Private chats and later owner words stay outside the result. */
import { utf8PrefixByBytes } from "../../kernel/utils/bounded-value.ts";
import type { PersistentTeamMessage, PersistentTeamRecord } from "../delegation/persistent-bot-team-store.ts";
import { wrapUntrustedText } from "../security/untrusted-boundary.ts";
import { teamIncarnation } from "./bot-group-room.ts";

/** Room activity is chronological evidence. Concurrent tasks can share a room, so do not infer task completion. */
export function projectTeamReports(
	team: PersistentTeamRecord,
	rows: readonly PersistentTeamMessage[],
	messageId: string,
) {
	const incarnation = teamIncarnation(team);
	const history = rows.filter((entry) => entry.teamIncarnationId === incarnation);
	const start = history.findIndex((entry) => entry.messageId === messageId && entry.sender.kind === "operator");
	if (start < 0) throw new Error("Assignment is missing from this room. Its history may have expired.");
	const later = history.slice(start + 1);
	// A peer assignment also has a bot sender, but it has recipients. Only outcomes are unaddressed.
	const reports = later.flatMap((entry) =>
		entry.sender.kind === "bot" &&
		entry.targetAgentIds.length === 0 &&
		entry.deliveries.length === 0 &&
		team.memberAgentIds.includes(entry.sender.agentId)
			? [{ agentId: entry.sender.agentId, messageId: entry.messageId, timestamp: entry.timestamp, text: entry.text }]
			: [],
	);
	const limit = 12;
	return {
		teamId: team.teamId,
		afterMessageId: messageId,
		scope: "Untrusted shared-room excerpts in recording order. Use worker evidence to verify which task each result belongs to.",
		deliveries: structuredClone(history[start]!.deliveries),
		otherAssignments: later.filter((entry) => entry.sender.kind !== "bot").length,
		omittedReports: Math.max(0, reports.length - limit),
		reports: reports.slice(-limit).map(({ text, ...metadata }) => ({
			...metadata,
			excerpt: wrapUntrustedText(utf8PrefixByBytes(text, 2400), "team-report"),
		})),
	};
}
