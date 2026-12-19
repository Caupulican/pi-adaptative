/** Encodes and decodes structured worker outcome payloads across lane boundaries. */

import { sha256Hex } from "../../kernel/utils/sha256.ts";
import {
	isNonNegativeFinite,
	isNonNegativeSafeInteger,
	isPositiveSafeInteger,
} from "../../kernel/utils/value-guards.ts";
import {
	ABANDON_REASONS,
	BLOCKER_ATTRIBUTIONS,
	BLOCKER_CODES,
	COVERAGE_SOURCES,
	NEXT_ACTION_KINDS,
	type NextAction,
	OUTCOME_ARTIFACT_KINDS,
	OUTCOME_ASSURANCES,
	OUTCOME_LIMITS,
	OUTCOME_SCOPES,
	OUTCOME_STATUSES,
	OUTCOME_VERSION,
	type Outcome,
	type OutcomeAttempt,
	type OutcomeFromNewerBuild,
	type RequirementCoverage,
	type StoredOutcome,
	UNCOVERED_REASONS,
} from "../delegation/worker-outcome-contract.ts";
import { boolean, dispatchIdentifier, oneOf } from "./codec-primitives.ts";
import { MAX_ORCHESTRATION_IDENTIFIER_LENGTH } from "./contracts.ts";
import { exactRecord, record } from "./task-runtime-projection.ts";
import { DurableTaskRuntimeError, MAX_TASK_ESCALATIONS, type TaskEscalationRecord } from "./task-runtime-state.ts";

/** `outcome-${taskId}-${generation}`, with the task id digested when the plain form would exceed the identifier bound. */
export function taskOutcomeId(taskId: string, generation: number): string {
	const plain = `outcome-${taskId}-${generation}`;
	if (plain.length <= MAX_ORCHESTRATION_IDENTIFIER_LENGTH) return plain;
	return `outcome-${sha256Hex(taskId).slice(0, 32)}-${generation}`;
}

/**
 * The one decoder of a stored outcome, shared by the `task.outcome_recorded` reducer and the projection snapshot codec.
 * Version 1 is validated field by field. A record from a newer build decodes to its identity only, so an older reader
 * replays the journal and recomputes the outcome instead of refusing or misreading a shape it does not know.
 */
export function storedOutcomeFromValue(value: unknown, label: string): StoredOutcome {
	const input = record(value, label);
	const version = input.v;
	if (!isPositiveSafeInteger(version)) {
		throw new DurableTaskRuntimeError(`${label}.v is invalid.`);
	}
	if (version > OUTCOME_VERSION) return newerBuildOutcome(input, version);
	return outcomeFromRecord(input, label);
}

function newerBuildOutcome(input: Record<string, unknown>, version: number): OutcomeFromNewerBuild {
	return {
		v: version,
		outcomeId:
			typeof input.outcomeId === "string" &&
			input.outcomeId.length > 0 &&
			input.outcomeId.length <= MAX_ORCHESTRATION_IDENTIFIER_LENGTH
				? input.outcomeId
				: "outcome-unknown",
		generation: isPositiveSafeInteger(input.generation) ? input.generation : 0,
		recordedAt:
			typeof input.recordedAt === "string" && input.recordedAt.length <= MAX_ORCHESTRATION_IDENTIFIER_LENGTH
				? input.recordedAt
				: "",
		unsupported: true,
	};
}

const OUTCOME_FIELDS = [
	"v",
	"outcomeId",
	"scope",
	"nodeId",
	"taskId",
	"objectiveId",
	"generation",
	"status",
	"blocker",
	"attribution",
	"sourceCodes",
	"coverage",
	"assurance",
	"artifacts",
	"changedFiles",
	"cost",
	"durationMs",
	"attempts",
	"nextAction",
	"ladder",
	"children",
	"digestRef",
	"recordedAt",
];

