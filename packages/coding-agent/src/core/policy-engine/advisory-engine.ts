/**
 * Layer 2B advisory policy engine wrapper for optional Jev / System-One judgments.
 * Strictly bounded by timeout, fails open or defers, and carries zero hard-stop authority.
 */

import { awaitWithSignal } from "../../kernel/preflight.ts";
import type { AdvisoryVerdict, PolicyRequest } from "./contracts.ts";

export const DEFAULT_ADVISORY_TIMEOUT_MS = 2_000;

export interface AdvisoryEvaluationOutput {
	readonly score?: number;
	readonly confidence?: number;
	readonly summary?: string;
	readonly warning?: string;
}

export interface AdvisoryEvaluator {
	readonly source: string;
	evaluate(request: PolicyRequest, signal?: AbortSignal): Promise<AdvisoryEvaluationOutput | undefined>;
}

export interface AdvisoryPolicyEngineOptions {
	readonly evaluator?: AdvisoryEvaluator;
	readonly timeoutMs?: number;
}

function clampUnitInterval(value: number | undefined): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	if (value < 0) return 0;
	if (value > 1) return 1;
	return value;
}

/**
 * Runs an optional bounded advisory evaluator. Failures and timeouts always degrade to
 * `failed_open` or `deferred` so the advisory lane never blocks or overrides the deterministic gate.
 */
export class AdvisoryPolicyEngine {
	private readonly evaluator: AdvisoryEvaluator | undefined;
	private readonly timeoutMs: number;

	constructor(options: AdvisoryPolicyEngineOptions = {}) {
		this.evaluator = options.evaluator;
		this.timeoutMs =
			typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
				? options.timeoutMs
				: DEFAULT_ADVISORY_TIMEOUT_MS;
	}

	async evaluate(request: PolicyRequest, signal?: AbortSignal): Promise<AdvisoryVerdict> {
		if (!this.evaluator || signal?.aborted) {
			return {
				lane: "advisory",
				status: "deferred",
				...(this.evaluator ? { source: this.evaluator.source } : {}),
			};
		}

		const timeoutController = new AbortController();
		const timer = setTimeout(() => {
			timeoutController.abort(new Error(`Advisory policy evaluation timed out after ${this.timeoutMs}ms`));
		}, this.timeoutMs);
		if (typeof timer === "object" && timer && "unref" in timer) {
			timer.unref();
		}

		const combinedSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal;
		try {
			const result = await awaitWithSignal(this.evaluator.evaluate(request, combinedSignal), combinedSignal);
			if (!result) {
				return {
					lane: "advisory",
					status: "deferred",
					source: this.evaluator.source,
				};
			}
			const score = clampUnitInterval(result.score);
			const confidence = clampUnitInterval(result.confidence);
			return {
				lane: "advisory",
				status: "ok",
				source: this.evaluator.source,
				...(score !== undefined ? { score } : {}),
				...(confidence !== undefined ? { confidence } : {}),
				...(result.summary !== undefined ? { summary: result.summary } : {}),
				...(result.warning !== undefined ? { warning: result.warning } : {}),
			};
		} catch (error) {
			return {
				lane: "advisory",
				status: "failed_open",
				source: this.evaluator.source,
				warning: error instanceof Error ? error.message : String(error),
			};
		} finally {
			clearTimeout(timer);
		}
	}
}
