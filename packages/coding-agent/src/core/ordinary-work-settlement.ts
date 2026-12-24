/** Settles a live stop or recovered ordinary request against its canonical receipts while the foreground owns dispatch. */
import type { AssistantMessage } from "@caupulican/pi-ai";
import { assistantAnswerTextParts } from "../kernel/assistant-answer.ts";
import { HARNESS_NOTICE_CUSTOM_TYPE } from "../kernel/harness-notice-contracts.ts";
import { messageSourceOf } from "../kernel/message-revision.ts";
import { isGreetingText } from "../kernel/turn-origin.ts";
import type { AgentMessage } from "../kernel/types.ts";
import { isPlainRecord } from "../kernel/utils/value-guards.ts";
import { RUNAWAY_STOP_CUSTOM_TYPE } from "./agent-session-contracts.ts";
import { PEER_DELIVERY_GUIDANCE, PEER_DISPOSITION_GUIDANCE } from "./expert-routing/peer-review-contract.ts";
import { containsStatedOwnerQuote } from "./learning/owner-evidence-ledger.ts";
import { initiativeBrief } from "./models/initiative.ts";
import {
	findUnansweredOrdinaryContinuation,
	ORDINARY_ANSWER_RESERVATION,
	ORDINARY_INITIATIVE_RESERVATION,
	ORDINARY_REPORTING_RESERVATION,
	ORDINARY_WORK_CONTINUATION_TYPE,
	ORDINARY_WORK_EVIDENCE_CHARS,
	ORDINARY_WORK_MAX_CONTINUATIONS,
	type OrdinaryWorkStopEvidence,
	ordinaryWorkContinuationRef,
} from "./orchestration/ordinary-work-policy.ts";
import { ordinaryCompletionReports } from "./ordinary-work-completions.ts";
import type { OrdinaryWorkController, OrdinaryWorkEvidence, OrdinaryWorkRecord } from "./ordinary-work-controller.ts";
import type { CompletionHold } from "./policy-engine/deterministic-gate.ts";

export { findUnansweredOrdinaryContinuation };

import { awaitsLaunchedWork, ORDINARY_WORK_WORKER_WAIT_MS } from "./orchestration/ordinary-work-wait.ts";
import { ownerRequestForJudge } from "./security/owner-paste-boundary.ts";
import { wrapUntrustedText } from "./security/untrusted-boundary.ts";
import { withinPlanRequestBound } from "./system-one/plan-request-bound.ts";
import type { SettlementJudges } from "./system-one/settlement-judges.ts";
import { toolResultEvidence } from "./system-one/unsettled-ladder.ts";
import { type RunTurnOrigin, turnOriginOf } from "./turn-origin.ts";

const ORDINARY_STOP_REVIEW_TIMEOUT_MS = 15_000;

interface ReviewOptions {
	expected: OrdinaryWorkRecord;
	signal: AbortSignal;
	mayDispatch(): boolean;
	warn(message: string): void;
	atRoundCap?: boolean;
	answer?: AssistantMessage;
	missingFinal?: boolean;
	requireFreshCompletion?: boolean;
	timeoutMs?: number;
}

function visibleAnswer(message: AssistantMessage | undefined): string {
	return assistantAnswerTextParts(message).join("\n");
}

/** A post-handoff reply can otherwise hide work the preceding answer explicitly left open. */
function earlierAnswersForReview({ entries, ownerInputs }: OrdinaryWorkEvidence, answer: string): string[] {
	const answers: string[] = [];
	let remaining = ORDINARY_WORK_EVIDENCE_CHARS - answer.length;
	const owner = ownerInputs.at(-1)?.entryId;
	const terminal = answer ? entries.findLastIndex((entry) => entry.type === "message") : entries.length;
	for (let i = terminal - 1; i >= 0 && remaining > 0; i--) {
		const entry = entries[i]!;
		if (entry.id === owner) break;
		if (entry.type !== "message" || entry.message.role !== "assistant" || entry.message.stopReason !== "stop")
			continue;
		const text = visibleAnswer(entry.message);
		if (!text.trim()) continue;
		remaining -= text.length + 1;
		if (remaining < 0) break;
		answers.push(text);
	}
	return answers.reverse();
}