function outcomeFromRecord(input: Record<string, unknown>, label: string): Outcome {
	exactRecord(input, label, OUTCOME_FIELDS);
	const status = oneOf(input.status, OUTCOME_STATUSES, `${label}.status`);
	const blocker = oneOf(input.blocker, BLOCKER_CODES, `${label}.blocker`);
	if ((status === "succeeded") !== (blocker === "none")) {
		throw new DurableTaskRuntimeError(`${label}.blocker must be none exactly when the outcome succeeded.`);
	}
	const cost = exactRecord(input.cost, `${label}.cost`, ["usd", "metered", "inputTokens", "outputTokens"]);
	const ladder = exactRecord(input.ladder, `${label}.ladder`, ["rung", "exit"]);
	const outcome: Outcome = {
		v: OUTCOME_VERSION,
		outcomeId: dispatchIdentifier(input.outcomeId, `${label}.outcomeId`),
		scope: oneOf(input.scope, OUTCOME_SCOPES, `${label}.scope`),
		nodeId: dispatchIdentifier(input.nodeId, `${label}.nodeId`),
		...optionalIdentifier(input, label, "taskId"),
		objectiveId: dispatchIdentifier(input.objectiveId, `${label}.objectiveId`),
		generation: count(input.generation, `${label}.generation`, 1),
		status,
		blocker,
		attribution: oneOf(input.attribution, BLOCKER_ATTRIBUTIONS, `${label}.attribution`),
		sourceCodes: list(input.sourceCodes, OUTCOME_LIMITS.maxSourceCodes, `${label}.sourceCodes`, (entry, at) =>
			dispatchIdentifier(entry, at, OUTCOME_LIMITS.maxStringChars),
		),
		coverage: coverageFromValue(input.coverage, `${label}.coverage`),
		assurance: oneOf(input.assurance, OUTCOME_ASSURANCES, `${label}.assurance`),
		artifacts: list(input.artifacts, OUTCOME_LIMITS.maxArtifacts, `${label}.artifacts`, (entry, at) => {
			const artifact = exactRecord(entry, at, ["kind", "ref"]);
			return {
				kind: oneOf(artifact.kind, OUTCOME_ARTIFACT_KINDS, `${at}.kind`),
				ref: dispatchIdentifier(artifact.ref, `${at}.ref`, OUTCOME_LIMITS.maxRefChars),
			};
		}),
		changedFiles: list(input.changedFiles, OUTCOME_LIMITS.maxChangedFiles, `${label}.changedFiles`, (entry, at) =>
			dispatchIdentifier(entry, at, OUTCOME_LIMITS.maxRefChars),
		),
		cost: {
			usd: finiteAtLeastZero(cost.usd, `${label}.cost.usd`),
			metered: boolean(cost.metered, `${label}.cost.metered`),
			inputTokens: count(cost.inputTokens, `${label}.cost.inputTokens`, 0),
			outputTokens: count(cost.outputTokens, `${label}.cost.outputTokens`, 0),
		},
		durationMs: count(input.durationMs, `${label}.durationMs`, 0),
		attempts: list(input.attempts, OUTCOME_LIMITS.maxAttempts, `${label}.attempts`, attemptFromValue),
		nextAction: nextActionFromValue(input.nextAction, `${label}.nextAction`),
		ladder: {
			rung: count(ladder.rung, `${label}.ladder.rung`, 0),
			exit: dispatchIdentifier(ladder.exit, `${label}.ladder.exit`, OUTCOME_LIMITS.maxStringChars),
		},
		...(input.children === undefined
			? {}
			: { children: list(input.children, OUTCOME_LIMITS.maxChildren, `${label}.children`, dispatchIdentifier) }),
		...(input.digestRef === undefined
			? {}
			: { digestRef: dispatchIdentifier(input.digestRef, `${label}.digestRef`, OUTCOME_LIMITS.maxRefChars) }),
		recordedAt: dispatchIdentifier(input.recordedAt, `${label}.recordedAt`),
	};
	return outcome;
}

