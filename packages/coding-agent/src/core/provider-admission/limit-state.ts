import { readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { type AssistantMessage, getProviderRetryDirective } from "@caupulican/pi-ai";
import { harnessLog } from "../../kernel/harness-log.ts";
import { isProcessAlive } from "../../kernel/process-liveness.ts";
import {
	type ProviderAdmissionRefusal,
	ProviderAdmissionRefusedError,
} from "../../kernel/provider-admission-refusal.ts";
import { classifyFailure } from "../../kernel/reliability/index.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";
import { KeyedSignal } from "../util/keyed-signal.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import { describeProviderAccountKey, splitProviderAccountKey } from "./account-key.ts";
import { retainDirectoryWatch } from "./admission-watch.ts";
import { providerAdmissionDir } from "./ledger.ts";
import {
	providerRecordPath,
	providerRecordPaths,
	pruneOrphanedAtomicTempsSync,
	readProviderAdmissionRecord,
} from "./record-storage.ts";

/** Machine-wide "this provider is limited until T" state, shared by every pi process on the agent directory. The first process to receive a 429, an overload, or an exhausted subscription window records the reset time; every other process consults it BEFORE sending, so a limit observed once is not rediscovered by every worker and every retry ladder on the box. Why: a provider request that is going to be refused still counts against the account's request budget, and each retry ladder retries it several times. Measured 2026-09-11 on the owner's box, eight requests to one account were in flight at once with no process aware of the others. A record always carries a reset the provider stated or a retry policy chose; nothing here invents a cooldown. A successful response clears a rate-limit or overload record (the provider is serving again); a usage-window record is refreshed by the provider's own window snapshots. */

export type ProviderLimitReason = "rate_limit" | "overloaded" | "usage_window";

export interface ProviderLimitRecord {
	/** The provider account key this limit applies to (`<provider>` or `<provider>#<identity>`). */
	provider: string;
	limitedUntil: number;
	reason: ProviderLimitReason;
	recordedAt: number;
	pid: number;
	sessionId?: string;
	detail?: string;
}

/** One provider's most recent subscription window snapshots, as the provider reported them. */
export interface ProviderUsageRecord {
	provider: string;
	at: number;
	pid: number;
	rateLimits: unknown[];
	/** The account's credits as the provider reported them beside the windows, when it does. */
	credits?: ProviderCredits;
}

export interface ProviderCredits {
	hasCredits: boolean;
	unlimited: boolean;
	balance?: string;
}

function readCredits(value: unknown): ProviderCredits | undefined {
	if (!isPlainRecord(value) || typeof value.hasCredits !== "boolean" || typeof value.unlimited !== "boolean")
		return undefined;
	return {
		hasCredits: value.hasCredits,
		unlimited: value.unlimited,
		...(typeof value.balance === "string" && value.balance ? { balance: value.balance } : {}),
	};
}

export interface ProviderLimitStoreOptions {
	/** The clock a limit is recorded and judged expired on: the `provider-admission` port's, beside the gate that waits on it. */
	now?: () => number;
	pid?: number;
	sessionId?: string;
}

/** A subscription window counts as exhausted only when fully used. */
export const USAGE_WINDOW_EXHAUSTED_PERCENT = 100;
const MAX_DETAIL_LENGTH = 500;
const MAX_USAGE_CACHE_ENTRIES = 64;
const MAX_USAGE_CACHE_ENTRY_BYTES = 64 * 1024;

interface CachedUsageRecord {
	readonly raw: Buffer;
	readonly record: ProviderUsageRecord;
}

function isLimitRecord(value: unknown): value is ProviderLimitRecord {
	return (
		isPlainRecord(value) &&
		typeof value.provider === "string" &&
		typeof value.limitedUntil === "number" &&
		Number.isFinite(value.limitedUntil) &&
		(value.reason === "rate_limit" || value.reason === "overloaded" || value.reason === "usage_window") &&
		typeof value.recordedAt === "number" &&
		Number.isSafeInteger(value.pid)
	);
}

function isUsageRecord(value: unknown): value is ProviderUsageRecord {
	return (
		isPlainRecord(value) &&
		typeof value.provider === "string" &&
		typeof value.at === "number" &&
		Number.isSafeInteger(value.pid) &&
		Array.isArray(value.rateLimits)
	);
}

function parseUsageRecord(raw: Buffer): ProviderUsageRecord | undefined {
	try {
		const parsed: unknown = JSON.parse(raw.toString("utf8"));
		return isUsageRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function removeCorruptUsageFile(path: string): void {
	try {
		rmSync(path, { force: true });
	} catch {
		// Best-effort cleanup of a corrupt usage record.
	}
}

export { splitProviderAccountKey };

/** Thrown instead of sending when a provider is limited for longer than the lane may wait. The message is shaped for the reliability classifier: it names the rate limit and carries the remaining delay as "retry after N seconds", so the owner's retry controller and a worker's retry ladder both sleep until the recorded reset with no request sent. `retryAt` carries the same reset for callers that wait on their own timer. */
export class ProviderLimitedError extends ProviderAdmissionRefusedError {
	readonly failureCode = "rate_limit" as const;
	readonly retryAfterMs: number;
	readonly record: ProviderLimitRecord;

	constructor(record: ProviderLimitRecord, nowMs: number, refusal: ProviderAdmissionRefusal) {
		const retryAfterMs = Math.max(0, record.limitedUntil - nowMs);
		const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
		super(
			`Provider ${describeProviderAccountKey(record.provider)} is rate-limited machine-wide until ${new Date(record.limitedUntil).toISOString()} ` +
				`(${record.reason.replace("_", " ")} recorded by pid ${record.pid}` +
				`${record.detail ? `: ${record.detail}` : ""}); retry after ${seconds} seconds.`,
			refusal,
		);
		this.name = "ProviderLimitedError";
		this.retryAfterMs = retryAfterMs;
		this.record = record;
	}
}

/** A limit recorded or cleared, keyed by the limit file: by any store of this process, or seen by the directory watch. */
const changedRecords = new KeyedSignal();

/** Read the subscribed record only. Identical rewrites retain the same digest. */
function recordDigest(path: string, name: string): ReadonlyMap<string, string> {
	try {
		return new Map([[name, sha256Hex(readFileSync(path))]]);
	} catch {
		return new Map();
	}
}

export class ProviderLimitStore {
	private readonly limitsDir: string;
	private readonly usageDir: string;
	private readonly now: () => number;
	private readonly pid: number;
	private readonly sessionId: string | undefined;
	private readonly usageCache = new Map<string, CachedUsageRecord>();

	constructor(agentDir: string, options: ProviderLimitStoreOptions = {}) {
		this.limitsDir = join(providerAdmissionDir(agentDir), "limits");
		this.usageDir = join(providerAdmissionDir(agentDir), "usage");
		this.now = options.now ?? Date.now;
		this.pid = options.pid ?? process.pid;
		this.sessionId = options.sessionId;
	}

	/** Record a limit. A later reset time replaces an earlier one; an earlier reset time never shortens a live record, because the longer window is the one the provider will enforce. */
	record(
		provider: string,
		input: { limitedUntil: number; reason: ProviderLimitReason; detail?: string },
	): ProviderLimitRecord {
		const path = providerRecordPath(this.limitsDir, provider);
		return withFileLockSync(path, () => {
			const nowMs = this.now();
			const existing = this.readPath(path, provider);
			if (existing && existing.limitedUntil >= input.limitedUntil) return existing;
			const record: ProviderLimitRecord = {
				provider,
				limitedUntil: input.limitedUntil,
				reason: input.reason,
				recordedAt: nowMs,
				pid: this.pid,
				...(this.sessionId ? { sessionId: this.sessionId } : {}),
				...(input.detail ? { detail: input.detail.slice(0, MAX_DETAIL_LENGTH) } : {}),
			};
			writeFileAtomicSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600, flush: true });
			harnessLog.info("provider", "a provider limit was recorded", () => ({
				provider: describeProviderAccountKey(provider),
				reason: input.reason,
				retryAfterMs: input.limitedUntil - nowMs,
			}));
			changedRecords.notify(path);
			return record;
		});
	}

	/** Calls `onChange` whenever the limit of `provider` is recorded or cleared: by any store of this process at once, and by another process through a watch of the limits directory held while anyone listens. */
	subscribe(provider: string, onChange: () => void): () => void {
		return this.subscribeRecord(this.limitsDir, providerRecordPath(this.limitsDir, provider), onChange);
	}

	subscribeUsage(provider: string, onChange: () => void): () => void {
		const path = providerRecordPath(this.usageDir, provider);
		return this.subscribeRecord(this.usageDir, path, () => {
			try {
				onChange();
			} catch (error) {
				harnessLog.warn("provider", "a usage observer failed", () => ({
					error: error instanceof Error ? error.name : "unknown",
				}));
			}
		});
	}

	private subscribeRecord(dir: string, path: string, onChange: () => void): () => void {
		const unsubscribe = changedRecords.subscribe(path, onChange);
		const fileName = basename(path);
		const release = retainDirectoryWatch(path, () => ({
			dir,
			relevant: (name) => name === fileName,
			read: () => recordDigest(path, fileName),
			changed: () => changedRecords.notify(path),
		}));
		return () => {
			unsubscribe();
			release();
		};
	}

	/** The live limit for `provider`, or undefined (an expired record is removed on read). A fully used subscription window does not hold while the account reports credits: the provider keeps serving from them, and its own refusal records the real limit. */
	read(provider: string): ProviderLimitRecord | undefined {
		const path = providerRecordPath(this.limitsDir, provider);
		return this.liveLimit(path, provider);
	}

	private liveLimit(path: string, provider?: string): ProviderLimitRecord | undefined {
		const record = withFileLockSync(path, () => this.readPath(path, provider));
		return record && this.coveredByCredits(record) ? undefined : record;
	}

	private coveredByCredits(record: ProviderLimitRecord): boolean {
		if (record.reason !== "usage_window") return false;
		const credits = this.readUsage(record.provider)?.credits;
		return credits !== undefined && (credits.unlimited || credits.hasCredits);
	}

	/** Caller holds the path lock through any subsequent decision/write; cleanup mutates the file. */
	private readPath(path: string, provider?: string): ProviderLimitRecord | undefined {
		const parsed = readProviderAdmissionRecord(path);
		if (parsed === undefined) return undefined;
		if (!isLimitRecord(parsed) || parsed.limitedUntil <= this.now()) {
			rmSync(path, { force: true });
			return undefined;
		}
		return provider === undefined || parsed.provider === provider ? parsed : undefined;
	}

	/** Forget a live limit whose reason is one of `reasons` (all reasons when omitted). */
	clear(
		provider: string,
		reasons?: readonly ProviderLimitReason[],
		recordedBefore = Number.POSITIVE_INFINITY,
	): boolean {
		const path = providerRecordPath(this.limitsDir, provider);
		return withFileLockSync(path, () => {
			const existing = this.readPath(path, provider);
			if (!existing) return false;
			if (existing.recordedAt >= recordedBefore) return false;
			if (reasons && !reasons.includes(existing.reason)) return false;
			rmSync(path, { force: true });
			changedRecords.notify(path);
			harnessLog.info("provider", "a provider limit was cleared", () => ({
				provider: describeProviderAccountKey(provider),
				reason: existing.reason,
			}));
			return true;
		});
	}

	list(): ProviderLimitRecord[] {
		pruneOrphanedAtomicTempsSync(this.limitsDir, isProcessAlive, this.pid);
		const records: ProviderLimitRecord[] = [];
		for (const path of providerRecordPaths(this.limitsDir)) {
			const record = this.liveLimit(path);
			if (record) records.push(record);
		}
		return records.sort((a, b) => a.provider.localeCompare(b.provider));
	}

	recordUsage(provider: string, rateLimits: unknown[], credits?: ProviderCredits): ProviderUsageRecord {
		const record: ProviderUsageRecord = {
			provider,
			at: this.now(),
			pid: this.pid,
			rateLimits,
			...(credits ? { credits } : {}),
		};
		const path = providerRecordPath(this.usageDir, provider);
		writeFileAtomicSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600, flush: true });
		changedRecords.notify(path);
		return record;
	}

	readUsage(provider: string): ProviderUsageRecord | undefined {
		const path = providerRecordPath(this.usageDir, provider);
		try {
			const raw = readFileSync(path);
			const cached = this.usageCache.get(path);
			const hit = cached && raw.equals(cached.raw);
			const record = hit ? cached.record : parseUsageRecord(raw);
			if (!hit) {
				this.usageCache.delete(path);
				if (!record) {
					removeCorruptUsageFile(path);
				} else if (raw.byteLength <= MAX_USAGE_CACHE_ENTRY_BYTES) {
					if (this.usageCache.size >= MAX_USAGE_CACHE_ENTRIES) {
						const oldest = this.usageCache.keys().next().value;
						if (oldest !== undefined) this.usageCache.delete(oldest);
					}
					this.usageCache.set(path, { raw, record });
				}
			}
			return record?.provider === provider ? structuredClone(record) : undefined;
		} catch {
			this.usageCache.delete(path);
			return undefined;
		}
	}

	listUsage(): ProviderUsageRecord[] {
		pruneOrphanedAtomicTempsSync(this.usageDir, isProcessAlive, this.pid);
		const records: ProviderUsageRecord[] = [];
		for (const path of providerRecordPaths(this.usageDir)) {
			try {
				const record = parseUsageRecord(readFileSync(path));
				if (record) records.push(record);
				else removeCorruptUsageFile(path);
			} catch {
				// A half-written usage file is not evidence.
			}
		}
		return records.sort((a, b) => a.provider.localeCompare(b.provider));
	}
}

