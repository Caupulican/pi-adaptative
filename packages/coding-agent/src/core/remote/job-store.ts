/**
 * The durable job stores of the link, under `<agentDir>/remote/jobs/`, one file per job so a plain directory watch sees
 * every change and two sessions never rewrite each other's jobs:
 *
 * - `out/`: a job this machine placed on a peer (the placer's record), keyed `<executorId>.<jobId>`. The owning session
 *   writes it `pending`; whichever session or channel host holds the link to the peer sends it; the owning session applies
 *   the end.
 * - `in/`: a job a peer placed here (the executor's record), keyed `<placerId>.<jobId>`. Created at most once per placer and
 *   job id, with the digest of the offer it admitted: the same offer again is a replay, a different one a conflict. Its
 *   outbox keeps every progress and outcome frame until the placer acknowledges it.
 * - `turns/`: one small file per placement key and machine, the highest placement turn ever raised for it (`readPlacementTurn`).
 *   It is never released by retention: a turn whose record and lane are both gone is still spent, so the next placement of the
 *   key is the next turn, never a job id an earlier turn already used.
 * - `journal.jsonl`: one line per transition (ids, codes and counts only), bounded by rotation.
 * - `runner.json`: the session that runs placed jobs here, with its model access and room.
 *
 * A record's file is `<machineTag>.<jobId>.json` (`recordFileName`): its machine id as lowercase hex, so a record this build
 * cannot read still names the machine it is with. Every change is a read, change and atomic replace under the record's own lock.
 *
 * A record this build cannot read is never overwritten and never taken for an absent one. A stop of such a record is kept beside
 * it as a cancel marker, `<machineTag>.<jobId>.cancel`, holding only the cancel reason code (`markPath`): the readers honor it
 * until the record reads again (the cancel is then applied to the record and the marker removed) or the record is removed. A marker that is
 * damaged is still that stop, with the reason `marker_unreadable`: damage never drops a stop.
 *
 * An unreadable record file holds a machine's room only while it may still name a live job: past its last write plus the longest
 * job deadline, the offline hold and a grace, it no longer counts (`unreadableHoldingRoom`), and it is named once in a warning. It is
 * left in place, since a newer build may own it.
 *
 * File-name budget: ids are at most 64 characters (`WIRE_ID`), so the longest name is 128 hex + 1 + 64 + `.cancel` (7) = 200
 * bytes, and the longest temporary name (`<file>.<pid>.<uuid>.tmp`, a pid of up to seven digits) adds 49, for 249 bytes.
 */

import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { harnessLog } from "../../kernel/harness-log.ts";
import { isProcessOwnerRecord, ownProcessOwner, type ProcessOwner } from "../../kernel/reliability/owner-identity.ts";
import { retryTransientWin32Sync } from "../../kernel/storage/win32-transient-fs.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";
import { isMissingPathError } from "../util/filesystem-errors.ts";
import { isNonNegativeSafeInteger, isPlainRecord, isPositiveSafeInteger, isSha256Hex } from "../util/value-guards.ts";
import { liveRunnerAdvert, type ModelFact, type RunnerAdvert } from "./capabilities.ts";
import {
	parseInvoiceSource,
	parsePendingInvoice,
	sameInvoiceSource,
	validInvoiceOutbox,
	validInvoiceTransition,
} from "./job-invoice-store.ts";
import {
	bindJobOutcomeToOffer,
	digestOutcome,
	JOB_CANCEL_REASONS,
	JOB_REFUSALS,
	type JobCancelReason,
	type JobFrame,
	type JobInvoiceUsage,
	type JobOffer,
	type JobOutcome,
	type JobProgress,
	type JobRefusal,
	MAX_JOB_DEADLINE_MS,
	parseJobFrame,
	parseJobInvoiceUsage,
	parseJobOffer,
	parseJobOutcome,
	parseJobProgress,
	parsePlacedJobReference,
	placedJobReference,
} from "./job-protocol.ts";
import {
	CANCEL_EXTENSION,
	parseNamedFile,
	RECORD_EXTENSION,
	recordFileName,
	splitRecordName,
} from "./job-record-name.ts";

import { placedJobTerminal } from "./outcome-adapter.ts";
import { createRoutineJob, pruneRoutineJob } from "./routine-job-index.ts";

/**
 * How a placed job ended on the placer's side without an outcome from the executor. `plan_stopped` is a fleet stop that is
 * not the owner's (a plan closed, a join settled without the job, a step retired); the record's cancel reason names which.
 */
export const PLACER_ENDINGS = [
	"machine_offline",
	"machine_revoked",
	"remote_lost",
	"remote_deadline",
	"owner_cancelled",
	"plan_stopped",
	"stop_unreadable",
] as const;
export type PlacerEnding = (typeof PLACER_ENDINGS)[number];

/**
 * The placer's ending for a cancel: the owner's stop, the deadline, a revoke, a stop whose reason a damaged marker lost, or else the
 * plan's own stop.
 */
export function endingOfCancel(reason: JobCancelReason): PlacerEnding {
	if (reason === "owner") return "owner_cancelled";
	if (reason === "deadline") return "remote_deadline";
	if (reason === "revoked") return "machine_revoked";
	if (reason === "marker_unreadable") return "stop_unreadable";
	return "plan_stopped";
}

export type PlacerJobState = "pending" | "accepted" | "refused" | "terminal" | "ended";

/** The structured key a placed job was placed under: the placement's idempotency key and, for a plan step, the step. */
export interface PlacementKey {
	readonly idempotencyKey: string;
	readonly plan?: { readonly planId: string; readonly nodeId: string; readonly version: number };
}

interface StoredJob {
	readonly v: 1 | 2;
	readonly jobId: string;
	readonly offer: JobOffer;
	readonly offerDigest: string;
	/** Epoch milliseconds on the recording side's clock. */
	readonly deadlineAt: number;
	readonly cancel?: JobCancelReason;
}

