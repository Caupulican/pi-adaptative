/**
 * The owner's decisions on held drafts, recorded against the session branch through an append
 * callback: no model and no side effect beyond the draft state entries. Approving binds the draft to its complete call
 * (`callDigest`) and to the delivery that carries the approval (`by.ref`); the remote-owner edge admits that call once
 * (`consumeOwnerApproval` in `agent-session-edge.ts`). A draft approved again stays approved and nothing is written.
 */

import {
	getL2bRuntimePort,
	OUTWARD_DRAFT_CUSTOM_TYPE,
	OUTWARD_DRAFT_STATE_CUSTOM_TYPE,
	type OutwardDraftStateRecordRef as OutwardDraftStateRecord,
} from "../../kernel/l2b-runtime-ports.ts";
import type {
	OwnerDecisionByRef as OwnerDecisionBy,
	OwnerDraftDecisionsRef,
	OwnerDraftViewRef,
} from "../../kernel/l2b-tool-ports.ts";
import type { SessionEntry, SessionManager } from "../../kernel/node.ts";
import { appendCommittedCustomEntry } from "../../kernel/session/session-append-receipt.ts";
import type { NestedCallPurpose } from "../../kernel/tool-contracts/nested-tool-call-contracts.ts";
import type { LiveRunOrigin } from "../../kernel/turn-origin.ts";
import { AgentToolPolicyDeniedError } from "../../kernel/types.ts";
import type { EdgeClass, EdgeOperation } from "./edge-policy.ts";
import { ownerCallDigest } from "./owner-draft-rendering.ts";

type EdgeCall = { readonly toolName: string; readonly args: unknown };
type TypedOwnerDraftView = Omit<OwnerDraftViewRef, "classes" | "purpose"> & {
	readonly classes: readonly EdgeClass[];
	readonly purpose?: NestedCallPurpose;
};
type OwnerDraftDecisions = Omit<OwnerDraftDecisionsRef, "drafts"> & { drafts(): readonly TypedOwnerDraftView[] };

export interface OwnerDraftDecisionDeps {
	getBranch(): readonly SessionEntry[];
	appendCustomEntry(customType: string, data: unknown): void;
	/** The run in progress (`RunTurnOrigin.live()`): its decisive origin and whether the run's own messages decided it. */
	getLiveRun?(): LiveRunOrigin | undefined;
	/** Whether the approval delivery with `ref` is still queued (delivered, not yet accepted or dropped). */
	isApprovalDeliveryPending?(ref: string): boolean;
	now?(): number;
}

export function createOwnerDraftDecisions(deps: OwnerDraftDecisionDeps): OwnerDraftDecisions {
	const states = () => {
		const liveRun = deps.getLiveRun?.();
		const branch = deps.getBranch();
		const nowMs = deps.now?.() ?? Date.now();
		const drafts = getL2bRuntimePort().outwardDraftStates(branch, liveRun?.origin.k === "owner-typed", {
			...(liveRun ? { liveRun } : {}),
			...(deps.isApprovalDeliveryPending
				? { isApprovalDeliveryPending: (ref: string) => deps.isApprovalDeliveryPending?.(ref) === true }
				: {}),
			nowMs,
		});
		return { drafts, nowMs };
	};
	const decision = (id: string, by: OwnerDecisionBy) => {
		const { drafts, nowMs } = states();
		const draft = drafts.find(({ record }) => record.id === id);
		const append = (answer: { state: "approved"; callDigest: string } | { state: "denied" }) => {
			const { channel, senderDigest, ref, eventDigest } = by;
			deps.appendCustomEntry(OUTWARD_DRAFT_STATE_CUSTOM_TYPE, {
				version: 1,
				id,
				at: new Date(nowMs).toISOString(),
				by: { channel, senderDigest, ref, eventDigest },
				...answer,
			} satisfies OutwardDraftStateRecord);
		};
		return { draft, append };
	};
	return {
		drafts: () => states().drafts.map((state) => getL2bRuntimePort().ownerDraftView(state) as TypedOwnerDraftView),
		approve(draftId, by, policy) {
			const { draft, append } = decision(draftId, by);
			if (!draft) return "absent";
			// An approval still active on an expired draft admits nothing (the edge reads `state`): the answer says so.
			if (draft.unexpiredState === "approved" && draft.state === "expired") return "expired";
			if (draft.unexpiredState !== "pending") return draft.unexpiredState;
			const { record } = draft;
			const remote = record.origin.k === "owner-channel";
			if (
				record.callDigest === undefined ||
				record.rendering === undefined ||
				record.operations.some((operation) => policy.terminalOnlyClasses.includes(operation.class)) ||
				(remote && (record.ownerSender === undefined || record.ownerSender !== by.senderDigest))
			)
				return "terminal-only";
			if (draft.state === "expired") return "expired";
			append({ state: "approved", callDigest: record.callDigest });
			return "approved";
		},
		deny(draftId, by) {
			const { draft, append } = decision(draftId, by);
			if (!draft) return "absent";
			if (draft.state !== "pending" && draft.state !== "approved") return draft.state;
			append({ state: "denied" });
			return "denied";
		},
	};
}

/** Only a started owner call can settle its matching drafts. Recheck the branch and pending state at start. */
export function registerOutwardDraftRelease(
	manager: Pick<
		SessionManager,
		"getBranch" | "getCustomEntriesOnBranch" | "appendCustomEntry" | "captureBranchContext" | "getEntry"
	>,
	call: EdgeCall,
	readOperations: () => readonly EdgeOperation[],
	registerStart: (start: () => void) => void,
): void {
	if (!manager.getCustomEntriesOnBranch([OUTWARD_DRAFT_CUSTOM_TYPE]).length) return;
	const pending = () =>
		getL2bRuntimePort()
			.outwardDraftStates(manager.getBranch(), true)
			.filter(({ state }) => state === "pending" || state === "approved");
	const candidates = pending().filter(({ record }) => record.toolName === call.toolName);
	if (!candidates.length) return;
	const callDigest = ownerCallDigest(call.toolName, call.args);
	const ids = new Set<string>();
	let legacyDigest: string | undefined;
	for (const { record } of candidates) {
		if (record.callDigest !== undefined) {
			if (record.callDigest === callDigest) ids.add(record.id);
		} else {
			legacyDigest ??= getL2bRuntimePort().outwardOperationsDigest(call.toolName, readOperations());
			if (record.operationsDigest === legacyDigest) ids.add(record.id);
		}
	}
	if (!ids.size) return;
	const assertBranch = manager.captureBranchContext();
	const releaseAtStart = () => {
		try {
			assertBranch();
			if (ownerCallDigest(call.toolName, call.args) !== callDigest)
				throw new Error("The held call's arguments changed after admission.");
			const [first, ...others] = pending()
				.map(({ record }) => record.id)
				.filter((id) => ids.has(id));
			if (first) appendOutwardDraftReleased(manager, first, others);
		} catch (error) {
			throw new AgentToolPolicyDeniedError(
				`The held call did not start: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};
	registerStart(releaseAtStart);
}

/** One start receipt retires all matching drafts, including when publication reports a later observer failure. */
export function appendOutwardDraftReleased(
	manager: Pick<SessionManager, "appendCustomEntry" | "getEntry">,
	id: string,
	others: readonly string[] = [],
): void {
	const released: OutwardDraftStateRecord = {
		version: 1,
		id,
		state: "released",
		at: new Date().toISOString(),
		...(others.length ? { alsoReleased: others } : {}),
	};
	appendCommittedCustomEntry(manager, OUTWARD_DRAFT_STATE_CUSTOM_TYPE, released);
}