/** A provider limit implied by a failed response. Only a rate limit or overload qualifies, and only when a reset is known: the provider stated one in the message, or the caller supplies the delay its own retry policy chose (`delayMs`). A bare 429 with neither publishes nothing: inventing a cooldown here once made the owner's turn sleep a minute after one overload the retry controller would have retried in two seconds. */
function extractHeaderDelayMs(headers: unknown, nowMs: number): number | undefined {
	if (!headers || typeof headers !== "object") return undefined;
	const readHeader = (target: string): string | undefined => {
		if ("get" in headers && typeof (headers as { get: (name: string) => string | null }).get === "function") {
			return (headers as { get: (name: string) => string | null }).get(target) ?? undefined;
		}
		const needle = target.toLowerCase();
		const match = Object.entries(headers as Record<string, unknown>).find(([k]) => k.toLowerCase() === needle);
		return typeof match?.[1] === "string" ? match[1] : undefined;
	};

	const ram = readHeader("retry-after-ms");
	if (ram !== undefined) {
		const millis = Number.parseFloat(ram);
		if (Number.isFinite(millis) && millis >= 0) return millis;
	}
	const ra = readHeader("retry-after");
	if (ra !== undefined) {
		const seconds = Number.parseFloat(ra);
		if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
		const parsed = Date.parse(ra);
		if (Number.isFinite(parsed) && parsed > nowMs) return parsed - nowMs;
	}
	const reset = readHeader("anthropic-ratelimit-unified-reset");
	if (reset !== undefined) {
		const resetSec = Number.parseFloat(reset);
		if (Number.isFinite(resetSec)) {
			const resetMs = resetSec * 1000 - nowMs;
			if (resetMs > 0) return Math.ceil(resetMs);
		}
	}
	return undefined;
}

