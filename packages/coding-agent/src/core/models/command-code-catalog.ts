/** Command Code's public catalog belongs to the agent cache, never to an OAuth credential. */
import {
	AccountRequestError,
	COMMAND_CODE_CATALOG_BYTES,
	COMMAND_CODE_CATALOG_URL,
	COMMAND_CODE_PROVIDER,
	fetchCommandCodeCatalog,
	projectCommandCodeCatalog,
} from "@caupulican/pi-ai/command-code-catalog";
import { runSettlesWithin, SYSTEM_TIMER_PORT } from "../../kernel/timer-port.ts";
import { isTruthyEnvFlag } from "../../kernel/utils/environment-flags.ts";
import { isOfflineModeEnabled } from "../../utils/managed-tool-policy.ts";
import { cacheFile } from "../storage/agent-paths.ts";
import type { AuthStorage } from "../storage/auth-storage.ts";
import { VERSION } from "../storage/runtime-config.ts";
import { withFileLock, writeFileAtomic } from "../util/atomic-file.ts";
import { readOptionalBoundedTextFileSync } from "../util/bounded-file.ts";
import { isPositiveSafeInteger, isRecordObject } from "../util/value-guards.ts";

const MINUTE = 60_000;
const MAX_INTERVAL = 24 * 60 * MINUTE;
const DEFAULT_INTERVAL = 15 * MINUTE;
type Trigger = "list" | "lookup" | "picker" | "session" | "poll";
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

function snapshot(body: unknown, checkedAt: number) {
	const catalog = projectCommandCodeCatalog(body, undefined, { includeHidden: true });
	const interval = Math.min(MAX_INTERVAL, Math.max(MINUTE, catalog.refreshAfterSeconds * 1000));
	return { ...catalog, body, checkedAt, interval };
}

export function cachedCommandCodeCatalog(path: string | undefined) {
	if (!path) return undefined;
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
		return snapshot(saved.body, saved.checkedAt);
	} catch {
		// An absent, corrupt or incompatible cache cannot displace the bundled models.
		return undefined;
	}
}

/** One poller per registry. Shared sessions release it only after the last owner closes. */
export class CommandCodeCatalog {
	private readonly agentDir: string | undefined;
	private readonly auth: AuthStorage;
	private readonly publish?: (catalog: ReturnType<typeof snapshot>) => void;
	private users = 0;
	private unsubscribe?: () => void;
	private timer?: unknown;
	private flight?: { controller: AbortController; done: Promise<void> };
	private failures = 0;
	private retryAt = 0;

	constructor(agentDir: string | undefined, auth: AuthStorage, publish?: CommandCodeCatalog["publish"]) {
		this.agentDir = agentDir;
		this.auth = auth;
		this.publish = publish;
	}

	private get onlinePath() {
		return isOfflineModeEnabled() ? undefined : commandCodeCatalogPath(this.agentDir, this.auth);
	}

	watch() {
		if (!this.agentDir) return async () => {};
		if (!this.users++) {
			this.unsubscribe = this.auth.onDidChange((provider) => {
				if (provider && provider !== COMMAND_CODE_PROVIDER) return;
				if (!this.onlinePath) this.stop();
				else if (this.timer === undefined && (!this.flight || this.flight.controller.signal.aborted))
					void this.refresh("session");
			});
		}
		void this.refresh("session");
		let released = false;
		return async () => {
			if (released) return;
			released = true;
			if (--this.users) return;
			this.unsubscribe?.();
			return this.stop();
		};
	}

	private stop() {
		SYSTEM_TIMER_PORT.clearTimeout(this.timer);
		this.timer = undefined;
		this.flight?.controller.abort();
		return this.flight?.done;
	}

