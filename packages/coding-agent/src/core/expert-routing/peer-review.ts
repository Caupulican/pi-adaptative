import type { Api, Model, Usage } from "@caupulican/pi-ai";
import { Value } from "typebox/value";
import type { ThinkingLevel } from "../../kernel/index.ts";
import { sha256Hex, sha256Json } from "../../kernel/utils/sha256.ts";
import type { IsolatedCompletionOptions, IsolatedCompletionResult } from "../agent-session-contracts.ts";
import {
	finalizePeerReviewLoop,
	type PeerReviewLoopSummary,
	summarizePeerReviewLoop,
} from "../delegation/review-loop.ts";
import { formatModelRef } from "../models/model-identity.ts";
import { awaitWithSignal } from "../preflight.ts";
import { isSha256Hex } from "../util/value-guards.ts";
import {
	type PeerContextCapture,
	type PeerContextOptions,
	type PeerRuntime,
	resolvePeerReviewOperationCwd,
} from "./peer-review-context.ts";
import {
	PEER_DISPOSITION_GUIDANCE,
	type PeerConsultation,
	type PeerReport,
	type PeerReviewRequest,
	peerConsultationSchema,
	peerReportId,
	peerReportObligationGroups,
	peerReviewRequestSchema,
} from "./peer-review-contract.ts";
import {
	mayRecoverReview,
	type PeerReviewJournal,
	type PeerReviewReceipt,
	type PeerReviewScope,
	pendingVerification,
	requiresVerification,
	sameObjective,
	sameReviewCheckout,
	scopedReviewId,
} from "./peer-review-journal.ts";
import {
	type PeerReviewOptions,
	PeerReviewSelection,
	type PeerSelection,
	type PeerSelectionSource,
} from "./peer-review-selection.ts";
import {
	bindPeerSession,
	consultPeer,
	peerReviewMaterial,
	peerSnapshot,
	recoveredAssessment,
} from "./peer-review-session.ts";
import { assessPeerStrength } from "./peer-review-strength.ts";
import {
	adoptLegacyVerification,
	deliveryBlocker,
	deliveryNeedsAttention,
	type PeerVerification,
	reconcilePeerReports,
} from "./peer-review-verification.ts";
import type { PeerSessionBinding, PeerSessionStore, ReviewerSession } from "./peer-session-store.ts";
import type { RouteChoiceJudge } from "./system-one-choice.ts";

export type { PeerAdvisorConfiguration, PeerOption, PeerReviewOptions } from "./peer-review-selection.ts";

type BoundPeerReviewRequest = PeerReviewRequest & { peer: string; thinkingLevel: ThinkingLevel };

interface PeerAdmission {
	request: BoundPeerReviewRequest;
	lead: PeerSelection["lead"];
	model: Model<Api>;
}
export interface PeerReviewDependencies extends PeerSelectionSource {
	getJudge(): RouteChoiceJudge | undefined;
	runCompletion(options: IsolatedCompletionOptions): Promise<IsolatedCompletionResult>;
	/** Root-owned lifetime and journal; independent review does not require a semantic evaluator. */
	runtime?: PeerRuntime;
}

interface ReviewedPeerResult {
	status: "reviewed";
	validation: "peer_review_only";
	/** True only while this report requires a delivery disposition. */
	leadMustResolve: boolean;
	lead: { ref: string; thinkingLevel: ThinkingLevel };
	peer: { ref: string; thinkingLevel: ThinkingLevel };
	stage: PeerReviewRequest["stage"];
	requestSha256: string;
	reviewerSession: ReviewerSession;
	nextAction?: string;
	historyWarning?: string;
	review: PeerReport;
	/** Ungrounded defect candidates. They remain unverified; their missing evidence is a separate obligation. */
	droppedFindings?: { summary: string; quotedEvidence: string }[];
	/** The review is retained, but its findings need to be registered in the receiving lane. */
	verificationWarning?: string;
	reviewLoop?: PeerReviewLoopSummary;
	usage?: Usage;
}
export type PeerReviewResult = (
	| {
			status: "unavailable";
			reason: string;
			usage?: Usage;
			peer?: ReviewedPeerResult["peer"];
			retainedReview?: PeerReport;
	  }
	| (ReviewedPeerResult & { selection: "independent" })
	| (ReviewedPeerResult & {
			selection: "stronger";
			strength: { source: "system_one_task_judgment"; confidence: number };
	  })
) & { reviewId?: string; replayed?: true };

interface RetainedPeerReview {
	pendingEntryId: string;
	receipt: PeerReviewReceipt;
	result: Extract<PeerReviewResult, { status: "reviewed" }>;
	staleReason?: string;
}

function usageFields(result: PeerReviewResult) {
	return result.usage ? { usage: result.usage, ...(result.peer ? { peer: result.peer } : {}) } : {};
}

/** Owns admission and review evidence; the foreground remains responsible for execution and checks. */
export class PeerReviewController {
	private readonly deps: PeerReviewDependencies;
	private readonly selection: PeerReviewSelection;
	private readonly running = new Map<string, { key: string; promise: Promise<PeerReviewResult> }>();
	private readonly results = new Map<string, { key: string; result: PeerReviewResult }>();
	private readonly unpublished = new Map<string, RetainedPeerReview>();
	constructor(deps: PeerReviewDependencies) {
		this.deps = deps;
		this.selection = new PeerReviewSelection(deps);
	}

	private runningOnBranch(key: string, runtime: PeerRuntime) {
		for (const [entryId, running] of this.running) {
			if (running.key === key && runtime.hasBranchEntry(entryId)) return running.promise;
		}
	}

