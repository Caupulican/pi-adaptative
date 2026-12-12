import { randomUUID } from "node:crypto";
import { stateFile } from "../agent-paths.ts";
import { withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";
import { BoundedReadError, readOptionalBoundedTextFileSync } from "../util/bounded-file.ts";
import {
	hasOnlyKeys,
	isCanonicalIsoTimestamp,
	isPositiveSafeInteger,
	isRecordObject as isRecord,
} from "../util/value-guards.ts";

export const DURABLE_LEARNING_MEMORY_POLICY_VERSION = "1";
export const DURABLE_LEARNING_STATE_MAX_HISTORY = 32;
export const DURABLE_LEARNING_STATE_MAX_BYTES = 64 * 1024;
export const DURABLE_LEARNING_CLAIM_LEASE_MS = 90 * 60_000;

const STATE_FILE_NAME = "durable-learning-state.json";
const MAX_VERSION_LENGTH = 128;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

export interface DurableLearningVersions {
	runtimeVersion: string;
	memoryPolicyVersion: string;
}

export type DurableLearningTransitionReason =
	| "first-observation"
	| "runtime-change"
	| "memory-policy-change"
	| "runtime-and-policy-change"
	| "recovered-corrupt-state";

export interface DurableLearningReviewMetadata {
	reason: DurableLearningTransitionReason;
	previousRuntimeVersion: string | null;
	runtimeVersion: string;
	previousMemoryPolicyVersion: string | null;
	memoryPolicyVersion: string;
}

export interface DurableLearningClaimToken {
	transitionId: string;
	claimId: string;
	ownerId: string;
	runtimeVersion: string;
	memoryPolicyVersion: string;
}

export type DurableLearningCueAttachOutcome = "attached" | "coalesced" | "replaced-stale" | "disabled" | "failed";

export type DurableLearningStateWarningCode =
	| "recovered-corrupt-state"
	| "unsupported-schema"
	| "unknown-keys"
	| "oversize-state"
	| "state-unavailable";

export type DurableLearningReconcileStatus =
	| DurableLearningCueAttachOutcome
	| "busy"
	| "unchanged"
	| "unsupported"
	| "invalid-version"
	| "invalid-owner"
	| "unavailable";

export interface DurableLearningReconcileResult {
	status: DurableLearningReconcileStatus;
	warningCode?: DurableLearningStateWarningCode;
}

interface DurableLearningClaim {
	claimId: string;
	ownerId: string;
	acquiredAt: string;
	expiresAt: string;
}

interface PendingDurableLearningTransition extends DurableLearningReviewMetadata {
	transitionId: string;
	createdAt: string;
	updatedAt: string;
	claim: DurableLearningClaim | null;
}

interface ResolvedDurableLearningTransition extends DurableLearningReviewMetadata {
	transitionId: string;
	createdAt: string;
	resolvedAt: string;
	status: "reviewed" | "superseded";
}

interface DurableLearningStateFileV1 {
	schemaVersion: 1;
	revision: number;
	observedRuntimeVersion: string;
	observedMemoryPolicyVersion: string;
	current: PendingDurableLearningTransition | null;
	history: ResolvedDurableLearningTransition[];
}

export interface DurableLearningStateSnapshot {
	schemaVersion: 1;
	revision: number;
	observedRuntimeVersion: string;
	observedMemoryPolicyVersion: string;
	currentTransitionId: string | null;
	currentClaimOwnerId: string | null;
	resolvedTransitions: number;
}

interface DurableLearningStateOptions {
	now?: () => Date;
	randomId?: () => string;
	leaseMs?: number;
	withLock?: <T>(filePath: string, fn: () => T) => T;
	writeState?: (filePath: string, contents: string) => void;
}

type ClaimAction = "renew" | "release" | "complete";

type LoadResult =
	| { kind: "missing" }
	| { kind: "ok"; state: DurableLearningStateFileV1 }
	| { kind: "corrupt" }
	| { kind: "unsupported"; warningCode: DurableLearningStateWarningCode }
	| { kind: "unavailable" };

const TOP_LEVEL_KEYS = [
	"schemaVersion",
	"revision",
	"observedRuntimeVersion",
	"observedMemoryPolicyVersion",
	"current",
	"history",
] as const;
const TRANSITION_KEYS = [
	"transitionId",
	"reason",
	"previousRuntimeVersion",
	"runtimeVersion",
	"previousMemoryPolicyVersion",
	"memoryPolicyVersion",
	"createdAt",
] as const;
const PENDING_KEYS = [...TRANSITION_KEYS, "updatedAt", "claim"] as const;
const RESOLVED_KEYS = [...TRANSITION_KEYS, "resolvedAt", "status"] as const;
const CLAIM_KEYS = ["claimId", "ownerId", "acquiredAt", "expiresAt"] as const;

function isVersion(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_VERSION_LENGTH &&
		value.trim() === value &&
		VERSION_RE.test(value)
	);
}

