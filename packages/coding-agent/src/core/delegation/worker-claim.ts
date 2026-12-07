import path from "node:path";
import { DEFAULT_MAX_BYTES } from "../../kernel/utils/truncate.ts";
import type {
	CapabilityEnvelope,
	GateOutcome,
	WorkerClaim,
	WorkerClaimPending,
	WorkerCommandReceipt,
	WorkerHostFinding,
	WorkerHostFindingCode,
	WorkerHostVerdict,
	WorkerReportProgress,
	WorkerReportRequirementStatus,
	WorkerRequest,
	WorkerSubmittedReport,
} from "../autonomy/contracts.ts";
import { checkPathScope } from "../autonomy/path-scope.ts";
import { INCONCLUSIVE_LINE_PREFIX } from "../extensions/managed-lane-records.ts";
import { normalizeEvidenceBundleForStorage } from "../research/evidence-bundle.ts";
import { wrapUntrustedText } from "../security/untrusted-boundary.ts";
import { boundedText } from "../util/bounded-line.ts";
import { utf8PrefixByBytes } from "../util/bounded-value.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import { WORKER_DECLARABLE_BLOCKERS } from "./worker-outcome-contract.ts";
import { parseWorkerReportProgress } from "./worker-report-progress.ts";

export const MAX_WORKER_CLAIM_SUMMARY_CHARS = DEFAULT_MAX_BYTES;
export const MAX_WORKER_CLAIM_SUMMARY_BYTES = DEFAULT_MAX_BYTES;
export const MAX_WORKER_CLAIM_BLOCKERS = 32;
export const MAX_WORKER_CLAIM_BLOCKER_CHARS = 1_000;
export const MAX_WORKER_CLAIM_CHANGED_FILES = 128;
export const MAX_WORKER_CLAIM_CHANGED_FILE_CHARS = 2_048;
export const MAX_WORKER_CLAIM_REQUEST_ID_CHARS = 256;
export const MAX_WORKER_CLAIM_TERMINAL_ATTEMPT_ID_CHARS = 256;
export const MAX_WORKER_CLAIM_USAGE_REPORT_ID_CHARS = 256;
export const MAX_WORKER_CLAIM_TIMESTAMP_CHARS = 128;
export const MAX_WORKER_CLAIM_VERIFICATION_SUBJECT_ID_CHARS = 256;
export const MAX_WORKER_CLAIM_REASON_CODES = 32;
export const MAX_WORKER_CLAIM_REASON_CODE_CHARS = 128;
export const MAX_WORKER_CLAIM_COMMAND_RECEIPTS = 64;
export const MAX_WORKER_CLAIM_COMMAND_CHARS = 240;
/** The stakes facts one command receipt carries, scanned from its full text when the receipt is built. */
export const MAX_WORKER_CLAIM_STAKES_FACTS = 16;
export const MAX_WORKER_CLAIM_RECEIPT_FIELD_CHARS = 512;
export const MAX_WORKER_REPORT_ENTRIES = 64;
export const MAX_WORKER_REPORT_TEXT_CHARS = 2_000;
export const MAX_WORKER_REPORT_REFS = 32;

/**
 * The blocker line shown while a claim's owner-required independent verification has not settled. It is display only:
 * the host holds the claim open through `pending: ["verification"]` and no decision reads this text.
 */
const VERIFICATION_PENDING_BLOCKER_LINE = "independent verification is required before acceptance";

/**
 * Whether the claim waits for its independent verifier: the typed flag, or, for a claim stored before the flag
 * existed, the one line that showed it. The legacy line is read only where a verifier verdict already exists
 * for the claim's own attempt, so a worker's blocker text cannot hold or release anything.
 */
export function isVerificationPending(claim: WorkerClaim): boolean {
	if (claim.pending !== undefined) return claim.pending.includes("verification");
	// comms-legacy-decoder: a claim stored before `pending` existed carries the wait only as this display line.
	return (claim.blockers ?? []).some((blocker) => blocker === VERIFICATION_PENDING_BLOCKER_LINE);
}

/** The claim held open until its independent verifier settles it: the typed flag, and the line that shows it. */
export function withVerificationPending(claim: WorkerClaim): WorkerClaim {
	return {
		...claim,
		pending: [...new Set([...(claim.pending ?? []), "verification" as const])],
		blockers: [...(claim.blockers ?? []), VERIFICATION_PENDING_BLOCKER_LINE],
	};
}

/** The claim once its verifier has settled it: the flag and the line that showed it are gone. */
export function withoutVerificationPending(claim: WorkerClaim): WorkerClaim {
	const { pending, blockers, ...rest } = claim;
	const remainingPending = (pending ?? []).filter((entry) => entry !== "verification");
	const remainingBlockers = (blockers ?? []).filter((blocker) => blocker !== VERIFICATION_PENDING_BLOCKER_LINE);
	return {
		...rest,
		...(remainingPending.length > 0 ? { pending: remainingPending } : {}),
		...(remainingBlockers.length > 0 ? { blockers: remainingBlockers } : {}),
	};
}

export interface BoundedWorkerClaimStrings {
	values: string[];
	overflowed: boolean;
}

function collectBoundedWorkerClaimStrings(
	values: readonly string[],
	maximumCount: number,
	maximumChars: number,
	trim: boolean,
): BoundedWorkerClaimStrings {
	const bounded: string[] = [];
	const seen = new Set<string>();
	let overflowed = values.length > maximumCount;
	for (let index = 0; index < Math.min(values.length, maximumCount); index++) {
		const raw = values[index];
		if (typeof raw !== "string" || raw.length > maximumChars) {
			overflowed = true;
			continue;
		}
		const normalized = trim ? raw.trim() : raw;
		if (!normalized || seen.has(normalized)) continue;
		seen.add(normalized);
		bounded.push(normalized);
	}
	return { values: bounded, overflowed };
}

