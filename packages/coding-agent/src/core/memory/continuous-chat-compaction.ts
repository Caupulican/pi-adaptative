/** Provider-neutral coordinator that builds one node of the permanent chat's summary tree. */

import { harnessLog } from "../../kernel/harness-log.ts";
import { providerAdmissionRefusalOf } from "../../kernel/provider-admission-refusal.ts";
import { safeErrorMessage } from "../../kernel/types.ts";
import { utf8PrefixByBytes } from "../../kernel/utils/bounded-value.ts";
import type { ContinuousChatViewCache } from "./continuous-chat-cache.ts";
import type { ContinuousChatRecord } from "./continuous-chat-contracts.ts";
import {
	renderContinuousChatLeafTask,
	renderContinuousChatMergeTask,
	renderContinuousChatOverlengthCorrection,
} from "./continuous-chat-prompt.ts";
import type { ContinuousChatSummaryAdmission } from "./continuous-chat-summary-demand.ts";
import {
	buildContinuousChatLeafWithoutCall,
	clipUtf8SingleLine,
	mergeToolEvidence,
} from "./continuous-chat-tool-leaf.ts";
import {
	CONTINUOUS_CHAT_NODE_MAX_BYTES,
	CONTINUOUS_CHAT_NODE_TARGET_BYTES,
	type ContinuousChatNodeCoordinate,
	type ContinuousChatTreeNode,
	continuousChatNodeLabel,
	continuousChatParentCoordinate,
	createContinuousChatLeaf,
	createContinuousChatParent,
	createContinuousChatParentWithoutCall,
} from "./continuous-chat-tree.ts";

/** Model replies allowed for one node, including the first. */
export const CONTINUOUS_CHAT_COMPACTION_MAX_REPLIES = 3;

/** The cache-stable prefix of a compaction call: the turns' system prompt and tools, then the chat view. */
export interface ContinuousChatCompactionPrefix {
	systemPrompt: string;
	tools: readonly ContinuousChatStableToolDefinition[];
	view: string;
	viewCache: ContinuousChatViewCache;
}

/** Provider-neutral declaration projected from the exact foreground tool set accepted for this chat. */
export interface ContinuousChatStableToolDefinition {
	name: string;
	description: string;
	parameters: unknown;
}

/**
 * One request of a node's build. `task` is the node's original task and is the same in every request. `correction` is
 * only the latest overlength note, absent from the first request: earlier replies and earlier notes are never replayed.
 */
export interface ContinuousChatCompactionRequest {
	task: string;
	correction?: string;
}

/** One open node build. Each send is an independent request over the node's frozen view and task, resolved with the model's plain-text reply. */
export interface ContinuousChatCompactionConversation {
	/** An adapter that reserves per provider attempt returns the same admission here. Otherwise each send spends one. */
	readonly physicalAdmission?: ContinuousChatSummaryAdmission;
	send(request: ContinuousChatCompactionRequest, signal?: AbortSignal): Promise<string>;
}

/** A reason new compactions wait: the owner's words, and how long until the reason may have lifted (the runtime wakes then). */
export interface ContinuousChatDispatchHold {
	readonly message: string;
	readonly reasons: readonly ("spend" | "provider" | "accounting" | "configuration" | "in-flight")[];
	readonly retryInMs: number;
}

/** A request was withheld by the summary accounting circuit; its work remains eligible. */
export class ContinuousChatAccountingHold extends Error {
	constructor(cause?: unknown) {
		super("Memory summaries wait for response usage accounting to recover.", { cause });
		this.name = "ContinuousChatAccountingHold";
	}
}

/**
 * Provider-neutral model port. The tools in the prefix exist only for cache identity: an adapter MUST throw
 * rather than execute a tool call, because a reply is plain text.
 */
export interface ContinuousChatCompactionPort {
	/** Stable summary configuration identity; changes permit retrying exhausted output failures. */
	recoveryKey?(): string | undefined;
	/** Why model-backed compaction is held and when the hold may lift, or undefined. */
	dispatchHold?(): ContinuousChatDispatchHold | undefined;
	/** The node the conversation builds names its paid spend, so every reply's usage is attributable to it. */
	open(
		prefix: ContinuousChatCompactionPrefix,
		target: ContinuousChatNodeCoordinate,
		closing?: AbortSignal,
		admission?: ContinuousChatSummaryAdmission,
	): ContinuousChatCompactionConversation;
}

