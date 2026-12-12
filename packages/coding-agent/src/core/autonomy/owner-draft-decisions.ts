/**
 * The owner's decisions on held drafts, recorded against the session branch through an append
 * callback: no model and no side effect beyond the draft state entries. Approving binds the draft to its complete call
 * (`callDigest`) and to the delivery that carries the approval (`by.ref`); the remote-owner edge admits that call once
 * (`consumeOwnerApproval` in `agent-session-edge.ts`). A draft approved again stays approved and nothing is written.
 */

import type { SessionEntry, SessionManager } from "../../kernel/node.ts";
import { SessionAppendCommittedError } from "../../kernel/session/session-append-receipt.ts";
import { AgentToolPolicyDeniedError } from "../../kernel/types.ts";
import {
	type EdgeCall,
	OUTWARD_DRAFT_CUSTOM_TYPE,
	OUTWARD_DRAFT_STATE_CUSTOM_TYPE,
	type OutwardDraftStateRecord,
	outwardDraftStates,
	outwardOperationsDigest,
	ownerDraftView,
} from "../agent-session-edge.ts";
import type { OwnerDecisionBy, OwnerDraftDecisions } from "../channels/owner-channel-types.ts";
import type { LiveRunOrigin } from "../turn-origin.ts";
import type { EdgeOperation } from "./edge-policy.ts";
import { ownerCallDigest } from "./owner-draft-rendering.ts";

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
		const drafts = outwardDraftStates(branch, liveRun?.origin.k === "owner-typed", {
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
		drafts: () => states().drafts.map(ownerDraftView),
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
		outwardDraftStates(manager.getBranch(), true).filter(({ state }) => state === "pending" || state === "approved");
	const candidates = pending().filter(({ record }) => record.toolName === call.toolName);
	if (!candidates.length) return;
	const callDigest = ownerCallDigest(call.toolName, call.args);
	const ids = new Set<string>();
	let legacyDigest: string | undefined;
	for (const { record } of candidates) {
		if (record.callDigest !== undefined) {
			if (record.callDigest === callDigest) ids.add(record.id);
		} else {
			legacyDigest ??= outwardOperationsDigest(call.toolName, readOperations());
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
	try {
		manager.appendCustomEntry(OUTWARD_DRAFT_STATE_CUSTOM_TYPE, released);
	} catch (error) {
		if (!(error instanceof SessionAppendCommittedError) || error.receipt.entries.length !== 1) throw error;
		const committed = manager.getEntry(error.receipt.entries[0]!.id);
		if (
			committed?.type !== "custom" ||
			committed.customType !== OUTWARD_DRAFT_STATE_CUSTOM_TYPE ||
			committed.data !== released
		)
			throw error;
	}
}