/** Native host observations may be reduced for terminal storage, but callers must surface overflow. */
export function collectBoundedWorkerClaimBlockers(values: readonly string[]): BoundedWorkerClaimStrings {
	return collectBoundedWorkerClaimStrings(values, MAX_WORKER_CLAIM_BLOCKERS, MAX_WORKER_CLAIM_BLOCKER_CHARS, true);
}

/** Changed paths preserve their exact spelling; trimming a real path could change its meaning. */
export function collectBoundedWorkerClaimChangedFiles(values: readonly string[]): BoundedWorkerClaimStrings {
	return collectBoundedWorkerClaimStrings(
		values,
		MAX_WORKER_CLAIM_CHANGED_FILES,
		MAX_WORKER_CLAIM_CHANGED_FILE_CHARS,
		false,
	);
}

function invalidWorkerClaim(message: string): never {
	throw new Error(`Invalid worker claim: ${message}`);
}

/**
 * The worker boundary must not evaluate accessors from managed/external reports. Copy only own
 * data descriptors, then validate and construct a fresh contract object from the bounded values.
 */
function ownWorkerClaimDataRecord(value: unknown, label: string): Record<string, unknown> {
	if (!isPlainRecord(value)) invalidWorkerClaim(`${label} must be a plain object.`);
	const descriptors = Object.getOwnPropertyDescriptors(value);
	const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	for (const [key, descriptor] of Object.entries(descriptors)) {
		if (!("value" in descriptor)) invalidWorkerClaim(`${label}.${key} must not be an accessor.`);
		record[key] = descriptor.value;
	}
	return record;
}

function requiredWorkerClaimString(value: unknown, label: string, maximumChars: number): string {
	if (typeof value !== "string" || value.length === 0) invalidWorkerClaim(`${label} must be a non-empty string.`);
	if (value.length > maximumChars) invalidWorkerClaim(`${label} exceeds ${maximumChars} characters.`);
	return value;
}

function requiredWorkerClaimSummary(value: unknown): string {
	const summary = requiredWorkerClaimString(value, "claim.summary", MAX_WORKER_CLAIM_SUMMARY_CHARS);
	if (Buffer.byteLength(summary, "utf8") > MAX_WORKER_CLAIM_SUMMARY_BYTES) {
		invalidWorkerClaim(`claim.summary exceeds ${MAX_WORKER_CLAIM_SUMMARY_BYTES} bytes.`);
	}
	return summary;
}

/** Bound a host-produced claim summary without splitting a UTF-8 code point. */
export function clipWorkerClaimSummary(value: string, suffix = ""): string {
	const suffixBytes = Buffer.byteLength(suffix, "utf8");
	if (suffixBytes > MAX_WORKER_CLAIM_SUMMARY_BYTES) {
		throw new TypeError("Worker claim summary suffix exceeds the inline output ceiling.");
	}
	return `${utf8PrefixByBytes(value, MAX_WORKER_CLAIM_SUMMARY_BYTES - suffixBytes)}${suffix}`;
}

function optionalWorkerClaimString(value: unknown, label: string, maximumChars: number): string | undefined {
	if (value === undefined) return undefined;
	return requiredWorkerClaimString(value, label, maximumChars);
}

function workerClaimStringArray(value: unknown, label: string, maximumCount: number, maximumChars: number): string[] {
	if (!Array.isArray(value)) invalidWorkerClaim(`${label} must be an array.`);
	if (value.length > maximumCount) invalidWorkerClaim(`${label} exceeds ${maximumCount} entries.`);
	const copied: string[] = [];
	const seen = new Set<string>();
	for (let index = 0; index < value.length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (!descriptor || !("value" in descriptor)) invalidWorkerClaim(`${label}[${index}] must be a data value.`);
		const item = requiredWorkerClaimString(descriptor.value, `${label}[${index}]`, maximumChars);
		if (seen.has(item)) continue;
		seen.add(item);
		copied.push(item);
	}
	return copied;
}

export function boundedWorkerClaimStrings(
	values: readonly string[],
	maximumCount: number,
	maximumChars: number,
): string[] {
	const bounded: string[] = [];
	const seen = new Set<string>();
	for (const value of values) {
		const normalized = value.trim().slice(0, maximumChars);
		if (!normalized || seen.has(normalized)) continue;
		seen.add(normalized);
		bounded.push(normalized);
		if (bounded.length >= maximumCount) break;
	}
	return bounded;
}

/**
 * The findings a collaboration (herdr) worker's free-text report marks inconclusive, one per `INCONCLUSIVE:` line,
 * bounded like blockers. That report carries no typed field; its prefixed lines are the only structure it gives.
 */
export function inconclusiveLinesIn(text: string | undefined): string[] {
	if (!text) return [];
	// comms-legacy-decoder: an external CLI worker reports free text, so its line prefix is read until the report command carries a typed list.
	const reportedLines = text.split(/\r?\n/).map((line) => line.trim());
	return collectBoundedWorkerClaimBlockers(
		reportedLines
			.filter((line) => line.toUpperCase().startsWith(INCONCLUSIVE_LINE_PREFIX))
			.map((line) => line.slice(INCONCLUSIVE_LINE_PREFIX.length)),
	).values;
}

/**
 * One nonce-fenced untrusted block holding worker-supplied values, one per line, each bounded by the
 * caller's `sanitize`; `path` tells it every value is one path. A deliverer whose content is replayed
 * against a durable record passes a fixed `nonce` so the replayed text is byte-identical.
 */
export function fenceWorkerClaimValues(
	values: readonly string[],
	sanitize: WorkerClaimValueBound,
	source: string,
	nonce?: string,
	path = false,
): string {
	return fenceBoundedWorkerClaimValues(
		values.map((value) => sanitize(value, path)),
		source,
		nonce,
	);
}

function fenceBoundedWorkerClaimValues(values: readonly string[], source: string, nonce: string | undefined): string {
	return wrapUntrustedText(values.join("\n"), source, nonce ? { nonce } : undefined);
}

