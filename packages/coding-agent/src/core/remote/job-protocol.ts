/**
 * The job frames of the link (`jobs/1`) and the capability advert (`cap/1`): exact schemas, every field bounded, every
 * frame rebuilt field by field so nothing a peer sends travels past this parser unchecked. Both features ride on
 * protocol 1 and only on a sealed link (`negotiateFeatures` drops them otherwise), so a peer on an older build keeps
 * chatting and never sees one of these frames. A job frame names a job by the id its placer minted; every store is keyed
 * by machine id plus job id, never by a name.
 *
 * What a peer writes here is third-party data: a label, an instruction, a progress line or a summary is shown fenced and
 * never steers this machine as the owner's words. Codes are closed sets, so a peer cannot invent a classification.
 */

import type { TurnOriginRecord } from "../../kernel/turn-origin-stamp.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { type UsageReceipt, validUsageReceipt } from "../cost/usage-receipt.ts";
import {
	BLOCKER_CODES,
	type BlockerCode,
	OUTCOME_STATUSES,
	type OutcomeStatus,
} from "../delegation/worker-outcome-contract.ts";
import { type LeaderAction, parseLeaderAction } from "../orchestration/leader-action.ts";
import { redactKnownSecrets } from "../security/secret-text.ts";
import { boundedUtf8Text } from "../util/bounded-line.ts";
import {
	isNonNegativeFinite,
	isNonNegativeSafeInteger,
	isOneOf,
	isPlainRecord,
	isPositiveSafeInteger,
	isSha256Hex,
} from "../util/value-guards.ts";
import { type CapabilityFacts, COMMIT_SHA, parseCapabilityFacts, WIRE_WORD } from "./capabilities.ts";
import { WIRE_ID } from "./protocol.ts";

export const CAP_FEATURE = "cap/1";
export const JOBS_FEATURE = "jobs/1";
export const JOB_INVOICE_FEATURE = "job-invoice/1";

/** A final monetary invoice, including a known zero share. */
export type JobInvoiceUsage = UsageReceipt & { readonly costUsd: number; readonly meteredCostUsd: number };

export function parseJobInvoiceUsage(value: unknown): JobInvoiceUsage | undefined {
	if (!isPlainRecord(value)) return undefined;
	try {
		const usage = validUsageReceipt(value);
		return usage.costUsd !== undefined && usage.meteredCostUsd !== undefined
			? { ...usage, costUsd: usage.costUsd, meteredCostUsd: usage.meteredCostUsd }
			: undefined;
	} catch {
		return undefined;
	}
}

/** The longest job instruction, in UTF-8 bytes (the fleet's dispatch bound). */
export const MAX_JOB_INSTRUCTIONS_BYTES = 16 * 1024;
/** The longest outcome summary, in UTF-8 bytes (the managed lane's terminal bound). */
export const MAX_JOB_SUMMARY_BYTES = 8 * 1024;

/** The channel a placed job's worker turn names: its origin is the runner's own record, never a channel's message. */
const PLACED_JOB_CHANNEL = "link";

/**
 * A placed job's identity: the placing machine's id and the job id together, the key the job store records it under (a
 * placer may choose any job id, so the job id alone names no job).
 */
export function placedJobReference(placerId: string, jobId: string): string {
	return `${placerId}/${jobId}`;
}

/** The placer id and job id a reference names; undefined for a string that is not one. */
export function parsePlacedJobReference(reference: string): { placerId: string; jobId: string } | undefined {
	const [placerId, jobId, extra] = reference.split("/", 3);
	return extra === undefined && isId(placerId) && isId(jobId) ? { placerId, jobId } : undefined;
}

/**
 * The turn origin a placed job's worker is dispatched with: a third party's words (the placing machine's), named by the
 * job's reference. Durable on the attempt's dispatch, so the worker is recognised after a restart with no other record.
 */
