import { firstUnknownKey, isRecordObject } from "../../kernel/utils/value-guards.ts";
import { HOST_EVENT_RECORD_LIMITS, hostEventCapacity } from "../events/host-event-capacity.ts";
import { emptyHostEventProjection, HOST_EVENT_RECORD_FIELDS } from "../events/host-event-state.ts";
import { PLAN_LIMITS } from "../plan/plan-graph.ts";
import {
	type EvidenceContract,
	MAX_ORCHESTRATION_AGENT_BINDINGS,
	MAX_ORCHESTRATION_APPROVALS,
	MAX_ORCHESTRATION_ATTEMPTS,
	MAX_ORCHESTRATION_CHECKPOINT_SUMMARY_LENGTH,
	MAX_ORCHESTRATION_CHECKPOINTS,
	MAX_ORCHESTRATION_COLLECTION_LENGTH,
	MAX_ORCHESTRATION_EVIDENCE,
	MAX_ORCHESTRATION_IDENTIFIER_LENGTH,
	MAX_ORCHESTRATION_NOTIFICATIONS,
	MAX_ORCHESTRATION_OBJECTIVES,
	MAX_ORCHESTRATION_PROJECTION_BYTES,
	MAX_ORCHESTRATION_RETAINED_RECORD_BYTES,
	MAX_ORCHESTRATION_TASKS,
} from "./contracts.ts";
import { projectionRecordForStorage } from "./dispatch-storage.ts";
import { assertObjectiveEvidenceCapacity, objectiveEvidenceCounts } from "./objective-evidence-capacity.ts";
import {
	DurableTaskRuntimeError,
	type ObjectiveRuntimeState,
	type OrchestrationProjectionCapacity,
	type TaskRuntimeProjection,
} from "./task-runtime-state.ts";
import { measureWorkerBriefFields } from "./worker-brief-attachment.ts";

export function emptyProjection(): TaskRuntimeProjection {
	return {
		...emptyHostEventProjection(),
		lastOrdinal: 0,
		agents: {},
		objectives: {},
		tasks: {},
		attempts: {},
		checkpoints: {},
		approvals: {},
		notifications: {},
		plans: {},
	};
}

export const PROJECTION_RECORD_FIELDS = [
	...HOST_EVENT_RECORD_FIELDS,
	"agents",
	"objectives",
	"tasks",
	"attempts",
	"checkpoints",
	"approvals",
	"notifications",
	"plans",
] as const;

export const PROJECTION_FIELDS = ["lastOrdinal", "retentionArchiveIds", ...PROJECTION_RECORD_FIELDS];
export type ProjectionRecordField = (typeof PROJECTION_RECORD_FIELDS)[number];

const projectionSerializedByteCache = new WeakMap<TaskRuntimeProjection, number>();
const retainedRecordSerializedByteCache = new WeakMap<object, number>();

