/**
 * Owner-authorized memory provider registration, atomic replacement, and rollback helpers
 * shared by extension factory execution in `factory-runtime.ts`.
 */

import type { Extension, ExtensionRuntime } from "./types.ts";

export type MemoryProviderEntry = Parameters<ExtensionRuntime["registerMemoryProvider"]>[0];
export type ContextMemoryProviderEntry = Parameters<ExtensionRuntime["registerContextMemoryProvider"]>[0];
export type MemoryUndoEntry<T> =
	| { kind: "add"; provider: T }
	| { kind: "adopt"; provider: T }
	| { kind: "replace"; previous: T; next: T };
export interface TrackedMemorySpec<T> {
	byPath: Map<string, Set<T>>;
	byOwner: WeakMap<object, Set<T>> | undefined;
	undo: MemoryUndoEntry<T>[];
	getKey: (p: T) => string;
	register: (p: T) => boolean | undefined;
	unregister: ((p: T) => void) | undefined;
	replace: ((previous: T, next: T) => boolean | undefined) | undefined;
}
function removeEntry<K, T>(m: { get(k: K): Set<T> | undefined; delete(k: K): boolean }, k: K, x: T): void {
	const s = m.get(k);
	if (s?.delete(x) && s.size === 0) m.delete(k);
}
function addEntry<K, T>(m: { get(k: K): Set<T> | undefined; set(k: K, v: Set<T>): unknown }, k: K, x: T): boolean {
	const s = m.get(k) ?? new Set<T>();
	const added = !s.has(x);
	s.add(x);
	m.set(k, s);
	return added;
}
const ownedByAny = <T>(m: Map<string, Set<T>>, x: T) => [...m.values()].some((s) => s.has(x));
function ownedByOther<T>(m: Map<string, Set<T>>, extPath: string, match: (x: T) => boolean): boolean {
	for (const [p, s] of m) if (p !== extPath) for (const x of s) if (match(x)) return true;
	return false;
}
function canReplacePrior<T>(
	byOwner: WeakMap<object, Set<T>> | undefined,
	replacesOwners: ReadonlySet<object> | undefined,
	currentOwner: object,
	prior: T,
): boolean {
	if (!byOwner || !replacesOwners?.size) return false;
	for (const owner of replacesOwners) if (owner !== currentOwner && byOwner.get(owner)?.has(prior)) return true;
	return false;
}
export function registerTrackedMemoryProvider<T>(
	runtime: ExtensionRuntime,
	extension: Extension,
	replacesOwners: ReadonlySet<object> | undefined,
	isCommitted: () => boolean,
	provider: T,
	{ byPath, byOwner, undo, getKey, register, unregister, replace }: TrackedMemorySpec<T>,
): void {
	const key = getKey(provider);
	const pathSet = byPath.get(extension.path);
	const prior = pathSet ? [...pathSet].find((e) => e === provider || getKey(e) === key) : undefined;
	if (
		prior !== undefined &&
		!byOwner?.get(extension.disposers)?.has(prior) &&
		!ownedByOther(byPath, extension.path, (x) => x === prior || getKey(x) === key) &&
		canReplacePrior(byOwner, replacesOwners, extension.disposers, prior)
	) {
		if (prior === provider) {
			if (byOwner && addEntry(byOwner, extension.disposers, provider) && !isCommitted())
				undo.push({ kind: "adopt", provider });
			return;
		}
		if (replace) {
			if (replace(prior, provider) === false) return;
		} else if (unregister) {
			runtime.assertResourceMutation?.();
			unregister(prior);
			const restoreFail = () => new Error(`Failed to restore previous memory provider for ${extension.path}`);
			let inserted: boolean | undefined;
			try {
				inserted = register(provider);
			} catch (error) {
				try {
					if (register(prior) === false) throw restoreFail();
				} catch (restoreError) {
					throw new AggregateError(
						[error, restoreError],
						`Memory provider replacement and restore failed for ${extension.path}`,
					);
				}
				throw error;
			}
			if (inserted === false) {
				if (register(prior) === false) throw restoreFail();
				return;
			}
		} else return;
		pathSet!.delete(prior);
		addEntry(byPath, extension.path, provider);
		if (byOwner) addEntry(byOwner, extension.disposers, provider);
		if (!isCommitted()) undo.push({ kind: "replace", previous: prior, next: provider });
		return;
	}
	const inserted = register(provider);
	if (inserted === false || (inserted === undefined && ownedByAny(byPath, provider))) return;
	const addedToPath = addEntry(byPath, extension.path, provider);
	if (byOwner) addEntry(byOwner, extension.disposers, provider);
	if (!isCommitted() && addedToPath) undo.push({ kind: "add", provider });
}
export function rollbackTrackedMemoryProviders<T>(extension: Extension, spec: TrackedMemorySpec<T>): unknown[] {
	const { byPath, byOwner, undo, register, unregister, replace } = spec;
	const errors: unknown[] = [];
	const run = (fn: () => unknown) => {
		try {
			return fn();
		} catch (error) {
			errors.push(error);
			return false;
		}
	};
	for (let i = undo.length - 1; i >= 0; i--) {
		const op = undo[i]!;
		if (op.kind === "adopt") {
			if (byOwner) removeEntry(byOwner, extension.disposers, op.provider);
			continue;
		}
		if (op.kind === "replace") {
			let restored = false;
			const failMsg = () =>
				errors.push(new Error(`Failed to restore previous memory provider for ${extension.path}`));
			if (replace) {
				const res = run(() => replace(op.next, op.previous));
				if (res === false) failMsg();
				else restored = true;
			} else {
				run(() => unregister?.(op.next));
				const res = run(() => register(op.previous));
				if (res === false) failMsg();
				else restored = true;
			}
			removeEntry(byPath, extension.path, op.next);
			if (byOwner) removeEntry(byOwner, extension.disposers, op.next);
			if (restored) addEntry(byPath, extension.path, op.previous);
			continue;
		}
		run(() => unregister?.(op.provider));
		removeEntry(byPath, extension.path, op.provider);
		if (byOwner) removeEntry(byOwner, extension.disposers, op.provider);
	}
	return errors;
}
export interface RuntimeMemoryOwnershipSnapshot {
	runtime: ExtensionRuntime;
	owners: Set<object>;
	byPath: Map<string, Set<MemoryProviderEntry>>;
	ctxByPath: Map<string, Set<ContextMemoryProviderEntry>>;
	byOwner: Map<object, Set<MemoryProviderEntry> | undefined>;
	ctxByOwner: Map<object, Set<ContextMemoryProviderEntry> | undefined>;
}
const clonePathMap = <T>(m: Map<string, Set<T>>) => new Map(Array.from(m, ([k, v]) => [k, new Set(v)]));
const restorePathMap = <T>(target: Map<string, Set<T>>, snap: Map<string, Set<T>>) => {
	target.clear();
	for (const [k, v] of snap) target.set(k, new Set(v));
};
/** Capture both path-indexed and owner-indexed memory ownership for every pre-existing generation. */
export function snapshotRuntimeMemoryOwnership(
	runtime: ExtensionRuntime,
	extensions: readonly Extension[],
): RuntimeMemoryOwnershipSnapshot {
	const owners = new Set<object>([...extensions.map((e) => e.disposers), ...(runtime.activeGenerationOwners ?? [])]);
	const byOwner = new Map<object, Set<MemoryProviderEntry> | undefined>();
	const ctxByOwner = new Map<object, Set<ContextMemoryProviderEntry> | undefined>();
	for (const owner of owners) {
		const mem = runtime.memoryProvidersByOwner?.get(owner);
		const ctx = runtime.contextMemoryProvidersByOwner?.get(owner);
		byOwner.set(owner, mem ? new Set(mem) : undefined);
		ctxByOwner.set(owner, ctx ? new Set(ctx) : undefined);
	}
	return {
		runtime,
		owners,
		byPath: clonePathMap(runtime.memoryProvidersByExtension),
		ctxByPath: clonePathMap(runtime.contextMemoryProvidersByExtension),
		byOwner,
		ctxByOwner,
	};
}
/** Idempotently restore snapshotted memory ownership and drop any owners introduced by a failed load. */
export function restoreRuntimeMemoryOwnership(
	snapshot: RuntimeMemoryOwnershipSnapshot,
	discardOwners: readonly object[] = [],
): void {
	const { runtime, owners, byPath, ctxByPath, byOwner, ctxByOwner } = snapshot;
	restorePathMap(runtime.memoryProvidersByExtension, byPath);
	restorePathMap(runtime.contextMemoryProvidersByExtension, ctxByPath);
	const restoreOwner = <T>(map: WeakMap<object, Set<T>> | undefined, saved: Map<object, Set<T> | undefined>) => {
		if (!map) return;
		for (const owner of owners) {
			const set = saved.get(owner);
			if (set) map.set(owner, new Set(set));
			else map.delete(owner);
		}
		for (const owner of discardOwners) if (!owners.has(owner)) map.delete(owner);
	};
	restoreOwner(runtime.memoryProvidersByOwner, byOwner);
	restoreOwner(runtime.contextMemoryProvidersByOwner, ctxByOwner);
}
/** Filter pending memory/context providers owned by evicted or unloaded extensions out of a snapshot. */
export function prunePendingMemoryProviders<
	S extends { pendingMemoryProviders: unknown[]; pendingContextMemoryProviders: unknown[] },
>(snapshot: S, ownedMemory: ReadonlySet<unknown>, ownedContextMemory: ReadonlySet<unknown>): S {
	return {
		...snapshot,
		pendingMemoryProviders: snapshot.pendingMemoryProviders.filter((p) => !ownedMemory.has(p)),
		pendingContextMemoryProviders: snapshot.pendingContextMemoryProviders.filter((p) => !ownedContextMemory.has(p)),
	};
}
