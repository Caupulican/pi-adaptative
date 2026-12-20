/** Session prefix identity and the single pending provider turn. Only an accepted result publishes a staged rewrite. */

import type { CacheLaneModel } from "../../kernel/cache-lane.ts";
import { sha256Json } from "../../kernel/utils/sha256.ts";
import type { ContextGcReport } from "../context/context-gc-report.ts";
import type { PrefixEpoch, PrefixMutation, PromptPrefix, TurnFrame } from "./contracts.ts";
import { PrefixCustodyGate, type PrefixMutationDecision } from "./prefix-custody-gate.ts";

/** Prepared summaries persist this identity. Include the endpoint without storing a URL in a session. */
export function laneFingerprintForModel(model: CacheLaneModel | undefined): string {
	return model ? sha256Json([model.api, model.provider, model.id, model.baseUrl]) : "unassigned";
}

export interface ContextEngineOptions {
	readonly laneFingerprint: string;
	readonly initialEpoch?: number;
	readonly sentPrefixCount?: number;
	readonly warm?: boolean;
	readonly gate?: PrefixCustodyGate;
}

interface PendingTurn {
	readonly frame: TurnFrame;
	readonly detach?: () => void;
	committed?: { prefix: PromptPrefix; deferred: PrefixMutation[] };
}

export class ContextEngine {
	private readonly gate: PrefixCustodyGate;
	private readonly deferredCold: PrefixMutation[] = [];
	private prefix: PromptPrefix;
	private active?: PendingTurn;
	private frameSeq = 0;

	constructor(options: ContextEngineOptions) {
		this.gate = options.gate ?? new PrefixCustodyGate();
		this.prefix = {
			epoch: { epoch: options.initialEpoch ?? 0, laneFingerprint: options.laneFingerprint },
			sentPrefixCount: options.sentPrefixCount ?? 0,
			warm: options.warm ?? false,
		};
	}

	get epoch(): PrefixEpoch {
		return this.prefix.epoch;
	}

	get currentPrefix(): PromptPrefix {
		return this.prefix;
	}

	epochFor(model: CacheLaneModel): PrefixEpoch {
		return { epoch: this.epoch.epoch, laneFingerprint: laneFingerprintForModel(model) };
	}

	selectLane(model: CacheLaneModel | undefined): void {
		const lane = laneFingerprintForModel(model);
		if (this.epoch.laneFingerprint !== lane) this.resetHistory(lane);
	}

	resetHistory(nextLaneFingerprint = this.epoch.laneFingerprint): void {
		this.applyMutation({
			kind: "lane_reset",
			expectedEpoch: this.epoch,
			nextLaneFingerprint,
			reason: "session lane changed",
		});
	}

	applyMutation(mutation: PrefixMutation): PrefixMutationDecision {
		const { decision, prefix } = this.gate.apply(this.prefix, mutation);
		if (decision.allowed) {
			if (decision.advancesEpoch) this.rollbackTurn();
			this.prefix = prefix;
			if (mutation.kind === "lane_reset") this.deferredCold.length = 0;
		}
		return decision;
	}

	/** Plan previews do not reserve the lane. A new dispatch supersedes an unanswered attempt. */
	commitRequest(
		model: CacheLaneModel | undefined,
		rewrite: ContextGcReport["sentPrefixRewrite"],
		signal?: AbortSignal,
	): TurnFrame {
		signal?.throwIfAborted();
		this.rollbackTurn();
		if (model) this.selectLane(model);
		const frame = this.beginTurn(undefined, signal);
		try {
			const changes: PrefixMutation[] = [];
			if (rewrite?.admit) {
				const { earliestIndex, reason } = rewrite;
				changes.push({
					kind: "gc_pack",
					expectedEpoch: frame.baseEpoch,
					earliestIndex,
					priced: true,
					admitted: true,
					reason,
				});
			}
			this.commitTurn(changes);
			return frame;
		} catch (error) {
			this.rollbackTurn(frame);
			throw error;
		}
	}

	beginTurn(id = `turn-${++this.frameSeq}`, signal?: AbortSignal): TurnFrame {
		if (this.active) throw new Error(`Turn frame ${this.active.frame.id} is already active`);
		const frame = { id, baseEpoch: this.epoch };
		const abort = () => this.rollbackTurn(frame);
		signal?.addEventListener("abort", abort, { once: true });
		this.active = { frame, detach: () => signal?.removeEventListener("abort", abort) };
		return frame;
	}

	isCurrent(frame: TurnFrame): boolean {
		return this.active?.frame === frame && this.epoch === frame.baseEpoch;
	}

	commitTurn(mutations: readonly PrefixMutation[]): void {
		if (!this.active || this.active.committed) throw new Error("No open turn frame");
		let prefix = this.prefix;
		const deferred: PrefixMutation[] = [];
		for (const mutation of mutations) {
			const result = this.gate.apply(prefix, mutation);
			if (result.decision.allowed) prefix = result.prefix;
			else if (result.decision.deferToColdMoment && mutation.kind === "cold_skill_swap") deferred.push(mutation);
			else
				throw new Error(
					`Prefix mutation rejected during commit (${result.decision.code}): ${result.decision.reason}`,
				);
		}
		this.active.committed = { prefix, deferred };
	}

	/** The planner freezes the durable extent before dispatch. Never count a late assistant or a projected view. */
	acceptTurn(frame = this.active?.frame, sentPrefixCount?: number): void {
		if (!frame || !this.isCurrent(frame) || !this.active?.committed)
			throw new Error("No current committed turn frame");
		const { prefix, deferred } = this.active.committed;
		this.prefix = sentPrefixCount === undefined ? prefix : { ...prefix, sentPrefixCount, warm: true };
		this.deferredCold.push(...deferred);
		this.release();
	}

	rollbackTurn(frame = this.active?.frame): void {
		if (frame && frame === this.active?.frame) this.release();
	}

	private release(): void {
		this.active?.detach?.();
		this.active = undefined;
	}

	pendingColdCount(): number {
		return this.deferredCold.length;
	}

	drainColdMoment(_reason?: string): readonly string[] {
		this.prefix = { ...this.prefix, warm: false };
		return this.deferredCold.splice(0).map((mutation) => {
			if (mutation.kind === "cold_skill_swap")
				this.applyMutation({ ...mutation, expectedEpoch: this.epoch, atColdBoundary: true });
			return mutation.kind;
		});
	}
}
