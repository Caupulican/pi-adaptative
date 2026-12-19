/** Own the single speculative compaction of an idle lane, including its wake, epoch binding, and runtime reader. */
import { type PrefixEpoch, samePrefixEpoch } from "../context-engine/contracts.ts";
import type { RuntimeGenerationAdmission } from "../util/runtime-generation-admission.ts";
import { SYSTEM_TIMER_PORT, type TimerPort } from "../util/timer-port.ts";

type Armed = { readonly state: "armed"; readonly prepareAt: number; readonly valueUsd: number };
type Preparing = { readonly state: "preparing"; readonly since: number };
type Prepared = { readonly state: "prepared"; readonly at: number };
type Resumed = { readonly state: "resumed"; readonly fresh: boolean; readonly savedUsd?: number; readonly at: number };
export type IdlePreparationView = Armed | Preparing | Prepared | Resumed;

interface Preparation {
	readonly abort: AbortController;
	readonly settingsKey: string;
	readonly epoch?: PrefixEpoch;
	readonly done: Promise<boolean>;
	isStillValid?: () => boolean;
}

type Pending = {
	kind: "timer" | "runtime";
	settingsKey: string;
	epoch?: PrefixEpoch;
	view: Armed;
	stop: () => void;
};
type Phase =
	| Pending
	| { kind: "preparing"; job: Preparation; view: Preparing }
	| { kind: "draining"; job: Preparation; view?: Resumed }
	| { kind: "settled"; view: Prepared | Resumed };

export class IdlePreparation {
	private phase?: Phase;
	private readonly timers: TimerPort;

	constructor(timers: TimerPort = SYSTEM_TIMER_PORT) {
		this.timers = timers;
	}

	get view(): IdlePreparationView | undefined {
		return this.phase?.view;
	}

	get job(): Preparation | undefined {
		return this.phase && "job" in this.phase ? this.phase.job : undefined;
	}

	get settingsKey(): string | undefined {
		return this.phase && "settingsKey" in this.phase ? this.phase.settingsKey : this.job?.settingsKey;
	}

	get epoch(): PrefixEpoch | undefined {
		return this.phase && "epoch" in this.phase ? this.phase.epoch : this.job?.epoch;
	}

	/** Whether any pending or running preparation matches `current` (unscoped preparations always match). */
	isEpochMatch(current: PrefixEpoch | undefined): boolean {
		const bound = this.epoch;
		if (!bound) return true;
		return current !== undefined && samePrefixEpoch(bound, current);
	}

	/** Discard or abort any pending/running preparation whose bound epoch no longer matches `current`. */
	invalidateIfEpochMismatch(current: PrefixEpoch | undefined, resume?: Resumed): boolean {
		if (!this.phase || this.isEpochMatch(current)) return false;
		this.cancel(resume);
		return true;
	}

	/** A new request cancels pending wakes but can still choose to use a running preparation. */
	disarm(): void {
		const phase = this.phase;
		if (!phase || !("stop" in phase)) return;
		this.phase = undefined;
		phase.stop();
	}

	/** Retain the job until its reader is released, even after a warm resume or a second cancellation. */
	cancel(resume?: Resumed): void {
		this.disarm();
		const job = this.job;
		const view = resume ?? (this.view?.state === "resumed" ? this.view : undefined);
		this.phase = job ? { kind: "draining", job, view } : view ? { kind: "settled", view } : undefined;
		job?.abort.abort();
	}

	arm(
		view: Armed,
		settingsKey: string,
		runtime: Pick<RuntimeGenerationAdmission, "subscribeAvailability" | "tryAdmitWork">,
		prepare: (signal: AbortSignal, setStillValid?: (check: () => boolean) => void) => Promise<boolean>,
		isStillValid?: () => boolean,
		epoch?: PrefixEpoch,
	): void {
		this.disarm();
		if (this.job) return;
		const wake = () => {
			if (this.phase !== pending) return;
			const reader = runtime.tryAdmitWork({ kind: "compaction", label: "idle preparation" });
			if (!reader) {
				if (pending.kind === "timer") {
					pending.kind = "runtime";
					pending.stop = runtime.subscribeAvailability(wake);
				}
				return;
			}
			this.disarm();
			const abort = new AbortController();
			const job: Preparation = {
				abort,
				settingsKey,
				...(epoch ? { epoch } : {}),
				isStillValid,
				done: Promise.resolve().then(async () => {
					let prepared = false;
					try {
						prepared =
							!abort.signal.aborted &&
							(await (prepare.length > 1
								? prepare(abort.signal, (check) => {
										job.isStillValid = check;
									})
								: prepare(abort.signal)));
						return prepared && !abort.signal.aborted;
					} finally {
						reader.release();
						const result =
							this.view?.state === "resumed"
								? this.view
								: prepared && !abort.signal.aborted
									? { state: "prepared" as const, at: this.timers.now() }
									: undefined;
						this.phase = result ? { kind: "settled", view: result } : undefined;
					}
				}),
			};
			this.phase = { kind: "preparing", job, view: { state: "preparing", since: this.timers.now() } };
		};
		const timer = this.timers.setTimeout(wake, Math.max(0, view.prepareAt - this.timers.now()));
		const pending: Pending = {
			kind: "timer",
			view,
			settingsKey,
			...(epoch ? { epoch } : {}),
			stop: () => this.timers.clearTimeout(timer),
		};
		this.phase = pending;
	}
}
