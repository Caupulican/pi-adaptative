import { sha256Json } from "../../kernel/utils/sha256.ts";
import {
	ATTEMPT_USAGE_COST_FIELDS,
	addAttemptUsage,
	attemptUsageIncrease,
	EMPTY_ATTEMPT_USAGE,
	hasBillableAttemptUsageIncrease,
	isMeteredDelta,
	REQUIRED_ATTEMPT_USAGE_FIELDS,
	reconcileAttemptUsage,
	validateAttemptUsageSnapshot,
} from "./attempt-usage.ts";
import { dispatchIdentifier, positiveSafeInteger } from "./codec-primitives.ts";
import {
	type AppendOrchestrationEventInput,
	type AttemptLease,
	type AttemptUsageSnapshot,
	type OrchestrationEvent,
	toJsonObject,
} from "./contracts.ts";
import { exactRecord } from "./task-runtime-projection.ts";
import type { AttemptUsageReceipt } from "./task-runtime-state.ts";

export type AttemptUsageGenerationIdentity = Pick<AttemptLease, "leaseId" | "fencingToken">;

/** The durable identity shared by a usage receipt and its worker generation. */
export function usageGenerationIdentityFromValue(value: unknown, label: string): AttemptUsageGenerationIdentity {
	const identity = exactRecord(value, label, ["leaseId", "fencingToken"]);
	const fencingToken = positiveSafeInteger(identity.fencingToken, `${label}.fencingToken`);
	return { leaseId: dispatchIdentifier(identity.leaseId, `${label}.leaseId`), fencingToken };
}

export interface AttemptUsageGeneration {
	readonly fencingToken: number;
	/** The exact cumulative total used to initialize this generation's local counters. */
	readonly baseline: AttemptUsageSnapshot;
	/** Latest cumulative local counters, including this generation's immutable baseline. */
	readonly reported: AttemptUsageSnapshot;
}

export interface AttemptUsageAccounting {
	readonly total: AttemptUsageSnapshot;
	readonly generations: Readonly<Record<string, AttemptUsageGeneration>>;
}

export function sameAttemptUsage(left: AttemptUsageSnapshot, right: AttemptUsageSnapshot): boolean {
	return (
		REQUIRED_ATTEMPT_USAGE_FIELDS.every((key) => left[key] === right[key]) &&
		ATTEMPT_USAGE_COST_FIELDS.every((key) => left[key] === right[key])
	);
}

function findUsageGeneration(
	accounting: AttemptUsageAccounting,
	identity: AttemptUsageGenerationIdentity,
): AttemptUsageGeneration | undefined {
	if (!Object.hasOwn(accounting.generations, identity.leaseId)) return undefined;
	const generation = accounting.generations[identity.leaseId];
	if (generation.fencingToken !== identity.fencingToken) {
		throw new Error("Usage generation fence does not match its registered lease.");
	}
	return generation;
}

/** Canonical projection from attributed counters, independent of report arrival order. */
export function totalAttemptGenerationUsage(
	generations: Readonly<Record<string, AttemptUsageGeneration>>,
): AttemptUsageSnapshot {
	const ordered = Object.values(generations).sort((left, right) => left.fencingToken - right.fencingToken);
	if (ordered.length === 0) throw new Error("Usage accounting requires a registered generation.");
	let total = validateAttemptUsageSnapshot(ordered[0].baseline);
	for (const generation of ordered) {
		total = addAttemptUsage(
			total,
			attemptUsageIncrease(generation.reported, generation.baseline),
			"generation accounting",
		);
	}
	return total;
}

/**
 * Register accounting only after the durable runtime admits the live execution generation.
 * Recovery can initialize the first generation; subsequent generations inherit this owner's
 * total. Merging another anonymous baseline later could duplicate a pending generation report.
 */
