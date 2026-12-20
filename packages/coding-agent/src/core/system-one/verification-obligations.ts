import { randomUUID } from "node:crypto";
import { MIN_REPAIRED_RESOLUTION_CONFIDENCE, MIN_RESOLUTION_CONFIDENCE } from "../../kernel/decision/thresholds.ts";
import { canonicalPathScopeIdentity } from "../../kernel/path-scope.ts";
import { MAX_SESSION_HEADER_BYTES } from "../../kernel/session/session-manager.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import { deepFreeze } from "../util/deep-freeze.ts";
import { isNonNegativeSafeInteger, isRecordObject, isSha256Hex } from "../util/value-guards.ts";

export const VERIFICATION_OBLIGATIONS_CUSTOM_TYPE = "pi_semantic_verification_obligations";

const SNAPSHOT_VERSION = 1;
const MAX_OBLIGATIONS = 32;
const MAX_RECEIPTS = 64;
const MAX_JUDGED_TOKENS = 128;
const MAX_REPORT_REGISTRATIONS = 32;
const MAX_ID_LENGTH = 128;
const MAX_SOURCE_LENGTH = 100;
const MAX_REASON_LENGTH = 4_000;
const MAX_SCOPE_LENGTH = 1_000;
const MAX_RECEIPT_TOOL_LENGTH = 100;
const MAX_RECEIPT_ARGUMENTS_LENGTH = 4_000;
const MAX_RECEIPT_OUTPUT_LENGTH = 4_000;
const MAX_READ_INSPECTION_OUTPUT_LENGTH = 2_000;
const MAX_TRUNCATED_RECEIPT_PREVIEW_LENGTH = 256;
const READ_INSPECTION_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"list",
	"glob",
	"view_file",
	"list_dir",
	"grep_search",
	"search",
	"zoom",
]);
const MAX_REMEDIATION_RECEIPTS = 16;

export { MIN_REPAIRED_RESOLUTION_CONFIDENCE, MIN_RESOLUTION_CONFIDENCE };

export type VerificationReceiptRole = "reproduction" | "repair" | "recheck";
export type VerificationDisposition = "rejected" | "repaired";
/**
 * How an obligation was closed. `rejected` and `repaired` rest on receipts and a decisive judgment; `superseded` means a later
 * evaluation of the same question replaced the finding, and `waived` is the owner's own decision. Neither of the last two is proof.
 */
export type VerificationResolutionKind = VerificationDisposition | "superseded" | "waived";
const MAX_RESOLUTION_NOTE_LENGTH = 500;

export type OpenVerificationObligationInput = {
	source: string;
	reason: string;
	receiverId: string;
	candidateKind: "repository" | "outcome";
	candidateId: string;
	scope: string;
};

export type SemanticVerificationObligation = OpenVerificationObligationInput & {
	id: string;
	reportId?: string;
	sequence: number;
	status: "active" | "resolved";
	resolution?: {
		disposition: VerificationResolutionKind;
		candidateId: string;
		evidenceIds: string[];
		judgmentId: string;
		resolvedAt: string;
		note?: string;
	};
};

export type SemanticVerificationObligationView = Readonly<SemanticVerificationObligation>;

export type SemanticVerificationReceipt = {
	id: string;
	callId: string;
	receiverId: string;
	candidateBefore: string;
	candidateAfter: string;
	succeeded: boolean;
	tool: string;
	args: string;
	output: string;
	truncated: boolean;
	sequence: number;
	createdAt: string;
};

export type PreparedVerificationReceipt = SemanticVerificationReceipt & { role: VerificationReceiptRole };

export type VerificationJudgedProof = {
	obligationId: string;
	candidateId?: string;
	fingerprint: string;
};

export type SemanticVerificationSnapshot = {
	version: 1;
	branchKey: string;
	sequence: number;
	evidenceRevision: number;
	obligations: SemanticVerificationObligation[];
	receipts: SemanticVerificationReceipt[];
	judgedTokens: VerificationJudgedProof[];
	/** Retained until the report owner durably acknowledges registration. Older snapshots omit this field. */
	reportRegistrations?: { id: string; receiverId: string; digest: string }[];
};

export interface VerificationStoragePort {
	/** Stable session identity for the active branch family, not the mutable leaf id. */
	getBranchKey(): string;
	/** Session IDs whose custom records the host copied into this branch during an explicit fork. */
	getInheritedBranchKeys?(): readonly string[];
	/** Current receiving session identity, required when active obligations cross an authorized fork. */
	getReceiverId?(): string;
	readRecords(branchKey: string): SemanticVerificationSnapshot | undefined;
	appendRecord(branchKey: string, snapshot: SemanticVerificationSnapshot): void;
}

export interface VerificationObligationsOptions {
	createId?: () => string;
	now?: () => string;
}

interface VerificationReceiptInput {
	callId: string;
	receiverId: string;
	candidateBefore: string;
	candidateAfter: string;
	succeeded: boolean;
	tool: string;
	args: ReturnType<typeof captureVerificationArguments>;
	output: unknown;
}

function hasOpenFields(input: Record<string, unknown>): input is OpenVerificationObligationInput {
	return (
		isBoundedText(input.source, MAX_SOURCE_LENGTH) &&
		isBoundedReason(input.reason) &&
		isVerificationIdentity(input.receiverId) &&
		(input.candidateKind === "repository" || input.candidateKind === "outcome") &&
		isBoundedText(input.candidateId, MAX_ID_LENGTH) &&
		isBoundedText(input.scope, MAX_SCOPE_LENGTH)
	);
}

function validateOpenInput(input: OpenVerificationObligationInput): void {
	if (!hasOpenFields(input)) {
		throw new Error(
			"Semantic verification obligations require bounded source, reason, receiver, candidate and scope.",
		);
	}
}

function matchesOpenInput(item: SemanticVerificationObligation, input: OpenVerificationObligationInput): boolean {
	return item.candidateId === input.candidateId && item.scope === input.scope && matchesOpenFinding(item, input);
}

