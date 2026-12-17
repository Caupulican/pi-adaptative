/** A group chat entry uses the same speaker and recipient labels on screen and on the clipboard. */
import { interfaceText } from "../../../core/language/interface-text.ts";
import { isPlainRecord } from "../../../core/util/value-guards.ts";
import type { CustomMessage } from "../../../kernel/index.ts";

export interface TeamMessageView {
	readonly kind: "operator" | "brain" | "bot";
	readonly who: string;
	readonly recipients: string;
	readonly text: string;
	readonly timestamp?: number;
}

export function readTeamMessageView(message: CustomMessage<unknown>): TeamMessageView | undefined {
	if (message.customType !== "team-message" || !isPlainRecord(message.details)) return undefined;
	const { from, to } = message.details;
	if (!isPlainRecord(from) || (from.kind !== "operator" && from.kind !== "brain" && from.kind !== "bot"))
		return undefined;
	const words = interfaceText().conversation;
	const agentId = typeof from.agentId === "string" ? from.agentId : "bot";
	const targets = Array.isArray(to) ? to.filter((id): id is string => typeof id === "string") : [];
	return {
		kind: from.kind,
		who: from.kind === "operator" ? words.you : from.kind === "brain" ? words.brain : agentId,
		recipients: targets.length
			? targets.map((id) => `@${id}`).join(", ")
			: from.kind === "operator"
				? words.everyone
				: "",
		text: typeof message.content === "string" ? message.content : "",
		...(typeof message.timestamp === "number" ? { timestamp: message.timestamp } : {}),
	};
}
