/**
 * Expert Capacity Service.
 * Tracks concurrent active worker slots and leases per expert, model, provider, and local runtime.
 * Implements COST_LOAD_LOCALITY.md, schemas/expert-capacity-lease.schema.json, and HM11-030..035.
 */

import { randomUUID } from "node:crypto";
import type { ExpertBinding, ExpertCapacityLease, WorkerCapabilityRequest } from "./contracts.ts";
import { loadJsonArraySync, persistJsonArraySync } from "./outcome-store.ts";

export interface CapacityLimits {
	maxSlotsPerExpert?: number;
	maxSlotsPerModel?: number;
	maxSlotsPerProvider?: number;
	maxSlotsPerLocalRuntime?: number;
	defaultTtlMs?: number;
}

export class CapacityExhaustedError extends Error {
	readonly dimension: string;
	readonly entity: string;
	readonly limit: number;

	constructor(dimension: string, entity: string, limit: number) {
		super(`Capacity limit reached for ${dimension} '${entity}' (max concurrent: ${limit}).`);
		this.name = "CapacityExhaustedError";
		this.dimension = dimension;
		this.entity = entity;
		this.limit = limit;
	}
}

export class ExpertCapacityService {
	private readonly activeLeases = new Map<string, ExpertCapacityLease>();
	private readonly maxSlotsPerExpert: number;
	private readonly maxSlotsPerModel: number;
	private readonly maxSlotsPerProvider: number;
	private readonly maxSlotsPerLocalRuntime: number;
	private readonly defaultTtlMs: number;
	private fencingCounter = 0;
	private readonly filePath?: string;

	constructor(limits?: CapacityLimits, filePath?: string) {
		this.maxSlotsPerExpert = limits?.maxSlotsPerExpert ?? 10;
		this.maxSlotsPerModel = limits?.maxSlotsPerModel ?? 20;
		this.maxSlotsPerProvider = limits?.maxSlotsPerProvider ?? 30;
		this.maxSlotsPerLocalRuntime = limits?.maxSlotsPerLocalRuntime ?? 5;
		this.defaultTtlMs = limits?.defaultTtlMs ?? 300_000; // 5 minutes
		this.filePath = filePath;

		for (const lease of loadJsonArraySync<ExpertCapacityLease>(filePath)) {
			if (
				!lease ||
				typeof lease.lease_id !== "string" ||
				!lease.lease_id ||
				!Number.isSafeInteger(lease.fencing_token) ||
				lease.fencing_token < 1 ||
				!Number.isFinite(Date.parse(lease.expires_at))
			)
				continue;
			this.activeLeases.set(lease.lease_id, lease);
			this.fencingCounter = Math.max(this.fencingCounter, lease.fencing_token);
		}
		this.reconcileStaleLeases();
	}

	private _persist(): void {
		if (this.filePath) persistJsonArraySync(this.filePath, [...this.activeLeases.values()]);
	}

	/**
	 * Removes expired leases and returns the count of purged leases.
	 */
	reconcileStaleLeases(): number {
		const now = Date.now();
		let purged = 0;
		for (const [leaseId, lease] of this.activeLeases.entries()) {
			if (Date.parse(lease.expires_at) <= now) {
				this.activeLeases.delete(leaseId);
				purged++;
			}
		}
		if (purged > 0) {
			this._persist();
		}
		return purged;
	}

	/**
	 * Atomically verifies and reserves capacity for all team bindings.
	 * If any binding exceeds limits, none are reserved.
	 */
	async reserve(
		bindings: readonly ExpertBinding[],
		request: Pick<WorkerCapabilityRequest, "task_id">,
		options?: { attemptId?: string; ttlMs?: number; runtimeKey?: string | null },
	): Promise<readonly ExpertCapacityLease[]> {
		this.reconcileStaleLeases();

		const attemptId = options?.attemptId ?? request.task_id;
		const ttlMs = options?.ttlMs ?? this.defaultTtlMs;
		const expiresAt = new Date(Date.now() + ttlMs).toISOString();

		// Count into temporary maps. A failed team reservation publishes no leases.
		const expert = new Map<string, number>();
		const model = new Map<string, number>();
		const provider = new Map<string, number>();
		const runtime = new Map<string, number>();
		const count = (counts: Map<string, number>, id: string, dimension: string, limit?: number) => {
			const next = (counts.get(id) ?? 0) + 1;
			if (limit !== undefined && next > limit) throw new CapacityExhaustedError(dimension, id, limit);
			counts.set(id, next);
		};
		for (const lease of this.activeLeases.values()) {
			count(expert, lease.expert_id, "expert");
			count(model, lease.model_ref, "model");
			count(provider, lease.provider, "provider");
			if (lease.runtime_key) count(runtime, lease.runtime_key, "local_runtime");
		}
		const runtimeKey = options?.runtimeKey ?? null;
		const leases: ExpertCapacityLease[] = [];
		for (const binding of bindings) {
			const modelRef = `${binding.provider}/${binding.model_id}`;
			count(expert, binding.expert_id, "expert", this.maxSlotsPerExpert);
			count(model, modelRef, "model", this.maxSlotsPerModel);
			count(provider, binding.provider, "provider", this.maxSlotsPerProvider);
			if (runtimeKey) count(runtime, runtimeKey, "local_runtime", this.maxSlotsPerLocalRuntime);
			const lease: ExpertCapacityLease = {
				schema_version: "1.0",
				lease_id: `lease_${randomUUID().slice(0, 12)}`,
				selection_id: binding.selection_id,
				attempt_id: attemptId,
				expert_id: binding.expert_id,
				model_ref: modelRef,
				provider: binding.provider,
				runtime_key: runtimeKey,
				fencing_token: this.fencingCounter + leases.length + 1,
				expires_at: expiresAt,
			};
			leases.push(lease);
		}

		this.fencingCounter += leases.length;
		for (const lease of leases) this.activeLeases.set(lease.lease_id, lease);
		this._persist();
		return leases;
	}

	/** An expired or repeated release cannot retire a different attempt on the same expert. */
	release(leases: readonly ExpertCapacityLease[]): void {
		let changed = false;
		for (const lease of leases) {
			const active = this.activeLeases.get(lease.lease_id);
			if (active && active.fencing_token === lease.fencing_token) {
				this.activeLeases.delete(lease.lease_id);
				changed = true;
			}
		}
		if (changed) this._persist();
	}

	getAllActiveLeases(): readonly ExpertCapacityLease[] {
		this.reconcileStaleLeases();
		return Array.from(this.activeLeases.values());
	}
}