/** The durable tree a compaction reads from and appends to. ContinuousChatStore satisfies it structurally. */
export interface ContinuousChatCompactionSink {
	readNode(coordinate: ContinuousChatNodeCoordinate): Promise<ContinuousChatTreeNode | undefined>;
	/** Resolves false when an identical node already exists. */
	appendNode(node: ContinuousChatTreeNode): Promise<boolean>;
}

/** The node to build: a message leaf, or two adjacent aligned siblings merged into their parent. */
export type ContinuousChatCompactionTarget =
	| { kind: "leaf"; record: ContinuousChatRecord }
	| { kind: "merge"; left: ContinuousChatTreeNode; right: ContinuousChatTreeNode };

/** Local classification and eventual construction must read identical evidence. Never infer a tool from its text. */
export async function readContinuousChatTarget(
	item: ContinuousChatNodeCoordinate,
	readNode: ContinuousChatCompactionSink["readNode"],
	readRecord: (id: number) => Promise<ContinuousChatRecord | undefined>,
): Promise<ContinuousChatCompactionTarget> {
	const recordAt = async (id: number) => {
		const record = await readRecord(id);
		if (!record || record.id !== id) throw new Error(`Continuous-chat message ${id} is not logged.`);
		return record;
	};
	if (item.level === 0) return { kind: "leaf", record: await recordAt(item.ordinal) };
	const child = async (ordinal: number) => {
		const node = await readNode({ level: item.level - 1, ordinal });
		if (!node) throw new Error(`Continuous-chat children of ${continuousChatNodeLabel(item)} are not built.`);
		// Legacy leaves can be verified by one indexed record each. Unknown parents never trigger a subtree scan.
		return node.level === 0 && node.toolOnly === undefined
			? createContinuousChatLeaf(await recordAt(ordinal), node.text)
			: node;
	};
	return { kind: "merge", left: await child(item.ordinal * 2), right: await child(item.ordinal * 2 + 1) };
}

/** One compaction request. Its causal view ends before a leaf target or at a merge target's last message. */
export interface ContinuousChatCompactionJob {
	target: ContinuousChatCompactionTarget;
	/** Every physical provider attempt, including transport retries, must reserve from the same turn. */
	admission?: ContinuousChatSummaryAdmission;
	prefix: ContinuousChatCompactionPrefix | (() => Promise<ContinuousChatCompactionPrefix | undefined>);
	signal?: AbortSignal;
	/**
	 * Aborts when the run's owner closes: its port admits no further request, while a request already admitted still
	 * completes. A port error raised after it is a cancellation, like one raised after `signal`.
	 */
	closing?: AbortSignal;
}

/**
 * Why a run failed. A reply that stays over the node maximum is not a failure: the coordinator cuts it to fit. A sink
 * error may follow partial publication; the store reconciles before abandoning work.
 */
export type ContinuousChatCompactionFailureReason = "empty-reply" | "port-error" | "sink-error";

/** Ends a summary the coordinator had to cut; it counts in the byte budget. */
const CUT_MARK = "\u2026";

/**
 * The longest prefix of `text` that fits `maxBytes` with the cut mark appended, ending at a whole-word boundary when
 * the text has one inside the budget, UTF-8 safe, with the clause punctuation and spaces before the cut dropped. A
 * single token longer than the budget is cut inside the token, at a code point.
 */
export function cutContinuousChatToFit(text: string, maxBytes: number): string {
	const fitted = utf8PrefixByBytes(text, maxBytes - Buffer.byteLength(CUT_MARK, "utf8"), "source");
	let head = fitted;
	const endsAtWord = fitted.length === text.length || /\s/u.test(text.charAt(fitted.length)) || /\s$/u.test(fitted);
	if (!endsAtWord) {
		const boundary = fitted.search(/\s\S*$/u);
		if (boundary > 0) head = fitted.slice(0, boundary);
	}
	return `${head.replace(/[\s,;:]+$/u, "")}${CUT_MARK}`;
}

interface ContinuousChatCompactionCandidate {
	text: string;
	bytes: number;
}

/** `replies` counts the model replies received. `existing` is true when the sink already held the node. */
export type ContinuousChatCompactionOutcome =
	| { status: "published"; node: ContinuousChatTreeNode; replies: number; existing: boolean }
	| {
			status: "failed";
			reason: ContinuousChatCompactionFailureReason;
			replies: number;
			shortest?: ContinuousChatCompactionCandidate;
			message: string;
	  }
	| { status: "cancelled"; replies: number };

