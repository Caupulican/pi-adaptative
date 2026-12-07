import {
	AnthropicAccountError,
	AntigravityAccountError,
	antigravityCredentialProjectId,
	CommandCodeAccountError,
	fetchCommandCodeAccountUsage,
	getAnthropicOAuthUsage,
	getAntigravityAccountUsage,
	getOpenAICodexUsage,
	getOpenRouterAccountUsage,
	getXaiAccountUsage,
	OpenAICodexAccountError,
	OpenRouterAccountError,
	XaiAccountError,
} from "@caupulican/pi-ai";
import { harnessLog } from "../../kernel/harness-log.ts";
import type { OAuthCredential } from "../auth-storage.ts";
import { IndependentObserverSet } from "../observer-dispatch.ts";
import {
	type AccountUsageAdapter,
	type AccountUsageFetchState,
	type AccountUsageRequest,
	type AccountUsageSnapshot,
	ANTHROPIC_PROVIDER,
	ANTIGRAVITY_PROVIDER,
	type AuthenticatedAccount,
	accountUsageApiKey,
	anthropicUsageSnapshot,
	antigravityUsageSnapshot,
	COMMAND_CODE_PROVIDER,
	codexUsageSnapshot,
	commandCodeUsageSnapshot,
	OPENAI_CODEX_PROVIDER,
	OPENROUTER_PROVIDER,
	openAICodexCredentialHeaders,
	openRouterUsageSnapshot,
	type UsageOverviewRegistry,
	XAI_PROVIDER,
	xaiUsageSnapshot,
} from "./usage-overview.ts";

export const ACCOUNT_USAGE_TIMEOUT_MS = 15_000;
export const ACCOUNT_USAGE_FRESH_MS = 60_000;
export const ACCOUNT_USAGE_CONCURRENCY = 4;
export const ACCOUNT_USAGE_MIN_INTERVAL_MS = 30_000;
export const ACCOUNT_USAGE_MAX_BACKOFF_MS = 15 * 60_000;

export class AccountCredentialsUnavailableError extends Error {
	constructor() {
		super("Account credentials are unavailable");
		this.name = "AccountCredentialsUnavailableError";
	}
}

function isSubscriptionLogin(account: AuthenticatedAccount): boolean {
	return account.auth === "subscription" || account.auth === "oauth";
}

function storedOAuthCredentialForToken(
	registry: UsageOverviewRegistry,
	provider: string,
	accessToken: string | undefined,
): OAuthCredential {
	const credential = registry.authStorage.get(provider);
	if (!accessToken || credential?.type !== "oauth" || credential.access !== accessToken) {
		throw new AccountCredentialsUnavailableError();
	}
	return credential;
}

export function createOpenAICodexUsageAdapter(fetchImpl?: typeof fetch): AccountUsageAdapter {
	return {
		provider: OPENAI_CODEX_PROVIDER,
		request(account, registry) {
			if (!isSubscriptionLogin(account)) return undefined;
			const model = registry.getAll().find((candidate) => candidate.provider === OPENAI_CODEX_PROVIDER);
			return {
				account,
				run: async (signal, isCurrent) => {
					const accessToken = await registry.getApiKeyForProvider(OPENAI_CODEX_PROVIDER);
					if (!accessToken) throw new AccountCredentialsUnavailableError();
					if (!isCurrent()) return undefined;
					return codexUsageSnapshot(
						await getOpenAICodexUsage({
							accessToken,
							credentialHeaders: openAICodexCredentialHeaders(registry, accessToken),
							baseUrl: model?.baseUrl,
							signal,
							...(fetchImpl ? { fetch: fetchImpl } : {}),
						}),
					);
				},
			};
		},
	};
}

export function createAnthropicUsageAdapter(fetchImpl?: typeof fetch): AccountUsageAdapter {
	return {
		provider: ANTHROPIC_PROVIDER,
		request(account, registry) {
			if (!isSubscriptionLogin(account)) return undefined;
			return {
				account,
				run: async (signal, isCurrent) => {
					const accessToken = await registry.getApiKeyForProvider(ANTHROPIC_PROVIDER);
					if (!isCurrent()) return undefined;
					const credential = storedOAuthCredentialForToken(registry, ANTHROPIC_PROVIDER, accessToken);
					return anthropicUsageSnapshot(
						await getAnthropicOAuthUsage({
							accessToken: credential.access,
							signal,
							...(fetchImpl ? { fetch: fetchImpl } : {}),
						}),
					);
				},
			};
		},
	};
}

