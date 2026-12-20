import type {
	AnthropicOAuthUsage,
	AntigravityAccountUsage,
	Api,
	CommandCodeAccountUsage,
	Model,
	OpenAICodexLimitReachedType,
	OpenAICodexUsage,
	OpenRouterAccountUsage,
	XaiAccountUsage,
} from "@caupulican/pi-ai";
import {
	backgroundCostBreakdown,
	type SessionCostSummary,
	type SessionTaskAndModelSummary,
} from "../cost/cost-summary.ts";
import type { AuthCredential } from "../storage/auth-storage.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import { describeProviderAccountKey, type UsageKeyConfigSource, usageAccountBinding } from "./account-key.ts";
import { entryKey } from "./ledger.ts";
import type { ProviderLimitReason, ProviderUsageRecord } from "./limit-state.ts";
import type { ProviderLoadView } from "./load-view.ts";

export interface UsageWindow {
	/** Full family names when a grouped display label needs clipping. */
	modelFamilies?: readonly string[];
	id?: string;
	label: string;
	usedPercent: number;
	resetsAt?: number;
	detail?: string;
}

export interface AccountUsageSnapshot {
	observedAt: number;
	source: "account_api" | "response_headers";
	plan?: string;
	windows: UsageWindow[];
	balance?: string;
	limitReached?: string;
	resetCredits?: number;
	details?: string[];
}

export type AccountUsageFetchState =
	| { kind: "unsupported" }
	| { kind: "idle" }
	| { kind: "pending"; last?: AccountUsageSnapshot }
	| { kind: "fetched"; snapshot: AccountUsageSnapshot; nextRefreshAt?: number }
	| { kind: "failed"; at: number; error: string; last?: AccountUsageSnapshot; nextRefreshAt?: number };

/** Most recent successful observation, including one retained during a refresh or failure. */
export function latestUsageSnapshot(state: AccountUsageFetchState): AccountUsageSnapshot | undefined {
	return state.kind === "fetched"
		? state.snapshot
		: state.kind === "pending" || state.kind === "failed"
			? state.last
			: undefined;
}

export type AccountAuthKind = "subscription" | "oauth" | "api_key" | "environment" | "models_json" | "headers";

export interface AuthenticatedAccount {
	provider: string;
	displayName: string;
	accountKey: string;
	accountLabel: string;
	auth: AccountAuthKind;
}

export interface AccountOverview extends AuthenticatedAccount {
	active?: boolean;
	inflight: { foreground: number; worker: number; background: number };
	limit?: { until: number; reason: ProviderLimitReason; detail?: string };
	passive?: AccountUsageSnapshot;
	fetch: AccountUsageFetchState;
	canRedeemReset: boolean;
}

export interface UsageOverview {
	at: number;
	session: {
		unresolvedUsageRequests?: number;
		usageAccountingIncomplete?: true;
		modelUnknownTokens?: number;
		modelUnknownOperations?: number;
		apiEquivalentPartial?: boolean;
		costUsd: number;
		reportedCostUsd?: number;
		costEstimate?: "base-rates";
		rootCostUsd?: number;
		/** Delegated workers and bots only; the ICM history summaries are `icmCostUsd`. */
		subagentCostUsd: number;
		icmCostUsd: number;
		subscription: boolean;
		tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
		context: { tokens: number | null; window: number; percent: number | null; cachedTokens?: number | null } | null;
	};
	today: {
		modelUnknownTokens?: number;
		modelUnknownOperations?: number;
		apiEquivalentPartial?: boolean;
		costUsd: number;
		reportedCostUsd?: number;
		rootCostUsd?: number;
		subagentCostUsd: number;
		icmCostUsd: number;
		pending?: boolean;
		costEstimate?: "base-rates";
	};
	taskMetrics?: SessionTaskAndModelSummary;
	machine: {
		inflight: number;
		otherAccountsInflight: number;
		otherAccountLimits: number;
		emergencyStop: { engaged: boolean; reason?: string };
	};
	accounts: AccountOverview[];
}

export interface UsageOverviewRegistry extends UsageKeyConfigSource {
	getAll(): Model<Api>[];
	getAuthenticatedProviders(): string[];
	getProviderDisplayName(provider: string): string;
	getProviderAuthStatus(provider: string): { configured: boolean; source?: string };
	getApiKeyForProvider(provider: string): Promise<string | undefined>;
	readonly authStorage: {
		getRuntimeApiKey?(provider: string): string | undefined;
		get(provider: string): AuthCredential | undefined;
		getOAuthProviders(): ReadonlyArray<{ id: string; isSubscription?: boolean }>;
		getOAuthRequestHeaders(provider: string, apiKey: string): Record<string, string> | undefined;
	};
}

