/**
 * Post-turn answer claim verification, owner and worker unsettled-item queues, owner follow-up recording, and
 * goal-completion owner decisions. The judgments themselves (claim checks, code-duplicate review, the System One and
 * stronger-model ladder) are the session's `SettlementJudges`.
 */

import { isDecisivelyTrue } from "../kernel/decision/noul.ts";
import { createCustomMessage } from "../kernel/messages.ts";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import type { AgentMessage } from "../kernel/types.ts";
import type { IsolatedCompletionOptions, IsolatedCompletionResult } from "./agent-session-contracts.ts";
import { isActiveLaneStatus, type LaneRecord } from "./autonomy/lane-tracker.ts";
import type { ArtifactStore } from "./context/context-artifacts.ts";
import { isWorkerReceiptAnchorCurrent } from "./delegation/worker-receipt-origin.ts";
import { noteClaimContradiction } from "./execution/metacognitive-delivery.ts";
import type { ExtensionUIContext } from "./extensions/index.ts";
import type { ForegroundRecoveryController, ForegroundSubmissionLease } from "./foreground-recovery-controller.ts";
import {
	type GoalCompletionOwnerDecisionInput,
	resolveGoalCompletionOwnerDecision,
} from "./goals/goal-completion-owner-decision.ts";
import type { GoalState } from "./goals/goal-state.ts";
import type { ModelRouterController } from "./model-router-controller.ts";
import { WORKER_RECEIPTS_CUSTOM_TYPE, type WorkWindowEntry, workUnitWindow } from "./orchestration/work-units.ts";
import { decodeWorkerReceiptPublication } from "./orchestration/worker-receipt-publication.ts";
import { recordLessonCandidate } from "./proof/lesson-candidates.ts";
import type { SessionImageStore } from "./storage/session-image-store.ts";
import {
	type AnswerClaimChecker,
	assistantAnswerText,
	type ClaimFinding,
	type ClaimReceiptEvent,
} from "./system-one/claim-delivery.ts";
import {
	claimEventMessages,
	delegatedLaneIds,
	type HeldClaim,
	HeldClaims,
	lanesInFlight,
} from "./system-one/claim-hold.ts";
import type { CodeDuplicateReviewer, FileLister } from "./system-one/code-duplicates.ts";
import type { SystemOneController } from "./system-one/controller.ts";
import {
	appendUnsettledWorkerFollowUps,
	consultMessage,
	groundConsultAnswer,
	OWNER_QUESTION_CONSULT_PROMPT,
	type OwnerQuestionConsult,
	ownerFollowUpBytes,
	ownerFollowUpPath,
	parseConsultReply,
	sessionOwnerFollowUpWriter,
} from "./system-one/owner-question-routing.ts";
import { SettlementJudges } from "./system-one/settlement-judges.ts";
import { RESERVED_DECISION_KINDS } from "./system-one/unsettled-ladder.ts";
import type { RunAuthorizationScope } from "./turn-origin.ts";
import { resolveTurnMessages } from "./turn-window.ts";

export interface SessionUnsettledLadderControllerDeps {
	getSessionManager(): SessionManager;
	getAgentDir(): string;
	keepsOwnerFollowUps(): boolean;
	isHandoff(): boolean;
	getLastUserRequest(): string;
	getMessages(): readonly AgentMessage[];
	getSystemOneController(): SystemOneController | undefined;
	resolveExpensiveModel(): ReturnType<ModelRouterController["resolveExpensiveModel"]>;
	runIsolatedCompletion(opts: IsolatedCompletionOptions): Promise<IsolatedCompletionResult>;
	settleLatestOwnerPolicy(signal?: AbortSignal): Promise<void>;
	getGoalStateSnapshot(): GoalState | undefined;
	/** The session's lane records; read only while a claim waits on delegated work. */
	getLaneRecords(): readonly Pick<LaneRecord, "laneId" | "status">[];
	getExtensionUIContext(): ExtensionUIContext | undefined;
	getToolArtifactStore(): ArtifactStore;
	getSessionImageStore(): SessionImageStore | undefined;
	sendOwnerItemsMessage(
		items: readonly string[],
		content: string,
		lease: ForegroundSubmissionLease | undefined,
	): Promise<void>;
	emitWarning(message: string): void;
	codeDuplicateFileLister?: FileLister;
}

