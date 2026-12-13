/** Tracks durable linked-turn cancellations across pause and early closure, independently of outcome delivery. */
import { harnessLog } from "../../kernel/harness-log.ts";
import type { AttemptRuntimeState } from "../orchestration/task-runtime-state.ts";
import type { LinkedLeaderPort } from "./leader-controller-ports.ts";
import type { DelegationRecord } from "./leader-delegation-ledger.ts";

export class LinkedLeaderStops {
	private readonly goals = new Map<string, { resumeId?: string; confirmed: Set<string> }>();
	private readonly stop: LinkedLeaderPort["stop"];

	constructor(stop: LinkedLeaderPort["stop"]) {
		this.stop = stop;
	}

	retain(objectiveIds: ReadonlySet<string>): void {
		for (const id of this.goals.keys()) if (!objectiveIds.has(id)) this.goals.delete(id);
	}

	/** A missing job record remains pending until cancellation or an executor result is durably recorded. */
	confirm(
		record: DelegationRecord,
		machine: string,
		turns: readonly AttemptRuntimeState[],
		reason: Parameters<LinkedLeaderPort["stop"]>[2],
	): boolean {
		let stops = this.goals.get(record.objectiveId);
		if (!stops || stops.resumeId !== record.lastResumeId) {
			stops = { resumeId: record.lastResumeId, confirmed: new Set() };
			this.goals.set(record.objectiveId, stops);
		}
		const pending = turns.filter((turn) => !stops.confirmed.has(turn.attemptId));
		if (!pending.length) return true;
		try {
			for (const attemptId of this.stop(machine, pending, reason)) stops.confirmed.add(attemptId);
		} catch (error) {
			harnessLog.warn("leaders", "a linked leader cancellation could not be confirmed", () => ({
				objectiveId: record.objectiveId,
				error: error instanceof Error ? error.message : String(error),
			}));
		}
		return pending.every((turn) => stops.confirmed.has(turn.attemptId));
	}
}
