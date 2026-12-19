/** Resolves a named local bot and decorates an existing plan worker request with its admitted contract. */

import { sha256Hex } from "../../kernel/utils/sha256.ts";
import {
	normalizeBotOrTeamId,
	type PersistentBotRecord,
	type PersistentBotTeamStore,
} from "../delegation/persistent-bot-team-store.ts";
import type {
	WorkerDelegationAuthorityRequest,
	WorkerDelegationRequest,
} from "../delegation/worker-delegation-request.ts";
import { fleetWorkerReplayKey } from "../fleet/fleet-types.ts";
import type { WorkerModelPinPolicy } from "../orchestration/worker-model-pins.ts";
import type { PlanBotTarget } from "../plan/plan-placement.ts";
import { withBotMemoryBlock } from "./bot-chat-text.ts";
import { isBotId } from "./bot-runtime-bindings.ts";
import { botWorkerStart } from "./bot-worker-start.ts";

type BotPlanTargetStore = Pick<PersistentBotTeamStore, "getBot" | "composeBotUnifiedMemoryContext">;

export interface LocalBotPlanTarget {
	readonly kind: "local";
	readonly bot: PersistentBotRecord;
	/** Digest of only fields that affect this target's admitted identity or authority. */
	readonly revision: string;
}

export type BotPlanTargetResolution =
	| LocalBotPlanTarget
	| { readonly kind: "remote"; readonly bot: PersistentBotRecord; readonly revision: string }
	| { readonly kind: "unavailable"; readonly reason: string };

function revisionOf(bot: PersistentBotRecord): string {
	return sha256Hex(
		JSON.stringify([
			bot.agentId,
			bot.remote === true,
			bot.retired === true,
			bot.profileId ?? null,
			bot.provider,
			bot.modelId,
			bot.thinkingLevel ?? null,
			bot.soul ?? null,
			bot.canWrite === true,
			bot.leader === true,
			bot.createdBy ?? null,
			bot.creationReceipt !== undefined,
		]),
	);
}

/** Resolves only an existing, active bot. The caller owns any linked alias to machine mapping. */
export function resolveBotPlanTarget(
	store: Pick<PersistentBotTeamStore, "getBot">,
	alias: string,
): BotPlanTargetResolution {
	let agentId: string;
	try {
		agentId = normalizeBotOrTeamId(alias, "bot");
	} catch {
		return { kind: "unavailable", reason: "bot_target_invalid" };
	}
	if (!isBotId(agentId)) return { kind: "unavailable", reason: "bot_target_invalid" };
	const bot = store.getBot(agentId);
	if (!bot || bot.retired) return { kind: "unavailable", reason: "bot_target_unavailable" };
	const revision = revisionOf(bot);
	return bot.remote === true ? { kind: "remote", bot, revision } : { kind: "local", bot, revision };
}

/** Re-reads target eligibility immediately before admission and refuses a stale or newly remote profile. */
export function revalidateBotPlanTarget(
	store: Pick<PersistentBotTeamStore, "getBot">,
	target: LocalBotPlanTarget,
): BotPlanTargetResolution {
	const current = resolveBotPlanTarget(store, target.bot.agentId);
	if (current.kind === "unavailable" || current.kind === "remote") return current;
	return current.revision === target.revision
		? current
		: { kind: "unavailable", reason: "bot_target_profile_changed" };
}