function isUuid(value: unknown): value is string {
	return typeof value === "string" && UUID_RE.test(value);
}

function isReason(value: unknown): value is DurableLearningTransitionReason {
	return (
		value === "first-observation" ||
		value === "runtime-change" ||
		value === "memory-policy-change" ||
		value === "runtime-and-policy-change" ||
		value === "recovered-corrupt-state"
	);
}

function isNullableVersion(value: unknown): value is string | null {
	return value === null || isVersion(value);
}

export function isDurableLearningClaimToken(value: unknown): value is DurableLearningClaimToken {
	if (!isRecord(value)) return false;
	return (
		Object.keys(value).length === 5 &&
		isUuid(value.transitionId) &&
		isUuid(value.claimId) &&
		isUuid(value.ownerId) &&
		isVersion(value.runtimeVersion) &&
		isVersion(value.memoryPolicyVersion)
	);
}

export function isDurableLearningReviewMetadata(value: unknown): value is DurableLearningReviewMetadata {
	return isRecord(value) && Object.keys(value).length === 5 && hasReviewMetadata(value);
}

function hasReviewMetadata(value: Record<string, unknown>): boolean {
	return (
		isReason(value.reason) &&
		isNullableVersion(value.previousRuntimeVersion) &&
		isVersion(value.runtimeVersion) &&
		isNullableVersion(value.previousMemoryPolicyVersion) &&
		isVersion(value.memoryPolicyVersion)
	);
}

function inspectUnknownKeys(value: Record<string, unknown>): boolean {
	if (!hasOnlyKeys(value, TOP_LEVEL_KEYS)) return true;
	const current = value.current;
	if (isRecord(current)) {
		if (!hasOnlyKeys(current, PENDING_KEYS)) return true;
		if (isRecord(current.claim) && !hasOnlyKeys(current.claim, CLAIM_KEYS)) return true;
	}
	if (Array.isArray(value.history)) {
		for (const entry of value.history) {
			if (isRecord(entry) && !hasOnlyKeys(entry, RESOLVED_KEYS)) return true;
		}
	}
	return false;
}

function isClaim(value: unknown): value is DurableLearningClaim {
	if (!isRecord(value) || Object.keys(value).length !== CLAIM_KEYS.length) return false;
	return (
		isUuid(value.claimId) &&
		isUuid(value.ownerId) &&
		isCanonicalIsoTimestamp(value.acquiredAt) &&
		isCanonicalIsoTimestamp(value.expiresAt) &&
		value.expiresAt > value.acquiredAt
	);
}

function hasValidTransitionIdentity(value: unknown): value is Record<string, unknown> {
	return (
		isRecord(value) &&
		isUuid(value.transitionId) &&
		hasReviewMetadata(value) &&
		isCanonicalIsoTimestamp(value.createdAt)
	);
}

function isPendingTransition(value: unknown): value is PendingDurableLearningTransition {
	return (
		hasValidTransitionIdentity(value) &&
		Object.keys(value).length === PENDING_KEYS.length &&
		isCanonicalIsoTimestamp(value.updatedAt) &&
		(value.claim === null || isClaim(value.claim))
	);
}

function isResolvedTransition(value: unknown): value is ResolvedDurableLearningTransition {
	return (
		hasValidTransitionIdentity(value) &&
		Object.keys(value).length === RESOLVED_KEYS.length &&
		isCanonicalIsoTimestamp(value.resolvedAt) &&
		(value.status === "reviewed" || value.status === "superseded")
	);
}

