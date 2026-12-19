/**
 * The continuous chat's report of a worker's terminal: one entry per claim (or per terminal when no claim exists), written
 * once, shaped from the worker's own report when it made one and from its terminal status otherwise. The bot's turn outcome
 * is recorded alongside it when the terminal belongs to a bot. The coordinator supplies the roster store and the transcript
 * reference through its host port; the report never builds a worker or a store itself.
 */

import type { LaneRecord } from "../autonomy/lane-tracker.ts";
import type { BackgroundLaneControllerDeps } from "../background-lane-deps.ts";
import type { BotRuntimeBindings } from "../bots/bot-runtime-bindings.ts";
import {
	CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE,
	type ContinuousChatWorkReportEntry,
} from "../memory/continuous-chat-ingest.ts";
import { boundedRedactedDiagnosticText } from "../security/secret-text.ts";
import { isFileLockContentionError } from "../util/atomic-file.ts";
import { recordLiveWorkerReport } from "../util/worker-handoff-provenance.ts";
import { syntheticBotReplyId } from "./bot-team-routine-helpers.ts";
import type { PersistentBotTeamStore } from "./persistent-bot-team-store.ts";
import { getWorkerClaimSnapshots } from "./session-worker-claim.ts";
import type { WorkerConversation } from "./worker-conversation-store.ts";
import { workerReportClaimText } from "./worker-report.ts";

/** The terminal of one worker lane or attempt, as the lane records it. */
export interface WorkerTerminalReportInput {
	laneId: string;
	attemptId?: string;
	status: string;
	completedAt?: string;
	reasonCode?: string;
	reasonDetail?: string;
}

/** What the report reads from the coordinator: the roster store and the transcript reference of the terminal's attempt. */
export interface WorkerTerminalReportHost {
	getBotTeamStore(): PersistentBotTeamStore;
	workerTranscriptReference(record: Pick<LaneRecord, "laneId" | "attemptId">): string | undefined;
	openWorkerTranscript?(agentId: string): Pick<WorkerConversation, "getAttemptTranscript"> | undefined;
}

/** Persists the terminal reports of the worker lanes of one session into its continuous chat. */
export class WorkerTerminalReport {
	private readonly deps: Pick<BackgroundLaneControllerDeps, "getSessionManager">;
	private readonly botBindings: Pick<BotRuntimeBindings, "alias" | "generationContext">;
	private readonly host: WorkerTerminalReportHost;
	private readonly publishedOutcomes = new Set<string>();

	constructor(
		deps: Pick<BackgroundLaneControllerDeps, "getSessionManager">,
		botBindings: Pick<BotRuntimeBindings, "alias" | "generationContext">,
		host: WorkerTerminalReportHost,
	) {
		this.deps = deps;
		this.botBindings = botBindings;
		this.host = host;
	}

	persist(name: string, terminal: WorkerTerminalReportInput): void {
		const entries = this.deps.getSessionManager().getEntries();
		const claim =
			terminal.attemptId === undefined
				? undefined
				: getWorkerClaimSnapshots(entries).find((candidate) => candidate.terminalAttemptId === terminal.attemptId);
		const claimId = terminal.attemptId ?? `lane:${terminal.laneId}:${terminal.completedAt ?? ""}:${terminal.status}`;
		const findWorkReportEntry = (sessionEntries: typeof entries) =>
			sessionEntries.find(
				(entry): entry is Extract<(typeof sessionEntries)[number], { type: "custom" }> =>
					entry.type === "custom" &&
					entry.customType === CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE &&
					(entry.data as { claimId?: unknown } | undefined)?.claimId === claimId,
			);
		const existingEntry = findWorkReportEntry(entries);
		const transcriptReference =
			(existingEntry?.data as ContinuousChatWorkReportEntry | undefined)?.transcriptReference ??
			this.host.workerTranscriptReference(terminal);
		let pendingReport: ContinuousChatWorkReportEntry | undefined;
		let reportText: string;
		let reportTimestamp: number;
		if (existingEntry) {
			const existingReport = existingEntry.data as ContinuousChatWorkReportEntry;
			reportText = existingReport.text;
			reportTimestamp = existingReport.timestamp;
		} else {
			const reason = terminal.reasonCode ? ` (${terminal.reasonCode})` : "";
			const detail = terminal.reasonDetail ? boundedRedactedDiagnosticText(terminal.reasonDetail) : undefined;
			pendingReport = {
				version: 1,
				name,
				claimId,
				text: claim
					? workerReportClaimText(claim)
					: `Terminal status ${terminal.status}${reason}.${detail ? ` Diagnostic: ${detail}` : ""}`,
				timestamp: Date.now(),
				...(transcriptReference ? { transcriptReference } : {}),
			};
			reportText = pendingReport.text;
			reportTimestamp = pendingReport.timestamp;
		}
		const parsedCompleted = terminal.completedAt ? Date.parse(terminal.completedAt) : NaN;
		const outcomeTimestamp = Number.isFinite(parsedCompleted) ? parsedCompleted : reportTimestamp;
		if (!this.publishedOutcomes.has(claimId)) {
			try {
				const context = this.botBindings.generationContext(name);
				const alias = context.agentId;
				if (!context.teamId && !this.botBindings.alias(name)) {
					this.publishedOutcomes.add(claimId);
				} else {
					const transcriptTarget = transcriptReference ?? name;
					let replyId: string | undefined;
					try {
						const attemptTranscript = terminal.attemptId
							? this.host.openWorkerTranscript?.(transcriptTarget)?.getAttemptTranscript(terminal.attemptId)
							: undefined;
						if (attemptTranscript) {
							for (let i = attemptTranscript.messages.length - 1; i >= 0; i--) {
								if (attemptTranscript.messages[i]?.message.role === "assistant") {
									replyId = attemptTranscript.messages[i]!.entryId;
									break;
								}
							}
						}
					} catch {
						// Transcript inspection failures still fall back to a unique terminal summary reply identity.
					}
					const fallbackReplyId = syntheticBotReplyId("terminal", claimId);
					replyId ??= fallbackReplyId;
					this.host.getBotTeamStore().recordBotTurnOutcome({
						agentId: alias,
						...(context.teamId
							? {
									teamId: context.teamId,
									teamIncarnationId: context.teamIncarnationId,
									teamMessageId: `team-report-${claimId}`,
								}
							: {}),
						summary: reportText,
						replyId,
						fallbackReplyId,
						outcomeKey: `terminal:${claimId}`,
						...(existingEntry ? { existingReportTimestamp: reportTimestamp } : {}),
						transcriptRef: transcriptReference,
						timestamp: outcomeTimestamp,
					});
					this.publishedOutcomes.add(claimId);
				}
			} catch (error) {
				if (isFileLockContentionError(error)) throw error;
				// Non-contention outcome recording errors remain advisory so they do not fail terminal report persistence.
			}
		}
		if (pendingReport && !findWorkReportEntry(this.deps.getSessionManager().getEntries())) {
			recordLiveWorkerReport(pendingReport);
			this.deps.getSessionManager().appendCustomEntry(CONTINUOUS_CHAT_WORK_REPORT_CUSTOM_TYPE, pendingReport);
		}
	}
}
