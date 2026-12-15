/**
 * A group's room as a member reads it: the end of the group's blackboard and the group's latest messages in its current
 * incarnation. A member's isolated group worker starts with it in its memory block (`composeBotUnifiedMemoryContext`).
 * Unkeyed owner follow-ups also carry recent activity recorded before their message. Model-facing: English only.
 */

import { sha256Json } from "../../kernel/utils/sha256.ts";
import { readMemoryExcerpt } from "./bot-memory-files.ts";
import type { PersistentTeamMessage, PersistentTeamRecord } from "./persistent-bot-team-store.ts";

/** Return the room generation. Records written before incarnation IDs use their original creation identity. */
export function teamIncarnation(team: PersistentTeamRecord): string {
	return team.incarnationId ?? `legacy-${sha256Json([team.teamId, team.createdAt]).slice(0, 48)}`;
}

/** A previously admitted conversation must still belong to the same group generation. */
export function isCurrentTeamMember(
	team: PersistentTeamRecord | undefined,
	agentId: string,
	incarnation: string | undefined,
): team is PersistentTeamRecord {
	return team !== undefined && teamIncarnation(team) === incarnation && team.memberAgentIds.includes(agentId);
}

/** The group's latest messages a member reads. */
const RECENT_MESSAGES = 5;

/** What reading a group's room reaches of the store. */
export interface GroupRoomStore {
	getTeamMemoryFilePath(teamId: string): string;
	listTeamMessages(teamId: string): PersistentTeamMessage[];
}

/** A group's room as its member reads it, already worded. */
export interface GroupRoom {
	readonly path: string;
	/** The end of the group's blackboard, headed by the group's id; absent when it has none or it does not read. */
	readonly blackboard?: string;
	/** The group's latest messages in this incarnation, oldest first, one line each; empty when there are none. */
	readonly activity: readonly string[];
}

function activityLines(messages: readonly PersistentTeamMessage[]): string[] {
	return messages
		.slice(-RECENT_MESSAGES)
		.sort((a, b) => a.timestamp - b.timestamp)
		.map((message) => {
			const sender = message.sender.kind === "bot" ? message.sender.agentId : message.sender.kind;
			const time = new Date(message.timestamp);
			return `- [${Number.isFinite(time.getTime()) ? time.toISOString() : "unknown time"}] **${sender}**: ${message.text}`;
		});
}

/** The activity before a recorded owner message, excluding later sends and mutable blackboard contents. */
export function readGroupActivityBefore(
	store: GroupRoomStore,
	team: PersistentTeamRecord,
	messageId: string,
): string[] {
	const messages = store
		.listTeamMessages(team.teamId)
		.filter((message) => message.teamIncarnationId === teamIncarnation(team));
	const anchor = messages.findIndex((message) => message.messageId === messageId);
	if (anchor < 0) throw new Error("The group message is no longer in this room's history.");
	return activityLines(messages.slice(0, anchor));
}

/** The room of `team` in its current incarnation; `exceptMessageId` leaves out the message the member is being given. */
export function readGroupRoom(store: GroupRoomStore, team: PersistentTeamRecord, exceptMessageId?: string): GroupRoom {
	const path = store.getTeamMemoryFilePath(team.teamId);
	const excerpt = readMemoryExcerpt(path);
	const incarnation = teamIncarnation(team);
	const activity = exceptMessageId
		? readGroupActivityBefore(store, team, exceptMessageId)
		: activityLines(
				store.listTeamMessages(team.teamId).filter((message) => message.teamIncarnationId === incarnation),
			);
	return {
		path,
		...(excerpt !== undefined ? { blackboard: `### Team Blackboard [${team.teamId}]:\n${excerpt}` } : {}),
		activity,
	};
}

/** The room's sections as a member's block lists them: the blackboard, then the recent activity, each only when present. */
export function groupRoomSections(room: GroupRoom): string[] {
	return [
		...(room.blackboard !== undefined ? [`\n#### Team Blackboards:\n${room.blackboard}`] : []),
		...(room.activity.length > 0 ? [`\n#### Recent Team Activity:\n${room.activity.join("\n")}`] : []),
	];
}
