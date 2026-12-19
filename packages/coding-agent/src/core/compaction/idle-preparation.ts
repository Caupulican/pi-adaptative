/** Own the single speculative compaction of an idle lane, including its wake and runtime reader. */
import type { RuntimeGenerationAdmission } from "../runtime-generation-admission.ts";
import { SYSTEM_TIMER_PORT, type TimerPort } from "../util/timer-port.ts";

type Armed = { readonly state: "armed"; readonly prepareAt: number; readonly valueUsd: number };
type Preparing = { readonly state: "preparing"; readonly since: number };
type Prepared = { readonly state: "prepared"; readonly at: number };
type Resumed = { readonly state: "resumed"; readonly fresh: boolean; readonly savedUsd?: number; readonly at: number };
export type IdlePreparationView = Armed | Preparing | Prepared | Resumed;

interface Preparation {
	readonly abort: AbortController;
	readonly settingsKey: string;
	readonly done: Promise<boolean>;
	isStillValid?: () => boolean;
}

type Pending = { kind: "timer" | "runtime"; settingsKey: string; view: Armed; stop: () => void };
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
				isStillValid,
				done: Promise.resolve().then(async () => {
					let prepared = false;
					try {
						prepared =
							!abort.signal.aborted &&
							(await prepare(abort.signal, (check) => {
								job.isStillValid = check;
							}));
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
		const pending: Pending = { kind: "timer", view, settingsKey, stop: () => this.timers.clearTimeout(timer) };
		this.phase = pending;
	}
}