/**
 * Builds one tree node per run, from the cheapest source that fits: an existing node, the message leaf, the joined
 * children, or the model. Every model request carries the node's frozen view and task, plus only the latest overlength
 * note after a reply that was too long; a request never replays an earlier reply or note, so it is independent of the
 * run's history and a restarted node simply starts again. A reply up to the node maximum is published at once. After
 * three replies that all ran over, code cuts the shortest to the maximum at a word boundary and marks the cut, so
 * only an empty reply or a port error leaves a node unbuilt.
 */
export class ContinuousChatCompactionCoordinator {
	private readonly port: ContinuousChatCompactionPort;
	private readonly sink: ContinuousChatCompactionSink;

	constructor(port: ContinuousChatCompactionPort, sink: ContinuousChatCompactionSink) {
		this.port = port;
		this.sink = sink;
	}

	async run(job: ContinuousChatCompactionJob): Promise<ContinuousChatCompactionOutcome> {
		if (typeof job.prefix !== "function") assertChatPrefix(job.prefix);
		const coordinate = targetCoordinate(job.target);
		if (job.signal?.aborted) return { status: "cancelled", replies: 0 };
		let existing: ContinuousChatTreeNode | undefined;
		try {
			existing = await this.sink.readNode(coordinate);
		} catch (error) {
			return failure("sink-error", 0, safeErrorMessage(error, "Continuous-chat node read failed."));
		}
		if (existing !== undefined) return { status: "published", node: existing, replies: 0, existing: true };
		const node = continuousChatNoCallNode(job.target);
		if (node !== undefined) return this.publish(job.signal, node, 0);
		return this.compose(job);
	}

	private async compose(job: ContinuousChatCompactionJob): Promise<ContinuousChatCompactionOutcome> {
		const { target, signal, closing, admission } = job;
		const held = () => signal?.aborted || closing?.aborted || this.port.dispatchHold?.();
		if (held()) return { status: "cancelled", replies: 0 };
		const prefix = typeof job.prefix === "function" ? await job.prefix() : job.prefix;
		if (prefix === undefined || held()) return { status: "cancelled", replies: 0 };
		assertChatPrefix(prefix);
		let conversation: ContinuousChatCompactionConversation;
		try {
			conversation = this.port.open(prefix, targetCoordinate(target), closing, admission);
		} catch (error) {
			return portFailure(job, 0, error);
		}
		const task =
			target.kind === "leaf"
				? renderContinuousChatLeafTask(target.record)
				: renderContinuousChatMergeTask(target.left, target.right);
		let correction: string | undefined;
		let replies = 0;
		let shortest: ContinuousChatCompactionCandidate | undefined;
		while (replies < CONTINUOUS_CHAT_COMPACTION_MAX_REPLIES) {
			// A completed reply is still useful when another correction must wait. Only a port that explicitly
			// meters this job's physical requests may defer its reservation beyond send.
			if (
				held() ||
				(admission && !(conversation.physicalAdmission === admission ? admission.available() : admission.reserve()))
			) {
				if (shortest) break;
				return { status: "cancelled", replies };
			}
			let reply: string;
			try {
				reply = await conversation.send(correction === undefined ? { task } : { task, correction }, signal);
			} catch (error) {
				// The allowance can expire while a correction waits for physical admission.
				if (shortest && admission && !admission.available() && error instanceof ContinuousChatAccountingHold) break;
				return portFailure(job, replies, error, shortest);
			}
			replies++;
			if (signal?.aborted) return { status: "cancelled", replies };
			const candidate = reply.trim();
			if (candidate.length === 0) return failure("empty-reply", replies, "Compaction reply was empty.", shortest);
			const bytes = Buffer.byteLength(candidate, "utf8");
			if (shortest === undefined || bytes < shortest.bytes) shortest = { text: candidate, bytes };
			// The bound is the node maximum: a reply a few bytes over the target is a complete line, and asking again for it
			// buys another paid reply for no information.
			if (bytes <= CONTINUOUS_CHAT_NODE_MAX_BYTES) {
				const node =
					target.kind === "leaf"
						? createContinuousChatLeaf(target.record, candidate)
						: createContinuousChatParent(target.left, target.right, candidate);
				return this.publish(signal, node, replies, shortest);
			}
			correction = renderContinuousChatOverlengthCorrection(candidate);
		}
		if (shortest === undefined) return failure("empty-reply", replies, "Compaction produced no candidate.");
		// Every available reply was over the maximum (a shorter one would have been published). Code ends the node: the shortest
		// reply is cut at a word boundary and marked, so a model that cannot hold the limit never leaves a node unbuilt.
		const text = cutContinuousChatToFit(shortest.text, CONTINUOUS_CHAT_NODE_MAX_BYTES);
		harnessLog.info("memory", "chat summary cut to fit", {
			replies,
			originalBytes: shortest.bytes,
			cutBytes: Buffer.byteLength(text, "utf8"),
			maxBytes: CONTINUOUS_CHAT_NODE_MAX_BYTES,
		});
		const node =
			target.kind === "leaf"
				? createContinuousChatLeaf(target.record, text)
				: createContinuousChatParent(target.left, target.right, text);
		return this.publish(signal, node, replies, shortest);
	}