/** Bounds one worker-supplied value before it is fenced; `path` is set when the value is one path. */
export type WorkerClaimValueBound = (value: string, path: boolean) => string;

/** A terminal handoff's one-line claim fields (the success summary): a single line, head and tail kept. */
export const MAX_HANDOFF_CLAIM_LINE_CHARS = 120;
/**
 * A terminal handoff's bound on each fenced claim value. Its head budget, `ceil((240 - 1) / 2) = 120`, keeps a host
 * lane finding's opening clause through its quoted lane key (`worker_lane: ... lane '<key>'`) whole, so the parent reads
 * which lane holds the work.
 */
export const MAX_HANDOFF_CLAIM_VALUE_CHARS = 240;

/** One line of at most {@link MAX_HANDOFF_CLAIM_LINE_CHARS}: line breaks become spaces, other spacing is kept. */
export function handoffClaimLine(value: string): string {
	return boundedText(value.replace(/[\r\n]+/g, " "), MAX_HANDOFF_CLAIM_LINE_CHARS);
}

/**
 * A lane reason code as a handoff header line carries it: identifier characters only, at most
 * {@link MAX_HANDOFF_CLAIM_LINE_CHARS}, cut at its end. It names no path, and an elision mark would read as `_`.
 */
export function handoffReasonCode(value: string): string {
	return value
		.replace(/[\r\n]+/g, " ")
		.slice(0, MAX_HANDOFF_CLAIM_LINE_CHARS)
		.replace(/[^\w.:,-]/g, "_");
}

/** One fenced value of at most {@link MAX_HANDOFF_CLAIM_VALUE_CHARS}: line breaks become spaces; a path keeps no head. */
export const handoffClaimValue: WorkerClaimValueBound = (value, path) =>
	boundedText(value.replace(/[\r\n]+/g, " "), MAX_HANDOFF_CLAIM_VALUE_CHARS, { path });

/**
 * What the parent is told about a worker's unsettled findings: what System One settled, and what is
 * still open with the owner route that applies. One wording for every surface that shows a claim.
 * Every worker-supplied value (items and the follow-up path) sits inside a nonce-fenced untrusted
 * block; only the host's own guidance sentences stand outside it.
 */
export function workerClaimSettlementLines(
	claim: Pick<WorkerClaim, "inconclusive" | "systemOneSettled" | "ownerFollowUp">,
	sanitize: WorkerClaimValueBound = (value) => value,
	source = "worker-claim",
	nonce?: string,
): string[] {
	const fenced = (values: readonly string[]): string => fenceWorkerClaimValues(values, sanitize, source, nonce);
	const lines: string[] = [];
	if (claim.systemOneSettled && claim.systemOneSettled.length > 0)
		lines.push(`System One settled (untrusted worker evidence):\n${fenced(claim.systemOneSettled)}`);
	if (claim.inconclusive && claim.inconclusive.length > 0) {
		// The follow-up is one path (the owner's follow-up document); the items are findings.
		lines.push(
			claim.ownerFollowUp
				? `Inconclusive, recorded for the owner (follow-up path first, then the items). Continue with what does not depend on it and list it in your final answer (untrusted worker evidence):\n${fenceBoundedWorkerClaimValues([sanitize(claim.ownerFollowUp, true), ...claim.inconclusive.map((item) => sanitize(item, false))], source, nonce)}`
				: `Inconclusive, never treat as confirmed. The parent must investigate the missing evidence or follow up with the worker. Ask the owner only for a decision or information that requires them (untrusted worker evidence):\n${fenced(claim.inconclusive)}`,
		);
	}
	return lines;
}

/**
 * Applies the one mandatory bounded claim contract before persistence, review, finalization, or
 * artifact inspection. Host-built/native reports have already bounded their model output; foreign
 * reports must fit the exact same envelope and are rejected before cloning or getter invocation.
 */
const REPORT_REQUIREMENT_STATUSES: ReadonlySet<unknown> = new Set<WorkerReportRequirementStatus>([
	"met",
	"partial",
	"not_met",
	"not_applicable",
]);
const HOST_VERDICT_KINDS: ReadonlySet<unknown> = new Set([
	"accepted",
	"needs_more",
	"rejected",
	"blocked",
	"unverified",
]);

function workerClaimRecordArray(value: unknown, label: string, maximumCount: number): Record<string, unknown>[] {
	if (!Array.isArray(value)) invalidWorkerClaim(`${label} must be an array.`);
	if (value.length > maximumCount) invalidWorkerClaim(`${label} exceeds ${maximumCount} entries.`);
	return value.map((entry, index) => ownWorkerClaimDataRecord(entry, `${label}[${index}]`));
}

function optionalWorkerClaimInteger(value: unknown, label: string): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value)) invalidWorkerClaim(`${label} must be an integer.`);
	return value;
}

function optionalCommandDigest(value: unknown, label: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
		invalidWorkerClaim(`${label} must be a SHA-256 digest.`);
	return value;
}