	private retainedOnBranch(key: string, runtime: PeerRuntime) {
		for (const held of this.unpublished.values()) {
			if (held.receipt.key === key && runtime.hasBranchEntry(held.pendingEntryId)) return held;
		}
	}

	/** Only the pending branch receipt grants access to the matching saved exchange. */
	private savedConsultation(runtime: PeerRuntime, record: PeerReviewReceipt) {
		if (
			record.outcome !== "pending" ||
			record.attemptDisposition ||
			!record.sessionBinding ||
			this.runningOnBranch(record.key, runtime)
		)
			return;
		try {
			const saved = runtime.sessions.recover(record.sessionBinding, record.key);
			return saved
				? { session: saved.session, report: recoveredAssessment(saved).report }
				: runtime.journal.publishedAttempt(record);
		} catch {
			return new Error("Cannot read the saved peer result. Repair its storage before recovery, disposal or retry.");
		}
	}

	private retainedReport(runtime: PeerRuntime, record: PeerReviewReceipt) {
		const held = this.retainedOnBranch(record.key, runtime);
		if (held && sha256Json(held.receipt.scope) === sha256Json(record.scope)) return held.result.review;
		const saved = this.savedConsultation(runtime, record);
		return saved instanceof Error ? saved : saved?.report;
	}

	private cachedOnBranch(key: string, runtime: PeerRuntime) {
		for (const [entryId, cached] of [...this.results].reverse()) {
			if (cached.key === key && runtime.hasBranchEntry(entryId)) return cached.result;
		}
	}

	/** A replay repeats the assessment, while the receiving lane owns its current resolution state. */
	private replay(runtime: PeerRuntime, result: PeerReviewResult): PeerReviewResult {
		const replayed = { ...result, usage: undefined, replayed: true as const };
		if (replayed.status === "reviewed" && replayed.leadMustResolve) {
			const latest = runtime.journal.read().find((record) => record.key === replayed.reviewId);
			if (latest) replayed.leadMustResolve = this.pendingDeliveries([latest]).length > 0;
		}
		return replayed;
	}

	/** Active and retained paid results must keep their pending receipt until publication or disposal. */
	private protectedReviewIds(runtime: PeerRuntime): Set<string> {
		const protectedKeys = new Set<string>();
		for (const [entryId, running] of this.running) {
			if (runtime.hasBranchEntry(entryId)) protectedKeys.add(running.key);
		}
		for (const held of this.unpublished.values()) {
			if (runtime.hasBranchEntry(held.pendingEntryId)) protectedKeys.add(held.receipt.key);
		}
		return protectedKeys;
	}

	private recordReceipt(
		runtime: PeerRuntime,
		receipt: PeerReviewReceipt,
		open?: ReadonlyMap<string, string>,
		protectedIds = this.protectedReviewIds(runtime),
	): string {
		const entry = runtime.journal.record(receipt, protectedIds, open);
		if (receipt.outcome === "reviewed" && receipt.sessionBinding)
			runtime.sessions.published(receipt.sessionBinding, receipt.key);
		return entry;
	}

	get verification(): PeerVerification | undefined {
		const runtime = this.deps.runtime;
		return runtime?.isSystemOneEnabled() ? runtime.getVerification() : undefined;
	}

	get canDisposition(): boolean {
		const runtime = this.deps.runtime;
		return !!runtime?.isRoot() && (!runtime.isSystemOneEnabled() || !!this.verification);
	}

	/** A durable report owns its marker until registration is acknowledged or its receipt is evicted. */
	private reconcileVerification(runtime: PeerRuntime): PeerVerification | undefined {
		if (!runtime.isSystemOneEnabled()) return;
		const verification = this.verification;
		if (!verification) throw new Error("System One verification is unavailable.");
		reconcilePeerReports(verification, runtime.journal.read());
		return verification;
	}

	options(): PeerReviewOptions {
		return this.selection.options();
	}

	private pendingDeliveries(reviews: readonly PeerReviewReceipt[]) {
		const runtime = this.deps.runtime;
		if (!runtime) return [];
		const open = this.verification?.openPeerReports();
		return reviews.filter((review) => {
			const held = review.outcome === "pending" && this.retainedReport(runtime, review);
			if (held instanceof Error) return review.stage === "delivery";
			return held ? requiresVerification(review.stage, held) : deliveryNeedsAttention(review, open);
		});
	}

	pendingForOpening(openingEntryId: string): readonly string[] {
		const runtime = this.deps.runtime;
		if (!runtime) return [];
		const owned = runtime.journal.read().filter((review) => review.openingEntryId === openingEntryId);
		return owned.length ? this.pendingDeliveries(owned).map((review) => review.key) : [];
	}

	status() {
		const { revision: _revision, ...configuration } = this.deps.getAdvisorSettings();
		const runtime = this.deps.runtime;
		const reviews = runtime?.journal.read() ?? [];
		const recoveryErrors: { reviewId: string; reason: string }[] = [];
		const retainedReviews = reviews.flatMap((record) => {
			const review = runtime && record.outcome === "pending" ? this.retainedReport(runtime, record) : undefined;
			if (review instanceof Error) {
				recoveryErrors.push({ reviewId: record.key, reason: review.message });
				return [];
			}
			return review ? [{ reviewId: record.key, review }] : [];
		});
		const pendingReviewIds = this.pendingDeliveries(reviews).map((review) => review.key);
		return {
			status: "advisor" as const,
			configuration,
			pendingReviewIds,
			// The journal's private key field is masked as credential content in tool results.
			reviews: reviews.map(({ key, sessionBinding: _binding, ...review }) => ({
				reviewId: key,
				...review,
				...(pendingVerification(review) && runtime?.isSystemOneEnabled()
					? { nextAction: "Fix the registration failure and use peer recover_result with this reviewId." }
					: {}),
				...(review.stage === "delivery" && review.outcome === "reviewed"
					? { settled: !pendingReviewIds.includes(key) }
					: {}),
			})),
			capacity: { active: this.running.size, retained: this.unpublished.size, maximum: 32 },
			...(retainedReviews.length ? { retainedReviews } : {}),
			...(recoveryErrors.length ? { recoveryErrors } : {}),
		};
	}