export function createAntigravityUsageAdapter(fetchImpl?: typeof fetch): AccountUsageAdapter {
	return {
		provider: ANTIGRAVITY_PROVIDER,
		request(account, registry) {
			if (!isSubscriptionLogin(account)) return undefined;
			return {
				account,
				run: async (signal, isCurrent) => {
					const accessToken = await registry.getApiKeyForProvider(ANTIGRAVITY_PROVIDER);
					if (!isCurrent()) return undefined;
					const credential = storedOAuthCredentialForToken(registry, ANTIGRAVITY_PROVIDER, accessToken);
					return antigravityUsageSnapshot(
						await getAntigravityAccountUsage({
							accessToken: credential.access,
							projectId: antigravityCredentialProjectId(credential),
							signal,
							...(fetchImpl ? { fetch: fetchImpl } : {}),
						}),
					);
				},
			};
		},
	};
}

export function createCommandCodeUsageAdapter(fetchImpl?: typeof fetch): AccountUsageAdapter {
	return {
		provider: COMMAND_CODE_PROVIDER,
		request(account, registry) {
			const model = registry.getAll().find((candidate) => candidate.provider === COMMAND_CODE_PROVIDER);
			return {
				account,
				run: async (signal, isCurrent) => {
					const apiKey = await accountUsageApiKey(account, registry);
					if (!apiKey) throw new AccountCredentialsUnavailableError();
					if (!isCurrent()) return undefined;
					return commandCodeUsageSnapshot(
						await fetchCommandCodeAccountUsage(apiKey, {
							baseUrl: model?.baseUrl,
							signal,
							...(fetchImpl ? { fetch: fetchImpl } : {}),
						}),
					);
				},
			};
		},
	};
}

export function createOpenRouterUsageAdapter(fetchImpl?: typeof fetch): AccountUsageAdapter {
	return {
		provider: OPENROUTER_PROVIDER,
		request(account, registry) {
			const model = registry.getAll().find((candidate) => candidate.provider === OPENROUTER_PROVIDER);
			return {
				account,
				run: async (signal, isCurrent) => {
					const apiKey = await accountUsageApiKey(account, registry);
					if (!apiKey) throw new AccountCredentialsUnavailableError();
					if (!isCurrent()) return undefined;
					return openRouterUsageSnapshot(
						await getOpenRouterAccountUsage({
							apiKey,
							baseUrl: model?.baseUrl,
							signal,
							...(fetchImpl ? { fetch: fetchImpl } : {}),
						}),
					);
				},
			};
		},
	};
}

export function createXaiUsageAdapter(fetchImpl?: typeof fetch): AccountUsageAdapter {
	return {
		provider: XAI_PROVIDER,
		request(account, registry) {
			if (!isSubscriptionLogin(account)) return undefined;
			return {
				account,
				run: async (signal, isCurrent) => {
					const accessToken = await registry.getApiKeyForProvider(XAI_PROVIDER);
					if (!isCurrent()) return undefined;
					// Resolution may refresh OAuth or yield a runtime API key. Bind identity to the resolved credential.
					const credential = storedOAuthCredentialForToken(registry, XAI_PROVIDER, accessToken);
					const userId = typeof credential.userId === "string" ? credential.userId.trim() : undefined;
					return xaiUsageSnapshot(
						await getXaiAccountUsage({
							accessToken: credential.access,
							...(userId ? { userId } : {}),
							signal,
							...(fetchImpl ? { fetch: fetchImpl } : {}),
						}),
					);
				},
			};
		},
	};
}

export function describeAccountFailure(error: unknown): string {
	if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "timed out";
	if (error instanceof AccountCredentialsUnavailableError) return "credentials unavailable (run /login)";
	if (
		error instanceof OpenAICodexAccountError ||
		error instanceof AnthropicAccountError ||
		error instanceof CommandCodeAccountError ||
		error instanceof OpenRouterAccountError ||
		error instanceof XaiAccountError ||
		error instanceof AntigravityAccountError
	) {
		const status = error.status;
		if (status === undefined || status < 400) return "unreadable response";
		if (status === 401) return "HTTP 401 (sign-in rejected)";
		if (status === 403) return "HTTP 403 (access denied)";
		if (status === 429) return "HTTP 429 (rate limited)";
		return `HTTP ${status}`;
	}
	if (error instanceof TypeError) return "network error";
	return "unavailable";
}

