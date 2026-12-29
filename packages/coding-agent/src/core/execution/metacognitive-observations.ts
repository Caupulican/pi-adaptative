/** Scope-local evidence from calls already matched by the claim receipt fold. Only scalar counts leave this owner. */
import type { ToolResultMessage } from "@caupulican/pi-ai";
import { isProvablyObservationalToolCall } from "../../kernel/boundary-ports.ts";
import type { SettledProviderTurn } from "../../kernel/loop-config.ts";
import { getToolExecutionKey } from "../../kernel/tool-failure-memory.ts";
import { toolResultBatchSignature } from "../../kernel/tool-result-progress.ts";
import { collectClaimReceipts, RevisionEvidence } from "../system-one/claim-delivery.ts";
import { settledMutationReceipt } from "../system-one/mutation-receipts.ts";
import { rememberBoundedValue } from "../util/bounded-map.ts";

interface FileStates {
	readonly visited: Map<string, true>;
	last: string;
}

/** One instance per accepted root submission or worker attempt, including its policy generation. */
export class MetacognitiveObservations {
	private readonly outcomes = new Map<string, string>();
	private readonly passes = new Map<string, number>();
	private readonly files = new Map<string, FileStates>();
	private mutationRevision = 0;

	private reversal(key: string, before: string | undefined, after: string | undefined): boolean | undefined {
		if (!after) {
			this.files.delete(key);
			return undefined;
		}
		const prior = this.files.get(key);
		const previous = before;
		// A discontinuity breaks attribution to this scope (e.g. another writer intervened).
		const visited = prior && prior.last === previous ? prior.visited : new Map<string, true>();
		if (previous) rememberBoundedValue(visited, previous, true, 32);
		const reversed = previous === undefined ? undefined : previous !== after && visited.has(after);
		rememberBoundedValue(visited, after, true, 32);
		rememberBoundedValue(this.files, key, { visited, last: after }, 32);
		return reversed;
	}

	observe(
		{ assistant, readOnlyTools }: SettledProviderTurn,
		completed: readonly ToolResultMessage[],
		workerImplementation?: boolean,
	) {
		const edits = new RevisionEvidence();
		let investigativeCalls = 0;
		let novelCalls = 0;
		let strategyReversals: number | undefined;
		let confirmedDuplicate = false;
		const checks = new Map<string, "passed" | "failed" | "mixed">();
		const receipts = collectClaimReceipts([assistant, ...completed], [], edits, (call, result, invocation, check) => {
			const scope = invocation.executionScope ?? "";
			const success = invocation.operationStatus === "success";
			const mutation = success ? settledMutationReceipt(call) : undefined;
			if (mutation) {
				const key = scope + mutation.fileKey;
				if (call.name === "write") this.files.delete(key); // Creation starts a new file lifetime.
				const reversed = this.reversal(key, mutation.before, mutation.after);
				if (reversed !== undefined) strategyReversals = (strategyReversals ?? 0) + Number(reversed);
				if (mutation.confirmedDuplicates) confirmedDuplicate = true;
			}
			if (isProvablyObservationalToolCall(call.name, call.arguments, readOnlyTools?.has(call.name)))
				investigativeCalls++;
			// Exact streaming structured keys preserve argument order independence, without retaining payloads.
			const target = getToolExecutionKey(call.name, call.arguments, scope);
			const outcome = getToolExecutionKey("settled", [
				toolResultBatchSignature([result]),
				success,
				mutation?.after,
				check?.status,
				check?.outcome,
			]);
			if (this.outcomes.get(target) !== outcome) novelCalls++;
			rememberBoundedValue(this.outcomes, target, outcome, 256);

			// Background task retrieval cannot prove that the check started after this scope's last mutation.
			if (check?.outcome !== "executed" || check.originTaskId !== undefined) return;
			const key = `${scope}:${check.id}`;
			const prior = checks.get(key);
			const status = check.status === "passed" && (!success || result.isError) ? "mixed" : check.status;
			checks.set(key, prior && prior !== status ? "mixed" : status);
		});

		let regressionDetected: boolean | undefined;
		for (const [key, status] of checks) {
			const passedAt = this.passes.get(key);
			// Siblings in one batch have no reliable mutation/check ordering.
			if (!edits.changes && status !== "mixed") {
				if (passedAt !== undefined && passedAt < this.mutationRevision)
					regressionDetected = regressionDetected || status === "failed";
				if (status === "passed") {
					rememberBoundedValue(this.passes, key, this.mutationRevision, 64);
					continue;
				}
			} else if (edits.changes && status === "passed") {
				// Record baseline after this batch's edits so only a strictly later edit + fail triggers a regression.
				rememberBoundedValue(this.passes, key, this.mutationRevision + edits.changes, 64);
				continue;
			}
			this.passes.delete(key);
		}
		const followsMutation = this.mutationRevision > 0 && !edits.changes;
		this.mutationRevision += edits.changes;
		return {
			receipts,
			edits,
			followsMutation,
			metrics: {
				completedCalls: receipts.toolCalls,
				novelCalls,
				investigativeCalls,
				implementationScope: workerImplementation ?? this.mutationRevision > 0,
				regressionDetected,
				strategyReversals,
				// Binary incidence, never lines written, file count, or tentative review findings.
				complexityDelta: confirmedDuplicate ? 1 : undefined,
			},
		};
	}
}