function normalizeCommandReceipts(value: unknown): WorkerCommandReceipt[] {
	return workerClaimRecordArray(value, "claim.commandReceipts", MAX_WORKER_CLAIM_COMMAND_RECEIPTS).map(
		(entry, index) => {
			const label = `claim.commandReceipts[${index}]`;
			if (typeof entry.isError !== "boolean") invalidWorkerClaim(`${label}.isError must be boolean.`);
			const exitCode = optionalWorkerClaimInteger(entry.exitCode, `${label}.exitCode`);
			const durationMs = optionalWorkerClaimInteger(entry.durationMs, `${label}.durationMs`);
			const commandDigest = optionalCommandDigest(entry.commandDigest, `${label}.commandDigest`);
			// The stakes fields are additive and forward-only: a receipt written before the scan has none, and its stakes read its head.
			const stakesFacts =
				entry.stakesFacts === undefined
					? undefined
					: workerClaimStringArray(
							entry.stakesFacts,
							`${label}.stakesFacts`,
							MAX_WORKER_CLAIM_STAKES_FACTS,
							MAX_WORKER_CLAIM_RECEIPT_FIELD_CHARS,
						);
			const stakesFileWrites = optionalWorkerClaimInteger(entry.stakesFileWrites, `${label}.stakesFileWrites`);
			const stakesUnread = optionalWorkerClaimInteger(entry.stakesUnread, `${label}.stakesUnread`);
			return {
				id: requiredWorkerClaimString(entry.id, `${label}.id`, MAX_WORKER_CLAIM_RECEIPT_FIELD_CHARS),
				tool: requiredWorkerClaimString(entry.tool, `${label}.tool`, MAX_WORKER_CLAIM_RECEIPT_FIELD_CHARS),
				command: requiredWorkerClaimString(entry.command, `${label}.command`, MAX_WORKER_CLAIM_COMMAND_CHARS),
				...(commandDigest ? { commandDigest } : {}),
				isError: entry.isError,
				...(exitCode !== undefined ? { exitCode } : {}),
				...(durationMs !== undefined ? { durationMs } : {}),
				...(stakesFacts !== undefined ? { stakesFacts } : {}),
				...(stakesFileWrites !== undefined ? { stakesFileWrites } : {}),
				...(stakesUnread !== undefined ? { stakesUnread } : {}),
			};
		},
	);
}

function normalizeSubmittedReport(value: unknown): WorkerSubmittedReport {
	const report = ownWorkerClaimDataRecord(value, "claim.report");
	const refs = (entry: unknown, label: string) =>
		workerClaimStringArray(entry ?? [], label, MAX_WORKER_REPORT_REFS, MAX_WORKER_CLAIM_RECEIPT_FIELD_CHARS);
	const texts = (entry: unknown, label: string) =>
		workerClaimStringArray(entry ?? [], label, MAX_WORKER_REPORT_ENTRIES, MAX_WORKER_REPORT_TEXT_CHARS);
	if (report.ownerUpdate !== undefined && report.ownerUpdate !== "none")
		invalidWorkerClaim("claim.report.ownerUpdate is invalid.");
	if (report.conditionMet !== undefined && report.conditionMet !== true)
		invalidWorkerClaim("claim.report.conditionMet is invalid.");
	const blockerCode = WORKER_DECLARABLE_BLOCKERS.find((code) => code === report.blockerCode);
	if (report.blockerCode !== undefined && blockerCode === undefined)
		invalidWorkerClaim("claim.report.blockerCode is invalid.");
	let progress: WorkerReportProgress | undefined;
	if (report.progress !== undefined) {
		try {
			progress = parseWorkerReportProgress(report.progress, "claim.report.progress");
		} catch (error) {
			invalidWorkerClaim(error instanceof Error ? error.message : String(error));
		}
	}
	// The bounds `submittedReportFromArguments` keeps: a requirement id, and the open item it names.
	const inconclusiveRequirements = workerClaimRecordArray(
		report.inconclusiveRequirements ?? [],
		"claim.report.inconclusiveRequirements",
		MAX_WORKER_REPORT_ENTRIES,
	).map((entry, index) => {
		const label = `claim.report.inconclusiveRequirements[${index}]`;
		if (Object.keys(entry).some((key) => key !== "requirementId" && key !== "item"))
			invalidWorkerClaim(`${label} must be a closed object.`);
		return {
			requirementId: requiredWorkerClaimString(
				entry.requirementId,
				`${label}.requirementId`,
				MAX_WORKER_CLAIM_RECEIPT_FIELD_CHARS,
			),
			item: requiredWorkerClaimString(entry.item, `${label}.item`, MAX_WORKER_REPORT_TEXT_CHARS),
		};
	});
	return {
		requirements: workerClaimRecordArray(
			report.requirements ?? [],
			"claim.report.requirements",
			MAX_WORKER_REPORT_ENTRIES,
		).map((entry, index) => {
			const label = `claim.report.requirements[${index}]`;
			if (!REPORT_REQUIREMENT_STATUSES.has(entry.status)) invalidWorkerClaim(`${label}.status is invalid.`);
			const note = optionalWorkerClaimString(entry.note, `${label}.note`, MAX_WORKER_REPORT_TEXT_CHARS);
			return {
				id: requiredWorkerClaimString(entry.id, `${label}.id`, MAX_WORKER_CLAIM_RECEIPT_FIELD_CHARS),
				status: entry.status as WorkerReportRequirementStatus,
				evidence: refs(entry.evidence, `${label}.evidence`),
				...(note !== undefined ? { note } : {}),
			};
		}),
		checks: workerClaimRecordArray(report.checks ?? [], "claim.report.checks", MAX_WORKER_REPORT_ENTRIES).map(
			(entry, index) => {
				const label = `claim.report.checks[${index}]`;
				if (entry.result !== "passed" && entry.result !== "failed" && entry.result !== "not_run")
					invalidWorkerClaim(`${label}.result is invalid.`);
				const receiptId = optionalWorkerClaimString(
					entry.receiptId,
					`${label}.receiptId`,
					MAX_WORKER_CLAIM_RECEIPT_FIELD_CHARS,
				);
				const note = optionalWorkerClaimString(entry.note, `${label}.note`, MAX_WORKER_REPORT_TEXT_CHARS);
				const commandDigest = optionalCommandDigest(entry.commandDigest, `${label}.commandDigest`);
				return {
					command: requiredWorkerClaimString(entry.command, `${label}.command`, MAX_WORKER_CLAIM_COMMAND_CHARS),
					...(commandDigest ? { commandDigest } : {}),
					...(receiptId !== undefined ? { receiptId } : {}),
					result: entry.result,
					...(note !== undefined ? { note } : {}),
				};
			},
		),
		changes: workerClaimRecordArray(report.changes ?? [], "claim.report.changes", MAX_WORKER_REPORT_ENTRIES).map(
			(entry, index) => {
				const label = `claim.report.changes[${index}]`;
				return {
					file: requiredWorkerClaimString(entry.file, `${label}.file`, MAX_WORKER_CLAIM_CHANGED_FILE_CHARS),
					what: requiredWorkerClaimString(entry.what, `${label}.what`, MAX_WORKER_REPORT_TEXT_CHARS),
					...(entry.serves !== undefined ? { serves: refs(entry.serves, `${label}.serves`) } : {}),
				};
			},
		),
		assumptions: texts(report.assumptions, "claim.report.assumptions"),
		regressions: texts(report.regressions, "claim.report.regressions"),
		remaining: texts(report.remaining, "claim.report.remaining"),
		...(report.ownerUpdate === "none" ? { ownerUpdate: "none" as const } : {}),
		...(report.conditionMet === true ? { conditionMet: true as const } : {}),
		...(blockerCode !== undefined ? { blockerCode } : {}),
		...(inconclusiveRequirements.length > 0 ? { inconclusiveRequirements } : {}),
		...(progress !== undefined ? { progress } : {}),
	};
}

