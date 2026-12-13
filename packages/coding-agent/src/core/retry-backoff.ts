/** Bounded retry deadlines shared by coordinators that retry failed effects. */
/** The first retry waits this long; each further failure doubles the wait. */
const RETRY_BASE_MS = 1_000;
/** No retry waits longer than this. */
const RETRY_MAX_MS = 60_000;

/** The wait after `failures` failures in a row: one second doubling to at most one minute. */
export function retryDelayMs(failures: number): number {
	return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (failures - 1));
}

/**
 * One bounded backoff: when the next retry is due (`at`, undefined while none is armed) and how many failures in a row
 * it answers (`failures`). The clock is the coordinator's.
 */
export class RetryBackoff {
	private dueAt: number | undefined;
	private count = 0;
	private readonly now: () => number;

	constructor(now: () => number) {
		this.now = now;
	}

	get at(): number | undefined {
		return this.dueAt;
	}

	get failures(): number {
		return this.count;
	}

	/** Every failure advances the backoff and arms the next retry. */
	fail(): void {
		this.count += 1;
		this.dueAt = this.now() + retryDelayMs(this.count);
	}

	/** One failed round advances the backoff once; a round that fails again while a retry is armed does not advance it. */
	failRound(): void {
		if (this.dueAt === undefined) this.fail();
	}

	/** The armed retry is taken (it is due or superseded); the failure count stays. */
	disarm(): void {
		this.dueAt = undefined;
	}

	/** A round that finished without a failure starts the backoff again from its base. */
	clearFailures(): void {
		this.count = 0;
	}

	reset(): void {
		this.count = 0;
		this.dueAt = undefined;
	}
}
