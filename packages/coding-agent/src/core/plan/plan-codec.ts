/**
 * The one decoder of durable plan facts, shared by the orchestration reducer (`plan.*` event payloads) and the
 * projection snapshot codec (the `plans` map). A plan record of version 1 is validated field by field; a record from a
 * newer build decodes to its identity only and is marked unsupported, so an older reader replays the journal without
 * refusing it and never executes a shape it does not know. That identity is what an older build's snapshot keeps of the
 * record when it compacts the session: read back here at a version this build decodes, it is a plan lost to that
 * compaction (`isPlanLostToOlderBuild`), kept by identity like the newer one, never run.
 */

import { parseTaskBrief } from "../../kernel/comms-records.ts";
import { FANOUT_GROUP_ID_PATTERN, isFanoutMemberId } from "../delegation/worker-fanout-header.ts";
import {
	MAX_HOST_EVENT_SUBSCRIPTIONS_PER_TASK,
	parseHostEventSubscriptionInput,
} from "../events/host-event-contract.ts";
import { MAX_KNOWLEDGE_GRANT_REFERENCES, parseKnowledgeGrantReference } from "../memory/knowledge-grant.ts";
import {
	MAX_ORCHESTRATION_COLLECTION_LENGTH,
	MAX_ORCHESTRATION_IDENTIFIER_LENGTH,
	MAX_ORCHESTRATION_MODEL_ID_LENGTH,
	MAX_ORCHESTRATION_MODEL_PROVIDER_LENGTH,
	MAX_WORKER_AUTHORITY_PATH_LENGTH,
	ORCHESTRATION_THINKING_LEVELS,
	type OrchestrationEvent,
} from "../orchestration/contracts.ts";
import { exactRecord, record } from "../orchestration/task-runtime-projection.ts";
import { DurableTaskRuntimeError } from "../orchestration/task-runtime-state.ts";
import { storedOutcomeFromValue } from "../orchestration/worker-outcome-codec.ts";
import { workerReceiptOriginFromValue } from "../orchestration/worker-receipt-origin.ts";
import type { Placement, PlacementPin } from "../placement/placement-types.ts";
import { PROOF_STAKES_LEVELS, type ProofStakesLevel } from "../proof/stakes-levels.ts";
import { isPositiveSafeInteger, isRecordObject, isSha256Hex } from "../util/value-guards.ts";
import {
	isPlanFromNewerBuild,
	PLAN_CLOSE_STATUSES,
	PLAN_DECODABLE_VERSIONS,
	PLAN_HOLD_REASONS,
	PLAN_LIMITS,
	PLAN_NODE_KINDS,
	PLAN_RECORD_VERSION,
	PLAN_STATUSES,
	type PlanClosure,
	type PlanFanout,
	type PlanFromNewerBuild,
	type PlanJoinSettlement,
	type PlanJoinSpec,
	type PlanJudgmentRef,
	type PlanNodeAuthority,
	type PlanNodeHold,
	type PlanNodeRelease,
	type PlanNodeRuntime,
	type PlanNodeSettlement,
	type PlanNodeSpec,
	type PlanRecord,
	type PlanRetiredTask,
	type PlanRuntimeState,
	type PlanSubgraphOf,
	type PlanVersionOrigin,
	type StoredPlanRecord,
} from "./plan-graph.ts";

const PLAN_ID_PATTERN = /^pl-[0-9a-f]{8}$/;

const fail = (label: string, why: string): never => {
	throw new DurableTaskRuntimeError(`${label} ${why}.`);
};

function text(value: unknown, maxChars: number, label: string): string {
	if (typeof value === "string" && value.length > 0 && value.length <= maxChars) return value;
	return fail(label, `must be text of 1 to ${maxChars} characters`);
}

function optionalText(value: unknown, maxChars: number, label: string): string | undefined {
	return value === undefined ? undefined : text(value, maxChars, label);
}

function id(value: unknown, label: string): string {
	return text(value, MAX_ORCHESTRATION_IDENTIFIER_LENGTH, label);
}

