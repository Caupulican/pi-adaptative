import { countHistoryWork, inheritHistoryWork } from "@caupulican/pi-ai/history-work";
import type { AgentContextPlanFn, AgentMessage } from "../kernel/index.ts";
import { messageHistoryVersion } from "../kernel/message-revision.ts";
import { createCustomMessage } from "../kernel/messages.ts";
import { VersionedMessageFilter } from "../kernel/prefix-fold.ts";
import { isContextPlanDispatchCurrent } from "../kernel/provider-request-planner.ts";
import {
	hiddenParentInputIds,
	isSkippedParentWake,
	PARENT_INPUT_WAKE_CUSTOM_TYPE,
	type ParentNoteSelection,
	PROACTIVE_ANGLE_CUSTOM_TYPE,
	parentEntryAdmitted,
	parentInputMetadataOfMessage,
	parentNoteMarker,
	proactiveAngleWakeEntryIds,
} from "../kernel/session/parent-input-ledger.ts";
import type { SessionManager } from "../kernel/session/session-manager.ts";
import { attachProviderHistoryNoteEvidence } from "./memory/continuous-chat-provider-history.ts";

function isThirdPartyNoteMessage(message: AgentMessage): boolean {
	if (message.role !== "custom" || !message.details || typeof message.details !== "object") return false;
	const details = message.details as Record<string, unknown>;
	if (details.thirdParty === true) return true;
	const original = details.originalDetails;
	return Boolean(
		original && typeof original === "object" && (original as Record<string, unknown>).thirdParty === true,
	);
}

/** A note body appears once; hide its saved copy while held or projected beside this submission’s owner. */
function savedInputId(message: AgentMessage): string | false {
	return message.role === "custom" ? (parentInputMetadataOfMessage(message)?.deliveryId ?? false) : false;
}

function matchesIds(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
	return left.size === right.size && [...left].every((id) => right.has(id));
}

function hiddenParentInput(
	message: AgentMessage,
	hiddenIds: ReadonlySet<string>,
	skipped: ReadonlySet<string>,
	isAngleInput: (entryId: string) => boolean,
): boolean {
	const id = savedInputId(message);
	if (id !== false && hiddenIds.has(id)) return true;
	return (
		skipped.size > 0 &&
		message.role === "custom" &&
		message.customType === PARENT_INPUT_WAKE_CUSTOM_TYPE &&
		isSkippedParentWake(
			{
				type: "custom_message",
				id: "",
				parentId: null,
				timestamp: "",
				customType: message.customType,
				content: message.content,
				display: message.display,
				details: message.details,
			},
			skipped,
			isAngleInput,
		)
	);
}

/** Only a pending selection can follow a checkpoint when the original owner has left the wire. */
function placeParentNotes(
	messages: AgentMessage[],
	batches: readonly ParentNoteSelection[],
	selection: ParentNoteSelection | undefined,
	ownerOf: (message: AgentMessage) => string | undefined,
): AgentMessage[] {
	const byOwner = new Map(batches.map((note) => [note.ownerInputId, note]));
	const rows = (note: ParentNoteSelection): AgentMessage[] => [
		createCustomMessage(
			"parent-note-selection",
			// Held notes may wait days for the owner: the saved time lets the model weigh their age.
			`${parentNoteMarker(note.selectionId)}\nHeld since ${new Date(Math.min(...note.messages.map((message) => message.timestamp))).toISOString()}; check current state before acting on any of them.`,
			false,
			undefined,
			new Date(note.messages[0]!.timestamp).toISOString(),
		),
		...note.messages,
	];
	const result: AgentMessage[] = [];
	for (const message of messages) {
		result.push(message);
		if (!byOwner.size) continue;
		const id = ownerOf(message);
		const note = id && byOwner.get(id);
		if (!note) continue;
		result.push(...rows(note));
		byOwner.delete(note.ownerInputId);
	}
	if (selection && byOwner.has(selection.ownerInputId)) {
		const checkpoint = result.findLastIndex((message) => message.role === "compactionSummary");
		result.splice(checkpoint < 0 ? result.length : checkpoint + 1, 0, ...rows(selection));
	}
	return result;
}