export function providerLimitFromFailure(
	provider: string,
	errorOrMessage: unknown,
	nowMs: number,
	delayMs?: number,
): { limitedUntil: number; reason: ProviderLimitReason; detail: string } | undefined {
	let errorMessage = "";
	if (typeof errorOrMessage === "string") {
		errorMessage = errorOrMessage;
	} else if (errorOrMessage instanceof Error) {
		errorMessage = errorOrMessage.message;
	} else if (isPlainRecord(errorOrMessage) && typeof errorOrMessage.message === "string") {
		errorMessage = errorOrMessage.message;
	} else if (errorOrMessage != null) {
		errorMessage = String(errorOrMessage);
	}

	let providerDelayMs: number | undefined;
	if (typeof errorOrMessage === "object" && errorOrMessage !== null) {
		const directive = getProviderRetryDirective(errorOrMessage);
		if (
			directive?.retryAfterMs !== undefined &&
			Number.isFinite(directive.retryAfterMs) &&
			directive.retryAfterMs > 0
		) {
			providerDelayMs = directive.retryAfterMs;
		} else {
			const headers =
				(errorOrMessage as { headers?: unknown; response?: { headers?: unknown } }).headers ??
				(errorOrMessage as { response?: { headers?: unknown } }).response?.headers;
			if (headers) {
				const headerDelay = extractHeaderDelayMs(headers, nowMs);
				if (headerDelay !== undefined) {
					providerDelayMs = headerDelay;
				}
			}
		}
	}

	const classified = classifyFailure({ message: errorMessage, provider });
	let reason: ProviderLimitReason | undefined;
	if (classified.reason === "rate_limit" || classified.reason === "overloaded") {
		reason = classified.reason;
	} else if (classified.reason === "billing_or_quota") {
		reason = "usage_window";
	} else if (typeof errorOrMessage === "object" && errorOrMessage !== null) {
		const status = (errorOrMessage as { status?: unknown }).status;
		if (status === 429) reason = "rate_limit";
		else if (status === 529) reason = "overloaded";
	}
	if (!reason) return undefined;

	const statedDelayMs = providerDelayMs ?? classified.retryAfterMs;
	const waitMs = reason === "usage_window" ? statedDelayMs : (delayMs ?? statedDelayMs);
	if (waitMs === undefined || !Number.isFinite(waitMs) || waitMs <= 0) {
		harnessLog.debug("provider", "a rate limit without a known reset was not recorded", () => ({ provider, reason }));
		return undefined;
	}
	return {
		limitedUntil: nowMs + waitMs,
		reason,
		detail:
			errorMessage.replace(/\s+/g, " ").trim().slice(0, MAX_DETAIL_LENGTH) ||
			`${provider} ${reason.replace("_", " ")}`,
	};
}

