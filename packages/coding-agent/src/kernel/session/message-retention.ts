/**
 * Retention budget for tool result details kept in long-lived process memory.
 *
 * Tool result details are UI/log metadata, not provider-visible content. Large
 * graph/search payloads can otherwise accumulate (live appends, session resume,
 * scrollback components) until the interactive Node process hits the V8 heap limit.
 */
export const MAX_RETAINED_TOOL_RESULT_DETAILS_BYTES = 32 * 1024;

export function estimateJsonLikeBytes(
	value: unknown,
	maxBytes: number,
	rejectAccessors = false,
): { bytes: number; exceeded: boolean } {
	if (maxBytes < 0) return { bytes: 0, exceeded: true };
	const seen = new WeakSet<object>();
	const pending: Generator<unknown, void>[] = [];
	let bytes = 0;
	const add = (amount: number): boolean => {
		bytes += amount;
		return bytes <= maxBytes;
	};
	const property = (holder: object, key: string): unknown => {
		if (!rejectAccessors) return (holder as Record<string, unknown>)[key];
		const field = Object.getOwnPropertyDescriptor(holder, key);
		if (field && !("value" in field)) add(maxBytes + 1);
		return field && "value" in field ? field.value : undefined;
	};
	function* children(objectValue: object): Generator<unknown, void> {
		if (Array.isArray(objectValue)) {
			for (let index = 0; index < objectValue.length; index++) {
				if (index > 0 && !add(1)) return;
				yield rejectAccessors ? property(objectValue, String(index)) : objectValue[index];
			}
			return;
		}

		let first = true;
		for (const key in objectValue) {
			if (!Object.hasOwn(objectValue, key)) continue;
			if (!add((first ? 0 : 1) + key.length * 4 + 3)) return;
			first = false;
			yield property(objectValue, key);
		}
	}

	const account = (current: unknown): void => {
		if (current === null) add(4);
		else if (current === undefined) add(9);
		else if (typeof current === "string") add(current.length * 4 + 2);
		else if (typeof current === "number") add(24);
		else if (typeof current === "boolean") add(current ? 4 : 5);
		else if (typeof current === "bigint") add(current.toString().length + 2);
		else if (typeof current === "symbol" || typeof current === "function") add(12);
		else if (typeof current !== "object") add(8);
		else if (seen.has(current)) add(20);
		else if (add(2)) {
			seen.add(current);
			pending.push(children(current));
		}
	};

	account(value);
	while (bytes <= maxBytes && pending.length > 0) {
		const next = pending[pending.length - 1].next();
		if (next.done) pending.pop();
		else account(next.value);
	}
	return { bytes, exceeded: bytes > maxBytes };
}

/**
 * Retention budget for tool result details kept by live TUI scrollback components.
 *
 * Larger than the session budget so deliberately bounded display payloads (e.g. the
 * bash tool's 50KB/2000-line output window) keep their designed expanded view, while
 * pathological multi-megabyte payloads still get stubbed.
 */
export const MAX_TUI_RETAINED_DETAILS_BYTES = 128 * 1024;

/** Tool-result `details` key marking a history read result: recalled evidence, never captured again as history. */
export const RECALLED_HISTORY_DETAIL_KEY = "transcriptRecall";

/**
 * Tool-result `details` key listing the rule hooks whose text the result delivered (`string[]` of rule ids). The
 * host writes it where it appends the rule block, and the delivered-once check reads it before any text.
 */
export const RULE_IDS_DETAIL_KEY = "piRuleIds";

/** Whether a tool's own details carry the recalled-history marker; read before any rebuild replaces them. */
export function hasRecalledHistoryMarker(details: unknown): boolean {
	if (!details || typeof details !== "object") return false;
	const descriptor = Object.getOwnPropertyDescriptor(details, RECALLED_HISTORY_DETAIL_KEY);
	return descriptor !== undefined && "value" in descriptor && descriptor.value === true;
}

