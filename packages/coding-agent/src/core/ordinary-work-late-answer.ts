/**
 * The answer an owner request still owes the chat it came from. A channel batch is answered when the turn its message
 * opened ends; when that turn only acknowledged the request and a worker it launched kept the request waiting, the
 * final answer comes from a later turn of the same request. This reads that answer from the request's own turns after
 * the one the chat was sent, once the request settled; it writes nothing.
 */
import { assistantAnswerTextParts } from "../kernel/assistant-answer.ts";
import type { SessionEntry } from "../kernel/session/session-entries.ts";
import type { TurnOriginRecord } from "../kernel/turn-origin-stamp.ts";
import { ORDINARY_WORK_CONTINUATION_TYPE } from "./ordinary-work-policy.ts";
import type { OrdinaryWorkRecord } from "./ordinary-work-store.ts";
import { awaitsLaunchedWork } from "./ordinary-work-wait.ts";
import { isOwnerSpokenInputId } from "./owner-input-ledger.ts";
import { entryTurnOrigin, isDecisiveOrigin, isHostContextEntry } from "./turn-origin.ts";

/** What one model call of the request's later turns cost, by the model that made it. */
export interface OrdinaryLateSpend {
	readonly provider: string;
	readonly model: string;
	readonly usd: number;
	readonly metered?: boolean;
}

/**
 * `pending`: the request still works or waits; `none`: it settled with nothing after the sent answer, or was cancelled.
 * A settled request reports what its turns after the sent answer cost (`spend`), answer or not.
 */
export type OrdinaryLateAnswer =
	| { readonly state: "pending" }
	| { readonly state: "none"; readonly spend: readonly OrdinaryLateSpend[] }
	| { readonly state: "ready"; readonly text: string; readonly spend: readonly OrdinaryLateSpend[] };

function isEnrolledOwnerEntry(entry: SessionEntry, index: number, openIdx: number): boolean {
	return (
		index === openIdx ||
		(entry.type === "message" &&
			entry.message.role === "user" &&
			entry.ownerInputId !== undefined &&
			isOwnerSpokenInputId(entry.ownerInputId))
	);
}

function findOrdinaryWorkEnrolledBounds(
	branch: readonly SessionEntry[],
	record: Pick<OrdinaryWorkRecord, "openingEntryId" | "frontierEntryId">,
): { readonly openIdx: number; readonly endIdx: number; readonly lastEnrolledIdx: number } | undefined {
	const openIdx = branch.findIndex((entry) => entry.id === record.openingEntryId);
	if (openIdx === -1) return undefined;
	const frontierIdx = branch.findIndex((entry) => entry.id === record.frontierEntryId);
	const endIdx = frontierIdx >= openIdx ? frontierIdx : branch.length - 1;
	let lastEnrolledIdx = openIdx;
	for (let i = endIdx; i > openIdx; i--) {
		const entry = branch[i];
		if (!entry || !isEnrolledOwnerEntry(entry, i, openIdx)) continue;
		const origin = entryTurnOrigin(entry);
		if (origin && (origin.k === "owner-channel" || origin.k === "owner-typed")) {
			lastEnrolledIdx = i;
			break;
		}
	}
	return { openIdx, endIdx, lastEnrolledIdx };
}

/**
 * The enrolled owner-spoken origin within `record` (through `record.frontierEntryId`) named by the latest correlated
 * `request_snapshot` after `lastEnrolledIdx`, or undefined when no such snapshot has landed yet.
 */
export function ordinaryWorkSnapshotOwner(
	branch: readonly SessionEntry[],
	record: Pick<OrdinaryWorkRecord, "openingEntryId" | "frontierEntryId">,
): TurnOriginRecord | undefined {
	const bounds = findOrdinaryWorkEnrolledBounds(branch, record);
	if (!bounds) return undefined;
	const { openIdx, endIdx, lastEnrolledIdx } = bounds;
	let matchedOrigin: TurnOriginRecord | undefined;
	for (let j = lastEnrolledIdx + 1; j < branch.length; j++) {
		const entry = branch[j];
		if (!entry) continue;
		if (
			j > endIdx &&
			entry.type === "message" &&
			entry.message.role === "user" &&
			!isUnenrolledOwnerChannelApproval(entry, entryTurnOrigin(entry))
		) {
			break;
		}
		if (entry.type !== "request_snapshot") continue;
		if (entry.requestOwnerChannel && entry.requestOwnerChannel !== "none") {
			const target = entry.requestOwnerChannel;
			for (let i = lastEnrolledIdx; i >= openIdx; i--) {
				const candidate = branch[i];
				if (!candidate || !isEnrolledOwnerEntry(candidate, i, openIdx)) continue;
				const origin = entryTurnOrigin(candidate);
				if (origin?.k === "owner-channel" && origin.channel === target.channel && origin.ref === target.ref) {
					matchedOrigin = origin;
					break;
				}
			}
		} else if (entry.requestOwnerChannel === "none" && entry.requestGoverningOrigin === "owner-typed") {
			for (let i = lastEnrolledIdx; i >= openIdx; i--) {
				const candidate = branch[i];
				if (!candidate || !isEnrolledOwnerEntry(candidate, i, openIdx)) continue;
				const origin = entryTurnOrigin(candidate);
				if (origin?.k === "owner-typed") {
					matchedOrigin = origin;
					break;
				}
			}
		}
	}
	return matchedOrigin;
}