interface UsageWindowLike {
	usedPercent?: unknown;
	resetsAt?: unknown;
	resetAfterSeconds?: unknown;
}

/** The latest reset time among fully used subscription windows in a provider's snapshots (the Codex `x-codex-*-used-percent` / `-reset-at` family: `resetsAt` is epoch seconds), or undefined when no window is exhausted or no window states when it resets. */
export function usageWindowLimit(
	rateLimits: readonly unknown[],
	nowMs: number,
): { limitedUntil: number; detail: string } | undefined {
	let latest: { limitedUntil: number; detail: string } | undefined;
	for (const snapshot of rateLimits) {
		if (!isPlainRecord(snapshot)) continue;
		for (const key of ["primary", "secondary"] as const) {
			const window = snapshot[key] as UsageWindowLike | undefined;
			if (!isPlainRecord(window)) continue;
			const used = window.usedPercent;
			if (typeof used !== "number" || !Number.isFinite(used) || used < USAGE_WINDOW_EXHAUSTED_PERCENT) continue;
			const resetsAt =
				typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt)
					? window.resetsAt * 1000
					: undefined;
			const resetAfter =
				typeof window.resetAfterSeconds === "number" && Number.isFinite(window.resetAfterSeconds)
					? nowMs + window.resetAfterSeconds * 1000
					: undefined;
			const limitedUntil = resetsAt ?? resetAfter;
			if (limitedUntil === undefined || limitedUntil <= nowMs) continue;
			if (latest && limitedUntil <= latest.limitedUntil) continue;
			const name =
				typeof snapshot.limitName === "string" ? snapshot.limitName : String(snapshot.limitId ?? "window");
			latest = { limitedUntil, detail: `${name} ${key} window ${used}% used` };
		}
	}
	return latest;
}