export interface AccountUsageRequest {
	account: AuthenticatedAccount;
	run(
		signal: AbortSignal,
		isCurrent: () => boolean,
	): Promise<Omit<AccountUsageSnapshot, "observedAt" | "source"> | undefined>;
}

export interface AccountUsageAdapter {
	provider: string;
	request(account: AuthenticatedAccount, registry: UsageOverviewRegistry): AccountUsageRequest | undefined;
}

export const OPENAI_CODEX_PROVIDER = "openai-codex";

export function openAICodexCredentialHeaders(
	registry: UsageOverviewRegistry,
	accessToken: string,
): Record<string, string> | undefined {
	return registry.authStorage.getOAuthRequestHeaders(OPENAI_CODEX_PROVIDER, accessToken);
}
export const ANTHROPIC_PROVIDER = "anthropic";
export const ANTIGRAVITY_PROVIDER = "google-antigravity";
export const COMMAND_CODE_PROVIDER = "command-code";
export const OPENROUTER_PROVIDER = "openrouter";
export const XAI_PROVIDER = "xai";

function authKind(registry: UsageOverviewRegistry, provider: string): AccountAuthKind {
	if (registry.authStorage.getRuntimeApiKey?.(provider)) return "environment";
	let credential: AuthCredential | undefined;
	try {
		credential = registry.authStorage.get(provider);
	} catch {
		credential = undefined;
	}
	if (credential?.type === "oauth") {
		return registry.authStorage.getOAuthProviders().some((oauth) => oauth.id === provider && oauth.isSubscription)
			? "subscription"
			: "oauth";
	}
	if (credential) return "api_key";
	const source = registry.getProviderAuthStatus(provider).source;
	if (source === "environment" || source === "runtime") return "environment";
	if (source === "models_json_key" || source === "models_json_command") return "models_json";
	return "headers";
}

// Keep resolved command material off the public dashboard model; only its admitted request can consume it.
const preparedKeys = new WeakMap<AuthenticatedAccount, string | undefined>();
export async function accountUsageApiKey(
	account: AuthenticatedAccount,
	registry: UsageOverviewRegistry,
): Promise<string | undefined> {
	if (preparedKeys.has(account)) return preparedKeys.get(account);
	// A deadline may expire between inventory discovery and request admission.
	const binding = usageAccountBinding(registry.authStorage, account.provider, registry, true);
	if ("apiKey" in binding) return binding.accountKey === account.accountKey ? binding.apiKey : undefined;
	return registry.getApiKeyForProvider(account.provider);
}

export function listAuthenticatedAccounts(
	registry: UsageOverviewRegistry,
	shouldPrepare?: (provider: string, accountKey: string) => boolean,
): AuthenticatedAccount[] {
	return registry.getAuthenticatedProviders().map((provider) => {
		let binding = usageAccountBinding(registry.authStorage, provider, registry);
		if (
			(provider === COMMAND_CODE_PROVIDER || provider === OPENROUTER_PROVIDER) &&
			shouldPrepare?.(provider, binding.accountKey)
		) {
			binding = usageAccountBinding(registry.authStorage, provider, registry, true);
		}
		const { accountKey } = binding;
		const account = {
			provider,
			displayName: registry.getProviderDisplayName(provider),
			accountKey,
			accountLabel: describeProviderAccountKey(accountKey).slice(provider.length).trim(),
			auth: authKind(registry, provider),
		};
		if ("apiKey" in binding) preparedKeys.set(account, binding.apiKey);
		return account;
	});
}

