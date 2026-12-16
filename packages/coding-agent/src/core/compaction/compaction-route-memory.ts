/** Remembers repeated automatic summarizer length failures for one live session and model route. */
import type { Model } from "@caupulican/pi-ai";
import {
	type CompactionLoopDeps,
	compactionLengthRetryParams,
	runCompactionLoop,
} from "../../kernel/compaction/loop.ts";

export class CompactionRouteMemory {
	private route?: { key: string; failures: number; inputTokens: number };
	private activeRun?: object;

	private readonly getSessionId: () => string | undefined;

	constructor(getSessionId: () => string | undefined) {
		this.getSessionId = getSessionId;
	}

	async run(
		auxiliary: Model<any> | (() => Model<any>),
		sessionModel: Model<any>,
		automaticSelection: boolean | (() => boolean),
		deps: CompactionLoopDeps,
		isModelSummary: () => boolean = () => true,
	) {
		const run = {};
		this.activeRun = run;
		const sessionId = this.getSessionId();
		let key: string | undefined;
		let prior: typeof this.route;
		let tokens = 0;
		let automatic = false;
		let bypass = false;
		let tier: "cheap" | "session" | undefined;
		let lengthStopped = false;
		let selectionFailed = false;
		const outcome = await runCompactionLoop({
			...deps,
			getInitialCycleParams: (initial, observedTokens) => {
				let model: Model<any>;
				try {
					model = typeof auxiliary === "function" ? auxiliary() : auxiliary;
					automatic = typeof automaticSelection === "function" ? automaticSelection() : automaticSelection;
				} catch {
					selectionFailed = true;
					this.route = undefined;
					return initial;
				}
				key = JSON.stringify([
					sessionId,
					...[model, sessionModel].map((selected) => [
						selected.provider,
						selected.api,
						selected.id,
						selected.baseUrl,
						selected.contextWindow,
						selected.maxTokens,
					]),
				]);
				if (!automatic || this.route?.key !== key) this.route = undefined;
				prior = this.route;
				tokens = observedTokens;
				// A materially smaller history gets a fresh attempt with the cheaper summarizer.
				bypass = automatic && !!prior && prior.failures >= 2 && tokens >= prior.inputTokens / 2;
				const params = deps.getInitialCycleParams?.(initial, observedTokens) ?? initial;
				return bypass ? compactionLengthRetryParams(params) : params;
			},
			resolveModelAndAuth: async (requested) => {
				if (requested === "cheap" && selectionFailed) throw new Error("Auxiliary compaction selection failed.");
				const resolved = await deps.resolveModelAndAuth(requested);
				tier = resolved.modelTier ?? requested;
				return resolved;
			},
			onTransition: (transition) => {
				if (tier === "cheap" && transition.from === "step3" && transition.cause === "length-stop")
					lengthStopped = true;
				deps.onTransition(transition);
			},
		});
		if (
			automatic &&
			key !== undefined &&
			sessionId !== undefined &&
			this.getSessionId() === sessionId &&
			!deps.signal?.aborted &&
			this.activeRun === run &&
			this.route === prior &&
			outcome.kind === "success" &&
			!outcome.result.deterministic &&
			isModelSummary()
		) {
			if (lengthStopped && tier === "session") {
				this.route = { key, failures: Math.min(2, (prior?.failures ?? 0) + 1), inputTokens: tokens };
			} else if (!bypass && tier === "cheap") this.route = undefined;
		}
		return outcome;
	}
}