/** A recorded stakes level; absent in a record written before stakes were kept. */
function optionalStakes(value: unknown, label: string): ProofStakesLevel | undefined {
	return value === undefined ? undefined : oneOf(value, PROOF_STAKES_LEVELS, label);
}

function nodeId(value: unknown, label: string): string {
	const decoded = text(value, PLAN_LIMITS.idChars, label);
	return isFanoutMemberId(decoded) ? decoded : fail(label, "is not a step id");
}

function positive(value: unknown, label: string, max = Number.MAX_SAFE_INTEGER): number {
	if (isPositiveSafeInteger(value) && value <= max) return value;
	return fail(label, `must be a whole number from 1 to ${max}`);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
	const match = allowed.find((entry) => entry === value);
	return match ?? fail(label, `must be one of ${allowed.join(", ")}`);
}

function entries<T>(value: unknown, max: number, label: string, decode: (entry: unknown, at: string) => T): T[] {
	if (!Array.isArray(value)) return fail(label, "must be a list");
	if (value.length > max) return fail(label, `holds more than ${max} entries`);
	return value.map((entry, index) => decode(entry, `${label}[${index}]`));
}

function parseField<T>(parse: (value: unknown) => T, value: unknown, label: string): T {
	try {
		return parse(value);
	} catch (error) {
		return fail(label, error instanceof Error ? error.message : "is invalid");
	}
}

export function placementFromValue(value: unknown, label: string): Placement {
	const input = record(value, label);
	switch (input.kind) {
		case "local_worker":
			exactRecord(input, label, ["kind"]);
			return { kind: "local_worker" };
		case "bot":
			exactRecord(input, label, ["kind", "botId"]);
			return { kind: "bot", botId: id(input.botId, `${label}.botId`) };
		case "leader": {
			exactRecord(input, label, ["kind", "botId", "machineId"]);
			const botId = input.botId === undefined ? undefined : id(input.botId, `${label}.botId`);
			const machineId = input.machineId === undefined ? undefined : id(input.machineId, `${label}.machineId`);
			return { kind: "leader", ...(botId ? { botId } : {}), ...(machineId ? { machineId } : {}) };
		}
		case "remote_machine":
			exactRecord(input, label, ["kind", "machineId"]);
			return { kind: "remote_machine", machineId: id(input.machineId, `${label}.machineId`) };
		default:
			return fail(`${label}.kind`, "is not a placement");
	}
}

function pinFromValue(value: unknown, label: string): PlacementPin {
	const input = exactRecord(value, label, ["target", "mode"]);
	const mode = oneOf(input.mode, ["must", "prefer"] as const, `${label}.mode`);
	if (input.target === "here") return { target: "here", mode };
	const target = record(input.target, `${label}.target`);
	if (typeof target.machineId === "string") {
		exactRecord(target, `${label}.target`, ["machineId"]);
		return { target: { machineId: text(target.machineId, PLAN_LIMITS.pinChars, `${label}.target.machineId`) }, mode };
	}
	exactRecord(target, `${label}.target`, ["botId"]);
	return { target: { botId: text(target.botId, PLAN_LIMITS.pinChars, `${label}.target.botId`) }, mode };
}

/** A boolean field; anything else is refused by name. */
function flag(value: unknown, label: string): boolean {
	return typeof value === "boolean" ? value : fail(label, "must be true or false");
}

/** A sha256 hex digest, as the fan-out member texts are named. */
function digest(value: unknown, label: string): string {
	const decoded = text(value, 64, label);
	return isSha256Hex(decoded) ? decoded : fail(label, "is not a sha256 digest");
}

/** A record of version 1 carries the first field list; version 2 adds the optional fields below. */
const JOIN_FIELDS = ["members", "criterion", "quorum"] as const;
const JOIN_FIELDS_V2 = [...JOIN_FIELDS, "criteria"] as const;