// Report identity survives a repair. Do not rebind the original candidate or carry proof to its replacement.
function matchesOpenFinding(item: SemanticVerificationObligation, input: OpenVerificationObligationInput): boolean {
	return (
		item.status === "active" &&
		item.source === input.source &&
		item.reason === input.reason &&
		item.receiverId === input.receiverId &&
		item.candidateKind === input.candidateKind &&
		canonicalPathScopeIdentity(item.scope) === canonicalPathScopeIdentity(input.scope)
	);
}

export type VerificationEvidenceSelection = {
	receiptId: string;
	role: VerificationReceiptRole;
};

export type PrepareVerificationResolutionInput = {
	id: string;
	receiverId: string;
	candidateId: string;
	disposition: VerificationDisposition;
	evidence: readonly VerificationEvidenceSelection[];
};

export type VerificationResolutionRemediation = {
	requiredEvidence: {
		reproduction: "exactly one";
		repair: "none" | "one or more after reproduction, in order";
		recheck: "none" | "exactly one after the final repair";
	};
	offendingReceipts: readonly {
		receiptId: string;
		role: VerificationReceiptRole;
		tool?: string;
		truncated?: boolean;
		retainedArgsChars?: number;
		retainedOutputChars?: number;
	}[];
	nextAction: string;
};

export type PreparedVerificationResolution =
	| {
			ready: true;
			obligation: SemanticVerificationObligationView;
			receipts: readonly PreparedVerificationReceipt[];
			priorRejections: number;
			token: string;
	  }
	| { ready: false; reason: string; remediation: VerificationResolutionRemediation };

export type ResolveVerificationInput = PrepareVerificationResolutionInput & {
	judgment: {
		id: string;
		token: string;
		/** True only when Jev accepts the requested disposition for this exact prepared evidence. */
		accepted: boolean;
		confidence: number;
	};
};

export type ResolveVerificationResult = { resolved: boolean; reason?: string };

function isBoundedText(value: unknown, maxLength: number, allowEmpty = false): value is string {
	return (
		typeof value === "string" &&
		value.length <= maxLength &&
		(allowEmpty || value.trim().length > 0) &&
		!/\p{Cc}/u.test(value)
	);
}

/**
 * A receiving or branch identity: any non-blank text whose UTF-8 encoding fits the physical envelope a session file's header is
 * read in (MAX_SESSION_HEADER_BYTES counts bytes). A session id is the common case; a lane's receiver (`worker:<shell key>`) is
 * another. Nothing is truncated or rehashed to fit.
 */
function isVerificationIdentity(value: unknown): value is string {
	return (
		isBoundedText(value, MAX_SESSION_HEADER_BYTES) &&
		Buffer.byteLength(value as string, "utf8") <= MAX_SESSION_HEADER_BYTES
	);
}

function isBoundedReason(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length <= MAX_REASON_LENGTH &&
		value.trim().length > 0 &&
		![...value].some((character) => {
			const codePoint = character.codePointAt(0) ?? 0;
			return codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d;
		})
	);
}

// Only this decoder's own detached, immutable results can cross the storage boundary again without parsing.
const validatedSnapshots = new WeakSet<object>();

export function normalizeSnapshot(candidate: unknown, branchKey: string): SemanticVerificationSnapshot {
	if (candidate === undefined) {
		return {
			version: SNAPSHOT_VERSION,
			branchKey,
			sequence: 0,
			evidenceRevision: 0,
			obligations: [],
			receipts: [],
			judgedTokens: [],
		};
	}
	if (isRecordObject(candidate) && validatedSnapshots.has(candidate) && candidate.branchKey === branchKey)
		return candidate as SemanticVerificationSnapshot;
	if (
		!isRecordObject(candidate) ||
		candidate.version !== SNAPSHOT_VERSION ||
		candidate.branchKey !== branchKey ||
		!isNonNegativeSafeInteger(candidate.sequence) ||
		!isNonNegativeSafeInteger(candidate.evidenceRevision) ||
		candidate.evidenceRevision > candidate.sequence ||
		!Array.isArray(candidate.obligations) ||
		candidate.obligations.length > MAX_OBLIGATIONS ||
		!Array.isArray(candidate.receipts) ||
		candidate.receipts.length > MAX_RECEIPTS ||
		!Array.isArray(candidate.judgedTokens) ||
		candidate.judgedTokens.length > MAX_JUDGED_TOKENS
	) {
		throw new Error("Invalid semantic verification obligation snapshot; refusing to replace durable state.");
	}
	const sequence = candidate.sequence;
	const evidenceRevision = candidate.evidenceRevision;
	const obligations = candidate.obligations.map(readObligation);
	const receipts = candidate.receipts.map(readReceipt);
	const judgedTokens = candidate.judgedTokens.map(readJudgedProof);
	const reportRegistrations = candidate.reportRegistrations === undefined ? [] : candidate.reportRegistrations;
	if (
		!Array.isArray(reportRegistrations) ||
		reportRegistrations.length > MAX_REPORT_REGISTRATIONS ||
		reportRegistrations.some(
			(item: unknown) =>
				!isRecordObject(item) ||
				!isBoundedText(item.id, MAX_ID_LENGTH) ||
				!isVerificationIdentity(item.receiverId) ||
				!isSha256Hex(item.digest),
		) ||
		new Set(reportRegistrations.map((item) => JSON.stringify([item.receiverId, item.id]))).size !==
			reportRegistrations.length
	)
		throw new Error("Invalid semantic verification report registrations; refusing to replace durable state.");
	if (
		obligations.some((item) => item === undefined) ||
		receipts.some((item) => item === undefined) ||
		judgedTokens.some((token) => token === undefined) ||
		new Set(obligations.map((item) => item!.id)).size !== obligations.length ||
		new Set(receipts.map((item) => item!.id)).size !== receipts.length ||
		new Set(receipts.map((item) => item!.callId)).size !== receipts.length ||
		new Set(judgedTokens.map((item) => JSON.stringify([item?.obligationId, item?.candidateId, item?.fingerprint])))
			.size !== judgedTokens.length ||
		obligations.some((item) => item!.sequence > sequence) ||
		receipts.some((item) => item!.sequence > sequence) ||
		judgedTokens.some(
			(item) =>
				item !== undefined &&
				!obligations.some((obligation) => obligation?.id === item.obligationId && obligation.status === "active"),
		)
	) {
		throw new Error("Malformed semantic verification obligation records; refusing to replace durable state.");
	}
	const snapshot: SemanticVerificationSnapshot = {
		version: SNAPSHOT_VERSION,
		branchKey,
		sequence,
		evidenceRevision,
		obligations: obligations as SemanticVerificationObligation[],
		receipts: receipts as SemanticVerificationReceipt[],
		judgedTokens: judgedTokens as VerificationJudgedProof[],
		reportRegistrations: reportRegistrations.map((item) => ({
			id: item.id,
			receiverId: item.receiverId,
			digest: item.digest,
		})),
	};
	validatedSnapshots.add(deepFreeze(snapshot));
	return snapshot;
}

