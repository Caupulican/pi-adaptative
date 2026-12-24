/**
 * Owns the worker report handshake and the one optional initiative pass before settlement.
 *
 * The worker tool records the report; this owner judges reports against host records, asks for missing
 * proof, and may offer one bounded extra pass from an accepted, complete report that names a
 * concrete regression risk. That pass is a ceiling, never authority: local reads only at L1/L2,
 * plus edits to already-changed files at L3, with submit_report always available and the lane's
 * original gate kept on every call. No worker prose becomes a trusted instruction here.
 */

import type { WorkerCommandReceipt, WorkerHostVerdict } from "../../kernel/autonomy-contracts.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { BeforeToolCallResult, FollowUpState } from "../../kernel/loop-config.ts";
import { LOOKUP_TOOL_NAME } from "../../kernel/tool-contracts/lookup-tool-name.ts";
import type { AgentMessage } from "../../kernel/types.ts";
import { workerControlOf } from "../../kernel/worker-control-stamp.ts";
import { CODEMODE_EXECUTE_TOOL_NAME, CODEMODE_SEARCH_TOOL_NAME } from "../codemode/receipt.ts";
import { type InitiativeDecision, type InitiativeOpportunity, initiativeBrief } from "../models/initiative.ts";
import { matchesIntroducedText } from "../models/initiative-proof.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import { normalizeMutationPath } from "./worker-mutation-evidence.ts";
import type { WorkerReceiptReader } from "./worker-receipts.ts";
import {
	buildNeedsMoreRequest,
	buildReportRequest,
	EMPTY_REPLY_REQUEST,
	judgeSubmittedReport,
	MAX_NEEDS_MORE_ROUNDS,
	MAX_REPORT_REQUESTS,
	reportOffersInitiativePass,
	reportWorthRequesting,
	SUBMIT_REPORT_TOOL_NAME,
	type SubmittedWorkerReport,
	type WorkerReportCapabilities,
	type WorkerReportCapture,
	type WorkerReportContext,
	worthAFollowUpTurn,
} from "./worker-report.ts";

/** Hard ceiling on non-submit tool calls attempted during the one optional initiative pass. */
export const MAX_INITIATIVE_PASS_TOOL_CALLS = 8;

/** One revised report after a mutation follows an already captured report. */
const MAX_STALE_REPORT_REVIEWS = 1;

const INITIATIVE_READ_TOOL_NAMES: ReadonlySet<string> = new Set(["read", "grep", "find", "ls", "repo_read"]);
/** Tools that run other tools inside themselves; their nested calls bypass the direct-call gate. */
const INITIATIVE_CARRIER_TOOL_NAMES: ReadonlySet<string> = new Set([
	CODEMODE_EXECUTE_TOOL_NAME,
	CODEMODE_SEARCH_TOOL_NAME,
	LOOKUP_TOOL_NAME,
]);

export interface WorkerReportFollowUpOptions {
	readonly attemptId: string;
	readonly cwd: string;
	readonly requirementIds: readonly string[];
	readonly writeEnabled: boolean;
	readonly verifier: boolean;
	readonly role?: string;
	readonly capabilities: WorkerReportCapabilities;
	readonly capture: WorkerReportCapture;
	readonly receipts: WorkerReceiptReader;
	readonly changedFiles: () => readonly string[];
	/** Text introduced by earlier successful edits of this attempt; anchors an L3 edit. */
	readonly editAnchors?: () => readonly string[];
	/** Root's optional initiative decision port; called only for an eligible accepted report. */
	readonly initiative?: (opportunity: InitiativeOpportunity) => InitiativeDecision;
	/** Provider budget remaining for another pass; a throw or false withholds the optional pass. */
	readonly initiativeBudgetAvailable?: () => boolean;
	readonly aborted?: () => boolean;
	readonly recovered?: boolean;
}

export interface WorkerReportSettlement {
	readonly commandReceipts: readonly WorkerCommandReceipt[];
	readonly submittedReport?: SubmittedWorkerReport;
	readonly hostVerdict?: WorkerHostVerdict;
	readonly reportRequested: boolean;
	readonly outdated: boolean;
}