/** Fold one settled assistant message into the shared state: a rate limit or overload records a limit, a success clears those two, and Codex subscription window snapshots are persisted and turn into a usage-window limit when a window is fully used. */
export function observeProviderResult(
	store: ProviderLimitStore,
	message: AssistantMessage,
	nowMs: number,
	key: string = message.provider,
	requestStartedAt = Number.NEGATIVE_INFINITY,
): void {
	const provider = key;
	if (message.stopReason === "error") {
		const limit = providerLimitFromFailure(message.provider, message.errorMessage ?? "", nowMs);
		if (limit) store.record(provider, limit);
	} else if (message.stopReason !== "aborted") {
		// A response to an older request cannot prove that a sibling's newer limit has recovered.
		// Unknown request ownership likewise cannot clear another request's evidence.
		store.clear(provider, ["rate_limit", "overloaded"], requestStartedAt);
	}
	for (const diagnostic of message.diagnostics ?? []) {
		if (diagnostic.type === "openai_codex_subscription_rate_limits") {
			const rateLimits = diagnostic.details?.rateLimits;
			if (!Array.isArray(rateLimits)) continue;
			store.recordUsage(provider, rateLimits, readCredits(diagnostic.details?.credits));
			const exhausted = usageWindowLimit(rateLimits, nowMs);
			if (exhausted) store.record(provider, { ...exhausted, reason: "usage_window" });
		} else if (diagnostic.type === "anthropic_subscription_rate_limits") {
			const details = diagnostic.details;
			if (!isPlainRecord(details)) continue;
			const status = typeof details.status === "string" ? details.status : undefined;
			const rawResetsAt = details.resetsAt ?? details.reset;
			const resetsAt = typeof rawResetsAt === "number" && Number.isFinite(rawResetsAt) ? rawResetsAt : undefined;
			const isRejected = status === "rejected";
			const isFuture = resetsAt !== undefined && resetsAt * 1000 > nowMs;
			if (isRejected || (status !== "allowed" && isFuture)) {
				if (resetsAt !== undefined && Number.isFinite(resetsAt)) {
					const detailParts: string[] = [];
					const claim = details.representativeClaim ?? details["representative-claim"];
					if (typeof claim === "string" && claim.length > 0) {
						detailParts.push(claim);
					}
					if (status) {
						detailParts.push(`status ${status}`);
					}
					const detail =
						typeof details.detail === "string"
							? details.detail
							: detailParts.length > 0
								? `anthropic subscription rate limit (${detailParts.join(", ")})`
								: "anthropic subscription rate limit";
					store.record(provider, {
						limitedUntil: resetsAt * 1000,
						reason: "rate_limit",
						detail,
					});
				}
			}
		}
	}
}
