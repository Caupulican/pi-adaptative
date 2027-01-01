/** Presentation of delegate command outcomes in the orchestration panel. */
import { workerPanelIdentity } from "../../presentation/plain-text.ts";
import { isActiveLaneStatus, workerHold, workerLaneReason } from "../autonomy/lane-tracker.ts";
import type { DelegateDispatchToolDetails, DelegateToolDetails } from "./delegate.ts";
import { delegateEventPanelModel } from "./delegate-events.ts";
import { type DelegateStatusLaneView, delegateStatusPanelModel } from "./delegate-status.ts";
import { delegateWorkerStateName } from "./delegate-status-live.ts";
import type { OrchestrationPanelModel, OrchestrationPanelRow } from "./orchestration-panel.ts";
import { delegateProfilePanelModel } from "./profile-writer.ts";

function fanoutDispatchPanel(group: NonNullable<DelegateDispatchToolDetails["fanout"]>): OrchestrationPanelModel {
	const lanes: DelegateStatusLaneView[] = [];
	const other = new Map<number, OrchestrationPanelRow>();
	for (const [index, { memberId, laneId, status, workerWait, skipReason }] of group.members.entries()) {
		if (laneId && status) {
			lanes.push({ laneId, label: memberId, type: "worker", status, workerWait, unreviewed: false });
		} else {
			other.set(index, {
				label: workerPanelIdentity({ label: memberId, laneId }).label,
				status: skipReason ? "blocked" : "pending",
				meta: [skipReason ? `not started (${skipReason})` : "status unknown"],
			});
		}
	}
	const panel = delegateStatusPanelModel({ started: true, action: "status", kind: "overview", lanes });
	const rows = [...(panel.rows ?? [])];
	for (const [index, row] of other) rows.splice(index, 0, row);
	return {
		...panel,
		action: "dispatch",
		status: group.members.some((member) => member.skipReason) ? "warning" : lanes.length ? panel.status : "pending",
		rows,
	};
}

function dispatchBadge(
	status: DelegateDispatchToolDetails["status"],
	accepted: boolean | undefined,
): OrchestrationPanelModel["status"] {
	if (!status || status === "queued") return "pending";
	if (status === "running") return "running";
	if (status === "canceled") return "cancelled";
	if (status === "succeeded" && accepted !== false) return "success";
	return status === "failed" ? "error" : "warning";
}

export function delegatePanelModel(details: DelegateToolDetails | undefined): OrchestrationPanelModel {
	if (!details) {
		return {
			label: "workers",
			action: "dispatch",
			status: "idle",
			emptyText: "No structured worker details were retained.",
		};
	}
	if ("kind" in details) {
		if (details.kind === "events") return delegateEventPanelModel(details);
		return details.kind === "profile" ? delegateProfilePanelModel(details) : delegateStatusPanelModel(details);
	}
	if (details.modelTransfer) {
		const transfer = details.modelTransfer;
		return {
			label: "workers",
			action: `handoff ${transfer.status}`,
			status: transfer.status === "completed" ? "success" : transfer.status === "refused" ? "warning" : "running",
			summary: [
				`${transfer.sourceAgentId} → ${transfer.successorAgentId} (${transfer.targetModelRef})`,
				...(transfer.reasonCode ? [transfer.reasonCode] : []),
			],
		};
	}
	if (!details.started) {
		return {
			label: "workers",
			action: "dispatch skipped",
			status: "warning",
			emptyText: details.skipReason ?? "The worker was not started.",
		};
	}
	if (details.fanout) return fanoutDispatchPanel(details.fanout);
	const laneStatus = details.status ?? (details.queued ? "queued" : undefined);
	const state = laneStatus && {
		status: laneStatus,
		workerWait: details.workerWait,
		reasonCode: details.reasonCode,
	};
	const hold = state && workerHold(state);
	const { label, metaId } = workerPanelIdentity(details);
	const meta = [
		metaId,
		hold ? delegateWorkerStateName(hold) : !laneStatus ? "status unknown" : undefined,
		details.profileId ? `profile ${details.profileId}` : undefined,
		details.modelRef ? `model ${details.modelRef}` : undefined,
		details.thinkingLevel ? `thinking ${details.thinkingLevel}` : undefined,
		state ? workerLaneReason(state) : details.reasonCode,
		details.accepted === undefined ? undefined : details.accepted ? "accepted" : "not accepted",
		details.costUsd === undefined ? undefined : `$${details.costUsd.toFixed(4)}`,
	].filter((value): value is string => value !== undefined);
	const detailsLines = [
		details.summary ? `untrusted claim: ${details.summary}` : undefined,
		...(details.blockers ?? []).map((blocker) => `blocker: ${blocker}`),
	].filter((value): value is string => value !== undefined);
	const active = isActiveLaneStatus(laneStatus);
	const badge = hold ? "pending" : dispatchBadge(laneStatus, details.accepted);
	return {
		label: "workers",
		action: !laneStatus ? "dispatch" : !active ? "completed" : badge === "pending" ? "admitted" : "dispatched",
		status: badge,
		summary: active ? ["terminal handoff will wake this session"] : undefined,
		rows: [
			{
				status: hold || !laneStatus ? "pending" : laneStatus,
				label,
				meta,
				details: detailsLines,
			},
		],
		notices:
			details.accepted === false
				? [{ status: "warning", text: "Worker output was not accepted; inspect and verify before use." }]
				: undefined,
	};
}
