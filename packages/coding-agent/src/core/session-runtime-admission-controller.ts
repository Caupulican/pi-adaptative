/**
 * Adapts session lifetime and resource mutation to the shared runtime generation admission owner.
 * It owns session cancellation and scoped release; generation authority remains in RuntimeGenerationAdmission.
 */

import type { SessionBundleLease } from "./orchestration/session-bundle-lifecycle.ts";
import { joinShutdownOperations, settleWithinShutdownBudget } from "./session-shutdown.ts";
import {
	type RuntimeGenerationAdmission,
	RuntimeGenerationAdmissionError,
	type RuntimeWorkLease,
} from "./util/runtime-generation-admission.ts";
import type { TimerPort } from "./util/timer-port.ts";
import type { WaitStatusEvent } from "./util/wait.ts";

export class SessionRuntimeAdmissionController {
	private readonly admission: RuntimeGenerationAdmission;
	private readonly report: (event: WaitStatusEvent) => void;
	private readonly closed = new AbortController();
	private readonly bundleLease: SessionBundleLease | undefined;
	private readonly releaseTimers: TimerPort | undefined;
	private readonly lateWork = new Set<Promise<void>>();

	constructor(
		admission: RuntimeGenerationAdmission,
		report: (event: WaitStatusEvent) => void,
		bundleLease?: SessionBundleLease,
		releaseTimers?: TimerPort,
	) {
		this.admission = admission;
		this.report = report;
		this.bundleLease = bundleLease;
		this.releaseTimers = releaseTimers;
	}

	/** Work that outlived its bounded quit wait keeps the bundle protected until it has physically ended. */
	holdBundleUntil(work: Promise<void>, label = "Session cleanup"): void {
		const tracked = work.catch((error: unknown) => {
			process.emitWarning(error instanceof Error ? error : `${label} failed after session shutdown`);
		});
		this.lateWork.add(tracked);
		const settled = () => this.lateWork.delete(tracked);
		void tracked.then(settled, settled);
	}

	async settleForClose(
		label: string,
		pending: Promise<void>,
		afterTimeout?: () => Promise<void>,
		unsettled?: ReadonlySet<string>,
	): Promise<boolean> {
		let settled = true;
		await settleWithinShutdownBudget(
			label,
			pending,
			undefined,
			(work) => {
				settled = false;
				this.holdBundleUntil(afterTimeout?.() ?? work, label);
				const detail = unsettled?.size ? ` (${[...unsettled].join(", ")})` : "";
				process.emitWarning(`${label} is still settling after session shutdown${detail}`);
			},
			this.releaseTimers,
		);
		return settled;
	}

	/** Bound the producer wait. Once the producers end, track their cleanup to completion. */
	async finishClose(
		producers: Readonly<Record<string, Promise<void>>>,
		release: () => void | Promise<void>,
		label = "session inputs and mutations",
	): Promise<void> {
		const unsettled = new Set(Object.keys(producers));
		const work = Object.entries(producers).map(([name, pending]) => pending.finally(() => unsettled.delete(name)));
		const outcomes = Promise.allSettled(work);
		const cleanup = () => joinShutdownOperations(outcomes, release);
		const physical = outcomes.then(() => undefined);
		if (await this.settleForClose(label, physical, cleanup, unsettled)) await cleanup();
	}

	/** Release after the session's shutdown barriers and any physical late work have settled. */
	releaseBundle(): void {
		if (this.lateWork.size === 0) {
			this.bundleLease?.release();
			return;
		}
		const drain = async (): Promise<void> => {
			while (this.lateWork.size > 0) await Promise.allSettled(this.lateWork);
			this.bundleLease?.release();
		};
		void drain().catch((error: unknown) => {
			// The quit already resolved, so no caller can receive this; surface it independently.
			process.emitWarning(error instanceof Error ? error : "Session bundle release threw a non-Error value.", {
				code: "PI_SESSION_BUNDLE_LATE_RELEASE_FAILED",
			});
		});
	}

	close(): void {
		this.closed.abort(new Error("Session disposed before runtime work was admitted"));
	}

	mutateResources<T>(label: string, operation: () => T, assertCurrent?: () => void): T {
		// An accepted mutation may finish through its explicit candidate validator during close.
		if (assertCurrent) {
			assertCurrent();
			return operation();
		}
		this.closed.signal.throwIfAborted();
		return this.admission.runNow({ kind: "resource", label }, operation, () => {
			throw new RuntimeGenerationAdmissionError(`Cannot change ${label} during runtime generation replacement.`);
		});
	}

	admit(
		kind: string,
		label: string,
		signal?: AbortSignal,
		runtimeLease?: RuntimeWorkLease,
	): RuntimeWorkLease | Promise<RuntimeWorkLease> {
		const admissionSignal = signal ? AbortSignal.any([signal, this.closed.signal]) : this.closed.signal;
		admissionSignal.throwIfAborted();
		const immediate = runtimeLease ?? this.admission.tryAdmitWork({ kind, label });
		if (immediate) return this.validateAdmission(immediate, admissionSignal);
		return this.admission
			.admitWork({ kind, label, signal: admissionSignal, report: this.report })
			.then((reader) => this.validateAdmission(reader, admissionSignal));
	}

	private validateAdmission(reader: RuntimeWorkLease, signal: AbortSignal): RuntimeWorkLease {
		try {
			signal.throwIfAborted();
			this.admission.assertOwnWorkCurrent(reader);
			return reader;
		} catch (error) {
			reader.release();
			throw error;
		}
	}

	async run<T>(
		kind: string,
		label: string,
		operation: (reader: RuntimeWorkLease) => Promise<T>,
		signal?: AbortSignal,
		borrowed?: RuntimeWorkLease,
		assertCurrent?: () => void,
	): Promise<T> {
		const admitted = this.admit(kind, label, signal, borrowed);
		const reader = admitted instanceof Promise ? await admitted : admitted;
		try {
			assertCurrent?.();
			return await operation(reader);
		} finally {
			reader.release();
		}
	}
}