function summarizeOmittedToolResults(
	toolResults: readonly AgentMessage[],
	included: readonly { readonly source?: { readonly callId: string } }[],
): string {
	const includedIds = new Set(included.flatMap((receipt) => (receipt.source?.callId ? [receipt.source.callId] : [])));
	const counts = new Map<string, { ok: number; failed: number }>();
	for (const message of toolResults) {
		if (message.role !== "toolResult") continue;
		if (includedIds.has(message.toolCallId)) continue;
		const entry = counts.get(message.toolName) ?? { ok: 0, failed: 0 };
		if (message.isError) entry.failed += 1;
		else entry.ok += 1;
		counts.set(message.toolName, entry);
	}
	if (counts.size === 0) return "";
	const parts = [...counts.entries()]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([tool, { ok, failed }]) => `${tool}: ${ok + failed} (${ok} ok, ${failed} failed)`);
	return `Omitted tool receipts summary: ${parts.join("; ")}.`;
}

export async function reviewOrdinaryWork(
	work: OrdinaryWorkController,
	judges: Pick<SettlementJudges, "decideOrdinaryWorkStop">,
	options: ReviewOptions,
): Promise<AgentMessage | undefined> {
	const { expected, signal, mayDispatch, warn } = options;
	if (signal.aborted || !mayDispatch()) return;
	const evidence = work.evidence(expected);
	if (!evidence || findUnansweredOrdinaryContinuation(evidence.entries, expected)) return;
	const awaiting = awaitsLaunchedWork(expected);
	if (expected.status === "waiting" && !awaiting) return;
	const { reports, fresh } = ordinaryCompletionReports(evidence);
	// A request waiting on work it launched is reviewed for new evidence, or once its wait on that work ran out.
	const waitExpired = expected.status === "waiting" && work.workerWaitExpired(evidence);
	if (!fresh && ((awaiting && !waitExpired) || options.requireFreshCompletion)) return;
	const tail = evidence.messages.at(-1);
	const terminal = tail?.role === "assistant" ? tail : undefined;
	const text = !options.missingFinal && terminal?.stopReason === "stop" ? visibleAnswer(terminal) : "";
	const finalAnswerPresent = text.trim().length > 0;
	if (
		options.answer &&
		(!terminal ||
			terminal.timestamp !== options.answer.timestamp ||
			terminal.provider !== options.answer.provider ||
			terminal.model !== options.answer.model ||
			terminal.stopReason !== options.answer.stopReason ||
			visibleAnswer(terminal) !== visibleAnswer(options.answer))
	)
		return;
	if (expected.reason === ORDINARY_REPORTING_RESERVATION && !work.reportingRevision(expected)) {
		work.checkpoint(expected, { status: "unverified", reason: "reporting_changed" });
		return;
	}
	const held = work.beginReview(expected);
	if (!held) return;
	if (!evidence.request.trim() || evidence.unavailableAttachmentEntryIds.length > 0) {
		work.checkpoint(held, { status: "unverified", reason: "owner_evidence_unavailable" });
		return;
	}
	if (evidence.entries.some((e) => e.type === "custom" && e.customType === RUNAWAY_STOP_CUSTOM_TYPE)) {
		work.checkpoint(held, { status: "unverified", reason: "kernel_runaway_stop" });
		return;
	}
	if (evidence.unresolvedToolCallIds.length || evidence.lifecycle.refusalReasons.length) {
		if (work.checkpoint(held, { status: "unverified", reason: "ambiguous_execution_receipt" }))
			warn("The request remains open. Its execution record is ambiguous, so automatic continuation stopped.");
		return;
	}
	// A worker this request launched still owes its result: a host fact, so the request waits without a judgment.
	const pendingLaunched = work.pendingLaunchedWork(evidence);
	if (pendingLaunched !== undefined && pendingLaunched > 0) {
		if (!waitExpired) {
			const waiting = work.checkpoint(held, {
				status: "waiting",
				reason: "waiting",
				frontierEntryId: evidence.entries.at(-1)?.id,
			});
			if (waiting) work.armWorkerWait(waiting, evidence.entries);
			return;
		}
		// Its wait ran out, also a host fact: one continuation checks on the work; with none left the owner decides.
		const reserved = work.reserveContinuation(held);
		if (reserved)
			return ordinaryContinuation(
				reserved,
				`A worker this request launched has not reported its result within ${ORDINARY_WORK_WORKER_WAIT_MS / 60_000} minutes. Check its progress, then cancel it, redirect it, or keep waiting for it, and say which. Do not redo its work while it still runs.`,
			);
		work.checkpoint(held, {
			status: "owner_needed",
			reason: "worker_wait_exhausted",
			frontierEntryId: evidence.entries.at(-1)?.id,
		});
		return;
	}
	// A delivery report from this opening is a host fact, even if its tool result fell outside the judge's window.
	let followUp: ReturnType<OrdinaryWorkController["peerFollowUp"]>;
	try {
		followUp = work.peerFollowUp(held);
	} catch {
		if (work.checkpoint(held, { status: "unverified", reason: "peer_review_unavailable" }))
			warn("Pi could not read the peer reports for this request. Check peer status before claiming completion.");
		return;
	}
	if (followUp?.reviewIds.length) {
		const pending = followUp.reviewIds;
		const unassigned = new Set(pending);
		for (const entry of evidence.entries) {
			if (
				entry.type === "custom_message" &&
				entry.customType === ORDINARY_WORK_CONTINUATION_TYPE &&
				isPlainRecord(entry.details) &&
				entry.details.sessionId === held.sessionId &&
				entry.details.openingEntryId === held.openingEntryId &&
				Array.isArray(entry.details.peerReviewIds)
			)
				for (const id of entry.details.peerReviewIds) unassigned.delete(id);
		}
		if (
			!options.atRoundCap &&
			held.continuationCount < ORDINARY_WORK_MAX_CONTINUATIONS &&
			expected.reason !== ORDINARY_ANSWER_RESERVATION &&
			expected.reason !== ORDINARY_INITIATIVE_RESERVATION &&
			expected.reason !== ORDINARY_REPORTING_RESERVATION &&
			expected.reason !== "process_interrupted" &&
			terminal?.stopReason === "stop" &&
			followUp.available &&
			unassigned.size > 0
		) {
			const reserved = work.reserveContinuation(held);
			if (reserved)
				return ordinaryContinuation(
					reserved,
					[
						"Finish the delivery reports this request opened within the original scope and permissions. Recover retained results after fixing storage.",
						PEER_DELIVERY_GUIDANCE,
						PEER_DISPOSITION_GUIDANCE,
						"Do not request another review to clear findings. Do not run unauthorized checks. If blocked, state exactly what remains open and why.",
						wrapUntrustedText(JSON.stringify(pending), "peer-review-ids"),
					].join("\n"),
					pending,
				);
		}
		if (work.checkpoint(held, { status: "unverified", reason: "peer_findings_pending" }))
			warn(
				`This request still has ${pending.length} open peer ${pending.length === 1 ? "report" : "reports"}. Inspect peer status for the remaining findings.`,
			);
		return;
	}
	const toolResults = evidence.messages.filter((message) => message.role === "toolResult");
	const resultCount = toolResults.length;
	const note =
		"Earlier receipts were omitted for size and are summarized below; judge only the listed receipts and summary.";
	const label = "Background reports from the matching producers:";
	let available = ORDINARY_WORK_EVIDENCE_CHARS - note.length - label.length - 4;
	const background: string[] = [];
	for (let i = reports.length - 1; i >= 0; i--) {
		const report = reports[i]!;
		if (report.length + 1 > available) continue;
		background.push(report);
		available -= report.length + 1;
	}
	const complete = toolResultEvidence(evidence.messages, available, "complete").results;
	const omittedToolResults = complete.length < resultCount ? summarizeOmittedToolResults(toolResults, complete) : "";
	const backgroundBytes = background.length ? label.length + 1 + background.reduce((n, r) => n + r.length + 1, 0) : 0;
	const completeBytes = complete.reduce((n, receipt) => n + receipt.text.length + 1, 0);
	const hasOmitted = complete.length < resultCount || reports.length > background.length;
	const summaryRoom = ORDINARY_WORK_EVIDENCE_CHARS - note.length - 1 - completeBytes - backgroundBytes - 1;
	const boundedSummary =
		omittedToolResults && summaryRoom >= 24
			? omittedToolResults.length <= summaryRoom
				? omittedToolResults
				: `${omittedToolResults.slice(0, summaryRoom - 1)}…`
			: "";
	const headerNote = hasOmitted ? (boundedSummary ? `${note}\n${boundedSummary}` : note) : undefined;
	const receiptParts = headerNote ? [headerNote] : [];
	const receiptSources: NonNullable<OrdinaryWorkStopEvidence["receiptSources"]>[number][] = [];
	let receiptOffset = headerNote ? headerNote.length + 1 : 0;
	for (const receipt of complete) {
		if (receipt.source)
			receiptSources.push({
				callId: receipt.source.callId,
				receiptStart: receiptOffset,
				resultStart: receiptOffset + receipt.source.resultOffset,
				resultEnd: receiptOffset + receipt.text.length,
			});
		receiptParts.push(receipt.text);
		receiptOffset += receipt.text.length + 1;
	}
	if (background.length) receiptParts.push(label, ...background.reverse());
	const reporting = finalAnswerPresent ? work.reportingRequirements() : undefined;
	if (expected.reason === ORDINARY_REPORTING_RESERVATION && (!reporting?.complete || !reporting.requirements.length)) {
		work.checkpoint(held, { status: "unverified", reason: "reporting_unverified" });
		return;
	}
	const latestOwner = evidence.ownerInputs.at(-1);
	const earlierAnswers = earlierAnswersForReview(evidence, text);
	const projection: OrdinaryWorkStopEvidence = {
		...(reporting && (!reporting.complete || reporting.requirements.length)
			? {
					reporting,
					...(latestOwner && evidence.ownerInputs.length > 1
						? { latestOwnerRequest: ownerRequestForJudge(latestOwner.words) ?? "" }
						: {}),
					isCurrentOwnerQuote: (quote: string) =>
						Boolean(latestOwner?.sourceId && containsStatedOwnerQuote(latestOwner.words, quote)),
				}
			: {}),
		request: evidence.request,
		answer: text,
		...(earlierAnswers.length ? { earlierAnswers } : {}),
		hasCompleteReceipt: complete.length > 0,
		receiptSources,
		hostFacts: {
			interrupted: expected.reason === "process_interrupted" || terminal?.stopReason === "aborted",
			terminalStopReason: terminal?.stopReason ?? "missing",
			finalAnswerPresent,
			foregroundCallsSettled: true,
			foregroundReceipts: { recorded: resultCount, included: complete.length },
			backgroundReports: { recorded: reports.length, included: background.length },
			pendingBackgroundWork: pendingLaunched === undefined ? "not_checked" : "workers_reported",
		},
		receipts: receiptParts.join("\n"),
	};
	const count = options.atRoundCap ? ORDINARY_WORK_MAX_CONTINUATIONS : held.continuationCount;
	const isGreeting =
		finalAnswerPresent &&
		resultCount === 0 &&
		reports.length === 0 &&
		!expected.reason &&
		!reporting?.requirements.length &&
		isGreetingText(evidence.request);
	const judgment = isGreeting
		? "fulfilled"
		: ((await withinPlanRequestBound((bounded) => judges.decideOrdinaryWorkStop(projection, count, bounded), {
				deadline: signal,
				timeoutMs: options.timeoutMs ?? ORDINARY_STOP_REVIEW_TIMEOUT_MS,
			})) ?? "review_timed_out");
	if (signal.aborted || !work.isCurrent(held)) return;
	if (!mayDispatch()) {
		work.checkpoint(held, { status: "unverified", reason: "review_superseded" });
		return;
	}
	if (
		expected.reason === ORDINARY_REPORTING_RESERVATION &&
		typeof judgment === "object" &&
		!judgment.missingReportingIds
	) {
		work.checkpoint(held, { status: "unverified", reason: "reporting_unverified" });
		return;
	}
	// A voluntary inspection may not turn itself into an unrestricted continuation.
	if (expected.reason === ORDINARY_INITIATIVE_RESERVATION && typeof judgment !== "string") {
		if (work.checkpoint(held, { status: "unverified", reason: "initiative_needs_review" }))
			warn("The optional inspection found a gap. Further work requires a new review.");
		return;
	}
	if (typeof judgment === "string") {
		const reason = judgment === "unverified" && finalAnswerPresent ? "answer_recorded_unverified" : judgment;
		const status =
			reason === "fulfilled" || reason === "waiting" || reason === "owner_needed" ? reason : "unverified";
		const optional =
			status === "fulfilled" &&
			options.answer &&
			finalAnswerPresent &&
			!options.atRoundCap &&
			!expected.reason &&
			!awaiting &&
			!reports.length &&
			!projection.reporting &&
			!options.requireFreshCompletion &&
			!work.initiative?.running;
		const assessment = work.assessInitiative?.(evidence, optional ? "optional" : "no_candidate");
		const brief = optional && assessment && initiativeBrief(assessment.decision);
		if (brief && assessment && work.initiative && (!reporting || reporting.isCurrent())) {
			const reserved = work.reserveContinuation(held, "initiative");
			if (!reserved) return;
			work.initiative.start(reserved, assessment);
			return ordinaryContinuation(
				reserved,
				[
					brief,
					"You have two tool rounds for local read, grep, find and ls, directly or via Code Mode.",
					assessment.decision.action === "own"
						? "You may also use edit to replace exact text you introduced in the current file revision."
						: "No edits.",
					"Report any remaining verification gap.",
				].join(" "),
			);
		}
		const settled = work.checkpoint(held, {
			status,
			reason,
			frontierEntryId: evidence.entries.at(-1)?.id,
			reporting,
		});
		if (settled) assessment?.learn(settled);
		if (settled && (reason === "held" || reason === "limited"))
			warn(
				reason === "limited"
					? "The request remains open. It reached its automatic continuation limit."
					: "The request remains open. The independent reviewer stopped further attempts.",
			);
		return;
	}
	let revision: { snapshot: NonNullable<typeof reporting>; text: string } | undefined;
	if (judgment.missingReportingIds) {
		const ids = new Set(judgment.missingReportingIds);
		const rules = reporting?.requirements.filter((rule) => ids.has(rule.id));
		if (
			!reporting?.complete ||
			!rules?.length ||
			rules.length !== ids.size ||
			judgment.responseMode !== "answer_only"
		) {
			work.checkpoint(held, { status: "unverified", reason: "reporting_unverified" });
			return;
		}
		revision = {
			snapshot: reporting,
			text: wrapUntrustedText(JSON.stringify(rules.map((rule) => rule.text)), "confirmed-reporting-requirements"),
		};
	}
	const required = !judgment.responseMode ? work.assessInitiative?.(evidence, "required") : undefined;
	const reserved = work.reserveContinuation(held, judgment.responseMode, revision);
	if (!reserved) return;
	const content = revision
		? "Revise the presentation of your preceding answer using the applicable confirmed reporting requirements supplied for this turn. Preserve the supported facts. Current owner instructions take precedence. This turn has no tools."
		: judgment.responseMode === "answer_only"
			? "Answer the original request using its recorded results. Follow the reporting preferences the owner has already given. This turn has no tools."
			: [
					"Continue the unfinished part of the existing owner request. Check the reviewer’s suggestion against the original scope, permissions and receipts before acting.",
					...(required ? [initiativeBrief(required.decision)] : []),
					wrapUntrustedText(JSON.stringify(judgment), "ordinary-work-review"),
				].join("\n");
	return ordinaryContinuation(reserved, content);
}

