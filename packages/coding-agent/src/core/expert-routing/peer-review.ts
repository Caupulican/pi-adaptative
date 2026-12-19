import type { Api, Model, Usage } from "@caupulican/pi-ai";
import { Value } from "typebox/value";
import type { ThinkingLevel } from "../../kernel/index.ts";
import type { IsolatedCompletionOptions, IsolatedCompletionResult } from "../../kernel/isolated-completion.ts";
import { awaitWithSignal } from "../../kernel/preflight.ts";
import { sha256Hex, sha256Json } from "../../kernel/utils/sha256.ts";
import {
	finalizePeerReviewLoop,
	PEER_PLAN_GUIDANCE,
	type PeerReviewLoopSummary,
	summarizePeerReviewLoop,
} from "../delegation/review-loop.ts";
import { formatModelRef } from "../models/model-identity.ts";
import { isSha256Hex } from "../util/value-guards.ts";
import {
	PeerReviewAttempts,
	type PeerReviewRun,
	type RetainedPeerReview,
	retainedPeerReport,
} from "./peer-review-attempts.ts";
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
	type PeerReviewReceipt,
	type PeerReviewScope,
	pendingVerification,
	requiresVerification,
	sameObjective,
	samePeerAttempt,
	sameReviewCheckout,
	scopedReviewId,
} from "./peer-review-journal.ts";
import {
	type PeerReviewOptions,
	PeerReviewSelection,
	type PeerSelection,
	type PeerSelectionSource,
} from "./peer-review-selection.ts";
import { bindPeerSession, consultPeer, peerReviewMaterial, peerSnapshot } from "./peer-review-session.ts";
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
export const DEFAULT_PEER_PLAN_TIMEOUT_MS = 180_000;
export const DEFAULT_PEER_DELIVERY_TIMEOUT_MS = 240_000;

export type PeerReviewResult = (
	| {
			status: "unavailable";
			reason: string;
			usage?: Usage;
			peer?: ReviewedPeerResult["peer"];
			retainedReview?: PeerReport;
	  }
	| {
			status: "pending";
			reviewId: string;
			nextAction: string;
	  }
	| (ReviewedPeerResult & { selection: "independent" })
	| (ReviewedPeerResult & {
			selection: "stronger";
			strength: { source: "system_one_task_judgment"; confidence: number };
	  })
) & { reviewId?: string; replayed?: true };

const PENDING_NEXT_ACTION =
	"Peer review is still running in the background. Call peer status or repeat this exact request to collect the result once complete.";

function waitWithDeadline<T>(
	promise: Promise<T>,
	waitMs: number | undefined,
	signal: AbortSignal | undefined,
): Promise<{ done: true; value: T } | { done: false }> {
	if (waitMs === undefined) return awaitWithSignal(promise, signal).then((value) => ({ done: true as const, value }));
	if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			cleanup();
			resolve({ done: false });
		}, waitMs);
		const onAbort = () => {
			cleanup();
			reject(signal?.reason ?? new Error("Aborted"));
		};
		const cleanup = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				cleanup();
				resolve({ done: true, value });
			},
			(error) => {
				cleanup();
				reject(error);
			},
		);
	});
}

const UNRESOLVED_ATTEMPT =
	"No saved report was found. Inspect peer status and wait for any active review. Use dispose_attempt only after confirming the attempt is inactive.";

function usageFields(result: PeerReviewResult) {
	return "usage" in result && result.usage
		? { usage: result.usage, ...("peer" in result && result.peer ? { peer: result.peer } : {}) }
		: {};
}

/** Owns admission and review evidence; the foreground remains responsible for execution and checks. */
export class PeerReviewController {
	private readonly deps: PeerReviewDependencies;
	private readonly selection: PeerReviewSelection;
	private readonly attempts = new PeerReviewAttempts();

	constructor(deps: PeerReviewDependencies) {
		this.deps = deps;
		this.selection = new PeerReviewSelection(deps);
	}