const HOST_FINDING_CODES: ReadonlySet<unknown> = new Set<WorkerHostFindingCode>([
	"overlap",
	"protected_path",
	"lane",
	"mutation_uncertain",
	"omitted",
]);
const CLAIM_PENDING_STATES: ReadonlySet<unknown> = new Set<WorkerClaimPending>(["verification"]);

function normalizeHostFindings(value: unknown): WorkerHostFinding[] {
	return workerClaimRecordArray(value, "claim.hostFindings", MAX_WORKER_CLAIM_BLOCKERS).map((entry, index) => {
		const label = `claim.hostFindings[${index}]`;
		if (!HOST_FINDING_CODES.has(entry.code)) invalidWorkerClaim(`${label}.code is invalid.`);
		return {
			code: entry.code as WorkerHostFindingCode,
			text: requiredWorkerClaimString(entry.text, `${label}.text`, MAX_WORKER_CLAIM_BLOCKER_CHARS),
		};
	});
}

function normalizePending(value: unknown): WorkerClaimPending[] {
	const states = workerClaimStringArray(value, "claim.pending", CLAIM_PENDING_STATES.size, 32);
	if (!states.every((state) => CLAIM_PENDING_STATES.has(state))) invalidWorkerClaim("claim.pending is invalid.");
	return states as WorkerClaimPending[];
}

function workerClaimBoolean(value: unknown, label: string): boolean {
	if (typeof value !== "boolean") invalidWorkerClaim(`${label} must be boolean.`);
	return value;
}

function normalizeHostVerdict(value: unknown): WorkerHostVerdict {
	const verdict = ownWorkerClaimDataRecord(value, "claim.hostVerdict");
	if (!HOST_VERDICT_KINDS.has(verdict.verdict)) invalidWorkerClaim("claim.hostVerdict.verdict is invalid.");
	if (verdict.judgedBy !== "code" && verdict.judgedBy !== "system_one")
		invalidWorkerClaim("claim.hostVerdict.judgedBy is invalid.");
	return {
		verdict: verdict.verdict as WorkerHostVerdict["verdict"],
		coveredRequirementIds: workerClaimStringArray(
			verdict.coveredRequirementIds ?? [],
			"claim.hostVerdict.coveredRequirementIds",
			MAX_WORKER_REPORT_ENTRIES,
			MAX_WORKER_CLAIM_RECEIPT_FIELD_CHARS,
		),
		missing: workerClaimStringArray(
			verdict.missing ?? [],
			"claim.hostVerdict.missing",
			MAX_WORKER_REPORT_ENTRIES,
			MAX_WORKER_REPORT_TEXT_CHARS,
		),
		reasonCodes: workerClaimStringArray(
			verdict.reasonCodes ?? [],
			"claim.hostVerdict.reasonCodes",
			MAX_WORKER_CLAIM_REASON_CODES,
			MAX_WORKER_CLAIM_REASON_CODE_CHARS,
		),
		...(verdict.allRequirementsCovered !== undefined
			? {
					allRequirementsCovered: workerClaimBoolean(
						verdict.allRequirementsCovered,
						"claim.hostVerdict.allRequirementsCovered",
					),
				}
			: {}),
		judgedBy: verdict.judgedBy,
		at: requiredWorkerClaimString(verdict.at, "claim.hostVerdict.at", MAX_WORKER_CLAIM_TIMESTAMP_CHARS),
	};
}