interface CachedUsage {
	snapshot?: AccountUsageSnapshot;
	failure?: { at: number; error: string; consecutiveFailures: number };
}

export interface AccountUsageMonitorOptions {
	adapters?: readonly AccountUsageAdapter[];
	now?: () => number;
	timeoutMs?: number;
	freshMs?: number;
	minIntervalMs?: number;
	concurrency?: number;
}

function retryAfterOf(error: unknown): number | undefined {
	const isAccountError =
		error instanceof OpenAICodexAccountError ||
		error instanceof AnthropicAccountError ||
		error instanceof CommandCodeAccountError ||
		error instanceof OpenRouterAccountError ||
		error instanceof XaiAccountError ||
		error instanceof AntigravityAccountError;
	return isAccountError && typeof error.retryAfterMs === "number" && error.retryAfterMs > 0
		? error.retryAfterMs
		: undefined;
}

export function createDefaultAccountUsageAdapters(fetchImpl?: typeof fetch): AccountUsageAdapter[] {
	return [
		createOpenAICodexUsageAdapter(fetchImpl),
		createAnthropicUsageAdapter(fetchImpl),
		createAntigravityUsageAdapter(fetchImpl),
		createCommandCodeUsageAdapter(fetchImpl),
		createOpenRouterUsageAdapter(fetchImpl),
		createXaiUsageAdapter(fetchImpl),
	];
}

export class AccountUsageMonitor {
	private readonly adapters: readonly AccountUsageAdapter[];
	private readonly now: () => number;
	private readonly timeoutMs: number;
	private readonly freshMs: number;
	private readonly minIntervalMs: number;
	private readonly concurrency: number;
	private readonly notBefore = new Map<string, number>();
	private readonly cache = new Map<string, CachedUsage>();
	private readonly inflight = new Map<string, Promise<void>>();
	private readonly waiting: Array<() => void> = [];
	private active = 0;
	private readonly updates = new IndependentObserverSet<(accountKey: string) => void>();
	subscribe(listener: (accountKey: string) => void): () => void {
		return this.updates.subscribe(listener);
	}

	constructor(options: AccountUsageMonitorOptions = {}) {
		this.adapters = options.adapters ?? createDefaultAccountUsageAdapters();
		this.now = options.now ?? Date.now;
		this.timeoutMs = options.timeoutMs ?? ACCOUNT_USAGE_TIMEOUT_MS;
		this.freshMs = options.freshMs ?? ACCOUNT_USAGE_FRESH_MS;
		this.minIntervalMs = options.minIntervalMs ?? ACCOUNT_USAGE_MIN_INTERVAL_MS;
		this.concurrency = Math.max(1, options.concurrency ?? ACCOUNT_USAGE_CONCURRENCY);
	}

	private requestFor(account: AuthenticatedAccount, registry: UsageOverviewRegistry): AccountUsageRequest | undefined {
		return this.adapters.find((adapter) => adapter.provider === account.provider)?.request(account, registry);
	}

	supports(account: AuthenticatedAccount, registry: UsageOverviewRegistry): boolean {
		return this.requestFor(account, registry) !== undefined;
	}

	state(account: AuthenticatedAccount, registry: UsageOverviewRegistry): AccountUsageFetchState {
		if (!this.supports(account, registry)) return { kind: "unsupported" };
		const cached = this.cache.get(account.accountKey);
		if (this.inflight.has(account.accountKey)) {
			return { kind: "pending", ...(cached?.snapshot ? { last: cached.snapshot } : {}) };
		}
		const nextAt = this.notBefore.get(account.accountKey);
		const next = nextAt !== undefined && nextAt > this.now() ? { nextRefreshAt: nextAt } : {};
		if (cached?.failure) {
			return {
				kind: "failed",
				at: cached.failure.at,
				error: cached.failure.error,
				...(cached.snapshot ? { last: cached.snapshot } : {}),
				...next,
			};
		}
		return cached?.snapshot ? { kind: "fetched", snapshot: cached.snapshot, ...next } : { kind: "idle" };
	}

	isInflight(): boolean {
		return this.inflight.size > 0;
	}

	canRefresh(key: string, force = false): boolean {
		const now = this.now();
		if (this.inflight.has(key) || now < (this.notBefore.get(key) ?? 0)) return false;
		const cached = this.cache.get(key);
		const at = cached?.failure?.at ?? cached?.snapshot?.observedAt;
		return force || at === undefined || now - at >= this.freshMs;
	}

