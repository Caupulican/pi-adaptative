import { runSettlesWithin } from "../../kernel/timer-port.ts";
import type { Extension, LoadExtensionsResult } from "./types.ts";

/** Both reload phases reject the same bounded extension-load diagnostic. */
export function assertNoExtensionReloadErrors(
	errors: LoadExtensionsResult["errors"],
	phase: "preflight" | "doctor",
): void {
	if (errors.length === 0) return;
	const summary = errors
		.slice(0, 6)
		.map((error) => `${error.path}: ${error.error}`)
		.join("; ");
	throw new Error(`Extension reload failed ${phase}: ${summary}`);
}

const EXTENSION_DISPOSAL_TIMEOUT_MS = 5_000;
const inactiveExtensions = new WeakSet<object>();

export function isExtensionGenerationInactive(extension: Extension): boolean {
	return inactiveExtensions.has(extension) || inactiveExtensions.has(extension.disposers);
}

/**
 * Unsubscribe a replaced extension generation's event handlers and invoke every disposer within
 * one bounded deadline. This lifecycle owner is intentionally independent from extension module
 * loading so ordinary session construction does not pull the loader's bundled SDK graph into
 * memory merely to release an already-loaded generation.
 */
export async function disposeExtensionEventSubscriptions(
	extensions: Extension[],
	options: { deactivate?: boolean; timeoutMs?: number } = {},
): Promise<void> {
	const deadline = Date.now() + (options.timeoutMs ?? EXTENSION_DISPOSAL_TIMEOUT_MS);
	for (const extension of extensions) {
		if (options.deactivate ?? true) {
			inactiveExtensions.add(extension);
			inactiveExtensions.add(extension.disposers);
		}
		// Dispose is unsubscribe + disposer invocation ONLY. It must never clear the extension's
		// own registries (tools/commands/etc.): this function is shared by every dispose caller
		// (resource-loader reload paths, runtime-builder, the lazy-load deactivate:false retry
		// path), not just factory-throw rollback. Rollback of a doomed registration is the
		// factory-load transaction's job (see ExtensionLoadRuntimeSnapshot in factory-runtime.ts).
		for (const unsubscribe of extension.eventUnsubscribes) {
			try {
				unsubscribe();
			} catch {
				// Disposal must never break a reload.
			}
		}
		extension.eventUnsubscribes.length = 0;

		for (const disposer of extension.disposers) {
			try {
				const result = disposer();
				if (result === undefined) continue;
				const completion = Promise.resolve(result).catch(() => undefined);
				const remainingMs = Math.max(0, deadline - Date.now());
				if (remainingMs === 0) continue;
				await runSettlesWithin(completion, remainingMs);
			} catch {
				// Disposal must never break a reload.
			}
		}
		extension.disposers.length = 0;
	}
}