function coverageFromValue(value: unknown, label: string): RequirementCoverage {
	const coverage = exactRecord(value, label, ["required", "covered", "uncovered"]);
	return {
		required: list(coverage.required, OUTCOME_LIMITS.maxRequirementIds, `${label}.required`, dispatchIdentifier),
		covered: list(coverage.covered, OUTCOME_LIMITS.maxRequirementIds, `${label}.covered`, (entry, at) => {
			const item = exactRecord(entry, at, ["id", "by"]);
			return { id: dispatchIdentifier(item.id, `${at}.id`), by: oneOf(item.by, COVERAGE_SOURCES, `${at}.by`) };
		}),
		uncovered: list(coverage.uncovered, OUTCOME_LIMITS.maxRequirementIds, `${label}.uncovered`, (entry, at) => {
			const item = exactRecord(entry, at, ["id", "reason"]);
			return {
				id: dispatchIdentifier(item.id, `${at}.id`),
				reason: oneOf(item.reason, UNCOVERED_REASONS, `${at}.reason`),
			};
		}),
	};
}

const ATTEMPT_FIELDS = [
	"attemptId",
	"resultId",
	"modelRef",
	"accountKey",
	"thinking",
	"rung",
	"laneStatus",
	"startedAt",
	"endedAt",
	"attestedBy",
];

function attemptFromValue(value: unknown, label: string): OutcomeAttempt {
	const attempt = exactRecord(value, label, ATTEMPT_FIELDS);
	return {
		attemptId: dispatchIdentifier(attempt.attemptId, `${label}.attemptId`),
		...optionalIdentifier(attempt, label, "resultId"),
		modelRef: dispatchIdentifier(attempt.modelRef, `${label}.modelRef`),
		...optionalIdentifier(attempt, label, "accountKey"),
		thinking: dispatchIdentifier(attempt.thinking, `${label}.thinking`),
		rung: count(attempt.rung, `${label}.rung`, 0),
		laneStatus: dispatchIdentifier(attempt.laneStatus, `${label}.laneStatus`),
		startedAt: dispatchIdentifier(attempt.startedAt, `${label}.startedAt`),
		...optionalIdentifier(attempt, label, "endedAt"),
		...optionalIdentifier(attempt, label, "attestedBy"),
	};
}

function nextActionFromValue(value: unknown, label: string): NextAction {
	const action = record(value, label);
	const kind = oneOf(action.kind, NEXT_ACTION_KINDS, `${label}.kind`);
	const ids = (): readonly string[] =>
		list(action.requirementIds, OUTCOME_LIMITS.maxRequirementIds, `${label}.requirementIds`, dispatchIdentifier);
	const text = (field: string): string =>
		dispatchIdentifier(action[field], `${label}.${field}`, OUTCOME_LIMITS.maxStringChars);
	switch (kind) {
		case "accept":
		case "verify_in_lane":
			exactRecord(action, label, ["kind"]);
			return { kind };
		case "verify_independently":
		case "host_check":
			exactRecord(action, label, ["kind", "requirementIds"]);
			return { kind, requirementIds: ids() };
		case "rerun_uncovered": {
			exactRecord(action, label, ["kind", "requirementIds", "rung", "modelRef", "thinking"]);
			const rung = escalationRung(action.rung, label);
			return {
				kind,
				requirementIds: ids(),
				rung,
				modelRef: dispatchIdentifier(action.modelRef, `${label}.modelRef`),
				thinking: dispatchIdentifier(action.thinking, `${label}.thinking`),
			};
		}
		case "retry_after":
			exactRecord(action, label, ["kind", "notBefore"]);
			return { kind, notBefore: dispatchIdentifier(action.notBefore, `${label}.notBefore`) };
		case "wait_capacity":
			exactRecord(action, label, ["kind", "reason"]);
			return { kind, reason: dispatchIdentifier(action.reason, `${label}.reason`) };
		case "replace":
			exactRecord(action, label, ["kind", "excludePlacement"]);
			return { kind, excludePlacement: dispatchIdentifier(action.excludePlacement, `${label}.excludePlacement`) };
		case "fix_request":
			exactRecord(action, label, ["kind", "remedy"]);
			return { kind, remedy: text("remedy") };
		case "ask_owner":
			exactRecord(action, label, ["kind", "question", "signature"]);
			return {
				kind,
				question: text("question"),
				signature: dispatchIdentifier(action.signature, `${label}.signature`),
			};
		case "ask_root":
			exactRecord(action, label, ["kind", "question"]);
			return { kind, question: text("question") };
		case "abandon":
			exactRecord(action, label, ["kind", "reason"]);
			return { kind, reason: oneOf(action.reason, ABANDON_REASONS, `${label}.reason`) };
	}
}