export function normalizeWorkerClaimForHost(value: unknown): WorkerClaim {
	const claim = ownWorkerClaimDataRecord(value, "claim");
	const status = claim.status;
	if (
		status !== "completed" &&
		status !== "partial" &&
		status !== "blocked" &&
		status !== "failed" &&
		status !== "cancelled"
	) {
		invalidWorkerClaim("claim.status is invalid.");
	}
	if (
		claim.outputFormat !== undefined &&
		claim.outputFormat !== "structured" &&
		claim.outputFormat !== "plain_text" &&
		claim.outputFormat !== "report" &&
		claim.outputFormat !== "unstructured_after_request"
	) {
		invalidWorkerClaim("claim.outputFormat is invalid.");
	}
	if (claim.parentReviewRequired !== undefined && typeof claim.parentReviewRequired !== "boolean") {
		invalidWorkerClaim("claim.parentReviewRequired must be boolean.");
	}
	const verification =
		claim.verification === undefined ? undefined : ownWorkerClaimDataRecord(claim.verification, "claim.verification");
	if (verification && verification.verdict !== "accepted" && verification.verdict !== "rejected") {
		invalidWorkerClaim("claim.verification.verdict is invalid.");
	}
	const normalizedVerification: WorkerClaim["verification"] = verification
		? {
				subjectTaskId: requiredWorkerClaimString(
					verification.subjectTaskId,
					"claim.verification.subjectTaskId",
					MAX_WORKER_CLAIM_VERIFICATION_SUBJECT_ID_CHARS,
				),
				verdict: verification.verdict === "accepted" ? "accepted" : "rejected",
				reasonCodes: workerClaimStringArray(
					verification.reasonCodes,
					"claim.verification.reasonCodes",
					MAX_WORKER_CLAIM_REASON_CODES,
					MAX_WORKER_CLAIM_REASON_CODE_CHARS,
				),
			}
		: undefined;
	if (normalizedVerification && normalizedVerification.reasonCodes.length === 0) {
		invalidWorkerClaim("claim.verification.reasonCodes must not be empty.");
	}
	return {
		requestId: requiredWorkerClaimString(claim.requestId, "claim.requestId", MAX_WORKER_CLAIM_REQUEST_ID_CHARS),
		...(claim.terminalAttemptId !== undefined
			? {
					terminalAttemptId: requiredWorkerClaimString(
						claim.terminalAttemptId,
						"claim.terminalAttemptId",
						MAX_WORKER_CLAIM_TERMINAL_ATTEMPT_ID_CHARS,
					),
				}
			: {}),
		status,
		summary: requiredWorkerClaimSummary(claim.summary),
		...(claim.outputFormat !== undefined ? { outputFormat: claim.outputFormat } : {}),
		...(claim.evidence !== undefined ? { evidence: normalizeEvidenceBundleForStorage(claim.evidence) } : {}),
		changedFiles: workerClaimStringArray(
			claim.changedFiles,
			"claim.changedFiles",
			MAX_WORKER_CLAIM_CHANGED_FILES,
			MAX_WORKER_CLAIM_CHANGED_FILE_CHARS,
		),
		...(claim.blockers !== undefined
			? {
					blockers: workerClaimStringArray(
						claim.blockers,
						"claim.blockers",
						MAX_WORKER_CLAIM_BLOCKERS,
						MAX_WORKER_CLAIM_BLOCKER_CHARS,
					),
				}
			: {}),
		...(claim.hostFindings !== undefined ? { hostFindings: normalizeHostFindings(claim.hostFindings) } : {}),
		...(claim.pending !== undefined ? { pending: normalizePending(claim.pending) } : {}),
		...(claim.inconclusive !== undefined
			? {
					inconclusive: workerClaimStringArray(
						claim.inconclusive,
						"claim.inconclusive",
						MAX_WORKER_CLAIM_BLOCKERS,
						MAX_WORKER_CLAIM_BLOCKER_CHARS,
					),
				}
			: {}),
		...(claim.systemOneSettled !== undefined
			? {
					systemOneSettled: workerClaimStringArray(
						claim.systemOneSettled,
						"claim.systemOneSettled",
						MAX_WORKER_CLAIM_BLOCKERS,
						MAX_WORKER_CLAIM_BLOCKER_CHARS,
					),
				}
			: {}),
		...(claim.ownerFollowUp !== undefined
			? {
					ownerFollowUp: requiredWorkerClaimString(
						claim.ownerFollowUp,
						"claim.ownerFollowUp",
						MAX_WORKER_CLAIM_BLOCKER_CHARS,
					),
				}
			: {}),
		...(claim.usageReportId !== undefined
			? {
					usageReportId: requiredWorkerClaimString(
						claim.usageReportId,
						"claim.usageReportId",
						MAX_WORKER_CLAIM_USAGE_REPORT_ID_CHARS,
					),
				}
			: {}),
		...(claim.createdAt !== undefined
			? {
					createdAt: optionalWorkerClaimString(
						claim.createdAt,
						"claim.createdAt",
						MAX_WORKER_CLAIM_TIMESTAMP_CHARS,
					),
				}
			: {}),
		...(claim.parentReviewRequired !== undefined ? { parentReviewRequired: claim.parentReviewRequired } : {}),
		...(claim.parentReviewedAt !== undefined
			? {
					parentReviewedAt: optionalWorkerClaimString(
						claim.parentReviewedAt,
						"claim.parentReviewedAt",
						MAX_WORKER_CLAIM_TIMESTAMP_CHARS,
					),
				}
			: {}),
		...(normalizedVerification ? { verification: normalizedVerification } : {}),
		...(claim.commandReceipts !== undefined
			? { commandReceipts: normalizeCommandReceipts(claim.commandReceipts) }
			: {}),
		...(claim.report !== undefined ? { report: normalizeSubmittedReport(claim.report) } : {}),
		...(claim.hostVerdict !== undefined ? { hostVerdict: normalizeHostVerdict(claim.hostVerdict) } : {}),
	};
}

export function normalizeWorkerClaimReasonCode(value: unknown, fallback: string): string {
	return (typeof value === "string" && value.trim() ? value.trim() : fallback).slice(
		0,
		MAX_WORKER_CLAIM_REASON_CODE_CHARS,
	);
}

export function cloneWorkerClaimForStorage(claim: WorkerClaim): WorkerClaim {
	return normalizeWorkerClaimForHost(claim);
}

export function isWorkerClaim(value: unknown): value is WorkerClaim {
	try {
		normalizeWorkerClaimForHost(value);
		return true;
	} catch {
		return false;
	}
}

/**
 * True iff {@link validateWorkerClaim}'s gate would flag this claim "ask-user" /
 * "parent_review_required" (the two branches at :110 and :178 below) — an otherwise-completed
 * claim the parent must explicitly look at because it reports blockers, or reports file mutations
 * that passed path-scope validation. Reuses `validateWorkerClaim` itself rather than a
 * separately-maintained heuristic, so a persisted review marker can never drift from the
 * gate's actual verdict.
 */