type RequestScope = Pick<HeldClaim["scope"], "sessionId" | "request">;

function sameRequest(a: RequestScope, b: RequestScope): boolean {
	return a.sessionId === b.sessionId && a.request === b.request;
}

/** Dispatch a fresh correction under the deciding channel. Committed corrections replay from history. */
export function runClaimCorrection(
	foreground: Pick<ForegroundRecoveryController, "runAgentPrompt">,
	correction: string,
	lease: ForegroundSubmissionLease | undefined,
	scope?: RunAuthorizationScope,
	signal?: AbortSignal,
	details?: { openingEntryId?: string; wakeId?: string },
): Promise<void> | undefined {
	if (signal?.aborted || scope?.isAuthorized?.() === false) return;
	const message = createCustomMessage("claim_delivery", correction, true, details, new Date().toISOString());
	noteClaimContradiction(message);
	return foreground.runAgentPrompt(message, lease, signal, undefined, scope?.isAuthorized, scope?.origin);
}

export class SessionUnsettledLadderController {
	private readonly deps: SessionUnsettledLadderControllerDeps;
	/** The session's settlement judges: the same instances judge the root's answers and its workers' reports. */
	readonly judges: SettlementJudges;
	readonly codeDuplicates: CodeDuplicateReviewer;
	readonly answerClaims: AnswerClaimChecker;
	private readonly heldClaims = new HeldClaims();
	private pendingOwnerItems: string[] = [];
	private pendingWorkerItems: (RequestScope & { item: string })[] = [];
	private ownerItemsFlush = Promise.resolve();
	/** Set while a paused goal holds items the owner was told about; its end posts them. */
	private heldForPausedGoal = false;
	private lastAnnouncedFollowUp?: { sessionId: string; bytes: number };
	private followUpReadErrorSessionId?: string;

	constructor(deps: SessionUnsettledLadderControllerDeps) {
		this.deps = deps;
		this.judges = new SettlementJudges({
			getSystemOneController: () => this.deps.getSystemOneController(),
			resolveExpensiveModel: () => this.deps.resolveExpensiveModel(),
			runIsolatedCompletion: (opts) => this.deps.runIsolatedCompletion(opts),
			warn: (message) => this.deps.emitWarning(message),
			lister: this.deps.codeDuplicateFileLister,
		});
		this.codeDuplicates = this.judges.codeDuplicates;
		this.answerClaims = this.judges.answerClaims;
	}

	private requestScope(): RequestScope {
		return { sessionId: this.deps.getSessionManager().getSessionId(), request: this.deps.getLastUserRequest() };
	}

	/**
	 * The correction the turn's answer's delivery claims call for, checked over the turn's claim window. The turn is
	 * found from its opening message ({@link resolveTurnMessages}), so a compaction inside the turn neither hands the
	 * check earlier conversation nor drops what survives of the turn. A turn whose opening never entered the
	 * conversation (its run was closed before it started) has no answer of its own: nothing is checked.
	 *
	 * A claim no receipt backs while a worker this work started is still running is held, not judged: that worker's
	 * receipts are pending evidence. Held claims are judged again here, at the end of the turn a worker's terminal
	 * handoff opens, once none of their workers is in flight.
	 */
	async claimCorrection(turnOpening: AgentMessage, signal?: AbortSignal): Promise<string | undefined> {
		const turnMessages = resolveTurnMessages(this.deps.getSessionManager(), turnOpening, this.deps.getMessages());
		if (turnMessages === undefined) return undefined;
		const window = this.claimWindow(turnOpening, turnMessages);
		const corrections: string[] = [];
		if (this.heldClaims.size) {
			const ready = this.heldClaims.release(this.inFlightLaneIds(), (claim) =>
				sameRequest(claim.scope, window.scope),
			);
			await this.rejudgeClaims(ready, corrections);
			if (!sameRequest(window.scope, this.requestScope())) return undefined;
		}
		const reply = turnMessages.findLast(
			(message) => message.role === "assistant" || message.role === "user" || message.role === "toolResult",
		);
		if (reply?.role === "assistant" && reply.stopReason === "stop") {
			const current = await this.checkAnswerClaims(assistantAnswerText(reply), window, corrections, signal);
			if (current) corrections.push(current);
		}
		return corrections.length > 0 && sameRequest(window.scope, this.requestScope())
			? corrections.join("\n\n")
			: undefined;
	}

