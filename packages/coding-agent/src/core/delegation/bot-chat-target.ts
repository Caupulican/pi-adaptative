/** Chat addresses select a conversation. Parsing a target never grants membership or sends a message. */
import { BOT_OR_TEAM_ID_REGEX } from "./persistent-bot-team-codecs.ts";

export type ActiveChatTarget =
	| { readonly kind: "root" }
	| { readonly kind: "bot"; readonly agentId: string }
	| { readonly kind: "team"; readonly teamId: string };

export function sameActiveChatTarget(a: ActiveChatTarget, b: ActiveChatTarget): boolean {
	switch (a.kind) {
		case "root":
			return b.kind === "root";
		case "bot":
			return b.kind === "bot" && a.agentId === b.agentId;
		case "team":
			return b.kind === "team" && a.teamId === b.teamId;
		default: {
			a satisfies never;
			return false;
		}
	}
}

export function parseDirectChatAddress(
	text: string,
	knownBotIds: ReadonlySet<string>,
	knownTeamIds: ReadonlySet<string>,
): { readonly target: ActiveChatTarget; readonly body: string } | undefined {
	const trimmed = text.trimStart();
	if (!trimmed.startsWith("@")) {
		return undefined;
	}
	const match = trimmed.match(/^@(\S+)\s+([\s\S]+)$/);
	if (!match) {
		return undefined;
	}
	const rawTarget = match[1];
	const body = match[2].trim();
	if (body.length === 0) {
		return undefined;
	}

	if (rawTarget === "root" || rawTarget === "brain") {
		return { target: { kind: "root" }, body };
	}

	if (rawTarget.startsWith("team:")) {
		const teamId = rawTarget.slice(5);
		if (!teamId || !BOT_OR_TEAM_ID_REGEX.test(teamId)) {
			return undefined;
		}
		return { target: { kind: "team", teamId }, body };
	}

	if (rawTarget.startsWith("bot:")) {
		const agentId = rawTarget.slice(4);
		if (!agentId || !BOT_OR_TEAM_ID_REGEX.test(agentId)) {
			return undefined;
		}
		return { target: { kind: "bot", agentId }, body };
	}

	if (knownTeamIds.has(rawTarget)) {
		return { target: { kind: "team", teamId: rawTarget }, body };
	}

	if (knownBotIds.has(rawTarget)) {
		return { target: { kind: "bot", agentId: rawTarget }, body };
	}

	return undefined;
}