export function isParentReviewRequired(args: { request: WorkerRequest; claim: WorkerClaim; cwd?: string }): boolean {
	const acceptance = validateWorkerClaim(args);
	if (acceptance.outcome === "ask-user" && acceptance.reasonCode === "parent_review_required") return true;
	// A claim that did not complete (cancelled, failed, blocked) is not an ask-user outcome of the gate, but what the
	// host itself observed about the worker is evidence the parent must review. The marker is still derived from
	// the claim as it stands, never carried over, so it cannot outlive the findings that justify it.
	return Boolean(
		args.claim.hostFindings?.some((finding) => finding.code === "mutation_uncertain") ||
			(args.claim.status !== "completed" &&
				((args.claim.hostFindings?.length ?? 0) > 0 || args.claim.changedFiles.length > 0)),
	);
}

export function validateWorkerClaim(args: {
	request: WorkerRequest;
	claim: WorkerClaim;
	/**
	 * Baseline for relative paths — BOTH the runner's cwd-relative `changedFiles` and the
	 * envelope's possibly-relative path scopes resolve against this. Defaults to process.cwd()
	 * for callers whose session cwd is the process cwd.
	 */
	cwd?: string;
	requirementIds?: readonly string[];
	acceptanceCriteria?: readonly string[];
}): GateOutcome {
	const { request } = args;
	let claim: WorkerClaim;
	try {
		claim = normalizeWorkerClaimForHost(args.claim);
	} catch (error) {
		return {
			outcome: "block",
			gate: "worker_claim",
			reasonCode: "invalid_worker_claim",
			message: error instanceof Error ? error.message : "Worker claim failed host validation.",
		};
	}
	const baseDir = args.cwd ?? process.cwd();

	if (claim.requestId !== request.id) {
		return {
			outcome: "block",
			gate: "worker_claim",
			reasonCode: "request_id_mismatch",
			message: `Claim requestId '${claim.requestId}' does not match request id '${request.id}'.`,
		};
	}

	if (claim.status === "partial") {
		return {
			outcome: "ask-user",
			gate: "worker_claim",
			reasonCode: "parent_review_required",
			message: `Worker finished with partial claim status '${claim.status}'.`,
			details: claim.blockers && claim.blockers.length > 0 ? { blockers: [...claim.blockers] } : undefined,
		};
	}

	if (claim.status !== "completed") {
		return {
			outcome: "block",
			gate: "worker_claim",
			reasonCode: "worker_not_completed",
			message: `Worker finished with status '${claim.status}'.`,
			details: claim.blockers && claim.blockers.length > 0 ? { blockers: [...claim.blockers] } : undefined,
		};
	}

	if (!claim.usageReportId) {
		return {
			outcome: "block",
			gate: "worker_claim",
			reasonCode: "missing_usage_report",
			message: "Completed worker claim is missing usageReportId.",
		};
	}

	if (claim.blockers && claim.blockers.length > 0) {
		return {
			outcome: "ask-user",
			gate: "worker_claim",
			reasonCode: "parent_review_required",
			message: "Completed worker claim includes blockers and requires parent review.",
			details: { blockers: [...claim.blockers] },
		};
	}

	const inconclusiveItems = allInconclusiveItems(claim);
	if (claim.changedFiles.length > 0) {
		if (!request.envelope.allowedPaths || request.envelope.allowedPaths.length === 0) {
			return {
				outcome: "block",
				gate: "worker_claim",
				reasonCode: "missing_path_scope",
				message: "Worker changed files but no allowedPaths are configured in the envelope.",
			};
		}

		// The runner reports changed files relative to the session cwd — resolve file and scope
		// roots against the SAME baseline. Resolving per-root double-prefixed nested names and
		// let a denied subtree slip past the deny rule.
		const resolvedAllowed = request.envelope.allowedPaths.map((p) => path.resolve(baseDir, p));
		const resolvedDenied = request.envelope.deniedPaths?.map((p) => path.resolve(baseDir, p));
		for (const changedFile of claim.changedFiles) {
			let isInsideAny = false;
			let isDenied = false;

			const scopedChangedFile = path.resolve(baseDir, changedFile);
			for (const root of resolvedAllowed) {
				const decision = checkPathScope(
					{
						root,
						allowedPaths: resolvedAllowed,
						deniedPaths: resolvedDenied,
					},
					scopedChangedFile,
				);

				if (decision.kind === "denied") {
					isDenied = true;
					break;
				}
				if (decision.kind === "inside") {
					isInsideAny = true;
				}
			}

			if (isDenied) {
				return {
					outcome: "block",
					gate: "worker_claim",
					reasonCode: "changed_file_denied",
					message: `Worker changed file '${changedFile}' which matches a denied path.`,
				};
			}

			if (!isInsideAny) {
				return {
					outcome: "block",
					gate: "worker_claim",
					reasonCode: "changed_file_outside_scope",
					message: `Worker changed file '${changedFile}' outside allowed scope.`,
				};
			}
		}

		if (inconclusiveItems.length > 0) return inconclusiveReview(inconclusiveItems);
		// The host checked the submitted report against its own receipts and recorded changes and accepted it: the
		// files and checks are verified, so an extra explicit review would only latch the parent.
		if (claim.hostVerdict?.verdict === "accepted") {
			return {
				outcome: "allow",
				gate: "worker_claim",
				reasonCode: "allowed",
				message: "Worker claim changed files in scope and the host accepted its checked report.",
			};
		}
		// Files are inside scope, but worker output is untrusted
		return {
			outcome: "ask-user",
			gate: "worker_claim",
			reasonCode: "parent_review_required",
			message: "Worker changed files require parent review.",
		};
	}

	const hasBoundInconclusive = (claim.report?.inconclusiveRequirements?.length ?? 0) > 0;
	if (hasBoundInconclusive || (inconclusiveItems.length > 0 && !isReadOnlySurveyClaim({ ...args, claim }))) {
		return inconclusiveReview(inconclusiveItems);
	}
	return {
		outcome: "allow",
		gate: "worker_claim",
		reasonCode: "allowed",
		message: "Worker claim is read-only and allowed.",
	};
}