export function beginAttemptUsageGeneration(
	accounting: AttemptUsageAccounting | undefined,
	identity: AttemptUsageGenerationIdentity,
	recoveryBaseline?: AttemptUsageSnapshot,
): AttemptUsageAccounting {
	const registered = accounting ? findUsageGeneration(accounting, identity) : undefined;
	if (accounting && registered) {
		if (recoveryBaseline !== undefined) {
			const replayed = validateAttemptUsageSnapshot(recoveryBaseline, "usage generation baseline");
			if (!sameAttemptUsage(replayed, registered.baseline)) {
				throw new Error("Usage generation registration has a conflicting baseline.");
			}
		}
		return accounting;
	}
	if (accounting && recoveryBaseline !== undefined) {
		throw new Error("Recovery baseline is only valid before accounting begins.");
	}
	if (!accounting && recoveryBaseline === undefined) throw new Error("Initial usage accounting requires a baseline.");
	if (
		accounting &&
		Object.values(accounting.generations).some((epoch) => epoch.fencingToken === identity.fencingToken)
	) {
		throw new Error("Usage generation fence is already registered to another lease.");
	}
	const baseline = validateAttemptUsageSnapshot(accounting?.total ?? recoveryBaseline!, "usage generation baseline");
	return {
		total: baseline,
		generations: {
			...accounting?.generations,
			[identity.leaseId]: { fencingToken: identity.fencingToken, baseline, reported: baseline },
		},
	};
}

function resolveGenerationDelta(
	accounting: AttemptUsageAccounting,
	identity: AttemptUsageGenerationIdentity,
	usage: AttemptUsageSnapshot,
): {
	generation: AttemptUsageGeneration;
	reported: AttemptUsageSnapshot;
	delta: AttemptUsageSnapshot;
} {
	const generation = findUsageGeneration(accounting, identity);
	if (!generation) throw new Error("Usage generation is not registered.");
	const reported = validateAttemptUsageSnapshot(usage, "generation usage report");
	return { generation, reported, delta: attemptUsageIncrease(reported, generation.reported) };
}

/**
 * Record a received charge without granting execution authority. Registration establishes the
 * generation identity; late reports keep that identity across suspension or a subsequent resume.
 * The caller's local counters must never absorb another generation's external corrections.
 */
export function recordAttemptGenerationUsage(
	accounting: AttemptUsageAccounting,
	identity: AttemptUsageGenerationIdentity,
	usage: AttemptUsageSnapshot,
): AttemptUsageAccounting {
	const { generation, reported, delta } = resolveGenerationDelta(accounting, identity, usage);
	if (Object.values(delta).every((value) => value === 0) && sameAttemptUsage(generation.reported, reported))
		return accounting;
	const generations = { ...accounting.generations, [identity.leaseId]: { ...generation, reported } };
	return { total: totalAttemptGenerationUsage(generations), generations };
}

/** Replay an admitted usage fact. A report without prior registration has no projection. */
export function projectAttemptUsageEvent(
	previous: AttemptUsageAccounting | undefined,
	identity: AttemptUsageGenerationIdentity,
	event: OrchestrationEvent,
	decode: (value: unknown, label: string) => AttemptUsageSnapshot,
):
	| { accounting: AttemptUsageAccounting; charge?: Pick<AttemptUsageReceipt, "kind" | "usage" | "recordedAt"> }
	| undefined {
	let accounting: AttemptUsageAccounting;
	if (event.type === "attempt.usage_registered") {
		const baseline = event.payload.baseline;
		accounting = beginAttemptUsageGeneration(
			previous,
			identity,
			baseline === undefined ? undefined : decode(baseline, "usage baseline"),
		);
	} else {
		if (event.type !== "attempt.usage_recorded" || !previous) return undefined;
		accounting = recordAttemptGenerationUsage(previous, identity, decode(event.payload.usage, "usage report"));
	}
	const usage = attemptUsageIncrease(accounting.total, previous?.total ?? EMPTY_ATTEMPT_USAGE);
	if (event.payload.receiptOwner !== undefined && event.payload.receiptOwner !== "managed-worker")
		throw new Error("Unknown attempt usage receipt owner.");
	// Managed external receipts keep their existing session report identity. Their charge must not
	// also enter the native worker outbox, including when historical events are replayed.
	if (event.payload.receiptOwner === "managed-worker") return { accounting };
	if (!hasBillableAttemptUsageIncrease(usage)) return { accounting };
	return { accounting, charge: { kind: previous ? "increase" : "baseline", usage, recordedAt: event.occurredAt } };
}

/** Deterministic SHA-256 digest over metered fields only, excluding `activeWallClockMs`. */
export function meteredAttemptUsageDigest(usage: AttemptUsageSnapshot): string {
	const { activeWallClockMs: _activeWallClockMs, ...metered } = usage;
	return sha256Json(metered);
}

