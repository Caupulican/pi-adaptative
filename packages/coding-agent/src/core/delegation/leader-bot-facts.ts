/**
 * What the leader controller reads of the bots from the bot store: each bot as a leader view, whether a subscription
 * login the given bots run on has no allowance left, whether a bot answers in a session of its own, so a goal waits
 * for its replies, whether it still holds a goal's mail (its inbox keeps the mail, or this session's replies keep the
 * reply unread), and the session's record of its workers' mail (`RootBots.workerMail`). Read on each call; nothing here
 * decides.
 */

import { entryTurnOrigin } from "../../kernel/turn-origin.ts";
import { botHomeOf } from "../bots/bot-home.ts";
import { readBotHomeHost } from "../bots/bot-host-state.ts";
import { botInboxHoldsMail, botInboxStopWaiting } from "../bots/bot-inbox.ts";
import { botMailRef, parseBotMailAddress } from "../bots/bot-mail.ts";
import { botSessionHome } from "../bots/bot-owed-ledgers.ts";
import { botSessionOnDisk, readSessionSnapshot } from "../bots/bot-remote-view.ts";
import type { BotSessionHost } from "../bots/bot-session-host.ts";
import { BotSpendWindows } from "../bots/bot-spend-window.ts";
import type { RootBots } from "../bots/root-bots.ts";
import { DEFAULT_OWNER_QUOTA_MAX_USED_PERCENT } from "../channels/channel-policy.ts";
import type { ModelRegistry } from "../models/model-registry.ts";
import { OrchestrationEventStore } from "../orchestration/event-store.ts";
import { readTaskRuntimeProjection } from "../orchestration/task-runtime-reader.ts";
import type { SubscriptionAllowancePort } from "../provider-admission/subscription-allowance.ts";
import { processLockHolder } from "../remote/host-lock.ts";
import { botHomeHostLockFile } from "../storage/agent-paths.ts";
import type { LeaderControllerDeps } from "./leader-controller-ports.ts";
import { leaderBotViewOf } from "./leader-delegation.ts";
import type { PersistentBotTeamStore } from "./persistent-bot-team-store.ts";
import type { GoalMail } from "./worker-mail-ledger.ts";

/** What of the session's host the facts read: the model registry, the subscription allowance, and where bots' inboxes are. */
export interface LeaderBotFactHost {
	getModelRegistry(): Pick<ModelRegistry, "find">;
	readonly subscriptionAllowance: SubscriptionAllowancePort;
	getAgentDir(): string;
	getSessionManager(): { getSessionId(): string };
}

export interface LeaderBotFactPorts {
	store(): Pick<PersistentBotTeamStore, "getBot" | "listBots">;
	readonly host: LeaderBotFactHost;
	/** The bot session host, which says whether a bot answers in a session of its own. */
	readonly botSessions: Pick<BotSessionHost, "runsAsSession">;
	/** The session's side of the bots: the replies its workers' mail waits for, and its record of that mail. */
	readonly rootBots: Pick<RootBots, "replies" | "workerMail">;
}

export function leaderBotFacts(
	ports: LeaderBotFactPorts,
): Pick<
	LeaderControllerDeps,
	"bots" | "subscriptionExhausted" | "botAnswersInSession" | "botHoldsMail" | "botMailWorkerActive" | "mail"
> {
	const { host, rootBots } = ports;
	return {
		bots: () => ports.store().listBots({ includeRetired: true }).map(leaderBotViewOf),
		// The same reading the owner channel and the cost guard use, taken on each bot's own model.
		subscriptionExhausted: (aliases) =>
			aliases.some((alias) => {
				const bot = ports.store().getBot(alias);
				const model = bot ? host.getModelRegistry().find(bot.provider, bot.modelId) : undefined;
				return (
					model !== undefined &&
					host.subscriptionAllowance.read(DEFAULT_OWNER_QUOTA_MAX_USED_PERCENT, model).kind === "exhausted"
				);
			}),
		// A machine joined over the link takes no mail, as the bot messaging directory reads it.
		botAnswersInSession: (alias) => {
			const bot = ports.store().getBot(alias);
			return bot !== undefined && bot.remote !== true && ports.botSessions.runsAsSession(bot);
		},
		// The inbox first: its record is kept until the reply is written, so a reply is read after the record it follows.
		botHoldsMail: (alias, mailId) =>
			botInboxHoldsMail(host.getAgentDir(), alias, botMailRef(mailId)) ||
			rootBots.replies.waiting(`reply:${mailId}`),
		botMailWorkerActive: (mail, now) => activeMailWorker(host, rootBots, mail, now),
		mail: rootBots.workerMail,
	};
}

/** Read only the live host's committed worker lineage; unknown, stale, stopped or foreign evidence never extends a wait. */
function activeMailWorker(
	host: LeaderBotFactHost,
	rootBots: Pick<RootBots, "replies">,
	mail: GoalMail,
	now: number,
): boolean {
	const agentDir = host.getAgentDir();
	if (rootBots.replies.waiting(`reply:${mail.mailId}`) || botInboxStopWaiting(agentDir, mail.agentId)) return false;
	const home = botHomeOf(agentDir, mail.agentId);
	const lockFile = botHomeHostLockFile(home.dir);
	const before = processLockHolder(lockFile);
	if (before?.standing !== "alive") return false;
	const session = botSessionOnDisk(agentDir, mail.agentId);
	if (!session || readBotHomeHost(home.dir)?.botSessionId !== session.id) return false;
	const snapshot = readTaskRuntimeProjection(
		new OrchestrationEventStore({
			orchestrationHome: botSessionHome(agentDir, mail.agentId, session.id),
			sessionId: session.id,
		}),
	);
	const active = readSessionSnapshot(session.file, agentDir, (transcript) => {
		const entry = transcript.getBranch().findLast((item) => {
			const origin = entryTurnOrigin(item);
			const sender = origin?.from ? parseBotMailAddress(origin.from) : undefined;
			return (
				origin?.ref === botMailRef(mail.mailId) &&
				sender?.kind === "worker" &&
				sender.sessionId === host.getSessionManager().getSessionId() &&
				sender.runtime === mail.worker
			);
		});
		if (!entry) return false;
		const windows = new BotSpendWindows({ windows: new Map(), touch: () => {}, flush: () => true }, transcript, {
			snapshot: () => snapshot,
			attemptMetered: () => false,
			now: () => now,
		});
		return windows.hasRunningWorkerForEntry(entry.id, snapshot, now, before.owner.pid);
	});
	const after = processLockHolder(lockFile);
	return active && after?.standing === "alive" && after.token === before.token;
}
