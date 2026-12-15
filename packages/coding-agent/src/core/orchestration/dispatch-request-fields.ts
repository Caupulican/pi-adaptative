/**
 * The fields a durable dispatch request may carry (`OrchestrationDispatchRequest`). A stored dispatch that names any other field is
 * refused on read, so a field a writer adds to the request must be added here and read by the dispatch codec in the same change.
 */

import {
	MAX_ORCHESTRATION_IDENTIFIER_LENGTH,
	MAX_WORKER_AUTHORITY_PATH_LENGTH,
} from "../../kernel/session/agent-identity.ts";
import { readWireRecord } from "../../kernel/wire-record.ts";
import { isBotId } from "../delegation/bot-runtime-bindings.ts";
import { MAX_MAILBOX_IDENTITY_CHARS, MAX_MAILBOX_MESSAGE_ID_CHARS } from "../delegation/worker-mailbox-byte-bounds.ts";
import { modelIdentityKey } from "../models/model-identity.ts";
import { planReleaseKey } from "../plan/plan-graph.ts";
import { isPlainRecord, isPositiveSafeInteger } from "../util/value-guards.ts";
import { parseBotPeer } from "./bot-peer.ts";
import { boolean, dispatchIdentifier } from "./codec-primitives.ts";
import {
	MAX_MAILBOX_IDEMPOTENCY_KEY_CHARS,
	MAX_ORCHESTRATION_COLLECTION_LENGTH,
	MAX_ORCHESTRATION_DISPATCH_INSTRUCTIONS_LENGTH,
	MAX_ORCHESTRATION_MODEL_ID_LENGTH,
	MAX_ORCHESTRATION_MODEL_PROVIDER_LENGTH,
	type ManagedLanePlacement,
	type OrchestrationDispatchRequest,
	type ReviewScopeSnapshot,
} from "./contracts.ts";
import { exactRecord } from "./task-runtime-projection.ts";
import { DurableTaskRuntimeError } from "./task-runtime-state.ts";

/** The typed first peer turn retained with its durable dispatch, including its recovery boundaries. */
export function initialPeerDispatchField(
	dispatch: Record<string, unknown>,
	label: string,
): Pick<OrchestrationDispatchRequest, "initialPeer" | "botControl"> {
	const control = botControlDispatchField(dispatch, label);
	if (dispatch.initialPeer === undefined) return control;
	const peer = exactRecord(dispatch.initialPeer, `${label}.initialPeer`, [
		"senderAgentId",
		"threadId",
		"expectReply",
		"replayKey",
		"room",
		"botPeer",
	]);
	const initialPeer = {
		...(peer.botPeer !== undefined ? { botPeer: parseBotPeer(peer.botPeer) } : {}),
		senderAgentId: dispatchIdentifier(peer.senderAgentId, `${label}.initialPeer.senderAgentId`),
		threadId: dispatchIdentifier(peer.threadId, `${label}.initialPeer.threadId`),
		expectReply: boolean(peer.expectReply, `${label}.initialPeer.expectReply`),
		replayKey: dispatchIdentifier(
			peer.replayKey,
			`${label}.initialPeer.replayKey`,
			MAX_MAILBOX_IDEMPOTENCY_KEY_CHARS,
		),
		...(peer.room !== undefined
			? {
					room: dispatchIdentifier(
						peer.room,
						`${label}.initialPeer.room`,
						MAX_ORCHESTRATION_DISPATCH_INSTRUCTIONS_LENGTH,
					),
				}
			: {}),
	};
	if (
		dispatch.controlMessageId === undefined ||
		dispatch.ownerDirect === true ||
		dispatch.executionKind === "managed-process" ||
		dispatch.botControl !== undefined
	)
		throw new DurableTaskRuntimeError(`${label}.initialPeer requires an in-process peer control message.`);
	if (dispatch.senderAgentId !== initialPeer.senderAgentId)
		throw new DurableTaskRuntimeError(`${label}.initialPeer sender conflicts with its dispatch.`);
	return { initialPeer };
}

/** A peer-triggered turn carries its own identity and mailbox correlation, never its predecessor's. */
function mailboxIdentifier(value: unknown, label: string, limit: number): string {
	const id = dispatchIdentifier(value, label, limit);
	if (!id.trim() || id !== id.trim()) throw new DurableTaskRuntimeError(`${label} is invalid.`);
	return id;
}