	/** Retry either interrupted publication step without another provider call. */
	async recoverResult(reviewId: string, reason: string, signal?: AbortSignal) {
		const runtime = this.deps.runtime;
		if (!runtime?.isRoot())
			return { status: "unavailable" as const, reason: "Only the root may recover a peer result." };
		if (!reason.trim() || reason.length > 4000)
			return { status: "unavailable" as const, reason: "Recovery requires a bounded reason." };
		if (this.runningOnBranch(reviewId, runtime))
			return { status: "unavailable" as const, reason: "This peer attempt is still active." };
		const held = this.retainedOnBranch(reviewId, runtime);
		if (held) return this.recoverRetained(runtime, held, reason, signal);
		try {
			return await this.withCurrentRecord(runtime, reviewId, "recovery", signal, (record) => {
				const saved = this.savedConsultation(runtime, record);
				if (saved instanceof Error) throw saved;
				if (saved) {
					const { report } = saved;
					const receipt = this.reviewedReceipt(
						{ ...record, recoveryNote: reason.trim() },
						report,
						saved.session,
						"Recovered the original paid report from an interrupted branch. Historical review only.",
					);
					this.recordReceipt(runtime, receipt);
					if (pendingVerification(receipt)) {
						const verification = this.reconcileVerification(runtime);
						if (verification) this.registerVerification(runtime, verification, receipt);
					}
					return {
						status: "review_recovered" as const,
						reviewId,
						review: report,
						reviewerSession: saved.session,
						stage: receipt.stage,
						validation: "peer_review_only" as const,
						leadMustResolve: requiresVerification(receipt.stage, report),
					};
				}
				if (!pendingVerification(record))
					throw new Error("No retained result or pending registration exists for this review ID.");
				const verification = this.reconcileVerification(runtime);
				if (!verification) throw new Error("System One verification is unavailable.");
				this.registerVerification(runtime, verification, { ...record, recoveryNote: reason.trim() });
				return {
					status: "verification_registered" as const,
					reviewId,
					validation: "peer_review_only" as const,
					leadMustResolve: true,
				};
			});
		} catch (error) {
			return {
				status: "unavailable" as const,
				reviewId,
				reason: error instanceof Error ? error.message : String(error),
			};
		}
	}

	private async recoverRetained(runtime: PeerRuntime, held: RetainedPeerReview, reason: string, signal?: AbortSignal) {
		const reviewId = held.receipt.key;
		const operationCwd = held.receipt.operationCwd;
		const recovery = (async (): Promise<PeerReviewResult> => {
			try {
				const context = await runtime.captureContext(signal, {
					skipDeliveryFingerprint: held.receipt.stage === "plan",
					...(operationCwd !== undefined ? { operationCwd } : {}),
				});
				const receipt = runtime.journal.read().find((item) => item.key === reviewId);
				if (
					!receipt ||
					receipt.attemptDisposition ||
					!runtime.hasBranchEntry(held.pendingEntryId) ||
					sha256Json(receipt.scope) !== sha256Json(held.receipt.scope) ||
					!mayRecoverReview(held.receipt, context)
				)
					throw new Error("The retained review does not belong to the current root objective and branch.");
				await context.assertCurrent();
				const changed = "The retained review's branch or receipt changed during recovery.";
				this.unchangedReviews(runtime.journal, receipt, changed);
				if (!runtime.hasBranchEntry(held.pendingEntryId)) throw new Error(changed);
				return this.publishResult(
					reviewId,
					{ ...receipt, recoveryNote: reason.trim() },
					held.result,
					runtime,
					held.pendingEntryId,
					held.staleReason ??
						(!sameObjective(held.receipt.scope, context.scope) ? "The original objective changed." : undefined),
				);
			} catch (error) {
				return {
					status: "unavailable",
					reviewId,
					reason:
						`The retained review could not be recovered: ${error instanceof Error ? error.message : String(error)}`.slice(
							0,
							1000,
						),
				};
			}
		})();
		this.running.set(held.pendingEntryId, { key: reviewId, promise: recovery });
		try {
			return await recovery;
		} finally {
			this.running.delete(held.pendingEntryId);
		}
	}

	/** The mutation runs synchronously after the branch, candidate and receipt have all been rechecked. */
	private async withCurrentRecord<T>(
		runtime: PeerRuntime,
		reviewId: string,
		operation: "recovery" | "disposition" | "acknowledgement",
		signal: AbortSignal | undefined,
		apply: (record: PeerReviewReceipt, scope: PeerReviewScope, reviews: readonly PeerReviewReceipt[]) => T,
	): Promise<T> {
		const record = runtime.journal.read().find((item) => item.key === reviewId);
		const missing = "No peer report matches this ID on the active branch and objective.";
		if (!record) throw new Error(missing);
		const operationCwd =
			record.operationCwd ??
			(record.stage === "delivery" ? this.verification?.openPeerReports().get(reviewId) : undefined);
		const context = await runtime.captureContext(signal, {
			skipDeliveryFingerprint: record.stage === "plan",
			...(operationCwd !== undefined ? { operationCwd } : {}),
		});
		if (operation === "recovery" ? !mayRecoverReview(record, context) : !sameObjective(record.scope, context.scope))
			throw new Error(missing);
		await context.assertCurrent();
		const reviews = this.unchangedReviews(runtime.journal, record, `Peer report changed during ${operation}.`);
		return apply(record, context.scope, reviews);
	}

