import type {
	EvidenceBundle,
	EvidenceRef,
	EvidenceSourceKind,
	Finding,
	JsonObject,
	JsonValue,
} from "../../kernel/autonomy-contracts.ts";
import { createReportReader } from "../autonomy/report-reader.ts";
import { isRecordObject } from "../util/value-guards.ts";

/** Bounds every durable evidence bundle, including worker-authored evidence. */
export const MAX_EVIDENCE_QUERY_CHARS = 4_096;
export const MAX_EVIDENCE_CREATED_AT_CHARS = 128;
export const MAX_EVIDENCE_SOURCES = 64;
export const MAX_EVIDENCE_FINDINGS = 64;
export const MAX_EVIDENCE_SOURCE_ID_CHARS = 256;
export const MAX_EVIDENCE_FINDING_ID_CHARS = 256;
export const MAX_EVIDENCE_TEXT_CHARS = 8_000;
export const MAX_EVIDENCE_EXCERPT_CHARS = 8_000;
export const MAX_EVIDENCE_IDS_PER_FINDING = 64;
export const MAX_EVIDENCE_METADATA_DEPTH = 8;
export const MAX_EVIDENCE_METADATA_ENTRIES = 64;
export const MAX_EVIDENCE_METADATA_ARRAY_ITEMS = 64;
export const MAX_EVIDENCE_METADATA_KEY_CHARS = 256;
export const MAX_EVIDENCE_METADATA_STRING_CHARS = 4_096;

function invalidEvidence(message: string): never {
	throw new Error(`Invalid evidence bundle: ${message}`);
}

const { ownDataRecord, requiredBoundedString, optionalBoundedString, boundedArray, stringArray, recordArray } =
	createReportReader(invalidEvidence);

function normalizeJsonValue(value: unknown, label: string, depth: number): JsonValue {
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "string") {
		if (value.length > MAX_EVIDENCE_METADATA_STRING_CHARS) {
			invalidEvidence(`${label} exceeds ${MAX_EVIDENCE_METADATA_STRING_CHARS} characters.`);
		}
		return value;
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) invalidEvidence(`${label} must be finite.`);
		return value;
	}
	if (depth >= MAX_EVIDENCE_METADATA_DEPTH) {
		invalidEvidence(`${label} exceeds metadata depth ${MAX_EVIDENCE_METADATA_DEPTH}.`);
	}
	if (Array.isArray(value)) {
		return boundedArray(value, label, MAX_EVIDENCE_METADATA_ARRAY_ITEMS, (item, at) =>
			normalizeJsonValue(item, at, depth + 1),
		);
	}
	const record = ownDataRecord(value, label);
	const entries = Object.entries(record);
	if (entries.length > MAX_EVIDENCE_METADATA_ENTRIES) {
		invalidEvidence(`${label} exceeds ${MAX_EVIDENCE_METADATA_ENTRIES} entries.`);
	}
	return Object.fromEntries(
		entries.map(([key, nested]) => {
			if (key.length > MAX_EVIDENCE_METADATA_KEY_CHARS) {
				invalidEvidence(`${label} contains a key exceeding ${MAX_EVIDENCE_METADATA_KEY_CHARS} characters.`);
			}
			return [key, normalizeJsonValue(nested, `${label}.${key}`, depth + 1)];
		}),
	);
}

function normalizeMetadata(value: unknown, label: string): JsonObject {
	const normalized = normalizeJsonValue(value, label, 0);
	if (!isRecordObject(normalized)) {
		invalidEvidence(`${label} must be an object.`);
	}
	return normalized;
}

/**
 * Validates and copies an evidence bundle without invoking accessors or preserving unbounded
 * foreign object graphs. This is the sole boundary used for durable worker-claim evidence.
 */
export function normalizeEvidenceBundleForStorage(value: unknown): EvidenceBundle {
	const bundle = ownDataRecord(value, "bundle");
	const query = requiredBoundedString(bundle.query, "bundle.query", MAX_EVIDENCE_QUERY_CHARS);
	const createdAt = optionalBoundedString(bundle.createdAt, "bundle.createdAt", MAX_EVIDENCE_CREATED_AT_CHARS);
	const sources = recordArray<EvidenceRef>(bundle.sources, "bundle.sources", MAX_EVIDENCE_SOURCES, (source, label) => {
		const sourceKind = source.kind;
		if (
			typeof sourceKind !== "string" ||
			!["workspace", "transcript", "automata", "web", "user", "tool"].includes(sourceKind)
		) {
			invalidEvidence(`${label}.kind is invalid.`);
		}
		const kind = sourceKind as EvidenceSourceKind;
		if (typeof source.trusted !== "boolean") invalidEvidence(`${label}.trusted must be boolean.`);
		return {
			id: requiredBoundedString(source.id, `${label}.id`, MAX_EVIDENCE_SOURCE_ID_CHARS),
			kind,
			trusted: source.trusted,
			...(source.title !== undefined
				? { title: optionalBoundedString(source.title, `${label}.title`, MAX_EVIDENCE_TEXT_CHARS) }
				: {}),
			...(source.uri !== undefined
				? { uri: optionalBoundedString(source.uri, `${label}.uri`, MAX_EVIDENCE_TEXT_CHARS) }
				: {}),
			...(source.excerpt !== undefined
				? {
						excerpt: optionalBoundedString(source.excerpt, `${label}.excerpt`, MAX_EVIDENCE_EXCERPT_CHARS),
					}
				: {}),
			...(source.metadata !== undefined
				? { metadata: normalizeMetadata(source.metadata, `${label}.metadata`) }
				: {}),
		};
	});
	const findings = recordArray<Finding>(
		bundle.findings,
		"bundle.findings",
		MAX_EVIDENCE_FINDINGS,
		(finding, label) => {
			const evidenceIds = stringArray(
				finding.evidenceIds,
				`${label}.evidenceIds`,
				MAX_EVIDENCE_IDS_PER_FINDING,
				MAX_EVIDENCE_SOURCE_ID_CHARS,
			);
			if (
				finding.confidence !== undefined &&
				(typeof finding.confidence !== "number" || !Number.isFinite(finding.confidence))
			) {
				invalidEvidence(`${label}.confidence must be finite.`);
			}
			return {
				id: requiredBoundedString(finding.id, `${label}.id`, MAX_EVIDENCE_FINDING_ID_CHARS),
				summary: requiredBoundedString(finding.summary, `${label}.summary`, MAX_EVIDENCE_TEXT_CHARS),
				evidenceIds,
				...(finding.confidence !== undefined ? { confidence: finding.confidence } : {}),
			};
		},
	);
	return { query, sources, findings, ...(createdAt !== undefined ? { createdAt } : {}) };
}

export function createEvidenceBundle(args: {
	query: string;
	sources: readonly EvidenceRef[];
	findings: readonly Finding[];
	now?: string;
}): EvidenceBundle {
	return {
		query: args.query,
		sources: args.sources.map((source) => ({ ...source, metadata: structuredClone(source.metadata) })),
		findings: args.findings.map((finding) => ({ ...finding, evidenceIds: [...finding.evidenceIds] })),
		createdAt: args.now,
	};
}