function readJudgedProof(candidate: unknown): VerificationJudgedProof | undefined {
	if (!isRecordObject(candidate)) return undefined;
	if (!isBoundedText(candidate.obligationId, MAX_ID_LENGTH)) return undefined;
	if (candidate.candidateId !== undefined && !isBoundedText(candidate.candidateId, MAX_ID_LENGTH)) return undefined;
	if (!isSha256Hex(candidate.fingerprint)) return undefined;
	return {
		obligationId: candidate.obligationId,
		candidateId: candidate.candidateId,
		fingerprint: candidate.fingerprint,
	};
}

function readObligation(candidate: unknown): SemanticVerificationObligation | undefined {
	if (!isRecordObject(candidate)) return undefined;
	const { id, reportId, sequence, status, resolution } = candidate;
	if (
		!isBoundedText(id, MAX_ID_LENGTH) ||
		(reportId !== undefined && !isBoundedText(reportId, MAX_ID_LENGTH)) ||
		!hasOpenFields(candidate) ||
		!isNonNegativeSafeInteger(sequence) ||
		(status !== "active" && status !== "resolved")
	) {
		return undefined;
	}
	const { source, reason, receiverId, candidateKind, candidateId, scope } = candidate;
	if (status === "active") {
		if (resolution !== undefined) return undefined;
		return { id, reportId, source, reason, receiverId, candidateKind, candidateId, scope, sequence, status };
	}
	if (!isRecordObject(resolution)) return undefined;
	const { disposition, candidateId: resolvedCandidateId, evidenceIds, judgmentId, resolvedAt, note } = resolution;
	if (
		(disposition !== "rejected" &&
			disposition !== "repaired" &&
			disposition !== "superseded" &&
			disposition !== "waived") ||
		(note !== undefined && !isBoundedText(note, MAX_RESOLUTION_NOTE_LENGTH)) ||
		!isBoundedText(resolvedCandidateId, MAX_ID_LENGTH) ||
		!Array.isArray(evidenceIds) ||
		evidenceIds.length < 1 ||
		evidenceIds.length > MAX_RECEIPTS ||
		!evidenceIds.every((value) => isBoundedText(value, MAX_ID_LENGTH)) ||
		new Set(evidenceIds).size !== evidenceIds.length ||
		!isBoundedText(judgmentId, MAX_ID_LENGTH) ||
		!isBoundedText(resolvedAt, 100)
	) {
		return undefined;
	}
	return {
		id,
		reportId,
		source,
		reason,
		receiverId,
		candidateKind,
		candidateId,
		scope,
		sequence,
		status,
		resolution: {
			disposition,
			candidateId: resolvedCandidateId,
			evidenceIds: [...evidenceIds],
			judgmentId,
			resolvedAt,
			...(note !== undefined ? { note } : {}),
		},
	};
}

function readReceipt(candidate: unknown): SemanticVerificationReceipt | undefined {
	if (!isRecordObject(candidate)) return undefined;
	const {
		id,
		callId,
		receiverId,
		candidateBefore,
		candidateAfter,
		succeeded,
		tool,
		args,
		output,
		truncated,
		sequence,
		createdAt,
	} = candidate;
	if (
		!isBoundedText(id, MAX_ID_LENGTH) ||
		!isBoundedText(callId, MAX_ID_LENGTH) ||
		!isVerificationIdentity(receiverId) ||
		!isBoundedText(candidateBefore, MAX_ID_LENGTH) ||
		!isBoundedText(candidateAfter, MAX_ID_LENGTH) ||
		typeof succeeded !== "boolean" ||
		!isBoundedText(tool, MAX_RECEIPT_TOOL_LENGTH) ||
		!isBoundedText(args, MAX_RECEIPT_ARGUMENTS_LENGTH, true) ||
		!isBoundedText(output, MAX_RECEIPT_OUTPUT_LENGTH, true) ||
		typeof truncated !== "boolean" ||
		!isNonNegativeSafeInteger(sequence) ||
		!isBoundedText(createdAt, 100)
	) {
		return undefined;
	}
	return {
		id,
		callId,
		receiverId,
		candidateBefore,
		candidateAfter,
		succeeded,
		tool,
		args,
		output,
		truncated,
		sequence,
		createdAt,
	};
}

function safeBoundedJson(value: unknown, maxLength: number): { text: string; truncated: boolean } {
	let serialized: string;
	try {
		serialized = JSON.stringify(value) ?? "undefined";
	} catch {
		return { text: "[unserializable host value]", truncated: true };
	}
	if (serialized.length <= maxLength) return { text: serialized, truncated: false };
	return { text: `${serialized.slice(0, maxLength - 1)}…`, truncated: true };
}

/** Bound the authorized argument snapshot before handing its execution copy to the tool. */
export function captureVerificationArguments(args: unknown) {
	return safeBoundedJson(args, MAX_RECEIPT_ARGUMENTS_LENGTH);
}