	private unchangedReviews(journal: PeerReviewJournal, record: PeerReviewReceipt, message: string) {
		const reviews = journal.read();
		const current = reviews.find((item) => item.key === record.key);
		if (!current || sha256Json(current) !== sha256Json(record)) throw new Error(message);
		return reviews;
	}

	/** Frees only a failed attempt's capacity; its outcome never becomes a completed review. */
	async disposeAttempt(reviewId: string, reason: string, signal?: AbortSignal) {
		const runtime = this.deps.runtime;
		if (!runtime?.isRoot()) throw new Error("Only the root may dispose a peer attempt.");
		if (!reason.trim() || reason.length > 4000) throw new Error("Attempt disposition requires a bounded reason.");
		return this.withCurrentRecord(runtime, reviewId, "disposition", signal, (record, scope) => {
			if (record.outcome === "reviewed" || record.findings.length > 0 || record.limitations.length > 0)
				throw new Error("Only pending or unavailable attempts without reviewed findings can be disposed.");
			const saved = this.savedConsultation(runtime, record);
			if (saved instanceof Error) throw saved;
			if (this.retainedOnBranch(reviewId, runtime) || saved)
				throw new Error(
					"This attempt has a retained review. Fix storage and recover it without another model call.",
				);
			if (this.runningOnBranch(reviewId, runtime)) throw new Error("An active peer attempt cannot be disposed.");
			this.recordReceipt(runtime, {
				...record,
				settled: true,
				attemptDisposition: reason,
				disposedCandidateId: scope.candidateId,
			});
			return {
				status: "attempt_disposed" as const,
				validation: "no_review_validation" as const,
				reviewId,
				outcome: record.outcome,
			};
		});
	}

	async acknowledge(reviewId: string, evidence: string, signal?: AbortSignal) {
		const runtime = this.deps.runtime;
		if (!runtime?.isRoot()) throw new Error("Only the root may disposition peer findings.");
		if (!evidence.trim() || evidence.length > 4000)
			throw new Error("Root disposition requires bounded concrete evidence.");
		return this.withCurrentRecord(runtime, reviewId, "acknowledgement", signal, (record, scope, reviews) => {
			if (record.outcome !== "reviewed") throw new Error("Only a reviewed report can be acknowledged.");
			const verification = this.verification;
			if (runtime.isSystemOneEnabled() && !verification) throw new Error("System One verification is unavailable.");
			if (verification) adoptLegacyVerification(verification, reviews);
			// Persist the decision first. No await may switch branches between the decision and its lane closure.
			this.recordReceipt(runtime, {
				...record,
				acknowledgement: evidence,
				acknowledgedCandidateId: scope.candidateId,
				settled: true,
			});
			const closed = verification?.acknowledgePeerFindings(reviewId, evidence) ?? [];
			verification?.releaseReport(peerReportId(reviewId));
			return {
				status: "acknowledged" as const,
				validation: "root_decision_only" as const,
				reviewId,
				closedObligationIds: closed.map((item) => item.id),
			};
		});
	}