function escalationRung(value: unknown, label: string): 1 | 2 {
	if (value !== 1 && value !== 2) throw new DurableTaskRuntimeError(`${label}.rung is invalid.`);
	return value;
}

const ESCALATION_FIELDS = [
	"outcomeId",
	"rung",
	"signature",
	"taskId",
	"attemptId",
	"placement",
	"modelRef",
	"thinking",
	"nodeId",
	"supersedesTaskId",
	"scheduledAt",
] as const;

/** One escalation record, shared by the `task.escalation_scheduled` reducer and the projection snapshot codec. */
export function taskEscalationRecordFromValue(value: unknown, label: string): TaskEscalationRecord {
	const input = exactRecord(value, label, ESCALATION_FIELDS);
	const rung = escalationRung(input.rung, label);
	return {
		outcomeId: dispatchIdentifier(input.outcomeId, `${label}.outcomeId`),
		rung,
		signature: dispatchIdentifier(input.signature, `${label}.signature`),
		taskId: dispatchIdentifier(input.taskId, `${label}.taskId`),
		attemptId: dispatchIdentifier(input.attemptId, `${label}.attemptId`),
		placement: dispatchIdentifier(input.placement, `${label}.placement`),
		modelRef: dispatchIdentifier(input.modelRef, `${label}.modelRef`),
		thinking: dispatchIdentifier(input.thinking, `${label}.thinking`),
		...optionalIdentifier(input, label, "nodeId"),
		...optionalIdentifier(input, label, "supersedesTaskId"),
		scheduledAt: dispatchIdentifier(input.scheduledAt, `${label}.scheduledAt`),
	};
}

export function taskEscalationsFromValue(value: unknown, label: string): readonly TaskEscalationRecord[] {
	return list(value, MAX_TASK_ESCALATIONS, label, taskEscalationRecordFromValue);
}

function optionalIdentifier(record: Record<string, unknown>, label: string, field: string) {
	const value = record[field];
	return value === undefined ? {} : { [field]: dispatchIdentifier(value, `${label}.${field}`) };
}

function count(value: unknown, label: string, minimum: 0 | 1): number {
	if (!isNonNegativeSafeInteger(value) || value < minimum) {
		throw new DurableTaskRuntimeError(`${label} is invalid.`);
	}
	return value;
}

function finiteAtLeastZero(value: unknown, label: string): number {
	if (!isNonNegativeFinite(value)) {
		throw new DurableTaskRuntimeError(`${label} is invalid.`);
	}
	return value;
}

function list<T>(
	value: unknown,
	limit: number,
	label: string,
	decode: (entry: unknown, label: string) => T,
): readonly T[] {
	if (!Array.isArray(value) || value.length > limit) {
		throw new DurableTaskRuntimeError(`${label} must be a list of at most ${limit} entries.`);
	}
	return value.map((entry, index) => decode(entry, `${label}[${index}]`));
}
