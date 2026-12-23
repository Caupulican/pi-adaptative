/** Non-bankable summary demand. Durable eligibility, provider admission and spend accounting remain independent. */
import {
	type ContinuousChatClaimScope,
	type ContinuousChatCurrentRange,
	type ContinuousChatWorkItem,
	endsInCurrentRange,
} from "./continuous-chat-work-queue.ts";

/** A spend limit per demand event, independent of how many workers the scheduler can run in parallel. */
export const MAX_SUMMARY_REQUESTS_PER_WAVE = 8;

export interface ContinuousChatSummaryAdmission {
	available(): boolean;
	/** Reserve one physical request. Return the reservation only when accounting proves it was never dispatched. */
	reserve(): (() => void) | undefined;
}

interface Wave {
	remaining: number;
	backlogRemaining: number;
	current?: ContinuousChatCurrentRange;
}

function normalizeBacklogBudget(budget: number): number {
	if (!Number.isFinite(budget)) return 1;
	return Math.max(1, Math.min(MAX_SUMMARY_REQUESTS_PER_WAVE, Math.floor(budget)));
}

export class ContinuousChatSummaryDemand {
	private wave?: Wave;
	private projection = 0;
	private lastTurnStart?: number;

	/** The first replay, import or projection repair activates recovery once. Chunks never replenish it. */
	observe(fresh?: ContinuousChatCurrentRange, backlogBudget = 1): boolean {
		const opened = !this.wave;
		const wave = this.wave ?? this.replace(undefined, backlogBudget);
		if (fresh) {
			const prior = wave.current;
			wave.current =
				prior?.end === fresh.firstMessage ? { firstMessage: prior.firstMessage, end: fresh.end } : fresh;
		}
		return opened;
	}

	/** Retire an obsolete prefix still waiting for provider admission without refilling the current wave. */
	invalidateProjection(): void {
		this.projection++;
		this.observe();
	}

	/** Reacquiring the same pinned prefix after a cancelled or duplicate startup buys no extra work. */
	beginTurn(totalMessages: number, backlogBudget = 1): void {
		if (this.lastTurnStart === totalMessages) return;
		this.lastTurnStart = totalMessages;
		this.replace(undefined, backlogBudget);
	}

	retry(backlogBudget = 1): void {
		this.replace(this.wave?.current, backlogBudget);
	}

	private replace(current?: ContinuousChatCurrentRange, backlogBudget = 1): Wave {
		this.wave = {
			remaining: MAX_SUMMARY_REQUESTS_PER_WAVE,
			backlogRemaining: normalizeBacklogBudget(backlogBudget),
			current,
		};
		return this.wave;
	}

	scope(): ContinuousChatClaimScope {
		const wave = this.wave;
		if (!wave?.remaining) return "local";
		if (wave.backlogRemaining > 0) return "all";
		return wave.current ?? "local";
	}

	/** A late claim or correction cannot borrow a successor turn's allowance. */
	admission(item: ContinuousChatWorkItem, held: () => boolean): ContinuousChatSummaryAdmission {
		const wave = this.wave;
		const projection = this.projection;
		const older = !wave?.current || !endsInCurrentRange(item, wave.current);
		const available = () =>
			wave !== undefined &&
			wave === this.wave &&
			projection === this.projection &&
			wave.remaining > 0 &&
			(!older || wave.backlogRemaining > 0) &&
			!held();
		return {
			available,
			reserve: () => {
				if (!wave || !available()) return undefined;
				wave.remaining--;
				if (older) wave.backlogRemaining--;
				let reserved = true;
				return () => {
					if (!reserved) return;
					reserved = false;
					wave.remaining++;
					if (older) wave.backlogRemaining++;
				};
			},
		};
	}
}