	/** Consumes root review evidence; it never launches a peer or manufactures approval. */
	async reviewCompletion(input: { objectiveId: string; sourceRevision: string }, signal?: AbortSignal) {
		const runtime = this.deps.runtime;
		const refused = (reason: string) => ({ passed: false, reviewerRef: "root-advisor", blockingIssues: [reason] });
		if (!runtime?.isRoot()) return refused("Root peer is unavailable; workers report to their parent.");
		const settings = { ...this.deps.getAdvisorSettings() };
		if (settings.error) return refused(`Invalid peer settings: ${settings.error}`);
		if (!settings.enabled)
			return refused("Peer is disabled. Enable it in /settings or change the completion profile.");
		const context = await runtime.captureContext(signal);
		try {
			this.selection.assertAdvisorSettings(settings);
		} catch {
			return refused("Peer settings changed; inspect the current selection and recheck completion.");
		}
		if (context.scope.objectiveId !== input.objectiveId || context.scope.sourceRevision !== input.sourceRevision)
			return refused("Obtain a root peer delivery review of this exact objective and source revision.");
		const objectiveReviews = runtime.journal
			.read()
			.filter((item) => item.stage === "delivery" && sameObjective(item.scope, context.scope));
		const scopeDigest = sha256Json(context.scope);
		const onCandidate = (item: PeerReviewReceipt) =>
			sha256Json(item.scope) === scopeDigest &&
			(!item.operationCwd || sameReviewCheckout(item.operationCwd, context.operationCwd));
		const current = objectiveReviews.filter(onCandidate);
		if (objectiveReviews.some((review) => review.outcome === "pending" && this.retainedReport(runtime, review)))
			return refused("Recover the retained peer result before completing this objective.");
		const record = [...current]
			.reverse()
			.find(
				(item) =>
					!item.attemptDisposition &&
					!item.staleReason &&
					(settings.model === undefined || item.peer === settings.model) &&
					(settings.thinkingLevel === undefined || item.thinkingLevel === settings.thinkingLevel),
			);
		if (record?.outcome !== "reviewed" || !record.verdict || record.verdict === "insufficient_evidence")
			return refused(
				"Use peer review with stage delivery, complete current evidence and the root's selected peer; incomplete review remains owed.",
			);
		const verification = this.verification;
		if (verification) {
			try {
				this.reconcileVerification(runtime);
			} catch (error) {
				return refused(
					`Peer verification registration reconciliation failed: ${error instanceof Error ? error.message : String(error)}. Resolve the cause and recheck completion.`,
				);
			}
			for (const review of objectiveReviews) {
				try {
					if (pendingVerification(review)) this.registerVerification(runtime, verification, review);
					// Reconciliation removed recorded markers. The journal also accepts arbitrary keys,
					// which still need the coordinator's ID validation when they aren't generated digests.
					else if (review.verificationRecorded && !isSha256Hex(review.key))
						verification.releaseReport(peerReportId(review.key));
				} catch (error) {
					const reason = review.verificationRecorded
						? "Peer verification registration cleanup failed"
						: "Peer findings remain recorded, but verification could not be registered";
					return refused(
						`${reason}: ${error instanceof Error ? error.message : String(error)}. Resolve the cause and recheck completion.`,
					);
				}
			}
		}
		if (
			current.some((review) => review.outcome === "pending" && !review.attemptDisposition) ||
			(runtime.isSystemOneEnabled()
				? this.verification?.status().obligations.length !== 0
				: objectiveReviews.some((review) => deliveryNeedsAttention(review)))
		)
			return refused(
				`Resolve open findings with same-lane receipts through peer resolve when System One is enabled. ${PEER_DISPOSITION_GUIDANCE}`,
			);
		const journalIdentity = sha256Json(runtime.journal.read());
		await context.assertCurrent();
		try {
			this.selection.assertAdvisorSettings(settings);
		} catch {
			return refused("Peer settings changed; inspect the current selection and recheck completion.");
		}
		const latest = runtime.journal.read();
		if (
			sha256Json(latest) !== journalIdentity ||
			(runtime.isSystemOneEnabled() && this.verification?.status().obligations.length !== 0)
		)
			return refused(
				"Peer results or verification obligations changed during completion; inspect current reviews and recheck.",
			);
		if (runtime.isSystemOneEnabled()) {
			for (const review of latest) {
				if (review.stage === "delivery" && review.outcome === "reviewed" && !review.settled && onCandidate(review))
					this.recordReceipt(runtime, { ...review, settled: true });
			}
		}
		return {
			passed: true,
			reviewerRef: `${record.peer}:${record.key}`,
			reasoning: "Current root review evidence is recorded; completion remains the coordinator's decision.",
		};
	}

	async consult(input: PeerConsultation = {}, signal?: AbortSignal): Promise<PeerReviewResult> {
		if (!Value.Check(peerConsultationSchema, input) || (input.question !== undefined && !input.question.trim()))
			return {
				status: "unavailable",
				reason: "Consult accepts only an optional nonblank question and recover flag.",
			};
		const result = await this.submit({ consultation: input }, signal);
		if (result.status !== "reviewed" || result.review.verdict !== "insufficient_evidence") return result;
		return {
			...result,
			nextAction:
				"Consult omits source and tool output. Investigate the missing proof locally. If another review is useful, use peer review with the relevant change, callers and permitted check output. Repeating consult cannot supply those excerpts.",
		};
	}

	async review(request: PeerReviewRequest, signal?: AbortSignal): Promise<PeerReviewResult> {
		if (!Value.Check(peerReviewRequestSchema, request))
			return { status: "unavailable", reason: "Invalid or oversized peer review request" };
		return this.submit({ request }, signal);
	}

