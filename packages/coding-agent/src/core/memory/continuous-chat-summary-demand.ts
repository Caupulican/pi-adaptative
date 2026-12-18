/** Non-bankable summary demand. Durable eligibility, provider admission and spend accounting remain independent. */
import {
	type ContinuousChatClaimScope,
	type ContinuousChatCurrentRange,
	type ContinuousChatWorkItem,
	endsInCurrentRange,
} from "./continuous-chat-work-queue.ts";

/** A spend limit per demand event, independent of how many workers the scheduler can run in parallel. */
const MAX_SUMMARY_REQUESTS_PER_WAVE = 8;

export interface ContinuousChatSummaryAdmission {
	available(): boolean;
	/** Reserve one physical request. Return the reservation only when accounting proves it was never dispatched. */
	reserve(): (() => void) | undefined;
}

interface Wave {
	remaining: number;
	backlog: boolean;
	current?: ContinuousChatCurrentRange;
}

export class ContinuousChatSummaryDemand {
	private wave?: Wave;
	private projection = 0;
	private lastTurnStart?: number;

	/** The first replay, import or projection repair activates recovery once. Chunks never replenish it. */
	observe(fresh?: ContinuousChatCurrentRange): boolean {
		const opened = !this.wave;
		const wave = this.wave ?? this.replace();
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
	beginTurn(totalMessages: number): void {
		if (this.lastTurnStart === totalMessages) return;
		this.lastTurnStart = totalMessages;
		this.replace();
	}

	retry(): void {
		this.replace(this.wave?.current);
	}

	private replace(current?: ContinuousChatCurrentRange): Wave {
		this.wave = {
			remaining: MAX_SUMMARY_REQUESTS_PER_WAVE,
			backlog: true,
			current,
		};
		return this.wave;
	}

	scope(): ContinuousChatClaimScope {
		const wave = this.wave;
		if (!wave?.remaining) return "local";
		if (wave.backlog) return "all";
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
			(!older || wave.backlog) &&
			!held();
		return {
			available,
			reserve: () => {
				if (!wave || !available()) return undefined;
				wave.remaining--;
				if (older) wave.backlog = false;
				let reserved = true;
				return () => {
					if (!reserved) return;
					reserved = false;
					wave.remaining++;
					if (older) wave.backlog = true;
				};
			},
		};
	}
}