function validateState(value: unknown): LoadResult {
	if (!isRecord(value)) return { kind: "corrupt" };
	if (value.schemaVersion !== 1) return { kind: "unsupported", warningCode: "unsupported-schema" };
	if (inspectUnknownKeys(value)) return { kind: "unsupported", warningCode: "unknown-keys" };
	if (Object.keys(value).length !== TOP_LEVEL_KEYS.length || !isPositiveSafeInteger(value.revision))
		return { kind: "corrupt" };
	if (!isVersion(value.observedRuntimeVersion) || !isVersion(value.observedMemoryPolicyVersion)) {
		return { kind: "corrupt" };
	}
	if (value.current !== null && !isPendingTransition(value.current)) return { kind: "corrupt" };
	if (
		!Array.isArray(value.history) ||
		value.history.length > DURABLE_LEARNING_STATE_MAX_HISTORY ||
		value.history.some((entry) => !isResolvedTransition(entry))
	) {
		return { kind: "corrupt" };
	}
	const current = value.current as PendingDurableLearningTransition | null;
	if (
		current &&
		(current.runtimeVersion !== value.observedRuntimeVersion ||
			current.memoryPolicyVersion !== value.observedMemoryPolicyVersion)
	) {
		return { kind: "corrupt" };
	}
	const ids = [
		current?.transitionId,
		...(value.history as ResolvedDurableLearningTransition[]).map((entry) => entry.transitionId),
	].filter((id): id is string => !!id);
	if (new Set(ids).size !== ids.length) return { kind: "corrupt" };
	return { kind: "ok", state: value as unknown as DurableLearningStateFileV1 };
}

export function sameDurableLearningClaim(left: DurableLearningClaimToken, right: DurableLearningClaimToken): boolean {
	return (
		left.transitionId === right.transitionId &&
		left.claimId === right.claimId &&
		left.ownerId === right.ownerId &&
		left.runtimeVersion === right.runtimeVersion &&
		left.memoryPolicyVersion === right.memoryPolicyVersion
	);
}

function metadataFromTransition(current: PendingDurableLearningTransition): DurableLearningReviewMetadata {
	return {
		reason: current.reason,
		previousRuntimeVersion: current.previousRuntimeVersion,
		runtimeVersion: current.runtimeVersion,
		previousMemoryPolicyVersion: current.previousMemoryPolicyVersion,
		memoryPolicyVersion: current.memoryPolicyVersion,
	};
}

function tokenFromTransition(current: PendingDurableLearningTransition): DurableLearningClaimToken {
	if (!current.claim) throw new Error("Durable learning transition has no claim");
	return {
		transitionId: current.transitionId,
		claimId: current.claim.claimId,
		ownerId: current.claim.ownerId,
		runtimeVersion: current.runtimeVersion,
		memoryPolicyVersion: current.memoryPolicyVersion,
	};
}

export class DurableLearningState {
	private readonly filePath: string;
	private readonly now: () => Date;
	private readonly randomId: () => string;
	private readonly leaseMs: number;
	private readonly withLock: <T>(filePath: string, fn: () => T) => T;
	private readonly writeState: (filePath: string, contents: string) => void;

	constructor(filePath: string, options: DurableLearningStateOptions = {}) {
		this.filePath = filePath;
		this.now = options.now ?? (() => new Date());
		this.randomId = options.randomId ?? randomUUID;
		this.leaseMs = options.leaseMs ?? DURABLE_LEARNING_CLAIM_LEASE_MS;
		this.withLock = options.withLock ?? ((path, fn) => withFileLockSync(path, fn));
		this.writeState =
			options.writeState ?? ((path, contents) => writeFileAtomicSync(path, contents, { mode: 0o600 }));
		if (!isPositiveSafeInteger(this.leaseMs)) {
			throw new TypeError("Durable learning claim lease must be a positive safe integer");
		}
	}

	static forAgentDir(agentDir: string, options: DurableLearningStateOptions = {}): DurableLearningState {
		return new DurableLearningState(stateFile(agentDir, STATE_FILE_NAME), options);
	}

	private currentDate(): Date {
		const current = this.now();
		if (!(current instanceof Date) || !Number.isFinite(current.getTime())) {
			throw new Error("Durable learning clock returned an invalid date");
		}
		return current;
	}

	private nextId(): string {
		const id = this.randomId();
		if (!isUuid(id)) throw new Error("Durable learning random ID source returned an invalid UUID");
		return id;
	}

