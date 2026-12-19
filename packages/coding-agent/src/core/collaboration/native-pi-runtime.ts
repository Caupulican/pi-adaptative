import type {
	ActiveSessionContextPort,
	AgentSessionEventListener,
	AgentSessionRuntimeResourcePort,
} from "../orchestration/session-contracts.ts";
import { attachNativePiActivity, type NativePiActivity } from "./native-pi-activity.ts";

interface NativePiActivitySessionPort {
	readonly nativeActivity: {
		readonly foreground: Parameters<typeof attachNativePiActivity>[0]["foreground"];
		isSettled(): boolean;
		subscribeActivity(listener: () => void): () => void;
	};
	subscribe(listener: AgentSessionEventListener): () => void;
}

/** Owns the native status connection across /new, /resume, /fork, and startup cancellation. */
export class SessionNativePiActivityRuntime implements AgentSessionRuntimeResourcePort<NativePiActivitySessionPort> {
	private handle?: NativePiActivity;
	private operation: Promise<void> = Promise.resolve();
	private generation = 0;
	private activated: boolean;
	private readonly options: Parameters<typeof attachNativePiActivity>[1];

	constructor(
		options: NonNullable<Parameters<typeof attachNativePiActivity>[1]> & { deferInitialSettlement?: boolean } = {},
	) {
		this.options = options;
		this.activated = !options.deferInitialSettlement;
	}

	get active(): boolean {
		return this.handle !== undefined;
	}

	/**
	 * A collaboration host that cannot be reached is a status-signal failure, not a session failure:
	 * the failure is reported through `onError` and the session keeps running standalone. Nothing is
	 * retried silently; the next session replacement attaches again.
	 */
	start(session: NativePiActivitySessionPort, active: ActiveSessionContextPort): Promise<void> {
		// Captured with the session: the runtime is live and moves to the next session on a swap.
		const sessionManager = active.sessionManager;
		const generation = ++this.generation;
		return this.replace(async () => {
			const port = session.nativeActivity;
			let handle: NativePiActivity | undefined;
			try {
				handle = await attachNativePiActivity(
					{
						...port,
						isSettled: () => this.activated && port.isSettled(),
						sessionManager,
						subscribe: (listener) => session.subscribe(listener),
					},
					this.options,
				);
				await handle?.flush();
			} catch (error) {
				await handle?.dispose().catch(() => {});
				this.report(error);
				return;
			}
			if (generation === this.generation) this.handle = handle;
			else await handle?.dispose();
		});
	}

	private report(error: unknown): void {
		const failure = error instanceof Error ? error : new Error(String(error));
		try {
			this.options?.onError?.(failure);
		} catch {
			/* Status telemetry cannot abort startup. */
		}
	}

	/** Initial idle must follow UI/input binding, never just process startup. */
	async activate(): Promise<void> {
		await this.operation;
		this.activated = true;
		this.handle?.refresh();
		await this.handle?.flush();
	}

	stop(): Promise<void> {
		this.generation++;
		return this.replace(async () => {});
	}

	private replace(install: () => Promise<void>): Promise<void> {
		const pending = this.operation.then(async () => {
			const old = this.handle;
			this.handle = undefined;
			if (old) await old.dispose();
			await install();
		});
		this.operation = pending.catch(() => {});
		return pending;
	}
}
