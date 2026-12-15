/** Settles inbox obligations without reopening a bot that no longer runs a session. */
import { englishText, interfaceText } from "../language/interface-text.ts";
import {
	type BotInboxItem,
	holdBotInboxRefusal,
	readBotInboxRefusing,
	refuseBotInboxMessage,
	settleBotInboxRefusal,
	takeBotInboxMessage,
	tellUnreadableInboxRecord,
} from "./bot-inbox.ts";

export interface ReleasedMailPorts {
	agentDir(): string;
	now(): number;
	waiting(agentId: string): readonly BotInboxItem[];
	settle(agentId: string, item: BotInboxItem, reason: string): Promise<boolean>;
	warn(message: string): void;
	changed(agentId: string): void;
}

/** Rename first so a crash or a failed delivery cannot make stopped input runnable again. */
export async function settleReleasedMail(ports: ReleasedMailPorts, agentId: string): Promise<void> {
	const dir = ports.agentDir();
	const reason = englishText().botTeam.botInboxReleased(agentId);
	const items = ports.waiting(agentId);
	for (const item of items) {
		if (item.file.endsWith(".mail.refusing.json")) continue;
		if (item.file.endsWith(".mail.given.json") && item.message.projectBound) {
			takeBotInboxMessage(item, "interrupted");
		} else if (item.message.origin) {
			holdBotInboxRefusal(item, reason, ports.now());
		} else {
			refuseBotInboxMessage(dir, item, interfaceText().botTeam.botInboxReleased(agentId), ports.now());
		}
	}
	if (items.length > 0) ports.changed(agentId);
	const unreadable = tellUnreadableInboxRecord(agentId, ports.warn, () => {});
	for (const item of readBotInboxRefusing(dir, agentId, unreadable)) {
		if (!(await ports.settle(agentId, item, item.message.reason)))
			throw new Error(`The released bot's mail reply is still waiting for delivery.`);
		settleBotInboxRefusal(item);
		ports.changed(agentId);
	}
	if (ports.waiting(agentId).length > 0) throw new Error("The released bot still has inbox work to settle.");
}