function joinFromValue(value: unknown, label: string, version: number): PlanJoinSpec {
	const input = exactRecord(value, label, version === 1 ? JOIN_FIELDS : JOIN_FIELDS_V2);
	const criterion = optionalText(input.criterion, PLAN_LIMITS.criterionChars, `${label}.criterion`);
	const criteria =
		input.criteria === undefined
			? undefined
			: entries(input.criteria, PLAN_LIMITS.criteria, `${label}.criteria`, (entry, at) =>
					text(entry, PLAN_LIMITS.criterionChars, at),
				);
	return {
		members: entries(input.members, PLAN_LIMITS.joinMembersMax, `${label}.members`, nodeId),
		...(criterion !== undefined ? { criterion } : {}),
		...(input.quorum !== undefined
			? { quorum: positive(input.quorum, `${label}.quorum`, PLAN_LIMITS.joinMembersMax) }
			: {}),
		...(criteria !== undefined ? { criteria } : {}),
	};
}

function modelFromValue(value: unknown, label: string): { readonly provider: string; readonly modelId: string } {
	const input = exactRecord(value, label, ["provider", "modelId"]);
	return {
		provider: text(input.provider, MAX_ORCHESTRATION_MODEL_PROVIDER_LENGTH, `${label}.provider`),
		modelId: text(input.modelId, MAX_ORCHESTRATION_MODEL_ID_LENGTH, `${label}.modelId`),
	};
}

const AUTHORITY_FIELDS = [
	"model",
	"thinkingLevel",
	"toolNames",
	"readOnly",
	"path",
	"writePaths",
	"profileId",
	"knowledge",
	"subscriptions",
	"forkTurns",
	"independentOf",
] as const;

/** A fan-out member's authority, bounded as the `delegate` start schema bounds the same fields. */
function authorityFromValue(value: unknown, label: string): PlanNodeAuthority {
	const input = exactRecord(value, label, AUTHORITY_FIELDS);
	return {
		...(input.model !== undefined ? { model: modelFromValue(input.model, `${label}.model`) } : {}),
		...(input.thinkingLevel !== undefined
			? { thinkingLevel: oneOf(input.thinkingLevel, ORCHESTRATION_THINKING_LEVELS, `${label}.thinkingLevel`) }
			: {}),
		...(input.toolNames !== undefined
			? {
					toolNames: entries(
						input.toolNames,
						MAX_ORCHESTRATION_COLLECTION_LENGTH,
						`${label}.toolNames`,
						(entry, at) => id(entry, at),
					),
				}
			: {}),
		...(input.readOnly !== undefined ? { readOnly: flag(input.readOnly, `${label}.readOnly`) } : {}),
		...(input.path !== undefined
			? { path: text(input.path, MAX_WORKER_AUTHORITY_PATH_LENGTH, `${label}.path`) }
			: {}),
		...(input.writePaths !== undefined
			? {
					writePaths: entries(input.writePaths, 16, `${label}.writePaths`, (entry, at) =>
						text(entry, MAX_WORKER_AUTHORITY_PATH_LENGTH, at),
					),
				}
			: {}),
		...(input.profileId !== undefined ? { profileId: id(input.profileId, `${label}.profileId`) } : {}),
		...(input.knowledge !== undefined
			? {
					knowledge: entries(input.knowledge, MAX_KNOWLEDGE_GRANT_REFERENCES, `${label}.knowledge`, (entry, at) =>
						parseKnowledgeGrantReference(record(entry, at), (field, why) => fail(`${at}.${field}`, why)),
					),
				}
			: {}),
		...(input.subscriptions !== undefined
			? {
					subscriptions: entries(
						input.subscriptions,
						MAX_HOST_EVENT_SUBSCRIPTIONS_PER_TASK,
						`${label}.subscriptions`,
						(entry, at) => parseField(parseHostEventSubscriptionInput, entry, at),
					),
				}
			: {}),
		...(input.forkTurns !== undefined ? { forkTurns: text(input.forkTurns, 16, `${label}.forkTurns`) } : {}),
		...(input.independentOf !== undefined
			? {
					independentOf: entries(
						input.independentOf,
						MAX_ORCHESTRATION_COLLECTION_LENGTH,
						`${label}.independentOf`,
						id,
					),
				}
			: {}),
	};
}

const NODE_FIELDS = [
	"id",
	"kind",
	"intent",
	"brief",
	"inputs",
	"after",
	"writeScope",
	"requirementIds",
	"pin",
	"effort",
	"join",
	"since",
] as const;
const NODE_FIELDS_V2 = [...NODE_FIELDS, "doubts", "authority", "textDigest"] as const;