export interface PlacerJobRecord extends StoredJob {
	readonly executorId: string;
	/** The owner's label for the executor when the job was placed. */
	readonly executorName: string;
	/** The session that placed the job and applies its end. */
	readonly ownerSession: string;
	/** Digest of the scheduled occurrence and the actual placing bot home. Legacy and unrelated jobs omit it. */
	readonly routineScope?: string;
	readonly laneId: string;
	/** The managed lane's attempt, written at placement. Absent on a record a replayed dispatch wrote, or an older build's. */
	readonly attemptId?: string;
	/** Absent on a record an older build wrote: such a record is found through the machine hash alone. */
	readonly placement?: PlacementKey;
	readonly state: PlacerJobState;
	/** Placer clock, epoch milliseconds. */
	readonly createdAt: number;
	readonly refusal?: JobRefusal;
	readonly progress?: JobProgress;
	/** The highest executor frame number this record holds (acknowledged). */
	readonly lastSeq: number;
	readonly outcome?: JobOutcome;
	readonly outcomeDigest?: string;
	/** A second outcome with another digest arrived after the first; it was kept out. */
	readonly conflict?: true;
	readonly ending?: PlacerEnding;
	readonly cancelSent?: true;
	/** The managed lane holds the end; nothing more is applied. */
	readonly appliedAt?: number;
	readonly awaitingInvoice?: true;
	readonly finalInvoice?: JobInvoiceUsage;
	readonly invoiceAppliedAt?: number;
}

export type ExecutorJobState = "admitted" | "running" | "terminal";

export interface OutboxEntry {
	readonly seq: number;
	readonly frame: Extract<JobFrame, { t: "job.progress" | "job.outcome" | "job.invoice" }>;
}

export interface JobInvoiceSource {
	readonly sessionId: string;
	readonly attemptId: string;
}

export interface PendingJobInvoice extends JobInvoiceSource {
	readonly outcomeDigest: string;
	readonly since: number;
}

export interface ExecutorJobRecord extends StoredJob {
	readonly placerId: string;
	readonly placerName: string;
	readonly state: ExecutorJobState;
	/** Executor clock. */
	readonly admittedAt: number;
	/** The offered checkout the job reads, matched by identity at admission. */
	readonly checkout?: string;
	/** The session running the job; a dead runner's job ends as interrupted. */
	readonly runner?: ProcessOwner;
	/** The empty directory an answer-only job starts in, recorded so a restarted runner removes it. */
	readonly workspace?: string;
	readonly laneId?: string;
	/** The last frame number assigned. */
	readonly seq: number;
	readonly outbox: readonly OutboxEntry[];
	readonly ackedSeq: number;
	readonly invoiceSource?: JobInvoiceSource;
	readonly pendingInvoice?: PendingJobInvoice;
	readonly invoiceRetainSince?: number;
}

const MAX_OUTBOX = 64;
const JOURNAL_MAX_BYTES = 512 * 1024;
/** A finished record is kept this long for replay detection, then removed by the next scan. */
const FINISHED_RETENTION_MS = 7 * 24 * 60 * 60_000;

export const jobsDir = (agentDir: string): string => join(agentDir, "remote", "jobs");
export const outDir = (agentDir: string): string => join(jobsDir(agentDir), "out");
export const inDir = (agentDir: string): string => join(jobsDir(agentDir), "in");
const turnsDir = (agentDir: string): string => join(jobsDir(agentDir), "turns");

/** A turn ledger's file: the machine id as lowercase hex, then the placement key's SHA-256 (a key is bounded, its file name is not). */
function turnFileName(machineId: string, idempotencyKey: string): string {
	return `${Buffer.from(machineId, "utf8").toString("hex")}.${sha256Hex(idempotencyKey)}.json`;
}

/** The placement key as a record stores it: a bounded idempotency key and, when present, its plan step. Invalid keys are dropped. */
function placementOf(value: unknown): PlacementKey | undefined {
	if (!isPlainRecord(value)) return undefined;
	const { idempotencyKey, plan } = value;
	if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0 || idempotencyKey.length > 512)
		return undefined;
	if (plan === undefined) return { idempotencyKey };
	if (
		!isPlainRecord(plan) ||
		typeof plan.planId !== "string" ||
		typeof plan.nodeId !== "string" ||
		!isPositiveSafeInteger(plan.version)
	)
		return undefined;
	return { idempotencyKey, plan: { planId: plan.planId, nodeId: plan.nodeId, version: plan.version } };
}

function pickOne<T extends string>(values: readonly T[], value: unknown): T | undefined {
	return values.find((entry) => entry === value);
}

function parseStoredJob(value: Record<string, unknown>): StoredJob | undefined {
	const { jobId, offerDigest, deadlineAt } = value;
	if (typeof jobId !== "string" || typeof offerDigest !== "string" || !isNonNegativeSafeInteger(deadlineAt))
		return undefined;
	const offer = parseJobOffer(value.offer);
	if (!offer) return undefined;
	const cancel = pickOne(JOB_CANCEL_REASONS, value.cancel);
	return { v: value.v as 1 | 2, jobId, offer, offerDigest, deadlineAt, ...(cancel ? { cancel } : {}) };
}