	private load(): LoadResult {
		try {
			const contents = readOptionalBoundedTextFileSync(
				this.filePath,
				DURABLE_LEARNING_STATE_MAX_BYTES,
				"durable learning state",
			);
			if (contents === undefined) return { kind: "missing" };
			try {
				return validateState(JSON.parse(contents));
			} catch {
				return { kind: "corrupt" };
			}
		} catch (error) {
			if (error instanceof BoundedReadError && error.reason === "limit")
				return { kind: "unsupported", warningCode: "oversize-state" };
			return { kind: "unavailable" };
		}
	}

	private save(state: DurableLearningStateFileV1): void {
		if (state.history.length > DURABLE_LEARNING_STATE_MAX_HISTORY) {
			state.history = state.history.slice(-DURABLE_LEARNING_STATE_MAX_HISTORY);
		}
		const contents = `${JSON.stringify(state, null, "\t")}\n`;
		if (Buffer.byteLength(contents, "utf-8") > DURABLE_LEARNING_STATE_MAX_BYTES) {
			throw new Error("Durable learning state exceeds its byte bound");
		}
		this.writeState(this.filePath, contents);
	}

	private leaseClaim(ownerId: string, now: Date, active?: DurableLearningClaim): DurableLearningClaim {
		return {
			claimId: active?.claimId ?? this.nextId(),
			ownerId,
			acquiredAt: active?.acquiredAt ?? now.toISOString(),
			expiresAt: new Date(now.getTime() + this.leaseMs).toISOString(),
		};
	}

	private newTransition(
		versions: DurableLearningVersions,
		reason: DurableLearningTransitionReason,
		previousRuntimeVersion: string | null,
		previousMemoryPolicyVersion: string | null,
		ownerId: string,
		now: Date,
	): PendingDurableLearningTransition {
		const at = now.toISOString();
		return {
			transitionId: this.nextId(),
			reason,
			previousRuntimeVersion,
			runtimeVersion: versions.runtimeVersion,
			previousMemoryPolicyVersion,
			memoryPolicyVersion: versions.memoryPolicyVersion,
			createdAt: at,
			updatedAt: at,
			claim: this.leaseClaim(ownerId, now),
		};
	}

	private resolveCurrent(
		state: DurableLearningStateFileV1,
		status: ResolvedDurableLearningTransition["status"],
		now: Date,
	): void {
		const current = state.current;
		if (!current) return;
		state.history.push({
			transitionId: current.transitionId,
			...metadataFromTransition(current),
			createdAt: current.createdAt,
			resolvedAt: now.toISOString(),
			status,
		});
		state.current = null;
	}

	private initialState(
		versions: DurableLearningVersions,
		ownerId: string,
		now: Date,
		reason: "first-observation" | "recovered-corrupt-state",
	): DurableLearningStateFileV1 {
		return {
			schemaVersion: 1,
			revision: 1,
			observedRuntimeVersion: versions.runtimeVersion,
			observedMemoryPolicyVersion: versions.memoryPolicyVersion,
			current: this.newTransition(versions, reason, null, null, ownerId, now),
			history: [],
		};
	}

	private changedReason(
		state: DurableLearningStateFileV1,
		versions: DurableLearningVersions,
	): DurableLearningTransitionReason | undefined {
		const runtimeChanged = state.observedRuntimeVersion !== versions.runtimeVersion;
		const policyChanged = state.observedMemoryPolicyVersion !== versions.memoryPolicyVersion;
		if (runtimeChanged && policyChanged) return "runtime-and-policy-change";
		if (runtimeChanged) return "runtime-change";
		if (policyChanged) return "memory-policy-change";
		return undefined;
	}