export function placedJobTurnOrigin(placerId: string, jobId: string): TurnOriginRecord {
	return {
		v: 1,
		k: "peer-agent",
		channel: PLACED_JOB_CHANNEL,
		verified: true,
		thirdParty: true,
		ref: placedJobReference(placerId, jobId),
	};
}

/** The placed job's reference a turn origin names when it is a placed job's, else undefined. Only the job runner mints it. */
export function placedJobRef(origin: TurnOriginRecord | undefined): string | undefined {
	return origin?.k === "peer-agent" && origin.channel === PLACED_JOB_CHANNEL && origin.thirdParty === true
		? origin.ref
		: undefined;
}

/**
 * A job's summary text within the summary bound. Text the bound cuts gets `note` after the part that fits, so the placer
 * sees that it was cut and where the whole text is kept; the cut is decided by bytes, and the note counts inside the bound.
 */
export function boundedJobSummary(text: string, note: string): string {
	if (Buffer.byteLength(text, "utf8") <= MAX_JOB_SUMMARY_BYTES) return text;
	return boundedUtf8Text(text, MAX_JOB_SUMMARY_BYTES - Buffer.byteLength(note, "utf8")) + note;
}
export const MAX_JOB_LABEL_CHARS = 120;
export const MAX_PROGRESS_LINE_CHARS = 200;
/** A job placed by a machine that was itself running a placed job counts one hop; past this the offer is refused. */
export const MAX_JOB_HOPS = 2;
export const MAX_RESUME_ENTRIES = 256;
export const MIN_JOB_DEADLINE_MS = 60_000;
export const MAX_JOB_DEADLINE_MS = 24 * 60 * 60_000;
/** A linked leadership turn must fit the goal's remaining time, including its last minute. */
export function minimumJobDeadlineMs(kind: JobOffer["kind"]): number {
	return kind === "leader" ? 1 : MIN_JOB_DEADLINE_MS;
}
const MAX_SEQ = 1_000_000;

export const JOB_REFUSALS = [
	"no_room",
	"jobs_disabled",
	"writes_disabled",
	"unknown_repo",
	"base_missing",
	"needs_setup",
	"no_model",
	"peer_budget_out",
	"would_loop",
	"too_deep",
	"envelope_exceeds_ceiling",
	"bad_offer",
	"duplicate_conflict",
	"leader_unsupported",
	/** The executor could not decide or record the offer, and admitted nothing for it: the placer is told at once, not at its deadline. */
	"offer_failed",
] as const;
export type JobRefusal = (typeof JOB_REFUSALS)[number];

/** Only a proven never-started leader turn can settle its reserved dollars without a worker invoice. */
export function neverStartedJobUsage(offer: JobOffer, refusal?: JobRefusal): UsageReceipt | undefined {
	if (offer.kind !== "leader" || refusal === "bad_offer" || refusal === "duplicate_conflict") return undefined;
	return { costUsd: 0, meteredCostUsd: 0 };
}

/**
 * Why a placed job is cancelled. The plan reasons are the fleet's own scope and step ends (`plan-executor.ts`: a plan's close,
 * a join that settled without the job, a step retired by a revision), so the executor records the real reason.
 * `marker_unreadable` is the reason of a stop whose cancel marker is damaged: the stop is kept, its reason is not known.
 */
export const JOB_CANCEL_REASONS = [
	"owner",
	"superseded",
	"deadline",
	"revoked",
	"plan_closed",
	"plan_join_settled",
	"plan_step_superseded",
	"plan_step_removed",
	"plan_step_cancelled",
	"marker_unreadable",
] as const;
export type JobCancelReason = (typeof JOB_CANCEL_REASONS)[number];

export const JOB_PHASES = ["queued", "preparing", "running", "finishing"] as const;
export type JobPhase = (typeof JOB_PHASES)[number];

/** One read-only turn of a goal the placing hub owns, or a helper working inside that goal. */
export interface LeaderTurn {
	readonly objectiveId: string;
	readonly role: "leader" | "helper";
	readonly budgetUsd?: number;
}

