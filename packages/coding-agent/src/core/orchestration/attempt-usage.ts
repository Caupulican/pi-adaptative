import type { Usage } from "@caupulican/pi-ai";
import { isNonNegativeFinite, isNonNegativeSafeInteger, isPlainRecord, isRecordObject } from "../util/value-guards.ts";
import type { AttemptUsageSnapshot } from "./contracts.ts";
import type { AttemptRuntimeState, TaskRuntimeProjection } from "./task-runtime-state.ts";

export const ATTEMPT_USAGE_COST_FIELDS = [
	"meteredCostUsd",
	"inputCostUsd",
	"outputCostUsd",
	"cacheReadCostUsd",
	"cacheWriteCostUsd",
] as const;
export const ATTEMPT_USAGE_REQUEST_FIELDS = ["providerRequestsOpened", "providerRequestsClosed"] as const;

const ATTEMPT_TOKEN_FIELDS = [
	"inputTokens",
	"outputTokens",
	"cacheReadTokens",
	"cacheWriteTokens",
	"totalTokens",
] as const;
const COUNT_FIELDS = ["toolCalls", ...ATTEMPT_TOKEN_FIELDS] as const;
export const REQUIRED_ATTEMPT_USAGE_FIELDS = [...COUNT_FIELDS, "costUsd", "activeWallClockMs"] as const;
export const ATTEMPT_USAGE_FIELDS = [
	...REQUIRED_ATTEMPT_USAGE_FIELDS,
	...ATTEMPT_USAGE_COST_FIELDS,
	...ATTEMPT_USAGE_REQUEST_FIELDS,
];

export type GatewayUsageSnapshot = Omit<AttemptUsageSnapshot, "activeWallClockMs"> & { wallClockMs: number };
export type BilledUsage = Omit<
	AttemptUsageSnapshot,
	"toolCalls" | "activeWallClockMs" | "providerRequestsOpened" | "providerRequestsClosed"
>;

export const EMPTY_ATTEMPT_USAGE: AttemptUsageSnapshot = {
	toolCalls: 0,
	inputTokens: 0,
	outputTokens: 0,
	cacheReadTokens: 0,
	cacheWriteTokens: 0,
	totalTokens: 0,
	costUsd: 0,
	activeWallClockMs: 0,
};

type AttemptUsageSource = {
	checkpointIds: readonly string[];
	usageAccounting?: { readonly total: AttemptUsageSnapshot };
};
type UsageCheckpoints = Readonly<Record<string, { usage?: AttemptUsageSnapshot }>>;

function latestCheckpointUsage(
	attempt: Pick<AttemptUsageSource, "checkpointIds">,
	checkpoints?: UsageCheckpoints,
): AttemptUsageSnapshot | undefined {
	if (!checkpoints) return undefined;
	for (let index = attempt.checkpointIds.length - 1; index >= 0; index--) {
		const usage = checkpoints[attempt.checkpointIds[index]]?.usage;
		if (usage) return usage;
	}
	return undefined;
}

/** Canonical accounting supersedes execution checkpoints, which cannot accept late receipts. */
export function projectAttemptUsage(
	attempt: AttemptUsageSource,
	checkpoints: UsageCheckpoints,
): AttemptUsageSnapshot | undefined {
	const usage = attempt.usageAccounting?.total ?? latestCheckpointUsage(attempt, checkpoints);
	return usage && structuredClone(usage);
}

/** Generation accounting owns late receipts. A checkpoint and terminal result report overlapping cost
 * for the same attempt; the strongest recorded amount includes work after a checkpoint without counting it twice. */
export function recordedAttemptCostUsd(
	attempt: Pick<AttemptRuntimeState, "checkpointIds" | "usageAccounting" | "result">,
	checkpoints?: TaskRuntimeProjection["checkpoints"],
): number | undefined {
	if (attempt.usageAccounting) return attempt.usageAccounting.total.costUsd;
	const terminal = attempt.result?.usage.costUsd;
	const checkpoint = latestCheckpointUsage(attempt, checkpoints)?.costUsd;
	if (checkpoint === undefined) return terminal;
	return terminal === undefined ? checkpoint : Math.max(terminal, checkpoint);
}

