/** Publishes live prompt and tool changes through cache custody at a safe foreground boundary. */
import type { CacheCustody } from "./context/cache-custody.ts";

export class LiveReloadCustody {
	private readonly custody: CacheCustody;
	private readonly busy: () => boolean | string;
	private readonly generation: () => number;
	private runtime?: Promise<void>;
	private readonly prepareRuntime: () => Promise<void>;
	private readonly isDisposed: () => boolean;
	private readonly warn: (message: string) => void;
	private readonly changeExtension?: (
		path: string | undefined,
		action: "unload" | "load" | "reconcile",
	) => Promise<void>;

	constructor(
		custody: CacheCustody,
		busy: () => boolean | string,
		generation: () => number,
		warn: (message: string) => void,
		changeExtension?: LiveReloadCustody["changeExtension"],
		prepareRuntime: () => Promise<void> = async () => {},
		isDisposed: () => boolean = () => false,
	) {
		this.custody = custody;
		this.busy = busy;
		this.generation = generation;
		this.warn = warn;
		this.changeExtension = changeExtension;
		this.prepareRuntime = prepareRuntime;
		this.isDisposed = isDisposed;
	}

	request(
		kind: string,
		apply: () => boolean | Promise<void>,
		sanctionOnApply?: false,
		options?: { mandatory?: boolean; sanctionKind?: string; reason?: string },
	): Promise<void> {
		const generation = this.generation();
		const custodyKind = `live-reload:${kind}`;
		const mandatory = options?.mandatory === true;
		const reason = options?.reason ?? "live resources changed";
		const applied: { result?: Promise<void> } = {};
		let returned = false;
		const admit = (): "applied" | "deferred" =>
			this.custody.request({
				kind: custodyKind,
				reason,
				sanctionOnApply: false,
				mandatory,
				admitted: !this.busy(),
				apply: () => {
					if (this.generation() !== generation) return;
					// Compaction can flush cache custody while a turn still owns the runtime.
					if (!mandatory && this.busy()) {
						admit();
						return;
					}
					const result = (async () => {
						const changed = apply();
						if (typeof changed === "object") await changed;
						if (changed !== false && sanctionOnApply !== false && this.generation() === generation) {
							this.custody.sanction(options?.sanctionKind ?? custodyKind, reason);
						}
					})();
					if (returned) void result.catch((error: unknown) => this.warn(String(error)));
					applied.result = result;
				},
			});
		if (mandatory || !this.busy()) this.custody.withdraw(custodyKind);
		const outcome = admit();
		returned = true;
		return outcome === "applied" ? Promise.resolve(applied.result) : Promise.resolve();
	}

	/** The runtime writer takes admission synchronously after readiness and generation are rechecked. */
	requestRuntime(kind: string, apply: () => Promise<void>, exact = false, ignoreBusy = false): Promise<void> {
		const generation = this.generation();
		const checkBusy = () => (this.isDisposed() ? "the session is disposed" : ignoreBusy ? false : this.busy());
		const busyError = (busy: boolean | string) =>
			new Error(
				`Cannot reload while ${typeof busy === "string" ? busy : "the agent is streaming or a tool call is active"}`,
			);
		const admitted = (stage: "prepare" | "apply"): boolean => {
			if (this.generation() !== generation) {
				if (exact) throw new Error("Runtime reload context changed");
				return false;
			}
			const busy = checkBusy();
			if (!busy) return true;
			if (exact) throw busyError(busy);
			if (stage === "prepare") return true;
			void this.request(kind, run, false).catch((error: unknown) => this.warn(String(error)));
			return false;
		};
		const run = () => {
			const previous = this.runtime;
			const completion = (async () => {
				await previous?.catch(() => {});
				if (!admitted("prepare")) return;
				await this.prepareRuntime();
				if (!admitted("apply")) return;
				await apply();
				if (this.generation() === generation)
					this.custody.sanction(`live-reload:${kind}`, "live resource generation committed");
			})();
			this.runtime = completion;
			const clear = () => {
				if (this.runtime === completion) this.runtime = undefined;
			};
			void completion.then(clear, clear);
			return completion;
		};
		const busy = checkBusy();
		if (exact) return busy ? Promise.reject(busyError(busy)) : run();
		return this.request(kind, run, false);
	}

	requestExactRuntime(kind: string, apply: () => Promise<void>, options?: { ignoreBusy?: boolean }): Promise<void> {
		return this.requestRuntime(kind, apply, true, options?.ignoreBusy);
	}

	deferWhileBusy(kind: string, apply: () => void): boolean {
		if (!this.busy()) return false;
		this.requestPromptChange(kind, () => {
			apply();
			return true;
		});
		return true;
	}

	requestPromptChange(
		kind: string,
		apply: () => boolean,
		options?: { mandatory?: boolean; sanctionKind?: string; reason?: string },
	): void {
		void this.request(kind, apply, undefined, options).catch((error: unknown) => this.warn(String(error)));
	}

	/** Unload, load, or reconcile extensions without full reload (falls back to full reload on error). */
	extensionChange(path: string | undefined, action: "unload" | "load" | "reconcile"): Promise<void> {
		return this.requestExactRuntime(path ?? "extensions", async () => this.changeExtension?.(path, action));
	}
}