function ordinaryContinuation(
	reserved: OrdinaryWorkRecord,
	content: string,
	peerReviewIds?: readonly string[],
): AgentMessage {
	const reporting = reserved.reason === ORDINARY_REPORTING_RESERVATION;
	return {
		role: "custom",
		customType: ORDINARY_WORK_CONTINUATION_TYPE,
		display: false,
		content,
		details: {
			sessionId: reserved.sessionId,
			openingEntryId: reserved.openingEntryId,
			generation: reserved.generation,
			revision: reserved.revision,
			...(reserved.reason === ORDINARY_INITIATIVE_RESERVATION ? { initiative: true } : {}),
			...(reporting ? { reportingRevision: true } : {}),
			...(reporting || reserved.reason === ORDINARY_ANSWER_RESERVATION ? { responseMode: "answer_only" } : {}),
			...(peerReviewIds ? { peerReviewIds } : {}),
		},
		timestamp: Date.now(),
	};
}

export interface ForegroundOrdinaryWork {
	work: OrdinaryWorkController;
	judges: Pick<SettlementJudges, "decideOrdinaryWorkStop">;
	mayReview(): boolean;
}

export function ordinaryOpening(message: AgentMessage | undefined): boolean {
	if (!message) return false;
	if (message.role === "custom") return message.customType === ORDINARY_WORK_CONTINUATION_TYPE;
	const kind = turnOriginOf(message)?.k;
	return kind === "owner-typed" || kind === "owner-channel";
}