/** All unsettled items a claim carries, combining free `claim.inconclusive` notes and requirement-bound items. */
export function allInconclusiveItems(claim: Pick<WorkerClaim, "inconclusive" | "report">): string[] {
	const bound = (claim.report?.inconclusiveRequirements ?? []).map((entry) => entry.item);
	return [...new Set([...(claim.inconclusive ?? []), ...bound])];
}

export function isReadOnlySurveyClaim(args: {
	request: Pick<WorkerRequest, "envelope">;
	claim: Pick<WorkerClaim, "status" | "changedFiles" | "blockers" | "hostVerdict" | "hostFindings" | "report">;
	requirementIds?: readonly string[];
	acceptanceCriteria?: readonly string[];
}): boolean {
	const { request, claim } = args;
	const hasRequirementsOrCriteria =
		(args.requirementIds?.length ?? 0) > 0 ||
		(args.acceptanceCriteria?.length ?? 0) > 0 ||
		(claim.report?.requirements?.length ?? 0) > 0 ||
		(claim.report?.inconclusiveRequirements?.length ?? 0) > 0;
	return (
		claim.status === "completed" &&
		claim.changedFiles.length === 0 &&
		!request.envelope.capabilities.includes("filesystem.write") &&
		(claim.blockers?.length ?? 0) === 0 &&
		(!claim.hostVerdict || claim.hostVerdict.verdict === "accepted") &&
		!hasRequirementsOrCriteria &&
		(claim.hostFindings?.length ?? 0) === 0
	);
}

/** Merge settled/unsettled System One ladder items onto a claim within durable string bounds. */
export function applySettledInconclusiveToClaim(
	claim: WorkerClaim,
	ladder: {
		readonly settled: readonly string[];
		readonly unsettled: readonly string[];
		readonly ownerFollowUp?: string;
	},
): WorkerClaim {
	const bound = (items: readonly string[]) =>
		boundedWorkerClaimStrings(items, MAX_WORKER_CLAIM_BLOCKERS, MAX_WORKER_CLAIM_BLOCKER_CHARS);
	const boundItems = (claim.report?.inconclusiveRequirements ?? []).map((entry) => entry.item);
	const remaining = [...new Set([...ladder.unsettled, ...boundItems])];
	return {
		...claim,
		inconclusive: remaining.length > 0 ? bound(remaining) : undefined,
		...(ladder.settled.length > 0 ? { systemOneSettled: bound(ladder.settled) } : {}),
		...(ladder.ownerFollowUp ? { ownerFollowUp: ladder.ownerFollowUp } : {}),
	};
}

/** An honest "could not settle this" is not a failure: the parent reviews it and it reaches the owner. */
function inconclusiveReview(inconclusive: readonly string[]): GateOutcome {
	return {
		outcome: "ask-user",
		gate: "worker_claim",
		reasonCode: "parent_review_required",
		message: "Completed worker claim reports inconclusive findings and requires parent review.",
		details: { inconclusive: [...inconclusive] },
	};
}

/**
 * Path-scope-only re-review for a SELF-REPORTED (out-of-process) worker's claimed `changedFiles`
 * -- e.g. a herdr worker's own completion report, which (unlike an in-process worker's) never
 * passed through this process's `applyWorkerActions` envelope enforcement before the write
 * happened; the herdr worker's tool loop runs in a separate process this session does not gate.
 * Reuses {@link validateWorkerClaim}'s exact symlink-safe scope check verbatim -- never
 * reimplement path resolution: synthesizes a minimal, always-"completed" request/claim pair
 * carrying only the reported `changedFiles` and the scope's `allowedPaths`/`deniedPaths`, so the
 * ONLY thing that can vary the verdict is the path-scope branch.
 *
 * Deliberately broader than {@link isParentReviewRequired}: that helper only flags the gate's
 * "ask-user" branch, which is correct for an in-process worker (a write that would have been
 * "block"-worthy was already refused before it could happen, by the SAME envelope, via
 * `applyWorkerActions`). A self-reported claim has no such backstop -- an out-of-scope or denied
 * path already happened on the real filesystem whether or not this gate would allow it, so here
 * ANY non-"allow" verdict (in scope, out of scope, or no scope configured at all) means a human
 * must look, not "the write didn't happen".
 */
export function reviewManagedLaneChangedFiles(args: {
	changedFiles: readonly string[];
	/** The immutable managed-launch profile scope to validate against. */
	envelope: Pick<CapabilityEnvelope, "allowedPaths" | "deniedPaths">;
	cwd?: string;
}): { reviewRequired: boolean; reasonCode: string } {
	const boundedChangedFiles = normalizeWorkerClaimForHost({
		requestId: "managed-lane-review",
		status: "completed",
		summary: "Managed lane changed-file review.",
		changedFiles: args.changedFiles,
		usageReportId: "managed-lane-review",
	}).changedFiles;
	if (boundedChangedFiles.length === 0) {
		return { reviewRequired: false, reasonCode: "no_changed_files" };
	}
	const syntheticId = "managed-lane-review";
	const acceptance = validateWorkerClaim({
		request: {
			id: syntheticId,
			instructions: "",
			route: {
				tier: "cheap",
				risk: "scoped-write",
				confidence: 1,
				reasonCode: "managed_lane_review",
				reasons: [],
			},
			envelope: {
				id: syntheticId,
				capabilities: ["filesystem.write"],
				allowedPaths: args.envelope.allowedPaths,
				deniedPaths: args.envelope.deniedPaths,
			},
		},
		claim: {
			requestId: syntheticId,
			status: "completed",
			summary: "Managed lane changed-file review.",
			changedFiles: boundedChangedFiles,
			usageReportId: syntheticId,
		},
		cwd: args.cwd,
	});
	return { reviewRequired: acceptance.outcome !== "allow", reasonCode: acceptance.reasonCode };
}