/** Use the recorded metered share, including zero. Only an unsplit amount needs model-based classification. */
export function recordedAttemptMeteredCostUsd(
	attempt: Pick<AttemptRuntimeState, "checkpointIds" | "usageAccounting" | "result">,
	metered: boolean,
	checkpoints?: TaskRuntimeProjection["checkpoints"],
): number {
	if (attempt.usageAccounting) {
		const usage = attempt.usageAccounting.total;
		return usage.meteredCostUsd ?? (metered ? usage.costUsd : 0);
	}
	const checkpoint = latestCheckpointUsage(attempt, checkpoints);
	const total = recordedAttemptCostUsd(attempt, checkpoints) ?? 0;
	// A terminal result can extend a checkpoint without saying which model billed the extension.
	if (checkpoint?.meteredCostUsd !== undefined)
		return checkpoint.meteredCostUsd + Math.max(0, total - checkpoint.costUsd);
	return metered ? total : 0;
}

/**
 * Validate an untrusted provider-neutral usage report before it reaches durable accounting.
 * Provider totals are authoritative and therefore need not equal the detail field sum.
 */
const PROVIDER_COMPONENTS = ["input", "output", "cacheRead", "cacheWrite"] as const;
const PROVIDER_TOKEN_FIELDS = [...PROVIDER_COMPONENTS, "totalTokens"] as const;
const PROVIDER_USAGE_FIELDS = [...PROVIDER_TOKEN_FIELDS, "cost"] as const;
const PROVIDER_USAGE_OPTIONAL_FIELDS = ["details"] as const;
const PROVIDER_USAGE_COST_FIELDS = [...PROVIDER_COMPONENTS, "total"] as const;
const PROVIDER_USAGE_COST_OPTIONAL_FIELDS = ["estimate"] as const;

function parseExactDataRecord(
	value: unknown,
	fields: readonly string[],
	label: string,
	optionalFields: readonly string[] = [],
): Record<string, unknown> {
	if (!isPlainRecord(value)) throw new TypeError(`${label} must be a plain object.`);
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key !== "string" || (!fields.includes(key) && !optionalFields.includes(key)))
			throw new TypeError(`${label} contains an unsupported field.`);
	}
	const parsed: Record<string, unknown> = {};
	for (const field of fields) {
		const descriptor = Object.getOwnPropertyDescriptor(value, field);
		if (!descriptor || !("value" in descriptor)) throw new TypeError(`${label}.${field} must be a data field.`);
		parsed[field] = descriptor.value;
	}
	for (const field of optionalFields) {
		const descriptor = Object.getOwnPropertyDescriptor(value, field);
		if (!descriptor) continue;
		if (!("value" in descriptor)) throw new TypeError(`${label}.${field} must be a data field.`);
		parsed[field] = descriptor.value;
	}
	return parsed;
}

/** Parse an untrusted provider-neutral usage report into a closed, known-field value. */
export function validateProviderUsage(value: unknown, label = "provider usage"): Usage {
	const usage = parseExactDataRecord(value, PROVIDER_USAGE_FIELDS, label, PROVIDER_USAGE_OPTIONAL_FIELDS);
	if (usage.details !== undefined && !isPlainRecord(usage.details)) {
		throw new TypeError(`${label}.details must be a plain object.`);
	}
	const cost = parseExactDataRecord(
		usage.cost,
		PROVIDER_USAGE_COST_FIELDS,
		`${label}.cost`,
		PROVIDER_USAGE_COST_OPTIONAL_FIELDS,
	);
	if (cost.estimate !== undefined && cost.estimate !== "base-rates") {
		throw new Error(`${label}.cost.estimate must be 'base-rates' when present.`);
	}
	for (const field of PROVIDER_TOKEN_FIELDS) {
		if (!isNonNegativeSafeInteger(usage[field]))
			throw new Error(`${label}.${field} must be a non-negative safe integer.`);
	}
	for (const field of PROVIDER_USAGE_COST_FIELDS) {
		if (!isNonNegativeFinite(cost[field])) throw new Error(`${label}.cost.${field} must be finite and non-negative.`);
	}
	return {
		input: usage.input as number,
		output: usage.output as number,
		cacheRead: usage.cacheRead as number,
		cacheWrite: usage.cacheWrite as number,
		totalTokens: usage.totalTokens as number,
		cost: {
			...(cost.estimate === "base-rates" ? { estimate: "base-rates" as const } : {}),
			input: cost.input as number,
			output: cost.output as number,
			cacheRead: cost.cacheRead as number,
			cacheWrite: cost.cacheWrite as number,
			total: cost.total as number,
		},
	};
}