function parsePlacerRecord(value: Record<string, unknown>, job: StoredJob): PlacerJobRecord | undefined {
	const state = pickOne(["pending", "accepted", "refused", "terminal", "ended"] as const, value.state);
	const { executorId, executorName, ownerSession, laneId, createdAt, lastSeq } = value;
	if (
		!state ||
		typeof executorId !== "string" ||
		typeof executorName !== "string" ||
		typeof ownerSession !== "string" ||
		typeof laneId !== "string" ||
		!isNonNegativeSafeInteger(createdAt) ||
		!isNonNegativeSafeInteger(lastSeq)
	)
		return undefined;
	const progress = parseJobProgress(value.progress, job.jobId);
	const parsedOutcome = parseJobOutcome(value.outcome);
	const outcome = parsedOutcome ? bindJobOutcomeToOffer(parsedOutcome, job.offer) : undefined;
	if (
		value.pendingInvoice !== undefined ||
		value.invoiceSource !== undefined ||
		value.invoiceRetainSince !== undefined
	)
		return undefined;
	const finalInvoice = value.finalInvoice === undefined ? undefined : parseJobInvoiceUsage(value.finalInvoice);
	if (
		(value.awaitingInvoice !== undefined && value.awaitingInvoice !== true) ||
		(value.awaitingInvoice === true &&
			(finalInvoice ||
				!outcome ||
				outcome.usage !== undefined ||
				(state !== "terminal" && state !== "ended") ||
				value.outcomeDigest !== digestOutcome(outcome))) ||
		(value.finalInvoice !== undefined && !finalInvoice) ||
		(value.invoiceAppliedAt !== undefined && (!finalInvoice || !isNonNegativeSafeInteger(value.invoiceAppliedAt))) ||
		(finalInvoice &&
			(!outcome ||
				outcome.usage !== undefined ||
				(state !== "terminal" && state !== "ended") ||
				value.outcomeDigest !== digestOutcome(outcome))) ||
		(job.v === 1 &&
			(value.awaitingInvoice !== undefined ||
				value.finalInvoice !== undefined ||
				value.invoiceAppliedAt !== undefined))
	)
		return undefined;
	const refusal = pickOne(JOB_REFUSALS, value.refusal);
	const ending = pickOne(PLACER_ENDINGS, value.ending);
	const placement = placementOf(value.placement);
	return {
		...job,
		executorId,
		executorName,
		ownerSession,
		...(isSha256Hex(value.routineScope) ? { routineScope: value.routineScope } : {}),
		laneId,
		state,
		createdAt,
		...(refusal ? { refusal } : {}),
		...(progress ? { progress } : {}),
		lastSeq,
		...(outcome ? { outcome, outcomeDigest: digestOutcome(outcome) } : {}),
		...(value.conflict === true ? { conflict: true as const } : {}),
		...(ending ? { ending } : {}),
		...(value.cancelSent === true ? { cancelSent: true as const } : {}),
		...(isNonNegativeSafeInteger(value.appliedAt) ? { appliedAt: value.appliedAt } : {}),
		...(typeof value.attemptId === "string" && value.attemptId.length > 0 ? { attemptId: value.attemptId } : {}),
		...(placement ? { placement } : {}),
		...(value.awaitingInvoice === true ? { awaitingInvoice: true as const } : {}),
		...(finalInvoice ? { finalInvoice } : {}),
		...(isNonNegativeSafeInteger(value.invoiceAppliedAt) ? { invoiceAppliedAt: value.invoiceAppliedAt } : {}),
	};
}

function parseExecutorRecord(value: Record<string, unknown>, job: StoredJob): ExecutorJobRecord | undefined {
	const state = pickOne(["admitted", "running", "terminal"] as const, value.state);
	const { placerId, placerName, admittedAt, seq, ackedSeq, outbox: entries = [] } = value;
	if (
		!state ||
		typeof placerId !== "string" ||
		typeof placerName !== "string" ||
		!isNonNegativeSafeInteger(admittedAt) ||
		!isNonNegativeSafeInteger(seq) ||
		!isNonNegativeSafeInteger(ackedSeq) ||
		!Array.isArray(entries)
	)
		return undefined;
	if (value.awaitingInvoice !== undefined || value.finalInvoice !== undefined || value.invoiceAppliedAt !== undefined)
		return undefined;
	const invoiceSource = value.invoiceSource === undefined ? undefined : parseInvoiceSource(value.invoiceSource);
	const pendingInvoice = value.pendingInvoice === undefined ? undefined : parsePendingInvoice(value.pendingInvoice);
	if (
		(value.invoiceSource !== undefined && !invoiceSource) ||
		(value.pendingInvoice !== undefined && !pendingInvoice) ||
		(pendingInvoice && invoiceSource && !sameInvoiceSource(pendingInvoice, invoiceSource)) ||
		(value.invoiceRetainSince !== undefined && !isNonNegativeSafeInteger(value.invoiceRetainSince)) ||
		(pendingInvoice && value.invoiceRetainSince !== undefined) ||
		((pendingInvoice || value.invoiceRetainSince !== undefined) && state !== "terminal") ||
		(job.v === 1 &&
			(value.invoiceSource !== undefined ||
				value.pendingInvoice !== undefined ||
				value.invoiceRetainSince !== undefined))
	)
		return undefined;
	const outbox: OutboxEntry[] = [];
	let invoiceCount = 0;
	for (const entry of entries) {
		if (!isPlainRecord(entry) || !isNonNegativeSafeInteger(entry.seq)) return undefined;
		const frame = parseJobFrame(entry.frame);
		if (frame?.t !== "job.progress" && frame?.t !== "job.outcome" && frame?.t !== "job.invoice") return undefined;
		if (frame.t === "job.invoice") {
			if (job.v !== 2 || pendingInvoice || value.invoiceRetainSince === undefined || ++invoiceCount > 1)
				return undefined;
		}
		if (
			frame.t === "job.outcome" &&
			pendingInvoice &&
			(frame.outcome.usage !== undefined ||
				digestOutcome(bindJobOutcomeToOffer(frame.outcome, job.offer)) !== pendingInvoice.outcomeDigest)
		)
			return undefined;
		outbox.push({
			seq: entry.seq,
			frame:
				frame.t === "job.outcome" ? { ...frame, outcome: bindJobOutcomeToOffer(frame.outcome, job.offer) } : frame,
		});
	}
	if (job.v === 2 && !validInvoiceOutbox(job.jobId, seq, ackedSeq, outbox)) return undefined;
	return {
		...job,
		placerId,
		placerName,
		state,
		admittedAt,
		...(typeof value.checkout === "string" ? { checkout: value.checkout } : {}),
		...(isProcessOwnerRecord(value.runner) ? { runner: value.runner } : {}),
		...(typeof value.workspace === "string" ? { workspace: value.workspace } : {}),
		...(typeof value.laneId === "string" ? { laneId: value.laneId } : {}),
		seq,
		outbox,
		ackedSeq,
		...(invoiceSource ? { invoiceSource } : {}),
		...(pendingInvoice ? { pendingInvoice } : {}),
		...(isNonNegativeSafeInteger(value.invoiceRetainSince) ? { invoiceRetainSince: value.invoiceRetainSince } : {}),
	};
}

/**
 * What a record file holds, read now. `absent` only when no file exists. `unreadable` when a file exists that this build does not
 * parse as its record (damaged, or another build's format): an unreadable record is never taken for an absent one.
 */
export type RecordRead<T> =
	| { readonly kind: "absent" }
	| { readonly kind: "unreadable" }
	| { readonly kind: "valid"; readonly record: T };