function assertPlanWorkerRequest(
	request: WorkerDelegationRequest,
): asserts request is WorkerDelegationRequest & { planStep: NonNullable<WorkerDelegationRequest["planStep"]> } {
	if (!request.planStep) throw new Error("A named bot plan target requires a plan step request.");
	if (
		request.reviewOf ||
		request.verifierPreset ||
		request.verificationOfTaskId ||
		request.verificationOfAttemptId ||
		request.attemptOf ||
		request.supersedesTaskId ||
		request.escalationOutcomeId
	)
		throw new Error("A verifier or rerun cannot receive a named bot plan target.");
	if (
		request.planStep.botId !== undefined ||
		request.messageReplayKey !== fleetWorkerReplayKey(request.planStep.idempotencyKey)
	)
		throw new Error("A named bot requires an unbound plan step with its original replay key.");
	if (request.turnOrigin?.thirdParty === true)
		throw new Error("A plan step carrying third-party origin cannot receive persistent bot memory.");
	if (request.modelTransfer) throw new Error("A model transfer cannot receive a named bot plan target.");
	if (request.authority?.model || request.authority?.modelChosenBy || request.modelFromBotRecord)
		throw new Error("A named bot plan step cannot override the bot's model selection.");
	if (request.authority?.readOnly === true && (request.authority.writePaths?.length ?? 0) > 0)
		throw new Error("A read-only plan worker cannot carry write paths.");
}

/**
 * Adds the bot's profile and memory to a host-built plan request without changing its plan scope, replay key or origins.
 * It deliberately does not publish a bot runtime binding or add leader delegation limits.
 */
export function buildBotPlanWorkerRequest(input: {
	readonly request: WorkerDelegationRequest;
	readonly target: LocalBotPlanTarget;
	readonly store: BotPlanTargetStore;
	readonly workerModelPinPolicy: WorkerModelPinPolicy;
}): WorkerDelegationRequest {
	const { request, target, store, workerModelPinPolicy } = input;
	assertPlanWorkerRequest(request);
	const { bot } = target;
	if (bot.remote === true || bot.retired) throw new Error("A named local bot plan target is unavailable.");
	const writes = (request.authority?.writePaths?.length ?? 0) > 0;
	if (writes && bot.canWrite !== true) throw new Error("A read-only bot cannot receive a writing plan step.");

	const botStart = botWorkerStart(workerModelPinPolicy, bot);
	const planAuthority = request.authority;
	const botAuthority = botStart.authority;
	const authority: WorkerDelegationAuthorityRequest = {
		...botAuthority,
		...planAuthority,
		readOnly: planAuthority?.readOnly === true || botAuthority?.readOnly === true,
	};
	return {
		...request,
		...botStart,
		planStep: { ...request.planStep, botId: bot.agentId },
		instructions: withBotMemoryBlock(
			request.instructions,
			store.composeBotUnifiedMemoryContext(bot.agentId).promptBlock,
		),
		...(request.authority || botAuthority ? { authority } : {}),
	};
}

export type PreparePlanBot = (
	botId: string,
	request: WorkerDelegationRequest,
) => { request: WorkerDelegationRequest; current: () => boolean } | undefined;

/** Placement and worker preparation share the same live directory. The plan never binds a chat generation. */
export function planBotPorts(
	directory: () => PersistentBotTeamStore | undefined,
	machine: (alias: string) => string | undefined,
	policy: () => WorkerModelPinPolicy,
): { namedBot: (alias: string) => PlanBotTarget | undefined; prepareBot: PreparePlanBot } {
	return {
		namedBot(alias) {
			const store = directory();
			if (!store) return undefined;
			store.reload(true);
			const target = resolveBotPlanTarget(store, alias);
			if (target.kind === "unavailable") return undefined;
			const botId = target.bot.agentId;
			if (target.kind === "local") return { kind: "local", botId, canWrite: target.bot.canWrite === true };
			const machineId = machine(botId);
			return machineId ? { kind: "remote", machineId } : undefined;
		},
		prepareBot(botId, request) {
			const store = directory();
			if (!store || !request.planStep) return undefined;
			const target = resolveBotPlanTarget(store, botId);
			if (target.kind !== "local") return undefined;
			return {
				request: buildBotPlanWorkerRequest({
					request,
					target,
					store,
					workerModelPinPolicy: policy(),
				}),
				current() {
					store.reload(true);
					return revalidateBotPlanTarget(store, target).kind === "local";
				},
			};
		},
	};
}