	/** A replay repeats the assessment, while the receiving lane owns its current resolution state. */
	private replay(runtime: PeerRuntime, expected: PeerReviewReceipt, result: PeerReviewResult): PeerReviewResult {
		const latest = runtime.journal.read().find((record) => record.key === expected.key);
		if (
			!latest ||
			!samePeerAttempt(expected, latest) ||
			(result.status === "reviewed" && latest.outcome !== "reviewed")
		)
			return {
				status: "unavailable",
				reason: "The peer attempt or its owning branch changed.",
				reviewId: expected.key,
			};
		const replayed = { ...result, usage: undefined, replayed: true as const };
		if (replayed.status === "reviewed" && replayed.leadMustResolve) {
			replayed.leadMustResolve = this.reviewStates([latest]).pendingReviewIds.length > 0;
		}
		return replayed;
	}

	private recordReceipt(
		runtime: PeerRuntime,
		receipt: PeerReviewReceipt,
		open?: ReadonlyMap<string, string>,
		protectedIds = this.attempts.protectedIds(runtime),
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

	/** Inspect each attempt once so the visible status and delivery obligations agree. */
	private reviewStates(reviews: readonly PeerReviewReceipt[]) {
		const runtime = this.deps.runtime;
		const pendingReviewIds: string[] = [];
		if (!runtime) return { states: [], pendingReviewIds };
		const open = this.verification?.openPeerReports();
		const states = reviews.map((record) => {
			const attempt = this.attempts.resolve(runtime, record);
			const retained = retainedPeerReport(attempt);
			const pending =
				attempt.phase === "unreadable"
					? record.stage === "delivery"
					: retained
						? requiresVerification(record.stage, retained)
						: deliveryNeedsAttention(record, open);
			if (pending) pendingReviewIds.push(record.key);
			return { record, attempt, retained, pending };
		});
		return { states, pendingReviewIds };
	}

	pendingForOpening(openingEntryId: string): readonly string[] {
		const runtime = this.deps.runtime;
		if (!runtime) return [];
		const owned = runtime.journal.read().filter((review) => review.openingEntryId === openingEntryId);
		return owned.length ? this.reviewStates(owned).pendingReviewIds : [];
	}

	status() {
		const { revision: _revision, ...configuration } = this.deps.getAdvisorSettings();
		const runtime = this.deps.runtime;
		const { states, pendingReviewIds } = this.reviewStates(runtime?.journal.read() ?? []);
		const recoveryErrors = states.flatMap(({ record, attempt }) =>
			attempt.phase === "unreadable" ? [{ reviewId: record.key, reason: attempt.error.message }] : [],
		);
		const retainedReviews = states.flatMap(({ record, retained }) =>
			retained ? [{ reviewId: record.key, review: retained }] : [],
		);
		return {
			status: "advisor" as const,
			configuration,
			pendingReviewIds,
			// The journal's private key field is masked as credential content in tool results.
			reviews: states.map(({ record: { key, sessionBinding: _binding, ...review }, attempt, pending }) => ({
				reviewId: key,
				...review,
				attemptState: attempt.phase,
				...(attempt.phase === "registration_pending"
					? { nextAction: "Fix the registration failure and use peer recover_result with this reviewId." }
					: {}),
				...(attempt.phase === "unresolved" ? { nextAction: UNRESOLVED_ATTEMPT } : {}),
				...(review.stage === "delivery" && review.outcome === "reviewed" ? { settled: !pending } : {}),
			})),
			capacity: this.attempts.capacity,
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
		try {
			const prior = runtime.journal.read().find((receipt) => receipt.key === reviewId);
			const local = prior && this.attempts.local(runtime, prior);
			if (local?.phase === "retained") return this.recoverRetained(runtime, local, reason, signal);
			if (local) throw new Error("This peer attempt is still active.");
			return await this.withCurrentRecord(runtime, reviewId, "recovery", signal, (record) => {
				const saved = this.attempts.resolve(runtime, record);
				if (saved.phase === "unreadable") throw saved.error;
				if (saved.phase === "unresolved") throw new Error(UNRESOLVED_ATTEMPT);
				if (saved.phase === "retained" && saved.source === "storage") {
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
				if (saved.phase !== "registration_pending")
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
		return this.attempts.run(held, async (run) => {
			try {
				return await this.withCurrentRecord(runtime, reviewId, "recovery", signal, (_record, scope) => {
					return this.publishResult(
						runtime,
						run,
						held.result,
						held.staleReason ??
							(!sameObjective(held.receipt.scope, scope) ? "The original objective changed." : undefined),
						reason.trim(),
					);
				});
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
		});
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
		const reviews = runtime.journal.unchangedReviews(record, `Peer report changed during ${operation}.`);
		return apply(record, context.scope, reviews);
	}

	/** Frees only a failed attempt's capacity; its outcome never becomes a completed review. */
	async disposeAttempt(reviewId: string, reason: string, signal?: AbortSignal) {
		const runtime = this.deps.runtime;
		if (!runtime?.isRoot()) throw new Error("Only the root may dispose a peer attempt.");
		if (!reason.trim() || reason.length > 4000) throw new Error("Attempt disposition requires a bounded reason.");
		return this.withCurrentRecord(runtime, reviewId, "disposition", signal, (record, scope) => {
			if (record.outcome === "reviewed" || record.findings.length > 0 || record.limitations.length > 0)
				throw new Error("Only pending or unavailable attempts without reviewed findings can be disposed.");
			const attempt = this.attempts.resolve(runtime, record);
			if (attempt.phase === "unreadable") throw attempt.error;
			if (attempt.phase === "retained")
				throw new Error(
					"This attempt has a retained review. Fix storage and recover it without another model call.",
				);
			if (attempt.phase === "disposed") throw new Error("This peer attempt was already disposed.");
			if (attempt.phase !== "unresolved" && attempt.phase !== "unavailable")
				throw new Error("An active peer attempt cannot be disposed.");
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
		for (const review of objectiveReviews) {
			if (review.outcome !== "pending") continue;
			const attempt = this.attempts.resolve(runtime, review);
			if (attempt.phase === "unreadable") return refused(attempt.error.message);
			if (attempt.phase === "retained" || attempt.phase === "recovering")
				return refused("Recover the retained peer result before completing this objective.");
			if (onCandidate(review) && attempt.phase !== "disposed")
				return refused(attempt.phase === "unresolved" ? UNRESOLVED_ATTEMPT : "Wait for the active peer review.");
		}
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
			runtime.isSystemOneEnabled()
				? this.verification?.status().obligations.length !== 0
				: objectiveReviews.some((review) => deliveryNeedsAttention(review))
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

	async consult(input: PeerConsultation = {}, signal?: AbortSignal, waitMs?: number): Promise<PeerReviewResult> {
		if (!Value.Check(peerConsultationSchema, input) || (input.question !== undefined && !input.question.trim()))
			return {
				status: "unavailable",
				reason: "Consult accepts only an optional nonblank question and recover flag.",
			};
		const result = await this.submit({ consultation: input }, signal, waitMs);
		if (result.status !== "reviewed" || result.review.verdict !== "insufficient_evidence") return result;
		return {
			// A bounded Code Mode result can end halfway through the report.
			nextAction: `Insufficient evidence. Inspect the missing proof locally before another review. ${PEER_PLAN_GUIDANCE}`,
			...result,
		};
	}

	async review(request: PeerReviewRequest, signal?: AbortSignal, waitMs?: number): Promise<PeerReviewResult> {
		if (!Value.Check(peerReviewRequestSchema, request))
			return { status: "unavailable", reason: "Invalid or oversized peer review request" };
		return this.submit({ request }, signal, waitMs);
	}

	/** Both entry points reserve, charge, replay and publish through the same branch journal. */
	private async submit(
		input: { request: PeerReviewRequest; consultation?: never } | { consultation: PeerConsultation; request?: never },
		signal?: AbortSignal,
		waitMs?: number,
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
		const attempt = prior && this.attempts.resolve(runtime, prior);
		if (attempt && "promise" in attempt) {
			const waited = await waitWithDeadline(attempt.promise, waitMs, signal);
			if (!waited.done) return { status: "pending", reviewId: key, nextAction: PENDING_NEXT_ACTION };
			await context.assertCurrent();
			const failure = checkSelection();
			if (failure) return { status: "unavailable", reason: failure };
			return this.replay(runtime, attempt.receipt, waited.value);
		}
		if (attempt?.phase === "unreadable")
			return { status: "unavailable", reason: attempt.error.message, reviewId: key };
		if (attempt?.phase === "unresolved")
			return { status: "unavailable", reason: UNRESOLVED_ATTEMPT, reviewId: key, replayed: true };
		if (attempt?.phase === "retained") {
			if (attempt.source === "storage")
				return {
					status: "unavailable",
					reviewId: key,
					replayed: true,
					reason:
						"This paid review was saved before publication stopped. Use peer recover_result with this reviewId.",
				};
			if (!bound.recover)
				return {
					status: "unavailable",
					reviewId: key,
					replayed: true,
					reason:
						"A completed review is retained in memory because its receipt could not be saved. Fix storage and use peer recover_result without another model call.",
					retainedReview: attempt.result.review,
				};
			return this.recoverRetained(
				runtime,
				attempt,
				"Recover the retained peer result after fixing storage.",
				signal,
			);
		}
		const retry = bound.recover && (attempt?.phase === "unavailable" || attempt?.phase === "disposed");
		if (prior && !retry) {
			await context.assertCurrent();
			const failure = checkSelection();
			if (failure) return { status: "unavailable", reason: failure };
			const cached = this.attempts.cached(runtime, prior);
			return cached
				? this.replay(runtime, prior, cached)
				: {
						status: "unavailable",
						reviewId: key,
						replayed: true,
						reason: `Peer ${prior.outcome} receipt retained: ${prior.summary}. Inspect peer status. Recover only an unavailable review after addressing its cause; changed evidence needs a new review.`,
					};
		}
		if (this.attempts.full)
			return {
				status: "unavailable",
				reason: "Peer capacity is occupied by active or unsaved reviews; recover them first.",
			};
		const protectedIds = this.attempts.protectedIds(runtime, reviews);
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
		const timeoutMs =
			settings.timeoutMs ??
			(bound.stage === "delivery" ? DEFAULT_PEER_DELIVERY_TIMEOUT_MS : DEFAULT_PEER_PLAN_TIMEOUT_MS);
		const foregroundAbort = waitMs !== undefined ? new AbortController() : undefined;
		let foregroundDetached = false;
		const onForegroundAbort = () => {
			if (!foregroundDetached) foregroundAbort?.abort(signal?.reason);
		};
		if (foregroundAbort && signal) {
			if (signal.aborted) foregroundAbort.abort(signal.reason);
			else signal.addEventListener("abort", onForegroundAbort, { once: true });
		}
		const run = this.attempts.start({ pendingEntryId, receipt: pending }, async (run) => {
			const settingsAbort = new AbortController();
			const timeoutSignal = AbortSignal.timeout(timeoutMs);
			const checkRevision = () => {
				if (this.deps.getAdvisorSettings().revision !== settings.revision)
					settingsAbort.abort("Peer settings changed.");
			};
			const unsubscribe = this.deps.subscribeAdvisorSettings(checkRevision);
			try {
				checkRevision();
				const cancelSignal = foregroundAbort ? foregroundAbort.signal : signal;
				const reviewSignal = cancelSignal
					? AbortSignal.any([cancelSignal, settingsAbort.signal, timeoutSignal])
					: AbortSignal.any([settingsAbort.signal, timeoutSignal]);
				const { result, paidReviewed } = await this.executeReview(
					{
						sessions: runtime.sessions,
						binding: sessionBinding,
						reviewId: key,
						dispatch: () => this.attempts.dispatch(runtime, run),
					},
					admitted,
					checkSelection,
					context.assertCurrent,
					context.objective,
					reviewSignal,
					reviewLoop,
					{ signal: timeoutSignal, timeoutMs },
				);
				try {
					await context.assertCurrent();
				} catch (error) {
					return this.unpublished(
						run,
						paidReviewed ?? result,
						error instanceof Error ? error.message : "Peer result is stale",
					);
				}
				const failure = checkSelection();
				if (failure) {
					return this.publishResult(
						runtime,
						run,
						paidReviewed ?? { status: "unavailable", reason: failure, ...usageFields(result) },
						failure,
					);
				}
				if (result.status === "unavailable" && paidReviewed)
					return this.unpublished(run, paidReviewed, result.reason);
				return this.publishResult(runtime, run, result);
			} finally {
				unsubscribe();
			}
		});
		if (waitMs === undefined) return run.promise;
		run.promise.catch(() => {});
		try {
			const waited = await waitWithDeadline(run.promise, waitMs, signal);
			if (!waited.done) return { status: "pending", reviewId: key, nextAction: PENDING_NEXT_ACTION };
			return waited.value;
		} finally {
			foregroundDetached = true;
			signal?.removeEventListener("abort", onForegroundAbort);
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

	/** Preserve a paid response even when the branch or its receipt changed before publication. */
	private unpublished(
		run: PeerReviewRun,
		result: PeerReviewResult,
		staleReason: string | undefined,
		failure?: string,
	): PeerReviewResult {
		if (result.status === "reviewed") this.attempts.retain(run, result, staleReason?.slice(0, 1000));
		return {
			status: "unavailable",
			reviewId: run.receipt.key,
			reason: (failure ?? staleReason ?? "Peer result is stale").slice(0, 1000),
			...(result.status === "reviewed" ? { retainedReview: result.review } : {}),
			...usageFields(result),
		};
	}

	/** Persist the complete report before attempting semantic obligation publication. */
	private publishResult(
		runtime: PeerRuntime,
		run: PeerReviewRun,
		result: PeerReviewResult,
		staleReason?: string,
		recoveryNote?: string,
	): PeerReviewResult {
		try {
			this.attempts.assertCurrent(runtime, run);
		} catch (error) {
			return this.unpublished(run, result, error instanceof Error ? error.message : "Peer result is stale");
		}
		const { key } = run.receipt;
		const pending = recoveryNote ? { ...run.receipt, recoveryNote } : run.receipt;
		const reviewed = result.status === "reviewed" ? result : undefined;
		if (result.status === "pending") return result;
		const receipt: PeerReviewReceipt =
			result.status === "reviewed"
				? this.reviewedReceipt(pending, result.review, result.reviewerSession, staleReason)
				: { ...pending, outcome: result.status, summary: result.reason };
		let receiptEntryId: string;
		try {
			receiptEntryId = this.recordReceipt(runtime, receipt);
		} catch (error) {
			const cause = error instanceof Error ? error.message : String(error);
			const recovery = reviewed
				? "Fix storage and recover the retained review without another model call."
				: "Fix storage and inspect the attempt before retrying.";
			return this.unpublished(run, result, staleReason, `Peer receipt could not be saved: ${cause}. ${recovery}`);
		}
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
		this.attempts.published(run, receiptEntryId, recorded);
		return recorded;
	}

	private async executeReview(
		session: { sessions: PeerSessionStore; binding: PeerSessionBinding; reviewId: string; dispatch(): void },
		admitted: PeerAdmission,
		checkSelection: () => string | undefined,
		verificationFence: () => Promise<void>,
		objective: unknown,
		signal?: AbortSignal,
		reviewLoop?: PeerReviewLoopSummary,
		timeout?: { signal: AbortSignal; timeoutMs: number },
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
					session.dispatch();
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
					reason: timeout?.signal.aborted
						? `Peer review timed out after ${timeout.timeoutMs}ms`
						: signal?.aborted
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
