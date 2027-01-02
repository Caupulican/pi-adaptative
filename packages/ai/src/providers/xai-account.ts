import { createOAuthRequestSignal } from "../utils/oauth/request-signal.ts";
import { isRecord } from "../utils/value-guards.ts";
import { AccountRequestError, isAccountHeaderValue, requestBoundedAccountJson } from "./account-request.ts";
import { XAI_CLI_PROXY_BASE_URL, xaiCliHeaders } from "./xai-cli-identity.ts";

export class XaiAccountError extends AccountRequestError {
	override name = "XaiAccountError";
}

export interface XaiBillingPeriodUsage {
	billingCycle?: { year?: number; month?: number };
	includedUsedCents?: number;
	onDemandUsedCents?: number;
	totalUsedCents?: number;
}

export interface XaiAccountUsage {
	usedPercent?: number;
	periodType?: string;
	resetsAt?: number;
	monthlyLimitCents?: number;
	onDemandCapCents?: number;
	onDemandUsedCents?: number;
	prepaidBalanceCents?: number;
	onDemandEnabled?: boolean;
	isUnifiedBillingUser?: boolean;
	billingPeriodStart?: number;
	billingPeriodEnd?: number;
	subscriptionTier?: string;
	history?: XaiBillingPeriodUsage[];
}

export interface XaiAccountRequestOptions {
	accessToken: string;
	userId?: string;
	signal?: AbortSignal;
	fetch?: typeof fetch;
}

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_BILLING_HISTORY_ENTRIES = 24;
const invalidField = (field: string) => new XaiAccountError(`xAI billing response has an invalid ${field}`);

function optionalString(value: unknown, field: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string" || value.length > 256) throw invalidField(field);
	return value;
}

function optionalCents(value: unknown, field: string): number | undefined {
	if (value === undefined || value === null) return undefined;
	if (!isRecord(value) || typeof value.val !== "number" || !Number.isSafeInteger(value.val)) throw invalidField(field);
	return value.val;
}

function optionalIsoTimestamp(value: unknown, field: string): number | undefined {
	const raw = optionalString(value, field);
	if (raw === undefined) return undefined;
	const parsed = ISO_TIMESTAMP_RE.test(raw) ? Date.parse(raw) : Number.NaN;
	if (!Number.isFinite(parsed)) throw invalidField(field);
	return parsed;
}

function optionalInt(value: unknown, field: string): number | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number" || !Number.isSafeInteger(value)) throw invalidField(field);
	return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "boolean") throw invalidField(field);
	return value;
}

function parseBillingHistory(value: unknown): XaiBillingPeriodUsage[] | undefined {
	if (value === undefined || value === null) return undefined;
	if (!Array.isArray(value) || value.length > MAX_BILLING_HISTORY_ENTRIES) throw invalidField("history");
	return value.map((entry, index) => {
		const prefix = `history[${index}]`;
		if (!isRecord(entry)) throw invalidField(prefix);
		const item: XaiBillingPeriodUsage = {};
		if (entry.billingCycle !== undefined && entry.billingCycle !== null) {
			if (!isRecord(entry.billingCycle)) throw invalidField(`${prefix}.billingCycle`);
			const year = optionalInt(entry.billingCycle.year, `${prefix}.billingCycle.year`);
			const month = optionalInt(entry.billingCycle.month, `${prefix}.billingCycle.month`);
			item.billingCycle = { ...(year !== undefined ? { year } : {}), ...(month !== undefined ? { month } : {}) };
		}
		for (const [field, target] of [
			["includedUsed", "includedUsedCents"],
			["onDemandUsed", "onDemandUsedCents"],
			["totalUsed", "totalUsedCents"],
		] as const) {
			const cents = optionalCents(entry[field], `${prefix}.${field}`);
			if (cents !== undefined) item[target] = cents;
		}
		return item;
	});
}