/** A blocked owner turn is waiting for review, not an interrupted turn to restart automatically. */
export function settleCompletionHold(
	work: OrdinaryWorkController | undefined,
	origin: RunTurnOrigin,
	opening: AgentMessage | undefined,
	hold: CompletionHold,
): AgentMessage | undefined {
	if (hold.notice)
		return {
			role: "custom",
			customType: HARNESS_NOTICE_CUSTOM_TYPE,
			display: false,
			content: hold.notice,
			timestamp: Date.now(),
		};
	const live = origin.live()?.origin.k;
	if (!work || !opening || !ordinaryOpening(opening) || (live !== "owner-typed" && live !== "owner-channel")) return;
	const current = work.current();
	if (current?.status !== "active" || work.activeOpeningEntryId() !== current.openingEntryId) return;
	if (opening.role === "custom") {
		const ref = ordinaryWorkContinuationRef(opening.details);
		if (
			ref?.sessionId !== current.sessionId ||
			ref.openingEntryId !== current.openingEntryId ||
			ref.generation !== current.generation
		)
			return;
	} else {
		const id = work.manager().getMessageEntryId(messageSourceOf(opening));
		if (
			!id ||
			(id !== current.openingEntryId && !work.evidence(current)?.ownerInputs.some((input) => input.entryId === id))
		)
			return;
	}
	work.checkpoint(current, { status: "owner_needed", reason: hold.ruleId });
}