export type ParentInputProjectionSource = Pick<
	SessionManager,
	| "captureParentNotes"
	| "getBoundParentNotes"
	| "getParentNoteOwnerId"
	| "getPendingParentInputs"
	| "getActiveParentInputWake"
	| "getSkippedParentInputIds"
	| "getMessageEntryId"
> & {
	getEntry?: SessionManager["getEntry"];
	getBranch?: SessionManager["getBranch"];
	getSessionId?: SessionManager["getSessionId"];
	getProactiveAngleWakeEntryIds?: SessionManager["getProactiveAngleWakeEntryIds"];
};

/** One wrapper around the existing ICM/base plan: authorizes before filtering, keeps delivered notices anchored to their owner. */
export function projectParentInputs(
	base: AgentContextPlanFn,
	manager: ParentInputProjectionSource,
	getSubmissionEpoch: () => number | undefined,
): AgentContextPlanFn {
	let hidden: ReadonlySet<string> = new Set();
	let skippedIds: ReadonlySet<string> = new Set();
	const isAngleInput = (entryId: string): boolean => {
		const entry = manager.getEntry?.(entryId);
		return entry?.type === "custom_message" && entry.customType === PROACTIVE_ANGLE_CUSTOM_TYPE;
	};
	const isTailWakeInput = (entryId: string): boolean => {
		const entry = manager.getEntry?.(entryId);
		if (entry?.type !== "custom_message") return false;
		if (entry.customType === PROACTIVE_ANGLE_CUSTOM_TYPE) return true;
		if (entry.customType !== "routine-completion") return false;
		const d = entry.details as Record<string, unknown> | undefined;
		const o = d && typeof d === "object" ? (d.originalDetails as Record<string, unknown> | undefined) : undefined;
		return d?.thirdParty !== true && o?.thirdParty !== true;
	};
	const createFilter = (hiddenIds: ReadonlySet<string>, skipped: ReadonlySet<string>) =>
		new VersionedMessageFilter((message) => hiddenParentInput(message, hiddenIds, skipped, isAngleInput));
	let inputFilter = createFilter(hidden, skippedIds);
	let outputFilter = createFilter(hidden, skippedIds);
	// A compacted history can move or remove an owner. Always recheck the stamp at the cached position.
	const ownerPositions = new WeakMap<ParentNoteSelection, number>();
	return async (request, signal) => {
		const epoch = getSubmissionEpoch();
		const wake = manager.getActiveParentInputWake();
		const pending = new Set(manager.getPendingParentInputs().map((input) => input.metadata.deliveryId));
		const skipped = new Set(manager.getSkippedParentInputIds());
		const window = wake?.window;
		const sourceOf = (message: AgentMessage) => request.sourceMessage?.(message) ?? message;
		const admitted = (message: AgentMessage): boolean =>
			!window || parentEntryAdmitted(window, manager.getMessageEntryId(sourceOf(message)));
		const ownerOf = (message: AgentMessage) =>
			message.role === "user" ? manager.getParentNoteOwnerId(sourceOf(message)) : undefined;
		// Settled batches stay in the sent prefix only while their owner is admitted; pending/skipped have their own rules.
		const retained = manager.getBoundParentNotes(epoch).filter((note) => {
			if (note.inputs.some(({ deliveryId }) => pending.has(deliveryId) || skipped.has(deliveryId))) return false;
			const matches = (message: AgentMessage) => ownerOf(message) === note.ownerInputId && admitted(message);
			const position = ownerPositions.get(note);
			if (position !== undefined && request.messages[position] && matches(request.messages[position])) return true;
			const index = request.messages.findIndex(matches);
			if (index < 0) return false;
			ownerPositions.set(note, index);
			return true;
		});
		const projectedIds = retained.length ? new Set(pending) : pending;
		for (const note of retained) for (const input of note.inputs) projectedIds.add(input.deliveryId);
		const hiddenIds = hiddenParentInputIds(projectedIds, skipped, wake);
		const notesCurrent = (): boolean => {
			if (!retained.length) return true;
			const bound = new Set(manager.getBoundParentNotes(epoch));
			return retained.every((note) => bound.has(note));
		};
		if (!matchesIds(hidden, hiddenIds) || !matchesIds(skippedIds, skipped)) {
			hidden = hiddenIds;
			skippedIds = skipped;
			inputFilter = createFilter(hidden, skippedIds);
			outputFilter = createFilter(hidden, skippedIds);
		}
		const inputs = inputFilter;
		const outputs = outputFilter;
		const isCurrent = (): boolean => {
			if (getSubmissionEpoch() !== epoch) return false;
			const currentPending = manager.getPendingParentInputs();

			return (
				currentPending.length === pending.size &&
				currentPending.every((input) => pending.has(input.metadata.deliveryId)) &&
				wake?.wakeId === manager.getActiveParentInputWake()?.wakeId &&
				matchesIds(skipped, manager.getSkippedParentInputIds()) &&
				notesCurrent() &&
				(!selection || selection.isCurrent())
			);
		};
		const keep = (message: AgentMessage) => !hiddenParentInput(message, hiddenIds, skipped, isAngleInput);
		const keepInput = window ? (message: AgentMessage): boolean => admitted(message) && keep(message) : keep;
		const filter = (messages: AgentMessage[], projection: VersionedMessageFilter): AgentMessage[] =>
			hiddenIds.size === 0 && messageHistoryVersion(messages) ? messages : projection.filter(messages);
		const ordinarilyVisible = filter(request.messages, inputs);
		const messages = window ? ordinarilyVisible.filter(keepInput) : ordinarilyVisible;
		const windowNarrowsHistory = window?.hasExcludedHistory === true || messages.length !== ordinarilyVisible.length;
		// An owner can steer into this wake after it starts. Only the admitted window may select their held notes.
		const selection = manager.captureParentNotes(messages, epoch);
		const activeAngleWake = Boolean(wake?.inputs.some((item) => isAngleInput(item.entryId)));
		const tailWake =
			Boolean(wake?.inputs.some((item) => isTailWakeInput(item.entryId))) &&
			wake?.inputs.length === 1 &&
			window &&
			!windowNarrowsHistory &&
			!selection &&
			!retained.length
				? wake.wakeId
				: undefined;
		const sourceLength = request.messages.length;
		const sourcePrefix = Math.min(sourceLength, request.sentPrefixCount);
		let sentPrefixCount = sourcePrefix;
		if (messages.length !== sourceLength) {
			// Count the shorter side of the boundary. On a warm append the unsent tail is usually only one turn.
			const countPrefix = sourcePrefix <= sourceLength - sourcePrefix;
			let kept = 0;
			const end = countPrefix ? sourcePrefix : sourceLength;
			for (let index = countPrefix ? 0 : sourcePrefix; index < end; index++) {
				const message = request.messages[index];
				if (message && keepInput(message)) kept++;
			}
			if (countPrefix) countHistoryWork(request.messages, "oldRowsRead", sourcePrefix);
			sentPrefixCount = countPrefix ? kept : messages.length - kept;
		}
		const plan = await base(
			{
				...request,
				activeParentWakeId: tailWake,
				messages,
				sentPrefixCount,
				...(request.wire
					? {
							wire: {
								...request.wire,
								messages:
									hiddenIds.size === 0 && messages === request.messages
										? request.wire.messages
										: request.wire.messages?.filter(keepInput),
							},
						}
					: {}),
			},
			signal,
		);
		const projected = filter(plan.messages, outputs);
		const transientMessages = plan.transientMessages?.filter(keep);
		const history = plan.providerHistory;
		// A saved assistant exchange can end the detached window. Reopen the same manifest for the request only.
		const tail = wake && projected.findLast((row) => row.role !== "bashExecution" || !row.excludeFromContext);
		const resumeWake = wake && tail?.role === "assistant";
		const batches = selection ? [...retained, selection] : retained;
		const head = plan.nonCompactableHead ?? 0;
		const tailNoteBatches =
			batches.length > 0 &&
			!wake &&
			!windowNarrowsHistory &&
			batches.every((batch) => {
				const ownerIndex = projected.findIndex(
					(message) => message.role === "user" && ownerOf(message) === batch.ownerInputId,
				);
				return ownerIndex >= head && batch.messages.every((message) => !isThirdPartyNoteMessage(message));
			});
		if (tailNoteBatches && history) {
			const keys = batches.flatMap((batch) => batch.inputs.map((input) => `note:${input.deliveryId}`));
			if (keys.length > 0) {
				const isNoteCurrent = (): boolean => {
					if (getSubmissionEpoch() === epoch) {
						return notesCurrent() && (!selection || selection.isCurrent());
					}
					const currentPending = new Set(
						manager.getPendingParentInputs().map((input) => input.metadata.deliveryId),
					);
					const currentSkipped = new Set(manager.getSkippedParentInputIds());
					return batches.every((batch) =>
						batch.inputs.every(
							(input) => !currentPending.has(input.deliveryId) && !currentSkipped.has(input.deliveryId),
						),
					);
				};
				attachProviderHistoryNoteEvidence(history, [{ keys, isCurrent: isNoteCurrent }]);
			}
		}
		let requestMessages = batches.length ? placeParentNotes(projected, batches, selection, ownerOf) : projected;
		if (resumeWake && !selection) {
			requestMessages = [
				...requestMessages,
				{
					role: "user" as const,
					content: wake.content,
					timestamp: tail.timestamp,
				},
			];
		}
		const excludedEntryIds =
			manager.getProactiveAngleWakeEntryIds?.() ??
			(manager.getBranch ? proactiveAngleWakeEntryIds(manager.getBranch(), manager.getSessionId?.()) : undefined);
		inheritHistoryWork(projected, requestMessages);
		return {
			...plan,
			...(resumeWake && !selection ? { hasRequestOnlySuffix: true } : {}),
			...(transientMessages ? { transientMessages } : {}),
			...((excludedEntryIds && excludedEntryIds.size > 0) || activeAngleWake
				? {
						excludeToolActivation: (message: AgentMessage) => {
							const entryId = manager.getMessageEntryId(sourceOf(message));
							if (entryId !== undefined) return excludedEntryIds?.has(entryId) === true;
							return activeAngleWake;
						},
					}
				: {}),
			// A mid-history selection or a restricted window requires its own history. A tail wake or tail note batch can extend it.
			...(((batches.length && !tailNoteBatches) || windowNarrowsHistory || (wake && !resumeWake && !tailWake)) &&
			history
				? {
						providerHistory: {
							...history,
							offer: () => undefined,
							accept: (candidate, messages, lastSource) =>
								history.accept({ ...candidate, nativeHistory: false }, messages, lastSource),
						} satisfies typeof history,
					}
				: {}),
			messages: requestMessages,
			isCurrent: () => isCurrent() && plan.isCurrent?.() !== false,
			...((wake || retained.length > 0) && {
				isDispatchCurrent: () =>
					getSubmissionEpoch() === epoch &&
					manager.getActiveParentInputWake()?.wakeId === wake?.wakeId &&
					notesCurrent() &&
					(!selection || selection.isCurrent()) &&
					isContextPlanDispatchCurrent(plan),
			}),
			prepareCommit: () => isCurrent() && plan.prepareCommit?.() !== false,
		};
	};
}
