/** Defines the canonical skill record identities that may be carried across provider requests. */
import { transientRecordDigest } from "../../kernel/transient-record-decision.ts";
import {
	isTransientRecordPacked,
	readTransientRecordPayload,
	TRANSIENT_RECORD_SUPERSEDING_NOTE,
} from "../../kernel/transient-records.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { isPlainRecord } from "./value-guards.ts";

export const DISCOVERED_SKILL_RECORD_KIND = "discovered_skill";
export const DISCOVERED_SKILL_RECORD_KIND_PREFIX = "discovered_skill_header:";
export const ACTIVE_SKILL_RECORD_KIND = "active_skill";
export const ACTIVE_SKILL_RECORD_KIND_PREFIX = "active_skill_context:";

export function clearedDiscoveredSkillText(slot: string): string {
	return `DISCOVERED SKILL [${slot}] cleared. Search the vault again if needed.`;
}

export function activeSkillClearedText(name: string): string {
	return `ACTIVE SKILL "${name}": no longer active. Every record of this skill above is stale; load the skill again before relying on it.`;
}

export function discoveredSkillDigest(section: string, sourceId: string, order: number): string {
	return transientRecordDigest(JSON.stringify([section, sourceId, order]));
}

export function isDiscoveredSkillRecord(message: AgentMessage): message is Extract<AgentMessage, { role: "custom" }> {
	return message.role === "custom" && message.customType.startsWith(DISCOVERED_SKILL_RECORD_KIND_PREFIX);
}

export function isActiveSkillRecord(message: AgentMessage): message is Extract<AgentMessage, { role: "custom" }> {
	return message.role === "custom" && message.customType.startsWith(ACTIVE_SKILL_RECORD_KIND_PREFIX);
}

export function isReplayableSkillRecord(message: AgentMessage): message is Extract<AgentMessage, { role: "custom" }> {
	return isDiscoveredSkillRecord(message) || isActiveSkillRecord(message);
}

function readReplayableEnvelope(message: Extract<AgentMessage, { role: "custom" }>, prefix: string) {
	if (typeof message.content !== "string") return undefined;
	const details = message.details;
	if (
		!isPlainRecord(details) ||
		details.superseding !== true ||
		typeof details.digest !== "string" ||
		isTransientRecordPacked(details) ||
		!message.content.endsWith(TRANSIENT_RECORD_SUPERSEDING_NOTE)
	)
		return undefined;
	return {
		slot: message.customType.slice(prefix.length),
		section: message.content.slice(0, -TRANSIENT_RECORD_SUPERSEDING_NOTE.length),
		digest: details.digest,
		record: readTransientRecordPayload(details),
	};
}

/** Full active record digest, null for a valid clear, or undefined when the wire cannot replay it. */
export function replayableDiscoveredSkill(message: AgentMessage): string | null | undefined {
	if (!isDiscoveredSkillRecord(message)) return undefined;
	const envelope = readReplayableEnvelope(message, DISCOVERED_SKILL_RECORD_KIND_PREFIX);
	if (!envelope) return undefined;
	const { slot, section, digest, record } = envelope;
	if (!record) {
		return section === clearedDiscoveredSkillText(slot) && digest === transientRecordDigest(section)
			? null
			: undefined;
	}
	if (record.v !== 1 || record.k !== DISCOVERED_SKILL_RECORD_KIND || !isPlainRecord(record)) return undefined;
	const { name, sourceId, order } = record;
	if (
		typeof name !== "string" ||
		typeof sourceId !== "string" ||
		typeof order !== "number" ||
		!Number.isSafeInteger(order) ||
		order <= 0 ||
		!section.startsWith(`DISCOVERED SKILL [${slot}] ${JSON.stringify(name)}\n`)
	) {
		return undefined;
	}
	return digest === discoveredSkillDigest(section, sourceId, order) ? digest : undefined;
}

/** Full active skill digest, null for a valid clear, or undefined when the wire cannot replay it. */
export function replayableActiveSkill(message: AgentMessage): string | null | undefined {
	if (!isActiveSkillRecord(message)) return undefined;
	const envelope = readReplayableEnvelope(message, ACTIVE_SKILL_RECORD_KIND_PREFIX);
	if (!envelope || envelope.slot.length === 0) return undefined;
	const { slot, section, digest, record } = envelope;
	if (!record) {
		return section === activeSkillClearedText(slot) && digest === transientRecordDigest(section) ? null : undefined;
	}
	if (record.v !== 1 || record.k !== ACTIVE_SKILL_RECORD_KIND || !isPlainRecord(record)) return undefined;
	const { name, sourceId, order } = record;
	if (typeof name !== "string" || name.length === 0) return undefined;
	if (sourceId !== undefined || order !== undefined) {
		if (typeof sourceId !== "string" || typeof order !== "number" || !Number.isSafeInteger(order) || order <= 0)
			return undefined;
		return digest === discoveredSkillDigest(section, sourceId, order) ? digest : undefined;
	}
	return digest === transientRecordDigest(section) ? digest : undefined;
}

/** Full skill record digest for either discovered or active skill records, null for a clear, or undefined. */
export function replayableSkillRecord(message: AgentMessage): string | null | undefined {
	if (isDiscoveredSkillRecord(message)) return replayableDiscoveredSkill(message);
	if (isActiveSkillRecord(message)) return replayableActiveSkill(message);
	return undefined;
}