function nodeFromValue(value: unknown, label: string, version: number): PlanNodeSpec {
	const input = exactRecord(value, label, version === 1 ? NODE_FIELDS : NODE_FIELDS_V2);
	return {
		id: nodeId(input.id, `${label}.id`),
		kind: oneOf(input.kind, PLAN_NODE_KINDS, `${label}.kind`),
		intent: text(input.intent, version < 4 ? 2_000 : PLAN_LIMITS.intentChars, `${label}.intent`),
		...(input.brief !== undefined ? { brief: parseField(parseTaskBrief, input.brief, `${label}.brief`) } : {}),
		inputs: entries(input.inputs, PLAN_LIMITS.edgeEntries, `${label}.inputs`, nodeId),
		after: entries(input.after, PLAN_LIMITS.edgeEntries, `${label}.after`, nodeId),
		writeScope: entries(input.writeScope, PLAN_LIMITS.writeScopeEntries, `${label}.writeScope`, (entry, at) =>
			text(entry, 4096, at),
		),
		requirementIds: entries(input.requirementIds, PLAN_LIMITS.requirementEntries, `${label}.requirementIds`, id),
		...(input.pin !== undefined ? { pin: pinFromValue(input.pin, `${label}.pin`) } : {}),
		effort: oneOf(input.effort, ["normal", "deep"] as const, `${label}.effort`),
		...(input.join !== undefined ? { join: joinFromValue(input.join, `${label}.join`, version) } : {}),
		since: positive(input.since, `${label}.since`, PLAN_LIMITS.versions),
		...(input.doubts !== undefined
			? {
					doubts: entries(input.doubts, PLAN_LIMITS.nodeDoubts, `${label}.doubts`, (entry, at) =>
						text(entry, PLAN_LIMITS.doubtChars, at),
					),
				}
			: {}),
		...(input.authority !== undefined
			? { authority: authorityFromValue(input.authority, `${label}.authority`) }
			: {}),
		...(input.textDigest !== undefined ? { textDigest: digest(input.textDigest, `${label}.textDigest`) } : {}),
	};
}

function judgmentFromValue(value: unknown, label: string): PlanJudgmentRef {
	const input = exactRecord(value, label, ["program", "questionId", "ledgerRef"]);
	return {
		program: id(input.program, `${label}.program`),
		questionId: id(input.questionId, `${label}.questionId`),
		ledgerRef: id(input.ledgerRef, `${label}.ledgerRef`),
	};
}

function subgraphFromValue(value: unknown, label: string): PlanSubgraphOf {
	const input = exactRecord(value, label, ["parentPlanId", "parentNodeId", "delegationObjectiveId"]);
	return {
		parentPlanId: id(input.parentPlanId, `${label}.parentPlanId`),
		parentNodeId: nodeId(input.parentNodeId, `${label}.parentNodeId`),
		delegationObjectiveId: id(input.delegationObjectiveId, `${label}.delegationObjectiveId`),
	};
}

const RECORD_FIELDS = [
	"v",
	"planId",
	"version",
	"objectiveId",
	"goalId",
	"subgraphOf",
	"title",
	"nodes",
	"rootOwned",
	"final",
	"status",
	"unjudged",
	"judgments",
	"createdAt",
	"revisedAt",
] as const;
const RECORD_FIELDS_V2 = [...RECORD_FIELDS, "fanout"] as const;
const RECORD_FIELDS_V3 = [...RECORD_FIELDS_V2, "origins"] as const;
/** The fields of the identity an older build keeps of a record it does not decode (`planIdentity`). */
const LOST_PLAN_FIELDS = ["v", "planId", "version", "unsupported"] as const;

function versionOriginFromValue(value: unknown, label: string): PlanVersionOrigin {
	const input = exactRecord(value, label, ["version", "origin"]);
	let origin: PlanVersionOrigin["origin"];
	try {
		origin = workerReceiptOriginFromValue(input.origin);
	} catch {
		return fail(`${label}.origin`, "is not a receipt origin");
	}
	return { version: positive(input.version, `${label}.version`, PLAN_LIMITS.versions), origin };
}

