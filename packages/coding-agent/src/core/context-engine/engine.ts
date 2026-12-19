/** Layer 2A context engine owning PrefixEpoch, TurnFrame lifecycle, contributors, and cold-moment deferrals. */

import {
	type DeferredColdMutation,
	type PrefixEpoch,
	type PrefixMutation,
	type PromptPrefix,
	samePrefixEpoch,
	type TurnContributor,
	type TurnFrame,
	type TurnFramePhase,
} from "./contracts.ts";
import { PrefixCustodyGate, type PrefixMutationDecision } from "./prefix-custody-gate.ts";

export interface ContextEngineOptions {
	readonly laneFingerprint: string;
	readonly initialEpoch?: number;
	readonly sentPrefixCount?: number;
	readonly warm?: boolean;
	readonly gate?: PrefixCustodyGate;
}

interface PendingFrameState {
	readonly id: string;
	readonly baseEpoch: PrefixEpoch;
	phase: TurnFramePhase;
	mutations: PrefixMutation[];
	resultingEpoch: PrefixEpoch;
	deferred: DeferredColdMutation[];
}

export class ContextEngine {
	private readonly gate: PrefixCustodyGate;
	private readonly contributors = new Map<string, TurnContributor>();
	private readonly deferredCold: DeferredColdMutation[] = [];
	private prefix: PromptPrefix;
	private activeFrame: PendingFrameState | undefined;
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

	registerContributor(contributor: TurnContributor): () => void {
		this.contributors.set(contributor.id, contributor);
		return () => {
			if (this.contributors.get(contributor.id) === contributor) {
				this.contributors.delete(contributor.id);
			}
		};
	}

	markCold(): void {
		this.prefix = { ...this.prefix, warm: false };
	}

	markWarm(): void {
		this.prefix = { ...this.prefix, warm: true };
	}

	/** Validate and immediately apply one prefix mutation outside a turn frame. */
	applyMutation(mutation: PrefixMutation): PrefixMutationDecision {
		const { decision, prefix } = this.gate.apply(this.prefix, mutation);
		if (decision.allowed) this.prefix = prefix;
		return decision;
	}

	beginTurn(id?: string): TurnFrame {
		if (this.activeFrame && (this.activeFrame.phase === "open" || this.activeFrame.phase === "committed")) {
			throw new Error(`Turn frame ${this.activeFrame.id} is already ${this.activeFrame.phase}`);
		}
		const state: PendingFrameState = {
			id: id ?? `turn-${++this.frameSeq}`,
			baseEpoch: this.prefix.epoch,
			phase: "open",
			mutations: [],
			resultingEpoch: this.prefix.epoch,
			deferred: [],
		};
		this.activeFrame = state;
		return this.snapshotFrame(state);
	}

	commitTurn(mutations: readonly PrefixMutation[] = []): TurnFrame {
		const state = this.requireActiveFrame();
		if (state.phase !== "open") {
			throw new Error(`Invalid turn frame transition: ${state.phase} -> committed`);
		}
		const baseSnapshot = this.snapshotFrame(state);
		const gathered: PrefixMutation[] = [...mutations];
		for (const contributor of this.contributors.values()) {
			const produced = contributor.prepare?.(baseSnapshot);
			if (produced) gathered.push(...produced);
		}
		let simulated = this.prefix;
		const accepted: PrefixMutation[] = [];
		const deferred: DeferredColdMutation[] = [];
		for (const mutation of gathered) {
			const { decision, prefix } = this.gate.apply(simulated, mutation);
			if (decision.allowed) {
				accepted.push(mutation);
				simulated = prefix;
				continue;
			}
			if (decision.deferToColdMoment && mutation.kind === "cold_skill_swap") {
				deferred.push({
					kind: mutation.kind,
					reason: decision.reason,
					apply: () => {
						this.applyMutation({
							...mutation,
							expectedEpoch: this.prefix.epoch,
							atColdBoundary: true,
						});
					},
				});
				continue;
			}
			throw new Error(`Prefix mutation rejected during commit (${decision.code}): ${decision.reason}`);
		}
		state.mutations = accepted;
		state.deferred = deferred;
		state.resultingEpoch = simulated.epoch;
		state.phase = "committed";
		return this.snapshotFrame(state);
	}

