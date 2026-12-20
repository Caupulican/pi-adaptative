/**
 * Bounded, atomic, prototype-safe shared context store for Swarm handoffs.
 *
 * Enforces a 64 KiB serialized JSON ceiling, recursively rejects prototype keys
 * and non-JSON values, commits patches atomically, and exposes snapshot/restore for replay.
 */

import {
	type ContextVariables,
	type JsonValue,
	SWARM_CONTEXT_MAX_BYTES,
	SWARM_JSON_MAX_DEPTH,
	type SwarmContextPatch,
	type SwarmContextSnapshot,
} from "../../../kernel/swarm-contracts.ts";
import { isNonNegativeSafeInteger, isPlainRecord } from "../../util/value-guards.ts";

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export class OrchestrationContextStoreError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OrchestrationContextStoreError";
	}
}

export interface ContextPatchReceipt {
	readonly actor: string;
	readonly seq: number;
	readonly revision: number;
	readonly patchedKeys: readonly string[];
	readonly deletedKeys: readonly string[];
	readonly byteSize: number;
}

export interface OrchestrationContextStoreOptions {
	readonly initial?: ContextVariables;
	readonly maxBytes?: number;
}

function assertActor(actor: string): void {
	if (typeof actor !== "string" || !actor.trim())
		throw new OrchestrationContextStoreError("Context actor must be a non-empty string.");
}

function assertSafeKey(key: string, label: string): void {
	if (!key) throw new OrchestrationContextStoreError(`${label} contains an empty key.`);
	if (FORBIDDEN_KEYS.has(key))
		throw new OrchestrationContextStoreError(`${label} rejects forbidden prototype key '${key}'.`);
}

function validateAndCloneJson(value: unknown, label: string, depth: number, seen: WeakSet<object>): JsonValue {
	if (depth > SWARM_JSON_MAX_DEPTH) {
		throw new OrchestrationContextStoreError(
			`${label} exceeds maximum JSON nesting depth (${SWARM_JSON_MAX_DEPTH}).`,
		);
	}
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number") {
		if (!Number.isFinite(value))
			throw new OrchestrationContextStoreError(`${label} must not contain non-finite numbers.`);
		return Object.is(value, -0) ? 0 : value;
	}
	if (typeof value !== "object") {
		throw new OrchestrationContextStoreError(`${label} must be JSON-serializable (found ${typeof value}).`);
	}
	if (seen.has(value)) throw new OrchestrationContextStoreError(`${label} must not contain circular references.`);
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			return Array.from(value, (entry, idx) => validateAndCloneJson(entry, `${label}[${idx}]`, depth + 1, seen));
		}
		if (!isPlainRecord(value)) throw new OrchestrationContextStoreError(`${label} must be a plain JSON object.`);
		const clone: Record<string, JsonValue> = {};
		for (const key of Object.keys(value)) {
			assertSafeKey(key, label);
			clone[key] = validateAndCloneJson(value[key], `${label}.${key}`, depth + 1, seen);
		}
		return clone;
	} finally {
		seen.delete(value);
	}
}

function validateVariables(value: unknown, label: string): ContextVariables {
	if (!isPlainRecord(value)) throw new OrchestrationContextStoreError(`${label} must be a plain object.`);
	const cloned: ContextVariables = {};
	const seen = new WeakSet<object>([value]);
	for (const key of Object.keys(value)) {
		assertSafeKey(key, label);
		cloned[key] = validateAndCloneJson(value[key], `${label}.${key}`, 1, seen);
	}
	return cloned;
}

function serializedByteSize(variables: ContextVariables): number {
	return Buffer.byteLength(JSON.stringify(variables), "utf-8");
}

function assertWithinBudget(variables: ContextVariables, maxBytes: number, label: string): number {
	const byteSize = serializedByteSize(variables);
	if (byteSize > maxBytes) {
		throw new OrchestrationContextStoreError(`${label} (${byteSize} bytes) exceeds limit (${maxBytes} bytes).`);
	}
	return byteSize;
}

/** In-memory atomic store for Swarm shared context variables with replay snapshots. */
export class OrchestrationContextStore {
	readonly maxBytes: number;
	private variables: ContextVariables = {};
	private head: Omit<SwarmContextSnapshot, "variables"> = Object.freeze({ revision: 0 });
	private byteSize = 2; // "{}"

	constructor(options: OrchestrationContextStoreOptions = {}) {
		const maxBytes = options.maxBytes ?? SWARM_CONTEXT_MAX_BYTES;
		if (!Number.isSafeInteger(maxBytes) || maxBytes < 2 || maxBytes > SWARM_CONTEXT_MAX_BYTES) {
			throw new OrchestrationContextStoreError(
				`Context store maxBytes must be an integer from 2 through ${SWARM_CONTEXT_MAX_BYTES}.`,
			);
		}
		this.maxBytes = maxBytes;
		if (options.initial !== undefined) {
			const next = validateVariables(options.initial, "initial");
			this.byteSize = assertWithinBudget(next, this.maxBytes, "Initial Swarm context");
			this.variables = next;
		}
	}