function compactReceiptOutput(output: unknown): unknown {
	if (!isRecordObject(output) || !Array.isArray(output.content)) return output;
	const textParts: string[] = [];
	for (const block of output.content) {
		if (isRecordObject(block) && block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
			textParts.push(block.text);
		}
	}
	const text = textParts.join("\n");
	const details = isRecordObject(output.details) ? output.details : undefined;
	const exitCode = details && typeof details.exitCode === "number" ? details.exitCode : undefined;
	const isError = output.isError === true;
	const error = details && typeof details.error === "string" ? details.error : undefined;
	if (!isError && exitCode === undefined && error === undefined) return text;
	return {
		...(text ? { text } : {}),
		...(isError ? { isError: true } : {}),
		...(exitCode !== undefined ? { exitCode } : {}),
		...(error !== undefined ? { error } : {}),
	};
}

function resolutionProofFingerprint(
	branchKey: string,
	snapshot: SemanticVerificationSnapshot,
	input: PrepareVerificationResolutionInput,
	receipts: readonly PreparedVerificationReceipt[],
): string {
	return sha256Json({
		branchKey,
		obligation: snapshot.obligations.find((item) => item.id === input.id),
		receiverId: input.receiverId,
		candidateId: input.candidateId,
		disposition: input.disposition,
		evidence: canonicalEvidenceSelections(input),
		receipts: receipts.map(
			({ id, sequence, role, candidateBefore, candidateAfter, succeeded, tool, args, output, truncated }) => ({
				id,
				sequence,
				role,
				candidateBefore,
				candidateAfter,
				succeeded,
				tool,
				args,
				output,
				truncated,
			}),
		),
	});
}

function cloneObligation(obligation: SemanticVerificationObligation): SemanticVerificationObligation {
	return {
		...obligation,
		...(obligation.resolution
			? { resolution: { ...obligation.resolution, evidenceIds: [...obligation.resolution.evidenceIds] } }
			: {}),
	};
}

function canonicalEvidenceSelections(input: PrepareVerificationResolutionInput): VerificationEvidenceSelection[] {
	const roleOrder: Record<VerificationReceiptRole, number> = { reproduction: 0, repair: 1, recheck: 2 };
	return [...input.evidence].sort((left, right) => roleOrder[left.role] - roleOrder[right.role]);
}

function resolutionRemediation(
	input: PrepareVerificationResolutionInput,
	reason: string,
	selections: readonly VerificationEvidenceSelection[],
	receipts: readonly SemanticVerificationReceipt[],
): VerificationResolutionRemediation {
	const receiptById = new Map(receipts.map((receipt) => [receipt.id, receipt]));
	const offendingReceipts = selections.slice(0, MAX_REMEDIATION_RECEIPTS).map(({ receiptId, role }) => {
		const receipt = receiptById.get(receiptId);
		return {
			receiptId,
			role,
			...(receipt
				? {
						tool: receipt.tool,
						truncated: receipt.truncated,
						retainedArgsChars: receipt.args.length,
						retainedOutputChars: receipt.output.length,
					}
				: {}),
		};
	});
	const repaired = input.disposition === "repaired";
	const nextAction =
		reason === "evidence_already_judged"
			? "Stop retrying this proof. Use materially different evidence or report the remaining blocker and continue unrelated work."
			: reason === "evidence_receipt_truncated"
				? "Rerun a focused check with bounded output in this receiving lane, then select its new untruncated receipt ID."
				: reason === "unexpected_repair_receipts"
					? "For rejected, keep only the single reproduction receipt; remove repair and recheck selections."
					: reason === "one_reproduction_receipt_required"
						? "Select exactly one reproduction receipt from this receiving lane."
						: reason === "repair_chain_and_one_recheck_required"
							? "For repaired, select one reproduction, each ordered repair, and one recheck after the final repair."
							: reason === "evidence_receipt_missing"
								? "Read peer obligations for current receipt IDs, then select evidence recorded in this receiving lane."
								: "Correct the listed evidence selection or collect fresh same-lane evidence, then retry resolution.";
	return {
		requiredEvidence: {
			reproduction: "exactly one",
			repair: repaired ? "one or more after reproduction, in order" : "none",
			recheck: repaired ? "exactly one after the final repair" : "none",
		},
		offendingReceipts,
		nextAction,
	};
}

/**
 * Session-backed owner of explicit semantic verification obligations. This is separate from the
 * deterministic failed-command ledger: candidates are semantic claims, and close only through
 * lane-bound host receipts plus a matching, decisive Jev judgment.
 */
export class SemanticVerificationObligationTracker {
	private readonly storage: VerificationStoragePort;
	private readonly createId: () => string;
	private readonly now: () => string;
	private lastBranchKey: string | undefined;
	private branchGeneration = 0;

	constructor(storage: VerificationStoragePort, options: VerificationObligationsOptions = {}) {
		this.storage = storage;
		this.createId = options.createId ?? randomUUID;
		this.now = options.now ?? (() => new Date().toISOString());
	}

	private load(): { branchKey: string; snapshot: SemanticVerificationSnapshot } {
		const branchKey = this.storage.getBranchKey();
		if (!isVerificationIdentity(branchKey)) throw new Error("Invalid verification obligation branch key.");
		if (this.lastBranchKey !== branchKey) {
			this.lastBranchKey = branchKey;
			this.branchGeneration++;
		}
		const stored = this.storage.readRecords(branchKey);
		if (stored && stored.branchKey !== branchKey) {
			const inheritedBranchKeys = this.storage.getInheritedBranchKeys?.() ?? [];
			if (!inheritedBranchKeys.includes(stored.branchKey)) {
				throw new Error("Verification obligation snapshot belongs to an unauthorized branch.");
			}
			const inherited = normalizeSnapshot(stored, stored.branchKey);
			const receiverId = this.storage.getReceiverId?.();
			if (!isVerificationIdentity(receiverId)) {
				throw new Error("Cannot rebind inherited verification obligations without a receiving session identity.");
			}
			const rebound = normalizeSnapshot(
				{
					...inherited,
					branchKey,
					sequence: inherited.sequence + 1,
					evidenceRevision: inherited.evidenceRevision + 1,
					obligations: inherited.obligations.map((item) =>
						item.status === "active" ? { ...item, receiverId } : item,
					),
					receipts: [],
					judgedTokens: [],
					reportRegistrations: [],
				},
				branchKey,
			);
			if (this.storage.getBranchKey() !== branchKey)
				throw new Error("Verification obligation branch changed during fork rebind.");
			this.storage.appendRecord(branchKey, rebound);
			return { branchKey, snapshot: rebound };
		}
		return { branchKey, snapshot: normalizeSnapshot(stored, branchKey) };
	}