export function parseLeaderTurn(value: unknown): LeaderTurn | undefined {
	if (!isPlainRecord(value) || Object.keys(value).some((key) => !["objectiveId", "role", "budgetUsd"].includes(key)))
		return undefined;
	if (
		typeof value.objectiveId !== "string" ||
		value.objectiveId.length === 0 ||
		value.objectiveId.length > 256 ||
		value.objectiveId.trim() !== value.objectiveId ||
		/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value.objectiveId) ||
		!isOneOf(["leader", "helper"] as const, value.role)
	)
		return undefined;
	if (value.budgetUsd !== undefined && (!isNonNegativeFinite(value.budgetUsd) || value.budgetUsd === 0))
		return undefined;
	return {
		objectiveId: value.objectiveId,
		role: value.role,
		...(typeof value.budgetUsd === "number" ? { budgetUsd: value.budgetUsd } : {}),
	};
}

export interface JobOffer {
	readonly jobId: string;
	readonly v: 1;
	/**
	 * `leader` runs one read-only turn under a hub-owned goal. `ask` is a conversation turn with a machine's own session,
	 * sent as a chat message under the job id, so an executor refuses an offer of that kind (`bad_offer`).
	 */
	readonly kind: "task" | "leader" | "ask";
	/** Required for a current leader offer. An older reserved leader offer is refused at admission. */
	readonly leader?: LeaderTurn;
	readonly label: string;
	readonly instructions: string;
	/** What the job may do there. `writes: false` is a read-only job: the worker reads the checkout and answers. */
	readonly envelope: { readonly writes: boolean };
	/** The checkout the job reads, by identity; absent for a job that needs no repository. */
	readonly repo?: { readonly repoKey: string; readonly baseSha?: string };
	/** The provider class the placer prefers; the executor chooses among its own models. */
	readonly model?: { readonly provider?: string; readonly modelClass?: string };
	/** How long the job may run once accepted, a duration (clocks of two machines are never compared). */
	readonly deadlineMs: number;
	/** Machine ids of every placer on the chain, the sender last. */
	readonly hops: readonly string[];
}

export interface JobOutcome {
	readonly status: OutcomeStatus;
	/** The executor's own classification, from the closed taxonomy; absent on a success. */
	readonly blockerCode?: BlockerCode;
	readonly summary: string;
	readonly usage?: UsageReceipt;
	/** A clean leader report may request a bounded action on the hub. The hub rechecks its remaining authority. */
	readonly leaderAction?: LeaderAction;
}

/** Apply the action boundary to wire, stored and worker outcomes without dropping their usage receipt. */
export function bindJobOutcomeToOffer(outcome: JobOutcome, offer: JobOffer): JobOutcome {
	// A helper with no receipt may still receive its one final invoice later. Its budget remains held by the placer;
	// an explicit token-only receipt cannot be replaced, and an action-bearing leader still needs cost evidence now.
	if (
		offer.kind === "leader" &&
		offer.leader?.budgetUsd !== undefined &&
		(offer.leader.role !== "helper" || outcome.usage !== undefined) &&
		outcome.status === "succeeded" &&
		outcome.usage?.meteredCostUsd === undefined &&
		outcome.usage?.costUsd === undefined
	)
		return {
			status: "blocked",
			blockerCode: "model_unavailable",
			summary: "The bounded linked turn reported no usable cost evidence. Its spending cannot be verified.",
			...(outcome.usage ? { usage: outcome.usage } : {}),
		};
	if (outcome.leaderAction === undefined) return outcome;
	const action = parseLeaderAction(outcome.leaderAction);
	if (
		action &&
		outcome.status === "succeeded" &&
		!outcome.blockerCode &&
		offer.kind === "leader" &&
		offer.leader?.role === "leader" &&
		redactKnownSecrets(JSON.stringify(action)) === JSON.stringify(action)
	)
		return { ...outcome, leaderAction: action };
	return {
		status: "blocked",
		blockerCode: "preflight_failed",
		summary: "The remote turn requested an action outside its accepted leader report capability.",
		...(outcome.usage ? { usage: outcome.usage } : {}),
	};
}