export function botControlDispatchField(
	dispatch: Record<string, unknown>,
	label: string,
): Pick<OrchestrationDispatchRequest, "botControl"> {
	if (dispatch.botControl === undefined) return {};
	if (
		dispatch.initialPeer !== undefined ||
		dispatch.ownerDirect === true ||
		dispatch.executionKind === "managed-process" ||
		dispatch.controlMessageId === undefined ||
		dispatch.senderAgentId === undefined
	)
		throw new DurableTaskRuntimeError(`${label}.botControl requires an in-process peer control message.`);
	mailboxIdentifier(dispatch.controlMessageId, `${label}.controlMessageId`, MAX_MAILBOX_MESSAGE_ID_CHARS);
	mailboxIdentifier(dispatch.senderAgentId, `${label}.senderAgentId`, MAX_MAILBOX_IDENTITY_CHARS);
	const control = exactRecord(dispatch.botControl, `${label}.botControl`, [
		"botPeer",
		"threadId",
		"expectReply",
		"replyToMessageId",
	]);
	if (control.expectReply !== undefined && control.expectReply !== true)
		throw new DurableTaskRuntimeError(`${label}.botControl.expectReply must be true.`);
	return {
		botControl: {
			botPeer: parseBotPeer(control.botPeer),
			...(control.threadId !== undefined
				? {
						threadId: mailboxIdentifier(
							control.threadId,
							`${label}.botControl.threadId`,
							MAX_MAILBOX_IDENTITY_CHARS,
						),
					}
				: {}),
			...(control.expectReply === true ? { expectReply: true as const } : {}),
			...(control.replyToMessageId !== undefined
				? {
						replyToMessageId: mailboxIdentifier(
							control.replyToMessageId,
							`${label}.botControl.replyToMessageId`,
							MAX_MAILBOX_MESSAGE_ID_CHARS,
						),
					}
				: {}),
		},
	};
}

/** The runtime kind a durable dispatch names, if any. */
export function dispatchExecutionKind(value: unknown, label: string): OrchestrationDispatchRequest["executionKind"] {
	if (value !== undefined && value !== "in-process" && value !== "managed-process")
		throw new DurableTaskRuntimeError(`${label}.executionKind is invalid.`);
	return value;
}

/** Host-owned identity of the objective decision that submitted this one worker attempt. */
export interface ObjectiveRouteOrigin {
	readonly sessionId: string;
	readonly objectiveId: string;
	readonly cycleId: string;
	readonly executor: "worker" | "worker:escalated";
}

const originFields = new Set(["sessionId", "objectiveId", "cycleId", "executor"]);

function routeIdentifier(value: unknown): value is string {
	return (
		typeof value === "string" &&
		!!value.trim() &&
		value.length <= MAX_ORCHESTRATION_IDENTIFIER_LENGTH &&
		!value.includes("\0")
	);
}

/** The same strict optional decoder admits a new task, a mailbox replay and a stored attempt. */
export function objectiveRouteOriginFields(value: unknown): { objectiveRouteOrigin?: ObjectiveRouteOrigin } {
	if (value === undefined) return {};
	const origin = readWireRecord(value, originFields);
	if (
		!origin ||
		!routeIdentifier(origin.sessionId) ||
		!routeIdentifier(origin.objectiveId) ||
		!routeIdentifier(origin.cycleId) ||
		(origin.executor !== "worker" && origin.executor !== "worker:escalated")
	)
		throw new TypeError("Invalid objective worker route origin.");
	return {
		objectiveRouteOrigin: {
			sessionId: origin.sessionId,
			objectiveId: origin.objectiveId,
			cycleId: origin.cycleId,
			executor: origin.executor,
		},
	};
}

export function assertObjectiveRouteOwner(
	origin: ObjectiveRouteOrigin | undefined,
	sessionId: string,
	objectiveId: string | null | undefined,
): void {
	if (origin && (origin.sessionId !== sessionId || origin.objectiveId !== objectiveId))
		throw new Error("Objective worker route belongs to another session or objective.");
}

/** Strictly decodes the optional host-only `ownerDirect` marker allowed on persisted dispatches. */
export function ownerDirectDispatchField(value: unknown, label: string): { ownerDirect?: true } {
	if (value === undefined) return {};
	if (value !== true) throw new TypeError(`${label}.ownerDirect must be true.`);
	return { ownerDirect: true };
}

export const MAX_REVIEW_SCOPE_FILES = 4096;

const reviewScopeFields = new Set(["subjectTaskIds", "reviewedFiles", "subjectModels"]);
const reviewSubjectModelFields = new Set(["provider", "modelId"]);

function uniqueBoundedStrings(value: unknown, maxCount: number, maxLength: number, fieldLabel: string): string[] {
	if (!Array.isArray(value) || value.length > maxCount) {
		throw new TypeError(`${fieldLabel} must be a bounded string array.`);
	}
	const seen = new Set<string>();
	for (const entry of value) {
		if (
			typeof entry !== "string" ||
			entry.trim().length === 0 ||
			entry.length > maxLength ||
			entry.includes("\0") ||
			seen.has(entry)
		) {
			throw new TypeError(`${fieldLabel} contains an invalid or duplicate entry.`);
		}
		seen.add(entry);
	}
	return [...seen];
}