/** What a record name holds after a create: a readable record (written now, or the one already there), or an unreadable file. */
export type RecordCreate<T> = { readonly kind: "valid"; readonly record: T } | { readonly kind: "unreadable" };

/**
 * A record file this build cannot read. `machineId` and `jobId` are the ones its file name holds; both are undefined for a file
 * whose name holds neither, which still counts for room but names no machine.
 */
export interface UnreadableRecord {
	readonly machineId: string | undefined;
	readonly jobId: string | undefined;
	/** The record file, for the warning that names it. */
	readonly path: string;
	/** The file's last write, epoch milliseconds: the bound of whether the record may still name a live job. */
	readonly mtimeMs: number;
}

/**
 * A cancel marker a directory holds: the record it names (machine and job) and the reason it was cancelled with. It is present
 * whether or not the record it names reads; a reader decides what the marker does from the record's state.
 */
export interface CancelMark {
	readonly machineId: string;
	readonly jobId: string;
	readonly reason: JobCancelReason;
}

/** One directory read in full: its readable records by logical name, every file it cannot read, and its cancel markers. */
export interface RecordScan<T> {
	readonly valid: ReadonlyMap<string, T>;
	readonly unreadable: readonly UnreadableRecord[];
	readonly marks: readonly CancelMark[];
}

/** The placed records of one synchronous pass (`JobStore.placedScan`). */
export type PlacedPass = RecordScan<PlacerJobRecord>;

/** Record files this build cannot read, already reported by path: each is reported once, until its file reads again. */
const reportedUnreadable = new Set<string>();

/**
 * The grace past an unreadable record's bound before it stops holding room: a writer may still be finishing the file, and the
 * placer's own deadline grace is one minute.
 */
const UNREADABLE_GRACE_MS = 10 * 60_000;

/** Only a missing path is absent. Invalid records must still block replay and replacement. */
function readRecord<T>(
	path: string,
	decode: (value: Record<string, unknown>) => T | undefined,
	versions: readonly number[] = [1],
): RecordRead<T> {
	let text = "";
	try {
		retryTransientWin32Sync(() => {
			text = readFileSync(path, "utf8");
		});
	} catch (error) {
		return isMissingPathError(error) ? { kind: "absent" } : { kind: "unreadable" };
	}
	try {
		const value: unknown = JSON.parse(text);
		const record =
			isPlainRecord(value) && typeof value.v === "number" && versions.includes(value.v) ? decode(value) : undefined;
		return record === undefined ? { kind: "unreadable" } : { kind: "valid", record };
	} catch {
		return { kind: "unreadable" };
	}
}

/** The last write of a file, epoch milliseconds; 0 when the file is gone (it then holds no room). */
function mtimeOf(path: string): number {
	return statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
}

function reportUnreadable(
	path: string,
	side: "placer" | "executor",
	record: Pick<UnreadableRecord, "machineId" | "jobId">,
): void {
	if (reportedUnreadable.has(path)) return;
	reportedUnreadable.add(path);
	harnessLog.warn("link", "a job record cannot be read by this build; it is left as it is", {
		side,
		peer: record.machineId ?? "unknown",
		jobId: record.jobId ?? "unknown",
		file: basename(path),
	});
}

/**
 * The unreadable records that still hold a machine's room at `now`. One past its bound is left in place: it names no job that can still
 * be live, so it holds no room, and it is named once in a warning. `holdMs` is the link's offline hold, which the bound includes.
 */
export function unreadableHoldingRoom(
	entries: readonly UnreadableRecord[],
	now: number,
	holdMs: number,
	side: "placer" | "executor",
): UnreadableRecord[] {
	const bound = MAX_JOB_DEADLINE_MS + holdMs + UNREADABLE_GRACE_MS;
	return entries.filter((entry) => {
		if (now - entry.mtimeMs <= bound) return true;
		const key = `stale:${entry.path}`;
		if (!reportedUnreadable.has(key)) {
			reportedUnreadable.add(key);
			harnessLog.warn(
				"link",
				"a job record this build cannot read is older than any job it can name; it no longer holds a machine's room and is left in place",
				{ side, file: basename(entry.path) },
			);
		}
		return false;
	});
}

/** The reason of a stop whose marker is damaged: the stop is kept, and its reason is not known. */
const MARKER_UNREADABLE: JobCancelReason = "marker_unreadable";

/** A damaged cancel marker is still a stop: its reason is `marker_unreadable`. Reported once, until it reads again. */
function reportUnreadableMark(path: string, side: "placer" | "executor"): void {
	if (reportedUnreadable.has(path)) return;
	reportedUnreadable.add(path);
	harnessLog.warn("link", "a job cancel marker cannot be read by this build; its stop is kept as marker_unreadable", {
		side,
		file: basename(path),
	});
}

type RecordParser<T> = (value: Record<string, unknown>, job: StoredJob) => T | undefined;

/** One directory of JSON records, each changed only under its own file lock, keyed by logical name (`<machineId>.<jobId>`). */
class RecordDir<T extends PlacerJobRecord | ExecutorJobRecord> {
	readonly dir: string;
	private readonly side: "placer" | "executor";
	private readonly parse: RecordParser<T>;

	constructor(dir: string, side: "placer" | "executor", parse: RecordParser<T>) {
		this.dir = dir;
		this.side = side;
		this.parse = parse;
	}

	private path(name: string): string {
		return join(this.dir, recordFileName(name));
	}

	/** One identity for the file, record, offer and replayable frames on both read and write. */
	private matches(name: string, record: T): boolean {
		const peer = "placerId" in record ? record.placerId : record.executorId;
		if (record.jobId !== record.offer.jobId || name !== remoteRecordName(peer, record.jobId)) return false;
		return (
			!("outbox" in record) ||
			record.outbox.every(({ seq, frame }) => frame.jobId === record.jobId && frame.seq === seq)
		);
	}

	private write(name: string, record: T): void {
		if (!this.matches(name, record)) throw new Error("Job record identity changed.");
		writeFileAtomicSync(this.path(name), `${JSON.stringify(record)}\n`, { mode: 0o600 });
	}

	private markPath(name: string): string {
		return join(this.dir, recordFileName(name, CANCEL_EXTENSION));
	}

