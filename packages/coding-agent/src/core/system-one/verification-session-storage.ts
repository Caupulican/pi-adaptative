import { isDeepStrictEqual } from "node:util";
import type { SessionManager } from "../../kernel/node.ts";
import type { CustomEntry } from "../../kernel/session/session-entries.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import {
	normalizeSnapshot,
	type SemanticVerificationSnapshot,
	VERIFICATION_OBLIGATIONS_CUSTOM_TYPE,
	type VerificationStoragePort,
} from "./verification-obligations.ts";

/** A checkpoint and at most 255 deltas bound cold reconstruction to 256 records. */
const MAX_DELTA_DEPTH = 255;

interface VerificationDelta {
	version: 2;
	branchKey: string;
	baseEntryId: string;
	depth: number;
	sequence: number;
	evidenceRevision: number;
	obligations?: SemanticVerificationSnapshot["obligations"];
	judgedTokens?: SemanticVerificationSnapshot["judgedTokens"];
	reportRegistrations?: SemanticVerificationSnapshot["reportRegistrations"];
	/** Exact resulting receipt order. Omitted when unchanged from previous snapshot. */
	receiptIds?: string[];
	/** Only new or changed receipt bodies. */
	receipts: SemanticVerificationSnapshot["receipts"];
}

interface DecodedDelta {
	branchKey: string;
	baseEntryId: string;
	depth: number;
	sequence: number;
	evidenceRevision: number;
	obligations?: SemanticVerificationSnapshot["obligations"];
	judgedTokens?: SemanticVerificationSnapshot["judgedTokens"];
	reportRegistrations?: SemanticVerificationSnapshot["reportRegistrations"];
	receiptIds?: string[];
	receipts: unknown[];
}

interface CachedSnapshot {
	manager: SessionManager;
	entry: CustomEntry;
	snapshot: SemanticVerificationSnapshot;
	depth: number;
}

function invalidDelta(): never {
	throw new Error("Invalid semantic verification delta; refusing to replace durable state.");
}

function decodeDelta(value: unknown): DecodedDelta {
	if (
		!isPlainRecord(value) ||
		value.version !== 2 ||
		typeof value.branchKey !== "string" ||
		typeof value.baseEntryId !== "string" ||
		value.baseEntryId.length === 0 ||
		typeof value.depth !== "number" ||
		!Number.isSafeInteger(value.depth) ||
		value.depth < 1 ||
		value.depth > MAX_DELTA_DEPTH ||
		typeof value.sequence !== "number" ||
		!Number.isSafeInteger(value.sequence) ||
		value.sequence < 0 ||
		typeof value.evidenceRevision !== "number" ||
		!Number.isSafeInteger(value.evidenceRevision) ||
		value.evidenceRevision < 0 ||
		value.evidenceRevision > value.sequence ||
		!Array.isArray(value.receipts)
	) {
		return invalidDelta();
	}
	if (value.receiptIds !== undefined) {
		if (
			!Array.isArray(value.receiptIds) ||
			!value.receiptIds.every((id) => typeof id === "string") ||
			new Set(value.receiptIds).size !== value.receiptIds.length
		) {
			return invalidDelta();
		}
	}
	if (value.obligations !== undefined && !Array.isArray(value.obligations)) return invalidDelta();
	if (value.judgedTokens !== undefined && !Array.isArray(value.judgedTokens)) return invalidDelta();
	if (value.reportRegistrations !== undefined && !Array.isArray(value.reportRegistrations)) return invalidDelta();
	const changedIds = new Set<string>();
	for (const receipt of value.receipts) {
		if (!isPlainRecord(receipt) || typeof receipt.id !== "string" || changedIds.has(receipt.id)) {
			return invalidDelta();
		}
		changedIds.add(receipt.id);
		if (value.receiptIds !== undefined && !value.receiptIds.includes(receipt.id)) return invalidDelta();
	}
	return {
		branchKey: value.branchKey,
		baseEntryId: value.baseEntryId,
		depth: value.depth,
		sequence: value.sequence,
		evidenceRevision: value.evidenceRevision,
		...(value.obligations !== undefined
			? { obligations: value.obligations as SemanticVerificationSnapshot["obligations"] }
			: {}),
		...(value.judgedTokens !== undefined
			? { judgedTokens: value.judgedTokens as SemanticVerificationSnapshot["judgedTokens"] }
			: {}),
		...(value.reportRegistrations !== undefined
			? { reportRegistrations: value.reportRegistrations as SemanticVerificationSnapshot["reportRegistrations"] }
			: {}),
		...(value.receiptIds !== undefined ? { receiptIds: value.receiptIds as string[] } : {}),
		receipts: value.receipts,
	};
}

/**
 * Session-journal adapter. Full v1 checkpoints remain readable; v2 deltas omit unchanged
 * obligations, judgedTokens, reportRegistrations, receiptIds, and retained receipt bodies after
 * every tool call. The tracker still reads and writes complete validated snapshots.
 * Old readers reject version 2 rather than silently dropping an active verification obligation.
 */
