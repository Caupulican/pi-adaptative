import type { Usage } from "@caupulican/pi-ai";
import { isPlainRecord } from "../util/value-guards.ts";
import type { AttemptUsageSnapshot } from "./contracts.ts";
import type { AttemptRuntimeState, TaskRuntimeProjection } from "./task-runtime-state.ts";

export const ATTEMPT_USAGE_COST_FIELDS = [
	"inputCostUsd",
	"outputCostUsd",
	"cacheReadCostUsd",
	"cacheWriteCostUsd",
] as const;

export const REQUIRED_ATTEMPT_USAGE_FIELDS = [
	"toolCalls",
	"inputTokens",
	"outputTokens",
	"cacheReadTokens",
	"cacheWriteTokens",
	"totalTokens",
	"costUsd",
	"activeWallClockMs",
] as const;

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

/**
 * Validate an untrusted provider-neutral usage report before it reaches durable accounting.
 * Provider totals are authoritative and therefore need not equal the detail field sum.
 */
const PROVIDER_USAGE_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens", "cost"] as const;
const PROVIDER_USAGE_OPTIONAL_FIELDS = ["details"] as const;
const PROVIDER_USAGE_COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;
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
	const tokenFields: Array<[string, number]> = [
		["input", usage.input as number],
		["output", usage.output as number],
		["cacheRead", usage.cacheRead as number],
		["cacheWrite", usage.cacheWrite as number],
		["totalTokens", usage.totalTokens as number],
	];
	for (const [field, value] of tokenFields) {
		if (!Number.isSafeInteger(value) || value < 0) {
			throw new Error(`${label}.${field} must be a non-negative safe integer.`);
		}
	}
	const costFields: Array<[string, number]> = [
		["input", cost.input as number],
		["output", cost.output as number],
		["cacheRead", cost.cacheRead as number],
		["cacheWrite", cost.cacheWrite as number],
		["total", cost.total as number],
	];
	for (const [field, value] of costFields) {
		if (!Number.isFinite(value) || value < 0) {
			throw new Error(`${label}.cost.${field} must be finite and non-negative.`);
		}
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
export function usageDeltaFromProviderUsage(
	value: Usage,
): Omit<AttemptUsageSnapshot, "toolCalls" | "activeWallClockMs"> {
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

export function hasBillableAttemptUsageIncrease(increase: AttemptUsageSnapshot): boolean {
	return (
		increase.inputTokens > 0 ||
		increase.outputTokens > 0 ||
		increase.cacheReadTokens > 0 ||
		increase.cacheWriteTokens > 0 ||
		increase.totalTokens > 0 ||
		increase.costUsd > 0 ||
		ATTEMPT_USAGE_COST_FIELDS.some((field) => (increase[field] ?? 0) > 0)
	);
}

/** Validate the one durable cumulative usage shape shared by checkpoints, recovery, and results. */
export function validateAttemptUsageSnapshot(
	usage: AttemptUsageSnapshot,
	label = "attempt usage",
): AttemptUsageSnapshot {
	if (!Number.isSafeInteger(usage.toolCalls) || usage.toolCalls < 0) {
		throw new Error(`${label}.toolCalls must be a non-negative safe integer.`);
	}
	if (!Number.isSafeInteger(usage.inputTokens) || usage.inputTokens < 0) {
		throw new Error(`${label}.inputTokens must be a non-negative safe integer.`);
	}
	if (!Number.isSafeInteger(usage.outputTokens) || usage.outputTokens < 0) {
		throw new Error(`${label}.outputTokens must be a non-negative safe integer.`);
	}
	if (!Number.isSafeInteger(usage.cacheReadTokens) || usage.cacheReadTokens < 0) {
		throw new Error(`${label}.cacheReadTokens must be a non-negative safe integer.`);
	}
	if (!Number.isSafeInteger(usage.cacheWriteTokens) || usage.cacheWriteTokens < 0) {
		throw new Error(`${label}.cacheWriteTokens must be a non-negative safe integer.`);
	}
	if (!Number.isSafeInteger(usage.totalTokens) || usage.totalTokens < 0) {
		throw new Error(`${label}.totalTokens must be a non-negative safe integer.`);
	}
	if (!Number.isFinite(usage.costUsd) || usage.costUsd < 0) {
		throw new Error(`${label}.costUsd must be finite and non-negative.`);
	}
	if (!Number.isFinite(usage.activeWallClockMs) || usage.activeWallClockMs < 0) {
		throw new Error(`${label}.activeWallClockMs must be finite and non-negative.`);
	}
	for (const field of ATTEMPT_USAGE_COST_FIELDS) {
		const value = usage[field];
		if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
			throw new Error(`${label}.${field} must be finite and non-negative.`);
		}
	}
	return structuredClone(usage);
}

export function attemptUsageFromGatewayUsage(usage: {
	toolCalls: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	costUsd: number;
	inputCostUsd?: number;
	outputCostUsd?: number;
	cacheReadCostUsd?: number;
	cacheWriteCostUsd?: number;
	wallClockMs: number;
}): AttemptUsageSnapshot {
	return validateAttemptUsageSnapshot(
		{
			toolCalls: usage.toolCalls,
			inputTokens: usage.inputTokens,
			outputTokens: usage.outputTokens,
			cacheReadTokens: usage.cacheReadTokens,
			cacheWriteTokens: usage.cacheWriteTokens,
			totalTokens: usage.totalTokens,
			costUsd: usage.costUsd,
			...(usage.inputCostUsd !== undefined ? { inputCostUsd: usage.inputCostUsd } : {}),
			...(usage.outputCostUsd !== undefined ? { outputCostUsd: usage.outputCostUsd } : {}),
			...(usage.cacheReadCostUsd !== undefined ? { cacheReadCostUsd: usage.cacheReadCostUsd } : {}),
			...(usage.cacheWriteCostUsd !== undefined ? { cacheWriteCostUsd: usage.cacheWriteCostUsd } : {}),
			activeWallClockMs: usage.wallClockMs,
		},
		"gateway usage",
	);
}

export function addAttemptUsage(
	base: AttemptUsageSnapshot,
	delta: AttemptUsageSnapshot,
	label = "attempt usage",
): AttemptUsageSnapshot {
	validateAttemptUsageSnapshot(base, `${label} base`);
	validateAttemptUsageSnapshot(delta, `${label} delta`);
	const sum: AttemptUsageSnapshot = {
		toolCalls: base.toolCalls + delta.toolCalls,
		inputTokens: base.inputTokens + delta.inputTokens,
		outputTokens: base.outputTokens + delta.outputTokens,
		cacheReadTokens: base.cacheReadTokens + delta.cacheReadTokens,
		cacheWriteTokens: base.cacheWriteTokens + delta.cacheWriteTokens,
		totalTokens: base.totalTokens + delta.totalTokens,
		costUsd: base.costUsd + delta.costUsd,
		activeWallClockMs: base.activeWallClockMs + delta.activeWallClockMs,
	};
	for (const field of ATTEMPT_USAGE_COST_FIELDS) {
		if (base[field] !== undefined || delta[field] !== undefined) {
			sum[field] = (base[field] ?? 0) + (delta[field] ?? 0);
		}
	}
	return validateAttemptUsageSnapshot(sum, label);
}

/** Difference between cumulative reports; rejecting decreases preserves receipt conservation. */
export function attemptUsageIncrease(
	reported: AttemptUsageSnapshot,
	previous: AttemptUsageSnapshot,
): AttemptUsageSnapshot {
	validateAttemptUsageSnapshot(reported);
	validateAttemptUsageSnapshot(previous);
	const delta: AttemptUsageSnapshot = { ...EMPTY_ATTEMPT_USAGE };
	for (const key of REQUIRED_ATTEMPT_USAGE_FIELDS) {
		delta[key] = reported[key] - previous[key];
		if (delta[key] < 0) throw new Error("Attempt usage cannot decrease.");
	}
	for (const field of ATTEMPT_USAGE_COST_FIELDS) {
		if (reported[field] !== undefined || previous[field] !== undefined) {
			const diff = (reported[field] ?? 0) - (previous[field] ?? 0);
			if (diff < 0) throw new Error("Attempt usage cannot decrease.");
			delta[field] = diff;
		}
	}
	return validateAttemptUsageSnapshot(delta);
}

/**
 * Recover the strongest cumulative evidence across an atomic checkpoint and its durable transcript.
 * Both inputs are cumulative views of the same attempt, so summing would double-count; component
 * maxima close append-before-checkpoint crash windows conservatively.
 */
export function reconcileAttemptUsage(
	checkpoint: AttemptUsageSnapshot,
	transcript: AttemptUsageSnapshot,
): AttemptUsageSnapshot {
	validateAttemptUsageSnapshot(checkpoint, "attempt checkpoint usage");
	validateAttemptUsageSnapshot(transcript, "attempt transcript usage");
	const reconciled: AttemptUsageSnapshot = {
		toolCalls: Math.max(checkpoint.toolCalls, transcript.toolCalls),
		inputTokens: Math.max(checkpoint.inputTokens, transcript.inputTokens),
		outputTokens: Math.max(checkpoint.outputTokens, transcript.outputTokens),
		cacheReadTokens: Math.max(checkpoint.cacheReadTokens, transcript.cacheReadTokens),
		cacheWriteTokens: Math.max(checkpoint.cacheWriteTokens, transcript.cacheWriteTokens),
		totalTokens: Math.max(checkpoint.totalTokens, transcript.totalTokens),
		costUsd: Math.max(checkpoint.costUsd, transcript.costUsd),
		activeWallClockMs: Math.max(checkpoint.activeWallClockMs, transcript.activeWallClockMs),
	};
	for (const field of ATTEMPT_USAGE_COST_FIELDS) {
		if (checkpoint[field] !== undefined || transcript[field] !== undefined) {
			reconciled[field] = Math.max(checkpoint[field] ?? 0, transcript[field] ?? 0);
		}
	}
	return validateAttemptUsageSnapshot(reconciled);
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
