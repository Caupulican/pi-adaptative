/**
 * Sends one reply's parts through a channel transport, in order, and reports the digest of each part the transport accepts. A
 * caller keeps those digests: a draft send writes each one to the journal as it lands, and a live reply keeps them with the
 * draft it leaves when a part fails. A later send skips the leading parts of its split that match the kept digests.
 */

import { assertOutboxClaim, type OutboxClaim } from "../../kernel/outbox.ts";
import type { ChannelProvider } from "../gateways/channel-provider.ts";
import { digest } from "./channel-journal.ts";
import { attachChannelSendAuthorize, ChannelSendError, channelSendDisposition } from "./channel-transport.ts";

/** The conversation a reply's parts go to, and the id that names them to the transport. */
export interface ReplyPartsTarget {
	readonly conversationKey: string;
	readonly address: string;
	readonly id: string;
}

/** How many leading parts are already accepted: the recorded digests that match the first parts of this split, in order. */
export function acceptedPrefixLength(parts: readonly string[], accepted: readonly string[]): number {
	let skip = 0;
	while (skip < accepted.length && skip < parts.length && digest(parts[skip] ?? "") === accepted[skip]) skip++;
	return skip;
}

/**
 * Sends the parts the transport has not accepted yet. Requires an `OutboxClaim` capability token from
 * `claimThenEffect()`. `onAccepted` receives the digests of every part accepted so far, after each one. A part that
 * fails ends the send: when earlier parts were accepted, the error preserves the failing part's certainty (`"unsent"`
 * vs `"unknown"`) and says how many of the reply's parts went out.
 */
export async function sendReplyParts(
	provider: ChannelProvider,
	target: ReplyPartsTarget,
	parts: readonly string[],
	claim: OutboxClaim<unknown>,
	accepted: readonly string[] = [],
	onAccepted?: (digests: readonly string[]) => void,
	authorize?: () => boolean,
): Promise<void> {
	assertOutboxClaim(claim);
	const skip = acceptedPrefixLength(parts, accepted);
	let recorded = accepted.slice(0, skip);
	for (const [index, text] of parts.entries()) {
		if (index < skip) continue;
		try {
			await provider.send(
				attachChannelSendAuthorize(
					{
						conversationKey: target.conversationKey,
						address: target.address,
						text,
						kind: "message",
						eventId: `reply:${target.id}:${index + 1}/${parts.length}`,
						final: index === parts.length - 1,
					},
					authorize,
				),
			);
		} catch (error) {
			if (recorded.length === 0) throw error;
			const cause = error instanceof Error ? error.message : String(error);
			throw new ChannelSendError(
				`${recorded.length} of ${parts.length} parts were sent before this one failed; sending the draft again sends the rest. ${cause}`,
				channelSendDisposition(error),
				{ cause: error },
			);
		}
		recorded = [...recorded, digest(text)];
		onAccepted?.(recorded);
	}
}