	/** The current answer's claims: judged now, except the unbacked ones a running worker may still back. */
	private async checkAnswerClaims(
		finalAnswer: string,
		window: ReturnType<SessionUnsettledLadderController["claimWindow"]>,
		corrections: string[],
		signal?: AbortSignal,
	): Promise<string | undefined> {
		const answers = await this.answerClaims.answers(finalAnswer, window.scope, {
			events: window.events,
			signal,
		});
		if (!answers || !sameRequest(window.scope, this.requestScope())) return undefined;
		let findings = this.answerClaims.judge(answers, window.messages, window.events);
		const unbacked = findings.filter((finding) => finding.verdict === "unsupported");
		// A turn boundary with no persisted opening has no window a later check could rebuild.
		const rebuildable = window.scope.boundary === "work_unit" || window.scope.openingEntryId !== null;
		const lanes = unbacked.length > 0 && rebuildable ? this.pendingDelegatedLanes(window.events) : new Set<string>();
		if (lanes.size > 0) {
			const overflow = this.heldClaims.hold({
				finalAnswer,
				answers,
				scope: window.scope,
				kinds: unbacked.map((finding) => finding.kind),
				lanes,
			});
			await this.rejudgeClaims(overflow, corrections);
			if (!sameRequest(window.scope, this.requestScope())) return undefined;
			findings = findings.filter((finding) => finding.verdict === "contradicted");
		}
		return this.answerClaims.resolve(findings, finalAnswer, window.messages, window.scope);
	}

	private inFlightLaneIds(): Set<string> {
		return new Set(
			this.deps
				.getLaneRecords()
				.filter((record) => isActiveLaneStatus(record.status))
				.map((record) => record.laneId),
		);
	}

	/** The lanes this window's own calls started that can still report; the lane records are read only when it started any. */
	private pendingDelegatedLanes(events: readonly ClaimReceiptEvent[]): Set<string> {
		const started = delegatedLaneIds(events);
		return started.size === 0 ? started : lanesInFlight(started, this.inFlightLaneIds());
	}

	private async rejudgeClaims(claims: readonly HeldClaim[], corrections: string[]): Promise<void> {
		for (const claim of claims) {
			if (!sameRequest(claim.scope, this.requestScope())) return;
			const correction = await this.rejudgeHeldClaim(claim);
			if (correction) corrections.push(correction);
		}
	}

	/** A held claim against the receipts now: System One's reading is kept, only the code comparison runs again. */
	private async rejudgeHeldClaim(claim: HeldClaim): Promise<string | undefined> {
		const manager = this.deps.getSessionManager();
		const work = workUnitWindow(manager, WORKER_RECEIPTS_CUSTOM_TYPE, { from: claim.scope.openingEntryId });
		if (!work) return undefined;
		const events = this.receiptEvents(work.entries);
		const messages = claimEventMessages(events);
		const findings: ClaimFinding[] = this.answerClaims
			.judge(claim.answers, messages, events)
			.filter((finding) => claim.kinds.includes(finding.kind));
		return this.answerClaims.resolve(findings, claim.finalAnswer, messages, claim.scope);
	}

