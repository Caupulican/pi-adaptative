/** One compaction transaction, including retries, durable commit callbacks and shutdown. */
import { randomUUID } from "node:crypto";
import type { CompactionPreparation, CompactionResult } from "../../kernel/compaction/compaction.ts";
import { harnessLog } from "../../kernel/harness-log.ts";
import { getL2aPolicyRuntimePort } from "../../kernel/l2a-policy-ports.ts";
import { defineMachine } from "../../kernel/machine-spec.ts";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import type { UsageComponent } from "../../kernel/usage-components.ts";
import type { EvidenceRetentionDecision } from "./evidence-retention-planner.ts";

export type AutoCompactionReason = "overflow" | "provider_recovery" | "threshold";
export type CompactionTrigger = "manual" | AutoCompactionReason;
type CompactionJournal = Pick<SessionManager, "captureBranchContext" | "appendCompactionStart" | "appendCompactionEnd">;
type Preparation = Pick<CompactionPreparation, "firstKeptEntryId" | "tokensBefore" | "summarizerInputTokens">;

interface Checkpoint {
	readonly latestCompactionEntryId: string;
	readonly applied: CompactionResult;
	/** The public receipt excludes the local transcript path and host-added checkpoint details. */
	readonly result: CompactionResult;
}

interface OpenTransaction {
	readonly compactionId: string;
	readonly startedAt: number;
}

type Phase =
	| { kind: "admitted" | "preparing" }
	| { kind: "generating" | "applying"; journal: OpenTransaction; checkpoint?: Checkpoint }
	| { kind: "committed"; journal: OpenTransaction; checkpoint: Checkpoint }
	| { kind: "finalized"; checkpoint?: Checkpoint };
type CompactionPhase = Phase["kind"];
const COMPACTION_TRANSITIONS = {
	admitted: { prepare: "preparing", finish: "finalized" },
	preparing: { generate: "generating", finish: "finalized" },
	generating: { generate: "generating", begin_apply: "applying", finish: "finalized" },
	applying: { commit: "committed", finish: "finalized" },
	committed: { generate: "generating", finish: "finalized" },
	finalized: {},
} as const satisfies Record<CompactionPhase, Partial<Record<string, CompactionPhase>>>;
type CompactionEvent = { [P in CompactionPhase]: keyof (typeof COMPACTION_TRANSITIONS)[P] }[CompactionPhase];
export const COMPACTION_OPERATION_MACHINE = defineMachine<CompactionPhase, CompactionEvent>({
	name: "compaction-operation",
	states: Object.keys(COMPACTION_TRANSITIONS) as CompactionPhase[],
	initial: "admitted",
	transitions: COMPACTION_TRANSITIONS,
});

/** Admission needs the durable change, while foreground recovery needs the next turn decision. */
export interface AutomaticCompactionDecision {
	readonly checkpointId?: string;
	readonly continueTurn: boolean;
	readonly skipReason?: string;
}

export type ActiveCompaction =
	| { kind: "manual"; operation: CompactionOperation; done: Promise<void> }
	| { kind: "automatic" | "prepared"; operation: CompactionOperation; done: Promise<AutomaticCompactionDecision> };

export function boundedCompactionLifecycleError(error: unknown): string {
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : "compaction failed";
	const sanitized = message
		.replace(/[\u0000-\u001F\u007F]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!sanitized) return "compaction failed";
	return sanitized.length > 500 ? `${sanitized.slice(0, 500)}…` : sanitized;
}