	private save(
		branchKey: string,
		snapshot: SemanticVerificationSnapshot,
		evidenceChanged: boolean,
	): SemanticVerificationSnapshot {
		if (this.storage.getBranchKey() !== branchKey)
			throw new Error("Verification obligation branch changed during write.");
		const next = normalizeSnapshot(
			{
				...snapshot,
				sequence: snapshot.sequence + 1,
				evidenceRevision: snapshot.evidenceRevision + (evidenceChanged ? 1 : 0),
			},
			branchKey,
		);
		this.storage.appendRecord(branchKey, next);
		return next;
	}

	open(input: OpenVerificationObligationInput): SemanticVerificationObligationView {
		validateOpenInput(input);
		const { branchKey, snapshot } = this.load();
		const duplicate = snapshot.obligations.find((item) => matchesOpenInput(item, input));
		if (duplicate) return cloneObligation(duplicate);
		if (snapshot.obligations.filter((item) => item.status === "active").length >= MAX_OBLIGATIONS)
			throw new Error("Semantic verification obligation capacity reached; existing obligations remain active.");
		const retainedObligations = [...snapshot.obligations];
		while (retainedObligations.length >= MAX_OBLIGATIONS) {
			const resolvedIndex = retainedObligations.findIndex((item) => item.status === "resolved");
			if (resolvedIndex < 0)
				throw new Error("Semantic verification obligation capacity reached; active obligations were retained.");
			retainedObligations.splice(resolvedIndex, 1);
		}
		const obligation: SemanticVerificationObligation = {
			id: this.createId(),
			source: input.source,
			reason: input.reason,
			receiverId: input.receiverId,
			candidateKind: input.candidateKind,
			candidateId: input.candidateId,
			scope: input.scope,
			sequence: snapshot.sequence + 1,
			status: "active",
		};
		if (!isBoundedText(obligation.id, MAX_ID_LENGTH)) throw new Error("Invalid verification obligation id.");
		const retainedIds = new Set(retainedObligations.map((item) => item.id));
		const next = this.save(
			branchKey,
			{
				...snapshot,
				obligations: [...retainedObligations, obligation],
				judgedTokens: snapshot.judgedTokens.filter((item) => retainedIds.has(item.obligationId)),
			},
			true,
		);
		return cloneObligation(next.obligations.find((item) => item.id === obligation.id)!);
	}

	/** One durable append owns both report registration and every finding, including evidence gaps. */
	openReport(reportId: string, receiverId: string, inputs: readonly OpenVerificationObligationInput[]): void {
		if (
			!isBoundedText(reportId, MAX_ID_LENGTH) ||
			!isVerificationIdentity(receiverId) ||
			inputs.length > MAX_OBLIGATIONS
		)
			throw new Error("Invalid or oversized semantic verification report registration.");
		for (const input of inputs) {
			validateOpenInput(input);
			if (input.receiverId !== receiverId) throw new Error("Verification report contains another receiving lane.");
		}
		// Candidate identity deliberately is not part of report identity: retries after a repair must not reopen it.
		const digest = sha256Json(inputs.map(({ source, reason }) => [source, reason]));
		const { branchKey, snapshot } = this.load();
		const registrations = snapshot.reportRegistrations ?? [];
		const owned = snapshot.obligations.filter(
			(item) => item.status === "active" && item.reportId === reportId && item.receiverId === receiverId,
		);
		if (owned.some((item) => !inputs.some((input) => matchesOpenFinding(item, input))))
			throw new Error("Verification report conflicts with its active checkout or findings.");
		const existing = registrations.find((item) => item.id === reportId && item.receiverId === receiverId);
		if (existing) {
			if (existing.digest !== digest)
				throw new Error("Verification report identity was reused with different findings.");
			return;
		}
		if (registrations.length >= MAX_REPORT_REGISTRATIONS)
			throw new Error("Verification report registration capacity reached; acknowledge registered reports first.");
		const additions: SemanticVerificationObligation[] = [];
		const ids = new Set(snapshot.obligations.map((item) => item.id));
		for (const input of inputs) {
			if (
				owned.some((item) => matchesOpenFinding(item, input)) ||
				additions.some((item) => matchesOpenFinding(item, input))
			)
				continue;
			const id = this.createId();
			if (!isBoundedText(id, MAX_ID_LENGTH) || ids.has(id))
				throw new Error("Invalid or duplicate verification obligation id.");
			ids.add(id);
			additions.push({ ...input, reportId, id, sequence: snapshot.sequence + 1, status: "active" });
		}
		const retained = [...snapshot.obligations];
		if (retained.filter((item) => item.status === "active").length + additions.length > MAX_OBLIGATIONS)
			throw new Error("Semantic verification obligation capacity reached; report was not partially registered.");
		while (retained.length + additions.length > MAX_OBLIGATIONS) {
			const index = retained.findIndex((item) => item.status === "resolved");
			if (index < 0)
				throw new Error("Semantic verification obligation capacity reached; active obligations were retained.");
			retained.splice(index, 1);
		}
		const retainedIds = new Set(retained.map((item) => item.id));
		this.save(
			branchKey,
			{
				...snapshot,
				obligations: [...retained, ...additions],
				judgedTokens: snapshot.judgedTokens.filter((item) => retainedIds.has(item.obligationId)),
				reportRegistrations: [...registrations, { id: reportId, receiverId, digest }],
			},
			additions.length > 0,
		);
	}