	/** What the record named `name` holds now. A file this build cannot read is reported once, until it reads again. */
	inspect(name: string): RecordRead<T> {
		const path = this.path(name);
		const state = readRecord(
			path,
			(value) => {
				const job = parseStoredJob(value);
				const record = job && this.parse(value, job);
				return record && this.matches(name, record) ? record : undefined;
			},
			[1, 2],
		);
		if (state.kind !== "unreadable") {
			reportedUnreadable.delete(path);
			return state;
		}
		const parts = splitRecordName(name);
		reportUnreadable(path, this.side, { machineId: parts?.machineId, jobId: parts?.jobId });
		return state;
	}

	/** The record named `name` when it is readable; `undefined` for an absent one and for an unreadable one. */
	read(name: string): T | undefined {
		const state = this.inspect(name);
		return state.kind === "valid" ? state.record : undefined;
	}

	/**
	 * What the cancel marker beside the record named `name` holds. A marker that exists but holds no reason this build reads (damaged, or
	 * another build's) is still a stop: it is `damaged`, and its reason is `marker_unreadable`. Undefined when there is no marker. A damaged
	 * marker is reported once, until it reads again.
	 */
	private readMark(name: string): { readonly reason: JobCancelReason; readonly damaged: boolean } | undefined {
		const path = this.markPath(name);
		let reason: JobCancelReason | undefined;
		try {
			reason = pickOne(JOB_CANCEL_REASONS, readFileSync(path, "utf8").trim());
		} catch (error) {
			if (isMissingPathError(error)) return undefined;
		}
		if (reason === undefined) {
			reportUnreadableMark(path, this.side);
			return { reason: MARKER_UNREADABLE, damaged: true };
		}
		reportedUnreadable.delete(path);
		return { reason, damaged: false };
	}

	/** The reason of the cancel marker beside the record named `name`, or undefined when there is none. A damaged marker's stop is `marker_unreadable`. */
	cancelMarkOf(name: string): JobCancelReason | undefined {
		return this.readMark(name)?.reason;
	}

	/** Keeps a stop for the record named `name` beside it, under the record's lock. The first readable stop kept is the one kept; a damaged marker is replaced. */
	private writeCancelMark(name: string, reason: JobCancelReason): void {
		const current = this.readMark(name);
		if (current !== undefined && !current.damaged) return;
		writeFileAtomicSync(this.markPath(name), `${reason}\n`, { mode: 0o600 });
	}

	/** Keeps a stop for a record this build cannot read, beside it. The record file itself is never written. */
	markCancel(name: string, reason: JobCancelReason): void {
		withFileLockSync(this.path(name), () => this.writeCancelMark(name, reason));
	}

	/** Removes the cancel marker beside the record named `name`, if any. */
	clearCancelMark(name: string): void {
		const path = this.markPath(name);
		rmSync(path, { force: true });
		reportedUnreadable.delete(path);
	}

	/**
	 * Applies `change` to the record under its lock, as `update` does, with one difference: a record this build cannot read is not
	 * changed, and a cancel marker with `reason` is kept beside it instead, so a stop is never lost to an unreadable record. A readable
	 * record that is applied (or already ended) takes its marker away, since the stop now lives in the record.
	 */
	cancel(
		name: string,
		reason: JobCancelReason,
		change: (current: T) => T | undefined,
	): "changed" | "marked" | "unchanged" {
		const path = this.path(name);
		return withFileLockSync(path, (): "changed" | "marked" | "unchanged" => {
			const state = this.inspect(name);
			if (state.kind === "unreadable") {
				this.writeCancelMark(name, reason);
				return "marked";
			}
			if (state.kind === "absent") return "unchanged";
			const next = change(state.record);
			// The stop is in the record before its marker goes: a crash or a failed write between the two keeps the marker, which the
			// next scan applies again (the change then finds the stop already held and writes nothing).
			if (next !== undefined) this.write(name, next);
			this.clearCancelMark(name);
			return next === undefined ? "unchanged" : "changed";
		});
	}

	/**
	 * The directory read in full, one file each. A file whose name holds no machine id and job id is unreadable and names no machine:
	 * it still counts (`unreadable`), and is reported. Cancel markers are read as they are, and every readable one is returned.
	 */
	scan(): RecordScan<T> {
		const valid = new Map<string, T>();
		const unreadable: UnreadableRecord[] = [];
		const marks: CancelMark[] = [];
		if (!existsSync(this.dir)) return { valid, unreadable, marks };
		for (const file of readdirSync(this.dir)) {
			const parsed = parseNamedFile(file);
			if (parsed === undefined) {
				if (!file.endsWith(`.${RECORD_EXTENSION}`)) continue;
				const path = join(this.dir, file);
				const entry = { machineId: undefined, jobId: undefined, path, mtimeMs: mtimeOf(path) };
				reportUnreadable(path, this.side, entry);
				unreadable.push(entry);
				continue;
			}
			if (parsed.extension === CANCEL_EXTENSION) {
				const reason = this.cancelMarkOf(parsed.name);
				if (reason !== undefined) marks.push({ machineId: parsed.machineId, jobId: parsed.jobId, reason });
				continue;
			}
			const state = this.inspect(parsed.name);
			if (state.kind === "valid") valid.set(parsed.name, state.record);
			else if (state.kind === "unreadable") {
				const path = this.path(parsed.name);
				unreadable.push({ machineId: parsed.machineId, jobId: parsed.jobId, path, mtimeMs: mtimeOf(path) });
			}
		}
		return { valid, unreadable, marks };
	}

	list(): T[] {
		return [...this.scan().valid.values()];
	}

	/** Applies `change` to the current record under its lock; `undefined` from `change` writes nothing. */
	update(name: string, change: (current: T) => T | undefined): T | undefined {
		const path = this.path(name);
		return withFileLockSync(path, () => {
			const current = this.read(name);
			if (!current) return undefined;
			const next = change(current);
			if (next === undefined) return current;
			this.write(name, next);
			return next;
		});
	}

	/**
	 * Writes `record` under `name` unless the name holds a file, under the record's lock. Returns the record now held under the name: the
	 * record written, or the record already there. A file this build cannot read is never overwritten. A cancel marker beside an absent
	 * record belongs to a record that is gone, so it is removed before the new record is written.
	 */
	create(name: string, record: T): RecordCreate<T> {
		const path = this.path(name);
		return withFileLockSync(path, (): RecordCreate<T> => {
			const current = this.inspect(name);
			if (current.kind !== "absent") return current;
			this.clearCancelMark(name);
			this.write(name, record);
			return { kind: "valid", record };
		});
	}