export function reviewForegroundStop(
	ordinary: ForegroundOrdinaryWork | undefined,
	origin: RunTurnOrigin,
	ownerOpening: boolean,
	answer: AssistantMessage | undefined,
	signal: AbortSignal,
	atRoundCap: boolean,
	available: () => boolean,
	warn: (text: string) => void,
) {
	const live = origin.live();
	if (
		!ordinary ||
		(answer !== undefined && answer.stopReason !== "stop" && answer.stopReason !== "length") ||
		!live ||
		(live.origin.k !== "owner-typed" && live.origin.k !== "owner-channel")
	)
		return;
	const mayDispatch = () => available() && ordinary.mayReview();
	if (!mayDispatch()) return;
	const expected = ordinary.work.current();
	// A request held for the owner because its worker outlasted every check reopens on the turn that worker's report wakes.
	if (!expected || (expected.status !== "active" && expected.status !== "waiting" && !awaitsLaunchedWork(expected)))
		return;
	return reviewOrdinaryWork(ordinary.work, ordinary.judges, {
		expected,
		signal,
		requireFreshCompletion: !live.decidedInRun && !ownerOpening,
		answer,
		missingFinal: answer?.stopReason !== "stop",
		mayDispatch,
		warn,
		atRoundCap,
	});
}