export interface WorkerReportFollowUp {
	/** What a worker about to stop is told next: parent messages are the caller's first priority. */
	followUp(state: FollowUpState): AgentMessage[];
	/** The final report view: a stale fallback is withheld after a mutation; recovery reuses only its stored report. */
	settle(): WorkerReportSettlement;
	recover(submittedReport: SubmittedWorkerReport | undefined): void;
	/** Initiative restriction check plus hard pass call ceiling; call after the original gate on each direct call. */
	restrictToolCall(toolName: string, args: unknown): BeforeToolCallResult | undefined;
	/** A parent follow-up supersedes the optional pass scope. The one-pass record stays spent. */
	clearInitiativeRestrictions(): void;
	/** A new provider request can submit a fresh report but cannot revive a stale one. */
	beginRequest(): void;
	/** Invalidate reports from this request and earlier, regardless of sibling execution order. */
	noteMutation(): void;
}

interface InitiativeRestriction {
	readonly level: 1 | 2 | 3;
	readonly allowedFiles: ReadonlySet<string>;
}

function editedPath(args: unknown): string | undefined {
	if (!isPlainRecord(args)) return undefined;
	const rawPath = args.path;
	return typeof rawPath === "string" && rawPath.length > 0 ? rawPath : undefined;
}

/**
 * The host's initiative message: the fixed brief for the decision plus the pass's tool limits and
 * the requirement to submit an updated report. Worker prose is never copied into it.
 */
export function buildInitiativePassRequest(decision: InitiativeDecision): string | undefined {
	if (decision.level === 0) return undefined;
	const brief = initiativeBrief(decision);
	if (!brief) return undefined;
	const tools =
		decision.level === 3
			? "Available in this pass: direct local read tools, edit on files this attempt already changed, and submit_report. Shell, tests, network, host and carrier tools are blocked."
			: "Available in this pass: direct local read tools and submit_report. Shell, tests, network, host and carrier tools are blocked.";
	return ["INITIATIVE PASS", brief, tools, "Submit an updated report with submit_report before finishing."].join("\n");
}

/** A host-written parent steer or follow-up supersedes the optional pass; host events and third-party words do not. */
export function isAuthenticParentFollowUp(message: AgentMessage, controlMessageId?: string): boolean {
	const control = workerControlOf(message);
	if (!control || control.k === "host_event" || control.externalEvidence === true) return false;
	if (control.k !== "steer" && control.k !== "follow_up") return false;
	return control.id !== controlMessageId;
}

