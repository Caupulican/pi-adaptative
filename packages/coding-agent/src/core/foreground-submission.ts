/** One foreground lease and its run, from reservation through history ownership, queue delivery and release. */
import { AgentBusyError } from "../kernel/agent.ts";
import { defineMachine } from "../kernel/machine-spec.ts";
import type { RuntimeWorkLease } from "./util/runtime-generation-admission.ts";

const foregroundSubmissionLeaseMarker: unique symbol = Symbol("foregroundSubmissionLease");

/** Identity-bound authority to prepare and execute one logical foreground submission. */
export interface ForegroundSubmissionLease {
	readonly [foregroundSubmissionLeaseMarker]: true;
	readonly signal: AbortSignal;
	readonly epoch: number;
}

const phases = [
	"reserved",
	"preflight",
	"claiming",
	"preparing",
	"executing",
	"recovering",
	"draining",
	"drained",
	"releasing",
	"postflight",
	"settlingPrepared",
	"settling",
	"settled",
] as const;
type Phase = (typeof phases)[number];
type SubmissionState =
	| { phase: "executing"; recoverySignal: AbortSignal | undefined }
	| { phase: Exclude<Phase, "executing"> };
type Event =
	| "prepare"
	| "start"
	| "claim"
	| "execute"
	| "recover"
	| "drain"
	| "stopDelivery"
	| "cleanup"
	| "finish"
	| "release"
	| "settle";

// A caller can run another correction under the same lease after postflight. A prepared owner
// input already excludes navigation, whereas a continuation may still have to wait for it.
export const FOREGROUND_SUBMISSION_MACHINE = defineMachine<Phase, Event>({
	name: "foreground-submission",
	states: phases,
	initial: phases[0],
	transitions: {
		reserved: { prepare: "preflight", start: "claiming", release: "settling" },
		preflight: { prepare: "preflight", start: "preparing", release: "settlingPrepared" },
		claiming: { claim: "preparing", cleanup: "releasing" },
		preparing: { claim: "preparing", execute: "executing", cleanup: "releasing" },
		executing: { recover: "recovering", drain: "draining", cleanup: "releasing" },
		recovering: { execute: "executing", drain: "draining", cleanup: "releasing" },
		draining: { stopDelivery: "drained", cleanup: "releasing" },
		drained: { cleanup: "releasing" },
		releasing: { finish: "postflight" },
		postflight: { prepare: "preflight", start: "claiming", release: "settling" },
		settlingPrepared: { settle: "settled" },
		settling: { settle: "settled" },
		settled: {},
	},
});

export class ForegroundSubmission {
	readonly lease: ForegroundSubmissionLease;
	readonly runtime: RuntimeWorkLease;
	private readonly ownsRuntime: boolean;
	private readonly consumerChanged: () => void;
	private readonly cancellation = new AbortController();
	private state: SubmissionState = { phase: phases[0] };

	constructor(epoch: number, runtime: RuntimeWorkLease, ownsRuntime: boolean, consumerChanged: () => void) {
		this.runtime = runtime;
		this.ownsRuntime = ownsRuntime;
		this.consumerChanged = consumerChanged;
		this.lease = { [foregroundSubmissionLeaseMarker]: true, epoch, signal: this.cancellation.signal };
	}

	get phase(): Phase {
		return this.state.phase;
	}

	get running(): boolean {
		return FOREGROUND_SUBMISSION_MACHINE.can(this.phase, "cleanup") || this.phase === "releasing";
	}

	get consuming(): boolean {
		return this.phase === "executing" || this.phase === "recovering" || this.phase === "draining";
	}

	get ownsHistory(): boolean {
		// Undispatched input keeps its reservation through final accounting. A completed run already gave it up.
		return (
			this.phase === "preflight" ||
			this.phase === "settlingPrepared" ||
			this.phase === "preparing" ||
			this.consuming ||
			this.phase === "drained"
		);
	}

	get recoverySignal(): AbortSignal | undefined {
		return this.state.phase === "executing" ? this.state.recoverySignal : undefined;
	}

	abort(reason: string): void {
		this.cancellation.abort(reason);
	}

	advance(event: "execute", recoverySignal: AbortSignal | undefined): void;
	advance(event: Exclude<Event, "execute">): void;
	advance(event: Event, recoverySignal?: AbortSignal): void {
		const phase = FOREGROUND_SUBMISSION_MACHINE.next(this.phase, event);
		if (!phase)
			throw new AgentBusyError(`Cannot ${event} foreground submission #${this.lease.epoch} during ${this.phase}.`);
		if (event === "prepare") this.runtime.beginTurnPreparation();
		if (event === "execute") this.runtime.assertCurrent();
		const consuming = this.consuming;
		this.state = phase === "executing" ? { phase, recoverySignal } : { phase };
		if (this.consuming !== consuming) this.consumerChanged();
		if (phase === "settled" && this.ownsRuntime) this.runtime.release();
	}
}
