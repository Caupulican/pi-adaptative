/** Pure Layer 2A contracts for prompt-prefix epochs, sanctioned mutations, turn frames, and contributors. */

/** Monotonic epoch identifying one immutable sent-prefix lineage on a provider lane. */
export interface PrefixEpoch {
	/** Strictly increasing counter; advances only on sanctioned rewrites or lane resets. */
	readonly epoch: number;
	/** Stable fingerprint identifying the lane (e.g. `api:provider:modelId` or conversation+lane key). */
	readonly laneFingerprint: string;
}

/** Snapshot of the provider-visible sent prefix bound to a {@link PrefixEpoch}. */
export interface PromptPrefix {
	readonly epoch: PrefixEpoch;
	/** Number of leading messages already sent under this epoch (immutable bytes). */
	readonly sentPrefixCount: number;
	/** Optional digest of the sent surface (system prompt, tools, reasoning, sent prefix). */
	readonly digest?: string;
	/** Whether the lane's provider cache is currently warm (false at a cold boundary). */
	readonly warm: boolean;
}

export type PrefixMutationKind = "append" | "gc_pack" | "compact" | "cold_skill_swap" | "lane_reset";

/** Closed set of mutations permitted to inspect or advance the prompt prefix. */
export type PrefixMutation =
	| {
			readonly kind: "append";
			readonly expectedEpoch: PrefixEpoch;
			readonly addedMessages: number;
			readonly reason?: string;
	  }
	| {
			readonly kind: "gc_pack";
			readonly expectedEpoch: PrefixEpoch;
			readonly priced: boolean;
			readonly admitted: boolean;
			readonly earliestIndex: number;
			readonly reason: string;
			readonly savingUsd?: number;
	  }
	| {
			readonly kind: "compact";
			readonly expectedEpoch: PrefixEpoch;
			readonly explicit: boolean;
			readonly reason: string;
			readonly checkpointId?: string;
	  }
	| {
			readonly kind: "cold_skill_swap";
			readonly expectedEpoch: PrefixEpoch;
			readonly atColdBoundary: boolean;
			readonly reason: string;
	  }
	| {
			readonly kind: "lane_reset";
			readonly expectedEpoch: PrefixEpoch;
			readonly nextLaneFingerprint: string;
			readonly reason: string;
	  };

export type TurnFramePhase = "open" | "committed" | "accepted" | "rolled_back";

/** One turn's transactional prefix frame over a base {@link PrefixEpoch}. */
export interface TurnFrame {
	readonly id: string;
	readonly baseEpoch: PrefixEpoch;
	readonly phase: TurnFramePhase;
	readonly mutations: readonly PrefixMutation[];
	readonly resultingEpoch: PrefixEpoch;
	commit(): TurnFrame;
	accept(nextEpoch?: PrefixEpoch): TurnFrame;
	rollback(): TurnFrame;
}

/** Deferred mutation waiting for the next cold boundary before rewriting sent bytes. */
export interface DeferredColdMutation {
	readonly kind: string;
	readonly reason: string;
	readonly apply: () => void;
}

/** Contributor participating in a turn frame without upward layer coupling. */
export interface TurnContributor {
	readonly id: string;
	prepare?(frame: TurnFrame): readonly PrefixMutation[] | undefined;
	accept?(frame: TurnFrame): void;
	rollback?(frame: TurnFrame): void;
}

export function samePrefixEpoch(a: PrefixEpoch, b: PrefixEpoch): boolean {
	return a.epoch === b.epoch && a.laneFingerprint === b.laneFingerprint;
}

export function prefixEpochKey(epoch: PrefixEpoch): string {
	return `${epoch.laneFingerprint}#${epoch.epoch}`;
}
