/** Exact binary summary tree used by the permanent ICM chat. */

import { isNonNegativeSafeInteger, isPlainRecord } from "../util/value-guards.ts";
import {
	type ContinuousChatRecord,
	continuousChatDay,
	continuousChatToolOutputLabel,
} from "./continuous-chat-contracts.ts";
import { continuousChatSummaryText } from "./continuous-chat-tool-output.ts";

/** Compaction target. After five corrections the reference keeps the shortest reply even if slightly over. */
export const CONTINUOUS_CHAT_NODE_TARGET_BYTES = 512;
/** Bounded interpretation of the reference's "a few bytes over is fine" exception. */
export const CONTINUOUS_CHAT_NODE_MAX_BYTES = CONTINUOUS_CHAT_NODE_TARGET_BYTES + 16;
export const CONTINUOUS_CHAT_TREE_SCHEMA_VERSION = 1;

export interface ContinuousChatNodeCoordinate {
	level: number;
	ordinal: number;
}

export interface ContinuousChatTreeNode extends ContinuousChatNodeCoordinate {
	schemaVersion: typeof CONTINUOUS_CHAT_TREE_SCHEMA_VERSION;
	text: string;
	size: number;
	date: string;
	children?: [ContinuousChatNodeCoordinate, ContinuousChatNodeCoordinate];
	/** Record projection used by this build; absent is the original generation zero. */
	projectionRevision?: number;
	/** Derived from the source kinds and propagated only through two known tool subtrees. Older nodes omit it. */
	toolOnly?: boolean;
}

export function continuousChatNodeMessageCount(level: number): number {
	if (!isNonNegativeSafeInteger(level) || level > 52) throw new RangeError("Invalid continuous-chat node level.");
	const count = 2 ** level;
	if (!Number.isSafeInteger(count)) throw new RangeError("Continuous-chat node coverage exceeds safe integers.");
	return count;
}

export function continuousChatNodeFirstMessage(coordinate: ContinuousChatNodeCoordinate): number {
	if (!isNonNegativeSafeInteger(coordinate.ordinal)) throw new RangeError("Invalid continuous-chat node ordinal.");
	const first = coordinate.ordinal * continuousChatNodeMessageCount(coordinate.level);
	if (!Number.isSafeInteger(first)) throw new RangeError("Continuous-chat node coordinate exceeds safe integers.");
	return first;
}

/** Exclusive end of the messages covered by the node, including a leaf's own message. */
export function continuousChatNodeEnd(coordinate: ContinuousChatNodeCoordinate): number {
	return continuousChatNodeFirstMessage(coordinate) + continuousChatNodeMessageCount(coordinate.level);
}

/**
 * The context endpoint that orders deferred work: a leaf is its own message, a parent is the message after its range. Work
 * is built in endpoint order, a merge before a leaf at a tie. The scheduler's indexes spell the same expression in SQL.
 */
export function continuousChatNodeContextEnd(coordinate: ContinuousChatNodeCoordinate): number {
	return coordinate.level === 0 ? continuousChatNodeFirstMessage(coordinate) : continuousChatNodeEnd(coordinate);
}

export function continuousChatNodeKey(coordinate: ContinuousChatNodeCoordinate): string {
	return `${coordinate.level}:${coordinate.ordinal}`;
}

export function continuousChatNodeLabel(coordinate: ContinuousChatNodeCoordinate): string {
	return `${continuousChatNodeFirstMessage(coordinate)}+${continuousChatNodeMessageCount(coordinate.level)}`;
}

export function continuousChatParentCoordinate(
	left: ContinuousChatNodeCoordinate,
	right: ContinuousChatNodeCoordinate,
): ContinuousChatNodeCoordinate | undefined {
	if (left.level !== right.level || left.ordinal % 2 !== 0 || right.ordinal !== left.ordinal + 1) return undefined;
	return { level: left.level + 1, ordinal: left.ordinal / 2 };
}

/** Model input for a message leaf. It is also the leaf itself when it already fits. */
export function renderContinuousChatLeaf(record: ContinuousChatRecord): string {
	return record.kind === "echo" && (record.toolClipping || record.toolOutput)
		? `echo: [${continuousChatToolOutputLabel(record)}] ${continuousChatSummaryText(record)}`
		: `${record.kind}: ${record.text}`;
}

