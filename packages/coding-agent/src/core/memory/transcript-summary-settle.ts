/**
 * Settlement of summary jobs in the transcript memory coordinator: how a claimed job's result is published or
 * failed, the dependency reads a publication is checked against, and the run of one job from claim to settlement.
 */

import type { CoordinatorHost } from "./transcript-coordinator-host.ts";
import type { DependencyVerdict, JobOutcome } from "./transcript-job-outcome.ts";
import type { TranscriptLineageSpansResult } from "./transcript-memory-contracts.ts";
import type { TranscriptSummarizerPort } from "./transcript-memory-ports.ts";
import { type ReadmissionHost, readmitSummaryNode } from "./transcript-readmission-flow.ts";
import { abortSessionJobs } from "./transcript-session-reconcile.ts";
import { buildLeafNode, buildParentNode, failureFor, type SummaryBuildHost } from "./transcript-summary-build.ts";
import { coversLiveSpans } from "./transcript-summary-catalog.ts";
import type { TranscriptSummaryNode } from "./transcript-summary-node.ts";
import type {
	TranscriptSummaryClaimToken,
	TranscriptSummaryFailure,
	TranscriptSummaryJob,
} from "./transcript-summary-scheduler.ts";
import { storeUnavailable } from "./transcript-summary-store.ts";

/** A failure of the summarizer call itself, carrying the provider it came from for the one failure classifier. */
export class SummarizerCallError extends Error {
	readonly provider: string | undefined;
	constructor(model: string, cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		const slash = model.indexOf("/");
		this.provider = slash > 0 ? model.slice(0, slash) : undefined;
	}
}

/** Settle through the scheduler once, then account only for terminal failures. A publication can name its diagnostic separately. */
export function settleJobFailure(
	host: Pick<CoordinatorHost, "run" | "batch">,
	job: TranscriptSummaryJob,
	outcome: Extract<JobOutcome, { kind: "stale" | "fail" }>,
	now: number,
	returnClaim = false,
	recordReason?: string,
): void {
	const scheduler = host.run.scheduler;
	if (!scheduler) return;
	if (outcome.kind === "stale") {
		scheduler.markStale(job.id, now);
		host.batch.recordFailure(job, "stale", outcome.reason);
		host.batch.countTerminal("stale");
		return;
	}
	const next = scheduler.failJob(job.id, outcome.failure, now, { returnClaim });
	if (next?.state === "failed") {
		host.batch.recordFailure(
			job,
			recordReason ?? next.lastError?.reason ?? outcome.failure.kind,
			outcome.failure.message,
		);
		host.batch.countTerminal("failed", job, next.lastError?.reason ?? outcome.failure.kind, outcome.failure.message);
	}
}

export function settleAbortedJob(
	host: Pick<CoordinatorHost, "run" | "ports">,
	token: TranscriptSummaryClaimToken,
	epoch: number,
): void {
	if (host.run.started && epoch === host.run.epoch && host.run.scheduler?.ownsClaim(token)) {
		host.run.scheduler.interrupt(token.jobId, host.ports.now());
	}
}

export function thrownPublicationFailureOf(
	host: Pick<CoordinatorHost, "causes">,
	what: string,
	error: unknown,
): TranscriptSummaryFailure {
	const unavailable = storeUnavailable(what, error);
	const failure: TranscriptSummaryFailure = unavailable
		? { kind: "transient", reason: "store_unavailable", message: unavailable.reason }
		: {
				kind: "internal",
				reason: "internal_error",
				message: `${what} failed: ${error instanceof Error ? error.message : String(error)}`,
			};
	host.causes.noteInternal(failure.message);
	return failure;
}

/** The claim that survived the publication step alone may use its result or settle its failure. */
export function settlePublicationOf(
	host: Pick<CoordinatorHost, "live" | "run" | "batch" | "ports">,
	job: TranscriptSummaryJob,
	token: TranscriptSummaryClaimToken,
	epoch: number,
	paidCall: boolean,
	result: DependencyVerdict | Extract<JobOutcome, { kind: "fail" }>,
): Extract<TranscriptLineageSpansResult, { status: "ok" }> | undefined {
	if (!host.live(epoch)) {
		settleAbortedJob(host, token, epoch);
		return undefined;
	}
	if (!host.run.scheduler?.ownsClaim(token)) return undefined;
	if (result.kind === "covered") return result.live;
	const outcome =
		result.kind === "not_covered"
			? { kind: "stale" as const, reason: `${result.reason} (at publication)` }
			: result.kind === "unanswered"
				? result.outcome
				: result;
	settleJobFailure(host, job, outcome, host.ports.now(), returnsClaimOf(host, job, paidCall));
	return undefined;
}