function fanoutFromValue(value: unknown, label: string): PlanFanout {
	const input = exactRecord(value, label, ["groupId", "kind", "toolCallId"]);
	const groupId = text(input.groupId, 11, `${label}.groupId`);
	if (!FANOUT_GROUP_ID_PATTERN.test(groupId)) fail(`${label}.groupId`, "is not a fan-out group id");
	return {
		groupId,
		kind: oneOf(input.kind, ["slices", "race"] as const, `${label}.kind`),
		toolCallId: id(input.toolCallId, `${label}.toolCallId`),
	};
}

/** The identity of a record this build keeps but does not decode, as an older build writes it back when it compacts. */
function planIdentity(input: Record<string, unknown>, version: number): PlanFromNewerBuild {
	const planId = typeof input.planId === "string" && PLAN_ID_PATTERN.test(input.planId) ? input.planId : "pl-unknown";
	const planVersion = isPositiveSafeInteger(input.version) ? input.version : 0;
	return { v: version, planId, version: planVersion, unsupported: true };
}

/**
 * Decodes a stored plan record; see the module comment for the newer-build rule. A version this build decodes is read
 * against that version's field list, and the decoded record always carries the version this build writes.
 */
export function planRecordFromValue(value: unknown, label: string): StoredPlanRecord {
	const input = record(value, label);
	const v = input.v;
	if (!isPositiveSafeInteger(v)) return fail(`${label}.v`, "is invalid");
	if (!(PLAN_DECODABLE_VERSIONS as readonly number[]).includes(v)) return planIdentity(input, v);
	// The identity an older build wrote over a record of this version when it compacted the session: the plan is lost.
	if (input.unsupported === true) return planIdentity(exactRecord(input, label, LOST_PLAN_FIELDS), v);
	exactRecord(input, label, v === 1 ? RECORD_FIELDS : v === 2 ? RECORD_FIELDS_V2 : RECORD_FIELDS_V3);
	const planId = text(input.planId, 11, `${label}.planId`);
	if (!PLAN_ID_PATTERN.test(planId)) fail(`${label}.planId`, "is not a plan id");
	if (typeof input.unjudged !== "boolean") fail(`${label}.unjudged`, "must be true or false");
	const goalId = input.goalId === undefined ? undefined : id(input.goalId, `${label}.goalId`);
	const decoded: PlanRecord = {
		v: PLAN_RECORD_VERSION,
		planId,
		version: positive(input.version, `${label}.version`, PLAN_LIMITS.versions),
		objectiveId: id(input.objectiveId, `${label}.objectiveId`),
		...(goalId !== undefined ? { goalId } : {}),
		...(input.subgraphOf !== undefined
			? { subgraphOf: subgraphFromValue(input.subgraphOf, `${label}.subgraphOf`) }
			: {}),
		title: text(input.title, PLAN_LIMITS.titleChars, `${label}.title`),
		nodes: entries(input.nodes, PLAN_LIMITS.nodes, `${label}.nodes`, (entry, at) => nodeFromValue(entry, at, v)),
		rootOwned: entries(input.rootOwned, PLAN_LIMITS.requirementEntries * PLAN_LIMITS.nodes, `${label}.rootOwned`, id),
		final: nodeId(input.final, `${label}.final`),
		status: oneOf(input.status, PLAN_STATUSES, `${label}.status`),
		unjudged: input.unjudged === true,
		judgments: entries(input.judgments, PLAN_LIMITS.judgments, `${label}.judgments`, judgmentFromValue),
		createdAt: id(input.createdAt, `${label}.createdAt`),
		revisedAt: id(input.revisedAt, `${label}.revisedAt`),
		...(input.fanout !== undefined ? { fanout: fanoutFromValue(input.fanout, `${label}.fanout`) } : {}),
		...(input.origins !== undefined
			? { origins: entries(input.origins, PLAN_LIMITS.nodes, `${label}.origins`, versionOriginFromValue) }
			: {}),
	};
	const originVersions = (decoded.origins ?? []).map((entry) => entry.version);
	if (new Set(originVersions).size !== originVersions.length) fail(`${label}.origins`, "name a version twice");
	if (originVersions.some((version) => !decoded.nodes.some((node) => node.since === version)))
		fail(`${label}.origins`, "name a version no step names");
	if (decoded.nodes.some((node) => node.since > decoded.version)) fail(`${label}.nodes`, "name a later version");
	if (!decoded.nodes.some((node) => node.id === decoded.final)) fail(`${label}.final`, "names no step of the plan");
	return decoded;
}