/**
 * Details keys that are receipts: small mechanical facts about what the tool did (a test verification,
 * the checks a goal completion reran) that consumers read after the result is retained, such as the
 * end-of-turn claim check. The stub keeps them; dropping one turns a proven claim into an unproven one.
 * The recalled-history marker is one too: dropping it would let history capture index its own recall.
 * So are the delivered rule ids: dropping them would deliver the same rule again into a context that holds it.
 * And the failure-memory record and the engine invocation receipt: recovery gating, resume and failure
 * statistics classify a result by them, so an oversized failed result must stay a counted failure.
 * And the proof sheets a goal completion, a worker handoff or a plan result carries: the review gauge and the owner's
 * quiz read them back from the branch. And the stakes the host read from a python script: the proof sheet of its call
 * reads them, and a stub without them would rate the script unread. A Code Mode report also
 * carries settled file-change evidence independent of the parent invocation's outcome.
 * Packed artifact handles keep the original result's evidence available after the details are stubbed.
 */
export const RETAINED_RECEIPT_DETAIL_KEYS = [
	"piVerification",
	"piReceipts",
	RECALLED_HISTORY_DETAIL_KEY,
	RULE_IDS_DETAIL_KEY,
	"piToolFailureMemory",
	"piToolInvocation",
	"proofSheet",
	"scriptStakes",
	"codeMode",
	"toolBridge",
	"kind",
	"readOnlyExecute",
	"settledMutations",
	"artifactId",
	"artifactIds",
] as const;
const MAX_RETAINED_RECEIPT_BYTES = 4 * 1024;
/**
 * Per-key budgets above the default, in the units of `estimateJsonLikeBytes` (four bytes per string character).
 * A failure-memory record is bounded by construction: tool name, failure key, operation, diagnostic, note,
 * evidence, correction, output signature and failure code total about 3.2K characters (evidence alone is 1.6K),
 * so 16K covers the largest legal record with its keys. A larger value is not a legal record and is dropped.
 */
const RETAINED_RECEIPT_BYTE_BUDGETS: Readonly<Record<string, number>> = {
	piToolFailureMemory: 16 * 1024,
	// Proof sheets are bounded by construction: lists of at most 8 lines of 120 characters per sheet, and one text of
	// 6 KiB, or 24 KiB shared across the up to 8 sheets of a batched worker handoff; that worst case fits this budget.
	proofSheet: 512 * 1024,
	codeMode: MAX_RETAINED_TOOL_RESULT_DETAILS_BYTES,
	toolBridge: MAX_RETAINED_TOOL_RESULT_DETAILS_BYTES,
};

/** Replace oversized details on any retained holder with a small truncation stub that keeps its receipts. */
export function compactRetainedDetails(
	holder: { details?: unknown },
	maxBytes = MAX_RETAINED_TOOL_RESULT_DETAILS_BYTES,
): void {
	if (holder.details === undefined) return;
	const estimate = estimateJsonLikeBytes(holder.details, maxBytes);
	if (!estimate.exceeded) return;
	const stub: Record<string, unknown> = {
		piToolResultDetailsTruncated: true,
		reason: "Tool result details exceeded retention budget; model-visible content was retained.",
		minimumBytes: estimate.bytes,
		maxRetainedBytes: maxBytes,
	};
	if (holder.details && typeof holder.details === "object") {
		for (const key of RETAINED_RECEIPT_DETAIL_KEYS) {
			const descriptor = Object.getOwnPropertyDescriptor(holder.details, key);
			if (!descriptor || !("value" in descriptor)) continue;
			const receiptBudget = RETAINED_RECEIPT_BYTE_BUDGETS[key] ?? MAX_RETAINED_RECEIPT_BYTES;
			if (estimateJsonLikeBytes(descriptor.value, receiptBudget).exceeded) continue;
			// The same descriptor: an executor-owned receipt stays as immutable as it was written.
			Object.defineProperty(stub, key, descriptor);
		}
	}
	holder.details = stub;
}

/** Replace oversized tool result details with a small truncation stub. No-op for other roles. */
export function compactToolResultDetailsForRetention(message: { role: string; details?: unknown }): void {
	if (message.role !== "toolResult") return;
	compactRetainedDetails(message);
}
