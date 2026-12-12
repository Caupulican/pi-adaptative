/** Exact owner-approved knowledge identities for one delegated task; never copied fact values. */
import { Type } from "typebox";
import {
	firstUnknownKey,
	isPlainRecord,
	isPositiveSafeInteger,
	isSha256Hex,
	SHA256_HEX,
} from "../util/value-guards.ts";
import { type KnowledgeRecord, type KnowledgeScope, knowledgeAppliesTo } from "./knowledge-record.ts";

export const MAX_KNOWLEDGE_GRANT_REFERENCES = 32;

/** Tool values still pass `parseKnowledgeGrantReferences` for uniqueness. */
export function knowledgeGrantReferencesSchema(description: string) {
	return Type.Array(
		Type.Object(
			{
				id: Type.String({ pattern: SHA256_HEX.source }),
				revision: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
			},
			{ additionalProperties: false },
		),
		{ maxItems: MAX_KNOWLEDGE_GRANT_REFERENCES, description },
	);
}

export interface KnowledgeGrantReference {
	readonly id: string;
	readonly revision: number;
}

export interface KnowledgeGrant {
	readonly references: readonly KnowledgeGrantReference[];
	/** Dispatch admission rechecks the owner scope, memory generation and selected record versions. */
	isCurrent(): boolean;
}

/** Current exact revision and original owner scope are mandatory at capture and every later projection. */
export function matchesKnowledgeGrant(
	record: KnowledgeRecord | undefined,
	reference: KnowledgeGrantReference,
	scope: KnowledgeScope,
	at: string,
): record is KnowledgeRecord {
	return (
		record !== undefined &&
		record.id === reference.id &&
		record.revision === reference.revision &&
		knowledgeAppliesTo(record.scope, scope) &&
		record.validFrom <= at &&
		(record.validUntil === undefined || at < record.validUntil)
	);
}

function invalidReference(): never {
	throw new TypeError("Knowledge grant contains an invalid or duplicate record reference.");
}

/** Plans replay individual references. Admission also requires plain records and unique IDs. */
export function parseKnowledgeGrantReference(
	input: Record<string, unknown>,
	reject: (field: string, why: string) => never = invalidReference,
): KnowledgeGrantReference {
	const extra = firstUnknownKey(input, ["id", "revision"]);
	if (extra !== undefined) reject(extra, "is unsupported");
	const id = input.id;
	if (!isSha256Hex(id)) {
		if (typeof id !== "string" || !id.length || id.length > 64) reject("id", "must be text of 1 to 64 characters");
		reject("id", "is not a knowledge id");
	}
	const revision = input.revision;
	if (!isPositiveSafeInteger(revision))
		reject("revision", `must be a whole number from 1 to ${Number.MAX_SAFE_INTEGER}`);
	return { id, revision };
}

export function parseKnowledgeGrantReferences(value: unknown): readonly KnowledgeGrantReference[] {
	if (!Array.isArray(value) || value.length > MAX_KNOWLEDGE_GRANT_REFERENCES)
		throw new TypeError("Knowledge grant must be a bounded array of exact record references.");
	const ids = new Set<string>();
	const references = value.map((entry) => {
		if (!isPlainRecord(entry)) invalidReference();
		const reference = parseKnowledgeGrantReference(entry);
		if (ids.has(reference.id)) invalidReference();
		ids.add(reference.id);
		return Object.freeze(reference);
	});
	return Object.freeze(references);
}