/** Event routing is outside the stored node fact. Timestamps and the join sequence belong to the reducer. */
interface PlanStep {
	readonly planId: string;
	readonly nodeId: string;
}

export type PlanNodeReleasedPayload = PlanStep & Omit<PlanNodeRelease, "releasedAt">;
export type PlanNodeSettledPayload = PlanStep & Omit<PlanNodeSettlement, "settledAt">;
export type PlanNodeHeldPayload = PlanStep & Omit<PlanNodeHold, "heldAt">;
export type PlanJoinSettledPayload = PlanStep & Omit<PlanJoinSettlement, "settledAt" | "n">;
export type PlanClosedPayload = { readonly planId: string } & Omit<PlanClosure, "closedAt">;

export function planStepFromValue({ payload, type, occurredAt }: OrchestrationEvent) {
	const { planId, nodeId: step, ...fields } = record(payload, type);
	return {
		planId: id(planId, `${type}.planId`),
		nodeId: nodeId(step, `${type}.nodeId`),
		fields,
		at: id(occurredAt, `${type}.occurredAt`),
	};
}

export function planClosedFromValue({ payload, type, occurredAt }: OrchestrationEvent) {
	const { planId, status, reason } = exactRecord(payload, type, ["planId", "status", "reason"]);
	const closed = planClosureOf({ status, reason, closedAt: occurredAt }) ?? fail(type, "is not a closing");
	return { planId: id(planId, `${type}.planId`), closed };
}

/**
 * A plan's closing in this build's shape, undefined for any other: a plan a newer build wrote may close with a status
 * this build does not know, and that plan is then read as open here.
 */
export function planClosureOf(value: unknown): PlanClosure | undefined {
	if (!isRecordObject(value)) return undefined;
	const { status, reason, closedAt, ...rest } = value;
	const closure = PLAN_CLOSE_STATUSES.find((allowed) => allowed === status);
	if (closure === undefined || Object.keys(rest).length > 0) return undefined;
	if (typeof reason !== "string" || reason.length === 0 || reason.length > PLAN_LIMITS.reasonChars) return undefined;
	if (typeof closedAt !== "string" || closedAt.length === 0 || closedAt.length > MAX_ORCHESTRATION_IDENTIFIER_LENGTH)
		return undefined;
	return { status: closure, reason, closedAt };
}

export function releaseFromValue(value: unknown, label: string, at?: string): PlanNodeRelease {
	const fields = ["version", "taskId", "placement", "exit"];
	if (at === undefined) fields.push("releasedAt");
	const input = exactRecord(value, label, fields);
	return {
		version: positive(input.version, `${label}.version`, PLAN_LIMITS.versions),
		taskId: id(input.taskId, `${label}.taskId`),
		placement: placementFromValue(input.placement, `${label}.placement`),
		exit: id(input.exit, `${label}.exit`),
		releasedAt: at ?? id(input.releasedAt, `${label}.releasedAt`),
	};
}

export function settlementFromValue(value: unknown, label: string, at?: string): PlanNodeSettlement {
	const fields = ["outcomeId", "generation", "stakes"];
	if (at === undefined) fields.push("settledAt");
	const input = exactRecord(value, label, fields);
	const stakes = optionalStakes(input.stakes, `${label}.stakes`);
	return {
		outcomeId: id(input.outcomeId, `${label}.outcomeId`),
		generation: positive(input.generation, `${label}.generation`),
		settledAt: at ?? id(input.settledAt, `${label}.settledAt`),
		...(stakes !== undefined ? { stakes } : {}),
	};
}