	/**
	 * What an answer's claims are checked against: the current or most recent work unit, boundary to now,
	 * with the receipts of workers accepted during it; the turn alone when no work unit was ever opened.
	 */
	private claimWindow(
		turnOpening: AgentMessage,
		turnMessages: readonly AgentMessage[],
	): {
		messages: readonly AgentMessage[];
		events: readonly ClaimReceiptEvent[];
		scope: HeldClaim["scope"];
	} {
		const manager = this.deps.getSessionManager();
		const opening = manager.getMessageEntryId(turnOpening);
		const work = workUnitWindow(
			manager,
			WORKER_RECEIPTS_CUSTOM_TYPE,
			opening === undefined ? undefined : { turn: opening },
		);
		const scope: HeldClaim["scope"] = {
			...this.requestScope(),
			boundary: work?.workUnit ? "work_unit" : "turn",
			openingEntryId: work?.startEntryId ?? null,
			...(work?.workUnit ? { workUnit: work.workUnit } : {}),
		};
		if (!work)
			return {
				messages: turnMessages,
				events: turnMessages.map((message) => ({ kind: "message", message })),
				scope,
			};
		const events = this.receiptEvents(work.entries);
		const tail: AgentMessage[] = [];
		let unpersistedToolEvidence = false;
		for (const message of turnMessages) {
			if (message.role === "compactionSummary") continue;
			if (manager.getMessageEntryId(message) !== undefined) {
				if (unpersistedToolEvidence)
					throw new Error("Unpersisted claim evidence precedes persisted messages; its branch order is unknown.");
			} else {
				tail.push(message);
				unpersistedToolEvidence ||= message.role === "assistant" || message.role === "toolResult";
			}
		}
		for (const message of tail) events.push({ kind: "message", message });
		return { messages: claimEventMessages(events), events, scope };
	}

	/** The window's messages and the receipts of the workers whose accepted reports it holds, in branch order. */
	private receiptEvents(window: readonly WorkWindowEntry[]): ClaimReceiptEvent[] {
		const manager = this.deps.getSessionManager();
		const events: ClaimReceiptEvent[] = [];
		let malformedPublication = false;
		for (const entry of window) {
			if (entry.kind === "message") events.push(entry);
			else {
				const publication = decodeWorkerReceiptPublication(entry.data);
				if (publication && isWorkerReceiptAnchorCurrent(manager, publication.origin, entry.entryId))
					events.push({
						kind: "worker",
						entryId: entry.entryId,
						receipts: publication.receipts,
						identity: { id: publication.receiptId, signature: JSON.stringify(publication) },
					});
				else {
					malformedPublication ||= Boolean(
						entry.data && typeof entry.data === "object" && "version" in entry.data && entry.data.version === 2,
					);
					this.deps.emitWarning(
						`Worker receipt ${entry.entryId} is malformed or lacks final acceptance identity; its evidence is unavailable.`,
					);
				}
			}
		}
		if (malformedPublication) {
			// A corrupt v2 row may be a conflicting copy of a valid identity. Do not let
			// skipping it leave the surviving copy authoritative.
			for (let index = events.length - 1; index >= 0; index--)
				if (events[index]?.kind === "worker") events.splice(index, 1);
		}
		return events;
	}

	/**
	 * A stronger model settles a handed-off owner question only on a basis the owner's request states,
	 * and System One checks that basis before the agent may use the answer.
	 */
	async consultStrongerModel(input: {
		question: string;
		request: string;
		signal?: AbortSignal;
	}): Promise<OwnerQuestionConsult | undefined> {
		const reply = await this.judges.consultExpensiveModel({
			systemPrompt: OWNER_QUESTION_CONSULT_PROMPT,
			message: consultMessage(input),
			laneKind: "owner-question-consult",
			...(input.signal ? { signal: input.signal } : {}),
		});
		const consult = typeof reply === "object" ? parseConsultReply(reply.text, reply.ref) : undefined;
		if (consult?.kind !== "answered") return consult;
		return groundConsultAnswer(this.deps.getSystemOneController(), { consult, ...input });
	}