function serializedJsonBytes(value: unknown, label: string): number {
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(value);
	} catch (error) {
		throw new DurableTaskRuntimeError(
			`${label} is not serializable: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (serialized === undefined) throw new DurableTaskRuntimeError(`${label} is not serializable.`);
	return Buffer.byteLength(serialized, "utf8");
}

function retainedRecordSerializedBytes(field: ProjectionRecordField, value: unknown, label: string): number {
	if (!value || typeof value !== "object") {
		throw new DurableTaskRuntimeError(`${label} retained record is invalid.`);
	}
	const cached = retainedRecordSerializedByteCache.get(value);
	if (cached !== undefined) return cached;
	const { skeleton, attachmentDeltaBytes } = measureWorkerBriefFields((encode) =>
		projectionRecordForStorage(field, value, encode),
	);
	const bytes = serializedJsonBytes(skeleton, label) + attachmentDeltaBytes;
	if (bytes > MAX_ORCHESTRATION_RETAINED_RECORD_BYTES) {
		throw new DurableTaskRuntimeError(
			`${label} retained record exceeds its ${MAX_ORCHESTRATION_RETAINED_RECORD_BYTES}-byte limit.`,
		);
	}
	retainedRecordSerializedByteCache.set(value, bytes);
	return bytes;
}

function retainedRecordKeyBytes(key: string, label: string): number {
	if (!key || key.length > MAX_ORCHESTRATION_IDENTIFIER_LENGTH) {
		throw new DurableTaskRuntimeError(`${label} retained record key exceeds its identifier bound.`);
	}
	return serializedJsonBytes(key, `${label} retained record key`);
}

function emptyProjectionSerializedBytes(lastOrdinal: number): number {
	return serializedJsonBytes({ ...emptyProjection(), lastOrdinal }, "Orchestration projection");
}

/**
 * The serialized bytes the optional committed-archive list adds to a projection: its key, its value and the separating comma.
 * Zero while the list is absent, so a projection that never pruned measures exactly as it did before the list existed.
 */
export function retentionArchiveIdsSerializedBytes(
	projection: Pick<TaskRuntimeProjection, "retentionArchiveIds">,
): number {
	if (projection.retentionArchiveIds === undefined) return 0;
	return serializedJsonBytes({ retentionArchiveIds: projection.retentionArchiveIds }, "Orchestration projection") - 1;
}

function checkProjectionBytes(bytes: number): number {
	if (bytes > MAX_ORCHESTRATION_PROJECTION_BYTES)
		throw new DurableTaskRuntimeError(
			`Orchestration projection exceeds its ${MAX_ORCHESTRATION_PROJECTION_BYTES}-byte limit.`,
		);
	return bytes;
}

/** A new field includes a colon and a comma only when another entry already exists. */
function fieldOverhead(key: string, label: string, otherEntries: number): number {
	return retainedRecordKeyBytes(key, label) + 1 + Number(otherEntries > 0);
}

/** Compute once for snapshots/external projections; reducer-produced projections carry a delta cache. */
export function projectionSerializedBytes(projection: TaskRuntimeProjection): number {
	const cached = projectionSerializedByteCache.get(projection);
	if (cached !== undefined) return cached;
	exactRecord(projection, "Orchestration projection", PROJECTION_FIELDS);
	let bytes = emptyProjectionSerializedBytes(projection.lastOrdinal) + retentionArchiveIdsSerializedBytes(projection);
	for (const field of PROJECTION_RECORD_FIELDS) {
		let entryCount = 0;
		for (const [key, value] of Object.entries(projection[field])) {
			const label = `Orchestration projection.${field}.${key}`;
			bytes = checkProjectionBytes(
				bytes + fieldOverhead(key, label, entryCount++) + retainedRecordSerializedBytes(field, value, label),
			);
		}
	}
	projectionSerializedByteCache.set(projection, bytes);
	return bytes;
}

function bytesAfterSet(
	bytes: number,
	field: ProjectionRecordField,
	key: string,
	value: unknown,
	records: Readonly<Record<string, unknown>>,
	count?: number,
): number {
	const label = `Orchestration projection.${field}.${key}`;
	const size = retainedRecordSerializedBytes(field, value, label);
	const change = Object.hasOwn(records, key)
		? -retainedRecordSerializedBytes(field, records[key], label)
		: fieldOverhead(key, label, count ?? countRecordEntries(records, 1));
	return checkProjectionBytes(bytes + size + change);
}

export function assertProjectionRecordReplacementWithinLimits(
	projection: TaskRuntimeProjection,
	field: ProjectionRecordField,
	key: string,
	value: object,
): void {
	bytesAfterSet(projectionSerializedBytes(projection), field, key, value, projection[field]);
}

type ProjectionDraft = Omit<TaskRuntimeProjection, ProjectionRecordField> & {
	[K in ProjectionRecordField]: Record<string, TaskRuntimeProjection[K][string]>;
};

/** Copy just the maps. Records are replaced, so unchanged values remain shared with the frozen source. */
export class ProjectionByteTracker {
	private bytes: number;
	private readonly records = {} as Pick<TaskRuntimeProjection, ProjectionRecordField>;
	readonly state: ProjectionDraft;

	private readonly source: TaskRuntimeProjection;

	constructor(source: TaskRuntimeProjection) {
		this.source = source;
		this.bytes = projectionSerializedBytes(source);
		this.state = { ...source };
		const raw: Record<ProjectionRecordField, Record<string, unknown>> = this.records;
		const draft: typeof raw = this.state;
		for (const field of PROJECTION_RECORD_FIELDS) {
			raw[field] = { ...source[field] };
			draft[field] = this.track(field, raw[field]);
		}
	}

	private track(field: ProjectionRecordField, target: Record<string, unknown>) {
		let count = countRecordEntries(target);
		return new Proxy(target, {
			deleteProperty: (record, property) => {
				if (typeof property !== "string" || !Object.hasOwn(record, property))
					return Reflect.deleteProperty(record, property);
				const removed =
					fieldOverhead(property, field, count - 1) +
					retainedRecordSerializedBytes(field, record[property], field);
				if (!Reflect.deleteProperty(record, property)) return false;
				count--;
				this.bytes -= removed;
				return true;
			},
			set: (record, property, value) => {
				if (typeof property !== "string") {
					throw new DurableTaskRuntimeError(`Orchestration projection.${field} record key is invalid.`);
				}
				const exists = Object.hasOwn(record, property);
				const nextBytes = bytesAfterSet(this.bytes, field, property, value, record, count);
				if (!Reflect.set(record, property, value)) return false;
				this.bytes = nextBytes;
				if (!exists) count++;
				return true;
			},
		});
	}

	/** Keep event metadata changes, including committed archive ids, and publish only raw maps. */
	finish(nextOrdinal: number): TaskRuntimeProjection {
		const result = { ...this.state, ...this.records, lastOrdinal: nextOrdinal };
		const delta =
			serializedJsonBytes(nextOrdinal, "Orchestration projection ordinal") -
			serializedJsonBytes(this.source.lastOrdinal, "Orchestration projection ordinal") +
			retentionArchiveIdsSerializedBytes(result) -
			retentionArchiveIdsSerializedBytes(this.source);
		projectionSerializedByteCache.set(result, checkProjectionBytes(this.bytes + delta));
		return result;
	}
}

export function record(value: unknown, label: string): Record<string, unknown> {
	if (!isRecordObject(value)) {
		throw new DurableTaskRuntimeError(`${label} is not an object.`);
	}
	return value;
}

export function exactRecord(
	value: unknown,
	label: string,
	allowedFields: readonly string[] | ReadonlySet<string>,
): Record<string, unknown> {
	const parsed = record(value, label);
	const unsupported = firstUnknownKey(parsed, allowedFields);
	if (unsupported !== undefined) throw new DurableTaskRuntimeError(`${label}.${unsupported} is unsupported.`);
	return parsed;
}

function assertRecordWithinLimit(values: Readonly<Record<string, unknown>>, limit: number, label: string): void {
	if (countRecordEntries(values, limit + 1) > limit) {
		throw new DurableTaskRuntimeError(`Orchestration ${label} limit (${limit}) exceeded.`);
	}
}

/**
 * Refuses a new record once `limit` records are live. `explain` says in plain words why no record can be released; it is
 * read only on the refusal path.
 */
export function assertRecordHasCapacity(
	values: Readonly<Record<string, unknown>>,
	limit: number,
	label: string,
	explain?: () => string,
): void {
	if (countRecordEntries(values, limit) >= limit) {
		throw new DurableTaskRuntimeError(
			`Orchestration ${label} limit (${limit}) reached. ${explain ? explain() : ""}`.trimEnd(),
		);
	}
}

export function assertIdentifierListHasCapacity(values: readonly string[], limit: number, label: string): void {
	if (values.length >= limit) {
		throw new DurableTaskRuntimeError(`Orchestration ${label} limit (${limit}) reached.`);
	}
}

export function assertObjectiveEvidenceHasCapacity(
	objectives: Readonly<Record<string, ObjectiveRuntimeState>>,
	objective: ObjectiveRuntimeState,
	incoming: EvidenceContract,
): void {
	assertObjectiveEvidenceCapacity(objectives, { ...objective, evidence: [...objective.evidence, incoming] });
}

export function assertBoundedIdentifierList(
	value: unknown,
	limit: number,
	label: string,
): asserts value is readonly string[] {
	if (!Array.isArray(value) || value.length > limit) {
		throw new DurableTaskRuntimeError(`${label} exceeds its retained collection limit (${limit}).`);
	}
	const identities = new Set<string>();
	for (const entry of value) {
		if (
			typeof entry !== "string" ||
			entry.length === 0 ||
			entry.length > MAX_ORCHESTRATION_IDENTIFIER_LENGTH ||
			identities.has(entry)
		) {
			throw new DurableTaskRuntimeError(`${label} must contain unique bounded identifiers.`);
		}
		identities.add(entry);
	}
}

export function retainedIdentifierArray(value: unknown, limit: number, label: string): string[] {
	assertBoundedIdentifierList(value, limit, label);
	return [...value];
}

const RETAINED_CHILD_LISTS = [
	["tasks", "attemptIds", MAX_ORCHESTRATION_ATTEMPTS],
	["attempts", "checkpointIds", MAX_ORCHESTRATION_CHECKPOINTS],
] as const;

function assertRetainedProjectionNestedCollections(
	projection: Record<ProjectionRecordField, Readonly<Record<string, unknown>>>,
	label: string,
): number {
	const { objectives, checkpoints } = projection;
	let evidenceCount = 0;
	for (const objectiveId in objectives) {
		if (!Object.hasOwn(objectives, objectiveId)) continue;
		const objective = record(objectives[objectiveId], `${label}.objectives.${objectiveId}`);
		assertBoundedIdentifierList(
			objective.taskIds,
			MAX_ORCHESTRATION_TASKS,
			`${label}.objectives.${objectiveId}.taskIds`,
		);
		if (!Array.isArray(objective.evidence)) {
			throw new DurableTaskRuntimeError(`${label}.objectives.${objectiveId}.evidence must be an array.`);
		}
		evidenceCount += objectiveEvidenceCounts(objectiveId, objective.evidence).independent;
		if (evidenceCount > MAX_ORCHESTRATION_EVIDENCE)
			throw new DurableTaskRuntimeError(
				`Orchestration independent evidence limit (${MAX_ORCHESTRATION_EVIDENCE}) exceeded.`,
			);
	}
	for (const [field, childList, limit] of RETAINED_CHILD_LISTS) {
		const rows = projection[field];
		for (const id in rows) {
			if (!Object.hasOwn(rows, id)) continue;
			const path = `${label}.${field}.${id}`;
			assertBoundedIdentifierList(record(rows[id], path)[childList], limit, `${path}.${childList}`);
		}
	}
	for (const checkpointId in checkpoints) {
		if (!Object.hasOwn(checkpoints, checkpointId)) continue;
		const checkpoint = record(checkpoints[checkpointId], `${label}.checkpoints.${checkpointId}`);
		const summary = checkpoint.summary;
		if (typeof summary !== "string" || summary.length === 0) {
			throw new DurableTaskRuntimeError(`${label}.checkpoints.${checkpointId}.summary is required.`);
		}
		if (summary.length > MAX_ORCHESTRATION_CHECKPOINT_SUMMARY_LENGTH) {
			throw new DurableTaskRuntimeError(
				`${label}.checkpoints.${checkpointId}.summary exceeds its durable size bound.`,
			);
		}
		assertBoundedIdentifierList(
			checkpoint.artifactIds,
			MAX_ORCHESTRATION_COLLECTION_LENGTH,
			`${label}.checkpoints.${checkpointId}.artifactIds`,
		);
		assertBoundedIdentifierList(
			checkpoint.evidenceIds,
			MAX_ORCHESTRATION_COLLECTION_LENGTH,
			`${label}.checkpoints.${checkpointId}.evidenceIds`,
		);
	}
	return evidenceCount;
}

export function assertProjectionCollections(
	projection: Record<ProjectionRecordField, Readonly<Record<string, unknown>>>,
	label: string,
): void {
	assertRecordWithinLimit(projection.agents, MAX_ORCHESTRATION_AGENT_BINDINGS, "agent binding");
	assertRecordWithinLimit(projection.objectives, MAX_ORCHESTRATION_OBJECTIVES, "objective");
	assertRecordWithinLimit(projection.tasks, MAX_ORCHESTRATION_TASKS, "task");
	assertRecordWithinLimit(projection.attempts, MAX_ORCHESTRATION_ATTEMPTS, "attempt");
	assertRecordWithinLimit(projection.checkpoints, MAX_ORCHESTRATION_CHECKPOINTS, "checkpoint");
	assertRecordWithinLimit(projection.approvals, MAX_ORCHESTRATION_APPROVALS, "approval");
	assertRecordWithinLimit(projection.notifications, MAX_ORCHESTRATION_NOTIFICATIONS, "notification");
	assertRecordWithinLimit(projection.plans, PLAN_LIMITS.retainedPlans, "plan");
	assertRetainedProjectionNestedCollections(projection, label);
}

export function assertProjectionWithinLimits(projection: TaskRuntimeProjection): void {
	const eventCapacity = hostEventCapacity(projection);
	assertProjectionCollections(projection, "orchestration projection");
	if (projectionSerializedBytes(projection) + eventCapacity.reservedBytes > MAX_ORCHESTRATION_PROJECTION_BYTES)
		throw new DurableTaskRuntimeError("Orchestration projection lacks reserved host event settlement bytes.");
}

function countRecordEntries(values: Readonly<Record<string, unknown>>, stopAt = Infinity): number {
	let count = 0;
	for (const key in values) {
		if (Object.hasOwn(values, key) && ++count >= stopAt) break;
	}
	return count;
}

export function projectionCapacity(projection: TaskRuntimeProjection): OrchestrationProjectionCapacity {
	const evidence = assertRetainedProjectionNestedCollections(projection, "orchestration projection");
	const limits = {
		...HOST_EVENT_RECORD_LIMITS,
		agents: MAX_ORCHESTRATION_AGENT_BINDINGS,
		objectives: MAX_ORCHESTRATION_OBJECTIVES,
		tasks: MAX_ORCHESTRATION_TASKS,
		attempts: MAX_ORCHESTRATION_ATTEMPTS,
		checkpoints: MAX_ORCHESTRATION_CHECKPOINTS,
		approvals: MAX_ORCHESTRATION_APPROVALS,
		notifications: MAX_ORCHESTRATION_NOTIFICATIONS,
		evidence: MAX_ORCHESTRATION_EVIDENCE,
	};
	const counts = {} as OrchestrationProjectionCapacity["counts"];
	const headroom = {} as OrchestrationProjectionCapacity["headroom"];
	for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
		counts[key] = key === "evidence" ? evidence : countRecordEntries(projection[key]);
		headroom[key] = limits[key] - counts[key];
	}
	return { counts, limits, headroom };
}

export function requestedProjectionSlots(value: number | undefined, label: string): number {
	const slots = value ?? 0;
	if (!Number.isSafeInteger(slots) || slots < 0) {
		throw new DurableTaskRuntimeError(`${label} projection slots must be a non-negative safe integer.`);
	}
	return slots;
}