export function holdFromValue(value: unknown, label: string, at?: string): PlanNodeHold {
	const fields = ["reason", "detail", "generation"];
	if (at === undefined) fields.push("heldAt");
	const input = exactRecord(value, label, fields);
	return {
		reason: oneOf(input.reason, PLAN_HOLD_REASONS, `${label}.reason`),
		detail: text(input.detail, PLAN_LIMITS.detailChars, `${label}.detail`),
		generation: positive(input.generation, `${label}.generation`),
		heldAt: at ?? id(input.heldAt, `${label}.heldAt`),
	};
}

export function joinSettlementFromValue(
	value: unknown,
	label: string,
	event?: { at: string; n: number },
): PlanJoinSettlement {
	const fields = ["outcome", "artifact", "stakes"];
	if (event === undefined) fields.push("n", "settledAt");
	const input = exactRecord(value, label, fields);
	const stakes = optionalStakes(input.stakes, `${label}.stakes`);
	return {
		outcome: storedOutcomeFromValue(input.outcome, `${label}.outcome`),
		artifact: text(input.artifact, PLAN_LIMITS.artifactChars, `${label}.artifact`),
		n: event?.n ?? positive(input.n, `${label}.n`),
		settledAt: event?.at ?? id(input.settledAt, `${label}.settledAt`),
		...(stakes !== undefined ? { stakes } : {}),
	};
}

function nodeRuntimeFromValue(value: unknown, label: string): PlanNodeRuntime {
	const input = exactRecord(value, label, ["since", "release", "settled", "held", "join"]);
	return {
		since: positive(input.since, `${label}.since`, PLAN_LIMITS.versions),
		...(input.release !== undefined ? { release: releaseFromValue(input.release, `${label}.release`) } : {}),
		...(input.settled !== undefined ? { settled: settlementFromValue(input.settled, `${label}.settled`) } : {}),
		...(input.held !== undefined ? { held: holdFromValue(input.held, `${label}.held`) } : {}),
		...(input.join !== undefined ? { join: joinSettlementFromValue(input.join, `${label}.join`) } : {}),
	};
}

function retiredFromValue(value: unknown, label: string): PlanRetiredTask {
	const input = exactRecord(value, label, ["nodeId", "taskId", "reason"]);
	return {
		nodeId: nodeId(input.nodeId, `${label}.nodeId`),
		taskId: id(input.taskId, `${label}.taskId`),
		reason: oneOf(input.reason, ["superseded", "removed", "cancelled"] as const, `${label}.reason`),
	};
}

/** Decodes one entry of the projection's `plans` map from a snapshot. */
export function planRuntimeStateFromValue(value: unknown, label: string): PlanRuntimeState {
	const input = record(value, label);
	const stored = planRecordFromValue(input.record, `${label}.record`);
	// A whole entry a newer build wrote: its steps are of a shape this build may not decode, so only its identity is
	// read, with its closing when this build reads that; the entry itself is carried verbatim (`plan-carry.ts`).
	if (isPlanFromNewerBuild(stored) && record(input.record, `${label}.record`).unsupported !== true) {
		const closed = planClosureOf(input.closed);
		return { record: stored, nodes: {}, retired: [], ...(closed ? { closed } : {}) };
	}
	exactRecord(input, label, ["record", "nodes", "retired", "closed"]);
	const nodes = record(input.nodes, `${label}.nodes`);
	if (Object.keys(nodes).length > PLAN_LIMITS.nodes)
		fail(`${label}.nodes`, `holds more than ${PLAN_LIMITS.nodes} steps`);
	const closed =
		input.closed === undefined
			? undefined
			: (planClosureOf(input.closed) ?? fail(`${label}.closed`, "is not a closing"));
	return {
		record: stored,
		nodes: Object.fromEntries(
			Object.entries(nodes).map(([key, entry]) => [
				nodeId(key, `${label}.nodes key`),
				nodeRuntimeFromValue(entry, `${label}.nodes.${key}`),
			]),
		),
		retired: entries(input.retired, PLAN_LIMITS.retiredTasks, `${label}.retired`, retiredFromValue),
		...(closed ? { closed } : {}),
	};
}