/** Shared projection for billed assistant and tool usage into live worker accounting. */
export function usageDeltaFromProviderUsage(value: Usage): BilledUsage {
	const usage = validateProviderUsage(value);
	return {
		inputTokens: usage.input,
		outputTokens: usage.output,
		cacheReadTokens: usage.cacheRead,
		cacheWriteTokens: usage.cacheWrite,
		totalTokens: usage.totalTokens,
		costUsd: usage.cost.total,
		inputCostUsd: usage.cost.input,
		outputCostUsd: usage.cost.output,
		cacheReadCostUsd: usage.cost.cacheRead,
		cacheWriteCostUsd: usage.cost.cacheWrite,
	};
}

export function hasBillableAttemptUsageIncrease(increase: BilledUsage): boolean {
	return (
		increase.costUsd > 0 ||
		ATTEMPT_TOKEN_FIELDS.some((field) => increase[field] > 0) ||
		ATTEMPT_USAGE_COST_FIELDS.some((field) => (increase[field] ?? 0) > 0)
	);
}

export function isMeteredDelta(delta: AttemptUsageSnapshot): boolean {
	return (
		delta.toolCalls > 0 ||
		hasBillableAttemptUsageIncrease(delta) ||
		ATTEMPT_USAGE_REQUEST_FIELDS.some((field) => (delta[field] ?? 0) > 0)
	);
}

/** Read only accounting fields. Omitted cost components stay absent, even across a clock-name conversion. */
function readUsageSnapshot(
	usage: unknown,
	clock: "activeWallClockMs" | "wallClockMs",
	label: string,
): AttemptUsageSnapshot {
	if (!isRecordObject(usage)) throw new TypeError(`${label} must be an object.`);
	const snapshot = { ...EMPTY_ATTEMPT_USAGE };
	for (const field of COUNT_FIELDS) {
		const value = usage[field];
		if (!isNonNegativeSafeInteger(value)) throw new Error(`${label}.${field} must be a non-negative safe integer.`);
		snapshot[field] = value;
	}
	const costUsd = usage.costUsd;
	if (!isNonNegativeFinite(costUsd)) throw new Error(`${label}.costUsd must be finite and non-negative.`);
	const activeWallClockMs = usage[clock];
	if (!isNonNegativeFinite(activeWallClockMs))
		throw new Error(`${label}.activeWallClockMs must be finite and non-negative.`);
	snapshot.costUsd = costUsd;
	snapshot.activeWallClockMs = activeWallClockMs;
	for (const field of ATTEMPT_USAGE_COST_FIELDS) {
		const value = usage[field];
		if (value === undefined) continue;
		if (!isNonNegativeFinite(value)) throw new Error(`${label}.${field} must be finite and non-negative.`);
		snapshot[field] = value;
	}
	for (const field of ATTEMPT_USAGE_REQUEST_FIELDS) {
		const value = usage[field];
		if (value === undefined) continue;
		if (!isNonNegativeSafeInteger(value)) throw new Error(`${label}.${field} must be a non-negative safe integer.`);
		snapshot[field] = value;
	}
	return snapshot;
}