export async function requestXaiAccount(
	path: "/billing?format=credits" | "/models",
	options: XaiAccountRequestOptions,
): Promise<unknown> {
	options.signal?.throwIfAborted();
	for (const [field, value] of [
		["access token", options.accessToken],
		["user id", options.userId],
	] as const) {
		if ((field === "access token" || value !== undefined) && !isAccountHeaderValue(value)) {
			throw new XaiAccountError(`xAI ${field} is not a valid header value`);
		}
	}
	const signal = createOAuthRequestSignal(options.signal);
	const json = await requestBoundedAccountJson({
		url: `${XAI_CLI_PROXY_BASE_URL}${path}`,
		headers: new Headers({
			...xaiCliHeaders(options.userId),
			Accept: "application/json",
			Authorization: `Bearer ${options.accessToken}`,
		}),
		init: { method: "GET" },
		signal,
		fetch: options.fetch,
		label: "xAI account",
		errorType: XaiAccountError,
	});
	signal.throwIfAborted();
	return json;
}

export async function getXaiAccountUsage(options: XaiAccountRequestOptions): Promise<XaiAccountUsage> {
	const json = await requestXaiAccount("/billing?format=credits", options);
	if (!isRecord(json) || !isRecord(json.config)) throw new XaiAccountError("xAI billing response has no config");
	const config = json.config;
	const usage: XaiAccountUsage = {};
	if (config.creditUsagePercent !== undefined && config.creditUsagePercent !== null) {
		if (
			typeof config.creditUsagePercent !== "number" ||
			!Number.isFinite(config.creditUsagePercent) ||
			config.creditUsagePercent < 0
		) {
			throw invalidField("creditUsagePercent");
		}
		usage.usedPercent = config.creditUsagePercent;
	}
	if (config.currentPeriod !== undefined && config.currentPeriod !== null) {
		if (!isRecord(config.currentPeriod)) throw invalidField("currentPeriod");
		const type = optionalString(config.currentPeriod.type, "currentPeriod.type");
		const end = optionalIsoTimestamp(config.currentPeriod.end, "currentPeriod.end");
		if (type) usage.periodType = type;
		if (end !== undefined) usage.resetsAt = end;
	}
	for (const [field, target] of [
		["monthlyLimit", "monthlyLimitCents"],
		["onDemandCap", "onDemandCapCents"],
		["onDemandUsed", "onDemandUsedCents"],
		["prepaidBalance", "prepaidBalanceCents"],
	] as const) {
		const cents = optionalCents(config[field], field);
		if (cents !== undefined) usage[target] = cents;
	}
	const isUnifiedBillingUser = optionalBoolean(config.isUnifiedBillingUser, "isUnifiedBillingUser");
	const billingPeriodStart = optionalIsoTimestamp(config.billingPeriodStart, "billingPeriodStart");
	const billingPeriodEnd = optionalIsoTimestamp(config.billingPeriodEnd, "billingPeriodEnd");
	const history = parseBillingHistory(config.history);
	const onDemandEnabled = optionalBoolean(json.on_demand_enabled, "on_demand_enabled");
	const subscriptionTier = optionalString(json.subscription_tier, "subscription_tier");
	Object.assign(usage, {
		...(isUnifiedBillingUser !== undefined ? { isUnifiedBillingUser } : {}),
		...(billingPeriodStart !== undefined ? { billingPeriodStart } : {}),
		...(billingPeriodEnd !== undefined ? { billingPeriodEnd } : {}),
		...(history !== undefined ? { history } : {}),
		...(onDemandEnabled !== undefined ? { onDemandEnabled } : {}),
		...(subscriptionTier !== undefined ? { subscriptionTier } : {}),
	});
	if (
		usage.usedPercent === undefined &&
		usage.monthlyLimitCents === undefined &&
		usage.onDemandCapCents === undefined &&
		usage.onDemandUsedCents === undefined &&
		usage.prepaidBalanceCents === undefined
	) {
		throw new XaiAccountError("xAI billing response has no reported usage or credit amounts");
	}
	return usage;
}
