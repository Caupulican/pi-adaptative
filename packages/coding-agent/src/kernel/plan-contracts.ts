/** Structural Layer 0 contracts replacing L2B -> L3 `core/plan/*` type/constant edges without pulling plan graph execution modules into L0 or L2B. */

import type { TaskBrief } from "./comms-records.ts";
import type { OutcomeAssurance, OutcomeStatus } from "./worker-outcome-contract.ts";

export const PLAN_NODE_KINDS = ["work", "collect", "reduce", "merge", "vote", "race", "verify"] as const;
export type PlanNodeKind = (typeof PLAN_NODE_KINDS)[number];
export type PlanJoinKind = Exclude<PlanNodeKind, "work">;
export const PLAN_OFFERED_JOIN_KINDS: readonly PlanJoinKind[] = [
	"collect",
	"reduce",
	"vote",
	"race",
	"verify",
	"merge",
];

export interface PlanJudgmentRef {
	readonly program: string;
	readonly questionId: string;
	readonly ledgerRef: string;
}

export interface PlanNodeSpecRef {
	readonly id: string;
	readonly kind: PlanNodeKind;
	readonly intent: string;
	readonly brief?: TaskBrief;
	readonly inputs: readonly string[];
	readonly after: readonly string[];
	readonly writeScope?: readonly string[];
	readonly requirementIds?: readonly string[];
	readonly join?: {
		readonly members: readonly string[];
		readonly criterion?: string;
		readonly criteria?: readonly string[];
	};
}

export interface PlanRecordRef {
	readonly planId: string;
	readonly version: number;
	readonly objectiveId: string;
	readonly goalId?: string;
	readonly title: string;
	readonly nodes: readonly PlanNodeSpecRef[];
	readonly rootOwned: readonly string[];
	readonly final: string;
	readonly status: "active" | "settled" | "cancelled" | "paused";
	readonly unjudged: boolean;
	readonly judgments: readonly PlanJudgmentRef[];
	readonly createdAt: string;
	readonly revisedAt: string;
}

export interface ResultPacket {
	readonly nodeId: string;
	readonly status: OutcomeStatus;
	readonly changedFiles: readonly string[];
	readonly uncovered: readonly string[];
	readonly remaining: readonly string[];
	readonly findings: readonly { readonly summary: string; readonly cites: readonly string[] }[];
	readonly receipts: readonly {
		readonly command: string;
		readonly exitCode?: number;
		readonly outcome: "passed" | "failed" | "unknown";
	}[];
	readonly assurance: OutcomeAssurance;
	readonly excerpt: string;
}

export interface FindingPair {
	readonly a: string;
	readonly b: string;
	readonly cite: string;
	readonly summaryA: string;
	readonly summaryB: string;
	readonly key: string;
}

export interface PlanRuntimeStateRef {
	readonly record: PlanRecordRef;
	readonly nodes: Readonly<Record<string, unknown>>;
	readonly retired: readonly unknown[];
	readonly closed?: { readonly status: "settled" | "cancelled"; readonly reason: string; readonly closedAt: string };
}

export function planPathExists(
	nodes: readonly Pick<PlanNodeSpecRef, "id" | "inputs" | "after">[],
	from: string,
	to: string,
): boolean {
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const seen = new Set<string>();
	const stack = [to];
	while (stack.length > 0) {
		const id = stack.pop() as string;
		if (id === from) return true;
		if (seen.has(id)) continue;
		seen.add(id);
		const node = byId.get(id);
		if (!node) continue;
		for (const next of [...node.inputs, ...node.after]) stack.push(next);
	}
	return false;
}
