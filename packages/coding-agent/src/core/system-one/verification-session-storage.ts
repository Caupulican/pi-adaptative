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

interface ObligationChanges {
	removeIds?: string[];
	upsert?: SemanticVerificationSnapshot["obligations"];
}

interface VerificationDelta {
	version: 3;
	branchKey: string;
	baseEntryId: string;
	depth: number;
	sequence: number;
	evidenceRevision: number;
	obligations?: SemanticVerificationSnapshot["obligations"];
	obligationChanges?: ObligationChanges;
	judgedTokens?: SemanticVerificationSnapshot["judgedTokens"];
	reportRegistrations?: SemanticVerificationSnapshot["reportRegistrations"];
	/** Exact resulting receipt order (reorder or clear fallback). Omitted when compact or unchanged. */
	receiptIds?: string[];
	/** Removed receipt IDs for v3 compact order (retained order preserved, new bodies appended). */
	removedReceiptIds?: string[];
	/** Only new or changed receipt bodies. */
	receipts: SemanticVerificationSnapshot["receipts"];
}

interface DecodedDelta {
	version: 2 | 3;
	branchKey: string;
	baseEntryId: string;
	depth: number;
	sequence: number;
	evidenceRevision: number;
	obligations?: SemanticVerificationSnapshot["obligations"];
	obligationChanges?: { removeIds?: string[]; upsert?: unknown[] };
	judgedTokens?: SemanticVerificationSnapshot["judgedTokens"];
	reportRegistrations?: SemanticVerificationSnapshot["reportRegistrations"];
	receiptIds?: string[];
	removedReceiptIds?: string[];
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

function isUniqueStringList(value: unknown, requireNonEmpty = false): value is string[] {
	return (
		Array.isArray(value) &&
		(!requireNonEmpty || value.length > 0) &&
		value.every((id) => typeof id === "string") &&
		new Set(value).size === value.length
	);
}

function decodeObligationChanges(value: unknown): { removeIds?: string[]; upsert?: unknown[] } {
	if (!isPlainRecord(value)) return invalidDelta();
	for (const key of Object.keys(value)) {
		if (key !== "removeIds" && key !== "upsert") return invalidDelta();
	}
	if (value.removeIds === undefined && value.upsert === undefined) return invalidDelta();
	const removedIds = new Set<string>();
	if (value.removeIds !== undefined) {
		if (!isUniqueStringList(value.removeIds, true)) return invalidDelta();
		for (const id of value.removeIds) removedIds.add(id);
	}
	if (value.upsert !== undefined) {
		if (!Array.isArray(value.upsert) || value.upsert.length === 0) return invalidDelta();
		const upsertIds = new Set<string>();
		for (const item of value.upsert) {
			if (!isPlainRecord(item) || typeof item.id !== "string" || upsertIds.has(item.id) || removedIds.has(item.id)) {
				return invalidDelta();
			}
			upsertIds.add(item.id);
		}
	}
	return {
		...(value.removeIds !== undefined ? { removeIds: value.removeIds as string[] } : {}),
		...(value.upsert !== undefined ? { upsert: value.upsert } : {}),
	};
}

function decodeDelta(value: unknown): DecodedDelta {
	if (
		!isPlainRecord(value) ||
		(value.version !== 2 && value.version !== 3) ||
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
	const version = value.version;
	if (version === 2 && (value.removedReceiptIds !== undefined || value.obligationChanges !== undefined)) {
		return invalidDelta();
	}
	if (value.receiptIds !== undefined && value.removedReceiptIds !== undefined) return invalidDelta();
	if (value.obligations !== undefined && value.obligationChanges !== undefined) return invalidDelta();
	if (value.receiptIds !== undefined && !isUniqueStringList(value.receiptIds)) return invalidDelta();
	if (value.removedReceiptIds !== undefined && !isUniqueStringList(value.removedReceiptIds, true)) {
		return invalidDelta();
	}
	if (value.obligations !== undefined && !Array.isArray(value.obligations)) return invalidDelta();
	const obligationChanges =
		value.obligationChanges !== undefined ? decodeObligationChanges(value.obligationChanges) : undefined;
	if (value.judgedTokens !== undefined && !Array.isArray(value.judgedTokens)) return invalidDelta();
	if (value.reportRegistrations !== undefined && !Array.isArray(value.reportRegistrations)) return invalidDelta();
	const removedReceiptSet = new Set(value.removedReceiptIds ?? []);
	const changedIds = new Set<string>();
	for (const receipt of value.receipts) {
		if (!isPlainRecord(receipt) || typeof receipt.id !== "string" || changedIds.has(receipt.id)) {
			return invalidDelta();
		}
		changedIds.add(receipt.id);
		if (value.receiptIds !== undefined && !value.receiptIds.includes(receipt.id)) return invalidDelta();
		if (removedReceiptSet.has(receipt.id)) return invalidDelta();
	}
	return {
		version,
		branchKey: value.branchKey,
		baseEntryId: value.baseEntryId,
		depth: value.depth,
		sequence: value.sequence,
		evidenceRevision: value.evidenceRevision,
		...(value.obligations !== undefined
			? { obligations: value.obligations as SemanticVerificationSnapshot["obligations"] }
			: {}),
		...(obligationChanges !== undefined ? { obligationChanges } : {}),
		...(value.judgedTokens !== undefined
			? { judgedTokens: value.judgedTokens as SemanticVerificationSnapshot["judgedTokens"] }
			: {}),
		...(value.reportRegistrations !== undefined
			? { reportRegistrations: value.reportRegistrations as SemanticVerificationSnapshot["reportRegistrations"] }
			: {}),
		...(value.receiptIds !== undefined ? { receiptIds: value.receiptIds } : {}),
		...(value.removedReceiptIds !== undefined ? { removedReceiptIds: value.removedReceiptIds } : {}),
		receipts: value.receipts,
	};
}

/**
 * Session-journal adapter. Full v1 checkpoints and earlier v2 deltas remain readable; v3 deltas
 * omit unchanged obligations, judgedTokens, reportRegistrations, retained receipt bodies, and
 * full receipt/obligation ID arrays when order is preserved. The tracker still reads and writes
 * complete validated snapshots. Old readers reject version 3 rather than silently dropping an
 * active verification obligation.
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
		while (isPlainRecord(checkpoint.data) && (checkpoint.data.version === 2 || checkpoint.data.version === 3)) {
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
			const receipts = new Map<string, unknown>(snapshot.receipts.map((receipt) => [receipt.id, receipt]));
			let ordered: unknown[];
			if (delta.receiptIds !== undefined) {
				for (const receipt of delta.receipts) {
					const id = (receipt as { id: string }).id;
					if (!delta.receiptIds.includes(id)) return invalidDelta();
					receipts.set(id, receipt);
				}
				ordered = delta.receiptIds.map((id) => {
					const receipt = receipts.get(id);
					if (receipt === undefined) return invalidDelta();
					return receipt;
				});
			} else if (delta.version === 2) {
				for (const receipt of delta.receipts) {
					const id = (receipt as { id: string }).id;
					if (!receipts.has(id)) return invalidDelta();
					receipts.set(id, receipt);
				}
				ordered = [...receipts.values()];
			} else {
				for (const id of delta.removedReceiptIds ?? []) {
					if (!receipts.has(id)) return invalidDelta();
					receipts.delete(id);
				}
				for (const receipt of delta.receipts) {
					const id = (receipt as { id: string }).id;
					receipts.set(id, receipt);
				}
				ordered = [...receipts.values()];
			}
			let obligations: unknown = delta.obligations ?? snapshot.obligations;
			if (delta.obligationChanges !== undefined) {
				const obligationMap = new Map<string, unknown>(
					snapshot.obligations.map((obligation) => [obligation.id, obligation]),
				);
				for (const id of delta.obligationChanges.removeIds ?? []) {
					if (!obligationMap.has(id)) return invalidDelta();
					obligationMap.delete(id);
				}
				for (const obligation of delta.obligationChanges.upsert ?? []) {
					obligationMap.set((obligation as { id: string }).id, obligation);
				}
				obligations = [...obligationMap.values()];
			}
			snapshot = normalizeSnapshot(
				{
					version: 1,
					branchKey: delta.branchKey,
					sequence: delta.sequence,
					evidenceRevision: delta.evidenceRevision,
					obligations,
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
				let receiptOrder: Pick<VerificationDelta, "receiptIds" | "removedReceiptIds"> = {};
				if (!isDeepStrictEqual(nextReceiptIds, prevReceiptIds)) {
					if (nextReceiptIds.length === 0) {
						receiptOrder = { receiptIds: [] };
					} else {
						const prevSet = new Set(prevReceiptIds);
						const nextSet = new Set(nextReceiptIds);
						const removedReceiptIds = prevReceiptIds.filter((id) => !nextSet.has(id));
						const addedReceiptIds = nextReceiptIds.filter((id) => !prevSet.has(id));
						const compactOrder = [...prevReceiptIds.filter((id) => nextSet.has(id)), ...addedReceiptIds];
						receiptOrder = isDeepStrictEqual(compactOrder, nextReceiptIds)
							? removedReceiptIds.length > 0
								? { removedReceiptIds }
								: {}
							: { receiptIds: nextReceiptIds };
					}
				}
				let obligationField: Pick<VerificationDelta, "obligations" | "obligationChanges"> = {};
				if (!isDeepStrictEqual(snapshot.obligations, prev.obligations)) {
					if (snapshot.obligations.length === 0) {
						obligationField = { obligations: [] };
					} else {
						const prevObligations = new Map(prev.obligations.map((item) => [item.id, item]));
						const nextObligationIds = new Set(snapshot.obligations.map((item) => item.id));
						const removeIds = prev.obligations
							.filter((item) => !nextObligationIds.has(item.id))
							.map((item) => item.id);
						const upsert = snapshot.obligations.filter(
							(item) => !isDeepStrictEqual(prevObligations.get(item.id), item),
						);
						const simulated = new Map(prevObligations);
						for (const id of removeIds) simulated.delete(id);
						for (const item of upsert) simulated.set(item.id, item);
						const canCompact = isDeepStrictEqual(
							[...simulated.keys()],
							snapshot.obligations.map((item) => item.id),
						);
						obligationField = canCompact
							? {
									obligationChanges: {
										...(removeIds.length > 0 ? { removeIds } : {}),
										...(upsert.length > 0 ? { upsert } : {}),
									},
								}
							: { obligations: snapshot.obligations };
					}
				}
				depth = previous.depth + 1;
				data = {
					version: 3,
					branchKey: snapshot.branchKey,
					baseEntryId: previous.entry.id,
					depth,
					sequence: snapshot.sequence,
					evidenceRevision: snapshot.evidenceRevision,
					...obligationField,
					...(!isDeepStrictEqual(snapshot.judgedTokens, prev.judgedTokens)
						? { judgedTokens: snapshot.judgedTokens }
						: {}),
					...(!isDeepStrictEqual(snapshot.reportRegistrations ?? [], prev.reportRegistrations ?? [])
						? { reportRegistrations: snapshot.reportRegistrations }
						: {}),
					...receiptOrder,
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
