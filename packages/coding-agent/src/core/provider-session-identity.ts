/** Keep cache routing independent of a conversation's owner and its transport thread. */
import { randomUUID } from "node:crypto";
import { type Api, isCommandCodeCompatibleEndpoint, type Model, RequestAuthorityRefusedError } from "@caupulican/pi-ai";
import type { AgentStreamOptions } from "../kernel/index.ts";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import { domainSha256 } from "../kernel/utils/sha256.ts";
import type { IsolatedCompletionOptions } from "./agent-session-contracts.ts";

export const DEFAULT_ISOLATED_LANE_KIND = "isolated";

function laneAffinity(laneKind: string, model: Model<Api>, value: string): string {
	const digest = domainSha256("pi-lane-affinity-v1", laneKind, `${model.provider}/${model.id}`, value);
	return `lane:${laneKind}:${digest.slice(0, 32)}`;
}

const OWNER_PREFIX = "command-code-owner:";

function commandCodeSessionScope(ownerId: string): string {
	return OWNER_PREFIX + domainSha256("pi-command-code-session-v1", ownerId);
}

/** Only the trusted native handoff may recover the owner. Never attach a pending worker to a newly focused session. */
export function transportSessionOptions(
	model: Model<Api>,
	options: AgentStreamOptions | undefined,
	session: Pick<SessionManager, "getSessionId">,
): AgentStreamOptions | undefined {
	if (
		model.api !== "command-code-generate" ||
		!options?.transportSessionId ||
		!options.sessionId?.startsWith(OWNER_PREFIX)
	)
		return options;
	const ownerId = session.getSessionId();
	if (commandCodeSessionScope(ownerId) !== options.sessionId) {
		throw new RequestAuthorityRefusedError("Command Code session changed before the worker request could be sent");
	}
	return { ...options, sessionId: ownerId };
}

/** Resolve once for the entire call, including any child turns, retries and finalization. */
export function isolatedProviderSession(
	model: Model<Api>,
	ownerId: string,
	{
		conversationId,
		promptCacheKey,
		laneKind,
		systemPrompt,
	}: Pick<IsolatedCompletionOptions, "conversationId" | "promptCacheKey" | "laneKind" | "systemPrompt">,
) {
	const native = model.api === "command-code-generate";
	const affinity = promptCacheKey ?? laneAffinity(laneKind ?? DEFAULT_ISOLATED_LANE_KIND, model, systemPrompt);
	if (native || isCommandCodeCompatibleEndpoint(model.api, model.baseUrl)) {
		const thread = conversationId ? domainSha256("pi-command-code-thread-v1", ownerId, conversationId) : randomUUID();
		return {
			sessionId: native ? commandCodeSessionScope(ownerId) : thread,
			transportSessionId: thread,
			conversationId: conversationId ?? thread,
			promptCacheKey: affinity,
		};
	}
	return {
		sessionId: affinity,
		transportSessionId:
			promptCacheKey && conversationId ? laneAffinity("isolated-conversation", model, conversationId) : undefined,
		conversationId,
		promptCacheKey,
	};
}