	/** Recover ownership of historical `reportId`-less peer obligations from durable review receipts; reject ambiguity. */
	adoptLegacyReportIds(
		receiverId: string,
		owners: readonly { reportId: string; scope?: string; entries: readonly { source: string; reason: string }[] }[],
	): number {
		if (!isVerificationIdentity(receiverId)) {
			throw new Error("Invalid semantic verification receiver identity.");
		}
		const { branchKey, snapshot } = this.load();
		const legacyPeerObligations = snapshot.obligations.filter(
			(item) =>
				item.status === "active" &&
				item.receiverId === receiverId &&
				item.reportId === undefined &&
				(item.source === "peer_review" || item.source === "peer_review_evidence"),
		);
		if (legacyPeerObligations.length === 0) return 0;

		const assignments = new Map<string, string>();
		for (const obligation of legacyPeerObligations) {
			const matchedReportIds = new Set<string>();
			for (const { reportId, scope, entries } of owners) {
				if (!entries.some((entry) => entry.source === obligation.source && entry.reason === obligation.reason))
					continue;
				if (!scope || !isBoundedText(reportId, MAX_ID_LENGTH))
					throw new Error("Historical peer finding lacks a known checkout or report ID; resolve individually.");
				if (canonicalPathScopeIdentity(scope) === canonicalPathScopeIdentity(obligation.scope))
					matchedReportIds.add(reportId);
			}
			if (matchedReportIds.size > 1) {
				throw new Error(
					`Ambiguous historical peer verification obligation (${obligation.id}) matches multiple reviews (${[...matchedReportIds].join(", ")}); resolve individually via peer resolve instead of acknowledgement.`,
				);
			}
			for (const id of matchedReportIds) assignments.set(obligation.id, id);
		}
		if (assignments.size === 0) return 0;
		const obligations = snapshot.obligations.map((item) => {
			const reportId = assignments.get(item.id);
			return reportId ? { ...item, reportId } : item;
		});
		this.save(branchKey, { ...snapshot, obligations }, false);
		return assignments.size;
	}

	/** The caller must first persist its acknowledgement; removing a marker before that permits replay. */
	releaseReport(reportId: string, receiverId: string): void {
		if (!isBoundedText(reportId, MAX_ID_LENGTH) || !isVerificationIdentity(receiverId))
			throw new Error("Invalid semantic verification report acknowledgement.");
		this.removeReports(receiverId, (id) => id === reportId);
	}

	private removeReports(receiverId: string, remove: (id: string) => boolean): void {
		const { branchKey, snapshot } = this.load();
		const registrations = snapshot.reportRegistrations ?? [];
		const retained = registrations.filter((item) => item.receiverId !== receiverId || !remove(item.id));
		if (retained.length !== registrations.length)
			this.save(branchKey, { ...snapshot, reportRegistrations: retained }, false);
	}

	/** Reconcile one report owner's complete durable inventory before it can publish another report. */
	reconcileReports(
		prefix: string,
		receiverId: string,
		retainedReportIds: readonly string[],
		inconsistentReportIds: readonly string[],
	): void {
		if (!isBoundedText(prefix, MAX_ID_LENGTH) || !isVerificationIdentity(receiverId))
			throw new Error("Invalid semantic verification report reconciliation identity.");
		for (const ids of [retainedReportIds, inconsistentReportIds]) {
			if (
				ids.length > MAX_REPORT_REGISTRATIONS ||
				new Set(ids).size !== ids.length ||
				ids.some((id) => !isBoundedText(id, MAX_ID_LENGTH) || !id.startsWith(prefix))
			)
				throw new Error("Invalid semantic verification report reconciliation inventory.");
		}
		const retainedIds = new Set(retainedReportIds);
		const inconsistentIds = new Set(inconsistentReportIds);
		if (retainedReportIds.some((id) => inconsistentIds.has(id)))
			throw new Error("Semantic verification report reconciliation inventories overlap.");
		this.removeReports(receiverId, (id) => {
			if (!id.startsWith(prefix)) return false;
			if (inconsistentIds.has(id))
				throw new Error("Semantic verification report registration conflicts with its durable owner inventory.");
			return !retainedIds.has(id);
		});
	}

	status(): {
		status: "obligations";
		obligations: readonly SemanticVerificationObligationView[];
		receipts: readonly Readonly<SemanticVerificationReceipt>[];
	} {
		const { snapshot } = this.load();
		return {
			status: "obligations",
			obligations: snapshot.obligations.filter((item) => item.status === "active"),
			receipts: snapshot.receipts,
		};
	}

	peek(id?: string): SemanticVerificationObligationView | undefined {
		const obligations = this.load().snapshot.obligations;
		const obligation =
			id === undefined
				? obligations.find((item) => item.status === "active")
				: obligations.find((item) => item.id === id);
		return obligation ? cloneObligation(obligation) : undefined;
	}