export class CompactionOperation {
	private phase: Phase = { kind: "admitted" };
	private readonly assertBranch: () => void;
	private readonly manager: CompactionJournal;
	private readonly assertScope: () => void;
	private readonly controller: AbortController;
	private endLogOwner: "controller" | "loop" = "controller";
	readonly trigger: CompactionTrigger;
	readonly usageComponents: UsageComponent[] = [];
	retention?: readonly EvidenceRetentionDecision[];
	constructor(
		trigger: CompactionTrigger,
		manager: CompactionJournal,
		assertScope: () => void,
		controller = new AbortController(),
	) {
		this.trigger = trigger;
		this.manager = manager;
		this.assertScope = assertScope;
		this.controller = controller;
		this.assertBranch = manager.captureBranchContext();
	}
	get signal(): AbortSignal {
		return this.controller.signal;
	}
	abort(): void {
		this.controller.abort();
	}
	get checkpoint(): Checkpoint | undefined {
		return "checkpoint" in this.phase ? this.phase.checkpoint : undefined;
	}
	decision(continueTurn = false, skipReason?: string): AutomaticCompactionDecision {
		return { checkpointId: this.checkpoint?.latestCompactionEntryId, continueTurn, skipReason };
	}
	assertCurrent(): void {
		if (this.signal.aborted || !COMPACTION_OPERATION_MACHINE.can(this.phase.kind, "finish"))
			throw new Error("Compaction cancelled");
		this.assertScope();
		this.assertBranch();
		if (this.signal.aborted) throw new Error("Compaction cancelled");
	}
	prepare(): void {
		this.assertCurrent();
		const kind = COMPACTION_OPERATION_MACHINE.next(this.phase.kind, "prepare");
		if (kind !== "preparing") throw new Error("Compaction already prepared");
		this.phase = { kind };
	}
	generate({ firstKeptEntryId, tokensBefore, summarizerInputTokens }: Preparation): void {
		this.assertCurrent();
		const prior = this.phase;
		if (COMPACTION_OPERATION_MACHINE.next(prior.kind, "generate") !== "generating")
			throw new Error("Compaction has no current preparation");
		// A threshold retry may follow an insufficient checkpoint. Its commit remains authoritative until replaced.
		if (prior.kind === "committed") {
			this.phase = { ...prior, kind: "generating" };
			return;
		}
		if (prior.kind === "generating") return;
		const journal = { compactionId: randomUUID(), startedAt: Date.now() };
		// Persisted-entry observers can close the session before either append returns.
		this.manager.appendCompactionStart(
			journal.compactionId,
			firstKeptEntryId,
			tokensBefore,
			summarizerInputTokens,
			() => {
				if (this.phase === prior) this.phase = { kind: "generating", journal };
			},
		);
		this.assertCurrent();
		harnessLog.info("compaction", "compaction triggered", () => ({
			trigger: this.trigger,
			tokensBefore,
			summarizerInputTokens: summarizerInputTokens ?? null,
		}));
	}
	/** Capture this exact application for the journal's synchronous commit callback. */
	beginApply(applied: CompactionResult, result = applied): (entryId: string) => void {
		this.assertCurrent();
		const prior = this.phase;
		if (COMPACTION_OPERATION_MACHINE.next(prior.kind, "begin_apply") !== "applying" || prior.kind !== "generating")
			throw new Error("Compaction has no current result to apply");
		const applying = { ...prior, kind: "applying" as const };
		this.phase = applying;
		return (entryId) => {
			if (this.phase !== applying) return;
			const kind = COMPACTION_OPERATION_MACHINE.next(this.phase.kind, "commit");
			if (kind !== "committed") return;
			this.usageComponents.length = 0;
			this.phase = {
				kind,
				journal: applying.journal,
				checkpoint: { latestCompactionEntryId: entryId, applied, result },
			};
		};
	}
	loopLoggedEnd(): void {
		this.endLogOwner = "loop";
	}
	finish(outcome: "success" | "failure" | "cancelled", error?: unknown): void {
		const prior = this.phase;
		const kind = COMPACTION_OPERATION_MACHINE.next(prior.kind, "finish");
		if (kind !== "finalized") return;
		// Claim the terminal before publication, even when a listener re-enters close() or publication fails.
		this.phase = { kind, checkpoint: this.checkpoint };
		if (!("journal" in prior)) return;
		const fallback = prior.checkpoint?.applied.deterministic;
		const { terminalOutcome, terminalError, invalidSuccess, extra } =
			getL2aPolicyRuntimePort().resolveCompactionEndFields(
				{
					latestCompactionEntryId: prior.checkpoint?.latestCompactionEntryId,
					committedOutcome: fallback ? "fallback" : "success",
					committedCause: fallback?.cause,
				},
				outcome,
				error,
				boundedCompactionLifecycleError,
			);
		try {
			this.assertBranch();
			this.manager.appendCompactionEnd(prior.journal.compactionId, terminalOutcome, extra);
		} finally {
			if (this.endLogOwner === "controller")
				harnessLog.log(
					terminalOutcome === "success" || terminalOutcome === "cancelled" ? "info" : "warn",
					"compaction",
					"compaction ended",
					() => ({
						trigger: this.trigger,
						outcome: terminalOutcome,
						durationMs: Date.now() - prior.journal.startedAt,
						reason: terminalError ?? null,
					}),
				);
		}
		if (invalidSuccess) throw new Error(terminalError);
	}
}