	/** Apply a JSON patch atomically; `null` deletes the named key. Throws without mutating on error. */
	applyPatch(patch: SwarmContextPatch, actor: string, seq: number): ContextPatchReceipt {
		assertActor(actor);
		if (!isNonNegativeSafeInteger(seq)) {
			throw new OrchestrationContextStoreError("Context patch seq must be a non-negative safe integer.");
		}
		if (this.head.lastSeq !== undefined && seq <= this.head.lastSeq)
			throw new OrchestrationContextStoreError("Context patch sequence must advance.");
		if (this.head.revision === Number.MAX_SAFE_INTEGER)
			throw new OrchestrationContextStoreError("Context revision exhausted.");
		if (!isPlainRecord(patch)) throw new OrchestrationContextStoreError("Context patch must be a plain object.");

		const next: ContextVariables = structuredClone(this.variables);
		const patchedKeys: string[] = [];
		const deletedKeys: string[] = [];
		const seen = new WeakSet<object>([patch]);

		for (const key of Object.keys(patch)) {
			assertSafeKey(key, "patch");
			const rawValue = patch[key];
			if (rawValue === null) {
				if (Object.hasOwn(next, key)) {
					delete next[key];
					deletedKeys.push(key);
				}
				continue;
			}
			next[key] = validateAndCloneJson(rawValue, `patch.${key}`, 1, seen);
			patchedKeys.push(key);
		}

		this.byteSize = assertWithinBudget(next, this.maxBytes, "Swarm context patch");
		this.variables = next;
		const revision = this.head.revision + 1;
		this.head = Object.freeze({ revision, lastActor: actor, lastSeq: seq });
		return { actor, seq, revision, patchedKeys, deletedKeys, byteSize: this.byteSize };
	}

	/** @internal Reserve both sequence numbers before publishing a patch paired with a transfer. */
	commitStep(actor: string, patch: SwarmContextPatch | undefined, transfer: boolean): ContextPatchReceipt | undefined {
		if (patch === undefined) assertActor(actor);
		const seq = (this.head.lastSeq ?? 0) + 1;
		const lastSeq = transfer && patch !== undefined ? seq + 1 : seq;
		if (!Number.isSafeInteger(lastSeq)) throw new OrchestrationContextStoreError("Swarm sequence exhausted.");
		const receipt = patch === undefined ? undefined : this.applyPatch(patch, actor, seq);
		if (transfer) this.head = Object.freeze({ revision: this.head.revision, lastActor: actor, lastSeq });
		return receipt;
	}

	get(key: string): JsonValue | undefined {
		if (!Object.hasOwn(this.variables, key)) return undefined;
		const value = this.variables[key];
		return value === undefined ? undefined : structuredClone(value);
	}

	getAll(): ContextVariables {
		return structuredClone(this.variables);
	}

	/** @internal Identity changes on every write, including restores at the same revision. */
	get cursor(): Omit<SwarmContextSnapshot, "variables"> {
		return this.head;
	}

	getRevision(): number {
		return this.head.revision;
	}

	getByteSize(): number {
		return this.byteSize;
	}

	/** Produce a detached, JSON-safe snapshot suitable for durable checkpoints and replay. */
	snapshot(): SwarmContextSnapshot {
		return { ...this.head, variables: structuredClone(this.variables) };
	}

	/** Atomically restore state from a validated snapshot. Leaves current state intact if invalid. */
	restore(snapshot: SwarmContextSnapshot): void {
		if (!isPlainRecord(snapshot))
			throw new OrchestrationContextStoreError("Context snapshot must be a plain object.");
		const { revision, lastActor, lastSeq, variables } = snapshot;
		if (!isNonNegativeSafeInteger(revision)) {
			throw new OrchestrationContextStoreError("Context snapshot revision must be a non-negative safe integer.");
		}
		if (lastActor !== undefined) assertActor(lastActor);
		if (lastSeq !== undefined && !isNonNegativeSafeInteger(lastSeq)) {
			throw new OrchestrationContextStoreError("Context snapshot lastSeq must be a non-negative safe integer.");
		}
		const next = validateVariables(variables, "snapshot.variables");
		const head = Object.freeze({
			revision,
			...(lastActor !== undefined ? { lastActor } : {}),
			...(lastSeq !== undefined ? { lastSeq } : {}),
		});
		this.byteSize = assertWithinBudget(next, this.maxBytes, "Context snapshot");
		this.variables = next;
		this.head = head;
	}
}