	/** Both entry points reserve, charge, replay and publish through the same branch journal. */
	private async submit(
		input: { request: PeerReviewRequest; consultation?: never } | { consultation: PeerConsultation; request?: never },
		signal?: AbortSignal,
	): Promise<PeerReviewResult> {
		const { request, consultation } = structuredClone(input);
		const runtime = this.deps.runtime;
		if (!runtime?.isRoot())
			return { status: "unavailable", reason: "Peer reviews are root-only. Workers report to their parent." };
		const openingEntryId = request?.stage === "delivery" ? runtime.getOrdinaryOpeningEntryId?.() : undefined;
		const settings = { ...this.deps.getAdvisorSettings() };
		const selection = this.selection.bind(request, settings);
		if (!selection.ok) return { status: "unavailable", reason: selection.reason };
		const selected = structuredClone(selection);
		let operationCwd: string | undefined;
		try {
			// Automatic excerpts belong to the active checkout. Paths mentioned in conversation cannot redirect them.
			if (request) operationCwd = resolvePeerReviewOperationCwd(request, runtime.getCwd?.());
		} catch (error) {
			return {
				status: "unavailable",
				reason: error instanceof Error ? error.message : "Cannot identify the reviewed checkout.",
			};
		}
		const captureOpts: PeerContextOptions = {
			...(request?.stage !== "delivery" ? { skipDeliveryFingerprint: true } : {}),
			...(operationCwd !== undefined ? { operationCwd } : {}),
			...(consultation && { consultation }),
		};
		let context: PeerContextCapture;
		try {
			context = Object.keys(captureOpts).length
				? await runtime.captureContext(signal, captureOpts)
				: await runtime.captureContext(signal);
			await context.assertCurrent();
		} catch (error) {
			if (!consultation) throw error;
			return {
				status: "unavailable",
				reason: error instanceof Error ? error.message : "Active work is unavailable.",
			};
		}
		if (request?.stage === "delivery" && openingEntryId !== runtime.getOrdinaryOpeningEntryId?.())
			return { status: "unavailable", reason: "The owning request changed while preparing the delivery review." };
		operationCwd = context.operationCwd ?? operationCwd ?? runtime.getCwd?.();
		if (!operationCwd) return { status: "unavailable", reason: "Cannot identify the project for this peer session." };
		const checkSelection = () => {
			if (!runtime.isRoot()) return "Root peer access changed while awaiting review.";
			try {
				context.guard?.();
			} catch (error) {
				return error instanceof Error ? error.message : "Peer context is stale.";
			}
			return this.selection.currentFailure(request, selected, settings);
		};
		const blocked = checkSelection();
		if (blocked) return { status: "unavailable", reason: blocked };
		const packet =
			request ??
			(context.consultation && {
				stage: "plan" as const,
				objective: context.consultation.objective,
				artifact: context.consultation.artifact,
				evidence: context.consultation.evidence,
				...(consultation.recover && { recover: true }),
			});
		if (!packet || (consultation && !Value.Check(peerReviewRequestSchema, packet)))
			return {
				status: "unavailable",
				reason: "Cannot prepare a bounded consultation. Use peer review with selected evidence.",
			};
		const bound: BoundPeerReviewRequest = { ...packet, peer: selected.peer, thinkingLevel: selected.thinkingLevel };
		const admitted = { request: bound, lead: selected.lead, model: selected.model };
		const reviews = runtime.journal.read();
		const keyFor = (content: BoundPeerReviewRequest) => {
			const contentId = sha256Json({
				content,
				scope: context.scope,
				lead: admitted.lead,
				...(settings.model !== undefined || settings.thinkingLevel !== undefined
					? { advisor: { model: settings.model, thinkingLevel: settings.thinkingLevel } }
					: {}),
			});
			return scopedReviewId(reviews, contentId, operationCwd, captureOpts.operationCwd === undefined);
		};
		let key = keyFor({
			...peerReviewMaterial(bound),
			...(bound.selection === "stronger" && { selection: bound.selection }),
			peer: bound.peer,
			thinkingLevel: bound.thinkingLevel,
		});
		// Older journals hashed the caller's field order and explicit defaults. Keep their exact retries recoverable.
		if (reviews.length && !reviews.some((record) => record.key === key)) {
			const { recover: _recover, cwd: _cwd, scope: _scope, ...original } = bound;
			const legacy = keyFor(original);
			if (reviews.some((record) => record.key === legacy)) key = legacy;
		}
		const projectReviews = reviews.filter(
			(record) =>
				sameReviewCheckout(record.operationCwd, operationCwd) ||
				(!record.operationCwd && captureOpts.operationCwd === undefined),
		);
		const reviewLoop = summarizePeerReviewLoop(projectReviews, context.scope, bound.stage, bound.newlyModifiedFiles);
		const prior = reviews.find((record) => record.key === key);
		const running = this.runningOnBranch(key, runtime);
		if (running) {
			const result = await awaitWithSignal(running, signal);
			await context.assertCurrent();
			const failure = checkSelection();
			if (failure) return { status: "unavailable", reason: failure };
			return this.replay(runtime, result);
		}
		const unpublished = this.retainedOnBranch(key, runtime);
		if (unpublished) {
			if (!prior || sha256Json(prior.scope) !== sha256Json(unpublished.receipt.scope))
				return { status: "unavailable", reason: "The retained review's branch receipt is unavailable." };
			if (!bound.recover)
				return {
					status: "unavailable",
					reviewId: key,
					replayed: true,
					reason:
						"A completed review is retained in memory because its receipt could not be saved. Fix storage and use peer recover_result without another model call.",
					retainedReview: unpublished.result.review,
				};
			return this.recoverRetained(
				runtime,
				unpublished,
				"Recover the retained peer result after fixing storage.",
				signal,
			);
		}
		const saved = prior && this.savedConsultation(runtime, prior);
		if (saved instanceof Error) return { status: "unavailable", reason: saved.message, reviewId: key };
		if (saved)
			return {
				status: "unavailable",
				reviewId: key,
				replayed: true,
				reason:
					"This paid review was saved before publication stopped. Use peer recover_result with this reviewId.",
			};
		if (prior && !(bound.recover && prior.outcome !== "reviewed")) {
			await context.assertCurrent();
			const failure = checkSelection();
			if (failure) return { status: "unavailable", reason: failure };
			const cached = this.cachedOnBranch(key, runtime);
			return cached
				? this.replay(runtime, cached)
				: {
						status: "unavailable",
						reviewId: key,
						replayed: true,
						reason: `Peer ${prior.outcome} receipt retained: ${prior.summary}. Inspect peer status. Recover only an unavailable review after addressing its cause; changed evidence needs a new review.`,
					};
		}
		if (this.unpublished.size + this.running.size >= 32)
			return {
				status: "unavailable",
				reason: "Peer capacity is occupied by active or unsaved reviews; recover them first.",
			};
		const protectedIds = this.protectedReviewIds(runtime);
		for (const record of reviews)
			if (record.outcome === "pending" && !protectedIds.has(record.key) && this.savedConsultation(runtime, record))
				protectedIds.add(record.key);
		let open: ReadonlyMap<string, string> | undefined;
		try {
			// Reconcile before reserving a key, so an evicted report cannot be mistaken for this new attempt.
			open = this.reconcileVerification(runtime)?.openPeerReports();
			if (bound.stage === "delivery") {
				const blocker = deliveryBlocker(reviews, context.scope, operationCwd, key, protectedIds, open);
				if (blocker) return { status: "unavailable", ...blocker };
			}
		} catch (error) {
			return {
				status: "unavailable",
				reason: `Peer verification registration reconciliation failed: ${error instanceof Error ? error.message : String(error)}.`,
			};
		}
		const sessionBinding = bindPeerSession(operationCwd, admitted.model);
		const pending: PeerReviewReceipt = {
			key,
			sessionBinding,
			scope: context.scope,
			...(openingEntryId ? { openingEntryId } : {}),
			stage: bound.stage,
			outcome: "pending",
			...(operationCwd !== undefined ? { operationCwd } : {}),
			peer: bound.peer,
			thinkingLevel: bound.thinkingLevel,
			summary: "Review is pending; no validation.",
			limitations: [],
			findings: [],
		};
		const pendingEntryId = this.recordReceipt(runtime, pending, open, protectedIds);
		const settingsAbort = new AbortController();
		const unsubscribe = this.deps.subscribeAdvisorSettings(() => {
			if (this.deps.getAdvisorSettings().revision !== settings.revision)
				settingsAbort.abort("Peer settings changed.");
		});
		if (this.deps.getAdvisorSettings().revision !== settings.revision) settingsAbort.abort("Peer settings changed.");
		const reviewSignal = signal ? AbortSignal.any([signal, settingsAbort.signal]) : settingsAbort.signal;
		const reservation = Promise.withResolvers<PeerReviewResult>();
		this.running.set(pendingEntryId, { key, promise: reservation.promise });
		const retainUnavailable = (
			reason: string,
			result: PeerReviewResult,
			paidReviewed?: Extract<PeerReviewResult, { status: "reviewed" }>,
		): PeerReviewResult => {
			if (paidReviewed) {
				this.unpublished.set(pendingEntryId, {
					pendingEntryId,
					receipt: pending,
					result: { ...paidReviewed, usage: undefined },
					staleReason: reason,
				});
			}
			return {
				status: "unavailable",
				reviewId: key,
				reason,
				...(paidReviewed ? { retainedReview: paidReviewed.review } : {}),
				...usageFields(result),
			};
		};
		const execute = async (): Promise<PeerReviewResult> => {
			const { result, paidReviewed } = await this.executeReview(
				{ sessions: runtime.sessions, binding: sessionBinding, reviewId: key },
				admitted,
				checkSelection,
				context.assertCurrent,
				context.objective,
				reviewSignal,
				reviewLoop,
			);
			try {
				await context.assertCurrent();
			} catch (error) {
				// Paid usage and any grounded review belong to this invocation even if the branch or candidate drifted.
				const reason = error instanceof Error ? error.message.slice(0, 1000) : "Peer result is stale";
				return retainUnavailable(reason, result, paidReviewed);
			}
			const failure = checkSelection();
			if (failure) {
				if (paidReviewed) return this.publishResult(key, pending, paidReviewed, runtime, pendingEntryId, failure);
				try {
					this.recordReceipt(runtime, { ...pending, outcome: "unavailable", summary: failure.slice(0, 2000) });
				} catch (error) {
					return retainUnavailable(
						`${failure} Could not record the attempt: ${error instanceof Error ? error.message : String(error)}`.slice(
							0,
							1000,
						),
						result,
					);
				}
				return retainUnavailable(failure, result);
			}
			if (result.status === "unavailable" && paidReviewed) {
				return retainUnavailable(result.reason, result, paidReviewed);
			}
			return this.publishResult(key, pending, result, runtime, pendingEntryId);
		};
		void execute().then(reservation.resolve, reservation.reject);
		try {
			return await reservation.promise;
		} finally {
			try {
				unsubscribe();
			} finally {
				this.running.delete(pendingEntryId);
			}
		}
	}