	async refresh(
		accounts: readonly AuthenticatedAccount[],
		registry: UsageOverviewRegistry,
		options: { force?: boolean; onlyAccountKey?: string; currentAccountKey(provider: string): string },
	): Promise<void> {
		if (options.onlyAccountKey === undefined) {
			const keys = new Set(accounts.map((account) => account.accountKey));
			const now = this.now();
			for (const [key, deadline] of this.notBefore) {
				if (!keys.has(key) && deadline <= now && !this.inflight.has(key)) {
					this.notBefore.delete(key);
					this.cache.delete(key);
				}
			}
		}
		const pending: Promise<void>[] = [];
		const queue: AccountUsageRequest[] = [];
		for (const account of accounts) {
			// A focused refresh still receives the full inventory for pruning disconnected accounts.
			if (options.onlyAccountKey !== undefined && account.accountKey !== options.onlyAccountKey) continue;
			const running = this.inflight.get(account.accountKey);
			if (running) {
				pending.push(running);
				continue;
			}
			if (!this.canRefresh(account.accountKey, options.force)) continue;
			const request = this.requestFor(account, registry);
			if (request) queue.push(request);
		}
		for (const request of queue) {
			this.notBefore.set(request.account.accountKey, this.now() + this.minIntervalMs);
			const run = this.queued(request, options.currentAccountKey).finally(() => {
				this.inflight.delete(request.account.accountKey);
				this.updates.notify(
					(listener) => listener(request.account.accountKey),
					() => {},
				);
			});
			this.inflight.set(request.account.accountKey, run);
			pending.push(run);
		}
		await Promise.all(pending);
	}

	private async queued(request: AccountUsageRequest, currentAccountKey: (provider: string) => string): Promise<void> {
		if (this.active >= this.concurrency) await new Promise<void>((resolve) => this.waiting.push(resolve));
		this.active++;
		try {
			await this.run(request, currentAccountKey);
		} finally {
			this.active--;
			this.waiting.shift()?.();
		}
	}

	private async run(request: AccountUsageRequest, currentAccountKey: (provider: string) => string): Promise<void> {
		const key = request.account.accountKey;
		const previous = this.cache.get(key)?.snapshot;
		try {
			const isCurrent = () => currentAccountKey(request.account.provider) === key;
			if (!isCurrent()) return;
			const result = await request.run(AbortSignal.timeout(this.timeoutMs), isCurrent);
			if (!result) return;
			if (currentAccountKey(request.account.provider) !== key) return;
			this.cache.set(key, { snapshot: { ...result, observedAt: this.now(), source: "account_api" } });
		} catch (error) {
			const retryAfter = retryAfterOf(error);
			if (retryAfter !== undefined) {
				this.notBefore.set(key, Math.max(this.notBefore.get(key) ?? 0, this.now() + retryAfter));
			}
			if (currentAccountKey(request.account.provider) !== key) return;
			const existingFailure = this.cache.get(key)?.failure;
			const consecutiveFailures = (existingFailure?.consecutiveFailures ?? 0) + 1;
			const backoffMs = Math.min(this.minIntervalMs * 2 ** (consecutiveFailures - 1), ACCOUNT_USAGE_MAX_BACKOFF_MS);
			this.notBefore.set(key, Math.max(this.notBefore.get(key) ?? 0, this.now() + backoffMs));
			const failure = describeAccountFailure(error);
			harnessLog.log(existingFailure ? "debug" : "warn", "provider", "an account usage fetch failed", () => ({
				provider: request.account.provider,
				reason: failure,
				consecutiveFailures,
				backoffMs,
				retryAfterMs: retryAfter,
			}));
			this.cache.set(key, {
				...(previous ? { snapshot: previous } : {}),
				failure: { at: this.now(), error: failure, consecutiveFailures },
			});
		}
	}
}

const defaultScope = {};
const sharedMonitors = new WeakMap<object, AccountUsageMonitor>();

export function getSharedAccountUsageMonitor(registry?: UsageOverviewRegistry): AccountUsageMonitor {
	const scope = registry ?? defaultScope;
	let monitor = sharedMonitors.get(scope);
	if (!monitor) {
		monitor = new AccountUsageMonitor();
		sharedMonitors.set(scope, monitor);
	}
	return monitor;
}