/** Strictly decodes the optional host-only `reviewScope` snapshot allowed on persisted dispatches. */
export function reviewScopeDispatchField(value: unknown, label: string): { reviewScope?: ReviewScopeSnapshot } {
	if (value === undefined) return {};
	const scope = readWireRecord(value, reviewScopeFields);
	if (!scope) throw new TypeError(`${label}.reviewScope is invalid.`);
	const subjectTaskIds = uniqueBoundedStrings(
		scope.subjectTaskIds,
		MAX_ORCHESTRATION_COLLECTION_LENGTH,
		MAX_ORCHESTRATION_IDENTIFIER_LENGTH,
		`${label}.reviewScope.subjectTaskIds`,
	);
	const reviewedFiles = uniqueBoundedStrings(
		scope.reviewedFiles,
		MAX_REVIEW_SCOPE_FILES,
		MAX_WORKER_AUTHORITY_PATH_LENGTH,
		`${label}.reviewScope.reviewedFiles`,
	);
	let subjectModels: ReadonlyArray<{ readonly provider: string; readonly modelId: string }> | undefined;
	if (scope.subjectModels !== undefined) {
		if (!Array.isArray(scope.subjectModels) || scope.subjectModels.length > MAX_ORCHESTRATION_COLLECTION_LENGTH) {
			throw new TypeError(`${label}.reviewScope.subjectModels must be a bounded array.`);
		}
		const seenModels = new Set<string>();
		const parsedModels: Array<{ readonly provider: string; readonly modelId: string }> = [];
		for (const item of scope.subjectModels) {
			const model = readWireRecord(item, reviewSubjectModelFields);
			if (
				!model ||
				typeof model.provider !== "string" ||
				!model.provider.trim() ||
				model.provider.length > MAX_ORCHESTRATION_MODEL_PROVIDER_LENGTH ||
				model.provider.includes("\0") ||
				typeof model.modelId !== "string" ||
				!model.modelId.trim() ||
				model.modelId.length > MAX_ORCHESTRATION_MODEL_ID_LENGTH ||
				model.modelId.includes("\0")
			) {
				throw new TypeError(`${label}.reviewScope.subjectModels contains an invalid model.`);
			}
			const key = modelIdentityKey(model.provider, model.modelId);
			if (seenModels.has(key)) throw new TypeError(`${label}.reviewScope.subjectModels contains a duplicate model.`);
			seenModels.add(key);
			parsedModels.push({ provider: model.provider, modelId: model.modelId });
		}
		subjectModels = parsedModels;
	}
	return {
		reviewScope: {
			subjectTaskIds,
			reviewedFiles,
			...(subjectModels !== undefined ? { subjectModels } : {}),
		},
	};
}

/** A placed job's key on its lane's dispatch: bounded identifiers, and the plan step when a plan named it. */
export function dispatchPlacement(value: unknown, label: string): ManagedLanePlacement {
	if (!isPlainRecord(value)) throw new DurableTaskRuntimeError(`${label} must be an object.`);
	const idempotencyKey = dispatchIdentifier(value.idempotencyKey, `${label}.idempotencyKey`);
	const botId = value.botId === undefined ? undefined : dispatchIdentifier(value.botId, `${label}.botId`);
	if (botId !== undefined && !isBotId(botId)) throw new DurableTaskRuntimeError(`${label}.botId is invalid.`);
	if (value.plan === undefined) {
		if (botId !== undefined) throw new DurableTaskRuntimeError(`${label}.botId requires a plan.`);
		return { idempotencyKey };
	}
	if (!isPlainRecord(value.plan)) throw new DurableTaskRuntimeError(`${label}.plan must be an object.`);
	if (!isPositiveSafeInteger(value.plan.version))
		throw new DurableTaskRuntimeError(`${label}.plan.version is invalid.`);
	const planId = dispatchIdentifier(value.plan.planId, `${label}.plan.planId`);
	const nodeId = dispatchIdentifier(value.plan.nodeId, `${label}.plan.nodeId`);
	if (idempotencyKey !== planReleaseKey(planId, nodeId, value.plan.version))
		throw new DurableTaskRuntimeError(`${label}.idempotencyKey does not match its plan step.`);
	return {
		idempotencyKey,
		plan: {
			planId,
			nodeId,
			version: value.plan.version,
		},
		...(botId !== undefined ? { botId } : {}),
	};
}

export const DISPATCH_FIELDS = new Set([
	"initialPeer",
	"botControl",
	"objectiveRouteOrigin",
	"knowledgeReferences",
	"subscriptions",
	"receiptOrigin",
	"turnOrigin",
	"ownerDirect",
	"reviewScope",
	"taskId",
	"profileId",
	"instructions",
	"brief",
	"resourcePointerIds",
	"parentAgentId",
	"requirementIds",
	"goalRequirementKeys",
	"executionKind",
	"logicalLaneId",
	"dispatchSequence",
	"controlMessageId",
	"controlForkMode",
	"provider",
	"authorizationId",
	"worktreeLaneKey",
	"worktreeLanePath",
	"placement",
	"birthContextForkReference",
	"executionContract",
	"modelRouteSource",
	"modelPinSource",
	"senderAgentId",
]);