	/** A concurrent update or readmission invalidates the retention scan's decision. */
	remove(name: string, expected: T): boolean {
		const path = this.path(name);
		return withFileLockSync(path, () => {
			if (!isDeepStrictEqual(this.read(name), expected)) return false;
			rmSync(path, { force: true });
			this.clearCancelMark(name);
			return true;
		});
	}
}

/** Filename shared by incoming and outgoing job stores, keyed by the counterpart machine and job. */
export const remoteRecordName = (machineId: string, jobId: string): string => `${machineId}.${jobId}`;

/**
 * The placed records of each placed-job directory's current synchronous pass. Keyed by directory, not by store, so a write through
 * any store over the directory drops it for all of them.
 */
const placedPasses = new Map<string, PlacedPass>();
const unappliedTerminalOwners = new WeakMap<PlacedPass, ReadonlySet<string>>();

/** Both stores of one agent directory. */
export class JobStore {
	readonly agentDir: string;
	readonly out: RecordDir<PlacerJobRecord>;
	readonly in: RecordDir<ExecutorJobRecord>;

	constructor(agentDir: string) {
		this.agentDir = agentDir;
		this.out = new RecordDir(outDir(agentDir), "placer", parsePlacerRecord);
		this.in = new RecordDir(inDir(agentDir), "executor", parseExecutorRecord);
	}

	/**
	 * The placed records of this directory as one synchronous pass reads them: the directory is read once per pass, not once per
	 * call. A fleet pass reads every machine's room in turn; the pass ends with the microtask queue, since other processes write too.
	 */
	placedScan(): PlacedPass {
		const dir = this.out.dir;
		const cached = placedPasses.get(dir);
		if (cached) return cached;
		const pass = this.out.scan();
		placedPasses.set(dir, pass);
		queueMicrotask(() => {
			if (placedPasses.get(dir) === pass) placedPasses.delete(dir);
		});
		return pass;
	}

	/** Sessions that must reopen to apply a placed job's terminal. All bots in a sweep share one scan. */
	hasUnappliedTerminal(sessionId: string): boolean {
		const pass = this.placedScan();
		let owners = unappliedTerminalOwners.get(pass);
		if (!owners) {
			const pending = new Set<string>();
			for (const job of pass.valid.values()) {
				if (
					(job.appliedAt === undefined && placedJobTerminal(job)) ||
					(job.finalInvoice !== undefined && job.invoiceAppliedAt === undefined)
				)
					pending.add(job.ownerSession);
			}
			owners = pending;
			unappliedTerminalOwners.set(pass, owners);
		}
		return owners.has(sessionId);
	}

	/** Drops the directory's pass after a write to `out`: every store over the directory reads it again. */
	private dropPlacedPass(): void {
		placedPasses.delete(this.out.dir);
	}

	/**
	 * Placed jobs on `machineId` that are not sent yet: they will take that machine's room. A pending record past its deadline is ended by
	 * whichever session reads it (`RemoteJobClient.reconcile`), so it takes no room. An unreadable record may be one of them, so it counts
	 * for its machine while it may still be live (`unreadableHoldingRoom`); one whose name holds no machine counts for every machine, so no
	 * room is offered twice.
	 */
	pendingPlacedCount(machineId: string, now: number, holdMs: number): number {
		const pass = this.placedScan();
		let pending = 0;
		for (const record of pass.valid.values())
			if (record.state === "pending" && record.executorId === machineId && record.deadlineAt > now) pending += 1;
		for (const entry of unreadableHoldingRoom(pass.unreadable, now, holdMs, "placer"))
			if (entry.machineId === undefined || entry.machineId === machineId) pending += 1;
		return pending;
	}

	/**
	 * The turn ledger of a placement key on `machineId`: the highest turn ever raised for it. `absent` when no turn was raised yet; `unreadable`
	 * when the ledger file cannot be read, so no turn can be told spent or fresh and nothing is placed under the key.
	 */
	readPlacementTurn(machineId: string, idempotencyKey: string): RecordRead<number> {
		return readRecord(this.turnPath(machineId, idempotencyKey), (value) =>
			isPositiveSafeInteger(value.turn) ? value.turn : undefined,
		);
	}

	/**
	 * Raises the turn ledger of a placement key to `turn`, under the ledger's lock; a lower or equal turn changes nothing. Returns false, and
	 * writes nothing, when the ledger cannot be read (it is never overwritten). Called before the turn's lane is dispatched, so a turn is
	 * on record before anything of it exists.
	 */
	raisePlacementTurn(machineId: string, idempotencyKey: string, turn: number): boolean {
		if (!isPositiveSafeInteger(turn)) return false;
		const path = this.turnPath(machineId, idempotencyKey);
		return withFileLockSync(path, () => {
			const current = this.readPlacementTurn(machineId, idempotencyKey);
			if (current.kind === "unreadable") return false;
			if (current.kind === "valid" && current.record >= turn) return true;
			writeFileAtomicSync(path, `${JSON.stringify({ v: 1, turn })}\n`, { mode: 0o600 });
			return true;
		});
	}

	private turnPath(machineId: string, idempotencyKey: string): string {
		return join(turnsDir(this.agentDir), turnFileName(machineId, idempotencyKey));
	}

	/** What the placer's record of the job `jobId` placed on `machineId` holds now. */
	placedState(machineId: string, jobId: string): RecordRead<PlacerJobRecord> {
		return this.out.inspect(remoteRecordName(machineId, jobId));
	}

	/**
	 * The machine a placed job `jobId` was placed on, from the record that names it, readable or not; undefined when no record of
	 * this directory names it.
	 */
	placedMachineOf(jobId: string): string | undefined {
		const pass = this.placedScan();
		for (const record of pass.valid.values()) if (record.jobId === jobId) return record.executorId;
		return pass.unreadable.find((entry) => entry.jobId === jobId)?.machineId;
	}