export async function readLiveDependencyOf(
	host: Pick<CoordinatorHost, "catalog" | "ports">,
	node: TranscriptSummaryNode,
): Promise<DependencyVerdict> {
	const dependency = host.catalog.dependency(node);
	if (dependency?.kind !== "range")
		return { kind: "not_covered", reason: "its dependency cannot be verified against the lineage" };
	const live = await host.ports.reader.listLineageSpans({
		sessionId: node.sessionId,
		fromIndex: dependency.fromIndex,
		maxSpans: dependency.refs.length,
	});
	if (live.status === "ok") {
		return coversLiveSpans(live, dependency.refs)
			? { kind: "covered", live }
			: { kind: "not_covered", reason: "the covered spans or their context changed" };
	}
	const outcome = failureFor(live);
	return outcome.kind === "fail" ? { kind: "unanswered", outcome } : { kind: "not_covered", reason: outcome.reason };
}

export function returnsClaimOf(
	host: Pick<CoordinatorHost, "run">,
	job: TranscriptSummaryJob,
	paidCall: boolean,
): boolean {
	return !paidCall && host.run.scheduler?.get(job.id)?.pendingReply !== undefined;
}

export function afterTerminalOf(
	host: Pick<CoordinatorHost, "markJobsDirty" | "resumeDeferredEnumeration" | "pump" | "maybeFinishBatch">,
	job: TranscriptSummaryJob,
	epoch: number,
): void {
	host.markJobsDirty();
	host.resumeDeferredEnumeration(job.sessionId, epoch);
	host.pump(epoch);
	host.maybeFinishBatch();
}

type ForgetCheckHost = Pick<
	CoordinatorHost,
	"ports" | "forgetRevision" | "live" | "forgottenSessions" | "run" | "inFlight" | "catalog" | "queueForgetRefresh"
>;

export async function runSummaryJob(
	host: ForgetCheckHost & ReadmissionHost & SummaryBuildHost,
	job: TranscriptSummaryJob,
	token: TranscriptSummaryClaimToken,
	summarizer: TranscriptSummarizerPort,
	signal: AbortSignal,
	epoch: number,
): Promise<JobOutcome> {
	try {
		// The permanent forget state is confirmed at the provider boundary: a session another root forgot (or whose
		// state cannot be read) never reaches a summarizer.
		const denial = await forgetDenialOf(host, job.sessionId, epoch);
		if (denial !== undefined) return denial;
		const outcome =
			job.kind === "readmission"
				? await readmitSummaryNode(host, job, token, signal)
				: job.kind === "leaf"
					? await buildLeafNode(host, job, token, summarizer, signal)
					: await buildParentNode(host, job, token, summarizer, signal);
		return signal.aborted || !host.live(epoch) ? { kind: "aborted" } : outcome;
	} catch (error) {
		if (signal.aborted) return { kind: "aborted" };
		// A failure of the summarizer call names its originating provider (its `provider/id` model) to the one failure
		// classifier, so that provider's signatures decide what is retryable; any other failure (the evaluator, a
		// source read) is classified provider-neutral.
		const provider = error instanceof SummarizerCallError ? error.provider : undefined;
		return {
			kind: "fail",
			failure: {
				kind: "provider",
				message: error instanceof Error ? error.message : String(error),
				...(provider !== undefined ? { provider } : {}),
			},
		};
	}
}

/**
 * Whether the permanent forget state denies this session now, read from the store (the one owner of that state)
 * before any paid call. A forgotten session ends the job stale and the mirror removes its derived data; a state
 * that cannot be read holds the job before any call, never reading as "nothing forgotten".
 */
async function forgetDenialOf(
	host: ForgetCheckHost,
	sessionId: string,
	epoch: number,
): Promise<JobOutcome | undefined> {
	const read = await host.ports.store.readForgottenSessions();
	if (read.status !== "ok") {
		return {
			kind: "held",
			scope: "persistence",
			reason: `the permanent forget state could not be confirmed (${read.status}: ${read.reason})`,
		};
	}
	// A job of a stopped generation never adopts state or queues work into the generation that replaced it.
	if (read.revision !== host.forgetRevision && host.live(epoch)) {
		// What the store says is denied now holds for this claim at once (every guard below reads this set) and stops the
		// work already running on it; the removal of the derived data follows on the mailbox.
		const fresh = [...read.sessions].filter((forgotten) => !host.forgottenSessions.has(forgotten));
		for (const forgotten of fresh) host.forgottenSessions.add(forgotten);
		for (const forgotten of fresh) abortSessionJobs(host, forgotten);
		host.queueForgetRefresh(epoch);
	}
	if (!read.sessions.has(sessionId)) return undefined;
	return { kind: "stale", reason: `session ${sessionId} was forgotten` };
}