export function createWorkerReportFollowUp(options: WorkerReportFollowUpOptions): WorkerReportFollowUp {
	const { capture } = options;
	const context: WorkerReportContext = {
		requirementIds: options.requirementIds,
		writeCapable: options.writeEnabled,
		verifier: options.verifier,
	};
	let lastSubmittedReport: SubmittedWorkerReport | undefined;
	let reportRequests = 0;
	let emptyReplyRequests = 0;
	let needsMoreRounds = 0;
	let initiativePassUsed = false;
	let restriction: InitiativeRestriction | undefined;
	let passCalls = 0;
	let staleReportReviews = 0;
	let dirtyRequest = false;
	let outdated = false;
	let staleCapture: SubmittedWorkerReport | undefined;
	const markStale = () => {
		if (lastSubmittedReport || capture.submitted) outdated = true;
		lastSubmittedReport = undefined;
		staleCapture = capture.submitted;
	};

	const read = (submitted?: SubmittedWorkerReport) => {
		try {
			return options.receipts(submitted?.report);
		} catch {
			return undefined;
		}
	};
	const judgeReport = (submitted: SubmittedWorkerReport, receipts: ReturnType<typeof read>): WorkerHostVerdict =>
		judgeSubmittedReport({
			submitted,
			context,
			receipts,
			changedFiles: options.changedFiles(),
			cwd: options.cwd,
		});

	const denied = (reason: string, correction: string, failureCode: string): BeforeToolCallResult => ({
		block: true,
		reason,
		correction,
		failureCode,
	});

	const budgetAvailable = (): boolean => {
		try {
			return options.initiativeBudgetAvailable?.() ?? true;
		} catch {
			return false;
		}
	};

	const followUp = (state: FollowUpState): AgentMessage[] => {
		const budgetLeft = state.providerTurnLimit <= 0 || state.providerTurns < state.providerTurnLimit;
		const message = (content: string): AgentMessage[] => [{ role: "user", content, timestamp: Date.now() }];
		const submitted = capture.submitted;
		if (submitted) {
			if (dirtyRequest) markStale();
			if (staleCapture === submitted) {
				capture.submitted = undefined;
				if (staleReportReviews < MAX_STALE_REPORT_REVIEWS && budgetLeft) {
					staleReportReviews++;
					const receipts = read();
					const hostVerdict = judgeReport(submitted, receipts);
					const staleVerdict: WorkerHostVerdict = {
						...hostVerdict,
						verdict: "needs_more",
						missing: [
							...hostVerdict.missing,
							"a file operation may have changed the result; submit an updated report in a separate request",
						],
						reasonCodes: [...new Set([...hostVerdict.reasonCodes, "report_predates_mutation"])],
					};
					harnessLog.warn("workers", "a stale worker report was sent back for an updated report", {
						attemptId: options.attemptId,
						round: staleReportReviews,
						reasonCodes: staleVerdict.reasonCodes,
					});
					return message(buildNeedsMoreRequest(staleVerdict, receipts ?? [], options.changedFiles()));
				}
				return [];
			}
			outdated = false;
			lastSubmittedReport = submitted;
			const hostVerdict = judgeReport(submitted, read(submitted));
			if (worthAFollowUpTurn(hostVerdict) && needsMoreRounds < MAX_NEEDS_MORE_ROUNDS && budgetLeft) {
				needsMoreRounds++;
				harnessLog.warn("workers", "a worker report was sent back for review", {
					attemptId: options.attemptId,
					round: needsMoreRounds,
					missing: hostVerdict.missing.length,
					reasonCodes: hostVerdict.reasonCodes,
				});
				capture.submitted = undefined;
				// Missing proof in an optional resubmission cannot lift the original restriction or reset its budget.
				return message(buildNeedsMoreRequest(hostVerdict, read() ?? [], options.changedFiles()));
			}
			if (
				!initiativePassUsed &&
				budgetLeft &&
				!options.recovered &&
				!(options.aborted?.() ?? false) &&
				reportOffersInitiativePass({
					submitted,
					verdict: hostVerdict,
					context,
					capabilities: options.capabilities,
					changedFiles: options.changedFiles(),
					...(options.role ? { role: options.role } : {}),
				}) &&
				options.initiative &&
				budgetAvailable()
			) {
				let decision: InitiativeDecision | undefined;
				try {
					decision = options.initiative("optional");
				} catch (error) {
					harnessLog.warn("workers", "worker initiative decision failed", {
						attemptId: options.attemptId,
						error: String(error),
					});
				}
				const request = decision ? buildInitiativePassRequest(decision) : undefined;
				const decisionLevel = decision?.level;
				if (decision && request && (decisionLevel === 1 || decisionLevel === 2 || decisionLevel === 3)) {
					const level = decisionLevel;
					initiativePassUsed = true;
					passCalls = 0;
					restriction = {
						level,
						allowedFiles: new Set(options.changedFiles().map((file) => normalizeMutationPath(options.cwd, file))),
					};
					capture.submitted = undefined;
					harnessLog.log("info", "workers", "a worker report opened an optional initiative pass", {
						attemptId: options.attemptId,
						level: decision.level,
						action: decision.action,
						reason: decision.reason,
						taskClass: decision.taskClass,
					});
					return message(request);
				}
			}
			return [];
		}
		// A reply with nothing in it is a missing report, not a decision to end: ask once for what the worker found,
		// whether or not it has receipts or changes to report (a read-only audit has neither).
		if (state.lastReplyEmpty && emptyReplyRequests < 1 && budgetLeft) {
			emptyReplyRequests++;
			return message(EMPTY_REPLY_REQUEST);
		}
		if (reportRequests >= MAX_REPORT_REQUESTS || !budgetLeft) return [];
		const evidence = { context, receipts: read() ?? [], changedFiles: options.changedFiles() };
		if (!reportWorthRequesting(evidence)) return [];
		reportRequests++;
		return message(buildReportRequest({ ...evidence, repeat: reportRequests > 1 }));
	};

	const settle = (): WorkerReportSettlement => {
		if (dirtyRequest) markStale();
		const submittedReport =
			capture.submitted === staleCapture ? lastSubmittedReport : (capture.submitted ?? lastSubmittedReport);
		const commandReceipts = read(submittedReport);
		const hostVerdict = submittedReport ? judgeReport(submittedReport, commandReceipts) : undefined;
		if (hostVerdict) {
			const accepted = hostVerdict.verdict === "accepted";
			harnessLog.log(
				accepted ? "info" : "warn",
				"workers",
				accepted ? "a worker report was accepted" : "a worker report was not accepted",
				{
					attemptId: options.attemptId,
					verdict: hostVerdict.verdict,
					reasonCodes: hostVerdict.reasonCodes,
				},
			);
		}
		return {
			commandReceipts: commandReceipts ?? [],
			...(submittedReport ? { submittedReport } : {}),
			...(hostVerdict ? { hostVerdict } : {}),
			reportRequested: !commandReceipts || reportRequests > 0 || outdated,
			outdated: outdated && !submittedReport,
		};
	};

	const restrictToolCall = (toolName: string, args: unknown): BeforeToolCallResult | undefined => {
		const active = restriction;
		if (!active) return undefined;
		if (toolName === SUBMIT_REPORT_TOOL_NAME) return undefined;
		if (passCalls >= MAX_INITIATIVE_PASS_TOOL_CALLS)
			return denied(
				"The initiative pass reached its tool-call limit.",
				"Submit the updated report now with submit_report; do not call more tools.",
				"worker_initiative_call_limit",
			);
		passCalls++;
		if (INITIATIVE_CARRIER_TOOL_NAMES.has(toolName))
			return denied(
				"Carrier tools are blocked during the initiative pass; direct local tools only.",
				"Use the direct read tools (and edit on files already changed at L3) or submit_report.",
				"worker_initiative_restricted",
			);
		if (INITIATIVE_READ_TOOL_NAMES.has(toolName)) return undefined;
		if (toolName === "edit" && active.level === 3) {
			const rawPath = editedPath(args);
			if (!rawPath)
				return denied(
					"An edit in the initiative pass must name its file path.",
					"Edit only a file this attempt already changed, then submit_report.",
					"worker_initiative_restricted",
				);
			if (!active.allowedFiles.has(normalizeMutationPath(options.cwd, rawPath)))
				return denied(
					"The initiative pass may edit only files this attempt already changed.",
					"Report the gap instead of editing another file, then submit_report.",
					"worker_initiative_restricted",
				);
			if (!matchesIntroducedText(args, options.editAnchors?.() ?? []))
				return denied(
					"The initiative pass may replace only text introduced by an earlier successful edit in this attempt; whole-file edits are not allowed.",
					"Edit only those affected lines or report the gap, then submit_report.",
					"worker_initiative_restricted",
				);
			return undefined;
		}
		return denied(
			active.level === 3
				? "The initiative pass allows local reads and edits to files this attempt already changed only."
				: "The initiative pass allows local inspection only.",
			"Use the direct read tools or submit_report; shell, tests, network, host and carrier tools stay blocked.",
			"worker_initiative_restricted",
		);
	};

	return {
		followUp,
		settle,
		recover: (submittedReport) => {
			lastSubmittedReport = submittedReport;
		},
		restrictToolCall,
		clearInitiativeRestrictions: () => {
			restriction = undefined;
			passCalls = 0;
		},
		beginRequest: () => {
			// A report may survive a follow-up. Its tool IDs belong only to the request that submitted it.
			capture.submittedCallId = undefined;
			capture.endCarrierCallId = undefined;
			if (dirtyRequest) markStale();
			dirtyRequest = false;
		},
		noteMutation: () => {
			dirtyRequest = true;
			markStale();
		},
	};
}
