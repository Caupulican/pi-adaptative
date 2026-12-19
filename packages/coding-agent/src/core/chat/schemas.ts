import { Type } from "typebox";

import { MAX_MESSAGE_ID_CHARS, MAX_TIMEOUT_MS, MESSAGE_ID_PATTERN } from "../../kernel/chat-constants.ts";

export const ListPeersParameters = Type.Object(
	{
		includeSelf: Type.Optional(Type.Boolean({ description: "Include this agent." })),
	},
	{ additionalProperties: false },
);

export const AgentSendParameters = Type.Object(
	{
		to: Type.Union([
			Type.String({ description: "Peer id, name or address, or '*' for a live-only broadcast when enabled." }),
			Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "One or more peer targets." }),
		]),
		message: Type.String({ minLength: 1, description: "Concise request or information for the peer agent." }),
		expectReply: Type.Optional(Type.Boolean({ description: "Wait for the peer's acknowledgement." })),
		timeoutMs: Type.Optional(
			Type.Number({
				maximum: MAX_TIMEOUT_MS,
				minimum: 1,
				description: "Acknowledgement wait timeout in milliseconds.",
			}),
		),
		messageId: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: MAX_MESSAGE_ID_CHARS,
				pattern: MESSAGE_ID_PATTERN.source,
				description:
					"Stable id for this send. Reuse the same id when retrying after a timeout so the peer receives it once.",
			}),
		),
		metadata: Type.Optional(
			Type.Record(Type.String(), Type.Unknown(), { description: "Optional small JSON object." }),
		),
	},
	{ additionalProperties: false },
);
