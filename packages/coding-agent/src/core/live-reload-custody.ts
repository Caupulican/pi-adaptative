/** Publishes live prompt and tool changes through cache custody at a safe foreground boundary. */
import type { CacheCustody } from "./context/cache-custody.ts";

export class LiveReloadCustody {
	private readonly custody: CacheCustody;
	private readonly busy: () => boolean | string;
	private readonly generation: () => number;
	private runtime?: Promise<void>;
	private readonly prepareRuntime: () => Promise<void>;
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
	) {
		this.custody = custody;
		this.busy = busy;
		this.generation = generation;
		this.warn = warn;
		this.changeExtension = changeExtension;
		this.prepareRuntime = prepareRuntime;
	}

	request(kind: string, apply: () => boolean | Promise<void>, sanctionOnApply?: false): Promise<void> {
		const generation = this.generation();
		const custodyKind = `live-reload:${kind}`;
		const applied: { result?: Promise<void> } = {};
		let returned = false;
		const admit = (): "applied" | "deferred" =>
			this.custody.request({
				kind: custodyKind,
				reason: "live resources changed",
				sanctionOnApply: false,
				admitted: !this.busy(),
				apply: () => {
					if (this.generation() !== generation) return;
					// Compaction can flush cache custody while a turn still owns the runtime.
					if (this.busy()) {
						admit();
						return;
					}
					const result = (async () => {
						const changed = apply();
						if (typeof changed === "object") await changed;
						if (changed !== false && sanctionOnApply !== false && this.generation() === generation) {
							this.custody.sanction(custodyKind, "live resources changed");
						}
					})();
					if (returned) void result.catch((error: unknown) => this.warn(String(error)));
					applied.result = result;
				},
			});
		if (!this.busy()) this.custody.withdraw(custodyKind);
		const outcome = admit();
		returned = true;
		return outcome === "applied" ? Promise.resolve(applied.result) : Promise.resolve();
	}

	/** The runtime writer takes admission synchronously after readiness and generation are rechecked. */
	requestRuntime(kind: string, apply: () => Promise<void>, exact = false): Promise<void> {
		const generation = this.generation();
		const busyError = (busy: boolean | string) =>
			new Error(
				`Cannot reload while ${typeof busy === "string" ? busy : "the agent is streaming or a tool call is active"}`,
			);
		const run = () => {
			const previous = this.runtime;
			const completion = (async () => {
				await previous?.catch(() => {});
				if (this.generation() !== generation) {
					if (exact) throw new Error("Runtime reload context changed");
					return;
				}
				const atStart = this.busy();
				if (exact && atStart) throw busyError(atStart);
				await this.prepareRuntime();
				if (this.generation() !== generation) {
					if (exact) throw new Error("Runtime reload context changed");
					return;
				}
				const busy = this.busy();
				if (busy) {
					if (exact) throw busyError(busy);
					void this.request(kind, run, false).catch((error: unknown) => this.warn(String(error)));
					return;
				}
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
		const busy = this.busy();
		if (exact) return busy ? Promise.reject(busyError(busy)) : run();
		return this.request(kind, run, false);
	}

	requestExactRuntime(kind: string, apply: () => Promise<void>): Promise<void> {
		return this.requestRuntime(kind, apply, true);
	}

	deferWhileBusy(kind: string, apply: () => void): boolean {
		if (!this.busy()) return false;
		this.requestPromptChange(kind, () => {
			apply();
			return true;
		});
		return true;
	}

	requestPromptChange(kind: string, apply: () => boolean): void {
		void this.request(kind, apply).catch((error: unknown) => this.warn(String(error)));
	}

	/**
	 * Unload a single extension without full reload.
	 * Runs the extension's session_shutdown lifecycle, unregisters its providers,
	 * disposes its event subscriptions, and rebuilds the runtime.
	 * Falls back to full reload on error.
	 *
	 * Load a single extension without full reload.
	 * Loads the extension with fresh import, rebuilds the runtime,
	 * and runs the extension's session_start lifecycle.
	 * Falls back to full reload on error.
	 *
	 * Reconcile loaded extensions with the active profile.
	 * Loads extensions that should be enabled but aren't, and unloads extensions that shouldn't be.
	 * Falls back to full reload if any individual load/unload fails.
	 */
	extensionChange(path: string | undefined, action: "unload" | "load" | "reconcile"): Promise<void> {
		return this.requestExactRuntime(path ?? "extensions", async () => this.changeExtension?.(path, action));
	}
}
