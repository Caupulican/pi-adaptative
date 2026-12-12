/**
 * The seam the moved coordinator bodies read through: one typed view of the coordinator's members. The run, the batch,
 * the causes, the holds and the session runtimes are reached through their owner objects (`run`, `batch`, `causes`,
 * `holds`, `sessions`), and those objects' commands are the only writers of that state. The mirror is not owned yet:
 * `cursors`, `dormant`, `frontiers`, `frontierBytes` and `forgottenSessions` are written directly by the moved
 * modules that own those effects, and `catalog` is a shared object mutated through its methods, until the mirror object
 * lands. `inFlight` and the other members are readonly references or calls, each made where the body used to reach it.
 */

import type { BatchAccount, CauseSlots } from "./transcript-batch-account.ts";
import type { TranscriptFrontierGap, TranscriptFrontierSelection } from "./transcript-frontier.ts";
import type { HoldLedger } from "./transcript-hold-ledger.ts";
import type { JobOutcome, PublishedRevocation, SourceReadFailure } from "./transcript-job-outcome.ts";
import type { TranscriptIndexObservation, TranscriptSourceRef } from "./transcript-memory-contracts.ts";
import type { TranscriptMemoryPorts, TranscriptSummarizerPort } from "./transcript-memory-ports.ts";
import type {
	TranscriptMemoryModelWorkBlock,
	TranscriptMemoryRevocationRecord,
	TranscriptReadmissionWait,
} from "./transcript-memory-status.ts";
import type { DeferredStoreWork } from "./transcript-retry-backoff.ts";
import type { TranscriptRunState } from "./transcript-run-lifecycle.ts";
import type {
	CoverageVerdict,
	SessionRuntime,
	SessionRuntimes,
	VerifiedLineage,
} from "./transcript-session-runtime.ts";
import type {
	TranscriptSummaryAdmissionPort,
	TranscriptSummaryAdmissionRecord,
	TranscriptSummaryAdmissionRequest,
	TranscriptSummaryAdmissionResult,
} from "./transcript-summary-admission.ts";
import type {
	TranscriptSummaryCatalog,
	TranscriptSummaryReadContext,
	TranscriptSummaryReadFence,
} from "./transcript-summary-catalog.ts";
import type { TranscriptSummaryNode } from "./transcript-summary-node.ts";
import type { SummaryRequest } from "./transcript-summary-prompt.ts";
import type { TranscriptSummaryClaimToken, TranscriptSummaryJob } from "./transcript-summary-scheduler.ts";
import type {
	TranscriptSummaryProofStatus,
	TranscriptSummarySessionCursor,
	TranscriptSummaryStoreUnavailable,
} from "./transcript-summary-store.ts";

export interface RevocationOptions {
	reason: TranscriptMemoryRevocationRecord["reason"];
	dropSession?: string;
	rereadSession?: { sessionId: string; verified: VerifiedLineage | undefined };
	droppedReady?: number;
}

export interface CoordinatorHost {
	readonly batch: BatchAccount;
	readonly causes: CauseSlots;
	readonly holds: HoldLedger;
	afterRevocation(
		revoked: readonly string[],
		revision: number,
		droppedCursors: readonly string[],
		reason: TranscriptMemoryRevocationRecord["reason"],
		alreadyDroppedReady: number,
	): void;
	anchorRefs(
		sources: readonly { ref: TranscriptSourceRef; legacyHandle?: string }[],
		epoch: number,
	): Promise<boolean | TranscriptSummaryStoreUnavailable>;
	applyRevocation(result: PublishedRevocation, epoch: number, options: RevocationOptions): Promise<void>;
	readonly catalog: TranscriptSummaryCatalog;
	certifyCursor(sessionId: string, runtime: SessionRuntime, epoch: number): Promise<void>;
	readonly cursors: Map<string, TranscriptSummarySessionCursor>;
	deferStoreWork(cause: string, work: DeferredStoreWork, epoch: number): void;
	readonly dormant: Map<string, TranscriptSummaryNode>;
	dropSessionRecords(sessionIds: ReadonlySet<string>): Promise<boolean | TranscriptSummaryStoreUnavailable>;
	egressBlocked(summarizer: TranscriptSummarizerPort): string | undefined;
	enqueue(task: () => Promise<void>): Promise<void>;
	fatal(reason: string): void;
	readonly forgetRevision: number;
	readonly forgottenSessions: Set<string>;
	readonly frontierBytes: Map<string, { bytes: number; gap?: TranscriptFrontierGap }>;
	readonly frontierRead:
		| {
				fence: TranscriptSummaryReadFence;
				observation?: TranscriptIndexObservation;
				context: TranscriptSummaryReadContext;
				selection: TranscriptFrontierSelection;
		  }
		| undefined;
	readonly frontiers: Map<string, TranscriptFrontierSelection>;
	readonly inFlight: Map<number, { jobId: string; controller: AbortController; done: Promise<void> }>;
	invalidateSession(sessionId: string, epoch: number): Promise<void>;
	judge(
		job: TranscriptSummaryJob,
		token: TranscriptSummaryClaimToken,
		port: TranscriptSummaryAdmissionPort,
		request: TranscriptSummaryAdmissionRequest,
		inputDigest: string,
		signal: AbortSignal,
	): Promise<{ result: TranscriptSummaryAdmissionResult; reused: boolean } | { outcome: JobOutcome }>;
	readonly lastRevocation: TranscriptMemoryRevocationRecord | undefined;
	lineageMoved(sessionId: string, during: string): string;
	live(epoch: number): boolean;
	markJobsDirty(): void;
	maybeFinishBatch(): void;
	modelWorkBlock(): TranscriptMemoryModelWorkBlock | undefined;
	readonly ports: TranscriptMemoryPorts;
	readonly proofLedger: TranscriptSummaryProofStatus;
	pump(epoch: number): void;
	queueForgetRefresh(epoch: number): void;
	readmissionSourceWait(node: TranscriptSummaryNode, outcome: SourceReadFailure): TranscriptReadmissionWait;
	republishFrontiers(sessionIds: readonly string[], epoch: number): Promise<void>;
	resumeDeferredEnumeration(sessionId: string, epoch: number): void;
	revokeDeadCoverage(sessionId: string, epoch: number, stamp: string | undefined): Promise<CoverageVerdict>;
	readonly sessions: SessionRuntimes;
	readonly run: TranscriptRunState;
	summarizeChecked(
		job: TranscriptSummaryJob,
		token: TranscriptSummaryClaimToken,
		summarizer: TranscriptSummarizerPort,
		summary: SummaryRequest,
		signal: AbortSignal,
		sourceRefs: readonly TranscriptSourceRef[],
		contextRefs: readonly TranscriptSourceRef[],
		admissionInput: Pick<TranscriptSummaryAdmissionRequest, "level" | "target" | "context">,
	): Promise<{ text: string; model: string; admission: TranscriptSummaryAdmissionRecord } | { outcome: JobOutcome }>;
}
