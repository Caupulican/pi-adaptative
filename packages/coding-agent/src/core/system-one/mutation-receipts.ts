/** In-memory witnesses for the original assistant calls that actually wrote files. */
import { currentToolCallBatch } from "../../kernel/tool-call-batch.ts";
import type { AgentToolCall } from "../../kernel/types.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import type { CodeDuplicateReview } from "./code-duplicates.ts";

const MAX_MUTATION_BYTES = 256 * 1024;

interface MutationReceipt {
	readonly fileKey: string;
	readonly before?: string;
	readonly after?: string;
	readonly confirmedDuplicates?: number;
}

// The kernel carries the original batch through execution on the invocation signal. Its calls
// survive tool-result redaction, while a transcript copy or a later reuse of a call id cannot match.
const receipts = new WeakMap<AgentToolCall, MutationReceipt>();

function originalCall(signal: AbortSignal | undefined, id: string): AgentToolCall | undefined {
	let match: AgentToolCall | undefined;
	for (const entry of currentToolCallBatch(signal) ?? []) {
		if (entry.type !== "toolCall" || entry.id !== id) continue;
		if (match) return undefined;
		match = entry;
	}
	return match;
}

/** Use the edit's open-handle bytes, before the adapter can change them. */
export function mutationPreimage(bytes: Uint8Array): string | undefined {
	return bytes.byteLength <= MAX_MUTATION_BYTES ? sha256Hex(bytes) : undefined;
}

function canonicalFilePath(absolutePath: string): string {
	return process.platform === "win32" || /^[A-Za-z]:[\\/]/.test(absolutePath)
		? absolutePath.toLowerCase()
		: absolutePath;
}

export function recordMutation(
	signal: AbortSignal | undefined,
	kind: "edit" | "write",
	id: string,
	absolutePath: string,
	content: { readonly digest: string | undefined; readonly byteLength: number },
	before?: string,
): void {
	const call = originalCall(signal, id);
	if (call?.name !== kind) return;
	receipts.set(call, {
		fileKey: sha256Hex(canonicalFilePath(absolutePath)),
		before,
		after: content.byteLength <= MAX_MUTATION_BYTES ? content.digest : undefined,
	});
}

/** Keep the existing model-facing note intact. Only decisive production findings are evidence. */
export function recordDuplicateReview(
	signal: AbortSignal | undefined,
	id: string,
	review: CodeDuplicateReview | undefined,
): string | undefined {
	if (!review) return undefined;
	const call = originalCall(signal, id);
	const receipt = call && receipts.get(call);
	if (call && receipt && review.confirmedProductionDuplicates > 0)
		receipts.set(call, { ...receipt, confirmedDuplicates: review.confirmedProductionDuplicates });
	return review.note;
}

/** Read only after checking the matching completed invocation receipt. */
export function settledMutationReceipt(call: AgentToolCall): MutationReceipt | undefined {
	return receipts.get(call);
}