export function createContinuousChatLeaf(record: ContinuousChatRecord, summary?: string): ContinuousChatTreeNode {
	const text = summary ?? renderContinuousChatLeaf(record);
	if (summary === undefined && Buffer.byteLength(text, "utf8") > CONTINUOUS_CHAT_NODE_MAX_BYTES) {
		throw new RangeError("An overlong message leaf requires a summary.");
	}
	return createContinuousChatTreeNode({
		level: 0,
		ordinal: record.id,
		text,
		date: record.date,
		toolOnly: record.kind === "tool" || record.kind === "echo",
	});
}

export function createContinuousChatParent(
	left: ContinuousChatTreeNode,
	right: ContinuousChatTreeNode,
	text: string,
): ContinuousChatTreeNode {
	const coordinate = continuousChatParentCoordinate(left, right);
	if (coordinate === undefined)
		throw new TypeError("Continuous-chat parent children must be adjacent aligned siblings.");
	return createContinuousChatTreeNode({
		...coordinate,
		text,
		date: left.date,
		toolOnly: left.toolOnly === true && right.toolOnly === true,
		children: [
			{ level: left.level, ordinal: left.ordinal },
			{ level: right.level, ordinal: right.ordinal },
		],
	});
}

/** Adjacent short child lines need no model call when their exact join still fits. */
export function createContinuousChatParentWithoutCall(
	left: ContinuousChatTreeNode,
	right: ContinuousChatTreeNode,
): ContinuousChatTreeNode | undefined {
	const text = `${left.text}\n${right.text}`;
	if (Buffer.byteLength(text, "utf8") > CONTINUOUS_CHAT_NODE_MAX_BYTES) return undefined;
	return createContinuousChatParent(left, right, text);
}

function createContinuousChatTreeNode(input: {
	level: number;
	ordinal: number;
	text: string;
	date: string;
	toolOnly: boolean;
	children?: [ContinuousChatNodeCoordinate, ContinuousChatNodeCoordinate];
}): ContinuousChatTreeNode {
	continuousChatNodeFirstMessage(input);
	continuousChatDay(input.date);
	const size = Buffer.byteLength(input.text, "utf8");
	if (size > CONTINUOUS_CHAT_NODE_MAX_BYTES) {
		throw new RangeError(`Continuous-chat node exceeds ${CONTINUOUS_CHAT_NODE_MAX_BYTES} UTF-8 bytes.`);
	}
	const node: ContinuousChatTreeNode = {
		schemaVersion: CONTINUOUS_CHAT_TREE_SCHEMA_VERSION,
		level: input.level,
		ordinal: input.ordinal,
		text: input.text,
		size,
		date: input.date,
		toolOnly: input.toolOnly,
	};
	if (input.children !== undefined) node.children = input.children;
	return node;
}

export function parseContinuousChatNodeCoordinate(value: unknown): ContinuousChatNodeCoordinate | undefined {
	if (!isPlainRecord(value) || !isNonNegativeSafeInteger(value.level) || !isNonNegativeSafeInteger(value.ordinal)) {
		return undefined;
	}
	const coordinate = { level: value.level, ordinal: value.ordinal };
	try {
		continuousChatNodeFirstMessage(coordinate);
	} catch {
		return undefined;
	}
	return coordinate;
}

export function parseContinuousChatTreeNode(value: unknown): ContinuousChatTreeNode | undefined {
	if (!isPlainRecord(value) || value.schemaVersion !== CONTINUOUS_CHAT_TREE_SCHEMA_VERSION) return undefined;
	const coordinate = parseContinuousChatNodeCoordinate(value);
	if (coordinate === undefined || typeof value.text !== "string" || typeof value.date !== "string") return undefined;
	try {
		continuousChatDay(value.date);
	} catch {
		return undefined;
	}
	if (!isNonNegativeSafeInteger(value.size) || Buffer.byteLength(value.text, "utf8") !== value.size) return undefined;
	if (value.size > CONTINUOUS_CHAT_NODE_MAX_BYTES) return undefined;
	if (value.projectionRevision !== undefined && !isNonNegativeSafeInteger(value.projectionRevision)) return undefined;
	if (value.toolOnly !== undefined && typeof value.toolOnly !== "boolean") return undefined;
	const node: ContinuousChatTreeNode = {
		schemaVersion: CONTINUOUS_CHAT_TREE_SCHEMA_VERSION,
		...coordinate,
		text: value.text,
		size: value.size,
		date: value.date,
		...(value.toolOnly === undefined ? {} : { toolOnly: value.toolOnly }),
		...(value.projectionRevision === undefined ? {} : { projectionRevision: value.projectionRevision as number }),
	};
	if (value.children !== undefined) {
		if (!Array.isArray(value.children) || value.children.length !== 2) return undefined;
		const left = parseContinuousChatNodeCoordinate(value.children[0]);
		const right = parseContinuousChatNodeCoordinate(value.children[1]);
		if (left === undefined || right === undefined) return undefined;
		const parent = continuousChatParentCoordinate(left, right);
		if (parent === undefined || parent.level !== node.level || parent.ordinal !== node.ordinal) return undefined;
		node.children = [left, right];
	} else if (node.level !== 0) {
		return undefined;
	}
	return node;
}