export function createSessionVerificationStorage(getManager: () => SessionManager): VerificationStoragePort {
	let cached: CachedSnapshot | undefined;
	const readLatest = (manager: SessionManager): CachedSnapshot | undefined => {
		const entry = manager.getLatestCustomEntryOnBranch(VERIFICATION_OBLIGATIONS_CUSTOM_TYPE);
		if (entry === undefined) {
			cached = undefined;
			return undefined;
		}
		// Reload and branch replacement can preserve IDs while replacing their entry objects.
		if (cached?.manager === manager && cached.entry === entry) return cached;
		const deltas: DecodedDelta[] = [];
		let checkpoint = entry;
		while (isPlainRecord(checkpoint.data) && checkpoint.data.version === 2) {
			if (deltas.length >= MAX_DELTA_DEPTH) return invalidDelta();
			const delta = decodeDelta(checkpoint.data);
			// Undefined would restart lookup at the current leaf, so a null parent is explicitly invalid.
			if (checkpoint.parentId === null) return invalidDelta();
			const previous = manager.getLatestCustomEntryOnBranch(
				VERIFICATION_OBLIGATIONS_CUSTOM_TYPE,
				checkpoint.parentId,
			);
			if (previous === undefined || previous.id !== delta.baseEntryId) return invalidDelta();
			deltas.push(delta);
			checkpoint = previous;
		}
		if (!isPlainRecord(checkpoint.data) || typeof checkpoint.data.branchKey !== "string") {
			return invalidDelta();
		}
		let snapshot = normalizeSnapshot(checkpoint.data, checkpoint.data.branchKey);
		let depth = 0;
		for (const delta of deltas.reverse()) {
			if (
				delta.branchKey !== snapshot.branchKey ||
				delta.sequence !== snapshot.sequence + 1 ||
				delta.evidenceRevision < snapshot.evidenceRevision ||
				delta.evidenceRevision > snapshot.evidenceRevision + 1 ||
				delta.depth !== depth + 1
			) {
				return invalidDelta();
			}
			const receiptIds = delta.receiptIds ?? snapshot.receipts.map((receipt) => receipt.id);
			const receipts = new Map<string, unknown>(snapshot.receipts.map((receipt) => [receipt.id, receipt]));
			for (const receipt of delta.receipts) {
				const id = (receipt as { id: string }).id;
				if (!receiptIds.includes(id)) return invalidDelta();
				receipts.set(id, receipt);
			}
			const ordered = receiptIds.map((id) => {
				const receipt = receipts.get(id);
				if (receipt === undefined) return invalidDelta();
				return receipt;
			});
			snapshot = normalizeSnapshot(
				{
					version: 1,
					branchKey: delta.branchKey,
					sequence: delta.sequence,
					evidenceRevision: delta.evidenceRevision,
					obligations: delta.obligations ?? snapshot.obligations,
					judgedTokens: delta.judgedTokens ?? snapshot.judgedTokens,
					reportRegistrations: delta.reportRegistrations ?? snapshot.reportRegistrations,
					receipts: ordered,
				},
				delta.branchKey,
			);
			depth = delta.depth;
		}
		cached = { manager, entry, snapshot, depth };
		return cached;
	};
	return {
		getBranchKey: () => getManager().getSessionId(),
		getInheritedBranchKeys: () => getManager().getSessionLineageIds().slice(1),
		getReceiverId: () => getManager().getSessionId(),
		readRecords: (branch) => {
			const manager = getManager();
			if (manager.getSessionId() !== branch) throw new Error("Verification session changed");
			return readLatest(manager)?.snapshot;
		},
		appendRecord: (branch, record) => {
			const manager = getManager();
			if (manager.getSessionId() !== branch) throw new Error("Verification session changed");
			const snapshot = normalizeSnapshot(record, branch);
			const previous = readLatest(manager);
			if (previous && snapshot.sequence !== previous.snapshot.sequence + 1) return invalidDelta();
			let data: SemanticVerificationSnapshot | VerificationDelta = snapshot;
			let depth = 0;
			if (previous && previous.snapshot.branchKey === branch && previous.depth < MAX_DELTA_DEPTH) {
				const prev = previous.snapshot;
				const prevReceipts = new Map(prev.receipts.map((receipt) => [receipt.id, receipt]));
				const prevReceiptIds = prev.receipts.map((receipt) => receipt.id);
				const nextReceiptIds = snapshot.receipts.map((receipt) => receipt.id);
				depth = previous.depth + 1;
				data = {
					version: 2,
					branchKey: snapshot.branchKey,
					baseEntryId: previous.entry.id,
					depth,
					sequence: snapshot.sequence,
					evidenceRevision: snapshot.evidenceRevision,
					...(!isDeepStrictEqual(snapshot.obligations, prev.obligations)
						? { obligations: snapshot.obligations }
						: {}),
					...(!isDeepStrictEqual(snapshot.judgedTokens, prev.judgedTokens)
						? { judgedTokens: snapshot.judgedTokens }
						: {}),
					...(!isDeepStrictEqual(snapshot.reportRegistrations ?? [], prev.reportRegistrations ?? [])
						? { reportRegistrations: snapshot.reportRegistrations }
						: {}),
					...(!isDeepStrictEqual(nextReceiptIds, prevReceiptIds) ? { receiptIds: nextReceiptIds } : {}),
					receipts: snapshot.receipts.filter(
						(receipt) => !isDeepStrictEqual(prevReceipts.get(receipt.id), receipt),
					),
				};
			}
			const id = manager.appendCustomEntry(VERIFICATION_OBLIGATIONS_CUSTOM_TYPE, data);
			const entry = manager.getEntry(id);
			cached =
				getManager() === manager && manager.getSessionId() === branch && entry?.type === "custom"
					? { manager, entry, snapshot, depth }
					: undefined;
		},
	};
}
