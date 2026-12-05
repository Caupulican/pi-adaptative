/** Delivery identities and bounded in-flight receipts shared by live and held pi-chat messages. */
import { createHash } from "node:crypto";
import { MAX_REMEMBERED_MESSAGES } from "./constants.ts";

export type IncomingOutcome = { failed: boolean; reply?: string };

export function incomingChatTurnRef(sender: string, id: string): string {
	return `pi-chat:${createHash("sha256")
		.update(JSON.stringify([sender, id]))
		.digest("hex")}`;
}

type IncomingReceipt = { readonly promise: Promise<IncomingOutcome>; outcome?: IncomingOutcome };

export class IncomingChatReceipts {
	private readonly receipts = new Map<string, IncomingReceipt>();

	clear(): void {
		this.receipts.clear();
	}

	receive(key: string, retryFailed: boolean, deliver: () => Promise<IncomingOutcome>): Promise<IncomingOutcome> {
		const previous = this.receipts.get(key);
		if (previous) {
			this.receipts.delete(key);
			if (!retryFailed || !previous.outcome?.failed) {
				this.receipts.set(key, previous);
				if (!retryFailed || previous.outcome) return previous.promise;
				return previous.promise.then((outcome) =>
					outcome.failed && this.receipts.get(key) === previous ? this.receive(key, true, deliver) : outcome,
				);
			}
		}
		if (this.receipts.size >= MAX_REMEMBERED_MESSAGES) {
			for (const [oldest, receipt] of this.receipts) {
				if (!receipt.outcome) continue;
				this.receipts.delete(oldest);
				break;
			}
			if (this.receipts.size >= MAX_REMEMBERED_MESSAGES) {
				return Promise.resolve({ failed: true, reply: "The session is already accepting too many peer messages." });
			}
		}

		const receipt: IncomingReceipt = {
			promise: Promise.resolve()
				.then(deliver)
				.catch((error: unknown) => ({
					failed: true,
					reply: error instanceof Error ? error.message : String(error),
				})),
		};
		this.receipts.set(key, receipt);
		void receipt.promise.then((outcome) => {
			receipt.outcome = outcome;
		});
		return receipt.promise;
	}
}
