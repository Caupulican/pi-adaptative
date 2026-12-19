/** Serial leader reconciliation, coalesced requests and bounded effect retries share one timer and lifetime. */
import { harnessLog } from "../../kernel/harness-log.ts";
import { BotUnreachableError } from "../bots/bot-unreachable.ts";
import { RetryBackoff } from "../util/retry-backoff.ts";
import type { LeaderControllerDeps } from "./leader-controller-ports.ts";

const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
type ReconciliationState = "idle" | "running" | "requested" | "disposed";
interface EffectRetry {
	readonly backoff: RetryBackoff;
	visited: boolean;
}

export class LeaderReconciliation {
	private readonly deps: Pick<LeaderControllerDeps, "now" | "timers">;
	private readonly reconcile: () => Promise<void>;
	private readonly nextDeadline: () => number | undefined;
	private state: ReconciliationState = "idle";
	private readonly passRetry: RetryBackoff;
	private readonly effectRetries = new Map<string, EffectRetry>();
	private timer: { handle: unknown; at: number } | undefined;

	constructor(
		deps: Pick<LeaderControllerDeps, "now" | "timers">,
		reconcile: () => Promise<void>,
		nextDeadline: () => number | undefined,
	) {
		this.deps = deps;
		this.reconcile = reconcile;
		this.nextDeadline = nextDeadline;
		this.passRetry = new RetryBackoff(() => deps.timers.now());
	}

	get disposed(): boolean {
		return this.state === "disposed";
	}

	trigger(): void {
		if (this.disposed || (this.passRetry.at !== undefined && this.deps.timers.now() < this.passRetry.at)) return;
		if (this.state !== "idle") {
			this.state = "requested";
			return;
		}
		// Reserve the pass before calling code that can synchronously publish another store change.
		this.state = "running";
		void this.run();
	}

	dispose(): void {
		this.state = "disposed";
		if (this.timer) this.deps.timers.clearTimeout(this.timer.handle);
		this.timer = undefined;
		this.effectRetries.clear();
		this.passRetry.reset();
	}

	async retryEffect(key: string, effect: () => Promise<boolean>): Promise<boolean> {
		if (this.disposed) return false;
		let retry = this.effectRetries.get(key);
		if (retry?.backoff.at !== undefined && this.deps.timers.now() < retry.backoff.at) {
			retry.visited = true;
			return false;
		}
		try {
			if (await effect()) {
				this.effectRetries.delete(key);
				return !this.disposed;
			}
		} catch (error) {
			if (this.disposed) return false;
			harnessLog.warn("leaders", "a leader effect could not complete", () => ({
				key,
				error: error instanceof Error ? error.message : String(error),
			}));
			if (error instanceof BotUnreachableError) {
				this.effectRetries.delete(key);
				return false;
			}
		}
		if (this.disposed) return false;
		retry ??= { backoff: new RetryBackoff(() => this.deps.timers.now()), visited: true };
		retry.visited = true;
		retry.backoff.fail();
		this.effectRetries.set(key, retry);
		return false;
	}

	private async run(): Promise<void> {
		try {
			do {
				this.state = "running";
				for (const retry of this.effectRetries.values()) retry.visited = false;
				await this.reconcile();
				if (this.disposed) return;
				for (const [key, retry] of this.effectRetries) {
					if (!retry.visited) this.effectRetries.delete(key);
				}
				const deadline = this.nextDeadline();
				this.passRetry.reset();
				this.armAlarm(deadline);
			} while (this.requested());
		} catch (error) {
			if (this.disposed) return;
			this.passRetry.fail();
			// The failing pass may not have read its store. Do not read it again to schedule recovery.
			this.armAlarm();
			harnessLog.warn("leaders", "a leader reconcile pass failed", () => ({
				error: error instanceof Error ? error.message : String(error),
			}));
		} finally {
			if (!this.disposed) this.state = "idle";
		}
	}

	private requested(): boolean {
		return this.state === "requested";
	}

	private armAlarm(deadline?: number): void {
		if (this.disposed) return;
		const now = this.deps.timers.now();
		let next = this.passRetry.at ?? Infinity;
		if (this.passRetry.at === undefined) {
			next = now + (deadline ?? Infinity) - this.deps.now();
			for (const retry of this.effectRetries.values()) next = Math.min(next, retry.backoff.at ?? Infinity);
		}
		if (this.timer?.at === next) return;
		if (this.timer) this.deps.timers.clearTimeout(this.timer.handle);
		this.timer = undefined;
		if (!Number.isFinite(next)) return;
		this.timer = {
			at: next,
			handle: this.deps.timers.setTimeout(
				() => {
					this.timer = undefined;
					this.trigger();
				},
				Math.min(MAX_TIMER_DELAY_MS, Math.max(0, next - now)),
			),
		};
	}
}
