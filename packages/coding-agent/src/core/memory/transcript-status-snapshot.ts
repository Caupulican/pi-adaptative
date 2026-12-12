/**
 * Status snapshot of the transcript memory coordinator: the diagnostics view assembled from its state (phase, job
 * counts, frontiers, retention, admission and held work), and the admission and hold views it includes.
 */

import { MAX_STATUS_BATCHES } from "./transcript-batch-account.ts";
import type { CoordinatorHost } from "./transcript-coordinator-host.ts";
import type {
	TranscriptMemoryAdmissionStatus,
	TranscriptMemoryFrontierStatus,
	TranscriptMemoryModelWorkBlock,
	TranscriptMemoryStatus,
	TranscriptReadmissionWait,
} from "./transcript-memory-status.ts";
import { unapprovedWaitOf } from "./transcript-readmission-flow.ts";
import { nextRetentionDeadline } from "./transcript-retention-policy.ts";
import {
	admissionEgressBlocked,
	TRANSCRIPT_SUMMARY_ADMISSION_CONTRACT_VERSION,
} from "./transcript-summary-admission.ts";
import {
	emptySummaryJobCounts,
	emptySummaryWorkCounts,
	TRANSCRIPT_SUMMARY_MAX_SPENT_ATTEMPTS,
} from "./transcript-summary-scheduler.ts";

const MAX_STATUS_FRONTIERS = 20;

export function statusSnapshot(
	host: Pick<
		CoordinatorHost,
		| "run"
		| "frontiers"
		| "frontierBytes"
		| "catalog"
		| "ports"
		| "batch"
		| "holds"
		| "egressBlocked"
		| "sessions"
		| "proofLedger"
		| "lastRevocation"
		| "causes"
	>,
): TranscriptMemoryStatus {
	const counts = host.run.scheduler?.counts() ?? emptySummaryJobCounts();
	const backlog = host.run.scheduler?.backlog();
	const frontiers: TranscriptMemoryFrontierStatus[] = [...host.frontiers.entries()]
		.sort((a, b) => b[1].revision - a[1].revision)
		.slice(0, MAX_STATUS_FRONTIERS)
		.map(([lineageKey, selection]) => ({
			lineageKey,
			revision: selection.revision,
			bytes: host.frontierBytes.get(lineageKey)?.bytes ?? 0,
			nodeCount: selection.nodeIds.length,
			omittedBeforeIndex: selection.omittedBeforeIndex,
			coveredThroughIndex: selection.coveredThroughIndex,
		}));
	const anchored = host.catalog.anchorCounts();
	const retentionDays = host.ports.settings().retentionDays;
	const nextDeadlineAt = nextRetentionDeadline(host);
	let catalogBytes = 0;
	for (const node of host.catalog.values()) catalogBytes += node.bytes;
	return {
		phase: host.run.starting
			? "starting"
			: host.run.started
				? "running"
				: host.run.scheduler || host.run.disabledReason
					? "stopped"
					: "off",
		...(host.run.disabledReason ? { disabledReason: host.run.disabledReason } : {}),
		counts,
		...(backlog?.oldest !== undefined ? { oldestBacklogAgeMs: Math.max(0, host.ports.now() - backlog.oldest) } : {}),
		recentFailures: [...host.batch.recentFailures],
		recoveryIssues: [...host.run.recoveryIssues],
		acceptedNodes: host.catalog.size,
		catalogBytes,
		admission: admissionStatusSnapshot(host),
		retention: {
			scope: "derived_summaries_only",
			...(retentionDays !== undefined ? { days: retentionDays } : {}),
			...(nextDeadlineAt !== undefined ? { nextDeadlineAt } : {}),
			eventTimeUnknownSources: anchored.firstCapture,
			sessionTimestampSources: anchored.sessionTimestamp,
			heldForAnchor: host.sessions.anchorHeldCount,
		},
		pendingParentRederivations: backlog?.pendingParents ?? 0,
		spentAttempts: {
			recorded: host.proofLedger.recorded,
			reserved: host.proofLedger.reserved,
			bound: TRANSCRIPT_SUMMARY_MAX_SPENT_ATTEMPTS,
			...(host.proofLedger.hold ? { hold: { ...host.proofLedger.hold } } : {}),
		},
		...(host.lastRevocation ? { lastRevocation: { ...host.lastRevocation } } : {}),
		frontiers,
		recentBatches: host.batch.persistedBatches.slice(-MAX_STATUS_BATCHES),
		...(host.causes.last ? { lastInternalError: { ...host.causes.last } } : {}),
		...(host.causes.active ? { activeCause: { ...host.causes.active } } : {}),
	};
}

function admissionStatusSnapshot(
	host: Pick<CoordinatorHost, "holds" | "ports" | "egressBlocked" | "catalog" | "batch" | "run">,
): TranscriptMemoryAdmissionStatus {
	host.holds.prune((id) => host.run.scheduler?.get(id)?.state);
	const blocked = modelWorkBlockOf(host);
	let unapproved = 0;
	const waitingFor: Partial<Record<TranscriptReadmissionWait, number>> = {};
	for (const node of host.catalog.values()) {
		const wait = unapprovedWaitOf(host, node);
		if (wait === undefined) continue;
		unapproved += 1;
		waitingFor[wait] = (waitingFor[wait] ?? 0) + 1;
	}
	const readmission = { admitted: 0, rejected: 0, uncertain: 0, unavailable: 0 };
	for (const { state } of host.holds.readmission.values()) if (state !== "waiting") readmission[state] += 1;
	return {
		contractVersion: TRANSCRIPT_SUMMARY_ADMISSION_CONTRACT_VERSION,
		...(blocked ? { blocked } : {}),
		heldJobs: host.holds.parked.size,
		...host.holds.summary(),
		judgments: { ...host.batch.judgments },
		reused: host.batch.reusedAdmissions,
		unapprovedNodes: unapproved,
		work: host.run.scheduler?.workCounts() ?? emptySummaryWorkCounts(),
		readmission: { ...readmission, waitingFor },
	};
}

export function modelWorkBlockOf(
	host: Pick<CoordinatorHost, "ports" | "egressBlocked">,
): TranscriptMemoryModelWorkBlock | undefined {
	const summarizer = host.ports.summarizer;
	if (!summarizer) return { kind: "no_summarizer", reason: "no summarizer is configured" };
	const settings = host.ports.settings();
	const summaryBlocked = host.egressBlocked(summarizer);
	if (summaryBlocked) return { kind: "summary_egress_not_allowed", reason: summaryBlocked };
	const port = host.ports.admission;
	if (!port) {
		return {
			kind: "no_admission_evaluator",
			reason: "no summary admission evaluator is configured, so model summaries are held (exact copies still flow)",
		};
	}
	const egress = admissionEgressBlocked(port, settings.allowExternalAdmissionEgress);
	if (egress) return { kind: "admission_egress_not_allowed", reason: egress };
	const unavailable = port.availability();
	if (unavailable) {
		return {
			kind: unavailable.cause === "not_bound" ? "admission_not_bound" : "admission_not_calibrated",
			reason: unavailable.reason,
		};
	}
	return undefined;
}
