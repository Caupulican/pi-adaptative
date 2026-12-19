/**
 * The real System One behind the measurement CLIs (`npm run eval:*`): the credentials and access a session uses, and the
 * adapter over them. A measurement CLI spends System One requests, so it resolves this once and reports an unconfigured
 * System One instead of judging without one. `runEvalCliEntry` runs a CLI's `main` only when its module is the entry.
 */
import { pathToFileURL } from "node:url";
import { AuthStorage } from "../../src/core/storage/auth-storage.ts";
import { ModelRegistry } from "../../src/core/models/model-registry.ts";
import { SettingsManager } from "../../src/core/settings/settings-manager.ts";
import { systemOneAccessFromSession } from "../../src/core/system-one/access.ts";
import type { SystemOneJevAdapter } from "../../src/core/system-one/adapter.ts";
import { createSystemOneAdapter } from "../../src/core/system-one/session-source.ts";

export type SystemOneEvalSetup =
	| { readonly kind: "ready"; readonly adapter: SystemOneJevAdapter }
	| { readonly kind: "unconfigured"; readonly setup: string };

export async function resolveSystemOneEvalAdapter(): Promise<SystemOneEvalSetup> {
	const settings = SettingsManager.create(process.cwd());
	const authStorage = AuthStorage.create();
	const modelRegistry = ModelRegistry.create(authStorage);
	const access = systemOneAccessFromSession(settings, authStorage);
	const outcome = await access.resolve();
	if (outcome.kind !== "ready") return { kind: "unconfigured", setup: outcome.setup };
	const { adapter } = createSystemOneAdapter({ access, registry: modelRegistry });
	return { kind: "ready", adapter };
}

/** Runs a measurement CLI's `main` when `moduleUrl` is the process's entry module, and exits with its code. */
export function runEvalCliEntry(moduleUrl: string, main: (argv: string[]) => Promise<number>): void {
	if (!process.argv[1] || moduleUrl !== pathToFileURL(process.argv[1]).href) return;
	main(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(error) => {
			process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
			process.exit(2);
		},
	);
}