export interface JobResumeEntry {
	readonly jobId: string;
	/** The side the sender plays for this job. */
	readonly role: "placer" | "executor";
	readonly lastAckedSeq: number;
}

export interface JobProgress {
	readonly seq: number;
	readonly phase: JobPhase;
	readonly line?: string;
}

export type JobFrame =
	| { readonly t: "cap"; readonly facts: CapabilityFacts }
	| { readonly t: "job.offer"; readonly offer: JobOffer }
	| { readonly t: "job.accept"; readonly jobId: string }
	| {
			readonly t: "job.refuse";
			readonly jobId: string;
			readonly reason: JobRefusal;
			/** The stop the sender holds for a job it refuses to answer for (its record's cancel reason); absent when it holds none. */
			readonly cancel?: JobCancelReason;
	  }
	| ({ readonly t: "job.progress"; readonly jobId: string } & JobProgress)
	| {
			readonly t: "job.outcome";
			readonly jobId: string;
			readonly seq: number;
			readonly outcome: JobOutcome;
			readonly invoicePending?: true;
	  }
	| {
			readonly t: "job.invoice";
			readonly jobId: string;
			readonly seq: number;
			readonly outcomeDigest: string;
			readonly usage: JobInvoiceUsage;
	  }
	| { readonly t: "job.ack"; readonly jobId: string; readonly seq: number }
	| { readonly t: "job.cancel"; readonly jobId: string; readonly reason: JobCancelReason }
	| { readonly t: "job.resume"; readonly active: readonly JobResumeEntry[] };

/** One proven connection to another machine, as the job layer sees it: whichever side of the link this machine is. */
export interface LinkPeer {
	readonly machineId: string;
	/** The owner's label for the peer: the name the hub gave a joiner, or the hub's own name. */
	readonly name: string;
	/** What the peer is to this machine: the hub it joined, or a machine joined to its hub. */
	readonly role: "hub" | "joiner";
	readonly features: readonly string[];
	/** Writes one frame; false when the connection is gone, the frame passes the bound or its feature is not active. */
	send(frame: JobFrame): boolean;
}

/** What a link end tells the job layer: a peer proven, a peer gone, and every capability or job frame it received. */
export interface LinkPeerListener {
	up(peer: LinkPeer): void;
	down(machineId: string): void;
	receive(machineId: string, frame: JobFrame): void;
}

/** The feature a frame needs negotiated before either side may send or accept it. */
export function featureOfJobFrame(
	frame: JobFrame,
): typeof CAP_FEATURE | typeof JOBS_FEATURE | typeof JOB_INVOICE_FEATURE {
	return frame.t === "cap"
		? CAP_FEATURE
		: frame.t === "job.invoice" || (frame.t === "job.outcome" && frame.invoicePending)
			? JOB_INVOICE_FEATURE
			: JOBS_FEATURE;
}

function utf8Within(value: unknown, maxBytes: number, allowEmpty = false): value is string {
	return (
		typeof value === "string" &&
		(allowEmpty || value.length > 0) &&
		value.length <= maxBytes &&
		Buffer.byteLength(value, "utf8") <= maxBytes
	);
}

function isSeq(value: unknown): value is number {
	return isPositiveSafeInteger(value) && value <= MAX_SEQ;
}

function isId(value: unknown): value is string {
	return typeof value === "string" && WIRE_ID.test(value);
}

function validJobLine(value: unknown, maxChars: number): value is string {
	return utf8Within(value, maxChars * 4) && value.length <= maxChars;
}

