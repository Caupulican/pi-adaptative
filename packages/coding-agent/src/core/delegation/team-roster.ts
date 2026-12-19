/** Team identity and roster contents for locked creation and explicit owner edits. */
import { findRosterCreation, type RosterCreationReceipt } from "../bots/bot-creation.ts";
import { teamIncarnation } from "../bots/bot-group-room.ts";
import { botNameKey } from "../bots/bot-naming.ts";
import { normalizeBotOrTeamId, normalizedMemberIds, validTeamCoordinator } from "./persistent-bot-team-codecs.ts";

export interface PersistentTeamRecord {
	readonly creationReceipt?: RosterCreationReceipt;
	readonly teamId: string;
	readonly incarnationId?: string;
	readonly name: string;
	readonly description?: string;
	readonly memberAgentIds: readonly string[];
	readonly coordinatorAgentId?: string;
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
	readonly coordinatorAgentId?: string;
	readonly lastReadAt?: number;
}

export interface TeamOperatorMessageDispatchResult {
	readonly teamId: string;
	readonly message: PersistentTeamMessage;
	readonly deliveries: readonly PersistentTeamMemberDelivery[];
}

/** The coordinator cannot change within a team incarnation or be removed from its membership. */
export function assertTeamCoordinatorUpdate(
	record: PersistentTeamRecord,
	existing: PersistentTeamRecord | undefined,
): void {
	if (!validTeamCoordinator(record.coordinatorAgentId, record.memberAgentIds))
		throw new Error("The team coordinator must remain an exact member.");
	if (existing && record.coordinatorAgentId !== existing.coordinatorAgentId)
		throw new Error("A team's coordinator is fixed at creation.");
}

/** Creation cannot silently turn into a membership edit, even when the other writer used a different handle. */
export function admitNewTeam(
	teams: ReadonlyMap<string, PersistentTeamRecord>,
	input: PersistentTeamRecord,
	requestedMembers: number,
): PersistentTeamRecord | undefined {
	const { memberAgentIds: members, creationReceipt } = input;
	const previous = creationReceipt && findRosterCreation(teams, creationReceipt);
	if (!members.length || members.length !== requestedMembers)
		throw new Error("Create a team with distinct, nonblank local bot handles.");
	if (previous) {
		if (
			previous.teamId !== input.teamId ||
			previous.name !== input.name ||
			previous.coordinatorAgentId !== input.coordinatorAgentId ||
			JSON.stringify(previous.memberAgentIds) !== JSON.stringify(members)
		)
			throw new Error("The saved team has changed since creation. List the current teams before assigning work.");
		return previous;
	}
	const id = botNameKey(input.teamId);
	const name = botNameKey(input.name);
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
	const { coordinatorAgentId } = input;
	return {
		...existing,
		teamId,
		...(creation ? { creationReceipt: Object.freeze({ ...creation }) } : {}),
		incarnationId: existing ? teamIncarnation(existing) : newId(),
		name: input.name?.trim() || existing?.name || teamId,
		description: input.description !== undefined ? input.description.trim() || undefined : existing?.description,
		memberAgentIds: normalizedMemberIds(input.memberAgentIds),
		...(coordinatorAgentId === undefined ? {} : { coordinatorAgentId }),
		createdAt: existing?.createdAt ?? now,
		updatedAt: now,
		lastReadAt:
			input.lastReadAt !== undefined && Number.isFinite(input.lastReadAt) ? input.lastReadAt : existing?.lastReadAt,
	};
}
