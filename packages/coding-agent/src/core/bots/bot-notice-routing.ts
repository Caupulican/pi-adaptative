/** Notice routing for subordinate bots and active-view notice scoping across Root, bot, and team chats. */

import {
	HARNESS_NOTICE_CUSTOM_TYPE,
	type HarnessNoticeKind,
	harnessNoticeAudience,
	harnessNoticeDetails,
} from "../../kernel/harness-notice-contracts.ts";
import { isInternalParentPrompt } from "../../kernel/session/parent-input-custom-types.ts";
import type { PersistentBotRecord, PersistentBotTeamStore } from "../delegation/persistent-bot-team-store.ts";
import { PROACTIVE_NOTE_CUSTOM_TYPE } from "../proactivity/proactivity-review.ts";
import {
	abortRoutedBotNotice,
	type BotNoticeKeepOutcome,
	beginRoutedBotNotice,
	completeRoutedBotNotice,
	hasConfirmedBotNotice,
	keepBotNoticeWithStatus,
	routedTargetDeliveryId,
} from "./bot-notices.ts";

/** Internal/background housekeeping notice kinds hidden from Root when no explicit `audience` is attached. */
const INTERNAL_BACKGROUND_NOTICE_KINDS: ReadonlySet<HarnessNoticeKind> = new Set([
	"knowledge-collection",
	"proactive-review",
	"routine-intake",
	"routine-result-wakes",
	"act-ahead",
	"soul-review",
	"review-backlog",
	"orchestration-capacity",
	"session-cleanup-released",
]);

function isEligibleLocalLead(bot: PersistentBotRecord | undefined): bot is PersistentBotRecord {
	return Boolean(bot && !bot.retired && bot.remote !== true && bot.leader === true);
}

/**
 * Resolves the supervising local lead bot for `agentId`, if one is unambiguous and active:
 * 1) a non-retired local leader that created this bot (`createdBy`), or
 * 2) the single distinct non-retired local team leader across teams containing this non-leader bot.
 */
export function resolveBotLead(
	store: Pick<PersistentBotTeamStore, "getBot" | "listTeams">,
	agentId: string,
): PersistentBotRecord | undefined {
	const bot = store.getBot(agentId);
	if (!bot || bot.retired || bot.remote === true) return undefined;
	if (bot.createdBy && bot.createdBy !== bot.agentId) {
		const creator = store.getBot(bot.createdBy);
		if (isEligibleLocalLead(creator)) return creator;
	}
	if (bot.leader === true) return undefined;
	const leads = new Map<string, PersistentBotRecord>();
	for (const team of store.listTeams()) {
		if (!team.memberAgentIds.includes(bot.agentId)) continue;
		for (const memberId of team.memberAgentIds) {
			if (memberId === bot.agentId) continue;
			const member = store.getBot(memberId);
			if (isEligibleLocalLead(member)) leads.set(member.agentId, member);
		}
	}
	return leads.size === 1 ? leads.values().next().value : undefined;
}

export interface RouteBotNoticePorts {
	agentDir(): string;
	store(): Pick<PersistentBotTeamStore, "getBot" | "listTeams" | "recordBotNotice"> & {
		reload?: (observeOnly?: boolean) => unknown;
	};
	warn(message: string): void;
	changed(agentId: string): void;
}

/**
 * Routes a bot notice with explicit `"kept" | "contended" | "failed"` outcome so transient lock contention is retried
 * rather than treated as lost, and pins every recipient choice (including self-delivery) before destination writes.
 * Same-origin concurrent callers are serialized by the per-bot host lock (`bot-session-load.ts`).
 */