export function parseJobOffer(value: unknown): JobOffer | undefined {
	if (!isPlainRecord(value) || value.v !== 1 || !isId(value.jobId)) return undefined;
	if (!isOneOf(["task", "leader", "ask"] as const, value.kind)) return undefined;
	if (!validJobLine(value.label, MAX_JOB_LABEL_CHARS)) return undefined;
	if (!utf8Within(value.instructions, MAX_JOB_INSTRUCTIONS_BYTES)) return undefined;
	if (!isPlainRecord(value.envelope) || typeof value.envelope.writes !== "boolean") return undefined;
	const leader = value.leader === undefined ? undefined : parseLeaderTurn(value.leader);
	if (value.leader !== undefined && (!leader || value.kind !== "leader")) return undefined;
	if (
		!isPositiveSafeInteger(value.deadlineMs) ||
		value.deadlineMs < minimumJobDeadlineMs(value.kind) ||
		value.deadlineMs > MAX_JOB_DEADLINE_MS
	)
		return undefined;
	// One more than the bound parses, so the executor answers `too_deep` instead of a malformed offer.
	if (!Array.isArray(value.hops) || value.hops.length < 1 || value.hops.length > MAX_JOB_HOPS + 1) return undefined;
	if (!value.hops.every(isId)) return undefined;
	let repo: JobOffer["repo"];
	if (value.repo !== undefined) {
		if (!isPlainRecord(value.repo) || !isSha256Hex(value.repo.repoKey)) return undefined;
		if (
			value.repo.baseSha !== undefined &&
			(typeof value.repo.baseSha !== "string" || !COMMIT_SHA.test(value.repo.baseSha))
		)
			return undefined;
		repo = {
			repoKey: value.repo.repoKey,
			...(typeof value.repo.baseSha === "string" ? { baseSha: value.repo.baseSha } : {}),
		};
	}
	let model: JobOffer["model"];
	if (value.model !== undefined) {
		if (!isPlainRecord(value.model)) return undefined;
		const { provider, modelClass } = value.model;
		if (provider !== undefined && (typeof provider !== "string" || !WIRE_WORD.test(provider))) return undefined;
		if (modelClass !== undefined && (typeof modelClass !== "string" || !WIRE_WORD.test(modelClass))) return undefined;
		model = {
			...(typeof provider === "string" ? { provider } : {}),
			...(typeof modelClass === "string" ? { modelClass } : {}),
		};
	}
	return {
		jobId: value.jobId,
		v: 1,
		kind: value.kind,
		...(leader ? { leader } : {}),
		label: value.label,
		instructions: value.instructions,
		envelope: { writes: value.envelope.writes },
		...(repo ? { repo } : {}),
		...(model ? { model } : {}),
		deadlineMs: value.deadlineMs,
		hops: value.hops as string[],
	};
}

export function parseJobOutcome(value: unknown): JobOutcome | undefined {
	if (!isPlainRecord(value) || !isOneOf(OUTCOME_STATUSES, value.status)) return undefined;
	if (!utf8Within(value.summary, MAX_JOB_SUMMARY_BYTES, true)) return undefined;
	if (value.blockerCode !== undefined && !isOneOf(BLOCKER_CODES, value.blockerCode)) return undefined;
	const leaderAction = value.leaderAction === undefined ? undefined : parseLeaderAction(value.leaderAction);
	if (value.leaderAction !== undefined && (!leaderAction || value.status !== "succeeded" || value.blockerCode))
		return undefined;
	let usage: JobOutcome["usage"];
	if (value.usage !== undefined) {
		if (!isPlainRecord(value.usage)) return undefined;
		try {
			usage = validUsageReceipt(value.usage);
		} catch {
			return undefined;
		}
	}
	return {
		status: value.status,
		...(typeof value.blockerCode === "string" ? { blockerCode: value.blockerCode as BlockerCode } : {}),
		summary: value.summary,
		...(usage ? { usage } : {}),
		...(leaderAction ? { leaderAction } : {}),
	};
}

