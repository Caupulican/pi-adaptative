/**
 * The bot record, the team record and the group message as the store persists them, decoded from what this build and older
 * builds wrote: a stored value that cannot be trusted is rejected here, not repaired. The identifier pattern the three
 * records share lives here too, because a stored identifier is read here first. The store holds the live state, the file
 * and every mutation; this module only reads a value out of the file.
 */
import { isRecordObject, isSha256Hex } from "../util/value-guards.ts";
import type { RosterCreationReceipt } from "./bot-creation.ts";
import { MAX_GROUP_ROOM_CONTEXT_BYTES } from "./bot-group-room.ts";
import type {
	PersistentBotRecord,
	PersistentTeamMemberDelivery,
	PersistentTeamMessage,
	PersistentTeamRecord,
} from "./persistent-bot-team-store.ts";

/** The identifier domain bots, teams and their stored records share. */
export const BOT_OR_TEAM_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** An optional coordinator must be an exact member handle, including its canonical spelling. */
export function validTeamCoordinator(value: unknown, members: readonly string[]): boolean {
	return (
		value === undefined || (typeof value === "string" && BOT_OR_TEAM_ID_REGEX.test(value) && members.includes(value))
	);
}

/** A group's member ids as saved: each trimmed and normalized, blanks dropped, each id once. */
export function normalizedMemberIds(ids: readonly string[]): string[] {
	const trimmed = ids.map((id) => id.trim()).filter((id) => id.length > 0);
	return Array.from(new Set(trimmed.map((id) => normalizeBotOrTeamId(id, "memberAgentId"))));
}

export function normalizeBotOrTeamId(raw: string, label = "identifier"): string {
	const trimmed = raw.trim();
	if (!BOT_OR_TEAM_ID_REGEX.test(trimmed)) {
		throw new Error(
			`Invalid ${label}: "${raw}". Identifiers must start with an alphanumeric character, contain only letters, numbers, underscores, dots, or hyphens, and be 1 to 128 characters long.`,
		);
	}
	return trimmed;
}

/** Maximum per-bot outcome keys retained on disk to deduplicate replays across restarts. */
export const MAX_RECENT_OUTCOME_KEYS = 32;

/** What a member's delivery did: started a runtime, steered it, ran a follow-up turn, waited for room, or failed. */
const DELIVERY_OUTCOMES: ReadonlySet<string> = new Set(["started", "steering", "followed_up", "queued", "failed"]);

function isDeliveryOutcome(value: unknown): value is PersistentTeamMemberDelivery["outcome"] {
	return typeof value === "string" && DELIVERY_OUTCOMES.has(value);
}

/** Malformed receipts must not become an opportunity to repeat a completed creation. */
export function parseCreationReceipt(value: unknown): RosterCreationReceipt | undefined {
	if (value === undefined) return undefined;
	if (
		!isRecordObject(value) ||
		Object.keys(value).length !== 2 ||
		!isSha256Hex(value.key) ||
		!isSha256Hex(value.intent)
	)
		throw new Error("Roster creation receipt is invalid. Refusing to lose replay evidence.");
	return Object.freeze({ key: value.key, intent: value.intent });
}