	/** A failed receipt write must leave the registration marker in place for replay. */
	private registerVerification(
		runtime: PeerRuntime,
		verification: PeerVerification,
		receipt: PeerReviewReceipt,
	): void {
		const { key, stage, findings, limitations } = receipt;
		const reportId = peerReportId(key);
		const groups = peerReportObligationGroups(findings, limitations, stage, key);
		verification.requireReport(reportId, groups, receipt.operationCwd);
		this.recordReceipt(runtime, { ...receipt, verificationRecorded: true });
		verification.releaseReport(reportId);
	}

	private reviewedReceipt(
		pending: PeerReviewReceipt,
		review: PeerReport,
		reviewerSession: ReviewerSession,
		staleReason?: string,
	): PeerReviewReceipt {
		return {
			...pending,
			outcome: "reviewed",
			summary: review.summary,
			verdict: review.verdict,
			findings: review.findings,
			limitations: review.limitations,
			reviewerSession,
			verificationRecorded: !requiresVerification(pending.stage, review),
			...(staleReason ? { staleReason: staleReason.slice(0, 1000) } : {}),
		};
	}

	/** Persist the complete report before attempting semantic obligation publication. */
	private publishResult(
		key: string,
		pending: PeerReviewReceipt,
		result: PeerReviewResult,
		runtime: PeerRuntime,
		pendingEntryId: string,
		staleReason?: string,
	): PeerReviewResult {
		const reviewed = result.status === "reviewed" ? result : undefined;
		const receipt: PeerReviewReceipt =
			result.status === "reviewed"
				? this.reviewedReceipt(pending, result.review, result.reviewerSession, staleReason)
				: { ...pending, outcome: result.status, summary: result.reason };
		let receiptEntryId: string;
		try {
			receiptEntryId = this.recordReceipt(runtime, receipt);
		} catch (error) {
			if (reviewed)
				this.unpublished.set(pendingEntryId, {
					pendingEntryId,
					receipt: pending,
					result: { ...reviewed, usage: undefined },
					staleReason,
				});
			const cause = error instanceof Error ? error.message : String(error);
			const recovery = reviewed
				? "Fix storage and recover the retained review without another model call."
				: "Fix storage and inspect the attempt before retrying.";
			return {
				status: "unavailable",
				reviewId: key,
				reason: `Peer receipt could not be saved: ${cause}. ${recovery}`.slice(0, 1000),
				...(reviewed ? { retainedReview: reviewed.review } : {}),
				...usageFields(result),
			};
		}
		this.unpublished.delete(pendingEntryId);
		if (result.status === "reviewed" && pendingVerification(receipt) && runtime.isSystemOneEnabled()) {
			try {
				const verification = this.reconcileVerification(runtime);
				if (verification) this.registerVerification(runtime, verification, receipt);
			} catch (error) {
				const cause = error instanceof Error ? error.message : String(error);
				const warning = `The review is saved, but verification registration or cleanup needs attention: ${cause}. Fix the cause, inspect peer status, then use peer recover_result for any pending registration.`;
				result = { ...result, verificationWarning: warning.slice(0, 1000) };
			}
		}
		const staleNote =
			staleReason && result.status === "reviewed"
				? `${staleReason} The returned review was retained as historical advice and cannot satisfy completion.${result.verificationWarning ? ` ${result.verificationWarning}` : ""}`
				: undefined;
		const recorded: PeerReviewResult =
			staleNote && result.status === "reviewed"
				? {
						status: "unavailable",
						reviewId: key,
						reason: staleNote.slice(0, 1000),
						retainedReview: result.review,
						...usageFields(result),
					}
				: { ...result, reviewId: key };
		this.results.set(receiptEntryId, { key, result: { ...recorded, usage: undefined } });
		while (this.results.size > 32) this.results.delete(this.results.keys().next().value!);
		return recorded;
	}