/** A stored progress payload cannot override the frame type or the job it belongs to. */
export function parseJobProgress(value: unknown, jobId: string): JobProgress | undefined {
	if (!isPlainRecord(value) || !isSeq(value.seq) || !isOneOf(JOB_PHASES, value.phase)) return undefined;
	if (value.t !== undefined && value.t !== "job.progress") return undefined;
	if (value.jobId !== undefined && value.jobId !== jobId) return undefined;
	if (value.line !== undefined && !validJobLine(value.line, MAX_PROGRESS_LINE_CHARS)) return undefined;
	return { seq: value.seq, phase: value.phase, ...(value.line !== undefined ? { line: value.line } : {}) };
}

function parseResumeEntry(value: unknown): JobResumeEntry | undefined {
	return isPlainRecord(value) &&
		isId(value.jobId) &&
		isOneOf(["placer", "executor"] as const, value.role) &&
		isNonNegativeSafeInteger(value.lastAckedSeq) &&
		value.lastAckedSeq <= MAX_SEQ
		? { jobId: value.jobId, role: value.role, lastAckedSeq: value.lastAckedSeq }
		: undefined;
}

/** A job or capability frame from a decoded record, or undefined for anything malformed or not one of them. */
export function parseJobFrame(value: unknown): JobFrame | undefined {
	if (!isPlainRecord(value)) return undefined;
	const { t } = value;
	if (t === "cap") {
		const facts = parseCapabilityFacts(value.facts);
		return facts ? { t, facts } : undefined;
	}
	if (t === "job.offer") {
		const offer = parseJobOffer(value.offer);
		return offer ? { t, offer } : undefined;
	}
	if (t === "job.resume") {
		if (!Array.isArray(value.active) || value.active.length > MAX_RESUME_ENTRIES) return undefined;
		const active = value.active.map(parseResumeEntry);
		return active.every((entry) => entry !== undefined) ? { t, active } : undefined;
	}
	const { jobId, seq, reason } = value;
	if (!isId(jobId)) return undefined;
	switch (t) {
		case "job.accept":
			return { t, jobId };
		case "job.refuse": {
			if (!isOneOf(JOB_REFUSALS, reason)) return undefined;
			// An unknown optional stop reason does not invalidate the refusal.
			const cancel = isOneOf(JOB_CANCEL_REASONS, value.cancel) ? value.cancel : undefined;
			return { t, jobId, reason, ...(cancel ? { cancel } : {}) };
		}
		case "job.progress": {
			const progress = parseJobProgress(value, jobId);
			return progress ? { t, jobId, ...progress } : undefined;
		}
		case "job.outcome": {
			const outcome = parseJobOutcome(value.outcome);
			if (value.invoicePending !== undefined && value.invoicePending !== true) return undefined;
			if (value.invoicePending && outcome?.usage !== undefined) return undefined;
			return isSeq(seq) && outcome
				? { t, jobId, seq, outcome, ...(value.invoicePending === true ? { invoicePending: true } : {}) }
				: undefined;
		}
		case "job.invoice": {
			const usage = parseJobInvoiceUsage(value.usage);
			return isSeq(seq) && isSha256Hex(value.outcomeDigest) && usage
				? { t, jobId, seq, outcomeDigest: value.outcomeDigest, usage }
				: undefined;
		}
		case "job.ack":
			return isSeq(seq) ? { t, jobId, seq } : undefined;
		case "job.cancel":
			return isOneOf(JOB_CANCEL_REASONS, reason) ? { t, jobId, reason } : undefined;
		default:
			return undefined;
	}
}

/**
 * The digest an offer is admitted under. The parser rebuilds an offer in one fixed key order, so the same offer sent
 * twice (a resend after a lost link) digests the same, and a different offer under a reused job id does not.
 */
export function digestOffer(offer: JobOffer): string {
	return sha256Hex(`job-offer/1|${JSON.stringify(parseJobOffer(offer) ?? offer)}`);
}

/** The digest an outcome is applied under: a second, different outcome for one job is a conflict, never a replacement. */
export function digestOutcome(outcome: JobOutcome): string {
	return sha256Hex(`job-outcome/1|${JSON.stringify(parseJobOutcome(outcome) ?? outcome)}`);
}