	reconcileClaimAndAttach(
		versions: DurableLearningVersions,
		ownerId: string,
		attachCue: (
			token: DurableLearningClaimToken,
			metadata: DurableLearningReviewMetadata,
		) => DurableLearningCueAttachOutcome,
	): DurableLearningReconcileResult {
		if (!isVersion(versions.runtimeVersion) || !isVersion(versions.memoryPolicyVersion)) {
			return { status: "invalid-version" };
		}
		if (!isUuid(ownerId)) return { status: "invalid-owner" };
		const preflight = this.load();
		if (preflight.kind === "unsupported") return { status: "unsupported", warningCode: preflight.warningCode };
		if (preflight.kind === "unavailable") return { status: "unavailable", warningCode: "state-unavailable" };

		try {
			return this.withLock(this.filePath, () => {
				const loaded = this.load();
				if (loaded.kind === "unsupported") {
					return { status: "unsupported", warningCode: loaded.warningCode };
				}
				if (loaded.kind === "unavailable") {
					return { status: "unavailable", warningCode: "state-unavailable" };
				}
				const now = this.currentDate();
				let warningCode: DurableLearningStateWarningCode | undefined;
				let state: DurableLearningStateFileV1;
				if (loaded.kind === "missing") {
					state = this.initialState(versions, ownerId, now, "first-observation");
				} else if (loaded.kind === "corrupt") {
					state = this.initialState(versions, ownerId, now, "recovered-corrupt-state");
					warningCode = "recovered-corrupt-state";
				} else {
					state = loaded.state;
					const reason = this.changedReason(state, versions);
					if (reason) {
						const previousRuntimeVersion = state.observedRuntimeVersion;
						const previousMemoryPolicyVersion = state.observedMemoryPolicyVersion;
						this.resolveCurrent(state, "superseded", now);
						state.observedRuntimeVersion = versions.runtimeVersion;
						state.observedMemoryPolicyVersion = versions.memoryPolicyVersion;
						state.current = this.newTransition(
							versions,
							reason,
							previousRuntimeVersion,
							previousMemoryPolicyVersion,
							ownerId,
							now,
						);
					} else if (!state.current) {
						return { status: "unchanged" };
					} else {
						const claim = state.current.claim;
						const live = !!claim && Date.parse(claim.expiresAt) > now.getTime();
						if (live && claim.ownerId !== ownerId) return { status: "busy" };
						state.current.claim = this.leaseClaim(ownerId, now, live ? claim : undefined);
						state.current.updatedAt = now.toISOString();
					}
					state.revision += 1;
				}

				const current = state.current;
				if (!current?.claim) throw new Error("Durable learning reconciliation produced no claim");
				this.save(state);
				const token = tokenFromTransition(current);
				let outcome: DurableLearningCueAttachOutcome;
				try {
					outcome = attachCue(token, metadataFromTransition(current));
				} catch {
					outcome = "failed";
				}
				if (outcome === "disabled" || outcome === "failed") this.applyClaim(state, token, "release");
				return warningCode ? { status: outcome, warningCode } : { status: outcome };
			});
		} catch {
			return { status: "unavailable", warningCode: "state-unavailable" };
		}
	}

	private applyClaim(
		state: DurableLearningStateFileV1,
		token: DurableLearningClaimToken,
		action: ClaimAction,
	): boolean {
		const current = state.current;
		if (!current?.claim || !sameDurableLearningClaim(tokenFromTransition(current), token)) return false;
		const now = this.currentDate();
		if (action === "complete") {
			this.resolveCurrent(state, "reviewed", now);
		} else {
			if (action === "renew" && Date.parse(current.claim.expiresAt) <= now.getTime()) return false;
			current.claim = action === "renew" ? this.leaseClaim(current.claim.ownerId, now, current.claim) : null;
			current.updatedAt = now.toISOString();
		}
		state.revision += 1;
		this.save(state);
		return true;
	}

	private mutateExactClaim(token: DurableLearningClaimToken, action: ClaimAction): boolean {
		if (!isDurableLearningClaimToken(token) || this.load().kind !== "ok") return false;
		try {
			return this.withLock(this.filePath, () => {
				const loaded = this.load();
				return loaded.kind === "ok" && this.applyClaim(loaded.state, token, action);
			});
		} catch {
			return false;
		}
	}

	renewClaim(token: DurableLearningClaimToken): boolean {
		return this.mutateExactClaim(token, "renew");
	}

	releaseClaim(token: DurableLearningClaimToken): boolean {
		return this.mutateExactClaim(token, "release");
	}

	completeReview(token: DurableLearningClaimToken): boolean {
		return this.mutateExactClaim(token, "complete");
	}

	readSnapshot(): DurableLearningStateSnapshot | undefined {
		const loaded = this.load();
		if (loaded.kind !== "ok") return undefined;
		return {
			schemaVersion: 1,
			revision: loaded.state.revision,
			observedRuntimeVersion: loaded.state.observedRuntimeVersion,
			observedMemoryPolicyVersion: loaded.state.observedMemoryPolicyVersion,
			currentTransitionId: loaded.state.current?.transitionId ?? null,
			currentClaimOwnerId: loaded.state.current?.claim?.ownerId ?? null,
			resolvedTransitions: loaded.state.history.length,
		};
	}
}
