/**
 * Objective Stall Fingerprinting and Progress Tracking.
 * Host-derived progress and stall detection independent of worker rhetoric.
 */

import { createHash } from "node:crypto";

import type { TaskRuntimeProjection } from "../orchestration/task-runtime-state.ts";
import { type CandidateSnapshot, captureCandidateSnapshotAsync } from "../system-one/candidate-snapshot.ts";

export async function captureOptionalSnapshot(repoRoot: string | undefined): Promise<CandidateSnapshot | undefined> {
	if (!repoRoot) return undefined;
	try {
		return await captureCandidateSnapshotAsync(repoRoot);
	} catch {
		return undefined;
	}
}

export interface ObjectiveEvidenceProgress {
	readonly progressRevision?: number;
	readonly verifiedEvidenceIds?: readonly string[];
	readonly workspaceDigest?: string;
}

/** A stable digest of the objective definition and accepted evidence. New attempts alone have no effect. */
export function evidenceMarkerOf(
	snapshot: TaskRuntimeProjection | undefined,
	objectiveId: string,
	progress?: ObjectiveEvidenceProgress,
): number {
	const objective = snapshot?.objectives[objectiveId];
	const evidence = objective?.evidence.filter((item) => item.trusted) ?? [];
	evidence.sort((left, right) => left.evidenceId.localeCompare(right.evidenceId));
	const cursor = objective?.goalSource;
	const hasProgress =
		progress !== undefined &&
		(progress.progressRevision !== undefined ||
			progress.verifiedEvidenceIds !== undefined ||
			progress.workspaceDigest !== undefined);
	const verifiedIds =
		hasProgress && progress?.verifiedEvidenceIds ? [...progress.verifiedEvidenceIds].sort() : undefined;
	const subject = [
		objective?.objective.description,
		objective?.objective.acceptanceCriteria,
		cursor?.lastCorrection?.ownerEntryId,
		cursor?.correctedOutcomeProof,
		evidence,
		...(hasProgress ? [progress!.progressRevision, verifiedIds, progress!.workspaceDigest] : []),
	];
	const digest = createHash("sha256").update(JSON.stringify(subject)).digest();
	// Use a separate numeric range from the legacy count, within SQLite's exact JavaScript integer range.
	return 2 ** 48 + digest.readUIntBE(0, 6);
}

/** Tracks per-objective verified progress markers so stale route-history counts do not trigger false stalls. */
export class ObjectiveProgressMarkerGuard {
	private readonly lastByObjective = new Map<string, number>();

	apply(objectiveId: string, marker: number, stall: StallEvaluation): StallEvaluation {
		const previous = this.lastByObjective.get(objectiveId);
		if (previous !== undefined && previous !== marker && stall.repeatedWithoutNewEvidence) {
			return { ...stall, stalled: false, repeatedWithoutNewEvidence: false, reason: undefined };
		}
		return stall;
	}

	record(objectiveId: string, marker: number): void {
		this.lastByObjective.set(objectiveId, marker);
	}

	async evaluateWithProgress(
		objectiveId: string,
		runtime: TaskRuntimeProjection,
		progress: ObjectiveEvidenceProgress,
		evaluateStall: (marker: number) => StallEvaluation | Promise<StallEvaluation>,
	): Promise<{ marker: number; stall: StallEvaluation }> {
		const marker = evidenceMarkerOf(runtime, objectiveId, progress);
		return { marker, stall: this.apply(objectiveId, marker, await evaluateStall(marker)) };
	}
}

export interface StallEvaluation {
	readonly stalled: boolean;
	readonly stallTurns: number;
	readonly repeatedWithoutNewEvidence: boolean;
	readonly fingerprint: string;
	readonly reason?: string;
}

export interface StallTrackerState {
	lastProgressRevision: number;
	stallTurns: number;
	strategyHistory: readonly string[];
}

export class ObjectiveStallDetector {
	private readonly maxStallTurns: number;
	private lastProgressRevision = 0;
	private stallTurns = 0;
	private strategyHistory: string[] = [];

	constructor(options?: { maxStallTurns?: number }) {
		this.maxStallTurns = options?.maxStallTurns ?? 3;
	}

	/**
	 * Computes a deterministic SHA-256 fingerprint for a strategy/action proposal.
	 */
	static computeStrategyFingerprint(action: {
		route: string;
		targetRequirementIds?: readonly string[];
		targetHypothesisIds?: readonly string[];
		plannedActions?: readonly string[];
	}): string {
		const norm = {
			route: action.route,
			reqs: action.targetRequirementIds && [...new Set(action.targetRequirementIds)].sort(),
			hyps: action.targetHypothesisIds && [...new Set(action.targetHypothesisIds)].sort(),
			acts: [...(action.plannedActions ?? [])].sort(),
		};
		return createHash("sha256").update(JSON.stringify(norm)).digest("hex").slice(0, 16);
	}

	/**
	 * Evaluates stall state based on canonical progress revision and strategy history.
	 * Waiting (e.g. worker in flight or tool executing) is explicitly NOT a stall.
	 */
	evaluate(input: {
		currentRevision: number;
		isWaiting?: boolean;
		currentStrategyFingerprint?: string;
	}): StallEvaluation {
		const fingerprint = input.currentStrategyFingerprint ?? "empty_strategy";

		// Waiting is explicitly not a stall (Rule 23).
		if (input.isWaiting) {
			return {
				stalled: false,
				stallTurns: this.stallTurns,
				repeatedWithoutNewEvidence: false,
				fingerprint,
				reason: "waiting_in_flight",
			};
		}

		// Check if canonical progress revision advanced (Rule 20: material state change required).
		if (input.currentRevision > this.lastProgressRevision) {
			this.lastProgressRevision = input.currentRevision;
			this.stallTurns = 0;
			this.strategyHistory = [fingerprint];
			return {
				stalled: false,
				stallTurns: 0,
				repeatedWithoutNewEvidence: false,
				fingerprint,
			};
		}

		// Revision did not advance
		this.stallTurns++;

		// Detect repeated strategy without new evidence (Rule 22).
		const previousOccurrences = this.strategyHistory.filter((f) => f === fingerprint).length;
		this.strategyHistory.push(fingerprint);
		if (this.strategyHistory.length > 20) {
			this.strategyHistory.shift();
		}

		const repeatedWithoutNewEvidence = previousOccurrences >= 2;
		const stalled = this.stallTurns >= this.maxStallTurns || repeatedWithoutNewEvidence;

		return {
			stalled,
			stallTurns: this.stallTurns,
			repeatedWithoutNewEvidence,
			fingerprint,
			reason: repeatedWithoutNewEvidence
				? "repeated_strategy_without_new_evidence"
				: stalled
					? `max_stall_turns_exceeded (${this.stallTurns}/${this.maxStallTurns})`
					: undefined,
		};
	}

	/**
	 * Explicitly resets stall tracking (e.g. on new objective or fresh worker handoff).
	 */
	reset(initialRevision = 0): void {
		this.lastProgressRevision = initialRevision;
		this.stallTurns = 0;
		this.strategyHistory = [];
	}

	getState(): Readonly<StallTrackerState> {
		return {
			lastProgressRevision: this.lastProgressRevision,
			stallTurns: this.stallTurns,
			strategyHistory: [...this.strategyHistory],
		};
	}
}
