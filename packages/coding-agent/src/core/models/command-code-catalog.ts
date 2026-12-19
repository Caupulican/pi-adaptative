/** Command Code's public catalog belongs to the agent cache, never to an OAuth credential. */
import {
	COMMAND_CODE_CATALOG_BYTES,
	COMMAND_CODE_CATALOG_URL,
	COMMAND_CODE_PROVIDER,
	fetchCommandCodeCatalog,
	projectCommandCodeCatalog,
} from "@caupulican/pi-ai/command-code-catalog";
import { isTruthyEnvFlag } from "../../kernel/utils/environment-flags.ts";
import { isOfflineModeEnabled } from "../../utils/managed-tool-policy.ts";
import { cacheFile } from "../storage/agent-paths.ts";
import type { AuthStorage } from "../storage/auth-storage.ts";
import { VERSION } from "../storage/runtime-config.ts";
import { withFileLock, writeFileAtomic } from "../util/atomic-file.ts";
import { readOptionalBoundedTextFileSync } from "../util/bounded-file.ts";
import { isPositiveSafeInteger, isRecordObject } from "../util/value-guards.ts";

const DISCOVERY_TIMEOUT_MS = 3_000;
const CACHE_BYTES = COMMAND_CODE_CATALOG_BYTES + 1024;

export function commandCodeCatalogPath(agentDir: string | undefined, auth: AuthStorage): string | undefined {
	if (
		!agentDir ||
		isTruthyEnvFlag(process.env.CMD_DISABLE_REMOTE_MODEL_CATALOG) ||
		auth.get(COMMAND_CODE_PROVIDER)?.type !== "oauth" ||
		auth.getRuntimeApiKey(COMMAND_CODE_PROVIDER) ||
		!auth.hasAuth(COMMAND_CODE_PROVIDER)
	)
		return undefined;
	return cacheFile(agentDir, "command-code", "models.json");
}

function readSnapshot(path: string) {
	try {
		const text = readOptionalBoundedTextFileSync(path, CACHE_BYTES, "Command Code catalog");
		if (!text) return undefined;
		const saved: unknown = JSON.parse(text);
		if (
			!isRecordObject(saved) ||
			saved.piVersion !== VERSION ||
			saved.url !== COMMAND_CODE_CATALOG_URL ||
			!isPositiveSafeInteger(saved.checkedAt) ||
			saved.checkedAt > Date.now()
		)
			return undefined;
		const catalog = projectCommandCodeCatalog(saved.body);
		const lifetime = Math.min(3600, Math.max(60, catalog.refreshAfterSeconds)) * 1000;
		return { ...catalog, body: saved.body, fresh: Date.now() - saved.checkedAt < lifetime };
	} catch {
		// An absent, corrupt or incompatible cache cannot displace the bundled models.
		return undefined;
	}
}

/** Offline sessions can use a previously validated list without scheduling network work. */
export function cachedCommandCodeModels(path: string | undefined) {
	return path ? readSnapshot(path)?.models : undefined;
}

/** Only explicit discovery refreshes the shared snapshot. Registry construction stays synchronous. */
export async function refreshCommandCodeCatalog(agentDir: string | undefined, auth: AuthStorage): Promise<void> {
	const eligiblePath = () => (isOfflineModeEnabled() ? undefined : commandCodeCatalogPath(agentDir, auth));
	const path = eligiblePath();
	if (!path || readSnapshot(path)?.fresh) return;
	const deadlineAt = Date.now() + DISCOVERY_TIMEOUT_MS;
	const signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
	const assertCurrent = () => {
		signal.throwIfAborted();
		if (Date.now() >= deadlineAt || eligiblePath() !== path) throw new Error("Command Code discovery expired");
	};
	try {
		await withFileLock(
			path,
			async () => {
				// A concurrent picker or CLI invocation can have refreshed while we waited.
				const current = readSnapshot(path);
				if (current?.fresh) return;
				assertCurrent();
				const response = await fetchCommandCodeCatalog(signal, current?.version);
				assertCurrent();
				const body = response === undefined ? current?.body : response;
				if (response !== undefined) projectCommandCodeCatalog(response);
				const text = JSON.stringify({
					piVersion: VERSION,
					url: COMMAND_CODE_CATALOG_URL,
					checkedAt: Date.now(),
					body,
				});
				if (Buffer.byteLength(text) > CACHE_BYTES) return;
				await writeFileAtomic(path, text, { mode: 0o600, beforeCommit: assertCurrent });
			},
			{ deadlineAt, signal },
		);
	} catch {
		// Discovery is optional. A failed fetch, validation or write leaves the previous snapshot intact.
	}
}