	recordReceipt(input: VerificationReceiptInput): string {
		if (
			!isBoundedText(input.callId, MAX_ID_LENGTH) ||
			!isVerificationIdentity(input.receiverId) ||
			!isBoundedText(input.candidateBefore, MAX_ID_LENGTH) ||
			!isBoundedText(input.candidateAfter, MAX_ID_LENGTH) ||
			typeof input.succeeded !== "boolean" ||
			!isBoundedText(input.tool, MAX_RECEIPT_TOOL_LENGTH)
		) {
			throw new Error("Invalid host verification receipt identity.");
		}
		const { branchKey, snapshot } = this.load();
		if (snapshot.receipts.some((item) => item.callId === input.callId))
			throw new Error("Duplicate verification receipt call id.");
		const { args } = input;
		const outputLimit = READ_INSPECTION_TOOLS.has(input.tool.toLowerCase())
			? MAX_READ_INSPECTION_OUTPUT_LENGTH
			: MAX_RECEIPT_OUTPUT_LENGTH;
		const output = safeBoundedJson(compactReceiptOutput(input.output), outputLimit);
		const truncated = args.truncated || output.truncated;
		const preview = (text: string) =>
			truncated && text.length > MAX_TRUNCATED_RECEIPT_PREVIEW_LENGTH
				? `${text.slice(0, MAX_TRUNCATED_RECEIPT_PREVIEW_LENGTH - 1)}…`
				: text;
		const storedArgs = preview(args.text);
		const storedOutput = preview(output.text);
		if (input.candidateBefore === input.candidateAfter) {
			let maxActiveSequence = 0;
			for (const item of snapshot.obligations) {
				if (item.status === "active" && item.sequence > maxActiveSequence) maxActiveSequence = item.sequence;
			}
			const duplicate = snapshot.receipts.findLast(
				(item) =>
					item.sequence > maxActiveSequence &&
					item.receiverId === input.receiverId &&
					item.candidateBefore === input.candidateBefore &&
					item.candidateAfter === input.candidateAfter &&
					item.succeeded === input.succeeded &&
					item.tool === input.tool &&
					item.args === storedArgs &&
					item.output === storedOutput &&
					item.truncated === truncated,
			);
			if (duplicate && (snapshot.judgedTokens.length === 0 || duplicate.sequence === snapshot.sequence)) {
				return duplicate.id;
			}
		}
		const receipt: SemanticVerificationReceipt = {
			id: this.createId(),
			callId: input.callId,
			receiverId: input.receiverId,
			candidateBefore: input.candidateBefore,
			candidateAfter: input.candidateAfter,
			succeeded: input.succeeded,
			tool: input.tool,
			args: storedArgs,
			output: storedOutput,
			truncated,
			sequence: snapshot.sequence + 1,
			createdAt: this.now(),
		};
		if (!isBoundedText(receipt.id, MAX_ID_LENGTH) || !isBoundedText(receipt.createdAt, 100))
			throw new Error("Invalid verification receipt id or timestamp.");
		const receipts = [...snapshot.receipts, receipt];
		if (receipts.length > MAX_RECEIPTS) receipts.splice(0, receipts.length - MAX_RECEIPTS);
		this.save(branchKey, { ...snapshot, receipts }, true);
		return receipt.id;
	}

	/**
	 * Closes active obligations by a decision that is not receipt proof: a later evaluation of the same question replaced them
	 * (`superseded`), or the owner waived them (`waived`). The closing is recorded on each obligation with its reference.
	 */
	close(input: {
		kind: "superseded" | "waived";
		candidateId: string;
		reference: string;
		note?: string;
		select: (obligation: SemanticVerificationObligationView) => boolean;
	}): readonly SemanticVerificationObligationView[] {
		if (!isBoundedText(input.candidateId, MAX_ID_LENGTH) || !isBoundedText(input.reference, MAX_ID_LENGTH))
			throw new Error("Closing a verification obligation requires a bounded candidate and reference.");
		if (input.note !== undefined && !isBoundedText(input.note, MAX_RESOLUTION_NOTE_LENGTH))
			throw new Error("A verification closing note must be bounded text.");
		const { branchKey, snapshot } = this.load();
		const closed: SemanticVerificationObligation[] = [];
		const obligations = snapshot.obligations.map((item) => {
			if (item.status !== "active" || !input.select(cloneObligation(item))) return item;
			const updated: SemanticVerificationObligation = {
				...item,
				status: "resolved",
				resolution: {
					disposition: input.kind,
					candidateId: input.candidateId,
					evidenceIds: [input.reference],
					judgmentId: input.reference,
					resolvedAt: this.now(),
					...(input.note !== undefined ? { note: input.note } : {}),
				},
			};
			closed.push(updated);
			return updated;
		});
		if (closed.length === 0) return [];
		const closedIds = new Set(closed.map((item) => item.id));
		this.save(
			branchKey,
			{
				...snapshot,
				obligations,
				judgedTokens: snapshot.judgedTokens.filter((item) => !closedIds.has(item.obligationId)),
			},
			true,
		);
		return closed.map(cloneObligation);
	}