export function routeBotNoticeWithStatus(
	ports: RouteBotNoticePorts,
	agentId: string,
	text: string,
	mark: boolean,
	deliveryId?: string,
): BotNoticeKeepOutcome {
	const agentDir = ports.agentDir();
	const store = ports.store();
	store.reload?.();
	if (deliveryId === undefined) {
		const lead = resolveBotLead(store, agentId);
		const targetAgentId = lead ? lead.agentId : agentId;
		const noticeText = lead ? `[From bot ${agentId}] ${text}` : text;
		const outcome = keepBotNoticeWithStatus(
			agentDir,
			store,
			{ agentId: targetAgentId, text: noticeText, at: Date.now() },
			mark,
			ports.warn,
		);
		if (outcome === "kept") ports.changed(targetAgentId);
		return outcome;
	}
	const route = beginRoutedBotNotice(
		agentDir,
		agentId,
		deliveryId,
		() => resolveBotLead(store, agentId)?.agentId,
		ports.warn,
	);
	if (route.status === "already-delivered") return "kept";
	if (route.status === "contended") return "contended";
	if (route.status === "failed") return "failed";
	const routedToLead = route.targetAgentId !== agentId;
	const targetText = routedToLead ? `[From bot ${agentId}] ${text}` : text;
	const targetDeliveryId = routedTargetDeliveryId(agentId, route.targetAgentId, deliveryId);
	const outcome = keepBotNoticeWithStatus(
		agentDir,
		store,
		{ agentId: route.targetAgentId, text: targetText, at: Date.now(), deliveryId: targetDeliveryId },
		mark,
		ports.warn,
	);
	if (outcome === "contended") {
		if (hasConfirmedBotNotice(agentDir, route.targetAgentId, targetDeliveryId)) {
			completeRoutedBotNotice(agentDir, agentId, deliveryId, ports.warn);
			ports.changed(route.targetAgentId);
			return "kept";
		}
		return "contended";
	}
	if (outcome === "failed") {
		const settlement = abortRoutedBotNotice(
			agentDir,
			agentId,
			deliveryId,
			route.attemptId,
			route.targetAgentId,
			targetDeliveryId,
			ports.warn,
		);
		if (settlement === "reconciled") {
			ports.changed(route.targetAgentId);
			return "kept";
		}
		return settlement === "contended" || settlement === "incomplete" ? "contended" : "failed";
	}
	completeRoutedBotNotice(agentDir, agentId, deliveryId, ports.warn);
	ports.changed(route.targetAgentId);
	return "kept";
}

export function routeBotNoticeForOwnerLine(
	ports: RouteBotNoticePorts,
	agentId: string,
	text: string,
	mark: boolean,
	deliveryId?: string,
): boolean | "retry" {
	const outcome = routeBotNoticeWithStatus(ports, agentId, text, mark, deliveryId);
	return outcome === "contended" ? "retry" : outcome === "kept";
}

export function routeBotNotice(
	ports: RouteBotNoticePorts,
	agentId: string,
	text: string,
	mark: boolean,
	deliveryId?: string,
): boolean {
	return routeBotNoticeWithStatus(ports, agentId, text, mark, deliveryId) === "kept";
}

/** Extracts the `HarnessNoticeKind` from a `harness-notice` custom message (unwrapping `parentInput`). */
export function harnessNoticeKind(message: {
	readonly customType: string;
	readonly details?: unknown;
}): HarnessNoticeKind | undefined {
	const details = harnessNoticeDetails(message);
	return details && typeof details.kind === "string" ? (details.kind as HarnessNoticeKind) : undefined;
}

/** Whether a `harness-notice` kind is directly user-actionable in Root chat rather than internal/bot noise. */
export function isUserFacingHarnessNotice(kind: HarnessNoticeKind | undefined): boolean {
	return kind === undefined || !INTERNAL_BACKGROUND_NOTICE_KINDS.has(kind);
}

/**
 * Decides whether a custom message belongs in the visible transcript of the chat being rendered:
 * Root shows owner-audience notices (and user-actionable default-audience kinds) while hiding internal/background notices;
 * bot/team chats hide Root `harness-notice` and `proactive-note` records while keeping `bot-inbox` and `team-message`.
 */
export function shouldDisplayCustomMessageInChat(
	message: { readonly customType: string; readonly details?: unknown },
	isRootChat: boolean,
): boolean {
	if (isInternalParentPrompt(message)) return false;
	if (!isRootChat) {
		return message.customType !== HARNESS_NOTICE_CUSTOM_TYPE && message.customType !== PROACTIVE_NOTE_CUSTOM_TYPE;
	}
	if (message.customType === HARNESS_NOTICE_CUSTOM_TYPE) {
		const audience = harnessNoticeAudience(message);
		if (audience === "owner") return true;
		if (audience === "internal") return false;
		return isUserFacingHarnessNotice(harnessNoticeKind(message));
	}
	return true;
}