	private async executeReview(
		session: { sessions: PeerSessionStore; binding: PeerSessionBinding; reviewId: string },
		admitted: PeerAdmission,
		checkSelection: () => string | undefined,
		verificationFence: () => Promise<void>,
		objective: unknown,
		signal?: AbortSignal,
		reviewLoop?: PeerReviewLoopSummary,
	): Promise<{ result: PeerReviewResult; paidReviewed?: Extract<PeerReviewResult, { status: "reviewed" }> }> {
		let usage: Usage | undefined;
		let paidPeer: ReviewedPeerResult["peer"] | undefined;
		let paidReviewed: Extract<PeerReviewResult, { status: "reviewed" }> | undefined;
		try {
			const { request: input, lead, model: peer } = admitted;
			const selection = input.selection ?? "independent";
			const guard = () => {
				signal?.throwIfAborted();
				const failure = checkSelection();
				if (failure) throw new Error(failure);
			};
			guard();
			let strength: { source: "system_one_task_judgment"; confidence: number } | undefined;
			let judge: RouteChoiceJudge | undefined;
			if (selection === "stronger") {
				judge = this.deps.getJudge();
				if (!judge) throw new Error("System One is unavailable; stronger peer selection cannot be judged");
				strength = await assessPeerStrength(judge, lead, peer, input, signal);
			}
			const checkAdmission = () => {
				guard();
				if (selection === "stronger" && this.deps.getJudge() !== judge)
					throw new Error("System One binding changed. The peer strength judgment is stale.");
			};
			const recheck = async (): Promise<void> => {
				await verificationFence();
				checkAdmission();
			};
			const payload = peerSnapshot(input, objective, reviewLoop);
			paidPeer = { ref: formatModelRef(peer), thinkingLevel: input.thinkingLevel };
			const { grounded, reviewerSession, historyWarning } = await consultPeer(session.sessions, {
				reviewId: session.reviewId,
				binding: session.binding,
				model: peer,
				thinkingLevel: input.thinkingLevel,
				request: payload,
				signal,
				recheck,
				guard: checkAdmission,
				complete: async (options) => {
					const completion = await this.deps.runCompletion(options);
					usage = completion.usage;
					return completion;
				},
			});
			const requestSha256 = sha256Hex(payload);
			const reviewed: ReviewedPeerResult = {
				status: "reviewed",
				validation: "peer_review_only",
				leadMustResolve: requiresVerification(input.stage, grounded.report),
				lead: { ref: formatModelRef(lead.model), thinkingLevel: lead.thinkingLevel },
				peer: { ref: formatModelRef(peer), thinkingLevel: input.thinkingLevel },
				stage: input.stage,
				requestSha256,
				reviewerSession,
				...(historyWarning ? { historyWarning } : {}),
				review: grounded.report,
				...(reviewLoop ? { reviewLoop: finalizePeerReviewLoop(reviewLoop, grounded.report.verdict) } : {}),
				...(grounded.dropped.length > 0 ? { droppedFindings: grounded.dropped } : {}),
				usage,
			};
			if (selection === "stronger") {
				if (!strength) throw new Error("Stronger review completed without its strength judgment");
				paidReviewed = { ...reviewed, selection, strength };
			} else {
				paidReviewed = { ...reviewed, selection };
			}
			await recheck();
			return { result: paidReviewed, paidReviewed };
		} catch (error) {
			return {
				result: {
					status: "unavailable",
					reason: signal?.aborted
						? "Peer review cancelled"
						: error instanceof Error
							? error.message.slice(0, 1000)
							: "Peer review failed",
					...(paidReviewed ? { retainedReview: paidReviewed.review } : {}),
					...(usage ? { usage, ...(paidPeer ? { peer: paidPeer } : {}) } : {}),
				},
				...(paidReviewed ? { paidReviewed } : {}),
			};
		}
	}
}