	acceptTurn(nextEpoch?: PrefixEpoch): TurnFrame {
		const state = this.requireActiveFrame();
		if (state.phase !== "committed") {
			throw new Error(`Invalid turn frame transition: ${state.phase} -> accepted`);
		}
		if (!samePrefixEpoch(this.prefix.epoch, state.baseEpoch)) {
			throw new Error(
				`Cannot accept turn frame ${state.id}: base epoch ${state.baseEpoch.epoch} is stale for ${this.prefix.epoch.epoch}`,
			);
		}
		let nextPrefix = this.prefix;
		for (const mutation of state.mutations) {
			const { decision, prefix } = this.gate.apply(nextPrefix, mutation);
			if (!decision.allowed) {
				throw new Error(`Prefix mutation rejected during accept (${decision.code}): ${decision.reason}`);
			}
			nextPrefix = prefix;
		}
		if (nextEpoch !== undefined) {
			if (
				nextEpoch.epoch < nextPrefix.epoch.epoch ||
				(nextEpoch.epoch === nextPrefix.epoch.epoch &&
					nextEpoch.laneFingerprint !== nextPrefix.epoch.laneFingerprint)
			) {
				throw new Error(`Cannot accept turn frame ${state.id} with non-monotonic epoch ${nextEpoch.epoch}`);
			}
			nextPrefix = { ...nextPrefix, epoch: nextEpoch };
		}
		this.prefix = nextPrefix;
		for (const pending of state.deferred) this.deferredCold.push(pending);
		state.resultingEpoch = this.prefix.epoch;
		state.phase = "accepted";
		this.activeFrame = undefined;
		const snapshot = this.snapshotFrame(state);
		for (const contributor of this.contributors.values()) contributor.accept?.(snapshot);
		return snapshot;
	}

	rollbackTurn(): TurnFrame {
		const state = this.requireActiveFrame();
		if (state.phase !== "open" && state.phase !== "committed") {
			throw new Error(`Invalid turn frame transition: ${state.phase} -> rolled_back`);
		}
		state.mutations = [];
		state.deferred = [];
		state.resultingEpoch = state.baseEpoch;
		state.phase = "rolled_back";
		this.activeFrame = undefined;
		const snapshot = this.snapshotFrame(state);
		for (const contributor of this.contributors.values()) contributor.rollback?.(snapshot);
		return snapshot;
	}

	enqueueColdDeferral(entry: DeferredColdMutation): void {
		this.deferredCold.push(entry);
	}

	pendingColdCount(): number {
		return this.deferredCold.length;
	}

	drainColdMoment(_reason?: string): readonly string[] {
		if (this.deferredCold.length === 0) return [];
		this.markCold();
		const flushed = this.deferredCold.splice(0);
		for (const entry of flushed) {
			entry.apply();
		}
		return flushed.map((entry) => entry.kind);
	}

	private requireActiveFrame(): PendingFrameState {
		if (!this.activeFrame) throw new Error("No active turn frame");
		return this.activeFrame;
	}

	private assertFrameCurrent(state: PendingFrameState): void {
		if (this.activeFrame !== state) {
			throw new Error(`Turn frame ${state.id} is no longer active`);
		}
	}

	private snapshotFrame(state: PendingFrameState): TurnFrame {
		return Object.freeze({
			id: state.id,
			baseEpoch: state.baseEpoch,
			phase: state.phase,
			mutations: Object.freeze([...state.mutations]),
			resultingEpoch: state.resultingEpoch,
			commit: () => {
				this.assertFrameCurrent(state);
				return this.commitTurn();
			},
			accept: (nextEpoch?: PrefixEpoch) => {
				this.assertFrameCurrent(state);
				return this.acceptTurn(nextEpoch);
			},
			rollback: () => {
				this.assertFrameCurrent(state);
				return this.rollbackTurn();
			},
		});
	}
}