export function parseBotRecord(value: unknown): PersistentBotRecord | undefined {
	if (!isRecordObject(value)) {
		return undefined;
	}
	const {
		agentId,
		displayName,
		description,
		provider,
		modelId,
		thinkingLevel,
		soul: storedSoul,
		instructions: legacyInstructions,
		profileId,
		canWrite,
		leader,
		createdBy,
		creationReceipt,
		remote,
		createdAt,
		updatedAt,
		retired,
		lastTranscriptRef,
		lastSummary,
		lastMessageAt,
		lastOutcomeAt,
		recentOutcomeKeys,
		lastReplyId,
		lastReadAt,
		lastReadReplyId,
		lastReadNoticeId,
		lastNotice,
	} = value;
	// Records written before the soul concept stored the same text under `instructions`; the next save writes `soul`.
	const soul = storedSoul ?? legacyInstructions;
	const receipt = parseCreationReceipt(creationReceipt);
	if (
		typeof agentId !== "string" ||
		!BOT_OR_TEAM_ID_REGEX.test(agentId) ||
		typeof displayName !== "string" ||
		typeof provider !== "string" ||
		typeof modelId !== "string" ||
		typeof createdAt !== "string" ||
		typeof updatedAt !== "string"
	) {
		return undefined;
	}

	const parsedRecentOutcomeKeys = Array.isArray(recentOutcomeKeys)
		? Array.from(
				new Set(
					recentOutcomeKeys
						.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
						.map((item) => item.trim()),
				),
			).slice(-MAX_RECENT_OUTCOME_KEYS)
		: [];

	return {
		agentId,
		displayName,
		description: typeof description === "string" ? description : undefined,
		provider,
		modelId,
		thinkingLevel: typeof thinkingLevel === "string" ? thinkingLevel : undefined,
		soul: typeof soul === "string" ? soul : undefined,
		profileId: typeof profileId === "string" ? profileId : undefined,
		canWrite: typeof canWrite === "boolean" ? canWrite : undefined,
		leader: typeof leader === "boolean" ? leader : undefined,
		createdBy: typeof createdBy === "string" && createdBy.length > 0 ? createdBy : undefined,
		...(receipt ? { creationReceipt: receipt } : {}),
		remote: remote === true ? true : undefined,
		createdAt,
		updatedAt,
		retired: typeof retired === "boolean" ? retired : undefined,
		lastTranscriptRef: typeof lastTranscriptRef === "string" ? lastTranscriptRef : undefined,
		lastSummary: typeof lastSummary === "string" ? lastSummary : undefined,
		lastMessageAt: typeof lastMessageAt === "number" && Number.isFinite(lastMessageAt) ? lastMessageAt : undefined,
		lastOutcomeAt: typeof lastOutcomeAt === "number" && Number.isFinite(lastOutcomeAt) ? lastOutcomeAt : undefined,
		recentOutcomeKeys: parsedRecentOutcomeKeys.length > 0 ? parsedRecentOutcomeKeys : undefined,
		lastReplyId: typeof lastReplyId === "string" && lastReplyId.length > 0 ? lastReplyId : undefined,
		lastReadAt: typeof lastReadAt === "number" && Number.isFinite(lastReadAt) ? lastReadAt : undefined,
		lastReadReplyId: typeof lastReadReplyId === "string" && lastReadReplyId.length > 0 ? lastReadReplyId : undefined,
		lastReadNoticeId:
			typeof lastReadNoticeId === "string" && lastReadNoticeId.length > 0 ? lastReadNoticeId : undefined,
		lastNotice:
			isRecordObject(lastNotice) &&
			typeof lastNotice.at === "number" &&
			Number.isFinite(lastNotice.at) &&
			typeof lastNotice.text === "string"
				? {
						...(typeof lastNotice.id === "string" && lastNotice.id.length > 0 ? { id: lastNotice.id } : {}),
						at: lastNotice.at,
						text: lastNotice.text,
					}
				: undefined,
	};
}

export function parseTeamRecord(value: unknown): PersistentTeamRecord | undefined {
	if (!isRecordObject(value)) {
		return undefined;
	}
	const {
		teamId,
		incarnationId,
		name,
		description,
		memberAgentIds,
		coordinatorAgentId,
		createdAt,
		updatedAt,
		lastMessageAt,
		lastReadAt,
		inboxSeq,
		lastReadSeq,
		acknowledgedMessageIds,
		memoryFilePath,
	} = value;

	if (
		typeof teamId !== "string" ||
		!BOT_OR_TEAM_ID_REGEX.test(teamId) ||
		typeof createdAt !== "string" ||
		typeof updatedAt !== "string" ||
		(incarnationId !== undefined &&
			(typeof incarnationId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(incarnationId))) ||
		!Array.isArray(memberAgentIds)
	) {
		return undefined;
	}

	const receipt = parseCreationReceipt(value.creationReceipt);
	const validMembers: string[] = [];
	for (const id of memberAgentIds) {
		if (typeof id === "string" && BOT_OR_TEAM_ID_REGEX.test(id)) {
			validMembers.push(id);
		}
	}
	if (!validTeamCoordinator(coordinatorAgentId, validMembers)) return undefined;

	return {
		teamId,
		...(receipt ? { creationReceipt: receipt } : {}),
		...(typeof incarnationId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(incarnationId) ? { incarnationId } : {}),
		name: typeof name === "string" ? name : teamId,
		description: typeof description === "string" ? description : undefined,
		memberAgentIds: validMembers,
		...(typeof coordinatorAgentId === "string" ? { coordinatorAgentId } : {}),
		createdAt,
		updatedAt,
		lastMessageAt: typeof lastMessageAt === "number" && Number.isFinite(lastMessageAt) ? lastMessageAt : undefined,
		lastReadAt: typeof lastReadAt === "number" && Number.isFinite(lastReadAt) ? lastReadAt : undefined,
		inboxSeq: typeof inboxSeq === "number" && Number.isInteger(inboxSeq) && inboxSeq >= 0 ? inboxSeq : undefined,
		lastReadSeq:
			typeof lastReadSeq === "number" && Number.isInteger(lastReadSeq) && lastReadSeq >= 0 ? lastReadSeq : undefined,
		acknowledgedMessageIds: Array.isArray(acknowledgedMessageIds)
			? acknowledgedMessageIds.filter((id): id is string => typeof id === "string" && id.length > 0)
			: undefined,
		memoryFilePath: typeof memoryFilePath === "string" ? memoryFilePath : undefined,
	};
}