	/**
	 * Creates the placer's record unless the job id already holds a file. Returns what the id holds afterwards: the record written,
	 * the record already there, or `unreadable` (a file this build cannot read is never overwritten).
	 */
	createPlaced(record: PlacerJobRecord): RecordCreate<PlacerJobRecord> {
		this.dropPlacedPass();
		const name = remoteRecordName(record.executorId, record.jobId);
		const create = () => this.out.create(name, record);
		return record.routineScope
			? createRoutineJob(jobsDir(this.agentDir), record.routineScope, name, create)
			: create();
	}

	updatePlaced(
		machineId: string,
		jobId: string,
		change: (current: PlacerJobRecord) => PlacerJobRecord | undefined,
	): PlacerJobRecord | undefined {
		this.dropPlacedPass();
		return this.out.update(remoteRecordName(machineId, jobId), (current) => {
			const next = change(current);
			if (!next) return undefined;
			if (
				current.awaitingInvoice &&
				(!isDeepStrictEqual(current.outcome, next.outcome) ||
					current.outcomeDigest !== next.outcomeDigest ||
					(!next.awaitingInvoice && !next.finalInvoice))
			)
				throw new Error("An outstanding invoice obligation cannot be changed or cleared.");
			if (current.finalInvoice && !isDeepStrictEqual(current.finalInvoice, next.finalInvoice))
				throw new Error("A final invoice cannot be replaced.");
			const versioned =
				next.awaitingInvoice || next.finalInvoice || next.invoiceAppliedAt !== undefined
					? { ...next, v: 2 as const }
					: next;
			if (!parsePlacerRecord(versioned as unknown as Record<string, unknown>, versioned))
				throw new Error("Invalid placed job invoice state.");
			return versioned;
		});
	}

	/** Keeps a stop for a placed record this build cannot read (`cancel` in the placer's `out/`). */
	markPlacedCancel(machineId: string, jobId: string, reason: JobCancelReason): void {
		this.dropPlacedPass();
		this.out.markCancel(remoteRecordName(machineId, jobId), reason);
	}

	/** Removes the cancel marker of a placed record, once the stop it carried is applied to the record. */
	clearPlacedCancelMark(machineId: string, jobId: string): void {
		this.dropPlacedPass();
		this.out.clearCancelMark(remoteRecordName(machineId, jobId));
	}

	/** The cancel markers beside the placed records of this directory, in the current pass. */
	placedCancelMarks(): readonly CancelMark[] {
		return this.placedScan().marks;
	}

	/**
	 * Stops an admitted job of `placerId`: a readable record takes the cancel (unless it is finished or already cancelled); a record this
	 * build cannot read takes a cancel marker instead (`RecordDir.cancel`).
	 */
	cancelExecuted(placerId: string, jobId: string, reason: JobCancelReason): "changed" | "marked" | "unchanged" {
		return this.in.cancel(remoteRecordName(placerId, jobId), reason, (current) =>
			current.state === "terminal" || current.cancel ? undefined : { ...current, cancel: reason },
		);
	}

	/** Stops every job `placerId` placed here: the readable records and the unreadable ones the store's files name for it. */
	cancelExecutedFrom(placerId: string, reason: JobCancelReason): void {
		const pass = this.in.scan();
		for (const record of pass.valid.values())
			if (record.placerId === placerId) this.cancelExecuted(placerId, record.jobId, reason);
		for (const entry of pass.unreadable)
			if (entry.machineId === placerId && entry.jobId !== undefined)
				this.cancelExecuted(placerId, entry.jobId, reason);
	}

	/**
	 * Admits a peer's offer at most once. A record for the placer and job id with the same digest is a replay (the
	 * placer resent it after a lost link); another digest under the same ids is a conflict and changes nothing. A record
	 * this build cannot read is never overwritten, and is `unreadable`: it is neither a replay nor a conflict this build can judge.
	 */
	admit(
		created: ExecutorJobRecord,
	):
		| { readonly kind: "admitted" | "replay"; readonly record: ExecutorJobRecord }
		| { readonly kind: "conflict" }
		| { readonly kind: "unreadable" } {
		const state = this.in.create(remoteRecordName(created.placerId, created.jobId), created);
		if (state.kind === "unreadable") return { kind: "unreadable" };
		if (state.record === created) return { kind: "admitted", record: created };
		return state.record.offerDigest === created.offerDigest
			? { kind: "replay", record: state.record }
			: { kind: "conflict" };
	}

	updateExecuted(
		placerId: string,
		jobId: string,
		change: (current: ExecutorJobRecord) => ExecutorJobRecord | undefined,
	): ExecutorJobRecord | undefined {
		return this.in.update(remoteRecordName(placerId, jobId), (current) => {
			const next = change(current);
			if (!next) return undefined;
			if (!validInvoiceTransition(current, next))
				throw new Error("An invoice transition cannot be replaced or rolled back.");
			if (next.v === 2 && !parseExecutorRecord(next as unknown as Record<string, unknown>, next))
				throw new Error("Invalid executor job invoice state.");
			return next;
		});
	}

	/** Appends one outbox frame with the next number; the outbox never holds more than its bound (oldest progress first). */
	appendOutbox(
		placerId: string,
		jobId: string,
		frame: (seq: number) => OutboxEntry["frame"],
		state?: ExecutorJobState,
		pending?: { readonly sessionId: string; readonly attemptId: string; readonly since: number },
	): ExecutorJobRecord | undefined {
		return this.updateExecuted(placerId, jobId, (current) => {
			if (current.state === "terminal") return undefined;
			const seq = current.seq + 1;
			const next = frame(seq);
			if (next.t === "job.invoice") throw new Error("Invoices require a pending invoice.");
			if (pending && (next.t !== "job.outcome" || state !== "terminal" || next.outcome.usage !== undefined))
				throw new Error("A pending invoice requires a terminal outcome without usage.");
			const pendingInvoice =
				pending && next.t === "job.outcome"
					? parsePendingInvoice({
							...pending,
							outcomeDigest: digestOutcome(bindJobOutcomeToOffer(next.outcome, current.offer)),
						})
					: undefined;
			if (
				pending &&
				(!pendingInvoice || (current.invoiceSource && !sameInvoiceSource(current.invoiceSource, pending)))
			)
				throw new Error("Invalid pending invoice.");
			let outbox = [
				...current.outbox,
				{
					seq,
					frame:
						next.t === "job.outcome"
							? { ...next, outcome: bindJobOutcomeToOffer(next.outcome, current.offer) }
							: next,
				},
			];
			while (outbox.length > MAX_OUTBOX) {
				const progress = outbox.findIndex((entry) => entry.frame.t === "job.progress");
				if (progress < 0) break;
				outbox = outbox.filter((_, index) => index !== progress);
			}
			return {
				...current,
				seq,
				outbox,
				...(state ? { state } : {}),
				...(pendingInvoice ? { v: 2 as const, pendingInvoice } : {}),
			};
		});
	}