export function renderContinuousChatViewLine(node: ContinuousChatTreeNode, canZoom = true): string {
	const normalized = canZoom
		? node.text.replace(
				/^(echo: \d+ bytes(?: \(clipped from \d+ characters\))?), auto-summary: zoom for (?:the exact result|the retained record)\./gm,
				"$1, auto-summary: zoom for the retained record.",
			)
		: node.text.replace(
				/^(echo: \d+ bytes(?: \(clipped from \d+ characters\))?), auto-summary: zoom for (?:the exact result|the retained record)\./gm,
				"$1, auto-summary (retained record).",
			);
	return `${continuousChatNodeLabel(node)}|${normalized.replaceAll(/\r?\n/g, " ")}`;
}

/** Why a coordinate has no line of its own: a message is not summarized yet, or a run of summaries is not merged yet. */
export const CONTINUOUS_CHAT_NOT_SUMMARIZED = "not summarized yet";
export const CONTINUOUS_CHAT_NOT_MERGED = "not merged yet";

/** The line of a coordinate that has no node: the messages it covers, and how to open them (zoom). */
export function renderContinuousChatPendingLine(
	coordinate: ContinuousChatNodeCoordinate,
	reason: string,
	canZoom = true,
): string {
	return canZoom
		? `${continuousChatNodeLabel(coordinate)}|(${reason}: zoom it)`
		: `${continuousChatNodeLabel(coordinate)}|(${reason})`;
}

/** Bounded LRU cache for tree nodes and negative lookups of unbuilt node coordinates. */
export class ContinuousChatNodeCache {
	private readonly nodes = new Map<string, ContinuousChatTreeNode>();
	private readonly absent = new Set<string>();
	private readonly maxNodes: number;
	private readonly maxAbsent: number;
	private currentGeneration = 0;

	constructor(maxNodes: number, maxAbsent = maxNodes * 8) {
		this.maxNodes = maxNodes;
		this.maxAbsent = maxAbsent;
	}

	get generation(): number {
		return this.currentGeneration;
	}

	clear(): void {
		this.currentGeneration++;
		this.nodes.clear();
		this.absent.clear();
	}

	isAbsent(key: string): boolean {
		if (!this.absent.has(key)) return false;
		this.absent.delete(key);
		this.absent.add(key);
		return true;
	}

	get(key: string): ContinuousChatTreeNode | undefined {
		const cached = this.nodes.get(key);
		if (cached === undefined) return undefined;
		this.nodes.delete(key);
		this.nodes.set(key, cached);
		return cached;
	}

	delete(key: string): void {
		this.nodes.delete(key);
	}

	remember(key: string, node: ContinuousChatTreeNode, generation = this.currentGeneration): void {
		if (generation !== this.currentGeneration) return;
		this.absent.delete(key);
		this.nodes.delete(key);
		this.nodes.set(key, node);
		if (this.nodes.size <= this.maxNodes) return;
		const oldest = this.nodes.keys().next();
		if (!oldest.done) this.nodes.delete(oldest.value);
	}

	rememberAbsent(key: string, generation = this.currentGeneration): void {
		if (generation !== this.currentGeneration || this.nodes.has(key)) return;
		this.absent.delete(key);
		this.absent.add(key);
		if (this.absent.size <= this.maxAbsent) return;
		const oldest = this.absent.values().next();
		if (!oldest.done) this.absent.delete(oldest.value);
	}
}