	private async publish(
		signal: AbortSignal | undefined,
		node: ContinuousChatTreeNode,
		replies: number,
		shortest?: ContinuousChatCompactionCandidate,
	): Promise<ContinuousChatCompactionOutcome> {
		if (signal?.aborted) return { status: "cancelled", replies };
		let appended: boolean;
		try {
			appended = await this.sink.appendNode(node);
		} catch (error) {
			const message = safeErrorMessage(error, "Continuous-chat node append failed.");
			return failure("sink-error", replies, message, shortest);
		}
		return { status: "published", node, replies, existing: !appended };
	}
}

function assertChatPrefix(prefix: ContinuousChatCompactionPrefix): void {
	if (!prefix.view.startsWith("<chat>") || !prefix.view.endsWith("</chat>")) {
		throw new TypeError("Continuous-chat compaction view must be a <chat> block.");
	}
}

function targetCoordinate(target: ContinuousChatCompactionTarget): ContinuousChatNodeCoordinate {
	if (target.kind === "leaf") return { level: 0, ordinal: target.record.id };
	const coordinate = continuousChatParentCoordinate(target.left, target.right);
	if (coordinate === undefined) {
		throw new TypeError("Continuous-chat merge children must be adjacent aligned siblings.");
	}
	return coordinate;
}

function isLegacyNoteNodeText(text: string): boolean {
	const lines = text.split(/\r?\n/);
	return lines.length > 0 && lines.every((line) => line.startsWith("note: "));
}

/** Builds exact leaves and joins that fit, bounded tool evidence, and excerpts of imported notes without a model call. */
export function continuousChatNoCallNode(target: ContinuousChatCompactionTarget): ContinuousChatTreeNode | undefined {
	if (target.kind === "merge") {
		const exact = createContinuousChatParentWithoutCall(target.left, target.right);
		if (exact !== undefined) return exact;
		if (target.left.toolOnly && target.right.toolOnly) {
			return createContinuousChatParent(target.left, target.right, mergeToolEvidence(target.left, target.right));
		}
		if (isLegacyNoteNodeText(target.left.text) && isLegacyNoteNodeText(target.right.text)) {
			const halfBudget = Math.floor((CONTINUOUS_CHAT_NODE_TARGET_BYTES - 1) / 2);
			const merged = `${clipUtf8SingleLine(target.left.text, halfBudget)}\n${clipUtf8SingleLine(target.right.text, halfBudget)}`;
			return createContinuousChatParent(target.left, target.right, merged);
		}
		return undefined;
	}
	return buildContinuousChatLeafWithoutCall(target.record);
}

function failure(
	reason: ContinuousChatCompactionFailureReason,
	replies: number,
	message: string,
	shortest?: ContinuousChatCompactionCandidate,
): ContinuousChatCompactionOutcome {
	return { status: "failed", reason, replies, message, shortest };
}

/**
 * A port error raised after cancellation, or after the owner closed, is a cancellation: the caller stopped the run, or
 * its owner's port refused the next request, not the model.
 */
function portFailure(
	job: Pick<ContinuousChatCompactionJob, "signal" | "closing">,
	replies: number,
	error: unknown,
	shortest?: ContinuousChatCompactionCandidate,
): ContinuousChatCompactionOutcome {
	if (job.signal?.aborted || job.closing?.aborted) return { status: "cancelled", replies };
	// A provider that refused to admit the request is a wait, not a failed attempt: the claim is released and the adapter holds new claims until the provider can admit them.
	if (error instanceof ContinuousChatAccountingHold || providerAdmissionRefusalOf(error) !== undefined)
		return { status: "cancelled", replies };
	return failure("port-error", replies, safeErrorMessage(error, "Continuous-chat port failed."), shortest);
}