	/** Both in-process and managed worker reports retain their unknowns for parent review. */
	queueWorkerUnsettled(items: readonly string[]): undefined {
		const owner = this.requestScope();
		for (const item of items) {
			if (!this.pendingWorkerItems.some((entry) => entry.item === item && sameRequest(entry, owner)))
				this.pendingWorkerItems.push({ item, ...owner });
		}
		return undefined;
	}

	announceOwnerFollowUpsWhenPresent(): void {
		if (!this.deps.keepsOwnerFollowUps() || this.deps.isHandoff()) return;
		const sessionId = this.deps.getSessionManager().getSessionId();
		const path = ownerFollowUpPath(this.deps.getAgentDir(), sessionId);
		let bytes: number;
		try {
			bytes = ownerFollowUpBytes(path);
			this.followUpReadErrorSessionId = undefined;
		} catch (error) {
			if (this.followUpReadErrorSessionId !== sessionId) {
				this.followUpReadErrorSessionId = sessionId;
				this.deps.emitWarning(
					`Could not inspect owner follow-ups in ${path}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			return;
		}
		if (bytes <= (this.lastAnnouncedFollowUp?.sessionId === sessionId ? this.lastAnnouncedFollowUp.bytes : 0)) return;
		this.lastAnnouncedFollowUp = { sessionId, bytes };
		this.deps.emitWarning(
			`Owner follow-ups are recorded in ${path}. Review them before relying on unresolved decisions.`,
		);
	}

	/** The owner-completion boundary of the objective-primary loop: a completion System One could not settle. */
	resolveGoalCompletionOwnerDecision(input: GoalCompletionOwnerDecisionInput, signal?: AbortSignal) {
		const sessionManager = this.deps.getSessionManager();
		return resolveGoalCompletionOwnerDecision(
			input,
			{
				sessionManager,
				ui: this.deps.getExtensionUIContext(),
				isHandoff: this.deps.isHandoff(),
				requestText: this.deps.getLastUserRequest(),
				recordOwnerFollowUp: sessionOwnerFollowUpWriter(this.deps.getAgentDir(), () =>
					sessionManager.getSessionId(),
				),
				recordLessonCandidate: (entry) =>
					recordLessonCandidate(
						this.deps.getAgentDir(),
						{
							...entry,
							signal: "completion-continued",
							sessionId: sessionManager.getSessionId(),
						},
						(message) => this.deps.emitWarning(message),
					),
				artifactStore: this.deps.getToolArtifactStore(),
				getImageStore: () => this.deps.getSessionImageStore(),
			},
			signal,
		);
	}

	/**
	 * Items nothing could settle go to the owner by the host, never by trusting a model to relay them:
	 * written to the follow-up document under a handoff, and posted to the owner when the turn ends.
	 */
	deliverToOwner(items: readonly string[]): string | undefined {
		if (items.length === 0) return undefined;
		if (this.deps.isHandoff()) return this.recordUnsettledForOwner(items);
		this.pendingOwnerItems.push(...items.filter((item) => !this.pendingOwnerItems.includes(item)));
		return undefined;
	}

	/** Post this turn's unsettled items to the owner as one displayed message, then clear them. */
	flushOwnerItems(lease: ForegroundSubmissionLease | undefined): Promise<void> {
		const flush = this.ownerItemsFlush.then(() => this.flushOwnerItemsNow(lease));
		this.ownerItemsFlush = flush.catch(() => {});
		return flush;
	}

	private async flushOwnerItemsNow(lease: ForegroundSubmissionLease | undefined): Promise<void> {
		if (lease?.signal.aborted) return;
		const owner = this.requestScope();
		const judge = this.deps.getSystemOneController();
		const workerItems = this.pendingWorkerItems.splice(0).filter((entry) => sameRequest(entry, owner));
		const reservedWorkerItems: string[] = [];
		if (judge && workerItems.length > 0) {
			const byRequest = new Map<string, typeof workerItems>();
			for (const entry of workerItems) {
				const group = byRequest.get(entry.request) ?? [];
				group.push(entry);
				byRequest.set(entry.request, group);
			}
			const kindIds = Object.keys(RESERVED_DECISION_KINDS);
			for (const [request, group] of byRequest) {
				try {
					const results = await judge.evaluateReservedDecisions(
						group.map((entry) => entry.item),
						request,
						lease?.signal,
					);
					group.forEach((entry, index) => {
						const answers = results[index] ?? {};
						if (kindIds.some((id) => isDecisivelyTrue(answers[id]))) reservedWorkerItems.push(entry.item);
					});
				} catch (error) {
					this.deps.emitWarning(
						`Worker owner-decision routing unavailable; findings remain with the parent: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
		}
		if (this.pendingOwnerItems.length === 0 && reservedWorkerItems.length === 0) return;
		// Whether the owner handed decisions off decides where these items go.
		await this.deps.settleLatestOwnerPolicy(lease?.signal);
		// Classified worker decisions stay local until both waits finish and their publication scope is current.
		if (lease?.signal.aborted || !sameRequest(owner, this.requestScope())) return;
		this.deliverToOwner(reservedWorkerItems);
		const items = this.pendingOwnerItems;
		// A flush that ran during the wait already took them: there is nothing left to post.
		if (items.length === 0) return;
		// Under a handoff the items go to the durable follow-up document and ask no one, exactly as
		// deliverToOwner writes them, so a paused goal has nothing to defer there.
		if (this.deps.isHandoff()) {
			this.recordUnsettledForOwner(items);
			this.pendingOwnerItems = [];
			this.heldForPausedGoal = false;
			return;
		}
		// A paused goal defers the owner's questions until its work resumes. The owner is told once that
		// they wait, and the goal leaving the pause posts them (noteGoalState).
		if (this.deps.getGoalStateSnapshot()?.status === "paused") {
			if (!this.heldForPausedGoal) {
				this.heldForPausedGoal = true;
				this.deps.emitWarning(
					`${items.length} unsettled item(s) for you wait while the goal is paused; they are posted when it resumes or ends.`,
				);
			}
			return;
		}
		this.pendingOwnerItems = [];
		this.heldForPausedGoal = false;
		const content = ["Owner input requested for unresolved decisions:", ...items.map((item) => `- ${item}`)].join(
			"\n",
		);
		await this.deps.sendOwnerItemsMessage(items, content, lease);
	}

	/**
	 * Every persisted goal transition. A goal leaving the pause (resumed, blocked, finished or cleared) posts the
	 * items it held: no turn has to end first for the owner to see them.
	 */
	noteGoalState(state: GoalState): void {
		if (!this.heldForPausedGoal || state.status === "paused") return;
		void this.flushOwnerItems(undefined).catch((error: unknown) =>
			this.deps.emitWarning(
				`Could not post the unsettled items the paused goal held: ${error instanceof Error ? error.message : String(error)}`,
			),
		);
	}

	/**
	 * Unsettled findings for the owner. Under a handoff they go to the follow-up document and the run
	 * moves on around them; with the owner in the loop nothing is written and the parent asks them.
	 */
	recordUnsettledForOwner(items: readonly string[]): string | undefined {
		if (!this.deps.isHandoff() || items.length === 0) return undefined;
		return appendUnsettledWorkerFollowUps(
			ownerFollowUpPath(this.deps.getAgentDir(), this.deps.getSessionManager().getSessionId()),
			items,
			this.deps.getLastUserRequest(),
			new Date().toISOString(),
		);
	}
}