/** Build the durable `attempt.usage_recorded` event when metered fields advance or a final wall-clock flush advances `activeWallClockMs`. */
export function attemptUsageRecordedEvent(
	accounting: AttemptUsageAccounting,
	attemptId: string,
	identity: AttemptUsageGenerationIdentity,
	reported: AttemptUsageSnapshot,
	options?: { final?: boolean; receiptOwner?: "managed-worker" },
): AppendOrchestrationEventInput | undefined {
	const { generation, delta } = resolveGenerationDelta(accounting, identity, reported);
	const metered = isMeteredDelta(delta);
	const learnedReceipt =
		options?.receiptOwner === "managed-worker" && !sameAttemptUsage(generation.reported, reported);
	if (!metered && !learnedReceipt && !(options?.final && delta.activeWallClockMs > 0)) return undefined;
	const digest = meteredAttemptUsageDigest(reported);
	const idempotencyKey =
		metered || learnedReceipt
			? `attempt-usage-recorded:${attemptId}:${identity.fencingToken}:${digest}`
			: `attempt-usage-recorded:${attemptId}:${identity.fencingToken}:final:${digest}:${Math.trunc(reported.activeWallClockMs)}`;
	return {
		type: "attempt.usage_recorded",
		aggregateId: attemptId,
		actor: "runtime",
		idempotencyKey,
		payload: toJsonObject({
			attemptId,
			...identity,
			usage: reported,
			...(options?.receiptOwner ? { receiptOwner: options.receiptOwner } : {}),
		}),
	};
}

/** Overlay this generation's received but possibly unwritten counters without changing durable state. */
export function projectPendingAttemptGenerationUsage(
	accounting: AttemptUsageAccounting,
	identity: AttemptUsageGenerationIdentity,
	local: AttemptUsageSnapshot,
): AttemptUsageAccounting {
	const generation = findUsageGeneration(accounting, identity);
	if (!generation) throw new Error("Usage generation is not registered.");
	return recordAttemptGenerationUsage(accounting, identity, reconcileAttemptUsage(generation.reported, local));
}

/**
 * Combine received publications by their registered generation, never by anonymous attempt totals.
 * Old and resumed gateways can each hold an unwritten charge. Per-generation maxima preserve both
 * while repeated, stale and subsequently persisted publications remain idempotent.
 */
export function reconcileAttemptUsageAccounting(
	previous: AttemptUsageAccounting | undefined,
	incoming: AttemptUsageAccounting,
): AttemptUsageAccounting {
	const generations: Record<string, AttemptUsageGeneration> = {};
	const leasesByFence = new Map<number, string>();
	for (const accounting of previous ? [previous, incoming] : [incoming]) {
		const total = validateAttemptUsageSnapshot(accounting.total);
		if (!sameAttemptUsage(total, totalAttemptGenerationUsage(accounting.generations))) {
			throw new Error("Usage publication total does not match its generations.");
		}
		for (const [leaseId, generation] of Object.entries(accounting.generations)) {
			if (!leaseId || !Number.isSafeInteger(generation.fencingToken) || generation.fencingToken < 1) {
				throw new Error("Usage publication has an invalid generation identity.");
			}
			const registeredLease = leasesByFence.get(generation.fencingToken);
			if (registeredLease !== undefined && registeredLease !== leaseId) {
				throw new Error("Usage generation fence is already registered to another lease.");
			}
			const baseline = validateAttemptUsageSnapshot(generation.baseline);
			const reported = validateAttemptUsageSnapshot(generation.reported);
			const existing = Object.hasOwn(generations, leaseId) ? generations[leaseId] : undefined;
			if (
				existing &&
				(existing.fencingToken !== generation.fencingToken || !sameAttemptUsage(existing.baseline, baseline))
			) {
				throw new Error("Usage publication has conflicting generation provenance.");
			}
			// Define a data property so even a lease named __proto__ cannot change the registry prototype.
			Object.defineProperty(generations, leaseId, {
				value: {
					fencingToken: generation.fencingToken,
					baseline,
					reported: existing ? reconcileAttemptUsage(existing.reported, reported) : reported,
				},
				enumerable: true,
				configurable: true,
				writable: true,
			});
			leasesByFence.set(generation.fencingToken, leaseId);
		}
	}
	return { total: totalAttemptGenerationUsage(generations), generations };
}