	prepareResolution(input: PrepareVerificationResolutionInput): PreparedVerificationResolution {
		const { branchKey, snapshot } = this.load();
		const unresolved = (
			reason: string,
			selections: readonly VerificationEvidenceSelection[] = input.evidence,
		): PreparedVerificationResolution => ({
			ready: false,
			reason,
			remediation: resolutionRemediation(input, reason, selections, snapshot.receipts),
		});
		const obligation = snapshot.obligations.find((item) => item.id === input.id);
		if (obligation?.status !== "active") return unresolved("obligation_not_active");
		if (input.receiverId !== obligation.receiverId) return unresolved("receiving_lane_mismatch");
		if (!isBoundedText(input.candidateId, MAX_ID_LENGTH)) return unresolved("candidate_identity_missing");
		if (input.disposition !== "rejected" && input.disposition !== "repaired")
			return unresolved("unknown_disposition");

		const roles = canonicalEvidenceSelections(input);
		if (roles.some((item) => item.role !== "reproduction" && item.role !== "repair" && item.role !== "recheck"))
			return unresolved("unknown_evidence_role", roles);
		if (new Set(roles.map((item) => item.receiptId)).size !== roles.length)
			return unresolved("duplicate_evidence_receipt", roles);
		const reproductionSelections = roles.filter((item) => item.role === "reproduction");
		const repairSelections = roles.filter((item) => item.role === "repair");
		const recheckSelections = roles.filter((item) => item.role === "recheck");
		if (reproductionSelections.length !== 1) return unresolved("one_reproduction_receipt_required", roles);
		if (input.disposition === "repaired" && (repairSelections.length === 0 || recheckSelections.length !== 1))
			return unresolved("repair_chain_and_one_recheck_required", roles);
		if (input.disposition === "rejected" && (repairSelections.length !== 0 || recheckSelections.length !== 0))
			return unresolved("unexpected_repair_receipts", [...repairSelections, ...recheckSelections]);

		const selected: PreparedVerificationReceipt[] = [];
		for (const { role, receiptId } of roles) {
			const record = snapshot.receipts.find((item) => item.id === receiptId);
			if (!record) return unresolved("evidence_receipt_missing", [{ receiptId, role }]);
			if (record.sequence <= obligation.sequence)
				return unresolved("evidence_predates_obligation", [{ receiptId, role }]);
			if (record.receiverId !== obligation.receiverId)
				return unresolved("evidence_receiving_lane_mismatch", [{ receiptId, role }]);
			if (record.truncated) return unresolved("evidence_receipt_truncated", [{ receiptId, role }]);
			selected.push({ ...record, role });
		}
		selected.sort((left, right) => left.sequence - right.sequence);
		if (selected.some((item, index) => index > 0 && item.sequence <= selected[index - 1].sequence))
			return unresolved("evidence_order_invalid", roles);
		const reproduction = selected.find((item) => item.role === "reproduction");
		if (!reproduction || reproduction.candidateBefore !== reproduction.candidateAfter)
			return unresolved(
				"reproduction_candidate_mismatch",
				roles.filter((item) => item.role === "reproduction"),
			);
		if (input.disposition === "rejected") {
			if (reproduction.candidateAfter !== input.candidateId || !reproduction.succeeded) {
				return unresolved("candidate_rejection_requires_passing_current_reproduction", reproductionSelections);
			}
		} else {
			const repairs = selected.filter((item) => item.role === "repair");
			const recheck = selected.find((item) => item.role === "recheck");
			if (repairs.length === 0 || !recheck) return unresolved("repair_chain_and_one_recheck_required", roles);
			let expectedBefore = reproduction.candidateAfter;
			for (const repair of repairs) {
				if (
					repair.sequence <= reproduction.sequence ||
					repair.candidateBefore !== expectedBefore ||
					!repair.succeeded ||
					(obligation.candidateKind === "repository" && repair.candidateAfter === expectedBefore)
				) {
					return unresolved(
						"repair_receipt_does_not_span_candidate",
						roles.filter((item) => item.role === "repair"),
					);
				}
				expectedBefore = repair.candidateAfter;
			}
			const finalRepair = repairs.at(-1)!;
			if (
				finalRepair.candidateAfter !== input.candidateId ||
				(input.candidateId === reproduction.candidateAfter && obligation.candidateKind === "repository")
			)
				return unresolved(
					"repair_chain_does_not_reach_current_candidate",
					roles.filter((item) => item.role === "repair"),
				);
			if (recheck.sequence <= finalRepair.sequence)
				return unresolved("repair_proof_order_invalid", recheckSelections);
			if (
				recheck.candidateBefore !== input.candidateId ||
				recheck.candidateAfter !== input.candidateId ||
				!recheck.succeeded
			) {
				return unresolved("recheck_does_not_pass_on_current_candidate", recheckSelections);
			}
		}
		const proofFingerprint = resolutionProofFingerprint(branchKey, snapshot, input, selected);
		// Legacy fingerprints already include candidate identity and so retain their replay protection.
		let priorRejections = 0;
		for (const item of snapshot.judgedTokens) {
			if (
				item.obligationId !== input.id ||
				(item.candidateId !== undefined && item.candidateId !== input.candidateId)
			)
				continue;
			if (item.fingerprint === proofFingerprint) return unresolved("evidence_already_judged", roles);
			if (item.candidateId === input.candidateId) priorRejections++;
		}
		// The proof already binds branch, obligation, candidate and exact selected receipts. A separate
		// journal-wide revision would invalidate it when an unrelated read finishes during judgment.
		return {
			ready: true,
			obligation: cloneObligation(obligation),
			receipts: selected,
			priorRejections,
			token: `${this.branchGeneration}.${proofFingerprint}`,
		};
	}

	resolve(input: ResolveVerificationInput): ResolveVerificationResult {
		const { branchKey, snapshot } = this.load();
		const prepared = this.prepareResolution(input);
		if (!prepared.ready) return { resolved: false, reason: prepared.reason };
		if (input.judgment.token !== prepared.token) return { resolved: false, reason: "prepared_resolution_stale" };
		if (
			!isBoundedText(input.judgment.id, MAX_ID_LENGTH) ||
			typeof input.judgment.accepted !== "boolean" ||
			typeof input.judgment.confidence !== "number" ||
			!Number.isFinite(input.judgment.confidence) ||
			input.judgment.confidence < 0 ||
			input.judgment.confidence > 1
		) {
			return { resolved: false, reason: "invalid_judgment" };
		}
		const selected = prepared.receipts;
		const proofFingerprint = resolutionProofFingerprint(branchKey, snapshot, input, selected);
		const minConfidence =
			input.disposition === "repaired" ? MIN_REPAIRED_RESOLUTION_CONFIDENCE : MIN_RESOLUTION_CONFIDENCE;
		if (input.judgment.confidence < minConfidence || !input.judgment.accepted) {
			if (snapshot.judgedTokens.length >= MAX_JUDGED_TOKENS)
				return { resolved: false, reason: "judgment_history_capacity_reached" };
			this.save(
				branchKey,
				{
					...snapshot,
					judgedTokens: [
						...snapshot.judgedTokens,
						{ obligationId: input.id, candidateId: input.candidateId, fingerprint: proofFingerprint },
					],
				},
				false,
			);
			if (input.judgment.confidence < minConfidence)
				return { resolved: false, reason: "judgment_confidence_below_threshold" };
			return { resolved: false, reason: "judgment_did_not_accept_resolution" };
		}
		const obligation = snapshot.obligations.find((item) => item.id === input.id);
		if (obligation?.status !== "active") return { resolved: false, reason: "obligation_not_active" };
		const evidenceIds = canonicalEvidenceSelections(input).map((item) => item.receiptId);
		const updatedObligations = snapshot.obligations.map((item) =>
			item.id === input.id
				? {
						...item,
						status: "resolved" as const,
						resolution: {
							disposition: input.disposition,
							candidateId: input.candidateId,
							evidenceIds,
							judgmentId: input.judgment.id,
							resolvedAt: this.now(),
						},
					}
				: item,
		);
		this.save(
			branchKey,
			{
				...snapshot,
				obligations: updatedObligations,
				judgedTokens: snapshot.judgedTokens.filter((item) => item.obligationId !== input.id),
			},
			true,
		);
		return { resolved: true };
	}
}