/** Decode the roster before replacing live state. Reject records that could turn a directed job into a broadcast. */
export function parseTeamRoster(values: readonly unknown[], version: number): PersistentTeamRecord[] {
	const teams: PersistentTeamRecord[] = [];
	const ids = new Set<string>();
	for (const value of values) {
		const carriesCoordinator = isRecordObject(value) && Object.hasOwn(value, "coordinatorAgentId");
		const team = parseTeamRecord(value);
		if ((carriesCoordinator && version < 13) || ((carriesCoordinator || version >= 13) && !team))
			throw new Error("Team coordinator or roster is invalid for this store format.");
		if (!team) continue;
		if (version >= 13 && ids.has(team.teamId)) throw new Error("Team store contains duplicate identities.");
		ids.add(team.teamId);
		teams.push(team);
	}
	return teams;
}

export function parseTeamMessage(value: unknown): PersistentTeamMessage | undefined {
	if (!isRecordObject(value)) {
		return undefined;
	}
	const {
		messageId,
		teamId,
		teamIncarnationId,
		sender,
		text,
		timestamp,
		inboxSeq,
		targetAgentIds,
		deliveries,
		roomContext,
	} = value;
	if (
		roomContext !== undefined &&
		(typeof roomContext !== "string" ||
			roomContext.length > MAX_GROUP_ROOM_CONTEXT_BYTES ||
			Buffer.byteLength(roomContext, "utf8") > MAX_GROUP_ROOM_CONTEXT_BYTES ||
			Buffer.from(roomContext, "utf8").toString("utf8") !== roomContext)
	)
		throw new Error("Stored group room context is invalid; refusing to discard replay evidence.");

	if (
		typeof messageId !== "string" ||
		typeof teamId !== "string" ||
		!BOT_OR_TEAM_ID_REGEX.test(teamId) ||
		typeof text !== "string" ||
		typeof timestamp !== "number" ||
		!Number.isFinite(timestamp) ||
		!isRecordObject(sender) ||
		!Array.isArray(targetAgentIds) ||
		!Array.isArray(deliveries)
	) {
		return undefined;
	}

	let parsedSender: PersistentTeamMessage["sender"] | undefined;
	if (sender.kind === "operator") {
		parsedSender = { kind: "operator" };
	} else if (sender.kind === "brain") {
		parsedSender = { kind: "brain" };
	} else if (sender.kind === "bot" && typeof sender.agentId === "string") {
		parsedSender = { kind: "bot", agentId: sender.agentId };
	}
	if (!parsedSender) {
		return undefined;
	}

	const validTargets: string[] = [];
	for (const t of targetAgentIds) {
		if (typeof t === "string") {
			validTargets.push(t);
		}
	}

	const validDeliveries: PersistentTeamMemberDelivery[] = [];
	for (const d of deliveries) {
		if (isRecordObject(d) && typeof d.agentId === "string" && isDeliveryOutcome(d.outcome)) {
			validDeliveries.push({
				agentId: d.agentId,
				outcome: d.outcome,
				messageId: typeof d.messageId === "string" ? d.messageId : undefined,
				detail: typeof d.detail === "string" ? d.detail : undefined,
			});
		}
	}

	return {
		messageId,
		teamId,
		...(typeof teamIncarnationId === "string" ? { teamIncarnationId } : {}),
		...(typeof inboxSeq === "number" && Number.isInteger(inboxSeq) && inboxSeq >= 0 ? { inboxSeq } : {}),
		sender: parsedSender,
		text,
		timestamp,
		targetAgentIds: validTargets,
		deliveries: validDeliveries,
		...(roomContext !== undefined ? { roomContext } : {}),
	};
}