	/** Replaces a matching pending invoice with one sequenced outbox frame under the job lock. */
	appendFinalInvoice(
		placerId: string,
		jobId: string,
		pendingInvoice: PendingJobInvoice,
		usage: JobInvoiceUsage,
		resolvedAt: number,
	): ExecutorJobRecord | undefined {
		const valid = parseJobInvoiceUsage(usage);
		if (!valid || !isNonNegativeSafeInteger(resolvedAt)) throw new Error("Invalid final invoice.");
		return this.in.update(remoteRecordName(placerId, jobId), (current) => {
			if (!current.pendingInvoice || !isDeepStrictEqual(current.pendingInvoice, pendingInvoice)) return undefined;
			const seq = current.seq + 1;
			const frame = {
				t: "job.invoice" as const,
				jobId,
				seq,
				outcomeDigest: pendingInvoice.outcomeDigest,
				usage: valid,
			};
			const { pendingInvoice: _pending, ...rest } = current;
			const next: ExecutorJobRecord = {
				...rest,
				v: 2,
				seq,
				invoiceRetainSince: resolvedAt,
				outbox: [...current.outbox, { seq, frame }],
			};
			if (
				!validInvoiceTransition(current, next, true) ||
				!parseExecutorRecord(next as unknown as Record<string, unknown>, next)
			)
				throw new Error("Invalid final invoice transition.");
			return next;
		});
	}

	/**
	 * Removes resolved records after retention. An outstanding invoice keeps both sides' evidence until it is resolved;
	 * an applied invoice starts a fresh retention window, as does an executor invoice appended to its outbox.
	 */
	prune(now: number, acknowledge: (references: readonly string[]) => void): void {
		this.dropPlacedPass();
		for (const [name, record] of this.out.scan().valid) {
			if (
				record.appliedAt === undefined ||
				record.awaitingInvoice ||
				(record.finalInvoice && record.invoiceAppliedAt === undefined) ||
				now - Math.max(record.appliedAt, record.invoiceAppliedAt ?? 0) <= FINISHED_RETENTION_MS
			)
				continue;
			const remove = () => this.out.remove(name, record);
			if (record.routineScope) pruneRoutineJob(jobsDir(this.agentDir), record.routineScope, name, remove);
			else remove();
		}
		// A second scan or clock read could remove a terminal that was never queued for acknowledgement.
		const expired = this.in
			.list()
			.filter(
				(record) =>
					record.state === "terminal" &&
					!record.pendingInvoice &&
					record.outbox.length === 0 &&
					now - (record.invoiceRetainSince ?? record.admittedAt) > FINISHED_RETENTION_MS,
			);
		acknowledge(expired.map((record) => placedJobReference(record.placerId, record.jobId)));
		for (const record of expired) this.in.remove(remoteRecordName(record.placerId, record.jobId), record);
	}
}

/** One journal line: who, which job, what happened; never a label, an instruction or a summary. */
export function journalJob(
	agentDir: string,
	entry: {
		readonly side: "placer" | "executor";
		readonly jobId: string;
		readonly peer: string;
		readonly event: string;
		readonly code?: string;
	},
): void {
	const path = join(jobsDir(agentDir), "journal.jsonl");
	try {
		mkdirSync(jobsDir(agentDir), { recursive: true });
		if (existsSync(path) && statSync(path).size > JOURNAL_MAX_BYTES) renameSync(path, `${path}.1`);
		appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
	} catch (error) {
		harnessLog.warn("link", "a job journal line could not be written", {
			reason: error instanceof Error ? error.name : "unknown",
		});
	}
}

const runnerPath = (agentDir: string): string => join(jobsDir(agentDir), "runner.json");

/** Publishes the session that runs placed jobs here; a peer's advert reads it while that session is alive. */
export function publishRunner(
	agentDir: string,
	models: readonly ModelFact[],
	room: number,
	supportsLeaderTurns = false,
): void {
	writeFileAtomicSync(
		runnerPath(agentDir),
		`${JSON.stringify({ owner: ownProcessOwner(), models, room, ...(supportsLeaderTurns ? { supportsLeaderTurns: true } : {}), updatedAt: new Date().toISOString() })}\n`,
		{ mode: 0o600 },
	);
}

export function readRunner(agentDir: string): RunnerAdvert | undefined {
	const path = runnerPath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		return liveRunnerAdvert(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return undefined;
	}
}

/**
 * Jobs admitted here from every placer and not finished yet, the unreadable records included: what an advert's room is reduced by.
 * An unreadable record may be a live job, so it counts while it may still be one (`unreadableHoldingRoom`); a room is never advertised
 * over what this machine may still be running.
 */
export function activeExecutorJobs(store: JobStore, now: number, holdMs: number): number {
	const scan = store.in.scan();
	let active = unreadableHoldingRoom(scan.unreadable, now, holdMs, "executor").length;
	for (const record of scan.valid.values()) if (record.state !== "terminal") active += 1;
	return active;
}

/** One executor snapshot supplies both startup cleanup and terminal acknowledgements. */
export function finishedPlacedJobReferences(records: readonly ExecutorJobRecord[]): string[] {
	return records.flatMap((record) =>
		record.state === "terminal" && !record.pendingInvoice ? [placedJobReference(record.placerId, record.jobId)] : [],
	);
}

/**
 * Whether this agent directory's job store records the placed job named by `reference` as ended (its outcome is in the
 * outbox, or delivered). The store is keyed by placer and job id together, so both must match.
 */
export function placedJobFinished(agentDir: string, reference: string): boolean {
	const key = parsePlacedJobReference(reference);
	if (!key) return false;
	const record = new JobStore(agentDir).in.read(remoteRecordName(key.placerId, key.jobId));
	return record?.state === "terminal" && !record.pendingInvoice;
}