	/** Picker and lookup deadlines bound only the caller. A live session still owns the transfer. */
	async refresh(trigger: Trigger = "picker"): Promise<void> {
		const path = this.onlinePath;
		if (!path) return;
		if (!this.flight || this.flight.controller.signal.aborted) {
			const controller = new AbortController();
			const done = Promise.resolve(this.flight?.done)
				.then(() => {
					if (!controller.signal.aborted) return this.update(path, trigger, controller.signal);
				})
				.finally(() => {
					if (this.flight?.controller === controller) this.flight = undefined;
				});
			this.flight = { controller, done };
		}
		const { done } = this.flight;
		if (!this.users || trigger === "poll" || trigger === "session") return done;
		await runSettlesWithin(done, trigger === "lookup" ? 2000 : 3000, SYSTEM_TIMER_PORT);
	}

	private async update(path: string, trigger: Trigger, lifetime: AbortSignal) {
		SYSTEM_TIMER_PORT.clearTimeout(this.timer);
		const start = Date.now();
		let saved = cachedCommandCodeCatalog(path);
		const interval = saved?.interval ?? DEFAULT_INTERVAL;
		const maxAge =
			trigger === "list"
				? 0
				: Math.min(interval, trigger === "poll" ? interval : trigger === "session" ? 5 * MINUTE : MINUTE);
		const timeout = this.users ? 10_000 : trigger === "lookup" ? 2000 : 3000;
		const signal = AbortSignal.any([lifetime, AbortSignal.timeout(timeout)]);
		const deadlineAt = start + timeout;
		const check = () => {
			signal.throwIfAborted();
			if (Date.now() >= deadlineAt || this.onlinePath !== path) throw new Error("Catalog refresh expired");
		};
		try {
			if (start >= this.retryAt && (!saved || start - saved.checkedAt >= maxAge)) {
				saved = await withFileLock(
					path,
					async () => {
						check();
						const current = cachedCommandCodeCatalog(path);
						if (
							current &&
							((current.checkedAt >= start && current.checkedAt !== saved?.checkedAt) ||
								Date.now() - current.checkedAt < maxAge)
						)
							return current;
						const response = await fetchCommandCodeCatalog(signal, current?.version);
						check();
						const checkedAt = Date.now();
						const next = response === undefined ? current : snapshot(response, checkedAt);
						if (!next) throw new Error("Missing catalog snapshot");
						const selected = current?.version === next.version ? { ...current, checkedAt } : next;
						const text = JSON.stringify({
							piVersion: VERSION,
							url: COMMAND_CODE_CATALOG_URL,
							checkedAt,
							body: selected.body,
						});
						if (Buffer.byteLength(text) > CACHE_BYTES) throw new Error("Catalog snapshot too large");
						await writeFileAtomic(path, text, { mode: 0o600, beforeCommit: check });
						return selected;
					},
					{ deadlineAt, signal, stale: 15_000, retries: 40, minRetryDelayMs: 250, maxRetryDelayMs: 250 },
				);
				check();
				this.failures = this.retryAt = 0;
			}
			if (saved) this.publish?.(saved);
		} catch (error) {
			if (lifetime.aborted) return;
			const retry = error instanceof AccountRequestError ? (error.retryAfterMs ?? 0) : 0;
			if (this.users || retry) {
				this.failures = Math.min(2, this.failures + 1);
				const delay = Math.max(interval * 2 ** this.failures, retry);
				this.retryAt = Date.now() + Math.min(4 * interval, delay * (1 + Math.random() * 0.2));
			}
		} finally {
			if (!lifetime.aborted && this.users && this.onlinePath === path) {
				const now = Date.now();
				const remaining = (saved?.interval ?? interval) - Math.max(0, now - (saved?.checkedAt ?? start));
				const delay = this.retryAt > now ? this.retryAt - now : remaining * (1 + Math.random() * 0.2);
				this.timer = SYSTEM_TIMER_PORT.setTimeout(
					() => {
						this.timer = undefined;
						void this.refresh("poll");
					},
					Math.max(0, Math.ceil(delay)),
				);
			}
		}
	}
}

/** A one-shot CLI command bounds the whole request and leaves no timer behind. */
export function refreshCommandCodeCatalog(
	agentDir: string | undefined,
	auth: AuthStorage,
	trigger: Trigger = "picker",
) {
	return new CommandCodeCatalog(agentDir, auth).refresh(trigger);
}
