/** Team identity and roster contents for locked creation and explicit owner edits. */
import { findRosterCreation, type RosterCreationReceipt } from "./bot-creation.ts";
import { teamIncarnation } from "./bot-group-room.ts";
import { botNameKey } from "./bot-naming.ts";
import { normalizeBotOrTeamId, normalizedMemberIds } from "./persistent-bot-team-codecs.ts";

export interface PersistentTeamRecord {
	readonly creationReceipt?: RosterCreationReceipt;
	readonly teamId: string;
	readonly incarnationId?: string;
	readonly name: string;
	readonly description?: string;
	readonly memberAgentIds: readonly string[];
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly lastMessageAt?: number;
	readonly lastReadAt?: number;
	readonly inboxSeq?: number;
	readonly lastReadSeq?: number;
	readonly acknowledgedMessageIds?: readonly string[];
	readonly unreadCount?: number;
	readonly memoryFilePath?: string;
}

export interface PersistentTeamMemberDelivery {
	readonly agentId: string;
	readonly outcome: "started" | "steering" | "followed_up" | "queued" | "failed";
	readonly messageId?: string;
	readonly detail?: string;
}

export interface PersistentTeamMessage {
	readonly messageId: string;
	readonly teamId: string;
	readonly teamIncarnationId?: string;
	readonly inboxSeq?: number;
	readonly sender:
		| { readonly kind: "operator" }
		| { readonly kind: "brain" }
		| { readonly kind: "bot"; readonly agentId: string };
	readonly text: string;
	readonly timestamp: number;
	readonly targetAgentIds: readonly string[];
	readonly deliveries: readonly PersistentTeamMemberDelivery[];
	/** Host-frozen untrusted room context before this operator/brain task was published. */
	readonly roomContext?: string;
}

export interface UpsertPersistentTeamInput {
	readonly createOnly?: true;
	readonly teamId: string;
	readonly name?: string;
	readonly description?: string;
	readonly memberAgentIds: readonly string[];
	readonly lastReadAt?: number;
}

export interface TeamOperatorMessageDispatchResult {
	readonly teamId: string;
	readonly message: PersistentTeamMessage;
	readonly deliveries: readonly PersistentTeamMemberDelivery[];
}

/** Creation cannot silently turn into a membership edit, even when the other writer used a different handle. */
export function admitNewTeam(
	teams: ReadonlyMap<string, PersistentTeamRecord>,
	input: UpsertPersistentTeamInput,
	receipt?: RosterCreationReceipt,
): PersistentTeamRecord | undefined {
	const previous = receipt && findRosterCreation(teams, receipt);
	const members = normalizedMemberIds(input.memberAgentIds);
	if (!members.length || members.length !== input.memberAgentIds.length)
		throw new Error("Create a team with distinct, nonblank local bot handles.");
	if (previous) {
		if (
			previous.teamId !== input.teamId ||
			previous.name !== input.name ||
			JSON.stringify(previous.memberAgentIds) !== JSON.stringify(members)
		)
			throw new Error("The saved team has changed since creation. List the current teams before assigning work.");
		return previous;
	}
	const id = botNameKey(input.teamId);
	const name = botNameKey(input.name ?? input.teamId);
	for (const team of teams.values()) {
		const existing = [botNameKey(team.name), botNameKey(team.teamId)];
		if (existing.includes(id) || existing.includes(name))
			throw new Error(`Team ${team.teamId} already exists. List the saved teams before assigning work.`);
	}
	return undefined;
}

export function composeTeamRecord(
	input: UpsertPersistentTeamInput,
	existing: PersistentTeamRecord | undefined,
	now: string,
	newId: () => string,
	creation?: RosterCreationReceipt,
): PersistentTeamRecord {
	const teamId = normalizeBotOrTeamId(input.teamId, "teamId");
	return {
		...existing,
		teamId,
		...(creation ? { creationReceipt: Object.freeze({ ...creation }) } : {}),
		incarnationId: existing ? teamIncarnation(existing) : newId(),
		name: input.name?.trim() || existing?.name || teamId,
		description: input.description !== undefined ? input.description.trim() || undefined : existing?.description,
		memberAgentIds: normalizedMemberIds(input.memberAgentIds),
		createdAt: existing?.createdAt ?? now,
		updatedAt: now,
		lastReadAt:
			input.lastReadAt !== undefined && Number.isFinite(input.lastReadAt) ? input.lastReadAt : existing?.lastReadAt,
	};
}