/**
 * The latest enrolled owner-spoken origin belonging to `record` on `branch`: its opening entry, or the latest
 * owner-spoken follow-up that joined it up through `record.frontierEntryId`. Unenrolled owner-stamped entries
 * (such as approvals) inside the frontier never capture custody. Returns undefined if the opening is missing.
 */
export function governingOrdinaryWorkOrigin(
	branch: readonly SessionEntry[],
	record: Pick<OrdinaryWorkRecord, "openingEntryId" | "frontierEntryId">,
): TurnOriginRecord | undefined {
	const bounds = findOrdinaryWorkEnrolledBounds(branch, record);
	if (!bounds) return undefined;
	return ordinaryWorkSnapshotOwner(branch, record) ?? entryTurnOrigin(branch[bounds.lastEnrolledIdx]!);
}

/** Whether `entry` is an owner-channel approval turn (`ownerInputId` not owner-spoken) rather than a joined owner request. */
export function isUnenrolledOwnerChannelApproval(entry: SessionEntry, origin: TurnOriginRecord | undefined): boolean {
	return (
		entry.type === "message" &&
		entry.message.role === "user" &&
		entry.ownerInputId !== undefined &&
		!isOwnerSpokenInputId(entry.ownerInputId) &&
		origin?.k === "owner-channel"
	);
}

/**
 * What the request of `record` owes after the answer at `afterEntryId`, read from `turns()` (the branch from that answer
 * on, read only once the request settled): the last final answer of its later turns, up to the next decisive input, or
 * undefined if `afterEntryId` is not present on the supplied branch.
 */
export function readOrdinaryLateAnswer(
	record: OrdinaryWorkRecord | undefined,
	turns: () => readonly SessionEntry[],
	afterEntryId: string,
	settlePending = false,
): OrdinaryLateAnswer | undefined {
	if (!record) return { state: "none", spend: [] };
	// A request held because its worker kept it waiting, or paused at an interrupted recoverable checkpoint, still settles later.
	const pending =
		record.status === "active" ||
		record.status === "waiting" ||
		(record.status === "unverified" && record.reason === "process_interrupted") ||
		awaitsLaunchedWork(record);
	if (pending && !settlePending) return { state: "pending" };
	const read = turns();
	const start = read.findIndex((entry) => entry.id === afterEntryId);
	if (start === -1) return undefined;
	let answer: string | undefined;
	let snapshotMetered: { readonly provider: string; readonly modelId: string; readonly metered: boolean } | undefined;
	let inApprovalTurn = false;
	const spend: OrdinaryLateSpend[] = [];
	for (const entry of read.slice(start + 1)) {
		if (isHostContextEntry(entry)) continue;
		if (entry.type === "custom_message" && entry.customType === ORDINARY_WORK_CONTINUATION_TYPE) {
			inApprovalTurn = false;
			snapshotMetered = undefined;
			continue;
		}
		if (entry.type === "request_snapshot") {
			if (inApprovalTurn) continue;
			snapshotMetered =
				typeof entry.metered === "boolean"
					? { provider: entry.provider, modelId: entry.modelId, metered: entry.metered }
					: undefined;
			continue;
		}
		const origin = entryTurnOrigin(entry);
		if (origin && isDecisiveOrigin(origin)) {
			if (isUnenrolledOwnerChannelApproval(entry, origin)) {
				inApprovalTurn = true;
				snapshotMetered = undefined;
				continue;
			}
			break;
		}
		if (inApprovalTurn || entry.type !== "message" || entry.message.role !== "assistant") continue;
		const message = entry.message;
		const usd = message.usage?.cost?.total ?? 0;
		const metered =
			snapshotMetered && snapshotMetered.provider === message.provider && snapshotMetered.modelId === message.model
				? snapshotMetered.metered
				: undefined;
		snapshotMetered = undefined;
		if (usd > 0)
			spend.push({
				provider: message.provider,
				model: message.model,
				usd,
				...(metered !== undefined ? { metered } : {}),
			});
		if (message.stopReason !== "stop" && message.stopReason !== "length") continue;
		const text = assistantAnswerTextParts(message).filter(Boolean).join("\n").trim();
		if (text) answer = text;
	}
	// A cancelled or pending-settled request still reports what its later turns spent; only its answer is suppressed.
	return !pending && answer && record.status !== "cancelled"
		? { state: "ready", text: answer, spend }
		: { state: "none", spend };
}