function finite(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function providerText(value: string, maxChars = 48): string {
	const cleaned = value
		.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "")
		.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

const NAMED_WINDOWS: ReadonlyArray<readonly [number, string]> = [
	[5 * 60, "5h"],
	[24 * 60, "daily"],
	[7 * 24 * 60, "weekly"],
	[30 * 24 * 60, "monthly"],
	[365 * 24 * 60, "annual"],
];

export function windowLabel(name: string, seconds: number | undefined): string {
	if (seconds === undefined || seconds <= 0) return providerText(name);
	const minutes = Math.ceil(seconds / 60);
	const named = NAMED_WINDOWS.find(([expected]) => minutes >= expected * 0.95 && minutes <= expected * 1.05)?.[1];
	const span = named ?? (minutes >= 60 ? `${Math.round(minutes / 60)}h` : `${minutes}m`);
	return `${providerText(name)} ${span}`;
}

function passiveWindow(name: string, value: unknown): UsageWindow | undefined {
	if (!isPlainRecord(value)) return undefined;
	const usedPercent = finite(value.usedPercent);
	if (usedPercent === undefined) return undefined;
	const minutes = finite(value.windowMinutes);
	const resetsAt = finite(value.resetsAt);
	return {
		label: windowLabel(name, minutes === undefined ? undefined : minutes * 60),
		usedPercent,
		...(resetsAt !== undefined && resetsAt > 0 ? { resetsAt: resetsAt * 1000 } : {}),
	};
}

const NUMERIC_BALANCE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export function formatCodexCredits(credits: {
	hasCredits: boolean;
	unlimited: boolean;
	balance?: string;
}): string | undefined {
	if (credits.unlimited) return "credits unlimited";
	if (!credits.hasCredits) return undefined;
	const raw = credits.balance?.trim() ?? "";
	const value = NUMERIC_BALANCE.test(raw) ? Number(raw) : Number.NaN;
	return Number.isFinite(value) && value > 0 && value < 1e15
		? `${Math.round(value).toLocaleString("en-US")} credits`
		: "credits available";
}

export function passiveSnapshot(record: ProviderUsageRecord): AccountUsageSnapshot | undefined {
	const windows: UsageWindow[] = [];
	for (const entry of record.rateLimits) {
		if (!isPlainRecord(entry)) continue;
		const name =
			typeof entry.limitName === "string" && entry.limitName.trim()
				? entry.limitName.trim()
				: typeof entry.limitId === "string" && entry.limitId.trim()
					? entry.limitId.trim()
					: "window";
		for (const key of ["primary", "secondary"] as const) {
			const window = passiveWindow(name, entry[key]);
			if (window) windows.push(window);
		}
	}
	const balance = record.credits ? formatCodexCredits(record.credits) : undefined;
	if (windows.length === 0 && !balance) return undefined;
	return {
		observedAt: record.at,
		source: "response_headers",
		windows,
		...(balance ? { balance } : {}),
	};
}

const CODEX_LIMIT_REACHED_TEXT: Readonly<Record<OpenAICodexLimitReachedType, string>> = {
	rate_limit_reached: "rate limit reached",
	workspace_owner_credits_depleted: "workspace owner credits depleted",
	workspace_member_credits_depleted: "workspace member credits depleted",
	workspace_owner_usage_limit_reached: "workspace owner usage limit reached",
	workspace_member_usage_limit_reached: "workspace member usage limit reached",
	unknown: "limit reached (unrecognized reason)",
};

export function codexUsageSnapshot(usage: OpenAICodexUsage): Omit<AccountUsageSnapshot, "observedAt" | "source"> {
	const windows: UsageWindow[] = [];
	for (const limit of usage.limits) {
		for (const window of [limit.primary, limit.secondary]) {
			if (!window) continue;
			windows.push({
				label: windowLabel(limit.name, window.windowSeconds),
				usedPercent: window.usedPercent,
				...(window.resetsAt !== undefined ? { resetsAt: window.resetsAt * 1000 } : {}),
			});
		}
	}
	const balance = usage.credits ? formatCodexCredits(usage.credits) : undefined;
	const monthly = usage.spendControl?.individualLimit;
	if (monthly) {
		windows.push({
			label: "monthly credit limit",
			usedPercent: monthly.usedPercent,
			...(monthly.resetsAt !== undefined ? { resetsAt: monthly.resetsAt * 1000 } : {}),
			detail: `${monthly.used} of ${monthly.limit} credits used`,
		});
	}
	const reasons = [
		...(usage.limitReachedType ? [CODEX_LIMIT_REACHED_TEXT[usage.limitReachedType]] : []),
		...usage.limits
			.filter((limit) => limit.allowed === false || limit.limitReached === true)
			.map((limit) => `${providerText(limit.name)} ${limit.allowed === false ? "not allowed" : "limit reached"}`),
		...(usage.spendControl?.reached ? ["spend limit reached"] : []),
	];
	const limitReached = reasons.length > 0 ? [...new Set(reasons)].join("; ") : undefined;
	return {
		windows,
		...(usage.planType ? { plan: providerText(usage.planType, 24) } : {}),
		...(balance ? { balance } : {}),
		...(limitReached ? { limitReached } : {}),
		...(usage.resetCreditsAvailable !== undefined ? { resetCredits: usage.resetCreditsAvailable } : {}),
	};
}

const ANTHROPIC_WINDOW_LABELS: Readonly<Record<string, string>> = {
	five_hour: "5h",
	seven_day: "7d",
	seven_day_opus: "7d opus",
	seven_day_sonnet: "7d sonnet",
	seven_day_oauth_apps: "7d oauth apps",
};

export function anthropicUsageSnapshot(
	usage: AnthropicOAuthUsage,
): Omit<AccountUsageSnapshot, "observedAt" | "source"> {
	const locked = usage.windows.find((window) => window.lockedReason);
	const extra = usage.extraUsage;
	const balance = !extra
		? undefined
		: !extra.enabled
			? "extra usage disabled"
			: extra.usedCredits !== undefined && extra.monthlyLimit !== undefined
				? `extra usage ${extra.usedCredits.toFixed(2)} / ${extra.monthlyLimit.toFixed(2)} ${extra.currency ?? "USD"}`
				: "extra usage enabled";
	return {
		...(balance ? { balance } : {}),
		windows: usage.windows.map((window) => ({
			label: ANTHROPIC_WINDOW_LABELS[window.name] ?? window.name,
			usedPercent: window.usedPercent,
			...(window.resetsAt !== undefined ? { resetsAt: window.resetsAt } : {}),
		})),
		...(locked?.lockedReason ? { limitReached: providerText(locked.lockedReason) } : {}),
	};
}

/** Normalizes provider duration tokens in both display names and machine-readable bucket IDs. */
export function quotaWindowSlot(text: string): "5h" | "7d" | undefined {
	if (/(?:^|[^a-z0-9])(?:5h|5[-_ ]?hours?|five_hour)(?=$|[^a-z0-9])/i.test(text)) return "5h";
	if (/(?:^|[^a-z0-9])(?:weekly|7d|7[-_ ]?days?|seven_day)(?=$|[^a-z0-9])/i.test(text)) return "7d";
	return undefined;
}

type AntigravityBucket = AntigravityAccountUsage["groups"][number]["buckets"][number];

function antigravityBucketWindow(bucket: AntigravityBucket): string | undefined {
	const explicit = bucket.window?.trim();
	if (explicit) return explicit;
	const slot = quotaWindowSlot(bucket.name) ?? quotaWindowSlot(bucket.id);
	return slot === "7d" ? "weekly" : slot;
}

export function antigravityUsageSnapshot(
	usage: AntigravityAccountUsage,
): Omit<AccountUsageSnapshot, "observedAt" | "source"> {
	const windows: UsageWindow[] = [];
	const details: string[] = [];
	const limits: string[] = [];

	interface FractionBucketEntry {
		groupName: string;
		bucket: AntigravityBucket;
		duration?: string;
		usedPercent: number;
		cleanLabel: string;
	}

	const fractionGroups = new Map<string, FractionBucketEntry[]>();

	for (const group of usage.groups) {
		const name = providerText(group.name, 80);
		for (const bucket of group.buckets) {
			const duration = antigravityBucketWindow(bucket);
			const cleanLabel = `${name} ${providerText(bucket.window?.trim() || bucket.name, 40)}`;
			if (bucket.disabled) limits.push(`${cleanLabel} disabled`);
			if (bucket.description && bucket.remaining.kind !== "fraction")
				details.push(`${cleanLabel}: ${providerText(bucket.description, 300)}`);
			switch (bucket.remaining.kind) {
				case "fraction": {
					const usedPercent = (1 - bucket.remaining.fraction) * 100;
					const key = JSON.stringify([
						duration !== undefined,
						duration ?? bucket.name,
						usedPercent,
						bucket.resetsAt,
					]);
					let list = fractionGroups.get(key);
					if (!list) {
						list = [];
						fractionGroups.set(key, list);
					}
					list.push({ groupName: name, bucket, duration, usedPercent, cleanLabel });
					if (bucket.remaining.fraction === 0 && !bucket.disabled) limits.push(`${cleanLabel} exhausted`);
					break;
				}
				case "amount":
					details.push(
						`${cleanLabel}: ${bucket.remaining.amount.toLocaleString("en-US")} remaining${
							bucket.resetsAt !== undefined
								? `; resets ${new Date(bucket.resetsAt).toTimeString().slice(0, 5)}`
								: ""
						}`,
					);
					if (bucket.remaining.amount === 0 && !bucket.disabled) limits.push(`${cleanLabel} exhausted`);
					break;
				case "unreported":
					details.push(
						`${cleanLabel}: remaining quota unreported${
							bucket.resetsAt !== undefined
								? `; resets ${new Date(bucket.resetsAt).toTimeString().slice(0, 5)}`
								: ""
						}`,
					);
					break;
				default: {
					const exhaustive: never = bucket.remaining;
					throw new Error(`Unknown Antigravity quota: ${exhaustive}`);
				}
			}
		}
	}

	for (const entries of fractionGroups.values()) {
		if (entries.length === 1) {
			const { bucket, duration, usedPercent, cleanLabel } = entries[0];
			windows.push({
				label: cleanLabel,
				...(duration ? { id: duration } : {}),
				usedPercent,
				...(bucket.resetsAt !== undefined ? { resetsAt: bucket.resetsAt } : {}),
				...(bucket.description ? { detail: providerText(bucket.description, 300) } : {}),
			});
		} else {
			const first = entries[0];
			const count = entries.length;
			const groupNames = [...new Set(entries.map((e) => e.groupName))];
			const modelFamilies = [
				...new Set(
					entries.flatMap((e) => {
						const bucketName = providerText(e.bucket.name, 40);
						return e.groupName === "Quota" && bucketName
							? [bucketName]
							: [bucketName, e.groupName].filter(Boolean);
					}),
				),
			];
			const suffix = first.duration ? providerText(first.duration, 20) : "";
			const label = suffix
				? `${providerText(groupNames.join(" / "), 31 - suffix.length)} ${suffix}`
				: providerText(`${first.cleanLabel} (+${count - 1})`, 32);
			windows.push({
				label,
				modelFamilies,
				...(suffix ? { id: suffix } : {}),
				usedPercent: first.usedPercent,
				...(first.bucket.resetsAt !== undefined ? { resetsAt: first.bucket.resetsAt } : {}),
				detail: `${count} model buckets grouped`,
			});
		}
	}

	const balance = usage.credits
		.map(
			(credit) =>
				`${providerText(credit.type)}: ${credit.amount.toLocaleString("en-US")} available (minimum ${credit.minimum} to use)`,
		)
		.join("; ");
	const uniqueLimits = [...new Set(limits)];
	return {
		windows,
		...(usage.plan ? { plan: providerText(usage.plan, 80) } : {}),
		...(balance ? { balance } : {}),
		...(uniqueLimits.length > 0 ? { limitReached: uniqueLimits.join("; ") } : {}),
		...(details.length > 0 ? { details } : {}),
	};
}

function usd(value: number): string {
	return `$${value.toFixed(2)}`;
}

export function xaiUsageSnapshot(usage: XaiAccountUsage): Omit<AccountUsageSnapshot, "observedAt" | "source"> {
	const label =
		usage.periodType === "WEEKLY" || usage.periodType === "USAGE_PERIOD_TYPE_WEEKLY"
			? "weekly"
			: usage.periodType === "MONTHLY" || usage.periodType === "USAGE_PERIOD_TYPE_MONTHLY"
				? "monthly"
				: "usage";
	const resetsAt = usage.resetsAt ?? usage.billingPeriodEnd;
	const details: string[] = [];
	if (usage.subscriptionTier) details.push(`tier ${usage.subscriptionTier}`);
	if (usage.onDemandEnabled !== undefined) details.push(`on-demand ${usage.onDemandEnabled ? "enabled" : "disabled"}`);
	if (usage.onDemandUsedCents !== undefined) details.push(`on-demand ${usd(usage.onDemandUsedCents / 100)} used`);
	if (usage.onDemandCapCents !== undefined) details.push(`on-demand cap ${usd(usage.onDemandCapCents / 100)}`);
	if (usage.monthlyLimitCents !== undefined)
		details.push(`monthly credit limit ${usd(usage.monthlyLimitCents / 100)}`);
	return {
		windows:
			usage.usedPercent === undefined
				? []
				: [
						{
							label,
							usedPercent: usage.usedPercent,
							...(resetsAt !== undefined ? { resetsAt } : {}),
						},
					],
		...(usage.prepaidBalanceCents !== undefined
			? { balance: `${usd(usage.prepaidBalanceCents / 100)} prepaid credit` }
			: {}),
		...(details.length > 0 ? { details } : {}),
	};
}

export function openRouterUsageSnapshot(
	usage: OpenRouterAccountUsage,
): Omit<AccountUsageSnapshot, "observedAt" | "source"> {
	const key = usage.key ?? {};
	const windows: UsageWindow[] = [];
	if (
		key.limit !== undefined &&
		key.limit > 0 &&
		key.limitRemaining !== undefined &&
		key.limitRemaining <= key.limit
	) {
		windows.push({
			label: "key limit",
			usedPercent: ((key.limit - key.limitRemaining) / key.limit) * 100,
			detail: `${usd(key.limitRemaining)} of ${usd(key.limit)} left${key.limitReset ? ` · resets ${key.limitReset}` : ""}`,
		});
	}
	const spend = [
		key.usage !== undefined ? `${usd(key.usage)} total` : undefined,
		key.usageDaily !== undefined ? `${usd(key.usageDaily)} today` : undefined,
		key.usageWeekly !== undefined ? `${usd(key.usageWeekly)} this week` : undefined,
		key.usageMonthly !== undefined ? `${usd(key.usageMonthly)} this month` : undefined,
	].filter(Boolean);
	return {
		windows,
		balance: `${usd(Math.max(0, usage.totalCredits - usage.totalUsage))} credit left of ${usd(usage.totalCredits)}`,
		...(usage.keyUnavailable
			? { details: ["key limit and spend unavailable (key request failed)"] }
			: spend.length > 0
				? { details: [`key spend ${spend.join(" · ")}`] }
				: {}),
	};
}

const COMMAND_CODE_ORG_INTERVALS: Readonly<Record<string, string>> = {
	daily: "/day",
	weekly: "/week",
	monthly: "/mo",
	total: "",
};

function clampPercent(value: number): number {
	return Math.max(0, Math.min(100, value));
}

export function commandCodeUsageSnapshot(
	usage: CommandCodeAccountUsage,
): Omit<AccountUsageSnapshot, "observedAt" | "source"> {
	const windows: UsageWindow[] = [];
	const windowLimits = usage.billingCredits?.windowLimits;
	if (windowLimits && windowLimits.limited !== false) {
		const fiveHour = windowLimits.fiveHour;
		if (fiveHour && fiveHour.cap > 0) {
			windows.push({
				id: "5h",
				label: "5h window",
				usedPercent: fiveHour.used >= fiveHour.cap ? 100 : clampPercent((fiveHour.used / fiveHour.cap) * 100),
				...(fiveHour.resetAt !== undefined ? { resetsAt: fiveHour.resetAt } : {}),
			});
		}
		const weekly = windowLimits.weekly;
		if (weekly && weekly.cap > 0) {
			windows.push({
				id: "weekly",
				label: "Weekly window",
				usedPercent: weekly.used >= weekly.cap ? 100 : clampPercent((weekly.used / weekly.cap) * 100),
				...(weekly.resetAt !== undefined ? { resetsAt: weekly.resetAt } : {}),
			});
		}
	}

	const credits = usage.billingCredits?.credits;
	const monthlyRemaining = credits?.monthlyCredits;
	const subscriptionStatus = usage.subscription?.status?.toLowerCase();
	const activeSubscription = subscriptionStatus === "active" || subscriptionStatus === "trialing";
	const hasBillingPlan = activeSubscription || (usage.subscription === undefined && Boolean(credits?.planId));
	const planCap = usage.planMonthlyCredits;
	const summary = usage.usageSummary;
	const billingPeriodSpent =
		summary?.totalCost !== undefined &&
		(summary.periodBasis === "billing-period" ||
			summary.periodBasis === undefined ||
			Boolean(usage.subscription?.currentPeriodStart))
			? summary.totalCost
			: undefined;
	const monthlyResetsAt = usage.subscription?.currentPeriodEnd;

	if (
		planCap !== undefined &&
		planCap > 0 &&
		(hasBillingPlan || (monthlyRemaining !== undefined && monthlyRemaining > 0))
	) {
		if (monthlyRemaining !== undefined) {
			const cap = Math.max(planCap, monthlyRemaining);
			const used = Math.max(0, cap - monthlyRemaining);
			windows.push({
				id: "monthly",
				label: "Monthly included",
				usedPercent: monthlyRemaining <= 0 ? 100 : clampPercent((used / cap) * 100),
				...(monthlyResetsAt !== undefined ? { resetsAt: monthlyResetsAt } : {}),
				detail: `${usd(monthlyRemaining)} of ${usd(cap)} left`,
			});
		} else if (billingPeriodSpent !== undefined) {
			windows.push({
				id: "monthly",
				label: "Monthly included",
				usedPercent: billingPeriodSpent >= planCap ? 100 : clampPercent((billingPeriodSpent / planCap) * 100),
				...(monthlyResetsAt !== undefined ? { resetsAt: monthlyResetsAt } : {}),
				detail: `${usd(billingPeriodSpent)} of ${usd(planCap)} used`,
			});
		}
	} else if (monthlyRemaining !== undefined && (monthlyRemaining > 0 || hasBillingPlan)) {
		if (monthlyRemaining <= 0) {
			windows.push({
				id: "monthly",
				label: "Monthly included",
				usedPercent: 100,
				...(monthlyResetsAt !== undefined ? { resetsAt: monthlyResetsAt } : {}),
				detail: "$0.00 left",
			});
		} else {
			const spent = billingPeriodSpent ?? 0;
			const cap = monthlyRemaining + spent;
			windows.push({
				id: "monthly",
				label: "Monthly included",
				usedPercent: clampPercent((spent / cap) * 100),
				...(monthlyResetsAt !== undefined ? { resetsAt: monthlyResetsAt } : {}),
				detail:
					billingPeriodSpent !== undefined
						? `${usd(monthlyRemaining)} of ${usd(cap)} left`
						: `${usd(monthlyRemaining)} left`,
			});
		}
	}

	for (const [index, orgLimit] of usage.whoami.orgLimits.entries()) {
		if (orgLimit.limit <= 0 && orgLimit.exceeded !== true) continue;
		const isModelScope = orgLimit.scope === "model";
		const target = isModelScope ? providerText(orgLimit.modelLabel || orgLimit.model || "Model", 20) : undefined;
		const parsedReset = orgLimit.resetAt ? Date.parse(orgLimit.resetAt) : Number.NaN;
		const resetsAt = Number.isFinite(parsedReset) && parsedReset > 0 ? parsedReset : undefined;
		const intervalSuffix =
			(orgLimit.resetInterval ? COMMAND_CODE_ORG_INTERVALS[orgLimit.resetInterval] : undefined) ?? "";
		windows.push({
			id: isModelScope
				? `org:model:${orgLimit.model || orgLimit.modelLabel || index}`
				: `org:${orgLimit.resetInterval || "total"}:${index}`,
			label: target ? `Org cap (${target})` : "Org spend cap",
			usedPercent:
				orgLimit.exceeded || orgLimit.limit <= 0 || orgLimit.spent >= orgLimit.limit
					? 100
					: clampPercent((orgLimit.spent / orgLimit.limit) * 100),
			...(resetsAt !== undefined ? { resetsAt } : {}),
			detail:
				orgLimit.limit > 0
					? `${usd(orgLimit.spent)} of ${usd(orgLimit.limit)}${intervalSuffix}`
					: `${usd(orgLimit.spent)} spent${intervalSuffix} · limit reached`,
		});
	}

	const hasExtraCredits = credits?.purchasedCredits !== undefined || credits?.freeCredits !== undefined;
	const extraCreditsUsd = (credits?.purchasedCredits ?? 0) + (credits?.freeCredits ?? 0);
	const balance = hasExtraCredits ? `extra credits ${usd(extraCreditsUsd)} USD` : undefined;

	const details: string[] = [];
	if (summary) {
		const prefix = summary.periodBasis === "billing-period" ? "billing period" : "usage summary";
		if (summary.totalCost !== undefined && summary.totalCount !== undefined) {
			details.push(
				`${prefix} ${usd(summary.totalCost)} · ${summary.totalCount.toLocaleString("en-US")} ${summary.totalCount === 1 ? "request" : "requests"}`,
			);
		} else if (summary.totalCost !== undefined) {
			details.push(`${prefix} ${usd(summary.totalCost)}`);
		} else if (summary.totalCount !== undefined) {
			details.push(
				`${summary.totalCount.toLocaleString("en-US")} ${summary.totalCount === 1 ? "request" : "requests"}${summary.periodBasis === "billing-period" ? " this billing period" : ""}`,
			);
		}
	}
	const orgLabel = usage.whoami.org?.name || usage.whoami.org?.login;
	if (orgLabel) details.push(`org ${providerText(orgLabel, 40)}`);
	if (usage.subscription?.status && usage.subscription.status.toLowerCase() !== "active") {
		details.push(`subscription ${providerText(usage.subscription.status, 24)}`);
	}

	return {
		windows,
		...(usage.plan ? { plan: providerText(usage.plan, 32) } : {}),
		...(balance ? { balance } : {}),
		...(details.length > 0 ? { details } : {}),
	};
}

export interface UsageOverviewInput {
	now: number;
	cost: Pick<
		SessionCostSummary,
		| "currentCost"
		| "subagentCost"
		| "subagentReports"
		| "historySummaryCost"
		| "historySummaryReports"
		| "todayCost"
		| "todayPending"
		| "todaySubagentCost"
		| "todayHistorySummaryCost"
	> &
		Partial<
			Pick<
				SessionCostSummary,
				| "ownCost"
				| "todayOwnCost"
				| "costEstimate"
				| "todayCostEstimate"
				| "reportedCost"
				| "todayReportedCost"
				| "accountingStatus"
				| "unresolvedUsageRequests"
				| "usageAccountingIncomplete"
				| "modelUnknownTokens"
				| "modelUnknownOperations"
				| "apiEquivalentPartial"
				| "todayModelUnknownTokens"
				| "todayModelUnknownOperations"
				| "todayApiEquivalentPartial"
			>
		>;
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
	context?: { tokens: number | null; contextWindow: number; percent: number | null; cachedTokens?: number | null };
	subscription: boolean;
	taskMetrics?: SessionTaskAndModelSummary;
	load: ProviderLoadView;
	accounts: AuthenticatedAccount[];
	fetchState(account: AuthenticatedAccount): AccountUsageFetchState;
	canRedeemReset(account: AuthenticatedAccount): boolean;
	activeProvider?: string;
}

export function buildUsageOverview(input: UsageOverviewInput): UsageOverview {
	const background = backgroundCostBreakdown(input.cost);
	const current = new Set(input.accounts.map((account) => account.accountKey));
	const otherInflight = input.load.inflight.filter((entry) => !current.has(entryKey(entry))).length;
	const otherLimits = input.load.limits.filter((limit) => !current.has(limit.provider)).length;
	const rootCostUsd =
		input.cost.ownCost ?? Math.max(0, input.cost.currentCost - background.agentCost - background.icmCost);
	const todayRootCostUsd = input.cost.todayOwnCost ?? Math.max(0, input.cost.todayCost - input.cost.todaySubagentCost);
	return {
		at: input.now,
		session: {
			unresolvedUsageRequests: input.cost.unresolvedUsageRequests,
			usageAccountingIncomplete: input.cost.usageAccountingIncomplete,
			modelUnknownTokens: input.cost.modelUnknownTokens,
			modelUnknownOperations: input.cost.modelUnknownOperations,
			apiEquivalentPartial: input.cost.apiEquivalentPartial,
			costUsd: input.cost.currentCost,
			reportedCostUsd: input.cost.reportedCost ?? input.cost.currentCost,
			...(input.cost.costEstimate ? { costEstimate: input.cost.costEstimate } : {}),
			rootCostUsd,
			subagentCostUsd: background.agentCost,
			icmCostUsd: background.icmCost,
			subscription: input.subscription,
			tokens: input.tokens,
			context: input.context
				? {
						tokens: input.context.tokens,
						window: input.context.contextWindow,
						percent: input.context.percent,
						...(input.context.cachedTokens !== undefined ? { cachedTokens: input.context.cachedTokens } : {}),
					}
				: null,
		},
		today: {
			modelUnknownTokens: input.cost.todayModelUnknownTokens,
			modelUnknownOperations: input.cost.todayModelUnknownOperations,
			apiEquivalentPartial: input.cost.todayApiEquivalentPartial,
			costUsd: input.cost.todayCost,
			reportedCostUsd: input.cost.todayReportedCost ?? input.cost.todayCost,
			...(input.cost.todayCostEstimate ? { costEstimate: input.cost.todayCostEstimate } : {}),
			rootCostUsd: todayRootCostUsd,
			...(input.cost.todayPending ? { pending: true } : {}),
			subagentCostUsd: Math.max(0, input.cost.todaySubagentCost - input.cost.todayHistorySummaryCost),
			icmCostUsd: input.cost.todayHistorySummaryCost,
		},
		...(input.taskMetrics ? { taskMetrics: input.taskMetrics } : {}),
		machine: {
			inflight: input.load.inflight.length,
			otherAccountsInflight: otherInflight,
			otherAccountLimits: otherLimits,
			emergencyStop: {
				engaged: input.load.emergencyStop.engaged,
				...(input.load.emergencyStop.reason ? { reason: input.load.emergencyStop.reason } : {}),
			},
		},
		accounts: input.accounts.map((account) => {
			const inflight = { foreground: 0, worker: 0, background: 0 };
			for (const entry of input.load.inflight) if (entryKey(entry) === account.accountKey) inflight[entry.lane] += 1;
			const limit = input.load.limits.find((record) => record.provider === account.accountKey);
			const usage = input.load.usage.find((record) => record.provider === account.accountKey);
			const passive = usage ? passiveSnapshot(usage) : undefined;
			return {
				...account,
				active: input.activeProvider !== undefined && account.provider === input.activeProvider,
				inflight,
				...(limit
					? {
							limit: {
								until: limit.limitedUntil,
								reason: limit.reason,
								...(limit.detail ? { detail: limit.detail } : {}),
							},
						}
					: {}),
				...(passive ? { passive } : {}),
				fetch: input.fetchState(account),
				canRedeemReset: input.canRedeemReset(account),
			};
		}),
	};
}