/** Validate the one durable cumulative usage shape shared by checkpoints, recovery, and results. */
export function validateAttemptUsageSnapshot(usage: unknown, label = "attempt usage"): AttemptUsageSnapshot {
	return readUsageSnapshot(usage, "activeWallClockMs", label);
}

export function attemptUsageFromGatewayUsage(usage: GatewayUsageSnapshot): AttemptUsageSnapshot {
	return readUsageSnapshot(usage, "wallClockMs", "gateway usage");
}

/** Counts and active time are required. A component cost exists only if at least one input supplied it. */
function combineAttemptUsage(
	left: AttemptUsageSnapshot,
	right: AttemptUsageSnapshot,
	combine: (a: number, b: number) => number,
	label?: string,
): AttemptUsageSnapshot {
	const result = { ...EMPTY_ATTEMPT_USAGE };
	for (const field of REQUIRED_ATTEMPT_USAGE_FIELDS) result[field] = combine(left[field], right[field]);
	for (const field of ATTEMPT_USAGE_COST_FIELDS) {
		if (left[field] !== undefined || right[field] !== undefined) {
			result[field] = combine(left[field] ?? 0, right[field] ?? 0);
		}
	}
	for (const field of ATTEMPT_USAGE_REQUEST_FIELDS) {
		if (left[field] !== undefined || right[field] !== undefined)
			result[field] = combine(left[field] ?? 0, right[field] ?? 0);
	}
	return validateAttemptUsageSnapshot(result, label);
}

export function addAttemptUsage(
	base: AttemptUsageSnapshot,
	delta: AttemptUsageSnapshot,
	label = "attempt usage",
): AttemptUsageSnapshot {
	return combineAttemptUsage(
		validateAttemptUsageSnapshot(base, `${label} base`),
		validateAttemptUsageSnapshot(delta, `${label} delta`),
		(a, b) => a + b,
		label,
	);
}

/** Difference between cumulative reports; rejecting decreases preserves receipt conservation. */
export function attemptUsageIncrease(
	reported: AttemptUsageSnapshot,
	previous: AttemptUsageSnapshot,
): AttemptUsageSnapshot {
	return combineAttemptUsage(
		validateAttemptUsageSnapshot(reported),
		validateAttemptUsageSnapshot(previous),
		(next, prior) => {
			if (next < prior) throw new Error("Attempt usage cannot decrease.");
			return next - prior;
		},
	);
}

/** Checkpoint and transcript overlap. Component maxima retain late evidence without double counting it. */
export function reconcileAttemptUsage(
	checkpoint: AttemptUsageSnapshot,
	transcript: AttemptUsageSnapshot,
): AttemptUsageSnapshot {
	return combineAttemptUsage(
		validateAttemptUsageSnapshot(checkpoint, "attempt checkpoint usage"),
		validateAttemptUsageSnapshot(transcript, "attempt transcript usage"),
		Math.max,
	);
}

export function remainingTokenBudget(maxTokens: number | undefined, usage: AttemptUsageSnapshot): number | undefined {
	if (maxTokens === undefined) return undefined;
	const remaining = maxTokens - usage.totalTokens;
	return Math.max(0, remaining);
}

/** Convert durable cumulative accounting into the provider-neutral report shape exactly once. */
export function providerUsageFromAttemptUsage(usage: AttemptUsageSnapshot): Usage {
	const validated = validateAttemptUsageSnapshot(usage);
	return {
		input: validated.inputTokens,
		output: validated.outputTokens,
		cacheRead: validated.cacheReadTokens,
		cacheWrite: validated.cacheWriteTokens,
		totalTokens: validated.totalTokens,
		cost: {
			input: validated.inputCostUsd ?? 0,
			output: validated.outputCostUsd ?? 0,
			cacheRead: validated.cacheReadCostUsd ?? 0,
			cacheWrite: validated.cacheWriteCostUsd ?? 0,
			total: validated.costUsd,
		},
	};
}
